/** Offline paired-judge diagnostics. A and B denote the displayed slots unless
 * explicitly aligned to an item. Ties split one win equally for rate estimates. */
import { seededRandom } from './seeded-random.js';
import { computePercentile } from './statistical-conventions.js';
import { sigmoid } from './unummind-curriculum-dpo.js';

type DsLabel = string | number;
interface DsAnnotation { itemId: string; raterId: string; label: DsLabel }
interface DsOptions {
  categories?: readonly DsLabel[];
  maxIterations?: number;
  tolerance?: number;
  priorSmoothing?: number;
  confusionSmoothing?: number;
}
function estimateDawidSkene(data: readonly DsAnnotation[], options: DsOptions = {}) {
  const sumArr = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const zerosArr = (n: number) => Array<number>(n).fill(0);
  const normArr = (xs: number[]) => {
    const total = sumArr(xs);
    return xs.map(x => total ? x / total : 1 / xs.length);
  };
  const byItem = new Map<string, Map<string, DsLabel>>();
  const raters = new Set<string>();
  const values: DsLabel[] = [];
  for (const row of data) {
    const item = byItem.get(row.itemId) ?? new Map<string, DsLabel>();
    byItem.set(row.itemId, item);
    if (item.has(row.raterId)) throw new RangeError('Duplicate item/rater pair');
    item.set(row.raterId, row.label);
    raters.add(row.raterId);
    values.push(row.label);
  }
  if (!values.length) throw new RangeError('Expected at least one annotation');
  const categories = options.categories ? [...options.categories] : [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const indices = new Map(categories.map((c, i) => [c, i]));
  const raterIds = [...raters];
  const raterIdx = new Map(raterIds.map((id, i) => [id, i]));
  const units = [...byItem].map(([itemId, item]) => ({
    itemId,
    votes: [...item].map(([id, v]) => {
      const lbl = indices.get(v);
      if (lbl === undefined) throw new RangeError('Unknown category');
      return { r: raterIdx.get(id)!, label: lbl };
    }),
  }));
  const { maxIterations = 200, tolerance = 1e-10, priorSmoothing = 1e-6, confusionSmoothing = 1e-6 } = options;
  if (!Number.isSafeInteger(maxIterations) || maxIterations < 1) throw new RangeError('Invalid iteration limit');
  const K = categories.length;
  let posteriors = units.map(({ votes }) => {
    const counts = zerosArr(K);
    for (const { label: l } of votes) counts[l]!++;
    return normArr(counts);
  });
  const maximize = () => {
    const prior = zerosArr(K).fill(priorSmoothing);
    const counts = raterIds.map(() => categories.map(() => zerosArr(K).fill(confusionSmoothing)));
    units.forEach(({ votes }, i) => {
      posteriors[i]!.forEach((p, k) => {
        prior[k]! += p;
        for (const { r, label: l } of votes) counts[r]![k]![l]! += p;
      });
    });
    return { prevalences: normArr(prior), matrices: counts.map(m => m.map(normArr)) };
  };
  const logLikelihoodHistory: number[] = [];
  let converged = false;
  let maxLikelihoodDrop = 0;
  let logLikelihood = 0;
  let model = maximize();
  for (let iteration = 0; iteration < maxIterations; iteration++) {
    if (iteration) model = maximize();
    const logPrior = model.prevalences.map(Math.log);
    const logMatrices = model.matrices.map(m => m.map(row => row.map(Math.log)));
    logLikelihood = 0;
    posteriors = units.map(({ votes }) => {
      const scores = logPrior.map((pr, k) => {
        let s = pr;
        for (const { r, label: l } of votes) s += logMatrices[r]![k]![l]!;
        return s;
      });
      const peak = Math.max(...scores);
      const masses = scores.map(s => Math.exp(s - peak));
      const total = sumArr(masses);
      logLikelihood += peak + Math.log(total);
      return masses.map(m => m / total);
    });
    let objective = logLikelihood;
    if (priorSmoothing) objective += priorSmoothing * sumArr(logPrior);
    if (confusionSmoothing) for (const m of logMatrices) objective += confusionSmoothing * sumArr(m.map(sumArr));
    if (!Number.isFinite(objective)) throw new RangeError('Nonfinite EM objective');
    const previous = logLikelihoodHistory.at(-1);
    logLikelihoodHistory.push(objective);
    if (previous !== undefined) {
      maxLikelihoodDrop = Math.max(maxLikelihoodDrop, previous - objective);
      if (Math.abs(objective - previous) <= tolerance) { converged = true; break; }
    }
  }
  const { prevalences, matrices } = model;
  const items = units.map(({ itemId }, i) => {
    const posterior = posteriors[i]!;
    const confidence = Math.max(...posterior);
    const entropy = sumArr(posterior.map(p => p ? -p * Math.log(p) : 0));
    return { itemId, posterior, predictedLabel: categories[posterior.indexOf(confidence)]!, confidence, entropy };
  });
  const reliabilityClass = (matrix: number[][], acc: number): 'reliable' | 'noisy' | 'spammer' | 'adversarial' => {
    const chance = 1 / matrix.length;
    const first = matrix[0]!;
    if (matrix.some(row => row.some((v, j) => Math.abs(v - first[j]!) > 0.05))) {
      if (acc < chance - 0.05) return 'adversarial';
      if (acc >= Math.max(0.8, chance)) return 'reliable';
      return 'noisy';
    }
    return 'spammer';
  };
  const raterSummaries = raterIds.map((raterId, r) => {
    const confusionMatrix = matrices[r]!;
    const accuracy = sumArr(prevalences.map((p, k) => p * confusionMatrix[k]![k]!));
    return { raterId, confusionMatrix, accuracy, raterReliabilityClass: reliabilityClass(confusionMatrix, accuracy) };
  });
  return {
    categories, prevalences, items, raters: raterSummaries, logLikelihood, logLikelihoodHistory, converged,
    iterations: logLikelihoodHistory.length, maxLikelihoodDrop, monotoneVerified: maxLikelihoodDrop <= 1e-10,
  };
}

type Vector = readonly number[];
type Matrix = readonly Vector[];
export type ArenaOutcome = 'A_WIN' | 'TIE' | 'B_WIN';

export interface PairwiseComparison {
  a: string;
  b: string;
  /** A fractional outcome is A's share of the win. */
  outcome: ArenaOutcome | number;
  weight?: number;
}

function finite(x: number) {
  if (!Number.isFinite(x)) throw new RangeError('Expected finite values and arithmetic');
  return x;
}

function positive(x: number) {
  if (finite(x) <= 0) throw new RangeError('Expected positive value');
  return x;
}

function nonnegative(x: number) {
  if (finite(x) < 0) throw new RangeError('Expected nonnegative value');
  return x;
}

function probability(x: number) {
  if (nonnegative(x) > 1) throw new RangeError('Expected probability in [0, 1]');
  return x;
}

function integer(x: number, min = 1) {
  if (!Number.isSafeInteger(x) || x < min) throw new RangeError(`Expected integer >= ${min}`);
  return x;
}

function identifier(x: string) {
  if (typeof x !== 'string' || !x.trim()) throw new RangeError('Expected nonempty identifier');
  return x;
}

function label(x: ArenaOutcome) {
  if (x !== 'A_WIN' && x !== 'B_WIN' && x !== 'TIE') throw new RangeError('Invalid arena label');
  return x;
}

function score(outcome: ArenaOutcome | number) {
  if (typeof outcome === 'number') return probability(outcome);
  return label(outcome) === 'A_WIN' ? 1 : outcome === 'TIE' ? 0.5 : 0;
}

function softplus(x: number) {
  return Math.max(0, finite(x)) + Math.log1p(Math.exp(-Math.abs(x)));
}

const zeros = (n: number) => Array<number>(n).fill(0);
const square = (n: number) => Array.from({ length: n }, () => zeros(n));

// Neumaier summation for nearly cancelling contrasts and scores.
class Sum {
  private total = 0;
  private correction = 0;
  add(x: number) {
    const total = this.total;
    const next = total + x;
    this.correction += Math.abs(total) >= Math.abs(x) ? (total - next) + x : (x - next) + total;
    this.total = next;
  }
  get value() {
    return finite(this.total + this.correction);
  }
}

function sum(xs: Vector) {
  const result = new Sum();
  for (const x of xs) result.add(x);
  return result.value;
}

// Preserve constant samples exactly, including their zero sampling variance.
function mean(xs: Vector) {
  return xs.every(x => x === xs[0]) ? xs[0]! : sum(xs) / xs.length;
}

function dot(x: Vector, y: Vector) {
  return sum(x.map((v, i) => v * y[i]!));
}

// Factor once for all right-hand sides. Never silently add regularization
// when a requested unpenalized system is numerically singular.
function cholesky(matrix: Matrix) {
  const n = matrix.length, lower = square(n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let x = matrix[i]![j]!;
      for (let k = 0; k < j; k++) x -= lower[i]![k]! * lower[j]![k]!;
      if (i === j && x <= n * Number.EPSILON * Math.abs(matrix[i]![i]!)) {
        throw new RangeError('Singular or indefinite system, check identifiability or specify a ridge');
      }
      lower[i]![j] = finite(i === j ? Math.sqrt(x) : x / lower[j]![j]!);
    }
  }
  return (rhs: Vector) => {
    const y = [...rhs];
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < i; j++) y[i]! -= lower[i]![j]! * y[j]!;
      y[i] = finite(y[i]! / lower[i]![i]!);
    }
    for (let i = n - 1; i >= 0; i--) {
      for (let j = i + 1; j < n; j++) y[i]! -= lower[j]![i]! * y[j]!;
      y[i] = finite(y[i]! / lower[i]![i]!);
    }
    return y;
  };
}

