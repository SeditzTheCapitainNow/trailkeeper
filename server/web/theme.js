// TrailKeeper display themes: Light / Dark / Auto, preset palettes and custom themes.
// Saved per device in localStorage. Shared by the phone app and the server web page.
(function () {
  const KEY = "tk.theme.v1";
  const FIELDS = [
    ["header", "Header bar"],
    ["primary", "Buttons & links"],
    ["accent", "Accent (start, highlights)"],
    ["bg", "Background"],
    ["card", "Cards & panels"],
    ["text", "Text"],
    ["muted", "Secondary text"],
    ["line", "Lines & borders"],
  ];
  const PRESETS = {
    trail: {
      name: "Trail",
      light: { header: "#1f3d2b", primary: "#2f6b45", accent: "#e8590c", bg: "#f4f2ec", card: "#ffffff", text: "#1d211e", muted: "#6b716c", line: "#e2ded4" },
      dark: { header: "#16261c", primary: "#4f9d69", accent: "#ff7a2e", bg: "#111613", card: "#1b221d", text: "#e6ebe6", muted: "#97a39a", line: "#2e3830" },
    },
    desert: {
      name: "Desert",
      light: { header: "#7a3e1d", primary: "#a84f24", accent: "#2f7d8c", bg: "#f7f0e6", card: "#fffaf3", text: "#2b1e16", muted: "#7d6a5c", line: "#eadccb" },
      dark: { header: "#2c1a11", primary: "#d9774a", accent: "#4fb3c4", bg: "#16110d", card: "#221a14", text: "#f1e6da", muted: "#ab9888", line: "#3a2e25" },
    },
    ocean: {
      name: "Ocean",
      light: { header: "#123a5c", primary: "#1c6ea4", accent: "#e67700", bg: "#eef3f7", card: "#ffffff", text: "#14212b", muted: "#5f6f7c", line: "#d9e2ea" },
      dark: { header: "#0d1e2d", primary: "#4a9fd8", accent: "#ffa94d", bg: "#0c141b", card: "#152029", text: "#e3edf5", muted: "#8fa2b2", line: "#24333f" },
    },
    alpine: {
      name: "Alpine",
      light: { header: "#3b3a5c", primary: "#5a4fa3", accent: "#d6336c", bg: "#f3f2f7", card: "#ffffff", text: "#1e1d2b", muted: "#6a6880", line: "#e0deea" },
      dark: { header: "#1c1b2b", primary: "#9a8cf0", accent: "#f06595", bg: "#111018", card: "#1b1a26", text: "#e9e7f3", muted: "#9d9ab3", line: "#2f2d40" },
    },
    contrast: {
      name: "High contrast",
      light: { header: "#000000", primary: "#00592a", accent: "#b33600", bg: "#ffffff", card: "#ffffff", text: "#000000", muted: "#333333", line: "#767676" },
      dark: { header: "#000000", primary: "#6ee69a", accent: "#ffb020", bg: "#000000", card: "#0e0e0e", text: "#ffffff", muted: "#d6d6d6", line: "#8a8a8a" },
    },
  };
  // Dark-mode topo: invert, then rotate hue back so green stays green and water stays blue.
  const DIM_FILTER = "invert(1) hue-rotate(180deg) brightness(0.92) contrast(0.88) saturate(0.75)";

  // ---------------------------------------------------------------- color helpers
  const clamp = (n) => Math.max(0, Math.min(255, Math.round(n)));
  function rgb(hex) {
    let h = String(hex || "").trim().replace("#", "");
    if (h.length === 3) h = h.split("").map((c) => c + c).join("");
    const n = parseInt(h, 16);
    return Number.isNaN(n) || h.length !== 6 ? [0, 0, 0] : [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const hex = (c) => "#" + c.map((v) => clamp(v).toString(16).padStart(2, "0")).join("");
  const mix = (a, b, t) => { const x = rgb(a), y = rgb(b); return hex(x.map((v, i) => v + (y[i] - v) * t)); };
  const rgba = (a, al) => `rgba(${rgb(a).join(",")},${al})`;
  function lum(c) {
    return rgb(c).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; })
      .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
  }
  const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const on = (c) => (contrast(c, "#ffffff") >= 3 ? "#ffffff" : "#111111");
  const validHex = (s) => /^#?[0-9a-f]{6}$/i.test(String(s || "").trim());
  const normHex = (s) => "#" + String(s).trim().replace("#", "").toLowerCase();
  // first color readable on `bg`, nudging `c` toward `toward` if needed
  function readable(c, bg, toward, min = 4.5) {
    for (const t of [0, 0.2, 0.4, 0.6, 0.8, 1]) { const x = mix(c, toward, t); if (contrast(x, bg) >= min) return x; }
    return toward;
  }

  // ---------------------------------------------------------------- settings
  const defaults = () => ({ mode: "auto", theme: "trail", dimMap: true, custom: {} });
  function load() {
    try { const c = JSON.parse(localStorage.getItem(KEY) || "null"); if (c && typeof c === "object") return { ...defaults(), ...c, custom: c.custom || {} }; } catch {}
    return defaults();
  }
  let cfg = load();
  let preview = null; // "light" | "dark" while the builder edits one variant
  const listeners = new Set();
  function save() { try { localStorage.setItem(KEY, JSON.stringify(cfg)); } catch {} }

  function systemDark() {
    try { if (window.Android && typeof Android.systemDark === "function") return !!Android.systemDark(); } catch {}
    return !!(window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches);
  }
  const isDark = () => (preview ? preview === "dark" : cfg.mode === "dark" || (cfg.mode === "auto" && systemDark()));
  const themeDef = (id) => (String(id).startsWith("custom:") ? cfg.custom[String(id).slice(7)] : PRESETS[id]) || PRESETS.trail;
  function palette(id = cfg.theme, dark = isDark()) {
    const v = dark ? "dark" : "light";
    return { ...PRESETS.trail[v], ...(themeDef(id)[v] || {}) };
  }

  function vars(p, dark) {
    const link = readable(p.primary, p.card, p.text, 3.5);
    const heading = [p.header, p.primary].find((c) => contrast(c, p.bg) >= 4.5) || readable(p.primary, p.bg, p.text);
    return {
      "--green": p.header,
      "--on-header": on(p.header),
      "--header-muted": rgba(on(p.header), 0.72),
      "--header-tint": rgba(on(p.header), 0.14),
      "--green2": p.primary,
      "--on-primary": on(p.primary),
      "--accent": p.accent,
      "--on-accent": on(p.accent),
      "--bg": p.bg,
      "--card": p.card,
      "--text": p.text,
      "--muted": p.muted,
      "--line": p.line,
      "--link": link,
      "--heading": heading,
      "--surface2": mix(p.card, p.text, dark ? 0.08 : 0.05),
      "--surface3": mix(p.card, p.text, dark ? 0.16 : 0.12),
      "--hover": mix(p.card, p.text, 0.04),
      "--input": dark ? mix(p.card, p.bg, 0.4) : p.card,
      "--badge-bg": mix(p.card, p.primary, dark ? 0.24 : 0.12),
      "--badge-fg": link,
      "--blue": dark ? "#4dabf7" : "#1971c2",
      "--danger": dark ? "#ff8787" : "#c92a2a",
      "--mapbg": dark ? mix(p.bg, "#808080", 0.12) : "#e8e4da",
      "--banner": rgba(p.header, 0.92),
      "--overlay": rgba(p.card, 0.85),
      "--shadow": dark ? "rgba(0,0,0,.55)" : "rgba(0,0,0,.25)",
    };
  }

  function apply() {
    const dark = isDark();
    const p = palette();
    const v = vars(p, dark);
    const root = document.documentElement;
    for (const k in v) root.style.setProperty(k, v[k]);
    root.dataset.theme = dark ? "dark" : "light";
    root.style.colorScheme = dark ? "dark" : "light";
    let meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) { meta = document.createElement("meta"); meta.name = "theme-color"; document.head && document.head.appendChild(meta); }
    meta.content = p.header;
    // maps read this every draw
    window.TK_MAP_STYLE = { dimTopo: dark && cfg.dimMap !== false, filter: DIM_FILTER, bg: v["--mapbg"], dark };
    if (window.TileMap && TileMap.redrawAll) TileMap.redrawAll();
    // phone: status / navigation bar colors and the launch background
    try { if (window.Android && typeof Android.setSystemBars === "function") Android.setSystemBars(p.header, p.card, p.bg); } catch {}
    listeners.forEach((f) => { try { f(dark); } catch {} });
  }

  if (window.matchMedia) {
    const mq = matchMedia("(prefers-color-scheme: dark)");
    const f = () => { if (cfg.mode === "auto") apply(); };
    mq.addEventListener ? mq.addEventListener("change", f) : mq.addListener && mq.addListener(f);
  }
  window.onSystemDark = () => { if (cfg.mode === "auto") apply(); }; // called by the Android app

  // ---------------------------------------------------------------- settings UI
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const STYLE = `
.tk-theme .tk-seg{display:flex;background:var(--surface2);border-radius:10px;padding:3px;margin:6px 0 10px}
.tk-theme .tk-seg button{flex:1;border:0;background:none;padding:8px 6px;border-radius:8px;font-weight:600;color:var(--muted);cursor:pointer}
.tk-theme .tk-seg button.on{background:var(--card);color:var(--text);box-shadow:0 1px 2px var(--shadow)}
.tk-theme .tk-sw{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:8px;margin:6px 0 4px}
.tk-theme .tk-sw button{display:flex;flex-direction:column;align-items:flex-start;gap:6px;border:1px solid var(--line);background:var(--card);color:var(--text);border-radius:10px;padding:8px 10px;cursor:pointer;text-align:left;font-size:13px;font-weight:600}
.tk-theme .tk-sw button.on{outline:2px solid var(--link);outline-offset:1px}
.tk-theme .tk-dots{display:flex;gap:0;border-radius:6px;overflow:hidden;border:1px solid var(--line);width:100%;height:18px}
.tk-theme .tk-dots i{flex:1}
.tk-theme .tk-sw .tk-new{align-items:center;justify-content:center;color:var(--link);border-style:dashed;min-height:56px}
.tk-theme .tk-chk{display:flex;align-items:center;gap:10px;margin:8px 0;font-size:14px;color:var(--text)}
.tk-theme .tk-chk input{width:20px;height:20px;margin:0}
.tk-theme .tk-ed{border-top:1px solid var(--line);margin-top:10px;padding-top:10px}
.tk-theme .tk-f{display:flex;align-items:center;gap:10px;padding:5px 0}
.tk-theme .tk-f span{flex:1;font-size:14px;color:var(--text)}
.tk-theme .tk-f input[type=color]{width:44px;height:34px;border:1px solid var(--line);border-radius:8px;padding:2px;background:var(--input);cursor:pointer}
.tk-theme .tk-f input.tk-hex{width:88px;font-family:ui-monospace,monospace;font-size:13px;padding:7px 8px;border:1px solid var(--line);border-radius:8px;background:var(--input);color:var(--text)}
.tk-theme .tk-name{width:100%;padding:9px 10px;border:1px solid var(--line);border-radius:8px;background:var(--input);color:var(--text);font-weight:600}
.tk-theme .tk-warn{font-size:13px;color:var(--danger);margin:6px 0}
.tk-theme .tk-btns{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
.tk-theme .tk-btns button{flex:1 1 30%;border:0;border-radius:9px;padding:9px 10px;font-weight:600;cursor:pointer;background:var(--surface2);color:var(--text)}
.tk-theme .tk-btns .tk-pri{background:var(--green2);color:var(--on-primary)}
.tk-theme .tk-btns .tk-del{color:var(--danger)}
.tk-theme .tk-lbl{font-size:13px;color:var(--muted);margin:8px 0 2px}`;
  function injectCss() {
    if (document.getElementById("tk-theme-css")) return;
    const s = document.createElement("style");
    s.id = "tk-theme-css";
    s.textContent = STYLE;
    document.head.appendChild(s);
  }

  // Renders the Display settings into `el`. Works the same on the phone and the web page.
  function mount(el) {
    injectCss();
    let editing = null; // custom theme id being edited
    let variant = isDark() ? "dark" : "light";
    const dots = (id) => { const p = palette(id, isDark()); return `<span class="tk-dots"><i style="background:${p.header}"></i><i style="background:${p.primary}"></i><i style="background:${p.accent}"></i><i style="background:${p.bg}"></i><i style="background:${p.card}"></i></span>`; };
    const allThemes = () => [
      ...Object.keys(PRESETS).map((k) => [k, PRESETS[k].name]),
      ...Object.entries(cfg.custom).map(([k, t]) => ["custom:" + k, t.name || "My theme"]),
    ];
    function warnings(p) {
      const w = [];
      if (contrast(p.text, p.bg) < 4.5) w.push("Text is hard to read on the background.");
      if (contrast(p.text, p.card) < 4.5) w.push("Text is hard to read on cards.");
      if (contrast(p.muted, p.card) < 3) w.push("Secondary text is faint on cards.");
      if (contrast(p.header, on(p.header)) < 3) w.push("Header text is hard to read.");
      return w;
    }
    function draw() {
      const t = editing ? cfg.custom[editing] : null;
      const p = t ? { ...PRESETS.trail[variant], ...t[variant] } : null;
      el.innerHTML = `<div class="tk-theme">
        <div class="tk-lbl">Appearance</div>
        <div class="tk-seg" data-g="mode">${[["auto", "Auto"], ["light", "Light"], ["dark", "Dark"]].map(([k, l]) => `<button data-v="${k}" class="${cfg.mode === k ? "on" : ""}">${l}</button>`).join("")}</div>
        <div class="tk-lbl">Color theme</div>
        <div class="tk-sw">${allThemes().map(([id, name]) => `<button data-t="${esc(id)}" class="${cfg.theme === id ? "on" : ""}">${dots(id)}${esc(name)}</button>`).join("")}<button class="tk-new" data-new="1">+ New theme</button></div>
        <label class="tk-chk"><input type="checkbox" id="tkDim" ${cfg.dimMap !== false ? "checked" : ""}> Dim the topo map in dark mode</label>
        ${t ? `<div class="tk-ed">
          <input class="tk-name" id="tkName" value="${esc(t.name || "")}" maxlength="30" placeholder="Theme name">
          <div class="tk-lbl">Editing colors for</div>
          <div class="tk-seg" data-g="variant">${[["light", "Light mode"], ["dark", "Dark mode"]].map(([k, l]) => `<button data-v="${k}" class="${variant === k ? "on" : ""}">${l}</button>`).join("")}</div>
          ${FIELDS.map(([k, l]) => `<div class="tk-f"><span>${l}</span><input type="color" data-k="${k}" value="${p[k]}"><input class="tk-hex" data-hk="${k}" value="${p[k]}" maxlength="7" spellcheck="false" autocomplete="off"></div>`).join("")}
          <div id="tkWarn">${warnings(p).map((x) => `<div class="tk-warn">&#9888; ${x}</div>`).join("")}</div>
          <div class="tk-btns"><button class="tk-pri" data-act="done">Done</button><button data-act="reset">Reset to ${esc((PRESETS[t.base] || PRESETS.trail).name)}</button><button class="tk-del" data-act="delete">Delete theme</button></div>
        </div>` : String(cfg.theme).startsWith("custom:") ? `<div class="tk-btns"><button data-act="edit">Edit "${esc(themeDef(cfg.theme).name || "My theme")}"</button></div>` : ""}
      </div>`;
      bind();
    }
    function startEdit(id) {
      editing = id;
      variant = isDark() ? "dark" : "light";
      preview = variant;
      apply();
      draw();
    }
    function stopEdit() { editing = null; preview = null; apply(); draw(); }
    function setColor(k, val) {
      const t = cfg.custom[editing];
      t[variant] = { ...PRESETS.trail[variant], ...t[variant], [k]: val };
      save();
      apply();
      const c = el.querySelector(`input[data-k="${k}"]`), h = el.querySelector(`input[data-hk="${k}"]`);
      if (c && c.value !== val) c.value = val;
      if (h && document.activeElement !== h) h.value = val;
      const w = el.querySelector("#tkWarn");
      if (w) w.innerHTML = warnings({ ...PRESETS.trail[variant], ...t[variant] }).map((x) => `<div class="tk-warn">&#9888; ${x}</div>`).join("");
      const sw = el.querySelector(`.tk-sw button[data-t="custom:${CSS.escape(editing)}"] .tk-dots`);
      if (sw) sw.outerHTML = dots("custom:" + editing);
    }
    function bind() {
      el.querySelectorAll('[data-g="mode"] button').forEach((b) => (b.onclick = () => {
        cfg.mode = b.dataset.v; save();
        if (editing) { variant = cfg.mode === "auto" ? (systemDark() ? "dark" : "light") : cfg.mode; preview = variant; }
        apply(); draw();
      }));
      el.querySelectorAll('[data-g="variant"] button').forEach((b) => (b.onclick = () => { variant = b.dataset.v; preview = variant; apply(); draw(); }));
      el.querySelectorAll(".tk-sw button[data-t]").forEach((b) => (b.onclick = () => {
        cfg.theme = b.dataset.t; save();
        if (editing && cfg.theme !== "custom:" + editing) { editing = null; preview = null; }
        apply(); draw();
      }));
      const nb = el.querySelector("[data-new]");
      if (nb) nb.onclick = () => {
        const base = String(cfg.theme).startsWith("custom:") ? themeDef(cfg.theme).base || "trail" : cfg.theme;
        const id = Date.now().toString(36);
        const n = Object.keys(cfg.custom).length + 1;
        cfg.custom[id] = { name: "My theme" + (n > 1 ? " " + n : ""), base, light: palette(cfg.theme, false), dark: palette(cfg.theme, true) };
        cfg.theme = "custom:" + id; save();
        startEdit(id);
      };
      const dim = el.querySelector("#tkDim");
      if (dim) dim.onchange = () => { cfg.dimMap = dim.checked; save(); apply(); };
      const act = (a, f) => { const b = el.querySelector(`[data-act="${a}"]`); if (b) b.onclick = f; };
      act("edit", () => startEdit(String(cfg.theme).slice(7)));
      act("done", stopEdit);
      act("reset", () => {
        const t = cfg.custom[editing];
        t[variant] = { ...(PRESETS[t.base] || PRESETS.trail)[variant] };
        save(); apply(); draw();
      });
      act("delete", () => {
        if (!confirm(`Delete the theme "${cfg.custom[editing].name || "My theme"}"?`)) return;
        const base = cfg.custom[editing].base || "trail";
        delete cfg.custom[editing];
        cfg.theme = PRESETS[base] ? base : "trail"; save();
        stopEdit();
      });
      const name = el.querySelector("#tkName");
      if (name) name.oninput = () => {
        cfg.custom[editing].name = name.value.trim() || "My theme"; save();
        const sw = el.querySelector(`.tk-sw button[data-t="custom:${CSS.escape(editing)}"]`);
        if (sw) sw.lastChild.textContent = cfg.custom[editing].name;
      };
      el.querySelectorAll("input[data-k]").forEach((i) => (i.oninput = () => setColor(i.dataset.k, i.value.toLowerCase())));
      el.querySelectorAll("input[data-hk]").forEach((i) => {
        i.oninput = () => { if (validHex(i.value)) setColor(i.dataset.hk, normHex(i.value)); };
        i.onblur = () => { const t = cfg.custom[editing]; if (t) i.value = (t[variant] || {})[i.dataset.hk] || i.value; };
      });
    }
    draw();
    // leaving the screen ends any edit preview
    return () => { if (preview) { preview = null; apply(); } };
  }

  window.Theme = {
    apply, mount, isDark, palette, presets: PRESETS, fields: FIELDS,
    get config() { return JSON.parse(JSON.stringify(cfg)); },
    onChange: (f) => { listeners.add(f); return () => listeners.delete(f); },
    _util: { contrast, mix, on },
  };
  apply();
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", apply, { once: true });
})();
