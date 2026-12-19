// 失敗學習＋模型能力健康檢查執行層（v0.50.79）。
// - refreshCautionNotes：夜間整理（或設定頁手動）分析診斷＋效能紀錄，
//   推導注意事項存本機，CEO prompt 注入（600 字預算，見 failureLearningCore）。
// - runCapabilityProbes：每週（夜間節流）或手動，對到期模型做兩個小請求探測
//   JSON／格式／工具呼叫能力（不看速度、探測不進延遲／成功率統計）。
//   連續能力失敗 → 隔離降權（quarantine）；恢復（>=80）→ 只解除健康降權，
//   不動新模型隔離。手動指定／釘選／手填模型永不被健康降權隔離，只記分數。
//   限流／逾時／網路／金鑰等暫時性錯誤不算能力失敗，不更新分數。

import { listDiag, recordDiag } from './diagnostics';
import { perfMarksSnapshot } from './perf';
import type { KeyEntry } from './store';
import { eligibleGeneralKeys } from './modelEligibilityCore';
import { loadVerifyStore, withHardTimeout, VERIFY_PROBE_TIMEOUT_MS } from './modelVerifyCore';
import {
  applyProbeOutcome,
  combineProbeScore,
  deriveCautionNotes,
  emptyHealth,
  isTransientProbeError,
  loadCautionNotes,
  loadHealthStore,
  mergeCautionNotes,
  probeDue,
  saveCautionNotes,
  saveHealthStore,
  PROBE_MAX_PER_RUN,
  type CautionNote,
  type HealthRecord,
} from './failureLearningCore';

export {
  clearCautionNotes,
  deleteCautionNote,
  loadCautionNotes,
  loadHealthStore,
  type CautionNote,
  type HealthRecord,
} from './failureLearningCore';

/** 分析診斷＋效能，更新注意事項儲存；回傳目前全部（未過期）注意事項 */
export function refreshCautionNotes(now: number = Date.now()): CautionNote[] {
  const derived = deriveCautionNotes(listDiag(), perfMarksSnapshot(), now);
  const merged = mergeCautionNotes(loadCautionNotes(), derived, now);
  const saved = saveCautionNotes(merged);
  if (derived.length) {
    recordDiag({
      category: 'tool',
      source: 'failure-learning',
      message:
        '失敗學習：本次推導 ' + derived.length + ' 條注意事項，儲存共 ' + saved.length +
        ' 條（注入預算 600 字、30 天到期）',
      meta: { derived: derived.length, stored: saved.length },
    });
  }
  return saved;
}

export interface ProbeResultLine {
  provider: string;
  model: string;
  label: string;
  /** null＝暫時性錯誤，本次不計分 */
  score: number | null;
  json: boolean;
  format: boolean;
  tool: boolean;
  demoted: boolean;
  note: string;
}

export interface ProbeRunResult {
  keys: KeyEntry[];
  changed: boolean;
  /** 節流跳過（未滿一週且非手動） */
  skipped: boolean;
  probed: number;
  inconclusive: number;
  demotedNow: string[];
  recoveredNow: string[];
  lines: ProbeResultLine[];
  lastRunAt: number;
}

const PROBE_JSON_SYSTEM = '你只回傳 JSON，不要任何說明文字，不要 code fence。';
const PROBE_JSON_USER = '回傳這個 JSON，欄位與值照抄：{"ok":true,"answer":7}';
const PROBE_TOOL_USER = '呼叫 probe_ping 工具，參數 n 填 7。不要回傳文字。';
const PROBE_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'probe_ping',
      description: '能力探測用工具，收到就照參數呼叫',
      parameters: {
        type: 'object',
        properties: { n: { type: 'number', description: '照指示填的數字' } },
        required: ['n'],
      },
    },
  },
];

