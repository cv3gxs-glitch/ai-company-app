# 雲端腳本 workflow（自動開通）

App 的 CEO 工具 `run_cloud_script` 會把 Python／Bash／Node 腳本送到 GitHub Actions 上跑，
再把輸出拿回手機。

## 自動開通（預設，不用手動）

CEO 用的是你自己的 GitHub token（權限完整）。第一次使用雲端腳本、或在設定頁
CEO 分頁「雲端腳本」卡片按「自動開通／檢查」時，App 會自動：

1. 建立專用公開 repo（預設 `ai-company-cloud`，名稱被無關內容占用會自動加 `-2`、`-3`）。
2. 用 Contents API 把 `.github/workflows/cloud-script.yml` 寫進去。
3. 驗證 workflow 可觸發，並把 repo 存進設定。

公開 repo 的 Actions 分鐘無限，不碰主 repo、不用切公開／私有。
既有專用 repo 若是私有的，App 會自動切成公開。

Token 權限需求：classic token 勾 `repo` + `workflow`；fine-grained token 把
Administration／Contents／Workflows／Actions 設為 Read and write。

## 手動備援（token 缺 workflow 權限時）

1. 用瀏覽器打開目標 repo，點上方「Actions」分頁。
2. 點「New workflow」，再點「set up a workflow yourself」。
3. 檔名改成 `cloud-script.yml`（完整路徑 `.github/workflows/cloud-script.yml`）。
4. 刪掉編輯器原內容，貼上下面的整份內容（設定頁「複製 workflow 內容」也是同一份）。
5. 點「Commit changes」存到預設分支（main）。

## 安全設計

- 腳本以 base64 經 `workflow_dispatch` inputs 傳遞，只用 env 變數接 inputs。
- `language` 是 choice 型別，只允許 python／bash／node。
- 雙層逾時：job `timeout-minutes: 15`，腳本本身預設 300 秒、上限 840 秒。
- `permissions` 只有 `contents: read`，不使用任何 repo secrets；腳本裡不要放金鑰。
- 輸出存成 artifact（保留 7 天），App 取回後遮蔽疑似金鑰並截斷。

## workflow 內容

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
