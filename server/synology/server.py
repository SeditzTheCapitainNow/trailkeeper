"""TrailKeeper home sync server.

Stores trails, hikes and photos pushed from the TrailKeeper Android app.
Photos are saved on disk organized by trail and hike date:

    <DATA_DIR>/photos/<Trail Name>/<YYYY-MM-DD>/<HHMMSS>_<original name>

Run:  python server.py          (env: TK_DATA_DIR, TK_PORT, TK_NAME)
"""
import io
import json
import os
import tempfile
import zipfile
import re
import sqlite3
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime

from flask import Flask, Response, abort, g, jsonify, request, send_file

import osm_import

DATA_DIR = os.path.abspath(os.environ.get("TK_DATA_DIR", "./data"))
PORT = int(os.environ.get("TK_PORT", "8787"))
SERVER_NAME = os.environ.get("TK_NAME", "TrailKeeper Home")
DB_PATH = os.path.join(DATA_DIR, "trailkeeper.db")
# Photos can live outside the data folder, e.g. a Synology Photos shared folder.
PHOTO_DIR = os.path.abspath(os.environ.get("TK_PHOTO_DIR", os.path.join(DATA_DIR, "photos")))
THUMB_DIR = os.path.join(DATA_DIR, ".thumbs")
MAX_PHOTO_BYTES = 200 * 1024 * 1024

ALLOWED_LINK_HOSTS = ("alltrails.com", "alltrails.page.link", "alltrails.io", "alltrails.app.link")

os.umask(int(os.environ.get("TK_UMASK", "002"), 8))

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = MAX_PHOTO_BYTES
_lock = threading.Lock()

KINDS = ("trails", "hikes", "photos")


# ---------------------------------------------------------------- database
def get_db():
    if "db" not in g:
        g.db = sqlite3.connect(DB_PATH, timeout=30)
        g.db.row_factory = sqlite3.Row
    return g.db


@app.teardown_appcontext
def close_db(_exc):
    db = g.pop("db", None)
    if db is not None:
        db.close()


def init_db():
    os.makedirs(PHOTO_DIR, exist_ok=True)
    os.makedirs(THUMB_DIR, exist_ok=True)
    db = sqlite3.connect(DB_PATH)
    for kind in KINDS:
        db.execute(
            f"""CREATE TABLE IF NOT EXISTS {kind} (
                id TEXT PRIMARY KEY,
                data TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                srv_ts INTEGER NOT NULL
            )"""
        )
    db.execute("CREATE TABLE IF NOT EXISTS photo_files (id TEXT PRIMARY KEY, path TEXT NOT NULL)")
    db.commit()
    db.close()


_last_ts = 0


def next_srv_ts():
    """Strictly increasing server timestamp (ms) used for incremental pulls."""
    global _last_ts
    now = int(time.time() * 1000)
    _last_ts = max(now, _last_ts + 1)
    return _last_ts


def get_record(db, kind, rid):
    row = db.execute(f"SELECT data FROM {kind} WHERE id=?", (rid,)).fetchone()
    return json.loads(row["data"]) if row else None


# ---------------------------------------------------------------- helpers
def cors(resp):
    resp.headers["Access-Control-Allow-Origin"] = "*"
    resp.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    resp.headers["Access-Control-Allow-Headers"] = "Content-Type"
    resp.headers["Access-Control-Max-Age"] = "86400"
    return resp


@app.after_request
def add_cors(resp):
    return cors(resp)


@app.before_request
def preflight():
    if request.method == "OPTIONS":
        return cors(Response(status=204))


def safe_name(text, fallback="Unsorted"):
    text = (text or "").strip()
    text = re.sub(r"[\\/:*?\"<>|\x00-\x1f]", "", text)
    text = re.sub(r"\s+", " ", text).strip(" .")
    return text[:80] or fallback


