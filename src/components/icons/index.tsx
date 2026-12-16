import type { ReactNode } from 'react';

/**
 * 介面圖示：24×24、主輪廓 1.75、細節 1.25。
 * 主輪廓跟 currentColor（深色介面白、淺色介面黑）；細節走 --primary（App 主色）。
 * 顏色全靠 CSS 變數，所以不需要深淺兩套檔。
 */
export type IconName =
  | 'chat'
  | 'roundtable'
  | 'local'
  | 'history'
  | 'browser'
  | 'settings'
  | 'attach'
  | 'mic'
  | 'speaker'
  | 'ocr'
  | 'rag'
  | 'genCloud'
  | 'genLocal'
  | 'video'
  | 'bolt'
  | 'balance'
  | 'anim'
  | 'upscale'
  | 'searchImage'
  | 'globe'
  | 'trash'
  | 'stop'
  | 'hourglass'
  | 'build'
  | 'ceo'
  | 'meeting'
  | 'plus'
  | 'send';

const ICONS: Record<IconName, ReactNode> = {
  chat: (
    <>
      <path className="m" d="M20.5 12.2c0 3.9-3.8 7-8.5 7-1 0-2-.15-2.9-.42L4.4 20.1l1.4-3.7C4.6 15.2 3.5 13.8 3.5 12.2c0-3.9 3.8-7 8.5-7s8.5 3.1 8.5 7z" />
      <path className="d" d="M8.4 10.4h7.2" />
      <path className="d" d="M8.4 13.6h4.8" />
    </>
  ),
  roundtable: (
    <>
      <ellipse className="m" cx="12" cy="17.2" rx="8.4" ry="2.4" />
      <circle className="m" cx="6.2" cy="8.5" r="1.8" />
      <path className="m" d="M3.6 12.5a2.6 2.6 0 0 1 5.2 0" />
      <circle className="m" cx="12" cy="6.9" r="1.8" />
      <path className="m" d="M9.4 10.9a2.6 2.6 0 0 1 5.2 0" />
      <circle className="m" cx="17.8" cy="8.5" r="1.8" />
      <path className="m" d="M15.2 12.5a2.6 2.6 0 0 1 5.2 0" />
      <rect className="d" x="9.7" y="15.9" width="4.6" height="2.6" rx="0.6" />
    </>
  ),
  local: (
    <>
      <rect className="m" x="6.4" y="2.6" width="11.2" height="18.8" rx="2.6" />
      <rect className="m" x="9.3" y="8.4" width="5.4" height="5.4" rx="1.2" />
      <path className="d" d="M10.6 6.5v1.9M13.4 6.5v1.9M10.6 15.7v1.9M13.4 15.7v1.9" />
      <path className="d" d="M10.6 18.4h2.8" />
    </>
  ),
  history: (
    <>
      <path className="m" d="M3.4 12a8.6 8.6 0 1 0 2.7-6.3" />
      <path className="m" d="M3.4 4.9v4.3h4.3" />
      <path className="m" d="M12 8.1v4.2l2.9 1.8" />
      <path className="d" d="M12 4.9v1.1M18.1 12h1.1" />
      <circle className="ds" cx="12" cy="12" r="1" />
    </>
  ),
  browser: (
    <>
      <rect className="m" x="3.4" y="4.4" width="17.2" height="15.2" rx="2.4" />
      <path className="m" d="M3.4 9.1h17.2" />
      <circle className="ds" cx="6.6" cy="6.8" r="0.85" />
      <circle className="ds" cx="9.3" cy="6.8" r="0.85" />
      <path className="d" d="M6.6 13.2h7.4" />
      <path className="d" d="M6.6 16h4.6" />
    </>
  ),
  settings: (
    <>
      <circle className="m" cx="12" cy="12" r="6.3" />
      <path className="m" d="M18.3 12h2.1M17.1 15.7l1.7 1.24M13.95 17.99l.65 2M10.05 17.99l-.65 2M6.9 15.7l-1.7 1.24M5.7 12H3.6M6.9 8.3L5.2 7.06M10.05 6.01l-.65-2M13.95 6.01l.65-2M17.1 8.3l1.7-1.24" />
      <circle className="d" cx="12" cy="12" r="2.6" />
    </>
  ),
  attach: (
    <>
      <path className="m" d="M20.2 11.4l-8 8a5 5 0 0 1-7.1-7.1l8.3-8.3a3.3 3.3 0 0 1 4.7 4.7l-8.2 8.2a1.65 1.65 0 0 1-2.3-2.3l7.5-7.5" />
      <path className="d" d="M15.4 21.2h4.4a1.4 1.4 0 0 0 1.4-1.4v-4.4" />
    </>
  ),
  mic: (
    <>
      <rect className="m" x="8.9" y="2.7" width="6.2" height="10.7" rx="3.1" />
      <path className="m" d="M5.6 11.4a6.4 6.4 0 0 0 12.8 0" />
      <path className="m" d="M12 17.8v3.3" />
      <path className="d" d="M10.3 5.9h3.4M10.3 8.2h3.4M10.3 10.5h3.4" />
      <path className="d" d="M8.6 21.1h6.8" />
    </>
  ),
  speaker: (
    <>
      <path className="m" d="M10.8 5.5v13l-4.6-3.6H3.8a1 1 0 0 1-1-1v-3.7a1 1 0 0 1 1-1h2.4z" />
      <path className="d" d="M14.4 9.4a4 4 0 0 1 0 5.2" />
      <path className="m" d="M17 6.8a7.4 7.4 0 0 1 0 10.4" />
    </>
  ),
  ocr: (
    <>
      <path className="m" d="M4 8.2V6a2 2 0 0 1 2-2h2.2M15.8 4H18a2 2 0 0 1 2 2v2.2M20 15.8V18a2 2 0 0 1-2 2h-2.2M8.2 20H6a2 2 0 0 1-2-2v-2.2" />
      <path className="d" d="M9.5 15.7L12 9.3l2.5 6.4" />
      <path className="d" d="M10.4 13.4h3.2" />
    </>
  ),
  rag: (
    <>
      <circle className="m" cx="10.8" cy="10.8" r="6.5" />
      <path className="m" d="M15.5 15.5l5.2 5.2" />
      <path className="d" d="M8.2 9.3h5.2M8.2 12.1h3.6" />
    </>
  ),
  genCloud: (
    <>
      <path className="m" d="M6.3 14.1a3.2 3.2 0 0 1-.4-6.4 4.7 4.7 0 0 1 9-1.4 3.5 3.5 0 0 1 1.2 6.6" />
      <path className="d" d="M8.1 11.6a2.1 2.1 0 0 1 2.1-1.9" />
      <path className="ds" d="M17.7 14.1l.85 2.15 2.15.85-2.15.85-.85 2.15-.85-2.15-2.15-.85 2.15-.85z" />
    </>
  ),
  genLocal: (
    <>
      <rect className="m" x="4.6" y="6.2" width="9.4" height="9.4" rx="1.9" />
      <path className="d" d="M7 4v2.2M11.6 4v2.2M7 15.6v2.2M11.6 15.6v2.2M2.5 8.7h2.1M2.5 13.1h2.1" />
      <circle className="ds" cx="9.3" cy="10.9" r="1.15" />
      <path className="ds" d="M17.7 14.1l.85 2.15 2.15.85-2.15.85-.85 2.15-.85-2.15-2.15-.85 2.15-.85z" />
    </>
  ),
  video: (
    <>
      <rect className="m" x="3.4" y="5.8" width="17.2" height="12.8" rx="2.6" />
      <path className="ds" d="M10.4 9.4l4.5 2.9-4.5 2.9z" />
      <path className="d" d="M6.6 16.1h6.2" />
    </>
  ),
  bolt: (
    <>
      <path className="m" d="M13.4 2.8L5.2 13.4h5.4L9.6 21.2l8.2-10.6h-5.4z" />
      <path className="d" d="M11.2 8.6l-1.5 3.2h2.4" />
    </>
  ),
  balance: (
    <>
      <path className="m" d="M12 4.4v15.2M8.4 19.6h7.2M5 7.4h14M5 7.4v3.4M19 7.4v3.4" />
      <path className="d" d="M2.9 11.6a2.1 2.1 0 0 0 4.2 0M16.9 11.6a2.1 2.1 0 0 0 4.2 0" />
      <path className="ds" d="M12 4.4l-1.1 1.9h2.2z" />
    </>
  ),
  anim: (
    <>
      <rect className="m" x="6.4" y="4.6" width="13.2" height="12" rx="2.2" />
      <path className="m" d="M3.6 8.2v9a2.4 2.4 0 0 0 2.4 2.4h9.2" />
      <path className="ds" d="M11.2 8.8l3.6 2.3-3.6 2.3z" />
    </>
  ),
  upscale: (
    <>
      <path className="m" d="M9.4 4.2H4.2v5.2M14.6 4.2h5.2v5.2M4.2 14.6v5.2h5.2M19.8 14.6v5.2h-5.2" />
      <rect className="d" x="8.6" y="8.6" width="6.8" height="6.8" rx="1.6" />
    </>
  ),
  searchImage: (
    <>
      <circle className="m" cx="10.6" cy="10.6" r="6.4" />
      <path className="m" d="M15.3 15.3l5.3 5.3" />
      <path className="d" d="M7.3 11.9l2-2 1.7 1.7 1.2-1.2 1.9 1.9" />
      <circle className="ds" cx="8.5" cy="8.5" r="0.85" />
    </>
  ),
  globe: (
    <>
      <circle className="m" cx="10.8" cy="10.8" r="6.4" />
      <path className="m" d="M10.8 4.4c1.8 1.7 2.7 3.9 2.7 6.4s-.9 4.7-2.7 6.4c-1.8-1.7-2.7-3.9-2.7-6.4s.9-4.7 2.7-6.4z" />
      <path className="m" d="M15.5 15.5l5.2 5.2" />
      <path className="d" d="M4.4 10.8h12.8" />
    </>
  ),
  trash: (
    <>
      <path className="m" d="M4.4 6.6h15.2" />
      <path className="m" d="M9.4 6.6V4.8a1.2 1.2 0 0 1 1.2-1.2h2.8a1.2 1.2 0 0 1 1.2 1.2v1.8" />
      <path className="m" d="M6.4 6.6l.9 12.4a2 2 0 0 0 2 1.9h5.4a2 2 0 0 0 2-1.9l.9-12.4" />
      <path className="d" d="M10.4 10.2v6.4M13.6 10.2v6.4" />
    </>
  ),
  stop: <rect className="ms" x="7" y="7" width="10" height="10" rx="2.5" />,
  build: (
    <>
      <path className="m" d="M14.7 6.2a3.6 3.6 0 0 0-4.9 4.4L5 15.4a1.9 1.9 0 0 0 0 2.7l.9.9a1.9 1.9 0 0 0 2.7 0l4.8-4.8a3.6 3.6 0 0 0 4.4-4.9l-2.1 2.1-2.2-.6-.6-2.2 2.1-2.1z" />
      <path className="d" d="M15.4 15.2l3.2 3.2" />
    </>
  ),
  ceo: (
    <>
      <path className="m" d="M4 8.2l3.8 3.2L12 5.4l4.2 6L20 8.2l-1.5 9.4H5.5z" />
      <path className="d" d="M7.4 18.6h9.2" />
      <circle className="ds" cx="12" cy="5.4" r="0.9" />
    </>
  ),
  hourglass: (
    <>
      <path className="m" d="M7 3.6h10M7 20.4h10" />
      <path className="m" d="M8.2 3.6c0 4 3.8 5.9 3.8 8.4s-3.8 4.4-3.8 8.4M15.8 3.6c0 4-3.8 5.9-3.8 8.4s3.8 4.4 3.8 8.4" />
    </>
  ),
  // 會議摘要：一張紀錄紙＋旁邊的聲波，代表音檔變成重點
  meeting: (
    <>
      <path className="m" d="M13.4 3.2H7a2 2 0 0 0-2 2v13.6a2 2 0 0 0 2 2h7.2a2 2 0 0 0 2-2V6.8z" />
      <path className="d" d="M13.4 3.2v3.6h3.8" />
      <path className="d" d="M7.8 11.2h5.2M7.8 14h3.8" />
      <path className="ds" d="M18.6 10.4v3.2M21 8.6v6.8" />
    </>
  ),
  plus: <path className="m" d="M12 5v14M5 12h14" />,
  send: (
    <>
      <path className="m" d="M12 19V5" />
      <path className="m" d="M6.2 10.8L12 5l5.8 5.8" />
    </>
  ),
};

interface Props {
  name: IconName;
  size?: number;
  className?: string;
  /** 有給就當圖片朗讀；不給就對螢幕閱讀器隱藏，按鈕自己的 aria-label 負責。 */
  title?: string;
}

export function Icon({ name, size = 20, className, title }: Props) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      className={className ? 'app-icon ' + className : 'app-icon'}
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      focusable="false"
    >
      {title ? <title>{title}</title> : null}
      <g>{ICONS[name]}</g>
    </svg>
  );
}
