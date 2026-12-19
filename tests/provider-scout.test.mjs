// 免費 API 供應商偵察員（v0.50.67）runtime tests：候選去重/評分、
// 萃取解析、註冊狀態機、key/驗證信萃取、密碼產生。
// 跑法：node --experimental-transform-types tests/provider-scout.test.mjs
import assert from 'node:assert/strict';
import {
  canTransition,
  canonicalProviderName,
  detectCsrfError,
  detectOnboardingPage,
  deriveUsername,
  isBuiltinProvider,
  providerIdentityKeys,
  sanitizeRegistry,
  validateLlmCandidate,
  extractApiKey,
  extractVerification,
  generatePassword,
  guessEndpoint,
  knownProviderKeys,
  maskSecrets,
  mergeCandidates,
  normalizeCandidate,
  parseMarkdownProviders,
  parseScoutExtraction,
  registerBlockReason,
  scoreCandidate,
  transitionCandidate,
} from '../src/lib/providerScoutCore.ts';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok -', name);
}

const now = 1_700_000_000_000;
const mk = (input) => normalizeCandidate(input, 'test', now);

check('normalizeCandidate 基本正規化與評分', () => {
  const c = mk({
    name: 'Cerebras',
    signupUrl: 'https://cloud.cerebras.ai/',
    endpoint: 'https://api.cerebras.ai/v1/',
    freeQuota: '1M tokens per day free',
    creditCardRequired: false,
    openAiCompatible: true,
    notableModels: ['gpt-oss-120b', 'llama-3.3-70b'],
  });
  assert.equal(c.host, 'cloud.cerebras.ai');
  assert.equal(c.endpoint, 'https://api.cerebras.ai/v1');
  assert.ok(c.score > 80, 'score=' + c.score);
  assert.equal(c.status, 'new');
});

check('normalizeCandidate 拒絕沒名字/壞網址', () => {
  assert.equal(mk({ name: '', signupUrl: 'https://x.ai' }), null);
  assert.equal(mk({ name: 'X', signupUrl: 'not-a-url' }), null);
  assert.equal(mk({ name: 'X', signupUrl: 'javascript:alert(1)' }), null);
});

check('要綁卡的候選評分壓底且擋註冊', () => {
  const c = mk({
    name: 'Cardy',
    signupUrl: 'https://cardy.ai/signup',
    freeQuota: 'free trial',
    creditCardRequired: true,
    openAiCompatible: true,
    endpoint: 'https://api.cardy.ai/v1',
    notableModels: ['gpt-4o-mini'],
  });
  assert.ok(c.score < 0);
  assert.match(registerBlockReason(c), /信用卡/);
});

check('scoreCandidate 額度大小排序', () => {
  const big = scoreCandidate({ freeQuota: '1,000,000 tokens per day', creditCardRequired: false, openAiCompatible: true, notableModels: [], endpoint: 'https://api.x.ai/v1' });
  const small = scoreCandidate({ freeQuota: '100 requests trial', creditCardRequired: null, openAiCompatible: null, notableModels: [], endpoint: '' });
  assert.ok(big > small);
});

