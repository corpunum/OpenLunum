import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cosineDistance, geodesicDistance, dMin, embeddingIsotropy, matryoshkaRankPreservation,
  randomProjection, rankCorrelations, verifyProjection } from '../src/embedding-geometry.js';
import { seededRandom } from '../src/seeded-random.js';

function close(actual: number, expected: number, tol = 1e-13) {
  assert.ok(Math.abs(actual - expected) <= tol, `${actual} != ${expected}`);
}

test('sphere angles and cosine distances at coincidence, orthogonality and antipodes', () => {
  for (const [v, angle, d] of [[[2, 0], 0, 0], [[0, -1], Math.PI / 2, 1], [[-1, 0], Math.PI, 2]] as const) {
    close(cosineDistance([1, 0], v), d);
    close(geodesicDistance([1, 0], v), angle);
  }
  close(geodesicDistance([1, 0], [1, 1e-12]), 1e-12, 1e-26);
  close(cosineDistance([1, 0], [1, 1e-12]), 5e-25, 1e-38);
});

test('direction is invariant to scaling, including subnormal and huge coordinates', () => {
  close(geodesicDistance([Number.MAX_VALUE, Number.MAX_VALUE], [Number.MIN_VALUE, Number.MIN_VALUE]), 0);
  assert.equal(cosineDistance([1, 2], [2, 4]), 0);
  for (const f of [geodesicDistance, cosineDistance]) {
    for (const v of [[0, 0], [], [Infinity, 0], [NaN, 1]]) assert.throws(() => f([1, 0], v), RangeError);
    assert.throws(() => f([], []), RangeError);
  }
});

test('JL dimension rounds up and is monotone in point count and inverse tolerance', () => {
  assert.equal(dMin(0, 0.4), 0);
  assert.equal(dMin(1, 0.4), 0);
  assert.equal(dMin(100, 0.5), 222);
  assert.ok(dMin(101, 0.5) >= dMin(100, 0.5));
  assert.ok(dMin(100, 0.4) > dMin(100, 0.5));
  for (const eps of [0, -1, 1, NaN, Number.MIN_VALUE]) assert.throws(() => dMin(2, eps), RangeError);
  assert.throws(() => dMin(3.5, 0.5), RangeError);
});

for (const kind of ['gaussian', 'achlioptas'] as const) {
  test(`${kind} JL map preserves 500 distinct seeded pairs in a genuine dimension reduction`, () => {
    const n = 33, inputDim = 256, eps = 0.5;
    const random = seededRandom(2026);
    const points = Array.from({ length: n }, () => Array.from({ length: inputDim }, () => random() - 0.5));
    const pairs: [number, number][] = [];
    for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) pairs.push([i, j]);
    for (let i = pairs.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [pairs[i], pairs[j]] = [pairs[j]!, pairs[i]!];
    }
    const outputDim = dMin(n, eps);
    assert.ok(outputDim < inputDim);
    const project = randomProjection(inputDim, outputDim, kind, 927);
    const projected = points.map(project);
    const result = verifyProjection(points, projected, pairs.slice(0, 500), eps);
    assert.equal(result.pairs, 500);
    assert.equal(result.withinBound, 500);
    assert.ok(result.maxDistortion > 0.01 && result.maxDistortion <= eps);
    assert.deepEqual(randomProjection(inputDim, outputDim, kind, 927)(points[0]!), projected[0]);
    assert.notDeepEqual(randomProjection(inputDim, outputDim, kind, 928)(points[0]!), projected[0]);
  });
}

test('Achlioptas coefficients have the prescribed support, zero frequency and variance', () => {
  const d = 3000;
  const col = randomProjection(1, d, 'achlioptas', 459)([1]);
  const unit = Math.sqrt(3) / Math.sqrt(d);
  col.forEach(v => close(Math.min(Math.abs(v), Math.abs(Math.abs(v) - unit)), 0));
  close(col.filter(v => v === 0).length / d, 2 / 3, 0.025);
  close(col.reduce((sum, v) => sum + v * v, 0), 1, 0.075);
});

test('Gaussian projections are linear with normalized column energy', () => {
  const project = randomProjection(2, 2000, 'gaussian', 124);
  const a = project([1, 0]), b = project([0, 1]), c = project([2, -3]);
  c.forEach((v, i) => close(v, 2 * a[i]! - 3 * b[i]!));
  close(a.reduce((sum, x) => sum + x * x, 0), 1, 0.1);
  assert.deepEqual(project([0, 0]), Array(2000).fill(0));
});

