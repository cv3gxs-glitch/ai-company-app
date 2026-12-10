import { useMemo, useState } from 'react';
import { chat, type ChatMessage } from '../lib/llm';
import type { KeyEntry } from '../lib/store';

interface Props {
  keys: KeyEntry[];
}

export default function ChatPage({ keys }: Props) {
  const [selected, setSelected] = useState('');
  const [msgs, setMsgs] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const active = useMemo(() => {
    if (selected) return keys.find((k) => k.id === selected) ?? null;
    return keys.find((k) => k.apiKey) ?? null;
  }, [keys, selected]);

  async function send() {
    const text = input.trim();
    if (!text || busy) return;
    if (!active) {
      setErr('還沒設定可以用的模型，先到「設定」加一組模型與金鑰。');
      return;
    }
    const next: ChatMessage[] = [...msgs, { role: 'user', content: text }];
    setMsgs(next);
    setInput('');
    setErr('');
    setBusy(true);
    try {
      const r = await chat(active, next);
      setMsgs([...next, { role: 'assistant', content: r.text }]);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '呼叫失敗');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="page" style={{ paddingBottom: 0 }}>
        <div className="card">
          <div className="row">
            <div className="grow">
              <label>用哪一組模型</label>
              <select value={active?.id ?? ''} onChange={(e) => setSelected(e.target.value)}>
                <option value="">（自動選第一組有金鑰的）</option>
                {keys.map((k) => (
                  <option key={k.id} value={k.id}>
                    {k.label} · {k.model || '未填模型'}
                  </option>
                ))}
              </select>
            </div>
          </div>
          {keys.length === 0 ? (
            <p className="muted" style={{ marginTop: 8 }}>
              還沒有任何模型，先到「設定」新增一組。
            </p>
          ) : null}
        </div>
      </div>

      <div className="thread">
        {msgs.length === 0 ? (
          <div className="empty">直接問，或先到「圓桌」開一場討論。</div>
        ) : (
          msgs.map((m, i) => (
            <div key={i} className={'msg ' + (m.role === 'user' ? 'user' : 'ai')}>
              {m.content}
            </div>
          ))
        )}
        {busy ? <div className="msg ai muted">思考中…</div> : null}
        {err ? <div className="err">{err}</div> : null}
      </div>

      <div className="composer">
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="問 AI智能公司…"
          rows={1}
        />
        <button className="primary" onClick={() => void send()} disabled={busy}>
          送出
        </button>
      </div>
    </div>
  );
}
