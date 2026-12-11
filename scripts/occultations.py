"""MRT 掩星日曆：抓接下來一個月的掩星事件，算各 MRT 觀測站的視線晴空指數。

資料來源：MRT 計畫的掩星日曆（https://perso.imcce.fr/melaine-saillenfest/mrt/occultations/calendar.html）
讀取的檔案 occEvents.json；預報原始來源為 LIneA、Lucky Star、GaiaMoons。

日曆只給「各 MRT 站平均」的方位、仰角，所以先在各站的平均位置把它反推成恆星的赤經赤緯，
再算出每一站實際看到的方位、仰角，用 raw/ 的 WN3 資料沿視線算晴空指數（不查 BigQuery）。

    python scripts/occultations.py

結果寫到 site/data/occultations.json（公開，只有衍生的晴空指數，不含原始雲量）。
抓不到日曆時沿用上一次的事件清單。
"""
from __future__ import annotations

import json
import sys
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fetch_forecast as ff  # noqa: E402

CAL_URL = "https://perso.imcce.fr/melaine-saillenfest/mrt/occultations/occEvents.json"
CAL_PAGE = "https://perso.imcce.fr/melaine-saillenfest/mrt/occultations/calendar.html"
OUT = ff.ROOT / "site" / "data" / "occultations.json"
DAYS_AHEAD = 30
KEEP_PAST_H = 3  # 剛過去幾小時內的事件還留著
MRT_PREFIX = "mrt-"  # sites.json 中 MRT 觀測站的 id 開頭


def log(msg: str) -> None:
    print(msg, flush=True)


def fetch_calendar() -> list[dict] | None:
    req = urllib.request.Request(CAL_URL, headers={"User-Agent": "stargazing-forecast"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            data = json.loads(r.read())
        return data if isinstance(data, list) else None
    except Exception as e:  # 網路錯誤、格式錯誤
        log(f"抓不到 MRT 掩星日曆：{e}")
        return None


def _num(v) -> float | None:
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def star_radec(t: datetime, az: float, el: float, stations: list[dict]) -> tuple[float, float]:
    """在各站平均位置，把平均方位仰角反推成赤經（時）、赤緯（度），ICRS。"""
    from astropy import units as u
    from astropy.coordinates import AltAz, EarthLocation, SkyCoord
    from astropy.time import Time
    import sky  # noqa: F401  套用 IERS 設定（不連網）

    lat = sum(s["lat"] for s in stations) / len(stations)
    lon = sum(s["lon"] for s in stations) / len(stations)
    loc = EarthLocation(lat=lat * u.deg, lon=lon * u.deg, height=0 * u.m)
    c = SkyCoord(az=az * u.deg, alt=el * u.deg, frame=AltAz(obstime=Time(t), location=loc)).icrs
    return c.ra.deg / 15, c.dec.deg


def main() -> int:
    sites = ff.load_sites()
    stations = [s for s in sites if s["id"].startswith(MRT_PREFIX)]
    if not stations:
        log("sites.json 沒有 MRT 觀測站（id 以 mrt- 開頭），結束。")
        return 0

    prev = {}
    if OUT.exists():
        try:
            prev = json.loads(OUT.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            prev = {}
    cal = fetch_calendar()
    fetched = cal is not None
    if cal is None:
        cal = prev.get("calendar", [])
    now = datetime.now(timezone.utc)
    lo, hi = now - timedelta(hours=KEEP_PAST_H), now + timedelta(days=DAYS_AHEAD)

    existing = ff.load_existing() or {}
    runs = sorted(existing.get("runs", []), key=lambda r: r["init_time"], reverse=True)
    nbs = {s["id"]: {r["init_time"]: r for r in ff.load_nb(s["id"]).get("runs", [])} for s in stations}

    import sky
    events, keep_cal = [], []
    for e in cal:
        try:
            t = datetime.fromisoformat(str(e["avTime"]).replace("Z", "+00:00"))
        except (KeyError, ValueError):
            continue
        if not (lo <= t <= hi):
            continue
        keep_cal.append(e)
        az, el = _num(e.get("avAzimuth")), _num(e.get("avElevation"))
        ev = {
            "name": str(e.get("name", ""))[:60], "time": ff.iso(t),
            "G": _num(e.get("G")), "magdrop": _num(e.get("magdrop")), "maxdur": _num(e.get("maxdur")),
            "unc": _num(e.get("time_uncertainty")), "url": str(e.get("url", ""))[:300],
            "stations": [],
        }
        if az is None or el is None:
            events.append(ev)
            continue
        ra, dec = star_radec(t, az, el, stations)
        ev["ra"], ev["dec"] = round(ra, 5), round(dec, 4)
        ms = t.timestamp() * 1000
        for s in stations:
            pos, sun = sky.positions({"type": "radec", "ra": ra, "dec": dec, "epoch": "J2000"}, s, [t])
            saz, sel = pos[0]
            rec = {"id": s["id"], "az": round(saz, 1), "el": round(sel, 1), "sun": round(sun[0]), "score": None,
                   "block": None, "rain": False, "init_time": None}
            for run in runs:  # 用最新一筆涵蓋這個時刻的起報
                nb = nbs[s["id"]].get(run["init_time"])
                los = nb and ff.line_of_sight(s, nb, ms, saz, sel)
                if not los or los["score"] is None:
                    continue
                tp = ff._series_at(run, s["id"], "tp", ms)
                layers = {k: los[k] for k in ("l", "m", "h") if los[k] is not None}
                top = max(layers, key=layers.get) if layers else None
                rec["rain"] = tp is not None and tp >= 0.2
                rec["score"] = ff._jsround(los["score"] / 2) if rec["rain"] else los["score"]
                rec["block"] = top if top and layers[top] >= ff.BLOCK_MIN else None
                rec["init_time"] = run["init_time"]
                break
            ev["stations"].append(rec)
        events.append(ev)
    events.sort(key=lambda x: x["time"])

    meta_runs = [{"init_time": r["init_time"]} for r in runs]
    data = {
        "source": {"calendar": CAL_PAGE, "data": CAL_URL, "predictions": ["LIneA", "Lucky Star", "GaiaMoons"],
                   "weather": "Google DeepMind WeatherNext 3 (via Google BigQuery)"},
        "calendar_fetched_at": ff.iso(now) if fetched else prev.get("calendar_fetched_at"),
        "stations": [{k: s[k] for k in ("id", "name", "region", "lat", "lon", "elev") if k in s} for s in stations],
        "latest_init": runs[0]["init_time"] if runs else None,
        "max_hour": max((h for sid in nbs for r in nbs[sid].values() for h in r["hours"]), default=None),
        "events": events,
        "calendar": keep_cal,  # 抓不到日曆時沿用
    }
    body = {k: v for k, v in data.items() if k != "calendar_fetched_at"}
    prev_body = {k: v for k, v in prev.items() if k != "calendar_fetched_at"}
    if body == prev_body:
        log("掩星資料沒有變動。")
        return 0
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    n = sum(1 for ev in events for s in ev["stations"] if s["score"] is not None)
    log(f"已更新掩星：{len(events)} 個事件，{n} 個站次有晴空指數。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
