/** Offline upgrade ablations. Each row represents an independent unit. Periods
 * are zero-based, treatment is absorbing, and covariates precede adoption. */
import { seededRandom } from './seeded-random.js';
import { logGamma } from './sequential-eval-gate.js';
import { computePercentile } from './statistical-conventions.js';
import { logSigmoid, sigmoid } from './unummind-curriculum-dpo.js';

type Vector = readonly number[];
type Matrix = readonly Vector[];

function finite(x: number) {
  if (!Number.isFinite(x)) throw new RangeError('Expected finite values and arithmetic');
  return x;
}

function integer(x: number, min = 1) {
  if (!Number.isSafeInteger(x) || x < min) throw new RangeError('Invalid integer');
  return x;
}

function nonnegative(x: number) {
  if (finite(x) < 0) throw new RangeError('Expected nonnegative parameter');
  return x;
}

function probability(x: number) {
  if (!(x > 0 && x < 1 && Number.isFinite(x))) throw new RangeError('Expected probability in (0, 1)');
  return x;
}

function vector(xs: Vector, length: number) {
  if (xs.length !== length) throw new RangeError('Inconsistent dimensions');
  for (const x of xs) finite(x);
}

const indices = (n: number) => Array.from({ length: n }, (_, i) => i);
const zeros = (n: number) => Array<number>(n).fill(0);

// Compensate signed contrasts and the small residuals at an optimum.
function sum(xs: Vector) {
  let total = 0, correction = 0;
  for (const x of xs) {
    const next = total + x;
    correction += Math.abs(total) >= Math.abs(x) ? (total - next) + x : (x - next) + total;
    total = next;
  }
  return finite(total + correction);
}

function mean(xs: Vector) {
  return xs.every(x => x === xs[0]) ? xs[0]! : sum(xs) / xs.length;
}

function dot(x: Vector, y: Vector) {
  return sum(x.map((v, i) => v * y[i]!));
}

function norm(x: Vector) {
  return Math.sqrt(dot(x, x));
}

function combine(rows: Matrix, weights: Vector) {
  return rows[0]!.map((_, j) => sum(rows.map((row, i) => row[j]! * weights[i]!)));
}

function subtract(x: Vector, y: Vector, scale = 1) {
  return x.map((v, i) => finite(v - scale * y[i]!));
}

// Project the origin onto an affine hull. Eliminate the first weight using
// sum(w) = 1, then QR with reorthogonalization to avoid squaring conditioning.
function affineMinimum(points: Matrix) {
  const anchor = points[0]!;
  const basis: number[][] = [], upper: number[][] = [];
  const differences = points.slice(1).map(point => subtract(point, anchor));
  for (const difference of differences) {
    let v = difference;
    const column = zeros(basis.length);
    for (let pass = 0; pass < 2; pass++) {
      for (const [j, q] of basis.entries()) {
        const c = dot(v, q);
        column[j]! += c;
        v = subtract(v, q, c);
      }
    }
    const length = norm(v);
    if (!length) throw new RangeError('Numerically dependent active donors');
    basis.push(v.map(x => x / length));
    upper.push([...column, length]);
  }
  function backSolve(weights: number[]) {
    for (let j = weights.length - 1; j >= 0; j--) {
      weights[j] = finite(weights[j]! / upper[j]![j]!);
      for (let i = 0; i < j; i++) weights[i]! -= weights[j]! * upper[j]![i]!;
    }
    return weights;
  }
  // Refine stationarity directly using R'R delta = -D' residual, where
  // D = QR contains differences from the anchor. Never form D'D.
  const initial = backSolve(basis.map(q => -dot(q, anchor)));
  let best = [1 - sum(initial), ...initial];
  let candidate = best, error = Infinity;
  for (let pass = 0; pass < 5; pass++) {
    const residual = combine(points, candidate);
    const rhs = differences.map(d => -dot(d, residual));
    const spread = Math.max(0, ...rhs) - Math.min(0, ...rhs);
    if (spread >= error) break;
    best = candidate;
    if (spread === 0) break;
    error = spread;
    for (let i = 0; i < rhs.length; i++) {
      for (let j = 0; j < i; j++) rhs[i]! -= upper[i]![j]! * rhs[j]!;
      rhs[i] = finite(rhs[i]! / upper[i]![i]!);
    }
    const next = backSolve(rhs);
    candidate = subtract(best, [-sum(next), ...next], -1);
  }
  return best;
}

export interface SimplexOptions {
  predictorWeights?: Vector;
  ridge?: number;
  tolerance?: number;
}

/** Abadie simplex QP. Each donor is one row. On the simplex, centering
 * predictors on the target shifts every gradient by the same constant.
 * Appending sqrt(ridge) I implements the exact penalty even on the boundary. */
