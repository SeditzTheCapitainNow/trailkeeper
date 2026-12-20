// Lightweight canvas slippy map: tiles, polylines, markers, pan / pinch / tap.
(function () {
  const TILE = 256;
  const MAX_NATIVE = 16; // USGS topo cache depth; deeper zooms scale up z16 tiles

  const lon2x = (lon, z) => ((lon + 180) / 360) * TILE * 2 ** z;
  const lat2y = (lat, z) => {
    const s = Math.sin((Math.max(-85, Math.min(85, lat)) * Math.PI) / 180);
    return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * TILE * 2 ** z;
  };
  const x2lon = (x, z) => (x / (TILE * 2 ** z)) * 360 - 180;
  const y2lat = (y, z) => {
    const n = Math.PI - (2 * Math.PI * y) / (TILE * 2 ** z);
    return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  };

  const tileCache = new Map(); // shared across map instances
  const MAX_CACHE = 400;
  const instances = new Set();
  // canvas filters (dark-mode topo); browsers without them get a dark wash instead
  const CANVAS_FILTER = typeof CanvasRenderingContext2D !== "undefined" && "filter" in CanvasRenderingContext2D.prototype;
  const isTopo = (url) => /USGSTopo\/|\/tiles\/topo\//.test(url);

  class TileMap {
    static redrawAll() { instances.forEach((m) => m._scheduleDraw()); }
    static all() { return [...instances]; }

    constructor(el, opts = {}) {
      this.el = el;
      this.tileUrl = opts.tileUrl;
      this.minZoom = 3;
      this.maxZoom = 18;
      this.center = opts.center || [32.8, -117.1];
      this.zoom = opts.zoom || 11;
      this.lines = [];
      this.markers = [];
      this.onTap = null;
      this.onMove = null;
      this.canvas = document.createElement("canvas");
      this.canvas.className = "map-canvas";
      el.appendChild(this.canvas);
      const attr = document.createElement("div");
      attr.className = "map-attr";
      attr.textContent = opts.attribution || "USGS The National Map";
      el.appendChild(attr);
      this.ctx = this.canvas.getContext("2d");
      this._pointers = new Map();
      this._bind();
      this._ro = new ResizeObserver(() => this.resize());
      this._ro.observe(el);
      instances.add(this);
      this.resize();
    }

    destroy() {
      instances.delete(this);
      this._ro.disconnect();
      this.el.innerHTML = "";
    }

    resize() {
      const r = this.el.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      this.w = Math.max(1, r.width);
      this.h = Math.max(1, r.height);
      this.canvas.width = Math.round(this.w * dpr);
      this.canvas.height = Math.round(this.h * dpr);
      this.canvas.style.width = this.w + "px";
      this.canvas.style.height = this.h + "px";
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (this._pendingFit) { const b = this._pendingFit; this._pendingFit = null; this.fit(b.pts, b.pad); }
      this.draw();
    }

    // lat/lon -> screen px
    project(lat, lon) {
      const z = this.zoom;
      const cx = lon2x(this.center[1], z), cy = lat2y(this.center[0], z);
      return [lon2x(lon, z) - cx + this.w / 2, lat2y(lat, z) - cy + this.h / 2];
    }

    unproject(px, py) {
      const z = this.zoom;
      const cx = lon2x(this.center[1], z), cy = lat2y(this.center[0], z);
      return [y2lat(cy + py - this.h / 2, z), x2lon(cx + px - this.w / 2, z)];
    }

    setView(center, zoom) {
      this.center = center;
      if (zoom != null) this.zoom = Math.max(this.minZoom, Math.min(this.maxZoom, zoom));
      this.draw();
    }

    fit(pts, pad = 40) {
      const b = Geo.bounds(pts.filter(Boolean));
      if (!b) return;
      if (this.w < 10 || this.h < 10) { this._pendingFit = { pts, pad }; return; }
      if (b.n - b.s < 1e-5 && b.e - b.w < 1e-5) return this.setView([b.n, b.e], 15);
      let z = this.maxZoom;
      for (; z > this.minZoom; z--) {
        const dx = lon2x(b.e, z) - lon2x(b.w, z);
        const dy = lat2y(b.s, z) - lat2y(b.n, z);
        if (dx <= this.w - pad * 2 && dy <= this.h - pad * 2) break;
      }
      const cx = (lon2x(b.e, z) + lon2x(b.w, z)) / 2;
      const cy = (lat2y(b.s, z) + lat2y(b.n, z)) / 2;
      this.setView([y2lat(cy, z), x2lon(cx, z)], Math.min(z, 16));
    }

    zoomAround(px, py, newZoom) {
      newZoom = Math.max(this.minZoom, Math.min(this.maxZoom, newZoom));
      const ll = this.unproject(px, py);
      this.zoom = newZoom;
      // keep the lat/lon under the finger fixed
      const [nx, ny] = this.project(ll[0], ll[1]);
      const c = this.unproject(this.w / 2 + (nx - px), this.h / 2 + (ny - py));
      this.center = c;
      this.draw();
    }

    // ------------------------------------------------------------ tiles
    _tile(z, x, y) {
      const n = 2 ** z;
      x = ((x % n) + n) % n;
      if (y < 0 || y >= n) return null;
      // key by URL so topo and satellite tiles of the same spot are cached separately
      const url = this.tileUrl(z, x, y);
      const key = url;
      let t = tileCache.get(key);
      if (!t) {
        t = { img: new Image(), ok: false, failed: false };
        t.img.decoding = "async";
        t.img.onload = () => { t.ok = true; this._scheduleDraw(); };
        t.img.onerror = () => { t.failed = true; setTimeout(() => tileCache.delete(key), 30000); };
        t.img.src = url;
        tileCache.set(key, t);
        if (tileCache.size > MAX_CACHE) {
          const first = tileCache.keys().next().value;
          tileCache.delete(first);
        }
      }
      return t;
    }

    // tile image, or a cached dark-mode copy of it
    _img(t, filt) {
      if (!filt || !CANVAS_FILTER) return t.img;
      if (t.fk !== filt) {
        t.fk = filt;
        t.fimg = null;
        try {
          const c = document.createElement("canvas");
          c.width = t.img.naturalWidth || TILE;
          c.height = t.img.naturalHeight || TILE;
          const g = c.getContext("2d");
          g.filter = filt;
          g.drawImage(t.img, 0, 0);
          t.fimg = c;
        } catch { t.fimg = null; }
      }
      return t.fimg || t.img;
    }

    _peek(z, x, y) {
      const n = 2 ** z;
      x = ((x % n) + n) % n;
      if (y < 0 || y >= n) return null;
      const t = tileCache.get(this.tileUrl(z, x, y));
      return t && t.ok ? t : null;
    }

    _scheduleDraw() {
      if (this._raf) return;
      this._raf = requestAnimationFrame(() => { this._raf = null; this.draw(); });
    }

    draw() {
      const ctx = this.ctx;
      if (!ctx || !this.w) return;
      const st = window.TK_MAP_STYLE || {};
      const filt = st.dimTopo && isTopo(this.tileUrl(0, 0, 0)) ? st.filter : "";
      this._dimmed = !!filt;
      ctx.fillStyle = st.bg || "#e8e4da";
      ctx.fillRect(0, 0, this.w, this.h);
      const tz = Math.min(MAX_NATIVE, Math.max(0, Math.round(this.zoom)));
      const scale = 2 ** (this.zoom - tz);
      const size = TILE * scale;
      const cx = lon2x(this.center[1], tz) * scale, cy = lat2y(this.center[0], tz) * scale;
      const x0 = Math.floor((cx - this.w / 2) / size), x1 = Math.floor((cx + this.w / 2) / size);
      const y0 = Math.floor((cy - this.h / 2) / size), y1 = Math.floor((cy + this.h / 2) / size);
      for (let x = x0; x <= x1; x++) {
        for (let y = y0; y <= y1; y++) {
          const sx = x * size - cx + this.w / 2, sy = y * size - cy + this.h / 2;
          const t = this._tile(tz, x, y);
          if (t && t.ok) {
            ctx.drawImage(this._img(t, filt), sx, sy, size + 0.5, size + 0.5);
          } else {
            // fall back to a scaled-up parent tile while loading / offline
            for (let up = 1; up <= 5 && tz - up >= 0; up++) {
              const f = 2 ** up;
              const p = this._peek(tz - up, Math.floor(x / f), Math.floor(y / f));
              if (p) {
                const sub = TILE / f;
                const ox = (((x % f) + f) % f) * sub, oy = (((y % f) + f) % f) * sub;
                ctx.drawImage(this._img(p, filt), ox, oy, sub, sub, sx, sy, size + 0.5, size + 0.5);
                break;
              }
            }
          }
        }
      }
      if (filt && !CANVAS_FILTER) { ctx.fillStyle = "rgba(0,0,0,.45)"; ctx.fillRect(0, 0, this.w, this.h); }
      // overlays
      if (this.beforeDraw) this.beforeDraw();
      for (const line of this.lines) this._drawLine(line);
      const r = this._sel ? this._selBounds() : this.selectRect;
      if (r) this._drawRect(r);
      for (const m of this.markers) this._drawMarker(m);
    }

    _selBounds() {
      const a = this._sel.a, b = this._sel.b;
      return { s: Math.min(a[0], b[0]), n: Math.max(a[0], b[0]), w: Math.min(a[1], b[1]), e: Math.max(a[1], b[1]) };
    }

    _drawRect(r) {
      const ctx = this.ctx;
      const [x1, y1] = this.project(r.n, r.w);
      const [x2, y2] = this.project(r.s, r.e);
      ctx.save();
      ctx.fillStyle = "rgba(25,113,194,.15)";
      ctx.fillRect(x1, y1, x2 - x1, y2 - y1);
      ctx.strokeStyle = "#1971c2";
      ctx.lineWidth = 2;
      ctx.setLineDash([8, 6]);
      ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
      ctx.restore();
    }

    // Drag-to-select an area (used by the server web map). cb({s, w, n, e})
    startSelect(cb) {
      this.selectMode = true;
      this.onSelectArea = cb;
      this.canvas.style.cursor = "crosshair";
    }

    stopSelect() {
      this.selectMode = false;
      this._sel = null;
      this.canvas.style.cursor = "";
      this.draw();
    }

    _drawLine(line) {
      const pts = line.points;
      if (!pts || pts.length < 2) return;
      const ctx = this.ctx;
      ctx.save();
      ctx.lineJoin = ctx.lineCap = "round";
      ctx.beginPath();
      let last = null;
      for (const p of pts) {
        const [x, y] = this.project(p[0], p[1]);
        if (!last) ctx.moveTo(x, y);
        else if (Math.abs(x - last[0]) + Math.abs(y - last[1]) > 1) ctx.lineTo(x, y);
        else continue;
        last = [x, y];
      }
      ctx.strokeStyle = "rgba(255,255,255,.85)";
      ctx.lineWidth = (line.width || 4) + 3;
      ctx.stroke();
      ctx.strokeStyle = line.color || "#d9480f";
      ctx.lineWidth = line.width || 4;
      if (line.dash) ctx.setLineDash(line.dash);
      ctx.stroke();
      ctx.restore();
    }

    _drawMarker(m) {
      const ctx = this.ctx;
      const [x, y] = this.project(m.lat, m.lon);
      if (x < -30 || y < -30 || x > this.w + 30 || y > this.h + 30) return;
      ctx.save();
      if (m.type === "me") {
        if (m.acc) {
          const mpp = (156543.03 * Math.cos((m.lat * Math.PI) / 180)) / 2 ** this.zoom;
          ctx.beginPath();
          ctx.arc(x, y, Math.min(m.acc / mpp, 200), 0, Math.PI * 2);
          ctx.fillStyle = "rgba(25,113,194,.15)";
          ctx.fill();
        }
        ctx.beginPath();
        ctx.arc(x, y, 8, 0, Math.PI * 2);
        ctx.fillStyle = "#1971c2";
        ctx.strokeStyle = "#fff";
        ctx.lineWidth = 3;
        ctx.fill();
        ctx.stroke();
      } else if (m.type === "cluster") {
        const r = Math.min(26, 13 + Math.log2(m.count) * 3);
        ctx.beginPath();
        ctx.arc(x, y, r + 4, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(47,107,69,.25)";
        ctx.fill();
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fillStyle = "#2f6b45";
        ctx.strokeStyle = "#fff";
        ctx.lineWidth = 2;
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = "#fff";
        ctx.font = "bold 13px system-ui";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(m.count), x, y + 0.5);
      } else if (m.type === "photo") {
        ctx.beginPath();
        ctx.arc(x, y, 7, 0, Math.PI * 2);
        ctx.fillStyle = "#ae3ec9";
        ctx.strokeStyle = "#fff";
        ctx.lineWidth = 2;
        ctx.fill();
        ctx.stroke();
      } else {
        // pin
        ctx.translate(x, y);
        if (m.selected) ctx.scale(1.35, 1.35);
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.bezierCurveTo(-4, -10, -11, -14, -11, -22);
        ctx.arc(0, -22, 11, Math.PI, 0);
        ctx.bezierCurveTo(11, -14, 4, -10, 0, 0);
        ctx.fillStyle = m.color || "#2b8a3e";
        ctx.strokeStyle = "#fff";
        ctx.lineWidth = 2;
        ctx.fill();
        ctx.stroke();
        if (m.label) {
          ctx.fillStyle = "#fff";
          ctx.font = "bold 11px system-ui";
          ctx.textAlign = "center";
          ctx.fillText(m.label, 0, -18);
        }
        if (m.name) {
          ctx.font = "600 12px system-ui";
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          ctx.lineWidth = 3;
          ctx.strokeStyle = this._dimmed ? "rgba(20,22,21,.9)" : "rgba(255,255,255,.9)";
          ctx.strokeText(m.name, 13, -20);
          ctx.fillStyle = this._dimmed ? "#eef1ee" : "#1d211e";
          ctx.fillText(m.name, 13, -20);
        }
      }
      ctx.restore();
    }

    // ------------------------------------------------------------ input
    _bind() {
      const c = this.canvas;
      c.style.touchAction = "none";
      let lastTap = 0;
      let start = null;
      c.addEventListener("pointerdown", (e) => {
        c.setPointerCapture(e.pointerId);
        if (this.selectMode && this._pointers.size === 0) {
          const ll = this.unproject(e.offsetX, e.offsetY);
          this._sel = { a: ll, b: ll };
          this._pointers.set(e.pointerId, [e.offsetX, e.offsetY]);
          return;
        }
        this._pointers.set(e.pointerId, [e.offsetX, e.offsetY]);
        if (this._pointers.size === 1) start = { x: e.offsetX, y: e.offsetY, t: Date.now(), moved: false };
        this._gesture = null;
      });
      c.addEventListener("pointermove", (e) => {
        if (!this._pointers.has(e.pointerId)) return;
        if (this._sel) {
          this._sel.b = this.unproject(e.offsetX, e.offsetY);
          this._scheduleDraw();
          return;
        }
        const prev = this._pointers.get(e.pointerId);
        this._pointers.set(e.pointerId, [e.offsetX, e.offsetY]);
        if (this._pointers.size === 1) {
          const dx = e.offsetX - prev[0], dy = e.offsetY - prev[1];
          if (start && Math.hypot(e.offsetX - start.x, e.offsetY - start.y) > 6) start.moved = true;
          if (start && !start.moved) return;
          this.center = this.unproject(this.w / 2 - dx, this.h / 2 - dy);
          this._scheduleDraw();
          this.onMove && this.onMove();
        } else if (this._pointers.size === 2) {
          if (start) start.moved = true;
          const [a, b] = [...this._pointers.values()];
          const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
          const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
          if (this._gesture) {
            const g = this._gesture;
            const nz = g.zoom + Math.log2(d / g.d);
            // pan with the midpoint, zoom around it
            this.center = this.unproject(this.w / 2 - (mid[0] - g.mid[0]), this.h / 2 - (mid[1] - g.mid[1]));
            this.zoomAround(mid[0], mid[1], nz);
            this._gesture = { d, mid, zoom: this.zoom };
            this.onMove && this.onMove();
          } else {
            this._gesture = { d, mid, zoom: this.zoom };
          }
        }
      });
      const up = (e) => {
        if (!this._pointers.has(e.pointerId)) return;
        this._pointers.delete(e.pointerId);
        if (this._sel) {
          const r = this._selBounds();
          this._sel = null;
          const [x1, y1] = this.project(r.n, r.w), [x2, y2] = this.project(r.s, r.e);
          if (Math.abs(x2 - x1) > 12 && Math.abs(y2 - y1) > 12) {
            this.selectRect = r;
            this.onSelectArea && this.onSelectArea(r);
          }
          this.draw();
          return;
        }
        if (this._pointers.size === 0 && start && !start.moved && Date.now() - start.t < 400) {
          const now = Date.now();
          if (now - lastTap < 300 && (this.doubleTapZoom ?? !this.onTap)) {
            this.zoomAround(e.offsetX, e.offsetY, Math.round(this.zoom) + 1);
          } else if (this.onTap) {
            this.onTap(this.unproject(e.offsetX, e.offsetY));
          }
          lastTap = now;
        }
        if (this._pointers.size < 2) this._gesture = null;
        if (this._pointers.size === 0) start = null;
      };
      c.addEventListener("pointerup", up);
      c.addEventListener("pointercancel", up);
      c.addEventListener("wheel", (e) => {
        e.preventDefault();
        this.zoomAround(e.offsetX, e.offsetY, this.zoom - Math.sign(e.deltaY) * 0.5);
      }, { passive: false });
    }
  }

  // Tiles needed to show bounds at zooms zMin..zMax (for offline download).
  function tilesFor(b, zMin, zMax, padDeg = 0.01) {
    const out = [];
    for (let z = zMin; z <= zMax; z++) {
      const x0 = Math.floor(lon2x(b.w - padDeg, z) / TILE), x1 = Math.floor(lon2x(b.e + padDeg, z) / TILE);
      const y0 = Math.floor(lat2y(b.n + padDeg, z) / TILE), y1 = Math.floor(lat2y(b.s - padDeg, z) / TILE);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) out.push([z, x, y]);
    }
    return out;
  }

  window.TileMap = TileMap;
  window.tilesFor = tilesFor;
})();
