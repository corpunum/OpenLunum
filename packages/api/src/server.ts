/**
 * HTTP API Reference Server for Lunum
 *
 * Provides REST endpoints for Lunum semantic content operations:
 * parse, realize, render, retrieve, and health checks.
 *
 * Follows Lunum adoption patterns: pinned dependency,
 * preserves natural content, uses shadow mode for testing.
 */

import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRecord, deriveLunumSidecar, compileLunumShadowContext } from '@corpunum/lunum';
import type { LunumRecord, LunumSem } from '@corpunum/lunum';
import { randomUUID } from 'node:crypto';
import type {
  ApiServerOptions,
  ParseRequest,
  ParseResponse,
  RealizeRequest,
  RealizeResponse,
  RenderRequest,
  RenderResponse,
  RetrieveRequest,
  RetrieveResponse,
  HealthResponse,
  HealthStatus,
  DependencyCheck,
  ReadyResponse,
  ReadinessState,
  ReadyDetail,
  ErrorResponse,
  RoutesResponse
} from './types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Default OpenAPI Spec ───────────────────────────────────────────

function loadOpenApiSpec(): Record<string, unknown> {
  try {
    const specPath = join(__dirname, '..', 'openapi.json');
    return JSON.parse(readFileSync(specPath, 'utf-8'));
  } catch {
    return {
      openapi: '3.1.0',
      info: { title: 'Lunum API', version: '0.2.0', description: 'HTTP API reference server for Lunum semantic content' },
      paths: {},
      components: { schemas: {} }
    };
  }
}

export const DEFAULT_MAX_BODY_BYTES = 3 * 1024 * 1024; // 3 MiB

export class PayloadTooLargeError extends Error {
  readonly maxBytes: number;
  constructor(maxBytes: number) {
    super(`Request body exceeds limit of ${maxBytes} bytes`);
    this.name = 'PayloadTooLargeError';
    this.maxBytes = maxBytes;
  }
}

function compileRouteRegex(routePath: string): RegExp {
  const escaped = routePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = escaped.replace(/:(\w+)/g, '(?<$1>[^/]+)');
  return new RegExp(`^${pattern}$`);
}

// ── API Server ─────────────────────────────────────────────────────

export class LunumApiServer {
  private options: Required<ApiServerOptions>;
  private server: ReturnType<typeof createServer>;
  private startTime: number;
  private openApiSpec: Record<string, unknown>;
  private _routes: Array<{ method: string; path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }>;
  private _dependencies: DependencyCheck[];
  private _readyDetails: ReadyDetail[];

  constructor(options: ApiServerOptions = {}) {
    this.options = {
      host: options.host ?? '0.0.0.0',
      port: options.port ?? 3000,
      prefix: options.prefix ?? '/api/v1',
      logging: options.logging ?? false,
      cors: options.cors ?? true,
      maxBodyBytes: options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
    };
    this.startTime = Date.now();
    this.openApiSpec = loadOpenApiSpec();
    this._routes = [];
    this._dependencies = this._initDefaultDependencies();
    this._readyDetails = this._initDefaultReadyDetails();

    this.server = createServer((req, res) => {
      void this.handleRequest(req, res).catch(() => {
        if (!res.headersSent) {
          this.sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
        } else {
          res.end();
        }
      });
    });
  }

  /**
   * Register a route handler
   */
  addRoute(method: string, path: string, handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>): void {
    this._routes.push({ method: method.toUpperCase(), path, handler });
  }

  /** Public accessor for routes count */
  get routesCount(): number {
    return this._routes.length;
  }

  /** Public accessor for route definitions */
  get routeDefs(): Array<{ method: string; path: string }> {
    return this._routes.map(r => ({ method: r.method, path: r.path }));
  }

  /** Public accessor for dependency checks */
  get dependencies(): DependencyCheck[] {
    return this._dependencies;
  }

  /** Public accessor for readiness details */
  get readyDetails(): ReadyDetail[] {
    return this._readyDetails;
  }