export function solveSyntheticWeights(target: Vector, donors: Matrix, options: SimplexOptions = {}) {
  const { ridge = 0, tolerance = 1e-10, predictorWeights = target.map(() => 1) } = options;
  integer(donors.length);
  vector(target, integer(target.length));
  vector(predictorWeights, target.length);
  const scales = predictorWeights.map(x => Math.sqrt(nonnegative(x)));
  if (!scales.some(Boolean)) throw new RangeError('Require positive predictor importance');
  if (probability(tolerance) > 1e-10) throw new RangeError('Tolerance exceeds 1e-10');
  const penalty = Math.sqrt(nonnegative(ridge));
  const points = donors.map((donor, j) => {
    vector(donor, target.length);
    const point = subtract(donor, target).map((x, i) => finite(x * scales[i]!));
    if (penalty) point.push(...donors.map((_, i) => i === j ? penalty : 0));
    return point;
  });
  const distances = points.map(x => dot(x, x));
  const start = distances.indexOf(Math.min(...distances));
  let active = [start];
  const weights = zeros(points.length);
  weights[start] = 1;
  let reanchors = 0;
  for (let iteration = 0; iteration < 10000; iteration++) {
    const residual = combine(points, weights);
    // Work in differences from one active donor to avoid cancelling a
    // common, potentially large gradient in poorly matched panels.
    const anchor = points[active[0]!]!;
    const gradient = points.map(x => 2 * dot(subtract(x, anchor), residual));
    const minimum = Math.min(...gradient);
    // The midpoint minimizes the maximum of the active equality errors
    // and the inactive one-sided errors over the equality multiplier.
    const maximum = Math.max(...active.map(i => gradient[i]!));
    const level = (maximum + minimum) / 2;
    const stationarity = Math.max(maximum - level, level - minimum);
    const complementarity = Math.max(...weights.map((w, i) => w * Math.abs(gradient[i]! - level)));
    const feasibility = Math.max(Math.abs(sum(weights) - 1), -Math.min(...weights));
    const kktViolation = finite(Math.max(stationarity, complementarity, feasibility));
    const entering = gradient.indexOf(minimum);
    const activeScale = Math.max(...active.map(i => distances[i]!));
    const scale = Math.sqrt(activeScale) * Math.sqrt(Math.max(activeScale, distances[entering]!));
    if (kktViolation <= tolerance && (stationarity <= 32 * Number.EPSILON * scale || active.includes(entering))) {
      return {
        weights, objective: dot(residual, residual), predictorWeights: [...predictorWeights],
        kktViolation, stationarity, complementarity, feasibility, iterations: iteration,
      };
    }
    if (active.includes(entering)) {
      // Roundoff at large predictor scales can exhaust refinement. Changing
      // which weight is eliminated gives an equivalent triangular system.
      if (++reanchors >= active.length) break;
      active.push(active.shift()!);
    } else {
      reanchors = 0;
      active.push(entering);
    }

    // Walk to the face minimizer, dropping the first blocking donor at each
    // boundary. A strictly improving entrant expands the old affine hull.
    while (true) {
      const candidate = affineMinimum(active.map(i => points[i]!));
      let step = 1, blocker = -1;
      for (const [j, i] of active.entries()) {
        if (candidate[j]! >= 0) continue;
        const limit = weights[i]! / (weights[i]! - candidate[j]!);
        if (limit <= step) {
          step = limit;
          blocker = i;
        }
      }
      for (const [j, i] of active.entries()) {
        weights[i] = i === blocker ? 0 : Math.max(0, (1 - step) * weights[i]! + step * candidate[j]!);
      }
      active = active.filter(i => weights[i]! > 0);
      if (blocker < 0) break;
    }
  }
  throw new RangeError('Simplex KKT tolerance not attained');
}

interface Series {
  treated: Vector;
  donors: Matrix;
}

export interface SyntheticPanel extends Series {
  prePeriods: number;
  /** Optional fixed baseline predictors known before any placebo onset.
   * Otherwise use the pre-treatment outcome history. */
  predictors?: Series;
}

export interface SyntheticOptions extends SimplexOptions {
  /** Outer search over V. Validate lagged outcomes by leaving one period
   * out at a time. For fixed predictors, minimize pre-treatment RMSPE. */
  predictorWeightGrid?: Matrix;
}

function validatePanel({ treated, donors, prePeriods, predictors }: SyntheticPanel) {
  if (integer(prePeriods) >= treated.length) throw new RangeError('Missing post-treatment periods');
  vector(treated, treated.length);
  integer(donors.length);
  for (const donor of donors) vector(donor, treated.length);
  if (predictors && predictors.donors.length !== donors.length) throw new RangeError('Missing donor predictors');
}

function fitSynthetic(panel: SyntheticPanel, options: SyntheticOptions) {
  const { treated, donors, prePeriods, predictors } = panel;
  const { predictorWeightGrid: grid, ...fixed } = options;
  const pre = (xs: Vector) => xs.slice(0, prePeriods);
  const x = predictors ?? { treated: pre(treated), donors: donors.map(pre) };
  function fit(v: Vector) {
    return solveSyntheticWeights(x.treated, x.donors, { ...fixed, predictorWeights: v });
  }
  if (grid !== undefined) {
    integer(grid.length);
    if (fixed.predictorWeights !== undefined) throw new RangeError('Specify either fixed or tuned importance');
    let best = Infinity;
    for (const v of grid) {
      const loss = predictors
        ? subtract(pre(treated), combine(donors.map(pre), fit(v).weights))
        : pre(treated).map((y, t) => {
          const { weights } = fit(v.map((a, i) => i === t ? 0 : a));
          return y - dot(weights, donors.map(row => row[t]!));
        });
      const score = dot(loss, loss);
      if (score < best) {
        best = score;
        fixed.predictorWeights = v;
      }
    }
  }
  const solution = solveSyntheticWeights(x.treated, x.donors, fixed);
  const { weights } = solution;
  const counterfactual = combine(donors, weights);
  const gaps = subtract(treated, counterfactual);
  const post = gaps.slice(prePeriods);
  const preRmspe = norm(pre(gaps)) / Math.sqrt(prePeriods);
  const postRmspe = norm(post) / Math.sqrt(post.length);
  // A perfect fit in both windows is a null tie. Treat only roundoff at
  // the scale of the corresponding window as zero for the ratio.
  function exact(start: number, end: number) {
    return gaps.slice(start, end).every((gap, i) => Math.abs(gap) <= 64 * Number.EPSILON
      * Math.max(Math.abs(treated[start + i]!), dot(weights, donors.map(row => Math.abs(row[start + i]!)))));
  }
  const rmspeRatio = exact(0, prePeriods) ? (exact(prePeriods, gaps.length) ? 1 : Infinity) : postRmspe / preRmspe;
  return {
    ...solution, counterfactual, gaps, preRmspe, postRmspe, rmspeRatio,
    att: mean(post), effectiveDonors: 1 / dot(weights, weights),
  };
}

