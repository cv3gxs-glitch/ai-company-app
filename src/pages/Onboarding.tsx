import { useState } from 'react';
import { Preferences } from '@capacitor/preferences';

const KEY = 'ai_company_onboard_v1';

export async function onboardingDone(): Promise<boolean> {
  const { value } = await Preferences.get({ key: KEY });
  return value === 'done';
}

export async function finishOnboarding(): Promise<void> {
  await Preferences.set({ key: KEY, value: 'done' });
}

interface Props {
  /** 使用者選了「去哪裡」時切到那個分頁 */
  onGo: (tab: 'chat' | 'local' | 'settings') => void;
  onClose: () => void;
}

const STEPS = [
  {
    title: '歡迎使用 AI智能公司',
    body:
      '這支 App 把五件事放在一起：對談（問任何問題）、圓桌（多角色一起討論）、地端模型（在手機上跑 AI）、' +
      '瀏覽器（直接用 ChatGPT 與 Gemini 的網頁版）、設定（金鑰與偏好）。' +
      '先花一分鐘把下面三件事看一眼，之後隨時可以在「設定」裡改。',
    action: null as null | { label: string; tab: 'chat' | 'local' | 'settings' },
  },
  {
    title: '要不要讓它在手機上自己跑',
    body:
      '地端模型是選配：去背、認圖、即時聽翻譯下載好就能用，不連網也行、不扣點數。' +
      '想要完全離線的對談，再下載離線大腦（Gemma 4 E2B，2.4 GB，建議 8 GB 以上的手機）。' +
      '這些模型不會跟著安裝檔一起下載，你可以只挑用得到的，之後也能一鍵全部清除。',
    action: { label: '去挑模型', tab: 'local' as const },
  },
  {
    title: '金鑰與費用',
    body:
      '對談預設走你自己的 AI 金鑰：到「設定」貼上 Agnes、Gemini、Groq 或 OpenAI 的金鑰就能用，' +
      '費用算在你自己帳號。不想填金鑰也可以只用瀏覽器分頁，直接開 ChatGPT、Gemini 網頁版。' +
      '地端模型是 99 元一次買斷，在「地端模型」分頁解鎖。',
    action: { label: '去填金鑰', tab: 'settings' as const },
  },
];

export default function Onboarding({ onGo, onClose }: Props) {
  const [step, setStep] = useState(0);
  const cur = STEPS[step];
  const last = step === STEPS.length - 1;

  async function close() {
    await finishOnboarding();
    onClose();
  }

  return (
    <div className="lightbox">
      <div className="lightbox-box onboard-box" onClick={(e) => e.stopPropagation()}>
        <div className="muted">第 {step + 1} / {STEPS.length} 步</div>
        <h3 style={{ marginTop: 6 }}>{cur.title}</h3>
        <p className="muted" style={{ lineHeight: 1.6 }}>{cur.body}</p>

        {cur.action ? (
          <button
            className="ghost small"
            style={{ marginTop: 6 }}
            onClick={() => {
              void finishOnboarding();
              onGo(cur.action!.tab);
            }}
          >
            {cur.action.label} →
          </button>
        ) : null}

        <div className="row" style={{ marginTop: 16 }}>
          {step > 0 ? (
            <button className="ghost" onClick={() => setStep(step - 1)}>
              上一步
            </button>
          ) : (
            <button className="ghost" onClick={() => void close()}>
              跳過
            </button>
          )}
          <button
            className="primary grow"
            onClick={() => {
              if (last) void close();
              else setStep(step + 1);
            }}
          >
            {last ? '開始用' : '下一步'}
          </button>
        </div>
      </div>
    </div>
  );
}
