"""NASA JPL Horizons 查詢（管理後端與 scripts/resolve_horizons.py 共用）。

只用標準函式庫，兩邊都能直接 import。
"""
from __future__ import annotations

import json
import re
import urllib.parse
import urllib.request
from datetime import datetime

API = "https://ssd.jpl.nasa.gov/api/horizons.api"
ID_RE = re.compile(r"[\w\s()/'.,+-]{1,40}")


def command_for(ident: str) -> str:
    """把使用者輸入的編號或名稱轉成 Horizons 的 COMMAND。"""
    s = ident.strip()
    if re.fullmatch(r"\d+", s):                                # 433 → 小行星編號（或 Horizons 紀錄編號）
        return f"{s};"
    if "/" in s or re.fullmatch(r"\d+[PDI]", s, re.I):        # C/2023 A3、12P → 彗星，取最近一次回歸
        return f"DES={s};CAP;NOFRAG;"
    if re.fullmatch(r"\d{4} [A-Z]{2}\d*", s):                  # 2024 YR4 → 暫定編號
        return f"DES={s};"
    return f"{s};"                                             # 名稱，例如 Eros


def resolved_key(ident: str, site: dict, time_iso: str) -> str:
    """記錄「依哪個目標、地點、時間查的」，內容變了才重查。"""
    return f"{ident}|{site['lat']},{site['lon']},{site.get('elev', 0)}|{time_iso}"


def _candidates(lines: list[str]) -> list[dict]:
    dash = next((i for i, ln in enumerate(lines) if ln.strip().startswith("----")), None)
    if dash is None:
        return []
    out, periodic = [], []
    for ln in lines[dash + 1:]:
        text = " ".join(ln.split())
        m = re.match(r"(-?\d+)\s", text + " ")
        if not text or not m:
            continue
        out.append({"id": m.group(1), "label": text[len(m.group(1)):].strip()})
        for p in re.findall(r"\b(\d+[PDI])\b", text):
            if p not in periodic:
                periodic.append(p)
    # 週期彗星列出很多次回歸時，提供「最近一次回歸」的捷徑放最前面
    first = [{"id": p, "label": f"{p}（週期彗星，最近一次回歸）"} for p in periodic]
    return (first + out)[:20]


def query(ident: str, lat: float, lon: float, elev_m: float, when: datetime, timeout: float = 60) -> dict:
    """回傳 {name, ra(時), dec, az, el}，或 {error, candidates?}。"""
    q = lambda v: f"'{v}'"
    params = {
        "format": "json", "COMMAND": q(command_for(ident)), "OBJ_DATA": "NO", "MAKE_EPHEM": "YES",
        "EPHEM_TYPE": "OBSERVER", "CENTER": q("coord@399"), "COORD_TYPE": "GEODETIC",
        "SITE_COORD": q(f"{lon},{lat},{elev_m / 1000:.3f}"), "TIME_TYPE": "UT",
        "TLIST": q(when.strftime("%Y-%m-%d %H:%M:%S")), "QUANTITIES": q("1,4"),
        "ANG_FORMAT": "DEG", "CSV_FORMAT": "YES",
    }
    req = urllib.request.Request(f"{API}?{urllib.parse.urlencode(params)}", headers={"User-Agent": "stargazing-forecast"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        data = json.loads(r.read())
    if "error" in data:
        return {"error": str(data["error"])[:300]}
    text = data.get("result", "")
    if "$$SOE" not in text:
        lines = text.splitlines()
        cands = _candidates(lines)
        if cands:
            return {"error": "有多個天體符合，請從候選中選一個（或改填編號）。", "candidates": cands}
        if "No matches found" in text:
            return {"error": f"JPL Horizons 找不到符合「{ident}」的天體，請確認拼字，或改用編號（例如 433、C/2023 A3、12P）。"}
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
