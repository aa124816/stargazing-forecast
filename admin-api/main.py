"""管理頁的後端（Cloud Run）：用 Google 帳號登入，代替管理者讀寫 GitHub。

- 每個請求都要帶 Google 簽發的 ID token（Authorization: Bearer ...），
  驗證簽章、audience = GOOGLE_CLIENT_ID、email 已驗證、email 在 ALLOWED_EMAILS 名單內。
- GitHub 權杖存在 Secret Manager，只在伺服器上使用，不會傳給瀏覽器。
- 只能讀寫 sites.json 與 site/events.json，寫入前檢查格式並由伺服器重新排版；
  另外只能觸發 update.yml workflow、讀取最近的執行紀錄。

環境變數：
    GOOGLE_CLIENT_ID   OAuth 用戶端 ID（xxx.apps.googleusercontent.com）
    ALLOWED_EMAILS     允許登入的 email，逗號分隔
    ALLOWED_ORIGINS    允許跨網域呼叫的網頁來源，逗號分隔
    GITHUB_REPO        例如 aa124816/stargazing-forecast
    GITHUB_BRANCH      預設 main
    GITHUB_SECRET      Secret Manager 的版本路徑，例如 projects/star-observation/secrets/github-admin-token/versions/latest
"""

from __future__ import annotations

import base64
import json
import os
import re
import time
from datetime import datetime
from functools import wraps

import requests
from flask import Flask, g, jsonify, request
from google.auth.transport import requests as g_requests
from google.oauth2 import id_token

import horizons

app = Flask(__name__)

CLIENT_ID = os.environ.get("GOOGLE_CLIENT_ID", "").strip()
ALLOWED_EMAILS = {e.strip().lower() for e in os.environ.get("ALLOWED_EMAILS", "").split(",") if e.strip()}
ALLOWED_ORIGINS = {o.strip() for o in os.environ.get("ALLOWED_ORIGINS", "").split(",") if o.strip()}
REPO = os.environ.get("GITHUB_REPO", "")
BRANCH = os.environ.get("GITHUB_BRANCH", "main")
SECRET = os.environ.get("GITHUB_SECRET", "")
WORKFLOW = "update.yml"
GH = "https://api.github.com"

FILES = {"sites": "sites.json", "events": "site/events.json"}
MAX_BYTES = 200_000

# 與 site/admin.js、scripts/fetch_forecast.py 一致
BOUNDS = {"lat": (21.0, 26.5), "lon": (118.0, 122.5)}
MAX_SITES = 30
MAX_EVENTS = 100
PLANETS = {"mercury", "venus", "mars", "jupiter", "saturn", "uranus", "neptune", "moon"}

_google_req = g_requests.Request()
_token_cache = {"value": None, "at": 0.0}


class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status, self.message = status, message


@app.errorhandler(ApiError)
def _api_error(e: ApiError):
    return jsonify({"error": e.message}), e.status


# ---------------------------------------------------------------- CORS

@app.after_request
def _cors(resp):
    origin = request.headers.get("Origin")
    if origin and origin in ALLOWED_ORIGINS:
        resp.headers["Access-Control-Allow-Origin"] = origin
        resp.headers["Vary"] = "Origin"
        resp.headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type"
        resp.headers["Access-Control-Allow-Methods"] = "GET, PUT, POST, OPTIONS"
        resp.headers["Access-Control-Max-Age"] = "3600"
    resp.headers["Cache-Control"] = "no-store"
    return resp


@app.route("/api/<path:_>", methods=["OPTIONS"])
def _preflight(_):
    return "", 204


# ---------------------------------------------------------------- 登入

