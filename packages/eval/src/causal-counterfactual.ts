import { seededRandom } from './seeded-random.js';

/** Bit i denotes chunk i. Scores must be deterministic and finite. */
export type CoalitionValue = (mask: number) => number;

function fullMask(n: number, limit = 53) {
  if (!Number.isInteger(n) || n < 1 || n > limit) throw new RangeError(`Expected 1..${limit} chunks`);
  return 2 ** n - 1;
}

function finite(x: number) {
  if (!Number.isFinite(x)) throw new RangeError('Expected finite coalition scores and arithmetic');
  return x;
}

function size(mask: number) {
  let k = 0;
  while (mask) {
    mask &= mask - 1;
    k++;
  }
  return k;
}

// One weight per predecessor count k, 1 / (n * choose(n - 1, k)).
function weights(n: number) {
  let choose = 1;
  return Array.from({ length: n }, (_, k) => {
    if (k) choose = choose * (n - k) / k;
    return 1 / (n * choose);
  });
}

function table(n: number, v: CoalitionValue) {
  return Array.from({ length: fullMask(n, 16) + 1 }, (_, mask) => finite(v(mask)));
}

function attribute(n: number, scores: number[]) {
  const full = scores.length - 1;
  const weight = weights(n);
  const phi = Array<number>(n).fill(0);
  const correction = Array<number>(n).fill(0);
  const peers = Array<number>(n).fill(full);
  let dummyMask = full;
  for (let mask = 1; mask <= full; mask++) {
    const w = weight[size(mask) - 1]!;
    // i and j are interchangeable iff deleting either gives the same
    // score in every coalition containing both. Group deletions in O(n).
    const groups = new Map<number, number>();
    for (let i = 0; i < n; i++) {
      const bit = 1 << i;
      if (!(mask & bit)) continue;
      const before = scores[mask - bit]!;
      groups.set(before, (groups.get(before) ?? 0) | bit);
      const delta = finite(scores[mask]! - before);
      if (delta !== 0) dummyMask &= ~bit;
      const term = w * delta - correction[i]!;
      const next = finite(phi[i]! + term);
      correction[i] = (next - phi[i]!) - term;
      phi[i] = next;
    }
    for (let i = 0; i < n; i++) {
      const bit = 1 << i;
      if (mask & bit) peers[i] = peers[i]! & (~mask | groups.get(scores[mask - bit]!)!);
    }
  }
  const symmetricPairs: [number, number][] = [];
  const dummies: number[] = [];
  for (let i = 0; i < n; i++) {
    if (dummyMask & (1 << i)) dummies.push(i);
    for (let j = i + 1; j < n; j++) {
      if (peers[i]! & (1 << j)) symmetricPairs.push([i, j]);
    }
  }
  return { phi, symmetricPairs, dummies };
}

/** Exhaustive O(n 2^n) attribution, including optional comparison game w.
 * Additivity is null when no second game was supplied. */
export function exactShapley(n: number, v: CoalitionValue, w?: CoalitionValue) {
  const scores = table(n, v);
  const { phi, symmetricPairs, dummies } = attribute(n, scores);
  const gain = finite(scores.at(-1)! - scores[0]!);
  const efficiencyError = Math.abs(finite(phi.reduce((a, b) => a + b, 0) - gain));
  let additivity: boolean | null = null;
  if (w !== undefined) {
    const other = table(n, w);
    const second = attribute(n, other).phi;
    const sum = attribute(n, scores.map((x, i) => finite(x + other[i]!))).phi;
    additivity = sum.every((x, i) => Math.abs(x - (phi[i]! + second[i]!)) < 1e-12);
  }
  return {
    phi, gain, efficiencyError, symmetricPairs, dummies,
    axioms: {
      efficiency: efficiencyError < 1e-12,
      symmetry: symmetricPairs.every(([i, j]) => Math.abs(phi[i]! - phi[j]!) < 1e-12),
      dummy: dummies.every(i => phi[i] === 0),
      additivity,
    },
  };
}

export interface ShapleySamplingOptions {
  /** Independent shuffled blocks. Each costs 2n permutation paths. */
  blocks: number;
  seed: number;
  alpha?: number;
  /** A priori bounds on ALL coalition scores, default [0, 1]. */
  scoreRange?: readonly [number, number];
}

/** Up to 53 chunks using safe integer masks. Every rotation of a uniform
 * shuffle places each chunk once in every position, in both directions.
 * Only block means are independent. Intervals are pointwise, assuming
 * independent uniform shuffles and the caller's declared score bounds. */
