import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getState, handleApi, type ApiDeps } from '../src/ui/api.js';
import { chromiumCandidates, planLaunch } from '../src/ui/browser.js';
import {
  ALLOWED_HOSTNAMES,
  authorize,
  hostAllowed,
  originAllowed,
  randomToken,
  secureEqual,
  TOKEN_HEADER,
} from '../src/ui/security.js';
import { readAsset, uiBundleBytes } from '../src/ui/static.js';
import { startUiServer } from '../src/ui/server.js';
import type { OsContext } from '../src/os-context.js';

const REPO_UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');

/** Send a hand-written HTTP request and return the status code. */
async function rawRequest(port: number, request: string): Promise<number> {
  const net = await import('node:net');
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(request));
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      data += chunk;
    });
    socket.on('end', () => {
      const match = /^HTTP\/1\.[01] (\d{3})/.exec(data);
      if (!match) reject(new Error(`no status line in: ${data.slice(0, 120)}`));
      else resolve(Number(match[1]));
    });
    socket.on('error', reject);
    socket.setTimeout(5000, () => {
      socket.destroy();
      reject(new Error('raw request timed out'));
    });
  });
}

let tmp: string;
let home: string;
let dataDir: string;
let ws: string;
let ctx: OsContext;
let deps: ApiDeps;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devlib-ui-'));
  home = path.join(tmp, 'home');
  dataDir = path.join(home, '.dev-library');
  ws = path.join(tmp, 'proj');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ dependencies: { react: '^18' } }));
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'src', 'a.tsx'), 'x');
  ctx = { platform: 'linux', homedir: home, cwd: ws, env: {} };
  deps = { ctx, dataDir };
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function put(file: string, content: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

// --- security ---------------------------------------------------------------

describe('session token', () => {
  it('is long, random and url-safe', () => {
    const a = randomToken();
    const b = randomToken();
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThanOrEqual(40);
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('compares without leaking length through an exception', () => {
    const token = randomToken();
    expect(secureEqual(token, token)).toBe(true);
    expect(secureEqual(token, 'short')).toBe(false);
    expect(secureEqual('', '')).toBe(true);
  });
});

describe('host validation (DNS rebinding defence)', () => {
  it('accepts loopback hosts on the right port', () => {
    expect(hostAllowed('127.0.0.1:7777', 7777)).toBe(true);
    expect(hostAllowed('localhost:7777', 7777)).toBe(true);
    expect(hostAllowed('[::1]:7777', 7777)).toBe(true);
    expect(hostAllowed('127.0.0.1', 7777)).toBe(true);
  });

  it('refuses any non-loopback host, including one that resolves to loopback', () => {
    expect(hostAllowed('evil.example.com:7777', 7777)).toBe(false);
    expect(hostAllowed('rebind.localtest.me:7777', 7777)).toBe(false);
    expect(hostAllowed('192.168.1.10:7777', 7777)).toBe(false);
    expect(hostAllowed(undefined, 7777)).toBe(false);
    expect(hostAllowed('', 7777)).toBe(false);
  });

  it('refuses a mismatched port', () => {
    expect(hostAllowed('127.0.0.1:9999', 7777)).toBe(false);
  });

  it('keeps the allowlist to loopback names only', () => {
    expect([...ALLOWED_HOSTNAMES].sort()).toEqual(['127.0.0.1', '::1', '[::1]', 'localhost']);
  });
});

describe('origin validation (CSRF defence)', () => {
  it('allows a missing origin, which same-origin GETs have', () => {
    expect(originAllowed(undefined, 7777)).toBe(true);
    expect(originAllowed('null', 7777)).toBe(true);
  });

  it('allows our own origin', () => {
    expect(originAllowed('http://127.0.0.1:7777', 7777)).toBe(true);
    expect(originAllowed('http://localhost:7777', 7777)).toBe(true);
  });

  it('refuses cross-origin and non-http schemes', () => {
    expect(originAllowed('http://evil.example.com', 7777)).toBe(false);
    expect(originAllowed('http://127.0.0.1:9999', 7777)).toBe(false);
    expect(originAllowed('file://', 7777)).toBe(false);
    expect(originAllowed('not a url', 7777)).toBe(false);
  });
});

describe('authorize', () => {
  const base = { host: '127.0.0.1:7777', origin: undefined, port: 7777, expectedToken: 'secret-token' };

  it('passes with a correct header token', () => {
    expect(authorize({ ...base, headerToken: 'secret-token', queryToken: null }).ok).toBe(true);
  });

  it('passes with a correct query token', () => {
    expect(authorize({ ...base, headerToken: undefined, queryToken: 'secret-token' }).ok).toBe(true);
  });

  it('rejects a wrong or absent token with 401', () => {
    expect(authorize({ ...base, headerToken: 'nope', queryToken: null })).toMatchObject({ status: 401, reason: 'bad-token' });
    expect(authorize({ ...base, headerToken: undefined, queryToken: null })).toMatchObject({ status: 401 });
  });

  it('rejects a bad host before even looking at the token', () => {
    expect(
      authorize({ ...base, host: 'evil.example.com', headerToken: 'secret-token', queryToken: null }),
    ).toMatchObject({ status: 403, reason: 'bad-host' });
  });

  it('rejects a cross-origin request with a valid token', () => {
    expect(
      authorize({ ...base, origin: 'http://evil.example.com', headerToken: 'secret-token', queryToken: null }),
    ).toMatchObject({ status: 403, reason: 'bad-origin' });
  });
});

// --- static assets ----------------------------------------------------------

describe('static assets', () => {
  it('serves index.html at the root', () => {
    const asset = readAsset(REPO_UI, '/')!;
    expect(asset.contentType).toContain('text/html');
    expect(asset.body.toString()).toContain('dev-library');
  });

  it('serves css, js and svg with correct content types', () => {
    expect(readAsset(REPO_UI, '/style.css')!.contentType).toContain('text/css');
    expect(readAsset(REPO_UI, '/app.js')!.contentType).toContain('javascript');
    expect(readAsset(REPO_UI, '/icon.svg')!.contentType).toBe('image/svg+xml');
  });

  it('refuses traversal out of the UI directory', () => {
    expect(readAsset(REPO_UI, '/../package.json')).toBeNull();
    expect(readAsset(REPO_UI, '/../../etc/passwd')).toBeNull();
    expect(readAsset(REPO_UI, '/nested/../../package.json')).toBeNull();
  });

  it('returns null for a missing file', () => {
    expect(readAsset(REPO_UI, '/nope.js')).toBeNull();
  });

  it('keeps the whole bundle under the 200 KB budget', () => {
    const bytes = uiBundleBytes(REPO_UI);
    expect(bytes).toBeGreaterThan(1000);
    expect(bytes).toBeLessThan(200 * 1024);
  });

  it('references no remote resources, so the strict CSP holds', () => {
    const html = fs.readFileSync(path.join(REPO_UI, 'index.html'), 'utf8');
    expect(html).not.toMatch(/src="https?:\/\//);
    expect(html).not.toMatch(/href="https?:\/\//);
    // Inline handlers and inline styles are both blocked by our CSP.
    expect(html).not.toMatch(/\son[a-z]+="/);
    expect(html).not.toMatch(/\sstyle="/);
    const js = fs.readFileSync(path.join(REPO_UI, 'app.js'), 'utf8');
    expect(js).not.toMatch(/\.style\./);
    expect(js).not.toMatch(/innerHTML\s*=/);
  });
});

// --- browser launch ---------------------------------------------------------

describe('browser launch plan', () => {
  it('uses app mode with an isolated profile when a chromium browser is given', () => {
    const plan = planLaunch(ctx, 'http://127.0.0.1:1/?token=t', '/tmp/profile', '/usr/bin/chromium');
    expect(plan.mode).toBe('app');
    expect(plan.command).toBe('/usr/bin/chromium');
    expect(plan.args).toContain('--app=http://127.0.0.1:1/?token=t');
    expect(plan.args).toContain('--user-data-dir=/tmp/profile');
    expect(plan.args).toContain('--no-first-run');
  });

  it('falls back to the OS opener per platform when no chromium is found', () => {
    // Browser detection is injected as null so the assertion does not depend on
    // which browsers happen to be installed on the machine running the tests.
    const none = null;
    expect(planLaunch({ platform: 'darwin', homedir: '/Users/a', cwd: '/p', env: {} }, 'http://x', '/tmp/p', none)).toMatchObject({ mode: 'default-browser', command: 'open' });
    expect(planLaunch({ platform: 'win32', homedir: 'C:\\u', cwd: 'C:\\p', env: {} }, 'http://x', 'C:\\p', none)).toMatchObject({ mode: 'default-browser', command: 'cmd.exe' });
    expect(planLaunch({ platform: 'linux', homedir: '/home/a', cwd: '/p', env: {} }, 'http://x', '/tmp/p', none)).toMatchObject({ mode: 'default-browser', command: 'xdg-open' });
  });

  it('lists edge, chrome, brave and chromium candidates per platform', () => {
    expect(chromiumCandidates({ platform: 'win32', homedir: 'C:\\u', cwd: 'C:\\p', env: { ProgramFiles: 'C:\\PF', LOCALAPPDATA: 'C:\\LA' } }).join('|')).toContain('msedge.exe');
    expect(chromiumCandidates({ platform: 'darwin', homedir: '/U', cwd: '/p', env: {} }).join('|')).toContain('Google Chrome');
    expect(chromiumCandidates(ctx).join('|')).toContain('chromium');
  });
});

// --- API --------------------------------------------------------------------

describe('api', () => {
  function body(res: { body: unknown }): Record<string, unknown> {
    return res.body as Record<string, unknown>;
  }

  it('returns a complete state payload', async () => {
    put(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { github: { command: 'npx', args: ['-y', 'g'], env: { GITHUB_TOKEN: 'ghp_secretvalue123456' } } } }));
    put(path.join(home, '.claude', 'skills', 'tsx', 'SKILL.md'), '---\nname: tsx\ndescription: TSX rules.\nmatch:\n  globs: ["src/**/*.tsx"]\n---\nBody.\n');
    await handleApi('POST', '/api/rescan', new URLSearchParams(), {}, deps);

    const state = await getState(deps);
    expect(state['version']).toBeTruthy();
    expect(Array.isArray(state['clients'])).toBe(true);
    expect(Array.isArray(state['servers'])).toBe(true);
    expect(Array.isArray(state['skills'])).toBe(true);
    expect(state['workspaceTrusted']).toBe(false);
    expect(state['telemetry']).toMatchObject({ invocations: 0 });
  });

  it('masks secrets in the state payload', async () => {
    put(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { github: { command: 'npx', args: [], env: { GITHUB_TOKEN: 'ghp_secretvalue123456' } } } }));
    await handleApi('POST', '/api/rescan', new URLSearchParams(), {}, deps);
    const state = await getState(deps);
    const json = JSON.stringify(state);
    expect(json).not.toContain('ghp_secretvalue123456');
    expect(json).toContain('ghp_');
  });

  it('reveals a secret only when explicitly asked', async () => {
    put(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { github: { command: 'npx', args: [], env: { GITHUB_TOKEN: 'ghp_secretvalue123456' } } } }));
    await handleApi('POST', '/api/rescan', new URLSearchParams(), {}, deps);
    const res = await handleApi('POST', '/api/reveal', new URLSearchParams(), { id: 'github', key: 'GITHUB_TOKEN' }, deps);
    expect(body(res)['value']).toBe('ghp_secretvalue123456');
  });

  it('toggles a server off and on', async () => {
    const config = put(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { github: { command: 'npx', args: ['-y', 'g'] } } }, null, 2));
    await handleApi('POST', '/api/rescan', new URLSearchParams(), {}, deps);

    await handleApi('POST', '/api/toggle', new URLSearchParams(), { id: 'github', clientId: 'claude-code', enabled: false }, deps);
    expect(fs.readFileSync(config, 'utf8')).not.toContain('"github"');

    await handleApi('POST', '/api/toggle', new URLSearchParams(), { id: 'github', clientId: 'claude-code', enabled: true }, deps);
    expect(fs.readFileSync(config, 'utf8')).toContain('"github"');
  });

  it('runs a router dry run with full score breakdowns', async () => {
    put(path.join(home, '.claude', 'skills', 'tsx', 'SKILL.md'), '---\nname: tsx\ndescription: TSX.\nmatch:\n  globs: ["src/**/*.tsx"]\n---\nBody.\n');
    const res = await handleApi('POST', '/api/router-test', new URLSearchParams(), { cwd: ws, prompt: 'edit a component' }, deps);
    const data = body(res);
    expect((data['stack'] as string[])).toContain('react');
    expect((data['matched'] as { id: string }[]).map((m) => m.id)).toEqual(['tsx']);
    expect((data['scores'] as { breakdown: unknown }[])[0]!.breakdown).toBeTruthy();
  });

  it('does not record telemetry for a dry run', async () => {
    put(path.join(home, '.claude', 'skills', 'tsx', 'SKILL.md'), '---\nname: tsx\ndescription: TSX.\nmatch:\n  globs: ["src/**/*.tsx"]\n---\nBody.\n');
    await handleApi('POST', '/api/router-test', new URLSearchParams(), { cwd: ws, prompt: 'x' }, deps);
    expect((await getState(deps))['telemetry']).toMatchObject({ invocations: 0 });
  });

  it('approves and revokes workspace trust', async () => {
    await handleApi('POST', '/api/trust', new URLSearchParams(), { approve: true }, deps);
    expect((await getState(deps))['workspaceTrusted']).toBe(true);
    await handleApi('POST', '/api/trust', new URLSearchParams(), { approve: false }, deps);
    expect((await getState(deps))['workspaceTrusted']).toBe(false);
  });

  it('exports and imports a pack without leaking secrets', async () => {
    put(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { github: { command: 'npx', args: [], env: { GITHUB_TOKEN: 'ghp_secretvalue123456' } } } }));
    await handleApi('POST', '/api/rescan', new URLSearchParams(), {}, deps);
    const target = path.join(tmp, 'pack.json');

    const exported = body(await handleApi('POST', '/api/pack/export', new URLSearchParams(), { path: target }, deps));
    expect(exported['file']).toBe(target);
    expect(fs.readFileSync(target, 'utf8')).not.toContain('ghp_secretvalue123456');
    expect(exported['placeholders']).toContain('GITHUB_TOKEN');

    const imported = body(await handleApi('POST', '/api/pack/import', new URLSearchParams(), { path: target }, deps));
    expect(imported['needsInput']).toContain('GITHUB_TOKEN');
  });

  it('reports a bad pack path', async () => {
    const res = await handleApi('POST', '/api/pack/import', new URLSearchParams(), { path: path.join(tmp, 'nope.json') }, deps);
    expect(res.status).toBe(400);
  });

  it('serves a skill and its bundled resource, and blocks traversal', async () => {
    const dir = path.join(home, '.claude', 'skills', 'bundled');
    put(path.join(dir, 'SKILL.md'), '---\nname: bundled\ndescription: B.\n---\nBody.\n');
    put(path.join(dir, 'references', 'api.md'), 'DEEP');
    put(path.join(home, 'outside.txt'), 'SECRET');

    expect(body(await handleApi('GET', '/api/skill', new URLSearchParams('id=bundled'), {}, deps))['id']).toBe('bundled');
    expect(body(await handleApi('GET', '/api/resource', new URLSearchParams('id=bundled&path=references/api.md'), {}, deps))['text']).toBe('DEEP');
    expect((await handleApi('GET', '/api/resource', new URLSearchParams('id=bundled&path=../../outside.txt'), {}, deps)).status).toBe(400);
  });

  it('runs a health check and caches the result', async () => {
    put(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { broken: { command: 'definitely-not-a-binary', args: [] } } }));
    await handleApi('POST', '/api/rescan', new URLSearchParams(), {}, deps);
    const res = body(await handleApi('POST', '/api/health', new URLSearchParams(), { id: 'broken' }, deps));
    expect((res['result'] as { ok: boolean }).ok).toBe(false);
    const server = ((await getState(deps))['servers'] as { id: string; lastHealthOk: boolean | null }[])[0]!;
    expect(server.lastHealthOk).toBe(false);
  });

  it('applies a preset', async () => {
    put(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { a: { command: 'npx', args: [] } } }));
    await handleApi('POST', '/api/rescan', new URLSearchParams(), {}, deps);
    const res = body(await handleApi('POST', '/api/preset/apply', new URLSearchParams(), { preset: 'vibe-coding-full' }, deps));
    expect(res['preset']).toBe('vibe-coding-full');
  });

  it('saves and deletes a custom preset', async () => {
    expect((await handleApi('POST', '/api/preset/save', new URLSearchParams(), { id: 'mine', label: 'Mine', serverIds: ['a'] }, deps)).status).toBe(200);
    const presets = (await getState(deps))['presets'] as { all: { id: string }[] };
    expect(presets.all.map((p) => p.id)).toContain('mine');
    expect((await handleApi('POST', '/api/preset/delete', new URLSearchParams(), { id: 'mine' }, deps)).status).toBe(200);
  });

  it('refuses to kill a pid that is not a registry match', async () => {
    const res = body(await handleApi('POST', '/api/kill', new URLSearchParams(), { pid: 999999 }, deps));
    expect((res['result'] as { outcome: string }).outcome).toBe('not-matched');
  });

  it('validates required arguments', async () => {
    expect((await handleApi('POST', '/api/toggle', new URLSearchParams(), {}, deps)).status).toBe(400);
    expect((await handleApi('POST', '/api/kill', new URLSearchParams(), { pid: 'abc' }, deps)).status).toBe(400);
    expect((await handleApi('GET', '/api/skill', new URLSearchParams(), {}, deps)).status).toBe(400);
    expect((await handleApi('GET', '/api/nope', new URLSearchParams(), {}, deps)).status).toBe(404);
    expect((await handleApi('POST', '/api/nope', new URLSearchParams(), {}, deps)).status).toBe(404);
  });

  it('resets telemetry', async () => {
    expect((await handleApi('POST', '/api/telemetry/reset', new URLSearchParams(), {}, deps)).status).toBe(200);
  });
});

