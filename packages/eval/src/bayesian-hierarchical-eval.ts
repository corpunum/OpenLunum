/**
 * Offline hierarchical evaluation. Groups are independent. Unless explicitly
 * stated, intervals condition on fitted hyperparameters (empirical Bayes).
 * All ranks are descending, one-based midranks. Array indices are zero-based.
 */

function sum(values: readonly number[]) {
  let total = 0, correction = 0;
  for (const x of values) {
    const next = total + x;
    correction += Math.abs(total) >= Math.abs(x) ? (total - next) + x : (x - next) + total;
    total = next;
  }
  return total + correction;
}

function checkLevel(level: number) {
  if (!(Number.isFinite(level) && level > 0 && level < 1)) throw new RangeError('Expected level in (0, 1)');
}

function interval(center: number, halfWidth: number): [number, number] {
  const lower = center - halfWidth, upper = center + halfWidth;
  if (!Number.isFinite(lower) || !Number.isFinite(upper)) throw new RangeError('Interval overflow');
  return [lower, upper];
}

// Normal tail by a convergent integral series near zero, and Laplace's
// continued fraction for the Mills ratio outside the central region.
function normalQuantile(p: number) {
  if (p === 0.5) return 0;
  const tail = Math.min(p, 1 - p);
  let lo = 0, hi = 40;
  for (let j = 0; j < 65; j++) {
    const z = (lo + hi) / 2;
    const density = Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI);
    let q: number;
    if (z < 2) {
      let term = z, integral = z;
      for (let i = 3; i <= 63; i += 2) {
        term *= z * z / i;
        integral += term;
      }
      q = 0.5 - density * integral;
    } else {
      let r = 0;
      for (let i = 128; i > 0; i--) r = i / (z + r);
      q = density / (z + r);
    }
    if (q > tail) lo = z;
    else hi = z;
  }
  return (p < 0.5 ? -1 : 1) * (lo + hi) / 2;
}

function studentTQuantile(p: number, df: number) {
  if (p === 0.5) return 0;
  const q = 2 * Math.min(p, 1 - p);
  // Invert the small tail so x or 1-x is never lost to cancellation.
  const x = q < 0.5 ? betaQuantile(q, df / 2, 0.5) : betaQuantile(1 - q, 0.5, df / 2);
  return (p < 0.5 ? -1 : 1) * Math.sqrt(df * (q < 0.5 ? (1 - x) / x : x / (1 - x)));
}

// log Gamma(x) minus the leading Stirling terms. Shift small arguments up
// before evaluating the Bernoulli expansion, including for noninteger x.
function stirlingRemainder(x: number) {
  let r = 0;
  while (x < 12) {
    r += (x + 0.5) * (x < 1 ? Math.log1p(x) - Math.log(x) : Math.log1p(1 / x)) - 1;
    x++;
  }
  const t = 1 / (x * x);
  return r + (1 / 12 - t * (1 / 360 - t * (1 / 1260 - t * (1 / 1680 - t * (1 / 1188 - t * 691 / 360360))))) / x;
}

// d(x,y) = x log(x/y) + y - x. Series in v = (x-y)/(x+y) when
// the two observations are close, including at a likelihood maximum.
function deviance(x: number, y: number) {
  if (x === 0) return y;
  const diff = x - y;
  if (Math.abs(diff) >= 0.1 * (x + y)) return x * (Math.log(x) - Math.log(y)) - diff;
  const v = diff / (x + y);
  let term = 2 * x * v, value = diff * v;
  for (let i = 3; i <= 19; i += 2) {
    term *= v * v;
    value += term / i;
  }
  return value;
}

// log[x^a (1-x)^b / B(a,b)] at x = a/(a+b).
function logBetaPeak(a: number, b: number) {
  return 0.5 * (Math.log(a) + Math.log(b) - Math.log(a + b) - Math.log(2 * Math.PI))
    + stirlingRemainder(a + b) - stirlingRemainder(a) - stirlingRemainder(b);
}

function checkShapes(a: number, b: number) {
  if (!(a > 0 && b > 0 && Number.isFinite(a + b))) throw new RangeError('Expected positive finite beta shapes');
}

// DLMF 8.17.22, modified Lentz iteration with pairs of terms contracted.
// The new numerators are -d_(2j-1)*d_(2j) and the denominators are
// 1+d_(2j)+d_(2j+1). Expand the latter in terms of a*y-b*x to preserve
// small differences. Keep y=1-x separately when swapping the tails.
function betaTail(x: number, y: number, a: number, b: number, peak: number) {
  const n = a + b;
  const logFront = peak - deviance(a, n * x) - deviance(b, n * y);
  const guard = (v: number) => Math.abs(v) < 1e-300 ? 1e-300 : v;
  const offset = a * y - b * x;
  let c = guard((offset + 1) / (a + 1)), d = 0, f = c;
  let odd = x * (n / (a + 1));
  for (let j = 1; j <= 1_000_000; j++) {
    const t = a + 2 * j;
    const even = (j / t) * ((b - j) / (t - 1)) * x;
    const numerator = odd * even;
    const denominator = even + (((a + j) / t) * (offset + j * y + 2 * j + 1) + j * (j + 1) / t) / (t + 1);
    odd = ((a + j) / t) * ((n + j) / (t + 1)) * x;
    c = guard(denominator + numerator / c);
    d = 1 / guard(denominator + numerator * d);
    const change = c * d;
    f *= change;
    if (Math.abs(change - 1) <= 4 * Number.EPSILON) {
      const result = Math.exp(logFront - Math.log(f) - Math.log(a));
      if (Number.isFinite(result)) return Math.min(1, result);
      break;
    }
  }
  throw new RangeError('Incomplete beta failed to converge');
}

function betaMass(x: number, a: number, b: number, peak: number, upper: boolean) {
  if (a === b && x === 0.5) return 0.5;
  const swap = x > (a + 1) / (a + b + 2);
  const mass = swap ? betaTail(1 - x, x, b, a, peak) : betaTail(x, 1 - x, a, b, peak);
  return swap === upper ? mass : 1 - mass;
}

/** Regularized incomplete beta I_x(a,b). */
export function regularizedBeta(x: number, a: number, b: number): number {
  checkShapes(a, b);
  if (!(Number.isFinite(x) && x >= 0 && x <= 1)) throw new RangeError('Expected x in [0, 1]');
  if (x === 0 || x === 1) return x;
  if (a === 1) return -Math.expm1(b * Math.log1p(-x));
  if (b === 1) return x ** a;
  return betaMass(x, a, b, logBetaPeak(a, b), false);
}

/** Invert the smaller probability by bisection down to adjacent floats. */
export function betaQuantile(p: number, a: number, b: number): number {
  checkShapes(a, b);
  if (!(Number.isFinite(p) && p >= 0 && p <= 1)) throw new RangeError('Expected p in [0, 1]');
  if (p === 0 || p === 1 || (a === b && p === 0.5)) return p;
  return invertBetaTail(Math.min(p, 1 - p), a, b, p > 0.5);
}

function invertBetaTail(tail: number, a: number, b: number, upper: boolean) {
  if (a === 1) return -Math.expm1((upper ? Math.log(tail) : Math.log1p(-tail)) / b);
  if (b === 1) return Math.exp((upper ? Math.log1p(-tail) : Math.log(tail)) / a);
  const peak = logBetaPeak(a, b);
  let lo = 0, hi = 1;
  for (;;) {
    const mid = (lo + hi) / 2;
    if (mid === lo || mid === hi) return mid;
    const mass = betaMass(mid, a, b, peak, upper);
    if (mass === tail) return mid;
    if (upper ? mass > tail : mass < tail) lo = mid;
    else hi = mid;
  }
}

