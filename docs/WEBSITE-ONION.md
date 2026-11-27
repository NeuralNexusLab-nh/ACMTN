# 在同一個 Render 服務架設 NXLabTW 主站 Onion

主站仍部署在 `https://nxlabtw.com`。Neutron 的 Node.js 服務以 HTTPS 抓取主站，透過一個獨立的 `.onion` 地址回傳，訪客網址維持 `.onion`。

```text
Tor Browser → 主站 .onion → 同一個 Tor 程序
                              ↓
                         本機反向代理
                              ↓ HTTPS（驗證憑證）
                       https://nxlabtw.com
```

Neutron 的 `https://neutron.nxlabtw.com` 與原本聊天室 Onion 繼續提供聊天室。主站 Onion 使用另外一組身分，不能拿聊天室的同一個 Onion 金鑰同時指向不同網站。

## Render ENV：匯入既有或 vanity 地址

在**現有的 Neutron Web Service** 新增：

| 名稱 | 值 |
| --- | --- |
| `NEUTRON_WEBSITE_ONION_UPSTREAM` | `https://nxlabtw.com` |
| `NEUTRON_WEBSITE_ONION_HOSTNAME` | 主站的完整 56 字元 `.onion` 地址，不加 `http://` 或 `/` |
| `NEUTRON_WEBSITE_ONION_SECRET_KEY` | mkp224o 的整個 `hs_ed25519_secret_key` 檔案轉成標準 Base64，含原本 Tor header |

若要恢復原本的 `nxlabtwhcegzi5f65qb6ri4iv72rtdp5q7s4w457pahcohtmegjregqd.onion`，必須使用它原本的私鑰檔；只填 hostname 無法恢復那個地址。

用本機 PowerShell 轉換自己的檔案，將範例路徑換成實際位置：

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes('D:\你的主站onion資料夾\hs_ed25519_secret_key')) | Set-Clipboard
```

這會把私鑰的 Base64 複製到剪貼簿，直接貼進 Render 的 ENV 值。不要貼給聊天機器人或提交到 GitHub。不要把二進位檔案當文字複製，也不要把它填進 seed 欄位。

保留原本聊天室的 `NEUTRON_ONION_*` 和 `NEUTRON_OPAQUE_SERVER_SETUP`。主站使用獨立的 `NEUTRON_WEBSITE_ONION_*`。不要把同一組金鑰拿來設定兩個 Onion。

儲存並重新部署。維持：

```text
Runtime: Node
Build Command: npm ci && npm run build:render
Start Command: node server.js
Health Check: /healthz
```

不需要再新增 Render Web Service、背景 worker 或公開埠。本機代理只綁 `127.0.0.1` 的自動分配埠，不占用第二個 Render 公開入口。Tor 透過同一個控制連線註冊兩個 Onion 身分。

## 沒有既有地址：產生隨機地址

若不需要 vanity，於本機 repo 執行：

```sh
npm run generate:website-onion
```

將輸出 `NEUTRON_WEBSITE_ONION_SEED=` 後面的值，填入 Render 同名變數，另外設定 `NEUTRON_WEBSITE_ONION_UPSTREAM=https://nxlabtw.com`。此模式不設定 `NEUTRON_WEBSITE_ONION_SECRET_KEY` 與 `NEUTRON_WEBSITE_ONION_HOSTNAME`。

seed 與 vanity key 模式擇一；已配置的 vanity 欄位優先，不完整或不符的金鑰不會自動換成別的身分。保留 seed 或私鑰，才能在重啟後維持地址。此明確執行的本機產生指令會輸出私鑰；伺服器執行期間不輸出私鑰。

## 檢查是否成功

開啟 Neutron 的 `/api/website-onion`：

```json
{
  "enabled": true,
  "state": "ready",
  "url": "http://<你的主站地址>.onion",
  "upstream": "https://nxlabtw.com"
}
```

`<…>` 是說明佔位文字，不是可用地址。`ready` 表示 Tor 完成 bootstrap 且已核對註冊的地址，descriptor 傳播仍可能需要額外時間。請使用 Tor Browser 實際開啟主站 Onion，測試語言切換、選單、圖片及頁內導覽。

`disabled` 表示尚未配置。`invalid_config` 表示網址或金鑰欄位無效。`invalid_key` 也可能表示兩個服務配置了同一個 Onion 身分。`identity_mismatch` 表示私鑰與填寫的地址不符。其他狀態包含 `starting`、`connecting`、`retrying`。錯誤不會使主站轉向別的隨機地址。原有聊天 Onion 狀態仍在 `/api/onion`。

## 代理處理

- 上游固定為管理者配置的 HTTPS origin，沒有讓訪客指定任意 proxy URL 的功能。正常驗證 TLS 憑證，不關閉憑證驗證。
- 站內絕對網址、相對導頁、JSON 中的網站網址會改為主站 Onion。站外 HTTP redirect 會被拒絕，以免自動離開 Onion。
- NXLabTW 使用的 Google Fonts CSS 與字型檔，經固定的兩個路徑代理：`/__onion_assets/fonts-css/…` 和 `/__onion_assets/fonts-files/…`。訪客不會因為字型而直接向 Google 發請求。
- 改寫後重新計算既有 inline script/style 的 CSP SHA-256 雜湊，保留嚴格 CSP，不加 `unsafe-inline`。移除會強制 Onion 升為 HTTPS 的指令與外部 CSP 報告；`connect-src` 限制為本站。
- 移除 preconnect／DNS prefetch 提示；使用 `Referrer-Policy: no-referrer`。不轉送訪客的 `Forwarded`、`X-Forwarded-For` 或 Referer。
- 主站的同來源 Origin 會在上游請求時轉成 HTTPS origin，回應中的 cookie Domain 改為 host-only，Secure／HttpOnly 等旗標保留。不是所有跨網域登入都能透明運作。
- 二進位圖片和字型串流轉送。文字改寫上限 8 MiB，預設上游閒置逾時 30 秒；失敗回傳 502／504，不洩漏內部錯誤。

這是為目前 NXLabTW 首頁設計的 HTTP 代理，並非任意網站的完整瀏覽器。WebSocket、長連線 SSE、動態拼出的外部網址、第三方登入等需要另外實作。HTTPS 子網域和社群連結仍是站外連結；使用者主動點選後可能離開這個 Onion，並非所有被連結網站都擁有可用 Onion。

主站上游及其 CDN 會看到 Render 代理的連線 IP；Render 仍是信任邊界。Render 休眠、流量和記憶體限制依然存在；請用原本 HTTPS health endpoint 做監測，Onion 無法可靠喚醒休眠實例。
