/**
 * 編譯分頁用的專案模板：
 * - 貼一段程式碼 → 套標準 Android 專案骨架（Kotlin / Java）
 * - 上傳整包 zip → 原樣放進 repo，由 workflow 解壓編譯
 * - 產生一鍵腳本（Bash / PowerShell / Python）在電腦上生出同樣的資料夾
 *
 * 專案都帶同一份 GitHub Actions 設定：簽章金鑰只放該 repo 的 GitHub Secrets＋版本號自動遞增，
 * 所以同一個 App 的新版可以直接覆蓋安裝、資料保留；金鑰與密碼絕不進版控。
 */

export interface ProjectFiles {
  [path: string]: string;
}

/** 名稱轉成穩定的短代號（同名永遠同代號，才能沿用同一個 repo 覆蓋更新） */
export function fnv6(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36).padStart(6, '0').slice(0, 6);
}

/** GitHub repo 名稱：只留英數與減號 */
export function appSlug(name: string): string {
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return (ascii || 'app') + '-' + fnv6(name);
}

/** Android 套件名稱：固定、可用在 Java/Kotlin 路徑 */
export function pkgFor(name: string): string {
  return 'com.apkfarm.a' + fnv6(name);
}

function xml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 使用者貼的程式碼：換成固定 package，沒有 package 就補上 */
function normalizeCode(code: string, pkg: string, lang: 'kotlin' | 'java'): string {
  const body = code.replace(/\r\n/g, '\n').trim();
  const semi = lang === 'java' ? ';' : '';
  const re = /^\s*package\s+[\w.]+\s*;?/m;
  if (re.test(body)) {
    return body.replace(re, 'package ' + pkg + semi).trim() + '\n';
  }
  return 'package ' + pkg + semi + '\n\n' + body + '\n';
}

const DEFAULT_KT = `package __PKG__

import android.os.Bundle
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity

class MainActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        findViewById<TextView>(R.id.text).text = getString(R.string.app_name) + "\\n\\n編譯成功！"
    }
}
`;

const DEFAULT_JAVA = `package __PKG__;

import android.os.Bundle;
import android.widget.TextView;
import androidx.appcompat.app.AppCompatActivity;

public class MainActivity extends AppCompatActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);
        TextView tv = findViewById(R.id.text);
        tv.setText(getString(R.string.app_name) + "\\n\\n編譯成功！");
    }
}
`;

