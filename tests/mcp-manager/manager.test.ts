import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseToml } from 'smol-toml';
import { detectClients } from '../../src/adapters/index.js';
import { buildAdapters } from '../../src/adapters/index.js';
import {
  COMMON_RUNTIMES,
  extraSearchDirs,
  pathDirs,
  preflightRuntimes,
  resolveBinary,
} from '../../src/mcp-manager/binaries.js';
import { isSensitiveKey, maskHeaders, maskRecord, maskValue, redactText } from '../../src/mcp-manager/mask.js';
import {
  applyImportedSkills,
  buildPack,
  placeholderName,
  planImport,
  readPack,
  stripSecrets,
  writePack,
} from '../../src/mcp-manager/pack.js';
import {
  BUILTIN_PRESETS,
  deletePreset,
  listPresets,
  loadPresets,
  resolvePreset,
  savePreset,
  savePresets,
  TOKEN_SAVER_BUDGET,
  EMPTY_PRESETS,
} from '../../src/mcp-manager/presets.js';
import {
  canonicalDef,
  harvestRegistry,
  hasConflict,
  listEntries,
  loadRegistry,
  pinAbsolutePath,
  saveRegistry,
  setCanonicalVariant,
  setDisabledTools,
  syncToAllClients,
  toggleServer,
} from '../../src/mcp-manager/registry.js';
import {
  capStatus,
  computeToolLoad,
  DEVLIB_TOOL_COUNT,
  loadForClient,
  overCapClients,
} from '../../src/mcp-manager/toolcap.js';
import { parseJsonc } from '../../src/jsonc.js';
import { normalizePlatform, type OsContext } from '../../src/os-context.js';
import type { McpRegistry, RegistryEntry, SkillRecord } from '../../src/types.js';

let tmp: string;
let home: string;
let dataDir: string;
let ws: string;
let ctx: OsContext;
let hostCtx: OsContext;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devlib-mgr-'));
  home = path.join(tmp, 'home');
  dataDir = path.join(home, '.dev-library');
  ws = path.join(tmp, 'proj');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  ctx = { platform: 'linux', homedir: home, cwd: ws, env: {} };
  // Tests that resolve real files on disk need a context whose platform matches
  // the host, so PATH splitting and path separators line up with the temp dirs.
  hostCtx = { platform: normalizePlatform(process.platform), homedir: home, cwd: ws, env: {} };
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const isWindowsHost = normalizePlatform(process.platform) === 'win32';

