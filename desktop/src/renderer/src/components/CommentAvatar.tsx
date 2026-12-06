import { useEffect, useRef, useState } from 'react';
import { call } from '../api';

/* 评论头像：网络图加载失败或超时（慢）时，用本地头像池随机补位，
 * 不显示空头像和浏览器碎图；网络图成功加载后回传主进程缓存进池。
 * 兜底头像由父级按「作者稳定分配 + 同屏去重」给出，保证肉眼可见范围不重复。 */

interface Props {
  src: string;          // 网络头像 URL（可能为空）
  fallback: string;     // 本地池兜底 data URL（可能还没就绪）
  name: string;         // 作者名，加载不出时取首字
  timeoutMs?: number;   // 超过这个时间还没加载出来就切兜底，默认 1200ms
}

export default function CommentAvatar({ src, fallback, name, timeoutMs = 1200 }: Props) {
  const [status, setStatus] = useState<'loading' | 'loaded' | 'fallback'>('loading');
  const imgRef = useRef<HTMLImageElement | null>(null);
  const timerRef = useRef<number | null>(null);

  const clearTimer = () => {
    if (timerRef.current !== null) { window.clearTimeout(timerRef.current); timerRef.current = null; }
  };

  // src 或 fallback 变化时重置状态并重启超时计时
  useEffect(() => {
    setStatus('loading');
    clearTimer();
    if (!src) { setStatus('fallback'); return; }
    // img 可能已缓存命中、onLoad 在 React 挂载前就触发：挂 ref 后立即核对 complete
    const check = () => {
      const img = imgRef.current;
      if (img && img.complete && img.naturalWidth > 0) {
        clearTimer();
        setStatus('loaded');
        void call('avatar.cache', { url: src });
        return true;
      }
      return false;
    };
    if (check()) return;
    timerRef.current = window.setTimeout(() => {
      // 超时仍未加载出来：切到本地池兜底
      setStatus((s) => (s === 'loading' ? 'fallback' : s));
    }, timeoutMs);
    return clearTimer;
  }, [src, fallback, timeoutMs]);

  const onLoad = () => {
    clearTimer();
    setStatus('loaded');
    // 成功加载的头像缓存进本地池，供后来加载不出来的评论使用
    void call('avatar.cache', { url: src });
  };
  const onError = () => {
    clearTimer();
    setStatus('fallback');
  };

  if (status === 'fallback') {
    return (
      <div className="comment-avatar">
        {fallback ? <img src={fallback} alt="" /> : <em>{(name || '?').slice(0, 1).toUpperCase()}</em>}
      </div>
    );
  }
  return (
    <div className="comment-avatar">
      <img ref={imgRef} src={src} alt="" onLoad={onLoad} onError={onError} />
    </div>
  );
}