def require_login(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        if not CLIENT_ID or not ALLOWED_EMAILS:
            raise ApiError(503, "後端尚未設定 GOOGLE_CLIENT_ID 或 ALLOWED_EMAILS。")
        auth = request.headers.get("Authorization", "")
        if not auth.startswith("Bearer "):
            raise ApiError(401, "請先用 Google 帳號登入。")
        try:
            info = id_token.verify_oauth2_token(auth[7:], _google_req, CLIENT_ID)
        except Exception:
            raise ApiError(401, "登入已過期或無效，請重新登入。")
        if info.get("iss") not in ("accounts.google.com", "https://accounts.google.com"):
            raise ApiError(401, "登入無效。")
        email = str(info.get("email", "")).lower()
        if not info.get("email_verified") or email not in ALLOWED_EMAILS:
            raise ApiError(403, f"{email or '這個帳號'} 不在管理者名單內。")
        g.email = email
        return fn(*args, **kwargs)
    return wrapper


# ---------------------------------------------------------------- GitHub

def github_token() -> str:
    if _token_cache["value"] and time.time() - _token_cache["at"] < 600:
        return _token_cache["value"]
    if not SECRET:
        raise ApiError(503, "後端尚未設定 GITHUB_SECRET。")
    from google.cloud import secretmanager

    try:
        resp = secretmanager.SecretManagerServiceClient().access_secret_version(name=SECRET)
    except Exception:
        raise ApiError(503, "讀不到 GitHub 權杖（Secret Manager 還沒有存入權杖？）。")
    _token_cache.update(value=resp.payload.data.decode("utf-8").strip(), at=time.time())
    return _token_cache["value"]


def gh(method: str, path: str, **kw):
    r = requests.request(method, f"{GH}{path}", timeout=20, headers={
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Authorization": f"Bearer {github_token()}",
        "User-Agent": "stargazing-admin",
    }, **kw)
    if r.status_code == 401:
        _token_cache["value"] = None
        raise ApiError(502, "GitHub 權杖無效或已過期，請更新 Secret Manager 裡的權杖。")
    if r.status_code == 409:
        raise ApiError(409, "檔案在你編輯期間被改過了，請重新整理頁面再修改。")
    if r.status_code >= 400:
        raise ApiError(502, f"GitHub 回應 {r.status_code}：{r.json().get('message', '') if r.content else ''}"[:200])
    return r.json() if r.content else {}


def read_file(key: str) -> tuple[str, str | None]:
    try:
        f = gh("GET", f"/repos/{REPO}/contents/{FILES[key]}", params={"ref": BRANCH})
    except ApiError as e:
        if "404" in e.message and key == "events":
            return "[]", None
        raise
    return base64.b64decode(f["content"]).decode("utf-8"), f["sha"]


# ---------------------------------------------------------------- 格式檢查

def _str(v, n: int, field: str, required: bool = True) -> str:
    if v is None and not required:
        return ""
    if not isinstance(v, str) or (required and not v.strip()) or len(v) > n:
        raise ApiError(400, f"{field} 必須是 1–{n} 字的文字。")
    return v


def _num(v, lo: float, hi: float, field: str) -> float:
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not (lo <= v <= hi):
        raise ApiError(400, f"{field} 必須是 {lo}–{hi} 的數字。")
    return v


def _only(d: dict, keys: set, field: str):
    extra = set(d) - keys
    if extra:
        raise ApiError(400, f"{field} 有不允許的欄位：{', '.join(sorted(extra))}")


def check_sites(data) -> list:
    if not isinstance(data, list) or not (1 <= len(data) <= MAX_SITES):
        raise ApiError(400, f"地點清單必須有 1–{MAX_SITES} 個地點。")
    ids = set()
    for s in data:
        if not isinstance(s, dict):
            raise ApiError(400, "地點格式錯誤。")
        _only(s, {"id", "name", "region", "lat", "lon", "elev"}, "地點")
        if not isinstance(s.get("id"), str) or not re.fullmatch(r"[a-z0-9_-]{1,40}", s["id"]) or s["id"] in ids:
            raise ApiError(400, f"地點 id 不合法或重複：{s.get('id')}")
        ids.add(s["id"])
        _str(s.get("name"), 40, "地點名稱")
        _str(s.get("region"), 40, "地區", required=False)
        _num(s.get("lat"), *BOUNDS["lat"], "緯度")
        _num(s.get("lon"), *BOUNDS["lon"], "經度")
        if "elev" in s:
            _num(s["elev"], 0, 4000, "海拔")
    return data


def check_events(data, site_ids: set) -> list:
    if not isinstance(data, list) or len(data) > MAX_EVENTS:
        raise ApiError(400, f"事件最多 {MAX_EVENTS} 個。")
    ids = set()
    for ev in data:
        if not isinstance(ev, dict):
            raise ApiError(400, "事件格式錯誤。")
        _only(ev, {"id", "name", "site", "time", "target", "az", "el", "note"}, "事件")
        if not isinstance(ev.get("id"), str) or not re.fullmatch(r"[\w-]{1,60}", ev["id"]) or ev["id"] in ids:
            raise ApiError(400, f"事件 id 不合法或重複：{ev.get('id')}")
        ids.add(ev["id"])
        _str(ev.get("name"), 80, "事件名稱")
        _str(ev.get("note"), 500, "備註", required=False)
        if ev.get("site") not in site_ids:
            raise ApiError(400, f"事件「{ev['name']}」的地點不在地點清單裡。")
        t = ev.get("time")
        if not isinstance(t, str) or not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", t):
            raise ApiError(400, "事件時間格式應為 2026-12-13T15:00:00Z。")
        datetime.fromisoformat(t.replace("Z", "+00:00"))
        tg = ev.get("target")
        if not isinstance(tg, dict):
            raise ApiError(400, "事件缺少目標。")
        typ = tg.get("type")
        if typ == "planet":
            _only(tg, {"type", "body"}, "目標")
            if tg.get("body") not in PLANETS:
                raise ApiError(400, "行星名稱不正確。")
        elif typ == "radec":
            _only(tg, {"type", "ra", "dec", "epoch"}, "目標")
            _num(tg.get("ra"), 0, 24, "赤經（時）")
            _num(tg.get("dec"), -90, 90, "赤緯")
            if tg.get("epoch", "J2000") not in ("J2000", "date"):
                raise ApiError(400, "座標曆元只能是 J2000 或 date。")
        elif typ == "altaz":
            _only(tg, {"type"}, "目標")
        elif typ == "horizons":
            _only(tg, {"type", "id", "resolved_for", "hz_name", "ra", "dec", "epoch", "error"}, "目標")
            if not isinstance(tg.get("id"), str) or not re.fullmatch(r"[\w\s()/'.,+-]{1,40}", tg["id"]):
                raise ApiError(400, "小行星／彗星編號或名稱不合法。")
            for k, n in (("resolved_for", 200), ("hz_name", 120), ("error", 400)):
                if k in tg:
                    _str(tg[k], n, k)
            for k, lo, hi in (("ra", 0, 24), ("dec", -90, 90)):
                if k in tg:
                    _num(tg[k], lo, hi, k)
        else:
            raise ApiError(400, "目標類型不正確。")
        for k, lo, hi in (("az", 0, 360), ("el", -90, 90)):
            if ev.get(k) is None and typ == "horizons":
                continue
            _num(ev.get(k), lo, hi, "方位角" if k == "az" else "仰角")
    return data


def dump(items: list) -> str:
    """與 site/admin.js、scripts/resolve_horizons.py 相同的排版：每項一行。"""
    if not items:
        return "[]\n"
    return "[\n" + ",\n".join("  " + json.dumps(x, ensure_ascii=False, separators=(",", ":")) for x in items) + "\n]\n"


def clean_message(msg) -> str:
    msg = re.sub(r"[\r\n\t]+", " ", str(msg or "")).strip()[:100]
    return msg or "管理頁更新"


# ---------------------------------------------------------------- API

@app.get("/api/me")
@require_login
def me():
    return jsonify({"email": g.email, "repo": REPO, "branch": BRANCH})


@app.get("/api/files/<key>")
@require_login
def get_file(key):
    if key not in FILES:
        raise ApiError(404, "沒有這個檔案。")
    text, sha = read_file(key)
    return jsonify({"text": text, "sha": sha})


@app.put("/api/files/<key>")
@require_login
def put_file(key):
    if key not in FILES:
        raise ApiError(404, "沒有這個檔案。")
    if (request.content_length or 0) > MAX_BYTES:
        raise ApiError(413, "資料太大。")
    body = request.get_json(silent=True)
    if not isinstance(body, dict) or "data" not in body:
        raise ApiError(400, "請求格式錯誤。")
    if key == "sites":
        data = check_sites(body["data"])
    else:
        sites_text, _ = read_file("sites")
        data = check_events(body["data"], {s["id"] for s in json.loads(sites_text)})
    text = dump(data)
    if len(text.encode("utf-8")) > MAX_BYTES:
        raise ApiError(413, "資料太大。")
    payload = {"message": clean_message(body.get("message")), "content": base64.b64encode(text.encode("utf-8")).decode(), "branch": BRANCH}
    sha = body.get("sha")
    if sha:
        if not isinstance(sha, str) or not re.fullmatch(r"[0-9a-f]{40}", sha):
            raise ApiError(400, "sha 格式錯誤。")
        payload["sha"] = sha
    res = gh("PUT", f"/repos/{REPO}/contents/{FILES[key]}", json=payload)
    app.logger.info("write %s by %s", FILES[key], g.email)
    return jsonify({"sha": res["content"]["sha"], "text": text})


@app.post("/api/dispatch")
@require_login
def dispatch():
    body = request.get_json(silent=True) or {}
    mode = body.get("mode")
    if mode not in ("fetch", "usage", "deploy"):
        raise ApiError(400, "mode 只能是 fetch、usage 或 deploy。")
    gh("POST", f"/repos/{REPO}/actions/workflows/{WORKFLOW}/dispatches",
       json={"ref": BRANCH, "inputs": {"mode": mode, "force": "true" if body.get("force") is True else "false"}})
    app.logger.info("dispatch %s by %s", mode, g.email)
    return jsonify({"ok": True})


@app.get("/api/runs")
@require_login
def runs():
    data = gh("GET", f"/repos/{REPO}/actions/workflows/{WORKFLOW}/runs", params={"per_page": 5, "event": "workflow_dispatch"})
    keep = ("id", "status", "conclusion", "created_at", "updated_at", "html_url", "display_title")
    return jsonify({"workflow_runs": [{k: r.get(k) for k in keep} for r in data.get("workflow_runs", [])]})


@app.post("/api/horizons")
@require_login
def horizons_lookup():
    """管理頁「查詢」按鈕：依事件的地點與時間向 JPL Horizons 查目標位置。"""
    body = request.get_json(silent=True) or {}
    ident = body.get("id")
    if not isinstance(ident, str) or not horizons.ID_RE.fullmatch(ident.strip()):
        raise ApiError(400, "請輸入編號或名稱（最多 40 字，只能用英數字與 ( ) / ' . , + - 空白）。")
    ident = ident.strip()
    t = body.get("time")
    if not isinstance(t, str) or not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", t):
        raise ApiError(400, "時間格式不正確。")
    when = datetime.fromisoformat(t.replace("Z", "+00:00"))
    text, _ = read_file("sites")  # 以 repo 上的地點座標為準
    site = next((s for s in json.loads(text) if s.get("id") == body.get("site")), None)
    if not site:
        raise ApiError(400, "找不到這個地點（新地點請先儲存地點清單）。")
    try:
        r = horizons.query(ident, site["lat"], site["lon"], site.get("elev", 0), when, timeout=40)
    except Exception as e:  # 網路錯誤、逾時
        app.logger.warning("horizons failed: %s", e)
        raise ApiError(502, "JPL Horizons 沒有回應，請稍後再試。")
    if "error" in r:
        return jsonify({"ok": False, "error": r["error"], "candidates": r.get("candidates", [])})
    return jsonify({"ok": True, "id": ident, "name": r["name"], "ra": round(r["ra"], 6), "dec": round(r["dec"], 5),
                    "az": round(r["az"], 2), "el": round(r["el"], 2), "resolved_for": horizons.resolved_key(ident, site, t)})


@app.get("/")
def health():
    return jsonify({"service": "stargazing-admin", "ok": True})


if __name__ == "__main__":
    app.run(port=int(os.environ.get("PORT", "8080")), debug=False)
