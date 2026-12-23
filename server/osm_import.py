"""Import hiking trails from OpenStreetMap into TrailKeeper.

Runs on the home server (it needs internet). For each area it asks the Overpass API
for hiking route relations and named paths/tracks, stitches them into single trails,
decides loop vs out-and-back, keeps the ones whose hike length (loop length, or
2x the one-way length for out-and-back) is within the requested range, adds elevation
gain from Open-Meteo's free elevation API, and saves them as regular trails.

Trail data (c) OpenStreetMap contributors, ODbL. Elevation: Copernicus DEM via Open-Meteo.
"""
import json
import math
import os
import re
import threading
import time
import urllib.parse
import urllib.request

import gov_import
import sources
import stitch

OVERPASS_URL = os.environ.get("TK_OVERPASS_URL", "https://overpass-api.de/api/interpreter")
ELEVATION_URL = os.environ.get("TK_ELEVATION_URL", "https://api.open-meteo.com/v1/elevation")
UA = "TrailKeeper/1.0 (personal self-hosted hiking app)"
MI = 1609.344

# (south, west, north, east)
REGIONS = {
    "san_diego": {
        "label": "San Diego area, CA",
        "bbox": (32.53, -117.33, 33.25, -116.85),
    },
    "julian": {
        "label": "Julian area, CA",
        "bbox": (32.86, -116.86, 33.30, -116.34),
    },
    "san_jacinto": {
        "label": "San Jacinto area, CA",
        "bbox": (33.62, -116.85, 33.90, -116.55),
    },
}

STATUS = {"running": False}
_status_lock = threading.Lock()


def _set(**kw):
    with _status_lock:
        STATUS.update(kw)


def status():
    with _status_lock:
        return dict(STATUS)


# ---------------------------------------------------------------- geometry
def hav(a, b):
    r = 6371008.8
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    s = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 2 * r * math.asin(min(1, math.sqrt(s)))


def path_len(pts):
    return sum(hav(pts[i - 1], pts[i]) for i in range(1, len(pts)))


def simplify(pts, tol=4.0):
    """Douglas-Peucker in meters."""
    if len(pts) < 3:
        return pts[:]
    lat0 = math.radians(pts[0][0])
    xy = [(math.radians(p[1]) * math.cos(lat0) * 6371008.8, math.radians(p[0]) * 6371008.8) for p in pts]
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        ax, ay = xy[a]
        bx, by = xy[b]
        dx, dy = bx - ax, by - ay
        l2 = dx * dx + dy * dy or 1e-9
        best, idx = 0.0, -1
        for i in range(a + 1, b):
            px, py = xy[i]
            t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / l2))
            d = math.hypot(px - (ax + t * dx), py - (ay + t * dy))
            if d > best:
                best, idx = d, i
        if best > tol and idx > 0:
            keep[idx] = True
            stack += [(a, idx), (idx, b)]
    return [p for p, k in zip(pts, keep) if k]


def in_bbox(p, bbox):
    s, w, n, e = bbox
    return s <= p[0] <= n and w <= p[1] <= e


def chain(segments):
    """Join ordered line segments (lists of points) into one line, flipping as needed."""
    segs = [list(s) for s in segments if len(s) >= 2]
    if not segs:
        return []
    line = list(segs[0])
    for i, s in enumerate(segs[1:]):
        opts = [(hav(line[-1], s[0]), False, False), (hav(line[-1], s[-1]), False, True)]
        if i == 0:  # the first segment's direction isn't known yet
            opts += [(hav(line[0], s[0]), True, False), (hav(line[0], s[-1]), True, True)]
        _, flip_line, flip_seg = min(opts)
        if flip_line:
            line.reverse()
        seg = s[::-1] if flip_seg else s
        if hav(line[-1], seg[0]) < 1:
            seg = seg[1:]
        line += seg
    return line


# ---------------------------------------------------------------- names
STREETY = re.compile(
    r"\b(street|st|avenue|ave|road|rd|drive|dr|boulevard|blvd|way|lane|ln|court|ct|place|pl|parkway|pkwy|highway|hwy|circle|terrace|sidewalk|crosswalk)\.?$",
    re.I,
)
TRAILY = re.compile(r"\b(trail|trl|fire road|truck trail|loop|path|cutoff|connector|ridge|peak|canyon|falls)\b", re.I)


