import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  compareSeedVsAdjacentVsExchange, facilityLocationGain, mmrGain, packExchangesGreedy, pairedWinLoss,
  type ExchangeMessage, type PackingCase, type PackingInput, type PackingStrategy,
} from '../exchange-packing.js';

function close(actual: number, expected: number) {
  assert.ok(Math.abs(actual - expected) < 1e-14, `${actual} != ${expected}`);
}

function message(id: string, role: ExchangeMessage['role'], tokens = 96): ExchangeMessage {
  return { id, role, text: id, tokens };
}

const fixture: PackingCase = {
  messages: [
    message('ask', 'user'), message('plan', 'assistant'), message('seed', 'tool'),
    message('retry', 'assistant'), message('log', 'tool'), message('answer', 'assistant'),
    message('follow', 'user'), message('end', 'assistant', 128),
  ],
  seedIds: ['seed', 'seed'],
  sources: [{ id: 'ask' }, { id: 'answer' }, { id: 'follow' }],
};

function ids(input: PackingInput, budget = 512, strategy: PackingStrategy = 'exchange') {
  return packExchangesGreedy(input, budget, strategy).messages.map(m => m.id);
}

test('the three policies share measurements and differ on nonlocal evidence', () => {
  const { rows, exchangeVsAdjacent } = compareSeedVsAdjacentVsExchange([fixture], 384);
  assert.deepEqual(ids(fixture, 384, 'seed'), ['seed']);
  assert.deepEqual(ids(fixture, 384, 'adjacent'), ['plan', 'seed', 'retry']);
  assert.deepEqual(ids(fixture, 384), ['ask', 'seed', 'answer', 'follow']);
  assert.equal(rows[0]!.exchange.usedTokens, 384);
  assert.equal(rows[0]!.exchange.recall, 1);
  assert.equal(rows[0]!.adjacent.recall, 0);
  assert.equal(exchangeVsAdjacent.wins, 1);
  assert.deepEqual(ids(fixture, 383), []);
});

test('turn boundaries handle user and terminal seeds, open turns and missing users', () => {
  assert.deepEqual(ids({ ...fixture, seedIds: ['ask'] }), ['ask', 'answer', 'follow']);
  assert.deepEqual(ids({ ...fixture, seedIds: ['answer'] }), ['ask', 'answer', 'follow']);
  assert.deepEqual(ids({ ...fixture, seedIds: ['end'] }), ['follow', 'end']);
  assert.deepEqual(ids({ messages: fixture.messages.slice(2, 5), seedIds: ['seed'] }), ['seed', 'retry']);
  assert.deepEqual(ids({ messages: [message('a', 'user')], seedIds: ['a'] }, 96, 'adjacent'), ['a']);
  assert.deepEqual(ids({ ...fixture, seedIds: [] }), []);
});

test('overlapping units only pay once and are returned in source order', () => {
  const input = { ...fixture, seedIds: ['seed', 'end', 'end'] };
  const before = structuredClone(input);
  assert.deepEqual(ids(input, 384), ['ask', 'seed', 'answer', 'follow']);
  assert.deepEqual(ids(input, 512), ['ask', 'seed', 'answer', 'follow', 'end']);
  assert.equal(packExchangesGreedy(input, 512).usedTokens, 512);
  assert.deepEqual(input, before);
});

test('every budget preserves the previous prefix, exact cost, uniqueness and recall across modes', () => {
  const input = { ...fixture, seedIds: ['seed', 'end', 'plan', 'retry', 'ask', 'log'] };
  const strategies = ['seed', 'adjacent', 'exchange'] as const;
  let previous = compareSeedVsAdjacentVsExchange([input], 0).rows[0]!;
  for (let budget = 0; budget <= 800; budget++) {
    const row = compareSeedVsAdjacentVsExchange([input], budget).rows[0]!;
    for (const strategy of strategies) {
      const result = row[strategy];
      assert.ok(result.usedTokens <= budget);
      assert.equal(result.usedTokens, result.messages.reduce((n, m) => n + m.tokens, 0));
      const selected = new Set(result.messages.map(m => m.id));
      assert.equal(selected.size, result.messages.length);
      assert.ok(previous[strategy].messages.every(m => selected.has(m.id)));
      assert.ok(result.recall >= previous[strategy].recall);
      assert.deepEqual([...selected], ids(input, budget, strategy));
    }
    previous = row;
  }
});

test('query windows preserve exact offsets and never credit other IDs, clipped spans or partial messages', () => {
  const text = 'Alpha beta BETA gamma';
  const input = {
    messages: [{ ...message('a', 'user'), text, windows: [
      { start: 0, end: 10, tokens: 4 }, { start: 11, end: 21, tokens: 3 },
    ] }, { ...message('b', 'assistant', 4), text }],
    query: 'beta GAMMA!', windowTokens: 4, seedIds: ['a'],
    sources: [{ id: 'a', span: { start: 16, end: 21 } }, { id: 'a' }, { id: 'a', span: { start: 10, end: 21 } },
      { id: 'b', span: { start: 16, end: 21 } }, { id: 'absent' }],
  };
  const pack = packExchangesGreedy(input, 3, 'seed');
  assert.deepEqual(pack.messages, [{ id: 'a', role: 'user', text: 'BETA gamma', start: 11, end: 21, tokens: 3 }]);

  const row = compareSeedVsAdjacentVsExchange([input], 512).rows[0]!;
  assert.equal(row.seed.recall, 1 / 5);
  assert.equal(row.seed.complete, false);
  assert.equal(row.exchange.recall, 2 / 5);
  assert.equal(packExchangesGreedy({ ...input, query: 'alpha' }, 4, 'seed').messages[0]!.start, 0);
});

