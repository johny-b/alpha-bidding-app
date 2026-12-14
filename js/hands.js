// Hand / deal parsing and validation (port of the reference bidapp/hands.py; tested against it).
// A hand in PBN notation, spades first: "AKQ4.J93.T72.865" (void = empty field or "-", 10 = T, any case).
// A full PBN deal "N:h1 h2 h3 h4" (first seat, then clockwise) or a [Deal "..."] tag gives its N and S hands.
// Cards: id = suit * 13 + rank, suits C D H S = 0..3, ranks 2..A = 0..12 (as the Python package).

export const RANKS = "23456789TJQKA";
export const SUIT_NAMES = ["spades", "hearts", "diamonds", "clubs"]; // PBN order
export const SUIT_SYMBOLS = ["♠", "♥", "♦", "♣"];
const HCP = { A: 4, K: 3, Q: 2, J: 1 };
export const MAX_INPUT = 200;
const SEATS = "NESW";
const SEAT_LONG = { N: "North", E: "East", S: "South", W: "West" };

export class HandError extends Error {}

function clean(text) {
  if (text === null || text === undefined) return "";
  if (typeof text !== "string") throw new HandError("hand must be a string");
  if (text.length > MAX_INPUT) throw new HandError(`input too long (more than ${MAX_INPUT} characters)`);
  return text.trim();
}

function plural(n, w) { return `${n} ${w}${n === 1 ? "" : "s"}`; }

export function parseHand(text, who = "hand") {
  let s = clean(text);
  if (!s) throw new HandError(`${who}: no hand given`);
  const orig = s;
  s = s.toUpperCase().replaceAll("10", "T").replaceAll(" ", "");
  const fields = s.split(".");
  if (fields.length !== 4)
    throw new HandError(`${who}: need 4 suits separated by dots (spades.hearts.diamonds.clubs), got ${plural(fields.length, "field")} in '${orig}'`);
  const out = [];
  for (let i = 0; i < 4; i++) {
    let f = fields[i];
    if (f === "-" || f === "—") f = "";
    const bad = [...new Set([...f].filter((c) => !RANKS.includes(c)))].sort();
    if (bad.length)
      throw new HandError(`${who}: invalid character${bad.length > 1 ? "s" : ""} ${bad.map((c) => `'${c}'`).join(" ")} in ${SUIT_NAMES[i]} (use AKQJT98765432, 10 for T, '-' or nothing for a void)`);
    const dup = [...new Set([...f].filter((c) => f.indexOf(c) !== f.lastIndexOf(c)))].sort();
    if (dup.length) throw new HandError(`${who}: ${SUIT_SYMBOLS[i]}${dup.join("")} listed twice in ${SUIT_NAMES[i]}`);
    out.push([...f].sort((a, b) => RANKS.indexOf(b) - RANKS.indexOf(a)).join(""));
  }
  const n = out.reduce((a, f) => a + f.length, 0);
  if (n !== 13) throw new HandError(`${who}: ${n} cards, a hand needs exactly 13`);
  return out;
}

export function handCards(h) { // -> sorted card ids
  const cs = [];
  h.forEach((f, i) => { for (const c of f) cs.push((3 - i) * 13 + RANKS.indexOf(c)); });
  return cs.sort((a, b) => a - b);
}
export function cardsToBits(cards) { const b = new Uint8Array(52); for (const c of cards) b[c] = 1; return b; }
export function bitsToHand(bits) {
  return [3, 2, 1, 0].map((s) => { let r = ""; for (let k = 12; k >= 0; k--) if (bits[s * 13 + k]) r += RANKS[k]; return r; });
}
export function cardName(c) { return SUIT_SYMBOLS[3 - Math.floor(c / 13)] + RANKS[c % 13]; }
export function handPbn(h) { return h.join("."); }
export function handHcp(h) { let s = 0; for (const f of h) for (const c of f) s += HCP[c] || 0; return s; }
export function handShape(h) { return h.map((f) => f.length); }
export function handInfo(h) { return { pbn: handPbn(h), suits: [...h], hcp: handHcp(h), shape: handShape(h) }; }

export function looksLikeDeal(text) {
  const s = typeof text === "string" ? text.trim() : "";
  return s.startsWith("[") || /^[NESWnesw]\s*:/.test(s) || s.split(/\s+/).filter(Boolean).length >= 4;
}

export function checkDisjoint(named) {
  const seen = new Map();
  for (const [name, h] of named) {
    for (const c of handCards(h).reverse()) {
      if (seen.has(c)) throw new HandError(`${cardName(c)} appears in both ${seen.get(c)} and ${name}`);
      seen.set(c, name);
    }
  }
}

export function parseDeal(text) {
  let s = clean(text);
  let m = s.match(/^\[\s*Deal\s+"([^"]*)"\s*\]$/i);
  if (m) s = m[1].trim();
  else if (s.startsWith("[")) throw new HandError('deal tag must look like [Deal "N:AKQ4.J93.T72.865 ..."]');
  let first = 0, rest = s;
  m = s.match(/^([NESWnesw])\s*:\s*(.*)$/);
  if (m) { first = SEATS.indexOf(m[1].toUpperCase()); rest = m[2]; }
  const parts = rest.split(/\s+/).filter(Boolean);
  if (parts.length !== 4)
    throw new HandError(`a PBN deal needs 4 hands separated by spaces (first seat:hand hand hand hand), got ${parts.length}`);
  const hands = {};
  parts.forEach((p, k) => {
    const seat = SEATS[(first + k) % 4];
    hands[seat] = p === "-" ? null : parseHand(p, `${SEAT_LONG[seat]} (in the deal)`);
  });
  for (const seat of "NS") if (!hands[seat]) throw new HandError(`the deal has no ${SEAT_LONG[seat]} hand`);
  checkDisjoint(Object.entries(hands).filter(([, h]) => h));
  return [hands.N, hands.S];
}

export function parsePair(north, south) {
  const n = clean(north), s = clean(south);
  if (looksLikeDeal(n) && (!s || s === n)) return parseDeal(n);
  if (looksLikeDeal(s) && !n) return parseDeal(s);
  const hn = parseHand(n, "North"), hs = parseHand(s, "South");
  checkDisjoint([["North", hn], ["South", hs]]);
  return [hn, hs];
}
