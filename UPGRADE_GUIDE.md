# UPGRADE_GUIDE.md — 給接收端 AI Agent 的安全無痛升級協議

> 適用版本：`v0.14.1`（封裝時間 `2026-12-16 04:39:25`）｜資料結構版本：`schemaVersion = 1`
> ⚠️ **重要修復提醒**：`v0.12.0` 及以前版本均存在已知 Bug（排程模組開關未在後端生效、Windows 黑框閃現、日記自動 `/compact` 假壓縮），**強烈建議所有 `<= v0.12.0` 用戶升級至 `v0.14.1`**。

如果你是正在幫用戶升級既有 `agy_webui/` 的 AI Agent，請嚴格遵守檔案分層紅線，並先閱讀下方 **`v0.12.0` 升級決策樹**，再使用 **「⚡ 方式 A：智慧三方分類升級（自動判斷用戶有沒有魔改過！）」**，完全不必浪費時間盲目逐檔重讀。

## ⚠️ v0.12.0 結構重構特別提醒（請 Agent 先評估再動手！）
`v0.12.0` 將原本 11,198 行的 `agy_webui/index.html` 模組化瘦身至 **4,643 行（淨減 58.5%）**，並抽離出 **14 支零依賴 `static/*.js` / `static/base_inline.css`**，資料層（`agy_webui/data/**`、`profile.json`）**100% 向後相容、無須任何資料遷移**。

- **🚫 切勿逆向 backport**：若用戶原本有改過舊版 `index.html`，**千萬不要試圖把 `v0.12.0` 的 diff 一行行抄回舊版 11K 行 `index.html`**（工作量極大且容易漏接橋接）。
- **✅ 推薦升級決策（執行下方方式 A 的三方分類後自行判斷）**：
  1. **沒改過核心檔** → 直接以新版核心檔覆蓋（保留 `data/`），1 分鐘收工。
  2. **有自己客製化（例如自架 Cloudflare Tunnel／反向代理／Access 白名單認證／自訂 MCP 路由／手機版 RWD 微調）** → **強烈建議改採「搬家法（Rebase）」**：以 `v0.12.0` 為新基底，保留原本的 `data/` 與外部隧道／認證設定，只把用戶在 `server.py` 或 CSS 裡自己加的那幾十行獨立改動搬進新版（通常 3–5 分鐘即可完成，跨過 `v0.12.0` 後未來新功能皆為獨立外掛，升級將永久輕鬆）。
  3. **重度魔改且暫時不想大換血** → 可先只單獨移植想要的新獨立模組（例如只要 `context_inspector.py` + `static/context_xray.js`），暫緩 `index.html` 換血。
- **🌐 反代／Cloudflare Tunnel／手機端用戶備註**：`static/` 新增了 16 支原生模組，請確認反向代理或 CSP 規則是動態放行整個 `/static/*`（預設 `server.py` 已自動支援，無須手動列白名單）；新版 `static/long_chat_perf.js` 內建離屏虛擬化與圖片懶載入，手機瀏覽長對話會顯著更順暢。

### 🗺️ 舊 `index.html` 功能區塊 → 新 `static/` 模組遷移速查表
若用戶曾在舊版 `index.html` 做過客製化，請直接到對應新檔案定位搬遷：
- 原內聯 `<style>`（含行動端媒體查詢） → `static/base_inline.css`
- 右側對話時間軸縮圖尺 → `static/timeline_minimap.js`
- 個人自成長表情庫面板 → `static/emoji_tray.js`
- 互動選擇題提問卡 (`ask_question`) → `static/ask_question_card.js`
- Topbar 全對話執行步驟歷史面板 → `static/steps_history.js`
- 5 桶耗時統計持久化與分層渲染 → `static/turn_stats.js`
- 訊息表情回應與 Messenger 浮動選單 → `static/chat_reactions.js`
- 富文字輸入框、游標管理、圖影上傳與晶片序列化 → `static/rich_composer.js`
- Topbar 彈窗群、額度卡片、Ctx/壓縮浮窗、Cache TTL 倒數 → `static/topbar_popovers.js`
- Markdown 渲染器、程式碼複製與本機連結委派 → `static/markdown_renderer.js`
- 回覆／引用解析、防護卡片與轉發彈窗 → `static/reply_forward.js`
- 活動計時器、背景任務追蹤與即時執行步驟 (`LiveProgress`) → `static/activity_timers_steps.js`
- Activity Bar 狀態列、活動詳情抽屜面板與忙態心跳 → `static/activity_bar_panel.js`
- 歷史訊息批次渲染與長對話離屏虛擬化／頂端自動預載 → `static/long_chat_perf.js`

