// Hike trimming: cut the start, the end or sections in the middle out of a recorded hike,
// and spot stretches at car speed ("forgot to stop the hike before driving home").
// Shared by the phone app and the server web page. Needs Geo (geo.js) and TileMap (map.js).
(function () {
  const DRIVE_MS = 7;        // m/s (~16 mph): faster than any hiker, sustained
  const ROLL_MS = 2.2;       // m/s: slow rolling in a parking lot, used to extend a drive
  const WINDOW_S = 30;       // smoothing window for speeds, each side

  // ---------------------------------------------------------------- track helpers
  // A hike's track as separate pieces; hike.breaks holds the indices where a new piece starts.
  function segments(h) {
    const t = (h && h.track) || [];
    const br = ((h && h.breaks) || []).filter((i) => i > 0 && i < t.length).sort((a, b) => a - b);
    const out = [];
    let s = 0;
    for (const b of br) { if (b > s) out.push(t.slice(s, b)); s = b; }
    if (t.length > s) out.push(t.slice(s));
    return out.filter((seg) => seg.length);
  }

  function stats(track, breaks) {
    const segs = segments({ track, breaks });
    let distanceM = 0, movingMs = 0, gainM = 0, elapsedMs = 0;
    for (const seg of segs) {
      const st = Geo.trackStats(seg);
      distanceM += st.distanceM;
      movingMs += st.movingMs;
      gainM += st.gainM;
      if (seg.length > 1) elapsedMs += (seg[seg.length - 1][3] || 0) - (seg[0][3] || 0);
    }
    return { distanceM: Math.round(distanceM), movingMs, gainM: Math.round(gainM), elapsedMs };
  }

  // cumulative distance along the track (no distance across a break)
  function cumulative(track, breaks) {
    const br = new Set(breaks || []);
    const cum = new Float64Array(track.length);
    for (let i = 1; i < track.length; i++) cum[i] = cum[i - 1] + (br.has(i) ? 0 : Geo.dist(track[i - 1], track[i]));
    return cum;
  }

  // speed at each point (m/s), averaged over +/- WINDOW_S seconds
  function speeds(track, breaks) {
    const n = track.length;
    const sp = new Float64Array(n);
    if (n < 2 || !track[0][3]) return sp;
    const cum = cumulative(track, breaks);
    let j = 0, k = 0;
    for (let i = 0; i < n; i++) {
      const t = track[i][3];
      while (track[j][3] < t - WINDOW_S * 1000) j++;
      if (k < i) k = i;
      while (k + 1 < n && track[k + 1][3] <= t + WINDOW_S * 1000) k++;
      // straight stretches are stored as few, far-apart points: always reach the neighbors
      const jj = i > 0 ? Math.min(j, i - 1) : j, kk = i < n - 1 ? Math.max(k, i + 1) : k;
      const dt = (track[kk][3] - track[jj][3]) / 1000;
      if (dt > 5) { sp[i] = (cum[kk] - cum[jj]) / dt; continue; }
      sp[i] = 0;
    }
    return sp;
  }

  // Stretches that look like driving: [{from, to, distanceM, durMs, where}]
  function detectDrives(track, breaks) {
    const n = (track || []).length;
    if (n < 5 || !track[0][3]) return [];
    const sp = speeds(track, breaks);
    const cum = cumulative(track, breaks);
    const groups = [];
    for (let i = 0; i < n; i++) {
      if (sp[i] < DRIVE_MS) continue;
      const g = groups[groups.length - 1];
      // next point, or a short stop (lights, traffic) in between: same drive
      if (g && (i === g.to + 1 || track[i][3] - track[g.to][3] < 180e3)) g.to = i;
      else groups.push({ from: i, to: i });
    }
    const out = [];
    const t0 = track[0][3], tN = track[n - 1][3];
    for (const g of groups) {
      if (track[g.to][3] - track[g.from][3] < 60e3 || cum[g.to] - cum[g.from] < 800) continue;
      // include the slow rolling around the fast part (parking lot, residential streets)
      let a = g.from, b = g.to;
      while (a > 0 && sp[a - 1] >= ROLL_MS && track[g.from][3] - track[a - 1][3] < 300e3) a--;
      while (b < n - 1 && sp[b + 1] >= ROLL_MS && track[b + 1][3] - track[g.to][3] < 300e3) b++;
      if (track[a][3] - t0 < 120e3) a = 0;
      if (tN - track[b][3] < 120e3) b = n - 1;
      const where = a === 0 ? "start" : b === n - 1 ? "end" : "middle";
      if (a === 0 && b === n - 1) continue; // the whole thing is fast: not a hike to trim
      out.push({ from: a, to: b, distanceM: Math.round(cum[b] - cum[a]), durMs: track[b][3] - track[a][3], where });
    }
    return out;
  }

  // Drives worth suggesting for this hike (none once trimmed or dismissed)
  function suggest(h) {
    if (!h || h.trimmed || h.driveDismissed || !h.track || h.track.length < 5) return [];
    return detectDrives(h.track, h.breaks);
  }

  // Remove index ranges [from, to] (inclusive) from the track; returns {track, breaks}
  function cutTrack(track, breaks, cuts) {
    const n = track.length;
    const cut = new Uint8Array(n);
    for (const [a, b] of cuts) for (let i = Math.max(0, a); i <= Math.min(n - 1, b); i++) cut[i] = 1;
    const br = new Set(breaks || []);
    const out = [], outBreaks = [];
    let prevKept = true;
    for (let i = 0; i < n; i++) {
      if (cut[i]) { prevKept = false; continue; }
      if (out.length && (!prevKept || br.has(i))) outBreaks.push(out.length);
      out.push(track[i]);
      prevKept = true;
    }
    return { track: out, breaks: outBreaks };
  }

  // The hike fields to save after applying cuts (keeps the untouched original for "Restore")
  function apply(h, cuts) {
    const { track, breaks } = cutTrack(h.track, h.breaks, cuts);
    if (track.length < 2) throw new Error("That would remove the whole hike");
    // trail parts point into the track: move them to the matching kept points
    let parts = h.parts || null;
    if (parts && parts.length) {
      const n0 = h.track.length;
      const cut = new Uint8Array(n0);
      for (const [a, b] of cuts) for (let i = Math.max(0, a); i <= Math.min(n0 - 1, b); i++) cut[i] = 1;
      const newIdx = new Int32Array(n0 + 1).fill(-1);
      let k = 0;
      for (let i = 0; i < n0; i++) if (!cut[i]) newIdx[i] = k++;
      const firstKeptFrom = (from) => { for (let i = from; i < n0; i++) if (newIdx[i] >= 0) return newIdx[i]; return -1; };
      const out = [];
      for (const p of parts) {
        const f = firstKeptFrom(p.from);
        if (f < 0) continue;
        if (out.length && out[out.length - 1].from === f) out[out.length - 1] = { ...p, from: f };
        else out.push({ ...p, from: f });
      }
      if (out.length) out[0].from = 0;
      parts = out.length > 1 ? out : null;
    }
    const kept = stats(track, breaks);
    const full = stats(h.track, h.breaks);
    // keep the recorded totals (e.g. the watch's barometric climb) and take off only what was cut
    const adj = (orig, f, k) => { const v = (orig || 0) - Math.max(0, f - k); return Math.round(orig > 0 && v > 0 ? v : k); };
    const st = {
      distanceM: adj(h.distanceM, full.distanceM, kept.distanceM),
      gainM: adj(h.gainM, full.gainM, kept.gainM),
      movingMs: adj(h.movingMs, full.movingMs, kept.movingMs),
      elapsedMs: kept.elapsedMs,
    };
    const segs = segments({ track, breaks });
    const inKept = (t) => segs.some((s) => t >= s[0][3] - 60e3 && t <= s[s.length - 1][3] + 60e3);
    const original = h.original || {
      track: h.track, breaks: h.breaks || [], startedAt: h.startedAt, endedAt: h.endedAt,
      distanceM: h.distanceM, gainM: h.gainM, movingMs: h.movingMs, elapsedMs: h.elapsedMs, marks: h.marks || [],
      parts: h.parts || null,
    };
    return {
      track, breaks, startedAt: track[0][3] || h.startedAt, endedAt: track[track.length - 1][3] || h.endedAt,
      distanceM: st.distanceM, gainM: st.gainM, movingMs: st.movingMs, elapsedMs: st.elapsedMs,
      marks: (h.marks || []).filter((m) => inKept(m[0])), trimmed: true, original, parts,
    };
  }

  function restore(h) {
    const o = h.original;
    if (!o) return null;
    return { ...o, trimmed: false, original: null, driveDismissed: true };
  }

  // ---------------------------------------------------------------- editor
  const STYLE = `
.tk-trim{display:flex;flex-direction:column;height:100%;background:var(--bg);color:var(--text)}
.tk-trim .tk-trim-map{flex:1;min-height:200px;position:relative;background:var(--mapbg)}
.tk-trim .tk-trim-panel{background:var(--card);border-top:1px solid var(--line);padding:10px 12px calc(10px + env(safe-area-inset-bottom,0px));max-height:62%;overflow:auto}
.tk-trim .tk-trim-inner{max-width:880px;margin:0 auto}
.tk-trim .tk-hint{font-size:13px;color:var(--muted);margin:2px 0 8px}
.tk-trim .tk-sugg{background:rgba(224,49,49,.10);border:1px solid rgba(224,49,49,.35);border-radius:10px;padding:8px 10px;font-size:14px;margin-bottom:8px}
.tk-trim canvas.tk-bar{width:100%;height:58px;display:block;touch-action:none;cursor:pointer;border-radius:8px}
.tk-trim .tk-sel{display:flex;justify-content:space-between;font-size:13px;color:var(--muted);margin:4px 2px 8px}
.tk-trim .tk-sel b{color:var(--text)}
.tk-trim .tk-row{display:flex;gap:8px;flex-wrap:wrap;margin:6px 0}
.tk-trim .tk-row button{flex:1 1 40%;border:0;border-radius:10px;padding:10px;font-weight:600;font-size:14px;cursor:pointer;background:var(--surface2);color:var(--text)}
.tk-trim .tk-row button.tk-pri{background:var(--green2);color:var(--on-primary)}
.tk-trim .tk-row button.tk-red{background:rgba(224,49,49,.14);color:var(--danger)}
.tk-trim .tk-row button:disabled{opacity:.45;cursor:default}
.tk-trim .tk-cuts{display:flex;flex-direction:column;gap:6px;margin:8px 0}
.tk-trim .tk-cut{display:flex;align-items:center;gap:8px;background:var(--surface2);border-radius:8px;padding:7px 10px;font-size:13px}
.tk-trim .tk-cut span{flex:1}
.tk-trim .tk-cut button{border:0;background:none;color:var(--link);font-weight:600;cursor:pointer;font-size:13px}
.tk-trim .tk-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin:8px 0}
.tk-trim .tk-stats div{background:var(--surface2);border-radius:8px;padding:6px 8px;text-align:center}
.tk-trim .tk-stats b{display:block;font-size:15px}
.tk-trim .tk-stats s{color:var(--muted);font-size:12px}
.tk-trim .tk-stats span{font-size:11px;color:var(--muted)}
.tk-trim .tk-legend{display:flex;gap:12px;font-size:11px;color:var(--muted);margin:4px 2px 0}
.tk-trim .tk-legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:4px;vertical-align:-1px}`;
  function injectCss() {
    if (document.getElementById("tk-trim-css")) return;
    const s = document.createElement("style");
    s.id = "tk-trim-css";
    s.textContent = STYLE;
    document.head.appendChild(s);
  }
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  // opts: {makeMap(el), fmt:{dist,elev,dur,time}, onSave(fields), onCancel(), confirm(msg) -> Promise<bool>}
  function editor(el, h, opts) {
    injectCss();
    const fmt = opts.fmt;
    const track = h.track || [];
    const n = track.length;
    const breaks = h.breaks || [];
    const sp = speeds(track, breaks);
    const cum = cumulative(track, breaks);
    const drives = detectDrives(track, breaks);
    const suggested = !h.trimmed && !h.driveDismissed && drives.length > 0;
    let cuts = suggested ? drives.map((d) => ({ from: d.from, to: d.to, drive: true })) : [];
    let a = 0, b = n - 1; // selection
    let picked = false;   // has the user moved a handle yet?
    const before = { distanceM: h.distanceM, elapsedMs: h.elapsedMs, gainM: h.gainM };

    el.innerHTML = `<div class="tk-trim">
      <div class="tk-trim-map" id="tkTrimMap"></div>
      <div class="tk-trim-panel"><div class="tk-trim-inner">
        ${suggested ? `<div class="tk-sugg">&#128663; ${drives.map((d) => `Looks like you drove <b>${fmt.dist(d.distanceM)}</b> ${d.where === "end" ? "at the end" : d.where === "start" ? "at the start" : "in the middle"}`).join("; ")}. It's marked to be removed below.</div>` : ""}
        <div class="tk-hint">Drag the two handles on the bar to select part of the hike (red on the map), then remove it or keep only it.</div>
        <canvas class="tk-bar" id="tkBar"></canvas>
        <div class="tk-legend"><span><i style="background:#2b8a3e"></i>Walking</span><span><i style="background:#f59f00"></i>Fast</span><span><i style="background:#e03131"></i>Car speed</span><span><i style="background:#868e96"></i>Removed</span></div>
        <div class="tk-sel" id="tkSel"></div>
        <div class="tk-row">
          <button class="tk-red" id="tkRemove">Remove selected</button>
          <button id="tkKeep">Keep only selected</button>
        </div>
        <div class="tk-cuts" id="tkCuts"></div>
        <div class="tk-stats" id="tkStats"></div>
        <div class="tk-row">
          <button id="tkCancel">Cancel</button>
          ${h.original ? `<button id="tkRestore">Restore original</button>` : ""}
          <button class="tk-pri" id="tkSave">Save</button>
        </div>
      </div></div></div>`;
    const $ = (s) => el.querySelector(s);
    const map = opts.makeMap($("#tkTrimMap"));
    if (n > 1) map.fit(track, 40);

    const isCut = (i) => cuts.some((c) => i >= c.from && i <= c.to);
    const timeAt = (i) => (track[i] && track[i][3] ? fmt.time(track[i][3]) : "#" + i);

    function drawMap() {
      const lines = [];
      // removed parts in gray, kept parts in blue, selection in red on top
      let run = [], runCut = null;
      const flush = () => { if (run.length > 1) lines.push(runCut ? { points: run, color: "#868e96", width: 3, dash: [6, 6] } : { points: run, color: "#1971c2", width: 5 }); };
      const br = new Set(breaks);
      for (let i = 0; i < n; i++) {
        const c = isCut(i);
        if (br.has(i) || (runCut !== null && c !== runCut)) {
          flush();
          run = br.has(i) ? [] : [track[i - 1]];
        }
        runCut = c;
        run.push(track[i]);
      }
      flush();
      if (picked && b > a) lines.push({ points: track.slice(a, b + 1), color: "#e03131", width: 6 });
      map.lines = lines;
      map.markers = n && picked ? [
        { lat: track[a][0], lon: track[a][1], label: "A", color: "#e03131" },
        { lat: track[b][0], lon: track[b][1], label: "B", color: "#e03131" },
      ] : [];
      map.draw();
    }

    // timeline bar: speed colors, removed parts dimmed, selection box with handles
    const bar = $("#tkBar");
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
      const style = getComputedStyle(el);
      g.fillStyle = style.getPropertyValue("--surface2") || "#eee";
      g.fillRect(0, 0, w, ht);
      const y0 = 14, y1 = ht - 14;
      for (let i = 0; i < n; i++) {
        const x = xOf(i), x2 = i < n - 1 ? xOf(i + 1) : x + 1;
        const v = sp[i];
        g.fillStyle = isCut(i) ? "#868e96" : v >= DRIVE_MS ? "#e03131" : v >= ROLL_MS ? "#f59f00" : "#2b8a3e";
        // taller = faster (capped)
        const hh = Math.max(6, Math.min(1, v / 20) * (y1 - y0));
        g.fillRect(x, y1 - hh, Math.max(1, x2 - x), hh);
      }
      // selection
      const xa = xOf(a), xb = xOf(b);
      if (picked) {
        g.fillStyle = "rgba(224,49,49,.14)";
        g.fillRect(xa, 4, xb - xa, ht - 8);
        g.strokeStyle = "#e03131";
        g.lineWidth = 2;
        g.strokeRect(xa, 4, xb - xa, ht - 8);
      }
      for (const [x, lab] of [[xa, "A"], [xb, "B"]]) {
        g.fillStyle = "#e03131";
        g.beginPath();
        g.roundRect ? g.roundRect(x - 9, ht / 2 - 13, 18, 26, 5) : g.rect(x - 9, ht / 2 - 13, 18, 26);
        g.fill();
        g.fillStyle = "#fff";
        g.font = "bold 11px system-ui,sans-serif";
        g.textAlign = "center";
        g.textBaseline = "middle";
        g.fillText(lab, x, ht / 2 + 1);
      }
    }

    let drag = null;
    bar.addEventListener("pointerdown", (e) => {
      const r = bar.getBoundingClientRect();
      const x = e.clientX - r.left;
      drag = Math.abs(x - xOf(a)) <= Math.abs(x - xOf(b)) ? "a" : "b";
      if (Math.abs(x - xOf(a)) === Math.abs(x - xOf(b))) drag = x < xOf(a) ? "a" : "b";
      bar.setPointerCapture(e.pointerId);
      move(e);
    });
    bar.addEventListener("pointermove", (e) => { if (drag) move(e); });
    const end = () => { drag = null; };
    bar.addEventListener("pointerup", end);
    bar.addEventListener("pointercancel", end);
    function move(e) {
      const r = bar.getBoundingClientRect();
      const i = iOf(e.clientX - r.left);
      if (drag === "a") a = Math.min(i, b); else b = Math.max(i, a);
      picked = true;
      update(true);
    }

    function selectionText() {
      if (!picked) return `<span>${timeAt(0)} to ${timeAt(n - 1)}</span><span>whole hike</span>`;
      if (b <= a) return "Nothing selected";
      return `<span><b>${timeAt(a)}</b> to <b>${timeAt(b)}</b></span><span>${fmt.dist(cum[b] - cum[a])} selected</span>`;
    }
    function cutsText() {
      if (!cuts.length) return "";
      return cuts.map((c, k) => `<div class="tk-cut"><span>${c.drive ? "&#128663; " : ""}Remove ${timeAt(c.from)} to ${timeAt(c.to)} · ${fmt.dist(cum[c.to] - cum[c.from])}${c.drive ? " (driving)" : ""}</span><button data-undo="${k}">Undo</button></div>`).join("");
    }
    function result() {
      try { return apply(h, cuts.map((c) => [c.from, c.to])); } catch { return null; }
    }
    function update(light) {
      drawBar();
      drawMap();
      $("#tkSel").innerHTML = selectionText();
      const full = !picked || (a === 0 && b === n - 1);
      $("#tkRemove").disabled = b <= a || full;
      $("#tkKeep").disabled = b <= a || full;
      if (light) return;
      $("#tkCuts").innerHTML = cutsText();
      el.querySelectorAll("[data-undo]").forEach((btn) => (btn.onclick = () => { cuts.splice(+btn.dataset.undo, 1); update(); }));
      const r = cuts.length ? result() : null;
      const cell = (label, now, was, f) => `<div><b>${f(now)}</b>${r && Math.round(now) !== Math.round(was) ? `<s>${f(was)}</s>` : ""}<span>${label}</span></div>`;
      $("#tkStats").innerHTML = r
        ? cell("Distance", r.distanceM, before.distanceM, fmt.dist) + cell("Time", r.elapsedMs, before.elapsedMs, fmt.dur) + cell("Elev. gain", r.gainM, before.gainM, fmt.elev)
        : cell("Distance", before.distanceM, before.distanceM, fmt.dist) + cell("Time", before.elapsedMs, before.elapsedMs, fmt.dur) + cell("Elev. gain", before.gainM, before.gainM, fmt.elev);
      $("#tkSave").disabled = !cuts.length && !suggested;
      if (cuts.length && !r) $("#tkStats").innerHTML = `<div style="grid-column:1/-1;color:var(--danger)">That would remove the whole hike.</div>`;
    }
    $("#tkRemove").onclick = () => { cuts.push({ from: a, to: b }); a = 0; b = n - 1; picked = false; update(); };
    $("#tkKeep").onclick = () => {
      if (a > 0) cuts.push({ from: 0, to: a - 1 });
      if (b < n - 1) cuts.push({ from: b + 1, to: n - 1 });
      a = 0; b = n - 1; picked = false; update();
    };
    $("#tkCancel").onclick = () => opts.onCancel && opts.onCancel();
    if ($("#tkRestore")) $("#tkRestore").onclick = async () => {
      if (opts.confirm && !(await opts.confirm("Put back everything that was trimmed from this hike?"))) return;
      opts.onSave(restore(h));
    };
    $("#tkSave").onclick = () => {
      if (!cuts.length) { opts.onSave({ driveDismissed: true }); return; } // suggestion un-done: don't ask again
      const r = result();
      if (!r) return;
      r.driveDismissed = true;
      opts.onSave(r);
    };
    const ro = new ResizeObserver(() => drawBar());
    ro.observe(bar);
    update();
    requestAnimationFrame(() => { if (n > 1) { map.resize && map.resize(); map.fit(track, 40); drawMap(); } });
    return () => { ro.disconnect(); if (map.destroy) map.destroy(); };
  }

  window.Trim = { segments, stats, speeds, detectDrives, suggest, cutTrack, apply, restore, editor };
})();