// Beta-binomial partial pooling ------------------------------------------------

export interface BinomialGroup {
  k: number;
  n: number;
}

export interface BetaPrior {
  alpha: number;
  beta: number;
}

export type BetaFitMethod = 'mom' | 'weightedMom' | 'mle';
export interface BetaBinomialOptions {
  /** Supply known shapes instead of estimating the prior. */
  prior?: BetaPrior;
  method?: BetaFitMethod;
  level?: number;
  /** Posterior draws for probability of best. Defaults to 16384, seed 0. */
  draws?: number;
  seed?: number;
}

export interface FittedBeta {
  mu: number;
  /** Infinity denotes complete pooling. The two-point limit has concentration zero. */
  concentration: number;
  /** Null shapes indicate a point mass or a distribution on {0, 1}. */
  alpha: number | null;
  beta: number | null;
  boundary: 'complete' | 'extremes' | 'unidentified' | null;
}

function checkCounts(groups: readonly BinomialGroup[]) {
  if (!groups.length) throw new RangeError('Expected binomial counts');
  for (const { k, n } of groups) {
    if (!Number.isSafeInteger(n) || !Number.isSafeInteger(k) || k < 0 || k > n) {
      throw new RangeError('Expected safe integers 0 <= k <= n');
    }
  }
}

function fittedBeta(mu: number, concentration: number, unidentified = false): FittedBeta {
  const boundary = unidentified ? 'unidentified' : concentration === Infinity ? 'complete'
    : concentration === 0 ? 'extremes' : null;
  return { mu, concentration, boundary,
    alpha: boundary ? null : mu * concentration,
    beta: boundary ? null : (1 - mu) * concentration };
}

// Evaluate the *normalized* probability, including the binomial coefficient.
// Factor the likelihood at the posterior mean. This avoids subtracting
// log-gammas of order n log n, even when concentration greatly exceeds n.
function marginalLogLikelihood(groups: readonly BinomialGroup[], fit: FittedBeta) {
  const { mu, alpha: a, beta: b } = fit;
  const peak = a === null ? 0 : logBetaPeak(a, b!);
  return sum(groups.map(({ k, n }) => {
    if (n === 0) return 0;
    const f = n - k;
    if (fit.boundary === 'extremes') return f === 0 ? Math.log(mu) : Math.log1p(-mu);
    const binomialPeak = k === 0 || f === 0 ? 0 : 0.5 * Math.log(n / (k * f * 2 * Math.PI))
      + stirlingRemainder(n) - stirlingRemainder(k) - stirlingRemainder(f);
    if (a === null || b === null) return binomialPeak - deviance(k, n * mu) - deviance(f, n * (1 - mu));
    const total = a + b + n, x = (a + k) / total, y = (b + f) / total;
    return binomialPeak + peak - logBetaPeak(a + k, b + f)
      - deviance(k, n * x) - deviance(f, n * y) - deviance(a, (a + b) * x) - deviance(b, (a + b) * y);
  }));
}

/** Exact marginal log probability under a specified proper beta prior. */
export function betaBinomialLogLikelihood(groups: readonly BinomialGroup[], prior: BetaPrior) {
  checkCounts(groups);
  const { alpha, beta } = prior;
  checkShapes(alpha, beta);
  const value = marginalLogLikelihood(groups, { ...prior, mu: alpha / (alpha + beta),
    concentration: alpha + beta, boundary: null });
  if (!Number.isFinite(value)) throw new RangeError('Marginal likelihood exceeds numeric range');
  return value;
}

// Sums of x/(x+j) and its square, j=0,...,k-1, i.e. scaled digamma and
// trigamma differences. Use the recurrences for small arguments and the
// Euler-Maclaurin expansion above 12, so runtime is independent of counts.
function harmonic(x: number, k: number) {
  const count = k;
  let h = 0, r = 0, z = x;
  while (k && (z < 12 || k <= 8)) {
    const t = x / z;
    h += t;
    r += t * t;
    z++;
    k--;
  }
  if (k) {
    const u = 1 / z, v = 1 / (z + k);
    const psi = (t: number) => t * t * (1 / 12 - t * t * (1 / 120 - t * t * (1 / 252
      - t * t * (1 / 240 - t * t / 132))));
    const tri = (t: number) => t * t * (0.5 + t * (1 / 6 - t * t * (1 / 30 - t * t * (1 / 42
      - t * t * (1 / 30 - t * t * 5 / 66)))));
    const difference = k * u * v;
    const correction = x * (difference / 2 + (psi(u) - psi(v)));
    h += x * Math.log1p(k / z) + correction;
    r += x * x * (difference + (tri(u) - tri(v)));
    if (k === count) return { h, r, correction };
  }
  return { h, r, correction: h - x * Math.log1p(count / x) };
}

// For fixed M the log likelihood is strictly concave in mu. Use bracketed
// Newton steps, then the Schur complement for the profile curvature in log M.
function betaProfile(groups: readonly BinomialGroup[], logM: number, initial: number) {
  const m = Math.exp(logM);
  let lo = 0, hi = 1, mu = initial;
  for (let step = 0; step < 100; step++) {
    const q = 1 - mu;
    let a = 0, b = 0, aa = 0, bb = 0;
    for (const { k, n } of groups) {
      const left = harmonic(m * mu, k), right = harmonic(m * q, n - k);
      a += left.h;
      b += right.h;
      aa += left.r;
      bb += right.r;
    }
    const slope = a / mu - b / q;
    const information = aa / (mu * mu) + bb / (q * q);
    const delta = slope / information;
    if (Math.abs(delta) <= 16 * Number.EPSILON * mu || hi - lo <= 4 * Number.EPSILON * mu) {
      // Combine the three leading logarithms as a negative KL divergence.
      // Direct subtraction loses the entire score for large, similar counts.
      const base = groups.map(({ n }) => harmonic(m, n));
      const score = sum(groups.map(({ k, n }, i) => {
        const x = m * mu, y = m * q;
        return harmonic(x, k).correction + harmonic(y, n - k).correction - base[i]!.correction
          - deviance(x, m * ((x + k) / (m + n))) - deviance(y, m * ((y + (n - k)) / (m + n)));
      }));
      const cross = (a - aa) / mu - (b - bb) / q;
      const curvature = score - aa - bb + sum(base.map(x => x.r)) + cross * cross / information;
      return { mu, score, curvature, logM };
    }
    if (slope > 0) lo = mu;
    else hi = mu;
    const next = mu + delta;
    mu = next > lo && next < hi ? next : (lo + hi) / 2;
  }
  throw new RangeError('Beta-binomial mean did not converge');
}

function betaMLE(groups: readonly BinomialGroup[], pooled: number) {
  if (groups.every(({ k, n }) => k === 0 || k === n)) {
    return fittedBeta(groups.filter(g => g.k > 0).length / groups.length, 0);
  }
  let best = fittedBeta(pooled, Infinity);
  let likelihood = marginalLogLikelihood(groups, best);
  // Search for interior maxima on a logarithmic grid and compare with
  // the exact binomial limit. Avoid inferring dispersion from roundoff.
  const limit = Math.log(groups.reduce((max, g) => Math.max(max, g.n), 0)) + 18;
  let left = betaProfile(groups, -24, 0.5);
  for (let t = -22.5; t <= limit + 1.5; t += 1.5) {
    const right = betaProfile(groups, t, left.mu);
    if (left.score > 0 && right.score <= 0) {
      let lo = left.logM, hi = right.logM;
      let point = right;
      for (let step = 0; step < 80 && hi - lo > 1e-11; step++) {
        const next = point.logM - point.score / point.curvature;
        point = betaProfile(groups, next > lo && next < hi ? next : (lo + hi) / 2, point.mu);
        if (point.score > 0) lo = point.logM;
        else hi = point.logM;
        if (Math.abs(point.score / point.curvature) < 1e-11) break;
      }
      const candidate = fittedBeta(point.mu, Math.exp(point.logM));
      const value = marginalLogLikelihood(groups, candidate);
      if (value > likelihood + 128 * Number.EPSILON * (groups.length + Math.abs(likelihood))) {
        likelihood = value;
        best = candidate;
      }
    }
    left = right;
  }
  return best;
}