function put(file: string, content: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function mkExe(file: string): string {
  put(file, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(file, 0o755);
  return file;
}

// --- masking ---------------------------------------------------------------

describe('secret masking', () => {
  it('recognises sensitive key names', () => {
    for (const k of ['API_KEY', 'token', 'MY_SECRET', 'password', 'AUTHORIZATION', 'BEARER_X']) {
      expect(isSensitiveKey(k), k).toBe(true);
    }
    expect(isSensitiveKey('PORT')).toBe(false);
    expect(isSensitiveKey('HOME')).toBe(false);
  });

  it('keeps a recognisable prefix', () => {
    expect(maskValue('ghp_abcdefghijklmnop')).toBe('ghp_\u2022\u2022\u2022\u2022');
    expect(maskValue('abcdefgh')).toBe('ab\u2022\u2022\u2022\u2022');
    expect(maskValue('abc')).toBe('\u2022\u2022\u2022\u2022');
    expect(maskValue('')).toBe('');
  });

  it('masks only sensitive env entries', () => {
    const masked = maskRecord({ GITHUB_TOKEN: 'ghp_secretvalue', PORT: '3000' });
    expect(masked['GITHUB_TOKEN']).toEqual({ value: 'ghp_\u2022\u2022\u2022\u2022', masked: true });
    expect(masked['PORT']).toEqual({ value: '3000', masked: false });
  });

  it('masks bearer-style header values even under a bland key', () => {
    const masked = maskHeaders({ 'X-Thing': 'Bearer abcdefghijklmn', 'X-Plain': 'hello' });
    expect(masked['X-Thing']!.masked).toBe(true);
    expect(masked['X-Plain']!.masked).toBe(false);
  });

  it('redacts secrets from free text', () => {
    expect(redactText(`key sk-ant-${'a'.repeat(30)} end`)).not.toContain('a'.repeat(30));
    expect(redactText(`AKIA${'B'.repeat(16)}`)).toContain('AKIA');
    expect(redactText('Authorization: Bearer abcdefghijklmnopqrst')).not.toContain('abcdefghijklmnopqrst');
    expect(redactText('nothing secret here')).toBe('nothing secret here');
  });
});

// --- binaries --------------------------------------------------------------

describe('binary resolution', () => {
  it('accepts an absolute executable', () => {
    const exe = mkExe(path.join(tmp, 'bin', 'mytool'));
    const res = resolveBinary(exe, hostCtx);
    expect(res.status).toBe('ok');
    expect(res.resolvedPath).toBe(exe);
  });

  it('reports a missing absolute path', () => {
    expect(resolveBinary(path.join(tmp, 'nope', 'nothing'), hostCtx).status).toBe('missing');
  });

  it('finds a bare command on PATH', () => {
    const dir = path.join(tmp, 'bin');
    mkExe(path.join(dir, 'npx'));
    const res = resolveBinary('npx', { ...hostCtx, env: { PATH: dir } });
    expect(res.status).toBe('ok');
    expect(res.resolvedPath).toBe(path.join(dir, 'npx'));
  });

  it('flags a relative command, which GUI clients cannot resolve', () => {
    expect(resolveBinary('./scripts/run.sh', hostCtx).status).toBe('relative-warning');
    expect(resolveBinary('sub/dir/tool', hostCtx).status).toBe('relative-warning');
  });

  it('reports missing for an unknown bare command and lists where it looked', () => {
    const res = resolveBinary('definitely-not-installed-xyz', { ...hostCtx, env: { PATH: path.join(tmp, 'bin') } });
    expect(res.status).toBe('missing');
    expect(res.searched.length).toBeGreaterThan(0);
  });

  it('rejects an empty command', () => {
    expect(resolveBinary('   ', hostCtx).status).toBe('missing');
  });

  it('searches nvm, fnm, volta and homebrew locations on unix', () => {
    fs.mkdirSync(path.join(home, '.nvm', 'versions', 'node', 'v20.11.0', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(home, '.local', 'share', 'fnm', 'node-versions', 'v22.1.0', 'installation', 'bin'), { recursive: true });
    const dirs = extraSearchDirs(ctx);
    // Synthesised entries are platform-pure and asserted exactly.
    expect(dirs).toContain('/opt/homebrew/bin');
    expect(dirs).toContain('/usr/local/bin');
    expect(dirs.join('|')).toContain('.volta/bin');
    // Entries discovered by reading the disk carry the host's separators, since
    // a real directory cannot be enumerated and then renamed into posix form.
    const normalised = dirs.map((d) => d.replace(/\\/g, '/')).join('|');
    expect(normalised).toContain('v20.11.0');
    expect(normalised).toContain('v22.1.0/installation/bin');
  });

  it('puts the user toolchain ahead of the system directories', () => {
    const dirs = extraSearchDirs(ctx);
    const homebrew = dirs.indexOf('/opt/homebrew/bin');
    const userBin = dirs.findIndex((d) => d.includes('.local/bin'));
    expect(userBin).toBeGreaterThanOrEqual(0);
    expect(userBin).toBeLessThan(homebrew);
  });

  it('finds a node installed only under a version manager', () => {
    const nvmBin = path.join(home, '.nvm', 'versions', 'node', 'v20.11.0', 'bin');
    // Windows resolution needs an extension present, so give it one there.
    mkExe(path.join(nvmBin, isWindowsHost ? 'devlibnode.exe' : 'devlibnode'));
    const res = resolveBinary('devlibnode', {
      ...hostCtx,
      env: { PATH: path.join(tmp, 'nonexistent') },
    });
    expect(res.status).toBe('ok');
    expect(res.resolvedPath).toContain('v20.11.0');
    expect(res.resolvedPath!.toLowerCase()).toContain('devlibnode');
  });

  it('prefers the newest version-manager install', () => {
    const exe = isWindowsHost ? 'devlibnode.exe' : 'devlibnode';
    mkExe(path.join(home, '.nvm', 'versions', 'node', 'v18.0.0', 'bin', exe));
    mkExe(path.join(home, '.nvm', 'versions', 'node', 'v22.0.0', 'bin', exe));
    const res = resolveBinary('devlibnode', {
      ...hostCtx,
      env: { PATH: path.join(tmp, 'nonexistent') },
    });
    expect(res.resolvedPath).toContain('v22.0.0');
  });

  it('tries lowercase extensions before the uppercase PATHEXT entries', () => {
    const exts = extraSearchDirs({
      platform: 'win32',
      homedir: 'C:\\Users\\Ada',
      cwd: 'C:\\p',
      env: { USERPROFILE: 'C:\\Users\\Ada', APPDATA: 'C:\\A', LOCALAPPDATA: 'C:\\L' },
    });
    expect(exts).toContain('C:\\A\\npm');
  });

  // Discovering real directories is inherently host-bound: a win32-shaped path
  // cannot match anything on a posix filesystem, so this one only means
  // something on Windows. The synthesised win32 entries are asserted above,
  // platform-independently.
  it.skipIf(!isWindowsHost)('searches windows version managers', () => {
    const winHome = path.join(tmp, 'winhome');
    const appData = path.join(winHome, 'AppData', 'Roaming');
    fs.mkdirSync(path.join(appData, 'nvm', 'v20.11.0'), { recursive: true });
    fs.mkdirSync(path.join(appData, 'fnm', 'node-versions', 'v22.1.0', 'installation'), { recursive: true });
    const dirs = extraSearchDirs({
      platform: 'win32',
      homedir: winHome,
      cwd: tmp,
      env: { USERPROFILE: winHome, APPDATA: appData, LOCALAPPDATA: path.join(winHome, 'AppData', 'Local') },
    });
    const joined = dirs.join('|');
    expect(joined).toContain('v20.11.0');
    expect(joined).toContain('v22.1.0');
  });

  it('searches windows-specific locations and tries PATHEXT', () => {
    const winCtx: OsContext = {
      platform: 'win32',
      homedir: 'C:\\Users\\Ada',
      cwd: 'C:\\p',
      env: { USERPROFILE: 'C:\\Users\\Ada', APPDATA: 'C:\\Users\\Ada\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\Ada\\AppData\\Local' },
    };
    const dirs = extraSearchDirs(winCtx);
    expect(dirs).toContain('C:\\Users\\Ada\\AppData\\Roaming\\npm');
    expect(dirs).toContain('C:\\Program Files\\nodejs');
  });

  it('splits PATH using the platform separator', () => {
    expect(pathDirs({ ...ctx, env: { PATH: '/a:/b' } })).toEqual(['/a', '/b']);
    expect(pathDirs({ ...ctx, platform: 'win32', env: { PATH: 'C:\\a;C:\\b' } })).toEqual(['C:\\a', 'C:\\b']);
  });

  it('preflights the common runtimes', () => {
    const res = preflightRuntimes(hostCtx);
    expect(Object.keys(res).sort()).toEqual([...COMMON_RUNTIMES].sort());
  });
});

// --- registry --------------------------------------------------------------

describe('registry harvesting', () => {
  function setupTwoClients(): void {
    put(path.join(home, '.claude.json'), JSON.stringify({
      mcpServers: {
        github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
        remote: { type: 'http', url: 'https://api.example.com/mcp', headers: { Authorization: 'Bearer tok123456' } },
      },
    }, null, 2));
    put(path.join(home, '.cursor', 'mcp.json'), JSON.stringify({
      mcpServers: { github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] } },
    }, null, 2));
  }

  it('collects servers across clients and records both transports', () => {
    setupTwoClients();
    const clients = detectClients(ctx, { workspaceRoot: ws });
    const reg = harvestRegistry(ctx, clients);
    expect(Object.keys(reg.entries).sort()).toEqual(['github', 'remote']);
    expect(canonicalDef(reg.entries['github']!)!.transport).toBe('stdio');
    expect(canonicalDef(reg.entries['remote']!)!.transport).toBe('http');
  });

  it('marks per-client enablement from what is on disk', () => {
    setupTwoClients();
    const reg = harvestRegistry(ctx, detectClients(ctx, { workspaceRoot: ws }));
    expect(reg.entries['github']!.enabled).toMatchObject({ 'claude-code': true, cursor: true });
    expect(reg.entries['remote']!.enabled['cursor']).toBeUndefined();
  });

  it('collapses identical definitions into one variant with both sources', () => {
    setupTwoClients();
    const reg = harvestRegistry(ctx, detectClients(ctx, { workspaceRoot: ws }));
    const entry = reg.entries['github']!;
    expect(entry.variants).toHaveLength(1);
    expect(entry.variants[0]!.sources).toHaveLength(2);
    expect(hasConflict(entry)).toBe(false);
  });

  it('preserves conflicting definitions as selectable variants', () => {
    put(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { github: { command: 'npx', args: ['-y', 'server-github'] } } }));
    put(path.join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { github: { command: 'bunx', args: ['server-github', '--verbose'] } } }));
    const reg = harvestRegistry(ctx, detectClients(ctx, { workspaceRoot: ws }));
    const entry = reg.entries['github']!;
    expect(entry.variants).toHaveLength(2);
    expect(hasConflict(entry)).toBe(true);
    const commands = entry.variants.map((v) => (v.def.transport === 'stdio' ? v.def.command : '')).sort();
    expect(commands).toEqual(['bunx', 'npx']);
  });

  it('never silently overwrites one conflicting definition with the other', () => {
    put(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { x: { command: 'a' } } }));
    put(path.join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { x: { command: 'b' } } }));
    const reg = harvestRegistry(ctx, detectClients(ctx, { workspaceRoot: ws }));
    expect(reg.entries['x']!.variants.map((v) => (v.def as { command: string }).command).sort()).toEqual(['a', 'b']);
  });

  it('lets the user choose the canonical variant', () => {
    put(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { x: { command: 'a' } } }));
    put(path.join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { x: { command: 'b' } } }));
    let reg = harvestRegistry(ctx, detectClients(ctx, { workspaceRoot: ws }));
    const firstCmd = (canonicalDef(reg.entries['x']!) as { command: string }).command;
    reg = setCanonicalVariant(reg, 'x', 1);
    expect((canonicalDef(reg.entries['x']!) as { command: string }).command).not.toBe(firstCmd);
    expect(setCanonicalVariant(reg, 'x', 99)).toBe(reg);
    expect(setCanonicalVariant(reg, 'ghost', 0)).toBe(reg);
  });

  it('excludes dev-library\u2019s own bridge entry', () => {
    put(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { 'dev-library': { command: 'node', args: ['cli.js', 'serve'] } } }));
    const reg = harvestRegistry(ctx, detectClients(ctx, { workspaceRoot: ws }));
    expect(reg.entries['dev-library']).toBeUndefined();
  });

  it('resolves binary status for stdio servers', () => {
    const dir = path.join(tmp, 'bin');
    mkExe(path.join(dir, 'npx'));
    put(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { github: { command: 'npx', args: [] }, broken: { command: 'nope-xyz', args: [] } } }));
    const reg = harvestRegistry({ ...hostCtx, env: { PATH: dir } }, detectClients(ctx, { workspaceRoot: ws }));
    expect(reg.entries['github']!.binaryStatus).toBe('ok');
    expect(reg.entries['broken']!.binaryStatus).toBe('missing');
  });

  it('keeps previously known servers that are no longer in any config', () => {
    setupTwoClients();
    const clients = detectClients(ctx, { workspaceRoot: ws });
    const first = harvestRegistry(ctx, clients);
    fs.writeFileSync(path.join(home, '.claude.json'), '{"mcpServers":{}}');
    fs.writeFileSync(path.join(home, '.cursor', 'mcp.json'), '{"mcpServers":{}}');
    const second = harvestRegistry(ctx, clients, first);
    expect(second.entries['github']).toBeTruthy();
    expect(second.entries['github']!.enabled).toEqual({});
    expect(canonicalDef(second.entries['github']!)).toBeTruthy();
  });

  it('round-trips through disk with sorted keys', () => {
    setupTwoClients();
    const file = path.join(dataDir, 'mcp-registry.json');
    const reg = harvestRegistry(ctx, detectClients(ctx, { workspaceRoot: ws }));
    saveRegistry(file, reg);
    const loaded = loadRegistry(file);
    expect(Object.keys(loaded.entries)).toEqual(['github', 'remote']);
    expect(listEntries(loaded).map((e) => e.id)).toEqual(['github', 'remote']);
  });

  it('survives a corrupt registry file', () => {
    const file = put(path.join(dataDir, 'mcp-registry.json'), 'nonsense');
    expect(loadRegistry(file).entries).toEqual({});
  });
});

