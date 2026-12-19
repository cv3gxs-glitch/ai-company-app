import { useCallback, useEffect, useRef, useState } from 'react';
import {
  LocalModel,
  isNative,
  type RoundtableRow,
  type RoundtableTask,
  type RoundtableTranslation,
  type RoundtableTurn,
} from '../lib/native';
import { isCodingOnlyKey, isNonTextKey, loadFinmind, loadSettings, type KeyEntry } from '../lib/store';
import { isRoutableKey } from '../lib/paidModelCore';
import { t, useLocale } from '../lib/i18n';
import { copyText } from '../lib/save';
import { registerArtifact } from '../lib/artifactBus';
import { recordError } from '../lib/diagnostics';
import { capabilityPriorForModel, diversifyRanked } from '../lib/modelRouter';
import { modelStats, modelStatsKey } from '../lib/perf';
import { rankKeys } from '../lib/routeCandidate';
import {
  assignRoles, classifyTopic, presetLenses, quickLenses, rolePayload,
  type RoundtablePreset,
} from '../lib/roundtableLensCore';
import { codingScore } from '../lib/brains';
import { classifyWithMemories } from '../lib/brainTierCore';
import { listModelMemories } from '../lib/modelMemory';
import { useNativeListener } from '../lib/useNativeListener';
import {
  cancelTaskRecord,
  failTaskRecord,
  getTaskRecord,
  startTaskRecord,
  succeedTaskRecord,
  updateTaskStep,
} from '../lib/taskMachine';

interface Props {
  keys: KeyEntry[];
  /** 全功能；false 時完整版與地端模型鎖住，快速版照常 */
  pro: boolean;
  onNeedPro: () => void;
}

/** 舊任務的資訊卡帶著資料清單與來源編號：畫面前把它們拿掉 */
function cleanCard(s?: string): string {
  if (!s) return '';
  const at = s.indexOf('\n\n資料清單：');
  const base = at >= 0 ? s.slice(0, at) : s;
  return base.replace(/\s*\[(網|FM|YH)\d+\]/g, '').trim();
}

function stageLabel(stage: string): string {
  if (stage === 'independent') return t('rt_stage_independent');
  if (stage === 'debate') return t('rt_stage_debate');
  if (stage === 'reevaluate') return t('rt_stage_reevaluate');
  if (stage === 'verdict') return t('rt_stage_verdict');
  return t('rt_stage_research');
}

function stateLabel(state: string): string {
  if (state === 'done') return t('rt_state_done');
  if (state === 'failed') return t('rt_state_failed');
  if (state === 'cancelled') return t('rt_state_cancelled');
  return t('rt_state_running');
}

