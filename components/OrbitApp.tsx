"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import {
  buildDataset,
  demoPopulation,
  isPiiColumn,
  safeIngest,
  safeProcess,
  type Dataset,
  type Field,
  type IngestInfo,
  type Overrides,
  type RawTable,
} from "@/lib/retentionEngine";
import { LABEL_FIELDS, MAPPING_FIELDS } from "@/lib/rulebook";
import Header from "./Header";
import HrbpView from "./HrbpView";
import ManagerView from "./ManagerView";
import Sidebar, { type UploadSource, type View } from "./Sidebar";
import { PrivacyMask } from "./ui";

const SCORE_ERROR = "This mapping could not be scored. Change it in the sidebar and try again.";

/** Lets the browser paint the loading state before heavy work starts. */
const nextFrame = () => new Promise((r) => setTimeout(r, 30));

function score(table: RawTable, info: IngestInfo, overrides: Overrides, id: string): { data?: Dataset; error?: string } {
  const { result, error } = safeProcess(table, info, overrides);
  if (!result) return { error: error ?? SCORE_ERROR };
  try {
    return { data: buildDataset(result, id) };
  } catch {
    return { error: SCORE_ERROR };
  }
}

export default function OrbitApp() {
  const [view, setView] = useState<View>("hrbp");
  const [demo, setDemo] = useState<Dataset | null>(null);
  const [upload, setUpload] = useState<Dataset | null>(null);
  const [source, setSource] = useState<UploadSource | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>("Preparing the demo…");
  // The parsed file lives only in this tab's memory and is dropped when the file is removed.
  const raw = useRef<{ table: RawTable; info: IngestInfo } | null>(null);
  const run = useRef(0);

  useEffect(() => {
    let live = true;
    (async () => {
      await nextFrame();
      const d = buildDataset(demoPopulation(), "demo");
      if (live) {
        setDemo(d);
        setBusy(null);
      }
    })();
    return () => {
      live = false;
    };
  }, []);

  const onFile = useCallback(async (file: File) => {
    const ticket = ++run.current;
    setBusy("Reading your file…");
    setError(null);
    const buffer = await file.arrayBuffer();
    await nextFrame();
    const ingested = safeIngest(buffer);
    if (ticket !== run.current) return;
    if ("error" in ingested) {
      raw.current = null;
      setSource(null);
      setUpload(null);
      setError(ingested.error);
      setBusy(null);
      return;
    }
    const first = safeProcess(ingested.table, ingested.info, {});
    if (!first.result) {
      raw.current = null;
      setSource(null);
      setUpload(null);
      setError(first.error);
      setBusy(null);
      return;
    }
    const columns = ingested.table.columns;
    const pii = new Set(columns.filter((c) => isPiiColumn(ingested.table, c)));
    // An identifier column must not become a team label, even when auto-matched
    const forced: Overrides = {};
    for (const f of LABEL_FIELDS) {
      const m = first.result.mapping[f];
      if (m && pii.has(m)) forced[f] = null;
    }
    const auto: UploadSource["auto"] = {};
    for (const f of Object.keys(MAPPING_FIELDS) as Field[]) auto[f] = f in forced ? null : first.result.mapping[f];
    const id = `${file.name}:${file.size}:${file.lastModified}:${ticket}`;
    const next: UploadSource = { id, fileName: file.name, columns, pii, auto, forced, chosen: {} };

    setBusy("Scoring teams…");
    await nextFrame();
    const { data, error: err } = score(ingested.table, ingested.info, forced, id);
    if (ticket !== run.current) return;
    raw.current = ingested;
    setSource(next);
    setUpload(data ?? null);
    setError(err ?? null);
    setBusy(null);
  }, []);

  const onMap = useCallback(
    async (field: Field, column: string | null) => {
      if (!source || !raw.current) return;
      const chosen = { ...source.chosen };
      if (column === (source.auto[field] ?? null)) delete chosen[field];
      else chosen[field] = column;
      const next = { ...source, chosen };
      setSource(next);
      const ticket = ++run.current;
      setBusy("Scoring teams…");
      await nextFrame();
      const { data, error: err } = score(raw.current.table, raw.current.info, { ...next.forced, ...chosen }, `${next.id}:${ticket}`);
      if (ticket !== run.current) return;
      setUpload(data ?? null);
      setError(err ?? null);
      setBusy(null);
    },
    [source],
  );

  const onClear = useCallback(() => {
    run.current++;
    raw.current = null; // forget the file as soon as it is removed
    setSource(null);
    setUpload(null);
    setError(null);
    setBusy(null);
  }, []);

  const data = source ? upload : demo;

  return (
    <div className="flex min-h-screen flex-col bg-slate-50 lg:flex-row">
      <Sidebar view={view} onView={setView} source={source} data={data} busy={Boolean(busy)} onFile={onFile} onClear={onClear} onMap={onMap} />
      <main className="min-w-0 flex-1 px-4 py-5 sm:px-6 lg:px-8 lg:py-7">
        <div className="mx-auto max-w-[1320px] space-y-5">
          <Header />
          {busy ? (
            <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-3 text-sm text-slate-700" role="status">
              <Loader2 className="h-4 w-4 animate-spin text-blue-600" aria-hidden />
              {busy}
            </div>
          ) : null}
          {error ? (
            <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800" role="alert">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              <span>{error}</span>
            </div>
          ) : null}
          {!error && data ? (
            data.teams.length === 0 ? (
              <PrivacyMask />
            ) : view === "hrbp" ? (
              <HrbpView key={data.id} data={data} />
            ) : (
              <ManagerView key={data.id} data={data} />
            )
          ) : null}
        </div>
      </main>
    </div>
  );
}
