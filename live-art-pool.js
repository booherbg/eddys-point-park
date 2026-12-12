// Live art's workers and its session (live sharp art Task 6; the demo's pool, trimmed). `Pool` deals jobs to drawing
// workers, each given the one compiled module. `Session` is one run of the row: it answers an ask from the store first,
// asks a worker only on a miss, keeps what landed in landing order, and counts for the Dev panel. No DOM at load, so
// node imports it for its tests; the page passes the real `Worker` factory. With Task 10b the pool also reads a density's
// pack index once and has a worker unpack a family's pack on demand (`pack`); a listed family's copies are keyed by its pack
// stamp, any other's by its art stamp (`stamp(family, density)`).
import { keyOf } from "./live-art-store.js?v=d5aa5650f0";
import { indexUrl, packUrl, parseIndex } from "./live-art-pack.js?v=d5aa5650f0";

export const LAPTOP_MAX = 7;
export const PHONE_MAX = 3;

/** A phone (design 4 and ruling 4): a coarse pointer and a short side under 700 CSS px. */
export function isPhone({ coarse, width, height }) {
  return !!coarse && Math.min(width, height) < 700;
}

/** Three workers on a phone; elsewhere the cores minus one (the game keeps one), at most seven. A made-up core count is never trusted past the cap. */
export function workerCount({ coarse, width, height, cores }) {
  const spare = Math.max(1, (Number.isFinite(cores) ? cores : 1) - 1);
  return Math.min(isPhone({ coarse, width, height }) ? PHONE_MAX : LAPTOP_MAX, spare);
}

const jobKey = ({ family, name, density }) => [family, name, density].join("\0");

// Insert after jobs of equal priority so ties preserve request order. The ordinary
// ascending stream takes one comparison and appends directly.
function insertByOrder(queue, job) {
  const rank = job.order ?? Infinity;
  if (!queue.length || (queue.at(-1).order ?? Infinity) <= rank) {
    queue.push(job);
    return;
  }
  let lo = 0, hi = queue.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((queue[mid].order ?? Infinity) <= rank) lo = mid + 1;
    else hi = mid;
  }
  queue.splice(lo, 0, job);
}

const LATE = Symbol("lookup timed out");
async function lookupByDeadline(read) {
  let timer;
  try {
    return await Promise.race([read, new Promise(resolve => { timer = setTimeout(() => resolve(LATE), 2000); })]);
  } finally {
    clearTimeout(timer);
  }
}

export class Pool {
  /**
   * `module`: the compiled forge_live module, posted to each worker once. `makeWorker(id)`: a worker that follows
   * `live-art-worker.js`. `onDrawn(m)`, `onFailed(m)`: a drawn copy, or a name the family has not. `onError(e)`: a worker
   * that failed to start or threw (the session stops for the visit). `onBusy()`: a job is about to go out (the page keeps no mark of it now).
   * `fetch(url)` and `version` ("?v=<build>" or "") are the page's, for the pack index; without a `fetch` no family is listed.
   */
  constructor({ module, count, makeWorker, onDrawn, onFailed, onError, onBusy, now = () => performance.now(), fetch = null, version = "" }) {
    this.queue = [];
    this.packQueue = [];
    this.fetch = fetch;
    this.version = version;
    this.indexes = new Map();
    this.listed = new Map();
    this.families = 0;
    this.slots = new Map();
    this.idle = [];
    this.stats = { drawn: 0, ms: 0, failed: 0, packed: 0, packFailed: 0 };
    this.stamps = new Map();
    this.tokens = new Map();
    this.nextToken = 0;
    this.onDrawn = onDrawn || (() => {});
    this.onFailed = onFailed || (() => {});
    this.onError = onError || (() => {});
    this.onBusy = onBusy || (() => {});
    this.now = now;
    this.module = module;
    this.makeWorker = makeWorker;
    this.pumping = false;
    this.lookupLimit = Infinity;
    this.closed = false;
    this.warmActive = false;
    for (let id = 0; id < count; id++) {
      const slot = { id, w: null, job: null, ready: false, held: new Set(), memory: 0 };
      this.slots.set(id, slot);
      this.#start(slot);
    }
  }

