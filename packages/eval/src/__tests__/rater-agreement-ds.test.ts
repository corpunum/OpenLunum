import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  computeFleissKappa as fleiss, computeKrippendorffAlpha as alpha,
  computeCohenWeightedKappa as cohen, estimateDawidSkene as ds,
  evaluateAnnotationQualitySuite as suite,
} from '../rater-agreement-ds.js';

function close(actual: number, expected: number, tolerance = 1e-12) {
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} != ${expected}`);
}

const counts = [[3, 0, 0], [1, 2, 0], [0, 1, 2], [0, 0, 3]];
const labels = [[0, 0, 0], [0, 1, 1], [1, 2, 2], [2, 2, 2]];

test('Fleiss hand table has 16 agreeing ordered pairs out of 24', () => {
  const r = fleiss(counts, { input: 'counts' });
  assert.deepEqual(r, fleiss(labels));
  assert.deepEqual(r.perSubjectAgreement, [1, 1 / 3, 1 / 3, 1]);
  close(r.observedAgreement, 2 / 3);
  close(r.expectedAgreement, 50 / 144);
  close(r.kappa, 23 / 47);
  assert.equal(r.agreementBand, 'moderate');
});

test('Fleiss null variance uses both second and third marginal moments', () => {
  const r = fleiss(labels);
  close(r.standardError ** 2, (50 * 144 + 50 ** 2 - 2 * 216 * 12) / (12 * 94 ** 2));
  close(r.z!, 2.371218027421673);
  close(r.pValue!, 0.017729569077776886);
});

test('Fleiss category kappas respect explicit column order and unused categories', () => {
  const r = fleiss(counts.map(row => [...row, 0]), { input: 'counts', categories: ['z', 'x', 'y', 'w'] });
  close(r.perCategoryKappa[0]!, 5 / 8);
  close(r.perCategoryKappa[1]!, 1 / 9);
  close(r.perCategoryKappa[2]!, 23 / 35);
  assert.equal(r.perCategoryKappa[3], null);
});

test('Fleiss perfect agreement and constant marginals', () => {
  assert.equal(fleiss([['b', 'b'], ['a', 'a']]).kappa, 1);
  const r = fleiss([[1, 1]], { categories: [0, 1] });
  assert.equal(r.kappa, 1);
  assert.equal(r.pValue, null);
});

test('Fleiss independent balanced pairs agree at chance', () => {
  const r = fleiss([[0, 0], [1, 1], [0, 1], [1, 0]]);
  assert.equal(r.kappa, 0);
  assert.equal(r.pValue, 1);
});

test('Fleiss one discordant pair gives negative agreement', () => {
  const r = fleiss([[0, 1]]);
  assert.equal(r.kappa, -1);
  assert.equal(r.agreementBand, 'poor');
  close(r.pValue!, 0.3173105078629141);
});

test('Fleiss rejects missing subjects, categories and inconsistent panels', () => {
  for (const x of [[], [[0, 0]], [[0], [1]], [[0, 1], [1, 1, 1]]]) assert.throws(() => fleiss(x), RangeError);
  assert.throws(() => fleiss(labels, { categories: [0, 1] }), RangeError);
});

test('Fleiss counts must be nonnegative integers of fixed width and total', () => {
  for (const x of [[[3, -1]], [[1.5, 0.5]], [[2, 0], [0, 3]], [[2, 0], [0, 1, 1]]]) {
    assert.throws(() => fleiss(x, { input: 'counts' }), RangeError);
  }
});

// Krippendorff (2011), four observers, transposed into units.
const textbook = [
  [1, 1, null, 1], [2, 2, 3, 2], [3, 3, 3, 3], [3, 3, 3, 3],
  [2, 2, 2, 2], [1, 2, 3, 4], [4, 4, 4, 4], [1, 1, 2, 1],
  [2, 2, 2, 2], [null, 5, 5, 5], [null, null, 1, 1], [null, 3, null, undefined],
];

test('Krippendorff nominal textbook benchmark excludes the singleton', () => {
  const r = alpha(textbook);
  assert.equal(r.pairableValueCount, 40);
  assert.equal(r.includedItemCount, 11);
  assert.deepEqual(r.marginals, [9, 13, 10, 5, 3]);
  close(r.observedDisagreement, 8 / 40);
  close(r.expectedDisagreement, 1216 / 1560);
  close(r.alpha, 0.743421052631579);
});

test('Krippendorff ordinal uses marginal frequency midpoints', () => {
  close(alpha(textbook, { metric: 'ordinal' }).alpha, 0.8153875037548813);
  const names = ['zero', 'one', 'two', 'three', 'four', 'five'];
  const named = textbook.map(row => row.map(v => v == null ? null : names[v]));
  close(alpha(named, { metric: 'ordinal', categories: names }).alpha, 0.8153875037548813);
});

test('Krippendorff interval uses numeric distances and rejects strings', () => {
  close(alpha(textbook, { metric: 'interval' }).alpha, 0.8491071428571428);
  assert.throws(() => alpha([['1', '2']], { metric: 'interval' }), RangeError);
});

test('coincidences use each unit’s own denominator and are symmetric', () => {
  const r = alpha([[0, 0, 1, 1], [1, 0], [null, 0]]);
  close(r.coincidenceMatrix[0]![0]!, 2 / 3);
  close(r.coincidenceMatrix[0]![1]!, 7 / 3);
  assert.equal(r.coincidenceMatrix[1]![0], r.coincidenceMatrix[0]![1]);
});

test('alpha perfect agreement includes constant labels by convention', () => {
  assert.equal(alpha([[1, 1], [0, 0]]).alpha, 1);
  assert.equal(alpha([[1, 1]]).alpha, 1);
});

test('alpha complete disagreement uses sampling without replacement', () => {
  close(alpha([[0, 1], [0, 1]]).alpha, -0.5);
});

test('alpha needs a pairable unit', () => {
  assert.throws(() => alpha([[1, null], [undefined, 2]]), RangeError);
});

// Joint counts [[3,1,0],[0,2,1],[1,0,2]]. Both margins are (4,3,3).
const a = [0, 0, 0, 0, 1, 1, 1, 2, 2, 2];
const b = [0, 0, 0, 1, 1, 1, 2, 0, 2, 2];

test('Cohen unweighted confusion, expected agreement and Wald limits', () => {
  const r = cohen(a, b);
  assert.deepEqual(r.confusionMatrix, [[3, 1, 0], [0, 2, 1], [1, 0, 2]]);
  close(r.observedAgreement, 7 / 10);
  close(r.expectedAgreement, 17 / 50);
  close(r.kappa, 6 / 11);
  close(r.standardError ** 2, 6290 / 131769);
  close(r.nullStandardError ** 2, 61 / 1210);
  close(r.z, r.kappa / r.nullStandardError);
  close(r.ciLower, r.kappa - 1.959963984540054 * r.standardError);
  close(r.ciUpper, r.kappa + 1.959963984540054 * r.standardError);
});

test('linear Fleiss–Cohen–Everitt variance under observed and null distributions', () => {
  const r = cohen(a, b, { weights: 'linear' });
  close(r.kappa, 5 / 9);
  close(r.standardError ** 2, 982 / 18225);
  close(r.nullStandardError ** 2, 29 / 450);
});

test('quadratic agreement and both standard errors', () => {
  const r = cohen(a, b, { weights: 'quadratic' });
  close(r.kappa, 13 / 23);
  close(r.standardError ** 2, 62080 / 839523);
  close(r.nullStandardError ** 2, 1 / 10);
});

test('quadratic weighting charges four times more for two steps than one', () => {
  const options = { weights: 'quadratic', categories: [0, 1, 2] } as const;
  const near = cohen([0, 2], [1, 2], options);
  const far = cohen([0, 2], [2, 2], options);
  close(1 - far.observedAgreement, 4 * (1 - near.observedAgreement));
});

test('custom asymmetric weights use row and column margins separately', () => {
  const weights = [[1, 0.2], [0.8, 1]];
  const r = cohen([0, 0, 0, 1], [0, 1, 1, 1], { weights });
  close(r.observedAgreement, 0.6);
  close(r.expectedAgreement, (3 + 9 * 0.2 + 0.8 + 3) / 16);
});

test('swapping raters preserves symmetric weighted kappa and inference', () => {
  for (const weights of ['unweighted', 'linear', 'quadratic'] as const) {
    const x = cohen(a, b, { weights });
    const y = cohen(b, a, { weights });
    close(x.kappa, y.kappa);
    close(x.standardError, y.standardError);
    close(x.pValue, y.pValue);
  }
});

test('Cohen validates pairs, support, category uniqueness and weights', () => {
  assert.throws(() => cohen(a, []), RangeError);
  assert.throws(() => cohen([0], [0]), RangeError);
  assert.throws(() => cohen(a, b, { categories: [0, 1, 2, 2] }), RangeError);
  assert.throws(() => cohen(a, b, { weights: [[1]] }), RangeError);
  assert.throws(() => cohen([0], [1], { weights: [[1, 2], [0, 1]] }), RangeError);
});

// Fully crossed spammer votes, with a flipper present for the first block.
// The trusted rater covers both blocks, breaking the vote orientation tie.
const truth = Array.from({ length: 16 }, (_, i) => i % 2);
const panel = truth.map((y, i) => [y, (i >> 1) % 2, (i >> 2) % 2, i < 8 ? 1 - y : null]);
const mle = { priorSmoothing: 0, confusionSmoothing: 0 };

test('Dawid–Skene recovers truth despite strict majority errors and learns the flip', () => {
  const errors = panel.filter((row, i) => row.filter(v => v != null && v !== truth[i]).length > row.filter(v => v === truth[i]).length);
  assert.equal(errors.length, 4);
  const r = ds(panel);
  assert.deepEqual(r.items.map(item => item.predictedLabel), truth);
  assert.deepEqual(r.raters.map(t => t.raterReliabilityClass), ['reliable', 'spammer', 'spammer', 'adversarial']);
  const flip = r.raters[3]!;
  assert.ok(flip.confusionMatrix[0]![1]! > 0.999 && flip.confusionMatrix[1]![0]! > 0.999);
});

test('EM verifies every MLE and penalized objective transition', () => {
  for (const options of [mle, {}, { priorSmoothing: 0.3, confusionSmoothing: 0.1 }]) {
    const r = ds(panel, options);
    assert.ok(r.converged && r.monotoneVerified);
    assert.ok(r.maxLikelihoodDrop <= 1e-10);
    assert.equal(r.iterations, r.logLikelihoodHistory.length);
    for (let i = 1; i < r.iterations; i++) {
      assert.ok(r.logLikelihoodHistory[i]! >= r.logLikelihoodHistory[i - 1]! - 1e-10);
    }
  }
});

test('all distributions normalize and accuracy is prevalence weighted', () => {
  const r = ds(textbook);
  function distribution(ps: number[]) {
    assert.ok(ps.every(p => p >= 0 && p <= 1));
    close(ps.reduce((x, y) => x + y, 0), 1);
  }
  distribution(r.prevalences);
  for (const { posterior, confidence, entropy } of r.items) {
    distribution(posterior);
    close(confidence, Math.max(...posterior));
    assert.ok(entropy >= 0);
  }
  for (const { confusionMatrix, accuracy } of r.raters) {
    confusionMatrix.forEach(distribution);
    close(accuracy, r.prevalences.reduce((s, p, k) => s + p * confusionMatrix[k]![k]!, 0));
  }
});

test('pure MLE handles zeros, unused classes and missing raters', () => {
  const r = ds([[0, 0, null], [1, 1, null]], { ...mle, categories: [0, 1, 2] });
  assert.deepEqual(r.prevalences, [0.5, 0.5, 0]);
  assert.deepEqual(r.items[0]!.posterior, [1, 0, 0]);
  close(r.logLikelihood, -2 * Math.log(2));
  close(r.logLikelihoodHistory.at(-1)!, r.logLikelihood);
  assert.deepEqual(r.raters[2]!.confusionMatrix[0], [1 / 3, 1 / 3, 1 / 3]);
});

test('smoothed history adds the Dirichlet penalty to observed likelihood', () => {
  const r = ds([[0, 0], [1, 1]], { priorSmoothing: 1, confusionSmoothing: 1, maxIterations: 1 });
  assert.equal(r.converged, false);
  close(r.logLikelihood, 2 * Math.log(5 / 18));
  close(r.logLikelihoodHistory[0]!, r.logLikelihood + 2 * Math.log(0.5) + 4 * Math.log(2 / 9));
});

test('sparse observations preserve IDs and match the corresponding matrix', () => {
  const sparse = panel.flatMap((row, i) => row.flatMap((label, j) => label == null ? [] :
    [{ itemId: String(i), raterId: String(j), label }]));
  assert.deepEqual(suite(sparse), suite(panel));
  assert.equal(suite(sparse).fleiss, null);
  assert.throws(() => ds([...sparse, sparse[0]!]), RangeError);
});

test('tied votes remain uniform, missing items follow the prior', () => {
  const r = ds([['b', 'a'], [null, undefined]]);
  assert.deepEqual(r.items[0]!.posterior, [0.5, 0.5]);
  assert.equal(r.items[0]!.predictedLabel, 'a');
  close(r.items[0]!.entropy, Math.log(2));
  assert.deepEqual(r.items[1]!.posterior, r.prevalences);
});

test('log-space E-step handles underflow of both class products', () => {
  const r = ds([Array.from({ length: 2000 }, (_, i) => i % 2)], { confusionSmoothing: 10 });
  assert.ok(Number.isFinite(r.logLikelihood) && r.logLikelihood < -1000);
  close(r.items[0]!.confidence, 0.5);
});

test('repeated fits are deterministic with mixed label types', () => {
  const x = [[10, '10'], [2, 2], [10, 10]];
  assert.deepEqual(ds(x).categories, [2, 10, '10']);
  assert.deepEqual(ds(x), ds(x));
});

test('EM rejects invalid controls and empty data', () => {
  assert.throws(() => ds([[null]]), RangeError);
  for (const options of [{ maxIterations: 0 }, { tolerance: NaN }, { priorSmoothing: -1 }, { confusionSmoothing: Infinity }]) {
    assert.throws(() => ds(panel, options), RangeError);
  }
});

test('suite shares categories and reports unavailable statistics explicitly', () => {
  const r = suite(labels);
  assert.deepEqual(r.fleiss, fleiss(labels));
  assert.deepEqual(r.krippendorff, alpha(labels));
  assert.deepEqual(r.dawidSkene, ds(labels));
  assert.equal(suite([[0], [1]]).krippendorff, null);
});