/**
 * Fit by exact marginal likelihood (default), or match the first moment
 * and E[r(1-r)] = mu(1-mu)(1-1/n) M/(1+M), r=k/n. weightedMom uses
 * inverse sampling variance under a common binomial rate, proportional to n.
 * Zero-trial groups carry no information. For n=1 throughout, M is
 * unidentified and we report the complete-pooling representative explicitly.
 */
export function fitBetaBinomial(groups: readonly BinomialGroup[], method: BetaFitMethod = 'mle') {
  checkCounts(groups);
  if (!['mom', 'weightedMom', 'mle'].includes(method)) throw new RangeError('Unknown beta fit method');
  const observed = groups.filter(g => g.n > 0);
  if (!observed.length) throw new RangeError('Fitting requires at least one trial or a specified prior');
  // Fit the rarer outcome so that even a single failure in a very large
  // panel is retained when computing the likelihood and shape parameters.
  const weights = observed.map(g => method === 'mom' ? 1 : g.n);
  const mass = sum(weights);
  const successes = sum(observed.map(g => method === 'mom' ? g.k / g.n : g.k));
  const reflect = successes > mass / 2;
  const data = reflect ? observed.map(({ n, k }) => ({ k: n - k, n })) : observed;
  const mu = (reflect ? sum(data.map(g => method === 'mom' ? g.k / g.n : g.k)) : successes) / mass;
  let fit: FittedBeta;
  if (data.every(g => g.n === 1)) fit = fittedBeta(mu, Infinity, true);
  else if (mu === 0 || mu === 1) fit = fittedBeta(mu, Infinity);
  else if (method === 'mle') fit = betaMLE(data, mu);
  else {
    const within = sum(data.map(({ k, n }, i) => weights[i]! * (k / n) * ((n - k) / n)));
    const scale = mu * (1 - mu) * sum(data.map(({ n }, i) => weights[i]! * (1 - 1 / n)));
    fit = fittedBeta(mu, within >= scale ? Infinity : within / (scale - within));
  }
  const logLikelihood = marginalLogLikelihood(data, fit);
  if (!Number.isFinite(logLikelihood)) throw new RangeError('Beta fit exceeds numeric range');
  if (reflect) fit = { ...fit, mu: 1 - fit.mu, alpha: fit.beta, beta: fit.alpha };
  return { ...fit, method, logLikelihood };
}

function midranks(values: readonly number[]) {
  const order = values.map((_, i) => i).sort((a, b) => values[b]! - values[a]!);
  const ranks = Array<number>(values.length);
  for (let start = 0; start < order.length;) {
    let end = start + 1;
    while (end < order.length && values[order[end]!] === values[order[start]!]) end++;
    for (let i = start; i < end; i++) ranks[order[i]!] = (start + end + 1) / 2;
    start = end;
  }
  return ranks;
}

function betaPosterior({ k, n }: BinomialGroup, fit: FittedBeta, tail: number) {
  const { concentration: m, mu } = fit;
  const effectiveSampleSize = m + n;
  const dataWeight = n === 0 ? 0 : n / effectiveSampleSize;
  const shrinkage = n === 0 || !Number.isFinite(m) ? 1 : m / effectiveSampleSize;
  if (fit.alpha === null || fit.beta === null) {
    // M -> 0 gives a two-point prior. An unobserved group keeps that
    // mixture, whereas any homogeneous nonempty group has a point mass.
    const mixture = m === 0 && n === 0;
    const mean = m === 0 && n > 0 ? k / n : mu;
    const credibleInterval: [number, number] = mixture
      ? [Number(1 - mean < tail), Number(mean > tail)] : [mean, mean];
    return { alpha: null, beta: null, mean, mode: mixture ? mean === 0.5 ? null : Math.round(mean) : mean,
      variance: mixture ? mean * (1 - mean) : 0, credibleInterval, dataWeight, shrinkage, effectiveSampleSize };
  }
  const alpha = fit.alpha + k, beta = fit.beta + (n - k);
  const mean = alpha / effectiveSampleSize;
  const variance = mean * (beta / effectiveSampleSize) / (effectiveSampleSize + 1);
  // A uniform density or a U-shaped density has no unique mode.
  let mode: number | null;
  if (alpha > 1 && beta > 1) mode = (alpha - 1) / ((alpha - 1) + (beta - 1));
  else if ((alpha === 1 && beta === 1) || (alpha < 1 && beta < 1)) mode = null;
  else mode = alpha <= 1 && beta >= 1 ? 0 : 1;
  const credibleInterval: [number, number] = [
    invertBetaTail(tail, alpha, beta, false), invertBetaTail(tail, alpha, beta, true),
  ];
  return { alpha, beta, mean, mode, variance, credibleInterval, dataWeight, shrinkage, effectiveSampleSize };
}

