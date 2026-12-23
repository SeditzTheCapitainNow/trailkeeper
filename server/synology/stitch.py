"""Stitch stranded trails to a way in.

Some trails can't be reached without hiking another trail first: the Equine Incline Loop
starts partway up the Del Dios Highland Trail. A trail counts as reachable when some point
of it is within ACCESS_M (200 m) of a trailhead, a parking lot or a road. For a trail that
isn't, the shortest way in along other OpenStreetMap paths is found, and the import saves a
combined trail, "Equine Incline Loop via Del Dios Highland Trail":

  loop trail        the way in, around the loop, and back out (start = end)
  one-way trail     the way in, then the trail; hiked out and back

The stranded trail itself is kept, with a note pointing at the combined one.
"""
import heapq
import math

ACCESS_M = 200          # a trail point this close to a trailhead, parking lot or road is reachable
SNAP_M = 30             # a candidate point this close to a path node joins the path network there
MAX_APPROACH_M = 8000   # don't stitch through more than ~5 mi of other trails
MIN_NAME_M = 150        # a path must cover this much of the way in to be named in "via ..."

PATH_HW = ("path", "footway", "bridleway", "track", "steps")
ROAD_HW = ("motorway_link", "trunk", "trunk_link", "primary", "primary_link", "secondary", "secondary_link",
           "tertiary", "tertiary_link", "unclassified", "residential", "living_street", "service", "road")


def hav(a, b):
    r = 6371008.8
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    s = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 2 * r * math.asin(min(1, math.sqrt(s)))


class Grid:
    """Points bucketed in ~220 m cells for 'anything within X m?' lookups."""
    CELL = 0.002

    def __init__(self, items=()):
        self.cells = {}
        for p, v in items:
            self.add(p, v)

    def key(self, p):
        return (int(math.floor(p[0] / self.CELL)), int(math.floor(p[1] / self.CELL)))

    def add(self, p, v):
        self.cells.setdefault(self.key(p), []).append((p, v))

    def near(self, p, limit):
        r = int(math.ceil(limit / 200.0))
        kx, ky = self.key(p)
        best = []
        for dx in range(-r, r + 1):
            for dy in range(-r, r + 1):
                for q, v in self.cells.get((kx + dx, ky + dy), ()):
                    d = hav(p, q)
                    if d <= limit:
                        best.append((d, v, q))
        best.sort(key=lambda x: x[0])
        return best


def overpass_extra(b):
    """Extra Overpass statements: every path (named or not), parking, and the points where
    paths meet roads. Appended to the import's query."""
    hw = "|".join(PATH_HW)
    roads = "|".join(ROAD_HW)
    return f"""
way["highway"~"^({hw})$"]({b});
out body geom qt;
node["amenity"="parking"]({b});
out qt;
way["amenity"="parking"]({b});
out center qt;
way["highway"~"^({hw})$"]({b})->.p;
node(w.p)->.pn;
way(bn.pn)["highway"~"^({roads})$"]->.r;
node.pn(w.r);
out skel qt;"""


