type Observation = boolean | 0 | 1;
export interface SprtConfig {
  p0: number;
  p1: number;
  alpha: number;
  beta: number;
  maxSamples?: number;
}

export interface SprtState {
  n: number;
  passes: number;
  llr: number;
  decision: 'continue' | 'reject_h0' | 'accept_h0' | 'truncated';
  stoppedAt: number | null;
}

function probability(x: number) {
  if (!(Number.isFinite(x) && x > 0 && x < 1)) throw new RangeError('Expected probability in (0, 1)');
}

function positive(x: number) {
  if (!Number.isFinite(x) || x <= 0) throw new RangeError('Expected positive finite parameter');
}

function integer(x: number) {
  if (!Number.isSafeInteger(x) || x < 1) throw new RangeError('Expected positive integer');
}

function counts(s: number, n: number) {
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(s) || s < 0 || s > n) {
    throw new RangeError('Expected integer counts 0 <= passes <= n');
  }
}

function logRatio(a: number, b: number) {
  return Math.abs(a - b) < b / 2 ? Math.log1p((a - b) / b) : Math.log(a) - Math.log(b);
}

function parameters({ p0, p1, alpha, beta, maxSamples }: SprtConfig) {
  for (const x of [p0, p1, alpha, beta]) probability(x);
  if (p0 === p1 || alpha + beta >= 1) throw new RangeError('Require distinct rates and alpha + beta < 1');
  if (maxSamples !== undefined) integer(maxSamples);
  const upper = (1 - beta) / alpha;
  return {
    upperBoundary: Number.isFinite(upper) ? Math.log(upper) : logRatio(1 - beta, alpha),
    lowerBoundary: Math.log(beta / (1 - alpha)),
    pass: logRatio(p1, p0),
    fail: Math.abs(p0 - p1) < (1 - p0) / 2
      ? Math.log1p((p0 - p1) / (1 - p0)) : Math.log1p(-p1) - Math.log1p(-p0),
  };
}

// KL(p || q). Remove the cancelling linear terms for nearby probabilities.
function kl(p: number, q: number) {
  function term(x: number, y: number, delta: number) {
    const d = delta / y;
    if (Math.abs(d) < 1e-4) return delta * d * (1 / 2 - d * (1 / 6 - d * (1 / 12 - d / 20)));
    return x * logRatio(x, y) - delta;
  }
  return term(p, q, p - q) + term(1 - p, 1 - q, q - p);
}

/** Wald estimates ignore boundary overshoot and truncation. */
export function waldAsn(config: SprtConfig) {
  const { upperBoundary: a, lowerBoundary: b } = parameters(config);
  const { p0, p1, alpha, beta } = config;
  return {
    estimatedAsnH0: (-(1 - alpha) * b - alpha * a) / kl(p0, p1),
    estimatedAsnH1: ((1 - beta) * a + beta * b) / kl(p1, p0),
  };
}

/** Approximate probability of accepting H0 under Bernoulli(p). */
export function waldOperatingCharacteristic(
  p: number, p0: number, p1: number, alpha: number, beta: number,
) {
  const { pass, fail, upperBoundary: a, lowerBoundary: b } = parameters({ p0, p1, alpha, beta });
  if (!Number.isFinite(p) || p < 0 || p > 1) throw new RangeError('Expected p in [0, 1]');
  if (p === 0 || p === 1) return Number((p ? pass : fail) < 0);
  if (p === p0) return 1 - alpha;
  if (p === p1) return beta;

  // Dividing the convex exponential equation by h removes its trivial root
  // and leaves an increasing secant slope, continuous at zero.
  const drift = p * pass + (1 - p) * fail;
  if (drift === 0) return a / (a - b);
  function slope(h: number) {
    return (p * Math.expm1(h * pass) + (1 - p) * Math.expm1(h * fail)) / h;
  }
  let lo = -1;
  let hi = 1;
  while (slope(lo) > 0) lo *= 2;
  while (slope(hi) < 0) hi *= 2;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if ((mid === 0 ? drift : slope(mid)) > 0) hi = mid;
    else lo = mid;
  }
  const h = (lo + hi) / 2;
  if (h === 0) return a / (a - b);
  return h > 0 ? Math.expm1(-h * a) / Math.expm1(h * (b - a))
    : Math.exp(-h * b) * Math.expm1(h * a) / Math.expm1(h * (a - b));
}

