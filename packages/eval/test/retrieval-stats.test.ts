import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareRetrievalSystems, evaluateRetrieval, exactPairedPermutationTest,
  pairedBootstrapInterval, scoreRanking } from '../src/retrieval-stats.js';
import { seededRandom } from '../src/seeded-random.js';

function close(actual: number, expected: number, tol = 1e-14) {
  assert.ok(Math.abs(actual - expected) <= tol, `${actual} != ${expected}`);
}

const relevance = new Map([['a', 3], ['b', 2], ['c', 2], ['d', 1], ['e', 0]]);
const query = { ranking: ['e', 'b', 'b', 'a', 'unknown'], relevance };

test('recall, reciprocal rank and AP use all judged positives including missing hits', () => {
  const s = scoreRanking(query, 3);
  assert.equal(s.recallAtK, 1 / 4);
  assert.equal(s.reciprocalRank, 1 / 2);
  assert.equal(s.averagePrecision, (1 / 2 + 2 / 4) / 4);
  assert.equal(scoreRanking(query, 100).recallAtK, 2 / 4);
  assert.equal(scoreRanking(query, 0).averagePrecision, s.averagePrecision);
});

test('graded NDCG uses exponential gain and ideal DCG over all qrels', () => {
  const ideal = 7 + 3 / Math.log2(3) + 3 / 2;
  close(scoreRanking(query, 3).ndcgAtK, (3 / Math.log2(3)) / ideal);
  assert.equal(scoreRanking(query, 0).ndcgAtK, 0);
});

test('ideal DCG is invariant to tied grades at the cutoff and to qrel insertion order', () => {
  for (const ranking of [['a', 'b', 'c'], ['a', 'c', 'b']]) {
    for (const grades of [relevance, new Map([...relevance].reverse())]) {
      assert.equal(scoreRanking({ ranking, relevance: grades }, 2).ndcgAtK, 1);
    }
  }
  assert.equal(scoreRanking({ ranking: ['a'], relevance: new Map([['a', 2000], ['b', 2000]]) }, 1).ndcgAtK, 1);
});

test('duplicate documents consume positions and never gain a second credit', () => {
  const s = scoreRanking({ ranking: ['a', 'a', 'b'], relevance: new Map([['a', 1], ['b', 1]]) }, 3);
  assert.equal(s.recallAtK, 1);
  close(s.averagePrecision, (1 + 2 / 3) / 2);
  close(s.ndcgAtK, 1.5 / (1 + 1 / Math.log2(3)));
});

test('MRR and MAP are macro-averages with empty queries retained', () => {
  const perfect = { ranking: ['a'], relevance: new Map([['a', 1]]) };
  const zero = { ranking: ['a'], relevance: new Map<string, number>() };
  const report = evaluateRetrieval([perfect, query, zero], 3);
  close(report.mrr, 0.5);
  close(report.map, (1 + 0.25) / 3);
  close(report.recallAtK, 1.25 / 3);
  close(report.ndcgAtK, (1 + scoreRanking(query, 3).ndcgAtK) / 3);
});

test('empty retrieval inputs and all-zero judgments have defined scores', () => {
  for (const inputs of [[], [{ ranking: [], relevance }], [{ ranking: ['a'], relevance: new Map([['a', 0]]) }]]) {
    assert.deepEqual(evaluateRetrieval(inputs, 3), { recallAtK: 0, mrr: 0, map: 0, ndcgAtK: 0 });
  }
  assert.throws(() => evaluateRetrieval([], -1), RangeError);
  for (const g of [NaN, Infinity, -1]) assert.throws(() => scoreRanking({ ranking: [], relevance: new Map([['a', g]]) }, 0), RangeError);
});

test('exact two-sided p counts both tails including observed assignments, without smoothing', () => {
  const a = Array(6).fill(1), b = Array(6).fill(0);
  assert.deepEqual(exactPairedPermutationTest(a, b), {
    meanDelta: 1, totalAssignments: 64, extremeAssignments: 2, pValue: 1 / 32,
  });
  const reverse = exactPairedPermutationTest(b, a);
  assert.equal(reverse.pValue, 1 / 32);
  assert.equal(reverse.meanDelta, -1);
  const mixed = exactPairedPermutationTest([1, 1, 0], [0, 0, 1]);
  assert.equal(mixed.pValue, 1);
});

test('sharp null, exact cancellation and zero pairs yield p=1', () => {
  for (const scores of [[], [0.25], Array(100).fill(0.75)]) {
    assert.deepEqual(exactPairedPermutationTest(scores, scores), { meanDelta: 0, totalAssignments: 1, extremeAssignments: 1, pValue: 1 });
  }
  const balanced = exactPairedPermutationTest([1, 0], [0, 1]);
  assert.equal(balanced.pValue, 1);
  assert.equal(balanced.extremeAssignments, 4);
});

