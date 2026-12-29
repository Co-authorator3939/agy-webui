# AGY WebUI 0.15.0

**從 0.14.x 升級前請先備份。** 請在新目錄安裝並按照[升級指南](UPGRADE_V014.md)匯入。舊程式保留在 [0.14 分支](https://github.com/saltfish-OuO/agy-webui/tree/release/v0.14)。

[English](README.md) · [操作指南](DAILY_GUIDE.md) · [升級與回復](UPGRADE_V014.md)

在瀏覽器中使用本機的 AGY、Codex CLI 或相容 OpenAI 介面的本地模型。支援聊天、圖文附件、工作區、排隊與插話、用量分析、提醒、早報和社群雷達。介面為繁體中文。

**安裝提醒**　請解壓到新目錄，先讀[變更紀錄](CHANGELOG.md)和[隱私說明](SECURITY.md)。桌面版可查看 AGY 子代理步驟、封存與分類對話、把訊息釘選成 Markdown、瀏覽本機技能及跨對話移動草稿卡片。重整分頁會清空暫存區。

**隱私變更**　聯網查證須確認。從清單移除對話會清除這串已存的釘選原文，請先下載或改用封存。轉發檔改放 Git 忽略的附件目錄。舊版副本請另行檢查。跨機傳送模型金鑰須使用 HTTPS。

**Codex 帳號。** 桌面側欄會查詢 CLI 登入信箱與額度。分享畫面前可按眼睛遮住信箱與工作區路徑。切換帳號後請按 ↻ 核對，等任務結束後重啟工作台，避免既有程序沿用舊登入。[操作說明](DAILY_GUIDE.md)

**保留原本的 0.14。** 新版獨立解壓，仍會沿用目前使用者的 CLI 帳號和原生對話。請勿同時用兩版操作同一串對話，或啟用重複的排程。建議先用空白工作區建立測試對話。

## Windows 第一次使用

1. 安裝 Python 3.10 以上，建議 3.12。準備至少一個已登入的 `agy` 或 `codex` 命令，或一個本地模型服務。這些工具需另行安裝。只看介面可以先跳過引擎設定。
2. 解壓到有寫入權限的獨立資料夾。新安裝請備份程式目錄內的 `data` 和 `workspaces`。曾使用第一版預覽時，請一併備份程式目錄旁原有的 `workspaces`。舊版使用者可先按[升級說明](UPGRADE_V014.md)預覽可匯入項目。
3. 雙擊 `start_webui.bat`，保留終端機視窗。若未自動開啟，造訪 [本機工作台](http://127.0.0.1:7865/)。若連接埠被占用，可在解壓目錄執行 `.\start_webui.bat --port 17865`。
4. 在「設定」確認系統找到對應的 CLI，或填入本地服務的 API 位址（含 /v1）。點「開新對話」，先以預設權限傳送測試訊息。雲端對話會使用該服務的帳號額度。
5. 結束工作前先確認佇列已清空，再回到終端機按 Ctrl+C。關閉瀏覽器不會停止後端或排程。

## 選擇引擎

桌面工作台只用 Python 標準函式庫，前端資源已內附。啟動工作台不需要 pip、Node.js 或 npm。手機配對和各引擎另有需求。

- 使用 [Google Antigravity CLI](https://antigravity.google/docs/getting-started/?app=antigravity&tab=cli) 或 [OpenAI Codex CLI](https://developers.openai.com/codex/cli/) 時，依官方步驟安裝及登入，重開終端機，執行 `agy --version` 或 `codex --version`。確認有版本號後再啟動工作台。
- 沒裝 CLI 也能聊天。先啟動已載入模型的本機服務，在「設定」填寫相容 API 位址，例如 Ollama 的 `http://127.0.0.1:11434/v1` 或 LM Studio 的 `http://127.0.0.1:1234/v1`，按「連線並儲存」。首次請用 Thinking 的 Default 測試。
- 本地模型僅接受本機或私人區網，直連且不跟隨重新導向。更換服務前先清空佇列，既有對話後續會把部分歷史傳給新服務。預設略過工作區規則。思考檔位、金鑰和代理見[操作指南](DAILY_GUIDE.md)。

若 Windows 選錯 Python，可在 PowerShell 設定 `$env:AGY_PYTHON = "C:\Python312\python.exe"`，請換成實際路徑。Linux 或 macOS 可嘗試 `sh start_webui.sh`，完整桌面整合尚待驗證。


### 安裝一個 CLI 就能試用

選擇 [Google Antigravity CLI](https://antigravity.google/docs/getting-started/?app=antigravity&tab=cli) 或 [OpenAI Codex CLI](https://developers.openai.com/codex/cli/)。只使用本地模型可跳過本節。以下範例從官方網站下載，請在空白資料夾執行所選工具的步驟，先檢閱腳本，確認來源及內容後再執行。若公司政策限制腳本，請依管理員指引安裝。

**Windows PowerShell** 可選用下方其中一組。Codex 另見 [Windows 部署文件](https://learn.chatgpt.com/docs/enterprise/windows-deployment)。

```powershell
# AGY
Invoke-WebRequest -UseBasicParsing -Uri https://antigravity.google/cli/install.ps1 -OutFile .\agy-install.ps1
notepad .\agy-install.ps1
# 確認後再執行
.\agy-install.ps1
```

```powershell
# Codex
Invoke-WebRequest -UseBasicParsing -Uri https://chatgpt.com/codex/install.ps1 -OutFile .\codex-install.ps1
notepad .\codex-install.ps1
# 確認後再執行
.\codex-install.ps1
```

**Linux 或 macOS** 可在終端機選用一組。

```sh
# AGY
curl -fsSL https://antigravity.google/cli/install.sh -o agy-install.sh
less agy-install.sh
bash agy-install.sh
```

```sh
# Codex
curl -fsSL https://chatgpt.com/codex/install.sh -o codex-install.sh
less codex-install.sh
sh codex-install.sh
```

**關閉再重開終端機**，依序執行所選的那一列，跟著官方登入流程完成授權。

| 引擎 | 確認安裝 | 登入 | 核對登入 |
|---|---|---|---|
| AGY | `agy --version` | `agy login` | `agy login --status` |
| Codex | `codex --version` | `codex login` | `codex login status` |

若找不到指令，Windows 執行 `where.exe agy` 或 `where.exe codex`，其他平台執行 `command -v agy` 或 `command -v codex`。無結果時請依安裝器提示更新 PATH，重開終端機及工作台。Windows 若 npm 的 PowerShell 啟動檔被擋，可在命令提示字元試 `codex.cmd --version`。看到版本號後仍無法對話，先核對登入與帳號額度，再從新對話送出「請只回覆 OK」。

### 重啟與附件

在原安裝目錄執行 `.\start_webui.bat --restart` 或 `sh start_webui.sh --restart`。若曾指定 `--port`，請帶入同一個埠號。先完成工作、清空佇列、關閉手機入口。舊預覽版請用 Ctrl+C 手動停止。桌面 AGY、Codex 的「原檔路徑」每檔上限 500 MiB，內嵌圖文訊息合計 16 MiB。詳見[操作指南](DAILY_GUIDE.md)與[安全說明](SECURITY.md)。

## 從 0.14 過來要注意什麼

- 可匯入符合格式的 AGY、Codex 對話名稱、封存、置頂、工作區內排序、表情和可核對的訊息釘選。另可用 `--local-chats` 選擇匯入本地對話與支援的圖片。舊排程、權限、帳密、本地模型對話與獨立 Claude Code 資料不會自動搬移。
- 仍需要記憶星海、人格日記、雙窗、跨引擎派工、獨立 Claude Code 或 Gemini REST 入口時，請保留舊版。新版 Discord 僅提供單向 Webhook 通知。
- 手機配對需另裝 `app/requirements-mobile.txt` 的套件。先在可信任的私人網路測試。實體手機和不同路由器的相容性仍需回報。

## 從原始碼重建

在原始碼包的根目錄使用 Python 3.10 以上版本依序執行下列指令。一般使用者直接下載使用者包即可。

    python -B -S -X utf8 scripts/smoke_test.py
    python -B -X utf8 -m unittest discover -s tests
    python -B -S -X utf8 scripts/build_release.py --source

兩份 ZIP 和各自的 SHA-256 會放進原始碼目錄下的 _previews 資料夾。使用者包內含程式、文件、授權與檔案雜湊清單。原始碼包另外收錄測試、CI 和打包腳本。請逐一檢查要公開的成品，避免直接上傳開發目錄。

## 資料與權限

桌面端預設僅限本機，請勿直接對外開放。手機配對後可讀取對話，並沿用該對話已有的任務權限。只給信任的工作區開啟高權限。送出前請檢查圖片、選頁和附檔。聊天資料、工作區檔案、CLI 歷史和瀏覽器設定分開保存。切回舊版無法撤銷已執行的檔案變更。

回報問題請提供系統、Python 和 CLI 版本、重現步驟及去識別截圖。請勿上傳本機 data、工作區、登入資料或配對碼。

[授權](LICENSE) · [第三方元件](THIRD_PARTY.md)