function reassign(panel: SyntheticPanel, index: number, omit = false): SyntheticPanel {
  function swap({ treated, donors }: Series) {
    const rest = donors.filter((_, j) => j !== index);
    return omit ? { treated, donors: rest } : { treated: donors[index]!, donors: [treated, ...rest] };
  }
  const result = { ...swap(panel), prePeriods: panel.prePeriods };
  return panel.predictors ? { ...result, predictors: swap(panel.predictors) } : result;
}

/** Leave-one-out bounds describe refitted ATTs, not a sampling interval. */
export function syntheticControl(panel: SyntheticPanel, options: SyntheticOptions = {}) {
  validatePanel(panel);
  const result = fitSynthetic(panel, options);
  const attByDonor = panel.donors.length === 1 ? []
    : panel.donors.map((_, i) => fitSynthetic(reassign(panel, i, true), options).att);
  const leaveOneOut = attByDonor.length
    ? { attByDonor, lower: Math.min(...attByDonor), upper: Math.max(...attByDonor) } : null;
  return { ...result, leaveOneOut };
}

function atLeast(x: number, threshold: number) {
  return x >= threshold || (Number.isFinite(threshold) && threshold - x <= 1e-12 * Math.abs(threshold));
}

/** Exact right-tail rank over all possible treated units. Refit V for each
 * assignment and retain the observed unit in both reference distributions. */
export function inSpacePlacebo(panel: SyntheticPanel, options: SyntheticOptions = {}, preFitMultiplier = 5) {
  validatePanel(panel);
  if (finite(preFitMultiplier) < 1) throw new RangeError('Expected pre-fit multiplier >= 1');
  const { preRmspe, rmspeRatio } = fitSynthetic(panel, options);
  const placebos = panel.donors.map((_, i) => {
    const fit = fitSynthetic(reassign(panel, i), options);
    return { preRmspe: fit.preRmspe, postRmspe: fit.postRmspe, rmspeRatio: fit.rmspeRatio, att: fit.att };
  });
  const retained = placebos.filter(p => atLeast(preFitMultiplier * preRmspe, p.preRmspe));
  const rank = (rows: typeof placebos) => (1 + rows.filter(p => atLeast(p.rmspeRatio, rmspeRatio)).length) / (1 + rows.length);
  return { rmspeRatio, placebos, retainedDonors: retained.length, pValue: rank(placebos), filteredPValue: rank(retained) };
}

/** Backdate onset and discard all actually treated periods before any fit. */
export function inTimePlacebo(panel: SyntheticPanel, backdatedPrePeriods: number, options: SyntheticOptions = {}) {
  validatePanel(panel);
  if (integer(backdatedPrePeriods) >= panel.prePeriods) throw new RangeError('Expected earlier placebo onset');
  const prefix = (row: Vector) => row.slice(0, panel.prePeriods);
  const truncated = {
    ...panel, treated: prefix(panel.treated), donors: panel.donors.map(prefix), prePeriods: backdatedPrePeriods,
  };
  const subset = { ...options };
  if (!panel.predictors) {
    const cut = (v: Vector) => {
      vector(v, panel.prePeriods);
      return v.slice(0, backdatedPrePeriods);
    };
    if (options.predictorWeights) subset.predictorWeights = cut(options.predictorWeights);
    if (options.predictorWeightGrid) subset.predictorWeightGrid = options.predictorWeightGrid.map(cut);
  }
  return { ...fitSynthetic(truncated, subset), ...inSpacePlacebo(truncated, subset) };
}

// Q(df/2, statistic/2). Sum the lower incomplete gamma series near zero,
// and evaluate the upper tail directly by continued fraction otherwise.
function chiSquareTail(statistic: number, df: number) {
  if (statistic === 0) return 1;
  if (statistic === Infinity) return 0;
  const x = statistic / 2, a = df / 2;
  const scale = Math.exp(a * Math.log(x) - x - logGamma(a));
  if (x < a + 1) {
    let term = 1 / a, total = term;
    for (let i = 1; i < 10000; i++) {
      term *= x / (a + i);
      total += term;
      if (term <= Number.EPSILON * total) return Math.max(0, 1 - total * scale);
    }
  } else {
    let b = x + 1 - a, c = 1e300, d = 1 / b, fraction = d;
    for (let i = 1; i < 10000; i++) {
      const numerator = i * (a - i);
      b += 2;
      d = 1 / (b + numerator * d);
      c = b + numerator / c;
      const ratio = c * d;
      fraction *= ratio;
      if (Math.abs(ratio - 1) < 1e-15) return finite(scale * fraction);
    }
  }
  throw new RangeError('Chi-square tail failed to converge');
}

