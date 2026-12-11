// Natural logarithms throughout. A PMF is indexed by a shared finite alphabet.
// Optional widths give an exact continuous model: density p[i]/width[i] is
// constant on each of the disjoint bins. Widths are Lebesgue measures.
type Masses = readonly number[];

function pmf(masses: Masses): number[] {
  let total = 0;
  let correction = 0;
  for (const mass of masses) {
    if (!Number.isFinite(mass) || mass < 0 || mass > 1) throw new RangeError('Invalid probability');
    const corrected = mass - correction;
    const next = total + corrected;
    correction = (next - total) - corrected;
    total = next;
  }
  if (Math.abs(total - 1) > 8 * Number.EPSILON) throw new RangeError('Probabilities must sum to one');
  return masses.map(p => p / total);
}

function checkWidths(p: Masses, widths?: Masses): void {
  if (widths && (widths.length !== p.length || widths.some(w => !Number.isFinite(w) || w <= 0))) {
    throw new RangeError('Provide one positive finite width per bin');
  }
}

function aligned(p: Masses, q: Masses): [number[], number[]] {
  if (p.length !== q.length) throw new RangeError('Distributions must share their support grid');
  return [pmf(p), pmf(q)];
}

export function shannonEntropy(masses: Masses, widths?: Masses): number {
  checkWidths(masses, widths);
  return pmf(masses).reduce((h, p, i) => p === 0 ? h : h + p * (Math.log(widths?.[i] ?? 1) - Math.log(p)), 0);
}

export function crossEntropy(masses: Masses, reference: Masses, widths?: Masses): number {
  const [p, q] = aligned(masses, reference);
  checkWidths(p, widths);
  return p.reduce((h, mass, i) => mass === 0 ? h : h + mass * (Math.log(widths?.[i] ?? 1) - Math.log(q[i]!)), 0);
}

// The generalized KL summand p log(p/q) - p + q is nonnegative. Evaluating
// its quadratic leading term directly preserves signal for adjacent floats.
function klTerm(p: number, q: number): number {
  if (p === q) return 0;
  if (p === 0) return q;
  if (q === 0) return Infinity;
  const r = (p - q) / q;
  if (Math.abs(r) < 1e-4) return (p - q) * r * (0.5 + r * (-1 / 6 + r / 12));
  if (Math.abs(r) < 0.5) return p * Math.log1p(r) - (p - q);
  return p * (Math.log(p) - Math.log(q)) - (p - q);
}

/** Also exact for piecewise-uniform densities on the same bins: widths cancel. */
export function klDivergence(masses: Masses, reference: Masses): number {
  const [p, q] = aligned(masses, reference);
  return p.reduce((d, mass, i) => d + klTerm(mass, q[i]!), 0);
}

/** Equal-weight Jensen-Shannon divergence in nats. Its square root is a metric. */
export function jensenShannonDivergence(left: Masses, right: Masses): number {
  const [p, q] = aligned(left, right);
  let d = 0;
  for (let i = 0; i < p.length; i++) {
    // Scale each bin before averaging to retain subnormal support.
    const scale = Math.max(p[i]!, q[i]!);
    if (scale === 0) continue;
    const a = p[i]! / scale;
    const b = q[i]! / scale;
    const mid = (a + b) / 2;
    d += scale * ((klTerm(a, mid) + klTerm(b, mid)) / 2);
  }
  return Math.min(Math.LN2, d);
}

/** Orders zero (log occupied volume), one (Shannon) and +Infinity are included. */
export function renyiEntropy(masses: Masses, alpha: number, widths?: Masses): number {
  if (!(alpha >= 0)) throw new RangeError('Rényi order must be nonnegative');
  if (alpha === 1) return shannonEntropy(masses, widths);
  checkWidths(masses, widths);
  const p = pmf(masses);
  const delta = alpha - 1;
  let maxLogDensity = -Infinity;
  let maxTerm = -Infinity;
  const terms: number[] = [];
  let perturbation = 0;
  for (let i = 0; i < p.length; i++) {
    const mass = p[i]!;
    if (mass === 0) continue;
    const logMass = Math.log(mass);
    const logWidth = Math.log(widths?.[i] ?? 1);
    const density = logMass - logWidth;
    maxLogDensity = Math.max(maxLogDensity, density);
    if (Math.abs(delta) < 0.01) perturbation += mass * Math.expm1(delta * density);
    // For orders below one, integrate density^alpha in log space.
    if (alpha < 1) {
      const term = alpha * logMass + (1 - alpha) * logWidth;
      maxTerm = Math.max(maxTerm, term);
      terms.push(term);
    }
  }
  if (alpha === Infinity) return -maxLogDensity || 0;
  if (Math.abs(delta) < 0.01) return -Math.log1p(perturbation) / delta || 0;
  if (alpha < 1) {
    const scaled = terms.reduce((sum, term) => sum + Math.exp(term - maxTerm), 0);
    return (maxTerm + Math.log(scaled)) / -delta;
  }
  // Factor out the maximum density before multiplying by arbitrarily large orders.
  const scaled = p.reduce((sum, mass, i) => {
    if (mass === 0) return sum;
    const density = Math.log(mass) - Math.log(widths?.[i] ?? 1);
    return sum + mass * Math.exp(delta * (density - maxLogDensity));
  }, 0);
  return -maxLogDensity - Math.log(scaled) / delta || 0;
}

type Label = string | number;

function empiricalInformation(x: readonly Label[], y: readonly Label[]) {
  if (x.length !== y.length) throw new RangeError('Labels must describe the same observations');
  const nx = new Map<Label, number>();
  const ny = new Map<Label, number>();
  const table = new Map<Label, Map<Label, number>>();
  for (let i = 0; i < x.length; i++) {
    const a = x[i]!;
    const b = y[i]!;
    nx.set(a, (nx.get(a) ?? 0) + 1);
    ny.set(b, (ny.get(b) ?? 0) + 1);
    const row = table.get(a) ?? new Map<Label, number>();
    row.set(b, (row.get(b) ?? 0) + 1);
    table.set(a, row);
  }
  let mutual = 0;
  let conditional = 0;
  let joint = 0;
  for (const [a, row] of table) {
    for (const [b, count] of row) {
      const mass = count / x.length;
      mutual += mass * Math.log(count * x.length / (nx.get(a)! * ny.get(b)!));
      conditional += mass * (Math.log(nx.get(a)! / count) + Math.log(ny.get(b)! / count));
      joint -= mass * Math.log(mass);
    }
  }
  return { mutual: Math.max(0, mutual), distance: joint === 0 ? 0 : Math.min(1, conditional / joint) };
}

export function mutualInformation(x: readonly Label[], y: readonly Label[]): number {
  return empiricalInformation(x, y).mutual;
}

/** VI / H(X,Y), a metric on partitions up to relabeling. Empty samples give zero. */
export function normalizedVariationOfInformation(x: readonly Label[], y: readonly Label[]): number {
  return empiricalInformation(x, y).distance;
}
