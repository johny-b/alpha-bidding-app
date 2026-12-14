// Static site: UI. The networks and the bank run in a Web Worker (worker.js).
// All text is inserted with textContent (no HTML injection).
import { HandError, handCards, handInfo, handPbn, parsePair } from "./hands.js";
import { shortName } from "./rules.js";

const SUITS = [["♠", false], ["♥", true], ["♦", true], ["♣", false]]; // PBN order S H D C
const STRAIN_SYM = { C: ["♣", false], D: ["♦", true], H: ["♥", true], S: ["♠", false] };
const SEAT_NAME = { N: "North", S: "South" };
const RANKS = "AKQJT98765432";
const K_CHOICES = [32, 64, 128, 256];
const DEFAULT_K = 64;
const CFG = window.SITE_CONFIG || {}; // names and texts (config.js)
const MODES = { plain: "plain", search: "search", alone: "the plain network", ...(CFG.modes || {}) };
const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);

const state = { mode: "plain", k: DEFAULT_K, hands: null, cards: null, result: null, plain: null, selected: null,
  token: 0, meta: null, running: null, queued: false,
  net: null, // id of the selected network (model/networks.json)
  networks: null, // {default, about, networks: [{id, label, description, n_deals}]}
  ready: new Map(), // id -> info of the networks loaded in this session
  loads: new Map(), // id -> Promise of a network being loaded
  failed: new Set(), // ids whose download failed (Try again)
  gen: 0 }; // worker generation (restarted after a failure before any network was ready)
const netEntry = (id) => (state.networks ? state.networks.networks.find((x) => x.id === id) : null);
const netLabel = (id) => (netEntry(id) || {}).label || id;

// ------------------------------------------------------------------ worker
let worker = null, workerFailed = false;
let nextId = 1;
const pending = new Map();
function startWorker() {
  workerFailed = false;
  worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  worker.onmessage = (ev) => {
    const m = ev.data;
    if (m.loading) { loadingUpdate(m.loading); return; }
    const p = pending.get(m.id);
    if (!p) return;
    if (m.progress) { if (p.onProgress) p.onProgress(m.progress); return; }
    pending.delete(m.id);
    if (m.ok) p.resolve(m.result); else p.reject(new Error(m.error));
  };
  worker.onerror = (e) => {
    const msg = `The worker failed (${e.message || "unknown error"}). This page needs a modern browser with WebAssembly and module workers.`;
    if (state.ready.size) { showError(msg); return; }
    workerFailed = true; // before the network is ready (e.g. a script could not be downloaded): retry with a new worker
    loadingFailed(msg);
  };
}
function ask(type, payload = {}, onProgress = null) {
  const id = nextId++;
  const promise = new Promise((resolve, reject) => pending.set(id, { resolve, reject, onProgress }));
  worker.postMessage({ id, type, ...payload });
  promise.id = id;
  return promise;
}
function cancel(id) { if (id) { worker.postMessage({ type: "cancel", target: id }); pending.delete(id); } }

// ------------------------------------------------------------------ DOM helpers
function el(tag, props, ...kids) {
  const e = document.createElement(tag);
  if (props) for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k === "text") e.textContent = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "style") e.style.cssText = v;
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false)
    e.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return e;
}
const $ = (id) => document.getElementById(id);
function clear(node, ...kids) { node.replaceChildren(...kids.flat().filter(Boolean)); return node; }
function fmtInt(x) { return Number(x).toLocaleString("en-US"); }
function pct(p) { return p >= 0.995 ? "100%" : p < 0.001 ? "<0.1%" : (p * 100).toFixed(p < 0.1 ? 1 : 0) + "%"; }
function signed(v) { const r = Math.round(v); return (r > 0 ? "+" : "") + r; }

function callLabel(name, cls) {
  const span = el("span", { class: cls || "cl" });
  if (!name || name === "Pass" || name === "Passed out") { span.textContent = name || ""; return span; }
  const lvl = name[0], strain = name.slice(1);
  if (strain === "NT") { span.textContent = name; return span; }
  const [sym, red] = STRAIN_SYM[strain] || [strain, false];
  span.append(lvl, el("span", { class: red ? "red" : null, text: sym }));
  return span;
}
function contractLabel(name, decl) {
  if (!name || name === "Passed out") return el("span", { text: "Passed out" });
  return el("span", {}, callLabel(name), decl ? ` by ${SEAT_NAME[decl]}` : "");
}

