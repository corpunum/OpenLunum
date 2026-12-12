import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  conformalCoverageCertificate as certificate, splitConformalQuantile as quantile, empiricalCoverage,
  nonconformityScores as scores, fitSplitConformal as split, fitMondrianConformal as mondrian,
  predictConformalSets as predict, evaluateConformal as evaluate, splitConformalRegression as symmetric,
  conformalizedQuantileRegression as cqr, maximumMeanDiscrepancy as mmd, energyDistance as energy,
  populationStabilityIndex as psi, detectDistributionShift as detect,
  fitTemperatureScaling as temperature, applyTemperatureScaling as scale,
  fitPlattScaling as platt, applyPlattScaling as applyPlatt, fitIsotonicCalibration as isotonic,
  applyIsotonicCalibration as applyIsotonic, computeCalibrationDiagnostics as diagnostics,
} from '../conformal-ood-verifier.js';

function close(actual: number, expected: number, tolerance = 1e-12) {
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} != ${expected}`);
}

function sequence(n: number) {
  return Array.from({ length: n }, (_, i) => i);
}

test('split quantile uses the augmented one-based rank without interpolation or mutation', () => {
  const values = [3, 5, 1, 4, 2];
  assert.equal(quantile(values, 0.4), 4);
  assert.equal(quantile(values, 0.5), 3);
  assert.equal(quantile(sequence(99).map(i => i + 1), 0.7), 30);
  assert.deepEqual(values, [3, 5, 1, 4, 2]);
  assert.equal(quantile([1], 0.5), 1);
});

test('insufficient calibration returns an unbounded threshold and the full label set', () => {
  assert.equal(quantile([1, 2, 3], 0.1), Infinity);
  const model = split([[1, 0]], [0], { alpha: 0.1 });
  assert.deepEqual(predict(model, [[0, 1]]), [[0, 1]]);
  assert.equal(model.certificate.coverageWithoutTies, 1);
});

test('exhausting all held-out ranks realizes the tie-free split coverage certificate exactly', () => {
  const rows = sequence(20).map(i => [(i + 1) / 21, (20 - i) / 21]);
  for (const alpha of [0.01, 0.1, 0.22, 0.5, 0.93]) {
    const bound = certificate(19, alpha);
    const hits = rows.filter((row, i) => {
      const train = rows.filter((_, j) => i !== j);
      return predict(split(train, train.map(() => 0), { alpha }), [row])[0]!.includes(0);
    }).length;
    assert.equal(hits, bound.rank);
    assert.equal(hits / 20, bound.coverageWithoutTies);
    assert.ok(hits / 20 >= bound.lowerBound && hits / 20 < bound.upperExclusiveWithoutTies);
  }
});

test('inclusive tied scores can cover more than the distinct-rank upper bound', () => {
  const rows = sequence(10).map(() => [0.5, 0.5]);
  const model = split(rows, sequence(10).map(i => i % 2), { alpha: 0.4 });
  const result = evaluate(model, rows, rows.map(() => 0));
  assert.ok(result.coverage > model.certificate.upperExclusiveWithoutTies);
  assert.equal(result.coverage, 1);
});

test('Clopper–Pearson limits agree with exact tails at zero, half and all successes', () => {
  const none = empiricalCoverage(0, 10), all = empiricalCoverage(10, 10);
  assert.equal(none.lower, 0);
  assert.equal(all.upper, 1);
  close(none.upper, 1 - 0.025 ** 0.1);
  close(all.lower, 0.025 ** 0.1);
  const half = empiricalCoverage(1, 2);
  close(half.lower, 1 - Math.sqrt(0.975));
  close(half.upper, Math.sqrt(0.975));
});

test('probability, APS and RAPS use original class indices and one-based rank penalties', () => {
  const p = [0.125, 0.625, 0.25];
  assert.deepEqual(scores(p), [0.875, 0.375, 0.75]);
  assert.deepEqual(scores(p, { score: 'aps' }), [1, 0.625, 0.875]);
  assert.deepEqual(scores(p, { score: 'raps', kReg: 1, lambda: 0.125 }), [1.25, 0.625, 1]);
  assert.deepEqual(scores(p, { score: 'raps', lambda: 0 }), scores(p, { score: 'aps' }));
});

test('seeded APS randomly orders ties and uses the same mass fraction across a row', () => {
  const p = [0.25, 0.25, 0.25, 0.25];
  const options = { score: 'aps', randomized: true, seed: 12 } as const;
  const a = scores(p, options);
  assert.deepEqual(a, scores(p, options));
  assert.notDeepEqual(a, scores(p, { ...options, seed: 13 }));
  const sorted = [...a].sort((x, y) => x - y);
  assert.notDeepEqual(a, sorted);
  assert.ok(sorted[0]! > 0 && sorted[0]! < 0.25);
  sorted.forEach((s, i) => close(s - sorted[0]!, i * 0.25));
  assert.deepEqual(scores(p, { score: 'aps' }), [0.25, 0.5, 0.75, 1]);
});

test('randomized conformal fitting and prediction are replayable without resetting U per row', () => {
  const rows = sequence(32).map(() => [0.5, 0.5]);
  const labels = rows.map(() => 0);
  const options = { alpha: 0.5, score: 'raps', randomized: true, seed: 44, lambda: 0.1 } as const;
  const model = split(rows, labels, options);
  assert.deepEqual(model, split(rows, labels, options));
  const sets = predict(model, rows);
  assert.deepEqual(sets, predict(model, rows));
  assert.ok(new Set(sets.map(set => set.join())).size > 1);
});

test('RAPS shrinks diffuse tails at equal calibration rank while retaining the true class', () => {
  const cal = sequence(9).map(() => [0.875, 0.0625, 0.03125, 0.03125]);
  const evalRows = [[0.4, 0.3, 0.15, 0.15]];
  const aps = split(cal, cal.map(() => 0), { alpha: 0.1, score: 'aps' });
  const raps = split(cal, cal.map(() => 0), { alpha: 0.1, score: 'raps', lambda: 0.2, kReg: 1 });
  assert.equal(aps.qHat, raps.qHat);
  assert.deepEqual(predict(aps, evalRows), [[0, 1, 2]]);
  assert.deepEqual(predict(raps, evalRows), [[0]]);
});

test('marginal coverage hides a rare-class failure while Mondrian covers both strata', () => {
  const labels = sequence(200).map(i => Number(i >= 190));
  const rows = labels.map(y => y ? [0.8, 0.2] : [0.95, 0.05]);
  const heldOut = [[0.96, 0.04], [0.78, 0.22]];
  const marginal = split(rows, labels, { alpha: 0.1 });
  const missed = evaluate(marginal, [...sequence(19).map(() => heldOut[0]!), heldOut[1]!], sequence(20).map(i => +(i === 19)));
  assert.equal(missed.coverage, 0.95);
  assert.equal(missed.perClass[1]!.coverage, 0);
  assert.equal(missed.worstClassCoverageGap, 0.9);
  const model = mondrian(rows, labels, { alpha: 0.1 });
  assert.deepEqual(model.perClass.map(c => c.certificate.n), [190, 10]);
  close(model.qHat[0]!, 0.05);
  close(model.qHat[1]!, 0.8);
  const result = evaluate(model, heldOut, [0, 1]);
  assert.ok(result.perClass.every(c => c!.coverage >= 0.9));
  assert.equal(result.worstClassCoverageGap, 0);
});

test('an absent Mondrian calibration stratum is included and unobserved evaluation metrics are null', () => {
  const model = mondrian([[1, 0], [1, 0]], [0, 0], { alpha: 0.5 });
  assert.deepEqual(model.qHat, [0, Infinity]);
  const result = evaluate(model, [[0.9, 0.1]], [1]);
  assert.deepEqual(result.sets, [[1]]);
  assert.equal(result.perClass[0], null);
  assert.equal(result.perClass[1]!.coverage, 1);
});

test('empty sets and singletons both contribute to efficiency and the coverage denominator', () => {
  const model = split([[0.8, 0.2]], [0], { alpha: 0.5 });
  const result = evaluate(model, [[0.5, 0.5], [0.1, 0.9]], [0, 1]);
  assert.deepEqual(result.sets, [[], [1]]);
  for (const x of [result.emptySetRate, result.singletonRate, result.averageSetSize, result.coverage]) close(x, 0.5);
});

test('symmetric regression uses absolute residuals and includes both endpoints', () => {
  const result = symmetric([0, 0, 0, 0], [2, -3, 1, -4], [-1, 1], 0.4);
  assert.equal(result.qHat, 3);
  assert.deepEqual(result.intervals, [{ lower: -4, upper: 2 }, { lower: -2, upper: 4 }]);
  assert.equal(result.certificate.rank, 3);
  assert.deepEqual(symmetric([0], [2], [4], 0.1).intervals, [{ lower: -Infinity, upper: Infinity }]);
});

test('CQR supports negative signed scores, expansion and empty corrected intervals', () => {
  const band = { lower: 0, upper: 10 };
  const narrow = { lower: 3, upper: 4 };
  const shrink = cqr([band, band, band], [2, 3, 4], [band, narrow], 0.5);
  assert.equal(shrink.qHat, -3);
  assert.deepEqual(shrink.intervals, [{ lower: 3, upper: 7 }, { lower: 6, upper: 1 }]);
  assert.deepEqual(cqr([band, band], [-2, 11], [narrow], 0.4).intervals, [{ lower: 1, upper: 6 }]);
});

test('CQR and symmetric regression have exact leave-one-out coverage on distinct residuals', () => {
  const ys = sequence(10).map(i => i + 2);
  const band = { lower: -2, upper: 1 };
  for (const useCqr of [true, false]) {
    const hits = ys.filter((y, i) => {
      const labels = ys.filter((_, j) => j !== i);
      const result = useCqr ? cqr(labels.map(() => band), labels, [band], 0.2)
        : symmetric(labels.map(() => 0), labels, [0], 0.2);
      const interval = result.intervals[0]!;
      return y >= interval.lower && y <= interval.upper;
    });
    assert.equal(hits.length, 8);
  }
});

test('conformal validation rejects invalid levels, counts, labels and score controls', () => {
  for (const alpha of [NaN, 0, 1, Infinity, -1]) assert.throws(() => quantile([1], alpha), RangeError);
  assert.throws(() => quantile([], 0.1), RangeError);
  assert.throws(() => quantile([NaN], 0.01), RangeError);
  assert.throws(() => empiricalCoverage(4, 3), RangeError);
  assert.throws(() => empiricalCoverage(0, 0), RangeError);
  assert.throws(() => split([[0, 1]], [2], { alpha: 0.1 }), RangeError);
  assert.throws(() => mondrian([[0, 1]], [], { alpha: 0.1 }), RangeError);
  for (const options of [{ lambda: -1 }, { kReg: 0 }, { kReg: 1.5 }, { seed: -1 }]) {
    assert.throws(() => scores([0, 1], options), RangeError);
  }
});

test('conformal validation checks simplexes, dimensions, finite residuals and quantile order', () => {
  for (const p of [[], [1], [1, 0.1], [-0.1, 1.1], [0, NaN], [Infinity, 0]]) {
    assert.throws(() => scores(p), RangeError);
  }
  const model = split([[0, 1]], [1], { alpha: 0.1 });
  assert.throws(() => predict(model, [[0, 0, 1]]), RangeError);
  assert.throws(() => symmetric([0], [Infinity], [1], 0.1), RangeError);
  assert.throws(() => cqr([{ lower: 2, upper: 1 }], [1], [{ lower: 0, upper: 1 }], 0.2), RangeError);
});

const permutation = { seed: 82, numPermutations: 199 };
const centered = sequence(24).map(i => [i % 2 ? 1 : -1]);
const displaced = centered.map(([x]) => [x! + 8]);

test('MMD² matches hand-counted off-diagonal U and full V sums with unequal sample sizes', () => {
  const result = mmd([[0], [1]], [[0], [0], [1]], { ...permutation, bandwidth: 1 });
  const k = Math.exp(-0.5);
  close(result.unbiased, 2 * (k - 1) / 3);
  close(result.biased, (1 - k) / 18);
  assert.equal(result.observed, result.unbiased);
});

test('identical empirical samples have zero V, possibly negative U, and a high p-value', () => {
  const sample = [[0], [1], [2], [3]];
  const result = mmd(sample, sample, permutation);
  close(result.biased, 0);
  assert.ok(result.unbiased < 0);
  assert.equal(result.pValue, 1);
  const constant = mmd([[2], [2]], [[2], [2]], permutation);
  assert.equal(constant.unbiased, 0);
  assert.equal(constant.pValue, 1);
  assert.ok(constant.bandwidth > 0);
});

test('pooled median and multi-scale RBF average match separate bandwidths', () => {
  const x = [[0], [1]], y = [[3], [6]];
  // Six distances are 1, 2, 3, 3, 5, 6.
  const mixed = mmd(x, y, { ...permutation, scales: [0.5, 2], statistic: 'biased' });
  assert.equal(mixed.bandwidth, 3);
  assert.deepEqual(mixed.bandwidths, [1.5, 6]);
  const a = mmd(x, y, { ...permutation, bandwidth: 1.5 });
  const b = mmd(x, y, { ...permutation, bandwidth: 6 });
  close(mixed.biased, (a.biased + b.biased) / 2);
  close(mixed.unbiased, (a.unbiased + b.unbiased) / 2);
  assert.equal(mixed.observed, mixed.biased);
});

test('MMD detects a mean shift and retains the plus-one permutation floor', () => {
  const result = mmd(centered, displaced, permutation);
  assert.ok(result.unbiased > 0 && result.biased > 0);
  assert.equal(result.pValue, 1 / 200);
  assert.equal(result.shifted, true);
});

test('MMD detects a variance change at fixed mean and reproduces shuffles', () => {
  const spread = centered.map(([x]) => [x! * 7]);
  const result = mmd(centered, spread, permutation);
  assert.ok(result.unbiased > 0 && result.pValue < 0.05);
  const x = [[0], [1], [4]], y = [[2], [5], [6]];
  const a = mmd(x, y, permutation);
  assert.deepEqual(a, mmd(x, y, permutation));
  assert.ok(a.exceedances > 0 && a.exceedances < 199);
  assert.equal(a.pValue, (a.exceedances + 1) / 200);
});

test('PSI uses closed upper cuts and renormalized additive share smoothing', () => {
  const result = psi([-2, 0, 1, 2], [-2, 0, 0, 5], { edges: [0], epsilon: 0.125 });
  assert.equal(result.bins.length, 2);
  const [a, b] = result.bins;
  close(a!.referenceShare, 0.5);
  close(a!.candidateShare, 0.7);
  close(b!.candidateShare, 0.3);
  close(a!.contribution, 0.2 * Math.log(1.4));
  close(b!.contribution, -0.2 * Math.log(0.6));
  close(result.psi, 0.2 * Math.log(7 / 3));
  assert.equal(result.severity, 'moderate');
});

test('reference quantile PSI collapses duplicate edges and reports zero on identical shares', () => {
  const x = [0, 0, 0, 0, 1, 1];
  const result = psi(x, [...x, ...x], { numBins: 4 });
  assert.deepEqual(result.edges, [0, 0.75]);
  assert.equal(result.psi, 0);
  assert.equal(result.severity, 'stable');
  assert.deepEqual(psi([0, 1, 2, 3], [200], { numBins: 2 }).edges, [1.5]);
});

test('PSI remains finite under disjoint support and flags significant drift', () => {
  const result = psi([0, 0, 0], [10, 11], { edges: [1, 5] });
  assert.ok(Number.isFinite(result.psi) && result.psi >= 0.25);
  assert.equal(result.severity, 'significant');
  assert.equal(result.bins[1]!.contribution, 0);
  close(result.bins.reduce((s, bin) => s + bin.referenceShare, 0), 1);
  for (const atom of [0, -1, 12]) {
    const ref = [atom, atom, atom];
    assert.equal(psi(ref, ref).psi, 0);
    assert.equal(psi(ref, [atom - 1]).severity, 'significant');
    assert.equal(psi(ref, [atom + 1]).severity, 'significant');
  }
});

test('energy V distance matches an analytic example, is symmetric and normalizes to [0,1]', () => {
  const x = [[0], [2]], y = [[3], [3], [3]];
  const a = energy(x, y, permutation), b = energy(y, x, permutation);
  close(a.distance, 3);
  close(a.normalized, 0.75);
  close(a.distance, b.distance);
  close(a.normalized, b.normalized);
  const point = energy([[0, 0]], [[3, 4]], permutation);
  assert.equal(point.distance, 10);
  assert.equal(point.normalized, 1);
});

test('energy is zero for coincident or reordered empirical distributions', () => {
  for (const x of [[[0], [0]], [[0, 3], [4, 0], [5, 6]]]) {
    const result = energy(x, [...x].reverse(), permutation);
    close(result.distance, 0);
    close(result.normalized, 0);
    assert.equal(result.pValue, 1);
    assert.equal(result.shifted, false);
  }
});

test('energy permutation detects separated clouds deterministically', () => {
  const result = energy(centered, displaced, permutation);
  assert.deepEqual(energy(centered, displaced, permutation), result);
  assert.ok(result.distance > 0 && result.normalized > 0 && result.normalized <= 1);
  assert.equal(result.pValue, 0.005);
  assert.equal(result.shifted, true);
});

test('Holm verifier localizes drift, corrects both p-values and reports a structured verdict', () => {
  const x = centered.map(([v]) => [0, v!]), y = displaced.map(([v]) => [0, v!]);
  const result = detect(x, y, permutation);
  assert.equal(result.correction, 'holm');
  assert.equal(result.verdict, 'shift-detected');
  assert.equal(result.shifted, true);
  assert.equal(result.mmd.adjustedPValue, 0.01);
  assert.equal(result.energy.adjustedPValue, 0.01);
  assert.ok(result.mmd.rejected && result.energy.rejected);
  assert.equal(result.psi.perFeature[0]!.psi, 0);
  assert.equal(result.psi.perFeature[1]!.psi, result.psi.max);
  assert.equal(result.psi.severity, 'significant');
  close(result.psi.mean, result.psi.max / 2);
});

test('Holm step-down monotonicity and Bonferroni factors hold for unequal p-values', () => {
  const x = [[-1], [0], [0], [1], [2]], y = [[-5], [-4], [2], [4], [6]];
  const holm = detect(x, y, permutation);
  const bonferroni = detect(x, y, { ...permutation, correction: 'bonferroni' });
  const [first, second] = [holm.mmd, holm.energy].sort((a, b) => a.pValue - b.pValue);
  assert.ok(first!.pValue < second!.pValue);
  close(first!.adjustedPValue, Math.min(1, 2 * first!.pValue));
  close(second!.adjustedPValue, Math.max(first!.adjustedPValue, second!.pValue));
  for (const result of [bonferroni.mmd, bonferroni.energy]) {
    close(result.adjustedPValue, Math.min(1, 2 * result.pValue));
  }
});

test('adjusted tests control the verdict even for large PSI or raw rejections', () => {
  const result = detect(centered, displaced, { seed: 1, numPermutations: 19 });
  assert.ok(result.mmd.shifted && !result.mmd.rejected);
  assert.equal(result.psi.severity, 'significant');
  assert.equal(result.verdict, 'no-shift-detected');
  const same = detect(centered, centered, permutation);
  assert.equal(same.shifted, false);
  assert.equal(same.psi.max, 0);
});

test('two-sample checks reject empty or malformed matrices and invalid permutation parameters', () => {
  for (const rows of [[], [[]], [[Infinity]], [[NaN]], [[1, 2]], [[1], [1, 2]]]) {
    assert.throws(() => energy(rows, centered), RangeError);
  }
  assert.throws(() => mmd([[1]], centered), RangeError);
  for (const options of [{ bandwidth: 0 }, { scales: [] }, { scales: [-1] }, { numPermutations: 0 },
    { numPermutations: 0.5 }, { alpha: 1 }, { seed: 2 ** 32 }]) {
    assert.throws(() => mmd(centered, displaced, options), RangeError);
  }
});

test('PSI rejects non-finite data, invalid cuts and nonpositive smoothing', () => {
  assert.throws(() => psi([], [1]), RangeError);
  assert.throws(() => psi([1], [NaN]), RangeError);
  for (const options of [{ edges: [1, 1] }, { edges: [2, 1] }, { edges: [Infinity] }, { edges: [] },
    { epsilon: 0 }, { numBins: 1 }, { edges: [0], numBins: 2 }]) {
    assert.throws(() => psi([1], [2], options), RangeError);
  }
});

const logits = [-1, -1, -1, -1, 1, 1, 1, 1].map(s => 2 * s * Math.log(3));
const outcomes = [0, 0, 0, 1, 0, 1, 1, 1];

test('temperature recovers planted binary T=2 and strictly improves NLL and ECE', () => {
  const fit = temperature(logits, outcomes);
  close(fit.temperature, 2);
  assert.equal(fit.optimum, 'finite');
  assert.ok(fit.gradientResidual < 1e-12);
  const before = diagnostics(scale(logits, 1), outcomes);
  const after = diagnostics(scale(logits, fit), outcomes);
  close(fit.nllBefore, before.nll);
  close(fit.nllAfter, after.nll);
  assert.ok(after.nll < before.nll && after.ece < before.ece);
  close(after.ece, 0);
});

test('multiclass temperature matches planted frequencies and is invariant to row offsets', () => {
  const target = [0.5, 0.3, 0.2];
  const labels = [0, 0, 0, 0, 0, 1, 1, 1, 2, 2];
  const rows = labels.map((_, i) => target.map(p => 3.5 * Math.log(p) + 10 * i));
  const result = temperature(rows, labels);
  close(result.temperature, 3.5);
  assert.ok(result.nllBefore > result.nllAfter && result.gradientResidual < 1e-12);
  for (const row of scale(rows, result.temperature)) {
    row.forEach((p, i) => close(p, target[i]!));
  }
});

test('stable softmax and scale-invariant optimization handle very large logit gaps', () => {
  assert.deepEqual(scale([[1000, -1000, 1000]], 1), [[0.5, 0, 0.5]]);
  const fit = temperature([1e50, 1e50, 1e50, 1e50], [1, 1, 1, 0]);
  close(fit.temperature / 1e50, 1 / Math.log(3));
  close(scale([1e50], fit)[0]!, 0.75);
});

test('temperature reports flat and boundary optima and applies their exact limiting laws', () => {
  const flat = temperature([0, 0], [1, 0]);
  assert.equal(flat.optimum, 'flat');
  assert.equal(flat.temperature, 1);
  const cold = temperature([[1, 1, -2], [1, -1, 0]], [1, 0]);
  assert.equal(cold.optimum, 'zero-limit');
  close(cold.nllAfter, Math.log(2) / 2);
  assert.deepEqual(scale([[1, 1, -2]], cold), [[0.5, 0.5, 0]]);
  const hot = temperature([2, -2], [0, 1]);
  assert.equal(hot.optimum, 'infinite-limit');
  assert.deepEqual(scale([-1, 0, 1], hot), [0.5, 0.5, 0.5]);
});

test('Platt IRLS recovers the shifted logistic map and improves both NLL and Brier', () => {
  const x = logits.map(s => s + 1);
  const fit = platt(x, outcomes);
  close(fit.a, 0.5, 1e-5);
  close(fit.b, -0.5, 1e-5);
  const p = applyPlatt(x, fit);
  assert.ok(p.every((v, i) => i === 0 || p[i - 1]! <= v));
  const before = diagnostics(scale(x, 1), outcomes), after = diagnostics(p, outcomes);
  close(before.nll, fit.nllBefore);
  close(after.nll, fit.nllAfter);
  assert.ok(after.brierScore < before.brierScore && after.nll < before.nll);
});

test('Bayesian Platt smoothing uses separate positive and negative counts', () => {
  const fit = platt([-1, -1, 1, 1, 1], [0, 0, 1, 1, 1], { l2: 1e-10, smoothTargets: true });
  const [negative, positive] = applyPlatt([-1, 1], fit);
  close(negative!, 1 / 4, 1e-8);
  close(positive!, 4 / 5, 1e-8);
  const oneClass = platt([0, 0, 0], [1, 1, 1]);
  assert.ok(Number.isFinite(oneClass.b));
  assert.deepEqual(applyPlatt([-1000, 1000], { a: 1, b: 0 }), [0, 1]);
});

test('Platt line search converges when the final Newton improvement is below one ulp', () => {
  const x = [0.562698788009584, 4.416434844955802, 2.6274386812001467, -0.0912325568497181,
    -2.598794558085501, -2.725675377063453, -0.6637971606105566, -5.770046015270054,
    -4.80513652972877, -5.581859995611012];
  const fit = platt(x, [1, 0, 0, 0, 0, 1, 1, 1, 0, 0]);
  assert.ok(fit.gradientResidual < 1e-8);
  assert.ok(fit.nllAfter < fit.nllBefore);
});

test('PAVA merges violations transitively into maximal constant blocks', () => {
  const fit = isotonic([1, 2, 3, 4, 5, 6], [0, 1, 1, 0, 0, 1]);
  assert.deepEqual(fit.blocks, [
    { lower: 1, upper: 1, weight: 1, probability: 0 },
    { lower: 2, upper: 5, weight: 4, probability: 0.5 },
    { lower: 6, upper: 6, weight: 1, probability: 1 },
  ]);
});

test('weighted PAVA pools repeated scores before enforcing order and respects multiplicities', () => {
  const fit = isotonic([2, 1, 2, 3], [0, 1, 1, 1], [3, 2, 1, 1]);
  assert.deepEqual(fit.blocks[0], { lower: 1, upper: 2, weight: 6, probability: 0.5 });
  assert.deepEqual(fit, isotonic([1, 1, 2, 2, 2, 2, 3], [1, 1, 1, 0, 0, 0, 1]));
  assert.deepEqual(applyIsotonic([2, 3, 1], fit), [0.5, 1, 0.5]);
});

test('isotonic step and linear extensions clamp tails and interpolate only across gaps', () => {
  const fit = isotonic([0, 2, 4, 6], [0, 1, 0, 1]);
  const x = [-1, 1, 2, 3, 4, 5, 7];
  assert.deepEqual(applyIsotonic(x, fit), [0, 0, 0.5, 0.5, 0.5, 0.5, 1]);
  assert.deepEqual(applyIsotonic(x, fit, 'linear'), [0, 0.25, 0.5, 0.5, 0.5, 0.75, 1]);
  const extreme = isotonic([-1e308, 1e308], [0, 1]);
  assert.deepEqual(applyIsotonic([0], extreme, 'linear'), [0.5]);
});

test('isotonic probabilities are nondecreasing and improve ECE on a matching frequency grid', () => {
  const x = [0.1, 0.1, 0.1, 0.1, 0.9, 0.9, 0.9, 0.9];
  const fit = isotonic(x, outcomes);
  const grid = applyIsotonic(sequence(101).map(i => i / 100), fit, 'linear');
  assert.ok(grid.every((p, i) => !i || grid[i - 1]! <= p));
  const after = diagnostics(applyIsotonic(x, fit), outcomes);
  assert.ok(after.ece < diagnostics(x, outcomes).ece);
  close(after.ece, 0);
});

test('Brier decomposition uses distinct forecasts even when all are in one diagram bin', () => {
  const p = [0.2, 0.2, 0.4, 0.4], y = [0, 1, 1, 1];
  for (const k of [1, 2, 10]) {
    const d = diagnostics(p, y, k);
    close(d.brierScore, 0.35);
    close(d.reliability, 0.225);
    close(d.resolution, 0.0625);
    close(d.uncertainty, 0.1875);
    close(d.brierScore, d.reliability - d.resolution + d.uncertainty);
  }
});

test('fixed reliability diagram includes both endpoints and computes exact ECE, MCE and NLL', () => {
  const result = diagnostics([0, 0.25, 0.5, 1], [0, 1, 1, 1], 2);
  assert.deepEqual(result.bins, [
    { binLower: 0, binUpper: 0.5, count: 2, meanConfidence: 0.125, empiricalAccuracy: 0.5, gap: 0.375 },
    { binLower: 0.5, binUpper: 1, count: 2, meanConfidence: 0.75, empiricalAccuracy: 1, gap: 0.25 },
  ]);
  close(result.ece, 0.3125);
  close(result.mce, 0.375);
  close(result.nll, Math.log(8) / 4);
  assert.equal(diagnostics([0.29], [1], 100).bins[0]!.binLower, 0.29);
});

test('adaptive ECE resolves opposite calibration errors hidden inside a skewed fixed bin', () => {
  const result = diagnostics([0.6, 0.6, 0.9, 0.9], [0, 0, 1, 1], 2);
  assert.equal(result.bins.length, 1);
  close(result.ece, 0.25);
  close(result.adaptiveEce, 0.35);
  assert.deepEqual(result.adaptiveBins.map(bin => bin.count), [2, 2]);
});

test('adaptive bins divide ties proportionally and are independent of input order', () => {
  const x = [0.4, 0.4, 0.4, 0.4, 0.4];
  const a = diagnostics(x, [1, 1, 0, 0, 0], 3);
  assert.deepEqual(a.adaptiveBins.map(b => b.count), [1, 2, 2]);
  assert.deepEqual(a.adaptiveBins, diagnostics(x, [0, 0, 0, 1, 1], 3).adaptiveBins);
  close(a.adaptiveEce, 0);
});

test('perfect forecasts score zero and an impossible observation has infinite log loss', () => {
  const perfect = diagnostics([0, 1], [0, 1]);
  assert.equal(perfect.brierScore, 0);
  assert.equal(perfect.nll, 0);
  assert.equal(perfect.ece, 0);
  close(perfect.resolution, perfect.uncertainty);
  assert.equal(diagnostics([0, 1], [1, 0]).nll, Infinity);
});

test('calibration validates alignment, domains, weights, logit shape and fit parameters', () => {
  for (const fit of [temperature, platt, isotonic, diagnostics]) {
    assert.throws(() => fit([], []), RangeError);
    assert.throws(() => fit([0.5], [0, 1]), RangeError);
    assert.throws(() => fit([0.5], [0.5]), RangeError);
    assert.throws(() => fit([NaN], [0]), RangeError);
    assert.throws(() => fit([Infinity], [1]), RangeError);
  }
  assert.throws(() => temperature([[1, 2], [3]], [0, 1]), RangeError);
  assert.throws(() => temperature([[1, 2]], [2]), RangeError);
  for (const t of [0, -1, NaN, Infinity]) assert.throws(() => scale([1], t), RangeError);
  assert.throws(() => platt([1], [0], { l2: -1 }), RangeError);
  assert.throws(() => applyPlatt([1], { a: NaN, b: 0 }), RangeError);
  for (const w of [[], [0], [-1], [Infinity]]) assert.throws(() => isotonic([0.1], [1], w), RangeError);
  assert.throws(() => applyIsotonic([1], { blocks: [] }), RangeError);
  assert.throws(() => diagnostics([-0.01], [0]), RangeError);
  assert.throws(() => diagnostics([1.01], [1]), RangeError);
  assert.throws(() => diagnostics([1], [1], 0), RangeError);
});
