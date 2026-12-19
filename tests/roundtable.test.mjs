// 圓桌透鏡規格（v0.50.76）runtime tests
// 跑法：node --experimental-transform-types tests/roundtable.test.mjs
import assert from 'node:assert/strict';
import {
  assignRoles, classifyTopic, planningCritiquePrompt, PLANNING_ANGLES,
  presetLenses, quickLenses, rolePayload, validateLenses,
} from '../src/lib/roundtableLensCore.ts';

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok -', name); }

check('完整版永遠四席：一般題第四席反方', () => {
  const roles = presetLenses('decision', 'general');
  assert.equal(roles.length, 4);
  assert.equal(roles[3].name, '反方');
  assert.equal(roles[3].devil, true);
});

check('專家題第四席專家（健康/職涯/財務新增）', () => {
  assert.equal(presetLenses('decision', 'health')[3].name, '健康證據');
  assert.equal(presetLenses('decision', 'career')[3].name, '職涯市場');
  assert.equal(presetLenses('decision', 'finance')[3].name, '財務規劃');
  assert.equal(presetLenses('decision', 'investment')[3].name, '籌碼與估值');
});

check('預設組席位正確', () => {
  assert.deepEqual(presetLenses('investment', 'investment').map((r) => r.name),
    ['籌碼與估值', '風險', '落地', '反方']);
  assert.deepEqual(presetLenses('productTech', 'product').map((r) => r.name),
    ['使用者需求', '可行性與成本', '風險', '落地']);
  assert.deepEqual(presetLenses('research', 'general').map((r) => r.name),
    ['依據', '反方', '證據檢查', '落地']);
});

check('每席專屬交付物互不重疊', () => {
  const items = presetLenses('decision', 'general').flatMap((r) => r.items);
  assert.equal(new Set(items).size, items.length);
});

check('快速版兩席', () => {
  assert.equal(quickLenses('decision').length, 2);
  assert.deepEqual(quickLenses('research').map((r) => r.name), ['依據', '反方']);
});

check('多標籤分類：投資 App 不再先到先贏', () => {
  const c = classifyTopic('幫我做一個投資 App，顯示股票與財報');
  assert.ok(c.labels.length >= 2);
  assert.equal(c.type, 'investment');
  assert.equal(classifyTopic('我最近睡眠不好，血壓也高').type, 'health');
  assert.equal(classifyTopic('要不要轉職換工作').type, 'career');
  assert.equal(classifyTopic('房貸跟保險怎麼規劃').type, 'finance');
  assert.equal(classifyTopic('今天天氣如何').type, 'general');
  assert.equal(classifyTopic('這說法真的嗎，有沒有證據').preset, 'research');
});

const models = [
  { id: 'fast', provider: 'groq', capability: 45, successRate: 0.99, avgLatencyMs: 700 },
  { id: 'strong', provider: 'anthropic', capability: 95, successRate: 0.9, avgLatencyMs: 6000 },
  { id: 'mid', provider: 'gemini', capability: 80, successRate: 0.95, avgLatencyMs: 2000 },
  { id: 'mid2', provider: 'cohere', capability: 75, successRate: 0.85, avgLatencyMs: 2500 },
  { id: 'extra', provider: 'nvidia', capability: 70, successRate: 0.8, avgLatencyMs: 3000 },
  { id: 'local', provider: 'local', capability: 35, local: true },
];

check('綁角色：主席最強且非與會者、依據成功率最高、風險不同供應商、地端只落地', () => {
  const { roles, chairModelId } = assignRoles(presetLenses('decision', 'general'), models);
  assert.equal(chairModelId, 'strong');
  assert.ok(!roles.some((r) => r.modelId === 'strong'));
  const byName = Object.fromEntries(roles.map((r) => [r.lens.name, r.modelId]));
  assert.equal(byName['依據'], 'fast'); // 成功率最高
  assert.notEqual(byName['風險'], 'fast');
  assert.equal(byName['落地'], 'local');
  // 全場固定：同一席只有一個 modelId
  assert.equal(new Set(roles.map((r) => r.lens.id)).size, 4);
});

check('模型不足時可重用、主席退回最強', () => {
  const few = models.slice(0, 2);
  const { roles, chairModelId } = assignRoles(presetLenses('decision', 'general'), few);
  assert.equal(roles.length, 4);
  assert.ok(roles.every((r) => r.modelId));
  assert.equal(chairModelId, 'strong');
});

check('rolePayload 帶專屬交付物與質疑分工', () => {
  const { roles } = assignRoles(presetLenses('research', 'general'), models);
  const payload = rolePayload(roles);
  assert.ok(payload.every((r) => r.items.length >= 2 && r.challenge && r.modelId));
  assert.equal(payload[1].devil, true);
});

check('規劃圓桌三角度分工不重疊', () => {
  assert.equal(PLANNING_ANGLES.length, 3);
  const prompts = [0, 1, 2].map((i) => planningCritiquePrompt(i));
  assert.ok(prompts[0].includes('需求盲點'));
  assert.ok(prompts[1].includes('技術風險'));
  assert.ok(prompts[2].includes('驗證方式'));
  assert.equal(new Set(prompts).size, 3);
});


check('reserve/quarantine 排最後、主席不挑它們', () => {
  const ms = [
    { id: 'res', provider: 'a', capability: 99, reserve: true },
    { id: 'quar', provider: 'b', capability: 98, quarantine: true },
    { id: 'm1', provider: 'c', capability: 80 },
    { id: 'm2', provider: 'd', capability: 75 },
    { id: 'm3', provider: 'e', capability: 70 },
    { id: 'm4', provider: 'f', capability: 65 },
    { id: 'm5', provider: 'g', capability: 60 },
  ];
  const { roles, chairModelId } = assignRoles(presetLenses('decision', 'general'), ms);
  assert.equal(chairModelId, 'm1');
  assert.ok(!roles.some((r) => r.modelId === 'res' || r.modelId === 'quar'));
});
check('供應商排除：四席盡量不同供應商', () => {
  const ms = [
    { id: 'a1', provider: 'same', capability: 90, successRate: 0.99 },
    { id: 'a2', provider: 'same', capability: 89, successRate: 0.98 },
    { id: 'b1', provider: 'other', capability: 80, successRate: 0.9 },
    { id: 'c1', provider: 'third', capability: 78, successRate: 0.9 },
    { id: 'd1', provider: 'fourth', capability: 76, successRate: 0.9 },
    { id: 'e1', provider: 'fifth', capability: 74, successRate: 0.9 },
  ];
  const { roles } = assignRoles(presetLenses('decision', 'general'), ms);
  const providers = roles.map((r) => ms.find((m) => m.id === r.modelId)?.provider);
  assert.equal(new Set(providers).size, providers.length);
});
check('preset/roles 驗證與 fallback', () => {
  assert.equal(presetLenses('bogus', 'bogus').length, 4);
  assert.equal(quickLenses('bogus').length, 2);
  assert.equal(validateLenses(null), null);
  assert.equal(validateLenses([{ id: 'x', name: '甲' }]), null);
  assert.equal(validateLenses([
    { id: 'x', name: '甲', items: ['a'] },
    { id: 'x', name: '乙', items: ['b'] },
  ]), null);
  const ok = validateLenses([
    { id: 'x', name: '甲', items: ['a', ''] },
    { id: 'y', name: '乙', items: ['b'], devil: true },
  ]);
  assert.equal(ok.length, 2);
  assert.deepEqual(ok[0].items, ['a']);
});
console.log(`\n${passed} passed`);
