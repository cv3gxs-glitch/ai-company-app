/**
 * 生圖按鍵的自繪圖示：底是繪圖板（調色盤），雲端那顆右上多一朵藍色小雲。
 * 兩顆長得幾乎一樣，只差那朵雲，一眼就知道「同一個動作、只差在哪裡跑」。
 */
const PALETTE =
  'M12 2.6C6.7 2.6 2.4 6.9 2.4 12.2s4.3 9.6 9.6 9.6c.9 0 1.6-.7 1.6-1.6 0-.4-.2-.8-.4-1.1-.3-.3-.4-.6-.4-1.1a1.6 1.6 0 0 1 1.6-1.6h1.9c2.9 0 5.3-2.4 5.3-5.3 0-4.5-4.3-8.5-9.6-8.5Z';

const CLOUD =
  'M6.5 18.6a4.3 4.3 0 0 1-.5-8.6 5.8 5.8 0 0 1 11.2 1.5 3.9 3.9 0 0 1 .3 7.1H6.5Z';

export function PaintToolIcon({ cloud }: { cloud?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" style={{ display: 'block' }}>
      <g transform="translate(0.4 2.2) scale(0.86)">
        <path
          d={PALETTE}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
        <circle cx="8.6" cy="7.4" r="1" fill="currentColor" />
        <circle cx="6.6" cy="12.2" r="1" fill="currentColor" />
        <circle cx="12.4" cy="5.6" r="1" fill="currentColor" />
        <circle cx="16.6" cy="9.4" r="1" fill="currentColor" />
      </g>
      {cloud ? (
        <g transform="translate(11.4 -2) scale(0.62)">
          {/* 先用按鈕底色描一圈，把雲從繪圖板上分開；按鈕變色時邊也跟著換 */}
          <path
            d={CLOUD}
            fill="none"
            stroke="var(--tool-bg, var(--card))"
            strokeWidth="5"
            strokeLinejoin="round"
          />
          <path d={CLOUD} fill="var(--tool-cloud, var(--primary))" />
        </g>
      ) : null}
    </svg>
  );
}
