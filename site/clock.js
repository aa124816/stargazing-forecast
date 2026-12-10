// 台灣時間的顯示格式：預設 30 小時制（凌晨 0–5 時記為前一天的 24–29 時，日期與「哪一晚」一致），
// 可切換回 24 小時制。選擇存在 localStorage，首頁與管理頁共用；切換時發出 clock:change 事件。
(function (global) {
  const KEY = "clockMode";
  const TZ = 8 * 3600e3, DAY = 24 * 3600e3, CUT = 6; // 30 小時制：6 時以前算前一天
  const WEEK = "日一二三四五六";
  const pad = (n) => String(n).padStart(2, "0");

  let mode = 30;
  try { if (localStorage.getItem(KEY) === "24") mode = 24; } catch { /* 無法使用 localStorage 時維持預設 */ }

  // 台灣時間的各欄位；m 為 1–12。mode 省略時用目前的設定
  function parts(ms, m = mode) {
    let d = new Date(ms + TZ), h = d.getUTCHours();
    if (m === 30 && h < CUT) { d = new Date(ms + TZ - DAY); h += 24; }
    return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), wd: d.getUTCDay(), h, mi: d.getUTCMinutes(), s: d.getUTCSeconds() };
  }

  // opts：year（含年份）、week（含星期，預設有）、sec（有秒數時顯示）、mode（固定用某種時制）
  function format(ms, opts = {}) {
    const t = parts(ms, opts.mode || mode);
    const date = `${opts.year ? `${t.y}/` : ""}${t.m}/${t.d}${opts.week === false ? " " : `（${WEEK[t.wd]}）`}`;
    return `${date}${pad(t.h)}:${pad(t.mi)}${opts.sec && t.s ? ":" + pad(t.s) : ""}`;
  }

  const hour = (ms) => pad(parts(ms).h);

  function set(m) {
    mode = m === 24 ? 24 : 30;
    try { localStorage.setItem(KEY, String(mode)); } catch { /* 只在這次瀏覽有效 */ }
    document.dispatchEvent(new CustomEvent("clock:change", { detail: mode }));
  }

  // 在 container 裡放一個切換按鈕
  function mountToggle(container) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "clock-toggle";
    const label = () => {
      b.textContent = mode === 30 ? "30 小時制" : "24 小時制";
      b.title = mode === 30 ? "凌晨 0–5 時記為前一天的 24–29 時。按一下改用 24 小時制" : "按一下改用 30 小時制（凌晨記為前一天的 24–29 時）";
      b.setAttribute("aria-pressed", String(mode === 30));
    };
    b.onclick = () => { set(mode === 30 ? 24 : 30); label(); };
    label();
    container.appendChild(b);
    return b;
  }

  global.Clock = { parts, format, hour, mountToggle, get mode() { return mode; }, set };
})(window);
