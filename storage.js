// Browser storage for the game: a miniquad plugin of our own. The game keeps small
// named text values and this plugin keeps them: its parks in the browser's IndexedDB,
// everything else (settings, key bindings, tips, designs, scenarios) in localStorage. The game
// names each key in full: "loopy.<key>" for the player, "loopy.dev.<key>" for a
// scripted development run (storage.rs). The plugin also tells the game what only
// the page knows: whether it is fullscreen, whether the pointer is over it, and its
// address (for development runs). And it quiets the game's sound while the page is
// hidden (another tab, a minimized window).
//
// Parks (polish Task 8). A park is a folder of values, "loopy.parks/<id>/save" and
// the rest (saves/parks.rs). localStorage is about 5 MB for a whole site, shared with
// every page under the same address (Blaine's own other projects filled it, and
// the game's autosaves were refused: "Your park was not saved"), so parks live in
// IndexedDB, whose quota is a share of the disk. IndexedDB answers later and the
// game's calls answer now, so the page reads every park value into memory (`parks`)
// before the game's first frame (index.html waits for `loopy_storage_ready`), a read
// is answered from memory, and a write changes memory at once and goes to the
// database behind it: one readwrite transaction a write, which the database runs in
// the order they were made. A write the database refuses is kept for the game to ask
// about (`storage_trouble`), which says so in the park's ticker; one refused for space
// says the browser's storage for this site is full. The first park write asks the
// browser to keep the site's storage for good (`navigator.storage.persist`).
//
// Leaving the page (a closed tab, a reload) or hiding it saves the park in the frame
// run then; a page being unloaded or frozen may be stopped before the database has the
// write. So the writes still on their way when the page is hidden or left are also put
// into localStorage under "loopy.journal", and the next page writes them to the
// database before the game starts, then lets the journal go once they land.
// localStorage holds about 5 MB for the whole site and a big park is 7.4 MB (b1117), so a
// value over 64 KB goes into the journal packed (`LoopyPack`, a small LZ coder that runs at
// the page's hiding in about 0.2 s for 7.4 MB and makes it about a third the size), with a
// 32-bit checksum of its bytes that the next page checks (a mismatch is let go with a
// warning, and the database's copy stands). A write the journal still cannot hold is left
// off it, never half kept; that is told through `storage_trouble` only once the database
// refuses the write too, since until then it may still land.
//
// Storage can be missing or refuse (a private window, blocked site data, a full
// store). Every access is inside try and catch, so a refusal comes back to the game
// as a failure value and a console warning, never as a thrown error. The game then
// runs on its defaults, and parks that cannot be kept are said so.
//
// Strings cross as UTF-8 bytes in wasm memory: miniquad's loader keeps the memory in
// the global `wasm_memory`, which is ready by the time the game calls in.
//
// Load this after mq_js_bundle.js, and call load("app.wasm") once
// `loopy_storage_ready()` has resolved.
"use strict";

// Wheel units and the pinch flag stay available to the game across the wasm bridge.
const LoopyWheel = {
    pixels(event, lineHeight, pageExtent, axis=1) {
        const value=Number(axis ? event.deltaY : event.deltaX);
        if (!Number.isFinite(value)) return 0;
        return value * (event.deltaMode===1 ? lineHeight : event.deltaMode===2 ? pageExtent : 1);
    },
    create() {
        const deltas=[[0,0],[0,0]];
        let gestureScale=null;
        return {
            feed(event,lineHeight,pageHeight,pageWidth=pageHeight) {
                if (event.ctrlKey && gestureScale!==null) return;
                const channel=deltas[event.ctrlKey ? 1 : 0];
                channel[0]+=LoopyWheel.pixels(event,lineHeight,pageWidth,0);
                channel[1]+=LoopyWheel.pixels(event,lineHeight,pageHeight,1);
            },
            take(pinch,axis=1) {
                const channel=deltas[pinch ? 1 : 0];
                const value=channel[axis];
                channel[axis]=0;
                return value;
            },
            startGesture(scale) {
                gestureScale=Number.isFinite(scale) && scale>0 ? scale : 1;
            },
            changeGesture(scale) {
                if (gestureScale===null || !Number.isFinite(scale) || scale<=0) return;
                // Rust's pinch_ratio uses this logarithmic CSS-pixel scale in reverse.
                deltas[1][1]-=Math.log(scale/gestureScale)/0.0025;
                gestureScale=scale;
            },
            endGesture() { gestureScale=null; }
        };
    }
};
if (typeof module !== "undefined") module.exports = LoopyWheel;

