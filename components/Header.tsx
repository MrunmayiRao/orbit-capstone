import { ShieldCheck } from "lucide-react";

export function OrbitMark({ className = "h-10 w-10" }: { className?: string }) {
  return (
    <svg viewBox="0 0 40 40" className={className} aria-hidden>
      <rect width="40" height="40" rx="10" fill="#2563EB" />
      <ellipse cx="20" cy="20" rx="14" ry="6.5" fill="none" stroke="#BFDBFE" strokeWidth="2" transform="rotate(-28 20 20)" />
      <circle cx="20" cy="20" r="5.5" fill="#FFFFFF" />
      <circle cx="31" cy="13.2" r="2.6" fill="#34D399" />
    </svg>
  );
}

export default function Header() {
  return (
    <header className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-200 bg-white px-5 py-4 shadow-sm sm:px-6">
      <div className="flex items-center gap-3">
        <OrbitMark />
        <div>
          <h1 className="text-xl font-bold leading-tight text-slate-900 sm:text-2xl">
            Orbit <span className="font-semibold text-slate-400">—</span> Team Retention Radar
          </h1>
          <p className="mt-0.5 text-sm text-slate-600">Cohort-Level Attrition Intelligence &amp; Proactive Retention</p>
        </div>
      </div>
      <div className="inline-flex items-center gap-1.5 rounded-full border border-green-300 bg-green-100 px-3.5 py-1.5 text-sm font-semibold text-green-800">
        <ShieldCheck className="h-4 w-4" aria-hidden />
        DPDP Act Compliant • Cohort-Only (n ≥ 5)
      </div>
    </header>
  );
}
