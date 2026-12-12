import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  calibrateSelectiveRisk, clopperPearsonUpper, evidenceRetention, riskCoverageCurve, sufficientCover,
  type EvidenceClaim, type EvidenceGraph, type EvidenceSpan,
} from '../evidence-graph.js';
import { seededRandom } from '../seeded-random.js';

function close(a: number, b: number, tol = 1e-13) {
  assert.ok(Math.abs(a - b) <= tol, `${a} != ${b}`);
}

function span(id: string, tokens = 1): EvidenceSpan {
  return { id, tokens, sourceId: 'doc-' + id, start: 5, end: 12 };
}

function claim(id: string, ...hops: string[][]): EvidenceClaim {
  return {
    id,
    hops: hops.map((ids, i) => ({
      id: String(i),
      alternatives: ids.map(spanId => ({ spanId, relation: 'supports' })),
    })),
  };
}

test('complete paths, partial paths and absent or misleading evidence are distinguished', () => {
  const graph: EvidenceGraph = {
    spans: ['a', 'b', 'c'].map(id => span(id)),
    claims: [
      claim('full', ['a', 'lost'], ['b']),
      claim('partial', ['c'], ['lost']),
      { id: 'wrong', hops: [{ id: 'payer', alternatives: [
        { spanId: 'a', relation: 'reversed' },
        { spanId: 'b', relation: 'contradicts' },
      ] }] },
    ],
  };
  const result = evidenceRetention(graph);
  assert.equal(result.completeEvidenceRetention, 1 / 3);
  assert.equal(result.partialSourceRetention, 2 / 3);
  assert.equal(result.hopRetention, 3 / 5);
  assert.deepEqual(result.details[1]!.hops[1]!.absent, ['lost']);
  assert.deepEqual(result.details[2]!.hops[0], {
    id: 'payer', supports: [], reversed: ['a'], contradicted: ['b'], absent: [], missing: true,
  });
  assert.equal(sufficientCover(graph), null);
  assert.equal(sufficientCover(graph, 'greedy'), null);
});

test('a shared span costs once, preserves provenance and can beat the greedy choice', () => {
  const graph = {
    spans: [span('bait', 1), span('shared', 4), span('last', 3), span('free', 0)],
    claims: [claim('a', ['bait', 'shared'], ['last', 'shared']), claim('b', ['free'], ['shared'])],
  };
  const exact = sufficientCover(graph)!;
  assert.equal(exact.tokens, 4);
  assert.deepEqual(exact.spans, [span('free', 0), span('shared', 4)]);
  assert.equal(sufficientCover(graph, 'greedy')!.tokens, 5);
});

function randomGraph(random: () => number, count: number): EvidenceGraph {
  const spans = Array.from({ length: 8 }, (_, i) => span(String(i), 1 + Math.floor(random() * 9)));
  function hop() {
    const ids = spans.filter(() => random() < 0.35).map(s => s.id);
    return ids.length ? ids : ['0'];
  }
  return { spans, claims: Array.from({ length: count }, (_, i) => claim(String(i), hop(), hop())) };
}

// Independent enumeration over span subsets, without using the graph scorer.
function bruteForce({ spans, claims }: EvidenceGraph) {
  let best = Infinity;
  for (let mask = 0; mask < 2 ** spans.length; mask++) {
    const packet = spans.filter((_, i) => mask & (1 << i));
    const cost = packet.reduce((sum, s) => sum + s.tokens, 0);
    if (cost < best && claims.every(c => c.hops.every(h => h.alternatives.some(
      edge => edge.relation === 'supports' && packet.some(s => s.id === edge.spanId),
    )))) best = cost;
  }
  return best;
}

