import { seededRandom } from './seeded-random.js';
import { computeMean, computePercentile } from './statistical-conventions.js';
import type { BootstrapOptions } from './retrieval-stats.js';

export interface PairedCluster {
  id: string | number;
  items: readonly { baseline: number; candidate: number }[];
}

interface Total {
  sum: number;
  size: number;
}

function finite(value: number): number {
  if (!Number.isFinite(value)) throw new RangeError('Expected finite scores and statistics');
  return value;
}

// Intercept-only Liang–Zeger sandwich with the G/(G-1) small-sample correction.
function estimate(groups: readonly Total[]) {
  let sum = 0;
  let n = 0;
  for (const group of groups) {
    sum += group.sum;
    n += group.size;
  }
  const mean = finite(sum / n);
  let meat = 0;
  for (const group of groups) meat += (group.sum - group.size * mean) ** 2;
  const se = finite(Math.sqrt(meat * groups.length / (groups.length - 1)) / n);
  return { mean, se, n, sum };
}

// One-way random effects ANOVA with unequal group sizes. Truncate negative
// variance components at zero. Singletons alone give no design inflation.
function dependence(groups: readonly (Total & { values: number[] })[], mean: number, n: number) {
  let between = 0;
  let within = 0;
  let sizeSquares = 0;
  for (const { sum, size, values } of groups) {
    const center = sum / size;
    between += size * (center - mean) ** 2;
    for (const value of values) within += (value - center) ** 2;
    sizeSquares += size ** 2;
  }
  const g = groups.length;
  const weightedSize = sizeSquares / n;
  const msWithin = n === g ? 0 : finite(within / (n - g));
  const adjustedSize = (n - weightedSize) / (g - 1);
  const component = Math.max(0, finite((between / (g - 1) - msWithin) / adjustedSize));
  const icc = n === g || component === 0 ? 0 : component / finite(component + msWithin);
  return { icc, effectiveSampleSize: n / (1 + (weightedSize - 1) * icc) };
}

// Integrate the normal density using the series for Phi(x) - 1/2
// = phi(x) * (x + x^3/3 + x^5/15 + ...). Only used for BCa endpoints.
function normalCdf(x: number): number {
  if (Math.abs(x) >= 8.3) return x < 0 ? 0 : 1;
  let term = x;
  let sum = x;
  for (let k = 3; k < 401; k += 2) {
    term *= x * x / k;
    if (sum + term === sum) break;
    sum += term;
  }
  return Math.max(0, Math.min(1, 0.5 + sum * Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI)));
}

