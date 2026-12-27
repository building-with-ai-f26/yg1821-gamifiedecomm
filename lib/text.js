// Text the database can always store (Dec 24, B3-1).
// Postgres refuses two things inside text: a NUL character (\u0000) and half of a 2-part character (a "lone surrogate":
// many emoji and some rare letters are 2 JavaScript characters, and .slice() can cut them in half). One such value in
// one row used to make every save fail. Use cleanText() for every text a player, an admin or a client's API stores.
// - removes NUL characters
// - turns a lone half into U+FFFD (the "unknown character" sign)
// - cuts to at most `max` characters, counted as whole characters (code points), so nothing is ever cut in half
export function cleanText(value, max = Infinity) {
  let s = String(value ?? "").replaceAll("\0", "").toWellFormed();
  if (s.length > max) s = Array.from(s).slice(0, max).join("");
  return s;
}
// True when the text can be stored as it is.
export const isCleanText = (s) => s.isWellFormed() && !s.includes("\0");

// ---- Player names ----
const ACCENT = "\\u0300-\\u036f\\u1ab0-\\u1aff\\u1dc0-\\u1dff\\u20d0-\\u20ff\\ufe20-\\ufe2f"; // the ones that pile up on any letter
const PILE = new RegExp(`([${ACCENT}])[${ACCENT}]+`, "gu");
export function cleanName(value, max = 24) {
  // The apostrophe stays (D'Souza), and so do the two invisible joiners where Indian spellings need them: after a virama.
  const s = cleanText(value, 200).replace(/[’‘]/g, "'").replace(/(?!(?<=[\u094d\u09cd\u0a4d\u0acd\u0b4d\u0bcd\u0c4d\u0ccd\u0d4d])[\u200c\u200d])(?:\p{Default_Ignorable_Code_Point}|[^\p{L}\p{N}\p{Mn}\p{Mc} .'_-])/gu, "").normalize("NFC")
    .replace(/(^|[^\p{L}\p{M}])\p{M}+/gu, "$1").replace(PILE, "$1").replace(/(\p{M}{3})\p{M}+/gu, "$1").replace(/ +/g, " ").trim();
  let out = "", letters = 0;
  for (const ch of s) { if (!/\p{M}/u.test(ch) && ++letters > max) break; out += ch; }
  return out.trim();
}
// Capital and small letters apart, because Greek H is a small n-like letter when small.
const pairs = (from, to) => { const a = [...from], b = [...to]; if (a.length !== b.length) throw new Error(`look-alikes don't line up: ${a.length} ${b.length}`); return a.map((c, i) => [c, b[i]]); };
const LOOKS = new Map([
  ...pairs("АВЕЅІЈКМНОРСТХҮԚԜҺаеѕіјкмнорстухүԛԝһԁӏӀвьгп", "ABESIJKMHOPCTXYQWhaesijkmhopctyxyqwhdllbbrn"),
  ...pairs("ΑΒΕΖΗΙΚΜΝΟΡΤΥΧϹϺαεικνορτυχγϲϳω", "ABEZHIKMNOPTYXCMaeikvoptuxycjw"),
  ...pairs("ıɩɑɡøØłŁđĐħŧǀⲟⲞ", "iiagoOlLdDhtloO"), ...pairs("०০੦૦୦௦౦೦൦ᴏ", "oooooooooo"),
]);
export function nameKeys(name) {
  const s = [...String(name).normalize("NFKD").replace(/[\u0300-\u036f\u0640\u093c\u09bc\u0a3c\u0abc\u0b3c\u0cbc]|['\u02b9-\u02c1\u02c6-\u02d1\u02ec\u02ee\ua78b\ua78c]|\p{Default_Ignorable_Code_Point}/gu, "")].map((c) => LOOKS.get(c) ?? c).join("");
  const key = (x) => x.toLowerCase().replace(/[ ._-]+/g, " ").trim();
  return [...new Set([key(s), key(s.replace(/[Il1]/g, "1").replace(/0/g, "o"))])];
}
export const nameLetters = (name) => [...name].filter((ch) => !/\p{M}|[\u200c\u200d]/u.test(ch)).length; // a letter with its marks counts once
export const APP_NAME = /^p[li1]ayer ?(?=[^ ]*\d)[\dilo]+$/; // "Player 12345", also with an I or O among the digits (test on nameKeys(name)[0])
