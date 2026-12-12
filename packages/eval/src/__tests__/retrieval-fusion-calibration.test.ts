import assert from 'node:assert/strict';
import { test } from 'node:test';
import { seededRandom } from '../seeded-random.js';
import {
  crossValidateFusion, fitPlatt, fuseRanking, kendallTauB, mapAtK, minMaxNormalize,
  ndcgAtK, optimizeFusion, pairedPermutationTest, plattProbability, spearmanRho,
  zScoreNormalize, type FusionQuery,
} from '../retrieval-fusion-calibration.js';

function close(actual: number, expected: number, tolerance = 1e-12) {
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} != ${expected}`);
}

test('normalization handles constant channels and extreme finite endpoints', () => {
  const max = Number.MAX_VALUE;
  assert.deepEqual(minMaxNormalize([-max, 0, max]), [0, 0.5, 1]);
  assert.deepEqual(zScoreNormalize([-2, 4]), [-1, 1]);
  for (const normalize of [minMaxNormalize, zScoreNormalize]) {
    assert.deepEqual(normalize([4, 4]), [0, 0]);
    assert.throws(() => normalize([]), RangeError);
  }
});

test('Platt IRLS recovers the generating logit and strictly decreases both losses on seeded draws', () => {
  const random = seededRandom(33);
  const x = Array.from({ length: 20000 }, () => random() * 6 - 3);
  const y = x.map(s => Number(random() < 1 / (1 + Math.exp(0.4 - 1.6 * s))));
  const fit = fitPlatt(x, y);
  assert.deepEqual(fitPlatt(x, y), fit);
  close(fit.a, 1.6, 0.06);
  close(fit.b, -0.4, 0.06);
  assert.ok(fit.history.length > 1 && fit.history.length < 20);
  for (const [i, step] of fit.history.slice(1).entries()) {
    assert.ok(step.nll < fit.history[i]!.nll);
    assert.ok(step.objective < fit.history[i]!.objective);
  }
  const nll = x.reduce((sum, s, i) => {
    const p = plattProbability(s, fit);
    return sum - Math.log(y[i] ? p : 1 - p);
  }, 0);
  close(fit.history.at(-1)!.nll, nll, 1e-8);
});

test('ridge keeps separated and rank-deficient fits finite', () => {
  const fit = fitPlatt([-1, 1], [0, 1]);
  close(fit.b, 0);
  assert.ok(fit.a > 0 && fit.a < 10);
  close(0.01 * fit.a, 2 * plattProbability(-1, fit), 1e-6);
  assert.ok(fitPlatt([-1, 1], [0, 1], 10).a < fit.a);
  const constant = fitPlatt([0, 0], [1, 1]);
  assert.ok(Number.isFinite(constant.b) && constant.b > 0);
  assert.equal(constant.a, 0);
  assert.equal(fitPlatt([1, 1], [0, 1]).history.length, 1);
});

test('invalid calibration data and nonpositive ridge fail closed', () => {
  for (const lambda of [0, -1, Infinity, NaN]) assert.throws(() => fitPlatt([1], [1], lambda), RangeError);
  assert.throws(() => fitPlatt([1], [2]), RangeError);
  assert.throws(() => fitPlatt([1], []), RangeError);
  assert.throws(() => fitPlatt([], []), RangeError);
});

const ranked = { ranking: ['b', 'b', 'a'], relevance: new Map([['a', 3], ['b', 1], ['c', 2]]) };

test('nDCG uses graded exponential gain, counts duplicates once and includes unseen judgments', () => {
  close(ndcgAtK(ranked, 3), (1 + 7 / 2) / (7 + 3 / Math.log2(3) + 1 / 2));
  close(ndcgAtK(ranked, 1), 1 / 7);
  assert.equal(ndcgAtK({ ...ranked, relevance: new Map() }, 2), 0);
});

test('MAP truncates at k, caps the denominator and includes zero-relevance queries', () => {
  close(mapAtK([ranked], 3), (1 + 2 / 3) / 3);
  close(mapAtK([ranked], 2), 0.5);
  close(mapAtK([ranked, { ...ranked, relevance: new Map() }], 1), 0.5);
});

function complementary(i: number): FusionQuery {
  const target = 'target-' + i;
  const dense = new Map([['a', 1], [target, 0.6], ['b', 0]]);
  const lexical = new Map([['b', 1], [target, 0.6], ['a', 0]]);
  return { id: String(i), channels: [dense, lexical], relevance: new Map([[target, 3]]) };
}
const queries = Array.from({ length: 7 }, (_, i) => complementary(i));

test('simplex search wins over both channels on training and held-out queries', () => {
  const result = crossValidateFusion(queries, 1, 3, 10);
  assert.deepEqual(result, crossValidateFusion(queries, 1, 3, 10));
  assert.deepEqual(result.perQuery.map(q => q.id), queries.map(q => q.id));
  for (const { training, heldOut } of result.splits) {
    assert.deepEqual(training.weights, [0.5, 0.5]);
    for (const scores of [training, heldOut]) {
      assert.equal(scores.fusion.ndcg, 1);
      assert.equal(scores.fusion.map, 1);
      for (const single of scores.single) {
        assert.ok(scores.fusion.ndcg > single.ndcg);
        assert.ok(scores.fusion.map > single.map);
      }
    }
  }
});

test('held-out labels cannot affect the corresponding fit, but can change other folds', () => {
  const changed = queries.map((q, i) => i % 3 ? q : { ...q, relevance: new Map([['a', 3]]) });
  const result = crossValidateFusion(changed, 1, 3);
  const first = result.splits[0]!;
  assert.deepEqual(first.training, crossValidateFusion(queries, 1, 3).splits[0]!.training);
  assert.equal(first.heldOut.fusion.ndcg, 0);
  assert.equal(first.heldOut.single[0]!.ndcg, 1);
  // The other splits train on three changed and two original queries.
  assert.equal(result.ndcg, 0);
  assert.deepEqual(result.splits[1]!.training.weights, [1, 0]);
});

test('uneven folds pool by query, including queries with no relevant documents', () => {
  const changed = queries.map((q, i) => i % 3 ? q : { ...q, relevance: new Map<string, number>() });
  const result = crossValidateFusion(changed, 1, 3);
  close(result.ndcg, 4 / 7);
  close(result.map, 4 / 7);
});

test('RRF rewards a shared second rank over isolated first ranks, independent of scale', () => {
  const q = { ...complementary(0), channels: [
    new Map([['a', 1000], ['target-0', 1]]),
    new Map([['b', 2], ['target-0', 1]]),
  ] };
  const result = optimizeFusion([q], 1);
  assert.equal(result.rrf.ndcg, 1);
  assert.equal(result.fusion.ndcg, 0);
  assert.deepEqual(fuseRanking(q, [0, 1]), ['b', 'target-0']);
});

test('grid includes third-channel vertex and resolves score ties by document ID', () => {
  const q = complementary(0);
  const extended = { ...q, channels: [...q.channels, new Map([['target-0', 1]])] };
  assert.deepEqual(optimizeFusion([extended], 1, 1).weights, [0, 0, 1]);
  assert.deepEqual(fuseRanking(q, [0.5, 0.5]), ['target-0', 'a', 'b']);
});

test('Kendall tau-b and Spearman rho on identical, reversed, orthogonal and constant lists', () => {
  const x = [1, 2, 3, 4];
  for (const correlation of [kendallTauB, spearmanRho]) {
    assert.equal(correlation(x, x), 1);
    assert.equal(correlation(x, [4, 3, 2, 1]), -1);
    assert.equal(correlation(x, [2, 4, 1, 3]), 0);
    assert.equal(correlation(x, [1, 1, 1, 1]), 0);
  }
});

test('distinct ties remove one pair per margin and receive average ranks', () => {
  const x = [1, 1, 2, 3], y = [1, 2, 2, 3];
  close(kendallTauB(x, y), 4 / 5);
  close(spearmanRho(x, y), 5 / 6);
  assert.equal(kendallTauB(x, x), 1);
});

test('seeded paired test is two-sided, plus-one corrected and reverses the signed effect', () => {
  const a = [1, 1, 1], b = [0, 0, 0];
  assert.deepEqual(pairedPermutationTest(a, b, 42, 99), { delta: 1, pValue: 0.29 });
  assert.deepEqual(pairedPermutationTest(b, a, 42, 99), { delta: -1, pValue: 0.29 });
  assert.deepEqual(pairedPermutationTest(a, a, 42), { delta: 0, pValue: 1 });
  assert.throws(() => pairedPermutationTest(a, [], 42), RangeError);
  assert.throws(() => pairedPermutationTest(a, b, 42, 0), RangeError);
});

test('nonfinite scores are rejected even in disabled channels', () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    const q = { ...complementary(0), channels: [new Map([['a', bad]]), new Map<string, number>()] };
    assert.throws(() => fuseRanking(q, [0, 1]), RangeError);
    assert.throws(() => fitPlatt([bad], [1]), RangeError);
    assert.throws(() => minMaxNormalize([bad]), RangeError);
    assert.throws(() => zScoreNormalize([bad]), RangeError);
    assert.throws(() => kendallTauB([bad], [1]), RangeError);
    assert.throws(() => spearmanRho([1], [bad]), RangeError);
    assert.throws(() => pairedPermutationTest([1], [bad], 1), RangeError);
  }
});

test('invalid weights, grades, splits and grids fail closed', () => {
  const q = complementary(0);
  for (const w of [[-1, 2], [0, 0], [NaN, 1], [1], [0.2, 0.7]]) {
    assert.throws(() => fuseRanking(q, w), RangeError);
  }
  for (const grade of [-1, 1.5, 4, NaN]) {
    assert.throws(() => optimizeFusion([{ ...q, relevance: new Map([['a', grade]]) }], 1), RangeError);
  }
  assert.throws(() => crossValidateFusion([q, q], 1, 2), RangeError);
  for (const folds of [1, 2.5, 8]) assert.throws(() => crossValidateFusion(queries, 1, folds), RangeError);
  assert.throws(() => optimizeFusion(queries, 1, 0), RangeError);
  assert.throws(() => optimizeFusion([q, { ...complementary(1), channels: [] }], 1), RangeError);
});

test('empty query sets and invalid cutoffs fail closed', () => {
  assert.throws(() => optimizeFusion([], 1), RangeError);
  assert.throws(() => mapAtK([], 1), RangeError);
  assert.throws(() => crossValidateFusion([], 1, 2), RangeError);
  for (const k of [0, -1, 0.5, Infinity]) {
    assert.throws(() => ndcgAtK(ranked, k), RangeError);
    assert.throws(() => mapAtK([ranked], k), RangeError);
    assert.throws(() => optimizeFusion(queries, k), RangeError);
    assert.throws(() => crossValidateFusion(queries, k, 2), RangeError);
  }
});
