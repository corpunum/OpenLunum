import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shannonEntropy, crossEntropy, klDivergence, jensenShannonDivergence, renyiEntropy,
  mutualInformation, normalizedVariationOfInformation } from '../src/info-theory.js';
import { seededRandom } from '../src/seeded-random.js';

function close(actual: number, expected: number, tol = 1e-13) {
  assert.ok(Math.abs(actual - expected) <= tol, `${actual} != ${expected}`);
}

test('entropy in nats, zero terms, and cross-entropy decomposition', () => {
  const p = [0.25, 0.75, 0];
  const q = [0.5, 0.25, 0.25];
  close(shannonEntropy(p), Math.log(4) - 0.75 * Math.log(3));
  close(crossEntropy(p, q), 1.75 * Math.LN2);
  close(klDivergence(p, q), crossEntropy(p, q) - shannonEntropy(p));
  assert.equal(shannonEntropy([0, 1]), 0);
  assert.equal(crossEntropy([0, 1], [0, 1]), 0);
});

test('missing support gives positive infinity only in the affected direction', () => {
  for (const f of [klDivergence, crossEntropy]) {
    assert.equal(f([0.5, 0.5], [1, 0]), Infinity);
    close(f([1, 0], [0.5, 0.5]), Math.LN2);
    close(f([1, 0], [Number.MIN_VALUE, 1]), -Math.log(Number.MIN_VALUE));
  }
});

test('Gibbs inequality and its equality condition over the binary simplex', () => {
  for (let i = 0; i <= 64; i++) {
    for (let j = 0; j <= 64; j++) {
      const d = klDivergence([i / 64, 1 - i / 64], [j / 64, 1 - j / 64]);
      if (i === j) assert.equal(d, 0);
      else assert.ok(d > 0);
    }
  }
  const u = Number.EPSILON / 2;
  const near = klDivergence([0.5 + u, 0.5 - u], [0.5, 0.5]);
  close(near / (2 * u ** 2), 1);
});

test('Jensen-Shannon bounds include identity and disjoint supports', () => {
  assert.equal(jensenShannonDivergence([1, 0], [0, 1]), Math.LN2);
  assert.equal(jensenShannonDivergence([0.875, 0.125], [0.875, 0.125]), 0);
  const mid = [0.75, 0.25];
  close(jensenShannonDivergence([1, 0], [0.5, 0.5]),
    (klDivergence([1, 0], mid) + klDivergence([0.5, 0.5], mid)) / 2);
});

test('square-root JSD is symmetric, bounded and triangular across seeded sparse distributions', () => {
  const random = seededRandom(903);
  function draw() {
    const v = Array.from({ length: 5 }, () => Math.floor(random() * 5));
    v[0] = 1;
    const total = v.reduce((a, b) => a + b, 0);
    return v.map(w => w / total);
  }
  for (let i = 0; i < 500; i++) {
    const [a, b, c] = [draw(), draw(), draw()];
    const d = jensenShannonDivergence(a, b);
    assert.ok(d >= 0 && d <= Math.LN2);
    assert.equal(d, jensenShannonDivergence(b, a));
    assert.ok(Math.sqrt(d) <= Math.sqrt(jensenShannonDivergence(a, c)) + Math.sqrt(jensenShannonDivergence(b, c)) + 1e-14);
  }
});

test('Rényi includes Hartley, collision and min entropy and the two-sided Shannon limit', () => {
  const p = [0, 0.2, 0.8];
  close(renyiEntropy(p, 0), Math.LN2);
  close(renyiEntropy(p, 2), -Math.log(0.68));
  close(renyiEntropy(p, Infinity), -Math.log(0.8));
  close(renyiEntropy(p, Number.MAX_VALUE), -Math.log(0.8));
  const shannon = shannonEntropy(p);
  assert.equal(renyiEntropy(p, 1), shannon);
  for (const alpha of [1 - Number.EPSILON, 1 + Number.EPSILON, 1 - 1e-11, 1 + 1e-11]) {
    close(renyiEntropy(p, alpha), shannon, 3e-12);
  }
  // The slope at one is -Var(log p)/2; a constant fallback would miss it.
  const h = 1e-6;
  close((renyiEntropy(p, 1 + h) - renyiEntropy(p, 1 - h)) / (2 * h),
    -0.5 * 0.2 * 0.8 * Math.log(4) ** 2, 1e-9);
});

