import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseToml } from 'smol-toml';
import { buildAdapters, clientMarkers, detectClients } from '../../src/adapters/index.js';
import { parseServerEntry } from '../../src/adapters/types.js';
import { parseJsonc } from '../../src/jsonc.js';
import { normalizePlatform, type OsContext } from '../../src/os-context.js';
import type { ServerDef } from '../../src/types.js';

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devlib-adapters-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function write(rel: string, content: string): string {
  const full = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

const devlib: ServerDef = {
  transport: 'stdio',
  command: 'node',
  args: ['/abs/dist/cli.js', 'serve'],
  env: {},
  resolvedBinaryPath: '/usr/bin/node',
};

describe('parseServerEntry', () => {
  it('detects stdio', () => {
    expect(parseServerEntry({ command: 'npx', args: ['-y', 'x'], env: { A: 'b' } })).toEqual({
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'x'],
      env: { A: 'b' },
    });
  });

  it('detects http and prefers url over command', () => {
    expect(parseServerEntry({ type: 'http', url: 'https://x/mcp', headers: { A: 'b' } })).toEqual({
      transport: 'http',
      url: 'https://x/mcp',
      headers: { A: 'b' },
    });
  });

  it('understands Zed’s older nested command shape', () => {
    expect(parseServerEntry({ command: { path: 'uvx', args: ['srv'] } })).toEqual({
      transport: 'stdio',
      command: 'uvx',
      args: ['srv'],
      env: {},
    });
  });

  it('coerces non-string env values rather than dropping them', () => {
    const def = parseServerEntry({ command: 'x', env: { PORT: 8080, DEBUG: true } });
    expect(def).toMatchObject({ env: { PORT: '8080', DEBUG: 'true' } });
  });

  it('rejects junk', () => {
    expect(parseServerEntry(null)).toBeNull();
    expect(parseServerEntry('nope')).toBeNull();
    expect(parseServerEntry({})).toBeNull();
    expect(parseServerEntry({ command: '' })).toBeNull();
  });
});

describe('mcpServers clients', () => {
  it('reads, upserts and removes while preserving other settings', () => {
    const file = write(
      'claude.json',
      JSON.stringify({ numStartups: 7, mcpServers: { github: { command: 'npx', args: ['-y', 'g'] } } }, null, 2),
    );
    const a = buildAdapters()['claude-code'];

    const before = a.read(file);
    expect(before.exists).toBe(true);
    expect(before.servers['github']).toMatchObject({ transport: 'stdio', command: 'npx' });

    a.upsert(file, 'dev-library', devlib);
    const after = a.read(file);
    expect(Object.keys(after.servers).sort()).toEqual(['dev-library', 'github']);
    expect(after.servers['dev-library']).toMatchObject({ command: '/usr/bin/node' });
    expect(parseJsonc<{ numStartups: number }>(fs.readFileSync(file, 'utf8')).numStartups).toBe(7);

    a.remove(file, 'dev-library');
    expect(Object.keys(a.read(file).servers)).toEqual(['github']);
    expect(parseJsonc<{ numStartups: number }>(fs.readFileSync(file, 'utf8')).numStartups).toBe(7);
  });

  it('writes the absolute resolved binary path, not the bare command', () => {
    const file = write('c.json', '{}');
    buildAdapters().cursor.upsert(file, 'dev-library', devlib);
    expect(fs.readFileSync(file, 'utf8')).toContain('/usr/bin/node');
  });

  it('creates the file content when the config is absent', () => {
    const file = path.join(tmp, 'new', 'mcp.json');
    const a = buildAdapters().cursor;
    expect(a.read(file).exists).toBe(false);
    a.upsert(file, 'dev-library', devlib);
    expect(a.read(file).servers['dev-library']).toBeTruthy();
  });

  it('reports a parse error instead of pretending the file is empty', () => {
    const file = write('bad.json', '{ this is not json');
    const res = buildAdapters().cursor.read(file);
    expect(res.exists).toBe(true);
    expect(res.parseError).toBeTruthy();
    expect(res.servers).toEqual({});
  });

  it('round-trips an http entry byte-faithfully via rawShape', () => {
    const original = { type: 'http', url: 'https://api.example.com/mcp', headers: { 'X-Key': 'abc' }, custom: 'keep' };
    const file = write('h.json', JSON.stringify({ mcpServers: { remote: original } }, null, 2));
    const a = buildAdapters()['claude-code'];
    const read = a.read(file);
    const def = read.servers['remote']!;
    const shape = read.rawShapes['remote']!;

    a.remove(file, 'remote');
    expect(a.read(file).servers['remote']).toBeUndefined();

    a.upsert(file, 'remote', def, shape);
    const restored = parseJsonc<{ mcpServers: Record<string, unknown> }>(fs.readFileSync(file, 'utf8'));
    expect(restored.mcpServers['remote']).toEqual(original);
  });
});

