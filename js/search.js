// Plain auctions and the test-time search, on top of Net (net.js) and Bank (bank.js). No DOM: runs in the Web
// Worker (worker.js) and, for the checks, on the page.
//
// Search at a decision with t >= SEARCH_START calls made (from the 5th call on), for the acting player A:
//   candidates = legal calls with network probability >= 1%, at most 5 by probability, plus Pass;
//   partner hands = bank deals with the same auction so far whose partner hand is card-disjoint from A's hand,
//     at most K of them spread evenly over the usable ones (bank.js); fewer than BANK_MIN usable -> no search at
//     this decision (the network's call; the reference falls back to a sampler, too slow for a browser);
//   value(candidate) = mean over the partner hands of the expected score (trick network, nobody vulnerable) of
//     the contract reached when both players continue with the network's first choices; rule = argmax (ties -> the
//     more probable call).
import { Net, argmaxLegal, maskedLogProbs } from "./net.js";
import { MAX_AUCTION_LENGTH, N_ACTIONS, PASS, callName, declarer, finalContract, highestBid, isComplete, tokenCalls } from "./rules.js";

export const SEARCH_START = 4;
export const CAND_K = 5, CAND_FLOOR = 0.01;
export const BANK_MIN = 16;
export const DEFAULT_K = 64;
const PROB_FLOOR = 0.01;
const EMB = 128;

function bitsOf(cardsList) {
  const B = cardsList.length, out = new Float32Array(B * 52);
  cardsList.forEach((cs, i) => { for (const c of cs) out[i * 52 + c] = 1; });
  return out;
}

export function alternatives(lp, chosen) {
  const order = [...Array(N_ACTIONS).keys()].filter((a) => Number.isFinite(lp[a])).sort((a, b) => lp[b] - lp[a] || a - b);
  const sel = order.filter((a) => Math.exp(lp[a]) >= PROB_FLOOR).slice(0, 8);
  if (!sel.includes(chosen)) sel.push(chosen);
  return sel.map((a) => ({ call: a, name: callName(a), p: Math.exp(lp[a]) }));
}

function stepRecord(t, lp, call) {
  let net = 0;
  for (let a = 1; a < N_ACTIONS; a++) if (lp[a] > lp[net]) net = a;
  return { t, seat: "NS"[t % 2], call, name: callName(call), network_call: net, network_name: callName(net), probs: alternatives(lp, call) };
}

export class Bidder {
  constructor(net, bank) { this.net = net; this.bank = bank; }

  async embOf(cardsList) { return this.net.encode(bitsOf(cardsList), cardsList.length); }

  async logProbs(emb, calls) {
    const z = await this.net.logits(emb, [tokenCalls(calls)]);
    return { lp: maskedLogProbs(z, 0, calls), z };
  }

  // plain auction: the network's first choice at every turn. hands = [northCards, southCards]
  async plainAuction(hands, full = false) {
    const t0 = performance.now();
    const emb = await this.embOf(hands);
    const e = [emb.subarray(0, EMB), emb.subarray(EMB, 2 * EMB)];
    const calls = [], steps = [];
    for (let t = 0; t < MAX_AUCTION_LENGTH; t++) {
      const { lp, z } = await this.logProbs(e[t % 2], calls);
      const c = argmaxLegal(z, 0, calls);
      const rec = stepRecord(t, lp, c);
      if (full) rec.p_all = Array.from(lp, (x) => Math.exp(x)); // checks only
      steps.push(rec);
      calls.push(c);
      if (c === PASS && t > 0) break;
    }
    return { mode: "plain", calls, names: calls.map(callName), steps, ...finalContract(calls), seconds: (performance.now() - t0) / 1000 };
  }

