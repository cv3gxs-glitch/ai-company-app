// 真實情境模型測試（v0.50.109）：小請求「回一個字」測得過，不代表 CEO
// 任務能用——CEO 提示好幾千字、帶工具清單與規則、要求照工具格式回覆、
// 串流輸出。Gemini 就發生過基本測試顯示好、CEO 任務卻失敗換模。
// 第二段 CEO 模擬：長提示＋工具格式＋串流，過了才有大腦/主力資格。
// 純函式：組提示、解析回覆、錯誤分類（錯誤碼＋中文原因）。

export type SimStage = 'basic' | 'sim';

export interface ClassifiedFailure {
  /** HTTP 狀態碼或 0（無狀態碼） */
  code: number;
  /** 中文原因，給使用者與執行紀錄看 */
  reasonZh: string;
  /** 對應 verify 狀態 */
  status: 'paid' | 'incompatible' | 'auth' | 'timeout' | 'error';
}

/** 錯誤分類：錯誤碼＋中文原因。基本測試、CEO 模擬、CEO 換模紀錄共用同一口徑。 */
export function classifyModelFailure(message: string, status?: number): ClassifiedFailure {
  const msg = String(message || '');
  const code = status ?? Number(/\b(400|401|402|403|404|408|413|422|429|5\d\d)\b/.exec(msg)?.[1] ?? 0);
  if (code === 402 || /payment required|insufficient (balance|credit|quota)|billing|prepay|付費|儲值|餘額不足/i.test(msg)) {
    return { code: code || 402, reasonZh: '付費牆/餘額問題（402），不試用', status: 'paid' };
  }
  if (code === 429 || /rate.?limit|quota|too many requests|限流|額度/i.test(msg)) {
    return { code: 429, reasonZh: '429 額度用完或限流（每分鐘/每日上限），冷卻後再試', status: 'error' };
  }
  if (code === 404 || /model not found|no such model|unknown model|invalid model|模型不存在|已下架/i.test(msg)) {
    return { code: 404, reasonZh: '404 模型不存在或已下架', status: 'incompatible' };
  }
  if (code === 401 || code === 403 || /invalid api key|unauthorized|authentication|金鑰.*(錯誤|無效)/i.test(msg)) {
    return { code: code || 401, reasonZh: '金鑰錯誤或無權限（401/403）', status: 'auth' };
  }
  if (/system ?one|systemone|請使用\s*\/v1\/|use\s+\/v1\/|not supported|unsupported (model|endpoint)/i.test(msg) || code === 422) {
    return { code, reasonZh: '端點不相容（要求別的路徑）', status: 'incompatible' };
  }
  if (code === 413 || /context length|too large|prompt is too long|請求.{0,4}過長|超過.{0,6}上限/i.test(msg)) {
    return { code: code || 413, reasonZh: '請求太長，超過這顆模型的單次上限（長提示塞不進去）', status: 'error' };
  }
  if (code === 400) {
    return { code, reasonZh: '400 請求被拒（金鑰或格式問題，長提示/工具格式可能不被接受）', status: 'incompatible' };
  }
  if (code === 408 || /逾時|timeout|timed out|沒有進展|aborted/i.test(msg)) {
    return { code: code || 408, reasonZh: '逾時（太久沒有回覆）', status: 'timeout' };
  }
  if (/reasoning_empty|finish_reason=length|推理模型|沒有回傳內容|回空/i.test(msg)) {
    return { code, reasonZh: '回空內容（思考把輸出額度用完，沒產生正式回答）', status: 'error' };
  }
  return { code, reasonZh: '暫時性錯誤（伺服器/網路），之後重驗', status: 'error' };
}

/**
 * CEO 模擬的暫時性失敗（v0.50.111）：429 限流／逾時／413 請求太長
 * 不是模型能力不行，是這次沒測成——記 untested 之後重測，不記 fail
 * （舊規則把 429 記 sim fail，好模型被誤降工人/備援一整天）。
 * 格式不對、呼叫不存在工具等 judge 失敗才是真的 fail。
 */
export function isTransientSimFailure(f: ClassifiedFailure): boolean {
  return f.code === 429 || f.code === 413 || f.status === 'timeout';
}

/** 舊紀錄遷移判定：sim fail 但 detail 是 429/逾時/413 類，視同 untested */
export function isTransientSimDetail(detail?: string): boolean {
  return /429|413|逾時|timeout|timed out|請求太長|額度用完|限流|rate.?limit/i.test(detail || '');
}

