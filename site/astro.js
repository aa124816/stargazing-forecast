// 太陽與月亮位置的簡化計算（精度約 1 度，對判斷天黑與月亮是否在天上已足夠）。
// 公式取自 Meeus《Astronomical Algorithms》的低精度版本。
(function (global) {
  const rad = Math.PI / 180;
  const dayMs = 86400000;
  const J1970 = 2440588;
  const J2000 = 2451545;
  const e = rad * 23.4397; // 黃赤交角

  const toDays = (ms) => ms / dayMs - 0.5 + J1970 - J2000;
  const rightAscension = (l, b) => Math.atan2(Math.sin(l) * Math.cos(e) - Math.tan(b) * Math.sin(e), Math.cos(l));
  const declination = (l, b) => Math.asin(Math.sin(b) * Math.cos(e) + Math.cos(b) * Math.sin(e) * Math.sin(l));
  const altitude = (H, phi, dec) => Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(H));
  const siderealTime = (d, lw) => rad * (280.16 + 360.9856235 * d) - lw;

  function sunCoords(d) {
    const M = rad * (357.5291 + 0.98560028 * d);
    const C = rad * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
    const L = M + C + rad * 102.9372 + Math.PI;
    return { dec: declination(L, 0), ra: rightAscension(L, 0) };
  }

  function moonCoords(d) {
    const L = rad * (218.316 + 13.176396 * d);
    const M = rad * (134.963 + 13.064993 * d);
    const F = rad * (93.272 + 13.22935 * d);
    const l = L + rad * 6.289 * Math.sin(M);
    const b = rad * 5.128 * Math.sin(F);
    const dist = 385001 - 20905 * Math.cos(M);
    return { ra: rightAscension(l, b), dec: declination(l, b), dist };
  }

  function sunAltitude(ms, lat, lon) {
    const d = toDays(ms);
    const c = sunCoords(d);
    const H = siderealTime(d, rad * -lon) - c.ra;
    return altitude(H, rad * lat, c.dec) / rad;
  }

  function moonAltitude(ms, lat, lon) {
    const d = toDays(ms);
    const c = moonCoords(d);
    const H = siderealTime(d, rad * -lon) - c.ra;
    return altitude(H, rad * lat, c.dec) / rad;
  }

  // 月面被照亮的比例 0~1，以及是否為漸盈
  function moonIllumination(ms) {
    const d = toDays(ms);
    const s = sunCoords(d);
    const m = moonCoords(d);
    const sdist = 149598000;
    const phi = Math.acos(Math.sin(s.dec) * Math.sin(m.dec) + Math.cos(s.dec) * Math.cos(m.dec) * Math.cos(s.ra - m.ra));
    const inc = Math.atan2(sdist * Math.sin(phi), m.dist - sdist * Math.cos(phi));
    const angle = Math.atan2(
      Math.cos(s.dec) * Math.sin(s.ra - m.ra),
      Math.sin(s.dec) * Math.cos(m.dec) - Math.cos(s.dec) * Math.sin(m.dec) * Math.cos(s.ra - m.ra)
    );
    return { fraction: (1 + Math.cos(inc)) / 2, waxing: angle < 0 };
  }

  // 方位角：由北起算、順時針（0=北，90=東）
  const azimuth = (H, phi, dec) =>
    (Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(phi) - Math.tan(dec) * Math.cos(phi)) / rad + 180 + 360) % 360;

  function position(coords, ms, lat, lon) {
    const d = toDays(ms);
    const c = coords(d);
    const H = siderealTime(d, rad * -lon) - c.ra;
    return { alt: altitude(H, rad * lat, c.dec) / rad, az: azimuth(H, rad * lat, c.dec) };
  }
  const sunPosition = (ms, lat, lon) => position(sunCoords, ms, lat, lon);
  const moonPosition = (ms, lat, lon) => position(moonCoords, ms, lat, lon);

  // 天球上兩個方向（高度角、方位角，單位：度）的夾角
  function separation(alt1, az1, alt2, az2) {
    const c = Math.sin(alt1 * rad) * Math.sin(alt2 * rad) + Math.cos(alt1 * rad) * Math.cos(alt2 * rad) * Math.cos((az1 - az2) * rad);
    return Math.acos(Math.min(1, Math.max(-1, c))) / rad;
  }

  // ---------- 觀測目標：行星、赤經赤緯 ----------
  // 行星軌道根數：JPL「Approximate Positions of the Planets」表 1（1800–2050 年適用），
  // 每項為 [J2000 值, 每世紀變化]：a (AU), e, I, L, 近日點經度 ϖ, 升交點經度 Ω（度）。
  const ELEMENTS = {
    mercury: [[0.38709927, 0.00000037], [0.20563593, 0.00001906], [7.00497902, -0.00594749], [252.2503235, 149472.67411175], [77.45779628, 0.16047689], [48.33076593, -0.12534081]],
    venus:   [[0.72333566, 0.0000039], [0.00677672, -0.00004107], [3.39467605, -0.0007889], [181.9790995, 58517.81538729], [131.60246718, 0.00268329], [76.67984255, -0.27769418]],
    earth:   [[1.00000261, 0.00000562], [0.01671123, -0.00004392], [-0.00001531, -0.01294668], [100.46457166, 35999.37244981], [102.93768193, 0.32327364], [0, 0]],
    mars:    [[1.52371034, 0.00001847], [0.0933941, 0.00007882], [1.84969142, -0.00813131], [-4.55343205, 19140.30268499], [-23.94362959, 0.44441088], [49.55953891, -0.29257343]],
    jupiter: [[5.202887, -0.00011607], [0.04838624, -0.00013253], [1.30439695, -0.00183714], [34.39644051, 3034.74612775], [14.72847983, 0.21252668], [100.47390909, 0.20469106]],
    saturn:  [[9.53667594, -0.0012506], [0.05386179, -0.00050991], [2.48599187, 0.00193609], [49.95424423, 1222.49362201], [92.59887831, -0.41897216], [113.66242448, -0.28867794]],
    uranus:  [[19.18916464, -0.00196176], [0.04725744, -0.00004397], [0.77263783, -0.00242939], [313.23810451, 428.48202785], [170.9542763, 0.40805281], [74.01692503, 0.04240589]],
    neptune: [[30.06992276, 0.00026291], [0.00859048, 0.00005105], [1.77004347, 0.00035372], [-55.12002969, 218.45945325], [44.96476227, -0.32241464], [131.78422574, -0.00508664]],
  };
  const BODIES = { mercury: "水星", venus: "金星", mars: "火星", jupiter: "木星", saturn: "土星", uranus: "天王星", neptune: "海王星", moon: "月亮" };
  const EPS0 = rad * 23.43928; // J2000 黃赤交角

  // 日心黃道座標（J2000，AU）
  function helio(name, T) {
    const [a, e2, I, L, w, O] = ELEMENTS[name].map(([v, r]) => v + r * T);
    const M = (((L - w) % 360) + 540) % 360 - 180; // 平近點角，-180~180 度
    const e = e2, Mr = M * rad;
    let E = Mr + e * Math.sin(Mr);
    for (let i = 0; i < 8; i++) E -= (E - e * Math.sin(E) - Mr) / (1 - e * Math.cos(E));
    const xp = a * (Math.cos(E) - e), yp = a * Math.sqrt(1 - e * e) * Math.sin(E);
    const om = (w - O) * rad, Or = O * rad, Ir = I * rad;
    const co = Math.cos(om), so = Math.sin(om), cO = Math.cos(Or), sO = Math.sin(Or), cI = Math.cos(Ir), sI = Math.sin(Ir);
    return [
      (co * cO - so * sO * cI) * xp + (-so * cO - co * sO * cI) * yp,
      (co * sO + so * cO * cI) * xp + (-so * sO + co * cO * cI) * yp,
      so * sI * xp + co * sI * yp,
    ];
  }

  // 行星的地心赤經赤緯（J2000，弧度）
  function planetRaDecJ2000(name, ms) {
    const T = toDays(ms) / 36525;
    const p = helio(name, T), g = helio("earth", T);
    const x = p[0] - g[0], y0 = p[1] - g[1], z0 = p[2] - g[2];
    const y = y0 * Math.cos(EPS0) - z0 * Math.sin(EPS0);
    const z = y0 * Math.sin(EPS0) + z0 * Math.cos(EPS0);
    return { ra: (Math.atan2(y, x) + 2 * Math.PI) % (2 * Math.PI), dec: Math.atan2(z, Math.hypot(x, y)), dist: Math.hypot(x, y0, z0) };
  }

  // 歲差：J2000 → 觀測日期（Meeus 21.4）
  function precess(ra, dec, ms) {
    const T = toDays(ms) / 36525;
    const as = rad / 3600;
    const zeta = (2306.2181 * T + 0.30188 * T * T + 0.017998 * T ** 3) * as;
    const z = (2306.2181 * T + 1.09468 * T * T + 0.018203 * T ** 3) * as;
    const th = (2004.3109 * T - 0.42665 * T * T - 0.041833 * T ** 3) * as;
    const A = Math.cos(dec) * Math.sin(ra + zeta);
    const B = Math.cos(th) * Math.cos(dec) * Math.cos(ra + zeta) - Math.sin(th) * Math.sin(dec);
    const C = Math.sin(th) * Math.cos(dec) * Math.cos(ra + zeta) + Math.cos(th) * Math.sin(dec);
    return { ra: (Math.atan2(A, B) + z + 2 * Math.PI) % (2 * Math.PI), dec: Math.asin(C) };
  }

  // 當日赤經赤緯（弧度）→ 高度角、方位角（度，方位由北起順時針）。未計大氣折射。
  function equatorialToHorizontal(ra, dec, ms, lat, lon) {
    const d = toDays(ms), T = d / 36525;
    const gmst = rad * (280.46061837 + 360.98564736629 * d + 0.000387933 * T * T);
    const H = gmst + rad * lon - ra;
    const phi = rad * lat;
    return { alt: altitude(H, phi, dec) / rad, az: azimuth(H, phi, dec) };
  }

  // 月亮的當日地心赤經赤緯（Meeus 第 47 章的主要項，誤差約 0.1°）
  function moonPrecise(ms) {
    const T = toDays(ms) / 36525;
    const Lp = 218.3164477 + 481267.88123421 * T;
    const D = rad * (297.8501921 + 445267.1114034 * T);
    const M = rad * (357.5291092 + 35999.0502909 * T);
    const Mp = rad * (134.9633964 + 477198.8675055 * T);
    const F = rad * (93.272095 + 483202.0175233 * T);
    const S = Math.sin, C = Math.cos;
    const lonDeg = Lp + 6.288774 * S(Mp) + 1.274027 * S(2 * D - Mp) + 0.658314 * S(2 * D) + 0.213618 * S(2 * Mp)
      - 0.185116 * S(M) - 0.114332 * S(2 * F) + 0.058793 * S(2 * D - 2 * Mp) + 0.057066 * S(2 * D - M - Mp)
      + 0.053322 * S(2 * D + Mp) + 0.045758 * S(2 * D - M) - 0.040923 * S(M - Mp) - 0.03472 * S(D) - 0.030383 * S(M + Mp);
    const latDeg = 5.128122 * S(F) + 0.280602 * S(Mp + F) + 0.277693 * S(Mp - F) + 0.173237 * S(2 * D - F)
      + 0.055413 * S(2 * D - Mp + F) + 0.046271 * S(2 * D - Mp - F);
    const dist = 385000.56 - 20905.355 * C(Mp) - 3699.111 * C(2 * D - Mp) - 2955.968 * C(2 * D) - 569.925 * C(2 * Mp);
    const l = rad * lonDeg, b = rad * latDeg, eps = rad * (23.4393 - 0.013 * T);
    return {
      ra: (Math.atan2(S(l) * C(eps) - Math.tan(b) * S(eps), C(l)) + 2 * Math.PI) % (2 * Math.PI),
      dec: Math.asin(S(b) * C(eps) + C(b) * S(eps) * S(l)),
      dist,
    };
  }

  // "5:35:17.3"、"5h35m17s"、"5 35 17" 或小數；回傳數值，無法解析回傳 NaN
  function parseSexagesimal(str) {
    const s = String(str ?? "").trim();
    if (!s) return NaN;
    const neg = /^-/.test(s);
    const parts = s.replace(/^[+-]/, "").split(/[^\d.]+/).filter(Boolean).map(Number);
    if (!parts.length || parts.length > 3 || parts.some((v) => !Number.isFinite(v))) return NaN;
    const v = parts[0] + (parts[1] || 0) / 60 + (parts[2] || 0) / 3600;
    return neg ? -v : v;
  }
  const parseRA = (s) => { const v = parseSexagesimal(s); return v >= 0 && v < 24 ? v : NaN; };   // 時
  const parseDec = (s) => { const v = parseSexagesimal(s); return v >= -90 && v <= 90 ? v : NaN; }; // 度

  // target：{type:"altaz", az, el} | {type:"radec", ra(時), dec(度), epoch:"J2000"|"date"} | {type:"planet", body}
  function targetPosition(target, ms, lat, lon) {
    if (!target) return null;
    if (target.type === "altaz") return { alt: Number(target.el), az: Number(target.az) };
    if (target.type === "planet" && target.body === "moon") {
      const m = moonPrecise(ms);
      const p = equatorialToHorizontal(m.ra, m.dec, ms, lat, lon);
      // 月亮離地球近，要扣掉視差（約 1°）
      return { alt: p.alt - Math.asin((6378 / m.dist) * Math.cos(p.alt * rad)) / rad, az: p.az, ra: m.ra / rad / 15, dec: m.dec / rad };
    }
    let ra, dec;
    if (target.type === "planet") {
      if (!ELEMENTS[target.body] || target.body === "earth") return null;
      ({ ra, dec } = planetRaDecJ2000(target.body, ms));
      ({ ra, dec } = precess(ra, dec, ms));
    } else if (target.type === "radec" || (target.type === "horizons" && target.ra !== undefined)) {
      // horizons：GitHub Actions 向 JPL Horizons 查到的測站視角 J2000 座標
      ra = Number(target.ra) * 15 * rad;
      dec = Number(target.dec) * rad;
      if (!Number.isFinite(ra) || !Number.isFinite(dec)) return null;
      if (target.epoch !== "date") ({ ra, dec } = precess(ra, dec, ms));
    } else return null;
    return { ...equatorialToHorizontal(ra, dec, ms, lat, lon), ra: ra / rad / 15, dec: dec / rad };
  }

  // ---------- 行星衝 ----------
  // 地心黃經（J2000 黃道，度）。太陽的地心黃經 = 地球日心黃經 + 180°。
  function geoEclLon(name, ms) {
    const T = toDays(ms) / 36525;
    const g = helio("earth", T);
    const p = name === "sun" ? [0, 0, 0] : helio(name, T);
    return ((Math.atan2(p[1] - g[1], p[0] - g[0]) / rad) + 360) % 360;
  }
  const wrap180 = (x) => ((((x + 180) % 360) + 360) % 360) - 180;

  // 外行星在 [startMs, endMs) 之間的衝（行星與太陽地心黃經相差 180°）的時刻
  const OUTER = ["mars", "jupiter", "saturn", "uranus", "neptune"];
  function oppositions(name, startMs, endMs) {
    if (!OUTER.includes(name)) return [];
    const f = (ms) => wrap180(geoEclLon(name, ms) - geoEclLon("sun", ms) - 180);
    const out = [];
    const step = dayMs;
    let t0 = startMs, f0 = f(t0);
    for (let t1 = startMs + step; t1 <= endMs; t1 += step) {
      const f1 = f(t1);
      // 衝的前後行星逆行、太陽順行，差值由正變負；排除 ±180 的跳點
      if (f0 > 0 && f1 <= 0 && f0 - f1 < 90) {
        let a = t0, b = t1;
        for (let i = 0; i < 40; i++) { const m = (a + b) / 2; if (f(m) > 0) a = m; else b = m; }
        const ms = (a + b) / 2;
        out.push({ body: name, ms, dist: planetRaDecJ2000(name, ms).dist });
      }
      t0 = t1; f0 = f1;
    }
    return out;
  }

  // ---------- 流星雨 ----------
  // 主要流星雨：極大期的太陽黃經 lam（J2000 分點，度）、極大時的輻射點 ra（時）/dec（度，J2000）、
  // 每小時天頂流星數 zhr、流星速度 v（km/s）。數值取自國際流星組織（IMO）流星雨年曆與
  // IAU 流星資料中心的近似值；極大期時刻本身就有數小時的不確定度，ZHR 每年也會變。
  // major：在管理頁預設勾選。
  const SHOWERS = [
    { code: "QUA", name: "象限儀座流星雨", lam: 283.15, ra: 15.33, dec: 49, zhr: 80, v: 41, major: true },
    { code: "LYR", name: "天琴座流星雨", lam: 32.32, ra: 18.07, dec: 34, zhr: 18, v: 49, major: true },
    { code: "ETA", name: "寶瓶座η流星雨", lam: 45.5, ra: 22.53, dec: -1, zhr: 50, v: 66, major: true },
    { code: "SDA", name: "南寶瓶座δ流星雨", lam: 127, ra: 22.67, dec: -16, zhr: 25, v: 41 },
    { code: "CAP", name: "摩羯座α流星雨", lam: 127, ra: 20.47, dec: -10, zhr: 5, v: 23 },
    { code: "PER", name: "英仙座流星雨", lam: 140.0, ra: 3.2, dec: 58, zhr: 100, v: 59, major: true },
    { code: "DRA", name: "天龍座流星雨", lam: 195.4, ra: 17.47, dec: 54, zhr: 10, v: 20 },
    { code: "STA", name: "南金牛座流星雨", lam: 197, ra: 2.13, dec: 9, zhr: 5, v: 27 },
    { code: "ORI", name: "獵戶座流星雨", lam: 208, ra: 6.33, dec: 16, zhr: 20, v: 66, major: true },
    { code: "NTA", name: "北金牛座流星雨", lam: 230, ra: 3.87, dec: 22, zhr: 5, v: 29 },
    { code: "LEO", name: "獅子座流星雨", lam: 235.27, ra: 10.13, dec: 22, zhr: 15, v: 71, major: true },
    { code: "GEM", name: "雙子座流星雨", lam: 262.2, ra: 7.47, dec: 33, zhr: 150, v: 35, major: true },
    { code: "URS", name: "小熊座流星雨", lam: 270.7, ra: 14.47, dec: 76, zhr: 10, v: 33 },
  ];

  // 太陽黃經（J2000 分點）在 [startMs, endMs) 之間經過 lam 的時刻
  function solarLongitudeTimes(lam, startMs, endMs) {
    const f = (ms) => wrap180(geoEclLon("sun", ms) - lam);
    const out = [];
    let t0 = startMs, f0 = f(t0);
    for (let t1 = startMs + dayMs; t1 <= endMs; t1 += dayMs) {
      const f1 = f(t1);
      if (f0 < 0 && f1 >= 0 && f1 - f0 < 90) {
        let a = t0, b = t1;
        for (let i = 0; i < 40; i++) { const m = (a + b) / 2; if (f(m) < 0) a = m; else b = m; }
        out.push((a + b) / 2);
      }
      t0 = t1; f0 = f1;
    }
    return out;
  }

  // nightMidMs（當地午夜）前後 halfHours 小時內、太陽低於 sunMax 度時，目標高度最高的時刻
  function bestDarkTime(target, nightMidMs, lat, lon, sunMax = -12, halfHours = 7) {
    let best = null;
    for (let t = nightMidMs - halfHours * 3600e3; t <= nightMidMs + halfHours * 3600e3; t += 600e3) {
      if (sunAltitude(t, lat, lon) >= sunMax) continue;
      const p = targetPosition(target, t, lat, lon);
      if (p && (!best || p.alt > best.alt)) best = { ms: t, alt: p.alt, az: p.az };
    }
    if (!best) return null;
    // 細修到整分鐘（仍須在天黑的時段內）
    const m0 = best.ms;
    for (let t = m0 - 600e3; t <= m0 + 600e3; t += 60e3) {
      if (Math.abs(t - nightMidMs) > halfHours * 3600e3 || sunAltitude(t, lat, lon) >= sunMax) continue;
      const p = targetPosition(target, t, lat, lon);
      if (p && p.alt > best.alt) best = { ms: t, alt: p.alt, az: p.az };
    }
    return best;
  }

  // 在 aroundMs 前後 halfHours 小時內，目標高度最高的時刻（上中天）
  function bestTime(target, aroundMs, lat, lon, halfHours = 12) {
    let best = null;
    for (let t = aroundMs - halfHours * 3600e3; t <= aroundMs + halfHours * 3600e3; t += 600e3) {
      const p = targetPosition(target, t, lat, lon);
      if (p && (!best || p.alt > best.alt)) best = { ms: t, alt: p.alt, az: p.az };
    }
    if (!best) return null;
    // 細修到整分鐘
    const m0 = Math.round(best.ms / 60e3) * 60e3;
    best = { ms: m0, ...targetPosition(target, m0, lat, lon) };
    for (let t = m0 - 600e3; t <= m0 + 600e3; t += 60e3) {
      const p = targetPosition(target, t, lat, lon);
      if (p.alt > best.alt) best = { ms: t, alt: p.alt, az: p.az };
    }
    return best;
  }

  global.Astro = {
    sunAltitude, moonAltitude, moonIllumination, sunPosition, moonPosition, separation,
    BODIES, planetRaDecJ2000, precess, equatorialToHorizontal, parseRA, parseDec, targetPosition,
    OUTER, oppositions, bestTime, SHOWERS, solarLongitudeTimes, bestDarkTime,
  };
})(window);
