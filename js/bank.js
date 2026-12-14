// The bank as static data (format: bank/<network id>/bank.json, written by build/export_bank.py).
// Deals are stored in auction order, so the deals whose auction starts with a prefix form one contiguous range;
// the prefix index (sharded JSON) gives a prefix's range and, for prefixes with many deals, a precomputed summary of
// the hands of the player who made its last call (smaller prefixes: located via the auction tails of their "group",
// summary computed here from all their hands). Hands are read with HTTP Range requests (whole-file fallback if the server ignores Range).

const POW = [1, 256, 65536, 16777216, 4294967296];
const BINOM = []; // BINOM[n][k], exact in doubles (C(52,13) < 2^53)
for (let n = 0; n <= 52; n++) {
  BINOM.push(new Array(14).fill(0));
  for (let k = 0; k <= 13; k++) {
    if (k === 0) BINOM[n][k] = 1;
    else if (n === 0) BINOM[n][k] = 0;
    else BINOM[n][k] = BINOM[n - 1][k - 1] + BINOM[n - 1][k];
  }
}
const HCP_OF_RANK = [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4];

// rank -> hand as {lo, hi} bit masks (cards 0..31 in lo, 32..51 in hi) plus the card list
export function unrank(r) {
  const cards = new Array(13);
  let c = 51;
  for (let i = 13; i >= 1; i--) {
    while (BINOM[c][i] > r) c--;
    cards[i - 1] = c;
    r -= BINOM[c][i];
    c--;
  }
  let lo = 0, hi = 0;
  for (const x of cards) { if (x < 32) lo |= 1 << x; else hi |= 1 << (x - 32); }
  return { lo: lo >>> 0, hi: hi >>> 0, cards };
}
export function handFeatures(cards) { // HCP, lengths in PBN order S H D C
  const len = [0, 0, 0, 0];
  let hcp = 0;
  for (const c of cards) { len[3 - Math.floor(c / 13)]++; hcp += HCP_OF_RANK[c % 13]; }
  return { hcp, len };
}
export function maskOf(cards) {
  let lo = 0, hi = 0;
  for (const x of cards) { if (x < 32) lo |= 1 << x; else hi |= 1 << (x - 32); }
  return { lo: lo >>> 0, hi: hi >>> 0 };
}

// evenly spaced blocks over a range: [[offset, length], ...]
export function spreadBlocks(start, count, cap, blocks) {
  if (count <= cap) return [[start, count]];
  const len = Math.floor(cap / blocks);
  const out = [];
  for (let b = 0; b < blocks; b++) out.push([start + Math.floor((b * (count - len)) / (blocks - 1)), len]);
  return out;
}

const callTok = (c) => (c === 0 ? "P" : `${Math.floor((c - 1) / 5) + 1}${["C", "D", "H", "S", "NT"][(c - 1) % 5]}`);
export function prefixKey(calls) { return calls.map(callTok).join("-"); }

export class Bank {
  // dir: the network's bank directory relative to the site root ("bank/<id>/", from model/networks.json)
  static async load(base, header = undefined, dir = "bank/") { // header: <dir>bank.json bytes already downloaded (null: no bank)
    if (header === null) return null;
    base = new URL(dir, base);
    let m;
    if (header) m = JSON.parse(new TextDecoder().decode(header));
    else {
      const r = await fetch(new URL("bank.json", base).href);
      if (!r.ok) return null;
      m = await r.json();
    }
    const b = new Bank();
    b.base = base;
    b.m = m;
    b.shardSet = new Set(b.m.shards);
    b.shards = new Map(); // name -> Promise(nodes)
    b.files = new Map(); // whole-file fallback cache
    b.rangeOk = null;
    b.bytesRead = 0;
    return b;
  }

  get nDeals() { return this.m.n_deals; }

  shardFor(calls) {
    for (let d = calls.length - 1; d >= 0; d--) {
      const p = prefixKey(calls.slice(0, d));
      if (this.shardSet.has(p)) return p;
    }
    return "";
  }

