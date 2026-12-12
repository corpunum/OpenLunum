import { seededRandom } from './seeded-random.js';

function finite(x: number) {
  if (!Number.isFinite(x)) throw new RangeError('Expected finite values and arithmetic');
  return x;
}

function positive(x: number) {
  if (finite(x) <= 0) throw new RangeError('Expected a positive value');
  return x;
}

function count(x: number) {
  if (!Number.isSafeInteger(x) || x < 0) throw new RangeError('Expected a nonnegative integer');
  return x;
}

function probability(x: number) {
  if (positive(x) > 1) throw new RangeError('Expected a probability in (0, 1]');
  return x;
}

function binary(x: number) {
  if (x !== 0 && x !== 1) throw new RangeError('Expected a binary observation');
  return x;
}

export interface CusumOptions {
  model: 'gaussian' | 'bernoulli';
  mu0: number;
  k: number;
  threshold: number;
  direction?: 'up' | 'down' | 'both';
  resetOnAlarm?: boolean;
}

/** Page's chart in observation units for either model. Each call consumes one
 * observation. Indices are zero-based, peaks include the triggering sample,
 * and optional reset clears both excursions and the peak for the next call. */
export function createCusum({
  model, mu0, k, threshold, direction = 'both', resetOnAlarm = false,
}: CusumOptions) {
  finite(mu0);
  positive(threshold);
  if (finite(k) < 0) throw new RangeError('Expected nonnegative allowance');
  if (model !== 'gaussian' && model !== 'bernoulli') throw new RangeError('Unknown model');
  if (model === 'bernoulli' && (mu0 < 0 || mu0 > 1)) throw new RangeError('Invalid pass rate');
  if (!['up', 'down', 'both'].includes(direction)) throw new RangeError('Unknown direction');
  let up = 0, down = 0, peak = 0, index = 0;
  return (x: number) => {
    const delta = finite((model === 'bernoulli' ? binary(x) : finite(x)) - mu0);
    const nextUp = direction === 'down' ? 0 : finite(Math.max(0, up + (delta - k)));
    const nextDown = direction === 'up' ? 0 : finite(Math.max(0, down + (-delta - k)));
    up = nextUp;
    down = nextDown;
    peak = Math.max(peak, up, down);
    const alarm = Math.max(up, down) >= threshold;
    const result = { index: index++, up, down, peak, alarm };
    if (alarm && resetOnAlarm) up = down = peak = 0;
    return result;
  };
}

export interface EwmaOptions {
  mu0: number;
  sigma: number;
  lambda: number;
  L: number;
}

/** Two-sided chart initialized at the target. At index zero t = 1. */
export function createEwma({ mu0, sigma, lambda, L }: EwmaOptions) {
  finite(mu0);
  positive(sigma);
  probability(lambda);
  positive(L);
  const scale = positive(L * sigma * Math.sqrt(lambda / (2 - lambda)));
  const decay = Math.log1p(-lambda);
  let value = mu0, t = 0;
  return (x: number) => {
    const width = positive(scale * Math.sqrt(-Math.expm1(2 * (t + 1) * decay)));
    const lower = finite(mu0 - width), upper = finite(mu0 + width);
    value = finite(lambda * finite(x) + (1 - lambda) * value);
    return { index: t++, value, lower, upper, alarm: value < lower || value > upper };
  };
}

type Beta = { model: 'beta-bernoulli'; alpha: number; beta: number };
type Nig = { model: 'normal-inverse-gamma'; mu: number; kappa: number; alpha: number; beta: number };
type Prior = Beta | Nig;

export interface BocpdOptions {
  prior: Prior;
  hazardLambda: number;
  window: number;
  threshold: number;
}

// Lanczos approximation (g = 7), shifted to avoid reflection for small shapes.
function logGamma(x: number): number {
  if (x < 1) return logGamma(x + 1) - Math.log(x);
  const coefficients = [
    676.5203681218851, -1259.1392167224028, 771.3234287776531, -176.6150291621406,
    12.507343278686905, -0.13857109526572012, 9.984369578019572e-6, 1.5056327351493116e-7,
  ];
  let sum = 0.9999999999998099;
  for (const [i, c] of coefficients.entries()) sum += c / (x + i);
  const t = x + 6.5;
  return 0.5 * Math.log(2 * Math.PI) + (x - 0.5) * Math.log(t) - t + Math.log(sum);
}

