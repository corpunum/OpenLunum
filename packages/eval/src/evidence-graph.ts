/** Retrieved, independently costed spans. Offsets are half-open UTF-16 indices.
 * Reuse the same ID across claims to pay once for shared evidence. */
export interface EvidenceSpan {
  id: string;
  sourceId: string;
  start: number;
  end: number;
  tokens: number;
}

/** All hops are required (AND). Within each hop any supporting edge suffices
 * (OR). Judgments are supplied per edge, never inferred from source text.
 * A referenced ID absent from spans denotes an unretrieved alternative. */
export interface EvidenceClaim {
  id: string;
  hops: readonly {
    id: string;
    alternatives: readonly {
      spanId: string;
      relation: 'supports' | 'contradicts' | 'reversed';
    }[];
  }[];
}

export interface EvidenceGraph {
  spans: readonly EvidenceSpan[];
  claims: readonly EvidenceClaim[];
}

function unique(ids: Set<string>, id: string) {
  if (!id || ids.has(id)) throw new RangeError('Expected unique nonempty IDs');
  ids.add(id);
}

/** Negative edges are reported even when another alternative supports the hop.
 * Partial-source retention credits claims with at least one supported hop,
 * including complete claims. Hop retention weights every required hop equally. */
export function evidenceRetention(graph: EvidenceGraph) {
  const spans = new Set<string>(), claims = new Set<string>();
  let total = 0;
  for (const { id, sourceId, start, end, tokens } of graph.spans) {
    unique(spans, id);
    total += tokens;
    if (!sourceId || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start ||
        !Number.isSafeInteger(tokens) || tokens < 0 || !Number.isSafeInteger(total)) {
      throw new RangeError('Invalid provenance or token cost');
    }
  }

  let complete = 0, partial = 0, supportedHops = 0, totalHops = 0;
  const details = graph.claims.map(claim => {
    unique(claims, claim.id);
    if (!claim.hops.length) throw new RangeError('Expected required hops');
    const ids = new Set<string>();
    const hops = claim.hops.map(hop => {
      unique(ids, hop.id);
      const seen = new Set<string>();
      const supports: string[] = [], contradicted: string[] = [], reversed: string[] = [], absent: string[] = [];
      for (const { spanId, relation } of hop.alternatives) {
        unique(seen, spanId);
        if (!spans.has(spanId)) absent.push(spanId);
        else if (relation === 'supports') supports.push(spanId);
        else if (relation === 'contradicts') contradicted.push(spanId);
        else if (relation === 'reversed') reversed.push(spanId);
        else throw new RangeError('Unknown relation');
      }
      return { id: hop.id, supports, contradicted, reversed, absent, missing: !supports.length };
    });
    const count = hops.filter(h => !h.missing).length;
    supportedHops += count;
    totalHops += hops.length;
    if (count) partial++;
    if (count === hops.length) complete++;
    return { id: claim.id, hops, complete: count === hops.length };
  });
  return {
    details, supportedHops, totalHops,
    completeEvidenceRetention: complete / (details.length || 1),
    partialSourceRetention: partial / (details.length || 1),
    hopRetention: supportedHops / (totalHops || 1),
  };
}

interface Candidate {
  span: EvidenceSpan;
  mask: bigint;
}

function bitCount(bits: bigint) {
  let n = 0;
  while (bits) {
    bits &= bits - 1n;
    n++;
  }
  return n;
}

/** Returns null for infeasible graphs. Greedy charges each newly covered hop
 * the winning cost/gain. With r hops left some optimal span costs at most
 * OPT/r per new hop, hence total <= H_n OPT for n required hops. Completing
 * whole claims as the marginal gain instead would break this argument.
 * Input order resolves ties. Exact search can be exponential in hop count. */
export function sufficientCover(graph: EvidenceGraph, strategy: 'auto' | 'greedy' | 'exact' = 'auto') {
  const method = strategy === 'auto' ? (graph.claims.length <= 16 ? 'exact' : 'greedy') : strategy;
  const hops = evidenceRetention(graph).details.flatMap(c => c.hops);
  if (hops.some(h => h.missing)) return null;
  const candidates = new Map<string, Candidate>();
  for (const span of graph.spans) candidates.set(span.id, { span, mask: 0n });
  const requirements = hops.map(({ supports }, i) => {
    const bit = 1n << BigInt(i);
    const options = supports.map(id => candidates.get(id)!);
    for (const option of options) option.mask |= bit;
    options.sort((a, b) => a.span.tokens - b.span.tokens);
    return { bit, options };
  }).sort((a, b) => a.options.length - b.options.length);

  const all = (1n << BigInt(hops.length)) - 1n;
  let remaining = all, tokens = 0;
  let packet: EvidenceSpan[] = [];
  while (remaining) {
    let best: Candidate | undefined, gain = 0;
    for (const candidate of candidates.values()) {
      const added = bitCount(candidate.mask & remaining);
      if (added && (!best || BigInt(candidate.span.tokens) * BigInt(gain) < BigInt(best.span.tokens) * BigInt(added))) {
        best = candidate;
        gain = added;
      }
    }
    packet.push(best!.span);
    tokens += best!.span.tokens;
    remaining &= ~best!.mask;
  }

  // Branch on the most constrained uncovered hop. For a lower bound,
  // sum minimum costs on hops whose candidate sets are pairwise disjoint.
  const path: EvidenceSpan[] = [];
  const visited = new Map<bigint, number>();
  function search(left: bigint, cost: number) {
    if (cost >= tokens || cost >= (visited.get(left) ?? Infinity)) return;
    if (!left) {
      packet = path.slice();
      tokens = cost;
      return;
    }
    visited.set(left, cost);
    let independent = left, bound = cost;
    let branch: Candidate[] | undefined;
    for (const { bit, options } of requirements) {
      if (!(independent & bit)) continue;
      branch ??= options;
      bound += options[0]!.span.tokens;
      if (bound >= tokens) return;
      for (const option of options) independent &= ~option.mask;
    }
    for (const { span, mask } of branch!) {
      path.push(span);
      search(left & ~mask, cost + span.tokens);
      path.pop();
    }
  }
  if (method === 'exact') search(all, 0);
  return { method, tokens, spans: packet };
}

