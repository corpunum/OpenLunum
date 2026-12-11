import { seededRandom } from './seeded-random.js';

type Vector = readonly number[];
export type ProjectionKind = 'gaussian' | 'achlioptas';

function magnitudeScale(x: Vector): number {
  let scale = 0;
  for (const v of x) {
    if (!Number.isFinite(v)) throw new RangeError('Coordinates must be finite');
    scale = Math.max(scale, Math.abs(v));
  }
  return scale;
}

function dot(x: Vector, y: Vector): number {
  return x.reduce((sum, v, i) => sum + v * y[i]!, 0);
}

function direction(x: Vector): number[] {
  const scale = magnitudeScale(x);
  if (scale === 0) throw new RangeError('A zero vector has no direction');
  const scaled = x.map(v => v / scale);
  const norm = Math.sqrt(dot(scaled, scaled));
  return scaled.map(v => v / norm);
}

function sameLength(x: Vector, y: Vector): void {
  if (x.length !== y.length) throw new RangeError('Dimensions must match');
}

function chordSquared(u: Vector, v: Vector, sign: number): number {
  return u.reduce((sum, a, i) => sum + (a - sign * v[i]!) ** 2, 0);
}

/** 1 - cos(theta) on directions, computed via the unit chord near coincidence. */
export function cosineDistance(x: Vector, y: Vector): number {
  sameLength(x, y);
  return Math.min(2, chordSquared(direction(x), direction(y), 1) / 2);
}

/** Great-circle angle in radians. Half-angle form is stable near either pole. */
export function geodesicDistance(x: Vector, y: Vector): number {
  sameLength(x, y);
  const u = direction(x);
  const v = direction(y);
  return 2 * Math.atan2(Math.sqrt(chordSquared(u, v, 1)), Math.sqrt(chordSquared(u, v, -1)));
}

function checkEpsilon(eps: number): void {
  if (!(eps > 0 && eps < 1)) throw new RangeError('Expected 0 < eps < 1');
}

/** Classical sufficient JL dimension ceil(4 ln(n)/(eps²/2 - eps³/3)).
 * Epsilon bounds relative distortion of SQUARED distances. The bound is
 * existential and conservative. It need not be smaller than the input dimension.
 */
export function dMin(n: number, eps: number): number {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('Invalid point count');
  checkEpsilon(eps);
  if (n < 2) return 0;
  const dimension = Math.ceil(4 * Math.log(n) / (eps ** 2 * (0.5 - eps / 3)));
  if (!Number.isSafeInteger(dimension)) throw new RangeError('Dimension exceeds safe integer range');
  return dimension;
}

/** Draw once and apply the same linear map to every point in the experiment. */
export function randomProjection(inputDim: number, outputDim: number, kind: ProjectionKind, seed: number) {
  if (![inputDim, outputDim].every(d => Number.isSafeInteger(d) && d > 0)) throw new RangeError('Invalid dimension');
  if (kind !== 'gaussian' && kind !== 'achlioptas') throw new RangeError('Unknown projection kind');
  const random = seededRandom(seed);
  const scale = 1 / Math.sqrt(outputDim);
  let spare: number | undefined;
  function coefficient(): number {
    if (kind === 'achlioptas') {
      const u = random();
      if (u < 1 / 6) return -Math.sqrt(3) * scale;
      return u < 5 / 6 ? 0 : Math.sqrt(3) * scale;
    }
    if (spare !== undefined) {
      const value = spare;
      spare = undefined;
      return value;
    }
    const radius = scale * Math.sqrt(-2 * Math.log1p(-random()));
    const angle = 2 * Math.PI * random();
    spare = radius * Math.sin(angle);
    return radius * Math.cos(angle);
  }
  const matrix = Array.from({ length: outputDim }, () => Array.from({ length: inputDim }, coefficient));
  return (point: Vector): number[] => {
    if (point.length !== inputDim) throw new RangeError('Unexpected input dimension');
    const max = magnitudeScale(point);
    const scaled = point.map(v => max === 0 ? 0 : v / max);
    return matrix.map(row => {
      const projected = dot(row, scaled) * max;
      if (!Number.isFinite(projected)) throw new RangeError('Projected coordinate overflow');
      return projected;
    });
  };
}

// Log length of a difference, with global halving only if a subtraction overflows.
function logDistance(a: Vector, b: Vector): number {
  sameLength(a, b);
  let diff = a.map((v, i) => v - b[i]!);
  const overflow = diff.some(v => !Number.isFinite(v));
  if (overflow) diff = a.map((v, i) => v / 2 - b[i]! / 2);
  const max = magnitudeScale(diff);
  if (!max) return -Infinity;
  const squares = diff.reduce((sum, v) => sum + (v / max) ** 2, 0);
  return Math.log(max) + Math.log(squares) / 2 + (overflow ? Math.LN2 : 0);
}