export class WaldSprt {
  readonly upperBoundary: number;
  readonly lowerBoundary: number;
  private readonly params;
  private readonly limit;
  private current: SprtState = { n: 0, passes: 0, llr: 0, decision: 'continue', stoppedAt: null };

  constructor(config: SprtConfig) {
    this.params = parameters(config);
    this.upperBoundary = this.params.upperBoundary;
    this.lowerBoundary = this.params.lowerBoundary;
    this.limit = config.maxSamples;
  }

  state(): SprtState {
    return { ...this.current };
  }

  update(obs: Observation): SprtState {
    if (typeof obs !== 'boolean' && obs !== 0 && obs !== 1) throw new RangeError('Expected binary observation');
    if (this.current.stoppedAt !== null) return this.state();
    const n = this.current.n + 1;
    const passes = this.current.passes + Number(obs);
    const llr = passes * this.params.pass + (n - passes) * this.params.fail;
    const decision = llr >= this.upperBoundary ? 'reject_h0'
      : llr <= this.lowerBoundary ? 'accept_h0' : n === this.limit ? 'truncated' : 'continue';
    this.current = { n, passes, llr, decision, stoppedAt: decision === 'continue' ? null : n };
    return this.state();
  }

  updateBatch(obs: Iterable<Observation>): SprtState {
    for (const x of obs) if (this.update(x).stoppedAt !== null) break;
    return this.state();
  }
}

const lanczos = [
  676.5203681218851, -1259.1392167224028, 771.3234287776531, -176.61502916214059,
  12.507343278686905, -0.13857109526572012, 9.984369578019572e-6, 1.5056327351493116e-7,
];

export function logGamma(z: number): number {
  positive(z);
  if (z < 0.5) return logGamma(1 + z) - Math.log(z);
  let sum = 0.9999999999998099;
  for (const [i, coefficient] of lanczos.entries()) sum += coefficient / (z + i);
  const t = z + 6.5;
  return 0.5 * Math.log(2 * Math.PI) + (z - 0.5) * Math.log(t) - t + Math.log(sum);
}

export function logBeta(a: number, b: number) {
  return logGamma(a) + logGamma(b) - logGamma(a + b);
}

// Only saturate at the public number boundary. Decisions use the log evidence.
function finiteExp(x: number) {
  if (x >= Math.log(Number.MAX_VALUE)) return Number.MAX_VALUE;
  if (x <= Math.log(Number.MIN_VALUE)) return Number.MIN_VALUE;
  return Math.exp(x);
}

export function betaBinomialEValue(passes: number, n: number, p0: number, priorAlpha = 1, priorBeta = 1) {
  counts(passes, n);
  probability(p0);
  const failures = n - passes;
  return finiteExp(logBeta(priorAlpha + passes, priorBeta + failures) - logBeta(priorAlpha, priorBeta)
    - passes * Math.log(p0) - failures * Math.log1p(-p0));
}

type Direction = 'greater' | 'less';

