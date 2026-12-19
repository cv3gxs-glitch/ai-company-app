// 背景記憶萃取（v0.50.52）：CEO／對談一輪結束後，用輕量模型從對話裡
// 抽出值得長期記住的事，寫進 memoryProfile。沒有核准層（使用者明確要求，
// 全部跑免費服務）；失敗一律靜默＋記一筆診斷，絕不打擾使用者或擋主流程。
// 節流：同時最多一個萃取在跑、兩次之間至少間隔 MIN_INTERVAL_MS，
// 間隔內的新對話只保留最新一筆待處理。

import { chat } from './llm';
import { isRoutableKey } from './paidModelCore';
import { isCodingOnlyKey, isNonTextKey, keyPurposes, loadKeys, loadSettings, type KeyEntry } from './store';
import { rankCandidates } from './modelRouter';
import { modelStats, modelStatsKey } from './perf';
import { recordDiag } from './diagnostics';
import { parseExtraction, upsertMemories } from './memoryProfile';

const MIN_INTERVAL_MS = 60_000;
const MAX_CONVO_CHARS = 4000;

let inFlight = false;
let lastRunAt = 0;
let pending: { source: 'ceo' | 'chat'; userText: string; assistantText: string } | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

const EXTRACT_SYSTEM =
  '你是記憶萃取器。從一段使用者與 AI 的對話中，抽出值得長期記住、之後對話用得上的事實。\n' +
  '只抽使用者本人相關的持久資訊，不要抽這次任務的一次性細節、不要抽 AI 自己的話、不要猜測。\n' +
  '類別 category 只能是：profile（使用者檔案：稱呼、身分、所在地等）、' +
  'preferences（偏好與習慣）、people（身邊的人物與關係）、' +
  'commitments（承諾與待辦，有期限給 expiresAt 的 ISO 日期）、decisions（已做的決定）。\n' +
  'subject 是簡短主題（例如「稱呼」「媽媽生日」「咖啡偏好」），text 是一句話事實。\n' +
  '絕對不要記錄 API key、密碼、token 等祕密。沒有值得記的就回 []。\n' +
  '只回 JSON 陣列，不要其他文字：[{"category":"preferences","subject":"咖啡","text":"使用者喜歡冰美式不加糖"}]';

/** 輕量模型排序：與 ceoAgent 的 light 目的同路（ModelRouter 延遲排序），這裡獨立實作避免循環 import */
async function pickLightKeys(): Promise<KeyEntry[]> {
  const [keys, settings] = await Promise.all([loadKeys(), loadSettings()]);
  void settings;
  const usable = keys.filter((k) => isRoutableKey(k) && !isCodingOnlyKey(k) && !isNonTextKey(k));
  if (!usable.length) return [];
  const ranked = rankCandidates(
    usable.map((k, i) => ({
      id: k.id,
      provider: k.provider,
      model: k.model,
      label: k.label,
      purposes: keyPurposes(k),
      reserve: k.roster === 'reserve',
        quarantine: !!k.quarantine || !!k.demoted,
      priority: i,
      stats: modelStats(modelStatsKey(k.provider, k.model), k.label || k.model),
    })),
    { kind: 'light', estimatedPromptTokens: 2500, reservedOutputTokens: 600 },
    { speedFirst: true },
  );
  const byId = new Map(usable.map((k) => [k.id, k]));
  return ranked.map((r) => byId.get(r.candidate.id)).filter((k): k is KeyEntry => !!k);
}

async function runExtraction(job: {
  source: 'ceo' | 'chat';
  userText: string;
  assistantText: string;
}): Promise<void> {
  const keys = await pickLightKeys();
  if (!keys.length) return;
  const convo =
    '使用者：' + job.userText.slice(0, MAX_CONVO_CHARS / 2) +
    '\nAI：' + job.assistantText.slice(0, MAX_CONVO_CHARS / 2);
  let lastError: unknown = null;
  for (const key of keys.slice(0, 3)) {
    try {
      const res = await chat(key, [{ role: 'user', content: convo }], {
        systemPrompt: EXTRACT_SYSTEM,
        temperature: 0,
        maxTokens: 600,
        taskKind: 'light',
      });
      const inputs = parseExtraction(res.text).map((i) => ({ ...i, source: job.source }));
      const n = upsertMemories(inputs);
      if (n > 0) {
        recordDiag({
          category: 'unknown',
          source: 'memoryExtract',
          message: '背景萃取寫入 ' + n + ' 條長期記憶（來源 ' + job.source + '）',
        });
      }
      return;
    } catch (e) {
      lastError = e;
    }
  }
  recordDiag({
    category: 'unknown',
    source: 'memoryExtract',
    message:
      '背景記憶萃取失敗（靜默）：' +
      (lastError instanceof Error ? lastError.message : String(lastError ?? 'unknown')).slice(0, 160),
  });
}

function pump(): void {
  if (inFlight || !pending) return;
  const wait = lastRunAt + MIN_INTERVAL_MS - Date.now();
  if (wait > 0) {
    if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        pump();
      }, wait);
    }
    return;
  }
  const job = pending;
  pending = null;
  inFlight = true;
  lastRunAt = Date.now();
  void runExtraction(job)
    .catch(() => undefined)
    .finally(() => {
      inFlight = false;
      pump();
    });
}

/**
 * 排入背景萃取（fire-and-forget）。文字太短直接跳過，省免費額度。
 */
export function scheduleMemoryExtraction(
  source: 'ceo' | 'chat',
  userText: string,
  assistantText: string,
): void {
  try {
    const u = String(userText ?? '').trim();
    const a = String(assistantText ?? '').trim();
    if (u.length < 8) return;
    pending = { source, userText: u, assistantText: a };
    pump();
  } catch {
    /* 萃取排程失敗不影響主流程 */
  }
}