function solve(matrix: Matrix, rhs: Vector) {
  return cholesky(matrix)(rhs);
}

function inverse(matrix: Matrix) {
  const apply = cholesky(matrix);
  return matrix.map((_, i) => apply(matrix.map((_, j) => Number(i === j))));
}

function groupedPairs(rows: readonly PairwiseComparison[]) {
  integer(rows.length);
  const groups = new Map<string, { a: string; b: string; weights: Sum; winsA: Sum; winsB: Sum; margins: Sum }>();
  for (const row of rows) {
    const { a, b } = row;
    if (identifier(a) === identifier(b)) throw new RangeError('Cannot compare a model to itself');
    const order = a < b ? [a, b] as const : [b, a] as const;
    const key = JSON.stringify(order);
    let group = groups.get(key);
    if (!group) {
      group = { a: order[0], b: order[1], weights: new Sum(), winsA: new Sum(), winsB: new Sum(), margins: new Sum() };
      groups.set(key, group);
    }
    const weight = positive(row.weight ?? 1), p = score(row.outcome);
    group.weights.add(weight);
    // Keep both sufficient statistics. Subtracting wins from total exposure
    // could lose an entire minority win and change directed connectivity.
    group.winsA.add(weight * (a < b ? p : 1 - p));
    group.winsB.add(weight * (a < b ? 1 - p : p));
    group.margins.add(weight * (a < b ? 1 : -1) * (2 * p - 1));
  }
  return Array.from(groups.values(), ({ a, b, weights, winsA, winsB, margins }) => ({
    a, b, weight: weights.value, winsA: winsA.value, winsB: winsB.value,
    rate: winsA.value / weights.value, margin: margins.value,
  }));
}

// Position bias -------------------------------------------------------------

export interface PositionSwap {
  forward: ArenaOutcome;
  /** Raw slots in the second presentation, with the original B displayed first. */
  reverse: ArenaOutcome;
}

export type ConflictPolicy = 'tie' | 'abstain' | 'prefer-decisive';

function swapLabel(x: ArenaOutcome): ArenaOutcome {
  return label(x) === 'TIE' ? 'TIE' : x === 'A_WIN' ? 'B_WIN' : 'A_WIN';
}

/** In the forward candidate orientation. No policy favors the earlier vote. */
export function consolidateSwap({ forward, reverse }: PositionSwap, policy: ConflictPolicy = 'tie'): ArenaOutcome | null {
  const aligned = swapLabel(reverse);
  if (!['tie', 'abstain', 'prefer-decisive'].includes(policy)) throw new RangeError('Invalid conflict policy');
  if (label(forward) === aligned) return forward;
  if (policy === 'abstain') return null;
  if (policy === 'prefer-decisive') {
    if (forward === 'TIE') return aligned;
    if (aligned === 'TIE') return forward;
  }
  return 'TIE';
}

// Two-sided Bin(n, 1/2) tail. Normalize relative to the mode to avoid
// factorial overflow and underflow from starting the recurrence at 2^-n.
function exactSignTest(a: number, b: number) {
  const n = a + b, limit = Math.min(a, b), mode = Math.floor(n / 2);
  if (limit === mode) return 1;
  let mass = 1, total = n % 2 ? 2 : 1, tail = 0;
  for (let k = mode; k > 0 && mass > 0; k--) {
    mass *= k / (n - k + 1);
    total += 2 * mass;
    if (k - 1 <= limit) tail += 2 * mass;
  }
  return tail / total;
}

/** Agreement includes ties. McNemar compares the original candidate's two
 * binary win indicators on fully decisive pairs only. A discordance means
 * the same slot won twice. Both the slot gap and flip asymmetry favor slot
 * one when positive, with denominators 2n and number of flips respectively. */
export function analyzePositionSwaps(rows: readonly PositionSwap[], policy: ConflictPolicy = 'tie') {
  const n = integer(rows.length);
  let agreements = 0, firstWins = 0, secondWins = 0, firstFlips = 0, secondFlips = 0, excluded = 0;
  const consolidated = rows.map(row => {
    const result = consolidateSwap(row, policy);
    if (row.forward === swapLabel(row.reverse)) agreements++;
    for (const outcome of [row.forward, row.reverse]) {
      if (outcome === 'A_WIN') firstWins++;
      if (outcome === 'B_WIN') secondWins++;
    }
    if (row.forward === 'TIE' || row.reverse === 'TIE') excluded++;
    else if (row.forward === row.reverse) {
      if (row.forward === 'A_WIN') firstFlips++;
      else secondFlips++;
    }
    return result;
  });
  const flips = firstFlips + secondFlips, difference = firstFlips - secondFlips;
  return {
    n, agreements, agreementRate: agreements / n, consolidated,
    firstWins, secondWins, ties: 2 * n - firstWins - secondWins,
    firstWinRate: firstWins / (2 * n), secondWinRate: secondWins / (2 * n),
    positionBias: (firstWins - secondWins) / (2 * n),
    firstFlips, secondFlips, flipRate: flips / n, flipAsymmetry: flips ? difference / flips : 0,
    mcnemar: {
      decisivePairs: n - excluded, excluded, discordant: flips,
      chiSquare: flips ? Math.max(0, Math.abs(difference) - 1) ** 2 / flips : 0,
      exactPValue: exactSignTest(firstFlips, secondFlips),
    },
  };
}

// Length controls -----------------------------------------------------------

function logLengthRatio(a: number, b: number) {
  return Math.sign(a - b) * Math.log1p(Math.abs(a - b) / (1 + Math.min(a, b)));
}

export interface VerbosityObservation {
  lenA: number;
  lenB: number;
  /** A's score. Logistic fits accept binary or fractional wins. */
  score: number;
  /** Use a consistent orientation for each model pair. */
  pairId?: string;
  covariates?: Vector;
  /** Optional known offset, on probability or logit scale according to link. */
  btlProbability?: number;
}

