// CSV reader for the vendor import, private demos (server.js) and scripts/load-products.mjs: commas, double quotes (""
// inside quotes is one "), line breaks inside quotes, CRLF, a leading BOM. Returns rows of cells (not trimmed); row.line
// is the line of the file the row starts on. An unclosed quote throws, naming its line. sep: "\t" for cells pasted from a
// spreadsheet.
export function parseCsv(text, sep = ",") {
  const src = String(text ?? "").replace(/^\uFEFF/, "");
  const rows = []; let row = [], cell = "", quoted = false, line = 1, start = 1, quoteLine = 1;
  const endRow = () => { row.push(cell); rows.push(Object.assign(row, { line: start })); row = []; cell = ""; };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i], newLine = ch === "\n" || (ch === "\r" && src[i + 1] !== "\n");
    if (newLine) line++;
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && !cell.trim()) { quoted = true; quoteLine = line; cell = ""; }
    else if (ch === sep) { row.push(cell); cell = ""; }
    else if (newLine) { endRow(); start = line; }
    else if (ch !== "\r") cell += ch;
  }
  if (quoted) throw new Error(`A quoted value is never closed (check the double quotes on line ${quoteLine})`);
  if (cell || row.length) endRow();
  return rows;
}