def wanted_way_name(name, highway):
    if not name:
        return False
    if TRAILY.search(name):
        return True
    if highway == "track":
        return False
    return not STREETY.search(name.strip())


def norm(name):
    n = (name or "").lower()
    n = n.replace("mount ", "mt ").replace("mt. ", "mt ").replace("ñ", "n")
    n = re.sub(r"[^a-z0-9 ]", "", n)
    return re.sub(r"\s+", " ", n).strip()


# ---------------------------------------------------------------- network
def _http_json(url, data=None, timeout=330):
    req = urllib.request.Request(url, data=data, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def fetch_overpass(bbox, extra=False):
    """Hiking routes, named paths and trailheads; with extra=True also every path, parking
    and path/road junctions (for stitching trails that have no way in)."""
    s, w, n, e = bbox
    b = f"{s},{w},{n},{e}"
    q = f"""[out:json][timeout:300][maxsize:536870912];
(
  relation["route"~"^(hiking|foot)$"]({b});
  way["highway"~"^(path|footway|bridleway|track)$"]["name"]({b});
  node["highway"="trailhead"]({b});
);
out body geom qt;""" + (stitch.overpass_extra(b) if extra else "")
    last = None
    for attempt in range(3):
        try:
            return _http_json(OVERPASS_URL, urllib.parse.urlencode({"data": q}).encode())["elements"]
        except Exception as ex:  # busy server: wait and retry
            last = ex
            time.sleep(15 * (attempt + 1))
    raise RuntimeError(f"OpenStreetMap (Overpass) request failed: {last}")


def fetch_elevations(points):
    """Elevation (m) for up to 100 [lat, lon] points, or None on failure."""
    if not points:
        return []
    lat = ",".join(f"{p[0]:.5f}" for p in points)
    lon = ",".join(f"{p[1]:.5f}" for p in points)
    for attempt in range(3):
        try:
            j = _http_json(f"{ELEVATION_URL}?latitude={lat}&longitude={lon}", timeout=30)
            el = j.get("elevation")
            if isinstance(el, list) and len(el) == len(points):
                return el
            return None
        except Exception:
            time.sleep(2 * (attempt + 1))
    return None


# ---------------------------------------------------------------- candidates
def relation_candidates(elements):
    out = []
    for el in elements:
        if el.get("type") != "relation":
            continue
        tags = el.get("tags", {})
        name = tags.get("name") or tags.get("ref")
        if not name:
            continue
        segs, way_ids = [], set()
        for m in el.get("members", []):
            if m.get("type") != "way" or not m.get("geometry"):
                continue
            if m.get("role") in ("alternate", "alternative", "excursion"):
                continue
            segs.append([(g["lat"], g["lon"]) for g in m["geometry"] if g])
            way_ids.add(m.get("ref"))
        line = chain(segs)
        if len(line) < 2:
            continue
        out.append({
            "key": f"r{el['id']}", "name": name, "line": line, "way_ids": way_ids,
            "loop_hint": tags.get("roundtrip") == "yes",
            "url": f"https://www.openstreetmap.org/relation/{el['id']}",
        })
    return out


def way_group_candidates(elements):
    """Group connected ways that share a name into trails."""
    by_name, seen = {}, set()
    for el in elements:
        if el.get("type") != "way" or not el.get("geometry") or el["id"] in seen:
            continue
        seen.add(el["id"])
        tags = el.get("tags", {})
        if tags.get("highway") == "steps":
            continue
        name = tags.get("name")
        if not wanted_way_name(name, tags.get("highway")):
            continue
        by_name.setdefault(name, []).append(el)
    out = []
    for name, ways in by_name.items():
        # union-find over shared nodes
        parent = list(range(len(ways)))

        def find(i):
            while parent[i] != i:
                parent[i] = parent[parent[i]]
                i = parent[i]
            return i

        owner = {}
        for i, w in enumerate(ways):
            for nid in w.get("nodes", []):
                if nid in owner:
                    parent[find(i)] = find(owner[nid])
                else:
                    owner[nid] = i
        comps = {}
        for i in range(len(ways)):
            comps.setdefault(find(i), []).append(ways[i])
        for comp in comps.values():
            line = component_line(comp)
            if len(line) < 2:
                continue
            first = min(w["id"] for w in comp)
            out.append({
                "key": f"w{first}", "name": name, "line": line,
                "way_ids": {w["id"] for w in comp}, "loop_hint": False,
                "url": f"https://www.openstreetmap.org/way/{first}",
            })
    return out


def component_line(ways):
    """Best single line through a set of connected ways: the whole loop if it's a
    simple cycle, otherwise the longest path (tree diameter heuristic)."""
    adj, pos = {}, {}
    for w in ways:
        nodes, geom = w.get("nodes", []), w.get("geometry", [])
        if len(nodes) != len(geom):
            continue
        for i, nid in enumerate(nodes):
            pos[nid] = (geom[i]["lat"], geom[i]["lon"])
        for a, b in zip(nodes, nodes[1:]):
            if a == b:
                continue
            d = hav(pos[a], pos[b])
            adj.setdefault(a, {})[b] = d
            adj.setdefault(b, {})[a] = d
    if not adj:
        return []
    edges = sum(len(v) for v in adj.values()) // 2
    if edges == len(adj) and all(len(v) == 2 for v in adj.values()):
        # simple cycle: walk it
        start = next(iter(adj))
        line, prev, cur = [start], None, start
        while True:
            nxt = [n for n in adj[cur] if n != prev][0]
            if nxt == start:
                break
            line.append(nxt)
            prev, cur = cur, nxt
        line.append(start)
        return [pos[n] for n in line]

    def farthest(src):
        dist, prev = {src: 0.0}, {src: None}
        todo = [(0.0, src)]
        import heapq
        while todo:
            d, u = heapq.heappop(todo)
            if d > dist[u]:
                continue
            for v, w in adj[u].items():
                nd = d + w
                if nd < dist.get(v, 1e18):
                    dist[v], prev[v] = nd, u
                    heapq.heappush(todo, (nd, v))
        far = max(dist, key=dist.get)
        return far, prev

    a, _ = farthest(next(iter(adj)))
    b, prev = farthest(a)
    path, n = [], b
    while n is not None:
        path.append(n)
        n = prev[n]
    return [pos[n] for n in path]


def classify(line, loop_hint=False):
    one_way = path_len(line)
    loop = loop_hint or hav(line[0], line[-1]) < 150
    return ("loop" if loop else "out-and-back"), one_way, (one_way if loop else 2 * one_way)


def orient(line, trailheads):
    """Start the line at the end nearest a mapped trailhead (if one is close)."""
    if not trailheads:
        return line, False
    d0 = min(hav(line[0], t) for t in trailheads)
    d1 = min(hav(line[-1], t) for t in trailheads)
    if min(d0, d1) > 600:
        return line, False
    return (line if d0 <= d1 else list(reversed(line))), True


def add_elevation(line):
    """Returns (route points with ele, ascent one way, descent one way) or (route, None, None)."""
    total = path_len(line)
    n = min(100, max(2, len(line)))
    # sample evenly by distance
    cum = [0.0]
    for i in range(1, len(line)):
        cum.append(cum[-1] + hav(line[i - 1], line[i]))
    targets = [total * k / (n - 1) for k in range(n)]
    samples, j = [], 0
    for t in targets:
        while j < len(cum) - 2 and cum[j + 1] < t:
            j += 1
        seg = cum[j + 1] - cum[j] or 1
        f = max(0.0, min(1.0, (t - cum[j]) / seg))
        a, b = line[j], line[min(j + 1, len(line) - 1)]
        samples.append((a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f))
    ele = fetch_elevations(samples)
    if not ele:
        return [[p[0], p[1], None] for p in line], None, None
    # interpolate elevation onto every route point by distance
    route = []
    for i, p in enumerate(line):
        t = cum[i] / total * (n - 1) if total else 0
        k = min(int(t), n - 2) if n > 1 else 0
        f = t - k
        e = ele[k] + (ele[min(k + 1, n - 1)] - ele[k]) * f
        route.append([p[0], p[1], round(e, 1)])
    up = down = 0.0
    ref = ele[0]
    for e in ele[1:]:
        if e - ref >= 3:
            up += e - ref
            ref = e
        elif ref - e >= 3:
            down += ref - e
            ref = e
    return route, up, down


# ---------------------------------------------------------------- curated hikes
def load_curated():
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "curated_hikes.json")
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return []


