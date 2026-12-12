import { createHash } from 'node:crypto';
import type { BootstrapOptions } from './retrieval-stats.js';
import { seededRandom } from './seeded-random.js';
import { computePercentile } from './statistical-conventions.js';

export const LOCAL_CONTEXT_LIMIT = 65536;
export const LOCAL_TOOL_LIMIT = 13;

function finite(x: number) {
  if (!Number.isFinite(x)) throw new RangeError('Expected finite values');
  return x;
}

function unit(x: number) {
  if (finite(x) < 0 || x > 1) throw new RangeError('Expected a value in [0, 1]');
  return x;
}

function integer(x: number, min = 0) {
  if (!Number.isSafeInteger(x) || x < min) throw new RangeError(`Expected an integer >= ${min}`);
  return x;
}

// Neumaier summation retains small log terms and reduces roundoff when a
// mean lies on a gate boundary or positive and negative lifts cancel.
class Sum {
  private total = 0;
  private correction = 0;

  add(x: number) {
    const sum = this.total + x;
    this.correction += Math.abs(this.total) >= Math.abs(x) ? (this.total - sum) + x : (x - sum) + this.total;
    this.total = sum;
  }

  get value() {
    return finite(this.total + this.correction);
  }
}

export interface TrajectoryStep {
  reward?: number;
  value?: number;
  done?: boolean;
  probability?: number;
  logit?: number;
  tool_calls?: readonly ToolCall[];
}

export interface TrajectoryOutcomeRecord {
  task_id: string | number;
  session_id: string | number;
  role: string;
  prompt_tokens: number;
  tool_count: number;
  backend: string;
  model: string;
  referee_outcome: 'pass' | 'fail' | `fail:${string}` | 'stopped';
  prompt_ms?: number | null;
  predicted_ms?: number | null;
  wall_ms?: number | null;
  fits_64k_13tools?: boolean | 0 | 1;
  steps?: readonly TrajectoryStep[];
  rallies?: readonly (TrajectoryStep | { steps: readonly TrajectoryStep[] })[];
  tool_calls?: readonly ToolCall[];
}

function budget(promptTokens: number, toolCount: number, calls: readonly ToolCall[]) {
  const distinctTools = new Set(calls.map(call => call.name)).size;
  const tokensFit = integer(promptTokens) <= LOCAL_CONTEXT_LIMIT;
  const toolsFit = Math.max(integer(toolCount), distinctTools) <= LOCAL_TOOL_LIMIT;
  return { promptTokens, toolCount, distinctTools, tokensFit, toolsFit, fitsLocal: tokensFit && toolsFit };
}

/**
 * Pure projection of a trajectory-outcome-export row. Keep the original row
 * (including timings and failure text). Flat steps take precedence over rallies.
 * Summary-only rows get one transition. Absent rewards are zero except for a
 * successful final step (+1). A stop is unjudged and defaults to truncation.
 * Recompute fit from both the reported tool count and the observed names.
 */
export function adaptTrajectoryOutcomeRecord(record: TrajectoryOutcomeRecord) {
  const { referee_outcome: outcome, fits_64k_13tools: flag } = record;
  if (!['pass', 'fail', 'stopped'].includes(outcome) && !/^fail:.+$/s.test(outcome)) {
    throw new RangeError('Invalid referee outcome');
  }
  if (flag !== undefined && ![true, false, 0, 1].includes(flag)) throw new RangeError('Invalid fit flag');
  for (const ms of [record.prompt_ms, record.predicted_ms, record.wall_ms]) {
    if (ms != null && finite(ms) < 0) throw new RangeError('Invalid elapsed milliseconds');
  }
  const passed = outcome === 'stopped' ? null : outcome === 'pass';
  const failureReason = outcome.startsWith('fail:') ? outcome.slice(5) : null;
  const trace = record.steps?.length ? record.steps
    : record.rallies?.flatMap(r => 'steps' in r ? r.steps : [r]);
  const steps: readonly TrajectoryStep[] = trace?.length ? trace : [{}];
  const rewards = steps.map((step, i) => finite(step.reward ?? (passed && i === steps.length - 1 ? 1 : 0)));
  const values = steps.map(step => finite(step.value ?? 0));
  const done = steps.map((step, i) => step.done ?? (i === steps.length - 1 && passed !== null));
  const toolCalls = record.tool_calls?.length ? record.tool_calls : steps.flatMap(step => step.tool_calls ?? []);
  const local = budget(record.prompt_tokens, record.tool_count, toolCalls);
  const reportedFit = flag === undefined ? null : Boolean(flag);
  return {
    record, passed, failureReason, steps, rewards, values, done, toolCalls, ...local,
    reportedFit, fitMismatch: reportedFit !== null && reportedFit !== local.fitsLocal,
  };
}

