import { scoreRanking, type RankedQuery } from './retrieval-stats.js';
import { seededRandom } from './seeded-random.js';

function rankCorrelations(x: readonly number[], y: readonly number[]) {
  if (x.length !== y.length) throw new RangeError('Dimensions must match');
  for (const v of x) if (!Number.isFinite(v)) throw new RangeError('Coordinates must be finite');
  for (const v of y) if (!Number.isFinite(v)) throw new RangeError('Coordinates must be finite');
  let signed = 0;
  let comparableX = 0;
  let comparableY = 0;
  for (let i = 0; i < x.length; i++) {
    for (let j = 0; j < i; j++) {
      const a = Math.sign(x[i]! - x[j]!);
      const b = Math.sign(y[i]! - y[j]!);
      signed += a * b;
      comparableX += Math.abs(a);
      comparableY += Math.abs(b);
    }
  }
  const midranks = (scores: readonly number[]): number[] => {
    const order = scores.map((_, i) => i).sort((a, b) => scores[a]! - scores[b]!);
    const ranks = new Array<number>(scores.length);
    for (let start = 0; start < order.length;) {
      let end = start + 1;
      while (end < order.length && scores[order[start]!] === scores[order[end]!]) end++;
      for (let k = start; k < end; k++) ranks[order[k]!] = (start + end - 1) / 2;
      start = end;
    }
    return ranks;
  };
  const dot = (u: readonly number[], v: readonly number[]) => u.reduce((s, a, i) => s + a * v[i]!, 0);
  const center = (x.length - 1) / 2;
  const a = midranks(x).map(r => r - center);
  const b = midranks(y).map(r => r - center);
  const tauDenom = Math.sqrt(comparableX * comparableY);
  const rhoDenom = Math.sqrt(dot(a, a) * dot(b, b));
  return { kendallTau: tauDenom ? signed / tauDenom : 0, spearmanRho: rhoDenom ? dot(a, b) / rhoDenom : 0 };
}

type Scores = readonly number[];

function finite(x: number) {
  if (!Number.isFinite(x)) throw new RangeError('Expected finite scores and arithmetic');
  return x;
}

function positive(n: number) {
  if (!Number.isSafeInteger(n) || n <= 0) throw new RangeError('Expected a positive integer');
}

function paired(x: Scores, y: Scores) {
  positive(x.length);
  if (x.length !== y.length) throw new RangeError('Expected aligned observations');
  for (const v of x) finite(v);
  for (const v of y) finite(v);
}

function mean(x: Scores) {
  return finite(x.reduce((s, v) => s + v, 0) / x.length);
}

/** Scale before subtraction to avoid overflow across opposite extremes. */
export function minMaxNormalize(scores: Scores) {
  positive(scores.length);
  let min = Infinity, max = -Infinity;
  for (const s of scores) {
    min = Math.min(min, finite(s));
    max = Math.max(max, s);
  }
  if (min === max) return scores.map(() => 0);
  const scale = Number.isFinite(max - min) ? 1 : 2;
  return scores.map(s => (s / scale - min / scale) / (max / scale - min / scale));
}

/** Population standard deviation. Constant channels contribute zero. */
export function zScoreNormalize(scores: Scores) {
  const x = minMaxNormalize(scores);
  const center = mean(x);
  const sd = Math.sqrt(mean(x.map(v => (v - center) ** 2)));
  return x.map(v => sd ? (v - center) / sd : 0);
}

export function plattProbability(score: number, { a, b }: { a: number; b: number }) {
  const z = finite(a * score + b);
  return 1 / (1 + Math.exp(-z));
}

/** Minimize summed binary NLL + lambda * (a² + b²)/2 from zero.
 * H = X'WX + lambda I is positive definite, so -H^-1 g is a descent
 * direction. Bounded logistic curvature and the ridge bound H above and
 * below for fixed data. Armijo halving thus accepts a uniformly positive
 * step in exact arithmetic, reaching any positive decrement tolerance in
 * finitely many iterations. Caps/roundoff failures throw instead of claiming
 * convergence. The descent guarantee applies to the penalized objective.
 */
