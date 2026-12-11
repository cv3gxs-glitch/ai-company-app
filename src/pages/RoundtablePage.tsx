import { useState } from 'react';
import { chat, type ChatMessage } from '../lib/llm';
import type { KeyEntry } from '../lib/store';
import { localeName, replyLanguagePrompt, t, useLocale } from '../lib/i18n';

interface Props {
  keys: KeyEntry[];
}

interface Turn {
  role: string;
  text: string;
}

export default function RoundtablePage({ keys }: Props) {
  const locale = useLocale();
  const [topic, setTopic] = useState('');
  const [turns, setTurns] = useState<Turn[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [selected, setSelected] = useState('');

  const active = selected ? keys.find((k) => k.id === selected) : keys.find((k) => k.apiKey);

  const LENSES = [
    {
      id: 'basis',
      name: t('lens_basis'),
      prompt:
        '你負責「依據」這個角度。只講事實、數據、來源與前提條件；沒有根據的地方直接說沒有根據，不要補故事。用 3 到 5 句講完。' +
        ' ' +
        replyLanguagePrompt(),
    },
    {
      id: 'risk',
      name: t('lens_risk'),
      prompt:
        '你負責「風險」這個角度。指出最可能出錯的地方、代價與不可逆的後果，並說清楚什麼情況下會變糟。用 3 到 5 句講完。' +
        ' ' +
        replyLanguagePrompt(),
    },
    {
      id: 'action',
      name: t('lens_action'),
      prompt:
        '你負責「落地」這個角度。給出可以真的執行的下一步，步驟要具體到明天就能做。用 3 到 5 句講完。' +
        ' ' +
        replyLanguagePrompt(),
    },
  ];

  async function run() {
    const q = topic.trim();
    if (!q || busy) return;
    if (!active) {
      setErr(t('rt_need_key'));
      return;
    }
    setBusy(true);
    setErr('');
    setTurns([]);
    const collected: Turn[] = [];
    try {
      for (const lens of LENSES) {
        const messages: ChatMessage[] = [
          { role: 'system', content: lens.prompt },
          { role: 'user', content: q },
        ];
        const r = await chat(active, messages);
        collected.push({ role: lens.name, text: r.text });
        setTurns([...collected]);
      }
      collected.push({ role: t('chair'), text: t('processing') });
      const summary = await chat(active, [
        {
          role: 'system',
          content:
            '你是主席。根據下面三個角度的發言給出結論：先一句明確答案，再列 3 點關鍵理由，最後寫「下一步」。不要重複每個人的話。 ' +
            replyLanguagePrompt(),
        },
        {
          role: 'user',
          content: q + '\n\n' + collected.map((x) => '【' + x.role + '】' + x.text).join('\n\n'),
        },
      ]);
      collected.pop();
      collected.push({ role: t('chair'), text: summary.text });
      setTurns([...collected]);
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('rt_fail'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page">
      <div className="card">
        <h3>{t('rt_title')}</h3>
        <p className="muted">{t('rt_body')}</p>
        <div style={{ marginTop: 10 }}>
          <label>{t('rt_model')}</label>
          <select value={active?.id ?? ''} onChange={(e) => setSelected(e.target.value)}>
            {keys.map((k) => (
              <option key={k.id} value={k.id}>
                {k.label} · {k.model || t('no_model')}
              </option>
            ))}
          </select>
        </div>
        <div style={{ marginTop: 10 }}>
          <label>{t('rt_topic')}</label>
          <textarea value={topic} onChange={(e) => setTopic(e.target.value)} placeholder={t('rt_topic_ph')} />
        </div>
        <div className="row" style={{ marginTop: 10 }}>
          <button className="primary" onClick={() => void run()} disabled={busy}>
            {busy ? t('rt_running') : t('rt_start')}
          </button>
          <span className="muted">{localeName(locale)}</span>
        </div>
        {err ? (
          <div className="err" style={{ marginTop: 8 }}>
            {err}
          </div>
        ) : null}
      </div>

      {turns.map((x, i) => (
        <div className="card" key={i}>
          <div className="badge">{x.role}</div>
          <div style={{ marginTop: 8, whiteSpace: 'pre-wrap' }}>{x.text}</div>
        </div>
      ))}

      {turns.length === 0 && !busy ? <div className="empty">{t('rt_empty')}</div> : null}
    </div>
  );
}
