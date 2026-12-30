# Orbit — Team Retention Radar

Cohort-level attrition intelligence and proactive retention, built with Next.js (App Router), TypeScript and Tailwind CSS.
Uploaded CSV/XLSX files are parsed, scored and aggregated **inside the browser**. No employee row is sent to a server.

## Run locally

Requires Node.js 20 or newer.

```bash
git clone https://github.com/MrunmayiRao/orbit-capstone.git
cd orbit-capstone
npm install
npm run dev
```

Open http://localhost:3000. The 1,000-employee demo sandbox loads first; try `sample-data/acme_messy.xlsx`
(a messy multi-sheet export) or `sample-data/roster.csv` (an active-only roster).

SheetJS comes from its official CDN build (0.20.3), which fixes the high-severity advisory in the old
npm release; `npm install` fetches it automatically.

## How risk is calculated

Orbit picks one of two modes from the file itself and says which on screen.

- **Mode A: learned from your exit history.** With at least 20 recorded exits, a Random Forest trains
  on the file's own leavers and is scored out-of-bag. The HRBP view shows the learned feature weights
  (summing to 100%).
- **Mode B: transparent HR risk scorecard.** For active-only rosters or fewer than 20 exits, every
  employee starts at 8%, and each rule they meet adds a fixed amount: pay under 90% of role peers (+7%),
  over 24 months since promotion (+6%), overtime above the company median (+6%), tenure under 6 months
  (+5%), a reporting line with above-median past attrition (+5%). Totals are capped at 4–38%.

Each team gets a **math receipt**: the baseline, how much each signal adds or removes, and the expected
exits in the next 90 days. Signals the file cannot support are listed as not scored, never guessed.

## Cohort grouping

Teams are found automatically, best first, and HR can switch between any that apply without re-uploading:

1. **Explicit unit:** a team, pod, squad, store, branch or cost-centre column, or the department.
2. **Manager hierarchy:** reporting lines, shown only as "Manager Group 001" and so on.
3. **Synthetic proxy:** location combined with role, such as "Bengaluru — Sales".
4. **Organization:** one cohort for everyone.

A grouping is offered only when it has at least one cohort of 5 or more. In every grouping, smaller
teams roll into "Other Teams (Aggregated)", which is itself withheld if it is still under 5.

## Deploy to Vercel (free Hobby tier)

1. On vercel.com, choose **Add New → Project** and import `MrunmayiRao/orbit-capstone`.
2. Keep the detected Next.js settings, and click **Deploy**.

No environment variables or server functions are needed: the page is fully static.

## Where things live

| File | Purpose |
| --- | --- |
| `workers/analytics.worker.ts` | Runs parsing, scoring and model training off the UI thread; only cohort results reach the page |
| `lib/fileReader.ts` | CSV/XLSX reading in the browser (SheetJS + a Python-compatible CSV parser) |
| `lib/retentionEngine.ts` | Port of `data_engine.py` and the app analytics: header detection, synonym mapping, inference, features, cohort discovery, dual-mode scoring, math receipts, k-anonymity rollups, drivers, trendline, simulator |
| `lib/riskModel.ts` | Random Forest (150 trees, depth 8, balanced classes) with out-of-bag scoring, log-odds calibration and feature importances |
| `lib/rulebook.ts` | Rulebook v1.1 constants: thresholds, RAG tiers, the 15 Stay-Interview prompts |
| `components/` | UI: sidebar, HRBP view, Team Manager view, charts, prompt cards |