  // the search at one decision; own = acting player's cards, calls = calls made so far
  async searchDecision(own, calls, k = DEFAULT_K, ownEmb = null) {
    const t0 = performance.now();
    const t = calls.length, acting = t % 2;
    const oe = ownEmb || (await this.embOf([own]));
    const { lp } = await this.logProbs(oe, calls);
    const order = [...Array(N_ACTIONS).keys()].filter((a) => Number.isFinite(lp[a])).sort((a, b) => lp[b] - lp[a] || a - b);
    const top = order[0];
    const sel = order.slice(0, CAND_K).filter((a) => Math.exp(lp[a]) >= CAND_FLOOR || a === top);
    if (!sel.includes(PASS)) sel.push(PASS);
    const cands = sel.sort((a, b) => lp[b] - lp[a] || a - b); // index 0 = the network's call
    const base = { t, k, network_call: cands[0], candidates: cands.map((c) => ({ call: c, name: callName(c), p: Math.exp(lp[c]) })) };
    const node = this.bank ? await this.bank.locate(calls) : null;
    const seatCol = (t - 1) % 2 === 0 ? "n" : "s";
    let ph = { hands: [], usable: 0, scanned: 0 };
    if (node && node.count) ph = await this.bank.partnerHands(node, seatCol, own, k);
    if (ph.hands.length < BANK_MIN) {
      const nr = node ? node.count : 0, pl = (x) => (x === 1 ? "" : "s");
      return { ...base, searched: false, chosen: cands[0], chosen_name: callName(cands[0]), changed: false,
        n_hands: 0, n_usable: ph.usable, n_range: nr, seconds: (performance.now() - t0) / 1000,
        reason: !this.bank ? "no bank loaded"
          : `the bank has only ${ph.usable} usable deal${pl(ph.usable)} with the auction so far (${nr} deal${pl(nr)} match${nr === 1 ? "es" : ""}` +
            (nr > ph.usable ? `, ${nr - ph.usable} share${nr - ph.usable === 1 ? "s" : ""} a card with this hand` : "") + `; ${BANK_MIN} needed)` };
    }
    const tFetch = performance.now();
    const P = ph.hands.length, K = cands.length;
    const pe = await this.embOf(ph.hands);
    const ownRep = new Float32Array(P * EMB);
    for (let p = 0; p < P; p++) ownRep.set(oe.subarray(0, EMB), p * EMB);
    const [en, es] = acting === 0 ? [ownRep, pe] : [pe, ownRep];
    const tricks = await this.net.tricks(en, es, P); // (P, 10)
    // rows: (p, k); all open rows have the same number of calls in every round
    const rows = [];
    for (let p = 0; p < P; p++) for (let kk = 0; kk < K; kk++) rows.push({ p, k: kk, calls: [...calls, cands[kk]] });
    let active = rows.filter((r) => !isComplete(r.calls));
    while (active.length) {
      const emb = new Float32Array(active.length * EMB);
      active.forEach((r, i) => {
        const player = r.calls.length % 2;
        emb.set(player === acting ? oe.subarray(0, EMB) : pe.subarray(r.p * EMB, (r.p + 1) * EMB), i * EMB);
      });
      const z = await this.net.logits(emb, active.map((r) => r.calls));
      active.forEach((r, i) => r.calls.push(argmaxLegal(z, i * N_ACTIONS, r.calls)));
      active = active.filter((r) => !isComplete(r.calls) && r.calls.length < MAX_AUCTION_LENGTH);
    }
    const q = new Float64Array(K);
    const contracts = cands.map(() => new Map());
    for (const r of rows) {
      const h = highestBid(r.calls);
      let v = 0, key = "Passed out";
      if (h !== PASS) {
        const d = declarer(r.calls), strain = (h - 1) % 5, level0 = Math.floor((h - 1) / 5);
        v = this.net.value(level0, strain, tricks[r.p * 10 + d * 5 + strain]);
        key = `${callName(h)}|${"NS"[d]}`;
      }
      q[r.k] += v / P;
      contracts[r.k].set(key, (contracts[r.k].get(key) || 0) + 1 / P);
    }
    let kc = 0;
    for (let kk = 1; kk < K; kk++) if (q[kk] > q[kc]) kc = kk;
    base.candidates.forEach((c, kk) => {
      c.value = q[kk];
      c.contracts = [...contracts[kk].entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
        .map(([key, share]) => { const [name, d] = key.split("|"); return { name, declarer: d || null, share }; });
    });
    return { ...base, searched: true, chosen: cands[kc], chosen_name: callName(cands[kc]), changed: kc !== 0,
      n_hands: P, n_usable: ph.usable, n_range: node.count, n_scanned: ph.scanned,
      seconds: (performance.now() - t0) / 1000, seconds_fetch: (tFetch - t0) / 1000 };
  }

  // auction in which every decision from the 5th call on is made by the search (both players)
  async searchAuction(hands, k = DEFAULT_K, progress = null) {
    const t0 = performance.now();
    const emb = await this.embOf(hands);
    const e = [emb.subarray(0, EMB), emb.subarray(EMB, 2 * EMB)];
    const calls = [], steps = [];
    let nSearched = 0;
    for (let t = 0; t < MAX_AUCTION_LENGTH; t++) {
      const { lp, z } = await this.logProbs(e[t % 2], calls);
      let c, node = null;
      if (t >= SEARCH_START) {
        if (progress) progress({ steps, calls: [...calls], searching: t });
        node = await this.searchDecision(hands[t % 2], calls, k, e[t % 2]);
        c = node.chosen;
        if (node.searched) nSearched++;
      } else c = argmaxLegal(z, 0, calls);
      const rec = stepRecord(t, lp, c);
      if (node) rec.search = node;
      steps.push(rec);
      calls.push(c);
      if (progress) progress({ steps, calls: [...calls] });
      if (c === PASS && t > 0) break;
    }
    return { mode: "search", k, calls, names: calls.map(callName), steps, ...finalContract(calls),
      seconds: (performance.now() - t0) / 1000, n_searched: nSearched,
      n_changed: steps.filter((s) => s.search && s.search.changed).length,
      n_skipped: steps.filter((s) => s.search && !s.search.searched).length };
  }
}

export { Net };