// ------------------------------------------------------------------ input helpers
function randomDeal() {
  const cards = [...Array(52).keys()];
  const rnd = new Uint32Array(52);
  crypto.getRandomValues(rnd);
  for (let i = 51; i > 0; i--) { const j = rnd[i] % (i + 1); [cards[i], cards[j]] = [cards[j], cards[i]]; }
  const pbn = (cs) => [0, 1, 2, 3].map((s) => cs.filter((c) => Math.floor(c / 13) === s)
    .map((c) => c % 13).sort((a, b) => a - b).map((r) => RANKS[r]).join("")).join(".");
  return [pbn(cards.slice(0, 13)), pbn(cards.slice(13, 26))];
}
function showError(msg) {
  const e = $("error");
  if (!msg) { e.hidden = true; e.textContent = ""; return; }
  e.hidden = false; e.textContent = msg;
}
function setMode(mode, rerun) {
  state.mode = mode === "search" ? "search" : "plain";
  document.querySelectorAll(".mode-btn").forEach((b) => {
    const on = b.dataset.mode === state.mode;
    b.classList.toggle("on", on); b.setAttribute("aria-checked", on ? "true" : "false");
  });
  $("k-wrap").hidden = state.mode !== "search";
  if (rerun && state.hands) run();
}
function updateUrl() {
  const p = new URLSearchParams();
  if (state.hands) { p.set("n", handPbn(state.hands[0])); p.set("s", handPbn(state.hands[1])); }
  if (state.net) p.set("net", state.net);
  p.set("mode", state.mode);
  if (state.mode === "search") p.set("k", String(state.k));
  if (state.selected !== null) p.set("call", String(state.selected + 1));
  history.replaceState(null, "", "?" + p.toString());
}
function setProgress(text) {
  const p = $("progress");
  if (!text) { p.hidden = true; p.querySelector(".label").textContent = ""; return; }
  p.hidden = false; p.querySelector(".label").textContent = text;
}

// ------------------------------------------------------------------ start-up download panel
// Byte progress comes from the worker (loader.js: bytes read from the response streams against the true sizes in
// model/manifest.json). Whenever nothing measurable moves for 200 ms the bar shows activity (moving stripes) and a label.
const STALL_MS = 200;
const ld = { phase: "init", loaded: 0, total: 0, shown: 0, lastByteT: 0, t0: performance.now(), tPhase: performance.now(),
  stage: "", timer: null, hist: [], net: null };
