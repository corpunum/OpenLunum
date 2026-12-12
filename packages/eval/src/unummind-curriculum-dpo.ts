/** Offline UnumMind-1 diagnostics. Log probabilities and KL estimates use nats.
 * All thresholds are evaluation policy, independent of the model or optimizer. */

function finite(x: number) {
  if (!Number.isFinite(x)) throw new RangeError('Expected finite number');
  return x;
}

function positive(x: number) {
  if (finite(x) <= 0) throw new RangeError('Expected positive number');
  return x;
}

function unit(x: number) {
  if (finite(x) < 0 || x > 1) throw new RangeError('Expected rate in [0, 1]');
  return x;
}

function integer(x: number, min = 1) {
  if (!Number.isSafeInteger(x) || x < min) throw new RangeError('Invalid integer');
  return x;
}

// Compensate cancellation in signed log ratios. Scale first only if a sum
// could overflow even though its mean is representable.
function mean(xs: readonly number[]) {
  if (!xs.length) throw new RangeError('Expected nonempty batch');
  let peak = 0;
  for (const x of xs) peak = Math.max(peak, Math.abs(x));
  if (!Number.isFinite(peak)) return peak;
  const scale = peak >= Number.MAX_VALUE / xs.length ? peak : 1;
  let sum = 0;
  let correction = 0;
  for (const x of xs) {
    const y = x / scale;
    const next = sum + y;
    correction += Math.abs(sum) >= Math.abs(y) ? (sum - next) + y : (y - next) + sum;
    sum = next;
  }
  return ((sum + correction) / xs.length) * scale;
}

export function logSigmoid(x: number) {
  finite(x);
  return x >= 0 ? 0 - Math.log1p(Math.exp(-x)) : x - Math.log1p(Math.exp(x));
}

export function sigmoid(x: number) {
  finite(x);
  const e = Math.exp(-Math.abs(x));
  return x >= 0 ? 1 / (1 + e) : e / (1 + e);
}

const logMax = Math.log(Number.MAX_VALUE);

/** Schulman k3 for log(pi / ref). Saturate only outside binary64 range.
 * The local series avoids subtracting two almost equal linear terms. */
export function schulmanK3(logRatio: number) {
  const x = -finite(logRatio);
  if (x > logMax) return Number.MAX_VALUE;
  if (Math.abs(x) < 1e-3) {
    return x * x * (1 / 2 + x * (1 / 6 + x * (1 / 24 + x * (1 / 120 + x / 720))));
  }
  return Math.expm1(x) - x;
}

/** Empirical estimators over individual responses, with equal weight on
 * chosen and rejected responses. A KL interpretation assumes pi sampling. */
export function estimateKl(logRatios: readonly number[]) {
  let peak = 0;
  for (const x of logRatios) peak = Math.max(peak, -finite(x));
  const meanLogRatio = mean(logRatios);
  if (peak <= logMax) {
    return { meanLogRatio, meanK3: mean(logRatios.map(schulmanK3)), k3Saturated: false };
  }
  // An individual observation can overflow while the batch mean still fits.
  // Above 42 the omitted (1+x) is below one ulp of exp(x).
  const scaled = logRatios.map(x => -x > 42 ? Math.exp(-x - peak) : schulmanK3(x) * Math.exp(-peak));
  const logMean = peak + Math.log(mean(scaled));
  const k3Saturated = logMean > logMax;
  return { meanLogRatio, meanK3: k3Saturated ? Number.MAX_VALUE : Math.exp(logMean), k3Saturated };
}

export interface ResponseScore {
  logPi: number;
  logRef: number;
  /** Number of scored completion tokens, required for length normalization. */
  length?: number;
}

export interface PreferencePair {
  chosen: ResponseScore;
  rejected: ResponseScore;
}

export interface PreferenceOptions {
  beta: number;
  lengthNormalize?: boolean;
}

function logRatio({ logPi, logRef, length }: ResponseScore, normalize = false) {
  if (length !== undefined) integer(length);
  if (normalize && length === undefined) throw new RangeError('Missing completion length');
  return finite((finite(logPi) - finite(logRef)) / (normalize ? length! : 1));
}

const accuracy = (margin: number) => margin === 0 ? 0.5 : Number(margin > 0);

