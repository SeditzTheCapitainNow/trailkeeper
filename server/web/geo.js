// Geometry, GPX, track statistics and AllTrails link parsing.
(function () {
  const R = 6371008.8;
  const rad = (d) => (d * Math.PI) / 180;

  function dist(a, b) {
    // a, b: [lat, lon, ...]
    const dLat = rad(b[0] - a[0]);
    const dLon = rad(b[1] - a[1]);
    const s =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  }

  function pathLength(pts) {
    let d = 0;
    for (let i = 1; i < pts.length; i++) d += dist(pts[i - 1], pts[i]);
    return d;
  }

  // Elevation gain with hysteresis so GPS/altitude noise doesn't inflate it.
  function elevationGain(pts, idx = 2, threshold = 4) {
    let gain = 0;
    let ref = null;
    for (const p of pts) {
      const e = p[idx];
      if (e == null || isNaN(e)) continue;
      if (ref == null) { ref = e; continue; }
      if (e - ref >= threshold) { gain += e - ref; ref = e; }
      else if (ref - e >= threshold) { ref = e; }
    }
    return gain;
  }

  function bounds(pts) {
    if (!pts || !pts.length) return null;
    let s = 90, w = 180, n = -90, e = -180;
    for (const p of pts) {
      if (p[0] < s) s = p[0];
      if (p[0] > n) n = p[0];
      if (p[1] < w) w = p[1];
      if (p[1] > e) e = p[1];
    }
    return { s, w, n, e };
  }

  // Simplify a polyline (Douglas-Peucker, meters) to keep storage small.
  function simplify(pts, tol = 3) {
    if (pts.length < 3) return pts.slice();
    const keep = new Uint8Array(pts.length);
    keep[0] = keep[pts.length - 1] = 1;
    const stack = [[0, pts.length - 1]];
    const lat0 = rad(pts[0][0]);
    const xy = pts.map((p) => [rad(p[1]) * Math.cos(lat0) * R, rad(p[0]) * R]);
    while (stack.length) {
      const [a, b] = stack.pop();
      let maxD = 0, idx = -1;
      const [ax, ay] = xy[a], [bx, by] = xy[b];
      const dx = bx - ax, dy = by - ay;
      const len2 = dx * dx + dy * dy || 1e-9;
      for (let i = a + 1; i < b; i++) {
        const [px, py] = xy[i];
        let t = ((px - ax) * dx + (py - ay) * dy) / len2;
        t = Math.max(0, Math.min(1, t));
        const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
        if (d > maxD) { maxD = d; idx = i; }
      }
      if (maxD > tol && idx > 0) {
        keep[idx] = 1;
        stack.push([a, idx], [idx, b]);
      }
    }
    return pts.filter((_, i) => keep[i]);
  }

  // Closest point on a route: returns {distM (off-route), alongM (progress)}.
  function progressOnRoute(route, p) {
    if (!route || route.length < 2) return null;
    const lat0 = rad(p[0]);
    const toXY = (q) => [rad(q[1]) * Math.cos(lat0) * R, rad(q[0]) * R];
    const P = toXY(p);
    let best = { distM: Infinity, alongM: 0 };
    let along = 0;
    let A = toXY(route[0]);
    for (let i = 1; i < route.length; i++) {
      const B = toXY(route[i]);
      const dx = B[0] - A[0], dy = B[1] - A[1];
      const segLen = Math.hypot(dx, dy);
      let t = segLen ? ((P[0] - A[0]) * dx + (P[1] - A[1]) * dy) / (segLen * segLen) : 0;
      t = Math.max(0, Math.min(1, t));
      const d = Math.hypot(P[0] - (A[0] + t * dx), P[1] - (A[1] + t * dy));
      if (d < best.distM) best = { distM: d, alongM: along + t * segLen };
      along += segLen;
      A = B;
    }
    best.totalM = along;
    return best;
  }

  // Position along a timed track ([lat,lon,ele,t]) at time t (ms).
  function positionAt(track, t) {
    if (!track || !track.length) return null;
    if (t <= track[0][3]) return track[0][3] - t < 10 * 60e3 ? track[0] : null;
    const last = track[track.length - 1];
    if (t >= last[3]) return t - last[3] < 10 * 60e3 ? last : null;
    let lo = 0, hi = track.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (track[mid][3] <= t) lo = mid; else hi = mid;
    }
    const a = track[lo], b = track[hi];
    const f = (t - a[3]) / Math.max(1, b[3] - a[3]);
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
  }

  // Raw GPS fixes [t, lat, lon, alt, acc] -> filtered track + stats.
  function processFixes(fixes, pauses = []) {
    const paused = (t) => pauses.some(([a, b]) => t >= a && t <= (b || Infinity));
    const track = [];
    for (const f of fixes) {
      const [t, lat, lon, alt, acc] = f;
      if (acc != null && acc > 35) continue;
      if (paused(t)) continue;
      const p = [lat, lon, alt == null ? null : Math.round(alt * 10) / 10, t];
      const prev = track[track.length - 1];
      if (prev && dist(prev, p) < 2.5) continue; // jitter while standing still
      track.push(p);
    }
    return { track, ...trackStats(track, pauses) };
  }

  function trackStats(track, pauses = []) {
    let distanceM = 0, movingMs = 0;
    for (let i = 1; i < track.length; i++) {
      const d = dist(track[i - 1], track[i]);
      const dt = track[i][3] - track[i - 1][3];
      // skip big jumps across a pause
      const crossesPause = pauses.some(([a, b]) => b && track[i - 1][3] <= a && track[i][3] >= b);
      if (crossesPause) continue;
      distanceM += d;
      if (dt > 0 && dt < 120e3 && d / (dt / 1000) > 0.3) movingMs += dt;
    }
    return { distanceM, movingMs, gainM: elevationGain(track) };
  }

  // ---------------------------------------------------------------- GPX
  function parseGPX(text) {
    const doc = new DOMParser().parseFromString(text, "application/xml");
    if (doc.querySelector("parsererror")) throw new Error("Not a valid GPX file");
    const nameEl = doc.querySelector("trk > name, rte > name, metadata > name");
    const grab = (sel) =>
      Array.from(doc.getElementsByTagName(sel)).map((el) => {
        const ele = el.getElementsByTagName("ele")[0];
        const time = el.getElementsByTagName("time")[0];
        return [
          parseFloat(el.getAttribute("lat")),
          parseFloat(el.getAttribute("lon")),
          ele ? parseFloat(ele.textContent) : null,
          time ? Date.parse(time.textContent) : null,
        ];
      }).filter((p) => !isNaN(p[0]) && !isNaN(p[1]));
    let pts = grab("trkpt");
    if (pts.length < 2) pts = grab("rtept");
    const wpts = grab("wpt");
    if (pts.length < 2 && !wpts.length) throw new Error("GPX has no track, route or waypoint");
    if (pts.length < 2) pts = [];
    const descEl = doc.querySelector("metadata > desc, trk > desc, rte > desc");
    const desc = descEl ? descEl.textContent.trim() : "";
    const links = Array.from(doc.getElementsByTagName("link")).map((l) => l.getAttribute("href")).filter(Boolean);
    const area = (desc.match(/^Area:\s*(.+)$/m) || [])[1] || null;
    let tk = null;
    const tkEl = Array.from(doc.getElementsByTagName("*")).find((el) => el.localName === "trailkeeper");
    if (tkEl) { try { tk = JSON.parse(tkEl.textContent); } catch { tk = null; } }
    return {
      name: nameEl ? nameEl.textContent.trim() : null,
      points: pts, waypoint: wpts[0] || null, desc, links, area: area ? area.trim() : null, tk,
    };
  }

  // Pull a GPX document out of pasted text (e.g. a TrailKeeper "Copy as text" message).
  function extractGPX(text) {
    if (!text) return null;
    const start = text.search(/<\?xml[^>]*>\s*<gpx|<gpx[\s>]/i);
    const end = text.search(/<\/gpx>/i);
    if (start < 0 || end < start) return null;
    return text.slice(start, end + 6);
  }

  // opts: {timed, desc, link, linkText, waypoint: [lat, lon], waypointName}
  function toGPX(name, pts, opts = {}) {
    const esc = (s) => String(s || "").replace(/[<&>"]/g, (c) => ({ "<": "&lt;", "&": "&amp;", ">": "&gt;", '"': "&quot;" }[c]));
    const ll = (p) => `lat="${(+p[0]).toFixed(6)}" lon="${(+p[1]).toFixed(6)}"`;
    const out = [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<gpx version="1.1" creator="TrailKeeper" xmlns="http://www.topografix.com/GPX/1/1">`,
      `<metadata><name>${esc(name)}</name>` +
        (opts.desc ? `<desc>${esc(opts.desc)}</desc>` : "") +
        (opts.link ? `<link href="${esc(opts.link)}"><text>${esc(opts.linkText || "Link")}</text></link>` : "") +
        (opts.ext ? `<extensions><trailkeeper xmlns="https://trailkeeper.app/gpx/1">${esc(JSON.stringify(opts.ext))}</trailkeeper></extensions>` : "") +
        `</metadata>`,
    ];
    if (opts.waypoint) out.push(`<wpt ${ll(opts.waypoint)}><name>${esc(opts.waypointName || "Trailhead")}</name></wpt>`);
    if (pts && pts.length > 1) {
      out.push(`<trk><name>${esc(name)}</name><trkseg>`);
      const br = new Set(opts.breaks || []);
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        if (br.has(i) && i > 0) out.push(`</trkseg><trkseg>`);
        out.push(`<trkpt ${ll(p)}>` +
          (p[2] != null ? `<ele>${(+p[2]).toFixed(1)}</ele>` : "") +
          (opts.timed && p[3] ? `<time>${new Date(p[3]).toISOString()}</time>` : "") +
          `</trkpt>`);
      }
      out.push(`</trkseg></trk>`);
    }
    out.push(`</gpx>`);
    return out.join("\n") + "\n";
  }

  // ---------------------------------------------------------------- AllTrails links
  const titleCase = (s) =>
    s.split(/[\s-]+/).filter(Boolean).map((w) =>
      /^(and|or|of|the|via|to|at|in|on)$/i.test(w) ? w.toLowerCase() : w[0].toUpperCase() + w.slice(1)
    ).join(" ").replace(/^./, (c) => c.toUpperCase());

  const STATES = { us: "US", ca: "Canada", gb: "UK", mx: "Mexico", au: "Australia", nz: "New Zealand" };

  // Accepts a bare URL or the whole text the AllTrails app shares.
  function parseAllTrails(text) {
    text = (text || "").trim();
    const urls = text.match(/https?:\/\/[^\s"'<>]+/gi) || [];
    const found = urls.find((u) => /alltrails\./i.test(u)) || urls[0];
    const url = found ? found.replace(/[).,]+$/, "") : null;
    let name = null, region = null, slug = null, isShort = false, kind = null;
    // "Check out Cowles Mountain Trail, a 3.0 mile ... on AllTrails" style share text
    const said = text.match(/(?:check out|explore|hike|try|i (?:just )?(?:hiked|completed))\s+(?:the\s+)?(.+?)(?:,| - | – | on alltrails| in [A-Z][^,]*,|\s+https?:)/i);
    if (said && !/^https?:/i.test(said[1]) && said[1].length < 90) name = said[1].trim();
    if (url) {
      let u;
      try { u = new URL(url); } catch { u = null; }
      if (u && /alltrails\./i.test(u.hostname)) {
        const parts = u.pathname.split("/").filter(Boolean);
        const i = parts.findIndex((p) => p === "trail" || p === "explore");
        let segs = i >= 0 ? parts.slice(i + 1) : [];
        if (segs[0] === "trail") segs = segs.slice(1);
        if (segs.length >= 2) {
          kind = "trail";
          slug = segs[segs.length - 1];
          const country = segs[0];
          const state = segs.length >= 3 ? titleCase(segs[1]) : null;
          region = [state, STATES[country] || (country.length <= 2 ? country.toUpperCase() : titleCase(country))].filter(Boolean).join(", ");
          if (!name) name = titleCase(slug.replace(/--?\d+$/, ""));
        } else {
          isShort = true; // e.g. alltrails.page.link/xyz or alltrails.io/xyz
        }
      } else if (!u) {
        return null;
      } else if (!/alltrails/i.test(text)) {
        return null;
      }
    }
    if (!url && !name) return null;
    return { url, name, region, slug, isShort, kind };
  }

  // ---------------------------------------------------------------- formatting
  let metric = false;
  const fmt = {
    setMetric(m) { metric = !!m; },
    get metric() { return metric; },
    dist(m) {
      if (m == null || isNaN(m)) return "–";
      if (metric) return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10000 ? 2 : 1)} km`;
      const mi = m / 1609.344;
      return mi < 0.1 ? `${Math.round(m * 3.28084)} ft` : `${mi.toFixed(mi < 10 ? 2 : 1)} mi`;
    },
    elev(m) {
      if (m == null || isNaN(m)) return "–";
      return metric ? `${Math.round(m)} m` : `${Math.round(m * 3.28084).toLocaleString()} ft`;
    },
    dur(ms) {
      if (!ms || ms < 0) return "0:00";
      const s = Math.floor(ms / 1000);
      const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
      return h ? `${h}:${String(m).padStart(2, "0")}:${String(ss).padStart(2, "0")}` : `${m}:${String(ss).padStart(2, "0")}`;
    },
    pace(distM, ms) {
      if (!distM || distM < 30 || !ms) return "–";
      const unit = metric ? 1000 : 1609.344;
      const secPer = ms / 1000 / (distM / unit);
      if (secPer > 3600 * 3) return "–";
      return `${Math.floor(secPer / 60)}:${String(Math.round(secPer % 60)).padStart(2, "0")} /${metric ? "km" : "mi"}`;
    },
    date(ts) {
      return ts ? new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "";
    },
    time(ts) {
      return ts ? new Date(ts).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : "";
    },
  };

  function uuid() {
    if (crypto.randomUUID) return crypto.randomUUID();
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === "x" ? r : (r & 3) | 8).toString(16);
    });
  }

  window.Geo = {
    dist, pathLength, elevationGain, bounds, simplify, progressOnRoute, positionAt,
    processFixes, trackStats, parseGPX, extractGPX, toGPX, parseAllTrails, titleCase, fmt, uuid,
  };
})();
