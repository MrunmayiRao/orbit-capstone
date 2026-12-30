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
  "team",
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
    "work site", "office", "site", "center", "centre", "region"],
  manager: ["manager id", "reporting manager id", "manager employee id", "reporting manager employee code",
    "manager", "manager name", "reporting manager", "line manager", "supervisor", "reporting to",
    "reports to", "reporting officer", "l1 manager", "team lead", "team leader"],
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
  // Tier 1 explicit unit: the smallest named group an employee belongs to
  team: ["team", "team name", "pod", "pod name", "squad", "squad name", "unit", "unit name", "store",
    "store name", "branch", "branch name", "cost center", "cost centre", "cost center name",
    "cost centre name"],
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
  team: new Set(["lead", "leader", "manager", "head", "size", "count", "member", "members"]),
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
  team: string | null; // Tier 1 explicit unit (team, pod, squad, store, cost centre)
  manager_group: string | null; // Tier 2: pseudonym such as "Manager Group 004"; never a name or ID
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
  exits: number;
  actives: number;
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
  for (const f of ["department", "location", "manager", "role", "team", "exit_reason"] as Field[]) {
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

  // Tier 2 cohorts: managers become pseudonymous groups. Names and IDs never leave this function,
  // and groups are numbered by a hash of the name, so the numbering does not follow alphabetical order.
  const managers = [...new Set(kept.map((i) => text.manager![i]).filter((v): v is string => v !== null))]
    .sort((a, b) => crc32(`mgr:${a}`) - crc32(`mgr:${b}`) || (a < b ? -1 : 1));
  const managerCode = new Map(managers.map((m, k) => [m, `Manager Group ${String(k + 1).padStart(3, "0")}`]));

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
  const modelCategorical = ["department", "location", "role"].filter((f) => !postExit(f));

  const rows: EmployeeRow[] = kept.map((i, k) => ({
    department: labels.department[i],
    location: labels.location[i],
    role: text.role![i],
    team: text.team![i],
    manager_group: text.manager![i] === null ? null : managerCode.get(text.manager![i] as string)!,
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
      exits,
      actives: kept.length - exits,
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
export function generateSyntheticBaseline(n = 1000, seed = 42, withTeam = false): ProcessResult {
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
  if (withTeam) {
    // department, hub and level make teams of about 20, so the demo shows every tier and the rollup
    columns.push("Team");
    data.push(dept.map((d, i) => `${d} - ${loc[i]} · ${role[i]}s`));
  }
  const info: IngestInfo = { sheet: null, header_row: 0, repeated_headers_removed: 0, summary_rows_removed: 0 };
  return processTable({ columns, data, nRows: n }, info);
}

// ================================================================ formatting (Rulebook Section 2.1)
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

/** Signed percentage points, e.g. "+6.4%" or "−1.2%". */
export function fmtDelta(pts: number): string {
  const r = Math.round(pts * 10) / 10;
  if (r === 0) return "±0.0%";
  return `${r > 0 ? "+" : "−"}${Math.abs(r).toFixed(1)}%`;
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

// ================================================================ transparent dual-mode scoring
// Mode A (historical exit learning): >= 20 recorded exits and at least one active employee.
//   A Random Forest learns from the file's own exits; feature weights are reported.
// Mode B (transparent HR risk scorecard): active-only snapshots or < 20 exits.
//   Every employee starts at an 8% baseline; each rulebook signal adds a fixed penalty.

export type ScoringMode = "A" | "B";

export const SCORECARD = { baseline: 0.08, floor: 0.04, cap: 0.38, minExitsForModel: 20 } as const;

interface SignalSpec {
  label: string;
  feature: FeatureKey;
  penalty: number; // Mode B penalty, as a probability
  flagged: (value: number, companyMedian: number) => boolean;
  rule: string; // Mode B rule in words
  meets: string; // "... of the team <meets>"
  metric: string; // name of the measured value in comparisons
  missingReason: string;
}

/** The five rulebook signals, in Mode B scorecard order. */
export const SIGNALS: Record<DriverKey, SignalSpec> = {
  compensation: {
    label: "Pay vs peers",
    feature: "ctc_peer_ratio",
    penalty: 0.07,
    flagged: (v) => v < 0.9,
    rule: "Pay under 90% of the role's peer median",
    meets: "are paid under 90% of their role's peer median",
    metric: "Pay vs peers",
    missingReason: "No usable pay column is mapped.",
  },
  growth: {
    label: "Time since promotion",
    feature: "months_since_promotion_proxy",
    penalty: 0.06,
    flagged: (v) => v > 24,
    rule: "More than 24 months since the last promotion",
    meets: "have gone more than 24 months without a promotion",
    metric: "Time since promotion",
    missingReason: "No last-promotion column is mapped.",
  },
  overtime: {
    label: "Overtime load",
    feature: "overtime_load_proxy",
    penalty: 0.06,
    flagged: (v, m) => v > m,
    rule: "Overtime above the company median",
    meets: "work more overtime than the company median",
    metric: "Overtime load",
    missingReason: "No overtime column is mapped.",
  },
  early_tenure: {
    label: "Early tenure",
    feature: "tenure_years",
    penalty: 0.05,
    flagged: (v) => v < 0.5,
    rule: "Tenure under 6 months",
    meets: "are in their first 6 months",
    metric: "Tenure",
    missingReason: "No tenure or joining-date column is mapped.",
  },
  manager: {
    label: "Manager attrition history",
    feature: "manager_attrition_rate",
    penalty: 0.05,
    flagged: (v, m) => v > m,
    rule: "Reporting line with above-median past attrition",
    meets: "report into a line with above-median past attrition",
    metric: "Past attrition under reporting lines",
    missingReason: "No manager column is mapped.",
  },
};
export const SIGNAL_ORDER: DriverKey[] = ["compensation", "growth", "overtime", "early_tenure", "manager"];

const FEATURE_LABELS: Record<string, string> = {
  tenure_years: "Tenure",
  ctc_peer_ratio: "Pay vs peers",
  manager_attrition_rate: "Manager attrition history",
  overtime_load_proxy: "Overtime load",
  months_since_promotion_proxy: "Time since promotion",
  department: "Department",
  location: "Location",
  role: "Role",
};

export interface FrameRow extends EmployeeRow {
  exit_tag: DriverKey | null;
}

export interface ActiveRow extends EmployeeRow {
  promotion_signal: number; // engine promotion signal (tenure-based when no promotion column)
  p: number; // risk probability: used only inside cohort means, never rendered
  contrib: Record<DriverKey, number>; // this row's risk change from each signal, as a probability
  pos: number; // position in the model's training rows (for out-of-bag scoring)
}

export interface FeatureWeight {
  feature: string;
  label: string;
  pct: number; // share of the model's learned importance, in percent (all weights sum to 100)
}

/** Worker-side scored dataset. Holds row-level data, so it never leaves the analytics worker. */
export interface ScoredData {
  id: string;
  demo: boolean;
  mode: ScoringMode;
  frame: FrameRow[];
  active: ActiveRow[];
  model: RiskModel | null;
  medians: Record<FeatureKey, number>; // company medians over active employees
  available: Record<DriverKey, boolean>; // whether the signal can move a score
  missing: Set<DriverKey>; // drivers with no source column at all
  mapping: Mapping;
  report: ProcessReport;
  warnings: string[];
  hasCtc: boolean;
  noPromotion: boolean;
  importances: FeatureWeight[] | null;
}

function scorecard(row: Pick<EmployeeRow, FeatureKey>, available: Record<DriverKey, boolean>,
  medians: Record<FeatureKey, number>): { p: number; contrib: Record<DriverKey, number> } {
  const contrib = {} as Record<DriverKey, number>;
  let total = SCORECARD.baseline;
  for (const d of SIGNAL_ORDER) {
    const s = SIGNALS[d];
    const v = row[s.feature];
    const hit = available[d] && isNum(v) && s.flagged(v, medians[s.feature]);
    contrib[d] = hit ? s.penalty : 0;
    total += contrib[d];
  }
  return { p: clip(total, SCORECARD.floor, SCORECARD.cap), contrib };
}

/** Score every active employee once. Cohort views are cheap aggregations on top of this. */
export function scoreDataset(result: ProcessResult, id: string, demo = false): ScoredData {
  const { mapping, report } = result;
  const missing = new Set<DriverKey>(DRIVER_ORDER.filter((d) => !DRIVERS[d].source.some((s) => mapping[s as Field])));
  const warnings = safeWarnings(report.warnings);
  const frame: FrameRow[] = result.rows.map((r) => ({
    ...r,
    attrition_flag: r.attrition_flag ?? 0,
    exit_tag: tagExitReason(r.exit_reason),
  }));
  const noPromotion = !mapping.promotion;
  const ctcValues = frame.map((r) => r.annual_ctc).filter(isNum);
  const hasCtc = ctcValues.length > 0;
  if (hasCtc && median(ctcValues) < 1000) {
    warnings.push("Pay values look too small to be rupees. If they are in lakhs, add 'LPA' to the column header and upload again.");
  }
  const available = {} as Record<DriverKey, boolean>;
  for (const d of SIGNAL_ORDER) available[d] = !missing.has(d);
  if (noPromotion) available.growth = false; // whole tenure is not time without a promotion
  if (!hasCtc) available.compensation = false;
  if (report.exits === 0) available.manager = false; // no exit history to learn manager attrition from

  const mode: ScoringMode = report.exits >= SCORECARD.minExitsForModel && report.actives >= 1 ? "A" : "B";

  // A signal the file does not contain must not move the score: hold it constant.
  const scoring = frame.map((r) => ({ ...r }));
  for (const d of SIGNAL_ORDER) {
    if (available[d]) continue;
    const f = SIGNALS[d].feature;
    for (const r of scoring) r[f] = 0;
  }
  const activeIdx = scoring.map((_, i) => i).filter((i) => scoring[i].attrition_flag === 0);
  const medians = {} as Record<FeatureKey, number>;
  for (const f of BASELINE_FEATURES) medians[f] = median(activeIdx.map((i) => scoring[i][f]));

  let model: RiskModel | null = null;
  let importances: FeatureWeight[] | null = null;
  let active: ActiveRow[];
  if (mode === "A") {
    model = new RiskModel(scoring as unknown as ModelRow[], result.modelNumeric, result.modelCategorical);
    const base = activeIdx.map((i) => scoring[i]);
    const p = model.score(base as unknown as ModelRow[], activeIdx);
    const contrib: Record<DriverKey, number[]> = {} as Record<DriverKey, number[]>;
    for (const d of SIGNAL_ORDER) {
      if (!available[d]) {
        contrib[d] = p.map(() => 0);
        continue;
      }
      // Counterfactual: the same people with this one signal at the company median
      const f = SIGNALS[d].feature;
      const typical = base.map((r) => ({ ...r, [f]: medians[f] }));
      const q = model.score(typical as unknown as ModelRow[], activeIdx);
      contrib[d] = p.map((v, k) => v - q[k]);
    }
    active = activeIdx.map((i, k) => ({
      ...scoring[i],
      promotion_signal: frame[i].months_since_promotion_proxy,
      p: p[k],
      contrib: Object.fromEntries(SIGNAL_ORDER.map((d) => [d, contrib[d][k]])) as Record<DriverKey, number>,
      pos: i,
    }));
    importances = Object.entries(model.importance)
      .map(([feature, w]) => ({ feature, label: FEATURE_LABELS[feature] ?? feature, pct: w * 100 }))
      .filter((w) => w.pct > 0)
      .sort((a, b) => b.pct - a.pct);
    const off = SIGNAL_ORDER.filter((d) => !available[d]).map((d) => SIGNALS[d].label.toLowerCase());
    if (off.length) warnings.push(`The model could not use ${off.join(", ")}: the file has no such data.`);
  } else {
    active = activeIdx.map((i) => ({
      ...scoring[i],
      promotion_signal: frame[i].months_since_promotion_proxy,
      ...scorecard(scoring[i], available, medians),
      pos: i,
    }));
    warnings.push(
      report.exits
        ? `Only ${report.exits} recorded exits (20 are needed to learn from), so risk uses the transparent HR scorecard.`
        : "No exit history in this file, so risk uses the transparent HR scorecard.",
    );
  }
  return { id, demo, mode, frame, active, model, medians, available, missing, mapping, report, warnings, hasCtc,
    noPromotion, importances };
}

// ================================================================ 4-tier cohort discovery
export type DimensionId = "team" | "department" | "manager" | "location_role" | "organization";

export interface DimensionSpec {
  id: DimensionId;
  tier: 1 | 2 | 3 | 4;
  label: string;
  description: string;
  labelOf: (r: EmployeeRow) => string;
}

/** Grouping dimensions the file supports, in tier order. A field must be filled for half the rows. */
export function detectDimensions(sd: ScoredData): DimensionSpec[] {
  const rows = sd.frame;
  const share = (get: (r: EmployeeRow) => string | null) =>
    rows.length ? rows.filter((r) => { const v = get(r); return v !== null && v !== "Unknown"; }).length / rows.length : 0;
  const m = sd.mapping;
  const out: DimensionSpec[] = [];
  if (m.team && share((r) => r.team) >= 0.5) {
    out.push({ id: "team", tier: 1, label: "Team / Unit", description: `Explicit unit from “${m.team}”.`,
      labelOf: (r) => r.team ?? "Unassigned" });
  }
  if (m.department && share((r) => r.department) >= 0.5) {
    out.push({ id: "department", tier: 1, label: "Department", description: `Explicit unit from “${m.department}”.`,
      labelOf: (r) => r.department });
  }
  if (m.manager && share((r) => r.manager_group) >= 0.5) {
    out.push({ id: "manager", tier: 2, label: "Manager Groups",
      description: "Reporting lines, shown as numbered groups. Manager names and IDs are never displayed.",
      labelOf: (r) => r.manager_group ?? "Unassigned" });
  }
  const loc = Boolean(m.location) && share((r) => r.location) >= 0.5;
  const role = Boolean(m.role) && share((r) => r.role) >= 0.5;
  if (loc && role) {
    out.push({ id: "location_role", tier: 3, label: "Location × Role", description: "Synthetic proxy: location combined with role.",
      labelOf: (r) => `${r.location} — ${r.role ?? "Unassigned"}` });
  } else if (loc || role) {
    out.push({ id: "location_role", tier: 3, label: loc ? "Location" : "Role",
      description: `Synthetic proxy from ${loc ? "location" : "role"} alone.`,
      labelOf: loc ? (r) => r.location : (r) => r.role ?? "Unassigned" });
  }
  out.push({ id: "organization", tier: 4, label: "Organization", description: "Everyone in one cohort.",
    labelOf: () => ORG_COHORT });
  return out;
}

export const ORG_COHORT = "Organization Cohort";

// ================================================================ cohort views (serializable)
export interface SignalContribution {
  signal: DriverKey;
  signalLabel: string;
  teamMetricSummary: string;
  peerComparisonText: string;
  riskDeltaPct: number; // percentage points added to (or removed from) the cohort's risk
  text: string; // e.g. "Overtime load is 32% above the company median (+6.4% risk)"
}

/** The cohort "math receipt": how the risk number is built, in plain English. */
export interface ScoreBreakdown {
  mode: ScoringMode;
  method: string;
  baselineRate: number; // percent
  baselineLabel: string;
  signalContributions: SignalContribution[];
  otherFactorsPct: number | null; // Mode A only: interactions and the categorical fields
  excludedSignals: { signalLabel: string; reason: string }[];
  riskScore: number; // percent
  headcount: number;
  expectedExits90d: number;
}

export interface DriverView {
  driver: DriverKey;
  name: string;
  breached: boolean;
  fromExits: boolean;
  fallback: boolean;
  z: number;
  text: string;
}

export interface TrendPoint {
  month: string; // YYYY-MM
  team: number | null;
  company: number | null;
}

export interface TeamView {
  team: string;
  headcount: number;
  risk: number; // percent
  rag: Rag;
  driver: string; // primary driver name
  avg_ctc: number; // NaN when fewer than 5 pay values
  drivers: DriverView[];
  trend: TrendPoint[] | null;
  scoreBreakdown: ScoreBreakdown;
}

export interface DimensionView {
  id: DimensionId;
  tier: number;
  label: string;
  description: string;
  suppressed: boolean;
  headcount: number;
  companyRisk: number; // percent, weighted by headcount over shown cohorts
  teams: TeamView[];
}

export interface DatasetView {
  id: string;
  demo: boolean;
  mode: ScoringMode;
  importances: FeatureWeight[] | null;
  scorecardRules: { signalLabel: string; rule: string; penaltyPct: number; available: boolean; reason: string | null }[];
  report: { rows: number; duplicates_removed: number; as_of: string; exits: number };
  warnings: string[];
  hasCtc: boolean;
  noPromotion: boolean;
  sliders: { pay: boolean; promotion: boolean; overtime: boolean };
  mapping: Mapping;
  dimensions: DimensionView[];
  defaultDimension: DimensionId;
}

interface ViewContext {
  sd: ScoredData;
  cohortOfFrame: string[]; // after the small-team rollup
  active: ActiveRow[]; // active rows shown in this view (a suppressed rollup is removed)
  activeCohort: string[];
}

/** Section 1.2: teams under 5 roll up; a rollup still under 5 is suppressed everywhere. */
function viewContext(sd: ScoredData, spec: DimensionSpec): ViewContext & { suppressed: boolean } {
  const labels = sd.frame.map(spec.labelOf);
  const sizes = new Map<string, number>();
  for (const r of sd.active) sizes.set(labels[r.pos], (sizes.get(labels[r.pos]) ?? 0) + 1);
  const small = new Set([...sizes].filter(([, s]) => s < MIN_COHORT).map(([t]) => t));
  const cohortOfFrame = labels.map((l) => (small.has(l) ? OTHER : l));
  let active = sd.active;
  let activeCohort = active.map((r) => cohortOfFrame[r.pos]);
  const suppressed = small.size > 0 && activeCohort.filter((c) => c === OTHER).length < MIN_COHORT;
  if (suppressed) {
    const keep = activeCohort.map((c) => c !== OTHER);
    active = active.filter((_, k) => keep[k]);
    activeCohort = activeCohort.filter((_, k) => keep[k]);
  }
  return { sd, cohortOfFrame, active, activeCohort, suppressed };
}

function driverValue(r: ActiveRow, d: DriverKey): number {
  const spec = DRIVERS[d];
  return spec.driverColumn ? r.promotion_signal : r[spec.feature];
}

interface CompanyStats {
  median: Record<DriverKey, number>;
  sd: Record<DriverKey, number>;
  count: Record<DriverKey, number>;
  yesNoOvertime: boolean;
}

function companyStats(ctx: ViewContext): CompanyStats {
  const out: CompanyStats = { median: {} as Record<DriverKey, number>, sd: {} as Record<DriverKey, number>,
    count: {} as Record<DriverKey, number>, yesNoOvertime: false };
  for (const d of DRIVER_ORDER) {
    const v = ctx.active.map((r) => driverValue(r, d));
    out.median[d] = median(v);
    out.sd[d] = stdPop(v);
    out.count[d] = v.filter(isNum).length;
  }
  out.yesNoOvertime = ctx.active.every((r) => r.overtime_load_proxy === 0 || r.overtime_load_proxy === 20);
  return out;
}

interface DriverRow {
  driver: DriverKey;
  value: number;
  company: number;
  z: number;
  breached: boolean;
  fromExits: boolean;
  fallback?: boolean;
}

/** Tagged exit-reason counts for a cohort or department; empty when under 5 exits. */
function exitTags(ctx: ViewContext, by: "cohort" | "department", value: string): Map<DriverKey, number> {
  const counts = new Map<DriverKey, number>();
  let n = 0;
  ctx.sd.frame.forEach((r, i) => {
    if (r.attrition_flag !== 1 || r.exit_tag === null) return;
    if ((by === "cohort" ? ctx.cohortOfFrame[i] : r.department) !== value) return;
    counts.set(r.exit_tag, (counts.get(r.exit_tag) ?? 0) + 1);
    n++;
  });
  if (n < MIN_COHORT) return new Map();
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
function rankDrivers(ctx: ViewContext, stats: CompanyStats, cohort: string, members: ActiveRow[], rag: Rag): DriverRow[] {
  const ownTags = exitTags(ctx, "cohort", cohort);
  let tieTags = ownTags;
  const departments = [...new Set(members.map((r) => r.department))];
  if (departments.length === 1 && departments[0] !== "Unknown") tieTags = exitTags(ctx, "department", departments[0]);
  const topTag = ownTags.size ? [...ownTags.keys()][0] : null;

  let rows: DriverRow[] = [];
  for (const d of DRIVER_ORDER) {
    if (ctx.sd.missing.has(d)) continue;
    const team = members.map((r) => driverValue(r, d));
    if (stats.count[d] < MIN_COHORT || team.filter(isNum).length < MIN_COHORT) continue;
    const value = median(team);
    const med = stats.median[d];
    const z = stats.sd[d] > 1e-9 ? (DRIVERS[d].sign * (value - med)) / stats.sd[d] : 0;
    const v = { value, company: med, z: Math.round(z * 1e6) / 1e6 };
    rows.push({ driver: d, ...v, breached: RULES[d](v), fromExits: d === topTag });
  }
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

const pct0 = (v: number) => `${Math.round(v * 100)}%`;

/** Plain-English reason, built only from cohort medians. */
function explain(row: DriverRow, sd: ScoredData, stats: CompanyStats): string {
  const { value: v, company: c } = row;
  if (!isNum(v)) return "No adverse signal found. Growth conversations are the default for proactive retention.";
  let text: string;
  switch (row.driver) {
    case "compensation":
      text = `Typical pay is ${pct0(v)} of the peer median for the same role, against ${pct0(c)} across the company.`;
      break;
    case "growth":
      text = `Typical time since last promotion is ${v.toFixed(0)} months, against ${c.toFixed(0)} across the company.${
        sd.noPromotion ? " This is estimated from tenure, as the file has no promotion data." : ""}`;
      break;
    case "overtime":
      text = stats.yesNoOvertime
        ? `${v >= 10 ? "Most" : "Fewer than half"} of this team work overtime.` // Yes/No column
        : `Typical overtime load is ${v.toFixed(0)} hours, against ${c.toFixed(0)} across the company.`;
      break;
    case "manager":
      text = `Past attrition under this team's reporting line is ${(v * 100).toFixed(1)}%, against ${(c * 100).toFixed(1)}% across the company.`;
      break;
    default:
      text = `Typical tenure is ${v.toFixed(1)} years, against ${c.toFixed(1)} across the company.`;
  }
  if (row.fromExits) text += " It is also the most common reason given in this team's past exits.";
  if (row.fallback) text += " Nothing is above threshold, so this is the default focus for a healthy team.";
  const gap = Math.abs(row.z) >= 0.05
    ? ` ${Math.abs(row.z).toFixed(1)} standard deviations ${row.z > 0 ? "worse" : "better"} than the company median.`
    : " In line with the company median.";
  return text + gap;
}

function fmtMetric(d: DriverKey, v: number, yesNo: boolean): string {
  if (!isNum(v)) return "n/a";
  switch (d) {
    case "compensation":
      return `${Math.round(v * 100)}% of peer pay`;
    case "growth":
      return `${v.toFixed(0)} months`;
    case "overtime":
      return yesNo ? (v >= 10 ? "works overtime" : "no overtime") : `${v.toFixed(1)} h`;
    case "early_tenure":
      return `${v.toFixed(1)} years`;
    default:
      return `${(v * 100).toFixed(1)}%`;
  }
}

function relText(label: string, team: number, company: number): string {
  if (!isNum(team) || !isNum(company)) return `${label} could not be compared`;
  if (Math.abs(company) < 1e-9) {
    return Math.abs(team) < 1e-9 ? `${label} matches the company median` : `${label} is above a company median of zero`;
  }
  const rel = ((team - company) / Math.abs(company)) * 100;
  if (Math.abs(rel) < 0.5) return `${label} is in line with the company median`;
  return `${label} is ${Math.round(Math.abs(rel))}% ${rel > 0 ? "above" : "below"} the company median`;
}

function breakdown(ctx: ViewContext, members: ActiveRow[], risk: number, baselinePct: number): ScoreBreakdown {
  const sd = ctx.sd;
  const yesNo = ctx.active.every((r) => r.overtime_load_proxy === 0 || r.overtime_load_proxy === 20);
  const contributions: SignalContribution[] = [];
  const excluded: { signalLabel: string; reason: string }[] = [];
  for (const d of SIGNAL_ORDER) {
    const s = SIGNALS[d];
    if (!sd.available[d]) {
      const reason = d === "manager" && !sd.missing.has("manager")
        ? "No exit history to learn manager attrition from."
        : s.missingReason;
      excluded.push({ signalLabel: s.label, reason });
      continue;
    }
    const f = s.feature;
    const teamMed = median(members.map((r) => r[f]));
    const compMed = sd.medians[f];
    const delta = mean(members.map((r) => r.contrib[d])) * 100;
    const flaggedShare = members.filter((r) => isNum(r[f]) && s.flagged(r[f], compMed)).length / members.length;
    const medians = `Team median ${fmtMetric(d, teamMed, yesNo)} vs company ${fmtMetric(d, compMed, yesNo)}.`;
    // Mode B points come from who meets the rule; Mode A points from moving the signal to the median
    const peerComparisonText = sd.mode === "B"
      ? `${Math.round(flaggedShare * 100)}% of the team ${s.meets}`
      : relText(s.metric, teamMed, compMed);
    const teamMetricSummary = sd.mode === "B"
      ? `${medians} Each person who meets the rule adds +${(s.penalty * 100).toFixed(0)}% to their score.`
      : `${medians} Risk change if each person's value were moved to the company median.`;
    contributions.push({
      signal: d,
      signalLabel: s.label,
      teamMetricSummary,
      peerComparisonText,
      riskDeltaPct: Math.round(delta * 10) / 10,
      text: `${peerComparisonText} (${fmtDelta(delta)} risk)`,
    });
  }
  contributions.sort((a, b) => Math.abs(b.riskDeltaPct) - Math.abs(a.riskDeltaPct));
  const explained = contributions.reduce((a, c) => a + c.riskDeltaPct, 0);
  return {
    mode: sd.mode,
    method: sd.mode === "A"
      ? "Learned from this file's own exits (Random Forest, scored out-of-bag)."
      : "Transparent HR risk scorecard: an 8% baseline plus a fixed penalty for each signal a person meets, capped at 4–38%.",
    baselineRate: Math.round(baselinePct * 10) / 10,
    baselineLabel: sd.mode === "A" ? "Company average risk" : "Scorecard baseline",
    signalContributions: contributions,
    otherFactorsPct: sd.mode === "A" ? Math.round((risk - baselinePct - explained) * 10) / 10 : null,
    excludedSignals: excluded,
    riskScore: risk,
    headcount: members.length,
    expectedExits90d: Math.round(members.length * (risk / 100)),
  };
}

// --- exit trendline (monthly exits per 100 employees) ---
interface TrendBase {
  months: number[];
  exits: number[];
  start: number[];
  left: boolean[];
  dated: boolean[];
}

function trendBase(sd: ScoredData): TrendBase | null {
  const f = sd.frame;
  const monthIdx = (s: string | null) => {
    const m = s?.match(/^(\d{4})-(\d{2})$/);
    return m ? +m[1] * 12 + (+m[2] - 1) : NaN;
  };
  const exits = f.map((r) => monthIdx(r.exit_month));
  const asOfM = monthIdx(sd.report.as_of.slice(0, 7));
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
  return { months, exits, start, left, dated };
}

function trendRates(tb: TrendBase, members: number[]): (number | null)[] {
  return tb.months.map((m) => {
    let n = 0;
    let out = 0;
    for (const i of members) {
      if (!(tb.dated[i] && tb.start[i] <= m && (!tb.left[i] || tb.exits[i] >= m))) continue;
      n++;
      if (tb.left[i] && tb.exits[i] === m) out++;
    }
    return n >= MIN_COHORT ? (100 * out) / n : null; // months with under 5 people are masked
  });
}

const ymLabel = (m: number) => `${Math.floor(m / 12)}-${String((m % 12) + 1).padStart(2, "0")}`;

/** All cohorts of one grouping dimension, with drivers, trendline and math receipt. */
export function buildDimensionView(sd: ScoredData, spec: DimensionSpec, tb: TrendBase | null,
  companyTrend: (number | null)[] | null): DimensionView {
  const ctx = viewContext(sd, spec);
  const stats = companyStats(ctx);
  const groups = new Map<string, ActiveRow[]>();
  ctx.active.forEach((r, k) => {
    const c = ctx.activeCohort[k];
    const arr = groups.get(c);
    if (arr) arr.push(r);
    else groups.set(c, [r]);
  });
  const frameMembers = new Map<string, number[]>();
  ctx.cohortOfFrame.forEach((c, i) => {
    const arr = frameMembers.get(c);
    if (arr) arr.push(i);
    else frameMembers.set(c, [i]);
  });
  const baselinePct = sd.mode === "A" ? mean(ctx.active.map((r) => r.p)) * 100 : SCORECARD.baseline * 100;

  const teams: TeamView[] = [];
  for (const [cohort, g] of [...groups].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (g.length < MIN_COHORT) continue;
    const risk = mean(g.map((r) => r.p)) * 100;
    const rag = ragOf(risk);
    const ranked = rankDrivers(ctx, stats, cohort, g, rag);
    const pay = g.map((r) => r.annual_ctc).filter(isNum);
    teams.push({
      team: cohort,
      headcount: g.length,
      risk,
      rag,
      driver: DRIVERS[ranked[0].driver].name,
      avg_ctc: pay.length >= MIN_COHORT ? mean(pay) : NaN,
      drivers: ranked.map((r) => ({
        driver: r.driver,
        name: DRIVERS[r.driver].name,
        breached: r.breached,
        fromExits: r.fromExits,
        fallback: Boolean(r.fallback),
        z: r.z,
        text: explain(r, sd, stats),
      })),
      trend: tb && companyTrend
        ? trendRates(tb, frameMembers.get(cohort) ?? []).map((v, k) => ({
          month: ymLabel(tb.months[k]), team: v, company: companyTrend[k],
        }))
        : null,
      scoreBreakdown: breakdown(ctx, g, risk, baselinePct),
    });
  }
  teams.sort((a, b) => b.risk - a.risk);
  const headcount = teams.reduce((s, t) => s + t.headcount, 0);
  return {
    id: spec.id,
    tier: spec.tier,
    label: spec.label,
    description: spec.description,
    suppressed: ctx.suppressed,
    headcount,
    companyRisk: headcount ? teams.reduce((s, t) => s + t.risk * t.headcount, 0) / headcount : 0,
    teams,
  };
}

/** Everything the UI needs, at cohort level only. Safe to send out of the worker. */
export function buildDatasetView(sd: ScoredData): DatasetView {
  const tb = trendBase(sd);
  const companyTrend = tb ? trendRates(tb, sd.frame.map((_, i) => i)) : null;
  const dimensions = detectDimensions(sd)
    .map((spec) => buildDimensionView(sd, spec, tb, companyTrend))
    // valid: at least one named cohort with n >= 5 (the organization cohort counts as named)
    .filter((d) => d.teams.some((t) => t.team !== OTHER));
  return {
    id: sd.id,
    demo: sd.demo,
    mode: sd.mode,
    importances: sd.importances,
    scorecardRules: SIGNAL_ORDER.map((d) => ({
      signalLabel: SIGNALS[d].label,
      rule: SIGNALS[d].rule,
      penaltyPct: SIGNALS[d].penalty * 100,
      available: sd.available[d],
      reason: sd.available[d] ? null : d === "manager" && !sd.missing.has("manager")
        ? "No exit history to learn manager attrition from."
        : SIGNALS[d].missingReason,
    })),
    report: { rows: sd.report.rows, duplicates_removed: sd.report.duplicates_removed, as_of: sd.report.as_of,
      exits: sd.report.exits },
    warnings: sd.warnings,
    hasCtc: sd.hasCtc,
    noPromotion: sd.noPromotion,
    // A slider does nothing when its signal cannot move the score, so say so
    sliders: { pay: sd.available.compensation, promotion: sd.available.growth, overtime: sd.available.overtime },
    mapping: sd.mapping,
    dimensions,
    defaultDimension: dimensions[0]?.id ?? "organization",
  };
}

/** What-if run for one cohort. Returns the new cohort risk in percent. */
export function simulate(sd: ScoredData, dimension: DimensionId, cohort: string, raisePct: number,
  promoPct: number, otPct: number): number | null {
  const spec = detectDimensions(sd).find((d) => d.id === dimension);
  if (!spec) return null;
  const ctx = viewContext(sd, spec);
  const members = ctx.active.filter((_, k) => ctx.activeCohort[k] === cohort);
  if (members.length < MIN_COHORT) return null; // Section 1.2: simulator disabled under 5
  const changed = members.map((r) => ({
    ...r,
    ctc_peer_ratio: r.ctc_peer_ratio * (1 + raisePct / 100),
    months_since_promotion_proxy: r.months_since_promotion_proxy * (1 - promoPct / 100),
    overtime_load_proxy: r.overtime_load_proxy * (1 - otPct / 100),
  }));
  if (sd.mode === "A" && sd.model) {
    return mean(sd.model.score(changed as unknown as ModelRow[], members.map((r) => r.pos))) * 100;
  }
  return mean(changed.map((r) => scorecard(r, sd.available, sd.medians).p)) * 100;
}

/** 1,000 synthetic employees with a Team column, so the sandbox shows every tier. */
export function demoPopulation(): ProcessResult {
  return generateSyntheticBaseline(1000, DEMO_SEED, true);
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
