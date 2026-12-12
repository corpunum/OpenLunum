import assert from 'node:assert/strict';
import { test } from 'node:test';
import { seededRandom } from '../seeded-random.js';
import * as h from '../bayesian-hierarchical-eval.js';

function close(actual: number | null, expected: number, tolerance = 1e-9) {
  assert.ok(actual !== null && Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);
}

test('classic James–Stein uses p−2 and estimates total risk', () => {
  const fit = h.jamesStein([2, 0, 0], 2, { method: 'classic' });
  close(fit.shrinkage[0]!, 0.5);
  close(fit.estimates[0]!, 1);
  close(fit.mleRisk, 6);
  close(fit.sure, 5);
  close(fit.estimatedRiskReduction, 1);
  assert.ok(fit.riskReductionCertified);
});

test('positive part avoids sign reversal and uses the constant-estimator SURE inside the cap', () => {
  const y = [0.5, 0, 0, 0];
  const classic = h.jamesStein(y, 1, { method: 'classic' });
  const positive = h.jamesStein(y, 1);
  close(classic.estimates[0]!, -3.5);
  close(classic.sure, -12);
  assert.deepEqual(positive.estimates, [0, 0, 0, 0]);
  close(positive.sure, -3.75);
});

test('positive part is defined at the exact target where classic is singular', () => {
  const y = [2, 2, 2];
  assert.throws(() => h.jamesStein(y, 1, { method: 'classic', target: 2 }), /singular/);
  const fit = h.jamesStein(y, 1, { target: 2 });
  assert.deepEqual(fit.estimates, y);
  close(fit.sure, -3);
});

test('fitting a grand mean costs one degree of freedom and preserves the mean', () => {
  const fit = h.jamesStein([8, 9, 10, 11, 12], 1, { target: 'grandMean' });
  assert.equal(fit.df, 4);
  close(fit.target, 10);
  close(fit.shrinkage[0]!, 0.2);
  close(fit.estimates[0]!, 8.4);
  close(fit.estimates.reduce((a, b) => a + b), 50);
  close(fit.sure, 4.6);
  assert.ok(fit.riskReductionCertified);
});

test('Stein certification requires three residual dimensions', () => {
  for (const fit of [h.jamesStein([1, 2], 1), h.jamesStein([1, 2, 3], 1, { target: 'grandMean' })]) {
    assert.equal(fit.riskReductionCertified, false);
    assert.ok(fit.shrinkage.every(b => b === 0));
    close(fit.sure, fit.mleRisk);
  }
});

test('heteroscedastic classic uses Berger shrinkage with an exact SURE gain', () => {
  const fit = h.jamesStein([1, 2, 4], [1, 2, 4], { method: 'classic' });
  for (const [i, v] of [1, 2, 4].entries()) {
    close(fit.shrinkage[i]!, 1 / (3 * v));
    close(fit.estimates[i]!, v - 1 / 3);
  }
  close(fit.estimatedRiskReduction, 1 / 3);
  assert.ok(fit.riskReductionCertified);
});

test('heteroscedastic positive part prevents overshoot and accounts for estimated intercept', () => {
  const fit = h.jamesStein([3, 3, 3, 3], [1, 2, 4, 8], { target: 'grandMean', method: 'positivePart' });
  assert.deepEqual(fit.shrinkage, [1, 0.5, 0.25, 0.125]);
  close(fit.sure, 9);
  assert.ok(fit.riskReductionCertified);
});

test('Morris recovers a known fixed point and shrinks noisier coordinates more', () => {
  const v = [1, 2, 5, 10];
  const y = v.map(value => 2 + Math.sqrt(value + 3));
  const fit = h.jamesStein(y, v, { target: 2 });
  assert.equal(fit.method, 'morris');
  close(fit.priorVariance!, 3);
  for (const [i, value] of v.entries()) close(fit.shrinkage[i]!, 0.5 * value / (value + 3));
  assert.equal(fit.riskReductionCertified, false);
});

test('Morris uses bias-corrected shrinkage even on the zero variance boundary', () => {
  const fit = h.jamesStein([3, 3, 3, 3, 3], 1, { target: 'grandMean', method: 'morris' });
  assert.equal(fit.priorVariance, 0);
  assert.ok(fit.shrinkage.every(b => b === 0.5));
  close(fit.sure, 1);
});

test('Morris SURE agrees with numerical divergence including the fitted variance and center', () => {
  const v = [1, 3, 4, 9, 20];
  for (const y of [[1, 10, -5, 9, 2], [1, 1, 1, 1, 2]]) {
    const estimate = (row: number[]) => h.jamesStein(row, v, { target: 'grandMean' });
    const fit = estimate(y);
    let risk = -fit.mleRisk;
    for (const [i, value] of y.entries()) {
      const step = 1e-4;
      const change = (d: number) => estimate(y.with(i, value + d)).estimates[i]!;
      risk += (fit.estimates[i]! - value) ** 2 + v[i]! * (change(step) - change(-step)) / step;
    }
    close(fit.sure, risk, 1e-6);
  }
});