def photo_target_path(db, photo, original_name):
    """Where a photo file should live, based on its trail and hike date."""
    trail_name = "Unsorted"
    trail_id = photo.get("trailId")
    hike = get_record(db, "hikes", photo["hikeId"]) if photo.get("hikeId") else None
    if not trail_id and hike:
        trail_id = hike.get("trailId")
    if trail_id:
        trail = get_record(db, "trails", trail_id)
        if trail and not trail.get("deleted"):
            trail_name = safe_name(trail.get("name"), "Unnamed trail")
    ts = photo.get("takenAt") or (hike or {}).get("startedAt") or photo.get("createdAt") or 0
    day_ts = (hike or {}).get("startedAt") or ts
    day = datetime.fromtimestamp(day_ts / 1000).strftime("%Y-%m-%d") if day_ts else "undated"
    clock = datetime.fromtimestamp(ts / 1000).strftime("%H%M%S") if ts else "000000"
    base = safe_name(os.path.basename(original_name or ""), "")
    if not base:
        ext = {"image/png": ".png", "image/heic": ".heic", "image/webp": ".webp"}.get(photo.get("mime"), ".jpg")
        base = photo["id"][:8] + ext
    return os.path.join(PHOTO_DIR, trail_name, day, f"{clock}_{photo['id'][:6]}_{base}")


def relocate_photo(db, photo):
    """Move a photo's file if its trail/hike assignment changed."""
    row = db.execute("SELECT path FROM photo_files WHERE id=?", (photo["id"],)).fetchone()
    if not row or not os.path.exists(row["path"]):
        return
    current = row["path"]
    original = os.path.basename(current).split("_", 2)[-1]
    target = photo_target_path(db, photo, original)
    if os.path.abspath(target) == os.path.abspath(current):
        return
    os.makedirs(os.path.dirname(target), exist_ok=True)
    os.replace(current, target)
    db.execute("UPDATE photo_files SET path=? WHERE id=?", (target, photo["id"]))
    _prune_empty_dirs(os.path.dirname(current))


def _prune_empty_dirs(path):
    while os.path.abspath(path).startswith(PHOTO_DIR + os.sep):
        try:
            ea = os.path.join(path, "@eaDir")  # Synology Photos thumbnail cache
            if os.path.isdir(ea) and len(os.listdir(path)) == 1:
                import shutil
                shutil.rmtree(ea, ignore_errors=True)
            os.rmdir(path)
        except OSError:
            return
        path = os.path.dirname(path)


# ---------------------------------------------------------------- routes
WEB_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "web")


@app.get("/")
def index():
    """Web interface: map, trails, hike history and photos."""
    if os.path.exists(os.path.join(WEB_DIR, "index.html")):
        return send_file(os.path.join(WEB_DIR, "index.html"), max_age=0)
    db = get_db()
    counts = {k: db.execute(f"SELECT COUNT(*) FROM {k}").fetchone()[0] for k in KINDS}
    return Response(
        f"<h1>{SERVER_NAME}</h1><p>TrailKeeper sync server is running.</p>"
        f"<p>{counts['trails']} trails &middot; {counts['hikes']} hikes &middot; {counts['photos']} photos</p>",
        mimetype="text/html",
    )


@app.get("/web/<path:name>")
def web_file(name):
    path = os.path.abspath(os.path.join(WEB_DIR, name))
    if not path.startswith(WEB_DIR + os.sep) or not os.path.isfile(path):
        abort(404)
    return send_file(path, max_age=0)


@app.get("/api/info")
def info():
    db = get_db()
    counts = {k: db.execute(f"SELECT COUNT(*) FROM {k}").fetchone()[0] for k in KINDS}
    return jsonify(name=SERVER_NAME, counts=counts, photoDir=PHOTO_DIR)


@app.get("/api/ping")
def ping():
    return jsonify(app="trailkeeper", name=SERVER_NAME, version=1, time=int(time.time() * 1000))


