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

### Recommended: patched SheetJS

The `xlsx` package on npm (0.18.5) is no longer updated and has a known high-severity advisory.
SheetJS publishes fixed builds on its own CDN; the app works with it unchanged:

```bash
npm install https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz
```

## Deploy to Vercel (free Hobby tier)

1. On vercel.com, choose **Add New → Project** and import `MrunmayiRao/orbit-capstone`.
2. Keep the detected Next.js settings, and click **Deploy**.

No environment variables or server functions are needed: the page is fully static.

## Where things live

| File | Purpose |
| --- | --- |
| `lib/fileReader.ts` | CSV/XLSX reading in the browser (SheetJS + a Python-compatible CSV parser) |
| `lib/retentionEngine.ts` | Port of `data_engine.py` and the app analytics: header detection, synonym mapping, inference, features, k-anonymity rollups, drivers, trendline, simulator |
| `lib/riskModel.ts` | Random Forest (150 trees, depth 8, balanced classes) with out-of-bag scoring and log-odds calibration |
| `lib/rulebook.ts` | Rulebook v1.1 constants: thresholds, RAG tiers, the 15 Stay-Interview prompts |
| `components/` | UI: sidebar, HRBP view, Team Manager view, charts, prompt cards |