test('classic and positive-part Stein dominate MLE on a seeded Gaussian hierarchy', () => {
  const random = seededRandom(947);
  const gaussian = () => Math.sqrt(-2 * Math.log1p(-random())) * Math.cos(2 * Math.PI * random());
  const trials = 5000;
  let mle = 0, classic = 0, positive = 0, sure = 0;
  for (let trial = 0; trial < trials; trial++) {
    const truth = Array.from({ length: 8 }, () => gaussian() / 2);
    const y = truth.map(theta => theta + gaussian());
    const loss = (row: number[]) => row.reduce((total, x, i) => total + (x - truth[i]!) ** 2, 0);
    const fit = h.jamesStein(y, 1);
    mle += loss(y);
    classic += loss(h.jamesStein(y, 1, { method: 'classic' }).estimates);
    positive += loss(fit.estimates);
    sure += fit.sure;
  }
  close(mle / trials, 8, 0.2);
  close(classic / trials, 8 - 6 / 1.25, 0.2);
  assert.ok(positive < classic && classic < mle);
  close(positive / trials, sure / trials, 0.2);
});

test('Stein shrinkage is stable under large translations, rescaling, and overflowing raw squares', () => {
  const fit = h.jamesStein([1, 2, 3], 2);
  const translated = h.jamesStein([1e12 + 1, 1e12 + 2, 1e12 + 3], 2, { target: 1e12 });
  const scaled = h.jamesStein([1e-100, 2e-100, 3e-100], 2e-200);
  close(translated.sure, fit.sure);
  close(scaled.sure / 1e-200, fit.sure);
  close(h.jamesStein([1e200, -1e200, 0], 1).sure, 3);
});

test('Stein rejects invalid observations, variances, target and dimensions', () => {
  assert.throws(() => h.jamesStein([], 1), RangeError);
  assert.throws(() => h.jamesStein([1, 2, 3], [1, 2]), RangeError);
  assert.throws(() => h.jamesStein([1, 2, NaN], 1), RangeError);
  assert.throws(() => h.jamesStein([1, 2, 3], 1, { target: Infinity }), RangeError);
  for (const bad of [0, -1, NaN, Infinity]) assert.throws(() => h.jamesStein([1, 2, 3], [1, bad, 1]), RangeError);
});

const normalMethods = ['DL', 'PM', 'REML'] as const;
const normalSample = [-2, 0, 1, 7].map((y, i) => ({ y, variance: 2 ** i }));

test('DerSimonian–Laird uses fixed-effect Q and the inverse-variance correction', () => {
  const fit = h.normalNormal(normalSample, { method: 'DL' });
  assert.equal(fit.df, 3);
  close(fit.Q, 299 / 30);
  close(fit.H2, 299 / 90);
  close(fit.I2, 209 / 299);
  close(fit.tau2, (fit.Q - 3) / (7 / 6));
  close(fit.mu, 0.7133805531547796);
});

test('balanced estimates all equal the sample variance minus sampling variance', () => {
  const groups = [-2, 0, 2].map(y => ({ y, variance: 1 }));
  for (const method of normalMethods) {
    const fit = h.normalNormal(groups, { method });
    close(fit.tau2, 3);
    close(fit.mu, 0);
    close(fit.hksjSE, Math.sqrt(4 / 3));
  }
});

test('Paule–Mandel solves the residual Q equation with unequal precisions', () => {
  const fit = h.normalNormal(normalSample, { method: 'PM' });
  close(fit.tau2, 9.492194700033968, 1e-11);
  close(fit.mu, 0.9045556547581035);
  close(fit.residualQ, fit.df, 1e-12);
});

test('REML solves the restricted score equation with unequal precisions', () => {
  const fit = h.normalNormal(normalSample);
  const w = normalSample.map(g => 1 / (g.variance + fit.tau2));
  const total = w.reduce((s, x) => s + x, 0);
  const trace = total - w.reduce((s, x) => s + x ** 2, 0) / total;
  const quadratic = normalSample.reduce((s, g, i) => s + (w[i]! * (g.y - fit.mu)) ** 2, 0);
  close(fit.tau2, 7.490476295013426, 1e-11);
  close(trace, quadratic, 1e-12);
});

test('REML compares a local maximum at zero against a better interior maximum', () => {
  const fit = h.normalNormal([{ y: 0, variance: 0.001 }, { y: 0, variance: 0.001 }, { y: 10, variance: 1 }]);
  close(fit.tau2, 32.32647297650429);
  close(fit.mu, 3.266047297650429);
});

test('identical scores imply complete pooling and zero HKSJ residual scale', () => {
  for (const method of normalMethods) {
    const fit = h.normalNormal(normalSample.map(g => ({ ...g, y: 5 })), { method });
    assert.equal(fit.tau2, 0);
    assert.equal(fit.Q, 0);
    assert.equal(fit.I2, 0);
    assert.deepEqual(fit.hksjCI, [5, 5]);
    assert.ok(fit.posteriors.every(p => p.shrinkage === 1 && p.mean === 5 && p.variance === 0));
  }
});

test('unmodified HKSJ uses a Student t pivot and allows residual scale below one', () => {
  const fit = h.normalNormal([{ y: 0, variance: 4 }, { y: 1, variance: 4 }], { level: 0.9 });
  assert.equal(fit.tau2, 0);
  assert.equal(fit.I2, 0);
  close(fit.H2, 1 / 8);
  close(fit.hksjSE, 0.5);
  // t(1) is Cauchy.
  close(fit.hksjCI[0], 0.5 - 0.5 * Math.tan(0.45 * Math.PI));
  close(fit.hksjCI[1], 0.5 + 0.5 * Math.tan(0.45 * Math.PI));
});

