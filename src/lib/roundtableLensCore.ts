// 圓桌透鏡規格（v0.50.76）：單一來源。
// 原生圓桌（RoundtableEngine）與 CEO 規劃圓桌都吃這份規格：
// 前端把角色定義（名稱／透鏡／專屬交付物／質疑分工／綁定模型）傳給原生，
// 原生只負責執行流程，不再自己維護一份觀點清單，避免兩邊漂移。

export type RoundtablePreset = 'auto' | 'decision' | 'investment' | 'productTech' | 'research';
export type TopicType =
  | 'investment' | 'legal' | 'marketing' | 'product' | 'tech'
  | 'health' | 'career' | 'finance' | 'general';

export interface LensSpec {
  id: string;
  name: string;
  lens: string;
  /** 專屬交付物標題（共同核心之外，每席獨佔） */
  items: string[];
  deliverable: string;
  /** 交叉質疑輪的分工 */
  challenge: string;
  devil?: boolean;
}

export const LENSES: Record<string, LensSpec> = {
  evidence: {
    id: 'evidence', name: '依據',
    lens: '只講事實、數據、來源與前提條件。每一個判斷都要指出它來自哪一條資料；沒有根據的地方直接說沒有根據。',
    items: ['主張與來源對照', '資料缺口'],
    deliverable: '「主張與來源對照」逐條寫主張→來源編號（如 [網1]），沒有來源的主張標「無來源」；「資料缺口」列還缺什麼才能定案。不要寫風險清單或行動步驟，那是別席的地盤。',
    challenge: '專查引用：別人引用的編號真的存在嗎、數字跟資料卡對得上嗎、主張有沒有超出證據能支撐的範圍。',
  },
  risk: {
    id: 'risk', name: '風險',
    lens: '指出最可能出錯的地方、代價與不可逆的後果，並說清楚什麼情況下會變糟。優先找被忽略的下行風險。',
    items: ['失敗情境', '觸發條件與代價'],
    deliverable: '「失敗情境」寫最可能怎麼失敗；「觸發條件與代價」寫什麼情況會觸發、代價多大、能不能挽回。不要重述事實整理或給行動清單。',
    challenge: '專查下行：別人的結論在什麼情況下會翻車、代價被低估了多少、哪一步不可逆。',
  },
  action: {
    id: 'action', name: '落地',
    lens: '給出可以真的執行的下一步，要具體到明天就能做；同時說清楚什麼情況下不該做。',
    items: ['下一步', '停損與不做條件'],
    deliverable: '「下一步」寫明天就能做的具體動作（誰、做什麼、做到什麼程度）；「停損與不做條件」寫什麼訊號出現就停、什麼情況下根本不該做。不要重述事實或風險分析。',
    challenge: '專查可執行性：別人的建議真的做得到嗎、成本與時間估計合理嗎、第一步是什麼。',
  },
  devil: {
    id: 'devil', name: '反方', devil: true,
    lens: '你的任務是推翻前提：假設主流結論是錯的，提出最有力的替代解釋，指出大家的共識可能錯在哪。不要為了反對而反對，要給得出理由。',
    items: ['前提質疑', '替代解釋'],
    deliverable: '「前提質疑」指出題目或共識裡最可疑的假設；「替代解釋」給出另一個同樣能解釋現有資料的說法，以及怎麼分辨哪個對。',
    challenge: '專打前提：別人的論點建立在什麼未驗證的假設上，拿掉那個假設結論還成立嗎。',
  },
  checker: {
    id: 'checker', name: '證據檢查',
    lens: '只檢查證據品質：來源可信度、樣本與時效、數字口徑是否一致、有沒有以偏概全。',
    items: ['證據品質', '口徑與時效問題'],
    deliverable: '「證據品質」逐條評資料卡裡的證據強弱；「口徑與時效問題」指出數字定義不一致或資料過期的地方。',
    challenge: '專查證據品質：別人的結論靠的證據夠強嗎，有沒有拿舊資料或弱來源下重結論。',
  },
  user: {
    id: 'user', name: '使用者需求',
    lens: '從使用者需求看：誰會用、什麼情境下用、現在的替代方案是什麼、哪裡最痛。優先講使用者體驗與取捨，不要講功能清單。',
    items: ['使用者與情境', '痛點與取捨'],
    deliverable: '「使用者與情境」寫誰在什麼時候用；「痛點與取捨」寫最痛的一點與該犧牲什麼。',
    challenge: '專查使用者：別人的方案真的解決痛點嗎，還是做給自己看的。',
  },
  feasibility: {
    id: 'feasibility', name: '可行性與成本',
    lens: '從可行性與成本看：技術上做不做得成、代價多少、維護成本、失敗的話怎麼退。能給出替代方案就給。',
    items: ['可行性', '成本與退路'],
    deliverable: '「可行性」寫做不做得成與關鍵難點；「成本與退路」寫代價、維護負擔與失敗時怎麼退。',
    challenge: '專查可行性：別人的做法成本被低估了嗎，有沒有更便宜的替代路徑。',
  },
};

