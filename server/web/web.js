// TrailKeeper web interface (served by the home server)
(function () {
  "use strict";
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmt = Geo.fmt;
  const D = { trails: [], hikes: [], photos: [], byTrail: {}, byHike: {} };
  let layer = "topo";
  let showHikes = false;
  let highlight = new Set();

  // ------------------------------------------------------------------ data
  async function load() {
    const r = await fetch("/api/sync/pull?since=0");
    const j = await r.json();
    D.trails = j.trails.filter((t) => !t.deleted).sort((a, b) => a.name.localeCompare(b.name));
    D.hikes = j.hikes.filter((h) => !h.deleted).sort((a, b) => b.startedAt - a.startedAt);
    D.photos = j.photos.filter((p) => !p.deleted && p.onServer).sort((a, b) => (a.takenAt || 0) - (b.takenAt || 0));
    D.byTrail = {}; D.byHike = {};
    for (const p of D.photos) {
      const hike = p.hikeId ? hikeById(p.hikeId) : null;
      const tid = p.trailId || (hike && hike.trailId) || "";
      (D.byTrail[tid] = D.byTrail[tid] || []).push(p);
      if (p.hikeId) (D.byHike[p.hikeId] = D.byHike[p.hikeId] || []).push(p);
    }
    $("#counts").textContent = `${D.trails.length} trails · ${D.hikes.length} hikes · ${D.photos.length} photos`;
  }
  const trailById = (id) => D.trails.find((t) => t.id === id);
  // Trails with no trailhead, parking or road nearby are hidden unless you choose to show them;
  // each has a "via" trail that includes the way in.
  let showStranded = localStorage.getItem("tk.showStranded") === "1";
  const shownTrails = () => (showStranded ? D.trails : D.trails.filter((t) => !t.stranded));
  const hikeById = (id) => D.hikes.find((h) => h.id === id);
  const head = (t) => (t.location ? [t.location.lat, t.location.lon] : t.route && t.route.length ? [t.route[0][0], t.route[0][1]] : null);
  const hikedSet = () => new Set(D.hikes.flatMap((h) => Parts.trailIds(h)));
  const thumb = (p, size) => `/api/photos/${p.id}/thumb${size === "large" ? "?size=large" : ""}`;

  function ratingInfo(t) {
    const r = Object.values(t.ratings || {}).filter((x) => x && x.stars >= 1);
    return { avg: r.length ? r.reduce((n, x) => n + x.stars, 0) / r.length : null, count: r.length, list: r };
  }
  function difficulty(t) {
    if (t.difficulty) return t.difficulty;
    const mi = t.distanceM ? t.distanceM / 1609.344 : null;
    if (mi == null) return null;
    if (t.gainM != null) {
      const score = Math.sqrt(2 * t.gainM * 3.28084 * mi);
      return score < 50 ? "Easy" : score < 100 ? "Moderate" : score < 150 ? "Hard" : "Strenuous";
    }
    return mi < 4 ? "Easy" : mi < 8 ? "Moderate" : mi < 12 ? "Hard" : "Strenuous";
  }
  const lengthLabel = (t) => (t.hikeType === "loop" ? "Loop" : t.hikeType === "out-and-back" ? "Round trip" : "Length");
  function badges(t) {
    const r = ratingInfo(t), d = difficulty(t), n = D.hikes.filter((h) => Parts.onTrail(h, t.id)).length;
    return [
      t.favorite ? `<span class="badge fav">♥</span>` : "",
      r.count ? `<span class="badge star">★ ${r.avg.toFixed(1)}${r.count > 1 ? ` (${r.count})` : ""}</span>` : "",
      d ? `<span class="badge d-${d.toLowerCase()}">${d}</span>` : "",
      n ? `<span class="badge">${n} hike${n > 1 ? "s" : ""}</span>` : "",
      (D.byTrail[t.id] || []).length ? `<span class="badge">${D.byTrail[t.id].length} photos</span>` : "",
    ].join("");
  }

  let toastT;
  function toast(msg, ms = 3000) {
    const t = $("#toast");
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), ms);
  }

  // ------------------------------------------------------------------ map
  const USGS = { topo: "USGSTopo", imagery: "USGSImageryOnly" };
  const map = new TileMap($("#map"), {
    tileUrl: (z, x, y) => `https://basemap.nationalmap.gov/arcgis/rest/services/${USGS[layer]}/MapServer/tile/${z}/${y}/${x}`,
    center: [32.9, -116.9], zoom: 9,
  });
  map.doubleTapZoom = true;
  let focus = null; // {trail} or {hike}
  let shown = [];

  map.beforeDraw = () => {
    const hiked = hikedSet();
    const lines = [];
    if (showHikes) for (const h of D.hikes) for (const seg of Trim.segments(h)) if (seg.length > 1) lines.push({ points: seg, color: "rgba(25,113,194,.55)", width: 2 });
    if (map.zoom >= 12) {
      for (const t of shownTrails()) {
        if (!t.route || t.route.length < 2 || (focus && focus.trail === t)) continue;
        const [x, y] = map.project(t.route[0][0], t.route[0][1]);
        if (x < -400 || y < -400 || x > map.w + 400 || y > map.h + 400) continue;
        lines.push({ points: t.route, color: hiked.has(t.id) ? "rgba(43,138,62,.65)" : "rgba(232,89,12,.65)", width: 3 });
      }
    }
    const markers = [];
    if (focus && focus.trail) {
      const t = focus.trail;
      if (t.route && t.route.length > 1) lines.push({ points: t.route, color: "#d9480f", width: 5 });
      for (const h of D.hikes.filter((x) => Parts.onTrail(x, t.id)).slice(0, 5)) for (const seg of Trim.segments(h)) if (seg.length > 1) lines.push({ points: seg, color: "#1971c2", width: 3 });
      for (const p of D.byTrail[t.id] || []) if (p.lat != null) markers.push({ type: "photo", lat: p.lat, lon: p.lon, pid: p.id });
    }
    if (focus && focus.hike) {
      const h = focus.hike, t = trailById(h.trailId);
      if (t && t.route && t.route.length > 1) lines.push({ points: t.route, color: "#e8590c", width: 4, dash: [10, 8] });
      if (Parts.multi(h)) {
        const br = new Set(h.breaks || []);
        Parts.ranges(h).forEach(([a, b], k) => {
          let run = [];
          const col = Parts.COLORS[k % Parts.COLORS.length];
          for (let i = a; i <= b; i++) {
            if (br.has(i) && run.length) { if (run.length > 1) lines.push({ points: run, color: col, width: 5 }); run = []; }
            run.push(h.track[i]);
          }
          if (run.length > 1) lines.push({ points: run, color: col, width: 5 });
        });
      } else for (const seg of Trim.segments(h)) if (seg.length > 1) lines.push({ points: seg, color: "#1971c2", width: 5 });
      for (const p of D.byHike[h.id] || []) if (p.lat != null) markers.push({ type: "photo", lat: p.lat, lon: p.lon, pid: p.id });
      for (const m of h.marks || []) markers.push({ lat: m[1], lon: m[2], color: Parts.spotColor(m), mark: m });
      if (h.track && h.track.length) markers.push({ lat: h.track[0][0], lon: h.track[0][1], label: "S" });
    }
    // trailhead pins, merged into numbered bubbles when crowded
    const R = 40, groups = [];
    for (const t of shownTrails()) {
      const ll = head(t);
      if (!ll) continue;
      const [x, y] = map.project(ll[0], ll[1]);
      if (x < -60 || y < -60 || x > map.w + 60 || y > map.h + 60) continue;
      const g = groups.find((g) => Math.hypot(g.x - x, g.y - y) < R);
      if (g) { g.items.push({ t, ll }); g.x = (g.x * (g.items.length - 1) + x) / g.items.length; g.y = (g.y * (g.items.length - 1) + y) / g.items.length; }
      else groups.push({ x, y, items: [{ t, ll }] });
    }
    for (const g of groups) {
      if (g.items.length === 1) {
        const { t, ll } = g.items[0];
        const sel = focus && focus.trail === t;
        markers.push({ type: "pin", lat: ll[0], lon: ll[1], id: t.id, selected: sel || highlight.has(t.id),
          color: highlight.has(t.id) ? "#1971c2" : hiked.has(t.id) ? "#2b8a3e" : "#e8590c", name: map.zoom >= 12 || sel ? t.name : null });
      } else {
        const ll = map.unproject(g.x, g.y);
        markers.push({ type: "cluster", lat: ll[0], lon: ll[1], count: g.items.length, members: g.items.map((i) => i.ll), ids: g.items.map((i) => i.t.id) });
      }
    }
    map.lines = lines;
    map.markers = markers;
    shown = markers;
  };

  let spotMode = null; // set while adding a photo spot by hand: (ll) => void
  map.onTap = (ll) => {
    const [px, py] = map.project(ll[0], ll[1]);
    if (spotMode) return spotMode(ll);
    if (photoTap(px, py)) return;
    closePhotoPop();
    closePicker();
    let best = null, bestD = 28;
    for (const m of shown) {
      if (m.type !== "pin" && m.type !== "cluster") continue;
      const [x, y] = map.project(m.lat, m.lon);
      const d = Math.hypot(x - px, (m.type === "pin" ? y - 20 : y) - py);
      if (d < bestD) { bestD = d; best = m; }
    }
    if (!best) return;
    if (best.type === "cluster") showPicker(best.ids);
    else location.hash = `#/trail/${best.id}`;
  };

  // Tapping a number bubble lists its trails in a strip you scroll left to right; click one to
  // open it. (Trails that share a trailhead never separate however far you zoom in.)
  function closePicker() { const o = $("#mapwrap .pick-pop"); if (o) o.remove(); }
  function showPicker(ids) {
    closePicker();
    const hiked = hikedSet();
    const ts = ids.map(trailById).filter(Boolean).sort((a, b) => (a.distanceM || 1e12) - (b.distanceM || 1e12));
    const el = document.createElement("div");
    el.className = "pick-pop card";
    el.innerHTML = `
      <div class="row" style="margin-bottom:6px"><b class="grow">${ts.length} trails here</b><button class="link-btn" data-x title="Close">&#10005;</button></div>
      <div class="pick-strip">${ts.map((t) => `
        <button class="pick-card" data-t="${t.id}">
          <span class="pick-dot" style="background:${hiked.has(t.id) ? "#2b8a3e" : "#e8590c"}"></span>
          <b>${esc(t.name)}</b>
          <span class="small">${t.distanceM ? fmt.dist(t.distanceM) + (t.hikeType === "loop" ? " loop" : t.hikeType ? " round trip" : "") : "Length unknown"}</span>
          <span class="small muted">${t.gainM != null ? `${fmt.elev(t.gainM)} gain` : "Gain unknown"}</span>
        </button>`).join("")}</div>`;
    $("#mapwrap").appendChild(el);
    el.querySelector("[data-x]").onclick = closePicker;
    el.querySelectorAll("[data-t]").forEach((b) => (b.onclick = () => { closePicker(); location.hash = `#/trail/${b.dataset.t}`; }));
    const strip = el.querySelector(".pick-strip");
    strip.addEventListener("wheel", (e) => { if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) { strip.scrollLeft += e.deltaY; e.preventDefault(); } }, { passive: false });
  }

  // Tap a photo marker or a watch photo-spot pin: show the photo(s) there.
  // Photos belong to a hike and a photo spot by when they were taken.
  function closePhotoPop() { const o = $("#mapwrap .photo-pop"); if (o) o.remove(); }
  function photoTap(px, py) {
    let best = null, bd = 26;
    for (const m of shown) {
      if (!m.pid && !m.mark) continue;
      const [x, y] = map.project(m.lat, m.lon);
      const d = Math.hypot(x - px, y - py);
      if (d < bd || (d === bd && m.mark)) { bd = d; best = m; }
    }
    if (!best) return false;
    closePhotoPop();
    const ctxHike = focus && focus.hike;
    const hikeOf = (p) => (p.hikeId ? hikeById(p.hikeId) : null);
    let list, title, hike = null, mark = null;
    if (best.mark) {
      hike = ctxHike; mark = best.mark;
      list = (D.byHike[hike.id] || []).filter((p) => Parts.spotOf(hike, p) === mark);
      title = `${Parts.isAdded(mark) ? "Added photo spot" : "Photo spot"} · ${fmt.time(mark[0])}`;
    } else {
      const pool = ctxHike ? D.byHike[ctxHike.id] || [] : focus && focus.trail ? D.byTrail[focus.trail.id] || [] : D.photos;
      const [bx, by] = map.project(best.lat, best.lon);
      list = pool.filter((p) => p.lat != null && Math.hypot(map.project(p.lat, p.lon)[0] - bx, map.project(p.lat, p.lon)[1] - by) < 16);
      const p0 = list[0];
      hike = p0 ? hikeOf(p0) : null;
      mark = p0 && hike ? Parts.spotOf(hike, p0) : null;
      title = p0 && p0.takenAt ? `${fmt.date(p0.takenAt)} · ${fmt.time(p0.takenAt)}` : "Photo";
    }
    list.sort((a, b) => (a.takenAt || 0) - (b.takenAt || 0));
    const links = [];
    if (hike && !(ctxHike && ctxHike.id === hike.id)) links.push(`<a href="#/hike/${hike.id}">${esc(Parts.title(hike, trailById))}, ${fmt.date(hike.startedAt)} &#8250;</a>`);
    if (mark && !best.mark) links.push(`<span>&#128205; Photo spot marked at ${fmt.time(mark[0])}</span>`);
    const pop = document.createElement("div");
    pop.className = "photo-pop";
    pop.innerHTML = `<div class="pp-head"><b>${esc(title)}</b>${list.length > 1 ? `<span class="small muted">${list.length} photos</span>` : ""}<button class="pp-x" aria-label="Close">&#10005;</button></div>
      ${list.length ? `<div class="pp-strip">${list.map((p, i) => `<div class="pp-th" data-i="${i}" style="background-image:url('${thumb(p)}')"><span>${p.takenAt ? fmt.time(p.takenAt) : ""}</span></div>`).join("")}</div>`
        : `<div class="small muted">${Parts.isAdded(mark) ? "Added by you. No photos on it on the server yet (add them from the phone)." : `Marked on the watch. No photo on the server taken within 5 minutes of ${fmt.time(mark[0])}.`}</div>`}
      ${links.length ? `<div class="pp-links small">${links.join("")}</div>` : ""}
      ${best.mark && Parts.isAdded(mark) ? `<div class="pp-acts"><button class="btn small secondary" data-spotdel>Remove spot</button></div>` : ""}`;
    $("#mapwrap").appendChild(pop);
    pop.querySelector(".pp-x").onclick = closePhotoPop;
    const sd = pop.querySelector("[data-spotdel]");
    if (sd) sd.onclick = () => {
      closePhotoPop();
      if (!confirm(`Remove the photo spot at ${fmt.time(mark[0])}? Its photos stay on the hike.`)) return;
      const h2 = { ...hike, marks: [...(hike.marks || [])] };
      Parts.removeSpot(h2, mark);
      saveHike(hike, { marks: h2.marks, spotsRemoved: h2.spotsRemoved }, "Photo spot removed");
    };
    pop.addEventListener("pointerdown", (e) => e.stopPropagation());
    $$(".pp-th", pop).forEach((el) => (el.onclick = () => openLightbox(list, +el.dataset.i)));
    return true;
  }

  function fitAll() {
    const pts = shownTrails().map(head).filter(Boolean);
    if (pts.length) map.fit(pts, 60);
  }

  $("#layerBtn").onclick = () => { layer = layer === "topo" ? "imagery" : "topo"; $("#layerBtn").textContent = layer === "topo" ? "Satellite" : "Topo"; map.draw(); };
  $("#hikesBtn").onclick = () => { showHikes = !showHikes; $("#hikesBtn").classList.toggle("on", showHikes); map.draw(); };
  $("#fitBtn").onclick = fitAll;

  // ------------------------------------------------------------------ find more trails (area import)
  $("#findBtn").onclick = () => {
    if (map.selectMode) return cancelSelect();
    map.selectRect = null;
    $("#mapnote").textContent = "Drag a box over the area to search. (Esc to cancel)";
    $("#mapnote").hidden = false;
    $("#findBtn").textContent = "Cancel";
    map.startSelect((r) => { map.stopSelect(); $("#mapnote").hidden = true; $("#findBtn").innerHTML = "&#10133; Find more trails here"; importCard(r); });
  };
  function cancelSelect() {
    map.stopSelect();
    map.selectRect = null;
    $("#mapnote").hidden = true;
    $("#findBtn").innerHTML = "&#10133; Find more trails here";
    $("#importCard").hidden = true;
    map.draw();
  }
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { if (!$("#lightbox").hidden) closeLightbox(); else cancelSelect(); }
    if (!$("#lightbox").hidden && (e.key === "ArrowLeft" || e.key === "ArrowRight")) lbStep(e.key === "ArrowLeft" ? -1 : 1);
  });

  function importCard(r) {
    const wMi = Geo.dist([(r.s + r.n) / 2, r.w], [(r.s + r.n) / 2, r.e]) / 1609.344;
    const hMi = Geo.dist([r.s, r.w], [r.n, r.w]) / 1609.344;
    const tooBig = r.n - r.s > 0.8 || r.e - r.w > 0.8;
    const card = $("#importCard");
    card.hidden = false;
    card.innerHTML = `
      <b>Find trails in this area</b>
      <div class="small muted">About ${wMi.toFixed(0)} × ${hMi.toFixed(0)} miles</div>
      ${tooBig ? `<p class="small err">That's a big area — select about 50 miles across or less.</p>` : ""}
      <label class="f">Area name (shown on these trails)</label>
      <input type="text" id="impName" placeholder="e.g. Anza-Borrego" style="width:100%">
      <label class="f">Round-trip length (miles)</label>
      <div class="row"><input type="number" id="impMin" value="3" min="0" step="0.5" style="width:80px"> to <input type="number" id="impMax" value="15" min="1" step="0.5" style="width:80px"></div>
      <label class="f">Sources</label>
      <div class="small"><label><input type="checkbox" data-src="osm" checked> OpenStreetMap</label> <label><input type="checkbox" data-src="usfs" checked> US Forest Service</label> <label><input type="checkbox" data-src="nps" checked> National Park Service</label></div>
      <div id="impStatus" class="small" style="margin-top:8px"></div>
      <div class="progress" id="impProg" hidden><div></div></div>
      <div class="row" style="margin-top:10px"><button class="btn secondary" id="impCancel">Cancel</button><button class="btn" id="impGo" ${tooBig ? "disabled" : ""}>Load trails</button></div>`;
    $("#impCancel").onclick = cancelSelect;
    $("#impGo").onclick = async () => {
      const body = {
        areas: [{ bbox: [r.s, r.w, r.n, r.e], label: $("#impName").value.trim() || "Selected area" }],
        minMi: parseFloat($("#impMin").value) || 0, maxMi: parseFloat($("#impMax").value) || 15, curated: false,
        sources: [...card.querySelectorAll("[data-src]:checked")].map((x) => x.dataset.src),
      };
      if (!body.sources.length) { $("#impStatus").textContent = "Pick at least one source."; return; }
      $("#impGo").disabled = true;
      const res = await fetch("/api/import/osm", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const j = await res.json();
      if (!res.ok || !j.ok) { $("#impStatus").textContent = j.error || "Another import is still running."; $("#impGo").disabled = false; return; }
      pollImport();
    };
  }

  async function pollImport() {
    $("#impProg").hidden = false;
    for (;;) {
      await new Promise((r) => setTimeout(r, 2000));
      let st;
      try { st = (await (await fetch("/api/import/status")).json()).status; } catch { continue; }
      $("#impStatus").textContent = st.stage + (st.running && st.added ? ` · ${st.added} added` : "") + ((st.warnings || []).length ? ` (skipped: ${st.warnings.join("; ")})` : "");
      if (!st.running) {
        $("#impProg").hidden = true;
        await load();
        highlight = new Set(st.added_ids || []);
        if (st.error) { $("#impStatus").innerHTML = `<span class="err">${esc(st.error)}</span>`; return; }
        const added = (st.added_ids || []).map(trailById).filter(Boolean);
        $("#impStatus").innerHTML = added.length
          ? `Added ${added.length} trail${added.length > 1 ? "s" : ""} (shown in blue). They'll sync to your phone.<br>${added.slice(0, 8).map((t) => `<a href="#/trail/${t.id}">${esc(t.name)}</a>`).join(", ")}${added.length > 8 ? "…" : ""}`
          : "No new trails in that length range here.";
        $("#impGo").textContent = "Done";
        $("#impGo").disabled = false;
        $("#impGo").onclick = cancelSelect;
        render();
        return;
      }
    }
  }

  // ------------------------------------------------------------------ lightbox
  let lb = { list: [], i: 0 };
  function openLightbox(list, i) {
    lb = { list, i };
    const p = list[i];
    const hike = p.hikeId ? hikeById(p.hikeId) : null;
    const t = trailById(p.trailId || (hike && hike.trailId));
    const box = $("#lightbox");
    box.hidden = false;
    box.innerHTML = `
      <div class="img" style="background-image:url('${thumb(p, "large")}')"></div>
      <button class="nav prev" ${i === 0 ? "hidden" : ""}>&#8249;</button><button class="nav next" ${i >= list.length - 1 ? "hidden" : ""}>&#8250;</button>
      <div class="bar"><div class="grow"><b>${esc(t ? t.name : "Unsorted")}</b> · ${fmt.date(p.takenAt)} ${fmt.time(p.takenAt)}
        ${hike ? ` · <a href="#/hike/${hike.id}" style="color:#9ad">${esc(Parts.title(hike, trailById))}</a>` : ""}${hike && Parts.spotOf(hike, p) ? ` · &#128205; photo spot ${fmt.time(Parts.spotOf(hike, p)[0])}` : ""}</div>
        <span class="muted">${i + 1} / ${list.length}</span>
        <a class="btn secondary" href="/api/photos/${p.id}/file" target="_blank">Full size</a>
        <button class="btn secondary" id="lbClose">Close</button></div>`;
    $(".prev", box).onclick = () => lbStep(-1);
    $(".next", box).onclick = () => lbStep(1);
    $("#lbClose").onclick = closeLightbox;
    $$("a[href^='#/hike']", box).forEach((a) => (a.onclick = closeLightbox));
  }
  function lbStep(d) { const n = lb.i + d; if (n >= 0 && n < lb.list.length) openLightbox(lb.list, n); }
  function closeLightbox() { $("#lightbox").hidden = true; }
  function spotLegend(h) {
    const m = h.marks || [];
    if (!m.length) return "";
    const w = m.filter((k) => !Parts.isAdded(k)).length, a = m.length - w;
    const dot = (c) => `<i class="spot-dot" style="background:${c}"></i>`;
    return `<div class="small muted spot-legend">${w ? `${dot(Parts.SPOT_COLORS.watch)}${w} photo spot${w > 1 ? "s" : ""} marked on the watch` : ""}${w && a ? " &nbsp; " : ""}${a ? `${dot(Parts.SPOT_COLORS.added)}${a} added` : ""}</div>`;
  }

  // Pick photos (all ticked) and download them as one ZIP, ready for email or Google Drive
  function downloadPhotos(h, photos) {
    const list = [...photos].sort((a, b) => (a.takenAt || 0) - (b.takenAt || 0));
    const sel = new Set(list.map((p) => p.id));
    const ov = $("#trimOverlay");
    ov.hidden = false;
    ov.innerHTML = `<div class="pick-panel card"><div class="pick-head"><b>Download photos · ${esc(Parts.title(h, trailById))}</b><a href="#" class="small" id="pkAll">Select none</a></div>
      <div class="pick-grid">${list.map((p, i) => `<div class="pick-th on" data-i="${i}" style="background-image:url('${thumb(p)}')"><span class="pick-ck">&#10003;</span><span class="pick-t">${p.takenAt ? fmt.time(p.takenAt) : ""}</span></div>`).join("")}</div>
      <div class="small muted" style="margin:8px 0">Full-quality originals in one .zip, with a caption.txt (trail, date, distance). Attach it to an email or drop it into Google Drive to share with your group.</div>
      <div class="row" style="gap:6px;justify-content:flex-end"><button class="btn secondary" id="pkNo">Cancel</button><button class="btn" id="pkGo">Download ${list.length}</button></div></div>`;
    const close = () => { ov.hidden = true; ov.innerHTML = ""; };
    const upd = () => {
      $("#pkGo").textContent = sel.size ? `Download ${sel.size}` : "Pick some photos";
      $("#pkGo").disabled = !sel.size;
      $("#pkAll").textContent = sel.size === list.length ? "Select none" : "Select all";
    };
    $$(".pick-th", ov).forEach((el) => {
      const p = list[+el.dataset.i];
      el.onclick = () => { if (sel.has(p.id)) sel.delete(p.id); else sel.add(p.id); el.classList.toggle("on", sel.has(p.id)); upd(); };
    });
    $("#pkAll").onclick = (e) => {
      e.preventDefault();
      const all = sel.size !== list.length;
      sel.clear(); if (all) list.forEach((p) => sel.add(p.id));
      $$(".pick-th", ov).forEach((el) => el.classList.toggle("on", all));
      upd();
    };
    $("#pkNo").onclick = close;
    $("#pkGo").onclick = () => {
      const ids = sel.size === list.length ? "" : `?ids=${encodeURIComponent([...sel].join(","))}`;
      const a = document.createElement("a");
      a.href = `/api/hikes/${encodeURIComponent(h.id)}/photos.zip${ids}`;
      a.download = "";
      document.body.appendChild(a); a.click(); a.remove();
      close();
      toast("Downloading…");
    };
  }

  function photoGrid(list) {
    if (!list.length) return `<p class="muted small">No photos on the server yet.</p>`;
    return `<div class="grid">${list.map((p, i) => `<div class="ph" data-i="${i}" style="background-image:url('${thumb(p)}')"></div>`).join("")}</div>`;
  }
  function bindGrid(root, list) { $$(".ph[data-i]", root).forEach((el) => (el.onclick = () => openLightbox(list, +el.dataset.i))); }

  // ------------------------------------------------------------------ views (sidebar)
  const side = $("#side");
  const V = {};
  let trailQ = "", trailSort = "name", hikeQ = "", hikeYear = "all";

  V.trails = () => {
    focus = null;
    const hiked = hikedSet();
    const nStranded = D.trails.filter((t) => t.stranded).length;
    let list = shownTrails().filter((t) => !trailQ || (t.name + " " + (t.region || "")).toLowerCase().includes(trailQ.toLowerCase()));
    const key = {
      name: (a, b) => a.name.localeCompare(b.name),
      distance: (a, b) => (a.distanceM || 1e12) - (b.distanceM || 1e12),
      rating: (a, b) => (ratingInfo(b).avg || 0) - (ratingInfo(a).avg || 0),
      recent: (a, b) => (b.lastHikedAt || 0) - (a.lastHikedAt || 0),
      added: (a, b) => (b.createdAt || 0) - (a.createdAt || 0),
    }[trailSort];
    list = list.slice().sort(key);
    side.innerHTML = `
      <div class="row"><input type="text" class="search grow" id="tq" placeholder="Search trails" value="${esc(trailQ)}">
        <select id="tsort" style="margin-bottom:10px">${[["name", "Name"], ["recent", "Last hiked"], ["rating", "Rating"], ["distance", "Distance"], ["added", "Newest"]].map(([v, l]) => `<option value="${v}" ${trailSort === v ? "selected" : ""}>${l}</option>`).join("")}</select></div>
      <div class="small muted" style="margin:-4px 2px 8px">${list.length} trails · ${list.filter((t) => hiked.has(t.id)).length} hiked${nStranded ? ` · <label title="Trails with no trailhead, parking or road within 200 m; each has a 'via' trail with the way in"><input type="checkbox" id="showStr" ${showStranded ? "checked" : ""}> show ${nStranded} with no direct access</label>` : ""}</div>
      ${list.map((t) => {
        const ph = D.byTrail[t.id] || [];
        return `<div class="item ${highlight.has(t.id) ? "sel" : ""}" data-t="${t.id}">
          <div class="thumb" ${ph.length ? `style="background-image:url('${thumb(ph[ph.length - 1])}')"` : ""}>${ph.length ? "" : "&#9968;"}</div>
          <div class="grow"><b>${esc(t.name)}</b><div class="small muted">${esc(t.region || "")}${t.distanceM ? ` · ${fmt.dist(t.distanceM)}` : ""}${t.gainM ? ` · ${fmt.elev(t.gainM)}` : ""}</div>
          <div class="badges">${badges(t)}</div></div></div>`;
      }).join("") || `<p class="muted">No trails yet.</p>`}`;
    const q = $("#tq");
    q.oninput = () => { trailQ = q.value; const pos = q.selectionStart; V.trails(); const n = $("#tq"); n.focus(); n.setSelectionRange(pos, pos); };
    $("#tsort").onchange = (e) => { trailSort = e.target.value; V.trails(); };
    if ($("#showStr")) $("#showStr").onchange = (e) => { showStranded = e.target.checked; localStorage.setItem("tk.showStranded", showStranded ? "1" : "0"); V.trails(); map.draw(); };
    $$("[data-t]").forEach((el) => (el.onclick = () => (location.hash = `#/trail/${el.dataset.t}`)));
    map.draw();
  };

  V.trail = (id) => {
    const t = trailById(id);
    if (!t) { location.hash = "#/trails"; return; }
    focus = { trail: t };
    const hikes = D.hikes.filter((h) => Parts.onTrail(h, t.id));
    const photos = D.byTrail[t.id] || [];
    const r = ratingInfo(t);
    side.innerHTML = `
      <a class="back" href="#/trails">&#8592; All trails</a>
      <div class="card">
        <h2>${t.favorite ? "♥ " : ""}${esc(t.name)}</h2>
        <div class="muted small">${esc(t.region || "")}${(() => { const l = Sources.shareLink(t); return l ? `${t.region ? " · " : ""}<a href="${esc(l)}" target="_blank" rel="noopener">${esc(Sources.label(l))}</a>` : ""; })()}</div>
        ${(() => { const o = Sources.otherLinks(t); return o.length ? `<div class="muted small">Also on: ${o.map((x) => `<a href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.label)}</a>`).join(", ")}</div>` : ""; })()}
        ${Sources.pathSource(t) ? `<div class="muted small">${esc(Sources.pathLabel(t))}</div>` : ""}
        ${t.stranded ? `<div class="note-box small">&#9888; ${esc(t.stranded.note || "No trailhead, parking or road nearby.")}${t.stranded.via && trailById(t.stranded.via) ? ` <a href="#/trail/${esc(t.stranded.via)}">Open ${esc(trailById(t.stranded.via).name)} →</a>` : ""}</div>` : ""}
        ${t.stitchedFrom && trailById(t.stitchedFrom) ? `<div class="muted small">Includes the way in to <a href="#/trail/${esc(t.stitchedFrom)}">${esc(trailById(t.stitchedFrom).name)}</a></div>` : ""}
        <div class="badges" style="margin-top:6px">${badges(t)}</div>
        <div class="stats">
          <div class="stat"><b>${t.distanceM ? fmt.dist(t.distanceM) : "–"}</b><span>${lengthLabel(t)}</span></div>
          <div class="stat"><b>${t.gainM != null ? fmt.elev(t.gainM) : "–"}</b><span>Elev. gain</span></div>
          <div class="stat"><b>${r.count ? "★ " + r.avg.toFixed(1) : "–"}</b><span>${r.count ? `${r.count} rating${r.count > 1 ? "s" : ""}` : "Rating"}</span></div>
        </div>
        ${r.list.length ? `<div class="small muted">${r.list.map((x) => `${esc(x.name || "someone")} ${"★".repeat(x.stars)}`).join(" · ")}</div>` : ""}
        ${t.notes ? `<p class="small" style="white-space:pre-wrap">${esc(t.notes)}</p>` : ""}
        <div class="row" style="flex-wrap:wrap;gap:6px;margin-top:6px">
          ${t.route && t.route.length > 1 ? `<button class="btn secondary" id="combineBtn" title="Make a new trail that includes the way in, like 'Equine Incline Loop via Del Dios'">Combine with a trail that leads to it…</button>` : ""}
          ${t.stranded ? `<button class="btn secondary" id="unstrandBtn">Mark as having direct access</button>` : ""}
        </div>
        <div id="combineBox"></div>
      </div>
      <h3>Hikes (${hikes.length})</h3>
      ${hikes.map((h) => `<div class="item" data-h="${h.id}"><div class="grow"><b>${fmt.date(h.startedAt)}</b><div class="small muted">${fmt.dist(h.distanceM)} · ${fmt.dur(h.elapsedMs)} · ${fmt.elev(h.gainM)} gain${(D.byHike[h.id] || []).length ? ` · ${(D.byHike[h.id] || []).length} photos` : ""}</div></div><span>&#8250;</span></div>`).join("") || `<p class="muted small">Not hiked yet.</p>`}
      <h3>Photos (${photos.length})</h3>
      ${photoGrid(photos)}`;
    bindGrid(side, photos);
    $$("[data-h]").forEach((el) => (el.onclick = () => (location.hash = `#/hike/${el.dataset.h}`)));
    if ($("#combineBtn")) $("#combineBtn").onclick = () => combineTrails(t);
    if ($("#unstrandBtn")) $("#unstrandBtn").onclick = async () => {
      const u = { ...t, updatedAt: Date.now() };
      delete u.stranded;
      try { await pushRecords({ trails: [u] }); await load(); render(); } catch (e) { toast("Couldn't save: " + e.message, 5000); }
    };
    const pts = (t.route && t.route.length > 1 ? t.route : []).concat(...hikes.slice(0, 5).map((h) => h.track || []));
    if (pts.length > 1) map.fit(pts, 60); else if (head(t)) map.setView(head(t), 14);
    map.draw();
  };

  V.hikes = () => {
    focus = null;
    const years = [...new Set(D.hikes.map((h) => new Date(h.startedAt).getFullYear()))].sort((a, b) => b - a);
    const list = D.hikes.filter((h) => (hikeYear === "all" || new Date(h.startedAt).getFullYear() === +hikeYear)
      && (!hikeQ || (h.name || "").toLowerCase().includes(hikeQ.toLowerCase())));
    const tot = list.reduce((a, h) => ({ d: a.d + (h.distanceM || 0), g: a.g + (h.gainM || 0), t: a.t + (h.movingMs || h.elapsedMs || 0) }), { d: 0, g: 0, t: 0 });
    let month = "";
    side.innerHTML = `
      <div class="row"><input type="text" class="search grow" id="hq" placeholder="Search hikes" value="${esc(hikeQ)}">
        <select id="hy" style="margin-bottom:10px"><option value="all">All years</option>${years.map((y) => `<option ${String(y) === String(hikeYear) ? "selected" : ""}>${y}</option>`).join("")}</select></div>
      <div class="card totals">
        <div class="stat"><b>${list.length}</b><span>Hikes</span></div>
        <div class="stat"><b>${fmt.dist(tot.d)}</b><span>Distance</span></div>
        <div class="stat"><b>${fmt.elev(tot.g)}</b><span>Climbed</span></div>
        <div class="stat"><b>${Math.round(tot.t / 3600e3)} h</b><span>Moving</span></div>
      </div>
      ${list.map((h) => {
        const m = new Date(h.startedAt).toLocaleDateString(undefined, { month: "long", year: "numeric" });
        const header = m !== month ? `<div class="month">${m}</div>` : "";
        month = m;
        const ph = D.byHike[h.id] || [];
        const t = trailById(h.trailId);
        return header + `<div class="item" data-h="${h.id}">
          <div class="thumb" ${ph.length ? `style="background-image:url('${thumb(ph[0])}')"` : ""}>${ph.length ? "" : "&#128099;"}</div>
          <div class="grow"><b>${esc(Parts.title(h, trailById))}</b>
            <div class="small muted">${fmt.date(h.startedAt)} · ${fmt.dist(h.distanceM)} · ${fmt.elev(h.gainM)} gain · ${fmt.dur(h.elapsedMs)}</div>
            <div class="badges">${h.source === "garmin" ? `<span class="badge">&#8986; Garmin${h.avgHr ? ` · ${h.avgHr} bpm` : ""}</span>` : ""}${ph.length ? `<span class="badge">${ph.length} photos</span>` : ""}${h.trimmed ? `<span class="badge">&#9986; trimmed</span>` : ""}${Trim.suggest(h).length ? `<span class="badge warn">&#128663; drive found</span>` : ""}</div></div></div>`;
      }).join("") || `<p class="muted">No hikes yet.</p>`}`;
    const q = $("#hq");
    q.oninput = () => { hikeQ = q.value; const pos = q.selectionStart; V.hikes(); const n = $("#hq"); n.focus(); n.setSelectionRange(pos, pos); };
    $("#hy").onchange = (e) => { hikeYear = e.target.value; V.hikes(); };
    $$("[data-h]").forEach((el) => (el.onclick = () => (location.hash = `#/hike/${el.dataset.h}`)));
    if (!showHikes) { showHikes = true; $("#hikesBtn").classList.add("on"); }
    const pts = list.flatMap((h) => (h.track || []).filter((_, i) => i % 10 === 0));
    if (pts.length > 1) map.fit(pts, 60);
    map.draw();
  };

  V.hike = (id) => {
    const h = hikeById(id);
    if (!h) { location.hash = "#/hikes"; return; }
    focus = { hike: h };
    const t = trailById(h.trailId);
    const photos = D.byHike[h.id] || [];
    const drives = Trim.suggest(h);
    const parts = Parts.multi(h) ? Parts.list(h) : null;
    const pst = parts ? Parts.partStats(h, parts) : null;
    side.innerHTML = `
      <a class="back" href="#/hikes">&#8592; All hikes</a>
      ${drives.length ? `<div class="card drive-card"><b>&#128663; Looks like this includes a drive</b>
        <div class="small">${drives.map((d) => `${fmt.dist(d.distanceM)} at car speed ${d.where === "end" ? "at the end" : d.where === "start" ? "at the start" : "in the middle"}`).join(", ")}. Forgot to stop the hike?</div>
        <div class="row" style="margin-top:8px"><button class="btn" id="trimDrive">Review &amp; remove</button><button class="btn secondary" id="notDrive">Not a drive</button></div></div>` : ""}
      <div class="card">
        <h2>${esc(Parts.title(h, trailById))}</h2>
        <div class="muted small">${fmt.date(h.startedAt)} · ${fmt.time(h.startedAt)} – ${fmt.time(h.endedAt)}${h.source === "garmin" ? " · ⌚ recorded on Garmin" : ""}</div>
        <div class="stats">
          <div class="stat"><b>${fmt.dist(h.distanceM)}</b><span>Distance</span></div>
          <div class="stat"><b>${fmt.dur(h.elapsedMs)}</b><span>Total time</span></div>
          <div class="stat"><b>${fmt.dur(h.movingMs)}</b><span>Moving</span></div>
          <div class="stat"><b>${fmt.elev(h.gainM)}</b><span>Elev. gain</span></div>
          <div class="stat"><b>${fmt.pace(h.distanceM, h.movingMs)}</b><span>Pace</span></div>
          <div class="stat"><b>${h.avgHr ? h.avgHr + " bpm" : photos.length}</b><span>${h.avgHr ? "Avg HR" : "Photos"}</span></div>
        </div>
        ${parts ? `<div class="parts">${parts.map((p, k) => `<div class="part-row"><i style="background:${Parts.COLORS[k % Parts.COLORS.length]}"></i><span class="grow">${p.trailId && trailById(p.trailId) ? `<a href="#/trail/${p.trailId}">${esc(trailById(p.trailId).name)}</a>` : esc(p.name || "Unnamed part")}</span><span class="small muted">${fmt.dist(pst[k].distanceM)}</span></div>`).join("")}</div>` : ""}
        <div class="row" style="margin:8px 0;flex-wrap:wrap;gap:6px">${t && !parts ? `<a href="#/trail/${t.id}" class="grow">Open trail →</a>` : `<span class="grow"></span>`}<button class="btn secondary" id="partsHike">${parts ? "Edit trails" : "Covers several trails…"}</button>${parts ? `<button class="btn secondary" id="asTrail">Save as new trail</button>` : ""}<button class="btn secondary" id="trimHike">&#9986; Trim hike</button></div>
        ${h.trimmed ? `<div class="small muted">&#9986; Trimmed · the original is kept; restore it from Trim hike</div>` : ""}
        ${spotLegend(h)}
        <div class="row" style="margin-top:8px;flex-wrap:wrap;gap:6px"><button class="btn secondary" id="addSpot">&#128205; Add photo spot</button>${photos.length ? `<button class="btn secondary" id="dlPhotos">&#11015; Download photos (ZIP)</button>` : ""}</div>
      </div>
      <h3>Photos (${photos.length})</h3>
      ${photoGrid(photos)}`;
    bindGrid(side, photos);
    $("#trimHike").onclick = () => openTrim(h);
    $("#partsHike").onclick = () => openParts(h);
    if ($("#dlPhotos")) $("#dlPhotos").onclick = () => downloadPhotos(h, photos);
    $("#addSpot").onclick = () => {
      if (!h.track || h.track.length < 2) return toast("This hike has no track to put a spot on");
      const banner = document.createElement("div");
      banner.className = "map-banner";
      banner.innerHTML = `Click the track where the photo spot goes <button class="btn small secondary">Cancel</button>`;
      $("#mapwrap").appendChild(banner);
      const done = () => { banner.remove(); spotMode = null; };
      banner.querySelector("button").onclick = (e) => { e.stopPropagation(); done(); };
      banner.addEventListener("pointerdown", (e) => e.stopPropagation());
      spotMode = (ll) => {
        const [ax, ay] = map.project(ll[0], ll[1]);
        const maxM = Math.max(15, Geo.dist(ll, map.unproject(ax + 30, ay)));
        const near = Parts.nearestTrackPoint(h, ll, maxM);
        if (!near) return toast("Click on the hike's track");
        done();
        const h2 = { ...h, marks: [...(h.marks || [])] };
        const mk = Parts.addSpot(h2, near.pt);
        if (!mk) return toast("There's already a photo spot there");
        saveHike(h, { marks: h2.marks }, `Photo spot added at ${fmt.time(mk[0])} · add its photos from the phone`);
      };
    };
    if ($("#asTrail")) $("#asTrail").onclick = () => saveAsTrail(h, parts);
    if ($("#trimDrive")) $("#trimDrive").onclick = () => openTrim(h);
    if ($("#notDrive")) $("#notDrive").onclick = () => saveHike(h, { driveDismissed: true }, "OK, it won't ask again");
    const pts = (h.track || []).concat(t && t.route ? t.route : []);
    if (pts.length > 1) map.fit(pts, 60);
    map.draw();
  };

  // Save changed hike fields to the server (the phone picks them up on its next sync)
  async function saveHike(h, fields, msg) {
    const rec = { ...h, ...fields, updatedAt: Date.now() };
    delete rec.dirty;
    if (!rec.breaks || !rec.breaks.length) delete rec.breaks;
    try {
      const r = await fetch("/api/sync/push", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trails: [], hikes: [rec], photos: [] }) });
      if (!r.ok) throw new Error("HTTP " + r.status);
      await load();
      toast(msg || "Saved");
      render();
    } catch (e) {
      toast("Couldn't save: " + e.message, 5000);
    }
  }

  // Trails on a hike: split on the map, named "Last via First"
  function openParts(h) {
    if (!h.track || h.track.length < 3) return toast("This hike has no track to split");
    const ov = $("#trimOverlay");
    ov.hidden = false;
    const close = () => { if (trimStop) trimStop(); trimStop = null; ov.hidden = true; ov.innerHTML = ""; };
    trimStop = Parts.editor(ov, h, {
      makeMap: (el) => { const m = new TileMap(el, { tileUrl: (z, x, y) => `https://basemap.nationalmap.gov/arcgis/rest/services/${USGS[layer]}/MapServer/tile/${z}/${y}/${x}` }); m.doubleTapZoom = true; return m; },
      fmt, trails: D.trails, trailById,
      onCancel: close,
      onSave: async (fields) => {
        close();
        const after = { ...h, ...fields };
        // photos follow the part they were taken on; each trail counts as hiked
        const photos = [];
        for (const p of D.byHike[h.id] || []) {
          const tid = Parts.trailAt(after, p.takenAt || h.startedAt);
          if (tid !== p.trailId) photos.push({ ...p, trailId: tid, updatedAt: Date.now() });
        }
        const trails = [];
        for (const tid of Parts.trailIds(after)) {
          const t = trailById(tid);
          if (t && (t.lastHikedAt || 0) < h.startedAt) trails.push({ ...t, lastHikedAt: h.startedAt, updatedAt: Date.now() });
        }
        if (photos.length || trails.length) await pushRecords({ photos, trails });
        await saveHike(h, fields, `Saved as "${after.name}"`);
      },
    });
  }
  async function pushRecords(body) {
    const r = await fetch("/api/sync/push", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trails: [], hikes: [], photos: [], ...body }) });
    if (!r.ok) throw new Error("HTTP " + r.status);
  }
  // Combine a trail with one that leads to it: "Equine Incline Loop via Del Dios Highland Trail".
  function combineTrails(t) {
    const box = $("#combineBox");
    const near = D.trails
      .filter((o) => o.id !== t.id && o.route && o.route.length > 1)
      .map((o) => ({ o, gap: Sources.gapBetween(t, o) }))
      .filter((x) => x.gap != null && x.gap <= Sources.JOIN_M)
      .sort((a, b) => a.gap - b.gap)
      .slice(0, 12);
    if (!near.length) { box.innerHTML = `<p class="small muted">No saved trail with a path comes within ${Sources.JOIN_M} m of this one. Add the trail that leads to it first.</p>`; return; }
    box.innerHTML = `
      <label class="f">Trail that leads to ${esc(t.name)}</label>
      <select id="cbWith" style="width:100%">${near.map(({ o, gap }) => `<option value="${o.id}">${esc(o.name)} (${gap < 30 ? "connects" : Math.round(gap) + " m apart"})</option>`).join("")}</select>
      <label class="f">Name</label>
      <input type="text" id="cbName" style="width:100%">
      <label class="small"><input type="checkbox" id="cbHide" ${t.stranded ? "disabled" : "checked"}> Hide ${esc(t.name)} from the list as a trail with no direct access</label>
      <div class="row" style="margin-top:6px"><button class="btn secondary" id="cbCancel">Cancel</button><button class="btn" id="cbSave">Save combined trail</button></div>`;
    const setName = () => { $("#cbName").value = `${t.name} via ${trailById($("#cbWith").value).name}`; };
    setName();
    $("#cbWith").onchange = setName;
    $("#cbCancel").onclick = () => { box.innerHTML = ""; };
    $("#cbSave").onclick = async () => {
      const a = trailById($("#cbWith").value);
      const c = Sources.combine(t, a);
      if (!c) return toast("Couldn't join those two paths.");
      const name = $("#cbName").value.trim() || `${t.name} via ${a.name}`;
      const now = Date.now();
      const nt = {
        id: crypto.randomUUID ? crypto.randomUUID() : String(now), name, region: t.region || a.region || "",
        route: c.route, hikeType: c.hikeType, distanceM: c.distanceM, gainM: Math.round(Geo.elevationGain(c.route)) || null,
        location: { lat: c.route[0][0], lon: c.route[0][1] }, links: { ...Sources.linksOf(t) }, sourceUrl: "",
        stitched: true, stitchedFrom: t.id, pathSource: "manual", createdAt: now, updatedAt: now,
        notes: `${t.name} plus the way in along ${a.name} (${fmt.dist(c.approachM)} each way).`,
      };
      const k = Sources.kindOfUrl(Sources.shareLink(t));
      if (k) nt.enteredFrom = k;
      nt.sourceUrl = Sources.shareLink(nt);
      const recs = [nt];
      if ($("#cbHide").checked && !t.stranded) recs.push({ ...t, stranded: { via: nt.id, viaName: name, note: `No direct access. Reach it on ${name}.` }, updatedAt: now });
      try {
        await pushRecords({ trails: recs });
        await load();
        location.hash = `#/trail/${nt.id}`;
        toast(`Saved ${name}`);
      } catch (e) { toast("Couldn't save: " + e.message, 5000); }
    };
  }

  async function saveAsTrail(h, parts) {
    const name = prompt("Name for the new trail", h.name);
    if (!name || !name.trim()) return;
    const route = Geo.simplify(Parts.asRoute(h), 2);
    const first = (parts || []).map((p) => trailById(p.trailId)).find(Boolean);
    const t = {
      id: (crypto.randomUUID ? crypto.randomUUID() : String(Date.now())), name: name.trim(), region: first ? first.region || "" : "", sourceUrl: "",
      route, location: { lat: route[0][0], lon: route[0][1] }, distanceM: Math.round(Geo.pathLength(route)), gainM: Math.round(Geo.elevationGain(route)),
      createdAt: Date.now(), updatedAt: Date.now(), fromHike: h.id, pathSource: "recorded", lastHikedAt: h.startedAt,
    };
    if (route.length > 1 && Geo.dist(route[0], route[route.length - 1]) < 150) t.hikeType = "loop";
    try {
      await pushRecords({ trails: [t] });
      await saveHike(h, { alsoOn: [...new Set([...(h.alsoOn || []), t.id])], trailIds: [...new Set([...(h.trailIds || []), t.id])] }, `Saved "${t.name}" as a trail`);
      location.hash = `#/trail/${t.id}`;
    } catch (e) { toast("Couldn't save: " + e.message, 5000); }
  }

  // Trim editor, full screen over the page
  let trimStop = null;
  function openTrim(h) {
    if (!h.track || h.track.length < 3) return toast("This hike has no track to trim");
    const ov = $("#trimOverlay");
    ov.hidden = false;
    const close = () => { if (trimStop) trimStop(); trimStop = null; ov.hidden = true; ov.innerHTML = ""; };
    trimStop = Trim.editor(ov, h, {
      makeMap: (el) => { const m = new TileMap(el, { tileUrl: (z, x, y) => `https://basemap.nationalmap.gov/arcgis/rest/services/${USGS[layer]}/MapServer/tile/${z}/${y}/${x}` }); m.doubleTapZoom = true; return m; },
      fmt,
      confirm: async (msg) => confirm(msg),
      onCancel: close,
      onSave: async (fields) => {
        close();
        await saveHike(h, fields, fields.trimmed === false ? "Original hike restored" : fields.track ? "Hike trimmed" : "OK, it won't ask again");
      },
    });
  }

  // Display: light / dark / auto and color themes (saved in this browser)
  V.display = () => {
    side.innerHTML = `<a class="back" href="#/trails">&#8592; Trails</a><h2>Display</h2>
      <p class="muted small">Saved in this browser only. The phone app has its own setting.</p>
      <div class="card" id="themeBox"></div>`;
    themeCleanup = Theme.mount($("#themeBox"));
    focus = null;
    map.draw();
  };

  // Photos: full-width gallery grouped by trail, newest first
  function photosView() {
    const g = $("#gallery");
    const groups = Object.entries(D.byTrail).sort((a, b) => (b[1][b[1].length - 1].takenAt || 0) - (a[1][a[1].length - 1].takenAt || 0));
    g.innerHTML = `<h2>Photos</h2><p class="muted">${D.photos.length} photos on the server, sorted by trail.</p>` +
      groups.map(([tid, list]) => {
        const t = trailById(tid);
        return `<h3>${t ? `<a href="#/trail/${t.id}">${esc(t.name)}</a>` : "Unsorted"} <span class="muted">${list.length}</span></h3><div data-g="${esc(tid)}">${photoGrid(list)}</div>`;
      }).join("");
    for (const [tid, list] of groups) bindGrid($(`[data-g="${CSS.escape(tid)}"]`, g), list);
  }

  // ------------------------------------------------------------------ router
  let themeCleanup = null;
  function render() {
    const [, view, id] = (location.hash || "#/trails").split("/");
    if (themeCleanup) { themeCleanup(); themeCleanup = null; }
    closePhotoPop();
    $("#displayBtn").classList.toggle("on", view === "display");
    $$("#tabs a").forEach((a) => a.classList.toggle("on", a.dataset.tab === (view === "trail" ? "trails" : view === "hike" ? "hikes" : view)));
    const gallery = view === "photos";
    $("#gallery").hidden = !gallery;
    $("#side").hidden = gallery;
    $("#mapwrap").hidden = gallery;
    if (gallery) return photosView();
    if (view === "trail") V.trail(id);
    else if (view === "hike") V.hike(id);
    else if (view === "hikes") V.hikes();
    else if (view === "display") V.display();
    else V.trails();
    side.scrollTop = 0;
  }
  window.addEventListener("hashchange", render);

  // units
  const setUnits = (m) => { fmt.setMetric(m); $("#units").textContent = m ? "km" : "mi"; try { localStorage.setItem("tkMetric", m ? "1" : "0"); } catch {} };
  $("#units").onclick = () => { setUnits(!fmt.metric); render(); };
  try { setUnits(localStorage.getItem("tkMetric") === "1"); } catch { setUnits(false); }

  load().then(() => { fitAll(); render(); }).catch((e) => { side.innerHTML = `<p>Couldn't load data: ${esc(e.message)}</p>`; });
  window.TKWEB = { D, map, load, render };
})();