interface DiscountOptions {
  gamma?: number;
  done?: readonly boolean[];
  bootstrapValue?: number;
}

export interface MonteCarloOptions extends DiscountOptions {
  baseline?: number | readonly number[];
  standardize?: boolean;
}

export interface GAEOptions extends DiscountOptions {
  lambda?: number;
}

function discount(rewards: readonly number[], options: DiscountOptions) {
  const { done, gamma = 1, bootstrapValue = 0 } = options;
  if (!rewards.length || (done && (done.length !== rewards.length || done.some(x => typeof x !== 'boolean')))) {
    throw new RangeError('Expected nonempty rewards and matching done flags');
  }
  return { done, gamma: unit(gamma), bootstrapValue: finite(bootstrapValue) };
}

// Population z-scores. Scale first so squaring large finite advantages
// cannot overflow. The constant (including singleton) case maps to zero.
function standardize(xs: number[]) {
  const scale = xs.reduce((peak, x) => Math.max(peak, Math.abs(x)), 0);
  if (!scale) return xs.map(() => 0);
  const shifted = xs.map(x => x / scale - xs[0]! / scale);
  const mean = shifted.reduce((sum, x) => sum + x, 0) / xs.length;
  const sd = Math.sqrt(shifted.reduce((sum, x) => sum + (x - mean) ** 2, 0) / xs.length);
  return shifted.map(x => sd ? (x - mean) / sd : 0);
}

/** G_t = r_t + gamma (1 - done_t) G_{t+1}. Only an open tail can
 * use bootstrapValue (default zero). Standardization affects advantages only. */
export function computeMonteCarloReturns(rewards: readonly number[], options: MonteCarloOptions = {}) {
  const { done, gamma, bootstrapValue } = discount(rewards, options);
  const { baseline = 0 } = options;
  if (typeof baseline !== 'number' && baseline.length !== rewards.length) throw new RangeError('Mismatched baseline');
  const returns = Array<number>(rewards.length);
  let next = bootstrapValue;
  for (let t = rewards.length - 1; t >= 0; t--) {
    next = finite(finite(rewards[t]!) + (done?.[t] ? 0 : gamma * next));
    returns[t] = next;
  }
  const raw = returns.map((g, t) => finite(g - finite(typeof baseline === 'number' ? baseline : baseline[t]!)));
  return { returns, advantages: options.standardize ? standardize(raw) : raw };
}

/** One V_t per reward. The final V_T is a separate bootstrap, masked by
 * termination just like internal episode boundaries. At lambda=1 use the
 * telescoped recursion directly to avoid cancellation through intermediate V. */
export function computeGAE(rewards: readonly number[], values: readonly number[], options: GAEOptions = {}) {
  const { done, gamma, bootstrapValue } = discount(rewards, options);
  const lambda = unit(options.lambda ?? 1);
  if (values.length !== rewards.length) throw new RangeError('Expected one value per step');
  const deltas = rewards.map((r, t) => {
    const next = done?.[t] ? 0 : values[t + 1] ?? bootstrapValue;
    return finite(finite(r) + gamma * next - finite(values[t]!));
  });
  const advantages = Array<number>(rewards.length);
  let nextAdvantage = 0;
  let nextReturn = bootstrapValue;
  for (let t = rewards.length - 1; t >= 0; t--) {
    const factor = done?.[t] ? 0 : gamma;
    if (lambda === 1) {
      nextReturn = finite(rewards[t]! + factor * nextReturn);
      nextAdvantage = finite(nextReturn - values[t]!);
    } else {
      nextAdvantage = finite(deltas[t]! + factor * lambda * nextAdvantage);
    }
    advantages[t] = nextAdvantage;
  }
  const lambdaReturns = advantages.map((a, t) => finite(a + values[t]!));
  return { deltas, advantages, lambdaReturns };
}

export interface ProcessRewardOptions {
  input?: 'probabilities' | 'logits';
  tau?: number;
  errorThreshold?: number;
  dropThreshold?: number;
  passed?: boolean | null;
}