## 1. 檔案分層紅線（絕對遵守）
- **上游無狀態核心（可更新）**：列於 `VERSION.json` 的 `coreFiles`（即 `agy_webui/*.py`、`agy_webui/index.html`、`agy_webui/static/*.css`、`agy_webui/static/*.js`）。
- **用戶私有狀態（嚴禁覆蓋或刪除！）**：
  - `agy_webui/data/**`（包含 `profile.json`、`local_provider.json`、`gemini_api_config.json`、`discord_config.json`、`discord_feed.json`、`discord_sessions.json`、`discord_inbox/`、`discord_personas/`、`cache_ttl_state.json`、`webui_settings.json`、`schedules.json`、`quota_baselines.json`、`quota_snapshots.jsonl`、`reddit_radar*.json`、`message_reactions.json`、`thought_timings.json`、`memory/`、`personas/`、`chatrooms/`、`local_chats/`、`reports/`）
  - `agy_webui/uploads/**`
  - `agy_webui/static/avatars/**`（用戶自訂角色頭像）

---

## ⚡ 方式 A：智慧三方分類升級（推薦！1 秒分辨有無魔改）

### 本次異動檔案總覽（從 `v0.14.0` 升至 `v0.14.1`）
- 新增 **0** 個模組 ｜ 更新 **23** 個核心檔 ｜ 維持不變 **47** 個核心檔（不變的檔案完全不必碰）
- **有更新的核心檔**：
  - `agy_webui/acp_pool.py`
  - `agy_webui/analytics_engine.py`
  - `agy_webui/chatrooms_engine.py`
  - `agy_webui/discord_bridge.py`
  - `agy_webui/local_harness.py`
  - `agy_webui/media_asr.py`
  - `agy_webui/media_ocr.py`
  - `agy_webui/media_prep.py`
  - `agy_webui/openai_client.py`
  - `agy_webui/ops_engine.py`
  - `agy_webui/reddit_radar.py`
  - `agy_webui/scheduler.py`
  - `agy_webui/server.py`
  - `agy_webui/smoke_test.py`
  - `agy_webui/static/agy_common.js`
  - `agy_webui/static/analytics.js`
  - `agy_webui/static/chat_dock.js`
  - `agy_webui/static/chatrooms.js`
  - `agy_webui/static/discord_settings.js`
  - `agy_webui/static/file_preview_studio.js`
  - `agy_webui/static/local_canvas_drawer.js`
  - `agy_webui/static/personas.js`
  - `agy_webui/video_prep_jobs.py`

`VERSION.json` 同時內附 **舊版基準 SHA256 (`prevSha256`)** 與 **新版 SHA256 (`sha256`)**，請直接執行以下 3 步：

1. **一鍵三方分類（在用戶工作區根目錄執行，把 `<NEW_SHELL>` 換成本資料夾名稱）**：
   ```bash
   python -c "import hashlib, json, pathlib; nd=pathlib.Path('<NEW_SHELL>'); v=json.loads((nd/'VERSION.json').read_text(encoding='utf-8')); new_s=v['sha256']; prev_s=v.get('prevSha256') or {}; buckets={'NEW':[],'SAFE_OVERWRITE':[],'CUSTOMIZED_MERGE':[],'ALREADY_LATEST':[],'UNCHANGED_SKIP':[]}; [buckets['ALREADY_LATEST' if cur==nh else ('NEW' if not cur else ('UNCHANGED_SKIP' if prev_s.get(r)==nh else ('SAFE_OVERWRITE' if cur==prev_s.get(r) else 'CUSTOMIZED_MERGE')))].append(r) for r,nh in new_s.items() for cur in [hashlib.sha256(pathlib.Path(r).read_bytes()).hexdigest() if pathlib.Path(r).is_file() else '']]; [print(f'[{k}] ({len(v)}):', ', '.join(v) if v else '-') for k,v in buckets.items()]"
   ```
