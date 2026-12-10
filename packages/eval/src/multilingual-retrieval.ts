/**
 * Multilingual retrieval and false-equivalence detection
 * 
 * This module provides functionality for cross-language semantic retrieval
 * and detection of false-equivalent matches between different languages.
 */

import type { LunumRecord } from '@corpunum/lunum';

// ── Language Codes ──────────────────────────────────────────────────

export type LanguageCode = 'en' | 'el' | 'es' | 'id' | string;

export const SUPPORTED_LANGUAGES: Set<LanguageCode> = new Set([
  'en', // English
  'el', // Greek
  'es', // Spanish
  'id'  // Indonesian
]);

// ── Retrieval Result ────────────────────────────────────────────────

export interface RetrievalResult {
  /** Record ID or fingerprint */
  id: string;
  /** Semantic content */
  record: LunumRecord;
  /** Relevance score (0-1) */
  score: number;
  /** Source language */
  sourceLanguage: LanguageCode;
  /** Collection / tenant scope owning this record */
  collection?: string;
  /** Whether this is a true match or potential false-equivalence */
  isTrueMatch: boolean;
  /** False-equivalence confidence if applicable */
  falseEquivalenceConfidence?: number | undefined;
}

export interface AddRecordOptions {
  /** Explicit physical record ID (defaults to meta.recordId, fingerprint, or UUID) */
  id?: string;
  /** Collection / tenant scope for isolation (defaults to meta.collection, meta.tenantId, or 'default') */
  collection?: string;
}

export interface RetrievalQuery {
  /** Search text */
  text: string;
  /** Query language */
  language: LanguageCode;
  /** Optional collection / tenant scope; when set, results are strictly isolated to this collection */
  collection?: string;
  /** Maximum results to return */
  maxResults?: number;
  /** Minimum score threshold */
  minScore?: number;
  /** Whether to include potential false-equivalences */
  includeFalseEquivalences?: boolean;
}

// ── False Equivalence ───────────────────────────────────────────────

export interface FalseEquivalence {
  /** The two records that appear equivalent but aren't */
  record1Id: string;
  record2Id: string;
  /** Confidence that this is a false equivalence */
  confidence: number;
  /** Reason for the false equivalence */
  reason: string;
  /** Languages involved */
  languages: [LanguageCode, LanguageCode];
}

// ── Multilingual Retrieval Index ────────────────────────────────────

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeAndTokenize(text: string): { normalized: string; tokens: string[]; tokenSet: Set<string> } {
  const normalized = String(text ?? '').normalize('NFKC').toLocaleLowerCase('und').trim();
  const tokens = normalized.match(/[\p{L}\p{N}_-]+/gu) ?? [];
  return { normalized, tokens, tokenSet: new Set(tokens) };
}

function resolveCollection(record: LunumRecord, explicit?: string): string {
  if (explicit !== undefined) return explicit;
  const meta = record.meta as Record<string, unknown> | undefined;
  if (typeof meta?.collection === 'string' && meta.collection.length > 0) return meta.collection;
  if (typeof meta?.tenantId === 'string' && meta.tenantId.length > 0) return meta.tenantId;
  return 'default';
}

export class MultilingualRetrievalIndex {
  private records: Map<string, LunumRecord>;
  private recordLanguages: Map<string, LanguageCode>;
  private recordCollections: Map<string, string>;
  private languageIndex: Map<LanguageCode, Set<string>>;
  private collectionIndex: Map<string, Set<string>>;
  private equivalenceCache: Map<string, FalseEquivalence[]>;
  private searchCache: Map<string, RetrievalResult[]>;

  constructor() {
    this.records = new Map();
    this.recordLanguages = new Map();
    this.recordCollections = new Map();
    this.languageIndex = new Map();
    this.collectionIndex = new Map();
    this.equivalenceCache = new Map();
    this.searchCache = new Map();
  }

