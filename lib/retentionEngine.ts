// Orbit retention engine: dataset-agnostic HR ingestion, feature engineering, calibrated
// cohort risk scoring and driver attribution. A TypeScript port of data_engine.py and the
// analytics in app.py. Everything runs in the browser; no employee row is ever sent anywhere.
//
// Privacy (Rulebook Section 1.1): employee IDs and manager names/IDs are read only to remove
// duplicates and to compute the manager attrition signal. They are dropped before any row
// leaves processTable(), and no individual score is ever exposed by the dataset this file builds.

import { readFile, type Rows, type SheetRows } from "./fileReader";
import { mulberry32, RiskModel, type ModelRow } from "./riskModel";
import {
  AMBER_FROM,
  DEMO_SEED,
  DRIVERS,
  DRIVER_ORDER,
  EXIT_REASON_PATTERNS,
  LABEL_FIELDS,
  LAKH,
  MIN_COHORT,
  OTHER,
  RED_ABOVE,
  type DriverKey,
  type FeatureKey,
  type Rag,
} from "./rulebook";

// ================================================================ schema
export const FIELDS = [
  "emp_id",
  "department",
  "location",
  "manager",
  "tenure_years",
  "annual_ctc",
  "attrition_flag",
  "exit_reason",
  "exit_month",
  "role",
  "join_date",
  "overtime",
  "promotion",
] as const;
export type Field = (typeof FIELDS)[number];
export type Mapping = Record<Field, string | null>;
export type Overrides = Partial<Record<Field, string | null>>;

const CANONICAL: Field[] = [
  "emp_id",
  "department",
  "location",
  "manager",
  "tenure_years",
  "annual_ctc",
  "attrition_flag",
  "exit_reason",
  "exit_month",
];

// Ordered by priority. Matched on normalized headers.
const SYNONYMS: Record<Field, string[]> = {
  emp_id: ["emp id", "employee id", "employee code", "emp code", "employee number", "emp no", "employee no",
    "empid", "worker id", "associate id", "person id", "user id", "staff id", "ecode", "personnel number"],
  department: ["department", "department name", "dept", "dept name", "sub department", "business unit",
    "practice", "vertical", "org unit", "organization unit", "organisation unit", "function", "division"],
  location: ["location", "work location", "base location", "office location", "work city", "city", "hub",
    "work site", "office", "branch", "site", "center", "centre", "region"],
  manager: ["manager id", "reporting manager id", "manager employee id", "reporting manager employee code",
    "manager", "manager name", "reporting manager", "line manager", "supervisor", "reporting to",
    "reports to", "reporting officer", "l1 manager"],
  tenure_years: ["tenure years", "tenure", "vintage", "service years", "years at company", "years of service",
    "tenure months", "company tenure", "length of service"],
  annual_ctc: ["annual ctc", "ctc", "current ctc", "total ctc", "fixed ctc", "annual salary", "salary",
    "ctc lpa", "annual compensation", "total base pay annualized", "annual base salary", "monthly ctc",
    "monthly salary", "monthly income", "gross salary", "base salary", "base pay"],
  attrition_flag: ["attrition flag", "is attrited", "attrition", "attrited", "resigned", "has left", "left",
    "terminated", "active status", "is active", "employment status", "employee status", "worker status",
    "status"],
  exit_reason: ["exit reason", "reason for exit", "reason for leaving", "reason for resignation",
    "resignation reason", "separation reason", "primary termination reason", "termination reason",
    "attrition reason"],
  exit_month: ["dor", "date of resignation", "resignation date", "date of exit", "exit date",
    "last working day", "last working date", "last day of work", "lwd", "date of leaving",
    "termination date", "separation date", "date of relieving", "relieving date", "exit month"],
  // Optional helpers (not canonical, but overridable)
  role: ["role", "designation", "job title", "job role", "job profile", "business title", "position", "title",
    "band", "grade", "job level", "level"],
  join_date: ["doj", "date of joining", "joining date", "original hire date", "hire date", "date of hire",
    "continuous service date"],
  overtime: ["overtime hours", "ot hours", "monthly overtime hours", "overtime", "over time",
    "avg weekly hours", "weekly hours", "average monthly hours", "avg daily hours"],
  promotion: ["months since last promotion", "months since promotion", "years since last promotion",
    "years since promotion", "last promotion date", "date of last promotion"],
};

// Headers containing these tokens are never matched to the field
const EXCLUDE: Partial<Record<Field, Set<string>>> = {
  emp_id: new Set(["manager", "supervisor", "reporting"]),
  manager: new Set(["rating", "score", "feedback", "email"]),
  annual_ctc: new Set(["hike", "increase", "increment", "band", "expected", "previous", "percent"]),
  department: new Set(["id", "code", "manager", "head"]),
  location: new Set(["cost", "manager", "profit"]),
  attrition_flag: new Set(["reason", "date", "marital", "risk"]),
  exit_reason: new Set(["date"]),
  role: new Set(["manager", "education", "satisfaction", "risk", "stress", "engagement", "performance", "pay",
    "salary", "ctc"]),
};

const POST_EXIT =
  /\b(exit\w*|resign\w*|reliev\w*|last working|last day of work|lwd|dor|terminat\w*|separation|notice|fnf|full and final|rehire\w*|attrit\w*|date of leaving|reason for leaving)\b/;
// "0" is deliberately NOT null: it is a valid status, tenure and overtime value
const NULLS = new Set(["", "na", "n a", "nan", "none", "null", "nil", "not applicable", "nat"]);
const LEFT = new Set(["1", "yes", "y", "true", "left", "inactive", "attrited", "on notice", "serving notice",
  "notice period"]);
const LEFT_STEMS = ["resign", "terminat", "separat", "exit", "reliev", "abscond", "voluntary", "involuntary"];
const STAYED = new Set(["0", "no", "n", "false", "active", "current", "working", "employed", "retained",
  "confirmed", "probation", "on probation", "on leave"]);
export const BASELINE_ATTRITION = 0.18;
export const BASELINE_FEATURES: FeatureKey[] = ["tenure_years", "ctc_peer_ratio", "manager_attrition_rate",
  "overtime_load_proxy", "months_since_promotion_proxy"];

// ================================================================ small helpers
type Cell = string | null;
const isNum = (v: number) => !Number.isNaN(v);

export function norm(x: unknown): string {
  const s = String(x).replace(/([a-z])([A-Z])/g, "$1 $2");
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean).join(" ");
}

