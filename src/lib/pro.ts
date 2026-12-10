import { Preferences } from '@capacitor/preferences';

export interface License {
  pro: boolean;
  /** 付款來源：newebpay（藍新）、trial（測試解鎖）、空字串（沒買） */
  source: '' | 'newebpay' | 'trial';
  orderNo: string;
  paidAt: string;
}

const STORAGE = 'ai_company_license_v1';
const EMPTY: License = { pro: false, source: '', orderNo: '', paidAt: '' };

export async function loadLicense(): Promise<License> {
  const { value } = await Preferences.get({ key: STORAGE });
  if (!value) return { ...EMPTY };
  try {
    return { ...EMPTY, ...(JSON.parse(value) as Partial<License>) };
  } catch {
    return { ...EMPTY };
  }
}

export async function saveLicense(license: License): Promise<void> {
  await Preferences.set({ key: STORAGE, value: JSON.stringify(license) });
}

/** 測試解鎖：給開發者自己與還沒接上藍新之前用，之後會被真正的授權蓋掉。 */
export async function enableTrial(): Promise<License> {
  const license: License = {
    pro: true,
    source: 'trial',
    orderNo: '',
    paidAt: new Date().toISOString(),
  };
  await saveLicense(license);
  return license;
}

export async function disablePro(): Promise<License> {
  await saveLicense({ ...EMPTY });
  return { ...EMPTY };
}
