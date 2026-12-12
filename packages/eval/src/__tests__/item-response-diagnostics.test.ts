import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  itemResponseDiagnostics as diagnose, mantelHaenszelDIF as dif, type ModelGroup,
} from '../item-response-diagnostics.js';

function close(actual: number | null, expected: number) {
  assert.ok(actual !== null && Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`);
}

const binary = [[0, 0], [1, 0], [1, 1]];

test('perfectly parallel binary items have unit reliability and unbounded separation', () => {
  const result = diagnose([[0, 0], [1, 1], [1, 1]]);
  assert.equal(result.alpha, 1);
  assert.equal(result.fRatio, Infinity);
  assert.equal(result.snr, Infinity);
  assert.equal(result.pairwiseStandardError, 0);
});

test('KR-20 uses consistent population variances for binary scores', () => {
  // Both p*q = 2/9 and Var(total) = 2/3.
  close(diagnose(binary).alpha, 2 * (1 - (4 / 9) / (2 / 3)));
});

test('corrected correlation excludes the item even for a two-item scale', () => {
  for (const item of diagnose(binary).items) {
    close(item.rIt, 0.5);
    assert.equal(item.alphaIfDeleted, null);
    assert.equal(item.improvesAlpha, false);
  }
});

test('two-way ANOVA removes item difficulty and scales pairwise errors', () => {
  const result = diagnose(binary);
  close(result.msModels, 0.5);
  close(result.msError, 1 / 6);
  close(result.fRatio, 3);
  close(result.snr, 2);
  close(result.pairwiseStandardError, Math.sqrt(1 / 6));
});

test('bounded continuous items retain their different scales', () => {
  const result = diagnose([[0, 0], [0.5, 0.25], [1, 0.5]]);
  close(result.alpha, 8 / 9);
  close(result.items[0]!.rIt, 1);
  close(result.items[1]!.p, 0.25);
});

test('only deletion of the inverted item improves reliability', () => {
  const result = diagnose([0, 1, 0, 1].map(x => [x, x, x, 1 - x]));
  close(result.alpha, 0);
  assert.deepEqual(result.items.map(x => x.improvesAlpha), [false, false, false, true]);
  const bad = result.items[3]!;
  assert.ok(bad.rIt! < -0.5 && bad.negativeDiscrimination);
  close(bad.alphaIfDeleted, 1);
  for (const good of result.items.slice(0, 3)) {
    assert.ok(good.rIt! > 0.5 && !good.negativeDiscrimination);
    close(good.alphaIfDeleted, -3);
  }
});

test('negative reliability is retained while estimated signal is bounded below', () => {
  const result = diagnose([[1, 0], [0, 1], [0, 0]]);
  close(result.alpha, -2);
  assert.equal(result.snr, 0);
});

test('floor and ceiling include their exact cutoffs', () => {
  const { items } = diagnose(Array.from({ length: 50 }, (_, i) =>
    [Number(i < 1), Number(i < 2), Number(i < 48), Number(i < 49)]));
  assert.deepEqual(items.map(x => x.floor), [true, false, false, false]);
  assert.deepEqual(items.map(x => x.ceiling), [false, false, false, true]);
});

test('constant columns and invariant totals have undefined coefficients', () => {
  const result = diagnose(Array(4).fill([0, 1, 1]));
  assert.equal(result.alpha, null);
  assert.equal(result.fRatio, null);
  assert.equal(result.snr, null);
  assert.ok(result.items.every(x => x.rIt === null && x.alphaIfDeleted === null));
  const inverted = diagnose([[0, 1], [1, 0], [0, 1]]);
  assert.equal(inverted.alpha, null);
  close(inverted.items[0]!.rIt, -1);
  assert.equal(inverted.fRatio, 0);
});

// Each table is [reference pass, reference fail, focal pass, focal fail].
// Complementary items hold total ability fixed while item 2 is balanced.
function matched(...tables: [number, number, number, number][]) {
  const scores: number[][] = [];
  const groups: ModelGroup[] = [];
  tables.forEach((cells, bin) => {
    cells.forEach((count, cell) => {
      for (let i = 0; i < count; i++) {
        const x = 1 - cell % 2;
        scores.push([x, 1 - x, i % 2, 1 - i % 2, bin]);
        groups.push(cell < 2 ? 'reference' : 'focal');
      }
    });
  });
  return { scores, groups };
}

test('strong focal advantage at equal total ability earns C while a fair item earns A', () => {
  const { scores, groups } = matched([10, 90, 90, 10]);
  const [leaked, reverse, fair] = dif(scores, groups);
  close(leaked!.alphaMH, 1 / 81);
  close(leaked!.deltaMH, 2.35 * Math.log(81));
  assert.ok(leaked!.chiSquare! > 10);
  assert.equal(leaked!.category, 'C');
  close(reverse!.alphaMH, 81);
  close(reverse!.deltaMH, -leaked!.deltaMH!);
  assert.equal(reverse!.category, 'C');
  assert.equal(fair!.category, 'A');
  assert.equal(fair!.chiSquare, 0);
  assert.equal(fair!.alphaMH, 1);
});

test('unequal strata pool weighted cross-products and correct continuity once', () => {
  const { scores, groups } = matched([6, 4, 2, 8], [12, 8, 8, 12]);
  const item = dif(scores, groups)[0]!;
  assert.equal(item.informativeStrata, 2);
  close(item.alphaMH, (48 / 20 + 144 / 40) / (8 / 20 + 64 / 40));
  close(item.chiSquare, 3.5 ** 2 / (24 / 19 + 100 / 39));
  const pooled = dif(scores, groups, scores.map(() => 0))[0]!;
  close(pooled.alphaMH, 18 * 20 / (12 * 10));
});

test('significant moderate delta earns B', () => {
  const { scores, groups } = matched([220, 280, 280, 220]);
  assert.equal(dif(scores, groups)[0]!.category, 'B');
});

test('large but imprecise delta does not earn C', () => {
  const { scores, groups } = matched([24, 36, 36, 24]);
  assert.equal(dif(scores, groups)[0]!.category, 'B');
});

test('sparse nonsignificant differences earn A despite a large odds ratio', () => {
  const { scores, groups } = matched([1, 3, 3, 1]);
  assert.equal(dif(scores, groups)[0]!.category, 'A');
});

test('complete separation preserves zero and infinite odds without pseudocounts', () => {
  const { scores, groups } = matched([0, 40, 40, 0]);
  const [first, second] = dif(scores, groups);
  assert.equal(first!.alphaMH, 0);
  assert.equal(first!.deltaMH, Infinity);
  assert.equal(first!.category, 'C');
  assert.equal(second!.alphaMH, Infinity);
  assert.equal(second!.deltaMH, -Infinity);
});

test('unmatched and invariant strata provide no evidence of fairness', () => {
  const groups = ['reference', 'reference', 'focal'] as const;
  for (const item of dif(binary, groups)) {
    assert.equal(item.informativeStrata, 0);
    assert.equal(item.category, null);
    assert.equal(item.chiSquare, null);
    assert.equal(item.alphaMH, null);
  }
  assert.equal(dif(Array(3).fill([1, 0]), groups)[0]!.category, null);
});

for (const [label, scores] of Object.entries({
  ragged: [[0, 1], [1], [1, 0]],
  'too few models': binary.slice(1),
  'too few items': [[0], [1], [1]],
  missing: [[0, 1], Array(2), [1, 1]],
  ...Object.fromEntries([NaN, Infinity, -Infinity, -0.1, 1.1].map(x => [String(x), [...binary, [x, 0]]])),
})) {
  test(`rejects invalid scores: ${label}`, () => {
    assert.throws(() => diagnose(scores), RangeError);
    assert.throws(() => dif(scores, scores.map((_, i) => i ? 'reference' : 'focal')), RangeError);
  });
}

test('DIF rejects nonbinary scores, invalid groups and missing or nonfinite bins', () => {
  const groups = ['reference', 'reference', 'focal'] as const;
  assert.throws(() => dif([[0.5, 1], ...binary.slice(1)], groups), /binary/);
  assert.throws(() => dif(binary, groups.slice(1)), /per model/);
  assert.throws(() => dif(binary, ['reference', 'reference', 'reference']), /both/);
  assert.throws(() => dif(binary, ['reference', 'focal', 'x' as ModelGroup]), /group/);
  assert.throws(() => dif(binary, groups, [1]), /per model/);
  assert.throws(() => dif(binary, groups, [1, 1, NaN]), /finite/);
});

test('decimal subtraction cannot manufacture variance in a constant remainder', () => {
  const result = diagnose([0.1, 0.2, 0.3].map(x => [x, 0.2, 0.3]));
  assert.equal(result.alpha, 0);
  assert.equal(result.items[0]!.alphaIfDeleted, null);
  assert.ok(result.items.every(x => x.rIt === null && !x.improvesAlpha));
});

test('three parallel decimal columns have zero residual variance', () => {
  const result = diagnose([0.1, 0.2, 0.3].map(x => [x, x, x]));
  assert.equal(result.alpha, 1);
  assert.equal(result.msError, 0);
  assert.equal(result.snr, Infinity);
  assert.ok(result.items.every(x => !x.improvesAlpha));
});
