// Trail sources: OpenStreetMap, US Forest Service, National Park Service (imported on the server;
// those two have no trail pages to link to), FriendHike, Gaia GPS, AllTrails and Wikiloc.
// Same rules as server/sources.py. Shared by the phone app and the server web page. Needs Geo.
//
// A trail keeps:
//   links       { osm, friendhike, gaia, alltrails }  any subset, each a page URL
//   pathSource  where its current path came from: "recorded", "manual", or a source key
//   enteredFrom the source whose link you used when you added the trail by hand
//   sourceUrl   the link to share: the page of the source the path came from, or the
//               best-ranked link when the path is your own
// Recorded and manual paths are never replaced by another source.
(function () {
  const ORDER = ["recorded", "manual", "friendhike", "osm", "usfs", "nps", "gaia", "alltrails", "wikiloc"];
  const PROTECTED = ["recorded", "manual"];
  const LABELS = { osm: "OpenStreetMap", usfs: "US Forest Service", nps: "National Park Service", friendhike: "FriendHike", gaia: "Gaia GPS", alltrails: "AllTrails", wikiloc: "Wikiloc" };
  const HOSTS = { osm: /openstreetmap\.org/i, friendhike: /friendhike\.com/i, gaia: /gaiagps\.com/i, alltrails: /alltrails\./i, wikiloc: /wikiloc\.com/i };

  const rank = (src) => { const i = ORDER.indexOf(src); return i < 0 ? ORDER.length : i; };
  const kindOfUrl = (url) => Object.keys(HOSTS).find((k) => HOSTS[k].test(url || "")) || null;
  const label = (kOrUrl) => LABELS[kOrUrl] || LABELS[kindOfUrl(kOrUrl)] || "Link";

  // "Path from OpenStreetMap", "Path from your recorded hike", "Path added by you"
  function pathLabel(t) {
    const ps = pathSource(t);
    if (!ps) return "";
    if (ps === "recorded") return "Path from your recorded hike";
    if (ps === "manual") return "Path added by you";
    return `Path from ${LABELS[ps] || ps}`;
  }

  // The trail's links, including the older single sourceUrl.
  function linksOf(t) {
    const links = { ...(t.links || {}) };
    const k = kindOfUrl(t.sourceUrl);
    if (k && !links[k]) links[k] = t.sourceUrl;
    return links;
  }

  // Where the current path came from (also for trails saved before pathSource existed).
  function pathSource(t) {
    if (t.pathSource) return t.pathSource;
    if (!t.route || t.route.length < 2) return null;
    if (t.source === "osm" || t.source === "curated") return "osm";
    if (t.fromHike) return "recorded";
    return "manual";
  }

  // The link to share: the path's own source if it has a page, else the best-ranked link.
  function shareLink(t) {
    const links = linksOf(t);
    const ps = pathSource(t);
    if (ps && links[ps]) return links[ps];
    // your own path: the page you added the trail from (e.g. the Gaia GPS link you pasted)
    if (PROTECTED.includes(ps) && t.enteredFrom && links[t.enteredFrom]) return links[t.enteredFrom];
    // otherwise keep the current link if it's still one of the trail's links, else the best-ranked
    if (t.sourceUrl && Object.values(links).includes(t.sourceUrl)) return t.sourceUrl;
    const best = Object.keys(links).sort((a, b) => rank(a) - rank(b))[0];
    return best ? links[best] : t.sourceUrl || "";
  }

  // The other sources that know this trail, best-ranked first ("Also on").
  function otherLinks(t) {
    const main = shareLink(t);
    const links = linksOf(t);
    return Object.keys(links).filter((k) => links[k] !== main).sort((a, b) => rank(a) - rank(b)).map((k) => ({ kind: k, label: LABELS[k], url: links[k] }));
  }

  // Add or replace one source's link, then recompute the share link.
  function setLink(t, url) {
    const k = kindOfUrl(url);
    if (!k) return false;
    const old = linksOf(t)[k];
    t.links = { ...linksOf(t), [k]: url };
    if (old && t.sourceUrl === old) t.sourceUrl = url;
    t.sourceUrl = shareLink(t);
    return true;
  }
  function removeLink(t, kind) {
    const links = linksOf(t);
    delete links[kind];
    t.links = links;
    if (kindOfUrl(t.sourceUrl) === kind) t.sourceUrl = "";
    t.sourceUrl = shareLink(t);
  }

  // Mark a path you just gave the trail (GPX, tracing, a recorded hike).
  function setOwnPath(t, how) {
    t.pathSource = how; // "manual" or "recorded"
    t.sourceUrl = shareLink(t);
  }

  function canReplace(existing, src) {
    const cur = pathSource(existing);
    if (!existing.route || existing.route.length < 2 || !cur) return true;
    if (PROTECTED.includes(cur)) return false;
    return rank(src) < rank(cur);
  }

  // ---- same hike: similar names, trailheads within ~300 m, lengths within 15%
  const STOP = new Set(["trail", "trails", "loop", "mt", "mount", "the", "to", "via", "and", "peak", "path", "hike", "summit", "out", "back", "of", "at", "from", "a"]);
  const norm = (s) => (s || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const words = (s) => new Set(norm(s).split(" ").filter((w) => w && !STOP.has(w)));
  function similarNames(a, b) {
    const wa = words(a), wb = words(b);
    if (!wa.size || !wb.size) return !!norm(a) && norm(a) === norm(b);
    let common = 0;
    for (const w of wa) if (wb.has(w)) common++;
    return common >= Math.max(1, Math.ceil(0.6 * Math.min(wa.size, wb.size)));
  }
  function trailhead(t) {
    if (t.location && t.location.lat != null) return [t.location.lat, t.location.lon];
    if (t.route && t.route.length) return [t.route[0][0], t.route[0][1]];
    return null;
  }
  function nearPath(p, route, limit) {
    if (!route || !route.length) return false;
    const step = Math.max(1, Math.floor(route.length / 80));
    for (let i = 0; i < route.length; i += step) if (Geo.dist(p, route[i]) <= limit) return true;
    return Geo.dist(p, route[route.length - 1]) <= limit;
  }
  function sameHike(a, b, headM = 300, lengthTol = 0.15) {
    if (!similarNames(a.name, b.name)) return false;
    const ha = trailhead(a), hb = trailhead(b);
    if (!ha || !hb) return false;
    if (!(Geo.dist(ha, hb) <= headM || nearPath(ha, b.route, headM) || nearPath(hb, a.route, headM))) return false;
    if (a.distanceM && b.distanceM && Math.abs(a.distanceM - b.distanceM) > lengthTol * Math.max(a.distanceM, b.distanceM)) return false;
    return true;
  }

  // ---- links pasted or shared from Gaia GPS and FriendHike (AllTrails is Geo.parseAllTrails)
  const titleCase = (s) => Geo.titleCase(decodeURIComponent(s).replace(/[_+]/g, " "));
  const COUNTRIES = { usa: "USA", us: "USA", canada: "Canada", uk: "UK", mexico: "Mexico", australia: "Australia" };
  function parseLink(text) {
    const urls = ((text || "").match(/https?:\/\/[^\s"'<>]+/gi) || []).map((u) => u.replace(/[).,]+$/, ""));
    for (const url of urls) {
      let u;
      try { u = new URL(url); } catch { continue; }
      const parts = u.pathname.split("/").filter(Boolean);
      if (/(^|\.)gaiagps\.com$/i.test(u.hostname)) {
        // https://www.gaiagps.com/hike/464748/doughty-falls-viewpoint-loop/
        const i = parts.indexOf("hike");
        const slug = i >= 0 && /^\d+$/.test(parts[i + 1] || "") ? parts[i + 2] : null;
        return { kind: "gaia", url, name: slug ? titleCase(slug) : null, region: null, slug: slug ? "gaia:" + parts[i + 1] : null, isShort: false };
      }
      if (/(^|\.)wikiloc\.com$/i.test(u.hostname)) {
        // https://www.wikiloc.com/hiking-trails/cowles-mountain-loop-12345678
        const m = (parts[parts.length - 1] || "").match(/^(.+?)-(\d+)$/);
        return { kind: "wikiloc", url, name: m && parts.length >= 2 ? titleCase(m[1]) : null, region: null, slug: m ? "wl:" + m[2] : null, isShort: false };
      }
      if (/(^|\.)friendhike\.com$/i.test(u.hostname)) {
        // https://friendhike.com/trails/usa/volcan-mountain/  (also locale-prefixed: /de/trails/...)
        const i = parts.indexOf("trails");
        const country = i >= 0 ? parts[i + 1] : null;
        const slug = i >= 0 ? parts[i + 2] : null;
        const clean = slug ? `${u.origin}/${parts.slice(0, i + 3).join("/")}/` : url;
        return { kind: "friendhike", url: clean, name: slug ? titleCase(slug) : null, region: country ? COUNTRIES[country.toLowerCase()] || titleCase(country) : null, slug: slug ? "fh:" + slug : null, isShort: false };
      }
    }
    return null;
  }

  // ---- combine a trail with one that leads to it ("Equine Incline Loop via Del Dios")
  // Same idea as the server's automatic stitching (server/stitch.py): start at the approach
  // trail's trailhead, follow it to where the two trails are closest, then the target trail
  // (all the way around and back out for a loop; to its far end and back for a one-way trail).
  const JOIN_M = 300;
  function closestPair(a, b) {
    let best = null;
    const sa = Math.max(1, Math.floor(a.length / 300)), sb = Math.max(1, Math.floor(b.length / 300));
    for (let i = 0; i < a.length; i += sa) for (let j = 0; j < b.length; j += sb) {
      const d = Geo.dist(a[i], b[j]);
      if (!best || d < best.d) best = { i, j, d };
    }
    if (!best) return null;
    // refine around the coarse match
    for (let i = Math.max(0, best.i - sa); i <= Math.min(a.length - 1, best.i + sa); i++)
      for (let j = Math.max(0, best.j - sb); j <= Math.min(b.length - 1, best.j + sb); j++) {
        const d = Geo.dist(a[i], b[j]);
        if (d < best.d) best = { i, j, d };
      }
    return best;
  }
  const isLoopRoute = (t) => t.hikeType === "loop" || (t.route.length > 2 && Geo.dist(t.route[0], t.route[t.route.length - 1]) < 150);
  // How far apart two trails' paths come (m), or null without paths.
  function gapBetween(a, b) {
    if (!a.route || a.route.length < 2 || !b.route || b.route.length < 2) return null;
    const p = closestPair(a.route, b.route);
    return p ? p.d : null;
  }
  function combine(target, approach) {
    if (!target.route || target.route.length < 2 || !approach.route || approach.route.length < 2) return null;
    const A = approach.route, T = target.route;
    const p = closestPair(A, T);
    if (!p || p.d > JOIN_M) return null;
    const inPart = A.slice(0, p.i + 1); // from the approach trail's trailhead to the junction
    let route, hikeType;
    if (isLoopRoute(target)) {
      const core = Geo.dist(T[0], T[T.length - 1]) < 1 ? T.slice(0, -1) : T.slice();
      const ring = core.slice(p.j).concat(core.slice(0, p.j), [core[p.j]]);
      route = inPart.concat(ring, inPart.slice().reverse());
      hikeType = "loop";
    } else {
      const fwd = p.j <= (T.length - 1) / 2;
      route = inPart.concat(fwd ? T.slice(p.j) : T.slice(0, p.j + 1).reverse());
      hikeType = "out-and-back";
    }
    route = route.map((q) => [q[0], q[1], q[2] ?? null]);
    const len = Geo.pathLength(route);
    return { route, hikeType, distanceM: Math.round(hikeType === "loop" ? len : 2 * len), approachM: Math.round(Geo.pathLength(inPart)) };
  }

  window.Sources = {
    ORDER, LABELS, rank, kindOfUrl, label, pathLabel, linksOf, pathSource, shareLink, otherLinks, setLink, removeLink,
    setOwnPath, canReplace, similarNames, sameHike, parseLink, combine, gapBetween, JOIN_M,
  };
})();
