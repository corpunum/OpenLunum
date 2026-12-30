/**
 * HTTP API Reference Server integration tests
 *
 * Tests the full request/response lifecycle of the Lunum API server,
 * including route registration, JSON parsing, response formatting,
 * and OpenAPI spec serving.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_MAX_BODY_BYTES, LunumApiServer, buildDefaultRoutes } from '../src/server.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';

// ── Helpers ────────────────────────────────────────────────────────

function createMockRequest(method: string, pathname: string, body?: unknown): IncomingMessage {
  const chunks = body !== undefined ? [Buffer.from(JSON.stringify(body))] : [];
  const stream = new Readable({ read() {} });
  for (const chunk of chunks) {
    stream.push(chunk);
  }
  stream.push(null);

  const headers: Record<string, string> = {};
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }

  return Object.assign(stream, {
    method,
    url: `/api/v1${pathname}`,
    headers,
    signal: {} as AbortSignal
  }) as unknown as IncomingMessage;
}

// ── Test: Server construction ──────────────────────────────────────

test('api server: constructs with default options', () => {
  const server = new LunumApiServer();
  const info = server.getInfo();

  assert.strictEqual(info.host, '0.0.0.0');
  assert.strictEqual(info.port, 3000);
  assert.strictEqual(info.prefix, '/api/v1');
  assert.strictEqual(info.uptime >= 0, true);
});

test('api server: accepts custom options', () => {
  const server = new LunumApiServer({ host: '127.0.0.1', port: 8080, prefix: '/lunum' });
  const info = server.getInfo();

  assert.strictEqual(info.host, '127.0.0.1');
  assert.strictEqual(info.port, 8080);
  assert.strictEqual(info.prefix, '/lunum');
});

test('api server: CORS enabled by default', () => {
  const server = new LunumApiServer();
  assert.strictEqual(server['options'].cors, true);
});

test('api server: logging disabled by default', () => {
  const server = new LunumApiServer();
  assert.strictEqual(server['options'].logging, false);
});

// ── Test: Route registration ───────────────────────────────────────

test('api server: registers custom routes', () => {
  const server = new LunumApiServer();
  server.addRoute('GET', '/custom', async () => {});
  assert.strictEqual(server.routesCount, 1);
  assert.deepStrictEqual(server.routeDefs, [{ method: 'GET', path: '/custom' }]);
});

test('api server: buildDefaultRoutes creates standard endpoints', () => {
  const routes = buildDefaultRoutes('/api/v1');
  assert.ok(routes.length >= 8, 'should have at least 8 default routes');

  const paths = routes.map(r => r.path);
  assert.ok(paths.includes('/health'), 'should have /health');
  assert.ok(paths.includes('/ready'), 'should have /ready');
  assert.ok(paths.includes('/parse'), 'should have /parse');
  assert.ok(paths.includes('/realize'), 'should have /realize');
  assert.ok(paths.includes('/render'), 'should have /render');
  assert.ok(paths.includes('/retrieve'), 'should have /retrieve');
  assert.ok(paths.includes('/context'), 'should have /context');
  assert.ok(paths.includes('/routes'), 'should have /routes');
});

// ── Test: Health endpoint ──────────────────────────────────────────

test('api server: /health returns OK status with default dependencies', async () => {
  const server = new LunumApiServer();
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('GET', '/health');
  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  assert.strictEqual(captured.status, 200);
  const parsed = JSON.parse(captured.body);
  assert.strictEqual(parsed.status, 'ok');
  assert.strictEqual(parsed.version, '0.2.0');
  assert.strictEqual(parsed.lunumVersion, '0.2.0');
  assert.strictEqual(typeof parsed.uptime, 'number');
  assert.strictEqual(parsed.routes >= 8, true);
  assert.ok(Array.isArray(parsed.dependencies), 'should have dependencies array');
  assert.ok(parsed.dependencies.length >= 3, 'should have at least 3 dependencies');
});

test('api server: /health reports degraded status when dependency is degraded', async () => {
  const server = new LunumApiServer();
  server.setDependencies([
    { name: 'core', status: 'ok', detail: 'OK', latencyMs: 1 },
    { name: 'datastore', status: 'degraded', detail: 'Slow response', latencyMs: 500 },
    { name: 'model', status: 'ok', detail: 'OK', latencyMs: 10 },
  ]);
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('GET', '/health');
  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  assert.strictEqual(captured.status, 200);
  const parsed = JSON.parse(captured.body);
  assert.strictEqual(parsed.status, 'degraded');
});

test('api server: /health reports unhealthy status when dependency is unhealthy', async () => {
  const server = new LunumApiServer();
  server.setDependencies([
    { name: 'core', status: 'ok', detail: 'OK', latencyMs: 1 },
    { name: 'datastore', status: 'unhealthy', detail: 'Connection refused', latencyMs: 0 },
    { name: 'model', status: 'ok', detail: 'OK', latencyMs: 10 },
  ]);
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('GET', '/health');
  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  assert.strictEqual(captured.status, 200);
  const parsed = JSON.parse(captured.body);
  assert.strictEqual(parsed.status, 'unhealthy');
});

// ── Test: Ready endpoint ───────────────────────────────────────────

test('api server: /ready returns ready state with default components', async () => {
  const server = new LunumApiServer();
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('GET', '/ready');
  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  assert.strictEqual(captured.status, 200);
  const parsed = JSON.parse(captured.body);
  assert.strictEqual(parsed.state, 'ready');
  assert.strictEqual(parsed.version, '0.2.0');
  assert.ok(typeof parsed.timestamp === 'string', 'timestamp should be an ISO string');
  assert.ok(Array.isArray(parsed.components), 'should have components array');
  assert.ok(parsed.components.length >= 3, 'should have at least 3 components');
  for (const comp of parsed.components) {
    assert.ok(typeof comp.component === 'string', 'component should have string name');
    assert.strictEqual(typeof comp.ready, 'boolean', 'component should have boolean ready');
    assert.ok(typeof comp.detail === 'string', 'component should have string detail');
  }
});

test('api server: /ready reports not-ready when a component is not ready', async () => {
  const server = new LunumApiServer();
  server.setReadyDetails([
    { component: 'model', ready: true, detail: 'Model endpoint reachable' },
    { component: 'schema', ready: true, detail: 'Schema loaded' },
    { component: 'auth', ready: false, detail: 'Auth middleware not configured' },
  ]);
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('GET', '/ready');
  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  assert.strictEqual(captured.status, 200);
  const parsed = JSON.parse(captured.body);
  assert.strictEqual(parsed.state, 'not-ready');
});

// ── Test: Parse endpoint ───────────────────────────────────────────

test('api server: /parse returns Lunum record', async () => {
  const server = new LunumApiServer();
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('POST', '/parse', {
    text: 'The user prefers concise answers.',
    language: 'en',
    role: 'user'
  });

  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  assert.strictEqual(captured.status, 200);
  const parsed = JSON.parse(captured.body);
  assert.ok('record' in parsed, 'response should have record');
  assert.ok('meta' in parsed, 'response should have meta');
  assert.strictEqual(parsed.meta.language, 'en');
  assert.ok(typeof parsed.meta.timestamp === 'string');
});

// ── Test: Realize endpoint ─────────────────────────────────────────

test('api server: /realize returns sidecar with semantic metadata', async () => {
  const server = new LunumApiServer();
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('POST', '/realize', {
    sem: {
      schema: 'lunum-sem/0.1-draft',
      world: 'real',
      kind: 'preference',
      clauses: [{ predicate: 'prefer', roles: { experiencer: { type: 'actor', id: 'user' } }, negated: false }],
      annotations: {}
    },
    language: 'en'
  });

  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  assert.strictEqual(captured.status, 200);
  const parsed = JSON.parse(captured.body);
  assert.ok('sidecar' in parsed, 'response should have sidecar');
  assert.ok('lunumMeta' in parsed.sidecar, 'sidecar should have lunumMeta');
});

// ── Test: Render endpoint ──────────────────────────────────────────

test('api server: /render returns profile and output', async () => {
  const server = new LunumApiServer();
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('POST', '/render', {
    sem: {
      schema: 'lunum-sem/0.1-draft',
      world: 'real',
      kind: 'preference',
      clauses: [{ predicate: 'prefer', roles: { experiencer: { type: 'actor', id: 'user' } }, negated: false }],
      annotations: {}
    },
    profile: 'safe'
  });

  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  assert.strictEqual(captured.status, 200);
  const parsed = JSON.parse(captured.body);
  assert.strictEqual(parsed.profile, 'safe');
  assert.ok('output' in parsed);
});

// ── Test: Retrieve endpoint ────────────────────────────────────────

test('api server: /retrieve returns empty results with correct metadata', async () => {
  const server = new LunumApiServer();
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('POST', '/retrieve', {
    query: 'test query',
    maxResults: 5
  });

  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  assert.strictEqual(captured.status, 200);
  const parsed = JSON.parse(captured.body);
  assert.ok(Array.isArray(parsed.results), 'results should be an array');
  assert.strictEqual(parsed.meta.query, 'test query');
  assert.strictEqual(parsed.meta.mode, 'exact');
});

test('api server: /retrieve with nearSemantic returns near-semantic mode', async () => {
  const server = new LunumApiServer();
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('POST', '/retrieve', {
    query: 'test query',
    nearSemantic: true
  });

  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  const parsed = JSON.parse(captured.body);
  assert.strictEqual(parsed.meta.mode, 'near-semantic');
});

// ── Test: Context endpoint ─────────────────────────────────────────

test('api server: /context compiles shadow context from messages', async () => {
  const server = new LunumApiServer();
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('POST', '/context', {
    messages: [
      { role: 'user', content: 'Hello, how are you?' },
      { role: 'assistant', content: 'I am fine, thank you!' }
    ]
  });

  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  assert.strictEqual(captured.status, 200);
  const parsed = JSON.parse(captured.body);
  assert.ok('naturalMessages' in parsed, 'should have naturalMessages');
  assert.ok('mixedMessages' in parsed, 'should have mixedMessages');
  assert.strictEqual(parsed.naturalMessages.length, 2, 'should preserve all messages');
  assert.strictEqual(parsed.naturalMessages[0]!.content, 'Hello, how are you?');
});

// ── Test: Routes listing ───────────────────────────────────────────

test('api server: /routes lists registered endpoints', async () => {
  const server = new LunumApiServer();
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('GET', '/routes');

  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  assert.strictEqual(captured.status, 200);
  const parsed = JSON.parse(captured.body);
  assert.strictEqual(parsed.version, '0.2.0');
  assert.ok(Array.isArray(parsed.routes), 'routes should be an array');
  assert.ok(parsed.routes.length > 0, 'should have routes');
});

// ── Test: OpenAPI spec serving ─────────────────────────────────────

test('api server: serves OpenAPI spec at /openapi', async () => {
  const server = new LunumApiServer();

  const req = createMockRequest('GET', '/openapi');

  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  assert.strictEqual(captured.status, 200);
  const parsed = JSON.parse(captured.body);
  assert.strictEqual(parsed.openapi, '3.1.0');
  assert.strictEqual(parsed.info.title, 'Lunum API');
  assert.ok('paths' in parsed);
  assert.ok('components' in parsed);
});

// ── Test: 404 handling ─────────────────────────────────────────────

test('api server: returns 404 for unknown routes', async () => {
  const server = new LunumApiServer();

  const req = createMockRequest('GET', '/nonexistent');

  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  assert.strictEqual(captured.status, 404);
  const parsed = JSON.parse(captured.body);
  assert.strictEqual(parsed.code, 'NOT_FOUND');
});

// ── Test: 405 Method Not Allowed ───────────────────────────────────

test('api server: returns 405 for wrong HTTP method', async () => {
  const server = new LunumApiServer();
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('POST', '/health');

  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  assert.strictEqual(captured.status, 405);
});

// ── Test: Health probe — comprehensive state coverage ──────────────

test('api server: /health returns ok when all dependencies are ok', async () => {
  const server = new LunumApiServer();
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('GET', '/health');
  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  const parsed = JSON.parse(captured.body);
  assert.strictEqual(parsed.status, 'ok');
});

test('api server: /health returns ok when some dependencies are degraded', async () => {
  const server = new LunumApiServer();
  server.setDependencies([
    { name: 'core', status: 'ok', detail: 'OK', latencyMs: 1 },
    { name: 'datastore', status: 'degraded', detail: 'Slow response', latencyMs: 500 },
    { name: 'model', status: 'ok', detail: 'OK', latencyMs: 10 },
  ]);
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('GET', '/health');
  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  const parsed = JSON.parse(captured.body);
  assert.strictEqual(parsed.status, 'degraded');
});

test('api server: /health returns unhealthy when any dependency is unhealthy', async () => {
  const server = new LunumApiServer();
  server.setDependencies([
    { name: 'core', status: 'ok', detail: 'OK', latencyMs: 1 },
    { name: 'datastore', status: 'unhealthy', detail: 'Connection refused', latencyMs: 0 },
    { name: 'model', status: 'ok', detail: 'OK', latencyMs: 10 },
  ]);
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('GET', '/health');
  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  const parsed = JSON.parse(captured.body);
  assert.strictEqual(parsed.status, 'unhealthy');
});

test('api server: /health returns unhealthy when all dependencies are unhealthy', async () => {
  const server = new LunumApiServer();
  server.setDependencies([
    { name: 'core', status: 'unhealthy', detail: 'Failed', latencyMs: 0 },
    { name: 'datastore', status: 'unhealthy', detail: 'Failed', latencyMs: 0 },
    { name: 'model', status: 'unhealthy', detail: 'Failed', latencyMs: 0 },
  ]);
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('GET', '/health');
  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  const parsed = JSON.parse(captured.body);
  assert.strictEqual(parsed.status, 'unhealthy');
});

test('api server: /health includes dependency detail and latency', async () => {
  const server = new LunumApiServer();
  server.setDependencies([
    { name: 'core', status: 'ok', detail: 'Loaded', latencyMs: 2 },
    { name: 'datastore', status: 'degraded', detail: 'High latency', latencyMs: 800 },
    { name: 'model', status: 'unhealthy', detail: 'Timeout', latencyMs: 5000 },
  ]);
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('GET', '/health');
  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  const parsed = JSON.parse(captured.body);
  const deps = parsed.dependencies as Array<{ name: string; status: string; detail: string; latencyMs: number }>;
  assert.strictEqual(deps[0]?.name, 'core');
  assert.strictEqual(deps[0]?.detail, 'Loaded');
  assert.strictEqual(deps[1]?.status, 'degraded');
  assert.strictEqual(deps[2]?.name, 'model');
  assert.strictEqual(deps[2]?.detail, 'Timeout');
});

test('api server: /health uptime increases over time', async () => {
  const server = new LunumApiServer();
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req1 = createMockRequest('GET', '/health');
  let captured1 = { status: 0, body: '' };
  const res1 = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured1.status = status; return res1 as ServerResponse; },
    end: (chunk?: string) => { captured1.body = chunk ?? ''; return res1 as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req1, res1);
  const parsed1 = JSON.parse(captured1.body);

  await new Promise((resolve) => setTimeout(resolve, 1100));

  const req2 = createMockRequest('GET', '/health');
  let captured2 = { status: 0, body: '' };
  const res2 = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured2.status = status; return res2 as ServerResponse; },
    end: (chunk?: string) => { captured2.body = chunk ?? ''; return res2 as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req2, res2);
  const parsed2 = JSON.parse(captured2.body);
  assert.ok(
    parsed2.uptime > parsed1.uptime,
    'uptime should increase between calls'
  );
});

test('api server: /health returns correct route count', async () => {
  const server = new LunumApiServer();
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('GET', '/health');
  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  const parsed = JSON.parse(captured.body);
  assert.strictEqual(parsed.routes, server.routesCount, 'route count should match server state');
});

// ── Test: Ready probe — comprehensive state coverage ───────────────

test('api server: /ready returns ready when all components are ready', async () => {
  const server = new LunumApiServer();
  server.setReadyDetails([
    { component: 'model', ready: true, detail: 'Reachable' },
    { component: 'schema', ready: true, detail: 'Loaded' },
    { component: 'auth', ready: true, detail: 'Configured' },
  ]);
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('GET', '/ready');
  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  const parsed = JSON.parse(captured.body);
  assert.strictEqual(parsed.state, 'ready');
  assert.strictEqual(parsed.components.length, 3);
  for (const comp of parsed.components) {
    assert.strictEqual(comp.ready, true);
  }
});

test('api server: /ready returns not-ready when schema is not ready', async () => {
  const server = new LunumApiServer();
  server.setReadyDetails([
    { component: 'model', ready: true, detail: 'Reachable' },
    { component: 'schema', ready: false, detail: 'Not loaded' },
    { component: 'auth', ready: true, detail: 'Configured' },
  ]);
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('GET', '/ready');
  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  const parsed = JSON.parse(captured.body);
  assert.strictEqual(parsed.state, 'not-ready');
  assert.strictEqual(parsed.components[1].ready, false);
});

test('api server: /ready returns not-ready when auth is not ready', async () => {
  const server = new LunumApiServer();
  server.setReadyDetails([
    { component: 'model', ready: true, detail: 'Reachable' },
    { component: 'schema', ready: true, detail: 'Loaded' },
    { component: 'auth', ready: false, detail: 'Not configured' },
  ]);
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('GET', '/ready');
  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  const parsed = JSON.parse(captured.body);
  assert.strictEqual(parsed.state, 'not-ready');
  assert.strictEqual(parsed.components[2].ready, false);
});

test('api server: /ready returns not-ready when all components are not ready', async () => {
  const server = new LunumApiServer();
  server.setReadyDetails([
    { component: 'model', ready: false, detail: 'Unreachable' },
    { component: 'schema', ready: false, detail: 'Not loaded' },
    { component: 'auth', ready: false, detail: 'Not configured' },
  ]);
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('GET', '/ready');
  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  const parsed = JSON.parse(captured.body);
  assert.strictEqual(parsed.state, 'not-ready');
  for (const comp of parsed.components) {
    assert.strictEqual(comp.ready, false);
  }
});

test('api server: /ready includes timestamp in ISO format', async () => {
  const server = new LunumApiServer();
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('GET', '/ready');
  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  const parsed = JSON.parse(captured.body);
  const ts = new Date(parsed.timestamp);
  assert.ok(!isNaN(ts.getTime()), 'timestamp should be a valid ISO date');
});

test('api server: /ready component detail is descriptive', async () => {
  const server = new LunumApiServer();
  server.setReadyDetails([
    { component: 'model', ready: true, detail: 'Model endpoint reachable via http://localhost:11434' },
    { component: 'schema', ready: true, detail: 'Lunum schema v0.1-draft loaded' },
    { component: 'auth', ready: false, detail: 'No auth middleware configured' },
  ]);
  const routes = buildDefaultRoutes('/api/v1');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const req = createMockRequest('GET', '/ready');
  let captured = { status: 0, body: '' };
  const res = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { captured.status = status; return res as ServerResponse; },
    end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](req, res);
  const parsed = JSON.parse(captured.body);
  for (const comp of parsed.components) {
    assert.ok(comp.detail.length > 0, `component ${comp.component} should have non-empty detail`);
  }
});

// ── Test: Health/ready aggregation logic ───────────────────────────

test('api server: _aggregateStatus returns ok when all ok', () => {
  const server = new LunumApiServer();
  assert.strictEqual(
    server['_aggregateStatus'](['ok', 'ok', 'ok']),
    'ok'
  );
});

test('api server: _aggregateStatus returns degraded when any degraded', () => {
  const server = new LunumApiServer();
  assert.strictEqual(
    server['_aggregateStatus'](['ok', 'degraded', 'ok']),
    'degraded'
  );
});

test('api server: _aggregateStatus returns unhealthy when any unhealthy', () => {
  const server = new LunumApiServer();
  assert.strictEqual(
    server['_aggregateStatus'](['ok', 'unhealthy', 'ok']),
    'unhealthy'
  );
});

test('api server: _aggregateStatus returns unhealthy even if others are ok', () => {
  const server = new LunumApiServer();
  assert.strictEqual(
    server['_aggregateStatus'](['unhealthy', 'ok', 'ok']),
    'unhealthy'
  );
});

test('api server: _aggregateReadiness returns ready when all ready', () => {
  const server = new LunumApiServer();
  assert.strictEqual(
    server['_aggregateReadiness']([
      { component: 'a', ready: true, detail: '' },
      { component: 'b', ready: true, detail: '' },
    ]),
    'ready'
  );
});

test('api server: _aggregateReadiness returns not-ready when any not ready', () => {
  const server = new LunumApiServer();
  assert.strictEqual(
    server['_aggregateReadiness']([
      { component: 'a', ready: true, detail: '' },
      { component: 'b', ready: false, detail: '' },
    ]),
    'not-ready'
  );
});

// ── Test: Health/ready with custom config ──────────────────────────

test('api server: /health and /ready work with custom prefix', async () => {
  const server = new LunumApiServer({ prefix: '/lunum' });
  const routes = buildDefaultRoutes('/lunum');

  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  // createMockRequest always uses /api/v1, but server prefix is /lunum
  // so we need to craft the URL directly
  const healthReq = Object.assign(
    new Readable({ read() {} }),
    { method: 'GET', url: '/lunum/health', headers: {}, signal: {} as AbortSignal }
  ) as unknown as IncomingMessage;
  let healthCaptured = { status: 0, body: '' };
  const healthRes = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { healthCaptured.status = status; return healthRes as ServerResponse; },
    end: (chunk?: string) => { healthCaptured.body = chunk ?? ''; return healthRes as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](healthReq, healthRes);
  assert.strictEqual(healthCaptured.status, 200);
  const healthParsed = JSON.parse(healthCaptured.body);
  assert.strictEqual(healthParsed.status, 'ok');

  const readyReq = Object.assign(
    new Readable({ read() {} }),
    { method: 'GET', url: '/lunum/ready', headers: {}, signal: {} as AbortSignal }
  ) as unknown as IncomingMessage;
  let readyCaptured = { status: 0, body: '' };
  const readyRes = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { readyCaptured.status = status; return readyRes as ServerResponse; },
    end: (chunk?: string) => { readyCaptured.body = chunk ?? ''; return readyRes as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](readyReq, readyRes);
  assert.strictEqual(readyCaptured.status, 200);
  const readyParsed = JSON.parse(readyCaptured.body);
  assert.strictEqual(readyParsed.state, 'ready');
});

// ── Test: Full integration cycle ───────────────────────────────────

test('api server: full lifecycle — construct, register, respond', async () => {
  // 1. Construct server
  const server = new LunumApiServer({ logging: true });

  // 2. Register default routes
  const routes = buildDefaultRoutes('/api/v1');
  for (const route of routes) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  assert.strictEqual(server.routesCount, routes.length, 'all routes should be registered');
  assert.ok(server.routesCount >= 7, 'should have at least 7 routes');

  // 3. Test health endpoint
  const healthReq = createMockRequest('GET', '/health');
  let healthCaptured = { status: 0, body: '' };
  const healthRes = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { healthCaptured.status = status; return healthRes as ServerResponse; },
    end: (chunk?: string) => { healthCaptured.body = chunk ?? ''; return healthRes as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](healthReq, healthRes);
  assert.strictEqual(healthCaptured.status, 200, 'health should return 200');

  // 4. Test parse endpoint
  const parseReq = createMockRequest('POST', '/parse', {
    text: 'Test parse.',
    language: 'en'
  });
  let parseCaptured = { status: 0, body: '' };
  const parseRes = Object.assign({
    setHeader: () => {},
    writeHead: (status: number) => { parseCaptured.status = status; return parseRes as ServerResponse; },
    end: (chunk?: string) => { parseCaptured.body = chunk ?? ''; return parseRes as ServerResponse; }
  }) as unknown as ServerResponse;

  await server['handleRequest'](parseReq, parseRes);
  assert.strictEqual(parseCaptured.status, 200, 'parse should return 200');

  // 5. Verify server info
  const info = server.getInfo();
  assert.ok(info.routes >= 7, 'should have registered routes');
});

// ── Test: Parameterized routing, body size limit, and error handling ──

test('api server: matches parameterized routes and escapes static regex characters', async () => {
  const server = new LunumApiServer();
  server.addRoute('GET', '/records/:id', async (_req, res) => {
    server.sendJson(res, 200, { matched: true });
  });
  server.addRoute('GET', '/v1.0/ping', async (_req, res) => {
    server.sendJson(res, 200, { pong: true });
  });

  const makeRes = () => {
    const captured = { status: 0, body: '' };
    const res = Object.assign({
      headersSent: false,
      setHeader: () => {},
      writeHead: (status: number) => { captured.status = status; (res as unknown as { headersSent: boolean }).headersSent = true; return res as ServerResponse; },
      end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
    }) as unknown as ServerResponse;
    return { res, captured };
  };

  // Parameterized route must not throw SyntaxError and must match
  const r1 = makeRes();
  await server['handleRequest'](createMockRequest('GET', '/records/abc123'), r1.res);
  assert.strictEqual(r1.captured.status, 200);
  assert.deepStrictEqual(JSON.parse(r1.captured.body), { matched: true });

  // Static dot in `/v1.0/ping` must not match `/v1X0/ping`
  const r2 = makeRes();
  await server['handleRequest'](createMockRequest('GET', '/v1X0/ping'), r2.res);
  assert.strictEqual(r2.captured.status, 404);

  const r3 = makeRes();
  await server['handleRequest'](createMockRequest('GET', '/v1.0/ping'), r3.res);
  assert.strictEqual(r3.captured.status, 200);
});

test('api server: rejects oversized bodies with 413, bad JSON with 400, and bad Host with 400', async () => {
  assert.strictEqual(DEFAULT_MAX_BODY_BYTES, 3 * 1024 * 1024);
  const server = new LunumApiServer({ maxBodyBytes: 32 });
  for (const route of buildDefaultRoutes('/api/v1')) {
    server.addRoute(route.method, route.path, route.handler(server));
  }

  const makeRes = () => {
    const captured = { status: 0, body: '' };
    const res = Object.assign({
      headersSent: false,
      setHeader: () => {},
      writeHead: (status: number) => { captured.status = status; (res as unknown as { headersSent: boolean }).headersSent = true; return res as ServerResponse; },
      end: (chunk?: string) => { captured.body = chunk ?? ''; return res as ServerResponse; }
    }) as unknown as ServerResponse;
    return { res, captured };
  };

  // Oversized payload (> 32 bytes) -> 413 PAYLOAD_TOO_LARGE
  const rBig = makeRes();
  await server['handleRequest'](
    createMockRequest('POST', '/parse', { text: 'x'.repeat(100), language: 'en' }),
    rBig.res
  );
  assert.strictEqual(rBig.captured.status, 413);
  assert.strictEqual(JSON.parse(rBig.captured.body).code, 'PAYLOAD_TOO_LARGE');

  // Malformed JSON -> 400 INVALID_JSON
  const badStream = new Readable({ read() {} });
  badStream.push('{not-json');
  badStream.push(null);
  const badJsonReq = Object.assign(badStream, {
    method: 'POST',
    url: '/api/v1/parse',
    headers: { 'content-type': 'application/json' },
  }) as unknown as IncomingMessage;
  const rJson = makeRes();
  await server['handleRequest'](badJsonReq, rJson.res);
  assert.strictEqual(rJson.captured.status, 400);
  assert.strictEqual(JSON.parse(rJson.captured.body).code, 'INVALID_JSON');

  // Malformed Host header -> 400 BAD_REQUEST
  const badHostReq = createMockRequest('GET', '/health');
  badHostReq.headers.host = 'bad host:invalid:port';
  const rHost = makeRes();
  await server['handleRequest'](badHostReq, rHost.res);
  assert.strictEqual(rHost.captured.status, 400);
  assert.strictEqual(JSON.parse(rHost.captured.body).code, 'BAD_REQUEST');
});
