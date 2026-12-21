"use client";

import { useMemo, useState } from "react";
import { ArrowDown, ArrowRight, ArrowUp } from "lucide-react";
import {
  exitTrend,
  explain,
  fmtLakhs,
  fmtRisk,
  ragOf,
  rankDrivers,
  simulate,
  type Dataset,
  type TeamRow,
} from "@/lib/retentionEngine";
import { ACTION, DRIVERS, MIN_COHORT, OTHER, RAG, REPLACEMENT_COST_SHARE } from "@/lib/rulebook";
import { RiskChart, TrendChart } from "./Charts";
import PromptCards from "./PromptCards";
import { Card, Kpi, Pill, PrivacyMask, RagBadge, SectionTitle } from "./ui";

export default function HrbpView({ data }: { data: Dataset }) {
  const teams = data.teams;
  const firstNamed = teams.find((t) => t.team !== OTHER)?.team ?? teams[0].team; // a mixed bucket is a poor default
  const [picked, setPicked] = useState<string | null>(null);
  const teamName = picked && teams.some((t) => t.team === picked) ? picked : firstNamed;
  const team = teams.find((t) => t.team === teamName)!;

  return (
    <div className="space-y-5">
      <KpiRow data={data} />
      <Card>
        <Heatmap teams={teams} onPick={setPicked} />
      </Card>
      <Card>
        <DeepDive data={data} team={team} onPick={setPicked} />
      </Card>
      <Card>
        <Simulator key={`${data.id}::${team.team}`} data={data} team={team} />
      </Card>
    </div>
  );
}

function KpiRow({ data }: { data: Dataset }) {
  const teams = data.teams;
  const heads = teams.reduce((s, t) => s + t.headcount, 0);
  const risk = teams.reduce((s, t) => s + t.risk * t.headcount, 0) / heads;
  const red = teams.filter((t) => t.rag === "RED").length;
  let costText = "N/A (Map CTC)";
  let costNote = "Map a pay column in the sidebar to see this";
  if (data.hasCtc) {
    const pays = data.active.map((r) => r.annual_ctc).filter((v) => !Number.isNaN(v));
    const fallback = pays.reduce((s, v) => s + v, 0) / Math.max(pays.length, 1); // for teams with under 5 pay values
    const cost = teams.reduce(
      (s, t) => s + (t.risk / 100) * t.headcount * (Number.isNaN(t.avg_ctc) ? fallback : t.avg_ctc) * REPLACEMENT_COST_SHARE,
      0,
    );
    costText = fmtLakhs(cost);
    costNote = "50% of annual CTC for the projected leavers";
  }
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Kpi label="Active Headcount" value={heads.toLocaleString("en-IN")} note={`across ${teams.length} cohorts of 5 or more`} />
        <Kpi label="Projected Company Risk %" value={fmtRisk(risk)} note={<RagBadge rag={ragOf(risk)} long />} />
        <Kpi label="Critical (Red) Teams" value={red} note={`of ${teams.length} cohorts are above 20% risk`} />
        <Kpi label="Replacement Cost at Risk" value={costText} note={costNote} />
      </div>
      <div className="flex flex-wrap items-center gap-2 text-sm text-slate-600">
        {data.useBaseline ? (
          <>
            <Pill>Scored via Universal Baseline Model</Pill>
            <span>Trained on synthetic data, so use it to compare teams, not as a forecast.</span>
          </>
        ) : (
          <>
            <Pill tone="plain">Scored on your own exit history</Pill>
            <span>Risk is the likelihood of leaving, on the scale of the exits recorded in this file.</span>
          </>
        )}
      </div>
    </div>
  );
}

type SortKey = "team" | "headcount" | "risk" | "rag" | "driver";

