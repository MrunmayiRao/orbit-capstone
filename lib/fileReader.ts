// Reads an uploaded .csv or .xlsx file into rows of text cells, entirely in the browser.
// Nothing is uploaded: the file's bytes never leave this tab.
import * as XLSX from "xlsx";

export type Rows = string[][];
export interface SheetRows {
  name: string | null;
  rows: Rows;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** Excel value to the same text form a CSV would carry. */
function cellText(cell: XLSX.CellObject | undefined): string {
  if (!cell || cell.v === undefined || cell.v === null) return "";
  if (cell.t === "n" && typeof cell.v === "number") {
    const fmt = typeof cell.z === "string" ? cell.z : "";
    if (fmt && XLSX.SSF.is_date(fmt)) {
      const d = XLSX.SSF.parse_date_code(cell.v);
      if (d && d.y) return `${d.y}-${pad2(d.m)}-${pad2(d.d)}`;
    }
    return String(cell.v); // integers print without ".0", like the prototype
  }
  if (cell.t === "b") return cell.v ? "True" : "False";
  if (cell.t === "d" && cell.v instanceof Date) {
    const d = cell.v;
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }
  if (cell.t === "e") return typeof cell.w === "string" ? cell.w.trim() : "";
  return String(cell.v).trim();
}

function sheetRows(ws: XLSX.WorkSheet): Rows {
  // Some HRIS exporters write wrong dimensions, so measure the cells that are really there.
  let maxR = -1;
  let maxC = -1;
  for (const key of Object.keys(ws)) {
    if (key[0] === "!") continue;
    const { r, c } = XLSX.utils.decode_cell(key);
    if (r > maxR) maxR = r;
    if (c > maxC) maxC = c;
  }
  const rows: Rows = [];
  for (let r = 0; r <= maxR; r++) {
    const row: string[] = [];
    for (let c = 0; c <= maxC; c++) row.push(cellText(ws[XLSX.utils.encode_cell({ r, c })]));
    rows.push(row);
  }
  return rows;
}

function decodeText(raw: Uint8Array): string {
  const tries: string[] = ["utf-8"];
  if ((raw[0] === 0xff && raw[1] === 0xfe) || (raw[0] === 0xfe && raw[1] === 0xff)) {
    tries.push(raw[0] === 0xff ? "utf-16le" : "utf-16be");
  } else {
    tries.push("windows-1252");
  }
  tries.push("iso-8859-1");
  for (const enc of tries) {
    try {
      return new TextDecoder(enc, { fatal: true }).decode(raw).replace(/^\ufeff/, "");
    } catch {
      continue;
    }
  }
  return new TextDecoder("iso-8859-1").decode(raw);
}

/** Python csv.reader semantics: quotes are special only at the start of a field. */
export function parseCsv(text: string): Rows {
  const sample = text.slice(0, 20000);
  const delim = [",", ";", "\t", "|"].reduce((best, d) =>
    sample.split(d).length > sample.split(best).length ? d : best,
  );
  const rows: Rows = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let atStart = true;
  let quoted = false;
  const endField = () => {
    row.push(field);
    field = "";
    atStart = true;
    quoted = false;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && atStart) {
      inQuotes = true;
      quoted = true;
      atStart = false;
    } else if (ch === delim) {
      endField();
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      if (row.length || field || quoted) endField();
      rows.push(row);
      row = [];
    } else {
      field += ch;
      atStart = false;
    }
  }
  if (row.length || field || quoted) {
    endField();
    rows.push(row);
  }
  return rows.map((r) => r.map((c) => c.trim()));
}

/** Every candidate sheet; the engine picks the one with the best header. */
export function readFile(buffer: ArrayBuffer, sheet?: string | null): SheetRows[] {
  const raw = new Uint8Array(buffer);
  if (raw[0] === 0x50 && raw[1] === 0x4b && raw[2] === 0x03 && raw[3] === 0x04) {
    const wb = XLSX.read(raw, { type: "array", cellNF: true, cellDates: false, dense: false });
    if (sheet && !wb.SheetNames.includes(sheet)) {
      throw new Error(`Sheet not found: ${sheet}. Available: ${wb.SheetNames.join(", ")}`);
    }
    return wb.SheetNames.filter((n) => !sheet || n === sheet).map((name) => ({
      name,
      rows: sheetRows(wb.Sheets[name]),
    }));
  }
  if (raw[0] === 0xd0 && raw[1] === 0xcf && raw[2] === 0x11 && raw[3] === 0xe0) {
    throw new Error("Legacy .xls or password-protected workbook: save as plain .xlsx.");
  }
  return [{ name: null, rows: parseCsv(decodeText(raw)) }];
}
