import type { ReactNode } from "react";
import { Lock } from "lucide-react";
import { MASK_MESSAGE, RAG, type Rag } from "@/lib/rulebook";

export function RagBadge({ rag, long = false, onWhite = false }: { rag: Rag; long?: boolean; onWhite?: boolean }) {
  const c = RAG[rag];
  return (
    <span
      className="inline-block whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-bold leading-5"
      style={{ background: onWhite ? "#FFFFFF" : c.bg, color: c.fg, borderColor: c.bd }}
    >
      {long ? `${rag} · ${c.name}` : rag}
    </span>
  );
}

export function Pill({ children, tone = "info" }: { children: ReactNode; tone?: "info" | "plain" | "amber" }) {
  const styles = {
    info: "bg-blue-50 text-blue-700 border-blue-200",
    plain: "bg-slate-100 text-slate-600 border-slate-200",
    amber: "bg-amber-100 text-amber-800 border-amber-300",
  }[tone];
  return (
    <span className={`inline-block rounded-full border px-2.5 py-0.5 text-xs font-semibold leading-5 ${styles}`}>
      {children}
    </span>
  );
}

export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <section className={`rounded-xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6 ${className}`}>
      {children}
    </section>
  );
}

export function SectionTitle({ title, sub, extra }: { title: ReactNode; sub?: ReactNode; extra?: ReactNode }) {
  return (
    <div className="mb-4">
      <h2 className="flex flex-wrap items-center gap-2 text-lg font-bold leading-snug text-slate-900">
        {title} {extra}
      </h2>
      {sub ? <p className="mt-0.5 text-sm leading-relaxed text-slate-600">{sub}</p> : null}
    </div>
  );
}

export function PrivacyMask() {
  return (
    <div className="flex items-start gap-2 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-800">
      <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
      <span>{MASK_MESSAGE}</span>
    </div>
  );
}

export function Kpi({ label, value, note }: { label: string; value: ReactNode; note: ReactNode }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white px-5 py-4 shadow-sm">
      <div className="text-sm font-medium text-slate-600">{label}</div>
      <div className="my-1 flex flex-wrap items-center gap-1 text-2xl font-bold leading-tight text-slate-900">{value}</div>
      <div className="text-xs leading-relaxed text-slate-600">{note}</div>
    </div>
  );
}
