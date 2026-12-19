// 編譯紀錄整理（自 ceoAgent 逐字拆出，邏輯不變）：
// 從 Gradle/Kotlin/TS 的原始 log 裡抽出真正的編譯錯誤，供 CEO 修錯迴圈與指紋比對用。

export function extractErrorLog(log: string): string {
  if (!log) return '（抓不到編譯紀錄）';
  const clean = log.replace(/\x1b\[[0-9;]*m/g, '');
  const lines = clean.split('\n');
  // 先保留真正的編譯錯誤（Kotlin 的 e: file://... 等），放在最前面；不要讓 Gradle 下載／重試／cleanup 的雜訊把錯誤擠掉
  const digest = compileErrorDigest(clean);
  const marked = lines
    .map((l) => l.trim())
    .filter((l) =>
      /FAILURE:|Execution failed|What went wrong|> Task .* FAILED|Caused by|Unresolved reference|Type mismatch|None of the following functions|Cannot infer/i.test(
        l,
      ),
    )
    .slice(-80);
  const tail = lines.slice(-30).join('\n');
  let out = '';
  if (digest.length > 0) {
    out += '【編譯錯誤（共 ' + digest.length + ' 條）】\n' + digest.join('\n') + '\n';
  } else if (marked.length > 0) {
    out += '【錯誤相關行】\n' + marked.join('\n') + '\n';
  }
  out += '\n--- 最後 30 行 ---\n' + tail;
  return out.slice(0, 14000);
}

/** 把編譯錯誤（Kotlin 的 e: file://...、Gradle 的 error:、TS 的 error）去重後完整列出，不要只留最後幾行 */
export function compileErrorDigest(log: string): string[] {
  const clean = (log || '').replace(/\x1b\[[0-9;]*m/g, '');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of clean.split('\n')) {
    const l = raw.trim();
    if (!l) continue;
    if (!/^e:\s|\berror:\s|^Error:|^\[ERROR\]|Unresolved reference|Type mismatch|Conflicting|Composable invocations|Cannot access|Expecting|\bFAILURE: Build failed|Execution failed for task/i.test(l)) {
      continue;
    }
    const norm = l.replace(/\s+/g, ' ');
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(l);
    if (out.length >= 200) break;
  }
  return out;
}

export function fingerprintOf(log: string): string {
  const lines = log.split('\n').map((l) => l.trim());
  const key = lines.filter((l) => /error|failed|exception|unresolved/i.test(l)).slice(-8).join(' | ');
  return (key || lines.slice(-8).join(' | ')).slice(0, 500);
}

/** 編譯錯誤分類：billing/infra 不要自動修程式，code 才修 */
export type BuildErrorKind = 'billing' | 'infra' | 'signing' | 'code' | 'unknown';
export function classifyBuildError(log: string): BuildErrorKind {
  const t = log || '';
  if (/(payments? (?:have |has )?failed|spending limit|included minutes|free minutes|usage limit|billing|not been started because|Artifact storage quota|Actions minutes)/i.test(t)) return 'billing';
  if (/(keystore|signing|ANDROID_KEYSTORE|certificate|jks|p12)/i.test(t) && /(missing|not found|缺少|找不到|failed|error)/i.test(t)) return 'signing';
  if (/(timed out|timeout|runner.*(lost|offline)|network|connection reset|503|502|rate limit)/i.test(t) && !/error:/i.test(t)) return 'infra';
  if (/^e:\s|\berror:\s|Unresolved reference|Type mismatch|FAILURE: Build failed/i.test(t)) return 'code';
  return 'unknown';
}
