"use client";

import { useState } from "react";
import { rankDrivers, type Dataset } from "@/lib/retentionEngine";
import { CLIMATE, DRIVERS, OTHER, RAG, type DriverKey } from "@/lib/rulebook";
import PromptCards from "./PromptCards";
import { Card, PrivacyMask, SectionTitle } from "./ui";

// Calm, zero-chart view. No risk numbers, no cross-team ranking (Rulebook Section 3).
export default function ManagerView({ data }: { data: Dataset }) {
  // Alphabetical: ordering by risk would be a cross-team ranking
  const teams = data.teams.filter((t) => t.team !== OTHER).sort((a, b) => a.team.localeCompare(b.team));
  const [picked, setPicked] = useState<string | null>(null);
  if (!teams.length) return <PrivacyMask />;
  const team = teams.find((t) => t.team === picked) ?? teams[0];
  const rag = team.rag;
  const [title, climate, cadence] = CLIMATE[rag];

  const drivers: DriverKey[] = rankDrivers(data, team.team, rag).map((r) => r.driver);
  for (const d of ["growth", "manager"] as DriverKey[]) if (!drivers.includes(d)) drivers.push(d); // always two areas

  return (
    <div className="mx-auto max-w-4xl space-y-5">
      <div>
        <label className="mb-1 block text-sm font-medium text-slate-700" htmlFor="my-team">
          Select Your Team
        </label>
        <select
          id="my-team"
          value={team.team}
          onChange={(e) => setPicked(e.target.value)}
          className="w-full max-w-xl rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-200"
        >
          {teams.map((t) => (
            <option key={t.team} value={t.team}>
              {t.team}
            </option>
          ))}
        </select>
      </div>

      <div className="rounded-xl border p-6 sm:p-7" style={{ background: RAG[rag].bg, borderColor: RAG[rag].bd }}>
        <span
          className="inline-block rounded-full border bg-white px-3 py-0.5 text-xs font-bold"
          style={{ color: RAG[rag].fg, borderColor: RAG[rag].bd }}
        >
          {rag} · {RAG[rag].name}
        </span>
        <h2 className="mb-1.5 mt-3 text-2xl font-bold leading-snug text-slate-900">{title}</h2>
        <p className="max-w-[75ch] leading-relaxed text-slate-800">{climate}</p>
        <p className="mt-3 max-w-[75ch] leading-relaxed text-slate-800">
          <b>Next step:</b> {cadence}
        </p>
      </div>

      <div>
        <h2 className="mb-3 text-lg font-bold text-slate-900">Top 2 Team Focus Areas</h2>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {drivers.slice(0, 2).map((d) => (
            <div key={d} className="h-full rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
              <div className="text-base font-bold text-slate-900">{DRIVERS[d].focus}</div>
              <p className="mt-1.5 text-sm leading-relaxed text-slate-600">{DRIVERS[d].focusWhy}</p>
              <p className="mt-2 text-sm leading-relaxed text-slate-900">
                <b>Try this:</b> {DRIVERS[d].focusDo}
              </p>
            </div>
          ))}
        </div>
      </div>

      <Card>
        <SectionTitle
          title="Your 3 Stay-Interview Prompts for This Month's 1-on-1s"
          sub="Use the copy button on each card. Ask these of everyone, so no one feels singled out."
        />
        <PromptCards driver={drivers[0]} tips />
      </Card>
    </div>
  );
}
