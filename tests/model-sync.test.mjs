// 模型自動迭代（v0.50.66）runtime tests：清單解析、合併去重、用途標籤、
// 隔離晉升/降權移除、受保護條目保留、Cohere 兩顆模型分開處理。
// 跑法：node --experimental-transform-types tests/model-sync.test.mjs
import assert from 'node:assert/strict';
import {
  canonicalProviderId,
  dedupeKeyEntries,
  mergeDiscovered,
  modelsEndpoint,
  parseModelList,
  shouldPromote,
} from '../src/lib/modelSyncCore.ts';
import { purposesForModel, rankCandidates } from '../src/lib/modelRouter.ts';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok -', name);
}

const groqSource = {
  id: 'k1', label: 'Groq', provider: 'groq', model: 'openai/gpt-oss-120b',
  baseUrl: 'https://api.groq.com/openai/v1', apiKey: 'test', createdAt: 1,
};

check('parseModelList OpenAI 相容格式', () => {
  const list = parseModelList('groq', { data: [{ id: 'openai/gpt-oss-120b' }, { id: 'whisper-large-v3' }] });
  assert.deepEqual(list.map((m) => m.id), ['openai/gpt-oss-120b', 'whisper-large-v3']);
});

check('parseModelList OpenRouter 免費標記', () => {
  const list = parseModelList('openrouter', {
    data: [
      { id: 'a/b:free', pricing: { prompt: '0', completion: '0' } },
      { id: 'c/d', pricing: { prompt: '0.1', completion: '0.2' } },
    ],
  });
  assert.equal(list[0].free, true);
  assert.equal(list[1].free, false);
});

