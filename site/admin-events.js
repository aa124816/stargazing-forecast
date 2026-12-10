// 事件清單編輯：讀寫 repo 的 site/events.json。GitHub 連線與地點清單來自 admin.js（window.Admin）。
(() => {
  const H = 3600e3, TZ = 8 * H;
  const MAX_EVENTS = 100;
  const COMPASS = ["北", "東北", "東", "東南", "南", "西南", "西", "西北"];

  const $ = (id) => document.getElementById(id);
  const A = () => window.Admin;
  const pad = (n) => String(n).padStart(2, "0");
  const dirName = (az) => COMPASS[Math.round(az / 45) % 8];
  // 畫面上的時間依使用者選的時制（clock.js，預設 30 小時制）；寫進備註的時間固定用 24 小時制，避免看的人誤會
  const fmtLocal = (ms) => Clock.format(ms, { year: true, sec: true });
  const fmtNote = (ms) => Clock.format(ms, { year: true, mode: 24 });

  let events = [], savedJson = "", sha = null, editingId = null;
  let hzFound = null; // 最近一次查詢成功的結果 {id, site, time, target, az, el}

  const siteList = () => A().savedSites();
  const siteOf = (id) => siteList().find((s) => s.id === id);

  // ---------- 讀寫 ----------
  async function load() {
    const f = await A().api("/api/files/events");
    sha = f.sha; // null：還沒有這個檔案，儲存時建立
    events = JSON.parse(f.text);
    savedJson = JSON.stringify(events);
    $("evEditor").hidden = false;
    fillSites();
    render();
  }

  // 依目前地點座標重新計算指向（地點改過座標時，避免事件指向過時）
  function refreshPointing() {
    let changed = 0;
    events.forEach((ev) => {
      const s = siteOf(ev.site);
      // horizons 的座標由 scripts/resolve_horizons.py 依地點重新查詢
      if (!s || !ev.target || ev.target.type === "altaz" || ev.target.type === "horizons") return;
      const p = Astro.targetPosition(ev.target, Date.parse(ev.time), s.lat, s.lon);
      if (!p) return;
      const az = Math.round(p.az * 100) / 100, el = Math.round(p.alt * 100) / 100;
      if (az !== ev.az || el !== ev.el) { ev.az = az; ev.el = el; changed++; }
    });
    return changed;
  }

  async function save() {
    // 表單填了東西卻還沒按「加入清單／更新」，儲存時會漏掉，先問一下
    const pendingName = $("eName").value.trim();
    if (pendingName || editingId) {
      const what = editingId ? `「${pendingName || "編輯中的事件"}」的修改` : `「${pendingName}」`;
      if (confirm(`表單裡${what}還沒加入清單。要先加入再儲存嗎？\n（按「取消」會只儲存清單裡現有的事件）`)) {
        submit(new Event("submit"));
        if (editingId || $("eName").value.trim()) return; // 加入失敗（例如還沒查詢 Horizons），訊息已顯示在表單下方
      }
    }
    $("evSaveBtn").disabled = true;
    A().msg($("evSaveMsg"), "儲存中…");
    const fixed = refreshPointing();
    const before = JSON.parse(savedJson);
    const added = events.filter((e) => !before.some((b) => b.id === e.id)).map((e) => e.name);
    const removed = before.filter((b) => !events.some((e) => e.id === b.id)).map((e) => e.name);
    const parts = [added.length && `新增 ${added.join("、")}`, removed.length && `刪除 ${removed.join("、")}`].filter(Boolean);
    events.sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
    try {
      const res = await A().api("/api/files/events", {
        method: "PUT",
        body: JSON.stringify({ data: events, message: `天文事件：${parts.join("；") || "更新"}`, sha }),
      });
      sha = res.sha;
      savedJson = JSON.stringify(events);
      render();
      const pending = events.filter((e) => e.target?.type === "horizons" && e.az == null).length;
      A().msg($("evSaveMsg"), `已儲存${fixed ? `（並依地點座標更新了 ${fixed} 個事件的指向）` : ""}。GitHub Actions 約 1–2 分鐘後會算好晴空指數並更新網站。` +
        (pending ? `其中 ${pending} 個小行星／彗星事件會先向 JPL Horizons 查座標。` : ""), "ok");
    } catch (e) {
      $("evSaveBtn").disabled = false;
      A().msg($("evSaveMsg"), e.status === 409 ? "儲存失敗：事件清單在你編輯期間被改過了。請重新整理頁面再修改。" : `儲存失敗：${e.message}`, "err");
    }
  }

  // ---------- 表單 ----------
  function fillSites() {
    const opts = siteList().map((s) => `<option value="${A().esc(s.id)}">${A().esc(s.name)}（${s.elev ?? 0} m）</option>`).join("");
    for (const id of ["eSite", "oSite", "mSite"]) {
      const cur = $(id).value;
      $(id).innerHTML = opts;
      if (siteList().some((s) => s.id === cur)) $(id).value = cur;
    }
  }

  const ttype = () => document.querySelector('input[name="ttype"]:checked').value;

  // ---------- 事件時刻 ----------
  // 觀測夜以「當晚的日期」表示；nightMid 是那一晚的當地午夜。和 scripts/sky.py 的 night_hours 一致：
  // 中午以前的時刻算前一晚。
  const DAY = 24 * H;
  const nightMidOfDate = (y, mo, d) => Date.UTC(y, mo - 1, d + 1) - TZ;
  const nightMidOfMs = (ms) => (Math.floor((ms + TZ - 12 * H) / DAY) + 1) * DAY - TZ;

  // 自動時刻：當晚天黑後（太陽低於 −12°）目標最高的時刻；整晚都不夠暗就取 17–07 時內最高的時刻
  function autoTime(target, nightMid, site) {
    if (target.type === "altaz") return nightMid;
    const best = Astro.bestDarkTime(target, nightMid, site.lat, site.lon) || Astro.bestDarkTime(target, nightMid, site.lat, site.lon, 90);
    return best ? Math.round(best.ms / 60e3) * 60e3 : nightMid;
  }

  // 小行星／彗星：自動時刻要先向 Horizons 查到座標才算得出來，查到前先用當晚午夜
  function horizonsTime(target, site, nightMid) {
    if (hzFound && hzFound.id === target.id && hzFound.site === site.id && hzFound.night === nightMid) return Date.parse(hzFound.time);
    const old = editingId && events.find((x) => x.id === editingId);
    // 編輯時沒改目標、地點、日期，且存的就是自動時刻，就沿用已查到的結果
    if (old && old.target?.type === "horizons" && old.target.id === target.id && old.site === site.id && old.target.ra !== undefined) {
      const t = Date.parse(old.time);
      const auto = autoTime({ type: "radec", ra: old.target.ra, dec: old.target.dec, epoch: "J2000" }, nightMid, site);
      if (nightMidOfMs(t) === nightMid && Math.abs(auto - t) <= 5 * 60e3) return t;
    }
    return nightMid;
  }

  function readForm() {
    const name = $("eName").value.trim();
    const site = siteOf($("eSite").value);
    const [y, mo, d] = $("eDate").value.split("-").map(Number);
    const nightMid = y ? nightMidOfDate(y, mo, d) : NaN;
    let ms = NaN;
    let target = null, err = null;
    const type = ttype();
    if (type === "planet") target = { type, body: $("eBody").value };
    else if (type === "horizons") {
      const id = $("eHz").value.trim();
      if (!id) err = "請輸入小行星或彗星的編號或名稱。";
      else if (!/^[\w\s()\/'.,+-]{1,40}$/.test(id)) err = "編號或名稱含有不支援的字元。";
      else target = { type, id };
    } else if (type === "radec") {
      const ra = Astro.parseRA($("eRa").value), dec = Astro.parseDec($("eDec").value);
      if (!Number.isFinite(ra)) err = "赤經格式不對（0–24 時，例：5:35:17.3 或 5.588）。";
      else if (!Number.isFinite(dec)) err = "赤緯格式不對（−90–90 度，例：-5:23:28 或 -5.391）。";
      else target = { type, ra: Math.round(ra * 1e6) / 1e6, dec: Math.round(dec * 1e6) / 1e6, epoch: $("eEpoch").value };
    } else {
      const az = Number($("eAz").value), el = Number($("eEl").value);
      if ($("eAz").value === "" || !(az >= 0 && az <= 360)) err = "方位角要在 0–360°。";
      else if ($("eEl").value === "" || !(el >= 0 && el <= 90)) err = "仰角要在 0–90°。";
      else target = { type, az: az % 360, el };
    }
    if (!site) err = err || "請選擇地點。";
    if (!err && Number.isFinite(nightMid))
      ms = type === "horizons" ? horizonsTime(target, site, nightMid) : autoTime(target, nightMid, site);
    if (!Number.isFinite(nightMid)) err = err || "請選擇觀測夜的日期。";
    const pos = !err && target && type !== "horizons" ? Astro.targetPosition(target, ms, site.lat, site.lon) : null;
    return { name, site, ms, nightMid, target, pos, err };
  }

  // 編輯 horizons 事件時，目標、地點、時間都沒改就沿用已查到的座標
  const isoOf = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  function keptHorizons(f) {
    if (f.target?.type === "horizons" && hzFound && hzFound.id === f.target.id && hzFound.site === f.site?.id && Number.isFinite(f.ms) && hzFound.time === isoOf(f.ms))
      return hzFound;
    const old = editingId && events.find((x) => x.id === editingId);
    if (!old || old.target?.type !== "horizons" || f.target?.type !== "horizons") return null;
    if (old.target.id !== f.target.id || old.site !== f.site?.id || Date.parse(old.time) !== f.ms) return null;
    return old;
  }

  function timeLine(f) {
    const how = f.target?.type === "altaz" ? "當晚午夜" : "當晚天黑後目標最高";
    return `事件時刻：<b>${Clock.format(f.ms, { year: true, sec: true })}</b>（${how}）`;
  }

  function preview() {
    const f = readForm();
    const box = $("ePreview");
    if (!f.err && f.target?.type === "horizons") {
      const old = keptHorizons(f);
      if (old && old.az != null) {
        const warn = old.el <= 0 ? `<p class="warn">這個時刻目標在地平線下。</p>` : old.el < 15 ? `<p class="warn">仰角很低，大氣消光強，雲量判斷也較不準。</p>` : "";
        box.innerHTML = `<p class="ok-line">✓ JPL Horizons 找到：<b>${A().esc(old.target.hz_name || old.target.id)}</b><br>${timeLine(f)}<br><b>方位 ${Number(old.az).toFixed(1)}°（${dirName(old.az)}）· 仰角 ${Number(old.el).toFixed(1)}°</b><br>赤經 ${Number(old.target.ra).toFixed(3)} h、赤緯 ${Number(old.target.dec).toFixed(2)}°（J2000）</p>${warn}`;
      } else if (!box.querySelector(".hz-cands")) {
        box.innerHTML = `<p>按「查詢 JPL Horizons」確認找得到「${A().esc(f.target.id)}」。</p>`;
      }
      return f;
    }
    if (f.err || !f.pos) { box.innerHTML = f.err && ($("eDate").value || $("eRa").value || $("eAz").value) ? `<p class="warn">${A().esc(f.err)}</p>` : ""; return f; }
    const lines = [timeLine(f), `<b>方位 ${f.pos.az.toFixed(1)}°（${dirName(f.pos.az)}）· 仰角 ${f.pos.alt.toFixed(1)}°</b>`];
    if (f.pos.ra !== undefined) lines.push(`當日赤經 ${f.pos.ra.toFixed(3)} h、赤緯 ${f.pos.dec.toFixed(2)}°`);
    const warn = [];
    if (f.pos.alt <= 0) warn.push("目標在地平線下。");
    else if (f.pos.alt < 15) warn.push("仰角很低，大氣消光強，雲量判斷也較不準。");
    const sun = Astro.sunPosition(f.ms, f.site.lat, f.site.lon);
    if (sun.alt > -12) warn.push(`太陽高度 ${sun.alt.toFixed(0)}°，${sun.alt > 0 ? "是白天" : "天還沒全黑"}。`);
    if (f.ms < Date.now()) warn.push("這個時間已經過去了。");
    box.innerHTML = `<p>${lines.join("<br>")}</p>${warn.map((w) => `<p class="warn">${w}</p>`).join("")}`;
    return f;
  }

  async function lookupHorizons(idOverride) {
    if (idOverride) $("eHz").value = idOverride;
    const f = readForm();
    const box = $("ePreview");
    if (f.err) { box.innerHTML = `<p class="warn">${A().esc(f.err)}</p>`; return; }
    const req = { id: f.target.id, site: f.site.id, time: isoOf(f.ms) };
    $("eHzBtn").disabled = true;
    box.innerHTML = `<p>正在向 JPL Horizons 查詢「${A().esc(req.id)}」…（通常幾秒鐘）</p>`;
    try {
      let r = await A().api("/api/horizons", { method: "POST", body: JSON.stringify(req) });
      if (r.ok) {
        // 用查到的座標算當晚最高的時刻，再查一次那個時刻的位置
        const best = autoTime({ type: "radec", ra: r.ra, dec: r.dec, epoch: "J2000" }, f.nightMid, f.site);
        if (isoOf(best) !== req.time) {
          req.time = isoOf(best);
          r = await A().api("/api/horizons", { method: "POST", body: JSON.stringify(req) });
        }
      }
      if (r.ok) {
        hzFound = { ...req, night: f.nightMid, az: r.az, el: r.el,
          target: { type: "horizons", id: req.id, resolved_for: r.resolved_for, hz_name: r.name, ra: r.ra, dec: r.dec, epoch: "J2000" } };
        preview();
      } else {
        hzFound = null;
        const cands = (r.candidates || []).map((c) =>
          `<li><button type="button" class="link" data-hz="${A().esc(c.id)}">${A().esc(c.id)}</button> ${A().esc(c.label)}</li>`).join("");
        box.innerHTML = `<p class="warn">${A().esc(r.error)}</p>` + (cands ? `<ul class="hz-cands">${cands}</ul>` : "");
        box.querySelectorAll("[data-hz]").forEach((b) => (b.onclick = () => lookupHorizons(b.dataset.hz)));
      }
    } catch (e) {
      box.innerHTML = `<p class="warn">查詢失敗：${A().esc(e.message)}</p>`;
    } finally {
      $("eHzBtn").disabled = false;
    }
  }

  function submit(e) {
    e.preventDefault();
    const f = preview();
    if (!f.name) return A().msg($("evFormMsg"), "請輸入名稱。", "err");
    const isHz = f.target?.type === "horizons";
    if (f.err || (!f.pos && !isHz)) return A().msg($("evFormMsg"), f.err || "無法計算目標位置。", "err");
    if (!editingId && events.length >= MAX_EVENTS) return A().msg($("evFormMsg"), `最多 ${MAX_EVENTS} 個事件，請先刪除舊的。`, "err");
    const kept = isHz ? keptHorizons(f) : null;
    if (isHz && (!kept || kept.az == null)) return A().msg($("evFormMsg"), "請先按「查詢 JPL Horizons」，確認找得到這個天體（地點或日期改過也要重新查詢）。", "err");
    const ev = {
      id: editingId || `e-${Date.now().toString(36)}`,
      name: f.name, site: f.site.id,
      time: isoOf(f.ms),
      target: kept ? kept.target : f.target,
      az: kept ? kept.az : Math.round(f.pos.az * 100) / 100,
      el: kept ? kept.el : Math.round(f.pos.alt * 100) / 100,
    };
    const note = $("eNote").value.trim();
    if (note) ev.note = note;
    if (editingId) events = events.map((x) => (x.id === editingId ? ev : x));
    else events.push(ev);
    A().msg($("evFormMsg"), `已${editingId ? "更新" : "加入"}「${f.name}」，記得按「儲存」。`, "ok");
    resetForm(false);
    render();
  }

  function resetForm(clearMsg = true) {
    editingId = null;
    $("evForm").reset();
    $("evFormTitle").textContent = "新增事件";
    $("eSubmit").textContent = "加入清單";
    $("eCancel").hidden = true;
    $("ePreview").innerHTML = "";
    if (clearMsg) A().msg($("evFormMsg"), "");
    showPane();
  }

  function edit(id) {
    const ev = events.find((x) => x.id === id);
    if (!ev) return;
    editingId = id;
    const evMs = Date.parse(ev.time);
    const nightMid = nightMidOfMs(evMs), nd = new Date(nightMid + TZ - DAY);
    $("eName").value = ev.name;
    $("eSite").value = ev.site;
    $("eDate").value = `${nd.getUTCFullYear()}-${pad(nd.getUTCMonth() + 1)}-${pad(nd.getUTCDate())}`;
    const t = ev.target || { type: "altaz", az: ev.az, el: ev.el };
    document.querySelector(`input[name="ttype"][value="${t.type}"]`).checked = true;
    if (t.type === "planet") $("eBody").value = t.body;
    if (t.type === "horizons") $("eHz").value = t.id;
    if (t.type === "radec") { $("eRa").value = t.ra; $("eDec").value = t.dec; $("eEpoch").value = t.epoch || "J2000"; }
    if (t.type === "altaz") { $("eAz").value = t.az; $("eEl").value = t.el; }
    $("eNote").value = ev.note || "";
    $("evFormTitle").textContent = `編輯：${ev.name}`;
    $("eSubmit").textContent = "更新";
    $("eCancel").hidden = false;
    showPane();
    preview();
    $("evForm").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function remove(id) {
    const ev = events.find((x) => x.id === id);
    if (!ev || !confirm(`確定要刪除「${ev.name}」？（按儲存後才會生效）`)) return;
    events = events.filter((x) => x.id !== id);
    if (editingId === id) resetForm();
    render();
  }

  function showPane() {
    const t = ttype();
    document.querySelectorAll(".tpane").forEach((p) => (p.hidden = p.dataset.type !== t));
  }

  function targetText(t) {
    if (!t) return "";
    if (t.type === "planet") return Astro.BODIES[t.body] || t.body;
    if (t.type === "horizons") return `Horizons：${t.hz_name || t.id}`;
    if (t.type === "radec") return `RA ${Number(t.ra).toFixed(3)}h Dec ${Number(t.dec).toFixed(2)}°`;
    return "固定指向";
  }

  function pointingText(ev) {
    if (ev.az == null) return ev.target?.error ? `<span class="err">查詢失敗</span>` : "等待查詢";
    return `${Number(ev.az).toFixed(0)}°／${Number(ev.el).toFixed(0)}°`;
  }

  // ---------- 自動產生行星衝 ----------
  let oppCandidates = [];

  function listOppositions() {
    const site = siteOf($("oSite").value);
    const bodies = [...document.querySelectorAll("#oPlanets input:checked")].map((x) => x.value);
    if (!site) return A().msg($("oMsg"), "請選擇地點。", "err");
    if (!bodies.length) return A().msg($("oMsg"), "請至少勾一顆行星。", "err");
    const start = Date.now(), end = start + Number($("oYears").value) * 365.25 * 86400e3;
    oppCandidates = [];
    for (const body of bodies) {
      for (const o of Astro.oppositions(body, start, end)) {
        o.ms = Math.round(o.ms / 60e3) * 60e3;
        const target = { type: "planet", body };
        const best = Astro.bestTime(target, o.ms, site.lat, site.lon);
        if (!best) continue;
        const d = new Date(o.ms + TZ);
        const id = `opp-${body}-${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${site.id}`;
        const sun = Astro.sunPosition(best.ms, site.lat, site.lon);
        oppCandidates.push({
          ev: {
            id, name: `${Astro.BODIES[body]}衝`, site: site.id,
            time: new Date(best.ms).toISOString().replace(/\.\d{3}Z$/, "Z"),
            target, az: Math.round(best.az * 100) / 100, el: Math.round(best.alt * 100) / 100,
            note: `衝：${fmtNote(o.ms)}（誤差約 ±2 小時），距地球 ${o.dist.toFixed(2)} AU；事件時刻取當晚${Astro.BODIES[body]}最高的時刻。`,
          },
          oppMs: o.ms, dist: o.dist, dark: sun.alt < -12,
          exists: events.some((e) => e.id === id),
        });
      }
    }
    oppCandidates.sort((a, b) => a.oppMs - b.oppMs);
    $("oRows").innerHTML = oppCandidates.map((c, i) => `<tr class="${c.exists ? "past" : ""}">
        <td><input type="checkbox" data-i="${i}" ${c.exists ? "disabled" : "checked"}></td>
        <td>${Astro.BODIES[c.ev.target.body]}</td><td>${fmtLocal(c.oppMs)}</td><td>${fmtLocal(Date.parse(c.ev.time))}</td>
        <td>${c.ev.el.toFixed(0)}°${c.ev.el < 30 ? "（偏低）" : ""}</td><td>${c.dist.toFixed(2)} AU</td>
        <td>${c.exists ? "已在清單" : c.dark ? "" : "天未全黑"}</td></tr>`).join("") || `<tr><td colspan="7" class="hint">這段期間沒有衝。</td></tr>`;
    $("oTable").hidden = false;
    $("oAdd").hidden = !oppCandidates.some((c) => !c.exists);
    $("oAll").checked = true;
    A().msg($("oMsg"), `找到 ${oppCandidates.length} 次衝${oppCandidates.some((c) => c.exists) ? "（灰色為已在清單中）" : ""}。`);
  }

  function addOppositions() {
    const picked = [...document.querySelectorAll("#oRows input:checked:not(:disabled)")].map((x) => oppCandidates[Number(x.dataset.i)]);
    if (!picked.length) return A().msg($("oMsg"), "沒有勾選任何事件。", "err");
    if (events.length + picked.length > MAX_EVENTS) return A().msg($("oMsg"), `超過 ${MAX_EVENTS} 個事件上限，請少勾幾個或先刪除舊事件。`, "err");
    picked.forEach((c) => { if (!events.some((e) => e.id === c.ev.id)) events.push(c.ev); });
    listOppositions();
    A().msg($("oMsg"), `已加入 ${picked.length} 個行星衝事件，記得按「儲存」。`, "ok");
    render();
  }

  // ---------- 自動產生流星雨 ----------
  let metCandidates = [];

  function listShowers() {
    const site = siteOf($("mSite").value);
    const codes = [...document.querySelectorAll("#mShowers input:checked")].map((x) => x.value);
    if (!site) return A().msg($("mMsg"), "請選擇地點。", "err");
    if (!codes.length) return A().msg($("mMsg"), "請至少勾一個流星雨。", "err");
    const start = Date.now(), end = start + Number($("mYears").value) * 365.25 * DAY;
    metCandidates = [];
    for (const sh of Astro.SHOWERS.filter((s) => codes.includes(s.code))) {
      for (let peak of Astro.solarLongitudeTimes(sh.lam, start, end)) {
        peak = Math.round(peak / 60e3) * 60e3;
        // 極大時刻最接近的當地午夜，代表「那一晚」
        const nightMid = Math.round((peak + TZ) / DAY) * DAY - TZ;
        const target = { type: "radec", ra: sh.ra, dec: sh.dec, epoch: "J2000" };
        const best = Astro.bestDarkTime(target, nightMid, site.lat, site.lon);
        if (!best) continue;
        const ms = Math.round(best.ms / 60e3) * 60e3;
        const pos = Astro.targetPosition(target, ms, site.lat, site.lon);
        const ill = Astro.moonIllumination(ms).fraction;
        const moonAlt = Astro.moonAltitude(ms, site.lat, site.lon);
        const night = new Date(nightMid + TZ - DAY); // 「X 日晚上」的 X
        const ymd = `${night.getUTCFullYear()}${pad(night.getUTCMonth() + 1)}${pad(night.getUTCDate())}`;
        const id = `met-${sh.code.toLowerCase()}-${ymd}-${site.id}`;
        const moonText = moonAlt > 0 ? `月亮在天上，亮度 ${Math.round(ill * 100)}%` : `月亮在地平線下`;
        metCandidates.push({
          ev: {
            id, name: sh.name, site: site.id,
            time: isoOf(ms),
            target, az: Math.round(pos.az * 100) / 100, el: Math.round(pos.alt * 100) / 100,
            note: `極大：${fmtNote(peak)}（可能差數小時），ZHR 約 ${sh.zhr}、流星速度 ${sh.v} km/s；事件時刻取當晚天黑後輻射點最高的時刻（${moonText}）。指數代表望向輻射點方向的天空。`,
          },
          sh, peakMs: peak, moonUp: moonAlt > 0, ill,
          exists: events.some((e) => e.id === id),
        });
      }
    }
    metCandidates.sort((a, b) => a.peakMs - b.peakMs);
    $("mRows").innerHTML = metCandidates.map((c, i) => {
      const low = c.ev.el < 20;
      const moon = c.moonUp ? `${Math.round(c.ill * 100)}%${c.ill > 0.5 ? "（干擾）" : ""}` : "不在天上";
      return `<tr class="${c.exists ? "past" : ""}">
        <td><input type="checkbox" data-i="${i}" ${c.exists ? "disabled" : low ? "" : "checked"}></td>
        <td>${A().esc(c.sh.name)}</td><td>${fmtLocal(c.peakMs)}</td><td>${fmtLocal(Date.parse(c.ev.time))}</td>
        <td>${c.ev.el.toFixed(0)}°${low ? "（偏低）" : ""}</td><td>${c.sh.zhr}</td><td>${moon}</td>
        <td>${c.exists ? "已在清單" : ""}</td></tr>`;
    }).join("") || `<tr><td colspan="8" class="hint">這段期間沒有勾選的流星雨。</td></tr>`;
    $("mTable").hidden = false;
    $("mAdd").hidden = !metCandidates.some((c) => !c.exists);
    $("mAll").checked = true;
    A().msg($("mMsg"), `找到 ${metCandidates.length} 個流星雨極大期${metCandidates.some((c) => c.exists) ? "（灰色為已在清單中）" : ""}。輻射點偏低的預設不勾。`);
  }

  function addShowers() {
    const picked = [...document.querySelectorAll("#mRows input:checked:not(:disabled)")].map((x) => metCandidates[Number(x.dataset.i)]);
    if (!picked.length) return A().msg($("mMsg"), "沒有勾選任何事件。", "err");
    if (events.length + picked.length > MAX_EVENTS) return A().msg($("mMsg"), `超過 ${MAX_EVENTS} 個事件上限，請少勾幾個或先刪除舊事件。`, "err");
    picked.forEach((c) => { if (!events.some((e) => e.id === c.ev.id)) events.push(c.ev); });
    listShowers();
    A().msg($("mMsg"), `已加入 ${picked.length} 個流星雨事件，記得按「儲存」。`, "ok");
    render();
  }

  function render() {
    const before = savedJson ? JSON.parse(savedJson) : [];
    const now = Date.now();
    $("evRows").innerHTML = [...events].sort((a, b) => Date.parse(a.time) - Date.parse(b.time)).map((ev) => {
      const old = before.find((b) => b.id === ev.id);
      const state = !old ? "（未儲存）" : JSON.stringify(old) !== JSON.stringify(ev) ? "（已修改）" : "";
      const s = siteOf(ev.site);
      const past = Date.parse(ev.time) < now;
      return `<tr class="${state ? "new" : ""} ${past ? "past" : ""}">
        <td>${fmtLocal(Date.parse(ev.time))}</td>
        <td>${A().esc(ev.name)}${state}</td>
        <td>${A().esc(s ? s.name : ev.site + "（找不到）")}</td>
        <td>${A().esc(targetText(ev.target))}</td>
        <td>${pointingText(ev)}</td>
        <td class="btns"><button data-act="edit" data-id="${A().esc(ev.id)}">編輯</button><button data-act="del" data-id="${A().esc(ev.id)}">刪除</button></td></tr>`;
    }).join("") || `<tr><td colspan="6" class="hint">還沒有事件。</td></tr>`;
    $("evRows").querySelectorAll("button").forEach((b) => (b.onclick = () => (b.dataset.act === "edit" ? edit(b.dataset.id) : remove(b.dataset.id))));
    $("evCount").textContent = `${events.length} / ${MAX_EVENTS}`;
    const dirty = JSON.stringify(events) !== savedJson;
    $("evDirty").hidden = !dirty;
    $("evSaveBtn").disabled = !dirty;
  }

  // ---------- 啟動 ----------
  $("eBody").innerHTML = Object.entries(Astro.BODIES).map(([k, v]) => `<option value="${k}">${v}</option>`).join("");
  $("oPlanets").innerHTML = Astro.OUTER.map((b) => `<label class="check"><input type="checkbox" value="${b}" checked>${Astro.BODIES[b]}</label>`).join("");
  Clock.mountToggle($("clockBox"));
  document.addEventListener("clock:change", () => {
    if ($("evEditor").hidden) return;
    render();
    if (!$("oTable").hidden) listOppositions();
    if (!$("mTable").hidden) listShowers();
  });
  $("oList").onclick = listOppositions;
  $("oAdd").onclick = addOppositions;
  $("oAll").onchange = (e) => document.querySelectorAll("#oRows input:not(:disabled)").forEach((x) => (x.checked = e.target.checked));
  $("mShowers").innerHTML = Astro.SHOWERS.map((s) => `<label class="check"><input type="checkbox" value="${s.code}" ${s.major ? "checked" : ""}>${s.name}</label>`).join("");
  $("mList").onclick = listShowers;
  $("mAdd").onclick = addShowers;
  $("mAll").onchange = (e) => document.querySelectorAll("#mRows input:not(:disabled)").forEach((x) => (x.checked = e.target.checked));
  document.querySelectorAll('input[name="ttype"]').forEach((r) => (r.onchange = () => { showPane(); preview(); }));
  $("evForm").addEventListener("input", preview);
  $("eHzBtn").onclick = () => lookupHorizons();
  $("evForm").onsubmit = submit;
  $("eCancel").onclick = () => resetForm();
  $("evSaveBtn").onclick = save;
  document.addEventListener("admin:login", () => load().catch((e) => A().msg($("evSaveMsg"), `讀取事件清單失敗：${e.message}`, "err")));
  document.addEventListener("admin:logout", () => ($("evEditor").hidden = true));
  document.addEventListener("admin:sites", () => { if (!$("evEditor").hidden) { fillSites(); render(); } });
  window.addEventListener("beforeunload", (e) => { if (savedJson && JSON.stringify(events) !== savedJson) e.preventDefault(); });
})();
