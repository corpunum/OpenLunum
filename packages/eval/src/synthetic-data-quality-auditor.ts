/**
 * Deterministic, offline diagnostics. Entropies and divergences are in nats.
 * The embedding, text and mixture scores are proxies. Thresholds are policy
 * choices and should be calibrated on held-out data before use as gates.
 */
import { randomProjection } from './embedding-geometry.js';
import { jensenShannonDivergence, klDivergence, renyiEntropy, shannonEntropy } from './info-theory.js';
import { seededRandom } from './seeded-random.js';

type Vector = readonly number[];
type Matrix = readonly Vector[];
type Documents = readonly (readonly string[])[];
/** One document per row. Strings are split on whitespace, with case and punctuation retained.
 * Pass token arrays for an exact external tokenizer, including languages without spaces. */
export type Corpus = readonly (string | readonly string[])[];

function finite(value: number): number {
  if (!Number.isFinite(value)) throw new RangeError('Expected finite numbers and arithmetic');
  return value;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive integer`);
  return value;
}

function fraction(value: number): number {
  if (!(value >= 0 && value <= 1)) throw new RangeError('Expected a fraction in [0, 1]');
  return value;
}

function unitInterval(value: number) {
  return Math.min(1, Math.max(0, value));
}

// Neumaier summation, also for signed inner products.
function sum(values: Vector, factors?: Vector): number {
  let total = 0, correction = 0;
  for (let i = 0; i < values.length; i++) {
    const x = factors ? values[i]! * factors[i]! : values[i]!;
    const next = total + x;
    correction += Math.abs(total) >= Math.abs(x) ? (total - next) + x : (x - next) + total;
    total = next;
  }
  return finite(total + correction);
}

function dot(x: Vector, y: Vector): number {
  return sum(x, y);
}

function matrixScale(a: Matrix): number {
  if (!a[0]?.length) throw new RangeError('Expected a nonempty matrix');
  let scale = 0;
  for (const row of a) {
    if (row.length !== a[0].length) throw new RangeError('Ragged matrix');
    for (const x of row) scale = Math.max(scale, Math.abs(finite(x)));
  }
  return scale;
}

function tokenize(corpus: Corpus): Documents {
  let tokens = 0;
  const docs = corpus.map(doc => {
    const row = typeof doc === 'string' ? doc.match(/\S+/gu) ?? [] : doc;
    for (const token of row) {
      if (typeof token !== 'string' || !token.length) throw new RangeError('Expected nonempty string tokens');
    }
    tokens += row.length;
    return row;
  });
  if (!tokens) throw new RangeError('Corpus must contain tokens');
  return docs;
}

function frequencies(docs: Documents): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of docs) for (const token of row) counts.set(token, (counts.get(token) ?? 0) + 1);
  return counts;
}

// Spectral diversity ---------------------------------------------------------

/** Cyclic Jacobi diagonalization. Work on a scaled copy and choose the
 * smaller-magnitude root of the rotation equation to avoid cancellation. */
export function symmetricEigenvalues(matrix: Matrix): number[] {
  return jacobi(matrix).sort((x, y) => y - x);
}

// If supplied, basis starts as the identity and accumulates eigenvectors
// as rows, in the same (unsorted) order as the diagonal.
function jacobi(matrix: Matrix, basis?: number[][]): number[] {
  const scale = matrixScale(matrix) || 1;
  const n = matrix.length;
  if (matrix[0]!.length !== n) throw new RangeError('Expected a square matrix');
  const a = matrix.map((row, i) => row.map((x, j) => {
    if (x !== matrix[j]![i]) throw new RangeError('Expected a symmetric matrix');
    return x / scale;
  }));
  for (let sweep = 0; sweep < 100; sweep++) {
    let rotations = 0;
    for (let p = 0; p < n; p++) {
      const u = a[p]!;
      for (let q = p + 1; q < n; q++) {
        const v = a[q]!, off = u[q]!;
        if (Math.abs(off) <= 4 * Number.EPSILON * Math.sqrt(Math.abs(u[p]!)) * Math.sqrt(Math.abs(v[q]!))) continue;
        const halfGap = (v[q]! - u[p]!) / 2;
        const t = off / (halfGap + (Math.sign(halfGap) || 1) * Math.hypot(halfGap, off));
        const c = 1 / Math.hypot(1, t), s = t * c;
        u[p]! -= t * off;
        v[q]! += t * off;
        u[q] = v[p] = 0;
        for (let k = 0; k < n; k++) {
          if (basis) {
            const x = basis[p]![k]!, y = basis[q]![k]!;
            basis[p]![k] = c * x - s * y;
            basis[q]![k] = s * x + c * y;
          }
          if (k === p || k === q) continue;
          const x = u[k]!, y = v[k]!;
          a[k]![p] = u[k] = c * x - s * y;
          a[k]![q] = v[k] = s * x + c * y;
        }
        rotations++;
      }
    }
    if (!rotations) return a.map((row, i) => finite(row[i]! * scale));
  }
  throw new RangeError('Symmetric Jacobi eigensolver did not converge');
}

function centeredRows(rows: Matrix) {
  // Subtract a common origin before taking means, especially for nearly constant columns.
  const offsets = rows.map(row => row.map((x, j) => x - rows[0]![j]!));
  const means = rows[0]!.map((_, j) => sum(offsets.map(row => row[j]!)) / rows.length);
  return offsets.map(row => row.map((x, j) => x - means[j]!));
}

// A constant column contributes neither distance nor variance. Exclude its
// magnitude from the common scale so huge offsets cannot erase other axes.
function scaledVariation(rows: Matrix) {
  matrixScale(rows);
  const varying = rows[0]!.map((x, j) => rows.some(row => row[j] !== x));
  let max = 0;
  for (const row of rows) {
    for (let j = 0; j < row.length; j++) if (varying[j]) max = Math.max(max, Math.abs(row[j]!));
  }
  const scale = max === 0 ? 1 : 2 ** Math.min(1023, Math.floor(Math.log2(max)));
  return { scale, scaled: rows.map(row => row.map((x, j) => varying[j] ? x / scale : 0)) };
}

function normalized(values: Vector): number[] {
  const total = sum(values);
  return values.map(x => total ? x / total : 0);
}

function gramMatrix(vectors: Matrix) {
  const gram = vectors.map(() => Array<number>(vectors.length));
  vectors.forEach((v, i) => {
    for (let j = 0; j <= i; j++) gram[i]![j] = gram[j]![i] = dot(v, vectors[j]!);
  });
  return gram;
}

// A'A and AA' share the nonzero spectrum. Form only the smaller matrix.
// Gram formation squares the condition number. Refine the weak eigenspace
// by projecting the ORIGINAL vectors before forming its smaller Gram matrix.
function gramSpectrum(rows: Matrix): number[] {
  if (!rows.length) return [];
  const vectors = rows.length <= rows[0]!.length ? rows : rows[0]!.map((_, j) => rows.map(row => row[j]!));
  const basis = vectors.map((_, i) => vectors.map((_, j) => Number(i === j)));
  const values = jacobi(gramMatrix(vectors), basis);
  const largest = values.reduce((x, y) => Math.max(x, y), 0);
  if (!largest) return values;
  const cutoff = Math.sqrt(Number.EPSILON) * largest;
  const weak = basis.filter((_, i) => values[i]! <= cutoff);
  const spectrum = values.filter(x => x > cutoff);
  if (weak.length) {
    const projected = weak.map(axis => {
      const result = Array<number>(vectors[0]!.length).fill(0);
      axis.forEach((v, i) => {
        if (v !== 0) for (let j = 0; j < result.length; j++) result[j]! += v * vectors[i]![j]!;
      });
      return result;
    });
    const tolerance = (8 * Number.EPSILON * vectors.length) ** 2 * largest;
    for (const x of symmetricEigenvalues(gramMatrix(projected))) spectrum.push(x > tolerance ? x : 0);
  }
  return normalized(spectrum.sort((a, b) => b - a));
}

function entropyRank(spectrum: Vector) {
  const rank = spectrum.filter(x => x > 0).length;
  if (!rank || spectrum[0] === spectrum[rank - 1]) return rank;
  return Math.min(rank, Math.exp(shannonEntropy(spectrum)));
}

/** Roy–Vetterli uses normalized singular values of A. The entropy rank
 * of its Gram matrix instead uses normalized squared singular values.
 * With center=true, the latter is the covariance entropy rank. Cosine
 * similarities always use original directions, omitting zero rows, whose
 * cosine is undefined. Empty spectra have rank/score 0 by convention. */
export function spectralDiversity(embeddings: Matrix, center = false) {
  const scale = center ? 1 : matrixScale(embeddings) || 1;
  const rows = center ? centeredRows(scaledVariation(embeddings).scaled) : embeddings.map(row => row.map(x => x / scale));
  const spectrum = gramSpectrum(rows);
  const singularSpectrum = normalized(spectrum.map(Math.sqrt));
  const directions: number[][] = [];
  for (const row of embeddings) {
    const max = row.reduce((s, x) => Math.max(s, Math.abs(x)), 0);
    if (!max) continue;
    const scaled = row.map(x => x / max);
    const length = Math.sqrt(dot(scaled, scaled));
    directions.push(scaled.map(x => x / length));
  }
  const last = spectrum.at(-1)!;
  return {
    spectrum, singularSpectrum, rank: spectrum.filter(x => x > 0).length,
    effectiveRank: entropyRank(singularSpectrum), gramEffectiveRank: entropyRank(spectrum),
    stableRank: spectrum[0] ? Math.min(spectrum.length, 1 / spectrum[0]) : 0,
    conditionNumber: last ? Math.sqrt(spectrum[0]! / last) : Infinity,
    vendiScore: entropyRank(gramSpectrum(directions)), zeroRows: rows.length - directions.length,
  };
}

// Distributional fidelity and coverage --------------------------------------

export interface FrontierOptions {
  /** Positive exponent scale, default 5. */
  c?: number;
  /** Number of equally spaced interior samples, default 255. */
  curvePoints?: number;
}

export interface MauveOptions extends FrontierOptions {
  /** Upper bound on bins. Defaults to ceil(sqrt(n + m)), capped at 128. */
  clusters?: number;
  /** Neighbors per ball, default 5. Clamped to available neighbors on each side. */
  k?: number;
  /** Optional shared Gaussian projection for quantization only. */
  projectionDim?: number;
  seed?: number;
  maxIterations?: number;
}

// Twice the integral of the skew JS divergence (Pillutla et al., 2023,
// Property 18). Expand the logarithmic term near equality to avoid cancellation.
function frontierIntegral(p: Vector, q: Vector) {
  return unitInterval(sum(p.map((a, i) => {
    const b = q[i]!;
    if (a === b) return 0;
    const hi = Math.max(a, b);
    const lo = Math.min(a, b);
    if (!lo) return hi / 2;
    const d = (hi - lo) / hi;
    if (d < 1e-3) return hi * d * d * (1 / 6 + d * (1 / 12 + d * (1 / 20 + d / 30)));
    const logRatio = d < 0.5 ? -Math.log1p(-d) : Math.log(hi) - Math.log(lo);
    return (hi + lo) / 2 - lo * logRatio / d;
  })));
}

/** Aligned probability masses. Each point gives KL(P || M), KL(Q || M) in
 * nats and their respective exp(-c KL) coordinates for M = λP + (1-λ)Q.
 * The trapezoids include the exact one-sided limits and the axis extensions
 * to (0,1) and (1,0), even for partially overlapping supports. */
export function mixtureDivergenceCurve(p: Vector, q: Vector, options: FrontierOptions = {}) {
  const { c = 5, curvePoints = 255 } = options;
  if (!Number.isFinite(c) || c <= 0) throw new RangeError('Expected positive finite MAUVE scale');
  positiveInteger(curvePoints, 'curvePoints');
  const jensenShannon = jensenShannonDivergence(p, q);
  let lastX = Math.exp(-c * klDivergence(p, q));
  let lastY = 1;
  let area = lastX;
  const curve = Array.from({ length: curvePoints }, (_, i) => {
    const lambda = (i + 1) / (curvePoints + 1);
    const mixture = p.map((a, j) => {
      const b = q[j]!;
      // Keep subnormal support positive at every interior mixture weight.
      return a === b ? a : Math.max(Number.MIN_VALUE, lambda * a + (1 - lambda) * b);
    });
    const klP = klDivergence(p, mixture);
    const klQ = klDivergence(q, mixture);
    const x = Math.exp(-c * klP);
    const y = Math.exp(-c * klQ);
    area += (x - lastX) * (y + lastY) / 2;
    lastX = x;
    lastY = y;
    return { lambda, klP, klQ, x, y };
  });
  area += (1 - lastX) * (lastY + Math.exp(-c * klDivergence(q, p))) / 2;
  return { curve, mauve: unitInterval(area), jensenShannon, frontierIntegral: frontierIntegral(p, q) };
}

function squaredDistance(a: Vector, b: Vector) {
  let total = 0;
  for (let j = 0; j < a.length; j++) total += (a[j]! - b[j]!) ** 2;
  return total;
}

function manifoldMetrics(real: Matrix, synthetic: Matrix, k: number) {
  // Reuse a single distance row. With the self-distance included, index k
  // is the kth other neighbor even when multiple rows coincide.
  function radii(points: Matrix) {
    const distances = new Float64Array(points.length);
    return points.map(a => {
      for (let j = 0; j < points.length; j++) distances[j] = squaredDistance(a, points[j]!);
      return distances.sort()[Math.min(k, points.length - 1)]!;
    });
  }
  const r = radii(real);
  const s = radii(synthetic);
  const hit = new Set<number>();
  let incidences = 0;
  let covered = 0;
  let recalled = 0;
  for (let i = 0; i < real.length; i++) {
    let ownBallHit = false;
    let inSyntheticBall = false;
    for (let j = 0; j < synthetic.length; j++) {
      const d = squaredDistance(real[i]!, synthetic[j]!);
      if (d <= r[i]!) {
        hit.add(j);
        ownBallHit = true;
        incidences++;
      }
      if (d <= s[j]!) inSyntheticBall = true;
    }
    if (ownBallHit) covered++;
    if (inSyntheticBall) recalled++;
  }
  return {
    precision: hit.size / synthetic.length,
    recall: recalled / real.length,
    density: incidences / (synthetic.length * Math.max(1, Math.min(k, real.length - 1))),
    coverage: covered / real.length,
  };
}

function quantizeClouds(real: Matrix, synthetic: Matrix, options: MauveOptions) {
  const { seed = 0, projectionDim, maxIterations = 100 } = options;
  const size = real.length + synthetic.length;
  const bins = options.clusters ?? Math.min(128, Math.ceil(Math.sqrt(size)));
  positiveInteger(bins, 'clusters');
  positiveInteger(maxIterations, 'maxIterations');
  const random = seededRandom(seed);
  const project = projectionDim === undefined ? undefined
    : randomProjection(real[0]!.length, projectionDim, 'gaussian', (seed ^ 0x9e3779b9) >>> 0);
  // A canonical pooled order makes the seeded partition independent of which
  // cloud came first, including its summation order for Lloyd updates.
  const rows = [...real, ...synthetic].map((x, i) => ({
    point: project ? project(x) : x, isReal: i < real.length, label: -1,
  })).sort((a, b) => {
    for (let i = 0; i < a.point.length; i++) {
      const delta = a.point[i]! - b.point[i]!;
      if (delta) return delta;
    }
    return 0;
  });

  // k-means++ samples each successive center in proportion to D².
  let centers: Vector[] = [rows[Math.floor(random() * size)]!.point];
  const nearest = new Array<number>(size).fill(Infinity);
  while (centers.length < bins) {
    const last = centers.at(-1)!;
    for (let i = 0; i < size; i++) {
      nearest[i] = Math.min(nearest[i]!, squaredDistance(rows[i]!.point, last));
    }
    const total = sum(nearest);
    if (!total) break;
    let ticket = random() * total;
    let chosen = 0;
    for (let i = 0; i < size; i++) {
      if (!nearest[i]) continue;
      chosen = i;
      ticket -= nearest[i]!;
      if (ticket < 0) break;
    }
    centers.push(rows[chosen]!.point);
  }

  for (let iteration = 0; ; iteration++) {
    const groups = centers.map(() => ({ points: [] as Vector[], realCount: 0 }));
    let changed = false;
    for (const row of rows) {
      let label = 0;
      let best = Infinity;
      for (let j = 0; j < centers.length; j++) {
        const d = squaredDistance(row.point, centers[j]!);
        if (d < best) {
          best = d;
          label = j;
        }
      }
      if (row.label !== label) changed = true;
      row.label = label;
      groups[label]!.points.push(row.point);
      if (row.isReal) groups[label]!.realCount++;
    }
    if (!changed || iteration === maxIterations) {
      const occupied = groups.filter(g => g.points.length);
      return {
        p: occupied.map(g => g.realCount / real.length),
        q: occupied.map(g => (g.points.length - g.realCount) / synthetic.length),
        quantizationIterations: iteration,
        quantizationConverged: !changed,
      };
    }
    centers = groups.map(({ points }, i) => points.length === 0 ? centers[i]!
      : centers[i]!.map((_, j) => sum(points.map(x => x[j]!)) / points.length));
  }
}

/** Seeded MAUVE proxy on pooled embeddings. Kynkäänniemi precision/recall
 * and Naeem density/coverage use closed Euclidean balls in the original space.
 * A singleton has radius zero and counts as one ball for density. Density
 * counts overlaps and can exceed one. Exact neighborhood search computes all
 * pair distances but stores only one row of distances at a time. */
export function mauveProxy(real: Matrix, synthetic: Matrix, options: MauveOptions = {}) {
  if (!real.length || !synthetic.length) throw new RangeError('Expected two nonempty clouds');
  const k = positiveInteger(options.k ?? 5, 'k');
  const { scaled } = scaledVariation([...real, ...synthetic]);
  const a = scaled.slice(0, real.length);
  const b = scaled.slice(real.length);
  const bins = quantizeClouds(a, b, options);
  return {
    ...bins,
    ...mixtureDivergenceCurve(bins.p, bins.q, options),
    ...manifoldMetrics(a, b, k),
  };
}

// Text diversity -------------------------------------------------------------

// Fixed-width LZW proxy, counting output codes per input token. Carry the
// dictionary across documents but flush at boundaries. No byte codec assumed.
function lzwRatio(docs: Documents): number {
  type Trie = Map<string, Trie>;
  const root: Trie = new Map();
  let codes = 0;
  let tokens = 0;
  for (const doc of docs) {
    let phrase = root;
    for (const token of doc) {
      tokens++;
      const next: Trie | undefined = phrase.get(token);
      if (next) {
        phrase = next;
      } else {
        phrase.set(token, new Map());
        if (phrase !== root) codes++;
        if (!root.has(token)) root.set(token, new Map());
        phrase = root.get(token)!;
      }
    }
    if (phrase !== root) codes++;
  }
  return codes / tokens;
}

/**
 * Macro leave-one-out BLEU for orders 1..4. Use the closest reference length
 * (shorter on ties), replace zero clipped counts with 0.1 and stop at the
 * hypothesis length. Ignore empty documents. A singleton has no comparisons
 * and scores zero. Distinct-n pools within-document n-grams (zero if absent).
 * Repetition pools occurrences beyond the first across all four orders.
 */
export function textDiversity(corpus: Corpus) {
  const input = tokenize(corpus);
  const docs = input.filter(d => d.length).sort((a, b) => a.length - b.length);
  const comparisons = docs.length > 1 ? docs.length : 0;
  const penalty = docs.map(({ length }, i) => {
    if (!comparisons) return 0;
    const shorter = docs[i - 1]?.length ?? -Infinity;
    const longer = docs[i + 1]?.length ?? Infinity;
    const closest = length - shorter <= longer - length ? shorter : longer;
    return Math.exp(Math.min(0, 1 - closest / length));
  });
  const logPrecision = docs.map(() => 0);
  const selfBleuByOrder: number[] = [];
  const distinct: number[] = [];
  let occurrences = 0;
  let unique = 0;
  for (let n = 1; n <= 4; n++) {
    // The top two counts per n-gram suffice to exclude any hypothesis in
    // constant time, including ties. JSON keys preserve token boundaries.
    const maxima = new Map<string, [number, number]>();
    let total = 0;
    const histograms = docs.map(doc => {
      const counts = new Map<string, number>();
      for (let i = n; i <= doc.length; i++) {
        const key = JSON.stringify(doc.slice(i - n, i));
        counts.set(key, (counts.get(key) ?? 0) + 1);
        total++;
      }
      for (const [key, count] of counts) {
        const [first, second] = maxima.get(key) ?? [0, 0];
        maxima.set(key, count >= first ? [count, first] : [first, Math.max(second, count)]);
      }
      return counts;
    });
    occurrences += total;
    unique += maxima.size;
    distinct.push(total ? maxima.size / total : 0);
    const scores = histograms.map((counts, i) => {
      const length = docs[i]!.length;
      if (length >= n) {
        let matched = 0;
        for (const [key, count] of counts) {
          const [first, second] = maxima.get(key)!;
          matched += Math.min(count, count === first ? second : first);
        }
        logPrecision[i] = logPrecision[i]! + Math.log((matched || 0.1) / (length - n + 1));
      }
      return penalty[i]! * Math.exp(logPrecision[i]! / Math.min(n, length));
    });
    selfBleuByOrder.push(sum(scores) / docs.length);
  }
  const compressionRatio = lzwRatio(input);
  return {
    selfBleu: selfBleuByOrder[3]!, selfBleuByOrder, comparisons, distinct,
    repetitionRate: (occurrences - unique) / occurrences,
    compressionRatio, redundancy: 1 - compressionRatio,
  };
}

// Zipf and power-law diagnostics ---------------------------------------------

// Both likelihood equations equate model and empirical mean log values.
// The model mean decreases strictly with alpha (derivative = -Var(log X)).
function solveExponent(target: number, lower: number, expectation: (alpha: number) => number) {
  let upper = 2;
  while (expectation(upper) > target) upper *= 2;
  for (let i = 0; i < 60; i++) {
    const mid = (lower + upper) / 2;
    if (mid === lower || mid === upper) break;
    if (expectation(mid) > target) lower = mid;
    else upper = mid;
  }
  return (lower + upper) / 2;
}

// E[log(X/xmin)] from the Hurwitz zeta sum and its negative derivative,
// scaled by xmin^alpha. Sum 32 terms, then use Euler-Maclaurin through B8.
function powerLawMeanLog(alpha: number, xmin: number): number {
  const start = xmin + 32;
  const logStart = Math.log1p(32 / xmin);
  let term = Math.exp(-alpha * logStart);
  const integral = term * start / (alpha - 1);
  let mass = integral + term / 2;
  let moment = mass * logStart + integral / (alpha - 1);
  let derivative = logStart;
  const coefficients = [1 / 12, -1 / 720, 1 / 30240, -1 / 1209600];
  for (let k = 1; k <= 7; k++) {
    const factor = alpha + k - 1;
    term *= factor / start;
    derivative -= 1 / factor;
    if (k % 2) {
      const correction = term * coefficients[(k - 1) / 2]!;
      mass += correction;
      moment += correction * derivative;
    }
  }
  for (let i = 31; i >= 0; i--) {
    const logX = Math.log1p(i / xmin);
    const weight = Math.exp(-alpha * logX);
    mass += weight;
    moment += weight * logX;
  }
  return moment / mass;
}

/**
 * Clauset-Shalizi-Newman discrete likelihood on x >= xmin, with a fixed
 * cutoff. Null if the tail is empty or all observations are at the cutoff.
 */
export function discretePowerLawMLE(observations: Vector, xmin = 1): number | null {
  positiveInteger(xmin, 'xmin');
  const logs: number[] = [];
  for (const x of observations) {
    positiveInteger(x, 'observation');
    if (x >= xmin) logs.push(Math.log1p((x - xmin) / xmin));
  }
  const total = sum(logs);
  return total ? solveExponent(total / logs.length, 1, a => powerLawMeanLog(a, xmin)) : null;
}

/**
 * Fit rank-frequency Zipf exponents by log-log OLS and by discrete MLE on
 * ranks 1..V, weighting each rank by its token count. A single rank has no
 * identifiable exponent. countAlphaMle separately fits the unbounded law
 * for counts across types, which has a different exponent.
 */
export function zipfSpectrum(corpus: Corpus, topK = 10) {
  positiveInteger(topK, 'topK');
  const counts = [...frequencies(tokenize(corpus)).values()].sort((a, b) => b - a);
  const vocabularySize = counts.length;
  const tokenCount = sum(counts);
  let alphaOls: number | null = null;
  let alphaMle: number | null = null;
  if (vocabularySize > 1) {
    const ranks = counts.map((_, i) => Math.log(i + 1));
    const logs = counts.map(Math.log);
    const meanRank = sum(ranks) / vocabularySize;
    const meanCount = sum(logs) / vocabularySize;
    const covariance = sum(ranks.map((x, i) => (x - meanRank) * (logs[i]! - meanCount)));
    alphaOls = Math.max(0, -covariance / sum(ranks.map(x => (x - meanRank) ** 2)));
    const target = dot(ranks, counts) / tokenCount;
    alphaMle = counts[0] === counts.at(-1) ? 0 : solveExponent(target, 0, alpha => {
      const weights = ranks.map(x => Math.exp(-alpha * x));
      return dot(weights, ranks) / sum(weights);
    });
  }
  return {
    vocabularySize, tokenCount, alphaOls, alphaMle, countAlphaMle: discretePowerLawMLE(counts),
    hapaxFraction: counts.filter(x => x === 1).length / vocabularySize,
    topKConcentration: sum(counts.slice(0, topK)) / tokenCount,
    tailMass: sum(counts.slice(topK)) / tokenCount,
  };
}

/** Relative mass retained beyond rank k. No baseline tail means no measurable loss. */
export function compareZipf(real: Corpus, synthetic: Corpus, topK = 10) {
  const p = zipfSpectrum(real, topK);
  const q = zipfSpectrum(synthetic, topK);
  const tailMassRatio = p.tailMass ? q.tailMass / p.tailMass : null;
  return {
    real: p, synthetic: q, topK, tailMassRatio,
    tailTruncationIndex: Math.max(0, 1 - (tailMassRatio ?? 1)),
  };
}

// Generation drift -----------------------------------------------------------

export interface Generation {
  corpus: Corpus;
  /** Supply a cloud for every generation or none. */
  embeddings?: Matrix;
}

function alignedDistributions(a: Map<string, number>, b: Map<string, number>) {
  const keys = [...new Set([...a.keys(), ...b.keys()])];
  return { real: normalized(keys.map(k => a.get(k) ?? 0)), synthetic: normalized(keys.map(k => b.get(k) ?? 0)) };
}

function positionEntropies(docs: Documents) {
  const counts: Map<string, number>[] = [];
  for (const doc of docs) {
    doc.forEach((token, i) => {
      const column = counts[i] ??= new Map<string, number>();
      column.set(token, (column.get(token) ?? 0) + 1);
    });
  }
  return counts.map(column => shannonEntropy(normalized([...column.values()])));
}

// Trace of the population covariance, with no Bessel correction.
function embeddingVariance(rows: Matrix) {
  const { scale, scaled } = scaledVariation(rows);
  const centered = centeredRows(scaled);
  const trace = sum(centered.map(x => dot(x, x))) / rows.length;
  return finite(trace * scale * scale);
}

/** Log-linear OLS on V_g = A exp(-decayRate g). A zero variance is an
 * observed collapse, never replaced by a pseudocount in the regression.
 * For independent resampling with replacement, both the multinomial one-hot
 * covariance trace and Gaussian MLE variance have conditional mean retention
 * (n-1)/n. This expectation is distinct from any one realized sample path.
 * sampleSizes[g-1] is the number of draws used to fit generation g. */
export function fitVarianceContraction(variances: Vector, sampleSizes?: Vector) {
  positiveInteger(variances.length, 'generations');
  for (const v of variances) if (finite(v) < 0) throw new RangeError('Negative variance');
  if (sampleSizes && sampleSizes.length !== variances.length - 1) throw new RangeError('Expected one size per refit');
  const expected = [variances[0]!];
  for (const n of sampleSizes ?? []) expected.push(expected.at(-1)! * (1 - 1 / positiveInteger(n, 'sample size')));
  const firstZero = variances.indexOf(0);
  const theory = { expectedVariances: sampleSizes ? expected : null, firstZero: firstZero < 0 ? null : firstZero };
  if (firstZero >= 0 || variances.length < 2) {
    return { ...theory, decayRate: null, halfLife: null, rSquared: null, exponentialDecay: false };
  }
  const logs = variances.map(Math.log);
  const mean = sum(logs) / logs.length;
  const x = logs.map((_, g) => g - (logs.length - 1) / 2);
  const y = logs.map(v => v - mean);
  const decayRate = -dot(x, y) / dot(x, x) || 0;
  const error = y.map((v, g) => v + decayRate * x[g]!);
  const sst = dot(y, y);
  const rSquared = sst ? unitInterval(1 - dot(error, error) / sst) : 1;
  return {
    ...theory, decayRate, halfLife: decayRate > 0 ? Math.LN2 / decayRate : Infinity,
    rSquared,
    // Descriptive screen, not an independence or significance test.
    exponentialDecay: logs.length >= 3 && decayRate > 0 && rSquared >= 0.9,
  };
}

export type CollapseVerdict = 'healthy' | 'tail_thinning' | 'mode_collapse' | 'critical_collapse';

export interface CollapseOptions {
  /** Baseline types with at most this many occurrences form the tail. */
  tailMaxCount?: number;
  /** Fraction of baseline tail types missing before an early warning. */
  maxTailLoss?: number;
  /** Lower bounds on entropy, vocabulary or variance retained relative to g=0. */
  warningRetention?: number;
  modeRetention?: number;
  criticalRetention?: number;
}

function retention(value: number, baseline: number) {
  return baseline === 0 ? 1 : value / baseline;
}

interface Warning {
  severity: Exclude<CollapseVerdict, 'healthy'>;
  metric: string;
  value: number;
  threshold: number;
  remediation: string;
}

/** Each generation is compared to the same original vocabulary. Unsmoothed
 * KL is +Infinity when even one original type disappears. The verdict refers
 * to the latest generation. Earlier warnings remain in the trajectory.
 * Positional retention sums the entropy retained at each baseline position,
 * capped at its original value, with absent positions contributing zero. */
export function detectModelCollapse(generations: readonly Generation[], options: CollapseOptions = {}) {
  positiveInteger(generations.length, 'generations');
  const {
    tailMaxCount = 1, maxTailLoss = 0.2, warningRetention = 0.9,
    modeRetention = 0.6, criticalRetention = 0.2,
  } = options;
  positiveInteger(tailMaxCount, 'tailMaxCount');
  fraction(maxTailLoss);
  if (!(0 < criticalRetention && criticalRetention < modeRetention
    && modeRetention < warningRetention && warningRetention <= 1)) throw new RangeError('Invalid retention thresholds');

  const baseline = frequencies(tokenize(generations[0]!.corpus));
  const tail = [...baseline].filter(([, count]) => count <= tailMaxCount).map(([key]) => key);
  const dimension = generations[0]!.embeddings?.[0]?.length;
  const metrics = generations.map(({ corpus, embeddings }, generation) => {
    if (embeddings?.[0]?.length !== dimension || (embeddings !== undefined) !== (dimension !== undefined)) {
      throw new RangeError('Expected consistent embedding dimensions throughout the trajectory');
    }
    const docs = tokenize(corpus);
    const counts = frequencies(docs);
    const { real, synthetic: p } = alignedDistributions(baseline, counts);
    const entropy = shannonEntropy(p);
    return {
      generation, entropy, perPositionEntropy: positionEntropies(docs),
      renyiHalf: renyiEntropy(p, 0.5), renyi2: renyiEntropy(p, 2), renyiInfinity: renyiEntropy(p, Infinity),
      perplexity: Math.exp(entropy), tokenCount: sum([...counts.values()]), vocabularySize: counts.size,
      vocabularySurvival: [...baseline.keys()].filter(k => counts.has(k)).length / baseline.size,
      tailLossRate: tail.length ? tail.filter(k => !counts.has(k)).length / tail.length : 0,
      klFromBaseline: klDivergence(real, p),
      multinomialVariance: sum(p.map(x => x * (1 - x))),
      embeddingVariance: embeddings ? embeddingVariance(embeddings) : null,
    };
  });

  const base = metrics[0]!;
  const positionalTotal = sum(base.perPositionEntropy);
  const trajectory = metrics.map(m => {
    const entropyRetention = retention(m.entropy, base.entropy);
    const positionalRetention = retention(sum(base.perPositionEntropy.map((h, i) =>
      Math.min(h, m.perPositionEntropy[i] ?? 0))), positionalTotal);
    const varianceRetention = retention(m.embeddingVariance ?? m.multinomialVariance,
      base.embeddingVariance ?? base.multinomialVariance);
    const reasons: Warning[] = [];
    const retained = { entropyRetention, positionalRetention, varianceRetention, vocabularySurvival: m.vocabularySurvival };
    for (const [metric, value] of Object.entries(retained)) {
      if (value < criticalRetention) {
        reasons.push({ severity: 'critical_collapse', metric, value, threshold: criticalRetention,
          remediation: 'Pause recursive training and restore a real-data checkpoint.' });
      } else if (value < modeRetention) {
        reasons.push({ severity: 'mode_collapse', metric, value, threshold: modeRetention,
          remediation: 'Reduce the synthetic share and resample underrepresented modes from real data.' });
      } else if (value < warningRetention) {
        reasons.push({ severity: 'tail_thinning', metric, value, threshold: warningRetention,
          remediation: 'Increase real-data coverage and check the next generation against baseline.' });
      }
    }
    if (m.tailLossRate > maxTailLoss) {
      reasons.push({ severity: 'tail_thinning', metric: 'tailLossRate', value: m.tailLossRate, threshold: maxTailLoss,
        remediation: 'Stratify sampling to retain rare baseline types.' });
    }
    const verdict: CollapseVerdict = reasons.some(r => r.severity === 'critical_collapse') ? 'critical_collapse'
      : reasons.some(r => r.severity === 'mode_collapse') ? 'mode_collapse' : reasons.length ? 'tail_thinning' : 'healthy';
    return { ...m, entropyRetention, positionalRetention, varianceRetention, verdict, reasons };
  });
  const multinomialFit = fitVarianceContraction(metrics.map(m => m.multinomialVariance), metrics.slice(1).map(m => m.tokenCount));
  const gaussianFit = dimension === undefined ? null : fitVarianceContraction(
    metrics.map(m => m.embeddingVariance!), generations.slice(1).map(g => g.embeddings!.length),
  );
  const { verdict, reasons } = trajectory.at(-1)!;
  return { trajectory, gaussianFit, multinomialFit, tailSize: tail.length, verdict, reasons };
}

// Mixture constraints and optimality ----------------------------------------

export interface MixtureSafety {
  maxSyntheticRatio?: number;
  /** A linear lower bound (1-r) D_real + r D_synthetic on mixture diversity. */
  diversity?: { real: number; synthetic: number; floor: number };
  /** Fixed real and synthetic token distributions on a common alphabet. */
  entropy?: { real: Vector; synthetic: Vector; floor: number };
}

/** Largest permitted synthetic mass r. The baseline must itself be safe.
 * Shannon entropy is concave, so its superlevel set containing zero is
 * an interval, even when adding synthetic data first increases entropy.
 * For multi-domain blocks, use bounds valid across within-block allocations. */
export function syntheticRatioCeiling({ maxSyntheticRatio = 1, diversity, entropy }: MixtureSafety = {}) {
  let cap = fraction(maxSyntheticRatio);
  if (diversity) {
    const { real, synthetic, floor } = diversity;
    if ([real, synthetic, floor].some(x => finite(x) < 0) || real < floor) throw new RangeError('Invalid diversity floor');
    if (synthetic < floor) cap = Math.min(cap, (real - floor) / (real - synthetic));
  }
  if (entropy) {
    const { real, synthetic, floor } = entropy;
    const baseline = shannonEntropy(real);
    if (real.length !== synthetic.length || finite(floor) < 0 || baseline < floor) {
      throw new RangeError('Invalid entropy floor or alphabet');
    }
    if (shannonEntropy(synthetic) < floor) {
      // At a binding baseline with no new support, a nonpositive right
      // derivative rules out all positive ratios by strict concavity.
      if (baseline === floor && !real.some((p, i) => !p && synthetic[i]! > 0)) {
        const slope = sum(real.map((p, i) => p ? (p - synthetic[i]!) * Math.log(p) : 0));
        if (slope <= 0) return 0;
      }
      let lo = 0, hi = 1;
      for (let i = 0; i < 64; i++) {
        const r = (lo + hi) / 2;
        const h = shannonEntropy(real.map((p, j) => (1 - r) * p + r * synthetic[j]!));
        if (h >= floor) lo = r;
        else hi = r;
      }
      cap = Math.min(cap, lo);
    }
  }
  return cap;
}

interface MixtureConstraints {
  /** Domain order is shared by every vector and both covariance axes. */
  synthetic?: readonly boolean[];
  safety?: MixtureSafety;
  /** Maximum mass transferred in a pairwise sensitivity analysis. */
  ablationStep?: number;
}

function minimum(values: Vector, indices: Vector) {
  return indices.reduce((m, i) => Math.min(m, values[i]!), Infinity);
}

// Projection to a prescribed mass. In entropic geometry the input is in
// log coordinates. Euclidean projection subtracts a shared threshold.
function projectBlock(values: Vector, indices: Vector, mass: number, mirror: boolean, output: number[]) {
  if (!mass) return;
  const max = indices.reduce((m, i) => Math.max(m, values[i]!), -Infinity);
  if (mirror) {
    const exp = indices.map(i => Math.exp(values[i]! - max));
    const total = sum(exp);
    indices.forEach((i, j) => { output[i] = mass * (exp[j]! / total); });
  } else {
    const sorted = indices.map(i => values[i]! - max).sort((a, b) => b - a);
    let offset = -mass;
    for (let k = 1; k < sorted.length && sorted[k]! > offset; k++) {
      offset += (sorted[k]! - offset) / (k + 1);
    }
    for (const i of indices) output[i] = Math.max(0, (values[i]! - max) - offset);
  }
}

function mixtureRegion(n: number, options: MixtureConstraints) {
  positiveInteger(n, 'domains');
  const flags = options.synthetic ?? Array<boolean>(n).fill(false);
  if (flags.length !== n || flags.some(x => typeof x !== 'boolean')) throw new RangeError('Invalid synthetic domain flags');
  const all = Array.from({ length: n }, (_, i) => i);
  const real = all.filter(i => !flags[i]), synthetic = all.filter(i => flags[i]);
  const rMax = syntheticRatioCeiling(options.safety);
  if (!real.length && rMax < 1) throw new RangeError('No real domain to satisfy synthetic ceiling');
  const ratio = (w: Vector) => sum(synthetic.map(i => w[i]!));
  function project(v: Vector, mirror = false) {
    const w = all.map(() => 0);
    projectBlock(v, all, 1, mirror, w);
    // If the unconstrained projection violates the cap, the inequality
    // binds, and the two independent projections are exact for both metrics.
    if (rMax < 1 && ratio(w) > rMax) {
      w.fill(0);
      projectBlock(v, real, 1 - rMax, mirror, w);
      projectBlock(v, synthetic, rMax, mirror, w);
    }
    return w;
  }
  return { flags, all, real, synthetic, rMax, ratio, project };
}

type Region = ReturnType<typeof mixtureRegion>;

function certificate(w: Vector, gradient: Vector, region: Region) {
  const { real, synthetic, all, flags, rMax, project, ratio } = region;
  const mass = ratio(w);
  const feasibility = Math.max(Math.abs(sum(w) - 1), -minimum(w, all), mass - rMax);
  // A nonnegative cap multiplier equalizes the cheapest real and synthetic
  // gradients on a binding face. All resulting reduced costs are nonnegative.
  const capMultiplier = real.length && synthetic.length && mass >= rMax - 32 * Number.EPSILON
    ? Math.max(0, minimum(gradient, real) - minimum(gradient, synthetic)) : 0;
  const adjusted = gradient.map((g, i) => g + (flags[i] ? capMultiplier : 0));
  const level = minimum(adjusted, all);
  const reducedCosts = adjusted.map(g => g - level);
  const complementarity = w.reduce((s, x, i) => Math.max(s, Math.abs(x * reducedCosts[i]!)),
    Math.abs(capMultiplier * (rMax - mass)));
  // Center the gradient first to preserve small weight differences.
  const min = minimum(gradient, all);
  const projected = project(w.map((x, i) => x - (gradient[i]! - min)));
  const difference = projected.map((x, i) => x - w[i]!);
  const projectedGradientNorm = Math.sqrt(dot(difference, difference));
  const residual = finite(Math.max(projectedGradientNorm, feasibility, complementarity));
  return { projectedGradientNorm, complementarity, feasibility, capMultiplier, reducedCosts, residual };
}

function transfers(w: Vector, region: Region, visit: (from: number, to: number, limit: number) => void) {
  const room = region.rMax - region.ratio(w);
  for (const from of region.all) {
    if (!w[from]) continue;
    for (const to of region.all) {
      if (from === to) continue;
      const limit = Math.min(w[from]!, !region.flags[from] && region.flags[to] ? room : 1);
      if (limit > 0) visit(from, to, limit);
    }
  }
}

function sensitivity(w: Vector, region: Region, step: number, delta: (i: number, j: number, t: number) => number) {
  if (!fraction(step)) throw new RangeError('Expected positive ablation step');
  const results: { from: number; to: number; mass: number; delta: number }[] = [];
  transfers(w, region, (from, to, limit) => {
    const mass = Math.min(step, limit);
    results.push({ from, to, mass, delta: finite(delta(from, to, mass)) });
  });
  return results;
}

export interface MixtureProblem extends MixtureConstraints {
  /** Linear empirical loss (or negative utility) per unit mass. */
  risk: Vector;
  /** Symmetric positive semidefinite quadratic costs. Defaults to zero. */
  covariance?: Matrix;
  contaminationPenalty?: number;
  maxIterations?: number;
  tolerance?: number;
}

/** Minimize risk·w + penalty·syntheticMass + w' covariance w/2 by capped
 * exponentiated gradient. Switch to exact pairwise line searches for boundary
 * refinement, since a mirror iterate can approach a zero weight very slowly.
 * A failed iteration budget is reported, never certified as optimal. */
export function optimizeMixture(problem: MixtureProblem) {
  const { risk, covariance, contaminationPenalty = 0, maxIterations = 5000, tolerance = 1e-9 } = problem;
  const region = mixtureRegion(risk.length, problem);
  positiveInteger(maxIterations, 'maxIterations');
  if (finite(contaminationPenalty) < 0 || finite(tolerance) <= 0) throw new RangeError('Invalid penalty or tolerance');
  const cost = risk.map((x, i) => finite(x + (region.flags[i] ? contaminationPenalty : 0)));
  let lipschitz = 0;
  if (covariance) {
    if (covariance.length !== risk.length) throw new RangeError('Covariance dimension mismatch');
    const eigenvalues = symmetricEigenvalues(covariance);
    lipschitz = Math.max(0, eigenvalues[0]!);
    if (eigenvalues.at(-1)! < -8 * Number.EPSILON * risk.length * lipschitz) {
      throw new RangeError('Expected positive semidefinite covariance');
    }
  }
  const gradient = (w: Vector) => cost.map((c, i) => finite(c + (covariance ? dot(covariance[i]!, w) : 0)));
  const objective = (w: Vector) => finite(dot(cost, w) + (covariance ? dot(w, covariance.map(row => dot(row, w))) / 2 : 0));
  const curvature = (i: number, j: number) => covariance
    ? Math.max(0, (covariance[i]![i]! - covariance[i]![j]!) + (covariance[j]![j]! - covariance[i]![j]!)) : 0;
  const step = lipschitz ? Math.min(1 / lipschitz, Number.MAX_VALUE) : 1;
  let weights = region.project(cost.map(() => 0));
  let iterations = 0;
  let g = gradient(weights);
  let kkt = certificate(weights, g, region);
  const delta = (i: number, j: number, t: number) => t * (g[j]! - g[i]! + 0.5 * t * curvature(i, j));
  while (iterations < maxIterations && kkt.residual > tolerance) {
    if (iterations < 32) {
      const min = minimum(g, region.all);
      const proposal = weights.map((x, i) => Math.log(Math.max(Number.MIN_VALUE, x))
        - Math.min(Number.MAX_VALUE, (g[i]! - min) * step));
      weights = region.project(proposal, true);
    } else {
      let from = 0, to = 0, mass = 0, best = 0;
      transfers(weights, region, (i, j, limit) => {
        if (g[i]! <= g[j]!) return;
        const t = Math.min(limit, (g[i]! - g[j]!) / curvature(i, j));
        const change = delta(i, j, t);
        if (change < best) {
          from = i;
          to = j;
          mass = t;
          best = change;
        }
      });
      if (!mass) break;
      weights[from]! -= mass;
      weights[to]! += mass;
    }
    g = gradient(weights);
    kkt = certificate(weights, g, region);
    iterations++;
  }
  return {
    weights, objective: objective(weights), iterations, converged: kkt.residual <= tolerance, kkt,
    rMax: region.rMax, syntheticRatio: region.ratio(weights),
    ablations: sensitivity(weights, region, problem.ablationStep ?? 0.01, delta),
  };
}

export interface GroupDroProblem extends MixtureConstraints {
  /** Domain proxy losses minus corresponding reference losses. */
  excessLoss: Vector;
  /** Positive excess loss reductions per unit training mass, default 1. */
  improvement?: Vector;
}

/** DoReMi-style group DRO with affine proxy learning curves. Solve exactly
 * min_w max_{a in simplex} sum_i a_i (excessLoss_i - improvement_i w_i).
 * The training mixture w and adversarial group weights a are distinct.
 * No proxy model training or empirical extrapolation is performed here. */
export function optimizeDoReMi(problem: GroupDroProblem) {
  const { excessLoss: e, improvement: b = e.map(() => 1) } = problem;
  const region = mixtureRegion(e.length, problem);
  if (b.length !== e.length || b.some(x => finite(x) <= 0)) throw new RangeError('Expected positive improvements');
  e.forEach(finite);

  // The least mass needed for group i at worst-case level t is (e_i-t)_+/b_i.
  // Lower t from the largest loss, adding groups when their breakpoints bind.
  function allocate(indices: Vector, mass: number) {
    const order = [...indices].sort((i, j) => e[j]! - e[i]!);
    let inverseSum = 0;
    for (let k = 0; k < order.length; k++) {
      const i = order[k]!;
      inverseSum = finite(inverseSum + 1 / b[i]!);
      const fall = mass / inverseSum;
      const gap = k + 1 === order.length ? Infinity : e[i]! - e[order[k + 1]!]!;
      if (fall <= gap) {
        const weights = e.map(() => 0), adversary = e.map(() => 0);
        for (const j of order.slice(0, k + 1)) {
          weights[j] = finite((e[j]! - e[i]! + fall) / b[j]!);
          adversary[j] = (1 / b[j]!) / inverseSum;
        }
        return { weights, adversary };
      }
      mass = Math.max(0, mass - gap * inverseSum);
    }
    throw new RangeError('Empty group allocation');
  }
  let { weights, adversary } = allocate(region.all, 1);
  if (region.rMax < 1 && region.ratio(weights) > region.rMax) {
    const capped = allocate(region.synthetic, region.rMax);
    const rest = allocate(region.real, 1 - region.rMax);
    weights = capped.weights.map((x, i) => x + rest.weights[i]!);
    // The highest remaining loss is in the capped block.
    adversary = capped.adversary;
  }
  const losses = (w: Vector) => e.map((x, i) => finite(x - b[i]! * w[i]!));
  const groupLosses = losses(weights);
  const worst = [...region.all].sort((i, j) => groupLosses[j]! - groupLosses[i]!);
  const objective = groupLosses[worst[0]!]!;
  const delta = (i: number, j: number, t: number) => {
    // At most the first two worst groups change, so the top three suffice.
    const other = worst.slice(0, 3).find(k => k !== i && k !== j);
    return Math.max(groupLosses[i]! + b[i]! * t, groupLosses[j]! - b[j]! * t,
      other === undefined ? -Infinity : groupLosses[other]!) - objective;
  };
  const primal = certificate(weights, adversary.map((a, i) => -a * b[i]!), region);
  const dual = certificate(adversary, groupLosses.map(x => -x), mixtureRegion(e.length, {}));
  const residual = Math.max(primal.residual, dual.residual);
  return {
    weights, adversary, groupLosses, objective, converged: residual < 1e-6,
    kkt: { primal, dual, residual }, rMax: region.rMax, syntheticRatio: region.ratio(weights),
    ablations: sensitivity(weights, region, problem.ablationStep ?? 0.01, delta),
  };
}

// Unified certificate --------------------------------------------------------

export interface AuditSample extends Generation {
  embeddings: Matrix;
}

export interface AuditThresholds {
  minMauve?: number;
  minCoverage?: number;
  minRankRetention?: number;
  minVendiRetention?: number;
  minDistinctRetention?: number;
  maxSelfBleuIncrease?: number;
  maxTailTruncation?: number;
  minEntropyRetention?: number;
}

export interface AuditInput {
  real: AuditSample;
  synthetic: AuditSample;
  /** Optional generations strictly between the two supplied endpoints. */
  intermediate?: readonly AuditSample[];
  mauve?: MauveOptions;
  topK?: number;
  collapse?: CollapseOptions;
  thresholds?: AuditThresholds;
  /** Domain order [real, synthetic]. Defaults are an illustrative proxy
   * objective: risk [0, 1-MAUVE] plus half the squared weight norm. */
  mixture?: {
    risk?: readonly [number, number];
    covariance?: Matrix;
    contaminationPenalty?: number;
    maxSyntheticRatio?: number;
  };
}

export interface AuditGate {
  metric: string;
  value: number;
  comparison: '>=' | '<=';
  threshold: number;
  passed: boolean;
}

/** All gates are conjunctive. The recommended ratio also respects the
 * configured entropy floor on the actual token mixture and a floor on
 * the weighted average of source log Vendi scores. Concavity of von Neumann
 * entropy gives a lower bound for the mixed unit-trace cosine kernel.
 * A source without directions is assigned zero diversity (log score zero).
 * A recommendation is conditional on the supplied or default cost model. */
export function auditSyntheticDataset(input: AuditInput) {
  const { real, synthetic, mixture = {}, thresholds = {} } = input;
  const frontier = mauveProxy(real.embeddings, synthetic.embeddings, input.mauve);
  const spectral = { real: spectralDiversity(real.embeddings), synthetic: spectralDiversity(synthetic.embeddings) };
  const textual = { real: textDiversity(real.corpus), synthetic: textDiversity(synthetic.corpus) };
  const zipf = compareZipf(real.corpus, synthetic.corpus, input.topK);
  const collapse = detectModelCollapse([real, ...input.intermediate ?? [], synthetic], input.collapse);
  const first = collapse.trajectory[0]!, last = collapse.trajectory.at(-1)!;
  const {
    minMauve = 0.8, minCoverage = 0.5, minRankRetention = 0.8, minVendiRetention = 0.8,
    minDistinctRetention = 0.8, maxSelfBleuIncrease = 0.1, maxTailTruncation = 0.2, minEntropyRetention = 0.9,
  } = thresholds;
  const risk = mixture.risk ?? [0, 1 - frontier.mauve];
  const covariance = mixture.covariance ?? [[1, 0], [0, 1]];
  const contaminationPenalty = mixture.contaminationPenalty ?? 0;
  const safety = {
    maxSyntheticRatio: mixture.maxSyntheticRatio ?? 1,
    diversity: { real: Math.log(Math.max(1, spectral.real.vendiScore)),
      synthetic: Math.log(Math.max(1, spectral.synthetic.vendiScore)),
      floor: Math.log(Math.max(1, fraction(minVendiRetention) * spectral.real.vendiScore)) },
    entropy: {
      ...alignedDistributions(frequencies(tokenize(real.corpus)), frequencies(tokenize(synthetic.corpus))),
      floor: fraction(minEntropyRetention) * first.entropy,
    },
  };
  const recommendation = optimizeMixture({ risk, covariance, contaminationPenalty, synthetic: [false, true], safety });
  const gates: AuditGate[] = [];
  function gate(metric: string, value: number, comparison: AuditGate['comparison'], threshold: number) {
    fraction(threshold);
    gates.push({ metric, value, comparison, threshold, passed: comparison === '>=' ? value >= threshold : value <= threshold });
  }
  gate('mauve', frontier.mauve, '>=', minMauve);
  gate('quantizationConverged', Number(frontier.quantizationConverged), '>=', 1);
  gate('coverage', frontier.coverage, '>=', minCoverage);
  gate('rankRetention', retention(spectral.synthetic.effectiveRank, spectral.real.effectiveRank), '>=', minRankRetention);
  gate('vendiRetention', retention(spectral.synthetic.vendiScore, spectral.real.vendiScore), '>=', minVendiRetention);
  gate('distinct1Retention', retention(textual.synthetic.distinct[0]!, textual.real.distinct[0]!), '>=', minDistinctRetention);
  gate('selfBleuIncrease', textual.synthetic.selfBleu - textual.real.selfBleu, '<=', maxSelfBleuIncrease);
  gate('tailTruncation', zipf.tailTruncationIndex, '<=', maxTailTruncation);
  gate('entropyRetention', last.entropyRetention, '>=', minEntropyRetention);
  gate('healthy', Number(collapse.verdict === 'healthy'), '>=', 1);
  gate('kktResidual', recommendation.kkt.residual, '<=', 1e-9);
  return {
    passed: gates.every(g => g.passed), gates, frontier, spectral, textual, zipf, collapse,
    mixture: { ...recommendation, risk, covariance, contaminationPenalty },
  };
}