export type Discordance = 'aligned_pass' | 'aligned_fail' | 'lucky_pass_bad_process' | 'unlucky_fail_good_process';

/**
 * Unnormalized soft minimum -tau log(sum exp(-p/tau)). A good process has
 * no threshold crossing. Drops compare adjacent steps only, while log reward
 * shaping starts from p_{-1}=1. Keep logProduct even when the probability
 * itself is smaller than the smallest representable positive double.
 */
export function evaluateProcessRewards(scores: readonly number[], options: ProcessRewardOptions = {}) {
  const { input = 'probabilities', tau = 0.1, errorThreshold = 0.5, dropThreshold = 1, passed } = options;
  if (!scores.length || finite(tau) <= 0) throw new RangeError('Expected scores and positive temperature');
  unit(errorThreshold);
  unit(dropThreshold);
  const logProbabilities = Array.from(scores, x => {
    if (input === 'logits') return Math.min(0, finite(x)) - Math.log1p(Math.exp(-Math.abs(x)));
    if (!unit(x)) throw new RangeError('Expected probabilities in (0, 1]');
    return Math.log(x);
  });
  const probabilities = input === 'logits' ? logProbabilities.map(Math.exp) : [...scores];
  let min = 1;
  const logSum = new Sum();
  let firstErrorIndex: number | null = null;
  const stepRewards: number[] = [];
  for (const [i, logP] of logProbabilities.entries()) {
    logSum.add(logP);
    const p = probabilities[i]!;
    min = Math.min(min, p);
    if (firstErrorIndex === null && (p < errorThreshold || (i > 0 && probabilities[i - 1]! - p > dropThreshold))) {
      firstErrorIndex = i;
    }
    stepRewards.push(logP - (logProbabilities[i - 1] ?? 0));
  }
  const mass = probabilities.reduce((sum, p) => sum + Math.exp((min - p) / tau), 0);
  const logProduct = logSum.value;
  const product = Math.exp(logProduct);
  const aggregates = {
    product, min, softmin: min - tau * Math.log(mass),
    geometric_mean: Math.exp(logProduct / scores.length), last: probabilities.at(-1)!,
  };
  const goodProcess = firstErrorIndex === null;
  const discordance: Discordance | null = passed == null ? null : passed
    ? goodProcess ? 'aligned_pass' : 'lucky_pass_bad_process'
    : goodProcess ? 'unlucky_fail_good_process' : 'aligned_fail';
  return {
    probabilities, logProbabilities, stepRewards, aggregates, logProduct, productUnderflow: product === 0,
    firstErrorIndex, goodProcess, discordance,
  };
}

type JsonType = 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object' | 'null';

export interface JsonSchema {
  type?: JsonType | readonly JsonType[];
  required?: readonly string[];
  properties?: Readonly<Record<string, JsonSchema>>;
  additionalProperties?: boolean;
  enum?: readonly unknown[];
  const?: unknown;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minItems?: number;
  maxItems?: number;
  items?: JsonSchema;
}

export interface SchemaViolation {
  path: string;
  code: Exclude<keyof JsonSchema, 'items' | 'properties'> | 'invalid_json';
}