// Mulberry32 as in seeded-random.ts, using bin midpoints for an OPEN
// uniform on (0,1). Keep all RNG state local to one ranking.
function posteriorSampler(seed: number) {
  let state = seed;
  function uniform() {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = Math.imul(state ^ (state >>> 15), state | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return (((x ^ (x >>> 14)) >>> 0) + 0.5) / 0x100000000;
  }
  // Marsaglia-Tsang with the shape-boost identity for shape < 1.
  function logGammaDraw(shape: number): number {
    if (shape < 1) return logGammaDraw(shape + 1) + Math.log(uniform()) / shape;
    const d = shape - 1 / 3, c = 1 / (3 * Math.sqrt(d));
    for (;;) {
      const z = Math.sqrt(-2 * Math.log(uniform())) * Math.cos(2 * Math.PI * uniform());
      if (c * z <= -1) continue;
      const logV = 3 * Math.log1p(c * z), u = uniform();
      if (u < 1 - 0.0331 * z ** 4 || Math.log(u) < 0.5 * z * z + d * (logV - Math.expm1(logV))) {
        return Math.log(d) + logV;
      }
    }
  }
  return (p: ReturnType<typeof betaPosterior>) => {
    if (p.alpha === null || p.beta === null) return p.variance === 0 ? p.mean : Number(uniform() < p.mean);
    // Compare logits, avoiding artificial ties when a beta draw rounds to 0 or 1.
    const logit = logGammaDraw(p.alpha) - logGammaDraw(p.beta);
    if (!Number.isFinite(logit)) throw new RangeError('Beta draw exceeds numeric range');
    return logit;
  };
}

function probabilityBest(rows: ReturnType<typeof betaPosterior>[], draws: number, seed: number) {
  // Pool wins of exchangeable posteriors. This preserves exact symmetry
  // even with a small simulation budget. Split ties at discrete boundaries.
  const classes = new Map<string, { size: number; wins: number }>();
  const labels = rows.map(row => {
    const key = row.alpha === null ? [row.mean, row.variance].join('/') : [row.alpha, row.beta].join('/');
    const label = classes.get(key) ?? { size: 0, wins: 0 };
    label.size++;
    classes.set(key, label);
    return label;
  });
  if (classes.size === 1) return rows.map(() => 1 / rows.length);
  const sample = posteriorSampler(seed);
  const count = rows.every(p => p.alpha === null && p.variance === 0) ? 1 : draws;
  const winners: number[] = [];
  for (let j = 0; j < count; j++) {
    let best = -Infinity;
    winners.length = 0;
    for (let i = 0; i < rows.length; i++) {
      const score = sample(rows[i]!);
      if (score > best) {
        winners.length = 0;
        best = score;
      }
      if (score === best) winners.push(i);
    }
    for (const i of winners) labels[i]!.wins += 1 / winners.length;
  }
  return labels.map(label => label.wins / count / label.size);
}

/**
 * Posterior means minimize squared error. The separate probability of best
 * uses independent posterior draws conditional on the fitted prior. Ranks
 * include zero-trial groups. The audit compares only observed groups.
 * dataWeight = n/(n+M), shrinkage is the complementary prior weight,
 * effectiveSampleSize = n+M. Nonunique posterior modes are null.
 */
export function betaBinomial(groups: readonly BinomialGroup[], options: BetaBinomialOptions = {}) {
  const { level = 0.95, draws = 16384, seed = 0, prior } = options;
  checkLevel(level);
  if (!Number.isSafeInteger(draws) || draws < 1 || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new RangeError('Expected positive integer draws and uint32 seed');
  }
  if (prior !== undefined && options.method !== undefined) throw new RangeError('Specify either method or prior');
  const fit = prior === undefined ? fitBetaBinomial(groups, options.method) : {
    logLikelihood: betaBinomialLogLikelihood(groups, prior), method: 'fixed' as const,
    mu: prior.alpha / (prior.alpha + prior.beta), concentration: prior.alpha + prior.beta,
    alpha: prior.alpha, beta: prior.beta, boundary: null,
  };
  const rows = groups.map(group => betaPosterior(group, fit, (1 - level) / 2));
  const ranks = midranks(rows.map(p => p.mean));
  const best = probabilityBest(rows, draws, seed);
  const posteriors = rows.map((row, i) => ({ ...row, rank: ranks[i]!, probabilityBest: best[i]! }));
  return { prior: fit, level, draws, seed, posteriors };
}

// James–Stein shrinkage under total squared error -----------------------------

export interface JamesSteinOptions {
  /** A fixed prior mean (default 0), or a fitted intercept costing one degree of freedom. */
  target?: number | 'grandMean';
  /** Defaults to positivePart for equal variances and morris otherwise. */
  method?: 'classic' | 'positivePart' | 'morris';
}

export interface JamesSteinResult {
  method: NonNullable<JamesSteinOptions['method']>;
  df: number;
  target: number;
  /** Fitted between-group variance for Morris, null when no variance was fitted. */
  priorVariance: number | null;
  estimates: number[];
  /** B_i is the weight on the target. Untruncated classic estimates can have B_i > 1. */
  shrinkage: number[];
  mleRisk: number;
  /** Stein's unbiased estimate of total squared-error risk. It can be negative. */
  sure: number;
  estimatedRiskReduction: number;
  /** Strict dominance in expectation under the stated model, never a per-sample guarantee. */
  riskReductionCertified: boolean;
}

/**
 * Independent normal coordinates with known sampling variances. For fewer than
 * three residual degrees of freedom the MLE is returned unchanged. With unequal
 * variances the classic rule uses Berger's inverse-variance direction. Positive
 * part caps its common numerator so no coordinate crosses the target. Morris
 * instead shrinks noisy coordinates more and has no general dominance guarantee.
 */
export function jamesStein(
  y: readonly number[], variance: number | readonly number[], options: JamesSteinOptions = {},
): JamesSteinResult {
  const { target = 0 } = options;
  const v = typeof variance === 'number' ? y.map(() => variance) : variance;
  if (!y.length || y.length !== v.length || (target !== 'grandMean' && !Number.isFinite(target))) {
    throw new RangeError('Expected nonempty aligned scores and variances, and a finite target or grandMean');
  }
  let best = 0;
  for (let i = 0; i < y.length; i++) {
    if (!Number.isFinite(y[i]) || !Number.isFinite(v[i]) || !(v[i]! > 0)) {
      throw new RangeError('Expected finite scores and strictly positive finite variances');
    }
    if (v[i]! < v[best]!) best = i;
  }
  const minimum = v[best]!;
  const equal = v.every(x => x === minimum);
  const { method = equal ? 'positivePart' : 'morris' } = options;
  if (method !== 'positivePart' && method !== 'classic' && method !== 'morris') {
    throw new RangeError('Unknown shrinkage method');
  }
  const grand = target === 'grandMean';
  const df = y.length - Number(grand);
  const mleRisk = sum(v);
  // Center before fitting to preserve small differences on a large offset.
  const origin = grand ? y[best]! : target;
  const x = y.map(value => value - origin);
  if (!Number.isFinite(mleRisk) || !x.every(Number.isFinite)) {
    throw new RangeError('James-Stein calculation exceeds numeric range');
  }
  const priorVariance = method === 'morris' && df >= 3
    ? pauleMandel(x, v, df, grand ? undefined : 0) : null;
  const weights = priorVariance === null ? v.map(() => 1)
    : v.map(value => (minimum + priorVariance) / (value + priorVariance));
  const total = sum(weights);
  const center = grand ? sum(x.map((value, i) => value * (weights[i]! / total))) : 0;
  const residuals = x.map(value => value - center);
  let shrinkage: number[];
  let estimatedRiskReduction: number;
  if (df < 3) {
    shrinkage = y.map(() => 0);
    estimatedRiskReduction = 0;
  } else if (priorVariance !== null) {
    // Morris (1983), JASA 78, equations (5.2)–(5.5). The fixed point
    // for A reduces to Q(A)=df, with the same zero boundary as Paule–Mandel.
    shrinkage = v.map(value => ((df - 2) / df) * (value / (value + priorVariance)));
    // Implicit differentiation gives dA/dy_i = 2 q_i / sum(q_j²)
    // for q_i = r_i/(V_i+A). A common rescaling of q cancels below.
    const q = residuals.map((r, i) => r * weights[i]!);
    const scale = q.reduce((m, value) => Math.max(m, Math.abs(value)), 0);
    const u = q.map(value => scale === 0 ? 0 : value / scale);
    const norm2 = sum(u.map(value => value * value));
    const uBar = grand ? sum(u.map((value, i) => value * weights[i]!)) / total : 0;
    estimatedRiskReduction = sum(shrinkage.map((b, i) => {
      const leverage = grand ? weights[i]! / total : 0;
      const correction = priorVariance > 0 ? 2 * u[i]! * (u[i]! - uBar) / norm2 : 0;
      return 2 * b * (1 - leverage - correction) * v[i]! - (b * residuals[i]!) ** 2;
    }));
  } else {
    // Let S = sum((r_i/V_i)²), c = df-2 and m = min(V_i). For
    // g_i = estimate_i-y_i = -c r_i/(V_i S), Euler's identity r·∇S=2S
    // gives sum V_i ∂g_i/∂y_i = -c²/S and ||g||² = c²/S.
    // Inside the cap g_i = -m r_i/V_i, with weighted divergence -m df.
    const c = df - 2;
    const scaled = residuals.map((r, i) => {
      const sd = Math.sqrt(v[i]!);
      return (r * (Math.sqrt(minimum) / sd)) / sd;
    });
    const scale = scaled.reduce((m, value) => Math.max(m, Math.abs(value)), 1);
    const scaledS = scale === Infinity ? Infinity : sum(scaled.map(value => (value / scale) ** 2));
    if (method === 'classic' && scaledS === 0) {
      throw new RangeError('Classic James-Stein is singular at the target. Use positivePart.');
    }
    const capped = method === 'positivePart' && scaledS * scale * scale <= c;
    const factor = capped ? 1 : (c / scaledS) / scale / scale;
    shrinkage = v.map(value => factor * (minimum / value));
    estimatedRiskReduction = minimum * (capped ? 2 * df - scaledS * scale * scale : c * factor);
  }
  const estimates = y.map((value, i) => {
    const b = shrinkage[i]!;
    return b > 0.5 ? origin + center + (1 - b) * residuals[i]! : value - b * residuals[i]!;
  });
  const sure = mleRisk - estimatedRiskReduction;
  if (!Number.isFinite(sure) || !Number.isFinite(origin + center) || !estimates.every(Number.isFinite)) {
    throw new RangeError('James-Stein calculation exceeds numeric range');
  }
  return {
    method, df, target: origin + center, priorVariance, estimates, shrinkage,
    mleRisk, sure, estimatedRiskReduction, riskReductionCertified: df >= 3 && (equal || method !== 'morris'),
  };
}

// Normal-normal random effects -----------------------------------------------

export interface NormalGroup {
  y: number;
  /** Known sampling variance of y, already accounting for sample size. */
  variance: number;
  /** Optional sample size for audit diagnostics only. */
  n?: number;
}

export interface NormalOptions {
  method?: 'DL' | 'PM' | 'REML';
  level?: number;
}

// Work in units of the largest precision. Center on that observation before
// computing the GLS mean and residuals to preserve small score differences.
function normalProfile(y: readonly number[], v: readonly number[], t: number, target?: number) {
  const pivot = v.reduce((j, x, i) => x < v[j]! ? i : j, 0);
  const scale = v[pivot]! + t;
  const w = v.map(x => scale / (x + t));
  const total = sum(w);
  const origin = target ?? y[pivot]!;
  const offset = target === undefined ? sum(y.map((x, i) => (x - origin) * w[i]!)) / total : 0;
  const squares = y.map((x, i) => ((x - origin - offset) / Math.sqrt(v[i]! + t)) ** 2);
  const q = sum(squares);
  if (!Number.isFinite(q)) throw new RangeError('Normal residuals exceed numeric range');
  return { t, pivot, scale, w, total, mu: origin + offset, q, squares };
}

// Scale the projected precision P by the *second* smallest variance.
// Isolate the pivot using P 1 = 0. This avoids both cancellation in
// tr(P) and underflow if the pivot has vastly higher precision.
function normalContrasts(y: readonly number[], v: readonly number[], t: number) {
  const { pivot, total, w, q, squares } = normalProfile(y, v, t);
  const scale = v.reduce((m, x, i) => i === pivot ? m : Math.min(m, x), Infinity) + t;
  const u = v.map((x, i) => i === pivot ? 0 : scale / (x + t));
  const c = sum(u.map((x, i) => x * (1 + (1 - w[i]!) / total)));
  const pivotTerm = sum(u.map((x, i) => x * (y[i]! - y[pivot]!))) / total / Math.sqrt(scale);
  const d = sum(u.map((x, i) => x * squares[i]!)) + pivotTerm ** 2;
  if (!Number.isFinite(c) || !Number.isFinite(d)) throw new RangeError('Contrast exceeds numeric range');
  return { t, pivot, scale, total, q, c, d };
}

// A bound on the squared contrast norm, also valid for a fixed center.
function normalBound(y: readonly number[], origin = y[0]!) {
  const bound = sum(y.map(x => (x - origin) ** 2));
  if (!Number.isFinite(bound)) throw new RangeError('Between-group variation exceeds numeric range');
  return bound;
}

// Bisect geometrically across widely separated variance scales, then linearly.
function varianceMidpoint(a: number, b: number, base: number) {
  return b / 16 > base + a
    ? Math.sqrt(base + a) * Math.sqrt(base + b) - base
    : a + (b - a) / 2;
}

function pauleMandel(y: readonly number[], v: readonly number[], df: number, target?: number) {
  const zero = normalProfile(y, v, 0, target);
  if (zero.q <= df) return 0;
  // Q(t) strictly decreases and is bounded above by ||y - origin||² / t.
  let a = 0;
  let b = normalBound(y, target) / df;
  while (b - a > 8 * Number.EPSILON * (zero.scale + b)) {
    const mid = varianceMidpoint(a, b, zero.scale);
    if (mid === a || mid === b) break;
    if (normalProfile(y, v, mid, target).q > df) a = mid;
    else b = mid;
  }
  return a + (b - a) / 2;
}

/**
 * Minimize -2 log restricted likelihood, allowing for multiple local minima.
 * With P the precision projected off the intercept, P' = -P². Both terms
 * in the derivative tr(P) - y'P²y decrease. Their endpoint bounds exclude
 * intervals without a root, even if the derivative at zero is positive.
 * For t >= ||y - origin||², y'P²y <= tr(P) since ||P|| <= 1/t.
 */
function remlVariance(y: readonly number[], v: readonly number[]) {
  const zero = normalContrasts(y, v, 0);
  type Profile = typeof zero;
  function deviance({ t, pivot, total, q }: Profile) {
    // Drop constant log variances and cancel log(v[pivot] + t) against
    // the precision scaling in log(sum 1/(v_i + t)).
    const logs = v.map((x, i) => i === pivot ? 0 :
      Number.isFinite(t / x) ? Math.log1p(t / x) : Math.log(t) - Math.log(x));
    return sum(logs) + Math.log(total) + q;
  }
  let best = 0;
  let minimum = deviance(zero);
  function search(a: Profile, b: Profile): void {
    // Bound the derivative multiplied by a.scale. c and d each include
    // their own positive scale, so rescale the right endpoint first.
    const ratio = a.scale / b.scale;
    const lower = ratio * b.c - a.d;
    const upper = a.c - ratio * b.d;
    if (lower > 0 || upper < 0) return;
    const width = b.t - a.t;
    const bracket = a.c <= a.d && b.c >= b.d;
    const tol = 64 * Number.EPSILON;
    // Ignore unbracketed ripples below floating-point likelihood resolution.
    const flat = Math.min(-lower, upper) * (width / a.scale) <= tol;
    if (!bracket && flat) return;
    const mid = varianceMidpoint(a.t, b.t, zero.scale);
    const m = normalContrasts(y, v, mid);
    const unresolved = flat && Math.abs(a.c - a.d) <= tol * a.c && Math.abs(b.c - b.d) <= tol * b.c;
    if (width <= tol * b.scale || unresolved || mid === a.t || mid === b.t) {
      const value = deviance(m);
      if (value < minimum) {
        minimum = value;
        best = mid;
      }
      return;
    }
    search(a, m);
    search(m, b);
  }
  search(zero, normalContrasts(y, v, normalBound(y)));
  return best;
}

/**
 * Inverse-variance meta-analysis with Q-based H² and I² (fraction, truncated
 * at zero). The unmodified HKSJ confidence interval uses Q(tau²)/(k-1)
 * and a Student t pivot. Group intervals condition on both fitted parameters
 * and thus collapse at complete pooling, even if the mean is uncertain.
 */
export function normalNormal(groups: readonly NormalGroup[], options: NormalOptions = {}) {
  const { method = 'REML', level = 0.95 } = options;
  checkLevel(level);
  if (method !== 'DL' && method !== 'PM' && method !== 'REML') throw new RangeError('Unknown variance method');
  if (groups.length < 2) throw new RangeError('At least two normal groups required');
  for (const { y, variance, n } of groups) {
    if (!Number.isFinite(y) || !Number.isFinite(variance) || variance <= 0 ||
        (n !== undefined && (!Number.isSafeInteger(n) || n <= 0))) {
      throw new RangeError('Expected finite scores, positive variances and optional positive integer sample sizes');
    }
  }
  const y = groups.map(g => g.y);
  const v = groups.map(g => g.variance);
  const df = groups.length - 1;
  const fixed = normalContrasts(y, v, 0);
  const Q = fixed.q;
  const H2 = Q / df;
  const I2 = Q > df ? (Q - df) / Q : 0;
  let tau2: number;
  switch (method) {
    case 'DL': tau2 = Math.max(0, Q - df) * (fixed.scale / fixed.c); break;
    case 'PM': tau2 = pauleMandel(y, v, df); break;
    case 'REML': tau2 = remlVariance(y, v); break;
  }
  if (!Number.isFinite(tau2)) throw new RangeError('Estimated variance exceeds numeric range');
  const { mu, q, scale, total, w } = normalProfile(y, v, tau2);
  const weights = w.map(x => x / total);
  const hksjSE = Math.sqrt(q / df / total) * Math.sqrt(scale);
  const tail = (1 - level) / 2;
  const hksjCI = interval(mu, -studentTQuantile(tail, df) * hksjSE);
  const z = -normalQuantile(tail);
  const posteriors = groups.map(g => {
    const shrinkage = g.variance / (g.variance + tau2);
    const dataWeight = tau2 / (g.variance + tau2);
    const mean = dataWeight <= 0.5 ? mu + dataWeight * (g.y - mu) : g.y + shrinkage * (mu - g.y);
    const variance = tau2 <= g.variance ? tau2 * shrinkage : g.variance * dataWeight;
    return { mean, variance, shrinkage, dataWeight, credibleInterval: interval(mean, z * Math.sqrt(variance)) };
  });
  return { method, level, mu, tau2, Q, df, I2, H2, weights, residualQ: q, hksjSE, hksjCI, posteriors };
}

// Multi-benchmark Gaussian factor analysis --------------------------------

export interface FactorAnalysisOptions {
  factors: number;
  /** Orthogonal rotation in standardized benchmark units, default varimax. */
  rotation?: 'varimax' | 'none';
  /** Floor on each uniqueness as a fraction of its observed variance. */
  minUniqueness?: number;
  maxIterations?: number;
  /** Absolute tolerance on the log likelihood gain per observed entry. */
  tolerance?: number;
  level?: number;
}

function faDot(x: number[], y: number[]) {
  let total = 0;
  for (let i = 0; i < x.length; i++) total += x[i]! * y[i]!;
  return total;
}

function faMatrix(n: number, entry: (i: number, j: number) => number) {
  return Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => entry(i, j)));
}