export interface ProbeOptions {
  /** 手動執行：不受一週節流限制（仍受每輪上限） */
  force?: boolean;
  /** 每輪最多探測幾顆（預設 6；每顆 2 個小請求） */
  limit?: number;
  /** 受保護條目 id（brainOrder／ceoCodingModel 釘選）：不被健康降權隔離 */
  protectedIds?: Set<string>;
  now?: number;
}

/**
 * 執行能力探測。到期判定以每顆模型自己的 lastProbeAt 為準（一週），
 * 所以夜間每天呼叫也只會探到期的；每輪上限 PROBE_MAX_PER_RUN 顆控制成本
 * （每顆 2 個小請求：prompt 各約 60–90 token、輸出上限 64 token）。
 * 回傳可能更新過 quarantine 的 keys，呼叫端負責持久化（changed 時）。
 */
let probeChain: Promise<unknown> = Promise.resolve();
export function runCapabilityProbes(
  keys: KeyEntry[],
  opts: ProbeOptions = {},
): Promise<ProbeRunResult> {
  const run = probeChain.then(() => runCapabilityProbesInner(keys, opts));
  probeChain = run.catch(() => undefined);
  return run;
}
async function runCapabilityProbesInner(
  keys: KeyEntry[],
  opts: ProbeOptions = {},
): Promise<ProbeRunResult> {
  const now = opts.now ?? Date.now();
  const limit = Math.max(0, opts.limit ?? PROBE_MAX_PER_RUN);
  const protectedIds = opts.protectedIds ?? new Set<string>();
  const store = loadHealthStore();
  // 健康探測只探單一資格集合的一般主力（v0.50.102：專家不再被探，截圖的翻譯/aya/vision/coding 退出探測清單）
  const usable = eligibleGeneralKeys(keys, loadVerifyStore().byKey, { tier: 'active', now });
  // 同 provider+model 只探一次（多把金鑰共用同一份健康紀錄）
  const byModel = new Map<string, KeyEntry>();
  for (const k of usable) {
    const id = k.provider + ':' + k.model;
    if (!byModel.has(id)) byModel.set(id, k);
  }
  const due = [...byModel.values()].filter((k) =>
    probeDue(store.byKey[k.provider + ':' + k.model], now, !!opts.force),
  );
  const targets = due.slice(0, limit);
  const base: ProbeRunResult = {
    keys,
    changed: false,
    skipped: targets.length === 0,
    probed: 0,
    inconclusive: 0,
    demotedNow: [],
    recoveredNow: [],
    lines: [],
    lastRunAt: store.lastRunAt,
  };
  if (!targets.length) return base;

  const { chat } = await import('./llm');
  let next = keys;
  for (const entry of targets) {
    const id = entry.provider + ':' + entry.model;
    const prev = store.byKey[id] ?? emptyHealth(entry.provider, entry.model);
    let jsonText = '';
    let toolCalls: Array<{ name: string; args?: Record<string, unknown> }> | undefined;
    let transientNote = '';
    // 兩個小請求分開打：JSON／格式一顆、工具呼叫一顆，互不干擾評分。
    // 任一邊暫時性錯誤（限流／逾時／金鑰）整顆不計分，避免把額度問題誤判成能力差；
    // 非暫時性錯誤（例如端點不支援 tools 回 400）該項記 0 分照常計分。
    try {
      const r = await withHardTimeout(
        (signal) => chat(entry, [{ role: 'user', content: PROBE_JSON_USER }], {
          systemPrompt: PROBE_JSON_SYSTEM,
          temperature: 0,
          maxTokens: 64,
          taskKind: 'probe',
          skipStats: true,
          signal,
        }),
        VERIFY_PROBE_TIMEOUT_MS,
      );
      jsonText = r.text || '';
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (isTransientProbeError(msg)) transientNote = msg.slice(0, 80);
    }
    if (!transientNote) {
      try {
        const r = await withHardTimeout(
          (signal) => chat(entry, [{ role: 'user', content: PROBE_TOOL_USER }], {
            temperature: 0,
            maxTokens: 64,
            tools: PROBE_TOOLS,
            taskKind: 'probe',
            skipStats: true,
            signal,
          }),
          VERIFY_PROBE_TIMEOUT_MS,
        );
        toolCalls = r.toolCalls;
        // 有些模型不走原生 tool_calls、改在文字裡吐 JSON：不算工具呼叫成功（格式分已在上一顆評）
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (isTransientProbeError(msg)) transientNote = msg.slice(0, 80);
      }
    }
    if (transientNote) {
      base.inconclusive += 1;
      // 記下嘗試時間但不動分數：避免夜間天天對限流中的模型重打，下一週再探
      store.byKey[id] = { ...prev, lastProbeAt: now };
      base.lines.push({
        provider: entry.provider,
        model: entry.model,
        label: entry.label,
        score: null,
        json: false,
        format: false,
        tool: false,
        demoted: !!prev.demoted,
        note: '暫時性錯誤不計分：' + transientNote,
      });
      continue;
    }
    const scored = combineProbeScore(jsonText, toolCalls);
    const updated = applyProbeOutcome(prev, scored.score, now);
    store.byKey[id] = updated;
    base.probed += 1;
    const wasDemoted = !!prev.demoted;
    if (updated.demoted && !wasDemoted) base.demotedNow.push(id);
    if (!updated.demoted && wasDemoted) base.recoveredNow.push(id);
    base.lines.push({
      provider: entry.provider,
      model: entry.model,
      label: entry.label,
      score: scored.score,
      json: scored.json,
      format: scored.format,
      tool: scored.tool,
      demoted: updated.demoted,
      note:
        'JSON ' + (scored.json ? '✓' : '✗') + ' 格式 ' + (scored.format ? '✓' : '✗') +
        ' 工具 ' + (scored.tool ? '✓' : '✗') + '（健康分 ' + updated.score + '）' +
        (updated.demoted ? '，已隔離降權' : ''),
    });
    // 隔離降權／恢復：只動同 provider+model 的條目；手填／受保護條目不隔離。
    // 恢復時只解除「健康降權造成的隔離」：條目若同時是新模型隔離（autoManaged
    // 且 discoveredAt 近）無法從欄位區分，保守起見恢復只解除 demoted 標記對應的
    // quarantine，且該條目不是剛發現的新模型（discoveredAt 超過 7 天或沒有）。
    next = next.map((k) => {
      if (k.provider + ':' + k.model !== id) return k;
      if (updated.demoted && !k.quarantine && !k.manualModel && !protectedIds.has(k.id)) {
        return { ...k, quarantine: true };
      }
      if (!updated.demoted && wasDemoted && k.quarantine) {
        const freshDiscovery = !!k.autoManaged && !!k.discoveredAt && now - k.discoveredAt < 7 * 86_400_000;
        if (!freshDiscovery) return { ...k, quarantine: false };
      }
      return k;
    });
  }
  store.lastRunAt = now;
  saveHealthStore(store);
  base.keys = next;
  base.changed = JSON.stringify(next) !== JSON.stringify(keys);
  base.lastRunAt = now;
  base.skipped = false;
  recordDiag({
    category: 'tool',
    source: 'model-health-probe',
    message:
      '模型能力探測：探 ' + base.probed + ' 顆、不計分 ' + base.inconclusive + ' 顆' +
      (base.demotedNow.length ? '，新降權 ' + base.demotedNow.join('、') : '') +
      (base.recoveredNow.length ? '，恢復 ' + base.recoveredNow.join('、') : ''),
    meta: { probed: base.probed, inconclusive: base.inconclusive },
  });
  return base;
}

/** 設定頁顯示用：健康紀錄清單（分數低到高，沒分數的排後面） */
export function listHealthRecords(): HealthRecord[] {
  return Object.values(loadHealthStore().byKey).sort((a, b) => {
    const sa = a.score ?? 101;
    const sb = b.score ?? 101;
    return sa - sb || b.lastProbeAt - a.lastProbeAt;
  });
}