export interface VerbosityOptions {
  link?: 'linear' | 'logistic';
  /** Normalized = (A-B)/(A+B), with both empty defined as zero. */
  feature?: 'logRatio' | 'normalized' | 'both';
  fixedEffects?: boolean;
  /** Penalty on slopes only, relative to summed loss. */
  ridge?: number;
  tolerance?: number;
  maxIterations?: number;
}

/**
 * OLS or damped logistic Newton steps with unpenalized pair intercepts.
 * Coefficients list length features (log first if both), then covariates.
 * Remove the fitted probability change from equal lengths to actual lengths,
 * keeping the observation residual, pair effect, BTL offset and other controls.
 * R² is on the score scale (Efron's R² for logistic). SE assumes independent
 * observations. With ridge, uncertainty concerns the penalized estimator and
 * the linear residual variance estimate can include shrinkage bias.
 */
export function fitVerbosityBias(rows: readonly VerbosityObservation[], options: VerbosityOptions = {}) {
  const {
    link = 'linear', feature = 'logRatio', fixedEffects = false, ridge = 0,
    tolerance = 1e-10, maxIterations = 100,
  } = options;
  integer(rows.length);
  nonnegative(ridge);
  positive(tolerance);
  integer(maxIterations);
  if (!['linear', 'logistic'].includes(link) || !['logRatio', 'normalized', 'both'].includes(feature)
    || typeof fixedEffects !== 'boolean') throw new RangeError('Invalid verbosity model');
  const logistic = link === 'logistic', lengthTerms = feature === 'both' ? 2 : 1;
  const d = lengthTerms + (rows[0]!.covariates?.length ?? 0);
  const groups = new Map<string | null, number>();
  const data = rows.map(({ lenA: a, lenB: b, score, pairId, covariates = [], btlProbability: p }) => {
    nonnegative(a);
    nonnegative(b);
    const y = logistic ? probability(score) : finite(score);
    const pair = fixedEffects ? identifier(pairId ?? '') : null;
    if (!groups.has(pair)) groups.set(pair, groups.size);
    const x: number[] = [];
    if (feature !== 'normalized') x.push(logLengthRatio(a, b));
    const scale = Math.max(a, b);
    if (feature !== 'logRatio') x.push(scale === 0 ? 0 : ((a - b) / scale) / (a / scale + b / scale));
    if (covariates.length + x.length !== d) throw new RangeError('Inconsistent covariate count');
    for (const v of covariates) x.push(finite(v));
    let offset = 0;
    if (p !== undefined) offset = logistic ? finite(Math.log(probability(p)) - Math.log1p(-p)) : probability(p);
    return { x, y, offset, group: groups.get(pair)! };
  });

  // Eliminate intercepts by centering within each pair at current IRLS weights.
  // This Schur complement has dimension d even with thousands of pairs.
  function equations(z: Vector, beta: Vector) {
    const mass = zeros(groups.size), errors = zeros(groups.size);
    const means = Array.from(groups, () => zeros(d));
    const working = data.map(({ x, y, group: g }, i) => {
      const p = z[i]!, w = logistic ? sigmoid(p) * sigmoid(-p) : 1;
      const error = logistic ? y * sigmoid(-p) - (1 - y) * sigmoid(p) : y - p;
      mass[g]! += w;
      errors[g]! += error;
      // Incremental means keep constant (even non-dyadic) columns exactly flat.
      if (w > 0) x.forEach((v, j) => { means[g]![j]! += (v - means[g]![j]!) * (w / mass[g]!); });
      return { w, error };
    });
    mass.forEach(positive);
    const information = square(d), gradient = beta.map(v => -ridge * v);
    data.forEach(({ x, group }, i) => {
      const { w, error } = working[i]!;
      const centered = x.map((v, j) => v - means[group]![j]!);
      const residual = error - w * (errors[group]! / mass[group]!);
      centered.forEach((v, j) => {
        gradient[j]! += v * residual;
        centered.forEach((u, k) => { information[j]![k]! += w * v * u; });
      });
    });
    const penalized = information.map((row, j) => row.map((v, k) => j === k ? v + ridge : v));
    return { penalized, information, gradient, means, mass, errors };
  }

  function loss(z: Vector, b: Vector) {
    return finite(sum(z.map((v, i) => {
      const y = data[i]!.y;
      return y * softplus(-v) + (1 - y) * softplus(v);
    })) + 0.5 * ridge * dot(b, b));
  }

  let coefficients = zeros(d), alpha = zeros(groups.size);
  let z = data.map(row => row.offset);
  let converged = false, iterations = 0;
  while (iterations < maxIterations) {
    const { penalized, gradient, means, mass, errors } = equations(z, coefficients);
    const db = solve(penalized, gradient);
    const da = means.map((mean, g) => finite(errors[g]! / mass[g]! - dot(mean, db)));
    const dz = data.map(({ x, group }) => finite(da[group]! + dot(x, db)));
    // A separating direction can have tiny gradient but persistent logit steps.
    if (logistic && dz.every(v => Math.abs(v) <= tolerance)) {
      converged = true;
      break;
    }
    let step = 1;
    const trial = () => ({
      b: coefficients.map((v, j) => finite(v + step * db[j]!)),
      predictors: z.map((v, i) => finite(v + step * dz[i]!)),
    });
    let next = trial();
    if (logistic) {
      const decrease = dot(gradient, db) + sum(errors.map((e, g) => e * e / mass[g]!));
      const current = loss(z, coefficients), roundoff = 16 * Number.EPSILON * Math.max(1, current);
      while (loss(next.predictors, next.b) > current - 0.25 * step * decrease + roundoff) {
        step /= 2;
        if (step < Number.EPSILON) throw new RangeError('Logistic line search stalled');
        next = trial();
      }
    }
    coefficients = next.b;
    alpha = alpha.map((v, g) => finite(v + step * da[g]!));
    z = next.predictors;
    iterations++;
    if (!logistic) {
      converged = true;
      break;
    }
  }

  const slope = coefficients[0]!, fitted = logistic ? z.map(sigmoid) : z;
  const average = mean(data.map(row => row.y));
  const sse = sum(data.map(({ y }, i) => (y - fitted[i]!) ** 2));
  const tss = sum(data.map(({ y }) => (y - average) ** 2));
  const debiasedProbabilities = data.map(({ x, y }, i) => {
    const effect = dot(x.slice(0, lengthTerms), coefficients.slice(0, lengthTerms));
    const change = logistic ? fitted[i]! - sigmoid(z[i]! - effect) : effect;
    return Math.max(0, Math.min(1, finite(y - change)));
  });

  // Sampling covariance V I V, V=(I+ridge Id)^-1. For the linear smoother
  // H, tr((Id-H)^2) = n - groups - d + ridge² tr(V²).
  let standardError: number | null = null;
  if (converged) {
    const { information, penalized } = equations(z, coefficients);
    const v = inverse(penalized), first = v[0]!;
    const variance = Math.max(0, dot(first, information.map(row => dot(row, first))));
    const df = data.length - groups.size - d + sum(v.map(row => sum(row.map(x => (ridge * x) ** 2))));
    if (logistic || df > 0) standardError = finite(Math.sqrt(variance * (logistic ? 1 : sse / df)));
  }
  return {
    link, feature, ridge, slope, coefficients, standardError,
    intercepts: Array.from(groups, ([pairId, g]) => ({ pairId, value: alpha[g]! })),
    statistic: standardError ? finite(slope / standardError) : null,
    rSquared: tss === 0 ? null : finite(1 - sse / tss), fitted, debiasedProbabilities, converged, iterations,
  };
}

// Matched self-preference ----------------------------------------------------

