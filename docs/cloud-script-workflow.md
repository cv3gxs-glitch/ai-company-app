# 雲端腳本 workflow（一次性設定）

App 的 CEO 工具 `run_cloud_script` 會把 Python／Bash／Node 腳本送到 GitHub Actions 上跑，
再把輸出拿回手機。它需要目標 repo 裡有一支 `.github/workflows/cloud-script.yml`。

這支 workflow 沒辦法由 App 自動建立（GitHub 限制），需要你在 GitHub 網頁貼上一次，約一分鐘：

1. 用瀏覽器打開目標 repo（預設是 CEO 目前的 repo，也可以在 App 設定頁「雲端腳本」卡片改），點上方「Actions」分頁。
2. 點「New workflow」，再點「set up a workflow yourself」。
3. 把檔名改成 `cloud-script.yml`（完整路徑 `.github/workflows/cloud-script.yml`）。
4. 把編輯器裡原本的內容全部刪掉，貼上下面的整份內容（App 設定頁「雲端腳本」卡片的「複製 workflow 內容」複製到的也是同一份）。
5. 點「Commit changes」存到預設分支（main）。workflow 必須在預設分支上，GitHub 才允許手動觸發。

完成後，在 App 設定頁按「檢查設定」確認就緒，CEO 就能用 `run_cloud_script` 跑腳本。

## 安全設計

- 腳本以 base64 經 `workflow_dispatch` inputs 傳遞，workflow 裡只用 env 變數接 inputs，不做 shell 字串拼接。
- `language` 是 choice 型別，只允許 python／bash／node。
- 雙層逾時：job `timeout-minutes: 15`，腳本本身再用 `timeout` 指令限制（預設 300 秒，上限 840 秒）。
- `permissions` 只有 `contents: read`，不使用任何 repo secrets；腳本裡不要放金鑰或 token。
- 輸出存成 artifact（保留 7 天），App 取回後會遮蔽疑似金鑰並截斷顯示。
- 私有 repo 會消耗 GitHub Actions 免費分鐘數；公開 repo 的標準 runner 免費。

## workflow 內容（.github/workflows/cloud-script.yml）

```yaml
name: Cloud Script
run-name: Cloud script ${{ inputs.run_name }}

on:
  workflow_dispatch:
    inputs:
      language:
        description: Script language
        required: true
        type: choice
        options:
          - python
          - bash
          - node
      script_b64:
        description: Script content (base64)
        required: true
        type: string
      timeout_seconds:
        description: Script timeout in seconds
        required: false
        default: "300"
        type: string
      run_name:
        description: Run label from the app
        required: false
        default: ""
        type: string

permissions:
  contents: read

jobs:
  run:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - name: Run script
        env:
          LANGUAGE: ${{ inputs.language }}
          SCRIPT_B64: ${{ inputs.script_b64 }}
          TIMEOUT_SECONDS: ${{ inputs.timeout_seconds }}
        run: |
          set +e
          mkdir -p cloud-script-out
          case "$TIMEOUT_SECONDS" in
            ''|*[!0-9]*) TIMEOUT_SECONDS=300 ;;
          esac
          if [ "$TIMEOUT_SECONDS" -gt 840 ]; then TIMEOUT_SECONDS=840; fi
          if [ "$TIMEOUT_SECONDS" -lt 1 ]; then TIMEOUT_SECONDS=300; fi
          printf '%s' "$SCRIPT_B64" | base64 -d > cloud-script-out/script.txt
          case "$LANGUAGE" in
            python) cp cloud-script-out/script.txt cloud-script-out/script.py; CMD="python3 cloud-script-out/script.py" ;;
            node) cp cloud-script-out/script.txt cloud-script-out/script.js; CMD="node cloud-script-out/script.js" ;;
            *) cp cloud-script-out/script.txt cloud-script-out/script.sh; CMD="bash cloud-script-out/script.sh" ;;
          esac
          echo "===== CLOUD SCRIPT OUTPUT START ====="
          timeout --signal=TERM "${TIMEOUT_SECONDS}s" $CMD 2>&1 | tee cloud-script-out/output.raw.txt
          CODE=${PIPESTATUS[0]}
          echo "===== CLOUD SCRIPT OUTPUT END (exit $CODE) ====="
          head -c 1048576 cloud-script-out/output.raw.txt > cloud-script-out/output.txt
          rm -f cloud-script-out/output.raw.txt
          echo "$CODE" > cloud-script-out/exit-code.txt
          exit "$CODE"
      - name: Upload output
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: cloud-script-output
          path: cloud-script-out/
          retention-days: 7
          if-no-files-found: ignore
```