describe('vscode adapter', () => {
  it('uses the servers root key and tags transports', () => {
    const a = buildAdapters().vscode;
    expect(a.rootKey).toBe('servers');
    expect(a.toolCap).toBe(128);
    expect(a.toolCapKind).toBe('hard');

    const file = write('mcp.json', '{\n  // vscode comment\n  "servers": {}\n}\n');
    a.upsert(file, 'dev-library', devlib);
    const raw = fs.readFileSync(file, 'utf8');
    expect(raw).toContain('// vscode comment');
    const parsed = parseJsonc<{ servers: Record<string, { type: string }> }>(raw);
    expect(parsed.servers['dev-library']!.type).toBe('stdio');

    a.upsert(file, 'remote', { transport: 'http', url: 'https://x/mcp', headers: {} });
    const parsed2 = parseJsonc<{ servers: Record<string, { type: string; url?: string }> }>(
      fs.readFileSync(file, 'utf8'),
    );
    expect(parsed2.servers['remote']!.type).toBe('http');
    expect(parsed2.servers['remote']!.url).toBe('https://x/mcp');
  });

  it('adds type:http to a rawShape that lacks it', () => {
    const file = write('mcp.json', '{"servers":{}}');
    buildAdapters().vscode.upsert(
      file,
      'remote',
      { transport: 'http', url: 'https://x/mcp', headers: {} },
      { url: 'https://x/mcp' },
    );
    const parsed = parseJsonc<{ servers: Record<string, { type: string }> }>(
      fs.readFileSync(file, 'utf8'),
    );
    expect(parsed.servers['remote']!.type).toBe('http');
  });
});

describe('zed adapter', () => {
  it('uses context_servers and the source:custom shape', () => {
    const a = buildAdapters().zed;
    expect(a.rootKey).toBe('context_servers');
    const file = write('settings.json', '{\n  "theme": "One Dark",\n  "context_servers": {}\n}\n');
    a.upsert(file, 'dev-library', devlib);
    const parsed = parseJsonc<{
      theme: string;
      context_servers: Record<string, { source: string; command: string }>;
    }>(fs.readFileSync(file, 'utf8'));
    expect(parsed.theme).toBe('One Dark');
    expect(parsed.context_servers['dev-library']!.source).toBe('custom');
    expect(parsed.context_servers['dev-library']!.command).toBe('/usr/bin/node');
  });

  it('reads Zed’s legacy nested command form', () => {
    const file = write(
      'settings.json',
      JSON.stringify({ context_servers: { old: { command: { path: 'uvx', args: ['s'] } } } }),
    );
    expect(buildAdapters().zed.read(file).servers['old']).toMatchObject({ command: 'uvx' });
  });
});

describe('codex toml adapter', () => {
  it('reads and writes TOML while preserving comments', () => {
    const a = buildAdapters().codex;
    expect(a.format).toBe('toml');
    expect(a.rootKey).toBe('mcp_servers');

    const file = write(
      'config.toml',
      '# my codex config\nmodel = "o3"\n\n[mcp_servers.github]\ncommand = "npx"\nargs = ["-y", "g"]\n',
    );
    expect(a.read(file).servers['github']).toMatchObject({ command: 'npx', args: ['-y', 'g'] });

    a.upsert(file, 'dev-library', devlib);
    const raw = fs.readFileSync(file, 'utf8');
    expect(raw).toContain('# my codex config');
    const parsed = parseToml(raw) as { model: string; mcp_servers: Record<string, unknown> };
    expect(parsed.model).toBe('o3');
    expect(Object.keys(parsed.mcp_servers).sort()).toEqual(['dev-library', 'github']);

    a.remove(file, 'dev-library');
    expect(Object.keys(a.read(file).servers)).toEqual(['github']);
    expect(fs.readFileSync(file, 'utf8')).toContain('# my codex config');
  });

  it('supports disabled_tools gating', () => {
    const a = buildAdapters().codex;
    const file = write('config.toml', '[mcp_servers.x]\ncommand = "node"\n');
    a.setDisabledTools!(file, 'x', ['danger', 'other']);
    expect(a.read(file).disabledTools['x']).toEqual(['danger', 'other']);
    const parsed = parseToml(fs.readFileSync(file, 'utf8')) as {
      mcp_servers: Record<string, { disabled_tools: string[] }>;
    };
    expect(parsed.mcp_servers['x']!.disabled_tools).toEqual(['danger', 'other']);
  });

  it('preserves disabled_tools across an unrelated upsert', () => {
    const a = buildAdapters().codex;
    const file = write('config.toml', '[mcp_servers.x]\ncommand = "node"\ndisabled_tools = ["d"]\n');
    a.upsert(file, 'x', { transport: 'stdio', command: 'bun', args: [], env: {} });
    expect(a.read(file).disabledTools['x']).toEqual(['d']);
  });
});

