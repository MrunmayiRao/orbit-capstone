// Orbit analytics worker: file parsing, feature engineering and model training run here,
// off the main UI thread. The employee rows and the trained model stay inside this worker;
// the page only ever receives cohort-level results (n >= 5) and the file's column names.

import {
  buildDatasetView,
  demoPopulation,
  isPiiColumn,
  safeIngest,
  safeProcess,
  scoreDataset,
  simulate,
  type DatasetView,
  type DimensionId,
  type Field,
  type IngestInfo,
  type Overrides,
  type RawTable,
  type ScoredData,
} from "../lib/retentionEngine";
import { LABEL_FIELDS, MAPPING_FIELDS } from "../lib/rulebook";

export interface SourceMeta {
  fileName: string;
  columns: string[];
  pii: string[]; // columns that may never label a team
  auto: Partial<Record<Field, string | null>>;
  forced: Overrides;
}

export type WorkerRequest =
  | { type: "demo"; ticket: number }
  | { type: "file"; ticket: number; buffer: ArrayBuffer; fileName: string }
  | { type: "remap"; ticket: number; overrides: Overrides }
  | { type: "clear"; ticket: number }
  | { type: "simulate"; ticket: number; reqId: number; dataId: string; dimension: DimensionId; cohort: string;
      raisePct: number; promoPct: number; otPct: number };

export type WorkerResponse =
  | { type: "progress"; ticket: number; message: string }
  | { type: "source"; ticket: number; source: SourceMeta }
  | { type: "ready"; ticket: number; view: DatasetView }
  | { type: "error"; ticket: number; message: string }
  | { type: "simulated"; ticket: number; reqId: number; risk: number | null };

const SCORE_ERROR = "This mapping could not be scored. Change it in the sidebar and try again.";

const ctx = self as unknown as {
  postMessage: (message: WorkerResponse) => void;
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
};

let raw: { table: RawTable; info: IngestInfo; fileName: string } | null = null;
let demo: ScoredData | null = null;
let current: ScoredData | null = null;
let counter = 0;

const send = (m: WorkerResponse) => ctx.postMessage(m);

function score(table: RawTable, info: IngestInfo, overrides: Overrides, id: string, ticket: number): void {
  send({ type: "progress", ticket, message: "Detecting team cohorts..." });
  const { result, error } = safeProcess(table, info, overrides);
  if (!result) {
    send({ type: "error", ticket, message: error ?? SCORE_ERROR });
    return;
  }
  send({ type: "progress", ticket, message: "Calculating transparent risk drivers..." });
  try {
    current = scoreDataset(result, id);
    send({ type: "ready", ticket, view: buildDatasetView(current) });
  } catch {
    current = null;
    send({ type: "error", ticket, message: SCORE_ERROR });
  }
}

ctx.onmessage = (event) => {
  const req = event.data;
  const { ticket } = req;
  switch (req.type) {
    case "demo": {
      send({ type: "progress", ticket, message: "Preparing the demo…" });
      demo ??= scoreDataset(demoPopulation(), "demo", true);
      current = demo;
      send({ type: "ready", ticket, view: buildDatasetView(demo) });
      return;
    }
    case "clear": {
      raw = null; // forget the file as soon as it is removed
      current = demo;
      return;
    }
    case "file": {
      send({ type: "progress", ticket, message: "Parsing file..." });
      const ingested = safeIngest(req.buffer);
      if ("error" in ingested) {
        raw = null;
        send({ type: "error", ticket, message: ingested.error });
        return;
      }
      const first = safeProcess(ingested.table, ingested.info, {});
      if (!first.result) {
        raw = null;
        send({ type: "error", ticket, message: first.error ?? SCORE_ERROR });
        return;
      }
      const columns = ingested.table.columns;
      const pii = columns.filter((c) => isPiiColumn(ingested.table, c));
      // An identifier column must not become a team label, even when auto-matched
      const forced: Overrides = {};
      for (const f of LABEL_FIELDS) {
        const m = first.result.mapping[f as Field];
        if (m && pii.includes(m)) forced[f as Field] = null;
      }
      const auto: SourceMeta["auto"] = {};
      for (const f of Object.keys(MAPPING_FIELDS) as Field[]) auto[f] = f in forced ? null : first.result.mapping[f];
      raw = { ...ingested, fileName: req.fileName };
      send({ type: "source", ticket, source: { fileName: req.fileName, columns, pii, auto, forced } });
      score(ingested.table, ingested.info, forced, `${req.fileName}:${++counter}`, ticket);
      return;
    }
    case "remap": {
      if (!raw) return;
      score(raw.table, raw.info, req.overrides, `${raw.fileName}:${++counter}`, ticket);
      return;
    }
    case "simulate": {
      const sd = current && current.id === req.dataId ? current : null;
      const risk = sd ? simulate(sd, req.dimension, req.cohort, req.raisePct, req.promoPct, req.otPct) : null;
      send({ type: "simulated", ticket, reqId: req.reqId, risk });
      return;
    }
  }
};