function observe(p: Prior, x: number): [number, Prior] {
  const { alpha, beta } = p;
  if (p.model === 'beta-bernoulli') {
    const logDensity = Math.log(x ? alpha : beta) - Math.log(alpha + beta);
    return [logDensity, { model: p.model, alpha: alpha + x, beta: beta + (1 - x) }];
  }
  // Student-t with 2*alpha degrees of freedom and scale² = beta / (alpha*weight).
  const kappa = p.kappa + 1, weight = p.kappa / kappa;
  const delta = x - p.mu, increment = 0.5 * weight * delta * delta;
  const logDensity = logGamma(alpha + 0.5) - logGamma(alpha)
    + 0.5 * (Math.log(weight) - Math.log(2 * Math.PI) - Math.log(beta))
    - (alpha + 0.5) * Math.log1p(increment / beta);
  return [logDensity, {
    model: p.model, mu: finite(p.mu + delta / kappa), kappa,
    alpha: alpha + 0.5, beta: finite(beta + increment),
  }];
}

function logSumExp(values: number[]) {
  let max = -Infinity, sum = 0;
  for (const v of values) max = Math.max(max, v);
  for (const v of values) sum += Math.exp(v - max);
  return finite(max + Math.log(sum));
}

/** Unpruned Adams–MacKay recursion, O(t) space and work per observation.
 * A change follows the observation, so r=0 has mass H and uses the prior.
 * Alarm checks start at t > window to exclude guaranteed startup mass.
 * The returned posterior is a snapshot, indexed by run length. */
export function createBocpd({ prior, hazardLambda, window, threshold }: BocpdOptions) {
  if (finite(hazardLambda) <= 1) throw new RangeError('Expected hazardLambda > 1');
  count(window);
  probability(threshold);
  positive(prior.alpha);
  positive(prior.beta);
  if (prior.model === 'normal-inverse-gamma') {
    finite(prior.mu);
    positive(prior.kappa);
  } else if (prior.model !== 'beta-bernoulli') throw new RangeError('Unknown prior');

  const initial = { ...prior };
  const logHazard = -Math.log(hazardLambda), logSurvival = Math.log1p(-1 / hazardLambda);
  let states: Prior[] = [initial], logMass = [0];
  return (x: number) => {
    if (initial.model === 'beta-bernoulli') binary(x);
    else finite(x);
    const index = states.length - 1;
    const next = [initial], joint: number[] = [];
    for (const [r, state] of states.entries()) {
      const [predictive, updated] = observe(state, x);
      joint.push(finite(logMass[r]! + predictive));
      next.push(updated);
    }
    const evidence = logSumExp(joint);
    const logs = [logHazard, ...joint.map(v => v - evidence + logSurvival)];
    const normalizer = logSumExp(logs);
    const normalized = logs.map(v => v - normalizer);
    const posterior = normalized.map(Math.exp);
    let sum = 0, mapRunLength = 0, expectedRunLength = 0, changeProbability = 0;
    for (const [r, mass] of posterior.entries()) {
      sum += mass;
      if (mass > posterior[mapRunLength]!) mapRunLength = r;
      expectedRunLength += r * mass;
      if (r <= window) changeProbability += mass;
    }
    if (!(Math.abs(sum - 1) < 1e-12)) throw new RangeError('Posterior failed normalization');
    states = next;
    logMass = normalized;
    changeProbability = Math.min(1, changeProbability);
    const alarm = index + 1 > window && changeProbability >= threshold;
    return { index, posterior, mapRunLength, expectedRunLength, changeProbability, alarm };
  };
}

export interface ArlOptions {
  seed: number;
  runs: number;
  horizon: number;
  changeAt: number;
  detector: () => (x: number) => { alarm: boolean };
  baseline: (random: () => number) => number;
  shifted: (random: () => number) => number;
}

/** Paired simulations with identical pre-change histories. ARL0 is the
 * horizon-restricted mean time to first alarm. ARL1 counts shifted samples
 * through detection conditional on surviving to changeAt (zero-based).
 * Misses contribute the full available duration. No survivors gives null. */
export function calibrateArl({ seed, runs, horizon, changeAt, detector, baseline, shifted }: ArlOptions) {
  positive(count(runs));
  if (count(changeAt) >= count(horizon)) throw new RangeError('Change must precede horizon');
  const random = seededRandom(seed);
  let falseAlarms = 0, earlyAlarms = 0, detections = 0, total0 = 0, total1 = 0;
  for (let run = 0; run < runs; run++) {
    const stationary = detector(), step = detector();
    let alarm0 = false, alarm1 = false;
    for (let i = 0; i < horizon && !(alarm0 && alarm1); i++) {
      const x = finite(baseline(random));
      if (!alarm0) {
        total0++;
        alarm0 = stationary(x).alarm;
        if (alarm0) falseAlarms++;
      }
      if (!alarm1) {
        if (i >= changeAt) total1++;
        alarm1 = step(i < changeAt ? x : finite(shifted(random))).alarm;
        if (alarm1 && i < changeAt) earlyAlarms++;
        else if (alarm1) detections++;
      }
    }
  }
  const survivors = runs - earlyAlarms;
  return {
    runs, falseAlarms, falseAlarmRate: falseAlarms / runs, earlyAlarms, detections,
    misses: survivors - detections, arl0: total0 / runs, arl1: survivors ? total1 / survivors : null,
  };
}
