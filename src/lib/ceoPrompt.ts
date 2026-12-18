// CEO 計畫整理與 prompt 組裝（強化階段 5：自 ceoAgent 逐字抽出，邏輯未改）。
// 只放純函式：計畫正規化／文字化、系統 prompt 與起始 prompt 組裝；
// 執行狀態（RunCtx）只讀取下面 CeoPromptCtx 列出的欄位。

import { CEO_ACTION_PROTOCOL, CEO_SYSTEM_RULES, ceoToolPromptFor } from './ceoTools';
import type { ToolIntentGroup } from './toolRegistry';
import { cleanIncoming, sanitizeRepoName } from './ceoParse';
import type { CeoPlan, CeoPlanOption, CeoPlanStep, CeoTask, CeoTaskKind } from './ceoStore';
import { cautionPromptText } from './failureLearningCore';
import { ARTIFACT_FORMAT_PROMPT } from './artifactCardCore';
import { REPORT_SAVE_PROMPT } from './reportArtifactCore';

/** prompt 組裝需要的執行環境欄位（ceoAgent 的 RunCtx 結構相容） */
export interface CeoPromptCtx {
  task: CeoTask;
  kind: CeoTaskKind;
  mode: 'plan' | 'exec' | 'assistant';
  docsText: string;
  owner: string;
  repo: string;
  branch: string;
  treePaths: Set<string>;
  seeded: string[];
  capText: string;
  memoryText: string;
  modelMemoryText: string;
  /** 結構化長期記憶（memoryProfile，v0.50.52），已套字數預算 */
  profileMemoryText: string;
  /** 已學會的技能清單（skillStore，v0.50.54），已套字數預算 */
  skillsText: string;
  /** 進行中的長期目標（goalStore，v0.50.56），已套字數預算 */
  goalsText: string;
  chatDigest: string;
  /** 意圖分組載入的工具組（v0.50.61）；省略＝全部載入 */
  toolGroups?: ToolIntentGroup[];
}

export function strList(v: unknown, max = 12): string[] {
  if (Array.isArray(v)) {
    return v
      .map((x) => (typeof x === 'string' ? x : x && typeof x === 'object' ? String((x as Record<string, unknown>).text ?? (x as Record<string, unknown>).title ?? '') : ''))
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, max);
  }
  if (typeof v === 'string' && v.trim()) {
    return v
      .split(/\n+/)
      .map((s) => s.replace(/^[-*\d.\s]+/, '').trim())
      .filter(Boolean)
      .slice(0, max);
  }
  return [];
}

export function normalizePlan(raw: Record<string, unknown>, requirement: string): CeoPlan {
  const now = Date.now();
  const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
  const steps: CeoPlanStep[] = [];
  rawSteps.forEach((s, i) => {
    if (typeof s === 'string') {
      const t = s.trim();
      if (t) steps.push({ id: 's' + (i + 1), title: t.slice(0, 120), status: 'pending' });
    } else if (s && typeof s === 'object') {
      const r = s as Record<string, unknown>;
      const title = String(r.title ?? r.name ?? r.step ?? '').trim() || '步驟 ' + (i + 1);
      const detail = r.detail ? String(r.detail).slice(0, 500) : undefined;
      steps.push({ id: 's' + (steps.length + 1), title: title.slice(0, 120), detail, status: 'pending' });
    }
  });
  if (steps.length === 0) steps.push({ id: 's1', title: '照需求完成並驗證成果', status: 'pending' });

  const rawOptions = Array.isArray(raw.options) ? raw.options : [];
  const options: CeoPlanOption[] = [];
  for (const o of rawOptions) {
    if (!o || typeof o !== 'object') continue;
    const r = o as Record<string, unknown>;
    const name = String(r.name ?? r.title ?? '').trim();
    if (!name) continue;
    options.push({
      name: name.slice(0, 60),
      summary: String(r.summary ?? r.desc ?? r.description ?? '').trim().slice(0, 300),
      pros: r.pros ? String(r.pros).slice(0, 300) : undefined,
      cons: r.cons ? String(r.cons).slice(0, 300) : undefined,
      recommended: !!r.recommended,
    });
  }
  if (options.length > 0 && !options.some((o) => o.recommended)) options[0].recommended = true;

  const newRepo = sanitizeRepoName(raw.newRepo ?? raw.repo_name ?? raw.repoName ?? raw.repo);

  return {
    goal: String(raw.goal ?? '').trim().slice(0, 200) || cleanIncoming(requirement),
    summary: raw.summary ? String(raw.summary).trim().slice(0, 1200) : undefined,
    assumptions: strList(raw.assumptions),
    options: options.length ? options.slice(0, 4) : undefined,
    recommendation: raw.recommendation ? String(raw.recommendation).trim().slice(0, 500) : undefined,
    steps,
    files: strList(raw.files, 30),
    openQuestions: strList(raw.openQuestions, 8),
    verification: raw.verification ? String(raw.verification).trim().slice(0, 600) : undefined,
    newRepo: newRepo || undefined,
    createdAt: now,
    updatedAt: now,
  };
}