const SPECIALISTS: Partial<Record<TopicType, LensSpec>> = {
  investment: {
    id: 'specialist-investment', name: '籌碼與估值',
    lens: '從籌碼與估值看：法人動向、融資增減、均線位置、本益比與殖利率。說明現在的價格是貴還是便宜，以及憑什麼這樣判斷；資料不足就直接說缺什麼。',
    items: ['籌碼面', '估值判斷'],
    deliverable: '「籌碼面」寫法人／融資／均線訊號；「估值判斷」寫貴或便宜與依據，缺資料就明說缺什麼。',
    challenge: '專查籌碼與估值：別人的進出場理由跟籌碼訊號一致嗎，估值假設合理嗎。',
  },
  legal: {
    id: 'specialist-legal', name: '法條適用',
    lens: '從法條適用看：可能涉及哪一條法律、構成要件是什麼、舉證責任在誰身上、時效多久。每一條都要寫出條號與依據；沒把握就標「需要法扶或律師確認」。',
    items: ['可能法條', '舉證與時效'],
    deliverable: '「可能法條」寫條號與構成要件；「舉證與時效」寫誰舉證、期限多久。',
    challenge: '專查法條：別人的法律判斷條號對嗎，構成要件真的成立嗎。',
  },
  marketing: {
    id: 'specialist-marketing', name: '受眾與訊息',
    lens: '從受眾與訊息看：這是要給誰看的、他們的痛點是什麼、訊息該用什麼切入點、走哪個渠道。要具體到一句可以直接用的文案或做法。',
    items: ['受眾與痛點', '訊息與渠道'],
    deliverable: '「受眾與痛點」寫給誰、痛什麼；「訊息與渠道」給一句可直接用的文案或做法與渠道。',
    challenge: '專查受眾：別人的訊息真的打中受眾嗎，渠道選對了嗎。',
  },
  product: { ...LENSES.user, id: 'specialist-product' },
  tech: { ...LENSES.feasibility, id: 'specialist-tech' },
  health: {
    id: 'specialist-health', name: '健康證據',
    lens: '從健康證據看：主張有沒有研究支持、效果大小、副作用與禁忌、什麼情況該就醫而不是自己處理。不做診斷，不開藥。',
    items: ['證據強度', '風險與就醫時機'],
    deliverable: '「證據強度」寫研究支持程度與效果大小；「風險與就醫時機」寫副作用、禁忌與該看醫生的訊號。',
    challenge: '專查健康主張：別人的說法有研究支持嗎，有沒有忽略禁忌。',
  },
  career: {
    id: 'specialist-career', name: '職涯市場',
    lens: '從職涯市場看：市場需求、技能可轉移性、機會成本、時間窗。講清楚這一步對三到五年後的選項是加分還是扣分。',
    items: ['市場與機會成本', '長期選項影響'],
    deliverable: '「市場與機會成本」寫需求與放棄了什麼；「長期選項影響」寫對未來選項的影響。',
    challenge: '專查職涯假設：別人的判斷有市場證據嗎，機會成本算進去了嗎。',
  },
  finance: {
    id: 'specialist-finance', name: '財務規劃',
    lens: '從財務規劃看：現金流、緊急預備金、負債成本、保險缺口、稅務。先講安全邊際，再講報酬。',
    items: ['現金流與安全邊際', '負債與保障缺口'],
    deliverable: '「現金流與安全邊際」寫收支與預備金是否足夠；「負債與保障缺口」寫負債成本與保險缺口。',
    challenge: '專查財務假設：別人的計畫安全邊際夠嗎，壞情況撐得住嗎。',
  },
};

