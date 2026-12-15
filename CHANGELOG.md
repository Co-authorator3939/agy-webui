# CHANGELOG.md

> ⚠️ **已知 Bug 版本公告（`<= v0.12.0`）**
> `v0.12.0` 及以前的所有歷史版本均已標記為 **含有已知 Bug（不建議繼續使用）**，主要包含：
> 1. **後端排程偷跑 Bug**：`profile.json` 的 `modules.scheduler` / `personas` / `memory` / `ops` 開關僅隱藏前端介面，後端排程器仍於背景執行預設啟用的排程任務。
> 2. **Windows 黑框閃現 Bug**：WebUI 呼叫 `agy.exe` 時未停用子進程自動更新檢查（`AGY_CLI_DISABLE_AUTO_UPDATE`），且本地模型 `powershell` 工具缺 `CREATE_NO_WINDOW`，造成 Windows 不定期閃現主控台黑框。
> 3. **日記自動熱壓縮假壓縮 Bug**：背景無頭壓縮誤用 `agy -p "/compact"`（print 模式會當成普通文字對話，不會觸發真實 `CHECKPOINT` 壓縮）。
>
> 以上問題皆已於 **`v0.12.1+`** 完整修復，請舊版用戶優先升級！

## v0.14.1 (2026-12-16 05:22:21) — 開源發布前 50 連掃終極硬化（全部 11 項阻斷清零）
- **🔒 憑證與環境變數零縫隙隔離**：
  - `server.py` 與 `.gitignore` 補齊實際設定檔 `local_provider.json`（及頂層 `gemini_api_config.json` / `discord_config.json` / `*.key` / `*.pem` / `*.db`）。
  - `discord_bridge.py`：環境變數 `AGY_DISCORD_BOT_TOKEN` 注入之憑證於儲存其他設定時不再明文落盤。
  - `acp_pool.py`：子行程環境變數改為嚴格白名單（僅放行基礎 OS 變數與 `AGY_`/`GEMINI_`/`GOOGLE_` 前綴）。
  - `analytics_engine.py`：工具與子代理明細 API 補齊 `_redact_secrets()` 機密遮罩。
- **🛡️ 路徑、命令、SSRF 與前端最後邊界修補**：
  - `video_prep_jobs.py` 與 `local_harness.py`：安全正則禁用 `.` 並強制 `is_relative_to()` 驗證；`local_harness.py` 無痕瀏覽器隔離失敗時改為 Fail-Closed，絕不退回共用 Cookie。
  - `openai_client.py`：將 `pytest` 移出唯讀白名單、版本指令嚴格完全比對、讀搜工具補齊敏感檔案黑名單、安全唯讀模式改採跨平台無 shell 參數陣列呼叫（同時修復 Linux/macOS 啟動失敗）。
  - `media_prep.py`、`media_ocr.py`、`media_asr.py`：PowerShell 路徑改由環境變數傳遞加 `-NonInteractive`，並全面改用跨平台 `creationflags` 守衛。
  - `reddit_radar.py` 與 `scheduler.py`：補齊 3xx 逐跳私網 IP 守衛與 2 MB 讀取上限。
  - `static/analytics.js`、`static/personas.js`、`static/agy_common.js`：新增 `safeColor()` 消除 SVG/style 色碼 XSS；修復 `static/chatrooms.js` 呼叫 `window.api()` 雙重 JSON 序列化 Bug。

