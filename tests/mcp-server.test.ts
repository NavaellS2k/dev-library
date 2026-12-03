import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FALLBACK_PROTOCOL,
  negotiateProtocol,
  PREFERRED_PROTOCOL,
  SUPPORTED_PROTOCOLS,
} from '../src/mcp-server/protocol.js';
import {
  handleMessage,
  readBundledResource,
  Session,
  type ServeOptions,
} from '../src/mcp-server/serve.js';
import { listTools, toolsListPayload } from '../src/mcp-server/tools.js';
import { estimateJsonTokens } from '../src/tokens.js';
import type { OsContext } from '../src/os-context.js';
import type { SkillRecord } from '../src/types.js';
import { VERSION } from '../src/version.js';

let tmp: string;
let home: string;
let dataDir: string;
let ws: string;
let ctx: OsContext;
let opts: ServeOptions;
let logs: string[];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devlib-mcp-'));
  home = path.join(tmp, 'home');
  dataDir = path.join(home, '.dev-library');
  ws = path.join(tmp, 'proj');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ dependencies: { react: '^18' } }));
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'src', 'a.tsx'), 'x');
  ctx = { platform: 'linux', homedir: home, cwd: ws, env: {} };
  logs = [];
  opts = { ctx, dataDir, clientId: 'claude-code', write: () => {}, log: (m) => logs.push(m) };
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function put(file: string, content: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function writeSkill(id: string, body: string, extra = ''): void {
  put(
    path.join(home, '.claude', 'skills', id, 'SKILL.md'),
    `---\nname: ${id}\ndescription: Skill ${id}.\n${extra}---\n\n${body}\n`,
  );
}

function req(method: string, params?: Record<string, unknown>, id: number | null = 1): string {
  return JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
}

function resultOf(res: unknown): Record<string, unknown> {
  return (res as { result: Record<string, unknown> }).result;
}

function textOf(res: unknown): string {
  const content = resultOf(res)['content'] as { type: string; text: string }[];
  return content.map((c) => c.text).join('\n');
}

describe('tool surface', () => {
  it('exposes exactly two tools', () => {
    expect(listTools().map((t) => t.name)).toEqual(['devlib_read', 'devlib_resolve']);
  });

  it('keeps the combined schema under the 350 estimated-token budget', () => {
    const tokens = estimateJsonTokens(toolsListPayload());
    expect(tokens).toBeLessThan(350);
  });

  it('orders tools deterministically for prompt-cache stability', () => {
    expect(listTools().map((t) => t.name)).toEqual([...listTools()].map((t) => t.name).sort());
  });

  it('carries cache hint metadata', () => {
    for (const tool of listTools()) {
      expect(tool._meta).toMatchObject({ cacheScope: 'session' });
      expect(typeof tool._meta!['ttlMs']).toBe('number');
    }
  });

  it('declares the documented required arguments', () => {
    const byName = new Map(listTools().map((t) => [t.name, t]));
    expect(byName.get('devlib_resolve')!.inputSchema['required']).toEqual(['cwd', 'task_hint']);
    expect(byName.get('devlib_read')!.inputSchema['required']).toEqual(['skill_ids']);
  });
});

describe('protocol negotiation', () => {
  it('agrees to a version it knows', () => {
    expect(negotiateProtocol(FALLBACK_PROTOCOL)).toBe(FALLBACK_PROTOCOL);
    expect(negotiateProtocol('2025-06-18')).toBe('2025-06-18');
  });

  it('falls back to the preferred version for anything unknown', () => {
    expect(negotiateProtocol('1999-01-01')).toBe(PREFERRED_PROTOCOL);
    expect(negotiateProtocol(undefined)).toBe(PREFERRED_PROTOCOL);
    expect(negotiateProtocol(42)).toBe(PREFERRED_PROTOCOL);
  });

  it('lists both the preferred and fallback revisions', () => {
    expect(SUPPORTED_PROTOCOLS).toContain(PREFERRED_PROTOCOL);
    expect(SUPPORTED_PROTOCOLS).toContain(FALLBACK_PROTOCOL);
    expect(SUPPORTED_PROTOCOLS[0]).toBe(PREFERRED_PROTOCOL);
  });
});

describe('JSON-RPC handling', () => {
  it('answers initialize with negotiated version and server info', async () => {
    const res = await handleMessage(
      req('initialize', { protocolVersion: FALLBACK_PROTOCOL }),
      opts,
      new Session(),
    );
    const r = resultOf(res);
    expect(r['protocolVersion']).toBe(FALLBACK_PROTOCOL);
    expect(r['serverInfo']).toMatchObject({ name: 'dev-library', version: VERSION });
    expect(r['capabilities']).toMatchObject({ tools: {} });
  });

  it('returns the tool list', async () => {
    const res = await handleMessage(req('tools/list'), opts, new Session());
    expect((resultOf(res)['tools'] as unknown[]).length).toBe(2);
  });

  it('answers ping and empty resource/prompt lists', async () => {
    expect(resultOf(await handleMessage(req('ping'), opts, new Session()))).toEqual({});
    expect(resultOf(await handleMessage(req('resources/list'), opts, new Session()))).toEqual({ resources: [] });
    expect(resultOf(await handleMessage(req('prompts/list'), opts, new Session()))).toEqual({ prompts: [] });
  });

  it('ignores notifications', async () => {
    expect(await handleMessage(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), opts, new Session())).toBeNull();
    expect(await handleMessage(JSON.stringify({ jsonrpc: '2.0', method: 'whatever' }), opts, new Session())).toBeNull();
  });

  it('reports a parse error for malformed JSON', async () => {
    const res = await handleMessage('{not json', opts, new Session());
    expect((res as { error: { code: number } }).error.code).toBe(-32700);
  });

  it('reports method not found for an unknown request', async () => {
    const res = await handleMessage(req('does/not/exist'), opts, new Session());
    expect((res as { error: { code: number } }).error.code).toBe(-32601);
  });

  it('reports an unknown tool', async () => {
    const res = await handleMessage(req('tools/call', { name: 'nope', arguments: {} }), opts, new Session());
    expect((res as { error: { code: number } }).error.code).toBe(-32602);
  });
});