export function estimateShapley(n: number, v: CoalitionValue, options: ShapleySamplingOptions) {
  const full = fullMask(n);
  const { blocks, seed, alpha = 0.05, scoreRange = [0, 1] } = options;
  if (!Number.isSafeInteger(blocks) || blocks < 2) throw new RangeError('Expected at least two blocks');
  if (!(Number.isFinite(alpha) && alpha > 0 && alpha < 1)) throw new RangeError('Invalid alpha');
  const [lo, hi] = scoreRange;
  const span = finite(hi - lo);
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || span <= 0) throw new RangeError('Invalid score range');
  const random = seededRandom(seed);
  function score(mask: number) {
    const x = finite(v(mask));
    if (x < lo || x > hi) throw new RangeError('Score outside declared range');
    return x;
  }
  const empty = score(0), total = score(full);
  const order = Array.from({ length: n }, (_, i) => i);
  const phi = Array<number>(n).fill(0);
  const m2 = Array<number>(n).fill(0);
  for (let b = 1; b <= blocks; b++) {
    for (let i = n - 1; i > 0; i--) {
      // Reject the incomplete final bucket of the 32-bit PRNG.
      const count = i + 1;
      const limit = 2 ** 32 - (2 ** 32 % count);
      let draw;
      do { draw = random() * 2 ** 32; } while (draw >= limit);
      const j = draw % count;
      [order[i], order[j]] = [order[j]!, order[i]!];
    }
    const sample = Array<number>(n).fill(0);
    for (let start = 0; start < n; start++) {
      let mask = 0, prefix = empty, complement = total;
      for (let k = 0; k < n; k++) {
        const i = order[(start + k) % n]!;
        mask += 2 ** i;
        // Removing i from the complement traverses the reverse path backwards.
        const after = mask === full ? total : score(mask);
        const remaining = mask === full ? empty : score(full - mask);
        sample[i] = sample[i]! + ((after - prefix) + (complement - remaining)) / (2 * n);
        prefix = after;
        complement = remaining;
      }
    }
    for (let i = 0; i < n; i++) {
      const delta = sample[i]! - phi[i]!;
      phi[i] = finite(phi[i]! + delta / b);
      m2[i] = finite(m2[i]! + delta * (sample[i]! - phi[i]!));
    }
  }
  const standardErrors = m2.map(x => Math.sqrt(x / (blocks - 1) / blocks));
  // Maurer & Pontil (2009), Thm 4 applied to both tails (alpha/2).
  // Marginals and their block averages lie in [-span, span].
  const log = Math.log(4) - Math.log(alpha);
  const intervals = standardErrors.map((se, i) => {
    const radius = Math.sqrt(2 * log) * se + 7 * (2 * span) * log / (3 * (blocks - 1));
    return { lower: Math.max(-span, phi[i]! - radius), upper: Math.min(span, phi[i]! + radius) };
  });
  return { phi, standardErrors, intervals };
}

/** Full score minus the score after removing each chunk. */
export function leaveOneOut(n: number, v: CoalitionValue) {
  const full = fullMask(n);
  const total = finite(v(full));
  return Array.from({ length: n }, (_, i) => finite(total - finite(v(full - 2 ** i))));
}

function pairBits(n: number, i: number, j: number) {
  if (i === j || ![i, j].every(k => Number.isInteger(k) && k >= 0 && k < n)) {
    throw new RangeError('Expected two distinct chunk indices');
  }
  return [2 ** i, 2 ** j] as const;
}

/** Joint removal loss and the second difference at the full context. */
export function leavePairOut(n: number, v: CoalitionValue, i: number, j: number) {
  const full = fullMask(n);
  const [a, b] = pairBits(n, i, j);
  const total = finite(v(full)), neither = finite(v(full - a - b));
  const interaction = finite((total - finite(v(full - a))) - (finite(v(full - b)) - neither));
  return { loss: finite(total - neither), interaction };
}

/** Shapley interaction averages second differences over predecessor sets
 * of the merged pair. Positive means synergy, negative means redundancy. */
export function shapleyInteraction(n: number, v: CoalitionValue, i: number, j: number) {
  const full = fullMask(n, 16);
  const [a, b] = pairBits(n, i, j);
  const weight = weights(n - 1);
  let result = 0;
  for (let mask = 0; mask <= full; mask++) {
    if (mask & (a | b)) continue;
    const delta = (finite(v(mask + a + b)) - finite(v(mask + a))) -
      (finite(v(mask + b)) - finite(v(mask)));
    result = finite(result + weight[size(mask)]! * delta);
  }
  return result;
}

/** Minimum cardinality, breaking ties by lowest mask. No monotonicity
 * assumption. A negative full score can make the threshold unattainable. */
export function minimalSufficientContext(n: number, v: CoalitionValue, eps: number) {
  if (!Number.isFinite(eps) || eps < 0 || eps > 1) throw new RangeError('Invalid eps');
  const scores = table(n, v);
  const threshold = (1 - eps) * scores.at(-1)!;
  let best: { mask: number; size: number; score: number } | null = null;
  for (const [mask, score] of scores.entries()) {
    if (score < threshold) continue;
    const count = size(mask);
    if (!best || count < best.size) best = { mask, size: count, score };
  }
  return best;
}
