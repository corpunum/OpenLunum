import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as arena from '../judge-debias-arena.js';
import { seededRandom } from '../seeded-random.js';

function close(actual: number, expected: number, tolerance = 1e-10) {
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} != ${expected}`);
}

function sequence(n: number) {
  return Array.from({ length: n }, (_, i) => i);
}

const A = 'A_WIN', B = 'B_WIN', T = 'TIE';

function repeatSwap(n: number, forward: arena.ArenaOutcome, reverse: arena.ArenaOutcome) {
  return sequence(n).map(() => ({ forward, reverse }));
}

test('reversing slots preserves identity agreement, including two ties', () => {
  const swaps = [...repeatSwap(3, A, B), ...repeatSwap(1, B, A), ...repeatSwap(1, T, T)];
  const result = arena.analyzePositionSwaps(swaps);
  assert.deepEqual(result.consolidated, [A, A, A, B, T]);
  assert.equal(result.agreementRate, 1);
  assert.equal(result.firstWinRate, 0.4);
  assert.equal(result.secondWinRate, 0.4);
  assert.equal(result.ties, 2);
  assert.deepEqual(result.mcnemar, { decisivePairs: 4, excluded: 1, discordant: 0, chiSquare: 0, exactPValue: 1 });
});

test('planted slot preference recovers discordance, continuity correction and exact binomial p', () => {
  const rows = [...repeatSwap(9, A, A), ...repeatSwap(1, B, B), ...repeatSwap(10, B, A)];
  const result = arena.analyzePositionSwaps(rows);
  close(result.agreementRate, 0.5);
  close(result.positionBias, 0.4);
  close(result.flipAsymmetry, 0.8);
  close(result.mcnemar.chiSquare, 49 / 10);
  close(result.mcnemar.exactPValue, 22 / 1024);
  assert.equal(result.firstFlips, 9);
  assert.equal(result.secondFlips, 1);
  assert.equal(result.consolidated.filter(x => x === T).length, 10);
});

test('tie conflicts retain slot information without entering the binary test', () => {
  const rows = [...repeatSwap(1, T, B), ...repeatSwap(1, B, T), ...repeatSwap(2, B, B)];
  const result = arena.analyzePositionSwaps(rows, 'prefer-decisive');
  assert.deepEqual(result.consolidated, [A, B, T, T]);
  close(result.positionBias, -0.75);
  assert.equal(result.mcnemar.excluded, 2);
  assert.equal(result.mcnemar.exactPValue, 0.5);
  assert.equal(result.flipAsymmetry, -1);
  assert.deepEqual(arena.analyzePositionSwaps(rows, 'abstain').consolidated, [null, null, null, null]);
});

test('every consolidation policy is equivariant to reversing both presentations', () => {
  const swap = (x: arena.ArenaOutcome | null) => x === A ? B : x === B ? A : x;
  for (const forward of [A, B, T] as const) for (const reverse of [A, B, T] as const) {
    for (const policy of ['tie', 'prefer-decisive', 'abstain'] as const) {
      const first = arena.consolidateSwap({ forward, reverse }, policy);
      assert.equal(arena.consolidateSwap({ forward: reverse, reverse: forward }, policy), swap(first));
    }
  }
});

test('large balanced discordance uses the central mass even when 2^-n underflows', () => {
  const result = arena.analyzePositionSwaps([...repeatSwap(1001, A, A), ...repeatSwap(999, B, B)]);
  let central = 1;
  for (let i = 1; i <= 1000; i++) central *= (2 * i - 1) / (2 * i);
  close(result.mcnemar.exactPValue, 1 - central);
  assert.equal(arena.analyzePositionSwaps([...repeatSwap(4, A, A), ...repeatSwap(4, B, B)]).mcnemar.chiSquare, 0);
});

test('position analysis rejects empty, invalid labels and unknown conflict policies', () => {
  assert.throws(() => arena.analyzePositionSwaps([]), RangeError);
  assert.throws(() => arena.analyzePositionSwaps([{ forward: 'INVALID' as typeof A, reverse: B }]), RangeError);
  assert.throws(() => arena.consolidateSwap({ forward: T, reverse: B }, 'forward' as 'tie'), RangeError);
});

const familyRow = { itemId: 'item', familyA: 'alpha', familyB: 'beta', judgeId: 'own', judgeFamily: 'alpha' };

test('matched self-preference recovers planted lift on either side despite varying baselines', () => {
  const rows = sequence(100).flatMap(i => {
    const ownA = i % 2 === 0;
    const base = ownA ? 0.2 : 0.7;
    const ids = { ...familyRow, itemId: String(i), familyA: ownA ? 'alpha' : 'beta', familyB: ownA ? 'beta' : 'alpha' };
    return [
      { ...ids, outcome: base + (ownA ? 1 : -1) * (i < 50 ? 0.1 : 0.3) },
      { ...ids, judgeId: 'external', judgeFamily: 'gamma', outcome: base },
    ];
  });
  const result = arena.estimateSelfPreference(rows);
  const own = result.judges[0]!;
  assert.equal(own.matched, 100);
  close(own.lift!, 0.2);
  close(own.standardError!, 0.1 / Math.sqrt(99));
  close(own.zScore!, 2 * Math.sqrt(99));
  assert.equal(result.judges[1]!.lift, null);
  close(result.consensus[1]!.probabilityA!, 0.7);
});

test('consensus aligns reversed controls and excludes judges related to either side', () => {
  const result = arena.estimateSelfPreference([
    { ...familyRow, outcome: A },
    { ...familyRow, outcome: B, judgeId: 'rival', judgeFamily: 'beta' },
    { ...familyRow, outcome: A, familyA: 'beta', familyB: 'alpha', judgeId: 'other', judgeFamily: 'gamma' },
    { ...familyRow, outcome: T, judgeId: 'fourth', judgeFamily: 'delta' },
  ]);
  assert.equal(result.consensus[0]!.probabilityA, 0.25);
  assert.equal(result.consensus[0]!.controls, 2);
  assert.equal(result.judges[0]!.lift, 0.75);
  assert.equal(result.judges[1]!.lift, 0.25);
  assert.equal(result.judges[1]!.standardError, null);
});

test('matched contrasts use item weights and abstain for same-family or unmatched items', () => {
  const result = arena.estimateSelfPreference([
    { ...familyRow, outcome: 1 },
    ...sequence(5).map(i => ({ ...familyRow, outcome: 0, judgeId: String(i), judgeFamily: 'other' })),
    { ...familyRow, itemId: 'two', outcome: 0 },
    { ...familyRow, itemId: 'two', outcome: 1, judgeId: '0', judgeFamily: 'other' },
    { ...familyRow, itemId: 'three', outcome: 1 },
    { ...familyRow, itemId: 'four', familyB: 'alpha', outcome: 1 },
  ]);
  const own = result.judges[0]!;
  assert.equal(own.eligible, 3);
  assert.equal(own.matched, 2);
  close(own.lift!, 0);
  close(own.standardError!, 1);
  assert.equal(result.consensus[2]!.probabilityA, null);
});

test('family estimates reject contradictions, duplicate votes and invalid scores', () => {
  const row = { ...familyRow, outcome: 0 };
  for (const patch of [{}, { judgeFamily: 'other' }, { familyA: 'alien', judgeId: 'other' }, { outcome: NaN, judgeId: 'x' }]) {
    assert.throws(() => arena.estimateSelfPreference([row, { ...row, ...patch }]), RangeError);
  }
  assert.throws(() => arena.estimateSelfPreference([]), RangeError);
});

function plantedPanel() {
  const random = seededRandom(747);
  const labels = [A, T, B] as const;
  const rows: arena.ArenaVote[] = [];
  for (const i of sequence(600)) {
    const truth = i % 3;
    for (const j of sequence(6)) {
      const noisy = j === 5 || random() < 0.08;
      const selection = j === 4 ? (truth + 1) % 3 : noisy ? Math.floor(random() * 3) : truth;
      rows.push({ itemId: String(i), judgeId: String(j), outcome: labels[selection]! });
    }
  }
  return rows;
}

test('ternary EM separates a rotated adversary, noisy judge and good raters', () => {
  const fit = arena.fitDawidSkene(plantedPanel());
  assert.deepEqual(fit.labels, [A, T, B]);
  assert.ok(fit.judges[0]!.accuracy > 0.9);
  assert.equal(fit.judges[4]!.reliability, 'adversarial');
  assert.ok(fit.judges[4]!.accuracy < 0.02);
  close(fit.judges[5]!.accuracy, 1 / 3, 0.06);
  for (const [k, row] of fit.judges[4]!.confusionMatrix.entries()) assert.ok(row[(k + 1) % 3]! > 0.98);
  assert.ok(fit.items.filter((item, i) => item.predictedLabel === fit.labels[i % 3]).length > 590);
  for (const p of fit.priors) close(p, 1 / 3, 0.01);
});

test('EM certificate checks true likelihood and posterior normalization on every item', () => {
  const rows = plantedPanel();
  const fit = arena.fitDawidSkene(rows);
  assert.ok(fit.certificate.converged && fit.certificate.monotone);
  assert.ok(Math.abs(fit.certificate.lastChange!) <= fit.certificate.tolerance);
  const history = fit.logLikelihoodHistory;
  assert.ok(history.length > 2);
  history.slice(1).forEach((value, i) => assert.ok(value + 1e-10 >= history[i]!));
  for (const judge of fit.judges) for (const row of judge.confusionMatrix) close(row.reduce((a, b) => a + b), 1);
  let likelihood = 0;
  fit.items.forEach((item, i) => {
    const mass = fit.priors.map((prior, k) => fit.judges.reduce((v, judge, j) => {
      const observed = fit.labels.indexOf(rows[6 * i + j]!.outcome);
      return v * judge.confusionMatrix[k]![observed]!;
    }, prior));
    const total = mass.reduce((a, b) => a + b);
    item.posterior.forEach((p, k) => close(p, mass[k]! / total));
    likelihood += Math.log(total);
  });
  close(fit.logLikelihood, likelihood, 1e-8);
  close(history.at(-1)!, likelihood, 1e-8);
});

test('binary EM matches the unanimous marginal likelihood and retains sparse items', () => {
  const rows = [A, A, A, B] as const;
  const votes = rows.flatMap((outcome, i) => sequence(i ? 3 : 1).map(j => ({ itemId: String(i), judgeId: String(j), outcome })));
  const fit = arena.fitDawidSkene(votes, { binary: true });
  assert.deepEqual(fit.priors, [0.75, 0.25]);
  close(fit.logLikelihood, 3 * Math.log(0.75) + Math.log(0.25));
  assert.deepEqual(fit.judges[0]!.confusionMatrix, [[1, 0], [0, 1]]);
  assert.equal(fit.items.length, 4);
  const limited = arena.fitDawidSkene(votes, { maxIterations: 1 });
  assert.equal(limited.certificate.converged, false);
  assert.equal(limited.certificate.lastChange, null);
});

test('EM rejects duplicate votes, illegal binary ties, empty panels and bad tolerances', () => {
  const row: arena.ArenaVote = { itemId: '1', judgeId: '1', outcome: T };
  assert.throws(() => arena.fitDawidSkene([]), RangeError);
  assert.throws(() => arena.fitDawidSkene([row, row]), RangeError);
  assert.throws(() => arena.fitDawidSkene([row], { binary: true }), RangeError);
  assert.throws(() => arena.fitDawidSkene([row], { tolerance: NaN }), RangeError);
});

test('HT and Hajek recover equal-sized strata under 9:1 sampling imbalance', () => {
  const rows = sequence(10).map(i => ({ propensity: i === 0 ? 0.1 : 0.9, outcome: Number(i === 0) }));
  const result = arena.estimateIPW(rows, { populationSize: 20 });
  close(result.horvitzThompson, 0.5);
  close(result.hajek, 0.5);
  close(result.totalWeight, 20);
  close(result.effectiveSampleSize, 3.6);
  assert.equal(result.aipw, null);
});

test('enumerating the sampling distribution proves HT and AIPW unbiased with misspecified predictions', () => {
  let ht = 0, augmented = 0;
  for (const mask of sequence(4)) {
    const a = !!(mask & 1), b = !!(mask & 2);
    const mass = (a ? 0.05 : 0.95) * (b ? 0.8 : 0.2);
    const fit = arena.estimateIPW([
      { propensity: 1, outcome: T, prediction: 0.9 },
      { propensity: 0.25, judgePropensity: 0.2, outcome: a ? A : null, prediction: 0.1 },
      { propensity: 0.8, outcome: b ? B : null, prediction: 0.75 },
    ]);
    ht += mass * fit.horvitzThompson;
    augmented += mass * fit.aipw!;
    if (a) assert.ok(fit.horvitzThompson > 1 && fit.aipw! > 1);
  }
  close(ht, 0.5);
  close(augmented, 0.5);
});

test('perfect AIPW prediction survives wrong propensities and compact input', () => {
  const rows = [{ outcome: 1, prediction: 1, propensity: 0.2 }];
  const compact = arena.estimateIPW(rows, { populationSize: 2, populationPredictionMean: 0.5 });
  const full = arena.estimateIPW([...rows, { outcome: null, prediction: 0, propensity: 1 }]);
  assert.deepEqual(full, compact);
  close(full.aipw!, 0.5);
  close(full.horvitzThompson, 2.5);
  close(full.hajek, 1);
});

test('IPW clips the joint propensity and reports observed weight concentration', () => {
  const rows = [{ outcome: 1, propensity: 0.1, judgePropensity: 0.5 }, { outcome: 0, propensity: 0.5 }];
  const fit = arena.estimateIPW(rows, { minPropensity: 0.25 });
  assert.deepEqual(fit.clipping, { floor: 0.25, clipped: 1, fraction: 0.5, maxWeight: 4, minObservedPropensity: 0.05 });
  close(fit.effectiveSampleSize, 36 / 20);
  close(fit.hajek, 2 / 3);
});

test('invalid sampling frames, broken positivity and partial outcome models are rejected', () => {
  const row = { propensity: 1, outcome: 0 };
  for (const propensity of [NaN, 0, -1, 1.01, Infinity]) {
    assert.throws(() => arena.estimateIPW([{ ...row, propensity }], { minPropensity: 0.1 }), RangeError);
  }
  assert.throws(() => arena.estimateIPW([]), RangeError);
  assert.throws(() => arena.estimateIPW([{ ...row, outcome: null }]), RangeError);
  assert.throws(() => arena.estimateIPW([row, row], { populationSize: 1 }), RangeError);
  assert.throws(() => arena.estimateIPW([row, { ...row, prediction: 0.1 }]), RangeError);
  assert.throws(() => arena.estimateIPW([{ ...row, prediction: 1 }], { populationSize: 2 }), RangeError);
});

function verbosityRows(scores: number[]) {
  return scores.map((score, i) => ({ lenA: i, lenB: scores.length - 1 - i, score }));
}

test('OLS gives the exact slope, intercept, t statistic, R² and centered residuals', () => {
  const fit = arena.fitVerbosityBias(verbosityRows([0.3, 0.4, 0.8]), { feature: 'normalized' });
  close(fit.slope, 0.25);
  close(fit.intercepts[0]!.value, 0.5);
  close(fit.standardError!, Math.sqrt(0.015 / 2));
  close(fit.statistic!, 0.25 / Math.sqrt(0.015 / 2));
  close(fit.rSquared!, 1 - 0.015 / 0.14);
  [0.55, 0.4, 0.55].forEach((p, i) => close(fit.debiasedProbabilities[i]!, p));
});

test('ridge shrinks the length slope without shrinking the intercept and uses sandwich SE', () => {
  const fit = arena.fitVerbosityBias(verbosityRows([0.3, 0.4, 0.8]), { feature: 'normalized', ridge: 2 });
  close(fit.slope, 0.125);
  close(fit.intercepts[0]!.value, 0.5);
  close(fit.standardError!, Math.sqrt(0.04625 / 1.25 * 2 / 16));
});

test('joint length features recover planted coefficients and leave extra covariates intact', () => {
  const rows = sequence(60).map(i => {
    const lenA = i % 8, lenB = 1 + i % 5, c = i % 3;
    const score = 0.4 + 0.09 * Math.log((lenA + 1) / (lenB + 1)) + 0.1 * (lenA - lenB) / (lenA + lenB) + 0.06 * c;
    return { lenA, lenB, score, covariates: [c] };
  });
  const fit = arena.fitVerbosityBias(rows, { feature: 'both' });
  [0.09, 0.1, 0.06].forEach((v, j) => close(fit.coefficients[j]!, v));
  fit.debiasedProbabilities.forEach((v, i) => close(v, 0.4 + 0.06 * (i % 3)));
});

test('within-pair regression removes between-pair confounding', () => {
  const rows = sequence(20).map(i => {
    const lenA = 1 + i, lenB = 10, pairId = String(i < 10);
    return { lenA, lenB, pairId, score: (i < 10 ? 0.75 : 0.25) + 0.1 * Math.log((lenA + 1) / 11) };
  });
  assert.ok(arena.fitVerbosityBias(rows).slope < 0);
  const fit = arena.fitVerbosityBias(rows, { fixedEffects: true });
  close(fit.slope, 0.1);
  fit.debiasedProbabilities.forEach((p, i) => close(p, i < 10 ? 0.75 : 0.25));
});

test('logistic grouped binary outcomes give log odds, Fisher z and probability-scale residuals', () => {
  const rows = sequence(10).flatMap(i => verbosityRows([Number(i < 2), Number(i < 5), Number(i < 8)]));
  const fit = arena.fitVerbosityBias(rows, { link: 'logistic', feature: 'normalized' });
  assert.ok(fit.converged);
  close(fit.slope, Math.log(4));
  close(fit.standardError!, 1 / Math.sqrt(3.2));
  close(fit.statistic!, Math.log(4) * Math.sqrt(3.2));
  close(fit.debiasedProbabilities[2]!, 0.7);
  close(fit.debiasedProbabilities.at(-3)!, 0.3);
});

test('BTL probability offsets adjust the linear target and logistic log odds', () => {
  for (const link of ['linear', 'logistic'] as const) {
    const rows = sequence(20).map(i => {
      const lenA = i + 2, lenB = 10, btlProbability = i < 10 ? 0.4 : 0.6;
      const effect = 0.2 * Math.log((lenA + 1) / 11);
      const score = link === 'linear' ? btlProbability + effect
        : 1 / (1 + (1 - btlProbability) / btlProbability * Math.exp(-effect));
      return { lenA, lenB, score, btlProbability };
    });
    const fit = arena.fitVerbosityBias(rows, { link });
    close(fit.slope, 0.2);
    fit.debiasedProbabilities.forEach((p, i) => close(p, rows[i]!.btlProbability));
  }
});

test('separation stays uncertified without ridge and has an analytic penalized optimum', () => {
  const rows = verbosityRows([0, 1]);
  const options = { link: 'logistic', feature: 'normalized' } as const;
  const separated = arena.fitVerbosityBias(rows, { ...options, maxIterations: 35 });
  assert.equal(separated.converged, false);
  assert.equal(separated.standardError, null);
  const ridge = 0.5 / Math.log(3);
  const fit = arena.fitVerbosityBias(rows, { ...options, ridge });
  assert.ok(fit.converged);
  close(fit.slope, Math.log(3));
  close(fit.standardError!, Math.sqrt(0.375) / (0.375 + ridge));
});

test('debiased scores clamp both tails and retain the zero-length case', () => {
  const rows = [1, 0, 0, 1, 1, 0].map((score, i) => ({ score, lenA: Number(i >= 3), lenB: Number(i < 3) }));
  rows.push({ score: 0.5, lenA: 0, lenB: 0 });
  const fit = arena.fitVerbosityBias(rows, { feature: 'normalized' });
  close(fit.slope, 1 / 6);
  assert.equal(fit.debiasedProbabilities[0], 1);
  assert.equal(fit.debiasedProbabilities[5], 0);
  assert.equal(fit.debiasedProbabilities[6], 0.5);
});

test('saturated OLS and constant scores report unidentified diagnostics explicitly', () => {
  const fit = arena.fitVerbosityBias(verbosityRows([0.25, 0.75]));
  assert.equal(fit.standardError, null);
  assert.equal(fit.statistic, null);
  assert.equal(arena.fitVerbosityBias(verbosityRows([0.1, 0.1, 0.1])).rSquared, null);
});

test('rank-deficient length designs need ridge', () => {
  const rows = [{ lenA: 3, lenB: 3, score: 0 }, { lenA: 5, lenB: 5, score: 1 }];
  assert.throws(() => arena.fitVerbosityBias(rows), RangeError);
  assert.throws(() => arena.fitVerbosityBias(sequence(20).map(i => ({ lenA: 3, lenB: 6, score: i % 2 }))), RangeError);
  const fit = arena.fitVerbosityBias(rows, { ridge: 1 });
  close(fit.slope, 0);
  assert.equal(fit.statistic, null);
  assert.deepEqual(fit.debiasedProbabilities, [0, 1]);
});

test('verbosity fits reject empty, nonfinite or misaligned inputs and invalid controls', () => {
  const rows = verbosityRows([0.1, 0.2, 0.9]);
  assert.throws(() => arena.fitVerbosityBias([]), RangeError);
  for (const patch of [{ lenA: -1 }, { lenB: NaN }, { score: Infinity }, { covariates: [0] }, { btlProbability: 2 }]) {
    assert.throws(() => arena.fitVerbosityBias([...rows, { ...rows[0]!, ...patch }]), RangeError);
  }
  for (const options of [{ ridge: -1 }, { tolerance: NaN }, { maxIterations: 0 }, { fixedEffects: true }]) {
    assert.throws(() => arena.fitVerbosityBias(rows, options), RangeError);
  }
  assert.throws(() => arena.fitVerbosityBias(verbosityRows([0, 2, 0]), { link: 'logistic' }), RangeError);
  assert.throws(() => arena.fitVerbosityBias([{ ...rows[0]!, btlProbability: 1 }], { link: 'logistic' }), RangeError);
});

test('BTL matches binomial MLE, likelihood, information Laplacian and Elo scale', () => {
  const fit = arena.fitBTL([{ a: 'a', b: 'b', outcome: 0.75, weight: 20 }]);
  assert.ok(fit.converged && fit.certificate.monotone);
  close(fit.theta[0]!, Math.log(3) / 2);
  close(fit.theta[1]!, -Math.log(3) / 2);
  close(fit.elo[0]! - fit.elo[1]!, 400 * Math.log10(3), 1e-8);
  close(fit.logLikelihood, 15 * Math.log(0.75) + 5 * Math.log(0.25));
  close(fit.gradientNorm, 0, 1e-9);
  for (const i of [0, 1]) for (const j of [0, 1]) close(fit.fisher[i]![j]!, i === j ? 3.75 : -3.75);
});

test('split ties and fractional weights pool with reversed comparisons', () => {
  const fit = arena.fitBTL([
    { a: 'z', b: 'x', outcome: 'A_WIN', weight: 1.5 },
    { a: 'x', b: 'z', outcome: 'B_WIN', weight: 0.5 },
    { a: 'z', b: 'x', outcome: 'TIE', weight: 2 },
  ]);
  assert.deepEqual(fit.models, ['x', 'z']);
  close(fit.strengths[1]! / fit.strengths[0]!, 3);
});

test('BTL recovers planted multivariate log strengths up to one common scale', () => {
  const worth = [1, 2, 4, 8, 16];
  const rows = worth.flatMap((w, i) => worth.slice(0, i).map((v, j) => ({
    a: String(i), b: String(j), outcome: w / (w + v), weight: w + v,
  })));
  const fit = arena.fitBTL(rows);
  assert.ok(fit.converged);
  close(fit.theta.reduce((a, b) => a + b), 0);
  fit.theta.forEach((x, i) => close(x, (i - 2) * Math.LN2, 1e-9));
  assert.deepEqual(fit.ranks, [5, 4, 3, 2, 1]);
});

test('directed connectivity detects a one-way cut even if every model wins', () => {
  const rows = [
    { a: 'a', b: 'b', outcome: 0.5 }, { a: 'c', b: 'd', outcome: 0.5 }, { a: 'a', b: 'c', outcome: 1 },
  ];
  assert.throws(() => arena.fitBTL(rows), /strongly connected/);
  assert.throws(() => arena.fitBTL(rows.slice(0, 2)), /strongly connected/);
  assert.throws(() => arena.fitBTL([{ a: 'a', b: 'b', outcome: 0 }]), /strongly connected/);
});

test('BTL ridge stabilizes undefeated and isolated models without adding to reported information', () => {
  const fit = arena.fitBTL([{ a: 'a', b: 'b', outcome: 1 }], { ridge: 0.2, models: ['a', 'b', 'c'] });
  assert.ok(fit.converged);
  const x = fit.theta[0]!;
  close(1 / (1 + Math.exp(2 * x)), 0.2 * x);
  close(fit.theta[2]!, 0);
  close(fit.fisher[0]![0]!, (0.2 * x) * (1 - 0.2 * x));
  close(fit.fisher[2]![2]!, 0);
  close(fit.logLikelihood, -Math.log1p(Math.exp(-2 * x)));
});

test('BTL reports iteration exhaustion independently from likelihood monotonicity', () => {
  const fit = arena.fitBTL([{ a: 'x', b: 'y', outcome: 0.99 }], { maxIterations: 1 });
  assert.equal(fit.iterations, 1);
  assert.ok(!fit.converged && fit.certificate.monotone);
  assert.equal(fit.certificate.objectiveHistory.length, 2);
});

test('BTL rejects invalid weights, labels, identities and hyperparameters', () => {
  const row = { a: 'x', b: 'y', outcome: 0.4 };
  assert.throws(() => arena.fitBTL([]), RangeError);
  for (const bad of [{ weight: NaN }, { weight: 0 }, { b: 'x' }, { outcome: -1 }, { outcome: Infinity }]) {
    assert.throws(() => arena.fitBTL([{ ...row, ...bad }]), RangeError);
  }
  for (const bad of [{ tolerance: NaN }, { ridge: -1 }, { maxIterations: 1.5 }, { models: ['a', 'x'] }]) {
    assert.throws(() => arena.fitBTL([row], bad), RangeError);
  }
});

test('PL recovers a planted distribution over all six permutations and its exact likelihood', () => {
  const worth = [4, 2, 1];
  const rows = worth.flatMap((a, i) => worth.flatMap((b, j) => i === j ? [] : [{
    ranking: [i, j, 3 - i - j].map(String), weight: (a / 7) * (b / (7 - a)),
  }]));
  const fit = arena.fitPlackettLuce(rows);
  assert.ok(fit.converged && fit.certificate.monotone);
  close(fit.gradientNorm, 0, 1e-9);
  fit.strengths.forEach((x, i) => close(x, worth[i]! / 2, 1e-8));
  close(fit.logLikelihood, rows.reduce((s, row) => s + row.weight * Math.log(row.weight), 0));
  const history = fit.certificate.objectiveHistory;
  close(history[0]!, -Math.log(6));
  close(history.at(-1)!, fit.logLikelihood);
  history.slice(1).forEach((value, i) => assert.ok(value + 1e-13 >= history[i]!));
});

test('PL on paired choice sets coincides with BTL for fractional wins', () => {
  const fit = arena.fitPlackettLuce([
    { ranking: ['a', 'b'], weight: 2.5 }, { ranking: ['b', 'a'], weight: 1.5 },
  ]);
  const pair = arena.fitBTL([{ a: 'a', b: 'b', outcome: 0.625, weight: 4 }]);
  close(fit.logLikelihood, pair.logLikelihood);
  close(fit.theta[0]!, pair.theta[0]!);
});

test('PL conditions on each actual choice set in mixed arity data', () => {
  const fit = arena.fitPlackettLuce([
    { ranking: ['x', 'y', 'z'] }, { ranking: ['z', 'x', 'y'] }, { ranking: ['y', 'z', 'x'] },
    { ranking: ['x', 'y'] }, { ranking: ['y', 'x'] },
  ]);
  close(fit.logLikelihood, -3 * Math.log(6) - 2 * Math.log(2));
  for (const x of fit.theta) close(x, 0);
});

test('PL symmetric pseudo-wins recover the penalized two-way odds and keep data likelihood separate', () => {
  const rows = [{ ranking: ['x', 'y'] }];
  assert.throws(() => arena.fitPlackettLuce(rows), /strongly connected/);
  const fit = arena.fitPlackettLuce(rows, { prior: 0.5 });
  close(fit.strengths[0]! / fit.strengths[1]!, 3);
  close(fit.logLikelihood, Math.log(0.75));
  close(fit.certificate.objectiveHistory.at(-1)!, 1.5 * Math.log(0.75) + 0.5 * Math.log(0.25));
});

test('PL rejects malformed lists, repeated models, stale model universes and non-finite penalties', () => {
  for (const ranking of [[], ['x'], ['a', 'a'], ['x', 'y', 'x']]) {
    assert.throws(() => arena.fitPlackettLuce([{ ranking }], { prior: 1 }), RangeError);
  }
  const rows = [{ ranking: ['x', 'y'] }];
  assert.throws(() => arena.fitPlackettLuce(rows, { prior: Infinity }), RangeError);
  assert.throws(() => arena.fitPlackettLuce(rows, { prior: 1, models: ['x', 'x', 'y'] }), RangeError);
});

test('BTL bootstrap is seeded and reflects percentile endpoints for basic intervals', () => {
  const rows = [0, 0.2, 0.4, 0.9, 1, 1].map(outcome => ({ a: 'a', b: 'b', outcome }));
  const options = { repetitions: 31, seed: 35, level: 0.8 };
  const result = arena.bootstrapBTL(rows, options);
  assert.deepEqual(result, arena.bootstrapBTL(rows, options));
  assert.notDeepEqual(result.intervals, arena.bootstrapBTL(rows, { ...options, seed: 42 }).intervals);
  for (const row of result.intervals) {
    for (const ci of [row.theta, row.strength, row.elo]) {
      close(ci.basic.lower + ci.percentile.upper, 2 * ci.estimate);
      close(ci.basic.upper + ci.percentile.lower, 2 * ci.estimate);
      assert.ok(ci.percentile.upper > ci.percentile.lower);
    }
    close(row.elo.percentile.lower, 1500 + 400 * row.theta.percentile.lower / Math.LN10);
    assert.deepEqual(row.rank.percentile, { lower: 1, upper: 2 });
    assert.ok(row.rank.basic.lower >= 1 && row.rank.basic.upper <= 2);
  }
});

test('PL bootstrap resamples whole lists and preserves omitted model indices', () => {
  const rows = [{ ranking: ['b', 'c', 'a'] }, { ranking: ['a', 'd'] }];
  const options = { repetitions: 12, seed: 123 };
  const result = arena.bootstrapPlackettLuce(rows, options);
  assert.deepEqual(result, arena.bootstrapPlackettLuce(rows, options));
  assert.deepEqual(result.intervals.map(x => x.model), ['a', 'b', 'c', 'd']);
  for (const row of result.intervals) assert.ok(Number.isFinite(row.strength.percentile.upper));
});

test('ranking bootstrap rejects invalid simulation options and unconverged fits', () => {
  const rows = [{ a: 'a', b: 'b', outcome: 0.9 }];
  for (const bad of [{ seed: -1 }, { level: 1 }, { repetitions: 0 }, { maxIterations: 1 }]) {
    assert.throws(() => arena.bootstrapBTL(rows, bad), RangeError);
  }
});

test('95% nearest-rank bootstrap uses order statistics 1 and 39 among 40 draws', () => {
  const rows = [0.2, 0.4, 0.6, 0.8].map(outcome => ({ a: 'a', b: 'b', outcome }));
  const result = arena.bootstrapBTL(rows, { ridge: 0, seed: 1, repetitions: 40 });
  // Seed 1 gives resampled mean win rates 0.25, 0.30, ..., 0.70, 0.75.
  const ci = result.intervals[0]!.theta.percentile;
  close(ci.lower, Math.log(0.25 / 0.75) / 2);
  close(ci.upper, Math.log(0.70 / 0.30) / 2);
});

const designFit = {
  models: ['a', 'b', 'c'], theta: [-1, -1, 2], fisher: [[1, -1, 0], [-1, 1, 0], [0, 0, 0]],
};

test('Fisher D and A optima differ on a disconnected Laplacian', () => {
  const d = arena.selectFisherPairs(designFit, { ridge: 1 }).pairs[0]!;
  const a = arena.selectFisherPairs(designFit, { ridge: 1, criterion: 'a-optimal' }).pairs[0]!;
  assert.equal(d.b, 'b');
  assert.equal(a.b, 'c');
  close(d.variance, 2 / 3);
  close(d.weight, 0.25);
  close(d.logDetGain, Math.log(7 / 6));
  close(d.traceReduction, 1 / 21);
  assert.ok(d.logDetGain > a.logDetGain && d.traceReduction < a.traceReduction);
});

test('Sherman–Morrison batch matches full cofactor inversion, log determinant and trace', () => {
  const fit = structuredClone(designFit);
  const { pairs, information, inverseInformation } = arena.selectFisherPairs(fit, { ridge: 1, batchSize: 3 });
  assert.deepEqual(fit, designFit);
  assert.equal(pairs.length, 3);
  const [a, b, c] = information[0]! as [number, number, number];
  const [, d, e] = information[1]! as [number, number, number];
  const f = information[2]![2]!;
  const det = a * d * f + 2 * b * c * e - a * e ** 2 - d * c ** 2 - f * b ** 2;
  const adj = [
    [d * f - e * e, c * e - b * f, b * e - c * d],
    [c * e - b * f, a * f - c * c, b * c - a * e],
    [b * e - c * d, b * c - a * e, a * d - b * b],
  ];
  adj.forEach((row, i) => row.forEach((x, j) => close(inverseInformation[i]![j]!, x / det)));
  close(pairs.reduce((s, p) => s + p.logDetGain, 0), Math.log(det / 3));
  close(pairs.reduce((s, p) => s + p.traceReduction, 0), 7 / 3 - adj.reduce((s, r, i) => s + r[i]! / det, 0));
});

test('greedy updates pick disjoint pairs when starting from equal strengths and zero information', () => {
  const fit = { models: ['a', 'b', 'c', 'd'], theta: [0, 0, 0, 0], fisher: sequence(4).map(() => [0, 0, 0, 0]) };
  const batch = arena.selectFisherPairs(fit, { batchSize: 2 });
  assert.deepEqual(batch.pairs.map(p => p.a + p.b), ['ab', 'cd']);
});

test('top-k compares across the boundary even when the closest ratings are on one side', () => {
  const fit = { ...designFit, theta: [2, 1.99, -3.99] };
  const top = arena.selectFisherPairs(fit, { criterion: 'top-k', topK: 2 }).pairs[0]!;
  assert.deepEqual([top.a, top.b], ['b', 'c']);
  assert.equal(arena.selectFisherPairs(fit, { criterion: 'closest' }).pairs[0]!.b, 'b');
});

test('maximum uncertainty chooses the largest contrast variance even for distant ratings', () => {
  const pair = arena.selectFisherPairs(designFit, { criterion: 'uncertainty', ridge: 1 }).pairs[0]!;
  assert.equal(pair.b, 'c');
  close(pair.variance, 5 / 3);
});

test('budget rules out unaffordable candidates and stops when funds are exhausted', () => {
  const candidates = [{ a: 'a', b: 'b', cost: 5 }, { a: 'b', b: 'c', cost: 2 }, { a: 'a', b: 'c', cost: 2 }];
  const batch = arena.selectFisherPairs(designFit, { candidates, ridge: 1, batchSize: 4, budget: 3 });
  assert.equal(batch.spent, 2);
  assert.equal(batch.pairs.length, 1);
  assert.equal(batch.pairs[0]!.b, 'c');
  assert.equal(arena.selectFisherPairs(designFit, { budget: 0 }).pairs.length, 0);
});

test('Fisher design rejects malformed inputs, bad costs and repeated candidates', () => {
  const select = arena.selectFisherPairs;
  for (const options of [{ budget: NaN }, { batchSize: 1.5 }, { ridge: 0 }, { topK: 3 }]) {
    assert.throws(() => select(designFit, options), RangeError);
  }
  for (const candidates of [[{ a: 'a', b: 'a' }], [{ a: 'a', b: 'b', cost: -1 }], [{ a: 'z', b: 'b' }],
    [{ a: 'a', b: 'b' }, { a: 'b', b: 'a' }]]) {
    assert.throws(() => select(designFit, { candidates }), RangeError);
  }
  assert.throws(() => select({ ...designFit, theta: [0, 0, NaN] }), RangeError);
  assert.throws(() => select({ ...designFit, fisher: [[0], [1], [1]] }), RangeError);
  assert.throws(() => select({ ...designFit, fisher: [[1, 0, 0], [1, 1, 0], [0, 0, 1]] }), RangeError);
});

function arenaTournament(n: number, won: (i: number, j: number) => boolean): arena.PairwiseComparison[] {
  return sequence(n).flatMap(i => sequence(i).map(j => ({ a: String(j), b: String(i), outcome: Number(won(j, i)) })));
}

function slaterCost(rows: arena.PairwiseComparison[], order: string[]) {
  return rows.filter(r => (order.indexOf(r.a) < order.indexOf(r.b)) !== (r.outcome === 1)).length;
}

test('directed triangle has Kendall zeta zero and one reversal with a witness', () => {
  const triangle = arenaTournament(3, (i, j) => j - i === 1);
  const report = arena.analyzeTransitivity(triangle);
  assert.equal(report.zeta, 0);
  assert.equal(report.cycles, 1);
  assert.deepEqual(report.slater, { exact: true, lowerBound: 1, upperBound: 1, order: ['0', '1', '2'] });
  assert.equal(slaterCost(triangle, report.slater.order), 1);
});

test('odd regular tournament and even near-regular tournament attain their cycle maxima', () => {
  for (const n of [4, 5]) {
    const report = arena.analyzeTransitivity(arenaTournament(n, (i, j) => j - i <= 2));
    assert.equal(report.cycles, n === 4 ? 2 : 5);
    assert.equal(report.zeta, 0);
  }
});

test('weighted majorities collapse reversed pairs, split ties and count each cycle once', () => {
  const rows = arenaTournament(4, () => true);
  rows.push({ a: '2', b: '0', outcome: 0.8, weight: 2 }, { a: '3', b: '0', outcome: 'TIE', weight: 20 });
  const result = arena.analyzeTransitivity(rows);
  assert.equal(result.complete, true);
  assert.equal(result.cycles, 1);
  assert.equal(result.zeta, 0.5);
});

test('missing or tied arcs do not count as wins and zeta is unavailable', () => {
  const report = arena.analyzeTransitivity([
    { a: 'a', b: 'b', outcome: 1 }, { a: 'b', b: 'c', outcome: 1 },
    { a: 'c', b: 'd', outcome: 1 }, { a: 'd', b: 'a', outcome: 1 },
    { a: 'c', b: 'a', outcome: 0 }, { a: 'a', b: 'c', outcome: 0 },
  ]);
  assert.equal(report.cycles, 0);
  assert.equal(report.missingPairs, 1);
  assert.equal(report.tiedPairs, 1);
  assert.equal(report.zeta, null);
  assert.equal(report.slater.upperBound, 1); // Chordless four-cycle.
  assert.equal(arena.analyzeTransitivity([{ a: 'a', b: 'b', outcome: 1 }]).zeta, null);
});

test('Slater DP agrees with exhaustive search over every six-model order', () => {
  const random = seededRandom(42);
  const rows = arenaTournament(6, () => random() < 0.5);
  const { models, slater } = arena.analyzeTransitivity(rows);
  function brute(prefix: string[], rest: string[]): number {
    if (!rest.length) return slaterCost(rows, prefix);
    return Math.min(...rest.map(id => brute([...prefix, id], rest.filter(v => v !== id))));
  }
  assert.equal(slater.exact, true);
  assert.equal(slaterCost(rows, slater.order), brute([], models));
  assert.equal(slater.lowerBound, slaterCost(rows, slater.order));
});

test('Slater DP at 15 models returns the unique transitive ordering', () => {
  const report = arena.analyzeTransitivity(arenaTournament(15, () => true));
  assert.equal(report.zeta, 1);
  assert.equal(report.slater.upperBound, 0);
  assert.deepEqual(report.slater.order, sequence(15).map(String));
});

test('disjoint triangle packing certifies the optimum for six cyclic blocks above the DP limit', () => {
  const rows = arenaTournament(18, (i, j) => i % 3 !== 0 || j !== i + 2);
  const { slater } = arena.analyzeTransitivity(rows);
  assert.equal(slater.lowerBound, 6);
  assert.equal(slater.upperBound, 6);
  assert.equal(slaterCost(rows, slater.order), 6);
  assert.deepEqual(arena.analyzeTransitivity(rows.reverse()).slater, slater);
});

test('large Slater witness is locally optimal under every insertion and bounds are ordered', () => {
  const random = seededRandom(149);
  const rows = arenaTournament(16, () => random() < 0.5);
  const { slater } = arena.analyzeTransitivity(rows);
  assert.ok(slater.lowerBound > 0 && slater.lowerBound <= slater.upperBound);
  assert.equal(slaterCost(rows, slater.order), slater.upperBound);
  for (const i of sequence(16)) for (const j of sequence(16)) {
    const order = [...slater.order];
    order.splice(j, 0, order.splice(i, 1)[0]!);
    assert.ok(slaterCost(rows, order) >= slater.upperBound);
  }
});

test('transitivity rejects empty, invalid and self comparisons', () => {
  assert.throws(() => arena.analyzeTransitivity([]), RangeError);
  assert.throws(() => arena.analyzeTransitivity([{ a: 'a', b: 'a', outcome: 0 }]), RangeError);
  assert.throws(() => arena.analyzeTransitivity([{ a: 'a', b: 'b', outcome: NaN }]), RangeError);
});

test('BTL calibration pools opposite orientations, separates trial from rate error and uses cross entropy', () => {
  const rows: arena.PairwiseComparison[] = [
    { a: 'x', b: 'y', outcome: A, weight: 3 },
    { a: 'y', b: 'x', outcome: A },
  ];
  const fit = arena.evaluateBTLCalibration(rows, { models: ['y', 'x'], theta: [0, 0] });
  assert.equal(fit.pairs.length, 1);
  close(fit.pairs[0]!.observed, 0.75);
  close(fit.brier, 0.0625);
  close(fit.trialBrier, 0.25);
  close(fit.ece, 0.25);
  close(fit.logLoss, Math.LN2);
  const fitted = arena.evaluateBTLCalibration(rows, arena.fitBTL(rows));
  close(fitted.ece, 0);
  close(fitted.brier, 0);
  close(fitted.trialBrier, 3 / 16);
  close(fitted.logLoss, -0.75 * Math.log(0.75) - 0.25 * Math.log(0.25));
});

test('ECE allows opposite residuals to cancel only within bins, weighted by exposure', () => {
  const fit = { models: ['a', 'b', 'c'], theta: [0, Math.log(3), -Math.log(3)] };
  const rows = [{ a: 'a', b: 'b', outcome: 0.5 }, { a: 'a', b: 'c', outcome: 0.5, weight: 3 }];
  close(arena.evaluateBTLCalibration(rows, fit, 1).ece, 0.125);
  close(arena.evaluateBTLCalibration(rows, fit, 2).ece, 0.25);
  close(arena.evaluateBTLCalibration(rows, fit).brier, 0.0625);
});

test('calibration handles saturated logits and rejects invalid model indices and bins', () => {
  const fit = { models: ['x', 'y'], theta: [500, -500] };
  const rows = [{ a: 'x', b: 'y', outcome: 0 }];
  close(arena.evaluateBTLCalibration(rows, fit).logLoss, 1000);
  assert.throws(() => arena.evaluateBTLCalibration(rows, fit, 0), RangeError);
  assert.throws(() => arena.evaluateBTLCalibration(rows, { ...fit, theta: [0, NaN] }), RangeError);
  assert.throws(() => arena.evaluateBTLCalibration(rows, { ...fit, models: ['x', 'x'] }), RangeError);
  assert.throws(() => arena.evaluateBTLCalibration(rows, { ...fit, models: ['z', 'x'] }), RangeError);
});

function auditPanel() {
  const rows: arena.ArenaJudgment[] = [];
  // A:B:C worth 9:3:1, orthogonal length differences and alternating displays.
  for (const [a, b, wins] of [['a', 'b', 3], ['b', 'c', 3], ['a', 'c', 9]] as const) {
    for (const i of sequence(wins + 1)) for (const len of [5, 15]) {
      for (const [j, family] of ['a', 'other', 'independent'].entries()) {
        const flipped = j === 1;
        const outcome = (i < wins) !== flipped ? A : B;
        rows.push({
          itemId: [a, b, i, len].join('/'), judgeId: String(j), judgeFamily: family,
          a: flipped ? b : a, b: flipped ? a : b, familyA: flipped ? b : a, familyB: flipped ? a : b,
          lenA: flipped ? 10 : len, lenB: flipped ? len : 10,
          outcome, reverse: outcome === A ? B : A, prediction: outcome === A ? 1 : 0,
        });
      }
    }
  }
  return rows;
}

test('complete audit aligns reversed judges once and passes a planted calibrated panel', () => {
  const rows = auditPanel();
  const report = arena.auditJudgeArena(rows, { btl: { ridge: 0 }, em: { binary: true } });
  assert.equal(report.status, 'pass');
  assert.ok(report.flags.every(flag => flag.status === 'pass'));
  assert.equal(report.counts.items, 36);
  assert.equal(report.counts.votes, 108);
  assert.equal(report.position!.agreements, 108);
  close(report.verbosity!.slope, 0);
  close(report.selfPreference!.judges[0]!.lift!, 0);
  assert.equal(report.selfPreference!.judges[0]!.matched, 28);
  assert.ok(report.dawidSkene.judges.every(j => j.accuracy === 1));
  assert.equal(report.ipw.effectiveSampleSize, 108);
  close(report.ipw.aipw!, 5 / 6);
  close(report.btl.theta[0]!, Math.log(3));
  close(report.calibration.ece, 0);
  assert.equal(report.transitivity.zeta, 1);
  assert.deepEqual(rows, auditPanel());
});

test('audit fails strong position bias and carries consolidated ties through BTL and EM', () => {
  const rows = auditPanel().map(row => ({ ...row, outcome: A, reverse: A } as const));
  const result = arena.auditJudgeArena(rows);
  assert.equal(result.status, 'fail');
  assert.ok(result.flags.some(f => f.status === 'fail' && f.action.includes('swaps')));
  assert.equal(result.position!.firstFlips, 108);
  assert.deepEqual(result.dawidSkene.priors, [0, 1, 0]);
  assert.ok(result.btl.theta.every(x => x === 0));
  close(result.ipw.hajek, 0.5);
  assert.equal(result.transitivity.tiedPairs, 3);
});

test('audit warns on unavailable evidence instead of reporting a spurious zero bias', () => {
  const result = arena.auditJudgeArena([
    { itemId: 'x', judgeId: 'j', a: 'a', b: 'b', outcome: A, lenA: 1, lenB: 2 },
  ]);
  assert.equal(result.status, 'warn');
  assert.equal(result.verbosity, null);
  assert.equal(result.position, null);
  assert.equal(result.selfPreference, null);
  assert.ok(result.flags.filter(f => f.value === null).every(f => f.status === 'warn'));
  assert.ok(result.btl.converged && result.btl.ridge > 0);
});

test('audit propagates iteration exhaustion and skewed assignment into actionable failures', () => {
  const rows = auditPanel().map((row, i) => ({ ...row, judgePropensity: i ? 1 : 0.0001 }));
  const result = arena.auditJudgeArena(rows, { btl: { maxIterations: 1 }, em: { maxIterations: 1 } });
  assert.equal(result.status, 'fail');
  assert.ok(result.ipw.effectiveSampleSize < 2);
  for (const name of ['EM uncertified', 'BTL unconverged', 'ESS loss']) {
    const flag = result.flags.find(f => f.check === name)!;
    assert.equal(flag.status, 'fail');
    assert.notEqual(flag.action, 'No action');
  }
});

test('audit rejects partial metadata, changing item membership and invalid lengths', () => {
  const row: arena.ArenaJudgment = { itemId: 'i', judgeId: 'r', a: 'a', b: 'b', outcome: T };
  assert.throws(() => arena.auditJudgeArena([]), RangeError);
  for (const patch of [{ lenA: 0 }, { judgeFamily: 'x' }, { lenA: 0, lenB: -1 }, { b: 'c' }, { a: 'x' }]) {
    assert.throws(() => arena.auditJudgeArena([row, { ...row, judgeId: 's', ...patch }]), RangeError);
  }
});

test('audit uses the fitted log ratio to detect lack of within-pair variation', () => {
  const vote = { a: 'x', b: 'y', judgeId: 'j', outcome: A } as const;
  const report = arena.auditJudgeArena([
    { ...vote, itemId: '1', lenA: 1, lenB: 0 },
    { ...vote, itemId: '2', lenA: 5, lenB: 2 },
  ]);
  assert.equal(report.verbosity, null);
  assert.equal(report.counts.lengths, 2);
});

test('three identical decimal contrasts have zero standard error and no defined z-score', () => {
  const own = arena.estimateSelfPreference(sequence(3).flatMap(i => [
    { ...familyRow, itemId: String(i), outcome: 0.1 },
    { ...familyRow, itemId: String(i), outcome: 0, judgeId: 'control', judgeFamily: 'gamma' },
  ])).judges[0]!;
  assert.equal(own.lift, 0.1);
  assert.equal(own.standardError, 0);
  assert.equal(own.zScore, null);
});

test('audit prevents double alignment when family IDs contradict model IDs', () => {
  const row: arena.ArenaJudgment = { ...familyRow, a: 'x', b: 'y', outcome: A };
  assert.throws(() => arena.auditJudgeArena([
    row, { ...row, familyA: 'beta', familyB: 'alpha', judgeId: 'other', judgeFamily: 'external' },
  ]), /Inconsistent candidate model family/);
});

test('BTL and trial loss retain an opposing win smaller than an ulp of total exposure', () => {
  const rows = [{ a: 'x', b: 'y', outcome: 1, weight: 1e18 }, { a: 'y', b: 'x', outcome: 1 }];
  const fit = arena.fitBTL(rows);
  assert.ok(fit.converged);
  close(fit.theta[0]! - fit.theta[1]!, Math.log(1e18));
  close(fit.gradientNorm, 0);
  const metrics = arena.evaluateBTLCalibration(rows, fit);
  close(metrics.logLoss * 1e18, -fit.logLikelihood);
  close(metrics.trialBrier * 1e18, 1);
});

test('audit marks latent error unavailable for judges with no overlapping items', () => {
  const votes = sequence(3).map(i => ({ a: 'a', b: 'b', itemId: String(i), judgeId: String(i), outcome: T } as const));
  const result = arena.auditJudgeArena(votes);
  const flags = result.flags.filter(f => f.check.startsWith('latent error'));
  assert.equal(flags.length, 3);
  assert.ok(flags.every(f => f.status === 'warn' && f.value === null));
});