  #start(slot) {
    const w = this.makeWorker(slot.id);
    slot.w = w;
    w.onmessage = e => { if (slot.w === w) this.#message(slot, e.data); };
    w.onerror = e => { if (slot.w === w) this.#fail(e); };
    w.postMessage({ kind: "init", id: slot.id, module: this.module });
  }

  get size() { return this.slots.size; }
  get waiting() { return this.queue.length; }
  get busy() { let n = 0; for (const s of this.slots.values()) if (s.job) n++; return n; }
  get foregroundBusy() {
    return !!this.packQueue.length || this.queue.some(job => !job.warm) || [...this.slots.values()].some(slot => slot.job && !slot.job.warm);
  }
  /** The workers' wasm memory, summed from each one's last reply. */
  get memory() { let n = 0; for (const s of this.slots.values()) n += s.memory; return n; }

  /** Packs waiting for a worker, and packs being unpacked. */
  get packing() { let n = this.packQueue.length; for (const s of this.slots.values()) if (s.job && s.job.kind === "pack") n++; return n; }

  /**
   * The pack index of a density, read once: a Map from family to `{ stamp, records, bytes }`. A 404, a failure or no fetch
   * is an empty Map (every family draws live, and nothing is said). Resolves; never rejects.
   */
  index(density) {
    if (!this.indexes.has(density)) {
      this.indexes.set(density, (async () => {
        let map = new Map();
        try {
          const r = this.fetch && (await this.fetch(indexUrl(density, this.version)));
          if (r && r.ok) map = parseIndex(new TextDecoder().decode(await r.arrayBuffer()));
        } catch {
          // No index: every family draws live.
        }
        this.listed.set(density, map);
        return map;
      })());
    }
    return this.indexes.get(density);
  }

  /** The stamp that keys the family's copies at `density`: its pack stamp where the density's index lists it, else its art stamp (16 hex digits, "" for an unknown family). Without a density, always the art stamp. */
  async stamp(family, density) {
    if (density) {
      const listed = (await this.index(density)).get(family);
      if (listed) return listed.stamp;
    }
    return this.#art(family);
  }

  /** The family's art stamp, asked of a worker once and kept. */
  #art(family) {
    if (this.stamps.has(family)) return this.stamps.get(family);
    const p = new Promise((ok, no) => {
      const token = this.nextToken++;
      this.tokens.set(token, { ok, no, family });
      this.#sendStamp(token);
    });
    this.stamps.set(family, p);
    return p;
  }

  #sendStamp(token) {
    const t = this.tokens.get(token);
    if (!t || this.closed) return;
    const slot = [...this.slots.values()].find(s => s.ready);
    if (!slot) { setTimeout(() => this.#sendStamp(token), 5); return; }
    t.slot = slot.id;
    slot.w.postMessage({ kind: "stamp", token, family: t.family });
  }

  /** Queues a job `{ family, name, density }`. */
  request(job) {
    if (this.closed) return;
    insertByOrder(this.queue, job);
    this.#schedule();
  }

  /** Render a shelf copy after every outstanding view ask. The result goes straight to the store. */
  drawBackground(job) {
    return new Promise((resolve) => {
      if (this.closed) return resolve(null);
      this.request({ ...job, order: Infinity, background: resolve });
    });
  }

  drawWarm(job) {
    return new Promise(resolve => {
      if (this.closed) return resolve(null);
      this.warmActive = true;
      this.request({ ...job, order: Infinity, warm: true, background: result => { this.warmActive = false; resolve(result); } });
    });
  }

  /** A view ask interrupts even the one-worker case; a fresh worker takes the view job. */
  cancelWarm() {
    if (!this.warmActive) return;
    this.queue = this.queue.filter(job => { if (!job.warm) return true; job.background(null); return false; });
    for (const slot of this.slots.values()) {
      if (!slot.job?.warm) continue;
      const job = slot.job;
      slot.job = null; slot.ready = false; slot.held.clear(); slot.memory = 0;
      slot.w.terminate(); job.background(null);
      if (!this.closed) this.#start(slot);
      for (const [token, pending] of this.tokens) if (pending.slot === slot.id) this.#sendStamp(token);
    }
    this.#schedule();
  }

  /**
   * Has a worker fetch and unpack one pack `{ family, density, stamp, records, bytes, url }` into the store. Resolves with
   * the record count; rejects when the pack fails (a sentence) or the pool stops. A view change never drops a pack.
   */
  pack(job) {
    return new Promise((ok, no) => {
      if (this.closed) return no(new Error("live art stopped"));
      insertByOrder(this.packQueue, { kind: "pack", order: Infinity, ...job, ok, no });
      this.#schedule();
    });
  }

  /** A waiting store read may still turn into a higher-priority draw or a pack. */
  waitForLookup(order) {
    this.lookupLimit = order;
    this.#schedule();
  }

  #schedule() {
    if (this.pumping) return;
    this.pumping = true;
    queueMicrotask(() => { this.pumping = false; this.#pump(); });
  }

  /** Deal the head job to a warm idle worker when possible. Never jump to another family to reuse a worker. */
  #pump() {
    if (this.closed) return;
    const idle = [...this.slots.values()].filter(s => s.ready && !s.job);
    while (idle.length && (this.queue.length || this.packQueue.length)) {
      const draw = this.queue[0], pack = this.packQueue[0];
      const packing = pack && (!draw || pack.order <= (draw.order ?? Infinity));
      if (((packing ? pack : draw).order ?? Infinity) > this.lookupLimit) break;
      const job = packing ? this.packQueue.shift() : this.queue.shift();
      const warm = idle.findIndex(s => s.held.has(job.family));
      const [slot] = idle.splice(Math.max(0, warm), 1);
      slot.job = job;
      this.onBusy();
      if (packing) {
        slot.w.postMessage({ kind: "pack", id: slot.id, family: job.family, density: job.density, stamp: job.stamp, records: job.records, bytes: job.bytes, url: job.url });
      } else {
        slot.held.add(job.family);
        slot.w.postMessage({ kind: "draw", id: slot.id, family: job.family, name: job.name, density: job.density });
      }
    }
  }

  #fail(e) {
    if (this.closed) return;
    this.onError(e instanceof Error ? e : new Error(String((e && e.message) || e)));
  }