export interface FamilyJudgment {
  itemId: string;
  judgeId: string;
  judgeFamily: string;
  familyA: string;
  familyB: string;
  outcome: ArenaOutcome | number;
}

/** One matched contrast per item and self-judge. Controls are judges unrelated
 * to either candidate. The item mean gives equal influence to each matchup,
 * independent of panel size. The SE assumes independent matched items. */
export function estimateSelfPreference(rows: readonly FamilyJudgment[]) {
  integer(rows.length);
  const items = new Map<string, { familyA: string; familyB: string; votes: Map<string, number> }>();
  const judges = new Map<string, { family: string; contrasts: number[]; eligible: number }>();
  for (const { itemId, judgeId, judgeFamily, familyA, familyB, outcome } of rows) {
    identifier(itemId);
    identifier(judgeId);
    identifier(familyA);
    identifier(familyB);
    const judge = judges.get(judgeId) ?? { family: identifier(judgeFamily), contrasts: [], eligible: 0 };
    if (judge.family !== judgeFamily) throw new RangeError('Inconsistent judge family');
    judges.set(judgeId, judge);
    const item = items.get(itemId) ?? { familyA, familyB, votes: new Map<string, number>() };
    if (item.votes.has(judgeId)) throw new RangeError('Duplicate judge on item');
    const same = item.familyA === familyA && item.familyB === familyB;
    if (!same && !(item.familyA === familyB && item.familyB === familyA)) {
      throw new RangeError('Inconsistent families on matched item');
    }
    const p = score(outcome);
    item.votes.set(judgeId, same ? p : 1 - p);
    items.set(itemId, item);
  }
  const consensus = Array.from(items, ([itemId, { familyA, familyB, votes }]) => {
    const controls: number[] = [];
    for (const [id, p] of votes) {
      const { family } = judges.get(id)!;
      if (family !== familyA && family !== familyB) controls.push(p);
    }
    const probabilityA = controls.length ? mean(controls) : null;
    if (familyA !== familyB) {
      for (const [id, p] of votes) {
        const judge = judges.get(id)!;
        if (judge.family !== familyA && judge.family !== familyB) continue;
        judge.eligible++;
        if (probabilityA !== null) {
          judge.contrasts.push((judge.family === familyA ? 1 : -1) * (p - probabilityA));
        }
      }
    }
    return { itemId, familyA, familyB, controls: controls.length, probabilityA };
  });
  const estimates = Array.from(judges, ([judgeId, { family, contrasts, eligible }]) => {
    const matched = contrasts.length;
    const lift = matched ? mean(contrasts) : null;
    const standardError = matched < 2 ? null
      : Math.sqrt(sum(contrasts.map(d => (d - lift!) ** 2)) / (matched * (matched - 1)));
    return {
      judgeId, family, eligible, matched, lift, standardError,
      zScore: standardError ? lift! / standardError : null,
    };
  });
  return { judges: estimates, consensus };
}

// Latent judge labels -------------------------------------------------------

export interface ArenaVote {
  itemId: string;
  judgeId: string;
  outcome: ArenaOutcome;
}

export interface ArenaEMOptions {
  binary?: boolean;
  tolerance?: number;
  maxIterations?: number;
}

/** One aligned vote per judge/item. Confusion rows are latent labels, columns
 * observed labels, both in labels order. Soft-vote initialization fixes an
 * orientation, but latent correctness is not identifiable from votes alone.
 * Set both pseudocounts to zero so the history certifies data likelihood. */
export function fitDawidSkene(rows: readonly ArenaVote[], options: ArenaEMOptions = {}) {
  const labels: ArenaOutcome[] = options.binary ? ['A_WIN', 'B_WIN'] : ['A_WIN', 'TIE', 'B_WIN'];
  const tolerance = nonnegative(options.tolerance ?? 1e-10);
  const fit = estimateDawidSkene(rows.map(row => ({
    itemId: identifier(row.itemId), raterId: identifier(row.judgeId), label: label(row.outcome),
  })), {
    categories: labels, tolerance, maxIterations: integer(options.maxIterations ?? 500),
    priorSmoothing: 0, confusionSmoothing: 0,
  });
  const history = fit.logLikelihoodHistory;
  const lastChange = history.length < 2 ? null : fit.logLikelihood - history.at(-2)!;
  const certificate = {
    iterations: fit.iterations, tolerance, lastChange, maxLikelihoodDrop: fit.maxLikelihoodDrop,
    monotone: fit.monotoneVerified, monotonicityTolerance: 1e-10,
    converged: fit.converged && fit.monotoneVerified,
  };
  return {
    labels, priors: fit.prevalences,
    judges: fit.raters.map(({ raterId, confusionMatrix, accuracy, raterReliabilityClass }) => ({
      judgeId: raterId, confusionMatrix, accuracy, reliability: raterReliabilityClass,
      balancedAccuracy: sum(confusionMatrix.map((row, i) => row[i]!)) / labels.length,
    })),
    items: fit.items.map(item => ({ ...item, predictedLabel: labels[item.posterior.indexOf(item.confidence)]! })),
    logLikelihood: fit.logLikelihood, logLikelihoodHistory: history, certificate,
  };
}

// Finite-population inverse probability estimators --------------------------

export interface PropensityObservation {
  /** null represents a unit in the sampling frame without an observed label. */
  outcome: ArenaOutcome | number | null;
  /** Inclusion probability for the matchup. */
  propensity: number;
  /** Conditional assignment probability given the matchup. */
  judgePropensity?: number;
  /** Out-of-sample prediction for this unit, including unsampled units. */
  prediction?: number;
}

export interface IPWOptions {
  /** Omit for a complete sampling frame, including null outcomes. */
  populationSize?: number;
  /** Supply the model mean over the entire population for a compact sample. */
  populationPredictionMean?: number;
  minPropensity?: number;
}

/** HT = sum(R y / p) / N. AIPW = mean(m) + sum(R (y - m) / p) / N.
 * Only Hajek normalizes by realized weight. Neither HT nor AIPW is clamped.
 * With no prediction model AIPW is unavailable. Clipping can introduce bias. */
export function estimateIPW(rows: readonly PropensityObservation[], options: IPWOptions = {}) {
  const n = integer(options.populationSize ?? rows.length, integer(rows.length));
  const floor = probability(options.minPropensity ?? 0);
  const modelMean = options.populationPredictionMean;
  if (modelMean !== undefined) probability(modelMean);
  const augmented = modelMean !== undefined || rows.some(row => row.prediction !== undefined);
  if (augmented && n > rows.length && modelMean === undefined) {
    throw new RangeError('Compact AIPW requires a population prediction mean');
  }
  const weights: number[] = [], weighted: number[] = [], predictions: number[] = [], corrections: number[] = [];
  let clipped = 0, minObservedPropensity = 1, maxWeight = 0;
  for (const row of rows) {
    const p = positive(probability(row.propensity) * probability(row.judgePropensity ?? 1));
    if (row.prediction !== undefined) predictions.push(probability(row.prediction));
    else if (augmented && (modelMean === undefined || row.outcome !== null)) {
      throw new RangeError('Missing outcome prediction for AIPW');
    }
    if (row.outcome === null) continue;
    const y = score(row.outcome), w = finite(1 / Math.max(floor, p));
    if (p < floor) clipped++;
    minObservedPropensity = Math.min(minObservedPropensity, p);
    maxWeight = Math.max(maxWeight, w);
    weights.push(w);
    weighted.push(w * y);
    if (augmented) corrections.push(w * (y - row.prediction!));
  }
  if (!weights.length) throw new RangeError('Expected observed labels for IPW');
  const totalWeight = sum(weights), total = sum(weighted);
  const scaled = weights.map(w => w / maxWeight);
  const effectiveSampleSize = sum(scaled) ** 2 / dot(scaled, scaled);
  return {
    populationSize: n, observed: weights.length, totalWeight, effectiveSampleSize,
    horvitzThompson: total / n, hajek: total / totalWeight,
    aipw: augmented ? finite((modelMean ?? sum(predictions) / n) + sum(corrections) / n) : null,
    clipping: { floor, clipped, fraction: clipped / weights.length, minObservedPropensity, maxWeight },
  };
}