(function () {
    if (typeof window === "undefined") return;
    const canvas = document.getElementById ? document.getElementById("glcanvas") : null;
    const encoder = new TextEncoder();
    const decoder = new TextDecoder("utf-8");

    function text(ptr, len) {
        return decoder.decode(new Uint8Array(wasm_memory.buffer, ptr, len));
    }

    function warn(what, e) {
        console.warn("loopy_storage: " + what + ": " + (e && e.name ? e.name + ": " + e.message : e));
    }

    // ----- The packer for the journal (b1117) -------------------------------------
    // A park write the journal holds is its UTF-8 bytes under a small LZ77 coder of our
    // own, written as text one character a byte (U+0100 to U+01FF, which JSON leaves as
    // it is). Made so a hiding page can do it at once, with no await: the browser's own
    // CompressionStream answers later, and a page being left may not stay for it. The
    // stream is a run of sequences: a literal count, the literals, then a match length
    // (its length less 5, plus 1; 0 ends the stream) and how far back it starts, every
    // number a 7-bit varint. Measured on the repo's parks: 3.1 times smaller (the 7.4 MB
    // park is 2.4 M characters), 0.2 s for 7.4 MB on a laptop.
    const LoopyPack = {
        MIN: 6,
        WINDOW: 1 << 20,
        HASH_BITS: 17,
        CHAIN: 8,
        // The bytes, packed. The tables it makes are the call's own and go with it.
        pack(bytes) {
            const n = bytes.length;
            const win = LoopyPack.WINDOW;
            const head = new Int32Array(1 << LoopyPack.HASH_BITS).fill(-1);
            const prev = new Int32Array(Math.min(win, Math.max(n, 1)));
            const slot = prev.length === win ? (i) => i & (win - 1) : (i) => i;
            let out = new Uint8Array(Math.max(64, (n >> 1) + 64));
            let o = 0;
            const room = (k) => {
                if (o + k > out.length) {
                    const bigger = new Uint8Array(Math.max(out.length * 2, o + k));
                    bigger.set(out.subarray(0, o));
                    out = bigger;
                }
            };
            const varint = (v) => {
                room(8);
                while (v >= 128) {
                    out[o++] = (v % 128) | 128;
                    v = Math.floor(v / 128);
                }
                out[o++] = v;
            };
            const hashAt = (i) =>
                Math.imul(bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24), 2654435761) >>> (32 - LoopyPack.HASH_BITS);
            let i = 0;
            let lit = 0;
            while (i + 4 <= n) {
                const h = hashAt(i);
                let best = 0;
                let bestAt = 0;
                let cand = head[h];
                for (let depth = 0; cand >= 0 && i - cand <= win && depth < LoopyPack.CHAIN; depth++) {
                    let l = 0;
                    while (i + l < n && bytes[cand + l] === bytes[i + l]) {
                        l++;
                    }
                    if (l > best) {
                        best = l;
                        bestAt = cand;
                    }
                    const next = prev[slot(cand)];
                    if (next >= cand) {
                        break;
                    }
                    cand = next;
                }
                prev[slot(i)] = head[h];
                head[h] = i;
                if (best >= LoopyPack.MIN) {
                    varint(i - lit);
                    room(i - lit);
                    out.set(bytes.subarray(lit, i), o);
                    o += i - lit;
                    varint(best - LoopyPack.MIN + 1);
                    varint(i - bestAt);
                    const stop = Math.min(i + best, n - 3);
                    for (let k = i + 1; k < stop; k++) {
                        const hk = hashAt(k);
                        prev[slot(k)] = head[hk];
                        head[hk] = k;
                    }
                    i += best;
                    lit = i;
                } else {
                    i++;
                }
            }
            varint(n - lit);
            room(n - lit);
            out.set(bytes.subarray(lit, n), o);
            o += n - lit;
            varint(0);
            return out.subarray(0, o);
        },
        // `want` bytes out of a packed stream; throws on anything that is not one.
        unpack(src, want) {
            const out = new Uint8Array(want);
            let o = 0;
            let i = 0;
            const varint = () => {
                let v = 0;
                let scale = 1;
                for (;;) {
                    if (i >= src.length || scale > 2 ** 35) {
                        throw new Error("the packed park is cut short");
                    }
                    const b = src[i++];
                    v += (b & 127) * scale;
                    if (b < 128) {
                        return v;
                    }
                    scale *= 128;
                }
            };
            for (;;) {
                const lits = varint();
                if (i + lits > src.length || o + lits > want) {
                    throw new Error("the packed park's literals do not fit");
                }
                out.set(src.subarray(i, i + lits), o);
                i += lits;
                o += lits;
                const m = varint();
                if (m === 0) {
                    break;
                }
                const len = m - 1 + LoopyPack.MIN;
                const back = varint();
                if (back < 1 || back > o || o + len > want) {
                    throw new Error("the packed park's match does not fit");
                }
                for (let k = 0; k < len; k++) {
                    out[o + k] = out[o + k - back];
                }
                o += len;
            }
            if (o !== want || i !== src.length) {
                throw new Error("the packed park is not the length it was");
            }
            return out;
        },
        // A 32-bit FNV-1a of the bytes: a flipped byte in a packed entry reads back as a
        // different park, and this is how the next page knows (b1126).
        checksum(bytes) {
            let h = 0x811c9dc5;
            for (let i = 0; i < bytes.length; i++) {
                h = Math.imul(h ^ bytes[i], 0x01000193);
            }
            return h >>> 0;
        },
        // Bytes as text, a character each; and back, throwing on a character that is not one.
        toText(bytes) {
            const parts = [];
            const chunk = new Array(8192);
            for (let at = 0; at < bytes.length; at += chunk.length) {
                const k = Math.min(chunk.length, bytes.length - at);
                chunk.length = k;
                for (let j = 0; j < k; j++) {
                    chunk[j] = 0x100 + bytes[at + j];
                }
                parts.push(String.fromCharCode.apply(null, chunk));
                chunk.length = 8192;
            }
            return parts.join("");
        },
        fromText(text) {
            const bytes = new Uint8Array(text.length);
            for (let j = 0; j < text.length; j++) {
                const c = text.charCodeAt(j) - 0x100;
                if (c < 0 || c > 255) {
                    throw new Error("the packed park has a character no byte makes");
                }
                bytes[j] = c;
            }
            return bytes;
        },
    };

    // Every key in localStorage that starts with prefix. Throws when storage refuses.
    function keysStarting(prefix) {
        const keys = [];
        for (let i = 0; i < window.localStorage.length; i++) {
            const k = window.localStorage.key(i);
            if (k !== null && k.startsWith(prefix)) {
                keys.push(k);
            }
        }
        return keys;
    }

    // ----- Parks, in IndexedDB --------------------------------------------------

    const DB_NAME = "loopy";
    const DB_STORE = "values";
    const JOURNAL = "loopy.journal";
    // How long the page waits for the database to open before the game starts
    // without it (a browser that never answers). A slow cold start takes seconds; past
    // this, parks are not kept for the session and the game says so.
    const OPEN_WAIT_MS = 15000;

    // `?storage_log=1` says in the console when each park write is made and when it
    // lands in the database (a development switch, as `?sound_log=1` is).
    const LOG = /[?&]storage_log=1\b/.test(window.location.search);

    // A park's key: the player's or a scripted run's.
    function isPark(key) {
        return /^loopy\.(dev\.)?parks\//.test(key);
    }

    // The open database, or null when the browser will not give one: then parks are
    // not kept, and the game says so.
    let db = null;
    // Every park value, by full key, as the game last wrote it.
    const parks = new Map();
    // Each park value's UTF-8 bytes, for the performance panel.
    const sizes = new Map();
    // Writes made and not yet in the database, oldest first: key to value (null for a
    // removal). A refused write stays until a later write of its key lands, since until
    // then it is newer than what the database holds.
    const inflight = new Map();
    // A journal is out in localStorage: from then on it is an exact copy of `inflight`,
    // rewritten as writes land and gone when none is left (`syncJournal`), so it never
    // holds a value older than the database's.
    let journaled = false;
    // What the journal holds for each write on its way, as the JSON text of its entry, and
    // the value it was made from: a packed park is made once, not at every write after.
    // Bounded by `inflight`: `syncJournal` drops every key that has left it.
    const journalEntries = new Map();
    // The writes on their way that the journal could not hold (the site's localStorage is
    // full, or the park is more than it holds even packed), and what that is told as (0
    // nothing, 1 refused, 2 full). A journal that refuses is no loss while the database
    // write may still land, so `storage_trouble` says it only for a write the database
    // refused too (`dbRefused`), and nothing once it lands. Bounded by `inflight`.
    const unjournaled = new Set();
    let journalTrouble = 0;
    // The writes on their way that the database refused, until a later write of the key.
    const dbRefused = new Set();
    // A value this long (characters) goes into the journal packed.
    const PACK_OVER = 1 << 16;
    // The worst refusal since the game last asked: 0 none, 1 refused, 2 full.
    let trouble = 0;
    // The browser keeps the site's storage for good: null not known yet.
    let persisted = null;
    let askedPersist = false;
    // Load from file: the hidden file input, and the file picked, once read: its UTF-8
    // bytes, or why not. A file past the game's limit is not a park, and is never read
    // into memory. The limit is the app's `saves::parks::MAX_FILE` (64 MiB; Aquazone 9 is
    // 4.7 MB and the 10,000-guest park 7.4 MB), handed over with each pick
    // (`loopy_pick_file`) so the two can never differ; 0 until a pick (and for an older
    // wasm that hands none, when the app's own check after the read refuses instead).
    let fileInput = null;
    let picked = null;
    let maxFile = 0;
    // The site's use and quota from `navigator.storage.estimate`, and when asked.
    let estimate = null;
    let estimatedAt = -1e9;

    // R197 reload begin
    let reloadAsked = false;
    let reloadRefused = false;
    function reloadWhenSaved() {
        // An older refused write stays in inflight until a later save replaces it.
        // Keep playing and report the refusal instead of arming an update for much later.
        if (reloadRefused && inflight.size > 0) { trouble = Math.max(trouble, 1); return; }
        reloadAsked = true;
        finishReload();
    }
    function cancelReload() { reloadAsked = false; reloadRefused = true; }
    function finishReload() {
        if (inflight.size === 0) { reloadRefused = false; }
        if (reloadAsked && trouble === 0 && inflight.size === 0) {
            reloadAsked = false;
            window.location.reload();
        }
    }
    // R197 reload end

    // `bytes` is the value's UTF-8 length where the caller already knows it (a park from the game: `storage_set`'s
    // `val_len`), so a park is not encoded again only to be sized (R1228).
    function remember(key, value, bytes) {
        if (value === null) {
            parks.delete(key);
            sizes.delete(key);
        } else {
            parks.set(key, value);
            sizes.set(key, bytes === undefined ? encoder.encode(value).length : bytes);
        }
    }

    function full(e) {
        return !!e && (e.name === "QuotaExceededError" || /quota|space|disk/i.test(e.message || ""));
    }

    function refused(what, e) {
        trouble = Math.max(trouble, full(e) ? 2 : 1);
        warn(what, e);
    }

    // The journal's entry for a write on its way, as JSON text: [key, value] for a
    // small one; [key, packed text, byte count, checksum] for a big one (an older entry has
    // no checksum). A removal is [key, null].
    function journalEntry(key, value) {
        const had = journalEntries.get(key);
        if (had !== undefined && had.value === value) {
            return had.text;
        }
        let text;
        if (value !== null && value.length > PACK_OVER) {
            const bytes = encoder.encode(value);
            text = JSON.stringify([key, LoopyPack.toText(LoopyPack.pack(bytes)), bytes.length, LoopyPack.checksum(bytes)]);
        } else {
            text = JSON.stringify([key, value]);
        }
        journalEntries.set(key, { value, text });
        return text;
    }

    // Drop what is no longer on its way from the journal's own notes, and from the trouble
    // told about it: with every write that could not be journaled landed, nothing is at risk.
    function settleJournal() {
        for (const k of Array.from(journalEntries.keys())) {
            if (!inflight.has(k)) {
                journalEntries.delete(k);
            }
        }
        for (const k of Array.from(unjournaled)) {
            if (!inflight.has(k)) {
                unjournaled.delete(k);
            }
        }
        for (const k of Array.from(dbRefused)) {
            if (!inflight.has(k)) {
                dbRefused.delete(k);
            }
        }
        if (unjournaled.size === 0) {
            journalTrouble = 0;
        }
    }

    // Make the journal, once one is out, an exact copy of the writes on their way that it
    // can hold: gone when none is left. A write it cannot hold (the biggest go first) is
    // left off it, along with any older value of its key, so the journal never brings back
    // a value older than the database's; it is told through `storage_trouble` while it is
    // still on its way. A journal that can hold none goes too.
    function syncJournal() {
        if (!journaled) {
            return;
        }
        settleJournal();
        try {
            if (inflight.size === 0) {
                window.localStorage.removeItem(JOURNAL);
                journaled = false;
                return;
            }
        } catch (e) {
            journaled = false;
            warn("could not let the park writes on their way go", e);
            return;
        }
        let entries = [];
        let refusal = null;
        try {
            entries = Array.from(inflight, ([k, v]) => ({ k, text: journalEntry(k, v) }));
        } catch (e) {
            // Packing failed: nothing here can be journaled whole.
            refusal = e;
            entries = [];
        }
        const left = entries.slice();
        while (left.length > 0) {
            try {
                window.localStorage.setItem(JOURNAL, "[" + left.map((x) => x.text).join(",") + "]");
                break;
            } catch (e) {
                refusal = e;
                let biggest = 0;
                for (let n = 1; n < left.length; n++) {
                    if (left[n].text.length > left[biggest].text.length) {
                        biggest = n;
                    }
                }
                left.splice(biggest, 1);
            }
        }
        if (left.length === 0) {
            try {
                window.localStorage.removeItem(JOURNAL);
            } catch (e2) {}
            journaled = false;
        }
        unjournaled.clear();
        for (const k of inflight.keys()) {
            if (!left.some((x) => x.k === k)) {
                unjournaled.add(k);
            }
        }
        if (unjournaled.size > 0) {
            journalTrouble = Math.max(journalTrouble, full(refusal) ? 2 : 1);
            warn("could not keep " + unjournaled.size + " park writes on their way", refusal);
        } else {
            journalTrouble = 0;
        }
        tellJournalTrouble();
    }

    // The journal's refusal is told only for a write the database refused too: a write
    // still on its way may land, and then the park was saved (b1126).
    function tellJournalTrouble() {
        for (const k of unjournaled) {
            if (dbRefused.has(k)) {
                trouble = Math.max(trouble, journalTrouble);
                return;
            }
        }
    }

    // A write goes on the list of writes on their way, last; a removal takes the writes
    // under its key off it, which it undoes.
    function onTheWay(key, value) {
        if (value === null) {
            for (const k of Array.from(inflight.keys())) {
                if (k.startsWith(key + "/")) {
                    inflight.delete(k);
                }
            }
        }
        inflight.delete(key);
        inflight.set(key, value);
    }

    // One write to the database, behind the game: `value` null removes the key and
    // every key under "key/". It is on its way until its transaction completes.
    function write(key, value) {
        const tx = db.transaction(DB_STORE, "readwrite");
        const store = tx.objectStore(DB_STORE);
        if (value === null) {
            store.delete(key);
            store.delete(IDBKeyRange.bound(key + "/", key + "/￿"));
        } else {
            store.put(value, key);
        }
        onTheWay(key, value);
        // A newer write of the key may still land: the database's refusal of an older one
        // no longer stands for it.
        dbRefused.delete(key);
        // With a journal out, it follows this write at once: a newer write of a key on it
        // may commit and the page die before it hears so (fix round 3). One localStorage
        // write per park write, only while a journal is out.
        syncJournal();
        if (LOG) {
            console.info("loopy_storage: writing " + key + (value === null ? " (removed)" : " (" + value.length + " characters)"));
        }
        // A write that landed leaves the list (unless its key was written again since),
        // and the journal follows; one refused stays on both.
        const done = function (landed) {
            if (landed) {
                if (inflight.get(key) === value) {
                    inflight.delete(key);
                }
                settleJournal();
                syncJournal();
                finishReload();
            }
        };
        tx.oncomplete = function () {
            if (LOG) {
                console.info("loopy_storage: " + key + " is in the database");
            }
            done(true);
        };
        tx.onabort = function () {
            cancelReload();
            refused("could not keep " + key, tx.error);
            if (inflight.get(key) === value) {
                dbRefused.add(key);
                tellJournalTrouble();
            }
            done(false);
        };
        // Sent now, not when the page's task ends: a page being left has little time.
        if (typeof tx.commit === "function") {
            tx.commit();
        }
    }

    function persistOnce() {
        if (askedPersist) {
            return;
        }
        askedPersist = true;
        try {
            if (navigator.storage && navigator.storage.persist) {
                navigator.storage
                    .persisted()
                    .then((p) => p || navigator.storage.persist())
                    .then((ok) => {
                        persisted = ok;
                        console.info("loopy_storage: the browser " + (ok ? "keeps this site's storage for good" : "may clear this site's storage when space is short"));
                    }, (e) => warn("could not ask to keep the site's storage", e));
            }
        } catch (e) {
            warn("could not ask to keep the site's storage", e);
        }
    }

    // A park value from the game: in memory at once, in the database behind it. False
    // when there is no database to keep it in.
    function setPark(key, value, bytes) {
        if (db === null) {
            return false;
        }
        try {
            write(key, value);
        } catch (e) {
            refused("could not keep " + key, e);
            return false;
        }
        remember(key, value, bytes);
        persistOnce();
        return true;
    }

    // The writes the last page left in the journal, written to the database before the
    // game starts: they are newer than what the database had.
    function replayJournal() {
        let j = null;
        try {
            j = window.localStorage.getItem(JOURNAL);
        } catch (e) {
            return;
        }
        if (j === null) {
            return;
        }
        let writes;
        try {
            writes = JSON.parse(j);
            if (!Array.isArray(writes)) {
                throw new Error("the journal is not a list of writes");
            }
        } catch (e) {
            warn("the journal could not be read, and is let go", e);
            try {
                window.localStorage.removeItem(JOURNAL);
            } catch (e2) {}
            return;
        }
        // Every write goes on the list of writes on their way first, the journal out
        // standing for them, so a write that cannot be made (a throw partway) stays on the
        // journal for the next page with every one after it.
        // A big park's entry is packed ([key, text, byte count]): one that will not unpack is
        // let go with a warning, and the entries beside it still go in.
        const mine = [];
        for (const entry of writes) {
            if (!Array.isArray(entry) || typeof entry[0] !== "string" || !isPark(entry[0])) {
                continue;
            }
            if (entry.length === 3 || entry.length === 4) {
                try {
                    if (typeof entry[1] !== "string" || !Number.isInteger(entry[2]) || entry[2] < 0) {
                        throw new Error("the packed entry is not text and a length");
                    }
                    const bytes = LoopyPack.unpack(LoopyPack.fromText(entry[1]), entry[2]);
                    if (entry.length === 4 && LoopyPack.checksum(bytes) !== entry[3]) {
                        throw new Error("the unpacked bytes do not match the entry's checksum");
                    }
                    const value = decoder.decode(bytes);
                    mine.push([entry[0], value]);
                    // The same entry stands for the write at the next sync: packed once only.
                    journalEntries.set(entry[0], { value, text: JSON.stringify(entry) });
                } catch (e) {
                    warn("the journal's entry for " + entry[0] + " is damaged, and is let go", e);
                }
            } else if (entry[1] === null || typeof entry[1] === "string") {
                mine.push([entry[0], entry[1]]);
            }
        }
        let landed = 0;
        for (const [key, value] of mine) {
            // Whether the page before's own write reached the database after all.
            if ((parks.has(key) ? parks.get(key) : null) === value) {
                landed += 1;
            }
            for (const k of Array.from(parks.keys())) {
                if (value === null && k.startsWith(key + "/")) {
                    remember(k, null);
                }
            }
            remember(key, value);
            onTheWay(key, value);
        }
        journaled = true;
        if (mine.length === 0) {
            syncJournal();
        }
        try {
            for (const [key, value] of mine) {
                write(key, value);
            }
            console.info("loopy_storage: " + mine.length + " park writes from the page before were written from its journal (" + landed + " had reached the database already)");
        } catch (e) {
            warn("the journal's writes could not all be made; it is kept for the next page", e);
        }
    }

    // The page is being hidden or left: the writes still on their way go into the
    // journal too, whole, where the next page finds them.
    function journal() {
        if (inflight.size === 0) {
            return;
        }
        journaled = true;
        syncJournal();
    }

    // Open the database and read every park value into memory. Resolves when the game
    // may start, with or without a database.
    const ready = new Promise(function (resolve) {
        let gaveUp = false;
        const without = function (why, e) {
            if (!gaveUp) {
                gaveUp = true;
                warn(why, e);
                resolve();
            }
        };
        const timer = setTimeout(() => without("parks will not be kept", "IndexedDB did not open in " + OPEN_WAIT_MS / 1000 + " s"), OPEN_WAIT_MS);
        try {
            const req = window.indexedDB.open(DB_NAME, 1);
            req.onupgradeneeded = function () {
                req.result.createObjectStore(DB_STORE);
            };
            req.onerror = function () {
                clearTimeout(timer);
                without("parks will not be kept", req.error);
            };
            // Anything thrown here (a closing connection, a database without its
            // store) starts the game without parks, never leaves the page black.
            req.onsuccess = function () {
                clearTimeout(timer);
                let opened = null;
                try {
                    opened = req.result;
                    if (gaveUp) {
                        opened.close();
                        return;
                    }
                    // Another tab opening a newer version: let it.
                    opened.onversionchange = function () {
                        opened.close();
                    };
                    const tx = opened.transaction(DB_STORE, "readonly");
                    const cursor = tx.objectStore(DB_STORE).openCursor();
                    cursor.onsuccess = function () {
                        const c = cursor.result;
                        if (c) {
                            if (typeof c.key === "string" && typeof c.value === "string") {
                                remember(c.key, c.value);
                            }
                            c.continue();
                        }
                    };
                    tx.oncomplete = function () {
                        db = opened;
                        try {
                            replayJournal();
                            const n = new Set(Array.from(parks.keys()).filter((k) => k.split("/").length > 2).map((k) => k.split("/")[1])).size;
                            console.info("loopy_storage: " + parks.size + " park values read from IndexedDB, " + n + " parks");
                        } catch (e) {
                            warn("the journal could not be replayed", e);
                        }
                        resolve();
                    };
                    tx.onabort = function () {
                        without("the parks could not be read", tx.error);
                    };
                } catch (e) {
                    try {
                        if (opened) {
                            opened.close();
                        }
                    } catch (e2) {}
                    without("the parks could not be read", e);
                }
            };
        } catch (e) {
            clearTimeout(timer);
            without("parks will not be kept", e);
        }
        try {
            if (navigator.storage && navigator.storage.persisted) {
                navigator.storage.persisted().then((p) => (persisted = p), () => {});
            }
        } catch (e) {}
    });

    // index.html starts the game once this resolves.
    window.loopy_storage_ready = function () {
        return ready;
    };

    // ----- The game's calls ------------------------------------------------------

    // The stored value, or null when absent. Throws when localStorage refuses.
    function stored(key) {
        return isPark(key) ? (parks.has(key) ? parks.get(key) : null) : window.localStorage.getItem(key);
    }

    const wheel=LoopyWheel.create();
    if (canvas) {
        canvas.addEventListener("wheel",function(event) {
            const style=window.getComputedStyle ? window.getComputedStyle(canvas) : {};
            const lineHeight=parseFloat(style.lineHeight)||parseFloat(style.fontSize)||16;
            wheel.feed(event,lineHeight,window.innerHeight,window.innerWidth);
            if (event.ctrlKey) event.preventDefault();
        }, {passive:false});
        // Safari can report a trackpad pinch as a gesture instead of a control-wheel event.
        if (!window.navigator.maxTouchPoints) {
            for (const [name, handle] of [["gesturestart",wheel.startGesture], ["gesturechange",wheel.changeGesture], ["gestureend",wheel.endGesture]]) {
                canvas.addEventListener(name,event=>{ handle(event.scale); event.preventDefault(); },{passive:false});
            }
        }
    }
    // The running park can keep a phone screen awake. A request may settle after
    // pause or hiding, so generations make that late sentinel release immediately.
    let wakeWanted = false;
    let wakeLeft = false;
    let wakeGeneration = 0;
    let wakePending = null;
    let wakeSentinel = null;
    function releaseWake(sentinel) {
        if (!sentinel) return;
        try {
            Promise.resolve(sentinel.release()).catch(e => warnOnce("wake_release", "could not release the screen", e));
        } catch (e) {
            warnOnce("wake_release", "could not release the screen", e);
        }
    }
    function updateWake() {
        if (!wakeWanted || document.hidden || wakeLeft) {
            wakeGeneration++;
            const old = wakeSentinel;
            wakeSentinel = null;
            releaseWake(old);
            return;
        }
        if (wakeSentinel || wakePending) return;
        const generation = ++wakeGeneration;
        try {
            if (!navigator.wakeLock || typeof navigator.wakeLock.request !== "function") return;
            const pending = Promise.resolve(navigator.wakeLock.request("screen"));
            wakePending = pending;
            pending.then(sentinel => {
                if (generation !== wakeGeneration || !wakeWanted || document.hidden || wakeLeft) {
                    releaseWake(sentinel);
                    return;
                }
                wakeSentinel = sentinel;
                sentinel.addEventListener("release", () => {
                    if (wakeSentinel === sentinel) wakeSentinel = null;
                });
            }, e => warnOnce("wake_request", "could not keep the screen awake", e)).finally(() => {
                if (wakePending === pending) wakePending = null;
                // A hide/pause and resume can both happen while a request is pending.
                if (generation !== wakeGeneration && wakeWanted && !document.hidden && !wakeLeft) updateWake();
            });
        } catch (e) {
            warnOnce("wake_request", "could not keep the screen awake", e);
        }
    }
    document.addEventListener("visibilitychange", updateWake);
    window.addEventListener("pagehide", function () { wakeLeft = true; updateWake(); });
    window.addEventListener("pageshow", function () { wakeLeft = false; updateWake(); });

    // The screen's cut-outs (R981, b917): how far the camera hole, the rounded corners and the home bar reach in from each
    // edge, in CSS pixels, [top, right, bottom, left]. A hidden probe wears `env(safe-area-inset-*)` as its padding, and
    // its computed padding is the answer. It is read again when the window turns or resizes, and the game asks for the
    // cached numbers (the page needs `viewport-fit=cover`, or the browser keeps the cut-outs out of the page itself).
    var safeInsets = [0, 0, 0, 0];
    var safeProbe = null;
    function readSafeInsets() {
        try {
            if (!safeProbe) {
                safeProbe = document.createElement("div");
                safeProbe.setAttribute("aria-hidden", "true");
                safeProbe.style.cssText = "position:fixed;left:0;top:0;width:0;height:0;visibility:hidden;pointer-events:none;"
                    + "padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)";
                (document.body || document.documentElement).appendChild(safeProbe);
            }
            var cs = getComputedStyle(safeProbe);
            safeInsets = [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft].map(function (v) {
                var n = parseFloat(v);
                return n > 0 ? n : 0;
            });
        } catch (e) {
            safeInsets = [0, 0, 0, 0];
        }
    }
    window.addEventListener("resize", readSafeInsets);
    window.addEventListener("orientationchange", readSafeInsets);

    function register_plugin(importObject) {
        let reportCopyGeneration = 0;
        let reportCopyStatus = 0;
        importObject.env.loopy_update_ready = function () { return window.loopy_update_ready ? 1 : 0; };
        readSafeInsets();
        importObject.env.loopy_safe_inset = function (side) { return safeInsets[side] || 0; };
        importObject.env.loopy_reload_when_saved = reloadWhenSaved;
        importObject.env.loopy_wheel_delta=function(pinch,axis) {return wheel.take(pinch,axis);};
        importObject.env.loopy_wheel_extent=function(axis) {
            return axis ? (canvas?.clientHeight || window.innerHeight) : (canvas?.clientWidth || window.innerWidth);
        };

        // The loading screen's two calls (app/boot.rs): how far the startup is, and that the title is up. The page's
        // own loading script registers the real ones; a page without it gets these, which do nothing, instead of
        // miniquad's warning stub (a console line a frame).
        if (!importObject.env.loopy_loading) { importObject.env.loopy_loading = function (done, total) {}; }
        if (!importObject.env.loopy_ready) { importObject.env.loopy_ready = function () {}; }
        // Live art (web/live-art.js, live sharp art Task 6) registers the real ones; a page without it says Off.
        var liveOff = { loopy_live_state: 0, loopy_live_set: 0, loopy_live_ask: 0, loopy_live_take: 0, loopy_live_stats: 0, loopy_live_clear: 0, loopy_live_drop: 0, loopy_live_download: 0, loopy_missing_art: 0, loopy_missing_library: 0, loopy_missing_distances: 0, loopy_missing_nearby: 0, loopy_missing_warm_allowed: 0 };
        Object.keys(liveOff).forEach(function (name) {
            if (!importObject.env[name]) { importObject.env[name] = function () { return liveOff[name]; }; }
        });
        // The panic screen (panic_screen.rs): a plain page over the canvas with Eddy's line,
        // the error, and a Copy report button. The clipboard call is inside the click; where the
        // browser refuses, the text is selected so a long press or Ctrl+C copies it.
        importObject.env.loopy_panic = function (text_ptr, text_len) {
            try {
                const report = text(text_ptr, text_len);
                if (document.getElementById("loopy_panic")) { return; }
                const box = document.createElement("div");
                box.id = "loopy_panic";
                box.style.cssText = "position:fixed;inset:0;z-index:2147483647;box-sizing:border-box;padding:max(8px,2vmin);" +
                    "background:#1d1f19;color:#f2ead3;font:max(11px,2.4vmin)/1.35 monospace;overflow:auto";
                const pre = document.createElement("pre");
                pre.style.cssText = "white-space:pre-wrap;word-break:break-word;margin:0 0 1em;user-select:text;-webkit-user-select:text";
                pre.textContent = report;
                const button = document.createElement("button");
                button.textContent = "Copy report";
                button.style.cssText = "font:inherit;padding:.4em 1em;background:#e8b64a;color:#1d1f19;border:0;border-radius:4px";
                button.onclick = function () {
                    const select = function () {
                        const r = document.createRange();
                        r.selectNodeContents(pre);
                        const sel = window.getSelection();
                        sel.removeAllRanges();
                        sel.addRange(r);
                        try { document.execCommand("copy"); } catch (e) { /* the selection stays for a manual copy */ }
                        button.textContent = "Copy the text above.";
                    };
                    try {
                        navigator.clipboard.writeText(report).then(function () { button.textContent = "Copied"; }, select);
                    } catch (e) {
                        select();
                    }
                };
                box.appendChild(pre);
                box.appendChild(button);
                document.body.appendChild(box);
            } catch (e) {
                warn("the panic screen could not open", e);
            }
        };
        // The Speed test's report as selectable text (b481: Copy said "Copied" on a phone and nothing pasted). A page
        // box over the canvas holds a read-only textarea, filled and selected, so a long press copies where the clipboard
        // call was refused. `loopy_report_box_close` takes it down.
        function showReportBox(report) {
            try {
                let box = document.getElementById("loopy_report_box");
                if (!box) {
                    box = document.createElement("div");
                    box.id = "loopy_report_box";
                    box.style.cssText = "position:fixed;inset:0;z-index:2147483646;box-sizing:border-box;padding:max(8px,2vmin);" +
                        "background:#1d1f19;color:#f2ead3;display:flex;flex-direction:column;gap:8px;font:16px/1.3 sans-serif";
                    const note = document.createElement("div");
                    note.textContent = "Press and hold the text to select it, then copy.";
                    const area = document.createElement("textarea");
                    area.readOnly = true;
                    area.style.cssText = "flex:1;min-height:0;box-sizing:border-box;width:100%;font:16px/1.25 monospace;" +
                        "white-space:pre;overflow:auto;background:#2a2c24;color:#f2ead3;border:1px solid #6b6a55;user-select:text;-webkit-user-select:text";
                    const close = document.createElement("button");
                    close.textContent = "Close";
                    close.style.cssText = "font:inherit;padding:.4em 1em;background:#e8b64a;color:#1d1f19;border:0;border-radius:4px;align-self:flex-start";
                    close.onclick = function () { box.style.display = "none"; };
                    box.appendChild(note);
                    box.appendChild(area);
                    box.appendChild(close);
                    document.body.appendChild(box);
                }
                const area = box.querySelector("textarea");
                area.value = report;
                box.style.display = "flex";
                area.focus();
                area.select();
                try { area.setSelectionRange(0, report.length); } catch (e) { /* select() already took it */ }
                try { document.execCommand("copy"); } catch (e) { /* the selection stays for a manual copy */ }
            } catch (e) {
                warn("the report box could not open", e);
            }
        }
        importObject.env.loopy_report_copy = function (text_ptr, text_len) {
            const report = text(text_ptr, text_len);
            const generation = ++reportCopyGeneration;
            reportCopyStatus = 0;
            const selectForCopy = function () {
                if (generation !== reportCopyGeneration) return;
                reportCopyStatus = 2;
                showReportBox(report);
            };
            try {
                if (typeof navigator === "undefined" || !navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
                    selectForCopy();
                    return;
                }
                // This call happens synchronously while the game's Copy button handles the player's click.
                Promise.resolve(navigator.clipboard.writeText(report)).then(function () {
                    if (generation === reportCopyGeneration) reportCopyStatus = 1;
                }, selectForCopy);
            } catch (e) {
                selectForCopy();
            }
        };
        importObject.env.loopy_report_copy_status = function () { return reportCopyStatus; };
        importObject.env.loopy_report_copy_cancel = function () {
            reportCopyGeneration++;
            reportCopyStatus = 0;
        };
        importObject.env.loopy_report_box = function (text_ptr, text_len) {
            showReportBox(text(text_ptr, text_len));
        };
        importObject.env.loopy_report_box_close = function () {
            const box = document.getElementById("loopy_report_box");
            if (box) { box.style.display = "none"; }
        };
        // A button's paste (city goals Task 7, R1439). The game asks (`loopy_paste_ask`), then reads `loopy_paste_len` every frame
        // and takes the answer once (`loopy_paste_take`). The text comes from the browser's clipboard, which may ask the player
        // first, or from a box over the page to paste into where the browser refuses or has no such call. One answer is held, and
        // the count of asks keeps a late answer or refusal of an earlier one out.
        let pasteGeneration = 0;
        let pasteAnswer = null; // { bytes } for text, { shut: true } for a box shut, null for nothing yet.
        function hidePasteBox() {
            const box = document.getElementById("loopy_paste_box");
            if (box && box.style.display !== "none") {
                box.style.display = "none";
                if (canvas) { canvas.focus(); }
            }
        }
        function answerPaste(answer) {
            hidePasteBox();
            pasteAnswer = answer;
        }
        function buildPasteBox() {
            const box = document.createElement("div");
            box.id = "loopy_paste_box";
            box.style.cssText = "position:fixed;inset:0;z-index:2147483646;box-sizing:border-box;padding:max(8px,2vmin);" +
                "background:#1d1f19;color:#f2ead3;display:flex;flex-direction:column;gap:8px;font:16px/1.3 sans-serif";
            const note = document.createElement("div");
            note.textContent = "Paste the wants here.";
            const area = document.createElement("textarea");
            area.style.cssText = "flex:1;min-height:0;box-sizing:border-box;width:100%;font:16px/1.25 monospace;" +
                "white-space:pre;overflow:auto;background:#2a2c24;color:#f2ead3;border:1px solid #6b6a55;user-select:text;-webkit-user-select:text";
            // Stopped here: miniquad's own "paste" listener on the window would take the event, and the text with it.
            area.addEventListener("paste", function (e) {
                e.stopPropagation();
                e.preventDefault();
                const data = e.clipboardData || window.clipboardData;
                answerPaste({ bytes: encoder.encode(data ? data.getData("text/plain") : "") });
            });
            const row = document.createElement("div");
            row.style.cssText = "display:flex;gap:8px";
            const style = "font:inherit;padding:.4em 1em;background:#e8b64a;color:#1d1f19;border:0;border-radius:4px";
            const use = document.createElement("button");
            use.textContent = "Use this text";
            use.style.cssText = style;
            use.onclick = function () { answerPaste({ bytes: encoder.encode(area.value) }); };
            const close = document.createElement("button");
            close.textContent = "Close";
            close.style.cssText = style;
            close.onclick = function () { answerPaste({ shut: true }); };
            row.appendChild(use);
            row.appendChild(close);
            box.appendChild(note);
            box.appendChild(area);
            box.appendChild(row);
            document.body.appendChild(box);
            return box;
        }
        function showPasteBox() {
            try {
                const box = document.getElementById("loopy_paste_box") || buildPasteBox();
                const area = box.querySelector("textarea");
                area.value = "";
                box.style.display = "flex";
                area.focus();
            } catch (e) {
                warn("the paste box could not open", e);
                answerPaste({ shut: true });
            }
        }
        importObject.env.loopy_paste_ask = function () {
            const generation = ++pasteGeneration;
            hidePasteBox();
            pasteAnswer = null;
            const refused = function () {
                if (generation === pasteGeneration) { showPasteBox(); }
            };
            try {
                if (typeof navigator === "undefined" || !navigator.clipboard || typeof navigator.clipboard.readText !== "function") {
                    refused();
                    return;
                }
                // Called while the game handles the press, which the browser asks of a clipboard read.
                Promise.resolve(navigator.clipboard.readText()).then(function (value) {
                    if (generation === pasteGeneration) { pasteAnswer = { bytes: encoder.encode(value) }; }
                }, refused);
            } catch (e) {
                refused();
            }
        };
        // The text's length in UTF-8 bytes once it has come; -1 with nothing yet, -2 when the box was shut.
        importObject.env.loopy_paste_len = function () {
            if (pasteAnswer === null) {
                return -1;
            }
            return pasteAnswer.bytes ? pasteAnswer.bytes.length : -2;
        };
        // Copies the text into wasm memory when it fits and lets the answer go: the bytes copied, or -1.
        importObject.env.loopy_paste_take = function (dst_ptr, dst_len) {
            const answer = pasteAnswer;
            pasteAnswer = null;
            if (!answer || !answer.bytes || answer.bytes.length > dst_len) {
                return -1;
            }
            new Uint8Array(wasm_memory.buffer, dst_ptr, answer.bytes.length).set(answer.bytes);
            return answer.bytes.length;
        };
        // 1 when kept (for a park: in memory, and on its way to the database), 0 when
        // not.
        importObject.env.storage_set = function (key_ptr, key_len, val_ptr, val_len) {
            const key = text(key_ptr, key_len);
            if (isPark(key)) {
                return setPark(key, text(val_ptr, val_len), val_len) ? 1 : 0;
            }
            try {
                window.localStorage.setItem(key, text(val_ptr, val_len));
                return 1;
            } catch (e) {
                warn("could not keep " + key, e);
                return 0;
            }
        };

        // The value's length in UTF-8 bytes, or -1 when absent or unreadable.
        importObject.env.storage_len = function (key_ptr, key_len) {
            const key = text(key_ptr, key_len);
            try {
                const value = stored(key);
                return value === null ? -1 : encoder.encode(value).length;
            } catch (e) {
                warn("could not read " + key, e);
                return -1;
            }
        };

        // Copies the value into wasm memory and returns the bytes copied, or -1 when
        // absent, unreadable, or longer than dst_len (then nothing is copied).
        importObject.env.storage_get = function (key_ptr, key_len, dst_ptr, dst_len) {
            const key = text(key_ptr, key_len);
            try {
                const value = stored(key);
                const bytes = value === null ? null : encoder.encode(value);
                if (bytes === null || bytes.length > dst_len) {
                    return -1;
                }
                new Uint8Array(wasm_memory.buffer, dst_ptr, bytes.length).set(bytes);
                return bytes.length;
            } catch (e) {
                warn("could not read " + key, e);
                return -1;
            }
        };

        // 1 when there is a value `storage_get` cannot give as it is: the browser will not hand it over, or it is text
        // that UTF-8 cannot carry whole. 0 when there is none or it reads.
        importObject.env.storage_unreadable = function (key_ptr, key_len) {
            const key = text(key_ptr, key_len);
            try {
                const value = stored(key);
                return value === null || decoder.decode(encoder.encode(value)) === value ? 0 : 1;
            } catch (e) {
                warn("could not read " + key, e);
                return 1;
            }
        };

        // Keeps the value of one key under another too, as the browser has it. Not for a park, which the database keeps.
        // 1 when kept, 0 when not.
        importObject.env.storage_copy = function (from_ptr, from_len, to_ptr, to_len) {
            const from = text(from_ptr, from_len);
            const to = text(to_ptr, to_len);
            try {
                const value = isPark(from) || isPark(to) ? null : window.localStorage.getItem(from);
                if (value === null) {
                    return 0;
                }
                window.localStorage.setItem(to, value);
                return 1;
            } catch (e) {
                warn("could not keep " + to, e);
                return 0;
            }
        };

        // 1 while the browser keeps parks (the database is open), 0 when it will not
        // (a private window, blocked site data): the game still runs, and says so.
        importObject.env.loopy_parks_kept = function () {
            return db === null ? 0 : 1;
        };

        // The worst refusal of a park write since the last ask: 0 none, 1 refused,
        // 2 refused for space. Asking clears it.
        importObject.env.storage_trouble = function () {
            const t = trouble;
            trouble = 0;
            return t;
        };

        // Removes the value and every value under "key/" (a park is a folder of
        // values). 1 when they are gone, 0 when not.
        importObject.env.storage_remove = function (key_ptr, key_len) {
            const key = text(key_ptr, key_len);
            if (isPark(key + "/")) {
                if (db === null) {
                    return 0;
                }
                try {
                    write(key, null);
                } catch (e) {
                    refused("could not remove " + key, e);
                    return 0;
                }
                for (const k of Array.from(parks.keys())) {
                    if (k === key || k.startsWith(key + "/")) {
                        remember(k, null);
                    }
                }
                return 1;
            }
            try {
                for (const k of keysStarting(key + "/")) {
                    window.localStorage.removeItem(k);
                }
                window.localStorage.removeItem(key);
                return 1;
            } catch (e) {
                warn("could not remove " + key, e);
                return 0;
            }
        };

        // Every full key that starts with prefix, a line each, copied into wasm memory
        // when it fits in dst_len bytes. Returns their whole length, or -1.
        importObject.env.storage_list = function (prefix_ptr, prefix_len, dst_ptr, dst_len) {
            const prefix = text(prefix_ptr, prefix_len);
            try {
                const keys = Array.from(parks.keys()).filter((k) => k.startsWith(prefix));
                if (!isPark(prefix)) {
                    keys.push(...keysStarting(prefix));
                }
                const bytes = encoder.encode(keys.map((k) => k + "\n").join(""));
                if (bytes.length <= dst_len) {
                    new Uint8Array(wasm_memory.buffer, dst_ptr, bytes.length).set(bytes);
                }
                return bytes.length;
            } catch (e) {
                warn("could not list " + prefix, e);
                return -1;
            }
        };

        // The UTF-8 bytes the values under prefix take, for the performance panel.
        importObject.env.storage_bytes = function (prefix_ptr, prefix_len) {
            const prefix = text(prefix_ptr, prefix_len);
            let n = 0;
            for (const [k, s] of sizes) {
                if (k.startsWith(prefix)) {
                    n += s;
                }
            }
            return n;
        };

        // The site's storage use and quota in bytes, as the browser last estimated
        // them (asked again every 5 s); -1 when not known. For the performance panel.
        importObject.env.loopy_site_usage = function () {
            siteEstimate();
            return estimate ? estimate.usage : -1;
        };
        importObject.env.loopy_site_quota = function () {
            siteEstimate();
            return estimate ? estimate.quota : -1;
        };
        // 1 when the browser keeps the site's storage for good, 0 when it may clear it,
        // -1 not known.
        importObject.env.loopy_persisted = function () {
            return persisted === null ? -1 : persisted ? 1 : 0;
        };

        // The Escape menu's Download: the park's save text, handed to the browser as a
        // file of that name. The game runs it in the frame after the click, well within
        // the click's own permission to download. 1 when handed over.
        importObject.env.loopy_download = function (name_ptr, name_len, text_ptr, text_len) {
            const name = text(name_ptr, name_len);
            try {
                const url = URL.createObjectURL(new Blob([text(text_ptr, text_len)], { type: "application/octet-stream" }));
                const a = document.createElement("a");
                a.href = url;
                a.download = name;
                a.style.display = "none";
                document.body.appendChild(a);
                a.click();
                a.remove();
                setTimeout(() => URL.revokeObjectURL(url), 60000);
                console.info("loopy_storage: the park's file " + name + " is handed to the browser");
                return 1;
            } catch (e) {
                warn("could not download " + name, e);
                return 0;
            }
        };

        // Load Park's Load from file and Open scenario: the browser's file picker. The file is read once
        // picked and waits for the game (`loopy_file_len`, `loopy_file_take`). `max_bytes`
        // is the most a park file may be. 1 when the picker opened.
        importObject.env.loopy_pick_file = function (max_bytes) {
            try {
                maxFile = max_bytes > 0 ? max_bytes : Infinity;
                if (fileInput === null) {
                    fileInput = document.createElement("input");
                    fileInput.type = "file";
                    // Load Park's parks and Open scenario's scenarios (R1533): each caller refuses the other's in words.
                    fileInput.accept = ".park,.scenario";
                    fileInput.style.display = "none";
                    document.body.appendChild(fileInput);
                    fileInput.addEventListener("change", function () {
                        const f = fileInput.files && fileInput.files[0];
                        fileInput.value = "";
                        if (!f) {
                            return;
                        }
                        if (f.size > maxFile) {
                            picked = { error: "the file is " + f.size + " bytes, more than any park" };
                            return;
                        }
                        f.text().then(
                            (t) => (picked = { bytes: encoder.encode(t) }),
                            (e) => {
                                warn("could not read " + f.name, e);
                                picked = { error: e };
                            }
                        );
                    });
                }
                fileInput.click();
                return 1;
            } catch (e) {
                warn("could not open the file picker", e);
                return 0;
            }
        };

        // The 10,000-guest dev park (R1059): fetches a file beside the game by its relative address, only when the game asks (never
        // at load; the deploy publishes it as dev/aquazone-10k.park and the service worker leaves it to the network). It waits for
        // the game as a picked file does (`loopy_file_len`, `loopy_file_take`); a failed fetch, an answer that is not ok (a host's
        // 404 page) or one over `max_bytes` waits as an unreadable file. 1 when the fetch started.
        importObject.env.loopy_fetch_file = function (url_ptr, url_len, max_bytes) {
            try {
                maxFile = max_bytes > 0 ? max_bytes : Infinity;
                const url = text(url_ptr, url_len);
                picked = null;
                fetch(url, { cache: "no-cache" }).then(
                    (res) => {
                        if (!res.ok) {
                            warn("could not fetch " + url, "HTTP " + res.status);
                            picked = { error: "HTTP " + res.status };
                            return null;
                        }
                        const size = Number(res.headers.get("content-length"));
                        if (size > maxFile) {
                            picked = { error: "the file is " + size + " bytes, more than any park" };
                            return null;
                        }
                        return res.text().then((t) => {
                            picked = t.length > maxFile ? { error: "the file is more than any park" } : { bytes: encoder.encode(t) };
                        });
                    },
                    (e) => {
                        warn("could not fetch " + url, e);
                        picked = { error: e };
                    }
                ).catch((e) => {
                    warn("could not read " + url, e);
                    picked = { error: e };
                });
                return 1;
            } catch (e) {
                warn("could not start fetching " + text(url_ptr, url_len), e);
                return 0;
            }
        };

        // The picked file's length in UTF-8 bytes once it is read; -1 with none waiting,
        // -2 when it could not be read (or is far too big for a park).
        importObject.env.loopy_file_len = function () {
            if (picked === null) {
                return -1;
            }
            return picked.bytes ? picked.bytes.length : -2;
        };

        // Copies the picked file into wasm memory when it fits and lets it go: the bytes
        // copied, or -1.
        importObject.env.loopy_file_take = function (dst_ptr, dst_len) {
            const p = picked;
            picked = null;
            if (!p || !p.bytes || p.bytes.length > dst_len) {
                return -1;
            }
            new Uint8Array(wasm_memory.buffer, dst_ptr, p.bytes.length).set(p.bytes);
            return p.bytes.length;
        };

        // For development runs: the page address's query ("?script=settings-web"),
        // copied up to dst_len bytes. Returns its whole length, or -1.
        importObject.env.loopy_query = function (dst_ptr, dst_len) {
            try {
                const bytes = encoder.encode(window.location.search || "");
                new Uint8Array(wasm_memory.buffer, dst_ptr, Math.min(bytes.length, dst_len)).set(
                    bytes.subarray(0, dst_len)
                );
                return bytes.length;
            } catch (e) {
                warn("could not read the page address", e);
                return -1;
            }
        };

        // The walk a scripted page plays (R1572): the text the camera left in `window.loopy_walk` before this page's code ran
        // (scripts/web-shot.mjs), copied up to dst_len bytes. Returns its whole length, or -1 with none. It is looked at only when
        // the address names a script, so a player's page never reads it.
        importObject.env.loopy_walk = function (dst_ptr, dst_len) {
            try {
                if (!/[?&]script=[^&]/.test(window.location.search || "")) {
                    return -1;
                }
                const walk = window.loopy_walk;
                if (typeof walk !== "string") {
                    return -1;
                }
                const bytes = encoder.encode(walk);
                new Uint8Array(wasm_memory.buffer, dst_ptr, Math.min(bytes.length, dst_len)).set(
                    bytes.subarray(0, dst_len)
                );
                return bytes.length;
            } catch (e) {
                warn("could not read the page's walk", e);
                return -1;
            }
        };

        // 1 while the page is fullscreen, else 0. The player can leave fullscreen
        // with Escape at any moment, so the game asks every frame. A browser that
        // throws here reads as windowed, the game's own starting state on the web.
        importObject.env.loopy_is_fullscreen = function () {
            try {
                return document.fullscreenElement ? 1 : 0;
            } catch (e) {
                warnOnce("fullscreen", "could not read fullscreen", e);
                return 0;
            }
        };

        // 1 when the phone or browser is in dark mode. Asked once, at startup.
        importObject.env.loopy_prefers_dark = function () {
            try {
                return window.matchMedia("(prefers-color-scheme: dark)").matches ? 1 : 0;
            } catch (e) {
                return 0;
            }
        };

        importObject.env.loopy_wake_lock = function (running) {
            const wanted = !!running;
            if (wanted !== wakeWanted) {
                wakeWanted = wanted;
                updateWake();
            }
        };

        // A short buzz where the page has one (tablet touch Task 5). `navigator.vibrate` is missing on iPhone Safari; a
        // refusal or a throw reads as no buzz.
        importObject.env.loopy_can_buzz = function () {
            try {
                return typeof navigator.vibrate === "function" ? 1 : 0;
            } catch (e) {
                warnOnce("buzz", "could not read the vibration", e);
                return 0;
            }
        };
        importObject.env.loopy_buzz = function (ms) {
            try {
                return typeof navigator.vibrate === "function" && navigator.vibrate(ms) ? 1 : 0;
            } catch (e) {
                warnOnce("buzz", "could not buzz", e);
                return 0;
            }
        };

        // 1 on a touch screen: some touch point and a coarse main pointer (a finger). A touch
        // laptop, whose main pointer is the trackpad, reads 0. Asked once, at startup.
        importObject.env.loopy_touch_screen = function () {
            try {
                return navigator.maxTouchPoints > 0 && window.matchMedia("(pointer: coarse)").matches ? 1 : 0;
            } catch (e) {
                warnOnce("touch", "could not read the touch screen", e);
                return 0;
            }
        };

        // A clock finer than `Date.now()`, which miniquad's `date::now` reads and which
        // is whole milliseconds: the performance panel times a sim step in a fraction
        // of one (`perf/clock.rs`). Seconds, as a float.
        importObject.env.loopy_now = function () {
            return performance.now() / 1000.0;
        };

        // The Speed test's probe (`perf/probe.rs`, phone speed Task 13): what only the page can measure of a frame. It is on
        // only while a Speed test runs, and then it wraps three things and puts each back when the test ends:
        //   - `requestAnimationFrame`, to time the idle from the end of one frame's callback (miniquad asks for the next
        //     frame as its callback ends) to the start of the next: the frame's wait;
        //   - the context's draw calls, to count the batches a frame sends;
        //   - a `TIME_ELAPSED` query from one frame's start to the next, where the browser has
        //     `EXT_disjoint_timer_query_webgl2` (or, on the WebGL 1 context miniquad asks for, `EXT_disjoint_timer_query`,
        //     the same timer under its older names): the GPU's time for a frame, answered a few frames late.
        // miniquad puts its own draw functions on a WebGL 1 context (the instanced ones, from ANGLE's extension), so a
        // wrapped function is put back as it was found, never just deleted.
        // The game asks once a frame, at the frame's start (`loopy_probe_frame`), so the numbers are the frame before's.
        const probe = { on: false, raf: null, kept: [], timer: null, open: null, queries: [], idle: NaN, draws: 0, last: [NaN, NaN, NaN] };
        const PROBE_DRAWS = ["drawElements", "drawArrays", "drawElementsInstanced", "drawArraysInstanced"];
        function probeGl() {
            return typeof gl !== "undefined" && gl ? gl : null;
        }
        // The GPU timer under one set of names, or null: WebGL 2's queries are the context's, WebGL 1's the extension's.
        function probeTimer(g) {
            if (typeof WebGL2RenderingContext !== "undefined" && g instanceof WebGL2RenderingContext) {
                const ext = g.getExtension("EXT_disjoint_timer_query_webgl2");
                return ext && {
                    create: function () { return g.createQuery(); },
                    begin: function (q) { g.beginQuery(ext.TIME_ELAPSED_EXT, q); },
                    end: function () { g.endQuery(ext.TIME_ELAPSED_EXT); },
                    ready: function (q) { return g.getQueryParameter(q, g.QUERY_RESULT_AVAILABLE); },
                    ns: function (q) { return g.getQueryParameter(q, g.QUERY_RESULT); },
                    drop: function (q) { g.deleteQuery(q); },
                    disjoint: function () { return g.getParameter(ext.GPU_DISJOINT_EXT); },
                };
            }
            const ext = g.getExtension("EXT_disjoint_timer_query");
            return ext && {
                create: function () { return ext.createQueryEXT(); },
                begin: function (q) { ext.beginQueryEXT(ext.TIME_ELAPSED_EXT, q); },
                end: function () { ext.endQueryEXT(ext.TIME_ELAPSED_EXT); },
                ready: function (q) { return ext.getQueryObjectEXT(q, ext.QUERY_RESULT_AVAILABLE_EXT); },
                ns: function (q) { return ext.getQueryObjectEXT(q, ext.QUERY_RESULT_EXT); },
                drop: function (q) { ext.deleteQueryEXT(q); },
                disjoint: function () { return g.getParameter(ext.GPU_DISJOINT_EXT); },
            };
        }
        function probeOff() {
            if (!probe.on) return;
            probe.on = false;
            try {
                if (probe.raf) window.requestAnimationFrame = probe.raf;
                for (const k of probe.kept) {
                    if (k.own) k.g[k.name] = k.draw;
                    else delete k.g[k.name];
                }
                const t = probe.timer;
                if (t) {
                    if (probe.open) {
                        t.end();
                        t.drop(probe.open);
                    }
                    for (const q of probe.queries) t.drop(q);
                }
            } catch (e) {
                warn("could not stop the speed test's probe", e);
            }
            probe.raf = null;
            probe.kept = [];
            probe.timer = null;
            probe.open = null;
            probe.queries = [];
        }
        // On (1) or off (0). On answers 1 when the browser has the GPU timer, else 0.
        importObject.env.loopy_probe = function (on) {
            probeOff();
            if (!on) return 0;
            try {
                probe.on = true;
                probe.idle = NaN;
                probe.draws = 0;
                probe.last = [NaN, NaN, NaN];
                const raf = window.requestAnimationFrame;
                probe.raf = raf;
                window.requestAnimationFrame = function (callback) {
                    const asked = performance.now();
                    return raf.call(window, function (t) {
                        probe.idle = performance.now() - asked;
                        return callback(t);
                    });
                };
                const g = probeGl();
                if (g) {
                    for (const name of PROBE_DRAWS) {
                        const draw = g[name];
                        if (typeof draw !== "function") continue;
                        probe.kept.push({ g: g, name: name, draw: draw, own: Object.prototype.hasOwnProperty.call(g, name) });
                        g[name] = function () {
                            probe.draws += 1;
                            return draw.apply(g, arguments);
                        };
                    }
                    probe.timer = probeTimer(g) || null;
                }
                return probe.timer ? 1 : 0;
            } catch (e) {
                warn("could not start the speed test's probe", e);
                return 0;
            }
        };
        // A frame begins: the frame before's numbers are closed and kept for `loopy_probe_get`.
        importObject.env.loopy_probe_frame = function () {
            if (!probe.on) return;
            let gpu = NaN;
            try {
                const t = probe.timer;
                if (t) {
                    if (probe.open) {
                        t.end();
                        probe.queries.push(probe.open);
                        probe.open = null;
                    }
                    // A disjoint GPU (a throttle, a context switch) spoils every answer that is ready now.
                    const disjoint = t.disjoint();
                    while (probe.queries.length && t.ready(probe.queries[0])) {
                        const q = probe.queries.shift();
                        if (!disjoint) gpu = t.ns(q) / 1e6;
                        t.drop(q);
                    }
                    // No more than a few questions wait at once: a browser that never answers is not asked forever.
                    if (probe.queries.length < 8) {
                        probe.open = t.create();
                        t.begin(probe.open);
                    }
                }
            } catch (e) {
                warnOnce("probe", "the speed test's GPU timer failed", e);
                probe.timer = null;
                probe.open = null;
            }
            probe.last = [probe.idle, probe.draws, gpu];
            probe.idle = NaN;
            probe.draws = 0;
        };
        // The frame before's number: 0 the wait in ms, 1 the draw calls, 2 the GPU's ms. NaN when there is none.
        importObject.env.loopy_probe_get = function (what) {
            const v = probe.on ? probe.last[what] : NaN;
            return typeof v === "number" ? v : NaN;
        };
        // The cores the page reports, for the Speed test's head; NaN where the browser does not say.
        importObject.env.loopy_cores = function () {
            try {
                const n = navigator.hardwareConcurrency;
                return typeof n === "number" ? n : NaN;
            } catch (e) {
                return NaN;
            }
        };
        // Whether the page is cross-origin isolated (ten thousand guests Task 9a), for the Speed test's head: 1 or 0.
        importObject.env.loopy_isolated = function () {
            try {
                return window.crossOriginIsolated === true ? 1 : 0;
            } catch (e) {
                return 0;
            }
        };
        // The browser's user agent, for the Speed test's head (`probe::browser_short` reads it in short): copied up to
        // dst_len bytes. Returns its whole length, or -1.
        importObject.env.loopy_user_agent = function (dst_ptr, dst_len) {
            try {
                const bytes = encoder.encode(navigator.userAgent || "");
                new Uint8Array(wasm_memory.buffer, dst_ptr, Math.min(bytes.length, dst_len)).set(bytes.subarray(0, dst_len));
                return bytes.length;
            } catch (e) {
                return -1;
            }
        };

        // The page's JavaScript heap in bytes for the speed test (`perf/clock.rs`); NaN where the browser has no number.
        importObject.env.loopy_js_heap = function () {
            try {
                return performance.memory ? performance.memory.usedJSHeapSize : NaN;
            } catch (e) {
                return NaN;
            }
        };

        // A text field has the keyboard on a touch screen (1), or lets go (0): a hidden input
        // takes the page's focus so the phone's keyboard comes up, and what is typed on it goes
        // back to the game as the key events the canvas would have sent (`textField`).
        importObject.env.loopy_text_field = function (open) {
            try {
                textField(open === 1);
            } catch (e) {
                warnOnce("text field", "could not raise the keyboard", e);
            }
        };

        // Where the open field is (CSS pixels from the canvas's corner): the armed touchend focuses
        // the box only for a tap inside it, so the tap that dismisses the field raises nothing.
        importObject.env.loopy_text_rect = function (x, y, w, h) {
            textRect = { x, y, w, h };
        };

        // 1 while the hidden input has the focus (the keyboard is up), else 0.
        // On a touch screen it is 1 only once the box was focused inside a tap's own handler: a
        // browser that takes a frame's focus without raising the keyboard (the Kindle's Silk) leaves
        // the box active and the keyboard down, and that must read as "Tap here to type" (BUGS b278).
        importObject.env.loopy_typing_focused = function () {
            return typing && document.activeElement === typing && (gestureFocused || !touched) ? 1 : 0;
        };

        // 1 while the pointer is over the page, 0 once it has left, so the park never
        // scrolls at an edge the pointer is no longer at. A throw reads as outside:
        // no edge scrolling is the safe side.
        importObject.env.loopy_pointer_inside = function () {
            try {
                return pointerInside ? 1 : 0;
            } catch (e) {
                warnOnce("pointer", "could not read the pointer", e);
                return 0;
            }
        };
    }

    // The hidden input that brings up a touch screen's keyboard. It holds SENTINEL, so a
    // Backspace on an empty box still changes it; each input event is the value's change from
    // SENTINEL: shorter is that many Backspaces, longer is the letters added, each sent to the
    // game as miniquad's own `key_press` (a letter) or `key_down` and `key_up` (Backspace). The
    // keys a name field uses besides letters are passed on: Enter (the keyboard's Go or Done
    // key too), Escape and the arrows. The browser needs the focus call inside a tap on iOS;
    // the game calls a frame after it, which Android's Chrome allows (BUGS b61).
    const SENTINEL = "~~~~~~~~";
    const KEYS = { Enter: 257, Escape: 256, ArrowLeft: 263, ArrowRight: 262, ArrowUp: 265, ArrowDown: 264, Home: 268, End: 269 };
    let typing = null;
    let textRect = null;
    // What has been sent to the game of the box's letters since its last reset (see `feed`).
    let sent = "";

    function tap(code) {
        wasm_exports.key_down(code, 0, false);
        wasm_exports.key_up(code, 0);
    }

    function typingBox() {
        if (typing) {
            return typing;
        }
        const box = document.createElement("input");
        box.id = "loopy_typing";
        box.type = "text";
        box.setAttribute("autocomplete", "off");
        box.setAttribute("autocorrect", "off");
        box.setAttribute("autocapitalize", "off");
        box.setAttribute("spellcheck", "false");
        box.setAttribute("enterkeyhint", "done");
        box.setAttribute("aria-label", "Type a name");
        // Not display:none (a hidden box cannot take focus), and 16px so iOS does not zoom.
        box.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;border:0;padding:0;margin:0;font-size:16px;";
        const reset = () => {
            box.value = SENTINEL;
            box.setSelectionRange(SENTINEL.length, SENTINEL.length);
        };
        // An Android
        // keyboard composes: the word is in the box, and revised, before it is final. So the game is
        // fed as she types: the difference between the box and `sent`, as Backspaces for what was
        // taken back and key presses for what is new, on every input and composition event. The box
        // is reset to SENTINEL only when nothing is composing, so no letter is sent twice.
        const feed = (composing) => {
            const v = box.value;
            if (v.length < SENTINEL.length) {
                for (let i = v.length; i < SENTINEL.length; i++) {
                    tap(259);
                }
                sent = "";
                reset();
                return;
            }
            const cur = Array.from(v.slice(SENTINEL.length));
            const was = Array.from(sent);
            let k = 0;
            while (k < cur.length && k < was.length && cur[k] === was[k]) {
                k++;
            }
            for (let i = k; i < was.length; i++) {
                tap(259);
            }
            for (const ch of cur.slice(k)) {
                wasm_exports.key_press(ch.codePointAt(0));
            }
            if (composing) {
                sent = cur.join("");
            } else {
                sent = "";
                reset();
            }
        };
        // The keyboard put away (back button, hide key) while the field stays open: the next tap in the
        // field focuses the box again inside the tap. The deliberate blur before that refocus sets the
        // flag again right after it.
        box.addEventListener("blur", () => { gestureFocused = false; });
        box.addEventListener("input", (e) => feed(e.isComposing));
        box.addEventListener("compositionupdate", () => feed(true));
        box.addEventListener("compositionend", () => feed(false));
        // Every key that makes no text goes to the game as miniquad's own key events, with its
        // modifiers (Delete, the arrows, Home, End, Enter, Escape, and chords with Ctrl, Meta or
        // Alt, so select-all and Delete work on a touch-capable laptop). Letters stay on the
        // input events above, so none arrives twice; so does a plain Backspace (the value shrinks).
        const mods = (e) => (e.shiftKey ? 1 : 0) | (e.ctrlKey || e.metaKey ? 2 : 0) | (e.altKey ? 4 : 0);
        const isText = (e) => e.key.length === 1 && !(e.ctrlKey || e.metaKey || e.altKey);
        const keyOf = (e) => (typeof into_sapp_keycode === "function" ? into_sapp_keycode(e.code) : 0) || 0;
        box.addEventListener("keydown", (e) => {
            if (e.isComposing || e.key === "Process" || e.key === "Unidentified" || isText(e)) {
                return;
            }
            if (e.key === "Backspace" && !(e.ctrlKey || e.metaKey || e.altKey)) {
                return;
            }
            const code = keyOf(e);
            if (code) {
                e.preventDefault();
                wasm_exports.key_down(code, mods(e), e.repeat);
            } else if (KEYS[e.key] !== undefined) {
                // A soft keyboard's Go or Done key has no code: a whole press at once.
                e.preventDefault();
                tap(KEYS[e.key]);
            }
        });
        box.addEventListener("keyup", (e) => {
            const code = keyOf(e);
            if (code && !isText(e) && !(e.key === "Backspace" && !(e.ctrlKey || e.metaKey || e.altKey))) {
                wasm_exports.key_up(code, mods(e));
            }
        });
        reset();
        document.body.appendChild(box);
        typing = box;
        return box;
    }

    // iOS raises the keyboard only for a focus made inside a tap's own handler, and the game opens
    // a field a frame after the tap. So the first tap after a field opens focuses the box
    // synchronously, from a touchend listener of our own added after miniquad's (`armed`); the
    // game says "Tap here to type" until the box has the focus (`loopy_typing_focused`).
    let armed = false;
    let listening = false;
    // Whether a finger has touched the page, and whether the box was focused inside a tap since its
    // field opened (see `loopy_typing_focused`).
    let touched = false;
    let gestureFocused = false;
    // Known from the first finger on the page, so a field that opens after the Name tap already waits for the keyboard.
    window.addEventListener("touchstart", () => { touched = true; }, { capture: true, passive: true });

    function arm() {
        if (listening) {
            return;
        }
        listening = true;
        if (canvas) {
            canvas.addEventListener("touchend", (e) => {
                touched = true;
                // The box may already be the active element from the game's own focus a frame after
                // the field opened; a browser can take that without raising the keyboard (Silk), so
                // the first tap in the field focuses it again, inside the tap, until one has.
                if (!armed || !typing || gestureFocused) {
                    return;
                }
                // Only a tap inside the field (and its hint row) raises the keyboard; the tap that
                // dismisses the field must not flash it.
                const t = e.changedTouches && e.changedTouches[0];
                if (textRect && t) {
                    const c = canvas.getBoundingClientRect();
                    const x = t.clientX - c.left;
                    const y = t.clientY - c.top;
                    if (x < textRect.x || y < textRect.y || x > textRect.x + textRect.w || y > textRect.y + textRect.h) {
                        return;
                    }
                }
                if (document.activeElement === typing) {
                    typing.blur();
                }
                typing.focus({ preventScroll: true });
                typing.setSelectionRange(SENTINEL.length, SENTINEL.length);
                gestureFocused = true;
            });
        }
    }

    function textField(open) {
        const box = typingBox();
        arm();
        armed = open;
        gestureFocused = false;
        if (open) {
            sent = "";
            box.value = SENTINEL;
            // Works where the browser lets a frame's focus raise the keyboard (Android's Chrome);
            // where it does not (iOS), the next tap's touchend above does it.
            box.focus({ preventScroll: true });
            box.setSelectionRange(SENTINEL.length, SENTINEL.length);
        } else {
            textRect = null;
            box.blur();
            if (canvas) {
                canvas.focus();
            }
        }
    }

    function siteEstimate() {
        const now = performance.now();
        if (now - estimatedAt < 5000) {
            return;
        }
        estimatedAt = now;
        try {
            if (navigator.storage && navigator.storage.estimate) {
                navigator.storage.estimate().then((e) => (estimate = e), () => {});
            }
        } catch (e) {}
    }

    // The two questions above are asked every frame, so each warns only the first
    // time it fails.
    const warned = {};
    function warnOnce(key, what, e) {
        if (!warned[key]) {
            warned[key] = true;
            warn(what, e);
        }
    }

    // Leaving the page (closing the tab, a reload, another address) or hiding it
    // (another tab, a minimized window) saves the park. A hidden or closing page gets
    // no more frames of its own, so the game is told, then run one frame at once, in
    // which it writes its autosave (main.rs, `App::page_hidden`). Once each time the
    // page goes: a closing tab is hidden first, then left.
    // A page being left (not merely hidden) may be stopped before the database has
    // the park, so on pagehide the writes still on their way also go into the journal.
    let leftSaved = false;
    function leaving() {
        if (leftSaved || typeof wasm_exports === "undefined" || !wasm_exports || !wasm_exports.loopy_page_hidden) {
            return;
        }
        leftSaved = true;
        try {
            wasm_exports.loopy_page_hidden();
            wasm_exports.frame();
        } catch (e) {
            warn("could not save the park on leaving", e);
        }
    }
    // Mobile browsers often send only visibilitychange before they freeze or end a
    // page, so the journal is written on hiding too; `syncJournal` lets it go once the
    // writes land.
    document.addEventListener("visibilitychange", function () {
        if (document.hidden) {
            leaving();
            journal();
        } else {
            leftSaved = false;
        }
    });
    window.addEventListener("pagehide", function () {
        leaving();
        journal();
    });

    // No button or key the game heard go down is lost on its way up. The loader hears
    // a release only on the canvas, so a release the browser's own menu took (a
    // right-click to pan opened it), or one let go off the page, never reached the
    // game, which then held the button down for good: the view panned with every
    // move until a reload (Blaine, 2026-09-30). So the browser's menu never opens over
    // the game, a release anywhere else in the window is told to the game, and
    // losing focus (another tab, another app) lets go of everything still held.
    // `scripts/web-input-check.js` checks each.
    const heldButtons = new Set();
    const heldKeys = new Set();
    let lastX = 0;
    let lastY = 0;
    const gameReady = () => typeof wasm_exports !== "undefined";
    const letGoButton = function (button) {
        if (heldButtons.delete(button) && gameReady()) {
            const p = mouse_relative_position(lastX, lastY);
            wasm_exports.mouse_up(p.x, p.y, into_sapp_mousebutton(button));
        }
    };
    const letGoKey = function (code) {
        if (heldKeys.delete(code) && gameReady()) {
            wasm_exports.key_up(into_sapp_keycode(code), 0);
        }
    };
    if (canvas) {
        canvas.addEventListener("contextmenu", function (e) {
            e.preventDefault();
        });
        canvas.addEventListener("mousedown", function (e) {
            heldButtons.add(e.button);
        });
        canvas.addEventListener("keydown", function (e) {
            heldKeys.add(e.code);
        });
    }
    window.addEventListener("mouseup", function (e) {
        lastX = e.clientX;
        lastY = e.clientY;
        if (e.target === canvas) {
            heldButtons.delete(e.button); // the loader told the game
        } else {
            letGoButton(e.button);
        }
    });
    window.addEventListener("keyup", function (e) {
        if (e.target === canvas) {
            heldKeys.delete(e.code);
        } else {
            letGoKey(e.code);
        }
    });
    window.addEventListener("blur", function () {
        Array.from(heldButtons).forEach(letGoButton);
        Array.from(heldKeys).forEach(letGoKey);
    });

    // The pointer is over the page from its first move there until it leaves the
    // window (a mouseout with nowhere to go).
    let pointerInside = false;
    document.addEventListener("mousemove", function (e) {
        pointerInside = true;
        lastX = e.clientX;
        lastY = e.clientY;
    });
    document.addEventListener("mouseout", function (e) {
        if (!e.relatedTarget) {
            pointerInside = false;
        }
    });

    // A hidden page goes quiet. Browsers stop a hidden page's frames, so the game
    // cannot fade its own sound then, and Web Audio would play its loops on (the
    // title song, the crowd, the carousel) behind another tab. So the page does it:
    // every AudioContext the page makes plays through one gain node of ours, put in
    // place of the context's `destination`, which fades to silence when the page
    // is hidden and back when it shows. A context it hushed is also suspended, so a
    // hidden tab costs no audio work. Native builds have no page and are untouched.
    const FADE_S = 0.2;
    const hushed = [];
    try {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        let proto = Ctx && Ctx.prototype;
        let real = null;
        for (; proto && !real; proto = Object.getPrototypeOf(proto)) {
            const d = Object.getOwnPropertyDescriptor(proto, "destination");
            real = d && d.get;
        }
        if (!real) {
            throw new Error("this browser's AudioContext has no destination to wrap");
        }
        Object.defineProperty(Ctx.prototype, "destination", {
            configurable: true,
            get: function () {
                if (!this.loopy_gain) {
                    this.loopy_gain = this.createGain();
                    this.loopy_gain.gain.value = document.hidden ? 0 : 1;
                    this.loopy_gain.connect(real.call(this));
                    hushed.push(this);
                }
                return this.loopy_gain;
            },
        });
        const rampTo = function (ctx, level) {
            const gain = ctx.loopy_gain.gain;
            const t = ctx.currentTime;
            gain.cancelScheduledValues(t);
            gain.setValueAtTime(gain.value, t);
            gain.linearRampToValueAtTime(level, t + FADE_S);
        };
        // A shown page whose context is not running (our hush, the browser's own
        // suspend on an app switch, Safari's "interrupted") tries resume() now and on
        // every later tap, click or key, until it runs; a refusal is tried again on the
        // next gesture. Nothing resumes while the page is hidden (b214).
        // resume() on a context not yet allowed to start stays pending until a gesture,
        // so no call is skipped for a pending one: every show and gesture calls it.
        // While running, the gain is always ramped to 1 (it cancels a ramp to 0).
        const wake = function () {
            if (document.hidden) {
                return;
            }
            for (const ctx of hushed) {
                try {
                    if (ctx.state === "running") {
                        rampTo(ctx, 1);
                    } else {
                        ctx.loopy_suspended = false;
                        ctx.resume().then(
                            function () {
                                if (!document.hidden) {
                                    rampTo(ctx, 1);
                                }
                            },
                            function (e) {
                                warn("could not bring the sound back", e);
                            }
                        );
                    }
                } catch (e) {
                    warn("could not bring the sound back", e);
                }
            }
        };
        document.addEventListener("visibilitychange", function () {
            if (!document.hidden) {
                wake();
                return;
            }
            for (const ctx of hushed) {
                try {
                    rampTo(ctx, 0);
                    setTimeout(function () {
                        if (document.hidden && ctx.state === "running") {
                            ctx.loopy_suspended = true;
                            ctx.suspend();
                        }
                    }, FADE_S * 1000 + 50);
                } catch (e) {
                    warn("could not quiet the sound", e);
                }
            }
        });
        for (const type of ["pointerdown", "touchend", "click", "keydown"]) {
            document.addEventListener(type, wake, true);
        }
    } catch (e) {
        warn("the sound will not quiet in a hidden tab", e);
    }

    // For checks from the outside (a development tool): each context's state and
    // the level of its gain.
    window.loopy_sound_state = function () {
        return hushed.map(function (ctx) {
            return { state: ctx.state, gain: ctx.loopy_gain.gain.value };
        });
    };

    miniquad_add_plugin({ register_plugin: register_plugin, name: "loopy_storage", version: 2 });
})();
