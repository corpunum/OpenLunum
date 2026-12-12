import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as causal from '../causal-ablation-did.js';
import { seededRandom } from '../seeded-random.js';

function close(actual: number, expected: number, tolerance = 1e-10) {
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} != ${expected}`);
}

function sequence(n: number) {
  return Array.from({ length: n }, (_, i) => i);
}

test('diagonal predictor importance and ridge give the analytic interior optimum', () => {
  // With w = (x, 1-x), loss = 5(1-x)^2 + 2x^2.
  const fit = causal.solveSyntheticWeights([1, 1], [[1, 0], [0, 1]], { predictorWeights: [4, 1], ridge: 1 });
  close(fit.weights[0]!, 5 / 7);
  close(fit.weights[1]!, 2 / 7);
  close(fit.objective, 10 / 7);
  assert.ok(fit.kktViolation <= 1e-10);
});

test('projection onto a simplex face drops an adverse donor without clipping and renormalizing', () => {
  const fit = causal.solveSyntheticWeights([0.8, 0.6, -1], [[1, 0, 0], [0, 1, 0], [0, 0, 1]]);
  close(fit.weights[0]!, 0.6);
  close(fit.weights[1]!, 0.4);
  close(fit.weights[2]!, 0);
  close(fit.objective, 1.08);
  assert.ok(fit.kktViolation <= 1e-10);
});

test('zero importance excludes a predictor even with a large mismatch', () => {
  const fit = causal.solveSyntheticWeights([3, -1000], [[0, 0], [4, 1000]], { predictorWeights: [1, 0] });
  close(fit.weights[1]!, 0.75);
  close(fit.objective, 0);
});

test('recomputed gradients certify feasibility, stationarity and complementary slackness', () => {
  const target = [0.2, 0.7, -0.5], predictorWeights = [2, 3, 0.5];
  const donors = [[1, 0, 0], [0, 1, 0], [0, 0, -1], [1, -3, 4], [-1, -1, 2]];
  for (const ridge of [0, 0.03, 1, 20]) {
    const { weights, objective, kktViolation } = causal.solveSyntheticWeights(target, donors, {
      predictorWeights, ridge, tolerance: 1e-11,
    });
    assert.ok(kktViolation >= 0 && kktViolation <= 1e-11);
    assert.ok(weights.every(w => w >= 0));
    close(weights.reduce((a, b) => a + b), 1);
    const residual = target.map((x, k) => donors.reduce((s, d, j) => s + weights[j]! * d[k]!, -x));
    close(objective, residual.reduce((s, r, k) => s + predictorWeights[k]! * r ** 2, 0)
      + ridge * weights.reduce((s, w) => s + w ** 2, 0));
    const gradient = donors.map((d, j) =>
      2 * d.reduce((s, x, k) => s + x * predictorWeights[k]! * residual[k]!, ridge * weights[j]!));
    const minimum = Math.min(...gradient);
    weights.forEach((w, j) => {
      close(w * (gradient[j]! - minimum), 0);
      if (w > 1e-10) close(gradient[j]!, minimum);
    });
  }
});

test('collinear and repeated donor columns still recover a feasible exact fit', () => {
  const donors = [[0, 0], [1, 2], [1, 2], [2, 4], [3, 6]];
  const fit = causal.solveSyntheticWeights([1.5, 3], donors);
  close(fit.objective, 0);
  close(fit.weights.reduce((s, w, j) => s + w * donors[j]![0]!, 0), 1.5);
  assert.deepEqual(causal.solveSyntheticWeights([1.5, 3], donors), fit);
});

test('ridge splits mass equally among indistinguishable donors', () => {
  const fit = causal.solveSyntheticWeights([2], sequence(5).map(() => [2]), { ridge: 3 });
  fit.weights.forEach(w => close(w, 0.2));
  close(fit.objective, 0.6);
});

test('translating all predictors by a large common offset preserves interpolation weights', () => {
  const x = 2 ** 30;
  const fit = causal.solveSyntheticWeights([x + 1], [[x], [x + 4]]);
  close(fit.weights[0]!, 0.75);
  close(fit.weights[1]!, 0.25);
});

test('simplex fit rejects missing or nonfinite predictors and ragged donor matrices', () => {
  assert.throws(() => causal.solveSyntheticWeights([], [[]]), RangeError);
  assert.throws(() => causal.solveSyntheticWeights([1], []), RangeError);
  assert.throws(() => causal.solveSyntheticWeights([1], [[2], [3, 4]]), RangeError);
  assert.throws(() => causal.solveSyntheticWeights([NaN], [[0]]), RangeError);
  assert.throws(() => causal.solveSyntheticWeights([1], [[Infinity]]), RangeError);
});

test('simplex fit rejects invalid importance, penalties and certificate tolerances', () => {
  for (const predictorWeights of [[1], [0, 0], [-1, 1], [1, NaN]]) {
    assert.throws(() => causal.solveSyntheticWeights([1, 2], [[0, 1]], { predictorWeights }), RangeError);
  }
  for (const ridge of [-1, NaN, Infinity]) {
    assert.throws(() => causal.solveSyntheticWeights([1], [[1]], { ridge }), RangeError);
  }
  for (const tolerance of [0, -1, 1e-9, NaN]) {
    assert.throws(() => causal.solveSyntheticWeights([1], [[1]], { tolerance }), RangeError);
  }
});

const syntheticPanel = {
  treated: [1, 2, 3, 4, 6],
  donors: [[0, 0, 2, 4, 0], [4, 8, 6, 0, 8]],
  prePeriods: 3,
};

test('a convex combination through all periods has zero gaps and a neutral RMSPE ratio', () => {
  const treated = [1, 2, 3, 3, 2];
  const fit = causal.syntheticControl({ ...syntheticPanel, treated });
  fit.counterfactual.forEach((y, t) => close(y, treated[t]!));
  fit.gaps.forEach(gap => close(gap, 0));
  close(fit.att, 0);
  close(fit.preRmspe, 0);
  close(fit.postRmspe, 0);
  close(fit.rmspeRatio, 1);
  close(fit.effectiveDonors, 1.6);
});

test('post-treatment lift changes only post gaps, with RMSPE distinct from mean ATT', () => {
  const fit = causal.syntheticControl(syntheticPanel);
  close(fit.weights[0]!, 0.75);
  fit.gaps.forEach((gap, t) => close(gap, [0, 0, 0, 1, 4][t]!));
  close(fit.att, 2.5);
  close(fit.postRmspe, Math.sqrt(17 / 2));
  assert.equal(fit.rmspeRatio, Infinity);
});

test('one donor yields the observed path difference and no leave-one-out fit', () => {
  const fit = causal.syntheticControl({ treated: [1, 5, 2, 10], donors: [[1, 3, 5, 6]], prePeriods: 2 });
  assert.equal(fit.leaveOneOut, null);
  assert.equal(fit.effectiveDonors, 1);
  close(fit.preRmspe, Math.sqrt(2));
  close(fit.postRmspe, Math.sqrt(25 / 2));
  close(fit.rmspeRatio, 2.5);
  close(fit.att, 0.5);
});

test('leave-one-out ATT bounds respect the original donor ordering', () => {
  const loo = causal.syntheticControl(syntheticPanel).leaveOneOut;
  assert.ok(loo);
  assert.deepEqual(loo.attByDonor, [1, 3]);
  close(loo.lower, 1);
  close(loo.upper, 3);
});

test('deleting the only active donor refits the remaining convex combination', () => {
  const fit = causal.syntheticControl({ treated: [1, 6], donors: [[0, 0], [1, 1], [3, 9]], prePeriods: 1 });
  close(fit.att, 5);
  const loo = fit.leaveOneOut!;
  loo.attByDonor.forEach((x, j) => close(x, [5, 3, 5][j]!));
  close(loo.lower, 3);
  close(loo.upper, 5);
});

test('leave-one-period-out tuning favors the lower validation error over lower training loss', () => {
  // Held-out squared errors sum to 1.5 under equal V and 1 under [1,1,0].
  const panel = { treated: [0, 0, 1, 1], donors: [[0, 0, 0, 0], [1, 1, 1, 1]], prePeriods: 3 };
  const options = { predictorWeightGrid: [[1, 1, 1], [1, 1, 0]] };
  const fit = causal.syntheticControl(panel, options);
  assert.deepEqual(fit.predictorWeights, [1, 1, 0]);
  close(fit.weights[0]!, 1);
  const shifted = causal.syntheticControl({ ...panel, treated: [0, 0, 1, -1000] }, options);
  assert.deepEqual(shifted.weights, fit.weights);
  assert.deepEqual(shifted.predictorWeights, fit.predictorWeights);
});

test('fixed covariate importance is selected by pre-treatment outcome RMSPE', () => {
  const predictors = { treated: [1, 1], donors: [[1, 0], [0, 1]] };
  const panel = { predictors, treated: [1, 2, 5], donors: [[1, 2, 0], [4, 5, 5]], prePeriods: 2 };
  const fit = causal.syntheticControl(panel, { predictorWeightGrid: [[0, 1], [1, 0]] });
  assert.deepEqual(fit.predictorWeights, [1, 0]);
  close(fit.preRmspe, 0);
  close(fit.att, 5);
});

test('tuning excludes empty, ill-defined or conflicting importance grids', () => {
  for (const predictorWeightGrid of [[], [[0, 1, 0]], [[1, 2]], [[1, -1, 2]]]) {
    assert.throws(() => causal.syntheticControl(syntheticPanel, { predictorWeightGrid }), RangeError);
  }
  assert.throws(() => causal.syntheticControl(syntheticPanel, {
    predictorWeights: [1, 1, 1], predictorWeightGrid: [[1, 1, 1]],
  }), RangeError);
});

test('synthetic control requires matching finite paths and nonempty pre and post windows', () => {
  for (const prePeriods of [0, 1.5, 5, 6]) {
    assert.throws(() => causal.syntheticControl({ ...syntheticPanel, prePeriods }), RangeError);
  }
  assert.throws(() => causal.syntheticControl({ ...syntheticPanel, donors: [[1, 2, 3]] }), RangeError);
  assert.throws(() => causal.syntheticControl({ ...syntheticPanel, treated: [1, 2, 3, 4, NaN] }), RangeError);
});

test('external predictors must align with donors and have a common width', () => {
  for (const donors of [[[1]], [[1], [0, 1]], [[0], [Infinity]]]) {
    const predictors = { treated: [0], donors };
    assert.throws(() => causal.syntheticControl({ ...syntheticPanel, predictors }), RangeError);
  }
});

test('spatial reassignment includes the original treated path and counts it once in the rank', () => {
  const panel = { treated: [0, 5], donors: [[-1, -1], [1, 1]], prePeriods: 1 };
  const result = causal.inSpacePlacebo(panel);
  assert.equal(result.placebos.length, 2);
  close(result.placebos[0]!.rmspeRatio, 6);
  close(result.placebos[1]!.rmspeRatio, 4);
  close(result.pValue, 1 / 3);
  assert.equal(result.retainedDonors, 0);
  assert.equal(result.filteredPValue, 1);
});

test('pre-fit filtering excludes a poor donor from the spatial reference distribution', () => {
  const panel = { treated: [0, 4], donors: [[1, 0], [2, -1], [10, 0]], prePeriods: 1 };
  const result = causal.inSpacePlacebo(panel, {}, 5);
  close(result.placebos[2]!.preRmspe, 8);
  close(result.placebos[2]!.rmspeRatio, 1 / 8);
  assert.equal(result.retainedDonors, 2);
  close(result.pValue, 3 / 4);
  assert.equal(result.filteredPValue, 1);
  assert.deepEqual(causal.inSpacePlacebo(panel, {}, 5), result);
});

test('ties under a sharp spatial null all count toward the upper tail', () => {
  const panel = { treated: [1, 1], donors: [[1, 1], [1, 1], [1, 1]], prePeriods: 1 };
  const result = causal.inSpacePlacebo(panel);
  assert.equal(result.retainedDonors, 3);
  assert.equal(result.pValue, 1);
  assert.equal(result.filteredPValue, 1);
  for (const placebo of result.placebos) assert.equal(placebo.rmspeRatio, 1);
});

const backdatePanel = {
  treated: [1, 1, 1, 1, 1000],
  donors: [[0, 0, 0, 0, 0], [4, 4, 4, 4, 4]],
  prePeriods: 4,
};

test('backdating excludes every actual post-treatment observation', () => {
  const result = causal.inTimePlacebo(backdatePanel, 2);
  assert.equal(result.gaps.length, 4);
  close(result.att, 0);
  close(result.rmspeRatio, 1);
  assert.equal(result.pValue, 1);
  assert.deepEqual(causal.inTimePlacebo({ ...backdatePanel, treated: [1, 1, 1, 1, -500] }, 2), result);
});

test('backdating refits before a planted early discontinuity', () => {
  const result = causal.inTimePlacebo({ ...backdatePanel, treated: [1, 1, 2, 2, 1000] }, 2);
  close(result.preRmspe, 0);
  close(result.postRmspe, 1);
  close(result.att, 1);
  assert.equal(result.rmspeRatio, Infinity);
  close(result.pValue, 1 / 3);
});

test('backdating restricts lag importance to the shortened training window', () => {
  const panel = { ...backdatePanel, treated: [1, 3, 2, 2, 1000] };
  const first = causal.inTimePlacebo(panel, 2, { predictorWeights: [1, 0, 100, 100] });
  const second = causal.inTimePlacebo(panel, 2, { predictorWeights: [0, 1, 100, 100] });
  close(first.att, 1);
  close(second.att, -1);
  close(first.preRmspe, Math.sqrt(2));
  close(second.preRmspe, Math.sqrt(2));
});

test('placebos reject invalid backdates and pre-fit multipliers', () => {
  for (const period of [0, 1.5, 4, 5]) {
    assert.throws(() => causal.inTimePlacebo(backdatePanel, period), RangeError);
  }
  for (const multiplier of [-1, NaN]) {
    assert.throws(() => causal.inSpacePlacebo(backdatePanel, {}, multiplier), RangeError);
  }
});

const staggeredPanel = [2, 2, 3, null, Infinity].map((cohort, i) => ({
  cohort,
  outcomes: [0, -2, 5, 1].map((trend, t) => {
    const effect = cohort === 2 ? [0, 0, 2, 4][t]! : Number(cohort === 3 && t === 3) * 9;
    return 17 * i + trend + effect;
  }),
}));

test('group-time DiD recovers heterogeneous effects under common nonlinear trends', () => {
  for (const method of ['OR', 'IPW', 'DR'] as const) {
    const { groupTime, unsupported } = causal.staggeredDiD(staggeredPanel, { method });
    assert.deepEqual(unsupported, []);
    assert.equal(groupTime.length, 8);
    for (const cell of groupTime) {
      assert.equal(cell.basePeriod, cell.cohort - 1);
      assert.equal(cell.controlCount, 2);
      assert.equal(cell.treatedCount, cell.cohort === 2 ? 2 : 1);
      close(cell.att, cell.time < cell.cohort ? 0 : cell.cohort === 3 ? 9 : 2 * (cell.time - 1));
      close(cell.standardError, 0);
    }
  }
});

test('event studies weight contributing cohorts at each exposure duration', () => {
  const { eventStudy } = causal.staggeredDiD(staggeredPanel);
  assert.deepEqual(eventStudy.map(x => x.eventTime), [-3, -2, -1, 0, 1]);
  eventStudy.forEach((x, i) => close(x.att, [0, 0, 0, 13 / 3, 4][i]!));
  close(eventStudy.find(x => x.eventTime === -1)!.standardError, 0);
});

test('calendar aggregation counts only cohorts exposed by that date', () => {
  const { byCalendar } = causal.staggeredDiD(staggeredPanel);
  assert.deepEqual(byCalendar.map(x => x.time), [2, 3]);
  close(byCalendar[0]!.att, 2);
  close(byCalendar[1]!.att, 17 / 3);
});

test('overall ATT averages within cohort before weighting by cohort size', () => {
  const { byCohort, overall } = causal.staggeredDiD(staggeredPanel);
  assert.deepEqual(byCohort.map(x => x.cohort), [2, 3]);
  close(byCohort[0]!.att, 3);
  close(byCohort[1]!.att, 9);
  close(overall.att, 5);
  // Only random cohort shares contribute here, since each cell is constant.
  overall.influenceFunction.forEach((x, i) => close(x, [-2, -2, 4, 0, 0][i]! * 5 / 3));
  close(overall.standardError, Math.sqrt(24) / 3);
});

test('not-yet-treated controls stay untreated at both endpoints of a comparison', () => {
  const { groupTime } = causal.staggeredDiD(staggeredPanel, { controlGroup: 'not-yet-treated' });
  for (const cell of groupTime) {
    assert.equal(cell.controlCount, cell.cohort === 2 && cell.time < 3 ? 3 : 2);
    if (cell.time < cell.cohort) close(cell.att, 0);
  }
  close(groupTime.find(x => x.cohort === 2 && x.time === 3)!.att, 4);
});

test('all-treated designs report unsupported late cells and retain identifiable comparisons', () => {
  const panel = staggeredPanel.slice(0, 3);
  const fit = causal.staggeredDiD(panel, { controlGroup: 'not-yet-treated' });
  for (const cohort of [2, 3]) {
    assert.ok(fit.unsupported.some(x => x.cohort === cohort && x.time === 3));
  }
  assert.deepEqual(fit.byCalendar.map(x => x.time), [2]);
  close(fit.overall.att, 2);
  assert.throws(() => causal.staggeredDiD(panel, { controlGroup: 'never-treated' }), RangeError);
});

const driftingPanel = [
  { cohort: 3, outcomes: [0, 1, 3, 10] },
  { cohort: 3, outcomes: [1, 2, 4, 11] },
  { cohort: null, outcomes: [0, 0, 0, 0] },
  { cohort: Infinity, outcomes: [2, 2, 2, 2] },
];

test('universal base normalizes the final lead and keeps earlier signed contrasts', () => {
  const fit = causal.staggeredDiD(driftingPanel, { basePeriod: 'universal' });
  assert.deepEqual(fit.groupTime.map(x => x.basePeriod), [2, 2, 2, 2]);
  fit.groupTime.forEach((x, i) => close(x.att, [-3, -2, 0, 7][i]!));
});

test('varying base estimates adjacent pre-period changes including the final lead', () => {
  const fit = causal.staggeredDiD(driftingPanel, { basePeriod: 'varying' });
  assert.deepEqual(fit.groupTime.map(x => x.time), [1, 2, 3]);
  assert.deepEqual(fit.groupTime.map(x => x.basePeriod), [0, 1, 2]);
  fit.groupTime.forEach((x, i) => close(x.att, [1, 2, 7][i]!));
  assert.equal(fit.preTrends?.pass, false);
});

const twoPeriodPanel = [3, 5, 1, 3].map((change, i) => ({
  cohort: i < 2 ? 1 : null, outcomes: [0, change],
}));

test('a single pre-period cannot supply a parallel-trends test', () => {
  for (const basePeriod of ['universal', 'varying'] as const) {
    const fit = causal.staggeredDiD(twoPeriodPanel, { basePeriod });
    assert.equal(fit.preTrends, null);
    close(fit.overall.att, 2);
  }
});

test('analytical influence functions reproduce a two-sample mean contrast and Wald interval', () => {
  for (const method of ['OR', 'IPW', 'DR'] as const) {
    const { overall } = causal.staggeredDiD(twoPeriodPanel, { method, alpha: 0.1 });
    overall.influenceFunction.forEach((x, i) => close(x, [-2, 2, 2, -2][i]!));
    close(overall.standardError, 1);
    close(overall.ci.lower, 2 - 1.6448536269514722);
    close(overall.ci.upper, 2 + 1.6448536269514722);
  }
});

test('correlated post periods preserve common unit uncertainty under aggregation', () => {
  const panel = twoPeriodPanel.map(({ cohort, outcomes }) => ({
    cohort, outcomes: [...outcomes, 2 * outcomes[1]!],
  }));
  const { overall } = causal.staggeredDiD(panel);
  close(overall.att, 3);
  close(overall.standardError, 1.5);
});

const conditionalPanel = [3, 10, 11, 12, -1, 0, 1, 8].map((change, i) => ({
  cohort: i < 4 ? 1 : null, outcomes: [0, change], covariates: [Number((i > 0 && i < 4) || i === 7)],
}));

test('OR, IPW and DR recover conditional parallel trends with unequal covariate shares', () => {
  // At x=0 and x=1 the untreated changes average 0 and 8. Both effects are 3.
  const unadjusted = conditionalPanel.map(({ cohort, outcomes }) => ({ cohort, outcomes }));
  close(causal.staggeredDiD(unadjusted).overall.att, 7);
  for (const method of ['OR', 'IPW', 'DR'] as const) {
    const { overall } = causal.staggeredDiD(conditionalPanel, { method, ridge: 0 });
    close(overall.att, 3);
    // Saturated nuisance fits reduce to the same treated-share-weighted stratum means.
    const expected = [0, -2, 0, 2, 2 / 3, 0, -2 / 3, 0];
    overall.influenceFunction.forEach((x, i) => close(x, expected[i]!, 1e-8));
  }
});

test('clipped DiD odds affect IPW but a correct outcome regression protects DR', () => {
  const options = { epsilon: 0.4, ridge: 0 };
  const ipw = causal.staggeredDiD(conditionalPanel, { ...options, method: 'IPW' });
  // Control odds are 2/3 for three units and 3/2 for the last.
  close(ipw.overall.att, 9 - 12 / 3.5);
  close(causal.staggeredDiD(conditionalPanel, { ...options, method: 'DR' }).overall.att, 3);
});

const correlatedLeads = [[3, 1], [5, 5], [1, 0], [3, 0]].map((leads, i) => ({
  cohort: i < 2 ? 3 : null, outcomes: [...leads, 0, i < 2 ? 5 : 0],
}));

test('joint pre-trend Wald test inverts the full covariance of event-time leads', () => {
  // Estimates [2,3], covariance [[1,1],[1,2]], chi-square(2) tail exp(-5/2).
  const { preTrends } = causal.staggeredDiD(correlatedLeads);
  assert.ok(preTrends);
  assert.equal(preTrends.df, 2);
  close(preTrends.statistic, 5);
  close(preTrends.pValue, Math.exp(-2.5));
  assert.equal(preTrends.pass, true);
  assert.equal(causal.staggeredDiD(correlatedLeads, { alpha: 0.1 }).preTrends?.pass, false);
});

test('duplicate leads consume a single Wald degree of freedom', () => {
  const panel = correlatedLeads.map(({ cohort, outcomes }) => ({
    cohort, outcomes: [outcomes[0]!, outcomes[0]!, 0, outcomes[3]!],
  }));
  const { preTrends } = causal.staggeredDiD(panel);
  assert.ok(preTrends);
  assert.equal(preTrends.df, 1);
  close(preTrends.statistic, 4);
  close(preTrends.pValue, 0.0455002638963584);
  assert.equal(preTrends.pass, false);
});

test('a deterministic nonzero pre-trend cannot pass with zero sampling variance', () => {
  const { preTrends } = causal.staggeredDiD(driftingPanel);
  assert.ok(preTrends);
  assert.equal(preTrends.pass, false);
  assert.equal(preTrends.pValue, 0);
});

test('parallel trends with noisy centered leads have a unit Wald p-value', () => {
  const panel = correlatedLeads.map(({ cohort, outcomes }) => ({
    cohort, outcomes: [outcomes[0]! - (cohort ? 2 : 0), outcomes[1]! - (cohort ? 3 : 0), 0, 1],
  }));
  const { preTrends } = causal.staggeredDiD(panel);
  assert.ok(preTrends);
  close(preTrends.statistic, 0);
  close(preTrends.pValue, 1);
  assert.equal(preTrends.pass, true);
});

test('seeded Mammen and Rademacher bands share a sup-t critical value within each fit', () => {
  for (const multiplier of ['mammen', 'rademacher'] as const) {
    const options = { multiplier, seed: 319, bootstrapSamples: 199 };
    const fit = causal.staggeredDiD(correlatedLeads, options);
    assert.deepEqual(causal.staggeredDiD(correlatedLeads, options), fit);
    assert.ok(fit.uniformCriticalValue > 0);
    for (const row of [...fit.groupTime, ...fit.eventStudy, ...fit.byCalendar, ...fit.byCohort, fit.overall]) {
      const radius = row.standardError * fit.uniformCriticalValue;
      close(row.uniformBand.lower, row.att - radius);
      close(row.uniformBand.upper, row.att + radius);
    }
  }
});

test('Rademacher critical value matches the finite support of a single contrast', () => {
  // The absolute studentized contrast is 0, 1 or 2 with masses 6/16, 8/16 and 2/16.
  const options = { multiplier: 'rademacher' as const, seed: 127, bootstrapSamples: 999 };
  close(causal.staggeredDiD(twoPeriodPanel, options).uniformCriticalValue, 2);
  close(causal.staggeredDiD(twoPeriodPanel, { ...options, alpha: 0.25 }).uniformCriticalValue, 1);
});

test('panel validation rejects unbalanced paths, missing outcomes and unequal covariate widths', () => {
  for (const row of [
    { cohort: 1, outcomes: [0, 1, 2] }, { cohort: 1, outcomes: [0, NaN] },
    { cohort: 1, outcomes: [0, 1], covariates: [1] },
  ]) assert.throws(() => causal.staggeredDiD([...twoPeriodPanel, row]), RangeError);
  const rows = conditionalPanel.map(row => ({ ...row, covariates: [Infinity] }));
  assert.throws(() => causal.staggeredDiD(rows), RangeError);
});

test('DiD needs a treated cohort, a pre-period and a supported post-period', () => {
  for (const panel of [[], twoPeriodPanel.slice(0, 2), twoPeriodPanel.slice(2)]) {
    assert.throws(() => causal.staggeredDiD(panel), RangeError);
  }
  for (const cohort of [-1, 0, 0.5, 2, -Infinity, NaN]) {
    const panel = [...twoPeriodPanel, { cohort, outcomes: [0, 1] }];
    assert.throws(() => causal.staggeredDiD(panel), RangeError);
  }
});

test('DiD rejects unknown estimators, base periods, control groups and multipliers', () => {
  for (const options of [
    { method: 'OLS' as 'OR' }, { controlGroup: 'all' as 'never-treated' },
    { basePeriod: 'fixed' as 'varying' }, { multiplier: 'gaussian' as 'mammen' },
  ]) assert.throws(() => causal.staggeredDiD(twoPeriodPanel, options), RangeError);
});

test('DiD rejects invalid bootstrap sizes, probability bounds and regularization', () => {
  for (const options of [
    { bootstrapSamples: 1 }, { bootstrapSamples: 2.5 }, { alpha: 0 }, { alpha: 1 },
    { epsilon: 0.5 }, { epsilon: -1 }, { ridge: -0.5 }, { ridge: NaN },
  ]) assert.throws(() => causal.staggeredDiD(twoPeriodPanel, options), RangeError);
});

test('perfectly correlated leads with incompatible means violate the joint pre-trend null', () => {
  const panel = correlatedLeads.map(({ cohort, outcomes }) => ({
    cohort, outcomes: [outcomes[0]!, outcomes[0]! + Number(cohort === 3), 0, outcomes[3]!],
  }));
  const { preTrends } = causal.staggeredDiD(panel);
  assert.ok(preTrends);
  assert.equal(preTrends.df, 1);
  assert.equal(preTrends.statistic, Infinity);
  assert.equal(preTrends.pValue, 0);
  assert.equal(preTrends.pass, false);
});

test('a small active donor pair is resolved in the presence of a distant outlier', () => {
  const result = causal.solveSyntheticWeights([0], [[1e-6], [-1e-6], [100]]);
  close(result.weights[0]!, 0.5);
  close(result.weights[1]!, 0.5);
  close(result.weights[2]!, 0);
});

test('refinement recovers an exact hull fit with a non-binary fraction', () => {
  const result = causal.solveSyntheticWeights([500], [[-500], [1000]]);
  close(result.weights[0]!, 1 / 3);
  assert.ok(result.kktViolation <= 1e-10);
});

test('active-set refinement certifies seeded designs across five predictor scales', () => {
  const random = seededRandom(505);
  for (const scale of [1e-5, 1, 10, 100, 1000]) {
    for (const trial of sequence(300)) {
      const width = Math.floor(1 + random() * 12), count = Math.floor(1 + random() * 18);
      const row = () => sequence(width).map(() => scale * (random() - 0.5));
      const donors = sequence(count).map(row), target = row();
      const ridge = trial % 2 ? 0 : 1e-5;
      const result = causal.solveSyntheticWeights(target, donors, { ridge });
      assert.ok(result.kktViolation <= 1e-10);
      assert.ok(result.weights.every(w => w >= 0));
      close(result.weights.reduce((a, b) => a + b), 1);
      // Reconstruct the reduced costs independently in the original basis.
      const gap = target.map((x, i) => donors.reduce((s, d, j) => s + result.weights[j]! * d[i]!, -x));
      const costs = donors.map((d, j) => d.reduce((s, x, i) => s + x * gap[i]!, ridge * result.weights[j]!));
      const minimum = Math.min(...costs);
      const roundoff = 32 * Number.EPSILON * scale ** 2 * width;
      costs.forEach((v, j) => {
        if (result.weights[j]! > 0) assert.ok(v - minimum <= 1e-10 + roundoff);
      });
    }
  }
});

test('an unused donor cannot turn a nonzero RMSPE denominator into a perfect fit', () => {
  const fit = causal.syntheticControl({ treated: [0, 5], donors: [[1, 1], [1e16, 1]], prePeriods: 1 });
  close(fit.rmspeRatio, 4);
});

test('identical fractional trajectories do not trigger a deterministic OR pre-trend rejection', () => {
  const panel = sequence(4).map(i => ({ cohort: i % 2 ? 2 : null, outcomes: [0, 1.3, 1.3 + 2 * (i % 2)] }));
  const { preTrends } = causal.staggeredDiD(panel, { method: 'OR' });
  assert.equal(preTrends?.pValue, 1);
});

// Each stratum contains four observations. Treatment shares are 1/4 and
// 3/4. The two conditional effects are 2 and 6, so ATE = 4 and ATT = 5.
const stratified = sequence(8).map((i): causal.AIPWPrediction => {
  const x = Number(i >= 4);
  const treatment = i === 0 || (i > 3 && i < 7) ? 1 : 0;
  const mu0 = 10 * x, mu1 = mu0 + 2 + 4 * x;
  return { treatment, covariates: [x], propensity: x ? 0.75 : 0.25, outcome: treatment ? mu1 : mu0, mu0, mu1 };
});

test('a correct outcome model recovers ATE even with reversed propensities', () => {
  const result = causal.plugInAIPW(stratified.map(r => ({ ...r, propensity: 1 - r.propensity })));
  close(result.ate, 4);
  close(result.mean0, 5);
  close(result.mean1, 9);
  assert.deepEqual(result.influenceFunction, [-2, -2, -2, -2, 2, 2, 2, 2]);
});

test('correct propensities recover ATE and both marginal means with misspecified outcomes', () => {
  const result = causal.plugInAIPW(stratified.map(r => ({ ...r, mu0: 2, mu1: -3 })));
  close(result.ate, 4);
  close(result.mean0, 5);
  close(result.mean1, 9);
  close(result.influenceFunction.reduce((a, b) => a + b), 0);
});

test('the plug-in estimator need not recover the effect if both models are wrong', () => {
  const rows = stratified.map(r => ({ ...r, propensity: 0.5, mu0: 0, mu1: 0 }));
  close(causal.plugInAIPW(rows).ate, 10);
});

test('EIF sample variance, variance of the mean and Wald endpoints use the retained denominator', () => {
  const fit = causal.plugInAIPW(stratified);
  close(fit.influenceVariance, 32 / 7);
  close(fit.variance, 4 / 7);
  close(fit.standardError, 2 / Math.sqrt(7));
  close(fit.ci.lower, 4 - 1.959963984540054 * 2 / Math.sqrt(7));
  close(fit.ci.upper, 4 + 1.959963984540054 * 2 / Math.sqrt(7));
});

test('stabilization uses empirical arm shares, Hajek weights sum to one per arm', () => {
  const rows = stratified.slice(0, 5);
  const fit = causal.plugInAIPW(rows);
  for (const arm of [0, 1]) {
    const group = sequence(rows.length).filter(i => rows[i]!.treatment === arm);
    close(group.reduce((s, i) => s + fit.hajekWeights[i]!, 0), 1);
    for (const i of group) {
      const p = rows[i]!.propensity;
      close(fit.stabilizedWeights[i]!, (group.length / rows.length) / (arm ? p : 1 - p));
    }
  }
});

test('inverse weighting restores exact covariate balance and decreases Kish ESS', () => {
  const fit = causal.plugInAIPW(stratified);
  close(fit.balance[0]!.before, 1);
  close(fit.balance[0]!.after, 0);
  close(fit.effectiveSampleSize.treated, 3);
  close(fit.effectiveSampleSize.control, 3);
});

test('constant covariates have zero SMD despite unequal weights', () => {
  const rows = stratified.map((r, i) => ({ ...r, covariates: [0.5], propensity: 0.2 + i * 0.08 }));
  assert.deepEqual(causal.plugInAIPW(rows).balance, [{ before: 0, after: 0 }]);
});

test('perfectly separated covariates expose infinite SMD instead of spurious balance', () => {
  const rows = stratified.map(r => ({ ...r, covariates: [r.treatment] }));
  assert.deepEqual(causal.plugInAIPW(rows).balance, [{ before: Infinity, after: Infinity }]);
});

const extremeRows = stratified.map((r, i) => ({ ...r, propensity: [0, 0.1, 0.9, 1][i] ?? r.propensity }));

test('propensity clipping bounds both tails and counts only strict violations', () => {
  const fit = causal.plugInAIPW(extremeRows, { epsilon: 0.1 });
  assert.deepEqual(fit.rawPropensities.slice(0, 4), [0, 0.1, 0.9, 1]);
  assert.deepEqual(fit.propensities.slice(0, 4), [0.1, 0.1, 0.9, 0.9]);
  assert.equal(fit.below, 1);
  assert.equal(fit.above, 1);
  assert.equal(fit.overlapViolations, 2);
  assert.equal(fit.trimmed, 0);
  assert.ok(fit.stabilizedWeights.every(Number.isFinite));
  close(fit.ate, 4);
});

test('trimming changes the estimand and gives discarded units zero weight', () => {
  const fit = causal.plugInAIPW(extremeRows, { epsilon: 0.1, overlap: 'trim' });
  assert.deepEqual(fit.retainedIndices, [1, 2, 4, 5, 6, 7]);
  assert.equal(fit.trimmed, 2);
  assert.equal(fit.influenceFunction.length, 6);
  close(fit.ate, (2 * 2 + 4 * 6) / 6);
  for (const i of [0, 3]) {
    assert.equal(fit.hajekWeights[i], 0);
    assert.equal(fit.stabilizedWeights[i], 0);
  }
});

test('trimming cannot silently remove an entire arm', () => {
  const rows = stratified.map(r => ({ ...r, propensity: r.treatment ? 1 : 0.5 }));
  assert.throws(() => causal.plugInAIPW(rows, { overlap: 'trim' }), RangeError);
});

test('E-values invert protective associations and match the Ding-VanderWeele formula', () => {
  assert.equal(causal.eValue(1), 1);
  close(causal.eValue(2), 2 + Math.sqrt(2));
  close(causal.eValue(0.5), 2 + Math.sqrt(2));
  close(causal.eValue(4 / 3), 2);
  for (const ratio of [0, -1, NaN, Infinity]) assert.throws(() => causal.eValue(ratio), RangeError);
});

test('binary AIPW risks yield a risk-ratio E-value, arbitrary score outcomes do not', () => {
  const rows = stratified.map((r, i) => ({
    ...r, outcome: Number(i === 0 || i === 1 || i === 4), mu0: 0, mu1: 0, propensity: 0.5,
  }));
  const fit = causal.plugInAIPW(rows);
  close(fit.riskRatio!, 2);
  close(fit.eValue!, 2 + Math.sqrt(2));
  assert.equal(causal.plugInAIPW(stratified).eValue, null);
  assert.equal(causal.plugInAIPW(rows.map(r => ({ ...r, outcome: 0 }))).eValue, null);
});

test('invalid treatment, predictions, features and outcomes fail before trimming', () => {
  for (const changes of [
    { treatment: 2 as 1 }, { outcome: NaN }, { covariates: [] }, { covariates: [Infinity] },
    { mu0: NaN }, { mu1: Infinity }, { propensity: -0.01 }, { propensity: 1.01 }, { propensity: NaN },
  ]) {
    const rows = [{ ...extremeRows[0]!, ...changes }, ...extremeRows.slice(1)];
    assert.throws(() => causal.plugInAIPW(rows, { overlap: 'trim' }), RangeError);
  }
  assert.throws(() => causal.plugInAIPW([]), RangeError);
  assert.throws(() => causal.plugInAIPW(stratified.filter(r => r.treatment)), RangeError);
});

test('invalid propensity, interval and overlap settings are rejected', () => {
  for (const settings of [
    { epsilon: 0 }, { epsilon: 0.5 }, { epsilon: 1e-20 }, { epsilon: NaN },
    { alpha: 0 }, { alpha: Infinity }, { overlap: 'drop' as 'clip' },
  ]) assert.throws(() => causal.plugInAIPW(stratified, settings), RangeError);
});

const linearRows = sequence(32).map((i): causal.AIPWObservation => {
  const treatment = i % 2 ? 1 : 0, x = Math.floor(i / 2);
  return { treatment, outcome: 5 + 2 * x + treatment * 3, covariates: [x] };
});

test('stratified folds contain both arms and preserve input order for predictions', () => {
  const fit = causal.crossFittedAIPW(linearRows, { folds: 4, seed: 647, ridge: 0 });
  for (const fold of sequence(4)) {
    const group = fit.predictions.filter((_, i) => fit.foldIds[i] === fold);
    assert.equal(group.length, 8);
    assert.equal(group.filter(row => row.treatment).length, 4);
  }
  fit.predictions.forEach(({ outcome, mu0, mu1 }, i) => {
    close(outcome, linearRows[i]!.outcome);
    close(mu0, 5 + 2 * Math.floor(i / 2));
    close(mu1, mu0 + 3);
  });
  close(fit.ate, 3);
  close(fit.standardError, 0);
});

test('an altered outcome cannot change its own held-out model or another prediction in its fold', () => {
  const options = { folds: 3, seed: 87 };
  const initial = causal.crossFittedAIPW(linearRows, options);
  const changed = causal.crossFittedAIPW(linearRows.map((r, i) => i ? r : { ...r, outcome: -100 }), options);
  initial.predictions.forEach(({ mu0, mu1, propensity }, i) => {
    const row = changed.predictions[i]!;
    if (initial.foldIds[i] === initial.foldIds[0]) close(row.mu0, mu0);
    close(row.mu1, mu1);
    close(row.propensity, propensity);
  });
  assert.ok(initial.predictions.some((r, i) => r.mu0 !== changed.predictions[i]!.mu0));
});

test('intercept-only out-of-fold propensities equal training treatment shares', () => {
  const rows = linearRows.slice(1, 22).map(({ treatment, outcome }) => ({ treatment, outcome }));
  const fit = causal.crossFittedAIPW(rows, { folds: 4, seed: 13 });
  fit.predictions.forEach((row, i) => {
    const train = rows.filter((_, j) => fit.foldIds[j] !== fit.foldIds[i]);
    close(row.propensity, train.filter(r => r.treatment).length / train.length);
  });
});

test('cross-fitting reproduces its plug-in estimate and deterministic seeded folds', () => {
  const options = { folds: 4, seed: 91 };
  const fit = causal.crossFittedAIPW(linearRows, options);
  assert.deepEqual(fit, causal.crossFittedAIPW(linearRows, options));
  assert.notDeepEqual(fit.foldIds, causal.crossFittedAIPW(linearRows, { ...options, seed: 92 }).foldIds);
  close(fit.ate, causal.plugInAIPW(fit.predictions).ate);
});

test('ridge keeps separated logits finite and overlap diagnostics count their tails', () => {
  const rows = linearRows.map(r => ({ ...r, covariates: [r.treatment] }));
  const fit = causal.crossFittedAIPW(rows, { folds: 2, ridge: 0.001 });
  assert.ok(fit.rawPropensities.every(p => p > 0 && p < 1));
  assert.equal(fit.overlapViolations, rows.length);
  assert.equal(fit.below, 16);
  assert.equal(fit.above, 16);
});

test('large feature scales retain tiny regression coefficients with substantial predictions', () => {
  const rows = sequence(16).map((i): causal.AIPWObservation => ({
    treatment: i % 2 ? 1 : 0, outcome: Number(i < 8) * (1 + i % 2), covariates: [1e12 * Number(i < 8), 1e6],
  }));
  close(causal.crossFittedAIPW(rows).ate, 0.5);
});

test('cross-fitting rejects singular unpenalized models and invalid fold, seed or ridge options', () => {
  const rows = linearRows.map(r => ({ ...r, covariates: [1] }));
  assert.throws(() => causal.crossFittedAIPW(rows, { ridge: 0 }), RangeError);
  for (const options of [{ folds: 1 }, { folds: 17 }, { folds: 2.5 }, { seed: -1 }, { ridge: -1 }]) {
    assert.throws(() => causal.crossFittedAIPW(linearRows, options), RangeError);
  }
  assert.throws(() => causal.crossFittedAIPW(linearRows.slice(0, 3)), RangeError);
});

test('logistic IRLS reproduces each training stratum share for a binary predictor', () => {
  const rows = sequence(64).map(i => stratified[i % 8]!);
  const fit = causal.crossFittedAIPW(rows, { seed: 551, ridge: 0, folds: 4 });
  for (const [i, row] of fit.predictions.entries()) {
    const train = rows.filter((r, j) =>
      fit.foldIds[i] !== fit.foldIds[j] && r.covariates![0] === row.covariates![0]);
    close(row.propensity, train.filter(r => r.treatment).length / train.length);
  }
  close(fit.ate, 4);
});

test('both Fisher tests recover the six-assignment reference law on four units', () => {
  const samples = sequence(4).map((i): causal.AIPWObservation => ({
    treatment: i < 2 ? 1 : 0, outcome: Number(i < 2),
  }));
  const panel = samples.map(r => ({ cohort: r.treatment ? 1 : null, outcomes: [0, r.outcome] }));
  const options = { permutations: 3000, seed: 85 };
  const did = causal.fisherPermutationDiD(panel, options);
  const aipw = causal.fisherPermutationAIPW(samples, options);
  // Two of the six assignments have |effect| = 1. Four have zero effect.
  for (const fit of [did, aipw]) {
    assert.equal(fit.observed, 1);
    assert.deepEqual(new Set(fit.distribution), new Set([-1, 0, 1]));
    assert.equal(fit.distribution.length, options.permutations);
    assert.equal(fit.extreme, fit.distribution.filter(x => Math.abs(x) === 1).length);
    close(fit.pValue, (1 + fit.extreme) / (1 + options.permutations));
    close(fit.pValue, 1 / 3, 0.035);
  }
});

test('Fisher randomization counts all ties under a constant sharp null', () => {
  const panel = staggeredPanel.map(r => ({ ...r, outcomes: [0, 1, 2, 3] }));
  const rows = linearRows.map(r => ({ ...r, outcome: 1 }));
  const options = { permutations: 39, seed: 10 };
  for (const fit of [causal.fisherPermutationDiD(panel, options), causal.fisherPermutationAIPW(rows, options)]) {
    assert.equal(fit.pValue, 1);
    assert.ok(fit.distribution.every(x => x === 0));
  }
});

test('Fisher DiD shuffles whole histories deterministically and retains the observed estimand', () => {
  const options = { seed: 72, permutations: 39, controlGroup: 'not-yet-treated' as const };
  const fit = causal.fisherPermutationDiD(staggeredPanel, options);
  close(fit.observed, causal.staggeredDiD(staggeredPanel, options).overall.att);
  assert.deepEqual(causal.fisherPermutationDiD(staggeredPanel, options), fit);
  assert.notDeepEqual(causal.fisherPermutationDiD(staggeredPanel, { ...options, seed: 31 }).distribution, fit.distribution);
});

test('AIPW randomization refits stratified models with a reproducible seed', () => {
  const options = { seed: 28, permutations: 31, folds: 3 };
  const fit = causal.fisherPermutationAIPW(linearRows, options);
  close(fit.observed, causal.crossFittedAIPW(linearRows, options).ate);
  assert.deepEqual(causal.fisherPermutationAIPW(linearRows, options), fit);
  assert.notDeepEqual(causal.fisherPermutationAIPW(linearRows, { ...options, seed: 29 }).distribution, fit.distribution);
});

test('Fisher tests require positive integral draw counts and unsigned seeds', () => {
  for (const options of [{ permutations: 0 }, { permutations: 2.5 }, { seed: 2 ** 32 }]) {
    assert.throws(() => causal.fisherPermutationDiD(staggeredPanel, options), RangeError);
    assert.throws(() => causal.fisherPermutationAIPW(linearRows, options), RangeError);
  }
});

function upgrade(delta: number): causal.UpgradeAblationInput {
  // Paired donors keep every placebo's pre-treatment match after reassignment.
  const synthetic = {
    treated: [0, 0, 0, delta], prePeriods: 3,
    donors: sequence(20).map(i => Array<number>(4).fill(Math.floor(i / 2) + 1)),
  };
  const panel = sequence(24).map(i => ({
    cohort: i % 2 ? 2 : null, outcomes: [i % 3, 0, i % 2 ? delta : 0, i % 2 ? delta : 0],
  }));
  const samples = sequence(24).map((i): causal.AIPWObservation => ({
    treatment: i % 2 ? 1 : 0, outcome: i % 2 ? delta : 0,
  }));
  return { synthetic, panel, samples };
}

const auditOptions = { seed: 0, permutations: 99, did: { bootstrapSamples: 99 } };

test('consistent improvements with a quiet pre-period pass the upgrade gate', () => {
  const report = causal.evaluateUpgradeCausalAblation(upgrade(10), auditOptions);
  assert.equal(report.decision, 'SHIP');
  assert.ok(Object.values(report.diagnostics).every(Boolean));
  close(report.inSpace.pValue, 1 / 21);
  close(report.inTime!.pValue, 1);
  close(report.didPermutation.pValue, 0.01);
  close(report.aipwPermutation.pValue, 0.01);
});

test('consistent harm passes the same evidence thresholds in the opposite direction', () => {
  const report = causal.evaluateUpgradeCausalAblation(upgrade(-10), auditOptions);
  assert.equal(report.decision, 'ROLLBACK');
  assert.ok(report.did.overall.ci.upper < 0 && report.aipw.ci.upper < 0);
  assert.ok(report.synthetic.leaveOneOut!.upper < 0);
});

test('a null effect is held even when pre-trends and overlap pass', () => {
  const { decision, diagnostics } = causal.evaluateUpgradeCausalAblation(upgrade(0), auditOptions);
  assert.equal(decision, 'HOLD');
  assert.ok(diagnostics.overlapPass && diagnostics.preTrendPass);
  assert.equal(diagnostics.permutationPass, false);
  assert.equal(diagnostics.placeboPass, false);
});

test('contradictory point estimates prevent deployment despite separate significant results', () => {
  const report = causal.evaluateUpgradeCausalAblation({ ...upgrade(10), samples: upgrade(-10).samples }, auditOptions);
  assert.equal(report.decision, 'HOLD');
  assert.equal(report.diagnostics.signAgreement, false);
  assert.equal(report.diagnostics.ciAgreement, false);
  assert.equal(report.diagnostics.permutationPass, true);
});

test('a wide confidence interval prevents agreement even when all point estimates are positive', () => {
  const input = upgrade(10);
  const panel = input.panel.map((r, i) => ({
    ...r, outcomes: [i % 3, 0, i === 1 ? 12 : 0, i === 1 ? 12 : 0],
  }));
  const report = causal.evaluateUpgradeCausalAblation({ ...input, panel }, auditOptions);
  assert.equal(report.decision, 'HOLD');
  assert.equal(report.diagnostics.signAgreement, true);
  assert.equal(report.diagnostics.ciAgreement, false);
});

test('a rejected pre-trend blocks identification even for a large positive effect', () => {
  const input = upgrade(10);
  const panel = input.panel.map((r, i) => ({ ...r, outcomes: [i % 2, ...r.outcomes.slice(1)] }));
  const report = causal.evaluateUpgradeCausalAblation({ ...input, panel }, auditOptions);
  assert.equal(report.decision, 'INSUFFICIENT_IDENTIFICATION');
  assert.equal(report.diagnostics.preTrendPass, false);
});

test('a backdated rejection blocks identification before the true intervention', () => {
  const input = upgrade(10);
  const synthetic = { ...input.synthetic, treated: [0, 0, 5, 10] };
  const report = causal.evaluateUpgradeCausalAblation({ ...input, synthetic }, auditOptions);
  assert.equal(report.decision, 'INSUFFICIENT_IDENTIFICATION');
  assert.equal(report.diagnostics.backdatePass, false);
  assert.equal(report.diagnostics.placeboPass, false);
});

test('propensity separation blocks identification even with finite clipped estimates', () => {
  const input = upgrade(10);
  const samples = input.samples.map(r => ({ ...r, covariates: [r.treatment] }));
  const report = causal.evaluateUpgradeCausalAblation({ ...input, samples }, auditOptions);
  assert.equal(report.decision, 'INSUFFICIENT_IDENTIFICATION');
  assert.equal(report.diagnostics.overlapPass, false);
  assert.equal(report.aipw.overlapViolations, samples.length);
});

test('missing backdate or lead evidence is distinguished from a successful placebo check', () => {
  const input = upgrade(10);
  const synthetic = { ...input.synthetic, prePeriods: 1 };
  const report = causal.evaluateUpgradeCausalAblation({ ...input, panel: twoPeriodPanel, synthetic }, auditOptions);
  assert.equal(report.decision, 'INSUFFICIENT_IDENTIFICATION');
  assert.equal(report.inTime, null);
  assert.equal(report.diagnostics.preTrendPass, false);
  assert.equal(report.diagnostics.backdatePass, false);
});

test('lag tuning with insufficient history for a backdated refit cannot pass', () => {
  const input = upgrade(10);
  const synthetic = { ...input.synthetic, prePeriods: 2 };
  const report = causal.evaluateUpgradeCausalAblation({ ...input, synthetic }, {
    ...auditOptions, synthetic: { predictorWeightGrid: [[1, 1], [1, 2]] },
  });
  assert.equal(report.decision, 'INSUFFICIENT_IDENTIFICATION');
  assert.equal(report.inTime, null);
});

test('the full report is deterministic and leaves the supplied panel and samples intact', () => {
  const input = upgrade(10);
  const copy = structuredClone(input);
  const first = causal.evaluateUpgradeCausalAblation(input, auditOptions);
  assert.deepEqual(causal.evaluateUpgradeCausalAblation(input, auditOptions), first);
  assert.deepEqual(input, copy);
});

test('a small donor pool has insufficient rank resolution for a ship decision', () => {
  const input = upgrade(10);
  const synthetic = { ...input.synthetic, donors: input.synthetic.donors.slice(0, 8) };
  const report = causal.evaluateUpgradeCausalAblation({ ...input, synthetic }, auditOptions);
  assert.equal(report.decision, 'HOLD');
  assert.equal(report.diagnostics.placeboPass, false);
  assert.equal(report.diagnostics.permutationPass, true);
  close(report.inSpace.pValue, 1 / 9);
});

test('one influential donor can veto an otherwise positive deployment signal', () => {
  const input = upgrade(10);
  const donors = [[1, 1, 1, 1], ...sequence(20).map(() => [2, 2, 2, 20])];
  const report = causal.evaluateUpgradeCausalAblation({ ...input, synthetic: { ...input.synthetic, donors } }, auditOptions);
  assert.equal(report.decision, 'HOLD');
  assert.equal(report.diagnostics.ciAgreement, true);
  assert.equal(report.diagnostics.donorStability, false);
  close(report.synthetic.leaveOneOut!.lower, -10);
});

test('partially identified staggered adoption is flagged in the decision report', () => {
  const report = causal.evaluateUpgradeCausalAblation({ ...upgrade(10), panel: staggeredPanel.slice(0, 3) }, {
    ...auditOptions, did: { ...auditOptions.did, controlGroup: 'not-yet-treated' },
  });
  assert.equal(report.decision, 'INSUFFICIENT_IDENTIFICATION');
  assert.equal(report.diagnostics.supportPass, false);
  assert.ok(report.did.unsupported.length > 0);
});