export function planToText(plan: CeoPlan): string {
  const lines: string[] = [];
  lines.push('目標：' + plan.goal);
  if (plan.newRepo) lines.push('新建 repo：' + plan.newRepo + '（私有，全新 App）');
  if (plan.summary) lines.push('做法：' + plan.summary);
  if (plan.assumptions?.length) lines.push('假設：\n' + plan.assumptions.map((a) => '- ' + a).join('\n'));
  if (plan.options?.length) {
    lines.push(
      '方案：\n' +
        plan.options
          .map(
            (o) =>
              `- ${o.name}${o.recommended ? '（建議）' : ''}：${o.summary}${o.pros ? '｜優點：' + o.pros : ''}${o.cons ? '｜缺點：' + o.cons : ''}`,
          )
          .join('\n'),
    );
  }
  if (plan.recommendation) lines.push('建議：' + plan.recommendation);
  lines.push('步驟：\n' + plan.steps.map((s, i) => `${i + 1}. ${s.title}${s.detail ? '（' + s.detail + '）' : ''}`).join('\n'));
  if (plan.files?.length) lines.push('預計檔案：' + plan.files.join('、'));
  if (plan.verification) lines.push('驗證：' + plan.verification);
  if (plan.openQuestions?.length) lines.push('待確認：' + plan.openQuestions.join('；'));
  return lines.join('\n');
}

export function planMessageText(plan: CeoPlan): string {
  return (
    `📋 計畫：${plan.goal}\n` +
    (plan.newRepo ? `🆕 將新建 GitHub repo：${plan.newRepo}（私有）\n` : '') +
    (plan.summary ? plan.summary + '\n' : '') +
    '\n' +
    plan.steps.map((s, i) => `${i + 1}. ${s.title}`).join('\n') +
    '\n\n按任務卡上的「開始做」我就開始執行；要調整直接打字告訴我。'
  );
}

