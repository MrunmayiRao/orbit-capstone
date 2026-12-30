// Random Forest risk model, run entirely in the browser.
//
// Mirrors the prototype's scikit-learn setup: 150 trees, max depth 8, sqrt(features) per split,
// class_weight="balanced", median imputation for numbers and one-hot encoding for categories.
// Splits are searched on up to 64 quantile bins per feature, which keeps training fast in a browser.
//
// class_weight="balanced" trains as if half of all employees leave, so raw outputs run far above
// actual attrition. One constant shift in log-odds makes the average prediction equal the
// attrition rate in the training data; ranking is unchanged.
//
// Rows used in training are scored out-of-bag (only by trees that never saw them), so the model
// does not simply remember that an active employee stayed.

export type ModelRow = Record<string, unknown>;

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function toNumber(v: unknown): number {
  return typeof v === "number" ? v : v === null || v === undefined || v === "" ? NaN : Number(v);
}

function median(values: number[]): number {
  const v = values.filter((x) => !Number.isNaN(x)).sort((a, b) => a - b);
  if (!v.length) return NaN;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

const logit = (p: number) => {
  const q = Math.min(Math.max(p, 1e-6), 1 - 1e-6);
  return Math.log(q / (1 - q));
};
const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));

interface Tree {
  feature: Int32Array; // -1 marks a leaf
  threshold: Float64Array;
  left: Int32Array;
  right: Int32Array;
  value: Float64Array; // probability of leaving at a leaf
}

const N_TREES = 150;
const MAX_DEPTH = 8;
const MAX_BINS = 64;

class Preprocessor {
  private medians: number[] = [];
  private categories: string[][] = [];

  constructor(
    private numeric: string[],
    private categorical: string[],
  ) {}

  private cat(row: ModelRow, c: string): string {
    const v = row[c];
    return v === null || v === undefined || (typeof v === "number" && Number.isNaN(v)) ? "Unknown" : String(v);
  }

  fit(rows: ModelRow[]): void {
    // keep_empty_features=True: an all-missing column is imputed with 0
    this.medians = this.numeric.map((c) => {
      const m = median(rows.map((r) => toNumber(r[c])));
      return Number.isNaN(m) ? 0 : m;
    });
    this.categories = this.categorical.map((c) => Array.from(new Set(rows.map((r) => this.cat(r, c)))).sort());
  }

  /** Source feature of each encoded column (one-hot columns map back to their category field). */
  get columnSources(): string[] {
    return [...this.numeric, ...this.categorical.flatMap((c, k) => this.categories[k].map(() => c))];
  }

  get width(): number {
    return this.numeric.length + this.categories.reduce((s, c) => s + c.length, 0);
  }

  transform(rows: ModelRow[]): Float64Array {
    const p = this.width;
    const x = new Float64Array(rows.length * p);
    rows.forEach((r, i) => {
      let j = 0;
      this.numeric.forEach((c, k) => {
        const v = toNumber(r[c]);
        x[i * p + j++] = Number.isNaN(v) ? this.medians[k] : v;
      });
      this.categorical.forEach((c, k) => {
        const cats = this.categories[k];
        const at = cats.indexOf(this.cat(r, c)); // unknown categories encode as all zeros
        if (at >= 0) x[i * p + j + at] = 1;
        j += cats.length;
      });
    });
    return x;
  }
}

function buildEdges(column: Float64Array): Float64Array {
  const sorted = Float64Array.from(column).sort();
  const unique: number[] = [];
  for (const v of sorted) if (!unique.length || unique[unique.length - 1] !== v) unique.push(v);
  if (unique.length <= 1) return new Float64Array(0);
  if (unique.length <= MAX_BINS) {
    const out = new Float64Array(unique.length - 1);
    for (let i = 0; i < out.length; i++) out[i] = (unique[i] + unique[i + 1]) / 2;
    return out;
  }
  const picks: number[] = [];
  for (let q = 1; q < MAX_BINS; q++) {
    const v = sorted[Math.floor((q / MAX_BINS) * (sorted.length - 1))];
    if (v < unique[unique.length - 1] && (!picks.length || picks[picks.length - 1] !== v)) picks.push(v);
  }
  return Float64Array.from(picks);
}