// Paired and ranked comparisons ---------------------------------------------

interface RankingOptions {
  /** Also fixes the output order, otherwise model IDs are sorted. */
  models?: readonly string[];
  tolerance?: number;
  maxIterations?: number;
}

export interface BTLOptions extends RankingOptions {
  /** Subtract ridge * ||theta||² / 2 from the summed log likelihood. */
  ridge?: number;
}

export interface RankedComparison {
  /** Best to worst in this choice set. */
  ranking: readonly string[];
  weight?: number;
}

export interface PlackettLuceOptions extends RankingOptions {
  /** Pseudo-wins in each direction per unordered pair, default zero. */
  prior?: number;
}

function rankingProblem(lists: readonly (readonly string[])[], options: RankingOptions, limit: number) {
  integer(lists.length);
  const models = options.models ? [...options.models] : [...new Set(lists.flat())].sort();
  const index = new Map(models.map((id, i) => [identifier(id), i]));
  const n = models.length;
  if (n < 2 || index.size !== n) throw new RangeError('Expected distinct models');
  const orders = lists.map(list => {
    if (list.length < 2 || new Set(list).size !== list.length) throw new RangeError('Expected distinct alternatives');
    return list.map(id => {
      const i = index.get(id);
      if (i === undefined) throw new RangeError('Unknown model');
      return i;
    });
  });
  const tolerance = positive(options.tolerance ?? 1e-10);
  const maxIterations = integer(options.maxIterations ?? limit);
  return { models, orders, n, tolerance, maxIterations };
}

// A finite unique unpenalized solution requires directed paths both ways.
// Consecutive ranked pairs suffice because they preserve reachability.
function requireStrongConnectivity(n: number, edges: number[][]) {
  for (const reverse of [false, true]) {
    const graph = Array.from({ length: n }, () => [] as number[]);
    for (const edge of edges) graph[edge[reverse ? 1 : 0]!]!.push(edge[reverse ? 0 : 1]!);
    const reached = new Set([0]);
    for (const i of reached) for (const j of graph[i]!) reached.add(j);
    if (reached.size !== n) throw new RangeError('Win graph is not strongly connected. Use a positive penalty.');
  }
}

function centered(values: number[]) {
  const mean = sum(values) / values.length;
  return values.map(x => finite(x - mean));
}

function rankingSummary(models: string[], theta: number[], gradient: number[], history: number[], converged: boolean) {
  // Break exact ties by model order, including across bootstrap resamples.
  const ranks = zeros(models.length);
  theta.map((_, i) => i).sort((a, b) => theta[b]! - theta[a]!).forEach((i, k) => { ranks[i] = k + 1; });
  const gradientNorm = finite(gradient.reduce((s, g) => Math.hypot(s, g), 0));
  const maxDrop = history.reduce((d, x, i) => Math.max(d, (history[i - 1] ?? x) - x), 0);
  const monotone = history.every((x, i) => x + 1e-12 * (1 + Math.abs(x)) >= (history[i - 1] ?? x));
  return {
    models, theta, strengths: theta.map(x => positive(Math.exp(x))), ranks,
    elo: theta.map(x => 1500 + 400 * x / Math.LN10), gradientNorm,
    converged: converged && monotone, iterations: history.length - 1,
    certificate: { objectiveHistory: history, maxDrop, monotone },
  };
}

/** Damped Newton in centered log strengths. Ties are half-wins. The score
 * norm and certificate include the penalty, logLikelihood and Fisher exclude it. */
export function fitBTL(rows: readonly PairwiseComparison[], options: BTLOptions = {}) {
  const ridge = nonnegative(options.ridge ?? 0);
  const groups = groupedPairs(rows);
  const { models, orders, n, tolerance, maxIterations } = rankingProblem(groups.map(r => [r.a, r.b]), options, 200);
  const pairs = groups.map(({ winsA, winsB, weight }, k) => ({
    i: orders[k]![0]!, j: orders[k]![1]!, winsA, winsB, weight,
  }));
  if (!ridge) {
    const edges: number[][] = [];
    for (const { i, j, winsA, winsB } of pairs) {
      if (winsA > 0) edges.push([i, j]);
      if (winsB > 0) edges.push([j, i]);
    }
    requireStrongConnectivity(n, edges);
  }

  function evaluate(theta: number[]) {
    const fisher = square(n), gradient = theta.map(x => -ridge * x);
    let logLikelihood = 0;
    for (const { i, j, winsA, winsB, weight } of pairs) {
      const d = theta[i]! - theta[j]!, p = sigmoid(d), q = sigmoid(-d);
      logLikelihood -= winsA * softplus(-d) + winsB * softplus(d);
      const g = winsA * q - winsB * p, info = weight * p * q;
      gradient[i]! += g;
      gradient[j]! -= g;
      fisher[i]![i]! += info;
      fisher[j]![j]! += info;
      fisher[i]![j]! -= info;
      fisher[j]![i]! -= info;
    }
    return { fisher, gradient, logLikelihood, objective: finite(logLikelihood - ridge * dot(theta, theta) / 2) };
  }

  let theta = zeros(n), state = evaluate(theta), converged = false;
  const history = [state.objective];
  while (true) {
    // Lift just the null direction 1 when ridge is zero.
    const lift = ridge ? 0 : sum(state.fisher.map((row, i) => row[i]!)) / (n * n);
    const h = state.fisher.map((row, i) => row.map((x, j) => x + lift + (i === j ? ridge : 0)));
    const step = centered(solve(h, state.gradient));
    converged = step.every(x => Math.abs(x) <= tolerance);
    if (converged || history.length > maxIterations) break;
    const gain = dot(step, state.gradient);
    for (let t = 1; ; t /= 2) {
      if (t < Number.EPSILON) throw new RangeError('Newton line search stalled');
      const trial = centered(theta.map((x, i) => x + t * step[i]!));
      const next = evaluate(trial);
      const slack = 32 * Number.EPSILON * Math.abs(state.objective);
      if (next.objective + slack >= state.objective + 1e-4 * t * gain) {
        theta = trial;
        state = next;
        history.push(state.objective);
        break;
      }
    }
  }
  return {
    ...rankingSummary(models, theta, state.gradient, history, converged),
    logLikelihood: state.logLikelihood, fisher: state.fisher, ridge,
  };
}

/** Hunter MM. Each non-final selection contributes its inverse remaining
 * worth to every alternative still at risk. The update is wins / exposure. */
