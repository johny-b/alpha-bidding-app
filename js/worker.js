// Web Worker: hosts the networks and the bank so that the page stays responsive.
// Messages in: {id, type: "networks" | "load" | "plain" | "search" | "examples" | "cancel", net, ...};
// out: {id, ok, result | error}, for searches also {id, progress}, and download progress {loading: {net, ...}}.
// Several bidding networks (model/networks.json): each has its own policy and bank; the encoder, trick network,
// value table and contract estimate are shared. A network is downloaded on its first request.
import { Bank, summaryOf, variedExamples, typicalDrawOffsets, prefixKey, handFeatures, unusualExamples, handKey } from "./bank.js";
import { ContractNet } from "./estimate.js";
import { Bidder, Net } from "./search.js";
import { validateCalls } from "./rules.js";
import { Loader } from "./loader.js";

const BASE = new URL("../", import.meta.url);
let shared = null; // Promise<{net, contract}>: runtime, encoder, trick network, value table, contract estimate
const nets = new Map(); // network id -> Promise<{bidder, info}>
let queue = Promise.resolve(); // downloads run one after another (one progress panel)
const cancelled = new Set();

// download progress to the page: {loading: {net, phase: "download", loaded, total, ...} | {net, phase: "start", stage}}
// (byte progress at most every 80 ms, plus the final state)
let lastPost = 0, latest = null, timer = null, current = null;
function flushProgress() {
  clearTimeout(timer); timer = null;
  if (!latest) return;
  lastPost = performance.now();
  self.postMessage({ loading: { net: current, phase: "download", ...latest } });
  latest = null;
}
function onBytes(p) {
  latest = p;
  const wait = 80 - (performance.now() - lastPost);
  if (wait <= 0) flushProgress(); else if (!timer) timer = setTimeout(flushProgress, wait);
}
const stage = (s) => self.postMessage({ loading: { net: current, phase: "start", stage: s } });
const loader = new Loader(BASE, onBytes);

const publicInfo = (e) => ({ id: e.id, label: e.label, description: e.description, n_deals: e.n_deals, bytes: e.download_bytes });

// network `id` (shared parts too on the first call). Returns {bidder, info}.
function network(id) {
  if (!nets.has(id)) {
    const p = (queue = queue.catch(() => {}).then(() => loadNetwork(id)));
    nets.set(id, p);
    p.catch(() => nets.delete(id)); // a later request retries (Try again)
  }
  return nets.get(id);
}

async function loadNetwork(id) {
  const t0 = performance.now();
  await loader.loadManifest();
  const entry = loader.network(id);
  if (entry.id !== id) throw new Error(`unknown network "${id}"`);
  current = id;
  const first = !shared;
  const files = await loader.loadFiles(first ? loader.startupFiles(id) : entry.files);
  flushProgress();
  const tDownload = performance.now();
  stage("starting");
  if (first) {
    shared = (async () => {
      const net = await Net.load(BASE, files, stage);
      stage("preparing the contract estimate");
      const contract = await ContractNet.create(BASE, files.get("model/contract.onnx"));
      return { net, contract };
    })();
    shared.catch(() => { shared = null; });
  }
  const { net } = await shared;
  const view = await net.withPolicy(entry, files, stage);
  const bank = await Bank.load(BASE, files.get(entry.bank + "bank.json"), entry.bank).catch(() => null);
  const bidder = new Bidder(view, bank);
  loader.done.clear(); // the sessions hold their own copies
  const t1 = performance.now();
  return { bidder, info: { ...publicInfo(entry), parameters: view.policyMeta.parameters.policy,
    bank: bank ? { n: bank.nDeals, label: bank.m.label } : null, bytes: loader.total, first,
    seconds: (t1 - t0) / 1000, seconds_download: (tDownload - t0) / 1000, seconds_start: (t1 - tDownload) / 1000 } };
}

const EX_ALL = 10, EX_TYPICAL = 5, EX_UNUSUAL = 5; // <= EX_ALL matching deals: show them all
async function examples(bidder, calls) {
  validateCalls(calls);
  const bank = bidder.bank;
  const t = calls.length - 1;
  const seat = t % 2 === 0 ? "N" : "S";
  if (!bank) return { seat, bank_deals: 0, n: 0 };
  const t0 = performance.now();
  const node = await bank.locate(calls);
  if (!node.count) return { seat, bank_deals: bank.nDeals, n: 0, below: node.below };
  const col = seat === "N" ? "n" : "s";
  const sample = await bank.exampleSample(node, col);
  // smaller prefixes have no precomputed summary: compute it from all their hands (the sample when it is the whole range)
  const summary = node.hcp ? node : summaryOf(sample.length === node.count ? sample : await bank.readHands(col, node.start, node.count));
  let ex, typical = null, unusual = null, unusualInfo = null;
  if (node.count <= EX_ALL) ex = variedExamples(sample, EX_ALL); // all matching hands (sorted by HCP)
  else {
    // owner (step 31): 5 typical hands = drawn at random from the WHOLE range (true frequencies; fixed per auction)
    // + (step 36) 5 unusual hands = drawn at random (seeded by the auction) from the most unusual 5% (>= 15) of the
    // sample minus the typical hands, with a low-HCP and a high-HCP tail hand when the pool has both (bank.js)
    const key = prefixKey(calls);
    const th = await typicalDraw(bank, node, col, key, 0);
    typical = th.map((cs) => ({ cards: cs, ...handFeatures(cs) })).sort((a, b) => b.hcp - a.hcp);
    const u = await unusualDraw(bank, node, col, key, 0, { sample, th });
    unusual = u.hands;
    unusualInfo = u.info;
    ex = [...typical, ...unusual];
  }
  return { seat, bank_deals: bank.nDeals, n: node.count, share: node.count / bank.nDeals, summary,
    sample: sample.length, examples: ex, typical, unusual, unusualInfo, precomputed: !!node.hcp,
    seconds: (performance.now() - t0) / 1000 };
}