function paired(pairs: readonly PreferencePair[], { beta, lengthNormalize }: PreferenceOptions) {
  positive(beta);
  const rows = pairs.map(({ chosen, rejected }) => {
    const chosenLogRatio = logRatio(chosen, lengthNormalize);
    const rejectedLogRatio = logRatio(rejected, lengthNormalize);
    const chosenReward = finite(beta * chosenLogRatio);
    const rejectedReward = finite(beta * rejectedLogRatio);
    const delta = finite(chosenReward - rejectedReward);
    return {
      chosenLogRatio, rejectedLogRatio, chosenReward, rejectedReward, delta, accuracy: accuracy(delta),
      displaced: delta > 0 && chosenReward < 0,
    };
  });
  const kl = estimateKl(rows.flatMap(r => [r.chosenLogRatio, r.rejectedLogRatio]));
  const rewardAccuracy = mean(rows.map(r => r.accuracy));
  const displacementRate = mean(rows.map(r => Number(r.displaced)));
  return { rows, kl, rewardAccuracy, displacementRate };
}

/** DPO and conservative DPO. gradientWeight is -d(loss)/d(delta), so
 * smoothing can reverse the update on an overconfident preference. */
export function computeDpo(
  pairs: readonly PreferencePair[], options: PreferenceOptions & { epsilon?: number },
) {
  const { epsilon = 0 } = options;
  if (unit(epsilon) >= 0.5) throw new RangeError('Expected epsilon in [0, 0.5)');
  const { rows, ...summary } = paired(pairs, options);
  const perPair = rows.map(r => ({
    ...r, gradientWeight: sigmoid(-r.delta) - epsilon,
    loss: 0 - (1 - epsilon) * logSigmoid(r.delta) - epsilon * logSigmoid(-r.delta),
  }));
  return { ...summary, perPair, meanLoss: mean(perPair.map(r => r.loss)) };
}

/** IPO (Azar et al.). The regression target is in unscaled log-ratio units. */
export function computeIpo(pairs: readonly PreferencePair[], options: PreferenceOptions) {
  const { rows, ...summary } = paired(pairs, options);
  const target = finite(0.5 / options.beta);
  const perPair = rows.map(r => {
    const margin = finite(r.chosenLogRatio - r.rejectedLogRatio);
    const error = margin - target;
    return { ...r, margin, error, loss: error ** 2 };
  });
  const mse = mean(perPair.map(r => r.loss));
  return {
    ...summary, perPair, target, meanLoss: mse, mse, rmse: Math.sqrt(mse),
    overshootRate: mean(perPair.map(r => Number(r.error > 0))),
    underfitRate: mean(perPair.map(r => Number(r.error < 0))),
  };
}

export interface KtoSample extends ResponseScore {
  desirable: boolean;
}

export interface KtoOptions extends PreferenceOptions {
  lambdaD?: number;
  lambdaU?: number;
  z0?: number;
  baselineEstimator?: 'k3' | 'logRatio';
  maxKlDrift?: number;
  /** Inclusive limits on lambdaD * nD / (lambdaU * nU). Default [1, 4/3]. */
  weightRatioRange?: readonly [number, number];
}

/** KTO (Ethayarajh et al.). z0 is in unscaled KL units. Value and loss
 * include the class weight. Evaluate both tails directly to retain small
 * losses when the sigmoid rounds to one. Drift is absolute baseline error. */
export function computeKto(samples: readonly KtoSample[], options: KtoOptions) {
  const {
    beta, lambdaD = 1, lambdaU = 1, baselineEstimator = 'k3',
    weightRatioRange: [low, high] = [1, 4 / 3], maxKlDrift = Number.MAX_VALUE,
  } = options;
  for (const x of [beta, lambdaD, lambdaU, low, high]) positive(x);
  if (low > high || finite(maxKlDrift) < 0) throw new RangeError('Invalid KTO limits');
  if (baselineEstimator !== 'k3' && baselineEstimator !== 'logRatio') throw new RangeError('Invalid estimator');
  const ratios = samples.map(s => logRatio(s, options.lengthNormalize));
  const kl = estimateKl(ratios);
  const estimated = Math.max(0, baselineEstimator === 'k3' ? kl.meanK3 : kl.meanLogRatio);
  const z0 = finite(options.z0 ?? estimated);
  if (z0 < 0) throw new RangeError('Expected nonnegative baseline');
  const klDrift = Math.abs(estimated - z0);
  let nD = 0;
  const perSample = samples.map(({ desirable }, i) => {
    if (typeof desirable !== 'boolean') throw new RangeError('Expected binary desirability');
    if (desirable) nD++;
    const weight = desirable ? lambdaD : lambdaU;
    const ratio = ratios[i]!;
    const signed = desirable ? ratio - z0 : z0 - ratio;
    const margin = Math.max(-Number.MAX_VALUE, Math.min(Number.MAX_VALUE, beta * signed));
    return {
      desirable, logRatio: ratio, margin, accuracy: accuracy(margin),
      value: weight * sigmoid(margin), loss: weight * sigmoid(-margin),
    };
  });
  const nU = samples.length - nD;
  // Scale both class totals together if either weighted count would overflow.
  const scale = Math.max(lambdaD, lambdaU) > Number.MAX_VALUE / samples.length ? Math.max(lambdaD, lambdaU) : 1;
  const denominator = lambdaU / scale * nU;
  const ratio = denominator ? (lambdaD / scale * nD) / denominator : null;
  const effectiveRatio = Number.isFinite(ratio) ? ratio : null;
  const balanced = effectiveRatio !== null && effectiveRatio >= low && effectiveRatio <= high;
  return {
    kl, z0, klDrift, driftOk: klDrift <= maxKlDrift, nD, nU, effectiveRatio, balanced, perSample,
    meanLoss: mean(perSample.map(r => r.loss)), rewardAccuracy: mean(perSample.map(r => r.accuracy)),
  };
}