/** GitHub Actions：固定簽章、版本號遞增、編譯後發 release */
export function workflowYml(): string {
  return `name: build-apk
on:
  push:
    branches: [main]
  workflow_dispatch:
permissions:
  contents: write
concurrency:
  group: build-apk
  cancel-in-progress: false
jobs:
  build:
    if: "!contains(github.event.head_commit.message, '[skip ci]')"
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: '17'
      - name: 安裝 Gradle
        run: |
          curl -sSL -o /tmp/gradle.zip https://services.gradle.org/distributions/gradle-8.7-bin.zip
          unzip -q /tmp/gradle.zip -d /tmp
          echo "/tmp/gradle-8.7/bin" >> "$GITHUB_PATH"
      - name: 還原簽章金鑰（GitHub Secrets）
        env:
          ANDROID_KEYSTORE_BASE64: \${{ secrets.ANDROID_KEYSTORE_BASE64 }}
          ANDROID_KEYSTORE_PASSWORD: \${{ secrets.ANDROID_KEYSTORE_PASSWORD }}
          ANDROID_KEY_ALIAS: \${{ secrets.ANDROID_KEY_ALIAS }}
          ANDROID_KEY_PASSWORD: \${{ secrets.ANDROID_KEY_PASSWORD }}
        run: |
          missing=""
          [ -n "$ANDROID_KEYSTORE_BASE64" ] || missing="$missing ANDROID_KEYSTORE_BASE64"
          [ -n "$ANDROID_KEYSTORE_PASSWORD" ] || missing="$missing ANDROID_KEYSTORE_PASSWORD"
          [ -n "$ANDROID_KEY_ALIAS" ] || missing="$missing ANDROID_KEY_ALIAS"
          [ -n "$ANDROID_KEY_PASSWORD" ] || missing="$missing ANDROID_KEY_PASSWORD"
          if [ -n "$missing" ]; then
            echo "::error::缺少 GitHub Secrets:$missing（請先在 repo 的 Settings > Secrets and variables > Actions 新增，說明見 README）"
            exit 1
          fi
          mkdir -p keystore
          printf '%s' "$ANDROID_KEYSTORE_BASE64" | base64 --decode > keystore/app.p12
          if [ ! -s keystore/app.p12 ]; then
            echo "::error::ANDROID_KEYSTORE_BASE64 解碼後是空檔，請確認 secret 內容是 keystore 檔案的 base64"
            exit 1
          fi
          echo "ANDROID_KEYSTORE_PATH=$GITHUB_WORKSPACE/keystore/app.p12" >> "$GITHUB_ENV"
      - name: 決定專案目錄
        run: |
          if [ -f project.zip ]; then
            rm -rf src_project && mkdir src_project
            if unzip -Z1 project.zip | grep -Eq '(^/|(^|/)\.\.(/|$))'; then
              echo "::error::project.zip 含不安全路徑（絕對路徑或 ..），已拒絕解壓"; exit 1
            fi
            unzip -q project.zip -d src_project
            if [ -n "$(find src_project -type l -print -quit)" ]; then
              echo "::error::project.zip 含 symlink，已拒絕"; exit 1
            fi
            PROJ=$(find src_project -maxdepth 5 -name "settings.gradle*" -printf '%h\\n' | head -1)
            if [ -z "$PROJ" ]; then PROJ="src_project"; fi
          else
            PROJ="."
          fi
          echo "PROJECT_DIR=$PROJ" >> "$GITHUB_ENV"
      - name: 編譯
        env:
          ANDROID_KEYSTORE_PASSWORD: \${{ secrets.ANDROID_KEYSTORE_PASSWORD }}
          ANDROID_KEY_ALIAS: \${{ secrets.ANDROID_KEY_ALIAS }}
          ANDROID_KEY_PASSWORD: \${{ secrets.ANDROID_KEY_PASSWORD }}
        run: |
          cd "$PROJECT_DIR"
          VC=$(( $(date -u +%s) / 60 * 10 + \${GITHUB_RUN_ATTEMPT} ))
          echo "versionCode=$VC"
          if [ -f gradlew ]; then
            chmod +x gradlew
            ./gradlew assembleRelease --no-daemon -PversionCode="$VC"
          else
            gradle assembleRelease --no-daemon -PversionCode="$VC"
          fi
      - name: 發布 APK
        env:
          GH_TOKEN: \${{ github.token }}
        run: |
          mapfile -t APKS < <(find "$PROJECT_DIR" -path "*/build/outputs/apk/release/*.apk" -type f | sort)
          if [ "\${#APKS[@]}" -ne 1 ]; then echo "::error::預期恰好一個 release APK，實際 \${#APKS[@]} 個"; exit 1; fi
          APK="\${APKS[0]}"
          TAG="build-\${GITHUB_RUN_NUMBER}"
          if gh release view "$TAG" >/dev/null 2>&1; then
            gh release upload "$TAG" "$APK" --clobber
          else
            gh release create "$TAG" "$APK" --title "$TAG" --notes "自動編譯的 APK"
          fi
`;
}

