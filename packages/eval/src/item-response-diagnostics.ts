type Scores = readonly (readonly number[])[];
export type ModelGroup = 'reference' | 'focal';

function validate(scores: Scores, binary = false): number {
  if (!Array.isArray(scores) || scores.length < 3) throw new RangeError('Expected at least 3 models');
  const k = scores[0]?.length;
  if (!k || k < 2) throw new RangeError('Expected at least 2 items');
  for (const row of scores) {
    if (!Array.isArray(row) || row.length !== k) throw new RangeError('Expected rectangular scores');
    for (const x of row) {
      if (!Number.isFinite(x) || x < 0 || x > 1) throw new RangeError('Expected finite scores in [0, 1]');
      if (binary && x !== 0 && x !== 1) throw new RangeError('DIF requires binary scores');
    }
  }
  return k;
}

// Keep Neumaier's correction separate until after item deletion. Subtracting
// from an already rounded total can give a constant remainder spurious variance.
function accumulator(values: readonly number[]) {
  let total = 0;
  let correction = 0;
  function add(value: number) {
    const next = total + value;
    correction += Math.abs(total) >= Math.abs(value)
      ? (total - next) + value : (value - next) + total;
    total = next;
  }
  for (const value of values) add(value);
  return {
    sum: total + correction,
    without(value: number) {
      // Scores and sums of squares are nonnegative, so total >= value.
      const rest = total - value;
      return rest + (correction + ((total - rest) - value));
    },
  };
}

function sum(values: readonly number[]) {
  return accumulator(values).sum;
}

const roundoff = 8 * Number.EPSILON;

function centered(values: number[]) {
  const mean = values.every(x => x === values[0]) ? values[0]! : sum(values) / values.length;
  const deviations = values.map(x => x - mean);
  return { mean, deviations, ss: sum(deviations.map(x => x * x)) };
}

// Common variance divisor cancels. For binary items SS_j / M = p_j (1 - p_j),
// so this also evaluates KR-20 using the population variance of totals.
function reliability(k: number, itemSS: number, totalSS: number) {
  if (k < 2 || totalSS === 0) return null;
  const alpha = k / (k - 1) * (1 - itemSS / totalSS);
  if (Math.abs(alpha) <= roundoff) return 0;
  return Math.abs(1 - alpha) <= roundoff ? 1 : alpha;
}

/**
 * Rows are models, columns are items scored in [0, 1]. Undefined coefficients
 * (constant totals, constant correlation inputs or a one-item scale) are null.
 * Two-way ANOVA removes both model and item effects. SNR is the nonnegative
 * model variance component divided by the error variance of a model mean.
 */
export function itemResponseDiagnostics(scores: Scores) {
  const k = validate(scores);
  const m = scores.length;
  const totals = scores.map(accumulator);
  const total = centered(totals.map(t => t.sum));
  const columns = Array.from({ length: k }, (_, j) => centered(scores.map(row => row[j]!)));
  const itemSS = accumulator(columns.map(column => column.ss));
  const alpha = reliability(k, itemSS.sum, total.ss);
  let errorSS = 0;
  const items = columns.map(({ mean, deviations, ss }, j) => {
    const rest = centered(scores.map((row, i) => totals[i]!.without(row[j]!)));
    const cross = sum(deviations.map((x, i) => x * rest.deviations[i]!));
    for (let i = 0; i < m; i++) {
      errorSS += (deviations[i]! - total.deviations[i]! / k) ** 2;
    }
    const scale = Math.sqrt(ss) * Math.sqrt(rest.ss);
    let rIt = scale === 0 ? null : Math.max(-1, Math.min(1, cross / scale));
    if (rIt !== null && Math.abs(rIt) <= roundoff) rIt = 0;
    const alphaIfDeleted = reliability(k - 1, itemSS.without(ss), rest.ss);
    return {
      item: j, p: mean, rIt, alphaIfDeleted,
      improvesAlpha: alpha !== null && alphaIfDeleted !== null && alphaIfDeleted > alpha,
      ceiling: mean >= 0.98,
      floor: mean <= 0.02,
      negativeDiscrimination: rIt !== null && rIt < 0,
    };
  });

  const msModels = total.ss / (k * (m - 1));
  // Parallel columns can differ from the centered row mean by a few ulps.
  if (errorSS <= roundoff ** 2 * itemSS.sum) errorSS = 0;
  const msError = errorSS / ((m - 1) * (k - 1));
  const fRatio = msModels === 0 && msError === 0 ? null : msModels / msError;
  return {
    alpha, items, msModels, msError, fRatio,
    snr: fRatio === null ? null : Math.max(0, fRatio - 1),
    pairwiseStandardError: Math.sqrt(2 * msError / k),
  };
}