export function fitPlackettLuce(rows: readonly RankedComparison[], options: PlackettLuceOptions = {}) {
  const prior = nonnegative(options.prior ?? 0);
  const { models, orders, n, tolerance, maxIterations } = rankingProblem(rows.map(r => r.ranking), options, 10000);
  const weights = rows.map(r => positive(r.weight ?? 1));
  if (!prior) requireStrongConnectivity(n, orders.flatMap(o => o.slice(1).map((j, k) => [o[k]!, j])));
  const wins = zeros(n).fill(prior * (n - 1));
  orders.forEach((order, k) => {
    for (let r = 0; r < order.length - 1; r++) wins[order[r]!]! += weights[k]!;
  });

  let theta = zeros(n);
  const history: number[] = [];
  while (true) {
    const worth = theta.map(x => positive(Math.exp(x))), exposure = zeros(n);
    let logLikelihood = 0;
    orders.forEach((order, k) => {
      const remaining = zeros(order.length), w = weights[k]!;
      for (let r = order.length - 1; r >= 0; r--) {
        remaining[r] = worth[order[r]!]! + (remaining[r + 1] ?? 0);
      }
      let total = 0;
      order.forEach((i, r) => {
        if (r + 1 < order.length) {
          logLikelihood += w * (theta[i]! - Math.log(remaining[r]!));
          total += w / remaining[r]!;
        }
        exposure[i]! += total;
      });
    });
    let objective = logLikelihood;
    if (prior) {
      for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) {
        const risk = worth[i]! + worth[j]!;
        exposure[i]! += 2 * prior / risk;
        exposure[j]! += 2 * prior / risk;
        objective += prior * (theta[i]! + theta[j]! - 2 * Math.log(risk));
      }
    }
    history.push(finite(objective));
    const next = centered(wins.map((w, i) => Math.log(w) - Math.log(exposure[i]!)));
    const converged = next.every((x, i) => Math.abs(x - theta[i]!) <= tolerance);
    if (converged || history.length > maxIterations) {
      const gradient = wins.map((w, i) => w - worth[i]! * exposure[i]!);
      return { ...rankingSummary(models, theta, gradient, history, converged), logLikelihood, prior };
    }
    theta = next;
  }
}

export interface RankingBootstrapOptions {
  repetitions?: number;
  level?: number;
  seed?: number;
}

function rankingBootstrap<T, Fit extends ReturnType<typeof rankingSummary>>(
  rows: readonly T[], point: Fit, fit: (sample: T[]) => Fit,
  { repetitions = 1000, level = 0.95, seed = 0 }: RankingBootstrapOptions,
) {
  integer(repetitions);
  if (positive(level) >= 1) throw new RangeError('Expected confidence level in (0, 1)');
  if (!point.converged) throw new RangeError('Point estimate did not converge');
  const random = seededRandom(seed);
  const draws = Array.from({ length: repetitions }, () => {
    const result = fit(rows.map(() => rows[Math.floor(random() * rows.length)]!));
    if (!result.converged) throw new RangeError('Bootstrap fit did not converge');
    const { theta, strengths, elo, ranks } = result;
    return { theta, strengths, elo, ranks };
  });
  // Recognize an exact rank grid before rounding the two tail levels.
  // At level 0.95 and B=40, ceil(B * (1 - 0.95) / 2) spuriously gives 2.
  const tail = 50 - 50 * level, k = Math.round(repetitions * tail / 100);
  const onGrid = (repetitions - 2 * k) / repetitions === level;
  function interval(i: number, key: keyof (typeof draws)[number]) {
    const sorted = draws.map(d => d[key][i]!).sort((a, b) => a - b);
    const estimate = point[key][i]!;
    const lower = onGrid ? sorted[k - 1]! : computePercentile(sorted, tail);
    const upper = onGrid ? sorted[repetitions - k - 1]! : computePercentile(sorted, 100 - tail);
    const reflect = (x: number) => {
      const v = finite(2 * estimate - x);
      return key === 'ranks' ? Math.min(point.models.length, Math.max(1, v)) : v;
    };
    return { estimate, percentile: { lower, upper }, basic: { lower: reflect(upper), upper: reflect(lower) } };
  }
  const intervals = point.models.map((model, i) => ({
    model, theta: interval(i, 'theta'), strength: interval(i, 'strengths'), elo: interval(i, 'elo'), rank: interval(i, 'ranks'),
  }));
  return { point, intervals, repetitions, level, seed };
}

/** Resample whole comparisons. The same weak regularization applies to the
 * point and every draw so omitted models and undefeated draws stay finite. */
export function bootstrapBTL(rows: readonly PairwiseComparison[], options: BTLOptions & RankingBootstrapOptions = {}) {
  const fitOptions = { ...options, ridge: options.ridge ?? 0.01 };
  const point = fitBTL(rows, fitOptions);
  return rankingBootstrap(rows, point, sample => fitBTL(sample, { ...fitOptions, models: point.models }), options);
}

export function bootstrapPlackettLuce(
  rows: readonly RankedComparison[], options: PlackettLuceOptions & RankingBootstrapOptions = {},
) {
  const fitOptions = { ...options, prior: options.prior ?? 0.1 };
  const point = fitPlackettLuce(rows, fitOptions);
  return rankingBootstrap(rows, point, sample => fitPlackettLuce(sample, { ...fitOptions, models: point.models }), options);
}

// Adaptive comparison design ------------------------------------------------

export interface FisherSelectionOptions {
  criterion?: 'd-optimal' | 'a-optimal' | 'uncertainty' | 'closest' | 'top-k';
  ridge?: number;
  topK?: number;
  batchSize?: number;
  budget?: number;
  /** Omit to consider every unordered pair at unit cost. */
  candidates?: readonly { a: string; b: string; cost?: number }[];
}

export interface FisherPair {
  a: string;
  b: string;
  cost: number;
  /** Expected Fisher weight for one additional game. */
  weight: number;
  variance: number;
  logDetGain: number;
  traceReduction: number;
}

/**
 * Greedy design without replacement at fixed log-strengths. At each step
 * maximize the chosen criterion among affordable pairs. Uncertainty means
 * contrast variance. Top-k minimizes the strength gap across the cutoff.
 * Ties use input order. Both returned matrices include the ridge floor.
 */
export function selectFisherPairs(
  fit: { models: readonly string[]; theta: Vector; fisher: Matrix },
  options: FisherSelectionOptions = {},
) {
  const { models, theta, fisher } = fit;
  const n = integer(models.length, 2);
  const index = new Map(models.map((id, i) => [identifier(id), i]));
  if (index.size !== n || theta.length !== n || fisher.length !== n) throw new RangeError('Invalid Fisher dimensions or IDs');
  const { criterion = 'd-optimal', candidates } = options;
  if (!['d-optimal', 'a-optimal', 'uncertainty', 'closest', 'top-k'].includes(criterion)) throw new RangeError('Invalid criterion');
  const ridge = positive(options.ridge ?? 1e-6);
  const batchSize = integer(options.batchSize ?? 1);
  const budget = options.budget === undefined ? Infinity : nonnegative(options.budget);
  const k = integer(options.topK ?? 1);
  if (k >= n) throw new RangeError('Expected topK below model count');
  const information = fisher.map((row, i) => {
    finite(theta[i]!);
    if (row.length !== n) throw new RangeError('Expected square Fisher matrix');
    return row.map((x, j) => {
      if (finite(x) !== fisher[j]![i]) throw new RangeError('Expected symmetric Fisher matrix');
      return i === j ? finite(x + ridge) : x;
    });
  });
  const inverseInformation = inverse(information);
  const top = new Set(theta.map((_, i) => i).sort((i, j) => theta[j]! - theta[i]!).slice(0, k));
  const pending = new Map<number, { i: number; j: number; gap: number; cost: number }>();
  function add(i: number, j: number, cost: number) {
    const key = Math.min(i, j) * n + Math.max(i, j);
    if (i === j || pending.has(key)) throw new RangeError('Expected unique pairs of distinct models');
    pending.set(key, { i, j, gap: Math.abs(finite(theta[i]! - theta[j]!)), cost });
  }
  if (candidates) {
    for (const { a, b, cost = 1 } of candidates) {
      const i = index.get(a), j = index.get(b);
      if (i === undefined || j === undefined) throw new RangeError('Unknown candidate');
      add(i, j, positive(cost));
    }
  } else {
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) add(i, j, 1);
  }

  const pairs: FisherPair[] = [];
  let spent = 0;
  while (pairs.length < batchSize) {
    let best = -Infinity;
    let selected;
    for (const [key, { i, j, gap, cost }] of pending) {
      if (spent + cost > budget || (criterion === 'top-k' && top.has(i) === top.has(j))) continue;
      const weight = sigmoid(gap) * sigmoid(-gap);
      const v = inverseInformation.map(row => row[i]! - row[j]!);
      const variance = positive(v[i]! - v[j]!);
      const logDetGain = finite(Math.log1p(weight * variance));
      const scale = weight / (1 + weight * variance);
      const traceReduction = finite(scale * dot(v, v));
      const value = criterion === 'd-optimal' ? logDetGain : criterion === 'a-optimal' ? traceReduction
        : criterion === 'uncertainty' ? variance : -gap;
      if (value > best) {
        best = value;
        const pair = { a: models[i]!, b: models[j]!, cost, weight, variance, logDetGain, traceReduction };
        selected = { key, i, j, pair, scale, v };
      }
    }
    if (!selected) break;
    const { key, i, j, pair, scale, v } = selected;
    pending.delete(key);
    pairs.push(pair);
    spent = finite(spent + pair.cost);
    information[i]![i]! += pair.weight;
    information[j]![j]! += pair.weight;
    information[i]![j]! -= pair.weight;
    information[j]![i]! -= pair.weight;
    // Sherman–Morrison with v = I^-1 (e_i - e_j).
    for (let r = 0; r < n; r++) {
      for (let c = 0; c <= r; c++) {
        const updated = finite(inverseInformation[r]![c]! - scale * v[r]! * v[c]!);
        inverseInformation[r]![c] = inverseInformation[c]![r] = updated;
      }
    }
  }
  return { pairs, spent, information, inverseInformation };
}