def match_curated(hike, candidates):
    names = {norm(n) for n in hike.get("osm", [])}
    near = hike.get("near")
    best = None
    for c in candidates:
        if norm(c["name"]) not in names:
            continue
        if near and min(hav(near, c["line"][0]), hav(near, c["line"][-1])) > 8000:
            continue
        score = path_len(c["line"]) if not near else -min(hav(near, c["line"][0]), hav(near, c["line"][-1]))
        if best is None or score > best[0]:
            best = (score, c)
    return best[1] if best else None


# ---------------------------------------------------------------- main import
def normalize_regions(regions):
    """Preset keys ("san_diego") and/or custom areas ({"bbox": [s, w, n, e], "label": "..."})."""
    out = []
    for r in regions or []:
        if isinstance(r, str) and r in REGIONS:
            out.append({"key": r, "label": REGIONS[r]["label"], "bbox": REGIONS[r]["bbox"]})
        elif isinstance(r, dict) and isinstance(r.get("bbox"), (list, tuple)) and len(r["bbox"]) == 4:
            s, w, n, e = [float(x) for x in r["bbox"]]
            if s > n:
                s, n = n, s
            if w > e:
                w, e = e, w
            label = str(r.get("label") or "").strip()[:60] or "Selected area"
            out.append({"key": "custom", "label": label, "bbox": (s, w, n, e)})
    return out