  /**
   * Handle incoming HTTP request
   */
  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // CORS headers
    if (this.options.cors) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // Route matching
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    } catch {
      this.sendJson(res, 400, { code: 'BAD_REQUEST', message: 'Invalid request URL or Host header' });
      return;
    }
    const pathname = url.pathname;
    const normalizedPath = pathname.startsWith(this.options.prefix) ? pathname.slice(this.options.prefix.length) : pathname;

    for (const route of this._routes) {
      const match = normalizedPath.match(compileRouteRegex(route.path));
      if (match) {
        if (route.method !== (req.method ?? 'GET').toUpperCase()) {
          res.writeHead(405, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'METHOD_NOT_ALLOWED', message: `Expected ${route.method}, got ${req.method}` }));
          return;
        }
        try {
          await route.handler(req, res);
        } catch (err) {
          if (!res.headersSent) {
            if (err instanceof PayloadTooLargeError) {
              this.sendJson(res, 413, { code: 'PAYLOAD_TOO_LARGE', message: err.message });
            } else if (err instanceof SyntaxError) {
              this.sendJson(res, 400, { code: 'INVALID_JSON', message: 'Malformed JSON request body' });
            } else {
              this.sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
            }
          }
        }
        return;
      }
    }

    // Special: GET /openapi returns the OpenAPI spec
    if (req.method === 'GET' && normalizedPath === '/openapi') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(this.openApiSpec));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 'NOT_FOUND', message: `Route not found: ${req.method} ${pathname}` }));
  }

  /**
   * Send a JSON response
   */
  public sendJson(res: ServerResponse, status: number, data: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  }

  /**
   * Parse request body with a hard byte limit to prevent unbounded buffering.
   */
  public async readBody(req: IncomingMessage, maxBytes: number = this.options.maxBodyBytes): Promise<string> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        throw new PayloadTooLargeError(maxBytes);
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks, total).toString('utf-8');
  }

  /**
   * Get server info
   */
  getInfo() {
    return {
      host: this.options.host,
      port: this.options.port,
      prefix: this.options.prefix,
      uptime: Math.floor((Date.now() - this.startTime) / 1000),
      routes: this.routesCount
    };
  }

  /**
   * Set custom dependency checks for health endpoint.
   */
  setDependencies(deps: DependencyCheck[]): void {
    this._dependencies = deps;
  }

  /**
   * Set custom readiness details for the ready endpoint.
   */
  setReadyDetails(details: ReadyDetail[]): void {
    this._readyDetails = details;
  }

  /**
   * Compute aggregate health status from dependency checks.
   */
  _aggregateStatus(statuses: HealthStatus[]): HealthStatus {
    if (statuses.some(s => s === 'unhealthy')) return 'unhealthy';
    if (statuses.some(s => s === 'degraded')) return 'degraded';
    return 'ok';
  }

  /**
   * Compute overall readiness state from component readiness.
   */
  _aggregateReadiness(details: ReadyDetail[]): ReadinessState {
    return details.every(d => d.ready) ? 'ready' : 'not-ready';
  }

  // ── Dependency initialisation ───────────────────────────────────

  private _initDefaultDependencies(): DependencyCheck[] {
    const coreOk: DependencyCheck = {
      name: 'core',
      status: 'ok',
      detail: 'Lunum core library loaded',
      latencyMs: 0,
    };
    const datastoreOk: DependencyCheck = {
      name: 'datastore',
      status: 'ok',
      detail: 'Datastore connected',
      latencyMs: 0,
    };
    const modelOk: DependencyCheck = {
      name: 'model',
      status: 'ok',
      detail: 'Model endpoint reachable',
      latencyMs: 0,
    };
    return [coreOk, datastoreOk, modelOk];
  }

  private _initDefaultReadyDetails(): ReadyDetail[] {
    return [
      { component: 'model', ready: true, detail: 'Model endpoint reachable' },
      { component: 'schema', ready: true, detail: 'Schema loaded' },
      { component: 'auth', ready: true, detail: 'Auth configured' },
    ];
  }

  /**
   * Start the server
   */
  async start(): Promise<{ host: string; port: number }> {
    return new Promise((resolve, reject) => {
      this.server.listen(this.options.port, this.options.host, () => {
        if (this.options.logging) {
          console.log(`Lunum API Server starting: ${this.options.host}:${this.options.port}${this.options.prefix}`);
        }
        resolve({ host: this.options.host, port: this.options.port });
      }).on('error', reject);
    });
  }

  /**
   * Stop the server
   */
  async stop(): Promise<void> {
    return new Promise((resolve) => {
      this.server.close(() => resolve());
    });
  }
}

// ── Route Builders ─────────────────────────────────────────────────

/**
 * Build default routes for the API server
 */
