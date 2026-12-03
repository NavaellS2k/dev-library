import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FALLBACK_PROTOCOL, PREFERRED_PROTOCOL } from '../../src/mcp-server/protocol.js';
import { parseRpcBody, probeHttp } from '../../src/mcp-manager/probe-http.js';
import { probeStdio, summariseTools } from '../../src/mcp-manager/probe-stdio.js';
import { applyProbe, probeEntry } from '../../src/mcp-manager/probe.js';
import type { OsContext } from '../../src/os-context.js';
import type { HttpServerDef, McpRegistry, RegistryEntry, StdioServerDef } from '../../src/types.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MOCK = path.resolve(here, '..', 'fixtures', 'mock-stdio-server.mjs');

const ctx: OsContext = {
  platform: 'linux',
  homedir: '/home/test',
  cwd: process.cwd(),
  env: { ...process.env } as Record<string, string | undefined>,
};

function stdioDef(mode: string): StdioServerDef {
  return {
    transport: 'stdio',
    command: process.execPath,
    args: [MOCK],
    env: { MOCK_MODE: mode },
    resolvedBinaryPath: process.execPath,
  };
}

// --- real Streamable HTTP mock server ---------------------------------------

type HttpMode = 'ok' | 'sse' | 'version-strict' | 'error-500' | 'rpc-error';
let mode: HttpMode = 'ok';
let server: http.Server;
let baseUrl = '';
let lastHeaders: http.IncomingHttpHeaders = {};