test('normal BLUPs and conditional credible intervals use posterior precision', () => {
  const fit = h.normalNormal(normalSample);
  for (const [i, p] of fit.posteriors.entries()) {
    const { y, variance } = normalSample[i]!;
    close(p.variance, 1 / (1 / variance + 1 / fit.tau2));
    close(p.mean, p.variance * (y / variance + fit.mu / fit.tau2));
    close(p.credibleInterval[0], p.mean - 1.959963984540054 * Math.sqrt(p.variance));
    close(p.credibleInterval[1], p.mean + 1.959963984540054 * Math.sqrt(p.variance));
  }
});

test('less precise groups have smaller normalized weights and greater shrinkage', () => {
  const fit = h.normalNormal(normalSample);
  close(fit.weights.reduce((s, x) => s + x, 0), 1);
  close(normalSample.reduce((s, g, i) => s + g.y * fit.weights[i]!, 0), fit.mu);
  for (const [i, p] of fit.posteriors.entries()) {
    close(p.shrinkage + p.dataWeight, 1);
    if (i > 0) {
      assert.ok(fit.weights[i - 1]! > fit.weights[i]!);
      assert.ok(fit.posteriors[i - 1]!.shrinkage < p.shrinkage);
    }
  }
});

test('normal fitting preserves variance units and large common offsets', () => {
  for (const method of normalMethods) {
    const ref = h.normalNormal(normalSample, { method });
    const tiny = normalSample.map(g => ({ y: 1e-80 * g.y, variance: 1e-160 * g.variance }));
    const shifted = normalSample.map(g => ({ ...g, y: 1e14 + g.y }));
    close(h.normalNormal(tiny, { method }).tau2 / 1e-160, ref.tau2);
    close(h.normalNormal(shifted, { method }).tau2, ref.tau2);
  }
});

test('normal precision correction remains finite when one group dominates by 200 orders', () => {
  const groups = [{ y: 1, variance: 1e-200 }, { y: 2, variance: 1 }, { y: 3, variance: 1 }];
  close(h.normalNormal(groups, { method: 'DL' }).tau2, 0.75);
  close(h.normalNormal(groups).tau2, 0.71364111420274);
});

test('all methods recover known heterogeneous variance on a balanced synthetic ensemble', () => {
  // Cross two latent offsets (variance 4) with both noise signs at each variance.
  const groups = Array.from({ length: 1024 }, (_, i) => {
    const variance = 2 ** (Math.floor(i / 4) % 4);
    const y = 3 + (i % 2 ? 2 : -2) + (i % 4 < 2 ? 1 : -1) * Math.sqrt(variance);
    return { y, variance };
  });
  for (const method of normalMethods) {
    const fit = h.normalNormal(groups, { method });
    close(fit.mu, 3);
    close(fit.tau2, 4, 0.01);
  }
});

test('normal fitting rejects insufficient data, invalid parameters and invalid options', () => {
  const g = { y: 1, variance: 1 };
  assert.throws(() => h.normalNormal([g]), RangeError);
  for (const bad of [{ y: NaN }, { variance: 0 }, { variance: Infinity }, { variance: -1 }, { n: 1.5 }]) {
    assert.throws(() => h.normalNormal([g, { ...g, ...bad }]), RangeError);
  }
  assert.throws(() => h.normalNormal([g, g], { level: 1 }), RangeError);
  assert.throws(() => h.normalNormal([g, g], { method: 'ML' as 'DL' }), RangeError);
});

function faCorrelation(x: number[], y: number[]) {
  const mx = x.reduce((s, z) => s + z, 0) / x.length;
  const my = y.reduce((s, z) => s + z, 0) / y.length;
  const cross = x.reduce((s, z, i) => s + (z - mx) * (y[i]! - my), 0);
  return cross / Math.sqrt(x.reduce((s, z) => s + (z - mx) ** 2, 0) * y.reduce((s, z) => s + (z - my) ** 2, 0));
}

function faFixture() {
  const latent: number[][] = [], masked: (number | null)[][] = [];
  // Orthogonal Fourier modes give known factor and noise covariances.
  const complete = Array.from({ length: 96 }, (_, i) => {
    const t = 2 * Math.PI * i / 96;
    const z = [Math.SQRT2 * Math.cos(t), Math.SQRT2 * Math.sin(t)];
    latent.push(z);
    const row = Array.from({ length: 6 }, (_, j) =>
      10 * j + z[+(j >= 3)]! + 0.2 * Math.sin((j + 2) * t));
    masked.push(row.map((v, j) => i % 6 === j ? (i % 2 ? null : NaN) : v));
    return row;
  });
  return { complete, latent, masked };
}

const faData = faFixture();
const faFull = h.factorAnalysis(faData.complete, { factors: 2 });
const faPartial = h.factorAnalysis(faData.masked, { factors: 2 });

test('Gaussian factor EM recovers known loadings, noise and means on orthogonal modes', () => {
  assert.ok(faFull.converged);
  faFull.means.forEach((v, j) => {
    close(v, j * 10);
    close(faFull.communalities[j]!, 1);
    close(faFull.uniquenesses[j]!, 0.02);
  });
  for (const ratio of faFull.explainedVarianceRatio) close(ratio, 3 / (6 * 1.02));
});

test('scree and KMO match the two equicorrelation blocks analytically', () => {
  const r = 1 / 1.02, partial = r / (1 + r);
  faFull.scree.forEach((value, j) => close(value, j < 2 ? 1 + 2 * r : 1 - r));
  close(faFull.kmo!, r ** 2 / (r ** 2 + partial ** 2));
});

