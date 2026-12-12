/** Offline benchmark diagnostics. Fit predictors, calibrators and score hyperparameters
 * on separate data before using a fresh conformal fold or testing for shift. */
import { clopperPearsonUpper } from './evidence-graph.js';
import { holmBonferroni } from './hierarchical-bootstrap.js';
import { seededRandom } from './seeded-random.js';
import { computePercentile } from './statistical-conventions.js';

type Vector = readonly number[];
type Matrix = readonly Vector[];

function finite(x: number) {
  if (!Number.isFinite(x)) throw new RangeError('Expected finite values and arithmetic');
  return x;
}

function positive(x: number) {
  if (finite(x) <= 0) throw new RangeError('Expected a positive value');
  return x;
}

function integer(x: number, min = 1) {
  if (!Number.isSafeInteger(x) || x < min) throw new RangeError(`Expected an integer >= ${min}`);
  return x;
}

function level(x: number) {
  if (positive(x) >= 1) throw new RangeError('Expected a level in (0, 1)');
  return x;
}

function probability(x: number) {
  if (finite(x) < 0 || x > 1) throw new RangeError('Expected a probability in [0, 1]');
  return x;
}

function aligned(n: number, m: number) {
  if (integer(n) !== m) throw new RangeError('Expected aligned observations');
}

function checkLabels(labels: Vector, n: number, classes = 2) {
  aligned(n, labels.length);
  for (const y of labels) {
    if (integer(y, 0) >= classes) throw new RangeError('Class index out of bounds');
  }
}

// Compensate for roundoff in cumulative masses and near-cancelling sums.
class Sum {
  private total = 0;
  private correction = 0;
  add(x: number) {
    const next = this.total + x;
    this.correction += Math.abs(this.total) >= Math.abs(x) ? (this.total - next) + x : (x - next) + this.total;
    this.total = next;
  }
  get value() {
    return finite(this.total + this.correction);
  }
}

// Split conformal inference --------------------------------------------------

export interface CoverageCertificate {
  n: number;
  alpha: number;
  /** One-based order statistic in the augmented calibration sample. */
  rank: number;
  lowerBound: number;
  upperExclusiveWithoutTies: number;
  coverageWithoutTies: number;
}

/**
 * Under exchangeability the next score has uniform rank among n + 1 distinct
 * scores. Thus coverage is k/(n+1) in [1-alpha, 1-alpha+1/(n+1)).
 * Inclusive ties can raise it to one. This guarantee averages over calibration
 * and test draws. Individual evaluation folds can fall below the target.
 */
export function conformalCoverageCertificate(n: number, alpha: number): CoverageCertificate {
  integer(n, 0);
  const size = n + 1;
  const misses = Math.round(size * level(alpha));
  // Recognize exact rank-grid inputs before subtracting. For example,
  // 100 * (1 - 0.7) rounds up past 30 and would select the 31st score.
  const onGrid = misses / size === alpha;
  const lowerBound = onGrid ? (size - misses) / size : 1 - alpha;
  const rank = onGrid ? size - misses : Math.ceil(size * lowerBound);
  return {
    n, alpha, rank, lowerBound, upperExclusiveWithoutTies: lowerBound + 1 / size,
    coverageWithoutTies: rank / size,
  };
}

function threshold(scores: Vector, alpha: number) {
  const certificate = conformalCoverageCertificate(scores.length, alpha);
  const sorted = Array.from(scores, finite).sort((a, b) => a - b);
  return { qHat: sorted[certificate.rank - 1] ?? Infinity, certificate };
}

/** Non-interpolated split quantile. The augmented sample has a final +Infinity. */
export function splitConformalQuantile(scores: Vector, alpha: number): number {
  integer(scores.length);
  return threshold(scores, alpha).qHat;
}

/** Two-sided, equal-tailed Clopper–Pearson interval for i.i.d. held-out
 * indicators conditional on the fitted rule. Per-class intervals are pointwise. */
export function empiricalCoverage(covered: number, total: number, confidenceLevel = 0.95) {
  integer(total);
  const tail = (1 - level(confidenceLevel)) / 2;
  const upper = clopperPearsonUpper(covered, total, tail);
  const lower = 1 - clopperPearsonUpper(total - covered, total, tail);
  return { covered, total, coverage: covered / total, confidenceLevel, lower, upper };
}

export interface ScoreOptions {
  score?: 'probability' | 'aps' | 'raps';
  /** Random tie order and a uniform fraction of the last class mass. */
  randomized?: boolean;
  /** Uint32 Mulberry32 seed, fixed independently of the data. */
  seed?: number;
  /** RAPS rank penalty, default 0. */
  lambda?: number;
  /** Number of unpenalized ranks, default 1. */
  kReg?: number;
}

export interface ConformalOptions extends ScoreOptions {
  alpha: number;
}

