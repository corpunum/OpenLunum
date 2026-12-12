import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  logSigmoid, sigmoid, schulmanK3, estimateKl, computeDpo, computeIpo, computeKto,
  verifyPreferenceOptimization as verify, normalizeText, tokenize, shingles, compareOverlap,
  minHashSignature, minHashJaccard, minHashError, lshCollision, createLshIndex, scanContamination,
  competence, replayMix, allocateBudget, transitionStage, scheduleCurriculum, sampleCurriculum,
  verifyDomainQuotas, evaluateUnumMindCurriculumDpoGate as suite,
  type Pacing, type CurriculumDpoGateInput,
} from '../unummind-curriculum-dpo.js';

function close(actual: number, expected: number, tolerance = 1e-12) {
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} != ${expected}`);
}

function score(ratio: number) {
  return { logPi: Math.min(0, ratio), logRef: Math.min(0, -ratio) };
}

const pair = (w: number, l: number) => ({ chosen: score(w), rejected: score(l) });
const sample = (ratio: number, desirable: boolean) => ({ ...score(ratio), desirable });
const limits = { minRewardAccuracy: 0.75, maxKl: 1, maxDisplacement: 0.1 };

test('sigmoid and log sigmoid have finite exact tails at ±1000', () => {
  assert.equal(logSigmoid(1000), 0);
  assert.equal(logSigmoid(-1000), -1000);
  assert.equal(sigmoid(1000), 1);
  assert.equal(sigmoid(-1000), 0);
  assert.equal(sigmoid(0), 0.5);
  close(logSigmoid(0), -Math.LN2);
  assert.ok(logSigmoid(40) < 0 && sigmoid(-710) > 0);
});

test('DPO odds of 4 give loss ln(5/4) and gradient weight 1/5', () => {
  const r = computeDpo([pair(Math.LN2, 0)], { beta: 2 });
  const row = r.perPair[0]!;
  assert.equal(row.chosenReward, 2 * Math.LN2);
  assert.equal(row.rejectedReward, 0);
  assert.equal(row.delta, Math.log(4));
  close(r.meanLoss, Math.log(5 / 4));
  close(row.gradientWeight, 1 / 5);
  close(r.kl.meanLogRatio, Math.LN2 / 2);
  close(r.kl.meanK3, (Math.LN2 - 0.5) / 2);
});

test('cDPO mixes both log tails and reverses the gradient beyond its target', () => {
  const options = { beta: 1, epsilon: 0.25 };
  const r = computeDpo([pair(Math.log(4), 0)], options);
  close(r.meanLoss, 0.75 * Math.log(5 / 4) + 0.25 * Math.log(5));
  close(r.perPair[0]!.gradientWeight, -0.05);
  const loss = (x: number) => computeDpo([pair(x, 0)], options).meanLoss;
  const x = Math.log(4);
  close((loss(x + 1e-5) - loss(x - 1e-5)) / 2e-5, 0.05, 1e-10);
});

test('ties get half credit and displacement counts only positive margins with chosen decline', () => {
  const r = computeDpo([pair(-1, -2), pair(-1, -1), pair(-2, -1), pair(0, -1)], { beta: 1 });
  assert.deepEqual(r.perPair.map(row => row.accuracy), [1, 0.5, 0, 1]);
  assert.equal(r.rewardAccuracy, 0.625);
  assert.equal(r.displacementRate, 0.25);
  assert.equal(r.perPair[1]!.loss, Math.LN2);
});

test('length normalization uses each completion length for both policy and reference', () => {
  const pairs = [{ chosen: { logPi: -6, logRef: -10, length: 8 }, rejected: { logPi: -3, logRef: -5, length: 2 } }];
  assert.equal(computeDpo(pairs, { beta: 2 }).perPair[0]!.delta, 4);
  const r = computeDpo(pairs, { beta: 2, lengthNormalize: true });
  assert.equal(r.perPair[0]!.delta, -1);
  assert.equal(r.kl.meanLogRatio, 0.75);
  assert.equal(r.rewardAccuracy, 0);
});

test('extreme DPO/cDPO margins preserve asymptotes and saturated KL fails closed', () => {
  const pairs = [pair(1000, 0), pair(-1000, 0)];
  const r = computeDpo(pairs, { beta: 1 });
  assert.deepEqual(r.perPair.map(x => x.loss), [0, 1000]);
  assert.deepEqual(r.perPair.map(x => x.gradientWeight), [0, 1]);
  const s = computeDpo(pairs, { beta: 1, epsilon: 0.1 });
  assert.deepEqual(s.perPair.map(x => x.loss), [100, 900]);
  assert.equal(s.kl.meanK3, Number.MAX_VALUE);
  assert.ok(s.kl.k3Saturated);
  const gate = verify({ objective: 'cdpo', beta: 1, pairs, epsilon: 0.1 }, { ...limits, maxKl: Number.MAX_VALUE });
  assert.deepEqual(gate.failures, ['reward_accuracy', 'kl']);
});

test('Schulman k3 preserves the quadratic term near zero, both signs, and identity', () => {
  assert.equal(schulmanK3(0), 0);
  assert.equal(schulmanK3(1000), 999);
  assert.equal(schulmanK3(-1000), Number.MAX_VALUE);
  for (const sign of [-1, 1]) {
    const x = sign * 1e-14;
    close(schulmanK3(x) / (x * x), 0.5);
    for (let i = 0; i <= 1000; i++) assert.ok(schulmanK3(sign * i / 2) >= 0);
  }
  close(schulmanK3(-Math.LN2), 1 - Math.LN2);
});

test('KL averages before saturation, even if one exponential is unrepresentable', () => {
  const r = estimateKl([-710, 0]);
  assert.equal(r.k3Saturated, false);
  close(r.meanK3 / Math.exp(709), Math.E / 2);
  close(estimateKl([-709.7, -709.7]).meanK3 / Math.exp(709.7), 1);
  assert.equal(estimateKl([1e16, 1, -1e16]).meanLogRatio, 1 / 3);
});

test('IPO targets 1/(2 beta) in unscaled units and separates overshoot from underfit', () => {
  const r = computeIpo([pair(3, 1), pair(5, 1), pair(0, 1)], { beta: 0.25 });
  assert.equal(r.target, 2);
  assert.deepEqual(r.perPair.map(row => row.margin), [2, 4, -1]);
  assert.deepEqual(r.perPair.map(row => row.error), [0, 2, -3]);
  assert.deepEqual(r.perPair.map(row => row.loss), [0, 4, 9]);
  close(r.mse, 13 / 3);
  close(r.rmse, Math.sqrt(13 / 3));
  assert.equal(r.overshootRate, 1 / 3);
  assert.equal(r.underfitRate, 1 / 3);
});

test('KTO uses the signed distance from z0 and class-specific weighted values and losses', () => {
  const r = computeKto([sample(1 + Math.LN2, true), sample(1, false)], { beta: 1, z0: 1, lambdaD: 3, lambdaU: 2 });
  close(r.perSample[0]!.margin, Math.LN2);
  close(r.perSample[0]!.value, 2);
  close(r.perSample[0]!.loss, 1);
  assert.equal(r.perSample[1]!.value, 1);
  assert.equal(r.meanLoss, 1);
  assert.equal(r.rewardAccuracy, 0.75);
  assert.equal(r.effectiveRatio, 1.5);
  assert.equal(r.balanced, false);
});

test('KTO clamps a negative log-ratio baseline and separately supports batch k3', () => {
  const samples = [sample(-Math.LN2, false), sample(0, true)];
  const r = computeKto(samples, { beta: 0.5 });
  close(r.z0, (1 - Math.LN2) / 2);
  assert.equal(r.klDrift, 0);
  const s = computeKto(samples, { beta: 0.5, baselineEstimator: 'logRatio' });
  assert.equal(s.z0, 0);
  close(s.perSample[0]!.loss, 1 / (1 + Math.SQRT2));
});

test('KTO effective balance uses label counts and rejects single-class verification', () => {
  const samples = [sample(1, true), sample(-1, false), sample(-1, false)];
  const r = computeKto(samples, { beta: 1, lambdaD: 2 });
  assert.equal(r.effectiveRatio, 1);
  assert.ok(r.balanced);
  assert.equal(computeKto([samples[0]!], { beta: 1 }).effectiveRatio, null);
  const gate = verify({ objective: 'kto', beta: 1, samples: samples.slice(1) }, limits);
  assert.deepEqual(gate.failures, ['kto_balance']);
});

test('KTO stays balanced when both weighted class totals exceed the numeric range', () => {
  const samples = [sample(1, true), sample(-1, false), sample(0, true), sample(0, false)];
  const gate = verify({
    objective: 'kto', beta: 1, z0: 0, samples, lambdaD: Number.MAX_VALUE, lambdaU: Number.MAX_VALUE,
    weightRatioRange: [1, 1],
  }, limits);
  assert.ok(gate.pass && gate.objective === 'kto');
  assert.equal(gate.result.effectiveRatio, 1);
  assert.ok(Number.isFinite(gate.result.meanLoss));
});

test('closed preference limits admit an exact boundary and distinguish the IPO target', () => {
  const gate = verify({ objective: 'ipo', beta: 0.5, pairs: [pair(1, 0)] }, {
    minRewardAccuracy: 1, maxKl: schulmanK3(1) / 2, maxDisplacement: 0,
  });
  assert.ok(gate.pass && gate.objective === 'ipo');
  assert.equal(gate.result.mse, 0);
  assert.throws(() => verify({ objective: 'dpo', beta: 1, pairs: [pair(0, 0)] }, { ...limits, maxKl: NaN }), RangeError);
});

test('KTO retains a tiny positive loss and tolerates ±1000 log ratios', () => {
  const r = computeKto([sample(40, true), sample(1000, false), sample(-1000, false)], { beta: 1, z0: 0 });
  assert.ok(r.perSample[0]!.loss > 0);
  assert.equal(r.perSample[1]!.loss, 1);
  assert.equal(r.perSample[2]!.loss, 0);
  assert.ok(Number.isFinite(r.meanLoss));
});

test('preference gates report all applicable reasons including drift and nonfinite IPO loss', () => {
  const kto = verify({ objective: 'kto', beta: 1, z0: 2, maxKlDrift: 0.1, samples: [sample(0, true)] }, limits);
  assert.deepEqual(kto.failures, ['reward_accuracy', 'kto_balance', 'kl_drift']);
  const dpo = verify({ objective: 'dpo', beta: 1, pairs: [pair(-1, -2)] }, limits);
  assert.deepEqual(dpo.failures, ['kl', 'displacement']);
  const ipo = verify({ objective: 'ipo', beta: 1, pairs: [pair(1e200, 0)] }, limits);
  assert.deepEqual(ipo.failures, ['nonfinite_loss', 'kl']);
});

test('preference verifier rejects invalid controls, missing lengths and invalid scores', () => {
  const pairs = [pair(0, 0)];
  for (const epsilon of [-0.01, 0.5, NaN]) assert.throws(() => computeDpo(pairs, { beta: 1, epsilon }), RangeError);
  for (const beta of [0, -1, Infinity]) assert.throws(() => computeIpo(pairs, { beta }), RangeError);
  assert.throws(() => computeDpo(pairs, { beta: 1, lengthNormalize: true }), RangeError);
  assert.throws(() => computeDpo([pair(NaN, 0)], { beta: 1 }), RangeError);
  assert.throws(() => computeKto([], { beta: 1 }), RangeError);
  for (const options of [{ lambdaD: 0 }, { lambdaU: -1 }, { z0: -1 }, { maxKlDrift: NaN }]) {
    assert.throws(() => computeKto([sample(0, true)], { beta: 1, ...options }), RangeError);
  }
});

test('NFKC and scalar folding normalize compatibility forms, sigma, sharp s and whitespace', () => {
  const s = normalizeText('  Ｓtraße\nΟΣ  ς ẞ\t ı I ① ﬁ É e\u0301  ');
  assert.equal(s, 'strasse οσ σ ss ı i 1 fi é é');
  assert.equal(normalizeText(s), s);
});

test('code tokens preserve identifiers and symbols, character tokens preserve scalar boundaries', () => {
  const s = 'Const foo_2 = $x + 1;';
  assert.deepEqual(tokenize(s), ['const', 'foo', '2', 'x', '1']);
  assert.deepEqual(tokenize(s, { mode: 'code' }), ['const', 'foo_2', '=', '$x', '+', '1', ';']);
  assert.deepEqual(tokenize('A  🐈', { unit: 'char' }), ['a', ' ', '🐈']);
  assert.equal(compareOverlap('x+y', 'x-y', { n: 1 }).jaccard, 1);
  assert.equal(compareOverlap('x+y', 'x-y', { n: 1, mode: 'code' }).jaccard, 0.5);
});

test('exact word bigrams use distinct sets, directional containment and a contiguous span', () => {
  const a = 'a b c d a b';
  const b = 'b c d x';
  const r = compareOverlap(a, b, { n: 2 });
  assert.deepEqual(r, { intersection: 2, union: 5, jaccard: 2 / 5, containment: 2 / 3, longestSpan: 3 });
  assert.equal(compareOverlap(b, a, { n: 2 }).containment, 0.5);
  assert.equal(shingles(['a b', 'c', 'a', 'b c'], 2).size, 3);
});

test('longest span handles repeated prefixes and character shingles shorter than n', () => {
  const r = compareOverlap('abababxabab', 'ababababa', { unit: 'char', n: 3 });
  assert.equal(r.longestSpan, 6);
  assert.equal(r.containment, 1);
  assert.deepEqual(compareOverlap('ab', 'ab', { unit: 'char', n: 3 }),
    { intersection: 0, union: 0, jaccard: 0, containment: 0, longestSpan: 2 });
});

const signature = (s: string) => minHashSignature(shingles(tokenize(s), 1));

test('all 128 permutation minima are deterministic unsigned BigInts independent of order', () => {
  const x = signature('a b c d');
  assert.equal(x.length, 128);
  assert.ok(x.every(h => h >= 0n && h < 1n << 64n));
  assert.deepEqual(x.slice(0, 3), [4902936512846509432n, 4840393726028129295n, 8114610972218525530n]);
  assert.deepEqual(x, signature('d c b a a'));
  const left = signature('a b');
  const right = signature('c d');
  assert.deepEqual(x, left.map((v, i) => v < right[i]! ? v : right[i]));
  assert.equal(minHashJaccard(x, x), 1);
  assert.equal(minHashJaccard(left, right), 0);
});

test('S-curve endpoints, analytical knee and rare hit probability are stable', () => {
  const b = { bands: 32, rowsPerBand: 4 };
  assert.equal(lshCollision(0, b).probability, 0);
  assert.equal(lshCollision(1, b).probability, 1);
  const r = lshCollision(0.5, b);
  close(r.probability, 1 - (15 / 16) ** 32);
  close(r.threshold ** 4, 1 / 32);
  close(lshCollision(1e-8, b).probability / 1e-32, 32);
});

test('MinHash standard error and Hoeffding radius use the requested confidence and width', () => {
  const r = minHashError(0.5);
  close(r.standardError, Math.sqrt(0.25 / 128));
  close(r.hoeffding, Math.sqrt(Math.log(40) / 256));
  assert.equal(minHashError(1).standardError, 0);
  close(minHashError(0.5, 0.05, 512).hoeffding, r.hoeffding / 2);
});

test('LSH requires a full band at the same position and deduplicates hits', () => {
  const index = createLshIndex({ bands: 2, rowsPerBand: 64 });
  const a = signature('a b c');
  const b = signature('d e f');
  index.add('a', a);
  index.add('b', b);
  assert.deepEqual(index.query(a), ['a']);
  assert.deepEqual(index.query([...a.slice(0, 64), ...b.slice(64)]), ['a', 'b']);
  assert.deepEqual(index.query([...a.slice(64), ...a.slice(0, 64)]), []);
});

const document = (text: string, id = 'x') => ({ id, text });
const singleBand = { bands: 1, rowsPerBand: 128 };

test('exact verification rejects a deterministic one-row LSH false positive', () => {
  const r = scanContamination([document('a b c d')], [document('c g h i')], {
    n: 1, banding: { bands: 128, rowsPerBand: 1 },
  });
  assert.equal(r.lshCandidates, 1);
  assert.equal(r.verifiedPairs, 1);
  assert.equal(r.classification, 'clean');
  assert.deepEqual(r.matches, []);
});

test('rare-prefix fallback catches both near duplicates and embedded excerpts missed by LSH', () => {
  const options = { n: 1, banding: singleBand, nearJaccard: 2 / 3 };
  const train = [document('a b c d e')];
  const r = scanContamination(train, [document('a b c d f')], options);
  assert.equal(r.lshCandidates, 0);
  assert.equal(r.classification, 'near_duplicate');
  assert.equal(r.matches[0]!.jaccard, 2 / 3);
  assert.equal(r.pass, false);
  const copy = scanContamination(train, [document('c d')], options);
  assert.equal(copy.lshCandidates, 0);
  assert.equal(copy.classification, 'contaminated');
  assert.equal(copy.matches[0]!.containment, 1);
});

test('lineage and session leakage are checked independently for disjoint documents', () => {
  const train = [
    { ...document('a b c', 'a'), lineageId: 'L' }, { ...document('d e f', 'b'), sessionId: 'S' },
    { ...document('x y z', 'c'), sessionId: 'L', lineageId: 'S' },
  ];
  const r = scanContamination(train, [{ ...document('r s t'), lineageId: 'L', sessionId: 'S' }]);
  assert.equal(r.lshCandidates, 0);
  assert.equal(r.classification, 'contaminated');
  assert.deepEqual(r.matches.map(m => [m.trainId, m.lineageLeak, m.sessionLeak, m.longestSpan]).sort(),
    [['a', true, false, 0], ['b', false, true, 0]]);
});

test('canonical copies shorter than n leak, distinct short texts do not collide', () => {
  const r = scanContamination([document('abc')], [document('ＡＢＣ', 'same'), document('def', 'other')]);
  assert.deepEqual(r.matches.map(m => m.evalId), ['same']);
  assert.ok(r.matches[0]!.shortCopy);
  assert.equal(r.classification, 'contaminated');
});

test('indexed scan agrees with all pairs at inclusive thresholds for several band configurations', () => {
  const docs = ['a a b c', 'd d d d', 'a b c d', 'e f g a', 'a c c b', 'a b b a', 'g h i j']
    .map((text, i) => document(text, String(i)));
  const expected = [];
  for (const a of docs) for (const b of docs) {
    const r = compareOverlap(a.text, b.text, { n: 1 });
    const severity = r.containment >= 0.75 ? 'contaminated' : r.jaccard >= 0.5 ? 'near_duplicate' : 'clean';
    if (severity !== 'clean') expected.push([a.id, b.id, severity]);
  }
  for (const bands of [1, 16, 128]) {
    const r = scanContamination(docs, docs, {
      n: 1, nearJaccard: 0.5, maxContainment: 0.75, banding: { bands, rowsPerBand: 128 / bands },
    });
    assert.deepEqual(r.matches.map(m => [m.trainId, m.evalId, m.classification]).sort(), expected);
  }
});

test('scanner validates input sets, IDs, band dimensions and analytical domains', () => {
  const docs = [document('abc')];
  assert.throws(() => scanContamination([], docs), RangeError);
  assert.throws(() => scanContamination(docs, [...docs, ...docs]), RangeError);
  assert.throws(() => scanContamination(docs, docs, { n: 0 }), RangeError);
  assert.throws(() => scanContamination(docs, docs, { nearJaccard: 1.1 }), RangeError);
  assert.throws(() => createLshIndex({ bands: 3, rowsPerBand: 42 }), RangeError);
  assert.throws(() => createLshIndex().query([1n]), RangeError);
  assert.throws(() => minHashSignature(new Set()), RangeError);
  assert.throws(() => minHashError(0.5, 0), RangeError);
  assert.throws(() => lshCollision(-0.1), RangeError);
});

const tiers = [
  { id: 'easy', maxDifficulty: 0.3 }, { id: 'medium', maxDifficulty: 0.7 }, { id: 'hard', maxDifficulty: 1 },
];
const pool = [0.1, 0.3, 0.5, 0.7, 0.8, 1].map((difficulty, i) => ({
  id: String(i), difficulty, domain: i < 2 ? 'math' : 'code',
}));
const signals = { passRate: 0.8, promotionBar: 0.8, retention: 0.9, retentionBar: 0.9 };
const config = {
  tiers, signals, pacing: { curve: 'linear', c0: 0.1 }, progress: 1, stage: 1, replayFloor: 0.25, totalBudget: 8,
} as const;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

test('all pacing curves are monotone with exact endpoints', () => {
  const curves: Pacing[] = [
    { curve: 'linear', c0: 0.2 }, { curve: 'cosine', c0: 0.2 },
    { curve: 'step', c0: 0.2, steps: 4 }, { curve: 'root_p', c0: 0.2, p: 3 },
  ];
  for (const curve of curves) {
    let previous = competence(0, curve);
    assert.equal(previous, curve.c0);
    for (let i = 1; i <= 100; i++) {
      const current = competence(i / 100, curve);
      assert.ok(current >= previous);
      previous = current;
    }
    assert.equal(previous, 1);
  }
});

test('Platanios root-p interpolates powered competence, linear and cosine use distinct midpoints', () => {
  close(competence(0.25, { curve: 'root_p', p: 2, c0: 0.5 }), Math.sqrt(7 / 16));
  close(competence(0.25, { curve: 'linear', c0: 0.2 }), 0.4);
  close(competence(0.25, { curve: 'cosine', c0: 0.2 }), 0.2 + 0.4 * (1 - Math.SQRT1_2));
  close(competence(0.499, { curve: 'step', c0: 0.2, steps: 4 }), 0.4);
  close(competence(0.5, { curve: 'step', c0: 0.2, steps: 4 }), 0.6);
});

test('root-p retains small changes in powered competence as p approaches zero', () => {
  close(competence(0.5, { curve: 'root_p', c0: 0.25, p: 1e-16 }), 0.5);
  assert.equal(competence(1, { curve: 'root_p', c0: 0, p: Number.MIN_VALUE }), 1);
});

test('replay mass covers mastered tiers only and takes the greater requested fraction', () => {
  assert.deepEqual(replayMix(4, 0, 0.8), [1, 0, 0, 0]);
  assert.deepEqual(replayMix(4, 2, 0.25, 0.1), [0.125, 0.125, 0.75, 0]);
  assert.deepEqual(replayMix(4, 2, 0.25, 0.5), [0.25, 0.25, 0.5, 0]);
});

test('replay simplex sums exactly to one across arbitrary tier widths and boundary floors', () => {
  for (let stage = 1; stage <= 100; stage++) {
    for (const floor of [0, Number.MIN_VALUE, 0.01, 0.29, 1 / 3, 0.9, 1]) {
      const ps = replayMix(stage + 2, stage, floor);
      assert.ok(ps.every(p => p >= 0 && p <= 1));
      assert.equal(sum(ps), 1);
      assert.ok(sum(ps.slice(0, stage)) >= floor);
      assert.equal(ps[stage + 1], 0);
    }
  }
});

test('Hamilton allocation uses fractional remainders and stable input-order ties', () => {
  assert.deepEqual(allocateBudget([1500, 1500, 900, 500, 500, 200], 25), [7, 7, 4, 3, 3, 1]);
  assert.deepEqual(allocateBudget([1, 1, 1], 5), [2, 2, 1]);
  assert.deepEqual(allocateBudget([1, 2], 0), [0, 0]);
});

test('binding count floors are honored without distorting nonbinding allocations', () => {
  assert.deepEqual(allocateBudget([9, 1], 100, [0, 5]), [90, 10]);
  assert.deepEqual(allocateBudget([9, 1, 0], 10, [0, 3, 2]), [5, 3, 2]);
  for (let budget = 6; budget < 120; budget++) {
    const mins = [1, 2, 3, 0];
    const counts = allocateBudget([0.001, 7, 8, 9], budget, mins);
    assert.equal(sum(counts), budget);
    assert.ok(counts.every((n, i) => Number.isSafeInteger(n) && n >= mins[i]!));
  }
});

test('Hamilton stays exact with subnormals, huge weights and the largest safe budget', () => {
  const max = Number.MAX_SAFE_INTEGER;
  for (const w of [Number.MIN_VALUE, 1, Number.MAX_VALUE]) {
    const allocation = allocateBudget([w, w, w], max);
    assert.deepEqual(allocation, [3002399751580331, 3002399751580330, 3002399751580330]);
    assert.equal(sum(allocation), max);
  }
});

test('promotion requires both bars and cannot advance beyond the pacing ceiling', () => {
  const promotion = transitionStage(1, 2, 0.25, signals);
  assert.equal(promotion.action, 'promote');
  assert.equal(promotion.nextStage, 2);
  assert.equal(transitionStage(1, 2, 0.25, { ...signals, passRate: 0.79 }).action, 'hold');
  const held = scheduleCurriculum({ ...config, progress: 0.5 });
  assert.equal(held.maxStage, 1);
  assert.equal(held.transition.action, 'hold');
  assert.deepEqual(held.counts, [2, 6, 0]);
});

test('retention drops, forgetting and loss spikes override promotion and increase replay', () => {
  for (const warning of [{ retention: 0.899 }, { forgetting: true }, { lossSpike: true }]) {
    const r = transitionStage(2, 3, 0.25, { ...signals, ...warning, replayBoost: 0.2 });
    assert.equal(r.action, 'rollback');
    assert.equal(r.nextStage, 1);
    assert.equal(r.replayMass, 0.45);
    const first = transitionStage(0, 1, 0.95, { ...signals, ...warning });
    assert.equal(first.action, 'hold');
    assert.equal(first.replayMass, 1);
  }
});

test('integer replay floor holds when ordinary Hamilton rounding would omit every replay sample', () => {
  const r = scheduleCurriculum({ ...config, totalBudget: 3, replayFloor: 0.1 });
  assert.deepEqual(allocateBudget(r.probabilities, 3), [0, 0, 3]);
  assert.deepEqual(r.counts, [1, 0, 2]);
  for (let budget = 1; budget <= 100; budget++) {
    const { counts } = scheduleCurriculum({ ...config, totalBudget: budget, replayFloor: 0.14 });
    assert.equal(sum(counts), budget);
    assert.ok(sum(counts.slice(0, 2)) / budget >= 0.14);
    if (budget === 100) assert.equal(counts[2], 86);
  }
});

test('Mulberry32 samples with replacement at inclusive tier boundaries and shuffles deterministically', () => {
  const draw = (seed: number) => sampleCurriculum(pool, tiers, [2, 3, 3], seed).map(x => x.id);
  assert.deepEqual(draw(42), ['5', '5', '1', '3', '2', '0', '3', '4']);
  assert.deepEqual(draw(42), draw(42));
  assert.notDeepEqual(draw(42), draw(43));
  assert.deepEqual(pool.map(x => x.id), ['0', '1', '2', '3', '4', '5']);
});

test('quota verification covers inclusive min/max counts and missing domains', () => {
  const r = verifyDomainQuotas(pool, [
    { domain: 'math', minCount: 2, maxCount: 2 },
    { domain: 'code', minCount: 1, maxCount: 3 },
    { domain: 'language', minCount: 1 },
  ]);
  assert.equal(r.pass, false);
  assert.deepEqual(r.strata.map(s => [s.count, s.pass]), [[2, true], [4, false], [0, false]]);
});

test('curriculum rejects illegal progress, stage, tier ordering, samples and quotas', () => {
  assert.throws(() => competence(-0.1, config.pacing), RangeError);
  assert.throws(() => competence(0, { curve: 'root_p', c0: 0, p: 0 }), RangeError);
  assert.throws(() => competence(1, { curve: 'step', c0: 0, steps: 1.5 }), RangeError);
  assert.throws(() => replayMix(3, 3, 0.1), RangeError);
  assert.throws(() => replayMix(3, 1, 1.1), RangeError);
  assert.throws(() => scheduleCurriculum({ ...config, tiers: tiers.toReversed() }), RangeError);
  assert.throws(() => scheduleCurriculum({ ...config, stage: 1, progress: 0 }), RangeError);
  assert.throws(() => sampleCurriculum(pool.slice(0, 2), tiers, [1, 1, 0], 1), RangeError);
  assert.throws(() => sampleCurriculum(pool, tiers, [1, 1, 0], -1), RangeError);
  assert.throws(() => verifyDomainQuotas(pool, [{ domain: 'a', minCount: 2, maxCount: 1 }]), RangeError);
});

test('allocation rejects invalid support, infeasible minima and unsafe counts', () => {
  for (const weights of [[], [0, 0], [1, -1], [1, NaN]]) assert.throws(() => allocateBudget(weights, 2), RangeError);
  assert.throws(() => allocateBudget([1], Number.MAX_SAFE_INTEGER + 1), RangeError);
  assert.throws(() => allocateBudget([1, 1], 3, [2, 2]), RangeError);
  assert.throws(() => allocateBudget([1], 3, [0.5]), RangeError);
});

const input: CurriculumDpoGateInput = {
  preference: { objective: 'dpo', beta: 1, pairs: [pair(1, 0)] },
  limits, train: [document('red green blue')], evaluation: [document('circle square triangle')],
  curriculum: {
    ...config, seed: 7, pool, quotas: [{ domain: 'math', minCount: 1 }, { domain: 'code', minCount: 7 }],
  },
};

test('unified gate passes reproducibly and returns the sampled schedule and evidence', () => {
  const r = suite(input);
  assert.ok(r.pass && r.preference.pass && r.contamination.pass && r.curriculum.pass);
  assert.equal(r.curriculum.transition.action, 'promote');
  assert.deepEqual(r.curriculum.counts, [1, 1, 6]);
  assert.equal(r.curriculum.sampleIds.length, 8);
  assert.deepEqual(r, suite(input));
  assert.deepEqual(JSON.parse(JSON.stringify(r)), r);
});

test('each component independently vetoes the unified verdict', () => {
  assert.equal(suite({ ...input, evaluation: input.train }).pass, false);
  assert.equal(suite({ ...input, limits: { ...limits, maxKl: 0 } }).pass, false);
  const quotas = [{ domain: 'language', minCount: 1 }];
  const failed = suite({ ...input, curriculum: { ...input.curriculum, quotas } });
  assert.equal(failed.pass, false);
  assert.equal(failed.curriculum.quotas.strata[0]!.count, 0);
});

test('an isolated loss spike vetoes a healthy batch even when every stratum passes', () => {
  const r = suite({
    ...input, curriculum: {
      ...input.curriculum, stage: 2, signals: { ...signals, lossSpike: true },
      quotas: [{ domain: 'math', minCount: 3 }, { domain: 'code', minCount: 5 }],
    },
  });
  assert.ok(r.preference.pass && r.contamination.pass && r.curriculum.quotas.pass);
  assert.equal(r.curriculum.transition.action, 'rollback');
  assert.equal(r.curriculum.transition.replayMass, 0.35);
  assert.equal(r.curriculum.counts[2], 0);
  assert.equal(r.pass, false);
});

test('unified gate retains simultaneous preference, contamination and rollback failures', () => {
  const r = suite({
    ...input, preference: { objective: 'ipo', beta: 1, pairs: [pair(-1, 0)] },
    evaluation: input.train,
    curriculum: { ...input.curriculum, signals: { ...signals, retention: 0.1 } },
  });
  assert.equal(r.pass, false);
  assert.deepEqual(r.preference.failures, ['reward_accuracy']);
  assert.equal(r.contamination.classification, 'contaminated');
  assert.equal(r.curriculum.transition.action, 'rollback');
  assert.deepEqual(r.curriculum.counts, [8, 0, 0]);
  assert.equal(r.curriculum.pass, false);
});
