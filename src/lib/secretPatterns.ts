// 共用祕密偵測／遮蔽（v0.50.91）：diagnostics、ask_web_ai、雲端腳本掃描、
// browse_web 快照共用同一份規則，避免各處遮蔽不一致漏網。純函式。
export interface SecretPattern { kind: string; re: RegExp; replacement: string }

const PH = '[已遮蔽]';
export const SECRET_PATTERNS: SecretPattern[] = [
  { kind: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replacement: PH },
  { kind: 'json-field', re: /("(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|password|passwd|secret|client[_-]?secret|authorization|x-api-key|app[_-]?password|private[_-]?key)"\s*:\s*)"[^"]*"/gi, replacement: '$1"' + PH + '"' },
  { kind: 'json-field', re: /('(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|authorization)'\s*:\s*)'[^']*'/gi, replacement: "$1'" + PH + "'" },
  { kind: 'url-query', re: /([?&](?:key|api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|auth|authorization|signature|sig)=)[^&#\s"']+/gi, replacement: '$1' + PH },
  { kind: 'assignment', re: /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|client[_-]?secret|authorization|x-api-key)\b\s*[:=]\s*(?:Bearer\s+\S+|"[^"]*"|'[^']*'|\S+)/gi, replacement: '$1=' + PH },
  { kind: 'chinese', re: /(應用程式密碼|帳號密碼|密碼|金鑰|密鑰|權杖|驗證碼)\s*(?:是|為|:|：|=)\s*(?![不錯誤失敗已未太短長正])([^\s，。；;、]{4,})/g, replacement: '$1 ' + PH },
  { kind: 'bearer', re: /\bBearer\s+[A-Za-z0-9._\-+/=]{8,}/gi, replacement: 'Bearer ' + PH },
  { kind: 'known-prefix', re: /\b(?:sk-ant|sk|pk|rk|ghp|gho|ghs|ghu|github_pat|xox[baprs]|AIza|ya29|hf|gsk|nvapi|xai)[-_A-Za-z0-9.]{8,}\b/g, replacement: PH },
  { kind: 'gmail-app-password', re: /\b[a-z]{4}(?: [a-z]{4}){3}\b/g, replacement: PH },
  { kind: 'gmail-app-password', re: /(gmail[^\n]{0,24}?)\b[a-z]{16}\b/gi, replacement: '$1' + PH },
];
/** 通用長 token：只用於遮蔽（診斷/快照），掃描阻擋不用，避免 hash 誤判 */
export const GENERIC_LONG_TOKEN_RE = /\b[A-Za-z0-9_\-]{32,}\b/g;

export function redactSecretText(
  text: string,
  opts: { genericLongToken?: boolean } = {},
): { text: string; count: number; kinds: string[] } {
  let out = String(text ?? '');
  let count = 0;
  const kinds: string[] = [];
  for (const p of SECRET_PATTERNS) {
    out = out.replace(p.re, (...args: unknown[]) => {
      count += 1;
      if (!kinds.includes(p.kind)) kinds.push(p.kind);
      // 支援 $1 群組替換
      return p.replacement.replace(/\$(\d)/g, (_, n: string) => String(args[Number(n)] ?? ''));
    });
  }
  if (opts.genericLongToken) {
    out = out.replace(GENERIC_LONG_TOKEN_RE, () => {
      count += 1;
      if (!kinds.includes('long-token')) kinds.push('long-token');
      return PH;
    });
  }
  return { text: out, count, kinds };
}

/** 強訊號掃描（雲端腳本送公開 repo 前）：只回種類，不回值 */
export function scanSecrets(text: string): string[] {
  const kinds: string[] = [];
  for (const p of SECRET_PATTERNS) {
    // chinese 敘述句在腳本註解常見誤判，掃描時跳過；assignment 需值夠長才算
    if (p.kind === 'chinese' || p.kind === 'gmail-app-password') continue;
    if (p.kind === 'assignment') {
      // 腳本裡 token = process.env.X 是正常寫法；只擋寫死的字面值
      const lit = /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|client[_-]?secret)\b\s*[:=]\s*(?:"[^"\s]{8,}"|'[^'\s]{8,}')/i;
      if (lit.test(String(text ?? '')) && !kinds.includes(p.kind)) kinds.push(p.kind);
      continue;
    }
    const re = new RegExp(p.re.source, p.re.flags);
    if (re.test(String(text ?? '')) && !kinds.includes(p.kind)) kinds.push(p.kind);
  }
  return kinds;
}