function scorer(options: ScoreOptions) {
  const { score = 'probability', randomized = false, seed = 0, lambda = 0, kReg = 1 } = options;
  if (!['probability', 'aps', 'raps'].includes(score) || typeof randomized !== 'boolean') {
    throw new RangeError('Invalid conformal score options');
  }
  if (finite(lambda) < 0) throw new RangeError('Expected a nonnegative RAPS penalty');
  integer(kReg);
  const random = seededRandom(seed);
  return (row: Vector) => {
    integer(row.length, 2);
    const total = new Sum();
    for (const p of row) total.add(probability(p));
    if (Math.abs(total.value - 1) > 1e-12) throw new RangeError('Probabilities must sum to one');
    if (score === 'probability') return row.map(p => 1 - p);

    const order = row.map((p, index) => ({ p, index, tie: randomized ? random() : index }));
    order.sort((a, b) => b.p - a.p || a.tie - b.tie);
    const scores = new Array<number>(row.length);
    const mass = new Sum();
    const u = randomized ? random() : 1;
    for (const [j, { p, index }] of order.entries()) {
      const penalty = score === 'raps' ? lambda * Math.max(0, j + 1 - kReg) : 0;
      const before = mass.value;
      mass.add(p);
      scores[index] = finite((randomized ? before + u * p : mass.value) + penalty);
    }
    return scores;
  };
}

/**
 * Return scores indexed by candidate class. APS (Romano et al., 2020) uses
 * descending cumulative mass through that class, with ties ordered by index.
 * RAPS (Angelopoulos et al., 2021) adds lambda * max(rank - kReg, 0).
 * Randomized APS uses mass before the class plus U*p, with one U per row.
 * The deterministic rule includes all scores tied at the fitted threshold.
 */
export function nonconformityScores(probabilities: Vector, options: ScoreOptions = {}): number[] {
  return scorer(options)(probabilities);
}

function calibrationScores(rows: Matrix, labels: Vector, options: ConformalOptions) {
  const classes = integer(rows[0]?.length ?? 0, 2);
  checkLabels(labels, rows.length, classes);
  const score = scorer(options);
  const scores = Array.from(rows, (row, i) => {
    aligned(classes, row.length);
    return score(row)[labels[i]!]!;
  });
  return { classes, scores };
}

/** Fit one threshold across all labels for a frozen probabilistic classifier. */
export function fitSplitConformal(rows: Matrix, labels: Vector, options: ConformalOptions) {
  const { classes, scores } = calibrationScores(rows, labels, options);
  return {
    kind: 'split' as const, classes, options: { ...options }, ...threshold(scores, options.alpha),
  };
}

/**
 * Calibrate separately within each true label. Under within-class exchangeability
 * this gives the same rank bound conditional on Y=c and the calibration counts.
 * Unseen classes get +Infinity and are always included.
 */
export function fitMondrianConformal(rows: Matrix, labels: Vector, options: ConformalOptions) {
  const { classes, scores } = calibrationScores(rows, labels, options);
  const groups = Array.from({ length: classes }, (): number[] => []);
  scores.forEach((s, i) => groups[labels[i]!]!.push(s));
  const perClass = groups.map(group => threshold(group, options.alpha));
  return {
    kind: 'mondrian' as const, classes, options: { ...options }, perClass,
    qHat: perClass.map(c => c.qHat),
  };
}

export type ConformalModel = ReturnType<typeof fitSplitConformal> | ReturnType<typeof fitMondrianConformal>;

/** Predict in class-index order. Use a separate random stream from calibration.
 * Pass a fresh independent seed for each additional batch of randomized predictions. */
export function predictConformalSets(model: ConformalModel, rows: Matrix, seed?: number): number[][] {
  integer(rows.length);
  const score = scorer({ ...model.options, seed: seed ?? ((model.options.seed ?? 0) ^ 0x9e3779b9) >>> 0 });
  return Array.from(rows, row => {
    aligned(model.classes, row.length);
    return score(row).flatMap((s, c) => s <= (model.kind === 'split' ? model.qHat : model.qHat[c]!) ? [c] : []);
  });
}

/** Report held-out set efficiency and coverage. The worst gap is the largest
 * positive shortfall below target among observed classes. Missing strata are null. */
export function evaluateConformal(model: ConformalModel, rows: Matrix, labels: Vector, confidenceLevel = 0.95) {
  checkLabels(labels, rows.length, model.classes);
  const sets = predictConformalSets(model, rows);
  const counts = Array.from({ length: model.classes }, () => ({ n: 0, hits: 0 }));
  let hits = 0, size = 0, singletons = 0, empty = 0;
  sets.forEach((set, i) => {
    const y = labels[i]!, group = counts[y]!;
    group.n++;
    if (set.includes(y)) { group.hits++; hits++; }
    size += set.length;
    if (set.length === 1) singletons++;
    if (!set.length) empty++;
  });
  const perClass = counts.map(c => c.n ? empiricalCoverage(c.hits, c.n, confidenceLevel) : null);
  const worstClassCoverageGap = perClass.reduce((gap, c) =>
    c ? Math.max(gap, 1 - model.options.alpha - c.coverage) : gap, 0);
  return {
    sets, ...empiricalCoverage(hits, sets.length, confidenceLevel), perClass, worstClassCoverageGap,
    averageSetSize: size / sets.length, singletonRate: singletons / sets.length, emptySetRate: empty / sets.length,
  };
}

