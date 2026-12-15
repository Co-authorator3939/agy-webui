# AGENT_HANDOFF.md — 給接手 AGY Agent 的快速上手指南 (v0.14.1)

你正在接手一套**零外部依賴**的 Antigravity CLI (`agy acp`) 本機 WebUI 外殼。
所有既有用戶資料與內網位址都已清空，開箱預設為清爽的「專業中性精簡模式」，並可在右上角 **⚙️ 設定** 隨時啟用進階模組。

## 1. 目錄與核心模組地圖

```text
agy_webui/
├── server.py            # HTTP + SSE 伺服器與 ACP 橋接入口（--host / --port / --cwd / --skip-permissions）
├── acp_pool.py          # 多執行緒/多進程 `agy acp` Worker Pool 管理（含步驟計時與思緒分段）
├── sessions_store.py    # 掃描 ~/.gemini/antigravity-cli/brain 會話索引與側欄資料夾/別名
├── telemetry.py         # Token / Context 視窗、思緒耗時持久化與 SWR 非阻塞額度遙測
├── analytics_engine.py  # 數據分析中心：5 種時間帳本、Huber-IRLS 掉條倍率尺規與思考/輸出拆解
├── ops_engine.py        # 0-Token 系統總覽、節點探測、排程衝突與磁碟健康巡檢
├── profile_loader.py    # 讀取 data/profile.json（隔離本機 LAN IP / CDP 埠 / 模組開關 / 主題風格）
├── chatrooms_engine.py  # 多 Agent 討論室、多模態附件上傳、主動私訊與 Agent 互相私訊（防循環跳數上限）
├── memory_engine.py     # 四層長期記憶：Layer 1 索引 MEMORY.md、Layer 2 星海、Layer 3 主題筆記與 AutoDream
├── persona_engine.py    # 用戶側寫 + 多模型人設 + 日記歸檔/自然遺忘 + 便利貼 + 多模型圓桌討論
├── scheduler.py         # 內建排程器 + 免費 RSS 早報 + 額度異常重置偵測 + GitHub Releases 版本追蹤
├── run_job.py           # 供外部作業系統排程（schtasks / cron）單次觸發任務
├── openai_client.py     # OpenAI v1 相容本地模型引擎（含視覺看圖、影片工具迴圈與帶出處記憶膠囊）
├── gemini_api.py        # Google AI Studio (Gemini REST API) 免費/直連專線與每日用量軟上限
├── media_prep.py        # Agentic 多模態影片／圖片／PDF 探測、4x3 總覽、換頁切幀、連拍與局部放大（純 stdlib）
├── media_asr.py         # 選配本地 CPU 語音轉文字（SenseVoice-Small / FireRedASR2-AED + Silero-VAD，零硬依賴）
├── media_ocr.py         # 選配純 CPU 畫面 OCR 校正（RapidOCR PP-OCRv6 + dHash=12 去重 + v3 濃縮器，0 GPU VRAM）
├── media_txt2png.py     # 純本機免 Chrome 1584x1584 視覺文字壓縮引擎（Win32 GDI32 / Pillow 退化）
├── video_prep_jobs.py   # 主工作區影片單併發 FIFO 背景預處理佇列（ASR + OCR 雙軌並跑 + SSE 進度推送）
├── reddit_radar.py      # 零雲端多來源熱點雷達（選配模組，預設關閉，內建反網頁提示詞注入隔離）
├── cache_ttl.py         # 被動式 0 探針 Prompt Cache TTL 二分估測與漂移偵測
├── blob_gc.py           # Fail-Closed 零誤殺孤兒上傳大檔回收器（預設 dry-run）
├── discord_bridge.py    # 零外部依賴 Discord Gateway v10 / REST 機器人橋接、混合語境旁聽與控制台（預設停用）
├── context_inspector.py # 0 雲端額度上下文即時透視鏡（吃量排行 / 壓縮摘要 / 視窗明細 / 規則與憑證遮罩）
├── handoff_queue.py     # 跨端 MCP 委託待辦區掃描與開單引擎（0 依賴，無外接目錄時自動退化至 data/）
├── bg_proc_monitor.py   # 本機背景程序監視與安全防誤殺強殺引擎（保護 WebUI 核心與祖先鏈）
├── web_search_free.py   # 零 API Key 多來源聯網搜尋與 SSRF 防護
├── smoke_test.py        # 5 秒零額度自動化回歸快篩（編譯 / DAG / 防死鎖 / 隱私門禁）
├── profile.example.json # data/profile.json 範例檔（預設專業中性精簡模式）
├── index.html           # 精簡核心主殼（其餘 16 大子系統皆已模組化至 static/）
├── static/
│   ├── base_inline.css / v05.css / v07.css # 基礎與深色主題樣式（依序層疊載入）
│   ├── ui_settings.js / discord_settings.js # 右上角設定齒輪（12 模組開關/外部依賴含 rapidocr 偵測/主題/AI Studio）與獨立 Discord 設定/控制台
│   ├── v05_panels.js / radar_scheduler_panel.js # 側欄會話樹、四層記憶海與獨立排程／熱點雷達面板
│   ├── context_xray.js      # 右側上下文即時透視抽屜（4 大透視分頁、0 雲端額度）
│   ├── handoff_queue.js     # 頂部跨端 MCP 委託待辦區抽屜
│   ├── quote_annotator.js   # 反白多引述雙格批註盒（含拖曳排序與批註框 Emoji 路由）× 本地隨堂解惑
│   ├── rich_composer.js     # 富文字輸入框、游標管理、圖影上傳與晶片序列化
│   ├── markdown_renderer.js # Markdown 渲染器、程式碼複製與本機連結委派
│   ├── reply_forward.js     # 回覆／引用解析、防護卡片與轉發彈窗子系統
│   ├── topbar_popovers.js   # Topbar 彈窗群、額度卡片、Ctx/壓縮浮窗與 Cache TTL 倒數
│   ├── activity_timers_steps.js # 5 桶活動計時器、背景任務追蹤與即時執行步驟（LiveProgress）
│   ├── activity_bar_panel.js    # Activity Bar 狀態列、活動詳情抽屜面板與忙態心跳
│   ├── long_chat_perf.js    # 長對話效能引擎（DocumentFragment 批次掛載 / 離屏虛擬化 / 頂端自動預載）
│   ├── turn_stats.js / chat_reactions.js / ask_question_card.js / steps_history.js # 耗時統計、表情回應、提問卡與步驟歷史
│   ├── timeline_minimap.js / emoji_tray.js # 左側防漂移時間軸縮圖尺與自成長個人表情庫
│   ├── sticky_prompt.js     # AI Studio 風格吸頂提問氣泡（主視窗 + 浮動小窗 + 操作列自動避讓）
│   ├── bg_tasks_dock.js     # 右側懸浮後台任務、本機程序（含安全強殺）與排程器監視窗
│   ├── chat_dock.js         # Messenger 式無限多窗懸浮聊天小窗（拖曳/縮放/標題選單）、右上角快捷訊息中心與頭像氣泡
│   ├── video_prep.js        # 主對話內嵌游標式影片預處理晶片與齒輪控制面板
│   ├── starfield.js         # 3D 記憶星海 Canvas 視覺化
│   ├── personas.js          # 用戶側寫與多 Agent 人設/日記歸檔面板
│   ├── chatrooms.js         # 多 Agent 討論室、圖片／影片串流上傳與原生播放介面
│   ├── analytics.js         # 數據分析圖表、統一口徑 t/s 速率榜、額度對照表與本地模型設定
│   └── ops.js               # 系統總覽面板
└── data/                # 執行期私有狀態（升級時嚴禁覆蓋！）
```