// Cholesky solves. A rank-deficient information matrix cannot identify
// Bartlett scores. The Gaussian posterior remains proper since it adds I.
function faCholesky(a: number[][]) {
  const n = a.length;
  const lower = faMatrix(n, () => 0);
  const threshold = Number.EPSILON * n * a.reduce((max, row, i) => Math.max(max, row[i]!), 0);
  let logDet = 0;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let x = a[i]![j]!;
      for (let t = 0; t < j; t++) x -= lower[i]![t]! * lower[j]![t]!;
      if (i === j) {
        if (!(x > threshold)) return null;
        logDet += Math.log(x);
        lower[i]![i] = Math.sqrt(x);
      } else lower[i]![j] = x / lower[j]![j]!;
    }
  }
  function solve(rhs: number[]) {
    const x = [...rhs];
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < i; j++) x[i]! -= lower[i]![j]! * x[j]!;
      x[i]! /= lower[i]![i]!;
    }
    for (let i = n - 1; i >= 0; i--) {
      for (let j = i + 1; j < n; j++) x[i]! -= lower[j]![i]! * x[j]!;
      x[i]! /= lower[i]![i]!;
    }
    return x;
  }
  return { solve, logDet, inverse: () => faMatrix(n, (i, j) => Number(i === j)).map(solve) };
}