// Transitivity ---------------------------------------------------------------

// Put i first in S. Every arc from S \ {i} to i must be reversed, independently
// of the best order of the remainder. O(n 2^n) time and O(2^n) storage.
function slaterDP(arcs: Matrix) {
  const end = 1 << arcs.length;
  const incoming = arcs.map(row => row.reduce((mask, x, i) => x < 0 ? mask | (1 << i) : mask, 0));
  const size = new Uint8Array(end), cost = new Uint8Array(end), first = new Uint8Array(end);
  for (let mask = 1; mask < end; mask++) {
    size[mask] = 1 + size[mask & (mask - 1)]!;
    cost[mask] = 255;
    for (let i = 0; i < arcs.length; i++) {
      if (!(mask & (1 << i))) continue;
      const value = cost[mask ^ (1 << i)]! + size[mask & incoming[i]!]!;
      if (value < cost[mask]!) {
        cost[mask] = value;
        first[mask] = i;
      }
    }
  }
  const order: number[] = [];
  for (let mask = end - 1; mask; mask ^= 1 << first[mask]!) order.push(first[mask]!);
  return order;
}

// Start in decreasing net-win order and take the best strictly improving
// single-vertex insertion until every such move is non-improving.
function slaterLocal(arcs: Matrix) {
  const wins = arcs.map(row => sum(row));
  const order = arcs.map((_, i) => i).sort((a, b) => wins[b]! - wins[a]!);
  for (;;) {
    let best = 0, from = 0, to = 0;
    for (const [i, v] of order.entries()) {
      for (const direction of [-1, 1]) {
        let gain = 0;
        for (let j = i + direction; j >= 0 && j < order.length; j += direction) {
          gain -= direction * arcs[v]![order[j]!]!;
          if (gain > best) {
            best = gain;
            from = i;
            to = j;
          }
        }
      }
    }
    if (!best) return order;
    order.splice(to, 0, order.splice(from, 1)[0]!);
  }
}

/**
 * Each strict weighted majority contributes one arc. Missing and tied pairs
 * contribute none, so the order minimizes reversals on known arcs only.
 * Kendall's zeta is defined here for complete tournaments of size >= 3.
 */
export function analyzeTransitivity(rows: readonly PairwiseComparison[]) {
  const groups = groupedPairs(rows);
  const models = [...new Set(groups.flatMap(g => [g.a, g.b]))].sort();
  const index = new Map(models.map((id, i) => [id, i]));
  const n = models.length, arcs = square(n);
  const missingPairs = n * (n - 1) / 2 - groups.length;
  let tiedPairs = 0;
  for (const { a, b, margin } of groups) {
    if (!margin) {
      tiedPairs++;
      continue;
    }
    const i = index.get(a)!, j = index.get(b)!;
    arcs[i]![j] = Math.sign(margin);
    arcs[j]![i] = -Math.sign(margin);
  }
  const complete = !missingPairs && !tiedPairs;
  const maxCycles = complete && n >= 3 ? n * (n * n - (n % 2 ? 1 : 4)) / 24 : null;
  let cycles = 0, packed = 0;
  const used = Array.from({ length: n }, () => new Uint8Array(n));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const arc = arcs[i]![j]!;
      if (!arc) continue;
      for (let k = j + 1; k < n; k++) {
        if (arcs[j]![k] !== arc || arcs[k]![i] !== arc) continue;
        cycles++;
        // Every arc-disjoint cycle requires a separate reversal.
        if (!used[i]![j] && !used[i]![k] && !used[j]![k]) {
          used[i]![j] = used[i]![k] = used[j]![k] = 1;
          packed++;
        }
      }
    }
  }
  const order = n <= 15 ? slaterDP(arcs) : slaterLocal(arcs);
  let upperBound = 0;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) if (arcs[order[i]!]![order[j]!]! < 0) upperBound++;
  }
  const lowerBound = n <= 15 ? upperBound : packed;
  return {
    models, complete, missingPairs, tiedPairs, cycles, maxCycles, zeta: maxCycles ? 1 - cycles / maxCycles : null,
    slater: { lowerBound, upperBound, exact: lowerBound === upperBound, order: order.map(i => models[i]!) },
  };
}

// Calibration and combined audit -------------------------------------------

/** Weight each unordered pair by total exposure, always predicting the
 * lexicographically first model's share. Brier is squared error against
 * observed rates. Trial Brier additionally includes within-pair Bernoulli
 * variation (ties treated as half a win and half a loss). Log loss is in nats. */
export function evaluateBTLCalibration(
  rows: readonly PairwiseComparison[],
  fit: { models: readonly string[]; theta: Vector },
  numBins = 10,
) {
  integer(numBins);
  const theta = new Map(fit.models.map((id, i) => [identifier(id), finite(fit.theta[i]!)]));
  if (theta.size !== fit.models.length || theta.size !== fit.theta.length) throw new RangeError('Invalid BTL fit');
  const bins = new Map<number, number>();
  const pairs = groupedPairs(rows).map(({ a, b, weight, rate, winsB }) => {
    if (!theta.has(a) || !theta.has(b)) throw new RangeError('Missing model in BTL fit');
    const d = theta.get(a)! - theta.get(b)!, predicted = sigmoid(d), lossRate = winsB / weight;
    const bin = Math.min(numBins - 1, Math.floor(predicted * numBins));
    const residual = rate > 0.5 ? lossRate - sigmoid(-d) : predicted - rate;
    bins.set(bin, (bins.get(bin) ?? 0) + weight * residual);
    const logLoss = rate * softplus(-d) + lossRate * softplus(d);
    return { a, b, weight, observed: rate, predicted, residual, logLoss, trialVariance: rate * lossRate };
  });
  const total = sum(pairs.map(p => p.weight));
  const brier = sum(pairs.map(p => p.weight * p.residual ** 2)) / total;
  return {
    pairs, numBins, brier,
    trialBrier: brier + sum(pairs.map(p => p.weight * p.trialVariance)) / total,
    logLoss: sum(pairs.map(p => p.weight * p.logLoss)) / total,
    ece: sum([...bins.values()].map(Math.abs)) / total,
  };
}

