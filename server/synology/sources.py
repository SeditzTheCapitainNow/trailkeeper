"""Where a trail's path and links come from, and how trails from different sources merge.

A trail can be known to several sources (OpenStreetMap, US Forest Service, National Park Service,
FriendHike, Gaia GPS, AllTrails, Wikiloc). Forest Service and Park Service trails have no page to link to.
Each trail keeps:
  links       {"osm": url, "friendhike": url, "gaia": url, "alltrails": url}  (any subset)
  pathSource  where its current path came from: "recorded", "manual", or a source key
  enteredFrom the source whose link you used when you added the trail by hand
  sourceUrl   the link to share: the page of the source the path came from, or the
              best-ranked link when the path is your own

When an import finds a trail you already have, it adds its link, and replaces the path only
when it ranks higher AND the current path isn't one you recorded or entered yourself.
Recorded and manual paths are never replaced; a manual trail with no path gets one filled in.
"""
import math
import os
import re
import unicodedata

# Highest priority first. "recorded" and "manual" always stay on top (see can_replace).
DEFAULT_ORDER = ["recorded", "manual", "friendhike", "osm", "usfs", "nps", "gaia", "alltrails", "wikiloc"]
PROTECTED = ("recorded", "manual")

LABELS = {"osm": "OpenStreetMap", "usfs": "US Forest Service", "nps": "National Park Service", "friendhike": "FriendHike", "gaia": "Gaia GPS", "alltrails": "AllTrails", "wikiloc": "Wikiloc"}
HOSTS = {"osm": "openstreetmap.org", "friendhike": "friendhike.com", "gaia": "gaiagps.com", "alltrails": "alltrails.", "wikiloc": "wikiloc.com"}


def order():
    """Ranking, optionally overridden with TK_SOURCE_ORDER=friendhike,osm,gaia,alltrails."""
    env = [s.strip().lower() for s in os.environ.get("TK_SOURCE_ORDER", "").split(",") if s.strip()]
    rest = [s for s in env if s in LABELS]
    if not rest:
        return DEFAULT_ORDER[:]
    return list(PROTECTED) + rest + [s for s in DEFAULT_ORDER if s not in PROTECTED and s not in rest]


def rank(src):
    o = order()
    return o.index(src) if src in o else len(o)


def kind_of_url(url):
    u = (url or "").lower()
    for k, h in HOSTS.items():
        if h in u:
            return k
    return None


def links_of(t):
    """The trail's links, including the legacy single sourceUrl."""
    links = dict(t.get("links") or {})
    k = kind_of_url(t.get("sourceUrl"))
    if k and k not in links:
        links[k] = t["sourceUrl"]
    return links


def path_source(t):
    """Where the trail's current path came from (works for trails saved before pathSource existed)."""
    if t.get("pathSource"):
        return t["pathSource"]
    if not t.get("route"):
        return None
    if t.get("source") in ("osm", "curated"):
        return "osm"
    if t.get("fromHike"):
        return "recorded"
    return "manual"


def share_link(t):
    """The link to share: the path's own source if it has a page, else the best-ranked link."""
    links = links_of(t)
    ps = path_source(t)
    if ps in links:
        return links[ps]
    # your own path: the page you added the trail from (e.g. the Gaia GPS link you pasted)
    if ps in PROTECTED and t.get("enteredFrom") in links:
        return links[t["enteredFrom"]]
    # otherwise keep the current link if it's still one of the trail's links, else the best-ranked
    if t.get("sourceUrl") in links.values():
        return t["sourceUrl"]
    for k in sorted(links, key=rank):
        return links[k]
    return ""


def can_replace(existing, new_src):
    """May a path from new_src replace the existing trail's path?"""
    cur = path_source(existing)
    if not existing.get("route") or cur is None:
        return True  # nothing to replace: filling in a missing path is always fine
    if cur in PROTECTED:
        return False
    return rank(new_src) < rank(cur)


# ---------------------------------------------------------------- same-hike matching
_STOP = {"trail", "trails", "loop", "mt", "mount", "the", "to", "via", "and", "peak", "path", "hike",
         "summit", "out", "back", "of", "at", "from", "a"}


def norm(name):
    s = unicodedata.normalize("NFKD", name or "").encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]+", " ", s).strip()


def name_words(name):
    return set(norm(name).split()) - _STOP


def similar_names(a, b):
    wa, wb = name_words(a), name_words(b)
    if not wa or not wb:
        return norm(a) == norm(b) and bool(norm(a))
    common = len(wa & wb)
    # most of the shorter name's key words appear in the other ("Cowles Mountain" ~ "Cowles Mountain Trail")
    return common >= max(1, math.ceil(0.6 * min(len(wa), len(wb))))


def hav(a, b):
    r = 6371008.8
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    s = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 2 * r * math.asin(min(1, math.sqrt(s)))


def trailhead(t):
    loc = t.get("location")
    if loc and loc.get("lat") is not None:
        return (loc["lat"], loc["lon"])
    if t.get("route"):
        return (t["route"][0][0], t["route"][0][1])
    return None


def _near_path(p, route, limit):
    if not route:
        return False
    step = max(1, len(route) // 80)
    pts = route[::step] + [route[-1]]
    return min(hav(p, (q[0], q[1])) for q in pts) <= limit


def same_hike(a, b, head_m=300, length_tol=0.15):
    """Similar names, trailheads within ~300 m (or one trailhead on the other's path, for loops
    that start anywhere), and lengths within 15% when both are known."""
    if not similar_names(a.get("name"), b.get("name")):
        return False
    ha, hb = trailhead(a), trailhead(b)
    if not ha or not hb:
        return False
    close = hav(ha, hb) <= head_m or _near_path(ha, b.get("route"), head_m) or _near_path(hb, a.get("route"), head_m)
    if not close:
        return False
    da, db = a.get("distanceM"), b.get("distanceM")
    if da and db and abs(da - db) > length_tol * max(da, db):
        return False
    return True


def find_match(trails, cand):
    for t in trails:
        if same_hike(t, cand):
            return t
    return None


PATH_FIELDS = ("route", "location", "distanceM", "gainM", "hikeType")


def merge_into(existing, cand, src, now):
    """Fold an imported candidate into an existing trail. Returns True if anything changed."""
    changed = False
    links = links_of(existing)
    url = cand.get("sourceUrl")
    if url and src not in links:
        links[src] = url
        changed = True
    if cand.get("route") and can_replace(existing, src):
        for f in PATH_FIELDS:
            if cand.get(f) is not None:
                existing[f] = cand[f]
        existing["pathSource"] = src
        changed = True
    if changed:
        existing["links"] = links
        existing["sourceUrl"] = share_link(existing)
        existing["updatedAt"] = now
    return changed