check('mergeCandidates 去重：已略過/已註冊不重現、已知供應商跳過', () => {
  const a = mk({ name: 'Alpha', signupUrl: 'https://alpha.ai/signup', endpoint: 'https://api.alpha.ai/v1', openAiCompatible: true, notableModels: ['llama-3.3-70b'], freeQuota: 'free' });
  const dismissed = { ...a, status: 'dismissed' };
  const b = mk({ name: 'Beta', signupUrl: 'https://beta.ai/', endpoint: 'https://api.beta.ai/v1', openAiCompatible: true, notableModels: ['qwen-2.5-72b'], freeQuota: 'free' });
  const known = knownProviderKeys([{ label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1' }], ['Groq']);
  const groq = mk({ name: 'Groq', signupUrl: 'https://console.groq.com/keys' });
  const { registry, added } = mergeCandidates([dismissed], [a, b, groq], known, now);
  assert.deepEqual(added.map((c) => c.name), ['Beta']);
  assert.equal(registry.find((c) => c.name === 'Alpha').status, 'dismissed');
  assert.ok(!registry.some((c) => c.name === 'Groq'));
});

check('mergeCandidates 同主機不同名字視為同一家', () => {
  const a = mk({ name: 'Alpha AI', signupUrl: 'https://alpha.ai/signup', endpoint: 'https://api.alpha.ai/v1', openAiCompatible: true, notableModels: ['llama-3.3-70b'] });
  const b = mk({ name: 'Alpha', signupUrl: 'https://www.alpha.ai/pricing', endpoint: 'https://api.alpha.ai/v1', openAiCompatible: true, notableModels: ['llama-3.3-70b'] });
  const { added } = mergeCandidates([a], [b], new Set(), now);
  assert.equal(added.length, 0);
});

check('parseScoutExtraction 容忍 code fence 與雜訊', () => {
  const text = '好的：\n```json\n[{"name":"X","signupUrl":"https://x.ai"}]\n```\n以上';
  const parsed = parseScoutExtraction(text);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].name, 'X');
  assert.deepEqual(parseScoutExtraction('沒有 JSON'), []);
});

check('parseMarkdownProviders 抓清單段落並跳過 github/badge', () => {
  const md = [
    '### [Cerebras](https://cloud.cerebras.ai/)',
    'Limits: 1M tokens per day, no credit card, OpenAI compatible',
    '- [GitHub](https://github.com/foo/bar)',
    '![badge](https://img.shields.io/badge/x)',
    '### [Mistral](https://console.mistral.ai/)',
    'Free tier available',
  ].join('\n');
  const list = parseMarkdownProviders(md);
  assert.deepEqual(list.map((c) => c.name), ['Cerebras', 'Mistral']);
  assert.equal(list[0].creditCardRequired, false);
  assert.equal(list[0].openAiCompatible, true);
});

check('註冊狀態機合法/非法轉移', () => {
  const c = mk({ name: 'Alpha', signupUrl: 'https://alpha.ai/', endpoint: 'https://api.alpha.ai/v1', openAiCompatible: true, notableModels: ['llama-3.3-70b'] });
  assert.ok(canTransition('new', 'approved'));
  assert.ok(!canTransition('new', 'registered'));
  assert.ok(!canTransition('registered', 'new'));
  const approved = transitionCandidate(c, 'approved', now);
  const registering = transitionCandidate(approved, 'registering', now);
  const failed = transitionCandidate(registering, 'failed', now, 'captcha');
  assert.equal(failed.note, 'captcha');
  assert.throws(() => transitionCandidate(c, 'registered', now));
});

check('registerBlockReason 防重複帳號', () => {
  const c = mk({ name: 'Alpha', signupUrl: 'https://alpha.ai/', endpoint: 'https://api.alpha.ai/v1', openAiCompatible: true, notableModels: ['llama-3.3-70b'] });
  assert.equal(registerBlockReason(c), null);
  assert.match(registerBlockReason({ ...c, status: 'registered' }), /已經註冊/);
  assert.match(registerBlockReason({ ...c, status: 'registering' }), /正在註冊/);
});

check('extractApiKey 各家格式', () => {
  assert.equal(extractApiKey('Your key: sk-abcdefghijklmnopqrstuvwxyz0123456789'), 'sk-abcdefghijklmnopqrstuvwxyz0123456789');
  assert.equal(extractApiKey('gsk_abcdefghijklmnopqrstuvwxyz0123'), 'gsk_abcdefghijklmnopqrstuvwxyz0123');
  assert.equal(extractApiKey('nvapi-abcdefghijklmnopqrstuvwxyz012345'), 'nvapi-abcdefghijklmnopqrstuvwxyz012345');
  assert.equal(extractApiKey('api_key = "AbCdEfGhIjKlMnOpQrStUv"'), 'AbCdEfGhIjKlMnOpQrStUv');
  assert.equal(extractApiKey('沒有 key 的頁面'), null);
});

check('maskSecrets 遮蔽 key', () => {
  const masked = maskSecrets('key is sk-abcdefghijklmnopqrstuvwxyz0123456789 ok');
  assert.ok(!masked.includes('sk-abc'));
  assert.ok(masked.includes('******'));
});

check('extractVerification 連結與驗證碼', () => {
  const body = 'Welcome! Verify your email: https://alpha.ai/verify?token=abc123. Your code is 482916.';
  const info = extractVerification(body);
  assert.equal(info.link, 'https://alpha.ai/verify?token=abc123');
  assert.equal(info.code, '482916');
  assert.deepEqual(extractVerification(''), {});
});

check('generatePassword 長度與字元類別', () => {
  let seed = 42;
  const rng = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const pw = generatePassword(rng);
  assert.equal(pw.length, 20);
  assert.match(pw, /[A-Z]/);
  assert.match(pw, /[a-z]/);
  assert.match(pw, /[0-9]/);
  assert.match(pw, /[!@#$%^&*_-]/);
});

check('guessEndpoint 沒給端點時猜 api 主機', () => {
  const c = mk({ name: 'Alpha', signupUrl: 'https://console.alpha.ai/signup', openAiCompatible: true, notableModels: ['llama-3.3-70b'] });
  assert.equal(guessEndpoint(c), 'https://api.alpha.ai/v1');
  const withEp = mk({ name: 'Beta', signupUrl: 'https://beta.ai/', endpoint: 'https://api.beta.ai/v1', openAiCompatible: true, notableModels: ['qwen-2.5-72b'] });
  assert.equal(guessEndpoint(withEp), 'https://api.beta.ai/v1');
});


check('dev.to 不是 LLM：驗證失敗、score 0、擋註冊、不進註冊表', () => {
  const dev = mk({
    name: 'DEV Community',
    signupUrl: 'https://dev.to/onboarding',
    freeQuota: 'free API',
    creditCardRequired: false,
    openAiCompatible: true,
    notableModels: ['gpt-4o'],
  });
  assert.equal(validateLlmCandidate(dev).ok, false);
  assert.equal(dev.score, 0);
  assert.match(registerBlockReason(dev), /不是 LLM/);
  const { registry, added } = mergeCandidates([], [dev], new Set(), now);
  assert.equal(added.length, 0);
  assert.equal(registry.length, 0);
});

check('既有 dev.to 候選自動略過（sanitizeRegistry）', () => {
  const dev = { ...mk({ name: 'DEV Community', signupUrl: 'https://dev.to/enter' }), status: 'failed' };
  const [clean] = sanitizeRegistry([dev], now);
  assert.equal(clean.status, 'dismissed');
  assert.equal(clean.score, 0);
  assert.match(clean.note, /自動略過/);
});

check('沒有推論證據的候選被過濾，有證據的通過', () => {
  const noEvidence = mk({ name: 'Mystery', signupUrl: 'https://mystery.example/', freeQuota: 'free' });
  assert.equal(validateLlmCandidate(noEvidence).ok, false);
  const good = mk({
    name: 'SambaNova', signupUrl: 'https://cloud.sambanova.ai/',
    endpoint: 'https://api.sambanova.ai/v1', openAiCompatible: true,
    notableModels: ['Meta-Llama-3.3-70B-Instruct'], freeQuota: 'free tier',
  });
  assert.equal(validateLlmCandidate(good).ok, true);
  assert.match(good.llmEvidence, /api\.sambanova\.ai/);
});

check('Cloudflare Workers AI vs 既有 Cloudflare 條目去重', () => {
  assert.equal(canonicalProviderName('Cloudflare Workers AI'), 'cloudflare');
  assert.equal(canonicalProviderName('Cloudflare'), 'cloudflare');
  assert.ok(isBuiltinProvider({ name: 'Cloudflare Workers AI', signupUrl: 'https://developers.cloudflare.com/workers-ai/' }));
  const known = knownProviderKeys(
    [{ label: 'Cloudflare', baseUrl: 'https://api.cloudflare.com/client/v4/accounts/abc/ai/v1' }],
    ['Cloudflare'],
  );
  const cand = mk({
    name: 'Cloudflare Workers AI',
    signupUrl: 'https://developers.cloudflare.com/workers-ai/get-started/',
    endpoint: 'https://api.cloudflare.com/client/v4/accounts/x/ai/v1',
    openAiCompatible: true,
    notableModels: ['@cf/meta/llama-3.3-70b-instruct-fp8-fast'],
    freeQuota: '10,000 neurons per day free',
    creditCardRequired: false,
  });
  const ids = providerIdentityKeys(cand);
  assert.ok([...ids].some((k) => known.has(k)), [...ids].join(','));
  const { added, registry } = mergeCandidates([], [cand], known, now);
  assert.equal(added.length, 0);
  assert.equal(registry.length, 0);
});

check('已存的 Cloudflare Workers AI 候選自動略過', () => {
  const cand = {
    ...mk({
      name: 'Cloudflare Workers AI',
      signupUrl: 'https://developers.cloudflare.com/workers-ai/',
      endpoint: 'https://api.cloudflare.com/client/v4/accounts/x/ai/v1',
      openAiCompatible: true, notableModels: ['llama-3.3-70b'],
    }),
    status: 'new',
  };
  const [clean] = sanitizeRegistry([cand], now);
  assert.equal(clean.status, 'dismissed');
  assert.match(clean.note, /既有\/內建供應商/);
});

check('CSRF/onboarding 偵測與 username 推導', () => {
  assert.ok(detectCsrfError('Error: Invalid authenticity token'));
  assert.ok(!detectCsrfError('Welcome back'));
  assert.ok(detectOnboardingPage('https://dev.to/onboarding?referrer=h', 'Build your profile Name Username Bio Continue'));
  assert.ok(!detectOnboardingPage('https://alpha.ai/keys', 'API Keys Create key'));
  assert.equal(deriveUsername('cv3gxs+test@gmail.com'), 'cv3gxstest');
});


check('NVIDIA API Catalog 別名去重（已有 NVIDIA 條目）', () => {
  assert.equal(canonicalProviderName('NVIDIA API Catalog'), 'nvidia');
  const known = knownProviderKeys(
    [{ label: 'NVIDIA', baseUrl: 'https://integrate.api.nvidia.com/v1' }],
    ['NVIDIA'],
  );
  const cand = mk({
    name: 'NVIDIA API Catalog',
    signupUrl: 'https://build.nvidia.com/',
    endpoint: 'https://integrate.api.nvidia.com/v1',
    openAiCompatible: true,
    notableModels: ['nvidia/nemotron-3.5-lightning-30b-a3b'],
    freeQuota: 'free credits',
    creditCardRequired: false,
  });
  const { added } = mergeCandidates([], [cand], known, now);
  assert.equal(added.length, 0);
  const [clean] = sanitizeRegistry([{ ...cand, status: 'new' }], now);
  assert.equal(clean.status, 'dismissed');
});

console.log('\n' + passed + ' passed');

// v0.50.101 Gemini 已有金鑰跳過 + 付費牆略過
{
  const { existingKeyForCandidate, registerBlockReason } = await import('../src/lib/providerScoutCore.ts');
  const cand = { name:'Google AI Studio', signupUrl:'https://aistudio.google.com/app/api-keys', endpoint:'', freeQuota:'', creditCardRequired:null, openAiCompatible:true, notableModels:['gemini-2.5-flash'], score:50, status:'new', source:'t', discoveredAt:0, updatedAt:0, id:'x', host:'aistudio.google.com' };
  assert(existingKeyForCandidate(cand,[{label:'Gemini',baseUrl:'https://generativelanguage.googleapis.com/v1beta/openai',provider:'gemini',apiKey:'k'}]), 'existing Gemini key skips registration');
  assert(!existingKeyForCandidate(cand,[{label:'Gemini',baseUrl:'',provider:'gemini',apiKey:''}]), 'empty key does not skip');
  assert(/內建供應商/.test(registerBlockReason(cand)||''), 'builtin Gemini blocked from scout registration');
  assert(/付費\/預付/.test(registerBlockReason({...cand,name:'FooAI',signupUrl:'https://foo.ai/signup',host:'foo.ai',status:'dismissed',note:'需要付費/預付：prepay'})||''), 'dismissed payment wall stays blocked');
  console.log('gemini-skip/payment-dismiss ok');
}
