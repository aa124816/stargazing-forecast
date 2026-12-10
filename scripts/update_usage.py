"""統計本月 BigQuery 查詢用量，輸出成 site/data/usage.json，給用量儀表板顯示。

資料來源是 BigQuery 的 INFORMATION_SCHEMA.JOBS 系列檢視表：
  - JOBS_BY_PROJECT：整個專案的所有查詢（需要服務帳號有 BigQuery Resource Viewer 角色）
  - JOBS_BY_USER：只有服務帳號自己的查詢（沒有上面的權限時自動改用）

這個查詢本身也會計費，最低 10 MB，相對 1 TiB 的免費額度可以忽略。

用法：
    python scripts/update_usage.py           # 需要 GCP 驗證
    python scripts/update_usage.py --demo    # 產生假資料，用來測試網頁

環境變數：
    GCP_PROJECT   選填。要統計的專案，預設為驗證憑證的專案
    BQ_REGION     選填。查詢執行的區域，預設 us（WeatherNext 的資料集在 US）
"""

from __future__ import annotations

import argparse
import json
import os
import random
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent.parent
OUT_FILE = ROOT / "site" / "data" / "usage.json"

FREE_BYTES = 1024**4  # 每月前 1 TiB 查詢免費
BILLING_TZ = "America/Los_Angeles"  # Google Cloud 帳單月份以太平洋時間計算
APP_LABEL = "stargazing"  # fetch_forecast.py 送出的查詢會帶這個標籤


def log(msg: str) -> None:
    print(msg, flush=True)


def billing_today() -> date:
    try:
        return datetime.now(ZoneInfo(BILLING_TZ)).date()
    except Exception:  # Windows 沒裝 tzdata 時，用太平洋標準時間近似
        return (datetime.now(timezone.utc) - timedelta(hours=8)).date()


def month_days(today: date) -> list[date]:
    first = today.replace(day=1)
    nxt = (first + timedelta(days=32)).replace(day=1)
    return [first + timedelta(days=i) for i in range((nxt - first).days)]


def write(out: dict) -> None:
    OUT_FILE.parent.mkdir(parents=True, exist_ok=True)
    OUT_FILE.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    used = out["used_bytes"]
    log(f"本月已用 {used / 1024**3:.2f} GiB（免費額度的 {used / FREE_BYTES * 100:.2f}%），已寫入 {OUT_FILE}")


def build(today: date, rows_by_day: dict, recent: list, scope: str) -> dict:
    days = []
    for d in month_days(today):
        r = rows_by_day.get(d, {})
        days.append({
            "date": d.isoformat(),
            "bytes": int(r.get("bytes", 0)),
            "app_bytes": int(r.get("app_bytes", 0)),
            "jobs": int(r.get("jobs", 0)),
        })
    used = sum(d["bytes"] for d in days)
    app_used = sum(d["app_bytes"] for d in days)
    fetches = [j for j in recent if j["step"] == "fetch" and j["bytes"] > 0]
    return {
        "updated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "month": today.strftime("%Y-%m"),
        "billing_tz": BILLING_TZ,
        "scope": scope,  # project = 整個專案；user = 只有服務帳號自己的查詢
        "free_bytes": FREE_BYTES,
        "quota_stop": float(os.environ.get("QUOTA_STOP") or 0.9),  # fetch_forecast.py 的額度保護線
        "used_bytes": used,
        "app_bytes": app_used,
        "other_bytes": used - app_used,
        "avg_fetch_bytes": int(sum(j["bytes"] for j in fetches) / len(fetches)) if fetches else None,
        "days": days,
        "recent": recent[:30],
    }


# ---------------------------------------------------------------- BigQuery