describe('windsurf disabledTools', () => {
  it('reads and writes the per-server disable list', () => {
    const a = buildAdapters().windsurf;
    expect(a.supportsDisabledTools).toBe(true);
    expect(a.toolCap).toBe(100);
    const file = write(
      'mcp_config.json',
      JSON.stringify({ mcpServers: { s: { command: 'node', disabledTools: ['a'] } } }, null, 2),
    );
    expect(a.read(file).disabledTools['s']).toEqual(['a']);
    a.setDisabledTools!(file, 's', ['a', 'b']);
    expect(a.read(file).disabledTools['s']).toEqual(['a', 'b']);
    a.setDisabledTools!(file, 's', []);
    expect(a.read(file).disabledTools['s']).toBeUndefined();
  });
});

describe('write-protected clients', () => {
  it('refuses to patch clients whose MCP schema we do not edit', () => {
    const file = write('opencode.json', '{}');
    const a = buildAdapters().opencode;
    expect(a.canWriteMcp).toBe(false);
    expect(() => a.upsert(file, 'dev-library', devlib)).toThrow(/does not patch/);
    expect(() => a.remove(file, 'dev-library')).toThrow(/does not patch/);
  });

  it('still reads their configs', () => {
    const file = write('opencode.json', JSON.stringify({ mcp: { s: { command: 'node' } } }));
    expect(buildAdapters().opencode.read(file).servers['s']).toMatchObject({ command: 'node' });
  });
});

describe('capability metadata', () => {
  it('flags hook-capable and lazy-tool clients', () => {
    const a = buildAdapters();
    expect(a['claude-code'].hooksCapable).toBe(true);
    expect(a['claude-code'].nativeLazyTools).toBe(true);
    expect(a.cursor.nativeLazyTools).toBe(true);
    expect(a.cursor.toolCapKind).toBe('soft');
    expect(a.vscode.hooksCapable).toBe(false);
    expect(a['claude-desktop'].requiresRestart).toBe(true);
  });

  it('covers all 13 clients', () => {
    expect(Object.keys(buildAdapters())).toHaveLength(13);
  });
});

describe('detectClients', () => {
  // Detection reads the real filesystem, so the context's platform has to match
  // the host or the path table builds strings that do not line up with the
  // directories the test just created.
  function ctxWithHome(home: string): OsContext {
    return { platform: normalizePlatform(process.platform), homedir: home, cwd: tmp, env: {} };
  }

  it('reports nothing detected on a bare home directory', () => {
    const home = path.join(tmp, 'empty-home');
    fs.mkdirSync(home, { recursive: true });
    expect(detectClients(ctxWithHome(home)).every((c) => !c.detected)).toBe(true);
  });

  it('detects a client from its marker directory alone', () => {
    const home = path.join(tmp, 'home2');
    fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
    const cursor = detectClients(ctxWithHome(home)).find((c) => c.id === 'cursor')!;
    expect(cursor.detected).toBe(true);
    expect(cursor.configs).toEqual([]);
  });

  it('detects a client from an existing config and lists it', () => {
    const home = path.join(tmp, 'home3');
    const cfg = path.join(home, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(cfg), { recursive: true });
    fs.writeFileSync(cfg, '');
    const codex = detectClients(ctxWithHome(home)).find((c) => c.id === 'codex')!;
    expect(codex.detected).toBe(true);
    expect(codex.configs).toContain(cfg);
  });

  it('resolves workspace-relative config and rule paths', () => {
    const home = path.join(tmp, 'home4');
    fs.mkdirSync(home, { recursive: true });
    const ws = path.join(tmp, 'proj');
    fs.mkdirSync(path.join(ws, '.vscode'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.vscode', 'mcp.json'), '{"servers":{}}');
    const vscode = detectClients(ctxWithHome(home), { workspaceRoot: ws }).find(
      (c) => c.id === 'vscode',
    )!;
    expect(vscode.configs).toContain(path.join(ws, '.vscode', 'mcp.json'));
    expect(vscode.ruleFiles).toContain(path.join(ws, '.github', 'copilot-instructions.md'));
  });

  it('honours the only filter', () => {
    const home = path.join(tmp, 'home5');
    fs.mkdirSync(home, { recursive: true });
    const res = detectClients(ctxWithHome(home), { only: ['zed', 'cursor'] });
    expect(res.map((c) => c.id).sort()).toEqual(['cursor', 'zed']);
  });

  it('returns clients in a stable deterministic order', () => {
    const home = path.join(tmp, 'home6');
    fs.mkdirSync(home, { recursive: true });
    const a = detectClients(ctxWithHome(home)).map((c) => c.id);
    const b = detectClients(ctxWithHome(home)).map((c) => c.id);
    expect(a).toEqual(b);
    expect([...a]).toEqual([...a].sort());
  });

  it('gives every client at least one marker', () => {
    const markers = clientMarkers(ctxWithHome('/home/x'));
    for (const [id, list] of Object.entries(markers)) {
      expect(list.length, id).toBeGreaterThan(0);
    }
  });
});
