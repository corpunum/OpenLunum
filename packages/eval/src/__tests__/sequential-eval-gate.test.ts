import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  WaldSprt, SequentialEvalGate, evaluateSequentialGate as evaluate,
  betaBinomialEValue as betaE, oneSidedMixtureEValue as oneE,
  normalMixtureConfidenceSequence as cs, logGamma, logBeta, waldAsn,
  waldOperatingCharacteristic as oc, verifySequentialGateCalibration as verify,
  type SequentialGateConfig,
} from '../sequential-eval-gate.js';

const config = { p0: 0.5, p1: 0.75, alpha: 0.05, beta: 0.1 };
const options = { trials: 3000, maxHorizon: 200, seed: 42 };
const ones = (n: number): true[] => Array(n).fill(true);
const zeros = (n: number): false[] => Array(n).fill(false);

function close(actual: number, expected: number, tolerance = 1e-12) {
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} != ${expected}`);
}

test('Wald boundaries use the specified error probabilities', () => {
  const w = new WaldSprt(config);
  assert.equal(w.upperBoundary, Math.log(0.9 / 0.05));
  assert.equal(w.lowerBoundary, Math.log(0.1 / 0.95));
});

test('swapping hypotheses and errors negates and exchanges boundaries and decisions', () => {
  const w = new WaldSprt(config);
  const reverse = new WaldSprt({ p0: 0.75, p1: 0.5, alpha: 0.1, beta: 0.05 });
  close(w.upperBoundary, -reverse.lowerBoundary);
  close(w.lowerBoundary, -reverse.upperBoundary);
  assert.equal(w.updateBatch(ones(20)).decision, 'reject_h0');
  assert.equal(reverse.updateBatch(ones(20)).decision, 'accept_h0');
  assert.equal(w.state().stoppedAt, reverse.state().stoppedAt);
});

test('incremental LLR matches closed form at every look', () => {
  const w = new WaldSprt(config);
  for (const x of [true, 0, 1, false, 1, 1, 0] as const) {
    const { n, passes, llr } = w.update(x);
    close(llr, passes * Math.log(1.5) + (n - passes) * Math.log(0.5));
  }
  assert.equal(w.state().n, 7);
  assert.equal(w.state().passes, 4);
});

test('regression alternative rejects on failures and freezes the first crossing', () => {
  const w = new WaldSprt({ ...config, p1: 0.25 });
  const result = w.updateBatch(zeros(100));
  assert.equal(result.stoppedAt, 8);
  assert.equal(result.decision, 'reject_h0');
  assert.deepEqual(w.update(true), result);
});

test('truncation freezes only SPRT and preserves later evidence', () => {
  const result = evaluate(ones(30), { ...config, maxSamples: 2 });
  assert.equal(result.sprtDecision, 'truncated');
  assert.equal(result.sprtStoppedAt, 2);
  close(result.sprtLlr, 2 * Math.log(1.5));
  assert.equal(result.n, 30);
  assert.equal(result.eValueStoppedAt, 8);
});

test('crossing at the sample cap takes precedence over truncation', () => {
  assert.equal(evaluate(zeros(4), { ...config, maxSamples: 4 }).sprtDecision, 'accept_h0');
});

test('ASN uses expected boundary divided by Bernoulli KL under each hypothesis', () => {
  const { estimatedAsnH0, estimatedAsnH1 } = waldAsn(config);
  const { upperBoundary: a, lowerBoundary: b } = new WaldSprt(config);
  close(estimatedAsnH0, (0.05 * a + 0.95 * b) / (0.5 * Math.log(0.75)));
  close(estimatedAsnH1, (0.9 * a + 0.1 * b) / (0.75 * Math.log(1.5) + 0.25 * Math.log(0.5)));
  assert.ok(estimatedAsnH0 > 0 && estimatedAsnH1 > 0);
});

test('OC meets design points and deterministic endpoints in both directions', () => {
  for (const alt of [0.25, 0.75]) {
    const curve = (p: number) => oc(p, 0.5, alt, 0.05, 0.1);
    close(curve(0.5), 0.95);
    close(curve(alt), 0.1);
    close(curve(0), Number(alt > 0.5));
    close(curve(1), Number(alt < 0.5));
    assert.ok(curve(0.4) > curve(0.6) === (alt > 0.5));
  }
});

test('OC matches exact nontrivial roots of both signs and the zero-drift limit', () => {
  const a = Math.log(18);
  const b = Math.log(0.1 / 0.95);
  for (const h of [-3, -0.5, 0.5, 3]) {
    const p = (1 - 0.5 ** h) / (1.5 ** h - 0.5 ** h);
    close(oc(p, 0.5, 0.75, 0.05, 0.1), Math.expm1(h * a) / (Math.exp(h * a) - Math.exp(h * b)));
  }
  close(oc(Math.log(2) / Math.log(3), 0.5, 0.75, 0.05, 0.1), a / (a - b));
});

test('Lanczos matches known gamma and beta identities', () => {
  close(logGamma(0.5), Math.log(Math.PI) / 2);
  close(logGamma(6), Math.log(120));
  close(logBeta(2, 3), -Math.log(12));
  close(logGamma(1.25) - logGamma(0.25), Math.log(0.25));
});

function expectation(n: number, p: number, value: (s: number) => number) {
  let total = 0;
  for (let mask = 0; mask < 2 ** n; mask++) {
    let s = 0;
    for (let i = 0; i < n; i++) s += (mask >> i) & 1;
    total += p ** s * (1 - p) ** (n - s) * value(s);
  }
  return total;
}

test('all binary paths through length eight yield exact unit null expectation', () => {
  for (const p of [0.2, 0.5, 0.93]) {
    for (let t = 1; t <= 8; t++) {
      close(expectation(t, p, s => betaE(s, t, p)), 1);
      close(expectation(t, p, s => betaE(s, t, p, 0.5, 2)), 1);
    }
  }
});

for (const direction of ['greater', 'less'] as const) {
  test(`${direction} mixture is a supermartingale throughout its composite null`, () => {
    const rates = direction === 'greater' ? [0, 0.1, 0.3, 0.4] : [0.4, 0.5, 0.9, 1];
    for (const p of rates) {
      for (let t = 1; t <= 8; t++) {
        const value = (s: number) => oneE(s, t, 0.4, direction);
        const mean = expectation(t, p, value);
        assert.ok(mean <= 1 + 1e-12);
        if (p === 0.4) close(mean, 1);
        for (let s = 0; s < t; s++) {
          assert.ok(p * value(s + 1) + (1 - p) * value(s) <= oneE(s, t - 1, 0.4, direction) + 1e-12);
        }
      }
    }
  });
}

test('single midpoint gives its exact likelihood ratio', () => {
  close(oneE(3, 4, 0.4, 'greater', 1), (0.7 / 0.4) ** 3 * 0.5);
  close(oneE(3, 4, 0.4, 'less', 1), 0.5 ** 3 * (0.8 / 0.6));
});

test('empty stream has neutral evidence and undefined empirical rate', () => {
  const result = evaluate([], config);
  assert.equal(result.n, 0);
  assert.equal(result.empiricalRate, null);
  assert.equal(result.sprtDecision, 'continue');
  assert.equal(result.sprtStoppedAt, null);
  assert.equal(result.eValueStoppedAt, null);
  assert.equal(result.eValue, 1);
  assert.equal(result.anytimePValue, 1);
  assert.deepEqual(result.runningConfidenceSequence, { lower: 0, upper: 1 });
  close(betaE(0, 0, 0.5), 1);
  close(oneE(0, 0, 0.5, 'less'), 1);
});

test('all successes and failures retain exact rates and clipped endpoints', () => {
  const a = evaluate(ones(100), config);
  const b = evaluate(zeros(100), config);
  assert.equal(a.empiricalRate, 1);
  assert.equal(b.empiricalRate, 0);
  assert.equal(a.confidenceSequence.upper, 1);
  assert.equal(b.confidenceSequence.lower, 0);
  close(a.eValue / b.eValue, 1);
});

test('running evidence and anytime significance retain transient crossings', () => {
  const gate = new SequentialEvalGate(config);
  let prev = gate.summary();
  for (const x of [...ones(9), ...zeros(15), ...ones(30), ...zeros(24)]) {
    const next = gate.observe(x);
    assert.ok(next.maxEValue >= prev.maxEValue && prev.maxEValue >= 1);
    assert.ok(next.anytimePValue <= prev.anytimePValue && next.anytimePValue > 0);
    close(next.anytimePValue, 1 / next.maxEValue);
    close(next.eValue / betaE(next.passes, next.n, config.p0), 1);
    prev = next;
  }
  assert.ok(prev.eValue < 1 && prev.eValueRejected);
  assert.equal(prev.eValueStoppedAt, 8);
});

test('confidence sequence uses the normal mixture variance proxy and custom rho', () => {
  const radius = Math.sqrt(103 / 40000 * Math.log(103 / (3 * 0.01 ** 2)));
  const result = evaluate([...ones(50), ...zeros(50)], { ...config, csAlpha: 0.01, rho: 3 });
  close(result.confidenceSequence.lower, 0.5 - radius);
  close(result.confidenceSequence.upper, 0.5 + radius);
});

test('running intervals intersect every prefix and shrink monotonically', () => {
  const gate = new SequentialEvalGate(config);
  let prev = gate.summary().runningConfidenceSequence;
  for (let i = 0; i < 500; i++) {
    const { confidenceSequence: raw, runningConfidenceSequence: next } = gate.observe(i % 3 === 0);
    assert.equal(next.lower, Math.max(prev.lower, raw.lower));
    assert.equal(next.upper, Math.min(prev.upper, raw.upper));
    assert.ok(0 <= next.lower && next.lower <= next.upper && next.upper <= 1);
    prev = next;
  }
});

test('incompatible prefixes retain an empty intersection', () => {
  const { lower, upper } = evaluate([...ones(100), ...zeros(300)], config).runningConfidenceSequence;
  assert.ok(lower > upper);
});

test('one-sided modes match the corresponding deterministic grid', () => {
  const stream = [...zeros(5), ...ones(10)];
  const a = evaluate(stream, { ...config, eValueMode: 'one_sided_greater' });
  const b = evaluate(stream, { ...config, eValueMode: 'one_sided_less' });
  close(a.eValue, oneE(10, 15, 0.5, 'greater'));
  close(b.eValue, oneE(10, 15, 0.5, 'less'));
  assert.ok(a.eValue > b.eValue);
});

test('batch, incremental and pure evaluation agree and snapshots are detached', () => {
  const gate = new SequentialEvalGate(config);
  const stream = [...ones(5), ...zeros(10)];
  for (const obs of stream) gate.observe(obs);
  const snapshot = gate.summary();
  snapshot.runningConfidenceSequence.lower = 10;
  snapshot.confidenceSequence.upper = -1;
  assert.deepEqual(gate.summary(), evaluate(stream, config));
});

test('large samples retain finite positive evidence even outside double range', () => {
  for (const s of [0, 5000, 10000]) {
    for (const e of [betaE(s, 10000, 0.5), oneE(s, 10000, 0.5, 'greater'), oneE(s, 10000, 0.5, 'less')]) {
      assert.ok(e > 0 && Number.isFinite(e));
    }
  }
  const result = evaluate(ones(10000), config);
  assert.ok(result.anytimePValue > 0 && result.eValueRejected);
  assert.ok(Number.isFinite(result.maxEValue));
  close(betaE(5000, 10000, 0.5), 0.012532201408, 1e-10);
});

test('continuous peeking controls null errors with high alternative power', () => {
  const result = verify(config, options);
  assert.ok(result.eProcessType1Rate > 0 && result.eProcessType1Rate <= config.alpha);
  assert.ok(result.csMiscoverageRateH0 > 0 && result.csMiscoverageRateH0 <= config.alpha);
  assert.ok(result.sprtType1Rate <= config.alpha + 0.01);
  assert.ok(result.sprtPower >= 0.9 && result.eProcessPower >= 0.95);
  assert.ok(result.sprtMeanStopH0 < 30 && result.sprtMeanStopH1 < 30);
  assert.equal(result.calibrated, true);
});

test('seeded calibration replays identically', () => {
  const limited = { ...options, trials: 100, maxHorizon: 25 };
  assert.deepEqual(verify(config, limited), verify(config, limited));
});

test('unresolved trials count against power and contribute horizon to stop means', () => {
  const result = verify(config, { ...options, maxHorizon: 1 });
  assert.equal(result.sprtMeanStopH0, 1);
  assert.equal(result.sprtMeanStopH1, 1);
  assert.equal(result.sprtPower, 0);
  assert.equal(result.calibrated, false);
});

test('rejects invalid design rates, error budgets and limits', () => {
  for (const key of ['p0', 'p1', 'alpha', 'beta']) {
    for (const value of [-1, 0, 1, 2, NaN, Infinity]) {
      assert.throws(() => new WaldSprt({ ...config, [key]: value }), RangeError);
    }
  }
  for (const patch of [{ p1: 0.5 }, { alpha: 0.9 }, { alpha: 0.95 }, { maxSamples: 0 }, { maxSamples: 1.5 }]) {
    assert.throws(() => new WaldSprt({ ...config, ...patch }), RangeError);
  }
});

test('rejects invalid observations without advancing counters', () => {
  const gate = new SequentialEvalGate(config);
  assert.throws(() => gate.observe(2 as 1), RangeError);
  assert.equal(gate.summary().n, 0);
});

test('rejects invalid counts, priors, modes and mixture parameters', () => {
  for (const x of [-1, 1.5, 3, NaN]) {
    assert.throws(() => betaE(x, 2, 0.5), RangeError);
    assert.throws(() => oneE(x, 2, 0.5, 'less'), RangeError);
    assert.throws(() => cs(x, 2, 0.05), RangeError);
  }
  assert.throws(() => betaE(0, 1, 0.5, 0), RangeError);
  assert.throws(() => oneE(0, 1, 0.5, 'less', 0), RangeError);
  assert.throws(() => cs(0, 0, 0.05, NaN), RangeError);
  assert.throws(() => evaluate([], { ...config, csAlpha: 1 }), RangeError);
  assert.throws(() => evaluate([], { ...config, eValueMode: 'bad' } as unknown as SequentialGateConfig), RangeError);
});

test('rejects invalid calibration parameters', () => {
  for (const patch of [{ seed: NaN }, { trials: 0 }, { maxHorizon: -1 }, { trials: 2.5 }]) {
    assert.throws(() => verify(config, { ...options, ...patch }), RangeError);
  }
});