function faRotate(row: number[], p: number, q: number, c: number, s: number) {
  const x = row[p]!, y = row[q]!;
  row[p] = c * x + s * y;
  row[q] = c * y - s * x;
}

// Cyclic symmetric Jacobi diagonalization. Work on a copy so that the
// sample correlation remains available for the partial correlations in KMO.
function faEigen(correlation: number[][]) {
  const a = correlation.map(row => [...row]), n = a.length;
  const vectors = faMatrix(n, (i, j) => Number(i === j));
  for (let sweep = 0; sweep < 100; sweep++) {
    let changed = false;
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        const cross = a[p]![q]!;
        if (Math.abs(cross) <= 8 * Number.EPSILON) continue;
        changed = true;
        const t = (a[p]![p]! - a[q]![q]!) / (2 * cross);
        const tan = (t < 0 ? -1 : 1) / (Math.abs(t) + Math.hypot(t, 1));
        const c = 1 / Math.hypot(1, tan), s = c * tan;
        for (let i = 0; i < n; i++) {
          faRotate(vectors[i]!, p, q, c, s);
          if (i === p || i === q) continue;
          faRotate(a[i]!, p, q, c, s);
          a[p]![i] = a[i]![p]!;
          a[q]![i] = a[i]![q]!;
        }
        a[p]![p]! += tan * cross;
        a[q]![q]! -= tan * cross;
        a[p]![q] = a[q]![p] = 0;
      }
    }
    if (!changed) {
      return a.map((row, i) => ({ value: Math.max(0, row[i]!), vector: vectors.map(v => v[i]!) }))
        .sort((x, y) => y.value - x.value);
    }
  }
  throw new RangeError('Factor eigendecomposition failed to converge');
}

function faKmo(correlation: number[][]) {
  const precision = faCholesky(correlation)?.inverse();
  if (!precision) return null;
  let marginal = 0, partial = 0;
  for (let i = 0; i < correlation.length; i++) {
    for (let j = 0; j < i; j++) {
      marginal += correlation[i]![j]! ** 2;
      partial += precision[i]![j]! ** 2 / (precision[i]![i]! * precision[j]![j]!);
    }
  }
  return marginal + partial > 0 ? marginal / (marginal + partial) : null;
}

// Maximize the sum of column variances of squared loadings by exact
// pairwise plane rotations. Each update preserves L L' and hence the fit.
function faVarimax(loadings: number[][]) {
  const n = loadings.length, k = loadings[0]!.length;
  for (let sweep = 0; sweep < 100; sweep++) {
    let largest = 0;
    for (let p = 0; p < k; p++) {
      for (let q = p + 1; q < k; q++) {
        let u = 0, v = 0, difference = 0, cross = 0;
        for (const row of loadings) {
          const a = row[p]! ** 2 - row[q]! ** 2, b = 2 * row[p]! * row[q]!;
          u += a;
          v += b;
          difference += a * a - b * b;
          cross += a * b;
        }
        const angle = Math.atan2(2 * (cross - u * v / n), difference - (u * u - v * v) / n) / 4;
        largest = Math.max(largest, Math.abs(angle));
        const c = Math.cos(angle), s = Math.sin(angle);
        for (const row of loadings) faRotate(row, p, q, c, s);
      }
    }
    if (largest < 1e-9) break;
  }
}

interface FaParameters {
  means: number[];
  loadings: number[][];
  psi: number[];
}