export interface ArenaJudgment extends ArenaVote {
  a: string;
  b: string;
  /** Raw slots after swapping this row's candidates. */
  reverse?: ArenaOutcome;
  /** Supply both lengths, or all three family IDs, to include a row in that diagnostic. */
  lenA?: number;
  lenB?: number;
  familyA?: string;
  familyB?: string;
  judgeFamily?: string;
  propensity?: number;
  judgePropensity?: number;
  prediction?: number;
}

export interface ArenaAuditOptions {
  btl?: BTLOptions;
  em?: ArenaEMOptions;
  ipw?: IPWOptions;
  numBins?: number;
}

export type AuditStatus = 'pass' | 'warn' | 'fail';

export interface AuditFlag {
  check: string;
  status: AuditStatus;
  value: number | null;
  action: string;
}

/** One row per item/judge. Consolidate swaps once with ties on conflict, then
 * align all votes to the first presentation of each item. BTL and calibration
 * use these votes without IPW or additional fitted corrections. IPW describes
 * the item-oriented A share, assuming unit propensity if omitted. The default
 * BTL ridge keeps disconnected panels estimable. Flags are descriptive review
 * thresholds, not hypothesis tests or evidence of out-of-sample accuracy. */
export function auditJudgeArena(rows: readonly ArenaJudgment[], options: ArenaAuditOptions = {}) {
  const n = integer(rows.length);
  const orientations = new Map<string, readonly [string, string]>();
  const firstJudge = new Map<string, string>(), overlappingJudges = new Set<string>();
  const modelFamilies = new Map<string, string>();
  const swaps: PositionSwap[] = [], lengths: VerbosityObservation[] = [], families: FamilyJudgment[] = [];
  const sampling: PropensityObservation[] = [];
  const ratios = new Map<string, number>();
  let lengthVariation = false;
  const votes = rows.map(row => {
    const { itemId, judgeId } = row;
    const first = firstJudge.get(itemId);
    if (first === undefined) firstJudge.set(itemId, judgeId);
    else {
      overlappingJudges.add(first);
      overlappingJudges.add(judgeId);
    }
    const [a, b] = orientations.get(itemId) ?? [row.a, row.b];
    orientations.set(itemId, [a, b]);
    const reversed = row.a !== a;
    if (reversed ? row.a !== b || row.b !== a : row.b !== b) throw new RangeError('Inconsistent models on item');
    let outcome = label(row.outcome);
    if (row.reverse !== undefined) {
      const pair = { forward: outcome, reverse: row.reverse };
      swaps.push(pair);
      outcome = consolidateSwap(pair)!;
    }
    if (row.lenA !== undefined || row.lenB !== undefined) {
      if (row.lenA === undefined || row.lenB === undefined) throw new RangeError('Expected both lengths');
      // Keep orientation constant across items in a model-pair stratum.
      const forward = row.a < row.b;
      const lenA = nonnegative(forward ? row.lenA : row.lenB), lenB = nonnegative(forward ? row.lenB : row.lenA);
      const pairId = JSON.stringify([a, b].sort());
      const ratio = logLengthRatio(lenA, lenB);
      if (ratios.has(pairId) && ratios.get(pairId) !== ratio) lengthVariation = true;
      ratios.set(pairId, ratio);
      lengths.push({ pairId, lenA, lenB, score: score(forward ? outcome : swapLabel(outcome)) });
    }
    if (reversed) outcome = swapLabel(outcome);
    if (row.familyA !== undefined || row.familyB !== undefined || row.judgeFamily !== undefined) {
      const { familyA, familyB, judgeFamily } = row;
      if (familyA === undefined || familyB === undefined || judgeFamily === undefined) {
        throw new RangeError('Expected judge and both candidate families');
      }
      for (const [model, family] of [[row.a, familyA], [row.b, familyB]] as const) {
        if (modelFamilies.has(model) && modelFamilies.get(model) !== family) {
          throw new RangeError('Inconsistent candidate model family');
        }
        modelFamilies.set(model, family);
      }
      families.push({
        itemId, judgeId, outcome, judgeFamily,
        familyA: reversed ? familyB : familyA, familyB: reversed ? familyA : familyB,
      });
    }
    sampling.push({
      outcome, propensity: row.propensity ?? 1, judgePropensity: row.judgePropensity ?? 1,
      ...(row.prediction === undefined ? {} : { prediction: reversed ? 1 - probability(row.prediction) : row.prediction }),
    });
    return { a, b, itemId, judgeId, outcome };
  });
  const position = swaps.length ? analyzePositionSwaps(swaps) : null;
  const verbosity = lengthVariation ? fitVerbosityBias(lengths, { fixedEffects: true }) : null;
  const selfPreference = families.length ? estimateSelfPreference(families) : null;
  const dawidSkene = fitDawidSkene(votes, options.em);
  const ipw = estimateIPW(sampling, options.ipw);
  const btl = fitBTL(votes, { ridge: 1e-4, ...options.btl });
  const calibration = evaluateBTLCalibration(votes, btl, options.numBins);
  const transitivity = analyzeTransitivity(votes);
  const flags: AuditFlag[] = [];
  function flag(check: string, value: number | null, warn: number, fail: number, action: string) {
    const status = value === null ? 'warn' : value >= fail ? 'fail' : value >= warn ? 'warn' : 'pass';
    flags.push({ check, value, status, action: status === 'pass' ? 'No action' : action });
  }
  flag('absolute position bias', position && Math.abs(position.positionBias), 0.05, 0.15,
    'Collect balanced swaps and blind the presentation order');
  flag('swap disagreement', position && (position.n - position.agreements) / position.n, 0.1, 0.3,
    'Repeat inconsistent judgments and review conflicts');
  flag('absolute log-length slope', verbosity && Math.abs(verbosity.slope), 0.05, 0.15,
    'Compare length-matched answers within model pairs');
  const lifts = selfPreference?.judges.flatMap(j => j.lift === null ? [] : [Math.abs(j.lift)]) ?? [];
  flag('maximum absolute self-preference', lifts.length ? Math.max(...lifts) : null, 0.05, 0.15,
    'Recruit independent judge families for matched items');
  flag('EM uncertified', Number(!dawidSkene.certificate.converged), 1, 1, 'Check likelihood history and panel overlap');
  for (const judge of dawidSkene.judges) {
    flag(`latent error of ${judge.judgeId}`, overlappingJudges.has(judge.judgeId) ? 1 - judge.accuracy : null,
      0.2, 0.5, 'Check against independently labeled calibration items');
  }
  flag('ESS loss', 1 - ipw.effectiveSampleSize / n, 0.25, 0.6, 'Rebalance sampling and inspect high weights');
  flag('propensity clipping fraction', ipw.clipping.fraction, Number.MIN_VALUE, 0.25, 'Check sensitivity to clipping');
  flag('BTL unconverged', Number(!btl.converged), 1, 1, 'Check graph connectivity and optimization tolerance');
  flag('BTL ECE', calibration.ece, 0.05, 0.15, 'Inspect pair-level calibration and collect repeat votes');
  flag('BTL rate RMSE', Math.sqrt(calibration.brier), 0.1, 0.25, 'Review large pairwise residuals');
  const cycleFraction = transitivity.maxCycles === null ? null : transitivity.cycles / transitivity.maxCycles;
  flag('cycle fraction of tournament maximum', cycleFraction, 0.1, 0.4,
    'Complete missing comparisons and review cyclic preferences');
  const status: AuditStatus = flags.some(f => f.status === 'fail') ? 'fail'
    : flags.some(f => f.status === 'warn') ? 'warn' : 'pass';
  return {
    status, flags, counts: { votes: n, items: orientations.size, swaps: swaps.length, lengths: lengths.length, families: families.length },
    position, verbosity, selfPreference, dawidSkene, ipw, btl, calibration, transitivity,
  };
}
