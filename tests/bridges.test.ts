import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseToml } from 'smol-toml';
import { buildAdapters, detectClients } from '../src/adapters/index.js';
import { applyBridges, bridgeHealth, mcpTargets, removeBridges } from '../src/bridges/apply.js';
import { BRIDGE_TAG, hookCommand, quoteArg, resolveSelfPaths, SERVER_ID } from '../src/bridges/self.js';
import { hooksInstalled, installHooks, isOurs, removeHooks } from '../src/bridges/tier1-hooks.js';
import { installMcp, mcpInstalled, removeMcp, selfServerDef } from '../src/bridges/tier2-mcp.js';
import { applyRuleBlock, pickRuleTarget, removeRuleBlock, RULE_BODY, ruleBlock } from '../src/bridges/tier3-rule.js';
import { readBackupManifest, restoreAll } from '../src/fsx.js';
import { RULE_END, RULE_START } from '../src/harvester/minify.js';
import { parseJsonc } from '../src/jsonc.js';
import { runHook } from '../src/hook/run.js';
import { eventName, parsePayload, sessionId, taskHint } from '../src/hook/run.js';
import { loadServed, pruneSessions, saveServed } from '../src/hook/session-store.js';
import type { OsContext } from '../src/os-context.js';

let tmp: string;
let home: string;
let dataDir: string;
let ws: string;
let ctx: OsContext;

const self = { nodePath: '/usr/local/bin/node', cliPath: '/opt/dev-library/dist/cli.js' };

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devlib-bridge-'));
  home = path.join(tmp, 'home');
  dataDir = path.join(home, '.dev-library');
  ws = path.join(tmp, 'proj');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  ctx = { platform: 'linux', homedir: home, cwd: ws, env: {} };
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function put(file: string, content: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

describe('self paths', () => {
  it('always produces absolute paths', () => {
    const paths = resolveSelfPaths();
    expect(path.isAbsolute(paths.nodePath)).toBe(true);
    expect(path.isAbsolute(paths.cliPath)).toBe(true);
  });

  it('honours explicit overrides', () => {
    // The paths come back host-absolute, which on Windows means a drive letter
    // gets prepended, so compare against the host's own resolution.
    expect(resolveSelfPaths({ nodePath: '/a/node', cliPath: '/b/cli.js' })).toEqual({
      nodePath: path.resolve('/a/node'),
      cliPath: path.resolve('/b/cli.js'),
    });
  });

  it('quotes paths containing spaces', () => {
    expect(quoteArg('/a b/node')).toBe('"/a b/node"');
    expect(quoteArg('/a/node')).toBe('/a/node');
    expect(hookCommand({ nodePath: 'C:\\Program Files\\node.exe', cliPath: '/x/cli.js' })).toContain('"C:\\Program Files\\node.exe"');
  });

  it('tags the hook command so it can be found and removed', () => {
    expect(hookCommand(self)).toContain(BRIDGE_TAG);
    expect(hookCommand(self)).toContain('hook');
  });
});

describe('tier 1: lifecycle hooks', () => {
  it('creates a settings file with both events', () => {
    const file = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const res = installHooks(file, self);
    expect(res.action).toBe('created');
    const doc = parseJsonc<{ hooks: Record<string, unknown[]> }>(fs.readFileSync(file, 'utf8'));
    expect(Object.keys(doc.hooks).sort()).toEqual(['SessionStart', 'UserPromptSubmit']);
    expect(hooksInstalled(file)).toBe(true);
  });

  it('writes absolute paths in the command', () => {
    const file = put(path.join(home, '.claude', 'settings.json'), '{}');
    installHooks(file, self);
    const raw = fs.readFileSync(file, 'utf8');
    expect(raw).toContain('/usr/local/bin/node');
    expect(raw).toContain('/opt/dev-library/dist/cli.js');
  });

  it('preserves the user\u2019s own hooks and settings', () => {
    const file = put(
      path.join(home, '.claude', 'settings.json'),
      JSON.stringify(
        {
          model: 'opus',
          hooks: {
            UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'my-own-script.sh' }] }],
            PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'guard.sh' }] }],
          },
        },
        null,
        2,
      ),
    );
    installHooks(file, self);
    const doc = parseJsonc<{ model: string; hooks: Record<string, { hooks: { command: string }[] }[]> }>(
      fs.readFileSync(file, 'utf8'),
    );
    expect(doc.model).toBe('opus');
    expect(doc.hooks['PreToolUse']).toHaveLength(1);
    const ups = doc.hooks['UserPromptSubmit']!;
    expect(ups).toHaveLength(2);
    expect(ups.some((g) => g.hooks[0]!.command === 'my-own-script.sh')).toBe(true);
  });

  it('is idempotent', () => {
    const file = put(path.join(home, '.claude', 'settings.json'), '{}');
    installHooks(file, self);
    const once = fs.readFileSync(file, 'utf8');
    expect(installHooks(file, self).action).toBe('unchanged');
    expect(fs.readFileSync(file, 'utf8')).toBe(once);
  });

  it('replaces a stale command rather than duplicating it', () => {
    const file = put(path.join(home, '.claude', 'settings.json'), '{}');
    installHooks(file, { nodePath: '/old/node', cliPath: '/old/cli.js' });
    installHooks(file, self);
    const doc = parseJsonc<{ hooks: Record<string, { hooks: { command: string }[] }[]> }>(
      fs.readFileSync(file, 'utf8'),
    );
    expect(doc.hooks['UserPromptSubmit']).toHaveLength(1);
    expect(doc.hooks['UserPromptSubmit']![0]!.hooks[0]!.command).toContain('/usr/local/bin/node');
  });

  it('removes only our group, leaving the user\u2019s hooks intact', () => {
    const file = put(
      path.join(home, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'mine.sh' }] }] } }, null, 2),
    );
    installHooks(file, self);
    expect(removeHooks(file)).toBe('updated');
    const doc = parseJsonc<{ hooks: Record<string, { hooks: { command: string }[] }[]> }>(
      fs.readFileSync(file, 'utf8'),
    );
    expect(doc.hooks['UserPromptSubmit']).toHaveLength(1);
    expect(doc.hooks['UserPromptSubmit']![0]!.hooks[0]!.command).toBe('mine.sh');
    expect(hooksInstalled(file)).toBe(false);
  });

  it('removes the event key entirely when we were the only hook', () => {
    const file = put(path.join(home, '.claude', 'settings.json'), '{}');
    installHooks(file, self);
    removeHooks(file);
    const doc = parseJsonc<{ hooks?: Record<string, unknown> }>(fs.readFileSync(file, 'utf8'));
    expect(doc.hooks?.['UserPromptSubmit']).toBeUndefined();
  });

  it('is a no-op removing from a file that was never patched', () => {
    const file = put(path.join(home, '.claude', 'settings.json'), '{"model":"x"}');
    expect(removeHooks(file)).toBe('unchanged');
    expect(removeHooks(path.join(home, 'missing.json'))).toBe('unchanged');
  });

  it('identifies our groups by tag', () => {
    expect(isOurs({ hooks: [{ type: 'command', command: `x ${BRIDGE_TAG}` }] })).toBe(true);
    expect(isOurs({ hooks: [{ type: 'command', command: 'other' }] })).toBe(false);
  });
});