test('observed-data likelihood agrees with the determinant of the fitted covariance', () => {
  const logDet = 2 * Math.log(3.02) + 4 * Math.log(0.02);
  close(faFull.logLikelihood, -96 / 2 * (6 * (1 + Math.log(2 * Math.PI)) + logDet));
});

test('regression and Bartlett scores recover both masked factors up to permutation and sign', () => {
  assert.ok(faPartial.converged);
  for (const scores of [faPartial.regressionScores, faPartial.bartlettScores]) {
    const matches = [0, 1].map(a => [0, 1].find(b =>
      Math.abs(faCorrelation(faData.latent.map(z => z[a]!), scores.map(row => row![b]!))) > 0.95));
    assert.deepEqual(matches.sort(), [0, 1]);
  }
});

test('imputation fills NaN and null while preserving every observed value', () => {
  let ss = 0;
  faData.masked.forEach((row, i) => row.forEach((v, j) => {
    if (v === null || Number.isNaN(v)) {
      ss += (faPartial.imputed[i]![j]! - faData.complete[i]![j]!) ** 2;
    } else {
      assert.equal(faPartial.imputed[i]![j], v);
      assert.equal(faPartial.predictionIntervals[i]![j], null);
    }
  }));
  assert.ok(Math.sqrt(ss / faData.masked.length) < 0.2);
});

test('prediction interval includes uniqueness and latent uncertainty given observed benchmarks', () => {
  const v = faPartial.posteriorCovariances[0]!, l = faPartial.loadings[0]!;
  const variance = faPartial.uniquenesses[0]! + l.reduce((s, x, a) =>
    s + x * l.reduce((t, y, b) => t + y * v[a]![b]!, 0), 0);
  const [lo, hi] = faPartial.predictionIntervals[0]![0]!;
  close((lo + hi) / 2, faPartial.imputed[0]![0]!);
  close((hi - lo) / 2, Math.sqrt(variance) * 1.959963984540054, 1e-8);
});

test('posterior covariance and regression shrinkage have the conjugate Gaussian form', () => {
  const v = faFull.posteriorCovariances[0]!;
  close(v[0]![0]!, 1 / 151);
  close(v[1]![1]!, 1 / 151);
  close(v[0]![1]!, 0);
  faFull.regressionScores.forEach((row, i) =>
    row.forEach((z, j) => close(z, faFull.bartlettScores[i]![j]! * 150 / 151)));
});

test('Bartlett scores solve the observed weighted least squares normal equations', () => {
  const { loadings, means, uniquenesses, bartlettScores } = faPartial;
  faData.masked.forEach((row, i) => {
    const [u, v] = bartlettScores[i]!;
    for (let a = 0; a < 2; a++) {
      let gradient = 0;
      row.forEach((y, j) => {
        if (y === null || Number.isNaN(y)) return;
        const l = loadings[j]!;
        const r = y - means[j]! - l[0]! * u! - l[1]! * v!;
        gradient += r * l[a]! / uniquenesses[j]!;
      });
      close(gradient, 0);
    }
  });
});

test('a model with no scores has the factor prior and unconditional predictions', () => {
  const fit = h.factorAnalysis([...faData.complete, Array(6).fill(null)], { factors: 2 });
  assert.deepEqual(fit.regressionScores.at(-1), [0, 0]);
  assert.deepEqual(fit.posteriorCovariances.at(-1), [[1, 0], [0, 1]]);
  assert.equal(fit.bartlettScores.at(-1), null);
  assert.deepEqual(fit.imputed.at(-1), fit.means);
  close(fit.logLikelihood, faFull.logLikelihood);
});

test('one observation cannot identify two Bartlett coordinates but gives proper predictions', () => {
  const data = [...faData.complete, [1, null, null, null, null, null]];
  const fit = h.factorAnalysis(data, { factors: 2, maxIterations: 4 });
  assert.equal(fit.bartlettScores.at(-1), null);
  assert.ok(fit.regressionScores.at(-1)!.every(Number.isFinite));
  assert.ok(fit.imputed.at(-1)!.every(Number.isFinite));
  const v = fit.posteriorCovariances.at(-1)!;
  assert.ok(v[0]![0]! + v[1]![1]! < 2);
});

test('Varimax concentrates loadings without changing communalities or cross-covariances', () => {
  const mixed = faData.complete.map((row, i) =>
    row.map((y, j) => y + 0.2 * faData.latent[i]![j < 3 ? 1 : 0]!));
  const plain = h.factorAnalysis(mixed, { factors: 2, rotation: 'none' });
  const rotated = h.factorAnalysis(mixed, { factors: 2, rotation: 'varimax' });
  close(rotated.logLikelihood, plain.logLikelihood);
  const product = (x: number[], y: number[]) => x[0]! * y[0]! + x[1]! * y[1]!;
  plain.loadings.forEach((x, i) => {
    close(rotated.communalities[i]!, plain.communalities[i]!);
    plain.loadings.forEach((y, j) => close(product(rotated.loadings[i]!, rotated.loadings[j]!), product(x, y)));
  });
  assert.ok(Math.max(...rotated.loadings[0]!.map(Math.abs)) > Math.max(...plain.loadings[0]!.map(Math.abs)));
});