def query_usage(client, project: str, region: str, view: str, today: date):
    src = f"`{project}`.`region-{region}`.INFORMATION_SCHEMA.{view}"
    month_start = f"TIMESTAMP('{today.replace(day=1).isoformat()}', '{BILLING_TZ}')"
    app_expr = "(SELECT value FROM UNNEST(labels) WHERE key = 'app')"
    step_expr = "(SELECT value FROM UNNEST(labels) WHERE key = 'step')"
    # statement_type = 'SCRIPT' 是腳本的父工作，子工作已各自計費，排除以免重複計算
    base = f"""
      FROM {src}
      WHERE creation_time >= {month_start}
        AND job_type = 'QUERY'
        AND IFNULL(statement_type, '') != 'SCRIPT'
    """
    daily_sql = f"""
      SELECT DATE(creation_time, '{BILLING_TZ}') AS day,
             COUNT(*) AS jobs,
             IFNULL(SUM(total_bytes_billed), 0) AS bytes,
             IFNULL(SUM(IF({app_expr} = '{APP_LABEL}', total_bytes_billed, 0)), 0) AS app_bytes
      {base}
      GROUP BY day ORDER BY day
    """
    recent_sql = f"""
      SELECT creation_time, IFNULL(total_bytes_billed, 0) AS bytes, cache_hit,
             IFNULL({app_expr}, '') AS app, IFNULL({step_expr}, '') AS step
      {base}
      ORDER BY creation_time DESC
      LIMIT 30
    """
    from google.cloud import bigquery

    cfg = bigquery.QueryJobConfig(labels={"app": APP_LABEL, "step": "usage"})
    daily = list(client.query(daily_sql, job_config=cfg).result())
    recent = list(client.query(recent_sql, job_config=cfg).result())
    rows_by_day = {r.day: {"jobs": r.jobs, "bytes": r.bytes, "app_bytes": r.app_bytes} for r in daily}
    # 只公開時間、用量與用途標籤，不公開查詢內容、帳號或專案名稱
    rec = [{
        "time": r.creation_time.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "bytes": int(r.bytes),
        "cache": bool(r.cache_hit),
        "app": r.app == APP_LABEL,
        "step": r.step if r.app == APP_LABEL else "",
    } for r in recent]
    return rows_by_day, rec


def demo(today: date) -> dict:
    rng = random.Random(today.toordinal())
    rows, recent = {}, []
    for d in month_days(today):
        if d > today:
            break
        n = rng.randint(0, 3)
        app = sum(rng.randint(3, 9) * 1024**3 for _ in range(n))
        other = rng.choice([0, 0, 0, rng.randint(1, 40) * 1024**3])
        rows[d] = {"jobs": n * 2 + (1 if other else 0), "bytes": app + other, "app_bytes": app}
        for k in range(n):
            t = datetime(d.year, d.month, d.day, 2 + k * 6, tzinfo=timezone.utc)
            recent.append({"time": t.strftime("%Y-%m-%dT%H:%M:%SZ"), "bytes": rng.randint(3, 9) * 1024**3,
                           "cache": False, "app": True, "step": "fetch"})
            recent.append({"time": (t - timedelta(minutes=1)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                           "bytes": rng.randint(10, 200) * 1024**2, "cache": False, "app": True, "step": "discover"})
    recent.sort(key=lambda j: j["time"], reverse=True)
    out = build(today, rows, recent, "project")
    out["demo"] = True
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--demo", action="store_true")
    args = ap.parse_args()
    today = billing_today()

    if args.demo:
        write(demo(today))
        return 0

    from google.api_core.exceptions import Forbidden
    from google.cloud import bigquery

    client = bigquery.Client(project=os.environ.get("GCP_PROJECT") or None)
    region = os.environ.get("BQ_REGION", "us").lower()
    try:
        rows, recent = query_usage(client, client.project, region, "JOBS_BY_PROJECT", today)
        scope = "project"
    except Forbidden:
        log("沒有讀取整個專案工作紀錄的權限，改用 JOBS_BY_USER（只統計服務帳號自己的查詢）。")
        rows, recent = query_usage(client, client.project, region, "JOBS_BY_USER", today)
        scope = "user"
    write(build(today, rows, recent, scope))
    return 0


if __name__ == "__main__":
    sys.exit(main())
