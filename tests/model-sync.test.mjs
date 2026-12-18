// 模型自動迭代（v0.50.66）runtime tests：清單解析、合併去重、用途標籤、
// 隔離晉升/降權移除、受保護條目保留、Cohere 兩顆模型分開處理。
// 跑法：node --experimental-transform-types tests/model-sync.test.mjs
import assert from 'node:assert/strict';
import {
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

console.log(passed + ' passed');