export interface RegressionInterval {
  lower: number;
  upper: number;
}

function checkInterval({ lower, upper }: RegressionInterval) {
  if (finite(lower) > finite(upper)) throw new RangeError('Crossed quantile predictions');
}

/**
 * Conformalized quantile regression. Negative fitted corrections legitimately
 * shrink the initial bands. A corrected lower > upper represents an empty set.
 */
export function conformalizedQuantileRegression(
  calibration: readonly RegressionInterval[], labels: Vector, predictions: readonly RegressionInterval[], alpha: number,
) {
  aligned(calibration.length, labels.length);
  integer(predictions.length);
  const scores = Array.from(calibration, (band, i) => {
    checkInterval(band);
    const y = finite(labels[i]!);
    return Math.max(band.lower - y, y - band.upper);
  });
  const { qHat, certificate } = threshold(scores, alpha);
  const intervals = Array.from(predictions, band => {
    checkInterval(band);
    if (qHat === Infinity) return { lower: -Infinity, upper: Infinity };
    return { lower: finite(band.lower - qHat), upper: finite(band.upper + qHat) };
  });
  return { qHat, certificate, intervals };
}

/** Symmetric absolute-residual intervals are CQR with coincident initial endpoints. */
export function splitConformalRegression(calibration: Vector, labels: Vector, predictions: Vector, alpha: number) {
  const point = (x: number) => ({ lower: x, upper: x });
  return conformalizedQuantileRegression(Array.from(calibration, point), labels, Array.from(predictions, point), alpha);
}

// Two-sample distribution shift --------------------------------------------

export interface PermutationOptions {
  /** Independent label permutations sampled with replacement, default 999. */
  numPermutations?: number;
  seed?: number;
  alpha?: number;
}

export interface MmdOptions extends PermutationOptions {
  /** Gaussian sigma, default pooled median Euclidean distance. */
  bandwidth?: number;
  /** Multipliers of sigma for an equally weighted kernel mixture. */
  scales?: Vector;
  /** Permutation statistic, default unbiased. Both estimates are returned. */
  statistic?: 'unbiased' | 'biased';
}

interface Pairs {
  n: number;
  m: number;
  values: Float64Array;
}

// Store one triangle. Distances and the label-invariant bandwidth are computed
// once, so permutations cost O(B * (n+m)^2) independently of feature dimension.
function distancePairs(reference: Matrix, candidate: Matrix): Pairs {
  const n = integer(reference.length), m = integer(candidate.length);
  const rows = [...reference, ...candidate];
  const d = integer(rows[0]!.length);
  for (const row of rows) {
    aligned(d, row.length);
    for (const x of row) finite(x);
  }
  const values = new Float64Array(rows.length * (rows.length - 1) / 2);
  let k = 0;
  for (let i = 0; i < rows.length; i++) {
    for (let j = 0; j < i; j++) {
      let distance = 0;
      for (let h = 0; h < d; h++) distance = Math.hypot(distance, rows[i]![h]! - rows[j]![h]!);
      values[k++] = finite(distance);
    }
  }
  return { n, m, values };
}

function pairMeans({ n, m, values }: Pairs, group: Uint8Array) {
  const xx = new Sum(), yy = new Sum(), xy = new Sum();
  let k = 0;
  for (let i = 0; i < group.length; i++) {
    for (let j = 0; j < i; j++) {
      const sum = group[i] !== group[j] ? xy : group[i] ? yy : xx;
      sum.add(values[k++]!);
    }
  }
  // The diagonal is zero for both distances and the centered kernel K - 1.
  return { xx: xx.value / (n * n / 2), yy: yy.value / (m * m / 2), xy: xy.value / (n * m) };
}

type PairMeans = ReturnType<typeof pairMeans>;

function permutationTest(
  pairs: Pairs, statistic: (means: PairMeans) => number,
  { alpha = 0.05, seed = 0, numPermutations = 999 }: PermutationOptions,
) {
  level(alpha);
  integer(numPermutations);
  const random = seededRandom(seed);
  const group = new Uint8Array(pairs.n + pairs.m).fill(1, pairs.n);
  const means = pairMeans(pairs, group);
  const observed = finite(statistic(means));
  let exceedances = 0;
  for (let b = 0; b < numPermutations; b++) {
    // Fisher-Yates on membership indicators preserves both sample sizes.
    // Reject the incomplete final bucket of the 32-bit generator.
    for (let i = group.length - 1; i > 0; i--) {
      const width = Math.floor(0x100000000 / (i + 1));
      let j: number;
      do { j = Math.floor(random() * 0x100000000 / width); } while (j > i);
      const tmp = group[i]!;
      group[i] = group[j]!;
      group[j] = tmp;
    }
    if (finite(statistic(pairMeans(pairs, group))) >= observed) exceedances++;
  }
  const pValue = (1 + exceedances) / (numPermutations + 1);
  return { means, test: { observed, exceedances, numPermutations, seed, alpha, pValue, shifted: pValue <= alpha } };
}