class Network:
    def __init__(self, elements):
        self.pos, self.adj = {}, {}
        access = []
        seen_ways = set()
        for el in elements:
            t = el.get("type")
            tags = el.get("tags") or {}
            if t == "node" and "lat" in el:
                # trailheads, parking nodes, and path nodes that sit on a road
                access.append((el["lat"], el["lon"]))
            elif t == "way" and "center" in el and tags.get("amenity") == "parking":
                access.append((el["center"]["lat"], el["center"]["lon"]))
            elif t == "way" and tags.get("highway") in PATH_HW and el.get("geometry") and el["id"] not in seen_ways:
                seen_ways.add(el["id"])
                nodes, geom = el.get("nodes", []), el["geometry"]
                if len(nodes) != len(geom):
                    continue
                name = tags.get("name") or ""
                for i, nid in enumerate(nodes):
                    if geom[i]:
                        self.pos[nid] = (geom[i]["lat"], geom[i]["lon"])
                for a, b in zip(nodes, nodes[1:]):
                    if a == b or a not in self.pos or b not in self.pos:
                        continue
                    d = hav(self.pos[a], self.pos[b])
                    self.adj.setdefault(a, {})[b] = (d, name)
                    self.adj.setdefault(b, {})[a] = (d, name)
        self.access = Grid((p, None) for p in access)
        self.nodes = Grid((p, n) for n, p in self.pos.items() if n in self.adj)
        self.by_pos = {(round(p[0], 6), round(p[1], 6)): n for n, p in self.pos.items()}
        self._dist = self._prev = None

    def reachable(self, line):
        """Is some point of the trail within ACCESS_M of a trailhead, parking lot or road?"""
        step = max(1, len(line) // 200)
        pts = list(line[::step]) + [line[-1]]
        return any(self.access.near((p[0], p[1]), ACCESS_M) for p in pts)

    def _search(self):
        """Distance from every path node back to the nearest reachable node (multi-source Dijkstra)."""
        if self._dist is not None:
            return
        dist, prev, todo = {}, {}, []
        for n, p in self.pos.items():
            near = self.access.near(p, ACCESS_M) if n in self.adj else None
            if near:
                # start from the path node nearest the trailhead / parking / road, not just any
                # node within reach of it
                d0 = 2 * near[0][0]
                dist[n], prev[n] = d0, None
                todo.append((d0, n))
        heapq.heapify(todo)
        while todo:
            d, u = heapq.heappop(todo)
            if d > dist[u] or d > MAX_APPROACH_M + 2 * ACCESS_M:
                continue
            for v, (w, _) in self.adj[u].items():
                nd = d + w
                if nd < dist.get(v, 1e18):
                    dist[v], prev[v] = nd, u
                    heapq.heappush(todo, (nd, v))
        self._dist, self._prev = dist, prev

    def _node_at(self, p):
        n = self.by_pos.get((round(p[0], 6), round(p[1], 6)))
        if n is not None and n in self.adj:
            return n, 0.0
        near = self.nodes.near((p[0], p[1]), SNAP_M)
        return (near[0][1], near[0][0]) if near else (None, None)

    def way_in(self, line, own_names=()):
        """Shortest way in for a stranded trail: {"index": i (where it joins the trail),
        "points": [access ... junction], "length": m, "names": ["Del Dios Highland Trail"]}."""
        self._search()
        best = None
        step = max(1, len(line) // 400)
        idxs = list(range(0, len(line), step)) + [len(line) - 1]
        for i in idxs:
            n, snap = self._node_at(line[i])
            if n is None or n not in self._dist:
                continue
            d = self._dist[n] + snap
            if best is None or d < best[0]:
                best = (d, i, n)
        if best is None or best[0] > MAX_APPROACH_M + 2 * ACCESS_M:
            return None
        d, i, n = best
        path = [n]
        while self._prev[path[-1]] is not None:
            path.append(self._prev[path[-1]])
        path.reverse()  # access ... junction
        names, lens = [], {}
        own = {s.lower() for s in own_names}
        for a, b in zip(path, path[1:]):
            w, name = self.adj[a][b]
            if name:
                lens[name] = lens.get(name, 0) + w
                if not names or names[-1] != name:
                    names.append(name)
        names = [x for i2, x in enumerate(names) if lens[x] >= MIN_NAME_M and x.lower() not in own and x not in names[:i2]]
        pts = [self.pos[x] for x in path]
        length = sum(hav(a, b) for a, b in zip(pts, pts[1:]))
        return {"index": i, "points": pts, "length": length, "names": names}


def via_text(names):
    if not names:
        return ""
    if len(names) == 1:
        return names[0]
    return ", ".join(names[:-1]) + " & " + names[-1]


def combine(line, way, loop):
    """The stitched path: the way in plus the trail (and, for a loop, back out)."""
    i = way["index"]
    approach = [tuple(p) for p in way["points"]]
    if loop:
        core = list(line[:-1]) if hav(line[0], line[-1]) < 1 else list(line)
        ring = core[i:] + core[:i] + [core[i]] if i < len(core) else core + [core[0]]
        return approach + ring[1:] + approach[::-1][1:], "loop"
    # one-way trail: walk to the end it joins nearest, then along the whole trail
    seg = list(line) if i <= len(line) // 2 else list(reversed(line))
    j = i if i <= len(line) // 2 else len(line) - 1 - i
    return approach + seg[j + 1:], "out-and-back"