function Heatmap({ teams, onPick }: { teams: TeamRow[]; onPick: (t: string) => void }) {
  const [tab, setTab] = useState<"chart" | "table">("chart");
  const [sort, setSort] = useState<{ key: SortKey; asc: boolean }>({ key: "risk", asc: false });
  const shown = teams.slice(0, 20);
  const sorted = useMemo(() => {
    const out = [...teams];
    out.sort((a, b) => {
      const k = sort.key;
      const av = k === "rag" ? ["GREEN", "AMBER", "RED"].indexOf(a.rag) : a[k];
      const bv = k === "rag" ? ["GREEN", "AMBER", "RED"].indexOf(b.rag) : b[k];
      const c = av < bv ? -1 : av > bv ? 1 : 0;
      return sort.asc ? c : -c;
    });
    return out;
  }, [teams, sort]);

  const header = (key: SortKey, label: string, align = "text-left") => (
    <th className={`px-3 py-2.5 font-semibold ${align}`}>
      <button
        type="button"
        className="inline-flex items-center gap-1 hover:text-slate-900"
        onClick={() => setSort((s) => ({ key, asc: s.key === key ? !s.asc : key === "team" }))}
      >
        {label}
        {sort.key === key ? sort.asc ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" /> : null}
      </button>
    </th>
  );

  return (
    <>
      <SectionTitle
        title="Org-Wide Team Attrition-Risk Heatmap"
        sub="Highest risk first. Every tile is a group of at least 5 active employees. Click a tile to inspect it."
      />
      <div className={`${teams.length > 15 ? "max-h-[430px] overflow-y-auto pr-1" : ""}`}>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(205px,1fr))] gap-2.5">
          {teams.map((t) => (
            <button
              type="button"
              key={t.team}
              onClick={() => {
                onPick(t.team);
                document.getElementById("deep-dive")?.scrollIntoView({ behavior: "smooth", block: "start" });
              }}
              className="flex flex-col gap-1 rounded-lg border px-3.5 py-3 text-left transition hover:shadow-md focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
              style={{ background: RAG[t.rag].bg, borderColor: RAG[t.rag].bd }}
            >
              <span className="break-words text-sm font-semibold leading-snug text-slate-900">{t.team}</span>
              <span className="flex items-center justify-between text-xl font-bold text-slate-900">
                {fmtRisk(t.risk)} <RagBadge rag={t.rag} onWhite />
              </span>
              <span className="text-xs text-slate-700">{t.headcount} active</span>
              <span className="text-xs leading-snug text-slate-700">{t.driver}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="mt-6 border-b border-slate-200" role="tablist">
        {(
          [
            ["chart", "Risk against thresholds"],
            ["table", "Sortable summary table"],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            onClick={() => setTab(key)}
            className={`-mb-px mr-5 border-b-2 pb-2 text-sm font-semibold transition ${
              tab === key ? "border-blue-600 text-blue-700" : "border-transparent text-slate-500 hover:text-slate-800"
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="pt-4">
        {tab === "chart" ? (
          <>
            {teams.length > shown.length ? (
              <p className="mb-2 text-xs text-slate-600">
                The 20 highest-risk cohorts of {teams.length}. The table lists all of them.
              </p>
            ) : null}
            <RiskChart teams={shown} />
          </>
        ) : (
          <div className="max-h-[460px] overflow-auto rounded-lg border border-slate-200">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-slate-50 text-slate-600">
                <tr>
                  {header("team", "Team Name")}
                  {header("headcount", "Active Headcount", "text-right")}
                  {header("risk", "Projected Risk %", "text-right")}
                  {header("rag", "RAG")}
                  {header("driver", "Primary Friction Driver")}
                </tr>
              </thead>
              <tbody>
                {sorted.map((t) => (
                  <tr key={t.team} className="border-t border-slate-100">
                    <td className="px-3 py-2 text-slate-900">{t.team}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{t.headcount}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{t.risk.toFixed(2)}%</td>
                    <td className="px-3 py-2">
                      <span className="rounded px-2 py-0.5 text-xs font-semibold" style={{ background: RAG[t.rag].bg, color: RAG[t.rag].fg }}>
                        {t.rag}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-slate-700">{t.driver}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}

function DeepDive({ data, team, onPick }: { data: Dataset; team: TeamRow; onPick: (t: string) => void }) {
  const drivers = useMemo(() => rankDrivers(data, team.team, team.rag), [data, team]);
  const trend = useMemo(() => exitTrend(data, team.team), [data, team]);
  return (
    <div id="deep-dive" className="scroll-mt-4">
      <SectionTitle title="Team Deep-Dive & Driver Attribution" sub="Opens on the named team with the highest projected risk." />
      <label className="mb-1 block text-sm font-medium text-slate-700" htmlFor="inspect">
        Select Team to Inspect
      </label>
      <select
        id="inspect"
        value={team.team}
        onChange={(e) => onPick(e.target.value)}
        className="mb-4 w-full max-w-xl rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-200"
      >
        {data.teams.map((t) => (
          <option key={t.team} value={t.team}>
            {t.team} ({t.rag}, {fmtRisk(t.risk)})
          </option>
        ))}
      </select>
      {team.headcount < MIN_COHORT ? (
        <PrivacyMask />
      ) : (
        <>
          <div className="mb-5 flex flex-wrap items-center gap-2 text-sm text-slate-600">
            <RagBadge rag={team.rag} long />
            <span>
              {team.headcount} active employees · {ACTION[team.rag]}
            </span>
          </div>
          <div className="grid grid-cols-1 gap-8 lg:grid-cols-2">
            <div>
              <h3 className="mb-2 text-base font-bold text-slate-900">Top 3 Attrition Drivers</h3>
              <div className="divide-y divide-slate-200">
                {drivers.slice(0, 3).map((r, i) => {
                  const over = r.breached || r.fromExits;
                  const gap = Number.isNaN(r.value)
                    ? ""
                    : Math.abs(r.z) >= 0.05
                      ? ` ${Math.abs(r.z).toFixed(1)} standard deviations ${r.z > 0 ? "worse" : "better"} than the company median.`
                      : " In line with the company median.";
                  return (
                    <div key={r.driver} className="py-3 first:pt-1">
                      <div className="flex flex-wrap items-center gap-2 font-semibold text-slate-900">
                        {i + 1}. {DRIVERS[r.driver].name}
                        {over ? <Pill tone="amber">Needs attention</Pill> : <Pill tone="plain">Within normal range</Pill>}
                      </div>
                      <p className="mt-1 text-sm leading-relaxed text-slate-600">{explain(r, data) + gap}</p>
                    </div>
                  );
                })}
              </div>
            </div>
            <div>
              <h3 className="mb-2 text-base font-bold text-slate-900">Historical Exit Trendline</h3>
              {trend === null ? (
                <p className="text-sm text-slate-600">
                  Hidden because{" "}
                  {data.demo
                    ? "the demo data has no exit dates. Upload a file with an exit date column to see it."
                    : "this file has no usable exit dates."}
                </p>
              ) : (
                <TrendChart trend={trend} />
              )}
            </div>
          </div>
          <div className="mt-6">
            <SectionTitle
              title="3 Curated Stay-Interview Prompts"
              sub={`For the top driver: ${DRIVERS[drivers[0].driver].name}`}
            />
            <PromptCards driver={drivers[0].driver} />
          </div>
        </>
      )}
    </div>
  );
}

function Slider({ label, value, max, onChange, disabled, help }: {
  label: string; value: number; max: number; onChange: (v: number) => void; disabled: boolean; help: string;
}) {
  return (
    <label className={`block ${disabled ? "opacity-50" : ""}`} title={help}>
      <span className="flex items-baseline justify-between text-sm font-medium text-slate-800">
        {label}
        <span className="tabular-nums text-base font-bold text-blue-700">{value}%</span>
      </span>
      <input
        type="range"
        min={0}
        max={max}
        step={1}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(Number(e.target.value))}
        className="mt-2 w-full accent-blue-600 disabled:cursor-not-allowed"
      />
      <span className="mt-1 block text-xs text-slate-500">{help}</span>
    </label>
  );
}

function Simulator({ data, team }: { data: Dataset; team: TeamRow }) {
  const [raisePct, setRaise] = useState(0);
  const [promoPct, setPromo] = useState(0);
  const [otPct, setOt] = useState(0);
  const n = team.headcount;
  const before = team.risk;
  const moved = raisePct > 0 || promoPct > 0 || otPct > 0;
  const after = useMemo(
    () => (moved && n >= MIN_COHORT ? simulate(data, team.team, raisePct, promoPct, otPct) : before),
    [moved, n, data, team.team, raisePct, promoPct, otPct, before],
  );

  // A slider does nothing when the trained model never saw that signal vary, so say so
  const noPay = data.own && data.missing.has("compensation");
  const noOt = data.missing.has("overtime");
  const noPromo = data.noPromotion;

  const title = (
    <SectionTitle title="Interactive “What-If” Retention Simulator" sub={<>Testing changes for <b className="text-slate-800">{team.team}</b></>} />
  );
  if (n < MIN_COHORT) {
    return (
      <>
        {title}
        <PrivacyMask />
      </>
    );
  }
  const retained = Math.max(0, Math.round((n * (before - after)) / 100)); // Section 1.2: whole people only
  const a = ragOf(before);
  const b = ragOf(after);
  const showCost = data.hasCtc && !Number.isNaN(team.avg_ctc);
  const notes: string[] = [];
  if (moved) {
    if (after >= before) notes.push("The model projects no improvement from this mix. Small increases are model noise, not a real effect.");
    if (raisePct && showCost) {
      notes.push(
        `The saving does not subtract the raise itself, which would cost about ${fmtLakhs((team.avg_ctc * n * raisePct) / 100)} a year for this team.`,
      );
    }
    notes.push("These are patterns in the data, not proof that a change will cause people to stay.");
  }

  return (
    <>
      {title}
      <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
        <Slider label="Average Salary Raise (%)" value={raisePct} max={30} onChange={setRaise} disabled={noPay}
          help={noPay ? "Map a pay column to use this." : "Raises pay relative to peers in the same role."} />
        <Slider label="Promotion / Role Progression (%)" value={promoPct} max={50} onChange={setPromo} disabled={noPromo}
          help={noPromo ? "Map a last-promotion column to use this." : "Shortens the time since last promotion by this share."} />
        <Slider label="Overtime / Workload Reduction (%)" value={otPct} max={50} onChange={setOt} disabled={noOt}
          help={noOt ? "Map an overtime column to use this." : "Cuts the team's overtime load by this share."} />
      </div>
      <div className={`mt-6 grid grid-cols-1 gap-4 ${showCost ? "md:grid-cols-3" : "md:grid-cols-2"}`}>
        <Kpi
          label="New Projected Risk % & RAG Status"
          value={
            <>
              {fmtRisk(before)} <ArrowRight className="h-5 w-5 text-slate-400" aria-label="to" /> {fmtRisk(after)}
            </>
          }
          note={
            <span className="inline-flex items-center gap-1.5">
              <RagBadge rag={a} /> <ArrowRight className="h-3.5 w-3.5 text-slate-400" aria-label="to" /> <RagBadge rag={b} />
            </span>
          }
        />
        <Kpi label="Estimated Employees Retained" value={retained} note={`of ${n} active employees, rounded to whole people`} />
        {showCost ? (
          <Kpi
            label="Net Replacement Cost Saved"
            value={fmtLakhs(team.avg_ctc * REPLACEMENT_COST_SHARE * retained)}
            note="Average annual CTC × 50% × employees retained"
          />
        ) : null}
      </div>
      <p className="mt-3 text-xs leading-relaxed text-slate-500">
        {moved ? notes.join(" ") : "Move a slider to see the projected effect."}
      </p>
    </>
  );
}