test('empirical distortion uses squared distances and detects collapses and violations', () => {
  const before = [[0], [2], [2]];
  const after = [[0], [3], [3]];
  const result = verifyProjection(before, after, [[0, 1], [1, 2]], 0.8);
  assert.equal(result.withinBound, 1);
  close(result.maxDistortion, 1.25);
  assert.equal(verifyProjection([[0], [1]], [[0], [0]], [[0, 1]], 0.1).maxDistortion, 1);
  assert.deepEqual(verifyProjection([], [], [], 0.2), { pairs: 0, withinBound: 0, maxDistortion: 0 });
  assert.throws(() => verifyProjection(before, [[0], [1], [2]], [[1, 2]], 0.5), RangeError);
  assert.throws(() => verifyProjection(before, after, [[1, 3]], 0.5), RangeError);
  assert.throws(() => randomProjection(1, 0, 'gaussian', 0), RangeError);
  assert.throws(() => randomProjection(1, 1, 'gaussian', -1), RangeError);
  assert.throws(() => randomProjection(1, 1, 'gaussian', 0)([1, 1]), RangeError);
});

test('uncentered singular-value participation ratio distinguishes rank one, isotropy and unequal axes', () => {
  assert.deepEqual(embeddingIsotropy([[1, 0], [0, 1]]),
    { participationRatio: 2, isotropy: 1, meanPairwiseCosine: 0, pairCount: 1 });
  const collinear = embeddingIsotropy([[1, 2], [2, 4], [3, 6]]);
  close(collinear.participationRatio, 1);
  close(collinear.isotropy, 0.5);
  close(collinear.meanPairwiseCosine, 1);
  assert.equal(collinear.pairCount, 3);
  close(embeddingIsotropy([[3, 0], [0, 1]]).participationRatio, 1.6);
});

test('spectral ratio is orthogonally invariant for a rotated nondiagonal rectangular matrix', () => {
  // A rectangular matrix and its transpose have the same singular values.
  const matrix = [[0.4, 2.2], [-1.8, 1.4], [0, 0]];
  // Trace(M M^T) = 10.2, |det| = 4.52. PR = 1 + 2|det| / trace.
  const expected = 1 + 2 * 4.52 / 10.2;
  for (const x of [matrix, matrix[0]!.map((_, i) => matrix.map(v => v[i]!))]) {
    close(embeddingIsotropy(x).participationRatio, expected);
    close(embeddingIsotropy(x.map(row => row.map(v => v * 1e280))).participationRatio, expected);
  }
});

test('directional mean counts unordered nonzero pairs and preserves antipodal sign', () => {
  const result = embeddingIsotropy([[1, 0], [-1, 0], [0, 1], [0, 0]]);
  assert.equal(result.pairCount, 3);
  close(result.meanPairwiseCosine, -1 / 3);
  for (const x of [[], [[]], [[0, 0]]]) assert.deepEqual(embeddingIsotropy(x),
    { participationRatio: 0, isotropy: 0, meanPairwiseCosine: 0, pairCount: 0 });
  assert.throws(() => embeddingIsotropy([[1], [1, 2]]), RangeError);
});

test('Kendall tau-b and Spearman rho attain exact identity, reversal and known tie corrections', () => {
  const x = [0, 0, 1, 2, 3];
  assert.deepEqual(rankCorrelations(x, x), { kendallTau: 1, spearmanRho: 1 });
  assert.deepEqual(rankCorrelations(x, x.map(v => -v)), { kendallTau: -1, spearmanRho: -1 });
  const tied = rankCorrelations([1, 1, 2], [1, 2, 2]);
  close(tied.kendallTau, 0.5);
  close(tied.spearmanRho, 0.5);
  for (const a of [[], [0], [1, 1, 1]]) assert.deepEqual(rankCorrelations(a, a), { kendallTau: 0, spearmanRho: 0 });
});

test('rank coefficients agree with inversion counts and squared-rank differences on all 5! permutations', () => {
  function permutations(xs: number[]): number[][] {
    return xs.length === 0 ? [[]] : xs.flatMap(x => permutations(xs.filter(y => x !== y)).map(p => [x, ...p]));
  }
  const x = [0, 1, 2, 3, 4];
  for (const p of permutations(x)) {
    const inversions = p.reduce((n, v, i) => n + p.slice(i + 1).filter(w => w < v).length, 0);
    const squares = p.reduce((n, v, i) => n + (v - i) ** 2, 0);
    const scores = rankCorrelations(x, p);
    close(scores.kendallTau, 1 - inversions / 5);
    close(scores.spearmanRho, 1 - squares / 20);
  }
});

test('Matryoshka prefix recomputes document norms and can reverse a ranking', () => {
  const q = [1, 0, 1], docs = [[1, 0, -2], [0, 1, 2]];
  assert.deepEqual(matryoshkaRankPreservation(q, docs, 2), { kendallTau: -1, spearmanRho: -1 });
  assert.deepEqual(matryoshkaRankPreservation(q, docs, 3), { kendallTau: 1, spearmanRho: 1 });
  assert.throws(() => matryoshkaRankPreservation(q, [[0, 0, 1]], 2), RangeError);
  assert.throws(() => matryoshkaRankPreservation(q, docs, 4), RangeError);
});
