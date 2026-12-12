export type PackingStrategy = 'seed' | 'adjacent' | 'exchange';

/** Half-open UTF-16 offsets. Costs must be measured independently with all
 * per-message framing included. Reserve any fixed prompt overhead up front. */
export interface MeasuredWindow {
  start: number;
  end: number;
  tokens: number;
}

export interface ExchangeMessage {
  id: string;
  role: 'user' | 'assistant' | 'tool' | 'system';
  text: string;
  tokens: number;
  /** Optional premeasured alternatives for messages over windowTokens. */
  windows?: readonly MeasuredWindow[];
}

export interface PackingInput {
  /** One conversation, in chronological order. */
  messages: readonly ExchangeMessage[];
  seedIds: readonly string[];
  query?: string;
  /** Fixed across budgets so increasing the budget never replaces a source span. */
  windowTokens?: number;
  /** Query-weighted similarities to common demand points, indexed by message ID. */
  affinities?: ReadonlyMap<string, readonly number[]>;
}

export interface PackingCase extends PackingInput {
  /** Without offsets the entire source message must survive. */
  sources: readonly { id: string; span?: { start: number; end: number } }[];
}

function count(n: number, min = 0) {
  if (!Number.isSafeInteger(n) || n < min) throw new RangeError('Invalid count');
  return n;
}

function similarity(x: number) {
  if (!(x >= 0 && x <= 1)) throw new RangeError('Expected similarity in [0,1]');
  return x;
}

/** Exact marginal of F(S) = sum_i max_{j in S} affinity(j,i), with empty max 0.
 * A coverage proxy for information gain, in the units of the supplied affinities. */
export function facilityLocationGain(covered: readonly number[], candidate: readonly number[], tokens: number) {
  if (covered.length !== candidate.length) throw new RangeError('Inconsistent dimensions');
  let deltaI = 0;
  let redundancy = 0;
  for (let i = 0; i < covered.length; i++) {
    const overlap = Math.min(similarity(covered[i]!), similarity(candidate[i]!));
    redundancy += overlap;
    deltaI += candidate[i]! - overlap;
  }
  return { deltaI, redundancy, perToken: deltaI / count(tokens, 1) };
}

/** MMR is a separate ranking heuristic. Negative scores are preserved. */
export function mmrGain(relevance: number, similarities: readonly number[], tokens: number, lambda = 0.5) {
  const redundancy = similarities.reduce((max, x) => Math.max(max, similarity(x)), 0);
  const deltaI = similarity(lambda) * similarity(relevance) - (1 - lambda) * redundancy;
  return { deltaI, redundancy, perToken: deltaI / count(tokens, 1) };
}

function terms(text: string) {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu));
}

function checkSpan(text: string, start: number, end: number) {
  if (count(start) >= count(end) || end > text.length) throw new RangeError('Invalid source span');
}

function excerpt(message: ExchangeMessage, limit: number, query: ReadonlySet<string>) {
  const { id, role, text, tokens } = message;
  if (count(tokens, 1) <= limit) return { id, role, text, tokens, start: 0, end: text.length };
  let best: MeasuredWindow | undefined;
  let hits = -1;
  for (const window of message.windows ?? []) {
    const { start, end } = window;
    checkSpan(text, start, end);
    if (count(window.tokens, 1) > limit) continue;
    let score = 0;
    for (const word of terms(text.slice(start, end))) if (query.has(word)) score++;
    if (score > hits || (score === hits && best && start < best.start)) {
      best = window;
      hits = score;
    }
  }
  if (!best) throw new RangeError(`Missing measured window for ${id}`);
  const { start, end } = best;
  return { id, role, text: text.slice(start, end), start, end, tokens: best.tokens };
}

function expand(messages: readonly ExchangeMessage[], seed: number, strategy: PackingStrategy) {
  if (strategy === 'seed') return [seed];
  if (strategy === 'adjacent') return [seed - 1, seed, seed + 1].filter(i => messages[i]);
  const unit = new Set([seed]);
  let first = seed;
  while (first >= 0 && messages[first]!.role !== 'user') first--;
  if (first >= 0) unit.add(first);
  let terminal = -1;
  for (let i = first + 1; i < messages.length; i++) {
    const role = messages[i]!.role;
    if (role === 'user') {
      unit.add(i);
      break;
    }
    if (role === 'assistant') terminal = i;
  }
  if (terminal >= 0) unit.add(terminal);
  return [...unit];
}

/** Select a budget-independent greedy prefix of atomic units. Stop at the first
 * overflow: backfilling with cheaper units could evict them at larger budgets.
 * Without affinities each seed contributes reciprocal rank once, even when
 * included by another seed. Equal densities retain input seed order. */
