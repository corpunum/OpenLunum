import { computeMean, computePercentile, DEFAULT_CONVENTIONS } from './statistical-conventions.js';
import { seededRandom } from './seeded-random.js';

export interface RankedQuery {
  ranking: readonly string[];
  /** All judged documents, including relevant documents absent from the ranking. */
  relevance: ReadonlyMap<string, number>;
}

export interface PairedRankings {
  systemA: readonly string[];
  systemB: readonly string[];
  relevance: ReadonlyMap<string, number>;
}

function checkCutoff(k: number): void {
  if (!Number.isSafeInteger(k) || k < 0) throw new RangeError('Expected a nonnegative integer cutoff');
}

/** Positive grades are relevant. Unjudged and repeated IDs consume a rank and
 * earn zero gain. Scores are in the supplied rank order; equal ideal grades
 * have equal gain even when the cutoff splits the tie.
 */
export function scoreRanking({ ranking, relevance }: RankedQuery, k: number) {
  checkCutoff(k);
  const grades = [...relevance.values()];
  if (grades.some(g => !Number.isFinite(g) || g < 0)) throw new RangeError('Expected finite nonnegative relevance');
  const ideal = grades.filter(g => g > 0).sort((a, b) => b - a);
  const maxGrade = ideal[0] ?? 0;
  // Divide (2^g - 1) by (2^maxGrade - 1) before summing both DCGs.
  function gain(g: number): number {
    if (!g) return 0;
    return Math.exp((g - maxGrade) * Math.LN2) * (-Math.expm1(-g * Math.LN2) / -Math.expm1(-maxGrade * Math.LN2));
  }
  const seen = new Set<string>();
  let hits = 0;
  let hitsAtK = 0;
  let reciprocalRank = 0;
  let precisionSum = 0;
  let dcg = 0;
  for (const [i, id] of ranking.entries()) {
    const grade = relevance.get(id) ?? 0;
    if (grade === 0 || seen.has(id)) continue;
    seen.add(id);
    hits++;
    if (hits === 1) reciprocalRank = 1 / (i + 1);
    precisionSum += hits / (i + 1);
    if (i < k) {
      hitsAtK++;
      dcg += gain(grade) / Math.log2(i + 2);
    }
  }
  const idcg = ideal.slice(0, k).reduce((sum, g, i) => sum + gain(g) / Math.log2(i + 2), 0);
  return {
    recallAtK: ideal.length ? hitsAtK / ideal.length : 0,
    reciprocalRank,
    averagePrecision: ideal.length ? precisionSum / ideal.length : 0,
    ndcgAtK: idcg ? Math.min(1, dcg / idcg) : 0,
  };
}

/** Macro-average over queries. A query with no relevant documents contributes zero. */
export function evaluateRetrieval(queries: readonly RankedQuery[], k: number) {
  checkCutoff(k);
  const scores = queries.map(q => scoreRanking(q, k));
  return {
    recallAtK: computeMean(scores.map(s => s.recallAtK)),
    mrr: computeMean(scores.map(s => s.reciprocalRank)),
    map: computeMean(scores.map(s => s.averagePrecision)),
    ndcgAtK: computeMean(scores.map(s => s.ndcgAtK)),
  };
}

function pairedDeltas(a: readonly number[], b: readonly number[]): number[] {
  if (a.length !== b.length) throw new RangeError('Provide one score per system for each query');
  return a.map((v, i) => {
    const w = b[i]!;
    if (!(v >= 0 && v <= 1 && w >= 0 && w <= 1)) throw new RangeError('Retrieval scores must lie in [0,1]');
    return v - w;
  });
}

// Every binary64 score in [0,1] is an integer multiple of 2^-1074. Count ties
// in the permutation distribution exactly, including differences below one ulp.
function ticks(value: number, view: DataView): bigint {
  view.setFloat64(0, Math.abs(value));
  const bits = view.getBigUint64(0);
  const exponent = bits >> 52n;
  if (exponent === 0n) return bits;
  const mantissa = (1n << 52n) | (bits & ((1n << 52n) - 1n));
  return mantissa << (exponent - 1n);
}