export function taipeiNowLine(): string {
  let text = '';
  try {
    text = new Intl.DateTimeFormat('zh-TW', {
      timeZone: 'Asia/Taipei',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      weekday: 'long',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date());
  } catch {
    const d = new Date(Date.now() + 8 * 3600 * 1000);
    text =
      d.getUTCFullYear() +
      '年' +
      (d.getUTCMonth() + 1) +
      '月' +
      d.getUTCDate() +
      '日 ' +
      String(d.getUTCHours()).padStart(2, '0') +
      ':' +
      String(d.getUTCMinutes()).padStart(2, '0');
  }
  return '【現在時間】' + text + '（台北時間）。提到今天日期、時間或「今天／昨天」時一律以這個時間為準，不要自己猜日期。';
}

export function buildSystemPrompt(ctx: CeoPromptCtx): string {
  const lines: string[] = [];
  lines.push('請一律使用繁體中文（台灣用語）回覆與寫給使用者的說明。');
  lines.push(taipeiNowLine());
  lines.push('你和使用者在同一段對話裡：請延續前文已經談過的內容，不要重複問使用者已經講過的事，也不要說自己沒有上下文。');
  lines.push(CEO_SYSTEM_RULES);
  lines.push(ARTIFACT_FORMAT_PROMPT);
  lines.push(REPORT_SAVE_PROMPT);
  lines.push(CEO_ACTION_PROTOCOL);
  lines.push(ceoToolPromptFor(ctx.toolGroups));
  lines.push(ctx.capText);
  lines.push('【專案記憶】\n' + ctx.memoryText);
  if (ctx.modelMemoryText) lines.push(ctx.modelMemoryText);
  if (ctx.profileMemoryText) lines.push(ctx.profileMemoryText);
  if (ctx.skillsText) lines.push(ctx.skillsText);
  if (ctx.goalsText) lines.push(ctx.goalsText);
  // 失敗學習注意事項（v0.50.79）：夜間從診斷歸納，600 字預算、30 天到期
  const cautionText = cautionPromptText();
  if (cautionText) lines.push(cautionText);
  if (ctx.chatDigest) {
    lines.push('【更早的對話摘要】（比下面最近對話更早的往來，精簡版）\n' + ctx.chatDigest);
  }
  if (ctx.docsText) {
    lines.push('【使用者附上的文字資料】\n' + ctx.docsText.slice(0, 30000) + (ctx.docsText.length > 30000 ? '\n（文件內容超過 30000 字，已截斷）' : ''));
  }
  if (ctx.kind === 'app') {
    lines.push(
      '【Android 專案穩定基準】\n' +
        '新建或改寫 Android App 時優先沿用 repo 內既有版本，不要亂換版本。全新專案請用這組固定基準：' +
        'Gradle 8.7、AGP 8.2.2、Kotlin 1.9.22、Compose Compiler 1.5.10、Compose BOM 2024.05.00、' +
        'Material3 1.2.0、activity-compose 1.8.2、lifecycle-viewmodel-compose 2.7.0、Room 2.6.1 + kapt（Kotlin kapt 外掛）。\n' +
        '寫 Kotlin／Compose 程式的硬規則：\n' +
        '1. 同一個頂層宣告（fun、val、class、data class、object）整個專案只能出現一次，寫新檔案前先 list_files／read_file／search_code 查有沒有重複。\n' +
        '2. 每個檔案用到的型別與函式都要有正確 import：collectAsState 在 androidx.compose.runtime；Dialog 在 androidx.compose.ui.window；clip 在 androidx.compose.ui.draw；verticalScroll 在 androidx.compose.foundation。\n' +
        '3. Compose 型別要對齊 Material3 1.2.0：字體是 MaterialTheme.typography.headlineLarge；LinearProgressIndicator 的 progress 參數若用 lambda 要明確回傳 Float（例如 progress = { ratio.toFloat() }），除法先轉成 Double 再 toFloat()，不要讓編譯器猜測。\n' +
        '4. collectAsState(vm.flow, 初始值) 一定要帶第二個參數（List 用 emptyList()、String 用 "" 或預設值）。\n' +
        '5. 改完檔案一定要 self_check，逐檔確認 import、括號與重複宣告，再 commit。'
    );
  }
  if (ctx.mode === 'plan') {
    lines.push(
      '【現在是規劃階段】\n' +
        '只能使用唯讀與查資料工具（list_files、read_file、search_code、web_search、web_fetch、image_search、ask_model、spawn_parallel（只能派模型子任務平行查資料，腳本子任務規劃階段不行）、local_chat、rag_search、capability_status、model_status、remember、list_skills、use_skill）；' +
        '禁止 write_file、edit_file、append_file、delete_file、commit，也不能生圖或跑重型模型。\n' +
        '先看清楚現況（需要時讀檔案），再一次呼叫 propose_plan 提出完整、可執行的計畫（goal、summary、steps、files、verification，有取捨時給 options 與 recommendation）。' +
        '提出計畫後不用再呼叫工具，可以留一段簡短說明。若真的缺關鍵資訊才用 ask_user 問。',
    );
  } else if (ctx.mode === 'exec') {
    lines.push(
      '【計畫已核准，開始執行】\n' +
        '照已核准的計畫做，用 plan_step 更新每個步驟的進度（doing → done）。' +
        '修改既有檔案優先使用 edit_file，新檔案用 write_file，大檔案先 write_file 再 append_file。' +
        '每次改完檔案後，先呼叫 self_check 逐項自我檢查，再用 commit 推上 GitHub（沒先 self_check 會被系統擋下）；' +
        '系統會等 GitHub Actions 編譯，失敗會把 log 拿回來給你修。需要確認的事可以直接問或先照計畫合理推定並在 finish 說明。',
    );
  } else {
    lines.push(
      '【助理模式】\n' +
        '這是直接用 App 裡所有能力的任務（沒有要改 GitHub repo，除非使用者明確要求寫程式）。' +
        '挑最合適的模型與工具完成，複雜流程把工具排成順序並用 from_artifact 串接產物；' +
        '完成後用 finish 給總結，或直接回文字。\n' +
        '重要：App 沒有「模式切換」或「App 開發模式」設定，不要叫使用者去切換模式或到設定分頁選 repo。' +
        '如果使用者的需求其實是要做一個 App 或改 App（例如記帳本、小工具、遊戲、網站、APK），' +
        '不要說自己沒有權限、也不要拒絕：直接呼叫 propose_plan，新 App 帶 newRepo（小寫英文名稱），改既有 App 帶 repo；' +
        '需要 GitHub repo 資訊時可以用 github_status、github_list_repos、github_create_repo、github_set_repo。',
    );
  }
  if (ctx.kind === 'app' && ctx.task.newApp) {
    const named = ctx.task.newRepoName ? `已定名稱：${ctx.owner}/${ctx.task.newRepoName}（按開始做時才會真的建立）\n` : '新 repo 名稱還沒定（規劃時 propose_plan 要帶 newRepo）。\n';
    lines.push(
      `【這是全新的 App（新 App）】\n` +
        `使用者要在 GitHub 帳號 ${ctx.owner} 底下從零做一個新 App，不是修改任何既有的 App。\n` +
        named +
        'propose_plan 一定要帶 "newRepo"：新 repo 的英文小寫短名稱，只用小寫英文字母、數字與連字號（例如 ledger-app，不要中文、不要 owner/），最多 40 字；名稱不能跟使用者現有的 repo 重複。\n' +
        '這個 repo 是全新的，系統會放進標準 Android 專案模板與 GitHub Actions workflow；不要假設裡面有使用者其他 App（例如 AI智能公司）的程式、檔案或慣例，也不要說要把它改成新 App。' +
        '原始碼通常放在 app/src/main/java/...、版面在 app/src/main/res/layout/、網頁檔可放 app/src/main/assets/。',
    );
  } else if (ctx.kind === 'app') {
    lines.push(
      `目前目標 GitHub repo：${ctx.owner}/${ctx.repo}（這是修改既有的 repo）\n分支：${ctx.branch}\n` +
        '這個 repo 已經（或等一下會）有標準 Android Gradle 專案結構與 GitHub Actions workflow；' +
        '原始碼通常放在 app/src/main/java/...、版面在 app/src/main/res/layout/、網頁檔可放 app/src/main/assets/。',
    );
  } else if (ctx.repo) {
    lines.push('使用者平常的 GitHub repo：' + ctx.repo + '（助理模式不會動它，除非使用者要求改 App）');
  }
  return lines.join('\n\n');
}

export function fileListText(ctx: CeoPromptCtx): string {
  const paths = Array.from(ctx.treePaths).sort();
  const list = paths.slice(0, 260).join('\n');
  const more = paths.length > 260 ? `\n…還有 ${paths.length - 260} 個檔案` : '';
  const seeded =
    ctx.seeded.length > 0
      ? `\n【系統已先幫你把標準專案模板放進暫存變更】\n${ctx.seeded.join(', ')}\n（可以直接改其中檔案；核准後 commit 時會一起推上去）`
      : '';
  return (list || '（空 repo）') + more + seeded;
}

export function initialPlanPrompt(ctx: CeoPromptCtx, requirement: string, imagesCount: number, revisionFeedback?: string): string {
  let out = `【使用者需求】\n${requirement}\n`;
  if (imagesCount > 0) out += `\n（使用者附了 ${imagesCount} 張圖片，你可以在這一輪看到）\n`;
  if (ctx.kind === 'app') {
    out += `\n【目前 repo 檔案清單（${ctx.owner}/${ctx.repo}，分支 ${ctx.branch}）】\n${fileListText(ctx)}\n`;
  }
  if (revisionFeedback) {
    const cur = ctx.task.plan ? planToText(ctx.task.plan) : '（還沒有計畫）';
    out += `\n【上一版計畫】\n${cur}\n\n【使用者的修改意見】\n${revisionFeedback}\n\n`;
    out += '請照修改意見調整，重新用 propose_plan 提出修正後的完整計畫（要保留上一版沒問題的部分）。';
  } else {
    out +=
      '\n請先了解現況，再用 propose_plan 提出完整計畫，等使用者按「開始做」。如果需要先問清楚才規劃得出來，就用 ask_user 問一個關鍵問題。';
  }
  return out;
}

export function initialExecPrompt(ctx: CeoPromptCtx, requirement: string, imagesCount: number, plan: CeoPlan): string {
  let out = `【使用者需求】\n${requirement}\n`;
  if (imagesCount > 0) out += `\n（使用者附了 ${imagesCount} 張圖片，你可以在這一輪看到）\n`;
  out += `\n【已核准的計畫】\n${planToText(plan)}\n`;
  if (ctx.kind === 'app') {
    out += `\n【目前 repo 檔案清單（${ctx.owner}/${ctx.repo}，分支 ${ctx.branch}）】\n${fileListText(ctx)}\n`;
    out +=
      '\n請照計畫開始執行：用 plan_step 更新步驟進度，改完檔案用 commit 推上 GitHub，系統會等編譯結果。';
  } else {
    out += '\n請照計畫開始執行，完成後用 finish 給總結。';
  }
  return out;
}

export function assistantStartPrompt(requirement: string, imagesCount: number): string {
  return (
    `【使用者需求】\n${requirement}\n` +
    (imagesCount > 0 ? `\n（使用者附了 ${imagesCount} 張圖片，你可以在這一輪看到）\n` : '') +
    '\n請直接使用最合適的工具完成；需要多步就把工具依序排出並用 from_artifact 串接產物；最後用 finish 回總結或直接回文字。'
  );
}