describe('devlib_resolve', () => {
  it('returns matched skills and structured telemetry', async () => {
    writeSkill('tsx-rules', 'Use strict props.', 'match:\n  globs: ["src/**/*.tsx"]\n');
    const res = await handleMessage(
      req('tools/call', { name: 'devlib_resolve', arguments: { cwd: ws, task_hint: 'edit a component' } }),
      opts,
      new Session(),
    );
    expect(textOf(res)).toContain('Use strict props.');
    const structured = resultOf(res)['structuredContent'] as Record<string, unknown>;
    expect((structured['matched'] as { id: string }[]).map((m) => m.id)).toEqual(['tsx-rules']);
    expect(structured['stack']).toContain('react');
    expect(typeof structured['injectedTokens']).toBe('number');
  });

  it('says so plainly when nothing applies', async () => {
    writeSkill('cobol-rules', 'COBOL.', 'match:\n  stack: [cobol]\n  keywords: [copybook]\n');
    const res = await handleMessage(
      req('tools/call', { name: 'devlib_resolve', arguments: { cwd: ws, task_hint: 'add a button' } }),
      opts,
      new Session(),
    );
    expect(textOf(res)).toContain('No skills apply');
  });

  it('does not re-inject the same body twice in one session', async () => {
    writeSkill('tsx-rules', 'Body text here.', 'match:\n  globs: ["src/**/*.tsx"]\n');
    const session = new Session();
    const first = await handleMessage(
      req('tools/call', { name: 'devlib_resolve', arguments: { cwd: ws, task_hint: 'a' } }),
      opts,
      session,
    );
    expect(textOf(first)).toContain('Body text here.');
    const second = await handleMessage(
      req('tools/call', { name: 'devlib_resolve', arguments: { cwd: ws, task_hint: 'a' } }),
      opts,
      session,
    );
    expect(textOf(second)).not.toContain('Body text here.');
    expect(textOf(second)).toContain('Available on request');
  });

  it('honours a max_tokens argument', async () => {
    writeSkill('big', 'X'.repeat(8000), 'match:\n  globs: ["src/**/*.tsx"]\n');
    const res = await handleMessage(
      req('tools/call', { name: 'devlib_resolve', arguments: { cwd: ws, task_hint: 'a', max_tokens: 50 } }),
      opts,
      new Session(),
    );
    expect(textOf(res)).toContain('Available on request');
  });

  it('falls back to the process cwd when none is given', async () => {
    writeSkill('tsx-rules', 'Body.', 'match:\n  globs: ["src/**/*.tsx"]\n');
    const res = await handleMessage(
      req('tools/call', { name: 'devlib_resolve', arguments: { task_hint: 'a' } }),
      opts,
      new Session(),
    );
    expect(textOf(res)).toContain('Body.');
  });
});

