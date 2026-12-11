"""從 BigQuery 的 WeatherNext 3 抓取觀星地點的雲量預報，算出各天文事件的視線晴空指數。

WN3 未來時間的資料受 GDM Real-Time Weather Forecasting Experimental Data Terms of Use
約束，不能公開散布原始數值。所以：
    raw/forecast.json、raw/nb/*.json   原始資料，不進 git（.gitignore），在 GitHub Actions
                                         用快取保存，只有 workflow 讀得到
    site/data/events_forecast.json      公開的衍生結果：每個事件、每筆起報的晴空指數、
                                         主要遮擋的雲層（不含數值）、是否有降水

用法：
    python scripts/fetch_forecast.py               # 正式抓取（需要 GCP 驗證與環境變數）
    python scripts/fetch_forecast.py --demo        # 產生假資料，用來測試網頁
    python scripts/fetch_forecast.py --force       # 即使沒有新的預報也重新抓取
    python scripts/fetch_forecast.py --events-only # 不查 BigQuery，用 raw/ 現有資料重算事件

環境變數：
    WN_TABLE          必填。完整表格名稱，例如 star-observation.weathernext_3.weathernext_3_0_0_0p1deg
    GCP_PROJECT       選填。執行查詢（計費）用的專案，預設為驗證憑證的專案
    KEEP_RUNS         選填。保留最新幾筆預報，預設 2
    MAX_HOURS         選填。保留的預報時數，預設 360（15 天，WN3 的完整長度）
    INIT_HOURS        選填。只使用哪些 UTC 起報時間，預設 "0,6,12,18"（15 天預報）；
                      設成 "all" 則包含每小時的臨時起報（只有 48 小時）
    QUOTA_STOP        選填。本月用量達免費額度的這個比例就不抓，預設 0.9

不設 BigQuery 的「最多計費」上限：連結的 WN3 表格是 view，BigQuery 會拿未經叢集裁切的
掃描量上限（完整抓取約 1.3 TiB）去比對，任何合理的上限都會讓查詢失敗；實際計費約只有
上限的萬分之一。超支保護改由 check_quota() 依 usage.json 的實際用量判斷。
"""

from __future__ import annotations

import argparse
import json
import math
import os
import random
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SITES_FILE = ROOT / "sites.json"
RAW_DIR = ROOT / "raw"  # 原始資料，不公開
OUT_FILE = RAW_DIR / "forecast.json"
USAGE_FILE = ROOT / "site" / "data" / "usage.json"

# 輸出欄位 -> (BigQuery forecast 結構中的欄位, 換算函式)
# 欄位名稱是依官方文件推得；若 inspect_schema.py 顯示不同，改這裡即可。
FIELDS: dict[str, tuple[str, str]] = {
    "tcc":     ("total_cloud_cover_mean",  "frac"),
    "tcc_p10": ("total_cloud_cover_p10",   "frac"),
    "tcc_p90": ("total_cloud_cover_p90",   "frac"),
    "hcc":     ("high_cloud_cover_mean",   "frac"),
    "mcc":     ("medium_cloud_cover_mean", "frac"),
    "lcc":     ("low_cloud_cover_mean",    "frac"),
    "t2m":     ("temperature_2m_mean",     "k2c"),
    "td2m":    ("dewpoint_temperature_2m_mean", "k2c"),
    "ws10":    ("wind_speed_10m_mean",     "wind"),
    "tp":      ("total_precipitation_1hr_mean", "m2mm"),
}

CONVERT = {
    "frac": lambda v: round(min(max(v, 0.0), 1.0), 2),
    "k2c":  lambda v: round(v - 273.15, 1),
    "wind": lambda v: round(v, 1),
    "m2mm": lambda v: round(max(v, 0.0) * 1000, 1),
}

SEARCH_RADIUS_M = 10_000  # 0.1 度格點，取最近的格點

# 斜向觀測用：抓測站周圍多大範圍的格點。
# 仰角 15° 看 12 km 高的高雲，視線約在 45 km 外，所以取 50 km。
NEIGHBOR_RADIUS_KM = 50
NB_DIR = RAW_DIR / "nb"
NB_FIELDS = {"l": "lcc", "m": "mcc", "h": "hcc"}  # 周圍格點只存三層雲量（0~100 整數）
NIGHT_LOCAL_HOURS = set(range(17, 24)) | set(range(0, 8))  # 只存台灣時間 17~07 時

# 地點允許範圍與數量上限（與 site/admin.js 一致）
BOUNDS = {"lat": (21.0, 26.5), "lon": (118.0, 122.5)}
MAX_SITES = 30


def log(msg: str) -> None:
    print(msg, flush=True)