test('Heywood guard maintains positive uniqueness and flags undefined KMO on collinear data', () => {
  const fit = h.factorAnalysis([[1, 1, 1], [2, 2, 2], [3, 3, 3]], { factors: 1, minUniqueness: 0.01 });
  assert.equal(fit.kmo, null);
  for (const psi of fit.uniquenesses) close(psi, 0.01 * 2 / 3);
  assert.ok(Number.isFinite(fit.logLikelihood));
});

test('EM reports iteration limits and improves observed likelihood with missing data', () => {
  const first = h.factorAnalysis(faData.masked, { factors: 2, maxIterations: 1 });
  const second = h.factorAnalysis(faData.masked, { factors: 2, maxIterations: 2 });
  assert.equal(first.iterations, 1);
  assert.equal(first.converged, false);
  assert.ok(first.logLikelihood < second.logLikelihood && second.logLikelihood < faPartial.logLikelihood);
});

test('factor fit transforms back to heterogeneous original units with large offsets', () => {
  const transformed = faData.complete.map(row => row.map((y, j) => 1e8 + y * (j + 1)));
  const fit = h.factorAnalysis(transformed, { factors: 2 });
  fit.means.forEach((mean, j) => {
    close(mean, 1e8 + j * 10 * (j + 1), 1e-7);
    close(fit.uniquenesses[j]!, 0.02 * (j + 1) ** 2, 1e-7);
    close(fit.communalities[j]!, (j + 1) ** 2, 1e-6);
  });
});

test('factor fit rejects ragged, infinite and unestimable benchmark columns', () => {
  for (const x of [[[1, 2], [3]], [[1, 2], [Infinity, 4]], [[1, 2], [1, 4]],
    [[null, 2], [1, 4]], [[NaN, 2], [null, 4]]]) {
    assert.throws(() => h.factorAnalysis(x, { factors: 1 }), RangeError);
  }
});

test('factor fit validates rank, numerical controls and interval level', () => {
  for (const options of [{ factors: 0 }, { factors: 1.5 }, { factors: 6 }, { maxIterations: 0 },
    { tolerance: NaN }, { minUniqueness: 0 }, { minUniqueness: 1 }, { level: 1 }]) {
    assert.throws(() => h.factorAnalysis(faData.complete, { factors: 2, ...options }), RangeError);
  }
});

const varyingCounts = [
  { k: 0, n: 2 }, { k: 9, n: 11 }, { k: 25, n: 45 }, { k: 32, n: 33 }, { k: 5, n: 12 },
];
const noTrials = { k: 0, n: 0 };
const uniform = { alpha: 1, beta: 1 };

test('regularized beta equals integer polynomial and arcsine distribution', () => {
  for (const x of [0, 0.0001, 0.1, 0.4, 0.5, 0.99, 1]) {
    close(h.regularizedBeta(x, 2, 3), 6 * x ** 2 - 8 * x ** 3 + 3 * x ** 4, 1e-14);
    close(h.regularizedBeta(x, 0.5, 0.5), 2 * Math.asin(Math.sqrt(x)) / Math.PI, 1e-14);
  }
});

test('inverse beta honors exact endpoints and one-sided power laws', () => {
  for (const p of [0, 0.025, 0.5, 0.975, 1]) {
    close(h.betaQuantile(p, 1, 4), 1 - (1 - p) ** 0.25, 1e-15);
    close(h.betaQuantile(p, 2, 1), Math.sqrt(p), 1e-15);
    close(h.betaQuantile(p, 0.5, 0.5), Math.sin(Math.PI * p / 2) ** 2, 1e-14);
  }
});

test('beta quantiles invert extreme tails without subtracting from one', () => {
  const x = h.betaQuantile(1e-20, 200, 2);
  close(x ** 200 * (201 - 200 * x) / 1e-20, 1, 1e-12);
  const tiny = h.betaQuantile(0.025, 0.01, 0.01);
  assert.ok(tiny > 0 && tiny < 1e-125);
  close(h.regularizedBeta(tiny, 0.01, 0.01), 0.025, 1e-14);
});

test('large balanced and unbalanced shapes retain sub-percent interval widths', () => {
  close(h.betaQuantile(0.025, 1e6, 1e6), 0.499307048334, 1e-12);
  close(h.betaQuantile(0.975, 123456, 345678), 0.2644182458425, 1e-12);
  close(h.regularizedBeta(0.5, 1e8, 1e8), 0.5);
});

test('beta functions reject invalid shapes and probabilities', () => {
  for (const fn of [h.betaQuantile, h.regularizedBeta]) {
    for (const x of [-1, 1.01, NaN, Infinity]) assert.throws(() => fn(x, 2, 3), RangeError);
    for (const x of [-1, 0, NaN, Infinity]) {
      assert.throws(() => fn(0.3, x, 2), RangeError);
      assert.throws(() => fn(0.3, 2, x), RangeError);
    }
  }
});

test('uniform prior gives exactly uniform predictive counts including the binomial coefficient', () => {
  for (const n of [0, 1, 15, 1e9]) {
    for (const k of [0, Math.floor(n / 2), n]) {
      close(h.betaBinomialLogLikelihood([{ k, n }], uniform), -Math.log(n + 1), 1e-12);
    }
  }
});

test('beta-binomial predictive mass normalizes with fractional shapes', () => {
  const prior = { alpha: 0.25, beta: 3.2 };
  const probabilities = Array.from({ length: 41 }, (_, k) =>
    Math.exp(h.betaBinomialLogLikelihood([{ k, n: 40 }], prior)));
  close(probabilities.reduce((s, p) => s + p), 1, 1e-13);
});