  #message(slot, m) {
    if (this.closed) return;
    if (m.kind === "ready") {
      slot.ready = true;
      if (m.families) this.families = m.families;
    } else if (m.kind === "packed" || m.kind === "packfailed") {
      const job = slot.job;
      slot.job = null;
      if (m.kind === "packed") this.stats.packed++;
      else this.stats.packFailed++;
      if (job && job.kind === "pack") (m.kind === "packed" ? job.ok(m.count) : job.no(new Error(m.message)));
    } else if (m.kind === "stamp") {
      const t = this.tokens.get(m.token);
      this.tokens.delete(m.token);
      if (t) t.ok(m.stamp);
    } else if (m.kind === "drew") {
      const background = slot.job?.background;
      slot.job = null;
      slot.memory = m.memory || slot.memory;
      this.stats.drawn++;
      this.stats.ms += m.ms || 0;
      if (background) background(m); else this.onDrawn(m);
    } else if (m.kind === "failed") {
      const background = slot.job?.background;
      slot.job = null;
      this.stats.failed++;
      if (background) background(null); else this.onFailed(m);
    } else if (m.kind === "error") {
      this.#fail(new Error(m.message));
      return;
    }
    this.#schedule();
  }

  /** Ends every worker. Nothing more lands, and a stamp still asked for rejects. */
  close() {
    this.closed = true;
    for (const job of this.queue) job.background?.(null);
    for (const slot of this.slots.values()) slot.job?.background?.(null);
    this.queue = [];
    const stopped = new Error("live art stopped");
    for (const j of this.packQueue.splice(0)) j.no(stopped);
    for (const s of this.slots.values()) if (s.job && s.job.kind === "pack") s.job.no(stopped);
    for (const s of this.slots.values()) s.w.terminate();
    for (const t of this.tokens.values()) t.no(new Error("live art stopped"));
    this.tokens.clear();
  }
}

/** The stats block's fields, in order, each a little-endian u32 (`Session.stats`). */
export const STATS = ["density", "hits", "misses", "entries2", "bytes2", "entries3", "bytes3", "asked", "landed", "waiting", "busy", "workers", "waitMs", "workerMs", "workerMemory", "jsHeap", "failed", "unclaimed", "listed2", "listed3", "families", "packs", "in2", "in3"];
/** `packs` is a bit set: 1 and 2 say the 2x and 3x indexes are read, 4 and 8 that a download of that density is running. `in2` and `in3` count the listed families whose pack is in the store, once a download of that density has looked (Settings' "Sharp art: 58 of 61"). */
export const PACK_BITS = { known2: 1, known3: 2, loading2: 4, loading3: 8 };

/** The browser's "keep this site's storage" ask, where it has one. */
function askToPersist() {
  const s = globalThis.navigator && globalThis.navigator.storage;
  return s && s.persist ? s.persist() : Promise.resolve(false);
}