// If duplicates force a zero median, use the median positive distance. Any
// positive sigma is equivalent on an entirely coincident pooled sample.
function medianBandwidth(values: Float64Array) {
  const sorted = values.slice().sort();
  const median = (start: number) => {
    const mid = (start + sorted.length - 1) / 2;
    const a = sorted[Math.floor(mid)]!, b = sorted[Math.ceil(mid)]!;
    return a + (b - a) / 2;
  };
  const first = sorted.findIndex(x => x > 0);
  return median(0) || (first < 0 ? 1 : median(first));
}

function mmd(pairs: Pairs, options: MmdOptions) {
  const { n, m } = pairs;
  integer(n, 2);
  integer(m, 2);
  const { scales = [1], statistic = 'unbiased' } = options;
  integer(scales.length);
  if (statistic !== 'unbiased' && statistic !== 'biased') throw new RangeError('Invalid MMD statistic');
  const bandwidth = positive(options.bandwidth ?? medianBandwidth(pairs.values));
  const bandwidths = Array.from(scales, s => positive(bandwidth * positive(s)));
  // Subtracting a constant leaves both statistics invariant. expm1 retains
  // differences that would round away for very broad kernels.
  const values = pairs.values.map(d => {
    let sum = 0;
    for (const sigma of bandwidths) sum += Math.expm1(-0.5 * (d / sigma) ** 2);
    return sum / bandwidths.length;
  });
  const unbiased = ({ xx, yy, xy }: PairMeans) => xx * n / (n - 1) + yy * m / (m - 1) - 2 * xy;
  const biased = ({ xx, yy, xy }: PairMeans) => Math.max(0, xx + yy - 2 * xy);
  const { means, test } = permutationTest({ n, m, values }, statistic === 'biased' ? biased : unbiased, options);
  return { ...test, bandwidth, bandwidths, statistic, unbiased: unbiased(means), biased: biased(means) };
}

/**
 * Exact RBF MMD² U and V statistics. U excludes the diagonals and may be
 * negative. V is the squared RKHS distance between the empirical means.
 * Permutation inference assumes exchangeable pooled rows under the null and
 * uses the finite-sample plus-one correction, including tied permutations.
 */
export function maximumMeanDiscrepancy(reference: Matrix, candidate: Matrix, options: MmdOptions = {}) {
  return mmd(distancePairs(reference, candidate), options);
}

function energy(pairs: Pairs, options: PermutationOptions) {
  const statistic = ({ xx, yy, xy }: PairMeans) => Math.max(0, 2 * xy - (xx + yy));
  const { means, test } = permutationTest(pairs, statistic, options);
  return {
    ...test, distance: test.observed,
    normalized: means.xy === 0 ? 0 : test.observed / (2 * means.xy),
  };
}

/** Székely–Rizzo empirical energy distance with V-statistic denominators.
 * Normalize by twice the cross-sample mean distance, with 0/0 defined as 0. */
export function energyDistance(reference: Matrix, candidate: Matrix, options: PermutationOptions = {}) {
  return energy(distancePairs(reference, candidate), options);
}

export interface PsiOptions {
  /** Requested reference-quantile bins. Duplicate cuts collapse. */
  numBins?: number;
  /** Strictly increasing finite interior cuts, with implicit infinite tails. */
  edges?: Vector;
  /** Additive smoothing of proportions before renormalizing, default 1e-6. */
  epsilon?: number;
}

function psiSeverity(psi: number) {
  if (psi < 0.1) return 'stable' as const;
  if (psi < 0.25) return 'moderate' as const;
  return 'significant' as const;
}

// A constant feature needs a point-mass bin. Without a cut just below the
// atom, all downward shifts land in the same bin as the reference.
function predecessor(x: number) {
  if (x === 0) return -Number.MIN_VALUE;
  const value = new Float64Array([x]);
  const bits = new BigUint64Array(value.buffer);
  bits[0] = bits[0]! + (x > 0 ? -1n : 1n);
  return value[0]!;
}

/**
 * PSI is the symmetric KL divergence of smoothed histograms. Reference quantiles
 * use linear interpolation. Bins are open on the left and closed on the right.
 * Constant references get a singleton bin with separate tails when representable.
 * The conventional severity tiers are descriptive and have no p-value.
 */