export interface SelectiveExample {
  confidence: number;
  correct: boolean;
}

function checkProbability(p: number) {
  if (!(p >= 0 && p <= 1)) throw new RangeError('Expected probability in [0,1]');
}

function ranked(rows: readonly SelectiveExample[]) {
  for (const row of rows) {
    checkProbability(row.confidence);
    if (typeof row.correct !== 'boolean') throw new RangeError('Expected binary correctness');
  }
  return [...rows].sort((a, b) => b.confidence - a.confidence);
}

/** Points are attainable thresholds (accept confidence >= tau). Empirical
 * AURC averages risk at ranks 1..n, taking the exact expectation over random
 * order within ties. The finite-sample oracle puts all errors last. */
export function riskCoverageCurve(rows: readonly SelectiveExample[]) {
  const sorted = ranked(rows);
  const n = rows.length;
  const curve = [];
  let accepted = 0, errors = 0, area = 0;
  while (accepted < n) {
    const tau = sorted[accepted]!.confidence;
    let end = accepted, mistakes = 0;
    while (end < n && sorted[end]!.confidence === tau) {
      if (!sorted[end]!.correct) mistakes++;
      end++;
    }
    for (let k = 1; k <= end - accepted; k++) {
      area += (errors + k * mistakes / (end - accepted)) / (accepted + k);
    }
    errors += mistakes;
    accepted = end;
    curve.push({ tau, accepted, errors, coverage: accepted / n, risk: errors / accepted });
  }
  let oracle = 0;
  for (let k = 1; k <= errors; k++) oracle += k / (n - errors + k);
  const aurc = area / (n || 1), oracleAurc = oracle / (n || 1);
  return { curve, aurc, oracleAurc, excessAurc: aurc - oracleAurc };
}

// Invert P_p(X <= k) = delta. Build log binomial coefficients once per
// inversion and sum in log space so even very small tails remain usable.
function binomialLogCdf(k: number, n: number) {
  const coefficients = [0];
  for (let i = 1; i <= k; i++) {
    coefficients.push(coefficients[i - 1]! + Math.log((n - i + 1) / i));
  }
  return (p: number) => {
    if (p === 0) return 0;
    if (p === 1) return k === n ? 0 : -Infinity;
    const a = Math.log(p), b = Math.log1p(-p);
    const mode = Math.min(k, Math.floor((n + 1) * p));
    const max = coefficients[mode]! + mode * a + (n - mode) * b;
    let sum = 0;
    for (let i = 0; i <= k; i++) sum += Math.exp(coefficients[i]! + i * a + (n - i) * b - max);
    return max + Math.log(sum);
  };
}

function checkDelta(delta: number) {
  if (!(delta > 0 && delta < 1)) throw new RangeError('Expected delta in (0,1)');
}

/** One-sided exact Clopper-Pearson upper limit. No trials gives no information. */
export function clopperPearsonUpper(errors: number, accepted: number, delta: number): number {
  checkDelta(delta);
  if (!Number.isSafeInteger(errors) || !Number.isSafeInteger(accepted) || errors < 0 || errors > accepted) {
    throw new RangeError('Invalid binomial counts');
  }
  if (errors === accepted) return 1;
  const target = Math.log(delta);
  if (errors === 0) return -Math.expm1(target / accepted);
  const logCdf = binomialLogCdf(errors, accepted);
  let lo = 0, hi = 1;
  while (true) {
    const mid = (lo + hi) / 2;
    if (mid === lo || mid === hi) return hi;
    if (logCdf(mid) > target) lo = mid;
    else hi = mid;
  }
}

/** Split calibration for a frozen predictor. Fix the grid before seeing the
 * i.i.d. calibration fold (or derive it on a separate tuning fold). For each
 * threshold, conditional on its accepted count, errors are binomial. A union
 * bound protects the selected population risk at confidence 1-delta even
 * with dependent tests. This does not bound every realized test-fold risk.
 * Return the lowest certified threshold (maximum coverage), or abstain on
 * everything via null. No monotonicity of risk in confidence is assumed. */
export function calibrateSelectiveRisk(
  rows: readonly SelectiveExample[],
  { thresholds, alpha, delta }: { thresholds: readonly number[]; alpha: number; delta: number },
) {
  checkProbability(alpha);
  checkDelta(delta);
  const grid = [...new Set(thresholds)].sort((a, b) => a - b);
  if (!grid.length) throw new RangeError('Expected a fixed threshold grid');
  grid.forEach(checkProbability);
  const perTest = delta / grid.length;
  checkDelta(perTest);
  const sorted = ranked(rows);
  let accepted = rows.length, errors = rows.filter(r => !r.correct).length;
  for (const tau of grid) {
    while (accepted && sorted[accepted - 1]!.confidence < tau) {
      if (!sorted[--accepted]!.correct) errors--;
    }
    if (!accepted) break;
    // Reject cheaply before inverting, especially on dense grids.
    if (alpha < 1 && (errors === accepted || binomialLogCdf(errors, accepted)(alpha) > Math.log(perTest))) continue;
    const upperRisk = clopperPearsonUpper(errors, accepted, perTest);
    if (upperRisk <= alpha) {
      return { tau, upperRisk, accepted, errors, risk: errors / accepted, coverage: accepted / rows.length };
    }
  }
  return null;
}
