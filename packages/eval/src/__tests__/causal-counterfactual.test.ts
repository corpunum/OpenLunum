import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  estimateShapley, exactShapley, leaveOneOut, leavePairOut, minimalSufficientContext,
  shapleyInteraction, type CoalitionValue,
} from '../causal-counterfactual.js';
import { seededRandom } from '../seeded-random.js';

function close(actual: number, expected: number, tolerance = 1e-12) {
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} != ${expected}`);
}

const voting = (m: number) => Number([1, 2, 4].filter(bit => m & bit).length >= 2);
const synergy = (m: number) => 2 + (m & 1) + 3 * Number((m & 3) === 3);
const duplicate = (m: number) => Number(Boolean(m & 3));
const options = { blocks: 12, seed: 42 };

test('majority voting has equal power and one dummy', () => {
  const result = exactShapley(4, voting);
  assert.deepEqual(result.symmetricPairs, [[0, 1], [0, 2], [1, 2]]);
  assert.deepEqual(result.dummies, [3]);
  assert.deepEqual(result.axioms, { efficiency: true, symmetry: true, dummy: true, additivity: null });
  result.phi.slice(0, 3).forEach(x => close(x, 1 / 3));
  assert.equal(result.phi[3], 0);
});

test('weighted synergy splits only the joint reward and excludes baseline', () => {
  const result = exactShapley(3, synergy);
  assert.equal(result.gain, 4);
  assert.ok(result.efficiencyError < 1e-12);
  assert.deepEqual(result.symmetricPairs, []);
  result.phi.forEach((x, i) => close(x, [2.5, 1.5, 0][i]!));
});

test('redundant chunks split credit despite zero leave-one-out loss', () => {
  const result = exactShapley(3, duplicate);
  assert.deepEqual(result.phi, [0.5, 0.5, 0]);
  assert.deepEqual(result.dummies, [2]);
  assert.deepEqual(leaveOneOut(3, duplicate), [0, 0, 0]);
});

test('additivity compares the actual combined game, including negative contributions', () => {
  const w = (m: number) => -duplicate(m);
  assert.equal(exactShapley(3, synergy, w).axioms.additivity, true);
  const sum = exactShapley(3, m => synergy(m) + w(m));
  sum.phi.forEach((x, i) => close(x, [2, 1, 0][i]!));
});

test('12 chunks visit every mask exactly once and split unanimity', () => {
  const visited = new Set<number>();
  const result = exactShapley(12, m => {
    assert.ok(!visited.has(m));
    visited.add(m);
    return Number(m === 4095);
  });
  assert.equal(visited.size, 4096);
  result.phi.forEach(x => close(x, 1 / 12));
});

test('joint removal and Shapley interactions distinguish synergy and duplicates', () => {
  assert.deepEqual(leaveOneOut(3, synergy), [4, 3, 0]);
  assert.deepEqual(leavePairOut(3, synergy, 0, 1), { loss: 4, interaction: 3 });
  assert.equal(shapleyInteraction(3, synergy, 1, 0), 3);
  assert.equal(shapleyInteraction(3, duplicate, 0, 1), -1);
  assert.equal(shapleyInteraction(3, synergy, 0, 2), 0);
});

test('three-way interaction depends on predecessor size, unlike full-context removal', () => {
  const all = (m: number) => Number(m === 7);
  assert.equal(leavePairOut(3, all, 0, 1).interaction, 1);
  close(shapleyInteraction(3, all, 0, 1), 0.5);
  close(shapleyInteraction(3, voting, 0, 1), 0);
});

test('minimum cardinality handles nonmonotone scores, threshold equality and ties', () => {
  const v = (m: number) => [0, 0, 0, 10, 9, 0, 0, 10][m]!;
  assert.deepEqual(minimalSufficientContext(3, v, 0.1), { mask: 4, size: 1, score: 9 });
  assert.equal(minimalSufficientContext(3, v, 0)?.mask, 3);
  assert.equal(minimalSufficientContext(3, duplicate, 0)?.mask, 1);
  assert.equal(minimalSufficientContext(3, v, 1)?.mask, 0);
  assert.equal(minimalSufficientContext(2, () => -1, 0.1), null);
});

test('each position is represented in both directions in every block', () => {
  const masks: number[] = [];
  estimateShapley(13, m => { masks.push(m); return 0; }, { blocks: 2, seed: 0 });
  assert.deepEqual(masks.splice(0, 2), [0, 8191]);
  assert.equal(masks.length, 2 * 13 * 24);
  for (let b = 0; b < 2; b++) {
    const first = new Set<number>(), last = new Set<number>();
    for (let r = 0; r < 13; r++) {
      const path = masks.splice(0, 24);
      first.add(path[0]!);
      last.add(path[23]!);
      for (let k = 0; k < 24; k += 2) assert.equal(path[k]! + path[k + 1]!, 8191);
    }
    assert.equal(first.size, 13);
    assert.equal(last.size, 13);
  }
});

test('safe integer masks preserve the highest chunk and low bits together', () => {
  const v = (m: number) => Number(m >= 2 ** 52 && m % 2 === 1);
  const result = estimateShapley(53, v, options);
  close(result.phi[52]!, 0.5);
  close(result.phi[0]!, 0.5);
  assert.equal(result.standardErrors[52], 0);
  assert.equal(leaveOneOut(53, v)[52], 1);
});

test('finite-sample correction counts blocks, including at zero empirical variance', () => {
  const result = estimateShapley(2, () => 0, {
    blocks: 100, seed: 1, alpha: 0.1, scoreRange: [-1, 2],
  });
  const radius = 7 * 6 * Math.log(40) / (3 * 99);
  assert.deepEqual(result.standardErrors, [0, 0]);
  close(result.intervals[0]!.lower, -radius);
  close(result.intervals[0]!.upper, radius);
});

// A pair plus a nonzero third-order term leaves residual sampling noise.
const mixed = (m: number) => 0.7 * Number((m & 3) === 3) + 0.3 * Number((m & 28) === 28);

function plain(n: number, v: CoalitionValue, paths: number, seed: number) {
  const random = seededRandom(seed);
  const phi = Array<number>(n).fill(0);
  const order = Array.from({ length: n }, (_, i) => i);
  for (let p = 0; p < paths; p++) {
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [order[i], order[j]] = [order[j]!, order[i]!];
    }
    let mask = 0;
    for (const i of order) {
      const next = mask | (1 << i);
      phi[i] = phi[i]! + (v(next) - v(mask)) / paths;
      mask = next;
    }
  }
  return phi;
}

function totalVariance(runs: number[][]) {
  return runs[0]!.reduce((sum, _, i) => {
    const mean = runs.reduce((a, run) => a + run[i]!, 0) / runs.length;
    return sum + runs.reduce((a, run) => a + (run[i]! - mean) ** 2, 0) / (runs.length - 1);
  }, 0);
}

test('n=10 repeated seeds cover exact values and reduce variance at equal path budgets', () => {
  const exact = exactShapley(10, mixed).phi;
  const blocks = 256, trials = 64;
  const paired: number[][] = [], independent: number[][] = [];
  let covered = 0;
  for (let seed = 0; seed < trials; seed++) {
    const result = estimateShapley(10, mixed, { blocks, seed });
    if (result.intervals.every(({ lower, upper }, i) => lower <= exact[i]! && exact[i]! <= upper)) covered++;
    assert.ok(result.standardErrors[2]! > 0);
    close(result.phi.reduce((a, b) => a + b), 1);
    paired.push(result.phi);
    independent.push(plain(10, mixed, 2 * 10 * blocks, seed));
  }
  assert.ok(covered / trials >= 0.95);
  assert.ok(totalVariance(paired) < totalVariance(independent));
  exact.forEach((x, i) => close(paired.reduce((sum, run) => sum + run[i]!, 0) / trials, x, 0.002));
});

test('repeatable sampling and narrower intervals with more blocks', () => {
  const small = estimateShapley(10, mixed, options);
  assert.deepEqual(estimateShapley(10, mixed, options), small);
  const large = estimateShapley(10, mixed, { ...options, blocks: 1024 });
  assert.ok(large.standardErrors[2]! < small.standardErrors[2]!);
  assert.ok(large.intervals[2]!.upper < small.intervals[2]!.upper);
});

test('invalid game sizes, indices and tolerances fail closed', () => {
  for (const n of [0, -1, 1.5, 17, NaN]) {
    assert.throws(() => exactShapley(n, voting), RangeError);
    assert.throws(() => minimalSufficientContext(n, voting, 0), RangeError);
    assert.throws(() => shapleyInteraction(n, voting, 0, 1), RangeError);
  }
  for (const i of [-1, 0, 0.5, 3]) assert.throws(() => leavePairOut(3, voting, i, 0), RangeError);
  for (const eps of [-1, 1.1, NaN]) assert.throws(() => minimalSufficientContext(3, voting, eps), RangeError);
  for (const n of [0, 54]) assert.throws(() => estimateShapley(n, voting, options), RangeError);
});

test('invalid sampling inputs fail closed', () => {
  for (const alpha of [0, 1, -0.1, 1.1, NaN, Infinity]) {
    assert.throws(() => estimateShapley(3, voting, { ...options, alpha }), /alpha/);
  }
  for (const blocks of [1, 2.5, Infinity]) {
    assert.throws(() => estimateShapley(3, voting, { ...options, blocks }), /blocks/);
  }
  assert.throws(() => estimateShapley(3, voting, { ...options, seed: -1 }), /seed/);
  assert.throws(() => estimateShapley(3, voting, { ...options, scoreRange: [1, 0] }), RangeError);
  assert.throws(() => estimateShapley(3, synergy, options), /outside/);
});

test('nonfinite scores are rejected on interior coalitions too', () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    const v = (m: number) => m === 0 || m === 7 ? 0 : bad;
    assert.throws(() => exactShapley(3, v), /finite/);
    assert.throws(() => exactShapley(3, voting, v), /finite/);
    assert.throws(() => estimateShapley(3, v, options), /finite/);
    assert.throws(() => leaveOneOut(3, v), /finite/);
    assert.throws(() => leavePairOut(3, v, 0, 1), /finite/);
    assert.throws(() => shapleyInteraction(3, v, 0, 1), /finite/);
    assert.throws(() => minimalSufficientContext(3, v, 0), /finite/);
  }
});