const MB = (b) => (b / 1e6).toFixed(1);
function loadingUpdate(m) {
  const now = performance.now();
  if (m.net && m.net !== ld.net) { // a new download session (another network)
    if (state.ready.has(m.net) || !state.loads.has(m.net)) return;
    Object.assign(ld, { net: m.net, phase: "init", loaded: 0, total: 0, hist: [], tPhase: now, lastByteT: now });
    $("ld-bar").classList.remove("failed"); $("ld-error").hidden = true;
  }
  if (ld.phase === "error" || ld.phase === "ready") { // other files may still arrive after a failure: keep counting
    if (m.phase === "download") { ld.loaded = m.loaded; ld.total = m.total; }
    if (ld.phase === "error" && ld.total) $("ld-count").textContent = `${MB(ld.loaded)} of ${MB(ld.total)} MB received`;
    return;
  }
  if (m.phase === "download") {
    if (ld.phase !== "download") { ld.phase = "download"; ld.tPhase = now; ld.lastByteT = now; ld.hist = []; }
    if (m.loaded > ld.loaded) ld.lastByteT = now;
    ld.loaded = m.loaded; ld.total = m.total; ld.again = m.again || [];
    ld.hist.push([now, m.loaded]); // speed over the last 3 s
    while (ld.hist.length > 2 && now - ld.hist[1][0] > 3000) ld.hist.shift();
  } else if (m.phase === "start") {
    if (ld.phase !== "start") { ld.phase = "start"; ld.tPhase = now; }
    ld.stage = m.stage;
  }
  loadingRender();
}
function rate() { // bytes per second over the recent history (needs at least 1 s of it)
  const h = ld.hist;
  if (h.length < 2) return 0;
  const dt = (h[h.length - 1][0] - h[0][0]) / 1000;
  return dt >= 1 ? (h[h.length - 1][1] - h[0][1]) / dt : 0;
}
function loadingRender() {
  if (ld.phase === "ready" || ld.phase === "error") return;
  const now = performance.now();
  const bar = $("ld-bar");
  if (ld.phase === "download" && ld.total > 0) {
    const f = Math.min(1, ld.loaded / ld.total);
    $("ld-title").textContent = state.ready.size
      ? `Downloading the network “${netLabel(ld.net)}” — one time, about ${Math.round(ld.total / 1e6)} MB`
      : `Downloading the network — one time, about ${Math.round(ld.total / 1e6)} MB`;
    $("ld-count").textContent = `${MB(ld.loaded)} of ${MB(ld.total)} MB · ${Math.floor(f * 100)}%`;
    bar.classList.add("determinate");
    bar.querySelector(".ld-fill").style.width = (f * 100).toFixed(2) + "%";
    bar.setAttribute("aria-valuenow", String(Math.floor(f * 100)));
    bar.dataset.loaded = String(ld.loaded); bar.dataset.total = String(ld.total);
    const stalled = now - ld.lastByteT > STALL_MS;
    bar.classList.toggle("busy", stalled);
    let st;
    if (f >= 1) st = "download complete";
    else if (ld.again && ld.again.length) st = `connection interrupted — downloading ${ld.again.join(", ")} again…`;
    else if (stalled) st = ld.loaded ? "waiting for data from the server…" : "connecting to the server…";
    else if (rate() > 0) {
      const left = (ld.total - ld.loaded) / rate();
      st = `${MB(rate())} MB/s · about ${left < 10 ? Math.ceil(left) + " s" : left < 60 ? 5 * Math.ceil(left / 5) + " s"
        : Math.ceil(left / 60) + " min"} left`;
    } else st = "downloading…";
    $("ld-state").textContent = st;
  } else if (ld.phase === "start") {
    $("ld-title").textContent = state.ready.size ? `Starting the network “${netLabel(ld.net)}”…` : "Starting the network…";
    if (ld.total) $("ld-count").textContent = `${MB(ld.total)} of ${MB(ld.total)} MB · 100%`;
    bar.classList.add("determinate", "busy");
    bar.querySelector(".ld-fill").style.width = "100%";
    bar.setAttribute("aria-valuenow", "100");
    $("ld-state").textContent = `${cap(ld.stage === "starting" ? "starting" : ld.stage)}… ${((now - ld.tPhase) / 1000).toFixed(1)} s`;
  } else { // before the first byte count (page scripts and the file list)
    bar.classList.add("busy");
    bar.classList.remove("determinate");
    bar.querySelector(".ld-fill").style.width = "0%";
    bar.setAttribute("aria-valuenow", "0");
    delete bar.dataset.loaded; delete bar.dataset.total; // (no byte counts yet: not the previous download's)
    $("ld-count").textContent = "";
    // (ld.net is null until the worker's first message for a new network: name the one requested)
    if (state.ready.size) $("ld-title").textContent = `Loading the network “${netLabel(ld.net || ld.want)}”…`;
    $("ld-state").textContent = "connecting…";
  }
  const note = $("ld-note");
  note.classList.toggle("queued", state.queued);
  note.textContent = state.queued ? "Your deal will be bid automatically as soon as the network is ready."
    : state.ready.size ? `The network “${netLabel([...state.ready.keys()][0])}” stays usable meanwhile.`
    : "You can already enter hands and press Bid: the auction starts as soon as the network is ready.";
  if (state.ready.size && state.queued) note.textContent = `Your deal will be bid by “${netLabel(state.net)}” as soon as it is ready.`;
}
function loadingFailed(msg, id) {
  if (id) { state.failed.add(id); ld.net = id; }
  ld.phase = "error";
  $("ld-title").textContent = state.ready.size ? `The network “${netLabel(id)}” could not be downloaded` : "The network could not be downloaded";
  $("ld-bar").classList.remove("busy");
  $("ld-bar").classList.add("failed");
  $("ld-count").textContent = ld.total ? `${MB(ld.loaded)} of ${MB(ld.total)} MB received` : "";
  $("ld-state").textContent = "";
  $("ld-errmsg").textContent = msg.charAt(0).toUpperCase() + msg.slice(1) + ".";
  $("ld-error").hidden = false;
  if (state.queued) $("auction").replaceChildren(el("p", { class: "muted", text: "Waiting for the network (download failed — see above)." }));
}
function hidePanelIfIdle() {
  if (state.loads.size || state.failed.size) return;
  clearInterval(ld.timer); ld.timer = null;
  $("loading").hidden = true;
}
// the networks manifest (labels etc.), then the selected network
function start() {
  if (workerFailed) {
    state.gen++; state.loads.clear(); // the old worker's requests are void
    worker.terminate(); for (const p of pending.values()) p.reject(new Error("restarted")); pending.clear(); startWorker();
  }
  showPanel(state.net);
  if (state.networks) { loadNetwork(state.net); return; }
  const gen = state.gen;
  ask("networks").then((nw) => {
    if (gen !== state.gen) return;
    state.networks = nw;
    if (!netEntry(state.net)) state.net = netEntry(nw.default) ? nw.default : nw.networks[0].id;
    renderNetSwitch();
    if (state.hands) updateUrl();
    loadNetwork(state.net);
  }).catch((e) => { if (gen === state.gen) loadingFailed(e.message, null); });
}
function showPanel(id) {
  ld.want = id;
  if (!(ld.net && ld.net !== id && state.loads.has(ld.net))) { // (another network's download in progress: keep showing it)
    ld.phase = ld.total && ld.net === id ? "download" : "init";
    ld.lastByteT = performance.now();
  }
  $("ld-error").hidden = true;
  $("ld-bar").classList.remove("failed");
  $("loading").hidden = false;
  if (!ld.timer) ld.timer = setInterval(loadingRender, 100);
  loadingRender();
}
// download + start network `id` (once per session); the same progress panel as the start-up download
function loadNetwork(id) {
  if (state.ready.has(id)) return Promise.resolve(state.ready.get(id));
  if (state.loads.has(id)) return state.loads.get(id);
  state.failed.delete(id);
  if (!state.loads.size) { ld.net = state.ready.size ? null : id; } // a fresh session: loadingUpdate resets the panel
  showPanel(id);
  const p = ask("load", { net: id }).then((info) => {
    if (state.loads.get(id) !== p) return info; // void (worker restarted)
    state.loads.delete(id);
    state.ready.set(id, info);
    if (!state.meta) state.meta = info;
    window.__ready = true;
    window.__netsReady = [...state.ready.keys()];
    if (!window.__loadInfo) window.__loadInfo = { ...info, page_ms: performance.now() };
    (window.__loadInfos = window.__loadInfos || {})[id] = { ...info, page_ms: performance.now() };
    if (ld.net === id) { ld.phase = "ready"; ld.net = null; }
    hidePanelIfIdle();
    renderNetSwitch();
    if (state.queued && state.net === id) { state.queued = false; run(); }
    else renderNetCompare();
    return info;
  }).catch((e) => {
    if (state.loads.get(id) !== p) throw e;
    state.loads.delete(id);
    loadingFailed(e.message, id);
    renderNetCompare();
    throw e;
  });
  p.catch(() => {});
  state.loads.set(id, p);
  renderNetCompare();
  return p;
}
function retryLoads() {
  const ids = [...state.failed];
  state.failed.clear();
  if (!state.networks || !ids.length) { start(); return; }
  ids.forEach((id) => loadNetwork(id));
}

