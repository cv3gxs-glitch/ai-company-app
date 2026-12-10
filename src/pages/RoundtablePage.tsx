import { useState } from 'react';
import { chat, type ChatMessage } from '../lib/llm';
import type { KeyEntry } from '../lib/store';

interface Props {
  keys: KeyEntry[];
}

interface Turn {
  role: string;
  text: string;
}

const LENSES = [
  {
    id: 'basis',
    name: '依據',
    prompt:
      '你負責「依據」這個角度。只講事實、數據、來源與前提條件；沒有根據的地方直接說沒有根據，不要補故事。用 3 到 5 句講完。',
  },
  {
    id: 'risk',
    name: '風險',
    prompt:
      '你負責「風險」這個角度。指出最可能出錯的地方、代價與不可逆的後果，並說清楚什麼情況下會變糟。用 3 到 5 句講完。',
  },
  {
    id: 'action',
    name: '落地',
    prompt:
      '你負責「落地」這個角度。給出可以真的執行的下一步，步驟要具體到明天就能做。用 3 到 5 句講完。',
  },
];

export default function RoundtablePage({ keys }: Props) {
  const [topic, setTopic] = useState('');
  const [turns, setTurns] = useState<Turn[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [selected, setSelected] = useState('');

  const active = selected ? keys.find((k) => k.id === selected) : keys.find((k) => k.apiKey);

  async function run() {
    const q = topic.trim();
    if (!q || busy) return;
    if (!active) {
      setErr('先到「設定」加一組模型與金鑰。');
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
          { role: 'user', content: '題目：' + q },
        ];
        const r = await chat(active, messages);
        collected.push({ role: lens.name, text: r.text });
        setTurns([...collected]);
      }
      collected.push({
        role: '主席',
        text: '討論中，最後由你整合。',
      });
      const summary = await chat(active, [
        {
          role: 'system',
          content:
            '你是主席。根據下面三個角度的發言給出結論：先一句明確答案，再列 3 點關鍵理由，最後寫「下一步」。不要重複每個人的話。',
        },
        {
          role: 'user',
          content:
            '題目：' + q + '\n\n' + collected.map((t) => '【' + t.role + '】' + t.text).join('\n\n'),
        },
      ]);
      collected.pop();
      collected.push({ role: '主席', text: summary.text });
      setTurns([...collected]);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '討論中斷');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page">
      <div className="card">
        <h3>圓桌討論</h3>
        <p className="muted">主席加三個角度：依據、風險、落地。每一輪各自講，最後由主席收斂成結論。</p>
        <div style={{ marginTop: 10 }}>
          <label>用哪一組模型</label>
          <select value={active?.id ?? ''} onChange={(e) => setSelected(e.target.value)}>
            {keys.map((k) => (
              <option key={k.id} value={k.id}>
                {k.label} · {k.model || '未填模型'}
              </option>
            ))}
          </select>
        </div>
        <div style={{ marginTop: 10 }}>
          <label>要討論什麼</label>
          <textarea value={topic} onChange={(e) => setTopic(e.target.value)} placeholder="例：我要不要把手上的 ETF 換成 00685L" />
        </div>
        <div className="row" style={{ marginTop: 10 }}>
          <button className="primary" onClick={() => void run()} disabled={busy}>
            {busy ? '討論中…' : '開始討論'}
          </button>
        </div>
        {err ? <div className="err" style={{ marginTop: 8 }}>{err}</div> : null}
      </div>

      {turns.map((t, i) => (
        <div className="card" key={i}>
          <div className="badge">{t.role}</div>
          <div style={{ marginTop: 8, whiteSpace: 'pre-wrap' }}>{t.text}</div>
        </div>
      ))}

      {turns.length === 0 && !busy ? (
        <div className="empty">還沒有討論紀錄。</div>
      ) : null}
    </div>
  );
}
