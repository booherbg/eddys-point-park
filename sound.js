// The page's side of the music worker (phone speed Task 9): a miniquad plugin that gives the game's wasm a way to ask a Web
// Worker (web/sound-worker.js) for a clip's WAV without the samples ever entering the game's memory. The game asks with a
// job's bytes and a number (`loopy_sound_ask`) and polls for answers (`loopy_sound_poll`); an answer is a handle to the WAV
// held here until the game's mixer takes it (`window.loopy_sound.take`, called by the audio code in mq_js_bundle.js to decode
// it) or lets it go (`loopy_sound_release`). `create` takes the page's things as `env`, so node tests drive it with stand-ins
// (web/sound-worker.test.mjs).
(function (root) {
  "use strict";
  function create(env) {
    var log = env.log || function () {};
    var worker = null, ready = false, dead = "", started = 0;
    var gen = 0, early = [], answers = [], held = new Map(), nextHandle = 1;
    function fail(why) { if (!dead) { dead = String(why); log("sound: worker failed: " + dead); } }
    function send(m) { try { worker.postMessage(m); } catch (e) { fail(e); } }
    function start() {
      if (started) return started;
      started = 1;
      var g = gen;
      try {
        env.fetchModule().then(function (module) {
          if (g !== gen) return; // stopped while the module was loading
          worker = env.makeWorker();
          worker.onmessage = function (e) {
            var m = e.data;
            if (m.kind === "ready") {
              ready = true;
              early.splice(0).forEach(send);
            } else if (m.kind === "rendered") {
              var h = nextHandle++;
              held.set(h, m.wav);
              answers.push({ id: m.id, handle: h, bytes: m.wav.byteLength, ms: m.ms });
            } else if (m.kind === "failed" || m.kind === "error") {
              fail("a job failed (" + (m.message || "refused") + ")");
            }
          };
          worker.onerror = function (e) { fail((e && e.message) || "the worker threw"); };
          send({ kind: "init", module: module });
        }).catch(fail);
      } catch (e) { fail(e); started = 1; }
      return started;
    }
    var self = {
      start: start,
      /** Ask for the job's WAV (`bytes`, a Uint8Array); the answer carries `id`. */
      ask: function (id, bytes) {
        var m = { kind: "render", id: id, job: bytes };
        if (dead) return;
        if (ready) send(m); else early.push(m);
      },
      /** The next answer as [id, handle, bytes, ms], null when none is in; or "dead" once the worker has stopped for good. */
      poll: function () {
        if (answers.length) { var a = answers.shift(); return [a.id, a.handle, a.bytes, Math.round(a.ms)]; }
        return dead ? "dead" : null;
      },
      /** The WAV's ArrayBuffer, handed over once (the mixer decodes it). */
      take: function (handle) { var b = held.get(handle); held.delete(handle); return b || null; },
      release: function (handle) { held.delete(handle); },
      /** A copy of the WAV's bytes, for `?sound=check`; the handle is kept. */
      peek: function (handle) { var b = held.get(handle); return b ? new Uint8Array(b) : null; },
      /** Ends the worker and lets every held buffer go (the game dropped its `Page`, or started a new one). */
      stop: function () {
        try { if (worker && worker.terminate) worker.terminate(); } catch (e) { /* already gone */ }
        gen++; worker = null; ready = false; started = 0; dead = ""; early.length = 0; answers.length = 0; held.clear();
      },
      held: function () { return held.size; },
      dead: function () { return dead; },
      register: function (io) {
        var e = io.env, mem = function () { return root.wasm_memory.buffer; };
        e.loopy_sound_start = function () { return self.start(); };
        e.loopy_sound_ask = function (id, p, n) { self.ask(id, new Uint8Array(mem(), p, n).slice()); };
        // Writes [id, handle, bytes, ms] at dst and returns 1; 0 for none yet; -1 once the worker is dead.
        e.loopy_sound_poll = function (dst) {
          var a = self.poll();
          if (a === null) return 0;
          if (a === "dead") return -1;
          new Uint32Array(mem(), dst, 4).set(a);
          return 1;
        };
        e.loopy_sound_release = function (h) { self.release(h); };
        e.loopy_sound_stop = function () { self.stop(); };
        // Copies the WAV into the game's memory at dst (len bytes), for the check alone; returns the bytes copied.
        e.loopy_sound_peek = function (h, dst, len) {
          var b = self.peek(h);
          if (!b) return 0;
          new Uint8Array(mem(), dst, len).set(b.subarray(0, len));
          return Math.min(b.length, len);
        };
      }
    };
    return self;
  }
  var api = { create: create };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root.document && root.miniquad_add_plugin) {
    var v = (/\?[^#]*/.exec(root.document.currentScript.src) || [""])[0];
    var url = function (n) { return new URL(n + v, root.document.baseURI).href; };
    var sound = create({
      fetchModule: function () {
        return root.fetch(url("synth_worker.wasm")).then(function (r) {
          if (!r.ok) throw new Error("synth_worker.wasm " + r.status);
          return r.arrayBuffer();
        }).then(function (b) { return root.WebAssembly.compile(b); });
      },
      makeWorker: function () { return new root.Worker(url("sound-worker.js"), { type: "module" }); },
      log: function (s) { root.console.warn(s); }
    });
    root.loopy_sound = sound;
    root.miniquad_add_plugin({ register_plugin: sound.register, name: "loopy_sound", version: 1 });
  }
})(typeof window !== "undefined" ? window : globalThis);