function median(values: number[]): number {
  const v = values.filter(isNum).sort((a, b) => a - b);
  if (!v.length) return NaN;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

function mean(values: number[]): number {
  const v = values.filter(isNum);
  return v.length ? v.reduce((s, x) => s + x, 0) / v.length : NaN;
}

function stdPop(values: number[]): number {
  const v = values.filter(isNum);
  if (!v.length) return NaN;
  const m = v.reduce((s, x) => s + x, 0) / v.length;
  return Math.sqrt(v.reduce((s, x) => s + (x - m) ** 2, 0) / v.length);
}

function notnaShare(values: number[]): number {
  return values.length ? values.filter(isNum).length / values.length : 0;
}

export function matchScore(header: string, field: Field): number {
  const h = norm(header);
  const ex = EXCLUDE[field];
  if (!h || (ex && h.split(" ").some((t) => ex.has(t)))) return 0;
  const syns = SYNONYMS[field];
  const flat = h.split(" ").join("");
  for (let i = 0; i < syns.length; i++) {
    if (h === syns[i] || flat === syns[i].split(" ").join("")) return 1000 - i;
  }
  if (field === "attrition_flag" || field === "role") return 0; // too ambiguous for partial matching
  for (let i = 0; i < syns.length; i++) if (` ${h} `.includes(` ${syns[i]} `)) return 500 - i;
  return 0;
}

// ================================================================ ingestion
function scoreRow(row: string[]): [number, boolean] {
  const cells = row.filter((c) => c && c.length <= 60);
  const hits = FIELDS.filter((f) => cells.some((c) => matchScore(c, f) > 0));
  return [hits.length, hits.includes("emp_id")];
}

/** Row matching the most distinct fields (short text cells only). */
export function findHeaderRow(rows: Rows, scan = 100): number {
  let best = -1;
  let bestScore = 1;
  rows.slice(0, scan).forEach((row, i) => {
    const s = scoreRow(row)[0];
    if (s > bestScore) {
      best = i;
      bestScore = s;
    }
  });
  if (best < 0) throw new Error("No header row found: need at least 2 recognizable HR columns.");
  return best;
}

/** Pick the sheet with the best header score (ties: has employee ID, then most rows). */
function pickSheet(sheets: SheetRows[]): SheetRows {
  if (sheets.length === 1 && sheets[0].name === null) return sheets[0];
  let best: { key: [number, number, number]; sheet: SheetRows } | null = null;
  for (const sheet of sheets) {
    let h: number;
    try {
      h = findHeaderRow(sheet.rows);
    } catch {
      continue;
    }
    const [score, hasId] = scoreRow(sheet.rows[h]);
    const key: [number, number, number] = [score, hasId ? 1 : 0, sheet.rows.length - h];
    const better =
      !best ||
      key[0] > best.key[0] ||
      (key[0] === best.key[0] && (key[1] > best.key[1] || (key[1] === best.key[1] && key[2] > best.key[2])));
    if (better) best = { key, sheet };
  }
  if (!best) throw new Error("No sheet contains a recognizable HR header row.");
  return best.sheet;
}

export interface RawTable {
  columns: string[];
  data: Cell[][]; // column-major: data[column][row]
  nRows: number;
}

export interface IngestInfo {
  sheet: string | null;
  header_row: number;
  repeated_headers_removed: number;
  summary_rows_removed: number;
}

export function ingestRows(sheets: SheetRows[]): { table: RawTable; info: IngestInfo } {
  const { name, rows } = pickSheet(sheets);
  const h = findHeaderRow(rows);
  const width = Math.max(...rows.slice(h).map((r) => r.length));
  const pad = (r: string[]) => Array.from({ length: width }, (_, i) => (i < r.length ? r[i] : ""));
  const header = pad(rows[h]);

  // Two-tier headers: forward-filled group labels name blank or duplicate sub-headers
  const group: string[] = Array(width).fill("");
  if (h && rows[h - 1].filter(Boolean).length >= 2) {
    let last = "";
    pad(rows[h - 1]).forEach((c, i) => {
      last = c || last;
      group[i] = last;
    });
  }
  const names: string[] = [];
  const seen = new Set<string>();
  header.forEach((c, i) => {
    let nm = c || group[i] || `column_${i}`;
    if (seen.has(nm) && group[i] && group[i] !== nm) nm = `${group[i]} ${nm}`;
    const base = nm;
    let n = 2;
    while (seen.has(nm)) nm = `${base}_${n++}`;
    seen.add(nm);
    names.push(nm);
  });

  const headNorm = header.map(norm);
  const keep: string[][] = [];
  let repeats = 0;
  let totals = 0;
  const summary = /^(grand total|sub ?total|total|summary|report|page|end of)\b/;
  for (const r0 of rows.slice(h + 1)) {
    const r = pad(r0);
    const filled = r.map((c, i) => [i, c] as const).filter(([, c]) => c);
    if (!filled.length) continue;
    if (filled.filter(([i, c]) => norm(c) === headNorm[i]).length >= Math.max(2, 0.6 * filled.length)) {
      repeats++;
    } else if (filled.length <= Math.max(2, Math.floor(width / 3)) && filled.some(([, c]) => summary.test(norm(c)))) {
      totals++;
    } else {
      keep.push(r);
    }
  }
  const columns: string[] = [];
  const data: Cell[][] = [];
  names.forEach((nm, j) => {
    const col = keep.map((r) => (r[j] === "" ? null : r[j]));
    if (col.some((v) => v !== null)) {
      columns.push(nm);
      data.push(col);
    }
  });
  return {
    table: { columns, data, nRows: keep.length },
    info: { sheet: name, header_row: h, repeated_headers_removed: repeats, summary_rows_removed: totals },
  };
}

export function ingestFile(buffer: ArrayBuffer, sheet?: string | null) {
  return ingestRows(readFile(buffer, sheet));
}

// ================================================================ parsers
/** zeroIsBlank: for exit date/reason fields, where 0 or 00/00/0000 is a placeholder. */
function cleanText(values: Cell[], zeroIsBlank = false): Cell[] {
  return values.map((v) => {
    if (v === null) return null;
    const s = v.trim();
    if (NULLS.has(norm(s))) return null;
    if (zeroIsBlank && /^[0\s./:-]+$/.test(s)) return null;
    return s;
  });
}

/** 1 = left, 0 = stayed, NaN = unrecognized. */
function parseStatus(values: Cell[], header: string): number[] {
  const activeStyle = norm(header).split(" ").includes("active"); // "Is Active = Yes" means stayed
  return cleanText(values).map((raw) => {
    if (raw === null) return NaN;
    const v = norm(raw.replace(/\.0+$/, ""));
    if (activeStyle && ["1", "yes", "y", "true"].includes(v)) return 0;
    if (activeStyle && ["0", "no", "n", "false"].includes(v)) return 1;
    if (LEFT.has(v) || LEFT_STEMS.some((s) => v.startsWith(s))) return 1;
    return STAYED.has(v) ? 0 : NaN;
  });
}

const UNIT_MULT: Record<string, number> = { lpa: 1e5, lakh: 1e5, lakhs: 1e5, lac: 1e5, lacs: 1e5, l: 1e5,
  cr: 1e7, crore: 1e7, crores: 1e7, k: 1e3, m: 1e6 };

function parseNumber(values: Cell[], header = ""): number[] {
  const dflt = /\b(lpa|lakhs?|lacs?)\b/.test(norm(header)) ? 1e5 : 1;
  return values.map((v) => {
    if (v === null) return NaN;
    const t = v.toLowerCase().split(",").join("");
    const m = t.match(/(-?\d+(?:\.\d+)?)/);
    if (!m) return NaN;
    const u = t.match(/\d\s*(lpa|lakhs?|lacs?|l|crores?|cr|k|m)\b/);
    const mult = u ? UNIT_MULT[u[1]] ?? dflt : dflt;
    return parseFloat(m[1]) * mult;
  });
}

function isPlainNumber(s: string): boolean {
  return /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/.test(s);
}

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8,
  sep: 9, sept: 9, oct: 10, nov: 11, dec: 12, january: 1, february: 2, march: 3, april: 4, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };

function utc(y: number, m: number, d: number): number {
  if (m < 1 || m > 12 || d < 1 || d > 31) return NaN;
  const t = Date.UTC(y, m - 1, d);
  return new Date(t).getUTCDate() === d ? t : NaN;
}

const fullYear = (y: number) => (y < 100 ? (y <= 69 ? 2000 + y : 1900 + y) : y);

