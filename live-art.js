// Live art loads on demand. A test holds this file under 8 KiB. state(): density, 0 off, -1 stopped.
(function (root) {
  "use strict";
  var KEY = "loopy_up_close", OLD = "loopy_live_drawing", FIELDS = 24;
  // Sharpest (3x) waits (decision 0074): false reads a saved 3 and ?art=3x as 2. A test holds this to art/live.rs's SHARPEST_ART.
  var SHARPEST = false;
  function level(s, on) { return s === "2" || (s === "3" && on) ? +s : s === "3" ? 2 : 0; }
  function decide(i) {
    var q = /[?&]art=([^&#]*)/.exec(i.query || ""), art = q ? q[1] : "", on = i.sharpest === undefined ? SHARPEST : i.sharpest;
    function r(n, save) { return { density: n, save: save }; }
    if (art === "baked") return r(0, "off");
    if (i.blocked) return r(0, null);
    if (art === "2x" || art === "3x") { var n = on ? +art[0] : 2; return r(n, "" + n); }
    return r(level(i.saved, on), i.saved === "3" && !on ? "2" : null);
  }
  function create(env) {
    var missing = (root.LoopyMissing || require("./live-art-missing.js")).create(env.storage, env.hardware);
    var st = env.storage, v = env.version || "", log = env.log || function() {}, gen = 0, cur = null, lib = null, loading = null, storeP = null;
    var asks = [], stopped = false, mod = null, ro = null, lazy = null, dls = 0, kept = null;
    function rd(k) { try { return st.getItem(k); } catch { return null; } }
    function wr(k, x) { try { if (x === null) st.removeItem(k); else st.setItem(k, x); } catch {} }
    var ok = false;
    try { st.setItem(OLD + "_p", "1"); st.removeItem(OLD + "_p"); ok = true; } catch {}
    var on = env.sharpest === undefined ? SHARPEST : env.sharpest;
    var d = decide({ query: env.query, saved: rd(KEY), blocked: !ok, sharpest: on });
    if (d.save !== null) wr(KEY, d.save);
    wr(OLD, null);
    var density = d.density;
    function fail(e) { stopped = true; teardown(); log("Live art stopped for this visit: " + ((e && e.message) || e)); }
    function openStore(S) { return storeP || (storeP = S.openStore(env.indexedDB).then((x) => (ro = x))); }
    function store() { return lazy || (lazy = env.importModule("live-art-store.js").then(openStore)); }
    function start() {
      var g = gen;
      return Promise.all([env.importModule("live-art-pool.js"), env.importModule("live-art-store.js"), mod || env.fetch("forge_live.wasm" + v).then(function (r) {
        if (!r.ok) throw new Error("forge_live.wasm " + r.status);
        return r.arrayBuffer();
      }).then(env.compile)]).then(function (m) {
        lib = m[0]; mod = m[2];
        if (g !== gen) return;
        var s = new lib.Session({ density: density, store: null, now: env.now, heap: env.heap, hardware: env.hardware, missing: missing.mode(), ...env.opts });
        var pool = new lib.Pool({ module: mod, count: lib.workerCount(env.hardware), makeWorker: env.makeWorker,
          onDrawn: s.hooks.onDrawn, onFailed: s.hooks.onFailed, onError: fail, now: env.now, fetch: env.fetch, version: v });
        s.attach(pool);
        return openStore(m[1]).then(function (stor) { s.store = stor; return s.begin(); }, function() { s.store = null; }).then(function() {
          if (g !== gen) { pool.close(); return; }
          cur = s;
          missing.attach(s);
          asks.splice(0).forEach(a => s.ask(...a));
        });
      }).catch(fail);
    }
    function touch() { if ((density || dls) && !cur && !loading && !stopped) loading = start(); }
    function teardown() { missing.attach(null); gen++; asks = []; if (cur) cur.stop(); cur = loading = null; }
    function set(n) {
      n = n === 3 && !on ? 2 : n === 2 || n === 3 ? n : 0;
      if (stopped) return;
      wr(KEY, n ? String(n) : "off"); density = n;
      if (!n) teardown(); else if (cur) { cur.density = n; cur.dropWaiting(); } else touch();
    }
    function drop() { asks = []; if (cur) cur.dropWaiting(); }
    function next() { var c = cur && cur.peek(); return c ? lib.encodeCopy(c) : null; }
    var self = {
      state: function() { touch(); return stopped ? -1 : density; }, set: set,
      ask: function (f, n, dd) {
        if (!density || stopped) return;
        touch(); if (cur) cur.ask(f, n, dd); else if (asks.length < 4096) asks.push([f, n, dd]);
      },
      missing: missing,
      keep: function (keys) {
        if (cur) cur.keep(keys);
        else {
          var early = new Map(asks.map(a => [a.join("\0"), a]));
          asks = keys.map(k => early.get(k)).filter(Boolean);
        }
      },
      drop: drop, next: next, taken: function() { cur.take(); },
      stats: function() {
        var a = cur ? cur.stats() : [density];
        while (a.length < FIELDS) a.push(0);
        if (!cur) {
          if (!lazy) store().catch(function() {});
          if (ro) ro.fill(a);
          for (var i = 18; kept && i < FIELDS; i++) a[i] = kept[i];
        }
        return a;
      },
      download: function (d) {
        if (stopped) return;
        dls++; touch();
        loading.then(function() { return cur && cur.download(d); }).catch(function() {}).then(function() {
          if (!--dls && !density && cur) { kept = cur.stats(); teardown(); }
        });
      },
      clear: function() { return store().then(s => s.clear()).then(() => { if (cur) { cur.forgetWarm(); cur.packsIn.clear(); cur.startShelf(); } }); },
      session: () => cur,
      loaded: function() { return loading; },
      register: function (io) {
        missing.register(io, self);

      }
    };
    return self;
  }
  var api = { decide: decide, create: create, KEY: KEY, SHARPEST: SHARPEST };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root.document && root.miniquad_add_plugin) {
    var v = (/\?[^#]*/.exec(root.document.currentScript.src) || [""])[0];
    var url = (n) => new URL(n + v, root.document.baseURI).href;
    var imp = new Function("u", "return import(u)");
    var store = null;
    try { store = root.localStorage; } catch {}
    var mq = (q) => !!root.matchMedia && root.matchMedia(q).matches;
    var live = create({
      query: root.location.search, storage: store, version: v, indexedDB: root.indexedDB,
      hardware: { coarse: mq("(pointer: coarse)"), width: root.innerWidth, height: root.innerHeight, cores: root.navigator.hardwareConcurrency,
        get saveData() { return !!(root.navigator.connection && root.navigator.connection.saveData); } },
      now: () => root.performance.now(),
      heap: function() { return (root.performance.memory || {}).usedJSHeapSize || 0; },
      fetch: function (u) { return root.fetch(new URL(u, root.document.baseURI).href); },
      compile: function (b) { return root.WebAssembly.compile(b); },
      importModule: function (n) { return imp(url(n)); },
      makeWorker: function() { return new root.Worker(url("live-art-worker.js"), { type: "module" }); },
      log: function (s) { root.console.warn(s); }
    });
    root.loopy_live_art = live;
    root.addEventListener("load", live.state);
    root.miniquad_add_plugin({ register_plugin: live.register, name: "loopy_live_art", version: 1 });
  }
})(typeof window !== "undefined" ? window : globalThis);
