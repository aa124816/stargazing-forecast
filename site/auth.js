// 管理者 Google 登入與後端呼叫（admin.html、usage.html 共用）
// 登入憑證是 Google 簽發的 ID token（約 1 小時有效），只存在這個分頁的 sessionStorage。
// 是否在管理者名單內由後端判斷；網頁這邊不做任何權限決定。
(() => {
  const C = window.ADMIN_CONFIG || {};
  const KEY = "admin.idtoken";
  const handlers = {};
  let token = null, email = null;

  const on = (ev, fn) => (handlers[ev] ||= []).push(fn);
  const fire = (ev, arg) => (handlers[ev] || []).forEach((fn) => fn(arg));

  function claims(jwt) {
    try { return JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))); } catch { return null; }
  }
  const fresh = (jwt) => { const c = claims(jwt); return !!c && c.exp * 1000 > Date.now() + 60e3; };

  async function api(path, opts = {}) {
    if (!token) { const e = new Error("請先用 Google 帳號登入。"); e.status = 401; throw e; }
    const res = await fetch(C.apiBase + path, {
      ...opts,
      headers: { Authorization: `Bearer ${token}`, ...(opts.body ? { "Content-Type": "application/json" } : {}) },
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const e = new Error(body.error || `HTTP ${res.status}`);
      e.status = res.status;
      if (res.status === 401) logout(true);
      throw e;
    }
    return body;
  }

  async function accept(jwt) {
    token = jwt;
    try {
      const me = await api("/api/me");
      email = me.email;
      sessionStorage.setItem(KEY, jwt);
      fire("login", me);
    } catch (e) {
      token = null;
      sessionStorage.removeItem(KEY);
      fire("error", e);
    }
  }

  function logout(expired = false) {
    const was = !!token;
    token = null; email = null;
    sessionStorage.removeItem(KEY);
    window.google?.accounts?.id?.disableAutoSelect();
    if (was || !expired) fire("logout", { expired });
  }

  function start(buttonEl) {
    if (!C.apiBase || !C.googleClientId) {
      fire("error", new Error("管理登入尚未設定完成（config.js 還沒有 Google 用戶端 ID）。"));
      return;
    }
    const saved = sessionStorage.getItem(KEY);
    if (saved && fresh(saved)) accept(saved);
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client";
    s.async = true;
    s.onload = () => {
      google.accounts.id.initialize({ client_id: C.googleClientId, callback: (r) => accept(r.credential), auto_select: false, ux_mode: "popup" });
      google.accounts.id.renderButton(buttonEl, { theme: "filled_black", size: "large", text: "signin_with", locale: "zh-TW" });
    };
    s.onerror = () => fire("error", new Error("無法載入 Google 登入，請檢查網路或瀏覽器的阻擋設定。"));
    document.head.appendChild(s);
  }

  // 登入過期就登出，請使用者重新登入
  setInterval(() => { if (token && !fresh(token)) logout(true); }, 60e3);

  window.Auth = { start, api, on, logout, email: () => email };
})();