def load_sites() -> list[dict]:
    sites = json.loads(SITES_FILE.read_text(encoding="utf-8"))
    for s in sites:
        if not all(k in s for k in ("id", "name", "lat", "lon")):
            raise SystemExit(f"sites.json 的地點缺少 id/name/lat/lon：{s}")
        if not re.fullmatch(r"[a-z0-9_-]{1,40}", s["id"]):
            raise SystemExit(f"地點 id 只能用小寫英數、底線、減號：{s['id']}")
        s.setdefault("elev", 0)
        lat, lon = float(s["lat"]), float(s["lon"])
        if not (BOUNDS["lat"][0] <= lat <= BOUNDS["lat"][1] and BOUNDS["lon"][0] <= lon <= BOUNDS["lon"][1]):
            raise SystemExit(f"地點「{s['name']}」超出允許範圍 {BOUNDS}（範圍越大，BigQuery 掃描越多）")
    if len({s["id"] for s in sites}) != len(sites):
        raise SystemExit("sites.json 有重複的 id")
    if len(sites) > MAX_SITES:
        raise SystemExit(f"地點最多 {MAX_SITES} 個，目前 {len(sites)} 個")
    return sites


def load_existing() -> dict | None:
    if OUT_FILE.exists():
        try:
            return json.loads(OUT_FILE.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            return None
    return None


def load_nb(site_id: str) -> dict:
    p = NB_DIR / f"{site_id}.json"
    if p.exists():
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            pass
    return {"runs": []}


def write_nb(sites: list[dict], nb_runs: dict[str, dict[str, dict]], wanted: list[str]) -> None:
    """nb_runs[site_id][init_time] = 該起報的周圍格點資料。每個地點一個檔案，網頁選到該地點時才載入。"""
    NB_DIR.mkdir(parents=True, exist_ok=True)
    keep_files = set()
    total = 0
    for s in sites:
        runs = [nb_runs[s["id"]][k] for k in wanted if k in nb_runs.get(s["id"], {})]
        out = {
            "site": s["id"], "lat": s["lat"], "lon": s["lon"], "elev": s.get("elev", 0),
            "radius_km": NEIGHBOR_RADIUS_KM, "runs": runs,
        }
        p = NB_DIR / f"{s['id']}.json"
        p.write_text(json.dumps(out, separators=(",", ":")), encoding="utf-8")
        keep_files.add(p.name)
        total += p.stat().st_size
    for p in NB_DIR.glob("*.json"):  # 刪掉已移除地點的檔案
        if p.name not in keep_files:
            p.unlink()
    log(f"已寫入周圍格點資料 {len(keep_files)} 個檔案，共 {total / 1024:.0f} KB")


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = math.radians
    a = math.sin(r(lat2 - lat1) / 2) ** 2 + math.cos(r(lat1)) * math.cos(r(lat2)) * math.sin(r(lon2 - lon1) / 2) ** 2
    return 6371.0 * 2 * math.asin(math.sqrt(a))


def is_night(init: datetime, hours: int) -> bool:
    return (init + timedelta(hours=hours + 8)).hour in NIGHT_LOCAL_HOURS


def build_from_cells(sites: list[dict], init: datetime, cells: dict[tuple, dict]) -> tuple[dict, dict]:
    """由一個起報的所有格點資料，算出 forecast.json 的 run，以及每個地點的周圍格點資料。

    cells[(lon, lat)] = {"hours": [...], 欄位: [...]}（已換算單位）
    """
    key = iso(init)
    run = {"init_time": key, "cells": {}, "series": {}}
    nb: dict[str, dict] = {}
    for s in sites:
        dists = sorted((haversine_km(s["lat"], s["lon"], lat, lon), (lon, lat)) for (lon, lat) in cells)
        if not dists or dists[0][0] > SEARCH_RADIUS_M / 1000:
            log(f"警告：{s['id']} 附近找不到格點")
            continue
        d0, c0 = dists[0]
        run["cells"][s["id"]] = {"lon": round(c0[0], 3), "lat": round(c0[1], 3), "dist_km": round(d0, 1)}
        run["series"][s["id"]] = cells[c0]

        near = [c for d, c in dists if d <= NEIGHBOR_RADIUS_KM]
        hours = cells[c0]["hours"]
        idx = [i for i, h in enumerate(hours) if is_night(init, h)]
        nb[s["id"]] = {
            "init_time": key,
            "hours": [hours[i] for i in idx],
            "cells": [[round(c[0], 3), round(c[1], 3)] for c in near],
            **{
                short: [[None if cells[c][f][i] is None else round(cells[c][f][i] * 100) for i in idx] for c in near]
                for short, f in NB_FIELDS.items()
            },
        }
    return run, nb


# ---------------------------------------------------------------- 事件

EVENTS_FILE = ROOT / "site" / "events.json"
HISTORY_FILE = ROOT / "site" / "data" / "events_forecast.json"  # 公開，只放衍生結果
BLOCK_MIN = 15  # 某層視線雲量達這個 % 以上，才標示為「主要遮擋」
HISTORY_KEEP_DAYS = 7  # 事件過後保留紀錄幾天

# 視線雲量算法，與 site/los.js 相同
LAYERS = [("l", 0.0, 2.0), ("m", 2.0, 6.5), ("h", 6.5, 12.0)]
STEP_KM = 0.25
CELL_MATCH_KM = 8
MIN_EL = 5
R_EARTH = 6371.0


def load_events() -> list[dict]:
    if not EVENTS_FILE.exists():
        return []
    try:
        events = json.loads(EVENTS_FILE.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        log(f"警告：events.json 格式錯誤，略過事件：{e}")
        return []
    ok = []
    for ev in events:
        try:
            ev["_ms"] = datetime.fromisoformat(ev["time"].replace("Z", "+00:00")).timestamp() * 1000
            if (ev.get("target") or {}).get("type") == "horizons" and ev.get("az") is None:
                continue  # 還在等 resolve_horizons.py 查座標
            float(ev["az"]), float(ev["el"])
            ok.append(ev)
        except (KeyError, TypeError, ValueError):
            log(f"警告：事件資料不完整，略過：{ev.get('id')}")
    return ok


def _jsround(x: float) -> int:
    """與 JavaScript 的 Math.round 相同（0.5 一律進位），讓網頁與紀錄的數字一致。"""
    return math.floor(x + 0.5)


def _dist_for_height(dh: float, el: float) -> float:
    if el >= 89.9:
        return 0.0
    t = math.tan(math.radians(el))
    return R_EARTH * (-t + math.sqrt(t * t + 2 * dh / R_EARTH))


def _destination(lat: float, lon: float, az: float, d: float) -> tuple[float, float]:
    p1, l1, th, dl = math.radians(lat), math.radians(lon), math.radians(az), d / R_EARTH
    p2 = math.asin(math.sin(p1) * math.cos(dl) + math.cos(p1) * math.sin(dl) * math.cos(th))
    l2 = l1 + math.atan2(math.sin(th) * math.sin(dl) * math.cos(p1), math.cos(dl) - math.sin(p1) * math.sin(p2))
    return math.degrees(p2), math.degrees(l2)


def _nearest_cell(cells: list, lat: float, lon: float) -> int:
    k = math.cos(math.radians(lat))
    best, bd = -1, float("inf")
    for i, (clon, clat) in enumerate(cells):
        d = ((clon - lon) * 111.32 * k) ** 2 + ((clat - lat) * 111.32) ** 2
        if d < bd:
            best, bd = i, d
    return best if math.sqrt(bd) <= CELL_MATCH_KM else -1


def _time_slot(init_time: str, hours: list[int], ms: float):
    t = (ms - datetime.fromisoformat(init_time.replace("Z", "+00:00")).timestamp() * 1000) / 3600e3
    for i, h in enumerate(hours):
        if abs(h - t) < 1e-6:
            return i, i, 0.0
        if i + 1 < len(hours) and h < t < hours[i + 1] and hours[i + 1] - h == 1:
            return i, i + 1, t - h
    return None


def _value_at(arr: list, slot) -> float | None:
    i0, i1, w = slot
    a, b = arr[i0], arr[i1]
    if a is None or b is None:
        return None
    return a + (b - a) * w


# 明亮目標（行星、月亮）透過薄卷雲通常還看得到，高雲只算一半；其他目標三層同權重。
# 0.5 是經驗值，不是文獻值（WN3 只有雲量，沒有雲的光學厚度）。
HIGH_WEIGHT_BRIGHT = 0.5


def high_weight(ev: dict) -> float:
    return HIGH_WEIGHT_BRIGHT if (ev.get("target") or {}).get("type") == "planet" else 1.0


def line_of_sight(site: dict, nb_run: dict, ms: float, az: float, el: float, hw: float = 1.0) -> dict | None:
    """回傳 {score, l, m, h}（0~100）；時間不在資料內或仰角太低回傳 None。hw：高雲權重。"""
    slot = _time_slot(nb_run["init_time"], nb_run["hours"], ms)
    if slot is None or el < MIN_EL:
        return None
    elev_km = (site.get("elev") or 0) / 1000
    clear, any_data, out = 1.0, False, {}
    for k, lo0, hi in LAYERS:
        if hi <= elev_km:
            out[k] = None
            continue
        vals, h = [], max(lo0, elev_km)
        while h <= hi + 1e-9:
            plat, plon = _destination(site["lat"], site["lon"], az, _dist_for_height(h - elev_km, el))
            ci = _nearest_cell(nb_run["cells"], plat, plon)
            if ci >= 0:
                v = _value_at(nb_run[k][ci], slot)
                if v is not None:
                    vals.append(v)
            h += STEP_KM
        value = sum(vals) / len(vals) if vals else None
        out[k] = None if value is None else _jsround(value)
        if value is not None:
            clear *= 1 - (hw if k == "h" else 1.0) * value / 100
            any_data = True
    out["score"] = _jsround(clear * 100) if any_data else None
    return out


def _series_at(run: dict, site_id: str, key: str, ms: float) -> float | None:
    ser = run.get("series", {}).get(site_id)
    if not ser or key not in ser:
        return None
    slot = _time_slot(run["init_time"], ser["hours"], ms)
    return None if slot is None else _value_at(ser[key], slot)


NIGHT_OFFSETS = range(-2, 3)  # 事件當晚，以及前後各兩晚


def _night_curve(ev: dict, site: dict, run: dict, nb: dict, offset: int = 0) -> dict | None:
    """用一筆起報算事件當晚逐時的晴空指數；目標每小時依當時位置重算視線。"""
    import sky  # astropy 較重，只在需要時載入
    utc = sky.night_hours(ev["time"], offset)
    fixed = (float(ev["az"]), float(ev["el"]))
    target = ev.get("target") or {}
    pos, sun = sky.positions(target if target.get("type") != "altaz" else {}, site, utc, fixed)
    hours, any_score = [], False
    for t, (az, el), sa in zip(utc, pos, sun):
        ms = t.timestamp() * 1000
        rec = {"t": iso(t), "el": _jsround(el), "sun": _jsround(sa), "score": None, "block": None, "rain": False}
        los = line_of_sight(site, nb, ms, az, el, high_weight(ev))
        if los and los["score"] is not None:
            tp = _series_at(run, site["id"], "tp", ms)
            layers = {k: los[k] for k in ("l", "m", "h") if los[k] is not None}
            top = max(layers, key=layers.get) if layers else None
            rec["rain"] = tp is not None and tp >= 0.2
            rec["score"] = _jsround(los["score"] / 2) if rec["rain"] else los["score"]
            rec["block"] = top if top and layers[top] >= BLOCK_MIN else None
            any_score = True
        hours.append(rec)
    return {"offset": offset, "init_time": run["init_time"], "hours": hours} if any_score else None


def update_event_history(sites: list[dict], runs: list[dict], nb_runs: dict[str, dict[str, dict]], demo: bool = False) -> None:
    """把每筆起報對每個事件的預報記下來（公開檔案，只放衍生結果）。

    nb_runs[site_id][init_time] = 周圍格點資料。只會新增還沒算過的起報；
    事件的時間、地點或指向改了，舊紀錄就作廢重算。

    每筆紀錄只有：晴空指數 score、天頂晴空 zenith（都是三層雲量合成的單一數字，
    無法反推原始雲量）、主要遮擋的雲層 block（l/m/h 或 null，不含數值）、
    是否有降水 rain（布林）。不放各層雲量、總雲量、系集範圍、降水量等原始數值。
    nights：事件當晚與前後各兩晚（offset −2…2），各用最新起報算 17–07 時逐時的同樣欄位，
    外加目標仰角 el 與太陽仰角 sun（天文計算）。
    """
    events = load_events()
    old = {}
    if HISTORY_FILE.exists():
        try:
            old = json.loads(HISTORY_FILE.read_text(encoding="utf-8")).get("events", {})
        except json.JSONDecodeError:
            pass
    by_id = {s["id"]: s for s in sites}
    now_ms = datetime.now(timezone.utc).timestamp() * 1000
    out = {}
    for ev in events:
        site = by_id.get(ev.get("site"))
        if not site or ev["_ms"] < now_ms - HISTORY_KEEP_DAYS * 86400e3:
            continue
        sig = f"{ev['site']}|{ev['time']}|{float(ev['az']):.2f}|{float(ev['el']):.2f}|{site['lat']}|{site['lon']}|{site.get('elev', 0)}"
        if high_weight(ev) != 1.0:
            sig += f"|hw{high_weight(ev)}"  # 算法不同，與舊紀錄區分（網頁 sigOf 要一致）
        prev = old.get(ev["id"], {})
        recs = {r["init_time"]: r for r in prev.get("runs", [])} if prev.get("sig") == sig else {}
        for run in runs:
            k = run["init_time"]
            nb = nb_runs.get(site["id"], {}).get(k)
            if k in recs or nb is None:
                continue
            los = line_of_sight(site, nb, ev["_ms"], float(ev["az"]), float(ev["el"]), high_weight(ev))
            if los is None:
                continue
            if los["score"] is None:
                continue
            zen = line_of_sight(site, nb, ev["_ms"], 0, 90)
            tp = _series_at(run, site["id"], "tp", ev["_ms"])
            layers = {k2: los[k2] for k2 in ("l", "m", "h") if los[k2] is not None}
            top = max(layers, key=layers.get) if layers else None
            rain = tp is not None and tp >= 0.2
            score = _jsround(los["score"] / 2) if rain else los["score"]
            recs[k] = {
                "init_time": k,
                "lead_h": round((ev["_ms"] - datetime.fromisoformat(k.replace("Z", "+00:00")).timestamp() * 1000) / 3600e3, 1),
                "score": score,
                "zenith": zen["score"] if zen else None,
                "block": top if top and layers[top] >= BLOCK_MIN else None,
                "rain": rain,
            }
        entry = {"sig": sig, "runs": sorted(recs.values(), key=lambda r: r["init_time"])}
        # 整晚逐時（事件當晚與前後各兩晚）：每晚用最新一筆涵蓋那晚的起報
        prev_n = {n.get("offset", 0): n for n in prev.get("nights", [])} if prev.get("sig") == sig else {}
        nights = []
        for off in NIGHT_OFFSETS:
            night = prev_n.get(off)
            for run in sorted(runs, key=lambda r: r["init_time"], reverse=True):
                nb = nb_runs.get(site["id"], {}).get(run["init_time"])
                if nb is None:
                    continue
                if night and night.get("init_time") >= run["init_time"]:
                    break  # 已經是最新的
                try:
                    curve = _night_curve(ev, site, run, nb, off)
                except Exception as e:  # 天文計算失敗不影響其他事件
                    log(f"警告：{ev['id']} 整晚預報計算失敗：{e}")
                    curve = None
                if curve:
                    night = curve
                    break
            if night:
                nights.append(night)
        if nights:
            entry["nights"] = nights
        out[ev["id"]] = entry
    # 起報的時間範圍（中繼資料，不含預報值），網頁用來判斷「還沒進入預報範圍」
    meta_runs = []
    for run in runs:
        hours = [h for sid in nb_runs for k, nb in nb_runs[sid].items() if k == run["init_time"] for h in nb["hours"]]
        if hours:
            meta_runs.append({"init_time": run["init_time"], "max_hour": max(hours)})
    meta_runs.sort(key=lambda r: r["init_time"])
    prev_meta = None
    if HISTORY_FILE.exists():
        try:
            prev_meta = json.loads(HISTORY_FILE.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            pass
    if not meta_runs and prev_meta:
        meta_runs = prev_meta.get("runs", [])  # 沒有原始資料時沿用
    pub_sites = [{k: s[k] for k in ("id", "name", "region", "lat", "lon", "elev") if k in s} for s in sites]
    if (prev_meta and prev_meta.get("events") == out and prev_meta.get("runs") == meta_runs
            and prev_meta.get("sites") == pub_sites and bool(prev_meta.get("demo")) == demo):
        return  # 沒變就不改檔，避免多餘的 commit
    data = {
        "generated_at": iso(datetime.now(timezone.utc)), "demo": demo,
        "source": "Google DeepMind WeatherNext 3 (via Google BigQuery)",
        "sites": pub_sites, "runs": meta_runs, "events": out,
    }
    HISTORY_FILE.parent.mkdir(parents=True, exist_ok=True)
    HISTORY_FILE.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    n = sum(len(v["runs"]) for v in out.values())
    log(f"已更新事件預報紀錄：{len(out)} 個事件、{n} 筆")


def bbox_wkt(sites: list[dict], pad: float = 0.15) -> str:
    lons = [s["lon"] for s in sites]
    lats = [s["lat"] for s in sites]
    w, e = round(min(lons) - pad, 3), round(max(lons) + pad, 3)
    s_, n = round(min(lats) - pad, 3), round(max(lats) + pad, 3)
    return f"POLYGON(({w} {s_}, {e} {s_}, {e} {n}, {w} {n}, {w} {s_}))"


def iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def write_output(sites: list[dict], runs: list[dict], table: str, bytes_billed: int | None, demo: bool) -> None:
    out = {
        "generated_at": iso(datetime.now(timezone.utc)),
        "demo": demo,
        "source": {"model": "WeatherNext 3", "table": table},
        "last_bytes_billed": bytes_billed,
        "units": {
            "tcc": "0-1", "tcc_p10": "0-1", "tcc_p90": "0-1",
            "hcc": "0-1", "mcc": "0-1", "lcc": "0-1",
            "t2m": "°C", "td2m": "°C", "ws10": "m/s", "tp": "mm/h",
        },
        "sites": sites,
        "runs": runs,
    }
    OUT_FILE.parent.mkdir(parents=True, exist_ok=True)
    OUT_FILE.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    log(f"已寫入 {OUT_FILE}（{OUT_FILE.stat().st_size / 1024:.0f} KB，{len(runs)} 筆預報）")


# ---------------------------------------------------------------- BigQuery

def make_client():
    from google.cloud import bigquery  # 延後匯入，--demo 不需要安裝

    project = os.environ.get("GCP_PROJECT") or None
    return bigquery.Client(project=project)


def job_config(step: str):
    from google.cloud import bigquery

    # 標籤讓 update_usage.py 能分辨哪些用量是這個網站的
    return bigquery.QueryJobConfig(labels={"app": "stargazing", "step": step})


def check_quota(force: bool) -> None:
    """依上次統計的用量（site/data/usage.json），快用完免費額度時停止抓取。"""
    p = USAGE_FILE
    if force or not p.exists():
        return
    try:
        u = json.loads(p.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return
    from zoneinfo import ZoneInfo

    try:
        this_month = datetime.now(ZoneInfo(u.get("billing_tz", "America/Los_Angeles"))).strftime("%Y-%m")
    except Exception:  # Windows 沒裝 tzdata 時，用太平洋標準時間近似
        this_month = (datetime.now(timezone.utc) - timedelta(hours=8)).strftime("%Y-%m")
    if u.get("demo") or u.get("month") != this_month:
        return
    stop = float(os.environ.get("QUOTA_STOP", "0.9"))
    ratio = u["used_bytes"] / u["free_bytes"]
    if ratio >= stop:
        raise SystemExit(
            f"本月已用掉免費額度的 {ratio:.0%}（上限設定 {stop:.0%}），停止抓取。"
            "確定要抓請加 --force，或在 Actions 手動執行時勾選 force。"
        )


def run_query(client, sql: str, label: str, step: str):
    from google.cloud import bigquery

    dry = client.query(sql, job_config=bigquery.QueryJobConfig(dry_run=True, use_query_cache=False))
    log(f"[{label}] 試算掃描量上限：{dry.total_bytes_processed / 1024**3:.2f} GB（未計叢集裁切，實際通常只有萬分之一左右）")
    job = client.query(sql, job_config=job_config(step))
    rows = list(job.result())
    billed = job.total_bytes_billed or 0
    log(f"[{label}] 實際計費：{billed / 1024**3:.3f} GB，{len(rows)} 列")
    return rows, billed


def latest_inits(client, table: str, bbox: str, init_hours: list[int] | None, n: int):
    hour_filter = ""
    if init_hours is not None:
        hour_filter = f"AND EXTRACT(HOUR FROM init_time) IN ({', '.join(str(h) for h in init_hours)})"
    sql = f"""
    SELECT DISTINCT init_time
    FROM `{table}`
    WHERE init_time >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 3 DAY)
      {hour_filter}
      AND ST_INTERSECTS(geography, ST_GEOGFROMTEXT('{bbox}'))
    ORDER BY init_time DESC
    LIMIT {n}
    """
    rows, billed = run_query(client, sql, "查最新起報時間", "discover")
    return [r.init_time for r in rows], billed


def fetch_runs(client, table: str, sites: list[dict], bbox: str, inits: list[datetime], max_hours: int):
    """一次查詢抓回所有地點周圍 NEIGHBOR_RADIUS_KM 內的格點。

    BigQuery 依掃描到的資料區塊計費，最近格點和周圍格點落在同一批區塊裡，
    所以合併成一個查詢，比分開查便宜。
    """
    pts_sql = ", ".join(f"ST_GEOGPOINT({float(s['lon'])}, {float(s['lat'])})" for s in sites)
    inits_sql = ", ".join(f"TIMESTAMP('{iso(t)}')" for t in inits)
    cols = ",\n      ".join(f"f.{src} AS {key}" for key, (src, _) in FIELDS.items())
    sql = f"""
    WITH pts AS (SELECT pt FROM UNNEST([{pts_sql}]) AS pt)
    SELECT c.init_time, ST_X(c.geography) AS lon, ST_Y(c.geography) AS lat, f.hours,
      {cols}
    FROM `{table}` AS c, UNNEST(c.forecast) AS f
    WHERE c.init_time IN ({inits_sql})
      AND ST_INTERSECTS(c.geography, ST_GEOGFROMTEXT('{bbox}'))
      AND EXISTS (SELECT 1 FROM pts WHERE ST_DWITHIN(c.geography, pts.pt, {NEIGHBOR_RADIUS_KM * 1000}))
      AND f.hours <= {int(max_hours)}
    ORDER BY c.init_time, lon, lat, f.hours
    """
    rows, billed = run_query(client, sql, "抓預報", "fetch")

    by_init: dict[datetime, dict[tuple, dict]] = {}
    for r in rows:
        cells = by_init.setdefault(r.init_time, {})
        c = cells.setdefault((r.lon, r.lat), {"hours": [], **{k: [] for k in FIELDS}})
        c["hours"].append(int(r.hours))
        for key, (_, conv) in FIELDS.items():
            v = getattr(r, key)
            c[key].append(None if v is None else CONVERT[conv](float(v)))

    runs, nbs = [], {}
    for init, cells in by_init.items():
        log(f"{iso(init)}：{len(cells)} 個格點")
        run, nb = build_from_cells(sites, init, cells)
        runs.append(run)
        for sid, v in nb.items():
            nbs.setdefault(sid, {})[run["init_time"]] = v
    return runs, nbs, billed


# ---------------------------------------------------------------- 假資料

def demo_runs(sites: list[dict], keep: int, max_hours: int) -> tuple[list[dict], dict]:
    """假資料：三層雲各自是會移動的空間波紋，讓不同方向的視線看到不同的雲量。"""
    now = datetime.now(timezone.utc)
    base = now.replace(minute=0, second=0, microsecond=0, hour=(now.hour // 6) * 6) - timedelta(hours=6)

    grid = set()  # 0.1 度格點中心
    for s in sites:
        for i in range(-6, 7):
            for j in range(-6, 7):
                lon, lat = round(round(s["lon"] * 10) / 10 + i / 10, 1), round(round(s["lat"] * 10) / 10 + j / 10, 1)
                if haversine_km(s["lat"], s["lon"], lat, lon) <= NEIGHBOR_RADIUS_KM + 8:
                    grid.add((lon, lat))

    clip = lambda v: min(max(v, 0.0), 1.0)
    runs, nbs = [], {}
    for k in range(keep):
        init = base - timedelta(hours=6 * k)
        rng = random.Random(int(init.timestamp()))
        ph = [rng.uniform(0, 2 * math.pi) for _ in range(6)]
        cells = {}
        for lon, lat in grid:
            c = {"hours": [], **{key: [] for key in FIELDS}}
            for h in range(1, max_hours + 1):
                local_h = (init + timedelta(hours=h + 8)).hour
                diurnal = 0.2 * math.sin((local_h - 9) / 24 * 2 * math.pi)
                syn = 0.3 * math.sin(h / 60 * 2 * math.pi + ph[0])
                low = clip(0.25 + diurnal + syn + 0.35 * math.sin(lon * 9 + lat * 5 + h / 7 + ph[1]))
                mid = clip(0.15 + syn + 0.35 * math.sin(lon * 6 - lat * 7 + h / 9 + ph[2]))
                high = clip(0.2 + 0.5 * syn + 0.4 * math.sin(lon * 4 + lat * 3 - h / 11 + ph[3]))
                tcc = 1 - (1 - low) * (1 - mid) * (1 - high)
                spread = 0.1 + 0.25 * h / max_hours
                t2m = 15 - 4 * math.cos((local_h - 14) / 24 * 2 * math.pi) * 0.5
                c["hours"].append(h)
                c["tcc"].append(round(tcc, 2))
                c["tcc_p10"].append(round(clip(tcc - spread), 2))
                c["tcc_p90"].append(round(clip(tcc + spread), 2))
                c["lcc"].append(round(low, 2))
                c["mcc"].append(round(mid, 2))
                c["hcc"].append(round(high, 2))
                c["t2m"].append(round(t2m, 1))
                c["td2m"].append(round(t2m - 1 - 6 * (1 - low), 1))
                c["ws10"].append(round(2 + 4 * abs(math.sin(h / 13 + lon)), 1))
                c["tp"].append(round(max(low - 0.75, 0) * 10, 1))
            cells[(lon, lat)] = c
        run, nb = build_from_cells(sites, init, cells)
        # 假資料的氣溫依測站海拔調整
        for s in sites:
            if s["id"] in run["series"]:
                ser = dict(run["series"][s["id"]])
                ser["t2m"] = [round(v - s.get("elev", 0) * 0.0065, 1) for v in ser["t2m"]]
                ser["td2m"] = [round(v - s.get("elev", 0) * 0.0065, 1) for v in ser["td2m"]]
                run["series"][s["id"]] = ser
        runs.append(run)
        for sid, v in nb.items():
            nbs.setdefault(sid, {})[run["init_time"]] = v
    return runs, nbs


# ---------------------------------------------------------------- main

def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--demo", action="store_true", help="產生假資料，不連 BigQuery")
    ap.add_argument("--force", action="store_true", help="沒有新預報也重新抓取")
    ap.add_argument("--events-only", action="store_true", help="不查 BigQuery，用 raw/ 現有資料重算事件")
    args = ap.parse_args()

    sites = load_sites()
    keep = int(os.environ.get("KEEP_RUNS", "2"))
    max_hours = int(os.environ.get("MAX_HOURS", "360"))
    ih = os.environ.get("INIT_HOURS", "0,6,12,18").strip().lower()
    init_hours = None if ih == "all" else [int(x) for x in ih.split(",") if x.strip()]

    if args.demo:
        runs, nbs = demo_runs(sites, keep, max_hours)
        write_output(sites, runs, "demo", None, demo=True)
        write_nb(sites, nbs, [r["init_time"] for r in runs])
        update_event_history(sites, runs, nbs, demo=True)
        return 0

    if args.events_only:
        existing = load_existing()
        if not existing:
            log("raw/ 沒有原始資料（快取可能已過期），等下次抓取時再算。")
            return 0
        runs = existing.get("runs", [])
        nbs = {s["id"]: {r["init_time"]: r for r in load_nb(s["id"]).get("runs", [])} for s in sites}
        update_event_history(sites, runs, nbs, demo=bool(existing.get("demo")))
        return 0

    table = os.environ.get("WN_TABLE")
    if not table:
        raise SystemExit("請設定環境變數 WN_TABLE，例如 my-project.weathernext.weathernext_3_0_0_0p1deg")

    check_quota(args.force)
    client = make_client()
    # 外框要涵蓋每個地點周圍 NEIGHBOR_RADIUS_KM（1 度緯度約 111 km，經度在台灣約 101 km）
    bbox = bbox_wkt(sites, pad=round(NEIGHBOR_RADIUS_KM / 100 + 0.05, 2))
    inits, billed_total = latest_inits(client, table, bbox, init_hours, keep)
    if not inits:
        log("最近 3 天找不到符合條件的起報時間，結束。")
        return 1
    log("最新起報時間：" + ", ".join(iso(t) for t in inits))

    # 沿用已有的資料：地點清單相同，且每個地點的周圍格點檔案都有這筆起報
    existing = load_existing()
    have: dict[str, dict] = {}
    nb_have: dict[str, dict[str, dict]] = {}
    site_ids = {s["id"] for s in sites}
    if existing and not existing.get("demo") and existing.get("source", {}).get("table") == table:
        old_sites = {s["id"]: (s["lat"], s["lon"]) for s in existing.get("sites", [])}
        same_sites = old_sites == {s["id"]: (s["lat"], s["lon"]) for s in sites}
        for sid in site_ids:
            nb_have[sid] = {r["init_time"]: r for r in load_nb(sid).get("runs", [])}
        for run in existing.get("runs", []):
            k = run["init_time"]
            if same_sites and set(run.get("series", {})) == site_ids and all(k in nb_have[sid] for sid in site_ids):
                have[k] = run

    wanted = [iso(t) for t in inits]
    to_fetch = [t for t in inits if args.force or iso(t) not in have]
    if not to_fetch:
        if existing and existing.get("sites") != sites:
            # 只改了名稱、海拔等資訊，不需要重抓，但要更新輸出
            runs = [have[k] for k in wanted if k in have]
            write_output(sites, runs, table, existing.get("last_bytes_billed"), demo=False)
            write_nb(sites, nb_have, [r["init_time"] for r in runs])
            update_event_history(sites, runs, nb_have)
            log("地點資訊有變更，已更新輸出（未重新查詢）。")
            return 0
        # 事件清單可能有新增，用現有資料補算
        update_event_history(sites, [have[k] for k in wanted if k in have], nb_have)
        log("沒有新的預報，不需要更新。")
        return 0

    new_runs, new_nbs, billed = fetch_runs(client, table, sites, bbox, to_fetch, max_hours)
    billed_total += billed
    for run in new_runs:
        have[run["init_time"]] = run
    for sid, by_init in new_nbs.items():
        nb_have.setdefault(sid, {}).update(by_init)
    runs = [have[k] for k in wanted if k in have]

    write_output(sites, runs, table, billed_total, demo=False)
    write_nb(sites, nb_have, [r["init_time"] for r in runs])
    update_event_history(sites, runs, nb_have)
    return 0


if __name__ == "__main__":
    sys.exit(main())