export function specialistLens(type: TopicType): LensSpec | null {
  return SPECIALISTS[type] ?? null;
}

/** 預設組席位（完整版四席）。auto 依題型：有專家席用專家，否則反方補滿四席。 */
const KNOWN_TYPES: TopicType[] = ['investment', 'legal', 'marketing', 'product', 'tech', 'health', 'career', 'finance', 'general'];

export function presetLenses(preset: Exclude<RoundtablePreset, 'auto'>, type: TopicType): LensSpec[] {
  if (!KNOWN_TYPES.includes(type)) type = 'general';
  switch (preset) {
    case 'investment':
      return [SPECIALISTS.investment!, LENSES.risk, LENSES.action, LENSES.devil];
    case 'productTech':
      return [LENSES.user, LENSES.feasibility, LENSES.risk, LENSES.action];
    case 'research':
      return [LENSES.evidence, LENSES.devil, LENSES.checker, LENSES.action];
    case 'decision':
    default: {
      const sp = specialistLens(type);
      return [LENSES.evidence, LENSES.risk, LENSES.action, sp ?? LENSES.devil];
    }
  }
}

/** 快速版兩席＋主席：依據＋（研究題反方／其他風險），主席負責落地結論。 */
export function quickLenses(preset: Exclude<RoundtablePreset, 'auto'>): LensSpec[] {
  if (!['decision', 'investment', 'productTech', 'research'].includes(preset)) preset = 'decision';
  return preset === 'research'
    ? [LENSES.evidence, LENSES.devil]
    : [LENSES.evidence, LENSES.risk];
}

// ---------------------------------------------------------------------------
// 題型分類：多標籤計分（關鍵字命中數），不再單一子字串先到先贏。
// 「幫我做一個投資 App」product 與 investment 都命中，取分數高者，
// 並列時依優先序。輕量模型分類是加分項，關鍵字多標籤是保底。
// ---------------------------------------------------------------------------

const TOPIC_KEYWORDS: Array<{ type: TopicType; words: string[] }> = [
  { type: 'investment', words: ['股票', '股價', '買進', '賣出', '台積', '大盤', 'ETF', '持股', '財報', '營收', '法人', '技術面', '進場', '停損', '殖利率', '本益比', '台股', '美股', '投資'] },
  { type: 'legal', words: ['法律', '法條', '提告', '合約', '勞基', '判決', '賠償', '侵權', '繼承', '罰款', '訴訟'] },
  { type: 'health', words: ['健康', '症狀', '藥', '醫生', '醫院', '減肥', '飲食', '運動', '睡眠', '疫苗', '血壓', '血糖', '疼痛'] },
  { type: 'career', words: ['職涯', '轉職', '工作', '面試', '履歷', '升遷', '離職', '薪水', '求職', '職缺'] },
  { type: 'finance', words: ['財務規劃', '預算', '存錢', '貸款', '房貸', '保險', '退休', '緊急預備金', '負債', '記帳'] },
  { type: 'marketing', words: ['行銷', '受眾', '文案', '廣告', '品牌', '貼文', '轉換率', '曝光', '社群經營'] },
  { type: 'product', words: ['產品', '功能', '使用者', '需求', '介面', 'App', '網站', '服務流程', '體驗'] },
  { type: 'tech', words: ['技術', '架構', '程式', '效能', '系統', 'API', '伺服器', '資料庫', '部署'] },
];

export interface TopicClassification {
  type: TopicType;
  labels: Array<{ type: TopicType; score: number }>;
  preset: Exclude<RoundtablePreset, 'auto'>;
}