check('parseModelList Gemini 原生格式過濾非 generateContent', () => {
  const list = parseModelList('gemini', {
    models: [
      { name: 'models/gemini-3-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
    ],
  });
  assert.deepEqual(list.map((m) => m.id), ['gemini-3-flash']);
});

check('parseModelList Cohere 原生格式過濾非 chat endpoint', () => {
  const list = parseModelList('cohere', {
    models: [
      { name: 'command-a-plus-05-2026', endpoints: ['chat'] },
      { name: 'north-mini-code-1.0', endpoints: ['chat'] },
      { name: 'embed-v4.0', endpoints: ['embed'] },
    ],
  });
  assert.deepEqual(list.map((m) => m.id), ['command-a-plus-05-2026', 'north-mini-code-1.0']);
});

check('parseModelList Cloudflare 格式只留 text generation', () => {
  const list = parseModelList('cloudflare', {
    result: [
      { name: '@cf/openai/gpt-oss-20b', task: { name: 'Text Generation' } },
      { name: '@cf/baai/bge-m3', task: { name: 'Text Embeddings' } },
    ],
  });
  assert.deepEqual(list.map((m) => m.id), ['@cf/openai/gpt-oss-20b']);
});

check('parseModelList 認不得的格式回空（保留內建清單）', () => {
  assert.deepEqual(parseModelList('groq', null), []);
  assert.deepEqual(parseModelList('groq', { error: 'x' }), []);
});

check('modelsEndpoint 特例', () => {
  assert.equal(modelsEndpoint(groqSource), 'https://api.groq.com/openai/v1/models');
  assert.equal(
    modelsEndpoint({ ...groqSource, provider: 'cohere', baseUrl: 'https://api.cohere.ai/compatibility/v1' }),
    'https://api.cohere.ai/v1/models?page_size=100',
  );
  assert.equal(
    modelsEndpoint({ ...groqSource, provider: 'cloudflare', baseUrl: 'https://api.cloudflare.com/client/v4/accounts/abc/ai/v1' }),
    'https://api.cloudflare.com/client/v4/accounts/abc/ai/models/search?per_page=100',
  );
});

check('mergeDiscovered 新模型自動加入＋隔離＋去重＋非文字不加', () => {
  const discovered = [
    { id: 'openai/gpt-oss-120b' },
    { id: 'openai/gpt-oss-20b' },
    { id: 'whisper-large-v3' },
  ];
  const r1 = mergeDiscovered([groqSource], groqSource, discovered, 1000);
  assert.deepEqual(r1.added, ['openai/gpt-oss-20b']);
  const added = r1.keys.find((k) => k.model === 'openai/gpt-oss-20b');
  assert.equal(added.autoManaged, true);
  assert.equal(added.quarantine, true);
  assert.equal(added.apiKey, 'test');
  // 再合併一次不重複加入
  const r2 = mergeDiscovered(r1.keys, groqSource, discovered, 2000);
  assert.deepEqual(r2.added, []);
  assert.equal(r2.keys.filter((k) => k.model === 'openai/gpt-oss-20b').length, 1);
});

check('mergeDiscovered 消失先降權、連續 3 次移除；手動/受保護保留', () => {
  const auto = {
    id: 'auto_groq_x', label: 'Groq · old', provider: 'groq', model: 'old-model',
    baseUrl: groqSource.baseUrl, apiKey: 'test', createdAt: 1, autoManaged: true,
  };
  const manual = { ...auto, id: 'k_manual', model: 'manual-model', autoManaged: false, manualModel: true };
  const pinned = { ...auto, id: 'k_pinned', model: 'pinned-model' };
  let keys = [groqSource, auto, manual, pinned];
  const discovered = [{ id: 'openai/gpt-oss-120b' }];
  for (let i = 1; i <= 3; i++) {
    const r = mergeDiscovered(keys, groqSource, discovered, i * 1000, new Set(['k_pinned']));
    keys = r.keys;
    if (i < 3) {
      assert.ok(keys.some((k) => k.model === 'old-model' && k.demoted), '第 ' + i + ' 次降權保留');
    }
  }
  assert.ok(!keys.some((k) => k.model === 'old-model'), '第 3 次移除');
  assert.ok(keys.some((k) => k.model === 'manual-model'), '手動保留');
  assert.ok(keys.some((k) => k.model === 'pinned-model'), '受保護保留');
  assert.ok(keys.some((k) => k.model === 'openai/gpt-oss-120b'), '代表條目保留');
});

check('Cohere 兩顆模型用途分開（north-mini-code 鎖 coding、command 一般）', () => {
  assert.deepEqual(purposesForModel('cohere', 'north-mini-code-1.0'), ['coding']);
  assert.deepEqual(purposesForModel('cohereCode', 'north-mini-code-1.0'), ['coding']);
  const cmd = purposesForModel('cohere', 'command-a-plus-05-2026');
  assert.ok(cmd.includes('chat') && cmd.includes('planning') && !cmd.includes('coding'));
  // command 填進 cohereCode 條目也照 model id 判定
  assert.ok(purposesForModel('cohereCode', 'command-a-plus-05-2026').includes('chat'));
});

check('shouldPromote 晉升判定', () => {
  assert.equal(shouldPromote(3, 0), true);
  assert.equal(shouldPromote(2, 0), false);
  assert.equal(shouldPromote(3, 3), false);
  assert.equal(shouldPromote(6, 4), true);
});

check('隔離模型路由低權重（排在正常模型後）', () => {
  const ranked = rankCandidates(
    [
      { id: 'new', provider: 'groq', model: 'new-model', quarantine: true, priority: 0 },
      { id: 'old', provider: 'groq', model: 'old-model', priority: 1 },
    ],
    { kind: 'chat' },
    { ordering: 'priority' },
  );
  assert.equal(ranked[0].candidate.id, 'old');
  assert.equal(ranked[1].eligible, true, '隔離仍可當備援');
});


check('Cohere/Cohere 寫程式重複條目合併成一家，模型去重、用途不變', () => {
  const base = 'https://api.cohere.ai/compatibility/v1';
  const mkEntry = (id, provider, model, extra = {}) => ({
    id, label: provider, provider, model, baseUrl: base, apiKey: 'same-key', createdAt: 1, ...extra,
  });
  const keys = [
    mkEntry('c1', 'cohere', 'command-a-plus-05-2026'),
    mkEntry('cc1', 'cohereCode', 'north-mini-code-1.0'),
    // modelSync 把完整清單加進兩邊造成的重複
    mkEntry('auto_cohere_command', 'cohere', 'command-a-plus-05-2026', { autoManaged: true, quarantine: true }),
    mkEntry('auto_cohereCode_command', 'cohereCode', 'command-a-plus-05-2026', { autoManaged: true, quarantine: true }),
    mkEntry('auto_cohere_north', 'cohere', 'north-mini-code-1.0', { autoManaged: true, quarantine: true }),
    mkEntry('auto_cohereCode_north', 'cohereCode', 'north-mini-code-1.0', { autoManaged: true, quarantine: true }),
  ];
  const { keys: out, idMap, removed } = dedupeKeyEntries(keys, new Set(['cc1']));
  assert.equal(out.length, 2);
  assert.equal(removed, 4);
  assert.ok(out.every((k) => k.provider === 'cohere'));
  assert.deepEqual(out.map((k) => k.model).sort(), ['command-a-plus-05-2026', 'north-mini-code-1.0']);
  // 受保護/手動條目保留 id，brainOrder 可遷移
  assert.ok(out.some((k) => k.id === 'cc1'));
  assert.equal(idMap.get('auto_cohereCode_north'), 'cc1');
  // 用途以 model id 判定
  assert.deepEqual(purposesForModel('cohere', 'north-mini-code-1.0'), ['coding']);
  assert.ok(purposesForModel('cohere', 'command-a-plus-05-2026').includes('chat'));
  assert.ok(!purposesForModel('cohere', 'command-a-plus-05-2026').includes('coding'));
  assert.equal(canonicalProviderId('cohereCode'), 'cohere');
});

check('mergeDiscovered canonical 同步：cohereCode 來源不重複加 cohere 已有模型', () => {
  const base = 'https://api.cohere.ai/compatibility/v1';
  const keys = [
    { id: 'c1', label: 'Cohere', provider: 'cohere', model: 'command-a-plus-05-2026', baseUrl: base, apiKey: 'k', createdAt: 1 },
    { id: 'cc1', label: 'Cohere 寫程式', provider: 'cohereCode', model: 'north-mini-code-1.0', baseUrl: base, apiKey: 'k', createdAt: 1 },
  ];
  const source = keys[1];
  const { keys: out, added } = mergeDiscovered(
    keys, source,
    [{ id: 'command-a-plus-05-2026' }, { id: 'north-mini-code-1.0' }],
    1000, new Set(), { name: 'Cohere', model: 'command-a-plus-05-2026' },
  );
  assert.equal(added.length, 0);
  assert.equal(out.length, 2);
  assert.ok(out.every((k) => k.provider === 'cohere'));
});

check('不同金鑰/端點不誤合併', () => {
  const keys = [
    { id: 'a', label: 'X', provider: 'custom', model: 'llama-3.3-70b', baseUrl: 'https://api.x.ai/v1', apiKey: 'k1', createdAt: 1 },
    { id: 'b', label: 'X2', provider: 'custom', model: 'llama-3.3-70b', baseUrl: 'https://api.x.ai/v1', apiKey: 'k2', createdAt: 1 },
  ];
  assert.equal(dedupeKeyEntries(keys).keys.length, 2);
});

console.log(passed + ' passed');
