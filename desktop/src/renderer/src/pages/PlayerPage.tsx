import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import { call, errorText } from '../api';
import { pickCover } from '../titleCover';
import type { CommentItem, DanmakuItem, SeriesDetail, RelatedItem, CastInfo, CastActor, CastWork, DownloadTarget, DownloadDispatchResult } from '@shared/types';
import { planLanes, visibleScroll, repeatTexts, pinColor, FLY_SEC, REPEAT_MIN, PIN_HOLD_SEC, type VisibleItem } from '../danmakuEngine';
import { convertEmoji } from '../emojiText';
import Cover from '../components/Cover';
import CommentAvatar from '../components/CommentAvatar';
import { rememberCover } from '../titleCover';
import iconPlay from '../assets/player-icons/player_play.png';
import iconPause from '../assets/player-icons/player_pause.png';
import iconDanmakuOn from '../assets/player-icons/player_danmaku_on.png';
import iconDanmakuOff from '../assets/player-icons/player_danmaku_off.png';
import iconComment from '../assets/player-icons/player_comment.png';
import iconPip from '../assets/player-icons/player_pip.png';
import iconFullscreen from '../assets/player-icons/player_fullscreen.png';
import iconShrink from '../assets/player-icons/player_shrink.png';
import iconSpeed05 from '../assets/player-icons/player_speed_0_5.png';
import iconSpeed075 from '../assets/player-icons/player_speed_0_75.png';
import iconSpeed1 from '../assets/player-icons/player_speed_1.png';
import iconSpeed125 from '../assets/player-icons/player_speed_1_25.png';
import iconSpeed15 from '../assets/player-icons/player_speed_1_5.png';
import iconSpeed2 from '../assets/player-icons/player_speed_2.png';
import iconSpeed3 from '../assets/player-icons/player_speed_3.png';
/* 控件图标与手机/电视同一套（Gy 图标包）：状态分图，包内无档位文字兜底 */
const SPEED_ICONS: Record<number, string> = { 0.5: iconSpeed05, 0.75: iconSpeed075, 1: iconSpeed1, 1.25: iconSpeed125, 1.5: iconSpeed15, 2: iconSpeed2, 3: iconSpeed3 };

/** 卡片标题：超出宽度时渐隐、悬停跑马灯（照抄详情页制作方作品卡） */
function MarqueeTitle({ text }: { text: string }) {
  const boxRef = useRef<HTMLSpanElement>(null);
  const [metrics, setMetrics] = useState<{ overflow: boolean; dist: number; dur: number; gap: number }>({ overflow: false, dist: 0, dur: 6, gap: 0 });
  useEffect(() => {
    const box = boxRef.current;
    const seg = box?.querySelector('.mq-seg') as HTMLElement | null;
    if (!box || !seg) return;
    const measure = () => {
      const textW = seg.offsetWidth;
      const boxW = box.clientWidth;
      const fontSize = parseFloat(window.getComputedStyle(box).fontSize) || 12;
      const gap = Math.round(fontSize * 3.5);
      const dist = textW + gap;
      setMetrics({ overflow: textW - boxW > 2, dist, dur: Math.max(5, dist / 34), gap });
    };
    measure();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    ro?.observe(box);
    return () => ro?.disconnect();
  }, [text]);
  return (
    <span className={`mq-title${metrics.overflow ? ' can-scroll' : ''}`} ref={boxRef} title={text}>
      <span className="mq-track" style={{ animationDuration: `${metrics.dur}s`, ['--mq-dist' as string]: `-${metrics.dist}px` }}>
        <span className="mq-seg">{text}</span>
        {metrics.overflow && (
          <>
            <span className="mq-gap" style={{ width: `${metrics.gap}px` }} aria-hidden="true" />
            <span className="mq-seg" aria-hidden="true">{text}</span>
          </>
        )}
      </span>
    </span>
  );
}