  async shard(name) {
    if (!this.shards.has(name)) {
      const file = name === "" ? "root" : name.replaceAll("-", "_");
      this.shards.set(name, fetch(new URL(`index/${file}.json`, this.base).href).then(async (r) => {
        if (!r.ok) throw new Error(`bank index ${file} missing (${r.status})`);
        const j = await r.json();
        return { nodes: j.nodes, groups: j.groups || {} };
      }));
    }
    return this.shards.get(name);
  }

  _node(v) {
    if (v.length !== this.m.node_fields.length) throw new Error("bank index format mismatch");
    const lens = [0, 1, 2, 3].map((s) => v.slice(8 + 9 * s, 17 + 9 * s));
    return { start: v[0], count: v[1], hcp: { min: v[2], p10: v[3], p50: v[4], p90: v[5], max: v[6], mean: v[7] / 10 }, lens };
  }

  // Range of the deals whose auction starts with `calls` (a closing Pass included if complete):
  // {start, count, hcp, lens} for a node with a precomputed summary, {start, count, hcp: null} for a smaller
  // prefix (summary: summaryOf(hands)), count 0 if no deal has this auction.
  async locate(calls) {
    if (!calls.length) throw new Error("no call given");
    const tok = this.m.call_chars;
    for (let L = calls.length; L >= 1; L--) {
      const sub = calls.slice(0, L), key = prefixKey(sub);
      const sh = await this.shard(this.shardFor(sub));
      const v = sh.nodes[key];
      if (v) return L === calls.length ? this._node(v) : { start: v[0], count: 0, hcp: null };
      const g = sh.groups[key];
      if (g) {
        const [start, count, tails] = g;
        const list = tails === "" ? new Array(count).fill("") : tails.split(" ");
        if (list.length !== count) throw new Error("bank index format mismatch");
        const rest = calls.slice(L).map((c) => tok[c]).join("");
        let first = -1, n = 0;
        list.forEach((t, i) => { if (t.startsWith(rest)) { if (first < 0) first = i; n++; } });
        return { start: start + Math.max(first, 0), count: n, hcp: null };
      }
      if (this.m.format === 1) return { start: 0, count: 0, hcp: null, below: this.m.min_node }; // old index: < 10
    }
    return { start: 0, count: 0, hcp: null };
  }

  async _fetchBytes(file, a, b) { // bytes [a, b) of a file
    const url = new URL(file, this.base).href;
    if (this.files.has(file)) return (await this.files.get(file)).subarray(a, b);
    if (this.rangeOk !== false) {
      const r = await fetch(url, { headers: { Range: `bytes=${a}-${b - 1}` } });
      if (r.status === 206) { this.rangeOk = true; const u = new Uint8Array(await r.arrayBuffer()); this.bytesRead += u.length; return u; }
      if (!r.ok) throw new Error(`bank file ${file}: ${r.status}`);
      this.rangeOk = false; // server ignored Range: keep the whole file
      const whole = r.arrayBuffer().then((x) => new Uint8Array(x));
      this.files.set(file, whole);
      const u = await whole;
      this.bytesRead += u.length;
      return u.subarray(a, b);
    }
    const whole = fetch(url).then((r) => r.arrayBuffer()).then((x) => new Uint8Array(x));
    this.files.set(file, whole);
    return (await whole).subarray(a, b);
  }

  // records [start, start+count) of column "n" or "s" -> array of card lists
  async readHands(col, start, count) {
    const rb = this.m.record_bytes;
    const parts = [];
    for (const f of this.m.columns[col]) {
      const a = Math.max(start, f.first), b = Math.min(start + count, f.first + f.count);
      if (a < b) parts.push(this._fetchBytes(f.file, (a - f.first) * rb, (b - f.first) * rb));
    }
    const bufs = await Promise.all(parts);
    const out = [];
    for (const u of bufs) {
      for (let i = 0; i + rb <= u.length; i += rb) {
        let r = 0;
        for (let k = 0; k < rb; k++) r += u[i + k] * POW[k];
        out.push(unrank(r).cards);
      }
    }
    return out;
  }