export type PreferenceInput =
  | (PreferenceOptions & { objective: 'dpo'; pairs: readonly PreferencePair[]; epsilon?: number })
  | (PreferenceOptions & { objective: 'cdpo'; pairs: readonly PreferencePair[]; epsilon: number })
  | (PreferenceOptions & { objective: 'ipo'; pairs: readonly PreferencePair[] })
  | (KtoOptions & { objective: 'kto'; samples: readonly KtoSample[] });

export interface PreferenceLimits {
  minRewardAccuracy: number;
  maxKl: number;
  maxDisplacement: number;
}

export type PreferenceFailure =
  | 'nonfinite_loss' | 'reward_accuracy' | 'kl' | 'displacement' | 'kto_balance' | 'kl_drift';

function objectiveResult(input: PreferenceInput) {
  const { objective } = input;
  switch (objective) {
    case 'kto': return { objective, result: computeKto(input.samples, input) } as const;
    case 'ipo': return { objective, result: computeIpo(input.pairs, input) } as const;
    case 'cdpo':
    case 'dpo':
      if (objective === 'cdpo' && input.epsilon === undefined) throw new RangeError('Missing cDPO epsilon');
      return { objective, result: computeDpo(input.pairs, input) } as const;
    default: throw new RangeError('Unknown preference objective');
  }
}

/** Use k3 for the ceiling even if KTO uses a different reference point.
 * Displacement is a paired diagnostic. A single-class KTO batch cannot
 * establish balance. All applicable failures are retained. */
export function verifyPreferenceOptimization(input: PreferenceInput, limits: PreferenceLimits) {
  const { minRewardAccuracy, maxKl, maxDisplacement } = limits;
  unit(minRewardAccuracy);
  unit(maxDisplacement);
  if (finite(maxKl) < 0) throw new RangeError('Expected nonnegative KL ceiling');
  const report = objectiveResult(input);
  const { result } = report;
  const failures: PreferenceFailure[] = [];
  if (!Number.isFinite(result.meanLoss)) failures.push('nonfinite_loss');
  if (result.rewardAccuracy < minRewardAccuracy) failures.push('reward_accuracy');
  if (result.kl.k3Saturated || result.kl.meanK3 > maxKl) failures.push('kl');
  if ('displacementRate' in result && result.displacementRate > maxDisplacement) failures.push('displacement');
  if ('balanced' in result && !result.balanced) failures.push('kto_balance');
  if ('driftOk' in result && !result.driftOk) failures.push('kl_drift');
  return { pass: !failures.length, failures, ...report };
}

// Train/eval overlap

export interface ShingleOptions {
  mode?: 'prose' | 'code';
  unit?: 'word' | 'char';
  n?: number;
}

/** Locale-independent folding by scalar avoids contextual final sigma.
 * Preserve dotless i, expand sharp s and fold Cherokee to uppercase. */
export function normalizeText(text: string) {
  const normalized = text.normalize('NFKC').replace(/[\p{White_Space}\uFEFF]+/gu, ' ').trim();
  let folded = '';
  for (const c of normalized) {
    if (c === 'ı') folded += c;
    else if (c === 'ẞ') folded += 'ss';
    else if (/\p{Script=Cherokee}/u.test(c)) folded += c.toUpperCase();
    else folded += c.toUpperCase().toLowerCase();
  }
  return folded.normalize('NFKC');
}

/** Character units count Unicode scalars, including normalized spaces.
 * Code words retain identifier boundaries and individual symbol tokens. */