interface Stratum {
  reference: number;
  focal: number;
  passes: Record<ModelGroup, number[]>;
}

function compareStrata(strata: Iterable<Stratum>, item: number) {
  let numerator = 0;
  let denominator = 0;
  let difference = 0;
  let variance = 0;
  let informativeStrata = 0;
  // Robins–Breslow–Greenland variance terms for log common odds.
  let pr = 0;
  let psQr = 0;
  let qs = 0;
  for (const { reference, focal, passes } of strata) {
    const a = passes.reference[item]!;
    const b = reference - a;
    const c = passes.focal[item]!;
    const d = focal - c;
    const n = reference + focal;
    if (!reference || !focal || !(a + c) || !(b + d)) continue;
    informativeStrata++;
    const r = a * d / n;
    const s = b * c / n;
    numerator += r;
    denominator += s;
    difference += (a * d - b * c) / n;
    variance += reference * focal * (a + c) * (b + d) / (n * n * (n - 1));
    const p = (a + d) / n;
    const q = (b + c) / n;
    pr += p * r;
    psQr += p * s + q * r;
    qs += q * s;
  }
  if (!informativeStrata) {
    return { item, informativeStrata, alphaMH: null, deltaMH: null, chiSquare: null, category: null };
  }
  const alphaMH = numerator / denominator;
  const deltaMH = alphaMH === 1 ? 0 : -2.35 * Math.log(alphaMH);
  const chiSquare = Math.max(0, Math.abs(difference) - 0.5) ** 2 / variance;
  const magnitude = Math.abs(deltaMH);
  let category: 'A' | 'B' | 'C' = 'A';
  // Two-sided CMH at 5%, then a one-sided 5% test against |delta| = 1.
  // At complete separation the Wald SE is undefined. Retain the exact
  // infinite effect and use the corrected CMH significance gate alone.
  if (chiSquare >= 3.841458820694124 && magnitude >= 1) {
    const se = Number.isFinite(deltaMH) ? 2.35 * Math.sqrt(0.5 * (
      pr / numerator ** 2 + psQr / (numerator * denominator) + qs / denominator ** 2
    )) : 0;
    category = magnitude >= 1.5 && magnitude - 1 > 1.6448536269514722 * se ? 'C' : 'B';
  }
  return { item, informativeStrata, alphaMH, deltaMH, chiSquare, category };
}

/**
 * Binary DIF by exact total score (including the tested item), or one finite
 * bin label per model. Odds are reference / focal, so positive delta favors
 * focal. A null category means no matched stratum has outcome variation.
 * A large effect flags an item for investigation and cannot establish leakage.
 */
export function mantelHaenszelDIF(
  scores: Scores, groups: readonly ModelGroup[], bins?: readonly number[],
) {
  const k = validate(scores, true);
  if (groups.length !== scores.length || (bins !== undefined && bins.length !== scores.length)) {
    throw new RangeError('Expected one group and bin per model');
  }
  const strata = new Map<number, Stratum>();
  const seen = new Set<ModelGroup>();
  scores.forEach((row, i) => {
    const group = groups[i];
    if (group !== 'reference' && group !== 'focal') throw new RangeError('Invalid model group');
    seen.add(group);
    const bin = bins === undefined ? sum(row) : bins[i]!;
    if (!Number.isFinite(bin)) throw new RangeError('Expected finite bins');
    let stratum = strata.get(bin);
    if (!stratum) {
      stratum = {
        reference: 0, focal: 0,
        passes: { reference: Array(k).fill(0), focal: Array(k).fill(0) },
      };
      strata.set(bin, stratum);
    }
    stratum[group]++;
    const passes = stratum.passes[group];
    row.forEach((x, j) => { passes[j] = passes[j]! + x; });
  });
  if (seen.size !== 2) throw new RangeError('Expected both reference and focal models');
  return Array.from({ length: k }, (_, j) => compareStrata(strata.values(), j));
}
