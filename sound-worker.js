// The music's render worker (phone speed Task 9): instantiates the synth_worker.wasm module the page compiled once, then
// renders what it is sent, one job at a time, in the order sent. A job is the bytes `synth::Job::encode` wrote; the answer
// is that clip's 44.1 kHz WAV, the same bytes the game's frame renders, sent back as a transferred ArrayBuffer so nothing is
// copied twice. `makeHandler` is the whole worker with its module and its way to reply passed in, so node tests drive it
// with stand-ins (web/sound-worker.test.mjs).

/** The wasm's C ABI as functions (`crates/synth-worker/src/lib.rs`): a job goes in at a pointer, the WAV comes back at one. */
export async function instantiateSynth(module) {
  const { exports: x } = await WebAssembly.instantiate(module, {});
  return {
    /** The job's WAV as bytes in a fresh buffer, or null for a job the module refuses. */
    render: (job) => {
      const p = x.sw_alloc(job.length);
      new Uint8Array(x.memory.buffer, p, job.length).set(job);
      try {
        const out = x.sw_render(p, job.length);
        if (out === 0) return null;
        const wav = new Uint8Array(x.memory.buffer, out, x.sw_len()).slice();
        x.sw_done();
        return wav;
      } finally {
        x.sw_free(p, job.length);
      }
    },
  };
}

/**
 * A message is `{kind: "init", module}` once, then `{kind: "render", id, job}` for each ask. Each is answered in turn, so a
 * render that arrives while the module is still starting waits for it: `ready`, then `rendered` (`id`, the `wav` buffer,
 * `ms`), or `failed` (`id`) for a job the module refuses, or `error` (`id`, `message`) for anything that threw.
 */
export function makeHandler({ instantiate, post, now = () => performance.now() }) {
  let synth = null;
  let chain = Promise.resolve();
  const run = async (m) => {
    try {
      if (m.kind === "init") {
        const t = now();
        synth = await instantiate(m.module);
        post({ kind: "ready", ms: now() - t });
      } else if (m.kind === "render") {
        const t = now();
        const wav = synth ? synth.render(m.job) : null;
        if (!wav) post({ kind: "failed", id: m.id });
        else post({ kind: "rendered", id: m.id, wav: wav.buffer, ms: now() - t }, [wav.buffer]);
      }
    } catch (e) {
      post({ kind: "error", id: m.id, message: String((e && e.message) || e) });
    }
  };
  return (m) => (chain = chain.then(() => run(m)));
}

if (typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope) {
  const handle = makeHandler({ instantiate: instantiateSynth, post: (m, t) => self.postMessage(m, t || []) });
  self.onmessage = (e) => handle(e.data);
}