test('unweighted moments remove the within-binomial variance', () => {
  // E[r(1-r)] = .16, mu=.5, design factor .9
  const data = [2, 8].map(k => ({ k, n: 10 }));
  const prior = h.fitBetaBinomial(data, 'mom');
  close(prior.mu, 0.5);
  close(prior.concentration, 0.16 / (0.25 * 0.9 - 0.16));
  close(h.fitBetaBinomial(data, 'weightedMom').concentration, prior.concentration);
});

test('variance weighting accounts for unequal trial counts in both moment equations', () => {
  const weighted = h.fitBetaBinomial(varyingCounts, 'weightedMom');
  close(weighted.mu, 71 / 103);
  close(weighted.concentration, 3.8206869075306775);
  const equal = h.fitBetaBinomial(varyingCounts, 'mom');
  close(equal.mu, (9 / 11 + 25 / 45 + 32 / 33 + 5 / 12) / 5);
  close(equal.concentration, 1.7191522111266921);
});

test('joint marginal MLE agrees with independent digamma score roots for unequal n', () => {
  const fit = h.fitBetaBinomial(varyingCounts);
  close(fit.alpha, 1.73678149257873, 1e-10);
  close(fit.beta, 1.03283285009299, 1e-10);
  close(fit.logLikelihood, -13.13631685041963, 1e-11);
  for (const method of ['mom', 'weightedMom'] as const) {
    assert.ok(fit.logLikelihood > h.fitBetaBinomial(varyingCounts, method).logLikelihood);
  }
  for (const scale of [0.999, 1.001]) {
    assert.ok(fit.logLikelihood > h.betaBinomialLogLikelihood(varyingCounts,
      { alpha: fit.alpha! * scale, beta: fit.beta! * scale }));
  }
});

test('MLE is invariant to permutation and swaps shapes under pass/fail reversal', () => {
  const direct = h.fitBetaBinomial(varyingCounts);
  const reverse = h.fitBetaBinomial(varyingCounts.toReversed().map(({ k, n }) => ({ k: n - k, n })));
  close(reverse.alpha, direct.beta!);
  close(reverse.beta, direct.alpha!);
  close(reverse.logLikelihood, direct.logLikelihood);
});

test('very large trials retain rare failures and estimate dispersion on the log scale', () => {
  const n = 5e15;
  const rare = h.fitBetaBinomial([{ k: n - 1, n }, { k: n, n }]);
  close(rare.logLikelihood, -1 - Math.log(2), 1e-12);
  const fit = h.fitBetaBinomial([1, 50, 5].map(k => ({ k, n })));
  close(fit.concentration / n, 0.03096630947, 1e-10);
  assert.ok(Number.isFinite(fit.logLikelihood));
});

test('homogeneous counts pool completely while overdispersed counts yield a finite prior', () => {
  for (const method of ['mle', 'mom', 'weightedMom'] as const) {
    const fit = h.betaBinomial([10, 20, 40].map(n => ({ n, k: n / 2 })), { method });
    assert.equal(fit.prior.boundary, 'complete');
    assert.equal(fit.prior.concentration, Infinity);
    for (const p of fit.posteriors) {
      assert.equal(p.mean, 0.5);
      assert.equal(p.variance, 0);
      assert.equal(p.dataWeight, 0);
      assert.equal(p.probabilityBest, 1 / 3);
    }
    const spread = h.fitBetaBinomial([0, 2, 4, 8, 10].map(k => ({ k, n: 10 })), method);
    assert.ok(spread.concentration > 0 && spread.concentration < 2);
  }
});

test('binomial limit handles all failures or all passes without pseudo-counts', () => {
  for (const rate of [0, 1]) {
    const fit = h.betaBinomial([2, 4, 8].map(n => ({ k: n * rate, n })));
    close(fit.prior.logLikelihood, 0);
    for (const row of fit.posteriors) assert.deepEqual(row.credibleInterval, [rate, rate]);
  }
});

test('all-or-nothing groups attain the two-point limit and split tied wins', () => {
  const groups = [{ n: 3, k: 3 }, { n: 30, k: 0 }, { n: 4, k: 4 }];
  const fit = h.betaBinomial(groups);
  assert.equal(fit.prior.boundary, 'extremes');
  close(fit.prior.mu, 2 / 3);
  assert.deepEqual(fit.posteriors.map(p => p.probabilityBest), [0.5, 0, 0.5]);
  const missing = h.betaBinomial([...groups, noTrials]).posteriors.at(-1)!;
  close(missing.mean, 2 / 3);
  close(missing.variance, 2 / 9);
  assert.deepEqual(missing.credibleInterval, [0, 1]);
  close(missing.probabilityBest, 2 / 9, 0.01);
});

test('Bernoulli-only observations do not identify concentration', () => {
  const fit = h.fitBetaBinomial([1, 0, 1].map(k => ({ k, n: 1 })));
  assert.equal(fit.boundary, 'unidentified');
  close(fit.mu, 2 / 3);
  close(fit.logLikelihood, Math.log(4 / 27));
});