describe('non-destructive toggling', () => {
  function setup(): McpRegistry {
    put(path.join(home, '.claude.json'), JSON.stringify({
      mcpServers: { github: { command: 'npx', args: ['-y', 'server-github'], env: { GITHUB_TOKEN: 'ghp_secret1234567890' } } },
    }, null, 2));
    put(path.join(home, '.cursor', 'mcp.json'), '{"mcpServers":{}}');
    put(path.join(home, '.config', 'Code', 'User', 'mcp.json'), '{"servers":{}}');
    put(path.join(home, '.codex', 'config.toml'), '# codex\n');
    return harvestRegistry(ctx, detectClients(ctx, { workspaceRoot: ws }));
  }

  it('toggling off removes the client entry but keeps the full definition', () => {
    let reg = setup();
    const out = toggleServer(ctx, dataDir, reg, 'github', 'claude-code', false);
    reg = out.registry;
    expect(out.result.action).toBe('removed');

    const onDisk = parseJsonc<{ mcpServers: Record<string, unknown> }>(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
    expect(onDisk.mcpServers['github']).toBeUndefined();

    const def = canonicalDef(reg.entries['github']!)!;
    expect(def.transport).toBe('stdio');
    expect((def as { env: Record<string, string> }).env['GITHUB_TOKEN']).toBe('ghp_secret1234567890');
    expect(reg.entries['github']!.enabled['claude-code']).toBeUndefined();
  });

  it('toggling back on restores the original shape verbatim', () => {
    let reg = setup();
    const before = parseJsonc<{ mcpServers: Record<string, unknown> }>(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).mcpServers['github'];
    reg = toggleServer(ctx, dataDir, reg, 'github', 'claude-code', false).registry;
    reg = toggleServer(ctx, dataDir, reg, 'github', 'claude-code', true).registry;
    const after = parseJsonc<{ mcpServers: Record<string, unknown> }>(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).mcpServers['github'];
    expect(after).toEqual(before);
  });

  it('translates into each client\u2019s native format when toggling on', () => {
    let reg = setup();
    reg = toggleServer(ctx, dataDir, reg, 'github', 'vscode', true).registry;
    reg = toggleServer(ctx, dataDir, reg, 'github', 'codex', true).registry;

    const vs = parseJsonc<{ servers: Record<string, unknown> }>(fs.readFileSync(path.join(home, '.config', 'Code', 'User', 'mcp.json'), 'utf8'));
    expect(vs.servers['github']).toBeTruthy();

    const codex = parseToml(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8')) as { mcp_servers: Record<string, unknown> };
    expect(codex.mcp_servers['github']).toBeTruthy();
  });

  it('backs up before every toggle', () => {
    const reg = setup();
    toggleServer(ctx, dataDir, reg, 'github', 'claude-code', false);
    expect(fs.existsSync(path.join(dataDir, 'backups', 'manifest.json'))).toBe(true);
  });

  it('reports unsupported, unknown and missing-config cases', () => {
    const reg = setup();
    expect(toggleServer(ctx, dataDir, reg, 'github', 'continue', true).result.action).toBe('unsupported');
    expect(toggleServer(ctx, dataDir, reg, 'ghost', 'claude-code', true).result.action).toBe('no-definition');
  });

  it('syncs one server to every writable client', () => {
    const reg = setup();
    const clients = detectClients(ctx, { workspaceRoot: ws });
    const out = syncToAllClients(ctx, dataDir, reg, 'github', clients);
    const written = out.results.filter((r) => r.action === 'written').map((r) => r.clientId).sort();
    expect(written).toContain('vscode');
    expect(written).toContain('codex');
    expect(written).toContain('cursor');
    expect(out.results.every((r) => r.action !== 'unsupported')).toBe(true);
  });
});

describe('pin absolute path', () => {
  it('resolves the binary and rewrites every enabled client', () => {
    const binDir = path.join(tmp, 'bin');
    const npx = mkExe(path.join(binDir, isWindowsHost ? 'npx.cmd' : 'npx'));
    put(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { github: { command: 'npx', args: ['-y', 'g'] } } }, null, 2));
    const pathCtx = { ...hostCtx, env: { PATH: binDir } };
    const reg = harvestRegistry(pathCtx, detectClients(pathCtx, { workspaceRoot: ws }));

    const out = pinAbsolutePath(pathCtx, dataDir, reg, 'github', detectClients(pathCtx, { workspaceRoot: ws }));
    // Windows resolves through PATHEXT, so compare case-insensitively there.
    expect(out.resolved!.toLowerCase()).toBe(npx.toLowerCase());
    expect(out.registry.entries['github']!.binaryStatus).toBe('ok');

    const onDisk = parseJsonc<{ mcpServers: Record<string, { command: string }> }>(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
    expect(onDisk.mcpServers['github']!.command.toLowerCase()).toBe(npx.toLowerCase());
  });

  it('reports failure without changing configs when the binary is missing', () => {
    put(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { broken: { command: 'nope-xyz', args: [] } } }, null, 2));
    const before = fs.readFileSync(path.join(home, '.claude.json'), 'utf8');
    const reg = harvestRegistry(ctx, detectClients(ctx, { workspaceRoot: ws }));
    const out = pinAbsolutePath(ctx, dataDir, reg, 'broken', detectClients(ctx, { workspaceRoot: ws }));
    expect(out.resolved).toBeNull();
    expect(out.registry.entries['broken']!.binaryStatus).toBe('missing');
    expect(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).toBe(before);
  });

  it('is a no-op for http servers and unknown ids', () => {
    put(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { remote: { type: 'http', url: 'https://x/mcp' } } }));
    const reg = harvestRegistry(ctx, detectClients(ctx, { workspaceRoot: ws }));
    expect(pinAbsolutePath(ctx, dataDir, reg, 'remote', []).resolved).toBeNull();
    expect(pinAbsolutePath(ctx, dataDir, reg, 'ghost', []).resolved).toBeNull();
  });
});

