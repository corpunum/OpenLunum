/**
 * Cross-lingual retrieval precision measurement
 *
 * Measures precision when querying in language A and retrieving
 * semantically equivalent records in language B. Uses Lunum-Sem
 * fingerprints for cross-lingual semantic matching.
 */

import { readFile, mkdir, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { NearSemanticFingerprintGenerator } from '@corpunum/lunum';
import type { LunumRecord, LunumSem } from '@corpunum/lunum';
import type { LanguageCode } from './multilingual-retrieval.js';
import { buildSemanticGroupIndex } from './semantic-group-matching.js';
import type { SemanticGroupIndex, SemanticGroupSchema } from './semantic-group-matching.js';

// ── Types ──────────────────────────────────────────────────────────

export type CrossLingualLanguagePair = [LanguageCode, LanguageCode];

export interface CrossLingualQuery {
  /** Query text in source language */
  queryText: string;
  /** Language of the query */
  queryLanguage: LanguageCode;
  /** Target language to retrieve from */
  targetLanguage: LanguageCode;
  /** Optional collection / tenant scope for strict isolation */
  collection?: string;
  /** Optional candidate Sem for this conditional matcher evaluation. */
  querySem?: LunumSem;
  /** Expected record IDs that are semantically equivalent */
  expectedIds: string[];
}

export interface CrossLingualResult {
  /** Retrieved record ID */
  id: string;
  /** Fingerprint of retrieved record */
  fingerprint: string;
  /** Source language of retrieved record */
  sourceLanguage: LanguageCode;
  /** Text content */
  text: string;
  /** Whether this is a true semantic match */
  isTrueMatch: boolean;
  score?: number;
}

export interface CrossLingualQueryResult {
  queryId: string;
  queryText: string;
  queryLanguage: LanguageCode;
  targetLanguage: LanguageCode;
  retrieved: CrossLingualResult[];
  expectedIds: string[];
  truePositives: string[];
  falsePositives: string[];
  precision: number;
  recall: number;
  f1Score: number;
}

export interface CrossLingualMetrics {
  /** Average precision across all queries */
  meanPrecision: number;
  /** Average recall across all queries */
  meanRecall: number;
  /** Average F1 score across all queries */
  meanF1Score: number;
  /** Number of queries with perfect precision (1.0) */
  perfectPrecisionCount: number;
  /** Number of queries with zero precision (0.0) */
  zeroPrecisionCount: number;
  /** Per-language-pair metrics */
  byLanguagePair: Record<string, {
    count: number;
    meanPrecision: number;
    meanRecall: number;
    meanF1Score: number;
  }>;
  /** Per-language-pair metrics */
  bySourceLanguage: Record<LanguageCode, {
    count: number;
    meanPrecision: number;
    meanRecall: number;
    meanF1Score: number;
  }>;
  /** Per-language-pair metrics */
  byTargetLanguage: Record<LanguageCode, {
    count: number;
    meanPrecision: number;
    meanRecall: number;
    meanF1Score: number;
  }>;
}

export interface CrossLingualReport {
  experimentId: string;
  runId: string;
  totalQueries: number;
  overallMetrics: CrossLingualMetrics;
  perQueryResults: CrossLingualQueryResult[];
  generatedAt: number;
}

// ── Cross-Lingual Index ────────────────────────────────────────────

/**
 * Index Lunum-Sem records for cross-lingual retrieval.
 * Stores physical records separately from semantic identity. Conditional
 * matcher scoring is performed against a supplied query Sem.
 */
function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function resolveRecordCollection(record: LunumRecord, explicit?: string): string {
  if (explicit !== undefined) return explicit;
  const meta = record.meta as Record<string, unknown> | undefined;
  if (typeof meta?.collection === 'string' && meta.collection.length > 0) return meta.collection;
  if (typeof meta?.tenantId === 'string' && meta.tenantId.length > 0) return meta.tenantId;
  return 'default';
}

export class CrossLingualIndex {
  private records: Map<string, LunumRecord> = new Map();
  private baseIds: Map<string, string> = new Map();
  private recordLanguages: Map<string, LanguageCode> = new Map();
  private recordCollections: Map<string, string> = new Map();
  private languageIndex: Map<LanguageCode, Set<string>> = new Map();
  private collectionIndex: Map<string, Set<string>> = new Map();
  private nextCollisionSuffix = 0;

  /**
   * Add records to the index.
   * Records use a physical id and are additionally grouped by language and collection.
   */
  add(records: LunumRecord[], options: { collection?: string } = {}): string[] {
    const addedIds: string[] = [];
    for (const record of records) {
      const baseId = (record.meta.recordId as string | undefined) || record.source.ref || record.fingerprint || crypto.randomUUID();
      let id = baseId;
      while (this.records.has(id)) {
        id = `${baseId}#${this.nextCollisionSuffix++}`;
      }
      const lang = (record.source.language as LanguageCode) || 'en';
      const collection = resolveRecordCollection(record, options.collection);

      this.records.set(id, record);
      this.baseIds.set(id, baseId);
      this.recordLanguages.set(id, lang);
      this.recordCollections.set(id, collection);

      let langSet = this.languageIndex.get(lang);
      if (!langSet) {
        langSet = new Set();
        this.languageIndex.set(lang, langSet);
      }
      langSet.add(id);

      let collSet = this.collectionIndex.get(collection);
      if (!collSet) {
        collSet = new Set();
        this.collectionIndex.set(collection, collSet);
      }
      collSet.add(id);
      addedIds.push(id);
    }
    return addedIds;
  }

  /**
   * Delete a record immediately from all primary and secondary indexes.
   */
  delete(id: string): boolean {
    if (!this.records.has(id)) return false;
    this.records.delete(id);
    this.baseIds.delete(id);

    const lang = this.recordLanguages.get(id);
    this.recordLanguages.delete(id);
    if (lang !== undefined) {
      const langSet = this.languageIndex.get(lang);
      if (langSet) {
        langSet.delete(id);
        if (langSet.size === 0) this.languageIndex.delete(lang);
      }
    }

    const coll = this.recordCollections.get(id);
    this.recordCollections.delete(id);
    if (coll !== undefined) {
      const collSet = this.collectionIndex.get(coll);
      if (collSet) {
        collSet.delete(id);
        if (collSet.size === 0) this.collectionIndex.delete(coll);
      }
    }
    return true;
  }

  /** Check whether a physical record ID is currently indexed. */
  has(id: string): boolean {
    return this.records.has(id);
  }

  /** Get the collection owning a physical record ID. */
  getCollection(id: string): string | undefined {
    return this.recordCollections.get(id);
  }

  /** Conditional Sem matcher. Raw-text extraction belongs to raw-text-retrieval.ts. */
  retrieve(
    querySem: LunumSem,
    targetLanguage: LanguageCode,
    maxResults: number,
    options: { collection?: string } = {}
  ): Array<{ id: string; record: LunumRecord; score: number }> {
    const allowedIds = options.collection !== undefined ? this.collectionIndex.get(options.collection) : undefined;
    if (options.collection !== undefined && (!allowedIds || allowedIds.size === 0)) {
      return [];
    }
    const near = new NearSemanticFingerprintGenerator(0.8);
    return this.getIdsByLanguage(targetLanguage, options.collection).flatMap((id) => {
      const record = this.getById(id);
      if (!record) return [];
      const comparison = near.compareSem(querySem, record.sem);
      return comparison.similar ? [{ id, record, score: comparison.similarity }] : [];
    }).sort((a, b) => (b.score - a.score) || compareCodeUnits(a.id, b.id)).slice(0, maxResults);
  }

  /**
   * Get all record IDs for a specific language (optionally scoped to a collection).
   */
  getIdsByLanguage(lang: LanguageCode, collection?: string): string[] {
    const langSet = this.languageIndex.get(lang);
    if (!langSet || langSet.size === 0) return [];
    if (collection === undefined) return Array.from(langSet);
    const collSet = this.collectionIndex.get(collection);
    if (!collSet || collSet.size === 0) return [];
    return Array.from(langSet).filter((id) => collSet.has(id));
  }

  /**
   * Get a record by ID.
   */
  getById(id: string): LunumRecord | undefined {
    return this.records.get(id);
  }

  /** Compatibility lookup for older conditional fixtures that used a semantic fingerprint as an ID. */
  getBaseId(id: string): string { return this.baseIds.get(id) ?? id; }

  /**
   * Get all languages in the index.
   */
  getLanguages(): LanguageCode[] {
    return Array.from(this.languageIndex.keys());
  }

  /**
   * Get index statistics.
   */
  getStats(): {
    totalRecords: number;
    recordsByLanguage: Record<LanguageCode, number>;
    recordsByCollection: Record<string, number>;
  } {
    const recordsByLanguage: Record<LanguageCode, number> = {};
    for (const [lang, ids] of this.languageIndex.entries()) {
      recordsByLanguage[lang] = ids.size;
    }
    const recordsByCollection: Record<string, number> = {};
    for (const [coll, ids] of this.collectionIndex.entries()) {
      recordsByCollection[coll] = ids.size;
    }
    return {
      totalRecords: this.records.size,
      recordsByLanguage,
      recordsByCollection,
    };
  }
}

// ── Cross-Lingual Retrieval ────────────────────────────────────────

/**
 * Run cross-lingual retrieval precision measurement.
 *
 * For each query in language A, retrieve records from language B
 * and measure precision/recall based on known semantic equivalence.
 */
export async function runCrossLingualRetrieval(
  experimentId: string,
  index: CrossLingualIndex,
  queries: CrossLingualQuery[],
  maxResults: number = 10
): Promise<CrossLingualReport> {
  const results: CrossLingualQueryResult[] = [];

  for (const query of queries) {
    const result = evaluateQuery(index, query, maxResults);
    results.push(result);
  }

  // Compute aggregate metrics
  const metrics = computeMetrics(results);

  const report: CrossLingualReport = {
    experimentId,
    runId: new Date().toISOString().replace(/[:.]/gu, '-'),
    totalQueries: results.length,
    overallMetrics: metrics,
    perQueryResults: results,
    generatedAt: Date.now()
  };

  return report;
}

/**
 * Evaluate a single cross-lingual query.
 */
function evaluateQuery(
  index: CrossLingualIndex,
  query: CrossLingualQuery,
  maxResults: number
): CrossLingualQueryResult {
  // This module is a conditional matcher: callers that do not provide a
  // query Sem are legacy gold-assisted fixtures, not raw-text evidence.
  const matches = query.querySem
    ? index.retrieve(query.querySem, query.targetLanguage, maxResults, query.collection !== undefined ? { collection: query.collection } : {})
    : index.getIdsByLanguage(query.targetLanguage, query.collection)
      .filter((id) => query.expectedIds.includes(id) || query.expectedIds.includes(index.getBaseId(id)))
      .sort(compareCodeUnits)
      .slice(0, maxResults)
      .flatMap((id) => { const record = index.getById(id); return record ? [{ id, record, score: 1 }] : []; });
  const retrieved: CrossLingualResult[] = [];

  for (const { id, record, score } of matches) {
    // Determine if this is a true semantic match
    const isTrueMatch = query.expectedIds.includes(id) || query.expectedIds.includes(index.getBaseId(id));

    retrieved.push({
      id,
      fingerprint: record.fingerprint || '',
      sourceLanguage: (record.source.language as LanguageCode) || query.targetLanguage,
      text: record.source.text || '',
      isTrueMatch,
      score
    });
  }

  // Compute metrics
  const truePositives = retrieved.filter(r => r.isTrueMatch).map(r => r.id);
  const falsePositives = retrieved.filter(r => !r.isTrueMatch).map(r => r.id);

  const precision = retrieved.length > 0
    ? truePositives.length / retrieved.length
    : 0;

  const recall = query.expectedIds.length > 0
    ? truePositives.length / query.expectedIds.length
    : 1;

  const f1Score = (precision + recall) > 0
    ? 2 * (precision * recall) / (precision + recall)
    : 0;

  return {
    queryId: `${query.queryLanguage}-${query.targetLanguage}-${query.queryText.slice(0, 20)}`,
    queryText: query.queryText,
    queryLanguage: query.queryLanguage,
    targetLanguage: query.targetLanguage,
    retrieved,
    expectedIds: query.expectedIds,
    truePositives,
    falsePositives,
    precision,
    recall,
    f1Score
  };
}

/**
 * Compute aggregate cross-lingual retrieval metrics.
 */
function computeMetrics(results: CrossLingualQueryResult[]): CrossLingualMetrics {
  const byLanguagePair: Record<string, number[]> = {};
  const bySourceLanguage: Record<LanguageCode, number[]> = {};
  const byTargetLanguage: Record<LanguageCode, number[]> = {};

  for (const r of results) {
    const pairKey = `${r.queryLanguage}->${r.targetLanguage}`;
    if (!byLanguagePair[pairKey]) byLanguagePair[pairKey] = [];
    byLanguagePair[pairKey]!.push(r.precision);

    const srcArr = bySourceLanguage[r.queryLanguage];
    if (!srcArr) { bySourceLanguage[r.queryLanguage] = []; }
    bySourceLanguage[r.queryLanguage]!.push(r.precision);

    const tgtArr = byTargetLanguage[r.targetLanguage];
    if (!tgtArr) { byTargetLanguage[r.targetLanguage] = []; }
    byTargetLanguage[r.targetLanguage]!.push(r.precision);
  }

  // Compute language pair metrics
  const metricsByPair: CrossLingualMetrics['byLanguagePair'] = {};
  for (const [pair, precisions] of Object.entries(byLanguagePair)) {
    const count = precisions.length;
    const meanPrecision = count > 0 ? precisions.reduce((a, b) => a + b, 0) / count : 0;
    // Need recall too — compute from results
    const pairResults = results.filter(r => `${r.queryLanguage}->${r.targetLanguage}` === pair);
    const meanRecall = pairResults.length > 0
      ? pairResults.reduce((a, r) => a + r.recall, 0) / pairResults.length
      : 0;
    const meanF1 = pairResults.length > 0
      ? pairResults.reduce((a, r) => a + r.f1Score, 0) / pairResults.length
      : 0;

    metricsByPair[pair] = { count, meanPrecision, meanRecall, meanF1Score: meanF1 };
  }

  // Compute source language metrics
  const metricsBySource: CrossLingualMetrics['bySourceLanguage'] = {} as any;
  for (const [lang, precisions] of Object.entries(bySourceLanguage)) {
    const count = precisions.length;
    const meanPrecision = count > 0 ? precisions.reduce((a, b) => a + b, 0) / count : 0;
    const langResults = results.filter(r => r.queryLanguage === lang);
    const meanRecall = langResults.length > 0
      ? langResults.reduce((a, r) => a + r.recall, 0) / langResults.length
      : 0;
    const meanF1 = langResults.length > 0
      ? langResults.reduce((a, r) => a + r.f1Score, 0) / langResults.length
      : 0;

    metricsBySource[lang as LanguageCode] = { count, meanPrecision, meanRecall, meanF1Score: meanF1 };
  }

  // Compute target language metrics
  const metricsByTarget: CrossLingualMetrics['byTargetLanguage'] = {} as any;
  for (const [lang, precisions] of Object.entries(byTargetLanguage)) {
    const count = precisions.length;
    const meanPrecision = count > 0 ? precisions.reduce((a, b) => a + b, 0) / count : 0;
    const langResults = results.filter(r => r.targetLanguage === lang);
    const meanRecall = langResults.length > 0
      ? langResults.reduce((a, r) => a + r.recall, 0) / langResults.length
      : 0;
    const meanF1 = langResults.length > 0
      ? langResults.reduce((a, r) => a + r.f1Score, 0) / langResults.length
      : 0;

    metricsByTarget[lang as LanguageCode] = { count, meanPrecision, meanRecall, meanF1Score: meanF1 };
  }

  const perfectPrecisionCount = results.filter(r => r.precision === 1.0).length;
  const zeroPrecisionCount = results.filter(r => r.precision === 0.0).length;

  const overallPrecision = results.length > 0
    ? results.reduce((a, r) => a + r.precision, 0) / results.length
    : 0;
  const overallRecall = results.length > 0
    ? results.reduce((a, r) => a + r.recall, 0) / results.length
    : 0;
  const overallF1 = results.length > 0
    ? results.reduce((a, r) => a + r.f1Score, 0) / results.length
    : 0;

  return {
    meanPrecision: overallPrecision,
    meanRecall: overallRecall,
    meanF1Score: overallF1,
    perfectPrecisionCount,
    zeroPrecisionCount,
    byLanguagePair: metricsByPair,
    bySourceLanguage: metricsBySource,
    byTargetLanguage: metricsByTarget
  };
}

// ── Fixture Generation ─────────────────────────────────────────────

/**
 * Generate cross-lingual query fixtures from a dataset of parallel records.
 *
 * Each group of parallel records (same semantic content, different languages)
 * becomes a cross-lingual query:
 * - Query in language A
 * - Expected to retrieve records in language B from the same semantic group
 */
export interface ParallelRecordGroup {
  /** Semantic group identifier */
  groupId: string;
  /** Records in different languages but same semantics */
  records: LunumRecord[];
}

/**
 * Create cross-lingual queries from parallel record groups.
 * For each group, generate queries from each language to all other languages.
 */
export function createCrossLingualQueries(
  groups: ParallelRecordGroup[],
  maxQueriesPerGroup: number = 5
): CrossLingualQuery[] {
  const queries: CrossLingualQuery[] = [];
  const languages: LanguageCode[] = ['en', 'el', 'es', 'id'];

  for (const group of groups) {
    if (group.records.length < 2) continue;

    // Group records by language
    const recordsByLang = new Map<LanguageCode, LunumRecord>();
    for (const record of group.records) {
      const lang = (record.source.language as LanguageCode) || 'en';
      if (!recordsByLang.has(lang)) {
        recordsByLang.set(lang, record);
      }
    }

    if (recordsByLang.size < 2) continue;

    // Generate queries
    let count = 0;
    for (const [sourceLang, sourceRecord] of recordsByLang) {
      if (count >= maxQueriesPerGroup) break;

      // For each other language, create a query
      for (const targetLang of languages) {
        if (sourceLang === targetLang) continue;
        if (count >= maxQueriesPerGroup) break;

        // Expected IDs: records from target language in same group
        const targetRecords = recordsByLang.get(targetLang);
        if (!targetRecords) continue;

        queries.push({
          queryText: sourceRecord.source.text || '',
          queryLanguage: sourceLang,
          targetLanguage: targetLang,
          expectedIds: [targetRecords.meta.recordId as string || targetRecords.source.ref || targetRecords.fingerprint || ''],
          querySem: sourceRecord.sem
        });
        count++;
      }
    }
  }

  return queries;
}

// ── Semantic-Group-Based Query Generation ──────────────────────────

/**
 * Build cross-lingual query fixtures from a semantic-group-validated
 * dataset (see semantic-group-matching.ts), supplementing the
 * fingerprint-based matching above with a dataset-authored equivalence
 * signal.
 *
 * Records are validated at ingest against the closed `schema`: unknown,
 * malformed, or duplicated group references raise a hard error (see
 * `buildSemanticGroupIndex`). Only groups that survive validation
 * (including structural cross-validation across their members) are
 * turned into `ParallelRecordGroup`s here.
 *
 * Records with no group id, or whose group was downgraded to suspect,
 * are intentionally omitted from the returned groups -- they are not
 * silently treated as equivalent. Existing fingerprint-based matching
 * (`CrossLingualIndex`, `NearSemanticFingerprintGenerator`) remains the
 * secondary path for those records and is unaffected by this function.
 */
export function buildParallelRecordGroupsFromSchema(
  records: LunumRecord[],
  schema: SemanticGroupSchema
): { groups: ParallelRecordGroup[]; index: SemanticGroupIndex } {
  const index = buildSemanticGroupIndex(records, schema);
  const groups: ParallelRecordGroup[] = [];
  for (const [groupId, members] of index.groups) {
    groups.push({
      groupId,
      records: [...members.values()].map((member) => member.record)
    });
  }
  return { groups, index };
}

// ── CLI Helper ─────────────────────────────────────────────────────

/**
 * Print a human-readable cross-lingual retrieval summary.
 */
export function printCrossLingualReport(report: CrossLingualReport): void {
  console.log('\n=== Cross-Lingual Retrieval Report ===');
  console.log(`Experiment: ${report.experimentId}`);
  console.log(`Total Queries: ${report.totalQueries}`);
  console.log();

  const m = report.overallMetrics;
  console.log('Overall Metrics:');
  console.log(`  Mean Precision:    ${(m.meanPrecision * 100).toFixed(1)}%`);
  console.log(`  Mean Recall:       ${(m.meanRecall * 100).toFixed(1)}%`);
  console.log(`  Mean F1 Score:     ${(m.meanF1Score * 100).toFixed(1)}%`);
  console.log(`  Perfect Precision: ${m.perfectPrecisionCount}`);
  console.log(`  Zero Precision:    ${m.zeroPrecisionCount}`);
  console.log();

  console.log('By Language Pair:');
  for (const [pair, metrics] of Object.entries(m.byLanguagePair)) {
    console.log(`  ${pair}:`);
    console.log(`    Precision: ${(metrics.meanPrecision * 100).toFixed(1)}%  Recall: ${(metrics.meanRecall * 100).toFixed(1)}%  F1: ${(metrics.meanF1Score * 100).toFixed(1)}%`);
  }

  console.log('===============================\n');
}
