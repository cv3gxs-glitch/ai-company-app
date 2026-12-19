// 設定頁尾段分頁（chat/sub/app，v0.50.103 自 SettingsPage 抽離）
// ctx 為父層狀態/動作集合（型別由父層保證）。
import { t } from '../lib/i18n';
import { Icon } from '../components/icons';
import { SettingsCard, TOOL_GUIDE } from './settingsShared';
import { Browser } from '@capacitor/browser';
import { clearPerf, perfSummary } from '../lib/perf';
import { clearCautionNotes, deleteCautionNote, loadCautionNotes, refreshCautionNotes } from '../lib/failureLearning';
import { clearDiag, diagSummary, exportDiagJson, listDiag } from '../lib/diagnostics';
import { artifactSummary, listArtifacts } from '../lib/artifactBus';
import { copyText } from '../lib/save';
import type { AppSettings } from '../lib/store';
import { isNative } from '../lib/native';
import { listTaskRecords } from '../lib/taskMachine';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function SettingsTailTabs({ ctx }: { ctx: any }) {
  const { tab, settings, patchSettings, ceoOpen, toggleCeoCard, ent, apkBusy, apkFail, apkMsg, apkPct, buying, checking, diagConfirm, diagManual, diagMsg, latest, perfVersion, restoreNo, subMsg, tapVersion, unlockCode, unlockMsg, unlockOpen, updateMsg, versionText, learnVersion, setDiagConfirm, setDiagManual, setDiagMsg, setDiagVersion, setPerfVersion, setRestoreNo, setUnlockCode, setUnlockOpen, buy, restore, doUnlock, checkUpdate, installUpdate, diagVersion, setLearnVersion } = ctx;
  return (
    <>
      {tab === 'chat' ? (
      <div className="card">
        <h3>{t('chat_settings')}</h3>
        <label>{t('live_lang_label')}</label>
        <select
          value={settings.liveFrom}
          onChange={(e) => void patchSettings({ liveFrom: e.target.value as AppSettings['liveFrom'] })}
        >
          <option value="auto">{t('live_lang_auto')}</option>
          <option value="en">{t('live_lang_en')}</option>
          <option value="zh">{t('live_lang_zh')}</option>
          <option value="ja">{t('live_lang_ja')}</option>
          <option value="ko">{t('live_lang_ko')}</option>
        </select>
        <div className="row">
          <div className="grow">{t('autoweb')}</div>
          <input
            type="checkbox"
            checked={settings.autoWeb}
            onChange={(e) => void patchSettings({ autoWeb: e.target.checked })}
          />
        </div>
        <div className="row" style={{ marginTop: 8 }}>
          <div className="grow">{t('autoroute')}</div>
          <input
            type="checkbox"
            checked={settings.autoRoute}
            onChange={(e) => void patchSettings({ autoRoute: e.target.checked })}
          />
        </div>
        <p className="muted" style={{ marginTop: 4 }}>
          {t('autoroute_off')}
        </p>
        <div className="row" style={{ marginTop: 8 }}>
          <div className="grow">{t('prefer_local')}</div>
          <input
            type="checkbox"
            checked={settings.preferLocal}
            onChange={(e) => void patchSettings({ preferLocal: e.target.checked })}
          />
        </div>
        <label style={{ marginTop: 12 }}>{t('sysprompt')}</label>
        <textarea
          value={settings.systemPrompt}
          onChange={(e) => void patchSettings({ systemPrompt: e.target.value })}
          placeholder={t('sysprompt_ph')}
        />
      </div>
      ) : null}

      {tab === 'sub' ? (
      <div className="card">
        <h3>{t('sub_title')}</h3>
        {ent?.dev ? (
          <p className="muted">{t('sub_dev')}</p>
        ) : (
          <>
            <p className="muted">
              {!ent
                ? t('storage_reading')
                : ent.inTrial
                  ? t('sub_trial', { d: String(ent.daysLeft) })
                  : ent.pro
                    ? t('sub_paid', { d: String(ent.daysLeft) })
                    : t('sub_expired')}
            </p>
            <div className="row wrap" style={{ marginTop: 8 }}>
              <button className="primary" disabled={!!buying} onClick={() => void buy('month')}>
                {buying === 'month' ? t('processing') : t('sub_month')}
              </button>
              <button className="primary" disabled={!!buying} onClick={() => void buy('year')}>
                {buying === 'year' ? t('processing') : t('sub_year')}
              </button>
            </div>
            <div className="row" style={{ marginTop: 8 }}>
              <input
                className="grow"
                value={restoreNo}
                onChange={(e) => setRestoreNo(e.target.value)}
                placeholder={t('sub_restore_ph')}
                autoCapitalize="characters"
                autoCorrect="off"
              />
              <button className="ghost small" onClick={() => void restore()}>
                {t('sub_restore')}
              </button>
            </div>
            <div className="muted" style={{ marginTop: 6 }}>
              {t('sub_locked_note')}
            </div>
            {ent && ent.orders.length > 0 ? (
              <div className="muted" style={{ marginTop: 6 }}>
                {t('sub_orders', { s: ent.orders.map((o: { no: string }) => o.no).slice(0, 3).join('、') })}
              </div>
            ) : null}
            {subMsg ? (
              <div className="muted" style={{ marginTop: 6 }}>
                {subMsg}
              </div>
            ) : null}
          </>
        )}
      </div>
      ) : null}

      {tab === 'app' ? (
      <>
      <SettingsCard title={t('ui_title')} summary={t((settings.theme ?? 'system') === 'system' ? 'ui_theme_system' : settings.theme === 'light' ? 'ui_theme_light' : 'ui_theme_dark')} open={!!ceoOpen['ui']} onToggle={() => toggleCeoCard('ui')}>
        <div className="muted" style={{ marginBottom: 6 }}>{t('ui_theme')}</div>
        <div className="row">
          {(['system', 'light', 'dark'] as const).map((v) => {
            const on = (settings.theme ?? 'system') === v;
            return (
              <button
                key={v}
                aria-pressed={on}
                className={(on ? 'primary' : 'ghost') + ' small'}
                onClick={() => void patchSettings({ theme: v })}
              >
                {t(v === 'system' ? 'ui_theme_system' : v === 'light' ? 'ui_theme_light' : 'ui_theme_dark')}
              </button>
            );
          })}
        </div>
        <div className="muted" style={{ margin: '10px 0 6px' }}>{t('ui_font')}</div>
        <div className="row">
          {([['small', 0.92], ['medium', 1], ['large', 1.08]] as const).map(([k, v]) => {
            const on = Math.abs((settings.fontScale ?? 1) - v) < 0.01;
            return (
              <button
                key={k}
                aria-pressed={on}
                className={(on ? 'primary' : 'ghost') + ' small'}
                onClick={() => void patchSettings({ fontScale: v })}
              >
                {t('ui_font_' + k)}
              </button>
            );
          })}
        </div>
      </SettingsCard>
      <SettingsCard title={t('routing_title')} summary={t('routing_' + (settings.routingPreference ?? 'balanced'))} open={!!ceoOpen['routing']} onToggle={() => toggleCeoCard('routing')}>
        <div className="row wrap" style={{ gap: 6 }}>
          {(['speed', 'balanced', 'quality'] as const).map((v) => {
            const on = (settings.routingPreference ?? 'balanced') === v;
            return (
              <button
                key={v}
                aria-pressed={on}
                className={(on ? 'primary' : 'ghost') + ' small'}
                onClick={() => void patchSettings({ routingPreference: v })}
              >
                {t('routing_' + v)}
              </button>
            );
          })}
        </div>
        <p className="muted" style={{ marginTop: 8 }}>{t('routing_note')}</p>
      </SettingsCard>
      <SettingsCard title={t('perf_diag_title')} open={!!ceoOpen['perf-diag']} onToggle={() => toggleCeoCard('perf-diag')}>
        <div style={{ fontWeight: 600 }}>{t('perf_title')}</div>
        <p className="muted">{t('perf_note')}</p>
        <div key={perfVersion} className="muted" style={{ whiteSpace: 'pre-line', marginTop: 6 }}>
          {perfSummary().length ? perfSummary().join('\n') : t('perf_empty')}
        </div>
        <button
          className="ghost small"
          style={{ marginTop: 8 }}
          onClick={() => {
            clearPerf();
            setPerfVersion((v: number) => v + 1);
          }}
        >
          {t('perf_clear')}
        </button>
        <div style={{ fontWeight: 600, marginTop: 16 }}>{t('diag_title')}</div>
        <p className="muted">{t('diag_note')}</p>
        {(() => {
          void diagVersion;
          const entries = listDiag();
          if (!entries.length) return <div className="muted" style={{ marginTop: 6 }}>{t('diag_empty')}</div>;
          const summary = diagSummary();
          const cats = Object.entries(summary).filter(([, n]) => n > 0);
          const recent = entries.slice(-5).reverse();
          return (
            <>
              <div className="muted" style={{ marginTop: 6 }}>
                {t('diag_total', { n: String(entries.length) })}
                {cats.length ? ' · ' + cats.map(([c, n]) => c + ' ' + n).join(' · ') : ''}
              </div>
              <div className="muted" style={{ whiteSpace: 'pre-line', marginTop: 6, fontSize: 13 }}>
                {recent
                  .map((e) => new Date(e.t).toLocaleString() + ' [' + e.category + '] ' + e.source + '：' + e.message.slice(0, 80))
                  .join('\n')}
              </div>
            </>
          );
        })()}
        {(() => {
          void diagVersion;
          const interrupted = listTaskRecords().filter((r) => r.state === 'interrupted');
          if (!interrupted.length) return null;
          const kindText: Record<string, string> = { ceo: 'CEO', chat: '對話', roundtable: '圓桌', build: '編譯' };
          return (
            <div className="muted" style={{ whiteSpace: 'pre-line', marginTop: 8, fontSize: 13 }}>
              {'中斷的任務（' + interrupted.length + '）：\n' +
                interrupted
                  .slice(-5)
                  .reverse()
                  .map(
                    (r) =>
                      new Date(r.updatedAt).toLocaleString() +
                      ' [' + (kindText[r.kind] || r.kind) + '] ' +
                      (r.label || r.id).slice(0, 60),
                  )
                  .join('\n')}
            </div>
          );
        })()}
        {(() => {
          void diagVersion;
          const sum = artifactSummary();
          if (!sum.total) return null;
          const kindText: Record<string, string> = { image: '圖片', video: '影片', audio: '音訊', apk: 'APK', file: '檔案', text: '文字' };
          const cats = Object.entries(sum.byKind).filter(([, n]) => (n || 0) > 0);
          const recent = listArtifacts({ limit: 5 });
          return (
            <div className="muted" style={{ whiteSpace: 'pre-line', marginTop: 8, fontSize: 13 }}>
              {'產物索引（' + sum.total + '）' +
                (cats.length ? ' · ' + cats.map(([k, n]) => (kindText[k] || k) + ' ' + n).join(' · ') : '') +
                '：\n' +
                recent
                  .map(
                    (r) =>
                      new Date(r.createdAt).toLocaleString() +
                      ' [' + (kindText[r.kind] || r.kind) + '/' + r.source + '] ' +
                      (r.label || r.id).slice(0, 60),
                  )
                  .join('\n')}
            </div>
          );
        })()}
        <div className="row" style={{ marginTop: 8, gap: 6 }}>
          <button
            className="ghost small"
            onClick={() => {
              void (async () => {
                try {
                  await copyText(exportDiagJson());
                  setDiagManual('');
                  setDiagMsg(t('diag_copied'));
                } catch {
                  setDiagMsg(t('diag_copy_manual'));
                  setDiagManual(exportDiagJson());
                }
              })();
            }}
          >
            {t('diag_copy')}
          </button>
          {diagConfirm ? (
            <>
              <span className="muted" style={{ fontSize: 13 }}>{t('diag_confirm_clear')}</span>
              <button
                className="danger small"
                onClick={() => {
                  clearDiag();
                  setDiagConfirm(false);
                  setDiagMsg('');
                  setDiagManual('');
                  setDiagVersion((v: number) => v + 1);
                }}
              >
                {t('diag_clear_yes')}
              </button>
              <button className="ghost small" onClick={() => setDiagConfirm(false)}>
                {t('cancel')}
              </button>
            </>
          ) : listDiag().length ? (
            <button className="ghost small" onClick={() => setDiagConfirm(true)}>
              {t('diag_clear')}
            </button>
          ) : null}
        </div>
        {diagMsg ? <div className="muted" style={{ marginTop: 6 }}>{diagMsg}</div> : null}
        {diagManual ? (
          <textarea
            readOnly
            value={diagManual}
            rows={8}
            style={{ width: '100%', marginTop: 6, fontSize: 12 }}
            onFocus={(e) => e.currentTarget.select()}
          />
        ) : null}
        <div style={{ fontWeight: 600, marginTop: 16 }}>{t('learn_title')}</div>
        <p className="muted">{t('learn_note')}</p>
        {(() => {
          void learnVersion;
          const notes = loadCautionNotes().filter((n) => n.expiresAt > Date.now());
          if (!notes.length) {
            return <div className="muted" style={{ marginTop: 6 }}>{t('learn_empty')}</div>;
          }
          return (
            <div style={{ marginTop: 6 }}>
              {notes.map((n) => (
                <div
                  key={n.key}
                  className="row"
                  style={{ gap: 8, alignItems: 'flex-start', marginTop: 6 }}
                >
                  <div className="grow" style={{ fontSize: 13, lineHeight: 1.6, overflowWrap: 'anywhere' }}>
                    {n.text}
                    <div className="muted" style={{ fontSize: 12 }}>
                      {t('learn_meta', {
                        n: String(n.count),
                        d: new Date(n.expiresAt).toLocaleDateString(),
                      })}
                    </div>
                  </div>
                  <button
                    className="ghost small"
                    onClick={() => {
                      deleteCautionNote(n.key);
                      setLearnVersion((v: number) => v + 1);
                    }}
                  >
                    {t('learn_delete')}
                  </button>
                </div>
              ))}
            </div>
          );
        })()}
        {loadCautionNotes().some((n) => n.expiresAt > Date.now()) ? (
        <div className="row wrap" style={{ marginTop: 8, gap: 6 }}>
          <button
            className="ghost small"
            onClick={() => {
              refreshCautionNotes();
              setLearnVersion((v: number) => v + 1);
            }}
          >
            {t('learn_refresh')}
          </button>
          <button
            className="ghost small"
            onClick={() => {
              clearCautionNotes();
              setLearnVersion((v: number) => v + 1);
            }}
          >
            {t('learn_clear')}
          </button>
        </div>
        ) : null}
      </SettingsCard>
      <SettingsCard
        title={t('app_version')}
        summary={t('current_version', { v: versionText || (isNative() ? t('storage_reading') : t('web_preview')) })}
        open={!!ceoOpen['app-version']}
        onToggle={() => toggleCeoCard('app-version')}
      >
        <p className="muted" onClick={tapVersion} style={{ cursor: 'default' }}>
          {t('current_version', { v: versionText || (isNative() ? t('storage_reading') : t('web_preview')) })}
          {latest ? ' · ' + t('update_available', { v: latest.versionName }) : ''}
        </p>
        {unlockOpen ? (
          <div style={{ marginTop: 8 }}>
            <input
              type="password"
              value={unlockCode}
              onChange={(e) => setUnlockCode(e.target.value)}
              placeholder={t('dev_code')}
              autoCapitalize="none"
              autoCorrect="off"
            />
            <div className="row" style={{ marginTop: 8 }}>
              <button className="primary" onClick={() => void doUnlock()}>
                {t('dev_unlock')}
              </button>
              <button className="ghost" onClick={() => setUnlockOpen(false)}>
                {t('cancel')}
              </button>
            </div>
          </div>
        ) : null}
        {updateMsg ? <div className="muted" style={{ marginTop: 4 }}>{updateMsg}</div> : null}
        {unlockMsg ? <div className="muted" style={{ marginTop: 6 }}>{unlockMsg}</div> : null}
        {latest ? (
          <>
            {latest.notes ? <p className="muted">{latest.notes}</p> : null}
            <button className="primary" disabled={apkBusy} onClick={() => void installUpdate()}>
              {apkBusy
                ? t('update_downloading', { p: String(apkPct >= 0 ? apkPct : 0) })
                : t('update_now')}
            </button>
            {apkMsg ? (
              <div className="muted" style={{ marginTop: 6 }}>
                {apkMsg}
              </div>
            ) : null}
            {apkFail ? (
              <div className="row" style={{ marginTop: 8 }}>
                <button className="ghost small" onClick={() => void Browser.open({ url: latest.apkUrl })}>
                  {t('open_in_browser')}
                </button>
              </div>
            ) : null}
          </>
        ) : (
          <button className="ghost small" disabled={!isNative() || checking} onClick={() => void checkUpdate()}>
            {checking ? t('checking') : t('check_update')}
          </button>
        )}
        <label className="check" style={{ marginTop: 12 }}>
          <input
            type="checkbox"
            checked={settings.autoUpdateCheck !== false}
            onChange={(e) => void patchSettings({ autoUpdateCheck: e.target.checked })}
          />
          <span>{t('auto_check_update')}</span>
        </label>
      </SettingsCard>
      <SettingsCard title={t('guide_title')} open={!!ceoOpen['guide']} onToggle={() => toggleCeoCard('guide')}>
        <div className="muted" style={{ marginBottom: 4 }}>
          {t('guide_intro')}
        </div>
        {TOOL_GUIDE.map((it, i) => (
          <div
            className="row"
            key={it.icon}
            style={{ padding: '10px 0', borderTop: i === 0 ? 'none' : '1px solid var(--border)' }}
          >
            <Icon name={it.icon} size={24} />
            <div className="grow" style={{ marginLeft: 12 }}>
              <div style={{ fontWeight: 600 }}>{t(it.title)}</div>
              <div className="muted" style={{ fontSize: 13 }}>
                {t(it.desc)}
              </div>
            </div>
          </div>
        ))}
      </SettingsCard>
      </>
      ) : null}

    </>
  );
}
