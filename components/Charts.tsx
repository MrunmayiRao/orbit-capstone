"use client";

import { useEffect, useRef, useState } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  LabelList,
  Legend,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  type BarShapeProps,
} from "recharts";
import { fmtRisk, type TeamView, type TrendPoint } from "@/lib/retentionEngine";
import { AMBER_FROM, RAG, RED_ABOVE, type Rag } from "@/lib/rulebook";

const AXIS = { fontSize: 12, fill: "#475569" };

function TeamTick({ x, y, payload, max = 34 }: { x?: number; y?: number; payload?: { value: string }; max?: number }) {
  const full = payload?.value ?? "";
  const short = full.length > max ? `${full.slice(0, max - 1)}…` : full;
  return (
    <text x={x} y={y} dy={4} textAnchor="end" fontSize={12} fill="#0F172A">
      <title>{full}</title>
      {short}
    </text>
  );
}

function RiskTooltip({ active, payload }: { active?: boolean; payload?: { payload: TeamView }[] }) {
  if (!active || !payload?.length) return null;
  const t = payload[0].payload;
  return (
    <div className="rounded-lg bg-slate-900 px-3 py-2 text-xs leading-relaxed text-white shadow-lg">
      <div className="font-semibold">{t.team}</div>
      <div>Projected risk: {fmtRisk(t.risk)}</div>
      <div>Active headcount: {t.headcount}</div>
      <div>Primary driver: {t.driver}</div>
    </div>
  );
}

function ragShape(props: BarShapeProps) {
  const rag = (props.payload as TeamView).rag;
  const { x, y, width, height } = props;
  return <rect x={x} y={y} width={Math.max(width, 0)} height={height} rx={4} fill={RAG[rag].hex} />;
}

export function RiskChart({ teams }: { teams: TeamView[] }) {
  const top = Math.ceil(Math.max(25, Math.max(...teams.map((t) => t.risk)) * 1.05) / 5) * 5;
  const ticks = Array.from({ length: top / 5 + 1 }, (_, k) => k * 5);
  const height = 90 + 30 * teams.length;
  const present = (Object.keys(RAG) as Rag[]).filter((r) => teams.some((t) => t.rag === r));
  // Narrow screens get a slimmer label column so the bars stay readable
  const box = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setNarrow(e.contentRect.width < 560));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <div ref={box} style={{ height }} className="w-full">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={teams} layout="vertical" margin={{ top: 22, right: narrow ? 48 : 64, bottom: 4, left: narrow ? 0 : 8 }}>
          <CartesianGrid horizontal={false} stroke="#EEF2F6" />
          <XAxis
            type="number"
            domain={[0, top]}
            ticks={ticks}
            tickFormatter={(v: number) => `${v}%`}
            tick={AXIS}
            axisLine={false}
            tickLine={false}
          />
          <YAxis type="category" dataKey="team" width={narrow ? 128 : 230} tick={<TeamTick max={narrow ? 18 : 34} />} axisLine={false} tickLine={false} interval={0} />
          <Tooltip content={<RiskTooltip />} cursor={{ fill: "rgba(15,23,42,0.04)" }} />
          <ReferenceLine
            x={AMBER_FROM}
            stroke="#475569"
            strokeDasharray="5 4"
            label={{ value: narrow ? "10%" : "Amber from 10%", position: "top", fontSize: 11.5, fill: "#475569" }}
          />
          <ReferenceLine
            x={RED_ABOVE}
            stroke="#475569"
            strokeDasharray="5 4"
            label={{ value: narrow ? "20%" : "Red above 20%", position: "top", fontSize: 11.5, fill: "#475569" }}
          />
          <Bar dataKey="risk" barSize={18} shape={ragShape} isAnimationActive={false}>
            <LabelList
              dataKey="risk"
              position="right"
              formatter={(v: unknown) => fmtRisk(Number(v))}
              style={{ fontSize: 12, fill: "#0F172A", fontWeight: 600 }}
            />
          </Bar>
        </BarChart>
      </ResponsiveContainer>
      <div className="mt-1 flex flex-wrap gap-4 pl-2 text-xs text-slate-600">
        {present.map((r) => (
          <span key={r} className="inline-flex items-center gap-1.5">
            <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: RAG[r].hex }} />
            {r.charAt(0) + r.slice(1).toLowerCase()} ({RAG[r].name})
          </span>
        ))}
      </div>
    </div>
  );
}

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthLabel = (ym: string) => `${MONTH_NAMES[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;

export function TrendChart({ trend }: { trend: TrendPoint[] }) {
  return (
    <div className="h-[300px] w-full">
      <p className="mb-1 text-xs font-medium text-slate-600">Monthly exits per 100 employees</p>
      <ResponsiveContainer width="100%" height="92%">
        <LineChart data={trend} margin={{ top: 8, right: 12, bottom: 4, left: -16 }}>
          <CartesianGrid vertical={false} stroke="#EEF2F6" />
          <XAxis dataKey="month" tickFormatter={monthLabel} tick={AXIS} axisLine={false} tickLine={false} minTickGap={24} />
          <YAxis tick={AXIS} axisLine={false} tickLine={false} allowDecimals />
          <Tooltip
            labelFormatter={(l) => monthLabel(String(l))}
            formatter={(v, name) => [v === null || v === undefined ? "Masked (n < 5)" : `${Number(v).toFixed(1)} per 100`, name]}
            contentStyle={{ borderRadius: 8, borderColor: "#E2E8F0", fontSize: 12 }}
          />
          <Legend iconType="plainline" wrapperStyle={{ fontSize: 12 }} />
          <Line
            type="monotone"
            dataKey="company"
            name="Company average"
            stroke="#64748B"
            strokeWidth={2}
            dot={{ r: 2.5 }}
            connectNulls={false}
            isAnimationActive={false}
          />
          <Line
            type="monotone"
            dataKey="team"
            name="Selected team"
            stroke="#2563EB"
            strokeWidth={2}
            dot={{ r: 3.5 }}
            connectNulls={false}
            isAnimationActive={false}
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