function gradleFiles(pkg: string): ProjectFiles {
  return {
    'settings.gradle.kts': `pluginManagement {
    repositories { google(); mavenCentral(); gradlePluginPortal() }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories { google(); mavenCentral() }
}
rootProject.name = "ApkFarmApp"
include(":app")
`,
    'build.gradle.kts': `plugins {
    id("com.android.application") version "8.2.2" apply false
    id("org.jetbrains.kotlin.android") version "1.9.22" apply false
}
`,
    'gradle.properties': `org.gradle.jvmargs=-Xmx2048m -Dfile.encoding=UTF-8
android.useAndroidX=true
android.nonTransitiveRClass=true
`,
    'app/build.gradle.kts': `plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "${pkg}"
    compileSdk = 34

    defaultConfig {
        applicationId = "${pkg}"
        minSdk = 24
        targetSdk = 34
        versionCode = (project.findProperty("versionCode") as String?)?.toIntOrNull() ?: 1
        versionName = "1.0." + versionCode
    }

    signingConfigs {
        create("release") {
            // 簽章只從環境變數讀（CI 由 GitHub Secrets 注入），缺失就直接失敗
            val missingSigningEnv = listOf(
                "ANDROID_KEYSTORE_PASSWORD",
                "ANDROID_KEY_ALIAS",
                "ANDROID_KEY_PASSWORD",
            ).filter { System.getenv(it).isNullOrEmpty() }
            if (missingSigningEnv.isNotEmpty()) {
                throw GradleException(
                    "缺少簽章環境變數：" + missingSigningEnv.joinToString(", ") +
                        "（請在 GitHub Secrets 設定 ANDROID_KEYSTORE_BASE64 / ANDROID_KEYSTORE_PASSWORD / ANDROID_KEY_ALIAS / ANDROID_KEY_PASSWORD）",
                )
            }
            val keystoreFile = file(System.getenv("ANDROID_KEYSTORE_PATH") ?: "keystore/app.p12")
            if (!keystoreFile.exists()) {
                throw GradleException("找不到簽章金鑰檔：" + keystoreFile.path)
            }
            storeFile = keystoreFile
            storeType = "PKCS12"
            storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
            keyAlias = System.getenv("ANDROID_KEY_ALIAS")
            keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
        }
    }

    buildTypes {
        debug {
            signingConfig = signingConfigs.getByName("release")
        }
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    buildFeatures {
        compose = true
    }
    composeOptions {
        kotlinCompilerExtensionVersion = "1.5.10"
    }
}

dependencies {
    implementation("androidx.appcompat:appcompat:1.6.1")
    implementation("com.google.android.material:material:1.11.0")
    implementation("androidx.constraintlayout:constraintlayout:2.1.4")
    implementation(platform("androidx.compose:compose-bom:2024.05.00"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.activity:activity-compose:1.8.2")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.7.0")
    debugImplementation("androidx.compose.ui:ui-tooling")
}
`,
    'app/src/main/AndroidManifest.xml': `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <application
        android:allowBackup="true"
        android:label="@string/app_name"
        android:supportsRtl="true"
        android:theme="@style/Theme.ApkFarm">
        <activity
            android:name=".MainActivity"
            android:exported="true">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
    </application>
</manifest>
`,
    'app/src/main/res/layout/activity_main.xml': `<?xml version="1.0" encoding="utf-8"?>
<LinearLayout xmlns:android="http://schemas.android.com/apk/res/android"
    android:layout_width="match_parent"
    android:layout_height="match_parent"
    android:gravity="center"
    android:orientation="vertical"
    android:padding="24dp">
    <TextView
        android:id="@+id/text"
        android:layout_width="wrap_content"
        android:layout_height="wrap_content"
        android:textSize="18sp" />
</LinearLayout>
`,
    'app/src/main/res/values/themes.xml': `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <style name="Theme.ApkFarm" parent="Theme.Material3.DayNight.NoActionBar" />
</resources>
`,
  };
}

/** 單檔模式：使用者貼一段程式碼，套上完整 Android 專案 */
export function singleFileProject(opts: {
  name: string;
  lang: 'kotlin' | 'java';
  code?: string;
}): ProjectFiles {
  const pkg = pkgFor(opts.name);
  const files = gradleFiles(pkg);
  const code = (opts.code || '').trim();
  if (opts.lang === 'java') {
    const src = code
      ? normalizeCode(code, pkg, 'java')
      : DEFAULT_JAVA.replace('__PKG__', pkg);
    files['app/src/main/java/' + pkg.replace(/\./g, '/') + '/MainActivity.java'] = src;
  } else {
    const src = code
      ? normalizeCode(code, pkg, 'kotlin')
      : DEFAULT_KT.replace('__PKG__', pkg);
    files['app/src/main/java/' + pkg.replace(/\./g, '/') + '/MainActivity.kt'] = src;
  }
  files['app/src/main/res/values/strings.xml'] = `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <string name="app_name">${xml(opts.name)}</string>
</resources>
`;
  files['.github/workflows/build.yml'] = workflowYml();
  files['.gitignore'] = '# 簽章金鑰只放 GitHub Secrets，絕不進版控\n*.jks\n*.keystore\n*.p12\nkeystore/\n';
  files['README.md'] = readme(opts.name, 'single');
  return files;
}

