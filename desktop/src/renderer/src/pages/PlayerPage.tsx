import { useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import { call, errorText } from '../api';
import type { CommentItem, DanmakuItem } from '@shared/types';
import { pickCover } from '../titleCover';

interface Props {
  source: 'hongguo' | 'huangguo';
  id: string;
  episode: number;
  title: string;
  /** 首帧出来前铺满播放器的封面（模糊放大裁剪），加载好直接播 */
  cover?: string;
  /** 红果评论/弹幕用的剧集 id（= id）；私密源和本地文件没有弹幕 */
  seriesId?: string;
  /** 本地已下载任务 id：有值时播本机文件 */
  localTaskId?: string;
  /** 其它设备上的成品地址（局域网直连或本机媒体服务转发），给了就直接播它 */
  remoteUrl?: string;
  /** 手机投屏带过来的起播位置（毫秒），只在第一集用一次 */
  position?: number;
  episodes?: number[];
  onClose: () => void;
  onEpisode: (episode: number) => void;
}

/**
 * 桌面端播放器。
 *
 * 在线内容不直接连源站：交给主进程的媒体服务转一手（hls.js 带不了 Referer，
 * 红果的 CENC 流浏览器也解不了）。本地已下载的 mp4 走同一个服务的 /file。
 */
export default function PlayerPage({ source, id, episode, title, cover, seriesId, position, localTaskId, remoteUrl, episodes, onClose, onEpisode }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [url, setUrl] = useState('');
  const [kind, setKind] = useState<'hls' | 'file'>('file');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [list, setList] = useState<number[]>(episodes || []);
  /** 别的设备上的成品直接播只有声音没画面时，切到「转码版」再放一次 */
  const [remoteFallback, setRemoteFallback] = useState(false);
  /** 当前这一集是不是正在本机转码（只影响提示文案） */
  const [transcoding, setTranscoding] = useState(false);
  /** 滚轮切集的上一次触发时间：一次拨动会连发好几帧 wheel，必须节流 */
  const wheelAt = useRef(0);
  /** 加密集：地址秒回但首帧还要等，loading 遮罩先别撤 */
  const holdLoading = useRef(false);
  /** 加密集的远端直链 + 密钥：说明这集是边下边解的，首帧出来后拿它去后台落一份完整文件 */
  const decryptRef = useRef<{ url: string; key: string } | null>(null);
  /** 整集落盘、换成本地文件后给个短提示，让人知道现在能拖进度了 */
  const [cachedTip, setCachedTip] = useState(false);

  // ---- 弹幕 / 评论（仅红果在线剧，本地文件/私密源/其它设备成品没有）----
  /** 每集 vid（详情页 detail 接口带回），评论/弹幕用它当 group_id */
  const [vids, setVids] = useState<string[]>([]);
  const [danmakuOn, setDanmakuOn] = useState(true);
  const [danmaku, setDanmaku] = useState<DanmakuItem[]>([]);
  /** 评论抽屉开关和列表 */
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [comments, setComments] = useState<CommentItem[]>([]);
  const [commentsCursor, setCommentsCursor] = useState('');
  const [commentsMore, setCommentsMore] = useState(false);
  const [commentsLoading, setCommentsLoading] = useState(false);
  /** 当前播放秒数（驱动弹幕按时间轴出现，1s 一跳够用） */
  const [playSec, setPlaySec] = useState(0);
  /** 当前视频时长（拿到后触发一次弹幕拉取） */
  const [duration, setDuration] = useState(0);
  /** 当前集的 vid：episode 从 1 开始 */
  const episodeVid = vids[episode - 1] || '';
  const hasSocial = source === 'hongguo' && !localTaskId && !remoteUrl;

  /**
   * 这台机器的 Chromium 能不能直接解 H.265。
   * Electron 内置的 Chromium 不带 HEVC 解码器，Windows 上只有系统装了 HEVC 扩展、
   * 内核走系统解码器时才能直放；Linux 基本没有。能直放就绝不转码。
   */
  const hevcOk = useMemo(() => {
    try {
      const probe = document.createElement('video');
      // hvc1 / hev1 是同一个编码的两种封装标记，都要问一遍
      return (
        probe.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"') !== '' ||
        probe.canPlayType('video/mp4; codecs="hev1.1.6.L93.B0"') !== ''
      );
    } catch {
      return false;
    }
  }, []);

  // 弹幕：拿到时长 + vid 后拉一次整段（红果单集一般 1-2 分钟，90 条够用）
  useEffect(() => {
    if (!hasSocial || !episodeVid || !duration || duration <= 0) {
      setDanmaku([]);
      return;
    }
    let alive = true;
    call<{ items: DanmakuItem[] }>('catalog.danmaku', {
      series: seriesId || id, episode: episodeVid, start: 0, duration: Math.floor(duration * 1000),
    }).then((data) => {
      if (alive) setDanmaku(Array.isArray(data?.items) ? data.items : []);
    }).catch(() => alive && setDanmaku([]));
    return () => { alive = false; };
  }, [hasSocial, episodeVid, duration, seriesId, id]);

  // 评论：抽屉打开且拿到 vid 后拉第一页
  useEffect(() => {
    if (!hasSocial || !episodeVid || !commentsOpen) return;
    let alive = true;
    setCommentsLoading(true);
    call<{ items: CommentItem[]; nextCursor: string; hasMore: boolean }>('catalog.comments', {
      series: seriesId || id, episode: episodeVid, cursor: '',
    }).then((data) => {
      if (!alive) return;
      setComments(Array.isArray(data?.items) ? data.items : []);
      setCommentsCursor(data?.nextCursor || '');
      setCommentsMore(Boolean(data?.hasMore));
    }).catch(() => alive && setComments([])).finally(() => alive && setCommentsLoading(false));
    return () => { alive = false; };
  }, [hasSocial, episodeVid, commentsOpen, seriesId, id]);

  async function loadMoreComments() {
    if (!commentsMore || !commentsCursor || commentsLoading || !episodeVid) return;
    setCommentsLoading(true);
    try {
      const data = await call<{ items: CommentItem[]; nextCursor: string; hasMore: boolean }>('catalog.comments', {
        series: seriesId || id, episode: episodeVid, cursor: commentsCursor,
      });
      setComments((prev) => prev.concat(Array.isArray(data?.items) ? data.items : []));
      setCommentsCursor(data?.nextCursor || '');
      setCommentsMore(Boolean(data?.hasMore));
    } catch {
      /* 加载更多失败就保持现状 */
    } finally {
      setCommentsLoading(false);
    }
  }

  // 没从详情页带集数过来（例如手机投屏）时，自己拉一次，保证「下一集」可用；
  // 顺带记下每集的 vid（v0xxx）——评论/弹幕接口要用它当 group_id。
  useEffect(() => {
    // 有 social（红果在线剧）时即使带过来了 episodes 也要拉一次 detail —— 弹幕/评论要 vid。
    // 本地文件 / 其它设备成品 / 私密源不需要。
    if (!hasSocial || localTaskId || remoteUrl) return;
    let alive = true;
    call<{ episodes: number[]; vids?: string[] }>('catalog.detail', { id, source })
      .then((data) => {
        if (!alive) return;
        if (Array.isArray(data?.episodes)) setList(data.episodes);
        if (Array.isArray(data?.vids)) setVids(data.vids);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, source, localTaskId]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    setUrl('');
    decryptRef.current = null;
    setCachedTip(false);
    holdLoading.current = false;
    // 换集：清掉上一集的播放位置/时长，避免弹幕用「新 vid + 旧时长」重复拉一次，
    // 也避免新集开头 1 秒还命中上一集的弹幕时间窗
    setDuration(0);
    setPlaySec(0);
    setDanmaku([]);

    // 别的设备上的成品：本机能解 H.265 就原样播（零转码、可随意拖进度）；
    // 本机解不了就直接走转码版，不要先黑屏失败一次再回退
    if (remoteUrl) {
      const transcode = !hevcOk || remoteFallback;
      setTranscoding(transcode);
      setKind(transcode ? 'hls' : 'file');
      setUrl(transcode ? `${remoteUrl}${remoteUrl.includes('?') ? '&' : '?'}h264=1` : remoteUrl);
      setLoading(transcode);
      return () => {
        alive = false;
      };
    }

    const job = localTaskId
      ? call<{ url: string; rawUrl?: string }>('downloads.play', { id: localTaskId, index: 0, hevc: hevcOk })
      : call<{ url: string; kind: 'hls' | 'file' | 'stream'; decrypt?: { url: string; key: string } }>('catalog.play', { source, id, episode, hevc: hevcOk });
    job
      .then((result) => {
        if (!alive) return;
        const nextKind = (result as { kind?: 'hls' | 'file' | 'stream' }).kind;
        setKind(nextKind === 'hls' ? 'hls' : 'file');
        const encrypted = (result as { decrypt?: { url: string; key: string } }).decrypt || null;
        decryptRef.current = encrypted;
        // 加密集的地址是秒回的，遮罩要留到第一帧出来（loadeddata 那边才撤）
        holdLoading.current = Boolean(encrypted);
        setUrl(result.url);
      })
      .catch((issue) => {
        if (alive) setError(errorText(issue));
      })
      .finally(() => {
        if (alive && !holdLoading.current) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [source, id, episode, localTaskId, remoteUrl, attempt, hevcOk, remoteFallback]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !url) return;
    let alive = true;
    let hls: Hls | null = null;

    // 服务端已经告诉我们这是 m3u8 还是 mp4：m3u8 必须走 hls.js，直接塞给 video 只会一直转圈
    if (kind === 'hls' && Hls.isSupported()) {
      // 关掉 worker：打包后的页面是 file:// 源，CSP/Blob worker 在个别机器上会被拦，
      // 拦了以后 hls.js 没有任何提示地停住。多线程解码这点收益不值得冒这个风险。
      // 清单给 30 秒：后端转发时第一张清单要经服务器代理去源站取（帝果直连会先撞一次），
      // 默认 10 秒不够；解析阶段的错误已经在 catalog.play 里抛出来了，这里只会是取流慢
      hls = new Hls({ enableWorker: false, lowLatencyMode: false, maxBufferLength: 30, manifestLoadingTimeOut: 30000, manifestLoadingMaxRetry: 2 });
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return;
        hls?.destroy();
        hls = null;
        setError(`流解析失败（${data.details || data.type}）`);
      });
      hls.loadSource(url);
      hls.attachMedia(video);
    } else {
      video.src = url;
    }

    const resume = Number(localStorage.getItem(`pos:${source}:${id}:${episode}`) || 0);
    const startAt = episode === 1 && position ? position / 1000 : resume;
    const onLoaded = () => {
      if (Number.isFinite(video.duration) && video.duration > 0) setDuration(video.duration);
      if (startAt > 5 && Number.isFinite(video.duration) && startAt < video.duration - 10) {
        video.currentTime = startAt;
      }
      void video.play().catch(() => undefined);
    };
    video.addEventListener('loadedmetadata', onLoaded, { once: true });
    // 边下边解时地址是秒回的，遮罩不能跟着地址一起收 —— 等第一帧真的解出来再撤
    const onReady = () => setLoading(false);
    video.addEventListener('loadeddata', onReady);

    /**
     * 先流式出画面，再在后台把这一集完整落成 mp4。
     * 落好之后把同一路视频的源换成本地文件（带 Range），从这一刻起进度条能往前拖、
     * 时长也不再是 ∞。换源时把当前播放位置带过去，画面不会跳回开头。
     */
    let swapping = false;
    let cacheTimer = 0;
    const startCache = () => {
      if (swapping || !decryptRef.current || localTaskId || remoteUrl) return;
      swapping = true;
      void call<{ url: string } | null>('player.cacheEpisode', { source, id, episode, hevc: hevcOk })
        .then((result) => {
          if (!alive || !result?.url) return;
          const at = video.currentTime;
          const playing = !video.paused;
          video.src = result.url;
          video.addEventListener(
            'loadedmetadata',
            () => {
              if (!alive) return;
              if (Number.isFinite(video.duration) && at > 0 && at < video.duration - 1) video.currentTime = at;
              if (playing) void video.play().catch(() => undefined);
              setCachedTip(true);
              window.setTimeout(() => setCachedTip(false), 6000);
            },
            { once: true },
          );
        })
        .catch(() => undefined);
    };
    // 首帧出来先别急着抢带宽：等开头那段缓冲稳住再去后台拉整集
    const kickCache = () => {
      if (cacheTimer || swapping) return;
      cacheTimer = window.setTimeout(startCache, 8000);
    };
    video.addEventListener('loadeddata', kickCache);

    // 远端成品如是 H.265：有声音、进度在走，但 videoWidth 永远是 0。
    // 这里一旦发现「能播但没画面」，就切到媒体服务的转码版重来一次。
    const checkPicture = () => {
      if (video.videoWidth > 0) {
        // 转码场景遮罩要留到第一帧真的出来，别让人对着黑屏猜
        setLoading(false);
        return;
      }
      if (!remoteUrl || remoteFallback) return;
      setRemoteFallback(true);
    };
    const onPictureError = () => {
      setLoading(false);
      if (remoteUrl) {
        if (!remoteFallback && video.error && video.error.code === 4) setRemoteFallback(true);
        return;
      }
      // 加密流边下边解失败（密钥过期 / ffmpeg 起不来）：把原因摆出来，别一直转圈
      const code = video.error?.code;
      setError(code === 4 ? '这一集解不出来，密钥可能已过期，点「重试」重新取一次地址' : '这一集播放失败，点「重试」再试一次');
    };
    video.addEventListener('loadeddata', checkPicture);
    video.addEventListener('error', onPictureError);

    const save = () => {
      if (video.currentTime > 5) localStorage.setItem(`pos:${source}:${id}:${episode}`, String(video.currentTime));
    };
    const timer = window.setInterval(save, 5000);
    // 1s 一跳的播放秒数，驱动弹幕时间轴
    const tick = window.setInterval(() => {
      const t = Math.floor(video.currentTime || 0);
      setPlaySec((prev) => (prev === t ? prev : t));
    }, 1000);
    const onEnded = () => {
      save();
      const next = (list.length ? list : episodes || []).find((number) => number > episode);
      if (next) onEpisode(next);
    };
    video.addEventListener('ended', onEnded);

    return () => {
      alive = false;
      window.clearInterval(timer);
      window.clearInterval(tick);
      video.removeEventListener('ended', onEnded);
      video.removeEventListener('loadeddata', onReady);
      video.removeEventListener('loadeddata', kickCache);
      window.clearTimeout(cacheTimer);
      video.removeEventListener('loadeddata', checkPicture);
      video.removeEventListener('error', onPictureError);
      if (hls) hls.destroy();
      else video.removeAttribute('src');
    };
    // position 只在首次挂载时生效，换集不该再跳回手机的位置
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, kind, source, id, episode, remoteUrl, remoteFallback]);

  const numbers = list.length ? list : episodes || [];
  const index = numbers.indexOf(episode);
  const next = index >= 0 ? numbers[index + 1] : undefined;
  const prev = index > 0 ? numbers[index - 1] : undefined;

  /**
   * 滚轮切集：向下滚下一集，向上滚上一集。
   * 600ms 内只认一次 —— 触控板/滚轮一次拨动会连着发好几个 wheel 事件，
   * 不节流就会一口气跳过五六集。本地成品和其它设备的成品是单个文件，不切。
   */
  const onWheel = (event: React.WheelEvent) => {
    if (localTaskId || remoteUrl) return;
    if (Math.abs(event.deltaY) < 8) return;
    const now = Date.now();
    if (now - wheelAt.current < 600) return;
    const target = event.deltaY > 0 ? next : prev;
    if (!target) return;
    wheelAt.current = now;
    onEpisode(target);
  };

  return (
    <div className="page player-page" onWheel={onWheel}>
      <header className="player-head">
        <button type="button" className="ghost back" onClick={onClose}>
          ← 返回
        </button>
        <div className="player-title">
          <h1>{title || '正在播放'}</h1>
          <p>
            {localTaskId
              ? '本地文件 · 合并成品'
              : remoteUrl
                ? `其它设备 · 在线播放${transcoding ? ' · 本机转码' : ' · 不转码'}`
                : `第 ${episode} 集${source === 'huangguo' ? ' · 私密模式' : ''}`}
          </p>
        </div>
        <div className="player-nav">
          {!localTaskId && !remoteUrl && (
            <>
              <button type="button" className="ghost" disabled={!prev} onClick={() => prev && onEpisode(prev)}>
                上一集
              </button>
              <button type="button" className="ghost" disabled={!next} onClick={() => next && onEpisode(next)}>
                下一集
              </button>
            </>
          )}
        </div>
      </header>

      <div className="player-stage">
        {error ? (
          <div className="player-error">
            <h3>播放失败</h3>
            <p>{error}</p>
            <button type="button" className="primary" onClick={() => setAttempt((value) => value + 1)}>
              重试
            </button>
          </div>
        ) : (
          <>
            <video ref={videoRef} controls playsInline preload="auto" />
            {/* 弹幕层：当前秒 ±1.5s 内的弹幕，从右往左飘。纯展示，不吃视频的点击。 */}
            {hasSocial && danmakuOn && !loading && (
              <div className="danmaku-layer" aria-hidden="true">
                {danmaku
                  .filter((d) => d.timeMS / 1000 >= playSec - 0.5 && d.timeMS / 1000 <= playSec + 2.5)
                  .slice(0, 24)
                  .map((d, i) => (
                    <span key={d.id || i} className="danmaku-item" style={{ top: `${6 + (i % 10) * 8}%` }}>
                      {d.text}
                    </span>
                  ))}
              </div>
            )}
            {cachedTip && !error && <div className="player-tip">已缓存到本机，现在可以拖动进度条了</div>}
            {/* 首帧没出来前：铺一张模糊放大裁剪的封面填满播放器，图片加载好/视频能播就撤掉。
                不再显示「正在准备播放（Ns）」倒计时——那只会让人以为卡住。 */}
            {loading && (
              <div className="player-loading">
                {cover && (
                  <div
                    className="player-loading-cover"
                    style={{ backgroundImage: `url("${pickCover(cover, title, seriesId || id).replace(/"/g, '%22')}")` }}
                  />
                )}
                <div className="player-loading-badge">
                  {transcoding ? '本机转码中，马上就好' : '正在加载'}
                </div>
              </div>
            )}
            {/* 播放控制：弹幕开关 + 评论入口 */}
            {hasSocial && (
              <div className="player-social-bar">
                <button
                  type="button"
                  className={`soc-btn${danmakuOn ? ' on' : ''}`}
                  onClick={() => setDanmakuOn((v) => !v)}
                  title={danmakuOn ? '关闭弹幕' : '打开弹幕'}
                >
                  {danmakuOn ? '弹 开' : '弹 关'}
                </button>
                <button type="button" className="soc-btn" onClick={() => setCommentsOpen(true)} title="查看评论">
                  评论 {comments.length ? comments.length : ''}
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {commentsOpen && (
        <div className="comments-mask" onClick={() => setCommentsOpen(false)}>
          <aside className="comments-panel" onClick={(e) => e.stopPropagation()}>
            <div className="comments-head">
              <h3>本集评论</h3>
              <button type="button" className="ghost" onClick={() => setCommentsOpen(false)}>关闭</button>
            </div>
            <div className="comments-body">
              {commentsLoading && comments.length === 0 ? (
                <p className="comments-tip">评论加载中…</p>
              ) : comments.length === 0 ? (
                <p className="comments-tip">这一集还没有评论</p>
              ) : (
                <>
                  {comments.map((c) => (
                    <div key={c.id} className="comment-row">
                      <div className="comment-avatar">
                        {c.avatar ? <img src={c.avatar} alt="" referrerPolicy="no-referrer" /> : <span>{c.author.slice(0, 1) || '评'}</span>}
                      </div>
                      <div className="comment-main">
                        <div className="comment-author">{c.author || '网友'}</div>
                        <div className="comment-text">{c.content}</div>
                        {c.likes > 0 && <div className="comment-likes">♥ {c.likes}</div>}
                      </div>
                    </div>
                  ))}
                  {commentsMore && (
                    <button type="button" className="ghost comments-more" onClick={loadMoreComments} disabled={commentsLoading}>
                      {commentsLoading ? '加载中…' : '加载更多'}
                    </button>
                  )}
                </>
              )}
            </div>
          </aside>
        </div>
      )}

      <p className="player-hint">
        在线播放由本机解析；滚轮上下可以切换上一集 / 下一集。已下载的剧集在「我的 · 下载」里点「播放本地」，速度更快也不吃网络。
      </p>
    </div>
  );
}
