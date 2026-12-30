"use client";

import { useRef, useState } from "react";
import { ChevronDown, FileSpreadsheet, Lock, Upload, UserRound, Users, X } from "lucide-react";
import type { DatasetView, Field, Mapping, Overrides } from "@/lib/retentionEngine";
import type { SourceMeta } from "@/workers/analytics.worker";
import { LABEL_FIELDS, MAPPING_FIELDS } from "@/lib/rulebook";
import { OrbitMark } from "./Header";
import { Pill } from "./ui";

export type View = "hrbp" | "manager";

export interface UploadSource extends SourceMeta {
  chosen: Overrides;
}

const NONE = "(none)";

export function wantedColumn(source: UploadSource, field: Field): string | null {
  return field in source.chosen ? (source.chosen[field] ?? null) : (source.auto[field] ?? null);
}

interface Props {
  view: View;
  onView: (v: View) => void;
  source: UploadSource | null;
  data: DatasetView | null;
  suppressed: boolean; // whether the current grouping withholds a small rollup
  busy: boolean;
  onFile: (file: File) => void;
  onClear: () => void;
  onMap: (field: Field, column: string | null) => void;
}

export default function Sidebar({ view, onView, source, data, suppressed, busy, onFile, onClear, onMap }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const [drag, setDrag] = useState(false);
  const [open, setOpen] = useState(false);
  const hrbp = view === "hrbp";

  return (
    <aside className="border-b border-slate-200 bg-white lg:w-80 lg:shrink-0 lg:border-b-0 lg:border-r">
      <div className="flex flex-col gap-5 p-5 lg:sticky lg:top-0 lg:max-h-screen lg:overflow-y-auto">
      <div className="flex items-center gap-2.5">
        <OrbitMark className="h-8 w-8" />
        <span className="text-lg font-bold tracking-tight text-slate-900">Orbit</span>
      </div>

      <fieldset>
        <legend className="mb-2 text-sm font-semibold text-slate-800">Role Switcher</legend>
        <div className="space-y-2" role="radiogroup">
          {(
            [
              ["hrbp", "HR Business Partner View", Users],
              ["manager", "Team Manager View", UserRound],
            ] as const
          ).map(([key, label, Icon]) => (
            <button
              key={key}
              type="button"
              role="radio"
              aria-checked={view === key}
              onClick={() => onView(key)}
              className={`flex w-full items-center gap-2.5 rounded-lg border px-3 py-2.5 text-left text-sm font-semibold transition ${
                view === key ? "border-blue-600 bg-blue-50 text-blue-800" : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
              }`}
            >
              <Icon className="h-4 w-4" aria-hidden />
              {label}
            </button>
          ))}
        </div>
      </fieldset>

      <div>
        <p className="mb-2 text-sm font-semibold text-slate-800">Upload Company HR Dataset (.csv or .xlsx)</p>
        <input
          ref={input}
          type="file"
          accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) onFile(f);
            e.target.value = "";
          }}
        />
        {source ? (
          <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm">
            <FileSpreadsheet className="h-4 w-4 shrink-0 text-blue-600" aria-hidden />
            <span className="min-w-0 flex-1 truncate font-medium text-slate-800" title={source.fileName}>
              {source.fileName}
            </span>
            <button
              type="button"
              onClick={onClear}
              className="rounded p-1 text-slate-500 hover:bg-slate-200 hover:text-slate-800"
              aria-label="Remove file and return to the demo"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={() => input.current?.click()}
            onDragOver={(e) => {
              e.preventDefault();
              setDrag(true);
            }}
            onDragLeave={() => setDrag(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDrag(false);
              const f = e.dataTransfer.files?.[0];
              if (f) onFile(f);
            }}
            className={`flex w-full flex-col items-center gap-1.5 rounded-lg border-2 border-dashed px-3 py-5 text-sm transition ${
              drag ? "border-blue-500 bg-blue-50" : "border-slate-300 bg-slate-50 hover:border-blue-400"
            }`}
          >
            <Upload className="h-5 w-5 text-blue-600" aria-hidden />
            <span className="font-semibold text-slate-800">Drop a file or browse</span>
            <span className="text-xs text-slate-500">CSV or XLSX · read in your browser</span>
          </button>
        )}
        <p className="mt-2 flex items-start gap-1.5 text-xs leading-relaxed text-slate-500">
          <Lock className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
          Files are parsed and scored inside this browser tab. No employee row is uploaded or stored.
        </p>
        {!source ? (
          <div className="mt-3">
            <Pill>Showing Live Demo Sandbox (1,000 Employees)</Pill>
          </div>
        ) : null}
      </div>

      {hrbp ? (
        <div className="rounded-lg border border-slate-200">
          <button
            type="button"
            onClick={() => setOpen((o) => !o)}
            aria-expanded={open}
            className="flex w-full items-center justify-between px-3 py-2.5 text-sm font-semibold text-slate-800"
          >
            Verify Column Mapping
            <ChevronDown className={`h-4 w-4 transition-transform ${open ? "rotate-180" : ""}`} aria-hidden />
          </button>
          {open ? (
            <div className="space-y-3 border-t border-slate-200 px-3 pb-3 pt-3">
              {source ? (
                <MappingControls source={source} actual={data?.mapping ?? null} busy={busy} onMap={onMap} />
              ) : (
                <p className="text-xs text-slate-500">Upload a file to review how its columns were matched.</p>
              )}
            </div>
          ) : null}
        </div>
      ) : null}

      {hrbp && data ? <HealthBox data={data} suppressed={suppressed} /> : null}
      </div>
    </aside>
  );
}