function field(path: string, key: string) {
  return /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

function matches(value: unknown, type: JsonType) {
  switch (type) {
    case 'null': return value === null;
    case 'array': return Array.isArray(value);
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'integer': return Number.isInteger(value);
    default: return typeof value === type;
  }
}

// Walk even unconstrained children. JSON.stringify alone silently changes
// undefined, holes and non-finite numbers. Never use inherited properties.
function inspectJson(value: unknown, schema: JsonSchema) {
  const violations: SchemaViolation[] = [];
  const ancestors = new Set<object>();
  function visit(x: unknown, rule: JsonSchema, path: string): string {
    function fail(code: SchemaViolation['code'], at = path) {
      violations.push({ path: at, code });
    }
    const object = x !== null && typeof x === 'object';
    if (object ? ancestors.has(x) || (!Array.isArray(x) && Object.getPrototypeOf(x) !== Object.prototype
        && Object.getPrototypeOf(x) !== null)
      : x !== null && typeof x !== 'boolean' && typeof x !== 'string' && !Number.isFinite(x)) {
      fail('invalid_json');
      return '';
    }
    if (rule.type !== undefined) {
      const types = typeof rule.type === 'string' ? [rule.type] : rule.type;
      if (!types.some(type => matches(x, type))) fail('type');
    }
    let encoded: string;
    if (object) {
      ancestors.add(x);
      if (Array.isArray(x)) {
        if (rule.minItems !== undefined && x.length < rule.minItems) fail('minItems');
        if (rule.maxItems !== undefined && x.length > rule.maxItems) fail('maxItems');
        const items = Array.from(x, (item: unknown, i) => visit(item, rule.items ?? {}, `${path}[${i}]`));
        encoded = `[${items.join(',')}]`;
      } else {
        const obj = x as Record<string, unknown>;
        for (const key of rule.required ?? []) {
          if (!Object.hasOwn(obj, key)) fail('required', field(path, key));
        }
        const entries = Object.keys(obj).sort().map(key => {
          const child = rule.properties && Object.hasOwn(rule.properties, key) ? rule.properties[key] : undefined;
          const at = field(path, key);
          if (!child && rule.additionalProperties === false) fail('additionalProperties', at);
          return `${JSON.stringify(key)}:${visit(obj[key], child ?? {}, at)}`;
        });
        encoded = `{${entries.join(',')}}`;
      }
      ancestors.delete(x);
    } else {
      if (typeof x === 'number') {
        if (rule.minimum !== undefined && x < rule.minimum) fail('minimum');
        if (rule.maximum !== undefined && x > rule.maximum) fail('maximum');
        if (rule.exclusiveMinimum !== undefined && x <= rule.exclusiveMinimum) fail('exclusiveMinimum');
        if (rule.exclusiveMaximum !== undefined && x >= rule.exclusiveMaximum) fail('exclusiveMaximum');
      }
      if (typeof x === 'string') {
        if (rule.minLength !== undefined || rule.maxLength !== undefined) {
          const length = Array.from(x).length;
          if (rule.minLength !== undefined && length < rule.minLength) fail('minLength');
          if (rule.maxLength !== undefined && length > rule.maxLength) fail('maxLength');
        }
        if (rule.pattern !== undefined && !new RegExp(rule.pattern, 'u').test(x)) fail('pattern');
      }
      encoded = JSON.stringify(x);
    }
    if (Object.hasOwn(rule, 'const') && encoded !== canonicalJson(rule.const)) fail('const');
    if (rule.enum && !rule.enum.some(item => encoded === canonicalJson(item))) fail('enum');
    return encoded;
  }
  const encoded = visit(value, schema, '$');
  return { encoded, violations };
}

/** Lexicographic key order at every depth, including integer-like names.
 * This serialization is local to the offline tool audit. */
export function canonicalJson(value: unknown) {
  const { encoded, violations } = inspectJson(value, {});
  if (violations.length) throw new RangeError(`Invalid JSON at ${violations[0]!.path}`);
  return encoded;
}

function digest(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

/** SHA-256 of a decoded JSON argument value. */
export function argumentFingerprint(value: unknown) {
  return digest(canonicalJson(value));
}

/** The registry supplies trusted schemas. Report all mismatched keywords,
 * using code-point string lengths and structural JSON equality. */
export function validateJsonSchema(value: unknown, schema: JsonSchema) {
  return inspectJson(value, schema).violations;
}

export interface ToolCall {
  name: string;
  /** A string is a JSON wire payload. Other values are already decoded. */
  arguments: unknown;
  target?: unknown;
  observation?: unknown;
  result?: unknown;
  observationHash?: string;
  resultHash?: string;
}

export type ToolRegistry = Readonly<Record<string, { schema: JsonSchema; idempotent: boolean }>>;

export interface LoopOptions {
  maxPeriod?: number;
  minRepeats?: number;
}

export interface LoopEpisode {
  startIndex: number;
  period: number;
  repetitions: number;
  kind: 'stutter' | 'oscillation' | 'no_progress_cycle';
  signatures: string[];
}

// Repeated calls on one target can change arguments (e.g. retry counters).
// Require observed evidence for every step before inferring lack of progress.
function progressSignature(call: ToolCall, args: unknown) {
  const result = call.observation === undefined ? call.result : call.observation;
  const hash = call.observationHash ?? call.resultHash ?? (result === undefined ? undefined : argumentFingerprint(result));
  if (!hash) return null;
  let target = call.target;
  if (target === undefined && args !== null && typeof args === 'object') {
    for (const key of ['target', 'path', 'url']) {
      if (Object.hasOwn(args, key)) {
        target = (args as Record<string, unknown>)[key];
        break;
      }
    }
  }
  return canonicalJson([call.name, target === undefined ? args : target, hash]);
}

function prepareCall(call: ToolCall, schema: JsonSchema = {}) {
  let args = call.arguments;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args) as unknown;
    } catch {
      const violations: SchemaViolation[] = [{ path: '$', code: 'invalid_json' }];
      return { violations, fingerprint: null, signature: canonicalJson([call.name, 'malformed', args]), progress: null };
    }
  }
  const { encoded, violations } = inspectJson(args, schema);
  if (violations.some(v => v.code === 'invalid_json')) {
    return { violations, fingerprint: null, signature: null, progress: null };
  }
  const fingerprint = digest(encoded);
  return {
    violations, fingerprint, signature: canonicalJson([call.name, fingerprint]),
    progress: progressSignature(call, args),
  };
}