  /**
   * Add a record to the index. Returns the assigned physical record ID.
   * Re-adding an existing ID cleanly replaces its previous language/collection
   * index entries and invalidates all caches.
   */
  add(record: LunumRecord, options: AddRecordOptions = {}): string {
    const metaId = typeof record.meta?.recordId === 'string' && record.meta.recordId.length > 0
      ? record.meta.recordId
      : undefined;
    const id = options.id || metaId || record.fingerprint || crypto.randomUUID();
    const language = record.source.language || 'en';
    const collection = resolveCollection(record, options.collection);

    // Remove previous index memberships if overwriting an existing ID
    if (this.records.has(id)) {
      this.removeFromSecondaryIndexes(id);
    }

    this.records.set(id, record);
    this.recordLanguages.set(id, language);
    this.recordCollections.set(id, collection);

    let langIds = this.languageIndex.get(language);
    if (!langIds) {
      langIds = new Set();
      this.languageIndex.set(language, langIds);
    }
    langIds.add(id);

    let collIds = this.collectionIndex.get(collection);
    if (!collIds) {
      collIds = new Set();
      this.collectionIndex.set(collection, collIds);
    }
    collIds.add(id);

    // Invalidate all caches immediately on mutation
    this.equivalenceCache.clear();
    this.searchCache.clear();
    return id;
  }

  /**
   * Delete a record from the index by ID.
   * Immediately removes it from all secondary indexes and invalidates all caches.
   */
  delete(id: string): boolean {
    if (!this.records.has(id)) return false;
    this.removeFromSecondaryIndexes(id);
    this.records.delete(id);
    this.recordLanguages.delete(id);
    this.recordCollections.delete(id);
    this.equivalenceCache.clear();
    this.searchCache.clear();
    return true;
  }

  /** Check whether a record ID is currently indexed. */
  has(id: string): boolean {
    return this.records.has(id);
  }

  private removeFromSecondaryIndexes(id: string): void {
    const prevLang = this.recordLanguages.get(id);
    if (prevLang !== undefined) {
      const langIds = this.languageIndex.get(prevLang);
      if (langIds) {
        langIds.delete(id);
        if (langIds.size === 0) this.languageIndex.delete(prevLang);
      }
    }
    const prevColl = this.recordCollections.get(id);
    if (prevColl !== undefined) {
      const collIds = this.collectionIndex.get(prevColl);
      if (collIds) {
        collIds.delete(id);
        if (collIds.size === 0) this.collectionIndex.delete(prevColl);
      }
    }
  }

  /**
   * Search for records matching the query.
   * Enforces strict collection isolation when `query.collection` is provided,
   * and deterministic tie-breaking (score descending, canonical ID ascending).
   */
  search(query: RetrievalQuery): RetrievalResult[] {
    const maxResults = query.maxResults ?? 10;
    const minScore = query.minScore ?? 0.0;
    const includeFalseEquivalences = query.includeFalseEquivalences ?? false;
    const collection = query.collection;

    const cacheKey = JSON.stringify([
      query.text,
      query.language,
      collection ?? null,
      maxResults,
      minScore,
      includeFalseEquivalences,
    ]);
    const cached = this.searchCache.get(cacheKey);
    if (cached) {
      return cached.map((item) => ({ ...item }));
    }

    // Fail-closed collection isolation: unknown collection returns no hits
    const allowedIds = collection !== undefined ? this.collectionIndex.get(collection) : undefined;
    if (collection !== undefined && (!allowedIds || allowedIds.size === 0)) {
      this.searchCache.set(cacheKey, []);
      return [];
    }

    const results: RetrievalResult[] = [];

    // Search in the same language first
    const sameLanguageResults = this.searchLanguage(query.text, query.language, allowedIds);
    for (const result of sameLanguageResults) {
      if (result.score >= minScore) {
        results.push(result);
      }
    }

    // Search in other languages if requested (still strictly scoped to allowedIds!)
    if (includeFalseEquivalences) {
      const otherLangs = [...this.languageIndex.keys()].filter((lang) => lang !== query.language).sort(compareIds);
      for (const lang of otherLangs) {
        const crossLanguageResults = this.searchLanguage(query.text, lang, allowedIds);
        for (const result of crossLanguageResults) {
          if (result.score >= minScore * 0.8) { // Lower threshold for cross-language
            // Check for false equivalence
            const falseEq = this.detectFalseEquivalence(
              query.language,
              lang,
              result.record
            );
            results.push({
              ...result,
              sourceLanguage: lang,
              isTrueMatch: !falseEq,
              falseEquivalenceConfidence: falseEq?.confidence
            });
          }
        }
      }
    }

    // Deterministic sort: highest score first, then canonical code-unit ID order
    results.sort((a, b) => (b.score - a.score) || compareIds(a.id, b.id));
    const sliced = results.slice(0, maxResults);
    this.searchCache.set(cacheKey, sliced);
    return sliced.map((item) => ({ ...item }));
  }

