// androidTemplate 契約測試（v0.50.91）：PROJ 與檔案佈局一致、workflow 安全護欄
import assert from 'node:assert/strict';
import { singleFileProject, workflowYml, zipProjectFiles } from '../src/lib/androidTemplate.ts';
let passed=0; const check=(n,f)=>{f();passed++;console.log('ok -',n)};
check('單檔模式 gradle 在根目錄且 PROJ="."',()=>{
  const f=singleFileProject({name:'測試',lang:'kotlin'});
  assert.ok(f['settings.gradle.kts']&&f['app/build.gradle.kts']);
  assert.ok(!Object.keys(f).some(k=>k.startsWith('android/')));
  assert.ok(workflowYml().includes('PROJ="."'));
  assert.ok(!workflowYml().includes('PROJ="android"'));
  assert.ok(f['README.md'].includes('app/src/main/java'));
  assert.ok(!f['README.md'].includes('android/app/src'));
});
check('workflow 護欄：concurrency/穿越/versionCode單調/release存在/APK精確',()=>{
  const y=workflowYml();
  for(const s of ['concurrency:','cancel-in-progress: false','unzip -Z1','find src_project -type l',
    'date -u +%s','GITHUB_RUN_ATTEMPT','gh release view','--clobber',
    'build/outputs/apk/release/*.apk','APKS[@]']) assert.ok(y.includes(s),s);
  assert.ok(!y.includes('-PversionCode=${GITHUB_RUN_NUMBER}'));
});
check('zip 模式只有 workflow/readme/gitignore',()=>{
  assert.deepEqual(Object.keys(zipProjectFiles('x')).sort(),['.github/workflows/build.yml','.gitignore','README.md']);
});
console.log(`\n${passed} passed`);