// Conditional on O, the observed columns, V=(I+L_O' Psi_O^-1 L_O)^-1.
// Group identical observation patterns to factor the precision just once.
function faExpectation(x: number[][], observed: number[][], params: FaParameters, score = false) {
  const { means, loadings, psi } = params, k = loadings[0]!.length;
  function pattern(columns: number[]) {
    const info = faMatrix(k, () => 0);
    let logDet = 0;
    for (const j of columns) {
      const l = loadings[j]!;
      logDet += Math.log(psi[j]!);
      for (let a = 0; a < k; a++) {
        for (let b = 0; b < k; b++) info[a]![b]! += l[a]! * l[b]! / psi[j]!;
      }
    }
    const bartlett = score && columns.length >= k ? faCholesky(info) : null;
    for (let i = 0; i < k; i++) info[i]![i]! += 1;
    const posterior = faCholesky(info);
    if (!posterior) throw new RangeError('Ill-conditioned factor posterior precision');
    return { posterior, covariance: posterior.inverse(), logDet: logDet + posterior.logDet, bartlett };
  }
  const cache = new Map<string, ReturnType<typeof pattern>>();
  let logLikelihood = 0;
  const rows = observed.map((columns, i) => {
    const key = columns.join(',');
    let block = cache.get(key);
    if (!block) {
      block = pattern(columns);
      cache.set(key, block);
    }
    const rhs = Array<number>(k).fill(0);
    for (const j of columns) {
      const r = (x[i]![j]! - means[j]!) / psi[j]!;
      for (let a = 0; a < k; a++) rhs[a]! += loadings[j]![a]! * r;
    }
    const z = block.posterior.solve(rhs);
    // Evaluate r' Sigma^-1 r as a sum of squares to avoid subtracting
    // nearly equal terms when benchmark noise approaches zero.
    let quadratic = faDot(z, z);
    for (const j of columns) {
      quadratic += (x[i]![j]! - means[j]! - faDot(loadings[j]!, z)) ** 2 / psi[j]!;
    }
    logLikelihood -= (columns.length * Math.log(2 * Math.PI) + block.logDet + quadratic) / 2;
    return { z, covariance: block.covariance, bartlett: block.bartlett?.solve(rhs) ?? null };
  });
  if (!Number.isFinite(logLikelihood)) throw new RangeError('Non-finite factor log likelihood');
  return { rows, logLikelihood };
}

// The M-step regresses each benchmark's observed responses on [z, 1].
// Include Var(z | x) in both the normal equations and expected residual SS.
function faMaximize(x: number[][], byColumn: number[][], rows: ReturnType<typeof faExpectation>['rows'],
  floor: number): FaParameters {
  const k = rows[0]!.z.length;
  const means: number[] = [], psi: number[] = [];
  const loadings = byColumn.map((indices, j) => {
    const gram = faMatrix(k + 1, () => 0), rhs = Array<number>(k + 1).fill(0);
    for (const i of indices) {
      const { z, covariance } = rows[i]!;
      const y = x[i]![j]!;
      gram[k]![k]!++;
      rhs[k]! += y;
      for (let a = 0; a < k; a++) {
        rhs[a]! += y * z[a]!;
        gram[k]![a]! += z[a]!;
        for (let b = 0; b <= a; b++) gram[a]![b]! += z[a]! * z[b]! + covariance[a]![b]!;
      }
    }
    const solution = faCholesky(gram)?.solve(rhs);
    if (!solution) throw new RangeError('Ill-conditioned factor regression');
    const mu = solution[k]!, loading = solution.slice(0, k);
    let ss = 0;
    for (const i of indices) {
      const { z, covariance } = rows[i]!;
      ss += (x[i]![j]! - mu - faDot(loading, z)) ** 2;
      for (let a = 0; a < k; a++) ss += loading[a]! * faDot(covariance[a]!, loading);
    }
    means.push(mu);
    psi.push(Math.max(floor, ss / indices.length));
    return loading;
  });
  return { means, loadings, psi };
}

/**
 * EM for independent standard-normal factors with ignorable missingness.
 * The mean-filled correlation is used only for initialization, scree and KMO.
 * The likelihood, scores and M-step use the observed cells alone.
 *
 * Means, loadings, communalities and uniquenesses use original benchmark
 * units (squared for variances). Ratios divide each factor's sum of squared
 * loadings by the fitted total variance. Regression scores are posterior
 * means, Bartlett scores are null where observed loadings lack full rank.
 * Prediction intervals for missing cells condition on the fitted parameters.
 */
export function factorAnalysis(data: readonly (readonly (number | null)[])[], options: FactorAnalysisOptions) {
  const { factors: k, minUniqueness: floor = 1e-6, rotation = 'varimax',
    maxIterations = 500, tolerance = 1e-8, level = 0.95 } = options;
  checkLevel(level);
  const width = data[0]?.length ?? 0;
  if (!Number.isSafeInteger(k) || k < 1 || k >= width) {
    throw new RangeError('Expected positive factor count below benchmark count');
  }
  if (!(floor > 0 && floor < 1) || !Number.isFinite(floor) ||
      !(tolerance > 0) || !Number.isFinite(tolerance) ||
      !Number.isSafeInteger(maxIterations) || maxIterations < 1 ||
      (rotation !== 'varimax' && rotation !== 'none')) throw new RangeError('Invalid factor analysis options');

  const byColumn = Array.from({ length: width }, () => [] as number[]);
  const observed = data.map((row, i) => {
    if (!Array.isArray(row) || row.length !== width) throw new RangeError('Expected rectangular matrix');
    const indices: number[] = [];
    for (let j = 0; j < width; j++) {
      const y = row[j];
      if (y === null || Number.isNaN(y)) continue;
      if (!Number.isFinite(y)) throw new RangeError('Expected finite scores, NaN or null');
      indices.push(j);
      byColumn[j]!.push(i);
    }
    return indices;
  });
  if (observed.filter(row => row.length).length <= k) throw new RangeError('Too few observed models for factors');

  // Center offsets relative to the first value, preserving small differences
  // on benchmarks with a large baseline.
  const x = data.map(() => Array<number>(width).fill(0));
  const centers: number[] = [], scales: number[] = [];
  let cells = 0, logJacobian = 0;
  const normalized = byColumn.map((indices, j) => {
    const count = indices.length;
    if (count < 2) throw new RangeError('Each benchmark needs at least two observations');
    const base = data[indices[0]!]![j]!;
    const offset = sum(indices.map(i => data[i]![j]! - base)) / count;
    const column = Array<number>(data.length).fill(0);
    for (const i of indices) column[i] = (data[i]![j]! - base) - offset;
    const ss = faDot(column, column), scale = Math.sqrt(ss / count);
    if (!(scale > 0) || !Number.isFinite(scale)) throw new RangeError('Expected positive finite benchmark variance');
    centers.push(base + offset);
    scales.push(scale);
    cells += count;
    logJacobian += count * Math.log(scale);
    for (const i of indices) {
      x[i]![j] = column[i]! / scale;
      column[i]! /= Math.sqrt(ss);
    }
    return column;
  });
  const correlation = faMatrix(width, (i, j) => i === j ? 1 : faDot(normalized[i]!, normalized[j]!));
  const eigen = faEigen(correlation), scree = eigen.map(pair => pair.value);
  const noise = scree.slice(k).reduce((a, b) => a + b, 0) / (width - k);
  const initial = byColumn.map((_, j) =>
    eigen.slice(0, k).map(({ value, vector }) => vector[j]! * Math.sqrt(Math.max(0, value - noise))));
  let params: FaParameters = {
    means: Array<number>(width).fill(0),
    loadings: initial,
    psi: initial.map(l => Math.max(floor, 1 - faDot(l, l))),
  };
  let fit = faExpectation(x, observed, params);
  let iterations = 0, converged = false;
  while (iterations < maxIterations) {
    const previous = fit.logLikelihood;
    params = faMaximize(x, byColumn, fit.rows, floor);
    fit = faExpectation(x, observed, params);
    iterations++;
    if (Math.abs(fit.logLikelihood - previous) <= tolerance * cells) {
      converged = true;
      break;
    }
  }

  if (rotation === 'varimax') faVarimax(params.loadings);
  // Fix the otherwise arbitrary sign of each column.
  for (let a = 0; a < k; a++) {
    const peak = params.loadings.reduce((p, row) => Math.abs(row[a]!) > Math.abs(p) ? row[a]! : p, 0);
    if (peak < 0) for (const row of params.loadings) row[a]! *= -1;
  }
  const { rows, logLikelihood } = faExpectation(x, observed, params, true);
  const loadings = params.loadings.map((row, j) => row.map(l => l * scales[j]!));
  const means = params.means.map((mu, j) => centers[j]! + mu * scales[j]!);
  const uniquenesses = params.psi.map((psi, j) => psi * scales[j]! ** 2);
  const communalities = loadings.map(l => faDot(l, l));
  const total = communalities.reduce((s, v, j) => s + v + uniquenesses[j]!, 0);
  if (!Number.isFinite(total) || uniquenesses.some(psi => psi <= 0)) {
    throw new RangeError('Fitted factor variances outside numeric range');
  }
  const explainedVarianceRatio = loadings[0]!.map((_, a) =>
    loadings.reduce((s, row) => s + row[a]! ** 2, 0) / total);
  const critical = -normalQuantile((1 - level) / 2);
  const predictionIntervals = data.map(() => Array<[number, number] | null>(width).fill(null));
  const imputed = data.map((row, i) => row.map((y, j) => {
    if (y !== null && !Number.isNaN(y)) return y;
    const { z, covariance } = rows[i]!, l = loadings[j]!;
    const prediction = means[j]! + faDot(l, z);
    const variance = uniquenesses[j]! + faDot(l, covariance.map(r => faDot(r, l)));
    predictionIntervals[i]![j] = interval(prediction, critical * Math.sqrt(variance));
    return prediction;
  }));
  return {
    means, loadings, communalities, uniquenesses, explainedVarianceRatio, scree, kmo: faKmo(correlation),
    regressionScores: rows.map(r => r.z), posteriorCovariances: rows.map(r => r.covariance),
    bartlettScores: rows.map(r => r.bartlett), imputed, predictionIntervals,
    logLikelihood: logLikelihood - logJacobian, iterations, converged,
  };
}

