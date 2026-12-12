export type Label = string | number;
type Matrix<T> = readonly (readonly T[])[];
export interface Annotation {
  itemId: string;
  raterId: string;
  label: Label;
}

export type Ratings = Matrix<Label | null | undefined> | readonly Annotation[];
type Categories = { categories?: readonly Label[] };
type Metric = 'nominal' | 'ordinal' | 'interval';
type Weights = 'unweighted' | 'linear' | 'quadratic' | Matrix<number>;

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const zeros = (n: number) => Array<number>(n).fill(0);
const square = (n: number) => Array.from({ length: n }, () => zeros(n));

function scale(values: Label[], explicit?: readonly Label[]) {
  const categories = explicit ? [...explicit] : [...new Set(values)].sort((a, b) => {
    if (typeof a !== typeof b) return typeof a === 'number' ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const indices = new Map(categories.map((c, i) => [c, i]));
  if (!categories.length || indices.size !== categories.length
    || categories.some(c => typeof c !== 'string' && !Number.isFinite(c))) {
    throw new RangeError('Expected distinct finite numeric or string categories');
  }
  function index(c: Label) {
    const i = indices.get(c);
    if (i === undefined) throw new RangeError('Unknown category');
    return i;
  }
  return { categories, index };
}

// Two-sided normal tail. Integrate the density by series near zero and
// use the continued fraction for the Mills ratio to avoid tail cancellation.
function significance(kappa: number, nullStandardError: number) {
  const z = kappa === 0 ? 0 : kappa / nullStandardError;
  const x = Math.abs(z);
  const density = Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI);
  if (x < 2) {
    let term = x;
    let integral = x;
    for (let i = 3; i <= 61; i += 2) {
      term *= x * x / i;
      integral += term;
    }
    return { z, pValue: 1 - 2 * density * integral };
  }
  let tail = 0;
  for (let i = 128; i > 0; i--) tail = i / (x + tail);
  return { z, pValue: 2 * density / (x + tail) };
}

function band(kappa: number) {
  if (kappa < 0) return 'poor';
  if (kappa <= 0.2) return 'slight';
  if (kappa <= 0.4) return 'fair';
  if (kappa <= 0.6) return 'moderate';
  if (kappa <= 0.8) return 'substantial';
  return 'almost perfect';
}

/** Numeric rows default to labels. Counts use column order (default 0..K-1).
 * Constant labels give perfect agreement by convention, with no test of chance. */
export function computeFleissKappa(
  matrix: Matrix<Label>, options: Categories & { input?: 'labels' | 'counts' } = {},
) {
  const N = matrix.length;
  if (!N) throw new RangeError('Expected at least one subject');
  const counts = options.input === 'counts';
  const { categories, index } = scale(counts ? matrix[0]!.map((_, i) => i) : matrix.flat(), options.categories);
  const K = categories.length;
  if (K < 2) throw new RangeError('Expected at least two categories');
  const totals = zeros(K);
  const disagreements = zeros(K);
  let n = 0;
  const perSubjectAgreement = matrix.map((row, i) => {
    const cells = zeros(K);
    if (counts) {
      if (row.length !== K) throw new RangeError('Expected one count per category');
      row.forEach((v, j) => {
        if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new RangeError('Invalid count');
        cells[j] = v;
      });
    } else {
      for (const label of row) cells[index(label)]!++;
    }
    if (!i) n = sum(cells);
    if (n < 2 || !Number.isSafeInteger(n) || sum(cells) !== n) throw new RangeError('Expected constant rater count >= 2');
    let pairs = 0;
    cells.forEach((v, j) => {
      totals[j]! += v;
      disagreements[j]! += v * (n - v);
      pairs += v * (v - 1);
    });
    return pairs / (n * (n - 1));
  });
  const proportions = totals.map(v => v / (N * n));
  const observedAgreement = sum(perSubjectAgreement) / N;
  const expectedAgreement = sum(proportions.map(p => p * p));
  const kappa = expectedAgreement === 1 ? 1 : (observedAgreement - expectedAgreement) / (1 - expectedAgreement);
  const perCategoryKappa = proportions.map((p, j) => p === 0 || p === 1 ? null
    : 1 - disagreements[j]! / (N * n * (n - 1) * p * (1 - p)));
  // Fleiss null variance numerator: sum p² + (sum p²)² - 2 sum p³.
  const numerator = sum(proportions.map(p => p * p * (1 - 2 * p + expectedAgreement)));
  const standardError = expectedAgreement === 1 ? 0
    : Math.sqrt(2 * numerator / (N * n * (n - 1))) / (1 - expectedAgreement);
  return {
    N, n, K, categories, proportions, perSubjectAgreement, observedAgreement, expectedAgreement,
    kappa, perCategoryKappa, agreementBand: band(kappa), standardError,
    ...(expectedAgreement === 1 ? { z: null, pValue: null } : significance(kappa, standardError)),
  };
}

// Matrix IDs are zero-based decimal strings. Sparse IDs retain first-seen order.
function prepare(data: Ratings, explicit?: readonly Label[]) {
  const byItem = new Map<string, Map<string, Label>>();
  const raters = new Set<string>();
  const values: Label[] = [];
  function add(item: Map<string, Label>, id: string, label: Label) {
    if (item.has(id)) throw new RangeError('Duplicate item/rater pair');
    item.set(id, label);
    raters.add(id);
    values.push(label);
  }
  for (const [i, row] of data.entries()) {
    if ('itemId' in row) {
      const item = byItem.get(row.itemId) ?? new Map<string, Label>();
      byItem.set(row.itemId, item);
      add(item, row.raterId, row.label);
    } else {
      const item = new Map<string, Label>();
      byItem.set(String(i), item);
      for (const [j, label] of row.entries()) {
        raters.add(String(j));
        if (label != null) add(item, String(j), label);
      }
    }
  }
  if (!values.length) throw new RangeError('Expected at least one annotation');
  const { categories, index } = scale(values, explicit);
  const raterIds = [...raters];
  const indices = new Map(raterIds.map((id, i) => [id, i]));
  const units = [...byItem].map(([itemId, item]) => ({
    itemId, votes: [...item].map(([id, value]) => ({ r: indices.get(id)!, label: index(value) })),
  }));
  return { units, categories, raterIds };
}

type Prepared = ReturnType<typeof prepare>;

export function computeKrippendorffAlpha(data: Ratings, options: Categories & { metric?: Metric } = {}) {
  return alphaFor(prepare(data, options.categories), options.metric ?? 'nominal');
}

function alphaFor({ categories, units }: Prepared, metric: Metric) {
  if (metric === 'interval' && categories.some(c => typeof c !== 'number')) {
    throw new RangeError('Interval categories must be numeric');
  }
  const K = categories.length;
  const coincidenceMatrix = square(K);
  const marginals = zeros(K);
  let includedItemCount = 0;
  for (const { votes } of units) {
    if (votes.length < 2) continue;
    includedItemCount++;
    const counts = new Map<number, number>();
    for (const { label } of votes) {
      counts.set(label, (counts.get(label) ?? 0) + 1);
      marginals[label]!++;
    }
    for (const [i, a] of counts) {
      for (const [j, b] of counts) coincidenceMatrix[i]![j]! += a * (b - Number(i === j)) / (votes.length - 1);
    }
  }
  const n = sum(marginals);
  if (!n) throw new RangeError('Expected at least one pairable item');
  // Differences of cumulative midpoints include half of each endpoint.
  let cumulative = 0;
  const ranks = marginals.map(m => {
    cumulative += m;
    return cumulative - m / 2;
  });
  let observed = 0;
  let expected = 0;
  for (let i = 0; i < K; i++) {
    for (let j = 0; j < i; j++) {
      const distance = metric === 'nominal' ? 1 : metric === 'ordinal'
        ? ranks[i]! - ranks[j]! : Number(categories[i]) - Number(categories[j]);
      observed += 2 * coincidenceMatrix[i]![j]! * distance ** 2;
      expected += 2 * marginals[i]! * marginals[j]! * distance ** 2;
    }
  }
  const observedDisagreement = observed / n;
  const expectedDisagreement = expected / (n * (n - 1));
  return {
    categories, metric, coincidenceMatrix, marginals, pairableValueCount: n, includedItemCount,
    observedDisagreement, expectedDisagreement,
    alpha: expectedDisagreement === 0 ? 1 : 1 - observedDisagreement / expectedDisagreement,
  };
}

/** Fleiss–Cohen–Everitt standard errors and untruncated 95% Wald limits. */
export function computeCohenWeightedKappa(
  a: readonly Label[], b: readonly Label[], options: Categories & { weights?: Weights } = {},
) {
  const n = a.length;
  if (!n || n !== b.length) throw new RangeError('Expected paired nonempty ratings');
  const { categories, index } = scale([...a, ...b], options.categories);
  const K = categories.length;
  if (K < 2) throw new RangeError('Expected at least two categories');
  const weights = options.weights ?? 'unweighted';
  if (typeof weights !== 'string' && (weights.length !== K || weights.some(row => row.length !== K))) {
    throw new RangeError('Expected K by K weights');
  }
  const confusionMatrix = square(K);
  const rows = zeros(K);
  const columns = zeros(K);
  for (let t = 0; t < n; t++) {
    const i = index(a[t]!);
    const j = index(b[t]!);
    confusionMatrix[i]![j]!++;
    rows[i]!++;
    columns[j]!++;
  }
  const rowMean = zeros(K);
  const columnMean = zeros(K);
  let observedAgreement = 0;
  let expectedAgreement = 0;
  const w = confusionMatrix.map((row, i) => row.map((count, j) => {
    const d = Math.abs(i - j) / (K - 1);
    const weight = weights === 'unweighted' ? Number(i === j) : weights === 'linear' ? 1 - d
      : weights === 'quadratic' ? 1 - d * d : weights[i]![j]!;
    if (!Number.isFinite(weight) || weight < 0 || weight > 1) throw new RangeError('Expected weights in [0, 1]');
    rowMean[i]! += weight * columns[j]! / n;
    columnMean[j]! += weight * rows[i]! / n;
    observedAgreement += weight * count;
    expectedAgreement += weight * rows[i]! * columns[j]!;
    return weight;
  }));
  observedAgreement /= n;
  expectedAgreement /= n * n;
  if (expectedAgreement === 1) throw new RangeError('Cohen kappa undefined for unit expected agreement');
  const kappa = (observedAgreement - expectedAgreement) / (1 - expectedAgreement);
  // Center the influence function under the empirical joint distribution
  // and under the product of the two margins for the independence test.
  let variance = 0;
  let nullVariance = 0;
  w.forEach((row, i) => row.forEach((weight, j) => {
    const shift = rowMean[i]! + columnMean[j]! - 2 * expectedAgreement;
    variance += confusionMatrix[i]![j]! / n * (weight - observedAgreement - (1 - kappa) * shift) ** 2;
    nullVariance += rows[i]! * columns[j]! / (n * n) * (weight - expectedAgreement - shift) ** 2;
  }));
  const standardError = Math.sqrt(variance / n) / (1 - expectedAgreement);
  const nullStandardError = Math.sqrt(nullVariance / n) / (1 - expectedAgreement);
  const margin = 1.959963984540054 * standardError;
  return {
    categories, confusionMatrix, observedAgreement, expectedAgreement, kappa, standardError,
    nullStandardError, ...significance(kappa, nullStandardError), ciLower: kappa - margin, ciUpper: kappa + margin,
  };
}

export interface DawidSkeneOptions extends Categories {
  maxIterations?: number;
  tolerance?: number;
  priorSmoothing?: number;
  confusionSmoothing?: number;
}

// Unidentified MLE rows (no effective observations) use a uniform distribution.
function normalize(xs: number[]) {
  const total = sum(xs);
  return xs.map(x => total ? x / total : 1 / xs.length);
}

export type ReliabilityClass = 'reliable' | 'noisy' | 'spammer' | 'adversarial';

// Descriptive heuristic. Nearly identical conditional rows convey little
// information even when a constant prediction has high marginal accuracy.
function reliability(matrix: number[][], accuracy: number): ReliabilityClass {
  const chance = 1 / matrix.length;
  const first = matrix[0]!;
  if (matrix.some(row => row.some((v, j) => Math.abs(v - first[j]!) > 0.05))) {
    if (accuracy < chance - 0.05) return 'adversarial';
    if (accuracy >= Math.max(0.8, chance)) return 'reliable';
    return 'noisy';
  }
  return 'spammer';
}

/** Soft vote initialization. Label orientation is not identifiable from votes
 * alone. History includes the Dirichlet log penalty (without constants) when
 * pseudocounts are positive. Posterior entropy is in nats. */
export function estimateDawidSkene(data: Ratings, options: DawidSkeneOptions = {}) {
  return fit(prepare(data, options.categories), options);
}

function fit({ categories, units, raterIds }: Prepared, options: DawidSkeneOptions) {
  const {
    maxIterations = 200, tolerance = 1e-10, priorSmoothing = 1e-6, confusionSmoothing = 1e-6,
  } = options;
  if (!Number.isSafeInteger(maxIterations) || maxIterations < 1) throw new RangeError('Invalid iteration limit');
  for (const x of [tolerance, priorSmoothing, confusionSmoothing]) {
    if (!Number.isFinite(x) || x < 0) throw new RangeError('Expected finite nonnegative EM parameters');
  }
  const K = categories.length;
  let posteriors = units.map(({ votes }) => {
    const counts = zeros(K);
    for (const { label } of votes) counts[label]!++;
    return normalize(counts);
  });

  function maximize() {
    const prior = zeros(K).fill(priorSmoothing);
    const counts = raterIds.map(() => categories.map(() => zeros(K).fill(confusionSmoothing)));
    units.forEach(({ votes }, i) => {
      posteriors[i]!.forEach((p, k) => {
        prior[k]! += p;
        for (const { r, label } of votes) counts[r]![k]![label]! += p;
      });
    });
    return { prevalences: normalize(prior), matrices: counts.map(matrix => matrix.map(normalize)) };
  }

  const logLikelihoodHistory: number[] = [];
  let converged = false;
  let maxLikelihoodDrop = 0;
  let logLikelihood = 0;
  let model = maximize();
  for (let iteration = 0; iteration < maxIterations; iteration++) {
    if (iteration) model = maximize();
    const logPrior = model.prevalences.map(Math.log);
    const logMatrices = model.matrices.map(matrix => matrix.map(row => row.map(Math.log)));
    logLikelihood = 0;
    posteriors = units.map(({ votes }) => {
      const scores = logPrior.map((prior, k) => {
        let score = prior;
        for (const { r, label } of votes) score += logMatrices[r]![k]![label]!;
        return score;
      });
      const peak = Math.max(...scores);
      const masses = scores.map(s => Math.exp(s - peak));
      const total = sum(masses);
      logLikelihood += peak + Math.log(total);
      return masses.map(m => m / total);
    });
    let objective = logLikelihood;
    if (priorSmoothing) objective += priorSmoothing * sum(logPrior);
    if (confusionSmoothing) {
      for (const matrix of logMatrices) objective += confusionSmoothing * sum(matrix.map(sum));
    }
    if (!Number.isFinite(objective)) throw new RangeError('Nonfinite EM objective');
    const previous = logLikelihoodHistory.at(-1);
    logLikelihoodHistory.push(objective);
    if (previous !== undefined) {
      maxLikelihoodDrop = Math.max(maxLikelihoodDrop, previous - objective);
      if (Math.abs(objective - previous) <= tolerance) {
        converged = true;
        break;
      }
    }
  }
  const { prevalences, matrices } = model;
  const items = units.map(({ itemId }, i) => {
    const posterior = posteriors[i]!;
    const confidence = Math.max(...posterior);
    const entropy = sum(posterior.map(p => p ? -p * Math.log(p) : 0));
    return { itemId, posterior, predictedLabel: categories[posterior.indexOf(confidence)]!, confidence, entropy };
  });
  const raters = raterIds.map((raterId, r) => {
    const confusionMatrix = matrices[r]!;
    const accuracy = sum(prevalences.map((p, k) => p * confusionMatrix[k]![k]!));
    return { raterId, confusionMatrix, accuracy, raterReliabilityClass: reliability(confusionMatrix, accuracy) };
  });
  return {
    categories, prevalences, items, raters, logLikelihood, logLikelihoodHistory, converged,
    iterations: logLikelihoodHistory.length, maxLikelihoodDrop, monotoneVerified: maxLikelihoodDrop <= 1e-10,
  };
}

/** Unavailable agreement measures are null. EM retains even singleton units. */
export function evaluateAnnotationQualitySuite(data: Ratings, options: DawidSkeneOptions & { metric?: Metric } = {}) {
  const prepared = prepare(data, options.categories);
  const { categories, units } = prepared;
  const n = units[0]!.votes.length;
  const balanced = categories.length >= 2 && n >= 2 && units.every(u => u.votes.length === n);
  return {
    fleiss: balanced ? computeFleissKappa(units.map(u => u.votes.map(v => categories[v.label]!)), { categories }) : null,
    krippendorff: units.some(u => u.votes.length >= 2) ? alphaFor(prepared, options.metric ?? 'nominal') : null,
    dawidSkene: fit(prepared, options),
  };
}