  async readBlocks(col, blocks) {
    const res = await Promise.all(blocks.map(([s, n]) => this.readHands(col, s, n)));
    return res.flat();
  }

  // hands of the player who made the prefix's last call, sampled for examples
  async exampleSample(node, seatCol, draw = 0) { // draw >= 1: a fresh sample for "Draw again" (drawBlocks)
    const s = this.m.sampling;
    return this.readBlocks(seatCol, drawBlocks(node.start, node.count, s.example_cap, s.example_blocks, draw));
  }

  // partner hands for a search decision after `calls` (open auction): the hands of the player who made the last
  // call, card-disjoint from `own` (card list); at most k, evenly spread over the usable ones
  async partnerHands(node, seatCol, own, k) {
    const s = this.m.sampling;
    const all = await this.readBlocks(seatCol, spreadBlocks(node.start, node.count, s.search_cap, s.search_blocks));
    const om = maskOf(own);
    const usable = all.filter((cs) => { const m = maskOf(cs); return (m.lo & om.lo) === 0 && (m.hi & om.hi) === 0; });
    if (usable.length <= k) return { hands: usable, usable: usable.length, scanned: all.length };
    const out = [];
    for (let i = 0; i < k; i++) out.push(usable[Math.floor((i * usable.length) / k)]);
    return { hands: out, usable: usable.length, scanned: all.length };
  }
}

// summary of a set of hands in the index's node format (HCP min / p10 / p50 / p90 / max / mean, per-mille shares of
// suit lengths 0..7, 8+ for S H D C); quantile = smallest value with at least ceil(f * n) hands <= it
export function summaryOf(hands) {
  const n = hands.length;
  const f = hands.map((cs) => handFeatures(cs));
  const h = f.map((x) => x.hcp).sort((a, b) => a - b);
  const q = (p) => h[Math.max(1, Math.ceil(p * n)) - 1];
  const lens = [0, 1, 2, 3].map((s) => {
    const c = new Array(9).fill(0);
    for (const x of f) c[Math.min(8, x.len[s])]++;
    return c.map((v) => Math.round((1000 * v) / n));
  });
  const mean = h.reduce((a, b) => a + b, 0) / n;
  return { hcp: { min: h[0], p10: q(0.1), p50: q(0.5), p90: q(0.9), max: h[n - 1], mean: Math.round(10 * mean) / 10 }, lens };
}

// Deterministic pseudo-random numbers for a given auction (so the "typical hands" do not change on every click):
// seed = FNV-1a 32-bit of the prefix key ("1C-1H-2NT"), generator = a 32-bit splitmix-style mixer. Identical in
// build/reference.py (typical_offsets).
export function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}
export function prng32(seed) {
  let st = seed >>> 0;
  return () => {
    st = (st + 0x9e3779b9) >>> 0;
    let z = st;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  };
}
// k distinct offsets in [0, count), uniform over the whole range, in drawing order (needs count >= k)
export function typicalOffsets(key, count, k = 5) {
  const next = prng32(fnv1a(key));
  const out = [];
  while (out.length < Math.min(k, count)) {
    const i = Math.floor((next() / 4294967296) * count);
    if (!out.includes(i)) out.push(i);
  }
  return out;
}

// same 13 cards (card lists in any order)
export function sameHand(a, b) {
  const x = [...a].sort((p, q) => p - q), y = [...b].sort((p, q) => p - q);
  return x.length === y.length && x.every((c, i) => c === y[i]);
}