function MappingControls({ source, actual, busy, onMap }: {
  source: UploadSource; actual: Mapping | null; busy: boolean; onMap: (f: Field, c: string | null) => void;
}) {
  return (
    <>
      <p className="text-xs text-slate-500">Matched automatically. Change any that look wrong.</p>
      {(Object.entries(MAPPING_FIELDS) as [Field, string][]).map(([field, label]) => {
        const isLabel = (LABEL_FIELDS as readonly string[]).includes(field);
        const options = source.columns.filter((c) => !isLabel || !source.pii.includes(c));
        const current = wantedColumn(source, field);
        const value = current && options.includes(current) ? current : NONE;
        const conflict = actual && current && actual[field] !== current;
        return (
          <div key={field}>
            <label className="mb-1 block text-xs font-medium text-slate-700" htmlFor={`map-${field}`}>
              {label}
            </label>
            <select
              id={`map-${field}`}
              value={value}
              disabled={busy}
              onChange={(e) => onMap(field, e.target.value === NONE ? null : e.target.value)}
              className="w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-200 disabled:opacity-60"
            >
              <option value={NONE}>{NONE}</option>
              {options.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
            {conflict ? (
              <p className="mt-1 text-xs text-amber-700">
                ⚠️ “{current}” is now used for another field, so {label} is unmapped.
              </p>
            ) : null}
          </div>
        );
      })}
      <p className="text-xs text-slate-500">
        Columns holding names, contact details or IDs cannot be used as Team, Department, Location or Role.
      </p>
    </>
  );
}

function HealthBox({ data, suppressed }: { data: DatasetView; suppressed: boolean }) {
  const n = data.report.rows;
  // With a team withheld, an exact row count minus the headcount would give its size away
  const rows = !suppressed ? n.toLocaleString("en-IN") : n >= 50 ? `${(Math.floor(n / 50) * 50).toLocaleString("en-IN")}+` : "Under 50";
  const items = [...data.warnings];
  if (suppressed) items.push("Teams under 5 people are withheld and left out of every total."); // no count on purpose
  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-3 text-sm leading-relaxed text-slate-600">
      <b className="text-slate-900">Data Health &amp; Privacy Audit</b>
      <div>{rows} employee rows processed</div>
      <div>{data.report.duplicates_removed.toLocaleString("en-IN")} duplicates removed</div>
      {items.length ? (
        <ul className="mt-1.5 list-disc space-y-1 pl-4 text-xs">
          {items.map((w, i) => (
            <li key={i}>{w}</li>
          ))}
        </ul>
      ) : (
        <div>No data warnings.</div>
      )}
    </div>
  );
}
