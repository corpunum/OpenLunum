import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createDerivedDataLifecycle,
  DerivedDataLifecycleRegistry,
  hashSourceContent,
  scopeSemToTenant,
  validateSem,
  verifyDerivedDeletionCascade,
  verifyNoCrossTenantLeakage,
  type LunumRecord,
  type LunumSem,
} from '@corpunum/lunum';
import { MultilingualRetrievalIndex } from '../src/multilingual-retrieval.js';
import { CrossLingualIndex, runCrossLingualRetrieval } from '../src/cross-lingual-retrieval.js';
import { rankResults } from '../src/retrieval-ranking.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Compiled test sits at packages/eval/dist/test/*.test.js
const EVAL_PACKAGE_ROOT = path.resolve(__dirname, '..', '..');
const FIXTURE_DIR = path.join(EVAL_PACKAGE_ROOT, 'test-fixtures', 'retrieval');
const CORPUS_PATH = path.join(FIXTURE_DIR, 'recall-at-5-corpus.json');
const BASELINE_PATH = path.join(FIXTURE_DIR, 'recall-at-5-baseline.json');

interface CorpusDocument {
  id: string;
  collection: string;
  language: string;
  text: string;
  fingerprint: string;
  sem: LunumSem;
}

interface CorpusLexicalQuery {
  id: string;
  collection: string;
  language: string;
  text: string;
  expectedRelevantIds: string[];
  forbiddenLeakIds: string[];
}

interface CorpusCrossLingualQuery {
  id: string;
  collection: string;
  queryLanguage: string;
  targetLanguage: string;
  sourceDocId: string;
  expectedRelevantIds: string[];
  forbiddenLeakIds: string[];
}

interface FixedCorpus {
  version: string;
  description: string;
  collections: string[];
  languages: string[];
  documents: CorpusDocument[];
  lexicalQueries: CorpusLexicalQuery[];
  crossLingualQueries: CorpusCrossLingualQuery[];
  tieBreakCase: {
    collection: string;
    language: string;
    queryText: string;
    sourceDocId: string;
    expectedOrderedIds: string[];
  };
  deletionCase: {
    targetDocId: string;
    targetCollection: string;
    mirrorDocId: string;
    mirrorCollection: string;
    language: string;
    queryText: string;
    remainingRelevantId: string;
  };
}

interface BaselineThresholds {
  minOverallRecallAt5: number;
  minCrossLingualRecallAt5: number;
  minRecallAt5ByLanguage: Record<string, number>;
  minRecallAt5ByCollection: Record<string, number>;
  maxCrossCollectionLeaks: number;
  maxStaleDeletionHits: number;
}

interface RecallBaseline {
  version: string;
  corpusVersion: string;
  corpusPath: string;
  corpusSha256: string;
  k: number;
  thresholds: BaselineThresholds;
  recordedMetrics: Record<string, unknown>;
}

const rawCorpusBytes = readFileSync(CORPUS_PATH);
const corpus: FixedCorpus = JSON.parse(rawCorpusBytes.toString('utf8')) as FixedCorpus;
const baseline: RecallBaseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as RecallBaseline;

const docById = new Map<string, CorpusDocument>(corpus.documents.map((doc) => [doc.id, doc]));

function toLunumRecord(doc: CorpusDocument): LunumRecord {
  return {
    recordVersion: 'lunum-record/0.1-draft',
    source: {
      text: doc.text,
      language: doc.language,
      role: 'assistant',
      ref: doc.id,
    },
    sem: doc.sem,
    fingerprint: doc.fingerprint,
    renderings: {},
    policy: {
      eligible: true,
      category: 'technical',
      risk: 'low',
      confidence: 0.95,
      reasons: ['fixed-corpus-regression'],
    },
    meta: {
      recordId: doc.id,
      collection: doc.collection,
    },
  };
}

function buildMultilingualIndex(docs: readonly CorpusDocument[] = corpus.documents): MultilingualRetrievalIndex {
  const index = new MultilingualRetrievalIndex();
  for (const doc of docs) {
    index.add(toLunumRecord(doc), { id: doc.id, collection: doc.collection });
  }
  return index;
}

function buildCrossLingualIndex(docs: readonly CorpusDocument[] = corpus.documents): CrossLingualIndex {
  const index = new CrossLingualIndex();
  for (const doc of docs) {
    index.add([toLunumRecord(doc)], { collection: doc.collection });
  }
  return index;
}