function fmtTime(ts?: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export default function RoundtablePage({ keys, pro, onNeedPro }: Props) {
  const locale = useLocale();
  const [topic, setTopic] = useState('');
  const [mode, setMode] = useState<'full' | 'quick'>('full');
  const [preset, setPreset] = useState<RoundtablePreset>('auto');
  const [web, setWeb] = useState(true);
  const [useLocal, setUseLocal] = useState(false);
  const [finmind, setFinmind] = useState('');
  const [order, setOrder] = useState<KeyEntry[]>([]);
  /** 使用者手動調過順序就完全照手動排，不再用 ModelRouter 重排 */
  const [manualOrder, setManualOrder] = useState(false);
  const [task, setTask] = useState<RoundtableTask | null>(null);
  const [history, setHistory] = useState<RoundtableRow[]>([]);
  const [running, setRunning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [showHistory, setShowHistory] = useState(false);
  /** 討論模式的細節（說明、上網、地端、模型排序）：預設收起，只留完整版／快速版 */
  const [modeOpen, setModeOpen] = useState(false);
  /** 目前這場翻成介面語系的內容；沒翻或介面就是繁體中文時為 null */
  const [trans, setTrans] = useState<RoundtableTranslation | null>(null);
  const [translating, setTranslating] = useState(false);
  const [transErr, setTransErr] = useState('');
  /** 最終報告剛複製完，按鈕文字先改成「已複製」 */
  const [copied, setCopied] = useState(false);
  /** 只重寫裁決（各角色發言不動） */
  const [rewriting, setRewriting] = useState(false);
  const [rewriteMsg, setRewriteMsg] = useState('');
  const mounted = useRef(true);

  /** 圓桌任務登記進 TaskMachine（強化階段 4，不入引擎鎖：原生非同步任務）。
   *  同步原生狀態：live→running、done→succeeded、failed→failed、cancelled→cancelled。
   *  已是終態就不重複轉移，避免診斷噪音；App 重開後原生還在跑會從 interrupted 回到 running。 */
  function syncRoundtableTask(st: RoundtableTask) {
    const id = 'roundtable:' + st.id;
    const label = st.topic || st.id;
    if (st.state === 'done') {
      // ArtifactBus：圓桌結論登記為文字產物。只存參照（roundtable:<id>:verdict）
      // 與位元組長度，結論本體留在原生任務紀錄裡，不複製進索引；同 locator 去重。
      if (st.verdict && st.verdict.trim()) {
        registerArtifact({
          kind: 'text',
          source: 'roundtable',
          taskId: id,
          label: st.topic || st.id,
          locatorType: 'storage-ref',
          locator: 'roundtable:' + st.id + ':verdict',
          mime: 'text/plain',
          sizeBytes: new TextEncoder().encode(st.verdict).length,
        });
      }
      if (getTaskRecord(id)?.state !== 'succeeded') {
        startTaskRecord({ id, kind: 'roundtable', label });
        succeedTaskRecord(id);
      }
    } else if (st.state === 'failed') {
      if (getTaskRecord(id)?.state !== 'failed') {
        startTaskRecord({ id, kind: 'roundtable', label });
        failTaskRecord(id, st.stopReason || 'roundtable failed');
      }
    } else if (st.state === 'cancelled') {
      if (getTaskRecord(id)?.state !== 'cancelled') {
        startTaskRecord({ id, kind: 'roundtable', label });
        cancelTaskRecord(id);
      }
    } else {
      if (getTaskRecord(id)?.state !== 'running') startTaskRecord({ id, kind: 'roundtable', label });
      updateTaskStep(id, st.state);
    }
  }

  const usable = keys.filter((k) => isRoutableKey(k) && !isCodingOnlyKey(k) && !isNonTextKey(k));

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // 金鑰清單變了就重建排班；已存在於 order 的順序盡量保留
  useEffect(() => {
    setOrder((prev) => {
      const keep = prev.filter((p) => usable.some((u) => u.id === p.id));
      const add = usable.filter((u) => !keep.some((k) => k.id === u.id));
      return [...keep, ...add];
    });
  }, [keys]);

  const loadHistory = useCallback(async () => {
    try {
      const h = await LocalModel.roundtableHistory();
      if (!mounted.current) return;
      setHistory(h.items || []);
      setRunning(!!h.running);
      if (h.running && h.runningId) {
        const st = await LocalModel.roundtableStatus({ id: h.runningId });
        syncRoundtableTask(st);
        if (mounted.current) setTask(st);
      }
    } catch {
      // 網頁環境沒有原生通道，維持空清單
    }
  }, []);

  useEffect(() => {
    void loadFinmind().then((v) => setFinmind(v));
    void loadHistory();
  }, [loadHistory]);

  useNativeListener<RoundtableTask>(
    true,
    (handler) => LocalModel.addListener('roundtableProgress', handler),
    (d) => {
      syncRoundtableTask(d);
      setTask((prev) => (prev && prev.id !== d.id ? prev : d));
      setRunning(d.state !== 'done' && d.state !== 'failed' && d.state !== 'cancelled');
    },
  );

  // 沒收到事件時（切回 App、別人開的任務）用輪詢補
  useEffect(() => {
    if (!task) return;
    if (task.state === 'done' || task.state === 'failed' || task.state === 'cancelled') {
      setRunning(false);
      return;
    }
    const id = window.setInterval(() => {
      void LocalModel.roundtableStatus({ id: task.id })
        .then((next) => {
          syncRoundtableTask(next);
          if (mounted.current) setTask(next);
        })
        .catch(() => undefined);
    }, 4000);
    return () => window.clearInterval(id);
  }, [task?.id, task?.state]);

  // 介面語系一換，就把這場討論翻成新語系；翻過的直接拿，不重翻
  useEffect(() => {
    if (!task || !isNative()) {
      setTrans(null);
      return;
    }
    const liveNow = task.state === 'queued' || task.state === 'research' || task.state === 'independent'
      || task.state === 'debate' || task.state === 'reevaluate' || task.state === 'verdict';
    const base = task.lang || 'zh-Hant';
    if (liveNow || locale === base) {
      setTrans(null);
      return;
    }
    const cached = task.translations?.[locale] ?? (task.viewLang === locale ? task.translation : undefined);
    if (cached) {
      setTrans(cached);
      return;
    }
    let alive = true;
    setTranslating(true);
    setTransErr('');
    void LocalModel.roundtableTranslate({ id: task.id, lang: locale })
      .then((next) => {
        if (!alive) return;
        setTask((prev) => (prev && prev.id === next.id ? next : prev));
        setTrans(next.translation ?? next.translations?.[locale] ?? null);
      })
      .catch((e) => {
        recordError('roundtable.translate', e, 'native');
        if (alive) setTransErr(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (alive) setTranslating(false);
      });
    return () => {
      alive = false;
    };
  }, [task?.id, task?.state, locale]);


  /**
   * 圓桌選模接上統一 ModelRouter（強化階段 2）：未手動排序時，
   * 依實測延遲／成功率／冷卻／未量測探索評分，再做供應商多樣性重排，
   * 讓輪替前段盡量來自不同供應商。手動排序完全保留；
   * 冷卻中者排最後當備援不剔除，原生端失敗自動跳過換人的行為不變。
   */
  function routedOrder(list: KeyEntry[]): KeyEntry[] {
    if (manualOrder || list.length < 2) return list;
    const ranked = rankKeys(list, { kind: 'roundtable' }, {
      speedFirst: true,
      prefiltered: true,
      codingScoreOf: codingScore,
    });
    const byId = new Map(list.map((k) => [k.id, k]));
    const sorted = diversifyRanked(ranked.map((x) => x.ranked))
      .map((r) => byId.get(r.candidate.id))
      .filter((k): k is KeyEntry => !!k);
    for (const k of list) if (!sorted.includes(k)) sorted.push(k);
    return sorted;
  }

  function move(i: number, dir: -1 | 1) {
    setManualOrder(true);
    setOrder((prev) => {
      const next = [...prev];
      const j = i + dir;
      if (j < 0 || j >= next.length) return prev;
      const tmp = next[i];
      next[i] = next[j];
      next[j] = tmp;
      return next;
    });
  }

  async function start() {
    const q = topic.trim();
    if (!q || busy) return;
    if (!isNative()) {
      setErr(t('rt_only_app'));
      return;
    }
    if (!pro && (mode === 'full' || useLocal)) {
      setErr(t('pro_rt_locked'));
      return;
    }
    if (order.length === 0 && !useLocal) {
      setErr(t('rt_need_key'));
      return;
    }
    setBusy(true);
    setErr('');
    setTask(null);
    try {
      const models: Array<{
        id: string;
        label: string;
        provider?: string;
        baseUrl?: string;
        apiKey?: string;
        model?: string;
        capability?: number;
        successRate?: number | null;
        reserve?: boolean;
        quarantine?: boolean;
      }> = routedOrder(order.filter((k) => isRoutableKey(k) && !isCodingOnlyKey(k) && !isNonTextKey(k))).map((k) => ({
        id: k.id,
        label: k.label,
        provider: k.provider,
        baseUrl: k.baseUrl,
        capability: capabilityPriorForModel(k.provider, k.model),
        successRate: modelStats(modelStatsKey(k.provider, k.model), k.label || k.model).successRate,
        reserve: k.roster === 'reserve',
        quarantine: !!k.quarantine || !!k.demoted,
        apiKey: k.apiKey,
        model: k.model,
      }));
      if (useLocal) {
        models.push({ id: 'local', label: t('rt_local_label'), provider: 'local', model: 'gemma-4-E2B-it', capability: 35 });
      }
      // 透鏡規格單一來源（roundtableLensCore）：分類→預設組→綁角色分配
      const cls = classifyTopic(q);
      const chosenPreset: Exclude<RoundtablePreset, 'auto'> =
        preset === 'auto' ? cls.preset : preset;
      const lenses = mode === 'full' ? presetLenses(chosenPreset, cls.type) : quickLenses(chosenPreset);
      // 大腦分層：主席只從大腦挑（工人可當與會者）；分類失敗照能力挑
      let brainIds = new Set<string>();
      try {
        const [settings, memories] = await Promise.all([loadSettings(), listModelMemories()]);
        const verdicts = classifyWithMemories(order, settings.brainPinnedIds ?? [], memories);
        brainIds = new Set([...verdicts.values()].filter((v) => v.tier === 'brain').map((v) => v.id));
      } catch { /* 不擋圓桌 */ }
      const hints = models.map((m) => {
        const k = order.find((x) => x.id === m.id);
        const st = k ? modelStats(modelStatsKey(k.provider, k.model), k.label || k.model) : null;
        return {
          id: m.id, provider: m.provider, capability: m.capability,
          successRate: m.successRate, avgLatencyMs: st?.avgLatencyMs ?? null,
          local: m.provider === 'local', reserve: m.reserve, quarantine: m.quarantine,
          brain: brainIds.has(m.id),
        };
      });
      const assigned = assignRoles(lenses, hints);
      const r = await LocalModel.roundtableStart({
        topic: q,
        mode,
        web,
        useLocal,
        maxRounds: 2,
        finmind,
        preset: chosenPreset,
        roles: rolePayload(assigned.roles),
        chairModelId: assigned.chairModelId,
        models,
      });
      const st = await LocalModel.roundtableStatus({ id: r.id });
      syncRoundtableTask(st);
      setTask(st);
      setRunning(true);
      setShowHistory(false);
      void loadHistory();
    } catch (e) {
      recordError('roundtable.start', e, 'native');
      setErr(e instanceof Error ? e.message : t('rt_fail'));
    } finally {
      setBusy(false);
    }
  }

  async function openTask(id: string) {
    try {
      const st = await LocalModel.roundtableStatus({ id });
      setTask(st);
      setShowHistory(false);
      setErr('');
    } catch (e) {
      recordError('roundtable.open', e, 'native');
      setErr(e instanceof Error ? e.message : t('rt_fail'));
    }
  }

  async function cancelTask() {
    if (!task) return;
    try {
      await LocalModel.roundtableCancel({ id: task.id });
      cancelTaskRecord('roundtable:' + task.id);
    } catch {
      // 取消失敗就等它跑完
    }
  }

  async function copyVerdict() {
    if (!task?.verdict) return;
    try {
      await copyText(trans?.verdict || task.verdict);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // 複製失敗就算了
    }
  }

  async function rewriteVerdict() {
    if (!task || rewriting) return;
    setRewriting(true);
    setRewriteMsg('');
    try {
      const next = await LocalModel.roundtableRewrite({ id: task.id });
      if (mounted.current) {
        setTask(next);
        setTrans(null);
      }
    } catch (e) {
      recordError('roundtable.rewrite', e, 'native');
      setRewriteMsg(e instanceof Error ? e.message : t('rt_fail'));
    } finally {
      setRewriting(false);
    }
  }

  async function deleteTask(id: string) {
    try {
      await LocalModel.roundtableDelete({ id });
      if (task?.id === id) setTask(null);
      void loadHistory();
    } catch (e) {
      recordError('roundtable.delete', e, 'native');
      setErr(e instanceof Error ? e.message : t('rt_fail'));
      setTimeout(() => setErr(''), 4000);
    }
  }

  const turns: RoundtableTurn[] = task?.turns ?? [];
  /** 共同資訊卡只顯示內容：來源編號、來源名稱與日期都不進畫面 */
  const cardText = task?.research ? (task.research.card || cleanCard(task.research.text)) : '';
  const verdictText = trans?.verdict || task?.verdict || '';
  const wordCount = verdictText.replace(/\s/g, '').length;
  const liveStates = new Set(['queued', 'research', 'independent', 'debate', 'reevaluate', 'verdict']);
  const live = !!task && liveStates.has(task.state);

  return (
    <div className="page">
      <div className="card">
        <h3>{t('rt_title')}</h3>
        <p className="muted">{t('rt_body')}</p>

        <div style={{ marginTop: 10 }}>
          <label>{t('rt_topic')}</label>
          <textarea value={topic} onChange={(e) => setTopic(e.target.value)} placeholder={t('rt_topic_ph')} />
        </div>

        <div style={{ marginTop: 10 }}>
          <div className="row">
            <button
              className={mode === 'full' ? 'primary' : ''}
              disabled={!pro}
              title={!pro ? t('pro_locked_hint') : ''}
              onClick={() => setMode('full')}
            >
              {t('rt_mode_full')}
              {!pro ? ' 🔒' : ''}
            </button>
            <button className={mode === 'quick' ? 'primary' : ''} onClick={() => setMode('quick')}>
              {t('rt_mode_quick')}
            </button>
            <button
              className="ghost small"
              onClick={() => setModeOpen((v) => !v)}
              aria-label={modeOpen ? t('collapse') : t('expand')}
              title={modeOpen ? t('collapse') : t('expand')}
            >
              {modeOpen ? '⌃' : '⌄'}
            </button>
          </div>
          <div style={{ marginTop: 10 }}>
            <label>{t('rt_preset')}</label>
            <div className="row" style={{ flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
              {(['auto', 'decision', 'investment', 'productTech', 'research'] as RoundtablePreset[]).map((p) => (
                <button
                  key={p}
                  className={preset === p ? 'primary small' : 'ghost small'}
                  onClick={() => setPreset(p)}
                >
                  {t(p === 'auto' ? 'rt_preset_auto'
                    : p === 'decision' ? 'rt_preset_decision'
                    : p === 'investment' ? 'rt_preset_investment'
                    : p === 'productTech' ? 'rt_preset_product_tech'
                    : 'rt_preset_research')}
                </button>
              ))}
            </div>
            <div className="muted" style={{ marginTop: 4 }}>{t('rt_preset_note')}</div>
          </div>
          {!pro ? (
            <div className="row" style={{ marginTop: 6 }}>
              <span className="muted grow">{t('pro_locked_hint')}</span>
              <button className="ghost small" onClick={onNeedPro}>
                {t('pro_subscribe')}
              </button>
            </div>
          ) : null}
          {modeOpen ? (
            <>
              <div className="muted" style={{ marginTop: 4 }}>
                {mode === 'full' ? t('rt_mode_full_note') : t('rt_mode_quick_note')}
              </div>
              <label className="check" style={{ marginTop: 10 }}>
                <input type="checkbox" checked={web} onChange={(e) => setWeb(e.target.checked)} />
                <span>{t('rt_web')}</span>
              </label>
              <label className="check">
                <input
                  type="checkbox"
                  checked={useLocal}
                  disabled={!pro}
                  onChange={(e) => setUseLocal(e.target.checked)}
                />
                <span>{t('rt_local_join')}</span>
              </label>
              <div style={{ marginTop: 10 }}>
                <label>{t('rt_order')}</label>
                {order.length === 0 ? (
                  <div className="muted">{t('rt_need_key')}</div>
                ) : (
                  <div className="rt-models">
                    {order.map((k, i) => (
                      <div className="rt-model-row" key={k.id}>
                        <span className="grow">
                          {k.label} · {k.model}
                        </span>
                        <button className="mini" onClick={() => move(i, -1)} disabled={i === 0} aria-label={t('rt_up')}>
                          ↑
                        </button>
                        <button
                          className="mini"
                          onClick={() => move(i, 1)}
                          disabled={i === order.length - 1}
                          aria-label={t('rt_down')}
                        >
                          ↓
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                <div className="muted" style={{ marginTop: 4 }}>
                  {t('rt_rotate_note')}
                </div>
              </div>
            </>
          ) : null}
        </div>

        <div className="row" style={{ marginTop: 12 }}>
          <button className="primary" onClick={() => void start()} disabled={busy}>
            {busy ? t('rt_starting') : t('rt_start_bg')}
          </button>
          <button onClick={() => setShowHistory(!showHistory)}>
            {t('rt_history_title')}
            {running ? ' ●' : ''}
          </button>
        </div>
        {err ? (
          <div className="err" style={{ marginTop: 8 }}>
            {err}
          </div>
        ) : null}
      </div>

      {showHistory ? (
        <div className="card">
          <h3>{t('rt_history_title')}</h3>
          {history.length === 0 ? (
            <div className="muted">{t('rt_empty')}</div>
          ) : (
            <div className="rt-history">
              {history.map((h) => (
                <div className="rt-history-row" key={h.id}>
                  <button className="rt-history-main" onClick={() => void openTask(h.id)}>
                    <span className="grow">{h.topic}</span>
                    <span className="muted">
                      {fmtTime(h.createdAt)} · {stateLabel(h.state)}
                    </span>
                  </button>
                  {h.state !== 'queued' && h.state !== 'research' ? (
                    <button className="mini" onClick={() => void deleteTask(h.id)} aria-label={t('delete')}>
                      ×
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {task ? (
        <div className="card">
          <div className="row">
            <h3 className="grow">{task.topic}</h3>
            <span className="badge">{stateLabel(task.state)}</span>
          </div>
          <div className="rt-bar" style={{ marginTop: 8 }}>
            <div style={{ width: `${Math.max(2, Math.min(100, task.progress || 0))}%` }} />
          </div>
          <div className="muted" style={{ marginTop: 6 }}>
            {task.step}
            {live ? ' · ' + t('rt_running_bg') : ''}
          </div>
          {task.error ? (
            <div className="err" style={{ marginTop: 8 }}>
              {task.error}
            </div>
          ) : null}
          {live ? (
            <div className="row" style={{ marginTop: 8 }}>
              <button onClick={() => void cancelTask()}>{t('rt_cancel')}</button>
            </div>
          ) : null}
          {task.meta?.specialist ? (
            <div className="muted" style={{ marginTop: 6 }}>
              {t('rt_specialist', { s: task.meta.specialist })}
            </div>
          ) : null}
          {task.meta ? (
            <div className="muted" style={{ marginTop: 4 }}>
              {t('rt_meta_line', {
                n: String(task.meta.sources ?? 0),
                c: String(task.meta.calls ?? 0),
                t: String(task.meta.elapsedSec ?? 0),
              })}
            </div>
          ) : null}
          {task.stopReason ? (
            <div className="muted" style={{ marginTop: 4 }}>
              {t('rt_stop_reason', { s: task.stopReason })}
            </div>
          ) : null}
        </div>
      ) : null}

      {translating ? <div className="muted center">{t('rt_translating')}</div> : null}
      {transErr ? <div className="err">{transErr}</div> : null}

      {task?.verdict ? (
        <div className="card rt-verdict">
          <div className="row wrap">
            <h3 className="grow">{t('rt_verdict_title')}</h3>
            <span className="muted">{t('rt_word_count', { n: String(wordCount) })}</span>
            <button className="ghost small" disabled={rewriting} onClick={() => void rewriteVerdict()}>
              {rewriting ? t('rt_rewriting') : t('rt_rewrite')}
            </button>
            <button className="ghost small" onClick={() => void copyVerdict()}>
              {copied ? t('copied') : t('copy')}
            </button>
          </div>
          {rewriteMsg ? <div className="err" style={{ marginTop: 6 }}>{rewriteMsg}</div> : null}
          <div className="rt-pre">{verdictText}</div>
        </div>
      ) : null}

      {task?.research ? (
        <details className="card rt-refs">
          <summary>
            <span className="grow">{t('rt_card_title')}</span>
            <span className="muted">{t('rt_refs_hint')}</span>
          </summary>
          {cardText ? (
            <div className="rt-pre">{trans?.researchText || cardText}</div>
          ) : (
            <div className="muted">{t('processing')}</div>
          )}
        </details>
      ) : null}

      {turns.map((x, i) => (
        <div className="card" key={i}>
          <div className="row">
            <span className="badge">{stageLabel(x.stage)}</span>
            <strong className="grow">{x.role}</strong>
            {x.model ? <span className="muted">{x.model}</span> : null}
          </div>
          <div className="rt-pre" style={{ marginTop: 8 }}>{trans?.turns?.[i] || x.text}</div>
        </div>
      ))}

      {!task && !showHistory && !busy ? <div className="empty">{t('rt_empty')}</div> : null}
    </div>
  );
}