## 2. 客製化入口（不需動核心邏輯）
1. **模組啟用與風格**：直接點右上角 **⚙️ 設定**（會自動寫入 `agy_webui/data/profile.json`），預設僅開「對話工作台＋數據分析中心」，其餘模組按需勾選即可啟用。
2. **本機／局網環境**：如需填寫本地模型位址、CDP 埠或 GPU 保留時段，可參考 `agy_webui/profile.example.json` 編輯 `agy_webui/data/profile.json`。
3. **本地 OpenAI v1 模型（Ollama / llama.cpp / vLLM / LM Studio）**：在 `⚙️ 設定` 開啟「本地 OpenAI 模型」後，於左欄點「設定」或編輯 `agy_webui/data/local_provider.json`。
4. **Google AI Studio 直連專線**：可在 `⚙️ 設定` 內填入自有 Gemini API Key 並一鍵測試連線（存於 `agy_webui/data/gemini_api_config.json`，升級時自動保留）。
5. **人設與頭像**：編輯 `agy_webui/data/personas/cats.json` 與 `user_profile.json`，頭像放進 `agy_webui/static/avatars/`。
6. **排程任務**：本包所有內建排程預設 `enabled: False`，請依用戶額度按需開啟。
7. **Discord 機器人（選配）**：於右上角 `⚙️ 設定` 填入 Bot Token 與所有者 ID 即可啟用（設定與白名單存於 `agy_webui/data/discord_config.json`，升級自動保留；各伺服器策略與互動白名單於控制台管理）。

## 3. 工程約束
- **零外部依賴**：僅使用 Python 3.10+ 標準函式庫與原生 HTML/CSS/JS。
- **外掛化擴充原則**：未來新增前端功能一律寫成獨立外掛 `static/<feature>.js`（透過 `window.<Feature>UI` 掛載），不再往 `index.html` 堆疊大段內聯程式碼。
- **安全邊界**：保留 `server.py` Host 白名單 / CSRF / 敏感檔預覽封鎖，與 `web_search_free.py` SSRF 防護。
- **Win10 Emoji 相容**：避免使用 `>= U+1FA70` 的新 Emoji。
- **每次修改後驗證**：執行 `python agy_webui/smoke_test.py` 確認 6/6 PASS。