/** 出品方作品弹窗：cast 里 duty==='出品方' 的那条，作品走 castWorks（旧 producer 接口已废弃） */
function StudioWorksModal({ studio, onClose, onOpen }: {
  studio: CastActor;
  onClose: () => void;
  onOpen: (id: string, fb: { title: string; cover: string; description?: string }) => void;
}) {
  const [items, setItems] = useState<CastWork[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    call<CastWork[]>('catalog.castWorks', { uid: studio.uid, encId: studio.encId })
      .then((res) => { if (alive && Array.isArray(res)) setItems(res); })
      .catch(() => undefined)
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [studio.uid, studio.encId]);
  return (
    <div className="pw-mask" onClick={onClose}>
      <div className="pw-panel" onClick={(e) => e.stopPropagation()}>
        <div className="pw-head">
          <h3>{studio.name} 的作品</h3>
          <button type="button" className="ghost" onClick={onClose}>关闭</button>
        </div>
        <div className="pw-grid">
          {items.map((item, i) => (
            <button
              key={item.seriesId || i}
              type="button"
              className="related-card"
              disabled={!/^\d+$/.test(item.seriesId)}
              onClick={() => onOpen(item.seriesId, { title: item.title, cover: item.cover, description: item.copyright ? `出品方：${item.copyright}` : '' })}
            >
              <Cover src={item.cover} alt={item.title} />
              <MarqueeTitle text={item.title} />
              {(item.copyright || item.subTitle) && <span className="related-sub">{item.copyright || item.subTitle}</span>}
            </button>
          ))}
          {!loading && items.length === 0 && <p className="comments-tip">暂时没有找到这家出品方的其他作品</p>}
        </div>
        {loading && <p className="comments-tip">加载中…</p>}
      </div>
    </div>
  );
}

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
  /** 跨设备/NAS 未合并分集地址：按集号取，上下滑/选集切集 */
  remoteEpisodes?: { index: number; url: string }[];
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
export default function PlayerPage({ source, id, episode, title, cover, description, position, localTaskId, remoteUrl, remoteEpisodes, episodes, onClose, onEpisode, onDownloaded, onOpenRelated, notify }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [url, setUrl] = useState('');
  const [kind, setKind] = useState<'hls' | 'file'>('file');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [list, setList] = useState<number[]>(episodes || (remoteEpisodes || []).map((e) => e.index));
  /** 别的设备上的成品直接播只有声音没画面时，切到「转码版」再放一次 */
  const [remoteFallback, setRemoteFallback] = useState(false);
  /** canPlayType 说能解 HEVC、实际一播就 code 4（Linux VAAPI 假阳性常见）：降级转 H.264 并记住这台机器 */
  const [forceH264, setForceH264] = useState(() => {
    try { return localStorage.getItem('veyra-hevc-broken') === '1'; } catch { return false; }
  });
  /** 当前这一集是不是正在本机转码（只影响提示文案） */
  const [transcoding, setTranscoding] = useState(false);
  /** mpv 原流直放：Chromium 解不了 H.265 时优先走它（Linux 系统 mpv / Windows 自带），零转码 */
  const [mpvOk, setMpvOk] = useState<boolean | null>(null);
  const [mpvMode, setMpvMode] = useState(false);
  const mpvModeRef = useRef(false);
  /** 滚轮切集的上一次触发时间：一次拨动会连发好几帧 wheel，必须节流 */
  const wheelAt = useRef(0);
  /** 加密集：地址秒回但首帧还要等，loading 遮罩先别撤 */
  const holdLoading = useRef(false);
  /** 加密集的远端直链 + 密钥：说明这集是边下边解的（首帧要靠它留遮罩） */
  const decryptRef = useRef<{ url: string; key: string } | null>(null);

  /* ---- 弹幕 / 评论：完全独立于播放链路，拿不到数据也不影响播放 ---- */
  /** 本剧各集的 vid，评论/弹幕接口要用它当 group_id（不是集号） */
  const vidsRef = useRef<string[]>([]);
  const [danmakuOn, setDanmakuOn] = useState(() => { try { return localStorage.getItem('veyraDanmaku') === '1'; } catch { return false; } });
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [danmaku, setDanmaku] = useState<DanmakuItem[]>([]);
  const [comments, setComments] = useState<CommentItem[]>([]);
  /** 本地头像池（冷启动种子 + 已缓存缩略图），评论头像加载不出/慢时随机补位 */
  const [avatarPool, setAvatarPool] = useState<string[]>([]);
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
  /** 轨道分配缓存（拖动 seek 时清空重算） */
  const danmakuLane = useRef<Map<string, number>>(new Map());
  /** 当前视频时间（秒），弹幕按时间轴挂载；只在弹幕开启时更新，避免每 250ms 全量重渲染 */
  const [playTime, setPlayTime] = useState(0);
  /** 置顶悬停弹幕（重复>=3 的刷屏文本聚合）：{ key, text, color, born } */
  const [pinned, setPinned] = useState<{ key: string; text: string; color: string; born: number }[]>([]);
  /** 已弹过的置顶文本 -> 上次触发的播放秒数，避免同一波刷屏反复弹 */
  const pinShown = useRef<Map<string, number>>(new Map());
  /** 只有红果在线内容才有弹幕评论；本地文件/其它设备/私密源不显示入口 */
  const canSocial = source === 'hongguo' && !localTaskId && !remoteUrl;

  /* ---- 融合页右侧详情栏：复用详情页的数据，本地/投屏时优雅降级（只显示带入的标题封面） ---- */
  const [seriesDetail, setSeriesDetail] = useState<SeriesDetail | null>(null);
  const [related, setRelated] = useState<RelatedItem[]>([]);
  const [studio, setStudio] = useState<CastActor | null>(null);
  const [studioOpen, setStudioOpen] = useState(false);
  const [bookmarked, setBookmarked] = useState(false);
  const [bookmarkBusy, setBookmarkBusy] = useState(false);
  /** 视频真实宽高比：加载元数据后据此让播放器窗口自适应（横屏宽框/竖屏竖框），默认 16:9 */
  const [videoRatio, setVideoRatio] = useState(16 / 9);
  const isPortrait = videoRatio < 1;
  /** 选集分组：竖屏留在右卡内 10 列横向加密、按钮填满列宽不留空隙，行数按卡片能放下的高度动态算
   *  （典型 10×5=50 集/组；不滚动，放不下进下一组）；横屏选集拆到播放器下方 12 列 × 2 行=24 集/页。
   *  末行不足用占位补齐保证排版工整。 */
  const [portraitRows, setPortraitRows] = useState(5);
  const EP_COLS = isPortrait ? 10 : 12;
  const EP_PER_GROUP = isPortrait ? EP_COLS * portraitRows : EP_COLS * 2;
  const [epGroup, setEpGroup] = useState(0);
  /** 竖屏选集网格容器：测它能放几行，动态决定每页集数 */
  const epGridRef = useRef<HTMLDivElement>(null);
  /** 下载：选集模式 + 目标 */
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [targets, setTargets] = useState<DownloadTarget[]>([]);
  const [target, setTarget] = useState('local');
  const [mergeAfter, setMergeAfter] = useState(false);
  const [deleteAfterMerge, setDeleteAfterMerge] = useState(false);
  const [downloading, setDownloading] = useState(false);

  /* ---- 自定义播放控制条状态（弃用原生 controls，去掉三点菜单、倍速/画中画提到控件条）---- */
  const [playing, setPlaying] = useState(false);
  const [curTime, setCurTime] = useState(0);
  const [totalTime, setTotalTime] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [rate, setRate] = useState(() => { try { return Number(localStorage.getItem('veyraRate')) || 1; } catch { return 1; } });
  const [rateOpen, setRateOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  /** 控制栏显隐：鼠标动了显、静止 2.5 秒隐（全屏同理；以前纯 CSS :hover，
   *  全屏鼠标停在画面上永远算悬停、控制栏永不消失，issue #34）。暂停/菜单开着时常显。 */
  const [ctlVisible, setCtlVisible] = useState(true);
  const ctlTimer = useRef(0);
  const [isPip, setIsPip] = useState(false);
  /** 关掉画中画后的挂起态：主窗口播放器保持卸载、不自动出声不白占缓冲，用户点播放/切集才重新挂载 */
  const [pipHold, setPipHold] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  /** 播放区矩形（留出底部控制条高度，mpv 子窗口贴合其余区域嵌入主窗口） */
  const stageRect = () => {
    const el = stageRef.current;
    if (!el) return undefined;
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: Math.max(90, r.height - 64) };
  };
  /** 拖动进度条时暂停 timeupdate 回填，避免和手拖位置打架 */
  const seekingRef = useRef(false);
  /** 画中画状态：浮窗是独立 BrowserWindow，进/出时暂停、最小化或恢复主窗口 */
  const pipActiveRef = useRef(false);
  /** 浮窗事件回调要拿最新的 url/上下集/切集函数，避免闭包拿到旧值 */
  const pipCtxRef = useRef<{ url: string; source: string; id: string; episode: number; prev?: number; next?: number; go: (n: number) => void }>({ url: '', source: '', id: '', episode: 0, go: () => {} });
  /** 从画中画返回时要续播的位置：主窗口 video 已卸载，重新挂载后在 loadedmetadata 里 seek */
  const pipResumeRef = useRef(0);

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
    if (forceH264) return false;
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
  }, [forceH264]);

  useEffect(() => {
    let alive = true;
    call<boolean>('player.mpvAvailable')
      .then((ok) => { if (alive) setMpvOk(Boolean(ok)); })
      .catch(() => { if (alive) setMpvOk(false); });
    return () => { alive = false; };
  }, []);
  /** 解不了 H.265 又有 mpv：原流直放，别走整集转码（Linux 加载慢/切集卡的根源） */
  const useMpv = !hevcOk && mpvOk === true;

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

  // 相关作品 + 出品方（cast duty==='出品方'）：主详情就绪后异步填，失败就隐藏，不阻塞播放
  useEffect(() => {
    if (!canSocial) return;
    let alive = true;
    call<RelatedItem[]>('catalog.related', { id })
      .then((items) => { if (alive && Array.isArray(items)) setRelated(items); })
      .catch(() => undefined);
    call<CastInfo>('catalog.cast', { id })
      .then((r) => {
        const hit = r && Array.isArray(r.actors) ? r.actors.find((a) => a.duty === '出品方' && a.name) : null;
        if (alive && hit) setStudio(hit);
      })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [canSocial, id]);

  // 收藏状态：进入时查一次，关后端/未登录保持未收藏
  useEffect(() => {
    if (!id) return;
    let alive = true;
    call<{ bookmarked: boolean }>('library.bookmarkState', { id, source })
      .then((res) => { if (alive) setBookmarked(Boolean(res?.bookmarked)); })
      .catch(() => { if (alive) setBookmarked(false); });
    return () => { alive = false; };
  }, [id]);

  useEffect(() => {
    // 还不知道有没有 mpv 时先等探测结果（本地 IPC，毫秒级），别抢先走转码老路
    if (!hevcOk && mpvOk === null && !remoteUrl && !localTaskId) return;
    let alive = true;
    setLoading(true);
    setMpvMode(false);
    mpvModeRef.current = false;
    setError('');
    setUrl('');
    decryptRef.current = null;
    holdLoading.current = false;

    // 别的设备上的成品：本机能解 H.265 就原样播（零转码、可随意拖进度）；
    // 本机解不了就直接走转码版，不要先黑屏失败一次再回退
    if (remoteUrl) {
      const epUrl = (remoteEpisodes || []).find((e) => e.index === episode)?.url || remoteUrl;
      const transcode = !hevcOk || remoteFallback;
      setTranscoding(transcode);
      setKind(transcode ? 'hls' : 'file');
      setUrl(transcode ? `${epUrl}${epUrl.includes('?') ? '&' : '?'}h264=1` : epUrl);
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
      : source === 'hongguo' && useMpv
        ? // mpv 原流：hevc:true 表示不用转 H.264，拿直链+密钥交给 mpv 边下边解，首帧秒出；
          // 以前这里先 cacheEpisode 等整集转码落盘才播，Linux 上就是加载慢、切集卡半天
          call<{ url: string; kind: 'hls' | 'file' | 'stream'; decrypt?: { url: string; key: string } }>(
            'catalog.play', { source, id, episode, hevc: true },
          )
        : source === 'hongguo' && hevcOk
          ? call<{ url: string } | null>('player.cacheEpisode', { source, id, episode, hevc: hevcOk })
              .then((cached) => (cached?.url ? { url: cached.url, kind: 'file' as const } : streamFallback()))
              .catch(streamFallback)
          : // 没 mpv 又解不了 H.265：直接边转边播（stream），不要等整集转码完才出首帧
            streamFallback();
    job
      .then(async (result) => {
        if (!alive) return;
        const enc = (result as { decrypt?: { url: string; key: string } }).decrypt || null;
        if (useMpv && source === 'hongguo' && !localTaskId && !remoteUrl && (enc || (result as { kind?: string }).kind === 'file')) {
          const resume = Number(localStorage.getItem(`pos:${source}:${id}:${episode}`) || 0);
          const startAt = episode === 1 && position ? position / 1000 : resume;
          try {
            await call('player.mpvPlay', {
              url: enc ? enc.url : result.url,
              title: `${title || ''} 第 ${episode} 集`,
              start: startAt > 5 ? Math.floor(startAt) : 0,
              decryptionKey: enc?.key,
              bounds: stageRect(),
            });
            if (!alive) { void call('player.mpvClose').catch(() => undefined); return; }
            mpvModeRef.current = true;
            setMpvMode(true);
            setTranscoding(false);
            setLoading(false);
            // 下一集只做解密落盘（-c copy，不转码），切集时 mpv 直接放本地文件
            window.setTimeout(() => {
              void call('player.cacheEpisode', { source, id, episode: episode + 1, hevc: true }).catch(() => undefined);
            }, 4000);
            return;
          } catch {
            // mpv 起不来（Wayland 嵌窗/版本问题）：回退边转边播，别让用户对着黑屏
            if (!alive) return;
            const fallback = await streamFallback().catch(() => null);
            if (!alive || !fallback) return;
            decryptRef.current = fallback.decrypt || null;
            holdLoading.current = Boolean(fallback.decrypt);
            setKind(fallback.kind === 'hls' ? 'hls' : 'file');
            setTranscoding(true);
            setUrl(fallback.url);
            return;
          }
        }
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
      if (mpvModeRef.current) {
        mpvModeRef.current = false;
        void call('player.mpvClose').catch(() => undefined);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, id, episode, localTaskId, remoteUrl, attempt, hevcOk, remoteFallback, mpvOk]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !url) return;
    // 画中画开着（或刚关掉挂起中）：主窗口播放器彻底卸载（不挂 src、不建 hls），只剩浮窗一路解码一路声音。
    // 以前这里照常挂载并在 loadedmetadata 自动 play，小窗切集主窗口跟着切并同步播放、双声重叠（Gy 2026-12-27 实测）。
    // isPip/pipHold 进出都会重跑本 effect：进 PiP 时上一轮 cleanup 已 destroy hls/摘 src 释放解码与缓冲，
    // 返回 Veyra 时重新挂载并按 pipResumeRef 续播；关浮窗挂起时不重挂、不自动出声。
    if (isPip || pipHold) {
      video.pause();
      video.muted = true;
      setPlaying(false);
      return;
    }
    video.muted = false;
    let alive = true;
    let hls: Hls | null = null;

    // 服务端已经告诉我们这是 m3u8 还是 mp4：m3u8 必须走 hls.js，直接塞给 video 只会一直转圈
    if (kind === 'hls' && Hls.isSupported()) {
      // 关掉 worker：打包后的页面是 file:// 源，CSP/Blob worker 在个别机器上会被拦，
      // 拦了以后 hls.js 没有任何提示地停住。多线程解码这点收益不值得冒这个风险。
      // 清单给 30 秒：后端转发时第一张清单要经服务器代理去源站取（帝果直连会先撞一次），
      // 默认 10 秒不够；解析阶段的错误已经在 catalog.play 里抛出来了，这里只会是取流慢
      // 缓冲封顶：maxBufferSize 默认 60MB、backBufferLength 默认不回收，都是内存大头；封到 30MB/回看 30 秒
      hls = new Hls({ enableWorker: false, lowLatencyMode: false, maxBufferLength: 30, maxBufferSize: 30 * 1000 * 1000, backBufferLength: 30, manifestLoadingTimeOut: 30000, manifestLoadingMaxRetry: 2 });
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
    const startAt = pipResumeRef.current > 0
      ? pipResumeRef.current
      : episode === 1 && position ? position / 1000 : resume;
    const onLoaded = () => {
      if (startAt > 5 && Number.isFinite(video.duration) && startAt < video.duration - 10) {
        video.currentTime = startAt;
      }
      pipResumeRef.current = 0;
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
    video.playbackRate = (() => { try { return Number(localStorage.getItem('veyraRate')) || 1; } catch { return 1; } })(); setRate(video.playbackRate);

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
      if (remoteUrl) {
        if (!remoteFallback) setRemoteFallback(true);
        return;
      }
      // 本机直放 HEVC 只有声音没画面：同样降级转码，别对着黑屏
      if (hevcOk) downgradeToH264();
    };
    const downgradeToH264 = () => {
      try { localStorage.setItem('veyra-hevc-broken', '1'); } catch { /* 记不住就本集降级 */ }
      setForceH264(true);
    };
    const onPictureError = () => {
      if (remoteUrl) {
        if (!remoteFallback && video.error && video.error.code === 4) setRemoteFallback(true);
        else setLoading(false);
        return;
      }
      const code = video.error?.code;
      // code 4 且此前按 HEVC 直放：多半是 canPlayType 假阳性（Linux VAAPI 报能解、实际解不了），
      // 先自动降级 H.264 转码重播，不要误报密钥过期让用户白重试
      if (code === 4 && hevcOk) {
        downgradeToH264();
        return;
      }
      setLoading(false);
      // 加密流边下边解失败（密钥过期 / ffmpeg 起不来）：把原因摆出来，别一直转圈
      setError(code === 4 ? '这一集解不出来，密钥可能已过期，点「重试」重新取一次地址' : '这一集播放失败，点「重试」再试一次');
    };
    video.addEventListener('loadeddata', checkPicture);
    video.addEventListener('error', onPictureError);

    // 首帧看门狗（issue #40）：Windows 装了 HEVC 扩展时 canPlayType 会自报能解、
    // 实际解不出画面，且不一定派发 error / loadeddata，checkPicture 等不到触发。
    // 播放已推进（有声音/进度）却始终 videoWidth=0，判定 HEVC 假阳性：
    // 记住这台机器并降级（有 mpv 切 mpv 原流、没有转 H.264），避免每集都等。
    let pictureWatchdog = 0;
    if (hevcOk || remoteUrl) {
      pictureWatchdog = window.setInterval(() => {
        if (video.videoWidth > 0) { window.clearInterval(pictureWatchdog); return; }
        const advancing = video.currentTime > 1.5 || video.readyState >= 3;
        if (!advancing) return;
        window.clearInterval(pictureWatchdog);
        if (remoteUrl) { if (!remoteFallback) setRemoteFallback(true); }
        else downgradeToH264();
      }, 1000);
      // 兜底上限：30 秒还没首帧也别无限转圈，交给上面的 advancing 条件自然收尾
      window.setTimeout(() => window.clearInterval(pictureWatchdog), 30000);
    }

    // library.record 是整包 pull→改→push（后端还要全量重写 JSON），不能跟着 5 秒定时器走：
    // 本地 localStorage 仍 5 秒即时记（断电/强杀不丢进度），上报节流到 30 秒（issue #42 各端统一），
    // 暂停/播完切集/退出播放页时强制 flush。位置没变（如暂停后又卸载）不重复上报。
    let lastRecordAt = 0;
    let lastRecordPos = -1;
    const save = (force = false) => {
      if (video.currentTime > 5) localStorage.setItem(`pos:${source}:${id}:${episode}`, String(video.currentTime));
      // 对齐手机端：红果在线内容边播边写观看历史（pull→改→push，未登录/关后端时静默失败）
      if (!canSocial || !Number.isFinite(video.duration) || video.duration <= 0 || video.currentTime <= 2) return;
      const posSec = Math.floor(video.currentTime);
      if (posSec === lastRecordPos) return;
      const now = Date.now();
      if (!force && now - lastRecordAt < 30000) return;
      lastRecordAt = now;
      lastRecordPos = posSec;
      void call('library.record', {
        id, episode, source,
        position: Math.floor(video.currentTime * 1000),
        duration: Math.floor(video.duration * 1000),
        title, cover: cover || '',
        episodeCount: (list.length ? list : episodes || []).length,
        completed: video.currentTime >= video.duration - 1,
      }).catch(() => {
        // 上报失败不算已记：下个周期或暂停/退出 flush 时在同一位置也能重试
        lastRecordPos = -1;
      });
    };
    const timer = window.setInterval(() => save(), 5000);
    const onPauseSave = () => save(true);
    video.addEventListener('pause', onPauseSave);
    const onHiddenSave = () => { if (document.visibilityState === 'hidden') save(true); };
    document.addEventListener('visibilitychange', onHiddenSave);
    let advanced = false;
    const goNext = () => {
      if (advanced) return;
      advanced = true;
      save(true);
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
      // 切集/退出播放页/换源前把进度 flush 上去，别等下个 30 秒周期（位置没变时 save 内部去重）
      save(true);
      video.removeEventListener('pause', onPauseSave);
      document.removeEventListener('visibilitychange', onHiddenSave);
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
      window.clearInterval(pictureWatchdog);
      if (hls) hls.destroy();
      else video.removeAttribute('src');
    };
    // position 只在首次挂载时生效，换集不该再跳回手机的位置
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, kind, source, id, episode, remoteUrl, remoteFallback, isPip, pipHold]);

  /* mpv 嵌入：播放区尺寸/位置变化时同步子窗口（窗口缩放、全屏、滚动） */
  useEffect(() => {
    if (!mpvMode) return;
    const sync = () => { const r = stageRect(); if (r) void call('player.mpvBounds', r).catch(() => undefined); };
    sync();
    const ro = stageRef.current ? new ResizeObserver(sync) : null;
    if (ro && stageRef.current) ro.observe(stageRef.current);
    window.addEventListener('resize', sync);
    window.addEventListener('scroll', sync, true);
    const timer = window.setInterval(sync, 1000);
    return () => { ro?.disconnect(); window.removeEventListener('resize', sync); window.removeEventListener('scroll', sync, true); window.clearInterval(timer); };
  }, [mpvMode]);

  /* ---- mpv 模式：轮询进度同步控制条/观看历史，播完自动下一集 ---- */
  useEffect(() => {
    if (!mpvMode) return;
    let alive = true;
    let lastPos = 0;
    let lastDur = 0;
    let lastRecordAt = 0;
    let advanced = false;
    const goNext = () => {
      if (advanced) return;
      advanced = true;
      const numbers = list.length ? list : episodes || [];
      const idx = numbers.indexOf(episode);
      const next = (idx >= 0 ? numbers[idx + 1] : undefined) ?? (numbers.length ? undefined : episode + 1);
      if (next) onEpisode(next);
    };
    const timer = window.setInterval(() => {
      void call<{ position: number; duration: number; paused: boolean }>('player.mpvStatus')
        .then((st) => {
          if (!alive || !st) return;
          lastPos = Number(st.position) || 0;
          lastDur = Number(st.duration) || 0;
          setCurTime(lastPos);
          if (lastDur > 0) { setTotalTime(lastDur); setBuffered(lastDur); }
          setPlaying(!st.paused);
          if (lastPos > 5) localStorage.setItem(`pos:${source}:${id}:${episode}`, String(lastPos));
          const now = Date.now();
          if (canSocial && lastDur > 0 && lastPos > 2 && now - lastRecordAt >= 30000) {
            lastRecordAt = now;
            void call('library.record', {
              id, episode, source,
              position: Math.floor(lastPos * 1000),
              duration: Math.floor(lastDur * 1000),
              title, cover: cover || '',
              episodeCount: (list.length ? list : episodes || []).length,
              completed: lastPos >= lastDur - 1,
            }).catch(() => undefined);
          }
          if (lastDur > 0 && lastPos >= lastDur - 0.6 && !st.paused) goNext();
        })
        .catch(() => {
          if (!alive || advanced) return;
          // mpv 窗口关了：接近片尾当播完切下一集，否则提示重试
          if (lastDur > 0 && lastPos >= lastDur - 5) goNext();
          else {
            mpvModeRef.current = false;
            setMpvMode(false);
            setPlaying(false);
            setError('mpv 播放窗口已关闭，点「重试」重新播放');
          }
        });
    }, 1000);
    return () => { alive = false; window.clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mpvMode, episode, id, source]);

  const vid = vidsRef.current[episode - 1] || '';

  /* ---- 弹幕：开启/切集时把整集分页拉全，绝不再「这一波跑完就没」 ----
   * 旧逻辑靠后端 nextMS 判断覆盖末尾，但后端在接口没给 next 时用 30 分钟兜底，
   * 前端误以为已覆盖到 30 分钟而停止续拉，实际只拿到开头一页 —— 播完那页就空屏。
   * 新逻辑：循环分页拉到「连续两页无新增」或触碰视频时长，用合理步长兜底异常 next。 */
  useEffect(() => {
    if (!canSocial || !danmakuOn || !vid) return;
    setDanmaku([]);
    danmakuUntil.current = 0;
    danmakuBorn.current.clear();
    danmakuLane.current.clear();
    setPinned([]);
    pinShown.current.clear();
    setDanmakuError('');
    void fetchAllDanmaku();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canSocial, danmakuOn, vid, id, episode]);

  /** 分页拉全整集弹幕：next 异常时用固定步长推进，连续两页无新增才停，避免死拉 */
  const fetchAllDanmaku = async () => {
    if (!vid || danmakuFetching.current) return;
    danmakuFetching.current = true;
    const seen = new Set<string>();
    const acc: DanmakuItem[] = [];
    let from = 0;
    let emptyRun = 0;
    const MAX_PAGE = 80;
    try {
      for (let page = 0; page < MAX_PAGE; page++) {
        // start 必须是毫秒：接口按 start_offset_time(ms) 返回从该点起的一段（约 30s / 90 条）
        const data = await call<{ items: DanmakuItem[]; nextMS?: number; durationMS?: number }>(
          'catalog.danmaku', { series: id, episode: vid, start: Math.floor(from), duration: 1800000 },
        );
        if (!Array.isArray(data?.items)) { setDanmakuError('弹幕接口没返回数据'); break; }
        setDanmakuError('');
        let added = 0;
        for (const d of data.items) {
          if (!d || !d.id || seen.has(d.id)) continue;
          seen.add(d.id); acc.push(d); added++;
        }
        // 逐页增量展示：用户开启弹幕瞬间就能看到开头那批，不必等整集拉完
        if (added > 0) {
          const snapshot = [...acc].sort((a, b) => a.timeMS - b.timeMS);
          setDanmaku(snapshot);
        }
        // next 只在合理区间内信任，否则按 30s 步长推进（后端空页会用 30 分钟兜底，不能信）
        let next = Number(data?.nextMS);
        if (!Number.isFinite(next) || next <= from || next > from + 120000) next = from + 30000;
        from = next;
        // 已知视频时长且已越过：停
        const durSec = Number(videoRef.current?.duration);
        if (Number.isFinite(durSec) && durSec > 0 && from > durSec * 1000 + 30000) break;
        // 连续两页无新增：真没更多弹幕了
        if (added === 0) { emptyRun++; if (emptyRun >= 2) break; } else emptyRun = 0;
      }
      danmakuUntil.current = from;
    } catch (issue) {
      setDanmakuError(`弹幕取数失败：${errorText(issue)}`);
    } finally {
      danmakuFetching.current = false;
    }
  };

  /* ---- 评论头像本地池：打开评论时拉一次，按作者稳定分配且同屏去重 ---- */
  useEffect(() => {
    if (!canSocial || !commentsOpen) return;
    void call<string[]>('avatar.pool').then(setAvatarPool).catch(() => setAvatarPool([]));
  }, [canSocial, commentsOpen]);

  /** 给一条评论分配兜底头像：作者名 hash 定基准，遇到被前面评论占用的就线性探测下一个，
   *  保证同一屏（同一批评论）里不同作者不撞图；同一作者始终同一张，视觉稳定。 */
  const commentFallbacks = useMemo(() => {
    const used = new Set<number>();
    const byAuthor = new Map<string, string>();
    const result: string[] = [];
    for (const c of comments) {
      const author = (c.author || '?').trim();
      const cached = byAuthor.get(author);
      if (cached !== undefined) { result.push(cached); continue; }
      const poolSize = avatarPool.length;
      let pick = '';
      if (poolSize > 0) {
        let h = 0;
        for (let i = 0; i < author.length; i++) h = (h * 31 + author.charCodeAt(i)) >>> 0;
        let idx = h % poolSize;
        for (let step = 0; step < poolSize && used.has(idx); step++) idx = (idx + 1) % poolSize;
        used.add(idx);
        pick = avatarPool[idx];
      }
      byAuthor.set(author, pick);
      result.push(pick);
    }
    return result;
  }, [comments, avatarPool]);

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

  /** 视频播放时更新弹幕时间轴（弹幕已一次性拉全，不再逐段续拉） */
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !danmakuOn || !vid) return;
    const tick = () => setPlayTime(video.currentTime);
    // 拖动/跳转进度条：清掉 born/lane/置顶状态，让弹幕按新位置重新挂载，
    // 否则旧 born 会让 delay 算出巨大偏移，所有弹幕挤在一起同时出现（重叠根源）。
    const onSeek = () => {
      danmakuBorn.current.clear();
      danmakuLane.current.clear();
      pinShown.current.clear();
      setPinned([]);
      setPlayTime(video.currentTime);
    };
    video.addEventListener('timeupdate', tick);
    video.addEventListener('seeking', onSeek);
    return () => {
      video.removeEventListener('timeupdate', tick);
      video.removeEventListener('seeking', onSeek);
    };
  }, [danmakuOn, url, vid]);

  /**
   * 弹幕调度（见 danmakuEngine）：轨道按绝对时间轴预分配，同轨道不重叠、全忙丢弃；
   * born 在首次进入画面时固定，拖动 seek 时由 onSeek 清空重算，杜绝叠成一坨。
   */
  // 轨道计划只在弹幕集合变化时算一次（不是每帧重排）
  const lanePlan = useMemo(() => (danmakuOn ? planLanes(danmaku) : null), [danmakuOn, danmaku]);
  const liveDanmaku: VisibleItem[] = useMemo(() => {
    if (!danmakuOn || !lanePlan || danmaku.length === 0) return [];
    return visibleScroll(danmaku, lanePlan, danmakuBorn.current, playTime).slice(-40);
  }, [danmakuOn, danmaku, lanePlan, playTime]);

  /** 重复>=REPEAT_MIN 的刷屏文本聚合成置顶悬停弹幕：随机色、停留 PIN_HOLD_SEC 后自动淡出 */
  useEffect(() => {
    if (!danmakuOn || danmaku.length === 0) return;
    const now = Date.now();
    const repeats = repeatTexts(danmaku, playTime, FLY_SEC, REPEAT_MIN);
    if (repeats.length === 0) return;
    // 清理已过期的置顶弹幕
    setPinned((cur) => {
      let changed = cur.some((p) => now - p.born > PIN_HOLD_SEC * 1000);
      let next = cur.filter((p) => now - p.born <= PIN_HOLD_SEC * 1000);
      for (const r of repeats) {
        const last = pinShown.current.get(r.text) ?? -999;
        // 同一文本 12 秒内只弹一次，避免每帧重复触发
        if (playTime - last < 12) continue;
        pinShown.current.set(r.text, playTime);
        next = [...next, { key: `${r.text}-${now}`, text: r.text, color: pinColor(r.text), born: now }];
        changed = true;
      }
      return changed ? next : cur;
    });
  }, [danmakuOn, danmaku, playTime]);

  // 置顶弹幕停留到点后自动淡出移除（按最早到期时间定时；暂停时 playTime 不动也能消失）
  useEffect(() => {
    if (pinned.length === 0) return;
    const now = Date.now();
    const earliest = Math.min(...pinned.map((p) => p.born + PIN_HOLD_SEC * 1000));
    const timer = window.setTimeout(() => {
      const t = Date.now();
      setPinned((cur) => {
        const next = cur.filter((p) => t - p.born <= PIN_HOLD_SEC * 1000);
        return next.length === cur.length ? cur : next;
      });
    }, Math.max(50, earliest - now + 60));
    return () => window.clearTimeout(timer);
  }, [pinned]);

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
        id, title: detailTitle, cover: detailCover, description: detailDesc, source,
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
      const kind = targets.find((t) => t.key === target)?.kind
        || (target === 'local' ? 'local' : target.split(':')[0]);
      const result = await call<DownloadDispatchResult>('downloads.create', {
        id, title: detailTitle, cover: detailCover, source, episodes: nums, target,
        mergeAfterDownload: kind === 'storage' ? false : mergeAfter,
        deleteEpisodesAfterMerge: kind === 'storage' ? false : mergeAfter && deleteAfterMerge,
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
    // 关画中画后挂起中点播放：解除挂起，播放 effect 重新挂载并按保存进度自动续播
    if (pipHold) { setPipHold(false); return; }
    if (mpvModeRef.current) { void call('player.mpvControl', 'pause').catch(() => undefined); return; }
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
    if (mpvModeRef.current) { void call('player.mpvControl', 'seekTo', t).catch(() => undefined); return; }
    const video = videoRef.current;
    if (video) video.currentTime = t;
  };
  const changeRate = (value: number) => {
    const video = videoRef.current;
    if (video) video.playbackRate = value;
    try { localStorage.setItem('veyraRate', String(value)); } catch { /* 设备记忆 */ }
    setRate(value);
    setRateOpen(false);
  };
  /* 键盘左右键调进度 ±10 秒（与电视遥控同一步长）；输入框里不抢键 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      const delta = e.key === 'ArrowRight' ? 10 : -10;
      if (mpvModeRef.current) {
        const target = Math.max(0, curTime + delta);
        void call('player.mpvControl', 'seekTo', target).catch(() => undefined);
        setCurTime(target);
        return;
      }
      const video = videoRef.current;
      if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return;
      video.currentTime = Math.max(0, Math.min(video.duration - 0.1, video.currentTime + delta));
      setCurTime(video.currentTime);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [curTime]);
  const toggleFullscreen = () => {
    const stage = stageRef.current;
    if (!stage) return;
    if (!document.fullscreenElement) void stage.requestFullscreen?.().catch(() => undefined);
    else void document.exitFullscreen?.().catch(() => undefined);
  };
  /**
   * 画中画：开一个独立 BrowserWindow 浮窗（自带 video + 自定义控件），浮窗出声。
   * 主窗口视频暂停并最小化；浮窗里点上一集/下一集/返回时，主进程发 pip 事件回调这里。
   * 不用 Chromium 的 Document PiP——跨 document 搬 React 的 video 是未定义行为，
   * 且 flag/环境差异大，Windows 真机上出现过「点了完全没反应」。
   */
  const togglePip = async () => {
    // 已在浮窗里：点主页面这个按钮 = 退出画中画
    if (pipActiveRef.current) {
      await call('app.pipClose').catch(() => undefined);
      return;
    }
    const currentUrl = url;
    if (!currentUrl) {
      notify?.('画面还在加载，稍后再开画中画', 'error');
      return;
    }
    pipActiveRef.current = true;
    setPipHold(false);
    setIsPip(true);
    // 主窗口暂停 + 最小化，声音交给浮窗；把当前进度带给浮窗，让它从同一位置续播
    const startAt = Number(videoRef.current?.currentTime) || 0;
    videoRef.current?.pause();
    try {
      await call('app.pipOpen', {
        url: currentUrl,
        title: detailTitle,
        episode,
        position: startAt,
        prev,
        next,
      });
      await call('app.minimize');
    } catch (error) {
      pipActiveRef.current = false;
      setIsPip(false);
      notify?.(`画中画打开失败：${error instanceof Error ? error.message : String(error)}`, 'error');
    }
  };

  // 挂起中在主窗口切集（浮窗已关，集数变化只可能来自主窗口操作）：解除挂起正常播放新集
  useEffect(() => {
    if (pipHold && !pipActiveRef.current) setPipHold(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [episode]);

  /** 浮窗回调上下文始终指向最新的集数/切集函数，避免事件闭包拿到旧值 */
  useEffect(() => {
    pipCtxRef.current = { url, source, id, episode, prev, next, go: onEpisode };
    // 浮窗开着时，把新地址同步过去（切集/换源后 url 变化）
    if (pipActiveRef.current && url) {
      void call('app.pipSetStream', { url, episode, prev, next }).catch(() => undefined);
    }
  }, [url, prev, next, onEpisode, episode]);

  /** 接收浮窗控件事件：上一集/下一集/返回 Veyra 续播/仅关闭浮窗 */
  useEffect(() => {
    const off = window.veyra.onEvent((event) => {
      if (event?.type !== 'pip' || !pipActiveRef.current) return;
      const data = event.data as { action?: string; position?: number } | null;
      const action = data?.action;
      if (action === 'prev' || action === 'next') {
        const target = action === 'prev' ? pipCtxRef.current.prev : pipCtxRef.current.next;
        if (target) pipCtxRef.current.go(target);
      } else if (action === 'progress') {
        // 浮窗每 5 秒报一次进度：只记位置数据，不触发主窗口播放
        const pos = Number(data?.position) || 0;
        if (pos > 5) localStorage.setItem(`pos:${pipCtxRef.current.source}:${pipCtxRef.current.id}:${pipCtxRef.current.episode}`, String(pos));
      } else if (action === 'back') {
        // 返回 Veyra：关浮窗、恢复主窗口；setIsPip(false) 触发播放 effect 重新挂载，
        // loadedmetadata 时按 pipResumeRef seek 到浮窗当前进度续播（小窗当前集，集数已同步）
        const pos = Number(data?.position) || 0;
        if (pos > 0 && Number.isFinite(pos)) pipResumeRef.current = pos;
        pipActiveRef.current = false;
        setPipHold(false);
        setIsPip(false);
        void call('app.pipClose').catch(() => undefined);
        void call('app.restore').catch(() => undefined);
      } else if (action === 'close') {
        // 只关浮窗：记下进度，主窗口保持最小化、不自动出声，播放器保持卸载挂起（pipHold），
        // 用户回来点播放或切集才重新挂载按保存进度续播。
        const pos = Number(data?.position) || 0;
        if (pos > 5) localStorage.setItem(`pos:${pipCtxRef.current.source}:${pipCtxRef.current.id}:${pipCtxRef.current.episode}`, String(pos));
        setPipHold(true);
        pipActiveRef.current = false;
        setIsPip(false);
        void call('app.pipClose').catch(() => undefined);
      }
    });
    return off;
  }, []);

  const pokeControls = useCallback(() => {
    setCtlVisible(true);
    window.clearTimeout(ctlTimer.current);
    ctlTimer.current = window.setTimeout(() => setCtlVisible(false), 2500);
  }, []);
  // 暂停或倍速/评论开着：控制栏常显不自动隐；恢复播放重新计时
  useEffect(() => {
    if (!playing || rateOpen || commentsOpen) {
      window.clearTimeout(ctlTimer.current);
      setCtlVisible(true);
    } else {
      pokeControls();
    }
  }, [playing, rateOpen, commentsOpen, pokeControls]);
  useEffect(() => () => window.clearTimeout(ctlTimer.current), []);

  // 全屏状态同步（用户按 Esc 退出时也要更新按钮）
  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  // 卸载时若还在画中画里：关掉浮窗、恢复主窗口，避免留一个指向已销毁页面的浮窗
  useEffect(() => () => {
    if (pipActiveRef.current) {
      void call('app.pipClose').catch(() => undefined);
      void call('app.restore').catch(() => undefined);
    }
  }, []);

  const fmtTime = (seconds: number) => {
    if (!Number.isFinite(seconds) || seconds < 0) return '--:--';
    const s = Math.floor(seconds);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };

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
        className={`player-stage${videoRatio < 1 ? ' is-portrait' : ''}${ctlVisible ? ' controls-on' : ' controls-off'}`}
        ref={stageRef}
        onWheel={onWheel}
        onMouseMove={pokeControls}
        onMouseLeave={() => { if (playing && !rateOpen && !commentsOpen) setCtlVisible(false); }}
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
            {mpvMode && (
              <div className="player-error" aria-live="polite">
                <h3>mpv 原片直放中</h3>
                <p>mpv 原流直放中（H.265 零转码）。</p>
              </div>
            )}
            {/* 时间轴弹幕：顶部轨道飘屏，轨道由引擎按绝对时间分配、同轨不重叠；pointer-events:none 不挡控制 */}
            {canSocial && danmakuOn && liveDanmaku.length > 0 && (
              <div className="danmaku-layer" aria-hidden="true">
                {liveDanmaku.map(({ d, lane, delay }) => (
                  <span
                    key={d.id}
                    className="danmaku-item"
                    style={{ top: `${5 + lane * 3.4}%`, animationDelay: `${delay}s` }}
                  >
                    {convertEmoji(d.text)}
                  </span>
                ))}
              </div>
            )}
            {/* 置顶悬停弹幕：重复>=3 的刷屏文本，随机色、固定顶部居中、停留后自动淡出 */}
            {canSocial && danmakuOn && pinned.length > 0 && (
              <div className="danmaku-pinned" aria-hidden="true">
                {pinned.map((p) => (
                  <span key={p.key} className="danmaku-pin-item" style={{ color: p.color }}>
                    {convertEmoji(p.text)}
                  </span>
                ))}
              </div>
            )}
            {/* ---- 自定义控制条：与手机/电视同一套图标，播放/弹幕/评论/倍速/画中画/全屏（无上下集/音量钮，滚轮切集、键盘左右键调进度） ---- */}
            <div className="player-controls">
              <div className="pc-row">
                <button type="button" className="pc-btn" onClick={togglePlay} title={playing ? '暂停' : '播放'}>
                  <img className="pc-icon" src={playing ? iconPause : iconPlay} alt="" />
                </button>
                {/* 时间文本在进度条右边；无 spacer，底栏随按钮收短居中 */}
                {canSocial && (
                  <>
                    <button type="button" className="pc-btn" onClick={() => setDanmakuOn((v) => { try { localStorage.setItem('veyraDanmaku', v ? '0' : '1'); } catch { /* 设备记忆 */ } return !v; })} title="弹幕开关"><img className="pc-icon" src={danmakuOn ? iconDanmakuOn : iconDanmakuOff} alt="" /></button>
                    <button type="button" className="pc-btn" onClick={() => setCommentsOpen((v) => !v)} title="评论"><img className="pc-icon" src={iconComment} alt="" /></button>
                  </>
                )}
                <div className="pc-rate-wrap">
                  <button type="button" className="pc-btn pc-rate-btn" onClick={() => setRateOpen((v) => !v)} title="播放速度">{SPEED_ICONS[rate] ? <img className="pc-icon pc-icon-wide" src={SPEED_ICONS[rate]} alt="" /> : `${rate}x`}</button>
                  {rateOpen && (
                    <div className="pc-rate-menu">
                      {[0.5, 0.75, 1, 1.25, 1.5, 2, 3].map((r) => (
                        <button type="button" key={r} className={rate === r ? 'on' : ''} onClick={() => changeRate(r)}>
                          {r === 1 ? '正常' : `${r}x`}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <button type="button" className={`pc-btn${isPip ? ' on' : ''}`} onClick={() => void togglePip()} title="画中画"><img className="pc-icon" src={iconPip} alt="" /></button>
                <button type="button" className="pc-btn" onClick={toggleFullscreen} title={isFullscreen ? '退出全屏' : '全屏'}><img className="pc-icon" src={isFullscreen ? iconShrink : iconFullscreen} alt="" /></button>
              </div>
              <div className="pc-progress-row">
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
              <span className="pc-time">{fmtTime(curTime)} / {totalTime > 0 ? fmtTime(totalTime) : '--:--'}</span>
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
              {studio && (
                <button type="button" className="detail-producer-chip watch-producer" title={`出品方：${studio.name}`} onClick={() => setStudioOpen(true)}>
                  出品方 · {studio.name} ›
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
              <div className="dl-merge-choice">
                {(targets.find((t) => t.key === target)?.kind === 'storage') ? (
                  <span className="dl-merge-note">远程服务器不支持合并勾选（内部合并后上传）</span>
                ) : (
                  <>
                    <label className="dl-merge-row">
                      <input type="checkbox" checked={mergeAfter}
                        onChange={(e) => { setMergeAfter(e.target.checked); if (!e.target.checked) setDeleteAfterMerge(false); }} />
                      <span>下载完合并</span>
                    </label>
                    <label className={`dl-merge-row${mergeAfter ? '' : ' disabled'}`}>
                      <input type="checkbox" checked={deleteAfterMerge} disabled={!mergeAfter}
                        onChange={(e) => setDeleteAfterMerge(mergeAfter && e.target.checked)} />
                      <span>合并完删除分集</span>
                    </label>
                  </>
                )}
              </div>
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
              {comments.map((c, ci) => (
                <div className="comment-row" key={c.id}>
                  <CommentAvatar src={c.avatar || ''} fallback={commentFallbacks[ci] || ''} name={c.author || '?'} />
                  <div className="comment-main">
                    <div className="comment-author">{c.author || '网友'}</div>
                    <div className="comment-text">{convertEmoji(c.content)}</div>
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

      {/* 出品方作品弹窗 */}
      {studioOpen && studio && (
        <StudioWorksModal
          studio={studio}
          onClose={() => setStudioOpen(false)}
          onOpen={(rid, fb) => {
            setStudioOpen(false);
            onOpenRelated?.(rid, fb);
          }}
        />
      )}
    </div>
  );
}