export function tokenize(text: string, { mode = 'prose', unit = 'word' }: ShingleOptions = {}) {
  const s = normalizeText(text);
  if (mode !== 'prose' && mode !== 'code') throw new RangeError('Invalid token mode');
  if (unit === 'char') return [...s];
  if (unit !== 'word') throw new RangeError('Invalid token unit');
  return mode === 'code' ? s.match(/[$_\p{ID_Start}][$\p{ID_Continue}]*|\p{N}+|\S/gu) ?? []
    : s.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

/** A set, independent of multiplicity. JSON framing preserves token boundaries. */
export function shingles(tokens: readonly string[], n: number) {
  integer(n);
  const set = new Set<string>();
  for (let i = 0; i + n <= tokens.length; i++) set.add(JSON.stringify(tokens.slice(i, i + n)));
  return set;
}

// Suffix automaton of the shorter token stream. Each suffix link moves to
// a strictly shorter possible match. Both construction and scan are linear.
function longestSpan(a: readonly string[], b: readonly string[]) {
  if (a.length > b.length) return longestSpan(b, a);
  const states = [{ length: 0, link: -1, next: new Map<string, number>() }];
  let last = 0;
  for (const token of a) {
    const current = states.length;
    states.push({ length: states[last]!.length + 1, link: 0, next: new Map() });
    let p = last;
    while (p >= 0 && !states[p]!.next.has(token)) {
      states[p]!.next.set(token, current);
      p = states[p]!.link;
    }
    if (p >= 0) {
      const q = states[p]!.next.get(token)!;
      const length = states[p]!.length + 1;
      if (length === states[q]!.length) states[current]!.link = q;
      else {
        const clone = states.length;
        states.push({ length, link: states[q]!.link, next: new Map(states[q]!.next) });
        while (p >= 0 && states[p]!.next.get(token) === q) {
          states[p]!.next.set(token, clone);
          p = states[p]!.link;
        }
        states[q]!.link = states[current]!.link = clone;
      }
    }
    last = current;
  }
  let state = 0;
  let length = 0;
  let best = 0;
  for (const token of b) {
    while (state && !states[state]!.next.has(token)) {
      state = states[state]!.link;
      length = states[state]!.length;
    }
    state = states[state]!.next.get(token) ?? 0;
    length = state ? length + 1 : 0;
    best = Math.max(best, length);
  }
  return best;
}

function prepareText(text: string, options: ShingleOptions) {
  const tokens = tokenize(text, options);
  return { tokens, grams: shingles(tokens, options.n ?? 3) };
}

type PreparedText = ReturnType<typeof prepareText>;

function overlap(a: PreparedText, b: PreparedText) {
  let intersection = 0;
  const [small, large] = a.grams.size < b.grams.size ? [a.grams, b.grams] : [b.grams, a.grams];
  for (const gram of small) if (large.has(gram)) intersection++;
  const union = a.grams.size + b.grams.size - intersection;
  return {
    intersection, union, jaccard: union ? intersection / union : 0,
    containment: b.grams.size ? intersection / b.grams.size : 0,
  };
}

/** Containment uses the evaluation denominator. Empty sets supply no
 * overlap evidence. longestSpan counts consecutive tokens, even below n. */
export function compareOverlap(train: string, evaluation: string, options: ShingleOptions = {}) {
  const a = prepareText(train, options);
  const b = prepareText(evaluation, options);
  return { ...overlap(a, b), longestSpan: longestSpan(a.tokens, b.tokens) };
}

const mask64 = (1n << 64n) - 1n;
const width = 128;

function splitMix64(x: bigint) {
  let z = (x + 0x9e3779b97f4a7c15n) & mask64;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & mask64;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & mask64;
  return z ^ (z >> 31n);
}

const keys = Array.from({ length: width }, (_, i) => splitMix64(BigInt(i)));

/** 128 separately keyed SplitMix64 permutations of each 64-bit shingle
 * fingerprint. Only the exact string sets decide contamination. */
export function minHashSignature(grams: ReadonlySet<string>) {
  if (!grams.size) throw new RangeError('Cannot sketch an empty set');
  const signature = Array<bigint>(width).fill(mask64);
  for (const gram of grams) {
    let hash = 0xcbf29ce484222325n;
    for (let i = 0; i < gram.length; i++) hash = ((hash ^ BigInt(gram.charCodeAt(i))) * 0x100000001b3n) & mask64;
    for (let i = 0; i < width; i++) {
      const value = splitMix64(hash ^ keys[i]!);
      if (value < signature[i]!) signature[i] = value;
    }
  }
  return signature;
}

function checkSignature(s: readonly bigint[]) {
  if (s.length !== width) throw new RangeError('Expected 128 components');
  for (const x of s) {
    if (typeof x !== 'bigint' || x < 0n || x > mask64) throw new RangeError('Expected unsigned 64-bit component');
  }
}

export function minHashJaccard(a: readonly bigint[], b: readonly bigint[]) {
  checkSignature(a);
  checkSignature(b);
  return a.filter((v, i) => v === b[i]).length / width;
}

/** Ideal independent-permutation standard error and two-sided Hoeffding radius. */
export function minHashError(jaccard: number, alpha = 0.05, k = width) {
  unit(jaccard);
  integer(k);
  if (unit(alpha) === 0 || alpha === 1) throw new RangeError('Expected alpha in (0, 1)');
  return {
    standardError: Math.sqrt(jaccard * (1 - jaccard) / k),
    hoeffding: Math.sqrt((Math.LN2 - Math.log(alpha)) / (2 * k)),
  };
}

export interface Banding {
  bands: number;
  rowsPerBand: number;
}

const defaultBanding = { bands: 32, rowsPerBand: 4 };

/** Ideal S-curve and conventional knee b^(-1/r), where one band is
 * expected to match. Use log1p/expm1 to retain small hit probabilities. */
export function lshCollision(similarity: number, { bands, rowsPerBand }: Banding = defaultBanding) {
  unit(similarity);
  integer(bands);
  integer(rowsPerBand);
  const probability = similarity === 1 ? 1 : -Math.expm1(bands * Math.log1p(-(similarity ** rowsPerBand)));
  return { probability, threshold: (1 / bands) ** (1 / rowsPerBand) };
}

/** Inverted band index. Band position is part of the key. */
export function createLshIndex({ bands, rowsPerBand }: Banding = defaultBanding) {
  if (integer(bands) * integer(rowsPerBand) !== width) throw new RangeError('Expected bands * rowsPerBand = 128');
  const buckets = new Map<string, Set<string>>();
  function bandKeys(signature: readonly bigint[]) {
    checkSignature(signature);
    return Array.from({ length: bands }, (_, i) =>
      i + ':' + signature.slice(i * rowsPerBand, (i + 1) * rowsPerBand).join(','));
  }
  function add(id: string, signature: readonly bigint[]) {
    for (const key of bandKeys(signature)) {
      const bucket = buckets.get(key) ?? new Set<string>();
      bucket.add(id);
      buckets.set(key, bucket);
    }
  }
  function query(signature: readonly bigint[]) {
    const ids = new Set<string>();
    for (const key of bandKeys(signature)) {
      for (const id of buckets.get(key) ?? []) ids.add(id);
    }
    return [...ids];
  }
  return { add, query };
}

export interface BenchmarkDocument {
  id: string;
  text: string;
  lineageId?: string;
  sessionId?: string;
}

export interface ScanOptions extends ShingleOptions {
  banding?: Banding;
  /** Inclusive near-duplicate threshold. Default 0.8. */
  nearJaccard?: number;
  /** Inclusive contamination threshold on evaluation containment. Default 0.9. */
  maxContainment?: number;
}

export type Contamination = 'clean' | 'near_duplicate' | 'contaminated';

function corpus(documents: readonly BenchmarkDocument[], options: ScanOptions) {
  if (!documents.length) throw new RangeError('Expected nonempty corpus');
  const ids = new Set<string>();
  return documents.map(doc => {
    if (ids.has(doc.id) || !doc.id.trim() || doc.lineageId?.trim() === '' || doc.sessionId?.trim() === '') {
      throw new RangeError('Expected unique document IDs and nonempty group IDs');
    }
    ids.add(doc.id);
    const prepared = prepareText(doc.text, options);
    if (!prepared.tokens.length) throw new RangeError('Expected tokenizable text');
    return { ...doc, ...prepared };
  });
}

/** LSH retrieves likely pairs. An exact prefix lookup also covers LSH misses
 * and low-Jaccard containment. Group leakage bypasses text retrieval entirely.
 * Both thresholds are inclusive. Equal short token streams count as copies. */
export function scanContamination(
  train: readonly BenchmarkDocument[], evaluation: readonly BenchmarkDocument[], options: ScanOptions = {},
) {
  const { nearJaccard = 0.8, maxContainment = 0.9 } = options;
  const cutoff = Math.min(positive(unit(nearJaccard)), positive(unit(maxContainment)));
  const index = createLshIndex(options.banding);
  const training = corpus(train, options);
  const byId = new Map(training.map(doc => [doc.id, doc]));
  const postings = new Map<string, string[]>();
  function groups(doc: typeof training[number]) {
    const tags: string[] = [];
    if (doc.sessionId !== undefined) tags.push('session:' + doc.sessionId);
    if (doc.lineageId !== undefined) tags.push('lineage:' + doc.lineageId);
    if (!doc.grams.size) tags.push('short:' + JSON.stringify(doc.tokens));
    return tags;
  }
  for (const a of training) {
    if (a.grams.size) index.add(a.id, minHashSignature(a.grams));
    for (const key of [...a.grams, ...groups(a)]) {
      const ids = postings.get(key) ?? [];
      ids.push(a.id);
      postings.set(key, ids);
    }
  }
  const matches = [];
  let lshCandidates = 0;
  let verifiedPairs = 0;
  let classification: Contamination = 'clean';
  for (const b of corpus(evaluation, options)) {
    const candidates = new Set(b.grams.size ? index.query(minHashSignature(b.grams)) : []);
    lshCandidates += candidates.size;
    function include(key: string) {
      for (const id of postings.get(key) ?? []) candidates.add(id);
    }
    for (const key of groups(b)) include(key);
    // J <= containment. A pair missing every visited gram can match at most
    // the unvisited fraction of B. Visit rare postings first to reduce work.
    const grams = [...b.grams].sort((x, y) => (postings.get(x)?.length ?? 0) - (postings.get(y)?.length ?? 0));
    for (let i = 0; i < grams.length && (grams.length - i) / grams.length >= cutoff; i++) include(grams[i]!);
    for (const id of candidates) {
      verifiedPairs++;
      const a = byId.get(id)!;
      const metrics = overlap(a, b);
      const lineageLeak = a.lineageId !== undefined && a.lineageId === b.lineageId;
      const sessionLeak = a.sessionId !== undefined && a.sessionId === b.sessionId;
      const shortCopy = !b.grams.size && a.tokens.length === b.tokens.length
        && b.tokens.every((t, i) => t === a.tokens[i]);
      const contaminated = lineageLeak || sessionLeak || shortCopy || metrics.containment >= maxContainment;
      if (!contaminated && metrics.jaccard < nearJaccard) continue;
      const severity: Contamination = contaminated ? 'contaminated' : 'near_duplicate';
      if (classification !== 'contaminated') classification = severity;
      matches.push({
        trainId: id, evalId: b.id, classification: severity, lineageLeak, sessionLeak, shortCopy,
        ...metrics, longestSpan: longestSpan(a.tokens, b.tokens),
      });
    }
  }
  return { pass: classification === 'clean', classification, matches, lshCandidates, verifiedPairs };
}

// Difficulty-stratified curriculum

export type Pacing =
  | { curve: 'linear' | 'cosine'; c0: number }
  | { curve: 'root_p'; c0: number; p: number }
  | { curve: 'step'; c0: number; steps: number };

/** Progress and initial competence are fractions. Step pacing uses equal
 * progress intervals, with the last increment at t = 1. */
export function competence(t: number, pacing: Pacing) {
  unit(t);
  const c0 = unit(pacing.c0);
  let progress: number;
  switch (pacing.curve) {
    case 'linear': progress = t; break;
    case 'cosine': progress = Math.sin(Math.PI * t / 2) ** 2; break;
    case 'step': progress = Math.floor(t * integer(pacing.steps)) / pacing.steps; break;
    case 'root_p': {
      const p = positive(pacing.p);
      if (t === 0 || t === 1 || p === 1) return c0 + t * (1 - c0);
      // When c0^p rounds close to one, retain the small difference before
      // raising to 1/p. The p -> 0 limit for positive c0 is c0^(1-t).
      if (c0 > 0 && p * Math.log(c0) > -0.5) {
        if (p < Number.EPSILON ** 2) return c0 ** (1 - t);
        const logBase = Math.log1p((1 - t) * Math.expm1(p * Math.log(c0)));
        return Math.max(c0, Math.exp(logBase / p));
      }
      const initial = c0 ** p;
      return Math.max(c0, Math.min(1, (initial + t * (1 - initial)) ** (1 / p)));
    }
    default: throw new RangeError('Invalid pacing curve');
  }
  return c0 + progress * (1 - c0);
}

export interface DifficultyTier {
  id: string;
  /** Inclusive upper bound. Tiers partition [0, 1] in increasing order. */
  maxDifficulty: number;
}

function checkTiers(tiers: readonly DifficultyTier[]) {
  const ids = new Set<string>();
  let bound = 0;
  for (const tier of tiers) {
    if (!tier.id.trim() || ids.has(tier.id) || unit(tier.maxDifficulty) <= bound) {
      throw new RangeError('Expected distinct tiers with strictly increasing bounds');
    }
    ids.add(tier.id);
    bound = tier.maxDifficulty;
  }
  if (bound !== 1) throw new RangeError('Difficulty tiers must cover [0, 1]');
}

/** Stage is zero-based. Replay mass is shared uniformly among all earlier
 * tiers. Differences of cumulative targets absorb rounding at each step. */
export function replayMix(tierCount: number, stage: number, replayFloor: number, replayMass = 0) {
  if (integer(stage, 0) >= integer(tierCount)) throw new RangeError('Invalid stage');
  const mass = Math.max(unit(replayFloor), unit(replayMass));
  const probabilities = Array<number>(tierCount).fill(0);
  let prefix = 0;
  for (let i = 0; i < stage; i++) {
    probabilities[i] = mass * ((i + 1) / stage) - prefix;
    prefix += probabilities[i]!;
  }
  probabilities[stage] = 1 - prefix;
  return probabilities;
}

// Exact integer weights in units of the smallest binary64 subnormal.
// This keeps quotient floors and ties exact even at MAX_SAFE_INTEGER.
function integerWeights(weights: readonly number[]) {
  const view = new DataView(new ArrayBuffer(8));
  return weights.map(x => {
    if (finite(x) < 0) throw new RangeError('Negative weight');
    if (!x) return 0n;
    view.setFloat64(0, x);
    const bits = view.getBigUint64(0);
    const exponent = bits >> 52n;
    const mantissa = bits & ((1n << 52n) - 1n);
    return exponent ? ((1n << 52n) | mantissa) << (exponent - 1n) : mantissa;
  });
}

/** Lower-bounded Hamilton allocation. Fix any binding minima and recompute
 * proportional quotas on the remaining support. Break exact ties by index. */
export function allocateBudget(
  weights: readonly number[], totalBudget: number, minimumCounts: readonly number[] = weights.map(() => 0),
) {
  integer(totalBudget, 0);
  if (!weights.length || minimumCounts.length !== weights.length) throw new RangeError('Invalid allocation width');
  const minima = minimumCounts.map(n => BigInt(integer(n, 0)));
  let remaining = BigInt(totalBudget);
  if (minima.reduce((a, b) => a + b, 0n) > remaining) throw new RangeError('Infeasible minimum counts');
  const counts = weights.map(() => 0);
  let active = integerWeights(weights).map((weight, i) => ({ weight, i }));
  let mass = active.reduce((s, row) => s + row.weight, 0n);
  if (!mass) throw new RangeError('Expected positive total weight');
  while (remaining) {
    const binding = active.filter(({ weight, i }) => weight * remaining < minima[i]! * mass);
    if (!binding.length) break;
    for (const { weight, i } of binding) {
      counts[i] = minimumCounts[i]!;
      remaining -= minima[i]!;
      mass -= weight;
    }
    active = active.filter(({ i }) => !counts[i]);
  }
  if (!remaining) return counts;
  const remainders = active.map(({ weight, i }) => {
    const numerator = weight * remaining;
    counts[i] = Number(numerator / mass);
    return { i, remainder: numerator % mass };
  });
  remainders.sort((a, b) => a.remainder === b.remainder ? a.i - b.i : a.remainder > b.remainder ? -1 : 1);
  const extras = totalBudget - counts.reduce((x, y) => x + y, 0);
  for (let i = 0; i < extras; i++) counts[remainders[i]!.i]!++;
  return counts;
}

export interface StageSignals {
  passRate: number;
  promotionBar: number;
  retention: number;
  retentionBar: number;
  forgetting?: boolean;
  lossSpike?: boolean;
  replayBoost?: number;
}

/** Adjust one stage at a time. Retention and explicit distress signals take
 * precedence over promotion. At stage zero the controller can only hold. */
export function transitionStage(stage: number, maxStage: number, replayMass: number, signals: StageSignals) {
  if (integer(stage, 0) > integer(maxStage, 0)) throw new RangeError('Stage exceeds pacing limit');
  unit(replayMass);
  const { passRate, promotionBar, retention, retentionBar, replayBoost = 0.1 } = signals;
  unit(replayBoost);
  const mastered = unit(passRate) >= unit(promotionBar);
  const retained = unit(retention) >= unit(retentionBar);
  const distress = !retained || !!signals.forgetting || !!signals.lossSpike;
  const nextStage = distress ? Math.max(0, stage - 1) : mastered ? Math.min(stage + 1, maxStage) : stage;
  const action = nextStage < stage ? 'rollback' : nextStage > stage ? 'promote' : 'hold';
  return {
    action, nextStage, mastered, retained, distress,
    replayMass: distress ? Math.min(1, replayMass + replayBoost) : replayMass,
  } as const;
}

export interface CurriculumConfig {
  tiers: readonly DifficultyTier[];
  pacing: Pacing;
  progress: number;
  stage: number;
  replayFloor: number;
  replayMass?: number;
  totalBudget: number;
  signals: StageSignals;
}

/** Pacing sets a ceiling on promotion. The next batch follows the controller
 * and also enforces the aggregate replay floor after integer rounding. */
export function scheduleCurriculum(config: CurriculumConfig) {
  const { tiers, pacing, progress, stage, replayFloor, replayMass = 0, totalBudget, signals } = config;
  checkTiers(tiers);
  integer(totalBudget);
  const level = competence(progress, pacing);
  const maxStage = tiers.findIndex(tier => level <= tier.maxDifficulty);
  const transition = transitionStage(stage, maxStage, Math.max(unit(replayFloor), unit(replayMass)), signals);
  const active = transition.nextStage;
  const probabilities = replayMix(tiers.length, active, replayFloor, transition.replayMass);
  const counts = allocateBudget(probabilities, totalBudget);
  if (active && (totalBudget - counts[active]!) / totalBudget < replayFloor) {
    // Compare the rate itself, so a rounded product like 0.14 * 100
    // cannot reserve an extra seat when 14 / 100 already meets the bar.
    let replay = Math.floor(replayFloor * totalBudget);
    if (replay / totalBudget < replayFloor) replay++;
    const prior = allocateBudget(probabilities.slice(0, active), replay);
    prior.forEach((n, i) => { counts[i] = n; });
    counts[active] = totalBudget - replay;
  }
  return { competence: level, maxStage, transition, probabilities, counts };
}

export interface CurriculumItem {
  id: string;
  difficulty: number;
  domain: string;
}

function mulberry32(seed: number) {
  if (integer(seed, 0) > 0xffffffff) throw new RangeError('Expected unsigned 32-bit seed');
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), seed | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** Draw with replacement within each tier, then Fisher–Yates shuffle.
 * Input order, seed and counts completely determine the resulting batch. */
export function sampleCurriculum<T extends CurriculumItem>(
  pool: readonly T[], tiers: readonly DifficultyTier[], counts: readonly number[], seed: number,
) {
  checkTiers(tiers);
  if (counts.length !== tiers.length) throw new RangeError('Expected one count per tier');
  if (counts.reduce((s, n) => s + integer(n, 0), 0) > 0xffffffff) throw new RangeError('Batch exceeds array capacity');
  const random = mulberry32(seed);
  const buckets = tiers.map(() => [] as T[]);
  const ids = new Set<string>();
  for (const item of pool) {
    if (!item.id.trim() || !item.domain.trim() || ids.has(item.id)) throw new RangeError('Invalid curriculum item');
    ids.add(item.id);
    unit(item.difficulty);
    buckets[tiers.findIndex(t => item.difficulty <= t.maxDifficulty)]!.push(item);
  }
  const batch: T[] = [];
  for (const [i, count] of counts.entries()) {
    const bucket = buckets[i]!;
    if (count && !bucket.length) throw new RangeError('Missing samples for allocated tier');
    for (let j = 0; j < count; j++) batch.push(bucket[Math.floor(random() * bucket.length)]!);
  }
  for (let i = batch.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [batch[i], batch[j]] = [batch[j]!, batch[i]!];
  }
  return batch;
}

export interface DomainQuota {
  domain: string;
  minCount: number;
  maxCount?: number;
}

/** Verify declared strata against the actual sampled batch, including
 * strata absent from the sample. Unlisted domains are unrestricted. */
export function verifyDomainQuotas(batch: readonly Pick<CurriculumItem, 'domain'>[], quotas: readonly DomainQuota[]) {
  const counts = new Map<string, number>();
  for (const { domain } of batch) counts.set(domain, (counts.get(domain) ?? 0) + 1);
  const seen = new Set<string>();
  const strata = quotas.map(({ domain, minCount, maxCount = Number.MAX_SAFE_INTEGER }) => {
    if (!domain.trim() || seen.has(domain) || integer(minCount, 0) > integer(maxCount, 0)) {
      throw new RangeError('Invalid domain quota');
    }
    seen.add(domain);
    const count = counts.get(domain) ?? 0;
    return { domain, count, minCount, maxCount, pass: count >= minCount && count <= maxCount };
  });
  return { pass: strata.every(s => s.pass), strata };
}

export interface CurriculumDpoGateInput {
  preference: PreferenceInput;
  limits: PreferenceLimits;
  train: readonly BenchmarkDocument[];
  evaluation: readonly BenchmarkDocument[];
  scan?: ScanOptions;
  curriculum: CurriculumConfig & {
    pool: readonly CurriculumItem[];
    seed: number;
    quotas: readonly DomainQuota[];
  };
}

/** A pass requires preference health, a clean split and a healthy sampled
 * curriculum. Retain every component even when another check has failed. */
export function evaluateUnumMindCurriculumDpoGate(input: CurriculumDpoGateInput) {
  const preference = verifyPreferenceOptimization(input.preference, input.limits);
  const contamination = scanContamination(input.train, input.evaluation, input.scan);
  const config = input.curriculum;
  const schedule = scheduleCurriculum(config);
  const batch = sampleCurriculum(config.pool, config.tiers, schedule.counts, config.seed);
  const quotas = verifyDomainQuotas(batch, config.quotas);
  const { mastered, distress } = schedule.transition;
  const curriculum = {
    ...schedule, quotas, sampleIds: batch.map(item => item.id), pass: mastered && !distress && quotas.pass,
  };
  const pass = preference.pass && contamination.pass && curriculum.pass;
  return { pass, preference, contamination, curriculum };
}
