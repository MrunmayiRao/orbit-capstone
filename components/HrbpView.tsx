"use client";

import { useEffect, useMemo, useState } from "react";
import { ArrowDown, ArrowRight, ArrowUp, Calculator, Layers, Loader2 } from "lucide-react";
import {
  fmtDelta,
  fmtLakhs,
  fmtRisk,
  ragOf,
  type DatasetView,
  type DimensionId,
  type DimensionView,
  type TeamView,
} from "@/lib/retentionEngine";
import { ACTION, MIN_COHORT, OTHER, RAG, REPLACEMENT_COST_SHARE } from "@/lib/rulebook";
import { RiskChart, TrendChart } from "./Charts";
import PromptCards from "./PromptCards";
import { Card, Kpi, Pill, PrivacyMask, RagBadge, SectionTitle } from "./ui";

export type Simulate = (dimension: DimensionId, cohort: string, raisePct: number, promoPct: number, otPct: number) =>
  Promise<number | null>;

interface Props {
  data: DatasetView;
  dimension: DimensionView;
  onDimension: (d: DimensionId) => void;
  simulate: Simulate;
}

export default function HrbpView({ data, dimension, onDimension, simulate }: Props) {
  const teams = dimension.teams;
  const firstNamed = teams.find((t) => t.team !== OTHER)?.team ?? teams[0].team; // a mixed bucket is a poor default
  const [picked, setPicked] = useState<string | null>(null);
  const teamName = picked && teams.some((t) => t.team === picked) ? picked : firstNamed;
  const team = teams.find((t) => t.team === teamName)!;

  return (
    <div className="space-y-5">
      <DimensionSwitcher data={data} current={dimension} onDimension={onDimension} />
      <KpiRow data={data} dimension={dimension} />
      <ModelCard data={data} />
      <Card>
        <Heatmap teams={teams} onPick={setPicked} />
      </Card>
      <Card>
        <DeepDive data={data} teams={teams} team={team} onPick={setPicked} />
      </Card>
      <Card>
        <Simulator key={`${data.id}::${dimension.id}::${team.team}`} data={data} dimension={dimension.id} team={team}
          simulate={simulate} />
      </Card>
    </div>
  );
}