function binOf(edges: Float64Array, v: number): number {
  let lo = 0;
  let hi = edges.length; // first edge with v <= edge
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (v <= edges[mid]) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function growTree(
  bins: Uint8Array,
  edges: Float64Array[],
  p: number,
  y: Uint8Array,
  weight: Float64Array, // bootstrap count x class weight; 0 = out of bag
  rand: () => number,
  importance: Float64Array, // receives this tree's weighted Gini decrease per column
): Tree {
  const feature: number[] = [];
  const threshold: number[] = [];
  const left: number[] = [];
  const right: number[] = [];
  const value: number[] = [];
  const mtry = Math.max(1, Math.floor(Math.sqrt(p)));
  const h0 = new Float64Array(MAX_BINS);
  const h1 = new Float64Array(MAX_BINS);

  const rows: number[] = [];
  for (let i = 0; i < weight.length; i++) if (weight[i] > 0) rows.push(i);

  const newNode = () => {
    feature.push(-1);
    threshold.push(0);
    left.push(-1);
    right.push(-1);
    value.push(0);
    return feature.length - 1;
  };

  const stack: { node: number; idx: number[]; depth: number }[] = [{ node: newNode(), idx: rows, depth: 0 }];
  while (stack.length) {
    const { node, idx, depth } = stack.pop()!;
    let w0 = 0;
    let w1 = 0;
    for (const i of idx) {
      if (y[i]) w1 += weight[i];
      else w0 += weight[i];
    }
    const total = w0 + w1;
    value[node] = total > 0 ? w1 / total : 0;
    if (depth >= MAX_DEPTH || w0 === 0 || w1 === 0 || idx.length < 2) continue;

    // Draw features at random; look past mtry only while no usable split has been found.
    const order = Array.from({ length: p }, (_, k) => k);
    for (let k = p - 1; k > 0; k--) {
      const r = Math.floor(rand() * (k + 1));
      [order[k], order[r]] = [order[r], order[k]];
    }
    let bestScore = Infinity;
    let bestF = -1;
    let bestB = -1;
    for (let t = 0; t < p; t++) {
      if (t >= mtry && bestF >= 0) break;
      const f = order[t];
      const nb = edges[f].length + 1;
      if (nb < 2) continue;
      h0.fill(0, 0, nb);
      h1.fill(0, 0, nb);
      for (const i of idx) {
        const b = bins[i * p + f];
        if (y[i]) h1[b] += weight[i];
        else h0[b] += weight[i];
      }
      let l0 = 0;
      let l1 = 0;
      for (let b = 0; b < nb - 1; b++) {
        l0 += h0[b];
        l1 += h1[b];
        const wl = l0 + l1;
        const wr = total - wl;
        if (wl <= 0 || wr <= 0) continue;
        const r0 = w0 - l0;
        const r1 = w1 - l1;
        // weighted Gini impurity of the two children (lower is better)
        const score = wl - (l0 * l0 + l1 * l1) / wl + (wr - (r0 * r0 + r1 * r1) / wr);
        if (score < bestScore - 1e-12) {
          bestScore = score;
          bestF = f;
          bestB = b;
        }
      }
    }
    if (bestF < 0) continue;
    importance[bestF] += total - (w0 * w0 + w1 * w1) / total - bestScore;
    const li: number[] = [];
    const ri: number[] = [];
    for (const i of idx) (bins[i * p + bestF] <= bestB ? li : ri).push(i);
    if (!li.length || !ri.length) continue;
    feature[node] = bestF;
    threshold[node] = edges[bestF][bestB];
    const l = newNode();
    const r = newNode();
    left[node] = l;
    right[node] = r;
    stack.push({ node: l, idx: li, depth: depth + 1 }, { node: r, idx: ri, depth: depth + 1 });
  }
  return {
    feature: Int32Array.from(feature),
    threshold: Float64Array.from(threshold),
    left: Int32Array.from(left),
    right: Int32Array.from(right),
    value: Float64Array.from(value),
  };
}

function predictTree(t: Tree, x: Float64Array, offset: number): number {
  let n = 0;
  while (t.feature[n] >= 0) n = x[offset + t.feature[n]] <= t.threshold[n] ? t.left[n] : t.right[n];
  return t.value[n];
}

export class RiskModel {
  private prep: Preprocessor;
  private trees: Tree[] = [];
  private unseen: Uint8Array; // [row * N_TREES + tree] = 1 when that tree never saw the row
  private p: number;
  private shift = 0;
  readonly trainSize: number;
  /** Normalized impurity-based importance per source feature, summing to 1. */
  readonly importance: Record<string, number> = {};

  constructor(train: ModelRow[], numeric: string[], categorical: string[], labelKey = "attrition_flag") {
    this.prep = new Preprocessor(numeric, categorical);
    this.prep.fit(train);
    const x = this.prep.transform(train);
    const p = (this.p = this.prep.width);
    const n = (this.trainSize = train.length);
    const y = Uint8Array.from(train, (r) => (toNumber(r[labelKey]) === 1 ? 1 : 0));

    const edges: Float64Array[] = [];
    const bins = new Uint8Array(n * p);
    for (let f = 0; f < p; f++) {
      const col = new Float64Array(n);
      for (let i = 0; i < n; i++) col[i] = x[i * p + f];
      const e = buildEdges(col);
      edges.push(e);
      for (let i = 0; i < n; i++) bins[i * p + f] = binOf(e, col[i]);
    }

    const pos = y.reduce((s, v) => s + v, 0);
    const classWeight = [n / (2 * Math.max(n - pos, 1)), n / (2 * Math.max(pos, 1))];
    const rand = mulberry32(42);
    this.unseen = new Uint8Array(n * N_TREES).fill(1);
    const counts = new Float64Array(n);
    const weight = new Float64Array(n);
    const columnImportance = new Float64Array(p);
    const treeImportance = new Float64Array(p);
    for (let t = 0; t < N_TREES; t++) {
      counts.fill(0);
      for (let k = 0; k < n; k++) counts[Math.floor(rand() * n)] += 1;
      for (let i = 0; i < n; i++) {
        weight[i] = counts[i] * classWeight[y[i]];
        if (counts[i] > 0) this.unseen[i * N_TREES + t] = 0;
      }
      treeImportance.fill(0);
      this.trees.push(growTree(bins, edges, p, y, weight, rand, treeImportance));
      // As in scikit-learn: normalize each tree, average over trees, normalize again
      const sum = treeImportance.reduce((a, v) => a + v, 0);
      if (sum > 0) for (let f = 0; f < p; f++) columnImportance[f] += treeImportance[f] / sum;
    }
    const total = columnImportance.reduce((a, v) => a + v, 0);
    this.prep.columnSources.forEach((src, f) => {
      this.importance[src] = (this.importance[src] ?? 0) + (total > 0 ? columnImportance[f] / total : 0);
    });

    const raw = this.raw(x, n, Array.from({ length: n }, (_, i) => i));
    this.shift = RiskModel.solveShift(raw, n ? pos / n : 0);
  }

  private raw(x: Float64Array, rows: number, positions: number[] | null): Float64Array {
    const out = new Float64Array(rows);
    const T = this.trees.length;
    for (let i = 0; i < rows; i++) {
      let all = 0;
      let oob = 0;
      let votes = 0;
      const pos = positions ? positions[i] : -1;
      for (let t = 0; t < T; t++) {
        const v = predictTree(this.trees[t], x, i * this.p);
        all += v;
        if (pos >= 0 && this.unseen[pos * T + t]) {
          oob += v;
          votes++;
        }
      }
      out[i] = votes > 0 ? oob / votes : all / T;
    }
    return out;
  }

  private static solveShift(raw: Float64Array, target: number): number {
    const z = Array.from(raw, logit);
    let lo = -15;
    let hi = 15;
    for (let k = 0; k < 60; k++) {
      const mid = (lo + hi) / 2;
      const mean = z.reduce((s, v) => s + sigmoid(v + mid), 0) / Math.max(z.length, 1);
      if (mean > target) hi = mid;
      else lo = mid;
    }
    return (lo + hi) / 2;
  }

  /** Calibrated probabilities. Pass training positions to score trained rows out-of-bag. */
  score(rows: ModelRow[], trainingPositions: number[] | null): number[] {
    if (!rows.length) return [];
    const x = this.prep.transform(rows);
    const raw = this.raw(x, rows.length, trainingPositions);
    return Array.from(raw, (r) => sigmoid(logit(r) + this.shift));
  }
}