describe('per-tool disable lists', () => {
  it('writes to clients that support them and records it either way', () => {
    put(path.join(home, '.codeium', 'windsurf', 'mcp_config.json'), JSON.stringify({ mcpServers: { s: { command: 'node' } } }, null, 2));
    put(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { s: { command: 'node' } } }, null, 2));
    const clients = detectClients(ctx, { workspaceRoot: ws });
    let reg = harvestRegistry(ctx, clients);

    reg = setDisabledTools(ctx, reg, 's', 'windsurf', ['danger']);
    expect(reg.entries['s']!.disabledTools['windsurf']).toEqual(['danger']);
    const onDisk = buildAdapters().windsurf.read(path.join(home, '.codeium', 'windsurf', 'mcp_config.json'));
    expect(onDisk.disabledTools['s']).toEqual(['danger']);

    reg = setDisabledTools(ctx, reg, 's', 'claude-code', ['other']);
    expect(reg.entries['s']!.disabledTools['claude-code']).toEqual(['other']);

    reg = setDisabledTools(ctx, reg, 's', 'windsurf', []);
    expect(reg.entries['s']!.disabledTools['windsurf']).toBeUndefined();
  });
});

// --- tool caps -------------------------------------------------------------

describe('tool cap guard and token tax', () => {
  function entry(id: string, tools: number, tokens: number, enabled: string[]): RegistryEntry {
    return {
      id, canonicalVariant: 0,
      variants: [{ def: { transport: 'stdio', command: 'node', args: [], env: {} }, rawShape: null, sources: [], hash: id }],
      enabled: Object.fromEntries(enabled.map((c) => [c, true])),
      disabledTools: {},
      tools: Array.from({ length: tools }, (_, i) => ({ name: `t${i}`, estimatedTokens: Math.round(tokens / tools) })),
      toolCount: tools,
      estimatedSchemaTokens: tokens,
      protocolVersion: null, binaryStatus: 'ok',
      lastHealthCheck: null, lastHealthOk: true, lastHealthError: null,
    };
  }

  function registry(entries: RegistryEntry[]): McpRegistry {
    return { schema_version: 1, updatedAt: 'x', entries: Object.fromEntries(entries.map((e) => [e.id, e])) };
  }

  it('computes the documented caps per client', () => {
    put(path.join(home, '.cursor', 'mcp.json'), '{}');
    put(path.join(home, '.config', 'Code', 'User', 'mcp.json'), '{}');
    put(path.join(home, '.codeium', 'windsurf', 'mcp_config.json'), '{}');
    const clients = detectClients(ctx, { workspaceRoot: ws });
    const loads = computeToolLoad(registry([]), clients);
    const by = new Map(loads.map((l) => [l.clientId, l]));
    expect(by.get('vscode')).toMatchObject({ toolCap: 128, toolCapKind: 'hard' });
    expect(by.get('windsurf')).toMatchObject({ toolCap: 100, toolCapKind: 'hard' });
    expect(by.get('cursor')).toMatchObject({ toolCap: 40, toolCapKind: 'soft' });
  });

  it('sums active tools and token tax for enabled servers only', () => {
    put(path.join(home, '.cursor', 'mcp.json'), '{}');
    const clients = detectClients(ctx, { workspaceRoot: ws });
    const reg = registry([entry('a', 10, 400, ['cursor']), entry('b', 5, 200, ['vscode'])]);
    const cursor = computeToolLoad(reg, clients).find((l) => l.clientId === 'cursor')!;
    expect(cursor.activeServers).toBe(1);
    expect(cursor.activeTools).toBe(10);
    expect(cursor.estimatedTokenTax).toBe(400);
  });

  it('includes dev-library\u2019s own two tools when bridged', () => {
    put(path.join(home, '.cursor', 'mcp.json'), '{}');
    const clients = detectClients(ctx, { workspaceRoot: ws });
    const reg = registry([entry('a', 10, 400, ['cursor'])]);
    const plain = computeToolLoad(reg, clients).find((l) => l.clientId === 'cursor')!;
    const bridged = computeToolLoad(reg, clients, new Set(['cursor'] as const)).find((l) => l.clientId === 'cursor')!;
    expect(bridged.activeTools - plain.activeTools).toBe(DEVLIB_TOOL_COUNT);
    expect(bridged.estimatedTokenTax).toBeGreaterThan(plain.estimatedTokenTax);
  });

  it('subtracts disabled tools from both count and tax', () => {
    const e = entry('a', 10, 400, ['windsurf']);
    e.disabledTools['windsurf'] = ['t0', 't1', 't2'];
    const load = loadForClient(e, 'windsurf')!;
    expect(load.toolCount).toBe(7);
    expect(load.estimatedSchemaTokens).toBeLessThan(400);
  });

  it('estimates proportionally when no per-tool breakdown is cached', () => {
    const e = entry('a', 10, 400, ['windsurf']);
    e.tools = [];
    e.disabledTools['windsurf'] = ['x', 'y'];
    const load = loadForClient(e, 'windsurf')!;
    expect(load.toolCount).toBe(8);
    expect(load.estimatedSchemaTokens).toBe(320);
  });

  it('returns null for a client where the server is off', () => {
    expect(loadForClient(entry('a', 1, 1, ['cursor']), 'vscode')).toBeNull();
  });

  it('classifies ok, warn and over against a cap', () => {
    expect(capStatus(10, 128)).toBe('ok');
    expect(capStatus(103, 128)).toBe('warn');
    expect(capStatus(129, 128)).toBe('over');
    expect(capStatus(500, null)).toBe('no-cap');
  });

  it('flags clients that are over their hard cap', () => {
    put(path.join(home, '.config', 'Code', 'User', 'mcp.json'), '{}');
    const clients = detectClients(ctx, { workspaceRoot: ws });
    const reg = registry([entry('huge', 200, 9000, ['vscode'])]);
    const loads = computeToolLoad(reg, clients);
    expect(overCapClients(loads).map((l) => l.clientId)).toEqual(['vscode']);
    expect(loads.find((l) => l.clientId === 'vscode')!.utilisation).toBe(1);
  });

  it('marks lazy-loading clients so the tax can be shown as deferred', () => {
    put(path.join(home, '.cursor', 'mcp.json'), '{}');
    put(path.join(home, '.claude.json'), '{}');
    const loads = computeToolLoad(registry([]), detectClients(ctx, { workspaceRoot: ws }));
    expect(loads.find((l) => l.clientId === 'cursor')!.nativeLazyTools).toBe(true);
    expect(loads.find((l) => l.clientId === 'claude-code')!.nativeLazyTools).toBe(true);
  });
});