/** 整包模式：上傳的 zip 原樣放進 repo，workflow 解壓後編譯 */
export function zipProjectFiles(name: string): ProjectFiles {
  return {
    '.github/workflows/build.yml': workflowYml(),
    '.gitignore': '# 簽章金鑰只放 GitHub Secrets，絕不進版控\n*.jks\n*.keystore\n*.p12\nkeystore/\n',
    'README.md': readme(name, 'zip'),
  };
}

function readme(name: string, mode: 'single' | 'zip'): string {
  return `# ${name}

這個專案由「AI 智能公司 App → 編譯」自動建立。

- 編譯方式：推上 main 或手動跑 GitHub Actions 的 build-apk
- 編好的 APK 在 Releases 的 \`build-<次數>\`
- 固定簽章：金鑰只放 GitHub Secrets，不進 repo → 新版本可直接覆蓋安裝
- **第一次編譯前必須先設定 Secrets**：到 repo 的 Settings → Secrets and variables → Actions，新增以下四個，缺任何一個編譯會直接失敗並提示缺哪個：
  - \`ANDROID_KEYSTORE_BASE64\`：你自己的 keystore（.p12）檔案轉成 base64 的內容
  - \`ANDROID_KEYSTORE_PASSWORD\`：keystore 密碼
  - \`ANDROID_KEY_ALIAS\`：金鑰別名
  - \`ANDROID_KEY_PASSWORD\`：金鑰密碼
- keystore 請在本機產生並自己保管備份，不要 commit 進 repo；換金鑰後舊版 App 需先移除才能安裝新版
${
  mode === 'zip'
    ? '- 專案原始碼在 `project.zip`，編譯時會自動解壓'
    : '- 主程式在 `app/src/main/java/.../MainActivity.*`（專案根目錄就是 gradle 根目錄），直接改這個檔再推即可'
}
`;
}

// ---------------------------------------------------------------- 一鍵腳本