export function packExchangesGreedy(input: PackingInput, budget: number, strategy: PackingStrategy = 'exchange') {
  count(budget);
  const { messages, affinities } = input;
  const index = new Map(messages.map((m, i) => [m.id, i]));
  if (index.size !== messages.length) throw new RangeError('Duplicate message ID');
  const query = terms(input.query ?? '');
  const limit = count(input.windowTokens ?? Number.MAX_SAFE_INTEGER, 1);
  const seeds = [...new Set(input.seedIds)].map(id => {
    const i = index.get(id);
    if (i === undefined) throw new RangeError(`Unknown seed ${id}`);
    return i;
  });
  const weights = new Map(seeds.map((i, rank) => [i, 1 / (rank + 1)]));
  const units = seeds.map(seed => expand(messages, seed, strategy));
  const candidates = new Set(units.flat());
  const spans = new Map([...candidates].map(i => [i, excerpt(messages[i]!, limit, query)]));
  const dimensions = affinities?.values().next().value?.length ?? 0;
  const covered = Array<number>(dimensions).fill(0);
  const selected = new Set<number>();
  let usedTokens = 0;
  while (units.length) {
    let best;
    for (const [position, unit] of units.entries()) {
      const fresh = unit.filter(i => !selected.has(i));
      if (!fresh.length) continue;
      const vector = Array<number>(dimensions).fill(0);
      let cost = 0;
      let gain = 0;
      for (const i of fresh) {
        const span = spans.get(i)!;
        cost = count(cost + span.tokens);
        if (!affinities) {
          gain += weights.get(i) ?? 0;
          continue;
        }
        const row = affinities.get(span.id);
        if (!row || row.length !== dimensions) throw new RangeError('Missing or inconsistent affinities');
        for (let j = 0; j < dimensions; j++) vector[j] = Math.max(vector[j]!, similarity(row[j]!));
      }
      const density = affinities ? facilityLocationGain(covered, vector, cost).perToken : gain / cost;
      if (density > (best?.density ?? 0)) best = { position, fresh, cost, density, vector };
    }
    if (!best || best.cost > budget - usedTokens) break;
    usedTokens += best.cost;
    for (const i of best.fresh) selected.add(i);
    for (let j = 0; j < dimensions; j++) covered[j] = Math.max(covered[j]!, best.vector[j]!);
    units.splice(best.position, 1);
  }
  return { usedTokens, messages: [...selected].sort((a, b) => a - b).map(i => spans.get(i)!) };
}

function binomialPValue(n: number, k: number) {
  const mode = Math.floor(n / 2);
  if (k === mode) return 1;
  // Small counts have exactly representable coefficients and dyadic tails.
  if (n <= 52) {
    let coefficient = 1;
    let tail = 1;
    for (let i = 1; i <= k; i++) {
      coefficient = Math.round(coefficient * (n - i + 1) / i);
      tail += coefficient;
    }
    return tail / 2 ** (n - 1);
  }
  // Normalize at the mode so the starting mass cannot underflow for large n.
  let total = n % 2 ? 2 : 1;
  let tail = 0;
  let mass = 1;
  for (let i = mode; i > 0 && mass > 0; i--) {
    mass *= i / (n - i + 1);
    total += 2 * mass;
    if (i <= k + 1) tail += mass;
  }
  return 2 * tail / total;
}

/** Exact two-sided conditional McNemar / sign test. Wilson 95% covers P(win | discordant). */
export function pairedWinLoss(wins: number, losses: number, ties = 0) {
  const n = count(count(wins) + count(losses));
  count(ties);
  if (!n) return { wins, losses, ties, pValue: 1, wilson95: null };
  const pValue = binomialPValue(n, Math.min(wins, losses));
  const z = 1.959963984540054;
  const center = wins + z * z / 2;
  const radius = z * Math.sqrt(wins * losses / n + z * z / 4);
  const lower = wins ? (center - radius) / (n + z * z) : 0;
  const upper = losses ? (center + radius) / (n + z * z) : 1;
  return { wins, losses, ties, pValue, wilson95: { lower, upper } };
}

/** Pair on complete source retention per query. Gold is only read after packing.
 * Missing IDs remain misses, even if identical text occurs elsewhere. */
export function compareSeedVsAdjacentVsExchange(cases: readonly PackingCase[], budget: number) {
  count(budget);
  const rows = cases.map(input => {
    const originals = new Map(input.messages.map(m => [m.id, m]));
    function score(strategy: PackingStrategy) {
      const pack = packExchangesGreedy(input, budget, strategy);
      const byId = new Map(pack.messages.map(m => [m.id, m]));
      const retained = input.sources.filter(({ id, span }) => {
        const message = byId.get(id);
        const source = originals.get(id);
        if (!source) return false;
        if (span) checkSpan(source.text, span.start, span.end);
        return message && message.start <= (span?.start ?? 0) && message.end >= (span?.end ?? source.text.length);
      }).length;
      return { ...pack, retained, recall: retained / input.sources.length, complete: retained === input.sources.length };
    }
    if (!input.sources.length) throw new RangeError('Expected at least one source');
    return { seed: score('seed'), adjacent: score('adjacent'), exchange: score('exchange') };
  });
  function paired(a: PackingStrategy, b: PackingStrategy) {
    let wins = 0;
    let losses = 0;
    for (const row of rows) {
      if (row[a].complete && !row[b].complete) wins++;
      if (!row[a].complete && row[b].complete) losses++;
    }
    return pairedWinLoss(wins, losses, rows.length - wins - losses);
  }
  return {
    rows,
    exchangeVsSeed: paired('exchange', 'seed'),
    exchangeVsAdjacent: paired('exchange', 'adjacent'),
    adjacentVsSeed: paired('adjacent', 'seed'),
  };
}