const TOOLS = [
  { name: 'b_tool', description: 'B', inputSchema: { type: 'object', properties: {} } },
  { name: 'a_tool', description: 'A', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    lastHeaders = req.headers;
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      const msg = body === '' ? {} : (JSON.parse(body) as { id?: number; method?: string; params?: { protocolVersion?: string } });

      if (mode === 'error-500') {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('internal boom: upstream token gh_abcdefghijklmnop rejected');
        return;
      }

      if (mode === 'version-strict' && req.headers['mcp-protocol-version'] !== FALLBACK_PROTOCOL) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32602, message: 'Unsupported protocol version' } }));
        return;
      }

      if (mode === 'rpc-error' && msg.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'registry down' } }));
        return;
      }

      const result =
        msg.method === 'initialize'
          ? {
              protocolVersion: req.headers['mcp-protocol-version'],
              capabilities: { tools: {} },
              serverInfo: { name: 'mock-http', version: '2.0.0' },
            }
          : { tools: TOOLS };

      const payload = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result });
      if (mode === 'sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-1' });
        res.end(`event: message\ndata: ${payload}\n\n`);
      } else {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' });
        res.end(payload);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/mcp`;
});

afterAll(async () => {
  // fetch keeps connections alive, and server.close() waits for every open
  // connection before its callback fires. Without dropping them first this
  // teardown never completes, the worker never exits, and the whole run hangs
  // instead of failing.
  server.closeIdleConnections?.();
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function httpDef(headers: Record<string, string> = {}): HttpServerDef {
  return { transport: 'http', url: baseUrl, headers };
}

describe('summariseTools', () => {
  it('estimates per-tool tokens and sorts by name', () => {
    const s = summariseTools(TOOLS);
    expect(s.tools.map((t) => t.name)).toEqual(['a_tool', 'b_tool']);
    expect(s.estimatedSchemaTokens).toBeGreaterThan(0);
    expect(s.estimatedSchemaTokens).toBe(s.tools.reduce((a, t) => a + t.estimatedTokens, 0));
  });

  it('ignores junk', () => {
    expect(summariseTools(null)).toEqual({ tools: [], estimatedSchemaTokens: 0 });
    expect(summariseTools([{ noName: 1 }, 'x'])).toEqual({ tools: [], estimatedSchemaTokens: 0 });
  });
});

describe('probeStdio against a real child process', () => {
  it('completes a real initialize + tools/list exchange', async () => {
    const res = await probeStdio(stdioDef('ok'), ctx, PREFERRED_PROTOCOL, 8000);
    expect(res.ok).toBe(true);
    expect(res.transport).toBe('stdio');
    expect(res.protocolVersion).toBe(PREFERRED_PROTOCOL);
    expect(res.serverName).toBe('mock-stdio');
    expect(res.tools.map((t) => t.name)).toEqual(['alpha_tool', 'beta_tool']);
    expect(res.toolCount).toBe(2);
    expect(res.estimatedSchemaTokens).toBeGreaterThan(0);
    expect(res.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('captures stderr from a healthy server too', async () => {
    const res = await probeStdio(stdioDef('ok'), ctx, PREFERRED_PROTOCOL, 8000);
    expect(res.stderr).toContain('mock: starting up');
  });

  it('reports exit code and stderr when the server crashes', async () => {
    const res = await probeStdio(stdioDef('crash'), ctx, PREFERRED_PROTOCOL, 8000);
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(3);
    expect(res.stderr).toContain('missing dependency');
  });

  it('reports a tools/list failure distinctly', async () => {
    const res = await probeStdio(stdioDef('tools-error'), ctx, PREFERRED_PROTOCOL, 8000);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/tools\/list failed/);
  });

  it('times out rather than hanging', async () => {
    const res = await probeStdio(stdioDef('hang'), ctx, PREFERRED_PROTOCOL, 700);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/timed out/);
  });

  it('reports a missing binary instead of throwing', async () => {
    const res = await probeStdio(
      { transport: 'stdio', command: '/definitely/not/here', args: [], env: {} },
      ctx,
      PREFERRED_PROTOCOL,
      3000,
    );
    expect(res.ok).toBe(false);
    expect(res.error).toBeTruthy();
  });

  it('rejects an empty command up front', async () => {
    const res = await probeStdio({ transport: 'stdio', command: '', args: [], env: {} }, ctx, PREFERRED_PROTOCOL);
    expect(res.error).toMatch(/no command/);
  });

  it('redacts secrets that appear in stderr', async () => {
    const res = await probeStdio(
      {
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', 'process.stderr.write("token ghp_' + 'a'.repeat(36) + '\\n");process.exit(1)'],
        env: {},
      },
      ctx,
      PREFERRED_PROTOCOL,
      8000,
    );
    expect(res.stderr).toContain('ghp_');
    expect(res.stderr).not.toContain('a'.repeat(36));
  });
});

describe('probeEntry stdio protocol fallback', () => {
  function entry(def: StdioServerDef): RegistryEntry {
    return {
      id: 'mock', canonicalVariant: 0,
      variants: [{ def, rawShape: null, sources: [], hash: 'h' }],
      enabled: {}, disabledTools: {}, tools: [], toolCount: 0,
      estimatedSchemaTokens: 0, protocolVersion: null, binaryStatus: 'ok',
      lastHealthCheck: null, lastHealthOk: null, lastHealthError: null,
    };
  }

  it('retries at the older revision when the newer one is rejected', async () => {
    const res = await probeEntry(entry(stdioDef('old-protocol')), ctx, 8000);
    expect(res.ok).toBe(true);
    expect(res.protocolVersion).toBe(FALLBACK_PROTOCOL);
  });

  it('does not retry a plain crash', async () => {
    const res = await probeEntry(entry(stdioDef('crash')), ctx, 8000);
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(3);
  });

  it('reports no definition', async () => {
    const bare = { ...entry(stdioDef('ok')), variants: [] };
    expect((await probeEntry(bare, ctx)).error).toBe('no definition');
  });
});

describe('parseRpcBody', () => {
  it('parses plain JSON', () => {
    expect(parseRpcBody('application/json', '{"a":1}')).toEqual({ a: 1 });
  });

  it('parses an SSE data frame', () => {
    expect(parseRpcBody('text/event-stream', 'event: message\ndata: {"a":2}\n\n')).toEqual({ a: 2 });
  });

  it('skips SSE keepalives and [DONE]', () => {
    expect(parseRpcBody('text/event-stream', 'data: [DONE]\n\n')).toBeNull();
    expect(parseRpcBody('text/event-stream', ': keepalive\n\n')).toBeNull();
  });

  it('returns null for junk and empty bodies', () => {
    expect(parseRpcBody('application/json', 'not json')).toBeNull();
    expect(parseRpcBody('application/json', '   ')).toBeNull();
  });
});

describe('probeHttp against a real HTTP server', () => {
  it('completes a real stateless exchange at the preferred revision', async () => {
    mode = 'ok';
    const res = await probeHttp(httpDef());
    expect(res.ok).toBe(true);
    expect(res.transport).toBe('http');
    expect(res.httpStatus).toBe(200);
    expect(res.protocolVersion).toBe(PREFERRED_PROTOCOL);
    expect(res.serverName).toBe('mock-http');
    expect(res.tools.map((t) => t.name)).toEqual(['a_tool', 'b_tool']);
  });

  it('sends the protocol, accept and Mcp-Method headers', async () => {
    mode = 'ok';
    await probeHttp(httpDef());
    expect(lastHeaders['mcp-protocol-version']).toBeTruthy();
    expect(String(lastHeaders['accept'])).toContain('text/event-stream');
    expect(lastHeaders['mcp-method']).toBe('tools/list');
  });

  it('forwards configured headers', async () => {
    mode = 'ok';
    await probeHttp(httpDef({ 'x-custom-id': 'abc123' }));
    expect(lastHeaders['x-custom-id']).toBe('abc123');
  });

  it('falls back to 2025-11-25 when the newer revision is rejected', async () => {
    mode = 'version-strict';
    const res = await probeHttp(httpDef());
    expect(res.ok).toBe(true);
    expect(res.protocolVersion).toBe(FALLBACK_PROTOCOL);
  });

  it('handles an SSE-framed response', async () => {
    mode = 'sse';
    const res = await probeHttp(httpDef());
    expect(res.ok).toBe(true);
    expect(res.toolCount).toBe(2);
  });

  it('captures an HTTP error status and redacted body', async () => {
    mode = 'error-500';
    const res = await probeHttp(httpDef());
    expect(res.ok).toBe(false);
    expect(res.httpStatus).toBe(500);
    expect(res.error).toBe('HTTP 500');
    expect(res.stderr).toContain('internal boom');
    expect(res.stderr).not.toContain('abcdefghijklmnop');
  });

  it('reports a JSON-RPC error from tools/list', async () => {
    mode = 'rpc-error';
    const res = await probeHttp(httpDef());
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/registry down/);
  });

  it('reports a connection failure', async () => {
    const res = await probeHttp({ transport: 'http', url: 'http://127.0.0.1:1/mcp', headers: {} }, undefined, undefined, 1500);
    expect(res.ok).toBe(false);
    expect(res.error).toBeTruthy();
  });

  it('rejects a non-http url', async () => {
    const res = await probeHttp({ transport: 'http', url: 'ftp://x/y', headers: {} });
    expect(res.error).toMatch(/unsupported url/);
  });

  it('times out rather than hanging', async () => {
    const slow = http.createServer(() => {
      /* never respond */
    });
    await new Promise<void>((r) => slow.listen(0, '127.0.0.1', r));
    const addr = slow.address();
    const url = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/`;
    const res = await probeHttp({ transport: 'http', url, headers: {} }, undefined, undefined, 500);
    expect(res.error).toMatch(/timed out/);
    // The aborted request leaves a socket open; close() would wait for it.
    slow.closeAllConnections?.();
    await new Promise<void>((r) => slow.close(() => r()));
  });
});

describe('applyProbe', () => {
  it('folds results into the registry entry', async () => {
    mode = 'ok';
    const result = await probeHttp(httpDef());
    const registry: McpRegistry = {
      schema_version: 1,
      updatedAt: 'x',
      entries: {
        remote: {
          id: 'remote', canonicalVariant: 0, variants: [], enabled: {}, disabledTools: {},
          tools: [], toolCount: 0, estimatedSchemaTokens: 0, protocolVersion: null,
          binaryStatus: 'n/a', lastHealthCheck: null, lastHealthOk: null, lastHealthError: null,
        },
      },
    };
    const next = applyProbe(registry, 'remote', result);
    expect(next.entries['remote']!.toolCount).toBe(2);
    expect(next.entries['remote']!.lastHealthOk).toBe(true);
    expect(next.entries['remote']!.lastHealthCheck).toBeTruthy();
    expect(next.entries['remote']!.protocolVersion).toBe(PREFERRED_PROTOCOL);
  });

  it('is a no-op for an unknown id', () => {
    const registry: McpRegistry = { schema_version: 1, updatedAt: 'x', entries: {} };
    expect(applyProbe(registry, 'ghost', { ok: true } as never)).toBe(registry);
  });
});