export function buildDefaultRoutes(prefix: string): Array<{ method: string; path: string; handler: (server: LunumApiServer) => (req: IncomingMessage, res: ServerResponse) => Promise<void> }> {
  return [
    // Health check — liveness + dependency status
    {
      method: 'GET',
      path: '/health',
      handler: (server) => async (_req, res) => {
        const statuses = server.dependencies.map(d => d.status);
        const info = server.getInfo();
        const response: HealthResponse = {
          status: server._aggregateStatus(statuses),
          version: '0.2.0',
          uptime: info.uptime,
          lunumVersion: '0.2.0',
          routes: info.routes,
          dependencies: server.dependencies,
        };
        server.sendJson(res, 200, response);
      }
    },
    // Readiness check — component readiness state
    {
      method: 'GET',
      path: '/ready',
      handler: (server) => async (_req, res) => {
        const response: ReadyResponse = {
          state: server._aggregateReadiness(server.readyDetails),
          version: '0.2.0',
          timestamp: new Date().toISOString(),
          components: [...server.readyDetails],
        };
        server.sendJson(res, 200, response);
      }
    },
    // List routes
    {
      method: 'GET',
      path: '/routes',
      handler: (server) => async (_req, res) => {
        const response: RoutesResponse = {
          version: '0.2.0',
          routes: server.routeDefs.map(r => ({ method: r.method, path: `${prefix}${r.path}`, description: '' }))
        };
        server.sendJson(res, 200, response);
      }
    },
    // Parse natural language to Lunum
    {
      method: 'POST',
      path: '/parse',
      handler: (server) => async (req, res) => {
        const body = JSON.parse(await server.readBody(req)) as ParseRequest;
        const sem = buildDefaultSem(body.text, body.language, body.role);
        const record = createRecord({
          sourceText: body.text,
          sourceLanguage: body.language,
          role: body.role ?? null,
          sem,
          risk: body.risk as any,
          confidence: body.confidence ?? 1
        });
        const response: ParseResponse = {
          record,
          meta: { language: body.language, tokens: record.source.text.length, timestamp: new Date().toISOString() }
        };
        server.sendJson(res, 200, response);
      }
    },
    // Realize Lunum to natural language
    {
      method: 'POST',
      path: '/realize',
      handler: (server) => async (req, res) => {
        const body = JSON.parse(await server.readBody(req)) as RealizeRequest;
        const sidecar = deriveLunumSidecar({ content: body.sem.clauses.map(c => c.predicate).join(' '), sem: body.sem, role: 'assistant' });
        const response: RealizeResponse = {
          text: `Realized: ${body.sem.clauses.map((c: { predicate: string; roles?: Record<string, unknown> }) => `${c.predicate}(${Object.keys(c.roles ?? {}).join(', ')})`).join('; ')}`,
          sidecar,
          meta: { language: body.language, tokens: body.sem.clauses.length, timestamp: new Date().toISOString() }
        };
        server.sendJson(res, 200, response);
      }
    },
    // Render Lunum with a profile
    {
      method: 'POST',
      path: '/render',
      handler: (server) => async (req, res) => {
        const body = JSON.parse(await server.readBody(req)) as RenderRequest;
        const rendering = `rendered/${body.profile}/${body.sem.kind}`;
        const response: RenderResponse = {
          output: rendering,
          profile: body.profile,
          tokens: null
        };
        server.sendJson(res, 200, response);
      }
    },
    // Retrieve semantically similar records
    {
      method: 'POST',
      path: '/retrieve',
      handler: (server) => async (req, res) => {
        const body = JSON.parse(await server.readBody(req)) as RetrieveRequest;
        const maxResults = body.maxResults ?? 10;
        const response: RetrieveResponse = {
          results: [],
          meta: {
            query: body.query,
            totalMatches: 0,
            mode: body.nearSemantic ? 'near-semantic' : 'exact',
            timestamp: new Date().toISOString()
          }
        };
        server.sendJson(res, 200, response);
      }
    },
    // Compile shadow context
    {
      method: 'POST',
      path: '/context',
      handler: (server) => async (req, res) => {
        const body = JSON.parse(await server.readBody(req)) as { messages: Array<{ role: string; content: string }> };
        const result = compileLunumShadowContext(body.messages);
        server.sendJson(res, 200, result);
      }
    }
  ];
}

// ── Helpers ────────────────────────────────────────────────────────

function buildDefaultSem(text: string, language: string, role?: string): LunumSem {
  return {
    schema: 'lunum-sem/0.1-draft',
    world: role === 'system' ? 'tool' : 'real',
    kind: role === 'system' ? 'tool_event' : 'preference',
    clauses: [{
      predicate: 'surface',
      roles: { text: { type: 'text', value: text } },
      negated: false
    }],
    annotations: { sourceText: text, sourceLanguage: language }
  };
}