// about n varied hands: farthest-point selection on (HCP / 3, suit lengths), starting from the hand closest to the
// sample's mean; returned sorted by HCP (high first). Used for the order of "all matching hands" (<= 10 deals). With
// `taken` (card lists already shown): those hands are excluded and act as the starting centres, so the selection
// begins with the hand farthest from all of them (the step-31 "unusual hands", replaced in step 36 by unusualExamples).
export function variedExamples(hands, n = 10, taken = []) {
  if (taken.length) {
    const seen = new Set(taken.map((cs) => [...cs].sort((a, b) => a - b).join(",")));
    hands = hands.filter((cs) => !seen.has([...cs].sort((a, b) => a - b).join(",")));
  }
  if (!hands.length) return [];
  const feats = hands.map((cs) => { const f = handFeatures(cs); return [f.hcp / 3, ...f.len]; });
  const d2 = (a, b) => { let s = 0; for (let j = 0; j < 5; j++) s += (a[j] - b[j]) ** 2; return s; };
  let chosen, dmin;
  if (taken.length) {
    const centres = taken.map((cs) => { const f = handFeatures(cs); return [f.hcp / 3, ...f.len]; });
    dmin = feats.map((f) => Math.min(...centres.map((c) => d2(f, c))));
    chosen = [];
  } else {
    const mean = [0, 0, 0, 0, 0];
    for (const f of feats) for (let j = 0; j < 5; j++) mean[j] += f[j] / feats.length;
    let first = 0, best = Infinity;
    feats.forEach((f, i) => { const d = d2(f, mean); if (d < best) { best = d; first = i; } });
    chosen = [first];
    dmin = feats.map((f) => d2(f, feats[first]));
  }
  while (chosen.length < Math.min(n, hands.length)) {
    let j = 0, bv = -1;
    dmin.forEach((d, i) => { if (d > bv) { bv = d; j = i; } });
    if (bv <= 0) { // every distinct feature vector taken: fill with other hands in order
      for (let i = 0; i < hands.length && chosen.length < n; i++) if (!chosen.includes(i)) chosen.push(i);
      break;
    }
    chosen.push(j);
    feats.forEach((f, i) => { dmin[i] = Math.min(dmin[i], d2(f, feats[j])); });
    dmin[j] = -1; // never pick the same hand twice (also when its distance to the starting centres was 0)
  }
  return chosen.map((i) => ({ cards: hands[i], ...handFeatures(hands[i]) })).sort((a, b) => b.hcp - a.hcp);
}