function signedSums(values: readonly bigint[]): bigint[] {
  let sums = [0n];
  for (const v of values) {
    const next = new Array<bigint>(2 * sums.length);
    sums.forEach((s, i) => {
      next[2 * i] = s - v;
      next[2 * i + 1] = s + v;
    });
    sums = next;
  }
  return sums;
}

function lowerBound(sorted: readonly bigint[], target: bigint): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (sorted[mid]! < target) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Exact two-sided randomization test of the paired mean A-B under within-query
 * exchangeability. Zero differences cancel from numerator and denominator.
 * Meet in the middle needs O(2^(m/2)) space for m nonzero pairs.
 */
export function exactPairedPermutationTest(a: readonly number[], b: readonly number[]) {
  const deltas = pairedDeltas(a, b);
  const view = new DataView(new ArrayBuffer(8));
  const diffs = a.map((v, i) => ticks(v, view) - ticks(b[i]!, view)).filter(v => v !== 0n);
  if (diffs.length > 40) throw new RangeError('Exact test supports up to 40 nonzero pairs');
  const observed = diffs.reduce((sum, v) => sum + v, 0n);
  const threshold = observed < 0n ? -observed : observed;
  const totalAssignments = 2 ** diffs.length;
  let extremeAssignments = totalAssignments;
  if (threshold !== 0n) {
    const half = Math.floor(diffs.length / 2);
    const right = signedSums(diffs.slice(half)).sort((x, y) => x < y ? -1 : x > y ? 1 : 0);
    let upperTail = 0;
    for (const left of signedSums(diffs.slice(0, half))) {
      upperTail += right.length - lowerBound(right, threshold - left);
    }
    extremeAssignments = 2 * upperTail;
  }
  return { meanDelta: computeMean(deltas), totalAssignments, extremeAssignments, pValue: extremeAssignments / totalAssignments };
}

export interface BootstrapOptions {
  seed: number;
  resamples?: number;
  confidence?: number;
}

/** Paired percentile interval on the mean score difference A-B. Endpoints use
 * the eval package's nearest-rank convention. Empty input gives [0,0].
 */
export function pairedBootstrapInterval(a: readonly number[], b: readonly number[], options: BootstrapOptions) {
  const deltas = pairedDeltas(a, b);
  const resamples = options.resamples ?? 10_000;
  const confidence = options.confidence ?? DEFAULT_CONVENTIONS.confidence.level;
  if (!Number.isSafeInteger(resamples) || resamples <= 0) throw new RangeError('Expected a positive resample count');
  if (!(confidence > 0 && confidence < 1)) throw new RangeError('Expected confidence in (0,1)');
  const random = seededRandom(options.seed);
  const samples = deltas.length ? Array.from({ length: resamples }, () => {
    let sum = 0;
    for (let i = 0; i < deltas.length; i++) sum += deltas[Math.floor(random() * deltas.length)]!;
    return sum / deltas.length;
  }).sort((x, y) => x - y) : [];
  const tail = 50 * (1 - confidence);
  return {
    meanDelta: computeMean(deltas),
    lower: computePercentile(samples, tail),
    upper: computePercentile(samples, 100 - tail),
    sufficientForCI: deltas.length >= DEFAULT_CONVENTIONS.confidence.minSamples,
  };
}

export function compareRetrievalSystems(
  queries: readonly PairedRankings[], k: number, metric: 'recallAtK' | 'ndcgAtK', options: BootstrapOptions,
) {
  checkCutoff(k);
  const a: number[] = [];
  const b: number[] = [];
  for (const { systemA, systemB, relevance } of queries) {
    a.push(scoreRanking({ ranking: systemA, relevance }, k)[metric]);
    b.push(scoreRanking({ ranking: systemB, relevance }, k)[metric]);
  }
  return { permutation: exactPairedPermutationTest(a, b), bootstrap: pairedBootstrapInterval(a, b, options) };
}
