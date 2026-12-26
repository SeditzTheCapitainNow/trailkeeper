// TrailKeeper UI
(function () {
  "use strict";
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmt = Geo.fmt;
  const app = $("#app");

  // ------------------------------------------------------------------ native bridge
  const A = window.Android || null;
  const Native = {
    has: !!A,
    call(name, ...args) {
      try { return A && typeof A[name] === "function" ? A[name](...args) : undefined; }
      catch (e) { console.error("native", name, e); return undefined; }
    },
  };

  // Browser fallback (for testing on a computer): record with navigator.geolocation.
  const WebTracker = {
    watch: null, fixes: [],
    async start() {
      this.fixes = (await DB.kvGet("webFixes", [])) || [];
      if (!navigator.geolocation) return;
      this.watch = navigator.geolocation.watchPosition((pos) => {
        const c = pos.coords;
        this.fixes.push([pos.timestamp, c.latitude, c.longitude, c.altitude, c.accuracy]);
        DB.kvSet("webFixes", this.fixes);
      }, () => {}, { enableHighAccuracy: true, maximumAge: 0 });
    },
    stop() { if (this.watch != null) navigator.geolocation.clearWatch(this.watch); this.watch = null; },
  };

  // ------------------------------------------------------------------ state
  const S = { trails: [], hikes: [], photos: [], layer: "topo", server: "" };
  async function loadAll() {
    const [t, h, p] = await Promise.all([DB.all("trails"), DB.all("hikes"), DB.all("photos")]);
    S.trails = t.filter((x) => !x.deleted).sort((a, b) => (b.lastHikedAt || b.createdAt || 0) - (a.lastHikedAt || a.createdAt || 0));
    S.hikes = h.filter((x) => !x.deleted).sort((a, b) => b.startedAt - a.startedAt);
    S.photos = p.filter((x) => !x.deleted).sort((a, b) => (a.takenAt || 0) - (b.takenAt || 0));
    S.server = await Sync.serverUrl();
  }
  const trailById = (id) => S.trails.find((t) => t.id === id);
  const hikeById = (id) => S.hikes.find((h) => h.id === id);
  const photosFor = ({ trailId, hikeId }) =>
    S.photos.filter((p) => (hikeId ? p.hikeId === hikeId : p.trailId === trailId || (p.hikeId && hikeById(p.hikeId)?.trailId === trailId)));

  // ------------------------------------------------------------------ tiles
  const USGS = { topo: "USGSTopo", imagery: "USGSImageryOnly" };
  function tileUrl(z, x, y) {
    if (window.TK_TILE_URL) return window.TK_TILE_URL(S.layer, z, x, y);
    if (Native.has) return `/tiles/${S.layer}/${z}/${x}/${y}`;
    return `https://basemap.nationalmap.gov/arcgis/rest/services/${USGS[S.layer]}/MapServer/tile/${z}/${y}/${x}`;
  }
  const makeMap = (el, opts = {}) => {
    const m = new TileMap(el, { tileUrl, ...opts });
    cleanups.push(() => m.destroy());
    return m;
  };

  // ------------------------------------------------------------------ UI helpers
  let toastTimer;
  function toast(msg, ms = 2600) {
    const t = $("#toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), ms);
  }

  let modalClose = null;
  function sheet(html, bind) {
    const m = $("#modal");
    m.innerHTML = `<div class="sheet">${html}</div>`;
    m.hidden = false;
    return new Promise((resolve) => {
      const close = (v) => { m.hidden = true; m.innerHTML = ""; modalClose = null; resolve(v); };
      modalClose = () => close(null);
      m.onclick = (e) => { if (e.target === m) close(null); };
      bind && bind(m, close);
    });
  }
  const confirmBox = (msg, ok = "OK", danger = false) =>
    sheet(`<p>${esc(msg)}</p><div class="btn-row"><button class="btn secondary" data-v="0">Cancel</button><button class="btn ${danger ? "red" : ""}" data-v="1">${esc(ok)}</button></div>`,
      (m, close) => $$("[data-v]", m).forEach((b) => (b.onclick = () => close(b.dataset.v === "1"))));
  const choose = (title, options) =>
    sheet(`<h3>${esc(title)}</h3>${options.map((o, i) => `<button class="btn secondary big" style="margin:4px 0;text-align:left" data-i="${i}">${esc(o.label)}${o.sub ? `<br><span class="small muted">${esc(o.sub)}</span>` : ""}</button>`).join("")}<button class="btn big cancel" style="margin-top:8px" data-i="-1">Cancel</button>`,
      (m, close) => $$("[data-i]", m).forEach((b) => (b.onclick = () => close(+b.dataset.i < 0 ? null : options[+b.dataset.i].value))));
  const askText = (title, value = "", multiline = false) =>
    sheet(`<h3>${esc(title)}</h3>${multiline ? `<textarea id="askv">${esc(value)}</textarea>` : `<input type="text" id="askv" value="${esc(value)}">`}<div class="btn-row"><button class="btn secondary" data-v="0">Cancel</button><button class="btn" data-v="1">Save</button></div>`,
      (m, close) => {
        const inp = $("#askv", m);
        setTimeout(() => inp.focus(), 50);
        $$("[data-v]", m).forEach((b) => (b.onclick = () => close(b.dataset.v === "1" ? inp.value.trim() : null)));
      });

  function pickFiles({ accept = "", multiple = false } = {}) {
    return new Promise((resolve) => {
      const old = $("#filePicker");
      const inp = old.cloneNode();
      old.replaceWith(inp);
      inp.accept = accept;
      inp.multiple = multiple;
      inp.onchange = () => resolve(Array.from(inp.files || []));
      inp.addEventListener("cancel", () => resolve([]));
      inp.click();
    });
  }

  // ------------------------------------------------------------------ photos
  const urlCache = new Map();
  async function photoSrc(p, size = "t") {
    const key = p.id + ":" + size;
    if (urlCache.has(key)) return urlCache.get(key);
    let blob = await DB.blobGet(key);
    if (!blob && size === "p") blob = await DB.blobGet(p.id + ":o");
    if (!blob && size === "o") blob = await DB.blobGet(p.id + ":p");
    if (blob) {
      const u = URL.createObjectURL(blob);
      urlCache.set(key, u);
      return u;
    }
    if (p.onServer && S.server) {
      if (size === "o") return `${S.server}/api/photos/${p.id}/file`;
      return `${S.server}/api/photos/${p.id}/thumb${size === "t" ? "" : "?size=large"}`;
    }
    return "";
  }

  async function makeThumb(file, max) {
    try {
      const bmp = await createImageBitmap(file);
      const s = Math.min(1, max / Math.max(bmp.width, bmp.height));
      const c = document.createElement("canvas");
      c.width = Math.round(bmp.width * s);
      c.height = Math.round(bmp.height * s);
      c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
      const w = bmp.width, h = bmp.height;
      bmp.close && bmp.close();
      const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.82));
      return { blob, w, h };
    } catch {
      return null;
    }
  }

  // A new hike picks up photos added earlier that were taken during it (they were unsorted
  // or only filed under a trail): hike, trail part and photo-spot position all by time.
  async function linkPhotosToHike(h) {
    const margin = 30 * 60e3;
    let n = 0;
    for (const p of S.photos) {
      if (p.hikeId || !p.takenAt || p.takenAt < h.startedAt - margin || p.takenAt > (h.endedAt || h.startedAt) + margin) continue;
      if (p.trailId && !Parts.onTrail(h, p.trailId) && h.trailId) continue; // filed under some other trail on purpose
      p.hikeId = h.id;
      p.trailId = Parts.trailAt(h, p.takenAt) || p.trailId || null;
      if (p.lat == null) {
        const mk = Parts.markFor(h, p.takenAt);
        const pos = mk ? [mk[1], mk[2]] : Geo.positionAt(h.track, p.takenAt);
        if (pos) { p.lat = pos[0]; p.lon = pos[1]; p.gps = false; }
      } else if (p.gps == null) p.gps = true;
      await DB.save("photos", p);
      n++;
    }
    await spotsFromPhotos([h]);
    return n;
  }

  // Photos with their own GPS, linked to a hike, get a blue photo spot where they were taken
  // (unless the watch marked one within 5 minutes; then they join that one). Returns how many.
  async function spotsFromPhotos(hikes) {
    let added = 0;
    for (const h of hikes || S.hikes) {
      if (!h) continue;
      const before = (h.marks || []).length;
      for (const p of S.photos) if (p.hikeId === h.id && !p.deleted) Parts.autoSpot(h, p);
      const n = (h.marks || []).length - before;
      if (n > 0) { added += n; await DB.save("hikes", h); }
    }
    return added;
  }

  // Photos still unsorted get another look whenever hikes may have changed (app start, after a
  // sync, a hike arriving from the watch): e.g. photos added during a watch hike, before the
  // hike itself reached the phone. Photos you moved to "Unsorted" yourself are left alone.
  async function relinkUnsorted() {
    let n = 0;
    for (const p of S.photos) {
      if (p.hikeId || p.manual || !p.takenAt) continue;
      const h = matchHike(p.takenAt, p.trailId);
      if (!h) continue;
      if (p.trailId && h.trailId && !Parts.onTrail(h, p.trailId)) continue; // filed under another trail on purpose
      p.hikeId = h.id;
      p.trailId = Parts.trailAt(h, p.takenAt) || p.trailId || null;
      if (p.lat == null) {
        const mk = Parts.markFor(h, p.takenAt);
        const pos = mk ? [mk[1], mk[2]] : Geo.positionAt(h.track, p.takenAt);
        if (pos) { p.lat = pos[0]; p.lon = pos[1]; p.gps = false; }
      } else if (p.gps == null) p.gps = true;
      await DB.save("photos", p);
      n++;
    }
    const spots = await spotsFromPhotos();
    if (n || spots) await loadAll();
    if (spots) toast(`Added ${spots} photo spot${spots > 1 ? "s" : ""} from where your photos were taken`, 4000);
    return n;
  }

  // Find the hike a photo belongs to by its capture time.
  function matchHike(takenAt, preferTrailId) {
    const margin = 30 * 60e3;
    const cands = S.hikes.filter((h) => takenAt >= h.startedAt - margin && takenAt <= (h.endedAt || h.startedAt) + margin);
    if (!cands.length) return null;
    return cands.find((h) => Parts.onTrail(h, preferTrailId)) || cands[0];
  }

  async function importPhotos(files, ctx = {}) {
    if (!files.length) return;
    let added = 0, matched = 0, dupes = 0;
    const existing = new Set(S.photos.map((p) => `${p.filename}|${p.size}`));
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      toast(`Adding photo ${i + 1} of ${files.length}…`, 60000);
      if (existing.has(`${f.name}|${f.size}`)) { dupes++; continue; }
      const ex = await Exif.readExif(f);
      const takenAt = ex.takenAt || f.lastModified || Date.now();
      let hike = ctx.hikeId ? hikeById(ctx.hikeId) : matchHike(takenAt, ctx.trailId);
      if (hike) matched++;
      const trailId = (hike ? Parts.trailAt(hike, takenAt) : null) || ctx.trailId || null;
      let lat = ex.lat ?? null, lon = ex.lon ?? null;
      const gps = lat != null;
      // no GPS in the photo: put it at the spot it was added to, or the photo spot it was
      // taken at (matched by time)
      const spot = ctx.spotT && hike ? (hike.marks || []).find((m) => m[0] === ctx.spotT) : null;
      const mk = lat == null && hike ? spot || Parts.markFor(hike, takenAt) : null;
      if (mk) { lat = mk[1]; lon = mk[2]; }
      if (lat == null && hike) {
        const pos = Geo.positionAt(hike.track, takenAt);
        if (pos) { lat = pos[0]; lon = pos[1]; }
      }
      const id = Geo.uuid();
      const thumb = await makeThumb(f, 360);
      const preview = await makeThumb(f, 1400);
      await DB.blobPut(id + ":o", f);
      if (thumb) await DB.blobPut(id + ":t", thumb.blob);
      if (preview) await DB.blobPut(id + ":p", preview.blob);
      await DB.save("photos", {
        id, hikeId: hike?.id || null, trailId, takenAt, lat, lon, gps, spotT: spot ? spot[0] : null,
        filename: f.name, mime: f.type, size: f.size,
        width: thumb?.w || null, height: thumb?.h || null,
        createdAt: Date.now(), hasOriginal: true, uploaded: false, hasThumb: !!thumb,
      });
      existing.add(`${f.name}|${f.size}`);
      added++;
    }
    await loadAll();
    const spots = added ? await spotsFromPhotos() : 0;
    if (spots) await loadAll();
    const parts = [`Added ${added} photo${added === 1 ? "" : "s"}`];
    if (spots) parts.push(`${spots} new photo spot${spots > 1 ? "s" : ""} from their GPS`);
    if (!ctx.hikeId) parts.push(`${matched} matched to hikes by time`);
    if (dupes) parts.push(`${dupes} already added`);
    toast(parts.join(" · "), 4000);
    Sync.run();
  }

  // Tap a photo marker (or a watch photo-spot pin) on a map: show the photo(s) there.
  // Photos belong to a hike and a photo spot by when they were taken.
  function photoTaps(map, mapEl, photos, ctx = {}) {
    const prevTap = map.onTap;
    map.doubleTapZoom = true;
    const close = () => { const old = mapEl.querySelector(".photo-pop"); if (old) old.remove(); };
    const hikeOf = (p) => (p.hikeId ? hikeById(p.hikeId) : null);
    map.onTap = (ll) => {
      const [px, py] = map.project(ll[0], ll[1]);
      let best = null, bd = 28;
      for (const m of map.markers || []) {
        if (!m.pid && !m.mark) continue;
        const [x, y] = map.project(m.lat, m.lon);
        const d = Math.hypot(x - px, y - py);
        if (d < bd || (d === bd && m.mark)) { bd = d; best = m; }
      }
      close();
      if (!best) return prevTap && prevTap(ll);
      let list, title, hike = null, mark = null;
      if (best.mark) {
        hike = ctx.hike;
        mark = best.mark;
        list = photos.filter((p) => Parts.spotOf(hikeOf(p) || hike, p) === mark).sort((x, y) => (x.takenAt || 0) - (y.takenAt || 0));
        title = `${Parts.isAdded(mark) ? "Added photo spot" : "Photo spot"} · ${fmt.time(mark[0])}`;
      } else {
        // every photo stacked on that spot
        const [bx, by] = map.project(best.lat, best.lon);
        list = photos.filter((p) => p.lat != null && Math.hypot(map.project(p.lat, p.lon)[0] - bx, map.project(p.lat, p.lon)[1] - by) < 16).sort((x, y) => (x.takenAt || 0) - (y.takenAt || 0));
        const p0 = list[0];
        hike = p0 ? hikeOf(p0) : null;
        mark = p0 && hike ? Parts.spotOf(hike, p0) : null;
        title = p0 && p0.takenAt ? `${fmt.date(p0.takenAt)} · ${fmt.time(p0.takenAt)}` : "Photo";
      }
      const links = [];
      if (hike && !(ctx.hike && ctx.hike.id === hike.id)) links.push(`<a href="#" data-gohike="${hike.id}">${esc(Parts.title(hike, trailById))}, ${fmt.date(hike.startedAt)} &#8250;</a>`);
      if (mark && !best.mark) links.push(`<span>&#128205; Photo spot marked at ${fmt.time(mark[0])}</span>`);
      const pop = document.createElement("div");
      pop.className = "photo-pop";
      pop.innerHTML = `<div class="pp-head"><b>${esc(title)}</b>${list.length > 1 ? `<span class="small muted">${list.length} photos</span>` : ""}<button class="pp-x" aria-label="Close">&#10005;</button></div>
        ${list.length ? `<div class="pp-strip">${list.map((p, i) => `<div class="pp-th" data-i="${i}"><span>${p.takenAt ? fmt.time(p.takenAt) : ""}</span></div>`).join("")}</div>`
          : `<div class="small muted">${Parts.isAdded(mark) ? "Added by you." : "Marked on your watch."} No photos on it yet${Parts.isAdded(mark) ? "" : ` (none taken within 5 minutes of ${fmt.time(mark[0])})`}.</div>`}
        ${links.length ? `<div class="pp-links small">${links.join("")}</div>` : ""}
        ${best.mark && ctx.hike && ctx.onSpot ? `<div class="pp-acts"><button class="btn small" data-spotadd>+ Add photos here</button>${Parts.isAdded(mark) ? `<button class="btn small secondary" data-spotdel>Remove spot</button>` : ""}</div>` : ""}`;
      mapEl.appendChild(pop);
      pop.querySelector(".pp-x").onclick = (e) => { e.stopPropagation(); close(); };
      pop.addEventListener("pointerdown", (e) => e.stopPropagation());
      const sa = pop.querySelector("[data-spotadd]"), sd = pop.querySelector("[data-spotdel]");
      if (sa) sa.onclick = (e) => { e.stopPropagation(); close(); ctx.onSpot("add", mark); };
      if (sd) sd.onclick = (e) => { e.stopPropagation(); close(); ctx.onSpot("remove", mark); };
      const gh = pop.querySelector("[data-gohike]");
      if (gh) gh.onclick = (e) => { e.preventDefault(); go("hike", { id: gh.dataset.gohike }); };
      pop.querySelectorAll(".pp-th").forEach(async (el) => {
        const p = list[+el.dataset.i];
        const src = await photoSrc(p, "t");
        if (src) el.style.backgroundImage = `url("${src}")`;
        el.onclick = () => openViewer(photos, photos.indexOf(p));
      });
    };
  }

  function spotLegend(h) {
    const m = h.marks || [];
    if (!m.length) return "";
    const w = m.filter((k) => !Parts.isAdded(k)).length, a = m.length - w;
    const dot = (c) => `<i class="spot-dot" style="background:${c}"></i>`;
    return `<div class="small muted spot-legend">${w ? `${dot(Parts.SPOT_COLORS.watch)}${w} marked on the watch` : ""}${w && a ? " &nbsp; " : ""}${a ? `${dot(Parts.SPOT_COLORS.added)}${a} added` : ""} · tap a pin to see its photos</div>`;
  }

  // ---- Share a hike's photos (Messages, email, Google Drive / Photos… via Android's share sheet)
  async function sharePhotos(h, photos) {
    if (!photos.length) return toast("No photos on this hike yet");
    const sorted = [...photos].sort((a, b) => (a.takenAt || 0) - (b.takenAt || 0));
    const picked = await pickPhotos(`Share photos · ${Parts.title(h, trailById)}`, sorted);
    if (!picked || !picked.length) return;
    const size = await choose(`Share ${picked.length} photo${picked.length > 1 ? "s" : ""}`, [
      { label: "Full quality", sub: "Best for Google Drive, Google Photos or email", value: "full" },
      { label: "Smaller (about 1600 px)", sub: "Quicker to send by text", value: "small" },
    ]);
    if (!size) return;
    const caption = photoCaption(h, picked.length);
    const safe = (Parts.title(h, trailById) || "Hike").replace(/[^A-Za-z0-9 ._-]/g, "").trim().replace(/ +/g, "_").slice(0, 60) || "Hike";
    const day = new Date(h.startedAt).toISOString().slice(0, 10);
    if (!window.Android || !Android.shareBegin) {
      // browser preview: the Web Share API, if there is one
      const files = [];
      for (let i = 0; i < picked.length; i++) { const b = await photoBlobForShare(picked[i], size); if (b) files.push(new File([b], `${safe}_${day}_${String(i + 1).padStart(2, "0")}.jpg`, { type: b.type || "image/jpeg" })); }
      if (navigator.canShare && navigator.canShare({ files })) return navigator.share({ files, text: caption, title: caption }).catch(() => {});
      return toast("Sharing photos needs the TrailKeeper app");
    }
    Android.shareBegin();
    let n = 0, missing = 0;
    for (let i = 0; i < picked.length; i++) {
      toast(`Getting photo ${i + 1} of ${picked.length} ready…`, 60000);
      const b = await photoBlobForShare(picked[i], size);
      if (!b) { missing++; continue; }
      const ext = /png/.test(b.type) ? "png" : /heic|heif/.test(b.type) ? "heic" : "jpg";
      const name = `${safe}_${day}_${String(++n).padStart(2, "0")}.${ext}`;
      const b64 = await blobToBase64(b);
      const CH = 512 * 1024;
      for (let k = 0; k < b64.length; k += CH) Android.shareChunk(name, b64.slice(k, k + CH), k === 0);
      Android.shareAdd(name, b.type || "image/jpeg");
    }
    if (!n) return toast("Those photos aren't on this phone or the server right now");
    toast(missing ? `${missing} photo${missing > 1 ? "s" : ""} couldn't be loaded` : "Opening share…", 2500);
    Android.shareSend(caption, caption);
  }

  function photoCaption(h, n) {
    const d = new Date(h.startedAt).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
    return `${Parts.title(h, trailById)} · ${d} · ${fmt.dist(h.distanceM)}${h.gainM ? ` · ${fmt.elev(h.gainM)} gain` : ""} (${n} photo${n > 1 ? "s" : ""}, shared from TrailKeeper)`;
  }

  // Full-quality original if this phone has it, else the server's copy, else the preview;
  // "small" scales down to ~1600 px on the long side.
  async function photoBlobForShare(p, size) {
    let b = p.hasOriginal ? await DB.blobGet(p.id + ":o") : null;
    if (!b && p.uploaded) {
      try { const base = await Sync.serverUrl(); if (base) { const r = await fetch(`${base}/api/photos/${p.id}/file`); if (r.ok) b = await r.blob(); } } catch (e) { /* offline */ }
    }
    if (!b) b = await DB.blobGet(p.id + ":p");
    if (!b) return null;
    if (size === "small") { const t = await makeThumb(b, 1600); if (t && t.blob) b = t.blob; }
    return b;
  }

  function blobToBase64(b) {
    return new Promise((ok, bad) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(",")[1] || ""); r.onerror = bad; r.readAsDataURL(b); });
  }

  // Grid of photos, all ticked; returns the ones still ticked (or null if cancelled)
  function pickPhotos(title, list) {
    const sel = new Set(list.map((p) => p.id));
    return sheet(`<div class="pick-head"><b>${esc(title)}</b><a href="#" class="small" id="pkAll">Select none</a></div>
      <div class="pick-grid">${list.map((p, i) => `<div class="pick-th on" data-i="${i}"><span class="pick-ck">&#10003;</span><span class="pick-t">${p.takenAt ? fmt.time(p.takenAt) : ""}</span></div>`).join("")}</div>
      <div class="btn-row"><button class="btn secondary" id="pkNo">Cancel</button><button class="btn" id="pkGo">Share ${list.length}</button></div>`,
    (m, close) => {
      const upd = () => {
        $("#pkGo", m).textContent = sel.size ? `Share ${sel.size}` : "Pick some photos";
        $("#pkGo", m).disabled = !sel.size;
        $("#pkAll", m).textContent = sel.size === list.length ? "Select none" : "Select all";
      };
      $$(".pick-th", m).forEach(async (el) => {
        const p = list[+el.dataset.i];
        el.onclick = () => { if (sel.has(p.id)) sel.delete(p.id); else sel.add(p.id); el.classList.toggle("on", sel.has(p.id)); upd(); };
        const src = await photoSrc(p, "t");
        if (src) el.style.backgroundImage = `url("${src}")`;
      });
      $("#pkAll", m).onclick = (e) => {
        e.preventDefault();
        const all = sel.size !== list.length;
        sel.clear(); if (all) list.forEach((p) => sel.add(p.id));
        $$(".pick-th", m).forEach((el) => el.classList.toggle("on", all));
        upd();
      };
      $("#pkNo", m).onclick = () => close(null);
      $("#pkGo", m).onclick = () => close(list.filter((p) => sel.has(p.id)));
    });
  }

  function photoGrid(photos) {
    if (!photos.length) return `<p class="muted small">No photos yet.</p>`;
    return `<div class="grid">${photos.map((p) => `<div class="ph" data-pid="${p.id}">${p.uploaded ? "" : `<span class="pend">not synced</span>`}</div>`).join("")}</div>`;
  }
  function fillGrid(root, list) {
    $$(".ph[data-pid]", root).forEach(async (el) => {
      const p = S.photos.find((x) => x.id === el.dataset.pid);
      if (!p) return;
      const src = await photoSrc(p, "t");
      if (src) el.style.backgroundImage = `url("${src}")`;
      el.onclick = () => openViewer(list, list.indexOf(p));
    });
  }

  let viewerEl = null;
  async function openViewer(list, idx) {
    closeViewer();
    if (idx < 0 || !list[idx]) return;
    const p = list[idx];
    const hike = p.hikeId ? hikeById(p.hikeId) : null;
    const trail = trailById(p.trailId || hike?.trailId);
    viewerEl = document.createElement("div");
    viewerEl.className = "viewer";
    viewerEl.innerHTML = `
      <div class="top"><div><b>${esc(trail?.name || "Unsorted")}</b><br><span class="small">${fmt.date(p.takenAt)} ${fmt.time(p.takenAt)}${hike ? ` · ${esc(Parts.title(hike, trailById))}` : ""}${hike && Parts.spotOf(hike, p) ? ` · &#128205; photo spot ${fmt.time(Parts.spotOf(hike, p)[0])}` : ""}</span></div>
        <button class="icon-btn" id="vclose">&#10005;</button></div>
      <div class="img" id="vimg"></div>
      <div class="bar">
        <button class="btn secondary" id="vprev" ${idx === 0 ? "disabled" : ""}>&#8249;</button>
        <button class="btn secondary" id="vmove" style="flex:1">Move</button>
        <button class="btn danger" id="vdel" style="flex:1">Delete</button>
        <button class="btn secondary" id="vnext" ${idx >= list.length - 1 ? "disabled" : ""}>&#8250;</button>
      </div>`;
    document.body.appendChild(viewerEl);
    photoSrc(p, "p").then((src) => { if (viewerEl) $("#vimg", viewerEl).style.backgroundImage = `url("${src}")`; });
    $("#vclose", viewerEl).onclick = closeViewer;
    $("#vprev", viewerEl).onclick = () => openViewer(list, idx - 1);
    $("#vnext", viewerEl).onclick = () => openViewer(list, idx + 1);
    $("#vdel", viewerEl).onclick = async () => {
      if (!(await confirmBox("Delete this photo from TrailKeeper (and the server on next sync)? The copy in your phone's gallery is not touched.", "Delete", true))) return;
      p.deleted = true;
      await DB.save("photos", p);
      for (const s of ["o", "t", "p"]) await DB.blobDel(p.id + ":" + s);
      await loadAll();
      closeViewer();
      render();
      Sync.run();
    };
    $("#vmove", viewerEl).onclick = async () => {
      const opts = [{ label: "Unsorted (no trail)", value: { trailId: null, hikeId: null } }];
      for (const h of S.hikes) opts.push({ label: Parts.title(h, trailById), sub: `Hike on ${fmt.date(h.startedAt)}`, value: { trailId: Parts.trailAt(h, p.takenAt || h.startedAt), hikeId: h.id } });
      for (const t of S.trails) opts.push({ label: t.name, sub: "Trail (no specific hike)", value: { trailId: t.id, hikeId: null } });
      const v = await choose("Move photo to…", opts);
      if (!v) return;
      Object.assign(p, v, { manual: true });
      await DB.save("photos", p);
      await loadAll();
      closeViewer();
      render();
      toast("Photo moved");
      Sync.run();
    };
  }
  function closeViewer() { if (viewerEl) { viewerEl.remove(); viewerEl = null; } }

  // ------------------------------------------------------------------ router
  let stack = [];
  let cleanups = [];
  function go(view, params = {}, { replace = false, root = false } = {}) {
    if (root) stack = [];
    if (replace) stack.pop();
    stack.push({ view, params });
    render();
  }
  function back() {
    if (stack.length > 1) { stack.pop(); render(); return true; }
    return false;
  }
  window.handleBack = () => {
    if (modalClose) { modalClose(); return true; }
    if (viewerEl) { closeViewer(); return true; }
    if (back()) return true;
    if (stack[0] && stack[0].view !== "trails") { go("trails", {}, { root: true }); return true; }
    return false;
  };

  function render() {
    cleanups.forEach((fn) => { try { fn(); } catch (e) { console.error(e); } });
    cleanups = [];
    const cur = stack[stack.length - 1] || { view: "trails", params: {} };
    app.className = "";
    app.scrollTop = 0;
    $("#back").hidden = stack.length <= 1;
    const tab = { trails: "trails", trail: "trails", add: "trails", hike: "hikes", trim: "hikes", parts: "hikes", hikes: "hikes", record: "record", photos: "photos", settings: "settings" }[cur.view];
    $$("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    $("#recordTab").classList.toggle("live", !!Rec.active);
    (VIEWS[cur.view] || VIEWS.trails)(cur.params);
  }
  const setTitle = (t) => ($("#title").textContent = t);
  const every = (ms, fn) => { const id = setInterval(fn, ms); cleanups.push(() => clearInterval(id)); };

  // ------------------------------------------------------------------ recording
  const Rec = {
    active: null,
    fixes: [],
    async load() {
      this.active = await DB.kvGet("active", null);
      if (this.active) {
        if (Native.has && !Native.call("isTracking")) Native.call("startTracking");
        if (!Native.has) await WebTracker.start();
        this.pull();
      }
    },
    pull() {
      if (!this.active) return;
      if (Native.has) {
        const s = Native.call("getFixes", this.fixes.length);
        if (s) { try { this.fixes.push(...JSON.parse(s)); } catch (e) { console.error(e); } }
      } else {
        this.fixes = WebTracker.fixes.slice();
      }
    },
    async start(trailId) {
      if (this.active) return go("record");
      if (Native.has) {
        Native.call("clearTrack");
        const ok = Native.call("startTracking");
        if (ok === false) { toast("Location permission is needed to record. Allow it and try again."); return; }
      } else {
        await DB.kvSet("webFixes", []);
        await WebTracker.start();
      }
      this.fixes = [];
      this.active = { hikeId: Geo.uuid(), trailId: trailId || null, startedAt: Date.now(), pauses: [] };
      await DB.kvSet("active", this.active);
      go("record", {}, { root: true });
    },
    get paused() { const p = this.active?.pauses; return !!(p && p.length && p[p.length - 1][1] == null); },
    async togglePause() {
      const p = this.active.pauses;
      if (this.paused) p[p.length - 1][1] = Date.now(); else p.push([Date.now(), null]);
      await DB.kvSet("active", this.active);
    },
    stats() {
      const r = Geo.processFixes(this.fixes, this.active.pauses);
      const now = Date.now();
      const pausedMs = this.active.pauses.reduce((n, [a, b]) => n + ((b || now) - a), 0);
      r.elapsedMs = now - this.active.startedAt - pausedMs;
      r.last = this.fixes[this.fixes.length - 1] || null;
      return r;
    },
    async stop() {
      this.pull();
      const a = this.active;
      const st = this.stats();
      if (a.pauses.length && a.pauses[a.pauses.length - 1][1] == null) a.pauses[a.pauses.length - 1][1] = Date.now();
      const trail = trailById(a.trailId);
      const hike = {
        id: a.hikeId, trailId: a.trailId, name: trail ? trail.name : `Hike ${fmt.date(a.startedAt)}`,
        startedAt: a.startedAt, endedAt: Date.now(),
        track: Geo.simplify(st.track, 2), distanceM: Math.round(st.distanceM), gainM: Math.round(st.gainM),
        movingMs: st.movingMs, elapsedMs: st.elapsedMs, pauses: a.pauses, createdAt: Date.now(),
      };
      await DB.save("hikes", hike);
      if (trail) { trail.lastHikedAt = hike.startedAt; await DB.save("trails", trail); }
      await linkPhotosToHike(hike);
      await this.finish();
      await loadAll();
      go("hike", { id: hike.id }, { root: true });
      if (trail && (!trail.route || trail.route.length < 2) && hike.track.length > 5) {
        if (await confirmBox(`${trail.name} has no saved path yet. Use this hike's track as the trail path?`, "Use track")) {
          trail.route = hike.track.map((p) => [p[0], p[1], p[2]]);
          Sources.setOwnPath(trail, "recorded");
          trail.distanceM = Math.round(Geo.pathLength(trail.route));
          trail.gainM = Math.round(Geo.elevationGain(trail.route));
          if (!trail.location) trail.location = { lat: trail.route[0][0], lon: trail.route[0][1] };
          await DB.save("trails", trail);
          await loadAll();
        }
      }
      Sync.run();
    },
    async discard() {
      await this.finish();
      go("trails", {}, { root: true });
    },
    async finish() {
      if (Native.has) { Native.call("stopTracking"); Native.call("clearTrack"); Native.call("setKeepScreenOn", false); }
      else { WebTracker.stop(); await DB.kvSet("webFixes", []); }
      this.active = null;
      this.fixes = [];
      await DB.kvSet("active", null);
    },
  };

  // ------------------------------------------------------------------ live location for the maps
  const MyLoc = {
    pos: null, id: null, subs: new Set(),
    start() {
      if (this.id != null || !navigator.geolocation) return;
      this.id = navigator.geolocation.watchPosition(
        (p) => { this.pos = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy, at: Date.now() }; Here.set(this.pos.lat, this.pos.lon); this.subs.forEach((f) => f(this.pos)); },
        () => {}, { enableHighAccuracy: true, maximumAge: 15000, timeout: 60000 });
    },
    stop() { if (this.id != null) navigator.geolocation.clearWatch(this.id); this.id = null; },
    // subscribe; returns an unsubscribe function (GPS stops when nobody is watching)
    on(fn) {
      this.subs.add(fn);
      this.start();
      if (this.pos) setTimeout(() => fn(this.pos), 0);
      return () => { this.subs.delete(fn); if (!this.subs.size) this.stop(); };
    },
  };

  // Where the phone is: a recent fix, else the last one saved. One-shot fixes, so GPS isn't left on.
  const Here = {
    pos: null, busy: null, savedAt: 0,
    async init() { this.pos = await DB.kvGet("lastLoc", null); },
    set(lat, lon) {
      this.pos = { lat, lon, at: Date.now() };
      if (Date.now() - this.savedAt > 60e3) { this.savedAt = Date.now(); DB.kvSet("lastLoc", this.pos); }
      Watch.onMove(this.pos);
    },
    fresh(ms = 120e3) { return !!(this.pos && Date.now() - this.pos.at < ms); },
    refresh() {
      if (this.busy) return this.busy;
      if (!navigator.geolocation) return Promise.resolve(this.pos);
      this.busy = new Promise((res) => navigator.geolocation.getCurrentPosition(
        (p) => { this.set(p.coords.latitude, p.coords.longitude); res(this.pos); },
        () => res(this.pos), { enableHighAccuracy: false, maximumAge: 120e3, timeout: 15000 }))
        .finally(() => { this.busy = null; });
      return this.busy;
    },
    // meters from here to a trail's trailhead (null if either is unknown)
    to(t) { const h = trailHead(t); return this.pos && h ? Geo.dist([this.pos.lat, this.pos.lon], h) : null; },
  };

  // ------------------------------------------------------------------ AllTrails helpers
  async function geocode(name, region) {
    const tries = [];
    const core = name.replace(/\s+(via|from|to|and)\s+.*$/i, "").replace(/\b(trail|loop|hike|out and back|summit)\b/gi, "").replace(/\s+/g, " ").trim();
    if (region) tries.push(`${name}, ${region}`, `${core}, ${region}`);
    tries.push(name);
    for (const q of [...new Set(tries)]) {
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 6000);
        const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}`, { signal: ctl.signal });
        clearTimeout(timer);
        const j = await r.json();
        if (j && j[0]) return { lat: +j[0].lat, lon: +j[0].lon, label: j[0].display_name };
      } catch { /* offline */ }
    }
    return null;
  }

  async function resolveShort(url) {
    if (!S.server || !(await Sync.ping())) return null;
    try {
      const r = await fetch(S.server + "/api/resolve-link", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url }),
      });
      const j = await r.json();
      return j.ok ? j.url : null;
    } catch { return null; }
  }

  function applyRoute(trail, pts, how = "manual") {
    trail.route = Geo.simplify(pts.map((p) => [p[0], p[1], p[2] ?? null]), 2);
    Sources.setOwnPath(trail, how);
    trail.distanceM = Math.round(Geo.pathLength(trail.route));
    trail.gainM = Math.round(Geo.elevationGain(trail.route));
    trail.location = { lat: trail.route[0][0], lon: trail.route[0][1] };
  }

  // Apply a parsed GPX (path, trailhead waypoint, TrailKeeper metadata) to a trail.
  function applyGpx(trail, g) {
    if (g.points.length > 1) applyRoute(trail, g.points);
    else if (g.waypoint) trail.location = { lat: g.waypoint[0], lon: g.waypoint[1] };
    if (!trail.name && g.name) trail.name = g.name.replace(/\s+trailhead$/i, "");
    if (!trail.region && g.area) trail.region = g.area;
    // links inside the GPX (Gaia GPS, FriendHike, AllTrails, OpenStreetMap pages); keep any you set
    for (const l of g.links || []) { const k = Sources.kindOfUrl(l); if (k && !Sources.linksOf(trail)[k]) Sources.setLink(trail, l); }
    if (g.tk) {
      mergeRatings(trail, g.tk.ratings);
      if (g.tk.difficulty && !trail.difficulty) trail.difficulty = g.tk.difficulty;
      if (g.tk.hikeType && !trail.hikeType) trail.hikeType = g.tk.hikeType;
      if (g.tk.distanceM) trail.distanceM = g.tk.distanceM;
      if (g.tk.gainM != null && !trail.gainM) trail.gainM = g.tk.gainM;
      if (g.tk.name && !trail.name) trail.name = g.tk.name;
    }
  }

  // A shared trail that matches one you already have: merge its ratings instead of duplicating.
  async function offerMergeShared(g, nameGuess) {
    const tk = g.tk || {};
    const nm = (tk.name || nameGuess || "").toLowerCase();
    const dup = S.trails.find((t) => (tk.tkId && t.id === tk.tkId) || (nm && t.name.toLowerCase() === nm));
    if (!dup) return false;
    const nIn = Object.keys(tk.ratings || {}).length;
    const msg = nIn
      ? `You already have ${dup.name}. Add the ${nIn} shared rating${nIn > 1 ? "s" : ""} to it and open it?`
      : `You already saved ${dup.name}. Open it instead?`;
    if (!(await confirmBox(msg, nIn ? "Merge & open" : "Open it"))) return false;
    if (nIn && mergeRatings(dup, tk.ratings)) {
      await DB.save("trails", dup);
      await loadAll();
      Sync.run();
      toast("Ratings combined");
    }
    go("trail", { id: dup.id }, { replace: true });
    return true;
  }

  async function importGpxInto(trail) {
    const [f] = await pickFiles({});
    if (!f) return false;
    try {
      applyGpx(trail, Geo.parseGPX(await f.text()));
      return true;
    } catch (e) {
      toast(e.message);
      return false;
    }
  }

  // Combine a trail with one that leads to it: "Equine Incline Loop via Del Dios Highland Trail".
  async function combineTrails(t) {
    const near = S.trails
      .filter((o) => o.id !== t.id && !o.deleted && o.route && o.route.length > 1)
      .map((o) => ({ o, gap: Sources.gapBetween(t, o) }))
      .filter((x) => x.gap != null && x.gap <= Sources.JOIN_M)
      .sort((a, b) => a.gap - b.gap)
      .slice(0, 12);
    if (!near.length) return toast(`No saved trail with a path comes within ${Sources.JOIN_M} m of ${t.name}. Add the trail that leads to it first.`, 4500);
    const id = await choose(`Which trail leads to ${t.name}?`, near.map(({ o, gap }) => ({
      label: o.name, sub: `${o.distanceM ? fmt.dist(o.distanceM) + " · " : ""}${gap < 30 ? "connects" : `${Math.round(gap)} m apart at the closest`} · starts ${fmt.dist(Geo.dist(trailHead(o) || [0, 0], trailHead(t) || [0, 0]))} from this trail's start`, value: o.id,
    })));
    if (!id) return;
    const a = trailById(id);
    const c = Sources.combine(t, a);
    if (!c) return toast("Couldn't join those two paths.");
    const name = await askText("Name for the combined trail", `${t.name} via ${a.name}`);
    if (!name) return;
    const nt = {
      id: Geo.uuid(), name, region: t.region || a.region || "", route: c.route, hikeType: c.hikeType,
      distanceM: c.distanceM, gainM: Math.round(Geo.elevationGain(c.route)) || null,
      location: { lat: c.route[0][0], lon: c.route[0][1] }, links: { ...Sources.linksOf(t) }, sourceUrl: "",
      stitched: true, stitchedFrom: t.id, createdAt: Date.now(),
      notes: `${t.name} plus the way in along ${a.name} (${fmt.dist(c.approachM)} each way).`,
    };
    const k = Sources.kindOfUrl(Sources.shareLink(t));
    if (k) nt.enteredFrom = k;
    Sources.setOwnPath(nt, "manual");
    await DB.save("trails", nt);
    if (!t.stranded && (await confirmBox(`Hide ${t.name} from the trail list as a trail with no direct access? It stays saved, with a note pointing to ${name}. The list filter can show it again.`, "Hide it"))) {
      t.stranded = { via: nt.id, viaName: name, note: `No direct access. Reach it on ${name}.` };
      await DB.save("trails", t);
    }
    await loadAll();
    Sync.run();
    go("trail", { id: nt.id });
    toast(`Saved ${name}: ${fmt.dist(nt.distanceM)} ${c.hikeType === "loop" ? "loop" : "round trip"}`, 3500);
  }

  // Fold a trail you just entered into one you already have. Your own paths (recorded or
  // entered by hand) are never replaced; any other path gives way to the one you entered.
  function mergeIntoTrail(t, draft) {
    for (const url of Object.values(Sources.linksOf(draft))) Sources.setLink(t, url);
    let msg = "";
    if (draft.route && draft.route.length > 1) {
      if (Sources.canReplace(t, "manual")) {
        for (const f of ["route", "location", "distanceM", "gainM"]) if (draft[f] != null) t[f] = draft[f];
        if (draft.enteredFrom) t.enteredFrom = draft.enteredFrom;
        Sources.setOwnPath(t, "manual");
      } else {
        msg = `Link added. ${t.name} keeps its own path (${Sources.pathLabel(t).toLowerCase()}).`;
      }
    } else if (!t.location && draft.location) t.location = draft.location;
    t.sourceUrl = Sources.shareLink(t);
    return msg;
  }

  // ------------------------------------------------------------------ ratings, favorites, difficulty
  const ME = { id: null, name: "Me" };
  function ratingInfo(t) {
    const r = Object.values(t.ratings || {}).filter((x) => x && x.stars >= 1);
    const avg = r.length ? r.reduce((n, x) => n + x.stars, 0) / r.length : null;
    const mine = t.ratings && t.ratings[ME.id] ? t.ratings[ME.id].stars : 0;
    return { avg, count: r.length, mine };
  }
  const starsText = (avg) => (avg == null ? "" : `★ ${avg.toFixed(1)}`);
  // Merge ratings from someone else's copy: one vote per person, newest wins.
  function mergeRatings(t, incoming) {
    if (!incoming) return 0;
    t.ratings = t.ratings || {};
    let n = 0;
    for (const [rid, r] of Object.entries(incoming)) {
      if (!r || !(r.stars >= 1 && r.stars <= 5)) continue;
      const cur = t.ratings[rid];
      if (!cur || (r.at || 0) > (cur.at || 0)) { t.ratings[rid] = { stars: Math.round(r.stars), name: String(r.name || "").slice(0, 40), at: r.at || Date.now() }; n++; }
    }
    return n;
  }
  const DIFFS = ["Easy", "Moderate", "Hard", "Strenuous"];
  // Shenandoah-style rating: sqrt(2 x gain_ft x miles); falls back to distance alone.
  function difficulty(t) {
    if (t.difficulty && DIFFS.includes(t.difficulty)) return { level: t.difficulty, auto: false };
    const mi = t.distanceM ? t.distanceM / 1609.344 : null;
    if (mi == null) return { level: null, auto: true };
    if (t.gainM != null) {
      const score = Math.sqrt(2 * t.gainM * 3.28084 * mi);
      return { level: score < 50 ? "Easy" : score < 100 ? "Moderate" : score < 150 ? "Hard" : "Strenuous", auto: true };
    }
    return { level: mi < 4 ? "Easy" : mi < 8 ? "Moderate" : mi < 12 ? "Hard" : "Strenuous", auto: true };
  }
  const lengthLabel = (t) => (t.hikeType === "loop" ? "Loop" : t.hikeType === "out-and-back" ? "Round trip" : "Length");
  const linkLabel = (url) => Sources.label(url);

  // ------------------------------------------------------------------ filters (shared by list + map)
  const F_DEFAULT = { minMi: null, maxMi: null, minGain: null, maxGain: null, diffs: [], favorites: false, minRating: 0, hiked: "any", showStranded: false, sort: "recent" };
  let F = { ...F_DEFAULT };
  const unitDist = () => (fmt.metric ? 1000 : 1609.344);
  const unitElev = () => (fmt.metric ? 1 : 0.3048);
  function activeFilterCount() {
    return [F.minMi != null || F.maxMi != null, F.minGain != null || F.maxGain != null, F.diffs.length > 0, F.favorites, F.minRating > 0, F.hiked !== "any"].filter(Boolean).length;
  }
  function applyFilters(trails) {
    const q = (VIEWS.trails.q || "").toLowerCase();
    const hikedSet = new Set(S.hikes.flatMap((h) => Parts.trailIds(h)));
    const out = trails.filter((t) => {
      if (q && !(t.name + " " + (t.region || "")).toLowerCase().includes(q)) return false;
      if (t.stranded && !F.showStranded) return false; // no trailhead, parking or road nearby
      if (F.favorites && !t.favorite) return false;
      if (F.minMi != null || F.maxMi != null) {
        if (!t.distanceM) return false;
        if (F.minMi != null && t.distanceM < F.minMi * 1609.344) return false;
        if (F.maxMi != null && t.distanceM > F.maxMi * 1609.344) return false;
      }
      if (F.minGain != null || F.maxGain != null) {
        if (t.gainM == null) return false;
        if (F.minGain != null && t.gainM < F.minGain) return false;
        if (F.maxGain != null && t.gainM > F.maxGain) return false;
      }
      if (F.diffs.length && !F.diffs.includes(difficulty(t).level)) return false;
      if (F.minRating > 0) { const r = ratingInfo(t); if (r.avg == null || r.avg < F.minRating) return false; }
      if (F.hiked === "yes" && !hikedSet.has(t.id)) return false;
      if (F.hiked === "no" && hikedSet.has(t.id)) return false;
      return true;
    });
    const key = {
      rating: (t) => -(ratingInfo(t).avg ?? -1),
      distance: (t) => t.distanceM ?? 1e12,
      gain: (t) => t.gainM ?? 1e12,
      name: (t) => t.name.toLowerCase(),
      nearest: (t) => Here.to(t) ?? 1e12,
    }[F.sort];
    if (key) out.sort((a, b) => { const x = key(a), y = key(b); return x < y ? -1 : x > y ? 1 : 0; });
    else out.sort((a, b) => (b.favorite ? 1 : 0) - (a.favorite ? 1 : 0) || (b.lastHikedAt || b.createdAt || 0) - (a.lastHikedAt || a.createdAt || 0));
    return out;
  }
  async function openFilters() {
    const ud = unitDist(), ue = unitElev();
    const du = fmt.metric ? "km" : "mi", eu = fmt.metric ? "m" : "ft";
    const num = (v, f) => (v == null ? "" : String(Math.round((v / f) * 10) / 10));
    const res = await sheet(`
      <h3>Filter trails</h3>
      <label>Distance (${du})</label>
      <div class="row"><input type="text" inputmode="decimal" id="fMinD" placeholder="min" value="${num(F.minMi == null ? null : F.minMi * 1609.344, ud)}"><span>to</span><input type="text" inputmode="decimal" id="fMaxD" placeholder="max" value="${num(F.maxMi == null ? null : F.maxMi * 1609.344, ud)}"></div>
      <label>Elevation gain (${eu})</label>
      <div class="row"><input type="text" inputmode="numeric" id="fMinG" placeholder="min" value="${num(F.minGain, ue)}"><span>to</span><input type="text" inputmode="numeric" id="fMaxG" placeholder="max" value="${num(F.maxGain, ue)}"></div>
      <label>Difficulty</label>
      <div class="chips">${DIFFS.map((d) => `<button class="chip ${F.diffs.includes(d) ? "on" : ""}" data-diff="${d}">${d}</button>`).join("")}</div>
      <label>Rating</label>
      <div class="chips">${[[0, "Any"], [3, "3★+"], [4, "4★+"], [4.5, "4.5★+"]].map(([v, l]) => `<button class="chip ${F.minRating === v ? "on" : ""}" data-rating="${v}">${l}</button>`).join("")}</div>
      <label>Hiked</label>
      <div class="chips">${[["any", "Any"], ["no", "Not yet"], ["yes", "Hiked"]].map(([v, l]) => `<button class="chip ${F.hiked === v ? "on" : ""}" data-hiked="${v}">${l}</button>`).join("")}</div>
      <label class="check"><input type="checkbox" id="fFav" ${F.favorites ? "checked" : ""}> ♥ Favorites only</label>
      <label class="check"><input type="checkbox" id="fStranded" ${F.showStranded ? "checked" : ""}> Show trails with no direct access <span class="small muted">(no trailhead, parking or road within 200 m; each has a "via" trail with the way in)</span></label>
      <label>Sort list by</label>
      <select id="fSort">${[["recent", "Favorites & recent"], ["nearest", "Nearest to me"], ["rating", "Rating"], ["distance", "Trail length"], ["gain", "Elevation gain"], ["name", "Name"]].map(([v, l]) => `<option value="${v}" ${F.sort === v ? "selected" : ""}>${l}</option>`).join("")}</select>
      <p class="small muted">Trails missing distance or elevation data are hidden while those filters are set.</p>
      <div class="btn-row"><button class="btn secondary" data-act="clear">Clear all</button><button class="btn" data-act="apply">Show trails</button></div>`,
      (m, close) => {
        const pick = (attr, multi) => $$(`[data-${attr}]`, m).forEach((b) => (b.onclick = () => {
          if (multi) b.classList.toggle("on");
          else { $$(`[data-${attr}]`, m).forEach((x) => x.classList.remove("on")); b.classList.add("on"); }
        }));
        pick("diff", true); pick("rating", false); pick("hiked", false);
        $$("[data-act]", m).forEach((b) => (b.onclick = () => {
          if (b.dataset.act === "clear") return close({ ...F_DEFAULT, sort: F.sort });
          const val = (id, f) => { const v = parseFloat($(id, m).value); return isNaN(v) ? null : v * f; };
          const minD = val("#fMinD", ud), maxD = val("#fMaxD", ud);
          close({
            minMi: minD == null ? null : minD / 1609.344, maxMi: maxD == null ? null : maxD / 1609.344,
            minGain: val("#fMinG", ue), maxGain: val("#fMaxG", ue),
            diffs: $$("[data-diff].on", m).map((x) => x.dataset.diff),
            minRating: +($("[data-rating].on", m)?.dataset.rating || 0),
            hiked: $("[data-hiked].on", m)?.dataset.hiked || "any",
            favorites: $("#fFav", m).checked, showStranded: $("#fStranded", m).checked, sort: $("#fSort", m).value,
          });
        }));
      });
    if (!res) return;
    F = res;
    await DB.kvSet("filters", F);
    render();
  }

  function rateRow(t) {
    const r = ratingInfo(t);
    return `<div class="rate-row">
      <button class="fav ${t.favorite ? "on" : ""}" data-fav="${t.id}" aria-label="Favorite">${t.favorite ? "♥" : "♡"}</button>
      <span class="stars">${[1, 2, 3, 4, 5].map((n) => `<button data-star="${n}" data-tid="${t.id}" class="${n <= r.mine ? "on" : ""}">★</button>`).join("")}</span>
      <span class="small muted">${r.count ? `${r.avg.toFixed(1)} · ${r.count} rating${r.count > 1 ? "s" : ""}` : "Tap to rate"}</span>
    </div>`;
  }
  function bindRateRow(root, after) {
    $$("[data-fav]", root).forEach((b) => (b.onclick = async (e) => {
      e.stopPropagation();
      const t = trailById(b.dataset.fav);
      t.favorite = !t.favorite;
      await DB.save("trails", t);
      await loadAll(); Sync.run(); after ? after() : render();
    }));
    $$("[data-star]", root).forEach((b) => (b.onclick = async (e) => {
      e.stopPropagation();
      const t = trailById(b.dataset.tid);
      const n = +b.dataset.star;
      t.ratings = t.ratings || {};
      if (ratingInfo(t).mine === n) delete t.ratings[ME.id];
      else t.ratings[ME.id] = { stars: n, name: ME.name, at: Date.now() };
      await DB.save("trails", t);
      await loadAll(); Sync.run(); after ? after() : render();
    }));
  }
  function trailBadges(t, hikesCount) {
    const r = ratingInfo(t);
    const d = difficulty(t).level;
    return [
      t.favorite ? `<span class="badge fav-badge">♥</span>` : "",
      r.count ? `<span class="badge star-badge">${starsText(r.avg)}${r.count > 1 ? ` (${r.count})` : ""}</span>` : "",
      d ? `<span class="badge diff-${d.toLowerCase()}">${d}</span>` : "",
      hikesCount ? `<span class="badge">${hikesCount} hike${hikesCount > 1 ? "s" : ""}</span>` : "",
    ].join("");
  }

  // ------------------------------------------------------------------ sharing
  const mapsLink = (lat, lon) => `https://www.google.com/maps/search/?api=1&query=${(+lat).toFixed(6)},${(+lon).toFixed(6)}`;
  const fileSafe = (s) => String(s || "trail").replace(/[^A-Za-z0-9 ._-]/g, "").trim().replace(/\s+/g, "_") || "trail";
  const isoDay = (ts) => { const d = new Date(ts); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

  function trailShare(t) {
    const hasRoute = t.route && t.route.length > 1;
    const head = t.location || (hasRoute ? { lat: t.route[0][0], lon: t.route[0][1] } : null);
    const stats = [hasRoute ? fmt.dist(t.distanceM) : null, t.gainM ? `${fmt.elev(t.gainM)} gain` : null].filter(Boolean).join(" · ");
    const ri = ratingInfo(t);
    const diff = difficulty(t).level;
    const lines = [t.name];
    if (t.region) lines.push(t.region);
    if (stats) lines.push(stats + (diff ? ` · ${diff}` : ""));
    if (ri.count) lines.push(`Rating: ${starsText(ri.avg)} (${ri.count} rating${ri.count > 1 ? "s" : ""} in TrailKeeper)`);
    if (head) lines.push(`Trailhead (Google Maps): ${mapsLink(head.lat, head.lon)}`);
    const link = Sources.shareLink(t);
    if (link) lines.push(`${linkLabel(link)}: ${link}`);
    if (t.notes) lines.push("", t.notes);
    const desc = [t.region ? `Area: ${t.region}` : null, stats || null, "Shared from TrailKeeper"].filter(Boolean).join("\n");
    const gpx = hasRoute || head
      ? Geo.toGPX(t.name, hasRoute ? t.route : [], {
          desc, link: link || null, linkText: link ? linkLabel(link) : "Link",
          waypoint: head ? [head.lat, head.lon] : null, waypointName: `${t.name} trailhead`,
          ext: shareExt(t),
        })
      : null;
    return { title: t.name, text: lines.join("\n"), gpx, fileName: fileSafe(t.name) + ".gpx" };
  }

  // TrailKeeper data carried inside shared GPX files: lets other users merge ratings.
  const shareExt = (t) => ({
    v: 1, tkId: t.id, name: t.name, ratings: t.ratings || {}, difficulty: t.difficulty || null,
    hikeType: t.hikeType || null, distanceM: t.distanceM || null, gainM: t.gainM ?? null,
  });

  function hikeShare(h) {
    const trail = trailById(h.trailId);
    const name = Parts.title(h, trailById);
    const start = h.track && h.track.length ? h.track[0] : null;
    const stats = `${fmt.dist(h.distanceM)} · ${fmt.dur(h.elapsedMs)} · ${fmt.elev(h.gainM)} gain`;
    const lines = [`${name} — hiked ${fmt.date(h.startedAt)}`];
    if (trail && trail.region) lines.push(trail.region);
    lines.push(stats);
    if (start) lines.push(`Start (Google Maps): ${mapsLink(start[0], start[1])}`);
    const link = trail ? Sources.shareLink(trail) : "";
    if (link) lines.push(`${linkLabel(link)}: ${link}`);
    const desc = [trail && trail.region ? `Area: ${trail.region}` : null, `Recorded hike, ${fmt.date(h.startedAt)}`, stats, "Shared from TrailKeeper"].filter(Boolean).join("\n");
    const gpx = h.track && h.track.length > 1
      ? Geo.toGPX(name, h.track, {
          timed: true, desc, breaks: h.breaks, link: link || null, linkText: link ? linkLabel(link) : "Link",
          waypoint: start ? [start[0], start[1]] : null, waypointName: `${name} trailhead`,
          ext: trail ? shareExt(trail) : null,
        })
      : null;
    return { title: `${name} (${fmt.date(h.startedAt)})`, text: lines.join("\n"), gpx, fileName: `${fileSafe(name)}_${isoDay(h.startedAt)}.gpx` };
  }

  async function copyText(label, text) {
    let ok = false;
    if (Native.has) ok = Native.call("copyText", label, text) !== false;
    else { try { await navigator.clipboard.writeText(text); ok = true; } catch { /* no clipboard */ } }
    toast(ok ? "Copied — paste it into a text or email" : "Couldn't copy to the clipboard");
  }

  async function shareGpxFile(s) {
    const body = `${s.text}\n\nGPX route attached — opens in TrailKeeper, Gaia GPS, AllTrails, OsmAnd and most hiking apps.`;
    if (Native.has) { Native.call("shareFile", s.fileName, "application/gpx+xml", s.gpx, body, s.title); return; }
    const file = new File([s.gpx], s.fileName, { type: "application/gpx+xml" });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: s.title, text: body }); } catch { /* cancelled */ }
      return;
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(file);
    a.download = s.fileName;
    a.click();
    toast("GPX file downloaded");
  }

  async function shareFlow(s) {
    const opts = [];
    if (s.gpx) {
      opts.push({ label: "Send with GPX file", sub: "Email, Messages, Drive… summary plus a .gpx attachment", value: "file" });
      opts.push({ label: "Copy as text", sub: "Summary + GPX data, ready to paste into a text or email", value: "copy" });
    }
    opts.push({ label: s.gpx ? "Copy summary only" : "Copy summary", sub: "Name, stats and map links — short enough for any text", value: "summary" });
    const v = await choose(`Share ${s.title}`, opts);
    if (v === "file") await shareGpxFile(s);
    else if (v === "copy") await copyText(s.title, `${s.text}\n\n--- GPX route (save as ${s.fileName}, or paste into TrailKeeper → Add trail) ---\n${s.gpx}`);
    else if (v === "summary") await copyText(s.title, s.text);
  }

  // ------------------------------------------------------------------ Garmin watch
  // Hikes are recorded on the watch; it streams live points while this app is open and
  // keeps the full track until we confirm ("ack") that we have all of it.
  const Watch = {
    live: null, // {id, tr, start, state, pts: [[lat,lon,ele,t]], marks, last}
    lastTrailPush: 0,
    rx: {},      // hikes coming in from the watch: id -> {got, total, name, at}
    cache: {},   // id -> transfer record (kept in memory, written after each batch)
    dirty: new Set(),
    async rec(id) {
      if (!this.cache[id]) this.cache[id] = (await DB.kvGet("wx_" + id, null)) || { pts: {}, meta: null };
      return this.cache[id];
    },
    async flush() {
      for (const id of this.dirty) await DB.kvSet("wx_" + id, this.cache[id] || null);
      this.dirty.clear();
    },
    receiving() {
      const list = Object.values(this.rx).filter((r) => Date.now() - r.at < 10 * 60e3);
      return list.length ? list[0] : null;
    },
    has() { return Native.has && typeof A.watchPoll === "function"; },
    status() { try { return JSON.parse(Native.call("watchStatus") || "null"); } catch { return null; } },
    send(o) { return this.has() ? Native.call("watchSend", JSON.stringify(o)) : false; },
    start() {
      if (!this.has()) return;
      setInterval(() => this.poll(), 2500);
      setTimeout(() => { this.send({ t: "sync" }); this.pushTrails(); }, 4000);
      document.addEventListener("visibilitychange", () => { if (!document.hidden) { Native.call("watchRefresh"); this.send({ t: "sync" }); this.pushTrails(); } });
    },
    async poll() {
      let msgs = [];
      try { msgs = JSON.parse(Native.call("watchPoll") || "[]"); } catch { msgs = []; }
      for (const m of msgs) { try { await this.handle(m); } catch (e) { console.error("watch msg", e); } }
      if (this.dirty.size) await this.flush();
      if (msgs.some((m) => m.t === "pts")) this.refreshUi();
    },
    async handle(m) {
      if (m.t === "hello") {
        // small watches (Instinct 2, ~96 KB for apps) get fewer, simpler trails
        if (m.mem) { this.watchMem = m.mem; await DB.kvSet("watchMem", m.mem); }
        await this.pushTrails(true);
        this.send({ t: "sync" });
      } else if (m.t === "state" && (m.state === "saved" || m.state === "discarded")) {
        // hike finished on the watch: stop showing it as live right away
        const name = this.live && this.live.id === m.id && this.live.tr ? trailById(this.live.tr)?.name : null;
        if (this.live && this.live.id === m.id) this.live = null;
        if (m.state === "saved") {
          this.rx[m.id] = { id: m.id, got: 0, total: null, name: name || "your hike", at: Date.now() };
          toast("Hike saved on your Garmin. Receiving the track…", 3500);
        } else {
          delete this.rx[m.id];
          toast("Hike discarded on your Garmin", 3000);
        }
        this.refreshUi(true);
      } else if (m.t === "state") {
        if (!this.live || this.live.id !== m.id) this.live = { id: m.id, tr: m.tr || null, start: (m.start || Date.now() / 1000) * 1000, pts: [], marks: [] };
        this.live.state = m.state;
        this.live.last = Date.now();
        this.refreshUi();
      } else if (m.t === "live") {
        if (!this.live || this.live.id !== m.id) this.live = { id: m.id, tr: m.tr || null, start: Date.now(), state: "recording", pts: [], marks: [] };
        const p = m.p || [];
        for (let k = 0; k + 3 < p.length; k += 4) this.live.pts[m.i + k / 4] = [p[k], p[k + 1], p[k + 2] <= -9999 ? null : p[k + 2], p[k + 3] * 1000];
        this.live.last = Date.now();
        this.refreshUi();
      } else if (m.t === "mark") {
        if (this.live && this.live.id === m.id) this.live.marks.push([m.m[0] * 1000, m.m[1], m.m[2]]);
      } else if (m.t === "pts") {
        const rec = await this.rec(m.id);
        const p = m.p || [];
        for (let k = 0; k + 3 < p.length; k += 4) rec.pts[m.i + k / 4] = [p[k], p[k + 1], p[k + 2], p[k + 3]];
        this.dirty.add(m.id);
        if (this.live && this.live.id === m.id) this.live = null; // track is coming: the hike is over
        const r = this.rx[m.id] || (this.rx[m.id] = { id: m.id, got: 0, total: null, name: "your hike", at: Date.now() });
        r.got = Object.keys(rec.pts).length;
        r.at = Date.now();
      } else if (m.t === "done") {
        const meta = m.meta;
        const rec = await this.rec(meta.id);
        rec.meta = meta;
        this.dirty.add(meta.id);
        await this.flush();
        await this.finalize(meta.id);
      }
    },
    async finalize(wid) {
      const key = "wx_" + wid;
      const rec = await this.rec(wid);
      if (!rec || !rec.meta) return;
      const meta = rec.meta;
      const hid = "garmin-" + wid;
      const forget = async () => { delete this.cache[wid]; delete this.rx[wid]; await DB.kvSet(key, null); };
      if (await DB.get("hikes", hid)) { this.send({ t: "ack", id: wid }); await forget(); this.refreshUi(true); return; }
      const idx = Object.keys(rec.pts).map(Number).sort((a, b) => a - b);
      if (idx.length < (meta.npts || 0)) {
        // missing pieces: ask the watch to send this hike again
        const r = this.rx[wid] || (this.rx[wid] = { id: wid, name: meta.name || "your hike" });
        Object.assign(r, { got: idx.length, total: meta.npts, at: Date.now() });
        this.send({ t: "sync" });
        this.refreshUi();
        return;
      }
      const track = idx.map((i) => { const p = rec.pts[i]; return [p[0], p[1], p[2] <= -9999 ? null : Math.round(p[2] * 10) / 10, p[3] * 1000]; });
      const marks = [];
      const mk = meta.marks || [];
      for (let k = 0; k + 2 < mk.length; k += 3) marks.push([mk[k] * 1000, mk[k + 1], mk[k + 2]]);
      const trail = meta.tr ? trailById(meta.tr) : null;
      const st = Geo.trackStats(track);
      const hike = {
        id: hid, trailId: trail ? trail.id : null, name: trail ? trail.name : meta.name || `Hike ${fmt.date(meta.start * 1000)}`,
        startedAt: meta.start * 1000, endedAt: meta.end * 1000,
        track: Geo.simplify(track, 2), distanceM: Math.round(meta.dist || st.distanceM),
        gainM: meta.asc >= 0 ? Math.round(meta.asc) : Math.round(st.gainM),
        movingMs: meta.timer || st.movingMs, elapsedMs: (meta.end - meta.start) * 1000,
        avgHr: meta.hr > 0 ? meta.hr : null, marks, source: "garmin", createdAt: Date.now(),
      };
      await DB.save("hikes", hike);
      if (trail) { trail.lastHikedAt = Math.max(trail.lastHikedAt || 0, hike.startedAt); await DB.save("trails", trail); }
      const linked = await linkPhotosToHike(hike);
      if (linked) hike.linkedPhotos = linked;
      this.send({ t: "ack", id: wid });
      await forget();
      if (this.live && this.live.id === wid) this.live = null;
      await loadAll();
      const drive = Trim.suggest(hike).length > 0;
      toast(`Hike received from your Garmin: ${hike.name}${hike.linkedPhotos ? ` · ${hike.linkedPhotos} photo${hike.linkedPhotos > 1 ? "s" : ""} added to it` : ""}${drive ? " (looks like it includes a drive; open it to trim)" : ""}`, 5000);
      const v = stack[stack.length - 1]?.view;
      if (v === "trails" || v === "record" || v === "trail" || v === "hikes") render();
      Sync.run();
    },
    // The 12 trails nearest to the phone go to the watch (favorites & recent if location is unknown).
    async pushTrails(force) {
      if (!this.has()) return;
      if (!force && Date.now() - this.lastTrailPush < 10 * 60e3) return;
      this.lastTrailPush = Date.now();
      const here = Here.fresh(10 * 60e3) ? Here.pos : (await Here.refresh()) || Here.pos;
      if (this.watchMem == null) this.watchMem = await DB.kvGet("watchMem", null);
      const small = this.watchMem != null && this.watchMem < 200000;
      const maxTrails = small ? 8 : 12, maxPts = small ? 60 : 120;
      const withPath = S.trails.filter((t) => t.route && t.route.length > 1);
      let picks;
      if (here) {
        picks = withPath.map((t) => [t, Here.to(t) ?? 1e12]).sort((a, b) => a[1] - b[1]).slice(0, maxTrails).map((x) => x[0]);
        this.pushedFrom = { lat: here.lat, lon: here.lon };
      } else {
        const score = (t) => (t.favorite ? 4 : 0) + (t.offline ? 2 : 0) + (t.lastHikedAt ? 1 : 0);
        picks = withPath.sort((a, b) => score(b) - score(a) || (b.lastHikedAt || b.createdAt || 0) - (a.lastHikedAt || a.createdAt || 0)).slice(0, maxTrails);
      }
      const list = picks.map((t) => {
        let r = t.route, tol = 5;
        while (r.length > maxPts && tol < 300) { r = Geo.simplify(t.route, tol); tol *= 1.6; }
        const flat = [];
        for (const p of r) flat.push(Math.round(p[0] * 1e5) / 1e5, Math.round(p[1] * 1e5) / 1e5);
        const h = trailHead(t);
        return { id: t.id, n: t.name.slice(0, 40), d: Math.round(t.distanceM || 0), h: h ? [Math.round(h[0] * 1e5) / 1e5, Math.round(h[1] * 1e5) / 1e5] : null, r: flat };
      });
      this.send({ t: "trails", list });
    },
    // moved a few km since the last list: send the watch the new nearest trails
    onMove(pos) {
      if (!this.pushedFrom || !this.has()) return;
      if (Geo.dist([pos.lat, pos.lon], [this.pushedFrom.lat, this.pushedFrom.lon]) > 3000 && Date.now() - this.lastTrailPush > 60e3) this.pushTrails(true);
    },
    refreshUi(full) {
      const v = stack[stack.length - 1]?.view;
      if (full && (v === "record" || v === "trails" || v === "hikes") && !$("#modal").innerHTML) { render(); return; }
      const rc = $("#rxCard");
      if (rc) { if (this.receiving()) rc.outerHTML = rxCard(); else render(); }
      else if (this.receiving() && ((v === "trails" && VIEWS.trails.mode !== "map") || v === "hikes") && !$("#modal").innerHTML && document.activeElement?.id !== "q") render();
      if (v === "record" && VIEWS.record.updateWatch) VIEWS.record.updateWatch();
      else if (v === "record" && !Rec.active && this.liveActive()) render();
      if (v === "trails" && VIEWS.trails.mode !== "map" && !$("#liveCard") && this.liveActive() && !$("#modal").innerHTML) render();
      $("#recordTab").classList.toggle("live", !!(Rec.active || this.liveActive()));
    },
    liveActive() { return !!(this.live && this.live.state !== "done" && Date.now() - (this.live.last || 0) < 15 * 60e3); },
  };

  // ------------------------------------------------------------------ views
  const VIEWS = {};

  // "Receiving hike from your Garmin" status card
  const rxCard = () => {
    const r = Watch.receiving();
    if (!r) return "";
    const pct = r.total ? Math.min(99, Math.round((r.got / r.total) * 100)) : null;
    return `<div class="card row live-watch" id="rxCard"><span style="font-size:22px">&#8986;</span><div class="grow"><b>Receiving ${esc(r.name)} from your Garmin…</b><br>
      <span class="small muted">${pct != null ? `${pct}% · ` : r.got ? `${r.got} points so far · ` : ""}keep TrailKeeper open on the watch until it says "Sent"</span>
      ${pct != null ? `<div class="progress" style="margin-top:6px"><div style="width:${pct}%"></div></div>` : ""}</div></div>`;
  };

  const trailHead = (t) =>
    t.location ? [t.location.lat, t.location.lon] : t.route && t.route.length ? [t.route[0][0], t.route[0][1]] : null;
  const listTop = (mode) => `
      <div class="list-top">
        <input type="text" class="search" id="q" placeholder="Search your trails" value="${esc(VIEWS.trails.q || "")}">
        <button class="filter-btn ${activeFilterCount() ? "on" : ""}" id="filterBtn" aria-label="Filter"><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" style="vertical-align:-3px"><path d="M3 4h18l-7 8.5V19l-4 2v-8.5z"/></svg>${activeFilterCount() ? `<b>${activeFilterCount()}</b>` : ""}</button>
        <div class="seg"><button data-mode="list" class="${mode === "list" ? "on" : ""}">List</button><button data-mode="map" class="${mode === "map" ? "on" : ""}">Map</button></div>
      </div>`;
  const bindListTop = () => {
    $("#q").oninput = (e) => { VIEWS.trails.q = e.target.value; const pos = e.target.selectionStart; render(); const n = $("#q"); n.focus(); n.setSelectionRange(pos, pos); };
    $$(".seg [data-mode]").forEach((b) => (b.onclick = async () => { VIEWS.trails.mode = b.dataset.mode; await DB.kvSet("trailsMode", b.dataset.mode); render(); }));
    $("#filterBtn").onclick = openFilters;
    if ($("#clearF")) $("#clearF").onclick = async () => { F = { ...F_DEFAULT, sort: F.sort }; await DB.kvSet("filters", F); render(); };
    if ($("#showStr")) $("#showStr").onclick = async (e) => { e.preventDefault(); F = { ...F, showStranded: true }; await DB.kvSet("filters", F); render(); };
  };
  const filterNote = (shown, total) =>
    activeFilterCount() || VIEWS.trails.q ? `<div class="filter-note">Showing ${shown} of ${total} trails${activeFilterCount() ? ` · <a href="#" id="clearF">clear filters</a>` : ""}</div>`
      : !F.showStranded && S.trails.some((t) => t.stranded) ? `<div class="filter-note">${S.trails.filter((t) => t.stranded).length} trail${S.trails.filter((t) => t.stranded).length > 1 ? "s" : ""} with no direct access hidden · <a href="#" id="showStr">show</a></div>` : "";

  VIEWS.trails = () => {
    if (VIEWS.trails.mode === "map") return trailsMap();
    setTitle("TrailKeeper");
    const q = VIEWS.trails.q || "";
    const near = F.sort === "nearest";
    if (near && !Here.fresh() && !Here.busy) {
      const before = Here.pos && Here.pos.at;
      Here.refresh().then(() => {
        const v = stack[stack.length - 1]?.view;
        if (Here.pos && Here.pos.at !== before && v === "trails" && VIEWS.trails.mode !== "map" && !$("#modal").innerHTML && document.activeElement?.id !== "q") render();
      });
    }
    const list = applyFilters(S.trails);
    app.innerHTML = `
      ${Rec.active ? `<div class="card row live-rec" id="liveCard"><span style="font-size:22px">&#9679;</span><div class="grow"><b>Recording a hike</b><br><span class="small muted">Tap to open</span></div></div>` : ""}
      ${rxCard()}
      ${!Rec.active && Watch.liveActive() ? `<div class="card row live-watch" id="liveCard"><span style="font-size:22px">&#8986;</span><div class="grow"><b>Hike in progress on your Garmin</b><br><span class="small muted">Tap to follow along</span></div></div>` : ""}
      ${listTop("list")}
      ${filterNote(list.length, S.trails.length)}
      ${near && !Here.pos ? `<div class="filter-note">Finding your location to sort by distance…</div>` : ""}
      ${list.length ? list.map((t) => {
        const hikes = S.hikes.filter((h) => Parts.onTrail(h, t.id));
        const nPh = photosFor({ trailId: t.id }).length;
        return `<div class="card trail-item" data-id="${t.id}">
          <div class="thumb" data-cover="${t.id}">&#9968;</div>
          <div class="grow"><h3>${esc(t.name)}</h3>
            <div class="small muted">${near && Here.to(t) != null ? `<b>${fmt.dist(Here.to(t))} away</b> · ` : ""}${esc(t.region || "")}${t.distanceM ? ` · ${fmt.dist(t.distanceM)}` : ""}${t.gainM ? ` · ${fmt.elev(t.gainM)} gain` : ""}</div>
            <div class="badges">
              ${trailBadges(t, hikes.length)}
              ${nPh ? `<span class="badge">${nPh} photos</span>` : ""}
              ${t.offline ? `<span class="badge">offline map</span>` : ""}
              ${!t.route || t.route.length < 2 ? `<span class="badge warn">no path yet</span>` : ""}
            </div></div></div>`;
      }).join("") : `<div class="empty"><div class="big">&#9968;</div><p>${q || activeFilterCount() ? "No trails match your search or filters." : "No trails yet.<br>Share a trail from the AllTrails app to TrailKeeper, or tap <b>Add trail</b>."}</p></div>`}
      <div style="height:70px"></div>
      <button class="fab" id="addTrail">+ Add trail</button>`;
    bindListTop();
    $("#addTrail").onclick = () => go("add");
    if ($("#liveCard")) $("#liveCard").onclick = () => go("record", {}, { root: true });
    $$(".trail-item").forEach((el) => (el.onclick = () => go("trail", { id: el.dataset.id })));
    $$("[data-cover]").forEach(async (el) => {
      const ph = photosFor({ trailId: el.dataset.cover });
      if (!ph.length) return;
      const src = await photoSrc(ph[ph.length - 1], "t");
      if (src) { el.style.backgroundImage = `url("${src}")`; el.textContent = ""; }
    });
  };

  // Map of all saved trailheads, clustered when zoomed out; tap one for its card.
  function trailsMap() {
    setTitle("TrailKeeper");
    app.className = "full";
    const q = VIEWS.trails.q || "";
    const filtered = applyFilters(S.trails);
    const list = filtered.filter(trailHead);
    const noLoc = filtered.length - list.length;
    app.innerHTML = `
      ${listTop("map")}
      <div class="map" id="tmap">
        <div class="map-legend"><span><i style="background:#2b8a3e"></i>Hiked</span><span><i style="background:#e8590c"></i>Not yet</span>${activeFilterCount() || q ? `<span><b>${list.length}</b> of ${S.trails.length}</span>` : ""}${noLoc ? `<span class="muted">${noLoc} without location</span>` : ""}</div>
        <div class="map-tools"><button id="locBtn" title="My location">&#9678;</button><button id="fitBtn" title="Show all trails">&#10530;</button><button id="layerBtn" title="Map layer">&#9638;</button></div>
        <div class="map-card" id="tcard" hidden></div>
      </div>`;
    bindListTop();
    const map = makeMap($("#tmap"));
    map.doubleTapZoom = true;
    const hiked = new Set(S.hikes.flatMap((h) => Parts.trailIds(h)));
    let selected = VIEWS.trails.selected && list.find((t) => t.id === VIEWS.trails.selected) ? VIEWS.trails.selected : null;
    let me = MyLoc.pos;
    let shown = [];
    let wantCenter = false;

    map.beforeDraw = () => {
      const R = 44; // px: pins/bubbles closer than this merge into one bubble
      const lines = [];
      const pts = [];
      for (const t of list) {
        const ll = trailHead(t);
        const [x, y] = map.project(ll[0], ll[1]);
        if (x < -80 || y < -80 || x > map.w + 80 || y > map.h + 80) continue;
        if (map.zoom >= 12 && t.route && t.route.length > 1 && t.id !== selected) {
          lines.push({ points: t.route, color: hiked.has(t.id) ? "rgba(43,138,62,.7)" : "rgba(232,89,12,.7)", width: 3 });
        }
        if (t.id !== selected) pts.push({ t, ll, x, y });
      }
      // greedy clustering, then merge bubbles that still touch
      let groups = [];
      for (const p of pts) {
        const g = groups.find((g) => Math.hypot(g.x - p.x, g.y - p.y) < R);
        if (g) { g.items.push(p); g.x = (g.x * (g.items.length - 1) + p.x) / g.items.length; g.y = (g.y * (g.items.length - 1) + p.y) / g.items.length; }
        else groups.push({ x: p.x, y: p.y, items: [p] });
      }
      for (let merged = true; merged; ) {
        merged = false;
        for (let i = 0; i < groups.length && !merged; i++) {
          for (let j = i + 1; j < groups.length; j++) {
            const a = groups[i], b = groups[j];
            if (Math.hypot(a.x - b.x, a.y - b.y) < R) {
              const n = a.items.length + b.items.length;
              a.x = (a.x * a.items.length + b.x * b.items.length) / n;
              a.y = (a.y * a.items.length + b.y * b.items.length) / n;
              a.items.push(...b.items);
              groups.splice(j, 1);
              merged = true;
              break;
            }
          }
        }
      }
      const sel = selected ? list.find((t) => t.id === selected) : null;
      if (sel && sel.route && sel.route.length > 1) lines.push({ points: sel.route, color: "#d9480f", width: 5 });
      const markers = [];
      for (const g of groups) {
        if (g.items.length === 1) {
          const { t, ll } = g.items[0];
          markers.push({ type: "pin", lat: ll[0], lon: ll[1], id: t.id, color: hiked.has(t.id) ? "#2b8a3e" : "#e8590c", name: map.zoom >= 13 ? t.name : null });
        } else {
          const ll = map.unproject(g.x, g.y);
          markers.push({ type: "cluster", lat: ll[0], lon: ll[1], count: g.items.length, members: g.items.map((p) => p.ll), ids: g.items.map((p) => p.t.id) });
        }
      }
      if (sel) {
        const ll = trailHead(sel);
        markers.push({ type: "pin", lat: ll[0], lon: ll[1], id: sel.id, selected: true, color: hiked.has(sel.id) ? "#2b8a3e" : "#e8590c", name: sel.name });
      }
      if (me) markers.push({ type: "me", lat: me.lat, lon: me.lon, acc: me.acc });
      map.lines = lines;
      map.markers = markers;
      shown = markers;
      window.__tkMarkers = markers.map((m) => ({ type: m.type, count: m.count, id: m.id, xy: map.project(m.lat, m.lon) }));
    };

    // Tapping a number bubble lists its trails in a strip you scroll left to right; tap one to
    // select it. (Trails that share a trailhead never separate however far you zoom in.)
    let pickIds = null;
    const showPicker = () => {
      const card = $("#tcard");
      const ts = (pickIds || []).map((id) => list.find((x) => x.id === id)).filter(Boolean)
        .sort((a, b) => (a.distanceM || 1e12) - (b.distanceM || 1e12));
      if (!ts.length) { pickIds = null; card.hidden = true; return; }
      const hiked = new Set(S.hikes.flatMap((h) => Parts.trailIds(h)));
      card.hidden = false;
      card.innerHTML = `
        <div class="row" style="margin-bottom:6px"><b class="grow">${ts.length} trails here</b><button class="link-btn" id="pkClose" aria-label="Close">&#10005;</button></div>
        <div class="pick-strip">${ts.map((t) => `
          <button class="pick-card" data-pick="${t.id}">
            <span class="pick-dot" style="background:${hiked.has(t.id) ? "#2b8a3e" : "#e8590c"}"></span>
            <b>${esc(t.name)}</b>
            <span class="small">${t.distanceM ? fmt.dist(t.distanceM) + (t.hikeType === "loop" ? " loop" : t.hikeType ? " round trip" : "") : "Length unknown"}</span>
            <span class="small muted">${t.gainM != null ? `${fmt.elev(t.gainM)} gain` : "Gain unknown"}</span>
          </button>`).join("")}</div>`;
      $("#pkClose").onclick = () => { pickIds = null; card.hidden = true; };
      $$("[data-pick]", card).forEach((b) => (b.onclick = () => {
        selected = b.dataset.pick;
        VIEWS.trails.selected = selected;
        showCard();
        map.draw();
      }));
    };

    const showCard = async () => {
      const card = $("#tcard");
      const t = selected && list.find((x) => x.id === selected);
      if (!t) { if (pickIds) showPicker(); else card.hidden = true; return; }
      const hikes = S.hikes.filter((h) => Parts.onTrail(h, t.id));
      const nPh = photosFor({ trailId: t.id }).length;
      card.hidden = false;
      card.innerHTML = `
        <div class="trail-item"><div class="thumb" id="tcover">&#9968;</div>
          <div class="grow"><h3>${esc(t.name)}</h3>
            <div class="small muted">${esc(t.region || "")}${t.distanceM ? ` · ${fmt.dist(t.distanceM)}${t.hikeType === "loop" ? " loop" : t.hikeType ? " round trip" : ""}` : ""}${t.gainM ? ` · ${fmt.elev(t.gainM)} gain` : ""}</div>
            <div class="badges">
              ${trailBadges({ ...t, favorite: false }, 0)}
              <span class="badge${hikes.length ? "" : " warn"}">${hikes.length ? `Hiked ${hikes.length}× · last ${fmt.date(hikes[0].startedAt)}` : "Not hiked yet"}</span>
              ${nPh ? `<span class="badge">${nPh} photos</span>` : ""}${t.offline ? `<span class="badge">offline map</span>` : ""}
              ${me ? `<span class="badge">${fmt.dist(Geo.dist([me.lat, me.lon], trailHead(t)))} away</span>` : ""}
            </div></div></div>
        ${rateRow(t)}
        ${pickIds && pickIds.includes(t.id) && pickIds.length > 1 ? `<button class="link-btn small" id="cBack">&#8249; All ${pickIds.length} trails here</button>` : ""}
        <div class="row"><button class="btn secondary" id="cOpen" style="flex:1">Open trail</button><button class="btn" id="cStart" style="flex:1;background:var(--accent);color:var(--on-accent)">&#9654; Start hike</button></div>`;
      bindRateRow(card);
      if ($("#cBack")) $("#cBack").onclick = () => { selected = null; VIEWS.trails.selected = null; showPicker(); map.draw(); };
      $("#cOpen").onclick = () => go("trail", { id: t.id });
      $("#cStart").onclick = () => Rec.start(t.id);
      const ph = photosFor({ trailId: t.id });
      if (ph.length) {
        const src = await photoSrc(ph[ph.length - 1], "t");
        const el = $("#tcover");
        if (src && el) { el.style.backgroundImage = `url("${src}")`; el.textContent = ""; }
      }
    };

    map.onTap = (ll) => {
      const [px, py] = map.project(ll[0], ll[1]);
      let best = null, bestD = 30;
      for (const m of shown) {
        if (m.type !== "pin" && m.type !== "cluster") continue;
        const [x, y] = map.project(m.lat, m.lon);
        const d = Math.hypot(x - px, (m.type === "pin" ? y - 20 : y) - py); // pins are drawn above their point
        if (d < bestD) { bestD = d; best = m; }
      }
      if (best && best.type === "cluster") {
        selected = null;
        pickIds = best.ids;
      } else {
        selected = best ? best.id : null;
        if (!best || !(pickIds || []).includes(best.id)) pickIds = null;
      }
      VIEWS.trails.selected = selected;
      showCard();
      map.draw();
    };

    const saveView = () => DB.kvSet("mapView", { center: map.center, zoom: map.zoom });
    let saveTimer;
    map.onMove = () => { clearTimeout(saveTimer); saveTimer = setTimeout(saveView, 600); };
    cleanups.push(() => { clearTimeout(saveTimer); saveView(); });
    const fitAll = () => {
      const heads = list.map(trailHead);
      if (heads.length) map.fit(heads, 50); else map.setView([32.9, -117.0], 9);
    };
    $("#fitBtn").onclick = () => { fitAll(); saveView(); };
    $("#layerBtn").onclick = async () => { S.layer = S.layer === "topo" ? "imagery" : "topo"; await DB.kvSet("layer", S.layer); map.draw(); };
    const unsubLoc = MyLoc.on((p) => {
      const first = !me;
      me = p;
      if (wantCenter) { wantCenter = false; map.setView([me.lat, me.lon], Math.max(map.zoom, 12)); saveView(); toast("Showing trails around you"); }
      if (first) showCard();
      map.draw();
    });
    cleanups.push(unsubLoc);
    $("#locBtn").onclick = () => {
      if (!navigator.geolocation) return toast("Location isn't available");
      if (me) { map.setView([me.lat, me.lon], Math.max(map.zoom, 12)); saveView(); return; }
      wantCenter = true;
      toast("Finding your location…");
    };
    DB.kvGet("mapView", null).then((v) => {
      if (q && list.length) fitAll();
      else if (v && v.center) map.setView(v.center, v.zoom);
      else fitAll();
      showCard();
    });
  }

  VIEWS.add = (params) => {
    setTitle("Add trail");
    const draft = { id: Geo.uuid(), name: "", region: "", sourceUrl: "", location: null, route: null, createdAt: Date.now() };
    app.innerHTML = `
      <div class="card">
        <label for="link">Trail link (FriendHike, Gaia GPS, AllTrails or Wikiloc), or a trail someone shared with you (text or GPX)</label>
        <textarea id="link" placeholder="https://friendhike.com/trails/usa/…  or  https://www.gaiagps.com/hike/…"></textarea>
        <div class="btn-row"><button class="btn" id="parse">Read</button><button class="btn secondary" id="gpxOnly">Import GPX file</button></div>
        <p class="small muted">The link gives the trail's name (and area, for FriendHike and AllTrails). For the exact path, attach the GPX file from the trail's page ("Download GPX" on FriendHike, Gaia GPS or Wikiloc, "Download route" with AllTrails+), trace it on the map, or record it on your first hike.</p>
      </div>
      <div id="details" hidden>
        <div class="card">
          <label for="name">Trail name</label><input type="text" id="name">
          <label for="region">Area</label><input type="text" id="region">
          <div class="small muted" id="locNote" style="margin-top:8px"></div>
        </div>
        <div class="map" id="map"></div>
        <p class="small muted" style="margin-top:-4px">Tap the map to place the trailhead if the pin is wrong.</p>
        <div class="btn-row"><button class="btn secondary" id="attach">Attach GPX</button><button class="btn" id="save">Save trail</button></div>
      </div>`;
    let map = null;
    const showDetails = () => {
      $("#details").hidden = false;
      $("#name").value = draft.name || "";
      $("#region").value = draft.region || "";
      if (!map) {
        map = makeMap($("#map"));
        map.onTap = (ll) => { draft.location = { lat: ll[0], lon: ll[1] }; $("#locNote").textContent = "Trailhead set from map."; drawDraft(); };
      }
      drawDraft(true);
    };
    const drawDraft = (fit) => {
      map.lines = draft.route ? [{ points: draft.route, color: "#e8590c" }] : [];
      map.markers = draft.location ? [{ lat: draft.location.lat, lon: draft.location.lon }] : [];
      if (fit && draft.route) map.fit(draft.route);
      else if (fit && draft.location) map.setView([draft.location.lat, draft.location.lon], 14);
      map.draw();
    };
    const parse = async (text) => {
      // 1) pasted GPX data (e.g. a TrailKeeper "Copy as text" message)
      const gpxText = Geo.extractGPX(text);
      if (gpxText) {
        let g;
        try { g = Geo.parseGPX(gpxText); } catch (e) { toast(e.message); return; }
        if (await offerMergeShared(g, (g.name || "").replace(/\s+trailhead$/i, ""))) return;
        draft.name = "";
        applyGpx(draft, g);
        for (const u of text.replace(gpxText, "").match(/https?:\/\/[^\s"'<>]+/gi) || []) {
          const k = Sources.kindOfUrl(u);
          if (k && !Sources.linksOf(draft)[k]) Sources.setLink(draft, u.replace(/[).,]+$/, ""));
        }
        showDetails();
        $("#locNote").textContent = draft.route ? `Path imported from the pasted GPX: ${fmt.dist(draft.distanceM)}.` : "Trailhead imported from the pasted GPX.";
        return;
      }
      // 2) a shared summary with a Google Maps trailhead link (no GPX)
      const maps = text.match(/google\.[a-z.]+\/maps\/search\/\?api=1&query=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/i);
      let info = Sources.parseLink(text) || Geo.parseAllTrails(text);
      if (!info && maps) {
        const first = text.trim().split("\n")[0].replace(/\s+[—-]\s+hiked .*$/i, "").trim();
        info = { url: null, name: first.slice(0, 80), region: null, slug: null, isShort: false };
      }
      if (!info) { toast("That doesn't look like a FriendHike, Gaia GPS, AllTrails or Wikiloc link, or a shared trail."); return; }
      if (info.isShort && info.url) {
        toast("Short link – asking home server to expand it…");
        const full = await resolveShort(info.url);
        if (full) info = { ...Geo.parseAllTrails(full), name: info.name || Geo.parseAllTrails(full).name };
        else if (!info.name) { toast("Couldn't expand the short link away from home. Type the name below."); }
      }
      const dup = S.trails.find((t) => (info.slug && t.slug === info.slug) || (info.url && Object.values(Sources.linksOf(t)).includes(info.url)) || (info.name && t.name.toLowerCase() === info.name.toLowerCase()));
      if (dup && (await confirmBox(`You already saved ${dup.name}. Open it instead?`, "Open it"))) {
        return go("trail", { id: dup.id }, { replace: true });
      }
      draft.sourceUrl = "";
      draft.links = {};
      if (info.url && Sources.setLink(draft, info.url)) draft.enteredFrom = Sources.kindOfUrl(info.url);
      draft.name = info.name || "";
      draft.region = info.region || "";
      draft.slug = info.slug || null;
      showDetails();
      if (maps) {
        draft.location = { lat: +maps[1], lon: +maps[2] };
        $("#locNote").textContent = "Trailhead taken from the shared Google Maps link.";
        drawDraft(true);
      } else if (draft.name) {
        $("#locNote").textContent = "Looking up the trail location…";
        const loc = await geocode(draft.name, draft.region);
        if (loc && !draft.route) {
          draft.location = { lat: loc.lat, lon: loc.lon };
          $("#locNote").textContent = `Approximate location found: ${loc.label.split(",").slice(0, 3).join(",")}. Adjust by tapping the map.`;
          drawDraft(true);
        } else if (!loc) {
          $("#locNote").textContent = "Couldn't find the location automatically (offline?). Tap the map to set the trailhead, or attach a GPX.";
        }
      }
    };
    $("#parse").onclick = () => parse($("#link").value);
    $("#gpxOnly").onclick = async () => {
      if (await importGpxInto(draft)) { showDetails(); toast(`Path imported: ${fmt.dist(draft.distanceM)}`); }
    };
    const onClick = async (e) => {
      if (e.target.id === "attach") {
        if (await importGpxInto(draft)) { drawDraft(true); toast(`Path attached: ${fmt.dist(draft.distanceM)}`); }
      } else if (e.target.id === "save") {
        draft.name = $("#name").value.trim() || "Untitled trail";
        draft.region = $("#region").value.trim();
        if (draft.route && !draft.pathSource) Sources.setOwnPath(draft, "manual");
        const same = S.trails.find((t) => !t.deleted && Sources.sameHike(t, draft));
        if (same && (await confirmBox(`This looks like ${same.name}, which you already have. Add this ${draft.route ? "trail's link and path" : "link"} to it instead of saving a second copy?`, "Add to it"))) {
          const msg = mergeIntoTrail(same, draft);
          await DB.save("trails", same);
          await loadAll();
          go("trail", { id: same.id }, { replace: true });
          Sync.run();
          if (msg) toast(msg, 4000);
          return;
        }
        await DB.save("trails", draft);
        await loadAll();
        go("trail", { id: draft.id }, { replace: true });
        Sync.run();
      }
    };
    app.addEventListener("click", onClick);
    cleanups.push(() => app.removeEventListener("click", onClick));
    if (params.text) { $("#link").value = params.text; parse(params.text); }
    if (params.gpx) {
      (async () => {
        try {
          const g = Geo.parseGPX(params.gpx);
          if (await offerMergeShared(g, (g.name || "").replace(/\s+trailhead$/i, ""))) return;
          applyGpx(draft, g); showDetails();
        } catch (e) { toast(e.message); }
      })();
    }
  };

  VIEWS.trail = ({ id, mode }) => {
    const t = trailById(id);
    if (!t) return go("trails", {}, { root: true });
    setTitle(t.name);
    const hikes = S.hikes.filter((h) => Parts.onTrail(h, t.id));
    const photos = photosFor({ trailId: t.id });
    const hasRoute = t.route && t.route.length > 1;
    if (mode === "trace" || mode === "locate") return traceMode(t, mode);
    app.innerHTML = `
      <div class="map" id="map"><div class="map-tools"><button id="layerBtn" title="Map layer">&#9638;</button><button id="tLoc" title="Where am I?">&#9678;</button></div></div>
      <div class="card">
        <div class="small muted">${esc(t.region || "")}${(() => { const l = Sources.shareLink(t); return l ? `${t.region ? " · " : ""}<a href="${esc(l)}" target="_blank" rel="noopener">${linkLabel(l)} page</a>` : ""; })()}</div>
        ${(() => { const o = Sources.otherLinks(t); return o.length ? `<div class="small muted">Also on: ${o.map((x) => `<a href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.label)}</a>`).join(", ")}</div>` : ""; })()}
        ${Sources.pathSource(t) ? `<div class="small muted">${esc(Sources.pathLabel(t))}</div>` : ""}
        ${t.stranded ? `<div class="note-box small">&#9888; ${esc(t.stranded.note || "No trailhead, parking or road nearby.")}${t.stranded.via && trailById(t.stranded.via) ? ` <a href="#" data-opentrail="${esc(t.stranded.via)}">Open ${esc(trailById(t.stranded.via).name)} →</a>` : ""}</div>` : ""}
        ${t.stitchedFrom && trailById(t.stitchedFrom) ? `<div class="small muted">Includes the way in to <a href="#" data-opentrail="${esc(t.stitchedFrom)}">${esc(trailById(t.stitchedFrom).name)}</a></div>` : ""}
        ${rateRow(t)}
        <div class="badges" style="margin-top:2px">${(() => { const d = difficulty(t); return d.level ? `<button class="badge diff-${d.level.toLowerCase()} as-btn" id="diffBtn">${d.level}${d.auto ? " (est.)" : ""} ✎</button>` : ""; })()}
          ${raterList(t)}</div>
        <div class="stats" style="margin-top:8px">
          <div class="stat"><b>${t.distanceM ? fmt.dist(t.distanceM) : "–"}</b><span>${lengthLabel(t)}</span></div>
          <div class="stat"><b>${t.gainM ? fmt.elev(t.gainM) : "–"}</b><span>Elev. gain</span></div>
          <div class="stat"><b>${hikes.length}</b><span>Hikes</span></div>
        </div>
        ${t.notes ? `<p class="small" style="white-space:pre-wrap">${esc(t.notes)}</p>` : ""}
      </div>
      <div class="row">
        <button class="btn big" id="start" style="background:var(--accent);color:var(--on-accent);flex:1">&#9654; Start hike</button>
        <button class="btn secondary" id="share" style="padding:14px 18px">&#10150; Share</button>
      </div>
      <div class="card" style="margin-top:10px">
        <div class="row"><div class="grow"><b>Offline map</b><div class="small muted" id="offNote">${t.offline ? `Downloaded ${fmt.date(t.offline.at)} · ${t.offline.tiles} tiles` : "Download before you lose signal"}</div>
        <div class="progress" id="offProg" hidden><div></div></div></div>
        <button class="btn secondary" id="offline">${t.offline ? "Update" : "Download"}</button></div>
      </div>
      <div class="btn-row">
        <button class="btn secondary" id="gpx">${hasRoute ? "Replace path (GPX)" : "Attach GPX"}</button>
        <button class="btn secondary" id="trace">${hasRoute ? "Edit path" : "Trace path"}</button>
        <button class="btn secondary" id="locate">Set trailhead</button>
        <button class="btn secondary" id="more">More…</button>
      </div>
      <h2>Photos <span class="muted">${photos.length}</span></h2>
      ${photoGrid(photos)}
      <div class="btn-row"><button class="btn secondary" id="addPhotos">Add photos</button></div>
      <h2>Hikes <span class="muted">${hikes.length}</span></h2>
      <div class="card">${hikes.length ? hikes.map((h) => `<div class="list-item" data-hike="${h.id}"><div><b>${fmt.date(h.startedAt)}</b>${Parts.multi(h) ? `<div class="small">${esc(h.name)}</div>` : ""}<div class="small muted">${fmt.dist(h.distanceM)} · ${fmt.dur(h.elapsedMs)} · ${fmt.elev(h.gainM)} gain</div></div><span>&#8250;</span></div>`).join("") : `<p class="muted small" style="margin:0">Not hiked yet.</p>`}</div>`;
    const map = makeMap($("#map"));
    map.lines = [];
    if (hasRoute) map.lines.push({ points: t.route, color: "#e8590c" });
    hikes.slice(0, 3).forEach((h) => h.track?.length > 1 && map.lines.push({ points: h.track, color: "rgba(25,113,194,.7)", width: 3 }));
    map.markers = photos.filter((p) => p.lat != null).map((p) => ({ type: "photo", lat: p.lat, lon: p.lon, pid: p.id }));
    photoTaps(map, $("#map"), photos);
    if (t.location) map.markers.push({ lat: t.location.lat, lon: t.location.lon });
    if (hasRoute) map.fit(t.route);
    else if (t.location) map.setView([t.location.lat, t.location.lon], 14);
    map.draw();
    $("#layerBtn").onclick = async () => { S.layer = S.layer === "topo" ? "imagery" : "topo"; await DB.kvSet("layer", S.layer); render(); };
    const baseMarkers = map.markers.slice();
    let meT = null;
    cleanups.push(MyLoc.on((p) => {
      meT = p;
      map.markers = baseMarkers.concat([{ type: "me", lat: p.lat, lon: p.lon, acc: p.acc }]);
      map.draw();
    }));
    $("#tLoc").onclick = () => {
      if (!meT) return toast("Finding your location…");
      const pts = (t.route && t.route.length > 1 ? t.route : t.location ? [[t.location.lat, t.location.lon]] : []).concat([[meT.lat, meT.lon]]);
      map.fit(pts, 40);
      const head = trailHead(t);
      if (head) toast(`You're ${fmt.dist(Geo.dist([meT.lat, meT.lon], head))} from the trailhead`);
    };
    fillGrid(app, photos);
    bindRateRow(app);
    if ($("#diffBtn")) $("#diffBtn").onclick = () => setDifficulty(t);
    $("#start").onclick = () => Rec.start(t.id);
    $("#share").onclick = () => shareFlow(trailShare(t));
    $("#gpx").onclick = async () => {
      if (await importGpxInto(t)) { await DB.save("trails", t); await loadAll(); render(); toast("Path saved"); Sync.run(); }
    };
    $("#trace").onclick = () => go("trail", { id, mode: "trace" });
    $("#locate").onclick = () => go("trail", { id, mode: "locate" });
    $("#addPhotos").onclick = async () => importPhotos(await pickFiles({ accept: "image/*", multiple: true }), { trailId: t.id }).then(render);
    $$("[data-hike]").forEach((el) => (el.onclick = () => go("hike", { id: el.dataset.hike })));
    $("#offline").onclick = () => downloadOffline(t);
    $$("[data-opentrail]", app).forEach((a) => (a.onclick = (e) => { e.preventDefault(); go("trail", { id: a.dataset.opentrail }); }));
    $("#more").onclick = async () => {
      const v = await choose(t.name, [
        { label: "Rename", value: "rename" },
        { label: "Edit area", value: "region" },
        { label: "Notes", value: "notes" },
        { label: "Add or change a trail link", sub: "FriendHike, Gaia GPS, AllTrails, Wikiloc or OpenStreetMap", value: "link" },
        ...(Object.keys(Sources.linksOf(t)).length ? [{ label: "Remove a trail link", value: "unlink" }] : []),
        { label: "Set difficulty", value: "difficulty" },
        ...(hasRoute ? [{ label: "Combine with a trail that leads to it", sub: "Makes a new trail like \"Equine Incline Loop via Del Dios\"", value: "combine" }] : []),
        ...(t.stranded ? [{ label: "Mark as having direct access", sub: "Show it in the list again", value: "unstrand" }] : []),
        { label: "Delete trail", value: "delete" },
      ]);
      if (v === "link") {
        const val = await askText("Trail page link (FriendHike, Gaia GPS, AllTrails, Wikiloc or OpenStreetMap)", "");
        if (!val) return;
        const url = (val.match(/https?:\/\/[^\s"'<>]+/i) || [""])[0].replace(/[).,]+$/, "");
        if (!Sources.setLink(t, url)) return toast("That isn't a FriendHike, Gaia GPS, AllTrails, Wikiloc or OpenStreetMap link.");
        await DB.save("trails", t);
      } else if (v === "unlink") {
        const links = Sources.linksOf(t);
        const k = await choose("Remove which link?", Object.keys(links).map((x) => ({ label: Sources.label(x), sub: links[x], value: x })));
        if (!k) return;
        Sources.removeLink(t, k);
        await DB.save("trails", t);
      } else if (v === "rename" || v === "region" || v === "notes") {
        const field = { rename: "name", region: "region", notes: "notes" }[v];
        const val = await askText({ name: "Trail name", region: "Area", notes: "Notes" }[field], t[field] || "", field === "notes");
        if (val == null) return;
        t[field] = val || (field === "name" ? t.name : "");
        await DB.save("trails", t);
      } else if (v === "combine") {
        return combineTrails(t);
      } else if (v === "unstrand") {
        delete t.stranded;
        await DB.save("trails", t);
      } else if (v === "difficulty") {
        return setDifficulty(t);
      } else if (v === "delete") {
        if (!(await confirmBox(`Delete ${t.name}? Its hikes and photos are kept and become unsorted.`, "Delete", true))) return;
        t.deleted = true;
        await DB.save("trails", t);
        for (const h of hikes) {
          if (Parts.multi(h)) {
            const ps = Parts.list(h).map((p) => (p.trailId === t.id ? { ...p, trailId: null, name: t.name } : p));
            Object.assign(h, Parts.apply(h, ps, trailById, h.nameCustom ? h.name : ""));
          } else h.trailId = null;
          h.alsoOn = (h.alsoOn || []).filter((x) => x !== t.id);
          await DB.save("hikes", h);
        }
        for (const p of photos) { p.trailId = null; await DB.save("photos", p); }
        await loadAll();
        Sync.run();
        return go("trails", {}, { root: true });
      } else return;
      await loadAll();
      render();
      Sync.run();
    };
  };

  function raterList(t) {
    const others = Object.entries(t.ratings || {}).filter(([rid]) => rid !== ME.id);
    if (!others.length) return "";
    return `<span class="small muted">Also rated by ${others.map(([, r]) => `${esc(r.name || "someone")} ${"★".repeat(r.stars)}`).join(", ")}</span>`;
  }
  async function setDifficulty(t) {
    const auto = difficulty({ ...t, difficulty: null }).level;
    const v = await choose("Difficulty", [
      { label: `Automatic${auto ? ` (${auto})` : ""}`, sub: "From distance and elevation gain", value: "__auto" },
      ...DIFFS.map((d) => ({ label: d, value: d })),
    ]);
    if (!v) return;
    t.difficulty = v === "__auto" ? null : v;
    await DB.save("trails", t);
    await loadAll(); render(); Sync.run();
  }

  async function downloadOffline(t) {
    const pts = t.route && t.route.length ? t.route : t.location ? [[t.location.lat - 0.02, t.location.lon - 0.02], [t.location.lat + 0.02, t.location.lon + 0.02]] : null;
    if (!pts) return toast("Set a trailhead or path first.");
    if (!Native.has) return toast("Offline maps work in the Android app.");
    const b = Geo.bounds(pts);
    let tiles = tilesFor(b, 9, 13, 0.03).concat(tilesFor(b, 14, 16, 0.006));
    if (tiles.length > 3000) tiles = tilesFor(b, 9, 15, 0.005);
    const layers = await choose(`Download ${tiles.length} map tiles (~${Math.round(tiles.length * 0.02)} MB)?`, [
      { label: "Topo map", value: ["topo"] },
      { label: "Topo + satellite", sub: "Twice the download", value: ["topo", "imagery"] },
    ]);
    if (!layers) return;
    Native.call("prefetchTiles", JSON.stringify({ layers, tiles }));
    $("#offProg").hidden = false;
    const poll = setInterval(async () => {
      let st = {};
      try { st = JSON.parse(Native.call("prefetchStatus") || "{}"); } catch {}
      const bar = $("#offProg div");
      if (!bar) return clearInterval(poll);
      bar.style.width = `${st.total ? (100 * (st.done + st.failed)) / st.total : 0}%`;
      $("#offNote").textContent = `Downloading… ${st.done || 0}/${st.total || 0}${st.failed ? ` (${st.failed} failed)` : ""}`;
      if (st.total && !st.running) {
        clearInterval(poll);
        t.offline = { at: Date.now(), tiles: st.done, layers };
        await DB.save("trails", t);
        await loadAll();
        toast(st.failed ? `Offline map saved, ${st.failed} tiles failed – try Update later.` : "Offline map ready");
        render();
      }
    }, 700);
    cleanups.push(() => clearInterval(poll));
  }

  function traceMode(t, mode) {
    setTitle(mode === "trace" ? "Trace path" : "Set trailhead");
    app.className = "full";
    let pts = mode === "trace" && t.route ? t.route.map((p) => [p[0], p[1], p[2] ?? null]) : [];
    let loc = t.location ? { ...t.location } : null;
    app.innerHTML = `
      <div class="map" id="map"><div class="map-banner">${mode === "trace" ? "Tap along the trail to add points in order." : "Tap the map where the trail starts."}</div></div>
      <div class="toolbar">
        ${mode === "trace" ? `<button class="btn secondary" id="undo">Undo</button><button class="btn secondary" id="clear">Clear</button>` : ""}
        <button class="btn secondary" id="cancel">Cancel</button><button class="btn" id="done">Save</button>
      </div>`;
    const map = makeMap($("#map"));
    const draw = () => {
      map.lines = pts.length > 1 ? [{ points: pts, color: "#e8590c" }] : [];
      map.markers = mode === "trace" ? pts.slice(-1).map((p) => ({ lat: p[0], lon: p[1], color: "#e8590c" })) : loc ? [{ lat: loc.lat, lon: loc.lon }] : [];
      if (mode === "trace" && pts.length) $(".map-banner").textContent = `${pts.length} points · ${fmt.dist(Geo.pathLength(pts))}`;
      map.draw();
    };
    if (pts.length > 1) map.fit(pts);
    else if (loc) map.setView([loc.lat, loc.lon], 15);
    map.onTap = (ll) => { if (mode === "trace") pts.push([ll[0], ll[1], null]); else loc = { lat: ll[0], lon: ll[1] }; draw(); };
    draw();
    if ($("#undo")) $("#undo").onclick = () => { pts.pop(); draw(); };
    if ($("#clear")) $("#clear").onclick = () => { pts = []; draw(); };
    $("#cancel").onclick = () => back();
    $("#done").onclick = async () => {
      if (mode === "trace") {
        if (pts.length < 2) return toast("Add at least two points.");
        t.route = pts;
        Sources.setOwnPath(t, "manual");
        t.distanceM = Math.round(Geo.pathLength(pts));
        t.gainM = Math.round(Geo.elevationGain(pts)) || t.gainM || 0;
        if (!t.location) t.location = { lat: pts[0][0], lon: pts[0][1] };
      } else {
        if (!loc) return toast("Tap the map first.");
        t.location = loc;
      }
      await DB.save("trails", t);
      await loadAll();
      back();
      Sync.run();
    };
  }

  VIEWS.record = () => {
    VIEWS.record.updateWatch = null;
    if (!Rec.active && Watch.liveActive()) return watchLiveView();
    if (!Rec.active) {
      setTitle("Record");
      app.innerHTML = `${rxCard()}<div class="empty"><div class="big">&#9654;</div><p>Start a hike from a trail page to follow its path, or record one without a saved trail.</p>
        <button class="btn big" id="freeStart" style="background:var(--accent);color:var(--on-accent)">Record a hike</button>
        <p class="small muted" style="margin-top:16px">Tip: download the offline map on the trail page first.</p></div>`;
      $("#freeStart").onclick = async () => {
        const opts = [{ label: "No trail – just record", value: "__none" }, ...S.trails.map((t) => ({ label: t.name, sub: t.region, value: t.id }))];
        const v = await choose("Which trail?", opts);
        if (v) Rec.start(v === "__none" ? null : v);
      };
      return;
    }
    const trail = trailById(Rec.active.trailId);
    setTitle(trail ? trail.name : "Recording");
    app.className = "full";
    app.innerHTML = `
      <div class="map" id="map">
        <div class="map-banner" id="banner" hidden></div>
        <div class="map-tools"><button id="follow" class="on" title="Follow me">&#10148;</button><button id="layerBtn" title="Map layer">&#9638;</button><button id="screen" title="Keep screen on">&#9788;</button></div>
      </div>
      <div class="rec-panel">
        <div class="stats">
          <div class="stat"><b id="sTime">0:00</b><span>Time</span></div>
          <div class="stat"><b id="sDist">0</b><span>Distance</span></div>
          <div class="stat"><b id="sGain">0</b><span>Elev. gain</span></div>
          <div class="stat"><b id="sPace">–</b><span>Pace</span></div>
          <div class="stat"><b id="sEle">–</b><span>Elevation</span></div>
          <div class="stat"><b id="sLeft">–</b><span>${trail?.route?.length > 1 ? "Remaining" : "GPS"}</span></div>
        </div>
        <div class="btn-row" style="margin-bottom:0">
          <button class="btn secondary" id="pause">${Rec.paused ? "Resume" : "Pause"}</button>
          <button class="btn red" id="stop">Finish</button>
        </div>
      </div>`;
    const map = makeMap($("#map"));
    let follow = true;
    let screenOn = false;
    let offRouteWarned = false;
    let firstFix = true;
    const route = trail?.route?.length > 1 ? trail.route : null;
    if (route) map.fit(route);
    else if (trail?.location) map.setView([trail.location.lat, trail.location.lon], 15);
    map.onMove = () => { follow = false; $("#follow").classList.remove("on"); };
    $("#follow").onclick = () => { follow = true; $("#follow").classList.add("on"); update(); };
    $("#layerBtn").onclick = async () => { S.layer = S.layer === "topo" ? "imagery" : "topo"; await DB.kvSet("layer", S.layer); map.draw(); };
    $("#screen").onclick = () => {
      screenOn = !screenOn;
      Native.call("setKeepScreenOn", screenOn);
      $("#screen").classList.toggle("on", screenOn);
      toast(screenOn ? "Screen stays on" : "Screen can turn off – recording continues");
    };
    $("#pause").onclick = async () => { await Rec.togglePause(); $("#pause").textContent = Rec.paused ? "Resume" : "Pause"; update(); };
    $("#stop").onclick = async () => {
      const v = await choose("Finish hike?", [{ label: "Save hike", value: "save" }, { label: "Discard recording", value: "discard" }]);
      if (v === "save") Rec.stop();
      else if (v === "discard" && (await confirmBox("Discard this recording? It can't be recovered.", "Discard", true))) Rec.discard();
    };
    const update = () => {
      if (!Rec.active) return;
      Rec.pull();
      const st = Rec.stats();
      $("#sTime").textContent = fmt.dur(st.elapsedMs);
      $("#sDist").textContent = fmt.dist(st.distanceM);
      $("#sGain").textContent = fmt.elev(st.gainM);
      $("#sPace").textContent = fmt.pace(st.distanceM, st.movingMs);
      const last = st.last;
      $("#sEle").textContent = last && last[3] != null ? fmt.elev(last[3]) : "–";
      map.lines = [];
      if (route) map.lines.push({ points: route, color: "#e8590c", dash: [10, 8] });
      if (st.track.length > 1) map.lines.push({ points: st.track, color: "#1971c2", width: 5 });
      map.markers = route ? [{ lat: route[0][0], lon: route[0][1], label: "S" }] : [];
      const banner = $("#banner");
      if (last) {
        map.markers.push({ type: "me", lat: last[1], lon: last[2], acc: last[4] });
        if (follow) map.setView([last[1], last[2]], firstFix ? Math.max(map.zoom, 15) : map.zoom);
        firstFix = false;
        if (route) {
          const pr = Geo.progressOnRoute(route, [last[1], last[2]]);
          $("#sLeft").textContent = fmt.dist(Math.max(0, pr.totalM - pr.alongM));
          if (pr.distM > 60) {
            banner.hidden = false;
            banner.className = "map-banner warn";
            banner.textContent = `Off the saved path by ${fmt.dist(pr.distM)}`;
            if (!offRouteWarned) { Native.call("vibrate", 600); offRouteWarned = true; }
          } else {
            banner.hidden = !Rec.paused;
            banner.className = "map-banner";
            banner.textContent = "Paused";
            offRouteWarned = false;
          }
        } else {
          $("#sLeft").textContent = last[4] ? `±${fmt.dist(last[4])}` : "–";
          banner.hidden = !Rec.paused;
          banner.textContent = "Paused";
        }
      } else {
        banner.hidden = false;
        banner.className = "map-banner";
        banner.textContent = Rec.paused ? "Paused" : "Waiting for GPS signal…";
      }
      map.draw();
    };
    update();
    every(2000, update);
  };

  function watchLiveView() {
    const L = Watch.live;
    const trail = L.tr ? trailById(L.tr) : null;
    setTitle(trail ? trail.name : "Hike on your Garmin");
    app.className = "full";
    app.innerHTML = `
      <div class="map" id="map"><div class="map-banner" id="wbanner">&#8986; Recording on your Garmin — controls are on the watch</div></div>
      <div class="rec-panel"><div class="stats">
        <div class="stat"><b id="wTime">0:00</b><span>Time</span></div>
        <div class="stat"><b id="wDist">0</b><span>Distance</span></div>
        <div class="stat"><b id="wGain">0</b><span>Elev. gain</span></div>
      </div></div>`;
    const map = makeMap($("#map"));
    const route = trail && trail.route && trail.route.length > 1 ? trail.route : null;
    if (route) map.fit(route);
    const update = () => {
      const pts = (L.pts || []).filter(Boolean);
      const st = Geo.trackStats(pts);
      $("#wTime").textContent = fmt.dur(Date.now() - L.start);
      $("#wDist").textContent = fmt.dist(st.distanceM);
      $("#wGain").textContent = fmt.elev(st.gainM);
      $("#wbanner").textContent = L.state === "paused" ? "Paused on your Garmin" : "\u231A Recording on your Garmin — controls are on the watch";
      map.lines = [];
      if (route) map.lines.push({ points: route, color: "#e8590c", dash: [10, 8] });
      if (pts.length > 1) map.lines.push({ points: pts, color: "#1971c2", width: 5 });
      map.markers = (L.marks || []).map((m) => ({ lat: m[1], lon: m[2], color: "#f59f00" }));
      const last = pts[pts.length - 1];
      if (last) { map.markers.push({ type: "me", lat: last[0], lon: last[1] }); if (!route) map.setView([last[0], last[1]], Math.max(map.zoom, 15)); }
      map.draw();
    };
    VIEWS.record.updateWatch = update;
    update();
    every(1000, () => { if (!Watch.liveActive()) render(); else $("#wTime").textContent = fmt.dur(Date.now() - L.start); });
  }

  VIEWS.hike = ({ id }) => {
    const h = hikeById(id);
    if (!h) return go("trails", {}, { root: true });
    const trail = trailById(h.trailId);
    setTitle(Parts.title(h, trailById));
    const photos = photosFor({ hikeId: h.id });
    const drives = Trim.suggest(h);
    const parts = Parts.multi(h) ? Parts.list(h) : null;
    const pst = parts ? Parts.partStats(h, parts) : null;
    app.innerHTML = `
      <div class="map" id="map"></div>
      ${drives.length ? `<div class="card drive-card"><b>&#128663; Looks like this includes a drive</b><div class="small">${drives.map((d) => `${fmt.dist(d.distanceM)} at car speed ${d.where === "end" ? "at the end" : d.where === "start" ? "at the start" : "in the middle"}`).join(", ")}. Forgot to stop the hike?</div>
        <div class="btn-row"><button class="btn" id="trimDrive">Review &amp; remove</button><button class="btn secondary" id="notDrive">Not a drive</button></div></div>` : ""}
      <div class="card">
        <div class="small muted">${fmt.date(h.startedAt)} · ${fmt.time(h.startedAt)} – ${fmt.time(h.endedAt)}${h.source === "garmin" ? ` · &#8986; Garmin${h.avgHr ? ` · avg HR ${h.avgHr}` : ""}` : ""}${h.marks && h.marks.length ? ` · ${h.marks.length} photo spot${h.marks.length > 1 ? "s" : ""}` : ""}</div>
        <div class="stats" style="margin-top:8px">
          <div class="stat"><b>${fmt.dist(h.distanceM)}</b><span>Distance</span></div>
          <div class="stat"><b>${fmt.dur(h.elapsedMs)}</b><span>Total time</span></div>
          <div class="stat"><b>${fmt.dur(h.movingMs)}</b><span>Moving</span></div>
          <div class="stat"><b>${fmt.elev(h.gainM)}</b><span>Elev. gain</span></div>
          <div class="stat"><b>${fmt.pace(h.distanceM, h.movingMs)}</b><span>Pace</span></div>
          <div class="stat"><b>${photos.length}</b><span>Photos</span></div>
        </div>
        ${h.trimmed ? `<div class="small muted" style="margin-top:6px">&#9986; Trimmed · original kept, you can restore it from Trim</div>` : ""}
      </div>
      ${parts ? `<div class="card"><b>Trails on this hike</b>${parts.map((p, k) => `<div class="part-row"><i style="background:${Parts.COLORS[k % Parts.COLORS.length]}"></i><span class="grow">${p.trailId && trailById(p.trailId) ? `<a href="#" data-opentrail="${p.trailId}">${esc(trailById(p.trailId).name)}</a>` : esc(p.name || "Unnamed part")}</span><span class="small muted">${fmt.dist(pst[k].distanceM)}</span></div>`).join("")}</div>` : ""}
      ${spotLegend(h)}
      <div class="btn-row">
        <button class="btn" id="addPhotos">Add photos from this hike</button>
        <button class="btn secondary" id="addSpot" style="flex:0 0 auto">&#128205; Add spot</button>
      </div>
      <div class="btn-row">
        <button class="btn secondary" id="trimHike">&#9986; Trim</button>
        <button class="btn secondary" id="shareHike">&#10150; Share hike</button>
        ${photos.length ? `<button class="btn secondary" id="sharePhotos">&#128247; Share photos</button>` : ""}
      </div>
      <h2>Photos</h2>
      ${photoGrid(photos)}
      <div class="btn-row" style="margin-top:16px">
        ${trail ? `<button class="btn secondary" id="openTrail">Open trail</button>` : ""}
        <button class="btn secondary" id="setTrail">${parts ? "Set one trail" : trail ? "Change trail" : "Assign to trail"}</button>
        <button class="btn secondary" id="splitTrails">${parts ? "Edit trails on this hike" : "Covers several trails…"}</button>
        ${parts ? `<button class="btn secondary" id="saveAsTrail">Save as new trail</button>` : ""}
        ${trail ? `<button class="btn secondary" id="asRoute">Use as trail path</button>` : ""}
        <button class="btn danger" id="del">Delete hike</button>
      </div>`;
    const map = makeMap($("#map"));
    map.lines = [];
    if (trail?.route?.length > 1) map.lines.push({ points: trail.route, color: "#e8590c", dash: [10, 8] });
    if (parts) {
      const br = new Set(h.breaks || []);
      Parts.ranges(h, parts).forEach(([a, b], k) => {
        let run = [];
        for (let i = a; i <= b; i++) {
          if (br.has(i) && run.length) { if (run.length > 1) map.lines.push({ points: run, color: Parts.COLORS[k % Parts.COLORS.length], width: 5 }); run = []; }
          run.push(h.track[i]);
        }
        if (run.length > 1) map.lines.push({ points: run, color: Parts.COLORS[k % Parts.COLORS.length], width: 5 });
      });
    } else for (const seg of Trim.segments(h)) if (seg.length > 1) map.lines.push({ points: seg, color: "#1971c2", width: 5 });
    map.markers = photos.filter((p) => p.lat != null).map((p) => ({ type: "photo", lat: p.lat, lon: p.lon, pid: p.id }));
    for (const mk of h.marks || []) map.markers.push({ lat: mk[1], lon: mk[2], color: Parts.spotColor(mk), mark: mk });
    const onSpot = async (what, mk) => {
      if (what === "remove") {
        if (!(await confirmBox(`Remove the photo spot at ${fmt.time(mk[0])}? Its photos stay on the hike.`, "Remove"))) return;
        Parts.removeSpot(h, mk);
        for (const p of photos) if (p.spotT === mk[0]) { p.spotT = null; await DB.save("photos", p); }
        await DB.save("hikes", h); await loadAll(); render(); Sync.run();
      } else if (what === "add") {
        const files = await pickFiles({ accept: "image/*", multiple: true });
        if (files.length) { await importPhotos(files, { hikeId: h.id, trailId: Parts.trailAt(h, mk[0]) || h.trailId, spotT: mk[0] }); render(); }
      }
    };
    photoTaps(map, $("#map"), photos, { hike: h, onSpot });
    if (h.track?.length) map.markers.push({ lat: h.track[0][0], lon: h.track[0][1], label: "S" });
    if (h.track?.length > 1) map.fit(h.track); else if (trail?.location) map.setView([trail.location.lat, trail.location.lon], 14);
    map.draw();
    fillGrid(app, photos);
    $("#addPhotos").onclick = async () => importPhotos(await pickFiles({ accept: "image/*", multiple: true }), { hikeId: h.id, trailId: h.trailId }).then(render);
    $("#shareHike").onclick = () => shareFlow(hikeShare(h));
    if ($("#sharePhotos")) $("#sharePhotos").onclick = () => sharePhotos(h, photos);
    $("#addSpot").onclick = () => {
      if (!h.track || h.track.length < 2) return toast("This hike has no track to put a spot on");
      const banner = document.createElement("div");
      banner.className = "map-banner";
      banner.innerHTML = `Tap the track where the photo spot goes <button class="btn small secondary">Cancel</button>`;
      $("#map").appendChild(banner);
      const keep = map.onTap;
      const done = () => { banner.remove(); map.onTap = keep; };
      banner.querySelector("button").onclick = (e) => { e.stopPropagation(); done(); };
      banner.addEventListener("pointerdown", (e) => e.stopPropagation());
      map.onTap = async (ll) => {
        // within ~30 px of the track, whatever the zoom
        const [ax, ay] = map.project(ll[0], ll[1]);
        const off = map.unproject(ax + 30, ay);
        const maxM = Math.max(15, Geo.dist(ll, off));
        const near = Parts.nearestTrackPoint(h, ll, maxM);
        if (!near) return toast("Tap on the hike's track");
        done();
        const mk = Parts.addSpot(h, near.pt);
        if (!mk) return toast("There's already a photo spot there");
        await DB.save("hikes", h); await loadAll(); Sync.run();
        render();
        const v = await choose(`Photo spot added at ${fmt.time(mk[0])}`, [
          { label: "Add photos to it", sub: "Pick them from your phone; they're pinned to this spot", value: "add" },
          { label: "Done", value: "done" },
        ]);
        if (v === "add") onSpot("add", mk);
      };
    };
    $("#trimHike").onclick = () => {
      if (!h.track || h.track.length < 3) return toast("This hike has no track to trim");
      go("trim", { id: h.id });
    };
    if ($("#trimDrive")) $("#trimDrive").onclick = () => go("trim", { id: h.id });
    $("#splitTrails").onclick = () => {
      if (!h.track || h.track.length < 3) return toast("This hike has no track to split");
      go("parts", { id: h.id });
    };
    $$("[data-opentrail]").forEach((a) => (a.onclick = (e) => { e.preventDefault(); go("trail", { id: a.dataset.opentrail }); }));
    if ($("#saveAsTrail")) $("#saveAsTrail").onclick = async () => {
      const name = await askText("Name for the new trail", h.name);
      if (!name) return;
      const first = parts.map((p) => trailById(p.trailId)).find(Boolean);
      const t = { id: Geo.uuid(), name, region: first?.region || "", sourceUrl: "", location: null, route: null, createdAt: Date.now(), fromHike: h.id };
      applyRoute(t, Parts.asRoute(h), "recorded");
      if (t.route.length > 1 && Geo.dist(t.route[0], t.route[t.route.length - 1]) < 150) t.hikeType = "loop";
      t.lastHikedAt = h.startedAt;
      await DB.save("trails", t);
      h.alsoOn = [...new Set([...(h.alsoOn || []), t.id])];
      h.trailIds = [...new Set([...(h.trailIds || []), t.id])];
      await DB.save("hikes", h);
      await loadAll();
      Sync.run();
      toast(`Saved "${name}" as a trail`);
      go("trail", { id: t.id });
    };
    if ($("#notDrive")) $("#notDrive").onclick = async () => { h.driveDismissed = true; await DB.save("hikes", h); await loadAll(); render(); Sync.run(); };
    if ($("#openTrail")) $("#openTrail").onclick = () => go("trail", { id: trail.id });
    $("#setTrail").onclick = async () => {
      // nearest trailheads to where this hike started come first
      const start = h.track && h.track.length ? h.track[0] : null;
      const near = S.trails.map((t) => { const th = trailHead(t); return { t, d: start && th ? Geo.dist(start, th) : null }; })
        .sort((x, y) => (x.d ?? Infinity) - (y.d ?? Infinity) || x.t.name.localeCompare(y.t.name));
      const opts = near.map(({ t, d }) => ({
        label: t.name + (t.id === h.trailId ? " (current)" : ""),
        sub: [d != null ? `${fmt.dist(d)} from where you started` : "no location", t.region].filter(Boolean).join(" · "),
        value: t.id,
      }));
      const v = await choose("Which trail was this?", [...opts, { label: "No trail", value: "__none" }]);
      if (!v) return;
      h.trailId = v === "__none" ? null : v;
      h.parts = null;
      h.trailIds = h.trailId ? [h.trailId] : [];
      h.nameCustom = false;
      const t2 = trailById(h.trailId);
      h.name = t2 ? t2.name : h.name;
      await DB.save("hikes", h);
      for (const p of photos) { p.trailId = h.trailId; await DB.save("photos", p); }
      if (t2) { t2.lastHikedAt = Math.max(t2.lastHikedAt || 0, h.startedAt); await DB.save("trails", t2); }
      await loadAll(); render(); Sync.run();
    };
    if ($("#asRoute")) $("#asRoute").onclick = async () => {
      if (!(await confirmBox(`Replace ${trail.name}'s saved path with this hike's track?`, "Replace"))) return;
      applyRoute(trail, h.track);
      await DB.save("trails", trail);
      await loadAll(); toast("Trail path updated"); Sync.run();
    };
    $("#del").onclick = async () => {
      if (!(await confirmBox("Delete this hike? Its photos are kept on the trail.", "Delete", true))) return;
      h.deleted = true;
      await DB.save("hikes", h);
      for (const p of photos) { p.hikeId = null; await DB.save("photos", p); }
      await loadAll(); Sync.run(); back() || go("trails", {}, { root: true });
    };
  };

  // Split a hike into the trails it covered, and name it from them
  VIEWS.parts = ({ id }) => {
    const h = hikeById(id);
    if (!h) return back() || go("hikes", {}, { root: true });
    setTitle("Trails on this hike");
    app.className = "full";
    app.innerHTML = `<div id="partsBox" style="height:100%"></div>`;
    const stop = Parts.editor($("#partsBox"), h, {
      makeMap: (el) => makeMap(el),
      fmt, trails: S.trails, trailById,
      onCancel: () => back(),
      onSave: async (fields) => {
        Object.assign(h, fields);
        await DB.save("hikes", h);
        // photos follow the part they were taken on; each trail counts as hiked
        for (const p of photosFor({ hikeId: h.id })) {
          const tid = Parts.trailAt(h, p.takenAt || h.startedAt);
          if (tid !== p.trailId) { p.trailId = tid; await DB.save("photos", p); }
        }
        for (const tid of Parts.trailIds(h)) {
          const t = trailById(tid);
          if (t && (t.lastHikedAt || 0) < h.startedAt) { t.lastHikedAt = h.startedAt; await DB.save("trails", t); }
        }
        await loadAll();
        toast(`Saved as "${h.name}"`);
        Sync.run();
        back();
      },
    });
    cleanups.push(stop);
  };

  // Trim a hike: cut the start, end or middle sections (e.g. the drive home)
  VIEWS.trim = ({ id }) => {
    const h = hikeById(id);
    if (!h) return back() || go("hikes", {}, { root: true });
    setTitle("Trim hike");
    app.className = "full";
    app.innerHTML = `<div id="trimBox" style="height:100%"></div>`;
    const stop = Trim.editor($("#trimBox"), h, {
      makeMap: (el) => makeMap(el),
      fmt,
      confirm: (msg) => confirmBox(msg, "Restore"),
      onCancel: () => back(),
      onSave: async (fields) => {
        Object.assign(h, fields);
        if (!h.breaks || !h.breaks.length) delete h.breaks;
        await DB.save("hikes", h);
        await loadAll();
        toast(fields.trimmed === false ? "Original hike restored" : fields.track ? "Hike trimmed" : "OK, it won't ask again");
        Sync.run();
        back();
      },
    });
    cleanups.push(stop);
  };

  // History: every hike, newest first, grouped by month
  VIEWS.hikes = () => {
    setTitle("Hikes");
    const all = S.hikes.slice().sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    const years = [...new Set(all.map((h) => new Date(h.startedAt).getFullYear()))];
    const yr = VIEWS.hikes.year && years.includes(VIEWS.hikes.year) ? VIEWS.hikes.year : null;
    const list = yr ? all.filter((h) => new Date(h.startedAt).getFullYear() === yr) : all;
    const sum = (k) => list.reduce((n, h) => n + (h[k] || 0), 0);
    const months = new Map();
    for (const h of list) {
      const d = new Date(h.startedAt);
      const key = d.toLocaleDateString(undefined, { month: "long", year: "numeric" });
      if (!months.has(key)) months.set(key, []);
      months.get(key).push(h);
    }
    app.innerHTML = `
      ${rxCard()}
      ${all.length ? `<div class="card"><div class="stats">
        <div class="stat"><b>${list.length}</b><span>Hikes</span></div>
        <div class="stat"><b>${fmt.dist(sum("distanceM"))}</b><span>Distance</span></div>
        <div class="stat"><b>${fmt.elev(sum("gainM"))}</b><span>Elev. gain</span></div>
        <div class="stat"><b>${fmt.dur(sum("movingMs"))}</b><span>Moving</span></div>
      </div>
      ${years.length > 1 ? `<div class="chips" style="margin-top:8px"><button class="chip ${!yr ? "on" : ""}" data-year="">All</button>${years.map((y) => `<button class="chip ${yr === y ? "on" : ""}" data-year="${y}">${y}</button>`).join("")}</div>` : ""}</div>` : ""}
      ${[...months.entries()].map(([m, hs]) => `<h2>${esc(m)} <span class="muted">${hs.length}</span></h2>` + hs.map((h) => {
        const t = trailById(h.trailId);
        const nPh = photosFor({ hikeId: h.id }).length;
        return `<div class="card trail-item" data-hike="${h.id}"><div class="grow">
          <h3>${esc(Parts.title(h, trailById))}</h3>
          <div class="small muted">${fmt.date(h.startedAt)} · ${fmt.time(h.startedAt)} · ${fmt.dist(h.distanceM)} · ${fmt.dur(h.elapsedMs)} · ${fmt.elev(h.gainM)} gain</div>
          <div class="badges">
            ${h.source === "garmin" ? `<span class="badge">&#8986; Garmin</span>` : ""}
            ${nPh ? `<span class="badge">${nPh} photos</span>` : ""}
            ${h.trimmed ? `<span class="badge">&#9986; trimmed</span>` : ""}
            ${Trim.suggest(h).length ? `<span class="badge warn">&#128663; drive found</span>` : ""}
          </div></div></div>`;
      }).join("")).join("")}
      ${!all.length ? `<div class="empty"><div class="big">&#129406;</div><p>No hikes yet. Record one from the Record tab or start one on your Garmin.</p></div>` : ""}`;
    $$("[data-year]").forEach((b) => (b.onclick = () => { VIEWS.hikes.year = b.dataset.year ? +b.dataset.year : null; render(); }));
    $$("[data-hike]").forEach((el) => (el.onclick = () => go("hike", { id: el.dataset.hike })));
  };

  VIEWS.photos = () => {
    setTitle("Photos");
    const groups = new Map();
    for (const p of S.photos) {
      const hike = p.hikeId ? hikeById(p.hikeId) : null;
      const tid = p.trailId || hike?.trailId || "";
      if (!groups.has(tid)) groups.set(tid, []);
      groups.get(tid).push(p);
    }
    const order = [...groups.keys()].sort((a, b) => {
      if (!a) return 1; if (!b) return -1;
      const la = groups.get(a), lb = groups.get(b);
      return lb[lb.length - 1].takenAt - la[la.length - 1].takenAt;
    });
    const unsynced = S.photos.filter((p) => !p.uploaded).length;
    app.innerHTML = `
      <div class="card small">${S.photos.length} photos${unsynced ? ` · <b>${unsynced} waiting to sync</b> (kept on this phone until you're home)` : " · all synced"}</div>
      ${order.length ? order.map((tid) => {
        const list = groups.get(tid);
        const t = trailById(tid);
        return `<h2>${esc(t ? t.name : "Unsorted")} <span class="muted">${list.length}</span></h2><div data-group="${tid}">${photoGrid(list)}</div>`;
      }).join("") : `<div class="empty"><div class="big">&#128247;</div><p>Add photos from your gallery. They're sorted onto the hike and trail you were on when they were taken.</p></div>`}
      <div style="height:70px"></div>
      <button class="fab" id="addPh">+ Add photos</button>`;
    for (const tid of order) fillGrid($(`[data-group="${tid}"]`), groups.get(tid));
    $("#addPh").onclick = async () => importPhotos(await pickFiles({ accept: "image/*", multiple: true }), {}).then(render);
  };

  VIEWS.settings = async () => {
    setTitle("Settings");
    const [url, dropOriginals, metric, pc, est] = await Promise.all([
      Sync.serverUrl(), DB.kvGet("dropOriginals", true), DB.kvGet("metric", false), Sync.pendingCounts(), DB.estimate(),
    ]);
    app.innerHTML = `
      <div class="card">
        <b>Home server</b>
        <label for="srv">Server address</label>
        <input type="url" id="srv" value="${esc(url)}" placeholder="http://10.0.0.110:8787">
        <div class="btn-row"><button class="btn secondary" id="test">Test</button><button class="btn" id="syncNow">Sync now</button></div>
        <div class="small muted" id="syncInfo"></div>
        <div class="small" style="margin-top:6px">Waiting to sync: ${pc.photos} photos, ${pc.records} changes</div>
        <label class="check"><input type="checkbox" id="drop" ${dropOriginals ? "checked" : ""}> Free up space: remove full-size photo copies from the app after they're on the server (previews stay; your gallery isn't touched)</label>
      </div>
      <div class="card">
        <b>Load trails</b>
        <p class="small muted" style="margin:4px 0 0">Adds hiking trails from OpenStreetMap, the US Forest Service and the National Park Service to your list. A trail you already have gets the new source's link instead of a second copy, and its path is only replaced by a higher-ranked source, never over a path you recorded or added. Your home server downloads them, so you need to be home.</p>
        <div id="impRegions" class="small muted">Checking server…</div>
        <div class="small muted" style="margin-top:6px">Sources</div>
        <label class="check" style="margin:0"><input type="checkbox" data-src="osm" checked> OpenStreetMap</label>
        <label class="check" style="margin:0"><input type="checkbox" data-src="usfs" checked> US Forest Service</label>
        <label class="check" style="margin:0"><input type="checkbox" data-src="nps" checked> National Park Service</label>
        <div class="row"><label style="margin:0">Round-trip length</label><input type="text" inputmode="decimal" id="impMin" value="3" style="width:60px"> to <input type="text" inputmode="decimal" id="impMax" value="15" style="width:60px"> mi</div>
        <div class="btn-row"><button class="btn" id="impGo">Load trails</button></div>
        <div class="small" id="impStatus"></div>
        <div class="progress" id="impProg" hidden><div style="width:100%;animation:pulse 1.2s infinite"></div></div>
        <p class="small muted" style="margin-bottom:0">Trail data © OpenStreetMap contributors (ODbL); USDA Forest Service (public domain); National Park Service. Elevation from Copernicus DEM via Open-Meteo.</p>
      </div>
      ${Watch.has() ? `<div class="card">
        <b>Garmin watch</b>
        <div class="small" id="wStatus">Checking…</div>
        <div class="btn-row"><button class="btn secondary" id="wTrails">Send trails to watch</button><button class="btn secondary" id="wSync">Get hikes from watch</button></div>
        <p class="small muted" style="margin:0">Start hikes from TrailKeeper on the watch. Finished hikes come over automatically when this app is open; the watch keeps them until they arrive.</p>
      </div>` : ""}
      <div class="card">
        <b>Ratings</b>
        <label for="meName">Your name (shown with ratings you share)</label>
        <input type="text" id="meName" value="${esc(ME.name)}" maxlength="40">
      </div>
      <div class="card">
        <b>Display</b>
        <div id="themeBox"></div>
        <label class="check"><input type="checkbox" id="metric" ${metric ? "checked" : ""}> Metric units (km, m)</label>
        <label for="layer">Map style</label>
        <select id="layer"><option value="topo">USGS Topo</option><option value="imagery">USGS Satellite</option></select>
      </div>
      <div class="card small">
        <b>Storage</b><br>
        ${S.trails.length} trails · ${S.hikes.length} hikes · ${S.photos.length} photos${est ? `<br>App storage used: ${(est.usage / 1048576).toFixed(0)} MB` : ""}
        ${Native.has ? `<br>Offline map tiles: ${esc(Native.call("tileCacheInfo") || "–")}` : ""}
      </div>
      <p class="small muted" style="text-align:center">TrailKeeper 1.0</p>`;
    $("#layer").value = S.layer;
    if (window.Theme) cleanups.push(Theme.mount($("#themeBox")));
    const unsub = Sync.onStatus((s) => { const el = $("#syncInfo"); if (el) el.textContent = s.text; });
    cleanups.push(unsub);
    const saveUrl = async () => { await DB.kvSet("serverUrl", $("#srv").value.trim()); S.server = await Sync.serverUrl(); };
    $("#srv").onchange = saveUrl;
    $("#test").onclick = async () => {
      await saveUrl();
      const p = await Sync.ping();
      toast(p ? `Connected to ${p.name}` : "Can't reach the server from here");
    };
    $("#syncNow").onclick = async () => { await saveUrl(); await Sync.run({ manual: true }); await loadAll(); render(); };
    $("#drop").onchange = (e) => DB.kvSet("dropOriginals", e.target.checked);
    if (Watch.has()) {
      const ws = Watch.status() || {};
      $("#wStatus").innerHTML = !ws.ready ? `Garmin Connect not available${ws.error ? ` (${esc(ws.error)})` : ""} — is the Garmin Connect app installed?`
        : !ws.device ? "No Garmin watch paired in Garmin Connect"
        : `${esc(ws.device)} · ${ws.connected ? "connected" : "not connected"} · ${ws.appInstalled ? "TrailKeeper watch app installed" : "watch app not found"}`;
      $("#wTrails").onclick = async () => { await Watch.pushTrails(true); toast("Trails sent — open TrailKeeper on the watch to see them"); };
      $("#wSync").onclick = () => { Watch.send({ t: "sync" }); toast("Asked the watch for finished hikes (open TrailKeeper on the watch)"); };
    }
    $("#meName").onchange = async (e) => {
      ME.name = e.target.value.trim() || "Me";
      await DB.kvSet("raterName", ME.name);
      // update the name on your existing ratings
      for (const t of S.trails) if (t.ratings && t.ratings[ME.id]) { t.ratings[ME.id].name = ME.name; await DB.save("trails", t); }
      toast("Name saved");
    };
    // ---- trail import (runs on the home server)
    let impPoll = null;
    cleanups.push(() => clearInterval(impPoll));
    const showImp = (st) => {
      const el = $("#impStatus");
      if (!el) return;
      $("#impProg").hidden = !st.running;
      $("#impGo").disabled = !!st.running;
      if (!st.stage) { el.textContent = ""; return; }
      el.innerHTML = esc(st.stage) + (st.running && st.added ? ` · ${st.added} added so far` : "") +
        (st.error ? `<br><span class="err">${esc(st.error)}</span>` : "") +
        ((st.warnings || []).length ? `<br><span class="err">Skipped: ${esc(st.warnings.join("; "))}</span>` : "") +
        (!st.running && st.curated_missing && st.curated_missing.length ? `<br><span class="muted">Popular hikes not found on the map: ${esc(st.curated_missing.join(", "))}</span>` : "");
    };
    const pollImp = async (fromStart) => {
      try {
        const r = await fetch(S.server + "/api/import/status");
        const j = await r.json();
        showImp(j.status);
        if (!j.status.running && impPoll) {
          clearInterval(impPoll); impPoll = null;
          if (fromStart) { await Sync.run({ manual: true }); await loadAll(); toast(`Added ${j.status.added || 0} trails`); }
        }
        return j;
      } catch { return null; }
    };
    (async () => {
      const j = (await Sync.ping()) ? await pollImp(false) : null;
      const box = $("#impRegions");
      if (!box) return;
      if (!j) { box.textContent = "Connect to your home server to load trails."; $("#impGo").disabled = true; return; }
      box.innerHTML = Object.entries(j.regions).map(([k, label]) => `<label class="check" style="margin:0"><input type="checkbox" data-region="${k}" checked> ${esc(label)}</label>`).join("");
      if (j.status.running) impPoll = setInterval(() => pollImp(true), 2000);
    })();
    $("#impGo").onclick = async () => {
      const regions = $$("[data-region]:checked").map((x) => x.dataset.region);
      if (!regions.length) return toast("Pick at least one area");
      const sources = $$("[data-src]:checked").map((x) => x.dataset.src);
      if (!sources.length) return toast("Pick at least one source");
      const body = { regions, sources, minMi: parseFloat($("#impMin").value) || 3, maxMi: parseFloat($("#impMax").value) || 15 };
      try {
        const r = await fetch(S.server + "/api/import/osm", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        const j = await r.json();
        showImp(j.status);
        clearInterval(impPoll);
        impPoll = setInterval(() => pollImp(true), 2000);
      } catch { toast("Can't reach the home server"); }
    };
    $("#metric").onchange = async (e) => { await DB.kvSet("metric", e.target.checked); fmt.setMetric(e.target.checked); };
    $("#layer").onchange = async (e) => { S.layer = e.target.value; await DB.kvSet("layer", S.layer); };
  };

  // ------------------------------------------------------------------ share intents
  async function handleShare() {
    const raw = Native.call("getPendingShare");
    if (!raw) return;
    let share;
    try { share = JSON.parse(raw); } catch { return; }
    // open the add screen with the trail list underneath, so Back lands on Trails
    stack = [{ view: "trails", params: {} }];
    if (share.gpx) go("add", { gpx: share.gpx });
    else if (share.text) go("add", { text: share.text });
  }
  window.onAndroidShare = handleShare;

  // ------------------------------------------------------------------ boot
  async function boot() {
    fmt.setMetric(await DB.kvGet("metric", false));
    S.layer = await DB.kvGet("layer", "topo");
    VIEWS.trails.mode = await DB.kvGet("trailsMode", "list");
    F = { ...F_DEFAULT, ...(await DB.kvGet("filters", {})) };
    ME.id = await DB.kvGet("raterId", null);
    if (!ME.id) { ME.id = Geo.uuid(); await DB.kvSet("raterId", ME.id); }
    ME.name = await DB.kvGet("raterName", "Me");
    await Here.init();
    await loadAll();
    const relinked = await relinkUnsorted();
    await Rec.load();
    $("#back").onclick = () => back();
    $$("#tabs button").forEach((b) => (b.onclick = () => go(b.dataset.tab, {}, { root: true })));
    $("#syncBtn").onclick = async () => { await Sync.run({ manual: true }); await loadAll(); if (await relinkUnsorted()) Sync.run(); render(); };
    Sync.onStatus((s) => {
      const pill = $("#syncBtn");
      pill.dataset.state = s.state;
      $("#syncText").textContent = { ok: "Synced", away: "Away", syncing: "Syncing", error: "Sync error", idle: "Sync" }[s.state] || "Sync";
      pill.title = s.text;
    });
    go(Rec.active ? "record" : "trails", {}, { root: true });
    if (relinked) { toast(`Sorted ${relinked} photo${relinked > 1 ? "s" : ""} onto the hike they were taken on`, 4000); Sync.run(); }
    Watch.start();
    handleShare();
    const autoSync = async () => {
      if (Rec.active) return; // don't spend battery while hiking
      await Sync.run();
      if (Sync.status.changed) {
        await loadAll();
        if (await relinkUnsorted()) Sync.run();
        const v = stack[stack.length - 1]?.view;
        if (v !== "add" && !$("#modal").innerHTML) render();
      }
    };
    setTimeout(autoSync, 800);
    setInterval(autoSync, 5 * 60e3);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) autoSync(); });
  }

  window.TK = { S, Rec, go, render, loadAll, importPhotos, Native, Watch };
  boot().catch((e) => { app.innerHTML = `<div class="card">Startup error: ${esc(e.message)}</div>`; console.error(e); });
})();