function normalQuantile(p: number): number {
  let lo = -8.3;
  let hi = 8.3;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (normalCdf(mid) < p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

function bcaLevels(samples: number[], mean: number, jackknife: number[], tail: number) {
  let rank = 0;
  for (const sample of samples) rank += sample < mean ? 1 : sample === mean ? 0.5 : 0;
  const bias = normalQuantile(Math.max(0.5, Math.min(samples.length - 0.5, rank)) / samples.length);
  const center = computeMean(jackknife);
  const deviations = jackknife.map(value => center - value);
  const norm = Math.sqrt(deviations.reduce((sum, d) => sum + d * d, 0));
  const acceleration = norm === 0 ? 0 : deviations.reduce((sum, d) => sum + (d / norm) ** 3, 0) / 6;
  const z = normalQuantile(tail);
  function adjust(x: number) {
    const denominator = 1 - acceleration * x;
    if (denominator <= 0) return x < 0 ? 0 : 1;
    return normalCdf(bias + x / denominator);
  }
  return [adjust(bias + z), adjust(bias - z)] as const;
}

/**
 * Item-weighted candidate minus baseline. Draw G independent cluster copies,
 * then draw each copy's original number of pairs independently with replacement.
 * ICC is estimated on paired differences. When neither component varies
 * or all groups are singletons, use zero ICC and the full item count.
 * BCa deletes whole clusters. Studentization omits zero-SE draws and returns
 * null when the observed SE is zero or no usable draws remain.
 */
export function hierarchicalBootstrap(clusters: readonly PairedCluster[], options: BootstrapOptions) {
  const { seed, resamples = 10_000, confidence = 0.95 } = options;
  const random = seededRandom(seed);
  if (!Number.isSafeInteger(resamples) || resamples < 2) throw new RangeError('Expected at least two resamples');
  if (!Number.isFinite(confidence) || confidence <= 0 || confidence >= 1) throw new RangeError('Invalid confidence');
  if (!Array.isArray(clusters) || clusters.length < 2) throw new RangeError('Expected at least two clusters');

  const ids = new Set<PairedCluster['id']>();
  // Shift by the first pair to keep a constant effect exactly constant.
  const first = clusters[0]?.items?.[0];
  if (!first) throw new RangeError('Expected nonempty paired items');
  const origin = finite(finite(first.candidate) - finite(first.baseline));
  const groups = Array.from(clusters, ({ id, items }: PairedCluster) => {
    const validId = typeof id === 'string' ? id.trim().length > 0 : Number.isFinite(id);
    if (!validId || ids.has(id)) {
      throw new RangeError('Expected distinct nonempty cluster IDs');
    }
    ids.add(id);
    if (!Array.isArray(items) || !items.length) throw new RangeError('Expected nonempty paired items');
    let sum = 0;
    const values = Array.from(items, ({ baseline, candidate }) => {
      const delta = finite(finite(candidate) - finite(baseline));
      const value = finite(delta - origin);
      sum += value;
      return value;
    });
    return { sum, size: values.length, values };
  });
  const { mean, se, n, sum } = estimate(groups);
  const jackknife = groups.map(group => (sum - group.sum) / (n - group.size));
  const samples: number[] = [];
  const pivots: number[] = [];
  const copies = groups.map(() => ({ sum: 0, size: 0 }));
  for (let b = 0; b < resamples; b++) {
    for (const copy of copies) {
      const { values, size } = groups[Math.floor(random() * groups.length)]!;
      copy.size = size;
      copy.sum = 0;
      for (let j = 0; j < size; j++) copy.sum += values[Math.floor(random() * size)]!;
    }
    const draw = estimate(copies);
    samples.push(draw.mean);
    if (draw.se > 0) pivots.push(finite((draw.mean - mean) / draw.se));
  }
  samples.sort((a, b) => a - b);
  pivots.sort((a, b) => a - b);
  const tail = (1 - confidence) / 2;
  const meanDelta = finite(origin + mean);
  const endpoint = (p: number) => finite(origin + computePercentile(samples, 100 * p));
  const inverted = (p: number) => finite(meanDelta - se * computePercentile(pivots, 100 * p));
  const [low, high] = bcaLevels(samples, mean, jackknife, tail);
  return {
    meanDelta, standardError: se, ...dependence(groups, mean, n),
    percentile: { lower: endpoint(tail), upper: endpoint(1 - tail) },
    bca: { lower: endpoint(low), upper: endpoint(high) },
    studentized: se > 0 && pivots.length > 0 ? { lower: inverted(1 - tail), upper: inverted(tail) } : null,
    studentizedResamples: pivots.length,
  };
}

function adjust(pValues: readonly number[], alpha: number, method: 'holm' | 'bh' | 'by') {
  if (!Array.isArray(pValues) || !pValues.length) throw new RangeError('Expected a nonempty family');
  if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) throw new RangeError('Invalid alpha');
  const ranked = Array.from(pValues, (p, index) => {
    if (!Number.isFinite(p) || p < 0 || p > 1) throw new RangeError('Invalid p-value');
    return { p, index };
  }).sort((a, b) => a.p - b.p);
  const m = ranked.length;
  let factor = 1;
  if (method === 'by') for (let i = 2; i <= m; i++) factor += 1 / i;
  const qValues = new Array<number>(m);
  const holm = method === 'holm';
  let running = holm ? 0 : 1;
  for (let step = 0; step < m; step++) {
    const i = holm ? step : m - step - 1;
    const { p, index } = ranked[i]!;
    running = holm ? Math.min(1, Math.max(running, p * (m - i)))
      : Math.min(running, p * (m / (i + 1)) * factor);
    qValues[index] = running;
  }
  return { qValues, rejected: qValues.flatMap((q, i) => q <= alpha ? [i] : []) };
}

/** Step-down FWER control. All methods return zero-based indices in input order. */
export function holmBonferroni(pValues: readonly number[], alpha = 0.05) {
  return adjust(pValues, alpha, 'holm');
}

/** Step-up FDR control under independence or PRDS. */
export function benjaminiHochberg(pValues: readonly number[], alpha = 0.05) {
  return adjust(pValues, alpha, 'bh');
}

/** Harmonic-scaled FDR control under arbitrary dependence. */
export function benjaminiYekutieli(pValues: readonly number[], alpha = 0.05) {
  return adjust(pValues, alpha, 'by');
}
