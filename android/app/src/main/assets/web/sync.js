// Home-server sync: push local changes, upload photos, pull remote changes.
(function () {
  const LOCAL_FIELDS = ["dirty", "uploaded", "hasOriginal", "hasThumb", "onServer"];
  let running = null;
  const listeners = new Set();
  let status = { state: "idle", text: "Not synced yet" };

  function setStatus(s) {
    status = { ...status, ...s };
    listeners.forEach((fn) => fn(status));
  }

  async function serverUrl() {
    const u = (await DB.kvGet("serverUrl", "http://10.0.0.110:8787")) || "";
    return u.replace(/\/+$/, "");
  }

  async function fetchT(url, opts = {}, ms = 3000) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), ms);
    try {
      return await fetch(url, { ...opts, signal: ctl.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function ping(base) {
    base = base || (await serverUrl());
    if (!base) return null;
    try {
      const r = await fetchT(base + "/api/ping", {}, 2500);
      if (!r.ok) return null;
      const j = await r.json();
      return j && j.app === "trailkeeper" ? j : null;
    } catch {
      return null;
    }
  }

  const strip = (rec) => {
    const o = { ...rec };
    for (const f of LOCAL_FIELDS) delete o[f];
    return o;
  };

  async function pendingCounts() {
    const [t, h, p] = await Promise.all([DB.all("trails"), DB.all("hikes"), DB.all("photos")]);
    const records = [...t, ...h, ...p].filter((r) => r.dirty).length;
    const photos = p.filter((x) => !x.deleted && x.hasOriginal && !x.uploaded).length;
    return { records, photos };
  }

  async function run({ manual = false } = {}) {
    if (running) return running;
    running = (async () => {
      const base = await serverUrl();
      const pong = await ping(base);
      if (!pong) {
        const pc = await pendingCounts();
        const waiting = pc.records || pc.photos ? ` · ${pc.photos} photos, ${pc.records} changes waiting` : "";
        setStatus({ state: "away", text: `Home server not reachable${waiting}` });
        return false;
      }
      try {
        setStatus({ state: "syncing", text: `Syncing with ${pong.name}…` });
        // 1. push changed records
        const kinds = ["trails", "hikes", "photos"];
        const payload = {};
        const sent = {};
        for (const k of kinds) {
          const dirty = (await DB.all(k)).filter((r) => r.dirty);
          payload[k] = dirty.map(strip);
          sent[k] = dirty;
        }
        const total = kinds.reduce((n, k) => n + payload[k].length, 0);
        if (total) {
          const r = await fetchT(base + "/api/sync/push", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          }, 60000);
          if (!r.ok) throw new Error("push failed: " + r.status);
          for (const k of kinds) {
            for (const rec of sent[k]) {
              const cur = await DB.get(k, rec.id);
              if (cur && cur.updatedAt === rec.updatedAt) {
                cur.dirty = false;
                await DB.putRaw(k, cur);
              }
            }
          }
        }
        // 2. upload photo files
        const dropOriginals = await DB.kvGet("dropOriginals", true);
        const toUpload = (await DB.all("photos")).filter((p) => !p.deleted && p.hasOriginal && !p.uploaded);
        let done = 0;
        for (const p of toUpload) {
          setStatus({ text: `Uploading photos ${done + 1}/${toUpload.length}…` });
          const blob = await DB.blobGet(p.id + ":o");
          if (!blob) { p.hasOriginal = false; await DB.putRaw("photos", p); continue; }
          const fd = new FormData();
          fd.append("file", blob, p.filename || p.id + ".jpg");
          const r = await fetchT(`${base}/api/photos/${p.id}/file`, { method: "POST", body: fd }, 300000);
          if (r.status === 409) continue; // metadata not on server yet; next sync
          if (!r.ok) throw new Error("upload failed: " + r.status);
          const cur = (await DB.get("photos", p.id)) || p;
          cur.uploaded = true;
          cur.onServer = true;
          if (dropOriginals) {
            await DB.blobDel(p.id + ":o");
            cur.hasOriginal = false;
          }
          await DB.putRaw("photos", cur);
          done++;
        }
        // 3. pull remote changes
        const since = await DB.kvGet("lastPull", 0);
        const r = await fetchT(`${base}/api/sync/pull?since=${since}`, {}, 60000);
        if (!r.ok) throw new Error("pull failed: " + r.status);
        const data = await r.json();
        let pulled = 0;
        for (const k of kinds) {
          for (const rec of data[k] || []) {
            const local = await DB.get(k, rec.id);
            if (local && local.updatedAt > rec.updatedAt) continue;
            if (local && local.updatedAt === rec.updatedAt && !(k === "photos" && rec.onServer && !local.onServer)) continue;
            const merged = { ...rec, dirty: false };
            if (local) for (const f of ["uploaded", "hasOriginal", "hasThumb"]) if (f in local) merged[f] = local[f];
            if (k === "photos" && rec.onServer) merged.uploaded = true;
            await DB.putRaw(k, merged);
            pulled++;
          }
        }
        await DB.kvSet("lastPull", data.serverTime || Date.now());
        const when = new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
        await DB.kvSet("lastSync", Date.now());
        setStatus({
          state: "ok",
          text: `Synced ${when} · ${total} sent, ${done} photos uploaded, ${pulled} received`,
          changed: pulled > 0 || done > 0,
        });
        return true;
      } catch (e) {
        setStatus({ state: "error", text: "Sync error: " + e.message });
        return false;
      }
    })();
    try {
      return await running;
    } finally {
      running = null;
    }
  }

  window.Sync = {
    run, ping, serverUrl, pendingCounts,
    onStatus(fn) { listeners.add(fn); fn(status); return () => listeners.delete(fn); },
    get status() { return status; },
  };
})();
