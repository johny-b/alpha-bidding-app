// Start-up download with real progress. The list of files and their TRUE sizes come from model/manifest.json (files
// shared by all networks) and model/networks.json (the networks: label, description, their own files, bank), both
// written by build/make_manifest.py: hosts may compress responses, so Content-Length can be the compressed size or
// absent; we count the bytes actually read from each response stream (always the decoded bytes) against the manifest.
// A download session (loadFiles) counts only its own files: the start-up = shared files + the selected network's
// files; switching to another network later = that network's files only (same progress panel).
// Plain GETs of the same URLs (default cache mode): the browser's HTTP cache serves return visits.
// Files that finished stay in memory, so a retry after a failure only fetches what is still missing.
// The byte count never goes down: a file downloaded again (after an interruption) counts only beyond what it had
// reached, and the page shows an activity state meanwhile.

const MANIFEST = "model/manifest.json";
const NETWORKS = "model/networks.json";

export class LoadError extends Error {
  constructor(msg, transient = false) { super(msg); this.transient = transient; } // transient: worth one automatic retry
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Loader {
  constructor(base, onProgress) {
    this.base = base;
    this.onProgress = onProgress; // ({loaded, total, files, done}) -> void
    this.manifest = null; // shared start-up files (format 2)
    this.networks = null; // model/networks.json
    this.set = []; // the files of the current download session (progress counts these)
    this.got = new Map(); // path -> bytes read so far (in-flight or done)
    this.done = new Map(); // path -> Uint8Array | null (optional file absent)
    this.inflight = new Map(); // path -> Promise
    this.redo = new Set(); // files being downloaded again, still below the bytes counted before
  }

  url(path) { return new URL(path, this.base).href; }

  get total() {
    let t = 0;
    for (const f of this.set) t += Math.max(f.bytes, this.got.get(f.path) || 0);
    return t;
  }

  get loaded() { let n = 0; for (const f of this.set) n += this.got.get(f.path) || 0; return n; }

  report() {
    if (!this.onProgress || !this.set.length) return;
    this.onProgress({ loaded: this.loaded, total: this.total, files: this.set.length,
      done: this.set.filter((f) => this.done.has(f.path)).length, again: [...this.redo] });
  }

  async _json(path) {
    let r;
    try { r = await fetch(this.url(path)); }
    catch (e) { throw new LoadError("cannot reach the server (are you offline?)"); }
    if (!r.ok) throw new LoadError(`cannot load the file list (${path}: HTTP ${r.status})`);
    return r.json();
  }

  async loadManifest() {
    if (!this.manifest) {
      const [m, n] = await Promise.all([this._json(MANIFEST), this._json(NETWORKS)]);
      if (m.format !== 2 || !Array.isArray(m.files)) throw new LoadError(`unknown file list format (${MANIFEST})`);
      if (!n || !Array.isArray(n.networks) || !n.networks.length) throw new LoadError(`no network listed (${NETWORKS})`);
      this.manifest = m; this.networks = n;
    }
    return this.manifest;
  }

  // the entry of model/networks.json for `id` (unknown id or none: the default network)
  network(id) {
    const ns = this.networks.networks;
    return ns.find((x) => x.id === id) || ns.find((x) => x.id === this.networks.default) || ns[0];
  }

  // the files a fresh start with network `id` needs: shared + that network's
  startupFiles(id) { return [...this.manifest.files, ...this.network(id).files]; }

  // one download session: Map path -> Uint8Array (null for an absent optional file) of all files in `list`
  async loadFiles(list) {
    await this.loadManifest();
    this.set = list;
    this.report();
    await Promise.all(list.map((f) => this.file(f)));
    this.report();
    return this.done;
  }

  // start-up (shared files + network `id`, default: the manifest's default network)
  async loadAll(id = undefined) {
    await this.loadManifest();
    return this.loadFiles(this.startupFiles(id));
  }

  file(f) {
    if (this.done.has(f.path)) return Promise.resolve(this.done.get(f.path));
    if (!this.inflight.has(f.path)) {
      const p = this._get(f).then((buf) => { this.done.set(f.path, buf); return buf; })
        .finally(() => { this.inflight.delete(f.path); this.redo.delete(name(f)); });
      this.inflight.set(f.path, p);
    }
    return this.inflight.get(f.path);
  }

  async _get(f) {
    let buf = await this._fetchRetry(f, undefined);
    if (buf === null) return null;
    if (!(await this._matches(f, buf))) { // a stale cached copy after an update, or a truncated response that ended
      // like a complete one (no Content-Length) and was cached: fetch once more from the server, bypassing the cache
      // ("no-cache" would revalidate: 304 -> the same cached copy)
      buf = await this._fetchRetry(f, "reload");
      if (buf !== null && !(await this._matches(f, buf)))
        throw new LoadError(`${name(f)} does not match the expected file (${buf.length} bytes, expected ${f.bytes})`);
    }
    return buf;
  }

  async _matches(f, buf) {
    if (buf.length !== f.bytes) return false;
    const subtle = globalThis.crypto && globalThis.crypto.subtle; // absent outside secure contexts: size check only
    if (!f.sha256 || !subtle) return true;
    const h = new Uint8Array(await subtle.digest("SHA-256", buf));
    return Array.from(h, (x) => x.toString(16).padStart(2, "0")).join("") === f.sha256;
  }

  async _fetchRetry(f, cache) { // one automatic retry after a network error or an interrupted download
    try { return await this._fetch(f, cache); }
    catch (e) {
      if (!(e instanceof LoadError && e.transient)) throw e;
      await sleep(1000);
      return await this._fetch(f, cache);
    }
  }

  async _fetch(f, cache) {
    const floor = this.got.get(f.path) || 0; // counted before (an earlier, interrupted attempt)
    const count = (n) => {
      this.got.set(f.path, Math.max(floor, n));
      if (n < floor) this.redo.add(name(f)); else this.redo.delete(name(f));
      this.report();
    };
    let r;
    try { r = await fetch(this.url(f.path), cache ? { cache } : undefined); }
    catch (e) { throw new LoadError(`could not download ${name(f)} (network error — are you offline?)`, true); }
    if (!r.ok) {
      if (f.optional && r.status === 404) return null;
      throw new LoadError(`could not download ${name(f)} (HTTP ${r.status})`, r.status >= 500);
    }
    count(0);
    if (!r.body) { // no streams: whole body at once
      const b = new Uint8Array(await r.arrayBuffer());
      count(b.length);
      return b;
    }
    const reader = r.body.getReader();
    let buf = new Uint8Array(f.bytes), n = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (n + value.length > buf.length) { // larger than the manifest says: grow (checked afterwards)
          const nb = new Uint8Array(Math.max(buf.length * 2, n + value.length));
          nb.set(buf.subarray(0, n)); buf = nb;
        }
        buf.set(value, n);
        n += value.length;
        count(n);
      }
    } catch (e) {
      throw new LoadError(`the download of ${name(f)} was interrupted (${e && e.message ? e.message : e})`, true);
    }
    return n === buf.length ? buf : buf.slice(0, n);
  }
}

function name(f) { return f.path.split("/").pop(); }