// --- presets ---------------------------------------------------------------

describe('work presets', () => {
  function reg(entries: Partial<RegistryEntry>[]): McpRegistry {
    const full = entries.map((e) => ({
      id: 'x', canonicalVariant: 0, variants: [], enabled: {}, disabledTools: {},
      tools: [], toolCount: 0, estimatedSchemaTokens: 0, protocolVersion: null,
      binaryStatus: 'ok' as const, lastHealthCheck: null, lastHealthOk: true, lastHealthError: null,
      ...e,
    }));
    return { schema_version: 1, updatedAt: 'x', entries: Object.fromEntries(full.map((e) => [e.id, e])) };
  }

  it('offers the four documented built-in presets', () => {
    expect(BUILTIN_PRESETS.map((p) => p.id)).toEqual(['vibe-coding-full', 'token-saver', 'web-dev', 'backend']);
  });

  it('vibe coding full enables everything healthy', () => {
    const r = reg([{ id: 'a' }, { id: 'b', lastHealthOk: false }]);
    expect(resolvePreset(r, 'vibe-coding-full')).toEqual(['a']);
  });

  it('token saver stays inside its token budget', () => {
    const r = reg([
      { id: 'small', estimatedSchemaTokens: 200 },
      { id: 'medium', estimatedSchemaTokens: 900 },
      { id: 'huge', estimatedSchemaTokens: 5000 },
    ]);
    const chosen = resolvePreset(r, 'token-saver');
    expect(chosen).toContain('small');
    expect(chosen).not.toContain('huge');
    const total = chosen
      .map((id) => r.entries[id]!.estimatedSchemaTokens)
      .reduce((a, b) => a + b, 0);
    expect(total).toBeLessThanOrEqual(TOKEN_SAVER_BUDGET);
  });

  it('web and backend presets match on id and tool names', () => {
    const r = reg([
      { id: 'playwright-mcp' },
      { id: 'postgres-mcp' },
      { id: 'mystery', tools: [{ name: 'run_sql_query', estimatedTokens: 10 }] },
    ]);
    expect(resolvePreset(r, 'web-dev')).toEqual(['playwright-mcp']);
    expect(resolvePreset(r, 'backend').sort()).toEqual(['mystery', 'postgres-mcp']);
  });

  it('saves, lists and deletes custom presets', () => {
    let store = savePreset(EMPTY_PRESETS, 'mine', 'My Setup', ['b', 'a']);
    expect(store.custom['mine']!.serverIds).toEqual(['a', 'b']);
    expect(listPresets(store).map((p) => p.id)).toContain('mine');
    expect(resolvePreset(reg([{ id: 'a' }]), 'mine', store.custom)).toEqual(['a', 'b']);
    store = deletePreset(store, 'mine');
    expect(store.custom['mine']).toBeUndefined();
  });

  it('round-trips through disk and tolerates corruption', () => {
    const file = path.join(dataDir, 'presets.json');
    savePresets(file, savePreset(EMPTY_PRESETS, 'p', 'P', ['x']));
    expect(loadPresets(file).custom['p']!.serverIds).toEqual(['x']);
    fs.writeFileSync(file, 'garbage');
    expect(loadPresets(file).custom).toEqual({});
  });

  it('returns nothing for an unknown preset', () => {
    expect(resolvePreset(reg([{ id: 'a' }]), 'nope')).toEqual([]);
  });
});