// Step 36 (owner): "unusual hands" = 5 drawn at random from the most unusual 5% of the candidate hands (at least 15,
// or all of them if fewer). candidates = card lists (the hands read evenly across the matching deals, minus the typical
// hands, in reading order); key = the auction's prefix key (seed; the bank differs per network). Unusualness is
// rank-based and two-sided, so both ends count equally: for each feature (HCP; lengths of S, H, D, C) the tail count of a
// hand's value v within the candidates is min(#hands with value <= v, #hands with value >= v); score = the smallest of the
// five (small = unusually weak or strong, or an unusually short or long suit); ties -> smaller sum of the five tails ->
// earlier position. If the pool holds hands with HCP <= the candidates' 5th percentile AND hands with HCP >= the 95th,
// the five include at least one of each; the rest are drawn at random from the pool. Returned sorted by HCP (high first),
// plus {candidates, pool} counts. Identical in build/reference.py (unusual_examples) and bidapp/engine.py.
// "Draw again" (draw >= 1): seed "unusual:<key>:<draw>" (draw 0: "unusual:<key>"); `seen` = Set of handKey()s shown
// by the earlier draws: they are skipped while unseen pool hands remain (the low/high constraint applies among the
// unseen pool hands; if fewer than k are unseen, all of them are shown and the rest drawn from the seen ones).
export const UNUSUAL_SHARE = 0.05, UNUSUAL_MIN_POOL = 15;
export const handKey = (cs) => [...cs].sort((a, b) => a - b).join(",");
export function unusualExamples(candidates, key, k = 5, draw = 0, seen = null) {
  const m = candidates.length;
  if (!m) return { hands: [], candidates: 0, pool: 0, unseen: 0 };
  const f = candidates.map((cs) => { const x = handFeatures(cs); return [x.hcp, ...x.len]; });
  const score = new Array(m).fill(Infinity), sum = new Array(m).fill(0);
  for (let j = 0; j < 5; j++) {
    const cnt = new Array(41).fill(0);
    for (const x of f) cnt[x[j]]++;
    const le = new Array(41), ge = new Array(41);
    for (let v = 0, a = 0; v <= 40; v++) { a += cnt[v]; le[v] = a; }
    for (let v = 40, a = 0; v >= 0; v--) { a += cnt[v]; ge[v] = a; }
    f.forEach((x, i) => { const t = Math.min(le[x[j]], ge[x[j]]); score[i] = Math.min(score[i], t); sum[i] += t; });
  }
  const order = [...Array(m).keys()].sort((a, b) => score[a] - score[b] || sum[a] - sum[b] || a - b);
  const P = Math.min(m, Math.max(UNUSUAL_MIN_POOL, Math.floor((5 * m + 99) / 100))); // ceil(5% of m), integer arithmetic
  const pool = order.slice(0, P);
  const h = f.map((x) => x[0]).sort((a, b) => a - b);
  const lo = h[Math.max(1, Math.floor((5 * m + 99) / 100)) - 1], hi = h[Math.max(1, Math.floor((95 * m + 99) / 100)) - 1];
  const next = prng32(fnv1a(draw ? `unusual:${key}:${draw}` : "unusual:" + key));
  const pick = (arr) => arr[Math.floor((next() / 4294967296) * arr.length)];
  const fresh = seen ? pool.filter((i) => !seen.has(handKey(candidates[i]))) : pool;
  const chosen = [];
  const lows = fresh.filter((i) => f[i][0] <= lo), highs = fresh.filter((i) => f[i][0] >= hi);
  if (lows.length && highs.length) {
    chosen.push(pick(lows));
    const h2 = highs.filter((i) => i !== chosen[0]);
    if (h2.length) chosen.push(pick(h2));
  }
  const rest = fresh.filter((i) => !chosen.includes(i));
  while (chosen.length < k && rest.length) chosen.push(rest.splice(Math.floor((next() / 4294967296) * rest.length), 1)[0]);
  const old = pool.filter((i) => !fresh.includes(i));
  while (chosen.length < k && old.length) chosen.push(old.splice(Math.floor((next() / 4294967296) * old.length), 1)[0]);
  const hands = chosen.map((i) => ({ cards: candidates[i], ...handFeatures(candidates[i]) })).sort((a, b) => b.hcp - a.hcp);
  return { hands, candidates: m, pool: P, unseen: fresh.length, hcp_p05: lo, hcp_p95: hi };
}

// "Draw again" of the typical hands: draw d = the records at positions 5d .. 5d+4 (mod count) of ONE sequence of
// distinct offsets from the auction's generator (the sequence typicalOffsets starts), so draw 0 = typicalOffsets and no
// record repeats until all `count` have been shown. Identical in build/reference.py (typical_draw_offsets).
export function typicalDrawOffsets(key, count, draw, k = 5) {
  const L = Math.min(count, k * (draw + 1));
  const next = prng32(fnv1a(key));
  const seq = [], have = new Set();
  while (seq.length < L) {
    const i = Math.floor((next() / 4294967296) * count);
    if (!have.has(i)) { have.add(i); seq.push(i); }
  }
  return [...Array(Math.min(k, count)).keys()].map((i) => seq[(k * draw + i) % count]);
}

// "Draw again" of the unusual hands: a fresh evenly spaced candidate sample per draw. Draw 0 = spreadBlocks; draw d >= 1:
// the same number of blocks, shifted by the fraction ((d * 40503) mod 65536) / 65536 of the spacing (golden-ratio
// steps), overlapping blocks merged; a range of at most `cap` records is read whole on every draw. Identical in
// build/reference.py (draw_blocks).
export function drawBlocks(start, count, cap, blocks, draw) {
  if (!draw || count <= cap) return spreadBlocks(start, count, cap, blocks);
  const len = Math.floor(cap / blocks), g = count - len, f = (draw * 40503) % 65536;
  const out = [];
  for (let b = 0; b < blocks; b++) {
    const a = start + Math.floor(((b * 65536 + f) * g) / (blocks * 65536));
    const last = out[out.length - 1];
    if (last && a <= last[0] + last[1]) last[1] = Math.max(last[1], a + len - last[0]);
    else out.push([a, len]);
  }
  return out;
}
