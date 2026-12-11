import { useState } from 'react';
import { Preferences } from '@capacitor/preferences';
import { t, useLocale } from '../lib/i18n';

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

export default function Onboarding({ onGo, onClose }: Props) {
  const locale = useLocale();
  void locale;
  const [step, setStep] = useState(0);

  const STEPS = [
    {
      title: t('ob_welcome_title'),
      body: t('ob_welcome_body'),
      action: null as null | { label: string; tab: 'chat' | 'local' | 'settings' },
    },
    {
      title: t('ob_device_title'),
      body: t('ob_device_body'),
      action: { label: t('ob_device_action'), tab: 'local' as const },
    },
    {
      title: t('ob_key_title'),
      body: t('ob_key_body'),
      action: { label: t('ob_key_action'), tab: 'settings' as const },
    },
  ];

  const cur = STEPS[step];
  const last = step === STEPS.length - 1;

  async function close() {
    await finishOnboarding();
    onClose();
  }

  return (
    <div className="lightbox">
      <div className="lightbox-box onboard-box" onClick={(e) => e.stopPropagation()}>
        <div className="muted">
          {t('ob_step', { i: step + 1, n: STEPS.length })}
        </div>
        <h3 style={{ marginTop: 6 }}>{cur.title}</h3>
        <p className="muted" style={{ lineHeight: 1.6 }}>
          {cur.body}
        </p>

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
              {t('ob_prev')}
            </button>
          ) : (
            <button className="ghost" onClick={() => void close()}>
              {t('ob_skip')}
            </button>
          )}
          <button
            className="primary grow"
            onClick={() => {
              if (last) void close();
              else setStep(step + 1);
            }}
          >
            {last ? t('ob_start') : t('ob_next')}
          </button>
        </div>
      </div>
    </div>
  );
}
