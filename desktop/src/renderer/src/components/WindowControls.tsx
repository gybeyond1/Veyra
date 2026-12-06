import { useEffect, useState } from 'react';
import { call } from '../api';

/**
 * 无边框窗口的自绘标题栏控件：最小化 / 最大化(还原) / 关闭。
 * 全局挂在渲染根节点，登录页 / 启动页 / 播放页都在右上角可见，
 * 否则 frameless 后用户没有系统按钮可关窗口。
 * 关闭走 app.closeToTray（和点系统 ✕ 一样收进托盘，不退出）。
 */
export default function WindowControls() {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    void call<boolean>('app.windowMaximized').then(setMaximized).catch(() => undefined);
    const off = window.veyra.onEvent((event) => {
      if (event?.type === 'window:maximized') {
        setMaximized(Boolean((event.data as { value?: boolean } | null)?.value));
      }
    });
    return off;
  }, []);

  return (
    <>
      {/* 顶部拖动条：无边框窗口靠它拖动；z-index 低于顶栏交互元素，不挡搜索框等点击 */}
      <div className="window-drag" aria-hidden="true" />
      <div className="win-controls">
      <button
        type="button"
        className="win-btn"
        title="最小化"
        onClick={() => void call('app.minimize')}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
          <path d="M5 12h14" />
        </svg>
      </button>
      <button
        type="button"
        className="win-btn"
        title={maximized ? '还原' : '最大化'}
        onClick={() => void call('app.maximize')}
      >
        {maximized ? (
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
            <rect x="7" y="7" width="11" height="11" rx="1.2" />
            <path d="M5 16V6a1 1 0 0 1 1-1h9" strokeLinecap="round" />
          </svg>
        ) : (
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
            <rect x="5.5" y="5.5" width="13" height="13" rx="1.2" />
          </svg>
        )}
      </button>
      <button
        type="button"
        className="win-btn win-close"
        title="关闭（收进托盘）"
        onClick={() => void call('app.closeToTray')}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
      </div>
    </>
  );
}