ALL_SOURCES = ("osm", "usfs", "nps")


def run_import(db_connect, next_srv_ts, regions, min_mi=3.0, max_mi=15.0, include_curated=True, srcs=ALL_SOURCES,
               do_stitch=True):
    """db_connect(): returns a sqlite3 connection. Saves new trails; never overwrites
    existing ones (including ones the user deleted)."""
    _set(running=True, stage="Starting", error=None, added=0, candidates=0, skipped_existing=0, merged=0, stitched=0,
         curated_matched=0, curated_missing=[], finished_at=None, added_ids=[], warnings=[],
         regions=[r["label"] for r in normalize_regions(regions)])
    try:
        db = db_connect()
        existing = {}
        for row in db.execute("SELECT id, data FROM trails").fetchall():
            existing[row[0]] = json.loads(row[1])
        known_urls = {u for t in existing.values() for u in sources.links_of(t).values()}
        curated = load_curated() if include_curated else []
        seen_keys = set()
        added = 0
        now = int(time.time() * 1000)

        def build(tid, name, region, line, kind, length, src, url, hike=None, fixed_start=False, note_lines=(), extra=None):
            if not fixed_start:
                line, _ = orient(line, trailheads)
            line = simplify(line, 4.0)
            route, up, down = add_elevation(line)
            time.sleep(0.15)  # be polite to the free elevation API
            if not fixed_start and not hike and up is not None and kind == "out-and-back" and route[0][2] is not None and route[-1][2] is not None:
                # no mapped trailhead: assume the trail starts at its low end
                if route[0][2] > route[-1][2] + 30:
                    route.reverse()
                    up, down = down, up
            gain = None if up is None else (up if kind == "loop" else up + down)
            head = route[0]
            note = "\n".join(list(note_lines) + [
                (gov_import.ATTRIBUTION[src] if src in gov_import.ATTRIBUTION else "Trail data © OpenStreetMap contributors (ODbL).")
                + " Elevation: Copernicus DEM via Open-Meteo."])
            rec = {
                "id": tid, "name": name, "region": region["label"],
                "location": {"lat": head[0], "lon": head[1]},
                "route": route, "distanceM": round(length),
                "gainM": None if gain is None else round(gain),
                "hikeType": kind, "source": "curated" if hike else src,
                "sourceUrl": url or "", "links": {src: url} if url else {}, "pathSource": src, "notes": note,
                "createdAt": now, "updatedAt": now, "importedAt": now,
            }
            rec.update(extra or {})
            return rec

        def store(rec, src, url, curated=False):
            nonlocal added
            # A trail you already have (from any source): add this source's link, and its
            # path only if it ranks higher than the current one (never over your own paths).
            # One you deleted stays deleted.
            # a stitched trail ("X via Y") only matches other stitched trails, never X itself
            match = sources.find_match([t for t in existing.values() if bool(t.get("stitched")) == bool(rec.get("stitched"))], rec)
            if match:
                res = "skipped"
                if not match.get("deleted") and sources.merge_into(match, rec, src, now):
                    save_existing(db, match, next_srv_ts)
                    _set(merged=status()["merged"] + 1)
                    res = "merged"
                else:
                    _set(skipped_existing=status()["skipped_existing"] + 1)
                if url:
                    known_urls.add(url)
                return res, match
            db.execute(
                "INSERT OR IGNORE INTO trails(id,data,updated_at,srv_ts) VALUES(?,?,?,?)",
                (rec["id"], json.dumps(rec), now, next_srv_ts()),
            )
            db.commit()
            existing[rec["id"]] = rec
            if url and not rec.get("stitched"):
                known_urls.add(url)
            added += 1
            _set(added=added, curated_matched=status()["curated_matched"] + (1 if curated else 0),
                 added_ids=status().get("added_ids", []) + [rec["id"]])
            return "added", rec

        for region in normalize_regions(regions):
            rkey = region["key"]
            cands, trailheads, net = [], [], None
            if "osm" in srcs:
                _set(stage=f"Downloading {region['label']} from OpenStreetMap (can take a few minutes)")
                elements = fetch_overpass(region["bbox"], extra=do_stitch)
                trailheads = [(e["lat"], e["lon"]) for e in elements
                              if e.get("type") == "node" and "lat" in e and (e.get("tags") or {}).get("highway") == "trailhead"]
                rels = relation_candidates(elements)
                groups = way_group_candidates(elements)
                rel_ways = set().union(*[r["way_ids"] for r in rels]) if rels else set()
                groups = [g for g in groups if len(g["way_ids"] & rel_ways) < 0.6 * len(g["way_ids"])]
                cands = [c for c in rels + groups if in_bbox(c["line"][0], region["bbox"]) or in_bbox(c["line"][-1], region["bbox"])]
            # Forest Service and Park Service trails come after OpenStreetMap (they rank below it),
            # so they mostly fill in trails OpenStreetMap doesn't have.
            gov = []
            for src in [x for x in ("usfs", "nps") if x in srcs]:
                _set(stage=f"Downloading {region['label']} from the {gov_import.LABELS[src]}")
                try:
                    found = gov_import.FETCHERS[src](region["bbox"], component_line)
                except Exception as ex:  # one source failing shouldn't stop the others
                    _set(warnings=status()["warnings"] + [f"{gov_import.LABELS[src]}: {ex}"])
                    continue
                gov += [c for c in found if in_bbox(c["line"][0], region["bbox"]) or in_bbox(c["line"][-1], region["bbox"])]
            if do_stitch and "osm" in srcs:
                _set(stage=f"{region['label']}: mapping the path network for trails with no way in")
                net = stitch.Network(elements)
            _set(candidates=status().get("candidates", 0) + len(cands) + len(gov))

            # curated hikes for this region first (they get the familiar name)
            jobs = []
            for hike in [h for h in curated if h.get("area") == rkey]:
                c = match_curated(hike, cands)
                if not c:
                    missing = status()["curated_missing"] + [hike["name"]]
                    _set(curated_missing=missing)
                    continue
                jobs.append((c, hike))
            used = {c["key"] for c, _ in jobs}
            for c in cands + gov:
                if c["key"] not in used:
                    jobs.append((c, None))

            for i, (c, hike) in enumerate(jobs):
                _set(stage=f"{region['label']}: checking trail {i + 1} of {len(jobs)}")
                if c["key"] in seen_keys:
                    continue
                seen_keys.add(c["key"])
                src = c.get("src", "osm")
                tid = ("cur-" + re.sub(r"[^a-z0-9]+", "-", hike["name"].lower()).strip("-")) if hike else (
                    f"osm-{c['key']}" if src == "osm" else c["key"])
                name = hike["name"] if hike else c["name"]
                kind, one_way, hike_len = classify(c["line"], c["loop_hint"] or (hike or {}).get("type") == "loop")
                if hike and hike.get("type") in ("loop", "out-and-back"):
                    kind = hike["type"]
                    hike_len = one_way if kind == "loop" else 2 * one_way

                # A trail you can't reach without hiking another one first: save a combined
                # trail with the way in ("X via Y"), whatever its length, and note it on this one.
                stranded = None
                if net is not None and not net.reachable(c["line"]):
                    way = net.way_in(c["line"], own_names=[name, c["name"]])
                    if way:
                        via = stitch.via_text(way["names"]) or "an unnamed path"
                        line2, kind2 = stitch.combine(c["line"], way, kind == "loop")
                        sid = "via-" + tid
                        sname = f"{name} via {via}"
                        stranded = {"via": sid, "viaName": sname,
                                    "note": f"No trailhead, parking or road within {stitch.ACCESS_M} m. Reach it on {sname}."}
                        if sid not in existing:
                            len2 = path_len(line2) * (1 if kind2 == "loop" else 2)
                            rec2 = build(sid, sname, region, line2, kind2, len2, src, c["url"], fixed_start=True,
                                         note_lines=[f"{name} plus the way in along {via} "
                                                     f"({way['length'] / MI:.1f} mi each way)."],
                                         extra={"stitchedFrom": tid, "stitched": True})
                            res, _ = store(rec2, src, c["url"])
                            if res == "added":
                                _set(stitched=status()["stitched"] + 1)
                    else:
                        stranded = {"via": None, "viaName": None,
                                    "note": f"No trailhead, parking or road within {stitch.ACCESS_M} m, and no mapped way in."}

                if tid in existing or (c["url"] and c["url"] in known_urls):
                    t = existing.get(tid)
                    if stranded and t and not t.get("deleted") and not t.get("stranded") and t.get("source") in ("osm", "curated", src):
                        t["stranded"] = stranded
                        t["updatedAt"] = now
                        save_existing(db, t, next_srv_ts)
                    _set(skipped_existing=status()["skipped_existing"] + 1)
                    continue
                published = (hike or {}).get("miles")
                check_len = published * MI if published else hike_len
                if not (min_mi * MI <= check_len <= max_mi * MI):
                    continue
                rec = build(tid, name, region, c["line"], kind, round(published * MI) if published else hike_len, src, c["url"],
                            hike=hike, note_lines=[
                                f"{'Loop' if kind == 'loop' else 'Out-and-back'} · "
                                + (f"published round trip {published} mi · " if published else "")
                                + f"mapped {'loop' if kind == 'loop' else 'one-way'} {one_way / MI:.1f} mi"
                                + (f" · {hike['note']}" if hike and hike.get("note") else "")],
                            extra={"stranded": stranded} if stranded else None)
                store(rec, src, c["url"], curated=bool(hike))
        db.close()
        merged = status().get("merged", 0)
        st = status().get("stitched", 0)
        _set(running=False, stage=f"Done: added {added} trails" + (f" ({st} with a way in to a trail that has none)" if st else "")
             + (f", updated {merged}" if merged else ""), finished_at=int(time.time() * 1000))
    except Exception as ex:
        _set(running=False, stage="Failed", error=str(ex), finished_at=int(time.time() * 1000))


def save_existing(db, rec, next_srv_ts):
    db.execute(
        "UPDATE trails SET data=?, updated_at=?, srv_ts=? WHERE id=?",
        (json.dumps(rec), rec["updatedAt"], next_srv_ts(), rec["id"]),
    )
    db.commit()


def start(db_connect, next_srv_ts, regions, min_mi, max_mi, include_curated=True, srcs=ALL_SOURCES):
    if status().get("running"):
        return False
    t = threading.Thread(
        target=run_import, args=(db_connect, next_srv_ts, regions, min_mi, max_mi, include_curated, srcs), daemon=True
    )
    _set(running=True, stage="Starting")
    t.start()
    return True