// ------------------------------------------------------------------ network switch
function fmtDeals(n) {
  if (!n) return "";
  return n >= 1e6 ? `${(n / 1e6).toFixed(1).replace(/\.0$/, "")} million` : fmtInt(n);
}
function renderNetSwitch() {
  const nw = state.networks;
  if (!nw) return;
  const box = $("net-switch");
  if (!box.children.length) {
    for (const n of nw.networks) {
      box.append(el("button", { type: "button", class: "mode-btn net-btn", "data-net": n.id, role: "radio",
        title: n.description || null, text: n.label, onclick: () => setNet(n.id, true) }));
    }
    $("net-about").textContent = nw.about || "";
    $("net-row").hidden = nw.networks.length < 2;
  }
  box.querySelectorAll(".net-btn").forEach((b) => {
    const on = b.dataset.net === state.net;
    b.classList.toggle("on", on); b.setAttribute("aria-checked", on ? "true" : "false");
  });
  const e = netEntry(state.net); // header line of config.js: {deals} = the selected network's bank size, {label} = its label
  if (e && CFG.networkLine) $("meta").textContent = CFG.networkLine.replace("{deals}", fmtDeals(e.n_deals)).replace("{label}", e.label);
}
function setNet(id, rerun) {
  if (!netEntry(id) || id === state.net) return;
  state.net = id;
  state.selected = null;
  renderNetSwitch();
  if (state.hands && rerun) run();
  else { updateUrl(); if (!state.ready.has(id)) loadNetwork(id); }
}

// ------------------------------------------------------------------ hands
function handDiagram(seat, info, first) {
  const lines = SUITS.map(([sym, red], i) => {
    const ranks = info.suits[i];
    return el("div", { class: "suit-line" }, el("span", { class: "sym" + (red ? " red" : ""), text: sym }),
      ranks ? el("span", { class: "ranks", text: ranks.split("").join(" ").replace(/T/g, "10") })
        : el("span", { class: "ranks void", text: "—" }));
  });
  return el("div", { class: "hand", "data-seat": seat },
    el("div", { class: "hand-head" }, el("span", { class: "seat", text: SEAT_NAME[seat] + (first ? " · dealer" : "") }),
      el("span", { class: "stats", text: `${info.hcp} HCP · ${info.shape.join("-")}` })),
    ...lines);
}
function renderHands() {
  const h = state.hands;
  clear($("hands"), h ? [handDiagram("N", handInfo(h[0]), true), handDiagram("S", handInfo(h[1]), false)] : []);
}

// ------------------------------------------------------------------ auction
function renderAuction(res, opts = {}) {
  const box = $("auction");
  if (!res) { clear(box); return; }
  const steps = res.steps || [];
  const rows = [];
  const total = steps.length + (opts.pending ? 1 : 0);
  for (let r = 0; r * 2 < total; r++) {
    const tds = [0, 1].map((c) => {
      const t = r * 2 + c;
      if (t < steps.length) {
        const st = steps[t];
        const sr = st.search;
        const changed = sr && sr.changed, skipped = sr && !sr.searched;
        const b = el("button", {
          class: "call" + (changed ? " changed" : "") + (skipped ? " skipped" : "") + (state.selected === t ? " sel" : ""),
          title: changed ? `search changed the network's ${st.network_name} to ${st.name}` : skipped ? "not searched (too few bank deals)" : "show this decision",
          "data-t": t, onclick: () => selectCall(t),
        }, callLabel(st.name), changed ? el("span", { class: "mark", text: "S" }) : null,
          sr && !changed ? el("span", { class: "searched", text: skipped ? "×" : "·" }) : null);
        return el("td", {}, b);
      }
      if (t === steps.length && opts.pending) return el("td", {}, el("span", { class: "call pending", text: "…" }));
      return el("td");
    });
    rows.push(el("tr", {}, ...tds));
  }
  const parts = [el("table", { class: "auction" },
    el("thead", {}, el("tr", {}, el("th", { text: "North" }), el("th", { text: "South" }))), el("tbody", {}, rows))];
  if (!opts.pending) {
    parts.push(el("div", { class: "contract" }, "Final contract: ", el("b", {}, contractLabel(res.name, res.declarer))));
    if (res.mode === "search") {
      parts.push(el("div", { class: "legend" }, `${MODES.search}: `,
        el("span", { class: "swatch" }), ` = search changed the network's first choice (${res.n_changed} of ${res.n_searched} searched calls; ${res.k} partner hands per decision). `,
        `From the 5th call on: · searched, × not searched (too few bank deals: ${res.n_skipped}). ${res.seconds.toFixed(1)} s in this browser.`));
    } else {
      parts.push(el("div", { class: "legend", text: `${MODES.plain}: every call is the network's own first choice. ` +
        `${MODES.search} lets a search revise calls from the 5th call on.` }));
    }
  }
  clear(box, parts);
}

