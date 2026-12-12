// The Dev panel's optional missing-art policy and the live-art wasm imports.
(function (root) {
  "use strict";
  const KEY = "loopy_missing_art";
  const choices = ["skip", "view", "all"];
  function create(storage, hardware = {}) {
    let dev = false, session = null, catalog = null, nearest = {};
    let saved;
    try { saved = storage.getItem(KEY); } catch { saved = null; }
    const mode = () => !dev || !choices.includes(saved) ? "skip" : saved;
    function write(value) {
      saved = value;
      try { storage.setItem(KEY, value); } catch { /* the visit still holds its choice */ }
    }
    function update() { if (session) session.setMissing(mode(), dev ? catalog : null, nearest); }
    return {
      mode,
      warmAllowed() { return !!session && mode() === "view" && !hardware.saveData && !(hardware.coarse && !(hardware.cores >= 6)); },
      attach(s) { session = s; if (dev && s) update(); },
      library(text) {
        catalog = new Map(text.trimEnd().split("\n").filter(Boolean).map(line => {
          const [family, ...names] = line.split("\t");
          return [family, names];
        }));
        update();
      },
      distances(text) {
        nearest = Object.fromEntries(text.trimEnd().split("\n").filter(Boolean).map(line => {
          const [family, distance] = line.split("\t"); return [family, Number(distance)];
        }));
        if (session) session.setNearest(nearest);
      },
      nearby(text) {
        const lines = text.trimEnd().split("\n"), [width, height] = lines.shift().split("\t").map(Number);
        const candidates = lines.filter(Boolean).map(line => {
          const [family, name, x, y] = line.split("\t");
          return { family, name, x: Number(x), y: Number(y), motion: false };
        });
        if (session) session.setNearby(candidates, width, height);
      },
      status(enabled, pick, out) {
        const before = mode(), wasEnabled = dev;
        dev = enabled;
        if (dev && choices[pick]) write(choices[pick]);
        if (before !== mode() || wasEnabled !== dev) update();
        if (out) {
          const progress = session ? session.missingProgress() : [0, 0, 0];
          out.set([choices.indexOf(mode()), ...progress]);
        }
        return choices.indexOf(mode());
      },
      register(io, self) {
        var e = io.env, mem = function() { return globalThis.wasm_memory.buffer; };
        var str = function (p, n) { return new TextDecoder().decode(new Uint8Array(mem(), p, n)); };
        e.loopy_live_state = self.state;
        e.loopy_live_set = self.set;
        e.loopy_live_drop = (p, n) => {
          if (!p) return self.drop();
          var keys = str(p, n).split("\n").filter(Boolean);
          self.keep(keys);
        };
        e.loopy_live_ask = function (fp, fl, np, nl, dd) { self.ask(str(fp, fl), str(np, nl), dd); };
        e.loopy_live_take = function (dst, len) {
          var b = self.next();
          if (!b) return 0;
          if (b.length > len) return -b.length;
          new Uint8Array(mem(), dst, b.length).set(b); self.taken();
          return b.length;
        };
        e.loopy_live_stats = function (dst) {
          var dv = new DataView(mem()), a = self.stats(), i = 0;
          for (; i < a.length; i++) dv.setUint32(dst + 4 * i, a[i] >>> 0, true);
        };
        e.loopy_live_clear = function() { self.clear().catch(function() {}); };
        e.loopy_live_download = self.download;
        e.loopy_missing_art = (dev, pick, dst) => self.missing.status(!!dev, pick, dst ? new Uint32Array(mem(), dst, 4) : null);
        e.loopy_missing_library = (p, n) => self.missing.library(str(p, n));
        e.loopy_missing_distances = (p, n) => self.missing.distances(str(p, n));
        e.loopy_missing_nearby = (p, n) => self.missing.nearby(str(p, n));
        e.loopy_missing_warm_allowed = () => +self.missing.warmAllowed();
      },
    };
  }
  const api = { create };
  if (typeof module !== "undefined") module.exports = api;
  root.LoopyMissing = api;
})(typeof window !== "undefined" ? window : globalThis);
