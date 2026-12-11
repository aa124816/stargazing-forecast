(() => {
  const H = 3600e3, TZ = 8 * H;
  const WEEK = "日一二三四五六";
  const COMPASS = ["北", "東北", "東", "東南", "南", "西南", "西", "西北"];
  const FORECAST_SPAN_H = 360; // WN3 6 小時一次的起報預報 15 天
  const PAST_AFTER_H = 3;      // 事件過後幾小時移到「已結束」

  const $ = (id) => document.getElementById(id);
  const pad = (n) => String(n).padStart(2, "0");
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const local = (ms) => { const d = new Date(ms + TZ); return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), wd: d.getUTCDay() }; };
  // 顯示用的時間依使用者選的時制（clock.js，預設 30 小時制）；判斷白天等邏輯仍用 local() 的真實時刻
  const fmtTime = (ms) => Clock.format(ms);
  const fmtInit = (ms) => { const t = Clock.parts(ms); return `${t.m}/${t.d} ${pad(t.h)}:00`; };
  const dirName = (az) => COMPASS[Math.round(az / 45) % 8];
  const PIN = `<svg class="pin" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a7 7 0 0 0-7 7c0 5.2 7 13 7 13s7-7.8 7-13a7 7 0 0 0-7-7Zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5Z"/></svg>`;

  const STOPS = [[0, [53, 58, 70]], [25, [75, 85, 104]], [50, [61, 111, 176]], [75, [43, 164, 196]], [100, [95, 224, 162]]];
  function color(score) {
    for (let i = 1; i < STOPS.length; i++) {
      const [s1, c1] = STOPS[i], [s0, c0] = STOPS[i - 1];
      if (score <= s1) return c0.map((v, k) => Math.round(v + (c1[k] - v) * ((score - s0) / (s1 - s0))));
    }
    return STOPS[STOPS.length - 1][1];
  }
  const verdict = (s) => (s >= 75 ? "很有希望" : s >= 50 ? "有機會" : s >= 25 ? "不太樂觀" : "幾乎看不到");

  function countdown(ms) {
    const dh = (ms - Date.now()) / H;
    if (dh < 0) return dh > -PAST_AFTER_H ? "進行中或剛結束" : "已結束";
    if (dh < 1) return `${Math.round(dh * 60)} 分鐘後`;
    if (dh < 48) return `${Math.round(dh)} 小時後`;
    return `${Math.floor(dh / 24)} 天 ${Math.round(dh % 24)} 小時後`;
  }

  function fmtSexa(v, unit) {
    const s = v < 0 ? "−" : unit === "h" ? "" : "+";
    let a = Math.abs(v), d = Math.floor(a), m = Math.floor((a - d) * 60), sec = Math.round(((a - d) * 60 - m) * 60);
    if (sec === 60) { sec = 0; m++; }
    if (m === 60) { m = 0; d++; }
    return unit === "h" ? `${s}${d}h${pad(m)}m${pad(sec)}s` : `${s}${d}°${pad(m)}′${pad(sec)}″`;
  }

  function targetLabel(t) {
    if (!t) return "未指定";
    if (t.type === "planet") return Astro.BODIES[t.body] || t.body;
    if (t.type === "horizons") return `${t.hz_name || t.id}（JPL Horizons）`;
    if (t.type === "radec") return `赤經 ${fmtSexa(Number(t.ra), "h")}、赤緯 ${fmtSexa(Number(t.dec), "d")}${t.epoch === "date" ? "（當日座標）" : "（J2000）"}`;
    return "固定方位仰角";
  }

  // ---------- 資料 ----------
  // 只讀 GitHub Actions 算好的衍生結果（data/events_forecast.json）。
  // WN3 未來時間的原始數值依其條款不可公開散布，所以網站上沒有原始雲量資料。
  let data = null, events = [];
  const MIN_EL = 5;
  const LAYER_NAME = { l: "低雲（0–2 km）", m: "中雲（2–6.5 km）", h: "高雲（6.5–12 km）" };

  async function getJson(url, optional = false) {
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) { if (optional) return null; throw new Error(`${url}：HTTP ${res.status}`); }
    return res.json();
  }

  const HIGH_WEIGHT_BRIGHT = 0.5; // 與 scripts/fetch_forecast.py 一致：行星、月亮的高雲權重
  const sigOf = (ev, site) =>
    `${ev.site}|${ev.time}|${Number(ev.az).toFixed(2)}|${Number(ev.el).toFixed(2)}|${site.lat}|${site.lon}|${site.elev ?? 0}` +
    (ev.target?.type === "planet" ? `|hw${HIGH_WEIGHT_BRIGHT}` : "");

  // 各次起報對這個事件的預報；事件改過（sig 不同）就當作還沒算
  function forecastsFor(ev, site) {
    const h = data.events?.[ev.id];
    if (!h) return { list: [], stale: false };
    if (h.sig !== sigOf(ev, site)) return { list: [], stale: true };
    return { list: [...h.runs].sort((a, b) => Date.parse(a.init_time) - Date.parse(b.init_time)), stale: false };
  }

  // ---------- 畫面 ----------
  function trendSvg(list) {
    const W = 260, Hh = 70, pl = 4, pr = 4, pt = 8, pb = 8;
    if (list.length < 2) return "";
    const x = (i) => pl + (i * (W - pl - pr)) / (list.length - 1);
    const y = (s) => pt + (1 - s / 100) * (Hh - pt - pb);
    const pts = list.map((r, i) => `${x(i).toFixed(1)},${y(r.score).toFixed(1)}`).join(" ");
    const dots = list.map((r, i) => {
      const [cr, cg, cb] = color(r.score);
      return `<circle cx="${x(i).toFixed(1)}" cy="${y(r.score).toFixed(1)}" r="3.5" fill="rgb(${cr},${cg},${cb})"><title>${fmtInit(Date.parse(r.init_time))} 起報（提前 ${Math.round(r.lead_h)} 小時）：${r.score}</title></circle>`;
    }).join("");
    return `<svg class="trend" viewBox="0 0 ${W} ${Hh}" role="img" aria-label="各次起報的晴空指數變化">
      <line x1="0" x2="${W}" y1="${y(50)}" y2="${y(50)}" class="mid"/>
      <polyline points="${pts}" fill="none" stroke="#9fb3d6" stroke-width="1.5"/>${dots}</svg>`;
  }

  // 當晚逐時（17–07 時）：目標每小時依當時位置重算視線
  // 事件當晚與前後各兩晚（offset −2…2）；舊格式只有 night（當晚）
  const OFFSETS = [-2, -1, 0, 1, 2];
  function nightsFor(ev, site) {
    const h = data.events?.[ev.id];
    if (!h || h.sig !== sigOf(ev, site)) return null;
    const list = h.nights || (h.night ? [{ ...h.night, offset: 0 }] : []);
    return list.length ? Object.fromEntries(list.map((n) => [n.offset ?? 0, n])) : null;
  }

  // 第 off 晚 17 時（台灣時間）的時刻；事件在中午前算前一晚
  function nightStart(evMs, off) {
    const DAY = 24 * H, tl = evMs + TZ;
    let day = Math.floor(tl / DAY);
    if ((tl - day * DAY) / H < 12) day -= 1;
    return (day + off) * DAY + 17 * H - TZ;
  }
  const OFF_NAME = { "-2": "事件前 2 晚", "-1": "事件前 1 晚", 0: "事件當晚", 1: "事件後 1 晚", 2: "事件後 2 晚" };

  // 第 off 晚的事件時刻：當晚用設定的時刻；其他晚依同樣的規則重算（天黑後、太陽低於 −12°，目標最高的時刻）
  function nightTime(ev, site, evMs, off) {
    if (off === 0) return evMs;
    const t = ev.target;
    if (!t || t.type === "altaz" || (t.type === "horizons" && t.ra == null)) return evMs + off * 24 * H;
    const mid = nightStart(evMs, off) + 7 * H; // 那晚的當地午夜
    const best = Astro.bestDarkTime(t, mid, site.lat, site.lon) || Astro.bestDarkTime(t, mid, site.lat, site.lon, 90);
    return best ? Math.round(best.ms / 60e3) * 60e3 : evMs + off * 24 * H;
  }

  function nightPanel(nights, evMs, off, markMs) {
    const n = nights[off];
    const date = Clock.format(nightStart(evMs, off), { mode: 24 }).replace(/\d\d:\d\d$/, "");
    const nav = `<div class="night-nav">
        <button type="button" class="nav prev" data-off="${off - 1}" ${off <= OFFSETS[0] ? "disabled" : ""} aria-label="前一晚">◀</button>
        <span class="night-title"><b>${date}晚上</b> · ${OFF_NAME[off]}</span>
        <button type="button" class="nav next" data-off="${off + 1}" ${off >= OFFSETS[OFFSETS.length - 1] ? "disabled" : ""} aria-label="後一晚">▶</button>
      </div>`;
    if (!n) return nav + `<p class="hint">這晚沒有逐時預報（超出預報範圍、已經過去，或目標整晚太低）。</p>`;
    return nav + nightHtml(n, markMs, off);
  }

  function mountNights(body, nights, ev, site, evMs) {
    const box = body.querySelector(".night");
    if (!box) return;
    const show = (off) => {
      box.innerHTML = nightPanel(nights, evMs, off, nightTime(ev, site, evMs, off));
      box.querySelectorAll("button.nav").forEach((b) => (b.onclick = () => show(Number(b.dataset.off))));
    };
    show(0);
  }

  function nightHtml(night, evMs, off = 0) {
    const hs = night.hours, n = hs.length;
    const W = 600, Hh = 162, pl = 26, pr = 6, pt = 30, pb = 34;
    const bw = (W - pl - pr) / n;
    const x = (i) => pl + i * bw;
    const y = (s) => pt + (1 - s / 100) * (Hh - pt - pb);
    const dark = (sa) => (sa <= -18 ? "n" : sa <= -6 ? "t" : "d");
    let best = null;
    hs.forEach((r) => { if (r.score != null && r.sun <= -12 && (!best || r.score > best.score)) best = r; });
    const cells = hs.map((r, i) => {
      const t = Date.parse(r.t), lh = Clock.hour(t);
      const bg = `<rect x="${x(i)}" y="${pt}" width="${bw}" height="${Hh - pt - pb}" class="sky-${dark(r.sun)}"/>`;
      const lab = i % 2 === 0 ? `<text x="${x(i) + bw / 2}" y="${Hh - pb + 14}" class="ax">${lh}</text>` : "";
      let bar, tip;
      if (r.score == null) {
        bar = `<text x="${x(i) + bw / 2}" y="${Hh - pb - 6}" class="na">${r.el < 5 ? "▾" : "–"}</text>`;
        tip = r.el < 5 ? `目標仰角 ${r.el}°（地平線下或太低）` : "沒有資料";
      } else {
        const [cr, cg, cb] = color(r.score);
        bar = `<rect x="${(x(i) + 2).toFixed(1)}" y="${y(r.score).toFixed(1)}" width="${(bw - 4).toFixed(1)}" height="${(Hh - pb - y(r.score)).toFixed(1)}" rx="2" fill="rgb(${cr},${cg},${cb})"/>` +
          `<text x="${x(i) + bw / 2}" y="${y(r.score) - 4}" class="v">${r.score}</text>`;
        tip = `晴空指數 ${r.score}（${verdict(r.score)}）· 目標仰角 ${r.el}°` + (r.block ? ` · 主要遮擋：${LAYER_NAME[r.block]}` : "") + (r.rain ? " · 有降水" : "");
      }
      const sunTxt = r.sun > -6 ? "天還亮" : r.sun > -18 ? "曙暮光" : "全黑";
      return `<g>${bg}${bar}${lab}<title>${lh}:00　${tip}（${sunTxt}）</title></g>`;
    }).join("");
    // 事件時間標線
    const markMs = evMs, hm = Clock.format(markMs).replace(/^.*）/, "");
    const t0 = Date.parse(hs[0].t), fi = (markMs - t0) / H;
    const cls = off === 0 ? "evline" : "evline same", lcls = off === 0 ? "evlab" : "evlab same";
    const lx = x(fi) + bw / 2, anchor = fi < 1 ? "start" : fi > n - 2 ? "end" : "middle";
    const what = off === 0 ? "事件時刻" : "這晚的對應時刻（天黑後目標最高）";
    const mark = fi >= 0 && fi <= n - 1 ? `<line x1="${lx}" x2="${lx}" y1="${pt - 4}" y2="${Hh - pb}" class="${cls}"><title>${what} ${Clock.format(markMs, { week: false })}</title></line>` +
      `<text y="${pt - 18}" class="${lcls}" style="text-anchor:${anchor}"><tspan x="${lx}">${off === 0 ? "事件" : "對應時刻"}</tspan><tspan x="${lx}" dy="11">${hm}</tspan></text>` : "";
    const grid = [0, 50, 100].map((s) => `<line x1="${pl}" x2="${W - pr}" y1="${y(s)}" y2="${y(s)}" class="g"/><text x="${pl - 4}" y="${y(s) + 4}" class="ay">${s}</text>`).join("");
    const at = hs.findIndex((r, i) => i + 1 < n && Date.parse(r.t) <= markMs && markMs < Date.parse(hs[i + 1].t));
    const sAt = at >= 0 && hs[at].score != null && hs[at + 1].score != null
      ? Math.round(hs[at].score + (hs[at + 1].score - hs[at].score) * (markMs - Date.parse(hs[at].t)) / H) : null;
    const markTxt = off === 0 ? "" : `這晚的對應時刻 <b>${hm}</b>（天黑後目標最高）${sAt != null ? `約 <b>${sAt}</b> 分` : ""} · `;
    const bestTxt = best ? `天黑後最佳時段：<b>${Clock.hour(Date.parse(best.t))}:00</b>（${best.score}）` : "天黑後目標都不在可觀測的仰角。";
    return `
      <p class="hint">逐時晴空指數（台灣時間，${fmtInit(Date.parse(night.init_time))} 起報）· ${markTxt}${bestTxt}</p>
      <svg viewBox="0 0 ${W} ${Hh}" role="img" aria-label="${OFF_NAME[off]}逐時晴空指數">${grid}${cells}${mark}</svg>
      <p class="legend"><span class="sw-line"></span>事件時刻 <span class="sw-line same"></span>其他晚的對應時刻 <span class="sw sky-d"></span>天還亮 <span class="sw sky-t"></span>曙暮光 <span class="sw sky-n"></span>全黑 · ▾ 目標太低 · 滑過長條看細節</p>
      <p class="legend">黃色虛線是這個事件設定的時刻，上方的大數字與「各次起報」都是這個時刻的預報；按 ◀ ▶ 可看事件前後各兩晚：灰色虛線是依同樣規則重算的那晚時刻（天黑、太陽低於 −12° 後目標最高；固定方位的事件取同一鐘點），方便比較改期的機會。背景深淺是天色：太陽高於 −6° 為天還亮，−6° 到 −18° 為曙暮光，低於 −18° 為全黑。</p>`;
  }

  function skyNotes(ev, site, ms) {
    const notes = [];
    const sun = Astro.sunPosition(ms, site.lat, site.lon);
    if (sun.alt > 0) notes.push(["warn", `事件時太陽在地平線上（高度 ${sun.alt.toFixed(0)}°）。`]);
    else if (sun.alt > -12) notes.push(["warn", `太陽高度 ${sun.alt.toFixed(0)}°，天還沒全黑。`]);
    const moon = Astro.targetPosition({ type: "planet", body: "moon" }, ms, site.lat, site.lon);
    const ill = Astro.moonIllumination(ms).fraction;
    if (ev.target?.body !== "moon" && ev.az != null) {
      if (moon.alt > 0) {
        const sep = Astro.separation(ev.el, ev.az, moon.alt, moon.az);
        const near = sep < 30 && ill > 0.25;
        notes.push([near ? "warn" : "", `月亮高度 ${moon.alt.toFixed(0)}°、距目標 ${sep.toFixed(0)}°、亮度 ${Math.round(ill * 100)}%${near ? "，散射光明顯" : ""}。`]);
      } else notes.push(["", `月亮在地平線下（亮度 ${Math.round(ill * 100)}%）。`]);
    }
    // 儲存的指向與重新計算比對，避免地點座標改過後指向過時
    // （horizons 事件由 resolve_horizons.py 在地點或時間改變時自動重查，不在這裡比對）
    if (ev.target && ev.target.type !== "altaz" && ev.target.type !== "horizons" && ev.az != null) {
      const p = Astro.targetPosition(ev.target, ms, site.lat, site.lon);
      if (p && Astro.separation(p.alt, p.az, ev.el, ev.az) > 0.5)
        notes.push(["warn", `儲存的指向與依目前地點重新計算的位置差了 ${Astro.separation(p.alt, p.az, ev.el, ev.az).toFixed(1)}°，請到管理頁重新儲存這個事件。`]);
    }
    return notes;
  }

  function cardShell(ev, site, ms) {
    const el = document.createElement("article");
    el.className = "ev";
    el.innerHTML = `
      <header class="ev-head">
        <div>
          <h2>${esc(ev.name)}</h2>
          <p class="place">${PIN}${site ? `<b>${esc(site.name)}</b>${site.region ? `<span>${esc(site.region)}</span>` : ""}<span>海拔 ${site.elev ?? 0} m</span>` : `<b>地點 ${esc(ev.site)}（找不到）</b>`}</p>
          <p class="meta"><span class="when">${fmtTime(ms)}</span><span class="cd">${countdown(ms)}</span></p>
        </div>
        <p class="target">${esc(targetLabel(ev.target))}<br><b>${ev.az == null ? "位置待查詢" : `方位 ${Number(ev.az).toFixed(0)}°（${dirName(Number(ev.az))}）· 仰角 ${Number(ev.el).toFixed(0)}°`}</b></p>
      </header>
      <div class="ev-body"><p class="hint">計算中…</p></div>`;
    return el;
  }

  async function fillCard(card, ev, site, ms) {
    const body = card.querySelector(".ev-body");
    const notes = site ? skyNotes(ev, site, ms) : [];
    if (ev.note) notes.push(["", esc(ev.note)]);
    const notesList = () => (notes.length ? `<ul class="notes">${notes.map(([c, t]) => `<li class="${c}">${t}</li>`).join("")}</ul>` : "");
    let notesHtml = notesList();

    if (!site) { body.innerHTML = `<p class="status warn">事件指定的地點不在地點清單裡。</p>`; return; }
    if (ev.az == null) {
      body.innerHTML = ev.target?.error
        ? `<p class="status warn">JPL Horizons 查不到這個天體：${esc(ev.target.error)}<br>請到管理頁改用更明確的編號（例如小行星編號 433，或彗星的 C/2023 A3）。</p>${notesHtml}`
        : `<p class="status">正在等 GitHub Actions 向 JPL Horizons 查詢位置，通常 1–2 分鐘內完成。</p>${notesHtml}`;
      return;
    }
    if (ev.el <= 0) { body.innerHTML = `<p class="status warn">事件時目標在地平線下（仰角 ${Number(ev.el).toFixed(1)}°）。</p>${notesHtml}`; return; }
    if (ev.el < MIN_EL) { body.innerHTML = `<p class="status warn">目標仰角只有 ${Number(ev.el).toFixed(1)}°，視線太貼地平線，不計算雲量。</p>${notesHtml}`; return; }

    const { list, stale } = forecastsFor(ev, site);
    if (!list.length) {
      const runs = data.runs || [];
      const latest = runs.length ? runs.reduce((a, r) => (Date.parse(r.init_time) > Date.parse(a.init_time) ? r : a)) : null;
      const lh = local(ms).h;
      let why;
      if (stale || !data.events?.[ev.id]) why = "事件剛新增或修改，GitHub Actions 計算中（約 1–2 分鐘）。若一直沒出現，可能要等管理者抓取一次新預報。";
      else if (!latest) why = "還沒有預報資料，要等管理者抓取一次預報。";
      else if (ms > Date.parse(latest.init_time) + latest.max_hour * H)
        why = `還沒進入預報範圍。WN3 只預報 15 天，約 ${fmtTime(ms - FORECAST_SPAN_H * H).replace(/\s?\d\d:\d\d$/, "")} 之後的起報才會涵蓋這個時間。`;
      else if (lh >= 8 && lh < 17) why = "事件時間在白天（只計算台灣時間 17–07 時）。";
      else why = "目前的預報資料沒有涵蓋這個時間（可能需要抓取較新的預報）。";
      const nts = nightsFor(ev, site);
      body.innerHTML = `<p class="status">${why}</p>${nts ? `<div class="night"></div>` : ""}${notesHtml}`;
      if (nts) mountNights(body, nts, ev, site, ms);
      return;
    }

    const last = list[list.length - 1], prev = list[list.length - 2];
    const [r, g, b] = color(last.score);
    card.style.setProperty("--sc", `rgb(${r},${g},${b})`);
    card.classList.add("scored");
    const delta = prev ? last.score - prev.score : null;
    const deltaHtml = delta === null ? "" : `<span class="delta ${delta > 0 ? "up" : delta < 0 ? "down" : ""}">比前一筆 ${delta > 0 ? "+" : ""}${delta}</span>`;
    if (last.rain) notes.unshift(["warn", "測站預報有降水，晴空指數已減半。"]);
    notesHtml = notesList();

    body.innerHTML = `
      <div class="score-box">
        <p class="hint label">視線晴空指數</p>
        <div class="big">${last.score}</div>
        <p class="verdict">${verdict(last.score)}</p>
        ${deltaHtml}
        <p class="hint small">${fmtInit(Date.parse(last.init_time))} 起報，提前 ${Math.round(last.lead_h)} 小時</p>
      </div>
      <div class="facts">
        <dl>
          <dt>天頂晴空</dt><dd>${last.zenith ?? "–"}</dd>
          <dt>主要遮擋</dt><dd>${last.block ? LAYER_NAME[last.block] : "沒有明顯遮擋的雲層"}</dd>
        </dl>
      </div>
      <div class="history">
        <p class="hint">各次起報的預報（${list.length} 筆）</p>
        ${trendSvg(list)}
        <p class="runs">${list.slice(-6).map((x) => `<span title="提前 ${Math.round(x.lead_h)} 小時">${fmtInit(Date.parse(x.init_time))}：<b>${x.score}</b></span>`).join("")}</p>
      </div>
      ${nightsFor(ev, site) ? `<div class="night"></div>` : ""}
      ${notesHtml}`;
    const nts = nightsFor(ev, site);
    if (nts) mountNights(body, nts, ev, site, ms);
  }

  async function init() {
    try {
      [data, events] = await Promise.all([getJson("data/events_forecast.json"), getJson("events.json")]);
    } catch (e) {
      $("upcoming").innerHTML = `<p class="status warn">讀不到資料：${esc(e.message)}</p>`;
      return;
    }
    await render();
  }

  async function render() {
    $("demoBanner").hidden = !data.demo;
    const runs = data.runs || [];
    const latest = runs.length ? Math.max(...runs.map((r) => Date.parse(r.init_time))) : null;
    $("meta").textContent = latest ? `WeatherNext 3 · 最新起報 ${fmtTime(latest)}` : "還沒有預報資料";

    const now = Date.now();
    const items = events.map((ev) => ({ ev, ms: Date.parse(ev.time), site: (data.sites || []).find((s) => s.id === ev.site) }))
      .filter((x) => Number.isFinite(x.ms));
    const upcoming = items.filter((x) => x.ms >= now - PAST_AFTER_H * H).sort((a, b) => a.ms - b.ms);
    const past = items.filter((x) => x.ms < now - PAST_AFTER_H * H).sort((a, b) => b.ms - a.ms);

    $("upcoming").innerHTML = upcoming.length ? "" : `<p class="status">目前沒有即將到來的事件。到 <a href="admin.html">事件與地點管理</a> 新增。</p>`;
    $("pastBox").hidden = !past.length;
    $("pastCount").textContent = past.length ? `（${past.length}）` : "";
    $("past").innerHTML = "";
    const jobs = [];
    for (const [list, box] of [[upcoming, $("upcoming")], [past, $("past")]]) {
      for (const { ev, ms, site } of list) {
        const card = cardShell(ev, site, ms);
        box.appendChild(card);
        jobs.push(fillCard(card, ev, site, ms).catch((e) => {
          card.querySelector(".ev-body").innerHTML = `<p class="status warn">計算失敗：${esc(e.message)}</p>`;
        }));
      }
    }
    await Promise.all(jobs);
  }

  Clock.mountToggle($("clockBox"));
  document.addEventListener("clock:change", () => { if (data) render(); });
  init();
})();