function renderEstimate(est) {
  const box = $("estimate");
  if (!est) { clear(box); return; }
  const lab = (r) => (r.contract ? contractLabel(r.name, r.declarer) : el("span", { text: "Passed out" }));
  const same = (a, b) => a.contract === b.contract && a.declarer === b.declarer;
  const f = est.final, b = est.best;
  const rows = est.top.map((r) => el("tr", { class: same(r, f) ? "final" : null },
    el("td", {}, lab(r), same(r, f) ? el("span", { class: "badge net", text: "final" }) : null,
      same(r, b) ? el("span", { class: "badge pick", text: "best" }) : null),
    el("td", { class: "num", text: signed(r.ev) }),
    el("td", { class: "num", text: r.p_make === null ? "" : pct(r.p_make) }),
    el("td", { class: "num", text: r.tricks === null ? "" : r.tricks.toFixed(1) })));
  if (!f.contract) rows.push(el("tr", { class: "final" }, el("td", {}, "Passed out", el("span", { class: "badge net", text: "final" })),
    el("td", { class: "num", text: "0" }), el("td"), el("td")));
  clear(box, el("div", { class: "estimate" },
    el("div", { class: "est-title", text: "How good is the contract? (estimate)" }),
    el("div", {}, "Final: ", el("b", {}, lab(f)), `, expected score ${signed(f.ev)}`),
    el("div", {}, "Best by this estimate: ", el("b", {}, lab(b)), `, ${signed(b.ev)}`),
    same(f, b) ? el("div", { class: "est-ok", text: "The final contract is the best one by this estimate (difference 0)." })
      : el("div", { class: est.imps === 0 ? "est-ok" : est.imps > 7 ? "est-bad" : "est-loss", text: `Difference: ${Math.round(est.diff)} points = ${est.imps} IMP${est.imps === 1 ? "" : "s"}` }),
    el("table", { class: "cands est-table" },
      el("thead", {}, el("tr", {}, el("th", { text: "Contract" }), el("th", { text: "Exp. score" }), el("th", { text: "Makes" }), el("th", { text: "Exp. tricks" }))),
      el("tbody", {}, rows)),
    el("div", { class: "small", text: "Estimated by the trick-distribution network from these two hands only (the opponents' cards are unknown); nobody vulnerable. Not a double-dummy result." })));
}

function renderCompare() {
  const box = $("plain-compare");
  if (state.mode !== "search" || !state.plain || !state.result || state.result.mode !== "search") { box.hidden = true; return; }
  const same = state.plain.names.join(" ") === state.result.names.join(" ");
  box.hidden = false;
  clear(box, el("span", {}, same ? `Same auction as ${MODES.alone}. ` : `${cap(MODES.alone)}: `,
    ...(same ? [] : state.plain.names.flatMap((n, i) => [i ? " " : "", callLabel(n)])),
    same ? "" : " → ", same ? "" : contractLabel(state.plain.name, state.plain.declarer)));
}

// the other network(s): their own plain auction for this deal when loaded in this session, else a button to load
async function renderNetCompare() {
  const box = $("net-compare");
  const nw = state.networks;
  if (!nw || !state.result || !state.cards || state.queued || (state.result.mode === "search" && !state.result.estimate)) { clear(box); return; }
  const tok = state.token, cards = state.cards;
  const others = nw.networks.filter((x) => x.id !== state.net);
  const lines = await Promise.all(others.map(async (o) => {
    if (state.ready.has(o.id)) {
      let r;
      try { r = await ask("plain", { net: o.id, n: cards[0], s: cards[1], noEstimate: true }); }
      catch (e) { return el("div", { class: "compare", text: `${o.label}: ${e.message}` }); }
      const same = state.plain && state.plain.names.join(" ") === r.names.join(" ");
      return el("div", { class: "compare net-cmp", "data-net": o.id },
        el("b", { text: `${o.label} bids${state.mode === "search" ? ` (${MODES.alone})` : ""}: ` }),
        ...r.names.flatMap((n, i) => [i ? " " : "", callLabel(n)]), " → ", contractLabel(r.name, r.declarer),
        same ? el("span", { class: "small", text: ` — the same as “${netLabel(state.net)}”${state.mode === "search" ? ` (${MODES.alone})` : ""}` }) : null);
    }
    if (state.loads.has(o.id)) return el("div", { class: "compare net-cmp muted", text: `Loading “${o.label}” to compare… (see the download panel above)` });
    return el("div", { class: "compare net-cmp" }, el("button", { type: "button", class: "linkish", "data-load": o.id,
      title: o.description || null, onclick: () => loadNetwork(o.id), text: `also load “${o.label}” to compare` }),
      el("span", { class: "small", text: ` (${fmtMB(o.bytes)} download)` }));
  }));
  if (tok !== state.token) return;
  clear(box, lines);
}
const fmtMB = (b) => (b ? `about ${Math.round(b / 1e6)} MB` : "one-time");

// ------------------------------------------------------------------ detail panel
function probBar(p) {
  return el("div", { class: "pbar" }, el("div", { class: "track" },
    el("div", { class: "val", style: `width:${Math.max(0.5, p * 100).toFixed(1)}%` })), el("span", { class: "pct", text: pct(p) }));
}
function selectCall(t) {
  state.selected = t;
  document.querySelectorAll(".call[data-t]").forEach((b) => b.classList.toggle("sel", Number(b.dataset.t) === t));
  updateUrl();
  renderDetail();
}