export function classifyTopic(topic: string): TopicClassification {
  const q = topic || '';
  const labels = TOPIC_KEYWORDS
    .map(({ type, words }) => ({ type, score: words.filter((w) => q.includes(w)).length }))
    .filter((l) => l.score > 0)
    .sort((a, b) => b.score - a.score);
  const type = labels[0]?.type ?? 'general';
  let preset: TopicClassification['preset'] = 'decision';
  if (type === 'investment') preset = 'investment';
  else if (type === 'product' || type === 'tech') preset = 'productTech';
  else if (/研究|查證|證據|真的嗎|有沒有根據|文獻/.test(q)) preset = 'research';
  return { type, labels, preset };
}

// ---------------------------------------------------------------------------
// 模型綁角色：開場分配、全場固定（失敗才換人並記錄）。
// 主席＝綜合能力最強（不是最快）、盡量不是與會者；依據席＝格式成功率最高；
// 風險席＝與依據不同供應商；落地席可用較快模型，地端 Gemma 只准落地／快速版。
// ---------------------------------------------------------------------------

export interface RoundtableModelHint {
  id: string;
  provider?: string;
  capability?: number;
  successRate?: number | null;
  avgLatencyMs?: number | null;
  local?: boolean;
  /** 備援庫/隔離挑戰者：排序一律最後，只在沒別的可用時才上場 */
  reserve?: boolean;
  quarantine?: boolean;
  /** 大腦分層（v0.50.95）：主席只從大腦挑；沒給視為未知（舊呼叫端行為不變）。
   * 全部都不是大腦時退回最強者當主席（圓桌不能沒主席，呼叫端應誠實記錄）。 */
  brain?: boolean;
}

export interface RoleAssignment {
  lens: LensSpec;
  modelId: string;
}

export function assignRoles(
  lenses: LensSpec[],
  models: RoundtableModelHint[],
): { roles: RoleAssignment[]; chairModelId: string } {
  const cloud = models.filter((m) => !m.local);
  const pool = cloud.length ? cloud : models;
  // reserve/quarantine 一律排最後（同級內才比能力），主席也不從它們裡挑（除非只剩它們）
  const tier = (m: RoundtableModelHint) => (m.quarantine ? 2 : m.reserve ? 1 : 0);
  const byCapAll = [...pool].sort((a, b) => tier(a) - tier(b) || (b.capability ?? 55) - (a.capability ?? 55));
  // 大腦分層：主席只從大腦挑（工人可以當與會者子任務）；有大腦時最強大腦保留當主席，
  // 沒有大腦才退回最強者（呼叫端記錄誠實說明）
  const brainsByCap = byCapAll.filter((m) => m.brain === true);
  const chairPool = brainsByCap.length ? brainsByCap : byCapAll;
  // 主席先保留：模型夠多時最強者不下場當與會者，避免自我偏好
  const reservedChair = pool.length > lenses.length ? chairPool[0] : undefined;
  const byCap = reservedChair ? byCapAll.filter((m) => m.id !== reservedChair.id) : byCapAll;
  const used = new Set<string>();
  const usedProviders = new Set<string>();
  const pick = (cands: RoundtableModelHint[]): RoundtableModelHint => {
    // 優先：沒用過的模型＋沒用過的供應商；其次沒用過的模型；最後才重用
    const freshDiff = cands.find((m) => !used.has(m.id) && (!m.provider || !usedProviders.has(m.provider)));
    const fresh = cands.find((m) => !used.has(m.id));
    const chosen = freshDiff ?? fresh ?? cands[0] ?? models[0];
    if (chosen) {
      used.add(chosen.id);
      if (chosen.provider) usedProviders.add(chosen.provider);
    }
    return chosen;
  };
  const roles: RoleAssignment[] = [];
  let evidenceProvider = '';
  for (const lens of lenses) {
    let chosen: RoundtableModelHint;
    if (lens.id === 'evidence' || lens.id === 'checker') {
      const byFormat = [...byCap].sort((a, b) => {
        if (tier(a) !== tier(b)) return tier(a) - tier(b);
        const sa = a.successRate ?? 0.5;
        const sb = b.successRate ?? 0.5;
        return sb - sa || (b.capability ?? 55) - (a.capability ?? 55);
      });
      chosen = pick(byFormat);
      if (lens.id === 'evidence') evidenceProvider = chosen?.provider ?? '';
    } else if (lens.id === 'risk' || lens.devil) {
      const diff = byCap.filter((m) => !evidenceProvider || m.provider !== evidenceProvider);
      chosen = pick(diff.length ? diff : byCap);
    } else if (lens.id === 'action') {
      const local = models.find((m) => m.local);
      if (local) {
        chosen = local;
        used.add(local.id);
        if (local.provider) usedProviders.add(local.provider);
      } else {
        const bySpeed = [...byCap].sort(
          (a, b) => tier(a) - tier(b) || (a.avgLatencyMs ?? 99999) - (b.avgLatencyMs ?? 99999),
        );
        chosen = pick(bySpeed);
      }
    } else {
      chosen = pick(byCap);
    }
    roles.push({ lens, modelId: chosen?.id ?? '' });
  }
  const chair = reservedChair ?? chairPool[0] ?? models[0];
  return { roles, chairModelId: chair?.id ?? '' };
}

