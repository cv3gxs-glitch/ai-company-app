// 批次4（v0.50.91）純邏輯測試
import assert from 'node:assert/strict';
import { scanSecrets, redactSecretText } from '../src/lib/secretPatterns.ts';
import { isPrivateHost, isSensitiveFieldMeta, formatSnapshot, validateBrowseUrl } from '../src/lib/ceoBrowserCore.ts';
import { candidateUrlInSource, mergeCandidates, normalizeCandidate, rootDomain, sanitizeRegistry, senderMatchesCandidate } from '../src/lib/providerScoutCore.ts';
import { classifyBuildError } from '../src/lib/buildLog.ts';
import { readFileSync } from 'node:fs';
const CLOUD_SCRIPT_WORKFLOW_YAML = readFileSync(new URL('../src/lib/cloudScript.ts', import.meta.url),'utf8');
let passed=0; const check=(n,f)=>{f();passed++;console.log('ok -',n)};
check('secret scan 擋寫死金鑰、放行 env',()=>{
  assert.ok(scanSecrets('k="sk-abcdefgh12345678"').length);
  assert.equal(scanSecrets('k=process.env.API_KEY').length,0);
  assert.ok(!redactSecretText('Authorization: Bearer abcdefghijklmnop').text.includes('abcdefghijklmnop'));
});
check('cloud workflow timeout -k + artifact 不含腳本',()=>{
  assert.ok(CLOUD_SCRIPT_WORKFLOW_YAML.includes('timeout -k 10s'));
  assert.ok(!CLOUD_SCRIPT_WORKFLOW_YAML.includes('path: cloud-script-out/\n'));
  assert.ok(CLOUD_SCRIPT_WORKFLOW_YAML.includes('cloud-script-out/output.txt'));
});
check('private IP/localhost 阻擋',()=>{
  for(const u of ['https://localhost/x','https://127.0.0.1/','https://192.168.1.1/','https://10.0.0.5/','https://[::1]/','https://foo.local/'])
    assert.equal(validateBrowseUrl(u).ok,false,u);
  assert.equal(validateBrowseUrl('https://example.com/').ok,true);
  assert.equal(isPrivateHost('8.8.8.8'),false);
});
check('敏感欄位 label/OTP/PIN/IBAN/ID/exp',()=>{
  for(const m of [{label:'OTP 驗證碼'},{name:'pin'},{label:'IBAN'},{label:'身分證字號'},{name:'card_exp'},{autocomplete:'one-time-code'},{label:'銀行帳號'}])
    assert.equal(isSensitiveFieldMeta(m),true,JSON.stringify(m));
  assert.equal(isSensitiveFieldMeta({name:'shipping_address'}),false);
});
check('snapshot 遮蔽值與正文金鑰',()=>{
  const out=formatSnapshot({url:'https://x.test/?key=secret123456',title:'t',text:'token=abcdefgh12345678 hello',
    elements:[{id:'e1',tag:'input',type:'text',text:'q',value:'myvalue',formIndex:-1}],forms:[],
    hasPassword:false,hasPayment:false,captcha:{detected:false,kind:''},readyState:'complete',scrollY:0,scrollHeight:0,innerHeight:800});
  assert.ok(!out.includes('myvalue')&&!out.includes('abcdefgh12345678')&&!out.includes('secret123456'));
});
check('scout https/public suffix/來源/寄件網域/不淘汰/卡住',()=>{
  assert.equal(normalizeCandidate({name:'X',signupUrl:'http://x.ai'},'t',1),null);
  assert.equal(rootDomain('foo.github.io'),'foo.github.io');
  assert.equal(rootDomain('api.example.co.uk'),'example.co.uk');
  assert.equal(candidateUrlInSource('https://foo.ai/signup','see foo.ai here'),true);
  assert.equal(candidateUrlInSource('https://bar.ai/','see foo.ai'),false);
  assert.equal(senderMatchesCandidate('noreply@mail.foo.ai',{host:'foo.ai',signupUrl:'https://foo.ai'}),true);
  assert.equal(senderMatchesCandidate('noreply@evil.com',{host:'foo.ai',signupUrl:'https://foo.ai'}),false);
  const now=Date.now();
  const stuck=sanitizeRegistry([{id:'1',name:'Foo',host:'foo.ai',signupUrl:'https://foo.ai',endpoint:'https://api.foo.ai/v1',freeQuota:'',creditCardRequired:false,openAiCompatible:true,notableModels:['llama'],score:1,status:'registering',source:'t',discoveredAt:now-9999999,updatedAt:now-31*60000}],now);
  assert.equal(stuck[0].status,'failed');
});
check('build error 分類',()=>{
  assert.equal(classifyBuildError('spending limit reached'),'billing');
  assert.equal(classifyBuildError('e: file.kt error: unresolved'),'code');
});
console.log(`\n${passed} passed`);
