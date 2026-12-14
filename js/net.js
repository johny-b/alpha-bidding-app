// The networks in the browser: ONNX Runtime Web (WASM, single thread; no SharedArrayBuffer needed).
//   shared by all bidding networks (model/): encoder, trick network, value table; per network (model/<id>/): policy.
//   encoder: hands (B, 52) -> emb (B, 128); policy: emb, tokens (B, L), pad (B, L) -> logits (B, 36);
//   trick: en, es (B, 128) -> expected tricks (B, 10), columns declarer * 5 + strain;
//   value table (7, 5, G): expected score by level, strain and mean tricks (grid step 0.05), linear interpolation.
import * as ort from "../vendor/ort/ort.wasm.min.mjs";
import { N_ACTIONS, PASS, legalMask, tokenCalls } from "./rules.js";

const EMB = 128;
const PAD = 36;
const MAX_ROWS = 512; // policy rows per ORT call
export const WASM_FILE = "vendor/ort/ort-wasm-simd-threaded.wasm";
const SESSION_OPTS = { executionProviders: ["wasm"], graphOptimizationLevel: "all" };

export class Net {
  // The parts shared by all bidding networks: runtime, hand encoder, trick network, value table (model/).
  // files: optional Map "path from site root" -> Uint8Array of the start-up files already downloaded (loader.js);
  // anything not in it is fetched here. onStage(label): progress of session creation.
  // A bidding network = net.withPolicy(entry) (entry of model/networks.json): a view sharing all of this.
  static async load(base, files = null, onStage = null) {
    ort.env.wasm.wasmPaths = new URL("vendor/ort/", base).href;
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
    const wasm = files && files.get(WASM_FILE);
    if (wasm) ort.env.wasm.wasmBinary = wasm;
    const net = new Net();
    net.base = base;
    net.files = files;
    const get = (f) => net._get("model/" + f);
    net.meta = JSON.parse(new TextDecoder().decode(await get("model.json")));
    const [enc, tri] = await Promise.all(["encoder.onnx", "trick.onnx"].map(get));
    if (onStage) onStage("compiling the runtime");
    net.encoder = await ort.InferenceSession.create(enc, SESSION_OPTS); // first session: initialises the WebAssembly runtime
    if (onStage) onStage("preparing the trick network");
    net.trick = await ort.InferenceSession.create(tri, SESSION_OPTS);
    const vt = await get("value_table.bin");
    net.table = new Float32Array(vt.buffer.slice(vt.byteOffset, vt.byteOffset + vt.byteLength));
    net.grid = net.meta.value_table.grid_size;
    net.step = net.meta.value_table.step;
    net.policy = null;
    net.rows = 0;
    return net;
  }

  async _get(path, files = this.files) {
    const b = files && files.get(path);
    if (b) return b;
    const r = await fetch(new URL(path, this.base).href);
    if (!r.ok) throw new Error(`cannot load model file ${path.split("/").pop()} (${r.status})`);
    return new Uint8Array(await r.arrayBuffer());
  }

  // one bidding network: entry = {id, model: "model/<id>/", ...} of model/networks.json; files as in load()
  async withPolicy(entry, files = null, onStage = null) {
    const dir = entry.model;
    const meta = JSON.parse(new TextDecoder().decode(await this._get(dir + "model.json", files)));
    const pol = await this._get(dir + "policy.onnx", files);
    if (onStage) onStage("preparing the bidding network");
    const view = Object.create(this); // shares encoder, trick network, value table
    view.policy = await ort.InferenceSession.create(pol, SESSION_OPTS);
    view.id = entry.id;
    view.policyMeta = meta;
    view.rows = 0;
    return view;
  }

  async encode(bits, B) { // bits: Float32Array(B*52)
    const r = await this.encoder.run({ hands: new ort.Tensor("float32", bits, [B, 52]) });
    return r.emb.data;
  }

  // emb: Float32Array(B*128); calls: array of B token-call arrays (same or different lengths)
  async logits(emb, callsList) {
    const B = callsList.length;
    const out = new Float32Array(B * N_ACTIONS);
    for (let s = 0; s < B; s += MAX_ROWS) {
      const e = Math.min(B, s + MAX_ROWS), b = e - s;
      let L = 1;
      for (let i = s; i < e; i++) L = Math.max(L, callsList[i].length);
      const tok = new BigInt64Array(b * L).fill(BigInt(PAD));
      const pad = new Uint8Array(b * L).fill(1);
      for (let i = s; i < e; i++) {
        const c = callsList[i];
        for (let j = 0; j < c.length; j++) { tok[(i - s) * L + j] = BigInt(c[j]); pad[(i - s) * L + j] = 0; }
      }
      const r = await this.policy.run({
        emb: new ort.Tensor("float32", emb.subarray(s * EMB, e * EMB), [b, EMB]),
        tokens: new ort.Tensor("int64", tok, [b, L]),
        pad: new ort.Tensor("bool", pad, [b, L]),
      });
      out.set(r.logits.data, s * N_ACTIONS);
      this.rows += b;
    }
    return out;
  }

  async tricks(en, es, B) {
    const r = await this.trick.run({ en: new ort.Tensor("float32", en, [B, EMB]), es: new ort.Tensor("float32", es, [B, EMB]) });
    return r.tricks.data;
  }

  value(level0, strain, mean) { // expected score (ContractValuer.interp)
    const G = this.grid;
    const pos = Math.min(13, Math.max(0, mean)) / this.step;
    const lo = Math.min(G - 1, Math.max(0, Math.floor(pos)));
    const hi = Math.min(G - 1, lo + 1);
    const w = Math.min(1, Math.max(0, pos - lo));
    const base = (level0 * 5 + strain) * G;
    const a = this.table[base + lo];
    return a + (this.table[base + hi] - a) * w;
  }
}

// masked log-softmax of one row of logits for the auction `calls`
export function maskedLogProbs(logits, off, calls) {
  const m = legalMask(calls);
  const lp = new Float64Array(N_ACTIONS);
  let mx = -Infinity;
  for (let a = 0; a < N_ACTIONS; a++) if (m[a]) mx = Math.max(mx, logits[off + a]);
  let z = 0;
  for (let a = 0; a < N_ACTIONS; a++) if (m[a]) z += Math.exp(logits[off + a] - mx);
  const lz = mx + Math.log(z);
  for (let a = 0; a < N_ACTIONS; a++) lp[a] = m[a] ? logits[off + a] - lz : -Infinity;
  return lp;
}

export function argmaxLegal(logits, off, calls) { // first maximum among legal calls (torch argmax on masked logits)
  const m = legalMask(calls);
  let best = -1, bv = -Infinity;
  for (let a = 0; a < N_ACTIONS; a++) if (m[a] && logits[off + a] > bv) { bv = logits[off + a]; best = a; }
  return best;
}

export { tokenCalls, PASS };
