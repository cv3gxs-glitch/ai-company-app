import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  findScreenElementByText,
  formatScreenSnapshot,
  isSensitiveScreenText,
  screenTapRefusal,
} from '../src/lib/screenCore.ts';
import { getToolDef, isToolLoaded, selectToolGroups, toolIntentGroups } from '../src/lib/toolRegistry.ts';

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log('ok -', name);
}

const el = (id, text, extra = {}) => ({
  id, text, desc: '', className: 'Button', clickable: true, password: false,
  enabled: true, left: 0, top: 0, right: 100, bottom: 50, ...extra,
});

check('screen: 敏感判定與拒絕（密碼/付款/停用）', () => {
  assert.ok(isSensitiveScreenText('確認付款'));
  assert.ok(isSensitiveScreenText('Enter password'));
  assert.ok(isSensitiveScreenText('輸入驗證碼'));
  assert.ok(!isSensitiveScreenText('訂單詳情'));
  assert.ok(screenTapRefusal(el('e1', '•••', { password: true })).includes('密碼'));
  assert.ok(screenTapRefusal(el('e2', '立即付款')).includes('付款'));
  assert.ok(screenTapRefusal(el('e3', '送出', { enabled: false })).includes('停用'));
  assert.equal(screenTapRefusal(el('e4', '訂單詳情')), '');
  assert.ok(screenTapRefusal(null).includes('screen_read'));
});

check('screen: 依文字找元素（完全>開頭>包含，跳過密碼）', () => {
  const els = [
    el('e1', '我的訂單'),
    el('e2', '訂單'),
    el('e3', '訂單詳情'),
    el('e4', '訂單', { password: true }),
  ];
  assert.equal(findScreenElementByText(els, '訂單').id, 'e2');
  assert.equal(findScreenElementByText(els, '訂單詳').id, 'e3');
  assert.equal(findScreenElementByText(els, '的訂').id, 'e1');
  assert.equal(findScreenElementByText(els, '不存在'), null);
});

check('screen: 快照格式化 [eN]＋警告＋第三方提醒', () => {
  const text = formatScreenSnapshot({
    ok: true, enabled: true, package: 'com.example.shop', count: 3,
    elements: [
      el('e1', '訂單詳情', { left: 10, top: 20, right: 110, bottom: 70 }),
      el('e2', '•••', { password: true, className: 'EditText' }),
      el('e3', '確認付款'),
    ],
  });
  assert.ok(text.includes('目前畫面 App：com.example.shop'));
  assert.ok(text.includes('[e1] Button「訂單詳情」 @60,45 (可點)'));
  assert.ok(text.includes('(密碼欄位，不可點)'));
  assert.ok(text.includes('(敏感，不可點)'));
  assert.ok(text.includes('密碼欄位'));
  assert.ok(text.includes('第三方資料'));
});

check('registry: screen 工具旗標與意圖分組（detect_objects 已移除）', () => {
  assert.equal(getToolDef('detect_objects'), undefined);
  const read = getToolDef('screen_read');
  assert.ok(read && read.parallelReadonly && read.planAllowed);
  const tap = getToolDef('screen_tap');
  assert.ok(tap && tap.planBlockedWrite && !tap.parallelReadonly);
  assert.deepEqual(toolIntentGroups('screen_read'), ['life', 'system']);
  assert.deepEqual(toolIntentGroups('screen_tap'), ['life', 'system']);
  // 意圖關鍵字能載入對應組
  assert.ok(isToolLoaded('screen_tap', selectToolGroups({ kind: 'assistant', requirement: '幫我點目前畫面的訂單' })));
});

check('native 接線: manifest/MainActivity/bundle/版本', () => {
  const manifest = readFileSync(new URL('../android/app/src/main/AndroidManifest.xml', import.meta.url), 'utf8');
  assert.ok(manifest.includes('.ScreenAccessibilityService'));
  assert.ok(manifest.includes('BIND_ACCESSIBILITY_SERVICE'));
  assert.ok(manifest.includes('@xml/accessibility_service_config'));
  assert.ok(!manifest.includes('android.permission.CAMERA'));
  const main = readFileSync(new URL('../android/app/src/main/java/com/cubelv/aicompany/MainActivity.java', import.meta.url), 'utf8');
  assert.ok(main.indexOf('registerPlugin(ScreenPlugin.class)') < main.indexOf('super.onCreate'));
  const plugin = readFileSync(new URL('../android/app/src/main/java/com/cubelv/aicompany/LocalModelPlugin.java', import.meta.url), 'utf8');
  assert.ok(!plugin.includes('new BundleDef("yolo"'));
  assert.ok(!plugin.includes('public void detectObjects'));
  assert.ok(plugin.includes('staleYolo')); // 升級自動刪舊 YOLO 模型檔
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.version, '0.50.114');
  const gradle = readFileSync(new URL('../android/app/build.gradle', import.meta.url), 'utf8');
  assert.ok(gradle.includes('versionCode 220'));
  assert.ok(gradle.includes('versionName "0.50.114"'));
});

console.log(`\n${passed} passed`);
