import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  LOCAL_CONTEXT_LIMIT, LOCAL_TOOL_LIMIT, adaptTrajectoryOutcomeRecord as adapt,
  computeMonteCarloReturns as mc, computeGAE as gae, evaluateProcessRewards as prm,
  validateJsonSchema as validate, canonicalJson, argumentFingerprint as fingerprint,
  auditToolCalls as audit, detectToolLoops as loops, passAtK, computePassAtKCurve as curve,
  stratifiedBootstrapCI as bootstrap, verifyAgentTrajectorySuite as suite,
} from '../trajectory-credit-verifier.js';
import type {
  JsonSchema, ToolCall, ToolRegistry, TrajectoryOutcomeRecord, TrajectorySuiteInput,
} from '../trajectory-credit-verifier.js';

function close(actual: number, expected: number, tolerance = 1e-12) {
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} != ${expected}`);
}

const record: TrajectoryOutcomeRecord = {
  task_id: 'task-8', session_id: 17, role: 'agent', prompt_tokens: 65536, tool_count: 13,
  backend: 'local', model: 'test', referee_outcome: 'pass',
  prompt_ms: 10, predicted_ms: 25.5, wall_ms: 37, fits_64k_13tools: true,
};

test('export pass uses one terminal transition and includes both local boundaries', () => {
  const r = adapt(record);
  assert.equal(LOCAL_CONTEXT_LIMIT, 65536);
  assert.equal(LOCAL_TOOL_LIMIT, 13);
  assert.equal(r.passed, true);
  assert.deepEqual(r.rewards, [1]);
  assert.deepEqual(r.done, [true]);
  assert.equal(r.fitsLocal, true);
  assert.equal(r.fitMismatch, false);
  assert.deepEqual(r.record, record);
});

test('export fail and fail:timeout keep outcome, provenance and timing', () => {
  for (const referee_outcome of ['fail', 'fail:timeout'] as const) {
    const r = adapt({ ...record, referee_outcome, fits_64k_13tools: 1 });
    assert.equal(r.passed, false);
    assert.equal(r.failureReason, referee_outcome === 'fail' ? null : 'timeout');
    assert.equal(r.record.wall_ms, 37);
    assert.deepEqual(r.rewards, [0]);
    assert.deepEqual(r.done, [true]);
    assert.equal(r.reportedFit, true);
  }
});

test('stopped export is unjudged and retains an open tail for bootstrap', () => {
  const r = adapt({ ...record, referee_outcome: 'stopped' });
  assert.equal(r.passed, null);
  assert.deepEqual(r.done, [false]);
  assert.deepEqual(r.rewards, [0]);
});

test('fit is independently recomputed on either side of the export flag', () => {
  for (const excess of [{ prompt_tokens: 65537 }, { tool_count: 14 }]) {
    const r = adapt({ ...record, ...excess });
    assert.equal(r.fitsLocal, false);
    assert.equal(r.fitMismatch, true);
    assert.equal(adapt({ ...record, ...excess, fits_64k_13tools: 0 }).fitMismatch, false);
  }
  assert.equal(adapt({ ...record, fits_64k_13tools: false }).fitMismatch, true);
});

test('rallies flatten in order and explicit steps and rewards take precedence', () => {
  const rallies = [{ steps: [{ reward: -1 }, { value: 2, done: true }] }, { reward: 3 }];
  const r = adapt({ ...record, rallies });
  assert.deepEqual(r.rewards, [-1, 0, 3]);
  assert.deepEqual(r.values, [0, 2, 0]);
  assert.deepEqual(r.done, [false, true, true]);
  assert.deepEqual(adapt({ ...record, rallies, steps: [{}, {}] }).rewards, [0, 1]);
});

test('adapter rejects negative counts, timings, fractional tokens and empty reasons', () => {
  for (const change of [{ tool_count: -1 }, { prompt_tokens: 1.5 }, { wall_ms: -1 }, { referee_outcome: 'fail:' }] as const) {
    assert.throws(() => adapt({ ...record, ...change }), RangeError);
  }
});

test('Monte Carlo discounts each future reward by its distance', () => {
  assert.deepEqual(mc([1, 2, 4], { gamma: 0.5 }), { returns: [3, 4, 4], advantages: [3, 4, 4] });
  assert.deepEqual(mc([1, 2, 4], { gamma: 0 }).returns, [1, 2, 4]);
  assert.deepEqual(mc([1, 2, 4]).returns, [7, 6, 4]);
});

test('Monte Carlo masks both inner boundaries and a terminal bootstrap', () => {
  const options = { gamma: 0.5, done: [false, true, false, true], bootstrapValue: 100 };
  assert.deepEqual(mc([2, 4, 8, 2], options).returns, [4, 4, 9, 2]);
  assert.deepEqual(mc([2, 4], { ...options, done: [true, false] }).returns, [2, 54]);
});

test('per-step and constant baselines leave returns untouched', () => {
  const r = mc([1, 2, 3], { baseline: [1, 1, 3] });
  assert.deepEqual(r.returns, [6, 5, 3]);
  assert.deepEqual(r.advantages, [5, 4, 0]);
  assert.deepEqual(mc([1, 2, 3], { baseline: 1 }).advantages, [5, 4, 2]);
});

test('population standardization handles zero variance and finite extremes', () => {
  const options = { gamma: 0, standardize: true };
  assert.deepEqual(mc([7, 7, 7], options).advantages, [0, 0, 0]);
  assert.deepEqual(mc([1e300, -1e300], options).advantages, [1, -1]);
  const { advantages } = mc([1, 2, 3], options);
  close(advantages.reduce((s, x) => s + x, 0), 0);
  close(advantages.reduce((s, x) => s + x ** 2, 0) / 3, 1);
});

const rewards = [1, 2, 4];
const values = [2, 1, 3];
const terminal = { gamma: 0.5, done: [false, false, true] };

test('GAE closed form uses gamma times lambda on the future residuals', () => {
  const r = gae(rewards, values, { ...terminal, lambda: 0.5 });
  assert.deepEqual(r.deltas, [-0.5, 2.5, 1]);
  assert.deepEqual(r.advantages, [0.1875, 2.75, 1]);
  assert.deepEqual(r.lambdaReturns, [2.1875, 3.75, 4]);
});

test('GAE at lambda zero is exactly TD(0)', () => {
  const r = gae(rewards, values, { ...terminal, lambda: 0 });
  assert.deepEqual(r.advantages, r.deltas);
  assert.deepEqual(r.lambdaReturns, [1.5, 3.5, 4]);
});

test('GAE at lambda one telescopes to MC minus values across episode boundaries', () => {
  const options = { gamma: 0.9, lambda: 1, done: [true, false, true], bootstrapValue: 99 };
  const r = gae(rewards, values, options);
  assert.deepEqual(r.advantages, mc(rewards, { ...options, baseline: values }).advantages);
  assert.deepEqual(r.deltas, [-1, 3.7, 1]);
  assert.equal(r.lambdaReturns[0], 1);
});

test('truncation uses V_T in the last residual while termination ignores it', () => {
  const options = { gamma: 0.5, lambda: 0.5, bootstrapValue: 8 };
  const open = gae([1, 2], [1, 1], { ...options, done: [false, false] });
  assert.deepEqual(open.deltas, [0.5, 5]);
  assert.deepEqual(open.advantages, [1.75, 5]);
  const closed = gae([1, 2], [1, 1], { ...options, done: [false, true] });
  assert.deepEqual(closed.advantages, [0.75, 1]);
});

test('lambda returns always equal the raw advantages plus values', () => {
  for (const lambda of [0, 0.23, 0.95, 1]) {
    const r = gae(rewards, values, { gamma: 0.97, lambda, bootstrapValue: 2 });
    assert.deepEqual(r.lambdaReturns, r.advantages.map((x, i) => x + values[i]!));
  }
});

test('credit estimators reject empty, nonfinite and unaligned inputs', () => {
  assert.throws(() => mc([]), RangeError);
  assert.throws(() => mc([NaN]), RangeError);
  assert.throws(() => mc(rewards, { gamma: -0.5 }), RangeError);
  assert.throws(() => mc(rewards, { baseline: [1] }), RangeError);
  assert.throws(() => gae(rewards, [], terminal), RangeError);
  for (const options of [{ gamma: 1.1 }, { lambda: -1 }, { done: [] }, { bootstrapValue: Infinity }]) {
    assert.throws(() => gae(rewards, values, options), RangeError);
  }
});

test('PRM aggregates product, minimum, geometric mean, last and log-sum-exp soft minimum', () => {
  const { aggregates: a } = prm([1, 0.25, 0.5], { tau: 0.25 });
  close(a.product, 1 / 8);
  assert.equal(a.min, 0.25);
  close(a.geometric_mean, 0.5);
  assert.equal(a.last, 0.5);
  close(a.softmin, -0.25 * Math.log(Math.exp(-4) + Math.exp(-1) + Math.exp(-2)));
  close(prm([0.75, 0.25], { tau: 1e-20 }).aggregates.softmin, 0.25);
});

test('PRM keeps the log likelihood and geometric mean beyond double product range', () => {
  const r = prm(Array<number>(20_000).fill(0.5));
  close(r.logProduct, -20_000 * Math.LN2);
  assert.equal(r.productUnderflow, true);
  close(r.aggregates.geometric_mean, 0.5);
  const representable = prm(Array<number>(1000).fill(0.5));
  assert.equal(representable.productUnderflow, false);
  close(representable.aggregates.product / 2 ** -1000, 1);
});

test('PRM stable log sigmoid preserves very negative logits and zero maps to one half', () => {
  const r = prm([1000, 0, -1000], { input: 'logits' });
  assert.deepEqual(r.probabilities, [1, 0.5, 0]);
  close(r.logProbabilities[2]!, -1000);
  close(r.logProduct, -1000 - Math.LN2);
  assert.equal(r.firstErrorIndex, 2);
});

test('log reward shaping telescopes from a neutral initial probability', () => {
  const { stepRewards } = prm([0.5, 0.25, 1]);
  close(stepRewards[0]!, -Math.LN2);
  close(stepRewards[1]!, -Math.LN2);
  close(stepRewards[2]!, 2 * Math.LN2);
  close(stepRewards.reduce((a, b) => a + b), 0);
});

test('first error uses strict thresholds and prefers the earliest drop or low score', () => {
  const scores = [1, 0.75, 0.5, 0.125];
  assert.equal(prm(scores, { dropThreshold: 0.25 }).firstErrorIndex, 3);
  assert.equal(prm(scores, { dropThreshold: 0.24 }).firstErrorIndex, 1);
  assert.equal(prm([0.2, 0.9]).firstErrorIndex, 0);
  assert.equal(prm([0.5, 0.5], { dropThreshold: 0 }).firstErrorIndex, null);
});

test('PRM distinguishes the four judged outcomes and abstains on an unjudged process', () => {
  assert.equal(prm([1, 0.4], { passed: true }).discordance, 'lucky_pass_bad_process');
  assert.equal(prm([1, 0.9], { passed: false }).discordance, 'unlucky_fail_good_process');
  assert.equal(prm([1], { passed: true }).discordance, 'aligned_pass');
  assert.equal(prm([0.1], { passed: false }).discordance, 'aligned_fail');
  assert.equal(prm([1]).discordance, null);
});

test('PRM validates score support, temperature and thresholds', () => {
  for (const scores of [[], [0], [-1], [1.1], [NaN]]) assert.throws(() => prm(scores), RangeError);
  for (const options of [{ tau: 0 }, { tau: Infinity }, { errorThreshold: 2 }, { dropThreshold: -1 }]) {
    assert.throws(() => prm([1], options), RangeError);
  }
  assert.throws(() => prm([Infinity], { input: 'logits' }), RangeError);
});

const schema: JsonSchema = {
  type: 'object', additionalProperties: false, required: ['batch'],
  properties: {
    batch: {
      type: 'array', minItems: 1, maxItems: 2,
      items: {
        type: 'object', required: ['id', 'label'], additionalProperties: false,
        properties: {
          id: { type: 'integer', minimum: 1, maximum: 10 },
          label: { type: ['string', 'null'], pattern: '^[a-z]+$', minLength: 2, maxLength: 4 },
        },
      },
    },
  },
};

test('schema recurses through arrays and distinguishes integers, missing fields and extra keys', () => {
  assert.deepEqual(validate({ batch: [{ id: 1, label: null }, { id: 10, label: 'word' }] }, schema), []);
  const errors = validate({ batch: [{ id: 1.5 }, { id: 3, label: 'A', x: 2 }] }, schema);
  assert.deepEqual(errors, [
    { path: '$.batch[0].label', code: 'required' },
    { path: '$.batch[0].id', code: 'type' },
    { path: '$.batch[1].label', code: 'minLength' },
    { path: '$.batch[1].label', code: 'pattern' },
    { path: '$.batch[1].x', code: 'additionalProperties' },
  ]);
});

test('schema checks inclusive and exclusive bounds independently', () => {
  const limits: JsonSchema = { type: 'number', minimum: 0, maximum: 2, exclusiveMinimum: 0, exclusiveMaximum: 2 };
  assert.deepEqual(validate(0, limits), [{ path: '$', code: 'exclusiveMinimum' }]);
  assert.deepEqual(validate(2, limits), [{ path: '$', code: 'exclusiveMaximum' }]);
  assert.deepEqual(validate(0.5, limits), []);
  assert.deepEqual(validate(-1, limits).map(e => e.code), ['minimum', 'exclusiveMinimum']);
  assert.deepEqual(validate(3, limits).map(e => e.code), ['maximum', 'exclusiveMaximum']);
});

test('array bounds count elements and string bounds count Unicode code points', () => {
  assert.deepEqual(validate({ batch: [] }, schema), [{ path: '$.batch', code: 'minItems' }]);
  const batch = Array.from({ length: 3 }, () => ({ id: 1, label: 'ok' }));
  assert.deepEqual(validate({ batch }, schema), [{ path: '$.batch', code: 'maxItems' }]);
  assert.deepEqual(validate('🐢', { minLength: 1, maxLength: 1 }), []);
  assert.deepEqual(validate('🐢x', { maxLength: 1 }), [{ path: '$', code: 'maxLength' }]);
});

test('enum and const compare JSON structurally without type coercion', () => {
  const allowed = { a: false, b: [1, null] };
  assert.deepEqual(validate({ b: [1, null], a: false }, { enum: [allowed], const: allowed }), []);
  assert.deepEqual(validate('1', { enum: [1], const: null }).map(e => e.code), ['const', 'enum']);
  assert.deepEqual(validate(null, { const: null }), []);
  assert.deepEqual(validate(0, { type: ['null', 'boolean'] }), [{ path: '$', code: 'type' }]);
});

test('diagnostics escape ambiguous property names and ignore inherited properties', () => {
  const x = JSON.parse('{"a.b":[{"__proto__":false}]}') as unknown;
  const errors = validate(x, {
    required: ['toString'], properties: { 'a.b': { items: { additionalProperties: false } } },
  });
  assert.deepEqual(errors, [
    { path: '$.toString', code: 'required' },
    { path: '$["a.b"][0].__proto__', code: 'additionalProperties' },
  ]);
});

test('invalid JSON values, holes and cycles cannot masquerade as null or omitted keys', () => {
  const cycle: unknown[] = [];
  cycle.push(cycle);
  for (const bad of [NaN, Infinity, undefined, 1n, new Date(0), Array(2), cycle]) {
    assert.throws(() => canonicalJson(bad), RangeError);
  }
  assert.deepEqual(validate({ extra: [NaN] }, {}), [{ path: '$.extra[0]', code: 'invalid_json' }]);
});

test('canonical fingerprints sort nested keys, preserve array order and distinguish primitive types', () => {
  const a = { z: [{ b: 2, a: 1 }], '2': 2, '10': 10 };
  assert.equal(canonicalJson(a), '{"10":10,"2":2,"z":[{"a":1,"b":2}]}');
  assert.equal(fingerprint(a), fingerprint({ '10': 10, '2': 2, z: [{ a: 1, b: 2 }] }));
  assert.match(fingerprint(a), /^[0-9a-f]{64}$/);
  assert.notEqual(fingerprint([1, 2]), fingerprint([2, 1]));
  assert.notEqual(fingerprint(1), fingerprint('1'));
});

const registry: ToolRegistry = {
  read: { schema: { type: 'object', required: ['path'], properties: { path: { type: 'string' } } }, idempotent: true },
  write: { schema: { type: 'object', required: ['path'] }, idempotent: false },
};
const local = { promptTokens: 65536 };
const read = (path: string): ToolCall => ({ name: 'read', arguments: { path } });
const sequence = (s: string) => Array.from(s, read);

test('audit separates malformed JSON, unknown tools and invalid arguments without dropping calls', () => {
  const r = audit([
    read('a'), { name: 'read', arguments: '{"path":3}' }, { name: 'write', arguments: '{' },
    { name: 'toString', arguments: {} }, { name: 'absent', arguments: 'x' },
  ], registry, local);
  assert.equal(r.unknownTools, 2);
  assert.equal(r.parseFailures, 2);
  assert.equal(r.schemaFailures, 1);
  assert.equal(r.results[3]!.unknownTool, true);
  assert.deepEqual(r.results[1]!.violations, [{ path: '$.path', code: 'type' }]);
  assert.deepEqual(r.results[2]!.violations, [{ path: '$', code: 'invalid_json' }]);
  assert.equal(r.fidelityRate, 1 / 5);
  assert.equal(r.passed, false);
});

test('mutating duplicate and read-only retry reference distinct first invocations', () => {
  const args = { path: 'a', flag: true };
  const wire = '{ "flag": true, "path": "a" }';
  const r = audit([
    { name: 'write', arguments: args }, { name: 'read', arguments: args },
    { name: 'write', arguments: wire }, { name: 'read', arguments: wire },
  ], registry, local);
  assert.deepEqual(r.duplicateMutations, [2]);
  assert.deepEqual(r.redundantRetries, [3]);
  assert.deepEqual(r.results.map(c => c.duplicateOf), [null, null, 0, 1]);
  assert.equal(r.fidelityRate, 1);
  assert.equal(r.passed, false);
  assert.equal(audit(sequence('aa'), registry, local).passed, true);
});

test('local fit counts distinct tools, including unrecognized names, separately from calls', () => {
  const calls = Array.from({ length: 14 }, (_, i) => ({ name: String(i), arguments: {} }));
  assert.equal(audit(calls.slice(1), {}, local).fitsLocal, true);
  assert.equal(audit(calls, {}, local).fitsLocal, false);
  assert.equal(adapt({ ...record, tool_calls: calls }).fitsLocal, false);
  const r = audit(sequence('abcdefghijklmnop'), registry, local);
  assert.equal(r.distinctTools, 1);
  assert.ok(r.fitsLocal && r.passed);
  assert.equal(audit([], {}, { promptTokens: 65537 }).passed, false);
  assert.equal(audit([], {}, local).fidelityRate, null);
});

test('stutter produces one maximal period-1 episode without harmonic duplicates', () => {
  const r = loops(sequence('xaaaaaaaay'));
  assert.equal(r.loopFree, false);
  assert.equal(r.episodes.length, 1);
  const [e] = r.episodes;
  assert.equal(e!.startIndex, 1);
  assert.equal(e!.period, 1);
  assert.equal(e!.repetitions, 8);
  assert.equal(e!.kind, 'stutter');
  assert.equal(e!.signatures.length, 1);
});

test('period-2 and period-3 oscillations report offsets and only complete repetitions', () => {
  const r = loops(sequence('xyabababazabcabcabc'));
  assert.deepEqual(r.episodes.map(({ startIndex, period, repetitions, kind }) => [startIndex, period, repetitions, kind]), [
    [2, 2, 3, 'oscillation'], [10, 3, 3, 'oscillation'],
  ]);
  assert.equal(r.episodes[1]!.signatures.length, 3);
});

test('arbitrary periods respect both maxPeriod and minRepeats', () => {
  const calls = sequence('abcdefghi'.repeat(2));
  assert.equal(loops(calls, { maxPeriod: 8, minRepeats: 2 }).loopFree, true);
  assert.equal(loops(calls, { maxPeriod: 9, minRepeats: 3 }).loopFree, true);
  assert.equal(loops(calls, { maxPeriod: 9, minRepeats: 2 }).episodes[0]!.period, 9);
  assert.throws(() => loops([], { minRepeats: 1 }), RangeError);
  assert.throws(() => loops([], { maxPeriod: 0 }), RangeError);
});

test('semantic no-progress cycle ignores changing retry arguments and compares each target result', () => {
  const calls = Array.from('ababab', (path, retry) => ({
    name: 'read', arguments: { path, retry }, result: { status: path === 'a' ? 'waiting' : 'busy' },
  }));
  const r = audit(calls, registry, local);
  assert.equal(r.episodes.length, 1);
  assert.deepEqual(r.episodes.map(e => [e.kind, e.period, e.repetitions]), [['no_progress_cycle', 2, 3]]);
  assert.equal(r.passed, false);
  calls[3]!.result.status = 'complete';
  assert.equal(loops(calls).loopFree, true);
});

test('explicit observation hashes support unchanged results without inferring missing observations', () => {
  const calls = [1, 2, 3].map(attempt => ({
    name: 'poll', arguments: { attempt }, target: 'job', observationHash: 'pending',
  }));
  assert.equal(loops(calls).episodes[0]!.kind, 'no_progress_cycle');
  assert.equal(loops(calls.map(({ name, arguments: args }) => ({ name, arguments: args }))).loopFree, true);
  assert.equal(loops(calls.map((c, i) => ({ ...c, target: i }))).loopFree, true);
});

test('fresh calls, isolated repetitions and changing observations remain loop-free', () => {
  const calls = sequence('abcdeafg').map((call, i) => ({ ...call, observation: { revision: i } }));
  assert.deepEqual(loops(calls), { episodes: [], loopFree: true });
  assert.equal(audit(calls, registry, local).passed, true);
});

test('Chen pass@k matches the five exact subset fractions for n=5 and c=2', () => {
  const fractions = [2 / 5, 7 / 10, 9 / 10, 1, 1];
  fractions.forEach((p, i) => close(passAtK(5, 2, i + 1), p));
});

test('pass@k covers all failures, all successes and guaranteed success without replacement', () => {
  assert.equal(passAtK(100, 0, 100), 0);
  assert.equal(passAtK(100, 100, 1), 1);
  assert.equal(passAtK(100, 2, 99), 1);
  assert.equal(passAtK(100, 1, 99), 0.99);
});

test('large pass@k agrees with independent BigInt subset products without overflow', () => {
  let misses = 1n;
  let all = 1n;
  for (let i = 0n; i < 1000n; i++) {
    misses *= 99500n - i;
    all *= 100000n - i;
  }
  const exact = Number((all - misses) * 10n ** 16n / all) / 1e16;
  close(passAtK(100000, 500, 1000), exact, 1e-15);
});

test('multi-k curve preserves order and combines conditional indicator variances for the macro SE', () => {
  const points = curve([{ n: 10, c: 1 }, { n: 10, c: 5 }], [1, 3, 5, 10]);
  assert.deepEqual(points.map(p => p.k), [1, 3, 5, 10]);
  close(points[0]!.macroPassAtK, 0.3);
  close(points[0]!.perProblem[0]!.indicatorVariance, 0.09);
  close(points[0]!.standardError, Math.sqrt(0.09 + 0.25) / 2);
  assert.equal(points[3]!.macroPassAtK, 1);
  assert.equal(points[3]!.standardError, 0);
});

test('indicator variance retains the small miss tail even when success rounds to one', () => {
  const point = curve([{ n: 100, c: 50 }], [50])[0]!;
  assert.equal(point.macroPassAtK, 1);
  close(point.perProblem[0]!.indicatorVariance / 9.911653021418339e-30, 1);
});

test('pass@k rejects illegal counts, sample sizes and empty curves', () => {
  for (const [n, c, k] of [[0, 0, 1], [5, -1, 1], [2, 3, 1], [5, 1.1, 2], [5, 1, 6], [5, 0, 0], [1e20, 1, 1]]) {
    assert.throws(() => passAtK(n!, c!, k!), RangeError);
  }
  assert.throws(() => curve([], [1]), RangeError);
  assert.throws(() => curve([{ n: 1, c: 1 }], []), RangeError);
});

const sampling = { seed: 321, resamples: 1000 };
const binary = [0, 1, 1, 0, 1, 1, 0, 1].map((candidate, i) => ({ family: i < 5 ? 'ops' : 'rust', candidate }));

test('stratified pass-rate bootstrap is deterministic and reproduces seeded percentile endpoints', () => {
  const options = { ...sampling, resamples: 31, confidence: 0.8 };
  const r = bootstrap(binary, options);
  assert.deepEqual(r, bootstrap(binary, options));
  assert.equal(r.paired, false);
  assert.deepEqual(r.familySizes, { ops: 5, rust: 3 });
  assert.equal(r.estimate, 5 / 8);
  assert.equal(r.ciLower, 2 / 8);
  assert.equal(r.ciUpper, 7 / 8);
  assert.equal(bootstrap(binary, { ...options, seed: 0 }).ciLower, 3 / 8);
});

test('within-family sampling preserves unequal weights and singleton strata', () => {
  const scores = [
    { family: 'nl2sh', candidate: 0 }, { family: 'ops', candidate: 1 },
    { family: 'rust', candidate: 0.5 }, { family: 'rust', candidate: 0.5 }, { family: 'rust', candidate: 0.5 },
    { family: 'ops', candidate: 1 },
  ];
  const r = bootstrap(scores, sampling);
  assert.equal(r.estimate, 3.5 / 6);
  assert.equal(r.ciLower, r.estimate);
  assert.equal(r.ciUpper, r.estimate);
});

test('95% nearest-rank interval uses the first of forty draws for its lower endpoint', () => {
  const rows = [0, 1, 1, 1].map(candidate => ({ family: 'ops', candidate }));
  const r = bootstrap(rows, { seed: 1, resamples: 40 });
  assert.equal(r.ciLower, 0.25);
  assert.equal(r.ciUpper, 1);
});

test('repeated decimal lifts exactly on the noise bar do not drift below it', () => {
  const rows = Array.from({ length: 10 }, () => ({ family: 'rust', candidate: 0.1, baseline: 0 }));
  const r = bootstrap(rows, { ...sampling, flipRate: 0.05 });
  assert.equal(r.estimate, r.noiseFloor);
  assert.equal(r.ciLower, r.estimate);
  assert.equal(r.passed, true);
});

const paired = [0, 0.25, 0.5, 0.75].map(baseline => ({ family: 'ops', baseline, candidate: baseline + 0.25 }));

test('paired bootstrap holds each pair together and measures candidate minus baseline', () => {
  const r = bootstrap(paired, { ...sampling, flipRate: 0.1, minLift: 0.05 });
  assert.equal(r.paired, true);
  assert.equal(r.estimate, 0.25);
  assert.equal(r.ciLower, 0.25);
  assert.equal(r.ciUpper, 0.25);
  assert.equal(r.noiseFloor, 0.2);
  assert.equal(r.passed, true);
  const reverse = paired.map(({ family, candidate, baseline }) => ({ family, candidate: baseline, baseline: candidate }));
  assert.equal(bootstrap(reverse, sampling).estimate, -0.25);
  assert.equal(bootstrap(reverse, sampling).passed, false);
});

test('a positive interval alone cannot clear the larger of minLift and twice the flip rate', () => {
  const noisy = bootstrap(paired, { ...sampling, flipRate: 0.15, minLift: 0.05 });
  assert.equal(noisy.noiseFloor, 0.3);
  assert.equal(noisy.passed, false);
  assert.equal(bootstrap(paired, { ...sampling, minLift: 0.4 }).passed, false);
  assert.equal(bootstrap(paired, { ...sampling, minLift: 0.25 }).passed, true);
});

test('paired lift meeting the point bar still fails on a zero lower bound', () => {
  const rows = [0, 0, 1].map(candidate => ({ family: 'rust', candidate, baseline: 0 }));
  const r = bootstrap(rows, { ...sampling, minLift: 0.2 });
  assert.ok(r.estimate > r.noiseFloor);
  assert.equal(r.ciLower, 0);
  assert.equal(r.passed, false);
});

test('bootstrap validates pair completeness, family, scores, seed, bars and sampling parameters', () => {
  assert.throws(() => bootstrap([], sampling), RangeError);
  assert.throws(() => bootstrap([...paired, ...binary], sampling), RangeError);
  assert.throws(() => bootstrap([{ family: ' ', candidate: 1 }], sampling), RangeError);
  assert.throws(() => bootstrap([{ family: 'ops', candidate: NaN }], sampling), RangeError);
  for (const change of [{ seed: -1 }, { resamples: 1 }, { confidence: 1 }, { flipRate: -1 }, { minLift: 1.1 }]) {
    assert.throws(() => bootstrap(paired, { ...sampling, ...change }), RangeError);
  }
});

const input: TrajectorySuiteInput = {
  record: { ...record, steps: [
    { probability: 0.8, value: 0.25, tool_calls: [read('a')] },
    { probability: 0.7, value: 0.5, tool_calls: [read('b')] },
  ] },
  registry, credit: { gamma: 0.5, lambda: 1 },
  problems: [
    { family: 'nl2sh', n: 5, c: 2, baseline: { n: 5, c: 0 } },
    { family: 'ops', n: 5, c: 3, baseline: { n: 5, c: 0 } },
  ],
  ks: [1, 3], bootstrap: { ...sampling, minLift: 0.1 },
};

test('suite unifies exported steps, value baselines, tool calls and paired benchmark gates', () => {
  const r = suite(input);
  assert.equal(r.passed, true);
  assert.deepEqual(r.monteCarlo.returns, [0.5, 1]);
  assert.deepEqual(r.gae.advantages, r.monteCarlo.advantages);
  assert.equal(r.process!.discordance, 'aligned_pass');
  assert.equal(r.tools.validCalls, 2);
  assert.equal(r.curve[0]!.ci.estimate, 0.5);
  assert.equal(r.curve[0]!.ci.paired, true);
  assert.equal(r.curve[1]!.ci.estimate, r.curve[1]!.macroPassAtK);
});

test('suite exposes single-system macro pass@k and gates every k, including a tie', () => {
  const problems = [{ family: 'rust', n: 5, c: 2 }];
  const single = suite({ ...input, problems });
  assert.equal(single.process!.goodProcess, true);
  assert.equal(single.curve[1]!.ci.paired, false);
  assert.equal(single.curve[1]!.ci.estimate, single.curve[1]!.macroPassAtK);
  const tied = suite({ ...input, ks: [1, 5], problems: [{ ...problems[0]!, baseline: { n: 5, c: 1 } }] });
  assert.deepEqual(tied.curve.map(p => p.ci.passed), [true, false]);
  assert.equal(tied.gates.benchmark, false);
  assert.equal(tied.passed, false);
});

test('suite reports process and tool failures even when outcome and statistics pass', () => {
  const steps = [{ logit: -2, tool_calls: sequence('aaa') }];
  const r = suite({ ...input, record: { ...record, tool_calls: [], steps } });
  assert.equal(r.process!.discordance, 'lucky_pass_bad_process');
  assert.deepEqual(r.gates, { outcome: true, process: false, tools: false, benchmark: true });
  assert.equal(r.passed, false);
});

test('suite distinguishes absent process data, stopped outcomes and inconsistent budget claims', () => {
  const r = suite({ ...input, record: { ...record, referee_outcome: 'stopped' }, credit: { bootstrapValue: 2 } });
  assert.equal(r.process, null);
  assert.equal(r.passed, false);
  assert.deepEqual(r.gae.lambdaReturns, [2]);
  assert.equal(suite({ ...input, record: { ...record, fits_64k_13tools: false } }).passed, false);
});

test('suite refuses partial process traces and partially paired benchmark counts', () => {
  assert.throws(() => suite({ ...input, record: { ...record, steps: [{ probability: 1 }, {}] } }), RangeError);
  assert.throws(() => suite({ ...input, problems: [...input.problems, { family: 'ops', n: 4, c: 1 }] }), RangeError);
});
