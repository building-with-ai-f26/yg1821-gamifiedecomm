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