// --- portable packs --------------------------------------------------------

describe('portable packs', () => {
  function skill(over: Partial<SkillRecord> = {}): SkillRecord {
    return {
      schema_version: 1, id: 'my-skill', name: 'my-skill', summary: 'Does a thing.',
      mode: 'auto', priority: 60, match: { stack: ['typescript'] },
      source: 'yaml-v1', path: path.join(dataDir, 'skills', 'my-skill.md'), dir: null,
      contentHash: 'h', estimatedTokens: 20, bodyLines: 3, resources: [],
      scope: 'global', workspaceRoot: null, warnings: [], audit: [], quarantined: false,
      ...over,
    };
  }

  function registryWithSecrets(): McpRegistry {
    return {
      schema_version: 1, updatedAt: 'x',
      entries: {
        github: {
          id: 'github', canonicalVariant: 0,
          variants: [{
            def: { transport: 'stdio', command: '/usr/local/bin/npx', args: ['-y', 'server-github'], env: { GITHUB_TOKEN: 'ghp_realsecretvalue123456', LOG_LEVEL: 'debug' } },
            rawShape: null, sources: [], hash: 'h1',
          }],
          enabled: { 'claude-code': true }, disabledTools: { windsurf: ['danger'] },
          tools: [], toolCount: 0, estimatedSchemaTokens: 0, protocolVersion: null,
          binaryStatus: 'ok', lastHealthCheck: null, lastHealthOk: true, lastHealthError: null,
        },
        remote: {
          id: 'remote', canonicalVariant: 0,
          variants: [{
            def: { transport: 'http', url: 'https://api.example.com/mcp', headers: { Authorization: 'Bearer abcdefghijklmnop', 'X-Region': 'eu' } },
            rawShape: null, sources: [], hash: 'h2',
          }],
          enabled: { vscode: true }, disabledTools: {},
          tools: [], toolCount: 0, estimatedSchemaTokens: 0, protocolVersion: null,
          binaryStatus: 'n/a', lastHealthCheck: null, lastHealthOk: true, lastHealthError: null,
        },
      },
    };
  }

  it('derives placeholder names from keys', () => {
    expect(placeholderName('GITHUB_TOKEN')).toBe('GITHUB_TOKEN');
    expect(placeholderName('Authorization')).toBe('AUTHORIZATION');
    expect(placeholderName('x-api-key')).toBe('X_API_KEY');
    expect(placeholderName('!!!')).toBe('SECRET');
  });

  it('strips secrets but keeps harmless values', () => {
    const { sanitised, placeholders } = stripSecrets({ GITHUB_TOKEN: 'ghp_x1234567890123456789012345678901234', LOG_LEVEL: 'debug' });
    expect(sanitised['GITHUB_TOKEN']).toBe('${GITHUB_TOKEN}');
    expect(sanitised['LOG_LEVEL']).toBe('debug');
    expect(placeholders).toEqual(['GITHUB_TOKEN']);
  });

  it('strips a secret-looking value even under a bland key', () => {
    const { sanitised } = stripSecrets({ THING: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' });
    expect(sanitised['THING']).toBe('${THING}');
  });

  it('passes existing placeholders through unchanged', () => {
    const { sanitised, placeholders } = stripSecrets({ API_KEY: '${MY_VAR}' });
    expect(sanitised['API_KEY']).toBe('${MY_VAR}');
    expect(placeholders).toEqual(['MY_VAR']);
  });

  it('never writes a raw secret into the exported pack', () => {
    const pack = buildPack({
      registry: registryWithSecrets(),
      presets: EMPTY_PRESETS,
      skills: [],
      skillsRoot: path.join(dataDir, 'skills'),
      platform: 'linux',
    });
    const json = JSON.stringify(pack);
    expect(json).not.toContain('ghp_realsecretvalue123456');
    expect(json).not.toContain('abcdefghijklmnop');
    expect(json).toContain('${GITHUB_TOKEN}');
    expect(json).toContain('${AUTHORIZATION}');
    expect(pack.placeholders).toEqual(['AUTHORIZATION', 'GITHUB_TOKEN']);
  });

  it('keeps per-client enablement and disabled tools', () => {
    const pack = buildPack({
      registry: registryWithSecrets(), presets: EMPTY_PRESETS, skills: [],
      skillsRoot: path.join(dataDir, 'skills'), platform: 'linux',
    });
    const gh = pack.servers.find((s) => s.id === 'github')!;
    expect(gh.enabled).toEqual(['claude-code']);
    expect(gh.disabledTools).toEqual({ windsurf: ['danger'] });
  });

  it('exports only the user\u2019s own skills', () => {
    const mine = path.join(dataDir, 'skills', 'my-skill.md');
    put(mine, '---\nname: my-skill\nsummary: s\n---\nBody of my skill.\n');
    const theirs = path.join(home, '.claude', 'skills', 'other.md');
    put(theirs, '---\nname: other\nsummary: s\n---\nNot mine.\n');
    const pack = buildPack({
      registry: { schema_version: 1, updatedAt: 'x', entries: {} },
      presets: EMPTY_PRESETS,
      skills: [skill({ path: mine }), skill({ id: 'other', path: theirs })],
      skillsRoot: path.join(dataDir, 'skills'),
      platform: 'linux',
    });
    expect(pack.skills.map((s) => s.id)).toEqual(['my-skill']);
    expect(pack.skills[0]!.body).toContain('Body of my skill.');
  });

  it('refuses to export a skill containing a hardcoded secret, and says so', () => {
    const mine = path.join(dataDir, 'skills', 'leaky.md');
    put(mine, '---\nname: leaky\nsummary: s\n---\nAKIAIOSFODNN7EXAMPLE\n');
    const pack = buildPack({
      registry: { schema_version: 1, updatedAt: 'x', entries: {} },
      presets: EMPTY_PRESETS,
      skills: [skill({ id: 'leaky', path: mine, audit: [{ severity: 'critical', rule: 'secret.aws-access-key', message: 'x' }] })],
      skillsRoot: path.join(dataDir, 'skills'),
      platform: 'linux',
    });
    expect(pack.skills).toEqual([]);
    expect(pack.skipped).toEqual([{ kind: 'skill', id: 'leaky', reason: 'contains a hardcoded secret' }]);
  });

  it('round-trips through disk', () => {
    const file = path.join(tmp, '.devlib-pack.json');
    const pack = buildPack({
      registry: registryWithSecrets(), presets: EMPTY_PRESETS, skills: [],
      skillsRoot: path.join(dataDir, 'skills'), platform: 'linux',
    });
    writePack(file, pack);
    expect(readPack(file)).toEqual(pack);
    fs.writeFileSync(file, 'junk');
    expect(readPack(file)).toBeNull();
  });

  it('fills placeholders from the local environment on import', () => {
    const pack = buildPack({
      registry: registryWithSecrets(), presets: EMPTY_PRESETS, skills: [],
      skillsRoot: path.join(dataDir, 'skills'), platform: 'darwin',
    });
    const plan = planImport(pack, { ...ctx, env: { GITHUB_TOKEN: 'ghp_localvalue' } });
    const gh = plan.servers.find((s) => s.id === 'github')!;
    expect((gh.def as { env: Record<string, string> }).env['GITHUB_TOKEN']).toBe('ghp_localvalue');
    expect(gh.needsInput).toEqual([]);
  });

  it('flags placeholders it cannot fill for a one-time fill-in', () => {
    const pack = buildPack({
      registry: registryWithSecrets(), presets: EMPTY_PRESETS, skills: [],
      skillsRoot: path.join(dataDir, 'skills'), platform: 'win32',
    });
    const plan = planImport(pack, ctx);
    expect(plan.needsInput).toEqual(['AUTHORIZATION', 'GITHUB_TOKEN']);
    const gh = plan.servers.find((s) => s.id === 'github')!;
    expect((gh.def as { env: Record<string, string> }).env['GITHUB_TOKEN']).toBe('${GITHUB_TOKEN}');
  });

  it('re-resolves binary paths for the importing machine', () => {
    const binDir = path.join(tmp, 'bin');
    const npx = mkExe(path.join(binDir, isWindowsHost ? 'npx.cmd' : 'npx'));
    const pack = buildPack({
      registry: {
        schema_version: 1, updatedAt: 'x',
        entries: {
          github: {
            id: 'github', canonicalVariant: 0,
            variants: [{ def: { transport: 'stdio', command: 'npx', args: ['-y', 'g'], env: {} }, rawShape: null, sources: [], hash: 'h' }],
            enabled: {}, disabledTools: {}, tools: [], toolCount: 0, estimatedSchemaTokens: 0,
            protocolVersion: null, binaryStatus: 'ok', lastHealthCheck: null, lastHealthOk: true, lastHealthError: null,
          },
        },
      },
      presets: EMPTY_PRESETS, skills: [], skillsRoot: path.join(dataDir, 'skills'), platform: 'darwin',
    });
    const plan = planImport(pack, { ...hostCtx, env: { PATH: binDir } });
    const gh = plan.servers[0]!;
    expect(gh.resolvedBinaryPath!.toLowerCase()).toBe(npx.toLowerCase());
    expect(gh.binaryStatus).toBe('ok');
    expect((gh.def as { command: string }).command.toLowerCase()).toBe(npx.toLowerCase());
  });

  it('reports a binary that does not exist on the importing machine', () => {
    const pack: Parameters<typeof planImport>[0] = {
      schema_version: 1, exportedAt: 'x', generator: 'g', sourcePlatform: 'win32',
      presets: {}, skills: [], placeholders: [], skipped: [],
      servers: [{ id: 's', transport: 'stdio', command: 'nope-xyz', args: [], env: {}, enabled: [], disabledTools: {} }],
    };
    expect(planImport(pack, { ...hostCtx, env: { PATH: path.join(tmp, 'nope') } }).servers[0]!.binaryStatus).toBe('missing');
  });

  it('writes imported skills into the local store, ignoring traversal in paths', () => {
    const pack: Parameters<typeof planImport>[0] = {
      schema_version: 1, exportedAt: 'x', generator: 'g', sourcePlatform: 'linux',
      presets: {}, placeholders: [], skipped: [], servers: [],
      skills: [
        { id: 'ok-skill', name: 'ok-skill', summary: 'S', mode: 'auto', priority: 50, match: { stack: ['ts'] }, relativePath: 'nested/ok-skill.md', body: 'Imported body.' },
        { id: 'evil', name: 'evil', summary: 'S', mode: 'auto', priority: 50, match: {}, relativePath: '../../escaped.md', body: 'Nope.' },
      ],
    };
    const skillsRoot = path.join(dataDir, 'skills');
    const written = applyImportedSkills(planImport(pack, ctx), skillsRoot);
    expect(written).toHaveLength(2);
    for (const file of written) expect(file.startsWith(skillsRoot)).toBe(true);
    expect(fs.existsSync(path.join(tmp, 'escaped.md'))).toBe(false);
    const body = fs.readFileSync(path.join(skillsRoot, 'nested', 'ok-skill.md'), 'utf8');
    expect(body).toContain('Imported body.');
    expect(body).toContain('id: ok-skill');
  });

  it('records the exporting platform so the importer can warn about it', () => {
    const pack = buildPack({
      registry: { schema_version: 1, updatedAt: 'x', entries: {} },
      presets: EMPTY_PRESETS, skills: [], skillsRoot: dataDir, platform: 'win32',
    });
    expect(planImport(pack, ctx).sourcePlatform).toBe('win32');
  });
});