function renderDetail() {
  const box = $("detail");
  const res = state.result, t = state.selected;
  if (!res || t === null || t >= res.steps.length) {
    clear(box, el("p", { class: "muted", text: "Click a call in the auction to see the network's alternatives and what the call shows." }));
    return;
  }
  const st = res.steps[t];
  const seatName = SEAT_NAME[st.seat];
  const parts = [el("div", { class: "detail-title" }, `Call ${t + 1} · ${seatName}: `, callLabel(st.name))];
  const sr = st.search;
  if (sr && sr.searched) {
    if (sr.changed) parts.push(el("div", { class: "banner" }, "Search changed the network's first choice ",
      callLabel(sr.candidates[0].name), " → ", callLabel(sr.chosen_name)));
    const rows = sr.candidates.map((c) => {
      const lead = c.contracts && c.contracts[0];
      return el("tr", { class: c.call === sr.chosen ? "chosen" : null },
        el("td", {}, callLabel(c.name),
          c.call === sr.network_call ? el("span", { class: "badge net", text: "network" }) : null,
          c.call === sr.chosen ? el("span", { class: sr.changed ? "badge srch" : "badge pick", text: "search" }) : null),
        el("td", {}, probBar(c.p)),
        el("td", { class: "num", title: "expected score (points, nobody vulnerable) over the partner hands", text: signed(c.value) }),
        el("td", { class: "num", text: fmtInt(sr.n_hands) }),
        el("td", { class: "small" }, lead ? contractLabel(lead.name, lead.declarer) : "", lead ? ` ${pct(lead.share)}` : ""));
    });
    parts.push(el("table", { class: "cands" },
      el("thead", {}, el("tr", {}, el("th", { text: "Candidate" }), el("th", { text: "Network probability" }),
        el("th", { text: "Value" }), el("th", { text: "Hands" }), el("th", { text: "Usually ends in" }))), el("tbody", {}, rows)));
    parts.push(el("div", { class: "note" }, `Each candidate valued against the same ${fmtInt(sr.n_hands)} partner hands from the bank (deals bid by this network with the same auction so far and no card in common with ${seatName}'s hand: ${fmtInt(sr.n_usable)} usable among ${fmtInt(sr.n_range)} matching deals). `,
      `Value = expected score of the final contract after both partners continue with the network's first choices (trick network, nobody vulnerable). Search took ${sr.seconds.toFixed(1)} s.`));
  } else {
    if (sr && !sr.searched) parts.push(el("div", { class: "banner", text: `Not searched: ${sr.reason}. The network's first choice was kept.` }));
    parts.push(el("h3", { text: "Network probabilities" }));
    const rows = st.probs.map((c) => el("tr", { class: c.call === st.call ? "chosen" : null },
      el("td", {}, callLabel(c.name), c.call === st.network_call ? el("span", { class: "badge net", text: "first choice" }) : null),
      el("td", {}, probBar(c.p))));
    parts.push(el("table", { class: "cands" }, el("tbody", {}, rows)));
    parts.push(el("div", { class: "small", text: "Calls with probability ≥ 1%." +
      (res.mode === "search" && t < 4 ? " Not searched: the search starts at the 5th call of the auction." : "") }));
  }
  const exBox = el("div", { class: "ex-box" }, el("p", { class: "muted", text: "Loading example hands…" }));
  parts.push(el("h3", {}, "What does ", callLabel(st.name), ` show? (${seatName}'s hands in the bank)`), exBox);
  clear(box, parts);
  loadExamples(res, t, exBox);
}