  /**
   * Search within a specific language (and optional allowed ID set for collection isolation).
   */
  private searchLanguage(text: string, language: LanguageCode, allowedIds?: ReadonlySet<string>): RetrievalResult[] {
    const results: RetrievalResult[] = [];
    const { tokens: rawQueryTokens } = normalizeAndTokenize(text);
    const queryTokens = [...new Set(rawQueryTokens)];

    const ids = this.languageIndex.get(language);
    if (!ids || ids.size === 0) return results;

    for (const id of ids) {
      if (allowedIds && !allowedIds.has(id)) continue;
      const record = this.records.get(id);
      if (!record) continue;

      const score = this.calculateRelevanceScore(queryTokens, record.source.text);

      const recordCollection = this.recordCollections.get(id);
      results.push({
        id,
        record,
        score,
        sourceLanguage: language,
        ...(recordCollection !== undefined ? { collection: recordCollection } : {}),
        isTrueMatch: true
      });
    }

    return results;
  }

  /**
   * Calculate relevance score based on normalized Unicode token overlap
   * (with partial credit for long-token substring matches such as inflections).
   */
  private calculateRelevanceScore(queryTokens: string[], text: string): number {
    if (queryTokens.length === 0) return 0;

    const { normalized, tokenSet } = normalizeAndTokenize(text);
    let weightedMatches = 0;
    for (const token of queryTokens) {
      if (tokenSet.has(token)) {
        weightedMatches += 1;
      } else if (token.length >= 4 && normalized.includes(token)) {
        weightedMatches += 0.5;
      }
    }

    return weightedMatches / queryTokens.length;
  }

  /**
   * Detect potential false equivalences between languages
   */
  detectFalseEquivalence(
    lang1: LanguageCode,
    lang2: LanguageCode,
    record: LunumRecord
  ): FalseEquivalence | null {
    const cacheKey = `${lang1}-${lang2}-${record.fingerprint}`;
    const cached = this.equivalenceCache.get(cacheKey);
    if (cached) {
      return cached.find(eq => eq.record1Id === record.fingerprint) ?? null;
    }

    // Simple heuristic: if the records have different semantics but similar surface text
    const reasons: string[] = [];
    let confidence = 0;

    // Check for different predicates
    const sem = record.sem as unknown as { clauses?: Array<{ predicate?: string }> };
    const predicates = sem?.clauses?.map(c => c.predicate) ?? [];
    
    if (predicates.length === 0) {
      confidence = 0.3;
      reasons.push('no_predicates');
    }

    if (reasons.length > 0) {
      const eq: FalseEquivalence = {
        record1Id: record.fingerprint || '',
        record2Id: '', // Would be compared against another record
        confidence,
        reason: reasons.join(', '),
        languages: [lang1, lang2]
      };
      
      if (!this.equivalenceCache.has(cacheKey)) {
        this.equivalenceCache.set(cacheKey, []);
      }
      this.equivalenceCache.get(cacheKey)!.push(eq);
      
      return eq;
    }

    return null;
  }

  /**
   * Get index statistics
   */
  getStats(): {
    totalRecords: number;
    recordsByLanguage: Record<LanguageCode, number>;
    recordsByCollection: Record<string, number>;
    equivalencePairs: number;
    cachedQueries: number;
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
      equivalencePairs: this.equivalenceCache.size,
      cachedQueries: this.searchCache.size,
    };
  }

  /**
   * Clear the index
   */
  clear(): void {
    this.records.clear();
    this.recordLanguages.clear();
    this.recordCollections.clear();
    this.languageIndex.clear();
    this.collectionIndex.clear();
    this.equivalenceCache.clear();
    this.searchCache.clear();
  }
}

// ── Export ──────────────────────────────────────────────────────────

export const multilingualRetrievalExports = [
  MultilingualRetrievalIndex,
  SUPPORTED_LANGUAGES
] as const;