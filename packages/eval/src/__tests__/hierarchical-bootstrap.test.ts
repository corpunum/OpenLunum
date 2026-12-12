import assert from 'node:assert/strict';
import { test } from 'node:test';
import { seededRandom } from '../seeded-random.js';
import { pairedBootstrapInterval } from '../retrieval-stats.js';
import {
  hierarchicalBootstrap, holmBonferroni, benjaminiHochberg, benjaminiYekutieli,
  type PairedCluster,
} from '../hierarchical-bootstrap.js';

const options = { seed: 42, resamples: 1000 };
const methods = [holmBonferroni, benjaminiHochberg, benjaminiYekutieli];

function clusters(...rows: number[][]) {
  return rows.map((row, id) => ({ id, items: row.map(candidate => ({ baseline: 0, candidate })) }));
}

function close(actual: number, expected: number, tolerance = 1e-12) {
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} != ${expected}`);
}

function normal(random: () => number) {
  return Math.sqrt(-2 * Math.log1p(-random())) * Math.cos(2 * Math.PI * random());
}

test('balanced cluster sandwich equals standard error of cluster means', () => {
  const result = hierarchicalBootstrap(clusters([0, 2], [2, 4], [4, 6]), options);
  close(result.meanDelta, 3);
  close(result.standardError, Math.sqrt(4 / 3));
  // MSB = 8, MSW = 2.
  close(result.icc, 0.6);
  close(result.effectiveSampleSize, 6 / 1.6);
});

test('unequal sizes use item weighting, residual sums and size-weighted design effect', () => {
  const result = hierarchicalBootstrap(clusters([0], [2, 2, 2]), options);
  close(result.meanDelta, 1.5);
  close(result.standardError, 0.75);
  assert.equal(result.icc, 1);
  close(result.effectiveSampleSize, 16 / 10);
});

test('identical items per cluster give one effective observation per balanced cluster', () => {
  const result = hierarchicalBootstrap(clusters([1, 1], [3, 3], [9, 9]), options);
  assert.equal(result.icc, 1);
  assert.equal(result.effectiveSampleSize, 3);
});

test('singleton clusters reduce to ordinary sample standard error', () => {
  const result = hierarchicalBootstrap(clusters([1], [2], [3]), options);
  close(result.standardError, Math.sqrt(1 / 3));
  assert.equal(result.effectiveSampleSize, 3);
});

test('paired differences preserve perfect cancellation across a large score range', () => {
  const data = clusters([1, 100], [-50, 8]);
  for (const { items } of data) for (const item of items) item.baseline = item.candidate + 2;
  const result = hierarchicalBootstrap(data, options);
  assert.equal(result.standardError, 0);
  assert.deepEqual(result.percentile, { lower: -2, upper: -2 });
  assert.deepEqual(result.bca, result.percentile);
  assert.equal(result.studentized, null);
  assert.equal(result.studentizedResamples, 0);
});

test('seeded two-stage draws, cluster jackknife BCa and inverted studentized pivots', () => {
  const data = clusters([0, 1], [1, 2], [2, 4], [1, 8], [0, 2]);
  const result = hierarchicalBootstrap(data, options);
  assert.deepEqual(result, hierarchicalBootstrap(data, options));
  assert.deepEqual(result.percentile, { lower: 0.8, upper: 3.9 });
  assert.deepEqual(result.bca, { lower: 0.9, upper: 4.4 });
  assert.equal(result.studentizedResamples, 998);
  assert.ok(result.studentized);
  close(result.studentized.lower, 0.8339051162406321);
  close(result.studentized.upper, 5.863212019788728);
  assert.notDeepEqual(result, hierarchicalBootstrap(data, { ...options, seed: 0 }));
});

test('second stage produces uncertainty even with identical cluster means', () => {
  const result = hierarchicalBootstrap(clusters([0, 2], [0, 2], [0, 2]), options);
  assert.equal(result.standardError, 0);
  assert.ok(result.percentile.lower < 1 && result.percentile.upper > 1);
  assert.equal(result.icc, 0);
});

test('independent Gaussian noise gives near-zero ICC and bounded effective size', () => {
  const random = seededRandom(15);
  const rows = Array.from({ length: 400 }, () => Array.from({ length: 10 }, () => normal(random)));
  const result = hierarchicalBootstrap(clusters(...rows), { seed: 0, resamples: 50 });
  assert.ok(result.icc >= 0 && result.icc < 0.04);
  assert.ok(result.effectiveSampleSize >= 400 && result.effectiveSampleSize <= 4000);
});

test('95% percentile coverage under high ICC versus naive paired item resampling', t => {
  const random = seededRandom(1601);
  const trials = 1000;
  let hierarchical = 0;
  let naive = 0;
  for (let trial = 0; trial < trials; trial++) {
    // True delta zero, population ICC = 1/(1 + 0.25^2).
    const rows = Array.from({ length: 40 }, () => {
      const shared = 0.1 + 0.8 * random();
      return Array.from({ length: 10 }, () => shared + 0.2 * (random() - 0.5));
    });
    const settings = { seed: 10000 + trial, confidence: 0.95, resamples: 499 };
    const data = clusters(...rows);
    for (const { items } of data) for (const item of items) item.baseline = 0.5;
    const result = hierarchicalBootstrap(data, settings);
    assert.ok(result.icc > 0.7);
    const values = rows.flat();
    const iid = pairedBootstrapInterval(values, values.map(() => 0.5), settings);
    if (result.percentile.lower <= 0 && result.percentile.upper >= 0) hierarchical++;
    if (iid.lower <= 0 && iid.upper >= 0) naive++;
  }
  t.diagnostic(`Covered zero in ${hierarchical}/${trials} hierarchical and ${naive}/${trials} naive intervals`);
  assert.ok(hierarchical / trials >= 0.90 && hierarchical / trials <= 0.99);
  assert.ok(naive / trials < 0.65);
});

test('empty samples, empty groups, duplicate IDs and a lone cluster fail closed', () => {
  for (const data of [[], clusters([1]), clusters([], [2]), [...clusters([1]), ...clusters([2])]]) {
    assert.throws(() => hierarchicalBootstrap(data, options));
  }
});

test('an unmatched score cannot silently shorten a paired sample', () => {
  const data = [{ id: 'a', items: [{ candidate: 2, baseline: 1 }, { baseline: 3 }] }, ...clusters([1])];
  assert.throws(() => hierarchicalBootstrap(data as PairedCluster[], options), /finite/);
  assert.throws(() => pairedBootstrapInterval([1, 0], [1], options));
});

test('nonfinite scores and overflowing differences fail closed', () => {
  for (const bad of [NaN, Infinity, -Infinity, Number.MAX_VALUE]) {
    const data = clusters([1], [bad]);
    data[1]!.items[0]!.baseline = -bad;
    assert.throws(() => hierarchicalBootstrap(data, options), /finite/);
  }
});

test('invalid seed, resample count and confidence fail closed', () => {
  for (const invalid of [{ seed: -1 }, { resamples: 1 }, { resamples: 2.5 }, { confidence: 0 },
    { confidence: 1 }, { confidence: NaN }]) {
    assert.throws(() => hierarchicalBootstrap(clusters([1], [2]), { ...options, ...invalid }));
  }
});

const family = [0.04, 0.01, 0.03, 0.002];
for (const [method, expected, rejected] of [
  [holmBonferroni, [0.06, 0.03, 0.06, 0.008], [1, 3]],
  [benjaminiHochberg, [0.04, 0.02, 0.04, 0.008], [0, 1, 2, 3]],
  [benjaminiYekutieli, [1 / 12, 1 / 24, 1 / 12, 1 / 60], [1, 3]],
] as const) {
  test(`${method.name} analytic adjustment and original rejection indices`, () => {
    const result = method(family);
    expected.forEach((value, i) => close(result.qValues[i]!, value));
    assert.deepEqual(result.rejected, rejected);
  });

  test(`${method.name} ties, endpoints, singleton and inclusive alpha`, () => {
    assert.deepEqual(method([0.05]), { qValues: [0.05], rejected: [0] });
    const result = method([1, 0.01, 0, 0.01], 0);
    const tied = method === holmBonferroni ? 0.03 : method === benjaminiHochberg ? 1 / 75 : 1 / 36;
    [1, tied, 0, tied].forEach((value, i) => close(result.qValues[i]!, value));
    assert.deepEqual(result.rejected, [2]);
  });

  test(`${method.name} bounded monotone adjustments including ties`, () => {
    const random = seededRandom(55);
    const p = Array.from({ length: 60 }, () => Math.floor(random() ** 3 * 100) / 100);
    const { qValues: q } = method(p);
    p.forEach((value, i) => {
      assert.ok(value <= q[i]! && q[i]! <= 1);
      p.forEach((other, j) => {
        if (value <= other) assert.ok(q[i]! <= q[j]!);
      });
    });
  });
}

test('all corrections reject empty families, invalid p-values and invalid alpha', () => {
  for (const method of methods) {
    assert.throws(() => method([]));
    for (const bad of [-0.01, 1.01, NaN, Infinity, -Infinity]) {
      assert.throws(() => method([0, bad]));
      assert.throws(() => method([0], bad));
    }
  }
});