## v0.14.0 (2026-12-16) — 開源首發安全硬化 × 跨平台修復 × 去個人化 × Apache-2.0 標準化
- **🛡️ 全倉開源安全硬化（P0 資安總檢修）**：
  - `server.py`：釘選檔案路徑禁止 `..` 並強制 `parents` 邊界驗證；`/api/file/open-system` 改採安全副檔名白名單；補齊全域 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`；`/api/file/raw` 與 `/api/chatrooms/media/` 對 `.svg`/`.html` 強制 `Content-Disposition: attachment` + `Content-Security-Policy: sandbox`；500 回應不洩漏內部堆疊；非 loopback 綁定預設拒絕（需 `AGY_ALLOW_REMOTE=1`）。
  - `openai_client.py`、`acp_pool.py`、`handoff_queue.py`、`media_asr.py`：本地檔案工具預設鎖定工作區邊界、`run_command` 預設走唯讀安全白名單；子 CLI 啟動剝除無關第三方憑證環境變數；委託單目錄補 `is_symlink()` 與邊界驗證；tar 解壓改 `is_relative_to()` + 阻擋軟硬連結 + `filter="data"`。
  - `web_search_free.py`、`local_harness.py`、`scheduler.py`、`reddit_radar.py`、`discord_bridge.py`：補齊 3xx 逐跳私網 IP 阻擋與 XML `<!DOCTYPE` 預檢；CDP 讀網頁導覽後複驗最終 URL 並優先隔離無痕 Context；Discord `[[HISTORY]]` 強制同伺服器且禁 DM、附件限官方 CDN、支援 `AGY_DISCORD_BOT_TOKEN` 環境變數注入。
  - 前端 `static/*`：修復 5 處漏帶 `X-AGY-Token` 導致 403 的 POST（`bg_tasks_dock.js`、`emoji_tray.js`）；新增共用 `AgyCommon.safeUrl()` 攔截 `javascript:`/`data:` URI；停用 `local_canvas_drawer.js` 同源 Blob 開窗逃逸並將 SVG 設為 `sandbox=""`；修復多處 DOM XSS 跳脫遺漏。
- **🌍 跨平台修復與開源衛生標準件**：
  - 修復 `media_txt2png.py` 於 Linux/macOS 頂層 `from ctypes import wintypes` 匯入崩潰，與 `bg_proc_monitor.py` 非 Windows 優雅降級及收緊 `canKill` 防誤殺規則。
  - 根目錄自動隨包附帶 `LICENSE`（Apache-2.0）、`.gitignore`、`.gitattributes`（鎖定 `.sh` LF）、`SECURITY.md`；啟動腳本新增 Python `>= 3.10` 檢查與 `AGY_WEBUI_PORT` 支援；升級 `smoke_test.py` 全倉隱私與憑證正則門禁。
- **🧹 徹底去個人化**：移除預設程式碼中之私人人設別名、本機私人進程名稱與特定私人論壇硬編碼（全面抽離為通用預設與可選設定檔）。

## v0.13.3 (2026-12-16) — 訊息釘選無損存檔 × 長文貼上晶片 × 本地引擎雙護欄（工具鬼打牆／復讀煞車）× 記憶星 14 天半衰期 × KV 快取凍結加固
- **📌 訊息釘選與無損原文存檔**（新增 `static/pinned_messages.js`，更新 `server.py`、`static/rich_composer.js`、`static/chat_reactions.js`、`index.html`）：
  - 訊息「⋯」選單新增「📌 釘選訊息」，頂部列新增帶計數徽章的釘選面板：可引用給 AI（插入釘選卡片，送出時附帶原文存檔路徑）、跳轉（自動往前載入歷史，最多 40 頁並閃光定位）、複製、取消釘選、展開全文。
  - 新增 `GET/POST /api/pinned-messages`：釘選清單存於 `data/pinned_messages.json`（每對話上限 80 筆），原文另存為 `data/pinned/<sessionId>/<msgKey>.md` 無損 Markdown 檔（原子寫入，取消釘選時連同檔案刪除且限定於 `pinned` 目錄內）。
  - 使用者訊息中的 `[📌 …]…[/📌]` 區塊於歷史紀錄渲染為釘選卡片；同步補齊 `window.computeMsgKey`、跨房跳轉防護、備援比對、並發切換競態鎖與單次搬遷標記。
- **📄 長文貼上晶片 × 長訊息折疊**（更新 `static/rich_composer.js`、`index.html`、`static/v07.css`）：
  - 貼上超過 6,000 字或 120 行的純文字時，自動收成「貼上長文」晶片（顯示字數／行數／預估 Token），可點開原生 `<textarea>` 全文預覽與編輯、複製、轉存 `.txt` 附件，或原地展開回輸入框；送出時 100% 完整附帶原文。
  - 輸入框空白判定改為短路走訪（不再每次按鍵複製整段 `textContent`），並關閉 `spellcheck`，避免超長文字卡頓。
  - 超過 12,000 字的使用者訊息改為折疊顯示（前 1,800 字預覽 ＋ 唯讀 textarea 展開全文），略過 Markdown 渲染避免大段 DOM 卡頓。
- **🛡️ 本地引擎雙護欄：重複工具呼叫短路 × 串流復讀煞車 × 批註幽靈 `/compact` 防護**（更新 `openai_client.py`、`acp_pool.py`、`index.html`、`static/long_chat_perf.js`）：
  - `ToolLoopGuard`：同一輪內以相同參數呼叫同一工具超過 2 次即短路略過並回傳提示；累計觸發 3 次則強制進入收尾回報輪。
  - `StreamRepetitionGuard`：即時偵測輸出／思考串流的片段或整行復讀循環並立即煞車，寫入歷史前自動修剪重複尾段，避免污染 KV 快取；觸發紀錄以「🛡️ 前端護欄」小標顯示（即時推播 ＋ 歷史還原），不寫入模型上下文。
  - `acp_pool.py` 對非純斜線指令的使用者文字區塊（如批註／引述內文含 `/compact`）一併做斜線指令全形跳脫，徹底防止底層 `agy acp` 誤判並在訊息尾巴補出幽靈 `/compact`。
- **⚡ 本地引擎 KV 快取與統計校正**（更新 `openai_client.py`、`context_inspector.py`）：
  - 核心記憶與使用者畫像注入改為每個對話週期凍結快照（`/compact` 後才刷新），背景記憶更新不再改動 `messages[0]` 而破壞 Prefix KV-Cache；`MEMORY.md` 同步移除每次變動的更新時間與最近做夢時間戳。
  - 偵測伺服器能力（`capabilities`）：僅對 llama.cpp / Strata 類端點自動送出 `cache_prompt` / `strata_prefix`，一般 OpenAI 端點不受影響。
  - 端點未回報 usage 時改用 CJK 感知 Token 估算；上下文分項校正改為固定靜態前綴、只按比例調整對話與工具 I/O；上下文透視鏡改用實際分段的工具 Schema Token 數；修復 `guardrails` 插入位置造成來源回填中斷的問題。
  - 修復思考內容中外洩的 `<tool_call>` 救援解析（改為正確傳入區塊清單）；子代理視覺輸入支援以檔案路徑載入圖片；單輪看圖上限 4 → 6 張；請求逾時下限 120 秒。
- **🌌 記憶星 14 天半衰期熱度 × 召回強化**（更新 `memory_engine.py`、`static/starfield.js`、`static/v05_panels.js`、`static/v05.css`）：
  - 新增艾賓浩斯式熱度：一般記憶星依 14 天半衰期淡化（下限 0.01、永不刪檔），核心星豁免；聊天提及時強化召回（每顆星 10 分鐘冷卻），`MEMORY.md` 依有效權重排序。
  - 星海依熱度調整星體大小與光暈，節點檢視器顯示「🔥 記憶熱度」與命中次數；點選星星時自動展開側欄，星海工具列避讓右上膠囊鈕；AutoDream 回顧素材新增本地對話（`data/local_chats/`）。
- **😊 我的表情收錄淨化 ＆ 📊 額度與分析修正**（更新 `server.py`、`static/emoji_tray.js`、`analytics_engine.py`、`static/analytics.js`、`static/activity_timers_steps.js`、`index.html`、`static/v05.css`）：
  - 表情收錄限定使用者本人輸入的短訊息（<= 240 字、排除 Markdown／程式碼／長文）並納入本地對話，「重新掃描」改以歷史紀錄重建（按鈕提示同步更新）；預設表情調整為 Win10 安全組合。
  - 成本倍率計算排除短暫切換帳號或免費層雜訊快照；模型出勤面板標示統計區間與修正窄寬度換行；修復多步驟清單封存後重複封存或延續舊步驟。
- **運作條件**：純 Python 3.10+ stdlib + Vanilla JS / CSS，**0 外部依賴、Zero-Local-First 完全可用**。

## v0.13.2 (2026-12-10 22:14:31) — 本地引擎 Claude Code 級 Harness × 互動式右側 Canvas × 無損快取視窗與 80% 自動壓縮 × HF 搜尋防幻覺 × 全站架構瘦身與核心修復
- **🛠️ 本地引擎獨立升級：Claude Code 級 6 大 Agent Harness ＋ 長期目標追蹤（零干涉雲端 AGY CLI）**（新增 `local_harness.py`，更新 `openai_client.py`、`static/local_todo_dock.js`）：
  - **Spill-to-Disk 大輸出自動落盤**：工具輸出超過門檻（1M 模型 `9,000` 字 / 256K `6,000` 字）自動將全文落盤至 `data/tmp_media/_tool_spills/`，回傳頭尾預覽 + 暫存路徑 + 總行數，不硬切丟失資料也不污染視窗。
  - **隔離子代理（`ask_subagent`）**：高雜訊多檔掃描／長網頁查證改由零歷史唯讀子代理消化，僅回傳精簡摘要，主對話 KV 快取零污染並獨立記帳。
  - **輕量任務狀態機（`todo_write`）＋ 長期目標追蹤（`create_goal` / `update_goal`）**：支援跨輪自主深度研究、時間預算感知與進度浮動條（底部自動避讓不遮擋輸入區與卡片）。
  - **Read-Before-Edit 與外部修改防撞（Stale Check）**：編輯既有檔案前核對本對話已讀紀錄與磁碟 `mtime_ns + size`，避免盲改或覆蓋外部編輯。
  - **PreToolUse 危險指令護欄 ＋ PostToolUse 自動驗證 Hook**：攔截高風險破壞指令，修改 `.py` / `.json` 後自動即時執行 `py_compile` / JSON 語法驗證並回報。
  - **分層就近規則發現（Hierarchical Scoped Rules）**：踏入工作區子目錄時自動載入 `LOCAL_RULES.md` / `AGENTS.md` / `CLAUDE.md`（單對話每檔只注入一次）。
- **📦 本地引擎無損快取視窗 × 80% 自動 `/compact` × 確定性行內切換標記 × 思考等級精準分流**（更新 `openai_client.py`）：
  - 移除固定輪數整塊踢出舊訊息的視窗裁切（`LOCAL_WINDOW_HARD_MAX = 0`、`LOCAL_WINDOW_STRIDE = 0`），維持 Prefix KV-Cache 100% 連續不斷裂；實際上下文用量達視窗上限 **80%** 且有效訊息達門檻時，於該輪結束自動靜默執行 `/compact`（保留隨時手動 `/compact`）。
  - 每則使用者訊息標頭附帶確定性距離上則時間間隔；當權限模式（`agentMode`）或本地模型切換時，於該輪自動注入確定性行內系統標記（經回放驗證與歷史前綴位元組 100% 一致，解決長上下文近因偏誤）。
  - 思考等級選擇器（`default / off / low / medium / high / xhigh`）將 `medium → high` 映射嚴格限定於 Qwen4 家族，其餘異質本地模型原樣傳遞所選檔位。
  - 強化 `🔒 Agent 唯讀` 沙箱：`schedule_manage` 於唯讀模式下僅允許 `list`（禁止 `create` / `delete`）；`delete_session()` 新增已刪除墓碑集合防背景任務寫回復活，並同步清理 `data/research/<sessionId>/` 研究沙箱目錄。
- **🎨 互動式右側 Canvas 抽屜：Markdown 表格篩選排序 × 沙箱 HTML/SVG 即時預覽 × 自動 CDP 視覺自檢**（新增 `static/local_canvas_drawer.js`，更新 `local_harness.py`、`openai_client.py`、`index.html`）：
  - 本地模型可透過 `present_canvas` 推送研究報告與互動頁面至右側可切換抽屜，支援對話持久化（切房回來自動還原）、Markdown 表格即時排序／篩選／一鍵匯出 CSV。
  - 研究沙箱白名單擴充支援 `.html` / `.htm` / `.svg`（即使在 `🔒 Agent 唯讀` 模式也能安全產出），以嚴格隔離 `<iframe sandbox="allow-scripts allow-pointer-lock allow-downloads">`（禁 `allow-same-origin`）即時預覽並支援新分頁開啟與對應格式下載。
  - 推送 `.html` / `.htm` / `.svg` 時，後端若偵測到本機 Chrome CDP 在線，將自動於背景分頁無感渲染並截圖回傳給模型視覺自檢，同步附帶 JS 執行期報錯與白屏／黑屏異常偵測（未開 CDP 時自動優雅略過，不中斷流程）。
- **🔍 免費聯網搜尋升級：Hugging Face Models API ＋ 零結果自動寬鬆二輪防幻覺**（更新 `web_search_free.py`）：
  - 查詢涉及開源模型、權重、GGUF 或量化關鍵字時，自動直連 `huggingface.co/api/models` 免費 JSON 接口（免 Key、無 CAPTCHA）並給予權威加權，精準核實模型庫；一般新聞／日常查詢不觸發。
  - 嚴格反毒搜尋零結果時自動執行寬鬆二輪補搜（標記 `[低可信]`）並於格式化輸出附帶反幻覺警語（`「搜不到」≠「確定不存在」`）。
- **⚡ Pi-Style 零損上下文減肥（~55% 空載瘦身）× 雙軌 Model Profile × 批次多圖 `view_pdf`**（更新 `openai_client.py`、`static/topbar_popovers.js`、`static/rich_composer.js`）：
  - 保留全部工具與參數完整不刪減的前提下，精煉工具 Schema 描述與本地系統提示詞，空載 Token 下降約 55% 同時維持 100% KV-Cache 前綴穩定。
  - 統一前後端模型能力設定檔（後端 `resolve_local_model_profile` ＋ 前端 `window.getActiveModelProfile()`），無縫相容異質本地模型；新增 `view_pdf` 批次抽頁看圖、`view_image` 多圖檢視、漏 `</think>` 外洩救援、原樣 `oaTrace` Append-Only 回放與即時 `context_update` 推播。
- **🗂️ 同類工具分頁合併 × 群組牆鐘總耗時 × 整行感應複製列 × 上下文透視鏡修復**（新增 `static/tool_tab_group.js`、`static/file_preview_studio.js`，更新 `context_inspector.py`、`static/context_xray.js`、`static/quote_annotator.js`、`static/v07.css`、`index.html`）：
  - 同一輪次連續或平行執行的同類工具卡片自動折疊合併為單一分頁群組，標頭右側即時顯示整組牆鐘總耗時徽章（執行中即時跳秒、完成後定格）與單分頁獨立耗時。
  - 訊息操作列與複製／時間戳改為整行滑鼠感應、最新一則訊息常駐顯示；修復本地對話「上下文即時透視鏡」前綴判定與批註選取游標偏移。
- **🧹 全站 4 刀架構去重與程式碼瘦身（淨減約 11,500+ 行，零功能刪減）＋ 核心 Bug 修復**（新增 `paths_config.py`、`static/agy_common.js`，更新 `server.py`、`sessions_store.py`、`static/v07.css`、`index.html` 及多支前後端模組）：
  - 新增 `paths_config.py` 統一管理工作區與環境路徑、收斂 `server.py` 宣告式路由與 `v07.css` 冗餘規則，並將前端重複共用工具集中至 `static/agy_common.js`。
  - 修復 `server.py` 中 `/api/context` 與 `/api/sessions/rename` 三元式海象運算子（`:=`）求值順序錯誤造成的 `UnboundLocalError`，補齊 `SessionsStore.get_meta()` 修復背景程序對話標題顯示，並於前端 `refreshContext()` 加入防串房覆蓋檢查。
- **運作條件**：純 Python 3.10+ stdlib + Vanilla JS / CSS，**Zero-Local-First 完全可用**（未接本地推論伺服器或未開 Chrome CDP 時皆優雅降級，雲端 AGY 軌完全不受影響）。

## v0.13.1 (2026-12-09) — 社群雷達免設定公開模式 × 瀏覽器二次確認獨立啟動 × 幽靈背景任務修復
- **🌍 社群熱度雷達零門檻化：預設「公開免設定模式」＋ 進階「專屬獨立瀏覽器」二次確認喚起**（更新 `reddit_radar.py`、`server.py`、`static/radar_scheduler_panel.js`）：
  - 新用戶免開除錯瀏覽器、免做任何設定，點「立即掃描」即可透過公開接口（如 Hacker News 等開放源）直接運作；已有連線專屬掃描瀏覽器時自動維持全站深度模式。
  - 雷達卡片新增精簡白話狀態標籤（`🌍 公開免設定`／`🌐 瀏覽器模式`），點進「來源與口味 → 進階：專屬掃描瀏覽器（選配）」後，**絕不偷掃或自動啟動本機瀏覽器**——必經明確二次確認（白話說明免額外下載、採用全新獨立瀏覽器設定檔、預設看不到原瀏覽器的分頁／書籤／登入帳號），確認後才檢查並一鍵喚起本機已安裝的 **Brave / Chrome / Edge**。
  - **運作條件**：純 Python 3.10+ stdlib，**0 額外下載、Zero-Local-First 完全可用**；支援 Windows 常見安裝路徑的 Brave / Chrome / Edge。
- **🛰️ 修復重整／切回對話後的「幽靈背景常駐任務」與指令輸出誤判**（更新 `static/bg_tasks_dock.js`、`static/activity_timers_steps.js`）：
  - 修復歷史工具卡還原時未帶 `rawOutput` 導致 `manage_task(kill)` 無法消除先前常駐服務綠燈的問題，並防止已結束指令因 stdout 內含 `"background task"` 字樣被誤判為背景任務。

## v0.13.0 (2026-12-09) — 影片純 CPU 畫面 OCR 雙軌並跑 × 後台任務與本機程序監視窗 × 吸頂提問氣泡 × 左側防漂移時間軸 × 隱私遮罩與反注入加固
- **🎬 影片預處理升級：純 CPU 畫面 OCR 校正 × 雙軌並跑 × 0 額外 Token 併圖 × 頂部時間戳不遮畫面**（新增 `media_ocr.py`，更新 `media_prep.py`、`video_prep_jobs.py`、`server.py`、`static/video_prep.js`、`index.html`）：
  - 新增 `media_ocr.py` 與 `media_prep.py video-ocr` 子命令：採 RapidOCR `PP-OCRv6` 純 CPU 運行（0 GPU VRAM），結合 `dHash=12` 換頁去重與 v3 濃縮器（空間網格靜態浮水印剔除、日常英文停用詞過濾、專有名詞評分去重、60 秒分桶 Round-Robin 全片覆蓋），將畫面專有名詞、路徑、版本號與章節標題壓縮在 `<= 450` Token 預算內，支援 `fast`（tiny+tiny）、`balanced`（tiny+small）與 `none` 三模式（低文字畫面自動省略）。
  - `video_prep_jobs.py` 升級為 `ThreadPoolExecutor(max_workers=2)` 讓本地 CPU 語音聽寫（ASR）與畫面 OCR 雙軌並跑，並支援多子程序集合即時取消與 ETA 重算；雲端模式啟用 1584 視覺壓縮圖時，自動將 OCR 校正表直接併入逐字稿壓縮圖末尾（**0 額外 Token**）。
  - `server.py`（`/api/video_prep/start`）與 `static/video_prep.js` 補齊 OCR 三檔位切換（記憶於 `localStorage`）、即時進度／預覽／略過提示，以及送出提示詞（與語音衝突時以畫面 OCR 拼字為準）。
  - `media_prep.py` 影片總覽圖單格時間戳由左上角壓圖改為頂部獨立深色標題條（`#111111` 留白區），徹底避免遮擋影片左上角畫面資訊。
  - **運作條件**：畫面 OCR 需選配 `rapidocr`、`Pillow` 與 `ffmpeg`，純 CPU 運行（0 GPU VRAM）；未安裝時自動結構化略過，不影響總覽圖與語音聽寫，**Zero-Local-First 完全可用**。
- **🛰️ 右側懸浮「後台任務 ＆ 本機程序監視窗」與安全防誤殺強殺 API**（新增 `bg_proc_monitor.py`、`static/bg_tasks_dock.js`，更新 `server.py`、`acp_pool.py`、`index.html`）：
  - 新增 `bg_proc_monitor.py`（純 Python stdlib + Windows PowerShell CIM / `Get-NetTCPConnection`，2 秒快取）與 `server.py` 端點 `GET /api/bg-processes`、`POST /api/bg-processes/kill`：即時列出工作區／服務／工具／MCP／ACP 背景程序（PID、PPID、RAM、監聽 Port、運行時間與命令列），強制保護運行中的 WebUI `server.py` 與整條祖先程序鏈（不可誤殺），可控程序支援 `taskkill /F /T /PID` 安全強殺。
  - `acp_pool.py` 與 `server.py`（`/api/pool`）新增偵測並即時廣播 ACP 呼叫本地模型 MCP（`strata_summarize_file` / `strata_ask` / `strata_status`）的活躍狀態與耗時。
  - `static/bg_tasks_dock.js` 於右側助手空間頭像列下方新增可拖曳／縮放／記憶位置的浮動監視窗與 3 大分頁：**⚡ 活躍任務**（合併當前對話背景／常駐任務與全局 ACP／子代理／本地／MCP／系統任務，支援「🛑 強制中止」）、**🖥️ 本機程序**（PID／RAM／Port 徽章、核心保護標記與 3.5 秒兩段確認「🛑 強殺」）、**⏰ 排程器**（每日排程摘要與「▶ 立即跑」）。
  - **運作條件**：純 Python 3.10+ stdlib + Vanilla JS，**0 外部依賴、Zero-Local-First 完全可用**（本機程序清單與強殺目前針對 Windows 原生實作）。
- **📌 AI Studio 風格「吸頂提問氣泡（Sticky Prompt）」與操作列自動向下避讓**（新增 `static/sticky_prompt.js`，更新 `static/v07.css`、`index.html`）：
  - 獨立零侵入外掛同時支援主聊天室（`#chat`）與懸浮聊天小窗（`chat_dock.js`）：往下閱讀長回覆時於右上方浮現半透明磨砂吸頂提問氣泡（自動避讓助手空間鈕），支援多行展開／收折、縮成小圖釘、新輪次物理推擠交棒，以及動態追蹤 `rAF` 絲滑捲回原提問（防 `content-visibility` 高度漂移），並可由 `window.AgyStickyPrompt.setEnabled(bool)` 切換開關（記憶於 `localStorage`）。
  - 透過 `--sp-avoid-top` CSS 變數聯動 `.msg-hover-rail`：當吸頂氣泡展開且與訊息操作膠囊重疊時自動平滑向下避讓，縮起或離開時即刻復位。
  - **運作條件**：純瀏覽器原生 Vanilla JS / CSS，**0 外部依賴、Zero-Local-First 完全可用**。
- **🧭 左側時間軸刻度尺（AI Studio 佈局）與反漂移精準跳轉修復**（更新 `static/timeline_minimap.js`、`static/v07.css`）：
  - 將時間軸刻度尺（`.chat-ruler`）由右緣移至對話區左側（預覽浮窗改向右展開），釋放右側空間給助手空間頭像列與懸浮監視窗。
  - 修復長對話啟用離屏虛擬化（`.msg-cv-auto`）與懶載入圖片造成的點擊跳轉偏移：跳轉時暫時解鎖虛擬化精算 `scrollTop`、多階段 `rAF` 沉降校正（偵測手動滾輪／觸控即時讓位），恢復虛擬化後再次補對齊；並新增捲至底部鎖定末格高亮，以及圖片載入與視窗縮放自動重同步。
  - **運作條件**：純瀏覽器原生 Vanilla JS / CSS，**0 外部依賴**。
- **👁️ 側邊欄隱私遮罩（路徑／帳號小眼睛）與頂部控制列精簡**（更新 `index.html`、`static/v07.css`、`static/analytics.js`）：
  - 側邊欄「工作區路徑 (cwd)」與「登入帳號 (`#acctEmail`)」旁新增小眼睛開關：路徑切換為 `type="password"` 遮蔽（保留內部真實值不影響送訊）、帳號遮蔽為 `••••••••••••` 並隱藏懸停提示，狀態持久化於 `localStorage`，方便截圖與錄屏。
  - 移除頂部冗餘的「自動接力」下拉選單（`#autonomyModeSel`），並讓 `.topbar-left` 支援自然換行減少窄視窗擠壓。
  - **運作條件**：純瀏覽器原生 Vanilla JS / CSS，**0 外部依賴**。
- **💬 批註框游標處精準插入 × Pointer 絲滑拖曳排序升級**（更新 `static/rich_composer.js`、`static/quote_annotator.js`、`index.html`）：
  - 修復反白聊天文字點「↩ 加入批註」時因 `ed.focus()` 重置選區導致卡片誤插至對話開頭的 Bug：改為在 focus 前優先取回主輸入框最後游標位置（或緊接上一張批註卡之後），像插入表情一樣精準落位。
  - 批註卡片排序升級為純 Pointer 絲滑拖曳引擎（按住標題列任意處拖曳 `>= 5px` 啟動）：產生半透明浮動幽靈卡跟隨滑鼠、原位轉虛線佔位框並支援經過其他卡片即時平滑換位與自動重編號。
  - **運作條件**：純瀏覽器原生 Vanilla JS / CSS，**0 外部依賴**。
- **⚙️ 設定中心可拆卸模組擴充 × `rapidocr` 即時偵測 × 兩大老檔模組化瘦身**（新增 `static/discord_settings.js`、`static/radar_scheduler_panel.js`，更新 `profile_loader.py`、`profile.example.json`、`static/ui_settings.js`、`static/v05_panels.js`、`static/bg_tasks_dock.js`、`static/v07.css`、`index.html`）：
  - `⚙️ 設定` 新增兩個零依賴可拆卸模組開關：`bgTasksDock`（🛰️ 後台任務與本機程序監視窗，預設開啟）與 `handoffQueue`（📬 頂部跨端委託單，預設關閉）；外部依賴即時偵測條同步補齊 `rapidocr`（PP-OCRv6 畫面 OCR）就緒狀態晶片。
  - 將 `static/ui_settings.js` 內的 Discord 設定與控制台拆分為獨立外掛 `static/discord_settings.js`（瘦身 55%），並將 `static/v05_panels.js` 內的排程與熱點雷達面板拆分為 `static/radar_scheduler_panel.js`（瘦身 35%），維持 0 循環依賴與零侵入外掛架構。
  - **運作條件**：純 Python 3.10+ stdlib + Vanilla JS / CSS，**0 外部依賴、Zero-Local-First 完全可用**。
- **💬 懸浮聊天小窗（Chat Dock）附件上傳修復與同步表情庫升級**（更新 `static/chat_dock.js`）：
  - 修復小窗上傳附件缺少 CSRF Token（`X-AGY-Token`）及舊版參數格式問題，改以標準表頭（`X-Room-Id`、`X-File-Name`、`X-File-Mime`）上傳，補上單則 6 檔上限、失敗原因提示與圖片／影片 `mimeType` 辨識。
  - 小窗表情面板同步讀取使用者「我的表情庫」（`agy_my_emojis_v1`），支援游標位置精準插入、連續點選不自動收合，以及點外部／`Esc`／送出自動關閉與樣式對齊修正。
  - **運作條件**：純瀏覽器原生 Vanilla JS，**0 外部依賴**。
- **🛡️ 熱點雷達反網頁提示詞注入防護與預設來源調整**（更新 `reddit_radar.py`）：
  - 新增 `_sanitize_untrusted_web_text()`：剝除零寬／雙向控制／Tag 不可見 Unicode 字元並中和跳脫標籤，將外部貼文標題、正文與評論統一包裹於 `<untrusted_web_content>` 隔離區，並於主篩選提示詞與全記憶事實查核提示詞補齊反注入規則，遇劫持企圖直接判定 `reject_noise` / `drop`。
  - 調整預設巡邏看板與通用開發者預設畫像（所有個人化偏好皆可於設定介面自由覆寫）。
  - **運作條件**：純 Python 3.10+ stdlib，**0 外部依賴**（熱點雷達仍為選配模組，預設關閉）。
- **🧹 零假設用戶環境隔離 × 免費帳號 4H 開箱預設 × 大型 HTML／SVG 智慧視覺總覽**（更新 `static/rich_composer.js`、`export_shell.py`、`smoke_test.py`）：
  - **免費帳號友善預設 × Free／Pro 自動偵測**：從現有 `/api/quota`（單條 `weekly` vs 雙視窗 `5h + weekly`／多額度池）與 ACP 可用模型清單 **0 額外請求**被動判定 `Free`／`Pro`，於側邊欄顯示訂閱徽章；免費帳號下自動鎖定排程器 Pro 專屬選項並顯示週額度提醒。分享殼預設排程收斂為 4 條通用選配任務（全數預設關閉），預設模型改為免費與 Pro 皆可用的 **`gemini-4-hydrogen-medium`**（同時提供 `High` 選項），並移除已退役的 `Argon (4A)` 與 `3.8F` 無效預設卡片與選單。
  - **零本地 GPU 假設**：本地 OpenAI 相容端點預設改為通用 `:11434/v1`（Ollama / llama.cpp / vLLM 通用標準）；未啟用 `localLlm` 模組時，檔案防呆落地提示自動隱藏本地模型選項。
  - **大型 HTML／SVG 視覺分流**：`static/rich_composer.js` 針對 `.html` / `.svg` 互動報告獨立分流提示，建議先以本地摘要或視覺渲染（~1.1K–3.4K tok）快速總覽，並放寬一般大型程式碼於「純看架構總覽」時可先採 2K–4K 視覺壓縮、精準改字時再切回精讀原始字元。
  - **Leak Gate 強化**：匯出閘門新增硬編碼環境埠口、模型名、硬體規格、個人目錄與人設詞彙防呆稽核，並於 `smoke_test.py` 改以動態 home 目錄偵測，確保 0 個人資訊與 0 `.pyc` 外洩。
  - **運作條件**：純 Python 3.10+ stdlib + Vanilla JS，**0 外部依賴、Zero-Local-First 完全可用**。

## v0.12.1 (2026-12-06 00:26:32) — 熱修穩定版（排程器模組門禁 × 根治 Windows 黑框閃現 × 真 ACP 日記熱壓縮）
- **🛡️ 修復後端排程器無視模組開關、關閉排程仍於背景偷跑的嚴重 Bug**（`scheduler.py`）：
  - `TaskScheduler._loop()` 新增即時讀取 `data/profile.json` 模組開關門禁（`_cron_modules()` / `_is_task_allowed_by_modules()`）：當 `modules.scheduler` 關閉時，後端直接略過**所有**背景定時排程（包含既有 `data/schedules.json` 內殘留為 `enabled: true` 的舊任務）。
  - 同步補齊各類排程的模組相依檢查：`cat_diary` / `bedtime_chat` 須開啟 `personas`、`auto_dream` 須開啟 `memory`、`ops_audit` 須開啟 `ops`，徹底杜絕「面板已關但背景還在偷跑燒額度」的設計缺陷。
  - **運作條件**：純 Python 3.10+ stdlib，**0 外部依賴、Zero-Local-First 完全可用**。
- **🖥️ 根治 Windows 不定期閃現 CMD / `OpenConsole.exe` 黑框**（`server.py`、`run_job.py`、`openai_client.py`）：
  - `server.py` 與 `run_job.py`（Windows `schtasks` 無頭排程入口）啟動時皆透過 `os.environ.setdefault("AGY_CLI_DISABLE_AUTO_UPDATE", "true")` 讓所有 WebUI／排程派生的 `agy.exe` 子進程（`/usage` 配額查詢、`acp`、排程任務）不再偷偷背景啟動無 `CREATE_NO_WINDOW` 的自動更新小黑窗（已實測驗證 `last_check.timestamp` 過冷卻期仍不刷新，且不影響使用者在自己終端機手動執行 `agy update`）。
  - `openai_client.py` 執行本地模型唯讀 `powershell` 工具補上 Windows `CREATE_NO_WINDOW` 旗標。
  - **運作條件**：Windows 原生支援（macOS / Linux 自動無害略過），**0 外部依賴**。
- **⚡ 修復日記自動熱壓縮假壓縮與熱快取 Token 低估 Bug**（`persona_engine.py`）：
  - 新增 `_run_detached_acp_compact()`：當日記房未掛載於前景 ACP Pool 時，改以短命獨立 `agy acp`（`initialize` → `session/load` → `session/prompt("/compact")`）執行官方真正的 `CHECKPOINT` 壓縮，取代原本會被當成純文字角色扮演的 `agy -p "/compact"`。
  - 新增 `_transcript_has_checkpoint_since()` 實證驗收：只有確認 `transcript.jsonl` 真實寫入 `CHECKPOINT` 步驟才回報成功與標記記憶召回；同步修正 `_latest_session_input_tokens()` 計入 `cache_read_tokens`，解決熱快取輪次嚴重低估上下文長度的問題。
  - **運作條件**：依賴已登入之 `agy` CLI，**0 外部 Python 依賴**。

## v0.12.0 (2026-12-04) ⚠️ [已知 Bug：排程模組門禁／Windows 閃窗／日記假壓縮，建議升級至 v0.12.1+] — 上下文即時透視鏡 × 批註框體驗升級 × `index.html` 模組化瘦身 58.5% × 長對話絲滑引擎
- **🔍 上下文即時透視鏡（Context X-Ray Drawer，0 雲端額度）**（新增 `context_inspector.py`、`static/context_xray.js`，更新 `server.py`、`static/v07.css`、`index.html`）：
  - 點擊頂部 `Ctx` 浮窗內任一分層列或「🔍 展開即時上下文透視鏡 (0額度)」鈕，於右側滑出即時透視抽屜，**0 雲端額度**直讀本機 `transcript.jsonl` / `transcript_full.jsonl`（同步支援本地模型單聊）。
  - 提供 4 大透視分頁：**🔥 吃量排行**（揪出最吃 Token 肥怪＋每輪 Token 暴增時間軸，點擊展開未截斷原文與工具呼叫明細）、**📦 壓縮摘要**（完整檢視最近一次 `/compact` 前情提要全文）、**💬 視窗明細**（關鍵字篩選與正反序切換）、**📜 規則與系統**（生效中的 `GEMINI.md`、已掛載 MCP 工具與產物統計），並內建 API Key / Bearer / Cookie 敏感憑證遮罩器。
  - **運作條件**：純 Python 3.10+ stdlib + 原生瀏覽器 API，**0 外部依賴、0 雲端額度、Zero-Local-First 完全可用**。
- **🚀 長對話絲滑效能引擎（原生離屏虛擬化 × 頂端智慧預載）**（新增 `static/long_chat_perf.js`，更新 `static/base_inline.css`、`index.html`）：
  - 歷史訊息載入全面升級為單次 `DocumentFragment` 批次掛載（25 則僅動 1 次 DOM）＋延遲步驟歷史入庫；較早歷史氣泡自動掛上 `content-visibility: auto; contain-intrinsic-size: auto 160px;` 離屏跳過排版，永遠保護最新 6 則與串流中氣泡零抖動。
  - 頂端「加載更早」升級為 `IntersectionObserver` ＋ passive `scroll` 雙保險自動預載，附 5 重防呆（切房冷卻、未滿一屏保護、單飛節流與過期回應丟棄、錯誤熔斷、捲動錨點精準鎖定）與歷史圖片 `loading="lazy"` / `decoding="async"`，長對話與手機端捲動顯著更順暢。
  - **運作條件**：純瀏覽器原生 Vanilla JS / CSS，**0 外部依賴、Zero-Local-First 完全可用**。
- **🧹 `index.html` 三階段徹底模組化瘦身（淨減 6,555 行，瘦身 58.5%！）**（新增 `static/base_inline.css` 與 13 支零依賴 `static/*.js`，更新 `index.html`）：
  - 將原本 11,198 行的 `index.html` 精簡至 **4,643 行**，依職責乾淨拆出 14 支零依賴獨立模組：`base_inline.css`、`timeline_minimap.js`、`emoji_tray.js`、`ask_question_card.js`、`steps_history.js`、`turn_stats.js`、`chat_reactions.js`、`rich_composer.js`、`topbar_popovers.js`、`markdown_renderer.js`、`reply_forward.js`、`activity_timers_steps.js`、`activity_bar_panel.js`、`long_chat_perf.js`。
  - 未來新功能將一律採獨立外掛模組模式，大幅降低二次開發與未來版本升級門檻；完整升級決策與模組遷移對照表詳見 `UPGRADE_GUIDE.md`。
- **💬 引用批註框 Emoji 精準插入、拖曳／按鈕排序與前後插字升級**（`static/quote_annotator.js`、`static/v07.css`、`index.html`）：
  - 修復在批註框內點選「我的表情庫」時 Emoji 跑出到外層主輸入框的問題；支援游標中間插入、連續點選與原生 `Ctrl+Z` 復原，離開批註框後自動切回主輸入框。
  - 新增卡片標題列 `▲` / `▼` 上下移按鈕（單張空卡自動隱藏）與拖曳排序（附紫線落點提示），強化多卡間隙前後插字、方向鍵跨卡、`Esc` 跳出與 `Backspace` 二段紅框防誤刪。
- **📬 委託待辦區（MCP 跨端協作派工板）與 🎛️ 頂部 Discord 控制台快捷鈕**（新增 `handoff_queue.py`、`static/handoff_queue.js`，更新 `server.py`、`static/ui_settings.js`、`index.html`）：
  - 頂部新增「📬 委託單」派工板（預設安全掃描 `data/handoff_requests/` 或既有交接目錄，支援一鍵複製領單指令、檢視產出與開單，0 外部依賴）。
  - 啟用 Discord 機器人後，頂部右側自動浮出「🎛️ DC 控制台」快捷鈕，即時顯示連線綠點與待審核草稿數徽章；未啟用時自動隱藏不佔空間。

## v0.11.0 (2026-12-03) ⚠️ [已知 Bug，建議升級至 v0.12.1+] — Discord 機器人橋接 × 混合語境旁聽 × Prompt Cache TTL 偵測 × 榮譽畢業席 × VisualPack V1.2.1 融合
- **🤖 零外部依賴 Discord 機器人橋接器 × 混合語境旁聽引擎 × AI 控制台**（新增 `discord_bridge.py`，更新 `server.py`、`index.html`、`static/ui_settings.js`、`static/v07.css`）：
  - 純 Python 3.12 stdlib 實作 Discord Gateway v10（TLS WebSocket 心跳／斷線續傳 `RESUME`）與 REST API，支援本地模型（0 雲端額度）、Gemini API 與 ACP 三引擎切換；預設關閉、未填 Token 不連線，Token 僅存本機 `data/discord_config.json` 並全程防外洩遮罩。
  - **三區混合語境旁聽引擎（`評分基準 × 人格靈魂提醒 × 模型上下文語境`）**：共用 7 因子權重評分與角色靈魂節奏錨點（支援內建人設與外部角色資料包），自動分流為 `🔴 明顯雜訊 0 額度秒靜音`、`🟡 語境灰區交由模型審慎判定（可選回覆／單按表情反應／安靜略過）`、`🟢 高意向明確接話`，支援防噪去抖合併連發與多模態附件看圖。
  - **正交三層權限與互動模型**：`👑 所有者 ID`（最高指令／收回／管理權，僅限 WebUI 手動設定）與 `⭐ 互動白名單`（僅影響免 `@` 旁聽與權重加分，零管理權限，支援模型依互動動態加人＋每日上限 3 人＋使用者一鍵開關／鎖定禁重加）完全解耦，並預留獨立社交關係欄位供外部角色包對接。
  - **每伺服器獨立策略覆寫與即時控制台抽屜**：支援每個 Discord 伺服器單獨設定強制 `@`（含所有者）、白名單免 `@` 或全體旁聽與各自判定方式；控制台提供即時訊息流、以 Bot 身分代發／編輯／收回、注入單回合私訊提示、強制審核草稿佇列、自主免費聯網查證（`[[SEARCH]]`/`[[FETCH]]`）與外部角色資料包接口（支援掛載獨立角色卡與記憶目錄）。
- **⏱️ 被動式 Prompt Cache TTL 估測器與漂移偵測**（新增 `cache_ttl.py`，更新 `analytics_engine.py`、`telemetry.py`、`server.py`、`static/chat_dock.js`、`index.html`）：
  - 0 額外探針 Token，純從日常對話與既有 `transcript.jsonl` 透過二分收斂學習各雲端模型家族的真實 Prompt Cache TTL 區間 `[lowAliveSec, highExpiredSec]`，當供應商靜默縮短快取存活時間時自動標記 `drift = "shortened"` 提醒。
- **🎞️ 影片與 PDF 工作流 × VisualPack V1.2.1 演算法完整融合**（`media_txt2png.py`、`media_prep.py`、`video_prep_jobs.py`、`static/video_prep.js`）：
  - `media_txt2png.py` 導入 V1.2.1 **動態彈性行距無損收編孤兒尾頁**（門檻 `22%–36%`、行高底線 `1.04x`）、實測字寬程式碼單雙欄自動切換與緊緻邊距（`PAD=10 / COL_GAP=12`）。
  - `media_prep.py` 導入 V1.2.1 **墨水覆蓋率偵測**（`< 0.08%` 空白頁自動移除）、**最小有字矩形無損殘尾拼貼**（`< 1.2%` 孤兒尾頁等比例拼回前頁底部、高度上限 `32%` 防模糊，套用於 `pdf-extract` 與 `img-slice`），以及長圖零依賴去左右白邊、低邊緣能量防斬字切線（乾淨切線 `0px` 重疊）與短尾吸收。
  - 影片背景預處理新增**即時剩餘時間（ETA）倒數**，且刪除未送出的影片晶片或關閉分頁時自動取消任務並清理 `_vprep` 暫存目錄。
- **📡 多平台熱度雷達升級：Commander 任務清單 × 全記憶事實查核 × X Snowflake 時間戳**（`reddit_radar.py`、`static/v05_panels.js`、`web_search_free.py`）：
  - 新增 Commander 追蹤任務清單、推播前全記憶事實查核防幻覺與前端透明稽核紀錄盒；導入 Twitter 64-bit Snowflake ID 反算發文毫秒時間免疫 X 前端改版，強化 Linux.do 雜訊標籤過濾與免費網頁正文萃取（`extract_best_text`）。
- **⚡ 背景任務可觀測性 × 上傳內容去重與零誤殺孤兒大檔回收器**（新增 `blob_gc.py`，更新 `acp_pool.py`、`openai_client.py`、`server.py`、`ops_engine.py`）：
  - 後端即時追蹤 ACP 子代理（Subagent）活動與本地模型背景呼叫來源／用量。
  - 上傳改採 `data/uploads/_blobs/<sha256[:16]><ext>` 內容去重（完整保留舊對話路徑與原片），附 Fail-Closed 孤兒回收工具（預設 `dry_run=True`）；系統巡檢 `data/uploads` 警戒門檻調升至 `2 GB`。
- **🌸 助手空間「永久榮譽畢業席」（Honorary Alumni）與前端防呆／渲染修補**（`persona_engine.py`、`analytics_engine.py`、`chatrooms_engine.py`、`scheduler.py`、`memory_engine.py`、`static/analytics.js`、`static/personas.js`、`static/chatrooms.js`、`static/chat_dock.js`、`static/v07.css`、`index.html`）：
  - 退役模型優雅收納至「🌸 榮譽畢業殿堂」，永久保留戰績、親筆日記與紀念私訊相簿，日常選模型、群聊 `@全員`、圓桌討論與排程聚焦現役模型。
  - 修復含方括號 `[BVxxx]`／空白檔名的影片防呆卡片與 `file:///` 連結破裂、支援裸 Windows 絕對路徑圖片行內渲染、修正助手空間標題列右側避讓浮動鈕。

## v0.10.0 (2026-11-28) ⚠️ [已知 Bug，建議升級至 v0.12.1+] — 多模態影片工具箱 × 懸浮討論室小窗 × 多引述雙格批註 × 1v1 熱快取私訊 × 外部依賴智慧設定中心
- **反白多引述雙格批註盒 × 0 額度本地隨堂解惑與免費聯網查證**（新增 `static/quote_annotator.js`，更新 `server.py`、`index.html`、`static/v07.css`）：
  - 在主對話（含 AI 回覆、Thinking 思考鏈與歷史樓層）反白任意文字即彈出工具列：`↩ 加入批註`、本地模型在線時的 `🏠 問本地模型 (0額度)` 與開窗時的 `💬 貼到小窗`。
  - 主輸入框支援疊加多張「內嵌雙格批註盒」（上引文＋下專屬批註欄，短引述自動收窄並排不浪費空間、長引述自動全寬，支援 `Tab` 跳欄、`Ctrl+Enter` 送出與防誤刪隔離），送出後自動還原為雙層批註氣泡。
  - 新增無狀態 `POST /api/local/explain` 與 `POST /api/local/explain/verify`：秒回白話解釋／繁中翻譯／專有名詞，並支援免費 `web_search_free.py` 最多 2 輪自主聯網追搜補正（嚴守 0 雲端額度、不污染對話脈絡、用完即丟不落檔）；彈窗支援拖曳移動、右下角自由縮放與尺寸記憶，固定不因點外部誤關。
- **FB Messenger 風格「無限多窗懸浮聊天小窗 × 右上角快捷訊息中心 × 頭像氣泡」**（新增 `static/chat_dock.js`，更新 `index.html`、`static/v05_panels.js`、`static/chatrooms.js`、`static/v07.css`）：
  - 將聊天室、1v1 私訊、Agent 互聊與角色日記整合至設定鈕正下方的快捷入口面板（即時搜尋、6 分類篩選、未讀紅點與 `↗ 切換至討論室全頁`），大幅釋放左側工作對話欄。
  - 支援**無限多窗同時並開**（依視窗寬度智慧停靠，超出托盤寬度自動以階梯浮窗開啟絕不擠掉舊窗，點任一視窗置頂），每窗皆支援自由拖曳移動、縮放與一鍵回靠、標題 `▾` 下拉快捷選單，縮小後化為右上角頭像氣泡（上限 16 個，自動避讓 Minimap 刻度條）。
- **1 對 1 私訊「TTL 短命熱快取會話 × 0 額度滾動記憶膠囊」省額度引擎**（`chatrooms_engine.py`、`server.py`、`index.html`、`static/chatrooms.js`、`static/v07.css`）：
  - 連聊期間於 TTL 視窗內自動復用短命會話吃滿熱快取折扣，超時或滿輪自動退休換新避免冷快取反咬額度；支援三段檔位、倒數保溫條與側車檔 `{roomId}.memory.json`（本地模型在線時背景 0 額度濃縮較早對話，無本地模型時自動維持滑動視窗、絕不偷燒雲端額度）。
- **本地模型上下文「塊狀穩態視窗」與 Prefix KV-Cache 修復**（`openai_client.py`、`index.html`）：
  - 以共用單一真相來源 `_select_window_history`（整塊推進）取代每輪滑動踢頭，解決長對話每輪破壞 `llama.cpp` Prefix KV-Cache 的問題（快取命中率回升至 90%+）；改讀 `timings.predicted_per_second` 顯示真實純吐字速率，並在舊對話滑出視窗時於上下文彈窗自動提示免費濃縮。
- **工作台設定中心升級「核心通用恆開 ＋ 外部依賴即時偵測 × 10 模組分組」**（`profile_loader.py`、`server.py`、`static/ui_settings.js`、`static/analytics.js`、`profile.example.json`、`static/v07.css`）：
  - 將所有人都需要的核心體驗（多引述批註、右側時間軸刻度尺、自成長表情包）改為內建恆開，聚焦 10 個按場景／環境取捨的擴充模組（`⚡ 零外部依賴`、`🔌 需外部軟體或本地模型`、`🐾 多 Agent 討論室與角色互動`）。
  - 後端新增純 stdlib <10ms `detect_external_deps` 即時探測 `ffmpeg`、`ffprobe`、`sherpa-onnx` 離線語音模型、`rg (ripgrep)` 與本地模型連線狀態；分享版預設關閉需外部軟體的 `videoPrep`（既有自訂主機若有 `ffmpeg` 升級時自動繼承），`⚡ 開發者工作台` 預設亦會依是否已裝 `ffmpeg` 智慧勾選。
- **主工作對話「AI Studio 級」內嵌游標影片自動預處理晶片**（新增 `video_prep_jobs.py`、`static/video_prep.js`，更新 `server.py`、`index.html`、`static/v07.css`）：
  - 拖放或選取影片直接插入文字游標正中間（`.rich-video-chip`，可與文字、圖片自由穿插），自動背景執行 `video-pack` 4×3 帶時間戳總覽圖、軟字幕抽取或本地 CPU 語音聽寫，以及可選的 1584 視覺壓縮圖（實測 18 分鐘片 `111.1K → 2.2K tok`，最高省 **98%** Token）。
  - 後端採**嚴格單併發 FIFO 排隊佇列**保護 CPU 效能（多片同時拖入自動依序接棒），點擊卡片或 `⚙️` 齒輪可就地切換模式／聽寫引擎並支援 **0.02s 瞬間打斷重跑**，就地預覽總覽圖、壓縮圖、逐字稿與 Token 節省對比（本地模型單聊自動鎖純文字輸出，嚴守能力邊界）。
- **Agentic 影片偵察工具箱 ＋ 本地 CPU 語音聽寫 ＋ 純本機 `txt2png` 1584 壓縮**（新增 `media_asr.py`、`media_txt2png.py`，升級 `media_prep.py`）：
  - `media_prep.py` 完整補齊 `video-pack`（無偏見 4×3 總覽圖＋軟字幕＋音軌）、`video-sheet --mode scene`（換頁去重切幀）、`video-burst`（亞秒連拍條）、`video-frame --crop`（1:1 局部顯微鏡）、`video-subs` 與可選 0 額度快速分診 `video-triage`。
  - `media_asr.py`（選配，零硬依賴）：支援 `SenseVoice-Small (INT8)`（4 執行緒 ~41× 極速＋原生標點與 ITN）與 `FireRedASR2-AED (INT8)`（高精度主力），採串流 Silero-VAD（0.28 調優門檻），無套件或無模型時自動結構化退化不報錯。
  - `media_txt2png.py`：純本機免 Chrome／免 CDP（Windows 原生 Win32 GDI32 + ClearType 轉 4-bit 灰階 PNG，Linux/macOS 自動退化 Pillow），將長逐字稿／長文本壓縮為高密度 1584×1584 視覺頁供雲端多模態模型省額度閱讀。
- **多 Agent 討論室影片上傳、Range 串流播放與全體感官升級**（`chatrooms_engine.py`、`server.py`、`static/chatrooms.js`、`index.html`、`static/v07.css`）：
  - 新增零 Base64 串流上傳（`POST /api/chatrooms/upload_raw`，支援上限 100 MB）與 `GET /api/chatrooms/media/` 標準 HTTP `Range` (`206 Partial Content`) 分塊串流，支援原位 `<video controls>` 即時起播與拖曳進度條。
  - 內建磁碟快取 `_prepare_video_pack_cached()`（多角色輪流討論同一支片只處理一次），自動將 4×3 總覽圖與精簡 `[MM:SS]` 逐字稿帶入討論上下文。
- **本地模型單聊升級：Agentic 影片工具鏈 ＋ 記憶膠囊來源防蒸發**（`openai_client.py`）：
  - 唯讀安全工具新增 `inspect_video` 與 `view_image`，支援多模態視覺結果回傳（不膨脹歷史紀錄；自動以純文字逐字稿傳遞給本地模型）。
  - 本地記憶膠囊新增訊息時間戳、關鍵結論極短出處保留規則，並附上原始對話紀錄路徑供隨時溯源。
- **四層長期記憶架構：Layer 3 主題筆記 × Layer 1 索引式 `MEMORY.md`**（`memory_engine.py`、`server.py`、`index.html`、`static/v05_panels.js`、`static/v05.css`）：
  - 新增 `data/memory/notes/*.md` 主題筆記層（含 slug／路徑安全防禦、全文檢索與從既有星圖一鍵歸檔）與 6 支 REST API；Layer 1 `MEMORY.md` 升級為 ≤ 200 行／≤ 25 KB 輕量目錄索引，AutoDream 同步支援四階段自動歸檔更新；記憶海面板新增四層狀態膠囊與內嵌 Markdown 筆記編輯器。
- **數據分析中心 `t/s` 純吐字速率統計口徑統一**（`analytics_engine.py`、`static/analytics.js`、`index.html`）：
  - 統一 KPI 均速、出勤分佈、模型速率排行與性價比表為相同口徑（雲端排除慢工具與審批等待取純吐字 P75 / P90，本地取精準直測，懸停同時顯示含等待原始均速對照）。
- **互動體驗打磨與本地排隊機制簡化**（`index.html`、`static/v05_panels.js`、`static/v05.css`、`static/v07.css`、`static/chatrooms.js`、`chatrooms_engine.py`、`media_prep.py`）：
  - 修復表情選擇器連點／整理模式連刪意外收合 Bug，連點期間穩定網格位置不跳動並新增快速關閉鈕。
  - 左側對話清單移除橫跨卡片的 4 鍵懸浮條，改為最右側緊湊 `⋮` 三點鈕＋右鍵外彈直式中文選單，徹底防誤觸且不擠壓標題。
  - 簡化本地模型排隊機制：移除人為禁飛窗硬封鎖，改由本地單併發自然排隊。

## v0.9.0 (2026-11-26) ⚠️ [已知 Bug，建議升級至 v0.12.1+] — 對話可觀測性 × AI Studio 直連 × 多模態前處理大升級
- **對話即時活動列抽屜 ＆ 5 桶耗時明細**（`index.html`、`static/v07.css`、`acp_pool.py`、`telemetry.py`）：
  - 底部狀態列升級為可展開的「本輪活動明細抽屜」，即時拆解 5 類耗時（🚀 啟動 / 🧠 思考 / 🔧 工具 / ✍️ 輸出 / ⏳ 準備中）並追蹤背景任務與近期工具，點擊工具可定位高亮對應卡片；每輪回覆結尾同步附上精簡耗時氣泡與懸停明細。
  - 修復部分模型（如一次回傳整段思考的快速模型或背景分身切回）將思考／輸出時間誤算為 100%「啟動」的問題，並於後端 `acp_pool.py` 實時精準記錄前後景所有併發房間的完整 5 桶耗時至 `thought_timings.json`（含 `✍️ 輸出`），徹底解決背景房間切回或重啟後 `✍️ 輸出` 退化成「其餘」的問題。
  - 修復歷史對話重載（`telemetry.py`）與角色日記全文歸檔（`persona_engine.py`）因讀取精簡版 `transcript.jsonl` 而於長訊息／長思考中間出現 `<truncated N bytes>` 截斷標記與 Markdown 錯亂的問題（改為自動按需自 `transcript_full.jsonl` 精準還原全文）。
  - 新增「實時執行步驟面板」與「歷史步驟回溯清單」（自動記錄每步耗時並可點擊跳轉）。
- **對話互動體驗全面精進**（`index.html`、`static/v07.css`、`static/v05_panels.js`、`static/chatrooms.js`、`server.py`）：
  - 新增 `/compact` 時機建議彈窗（依上下文長度與接下來的打算給出省額度建議）。
  - 新增訊息表情反應（`[☺ 表情反應]` 持久化至 `data/message_reactions.json`，下次發話自動帶給 Agent）、互動式選擇題卡片（`ask_question`）、成對問答轉發預覽、程式碼區塊／行內代碼一鍵複製、智慧自動捲動鎖定與斷線重連自動重同步。
  - 修復側邊欄對話／討論室標題過長時，尾巴的 `⚡ 執行中`／`💬 回覆中` 動態膠囊被 `overflow: hidden` 裁切隱藏的問題（改以 Flex 縮略鎖定膠囊不被擠出）。
- **新增 Google AI Studio（Gemini REST API）免費直連專線**（新增 `gemini_api.py`、`server.py`、`persona_engine.py`、`static/ui_settings.js`）：
  - 零外部依賴直連 `generativelanguage.googleapis.com/v1beta`，可在右上角 `⚙️ 設定` 填入自己的 API Key 測試連線、按角色設定分流並追蹤每日軟上限用量（預設未填 Key 不啟用）。
- **新增多模態媒體與大文件上傳前處理引擎**（新增 `media_prep.py`、`server.py`、`index.html`）：
  - 新增二進位串流上傳端點（`/api/upload/raw`），自動探測圖片尺寸、PDF 頁數、影音時長並估算 Token 消耗，內建影片抽幀拼圖、長圖切片、PDF 抽圖與大文字切分工具。
- **新增零雲端多來源熱點雷達（選配模組）**（新增 `reddit_radar.py`、`server.py`、`static/v05_panels.js`）：
  - 支援以隔離背景分頁抓取討論區熱點（預設 `enabled: False`，無外部依賴，需於環境備妥後手動啟用）。
- **檔案館日記歸檔 ＆ 討論室主動私訊升級**（`persona_engine.py`、`chatrooms_engine.py`、`static/personas.js`、`static/chatrooms.js`）：
  - 新增 `/api/personas/diaries` 日記歷史歸檔與回填、自然遺忘摘要召回機制、寫完日記後自動熱壓縮，以及討論室主動私訊提示與日記鏡像。
- **數據分析、排程偵測與升級體驗強化**（`analytics_engine.py`、`static/analytics.js`、`scheduler.py`、`server.py`）：
  - 掉條倍率求解升級為 Huber-IRLS 強健回歸（抗單次官方額度 API 抖動）；切換 200K 視窗模型提示能正確辨識剛完成 `/compact` 的狀態；排程器新增額度池異常／提早重置偵測；新增 `/api/skills/list` 共用技能清單。
  - `VERSION.json` 新增 `prevSha256` 基準雜湊，支援「1 秒三方分類升級」（自動分辨未魔改檔與用戶自訂檔）。

## v0.8.1 (2026-11-24) ⚠️ [已知 Bug，建議升級至 v0.12.1+] — 快速熱修補丁版
- **修復「☰ 收合／展開側邊欄」點擊後全黑畫面 Bug**（`index.html`）：
  - 修正 CSS Grid 三欄收合時因分隔線 `display: none` 導致主視窗被擠進 `0px` 欄位而黑屏的問題，並限定只隱藏 `#sidebarResizer`（不再誤藏內頁拖曳條），切換時同步觸發 `resize` 重繪圖表。
- **修復勾選「🧠 帶入長期記憶與畫像」時偶發尾巴多出幽靈 `/compact` Bug**（`acp_pool.py`、`index.html`）：
  - 在送進 `agy acp` 前自動將注入的記憶／畫像前綴內之獨立斜線指令轉為全形 `／`（完全不影響檔案路徑與 `tok/s`），避免底層斜線解析器誤判；同時對使用者主動輸入的純 `/command` 自動跳過記憶前綴注入。
- **修復 Claude 獨立小池模型（如 Opus）實測解鎖門檻過高 Bug**（`analytics_engine.py`）：
  - 將防雜訊與純單模解鎖門檻改為按額度池容量動態縮放（`_pool_wt_thresholds`），讓容量較小的 Claude 獨立池模型可正常解鎖純時段實測單價。
- **升級指南新增「⚡ 方式 A：極速差分補丁」**（`UPGRADE_GUIDE.md`、`VERSION.json`）：小版更新只需比對 SHA256 覆蓋有異動的少數檔案，免整包重搬。

## v0.8.0 (2026-11-24) ⚠️ [已知 Bug，建議升級至 v0.12.1+]
- **新增右上角「⚙️ 設定」模組開關 ＆ 介面主題切換**（`static/ui_settings.js`、`profile_loader.py`、`/api/profile/ui`）：
  - 首次啟動預設為清爽的**專業中性精簡版**（僅開啟「對話工作台」＋「數據分析中心」）。
  - 可隨時在右上角 `⚙️ 設定` 按需啟用／停用 6 大選配模組（本地模型、記憶星海、角色檔案館、多 Agent 討論室、排程與早報、系統總覽），並支援切換介面風格；設定持久化於 `data/profile.json`，未來升級完整保留。
- **左欄精簡化 ＆ VS Code 風格底部狀態列**：
  - 帳號卡片精簡單行、額度池改為可展開的迷你雙池晶片（週額度／5h 池），ACP 狀態與日誌移至底部狀態列＋寬敞日誌彈窗，大幅釋放左側對話清單空間。
- **新增「多 Agent 討論室 ＆ Agent 互相私訊」**（`chatrooms_engine.py`、`static/chatrooms.js`）：
  - 支援多角色討論室、1v1 私訊、`Ctrl+V` 截圖／拖曳上傳多模態看圖討論，以及帶跳數上限防護的 Agent 互相私訊頻道（預設關閉，可在 `⚙️ 設定` 啟用）。
- **新增「系統總覽（Ops）」面板**（`ops_engine.py`、`static/ops.js`）：0 雲端 Token 並行探測節點、24 小時排程衝突檢查、儲存體積監控與一鍵健康巡檢。
- **全面升級「數據分析中心（Analytics）」**：
  - 5 種時間維度帳本（創帳號至今／每週週一至週日／每日／每次官方重置週期，動態依個人本機紀錄自動對齊，無硬編碼日期）。
  - 6 欄「掉條倍率 ＆ 每 1% 額度偷啃 ＆ 思考／輸出」對照表：內建「📏 統一尺規 (`1.0x` = Gemini 池每 1% 週額度容量)」與「💧 獨立小池（跨池掉條速度 ＋ 池內相對基準）」雙視角說明。
- **核心效能、架構與可攜性升級**：
  - `/api/status`、`/api/quota`、`/api/ops/overview` 全面改為非阻塞 Stale-While-Revalidate 快取（8 執行緒併發無死鎖驗證）。
  - 512K 上下文保護門檻校準（`autoCompactFloor=220K`、`geminiSoftLimit=320K`、`geminiSwitchWarnTokens=60K`）。
  - 抽離個人環境設定至 `profile_loader.py` + `data/profile.json`（附 `profile.example.json`），全模組 0-cycle 純 DAG，內建 `smoke_test.py` 5 秒回歸快篩與 `UPGRADE_GUIDE.md` Agent-to-Agent 升級協議。
