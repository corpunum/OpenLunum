import assert from 'node:assert/strict';
import { test } from 'node:test';
import { seededRandom } from '../seeded-random.js';
import {
  calibrateArl, createBocpd, createCusum, createEwma,
  type ArlOptions, type BocpdOptions, type CusumOptions,
} from '../drift-changepoint.js';

function close(actual: number, expected: number) {
  assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`);
}

function normal(random: () => number) {
  return Math.sqrt(-2 * Math.log1p(-random())) * Math.cos(2 * Math.PI * random());
}

const gaussian: CusumOptions = { model: 'gaussian', mu0: 0, k: 0.75, threshold: 6 };
const binary: CusumOptions = {
  model: 'bernoulli', mu0: 0.85, k: 0.15, threshold: 3.5, direction: 'down',
};
const ewma = { mu0: 0, sigma: 1, lambda: 0.2, L: 3 };
const beta: BocpdOptions = {
  prior: { model: 'beta-bernoulli', alpha: 1, beta: 1 },
  window: 15, hazardLambda: 200, threshold: 0.5,
};
const nigPrior = { model: 'normal-inverse-gamma', mu: 0, kappa: 0.25, alpha: 2, beta: 1 } as const;
const nig = { ...beta, prior: nigPrior };

test('two-sided CUSUM tracks both excursions and retains the peak after recovery', () => {
  const update = createCusum({ ...gaussian, mu0: 10, k: 1, threshold: 4 });
  assert.deepEqual(update(14), { index: 0, up: 3, down: 0, peak: 3, alarm: false });
  assert.deepEqual(update(8), { index: 1, up: 0, down: 1, peak: 3, alarm: false });
  assert.deepEqual(update(6), { index: 2, up: 0, down: 4, peak: 4, alarm: true });
  assert.deepEqual(update(10), { index: 3, up: 0, down: 3, peak: 4, alarm: false });
});

test('one-sided CUSUM ignores opposite shifts and resets after reporting the crossing', () => {
  const update = createCusum({ ...gaussian, k: 0, threshold: 3, direction: 'up', resetOnAlarm: true });
  assert.equal(update(-100).peak, 0);
  assert.deepEqual(update(5), { index: 1, up: 5, down: 0, peak: 5, alarm: true });
  assert.deepEqual(update(1), { index: 2, up: 1, down: 0, peak: 1, alarm: false });
  assert.equal(update(2).alarm, true);
});

test('Bernoulli CUSUM uses pass-rate units in either direction', () => {
  const update = createCusum({ ...binary, mu0: 0.5, k: 0.125, threshold: 0.75, direction: 'both' });
  assert.equal(update(1).up, 0.375);
  assert.equal(update(1).alarm, true);
  assert.equal(update(0).down, 0.375);
  assert.equal(update(0).alarm, true);
  assert.equal(createCusum(binary)(1).up, 0);
});

test('EWMA uses finite-sample limits from the first observation', () => {
  const update = createEwma({ mu0: 10, sigma: 2, lambda: 0.5, L: 2 });
  const first = update(12);
  close(first.lower, 8);
  close(first.upper, 12);
  assert.equal(first.value, 11);
  const second = update(5);
  close(second.lower, 10 - Math.sqrt(5));
  close(second.upper, 10 + Math.sqrt(5));
  assert.equal(second.value, 8);
  assert.equal(second.alarm, false);
  assert.equal(update(5).alarm, true);
});

test('lambda one is a single-observation chart and small lambda retains startup variance', () => {
  const update = createEwma({ ...ewma, lambda: 1 });
  assert.equal(update(4).alarm, true);
  assert.equal(update(-2).value, -2);
  close(createEwma({ ...ewma, lambda: 1e-18 })(0).upper / 1e-18, 3);
});

test('Beta-Bernoulli exact two-step posterior, MAP, expectation and inclusive window', () => {
  const update = createBocpd({ ...beta, hazardLambda: 4, window: 1, threshold: 0.49 });
  const first = update(1);
  assert.equal(first.alarm, false);
  close(first.changeProbability, 1);
  first.posterior.fill(0); // Returned snapshots cannot change the filter.
  const second = update(0);
  // Failure likelihoods 1/2 and 1/3 weight previous masses 1/4 and 3/4.
  [0.25, 0.25, 0.5].forEach((p, r) => close(second.posterior[r]!, p));
  assert.equal(second.mapRunLength, 2);
  close(second.expectedRunLength, 1.25);
  close(second.changeProbability, 0.5);
  assert.equal(second.alarm, true);
});

test('NIG predictive densities agree with Cauchy and Student t with two degrees of freedom', () => {
  const update = createBocpd({
    ...nig, hazardLambda: 2, prior: { ...nigPrior, kappa: 1, alpha: 0.5, beta: 0.5 },
  });
  update(0);
  const { posterior } = update(0);
  const priorDensity = 1 / (Math.PI * Math.sqrt(2)), updatedDensity = 1 / Math.sqrt(6);
  close(posterior[0]!, 0.5);
  close(posterior[1]!, 0.5 * priorDensity / (priorDensity + updatedDensity));
  close(posterior[2]!, 0.5 * updatedDensity / (priorDensity + updatedDensity));
});

test('zero window includes exactly the constant hazard and alarms at equality', () => {
  const update = createBocpd({ ...beta, window: 0, hazardLambda: 2, threshold: 0.5 });
  assert.equal(update(1).alarm, true);
  close(update(0).changeProbability, 0.5);
});

for (const options of [beta, nig]) {
  test(`${options.prior.model} conserves all 200 unpruned posteriors`, () => {
    const update = createBocpd(options), random = seededRandom(42);
    for (let i = 0; i < 200; i++) {
      const x = options === beta ? Number(random() < 0.7) : normal(random) + (i % 7 === 0 ? 1e6 : 0);
      const result = update(x);
      assert.equal(result.index, i);
      assert.equal(result.posterior.length, i + 2);
      assert.ok(result.posterior.every(p => p >= 0 && p <= 1));
      close(result.posterior.reduce((s, p) => s + p, 0), 1);
      close(result.posterior[0]!, 1 / options.hazardLambda);
      close(result.changeProbability, result.posterior.slice(0, options.window + 1).reduce((a, b) => a + b));
    }
  });
}

function checkShift(data: number[], changeAt: number, update: (x: number) => { alarm: boolean }) {
  const first = data.map(update).findIndex(s => s.alarm);
  assert.ok(first >= changeAt && first < changeAt + 15, `First alarm at ${first}`);
}

test('0.85 to 0.55 at index 80 triggers both binary charts within 15 samples without early alarms', () => {
  const random = seededRandom(2026);
  const data = Array.from({ length: 160 }, (_, i) => Number(random() < (i < 80 ? 0.85 : 0.55)));
  checkShift(data, 80, createCusum(binary));
  checkShift(data, 80, createBocpd(beta));
});

test('0 to -1.5 at index 60 triggers all continuous charts within 15 samples without early alarms', () => {
  const random = seededRandom(2026);
  const data = Array.from({ length: 140 }, (_, i) => normal(random) - (i < 60 ? 0 : 1.5));
  checkShift(data, 60, createCusum(gaussian));
  checkShift(data, 60, createEwma(ewma));
  checkShift(data, 60, createBocpd(nig));
});

const simulation: ArlOptions = {
  seed: 42, runs: 100, horizon: 200, changeAt: 80, detector: () => createCusum(gaussian),
  baseline: normal, shifted: random => normal(random) - 1.5,
};

for (const options of [gaussian, binary]) {
  test(`${options.model} CUSUM bounds false alarms and delay in 100 paired runs`, () => {
    const config: ArlOptions = options === gaussian ? simulation : {
      ...simulation, detector: () => createCusum(binary),
      baseline: random => Number(random() < 0.85), shifted: random => Number(random() < 0.55),
    };
    const result = calibrateArl(config);
    assert.deepEqual(result, calibrateArl(config));
    assert.ok(result.falseAlarmRate <= 0.1);
    assert.ok(result.arl0 >= 185);
    assert.ok(result.arl1 !== null && result.arl1 < 25);
    assert.ok(result.detections >= 95);
  });
}

test('restricted ARL counts misses, immediate detections and empty survivor sets', () => {
  const config = { ...simulation, baseline: () => 0, shifted: () => 0 };
  const missed = calibrateArl(config);
  assert.equal(missed.misses, 100);
  assert.equal(missed.arl0, 200);
  assert.equal(missed.arl1, 120);
  assert.equal(calibrateArl({ ...config, shifted: () => 10 }).arl1, 1);
  const early = calibrateArl({ ...config, baseline: () => 10 });
  assert.equal(early.earlyAlarms, 100);
  assert.equal(early.arl1, null);
});

test('invalid observations throw without advancing state', () => {
  for (const update of [createCusum(gaussian), createEwma(ewma), createBocpd(nig)]) {
    for (const x of [NaN, Infinity, -Infinity]) assert.throws(() => update(x), RangeError);
    assert.equal(update(1).index, 0);
  }
  for (const update of [createCusum(binary), createBocpd(beta)]) {
    for (const x of [NaN, Infinity, -1, 0.5, 2]) assert.throws(() => update(x), RangeError);
    assert.equal(update(0).index, 0);
  }
});

test('charts reject invalid thresholds, allowances, targets, scales and smoothing', () => {
  for (const x of [0, -1, NaN, Infinity]) {
    assert.throws(() => createCusum({ ...binary, threshold: x }), RangeError);
    for (const key of ['sigma', 'L', 'lambda']) {
      assert.throws(() => createEwma({ ...ewma, [key]: x }), RangeError);
    }
  }
  assert.throws(() => createCusum({ ...binary, mu0: 1.1 }), RangeError);
  assert.throws(() => createCusum({ ...binary, k: -1 }), RangeError);
  assert.throws(() => createEwma({ ...ewma, lambda: 1.1 }), RangeError);
});

test('BOCPD rejects invalid hazards, probabilities, windows and priors', () => {
  for (const x of [0, -1, NaN, Infinity]) {
    for (const key of ['alpha', 'beta', 'kappa']) {
      assert.throws(() => createBocpd({ ...nig, prior: { ...nigPrior, [key]: x } }), RangeError);
    }
    assert.throws(() => createBocpd({ ...beta, threshold: x }), RangeError);
    assert.throws(() => createBocpd({ ...beta, hazardLambda: x }), RangeError);
  }
  assert.throws(() => createBocpd({ ...beta, hazardLambda: 1 }), RangeError);
  assert.throws(() => createBocpd({ ...beta, threshold: 1.1 }), RangeError);
  assert.throws(() => createBocpd({ ...beta, window: 0.5 }), RangeError);
});

test('simulation rejects invalid seeds, durations and nonfinite samples', () => {
  for (const overrides of [{ seed: -1 }, { runs: 0 }, { horizon: 80 }, { changeAt: -1 }, { baseline: () => NaN }]) {
    assert.throws(() => calibrateArl({ ...simulation, ...overrides }), RangeError);
  }
});