describe('tier 2: MCP registration', () => {
  it('registers a stdio server with absolute paths', () => {
    const def = selfServerDef(self);
    expect(def).toMatchObject({ transport: 'stdio', command: '/usr/local/bin/node' });
    expect((def as { args: string[] }).args).toEqual(['/opt/dev-library/dist/cli.js', 'serve']);
  });

  it('installs into an mcpServers client', () => {
    const file = put(path.join(home, '.claude.json'), '{"numStartups":3}');
    const a = buildAdapters()['claude-code'];
    expect(installMcp(a, file, self).action).toBe('installed');
    expect(mcpInstalled(a, file)).toBe(true);
    expect(parseJsonc<{ numStartups: number }>(fs.readFileSync(file, 'utf8')).numStartups).toBe(3);
  });

  it('installs into VS Code under servers', () => {
    const file = put(path.join(home, '.config', 'Code', 'User', 'mcp.json'), '{"servers":{}}');
    const a = buildAdapters().vscode;
    installMcp(a, file, self);
    const doc = parseJsonc<{ servers: Record<string, { type: string }> }>(fs.readFileSync(file, 'utf8'));
    expect(doc.servers[SERVER_ID]!.type).toBe('stdio');
  });

  it('installs into Zed under context_servers', () => {
    const file = put(path.join(home, '.config', 'zed', 'settings.json'), '{"theme":"x"}');
    installMcp(buildAdapters().zed, file, self);
    const doc = parseJsonc<{ context_servers: Record<string, unknown> }>(fs.readFileSync(file, 'utf8'));
    expect(doc.context_servers[SERVER_ID]).toBeTruthy();
  });

  it('installs into Codex TOML preserving comments', () => {
    const file = put(path.join(home, '.codex', 'config.toml'), '# mine\nmodel = "o3"\n');
    installMcp(buildAdapters().codex, file, self);
    const raw = fs.readFileSync(file, 'utf8');
    expect(raw).toContain('# mine');
    const doc = parseToml(raw) as { mcp_servers: Record<string, { command: string }> };
    expect(doc.mcp_servers[SERVER_ID]!.command).toBe('/usr/local/bin/node');
  });

  it('is idempotent and does not rewrite an identical entry', () => {
    const file = put(path.join(home, '.claude.json'), '{}');
    const a = buildAdapters()['claude-code'];
    installMcp(a, file, self);
    const once = fs.readFileSync(file, 'utf8');
    expect(installMcp(a, file, self).action).toBe('unchanged');
    expect(fs.readFileSync(file, 'utf8')).toBe(once);
  });

  it('updates when the paths change', () => {
    const file = put(path.join(home, '.claude.json'), '{}');
    const a = buildAdapters()['claude-code'];
    installMcp(a, file, { nodePath: '/old/node', cliPath: '/old/cli.js' });
    expect(installMcp(a, file, self).action).toBe('updated');
  });

  it('removes our entry and leaves the user\u2019s servers', () => {
    const file = put(
      path.join(home, '.claude.json'),
      JSON.stringify({ mcpServers: { github: { command: 'npx', args: ['-y', 'g'] } } }, null, 2),
    );
    const a = buildAdapters()['claude-code'];
    installMcp(a, file, self);
    expect(removeMcp(a, file)).toBe('updated');
    expect(Object.keys(a.read(file).servers)).toEqual(['github']);
  });

  it('reports unsupported for clients we do not patch', () => {
    const file = put(path.join(home, '.continue', 'config.json'), '{}');
    expect(installMcp(buildAdapters().continue, file, self).action).toBe('unsupported');
    expect(removeMcp(buildAdapters().continue, file)).toBe('unsupported');
  });
});