// Z² is chi-square with one degree of freedom.
function criticalValue(alpha: number) {
  probability(alpha);
  if (alpha === 0.05) return 1.959963984540054;
  let lo = 0, hi = 40;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (chiSquareTail(mid * mid, 1) > alpha) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

function interval(estimate: number, standardError: number, critical: number) {
  const radius = standardError * critical;
  return { lower: finite(estimate - radius), upper: finite(estimate + radius) };
}

function shuffle<T>(values: readonly T[], random: () => number) {
  const result = [...values];
  for (let i = result.length - 1; i > 0; i--) {
    const limit = 2 ** 32 - (2 ** 32 % (i + 1));
    let draw;
    do { draw = random() * 2 ** 32; } while (draw >= limit);
    const j = draw % (i + 1);
    [result[i], result[j]] = [result[j]!, result[i]!];
  }
  return result;
}

function design(rows: readonly { covariates?: Vector }[]) {
  const p = rows[0]?.covariates?.length ?? 0;
  return rows.map(({ covariates = [] }) => {
    vector(covariates, p);
    return [1, ...covariates];
  });
}

function bounds(epsilon: number) {
  if (probability(epsilon) >= 0.5 || 1 - epsilon === 1) throw new RangeError('Invalid propensity bounds');
  return (p: number) => Math.min(1 - epsilon, Math.max(epsilon, p));
}

// Factor X'WX + ridge I once for both the Newton step and the derivative
// of the fitted nuisance model. The first column is an unpenalized constant.
function factor(x: Matrix, weights: Vector, ridge: number) {
  const p = x[0]!.length;
  const lower = indices(p).map(() => zeros(p));
  for (let i = 0; i < p; i++) {
    for (let j = 0; j <= i; j++) {
      const raw = sum(x.map((row, k) => row[i]! * row[j]! * weights[k]!)) + (i && i === j ? ridge : 0);
      let value = raw;
      for (let k = 0; k < j; k++) value -= lower[i]![k]! * lower[j]![k]!;
      if (i === j && value <= Number.EPSILON * p * raw) {
        throw new RangeError('Singular regression design, specify a positive ridge');
      }
      lower[i]![j] = finite(i === j ? Math.sqrt(value) : value / lower[j]![j]!);
    }
  }
  return (rhs: Vector) => {
    const result = [...rhs];
    for (let i = 0; i < p; i++) {
      for (let j = 0; j < i; j++) result[i]! -= lower[i]![j]! * result[j]!;
      result[i] = finite(result[i]! / lower[i]![i]!);
    }
    for (let i = p - 1; i >= 0; i--) {
      for (let j = i + 1; j < p; j++) result[i]! -= lower[j]![i]! * result[j]!;
      result[i] = finite(result[i]! / lower[i]![i]!);
    }
    return result;
  };
}

function regression(design: Matrix, response: Vector, ridge: number, logistic = false) {
  nonnegative(ridge);
  // Center on training rows only. This preserves the unpenalized intercept
  // and avoids ill-conditioning from large common feature offsets.
  const center = design[0]!.map((_, j) => j ? mean(design.map(row => row[j]!)) : 0);
  const x = design.map(row => subtract(row, center));
  const offset = logistic ? 0 : mean(response);
  const y = response.map(v => v - offset);
  const penalty = (beta: Vector) => beta.map((b, i) => i ? b * ridge : 0);
  function loss(beta: Vector) {
    const likelihood = x.map((row, i) => -logSigmoid((y[i] ? 1 : -1) * dot(row, beta)));
    return finite(sum(likelihood) + dot(beta, penalty(beta)) / 2);
  }
  let beta = zeros(x[0]!.length);
  for (let step = 0; step < 100; step++) {
    const linear = (row: Vector) => logistic ? sigmoid(dot(row, beta)) : dot(row, beta);
    // Evaluate both tails directly. Forming 1 - sigmoid(z) loses the
    // residual and the Hessian for nearly separated treatment arms.
    const logits = logistic ? x.map(row => dot(row, beta)) : [];
    const solve = factor(x, x.map((_, i) => logistic ? sigmoid(logits[i]!) * sigmoid(-logits[i]!) : 1), ridge);
    const residual = logistic ? logits.map((z, i) => y[i] ? sigmoid(-z) : -sigmoid(z)) : y;
    const direction = solve(subtract(combine(x, residual), penalty(beta)));
    if (!logistic || x.every(row => Math.abs(dot(row, direction)) <= 1e-11)) {
      if (!logistic) beta = direction;
      const predict = (row: Vector) => finite(offset + linear(subtract(row, center)));
      const errors = logistic ? residual : subtract(y, x.map(linear));
      // Derivative of a scalar estimand through the fitted coefficients.
      // Center the scores to account for the fixed total penalty.
      function influence(gradient: Vector) {
        const projected = solve(subtract(gradient, center, gradient[0]!));
        const scores = x.map((row, i) => dot(row, projected) * errors[i]!);
        const average = mean(scores);
        return scores.map(s => s - average);
      }
      return { predict, influence };
    }
    let rate = 1;
    const current = loss(beta);
    while (loss(subtract(beta, direction, -rate)) > current + 1e-14 * (1 + current)) {
      rate /= 2;
      if (rate < 1e-12) throw new RangeError('Logistic line search failed');
    }
    beta = subtract(beta, direction, -rate);
  }
  throw new RangeError('Logistic regression failed to converge');
}

export interface PanelUnit {
  outcomes: Vector;
  /** Index of first treated period. null and +Infinity denote never treated. */
  cohort: number | null;
  covariates?: Vector;
}

export interface DiDOptions {
  method?: 'OR' | 'IPW' | 'DR';
  controlGroup?: 'never-treated' | 'not-yet-treated';
  basePeriod?: 'universal' | 'varying';
  ridge?: number;
  epsilon?: number;
  alpha?: number;
  bootstrapSamples?: number;
  multiplier?: 'mammen' | 'rademacher';
  seed?: number;
}

interface Contrast {
  att: number;
  /** Empirical influence function on the full panel, in input order. */
  influenceFunction: Vector;
}

function normalized(values: Vector) {
  const total = sum(values);
  return values.map(v => finite(v / total));
}

function weightedMean(values: Vector, weights: Vector) {
  const anchor = values[0]!;
  return finite(anchor + dot(values.map(v => v - anchor), weights));
}

// Sant'Anna-Zhao panel score on cohort g and its eligible controls.
// OR uses the treated residual mean. IPW omits outcome regression. DR
// subtracts a normalized odds-weighted control residual mean from OR.
function groupContrast(
  x: Matrix, change: Vector, treated: Vector, method: NonNullable<DiDOptions['method']>,
  ridge: number, clip: (p: number) => number,
) {
  const controls = indices(x.length).filter(i => !treated[i]);
  const outcome = method === 'IPW' ? null
    : regression(controls.map(i => x[i]!), controls.map(i => change[i]!), ridge);
  const propensity = method === 'OR' ? null : regression(x, treated, ridge, true);
  const residual = change.map((y, i) => finite(y - (outcome?.predict(x[i]!) ?? 0)));
  const treatedWeights = normalized(treated);
  const raw = x.map(row => propensity?.predict(row) ?? 0.5);
  const probabilities = raw.map(clip);
  const controlWeights = propensity
    ? normalized(probabilities.map((p, i) => treated[i] ? 0 : p / (1 - p))) : zeros(x.length);
  const a = weightedMean(residual, treatedWeights);
  const b = propensity ? weightedMean(residual, controlWeights) : 0;
  const controlTerms = residual.map((r, i) => controlWeights[i]! * (r - b));
  const contributions = residual.map((r, i) => treatedWeights[i]! * (r - a) - controlTerms[i]!);

  // Differentiate both nuisance fits, including the odds denominator.
  // Clipped odds are locally constant beyond the clipping thresholds.
  if (outcome) {
    const gradient = combine(x, subtract(controlWeights, treatedWeights));
    const correction = outcome.influence(gradient);
    controls.forEach((i, k) => { contributions[i]! += correction[k]!; });
  }
  if (propensity) {
    const gradient = combine(x, controlTerms.map((v, i) => raw[i] === probabilities[i] ? -v : 0));
    const correction = propensity.influence(gradient);
    correction.forEach((v, i) => { contributions[i]! += v; });
  }
  return {
    att: finite(a - b), contributions,
    overlapViolations: raw.filter((p, i) => p !== probabilities[i]).length,
  };
}

function estimatePanel(panel: readonly PanelUnit[], options: DiDOptions) {
  const { method = 'DR', controlGroup = 'never-treated', basePeriod = 'universal', ridge = 1e-8, epsilon = 0.01 } = options;
  if (!['OR', 'IPW', 'DR'].includes(method)) throw new RangeError('Invalid DiD method');
  if (!['never-treated', 'not-yet-treated'].includes(controlGroup)) throw new RangeError('Invalid control group');
  if (!['universal', 'varying'].includes(basePeriod)) throw new RangeError('Invalid base period');
  const clip = bounds(epsilon);
  nonnegative(ridge);
  const n = integer(panel.length, 2), periods = integer(panel[0]!.outcomes.length, 2);
  const x = design(panel);
  const adoption = panel.map(({ outcomes, cohort }) => {
    vector(outcomes, periods);
    if (cohort === null || cohort === Infinity) return Infinity;
    if (integer(cohort) >= periods) throw new RangeError('Cohort outside observed periods');
    return cohort;
  });
  const cohorts = [...new Set(adoption.filter(Number.isFinite))].sort((a, b) => a - b);
  const unsupported: { cohort: number; time: number }[] = [];
  const groupTime = cohorts.flatMap(cohort => {
    const treatedCount = adoption.filter(g => g === cohort).length;
    return indices(periods).flatMap(time => {
      const base = time < cohort && basePeriod === 'varying' ? time - 1 : cohort - 1;
      if (base < 0) return [];
      const sample = indices(n).filter(i => {
        const g = adoption[i]!;
        return g === cohort || g === Infinity || (controlGroup === 'not-yet-treated' && g > Math.max(time, base));
      });
      const controlCount = sample.length - treatedCount;
      if (!controlCount) {
        unsupported.push({ cohort, time });
        return [];
      }
      const result = groupContrast(sample.map(i => x[i]!), sample.map(i => {
        const y = panel[i]!.outcomes;
        return finite(y[time]! - y[base]!);
      }), sample.map(i => Number(adoption[i] === cohort)), method, ridge, clip);
      const influenceFunction = zeros(n);
      sample.forEach((i, j) => { influenceFunction[i] = finite(n * result.contributions[j]!); });
      return [{
        cohort, time, basePeriod: base, treatedCount, controlCount, eventTime: time - cohort,
        att: result.att, influenceFunction, overlapViolations: result.overlapViolations,
      }];
    });
  });
  const post = groupTime.filter(row => row.time >= row.cohort);
  if (!post.length) throw new RangeError('No identified post-treatment cells');

  // Cohort shares are estimated. Their derivative contributes an additional
  // (cell ATT - aggregate ATT) for each member of each included cohort.
  function aggregate(rows: readonly (Contrast & { cohort: number; treatedCount: number })[]) {
    const counts = rows.map(r => r.treatedCount);
    const total = sum(counts), weights = normalized(counts);
    const att = weightedMean(rows.map(r => r.att), weights);
    const influenceFunction = combine(rows.map(r => r.influenceFunction), weights);
    for (const row of rows) {
      adoption.forEach((g, i) => {
        if (row.cohort === g) influenceFunction[i]! += n * (row.att - att) / total;
      });
    }
    return { att, influenceFunction };
  }
  const sorted = (values: Vector) => [...new Set(values)].sort((a, b) => a - b);
  const eventStudy = sorted(groupTime.map(r => r.eventTime)).map(eventTime => ({
    eventTime, ...aggregate(groupTime.filter(r => r.eventTime === eventTime)),
  }));
  const byCalendar = sorted(post.map(r => r.time)).map(time => ({
    time, ...aggregate(post.filter(r => r.time === time)),
  }));
  const byCohort = sorted(post.map(r => r.cohort)).map(cohort => {
    const rows = post.filter(r => r.cohort === cohort);
    return { cohort, treatedCount: rows[0]!.treatedCount, ...aggregate(rows) };
  });
  return { groupTime, eventStudy, byCalendar, byCohort, overall: aggregate(byCohort), unsupported };
}

// Orthogonalize the restrictions themselves. This computes the Wald
// quadratic form without inverting a singular event-study covariance.
// A nonzero restriction with exactly zero remaining variance contradicts H0.
function preTrendTest(rows: readonly Contrast[], alpha: number) {
  if (!rows.length) return null;
  const basis: number[][] = [], scores: number[] = [];
  let contradiction = false;
  for (const row of rows) {
    let v = row.influenceFunction.map(x => x / row.influenceFunction.length);
    let value = row.att;
    const length = norm(v);
    let scale = Math.abs(value);
    for (let pass = 0; pass < 2; pass++) {
      for (const [j, q] of basis.entries()) {
        const coefficient = dot(q, v);
        v = subtract(v, q, coefficient);
        value -= coefficient * scores[j]!;
        scale += Math.abs(coefficient * scores[j]!);
      }
    }
    const residual = norm(v);
    if (residual <= 1e-11 * length) {
      if (Math.abs(value) > 1e-10 * scale) contradiction = true;
    } else {
      basis.push(v.map(x => x / residual));
      scores.push(value / residual);
    }
  }
  const df = scores.length;
  const statistic = contradiction ? Infinity : dot(scores, scores);
  const pValue = chiSquareTail(statistic, df);
  return { statistic, df, pValue, pass: pValue > alpha };
}

/** Callaway-Sant'Anna balanced panel. Overall ATT weights each cohort's
 * post-period mean by its size. Unsupported comparisons are listed explicitly.
 * One multiplier per independent unit is shared by every reported contrast. */
export function staggeredDiD(panel: readonly PanelUnit[], options: DiDOptions = {}) {
  const { alpha = 0.05, bootstrapSamples = 999, multiplier = 'mammen', seed = 0 } = options;
  const z = criticalValue(alpha), random = seededRandom(seed);
  integer(bootstrapSamples, 2);
  if (multiplier !== 'mammen' && multiplier !== 'rademacher') throw new RangeError('Invalid multiplier');
  const { groupTime, eventStudy, byCalendar, byCohort, overall, unsupported } = estimatePanel(panel, options);
  const pre = eventStudy.filter(r => r.eventTime < 0 && (options.basePeriod === 'varying' || r.eventTime !== -1));
  const preTrends = preTrendTest(pre, alpha);
  const contrasts = [...groupTime, ...eventStudy, ...byCalendar, ...byCohort, overall];
  const standardized = contrasts.flatMap(({ influenceFunction }) => {
    const length = norm(influenceFunction);
    return length ? [influenceFunction.map(v => v / length)] : [];
  });
  const root = Math.sqrt(5);
  function draw() {
    if (multiplier === 'rademacher') return random() < 0.5 ? -1 : 1;
    return random() < (1 + 1 / root) / 2 ? (1 - root) / 2 : (1 + root) / 2;
  }
  const maxima = Array.from({ length: bootstrapSamples }, () => {
    const multipliers = panel.map(draw);
    let maximum = 0;
    for (const row of standardized) maximum = Math.max(maximum, Math.abs(dot(row, multipliers)));
    return maximum;
  });
  const uniformCriticalValue = computePercentile(maxima.sort((a, b) => a - b), 100 * (1 - alpha));
  function inference<T extends Contrast>(row: T) {
    const standardError = norm(row.influenceFunction) / panel.length;
    return {
      ...row, standardError, ci: interval(row.att, standardError, z),
      uniformBand: interval(row.att, standardError, uniformCriticalValue),
    };
  }
  return {
    groupTime: groupTime.map(inference), eventStudy: eventStudy.map(inference),
    byCohort: byCohort.map(inference), byCalendar: byCalendar.map(inference),
    overall: inference(overall), preTrends, uniformCriticalValue, unsupported,
  };
}

export interface AIPWObservation {
  treatment: 0 | 1;
  outcome: number;
  covariates?: Vector;
}

export interface AIPWPrediction extends AIPWObservation {
  propensity: number;
  mu0: number;
  mu1: number;
}

export interface AIPWOptions {
  epsilon?: number;
  /** Trimming changes the target to the retained population. */
  overlap?: 'clip' | 'trim';
  alpha?: number;
}

export interface CrossFitOptions extends AIPWOptions {
  folds?: number;
  seed?: number;
  ridge?: number;
}

/** Ding-VanderWeele E-value on the risk ratio scale. */
export function eValue(riskRatio: number) {
  if (finite(riskRatio) <= 0) throw new RangeError('Expected positive risk ratio');
  const r = Math.max(riskRatio, 1 / riskRatio);
  return finite(r + Math.sqrt(r) * Math.sqrt(r - 1));
}

function arms(rows: readonly AIPWObservation[]) {
  const treated: number[] = [], control: number[] = [];
  for (const [i, row] of rows.entries()) {
    if (row.treatment !== 0 && row.treatment !== 1) throw new RangeError('Expected binary treatment');
    finite(row.outcome);
    (row.treatment ? treated : control).push(i);
  }
  if (!treated.length || !control.length) throw new RangeError('Require both treatment arms');
  return { treated, control };
}

/** ATE with supplied nuisance predictions. Hajek weights sum to one per
 * arm. Weights and propensities use input order. The EIF and its variance
 * refer to retained rows only, indexed by retainedIndices. */
export function plugInAIPW(rows: readonly AIPWPrediction[], options: AIPWOptions = {}) {
  const { epsilon = 0.01, overlap = 'clip', alpha = 0.05 } = options;
  const clip = bounds(epsilon), z = criticalValue(alpha);
  if (overlap !== 'clip' && overlap !== 'trim') throw new RangeError('Invalid overlap policy');
  const original = arms(rows), x = design(rows);
  let below = 0, above = 0;
  const retainedIndices: number[] = [];
  const propensities = rows.map(({ propensity, mu0, mu1 }, i) => {
    finite(mu0);
    finite(mu1);
    if (nonnegative(propensity) > 1) throw new RangeError('Invalid propensity score');
    if (propensity < epsilon) below++;
    if (propensity > 1 - epsilon) above++;
    const p = clip(propensity);
    if (p === propensity || overlap === 'clip') retainedIndices.push(i);
    return p;
  });
  const retained = retainedIndices.map(i => rows[i]!);
  const { treated, control } = arms(retained);
  const n = retained.length;
  const stabilizedWeights = zeros(rows.length), hajekWeights = zeros(rows.length);
  function reweight(group: Vector) {
    const raw = group.map(k => {
      const i = retainedIndices[k]!, p = propensities[i]!;
      return 1 / (rows[i]!.treatment ? p : 1 - p);
    });
    const weights = normalized(raw);
    group.forEach((k, j) => {
      const i = retainedIndices[k]!;
      stabilizedWeights[i] = raw[j]! * group.length / n;
      hajekWeights[i] = weights[j]!;
    });
    return 1 / dot(weights, weights);
  }
  const effectiveSampleSize = { treated: reweight(treated), control: reweight(control) };

  // Hold the original pooled within-arm SD fixed across the two contrasts.
  // Distinct constant arms have an infinite standardized difference.
  const balance = x[0]!.slice(1).map((_, j) => {
    function moments(group: Vector) {
      const values = group.map(i => x[i]![j + 1]!);
      const center = mean(values);
      const variance = sum(values.map(v => (v - center) ** 2)) / Math.max(1, group.length - 1);
      const weighted = weightedMean(values, group.map(i => hajekWeights[i]!));
      return { center, variance, weighted };
    }
    const a = moments(original.treated), b = moments(original.control);
    const sd = Math.sqrt((a.variance + b.variance) / 2);
    const smd = (delta: number) => delta === 0 ? 0 : delta / sd;
    return { before: smd(a.center - b.center), after: smd(a.weighted - b.weighted) };
  });

  const controlScores: number[] = [], treatedScores: number[] = [];
  for (const i of retainedIndices) {
    const { treatment, outcome, mu0, mu1 } = rows[i]!;
    const p = propensities[i]!;
    controlScores.push(finite(mu0 + (treatment ? 0 : (outcome - mu0) / (1 - p))));
    treatedScores.push(finite(mu1 + (treatment ? (outcome - mu1) / p : 0)));
  }
  const scores = subtract(treatedScores, controlScores), ate = mean(scores);
  const influenceFunction = scores.map(s => s - ate);
  const influenceVariance = dot(influenceFunction, influenceFunction) / (n - 1);
  const variance = influenceVariance / n, standardError = Math.sqrt(variance);
  const mean0 = mean(controlScores), mean1 = mean(treatedScores);
  // A risk ratio cannot be inferred from an arbitrary score difference.
  const risks = retained.every(r => r.outcome === 0 || r.outcome === 1)
    && mean0 > 0 && mean1 > 0 && mean0 <= 1 && mean1 <= 1;
  const riskRatio = risks ? finite(mean1 / mean0) : null;
  return {
    ate, mean0, mean1, influenceFunction, influenceVariance, variance, standardError,
    ci: interval(ate, standardError, z), riskRatio, eValue: riskRatio === null ? null : eValue(riskRatio),
    rawPropensities: rows.map(r => r.propensity), propensities, retainedIndices, below, above,
    overlapViolations: below + above, trimmed: rows.length - n, effectiveSampleSize,
    stabilizedWeights, hajekWeights, balance,
  };
}

/** Shuffle each treatment arm separately and rotate fold assignments within
 * the arm. Every prediction uses only the other folds, including the intercept.
 * The ridge applies to summed losses and excludes intercepts. */
export function crossFittedAIPW(rows: readonly AIPWObservation[], options: CrossFitOptions = {}) {
  const { treated, control } = arms(rows);
  const limit = Math.min(treated.length, control.length);
  const { folds = Math.min(5, limit), seed = 0, ridge = 1e-6 } = options;
  if (integer(folds, 2) > limit) throw new RangeError('Too many folds for the smaller arm');
  const random = seededRandom(seed), x = design(rows);
  const foldIds = zeros(rows.length);
  for (const group of [treated, control]) {
    shuffle(group, random).forEach((i, j) => { foldIds[i] = j % folds; });
  }
  const predictions: AIPWPrediction[] = [];
  for (let fold = 0; fold < folds; fold++) {
    const train = indices(rows.length).filter(i => foldIds[i] !== fold);
    const propensity = regression(train.map(i => x[i]!), train.map(i => rows[i]!.treatment), ridge, true);
    function outcome(arm: 0 | 1) {
      const group = train.filter(i => rows[i]!.treatment === arm);
      return regression(group.map(i => x[i]!), group.map(i => rows[i]!.outcome), ridge);
    }
    const model0 = outcome(0), model1 = outcome(1);
    foldIds.forEach((id, i) => {
      if (id !== fold) return;
      const row = x[i]!;
      predictions[i] = {
        ...rows[i]!, propensity: propensity.predict(row), mu0: model0.predict(row), mu1: model1.predict(row),
      };
    });
  }
  return { ...plugInAIPW(predictions, options), predictions, foldIds };
}

export interface PermutationOptions {
  permutations?: number;
  seed?: number;
}

// Two-sided Fisher test under exchangeable assignment and a sharp null.
// Recompute the statistic, including nuisance fits, on every shuffled label
// vector. The plus-one correction includes the observed assignment once.
function fisher<T>(labels: readonly T[], evaluate: (labels: readonly T[]) => number, options: PermutationOptions) {
  const { permutations = 999, seed = 0 } = options;
  integer(permutations);
  const random = seededRandom(seed);
  const observed = evaluate(labels);
  const distribution = Array.from({ length: permutations }, () => evaluate(shuffle(labels, random)));
  const extreme = distribution.filter(x => atLeast(Math.abs(x), Math.abs(observed))).length;
  return { observed, distribution, extreme, pValue: (1 + extreme) / (permutations + 1) };
}

/** Permute whole adoption histories, preserving cohort sizes and unit paths. */
export function fisherPermutationDiD(panel: readonly PanelUnit[], options: DiDOptions & PermutationOptions = {}) {
  return fisher(panel.map(row => row.cohort), labels => {
    const sample = panel.map((row, i) => ({ ...row, cohort: labels[i]! }));
    return estimatePanel(sample, options).overall.att;
  }, options);
}

/** Preserve arm counts. Rebuild stratified folds for each assignment. */
export function fisherPermutationAIPW(rows: readonly AIPWObservation[], options: CrossFitOptions & PermutationOptions = {}) {
  return fisher(rows.map(row => row.treatment), labels => {
    const sample = rows.map((row, i) => ({ ...row, treatment: labels[i]! }));
    return crossFittedAIPW(sample, options).ate;
  }, options);
}

export interface UpgradeAblationInput {
  synthetic: SyntheticPanel;
  panel: readonly PanelUnit[];
  samples: readonly AIPWObservation[];
}

export interface UpgradeAblationOptions extends PermutationOptions {
  alpha?: number;
  synthetic?: SyntheticOptions;
  did?: Omit<DiDOptions, 'alpha' | 'seed'>;
  aipw?: Omit<CrossFitOptions, 'alpha' | 'seed'>;
  backdatedPrePeriods?: number;
  preFitMultiplier?: number;
}

export type UpgradeDecision = 'SHIP' | 'HOLD' | 'ROLLBACK' | 'INSUFFICIENT_IDENTIFICATION';

/** Higher outcomes favor the upgrade. Supply comparable outcome scales,
 * credible parallel trends, and exchangeable assignments for Fisher tests.
 * ATT and ATE may target different populations, so compare directions only.
 * Require both spatial ranks and both Fisher tests to reject. A backdated
 * rejection, missing lead comparison or failed overlap blocks identification. */
export function evaluateUpgradeCausalAblation(input: UpgradeAblationInput, options: UpgradeAblationOptions = {}) {
  const { alpha = 0.05, seed = 0, permutations = 999, backdatedPrePeriods, preFitMultiplier = 5 } = options;
  const didOptions = { ...options.did, alpha, seed };
  const aipwOptions = { ...options.aipw, alpha, seed };
  const synthetic = syntheticControl(input.synthetic, options.synthetic);
  const did = staggeredDiD(input.panel, didOptions);
  const aipw = crossFittedAIPW(input.samples, aipwOptions);
  const inSpace = inSpacePlacebo(input.synthetic, options.synthetic, preFitMultiplier);
  const onset = backdatedPrePeriods ?? input.synthetic.prePeriods - 1;
  const lagTuning = !input.synthetic.predictors && options.synthetic?.predictorWeightGrid !== undefined;
  const missingWindow = backdatedPrePeriods === undefined && onset < (lagTuning ? 2 : 1);
  const inTime = missingWindow ? null : inTimePlacebo(input.synthetic, onset, options.synthetic);
  const didPermutation = fisherPermutationDiD(input.panel, { ...didOptions, permutations });
  const aipwPermutation = fisherPermutationAIPW(input.samples, { ...aipwOptions, permutations });
  const direction = Math.sign(synthetic.att);
  const signAgreement = direction !== 0 && direction === Math.sign(did.overall.att) && direction === Math.sign(aipw.ate);
  const ciAgreement = signAgreement && [did.overall.ci, aipw.ci].every(ci =>
    direction > 0 ? ci.lower > 0 : ci.upper < 0);
  const loo = synthetic.leaveOneOut;
  const donorStability = loo !== null && (direction > 0 ? loo.lower > 0 : direction < 0 && loo.upper < 0);
  const preTrendPass = did.preTrends?.pass ?? false;
  const overlapPass = aipw.overlapViolations === 0 && did.groupTime.every(cell => cell.overlapViolations === 0);
  const supportPass = did.unsupported.length === 0;
  const backdatePass = inTime !== null && inTime.pValue > alpha;
  const placeboPass = backdatePass && inSpace.pValue <= alpha && inSpace.filteredPValue <= alpha;
  const permutationPass = didPermutation.pValue <= alpha && aipwPermutation.pValue <= alpha;
  const identified = preTrendPass && overlapPass && supportPass && backdatePass;
  const decision: UpgradeDecision = !identified ? 'INSUFFICIENT_IDENTIFICATION'
    : !(ciAgreement && donorStability && placeboPass && permutationPass) ? 'HOLD'
    : direction > 0 ? 'SHIP' : 'ROLLBACK';
  return {
    decision, alpha, synthetic, did, aipw, inSpace, inTime, didPermutation, aipwPermutation,
    diagnostics: {
      preTrendPass, overlapPass, supportPass, backdatePass, placeboPass,
      permutationPass, signAgreement, ciAgreement, donorStability,
    },
  };
}