test('zero trials leave prior inference unchanged and return the prior distribution', () => {
  for (const method of ['mle', 'mom', 'weightedMom'] as const) {
    const prior = h.fitBetaBinomial(varyingCounts, method);
    const fit = h.betaBinomial([...varyingCounts, noTrials], { method, draws: 256 });
    assert.deepEqual(fit.prior, prior);
    const row = fit.posteriors.at(-1)!;
    close(row.mean, prior.mu);
    close(row.variance, prior.mu * (1 - prior.mu) / (1 + prior.concentration));
    assert.equal(row.dataWeight, 0);
    assert.equal(row.shrinkage, 1);
  }
});

test('posterior shapes, ESS, mean, mode and variance obey beta conjugacy', () => {
  const [p] = h.betaBinomial([{ k: 7, n: 10 }], { prior: { alpha: 2, beta: 5 } }).posteriors;
  assert.equal(p!.alpha, 9);
  assert.equal(p!.beta, 8);
  assert.equal(p!.effectiveSampleSize, 17);
  close(p!.mean, 9 / 17);
  close(p!.mode, 8 / 15);
  close(p!.variance, 72 / (17 ** 2 * 18));
  close(h.regularizedBeta(p!.credibleInterval[0], 9, 8), 0.025, 1e-13);
  close(h.regularizedBeta(p!.credibleInterval[1], 9, 8), 0.975, 1e-13);
});

test('beta shrinkage falls strictly as sample size increases at fixed observed rate', () => {
  const groups = [0, 1, 2, 8, 1000].map(n => ({ k: n, n }));
  const result = h.betaBinomial(groups, { prior: { alpha: 2, beta: 3 }, draws: 500 });
  result.posteriors.forEach((p, i, rows) => {
    close(p.dataWeight, groups[i]!.n / (groups[i]!.n + 5));
    close(p.mean, 0.4 * p.shrinkage + p.dataWeight);
    if (i > 0) assert.ok(p.shrinkage < rows[i - 1]!.shrinkage && p.mean > rows[i - 1]!.mean);
  });
});

test('posterior modes cover monotone, flat, U-shaped and nearly uniform densities', () => {
  const mode = (alpha: number, beta: number) =>
    h.betaBinomial([noTrials], { prior: { alpha, beta } }).posteriors[0]!.mode;
  assert.equal(mode(1, 1), null);
  assert.equal(mode(0.5, 0.7), null);
  assert.equal(mode(1, 4), 0);
  assert.equal(mode(6, 1), 1);
  assert.equal(mode(0.7, 1), 0);
  assert.equal(mode(1, 0.7), 1);
  close(mode(1 + Number.EPSILON, 1 + 2 * Number.EPSILON), 1 / 3);
});

test('seeded probability of best recovers the integral of Beta(2,1) against uniform', () => {
  const data = [noTrials, { k: 1, n: 1 }];
  const options = { prior: uniform, draws: 40000, seed: 912 };
  const fit = h.betaBinomial(data, options);
  assert.deepEqual(fit, h.betaBinomial(data, options));
  close(fit.posteriors[1]!.probabilityBest, 2 / 3, 0.008);
  assert.deepEqual(fit.posteriors.map(p => p.rank), [2, 1]);
  assert.notDeepEqual(fit.posteriors, h.betaBinomial(data, { ...options, seed: 1 }).posteriors);
});

test('identical beta posteriors have equal ranks and share Monte Carlo wins exactly', () => {
  const groups = [noTrials, { k: 2, n: 3 }, noTrials];
  const { posteriors } = h.betaBinomial(groups, { prior: { alpha: 0.2, beta: 0.7 }, draws: 1001 });
  assert.equal(posteriors[0]!.probabilityBest, posteriors[2]!.probabilityBest);
  close(posteriors.reduce((s, p) => s + p.probabilityBest, 0), 1);
  assert.deepEqual(posteriors.map(p => p.rank), [2.5, 1, 2.5]);
});

test('invalid count panels and missing information fail explicitly', () => {
  for (const data of [[], [noTrials], [{ k: 2, n: 1 }], [{ k: -1, n: 2 }], [{ k: 1.5, n: 2 }],
    [{ k: 0, n: Infinity }], [{ k: 1, n: 1e20 }]]) {
    assert.throws(() => h.betaBinomial(data), RangeError);
  }
  assert.throws(() => h.fitBetaBinomial(varyingCounts, 'bad' as 'mle'), RangeError);
});

test('invalid shapes, conflicting priors and invalid simulation controls are rejected', () => {
  for (const options of [{ prior: { alpha: 1, beta: 0 } }, { prior: uniform, method: 'mom' as const },
    { draws: 0 }, { seed: -1 }, { seed: 2 ** 32 }, { level: 0 }, { level: NaN }]) {
    assert.throws(() => h.betaBinomial(varyingCounts, options), RangeError);
  }
});

test('package index exposes the hierarchical namespace', async () => {
  const { bayesian_hierarchical_eval } = await import('../index.js');
  assert.equal(bayesian_hierarchical_eval.runHierarchicalEvalAudit, h.runHierarchicalEvalAudit);
});

test('full audit reproduces individual fits and respects independent panel sizes', () => {
  const input = {
    binomial: varyingCounts, betaOptions: { method: 'mom', seed: 39, draws: 256 },
    normal: normalSample, normalOptions: { method: 'PM' }, steinOptions: { target: 0 },
    benchmarks: faData.masked, factorOptions: { factors: 2 },
  } as const;
  const snapshot = structuredClone(input);
  const report = h.runHierarchicalEvalAudit(input);
  assert.deepEqual(report.factors, faPartial);
  assert.deepEqual(report.normal!.posteriors, h.normalNormal(input.normal, input.normalOptions).posteriors);
  assert.deepEqual(report.binomial!.posteriors, h.betaBinomial(input.binomial, input.betaOptions).posteriors);
  assert.equal(report.normal!.stein.target, 0);
  assert.equal(report.normal!.stein.method, 'morris');
  assert.deepEqual(input, snapshot);
  assert.deepEqual(h.runHierarchicalEvalAudit(input), report);
});

