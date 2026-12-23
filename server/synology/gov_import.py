"""Trail candidates from US government open data, for the trail import.

  usfs  US Forest Service, National Forest System Trails (public domain, CC0)
        https://catalog.data.gov/dataset/national-forest-system-trails-feature-layer
  nps   National Park Service, NPS Public Trails
        https://mapservices.nps.gov/arcgis/rest/services/NationalDatasets/NPS_Public_Trails/FeatureServer/0

Both are ArcGIS feature services that return GeoJSON for a map area. Trails come in
segments, so segments of the same trail are joined the same way OpenStreetMap ways are
(see osm_import.component_line). Only trails open to hikers are kept.
"""
import json
import os
import re
import time
import urllib.parse
import urllib.request

USFS_URL = os.environ.get(
    "TK_USFS_URL", "https://apps.fs.usda.gov/arcx/rest/services/EDW/EDW_TrailNFSPublish_01/MapServer/0/query"
)
NPS_URL = os.environ.get(
    "TK_NPS_URL", "https://mapservices.nps.gov/arcgis/rest/services/NationalDatasets/NPS_Public_Trails/FeatureServer/0/query"
)
UA = "TrailKeeper/0.1 (personal self-hosted hiking app)"
PAGE = 1000
MAX_PAGES = 20

ATTRIBUTION = {
    "usfs": "Trail data: USDA Forest Service, National Forest System Trails (public domain).",
    "nps": "Trail data: National Park Service, NPS Public Trails.",
}


def _query(url, bbox, fields, where="1=1"):
    s, w, n, e = bbox
    feats = []
    for page in range(MAX_PAGES):
        params = {
            "where": where, "geometry": f"{w},{s},{e},{n}", "geometryType": "esriGeometryEnvelope",
            "inSR": "4326", "spatialRel": "esriSpatialRelIntersects", "outFields": ",".join(fields),
            "returnGeometry": "true", "outSR": "4326", "geometryPrecision": "6", "f": "geojson",
            "resultOffset": str(page * PAGE), "resultRecordCount": str(PAGE), "orderByFields": "OBJECTID",
        }
        req = urllib.request.Request(url + "?" + urllib.parse.urlencode(params), headers={"User-Agent": UA})
        for attempt in range(3):
            try:
                with urllib.request.urlopen(req, timeout=120) as r:
                    data = json.load(r)
                break
            except Exception:
                if attempt == 2:
                    raise
                time.sleep(5 * (attempt + 1))
        if "error" in data:
            raise RuntimeError(f"{url.split('/')[2]}: {data['error'].get('message', data['error'])}")
        got = data.get("features") or []
        feats += got
        if len(got) < PAGE and not (data.get("properties") or {}).get("exceededTransferLimit"):
            break
        time.sleep(1)  # be polite
    return feats


def _parts(geom):
    if not geom:
        return []
    if geom.get("type") == "LineString":
        return [geom["coordinates"]]
    if geom.get("type") == "MultiLineString":
        return geom["coordinates"]
    return []


def _snap(lon, lat):
    return (round(lat, 5), round(lon, 5))  # ~1 m: segment ends that touch share a node


def _ways(features):
    """GeoJSON segments as OpenStreetMap-like ways (shared snapped points act as nodes)."""
    ways = []
    for i, f in enumerate(features):
        for j, part in enumerate(_parts(f.get("geometry"))):
            pts = [(c[1], c[0]) for c in part if len(c) >= 2]
            if len(pts) < 2:
                continue
            ways.append({
                "id": f"{i}.{j}",
                "nodes": [_snap(c[0], c[1]) for c in part if len(c) >= 2],
                "geometry": [{"lat": p[0], "lon": p[1]} for p in pts],
            })
    return ways


def _title(name):
    name = re.sub(r"\s+", " ", name or "").strip()
    if name.isupper() or name.islower():
        small = {"and", "or", "of", "the", "via", "to", "at", "in", "on"}
        name = re.sub(r"[a-z0-9']+", lambda m: m.group(0) if (m.start() and m.group(0) in small) else m.group(0).capitalize(), name.lower())
        name = re.sub(r"\b(Nrt|Ohv|Nf|Pct)\b", lambda m: m.group(1).upper(), name)
    if not re.search(r"\b(trail|loop|path|nature|route)\b", name, re.I):
        name += " Trail"
    return name


def _components(ways, group_key, name, src, component_line):
    """Split one named trail's segments into connected pieces, one candidate each."""
    parent = list(range(len(ways)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    owner = {}
    for i, w in enumerate(ways):
        for nid in w["nodes"]:
            if nid in owner:
                parent[find(i)] = find(owner[nid])
            else:
                owner[nid] = i
    comps = {}
    for i in range(len(ways)):
        comps.setdefault(find(i), []).append(ways[i])
    out = []
    for k, comp in enumerate(sorted(comps.values(), key=len, reverse=True)):
        line = component_line(comp)
        if len(line) < 2:
            continue
        out.append({
            "key": f"{src}-{group_key}" + (f"-{k + 1}" if k else ""), "name": name, "line": line,
            "way_ids": set(), "loop_hint": False, "url": None, "src": src,
        })
    return out


def usfs_candidates(bbox, component_line):
    fields = ["OBJECTID", "trail_name", "trail_no", "trail_cn", "trail_type", "hiker_pedestrian_managed",
              "hiker_pedestrian_accpt", "hiker_pedestrian_accpt_disc", "hiker_pedestrian_restricted"]
    feats = _query(USFS_URL, bbox, fields, where="trail_type='TERRA'")
    groups = {}
    for f in feats:
        p = f.get("properties") or {}
        hikers = p.get("hiker_pedestrian_managed") or p.get("hiker_pedestrian_accpt") or p.get("hiker_pedestrian_accpt_disc")
        if not hikers or p.get("hiker_pedestrian_restricted") or not p.get("trail_name"):
            continue
        key = p.get("trail_cn") or p.get("trail_no") or p["trail_name"]
        groups.setdefault(key, {"name": p["trail_name"], "feats": []})["feats"].append(f)
    out = []
    for key, g in groups.items():
        out += _components(_ways(g["feats"]), re.sub(r"[^A-Za-z0-9]+", "", str(key)), _title(g["name"]), "usfs", component_line)
    return out


def nps_candidates(bbox, component_line):
    fields = ["OBJECTID", "TRLNAME", "TRLALTNAME", "UNITCODE", "UNITNAME", "TRLUSE", "TRLSTATUS", "PUBLICDISPLAY"]
    feats = _query(NPS_URL, bbox, fields)
    groups = {}
    for f in feats:
        p = f.get("properties") or {}
        name = p.get("TRLNAME") or p.get("TRLALTNAME")
        if not name or "hiker" not in (p.get("TRLUSE") or "hiker").lower():
            continue
        if (p.get("TRLSTATUS") or "Existing") != "Existing" or "no public" in (p.get("PUBLICDISPLAY") or "").lower():
            continue
        key = f"{p.get('UNITCODE') or ''}-{name}"
        groups.setdefault(key, {"name": name, "feats": []})["feats"].append(f)
    out = []
    for key, g in groups.items():
        out += _components(_ways(g["feats"]), re.sub(r"[^A-Za-z0-9]+", "", key.lower()), _title(g["name"]), "nps", component_line)
    return out


FETCHERS = {"usfs": usfs_candidates, "nps": nps_candidates}
LABELS = {"usfs": "US Forest Service", "nps": "National Park Service"}