test('seeded multi-hop covers match exhaustive optima through 16 claims and obey H_n beyond', () => {
  const random = seededRandom(2026);
  for (let count = 1; count <= 32; count++) {
    for (let trial = 0; trial < 5; trial++) {
      const graph = randomGraph(random, count);
      const optimum = bruteForce(graph);
      const result = sufficientCover(graph)!;
      const greedy = sufficientCover(graph, 'greedy')!;
      assert.equal(result.method, count <= 16 ? 'exact' : 'greedy');
      if (count <= 16) assert.equal(result.tokens, optimum);
      assert.ok(result.tokens <= greedy.tokens);
      let harmonic = 0;
      for (let i = 1; i <= count * 2; i++) harmonic += 1 / i;
      assert.ok(greedy.tokens <= harmonic * optimum);
      for (const packet of [result, greedy]) {
        assert.equal(evidenceRetention({ ...graph, spans: packet.spans }).completeEvidenceRetention, 1);
        assert.equal(packet.tokens, packet.spans.reduce((sum, s) => sum + s.tokens, 0));
      }
    }
  }
});

test('empty graph, unsatisfiable clause and malformed provenance, IDs and costs', () => {
  assert.deepEqual(sufficientCover({ claims: [], spans: [] }), { method: 'exact', tokens: 0, spans: [] });
  assert.equal(sufficientCover({ claims: [claim('x', [])], spans: [] }), null);
  const a = span('a');
  for (const spans of [[a, a], [{ ...a, end: 5 }], [{ ...a, start: -1 }], [span('x', -1)],
    [span('x', NaN)], [span('x', 1.5)], [span('x', Number.MAX_SAFE_INTEGER), a]]) {
    assert.throws(() => sufficientCover({ claims: [], spans }), RangeError);
  }
  for (const claims of [[claim('x')], [claim('x', ['a', 'a'])], [claim('x', ['a']), claim('x', ['b'])]]) {
    assert.throws(() => evidenceRetention({ spans: [a], claims }), RangeError);
  }
});

function ordered(labels: boolean[]) {
  return riskCoverageCurve(labels.map((correct, i) => ({ confidence: 1 - i / labels.length, correct })));
}

test('every binary ranking through length eight lies between the finite oracle and anti-oracle', () => {
  for (let n = 1; n <= 8; n++) {
    for (let mask = 0; mask < 2 ** n; mask++) {
      const labels = Array.from({ length: n }, (_, i) => !!(mask & (1 << i)));
      const errors = labels.filter(x => !x).length;
      const oracle = ordered([...labels].sort().reverse());
      const anti = ordered([...labels].sort());
      const actual = ordered(labels);
      let maximum = 0;
      for (let k = 1; k <= n; k++) maximum += Math.min(k, errors) / k;
      assert.equal(oracle.excessAurc, 0);
      assert.equal(oracle.aurc, actual.oracleAurc);
      assert.equal(anti.aurc, maximum / n);
      assert.ok(actual.excessAurc >= 0 && actual.excessAurc <= anti.excessAurc);
      assert.equal(actual.curve.length, n);
    }
  }
});

test('threshold points group ties while area averages their possible prefix risks', () => {
  const rows = [{ confidence: 1, correct: true }, { confidence: 1, correct: false }, { confidence: 0, correct: true }];
  const result = riskCoverageCurve(rows);
  assert.deepEqual(result.curve, [
    { tau: 1, accepted: 2, errors: 1, coverage: 2 / 3, risk: 0.5 },
    { tau: 0, accepted: 3, errors: 1, coverage: 1, risk: 1 / 3 },
  ]);
  assert.deepEqual(result, riskCoverageCurve(rows.reverse()));
  close(result.aurc, (ordered([true, false, true]).aurc + ordered([false, true, true]).aurc) / 2);
  assert.equal(riskCoverageCurve([]).aurc, 0);
});

test('Clopper-Pearson endpoints, polynomial inversion and tails beyond direct PMF range', () => {
  assert.equal(clopperPearsonUpper(0, 0, 0.05), 1);
  assert.equal(clopperPearsonUpper(3, 3, 0.05), 1);
  close(clopperPearsonUpper(0, 10, 0.05), 1 - 0.05 ** 0.1);
  close(clopperPearsonUpper(1, 2, 0.05), Math.sqrt(0.95));
  close(clopperPearsonUpper(500, 1001, 0.5), 0.5);
  const p = clopperPearsonUpper(2, 10, 0.01);
  close((1 - p) ** 10 + 10 * p * (1 - p) ** 9 + 45 * p ** 2 * (1 - p) ** 8, 0.01);
  assert.ok(clopperPearsonUpper(1, 10000, 1e-100) > 0.02);
});

