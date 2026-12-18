// 免費 API 供應商偵察員（v0.50.67）runtime tests：候選去重/評分、
// 萃取解析、註冊狀態機、key/驗證信萃取、密碼產生。
// 跑法：node --experimental-transform-types tests/provider-scout.test.mjs
import assert from 'node:assert/strict';
import {
  canTransition,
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
  const a = mk({ name: 'Alpha', signupUrl: 'https://alpha.ai/signup', freeQuota: 'free' });
  const dismissed = { ...a, status: 'dismissed' };
  const b = mk({ name: 'Beta', signupUrl: 'https://beta.ai/', freeQuota: 'free' });
  const known = knownProviderKeys([{ label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1' }], ['Groq']);
  const groq = mk({ name: 'Groq', signupUrl: 'https://console.groq.com/keys' });
  const { registry, added } = mergeCandidates([dismissed], [a, b, groq], known, now);
  assert.deepEqual(added.map((c) => c.name), ['Beta']);
  assert.equal(registry.find((c) => c.name === 'Alpha').status, 'dismissed');
  assert.ok(!registry.some((c) => c.name === 'Groq'));
});

check('mergeCandidates 同主機不同名字視為同一家', () => {
  const a = mk({ name: 'Alpha AI', signupUrl: 'https://alpha.ai/signup' });
  const b = mk({ name: 'Alpha', signupUrl: 'https://www.alpha.ai/pricing' });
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
  const c = mk({ name: 'Alpha', signupUrl: 'https://alpha.ai/' });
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
  const c = mk({ name: 'Alpha', signupUrl: 'https://alpha.ai/' });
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
  const c = mk({ name: 'Alpha', signupUrl: 'https://console.alpha.ai/signup' });
  assert.equal(guessEndpoint(c), 'https://api.alpha.ai/v1');
  const withEp = mk({ name: 'Beta', signupUrl: 'https://beta.ai/', endpoint: 'https://api.beta.ai/v1' });
  assert.equal(guessEndpoint(withEp), 'https://api.beta.ai/v1');
});

console.log('\n' + passed + ' passed');