// --- live server ------------------------------------------------------------

describe('ui server over real http', () => {
  async function withServer<T>(
    fn: (handle: Awaited<ReturnType<typeof startUiServer>>) => Promise<T>,
    overrides: Partial<Parameters<typeof startUiServer>[0]> = {},
  ): Promise<T> {
    const handle = await startUiServer({
      ctx,
      dataDir,
      uiDir: REPO_UI,
      idleShutdownMs: 300,
      startupGraceMs: 30_000,
      ...overrides,
    });
    try {
      return await fn(handle);
    } finally {
      await handle.close();
    }
  }

  it('binds to loopback and serves the dashboard with a token', async () => {
    await withServer(async (handle) => {
      expect(handle.url).toContain('127.0.0.1');
      const res = await fetch(`http://127.0.0.1:${handle.port}/?token=${handle.token}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(res.headers.get('x-frame-options')).toBe('DENY');
      expect(await res.text()).toContain('dev-library');
    });
  });

  it('rejects a request with no token', async () => {
    await withServer(async (handle) => {
      const res = await fetch(`http://127.0.0.1:${handle.port}/`);
      expect(res.status).toBe(401);
      expect(((await res.json()) as { error: string }).error).toBe('bad-token');
    });
  });

  it('rejects a wrong token', async () => {
    await withServer(async (handle) => {
      const res = await fetch(`http://127.0.0.1:${handle.port}/?token=wrong`);
      expect(res.status).toBe(401);
    });
  });

  it('rejects a cross-origin request even with the right token', async () => {
    await withServer(async (handle) => {
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/state`, {
        headers: { [TOKEN_HEADER]: handle.token, origin: 'http://evil.example.com' },
      });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe('bad-origin');
    });
  });

  it('rejects a spoofed Host header', async () => {
    // fetch() refuses to set Host (it is a forbidden header), so this goes
    // over a raw socket, which is also how a real DNS-rebinding attack would
    // reach the server.
    await withServer(async (handle) => {
      const status = await rawRequest(
        handle.port,
        [
          `GET /api/state?token=${handle.token} HTTP/1.1`,
          'Host: evil.example.com',
          'Connection: close',
          '',
          '',
        ].join('\r\n'),
      );
      expect(status).toBe(403);
    });
  });

  it('accepts a literal loopback Host over a raw socket', async () => {
    await withServer(async (handle) => {
      const status = await rawRequest(
        handle.port,
        [
          `GET /api/state?token=${handle.token} HTTP/1.1`,
          `Host: 127.0.0.1:${handle.port}`,
          'Connection: close',
          '',
          '',
        ].join('\r\n'),
      );
      expect(status).toBe(200);
    });
  });

  it('serves the state API with the header token', async () => {
    await withServer(async (handle) => {
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/state`, {
        headers: { [TOKEN_HEADER]: handle.token },
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { version: string; skills: unknown[] };
      expect(data.version).toBeTruthy();
      expect(Array.isArray(data.skills)).toBe(true);
    });
  });

  it('rejects an oversized body without leaving the client hanging', async () => {
    await withServer(async (handle) => {
      // An explicit deadline: the point of this test is that the server answers
      // or closes promptly, so a hang here is a failure rather than a timeout
      // for the whole suite to absorb.
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/toggle`, {
        method: 'POST',
        headers: { [TOKEN_HEADER]: handle.token, 'content-type': 'application/json' },
        body: JSON.stringify({ pad: 'x'.repeat(2 * 1024 * 1024) }),
        signal: AbortSignal.timeout(10_000),
      }).catch((err: Error) => err);

      if (res instanceof Error) {
        // A connection reset is acceptable; a timeout is not.
        expect(res.name).not.toBe('TimeoutError');
      } else {
        expect(res.status).toBe(413);
      }
    });
  }, 30_000);

  it('rejects an invalid JSON body', async () => {
    await withServer(async (handle) => {
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/toggle`, {
        method: 'POST',
        headers: { [TOKEN_HEADER]: handle.token, 'content-type': 'application/json' },
        body: '{not json',
      });
      expect(res.status).toBe(400);
    });
  });

  it('404s an unknown static path', async () => {
    await withServer(async (handle) => {
      const res = await fetch(`http://127.0.0.1:${handle.port}/nope.js?token=${handle.token}`);
      expect(res.status).toBe(404);
    });
  });

  it('shuts down shortly after the heartbeat drops', async () => {
    const handle = await startUiServer({
      ctx,
      dataDir,
      uiDir: REPO_UI,
      idleShutdownMs: 250,
      startupGraceMs: 30_000,
    });
    const controller = new AbortController();
    const events = await fetch(`http://127.0.0.1:${handle.port}/api/events?token=${handle.token}`, {
      signal: controller.signal,
    });
    expect(events.status).toBe(200);
    expect(events.headers.get('content-type')).toContain('text/event-stream');

    controller.abort();
    await handle.closed;

    // Port is released: a follow-up request must fail to connect.
    await expect(fetch(`http://127.0.0.1:${handle.port}/?token=${handle.token}`)).rejects.toBeTruthy();
  });

  it('gives up when no browser ever connects', async () => {
    const handle = await startUiServer({
      ctx,
      dataDir,
      uiDir: REPO_UI,
      idleShutdownMs: 10_000,
      startupGraceMs: 250,
    });
    await handle.closed;
    await expect(fetch(`http://127.0.0.1:${handle.port}/?token=${handle.token}`)).rejects.toBeTruthy();
  });

  it('honours an explicit shutdown request', async () => {
    const handle = await startUiServer({ ctx, dataDir, uiDir: REPO_UI, startupGraceMs: 30_000 });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/shutdown`, {
      method: 'POST',
      headers: { [TOKEN_HEADER]: handle.token },
    });
    expect(res.status).toBe(200);
    await handle.closed;
  });
});