export function fitPlatt(scores: Scores, labels: Scores, lambda = 0.01) {
  paired(scores, labels);
  if (finite(lambda) <= 0 || labels.some(y => y !== 0 && y !== 1)) {
    throw new RangeError('Expected positive ridge and binary labels');
  }
  function loss(a: number, b: number) {
    let nll = 0;
    for (let i = 0; i < scores.length; i++) {
      const t = (labels[i] ? -1 : 1) * (a * scores[i]! + b);
      nll += Math.max(0, t) + Math.log1p(Math.exp(-Math.abs(t)));
    }
    return { nll, objective: nll + lambda * (a * a + b * b) / 2 };
  }
  let a = 0, b = 0;
  const history = [loss(a, b)];
  for (let iteration = 0; iteration < 100; iteration++) {
    let ga = lambda * a, gb = lambda * b;
    let aa = lambda, ab = 0, bb = lambda;
    for (let i = 0; i < scores.length; i++) {
      const s = scores[i]!;
      const z = finite(a * s + b);
      const e = Math.exp(-Math.abs(z));
      const w = e / (1 + e) ** 2;
      const residual = (z >= 0 ? 1 / (1 + e) : e / (1 + e)) - labels[i]!;
      ga += s * residual;
      gb += residual;
      aa += s * s * w;
      ab += s * w;
      bb += w;
    }
    const det = finite(aa * bb - ab * ab);
    if (det <= 0) throw new RangeError('Ill-conditioned Hessian');
    const da = (bb * ga - ab * gb) / det;
    const db = (aa * gb - ab * ga) / det;
    const decrementSquared = finite(ga * da + gb * db);
    const current = history.at(-1)!.objective;
    if (decrementSquared < 0) throw new RangeError('Invalid Newton direction');
    if (decrementSquared <= 1e-12 * Math.max(1, current)) return { a, b, history };
    let step = 1;
    while (true) {
      const next = loss(a - step * da, b - step * db);
      if (next.objective < current && next.objective <= current - 0.25 * step * decrementSquared) {
        a -= step * da;
        b -= step * db;
        history.push(next);
        break;
      }
      step /= 2;
      if (step < Number.EPSILON) throw new Error('Platt line search stalled');
    }
  }
  throw new Error('Platt iteration limit reached');
}

function checkGrades(relevance: ReadonlyMap<string, number>) {
  for (const g of relevance.values()) {
    if (!Number.isInteger(g) || g < 0 || g > 3) throw new RangeError('Expected grades 0..3');
  }
}

/** Exponential gains with the ideal computed over all judgments. */
export function ndcgAtK(query: RankedQuery, k: number) {
  positive(k);
  checkGrades(query.relevance);
  return scoreRanking(query, k).ndcgAtK;
}

// Positive grades count once. Missing relevant documents remain in the denominator.
function apAtK({ ranking, relevance }: RankedQuery, k: number) {
  const relevant = [...relevance.values()].filter(g => g > 0).length;
  if (!relevant) return 0;
  const hits = new Set<string>();
  let sum = 0;
  for (let i = 0; i < Math.min(k, ranking.length); i++) {
    const id = ranking[i]!;
    if ((relevance.get(id) ?? 0) > 0 && !hits.has(id)) {
      hits.add(id);
      sum += hits.size / (i + 1);
    }
  }
  return sum / Math.min(k, relevant);
}

/** Macro mean of AP@k, normalized by min(k, number relevant). */
export function mapAtK(queries: readonly RankedQuery[], k: number) {
  positive(k);
  positive(queries.length);
  return mean(queries.map(q => {
    checkGrades(q.relevance);
    return apAtK(q, k);
  }));
}

/** Higher scores rank first. Supply comparable scores in a fixed channel
 * order. Any learned calibration must be fitted on training data only. */
export interface FusionQuery {
  id: string;
  channels: readonly ReadonlyMap<string, number>[];
  relevance: ReadonlyMap<string, number>;
}

function rank(scores: ReadonlyMap<string, number>) {
  return [...scores.keys()].sort((a, b) => scores.get(b)! - scores.get(a)! || (a < b ? -1 : a > b ? 1 : 0));
}

function validate(queries: readonly FusionQuery[], k: number) {
  positive(k);
  positive(queries.length);
  const n = queries[0]!.channels.length;
  positive(n);
  const seen = new Set<string>();
  for (const { id, channels, relevance } of queries) {
    if (!id || seen.has(id) || channels.length !== n) throw new RangeError('Expected unique queries and aligned channels');
    seen.add(id);
    checkGrades(relevance);
    for (const channel of channels) for (const score of channel.values()) finite(score);
  }
  return n;
}

/** Missing documents contribute zero. Ignore disabled channels entirely so
 * single-channel baselines cannot retrieve another channel's candidates. */
function weighted(q: FusionQuery, weights: Scores) {
  const scores = new Map<string, number>();
  q.channels.forEach((channel, i) => {
    const w = weights[i]!;
    if (!w) return;
    for (const [id, score] of channel) scores.set(id, finite((scores.get(id) ?? 0) + w * score));
  });
  return rank(scores);
}