export function populationStabilityIndex(reference: Vector, candidate: Vector, options: PsiOptions = {}) {
  integer(reference.length);
  integer(candidate.length);
  for (const x of reference) finite(x);
  for (const x of candidate) finite(x);
  const epsilon = positive(options.epsilon ?? 1e-6);
  let edges: number[];
  if (options.edges !== undefined) {
    if (options.numBins !== undefined) throw new RangeError('Choose edges or numBins');
    integer(options.edges.length);
    edges = Array.from(options.edges, finite);
    if (edges.some((x, i) => i > 0 && x <= edges[i - 1]!)) throw new RangeError('Expected increasing cuts');
  } else {
    const k = integer(options.numBins ?? 10, 2);
    const sorted = [...reference].sort((a, b) => a - b);
    const cuts = Array.from({ length: k - 1 }, (_, i) =>
      finite(computePercentile(sorted, 100 * (i + 1) / k, 'linear-interpolation')));
    edges = [...new Set(cuts)];
    if (sorted[0] === sorted.at(-1) && sorted[0] !== -Number.MAX_VALUE) {
      edges.unshift(predecessor(sorted[0]!));
    }
  }
  const normalizer = finite(1 + epsilon * (edges.length + 1));
  function shares(sample: Vector) {
    const counts = new Array<number>(edges.length + 1).fill(0);
    for (const x of sample) {
      let lo = 0, hi = edges.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (x <= edges[mid]!) hi = mid;
        else lo = mid + 1;
      }
      counts[lo]!++;
    }
    return counts.map(count => (count / sample.length + epsilon) / normalizer);
  }
  const ref = shares(reference), cand = shares(candidate);
  const bins = ref.map((referenceShare, i) => {
    const candidateShare = cand[i]!;
    const contribution = (candidateShare - referenceShare) * (Math.log(candidateShare) - Math.log(referenceShare));
    return {
      lower: edges[i - 1] ?? -Infinity, upper: edges[i] ?? Infinity,
      referenceShare, candidateShare, contribution,
    };
  });
  const psi = finite(bins.reduce((sum, bin) => sum + bin.contribution, 0));
  return { psi, severity: psiSeverity(psi), edges, bins };
}

export interface DistributionShiftOptions extends MmdOptions {
  correction?: 'holm' | 'bonferroni';
  psi?: PsiOptions;
}

/**
 * Control family-wise error across the MMD and energy tests. Both use the same
 * pooled distances and shuffles. PSI localizes drift without adding untested
 * hypotheses to the rejection rule. Use independent samples, as paired model
 * outputs for the same prompts generally require a different randomization.
 */
export function detectDistributionShift(reference: Matrix, candidate: Matrix, options: DistributionShiftOptions = {}) {
  const { correction = 'holm', alpha = 0.05 } = options;
  if (correction !== 'holm' && correction !== 'bonferroni') throw new RangeError('Invalid correction');
  const pairs = distancePairs(reference, candidate);
  const kernel = mmd(pairs, options);
  const distance = energy(pairs, options);
  const pValues = [kernel.pValue, distance.pValue];
  const adjusted = correction === 'holm' ? holmBonferroni(pValues, alpha).qValues
    : pValues.map(p => Math.min(1, p * pValues.length));
  const shifted = adjusted.some(p => p <= alpha);
  const perFeature = reference[0]!.map((_, j) =>
    populationStabilityIndex(reference.map(row => row[j]!), candidate.map(row => row[j]!), options.psi));
  const max = perFeature.reduce((x, feature) => Math.max(x, feature.psi), 0);
  const mean = perFeature.reduce((x, feature) => x + feature.psi, 0) / perFeature.length;
  return {
    shifted, verdict: shifted ? 'shift-detected' as const : 'no-shift-detected' as const, correction, alpha,
    mmd: { ...kernel, adjustedPValue: adjusted[0]!, rejected: adjusted[0]! <= alpha },
    energy: { ...distance, adjustedPValue: adjusted[1]!, rejected: adjusted[1]! <= alpha },
    psi: { perFeature, max, mean, severity: psiSeverity(max) },
  };
}

// Parametric probability calibration ---------------------------------------

export interface TemperatureFit {
  /** T is positive and finite at an interior optimum. Boundary values describe
   * limits only. Pass the fit object to applyTemperatureScaling in those cases. */
  temperature: number;
  optimum: 'finite' | 'flat' | 'zero-limit' | 'infinite-limit';
  nllBefore: number;
  nllAfter: number;
  /** Absolute projected derivative of mean NLL with respect to 1/T. */
  gradientResidual: number;
}

function centeredLogits(logits: Vector | Matrix) {
  integer(logits.length);
  const binary = typeof logits[0] === 'number';
  const classes = binary ? 2 : integer((logits[0] as Vector).length, 2);
  const rows = Array.from(logits as readonly (number | Vector)[], row => {
    if (typeof row === 'number') {
      if (!binary) throw new RangeError('Mixed logit formats');
      row = [0, row];
    } else if (binary) throw new RangeError('Mixed logit formats');
    aligned(classes, row.length);
    let max = -Infinity;
    for (const z of row) max = Math.max(max, finite(z));
    return row.map(z => finite(z - max));
  });
  return { rows, classes, binary };
}

