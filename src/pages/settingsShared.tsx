// 設定頁共用元件/常數（v0.50.103 自 SettingsPage 抽離）
import type { ReactNode } from 'react';
import { t } from '../lib/i18n';
import type { IconName } from '../components/icons';
import type { ProviderId } from '../lib/store';

export const PROVIDERS: Array<{ id: ProviderId; label: string }> = [
  { id: 'agnes', label: 'Agnes' },
  { id: 'gemini', label: 'Gemini' },
  { id: 'openai', label: 'OpenAI' },
  { id: 'anthropic', label: 'Claude' },
  { id: 'deepseek', label: 'DeepSeek' },
  { id: 'xai', label: 'Grok' },
  { id: 'cohere', label: 'Cohere' },
  { id: 'groq', label: 'Groq' },
  { id: 'nvidia', label: 'NVIDIA' },
  { id: 'cloudflare', label: 'Cloudflare' },
  { id: 'openrouter', label: 'OpenRouter' },
  { id: 'custom', label: 'Custom' },
];

export const CLOUDFLARE_MODELS = [
  '@cf/openai/gpt-oss-20b',
  '@cf/openai/gpt-oss-120b',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
];

export type SetTab = 'sub' | 'ai' | 'chat' | 'app' | 'ceo' | 'github';
export const SETTINGS_TAB_KEY = 'settings_tab_v1';

/** 對話頁工具列每一顆按鈕的用途（跟 ChatPage 的順序一致；開發者專用的四顆不列） */
export const TOOL_GUIDE: Array<{ icon: IconName; title: string; desc: string }> = [
  { icon: 'attach', title: 'guide_t1', desc: 'guide_d1' },
  { icon: 'bolt', title: 'guide_t2', desc: 'guide_d2' },
  { icon: 'meeting', title: 'guide_t12', desc: 'guide_d12' },
  { icon: 'speaker', title: 'guide_t3', desc: 'guide_d3' },
  { icon: 'ocr', title: 'guide_t4', desc: 'guide_d4' },
  { icon: 'rag', title: 'guide_t5', desc: 'guide_d5' },
  { icon: 'genCloud', title: 'guide_t6', desc: 'guide_d6' },
  { icon: 'genLocal', title: 'guide_t7', desc: 'guide_d7' },
  { icon: 'upscale', title: 'guide_t8', desc: 'guide_d8' },
  { icon: 'searchImage', title: 'guide_t9', desc: 'guide_d9' },
  { icon: 'globe', title: 'guide_t10', desc: 'guide_d10' },
  { icon: 'trash', title: 'guide_t11', desc: 'guide_d11' },
];

export const CEO_CARD_OPEN_KEY = 'settings_ceo_open_v1';

/** CEO 分頁的摺疊卡片（v0.50.60）：標題列＋chevron，預設收起（第一張展開），
 *  開合狀態記在 localStorage。內容收起時不渲染，狀態都在父層不會遺失。 */
export function SettingsCard({
  title,
  summary,
  open,
  onToggle,
  children,
}: {
  title: string;
  /** 收起時也看得到的第二行摘要（計數/狀態），不展開也能判斷 */
  summary?: string;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <div className="card">
      <button
        type="button"
        className="settings-card-head"
        aria-expanded={open}
        onClick={onToggle}
      >
        <span style={{ flex: '1 1 auto', minWidth: 0 }}>
          <span className="settings-card-title" style={{ display: 'block' }}>{title}</span>
          {summary ? (
            <span className="muted" style={{ display: 'block', fontSize: 13, marginTop: 2, overflowWrap: 'anywhere' }}>
              {summary}
            </span>
          ) : null}
        </span>
        <span className={'settings-card-chevron' + (open ? ' open' : '')} aria-hidden="true">
          ▾
        </span>
      </button>
      {open ? <div className="settings-card-body">{children}</div> : null}
    </div>
  );
}

/** 卡片內的進階摺疊區（v0.50.70）：不常用的欄位收起來，主卡只留狀態與主要動作 */
export function AdvancedSection({
  open,
  onToggle,
  children,
}: {
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <div style={{ marginTop: 12, borderTop: '1px solid var(--border)', paddingTop: 4 }}>
      <button
        type="button"
        className="settings-card-head"
        aria-expanded={open}
        onClick={onToggle}
      >
        <span className="settings-card-title" style={{ fontSize: 14 }}>{t('advanced_title')}</span>
        <span className={'settings-card-chevron' + (open ? ' open' : '')} aria-hidden="true">
          ▾
        </span>
      </button>
      {open ? <div>{children}</div> : null}
    </div>
  );
}