function parseDateText(s: string, dayfirst: boolean): number {
  const t = s.trim();
  let m = t.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
  if (m) return utc(+m[1], +m[2], +m[3]);
  m = t.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\b/);
  if (m) {
    let a = +m[1];
    let b = +m[2];
    const y = fullYear(+m[3]);
    let [d, mo] = dayfirst ? [a, b] : [b, a];
    if (mo > 12 && d <= 12) [d, mo] = [mo, d];
    a = d;
    b = mo;
    return utc(y, b, a);
  }
  m = t.match(/^(\d{4})[-/.](\d{1,2})$/);
  if (m) return utc(+m[1], +m[2], 1);
  m = t.match(/^(\d{1,2})[-/.](\d{4})$/);
  if (m) return utc(+m[2], +m[1], 1);
  // Month-name forms: "12 Jan 2024", "Jan 12, 2024", "15-Jan-24", "March 2024", "Mar-23"
  const words = t.toLowerCase().match(/[a-z]+|\d+/g) ?? [];
  const monthWord = words.find((w) => MONTHS[w] !== undefined);
  if (!monthWord) return NaN;
  const nums = words.filter((w) => /^\d+$/.test(w));
  const four = nums.find((w) => w.length === 4);
  if (four) {
    const day = nums.find((w) => w !== four && +w >= 1 && +w <= 31);
    return utc(+four, MONTHS[monthWord], day ? +day : 1);
  }
  if (nums.length >= 2) return utc(fullYear(+nums[nums.length - 1]), MONTHS[monthWord], +nums[0]);
  if (nums.length === 1) return utc(fullYear(+nums[0]), MONTHS[monthWord], 1);
  return NaN;
}

/** Dates as UTC milliseconds (NaN when unparseable). */
function parseDates(values: Cell[], dayfirst?: boolean | null): number[] {
  const t = cleanText(values);
  if (dayfirst === undefined || dayfirst === null) {
    // infer from unambiguous values; default day-first
    let firstBig = 0;
    let secondBig = 0;
    for (const v of t) {
      const m = v?.match(/^(\d{1,2})[/.-](\d{1,2})[/.-]\d{2,4}/);
      if (!m) continue;
      if (+m[1] > 12) firstBig++;
      if (+m[2] > 12) secondBig++;
    }
    dayfirst = !(secondBig > firstBig);
  }
  return t.map((v) => {
    if (v === null) return NaN;
    if (isPlainNumber(v)) {
      const serial = parseFloat(v);
      // Excel serial date, origin 1899-12-30
      return serial >= 20000 && serial <= 80000 ? Math.round((serial - 25569) * 864e5) : NaN;
    }
    const iso = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (iso) return utc(+iso[1], +iso[2], +iso[3]);
    return parseDateText(v, dayfirst as boolean);
  });
}

const DAY = 864e5;
const daysBetween = (a: number, b: number) => Math.floor((a - b) / DAY);