test('audit uses paired midranks, reports reversals and excludes missing raw rates', () => {
  const report = h.runHierarchicalEvalAudit({
    binomial: [{ k: 1, n: 1 }, { k: 80, n: 100 }, { k: 80, n: 100 }, { k: 3, n: 10 }, noTrials],
    betaOptions: { prior: { alpha: 10, beta: 10 }, draws: 128 },
  });
  const d = report.binomial!.diagnostics;
  assert.equal(report.normal, null);
  assert.equal(report.factors, null);
  assert.deepEqual(d.shifts.map(r => r.rawRank), [1, 2.5, 2.5, 4]);
  assert.deepEqual(d.shifts.map(r => r.shift), [-2, 1, 1, 0]);
  close(d.meanAbsoluteShift, 1);
  close(d.kendallTau, 1 / 5);
  close(d.sizeShrinkageTau, -1);
  assert.deepEqual(d.bySize.map(row => row.n), [0, 1, 10, 100, 100]);
});

test('tau-b accounts for ties present only in raw rates', () => {
  const report = h.runHierarchicalEvalAudit({
    binomial: [{ k: 1, n: 1 }, { k: 8, n: 8 }, { k: 0, n: 1 }],
    betaOptions: { prior: uniform, draws: 100 },
  });
  close(report.binomial!.diagnostics.kendallTau, 2 / Math.sqrt(6));
});

test('undefined audit correlations and unavailable ranks remain null', () => {
  const report = h.runHierarchicalEvalAudit({
    normal: [0, 1, 2].map(y => ({ y, variance: 10 })),
    binomial: [noTrials, noTrials], betaOptions: { prior: uniform },
  });
  assert.equal(report.normal!.diagnostics.kendallTau, null);
  assert.equal(report.normal!.diagnostics.sizeShrinkageTau, null);
  assert.deepEqual(report.normal!.diagnostics.bySize, []);
  assert.equal(report.binomial!.diagnostics.meanAbsoluteShift, null);
  assert.equal(report.binomial!.diagnostics.kendallTau, null);
  assert.deepEqual(report.binomial!.diagnostics.shifts, []);
});

test('normal panel reports both BLUP and Stein shifts and uses only supplied sample sizes', () => {
  const normal = normalSample.map((g, i) => i === 1 ? g : { ...g, n: 80 / g.variance });
  const fit = h.runHierarchicalEvalAudit({ normal }).normal!;
  close(fit.diagnostics.sizeShrinkageTau, -1);
  close(fit.stein.diagnostics.sizeShrinkageTau, -1);
  assert.deepEqual(fit.diagnostics.bySize.map(row => row.index), [3, 2, 0]);
  assert.equal(fit.stein.df, normal.length - 1);
  assert.equal(fit.stein.diagnostics.shifts.length, normal.length);
});

test('audit rejects empty inputs and configuration with no corresponding observations', () => {
  assert.throws(() => h.runHierarchicalEvalAudit({}), RangeError);
  assert.throws(() => h.runHierarchicalEvalAudit({ normal: normalSample, betaOptions: {} }), RangeError);
  assert.throws(() => h.runHierarchicalEvalAudit({ binomial: varyingCounts, factorOptions: { factors: 1 } }), RangeError);
});

test('a highly imbalanced beta upper tail retains precision near zero', () => {
  // For Beta(2,b), survival(x)=(1-x)^b (1+b*x).
  const b = 8e15;
  for (const p of [0.975, 1 - Number.EPSILON]) {
    const x = h.betaQuantile(p, 2, b);
    const survival = Math.exp(b * Math.log1p(-x)) * (1 + b * x);
    close(survival / (1 - p), 1, 1e-12);
  }
  const level = 1 - Number.EPSILON / 2;
  const [p] = h.betaBinomial([noTrials], { prior: { alpha: 2, beta: b }, level }).posteriors;
  const hi = p!.credibleInterval[1];
  close(Math.exp(b * Math.log1p(-hi)) * (1 + b * hi) / ((1 - level) / 2), 1, 1e-12);
});

test('interior MLE satisfies both score equations across seeded heterogeneous panels', () => {
  const random = seededRandom(321);
  let interior = 0;
  for (let trial = 0; trial < 80; trial++) {
    const groups = Array.from({ length: 10 }, () => {
      const n = 1 + Math.floor(random() * 50);
      return { n, k: Math.floor(random() * (n + 1)) };
    });
    const { alpha, beta } = h.fitBetaBinomial(groups);
    if (alpha === null || beta === null) continue;
    interior++;
    // Differentiate the finite rising factorial products directly.
    let da = 0, db = 0;
    for (const { k, n } of groups) {
      for (let j = 0; j < n; j++) {
        const common = 1 / (alpha + beta + j);
        da += (j < k ? 1 / (alpha + j) : 0) - common;
        db += (j < n - k ? 1 / (beta + j) : 0) - common;
      }
    }
    close(alpha * da, 0, 1e-8);
    close(beta * db, 0, 1e-8);
  }
  assert.ok(interior > 70);
});