describe('tier 3: fallback rule block', () => {
  it('is exactly five content lines', () => {
    expect(RULE_BODY.split('\n')).toHaveLength(5);
  });

  it('tells the model to call devlib_resolve once per task', () => {
    expect(RULE_BODY).toContain('devlib_resolve');
    expect(RULE_BODY).toContain('devlib_read');
    expect(ruleBlock().startsWith(RULE_START)).toBe(true);
    expect(ruleBlock().endsWith(RULE_END)).toBe(true);
  });

  it('creates a rule file when absent', () => {
    const file = path.join(home, '.gemini', 'GEMINI.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    expect(applyRuleBlock(file).action).toBe('created');
    expect(fs.readFileSync(file, 'utf8')).toContain('devlib_resolve');
  });

  it('appends to an existing file without disturbing it', () => {
    const file = put(path.join(home, '.gemini', 'GEMINI.md'), '# My rules\n\nAlways write tests.\n');
    applyRuleBlock(file);
    const raw = fs.readFileSync(file, 'utf8');
    expect(raw).toContain('# My rules');
    expect(raw).toContain('Always write tests.');
    expect(raw).toContain(RULE_START);
  });

  it('is idempotent', () => {
    const file = put(path.join(home, 'GEMINI.md'), '# Mine\n');
    applyRuleBlock(file);
    const once = fs.readFileSync(file, 'utf8');
    expect(applyRuleBlock(file).action).toBe('unchanged');
    expect(fs.readFileSync(file, 'utf8')).toBe(once);
  });

  it('removal restores the user content exactly', () => {
    const original = '# My rules\n\nAlways write tests.\n';
    const file = put(path.join(home, 'GEMINI.md'), original);
    applyRuleBlock(file);
    expect(removeRuleBlock(file)).toBe('updated');
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
  });

  it('prefers a dedicated file inside a rules directory', () => {
    const rulesDir = path.join(home, '.cursor', 'rules');
    fs.mkdirSync(rulesDir, { recursive: true });
    const target = pickRuleTarget({ globalRuleDirs: [rulesDir], globalRuleFiles: ['/x/other.md'] })!;
    expect(target.dedicated).toBe(true);
    expect(target.file).toBe(path.join(rulesDir, 'dev-library.md'));
  });

  it('falls back to an existing rule file, then the first candidate', () => {
    const existing = put(path.join(home, 'B.md'), 'x');
    expect(pickRuleTarget({ globalRuleDirs: [], globalRuleFiles: ['/nope/A.md', existing] })!.file).toBe(existing);
    expect(pickRuleTarget({ globalRuleDirs: [], globalRuleFiles: ['/nope/A.md'] })!.file).toBe('/nope/A.md');
    expect(pickRuleTarget({ globalRuleDirs: [], globalRuleFiles: [] })).toBeNull();
  });
});

describe('applyBridges', () => {
  function setupClients(): void {
    put(path.join(home, '.claude', 'settings.json'), '{}');
    put(path.join(home, '.claude.json'), '{}');
    put(path.join(home, '.cursor', 'mcp.json'), '{"mcpServers":{}}');
    put(path.join(home, '.codex', 'config.toml'), '# codex\n');
    put(path.join(home, '.config', 'Code', 'User', 'mcp.json'), '{"servers":{}}');
  }

  it('installs all three tiers across detected clients', () => {
    setupClients();
    const clients = detectClients(ctx, { workspaceRoot: ws });
    const report = applyBridges({ ctx, dataDir, clients, self });

    const cc = report.clients.find((c) => c.clientId === 'claude-code')!;
    expect(cc.tier1[0]!.action).toMatch(/created|updated/);
    expect(cc.tier2[0]!.action).toBe('installed');
    expect(cc.tier3).toEqual([]); // hook-capable clients skip tier 3

    const cursor = report.clients.find((c) => c.clientId === 'cursor')!;
    expect(cursor.tier1).toEqual([]);
    expect(cursor.tier2[0]!.action).toBe('installed');
    expect(cursor.tier3.length).toBeGreaterThan(0);

    const codex = report.clients.find((c) => c.clientId === 'codex')!;
    expect(parseToml(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'))).toHaveProperty('mcp_servers');
    expect(codex.tier2[0]!.action).toBe('installed');
  });

  it('takes a timestamped backup of every file it touches', () => {
    setupClients();
    const clients = detectClients(ctx, { workspaceRoot: ws });
    applyBridges({ ctx, dataDir, clients, self });
    const manifest = readBackupManifest(path.join(dataDir, 'backups'));
    expect(manifest.length).toBeGreaterThan(0);
    expect(manifest.some((r) => r.original.endsWith('.claude.json'))).toBe(true);
    for (const rec of manifest) {
      if (!rec.createdByUs) expect(fs.existsSync(rec.backup)).toBe(true);
    }
  });

  it('writes nothing in dry-run mode', () => {
    setupClients();
    const before = fs.readFileSync(path.join(home, '.claude.json'), 'utf8');
    const clients = detectClients(ctx, { workspaceRoot: ws });
    const report = applyBridges({ ctx, dataDir, clients, self, dryRun: true });
    expect(report.dryRun).toBe(true);
    expect(report.backedUp).toEqual([]);
    expect(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(dataDir, 'backups'))).toBe(false);
    expect(report.clients.some((c) => c.tier2.some((t) => t.action === 'installed'))).toBe(true);
  });

  it('skips clients that are not detected', () => {
    const clients = detectClients(ctx, { workspaceRoot: ws });
    const report = applyBridges({ ctx, dataDir, clients, self });
    expect(report.clients).toEqual([]);
  });

  it('writes the workspace rule only for an explicitly trusted workspace', () => {
    setupClients();
    const clients = detectClients(ctx, { workspaceRoot: ws });
    const without = applyBridges({ ctx, dataDir, clients, self });
    expect(without.workspaceRule).toBeNull();
    expect(fs.existsSync(path.join(ws, 'AGENTS.md'))).toBe(false);

    const withTrust = applyBridges({ ctx, dataDir, clients, self, trustedWorkspace: ws });
    expect(withTrust.workspaceRule!.action).toBe('created');
    expect(fs.readFileSync(path.join(ws, 'AGENTS.md'), 'utf8')).toContain('devlib_resolve');
  });

  it('patches every existing global config for a client with several', () => {
    put(path.join(home, '.config', 'devin', 'mcp_config.json'), '{"mcpServers":{}}');
    put(path.join(home, '.codeium', 'windsurf', 'mcp_config.json'), '{"mcpServers":{}}');
    const clients = detectClients(ctx, { workspaceRoot: ws });
    const windsurf = clients.find((c) => c.id === 'windsurf')!;
    expect(mcpTargets(windsurf, ctx)).toHaveLength(2);
    const report = applyBridges({ ctx, dataDir, clients, self });
    expect(report.clients.find((c) => c.clientId === 'windsurf')!.tier2).toHaveLength(2);
  });

  it('is fully idempotent when run twice', () => {
    setupClients();
    const clients = detectClients(ctx, { workspaceRoot: ws });
    applyBridges({ ctx, dataDir, clients, self });
    const snapshot = ['.claude.json', '.claude/settings.json', '.cursor/mcp.json', '.codex/config.toml'].map((rel) =>
      fs.readFileSync(path.join(home, rel), 'utf8'),
    );
    applyBridges({ ctx, dataDir, clients, self });
    const after = ['.claude.json', '.claude/settings.json', '.cursor/mcp.json', '.codex/config.toml'].map((rel) =>
      fs.readFileSync(path.join(home, rel), 'utf8'),
    );
    expect(after).toEqual(snapshot);
  });
});

describe('bridgeHealth', () => {
  it('reports which tiers are live', () => {
    put(path.join(home, '.claude', 'settings.json'), '{}');
    put(path.join(home, '.claude.json'), '{}');
    put(path.join(home, '.cursor', 'mcp.json'), '{"mcpServers":{}}');
    const clients = detectClients(ctx, { workspaceRoot: ws });

    const before = bridgeHealth(ctx, clients);
    expect(before.find((h) => h.clientId === 'claude-code')).toMatchObject({ hook: false, mcp: false });

    applyBridges({ ctx, dataDir, clients, self });
    const after = bridgeHealth(ctx, clients);
    expect(after.find((h) => h.clientId === 'claude-code')).toMatchObject({ hook: true, mcp: true });
    expect(after.find((h) => h.clientId === 'cursor')).toMatchObject({ hook: null, mcp: true, rule: true });
  });
});

describe('removeBridges', () => {
  it('removes every marker while preserving user content', () => {
    const claudeOriginal = JSON.stringify({ numStartups: 9, mcpServers: { github: { command: 'npx' } } }, null, 2);
    put(path.join(home, '.claude.json'), claudeOriginal);
    put(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus' }, null, 2));
    const geminiOriginal = '# My gemini rules\n';
    put(path.join(home, '.gemini', 'GEMINI.md'), geminiOriginal);
    put(path.join(home, '.gemini', 'settings.json'), '{"mcpServers":{}}');

    const clients = detectClients(ctx, { workspaceRoot: ws });
    applyBridges({ ctx, dataDir, clients, self, trustedWorkspace: ws });
    removeBridges({ ctx, clients, workspaceRoot: ws });

    const claude = parseJsonc<{ numStartups: number; mcpServers: Record<string, unknown> }>(
      fs.readFileSync(path.join(home, '.claude.json'), 'utf8'),
    );
    expect(claude.numStartups).toBe(9);
    expect(Object.keys(claude.mcpServers)).toEqual(['github']);

    const settings = parseJsonc<{ model: string }>(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
    expect(settings.model).toBe('opus');
    expect(hooksInstalled(path.join(home, '.claude', 'settings.json'))).toBe(false);

    expect(fs.readFileSync(path.join(home, '.gemini', 'GEMINI.md'), 'utf8')).toBe(geminiOriginal);
    expect(fs.readFileSync(path.join(ws, 'AGENTS.md'), 'utf8')).not.toContain(RULE_START);
  });

  it('leaves health reporting all-clear afterwards', () => {
    put(path.join(home, '.claude', 'settings.json'), '{}');
    put(path.join(home, '.claude.json'), '{}');
    const clients = detectClients(ctx, { workspaceRoot: ws });
    applyBridges({ ctx, dataDir, clients, self });
    removeBridges({ ctx, clients });
    const health = bridgeHealth(ctx, clients).find((h) => h.clientId === 'claude-code')!;
    expect(health).toMatchObject({ hook: false, mcp: false });
  });

  it('is safe to run when nothing was ever installed', () => {
    const clients = detectClients(ctx, { workspaceRoot: ws });
    expect(() => removeBridges({ ctx, clients, workspaceRoot: ws })).not.toThrow();
  });
});

describe('full backup restore (the explicit escape hatch)', () => {
  it('returns every touched file to its pre-install bytes', () => {
    const original = JSON.stringify({ mcpServers: { github: { command: 'npx' } } }, null, 2);
    put(path.join(home, '.claude.json'), original);
    put(path.join(home, '.claude', 'settings.json'), '{}');
    const clients = detectClients(ctx, { workspaceRoot: ws });
    applyBridges({ ctx, dataDir, clients, self });

    const results = restoreAll(path.join(dataDir, 'backups'));
    expect(results.some((r) => r.action === 'restored')).toBe(true);
    expect(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).toBe(original);
  });
});

describe('hook runner', () => {
  it('parses a payload and extracts the fields it needs', () => {
    const p = parsePayload(JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: '/x', prompt: 'do a thing', session_id: 's1' }));
    expect(eventName(p)).toBe('UserPromptSubmit');
    expect(taskHint(p)).toBe('do a thing');
    expect(sessionId(p)).toBe('s1');
  });

  it('tolerates junk and empty input', () => {
    expect(parsePayload('')).toEqual({});
    expect(parsePayload('not json')).toEqual({});
    expect(parsePayload('[1,2]')).toEqual({});
    expect(eventName({})).toBe('UserPromptSubmit');
  });

  it('injects matched skills as additionalContext', async () => {
    put(path.join(ws, 'package.json'), JSON.stringify({ dependencies: { react: '^18' } }));
    put(path.join(ws, 'src', 'a.tsx'), 'x');
    put(
      path.join(home, '.claude', 'skills', 'tsx-rules', 'SKILL.md'),
      '---\nname: tsx-rules\ndescription: d\nmatch:\n  globs: ["src/**/*.tsx"]\n---\nUse strict props.\n',
    );
    const out = await runHook({
      ctx,
      dataDir,
      clientId: 'claude-code',
      raw: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: ws, prompt: 'edit a component', session_id: 's1' }),
    });
    expect(out.hookSpecificOutput!.hookEventName).toBe('UserPromptSubmit');
    expect(out.hookSpecificOutput!.additionalContext).toContain('Use strict props.');
  });

  it('returns empty output when nothing matches, rather than noise', async () => {
    const out = await runHook({
      ctx,
      dataDir,
      clientId: 'claude-code',
      raw: JSON.stringify({ cwd: ws, prompt: 'anything' }),
    });
    expect(out).toEqual({});
  });

  it('never throws on a malformed payload', async () => {
    await expect(runHook({ ctx, dataDir, clientId: null, raw: 'garbage' })).resolves.toBeDefined();
  });

  it('does not re-inject the same skill later in the same session', async () => {
    put(path.join(ws, 'package.json'), JSON.stringify({ dependencies: { react: '^18' } }));
    put(path.join(ws, 'src', 'a.tsx'), 'x');
    put(
      path.join(home, '.claude', 'skills', 'tsx-rules', 'SKILL.md'),
      '---\nname: tsx-rules\ndescription: d\nmatch:\n  globs: ["src/**/*.tsx"]\n---\nUse strict props.\n',
    );
    const payload = JSON.stringify({ cwd: ws, prompt: 'edit', session_id: 'same-session' });
    const first = await runHook({ ctx, dataDir, clientId: 'claude-code', raw: payload });
    expect(first.hookSpecificOutput!.additionalContext).toContain('Use strict props.');
    const second = await runHook({ ctx, dataDir, clientId: 'claude-code', raw: payload });
    expect(second.hookSpecificOutput?.additionalContext ?? '').not.toContain('Use strict props.');
  });
});

describe('hook session store', () => {
  it('round-trips served hashes', () => {
    expect(loadServed(dataDir, 's1').size).toBe(0);
    saveServed(dataDir, 's1', new Set(['a', 'b']));
    expect([...loadServed(dataDir, 's1')].sort()).toEqual(['a', 'b']);
  });

  it('is a no-op without a session id', () => {
    saveServed(dataDir, null, new Set(['a']));
    expect(loadServed(dataDir, null).size).toBe(0);
  });

  it('prunes session files older than a day', () => {
    saveServed(dataDir, 's-old', new Set(['x']));
    expect(pruneSessions(dataDir, Date.now() + 48 * 60 * 60 * 1000)).toBe(1);
    expect(loadServed(dataDir, 's-old').size).toBe(0);
  });

  it('keeps recent sessions', () => {
    saveServed(dataDir, 's-new', new Set(['x']));
    expect(pruneSessions(dataDir)).toBe(0);
  });
});
