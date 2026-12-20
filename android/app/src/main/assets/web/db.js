// Local storage (IndexedDB): trails, hikes, photo metadata, photo blobs, settings.
(function () {
  const DB_NAME = "trailkeeper";
  const STORES = ["trails", "hikes", "photos", "blobs", "kv"];
  let dbp = null;

  function open() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const s of STORES) {
          if (!db.objectStoreNames.contains(s)) db.createObjectStore(s, s === "blobs" || s === "kv" ? undefined : { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    // ask the browser not to evict our data under storage pressure
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    return dbp;
  }

  async function tx(store, mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction(store, mode);
      const s = t.objectStore(store);
      let result;
      Promise.resolve(fn(s)).then((r) => (result = r));
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }

  const req2p = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

  const DB = {
    async all(store) {
      return tx(store, "readonly", (s) => req2p(s.getAll()));
    },
    async get(store, key) {
      return tx(store, "readonly", (s) => req2p(s.get(key)));
    },
    // put a record; marks it changed locally so the next sync pushes it
    async save(store, rec, { fromServer = false } = {}) {
      if (!fromServer) {
        rec.updatedAt = Date.now();
        rec.dirty = true;
      }
      await tx(store, "readwrite", (s) => s.put(rec));
      return rec;
    },
    async putRaw(store, rec) {
      return tx(store, "readwrite", (s) => s.put(rec));
    },
    async del(store, key) {
      return tx(store, "readwrite", (s) => s.delete(key));
    },
    async blobPut(key, blob) {
      return tx("blobs", "readwrite", (s) => s.put(blob, key));
    },
    async blobGet(key) {
      return tx("blobs", "readonly", (s) => req2p(s.get(key)));
    },
    async blobDel(key) {
      return tx("blobs", "readwrite", (s) => s.delete(key));
    },
    async kvGet(key, dflt) {
      const v = await tx("kv", "readonly", (s) => req2p(s.get(key)));
      return v === undefined ? dflt : v;
    },
    async kvSet(key, val) {
      return tx("kv", "readwrite", (s) => s.put(val, key));
    },
    async estimate() {
      if (!navigator.storage || !navigator.storage.estimate) return null;
      return navigator.storage.estimate();
    },
  };

  window.DB = DB;
})();
