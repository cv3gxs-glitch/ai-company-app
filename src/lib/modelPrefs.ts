import { Preferences } from '@capacitor/preferences';

/**
 * 「地端模型」頁每一顆模型的設定，存在手機本機。
 * 存檔的人是設定頁，真正拿去跑的人是對話頁——兩邊都走這裡，才不會各存各的。
 */
export const MODEL_SETTINGS_KEY = 'ai_company_model_settings_v1';

export type ModelPrefs = Record<string, Record<string, string>>;

export async function loadModelPrefs(): Promise<ModelPrefs> {
  try {
    const r = await Preferences.get({ key: MODEL_SETTINGS_KEY });
    if (!r.value) return {};
    const parsed = JSON.parse(r.value) as ModelPrefs;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export async function saveModelPrefs(all: ModelPrefs): Promise<void> {
  await Preferences.set({ key: MODEL_SETTINGS_KEY, value: JSON.stringify(all) });
}

/** 讀一個設定值；沒存過就用預設值 */
export async function getModelSetting(modelId: string, key: string, def: string): Promise<string> {
  const all = await loadModelPrefs();
  const v = all[modelId]?.[key];
  return v === undefined || v === '' ? def : v;
}

export async function getModelNumber(modelId: string, key: string, def: number): Promise<number> {
  const v = await getModelSetting(modelId, key, String(def));
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}