function midpointMixture(p0: number, direction: Direction, gridPoints: number) {
  probability(p0);
  integer(gridPoints);
  if (direction !== 'greater' && direction !== 'less') throw new RangeError('Invalid direction');
  // q = p0 + (1-p0)u or p0(1-u). Compute ratios directly to avoid rounding q to 0 or 1.
  const greater = direction === 'greater';
  const base = greater ? p0 : 1 - p0;
  const grid = Array.from({ length: gridPoints }, (_, i) => {
    const u = (i + 0.5) / gridPoints;
    const up = Math.log(base + (1 - base) * u) - Math.log(base);
    const down = Math.log1p(-u);
    return greater ? { pass: up, fail: down } : { pass: down, fail: up };
  });
  return (s: number, n: number) => {
    let peak = -Infinity;
    for (const point of grid) peak = Math.max(peak, s * point.pass + (n - s) * point.fail);
    let sum = 0;
    for (const point of grid) sum += Math.exp(s * point.pass + (n - s) * point.fail - peak);
    return peak + Math.log(sum / gridPoints);
  };
}

export function oneSidedMixtureEValue(
  passes: number, n: number, p0: number, direction: Direction, gridPoints = 64,
) {
  counts(passes, n);
  return finiteExp(midpointMixture(p0, direction, gridPoints)(passes, n));
}

interface Interval { lower: number; upper: number }

export function normalMixtureConfidenceSequence(
  passes: number, n: number, alpha: number, rho = -1 / Math.log(alpha),
): Interval {
  counts(passes, n);
  probability(alpha);
  positive(rho);
  if (!n) return { lower: 0, upper: 1 };
  const logScale = Math.log(n + rho) - Math.log(rho) - 2 * Math.log(alpha);
  const radius = Math.sqrt((n + rho) / (4 * n * n) * logScale);
  return { lower: Math.max(0, passes / n - radius), upper: Math.min(1, passes / n + radius) };
}

export interface SequentialGateConfig extends SprtConfig {
  eValueMode?: 'two_sided_beta_binomial' | 'one_sided_greater' | 'one_sided_less';
  csAlpha?: number;
  rho?: number;
}

export interface SequentialGateSummary {
  n: number;
  passes: number;
  empiricalRate: number | null;
  sprtDecision: SprtState['decision'];
  sprtStoppedAt: number | null;
  sprtLlr: number;
  sprtUpperBoundary: number;
  sprtLowerBoundary: number;
  eValue: number;
  maxEValue: number;
  anytimePValue: number;
  eValueRejected: boolean;
  eValueStoppedAt: number | null;
  confidenceSequence: Interval;
  /** lower > upper denotes an empty intersection after incompatible observations. */
  runningConfidenceSequence: Interval;
  estimatedAsnH0: number;
  estimatedAsnH1: number;
}

/** maxSamples limits only the SPRT. Evidence and coverage use every supplied prefix. */
export class SequentialEvalGate {
  private readonly sprt;
  private readonly asn;
  private readonly config;
  private readonly mixture;
  private n = 0;
  private passes = 0;
  private logE = 0;
  private logMax = 0;
  private rejectedAt: number | null = null;
  private interval: Interval;
  private running = { lower: 0, upper: 1 };

  constructor(config: SequentialGateConfig) {
    this.sprt = new WaldSprt(config);
    this.asn = waldAsn(config);
    this.config = { ...config, csAlpha: config.csAlpha ?? config.alpha };
    this.interval = normalMixtureConfidenceSequence(0, 0, this.config.csAlpha, config.rho);
    switch (config.eValueMode) {
      case undefined:
      case 'two_sided_beta_binomial': break;
      case 'one_sided_greater':
      case 'one_sided_less':
        this.mixture = midpointMixture(config.p0, config.eValueMode === 'one_sided_greater' ? 'greater' : 'less', 64);
        break;
      default: throw new RangeError('Invalid e-value mode');
    }
  }

  private advance(pass: Observation) {
    this.sprt.update(pass);
    const { p0, alpha, csAlpha, rho } = this.config;
    this.n++;
    this.passes += Number(pass);
    if (this.mixture) {
      this.logE = this.mixture(this.passes, this.n);
    } else {
      // Beta(1,1) posterior predictive ratio, equivalent to the log-beta formula.
      const count = pass ? this.passes : this.n - this.passes;
      this.logE += Math.log(count / (this.n + 1)) - (pass ? Math.log(p0) : Math.log1p(-p0));
    }
    this.logMax = Math.max(this.logMax, this.logE);
    if (this.rejectedAt === null && this.logMax >= -Math.log(alpha)) this.rejectedAt = this.n;
    this.interval = normalMixtureConfidenceSequence(this.passes, this.n, csAlpha, rho);
    this.running.lower = Math.max(this.running.lower, this.interval.lower);
    this.running.upper = Math.min(this.running.upper, this.interval.upper);
  }