// Reject harmonics like ABAB as an extra period of AB. The longest proper
// prefix that is also a suffix gives the shortest shift of the block.
function primitive(block: string[]) {
  const prefix = Array<number>(block.length).fill(0);
  for (let i = 1; i < block.length; i++) {
    let j = prefix[i - 1]!;
    while (j && block[i] !== block[j]) j = prefix[j - 1]!;
    if (block[i] === block[j]) j++;
    prefix[i] = j;
  }
  const shift = block.length - prefix.at(-1)!;
  return shift === block.length || block.length % shift !== 0;
}

function loops(calls: ReturnType<typeof prepareCall>[], options: LoopOptions) {
  const { maxPeriod = 8, minRepeats = 3 } = options;
  integer(maxPeriod, 1);
  integer(minRepeats, 2);
  const episodes: LoopEpisode[] = [];
  function scan(sequence: (string | null)[], progress: boolean) {
    for (let period = 1; period <= Math.min(maxPeriod, sequence.length / minRepeats); period++) {
      // A maximal run of m adjacent matches at lag k contains k + m calls.
      let matches = 0;
      for (let i = period; i <= sequence.length; i++) {
        if (i < sequence.length && sequence[i] !== null && sequence[i] === sequence[i - period]) {
          matches++;
          continue;
        }
        const repetitions = 1 + Math.floor(matches / period);
        if (repetitions >= minRepeats) {
          const startIndex = i - matches - period;
          const signatures = sequence.slice(startIndex, startIndex + period).map(s => s!);
          const kind = progress ? 'no_progress_cycle' : period === 1 ? 'stutter' : 'oscillation';
          if (primitive(signatures)) episodes.push({ startIndex, period, repetitions, kind, signatures });
        }
        matches = 0;
      }
    }
  }
  scan(calls.map(c => c.signature), false);
  scan(calls.map(c => c.progress), true);
  episodes.sort((a, b) => a.startIndex - b.startIndex || a.period - b.period);
  return { episodes, loopFree: !episodes.length };
}

/** Contiguous, maximal runs of complete cycles, with zero-based call indices.
 * An exact cycle can also independently exhibit unchanged observations. */
export function detectToolLoops(calls: readonly ToolCall[], options: LoopOptions = {}) {
  return loops(calls.map(call => prepareCall(call)), options);
}

export interface ToolAuditOptions extends LoopOptions {
  promptTokens: number;
  /** Number advertised in the prompt, when available. */
  toolCount?: number;
}

/** Fidelity counts known, parseable, schema-valid calls. Retries reference the
 * first identical invocation and are reported separately from format errors.
 * Empty traces have no measured fidelity. */
