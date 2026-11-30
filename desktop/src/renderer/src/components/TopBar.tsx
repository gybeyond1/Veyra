import { useEffect, useRef, useState } from 'react';

interface Props {
  /** 已提交的搜索词（由 App 持有，用于判断当前是否在搜索结果里） */
  keyword: string;
  onSubmit: (value: string) => void;
  onClear: () => void;
  /** 私密源名，公开模式传空串 —— 只在私密模式显示那颗金色小标 */
  privateLabel: string;
  activeDownloads: number;
  onOpenLibrary: () => void;
}

/**
 * 顶部一条：左边品牌 + 搜索框，右边「我的」。
 *
 * 桌面端原来靠左侧 226px 侧栏放导航，等于把一整列窗口白白交出去；
 * 现在导航只剩两件事——搜索和我的——都收到这一条里，剩下的窗口全部给封面。
 * 固定吸顶 + 毛玻璃：往下翻封面从它下面穿过，随时能搜、随时能进「我的」。
 */
export default function TopBar({ keyword, onSubmit, onClear, privateLabel, activeDownloads, onOpenLibrary }: Props) {
  const [text, setText] = useState(keyword);
  const input = useRef<HTMLInputElement | null>(null);

  // 外面清了搜索（切源、点清除），输入框跟着空
  useEffect(() => {
    setText(keyword);
  }, [keyword]);

  // 直接敲键盘就能搜，不用先点一下输入框
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      const typing = target && /^(INPUT|TEXTAREA)$/.test(target.tagName);
      if (typing) return;
      if (event.key === '/' || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f')) {
        event.preventDefault();
        input.current?.focus();
        input.current?.select();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  function submit() {
    const value = text.trim();
    if (!value) return;
    onSubmit(value);
  }

  return (
    <header className="topbar">
      <div className="topbar-brand">
        <img className="topbar-logo" src="./logo.png" alt="" />
        <span>Veyra</span>
      </div>

      <label className="search-field">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
          <circle cx="11" cy="11" r="6.5" />
          <path d="m16 16 4 4" strokeLinecap="round" />
        </svg>
        <input
          ref={input}
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="搜索剧名，回车"
          spellCheck={false}
          onKeyDown={(event) => {
            if (event.key === 'Enter') submit();
            if (event.key === 'Escape') {
              setText('');
              onClear();
              (event.target as HTMLInputElement).blur();
            }
          }}
        />
        {text && (
          <button
            type="button"
            className="search-clear"
            title="清除"
            onClick={() => {
              setText('');
              onClear();
              input.current?.focus();
            }}
          >
            ×
          </button>
        )}
      </label>

      {privateLabel && <span className="mode-pill">私密 · {privateLabel}</span>}

      <div className="topbar-right">
        <button type="button" className="icon-btn" title="我的" onClick={onOpenLibrary}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
            <circle cx="12" cy="8.2" r="3.9" />
            <path d="M4.6 20c.6-3.9 3.6-6 7.4-6s6.8 2.1 7.4 6" strokeLinecap="round" />
          </svg>
          {activeDownloads > 0 && <span className="icon-badge">{activeDownloads}</span>}
        </button>
      </div>
    </header>
  );
}
