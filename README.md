# 室友記帳 LINE Bot

在 LINE 群組打字記帳、自動均分、結算誰欠誰。零外部依賴，只用 Node.js 內建模組。

## 檔案
- `server.js` — Webhook 伺服器 + 記帳邏輯
- `test.js` — 指令解析 / 分帳 / 結算測試（已通過）
- `data.json` — 執行後自動產生，記帳資料存在這裡（不要公開）

## 指令
| 指令 | 例子 |
|---|---|
| 登記 | `我是 Lo`（兩位都要打一次） |
| 記帳，均分 | `午餐 300` |
| 記帳，按比例 | `水電 1200 7:3` |
| 記帳，自己付 | `晚餐 450 個人` |
| 明細 | `明細` |
| 本月 | `本月` |
| 結算 | `結算` |
| 刪除 | `刪除 3`、`刪除最後一筆` |
| 說明 | `幫助` |

在群組裡 `@Bot名字 午餐 300` 也可以，Bot 會自動去掉 @提及。不是指令的閒聊不會回覆，避免洗版。

## 本地測試
```bash
node test.js
# 全部測試通過

LINE_CHANNEL_SECRET=testsecret LINE_CHANNEL_ACCESS_TOKEN=dummy PORT=3000 node server.js
curl http://localhost:3000/health   # ok
```

## 上線前要做的事（Lo 這邊）
1. **LINE 官方帳號（已完成）**：@333okkzx，名字是芮芮記帳趣。Channel Access Token 已驗證通過，存在 Muse 的 custom.line 連線裡。
2. **拿 Channel Secret**：到 LINE Developers Console → 該頻道 → Basic settings 拿 Channel Secret；部署時放進主機環境變數，不要貼在聊天室。
3. **部署伺服器（Render，免費）**：這支程式需要一個公開的 HTTPS 網址當 Webhook，localhost 不行。Lo 目前沒有 Render / Railway / Fly.io 帳號，建議用 Render 免費方案：
   - 到 render.com 用 Google 或 GitHub 註冊一個免費帳號
   - 把這個資料夾推到一個 GitHub  repo，再在 Render 選 New → Web Service → 選那個 repo
   - Render 會讀到 `render.yaml`，啟動指令是 `npm start`，健康檢查是 `/health`
   - 在 Render 的 Environment 頁面加兩個環境變數：`LINE_CHANNEL_SECRET`、`LINE_CHANNEL_ACCESS_TOKEN`（Token 用已驗證過的那組長效 Token）
   - 部署好會拿到一個 `https://line-expense-bot-xxxx.onrender.com` 這樣的網址，Webhook 就是在後面加 `/webhook`
   - 注意：Render 免費方案久沒人用會休眠，第一次回訊息會慢幾十秒；而且 `data.json` 存在免費主機的暫存磁碟上，重新部署或主機重啟後記帳資料可能不見，正式長期用的話要再改成資料庫或定期備份。
4. **在 LINE 後台設定 Webhook**：Messaging API 頁籤填入 `https://你的網域/webhook`，按 Verify、開啟 Use webhook；到 Official Account Manager → 回應設定，關掉自動回應訊息，開啟 Webhook。
5. **允許加入群組**：Messaging API 頁籤開啟「Allow bot to join group chats」，回應設定裡「加入群組或多人聊天」設為接受邀請。注意：要在開啟這個設定「之後」才邀請 Bot 進群組，否則要先踢掉重邀。
6. **邀請進群組**：先加 Bot 為好友，再從群組邀請進來，兩位各打 `我是 名字`，就可以開始用。

## 注意事項
- Channel Secret / Channel Access Token 絕對不要貼在群組、不要寫進公開程式碼，只放進部署平台的環境變數。
- LINE 回覆訊息（Reply API）通常不計入付費訊息額度，主動推播才會計；實際計費以官方帳號方案為準。
- 目前資料存在伺服器上的 `data.json`，換主機要記得把檔案一起搬走；之後如需多人 / 多群組、備份，可再改成資料庫。
