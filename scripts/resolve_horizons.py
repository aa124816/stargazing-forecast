"""向 NASA JPL Horizons 查詢小行星／彗星事件的位置，寫回 site/events.json。

管理頁新增「小行星／彗星（JPL Horizons）」事件時只存編號或名稱；瀏覽器不能直接連
Horizons（沒有開放跨網域存取），所以由這支程式在 GitHub Actions 或本機查詢：

    python scripts/resolve_horizons.py           # 只查還沒查過、或地點／時間改過的事件
    python scripts/resolve_horizons.py --all     # 全部重查

查詢的是「從這個地點、在事件時刻」看到的位置（含視差，近地小行星也準），寫回：
    target.ra / target.dec   J2000（ICRF）天體測量座標，時與度
    target.hz_name           Horizons 回報的天體名稱
    az / el                  方位角、仰角（度，不含大氣折射）
查不到（例如名稱有多個符合）時寫入 target.error，網頁會顯示原因。
不使用 BigQuery，不花查詢額度。
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SITES_FILE = ROOT / "sites.json"
EVENTS_FILE = ROOT / "site" / "events.json"
API = "https://ssd.jpl.nasa.gov/api/horizons.api"


def log(msg: str) -> None:
    print(msg, flush=True)


def command_for(ident: str) -> str:
    """把使用者輸入的編號或名稱轉成 Horizons 的 COMMAND。"""
    s = ident.strip()
    if re.fullmatch(r"\d+", s):                                # 433 → 小行星編號
        return f"{s};"
    if "/" in s or re.fullmatch(r"\d+[PDI]", s, re.I):        # C/2023 A3、12P → 彗星，取最近一次回歸
        return f"DES={s};CAP;NOFRAG;"
    if re.fullmatch(r"\d{4} [A-Z]{2}\d*", s):                  # 2024 YR4 → 暫定編號
        return f"DES={s};"
    return f"{s};"                                             # 名稱，例如 Eros


def query(ident: str, lat: float, lon: float, elev_m: float, when: datetime) -> dict:
    q = lambda v: f"'{v}'"
    params = {
        "format": "json", "COMMAND": q(command_for(ident)), "OBJ_DATA": "NO", "MAKE_EPHEM": "YES",
        "EPHEM_TYPE": "OBSERVER", "CENTER": q("coord@399"), "COORD_TYPE": "GEODETIC",
        "SITE_COORD": q(f"{lon},{lat},{elev_m / 1000:.3f}"), "TIME_TYPE": "UT",
        "TLIST": q(when.strftime("%Y-%m-%d %H:%M:%S")), "QUANTITIES": q("1,4"),
        "ANG_FORMAT": "DEG", "CSV_FORMAT": "YES",
    }
    req = urllib.request.Request(f"{API}?{urllib.parse.urlencode(params)}", headers={"User-Agent": "stargazing-forecast"})
    with urllib.request.urlopen(req, timeout=60) as r:
        data = json.loads(r.read())
    if "error" in data:
        return {"error": str(data["error"])[:300]}
    text = data.get("result", "")
    if "$$SOE" not in text:
        # 名稱有多個符合時，Horizons 會列出候選清單（虛線後每行一個）
        lines = text.splitlines()
        dash = next((i for i, ln in enumerate(lines) if ln.strip().startswith("----")), None)
        if dash is not None:
            cands = [" ".join(ln.split()) for ln in lines[dash + 1:] if ln.strip()][:6]
            cands = [c for c in cands if re.match(r"-?\d", c)]
            if cands:
                return {"error": "有多個天體符合，請改填編號。候選：" + "；".join(cands)[:280]}
        rest = [ln.strip() for ln in lines if ln.strip() and not ln.startswith("*")]
        return {"error": " / ".join(rest[:6])[:300] or "Horizons 沒有回傳星曆"}
    m = re.search(r"Target body name:\s*(.+?)\s{2,}", text)
    row = text.split("$$SOE")[1].split("$$EOE")[0].strip().splitlines()[0]
    cols = [c.strip() for c in row.split(",")]
    nums = [float(c) for c in cols[1:] if re.fullmatch(r"-?\d+(\.\d+)?", c)]
    if len(nums) < 4:
        return {"error": f"無法解讀 Horizons 回傳的資料：{row[:120]}"}
    ra_deg, dec, az, el = nums[:4]
    return {"name": m.group(1) if m else ident, "ra": ra_deg / 15, "dec": dec, "az": az, "el": el}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true", help="全部重查")
    args = ap.parse_args()

    if not EVENTS_FILE.exists():
        log("沒有 site/events.json，結束。")
        return 0
    sites = {s["id"]: s for s in json.loads(SITES_FILE.read_text(encoding="utf-8"))}
    events = json.loads(EVENTS_FILE.read_text(encoding="utf-8"))
    changed = 0
    for ev in events:
        t = ev.get("target") or {}
        if t.get("type") != "horizons":
            continue
        site = sites.get(ev.get("site"))
        if not site:
            log(f"略過「{ev.get('name')}」：找不到地點 {ev.get('site')}")
            continue
        key = f"{t.get('id')}|{site['lat']},{site['lon']},{site.get('elev', 0)}|{ev.get('time')}"
        if not args.all and t.get("resolved_for") == key:
            continue
        when = datetime.fromisoformat(ev["time"].replace("Z", "+00:00"))
        try:
            r = query(str(t.get("id", "")), site["lat"], site["lon"], site.get("elev", 0), when)
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as e:
            log(f"「{ev.get('name')}」查詢失敗（下次再試）：{e}")
            continue
        new_t = {"type": "horizons", "id": t.get("id"), "resolved_for": key}
        if "error" in r:
            new_t["error"] = r["error"]
            ev["az"] = ev["el"] = None
            log(f"「{ev.get('name')}」：Horizons 查不到 → {r['error']}")
        else:
            new_t.update({"hz_name": r["name"], "ra": round(r["ra"], 6), "dec": round(r["dec"], 5), "epoch": "J2000"})
            ev["az"], ev["el"] = round(r["az"], 2), round(r["el"], 2)
            log(f"「{ev.get('name')}」：{r['name']} 方位 {ev['az']}° 仰角 {ev['el']}°")
        ev["target"] = new_t
        changed += 1
        time.sleep(1)  # 對 JPL 的伺服器客氣一點

    if changed:
        text = "[\n" + ",\n".join("  " + json.dumps(e, ensure_ascii=False, separators=(",", ":")) for e in events) + "\n]\n"
        EVENTS_FILE.write_text(text, encoding="utf-8")
        log(f"已更新 {changed} 個事件。")
    else:
        log("沒有需要查詢的事件。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