function recallAtK(retrievedIds: readonly string[], expectedIds: readonly string[], k: number): number {
  if (expectedIds.length === 0) return 1;
  const topK = new Set(retrievedIds.slice(0, k));
  const hits = expectedIds.filter((id) => topK.has(id)).length;
  return hits / expectedIds.length;
}

describe('Retrieval Isolation & Recall@5 Regression Suite', () => {
  it('committed fixed corpus matches baseline SHA-256 and schema invariants', () => {
    const actualSha = createHash('sha256').update(rawCorpusBytes).digest('hex');
    assert.equal(actualSha, baseline.corpusSha256, 'corpus SHA-256 must match committed baseline JSON');
    assert.equal(corpus.version, baseline.corpusVersion);
    assert.equal(baseline.k, 5);
    assert.ok(corpus.documents.length >= 20, 'corpus should cover multilingual/technical fixtures');
    assert.ok(corpus.lexicalQueries.length >= 15);
    assert.ok(corpus.crossLingualQueries.length >= 6);

    const seenIds = new Set<string>();
    for (const doc of corpus.documents) {
      assert.ok(!seenIds.has(doc.id), `duplicate doc id in corpus: ${doc.id}`);
      seenIds.add(doc.id);
      assert.ok(corpus.collections.includes(doc.collection), `unknown collection: ${doc.collection}`);
      assert.ok(corpus.languages.includes(doc.language), `unknown language: ${doc.language}`);
      const validation = validateSem(doc.sem);
      assert.equal(validation.ok, true, `invalid Sem for ${doc.id}: ${validation.errors.join('; ')}`);
    }
  });

  it('recall@5 meets or exceeds committed baseline thresholds overall, per language, and per collection', () => {
    const index = buildMultilingualIndex();
    const k = baseline.k;

    const recalls: number[] = [];
    const byLanguage = new Map<string, number[]>();
    const byCollection = new Map<string, number[]>();

    for (const q of corpus.lexicalQueries) {
      const results = index.search({
        text: q.text,
        language: q.language,
        collection: q.collection,
        maxResults: k,
        minScore: 0.01,
      });
      const retrievedIds = results.map((r) => r.id);
      const rAt5 = recallAtK(retrievedIds, q.expectedRelevantIds, k);
      recalls.push(rAt5);

      byLanguage.set(q.language, [...(byLanguage.get(q.language) ?? []), rAt5]);
      byCollection.set(q.collection, [...(byCollection.get(q.collection) ?? []), rAt5]);
    }

    const overallRecallAt5 = recalls.reduce((a, b) => a + b, 0) / recalls.length;
    assert.ok(
      overallRecallAt5 >= baseline.thresholds.minOverallRecallAt5,
      `Overall Recall@5 ${overallRecallAt5.toFixed(4)} fell below baseline ${baseline.thresholds.minOverallRecallAt5}`,
    );

    for (const [lang, minThreshold] of Object.entries(baseline.thresholds.minRecallAt5ByLanguage)) {
      const langScores = byLanguage.get(lang) ?? [];
      assert.ok(langScores.length > 0, `expected queries for language ${lang}`);
      const mean = langScores.reduce((a, b) => a + b, 0) / langScores.length;
      assert.ok(
        mean >= minThreshold,
        `Language ${lang} Recall@5 ${mean.toFixed(4)} fell below baseline ${minThreshold}`,
      );
    }

    for (const [collection, minThreshold] of Object.entries(baseline.thresholds.minRecallAt5ByCollection)) {
      const collScores = byCollection.get(collection) ?? [];
      assert.ok(collScores.length > 0, `expected queries for collection ${collection}`);
      const mean = collScores.reduce((a, b) => a + b, 0) / collScores.length;
      assert.ok(
        mean >= minThreshold,
        `Collection ${collection} Recall@5 ${mean.toFixed(4)} fell below baseline ${minThreshold}`,
      );
    }
  });

  it('cross-lingual semantic recall@5 meets or exceeds committed baseline threshold', async () => {
    const index = buildCrossLingualIndex();
    const k = baseline.k;

    const queries = corpus.crossLingualQueries.map((q) => {
      const sourceDoc = docById.get(q.sourceDocId);
      assert.ok(sourceDoc, `missing source doc ${q.sourceDocId}`);
      return {
        queryText: sourceDoc.text,
        queryLanguage: q.queryLanguage,
        targetLanguage: q.targetLanguage,
        collection: q.collection,
        querySem: sourceDoc.sem,
        expectedIds: q.expectedRelevantIds,
      };
    });

    const report = await runCrossLingualRetrieval('fixed-corpus-recall-at-5', index, queries, k);
    assert.equal(report.totalQueries, corpus.crossLingualQueries.length);

    let recallSum = 0;
    for (let i = 0; i < report.perQueryResults.length; i++) {
      const qr = report.perQueryResults[i]!;
      const spec = corpus.crossLingualQueries[i]!;
      const retrievedIds = qr.retrieved.map((r) => r.id);
      recallSum += recallAtK(retrievedIds, spec.expectedRelevantIds, k);
    }
    const meanCrossLingualRecallAt5 = recallSum / report.perQueryResults.length;
    assert.ok(
      meanCrossLingualRecallAt5 >= baseline.thresholds.minCrossLingualRecallAt5,
      `Cross-lingual Recall@5 ${meanCrossLingualRecallAt5.toFixed(4)} fell below baseline ${baseline.thresholds.minCrossLingualRecallAt5}`,
    );
  });

  it('enforces strict collection/tenant isolation across identical text, shared fingerprints, and cross-language queries', async () => {
    const lexicalIndex = buildMultilingualIndex();
    const crossIndex = buildCrossLingualIndex();
    let crossCollectionLeaks = 0;

    // 1. Every scoped lexical query (both same-language and with includeFalseEquivalences=true)
    // must return ONLY records belonging to the queried collection.
    for (const q of corpus.lexicalQueries) {
      for (const includeFalseEquivalences of [false, true]) {
        const results = lexicalIndex.search({
          text: q.text,
          language: q.language,
          collection: q.collection,
          maxResults: 20,
          minScore: 0.0,
          includeFalseEquivalences,
        });
        for (const hit of results) {
          const doc = docById.get(hit.id);
          assert.ok(doc, `unexpected hit id ${hit.id}`);
          if (doc.collection !== q.collection || q.forbiddenLeakIds.includes(hit.id)) {
            crossCollectionLeaks += 1;
          }
          assert.equal(hit.collection, q.collection, `hit ${hit.id} leaked across collection boundary`);
        }
      }
    }

    // 2. Every scoped cross-lingual semantic query must NEVER leak mirror docs with
    // identical Sem and fingerprint from another collection.
    for (const q of corpus.crossLingualQueries) {
      const sourceDoc = docById.get(q.sourceDocId)!;
      const hits = crossIndex.retrieve(sourceDoc.sem, q.targetLanguage, 20, { collection: q.collection });
      for (const hit of hits) {
        const doc = docById.get(hit.id);
        assert.ok(doc, `unexpected cross-lingual hit ${hit.id}`);
        if (doc.collection !== q.collection || q.forbiddenLeakIds.includes(hit.id)) {
          crossCollectionLeaks += 1;
        }
        assert.equal(crossIndex.getCollection(hit.id), q.collection);
      }
    }

    assert.ok(
      crossCollectionLeaks <= baseline.thresholds.maxCrossCollectionLeaks,
      `Detected ${crossCollectionLeaks} cross-collection leaks (max allowed: ${baseline.thresholds.maxCrossCollectionLeaks})`,
    );

    // 3. Unknown collection fails closed (never falls back to unscoped pool)
    assert.deepEqual(
      lexicalIndex.search({ text: 'SQLite WAL checkpoint', language: 'en', collection: 'tenant-nonexistent', maxResults: 5 }),
      [],
    );
    assert.deepEqual(
      crossIndex.retrieve(docById.get('alpha-en-01')!.sem, 'el', 5, { collection: 'tenant-nonexistent' }),
      [],
    );

    // 4. Verify core tenant-scoped fingerprint records for mirror docs never share fingerprints across tenants
    const alphaMirror = docById.get('alpha-en-01')!;
    const betaMirror = docById.get('beta-en-01')!;
    const scopedAlpha = scopeSemToTenant(alphaMirror.sem, alphaMirror.collection);
    const scopedBeta = scopeSemToTenant(betaMirror.sem, betaMirror.collection);
    assert.notEqual(scopedAlpha.fingerprint, scopedBeta.fingerprint);
    assert.equal(verifyNoCrossTenantLeakage([scopedAlpha, scopedBeta]).ok, true);
  });

  it('guarantees deterministic tie-breaking across repeated runs and insertion permutations', () => {
    const tie = corpus.tieBreakCase;
    const tieDocs = tie.expectedOrderedIds.map((id) => docById.get(id)!);
    const permutations: CorpusDocument[][] = [
      [...tieDocs],
      [...tieDocs].reverse(),
      [tieDocs[2]!, tieDocs[0]!, tieDocs[3]!, tieDocs[1]!],
      [tieDocs[1]!, tieDocs[3]!, tieDocs[0]!, tieDocs[2]!],
    ];

    // 1. MultilingualRetrievalIndex tie-breaking across permutations and repeated queries
    for (const order of permutations) {
      const idx = buildMultilingualIndex(order);
      for (let run = 0; run < 20; run++) {
        const hits = idx.search({
          text: tie.queryText,
          language: tie.language,
          collection: tie.collection,
          maxResults: 5,
          minScore: 0.01,
        });
        assert.deepEqual(hits.map((h) => h.id), tie.expectedOrderedIds);
        // Confirm all tied items actually had identical scores
        const firstScore = hits[0]!.score;
        for (const h of hits) assert.equal(h.score, firstScore);
      }
    }

    // 2. CrossLingualIndex semantic tie-breaking across permutations and repeated queries
    const querySem = docById.get(tie.sourceDocId)!.sem;
    for (const order of permutations) {
      const idx = buildCrossLingualIndex(order);
      for (let run = 0; run < 20; run++) {
        const hits = idx.retrieve(querySem, tie.language, 5, { collection: tie.collection });
        assert.deepEqual(hits.map((h) => h.id), tie.expectedOrderedIds);
        const firstScore = hits[0]!.score;
        for (const h of hits) assert.equal(h.score, firstScore);
      }
    }

    // 3. rankResults() composite score tie-breaking across input permutations
    const rankingPermutations = permutations.map((order) =>
      order.map((doc) => ({
        id: doc.id,
        semanticScore: 0.85,
        signals: { freshness: 0.9, importance: 0.5, provenance: 0.7 },
      })),
    );
    for (const items of rankingPermutations) {
      for (let run = 0; run < 20; run++) {
        const ranked = rankResults(items);
        assert.deepEqual(ranked.map((r) => r.id), tie.expectedOrderedIds);
      }
    }

    // 4. Empty / whitespace query never produces spurious score 1.0 matches
    const idx = buildMultilingualIndex();
    const emptyHits = idx.search({ text: '   ', language: 'en', collection: 'tenant-alpha', minScore: 0.01 });
    assert.deepEqual(emptyHits, []);
  });

  it('enforces immediate deletion visibility across indexes, search caches, and lifecycle cascades', async () => {
    const del = corpus.deletionCase;
    const lexicalIndex = buildMultilingualIndex();
    const crossIndex = buildCrossLingualIndex();
    let staleDeletionHits = 0;

    // 1. Warm search cache & equivalence cache before deletion
    const queryParams = {
      text: del.queryText,
      language: del.language,
      collection: del.targetCollection,
      maxResults: 5,
      minScore: 0.01,
    };
    const beforeFirst = lexicalIndex.search(queryParams);
    const beforeCached = lexicalIndex.search(queryParams);
    assert.equal(beforeFirst[0]?.id, del.targetDocId, 'target doc should rank #1 before deletion');
    assert.deepEqual(beforeCached.map((r) => r.id), beforeFirst.map((r) => r.id));
    assert.ok(lexicalIndex.getStats().cachedQueries > 0, 'search cache should be populated before deletion');

    // Warm false-equivalence cache path too
    const beforeCrossEq = lexicalIndex.search({ ...queryParams, includeFalseEquivalences: true });
    assert.ok(beforeCrossEq.some((r) => r.id === del.targetDocId));

    // Confirm mirror doc in tenant-beta is also present before deletion
    const mirrorBefore = lexicalIndex.search({
      text: del.queryText,
      language: del.language,
      collection: del.mirrorCollection,
      maxResults: 5,
      minScore: 0.01,
    });
    assert.equal(mirrorBefore[0]?.id, del.mirrorDocId);

    // Confirm cross-lingual semantic match exists before deletion
    const targetDoc = docById.get(del.targetDocId)!;
    const crossBefore = crossIndex.retrieve(targetDoc.sem, del.language, 5, { collection: del.targetCollection });
    assert.ok(crossBefore.some((r) => r.id === del.targetDocId));

    // 2. Execute coordinated lifecycle deletion cascade across both indexes and caches
    const registry = new DerivedDataLifecycleRegistry();
    const sourceLineage = {
      sourceId: del.targetDocId,
      sourceContentHash: hashSourceContent(targetDoc.text),
      sensitivity: 'internal' as const,
      retentionExpiresAt: '2027-12-31T00:00:00.000Z',
      deletionMethod: 'delete' as const,
    };
    const provenance = {
      extractorModelId: 'deterministic-fixture-extractor',
      extractorModelIdentity: 'deterministic-fixture-extractor@1.0.0',
      endpointProfile: 'offline-cpu',
      promptVersion: 'fixture-v1',
      promptHash: 'a'.repeat(64),
      schemaVersion: 'lunum-sem/0.1-draft',
      codeCommit: '9d2ac31e',
      extractedAt: '2026-12-10T00:00:00.000Z',
      validationStatus: 'canonical-valid' as const,
      promotionStatus: 'candidate' as const,
    };
    const lifecycle = createDerivedDataLifecycle({
      source: sourceLineage,
      provenance,
      now: '2026-12-10T00:00:00.000Z',
    });

    registry.register({ artifactId: `lexical:${del.targetDocId}`, kind: 'semantic-index', lifecycle });
    registry.register({ artifactId: `cross:${del.targetDocId}`, kind: 'retrieval-cache', lifecycle });

    const plan = registry.buildDeletionPlan(sourceLineage);
    const report = await registry.executeDeletion(plan, (target) => {
      if (target.targetId === `lexical:${del.targetDocId}`) return lexicalIndex.delete(del.targetDocId);
      if (target.targetId === `cross:${del.targetDocId}`) return crossIndex.delete(del.targetDocId);
      return true;
    });
    assert.equal(verifyDerivedDeletionCascade(report), true, 'derived deletion cascade must succeed completely');

    // 3. Immediately verify deleted document NEVER appears in cached or fresh searches
    assert.equal(lexicalIndex.has(del.targetDocId), false);
    assert.equal(crossIndex.has(del.targetDocId), false);
    assert.equal(lexicalIndex.getStats().cachedQueries, 0, 'search cache must be invalidated immediately on delete');
    assert.equal(lexicalIndex.getStats().equivalencePairs, 0, 'equivalence cache must be invalidated immediately on delete');

    const afterExact = lexicalIndex.search(queryParams);
    const afterCrossEq = lexicalIndex.search({ ...queryParams, includeFalseEquivalences: true });
    const afterUnscoped = lexicalIndex.search({ text: del.queryText, language: del.language, maxResults: 20, minScore: 0.0 });
    const afterCrossIndex = crossIndex.retrieve(targetDoc.sem, del.language, 10, { collection: del.targetCollection });

    for (const resultSet of [afterExact, afterCrossEq, afterUnscoped]) {
      if (resultSet.some((r) => r.id === del.targetDocId)) staleDeletionHits += 1;
    }
    if (afterCrossIndex.some((r) => r.id === del.targetDocId)) staleDeletionHits += 1;

    assert.ok(
      staleDeletionHits <= baseline.thresholds.maxStaleDeletionHits,
      `Detected ${staleDeletionHits} stale deletion hits`,
    );

    // 4. Remaining relevant document in tenant-alpha is still retrievable
    assert.ok(
      afterExact.some((r) => r.id === del.remainingRelevantId),
      `remaining relevant doc ${del.remainingRelevantId} should still be retrieved after sibling deletion`,
    );

    // 5. Deleting from tenant-alpha must NOT affect identical-content mirror in tenant-beta
    const mirrorAfter = lexicalIndex.search({
      text: del.queryText,
      language: del.language,
      collection: del.mirrorCollection,
      maxResults: 5,
      minScore: 0.01,
    });
    assert.equal(mirrorAfter[0]?.id, del.mirrorDocId, 'mirror doc in tenant-beta must remain intact');

    // 6. Second delete is an idempotent false; re-indexing an ID leaves no duplicate entries
    assert.equal(lexicalIndex.delete(del.targetDocId), false);
    assert.equal(crossIndex.delete(del.targetDocId), false);
    const updatedDoc = { ...targetDoc, language: 'es', collection: 'tenant-gamma' };
    lexicalIndex.add(toLunumRecord(targetDoc), { id: 'reindex-check', collection: 'tenant-alpha' });
    lexicalIndex.add(toLunumRecord(updatedDoc), { id: 'reindex-check', collection: 'tenant-gamma' });
    assert.deepEqual(
      lexicalIndex.search({ text: del.queryText, language: 'en', collection: 'tenant-alpha', minScore: 0.01 })
        .filter((r) => r.id === 'reindex-check'),
      [],
      're-indexed ID must not linger in old collection or language index',
    );
  });
});