function DimensionSwitcher({ data, current, onDimension }: {
  data: DatasetView; current: DimensionView; onDimension: (d: DimensionId) => void;
}) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white px-5 py-4 shadow-sm">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-slate-800">
          <Layers className="h-4 w-4 text-blue-600" aria-hidden />
          Group teams by
        </span>
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Cohort grouping">
          {data.dimensions.map((d) => (
            <button
              key={d.id}
              type="button"
              role="radio"
              aria-checked={d.id === current.id}
              onClick={() => onDimension(d.id)}
              className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-sm font-semibold transition ${
                d.id === current.id
                  ? "border-blue-600 bg-blue-50 text-blue-800"
                  : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
              }`}
            >
              {d.label}
              <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-slate-500">
                Tier {d.tier}
              </span>
            </button>
          ))}
        </div>
      </div>
      <p className="mt-2 text-xs leading-relaxed text-slate-500">
        {current.description} Detected automatically from your columns; switching needs no re-upload. Every view applies
        the same n ≥ 5 rule.
      </p>
    </div>
  );
}

function KpiRow({ data, dimension }: { data: DatasetView; dimension: DimensionView }) {
  const teams = dimension.teams;
  const heads = dimension.headcount;
  const risk = dimension.companyRisk;
  const red = teams.filter((t) => t.rag === "RED").length;
  let costText = "N/A (Map CTC)";
  let costNote = "Map a pay column in the sidebar to see this";
  if (data.hasCtc) {
    const known = teams.filter((t) => !Number.isNaN(t.avg_ctc));
    // teams with under 5 pay values use the headcount-weighted average of the others
    const fallback = known.reduce((s, t) => s + t.avg_ctc * t.headcount, 0) / Math.max(known.reduce((s, t) => s + t.headcount, 0), 1);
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
        {data.mode === "A" ? (
          <>
            <Pill tone="plain">Mode A · Learned from your exit history</Pill>
            <span>
              Trained on the {data.report.exits.toLocaleString("en-IN")} exits recorded in this file
              {data.demo ? " (synthetic demo data)" : ""}.
            </span>
          </>
        ) : (
          <>
            <Pill>Mode B · Transparent HR risk scorecard</Pill>
            <span>Fewer than 20 recorded exits, so every point of risk comes from a published rule.</span>
          </>
        )}
      </div>
    </div>
  );
}

function ModelCard({ data }: { data: DatasetView }) {
  return (
    <Card>
      <SectionTitle
        title={
          <span className="inline-flex items-center gap-2">
            <Calculator className="h-5 w-5 text-blue-600" aria-hidden /> How risk is calculated
          </span>
        }
        sub={
          data.mode === "A"
            ? "A Random Forest learned these weights from this file's own exits. Each employee is scored only by trees that never saw them; teams show the average."
            : "Every employee starts at 8%. Each rule they meet adds the points below; the total is capped between 4% and 38%. A team's risk is the average."
        }
      />
      {data.mode === "A" && data.importances ? (
        <div className="space-y-2">
          {data.importances.map((w) => (
            <div key={w.feature} className="grid grid-cols-[minmax(0,11rem)_1fr_3.5rem] items-center gap-3 text-sm">
              <span className="truncate text-slate-800" title={w.label}>{w.label}</span>
              <span className="h-2.5 overflow-hidden rounded-full bg-slate-100">
                <span className="block h-full rounded-full bg-blue-600" style={{ width: `${Math.max(w.pct, 0.5)}%` }} />
              </span>
              <span className="text-right font-semibold tabular-nums text-slate-900">{w.pct.toFixed(1)}%</span>
            </div>
          ))}
          <p className="pt-1 text-xs text-slate-500">
            Learned feature weights (impurity importance), summing to 100%. They show what the model leans on, not
            cause and effect.
            {data.scorecardRules.some((r) => !r.available)
              ? ` Not available in this file: ${data.scorecardRules.filter((r) => !r.available).map((r) => r.signalLabel.toLowerCase()).join(", ")}.`
              : ""}
          </p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-lg border border-slate-200">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-slate-600">
              <tr>
                <th className="px-3 py-2 font-semibold">Signal</th>
                <th className="px-3 py-2 font-semibold">Rule</th>
                <th className="px-3 py-2 text-right font-semibold">Adds</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-t border-slate-100">
                <td className="px-3 py-2 font-medium text-slate-900">Baseline</td>
                <td className="px-3 py-2 text-slate-600">Every employee</td>
                <td className="px-3 py-2 text-right font-semibold tabular-nums">8%</td>
              </tr>
              {data.scorecardRules.map((r) => (
                <tr key={r.signalLabel} className={`border-t border-slate-100 ${r.available ? "" : "text-slate-400"}`}>
                  <td className="px-3 py-2 font-medium">{r.signalLabel}</td>
                  <td className="px-3 py-2">{r.available ? r.rule : `Not used: ${r.reason}`}</td>
                  <td className="px-3 py-2 text-right font-semibold tabular-nums">{r.available ? `+${r.penaltyPct}%` : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

type SortKey = "team" | "headcount" | "risk" | "rag" | "driver";

function Heatmap({ teams, onPick }: { teams: TeamView[]; onPick: (t: string) => void }) {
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

function MathReceipt({ team }: { team: TeamView }) {
  const b = team.scoreBreakdown;
  const deltaColor = (v: number) => (v > 0.05 ? "text-red-700" : v < -0.05 ? "text-green-700" : "text-slate-500");
  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
      <h3 className="flex items-center gap-2 text-base font-bold text-slate-900">
        <Calculator className="h-4 w-4 text-blue-600" aria-hidden /> Math receipt
      </h3>
      <p className="mb-3 mt-0.5 text-xs leading-relaxed text-slate-500">{b.method}</p>
      <dl className="divide-y divide-slate-200 text-sm">
        <div className="flex items-baseline justify-between gap-4 py-2">
          <dt className="text-slate-700">{b.baselineLabel}</dt>
          <dd className="font-semibold tabular-nums text-slate-900">{b.baselineRate.toFixed(1)}%</dd>
        </div>
        {b.signalContributions.map((c) => (
          <div key={c.signal} className="flex items-start justify-between gap-4 py-2">
            <dt className="min-w-0">
              <span className="font-medium text-slate-900">{c.signalLabel}</span>
              <span className="block text-slate-700">{c.peerComparisonText}</span>
              <span className="block text-xs leading-relaxed text-slate-500">{c.teamMetricSummary}</span>
            </dt>
            <dd className={`shrink-0 font-semibold tabular-nums ${deltaColor(c.riskDeltaPct)}`}>{fmtDelta(c.riskDeltaPct)}</dd>
          </div>
        ))}
        {b.otherFactorsPct !== null ? (
          <div className="flex items-start justify-between gap-4 py-2">
            <dt className="min-w-0">
              <span className="font-medium text-slate-900">Other factors</span>
              <span className="block text-xs leading-relaxed text-slate-500">
                Department, location and role, and how signals combine.
              </span>
            </dt>
            <dd className={`shrink-0 font-semibold tabular-nums ${deltaColor(b.otherFactorsPct)}`}>{fmtDelta(b.otherFactorsPct)}</dd>
          </div>
        ) : null}
        <div className="flex items-baseline justify-between gap-4 py-2">
          <dt className="font-bold text-slate-900">Projected team risk</dt>
          <dd className="font-bold tabular-nums text-slate-900">{fmtRisk(b.riskScore)}</dd>
        </div>
        <div className="flex items-baseline justify-between gap-4 py-2">
          <dt className="text-slate-700">Expected exits in the next 90 days</dt>
          <dd className="font-semibold tabular-nums text-slate-900">
            {b.expectedExits90d} of {b.headcount}
          </dd>
        </div>
      </dl>
      {b.excludedSignals.length ? (
        <p className="mt-2 text-xs leading-relaxed text-slate-500">
          Not scored: {b.excludedSignals.map((e) => `${e.signalLabel} (${e.reason.replace(/\.$/, "").toLowerCase()})`).join("; ")}.
        </p>
      ) : null}
    </div>
  );
}

function DeepDive({ data, teams, team, onPick }: {
  data: DatasetView; teams: TeamView[]; team: TeamView; onPick: (t: string) => void;
}) {
  const drivers = team.drivers;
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
        {teams.map((t) => (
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
                {drivers.slice(0, 3).map((r, i) => (
                  <div key={r.driver} className="py-3 first:pt-1">
                    <div className="flex flex-wrap items-center gap-2 font-semibold text-slate-900">
                      {i + 1}. {r.name}
                      {r.breached || r.fromExits ? <Pill tone="amber">Needs attention</Pill> : <Pill tone="plain">Within normal range</Pill>}
                    </div>
                    <p className="mt-1 text-sm leading-relaxed text-slate-600">{r.text}</p>
                  </div>
                ))}
              </div>
            </div>
            <MathReceipt team={team} />
          </div>
          <div className="mt-6">
            <h3 className="mb-2 text-base font-bold text-slate-900">Historical Exit Trendline</h3>
            {team.trend === null ? (
              <p className="text-sm text-slate-600">
                Hidden because{" "}
                {data.demo
                  ? "the demo data has no exit dates. Upload a file with an exit date column to see it."
                  : "this file has no usable exit dates."}
              </p>
            ) : (
              <TrendChart trend={team.trend} />
            )}
          </div>
          <div className="mt-6">
            <SectionTitle title="3 Curated Stay-Interview Prompts" sub={`For the top driver: ${drivers[0].name}`} />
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

function Simulator({ data, dimension, team, simulate }: {
  data: DatasetView; dimension: DimensionId; team: TeamView; simulate: Simulate;
}) {
  const [raisePct, setRaise] = useState(0);
  const [promoPct, setPromo] = useState(0);
  const [otPct, setOt] = useState(0);
  const [result, setResult] = useState<{ key: string; risk: number } | null>(null);
  const n = team.headcount;
  const before = team.risk;
  const moved = raisePct > 0 || promoPct > 0 || otPct > 0;
  const key = `${raisePct}/${promoPct}/${otPct}`;

  // The model runs in the analytics worker; wait for the sliders to settle before asking it.
  useEffect(() => {
    if (!moved || n < MIN_COHORT) return;
    let live = true;
    const timer = setTimeout(() => {
      simulate(dimension, team.team, raisePct, promoPct, otPct).then((risk) => {
        if (live && risk !== null) setResult({ key, risk });
      });
    }, 120);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [moved, n, simulate, dimension, team.team, raisePct, promoPct, otPct, key]);

  const pending = moved && result?.key !== key;
  const after = !moved ? before : result?.key === key ? result.risk : null;
  const noPay = !data.sliders.pay;
  const noOt = !data.sliders.overtime;
  const noPromo = !data.sliders.promotion;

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
  const shown = after ?? before;
  const retained = Math.max(0, Math.round((n * (before - shown)) / 100)); // Section 1.2: whole people only
  const a = ragOf(before);
  const b = ragOf(shown);
  const showCost = data.hasCtc && !Number.isNaN(team.avg_ctc);
  const notes: string[] = [];
  if (moved && after !== null) {
    if (after >= before) notes.push("The model projects no improvement from this mix. Small increases are model noise, not a real effect.");
    if (raisePct && showCost) {
      notes.push(
        `The saving does not subtract the raise itself, which would cost about ${fmtLakhs((team.avg_ctc * n * raisePct) / 100)} a year for this team.`,
      );
    }
    if (data.mode === "B") notes.push("In scorecard mode a change only counts when it moves people across a rule's threshold.");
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
              {fmtRisk(before)} <ArrowRight className="h-5 w-5 text-slate-400" aria-label="to" />{" "}
              {pending ? <Loader2 className="h-5 w-5 animate-spin text-blue-600" aria-label="Calculating" /> : fmtRisk(shown)}
            </>
          }
          note={
            <span className="inline-flex items-center gap-1.5">
              <RagBadge rag={a} /> <ArrowRight className="h-3.5 w-3.5 text-slate-400" aria-label="to" /> <RagBadge rag={b} />
            </span>
          }
        />
        <Kpi label="Estimated Employees Retained" value={pending ? "…" : retained} note={`of ${n} active employees, rounded to whole people`} />
        {showCost ? (
          <Kpi
            label="Net Replacement Cost Saved"
            value={pending ? "…" : fmtLakhs(team.avg_ctc * REPLACEMENT_COST_SHARE * retained)}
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