function temperatureObjective(rows: Matrix, labels: Vector, beta: number) {
  const loss = new Sum(), gradient = new Sum(), curvature = new Sum();
  rows.forEach((row, i) => {
    const target = row[labels[i]!]!;
    let normalizer = 0, first = 0;
    for (const z of row) {
      const w = Math.exp(beta * z);
      normalizer += w;
      first += w * z;
    }
    const mean = first / normalizer;
    loss.add(Math.log(normalizer) - beta * target);
    gradient.add(mean - target);
    for (const z of row) {
      const diff = z - mean;
      curvature.add(Math.exp(beta * z) / normalizer * diff * diff);
    }
  });
  return { nll: loss.value / rows.length, g: gradient.value / rows.length, h: curvature.value / rows.length };
}

/**
 * Minimize multiclass log loss by safeguarded Newton steps in inverse
 * temperature beta. The derivative is E_softmax[z] - z_y and the curvature
 * is Var_softmax[z], hence the derivative is monotone. A vector gives binary
 * log odds (rows [0, z]). A matrix gives one multiclass logit vector per row.
 * Return exact limiting predictions when no finite positive minimizer exists.
 */
export function fitTemperatureScaling(logits: Vector | Matrix, labels: Vector): TemperatureFit {
  const { rows, classes } = centeredLogits(logits);
  checkLabels(labels, rows.length, classes);
  // Solve in units of the largest logit gap. This keeps Hessian terms
  // bounded and avoids a scale-dependent number of bisection steps.
  let scale = 0;
  for (const row of rows) for (const z of row) scale = Math.max(scale, -z);
  if (scale === 0) {
    const nllBefore = Math.log(classes);
    return { temperature: 1, optimum: 'flat', nllBefore, nllAfter: nllBefore, gradientResidual: 0 };
  }
  for (const row of rows) for (let j = 0; j < classes; j++) row[j] = row[j]! / scale;
  const nllBefore = temperatureObjective(rows, labels, scale).nll;
  if (rows.every((row, i) => row[labels[i]!] === 0)) {
    const nllAfter = rows.reduce((s, row) => s + Math.log(row.filter(z => z === 0).length), 0) / rows.length;
    return { temperature: 0, optimum: 'zero-limit', nllBefore, nllAfter, gradientResidual: 0 };
  }
  const uniform = temperatureObjective(rows, labels, 0);
  if (uniform.g >= 0) {
    return { temperature: Infinity, optimum: 'infinite-limit', nllBefore, nllAfter: uniform.nll, gradientResidual: 0 };
  }

  let lo = 0, hi = 1;
  while (temperatureObjective(rows, labels, hi).g < 0) {
    lo = hi;
    hi = finite(hi * 2);
  }
  let beta = hi;
  for (let iteration = 0; iteration < 128; iteration++) {
    const { nll, g, h } = temperatureObjective(rows, labels, beta);
    if (g < 0) lo = beta;
    else hi = beta;
    const next = beta - g / h;
    if (g === 0 || hi - lo <= 1e-13 * beta || Math.abs(next - beta) <= 1e-14 * beta) {
      return {
        temperature: positive(scale / beta), optimum: 'finite', nllBefore, nllAfter: nll,
        gradientResidual: Math.abs(g) * scale,
      };
    }
    beta = next > lo && next < hi ? next : lo + (hi - lo) / 2;
  }
  throw new RangeError('Temperature optimization did not converge');
}

/** Apply stable softmax to a matrix, or return P(Y=1) for each binary logit. */
export function applyTemperatureScaling(logits: Vector, fit: number | TemperatureFit): number[];
export function applyTemperatureScaling(logits: Matrix, fit: number | TemperatureFit): number[][];
export function applyTemperatureScaling(logits: Vector | Matrix, fit: number | TemperatureFit) {
  const { rows, binary } = centeredLogits(logits);
  const t = typeof fit === 'number' ? positive(fit)
    : fit.optimum === 'zero-limit' ? 0 : fit.optimum === 'infinite-limit' ? Infinity : positive(fit.temperature);
  const probabilities = rows.map(row => {
    const weights = row.map(z => t === 0 ? Number(z === 0) : Math.exp(z / t));
    const total = weights.reduce((s, w) => s + w, 0);
    return weights.map(w => w / total);
  });
  return binary ? probabilities.map(p => p[1]!) : probabilities;
}

export interface PlattOptions {
  /** Positive ridge on slope and intercept for summed NLL, default 1e-6. */
  l2?: number;
  /** Use Platt's class-count Bayesian targets instead of hard labels. */
  smoothTargets?: boolean;
}

export interface PlattModel {
  a: number;
  b: number;
}

function sigmoid(z: number) {
  const e = Math.exp(-Math.abs(z));
  return z >= 0 ? 1 / (1 + e) : e / (1 + e);
}

/** Convert raw binary decision scores to probabilities of class one. */
export function applyPlattScaling(scores: Vector, { a, b }: PlattModel) {
  integer(scores.length);
  finite(a);
  finite(b);
  return Array.from(scores, s => sigmoid(finite(a * finite(s) + b)));
}