export function verifyProjection(
  points: readonly Vector[], projected: readonly Vector[], pairs: readonly (readonly [number, number])[], eps: number,
) {
  checkEpsilon(eps);
  if (points.length !== projected.length) throw new RangeError('Point counts must match');
  for (const matrix of [points, projected]) {
    for (const row of matrix) {
      sameLength(row, matrix[0]!);
      magnitudeScale(row);
    }
  }
  let withinBound = 0;
  let maxDistortion = 0;
  for (const [i, j] of pairs) {
    if (![i, j].every(k => Number.isInteger(k) && k >= 0 && k < points.length)) throw new RangeError('Invalid point index');
    const before = logDistance(points[i]!, points[j]!);
    const after = logDistance(projected[i]!, projected[j]!);
    if (before === -Infinity && after !== -Infinity) throw new RangeError('Coincident points separated');
    const distortion = before === after ? 0 : Math.abs(Math.expm1(2 * (after - before)));
    if (distortion <= eps) withinBound++;
    maxDistortion = Math.max(maxDistortion, distortion);
  }
  return { pairs: pairs.length, withinBound, maxDistortion };
}

// One-sided Jacobi SVD: rotate the shorter list of row/column vectors until
// mutually orthogonal. Their lengths are the singular values of the matrix.
function singularValues(rows: number[][]): number[] {
  if (rows.length === 0 || rows[0]!.length === 0) return [];
  const vectors = rows.length <= rows[0]!.length ? rows : rows[0]!.map((_, i) => rows.map(row => row[i]!));
  for (let sweep = 0; sweep < 100; sweep++) {
    let converged = true;
    for (let i = 0; i < vectors.length; i++) {
      const a = vectors[i]!;
      for (let j = 0; j < i; j++) {
        const b = vectors[j]!;
        const aa = dot(a, a);
        const bb = dot(b, b);
        const ab = dot(a, b);
        if (Math.abs(ab) <= 8 * Number.EPSILON * Math.sqrt(aa) * Math.sqrt(bb)) continue;
        const tau = (bb - aa) / (2 * ab);
        const t = (Math.sign(tau) || 1) / (Math.abs(tau) + Math.hypot(1, tau));
        const c = 1 / Math.hypot(1, t);
        const s = t * c;
        for (let k = 0; k < a.length; k++) {
          const u = a[k]!;
          a[k] = c * u - s * b[k]!;
          b[k] = s * u + c * b[k]!;
        }
        converged = false;
      }
    }
    if (converged) return vectors.map(v => Math.sqrt(dot(v, v)));
  }
  throw new RangeError('Jacobi singular values did not converge');
}

/** Uncentered embedding matrix. PR = (sum sigma)^2 / sum sigma^2. The
 * directional mean includes exactly the unordered pairs with two nonzero rows.
 */
export function embeddingIsotropy(points: readonly Vector[]) {
  let scale = 0;
  const unitRows = [];
  for (const row of points) {
    sameLength(row, points[0]!);
    const max = magnitudeScale(row);
    scale = Math.max(max, scale);
    if (max > 0) unitRows.push(direction(row));
  }
  const singular = scale === 0 ? [] : singularValues(points.map(row => row.map(v => v / scale)));
  const sum = singular.reduce((a, b) => a + b, 0);
  const participationRatio = sum === 0 ? 0 : Math.min(singular.length, sum ** 2 / dot(singular, singular));
  const pairCount = unitRows.length * (unitRows.length - 1) / 2 || 0;
  const columnSums: number[] = Array(points[0]?.length ?? 0).fill(0);
  let cosineSum = 0;
  for (const unit of unitRows) {
    cosineSum += dot(unit, columnSums);
    unit.forEach((v, i) => { columnSums[i] = columnSums[i]! + v; });
  }
  return {
    participationRatio,
    isotropy: singular.length === 0 ? 0 : participationRatio / singular.length,
    meanPairwiseCosine: pairCount ? Math.max(-1, Math.min(1, cosineSum / pairCount)) : 0,
    pairCount,
  };
}

function midranks(scores: Vector): number[] {
  const order = scores.map((_, i) => i).sort((a, b) => scores[a]! - scores[b]!);
  const ranks = new Array<number>(scores.length);
  for (let start = 0; start < order.length;) {
    let end = start + 1;
    while (end < order.length && scores[order[start]!] === scores[order[end]!]) end++;
    for (let k = start; k < end; k++) ranks[order[k]!] = (start + end - 1) / 2;
    start = end;
  }
  return ranks;
}

/** Kendall tau-b and Pearson correlation of midranks. Undefined correlations give zero. */
export function rankCorrelations(x: Vector, y: Vector) {
  sameLength(x, y);
  magnitudeScale(x);
  magnitudeScale(y);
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
  const center = (x.length - 1) / 2;
  const a = midranks(x).map(r => r - center);
  const b = midranks(y).map(r => r - center);
  const tauDenom = Math.sqrt(comparableX * comparableY);
  const rhoDenom = Math.sqrt(dot(a, a) * dot(b, b));
  return { kendallTau: tauDenom ? signed / tauDenom : 0, spearmanRho: rhoDenom ? dot(a, b) / rhoDenom : 0 };
}

/** Compare full and independently renormalized prefix cosine rankings for one query. */
export function matryoshkaRankPreservation(query: Vector, documents: readonly Vector[], prefix: number) {
  if (!Number.isInteger(prefix) || prefix < 1 || prefix > query.length) throw new RangeError('Invalid prefix');
  const short = query.slice(0, prefix);
  const fullScores = documents.map(doc => cosineDistance(query, doc));
  const prefixScores = documents.map(doc => cosineDistance(short, doc.slice(0, prefix)));
  return rankCorrelations(fullScores, prefixScores);
}
