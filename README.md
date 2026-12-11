# 天文事件雲量預報

針對特定天文事件（行星衝、小行星掩星、彗星等）：在某個地點、某個時刻、看某個方向，用 Google DeepMind WeatherNext 3（WN3）的雲量預報，算出這條視線的「晴空指數」，並顯示同一個事件在歷次起報的預報變化。整套流程跑在 GitHub Actions 上，網頁放在 GitHub Pages。

個人非營利專案，不是中央氣象署或任何氣象機關的產品。

## WN3 資料授權與本站的做法

WN3 未來時間（及 1 小時內）的資料受 [GDM Real-Time Weather Forecasting Experimental Data Terms of Use](https://storage.googleapis.com/weathernext-public/terms-of-use.pdf) 約束：

- **原始數值**（包含只挑地區、時段、參數、換算百分比的子集）只能內部使用，或受控分享給明確指定的對象，**不能公開散布**。
- **無法回推原始資料的衍生成果**可以公開，但要附上條款指定的引用文字。

所以本專案：

| 放哪裡 | 內容 |
|---|---|
| `raw/`（**不進 git**，`.gitignore`） | WN3 原始資料：`raw/forecast.json`（各地點最近格點逐時資料）、`raw/nb/<地點>.json`（周圍 50 km 格點三層雲量）。在 GitHub Actions 中用快取（actions/cache）保存，只有 workflow 讀得到。 |
| `site/data/events_forecast.json`（公開） | 衍生結果：每個事件、每次起報的視線晴空指數、天頂晴空指數（三層雲量合成的單一數字）、主要遮擋的雲層（只有名稱）、是否有降水（是／否）。不含任何雲量、降水量等原始數值。 |

網頁底部有條款第 4(b) 節要求的引用文字，以及「非官方、僅供參考」的聲明。部署前 workflow 會檢查 `site/` 裡沒有原始資料檔，有的話停止部署。

**不要**把 `raw/` 的內容 commit 或放進 `site/`。條款也限制日本、南韓等地區的使用；若有疑問請洽 weathernext@google.com。

## 流程

```
GitHub Actions
  每天台灣時間 12:00 自動執行（cron 0 4 * * *，UTC），或手動觸發 mode = fetch（抓新預報）
    ├─ 取回 raw/ 快取
    ├─ scripts/resolve_horizons.py：向 JPL Horizons 查小行星／彗星座標
    ├─ scripts/fetch_forecast.py
    │    1. 查最新起報時間（很便宜），沒有新起報就只重算事件
    │    2. 有新起報時，抓每個地點周圍 50 km 的格點 → raw/
    │    3. 算各事件的晴空指數 → site/data/events_forecast.json
    ├─ 保存 raw/ 快取
    ├─ scripts/update_usage.py → site/data/usage.json（本月 BigQuery 用量）
    ├─ commit site/data、site/events.json
    └─ 部署 site/ 到 GitHub Pages
  手動觸發 mode = usage：只更新用量
  手動觸發 mode = deploy，或推送到 main（例如管理頁儲存事件）：
    查 Horizons → 用快取的原始資料重算事件（fetch_forecast.py --events-only）→ commit → 部署
    不查 BigQuery
```

每天中午的排程會讓快取持續更新。`raw/` 快取超過 7 天沒用到會被 GitHub 清掉（例如排程被停用時）。

**資料保存**：

- 公開的 `events_forecast.json`：每個事件保留所有起報的指數，事件過後 7 天刪除；整晚逐時只保留最新一筆起報。舊版本留在 git 歷史裡（只有衍生指數）。
- 原始資料 `raw/`：只保留最新 2 筆起報（`KEEP_RUNS`），存在 Actions 快取，不進 git。
- 用量 `usage.json`：只有本月（太平洋時間）。
- 公開 repo 的排程在 60 天沒有任何活動後會被 GitHub 自動停用；每天有新預報就會有 commit，通常不會發生，若停用到 Actions 頁面重新啟用即可。這時新增的事件要等下一次「抓最新預報」才會有指數；抓取程式發現沒有舊資料時會自動重抓。

## 檔案

| 檔案 | 用途 |
|---|---|
| `sites.json` | 觀星地點清單（管理頁可編輯） |
| `site/events.json` | 天文事件清單（地點＋時刻＋目標），在管理頁編輯 |
| `scripts/fetch_forecast.py` | 抓 WN3、算事件晴空指數（`--demo` 假資料、`--events-only` 只重算） |
| `scripts/resolve_horizons.py` | 向 JPL Horizons 查小行星／彗星事件的位置 |
| `scripts/update_usage.py` | 統計本月 BigQuery 用量 |
| `scripts/inspect_schema.py` | 確認 BigQuery 的欄位名稱，不會產生費用 |
| `scripts/setup_gcp_wif.ps1` | 設定 GCP Workload Identity Federation |
| `.github/workflows/update.yml` | 抓資料、重算事件、部署 |
| `site/index.html` | 首頁：MRT 掩星雲量預報（`occ.js`、`occ.css`，資料 `site/data/occultations.json`） |
| `site/events.html` | 天文事件雲量預報（`events.js`、`events.css`） |
| `scripts/occultations.py` | 抓 MRT 掩星日曆接下來 30 天的事件，用 raw/ 算各 MRT 站（`sites.json` 中 id 以 `mrt-` 開頭）的視線晴空指數 |
| `site/admin.html` | 事件與地點管理頁（`admin.js`、`admin-events.js`、`admin.css`） |
| `site/usage.html` | 用量儀表板與手動更新按鈕（`usage.js`、`usage.css`） |
| `site/astro.js` | 太陽、月亮、行星位置，赤經赤緯換算方位仰角（含歲差），行星衝 |

## 天文事件

在管理頁新增事件時，目標可以用四種方式指定：

- **行星／月亮**：自動計算位置（JPL 近似軌道根數，與 astropy 比對誤差 < 0.1°）。
- **小行星／彗星（JPL Horizons）**：只填編號或名稱（`433`、`Eros`、`2024 YR4`、`C/2023 A3`、`12P`）。JPL Horizons 不開放瀏覽器跨網域呼叫，所以儲存後由 GitHub Actions 查詢「從這個地點、在事件時刻」看到的位置（含視差），寫回 `events.json`。名稱有多個符合時，網頁會列出候選。地點或時間改了會自動重查。本機可執行 `python scripts/resolve_horizons.py`（`--all` 全部重查）。
- **赤經赤緯**：可填 `5:35:17.3` 或小數；預設 J2000 座標，會自動做歲差修正。
- **方位仰角**：直接指定望遠鏡指向。

管理頁的「自動產生行星衝事件」會列出未來 1–5 年火星到海王星的衝，事件時刻取衝日當晚行星最高（上中天）的時刻。衝的時刻與 astropy 比對差 1 小時左右，不影響是哪一晚。

儲存事件後約 1–2 分鐘，GitHub Actions 會算好晴空指數並更新網站。

### 晴空指數的算法

1. 各層雲的假設高度：低雲 0–2 km、中雲 2–6.5 km、高雲 6.5–12 km。測站海拔以下的雲層不計。
2. 沿視線每升高 0.25 km 取一個點，依仰角換算水平距離（含地球曲率），取最近格點該層的雲量，整段平均。
3. 晴空指數 = (1−低)(1−中)(1−高) × 100；測站時雨量 ≥ 0.2 mm 時減半。事件時刻落在整點之間時，取前後兩小時內插。
4. 「主要遮擋」是視線雲量最高、且達 15% 以上的那一層。

限制：只計算台灣時間 17–07 時；WN3 只預報 15 天；仰角低於 5° 不計算；WN3 沒有雲底高度，各層高度只是典型值。

## 設定步驟

### 1. 取得 WN3 資料

1. 填 WeatherNext Data Request Form 申請存取權限。
2. 核准後，在 BigQuery 的 Analytics Hub 訂閱 WeatherNext 3，連結成專案裡的 dataset。本專案用 `star-observation.weathernext_3.weathernext_3_0_0_0p1deg`。

確認欄位名稱（只讀表格結構，不花查詢量）：

```powershell
pip install -r requirements.txt
gcloud auth application-default login
$env:WN_TABLE = "star-observation.weathernext_3.weathernext_3_0_0_0p1deg"
$env:GCP_PROJECT = "star-observation"
python scripts/inspect_schema.py
```

抓取時「試算掃描量上限」會非常嚇人（約 1.3 TiB），因為連結進來的表格是 view，試算不計叢集裁切；實際計費約 0.4 GB。所以**不要設 BigQuery 的「最多計費」上限**，超支保護改由程式依用量儀表板的實際用量判斷（`QUOTA_STOP`）。

### 2. GCP 驗證

服務帳號需要：執行查詢的專案 **BigQuery Job User**、WN3 dataset **BigQuery Data Viewer**、（選填）**BigQuery Resource Viewer**。建議用 Workload Identity Federation（`scripts/setup_gcp_wif.ps1`），它綁定 repo 名稱，換 repo 名稱要重新設定。

### 3. GitHub repo 變數

到 **Settings → Secrets and variables → Actions → Variables**：

| 變數 | 必填 | 說明 |
|---|---|---|
| `WN_TABLE` | 是 | WN3 表格全名 |
| `GCP_PROJECT` | 否 | 執行查詢、計費用的專案 |
| `GCP_WIF_PROVIDER`、`GCP_SERVICE_ACCOUNT` | 是（WIF） | Workload Identity Federation 設定 |
| `KEEP_RUNS` | 否 | 保留幾筆起報的原始資料，預設 `2` |
| `MAX_HOURS` | 否 | 預報時數，預設 `360`（15 天） |
| `INIT_HOURS` | 否 | 預設 `0,6,12,18` |
| `QUOTA_STOP` | 否 | 本月用量達免費額度的這個比例時停止抓取，預設 `0.9` |
| `BQ_REGION` | 否 | 統計用量的區域，預設 `us` |
| `ENABLE_PAGES` | 否 | 設 `true` 才部署 GitHub Pages |

GitHub Pages：**Settings → Pages → Source** 選 **GitHub Actions**（免費方案需要公開 repo）。

## 管理頁與用量儀表板（Google 帳號登入）

管理頁 `admin.html`（事件、地點）與用量頁 `usage.html` 的「抓最新預報」按鈕，都用 **Google 帳號登入**，只有名單內的帳號能操作。

```
瀏覽器（GitHub Pages）── Google 登入取得 ID token ──▶ Cloud Run：stargazing-admin（admin-api/）
                                                          ├─ 驗證 token（簽章、用戶端 ID、email 已驗證、在名單內）
                                                          ├─ 從 Secret Manager 取 GitHub 權杖
                                                          └─ 只能讀寫 sites.json、site/events.json（檢查格式後重新排版）
                                                             與觸發 update.yml
```

- GitHub 權杖只存在 Secret Manager（`github-admin-token`），不在網頁或管理者電腦上。
- Cloud Run 服務：`stargazing-admin`（`asia-east1`，最多 2 個執行個體），服務帳號 `stargazing-admin@star-observation.iam.gserviceaccount.com` 只有讀這個密鑰的權限。
- 公開設定（後端網址、Google 用戶端 ID）在 `site/config.js`。
- OAuth 同意畫面維持「測試中」，只有列為「測試使用者」的帳號能登入，再加上後端的 `ALLOWED_EMAILS` 名單，兩層都要通過。

**增減管理者**：兩個地方都要改。

1. GCP 主控台 → Google Auth Platform → 目標對象 → 測試使用者。
2. 後端名單：編輯本機的 `admin-api/env.yaml`（不進 git，因為有管理者 email）的 `ALLOWED_EMAILS`（逗號分隔），再套用：

```powershell
gcloud run services update stargazing-admin --project=star-observation --region=asia-east1 --env-vars-file=admin-api/env.yaml
```

`env.yaml` 的欄位：`GITHUB_REPO`、`GITHUB_BRANCH`、`GITHUB_SECRET`、`ALLOWED_ORIGINS`、`GOOGLE_CLIENT_ID`、`ALLOWED_EMAILS`（說明見 `admin-api/main.py` 開頭）。不要用 `--update-env-vars` 搭配 `^@^` 分隔符號：在 Windows 上 `^` 會被吃掉，設定會亂掉。

**更換 GitHub 權杖**（fine-grained，只選這個 repo，Contents 與 Actions 讀寫）：

```powershell
gcloud secrets versions add github-admin-token --project=star-observation --data-file=-
```

（貼上權杖後按 Enter，再按 Ctrl+Z、Enter 結束輸入；後端最多 10 分鐘後改用新權杖。）

**重新部署後端**：

```powershell
gcloud run deploy stargazing-admin --source=admin-api --project=star-observation --region=asia-east1 --env-vars-file=admin-api/env.yaml
```

地點範圍限北緯 21–26.5、東經 118–122.5，最多 30 個；事件最多 100 個（`site/admin.js`、`admin-api/main.py`、`scripts/fetch_forecast.py` 要一起改）。

## 本機預覽

```powershell
python scripts/fetch_forecast.py --demo
python -m http.server 8765 --directory site
```

`--demo` 會產生假的 `raw/` 與 `site/data/events_forecast.json`，網頁上會顯示「測試用假資料」。不要把 demo 產生的 `events_forecast.json` commit 上去。
