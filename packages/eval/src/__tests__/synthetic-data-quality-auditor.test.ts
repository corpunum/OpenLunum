import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as audit from '../synthetic-data-quality-auditor.js';

function close(actual: number, expected: number, tolerance = 1e-10) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected} (±${tolerance})`);
}

test('identical clouds give unit MAUVE, coincident histograms and an exact zero frontier', () => {
  const x = [[0, 0], [1, 0], [0, 1], [1, 0]];
  const result = audit.mauveProxy(x, x);
  assert.deepEqual(result.p, result.q);
  assert.equal(result.mauve, 1);
  assert.equal(result.jensenShannon, 0);
  assert.equal(result.frontierIntegral, 0);
  assert.ok(result.curve.every(point => point.klP === 0 && point.klQ === 0 && point.x === 1 && point.y === 1));
  assert.equal(result.precision, 1);
  assert.equal(result.recall, 1);
  assert.equal(result.coverage, 1);
});

test('collapsing eight equally likely modes into one preserves precision but loses recall and MAUVE', () => {
  const real = Array.from({ length: 32 }, (_, i) => [i % 8]);
  const result = audit.mauveProxy(real, real.map(() => [0]), { k: 2 });
  assert.equal(result.precision, 1);
  close(result.recall, 1 / 8);
  close(result.coverage, 1 / 8);
  assert.ok(result.mauve < 0.03);
  assert.equal(result.p.length, 8);
  assert.ok(result.quantizationConverged);
});

test('joint k-means bins normalize unequal sample sizes and retain empirical multiplicities', () => {
  const result = audit.mauveProxy([[0], [0.1], [10]], [[0], [10], [10.1], [10.2]], { clusters: 2 });
  const a = result.p.indexOf(2 / 3);
  assert.equal(result.q[a], 1 / 4);
  assert.equal(result.q[1 - a], 3 / 4);
  assert.equal(result.p[1 - a], 1 / 3);
});

test('seeded Gaussian projection and quantization are invariant under permutations and cloud exchange', () => {
  const real = [[1, 2, 3], [0, 4, 5], [6, 8, 1], [4, 1, 0]];
  const synthetic = [[0, 4, 5], [1, 2, 5], [9, 0, 5]];
  const options = { projectionDim: 2, clusters: 3, seed: 72, k: 1 };
  const a = audit.mauveProxy(real, synthetic, options);
  assert.deepEqual(a, audit.mauveProxy([...real].reverse(), synthetic, options));
  const b = audit.mauveProxy(synthetic, real, options);
  assert.deepEqual(a.p, b.q);
  assert.deepEqual(b.p, a.q);
  close(a.mauve, b.mauve);
  close(a.jensenShannon, b.jensenShannon);
  assert.equal(a.precision, b.recall);
  assert.equal(a.recall, b.precision);
});

test('a divergence curve exposes each directional KL and the Jensen-Shannon midpoint in nats', () => {
  const { curve, jensenShannon, frontierIntegral } = audit.mixtureDivergenceCurve([1, 0], [0.5, 0.5], {
    c: 2, curvePoints: 3,
  });
  assert.deepEqual(curve.map(point => point.lambda), [0.25, 0.5, 0.75]);
  const mid = curve[1]!;
  close(mid.klP, Math.log(4 / 3));
  close(mid.klQ, 0.5 * Math.log(4 / 3));
  close(mid.x, 9 / 16);
  close(mid.y, 3 / 4);
  close(jensenShannon, (mid.klP + mid.klQ) / 2);
  close(frontierIntegral, 1 - Math.LN2);
  assert.ok(curve[0]!.x < mid.x && mid.x < curve[2]!.x);
  assert.ok(curve[0]!.y > mid.y && mid.y > curve[2]!.y);
});

test('disjoint supports have the analytic beta-integral area for c = 1 and c = 5', () => {
  const p = [1, 0, 0];
  const q = [0, 0, 1];
  const result = audit.mixtureDivergenceCurve(p, q);
  close(result.mauve, 1 / 252, 1e-6);
  close(result.jensenShannon, Math.LN2);
  close(result.frontierIntegral, 1);
  close(audit.mixtureDivergenceCurve(p, q, { c: 1 }).mauve, 0.5);
});

test('near equality retains quadratic frontier signal and subnormal bins keep finite interior KL', () => {
  const d = 1e-8;
  const near = audit.mixtureDivergenceCurve([0.5, 0.5], [0.5 + d, 0.5 - d]);
  close(near.frontierIntegral / (d * d), 2 / 3, 1e-8);
  const tiny = audit.mixtureDivergenceCurve([1, Number.MIN_VALUE], [1, 0]);
  assert.ok(tiny.curve.every(point => Number.isFinite(point.klP) && Number.isFinite(point.klQ)));
});

test('closed kNN balls distinguish coverage, density, recall and precision under ties', () => {
  const result = audit.mauveProxy([[0], [1], [10]], [[0], [0], [20]], { k: 1 });
  close(result.precision, 2 / 3);
  close(result.recall, 1);
  close(result.density, 4 / 3);
  close(result.coverage, 2 / 3);
});

test('one-bin quantization cannot conceal disjoint manifolds in the independent neighborhood scores', () => {
  const result = audit.mauveProxy([[0], [1]], [[10], [11]], { clusters: 1 });
  assert.equal(result.mauve, 1);
  assert.equal(result.precision, 0);
  assert.equal(result.recall, 0);
  assert.equal(result.coverage, 0);
  assert.equal(result.density, 0);
});

test('singleton and all-zero embeddings use a zero-radius neighborhood without empty clusters', () => {
  const tied = audit.mauveProxy([[0]], [[0], [0]], { clusters: 99 });
  assert.deepEqual(tied.p, [1]);
  assert.deepEqual(tied.q, [1]);
  assert.equal(tied.density, 1);
  assert.equal(tied.recall, 1);
  assert.equal(tied.precision, 1);
  const separate = audit.mauveProxy([[0]], [[1]]);
  assert.equal(separate.coverage, 0);
  assert.ok(separate.mauve < 0.005);
});

test('uniformly huge and subnormal scales do not square to infinity or merge distinct modes', () => {
  for (const x of [Number.MAX_VALUE, Number.MIN_VALUE]) {
    const result = audit.mauveProxy([[x], [x]], [[-x], [-x]]);
    close(result.jensenShannon, Math.LN2);
    assert.equal(result.precision, 0);
    assert.equal(result.recall, 0);
  }
});

test('frontier rejects invalid or misaligned probability measures', () => {
  for (const p of [[1], [1, 1], [NaN, 0], [-1, 2], []]) {
    assert.throws(() => audit.mixtureDivergenceCurve(p, [0, 1]), RangeError);
  }
});

test('quantization rejects empty, ragged, nonfinite and incompatible clouds', () => {
  for (const cloud of [[], [[]], [[0], [0, 1]], [[Infinity]], [[NaN]], [[0, 1]]]) {
    assert.throws(() => audit.mauveProxy([[0]], cloud), RangeError);
  }
});

test('MAUVE rejects invalid estimator controls', () => {
  for (const options of [{ c: 0 }, { c: Infinity }, { curvePoints: 0 }, { maxIterations: 0 }, { seed: -1 },
    { clusters: 0 }, { projectionDim: 1.5 }, { k: -1 }]) {
    assert.throws(() => audit.mauveProxy([[0]], [[1]], options), RangeError);
  }
});

test('Self-BLEU reaches one on duplicate documents and decreases on distinct text', () => {
  const duplicates = audit.textDiversity(['a b c d', 'a b c d', 'a b c d']);
  const diverse = audit.textDiversity(['a b c d', 'e f g h', 'i j k l']);
  assert.deepEqual(duplicates.selfBleuByOrder, [1, 1, 1, 1]);
  assert.ok(diverse.selfBleu < 0.1);
  assert.ok(diverse.repetitionRate < duplicates.repetitionRate);
});

test('Self-BLEU smooths only zero clipped counts before the geometric mean', () => {
  const result = audit.textDiversity(['a b c d', 'a b c e']);
  close(result.selfBleuByOrder[0]!, 3 / 4);
  close(result.selfBleuByOrder[1]!, Math.sqrt(1 / 2));
  close(result.selfBleuByOrder[2]!, Math.cbrt(1 / 4));
  close(result.selfBleu, (1 / 40) ** 0.25);
});

test('Self-BLEU clips to the largest other reference count, including ties', () => {
  const result = audit.textDiversity(['a a a a', 'a a', 'a a']);
  close(result.selfBleuByOrder[0]!, (1 / 2 + 1 + 1) / 3);
});

test('Self-BLEU uses exact brevity penalty and prefers shorter equidistant references', () => {
  const result = audit.textDiversity(['a a', 'a a a', 'a']);
  close(result.selfBleuByOrder[0]!, (Math.exp(-1) + 1 + 2 / 3) / 3);
});

test('short documents use effective orders and empty documents supply no references', () => {
  const result = audit.textDiversity(['猫', '', '猫']);
  assert.deepEqual(result.selfBleuByOrder, [1, 1, 1, 1]);
  assert.equal(result.comparisons, 2);
  assert.equal(audit.textDiversity(['one sample']).comparisons, 0);
  assert.equal(audit.textDiversity(['one sample']).selfBleu, 0);
});

test('Distinct-n and repetition pool occurrences without crossing document boundaries', () => {
  const result = audit.textDiversity(['a b a', 'a b c']);
  assert.deepEqual(result.distinct, [1 / 2, 3 / 4, 1, 0]);
  close(result.repetitionRate, 1 / 3);
});

test('pre-tokenized n-grams preserve whitespace and control characters inside tokens', () => {
  const result = audit.textDiversity([['a b', 'c'], ['a', 'b c'], ['a\0b', 'c'], ['a', 'b\0c']]);
  assert.equal(result.distinct[1], 1);
});

test('compression proxy emits three LZW codes for six identical tokens', () => {
  const repeated = audit.textDiversity(['a a a a a a']);
  close(repeated.compressionRatio, 1 / 2);
  close(repeated.redundancy, 1 / 2);
  close(audit.textDiversity(['a b c d e f']).compressionRatio, 1);
});

test('a corpus must have tokens to measure text diversity or Zipf concentration', () => {
  assert.throws(() => audit.textDiversity([]), RangeError);
  assert.throws(() => audit.zipfSpectrum(['  ', []]), RangeError);
});

test('finite-vocabulary Zipf MLE and OLS recover an exact inverse square law', () => {
  const sample = [36, 9, 4].map((n, i) => Array<string>(n).fill(String(i)));
  const result = audit.zipfSpectrum(sample);
  close(result.alphaOls!, 2);
  close(result.alphaMle!, 2);
});

test('Zipf regression and likelihood recover a rounded synthetic rank spectrum', () => {
  const sample = Array.from({ length: 64 }, (_, i) =>
    Array<string>(Math.round(2500 / (i + 1) ** 1.25)).fill(String(i)));
  const result = audit.zipfSpectrum(sample);
  close(result.alphaOls!, 1.25, 0.01);
  close(result.alphaMle!, 1.25, 0.01);
});

test('flat and single-rank spectra distinguish exponent zero from non-identifiability', () => {
  const flat = audit.zipfSpectrum(['x y z']);
  assert.equal(flat.alphaMle, 0);
  assert.equal(flat.alphaOls, 0);
  assert.equal(flat.countAlphaMle, null);
  const singleton = audit.zipfSpectrum(['x x x']);
  assert.equal(singleton.alphaMle, null);
  assert.equal(singleton.alphaOls, null);
});

test('discrete count MLE solves the independently summed zeta likelihood equation', () => {
  const alpha = audit.zipfSpectrum(['a b c d e f g h i j j']).countAlphaMle!;
  assert.ok(alpha > 3.5);
  let mass = 0;
  let moment = 0;
  for (let x = 1; x <= 100_000; x++) {
    const weight = x ** -alpha;
    mass += weight;
    moment += weight * Math.log(x);
  }
  close(moment / mass, Math.LN2 / 10, 1e-9);
});

test('discrete power-law cutoff excludes lower observations and flags absent finite optima', () => {
  close(audit.discretePowerLawMLE([1, 3, 5, 9], 3)!, audit.discretePowerLawMLE([3, 5, 9], 3)!);
  assert.equal(audit.discretePowerLawMLE([1, 2, 2], 2), null);
  assert.equal(audit.discretePowerLawMLE([1, 2], 3), null);
  assert.throws(() => audit.discretePowerLawMLE([1, 1.5]), RangeError);
  assert.throws(() => audit.discretePowerLawMLE([1, 2], 0), RangeError);
});

test('hapax fraction counts types while concentration and tail mass count tokens', () => {
  const result = audit.zipfSpectrum(['c a b a a a b b d a'], 2);
  assert.equal(result.vocabularySize, 4);
  assert.equal(result.tokenCount, 10);
  close(result.hapaxFraction, 1 / 2);
  close(result.topKConcentration, 0.8);
  close(result.tailMass, 0.2);
});

test('tail truncation measures relative rank mass loss independent of vocabulary overlap', () => {
  const real = ['a a a a a b b b c c'];
  const synthetic = ['x x x x y'];
  const result = audit.compareZipf(real, synthetic, 1);
  close(result.tailMassRatio!, 0.4);
  close(result.tailTruncationIndex, 0.6);
  assert.equal(audit.compareZipf(synthetic, real, 1).tailTruncationIndex, 0);
  assert.equal(audit.compareZipf(real, synthetic, 2).tailTruncationIndex, 1);
});

test('no tail beyond k yields an undefined mass ratio and zero measurable loss', () => {
  const result = audit.compareZipf(['a b'], ['x'], 2);
  assert.equal(result.tailMassRatio, null);
  assert.equal(result.tailTruncationIndex, 0);
  assert.throws(() => audit.compareZipf(['a'], ['x'], 0), RangeError);
});

const identity = (n: number) => Array.from({ length: n }, (_, i) =>
  Array.from({ length: n }, (_, j) => Number(i === j)));

test('identity gives maximal effective rank, stable rank and Vendi score', () => {
  for (const n of [1, 2, 3, 5, 12]) {
    const s = audit.spectralDiversity(identity(n));
    assert.equal(s.effectiveRank, n);
    close(s.gramEffectiveRank, n);
    close(s.stableRank, n);
    close(s.vendiScore, n);
    assert.equal(s.conditionNumber, 1);
    assert.equal(s.rank, n);
  }
});

test('collinear vectors with both signs have rank one and singular conditioning', () => {
  const s = audit.spectralDiversity([[1, 2, 3], [2, 4, 6], [-3, -6, -9]]);
  assert.equal(s.effectiveRank, 1);
  assert.equal(s.vendiScore, 1);
  assert.equal(s.stableRank, 1);
  assert.equal(s.conditionNumber, Infinity);
  assert.deepEqual(s.spectrum, [1, 0, 0]);
});

test('Roy–Vetterli normalizes singular values, Gram entropy normalizes their squares', () => {
  const s = audit.spectralDiversity([[3, 0], [0, 1]]);
  close(s.spectrum[0]!, 0.9);
  close(s.spectrum[1]!, 0.1);
  close(s.singularSpectrum[0]!, 0.75);
  close(s.effectiveRank, 4 / 3 ** 0.75);
  close(s.gramEffectiveRank, 10 / 9 ** 0.9);
  close(s.stableRank, 10 / 9);
  close(s.conditionNumber, 3);
  assert.equal(s.vendiScore, 2);
  const weak = audit.spectralDiversity([[1, 1e-8], [1, -1e-8]]);
  assert.equal(weak.rank, 2);
  close(weak.conditionNumber / 1e8, 1);
});

test('Jacobi resolves a rotated indefinite matrix without mutating its rows', () => {
  const a = [[0, 2, 0], [2, 0, 2], [0, 2, 0]];
  const copy = structuredClone(a);
  const values = audit.symmetricEigenvalues(a);
  close(values[0]!, Math.sqrt(8));
  close(values[1]!, 0);
  close(values[2]!, -Math.sqrt(8));
  assert.deepEqual(a, copy);
});

test('rectangular row and column Gram choices yield the same singular spectrum', () => {
  const x = [[1, 2, 3, 4], [4, -1, 1, 0]];
  const transpose = x[0]!.map((_, j) => x.map(row => row[j]!));
  assert.deepEqual(audit.spectralDiversity(x).spectrum, audit.spectralDiversity(transpose).spectrum);
});

test('covariance centering removes a common translation and leaves the cosine calculation alone', () => {
  const rows = [[5, 2], [6, 2], [7, 2]];
  const centered = audit.spectralDiversity(rows, true);
  assert.equal(centered.effectiveRank, 1);
  close(centered.vendiScore, audit.spectralDiversity(rows).vendiScore);
  assert.ok(audit.spectralDiversity(rows).effectiveRank > 1);
});

test('cosine Vendi permits repeated unit directions and ignores lengths on extreme scales', () => {
  const s = audit.spectralDiversity([[1e300, 0], [1e-300, 0], [0, 1e-300]]);
  close(s.vendiScore, 3 / 2 ** (2 / 3));
  assert.ok(s.vendiScore >= 1 && s.vendiScore <= 2);
  for (const x of [Number.MIN_VALUE, Number.MAX_VALUE]) {
    close(audit.spectralDiversity([[x, 0], [0, x]]).effectiveRank, 2);
  }
});

test('zero directions are counted and a null matrix has no spectral mass', () => {
  const result = audit.spectralDiversity([[0, 0], [0, 0]]);
  assert.equal(result.zeroRows, 2);
  assert.equal(result.rank, 0);
  assert.equal(result.vendiScore, 0);
  assert.equal(result.effectiveRank, 0);
  assert.equal(result.stableRank, 0);
  assert.equal(audit.spectralDiversity([[0], [1]]).vendiScore, 1);
});

test('Jacobi rejects nonsymmetric, non-square and invalid matrices', () => {
  for (const a of [[], [[]], [[1, 2]], [[1, 2], [2]], [[1, 2], [0, 1]], [[NaN]]]) {
    assert.throws(() => audit.symmetricEigenvalues(a), RangeError);
  }
});

const corpus = (...docs: string[]) => ({ corpus: docs });
const gaussian = (scale: number) => ({ corpus: ['a b', 'b a'], embeddings: [[-scale], [scale]] });

test('uniform tokens have equal Shannon, Rényi and min-entropy in natural units', () => {
  const m = audit.detectModelCollapse([corpus('one two three four')]).trajectory[0]!;
  for (const x of [m.entropy, m.renyiHalf, m.renyi2, m.renyiInfinity]) close(x, Math.log(4));
  close(m.perplexity, 4);
  close(m.multinomialVariance, 0.75);
  assert.equal(m.klFromBaseline, 0);
});

test('positional entropy uses only documents reaching that position', () => {
  const m = audit.detectModelCollapse([corpus('a b c', 'a d', '', 'a')]).trajectory[0]!;
  assert.deepEqual(m.perPositionEntropy, [0, Math.LN2, 0]);
  assert.ok(m.renyiHalf > m.entropy && m.entropy > m.renyi2 && m.renyi2 > m.renyiInfinity);
  close(m.renyiInfinity, Math.LN2);
  const drift = audit.detectModelCollapse([corpus('a b', 'b a'), corpus('a b', 'a b')]);
  close(drift.trajectory[1]!.entropyRetention, 1);
  assert.equal(drift.trajectory[1]!.positionalRetention, 0);
  assert.equal(drift.verdict, 'critical_collapse');
});

test('KL uses aligned token identities, including new types, and remains infinite on support loss', () => {
  const { trajectory: t } = audit.detectModelCollapse([corpus('a b'), corpus('b c a a'), corpus('c d')]);
  close(t[1]!.klFromBaseline, Math.LN2 / 2);
  assert.equal(t[1]!.vocabularySurvival, 1);
  assert.equal(t[2]!.vocabularySurvival, 0);
  assert.equal(t[2]!.klFromBaseline, Infinity);
  assert.equal(t[2]!.verdict, 'critical_collapse');
});

test('stable generations are healthy with no tail loss when the baseline has no rare types', () => {
  const r = audit.detectModelCollapse([corpus('x x y y'), corpus('y x y x')]);
  assert.equal(r.verdict, 'healthy');
  assert.deepEqual(r.reasons, []);
  assert.equal(r.tailSize, 0);
  assert.equal(r.trajectory[1]!.tailLossRate, 0);
  assert.equal(r.gaussianFit, null);
  assert.equal(r.multinomialFit.halfLife, Infinity);
});

test('rare type loss triggers a quantitative early warning even when the head is stable', () => {
  const common = 'a a b b c c d d e e f f g g h h i i j j';
  const r = audit.detectModelCollapse([corpus(common + ' x y'), corpus(common + ' y z')]);
  assert.equal(r.verdict, 'tail_thinning');
  const warning = r.reasons.find(reason => reason.metric === 'tailLossRate')!;
  assert.equal(warning.threshold, 0.2);
  assert.equal(warning.value, 0.5);
  assert.match(warning.remediation, /rare/);
});

test('mode loss and severe collapse remain in the history after recovery', () => {
  const base = corpus('a b c d e f g h');
  const result = audit.detectModelCollapse([base, corpus('a b c d'), corpus('a a a'), base]);
  assert.deepEqual(result.trajectory.map(m => m.verdict), ['healthy', 'mode_collapse', 'critical_collapse', 'healthy']);
  assert.equal(result.verdict, 'healthy');
  assert.equal(result.multinomialFit.firstZero, 2);
  assert.equal(result.multinomialFit.halfLife, null);
});

test('Gaussian variance falls as squared scale with an exact two-generation half-life', () => {
  const result = audit.detectModelCollapse(Array.from({ length: 9 }, (_, g) => gaussian(2 ** (-g / 4))));
  close(result.trajectory[4]!.embeddingVariance!, 0.25);
  close(result.gaussianFit!.halfLife!, 2);
  close(result.gaussianFit!.decayRate!, Math.LN2 / 2);
  close(result.gaussianFit!.rSquared!, 1);
  assert.ok(result.gaussianFit!.exponentialDecay);
  assert.equal(result.verdict, 'critical_collapse');
  assert.equal(result.multinomialFit.halfLife, Infinity);
});

test('multinomial trace and MLE expected contraction use successive sample sizes', () => {
  const result = audit.detectModelCollapse([corpus('a b'), corpus('a a a b'), corpus('a a a b b')]);
  close(result.trajectory[1]!.multinomialVariance, 3 / 8);
  assert.deepEqual(result.multinomialFit.expectedVariances, [0.5, 0.375, 0.375 * 0.8]);
  const fit = audit.fitVarianceContraction([8, 4, 2, 1], [2, 2, 2]);
  assert.deepEqual(fit.expectedVariances, [8, 4, 2, 1]);
  close(fit.halfLife!, 1);
});

test('two observations can estimate a slope but cannot establish exponential goodness of fit', () => {
  const fit = audit.fitVarianceContraction([100, 25]);
  close(fit.halfLife!, 0.5);
  assert.equal(fit.exponentialDecay, false);
  assert.equal(audit.fitVarianceContraction([3]).rSquared, null);
});

test('expansion, zero variance and nonexponential trajectories are distinct outcomes', () => {
  const expansion = audit.fitVarianceContraction([1, 2, 4, 8]);
  assert.equal(expansion.exponentialDecay, false);
  assert.equal(expansion.halfLife, Infinity);
  assert.equal(audit.fitVarianceContraction([0, 0]).firstZero, 0);
  const noise = audit.fitVarianceContraction([4, 1, 8, 1]);
  assert.ok(noise.rSquared! < 0.9);
  assert.equal(noise.exponentialDecay, false);
});

test('custom tail cutoffs and thresholds change the warning without changing measurements', () => {
  const g = [corpus('a a b b c c d d e e'), corpus('a a b b c c d d f f')];
  const r = audit.detectModelCollapse(g, { tailMaxCount: 2, warningRetention: 0.8 });
  assert.equal(r.tailSize, 5);
  assert.equal(r.trajectory[1]!.tailLossRate, 0.2);
  assert.equal(r.verdict, 'healthy');
  assert.equal(audit.detectModelCollapse(g).verdict, 'tail_thinning');
});

test('invalid trajectories, mixed embedding availability and unordered thresholds fail closed', () => {
  assert.throws(() => audit.detectModelCollapse([]), RangeError);
  assert.throws(() => audit.detectModelCollapse([gaussian(1), corpus('a')]), RangeError);
  assert.throws(() => audit.detectModelCollapse([gaussian(1), { corpus: ['a'], embeddings: [[1, 2]] }]), RangeError);
  assert.throws(() => audit.detectModelCollapse([corpus('a')], { warningRetention: 0.5 }), RangeError);
  assert.throws(() => audit.fitVarianceContraction([1, -1]), RangeError);
  assert.throws(() => audit.fitVarianceContraction([1, NaN]), RangeError);
  assert.throws(() => audit.fitVarianceContraction([1, 0], []), RangeError);
  assert.throws(() => audit.fitVarianceContraction([1, 0], [0]), RangeError);
});

function simplex(weights: readonly number[]) {
  close(weights.reduce((a, x) => a + x, 0), 1);
  assert.ok(weights.every(x => x >= 0));
}

test('entropic mirror descent recovers the interior two-domain optimum with KKT evidence', () => {
  const r = audit.optimizeMixture({ risk: [0, 0.2], covariance: identity(2) });
  assert.ok(r.iterations > 0 && r.converged);
  simplex(r.weights);
  close(r.weights[0]!, 0.6, 1e-8);
  close(r.objective, 0.34);
  assert.ok(r.kkt.projectedGradientNorm < 1e-6);
  assert.ok(r.kkt.complementarity < 1e-6 && r.kkt.residual < 1e-6);
});

test('inverse-variance weighting generalizes to three domains and an active nonnegativity constraint', () => {
  const r = audit.optimizeMixture({ risk: [0, 0, 2], covariance: [[1, 0, 0], [0, 3, 0], [0, 0, 1]] });
  simplex(r.weights);
  close(r.weights[0]!, 0.75, 1e-8);
  close(r.weights[1]!, 0.25, 1e-8);
  close(r.weights[2]!, 0, 1e-8);
  assert.ok(r.kkt.reducedCosts[2]! > 1 && r.kkt.residual < 1e-6);
});

test('off-diagonal covariance is included in objective, gradient and ablations', () => {
  const r = audit.optimizeMixture({ risk: [0, 0], covariance: [[2, 1], [1, 4]], ablationStep: 0.1 });
  close(r.weights[0]!, 0.75, 1e-8);
  close(r.objective, 0.875);
  assert.equal(r.ablations.length, 2);
  for (const change of r.ablations) close(change.delta, 0.02, 1e-8);
});

test('near-ties on flat faces reach a boundary even when curvature vanishes', () => {
  for (const covariance of [[[0, 0], [0, 0]], [[1, 1], [1, 1]]]) {
    const r = audit.optimizeMixture({ risk: [1e-5, 0], covariance });
    close(r.weights[1]!, 1);
    assert.ok(r.kkt.residual < 1e-6);
  }
});

test('contamination cost discourages synthetic mass without changing real risks', () => {
  const p = { risk: [0, 0], covariance: identity(2), synthetic: [false, true] };
  close(audit.optimizeMixture(p).syntheticRatio, 0.5);
  close(audit.optimizeMixture({ ...p, contaminationPenalty: 0.5 }).syntheticRatio, 0.25, 1e-8);
});

test('binding synthetic ceiling has the analytic positive KKT multiplier', () => {
  const r = audit.optimizeMixture({ risk: [1, 0], covariance: identity(2), synthetic: [false, true],
    safety: { maxSyntheticRatio: 0.3 } });
  close(r.syntheticRatio, 0.3);
  close(r.kkt.capMultiplier, 1.4);
  assert.ok(r.kkt.residual < 1e-6);
  assert.deepEqual(r.ablations.map(a => [a.from, a.to]), [[1, 0]]);
  close(r.ablations[0]!.delta, 0.0141);
});

test('two synthetic domains share one cap and retain different optimal shares', () => {
  const r = audit.optimizeMixture({ risk: [1, 0, 0.1], covariance: identity(3), synthetic: [false, true, true],
    safety: { maxSyntheticRatio: 0.4 } });
  simplex(r.weights);
  close(r.weights[0]!, 0.6);
  close(r.weights[1]!, 0.25, 1e-8);
  close(r.weights[2]!, 0.15, 1e-8);
  assert.ok(r.kkt.residual < 1e-6);
});

test('entropy safety bisection returns the rightmost feasible point even after an initial rise', () => {
  const h = (p: number) => -p * Math.log(p) - (1 - p) * Math.log(1 - p);
  const ceiling = audit.syntheticRatioCeiling({ entropy: { real: [0.8, 0.2], synthetic: [0, 1], floor: h(0.1) } });
  close(ceiling, 0.875);
  assert.ok(h(0.8 * (1 - ceiling)) >= h(0.1) - 1e-14);
  assert.ok(h(0.8 * (1 - ceiling - 1e-7)) < h(0.1));
  assert.equal(audit.syntheticRatioCeiling({ entropy: { real: [0.5, 0.5], synthetic: [1, 0], floor: Math.LN2 } }), 0);
});

test('stricter of explicit, entropy and diversity safety ceilings controls the recommendation', () => {
  const safety = { maxSyntheticRatio: 0.7, diversity: { real: 5, synthetic: 1, floor: 4 },
    entropy: { real: [0.5, 0.5], synthetic: [1, 0], floor: 0.4 } };
  const r = audit.optimizeMixture({ risk: [1, 0], synthetic: [false, true], safety });
  close(r.rMax, 0.25);
  close(r.syntheticRatio, 0.25);
  assert.ok(r.kkt.residual < 1e-6);
  assert.equal(audit.syntheticRatioCeiling({ ...safety, maxSyntheticRatio: 0.1 }), 0.1);
});

test('zero synthetic allowance and a single all-real domain are feasible faces', () => {
  const r = audit.optimizeMixture({ risk: [1, -3], synthetic: [false, true], safety: { maxSyntheticRatio: 0 } });
  assert.deepEqual(r.weights, [1, 0]);
  assert.equal(r.kkt.residual, 0);
  assert.deepEqual(r.ablations, []);
  assert.deepEqual(audit.optimizeMixture({ risk: [42] }).weights, [1]);
});

test('a short iteration budget exposes a failed certificate', () => {
  const r = audit.optimizeMixture({ risk: [0, 0.3], covariance: identity(2), maxIterations: 1 });
  assert.equal(r.iterations, 1);
  assert.equal(r.converged, false);
  assert.ok(r.kkt.residual > 1e-6);
});

test('malformed constraints and nonconvex covariance cannot receive a certificate', () => {
  for (const p of [
    { risk: [] }, { risk: [NaN] }, { risk: [0], covariance: identity(2) },
    { risk: [0, 0], covariance: [[1, 2], [2, 1]] }, { risk: [0], synthetic: [] },
    { risk: [0], contaminationPenalty: -0.5 }, { risk: [0], ablationStep: 0 },
    { risk: [0], synthetic: [true], safety: { maxSyntheticRatio: 0.9 } },
    { risk: [0], safety: { diversity: { real: 1, synthetic: 2, floor: 1.1 } } },
    { risk: [0], safety: { entropy: { real: [1, 0], synthetic: [0.5, 0.5], floor: 0.1 } } },
  ]) assert.throws(() => audit.optimizeMixture(p), RangeError);
});

test('DoReMi affine minimax equalizes excess losses and certifies both simplex players', () => {
  const r = audit.optimizeDoReMi({ excessLoss: [1, 0.5], improvement: [1, 2] });
  simplex(r.weights);
  simplex(r.adversary);
  close(r.weights[0]!, 5 / 6);
  close(r.adversary[0]!, 2 / 3);
  for (const loss of r.groupLosses) close(loss, 1 / 6);
  assert.ok(r.kkt.primal.residual < 1e-6 && r.kkt.dual.residual < 1e-6);
  assert.ok(r.kkt.residual < 1e-6 && r.converged);
  close(r.ablations[0]!.delta, 0.01);
  close(r.ablations[1]!.delta, 0.02);
});

test('a capped worst group receives full adversarial weight and limited training weight', () => {
  for (const cap of [0, 0.4]) {
    const r = audit.optimizeDoReMi({ excessLoss: [1, 0.5], improvement: [1, 2],
      synthetic: [true, false], safety: { maxSyntheticRatio: cap } });
    close(r.syntheticRatio, cap);
    close(r.objective, 1 - cap);
    assert.deepEqual(r.adversary, [1, 0]);
    assert.ok(r.kkt.residual < 1e-6);
    assert.ok(r.ablations.every(a => a.from === 0));
  }
});

test('DoReMi ignores dominated groups and splits tied worst cases', () => {
  const r = audit.optimizeDoReMi({ excessLoss: [2, -1, 2] });
  assert.deepEqual(r.weights, [0.5, 0, 0.5]);
  assert.deepEqual(r.adversary, [0.5, 0, 0.5]);
  close(r.objective, 1.5);
  assert.ok(r.ablations.every(a => a.delta >= 0));
  assert.equal(r.kkt.residual, 0);
});

test('DoReMi rejects inconsistent loss curves and impossible mixtures', () => {
  for (const improvement of [[1], [0, 1], [2, Infinity], [1, -1]]) {
    assert.throws(() => audit.optimizeDoReMi({ excessLoss: [1, 1], improvement }), RangeError);
  }
  assert.throws(() => audit.optimizeDoReMi({ excessLoss: [0], synthetic: [true], safety: { maxSyntheticRatio: 0 } }), RangeError);
});

const real = { corpus: ['a b c d', 'e f g h', 'i j k l', 'm n o p'], embeddings: identity(4) };
const collapsed = { corpus: Array<string>(4).fill('a a a a'), embeddings: real.embeddings.map(() => [1, 0, 0, 0]) };

test('the unified certificate passes matching data and reports its default objective', () => {
  const result = audit.auditSyntheticDataset({ real, synthetic: real });
  assert.equal(result.passed, true);
  assert.ok(result.gates.every(g => g.passed));
  assert.deepEqual(result.spectral.real, result.spectral.synthetic);
  assert.deepEqual(result.mixture.risk, [0, 0]);
  assert.deepEqual(result.mixture.weights, [0.5, 0.5]);
  assert.equal(result.mixture.rMax, 1);
});

test('collapsed text and embeddings fail separate, named gates', () => {
  const result = audit.auditSyntheticDataset({ real, synthetic: collapsed, topK: 1 });
  assert.equal(result.passed, false);
  assert.equal(result.collapse.verdict, 'critical_collapse');
  assert.equal(result.textual.synthetic.selfBleu, 1);
  assert.equal(result.zipf.tailTruncationIndex, 1);
  const failures = result.gates.filter(g => !g.passed).map(g => g.metric);
  for (const name of ['mauve', 'rankRetention', 'selfBleuIncrease', 'entropyRetention', 'tailTruncation', 'healthy']) {
    assert.ok(failures.includes(name), name);
  }
  assert.ok(result.mixture.kkt.residual < 1e-6);
});

test('the unified ratio enforces the requested Vendi floor even for favorable synthetic costs', () => {
  const result = audit.auditSyntheticDataset({ real, synthetic: { ...collapsed, corpus: real.corpus },
    thresholds: { minVendiRetention: 0.75 }, mixture: { risk: [2, 0] } });
  close(result.mixture.rMax, 1 - Math.log(3) / Math.log(4));
  close(result.mixture.syntheticRatio, result.mixture.rMax);
});

test('real and synthetic token histograms set the entropy ceiling on one shared alphabet', () => {
  const input = {
    real: { ...real, corpus: ['a b'] }, synthetic: { ...real, corpus: ['a a'] },
    mixture: { risk: [2, 0] as const }, thresholds: { minEntropyRetention: 0.9 },
  };
  const { mixture } = audit.auditSyntheticDataset(input);
  const p = 0.5 + 0.5 * mixture.syntheticRatio;
  close(-p * Math.log(p) - (1 - p) * Math.log(1 - p), Math.LN2 * 0.9);
  close(mixture.syntheticRatio, mixture.rMax);
});

test('intermediate generations are counted exactly once and audit inputs are immutable', () => {
  const input = { real: gaussian(2), intermediate: [gaussian(1)], synthetic: gaussian(0.5), mauve: { seed: 56 } };
  const before = structuredClone(input);
  const a = audit.auditSyntheticDataset(input);
  assert.deepEqual(input, before);
  assert.deepEqual(a, audit.auditSyntheticDataset(input));
  assert.deepEqual(a.collapse.trajectory.map(m => m.embeddingVariance), [4, 1, 0.25]);
  close(a.collapse.gaussianFit!.halfLife!, 0.5);
});

test('a shared enormous constant coordinate cannot hide changes in distance or variance', () => {
  const left = [[1e300, -1], [1e300, 1]], right = [[1e300, 10], [1e300, 11]];
  assert.equal(audit.mauveProxy(left, right).coverage, 0);
  assert.equal(audit.spectralDiversity(left, true).rank, 1);
  const result = audit.detectModelCollapse([{ corpus: ['a b'], embeddings: left }]);
  assert.equal(result.trajectory[0]!.embeddingVariance, 1);
});

test('invalid certificate thresholds and empty evidence cannot produce a pass', () => {
  assert.throws(() => audit.auditSyntheticDataset({ real, synthetic: real, thresholds: { minMauve: 1.1 } }), RangeError);
  assert.throws(() => audit.auditSyntheticDataset({ real, synthetic: { ...real, corpus: [] } }), RangeError);
  assert.throws(() => audit.auditSyntheticDataset({ real, synthetic: { ...real, embeddings: [] } }), RangeError);
});