async function loadExamples(res, t, box) {
  const calls = res.calls ? res.calls.slice(0, t + 1) : res.steps.slice(0, t + 1).map((s) => s.call);
  const tok = state.token;
  let ex;
  const net = state.net;
  try { ex = await ask("examples", { net, calls }); }
  catch (e) { clear(box, el("p", { class: "error", text: e.message })); return; }
  if (tok !== state.token || state.selected !== t || net !== state.net) return;
  const seat = SEAT_NAME[ex.seat];
  const devBefore = res.steps.slice(0, t + 1).some((s) => s.search && s.search.changed);
  const parts = [];
  if (devBefore) parts.push(el("div", { class: "note", text: `This auction contains a call chosen by search. The bank holds auctions bid by ${MODES.alone}, so these are hands for which the network itself would bid this sequence.` }));
  if (!ex.bank_deals) { clear(box, el("p", { class: "muted", text: "No bank loaded." })); return; }
  if (!ex.n) { // owner: always show what the bank has; only when nothing matches, say so
    parts.push(el("div", { class: "banner", text: ex.below
      ? `Fewer than ${ex.below} of the ${fmtInt(ex.bank_deals)} bank deals have this auction (${calls.map(shortName).join(" ")}).`
      : `No deal in the bank (${fmtInt(ex.bank_deals)} deals) has this auction (${calls.map(shortName).join(" ")}).` }));
    clear(box, parts); return;
  }
  const s = ex.summary;
  parts.push(el("div", { class: "ex-summary" },
    el("b", { text: fmtInt(ex.n) }), ` of ${fmtInt(ex.bank_deals)} bank deals (${pct(ex.share)}) start${ex.n === 1 ? "s" : ""} with this auction. `,
    ex.n === 1 ? `${seat}'s HCP: ${s.hcp.min}.`
      : `${seat}'s HCP: min ${s.hcp.min}, mean ${s.hcp.mean.toFixed(1)}, max ${s.hcp.max}` +
        (ex.n >= 10 ? ` (80% between ${s.hcp.p10} and ${s.hcp.p90}).` : ".")));
  const head = el("tr", {}, el("th", { text: "length" }), ...[0, 1, 2, 3, 4, 5, 6, 7].map((k) => el("th", { text: String(k) })),
    el("th", { text: "8+" }));
  const body = SUITS.map(([sym, red], si) => el("tr", {}, el("td", { class: "s" + (red ? " red" : ""), text: sym }),
    ...s.lens[si].map((v) => { const f = v / 1000; return el("td", { style: `background:rgba(36,86,201,${(0.85 * f).toFixed(3)});color:${f > 0.45 ? "#fff" : "inherit"}`, text: v ? pct(f) : "" }); })));
  parts.push(el("table", { class: "lens" }, el("thead", {}, head), el("tbody", {}, body)));
  const exList = (hands) => el("div", { class: "examples" }, hands.map((h) => {
    const info = handInfo(cardsToPbnHand(h.cards));
    return el("div", { class: "ex" },
      el("div", { class: "suits" }, SUITS.map(([sym, red], i) => el("span", {}, el("span", { class: red ? "red" : null, text: sym }), info.suits[i] || "—"))),
      el("span", { class: "exs", text: `${h.hcp} HCP · ${h.len.join("-")}` }));
  }));
  if (ex.typical) { // more than 10 matching deals: two labelled groups, each with its own "Draw again" (step 36)
    parts.push(...drawGroup("typical", ex, calls, net, tok, t, exList));
    parts.push(...drawGroup("unusual", ex, calls, net, tok, t, exList));
  } else {
    parts.push(el("div", { class: "small", text: ex.n === 1 ? "The matching hand:" : `All ${ex.n} matching hands:` }));
    parts.push(exList(ex.examples));
  }
  clear(box, parts);
}
// One group of example hands ("typical" / "unusual") with its "Draw again" control: draw d (0 = the panel's default)
// is a fixed function of (network, auction, group, d) computed by the worker ("redraw"); the counter lives only in this
// panel, so selecting another call or deal starts again at draw 0. A failed read keeps the hands on screen.
function drawGroup(group, ex, calls, net, tok, t, exList) {
  let d = 0, info = group === "unusual" ? ex.unusualInfo : null, repeats = false;
  const caption = el("span", {});
  const btn = el("button", { type: "button", class: "linkish draw-btn", "data-group": group,
    title: group === "typical" ? "Show 5 other hands drawn at random from all matching deals" : "Show 5 other unusual hands (from another sample of the matching deals)" }, "Draw again");
  const err = el("span", { class: "draw-err", hidden: true });
  const head = el("div", { class: "ex-group", "data-group": group }, el("b", { text: group === "typical" ? "Typical hands" : "Unusual hands" }),
    " — ", caption, " ", btn, err);
  let list = exList(group === "typical" ? ex.typical : ex.unusual);
  list.dataset.group = group; list.dataset.draw = "0";
  const setCaption = () => {
    caption.textContent = group === "typical" ? typicalCaption(ex, d, repeats) : unusualCaption({ ...ex, unusualInfo: info }, d);
  };
  setCaption();
  btn.addEventListener("click", async () => {
    if (btn.disabled) return;
    btn.disabled = true; btn.classList.add("busy"); btn.textContent = "Drawing…"; err.hidden = true;
    let r;
    try { r = await ask("redraw", { net, calls, group, draw: d + 1 }); }
    catch (e) {
      btn.disabled = false; btn.classList.remove("busy"); btn.textContent = "Draw again";
      err.textContent = ` Could not draw new hands: ${e.message}.`; err.hidden = false;
      return;
    }
    if (tok !== state.token || state.selected !== t || net !== state.net || !list.isConnected) return; // panel replaced
    d = r.draw; repeats = !!r.repeats; if (r.info) info = r.info;
    const fresh = exList(r.hands);
    fresh.dataset.group = group; fresh.dataset.draw = String(d);
    list.replaceWith(fresh); list = fresh;
    setCaption();
    btn.disabled = false; btn.classList.remove("busy"); btn.textContent = "Draw again";
  });
  return [head, list];
}
function typicalCaption(ex, d, repeats) {
  // owner: short captions, no draw numbers
  return `drawn at random from all ${fmtInt(ex.n)} matching deals.`;
}
// caption of the "Unusual hands" group (pool = the most unusual 5% of the hands read, at least 15, or all when few match)
function unusualCaption(ex, d = 0) {
  const u = ex.unusualInfo || { candidates: ex.sample, pool: ex.sample };
  if (u.pool >= u.candidates) return "drawn at random from the other matching hands.";
  return "unusually weak or strong, or with an unusually short or long suit.";
}
function cardsToPbnHand(cards) {
  const RK = "23456789TJQKA";
  return [3, 2, 1, 0].map((s) => cards.filter((c) => Math.floor(c / 13) === s).sort((a, b) => b - a).map((c) => RK[c % 13]).join(""));
}