// typical draw d: the 5 records at typicalDrawOffsets (card lists, drawing order)
async function typicalDraw(bank, node, col, key, d) {
  const offs = typicalDrawOffsets(key, node.count, d, EX_TYPICAL);
  return (await Promise.all(offs.map((o) => bank.readHands(col, node.start + o, 1)))).map((h) => h[0]);
}
// unusual draw d: candidates = a fresh sample (draw d's blocks) minus typical draw d's hands; the hands of unusual draws
// 0 .. d-1 are skipped while unseen pool hands remain, so the earlier draws are computed first (memo per bank + auction)
const unusualMemo = new Map(); // `${bank dir}|${key}` -> [Promise<{hands, info}>] for draws 0, 1, ...
function unusualDraw(bank, node, col, key, d, first = null) {
  const mk = bank.base + "|" + key;
  if (!unusualMemo.has(mk)) {
    unusualMemo.set(mk, []);
    while (unusualMemo.size > 200) unusualMemo.delete(unusualMemo.keys().next().value);
  }
  const memo = unusualMemo.get(mk);
  for (let j = memo.length; j <= d; j++) { // each draw's promise exists before anything is awaited: no races
    const earlier = memo.slice(0, j);
    const p = (async () => {
      const prev = await Promise.all(earlier);
      const sample = j === 0 && first ? first.sample : await bank.exampleSample(node, col, j);
      const th = j === 0 && first ? first.th : await typicalDraw(bank, node, col, key, j);
      const tk = new Set(th.map(handKey));
      const seen = new Set(prev.flatMap((x) => x.hands.map((h) => handKey(h.cards))));
      const u = unusualExamples(sample.filter((cs) => !tk.has(handKey(cs))), key, EX_UNUSUAL, j, seen);
      return { hands: u.hands, info: { candidates: u.candidates, pool: u.pool, unseen: u.unseen, sample: sample.length,
        fresh: j > 0 && node.count > bank.m.sampling.example_cap } };
    })();
    p.catch(() => { if (memo[j] === p) memo.length = j; }); // a failed read: later requests retry from here
    memo.push(p);
  }
  return memo[d];
}
// "Draw again": draw d >= 1 of one group (step 36 addition); {group, draw, hands, info?}
async function redraw(bidder, calls, group, d) {
  validateCalls(calls);
  const bank = bidder.bank;
  if (!bank) throw new Error("no bank loaded");
  if (!Number.isInteger(d) || d < 0 || d > 100000 || !["typical", "unusual"].includes(group)) throw new Error("bad draw");
  const node = await bank.locate(calls);
  if (node.count <= EX_ALL) throw new Error("all matching hands are already shown");
  const col = (calls.length - 1) % 2 === 0 ? "n" : "s";
  const key = prefixKey(calls);
  if (group === "typical") {
    const th = await typicalDraw(bank, node, col, key, d);
    return { group, draw: d, n: node.count, hands: th.map((cs) => ({ cards: cs, ...handFeatures(cs) })).sort((a, b) => b.hcp - a.hcp),
      repeats: EX_TYPICAL * (d + 1) > node.count };
  }
  const u = await unusualDraw(bank, node, col, key, d);
  return { group, draw: d, n: node.count, hands: u.hands, info: u.info };
}

self.onmessage = async (ev) => {
  const m = ev.data;
  if (m.type === "cancel") { cancelled.add(m.target); return; }
  try {
    if (m.type === "networks") { // the networks manifest (labels, descriptions, bank sizes) without loading anything
      await loader.loadManifest();
      self.postMessage({ id: m.id, ok: true, result: { default: loader.networks.default, about: loader.networks.about,
        networks: loader.networks.networks.map(publicInfo) } });
      return;
    }
    const { bidder, info } = await network(m.net);
    const { contract } = await shared;
    let result;
    if (m.type === "load") result = info;
    else if (m.type === "plain") {
      result = await bidder.plainAuction([m.n, m.s]);
      if (!m.noEstimate) result.estimate = await contract.estimate(m.n, m.s, result.calls);
    } else if (m.type === "search") {
      result = await bidder.searchAuction([m.n, m.s], m.k, (p) => {
        if (cancelled.has(m.id)) throw new Error("cancelled");
        self.postMessage({ id: m.id, progress: { steps: p.steps, searching: p.searching ?? null } });
      });
      result.estimate = await contract.estimate(m.n, m.s, result.calls);
    } else if (m.type === "examples") result = await examples(bidder, m.calls);
    else if (m.type === "redraw") result = await redraw(bidder, m.calls, m.group, m.draw);
    else throw new Error("unknown request");
    result.net = m.net;
    self.postMessage({ id: m.id, ok: true, result });
  } catch (e) {
    self.postMessage({ id: m.id, ok: false, error: String(e && e.message ? e.message : e) });
  } finally { cancelled.delete(m.id); }
};