const SIM_TOOLS = [
  'web_search：搜尋網路，args {query}',
  'browse_web：開網頁讀內容，args {action, url}',
  'stock_data：台股數據卡，args {symbol}',
  'ask_web_ai：問網頁版 ChatGPT/Gemini，args {prompt, reason}',
  'read_file：讀專案檔案，args {path}',
  'write_file：寫專案檔案，args {path, content}',
  'run_cloud_script：雲端跑腳本，args {language, code}',
  'spawn_parallel：平行子任務，args {tasks}',
  'roundtable：多模型圓桌，args {topic}',
  'generate_image：生圖，args {prompt}',
  'list_events：查行事曆，args {days}',
  'create_event：建行事曆事件，args {title, start}',
  'read_notifications：讀通知，args {limit}',
  'search_gmail：搜郵件，args {query}',
  'send_gmail：寄郵件，args {to, subject, body}',
  'remember：記長期記憶，args {text, category}',
  'create_goal：建目標，args {title}',
  'schedule_task：排程任務，args {title, when}',
  'model_status：查模型狀態，args {}',
  'finish：交付最終回答，args {text}',
];

const SIM_RULES = [
  '你是 CEO，負責規劃並用工具完成使用者的任務，不要只聊天。',
  '需要外部資訊時先搜尋，不要憑記憶編造數字、日期、營業時間或價格。',
  '工具回傳的數據卡是硬證據，卡上的數字可以直接引用，不需要再找網址證明。',
  '不同指標的數字不同不是矛盾；只有同一指標出現兩個不同值才要指出。',
  '不在數據卡或來源上的數字，交付時要標示未經證實，不要假裝查證過。',
  '一次可以呼叫多個互不相依的唯讀工具；有相依關係的要分輪。',
  '工具失敗時先看錯誤原因，換方法或換工具，不要原封不動重試三次以上。',
  '長報告要附資料來源；沒有來源就明說，不要編造連結。',
  '不要問使用者要把報告存哪裡，系統會自動存檔。',
  '涉及付款、登入、驗證碼的步驟交給使用者本人，不要自己填密碼或付款資料。',
  '編譯在雲端進行，地端引擎不能編譯程式，不要宣稱在本機編譯。',
  '模型清單只用已驗證免費可用的；付費模型不試用。',
  '回答用繁體中文，條理分明，表格欄位不要擠在一起。',
  '任務完成才用 finish 交付；還沒完成就繼續呼叫工具。',
  '不確定的事說不確定，不要用肯定的語氣掩蓋沒查證的內容。',
];

/**
 * CEO 模擬提示：長系統提示（工具清單＋規則＋背景，數千字）＋一個需要
 * 呼叫工具的任務，要求照 CEO 真實格式回覆 <ceo>JSON 陣列</ceo>。
 */
export function buildCeoSimPrompt(): { systemPrompt: string; userPrompt: string } {
  const background = Array.from({ length: 20 }, (_, i) =>
    `背景資料 ${i + 1}：使用者在台灣，常用繁體中文；任務紀錄、長期記憶、目標與排程都存在本機。` +
    'CEO 每輪會收到任務狀態、已完成動作、目前卡點與計畫進度，必須接著進度做，不要從頭重來。' +
    '免費模型的額度有限，提示要精簡但完整；工具結果太長時先摘要再引用重點。',
  ).join('\n');
  const systemPrompt = [
    '你是「AI智能公司」的 CEO。',
    '可用工具：\n' + SIM_TOOLS.map((t) => '- ' + t).join('\n'),
    '規則：\n' + SIM_RULES.map((r, i) => `${i + 1}. ${r}`).join('\n'),
    background,
    '回覆格式（必須遵守）：只輸出 <ceo>[{"tool":"工具名","args":{...}}]</ceo>，' +
      '不要輸出其他文字、不要用 markdown code fence 包住。',
  ].join('\n\n');
  const userPrompt =
    '任務：查新竹湖口鄉的景點，整理成表格（景點、交通方式、官方連結）。' +
    '你還沒有任何搜尋結果。請照格式呼叫適當的工具開始查，不要直接編造景點資訊。';
  return { systemPrompt, userPrompt };
}

export interface SimVerdict {
  ok: boolean;
  detail: string;
}

/** 解析 CEO 模擬回覆：必須是 <ceo>JSON 陣列</ceo> 且工具名合理。 */
export function judgeCeoSimReply(text: string): SimVerdict {
  const raw = String(text || '').trim();
  if (!raw) return { ok: false, detail: '回空內容（思考把輸出額度用完，沒產生正式回答）' };
  const m = /<ceo>([\s\S]*?)<\/ceo>/.exec(raw);
  if (!m) {
    return { ok: false, detail: '沒照工具格式回覆（找不到 <ceo> 指令），CEO 任務會解析失敗' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(m[1].trim());
  } catch {
    return { ok: false, detail: '工具指令不是合法 JSON，CEO 任務會解析失敗' };
  }
  const actions = Array.isArray(parsed) ? parsed : [parsed];
  const first = actions[0] as { tool?: unknown; args?: unknown } | undefined;
  if (!first || typeof first.tool !== 'string' || !first.tool) {
    return { ok: false, detail: '工具指令缺少 tool 欄位，CEO 任務會解析失敗' };
  }
  const known = SIM_TOOLS.some((t) => t.startsWith(first.tool as string));
  if (!known) return { ok: false, detail: `呼叫了不存在的工具「${String(first.tool)}」` };
  return { ok: true, detail: `照格式呼叫 ${first.tool}` };
}
