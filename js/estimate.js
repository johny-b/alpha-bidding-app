// "How good is the contract": expected scores (nobody vulnerable) of all 70 contracts and passing out from the
// trick-DISTRIBUTION network's predicted trick PMFs for the two hands (its own encoder; model/contract.onnx).
// An estimate for these two hands (the opponents' cards are unknown), not a double-dummy result.
import * as ort from "../vendor/ort/ort.wasm.min.mjs";
import { callName, finalContract } from "./rules.js";

const IMP_THRESHOLDS = [20, 50, 90, 130, 170, 220, 270, 320, 370, 430, 500, 600, 750, 900, 1100, 1300, 1500, 1750,
  2000, 2250, 2500, 3000, 3500, 4000];
export function imps(diff) { let n = 0; for (const t of IMP_THRESHOLDS) if (diff >= t) n++; return n; }

export function contractScore(level, strain, tricks) { // standard duplicate score, nobody vulnerable
  const needed = 6 + level;
  if (tricks < needed) return -50 * (needed - tricks);
  const tp = strain === 4 ? 40 + 30 * (level - 1) : strain >= 2 ? 30 * level : 20 * level;
  const over = (strain <= 1 ? 20 : 30) * (tricks - needed);
  let bonus = tp >= 100 ? 300 : 50;
  if (level === 6) bonus += 500; else if (level === 7) bonus += 1000;
  return tp + over + bonus;
}

export class ContractNet {
  static async create(base, bytes = null) { // bytes: model/contract.onnx already downloaded (loader.js), else fetched
    if (!bytes) {
      const r = await fetch(new URL("model/contract.onnx", base).href);
      if (!r.ok) throw new Error(`cannot load model file contract.onnx (${r.status})`);
      bytes = new Uint8Array(await r.arrayBuffer());
    }
    const c = new ContractNet();
    c.sess = await ort.InferenceSession.create(bytes, { executionProviders: ["wasm"] });
    return c;
  }

  async pmf(nCards, sCards) {
    const nb = new Float32Array(52), sb = new Float32Array(52);
    for (const x of nCards) nb[x] = 1;
    for (const x of sCards) sb[x] = 1;
    const r = await this.sess.run({ nh: new ort.Tensor("float32", nb, [1, 52]), sh: new ort.Tensor("float32", sb, [1, 52]) });
    return r.pmf.data; // (10, 14)
  }

  async estimate(nCards, sCards, calls) {
    const pm = await this.pmf(nCards, sCards);
    const rows = [];
    for (let d = 0; d < 2; d++) for (let i = 0; i < 35; i++) {
      const level = Math.floor(i / 5) + 1, strain = i % 5, off = (d * 5 + strain) * 14;
      let ev = 0, pmake = 0, tr = 0;
      for (let k = 0; k < 14; k++) {
        const p = pm[off + k];
        ev += p * contractScore(level, strain, k);
        tr += p * k;
        if (k >= 6 + level) pmake += p;
      }
      rows.push({ contract: i + 1, name: callName(i + 1), declarer: "NS"[d], ev, p_make: pmake, tricks: tr });
    }
    rows.sort((a, b) => b.ev - a.ev);
    const fc = finalContract(calls);
    const none = { contract: null, name: "Passed out", declarer: null, ev: 0, p_make: null, tricks: null };
    const final = fc.contract === null ? none : rows.find((r) => r.contract === fc.contract && r.declarer === fc.declarer);
    const best = rows[0].ev > 0 ? rows[0] : none;
    const diff = Math.max(0, best.ev - final.ev);
    let top = rows.slice(0, 5);
    if (final.contract !== null && !top.includes(final)) top = [...top, final];
    return { final, best, diff, imps: imps(diff), top };
  }
}
