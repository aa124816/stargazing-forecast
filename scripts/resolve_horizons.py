"""向 NASA JPL Horizons 查詢小行星／彗星事件的位置，寫回 site/events.json。

管理頁按「查詢 JPL Horizons」時，管理後端（admin-api/）已經查好並存入座標；
這支程式在 GitHub Actions 補查還沒查過、或地點座標改過的事件：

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
import sys
import time
import urllib.error
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SITES_FILE = ROOT / "sites.json"
EVENTS_FILE = ROOT / "site" / "events.json"
sys.path.insert(0, str(ROOT / "admin-api"))
from horizons import query, resolved_key  # noqa: E402  與管理後端共用


def log(msg: str) -> None:
    print(msg, flush=True)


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
        key = resolved_key(str(t.get("id")), site, ev.get("time"))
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
            new_t["error"] = (r["error"] + ("候選：" + "；".join(f"{c['id']} {c['label']}" for c in r["candidates"][:6]) if r.get("candidates") else ""))[:400]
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