@app.post("/api/sync/push")
def push():
    body = request.get_json(force=True, silent=True) or {}
    db = get_db()
    accepted = {k: 0 for k in KINDS}
    with _lock:
        # trails and hikes first so photo paths can use their names
        for kind in KINDS:
            for rec in body.get(kind) or []:
                rid = rec.get("id")
                if not rid or not isinstance(rid, str) or len(rid) > 64:
                    continue
                upd = int(rec.get("updatedAt") or 0)
                row = db.execute(f"SELECT updated_at FROM {kind} WHERE id=?", (rid,)).fetchone()
                if row and row["updated_at"] > upd:
                    continue  # server copy is newer
                db.execute(
                    f"INSERT INTO {kind}(id,data,updated_at,srv_ts) VALUES(?,?,?,?) "
                    "ON CONFLICT(id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at, srv_ts=excluded.srv_ts",
                    (rid, json.dumps(rec), upd, next_srv_ts()),
                )
                accepted[kind] += 1
        # move files whose trail assignment changed (trail rename / photo reassignment)
        changed_trails = {r.get("id") for r in body.get("trails") or []}
        changed_hikes = {r.get("id") for r in body.get("hikes") or []}
        changed_photos = {r.get("id") for r in body.get("photos") or []}
        for row in db.execute("SELECT data FROM photos").fetchall():
            photo = json.loads(row["data"])
            if (
                photo["id"] in changed_photos
                or photo.get("trailId") in changed_trails
                or photo.get("hikeId") in changed_hikes
            ):
                if photo.get("deleted"):
                    _delete_photo_file(db, photo["id"])
                else:
                    relocate_photo(db, photo)
        db.commit()
    have = {r["id"] for r in db.execute("SELECT id FROM photo_files").fetchall()}
    need = [p.get("id") for p in body.get("photos") or [] if p.get("id") not in have and not p.get("deleted")]
    return jsonify(ok=True, accepted=accepted, needUpload=need)


def _delete_photo_file(db, pid):
    row = db.execute("SELECT path FROM photo_files WHERE id=?", (pid,)).fetchone()
    if row:
        try:
            os.remove(row["path"])
            _prune_empty_dirs(os.path.dirname(row["path"]))
        except OSError:
            pass
        db.execute("DELETE FROM photo_files WHERE id=?", (pid,))
    for size in (400, 1280):
        thumb = os.path.join(THUMB_DIR, f"{pid}_{size}.jpg")
        if os.path.exists(thumb):
            os.remove(thumb)


@app.get("/api/sync/pull")
def pull():
    since = int(request.args.get("since") or 0)
    db = get_db()
    out = {"serverTime": next_srv_ts()}
    for kind in KINDS:
        rows = db.execute(f"SELECT data FROM {kind} WHERE srv_ts>? ORDER BY srv_ts", (since,)).fetchall()
        out[kind] = [json.loads(r["data"]) for r in rows]
    have = {r["id"] for r in db.execute("SELECT id FROM photo_files").fetchall()}
    for p in out["photos"]:
        p["onServer"] = p["id"] in have
    return jsonify(out)


@app.post("/api/photos/<pid>/file")
def upload_photo(pid):
    db = get_db()
    photo = get_record(db, "photos", pid)
    if not photo:
        return jsonify(ok=False, error="push photo metadata first"), 409
    f = request.files.get("file")
    if not f:
        return jsonify(ok=False, error="missing file"), 400
    with _lock:
        _delete_photo_file(db, pid)
        target = photo_target_path(db, photo, f.filename or photo.get("filename"))
        os.makedirs(os.path.dirname(target), exist_ok=True)
        tmp = target + ".part"
        f.save(tmp)
        os.replace(tmp, target)
        db.execute("INSERT OR REPLACE INTO photo_files(id,path) VALUES(?,?)", (pid, target))
        # bump srv_ts so other devices learn the file is on the server
        db.execute("UPDATE photos SET srv_ts=? WHERE id=?", (next_srv_ts(), pid))
        db.commit()
    return jsonify(ok=True, path=os.path.relpath(target, DATA_DIR))


def _photo_path(pid):
    row = get_db().execute("SELECT path FROM photo_files WHERE id=?", (pid,)).fetchone()
    if not row or not os.path.exists(row["path"]):
        abort(404)
    return row["path"]