/** 驗證角色規格（前端/CEO 傳入原生前）：去重、補齊、限 2~6 席；不合格回 null 讓呼叫端用預設組 */
export function validateLenses(input: unknown): LensSpec[] | null {
  if (!Array.isArray(input) || input.length < 2 || input.length > 6) return null;
  const seen = new Set<string>();
  const out: LensSpec[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') return null;
    const r = raw as Record<string, unknown>;
    const id = String(r.id ?? '').trim();
    const name = String(r.name ?? '').trim();
    if (!id || !name || seen.has(id)) return null;
    seen.add(id);
    const items = Array.isArray(r.items)
      ? r.items.map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 4)
      : [];
    out.push({
      id, name,
      lens: String(r.lens ?? '').slice(0, 600),
      items,
      deliverable: String(r.deliverable ?? '').slice(0, 600),
      challenge: String(r.challenge ?? '').slice(0, 600),
      devil: !!r.devil,
    });
  }
  return out;
}

/** 傳給原生的角色定義（JSON 友善） */
export function rolePayload(roles: RoleAssignment[]) {
  return roles.map(({ lens, modelId }) => ({
    id: lens.id,
    name: lens.name,
    lens: lens.lens,
    items: lens.items,
    deliverable: lens.deliverable,
    challenge: lens.challenge,
    devil: !!lens.devil,
    modelId,
  }));
}

// ---------------------------------------------------------------------------
// CEO 規劃圓桌批評角度（與原生圓桌共用同一份規格概念：分工不重疊）
// ---------------------------------------------------------------------------

export const PLANNING_ANGLES = [
  {
    id: 'needs', name: '需求盲點',
    prompt: '你只看需求盲點：沒講清楚但會影響做法的、使用者沒說出口的假設、範圍邊界（做什麼／不做什麼）。不要講技術實作與驗證方法，那是別人的角度。',
  },
  {
    id: 'tech-risk', name: '技術風險',
    prompt: '你只看技術風險：邊界情況（空資料／離線／權限／舊版本相容）、效能與失敗模式、改動會波及的既有功能。不要講需求詮釋與驗證方法，那是別人的角度。',
  },
  {
    id: 'verification', name: '驗證方式',
    prompt: '你只看驗證方式：完成後怎麼證明真的好了、哪些情況要實測、什麼結果算失敗要退回。不要講需求盲點與技術風險，那是別人的角度。',
  },
] as const;

export function planningCritiquePrompt(angleIndex: number): string {
  const angle = PLANNING_ANGLES[angleIndex % PLANNING_ANGLES.length];
  return (
    '你是規劃前的批評者，負責「' + angle.name + '」角度，不要寫計畫本身。' +
    angle.prompt +
    '每點一行、最多 5 點、每點 60 字內，用「- 」開頭。只講真的相關的，不要泛泛而談，不要重述需求。'
  );
}