// ------------------------------------------------------------------ running
async function run() {
  showError(null);
  cancel(state.running);
  state.running = null;
  const tok = ++state.token;
  let pair;
  try { pair = parsePair($("in-n").value, $("in-s").value); }
  catch (e) {
    if (!(e instanceof HandError)) throw e;
    showError(e.message);  // clear the previous deal's results so they are not mistaken for this input
    state.hands = null; state.result = null; state.selected = null;
    renderHands(); renderAuction(null); renderEstimate(null); setProgress(null);
    $("plain-compare").hidden = true; renderDetail();
    return;
  }
  state.hands = pair;
  state.cards = [handCards(pair[0]), handCards(pair[1])];
  $("in-n").value = handPbn(pair[0]); $("in-s").value = handPbn(pair[1]);
  renderHands();
  if (state.pendingSel !== undefined) { state.selected = state.pendingSel; state.pendingSel = undefined; }
  updateUrl();
  $("mode-label").textContent = MODES[state.mode] + (state.networks && state.networks.networks.length > 1 ? ` · ${netLabel(state.net)}` : "");
  renderEstimate(null);
  $("plain-compare").hidden = true;
  clear($("net-compare"));
  if (!state.net || !state.ready.has(state.net)) { // still loading: bid automatically when the network is ready (loadNetwork)
    state.queued = true; state.result = null;
    clear($("auction"), el("p", { class: "muted", text: state.failed.has(state.net) ? "Waiting for the network (download failed — see above)."
      : "Waiting for the network… the auction starts automatically as soon as it is ready." }));
    renderDetail(); loadingRender();
    if (state.net && state.networks) loadNetwork(state.net);
    return;
  }
  let plain;
  try { plain = await ask("plain", { net: state.net, n: state.cards[0], s: state.cards[1] }); }
  catch (e) { if (tok === state.token) { setProgress(null); showError(e.message); } return; }
  if (tok !== state.token) return;
  state.plain = plain;
  if (state.mode === "plain") { setProgress(null); state.result = plain; finishRender(); return; }
  state.result = { mode: "search", steps: [], calls: [] };
  renderAuction(state.result, { pending: true });
  clear($("detail"), el("p", { class: "muted", text: "Searching… you can click calls as they appear." }));
  const t0 = performance.now();
  const timer = setInterval(() => { if (tok === state.token && state.result && state.result.mode === "search" && state.searching !== undefined) tick(); }, 500);
  const tick = () => setProgress(`Searching call ${state.searching + 1}… ${((performance.now() - t0) / 1000).toFixed(0)} s`);
  state.searching = 4;
  tick();
  const job = ask("search", { net: state.net, n: state.cards[0], s: state.cards[1], k: state.k }, (p) => {
    if (tok !== state.token) return;
    state.result = { mode: "search", steps: p.steps, calls: p.steps.map((s) => s.call) };
    if (p.searching !== null) state.searching = p.searching;
    renderAuction(state.result, { pending: true });
  });
  state.running = job.id;
  let res;
  try { res = await job; }
  catch (e) { clearInterval(timer); if (tok === state.token) { setProgress(null); showError(e.message); } return; }
  clearInterval(timer);
  if (tok !== state.token) return;
  state.running = null;
  state.searching = undefined;
  setProgress(null);
  state.result = res;
  finishRender();
}

function finishRender() {
  const res = state.result;
  if (state.selected !== null && state.selected >= res.steps.length) state.selected = null;
  if (state.selected === null) {
    const ch = res.steps.findIndex((s) => s.search && s.search.changed);
    if (ch >= 0) state.selected = ch;
  }
  renderAuction(res);
  renderCompare();
  renderNetCompare();
  renderEstimate(res.estimate);
  renderDetail();
  updateUrl();
}

// ------------------------------------------------------------------ init
function init() {
  $("deal-form").addEventListener("submit", (e) => { e.preventDefault(); state.selected = null; run(); });
  $("btn-random").addEventListener("click", () => {
    const [n, s] = randomDeal(); $("in-n").value = n; $("in-s").value = s; state.selected = null; run();
  });
  $("btn-swap").addEventListener("click", () => {
    const n = $("in-n").value; $("in-n").value = $("in-s").value; $("in-s").value = n; state.selected = null; run();
  });
  document.querySelectorAll(".mode-btn").forEach((b) => b.addEventListener("click", () => setMode(b.dataset.mode, true)));
  $("k-select").addEventListener("change", () => { state.k = Number($("k-select").value); if (state.hands && state.mode === "search") run(); });
  $("btn-link").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(location.href); $("btn-link").textContent = "Copied"; }
    catch (_) { $("btn-link").textContent = "Copy from the address bar"; }
    setTimeout(() => { $("btn-link").textContent = "Copy link"; }, 1500);
  });
  const p = new URLSearchParams(location.search);
  const k = Number(p.get("k"));
  state.k = K_CHOICES.includes(k) ? k : DEFAULT_K;
  $("k-select").value = String(state.k);
  setMode(p.get("mode") || "plain", false);
  const net = p.get("net");
  state.net = net && /^[a-z0-9-]{1,40}$/.test(net) ? net : null; // checked against model/networks.json in start()
  $("ld-retry").addEventListener("click", retryLoads);
  startWorker();
  start();
  if (p.get("n") || p.get("s")) {
    $("in-n").value = (p.get("n") || "").slice(0, 200);
    $("in-s").value = (p.get("s") || "").slice(0, 200);
    const c = parseInt(p.get("call") || "", 10);
    state.pendingSel = Number.isFinite(c) && c >= 1 && c <= 37 ? c - 1 : undefined;
    run();
  }
}
init();