@app.get("/api/photos/<pid>/file")
def get_photo(pid):
    return send_file(_photo_path(pid), max_age=86400)


def _hike_title(db, hike):
    """What to call a hike: its own name for multi-trail or renamed hikes, else its trail's name."""
    if (hike.get("parts") and len(hike["parts"]) > 1) or hike.get("nameCustom"):
        return hike.get("name") or "Hike"
    if hike.get("trailId"):
        row = db.execute("SELECT data FROM trails WHERE id=?", (hike["trailId"],)).fetchone()
        if row:
            return json.loads(row["data"]).get("name") or hike.get("name") or "Hike"
    return hike.get("name") or "Hike"


@app.get("/api/hikes/<hid>/photos.zip")
def hike_photos_zip(hid):
    """All (or the chosen ?ids=a,b,c) photos of a hike as one ZIP, oldest first, with a caption file."""
    db = get_db()
    row = db.execute("SELECT data FROM hikes WHERE id=?", (hid,)).fetchone()
    if not row:
        abort(404)
    hike = json.loads(row["data"])
    want = set(filter(None, (request.args.get("ids") or "").split(","))) or None
    photos = []
    for r in db.execute("SELECT data FROM photos").fetchall():
        p = json.loads(r["data"])
        if p.get("hikeId") == hid and not p.get("deleted") and (want is None or p.get("id") in want):
            photos.append(p)
    photos.sort(key=lambda p: p.get("takenAt") or 0)
    title = _hike_title(db, hike)
    day = datetime.fromtimestamp((hike.get("startedAt") or 0) / 1000).strftime("%Y-%m-%d")
    safe = re.sub(r"[^A-Za-z0-9 ._-]", "", title).strip().replace(" ", "_")[:60] or "Hike"
    miles = (hike.get("distanceM") or 0) / 1609.344
    caption = f"{title} · {datetime.fromtimestamp((hike.get('startedAt') or 0) / 1000).strftime('%b %d, %Y')} · {miles:.1f} mi ({miles * 1.609344:.1f} km)"
    out = tempfile.SpooledTemporaryFile(max_size=64 * 1024 * 1024)
    n = 0
    with zipfile.ZipFile(out, "w", zipfile.ZIP_STORED) as z:   # photos are already compressed
        for p in photos:
            prow = db.execute("SELECT path FROM photo_files WHERE id=?", (p["id"],)).fetchone()
            if not prow or not os.path.exists(prow["path"]):
                continue
            n += 1
            ext = os.path.splitext(prow["path"])[1] or ".jpg"
            stamp = datetime.fromtimestamp((p.get("takenAt") or 0) / 1000).strftime("%H%M%S")
            z.write(prow["path"], f"{safe}_{day}_{n:02d}_{stamp}{ext}")
        z.writestr("caption.txt", caption + f"\n{n} photo{'s' if n != 1 else ''} · shared from TrailKeeper\n")
        z.comment = caption.encode("utf-8")[:60000]
    if n == 0:
        abort(404, "No photos of this hike are on the server yet")
    out.seek(0)
    return send_file(out, mimetype="application/zip", as_attachment=True, download_name=f"{safe}_{day}_photos.zip")


@app.get("/api/photos/<pid>/thumb")
def get_thumb(pid):
    size = 400 if request.args.get("size") != "large" else 1280
    path = _photo_path(pid)
    thumb = os.path.join(THUMB_DIR, f"{pid}_{size}.jpg")
    if not os.path.exists(thumb) or os.path.getmtime(thumb) < os.path.getmtime(path):
        try:
            from PIL import Image, ImageOps

            with Image.open(path) as im:
                im = ImageOps.exif_transpose(im)
                im.thumbnail((size, size))
                im.convert("RGB").save(thumb, "JPEG", quality=82)
        except Exception:
            return send_file(path, max_age=86400)
    return send_file(thumb, mimetype="image/jpeg", max_age=86400)