function shQuote(text: string): string {
  return "'" + text.replace(/'/g, `'\\''`) + "'";
}

function psQuote(text: string): string {
  return "'" + text.replace(/'/g, "''") + "'";
}

/** 把檔案清單變成 Bash 腳本 */
export function bashScript(name: string, files: ProjectFiles): string {
  const dir = appSlug(name);
  const lines: string[] = [
    '#!/usr/bin/env bash',
    'set -e',
    '# 一鍵建立「' + name + '」Android 專案：執行後會生出整個資料夾再推上 GitHub',
    'APP_DIR=' + shQuote(dir),
    'mkdir -p "$APP_DIR"',
    'cd "$APP_DIR"',
    '',
  ];
  for (const [path, content] of Object.entries(files)) {
    const slash = path.lastIndexOf('/');
    if (slash > 0) lines.push('mkdir -p ' + shQuote(path.slice(0, slash)));
    lines.push('cat > ' + shQuote(path) + " <<'APKFARM_EOF'");
    lines.push(content.replace(/\n$/, ''));
    lines.push('APKFARM_EOF');
    lines.push('');
  }
  lines.push(
    'git init -b main',
    'git add .',
    'git commit -m "初次建立"',
    '',
    'echo ""',
    'echo "✅ 專案已建好在「$APP_DIR」資料夾。"',
    'echo "接下來二選一："',
    'echo "  1) 已裝 GitHub CLI：gh repo create ' + dir + ' --public --source=. --push"',
    'echo "  2) 手動：先在 GitHub 建一個叫 ' + dir + ' 的 repo，再執行："',
    'echo "     git remote add origin https://github.com/你的帳號/' + dir + '.git && git push -u origin main"',
    '',
  );
  return lines.join('\n');
}

/** 把檔案清單變成 PowerShell 腳本 */
export function powershellScript(name: string, files: ProjectFiles): string {
  const dir = appSlug(name);
  const lines: string[] = [
    '# 一鍵建立「' + name + '」Android 專案：執行後會生出整個資料夾再推上 GitHub',
    '$ErrorActionPreference = "Stop"',
    '$AppDir = ' + psQuote(dir),
    'New-Item -ItemType Directory -Force -Path $AppDir | Out-Null',
    'Set-Location $AppDir',
    '',
  ];
  for (const [path, content] of Object.entries(files)) {
    const winPath = path.replace(/\//g, '\\');
    const slash = winPath.lastIndexOf('\\');
    if (slash > 0) {
      lines.push('New-Item -ItemType Directory -Force -Path ' + psQuote(winPath.slice(0, slash)) + ' | Out-Null');
    }
    lines.push('@\'');
    lines.push(content.replace(/\n$/, ''));
    lines.push('\'@ | Set-Content -Encoding UTF8 ' + psQuote(winPath));
    lines.push('');
  }
  lines.push(
    'git init -b main',
    'git add .',
    'git commit -m "初次建立"',
    '',
    'Write-Host ""',
    'Write-Host "✅ 專案已建好在 $AppDir 資料夾。"',
    'Write-Host "接下來二選一："',
    'Write-Host "  1) 已裝 GitHub CLI：gh repo create ' + dir + ' --public --source=. --push"',
    'Write-Host "  2) 手動：先在 GitHub 建一個叫 ' + dir + ' 的 repo，再執行："',
    'Write-Host "     git remote add origin https://github.com/你的帳號/' + dir + '.git; git push -u origin main"',
    '',
  );
  return lines.join('\n');
}

/** 把檔案清單變成 Python 腳本（跨平台） */
export function pythonScript(name: string, files: ProjectFiles): string {
  const dir = appSlug(name);
  const lines: string[] = [
    '# 一鍵建立「' + name + '」Android 專案：執行後會生出整個資料夾再推上 GitHub',
    'import os, subprocess, sys',
    'APP_DIR = ' + JSON.stringify(dir),
    'os.makedirs(APP_DIR, exist_ok=True)',
    'os.chdir(APP_DIR)',
    '',
    'FILES = {}',
  ];
  for (const [path, content] of Object.entries(files)) {
    lines.push('FILES[' + JSON.stringify(path) + '] = ' + JSON.stringify(content) + '');
  }
  lines.push(
    '',
    'for path, content in FILES.items():',
    '    folder = os.path.dirname(path)',
    '    if folder:',
    '        os.makedirs(folder, exist_ok=True)',
    '    with open(path, "w", encoding="utf-8", newline="\\n") as f:',
    '        f.write(content)',
    '',
    'subprocess.run(["git", "init", "-b", "main"], check=False)',
    'subprocess.run(["git", "add", "."], check=False)',
    'subprocess.run(["git", "commit", "-m", "初次建立"], check=False)',
    '',
    'print("")',
    'print("✅ 專案已建好在 " + APP_DIR + " 資料夾。")',
    'print("接下來二選一：")',
    'print("  1) 已裝 GitHub CLI：gh repo create ' + dir + ' --public --source=. --push")',
    'print("  2) 手動：先在 GitHub 建一個叫 ' + dir + ' 的 repo，再執行：")',
    'print("     git remote add origin https://github.com/你的帳號/' + dir + '.git && git push -u origin main")',
    '',
  );
  return lines.join('\n');
}

export function scriptFor(
  lang: 'bash' | 'powershell' | 'python',
  name: string,
  files: ProjectFiles,
): string {
  if (lang === 'powershell') return powershellScript(name, files);
  if (lang === 'python') return pythonScript(name, files);
  return bashScript(name, files);
}