test('facility marginal is diminishing and MMR penalizes the most similar selection', () => {
  const candidate = [1, 0.25, 0.5];
  assert.deepEqual(facilityLocationGain([0.5, 1, 0], candidate, 3), { deltaI: 1, redundancy: 0.75, perToken: 1 / 3 });
  assert.equal(facilityLocationGain(candidate, candidate, 3).deltaI, 0);
  assert.equal(facilityLocationGain([0, 0, 0], candidate, 3).deltaI, 1.75);
  assert.deepEqual(mmrGain(0.5, [0.25, 1, 0.5], 2), { deltaI: -0.25, redundancy: 1, perToken: -0.125 });
  assert.equal(mmrGain(1, [], 4, 1).perToken, 0.25);
});

test('recompute marginal per token after each selection and break ties by seed rank', () => {
  const input = {
    messages: [message('a', 'user', 2), message('b', 'user', 1), message('c', 'user', 1)],
    seedIds: ['b', 'a', 'c'],
    affinities: new Map([['a', [1, 0]], ['b', [0.5, 0]], ['c', [0, 0.4]]]),
  };
  assert.deepEqual(ids(input, 1, 'seed'), ['b']);
  assert.deepEqual(ids(input, 2, 'seed'), ['b', 'c']);
  assert.deepEqual(ids(input, 3, 'seed'), ['b', 'c']);
  assert.deepEqual(ids(input, 4, 'seed'), ['a', 'b', 'c']);
});

test('paired tests condition on discordance, retaining all ties in the report', () => {
  assert.equal(pairedWinLoss(12, 0).pValue, 2 / 4096);
  assert.equal(pairedWinLoss(9, 1, 100).pValue, 22 / 1024);
  close(pairedWinLoss(1, 9).pValue, 22 / 1024);
  close(pairedWinLoss(12, 0).wilson95!.lower, 0.7575059933447591);
  assert.equal(pairedWinLoss(12, 0).wilson95!.upper, 1);
  assert.equal(pairedWinLoss(0, 12).wilson95!.lower, 0);
  assert.equal(pairedWinLoss(0, 0, 3).wilson95, null);
  assert.equal(pairedWinLoss(0, 0).pValue, 1);
  assert.equal(pairedWinLoss(2, 3).pValue, 1);
  assert.equal(pairedWinLoss(1000, 1000).pValue, 1);
  const large = pairedWinLoss(980, 1020).pValue;
  assert.ok(large > 0.38 && large < 0.39);
});

test('set comparisons pair binary complete retention, including losses and both kinds of ties', () => {
  const source = (id: string) => ({ ...fixture, sources: [{ id }] });
  const result = compareSeedVsAdjacentVsExchange([
    ...Array<PackingCase>(9).fill(fixture), source('plan'), source('seed'), source('missing'),
  ], 384);
  assert.deepEqual(result.exchangeVsAdjacent, pairedWinLoss(9, 1, 2));
  assert.deepEqual(result.exchangeVsSeed, pairedWinLoss(9, 0, 3));
  assert.deepEqual(result.adjacentVsSeed, pairedWinLoss(1, 0, 11));
});

test('reject ambiguous identity, invalid measurements, spans, counts and affinities', () => {
  for (const n of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => ids(fixture, n), RangeError);
    assert.throws(() => pairedWinLoss(2, n), RangeError);
  }
  assert.throws(() => ids({ ...fixture, messages: [...fixture.messages, fixture.messages[0]!] }), /Duplicate/);
  assert.throws(() => ids({ ...fixture, seedIds: ['missing'] }), /Unknown/);
  assert.throws(() => ids({ ...fixture, windowTokens: 1 }), /window/);
  assert.throws(() => ids({ messages: [message('a', 'tool', 0)], seedIds: ['a'] }), RangeError);
  assert.throws(() => compareSeedVsAdjacentVsExchange([{ ...fixture, sources: [] }], 512), RangeError);
  assert.throws(() => compareSeedVsAdjacentVsExchange([{ ...fixture, sources: [{ id: 'ask', span: { start: 0, end: 5 } }] }], 512), RangeError);
  assert.throws(() => facilityLocationGain([1], [], 1), RangeError);
  assert.throws(() => mmrGain(1, [NaN], 1), RangeError);
  assert.throws(() => mmrGain(1, [], 0), RangeError);
});

test('small offline fixture averages under one millisecond per pack after warmup', t => {
  const input = { ...fixture, seedIds: ['seed', 'end', 'plan'] };
  const expected = packExchangesGreedy(input, 512);
  for (let i = 0; i < 100; i++) assert.deepEqual(packExchangesGreedy(input, 512), expected);
  const start = performance.now();
  for (let i = 0; i < 2000; i++) packExchangesGreedy(input, 512);
  const mean = (performance.now() - start) / 2000;
  t.diagnostic(`mean ${mean.toFixed(4)} ms/pack`);
  assert.ok(mean < 1);
});