/**
 * Binary IRLS for sigmoid(a*score + b). Use the exact two-parameter Hessian
 * and backtrack until the regularized objective decreases sufficiently.
 * The reported before/after mean NLL always uses the original hard labels.
 */
export function fitPlattScaling(scores: Vector, labels: Vector, { l2 = 1e-6, smoothTargets = false }: PlattOptions = {}) {
  checkLabels(labels, scores.length);
  for (const s of scores) finite(s);
  positive(l2);
  if (typeof smoothTargets !== 'boolean') throw new RangeError('Expected boolean smoothTargets');
  const positives = labels.reduce((s, y) => s + y, 0);
  const targets = smoothTargets ? labels.map(y => y ? (positives + 1) / (positives + 2)
    : 1 / (labels.length - positives + 2)) : labels;
  function loss(a: number, b: number, outcomes: Vector) {
    const value = new Sum();
    for (let i = 0; i < scores.length; i++) {
      const z = a * scores[i]! + b;
      value.add(Math.log1p(Math.exp(-Math.abs(z))) + (z >= 0 ? 1 - outcomes[i]! : -outcomes[i]!) * z);
    }
    return value.value;
  }
  function objective(a: number, b: number) {
    return loss(a, b, targets) + 0.5 * l2 * (a * a + b * b);
  }
  let a = 0, b = 0;
  for (let iteration = 0; iteration < 100; iteration++) {
    let ga = l2 * a, gb = l2 * b, aa = l2, ab = 0, bb = l2;
    for (let i = 0; i < scores.length; i++) {
      const x = scores[i]!, z = finite(a * x + b);
      const error = sigmoid(z) - targets[i]!;
      const w = sigmoid(z) * sigmoid(-z);
      ga += x * error;
      gb += error;
      aa += x * w * x;
      ab += x * w;
      bb += w;
    }
    const determinant = positive(aa * bb - ab * ab);
    const da = finite((bb * ga - ab * gb) / determinant);
    const db = finite((aa * gb - ab * ga) / determinant);
    const decrement = finite(ga * da + gb * db);
    const current = finite(objective(a, b));
    if (decrement < 0) throw new RangeError('Invalid Newton direction');
    if (decrement <= 1e-21 * Math.max(1, current)) {
      return {
        a, b, iterations: iteration, gradientResidual: Math.hypot(ga, gb),
        nllBefore: finite(loss(1, 0, labels) / scores.length), nllAfter: finite(loss(a, b, labels) / scores.length),
      };
    }
    let step = 1;
    // Near the solution the predicted decrease may be below one ulp of
    // the summed loss. Allow roundoff here and still require a small decrement.
    const roundoff = 8 * Number.EPSILON * Math.max(1, current);
    while (objective(a - step * da, b - step * db) > current - 0.25 * step * decrement + roundoff) {
      step /= 2;
      if (step < Number.EPSILON) throw new RangeError('Platt line search stalled');
    }
    a -= step * da;
    b -= step * db;
  }
  throw new RangeError('Platt optimization did not converge');
}

// Isotonic calibration and reliability diagnostics --------------------------

export interface IsotonicBlock {
  lower: number;
  upper: number;
  weight: number;
  probability: number;
}

export interface IsotonicModel {
  blocks: readonly IsotonicBlock[];
}

/**
 * Weighted least-squares isotonic calibration by pool adjacent violators.
 * Pool repeated scores before imposing order. Each block enters and leaves
 * the stack at most once after sorting. All sample weights must be positive.
 */
export function fitIsotonicCalibration(scores: Vector, labels: Vector, weights?: Vector): IsotonicModel {
  checkLabels(labels, scores.length);
  if (weights) aligned(scores.length, weights.length);
  const rows = Array.from(scores, (x, i) => ({
    x: finite(x), y: labels[i]!, w: weights ? positive(weights[i]!) : 1,
  })).sort((a, b) => a.x - b.x);
  const blocks: IsotonicBlock[] = [];
  let i = 0;
  while (i < rows.length) {
    const upper = rows[i]!.x;
    let lower = upper, weight = 0, successes = 0;
    while (i < rows.length && rows[i]!.x === upper) {
      const { y, w } = rows[i++]!;
      weight = finite(weight + w);
      successes += w * y;
    }
    while (blocks.length && blocks.at(-1)!.probability >= successes / weight) {
      const previous = blocks.pop()!;
      lower = previous.lower;
      weight = finite(weight + previous.weight);
      successes += previous.weight * previous.probability;
    }
    blocks.push({ lower, upper, weight, probability: successes / weight });
  }
  return { blocks };
}

/** Clamp outside the observed range and preserve each fitted plateau. In gaps
 * use the preceding plateau (step) or interpolate between adjacent endpoints. */
