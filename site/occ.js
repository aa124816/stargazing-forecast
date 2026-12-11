// 首頁：MRT 掩星事件與各觀測站的視線晴空指數（資料由 scripts/occultations.py 產生）
(() => {
  const H = 3600e3, TZ = 8 * H;
  const COMPASS = ["北", "東北", "東", "東南", "南", "西南", "西", "西北"];
  const LAYER_NAME = { l: "低雲", m: "中雲", h: "高雲" };
  const MIN_EL = 5;

  const $ = (id) => document.getElementById(id);
  const pad = (n) => String(n).padStart(2, "0");
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const dirName = (az) => COMPASS[Math.round(az / 45) % 8];
  const fmtInit = (ms) => { const t = Clock.parts(ms); return `${t.m}/${t.d} ${pad(t.h)}:00`; };
  const num = (v, d = 1) => (v == null ? "—" : Number(v).toFixed(d).replace(/\.0+$/, ""));

  const STOPS = [[0, [53, 58, 70]], [25, [75, 85, 104]], [50, [61, 111, 176]], [75, [43, 164, 196]], [100, [95, 224, 162]]];
  function color(score) {
    for (let i = 1; i < STOPS.length; i++) {
      const [s1, c1] = STOPS[i], [s0, c0] = STOPS[i - 1];
      if (score <= s1) return c0.map((v, k) => Math.round(v + (c1[k] - v) * ((score - s0) / (s1 - s0))));
    }
    return STOPS[STOPS.length - 1][1];
  }
  const verdict = (s) => (s >= 75 ? "很有希望" : s >= 50 ? "有機會" : s >= 25 ? "不太樂觀" : "幾乎看不到");

  // 觀測夜：中午以前算前一晚
  function nightKey(ms) {
    const d = new Date(ms + TZ - 12 * H);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  }
  function nightLabel(key) {
    const t = Clock.format(key - TZ + 12 * H, { mode: 24 }).replace(/\s*\d\d:\d\d$/, "");
    return `${t}晚上`;
  }
  function countdown(ms) {
    const dh = (ms - Date.now()) / H;
    if (dh < 0) return "剛結束";
    if (dh < 1) return `${Math.round(dh * 60)} 分鐘後`;
    if (dh < 48) return `${Math.round(dh)} 小時後`;
    return `${Math.floor(dh / 24)} 天後`;
  }

  let data = null;

  function cell(st, s, ev, ms, limitMs) {
    const where = `${st.name}：方位 ${Math.round(s.az)}°（${dirName(s.az)}）仰角 ${Math.round(s.el)}°`;
    if (s.el < MIN_EL) return `<td class="st low" title="${esc(where)} · 恆星在地平線附近或以下">${s.el < 0 ? "地平下" : "太低"}</td>`;
    const tw = s.sun > -12 ? `<i class="tw" title="天色還沒全黑（太陽 ${s.sun}°）">曙暮</i>` : "";
    if (s.score == null) {
      const why = limitMs && ms > limitMs ? "還沒進入天氣預報範圍" : "這個站還沒有預報資料（下次抓取後才有）";
      return `<td class="st none" title="${esc(where + " · " + why)}">—${tw}</td>`;
    }
    const c = color(s.score).join(",");
    const tip = `${where} · 晴空指數 ${s.score}（${verdict(s.score)}）` + (s.block ? ` · 主要遮擋：${LAYER_NAME[s.block]}` : "") +
      (s.rain ? " · 有降水" : "") + (s.init_time ? ` · ${fmtInit(Date.parse(s.init_time))} 起報` : "");
    return `<td class="st sc" style="--c:rgb(${c})" title="${esc(tip)}"><b>${s.score}</b>${s.rain ? `<i class="rain" title="有降水">雨</i>` : ""}${tw}</td>`;
  }

  function render() {
    const stations = data.stations || [];
    const limitMs = data.latest_init && data.max_hour != null ? Date.parse(data.latest_init) + data.max_hour * H : null;
    $("meta").textContent = `WeatherNext 3 · 最新起報 ${data.latest_init ? Clock.format(Date.parse(data.latest_init)) : "—"}` +
      (data.calendar_fetched_at ? ` · 掩星日曆 ${Clock.format(Date.parse(data.calendar_fetched_at))} 取得` : "");
    $("legend").innerHTML = [[90, "很有希望"], [60, "有機會"], [35, "不太樂觀"], [10, "幾乎看不到"]]
      .map(([s, t]) => `<span class="li"><span class="sw" style="background:rgb(${color(s).join(",")})"></span>${t}</span>`).join(" ") +
      ` · 數字是視線晴空指數（0–100），滑過格子看方位、仰角與雲層 · <i class="tw">曙暮</i> 天色還沒全黑 · — 沒有預報`;

    const events = (data.events || []).filter((e) => Date.parse(e.time) > Date.now() - 3 * H);
    if (!events.length) {
      $("list").innerHTML = `<p class="status">接下來一個月沒有掩星事件，或掩星日曆暫時抓不到。</p>`;
    } else {
      const groups = new Map();
      for (const e of events) {
        const ms = Date.parse(e.time), k = nightKey(ms);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(e);
      }
      const head = `<tr><th class="t">時間</th><th class="n">天體</th><th title="被掩恆星的 Gaia G 星等">星等</th><th title="掩星時亮度下降幾等">降幅</th><th title="中心線上最長的持續秒數">秒數</th><th title="時刻的 1σ 不確定度（秒）">± 秒</th>` +
        stations.map((s) => `<th class="st" title="${esc(`${s.name}（${s.lat}, ${s.lon}，海拔 ${s.elev} m）`)}">${esc(s.name.replace(/^MRT#\d\s*/, ""))}</th>`).join("") + `</tr>`;
      let rows = "";
      for (const [k, list] of groups) {
        rows += `<tr class="night"><th colspan="${6 + stations.length}">${nightLabel(k)}</th></tr>`;
        for (const e of list) {
          const ms = Date.parse(e.time), byId = Object.fromEntries((e.stations || []).map((s) => [s.id, s]));
          const scores = (e.stations || []).filter((s) => s.score != null && s.el >= MIN_EL).map((s) => s.score);
          const best = scores.length ? Math.max(...scores) : null;
          const name = e.url ? `<a href="${esc(e.url)}" target="_blank" rel="noopener">${esc(e.name)}</a>` : esc(e.name);
          rows += `<tr class="${ms < Date.now() ? "past" : ""}"><td class="t"><b>${Clock.format(ms).replace(/^.*）/, "")}</b><small>${countdown(ms)}</small></td>` +
            `<td class="n">${name}${best != null ? `<small>最佳 ${best}（${verdict(best)}）</small>` : ""}</td>` +
            `<td>${num(e.G)}</td><td>${num(e.magdrop)}</td><td>${num(e.maxdur)}</td><td>${num(e.unc)}</td>` +
            stations.map((st) => (byId[st.id] ? cell(st, byId[st.id], e, ms, limitMs) : `<td class="st none">—</td>`)).join("") + `</tr>`;
        }
      }
      $("list").innerHTML = `<div class="occ-wrap"><table class="occ"><thead>${head}</thead><tbody>${rows}</tbody></table></div>`;
    }

    $("stations").innerHTML = `<table class="occ-st"><thead><tr><th>站</th><th>緯度</th><th>經度</th><th>海拔</th></tr></thead><tbody>` +
      stations.map((s) => `<tr><td>${esc(s.name)}</td><td>${s.lat.toFixed(4)}°N</td><td>${s.lon.toFixed(4)}°E</td><td>${s.elev} m</td></tr>`).join("") +
      `</tbody></table><p class="hint">座標取自 MRT 網站的天氣頁；部分站的海拔看起來是預設值。</p>`;
  }

  async function init() {
    try {
      const res = await fetch(`data/occultations.json?t=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) throw new Error(res.status === 404 ? "還沒有掩星資料，等下次排程抓取後才會出現。" : `HTTP ${res.status}`);
      data = await res.json();
      render();
    } catch (e) {
      $("meta").textContent = "—";
      $("list").innerHTML = `<p class="status warn">${esc(e.message)}</p>`;
    }
  }

  Clock.mountToggle($("clockBox"));
  document.addEventListener("clock:change", () => { if (data) render(); });
  init();
})();