test('binary64 tails distinguish tiny deltas and exact score differences that round to a tie', () => {
  assert.equal(exactPairedPermutationTest([1, Number.MIN_VALUE], [0, 0]).pValue, 0.5);
  // 1 - MIN_VALUE rounds to 1 in Number arithmetic. The exact observed sum
  // is MIN_VALUE, so zero is not its equivalent tail threshold.
  const s = exactPairedPermutationTest([1, 0, Number.MIN_VALUE], [Number.MIN_VALUE, 1, Number.MIN_VALUE]);
  assert.equal(s.pValue, 1);
  assert.equal(exactPairedPermutationTest([1, 1, 0], [0, Number.MIN_VALUE, 1]).pValue, 1);
});

test('calibration across every within-pair label swap has super-uniform null p-values', () => {
  const magnitudes = [1, 2, 4, 8, 16, 32, 64].map(v => v / 64);
  const sums: number[] = [];
  const values: number[] = [];
  for (let mask = 0; mask < 128; mask++) {
    const a = magnitudes.map((v, i) => mask & (1 << i) ? v : 0);
    const b = magnitudes.map((v, i) => mask & (1 << i) ? 0 : v);
    sums.push(Math.abs(a.reduce((sum, v, i) => sum + v - b[i]!, 0)));
    values.push(exactPairedPermutationTest(a, b).pValue);
  }
  values.forEach((p, i) => assert.equal(p, sums.filter(s => s >= sums[i]!).length / sums.length));
  for (const alpha of [0.01, 0.05, 0.1, 0.25, 0.5, 1]) {
    assert.equal(values.filter(p => p <= alpha).length, 2 * Math.floor(64 * alpha));
  }
});

test('exact test handles many tied pairs, more than 30 active pairs, and rejects oversized exact requests', () => {
  assert.equal(exactPairedPermutationTest(Array(31).fill(1), Array(31).fill(0)).pValue, 2 ** -30);
  const a = [...Array(60).fill(0), 0.5, 1], b = Array(62).fill(0);
  assert.equal(exactPairedPermutationTest(a, b).pValue, 0.5);
  assert.throws(() => exactPairedPermutationTest(Array(41).fill(1), Array(41).fill(0)), RangeError);
});

test('bootstrap resamples paired queries and reproduces a seeded percentile interval', () => {
  const a = [0.5, 0.75, 0.625, 0.875], b = [0.25, 0.5, 0.375, 0.625];
  assert.deepEqual(pairedBootstrapInterval(a, b, { seed: 138 }), { meanDelta: 0.25, lower: 0.25, upper: 0.25, sufficientForCI: false });
  // Independent oracle for seven bootstrap samples with a fixed Mulberry32 stream.
  const options = { seed: 71, resamples: 7, confidence: 0.5 };
  const oracle = [0, 0.25, 1];
  const draw = seededRandom(options.seed);
  const values = Array.from({ length: 7 }, () => (oracle[Math.floor(draw() * 3)]! +
    oracle[Math.floor(draw() * 3)]! + oracle[Math.floor(draw() * 3)]!) / 3).sort((x, y) => x - y);
  const result = pairedBootstrapInterval(oracle, [0, 0, 0], options);
  assert.equal(result.lower, values[1]);
  assert.equal(result.upper, values[5]);
  assert.deepEqual(result, pairedBootstrapInterval(oracle, [0, 0, 0], options));
});

test('paired comparison scores both systems against the same judgments on both requested metrics', () => {
  const queries = Array.from({ length: 8 }, () => ({
    relevance, systemA: ['b', 'a'], systemB: ['e', 'c'],
  }));
  for (const metric of ['recallAtK', 'ndcgAtK'] as const) {
    const { permutation, bootstrap } = compareRetrievalSystems(queries, 2, metric, { seed: 0 });
    close(permutation.meanDelta, metric === 'recallAtK' ? 0.25 : (3 + 4 / Math.log2(3)) / (7 + 3 / Math.log2(3)));
    assert.equal(permutation.pValue, 1 / 128);
    close(bootstrap.upper, permutation.meanDelta);
    close(bootstrap.lower, permutation.meanDelta);
  }
});

test('paired inference rejects unaligned, nonfinite and out-of-range data or options', () => {
  assert.deepEqual(pairedBootstrapInterval([], [], { seed: 0 }), { meanDelta: 0, lower: 0, upper: 0, sufficientForCI: false });
  for (const v of [[NaN], [-1], [Infinity], [1.01], []]) {
    assert.throws(() => exactPairedPermutationTest([0], v), RangeError);
    assert.throws(() => pairedBootstrapInterval([0], v, { seed: 0 }), RangeError);
  }
  for (const options of [{ seed: -1 }, { seed: 1, resamples: 0 }, { seed: 1, confidence: 1 }]) {
    assert.throws(() => pairedBootstrapInterval([], [], options), RangeError);
  }
});