export function auditToolCalls(calls: readonly ToolCall[], registry: ToolRegistry, options: ToolAuditOptions) {
  const local = budget(options.promptTokens, options.toolCount ?? 0, calls);
  const first = new Map<string, number>();
  let parseFailures = 0;
  let unknownTools = 0;
  let schemaFailures = 0;
  let validCalls = 0;
  const duplicateMutations: number[] = [];
  const redundantRetries: number[] = [];
  const prepared = calls.map((call, index) => {
    const tool = Object.hasOwn(registry, call.name) ? registry[call.name] : undefined;
    const parsed = prepareCall(call, tool?.schema);
    const { signature, violations, fingerprint } = parsed;
    if (!tool) unknownTools++;
    if (fingerprint === null) parseFailures++;
    else if (violations.length) schemaFailures++;
    const valid = !!tool && !violations.length;
    if (valid) validCalls++;
    let duplicateOf: number | null = null;
    if (tool && signature !== null && fingerprint !== null) {
      duplicateOf = first.get(signature) ?? null;
      if (duplicateOf === null) first.set(signature, index);
      else (tool.idempotent ? redundantRetries : duplicateMutations).push(index);
    }
    return { ...parsed, name: call.name, unknownTool: !tool, valid, duplicateOf };
  });
  const results = prepared.map(({ name, unknownTool, valid, violations, fingerprint, duplicateOf }) => ({
    name, unknownTool, valid, violations, fingerprint, duplicateOf,
  }));
  const { episodes, loopFree } = loops(prepared, options);
  return {
    ...local, results, totalCalls: calls.length, validCalls, unknownTools, parseFailures, schemaFailures,
    fidelityRate: calls.length ? validCalls / calls.length : null,
    duplicateMutations, redundantRetries, episodes, loopFree,
    passed: local.fitsLocal && validCalls === calls.length && !duplicateMutations.length && loopFree,
  };
}

export interface PassAtKProblem {
  n: number;
  c: number;
}

// C(n-c,k)/C(n,k) = C(n-k,c)/C(n,c). Use the shorter product. Retain
// the miss probability separately for variance when pass rounds to one.
function hypergeometric(n: number, c: number, k: number) {
  if (integer(c) > integer(n, 1) || integer(k, 1) > n) throw new RangeError('Expected c <= n and k <= n');
  if (n - c < k) return { pass: 1, miss: 0 };
  if (!c) return { pass: 0, miss: 1 };
  const draws = Math.min(k, c);
  const hits = Math.max(k, c);
  if (draws === 1) return { pass: hits / n, miss: (n - hits) / n };
  const logMiss = new Sum();
  for (let i = 0; i < draws; i++) {
    const remaining = n - i;
    logMiss.add(hits <= remaining / 2 ? Math.log1p(-hits / remaining) : Math.log((remaining - hits) / remaining));
    if (logMiss.value < -746) return { pass: 1, miss: 0 };
  }
  return { pass: -Math.expm1(logMiss.value), miss: Math.exp(logMiss.value) };
}

/** Chen et al. (2021) unbiased pass@k for n generated samples with c correct. */
export function passAtK(n: number, c: number, k: number) {
  return hypergeometric(n, c, k).pass;
}

/** Conditional on fixed sample pools, each random k-subset's success
 * indicator has variance P(hit) P(miss). The macro SE assumes independent
 * subsets across problems. This is separate from resampling problems. */
export function computePassAtKCurve(problems: readonly PassAtKProblem[], ks: readonly number[]) {
  if (!problems.length || !ks.length) throw new RangeError('Expected problems and k values');
  return ks.map(k => {
    const total = new Sum();
    const variance = new Sum();
    const perProblem = problems.map(({ n, c }) => {
      const { pass, miss } = hypergeometric(n, c, k);
      const indicatorVariance = pass * miss;
      total.add(pass);
      variance.add(indicatorVariance);
      return { passAtK: pass, indicatorVariance };
    });
    return {
      k, perProblem, macroPassAtK: total.value / problems.length, standardError: Math.sqrt(variance.value) / problems.length,
    };
  });
}

export interface StratifiedScore {
  family: string;
  candidate: number;
  baseline?: number;
}

export interface StratifiedBootstrapOptions extends BootstrapOptions {
  minLift?: number;
  flipRate?: number;
}

/**
 * One problem per row. Supply binary outcomes for pass rate or probabilities
 * for macro pass@k. With a baseline, resample B-A as a unit. Each family
 * retains its original size, hence each problem has equal macro weight.
 * The point estimate must meet the floor and the lower limit must exceed zero.
 */
