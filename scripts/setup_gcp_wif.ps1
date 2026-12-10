# 讓 GitHub Actions 不用金鑰就能以服務帳號查詢 BigQuery（Workload Identity Federation）。
# 先執行 gcloud auth login（用有專案擁有者權限的帳號），再執行：
#   .\scripts\setup_gcp_wif.ps1
# 可重複執行：已存在的資源會顯示錯誤但不影響後續步驟。

param(
    [string]$Project = "star-observation",
    [string]$Repo = "aa124816/stargazing-forecast",
    [string]$SaName = "stargazing-bot",
    [string]$Pool = "github",
    [string]$Provider = "stargazing-repo"
)

$ErrorActionPreference = "Continue"
$SA = "$SaName@$Project.iam.gserviceaccount.com"

Write-Host "== 1. 啟用需要的 API"
gcloud services enable iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com cloudresourcemanager.googleapis.com --project $Project
$Num = gcloud projects describe $Project --format="value(projectNumber)"
Write-Host "專案編號：$Num"

Write-Host "== 2. 建立服務帳號 $SA"
gcloud iam service-accounts create $SaName --project $Project --display-name "Stargazing GitHub Actions"

Write-Host "== 3. 給服務帳號 BigQuery 權限（執行查詢、讀資料、看用量）"
foreach ($role in "roles/bigquery.jobUser", "roles/bigquery.dataViewer", "roles/bigquery.resourceViewer") {
    gcloud projects add-iam-policy-binding $Project --member "serviceAccount:$SA" --role $role --condition=None --quiet | Out-Null
    Write-Host "  $role"
}

Write-Host "== 4. 建立 Workload Identity Pool 與 GitHub provider（只接受 $Repo）"
gcloud iam workload-identity-pools create $Pool --project $Project --location global --display-name "GitHub Actions"
gcloud iam workload-identity-pools providers create-oidc $Provider --project $Project --location global `
    --workload-identity-pool $Pool --display-name "stargazing-forecast" `
    --issuer-uri "https://token.actions.githubusercontent.com" `
    --attribute-mapping "google.subject=assertion.sub,attribute.repository=assertion.repository" `
    --attribute-condition "assertion.repository=='$Repo'"

Write-Host "== 5. 允許這個 repo 的 workflow 使用服務帳號"
gcloud iam service-accounts add-iam-policy-binding $SA --project $Project --role roles/iam.workloadIdentityUser `
    --member "principalSet://iam.googleapis.com/projects/$Num/locations/global/workloadIdentityPools/$Pool/attribute.repository/$Repo" --quiet | Out-Null

$ProviderName = "projects/$Num/locations/global/workloadIdentityPools/$Pool/providers/$Provider"
Write-Host "== 6. 設定 GitHub repo 變數"
gh variable set GCP_WIF_PROVIDER -R $Repo -b $ProviderName
gh variable set GCP_SERVICE_ACCOUNT -R $Repo -b $SA
Write-Host "完成。GCP_WIF_PROVIDER = $ProviderName"