// Cross-estimator diagnostics -------------------------------------------------

// Kendall tau-b in O(n log n). Query a Fenwick tree of y ranks *before*
// inserting each block of equal x, so neither kind of tie contributes to
// concordance. The denominator counts pairs untied in each margin separately.
function tauB(x: number[], y: number[]) {
  const values = [...new Set(y)].sort((a, b) => a - b);
  const index = new Map(values.map((value, i) => [value, i + 1]));
  const tree = new Float64Array(values.length + 1);
  function prefix(i: number) {
    let count = 0;
    for (; i > 0; i -= i & -i) count += tree[i]!;
    return count;
  }
  const order = x.map((_, i) => i).sort((a, b) => x[a]! - x[b]!);
  const ranks = order.map(i => index.get(y[i]!)!);
  let balance = 0, pairsX = 0, pairsY = 0;
  for (let start = 0; start < x.length;) {
    let end = start + 1;
    while (end < x.length && x[order[start]!] === x[order[end]!]) end++;
    pairsX += start * (end - start);
    for (let i = start; i < end; i++) {
      const r = ranks[i]!;
      balance += prefix(r - 1) - (start - prefix(r));
    }
    for (let i = start; i < end; i++) {
      const r = ranks[i]!;
      pairsY += i - (prefix(r) - prefix(r - 1));
      for (let j = r; j < tree.length; j += j & -j) tree[j]!++;
    }
    start = end;
  }
  return pairsX && pairsY ? balance / Math.sqrt(pairsX * pairsY) : null;
}

function poolingDiagnostics(raw: (number | null)[], estimates: number[], shrinkage: number[], n: (number | null)[]) {
  const indices = raw.flatMap((x, i) => x === null ? [] : [i]);
  const before = indices.map(i => raw[i]!);
  const after = indices.map(i => estimates[i]!);
  const rawRanks = midranks(before), shrunkRanks = midranks(after);
  const shifts = indices.map((index, i) => ({
    index, raw: before[i]!, estimate: after[i]!, rawRank: rawRanks[i]!, shrunkRank: shrunkRanks[i]!,
    shift: rawRanks[i]! - shrunkRanks[i]!,
  }));
  const bySize = n.flatMap((size, i) => size === null ? [] : [{ index: i, n: size, shrinkage: shrinkage[i]! }])
    .sort((a, b) => a.n - b.n);
  return {
    kendallTau: tauB(before, after), shifts,
    meanAbsoluteShift: indices.length ? sum(shifts.map(row => Math.abs(row.shift))) / indices.length : null,
    meanShrinkage: sum(shrinkage) / shrinkage.length,
    bySize, sizeShrinkageTau: tauB(bySize.map(row => row.n), bySize.map(row => row.shrinkage)),
  };
}

export interface HierarchicalAuditInput {
  binomial?: readonly BinomialGroup[];
  betaOptions?: BetaBinomialOptions;
  normal?: readonly NormalGroup[];
  normalOptions?: NormalOptions;
  steinOptions?: JamesSteinOptions;
  benchmarks?: readonly (readonly (number | null)[])[];
  factorOptions?: FactorAnalysisOptions;
}

/**
 * Audit any combination of independent panels. The normal panel also
 * supplies the Stein comparison (grand-mean target by default). Benchmark
 * rows are models, columns are tasks. No cross-panel alignment is assumed.
 *
 * A positive shift means a move toward first place. Missing raw rates have
 * no rank. Sample-size diagnostics include zero trials and omit unknown n.
 * A null tau indicates there are no comparable pairs in at least one margin.
 */
export function runHierarchicalEvalAudit(input: HierarchicalAuditInput) {
  const { binomial, normal, benchmarks } = input;
  if (!binomial && !normal && !benchmarks) throw new RangeError('Supply at least one evaluation panel');
  if ((!binomial && input.betaOptions) || (!normal && (input.normalOptions || input.steinOptions)) ||
      (!benchmarks && input.factorOptions)) throw new RangeError('Options require the corresponding panel');

  function countsPanel(groups: readonly BinomialGroup[]) {
    const fit = betaBinomial(groups, input.betaOptions);
    const diagnostics = poolingDiagnostics(groups.map(g => g.n === 0 ? null : g.k / g.n),
      fit.posteriors.map(p => p.mean), fit.posteriors.map(p => p.shrinkage), groups.map(g => g.n));
    return { ...fit, diagnostics };
  }
  function normalPanel(groups: readonly NormalGroup[]) {
    const fit = normalNormal(groups, input.normalOptions);
    const y = groups.map(g => g.y), sizes = groups.map(g => g.n ?? null);
    const stein = jamesStein(y, groups.map(g => g.variance), { target: 'grandMean', ...input.steinOptions });
    const diagnostics = poolingDiagnostics(y, fit.posteriors.map(p => p.mean),
      fit.posteriors.map(p => p.shrinkage), sizes);
    return { ...fit, diagnostics,
      stein: { ...stein, diagnostics: poolingDiagnostics(y, stein.estimates, stein.shrinkage, sizes) } };
  }
  return {
    binomial: binomial ? countsPanel(binomial) : null,
    normal: normal ? normalPanel(normal) : null,
    factors: benchmarks ? factorAnalysis(benchmarks, input.factorOptions ?? { factors: 1 }) : null,
  };
}