test('fixed-grid multiplicity, inclusive thresholds, maximum coverage and abstention', () => {
  const safe = Array.from({ length: 30 }, () => ({ confidence: 0.8, correct: true }));
  const options = { alpha: 0.1, delta: 0.05, thresholds: [0.8, 0, 0.8] };
  assert.equal(calibrateSelectiveRisk([], options), null);
  assert.equal(calibrateSelectiveRisk(safe, options), null);
  assert.equal(calibrateSelectiveRisk(safe, { ...options, thresholds: [0.8] })!.tau, 0.8);
  const rows = [...safe, ...safe, ...safe.map(() => ({ confidence: 0.4, correct: false }))];
  const result = calibrateSelectiveRisk(rows, options)!;
  assert.equal(result.tau, 0.8);
  assert.equal(result.coverage, 2 / 3);
  close(result.upperRisk, clopperPearsonUpper(0, 60, 0.025));
  assert.equal(calibrateSelectiveRisk([...safe, ...safe], options)!.tau, 0);
});

test('500 independent synthetic splits check population violations, held-out errors and nontrivial coverage', () => {
  const random = seededRandom(9917);
  const options = { thresholds: [0, 0.8], alpha: 0.1, delta: 0.05 };
  function draw() {
    const high = random() < 0.5;
    return { confidence: high ? 0.9 : 0.3, correct: random() >= (high ? 0.02 : 0.19) };
  }
  let violations = 0, certified = 0, accepted = 0, errors = 0;
  for (let split = 0; split < 500; split++) {
    const result = calibrateSelectiveRisk(Array.from({ length: 300 }, draw), options);
    const testFold = Array.from({ length: 1000 }, draw);
    if (!result) continue;
    certified++;
    assert.ok(result.upperRisk <= options.alpha);
    const populationRisk = result.tau === 0 ? 0.105 : 0.02;
    if (populationRisk > options.alpha) violations++;
    for (const row of testFold) {
      if (row.confidence < result.tau) continue;
      accepted++;
      if (!row.correct) errors++;
    }
  }
  assert.ok(certified > 450 && accepted > 220000);
  assert.ok(violations <= 500 * options.delta);
  assert.ok(errors / accepted < options.alpha);
});

test('invalid scores, counts and calibration parameters fail closed', () => {
  const options = { thresholds: [0], alpha: 0.1, delta: 0.05 };
  for (const p of [NaN, -1, Infinity, 1.1]) {
    assert.throws(() => riskCoverageCurve([{ confidence: p, correct: true }]), RangeError);
    assert.throws(() => calibrateSelectiveRisk([], { ...options, thresholds: [p] }), RangeError);
    assert.throws(() => calibrateSelectiveRisk([], { ...options, alpha: p }), RangeError);
  }
  for (const d of [0, 1, NaN]) assert.throws(() => clopperPearsonUpper(1, 2, d), RangeError);
  for (const k of [-1, 1.1, 4]) assert.throws(() => clopperPearsonUpper(k, 3, 0.05), RangeError);
  assert.throws(() => calibrateSelectiveRisk([], { ...options, thresholds: [] }), RangeError);
});

test('median warm offline evaluation of a 16-claim fixture and 200 predictions takes under 5 ms', t => {
  const random = seededRandom(555);
  const graph = randomGraph(random, 16);
  const rows = Array.from({ length: 200 }, () => ({ confidence: random(), correct: random() > 0.04 }));
  function evaluate() {
    sufficientCover(graph);
    riskCoverageCurve(rows);
    calibrateSelectiveRisk(rows, { thresholds: [0, 0.25, 0.5, 0.75], alpha: 0.1, delta: 0.05 });
  }
  evaluate();
  const times = Array.from({ length: 51 }, () => {
    const start = performance.now();
    evaluate();
    return performance.now() - start;
  }).sort((a, b) => a - b);
  t.diagnostic(`median ${times[25]!.toFixed(3)} ms`);
  assert.ok(times[25]! < 5);
});