export function fuseRanking(query: FusionQuery, weights: Scores) {
  const n = validate([query], 1);
  if (weights.length !== n || weights.some(w => finite(w) < 0) ||
      Math.abs(weights.reduce((s, w) => s + w, 0) - 1) > 1e-12) {
    throw new RangeError('Expected convex weights');
  }
  return weighted(query, weights);
}

function reciprocalRankFusion(q: FusionQuery) {
  const scores = new Map<string, number>();
  for (const channel of q.channels) {
    rank(channel).forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + 1 / (60 + i + 1)));
  }
  return rank(scores);
}

function evaluate(queries: readonly FusionQuery[], k: number, ranking: (q: FusionQuery) => string[]) {
  const perQuery = queries.map(q => {
    const ranked = { ranking: ranking(q), relevance: q.relevance };
    return { id: q.id, ndcg: scoreRanking(ranked, k).ndcgAtK, ap: apAtK(ranked, k) };
  });
  return { ndcg: mean(perQuery.map(q => q.ndcg)), map: mean(perQuery.map(q => q.ap)), perQuery };
}

function compare(queries: readonly FusionQuery[], k: number, weights: Scores) {
  return {
    fusion: evaluate(queries, k, q => weighted(q, weights)),
    single: weights.map((_, i) => evaluate(queries, k, q => rank(q.channels[i]!))),
    rrf: evaluate(queries, k, reciprocalRankFusion),
  };
}

/** Exhaustive simplex lattice for small channel counts. Maximize mean nDCG,
 * then MAP, then prefer earlier channels. Includes all simplex vertices. */
export function optimizeFusion(queries: readonly FusionQuery[], k: number, divisions = 20) {
  const n = validate(queries, k);
  positive(divisions);
  const weights = Array<number>(n).fill(0);
  let best: number[] = [];
  let ndcg = -1, map = -1;
  function search(i: number, remaining: number) {
    if (i < n - 1) {
      for (let units = remaining; units >= 0; units--) {
        weights[i] = units / divisions;
        search(i + 1, remaining - units);
      }
      return;
    }
    weights[i] = remaining / divisions;
    const result = evaluate(queries, k, q => weighted(q, weights));
    if (result.ndcg > ndcg || (result.ndcg === ndcg && result.map > map)) {
      best = weights.slice();
      ndcg = result.ndcg;
      map = result.map;
    }
  }
  search(0, divisions);
  return { weights: best, ...compare(queries, k, best) };
}

/** Round-robin folds by input position. Pool held-out predictions in query
 * order so uneven folds give each query equal weight and preserve pairing. */
export function crossValidateFusion(queries: readonly FusionQuery[], k: number, folds: number, divisions = 20) {
  validate(queries, k);
  if (!Number.isInteger(folds) || folds < 2 || folds > queries.length) throw new RangeError('Invalid fold count');
  const splits = Array.from({ length: folds }, (_, fold) => {
    const training = optimizeFusion(queries.filter((_, i) => i % folds !== fold), k, divisions);
    const heldOut = compare(queries.filter((_, i) => i % folds === fold), k, training.weights);
    return { training, heldOut };
  });
  const byId = new Map(splits.flatMap(s => s.heldOut.fusion.perQuery.map(q => [q.id, q] as const)));
  const perQuery = queries.map(q => byId.get(q.id)!);
  return { splits, perQuery, ndcg: mean(perQuery.map(q => q.ndcg)), map: mean(perQuery.map(q => q.ap)) };
}

/** Undefined (constant) correlations follow the geometry module's zero convention. */
export function kendallTauB(x: Scores, y: Scores) {
  paired(x, y);
  return rankCorrelations(x, y).kendallTau;
}

export function spearmanRho(x: Scores, y: Scores) {
  paired(x, y);
  return rankCorrelations(x, y).spearmanRho;
}

/** Two-sided paired randomization with a plus-one Monte Carlo correction.
 * Delta is the signed mean A minus B across corresponding queries. */
export function pairedPermutationTest(a: Scores, b: Scores, seed: number, draws = 10000) {
  paired(a, b);
  positive(draws);
  const random = seededRandom(seed);
  const differences = a.map((v, i) => finite(v - b[i]!));
  const observed = finite(differences.reduce((sum, d) => sum + d, 0));
  let extreme = 0;
  for (let i = 0; i < draws; i++) {
    let sum = 0;
    for (const d of differences) sum += random() < 0.5 ? d : -d;
    if (Math.abs(finite(sum)) >= Math.abs(observed)) extreme++;
  }
  return { delta: observed / a.length, pValue: (extreme + 1) / (draws + 1) };
}
