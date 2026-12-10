(() => {
  // 與 scripts/fetch_forecast.py、admin-api/main.py 的檢查一致；範圍越大，BigQuery 查詢掃描越多
  const BOUNDS = { latMin: 21.0, latMax: 26.5, lonMin: 118.0, lonMax: 122.5 };
  const MAX_SITES = 30;

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const msg = (el, text, kind = "") => { el.textContent = text; el.className = `msg ${kind}`; };

  let sites = [];       // 目前編輯中的清單
  let savedJson = "";   // repo 上的版本，用來判斷有沒有變更
  let sha = null;       // sites.json 的 blob sha，儲存時用來避免覆蓋別人的修改
  let map = null, markers = null, pick = null;

  // ---------- 登入（Google 帳號；是否在管理者名單內由後端判斷） ----------
  async function onLogin(me) {
    msg($("loginMsg"), "讀取中…");
    try {
      await reload();
      $("whoami").textContent = `已登入：${me.email}`;
      $("logoutBtn").hidden = false;
      $("gsiBtn").hidden = true;
      $("editor").hidden = false;
      msg($("loginMsg"), "");
      document.dispatchEvent(new CustomEvent("admin:login"));
      initMap();
    } catch (e) {
      msg($("loginMsg"), `讀取失敗：${e.message}`, "err");
    }
  }

  function onLogout({ expired }) {
    $("whoami").textContent = "";
    $("logoutBtn").hidden = true;
    $("gsiBtn").hidden = false;
    $("editor").hidden = true;
    document.dispatchEvent(new CustomEvent("admin:logout"));
    msg($("loginMsg"), expired ? "登入已過期，請重新登入。" : "已登出。", expired ? "err" : "");
  }

  async function reload() {
    const f = await Auth.api("/api/files/sites");
    sha = f.sha;
    sites = JSON.parse(f.text);
    savedJson = JSON.stringify(sites);
    render();
  }

  async function save() {
    $("saveBtn").disabled = true;
    msg($("saveMsg"), "儲存中…");
    const before = JSON.parse(savedJson);
    const added = sites.filter((s) => !before.some((b) => b.id === s.id)).map((s) => s.name);
    const removed = before.filter((b) => !sites.some((s) => s.id === b.id)).map((s) => s.name);
    const parts = [added.length && `新增 ${added.join("、")}`, removed.length && `刪除 ${removed.join("、")}`].filter(Boolean);
    try {
      const res = await Auth.api("/api/files/sites", {
        method: "PUT",
        body: JSON.stringify({ data: sites, message: `觀星地點：${parts.join("；") || "更新"}`, sha }),
      });
      sha = res.sha;
      savedJson = JSON.stringify(sites);
      render();
      $("saveMsg").innerHTML = added.length
        ? `已儲存。新地點的預報要抓取後才會出現，請到 <a href="usage.html">用量與手動更新</a> 按「抓最新預報」。`
        : "已儲存，網頁幾分鐘後會更新。";
      $("saveMsg").className = "msg ok";
    } catch (e) {
      $("saveBtn").disabled = false;
      msg($("saveMsg"), e.status === 409 ? "儲存失敗：清單在你編輯期間被別人改過了。請重新整理頁面再修改。" : `儲存失敗：${e.message}`, "err");
    }
  }

  // ---------- 編輯 ----------
  function validate(lat, lon) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return "請輸入有效的經緯度。";
    if (lat < BOUNDS.latMin || lat > BOUNDS.latMax || lon < BOUNDS.lonMin || lon > BOUNDS.lonMax)
      return `超出允許範圍（北緯 ${BOUNDS.latMin}–${BOUNDS.latMax}，東經 ${BOUNDS.lonMin}–${BOUNDS.lonMax}）。`;
    const near = sites.find((s) => Math.abs(s.lat - lat) < 0.05 && Math.abs(s.lon - lon) < 0.05);
    if (near) return `與「${near.name}」太近（約同一個 0.1° 格點），預報會幾乎相同。`;
    return null;
  }

  function addSite(ev) {
    ev.preventDefault();
    const name = $("fName").value.trim();
    const lat = Number($("fLat").value);
    const lon = Number($("fLon").value);
    const elevRaw = $("fElev").value.trim();
    if (!name) return msg($("formMsg"), "請輸入名稱。", "err");
    const elev = Number(elevRaw);
    if (elevRaw === "" || !Number.isFinite(elev) || elev < 0 || elev > 4000) return msg($("formMsg"), "請輸入 0–4000 m 的海拔。", "err");
    if (sites.length >= MAX_SITES) return msg($("formMsg"), `最多 ${MAX_SITES} 個地點。`, "err");
    const err = validate(lat, lon);
    if (err) return msg($("formMsg"), err, "err");
    const site = { id: `s-${Date.now().toString(36)}`, name, region: $("fRegion").value.trim(), lat: Math.round(lat * 1e4) / 1e4, lon: Math.round(lon * 1e4) / 1e4, elev: Math.round(elev) };
    sites.push(site);
    $("addForm").reset();
    if (pick) { pick.remove(); pick = null; }
    msg($("formMsg"), `已加入「${name}」，記得按「儲存」。`, "ok");
    render();
  }

  function removeSite(id) {
    const s = sites.find((x) => x.id === id);
    if (!s || !confirm(`確定要刪除「${s.name}」？（按儲存後才會生效）`)) return;
    sites = sites.filter((x) => x.id !== id);
    render();
  }

  function render() {
    const before = savedJson ? JSON.parse(savedJson) : [];
    $("siteRows").innerHTML = sites
      .map((s) => {
        const isNew = !before.some((b) => b.id === s.id);
        return `<tr class="${isNew ? "new" : ""}">
          <td>${esc(s.name)}${isNew ? "（未儲存）" : ""}</td><td>${esc(s.region)}</td>
          <td>${s.lat.toFixed(4)}</td><td>${s.lon.toFixed(4)}</td><td>${s.elev ?? ""}</td>
          <td><code>${esc(s.id)}</code></td>
          <td><button data-id="${esc(s.id)}">刪除</button></td></tr>`;
      })
      .join("");
    $("siteRows").querySelectorAll("button").forEach((b) => (b.onclick = () => removeSite(b.dataset.id)));
    $("count").textContent = `${sites.length} / ${MAX_SITES}`;
    const dirty = JSON.stringify(sites) !== savedJson;
    $("dirty").hidden = !dirty;
    $("saveBtn").disabled = !dirty || sites.length === 0;
    drawMarkers();
    document.dispatchEvent(new CustomEvent("admin:sites"));
  }

  // ---------- 地圖 ----------
  function initMap() {
    if (map || !window.L) {
      if (!window.L) document.querySelector(".map-fallback").textContent = "地圖無法載入，請直接輸入經緯度。";
      return;
    }
    $("map").innerHTML = "";
    // 鎖定在允許範圍（外加 1° 邊界）：最小只能縮到看得到全台灣，也拖不出這個範圍
    const area = L.latLngBounds([[BOUNDS.latMin - 1, BOUNDS.lonMin - 1], [BOUNDS.latMax + 1, BOUNDS.lonMax + 1]]);
    map = L.map("map", { minZoom: 7, maxBounds: area, maxBoundsViscosity: 1 }).setView([23.7, 120.9], 7);
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 15,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(map);
    L.rectangle([[BOUNDS.latMin, BOUNDS.lonMin], [BOUNDS.latMax, BOUNDS.lonMax]], { color: "#7cc4ff", weight: 1, fill: false, dashArray: "4 4" }).addTo(map);
    markers = L.layerGroup().addTo(map);
    map.on("click", (e) => {
      const { lat, lng } = e.latlng;
      $("fLat").value = lat.toFixed(4);
      $("fLon").value = lng.toFixed(4);
      if (pick) pick.setLatLng(e.latlng);
      else pick = L.circleMarker(e.latlng, { radius: 8, color: "#f2c14e", weight: 2 }).addTo(map);
      $("fName").focus();
    });
    drawMarkers();
  }

  function drawMarkers() {
    if (!markers) return;
    markers.clearLayers();
    sites.forEach((s) =>
      L.circleMarker([s.lat, s.lon], { radius: 6, color: "#6fe0a8", weight: 2, fillOpacity: 0.6 })
        .bindTooltip(esc(s.name))
        .addTo(markers)
    );
  }

  // 事件編輯（admin-events.js）共用後端連線與地點清單
  window.Admin = { api: (...a) => Auth.api(...a), msg, esc, sites: () => sites, savedSites: () => (savedJson ? JSON.parse(savedJson) : []) };

  // ---------- 啟動 ----------
  $("latRange").textContent = `${BOUNDS.latMin}–${BOUNDS.latMax}`;
  $("lonRange").textContent = `${BOUNDS.lonMin}–${BOUNDS.lonMax}`;
  Auth.on("login", onLogin);
  Auth.on("logout", onLogout);
  Auth.on("error", (e) => msg($("loginMsg"), e.message, "err"));
  $("logoutBtn").onclick = () => Auth.logout();
  $("saveBtn").onclick = save;
  $("addForm").onsubmit = addSite;
  window.addEventListener("beforeunload", (e) => { if (savedJson && JSON.stringify(sites) !== savedJson) e.preventDefault(); });
  Auth.start($("gsiBtn"));
})();