/** At most one nearby still is drawn at a time after two seconds with no view or pool work. */
export class WarmUp {
  constructor({ pool, hardware, now = () => performance.now(), draw, schedule = (fn, ms) => globalThis.setTimeout(fn, ms), cancel = id => globalThis.clearTimeout(id) }) {
    Object.assign(this, { pool, hardware, now, draw, schedule, cancel });
    this.since = now(); this.timer = null; this.jobs = []; this.done = new Set(); this.generation = 0; this.running = false;
  }
  #key(job) { return `${job.family}\u0000${job.name}\u0000${job.density}`; }
  update(candidates, width, height, density) {
    const signature = JSON.stringify([candidates, width, height, density]);
    if (signature === this.signature) {
      if (this.timer === null && !this.running && this.jobs.length) { this.since = this.now(); this.#arm(); }
      return;
    }
    // The park can change this list every second even when the camera is still. A real view
    // change reaches activity() through keep(), so refreshing candidates must not reset idle.
    this.signature = signature;
    const current = this.current && this.#key(this.current);
    this.jobs = candidates.filter(c => !c.motion && c.x >= -width && c.x <= 2 * width && c.y >= -height && c.y <= 2 * height)
      .sort((a, b) => ((a.x - width / 2) ** 2 + (a.y - height / 2) ** 2) - ((b.x - width / 2) ** 2 + (b.y - height / 2) ** 2))
      .map(c => ({ ...c, density })).filter(job => !this.done.has(this.#key(job)) && this.#key(job) !== current);
    this.#arm();
  }
  activity() {
    this.generation++;
    this.done.clear();
    if (this.current) { this.jobs.unshift(this.current); this.current = null; }
    this.pool.cancelWarm?.(); this.since = this.now(); this.#arm();
  }
  #arm() {
    if (this.timer !== null) this.cancel(this.timer);
    this.timer = null;
    if (this.stopped || (!this.jobs.length && !this.running) || this.hardware.saveData || (this.hardware.coarse && !(this.hardware.cores >= 6))) return;
    const delay = !this.running && this.now() - this.since >= 2000 ? 20 : 250;
    this.timer = this.schedule(() => this.#tick(), delay);
  }
  #tick() {
    this.timer = null;
    if (this.stopped) return;
    if (this.hardware.saveData || (this.hardware.coarse && !(this.hardware.cores >= 6))) {
      if (this.running) {
        this.generation++;
        if (this.current) { this.jobs.unshift(this.current); this.current = null; }
        this.pool.cancelWarm?.();
      }
      this.since = this.now(); return;
    }
    const busy = this.isBusy?.() || (this.pool.foregroundBusy ?? (this.pool.busy || this.pool.waiting || this.pool.packing));
    if (busy) this.since = this.now();
    else if (!this.running && this.now() - this.since >= 2000) {
      const job = this.jobs.shift(), generation = this.generation;
      this.running = true; this.current = job;
      Promise.resolve(this.draw(job, () => !this.stopped && this.generation === generation))
        .then(() => { if (!this.stopped && this.generation === generation) this.done.add(this.#key(job)); })
        .catch(() => {}).finally(() => {
          this.running = false; this.current = null; this.#arm();
        });
      this.#arm();
      return;
    }
    this.#arm();
  }
  stop() { this.stopped = true; this.generation++; if (this.timer !== null) this.cancel(this.timer); this.pool.cancelWarm?.(); }
}

export class Session {
  /**
   * `density`: 2 or 3. `store`: a `Store` (or null when the browser gave none: every ask then goes to a worker and is not
   * kept). `pool`: a `Pool` made with this session's `onDrawn` and `onFailed` (`session.hooks`). `heap()`: bytes of the
   * page's JS heap, or 0 where the browser gives none. `persist()` asks the browser to keep the store (the first opt-in,
   * live sharp art Task 11c). `missing`: "skip" (a family no pack has draws 1x and is never asked of a worker, ruling 10)
   * or "view" / "all" (the Dev row draws live in view or across the library). `background`: whether opening at a density brings every pack
   * the index lists (Settings' opt-in, the page's default); the tests of the ask path alone turn it off.
   */
  constructor({ density, store, now = () => performance.now(), heap = () => 0, persist = askToPersist, missing = "skip", background = true, hardware = {}, warmTimers = {} }) {
    this._density = density;
    this.persist = persist;
    this.missing = missing;
    this.catalog = null;
    this.nearest = {};
    this.viewFamilies = new Set();
    this.shelfRun = null;
    this.backgroundCopies = new Map();
    this.fetchAll = background;
    this.optedIn = false;
    this.background = Promise.resolve();
    this.store = store;
    this.now = now;
    this.heap = heap;
    this.pool = null;
    this.pending = new Set();
    this.lookups = new Map();
    this.sortingLookups = false;
    this.nextOrder = 0;
    this.viewOrder = new Map();
    this.awaitingPack = new Map();
    this.failed = new Set();
    this.readies = new Map();
    this.packLoads = new Map();
    this.downloads = new Set();
    this.packsIn = new Map();
    this.landed = [];
    this.writes = [];
    this.n = { hits: 0, misses: 0, asked: 0, landed: 0, packs: 0 };
    this.badPacks = new Set();
    this.since = null;
    this.last = 0;
    this.stopped = false;
    this.hardware = hardware;
    this.warmTimers = warmTimers;
    this.hooks = {
      onDrawn: (m) => this.#drawn(m),
      onFailed: (m) => this.#unfound(m.family, m.name, m.density),
    };
  }

  attach(pool) {
    this.pool = pool;
    this.warm = new WarmUp({ pool, hardware: this.hardware, now: this.now, ...this.warmTimers,
      draw: (job, valid) => this.#warmCopy(job, valid) });
    this.warm.isBusy = () => this.pending.size > 0 || this.lookups.size > 0 || this.awaitingPack.size > 0;
  }

  setNearby(candidates, width, height) {
    if (this.missing !== "view" || !this.store || !this.density) return;
    this.warm.update(candidates, width, height, this.density);
  }

  forgetWarm() {
    if (!this.warm) return;
    this.warm.activity();
    this.warm.signature = null;
  }

  async #warmCopy(job, valid) {
    const { family, name, density } = job;
    const index = await this.ready(density);
    if (!valid() || index.has(family)) return;
    const stamp = await this.pool.stamp(family, density);
    if (!valid() || !stamp) return;
    const key = keyOf({ family, stamp, density, name });
    if (await this.store.get(key) || !valid()) return;
    const copy = await this.pool.drawWarm({ family, name, density });
    if (copy && valid()) await this.store.put(key, { frg: copy.frg, mask: copy.mask || null });
  }

  /** The density the session draws (2 or 3). A change from Settings' Art up close brings that density's packs. */
  get density() { return this._density; }
  set density(n) {
    const changed = n !== this._density;
    this._density = n;
    if (changed) {
      this.warm?.activity();
      if (this.warm) this.warm.signature = null;
      this.startShelf();
    }
    if (n && this.pool) this.#optIn();
  }

  #id(family, name, density) { return `${family}\u0000${name}\u0000${density}`; }

  /** The page's ask: a copy of `name` in `family` at `density`. A name already asked (or found missing) is not asked twice. */
  ask(family, name, density) {
    this.viewFamilies.add(family);
    const id = this.#id(family, name, density);
    if (this.stopped || this.pending.has(id) || this.failed.has(id)) return;
    this.warm?.activity();
    this.pending.add(id);
    this.n.asked++;
    if (this.since === null) this.since = this.now();
    const order = this.viewOrder.get(id) ?? this.nextOrder++;
    const job = { family, name, density, order };
    this.lookups.set(id, job);
    if (this.viewOrder.delete(id) && !this.sortingLookups) {
      this.sortingLookups = true;
      this.pool.waitForLookup(-Infinity);
      // All of this frame's asks arrive in the same turn.
      queueMicrotask(() => {
        this.sortingLookups = false;
        if (this.stopped) return;
        this.lookups = new Map([...this.lookups].sort((a, b) => a[1].order - b[1].order));
        this.#dispatch();
      });
    } else if (!this.sortingLookups) {
      this.pool.waitForLookup(this.lookups.values().next().value.order);
    }
    this.writes.push(this.#lookup(job, id));
  }

  /**
   * The density's pack index, once its stale entries are purged (a family whose pack stamp or art stamp moved loses its
   * old copies at this density; everything else stays). Resolves with the index; never rejects.
   */
  ready(density) {
    if (!this.readies.has(density)) {
      this.readies.set(density, (async () => {
        const index = await this.pool.index(density);
        if (this.store) {
          try {
            await this.store.purgeStale(async (f, d) => (await this.pool.stamp(f, d)) || null, density);
          } catch {
            // A store that cannot be purged keeps what it has; the keys still say what is current.
          }
        }
        return index;
      })());
    }
    return this.readies.get(density);
  }

  /** Starts the density's index and purge now (the page calls it once the store is open), and the opt-in's download. */
  begin() {
    if (!this.density) return Promise.resolve();
    const r = this.ready(this.density);
    this.#optIn();
    return r;
  }

  /**
   * Settings' Art up close (live sharp art Task 11c, ruling 11): Sharp brings every 2x pack the index lists, Sharpest
   * the 3x packs and then the 2x (the densest copy that divides the scale draws, design 6), in the background while she
   * plays. The first opt-in of a visit asks the browser to keep the store.
   */
  #optIn() {
    if (this.stopped || !this.store || !this.fetchAll) return;
    if (!this.optedIn) {
      this.optedIn = true;
      try { Promise.resolve(this.persist()).catch(() => {}); } catch { /* a browser with no persist keeps the store as it can */ }
    }
    const densities = this.density === 3 ? [3, 2] : [2];
    this.background = this.background.then(async () => {
      for (const d of densities) if (!this.stopped) await this.download(d);
    });
    this.writes.push(this.background);
  }

  /** How near the view a family is: the best rank of its asks waiting now, or Infinity for one the view does not show. */
  #viewRank(family, density) {
    let best = Infinity;
    const look = (id, order) => {
      const [f, , d] = id.split("\u0000");
      if (f === family && +d === density && order < best) best = order;
    };
    for (const [id, order] of this.viewOrder) look(id, order);
    for (const [id, job] of this.lookups) look(id, job.order);
    for (const [id, job] of this.awaitingPack) look(id, job.order);
    return best;
  }

  // Read the store in parallel, then dispatch misses in view order even if a later read resolves first.
  async #lookup(job, id) {
    const { family, name, density } = job;
    try {
      const result = await lookupByDeadline((async () => {
        const index = await this.ready(density);
        const stamp = await this.pool.stamp(family, density);
        const key = keyOf({ family, stamp, density, name });
        const hit = stamp && this.store && await this.store.get(key);
        return { stamp, key, hit, listed: index.get(family) };
      })());
      if (result === LATE) job.timedOut = true;
      else Object.assign(job, result);
    } catch {
      job.error = true;
    }
    if (this.lookups.get(id) === job) {
      job.ready = true;
      this.#dispatch();
    }
  }

  #dispatch() {
    if (this.sortingLookups || this.stopped) return;
    for (const [id, job] of this.lookups) {
      if (!job.ready) break;
      this.lookups.delete(id);
      if (job.error) this.pending.delete(id);
      else this.writes.push(this.#deliver(job));
    }
    this.pool.waitForLookup(this.lookups.values().next().value?.order ?? Infinity);
  }

  async #deliver(job) {
    const { family, name, density, listed, key } = job;
    if (job.timedOut) {
      if (!shouldAsk(this.missing, { packed: (await this.pool.index(density)).has(family), stored: false })) {
        return this.#unfound(family, name, density);
      }
      this.n.misses++;
      this.pool.request(job);
      return;
    }
    if (!job.stamp) return this.#unfound(family, name, density);
    let hit = job.hit;
    try {
      if (!hit && listed && this.store && !this.badPacks.has(this.#packId(family, density))) {
        const id = jobKey(job);
        this.awaitingPack.set(id, job);
        const packed = await this.#pack(family, density, listed, job.order);
        if (this.awaitingPack.get(id) !== job || this.stopped) return;
        if (packed) {
          hit = await lookupByDeadline(this.store.get(key));
          if (hit === LATE) { hit = null; job.timedOut = true; }
          if (this.awaitingPack.get(id) !== job || this.stopped) return;
        }
        this.awaitingPack.delete(id);
        if (packed && !hit && !job.timedOut) return this.#unfound(family, name, density);
      }
      if (this.stopped || !this.pending.has(jobKey(job))) return;
      if (hit) {
        this.n.hits++;
        this.#land(family, name, density, hit.frg, hit.mask || null);
      } else if (!shouldAsk(this.missing, { packed: !!listed, stored: false })) {
        // A family no pack has, or whose pack failed this visit, draws 1x and is never drawn live (ruling 10).
        this.#unfound(family, name, density);
      } else {
        this.n.misses++;
        const drawing = this.backgroundCopies.get(jobKey(job));
        if (drawing) {
          const copy = await drawing;
          if (!this.pending.has(jobKey(job))) return;
          if (copy) this.#land(family, name, density, copy.frg, copy.mask);
          else this.#unfound(family, name, density);
        } else this.pool.request(job);
      }
    } catch {
      this.pending.delete(jobKey(job));
    }
  }

  #packId(family, density) { return `${family}\u0000${density}`; }

  /** One family's pack into the store, once however many asks wait on it. Resolves true when its records are in, false when the pack failed (those asks then draw live under the same key). */
  #pack(family, density, entry, order = Infinity) {
    const id = this.#packId(family, density);
    const live = this.packLoads.get(id);
    if (live && live.epoch === this.store.epoch) return live.done;
    const done = this.pool
      .pack({ family, density, order, stamp: entry.stamp, records: entry.records, bytes: entry.bytes, url: packUrl(density, family, entry.stamp) })
      .then(
        async () => { await this.store.refresh(); this.n.packs++; this.packsIn.get(density)?.add(family); return true; },
        () => { this.badPacks.add(id); return false; },
      );
    this.packLoads.set(id, { epoch: this.store.epoch, done });
    this.writes.push(done);
    return done;
  }

  /**
   * Every family the density's index lists that the store does not hold whole, each fetched once, one pack at a time so
   * the view's own asks keep the other workers (Task 11c). The next pack is the family nearest the view, then the
   * smallest; a view miss in a listed family still jumps ahead on its own (`#pack` at its order). Resolves when they are
   * in; a failed pack stays 1x for the visit and is tried again at the next.
   */
  async download(density) {
    if (this.stopped || !this.store || this.downloads.has(density)) return;
    this.downloads.add(density);
    try {
      const index = await this.ready(density);
      const have = await this.store.counts();
      const whole = ([family, e]) => (have.get(`${family}\u0000${e.stamp}\u0000${density}`) || 0) >= e.records;
      this.packsIn.set(density, new Set([...index].filter(whole).map(([family]) => family)));
      const left = [...index].filter((e) => !whole(e));
      while (left.length && !this.stopped) {
        let at = 0;
        for (let i = 1; i < left.length; i++) {
          const [a, b] = [left[i], left[at]];
          const [ra, rb] = [this.#viewRank(a[0], density), this.#viewRank(b[0], density)];
          if (ra < rb || (ra === rb && (a[1].bytes || 0) < (b[1].bytes || 0))) at = i;
        }
        const [family, e] = left.splice(at, 1)[0];
        await this.#pack(family, density, e);
      }
      await this.store.refresh();
    } finally {
      this.downloads.delete(density);
    }
  }

  async #drawn(m) {
    this.#land(m.family, m.name, m.density, m.frg, m.mask || null);
    if (!this.store) return;
    try {
      const stamp = await this.pool.stamp(m.family, m.density);
      const w = this.store.put(keyOf({ family: m.family, stamp, density: m.density, name: m.name }), { frg: m.frg, mask: m.mask || null });
      this.writes.push(w.catch(() => {}));
      await w;
      const queue = this.shelfRun?.queue;
      if (this.missing === "view" && queue && queue.opts.sizes[m.family] > 0) {
        if (--queue.opts.sizes[m.family] === 0) queue.done(m.family);
      }
    } catch {
      // A store that throws costs a redraw next visit, nothing else.
    }
  }

  #unfound(family, name, density) {
    const id = this.#id(family, name, density);
    this.pending.delete(id);
    this.failed.add(id);
  }

  #land(family, name, density, frg, mask) {
    this.landed.push({ family, name, density, frg, mask });
    this.n.landed++;
    this.last = this.now();
  }

  /** The next landed copy `{ family, name, density, frg, mask }`, in landing order, or null. It may be asked for again. */
  take() {
    const c = this.landed.shift();
    if (c) this.pending.delete(this.#id(c.family, c.name, c.density));
    return c || null;
  }

  peek() { return this.landed[0] || null; }

  /** Keep pending work wanted by the new view, with its new priority. Already running work can finish. */
  keep(keys) {
    this.warm?.activity();
    const rank = new Map(keys.map((key, i) => [key, i]));
    this.viewFamilies = new Set(keys.map(key => key.split("\0")[0]));
    this.viewOrder = new Map(rank);
    this.reorderShelf();
    for (const [key, job] of this.awaitingPack) {
      if (rank.has(key)) job.order = rank.get(key);
      else { this.awaitingPack.delete(key); this.pending.delete(key); }
    }
    const remain = new Map();
    for (const key of keys) {
      const job = this.lookups.get(key);
      if (job) { job.order = rank.get(key); remain.set(key, job); }
    }
    for (const key of this.lookups.keys()) if (!rank.has(key)) this.pending.delete(key);
    this.lookups = remain;
    this.pool.queue = this.pool.queue.filter(job => {
      if (job.background) return true;
      const key = jobKey(job);
      if (rank.has(key)) { job.order = rank.get(key); return true; }
      this.pending.delete(key);
      return false;
    }).sort((a, b) => a.order - b.order);
    const families = new Map();
    for (const [key, i] of rank) {
      const [family, , density] = key.split("\0");
      const keyOfPack = this.#packId(family, density);
      if (!families.has(keyOfPack)) families.set(keyOfPack, i);
    }
    for (const pack of this.pool.packQueue) pack.order = families.get(this.#packId(pack.family, pack.density)) ?? Infinity;
    this.pool.packQueue.sort((a, b) => a.order - b.order);
    this.nextOrder = keys.length;
    this.#dispatch();
  }

  dropWaiting() { this.keep([]); }

  setMissing(mode, catalog, nearest = {}) {
    const changed = this.missing !== mode || this.catalog !== catalog;
    this.nearest = nearest;
    this.catalog = catalog;
    if (!changed) return;
    this.missing = mode;
    if (mode !== "view") { this.warm?.activity(); this.warm?.update([], 0, 0, 0); }
    this.failed.clear();
    this.startShelf();
  }

  setNearest(nearest) {
    this.nearest = nearest;
    this.reorderShelf();
  }

  reorderShelf() {
    const run = this.shelfRun;
    if (!run?.queue) return;
    const view = [...this.viewFamilies];
    run.queue.opts.nearest = this.nearest;
    run.queue.opts.view = view;
    run.queue.reorder();
  }

  missingProgress() {
    const run = this.shelfRun;
    if (!run?.queue) return [0, 0, 0];
    const { done, of } = run.queue.familiesDone();
    if (this.missing !== "all") return [done, of, 0];
    const rate = (this.pool.stats.drawn - run.startDrawn) / Math.max(0.001, (this.now() - run.start) / 1000);
    const seconds = done === of ? 0 : run.queue.secondsLeft(rate);
    return [done, of, seconds === null ? 0 : seconds + 1];
  }

  startShelf() {
    this.shelfRun = null;
    if (this.stopped || !this.catalog || !this.store || !this.density) return;
    const run = { start: this.now(), startDrawn: this.pool.stats.drawn, written: 0 };
    this.shelfRun = run;
    run.done = this.fillShelf(run).catch(() => {}); // Retain partial progress if storage is unavailable.
  }

  async fillShelf(run) {
    const current = () => !this.stopped && this.shelfRun === run;
    const densities = this.density === 3 ? [3, 2] : [2];
    const counts = await this.store.counts();
    const indexes = new Map();
    for (const d of densities) indexes.set(d, await this.ready(d));
    const library = [...this.catalog.keys()];
    const whole = new Set(), packed = new Set(), sizes = {};
    for (const [family, names] of this.catalog) {
      const missing = densities.filter(d => !indexes.get(d).has(family));
      if (!missing.length) { packed.add(family); continue; }
      let left = 0;
      for (const d of missing) {
        if (!current()) return;
        const stamp = await this.pool.stamp(family, d);
        const count = counts.get([family, stamp, d].join("\0")) || 0;
        left += Math.max(0, names.length - count);
      }
      sizes[family] = left;
      if (!left) whole.add(family);
    }
    if (!current()) return;
    run.queue = new DrawAllQueue({ library, sizes, whole, packed, nearest: this.nearest });
    if (this.missing !== "all") return;
    this.reorderShelf();
    // Each turn draws a bounded group. A pan can move another family ahead before the next one.
    const cursors = new Map();
    while (current() && !run.queue.finished) {
      const family = run.queue.next(), names = this.catalog.get(family);
      const dens = densities.filter(d => !indexes.get(d).has(family));
      const end = names.length * dens.length;
      const from = cursors.get(family) || 0;
      const to = Math.min(end, from + Math.max(1, this.pool.size));
      const jobs = [];
      for (let i = from; i < to; i++) jobs.push(this.shelfCopy(run, family, names[i % names.length], dens[Math.floor(i / names.length)]));
      if (!(await Promise.all(jobs)).every(Boolean)) {
        // This version cannot supply this family. Keep its count incomplete and try the rest.
        run.queue.defer(family);
        continue;
      }
      cursors.set(family, to);
      if (to === end) run.queue.done(family);
    }
  }

  async shelfCopy(run, family, name, density) {
    const id = this.#id(family, name, density);
    const stamp = await this.pool.stamp(family, density);
    const key = keyOf({ family, stamp, density, name });
    if (await this.store.get(key)) return true;
    if (this.shelfRun !== run || this.stopped) return false;
    const copy = this.pool.drawBackground({ family, name, density });
    this.backgroundCopies.set(id, copy);
    try {
      const m = await copy;
      if (!m) return false;
      await this.store.put(key, { frg: m.frg, mask: m.mask || null });
      run.written++;
      run.queue.opts.sizes[family] = Math.max(0, run.queue.opts.sizes[family] - 1);
      return true;
    } finally {
      if (this.backgroundCopies.get(id) === copy) this.backgroundCopies.delete(id);
    }
  }

  /** Resolves when every ask so far has landed or failed and every store write is done (for tests, and Clear cache). */
  async idle() {
    for (;;) {
      const w = this.writes;
      this.writes = [];
      await Promise.all(w);
      const busy = this.pool && (this.pool.waiting > 0 || this.pool.busy > 0 || this.pool.packing > 0);
      if (!this.writes.length && !busy) return;
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  stop() {
    this.stopped = true;
    this.warm?.stop();
    this.landed = [];
    if (this.pool) this.pool.close();
  }

  /** The Dev panel's numbers as the `STATS` array. */
  stats() {
    const t2 = this.store ? this.store.totals(2) : { n: 0, bytes: 0 };
    const t3 = this.store ? this.store.totals(3) : { n: 0, bytes: 0 };
    const p = this.pool;
    const listed = (d) => (p && p.listed.get(d) ? p.listed.get(d).size : 0);
    const packed = (d) => (this.packsIn.get(d) ? this.packsIn.get(d).size : 0);
    const bits = (p && p.listed.has(2) ? PACK_BITS.known2 : 0) | (p && p.listed.has(3) ? PACK_BITS.known3 : 0) | (this.downloads.has(2) ? PACK_BITS.loading2 : 0) | (this.downloads.has(3) ? PACK_BITS.loading3 : 0);
    return [
      this.density, this.n.hits, this.n.misses, t2.n, t2.bytes, t3.n, t3.bytes, this.n.asked, this.n.landed,
      p ? p.waiting : 0, p ? p.busy : 0, p ? p.size : 0,
      this.since === null ? 0 : Math.max(0, Math.round(this.last - this.since)),
      p ? Math.round(p.stats.ms) : 0, p ? p.memory : 0, this.heap(), p ? p.stats.failed : 0, this.landed.length,
      listed(2), listed(3), p ? p.families : 0, bits, packed(2), packed(3),
    ].map((v) => Math.max(0, Math.min(0xffffffff, Math.round(v))));
  }
}

/** One landed copy as the bytes `loopy_live_take` writes: u8 density, u8 family length, u16 name length, u32 FRG length, u32 mask length (all little-endian), then the family, the name, the FRG1 bytes and the mask. */
export function encodeCopy(c) {
  const te = new TextEncoder();
  const f = te.encode(c.family);
  const n = te.encode(c.name);
  const mask = c.mask || new Uint8Array(0);
  const out = new Uint8Array(12 + f.length + n.length + c.frg.length + mask.length);
  const v = new DataView(out.buffer);
  v.setUint8(0, c.density);
  v.setUint8(1, f.length);
  v.setUint16(2, n.length, true);
  v.setUint32(4, c.frg.length, true);
  v.setUint32(8, mask.length, true);
  let o = 12;
  for (const part of [f, n, c.frg, mask]) { out.set(part, o); o += part.length; }
  return out;
}

// ---- Missing art (Task 11d, R525): Skip, Draw in view, Draw all ----
// Skip: a name in no pack and not in the store draws 1x and is never asked.
export function shouldAsk(mode, { packed, stored }) {
  if (packed || stored) return false;
  return mode === "view" || mode === "all";
}

// Draw all's order: the view's families first (in the order given), then families in the park by
// the nearest placed thing of each, then families not in the park, smallest first. A family a pack
// has, or one already whole, is never drawn.
export function drawAllOrder({ library, view = [], nearest = {}, sizes = {}, packed = new Set(), whole = new Set() }) {
  const skip = (f) => packed.has(f) || whole.has(f);
  const out = [];
  const seen = new Set();
  for (const f of view) if (library.includes(f) && !skip(f) && !seen.has(f)) { out.push(f); seen.add(f); }
  const rest = library.filter((f) => !seen.has(f) && !skip(f));
  const inPark = rest.filter((f) => nearest[f] !== undefined).sort((a, b) => nearest[a] - nearest[b] || (a < b ? -1 : 1));
  const away = rest.filter((f) => nearest[f] === undefined).sort((a, b) => (sizes[a] ?? 0) - (sizes[b] ?? 0) || (a < b ? -1 : 1));
  return out.concat(inPark, away);
}

// The Draw all queue keeps its place across view changes: a pan puts the new view first and keeps
// the rest; it stops when every family is whole.
export class DrawAllQueue {
  constructor(opts) {
    this.opts = { ...opts, whole: new Set(opts.whole || []) };
    this.deferred = new Set();
    this.reorder();
  }
  reorder() { this.queue = drawAllOrder(this.opts).filter(f => !this.deferred.has(f)); }
  defer(family) { this.deferred.add(family); this.reorder(); }
  pan(view) {
    const front = view.filter((f) => this.queue.includes(f));
    this.queue = front.concat(this.queue.filter((f) => !front.includes(f)));
  }
  next() { return this.queue[0] ?? null; }
  done(family) {
    this.opts.whole.add(family);
    this.queue = this.queue.filter((f) => f !== family);
  }
  get finished() { return this.queue.length === 0; }
  familiesDone() {
    const lib = this.opts.library.filter((f) => !(this.opts.packed || new Set()).has(f));
    return { done: lib.filter((f) => this.opts.whole.has(f)).length, of: lib.length };
  }
  // Seconds left from the workers' rate (sprites a second) and the sizes still queued.
  secondsLeft(rate) {
    if (!(rate > 0) || this.deferred.size) return null;
    const left = this.queue.reduce((n, f) => n + (this.opts.sizes?.[f] ?? 0), 0);
    return Math.ceil(left / rate);
  }
}
