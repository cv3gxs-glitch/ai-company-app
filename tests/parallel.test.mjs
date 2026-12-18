// 真平行子代理（v0.50.80 spawn_parallel）runtime tests：
// 參數上限（2-3 個、去重、巢狀禁止、token 總預算）、供應商去重分配、
// 真平行（牆鐘 << 依序總和）、失敗隔離、逾時、取消傳播、輸出截斷。
// 跑法：node --experimental-transform-types tests/parallel.test.mjs
import assert from 'node:assert/strict';
import {
  PARALLEL_MAX_OUTPUT_CHARS,
  PARALLEL_MAX_TOTAL_TOKENS,
  assignParallelModels,
  diverseOrder,
  formatParallelResults,
  runParallelSubtasks,
  validateParallelArgs,
} from '../src/lib/parallelCore.ts';

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log('ok -', name);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const two = {
  subtasks: [
    { label: '查 A', prompt: '整理 A 的重點' },
    { label: '查 B', prompt: '整理 B 的重點' },
  ],
};

await check('驗證：2 個模型子任務通過，預設逾時/token', () => {
  const v = validateParallelArgs(two);
  assert.equal(v.ok, true);
  assert.equal(v.subtasks.length, 2);
  assert.equal(v.timeoutMs, 120000);
  assert.equal(v.subtasks[0].maxTokens, 2048);
  assert.equal(v.dropped, 0);
});

await check('上限：超過 3 個只跑前 3 個並回報 dropped', () => {
  const v = validateParallelArgs({
    subtasks: [1, 2, 3, 4, 5].map((i) => ({ label: 't' + i, prompt: '任務 ' + i })),
  });
  assert.equal(v.ok, true);
  assert.equal(v.subtasks.length, 3);
  assert.equal(v.dropped, 2);
});

await check('下限：少於 2 個拒絕（單一任務用 ask_model）', () => {
  assert.equal(validateParallelArgs({ subtasks: [{ prompt: '只有一個' }] }).ok, false);
  assert.equal(validateParallelArgs({}).ok, false);
});

await check('去重：內容相同的子任務不重複跑，去重後不足 2 個拒絕', () => {
  const v = validateParallelArgs({
    subtasks: [
      { label: 'a', prompt: '同一件事' },
      { label: 'b', prompt: '同一件事' },
      { label: 'c', prompt: '另一件事' },
    ],
  });
  assert.equal(v.ok, true);
  assert.equal(v.subtasks.length, 2);
  assert.equal(v.deduped, 1);
  assert.equal(
    validateParallelArgs({ subtasks: [{ prompt: 'x' }, { prompt: 'x' }] }).ok,
    false,
  );
});

await check('巢狀禁止：子任務提到 spawn_parallel 被拒絕', () => {
  const v = validateParallelArgs({
    subtasks: [
      { prompt: '用 spawn_parallel 再拆三個' },
      { prompt: '正常任務' },
    ],
  });
  assert.equal(v.ok, false);
  assert.match(v.error, /巢狀/);
});

await check('腳本子任務：language/script 驗證與正規化', () => {
  const v = validateParallelArgs({
    subtasks: [
      { label: '算', kind: 'script', language: 'python', script: 'print(1)' },
      { label: '寫', prompt: '寫摘要' },
    ],
  });
  assert.equal(v.ok, true);
  assert.equal(v.subtasks[0].kind, 'script');
  assert.equal(
    validateParallelArgs({
      subtasks: [
        { kind: 'script', language: 'ruby', script: 'puts 1' },
        { prompt: 'x' },
      ],
    }).ok,
    false,
  );
});

await check('token 總預算：每顆夾上限、總和縮到 8192 內', () => {
  const v = validateParallelArgs({
    subtasks: [1, 2, 3].map((i) => ({ prompt: '任務 ' + i, max_tokens: 99999 })),
  });
  assert.equal(v.ok, true);
  const total = v.subtasks.reduce((n, s) => n + s.maxTokens, 0);
  assert.ok(total <= PARALLEL_MAX_TOTAL_TOKENS, 'total=' + total);
  assert.ok(v.subtasks.every((s) => s.maxTokens >= 512));
});

await check('供應商去重：同供應商不包辦前段', () => {
  const ranked = [
    { id: 'g1', provider: 'gemini', label: 'Gemini A' },
    { id: 'g2', provider: 'gemini', label: 'Gemini B' },
    { id: 'c1', provider: 'cohere', label: 'Cohere' },
    { id: 'q1', provider: 'groq', label: 'Groq' },
  ];
  assert.deepEqual(diverseOrder(ranked).map((c) => c.id), ['g1', 'c1', 'q1', 'g2']);
  const assigned = assignParallelModels(ranked, 3);
  assert.deepEqual(assigned.map((c) => c.id), ['g1', 'c1', 'q1']);
  assert.equal(new Set(assigned.map((c) => c.provider)).size, 3);
});

