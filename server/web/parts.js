// Hikes that cover more than one trail: the hike's track split into parts, each a saved
// trail or a typed name ("Witches Trail"), and the hike named from them
// ("Lake Hodges Overlook via Del Dios Highland Preserve").
// Shared by the phone app and the server web page. Needs Geo, TileMap and Trim (for segments).
(function () {
  const COLORS = ["#1971c2", "#e8590c", "#2b8a3e", "#9c36b5", "#c2255c", "#0c8599", "#f08c00", "#5c940d"];

  // parts: [{from, trailId, name}] sorted by `from` (index into hike.track); always starts at 0
  function list(h) {
    const n = (h.track || []).length;
    const ps = (h.parts || []).filter((p) => p && p.from >= 0 && (n === 0 || p.from < n)).map((p) => ({ from: p.from | 0, trailId: p.trailId || null, name: p.name || "" }));
    ps.sort((a, b) => a.from - b.from);
    if (!ps.length || ps[0].from !== 0) ps.unshift({ from: 0, trailId: h.trailId || null, name: ps.length ? "" : h.trailId ? "" : h.name && !/^Hike\b/.test(h.name) ? h.name : "" });
    // drop parts that start at the same point
    return ps.filter((p, i) => i === 0 || p.from > ps[i - 1].from);
  }

  const label = (p, trailById) => (p.trailId && trailById(p.trailId) ? trailById(p.trailId).name : p.name || "");

  // "C via A", "C via A & B", "D via A, B & C"
  function autoName(parts, trailById) {
    const names = [];
    for (const p of parts) { const l = label(p, trailById).trim(); if (l && names[names.length - 1] !== l) names.push(l); }
    if (!names.length) return "";
    if (names.length === 1) return names[0];
    const last = names[names.length - 1];
    const rest = [...new Set(names.slice(0, -1).filter((x) => x !== last))];
    if (!rest.length) return last;
    const via = rest.length === 1 ? rest[0] : rest.slice(0, -1).join(", ") + " & " + rest[rest.length - 1];
    return `${last} via ${via}`;
  }

  function trailIds(h) {
    const ids = new Set();
    if (h.trailId) ids.add(h.trailId);
    for (const id of h.trailIds || []) if (id) ids.add(id);
    for (const p of h.parts || []) if (p.trailId) ids.add(p.trailId);
    for (const id of h.alsoOn || []) if (id) ids.add(id);
    return [...ids];
  }
  const onTrail = (h, id) => !!id && (h.trailId === id || (h.trailIds || []).includes(id) || (h.alsoOn || []).includes(id) || (h.parts || []).some((p) => p.trailId === id));
  const multi = (h) => (h.parts || []).length > 1;

  // what to call the hike in lists and titles
  function title(h, trailById) {
    if (multi(h) || h.nameCustom) return h.name || "Hike";
    const t = h.trailId ? trailById(h.trailId) : null;
    return t ? t.name : h.name || "Hike";
  }

  // the part (and trail) the hiker was on at time `t`
  function partAt(h, t) {
    const ps = list(h), tr = h.track || [];
    let cur = ps[0];
    for (const p of ps) if (tr[p.from] && tr[p.from][3] && tr[p.from][3] <= t) cur = p;
    return cur;
  }
  const trailAt = (h, t) => { const p = partAt(h, t); return (p && p.trailId) || h.trailId || null; };

  // index ranges [from, to] for each part
  function ranges(h, ps = list(h)) {
    const n = (h.track || []).length;
    return ps.map((p, i) => [p.from, i + 1 < ps.length ? ps[i + 1].from : n - 1]);
  }

  function partStats(h, ps = list(h)) {
    const tr = h.track || [];
    const br = new Set(h.breaks || []);
    return ranges(h, ps).map(([a, b]) => {
      let d = 0;
      for (let i = a + 1; i <= b; i++) if (!br.has(i)) d += Geo.dist(tr[i - 1], tr[i]);
      const ms = tr[a] && tr[b] && tr[a][3] && tr[b][3] ? tr[b][3] - tr[a][3] : 0;
      return { distanceM: d, ms };
    });
  }

  // Saved trail whose path the stretch [a, b] follows most closely (null if none is close)
  function guessTrail(track, a, b, trails) {
    if (!track || b <= a) return null;
    const step = Math.max(1, Math.floor((b - a) / 30));
    const sample = [];
    for (let i = a; i <= b; i += step) sample.push(track[i]);
    let s = 90, w = 180, n = -90, e = -180;
    for (const p of sample) { s = Math.min(s, p[0]); n = Math.max(n, p[0]); w = Math.min(w, p[1]); e = Math.max(e, p[1]); }
    const pad = 0.01;
    let best = null;
    for (const t of trails) {
      const r = t.route;
      if (!r || r.length < 2) continue;
      if (!r.some((q) => q[0] > s - pad && q[0] < n + pad && q[1] > w - pad && q[1] < e + pad)) continue;
      let hits = 0;
      for (const p of sample) {
        for (const q of r) { if (Math.abs(q[0] - p[0]) < 0.001 && Math.abs(q[1] - p[1]) < 0.0012 && Geo.dist(p, q) < 75) { hits++; break; } }
      }
      const score = hits / sample.length;
      if (score >= 0.4 && (!best || score > best.score)) best = { id: t.id, score };
    }
    return best ? best.id : null;
  }

  // fields to save on the hike
  function apply(h, parts, trailById, customName) {
    const ps = parts.map((p) => ({ from: p.from, trailId: p.trailId || null, name: p.trailId ? "" : (p.name || "").trim() }));
    const withTrail = ps.filter((p) => p.trailId);
    const auto = autoName(ps, trailById);
    const one = ps.length === 1;
    return {
      parts: one ? null : ps,
      trailIds: [...new Set([...withTrail.map((p) => p.trailId), ...(h.alsoOn || [])])],
      trailId: withTrail.length ? withTrail[withTrail.length - 1].trailId : null,
      name: (customName && customName.trim()) || auto || h.name || "Hike",
      nameCustom: !!(customName && customName.trim() && customName.trim() !== auto),
    };
  }

  // the hike's track as a trail path (pieces joined), for "Save as new trail"
  function asRoute(h) {
    return (h.track || []).map((p) => [p[0], p[1], p[2] ?? null]);
  }

  // ---------------------------------------------------------------- editor
  const STYLE = `
.tk-parts{display:flex;flex-direction:column;height:100%;background:var(--bg);color:var(--text)}
.tk-parts .tk-pmap{flex:1;min-height:200px;position:relative;background:var(--mapbg)}
.tk-parts .tk-ppanel{background:var(--card);border-top:1px solid var(--line);padding:10px 12px calc(10px + env(safe-area-inset-bottom,0px));max-height:64%;overflow:auto}
.tk-parts .tk-pinner{max-width:880px;margin:0 auto}
.tk-parts .tk-lbl{font-size:12px;color:var(--muted);margin:2px 0 4px;text-transform:uppercase;letter-spacing:.03em}
.tk-parts .tk-name{display:flex;gap:6px;align-items:center;margin-bottom:8px}
.tk-parts .tk-name input{flex:1;padding:9px 10px;border:1px solid var(--line);border-radius:8px;background:var(--input);color:var(--text);font-weight:600;font-size:15px}
.tk-parts .tk-name button{border:0;background:none;color:var(--link);font-weight:600;font-size:13px;cursor:pointer;white-space:nowrap}
.tk-parts .tk-hint{font-size:13px;color:var(--muted);margin:2px 0 8px}
.tk-parts canvas.tk-pbar{width:100%;height:52px;display:block;touch-action:none;cursor:pointer;border-radius:8px}
.tk-parts .tk-cur{display:flex;justify-content:space-between;align-items:center;gap:8px;margin:6px 0 10px;font-size:13px;color:var(--muted)}
.tk-parts .tk-cur button{border:0;border-radius:9px;padding:9px 12px;font-weight:600;font-size:14px;cursor:pointer;background:var(--green2);color:var(--on-primary)}
.tk-parts .tk-cur button:disabled{opacity:.45;cursor:default}
.tk-parts .tk-part{border:1px solid var(--line);border-radius:10px;padding:8px 10px;margin:6px 0;background:var(--card)}
.tk-parts .tk-ph{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--muted)}
.tk-parts .tk-ph i{width:14px;height:14px;border-radius:4px;flex:0 0 auto}
.tk-parts .tk-ph b{color:var(--text)}
.tk-parts .tk-ph span{flex:1}
.tk-parts .tk-ph button{border:0;background:none;color:var(--danger);font-weight:600;cursor:pointer;font-size:13px}
.tk-parts select,.tk-parts .tk-custom{width:100%;margin-top:6px;padding:8px 9px;border:1px solid var(--line);border-radius:8px;background:var(--input);color:var(--text);font-size:14px}
.tk-parts .tk-row{display:flex;gap:8px;margin-top:10px}
.tk-parts .tk-row button{flex:1;border:0;border-radius:10px;padding:10px;font-weight:600;font-size:14px;cursor:pointer;background:var(--surface2);color:var(--text)}
.tk-parts .tk-row button.tk-pri{background:var(--green2);color:var(--on-primary)}`;
  function injectCss() {
    if (document.getElementById("tk-parts-css")) return;
    const s = document.createElement("style");
    s.id = "tk-parts-css";
    s.textContent = STYLE;
    document.head.appendChild(s);
  }
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const headOf = (t) => (t.location ? [t.location.lat, t.location.lon] : t.route && t.route.length ? t.route[0] : null);

  // opts: {makeMap(el), fmt, trails, trailById, onSave(fields), onCancel()}
  function editor(el, h, opts) {
    injectCss();
    const { fmt, trailById } = opts;
    const trails = opts.trails.filter((t) => !t.deleted);
    const track = h.track || [];
    const n = track.length;
    let parts = list(h);
    let cursor = Math.round((n - 1) / 2);
    let moved = false;
    let custom = h.nameCustom ? h.name : "";
    const timeAt = (i) => (track[i] && track[i][3] ? fmt.time(track[i][3]) : `point ${i}`);

    el.innerHTML = `<div class="tk-parts">
      <div class="tk-pmap" id="tkPMap"></div>
      <div class="tk-ppanel"><div class="tk-pinner">
        <div class="tk-lbl">Hike name</div>
        <div class="tk-name"><input id="tkPName" maxlength="80"><button id="tkPAuto" hidden>Use automatic name</button></div>
        <div class="tk-hint">Drag the marker on the bar to where you switched trails, then tap <b>Start a new part here</b>.</div>
        <canvas class="tk-pbar" id="tkPBar"></canvas>
        <div class="tk-cur"><span id="tkPCur"></span><button id="tkPSplit">Start a new part here</button></div>
        <div id="tkPList"></div>
        <div class="tk-row"><button id="tkPCancel">Cancel</button><button class="tk-pri" id="tkPSave">Save</button></div>
      </div></div></div>`;
    const $ = (s) => el.querySelector(s);
    const map = opts.makeMap($("#tkPMap"));
    if (n > 1) map.fit(track, 40);

    const partIndexAt = (i) => { let k = 0; parts.forEach((p, j) => { if (p.from <= i) k = j; }); return k; };
    const color = (k) => COLORS[k % COLORS.length];

    function drawMap() {
      const lines = [];
      const rs = ranges(h, parts);
      const br = new Set(h.breaks || []);
      rs.forEach(([a, b], k) => {
        let run = [];
        for (let i = a; i <= b; i++) {
          if (br.has(i) && run.length) { if (run.length > 1) lines.push({ points: run, color: color(k), width: 5 }); run = []; }
          run.push(track[i]);
        }
        if (run.length > 1) lines.push({ points: run, color: color(k), width: 5 });
      });
      map.lines = lines;
      map.markers = parts.map((p, k) => ({ lat: track[p.from][0], lon: track[p.from][1], label: String(k + 1), color: color(k) }));
      if (moved) map.markers.push({ type: "me", lat: track[cursor][0], lon: track[cursor][1] });
      map.draw();
    }

    const bar = $("#tkPBar");
    const PAD = 12;
    const xOf = (i) => PAD + (i / Math.max(1, n - 1)) * (bar.clientWidth - 2 * PAD);
    const iOf = (x) => Math.max(0, Math.min(n - 1, Math.round(((x - PAD) / Math.max(1, bar.clientWidth - 2 * PAD)) * (n - 1))));
    function drawBar() {
      const dpr = window.devicePixelRatio || 1;
      const w = bar.clientWidth, ht = bar.clientHeight;
      if (bar.width !== Math.round(w * dpr)) { bar.width = Math.round(w * dpr); bar.height = Math.round(ht * dpr); }
      const g = bar.getContext("2d");
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, w, ht);
      g.fillStyle = getComputedStyle(el).getPropertyValue("--surface2") || "#eee";
      g.fillRect(0, 0, w, ht);
      ranges(h, parts).forEach(([a, b], k) => {
        g.fillStyle = color(k);
        g.fillRect(xOf(a), ht / 2 - 7, Math.max(2, xOf(b) - xOf(a)), 14);
      });
      g.font = "bold 10px system-ui,sans-serif";
      g.textAlign = "center";
      g.textBaseline = "middle";
      parts.forEach((p, k) => {
        const x = xOf(p.from);
        g.fillStyle = color(k);
        g.beginPath(); g.arc(Math.max(9, x), ht / 2, 9, 0, Math.PI * 2); g.fill();
        g.fillStyle = "#fff";
        g.fillText(String(k + 1), Math.max(9, x), ht / 2 + 0.5);
      });
      // cursor
      const xc = xOf(cursor);
      g.fillStyle = getComputedStyle(el).getPropertyValue("--text") || "#111";
      g.fillRect(xc - 1.5, 4, 3, ht - 8);
      g.beginPath(); g.moveTo(xc - 8, 2); g.lineTo(xc + 8, 2); g.lineTo(xc, 12); g.closePath(); g.fill();
    }
    let drag = false;
    bar.addEventListener("pointerdown", (e) => { drag = true; bar.setPointerCapture(e.pointerId); mv(e); });
    bar.addEventListener("pointermove", (e) => { if (drag) mv(e); });
    bar.addEventListener("pointerup", () => (drag = false));
    bar.addEventListener("pointercancel", () => (drag = false));
    function mv(e) {
      const r = bar.getBoundingClientRect();
      cursor = iOf(e.clientX - r.left);
      moved = true;
      light();
    }

    function trailOptions(p, k) {
      const at = track[p.from];
      const ranked = trails.map((t) => { const hd = headOf(t); return { t, d: at && hd ? Geo.dist(at, hd) : null }; })
        .sort((x, y) => (x.d ?? Infinity) - (y.d ?? Infinity) || x.t.name.localeCompare(y.t.name));
      const isCustom = !p.trailId;
      return `<select data-sel="${k}">
        <option value="__custom" ${isCustom ? "selected" : ""}>&#9998; Type a name…</option>
        ${ranked.map(({ t, d }) => `<option value="${esc(t.id)}" ${p.trailId === t.id ? "selected" : ""}>${esc(t.name)}${d != null ? ` (${fmt.dist(d)} away)` : ""}</option>`).join("")}
      </select>${isCustom ? `<input class="tk-custom" data-custom="${k}" placeholder="Name for this part, e.g. Witches Trail" value="${esc(p.name)}" maxlength="60">` : ""}`;
    }

    function listHtml() {
      const st = partStats(h, parts);
      return parts.map((p, k) => `<div class="tk-part">
        <div class="tk-ph"><i style="background:${color(k)}"></i><span><b>Part ${k + 1}</b> · from ${timeAt(p.from)} · ${fmt.dist(st[k].distanceM)}${st[k].ms ? ` · ${fmt.dur(st[k].ms)}` : ""}</span>${k > 0 ? `<button data-rm="${k}">Remove</button>` : ""}</div>
        ${trailOptions(p, k)}</div>`).join("");
    }

    function autoNow() { return autoName(parts, trailById); }
    function syncName() {
      const inp = $("#tkPName");
      if (document.activeElement !== inp) inp.value = custom || autoNow() || h.name || "";
      inp.placeholder = autoNow() || "Hike name";
      $("#tkPAuto").hidden = !custom;
    }
    function light() {
      drawBar();
      drawMap();
      const k = partIndexAt(cursor);
      const atStart = parts.some((p) => p.from === cursor) || cursor === 0 || cursor >= n - 1;
      $("#tkPCur").innerHTML = moved ? `Marker at <b>${timeAt(cursor)}</b> (in part ${k + 1})` : "Drag the marker on the bar";
      $("#tkPSplit").disabled = !moved || atStart;
    }
    function full() {
      light();
      $("#tkPList").innerHTML = listHtml();
      syncName();
      el.querySelectorAll("[data-rm]").forEach((b) => (b.onclick = () => { parts.splice(+b.dataset.rm, 1); full(); }));
      el.querySelectorAll("[data-sel]").forEach((s) => (s.onchange = () => {
        const p = parts[+s.dataset.sel];
        if (s.value === "__custom") { p.trailId = null; } else { p.trailId = s.value; p.name = ""; }
        full();
        if (s.value === "__custom") { const c = el.querySelector(`[data-custom="${s.dataset.sel}"]`); if (c) c.focus(); }
      }));
      el.querySelectorAll("[data-custom]").forEach((c) => (c.oninput = () => { parts[+c.dataset.custom].name = c.value; syncName(); }));
    }
    $("#tkPSplit").onclick = () => {
      const k = partIndexAt(cursor);
      const end = k + 1 < parts.length ? parts[k + 1].from - 1 : n - 1;
      const guess = guessTrail(track, cursor, end, trails);
      parts.splice(k + 1, 0, { from: cursor, trailId: guess, name: "" });
      // the part before may now follow a different trail: guess again if it had none
      const prev = parts[k];
      if (!prev.trailId && !prev.name) prev.trailId = guessTrail(track, prev.from, cursor, trails);
      moved = false;
      full();
    };
    $("#tkPName").oninput = () => { const v = $("#tkPName").value; custom = v.trim() && v.trim() !== autoNow() ? v : ""; $("#tkPAuto").hidden = !custom; };
    $("#tkPAuto").onclick = () => { custom = ""; $("#tkPName").value = autoNow(); $("#tkPAuto").hidden = true; };
    $("#tkPCancel").onclick = () => opts.onCancel && opts.onCancel();
    $("#tkPSave").onclick = () => opts.onSave(apply(h, parts, trailById, custom));
    const ro = new ResizeObserver(() => drawBar());
    ro.observe(bar);
    full();
    // frame the whole hike once the panel has its final size
    requestAnimationFrame(() => { if (n > 1) { map.resize && map.resize(); map.fit(track, 40); drawMap(); } });
    return () => { ro.disconnect(); if (map.destroy) map.destroy(); };
  }

  // The watch photo-spot mark a photo belongs to: the nearest mark in time, within 5 minutes
  const MARK_WINDOW = 5 * 60e3;
  function markFor(h, t) {
    if (!h || !h.marks || !t) return null;
    let best = null, bd = MARK_WINDOW;
    for (const m of h.marks) { const d = Math.abs(m[0] - t); if (d <= bd) { bd = d; best = m; } }
    return best;
  }

  // Photo spots live in h.marks as [time, lat, lon] (marked on the watch, gold pins) or
  // [time, lat, lon, "a"] (added afterwards from a photo's GPS or by hand, blue pins).
  const SPOT_COLORS = { watch: "#f59f00", added: "#1c7ed6" };
  const isAdded = (m) => !!(m && m[3]);
  const spotColor = (m) => (isAdded(m) ? SPOT_COLORS.added : SPOT_COLORS.watch);

  // The spot a photo belongs to: one it was put on by hand, else the nearest in time (5 min)
  function spotOf(h, p) {
    if (!h || !p) return null;
    if (p.spotT && h.marks) { const m = h.marks.find((k) => k[0] === p.spotT); if (m) return m; }
    return markFor(h, p.takenAt);
  }

  // Did this photo's position come from its own GPS (not copied from a spot or the track)?
  function ownGps(h, p) {
    if (p.gps != null) return !!p.gps;
    if (p.lat == null || p.spotT) return false;
    if (h) {
      const mk = markFor(h, p.takenAt);
      if (mk && Math.abs(mk[1] - p.lat) < 1e-7 && Math.abs(mk[2] - p.lon) < 1e-7) return false;
      const pos = h.track && h.track.length > 1 && window.Geo ? Geo.positionAt(h.track, p.takenAt) : null;
      if (pos && Geo.dist(pos, [p.lat, p.lon]) < 0.5) return false;
    }
    return true;
  }

  // A photo with its own GPS, linked to hike h, gets a blue photo spot where it was taken,
  // unless the watch marked a spot within 5 minutes (the photo joins that one), an added
  // spot is already right there, or the person removed a spot at that time. True if h changed.
  function autoSpot(h, p) {
    if (!h || !p || !p.takenAt || p.lat == null || p.spotT || !ownGps(h, p)) return false;
    const t0 = h.startedAt || 0, t1 = h.endedAt || Infinity;
    if (p.takenAt < t0 - MARK_WINDOW || p.takenAt > t1 + MARK_WINDOW) return false;
    if ((h.spotsRemoved || []).some((t) => Math.abs(t - p.takenAt) < 1000)) return false;
    const marks = h.marks || [];
    if (marks.some((m) => !isAdded(m) && Math.abs(m[0] - p.takenAt) <= MARK_WINDOW)) return false;
    if (marks.some((m) => isAdded(m) && Math.abs(m[0] - p.takenAt) <= MARK_WINDOW && window.Geo && Geo.dist([m[1], m[2]], [p.lat, p.lon]) < 40)) return false;
    h.marks = [...marks, [p.takenAt, p.lat, p.lon, "a"]].sort((a, b) => a[0] - b[0]);
    return true;
  }

  // Nearest track point to a tapped spot (for adding a photo spot by hand): {i, pt} or null
  function nearestTrackPoint(h, ll, maxM = 120) {
    if (!h || !h.track || !h.track.length || !window.Geo) return null;
    let best = -1, bd = maxM;
    for (let i = 0; i < h.track.length; i++) { const d = Geo.dist(h.track[i], ll); if (d < bd) { bd = d; best = i; } }
    return best < 0 ? null : { i: best, pt: h.track[best] };
  }

  function addSpot(h, pt) {
    const t = pt[3] || h.startedAt || Date.now();
    if ((h.marks || []).some((m) => m[0] === t)) return null;
    const m = [t, pt[0], pt[1], "a"];
    h.marks = [...(h.marks || []), m].sort((a, b) => a[0] - b[0]);
    return m;
  }

  function removeSpot(h, m) {
    h.marks = (h.marks || []).filter((k) => k !== m && k[0] !== m[0]);
    h.spotsRemoved = [...new Set([...(h.spotsRemoved || []), m[0]])];
  }

  window.Parts = { markFor, spotOf, ownGps, autoSpot, nearestTrackPoint, addSpot, removeSpot, isAdded, spotColor, SPOT_COLORS, COLORS, list, label, autoName, trailIds, onTrail, multi, title, partAt, trailAt, ranges, partStats, guessTrail, apply, asRoute, editor };
})();