function ymOf(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

// ================================================================ privacy filters
const ENGINE_PII_HEADER =
  /\b(name|id|code|e ?mail|phone|mobile|contact|aadh?aar|pan|passport|dob|birth|address|bank|account|ifsc|uan|pf|esic?|father|mother|spouse|emergency|manager|supervisor|reporting|reports to)\b/;
const ENGINE_PII_VALUE =
  /[\w.+-]+@[\w-]+\.\w+|\b\d{4}[ -]?\d{4}[ -]?\d{4}\b|\b[A-Z]{5}\d{4}[A-Z]\b|(?<!\d)(?:\+91[ -]?)?[6-9]\d{9}(?!\d)|\b[A-Z]{1,5}[-_/]?\d{3,}\b/i;

function engineIsPii(column: string, values: string[]): boolean {
  if (ENGINE_PII_HEADER.test(norm(column))) return true;
  const vals = values.slice(0, 50);
  return vals.length > 0 && vals.filter((v) => ENGINE_PII_VALUE.test(v)).length / vals.length > 0.3;
}

// App-level rule: columns that must never label a team (names, contact details, IDs).
const APP_PII_HEADER =
  /\b(e ?mail|mail id|phone|mobile|contact|address|aadhaar|aadhar|pan|passport|uan|birth|dob|manager|supervisor|(employee|emp|first|last|middle|full|worker|associate|staff|person) name)\b|^name$/;
const APP_PII_VALUE = /[^@\s]+@[^@\s]+\.\w+|^\+?[\d\s-]{10,}$/;

export function isPiiColumn(table: RawTable, column: string): boolean {
  if (APP_PII_HEADER.test(norm(column))) return true;
  if (matchScore(column, "emp_id") || matchScore(column, "manager")) return true;
  const j = table.columns.indexOf(column);
  const values = (table.data[j] ?? []).filter((v): v is string => v !== null).slice(0, 500);
  return values.length > 0 && values.filter((v) => APP_PII_VALUE.test(v)).length / values.length > 0.3;
}

// ================================================================ smart mapping
/** {field: column or null}. Best matches claim columns first; no column is used twice. */
export function autoMap(columns: string[]): Mapping {
  const ranked: [number, number, Field, string][] = [];
  for (const f of FIELDS) columns.forEach((c, i) => ranked.push([matchScore(c, f), -i, f, c]));
  // Python sorts on (score, -index) descending with a stable sort over fields in order
  const indexed = ranked.map((r, k) => ({ r, k }));
  indexed.sort((a, b) => b.r[0] - a.r[0] || b.r[1] - a.r[1] || a.k - b.k);
  const mapping = Object.fromEntries(FIELDS.map((f) => [f, null])) as Mapping;
  const used = new Set<string>();
  for (const { r } of indexed) {
    const [score, , f, c] = r;
    if (score && mapping[f] === null && !used.has(c)) {
      mapping[f] = c;
      used.add(c);
    }
  }
  return mapping;
}

/** Merge mapping choices. null / "" / "(none)" unmaps a field. */
export function applyOverrides(mapping: Mapping, overrides: Overrides, columns: string[]): Mapping {
  const out = { ...mapping };
  for (const [field, col] of Object.entries(overrides) as [Field, string | null][]) {
    if (!FIELDS.includes(field)) throw new Error(`Unknown field: ${field}`);
    if (col === null || col === undefined || col === "" || col === "(none)" || col === "None") {
      out[field] = null;
      continue;
    }
    if (!columns.includes(col)) throw new Error(`Column not found: ${col}`);
    for (const other of FIELDS) if (out[other] === col) out[other] = null;
    out[field] = col;
  }
  return out;
}

/** Conservative value-type test for a column the synonym rules did not claim. */
function infer(field: Field, header: string, values: string[]): boolean {
  const h = norm(header);
  if (!values.length) return false;
  const hint = (rx: RegExp) => rx.test(h);
  const nunique = new Set(values).size;
  if (field === "attrition_flag") {
    if (notnaShare(parseStatus(values, header)) < 0.9 || nunique > 8) return false;
    const words = new Set(values.map(norm));
    const explicit = [...words].some(
      (w) => LEFT_STEMS.some((s) => w.startsWith(s)) || ["left", "inactive", "attrited"].includes(w),
    );
    // bare Yes/No or 0/1 could be anything, so the header must say what it means
    return explicit || hint(/attri|left|leaver|exit|resign|active/);
  }
  if (field === "annual_ctc") {
    const n = parseNumber(values, header);
    return hint(/pay|package|gross|comp|remunerat|salary|ctc|wage|earning/) && notnaShare(n) >= 0.9 && median(n) >= 1000;
  }
  if (field === "tenure_years") {
    const n = parseNumber(values);
    const med = median(n);
    return (
      hint(/tenure|vintage|service|company|organi[sz]ation|duration/) &&
      notnaShare(n) >= 0.9 &&
      med >= 0 &&
      med <= 25 &&
      Math.max(...n.filter(isNum)) <= 600
    );
  }
  if (field === "exit_month") {
    return hint(/leav|exit|separat|resign|reliev|last|end/) && hint(/date|day|month|\bon\b/) && notnaShare(parseDates(values)) >= 0.8;
  }
  if (field === "exit_reason") {
    return hint(/leav|exit|separat|resign|attri/) && hint(/reason|note|comment|remark|why/) && notnaShare(parseNumber(values)) < 0.5;
  }
  if (field === "department") {
    return (
      hint(/\b(group|team|tower|stream|family|segment|cluster|pillar)\b/) &&
      nunique >= 2 &&
      nunique <= 60 &&
      notnaShare(parseNumber(values)) < 0.2
    );
  }
  return false;
}

export type MappingSource = "rule" | "inferred" | "override";

/** Rules first, then value-type inference. PII columns are never inspected for inference. */
function smartMap(columns: string[], samples: Record<string, string[]>, warnings: string[],
  sources: Partial<Record<Field, MappingSource>>): Mapping {
  const mapping = autoMap(columns);
  // "Employment Status = Permanent" is not an attrition signal: require readable values
  const readable = (c: string) => {
    const v = samples[c] ?? [];
    return !v.length || notnaShare(parseStatus(v, c)) >= 0.5;
  };
  if (mapping.attrition_flag && !readable(mapping.attrition_flag)) {
    const taken = new Set(FIELDS.filter((f) => f !== "attrition_flag" && mapping[f]).map((f) => mapping[f]));
    const others = columns
      .filter((c) => !taken.has(c) && matchScore(c, "attrition_flag"))
      .sort((a, b) => matchScore(b, "attrition_flag") - matchScore(a, "attrition_flag"));
    mapping.attrition_flag = others.find(readable) ?? null;
  }
  for (const f of FIELDS) if (mapping[f]) sources[f] = "rule";

  const safe = columns.filter((c) => !engineIsPii(c, samples[c] ?? []));
  const order: Field[] = ["exit_reason", "exit_month", "attrition_flag", "annual_ctc", "tenure_years", "department"];
  for (const f of order) {
    if (mapping[f]) continue;
    const used = new Set(Object.values(mapping));
    const hits = safe.filter((c) => !used.has(c) && infer(f, c, samples[c] ?? []));
    if (hits.length === 1) {
      mapping[f] = hits[0]; // ambiguous candidates are left for the user
      sources[f] = "inferred";
    } else if (hits.length) {
      warnings.push(`Several candidates for ${f}: ${hits.join(", ")}. Set it manually.`);
    }
  }
  return mapping;
}

// ================================================================ features
function crc32(text: string): number {
  const bytes = new TextEncoder().encode(text);
  let c = 0xffffffff;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** Smoothed manager attrition rate learned from `history` rows only. */
function managerRate(history: number[], target: number[], manager: Cell[], flag: (number | null)[],
  smoothing: number, out: number[]): void {
  const h = history.filter((i) => flag[i] !== null);
  const prior = h.length ? h.reduce((s, i) => s + (flag[i] as number), 0) / h.length : 0;
  const g = new Map<string, [number, number]>();
  for (const i of h) {
    const m = manager[i];
    if (m === null) continue;
    const e = g.get(m) ?? [0, 0];
    e[0] += flag[i] as number;
    e[1] += 1;
    g.set(m, e);
  }
  for (const i of target) {
    const m = manager[i];
    const e = m === null ? undefined : g.get(m);
    out[i] = e ? (e[0] + smoothing * prior) / (e[1] + smoothing) : prior;
  }
}

export interface EmployeeRow {
  department: string;
  location: string;
  role: string | null;
  team_name: string;
  tenure_years: number;
  annual_ctc: number;
  ctc_peer_ratio: number;
  manager_attrition_rate: number;
  overtime_load_proxy: number;
  months_since_promotion_proxy: number;
  attrition_flag: number | null;
  exit_reason: string | null;
  exit_month: string | null;
}

export interface ProcessReport extends IngestInfo {
  warnings: string[];
  mapping_source: Partial<Record<Field, MappingSource>>;
  as_of: string;
  duplicates_removed: number;
  team_basis: string;
  exits: number;
  needs_baseline: boolean;
  rows: number;
}

export interface ProcessResult {
  rows: EmployeeRow[];
  mapping: Mapping;
  report: ProcessReport;
  modelNumeric: FeatureKey[];
  modelCategorical: string[];
}

export function processTable(raw: RawTable, info: IngestInfo, overrides: Overrides = {},
  opts: { dayfirst?: boolean | null; smoothing?: number; asOf?: number } = {}): ProcessResult {
  const smoothing = opts.smoothing ?? 10;
  const n = raw.nRows;
  const warn: string[] = [];
  const samples: Record<string, string[]> = {};
  raw.columns.forEach((c, j) => {
    samples[c] = raw.data[j].filter((v): v is string => v !== null).slice(0, 200);
  });
  const sources: Partial<Record<Field, MappingSource>> = {};
  let mapping = smartMap(raw.columns, samples, warn, sources);
  mapping = applyOverrides(mapping, overrides, raw.columns);
  for (const f of Object.keys(overrides) as Field[]) sources[f] = "override";
  const mappingSource: Partial<Record<Field, MappingSource>> = {};
  for (const f of FIELDS) if (mapping[f] && sources[f]) mappingSource[f] = sources[f];
  const guessed = FIELDS.filter((f) => mappingSource[f] === "inferred");
  if (guessed.length) warn.push(`Please confirm these guessed mappings: ${guessed.join(", ")}`);

  const empty: Cell[] = Array(n).fill(null);
  const col = (f: Field): Cell[] => (mapping[f] ? raw.data[raw.columns.indexOf(mapping[f] as string)] : empty);

  const ids = cleanText(col("emp_id")).map((v) => (v === null ? null : v.toUpperCase().replace(/\.0$/, "")));
  const text: Partial<Record<Field, Cell[]>> = {};
  for (const f of ["department", "location", "manager", "role", "exit_reason"] as Field[]) {
    text[f] = cleanText(col(f), f === "exit_reason").map((v) => (v === null ? null : v.replace(/\s+/g, " ")));
  }
  const labels: Record<"department" | "location", string[]> = { department: [], location: [] };
  for (const f of ["department", "location"] as const) {
    // merge casing variants: the most common spelling wins (ties: the first in sort order)
    const counts = new Map<string, Map<string, number>>();
    for (const v of text[f]!) {
      if (v === null) continue;
      const k = v.toLowerCase();
      const m = counts.get(k) ?? new Map<string, number>();
      m.set(v, (m.get(v) ?? 0) + 1);
      counts.set(k, m);
    }
    const pick = new Map<string, string>();
    counts.forEach((m, k) => {
      const best = [...m.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))[0][0];
      pick.set(k, best);
    });
    labels[f] = text[f]!.map((v) => (v === null ? "Unknown" : pick.get(v.toLowerCase())!));
  }

  // Exit evidence: status column OR exit date OR exit reason
  const exitText = cleanText(col("exit_month"), true); // also covers month-only values
  const exitDate = parseDates(exitText, opts.dayfirst);
  const status = parseStatus(col("attrition_flag"), mapping.attrition_flag ?? "");
  const left = status.map((s, i) => s === 1 || exitText[i] !== null || text.exit_reason![i] !== null);
  const usable = Boolean(mapping.exit_month || mapping.exit_reason || status.some(isNum));
  const flag: (number | null)[] = left.map((l) => (usable ? (l ? 1 : 0) : null));
  if (!usable) warn.push("No attrition signal: attrition_flag is missing (scoring only).");
  const statusText = cleanText(col("attrition_flag"));
  const unknown = [...new Set(statusText.filter((v, i) => v !== null && !isNum(status[i])) as string[])].sort();
  if (unknown.length) warn.push(`Unrecognized status values (treated as no exit evidence): ${unknown.slice(0, 10).join(", ")}`);
  const exitMonth = exitDate.map((d, i) => (isNum(d) ? ymOf(d) : exitText[i]));

  const join = parseDates(col("join_date"), opts.dayfirst);
  const promoCol = mapping.promotion;
  const promoIsDate = Boolean(promoCol) && norm(promoCol).includes("date");
  const promoDate = promoIsDate ? parseDates(col("promotion"), opts.dayfirst) : null;
  let asOf = opts.asOf;
  if (asOf === undefined) {
    const seen = [exitDate, join, promoDate]
      .filter((d): d is number[] => d !== null && d.some(isNum))
      .map((d) => Math.max(...d.filter(isNum)));
    const now = new Date();
    const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    asOf = seen.length ? Math.min(Math.max(...seen), today) : today;
  }
  const end = exitDate.map((d) => (isNum(d) ? d : (asOf as number))); // leavers are measured up to their exit

  let tenure = parseNumber(col("tenure_years"));
  if (mapping.tenure_years && norm(mapping.tenure_years).includes("month")) tenure = tenure.map((t) => t / 12);
  tenure = tenure.map((t, i) => {
    const v = isNum(t) ? t : isNum(join[i]) ? daysBetween(end[i], join[i]) / 365.25 : NaN;
    return isNum(v) ? Math.max(v, 0) : NaN;
  });

  const ctcName = mapping.annual_ctc ?? "";
  let ctc = parseNumber(col("annual_ctc"), ctcName);
  if (norm(ctcName).includes("month")) ctc = ctc.map((v) => v * 12);
  ctc = ctc.map((v) => (v <= 0 ? NaN : v));

  // Deduplicate: prefer the row with exit evidence, then the most complete, then the latest
  const filled = Array.from({ length: n }, (_, i) => raw.data.reduce((s, c) => s + (c[i] !== null ? 1 : 0), 0));
  const order = Array.from({ length: n }, (_, i) => i).sort(
    (a, b) => Number(left[b]) - Number(left[a]) || filled[b] - filled[a] || b - a,
  );
  const dup: boolean[] = Array(n).fill(false);
  const seenIds = new Set<string>();
  for (const i of order) {
    const id = ids[i];
    if (id === null) continue;
    if (seenIds.has(id)) dup[i] = true;
    else seenIds.add(id);
  }
  const seenRows = new Set<string>();
  for (let i = 0; i < n; i++) {
    const key = JSON.stringify(raw.data.map((c) => c[i]));
    if (seenRows.has(key) && ids[i] === null) dup[i] = true;
    seenRows.add(key);
  }
  const kept = Array.from({ length: n }, (_, i) => i).filter((i) => !dup[i]);
  const duplicatesRemoved = n - kept.length;

  // Team names: a field is usable when at least half of its values are present
  const usableShare = (vals: Cell[]) =>
    kept.length ? kept.filter((i) => vals[i] !== null && vals[i] !== "Unknown").length / kept.length >= 0.5 : false;
  const team: string[] = Array(n).fill("All Employees");
  let teamBasis = "none";
  if (usableShare(labels.department)) {
    if (usableShare(labels.location)) {
      for (const i of kept) team[i] = `${labels.department[i]} - ${labels.location[i]}`;
      teamBasis = "department+location";
    } else {
      for (const i of kept) team[i] = labels.department[i];
      teamBasis = "department";
    }
  } else if (usableShare(labels.location)) {
    for (const i of kept) team[i] = labels.location[i];
    teamBasis = "location";
  } else if (usableShare(text.manager!)) {
    // never expose manager names or IDs
    const uniq = [...new Set(kept.map((i) => text.manager![i]).filter((v): v is string => v !== null))].sort();
    const code = new Map(uniq.map((m, k) => [m, k]));
    for (const i of kept) {
      const m = text.manager![i];
      team[i] = m === null ? "Unassigned" : `Manager Group ${String(code.get(m)! + 1).padStart(3, "0")}`;
    }
    teamBasis = "manager";
  } else if (usableShare(text.role!)) {
    for (const i of kept) team[i] = text.role![i] ?? "Unassigned";
    teamBasis = "role";
  }

  // CTC vs role median, then department, then company (groups need 5+ salaries)
  const peer: number[] = Array(n).fill(NaN);
  for (const groupVals of [text.role!, labels.department]) {
    const groups = new Map<string, number[]>();
    for (const i of kept) {
      const k = groupVals[i];
      if (k === null) continue;
      const arr = groups.get(k) ?? [];
      if (isNum(ctc[i])) arr.push(ctc[i]);
      groups.set(k, arr);
    }
    for (const i of kept) {
      if (isNum(peer[i])) continue;
      const k = groupVals[i];
      const arr = k === null ? undefined : groups.get(k);
      if (arr && arr.length >= 5) peer[i] = median(arr);
    }
  }
  const companyCtc = median(kept.map((i) => ctc[i]));
  const peerRatio = kept.map((i) => {
    const r = ctc[i] / (isNum(peer[i]) ? peer[i] : companyCtc);
    return isNum(r) ? r : 1.0;
  });

  const exits = kept.reduce((s, i) => s + (flag[i] ?? 0), 0);
  const needsBaseline = exits < 10 || kept.length - exits < 10;
  const mgrRate: number[] = Array(n).fill(BASELINE_ATTRITION); // neutral, not a false 0
  if (exits) {
    // Out-of-fold encoding: a row's own label never enters its feature
    const fold = new Map(kept.map((i) => [i, crc32(ids[i] ?? String(i)) % 5]));
    for (let k = 0; k < 5; k++) {
      const target = kept.filter((i) => fold.get(i) === k);
      const history = kept.filter((i) => fold.get(i) !== k);
      managerRate(history, target, text.manager!, flag, smoothing, mgrRate);
    }
  }

  const otName = norm(mapping.overtime ?? "");
  let ot = kept.map((i) => parseNumber([col("overtime")[i]])[0]);
  const over = (base: number) => ot.map((v) => (isNum(v) ? Math.max(v - base, 0) : NaN));
  if (otName.includes("weekly")) ot = over(40);
  else if (otName.includes("daily")) ot = over(9);
  else if (otName.includes("average monthly")) ot = over(173);
  if (mapping.overtime && !ot.some(isNum)) {
    // Yes/No style
    const yn: Record<string, number> = { yes: 20, y: 20, true: 20, no: 0, n: 0, false: 0 };
    ot = kept.map((i) => {
      const v = col("overtime")[i];
      const k = v === null ? "" : norm(v);
      return k in yn ? yn[k] : NaN;
    });
  }
  if (!ot.some(isNum)) warn.push("No overtime data: overtime_load_proxy set to 0.");
  const otMed = median(ot);
  const overtime = ot.map((v) => (isNum(v) ? v : isNum(otMed) ? otMed : 0));

  let months: number[];
  if (promoIsDate && promoDate) {
    months = kept.map((i) => (isNum(promoDate[i]) ? daysBetween(end[i], promoDate[i]) / 30.44 : NaN));
  } else {
    const yearly = norm(promoCol ?? "").includes("year");
    months = kept.map((i) => parseNumber([col("promotion")[i]])[0] * (yearly ? 12 : 1));
  }
  months = months.map((v) => (isNum(v) ? Math.max(v, 0) : NaN));
  if (!promoCol) warn.push("No promotion data: months_since_promotion_proxy uses tenure.");
  months = months.map((v, k) => (isNum(v) ? v : tenure[kept[k]] * 12));
  const mMed = median(months);
  months = months.map((v) => (isNum(v) ? v : isNum(mMed) ? mMed : 0));

  const missing = CANONICAL.filter((f) => !mapping[f] && f !== "tenure_years" && f !== "attrition_flag");
  if (missing.length) warn.push(`Unmapped fields: ${missing.join(", ")}`);

  // Model allowlist: no IDs, names, exit fields or free passthrough columns. Also drop any
  // feature a user override pointed at a post-exit column.
  const postExit = (f: string) => {
    const m = (mapping as Record<string, string | null>)[f];
    return Boolean(m) && POST_EXIT.test(norm(m));
  };
  const modelNumeric = BASELINE_FEATURES.filter((f) => !postExit(f));
  const modelCategorical = LABEL_FIELDS.filter((f) => !postExit(f)) as string[];

  const rows: EmployeeRow[] = kept.map((i, k) => ({
    department: labels.department[i],
    location: labels.location[i],
    role: text.role![i],
    team_name: team[i],
    tenure_years: tenure[i],
    annual_ctc: ctc[i],
    ctc_peer_ratio: peerRatio[k],
    manager_attrition_rate: mgrRate[i],
    overtime_load_proxy: overtime[k],
    months_since_promotion_proxy: months[k],
    attrition_flag: flag[i],
    exit_reason: text.exit_reason![i],
    exit_month: exitMonth[i],
  }));

  return {
    rows,
    mapping,
    report: {
      ...info,
      warnings: warn,
      mapping_source: mappingSource,
      as_of: new Date(asOf).toISOString().slice(0, 10),
      duplicates_removed: duplicatesRemoved,
      team_basis: teamBasis,
      exits,
      needs_baseline: needsBaseline,
      rows: kept.length,
    },
    modelNumeric,
    modelCategorical,
  };
}

// ================================================================ synthetic baseline
function normal(rand: () => number, mu: number, sigma: number): number {
  const u = 1 - rand();
  const v = rand();
  return mu + sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function gamma(rand: () => number, shape: number, scale: number): number {
  // Marsaglia-Tsang (shape >= 1)
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x: number;
    let v: number;
    do {
      x = normal(rand, 0, 1);
      v = 1 + c * x;
    } while (v <= 0);
    v = v ** 3;
    const u = rand();
    if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v * scale;
  }
}

function choice<T>(rand: () => number, items: T[], p?: number[]): T {
  const r = rand();
  if (!p) return items[Math.floor(r * items.length)];
  let acc = 0;
  for (let k = 0; k < items.length; k++) {
    acc += p[k];
    if (r < acc) return items[k];
  }
  return items[items.length - 1];
}

const clip = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

/** Synthetic employees built by the same pipeline. Effects are assumed, not learned from real data. */
export function generateSyntheticBaseline(n = 1000, seed = 42): EmployeeRow[] {
  const rand = mulberry32(seed);
  const nMgr = Math.max(Math.floor(n / 20), 2);
  const mgrEffects = Array.from({ length: nMgr }, () => normal(rand, 0, 0.8));
  const mgr = Array.from({ length: n }, () => Math.floor(rand() * nMgr));
  const roleBase: Record<string, number> = { Associate: 600000, Senior: 1100000, Lead: 1800000, Manager: 2600000 };
  const role = Array.from({ length: n }, () => choice(rand, ["Associate", "Senior", "Lead", "Manager"], [0.4, 0.3, 0.2, 0.1]));
  const tenure = Array.from({ length: n }, () => Math.round(clip(gamma(rand, 2, 2), 0.1, 25) * 10) / 10);
  const pay = Array.from({ length: n }, () => clip(normal(rand, 1, 0.18), 0.55, 1.6));
  const ctc = role.map((r, i) => roleBase[r] * pay[i]);
  const overtime = Array.from({ length: n }, () => Math.round(clip(gamma(rand, 2, 8), 0, 80)));
  const lag = tenure.map((t) => Math.round(Math.min(gamma(rand, 2, 11), t * 12)));
  const logitV = tenure.map(
    (t, i) => -0.18 * (t - 4) - 4.0 * (pay[i] - 1) + 0.045 * (overtime[i] - 16) + 0.035 * (lag[i] - 18) + mgrEffects[mgr[i]],
  );
  let lo = -10;
  let hi = 10; // solve the intercept for the target attrition rate
  for (let k = 0; k < 50; k++) {
    const mid = (lo + hi) / 2;
    const m = logitV.reduce((s, z) => s + 1 / (1 + Math.exp(-z - mid)), 0) / n;
    if (m > BASELINE_ATTRITION) hi = mid;
    else lo = mid;
  }
  const leftFlag = logitV.map((z) => rand() < 1 / (1 + Math.exp(-z - lo)));
  const dept = Array.from({ length: n }, () => choice(rand, ["Engineering", "Sales", "Operations", "Support"]));
  const loc = Array.from({ length: n }, () => choice(rand, ["Hub A", "Hub B", "Hub C"]));

  const columns = ["Employee ID", "Department", "Location", "Role", "Manager ID", "Tenure Years", "Annual CTC",
    "Attrition Flag", "Overtime Hours", "Months Since Last Promotion"];
  const data: Cell[][] = [
    Array.from({ length: n }, (_, i) => `SYN${String(i).padStart(6, "0")}`),
    dept,
    loc,
    role,
    mgr.map((m) => `M${String(m).padStart(4, "0")}`),
    tenure.map(String),
    ctc.map((v) => String(Math.round(v))),
    leftFlag.map((l) => (l ? "1" : "0")),
    overtime.map(String),
    lag.map(String),
  ];
  const info: IngestInfo = { sheet: null, header_row: 0, repeated_headers_removed: 0, summary_rows_removed: 0 };
  return processTable({ columns, data, nRows: n }, info).rows;
}

// ================================================================ cohort analytics (app.py)
export interface ActiveRow extends EmployeeRow {
  cohort: string;
  promotion_signal: number;
  p: number; // calibrated probability: used only inside cohort means, never rendered
  pos: number; // position in the model's training rows (for out-of-bag scoring)
}

export interface FrameRow extends EmployeeRow {
  cohort: string;
  exit_tag: DriverKey | null;
}

export interface TeamRow {
  team: string;
  headcount: number;
  risk: number;
  rag: Rag;
  driver: string;
  avg_ctc: number;
}

export interface Dataset {
  id: string;
  frame: FrameRow[];
  active: ActiveRow[];
  model: RiskModel;
  own: boolean;
  demo: boolean;
  useBaseline: boolean;
  missing: Set<DriverKey>;
  mapping: Mapping | null;
  report: { rows: number; duplicates_removed: number; as_of: string };
  warnings: string[];
  hasCtc: boolean;
  suppressed: boolean;
  noPromotion: boolean;
  teams: TeamRow[];
}

/** Section 2.1: RED > 20.0, AMBER 10.0 to 20.0 inclusive, GREEN < 10.0. */
export function ragOf(riskPct: number): Rag {
  const risk = Math.round(riskPct * 1e9) / 1e9; // removes floating-point dust, not real differences
  return risk > RED_ABOVE ? "RED" : risk >= AMBER_FROM ? "AMBER" : "GREEN";
}

/** One decimal, or more when one decimal would appear to contradict the RAG tier. */
export function fmtRisk(riskPct: number): string {
  for (const digits of [1, 2, 3]) {
    if (ragOf(Number(riskPct.toFixed(digits))) === ragOf(riskPct)) return `${riskPct.toFixed(digits)}%`;
  }
  return `${riskPct.toFixed(4)}%`;
}

export function fmtLakhs(rupees: number): string {
  const lakhs = rupees / LAKH;
  const [whole0, dec] = Math.abs(lakhs).toFixed(1).split(".");
  let whole = whole0;
  if (whole.length > 3) {
    // Indian digit grouping
    const head = whole.slice(0, -3);
    whole = `${head.replace(/(?<=\d)(?=(\d\d)+$)/g, ",")},${whole.slice(-3)}`;
  }
  return `${lakhs < 0 ? "-" : ""}₹${whole}.${dec} Lakhs`;
}

export function tagExitReason(text: string | null): DriverKey | null {
  if (text === null) return null;
  const t = norm(text);
  for (const [d, rx] of EXIT_REASON_PATTERNS) if (rx.test(t)) return d;
  return null;
}

/** Engine warnings, minus raw cell values (a mis-mapped status column could hold names). */
function safeWarnings(warnings: string[]): string[] {
  return warnings.map((w) =>
    w.startsWith("Unrecognized status values")
      ? "Some status values were not recognised and were treated as no exit evidence. Check the Attrition status column above."
      : w,
  );
}

let baselineCache: { model: RiskModel; medians: Record<FeatureKey, number> } | null = null;

/** Synthetic data only, so it is safe to share between datasets. */
export function baseline() {
  if (!baselineCache) {
    const base = generateSyntheticBaseline() as unknown as ModelRow[];
    const medians = Object.fromEntries(
      BASELINE_FEATURES.map((f) => [f, median(base.map((r) => r[f] as number))]),
    ) as Record<FeatureKey, number>;
    baselineCache = { model: new RiskModel(base, BASELINE_FEATURES, []), medians };
  }
  return baselineCache;
}

/** 1,000 synthetic employees split by department, hub and level, so the sandbox shows every tier. */
export function demoPopulation(): EmployeeRow[] {
  return generateSyntheticBaseline(1000, DEMO_SEED).map((r) => ({
    ...r,
    team_name: `${r.team_name} · ${r.role}s`,
    exit_month: null,
    exit_reason: null,
  }));
}

/** Score active employees, then keep only what cohort views need (Section 1.1). */
export function buildDataset(source: ProcessResult | EmployeeRow[], id: string): Dataset {
  const demo = Array.isArray(source);
  const rows = demo ? source : source.rows;
  const mapping = demo ? null : source.mapping;
  const report = demo
    ? { rows: rows.length, duplicates_removed: 0, as_of: new Date().toISOString().slice(0, 10), warnings: [] as string[], needs_baseline: true }
    : source.report;
  const missing = new Set<DriverKey>(
    demo ? [] : DRIVER_ORDER.filter((d) => !DRIVERS[d].source.some((s) => mapping![s as Field])),
  );
  const warnings = safeWarnings(report.warnings);
  const frame: FrameRow[] = rows.map((r) => ({
    ...r,
    attrition_flag: r.attrition_flag ?? 0,
    exit_tag: tagExitReason(r.exit_reason),
    cohort: r.team_name,
  }));
  const useBaseline = demo || report.needs_baseline;

  // A signal the file does not contain must not move the score. Left alone, the engine's
  // placeholders would (0 overtime reads as "very rested"), so hold it at a typical level.
  const base = useBaseline ? baseline() : null;
  const scoring: (EmployeeRow & { attrition_flag: number })[] = frame.map((r) => ({ ...r, attrition_flag: r.attrition_flag as number }));
  for (const d of missing) {
    const f = DRIVERS[d].feature;
    for (const r of scoring) r[f] = base ? base.medians[f] : 0;
  }
  const noPromotion = !demo && !mapping!.promotion;
  if (base && noPromotion) {
    // whole tenure is not time without a promotion
    const typical = base.medians.months_since_promotion_proxy;
    for (const r of scoring) {
      const m = r.tenure_years * 12;
      r.months_since_promotion_proxy = isNum(m) ? Math.min(m, typical) : typical;
    }
  }

  let model: RiskModel;
  let own: boolean;
  if (base) {
    model = base.model;
    own = false;
    const absent = [
      ["overtime", missing.has("overtime")],
      ["promotion", noPromotion],
    ].filter(([, gone]) => gone).map(([nm]) => nm);
    if (absent.length) warnings.push(`Risk is scored at a typical ${absent.join(" and ")} level, as the file has no such data.`);
  } else {
    const r = source as ProcessResult;
    model = new RiskModel(scoring as unknown as ModelRow[], r.modelNumeric, r.modelCategorical);
    own = true;
  }

  const activeIdx = scoring.map((r, i) => i).filter((i) => scoring[i].attrition_flag === 0);
  const probs = model.score(activeIdx.map((i) => scoring[i]) as unknown as ModelRow[], own ? activeIdx : null);
  let active: ActiveRow[] = activeIdx.map((i, k) => ({
    ...scoring[i],
    cohort: scoring[i].team_name,
    // Drivers use the engine's promotion signal (tenure-based when unmapped, and labelled so)
    promotion_signal: frame[i].months_since_promotion_proxy,
    p: probs[k],
    pos: i,
  }));
  const ctcValues = frame.map((r) => r.annual_ctc).filter(isNum);
  const hasCtc = ctcValues.length > 0;
  if (hasCtc && median(ctcValues) < 1000) {
    warnings.push("Pay values look too small to be rupees. If they are in lakhs, add 'LPA' to the column header and upload again.");
  }

  // Section 1.2: teams under 5 roll up; a rollup still under 5 is suppressed everywhere
  const sizes = new Map<string, number>();
  for (const r of active) sizes.set(r.team_name, (sizes.get(r.team_name) ?? 0) + 1);
  const small = new Set([...sizes].filter(([, s]) => s < MIN_COHORT).map(([t]) => t));
  for (const r of active) if (small.has(r.team_name)) r.cohort = OTHER;
  for (const r of frame) if (small.has(r.team_name)) r.cohort = OTHER;
  const suppressed = small.size > 0 && active.filter((r) => r.cohort === OTHER).length < MIN_COHORT;
  if (suppressed) active = active.filter((r) => r.cohort !== OTHER);

  const data: Dataset = {
    id,
    frame,
    active,
    model,
    own,
    demo,
    useBaseline,
    missing,
    mapping,
    report: { rows: report.rows, duplicates_removed: report.duplicates_removed, as_of: report.as_of },
    warnings,
    hasCtc,
    suppressed,
    noPromotion,
    teams: [],
  };
  data.teams = teamTable(data);
  return data;
}

export interface DriverRow {
  driver: DriverKey;
  value: number;
  company: number;
  z: number;
  breached: boolean;
  fromExits: boolean;
  fallback?: boolean;
}

function driverValue(r: ActiveRow, d: DriverKey): number {
  const spec = DRIVERS[d];
  return spec.driverColumn ? r.promotion_signal : r[spec.feature];
}

/** Adverse-direction distance from the company median, in company standard deviations. */
function zProfile(data: Dataset, members: ActiveRow[]) {
  const out = new Map<DriverKey, { value: number; company: number; z: number }>();
  for (const d of DRIVER_ORDER) {
    if (data.missing.has(d)) continue;
    const company = data.active.map((r) => driverValue(r, d));
    const team = members.map((r) => driverValue(r, d));
    if (company.filter(isNum).length < MIN_COHORT || team.filter(isNum).length < MIN_COHORT) continue;
    const sd = stdPop(company);
    const med = median(company);
    const value = median(team);
    const z = sd > 1e-9 ? (DRIVERS[d].sign * (value - med)) / sd : 0;
    out.set(d, { value, company: med, z: Math.round(z * 1e6) / 1e6 });
  }
  return out;
}

/** Tagged exit-reason counts for a team or department; empty when under 5 exits. */
function exitTags(data: Dataset, column: "cohort" | "department", value: string): Map<DriverKey, number> {
  const tags = data.frame
    .filter((r) => r.attrition_flag === 1 && r[column] === value && r.exit_tag !== null)
    .map((r) => r.exit_tag as DriverKey);
  const counts = new Map<DriverKey, number>();
  if (tags.length < MIN_COHORT) return counts;
  for (const t of tags) counts.set(t, (counts.get(t) ?? 0) + 1);
  return new Map([...counts].sort((a, b) => b[1] - a[1]));
}

const RULES: Record<DriverKey, (v: { value: number; company: number }) => boolean> = {
  compensation: (v) => v.value < 0.9,
  growth: (v) => v.value > 24,
  overtime: (v) => v.value > v.company,
  manager: (v) => v.value > v.company,
  early_tenure: (v) => v.value < 0.5,
};

/** Section 4.1: threshold test, z-score ranking, exit-reason tie-break, Green fallback. */
export function rankDrivers(data: Dataset, cohort: string, rag: Rag): DriverRow[] {
  const members = data.active.filter((r) => r.cohort === cohort);
  const profile = zProfile(data, members);
  const ownTags = exitTags(data, "cohort", cohort);
  let tieTags = ownTags;
  const departments = [...new Set(members.map((r) => r.department))];
  if (departments.length === 1 && departments[0] !== "Unknown") tieTags = exitTags(data, "department", departments[0]);
  const topTag = ownTags.size ? [...ownTags.keys()][0] : null;

  let rows: DriverRow[] = [...profile].map(([d, v]) => ({ driver: d, ...v, breached: RULES[d](v), fromExits: d === topTag }));
  rows.sort(
    (a, b) =>
      Number(!(a.breached || a.fromExits)) - Number(!(b.breached || b.fromExits)) ||
      b.z - a.z ||
      (tieTags.get(b.driver) ?? 0) - (tieTags.get(a.driver) ?? 0) ||
      DRIVER_ORDER.indexOf(a.driver) - DRIVER_ORDER.indexOf(b.driver),
  );

  if (rag === "GREEN" && !rows.some((r) => r.breached || r.fromExits)) {
    const tenure = members.map((r) => r.tenure_years).filter(isNum);
    const newShare = tenure.filter((t) => t < 0.5).length / Math.max(tenure.length, 1);
    const dflt: DriverKey = newShare >= 0.2 ? "early_tenure" : "growth";
    const first = rows.find((r) => r.driver === dflt) ?? {
      driver: dflt, value: NaN, company: NaN, z: 0, breached: false, fromExits: false,
    };
    rows = [{ ...first, fallback: true }, ...rows.filter((r) => r.driver !== dflt)];
  }
  if (!rows.length) {
    // file carries no usable signal at all
    rows = [{ driver: "growth", value: NaN, company: NaN, z: 0, breached: false, fromExits: false, fallback: true }];
  }
  return rows;
}

function teamTable(data: Dataset): TeamRow[] {
  const groups = new Map<string, ActiveRow[]>();
  for (const r of data.active) groups.set(r.cohort, [...(groups.get(r.cohort) ?? []), r]);
  const rows: TeamRow[] = [];
  for (const [cohort, g] of [...groups].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (g.length < MIN_COHORT) continue;
    const risk = mean(g.map((r) => r.p)) * 100;
    const rag = ragOf(risk);
    const pay = g.map((r) => r.annual_ctc).filter(isNum);
    rows.push({
      team: cohort,
      headcount: g.length,
      risk,
      rag,
      driver: DRIVERS[rankDrivers(data, cohort, rag)[0].driver].name,
      avg_ctc: pay.length >= MIN_COHORT ? mean(pay) : NaN,
    });
  }
  return rows.sort((a, b) => b.risk - a.risk);
}

const pct0 = (v: number) => `${Math.round(v * 100)}%`;

/** Plain-English reason, built only from cohort medians. */
export function explain(row: DriverRow, data: Dataset): string {
  const { value: v, company: c } = row;
  if (!isNum(v)) return "No adverse signal found. Growth conversations are the default for proactive retention.";
  let text: string;
  switch (row.driver) {
    case "compensation":
      text = `Typical pay is ${pct0(v)} of the peer median for the same role, against ${pct0(c)} across the company.`;
      break;
    case "growth":
      text = `Typical time since last promotion is ${v.toFixed(0)} months, against ${c.toFixed(0)} across the company.${
        data.noPromotion ? " This is estimated from tenure, as the file has no promotion data." : ""}`;
      break;
    case "overtime":
      if (data.active.every((r) => r.overtime_load_proxy === 0 || r.overtime_load_proxy === 20)) {
        text = `${v >= 10 ? "Most" : "Fewer than half"} of this team work overtime.`; // Yes/No column
      } else {
        text = `Typical overtime load is ${v.toFixed(0)} hours, against ${c.toFixed(0)} across the company.`;
      }
      break;
    case "manager":
      text = `Past attrition under this team's reporting line is ${(v * 100).toFixed(1)}%, against ${(c * 100).toFixed(1)}% across the company.`;
      break;
    default:
      text = `Typical tenure is ${v.toFixed(1)} years, against ${c.toFixed(1)} across the company.`;
  }
  if (row.fromExits) text += " It is also the most common reason given in this team's past exits.";
  if (row.fallback) text += " Nothing is above threshold, so this is the default focus for a healthy team.";
  return text;
}

export interface TrendPoint {
  month: string; // YYYY-MM
  team: number | null;
  company: number | null;
}

/** Monthly exits per 100 employees for the cohort and company; null when there are no dates. */
export function exitTrend(data: Dataset, cohort: string): TrendPoint[] | null {
  const f = data.frame;
  const monthIdx = (s: string | null) => {
    const m = s?.match(/^(\d{4})-(\d{2})$/);
    return m ? +m[1] * 12 + (+m[2] - 1) : NaN;
  };
  const exits = f.map((r) => monthIdx(r.exit_month));
  const asOfM = monthIdx(data.report.as_of.slice(0, 7));
  const left = f.map((r) => r.attrition_flag === 1);
  const valid = exits.filter((m, i) => left[i] && isNum(m) && m <= asOfM);
  if (!valid.length) return null;
  const first = Math.max(Math.min(...valid), asOfM - 23);
  const months = Array.from({ length: asOfM - first + 1 }, (_, k) => first + k);
  const asOfStart = Date.UTC(Math.floor(asOfM / 12), asOfM % 12, 1);
  const start = f.map((r, i) => {
    const endMs = isNum(exits[i]) ? Date.UTC(Math.floor(exits[i] / 12), exits[i] % 12, 1) : asOfStart;
    const t = isNum(r.tenure_years) ? Math.min(r.tenure_years, 100) : 100;
    const d = new Date(endMs - t * 365.25 * DAY);
    return d.getUTCFullYear() * 12 + d.getUTCMonth();
  });
  const dated = f.map((_, i) => !left[i] || isNum(exits[i]));
  const rate = (mask: boolean[]) =>
    months.map((m) => {
      let n = 0;
      let out = 0;
      for (let i = 0; i < f.length; i++) {
        if (!(mask[i] && dated[i] && start[i] <= m && (!left[i] || exits[i] >= m))) continue;
        n++;
        if (left[i] && exits[i] === m) out++;
      }
      return n >= MIN_COHORT ? (100 * out) / n : null; // months with under 5 people are masked
    });
  const team = rate(f.map((r) => r.cohort === cohort));
  const company = rate(f.map(() => true));
  return months.map((m, k) => ({
    month: `${Math.floor(m / 12)}-${String((m % 12) + 1).padStart(2, "0")}`,
    team: team[k],
    company: company[k],
  }));
}

export function simulate(data: Dataset, cohort: string, raisePct: number, promoPct: number, otPct: number): number {
  const members = data.active.filter((r) => r.cohort === cohort);
  const changed = members.map((r) => ({
    ...r,
    ctc_peer_ratio: r.ctc_peer_ratio * (1 + raisePct / 100),
    months_since_promotion_proxy: r.months_since_promotion_proxy * (1 - promoPct / 100),
    overtime_load_proxy: r.overtime_load_proxy * (1 - otPct / 100),
  }));
  const p = data.model.score(changed as unknown as ModelRow[], data.own ? members.map((r) => r.pos) : null);
  return mean(p) * 100;
}

// ================================================================ upload flow
export const SAFE_ERRORS = ["No header row", "No sheet contains", "Legacy .xls", "Column not found", "Sheet not found"];
export const GENERIC_ERROR =
  "This file could not be read with the current column mapping. Check that it has one header row and one row per employee, or adjust the mapping in the sidebar.";

/** Engine call with an error message that can never echo employee data. */
export function safeProcess(table: RawTable, info: IngestInfo, overrides: Overrides):
  { result: ProcessResult | null; error: string | null } {
  try {
    return { result: processTable(table, info, overrides), error: null };
  } catch (e) {
    const msg = e instanceof Error ? e.message : "";
    return { result: null, error: SAFE_ERRORS.some((s) => msg.startsWith(s)) ? msg : GENERIC_ERROR };
  }
}

export function safeIngest(buffer: ArrayBuffer): { table: RawTable; info: IngestInfo } | { error: string } {
  try {
    return ingestFile(buffer);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "";
    return { error: SAFE_ERRORS.some((s) => msg.startsWith(s)) ? msg : GENERIC_ERROR };
  }
}
