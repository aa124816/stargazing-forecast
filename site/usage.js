(() => {
  const GiB = 1024 ** 3;
  const TZ = 8 * 3600e3;
  const WORKFLOW = "update.yml";
  const API = "https://api.github.com";
  const STEP_NAME = { fetch: "抓預報", discover: "查起報時間", usage: "用量統計" };

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const pad = (n) => String(n).padStart(2, "0");
  const fmtBytes = (b) => {
    if (b === null || b === undefined) return "–";
    if (b >= 1024 * GiB) return `${(b / (1024 * GiB)).toFixed(2)} TiB`;
    if (b >= GiB) return `${(b / GiB).toFixed(b >= 100 * GiB ? 0 : 1)} GiB`;
    return `${Math.round(b / 1024 ** 2)} MiB`;
  };
  const fmtLocal = (iso) => {
    const d = new Date(Date.parse(iso) + TZ);
    return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  };

  // ---------- 儀表 ----------
  function renderSummary(u) {
    const pct = (u.used_bytes / u.free_bytes) * 100;
    const stop = u.quota_stop ?? 0.9;
    $("usedPct").textContent = pct < 10 ? pct.toFixed(1) : Math.round(pct);
    $("usedAbs").textContent = `已用 ${fmtBytes(u.used_bytes)}／${fmtBytes(u.free_bytes)}，剩 ${fmtBytes(Math.max(0, u.free_bytes - u.used_bytes))}`;
    const [y, m] = u.month.split("-");
    $("monthLabel").textContent = `${y} 年 ${Number(m)} 月免費額度已使用`;

    const [cls, label, color] =
      pct >= stop * 100 ? ["critical", `已達抓取保護線（${Math.round(stop * 100)}%），自動抓取會被擋下`, "var(--critical)"]
      : pct >= 70 ? ["warning", "用量偏高，請減少抓取次數", "var(--warning)"]
      : ["good", "用量正常", "var(--good)"];
    $("status").innerHTML = `<span class="dot" style="background:${color}"></span><span>${label}</span>`;
    $("status").dataset.level = cls;

    $("meterFill").style.width = `${Math.min(100, pct)}%`;
    $("meterFill").style.background = pct >= stop * 100 ? "var(--critical)" : pct >= 70 ? "var(--warning)" : "var(--series)";
    $("meterStop").style.left = `${stop * 100}%`;
    $("meter").setAttribute("aria-label", `本月已使用免費額度 ${pct.toFixed(1)}%`);

    // 月底推估：以到今天為止的平均日用量線性外推
    const days = u.days;
    const todayIdx = days.findIndex((d) => d.date === todayInBilling(u));
    const elapsed = todayIdx >= 0 ? todayIdx + 1 : days.length;
    const projected = (u.used_bytes / elapsed) * days.length;
    const remain = Math.max(0, u.free_bytes * stop - u.used_bytes);
    const left = u.avg_fetch_bytes ? Math.floor(remain / u.avg_fetch_bytes) : null;

    const tiles = [
      ["本站查詢", fmtBytes(u.app_bytes), "抓預報、查起報時間、用量統計"],
      ["其他查詢", fmtBytes(u.other_bytes), u.scope === "project" ? "同專案中非本站的查詢" : "只統計服務帳號，看不到其他查詢"],
      ["平均每次抓預報", fmtBytes(u.avg_fetch_bytes), "依本月實際計費的抓取"],
      ["到保護線前約可再抓", left === null ? "–" : `${left.toLocaleString()} 次`, `保護線 ${Math.round(stop * 100)}%`],
      ["照目前速度，月底約用", `${Math.round((projected / u.free_bytes) * 100)}%`, fmtBytes(projected)],
    ];
    $("tiles").innerHTML = tiles
      .map(([l, v, n]) => `<div class="tile"><div class="label">${l}</div><div class="value">${v}</div><div class="note">${n}</div></div>`)
      .join("");
    $("scopeNote").textContent = u.scope === "project"
      ? "統計範圍：整個 GCP 專案的查詢。"
      : "統計範圍：只有服務帳號自己的查詢（服務帳號沒有 BigQuery Resource Viewer 角色，看不到專案中其他人的查詢）。";
  }

  function todayInBilling(u) {
    try {
      return new Intl.DateTimeFormat("en-CA", { timeZone: u.billing_tz }).format(new Date());
    } catch {
      return new Date().toISOString().slice(0, 10);
    }
  }

  // ---------- 每日長條圖 ----------
  // 刻度間隔取 1、2、5 × 10ⁿ，讓刻度是整齊的數字
  function niceStep(v) {
    const p = 10 ** Math.floor(Math.log10(v));
    for (const k of [1, 2, 5, 10]) if (k * p >= v) return k * p;
    return 10 * p;
  }

  function renderChart(u) {
    const W = 800, H = 220, L = 52, R = 8, T = 12, B = 28;
    const days = u.days;
    const today = todayInBilling(u);
    const peak = Math.max(...days.map((d) => d.bytes / GiB), 0.01);
    const tickStep = niceStep(peak / 4);
    const maxG = tickStep * Math.ceil(peak / tickStep);
    const step = (W - L - R) / days.length;
    const bw = Math.max(2, step - 2); // 長條之間留 2px
    const y = (g) => T + (H - T - B) * (1 - g / maxG);
    const ticks = Array.from({ length: Math.round(maxG / tickStep) + 1 }, (_, k) => k * tickStep);
    const fmtTick = (g) => (maxG < 1 ? `${Math.round(g * 1024)} MiB` : `${+g.toFixed(2)} GiB`);

    let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(u.month)} 每日查詢計費量">`;
    svg += `<g class="grid">${ticks.map((g) => `<line x1="${L}" x2="${W - R}" y1="${y(g)}" y2="${y(g)}"/>`).join("")}</g>`;
    svg += `<g class="axis">${ticks.map((g) => `<text x="${L - 6}" y="${y(g) + 4}" text-anchor="end">${fmtTick(g)}</text>`).join("")}`;
    days.forEach((d, i) => {
      const day = Number(d.date.slice(8));
      if (day === 1 || day % 5 === 0) svg += `<text x="${L + i * step + step / 2}" y="${H - 8}" text-anchor="middle">${day}</text>`;
    });
    svg += "</g>";

    days.forEach((d, i) => {
      const x = L + i * step + 1;
      const g = d.bytes / GiB;
      const y0 = H - B;
      const h = g > 0 ? Math.max(2, y0 - y(g)) : 0;
      const r = Math.min(4, bw / 2, h);
      const path = h
        ? `M${x},${y0} V${y0 - h + r} Q${x},${y0 - h} ${x + r},${y0 - h} H${x + bw - r} Q${x + bw},${y0 - h} ${x + bw},${y0 - h + r} V${y0} Z`
        : "";
      svg += `<rect class="hit" data-i="${i}" x="${L + i * step}" y="${T}" width="${step}" height="${H - T - B}"/>`;
      if (path) svg += `<path class="bar" data-i="${i}" d="${path}"/>`;
      if (d.date === today) svg += `<text class="today" x="${x + bw / 2}" y="${y0 - h - 6}" text-anchor="middle">今天</text>`;
    });
    svg += "</svg>";

    const box = $("chart");
    box.innerHTML = svg + `<div class="tooltip" id="tip" hidden></div>`;
    const tip = $("tip");
    box.querySelectorAll(".hit").forEach((el) => {
      el.addEventListener("mouseenter", () => {
        const i = Number(el.dataset.i);
        const d = days[i];
        box.querySelectorAll(".bar").forEach((b) => b.classList.toggle("hover", b.dataset.i === String(i)));
        const rect = box.getBoundingClientRect();
        const r = el.getBoundingClientRect();
        tip.hidden = false;
        tip.innerHTML = `<b>${Number(d.date.slice(5, 7))}/${Number(d.date.slice(8))}：${fmtBytes(d.bytes)}</b>本站 ${fmtBytes(d.app_bytes)} · ${d.jobs} 個查詢`;
        tip.style.left = `${r.left - rect.left + r.width / 2}px`;
        tip.style.top = `${Math.max(0, r.top - rect.top + 8)}px`;
      });
      el.addEventListener("mouseleave", () => {
        tip.hidden = true;
        box.querySelectorAll(".bar.hover").forEach((b) => b.classList.remove("hover"));
      });
    });

    $("dayTable").innerHTML =
      `<thead><tr><th>日期</th><th class="num">計費量</th><th class="num">本站</th><th class="num">查詢數</th></tr></thead><tbody>` +
      days.filter((d) => d.date <= today).map((d) =>
        `<tr><td>${d.date}</td><td class="num">${fmtBytes(d.bytes)}</td><td class="num">${fmtBytes(d.app_bytes)}</td><td class="num">${d.jobs}</td></tr>`).join("") +
      "</tbody>";
  }

  function renderRecent(u) {
    if (!u.recent?.length) { $("recent").innerHTML = "<tr><td>本月還沒有查詢。</td></tr>"; return; }
    $("recent").innerHTML =
      `<thead><tr><th>時間（台灣）</th><th>用途</th><th class="num">計費量</th><th></th></tr></thead><tbody>` +
      u.recent.map((j) => `<tr><td>${fmtLocal(j.time)}</td><td>${j.app ? STEP_NAME[j.step] ?? "本站" : "其他"}</td>
        <td class="num">${fmtBytes(j.bytes)}</td><td>${j.cache ? '<span class="tag">快取，不計費</span>' : ""}</td></tr>`).join("") +
      "</tbody>";
  }

  // ---------- 手動觸發 workflow ----------
  const cfg = () => ({ repo: $("repo").value.trim(), branch: $("branch").value.trim() || "main", token: $("token").value.trim() });
  function guessRepo() {
    const host = location.hostname;
    if (!host.endsWith(".github.io")) return "";
    const first = location.pathname.split("/").filter(Boolean)[0];
    const owner = host.split(".")[0];
    return first && !first.endsWith(".html") ? `${owner}/${first}` : `${owner}/${host}`;
  }
  function loadSettings() {
    $("repo").value = localStorage.getItem("admin.repo") || guessRepo();
    $("branch").value = localStorage.getItem("admin.branch") || "main";
    $("token").value = localStorage.getItem("admin.token") || sessionStorage.getItem("admin.token") || "";
  }
  function storeSettings() {
    const { repo, branch, token } = cfg();
    localStorage.setItem("admin.repo", repo);
    localStorage.setItem("admin.branch", branch);
    if (!localStorage.getItem("admin.token")) sessionStorage.setItem("admin.token", token);
  }

  async function gh(path, opts = {}) {
    const res = await fetch(`${API}${path}`, {
      ...opts,
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        Authorization: `Bearer ${cfg().token}`,
        ...(opts.body ? { "Content-Type": "application/json" } : {}),
      },
    });
    if (res.status === 204) return null;
    const body = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(body.message || `HTTP ${res.status}`); e.status = res.status; throw e; }
    return body;
  }

  async function dispatch(mode) {
    const { repo, branch, token } = cfg();
    const msg = $("runMsg");
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !token) { msg.textContent = "請先填 repo 和權杖。"; msg.className = "msg err"; return; }
    const force = $("force").checked;
    if (mode === "fetch" && force && !confirm("強制抓取會忽略額度保護線，確定嗎？")) return;
    msg.textContent = "送出中…"; msg.className = "msg";
    try {
      await gh(`/repos/${repo}/actions/workflows/${WORKFLOW}/dispatches`, {
        method: "POST",
        body: JSON.stringify({ ref: branch, inputs: { mode, force: String(force) } }),
      });
      storeSettings();
      msg.textContent = `已送出「${mode === "fetch" ? "抓最新預報" : "只更新用量"}」。通常 1–3 分鐘完成，完成後重新整理這頁即可看到新用量。`;
      msg.className = "msg ok";
      pollRuns(0);
    } catch (e) {
      msg.textContent = `送出失敗：${e.status === 403 || e.status === 404 ? "權杖沒有這個 repo 的 Actions 寫入權限，或 repo 名稱錯誤" : e.status === 401 ? "權杖無效或已過期" : e.message}`;
      msg.className = "msg err";
    }
  }

  async function pollRuns(n) {
    const { repo } = cfg();
    try {
      const data = await gh(`/repos/${repo}/actions/workflows/${WORKFLOW}/runs?per_page=5&event=workflow_dispatch`);
      const runs = data.workflow_runs ?? [];
      const t = $("runs");
      t.hidden = !runs.length;
      t.innerHTML = `<thead><tr><th>開始時間（台灣）</th><th>狀態</th><th></th></tr></thead><tbody>` +
        runs.map((r) => {
          const st = r.status !== "completed" ? "執行中…" : r.conclusion === "success" ? "完成" : `失敗（${esc(r.conclusion)}）`;
          return `<tr><td>${fmtLocal(r.created_at)}</td><td>${st}</td><td><a href="${esc(r.html_url)}" target="_blank" rel="noopener">查看紀錄</a></td></tr>`;
        }).join("") + "</tbody>";
      if (runs.some((r) => r.status !== "completed") && n < 40) setTimeout(() => pollRuns(n + 1), 10000);
    } catch { /* 讀不到執行紀錄不影響其他功能 */ }
  }

  async function init() {
    loadSettings();
    $("fetchBtn").onclick = () => dispatch("fetch");
    $("usageBtn").onclick = () => dispatch("usage");
    if (cfg().token && cfg().repo) pollRuns(0);
    try {
      const res = await fetch("data/usage.json", { cache: "no-store" });
      if (!res.ok) throw new Error(res.status === 404 ? "還沒有用量資料，請先執行一次「只更新用量」" : `HTTP ${res.status}`);
      const u = await res.json();
      $("demoBanner").hidden = !u.demo;
      $("meta").textContent = `統計時間 ${fmtLocal(u.updated_at)}（台灣時間）`;
      renderSummary(u);
      renderChart(u);
      renderRecent(u);
    } catch (e) {
      $("meta").textContent = `讀不到用量資料（${e.message}）`;
    }
  }

  init();
})();
