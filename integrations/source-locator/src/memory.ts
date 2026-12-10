/**
 * In-process source locator over a fixed set of documents. Deterministic and
 * offline: for tests, fixtures and small corpora (a session, a wiki page set).
 * Large corpora belong in an indexed backend such as unumsearch.
 */
import { distinctReferences, extractReferences } from './references.js';
import { TrigramIndex } from './trigram.js';
import type {
  ExistsResult, LocatedSpan, NearDuplicateCandidate, NearDuplicateOptions, ReferenceKind, SourceLocation, SourceLocator,
} from './types.js';

export interface MemoryDocument {
  /** File path or record id; must be unique. */
  id: string;
  text: string;
  /** Optional collection / tenant scope for strict isolation (default: 'default'). */
  collection?: string;
}

export interface MemoryLookupOptions {
  /** Optional collection / tenant scope; when set, queries never match documents from other collections. */
  collection?: string;
}

interface IndexedMemoryDocument {
  id: string;
  text: string;
  collection: string;
  lines: string[];
  lineKeys: string[];
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export class InMemoryLocator implements SourceLocator {
  readonly name = 'memory';
  private readonly docs = new Map<string, IndexedMemoryDocument>();
  private readonly lineIndex = new TrigramIndex<{ id: string; line: number; text: string; collection: string }>();
  private readonly existsCache = new Map<string, ExistsResult>();

  constructor(documents: readonly MemoryDocument[], private readonly maxLocations = 3) {
    for (const d of documents) {
      this.add(d);
    }
  }

  /** Add a document to the in-memory index and invalidate cached lookups. */
  add(d: MemoryDocument): void {
    if (this.docs.has(d.id)) throw new Error(`duplicate document id: ${d.id}`);
    const collection = d.collection ?? 'default';
    const lines = String(d.text ?? '').split('\n');
    const lineKeys: string[] = [];
    lines.forEach((text, i) => {
      if (text.trim().length >= 3) {
        const key = `${d.id}:${i + 1}`;
        lineKeys.push(key);
        this.lineIndex.add(key, text, { id: d.id, line: i + 1, text, collection });
      }
    });
    this.docs.set(d.id, { id: d.id, text: d.text, collection, lines, lineKeys });
    this.existsCache.clear();
  }

  /** Immediately delete a document from both primary storage, trigram postings, and lookup cache. */
  delete(id: string): boolean {
    const doc = this.docs.get(id);
    if (!doc) return false;
    this.docs.delete(id);
    for (const key of doc.lineKeys) {
      this.lineIndex.delete(key);
    }
    this.existsCache.clear();
    return true;
  }

  /** Check whether a document ID is currently indexed. */
  has(id: string): boolean {
    return this.docs.has(id);
  }

  private orderedDocs(collection?: string): IndexedMemoryDocument[] {
    const out: IndexedMemoryDocument[] = [];
    for (const d of this.docs.values()) {
      if (collection !== undefined && d.collection !== collection) continue;
      out.push(d);
    }
    out.sort((a, b) => compareLex(a.id, b.id));
    return out;
  }

  private find(needle: string, collection?: string): SourceLocation[] {
    const out: SourceLocation[] = [];
    for (const d of this.orderedDocs(collection)) {
      for (let i = 0; i < d.lines.length && out.length < this.maxLocations; i += 1) {
        if (d.lines[i]!.includes(needle)) out.push({ file: d.id, line: i + 1, text: d.lines[i]! });
      }
      if (out.length >= this.maxLocations) break;
    }
    return out;
  }

  async exists(literal: string, kind: ReferenceKind = 'identifier', options: MemoryLookupOptions = {}): Promise<ExistsResult> {
    const value = String(literal ?? '').trim();
    if (!value) return { status: 'unavailable', locations: [], evidence: ['empty'] };
    const cacheKey = JSON.stringify([kind, value, options.collection ?? null]);
    const cached = this.existsCache.get(cacheKey);
    if (cached) {
      return {
        status: cached.status,
        locations: cached.locations.map((loc) => ({ ...loc })),
        evidence: [...cached.evidence],
      };
    }

    let result: ExistsResult;
    if (kind === 'path' || kind === 'file') {
      const rel = value.replace(/^(?:~|\.\.?)?\/+/u, '').replace(/\/+$/u, '');
      const byName = this.orderedDocs(options.collection).filter(
        (d) => d.id === value || d.id.endsWith(`/${rel}`) || d.id === rel || d.id.includes(`/${rel}/`)
      );
      if (byName.length) {
        result = { status: 'found', locations: byName.slice(0, this.maxLocations).map((d) => ({ file: d.id, line: null })), evidence: ['filename'] };
        this.existsCache.set(cacheKey, result);
        return { status: result.status, locations: result.locations.map((loc) => ({ ...loc })), evidence: [...result.evidence] };
      }
    }
    const locations = this.find(value, options.collection);
    result = locations.length ? { status: 'found', locations, evidence: ['literal'] } : { status: 'not_found', locations: [], evidence: ['literal'] };
    this.existsCache.set(cacheKey, result);
    return { status: result.status, locations: result.locations.map((loc) => ({ ...loc })), evidence: [...result.evidence] };
  }

  async locate(text: string, options: MemoryLookupOptions = {}): Promise<LocatedSpan[]> {
    const refs = extractReferences(text);
    const results = new Map<string, ExistsResult>();
    for (const ref of distinctReferences(refs)) results.set(`${ref.kind}\u0000${ref.text}`, await this.exists(ref.text, ref.kind, options));
    return refs
      .map((ref) => ({ ref, r: results.get(`${ref.kind}\u0000${ref.text}`)! }))
      .filter(({ r }) => r.status === 'found')
      .map(({ ref, r }) => ({ start: ref.start, end: ref.end, text: ref.text, kind: ref.kind, locations: r.locations }));
  }

  async nearDuplicates(text: string, options: NearDuplicateOptions = {}): Promise<NearDuplicateCandidate[]> {
    const collection = options.collection;
    return this.lineIndex
      .candidates(text, {
        minSimilarity: options.minSimilarity ?? 0.5,
        limit: options.limit ?? 10,
        ...(collection !== undefined ? { exclude: (_id, value) => value.collection !== collection } : {}),
      })
      .map((c) => ({ source: c.value.id, line: c.value.line, text: c.value.text, similarity: c.similarity }));
  }
}