export function stratifiedBootstrapCI(rows: readonly StratifiedScore[], options: StratifiedBootstrapOptions) {
  const { seed, confidence = 0.95, resamples = 10_000, minLift = 0, flipRate = 0 } = options;
  integer(resamples, 2);
  if (!rows.length || !(finite(confidence) > 0 && confidence < 1)) {
    throw new RangeError('Expected nonempty scores and confidence in (0, 1)');
  }
  const random = seededRandom(seed);
  const paired = rows[0]!.baseline !== undefined;
  const noiseFloor = Math.max(unit(minLift), 2 * unit(flipRate));
  const strata = new Map<string, number[]>();
  const total = new Sum();
  for (const { family, candidate, baseline } of rows) {
    if (typeof family !== 'string' || !family.trim() || paired !== (baseline !== undefined)) {
      throw new RangeError('Expected named families and uniformly paired or unpaired scores');
    }
    const value = unit(candidate) - (baseline === undefined ? 0 : unit(baseline));
    const group = strata.get(family) ?? [];
    group.push(value);
    strata.set(family, group);
    total.add(value);
  }
  const groups = [...strata.values()];
  const samples = Array.from({ length: resamples }, () => {
    const sum = new Sum();
    for (const group of groups) {
      for (let i = 0; i < group.length; i++) sum.add(group[Math.floor(random() * group.length)]!);
    }
    return sum.value / rows.length;
  }).sort((a, b) => a - b);
  const estimate = total.value / rows.length;
  // Keep the 95% lower percentile at 2.5 exactly for nearest-rank lookup.
  const tail = 50 - 50 * confidence;
  const ciLower = computePercentile(samples, tail);
  const ciUpper = computePercentile(samples, 100 - tail);
  return {
    paired, n: rows.length, familySizes: Object.fromEntries([...strata].map(([key, group]) => [key, group.length])),
    seed, resamples, confidence, estimate, ciLower, ciUpper, noiseFloor,
    passed: estimate >= noiseFloor && ciLower > 0,
  };
}

export interface TrajectorySuiteInput {
  record: TrajectoryOutcomeRecord;
  registry: ToolRegistry;
  credit?: Omit<GAEOptions, 'done'> & { standardize?: boolean };
  process?: Omit<ProcessRewardOptions, 'input' | 'passed'>;
  loops?: LoopOptions;
  problems: readonly (PassAtKProblem & { family: string; baseline?: PassAtKProblem })[];
  ks: readonly number[];
  bootstrap: StratifiedBootstrapOptions;
}

function processFor(steps: readonly TrajectoryStep[], passed: boolean | null, options?: TrajectorySuiteInput['process']) {
  if (!steps.some(s => s.probability !== undefined || s.logit !== undefined)) return null;
  const logits = steps[0]!.logit !== undefined;
  const scores = steps.map(({ probability, logit }) => {
    if (logits && logit !== undefined && probability === undefined) return logit;
    if (!logits && probability !== undefined && logit === undefined) return probability;
    throw new RangeError('Expected one consistent process score per step');
  });
  return evaluateProcessRewards(scores, { ...options, passed, input: logits ? 'logits' : 'probabilities' });
}

/**
 * Audit one trajectory and gate the supplied benchmark at every requested k.
 * Use V as the Monte Carlo baseline. Absent process scores give a null
 * diagnostic. A stopped row, inconsistent fit flag or failed gate cannot pass.
 */
export function verifyAgentTrajectorySuite(input: TrajectorySuiteInput) {
  const { record, registry, problems, ks, bootstrap } = input;
  const trajectory = adaptTrajectoryOutcomeRecord(record);
  const { steps, passed, rewards, values, done, toolCalls, promptTokens, toolCount } = trajectory;
  const credit = { ...input.credit, done };
  const monteCarlo = computeMonteCarloReturns(rewards, { ...credit, baseline: values });
  const gae = computeGAE(rewards, values, credit);
  const process = processFor(steps, passed, input.process);
  const tools = auditToolCalls(toolCalls, registry, { ...input.loops, promptTokens, toolCount });
  const curve = computePassAtKCurve(problems, ks).map(point => {
    const rows = problems.map(({ family, baseline }, i) => ({
      family, candidate: point.perProblem[i]!.passAtK,
      ...(baseline && { baseline: passAtK(baseline.n, baseline.c, point.k) }),
    }));
    return { ...point, ci: stratifiedBootstrapCI(rows, bootstrap) };
  });
  const gates = {
    outcome: passed === true, process: process?.goodProcess ?? true,
    tools: tools.passed && !trajectory.fitMismatch, benchmark: curve.every(point => point.ci.passed),
  };
  return { trajectory, monteCarlo, gae, process, tools, curve, gates, passed: Object.values(gates).every(Boolean) };
}