await check('分配：候選不夠時輪替重用、指定模型優先、無候選回 null', () => {
  const one = [{ id: 'only', provider: 'agnes', label: 'Agnes' }];
  assert.deepEqual(assignParallelModels(one, 3).map((c) => c.id), ['only', 'only', 'only']);
  const ranked = [
    { id: 'a', provider: 'gemini', label: 'Gemini' },
    { id: 'b', provider: 'cohere', label: 'Cohere', model: 'command-a-plus-05-2026' },
    { id: 'c', provider: 'groq', label: 'Groq' },
  ];
  const hinted = assignParallelModels(ranked, 3, [undefined, 'command-a-plus-05-2026', undefined]);
  assert.equal(hinted[1].id, 'b');
  assert.equal(new Set(hinted.map((c) => c.id)).size, 3);
  assert.deepEqual(assignParallelModels([], 2), [null, null]);
});

await check('真平行：3 個 120ms 子任務牆鐘遠小於依序 360ms', async () => {
  const v = validateParallelArgs({
    subtasks: [1, 2, 3].map((i) => ({ label: 't' + i, prompt: '任務 ' + i })),
  });
  let active = 0;
  let maxActive = 0;
  const summary = await runParallelSubtasks(v.subtasks, async (s) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await sleep(120);
    active -= 1;
    return { text: 'done ' + s.label, tokens: 100, executorLabel: 'm' + s.index };
  });
  assert.equal(summary.okCount, 3);
  assert.equal(maxActive, 3, '三個 worker 必須同時在跑');
  assert.ok(summary.wallMs < 240, 'wall=' + summary.wallMs);
  assert.ok(summary.sumMs >= 330, 'sum=' + summary.sumMs);
  assert.ok(summary.savedMs > 100);
  assert.ok(summary.speedup > 1.5);
  assert.equal(summary.modelCalls, 3);
  assert.equal(summary.totalTokens, 300);
  assert.deepEqual(summary.results.map((r) => r.label), ['t1', 't2', 't3']);
});

await check('失敗隔離：一個失敗其他照常回來', async () => {
  const v = validateParallelArgs({
    subtasks: [1, 2, 3].map((i) => ({ label: 't' + i, prompt: '任務 ' + i })),
  });
  const summary = await runParallelSubtasks(v.subtasks, async (s) => {
    await sleep(20);
    if (s.index === 1) throw new Error('供應商 429');
    return { text: 'ok ' + s.index };
  });
  assert.equal(summary.okCount, 2);
  assert.equal(summary.failedCount, 1);
  assert.equal(summary.results[1].status, 'failed');
  assert.match(summary.results[1].error, /429/);
  assert.equal(summary.results[0].text, 'ok 0');
  assert.equal(summary.results[2].text, 'ok 2');
  const formatted = formatParallelResults(summary);
  assert.ok(formatted.includes('子任務 2') && formatted.includes('失敗'));
  assert.match(formatted, /不要當成已完成/);
});

await check('逾時：不理 signal 的 worker 也會被逾時切掉', async () => {
  const v = validateParallelArgs(two);
  const summary = await runParallelSubtasks(
    v.subtasks,
    async (s) => {
      if (s.index === 0) await sleep(500); // 故意不看 signal
      return { text: 'done ' + s.index };
    },
    { timeoutMs: 60 },
  );
  assert.equal(summary.results[0].status, 'timeout');
  assert.equal(summary.results[1].status, 'ok');
  assert.ok(summary.wallMs < 300, 'wall=' + summary.wallMs);
});

await check('取消傳播：parent 中止後全部子任務收到 abort 並標 cancelled', async () => {
  const v = validateParallelArgs({
    subtasks: [1, 2, 3].map((i) => ({ label: 't' + i, prompt: '任務 ' + i })),
  });
  const parent = new AbortController();
  const abortedSeen = [];
  const run = runParallelSubtasks(
    v.subtasks,
    (s, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          abortedSeen.push(s.index);
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      }),
    { signal: parent.signal, timeoutMs: 5000 },
  );
  await sleep(30);
  parent.abort();
  const summary = await run;
  assert.equal(summary.cancelled, true);
  assert.deepEqual(abortedSeen.sort(), [0, 1, 2]);
  assert.ok(summary.results.every((r) => r.status === 'cancelled'));
});

await check('輸出截斷：超過上限截斷並標記', async () => {
  const v = validateParallelArgs(two);
  const summary = await runParallelSubtasks(v.subtasks, async () => ({
    text: 'x'.repeat(PARALLEL_MAX_OUTPUT_CHARS + 5000),
  }));
  assert.equal(summary.results[0].truncated, true);
  assert.ok(summary.results[0].text.length < PARALLEL_MAX_OUTPUT_CHARS + 100);
  assert.match(summary.results[0].text, /已截斷/);
});

await check('進度事件：started 與完成事件齊全、doneCount 遞增', async () => {
  const v = validateParallelArgs(two);
  const events = [];
  await runParallelSubtasks(
    v.subtasks,
    async () => {
      await sleep(10);
      return { text: 'ok' };
    },
    { onProgress: (e) => events.push(e) },
  );
  assert.equal(events.filter((e) => e.status === 'started').length, 2);
  const done = events.filter((e) => e.status === 'ok');
  assert.equal(done.length, 2);
  assert.equal(done[done.length - 1].doneCount, 2);
});

console.log('\nparallel: ' + passed + ' passed');
