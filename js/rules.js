// Auction rules of the 2-player game (as the training package): calls 0 = Pass, 1 + 5*(level-1) + strain
// = bid, strains C D H S NT. North (player 0) speaks first, players alternate (player of call i = i % 2). Pass is
// always legal; bids must be higher than the highest bid. The auction ends with the first Pass after a bid, or with
// two opening Passes (passed out). Declarer = the player who first bid the strain of the final contract.

export const N_ACTIONS = 36;
export const PASS = 0;
export const STRAINS = ["C", "D", "H", "S", "NT"];
export const MAX_AUCTION_LENGTH = 37;

export function callName(c) { return c === PASS ? "Pass" : `${Math.floor((c - 1) / 5) + 1}${STRAINS[(c - 1) % 5]}`; }
export function shortName(c) { return c === PASS ? "P" : callName(c); }
export function parseCall(tok) {
  const t = String(tok).trim().toUpperCase();
  if (t === "P" || t === "PASS") return PASS;
  const m = t.match(/^([1-7])(C|D|H|S|NT|N)$/);
  if (!m) throw new Error(`unknown call ${t.slice(0, 8)}`);
  return 1 + (Number(m[1]) - 1) * 5 + STRAINS.indexOf(m[2] === "N" ? "NT" : m[2]);
}

export function highestBid(calls) { let h = 0; for (const c of calls) if (c > h) h = c; return h; }

export function isComplete(calls) {
  const n = calls.length;
  return n >= 2 && calls[n - 1] === PASS; // a Pass at index >= 1 always ends the auction
}

export function legalMask(calls) { // Uint8Array(36), 1 = legal
  const h = highestBid(calls);
  const m = new Uint8Array(N_ACTIONS);
  m[PASS] = 1;
  for (let a = h + 1; a < N_ACTIONS; a++) m[a] = 1;
  return m;
}

export function validateCalls(calls) {
  if (calls.length > MAX_AUCTION_LENGTH) throw new Error("auction too long");
  let high = 0;
  calls.forEach((c, i) => {
    if (!Number.isInteger(c) || c < 0 || c >= N_ACTIONS) throw new Error("unknown call");
    if (c === PASS) { if (i > 0 && i !== calls.length - 1) throw new Error("a Pass after the first call ends the auction"); }
    else if (c <= high) throw new Error(`${callName(c)} is not higher than ${callName(high)}`);
    else high = c;
  });
}

// tokens the policy reads: the calls in order, without a closing Pass (opening Pass included)
export function tokenCalls(calls) { return isComplete(calls) ? calls.slice(0, -1) : calls; }

export function declarer(calls) { // player 0 / 1, or null when passed out
  const h = highestBid(calls);
  if (h === PASS) return null;
  const strain = (h - 1) % 5;
  for (let i = 0; i < calls.length; i++) if (calls[i] !== PASS && (calls[i] - 1) % 5 === strain) return i % 2;
  return null;
}

export function finalContract(calls) {
  const h = highestBid(calls);
  if (h === PASS) return { contract: null, name: "Passed out", declarer: null };
  return { contract: h, name: callName(h), declarer: "NS"[declarer(calls)] };
}