@app.post("/api/resolve-link")
def resolve_link():
    """Follow redirects of an AllTrails short/share link WITHOUT reading the page,
    so the app can learn the full trail URL (name/region come from the URL)."""
    url = ((request.get_json(silent=True) or {}).get("url") or "").strip()
    for _ in range(6):
        parts = urllib.parse.urlsplit(url)
        host = (parts.hostname or "").lower()
        if parts.scheme not in ("http", "https") or not any(
            host == h or host.endswith("." + h) for h in ALLOWED_LINK_HOSTS
        ):
            return jsonify(ok=False, error="not an AllTrails link"), 400
        if re.search(r"/(trail|explore/trail)/", parts.path):
            return jsonify(ok=True, url=url)
        req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "TrailKeeper/1.0"})
        opener = urllib.request.build_opener(_NoRedirect)
        try:
            resp = opener.open(req, timeout=8)
            loc = resp.headers.get("Location")
        except urllib.error.HTTPError as e:
            loc = e.headers.get("Location")
        except Exception as e:  # network problems
            return jsonify(ok=False, error=str(e)), 502
        if not loc:
            return jsonify(ok=True, url=url)
        url = urllib.parse.urljoin(url, loc)
        # deep-link wrappers sometimes carry the real URL in a query parameter
        q = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
        for key in ("link", "url", "$fallback_url"):
            if key in q and "alltrails.com" in q[key][0]:
                url = q[key][0]
    return jsonify(ok=True, url=url)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


@app.post("/api/import/osm")
def import_osm():
    """Start importing trails from OpenStreetMap, the US Forest Service and the National Park
    Service (runs in the background). Optional "sources": ["osm", "usfs", "nps"]."""
    body = request.get_json(silent=True) or {}
    regions = [r for r in body.get("regions") or [] if isinstance(r, str) and r in osm_import.REGIONS]
    for area in body.get("areas") or []:
        try:
            s_, w_, n_, e_ = [float(x) for x in area.get("bbox")]
        except (TypeError, ValueError, AttributeError):
            return jsonify(ok=False, error="bad area"), 400
        if abs(n_ - s_) > 0.8 or abs(e_ - w_) > 0.8:
            return jsonify(ok=False, error="That area is too big - select about 50 miles across or less."), 400
        regions.append({"bbox": [s_, w_, n_, e_], "label": area.get("label")})
    if not regions:
        regions = list(osm_import.REGIONS)
    try:
        min_mi = max(0.0, float(body.get("minMi", 3)))
        max_mi = max(min_mi, float(body.get("maxMi", 15)))
    except (TypeError, ValueError):
        return jsonify(ok=False, error="bad length range"), 400
    srcs = tuple(s for s in (body.get("sources") or osm_import.ALL_SOURCES) if s in osm_import.ALL_SOURCES)
    if not srcs:
        return jsonify(ok=False, error="pick at least one source"), 400
    started = osm_import.start(
        lambda: sqlite3.connect(DB_PATH, timeout=30), next_srv_ts, regions, min_mi, max_mi,
        bool(body.get("curated", True)), srcs,
    )
    return jsonify(ok=started, status=osm_import.status())


@app.get("/api/import/status")
def import_status():
    regions = {k: v["label"] for k, v in osm_import.REGIONS.items()}
    return jsonify(status=osm_import.status(), regions=regions, sources=list(osm_import.ALL_SOURCES))


@app.get("/api/export/<kind>.json")
def export(kind):
    if kind not in KINDS:
        abort(404)
    rows = get_db().execute(f"SELECT data FROM {kind}").fetchall()
    return Response(
        json.dumps([json.loads(r["data"]) for r in rows], indent=1),
        mimetype="application/json",
        headers={"Content-Disposition": f"attachment; filename={kind}.json"},
    )


def main():
    init_db()
    print(f"TrailKeeper server '{SERVER_NAME}' on port {PORT}, data in {DATA_DIR}")
    try:
        from waitress import serve

        serve(app, host="0.0.0.0", port=PORT, max_request_body_size=MAX_PHOTO_BYTES, threads=4)
    except ImportError:
        app.run(host="0.0.0.0", port=PORT, threaded=True)


init_db()

if __name__ == "__main__":
    main()