  observe(pass: Observation): SequentialGateSummary {
    this.advance(pass);
    return this.summary();
  }

  observeAll(obs: Iterable<Observation>): SequentialGateSummary {
    for (const x of obs) this.advance(x);
    return this.summary();
  }

  summary(): SequentialGateSummary {
    const { decision, stoppedAt, llr } = this.sprt.state();
    const maxEValue = finiteExp(this.logMax);
    return {
      n: this.n, passes: this.passes, empiricalRate: this.n ? this.passes / this.n : null,
      sprtDecision: decision, sprtStoppedAt: stoppedAt, sprtLlr: llr,
      sprtUpperBoundary: this.sprt.upperBoundary, sprtLowerBoundary: this.sprt.lowerBoundary,
      eValue: finiteExp(this.logE), maxEValue,
      anytimePValue: Math.min(1, 1 / maxEValue),
      eValueRejected: this.rejectedAt !== null, eValueStoppedAt: this.rejectedAt,
      confidenceSequence: { ...this.interval }, runningConfidenceSequence: { ...this.running },
      ...this.asn,
    };
  }
}

export function evaluateSequentialGate(obs: Iterable<Observation>, config: SequentialGateConfig) {
  return new SequentialEvalGate(config).observeAll(obs);
}

function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), seed | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Unresolved trials count as non-rejections and contribute the horizon to mean stop.
 * Calibration checks nominal error ceilings with three binomial standard errors
 * of Monte Carlo tolerance. Finite-horizon SPRT non-rejections include truncations.
 */
export function verifySequentialGateCalibration(
  config: SequentialGateConfig, options: { trials: number; maxHorizon: number; seed: number },
) {
  const { trials, maxHorizon, seed } = options;
  integer(trials);
  integer(maxHorizon);
  if (!Number.isSafeInteger(seed)) throw new RangeError('Expected integer seed');
  const random = mulberry32(seed);
  function* stream(p: number) {
    for (let t = 0; t < maxHorizon; t++) yield random() < p;
  }
  function simulate(p: number) {
    let sprt = 0;
    let stop = 0;
    let rejected = 0;
    let missed = 0;
    for (let i = 0; i < trials; i++) {
      // The first crossings and intersection retain every look, including transient ones.
      const result = evaluateSequentialGate(stream(p), config);
      sprt += Number(result.sprtDecision === 'reject_h0');
      stop += result.sprtStoppedAt ?? maxHorizon;
      rejected += Number(result.eValueRejected);
      const { lower, upper } = result.runningConfidenceSequence;
      missed += Number(p < lower || p > upper);
    }
    return { rate: sprt / trials, mean: stop / trials, power: rejected / trials, miss: missed / trials };
  }
  const h0 = simulate(config.p0);
  const h1 = simulate(config.p1);
  const ceiling = (p: number) => p + 3 * Math.sqrt(p * (1 - p) / trials);
  const limit = ceiling(config.alpha);
  return {
    trials, maxHorizon, seed, sprtType1Rate: h0.rate, sprtPower: h1.rate,
    sprtMeanStopH0: h0.mean, sprtMeanStopH1: h1.mean,
    eProcessType1Rate: h0.power, eProcessPower: h1.power, csMiscoverageRateH0: h0.miss,
    calibrated: h0.rate <= limit && h0.power <= limit && h0.miss <= ceiling(config.csAlpha ?? config.alpha)
      && 1 - h1.rate <= ceiling(config.beta),
  };
}