export function applyIsotonicCalibration(
  scores: Vector, { blocks }: IsotonicModel, interpolation: 'step' | 'linear' = 'step',
) {
  integer(scores.length);
  integer(blocks.length);
  if (interpolation !== 'step' && interpolation !== 'linear') throw new RangeError('Invalid interpolation');
  for (const [i, block] of blocks.entries()) {
    checkInterval(block);
    positive(block.weight);
    probability(block.probability);
    if (i > 0 && (blocks[i - 1]!.upper >= block.lower || blocks[i - 1]!.probability > block.probability)) {
      throw new RangeError('Invalid isotonic block order');
    }
  }
  return Array.from(scores, x => {
    finite(x);
    let lo = 0, hi = blocks.length;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (blocks[mid]!.lower <= x) lo = mid;
      else hi = mid;
    }
    const a = blocks[lo]!, b = blocks[lo + 1];
    if (interpolation === 'step' || !b || x <= a.upper) return a.probability;
    const scale = Number.isFinite(b.lower - a.upper) ? 1 : 2;
    const t = (x / scale - a.upper / scale) / (b.lower / scale - a.upper / scale);
    return probability(a.probability + t * (b.probability - a.probability));
  });
}

export interface ReliabilityBin {
  binLower: number;
  binUpper: number;
  count: number;
  meanConfidence: number;
  empiricalAccuracy: number;
  /** Absolute calibration gap. */
  gap: number;
}

interface Forecast {
  p: number;
  outcome: number;
}

function reliabilityBin(rows: Forecast[], start: number, end: number, binLower: number, binUpper: number): ReliabilityBin {
  const confidence = new Sum(), correct = new Sum();
  for (let i = start; i < end; i++) {
    confidence.add(rows[i]!.p);
    correct.add(rows[i]!.outcome);
  }
  const count = end - start;
  const meanConfidence = confidence.value / count, empiricalAccuracy = correct.value / count;
  return { binLower, binUpper, count, meanConfidence, empiricalAccuracy, gap: Math.abs(meanConfidence - empiricalAccuracy) };
}

/**
 * Supply P(Y=1) and binary labels, or top-label confidence and a correctness
 * indicator. Log loss uses natural logs, with +Infinity for a certain error.
 *
 * The exact Murphy decomposition groups *identical forecasts*. Coarse display
 * bins lose within-bin variation and would decompose a different Brier score.
 * Fixed bins are left-closed with 1 included in the last bin. Empty bins are
 * omitted. Adaptive bins have sizes differing by at most one. Ties crossing
 * rank cuts contribute their average outcome to each bin, independent of order.
 */
export function computeCalibrationDiagnostics(probabilities: Vector, labels: Vector, numBins = 10) {
  const n = probabilities.length;
  checkLabels(labels, n);
  integer(numBins);
  const rows = Array.from(probabilities, (p, i) => ({ p: probability(p), outcome: labels[i]! }))
    .sort((a, b) => a.p - b.p);
  const prevalence = labels.reduce((s, y) => s + y, 0) / n;
  const brier = new Sum(), reliability = new Sum(), resolution = new Sum();
  let nll = 0;
  for (let i = 0; i < n;) {
    const p = rows[i]!.p;
    const start = i;
    let hits = 0;
    while (i < n && rows[i]!.p === p) {
      const y = rows[i++]!.outcome;
      hits += y;
      brier.add((p - y) ** 2);
      nll -= y ? Math.log(p) : Math.log1p(-p);
    }
    const count = i - start, rate = hits / count;
    reliability.add(count * (p - rate) ** 2);
    resolution.add(count * (rate - prevalence) ** 2);
    for (let j = start; j < i; j++) rows[j]!.outcome = rate;
  }

  const bins: ReliabilityBin[] = [], adaptiveBins: ReliabilityBin[] = [];
  const index = (p: number) => {
    const j = Math.min(numBins - 1, Math.floor(p * numBins));
    // Respect the reported boundaries even when 0.29 * 100 rounds below 29.
    if (p < j / numBins) return j - 1;
    return j + 1 < numBins && p >= (j + 1) / numBins ? j + 1 : j;
  };
  let ece = 0, mce = 0, adaptiveEce = 0;
  for (let start = 0; start < n;) {
    const j = index(rows[start]!.p);
    let end = start + 1;
    while (end < n && index(rows[end]!.p) === j) end++;
    const bin = reliabilityBin(rows, start, end, j / numBins, (j + 1) / numBins);
    bins.push(bin);
    ece += bin.count * bin.gap / n;
    mce = Math.max(mce, bin.gap);
    start = end;
  }
  const k = Math.min(n, numBins);
  for (let j = 0; j < k; j++) {
    const start = Math.floor(j * n / k), end = Math.floor((j + 1) * n / k);
    const bin = reliabilityBin(rows, start, end, rows[start]!.p, rows[end - 1]!.p);
    adaptiveBins.push(bin);
    adaptiveEce += bin.count * bin.gap / n;
  }
  return {
    bins, adaptiveBins, ece, adaptiveEce, mce, nll: nll / n, brierScore: brier.value / n,
    reliability: reliability.value / n, resolution: resolution.value / n, uncertainty: prevalence * (1 - prevalence),
  };
}
