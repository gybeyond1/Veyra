import { useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import { call, errorText } from '../api';
import { pickCover } from '../titleCover';
import type { CommentItem, DanmakuItem, SeriesDetail, RelatedItem, ProducerInfo, DownloadTarget, DownloadDispatchResult } from '@shared/types';
import Cover from '../components/Cover';
import { rememberCover } from '../titleCover';

interface Props {
  source: 'hongguo' | 'huangguo';
  id: string;
  episode: number;
  title: string;
  /** 首帧出来前铺满播放器的封面（模糊放大裁剪），加载好直接播 */
  cover?: string;
  /** 从详情页带过来的剧情简介：详情接口拿不到简介时用它兜底 */
  description?: string;
  /** 保留兼容：App 会传，播放器本身不依赖它 */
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
  /** 融合页：下载成功后刷新「我的」任务数 */
  onDownloaded?: () => void;
  /** 融合页：点相关作品进另一部剧的详情 */
  onOpenRelated?: (id: string, fb: { title: string; cover: string; episodeLabel?: string; description?: string }) => void;
  notify?: (text: string, tone?: 'info' | 'error') => void;
}

/**
 * 桌面端播放器。
 *
 * 在线内容不直接连源站：交给主进程的媒体服务转一手（hls.js 带不了 Referer，
 * 红果的 CENC 流浏览器也解不了）。本地已下载的 mp4 走同一个服务的 /file。
 */
export default function PlayerPage({ source, id, episode, title, cover, description, position, localTaskId, remoteUrl, episodes, onClose, onEpisode, onDownloaded, onOpenRelated, notify }: Props) {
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
  /** 加密集的远端直链 + 密钥：说明这集是边下边解的（首帧要靠它留遮罩） */
  const decryptRef = useRef<{ url: string; key: string } | null>(null);

  /* ---- 弹幕 / 评论：完全独立于播放链路，拿不到数据也不影响播放 ---- */
  /** 本剧各集的 vid，评论/弹幕接口要用它当 group_id（不是集号） */
  const vidsRef = useRef<string[]>([]);
  const [danmakuOn, setDanmakuOn] = useState(false);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [danmaku, setDanmaku] = useState<DanmakuItem[]>([]);
  const [comments, setComments] = useState<CommentItem[]>([]);
  const [commentsLoading, setCommentsLoading] = useState(false);
  /** 评论分页：游标 + 是否还有下一页；滚到底自动续拉，不再只显示 20 条 */
  const [commentsCursor, setCommentsCursor] = useState('');
  const [commentsHasMore, setCommentsHasMore] = useState(false);
  const [commentsLoadingMore, setCommentsLoadingMore] = useState(false);
  const commentsBodyRef = useRef<HTMLDivElement | null>(null);
  const commentsFetchingRef = useRef(false);
  /** 弹幕/评论取数失败的真实原因（本地签名/网络），显示出来而不是静默空屏 */
  const [danmakuError, setDanmakuError] = useState('');
  const [commentsError, setCommentsError] = useState('');
  /** 已拉取弹幕覆盖到的毫秒时间点：播到窗口末尾就接着拉下一段，弹幕不会断 */
  const danmakuUntil = useRef(0);
  const danmakuFetching = useRef(false);
  /** 每条弹幕首次进入画面的播放秒数：据此算一次固定 animationDelay，之后不再变 */
  const danmakuBorn = useRef<Map<string, number>>(new Map());
  /** 每条弹幕 id 分配到的轨道（0-5），一旦分配就固定，避免重排导致跳轨/重叠 */
  const danmakuLane = useRef<Map<string, number>>(new Map());
  /** 当前视频时间（秒），弹幕按时间轴挂载；只在弹幕开启时更新，避免每 250ms 全量重渲染 */
  const [playTime, setPlayTime] = useState(0);
  /** 只有红果在线内容才有弹幕评论；本地文件/其它设备/私密源不显示入口 */
  const canSocial = source === 'hongguo' && !localTaskId && !remoteUrl;

  /* ---- 融合页右侧详情栏：复用详情页的数据，本地/投屏时优雅降级（只显示带入的标题封面） ---- */
  const [seriesDetail, setSeriesDetail] = useState<SeriesDetail | null>(null);
  const [related, setRelated] = useState<RelatedItem[]>([]);
  const [producer, setProducer] = useState<ProducerInfo | null>(null);
  const [bookmarked, setBookmarked] = useState(false);
  const [bookmarkBusy, setBookmarkBusy] = useState(false);
  /** 视频真实宽高比：加载元数据后据此让播放器窗口自适应（横屏宽框/竖屏竖框），默认 16:9 */
  const [videoRatio, setVideoRatio] = useState(16 / 9);
  const isPortrait = videoRatio < 1;
  /** 选集分组：竖屏留在右卡内 5 列、行数按卡片能放下的高度动态算（不滚动，放不下进下一组）；
   *  横屏选集拆到播放器下方铺两行 12 列 × 2 行=24 集/页。末行不足用占位补齐保证排版工整。 */
  const [portraitRows, setPortraitRows] = useState(6);
  const EP_COLS = isPortrait ? 5 : 12;
  const EP_PER_GROUP = isPortrait ? EP_COLS * portraitRows : EP_COLS * 2;
  const [epGroup, setEpGroup] = useState(0);
  /** 竖屏选集网格容器：测它能放几行，动态决定每页集数 */
  const epGridRef = useRef<HTMLDivElement>(null);
  /** 下载：选集模式 + 目标 */
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [targets, setTargets] = useState<DownloadTarget[]>([]);
  const [target, setTarget] = useState('local');
  const [downloading, setDownloading] = useState(false);

  /* ---- 自定义播放控制条状态（弃用原生 controls，去掉三点菜单、倍速/画中画提到控件条）---- */
  const [playing, setPlaying] = useState(false);
  const [curTime, setCurTime] = useState(0);
  const [totalTime, setTotalTime] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [rate, setRate] = useState(1);
  const [rateOpen, setRateOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isPip, setIsPip] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  /** 拖动进度条时暂停 timeupdate 回填，避免和手拖位置打架 */
  const seekingRef = useRef(false);
  /** Document PiP 状态：piP 窗口里放的是同一个 video 元素，切集/播放暂停都走这里的回调 */
  const pipActiveRef = useRef(false);
  const pipNavRef = useRef<{ prev?: number; next?: number; go: (n: number) => void; togglePlay: () => void }>({ go: () => {}, togglePlay: () => {} });
  const finishPipRef = useRef<() => void>(() => {});

  /**
   * 竖屏右卡高度固定（与播放器等高），选集区吃掉剩余高度且不滚动。
   * 这里测出网格容器能完整放下几行（行高 42 + 间距 8 = 50px），动态决定每页集数：
   * 放不下的自动进下一分组，用户不用滚滚轮，卡片也不会出现滚动条。
   */
  useEffect(() => {
    if (!isPortrait) return;
    const el = epGridRef.current;
    if (!el) return;
    let raf = 0;
    const measure = () => {
      window.cancelAnimationFrame(raf);
      raf = window.requestAnimationFrame(() => {
        const h = el.clientHeight;
        if (h <= 0) return;
        const rows = Math.max(1, Math.floor((h + 8) / 50));
        setPortraitRows((cur) => (cur === rows ? cur : rows));
      });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      window.cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [isPortrait]);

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

  // 没从详情页带集数过来（例如手机投屏）时，自己拉一次，保证「下一集」可用；
  // 顺便把 vids 记下来给弹幕/评论用（拿不到就算了，不影响播放）
  useEffect(() => {
    if (localTaskId || remoteUrl) return;
    let alive = true;
    call<SeriesDetail>('catalog.detail', { id, source })
      .then((data) => {
        if (!alive || !data) return;
        if (Array.isArray(data.episodes) && data.episodes.length && !(episodes && episodes.length)) setList(data.episodes);
        if (Array.isArray(data.vids)) vidsRef.current = data.vids;
        setSeriesDetail(data);
        // 详情接口带回的好封面记下来，右侧封面卡片就不会露出坏链占位
        if (data.cover) rememberCover(data.title || title, data.cover, id);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, source, localTaskId, episode]);

  // 相关作品 + 制作方：主详情就绪后异步填，失败就隐藏，不阻塞播放
  useEffect(() => {
    if (!canSocial) return;
    let alive = true;
    call<RelatedItem[]>('catalog.related', { id })
      .then((items) => { if (alive && Array.isArray(items)) setRelated(items); })
      .catch(() => undefined);
    call<ProducerInfo | null>('catalog.producer', { id })
      .then((p) => { if (alive && p?.name) setProducer(p); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [canSocial, id]);

  // 收藏状态：进入时查一次，关后端/未登录保持未收藏
  useEffect(() => {
    if (!id) return;
    let alive = true;
    call<{ bookmarked: boolean }>('library.bookmarkState', { id })
      .then((res) => { if (alive) setBookmarked(Boolean(res?.bookmarked)); })
      .catch(() => { if (alive) setBookmarked(false); });
    return () => { alive = false; };
  }, [id]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    setUrl('');
    decryptRef.current = null;
    holdLoading.current = false;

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

    /**
     * 红果在线集「缓存优先」：后台把整集落成完整 mp4 再播。
     * 这样进度条一开始就是完整时长、能拖、中途不切源（不会播到几秒卡一下），
     * 正好对上「一次全加载好、知道一集多长」的诉求。缓存期间用模糊封面垫底。
     * 缓存失败（网络/时间问题）才回退到 stream 边下边解，保证还能播。
     */
    const streamFallback = () =>
      call<{ url: string; kind: 'hls' | 'file' | 'stream'; decrypt?: { url: string; key: string } }>(
        'catalog.play', { source, id, episode, hevc: hevcOk },
      );
    const job = localTaskId
      ? call<{ url: string; rawUrl?: string }>('downloads.play', { id: localTaskId, index: 0, hevc: hevcOk })
      : source === 'hongguo'
        ? call<{ url: string } | null>('player.cacheEpisode', { source, id, episode, hevc: hevcOk })
            .then((cached) => (cached?.url ? { url: cached.url, kind: 'file' as const } : streamFallback()))
            .catch(streamFallback)
        : streamFallback();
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
      if (startAt > 5 && Number.isFinite(video.duration) && startAt < video.duration - 10) {
        video.currentTime = startAt;
      }
      void video.play().catch(() => undefined);
    };
    video.addEventListener('loadedmetadata', onLoaded, { once: true });
    // 边下边解时地址是秒回的，遮罩不能跟着地址一起收 —— 等第一帧真的解出来再撤
    const onReady = () => setLoading(false);
    video.addEventListener('loadeddata', onReady);

    /* ---- 自定义控制条：把原生播放状态同步到 React ---- */
    const onTime = () => {
      if (!seekingRef.current) setCurTime(video.currentTime || 0);
      if (Number.isFinite(video.duration)) setTotalTime(video.duration || 0);
      if (video.buffered.length) {
        const end = video.buffered.end(video.buffered.length - 1);
        setBuffered(Number.isFinite(video.duration) && video.duration > 0 ? Math.min(end, video.duration) : end);
      }
    };
    const onMeta = () => {
      setTotalTime(Number.isFinite(video.duration) ? video.duration : 0);
      // 按视频真实宽高比自适应播放器窗口：横屏宽框、竖屏竖框，不再永远 16:9 留大片黑边
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        const ratio = video.videoWidth / video.videoHeight;
        if (Number.isFinite(ratio) && ratio > 0.3 && ratio < 4) setVideoRatio(ratio);
      }
    };
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    video.addEventListener('timeupdate', onTime);
    video.addEventListener('progress', onTime);
    video.addEventListener('durationchange', onMeta);
    video.addEventListener('loadedmetadata', onMeta);
    video.addEventListener('play', onPlay);
    video.addEventListener('pause', onPause);
    setPlaying(!video.paused);
    setMuted(video.muted);
    setVolume(video.volume);
    setRate(video.playbackRate || 1);

    // 播放本集时后台预缓存下一集，点「下一集」就是完整文件秒开
    let preCacheNext = 0;
    if (!localTaskId && !remoteUrl && source === 'hongguo') {
      preCacheNext = window.setTimeout(() => {
        void call('player.cacheEpisode', { source, id, episode: episode + 1, hevc: hevcOk }).catch(() => undefined);
      }, 4000);
    }

    /**
     * 对齐手机端：一路 stream 从头播到尾，中途不换源。
     * 以前播到 8 秒会把 src 切成本地 mp4，切的那一下必卡，还容易把 ended 事件弄丢
     * （换源后新的媒体还没注册监听）。手机端 ExoPlayer 就是边下边缓存、从不切源，
     * 所以那么流畅。想拖动进度：看完一次后本地已有完整文件，下次进来直接是 file 可拖。
     */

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
      // 对齐手机端：红果在线内容边播边写观看历史（pull→改→push，未登录/关后端时静默失败）
      if (canSocial && Number.isFinite(video.duration) && video.duration > 0 && video.currentTime > 2) {
        void call('library.record', {
          id, episode,
          position: Math.floor(video.currentTime * 1000),
          duration: Math.floor(video.duration * 1000),
          title, cover: cover || '',
          episodeCount: (list.length ? list : episodes || []).length,
          completed: video.currentTime >= video.duration - 1,
        }).catch(() => undefined);
      }
    };
    const timer = window.setInterval(save, 5000);
    let advanced = false;
    const goNext = () => {
      if (advanced) return;
      advanced = true;
      save();
      const numbers = list.length ? list : episodes || [];
      const idx = numbers.indexOf(episode);
      // 优先按集数顺序取下一集；没有列表时用集号+1 兜底，保证「播完跳下一集」一定生效
      const next = (idx >= 0 ? numbers[idx + 1] : undefined) ?? (numbers.length ? undefined : episode + 1);
      if (next) onEpisode(next);
    };
    video.addEventListener('ended', goNext);
    // 保险：有些机器 stream 播到末尾不派发 ended，这里detect「卡在末尾」补一次
    const onProgress = () => {
      if (!Number.isFinite(video.duration) || video.duration <= 0) return;
      if (video.currentTime >= video.duration - 0.6 && !video.paused) goNext();
    };
    video.addEventListener('timeupdate', onProgress);

    return () => {
      alive = false;
      window.clearInterval(timer);
      window.clearTimeout(preCacheNext);
      video.removeEventListener('ended', goNext);
      video.removeEventListener('timeupdate', onProgress);
      video.removeEventListener('timeupdate', onTime);
      video.removeEventListener('progress', onTime);
      video.removeEventListener('durationchange', onMeta);
      video.removeEventListener('loadedmetadata', onMeta);
      video.removeEventListener('play', onPlay);
      video.removeEventListener('pause', onPause);
      video.removeEventListener('loadeddata', onReady);
      video.removeEventListener('loadeddata', checkPicture);
      video.removeEventListener('error', onPictureError);
      if (hls) hls.destroy();
      else video.removeAttribute('src');
    };
    // position 只在首次挂载时生效，换集不该再跳回手机的位置
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, kind, source, id, episode, remoteUrl, remoteFallback]);

  const vid = vidsRef.current[episode - 1] || '';

  /* ---- 弹幕：一次拉整集，播到覆盖末尾再续拉，绝不再「飘两下就没」 ---- */
  useEffect(() => {
    if (!canSocial || !danmakuOn || !vid) return;
    let alive = true;
    setDanmaku([]);
    danmakuUntil.current = 0;
    danmakuBorn.current.clear();
    setDanmakuError('');
    return () => { alive = false; };
  }, [canSocial, danmakuOn, vid, id, episode]);

  // 拉取一段弹幕（从 from 毫秒起，覆盖到整集末尾），追加去重；失败把原因显示出来
  const fetchDanmaku = (from: number) => {
    if (!vid || danmakuFetching.current) return;
    danmakuFetching.current = true;
    // start 必须是「毫秒」：接口按 start_offset_time(ms) 返回从该时间点起的一段弹幕（一段约 30s）。
    // 之前误传秒（from/1000），导致续拉每次都取回开头 30s、随后被判成已取到 30 分钟处而停止 ——
    // 漫剧开头弹幕密集看着正常，真人短剧开头没弹幕就整集空屏。手机端传的就是毫秒。
    call<{ items: DanmakuItem[]; nextMS?: number; durationMS?: number }>(
      'catalog.danmaku', { series: id, episode: vid, start: Math.floor(from), duration: 1800000 },
    )
      .then((data) => {
        if (!Array.isArray(data?.items)) { setDanmakuError('弹幕接口没返回数据'); return; }
        setDanmakuError('');
        setDanmaku((current) => {
          const merged = [...current];
          const seen = new Set(merged.map((d) => d.id));
          for (const d of data.items) if (!seen.has(d.id)) { merged.push(d); seen.add(d.id); }
          merged.sort((a, b) => a.timeMS - b.timeMS);
          return merged;
        });
        const until = typeof data.nextMS === 'number' && data.nextMS > from ? data.nextMS : from + 1800000;
        danmakuUntil.current = until;
      })
      .catch((issue) => {
        setDanmakuError(`弹幕取数失败：${errorText(issue)}`);
      })
      .finally(() => { danmakuFetching.current = false; });
  };

  /* ---- 评论：抽屉打开时拉第一页，失败显示真实原因，不阻断播放 ---- */
  useEffect(() => {
    if (!canSocial || !commentsOpen || !vid) return;
    let alive = true;
    setCommentsLoading(true);
    setCommentsError('');
    setComments([]);
    setCommentsCursor('');
    setCommentsHasMore(false);
    commentsFetchingRef.current = true;
    call<{ items: CommentItem[]; nextCursor: string; hasMore: boolean }>('catalog.comments', { series: id, episode: vid, cursor: '' })
      .then((data) => {
        if (!alive) return;
        if (Array.isArray(data?.items)) {
          setComments(data.items);
          setCommentsCursor(String(data.nextCursor || ''));
          setCommentsHasMore(Boolean(data.hasMore));
        } else setCommentsError('评论接口没返回数据');
      })
      .catch((issue) => { if (alive) setCommentsError(`评论取数失败：${errorText(issue)}`); })
      .finally(() => { if (alive) { setCommentsLoading(false); commentsFetchingRef.current = false; } });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canSocial, commentsOpen, vid, id, episode]);

  /** 评论滚到底续拉下一页：游标来自上一页，去重拼接，没有更多就停 */
  const loadMoreComments = () => {
    if (!vid || commentsLoading || commentsLoadingMore || commentsFetchingRef.current || !commentsHasMore || !commentsCursor) return;
    commentsFetchingRef.current = true;
    setCommentsLoadingMore(true);
    call<{ items: CommentItem[]; nextCursor: string; hasMore: boolean }>('catalog.comments', { series: id, episode: vid, cursor: commentsCursor })
      .then((data) => {
        const more = Array.isArray(data?.items) ? data.items : [];
        setComments((cur) => {
          const seen = new Set(cur.map((c) => c.id));
          return [...cur, ...more.filter((c) => c && !seen.has(c.id))];
        });
        setCommentsCursor(String(data?.nextCursor || ''));
        setCommentsHasMore(Boolean(data?.hasMore));
      })
      .catch(() => setCommentsHasMore(false))
      .finally(() => { setCommentsLoadingMore(false); commentsFetchingRef.current = false; });
  };

  /** 评论列表滚动：距底部 60px 就触发续拉，用户还没碰到底就已经在加载 */
  const onCommentsScroll = (event: React.UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 60) loadMoreComments();
  };

  /** 视频播放时更新弹幕时间轴；首次拉一次，播到覆盖末尾前再续拉下一段 */
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !danmakuOn || !vid) return;
    const tick = () => {
      setPlayTime(video.currentTime);
      const ms = video.currentTime * 1000;
      if (danmakuUntil.current === 0) fetchDanmaku(0);
      else if (ms > danmakuUntil.current - 45000) fetchDanmaku(danmakuUntil.current);
    };
    video.addEventListener('timeupdate', tick);
    return () => video.removeEventListener('timeupdate', tick);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [danmakuOn, url, vid, id]);

  /**
   * 弹幕轨道分配：按出现时间先后给每条弹幕安排一条「空闲」轨道。
   * 一条弹幕从出现到飘出屏幕约 9 秒，这期间它占用的轨道不能再塞新弹幕，
   * 否则两条会在同一高度重叠。轨道一旦分配就固定（存 ref），保证动画不跳。
   * 只提前 0.4s 挂上、飘过后留到 9.3s 才卸，保证每条完整飘出、离屏不突然消失。
   */
  const liveDanmaku = useMemo(() => {
    if (!danmakuOn) return [];
    const window = danmaku.filter((d) => d.timeMS / 1000 >= playTime - 9.3 && d.timeMS / 1000 <= playTime + 0.4);
    // 每条轨道上一条弹幕出现的秒数；-99 表示空闲
    const laneFreeAt = [-99, -99, -99, -99, -99, -99];
    const result: { d: DanmakuItem; born: number; lane: number }[] = [];
    for (const d of window) {
      const appear = d.timeMS / 1000;
      let lane = danmakuLane.current.get(d.id);
      if (lane === undefined) {
        // 找一条在 appear 时刻已经空出来的轨道（上一条飘满 9s 走人）
        let pick = laneFreeAt.findIndex((freeAt) => freeAt <= appear - 9);
        if (pick < 0) {
          // 6 条都在忙：挑最早空出来的那条，宁可挤一点也不堆在同一条
          pick = laneFreeAt.indexOf(Math.min(...laneFreeAt));
        }
        lane = pick;
        danmakuLane.current.set(d.id, lane);
      }
      laneFreeAt[lane] = appear;
      if (!danmakuBorn.current.has(d.id)) danmakuBorn.current.set(d.id, playTime);
      result.push({ d, born: danmakuBorn.current.get(d.id)!, lane });
    }
    return result.slice(-40);
  }, [danmakuOn, danmaku, playTime]);

  const numbers = list.length ? list : episodes || [];
  const index = numbers.indexOf(episode);
  const next = index >= 0 ? numbers[index + 1] : undefined;
  const prev = index > 0 ? numbers[index - 1] : undefined;

  // 右侧详情栏用的标题/封面/简介：详情接口结果优先，点进来带入的兜底
  const detailTitle = seriesDetail?.title || title || '正在播放';
  const detailCover = pickCover(cover || seriesDetail?.cover || '', detailTitle, id);
  const detailDesc = seriesDetail?.description || description || '';
  const detailSub = [seriesDetail?.score ? `评分 ${seriesDetail.score}` : '', seriesDetail?.episodeLabel || '']
    .filter(Boolean).join(' · ');
  // 当前集切到别的分组时，自动翻到那一页
  useEffect(() => {
    if (index < 0) return;
    setEpGroup(Math.floor(index / EP_PER_GROUP));
  }, [index, EP_PER_GROUP]);
  const group = Math.max(0, Math.min(epGroup, Math.ceil(numbers.length / EP_PER_GROUP) - 1));

  const doNotify = (text: string, tone?: 'info' | 'error') => notify?.(text, tone);

  const toggleBookmark = async () => {
    if (bookmarkBusy) return;
    setBookmarkBusy(true);
    try {
      const res = await call<{ bookmarked: boolean }>('library.bookmarkToggle', {
        id, title: detailTitle, cover: detailCover, description: detailDesc,
      });
      setBookmarked(Boolean(res?.bookmarked));
      doNotify(res?.bookmarked ? '已加入收藏（多端同步）' : '已取消收藏');
    } catch (issue) {
      doNotify(`收藏失败：${errorText(issue)}`, 'error');
    } finally {
      setBookmarkBusy(false);
    }
  };

  const beginSelect = () => {
    setSelecting(true);
    setSelected(new Set());
    // 每次进选集都刷一次设备列表
    call<DownloadTarget[]>('downloads.targets')
      .then((list) => {
        setTargets(Array.isArray(list) ? list : []);
        setTarget((cur) => (list.some((t) => t.key === cur && t.available) ? cur : 'local'));
      })
      .catch(() => setTargets([]));
  };

  const doDownload = async (nums: number[]) => {
    if (!nums.length || downloading) return;
    setDownloading(true);
    try {
      const result = await call<DownloadDispatchResult>('downloads.create', {
        id, title: detailTitle, cover: detailCover, source, episodes: nums, target,
      });
      doNotify(result?.message || `已提交：${detailTitle}（${nums.length} 集）`);
      onDownloaded?.();
      setSelecting(false);
      setSelected(new Set());
    } catch (issue) {
      doNotify(errorText(issue), 'error');
    } finally {
      setDownloading(false);
    }
  };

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

  /* ---- 自定义控制条操作 ---- */
  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) void video.play().catch(() => undefined);
    else video.pause();
  };
  const seekTo = (ratio: number) => {
    const video = videoRef.current;
    if (!video) return;
    const dur = Number.isFinite(video.duration) ? video.duration : 0;
    if (dur <= 0) return; // stream 边下边解没有完整时长，不能拖
    video.currentTime = Math.max(0, Math.min(dur - 0.1, ratio * dur));
    setCurTime(video.currentTime);
  };
  const onSeekChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const dur = Number.isFinite(totalTime) ? totalTime : 0;
    if (dur <= 0) return;
    const t = Number(event.target.value);
    setCurTime(t);
    const video = videoRef.current;
    if (video) video.currentTime = t;
  };
  const changeVolume = (value: number) => {
    const video = videoRef.current;
    if (!video) return;
    video.volume = value;
    video.muted = value === 0;
    setVolume(value);
    setMuted(value === 0);
  };
  const toggleMute = () => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = !video.muted;
    setMuted(video.muted);
  };
  const changeRate = (value: number) => {
    const video = videoRef.current;
    if (video) video.playbackRate = value;
    setRate(value);
    setRateOpen(false);
  };
  const toggleFullscreen = () => {
    const stage = stageRef.current;
    if (!stage) return;
    if (!document.fullscreenElement) void stage.requestFullscreen?.().catch(() => undefined);
    else void document.exitFullscreen?.().catch(() => undefined);
  };
  /**
   * 画中画：用 Document PiP 把「同一个 video 元素 + 自定义控件条」搬进浮窗，
   * 而不是原生 video PiP（原生浮窗的「返回标签页」和播放暂停键是浏览器画的，去不掉）。
   * 进入时最小化主窗口，退出时恢复并聚焦；因为搬的是同一个 video，进度无缝续播。
   * 不支持 Document PiP 时退回原生 video PiP，保证至少能用。
   */
  const togglePip = async () => {
    const video = videoRef.current;
    if (!video) return;
    // 已在浮窗里：点控件条上的「画中画」按钮 = 退出并回到 Veyra
    if (pipActiveRef.current) {
      finishPipRef.current();
      return;
    }
    type PipWindow = Window & { document: Document };
    // 正确的 Document PiP 入口是 window.documentPictureInPicture.requestWindow()
    // （不是 document.requestPictureInPicture——那个 API 根本不存在，之前一直误判成不支持、
    //  每次都退回原生浮窗，所以自定义控件和「返回到标签页」的去除从没生效过）。
    // 主进程已加 enable-features=DocumentPictureInPicture，Electron 33 下这个对象可用。
    const dPip = (window as unknown as {
      documentPictureInPicture?: {
        requestWindow: (opts?: { width?: number; height?: number; disallowReturnToOpener?: boolean }) => Promise<PipWindow>;
      };
    }).documentPictureInPicture;
    if (typeof dPip?.requestWindow !== 'function') {
      // 兜底只有原生 video PiP（带浏览器自绘的控件）——仅在没有 Document PiP 的老版本上走到
      try {
        if (document.pictureInPictureElement) await document.exitPictureInPicture();
        else if (document.pictureInPictureEnabled) await video.requestPictureInPicture();
      } catch { /* 浏览器不支持画中画时静默 */ }
      return;
    }
    let pip: PipWindow | null = null;
    try {
      // disallowReturnToOpener 去掉浮窗顶部浏览器画的「返回到标签页」按钮；
      // 关闭/返回完全由我们自定义的「返回 Veyra」按钮接管。
      pip = await dPip.requestWindow({ width: 560, height: 360, disallowReturnToOpener: true });
    } catch {
      /* 用户拒绝或系统不支持：退回原生 */
      try { if (document.pictureInPictureEnabled) await video.requestPictureInPicture(); } catch { /* ignore */ }
      return;
    }
    pipActiveRef.current = true;
    setIsPip(true);

    const pipDoc = pip.document;
    pipDoc.body.innerHTML = '';
    // 浮窗基础样式：黑色底、视频铺满、底部自定义控件条（规格同主控制条）
    const style = pipDoc.createElement('style');
    style.textContent = `
      html,body{margin:0;height:100%;background:#000;overflow:hidden;}
      body{display:flex;align-items:center;justify-content:center;flex-direction:column;}
      .pip-video{width:100%;height:calc(100% - 52px);object-fit:contain;background:#000;}
      .pip-ctrl{width:100%;height:52px;flex:none;display:flex;align-items:center;justify-content:center;gap:8px;
        background:linear-gradient(to top,rgba(0,0,0,.95),rgba(0,0,0,.6));padding:0 10px;box-sizing:border-box;}
      .pip-ctrl button{height:32px;min-width:32px;padding:0 8px;display:inline-flex;align-items:center;justify-content:center;
        border:1px solid rgba(255,255,255,.18);border-radius:8px;background:rgba(255,255,255,.08);color:#eef2f8;
        font-size:13px;line-height:1;cursor:pointer;}
      .pip-ctrl button:hover:not(:disabled){background:rgba(255,255,255,.2);}
      .pip-ctrl button:disabled{opacity:.35;cursor:default;}
      .pip-ctrl button svg{width:18px;height:18px;display:block;}
      .pip-ctrl button.on{color:#f3c669;border-color:rgba(243,198,105,.5);background:rgba(243,198,105,.14);}
    `;
    pipDoc.head.appendChild(style);

    // 搬同一个 video 进浮窗（不新建，进度/解码状态保持）
    video.className = 'pip-video';
    pipDoc.body.appendChild(video);
    void video.play().catch(() => undefined);

    const ctrl = pipDoc.createElement('div');
    ctrl.className = 'pip-ctrl';

    const iconBtn = (title: string, svg: string, onClick: () => void, disabled = false) => {
      const b = pipDoc.createElement('button');
      b.type = 'button';
      b.title = title;
      b.innerHTML = svg;
      b.disabled = disabled;
      b.addEventListener('click', onClick);
      ctrl.appendChild(b);
      return b;
    };
    const prevSvg = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 5h2v14H6zM19 5v14l-11-7z"/></svg>';
    const nextSvg = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M16 5h2v14h-2zM5 5v14l11-7z"/></svg>';
    const playSvg = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15l12-7.5z"/></svg>';
    const pauseSvg = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/></svg>';
    const pipExitSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="2.5" y="4.5" width="19" height="15" rx="2"/><rect x="11.5" y="11.5" width="8" height="6" rx="1" fill="currentColor" stroke="none"/></svg>';

    iconBtn('上一集', prevSvg, () => { const n = pipNavRef.current.prev; if (n) pipNavRef.current.go(n); }, !pipNavRef.current.prev);
    const playBtn = iconBtn('播放/暂停', playing ? pauseSvg : playSvg, () => pipNavRef.current.togglePlay());
    iconBtn('下一集', nextSvg, () => { const n = pipNavRef.current.next; if (n) pipNavRef.current.go(n); }, !pipNavRef.current.next);
    // 画中画按钮：点击退出浮窗、恢复主窗口、接着播放
    const exitBtn = iconBtn('返回 Veyra 继续播放', pipExitSvg, () => finishPipRef.current());
    exitBtn.classList.add('on');

    // 同步浮窗里的播放/暂停图标
    const onPlay = () => { playBtn.innerHTML = pauseSvg; };
    const onPause = () => { playBtn.innerHTML = playSvg; };
    video.addEventListener('play', onPlay);
    video.addEventListener('pause', onPause);
    pipDoc.body.appendChild(ctrl);

    // 退出：把 video 搬回播放器、恢复主窗口、关掉浮窗。用 ref 保证浮窗按钮拿到最新函数。
    const finish = () => {
      if (!pipActiveRef.current) return;
      pipActiveRef.current = false;
      video.removeEventListener('play', onPlay);
      video.removeEventListener('pause', onPause);
      video.className = '';
      const stage = stageRef.current;
      if (stage) stage.insertBefore(video, stage.firstChild);
      void video.play().catch(() => undefined);
      setIsPip(false);
      try { pip?.close(); } catch { /* ignore */ }
      void call('app.restore').catch(() => undefined);
    };
    finishPipRef.current = finish;
    // 浮窗关闭检测：Document PiP 浮窗创建时其初始 about:blank 文档会立刻触发一次
    // pagehide（Electron 33 实测），旧代码据此马上 finish() 把视频搬回、关掉浮窗，
    // 表现为「点了画中画没反应」。给 pagehide 加 1200ms 创建宽限期忽略这次误触发；
    // 用户之后点浮窗自带 ✕ 触发的 pagehide 才真正 finish()，且此时文档还在、能搬回视频。
    const pipStartedAt = Date.now();
    pip.addEventListener('pagehide', () => {
      // 忽略创建瞬间 about:blank 文档卸载的那次误触发；真正的关闭由下面的宽限期末端检查 + 后续 pagehide 兜住
      if (Date.now() - pipStartedAt < 1200) return;
      finish();
    });
    // 宽限期末端检查一次：用户若在 1.2s 内就关了浮窗，那次 pagehide 被上面忽略了，这里补收尾
    window.setTimeout(() => {
      if (pipActiveRef.current && pip.closed) finish();
    }, 1300);
    // 进入浮窗后最小化主窗口
    void call('app.minimize').catch(() => undefined);
  };

  // 浮窗控件回调始终指向最新的集数/操作函数
  useEffect(() => {
    pipNavRef.current = { prev, next, go: onEpisode, togglePlay };
  }, [prev, next, onEpisode, playing]);
  const fmtTime = (seconds: number) => {
    if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
    const s = Math.floor(seconds);
    const m = Math.floor(s / 60);
    const h = Math.floor(m / 60);
    const mm = m % 60;
    const ss = s % 60;
    return h > 0
      ? `${h}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`
      : `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  };

  // 全屏状态同步（用户按 Esc 退出时也要更新按钮）
  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  // 卸载时若还在画中画里：把 video 搬回、恢复主窗口，避免浮窗残留一个断链的播放器
  useEffect(() => () => {
    if (pipActiveRef.current) finishPipRef.current();
  }, []);

  // 选集区块：竖屏留在右详情卡内，横屏移到播放器下方单独成卡铺两行（见下方渲染处）
  const episodesSection = (
    <section className="watch-episodes">
      <header className="section-head">
        <h2>选集</h2>
        <div className="ep-tools">
          {numbers.length > EP_PER_GROUP && (
            <select
              className="ep-group-select"
              value={group}
              onChange={(e) => setEpGroup(Number(e.target.value))}
              aria-label="选集分组"
            >
              {Array.from({ length: Math.ceil(numbers.length / EP_PER_GROUP) }, (_, i) => i).map((i) => (
                <option key={i} value={i}>
                  第 {i * EP_PER_GROUP + 1}-{Math.min((i + 1) * EP_PER_GROUP, numbers.length)} 集
                </option>
              ))}
            </select>
          )}
          {selecting && (
            <label className="ep-all">
              <input
                type="checkbox"
                checked={numbers.slice(group * EP_PER_GROUP, (group + 1) * EP_PER_GROUP).every((n) => selected.has(n))}
                onChange={(e) => {
                  const slice = numbers.slice(group * EP_PER_GROUP, (group + 1) * EP_PER_GROUP);
                  setSelected((cur) => {
                    const nx = new Set(cur);
                    if (e.target.checked) slice.forEach((n) => nx.add(n)); else slice.forEach((n) => nx.delete(n));
                    return nx;
                  });
                }}
              />
              <span>全选本页</span>
            </label>
          )}
          <span className="ep-summary">共 {numbers.length} 集</span>
        </div>
      </header>
      <div className="watch-ep-grid" ref={epGridRef}>
        {numbers.slice(group * EP_PER_GROUP, (group + 1) * EP_PER_GROUP).map((n) => (
          <button
            key={n}
            type="button"
            className={`ep${selecting ? ' selectable' : ''}${selected.has(n) ? ' active' : ''}${n === episode ? ' on' : ''}`}
            title={selecting ? (selected.has(n) ? '取消选中' : '选中这一集') : `播放第 ${n} 集`}
            onClick={() => {
              if (selecting) {
                setSelected((cur) => { const nx = new Set(cur); if (nx.has(n)) nx.delete(n); else nx.add(n); return nx; });
              } else onEpisode(n);
            }}
          >
            {selecting && <span className="ep-box">{selected.has(n) ? '✓' : ''}</span>}
            <span className="ep-num">{n}</span>
            {!selecting && <span className="ep-icon">▶</span>}
          </button>
        ))}
        {/* 末行不足补齐占位，保证每行 EP_COLS 个、排版工整 */}
        {Array.from({ length: (EP_PER_GROUP - (numbers.slice(group * EP_PER_GROUP, (group + 1) * EP_PER_GROUP).length % EP_PER_GROUP)) % EP_PER_GROUP }, (_, i) => (
          <span key={`ph-${i}`} className="ep-ph" aria-hidden="true" />
        ))}
      </div>
    </section>
  );

  // 播放器实际高度（与 stage 内联尺寸一致），传给右详情卡做等高对齐。
  // 竖屏 stage 高度 = min(76vh,620px)；横屏 stage 高度 = 宽 min(56vw,620px) / 宽高比。
  const stageHeightStyle = isFullscreen ? undefined : (isPortrait
    ? { height: 'min(76vh, 620px)', aspectRatio: String(videoRatio) }
    : { width: 'min(56vw, 620px)', aspectRatio: String(videoRatio) });
  const stageHeightVar = isPortrait ? 'min(76vh, 620px)' : `calc(min(56vw, 620px) / ${videoRatio})`;

  return (
    <div className={`page player-page${isPortrait ? ' is-portrait' : ' is-landscape'}`} style={{ '--stage-h': stageHeightVar } as Record<string, string>}>
      {/* 全屏氛围底：模糊裁剪封面铺满整个播放页窗口 */}
      {detailCover && (
        <div
          className="player-backdrop"
          aria-hidden="true"
          style={{ backgroundImage: `url("${detailCover.replace(/"/g, '%22')}")` }}
        />
      )}
      <header className="player-head">
        <button type="button" className="ghost back" onClick={onClose}>
          ← 返回
        </button>
        <div className="player-title">
          <h1>{localTaskId ? '本地文件 · 合并成品' : remoteUrl ? `其它设备 · 在线播放${transcoding ? ' · 本机转码' : ' · 不转码'}` : detailTitle}</h1>
          <p>{localTaskId || remoteUrl ? '' : `第 ${episode} 集${source === 'huangguo' ? ' · 私密模式' : ''}`}</p>
        </div>
      </header>

      {/* 融合布局：左播放器 + 右详情栏，横竖屏统一；桌面宽度足够，控件一行排开不换行 */}
      <div className="player-main">
        <div className="player-left">
      <div
        className={`player-stage${videoRatio < 1 ? ' is-portrait' : ''}`}
        ref={stageRef}
        onWheel={onWheel}
        // 播放器按视频真实比例、贴左上、长边约 560px（约占窗口 1/4）：
        // 竖屏→高度定、宽度随比例收窄；横屏→宽度定、高度随比例收扁。
        // 右栏按 --stage-h 与播放器等高对齐；全屏时交给 CSS :fullscreen 铺满窗口。
        style={stageHeightStyle}
      >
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
            {/* 注意：不能加 disablePictureInPicture，否则下面自绘的画中画按钮点了没反应 */}
            <video ref={videoRef} playsInline preload="auto" controlsList="nodownload noplaybackrate" />
            {/* 时间轴弹幕：只在画面顶部 1/3 飘，pointer-events:none 不挡播放控制 */}
            {canSocial && danmakuOn && liveDanmaku.length > 0 && (
              <div className="danmaku-layer" aria-hidden="true">
                {liveDanmaku.map(({ d, born, lane }) => {
                  // animation-delay 允许为负：负值 = 动画已经飘了这么久。
                  // 这样「开启弹幕时那些已过时间点的弹幕」会直接出现在屏幕对应位置，
                  // 而不是全被 clamp 成 0 一起从右边挤出来（那正是重叠+卡顿的根源）。
                  const delay = d.timeMS / 1000 - born;
                  // 顶部 1/3：6% 起、6 条轨道、每条间隔 5% → 最高 31%；轨道由 lane 固定，不再重叠
                  return (
                    <span
                      key={d.id}
                      className="danmaku-item"
                      style={{ top: `${6 + lane * 5}%`, animationDelay: `${delay}s` }}
                    >
                      {d.text}
                    </span>
                  );
                })}
              </div>
            )}
            {/* ---- 自定义控制条：播放/进度/倍速/画中画/弹幕/评论/上下集/静音/全屏 全在这一条 ---- */}
            <div className="player-controls">
              <input
                className="pc-progress"
                type="range"
                min={0}
                max={totalTime > 0 ? totalTime : 100}
                step={0.1}
                value={totalTime > 0 ? Math.min(curTime, totalTime) : 0}
                onChange={onSeekChange}
                style={{
                  background: `linear-gradient(to right, var(--gold,#f3c669) 0% ${totalTime > 0 ? (curTime / totalTime) * 100 : 0}%, rgba(255,255,255,.3) ${totalTime > 0 ? (curTime / totalTime) * 100 : 0}% ${totalTime > 0 ? (buffered / totalTime) * 100 : 0}%, rgba(255,255,255,.15) ${totalTime > 0 ? (buffered / totalTime) * 100 : 0}% 100%)`,
                }}
                aria-label="播放进度"
              />
              <div className="pc-row">
                <button type="button" className="pc-btn" onClick={togglePlay} title={playing ? '暂停' : '播放'}>
                  {playing ? (
                    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" /></svg>
                  ) : (
                    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4.5v15l12-7.5z" /></svg>
                  )}
                </button>
                {!localTaskId && !remoteUrl && (
                  <>
                    <button type="button" className="pc-btn" disabled={!prev} onClick={() => prev && onEpisode(prev)} title="上一集">
                      <svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor" aria-hidden="true"><path d="M6 5h2v14H6zM19 5v14l-11-7z" /></svg>
                    </button>
                    <button type="button" className="pc-btn" disabled={!next} onClick={() => next && onEpisode(next)} title="下一集">
                      <svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor" aria-hidden="true"><path d="M16 5h2v14h-2zM5 5v14l11-7z" /></svg>
                    </button>
                  </>
                )}
                <span className="pc-time">{fmtTime(curTime)} <i>/</i> {totalTime > 0 ? fmtTime(totalTime) : '--:--'}</span>
                <span className="pc-spacer" />
                {canSocial && (
                  <>
                    <button type="button" className={`pc-text${danmakuOn ? ' on' : ''}`} onClick={() => setDanmakuOn((v) => !v)} title="弹幕开关">弹幕</button>
                    <button type="button" className={`pc-text${commentsOpen ? ' on' : ''}`} onClick={() => setCommentsOpen((v) => !v)} title="评论">评论</button>
                  </>
                )}
                <div className="pc-rate-wrap">
                  <button type="button" className="pc-text" onClick={() => setRateOpen((v) => !v)} title="播放速度">{rate}x</button>
                  {rateOpen && (
                    <div className="pc-rate-menu">
                      {[0.75, 1, 1.25, 1.5, 2].map((r) => (
                        <button type="button" key={r} className={rate === r ? 'on' : ''} onClick={() => changeRate(r)}>
                          {r === 1 ? '正常' : `${r}x`}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <button type="button" className={`pc-btn${isPip ? ' on' : ''}`} onClick={() => void togglePip()} title="画中画">
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                    <rect x="2.5" y="4.5" width="19" height="15" rx="2" />
                    <rect x="11.5" y="11.5" width="8" height="6" rx="1" fill="currentColor" stroke="none" />
                  </svg>
                </button>
                <div className="pc-vol">
                  <button type="button" className="pc-btn" onClick={toggleMute} title={muted ? '取消静音' : '静音'}>
                    {muted || volume === 0 ? (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M4 9v6h4l5 4V5L8 9H4z" fill="currentColor" stroke="none" /><path d="M17 9l4 6M21 9l-4 6" />
                      </svg>
                    ) : (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M4 9v6h4l5 4V5L8 9H4z" fill="currentColor" stroke="none" /><path d="M16.5 8.5a5 5 0 010 7M19 6a8.5 8.5 0 010 12" />
                      </svg>
                    )}
                  </button>
                  <input
                    className="pc-vol-range"
                    type="range"
                    min={0}
                    max={1}
                    step={0.05}
                    value={muted ? 0 : volume}
                    onChange={(e) => changeVolume(Number(e.target.value))}
                    aria-label="音量"
                  />
                </div>
                <button type="button" className="pc-btn" onClick={toggleFullscreen} title={isFullscreen ? '退出全屏' : '全屏'}>
                  {isFullscreen ? (
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M9 3v3.5H5.5M15 3v3.5h3.5M9 21v-3.5H5.5M15 21v-3.5h3.5" />
                    </svg>
                  ) : (
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M3.5 9V5.5H7M20.5 9V5.5H17M3.5 15v3.5H7M20.5 15v3.5H17" />
                    </svg>
                  )}
                </button>
              </div>
            </div>
            {danmakuError && danmakuOn && <div className="social-error">{danmakuError}</div>}
            {/* 首帧没出来前，播放器窗口内铺一张「清晰、裁剪填满」的海报（不模糊）；
                模糊的那张在播放器外做整屏氛围底。加载好直接播，不再显示秒数倒计时。 */}
            {loading && (
              <div className="player-loading">
                {cover && (
                  <div
                    className="player-loading-cover"
                    style={{ backgroundImage: `url("${pickCover(cover, title, id).replace(/"/g, '%22')}")` }}
                  />
                )}
                <div className="player-loading-badge">
                  {transcoding ? '本机转码中，马上就好' : '正在加载'}
                </div>
              </div>
            )}
          </>
        )}
      </div>
        </div>{/* /player-left */}

        {/* 右详情栏：封面 / 标题 / 详情 / 当前集 / 下载收藏 / 选集列表 */}
        <aside className="watch-side">
          <div className="watch-side-head">
            <div className="watch-cover"><Cover src={detailCover} alt={detailTitle} /></div>
            <div className="watch-side-meta">
              <h1>{detailTitle}</h1>
              <p className="watch-sub">{detailSub}</p>
              {producer && (
                <button type="button" className="detail-producer-chip watch-producer" title={`制作方：${producer.name}`}>
                  制作方 · {producer.name}
                </button>
              )}
              {seriesDetail?.tags && seriesDetail.tags.length > 0 && (
                <div className="chips">
                  {seriesDetail.tags.slice(0, 6).map((tag) => <span key={tag} className="chip static">{tag}</span>)}
                </div>
              )}
              <p className="watch-desc">{detailDesc || '暂无简介'}</p>
            </div>
          </div>

          <div className="watch-actions">
            <button
              type="button"
              className={`ghost big${selecting ? ' on' : ''}`}
              disabled={!numbers.length || (localTaskId ? true : false)}
              onClick={() => { if (selecting) { setSelecting(false); setSelected(new Set()); } else beginSelect(); }}
            >
              {selecting ? '取消下载' : '下载'}
            </button>
            <button
              type="button"
              className={`ghost big watch-bookmark${bookmarked ? ' on' : ''}`}
              disabled={bookmarkBusy}
              onClick={() => void toggleBookmark()}
              title={bookmarked ? '取消收藏' : '收藏（多端同步）'}
            >
              {bookmarked ? '★ 已收藏' : '☆ 收藏'}
            </button>
          </div>

          {selecting && (
            <div className="watch-download-bar">
              <label className="dl-target">
                <span>下载到</span>
                <select value={target} onChange={(e) => setTarget(e.target.value)}>
                  {(targets.length ? targets : [{ key: 'local', kind: 'local', name: '本机', hint: '', available: true } as DownloadTarget]).map((item) => (
                    <option key={item.key} value={item.key} disabled={!item.available}>
                      {item.name}{item.hint ? `（${item.hint}）` : ''}{item.available ? '' : ' · 不可用'}
                    </option>
                  ))}
                </select>
              </label>
              <div className="watch-download-actions">
                <button type="button" className="ghost" onClick={() => { setSelecting(false); setSelected(new Set()); }} disabled={downloading}>取消</button>
                <button
                  type="button"
                  className="primary"
                  disabled={downloading || !selected.size}
                  onClick={() => void doDownload([...selected].sort((a, b) => a - b))}
                >
                  {downloading ? '正在加入…' : `开始下载（${selected.size} 集）`}
                </button>
              </div>
            </div>
          )}

          {/* 竖屏：选集留在右卡内；横屏：选集移到播放器下方单独成卡（见 player-main 之后） */}
          {isPortrait && episodesSection}
        </aside>
      </div>{/* /player-main */}

      {/* 横屏：选集从右卡拆出，放到播放器下方、相关作品上方，单独成卡铺两行 */}
      {!isPortrait && episodesSection && (
        <section className="watch-episodes-strip">{episodesSection}</section>
      )}

      {/* 相关作品：播放器 + 详情栏下方整页通栏 */}
      {related.length > 0 && (
        <section className="watch-related">
          <header className="section-head"><h2>相关作品</h2></header>
          <div className="detail-related-grid">
            {related.map((item) => (
              <button
                key={item.id}
                type="button"
                className="related-card"
                onClick={() => onOpenRelated?.(item.id, { title: item.title, cover: item.cover, episodeLabel: item.episodeLabel, description: item.author ? `制作方：${item.author}` : '' })}
              >
                <Cover src={item.cover} alt={item.title} />
                <span className="related-title">{item.title}</span>
                <span className="related-sub">
                  {[item.score ? `评分 ${item.score}` : '', item.episodeLabel].filter(Boolean).join(' · ')}
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* 评论：窗口级右侧抽屉，从软件右边滑出覆盖整页，滑到底自动续拉 */}
      {canSocial && commentsOpen && (
        <>
          <div className="comments-mask" onClick={() => setCommentsOpen(false)} />
          <aside className="comments-panel">
            <div className="comments-head">
              <h3>本集评论</h3>
              <button type="button" className="ghost" onClick={() => setCommentsOpen(false)}>关闭</button>
            </div>
            <div className="comments-body" ref={commentsBodyRef} onScroll={onCommentsScroll}>
              {commentsLoading && <p className="comments-tip">正在获取评论…</p>}
              {!!commentsError && (
                <div className="comments-tip">
                  <p>{commentsError}</p>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => {
                      setCommentsOpen(false);
                      window.setTimeout(() => setCommentsOpen(true), 0);
                    }}
                  >
                    重试
                  </button>
                </div>
              )}
              {!commentsLoading && !commentsError && comments.length === 0 && <p className="comments-tip">这一集暂时没有评论</p>}
              {comments.map((c) => (
                <div className="comment-row" key={c.id}>
                  <div className="comment-avatar">
                    {c.avatar && <img src={c.avatar} alt="" />}
                  </div>
                  <div className="comment-main">
                    <div className="comment-author">{c.author || '网友'}</div>
                    <div className="comment-text">{c.content}</div>
                    {c.likes > 0 && <div className="comment-likes">♡ {c.likes}</div>}
                  </div>
                </div>
              ))}
              {commentsLoadingMore && <p className="comments-tip">正在加载更多评论…</p>}
              {!commentsLoading && !commentsLoadingMore && commentsHasMore && (
                <button type="button" className="ghost comments-more" onClick={loadMoreComments}>加载更多评论</button>
              )}
              {!commentsLoading && !commentsLoadingMore && !commentsHasMore && comments.length > 0 && (
                <p className="comments-tip">已经到底啦</p>
              )}
            </div>
          </aside>
        </>
      )}
    </div>
  );
}