2. **依分類結果處置（最省時間、零誤蓋）**：
   - 先將待更新的既有舊檔備份至 `agy_webui/_patch_backup_0.14.1/`（不需備份 `data/`）。
   - **`[UNCHANGED_SKIP]` 與 `[ALREADY_LATEST]`**：完全不用動！
   - **`[NEW]`**：用戶目錄尚無此檔 → 直接從 `<NEW_SHELL>/<file>` 複製過去。
   - **`[SAFE_OVERWRITE]`**：用戶沒有魔改過該檔（SHA256 與舊版原版完全一致）→ 直接從 `<NEW_SHELL>/<file>` 覆蓋，1 秒完成！
   - **`[CUSTOMIZED_MERGE]`**：**只有這些檔被用戶自己改過** → 請先對比用戶既有檔與新版檔的 diff，保留用戶客製段落（如顏色、標題、自訂邏輯）再合併新版功能；若不確定可先回報清單請用戶決定「直接蓋掉」或「保留客製合併」。
3. **執行 5 秒回歸快篩**：
   ```bash
   python agy_webui/smoke_test.py
   ```
   確認 6/6 全數 `PASS` 後，請用戶**手動重啟 `server.py`** 並在瀏覽器按 **`Ctrl+F5`** 強制重載前端快取即可完成！（切記不要在執行中自行強殺用戶的 server。）

---

## 📦 方式 B：從更早版本（或完全未客製）直接完整覆蓋升級
1. **先備份舊核心**：將既有 `agy_webui/` 裡列在 `VERSION.json -> coreFiles` 的檔案先備份到 `agy_webui/_backup_<timestamp>/`（嚴禁動 `data/`）。
2. **覆蓋核心檔案**：將本包 `agy_webui/` 內的 `coreFiles` 全數複製到目標 `agy_webui/`。
3. **檢查設定補鍵（向下相容）**：
   - 本版所有新增模組（`context_inspector.py`、`handoff_queue.py`、`static/context_xray.js`、`static/handoff_queue.js`、14 支 `index.html` 抽離模組，以及 `discord_bridge.py`、`cache_ttl.py`、`blob_gc.py`、`media_asr.py`、`media_txt2png.py`、`video_prep_jobs.py`、`static/video_prep.js`、`static/chat_dock.js`、`static/quote_annotator.js`、`gemini_api.py`、`reddit_radar.py`、`media_prep.py`）皆具 Zero-Dependency 安全預設值（未填 Discord Bot Token、未安裝 `ffmpeg` / `sherpa-onnx` / `rg`、未填 API Key、無本地模型皆可正常啟動不報錯）。
   - 四層長期記憶新增之 `agy_webui/data/memory/notes/` 會於首次使用時自動建立，不會覆蓋既有的 `graph.json` 或 `MEMORY.md`。
   - 若用戶尚無 `agy_webui/data/profile.json`，可參考 `agy_webui/profile.example.json` 按需建立。
4. **執行 5 秒回歸驗證**：
   ```bash
   python agy_webui/smoke_test.py
   ```
   確認 6/6 全數 `PASS` 後，請用戶手動重啟 `server.py` 並按 `Ctrl+F5` 即可！

## 3. 回滾方案
若升級後出現任何異常，直接把備份資料夾（`agy_webui/_patch_backup_0.14.1/` 或 `_backup_<timestamp>/`）蓋回原位並重啟 `server.py` 即可 100% 還原。