test('Rényi entropy is nonincreasing in order, including sparse and subnormal masses', () => {
  const random = seededRandom(147);
  const orders = [0, 0.01, 0.5, 0.99, 1 - 1e-10, 1, 1 + 1e-10, 1.01, 2, 32, 1e5, Infinity];
  for (let i = 0; i < 200; i++) {
    const x = random();
    const p = [Number.MIN_VALUE, 0, x, 1 - x];
    const entropies = orders.map(a => renyiEntropy(p, a));
    entropies.slice(1).forEach((v, j) => assert.ok(v <= entropies[j]! + 1e-13));
  }
});

test('continuous uniform entropy is log volume at every order, including negative differential entropy', () => {
  for (const volume of [0.25, 3]) {
    const p = [0.25, 0.75, 0];
    const widths = [volume / 4, 3 * volume / 4, 100];
    close(shannonEntropy(p, widths), Math.log(volume));
    close(crossEntropy(p, p, widths), Math.log(volume));
    for (const alpha of [0, 0.5, 1, 1 + 1e-12, 2, Infinity]) close(renyiEntropy(p, alpha, widths), Math.log(volume));
  }
});

test('continuous integrals survive unequal densities and refinement of the partition', () => {
  const p = [0.5, 0.5], q = [0.25, 0.75], w = [1, 4];
  const refined = [0.5, 0.125, 0.375], reference = [0.25, 0.1875, 0.5625], widths = [1, 1, 3];
  close(shannonEntropy(p, w), Math.log(4));
  close(crossEntropy(p, q, w) - shannonEntropy(p, w), klDivergence(p, q));
  close(crossEntropy(refined, reference, widths), crossEntropy(p, q, w));
  close(jensenShannonDivergence(refined, reference), jensenShannonDivergence(p, q));
  for (const a of [0, 0.4, 1, 1.001, 2, Infinity]) close(renyiEntropy(refined, a, widths), renyiEntropy(p, a, w));
});

test('empirical MI and joint-normalized VI on independence, nesting and bijections', () => {
  const x = ['a', 'a', 'b', 'b'];
  const y = [0, 1, 0, 1];
  const fine = [1, 2, 3, 4];
  assert.equal(mutualInformation(x, y), 0);
  close(mutualInformation(x, fine), Math.LN2);
  close(normalizedVariationOfInformation(x, y), 1);
  close(normalizedVariationOfInformation(x, fine), 0.5);
  assert.equal(normalizedVariationOfInformation(x, [9, 9, 3, 3]), 0);
  for (const f of [mutualInformation, normalizedVariationOfInformation]) {
    assert.equal(f([], []), 0);
    assert.equal(f(['x', 'x'], [1, 1]), 0);
    assert.throws(() => f([], [1]), RangeError);
  }
});

test('normalized VI metric axioms on every triple of partitions of four observations', () => {
  // Restricted growth strings enumerate unlabeled partitions exactly once.
  let partitions = [[0]];
  for (let i = 1; i < 4; i++) {
    partitions = partitions.flatMap(p => Array.from({ length: Math.max(...p) + 2 }, (_, k) => [...p, k]));
  }
  assert.equal(partitions.length, 15);
  const distances = partitions.map(x => partitions.map(y => normalizedVariationOfInformation(x, y)));
  distances.forEach((row, i) => row.forEach((d, j) => {
    assert.equal(d === 0, i === j);
    close(d, distances[j]![i]!);
    assert.ok(d >= 0 && d <= 1);
    distances.forEach((via, k) => assert.ok(d <= row[k]! + via[j]! + 1e-14));
  }));
});

test('invalid PMFs, widths, support dimensions and orders fail explicitly', () => {
  for (const p of [[], [0, 0], [-1, 2], [0.5], [NaN], [Infinity]]) assert.throws(() => shannonEntropy(p), RangeError);
  for (const widths of [[0], [-1], [Infinity], []]) assert.throws(() => renyiEntropy([1], 2, widths), RangeError);
  for (const a of [NaN, -1]) assert.throws(() => renyiEntropy([1], a), RangeError);
  assert.throws(() => klDivergence([1], [0, 1]), RangeError);
});
