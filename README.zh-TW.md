# AGY WebUI v0.14.1（純淨可攜版）

[English](./README.md) · **繁體中文**

**零外部依賴、本機優先的 Antigravity CLI (`agy`) 瀏覽器工作台** — 整合 ACP 多會話對話、免費聯網查證與 CDP 雷達、排程早報、本地 OpenAI 相容模型、以及零依賴 Discord 橋接器。

- **封裝時間**：`2026-12-16 05:22:21`
- **架構特性**：零外部依賴（純 Python 3.10+ 標準函式庫 + 原生 HTML/CSS/JS），已通過自動化隱私洩漏門禁與回歸快篩。
## 平台支援狀態

| 作業系統 | 支援狀態 | 說明 |
| --- | --- | --- |
| **Windows 10 / 11** | ✅ 已實測 | 主力開發與日常運行環境（`start_webui.bat`） |
| **Linux** | 🧪 實驗性支援 | 已完成 POSIX 相容修復（`start_webui.sh`，無 Win32 匯入崩潰），歡迎回報實測問題或提 PR |
| **macOS** | ⚪ 尚未實測 | 理論上支援 Python 3.10+（`start_webui.sh`），尚未在實機驗證 |

## 前置需求（剛安裝 AGY CLI 的新朋友請看這裡）
1. 已安裝並登入 **Antigravity CLI (`agy`)**（可先在終端機測試 `agy --version` 確認可執行）。
2. 已安裝 **Python 3.10+**（核心功能**完全不需 `pip install`** 任何套件，也不需 Node.js）。
3. **純選配外部依賴（非系統預附、本壓縮檔未內附；不裝也能 100% 正常使用核心對話）**：
   - **影片抽幀／內嵌字幕／轉檔（`videoPrep` 模組，分享版預設關閉）**：需另行安裝 `ffmpeg`：
     - Windows: `winget install Gyan.FFmpeg`
     - Ubuntu/Debian: `sudo apt install ffmpeg`
     - macOS: `brew install ffmpeg`
   - **影片本機 CPU 離線語音聽寫／畫面 OCR 校正（0 雲端額度）**：選配 `pip install sherpa-onnx`（聽寫）與 `pip install rapidocr Pillow`（PP-OCRv6 畫面 OCR），皆純 CPU 運行、未安裝時自動結構化略過，完全不報錯。
   - **高速全文檢索 `rg` (`ripgrep`)**：CLI / Agent 大型專案搜尋加速選配：
     - Windows: `winget install BurntSushi.ripgrep.MSVC`
     - Ubuntu/Debian: `sudo apt install ripgrep`
     - macOS: `brew install ripgrep`
   - **本地 OpenAI 相容模型（`llama.cpp` / `Ollama` / `LM Studio`）**：可於右上角 `⚙️ 設定` 開啟「本地 OpenAI 模型」與「本地隨堂解惑 × 免費聯網查證」模組（嚴守 Zero-Local-First：沒有本地模型時所有雲端功能完全不受影響）。
   - **Discord 機器人橋接器（選配，零外部依賴）**：純 Python stdlib 直連 Discord Gateway v10 與 REST API，未填 Bot Token 預設停用不連線；可於右上角 `⚙️ 設定` 隨時啟用，或透過環境變數 `AGY_DISCORD_BOT_TOKEN` 注入憑證。
   - 右上角 **⚙️ 設定** 內建 `🔍 本機外部依賴偵測` 條，開啟即即時顯示 `ffmpeg`、`sherpa-onnx`、`rapidocr`、`rg` 與本地模型是否就緒。

## 快速啟動

```bash
git clone https://github.com/saltfish-OuO/agy-webui.git
cd agy-webui
```

- **Windows**：雙擊 `start_webui.bat`，或執行：
  ```powershell
  python agy_webui/server.py --cwd "<你的工作目錄>" --port 8765
  ```
- **Linux / macOS**：
  ```bash
  chmod +x start_webui.sh
  ./start_webui.sh
  ```
- 可透過環境變數 `AGY_WEBUI_PORT` 自訂埠號、`AGY_DATA_DIR` 自訂資料目錄，啟動後用瀏覽器開啟 `http://127.0.0.1:8765/`。
- 首次開箱預設為清爽的**專業中性精簡模式**，並提供 **12 個可拆卸擴充模組**（`profile.example.json`：額度與數據分析、後台任務與本機程序監視窗、知識記憶庫、排程與早報、系統總覽、影片抽幀預處理、跨端委託單、本地模型、本地隨堂解惑、角色檔案館、多 Agent 討論室、懸浮聊天小窗），皆可於右上角 **⚙️ 設定** 隨時一鍵開關。

## 安全模型與免責聲明
- 本專案設計為**本機單人開發工作台**，預設僅綁定 `127.0.0.1`（非 loopback 綁定預設拒絕啟動）；若需遠端連線建議保持 `127.0.0.1` 並搭配 **Tailscale**、**Cloudflare Tunnel + Access** 或 **SSH Port Forwarding**。
- 內建 `X-AGY-Token` CSRF 與 `Host`/`Origin` 白名單、SSRF 逐跳私網 IP 守衛、39 鍵子程序環境變數白名單、`_redact_secrets()` 輸出脫敏，以及工作區沙箱化本地模型工具。
- 詳見 [SECURITY.md](./SECURITY.md) 與 [LICENSE](./LICENSE)（Apache-2.0）。

## 首次使用或交給你的 Agent 升級
- **首次客製**：請你的 Agent 閱讀 [AGENT_HANDOFF.md](./AGENT_HANDOFF.md)。
- **從舊版無痛升級（自動偵測有無魔改）**：把本資料夾丟進你的工作區，直接請你的 Agent 依照 [UPGRADE_GUIDE.md](./UPGRADE_GUIDE.md) 升級（嚴格保留你的 `agy_webui/data/` 個人紀錄與設定！）。
- **新版亮點**：詳見 [CHANGELOG.md](./CHANGELOG.md)。
- **本機驗證**：隨時可跑 `python agy_webui/smoke_test.py` 進行 5 秒健康快篩。

> ⚠️ **舊版升級提醒**：`v0.12.0` 及以前的版本存在已知 Bug（排程器未檢查模組開關、Windows 工具執行閃框、日記自動壓縮誤觸發），建議升級至 **`v0.14.1`**。