describe('devlib_read', () => {
  it('returns full skill bodies by id', async () => {
    writeSkill('one', 'Full body one.');
    writeSkill('two', 'Full body two.');
    const res = await handleMessage(
      req('tools/call', { name: 'devlib_read', arguments: { skill_ids: ['one', 'two'] } }),
      opts,
      new Session(),
    );
    const text = textOf(res);
    expect(text).toContain('Full body one.');
    expect(text).toContain('Full body two.');
  });

  it('reports unknown ids without failing the call', async () => {
    writeSkill('one', 'Body.');
    const res = await handleMessage(
      req('tools/call', { name: 'devlib_read', arguments: { skill_ids: ['one', 'ghost'] } }),
      opts,
      new Session(),
    );
    expect(textOf(res)).toContain('not found');
    expect(textOf(res)).toContain('ghost');
  });

  it('requires at least one id', async () => {
    const res = await handleMessage(
      req('tools/call', { name: 'devlib_read', arguments: { skill_ids: [] } }),
      opts,
      new Session(),
    );
    expect(resultOf(res)['isError']).toBe(true);
  });

  it('reads a bundled level-3 reference on demand', async () => {
    writeSkill('bundled', 'Short body.');
    put(path.join(home, '.claude', 'skills', 'bundled', 'references', 'api.md'), 'DEEP REFERENCE');
    const res = await handleMessage(
      req('tools/call', {
        name: 'devlib_read',
        arguments: { skill_ids: ['bundled'], resource_path: 'references/api.md' },
      }),
      opts,
      new Session(),
    );
    expect(textOf(res)).toContain('DEEP REFERENCE');
  });

  it('withholds content from an untrusted workspace skill', async () => {
    put(
      path.join(ws, '.agents', 'skills', 'local', 'SKILL.md'),
      '---\nname: local\ndescription: Local.\n---\nSECRET LOCAL BODY\n',
    );
    const res = await handleMessage(
      req('tools/call', { name: 'devlib_read', arguments: { skill_ids: ['local'] } }),
      opts,
      new Session(),
    );
    expect(textOf(res)).not.toContain('SECRET LOCAL BODY');
    expect(textOf(res)).toContain('untrusted workspace');
  });
});

describe('readBundledResource path traversal protection', () => {
  function skill(over: Partial<SkillRecord> = {}): SkillRecord {
    return {
      schema_version: 1, id: 's', name: 's', summary: 'x', mode: 'auto', priority: 50,
      match: {}, source: 'skill-md',
      path: path.join(tmp, 'bundle', 'SKILL.md'),
      dir: path.join(tmp, 'bundle'),
      contentHash: 'h', estimatedTokens: 1, bodyLines: 1, resources: [],
      scope: 'global', workspaceRoot: null, warnings: [], audit: [], quarantined: false,
      ...over,
    };
  }

  beforeEach(() => {
    put(path.join(tmp, 'bundle', 'references', 'ok.md'), 'INSIDE');
    put(path.join(tmp, 'outside-secret.txt'), 'OUTSIDE SECRET');
  });

  it('reads a file inside the bundle', () => {
    const res = readBundledResource(skill(), 'references/ok.md');
    expect(res).toEqual({ ok: true, text: 'INSIDE' });
  });

  it('rejects ../ traversal', () => {
    const res = readBundledResource(skill(), '../outside-secret.txt');
    expect(res.ok).toBe(false);
    expect((res as { error: string }).error).toMatch(/\.\./);
  });

  it('rejects nested traversal and backslash variants', () => {
    expect(readBundledResource(skill(), 'references/../../outside-secret.txt').ok).toBe(false);
    expect(readBundledResource(skill(), '..\\outside-secret.txt').ok).toBe(false);
  });

  it('rejects absolute posix and windows paths', () => {
    expect(readBundledResource(skill(), '/etc/passwd').ok).toBe(false);
    expect(readBundledResource(skill(), 'C:\\Windows\\win.ini').ok).toBe(false);
  });

  it('rejects a symlink that escapes the bundle', () => {
    const link = path.join(tmp, 'bundle', 'references', 'escape.md');
    fs.symlinkSync(path.join(tmp, 'outside-secret.txt'), link);
    const res = readBundledResource(skill(), 'references/escape.md');
    expect(res.ok).toBe(false);
    expect((res as { error: string }).error).toMatch(/outside the skill folder/);
  });

  it('rejects an empty path and a skill with no bundle', () => {
    expect(readBundledResource(skill(), '   ').ok).toBe(false);
    expect(readBundledResource(skill({ dir: null }), 'references/ok.md').ok).toBe(false);
  });

  it('refuses bundled files from a quarantined skill', () => {
    expect(readBundledResource(skill({ quarantined: true }), 'references/ok.md').ok).toBe(false);
  });

  it('reports a missing file clearly', () => {
    const res = readBundledResource(skill(), 'references/nope.md');
    expect((res as { error: string }).error).toMatch(/not found/);
  });
});
