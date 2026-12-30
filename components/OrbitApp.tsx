"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import type { DatasetView, DimensionId, Field } from "@/lib/retentionEngine";
import type { WorkerRequest, WorkerResponse } from "@/workers/analytics.worker";
import Header from "./Header";
import HrbpView, { type Simulate } from "./HrbpView";
import ManagerView from "./ManagerView";
import Sidebar, { type UploadSource, type View } from "./Sidebar";
import { PrivacyMask } from "./ui";

// Distributes WorkerRequest over the union so each request keeps its own fields.
type Request = WorkerRequest extends infer R ? (R extends { ticket: number } ? Omit<R, "ticket"> : never) : never;

export default function OrbitApp() {
  const [view, setView] = useState<View>("hrbp");
  const [demo, setDemo] = useState<DatasetView | null>(null);
  const [upload, setUpload] = useState<DatasetView | null>(null);
  const [source, setSource] = useState<UploadSource | null>(null);
  const [dimension, setDimension] = useState<DimensionId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>("Preparing the demo…");

  // All parsing, feature engineering and model training happen in this worker.
  // The page receives cohort-level results only; employee rows never reach the UI thread.
  const worker = useRef<Worker | null>(null);
  const ticket = useRef(0);
  const reqId = useRef(0);
  const pending = useRef(new Map<number, (risk: number | null) => void>());

  const post = useCallback((req: Request) => {
    const t = ++ticket.current;
    worker.current?.postMessage({ ...req, ticket: t } as WorkerRequest);
    return t;
  }, []);

  useEffect(() => {
    const w = new Worker(new URL("../workers/analytics.worker.ts", import.meta.url), { type: "module" });
    worker.current = w;
    const waiting = pending.current;
    w.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;
      if (msg.type === "simulated") {
        waiting.get(msg.reqId)?.(msg.risk);
        waiting.delete(msg.reqId);
        return;
      }
      if (msg.ticket !== ticket.current) return; // a newer request has replaced this one
      if (msg.type === "progress") setBusy(msg.message);
      else if (msg.type === "source") setSource({ ...msg.source, chosen: {} });
      else if (msg.type === "error") {
        setError(msg.message);
        setBusy(null);
      } else if (msg.type === "ready") {
        if (msg.view.demo) setDemo(msg.view);
        else setUpload(msg.view);
        setDimension(msg.view.defaultDimension);
        setError(null);
        setBusy(null);
      }
    };
    w.onerror = () => {
      setError("The analytics engine stopped unexpectedly. Reload the page to try again.");
      setBusy(null);
    };
    ticket.current++;
    w.postMessage({ type: "demo", ticket: ticket.current } satisfies WorkerRequest);
    return () => {
      w.terminate();
      worker.current = null;
      waiting.clear();
    };
  }, []);

  const onFile = useCallback(
    async (file: File) => {
      setBusy("Reading your file…");
      setError(null);
      setSource(null);
      setUpload(null);
      const buffer = await file.arrayBuffer();
      const t = ++ticket.current;
      // The buffer is transferred, not copied: this tab keeps no second copy of the file
      worker.current?.postMessage({ type: "file", ticket: t, buffer, fileName: file.name } satisfies WorkerRequest, [buffer]);
    },
    [],
  );

  const onMap = useCallback(
    (field: Field, column: string | null) => {
      if (!source) return;
      const chosen = { ...source.chosen };
      if (column === (source.auto[field] ?? null)) delete chosen[field];
      else chosen[field] = column;
      setSource({ ...source, chosen });
      setBusy("Scoring teams…");
      post({ type: "remap", overrides: { ...source.forced, ...chosen } });
    },
    [source, post],
  );

  const onClear = useCallback(() => {
    post({ type: "clear" });
    setSource(null);
    setUpload(null);
    setError(null);
    setBusy(null);
    setDimension(demo?.defaultDimension ?? null);
  }, [post, demo]);

  const data = source ? upload : demo;

  const simulate: Simulate = useCallback(
    (dim, cohort, raisePct, promoPct, otPct) =>
      new Promise((resolve) => {
        if (!worker.current || !data) return resolve(null);
        const id = ++reqId.current;
        pending.current.set(id, resolve);
        worker.current.postMessage({
          type: "simulate", ticket: ticket.current, reqId: id, dataId: data.id, dimension: dim, cohort,
          raisePct, promoPct, otPct,
        } satisfies WorkerRequest);
      }),
    [data],
  );

  const dim = data ? data.dimensions.find((d) => d.id === dimension) ?? data.dimensions[0] : undefined;

  return (
    <div className="flex min-h-screen flex-col bg-slate-50 lg:flex-row">
      <Sidebar
        view={view}
        onView={setView}
        source={source}
        data={data}
        suppressed={dim?.suppressed ?? false}
        busy={Boolean(busy)}
        onFile={onFile}
        onClear={onClear}
        onMap={onMap}
      />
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
            !dim || dim.teams.length === 0 ? (
              <PrivacyMask />
            ) : view === "hrbp" ? (
              <HrbpView key={data.id} data={data} dimension={dim} onDimension={setDimension} simulate={simulate} />
            ) : (
              <ManagerView key={`${data.id}:${dim.id}`} dimension={dim} />
            )
          ) : null}
        </div>
      </main>
    </div>
  );
}
