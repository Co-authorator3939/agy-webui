# Security and privacy · 安全與隱私

This is a single-user application. Keep the desktop listener on loopback. Anyone who controls a paired device or a trusted local process may be able to access sensitive chats or run tasks with your permissions.

## 分享畫面和匯出資料

「遮路徑／帳號」只處理部分顯示欄位。對話、工作區名稱、工具參數、子代理任務、輸出、技能描述和通知仍可能含有姓名、私人路徑或憑證。錄影或通報請使用模擬資料，暫離可用「遮住全畫面」。畫面遮罩無法清除瀏覽器已收到的資料。

桌面訊息釘選可能在 `data/pinned/` 另存明文 Markdown。封存對話不會刪除紀錄。從清單移除對話會清除這串在本版保存的釘選原文。下載檔、工作區副本與備份可能繼續存在。轉發或移動卡片到其他工作區前，請確認目標引擎、檔案存放位置和目錄權限。檢視本機技能時，先核對來源再交給 CLI 使用。

For reports, use a fresh profile and synthetic examples. Screen masking is partial. Pinned text may be saved separately as plain Markdown, and workspace copies can outlive a conversation. Review the destination before forwarding content. Never share an installation folder as a release archive.

## 適用版本

本文件描述 0.15.0。舊版未套用這批變更。更新不會追溯刪除舊版留在工作區根目錄的轉發檔、過往移除對話的釘選副本或已進入版本控制的檔案。請在分享前逐項檢查。新轉發檔使用附件目錄的 Git 忽略規則，仍可被強制加入、同步或複製。

## 通報

如發現安全問題，請優先使用 GitHub 儲存庫 Security 頁面提供的私人通報管道。若未啟用，請先公開詢問維護者如何私下聯絡，保留重現細節。請附版本、作業系統、影響範圍及去識別的最小重現步驟。請勿公開金鑰、帳號、路徑、日誌、對話、配對碼或實際資料庫。

## 使用邊界

- 桌面服務預設綁定 `127.0.0.1`。請勿轉發或公開到網際網路。Host、Origin 和寫入用 CSRF 權杖無法替代登入驗證。重啟會換發權杖，遇到拒絕請先核對草稿。
- 手機入口只適合信任的私人網路。請核對電腦上的憑證指紋，只在自己的手機使用一次性配對連結。配對裝置可以讀取對話並沿用已有權限送件。使用完畢請在桌面關閉入口。
- 請只開啟可信任的專案並保留最小權限。目錄過濾只適用於工作台檔案操作，無法隔離原生 CLI 或其他本機程序。工作區規則、附件與網頁文字都可能含有誤導指令。
- 主頁限制腳本來源及嵌入。工作區 HTML 和 SVG 原檔不提供同源可執行下載。互動預覽使用允許腳本的隔離框架，未開啟同源權限。僅為可信內容開啟互動。檔案預覽與路徑遮罩都不會移除檔案內容中的隱私。
- 本地模型直接連線到本機或私人網路，會略過系統代理。跨主機傳送模型金鑰必須使用可信的 HTTPS 服務。認證只對啟動時指定的模型端點使用。雲端 CLI、搜尋、公開訂閱與 Discord 通知可能將資料送到外部服務。
- 安裝目錄的 `data/`、工作區、原檔附件、原生 CLI 歷史和瀏覽器儲存可能含有敏感資料。請限制存取並分別備份。重啟只接受同一份安裝的本機檔案交接，請勿讓不受信任的使用者寫入安裝目錄。

See [the guide](DAILY_GUIDE.md) and [migration notes](UPGRADE_V014.md) before upgrading.
