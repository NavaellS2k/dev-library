import { exists, isDir, isFile } from '../fsx.js';
import type { OsContext } from '../os-context.js';
import { pathFor } from '../os-context.js';
import {
  appConfigRoot,
  clientPathSpecs,
  dotConfigRoot,
  vscodeUserDir,
} from '../paths.js';
import { ALL_CLIENT_IDS, type ClientId, type DetectedClient } from '../types.js';
import {
  createJsonAdapter,
  defaultSerialize,
  vscodeSerialize,
  zedSerialize,
} from './json-adapter.js';
import { createCodexAdapter } from './toml-adapter.js';
import { CLIENT_LABELS, type ClientAdapter } from './types.js';

/**
 * The adapter registry.
 *
 * Tool caps, hook capability and native lazy tool loading are per-client facts
 * that drive the bridge and the token-tax meter, so they live here rather than
 * being guessed at the call site.
 */
export function buildAdapters(): Record<ClientId, ClientAdapter> {
  return {
    'claude-code': createJsonAdapter({
      id: 'claude-code',
      label: CLIENT_LABELS['claude-code'],
      rootKey: 'mcpServers',
      pathKeys: ['mcpServers'],
      hooksCapable: true,
      nativeLazyTools: true,
      serialize: defaultSerialize,
    }),
    'claude-desktop': createJsonAdapter({
      id: 'claude-desktop',
      label: CLIENT_LABELS['claude-desktop'],
      rootKey: 'mcpServers',
      pathKeys: ['mcpServers'],
      requiresRestart: true,
    }),
    cursor: createJsonAdapter({
      id: 'cursor',
      label: CLIENT_LABELS.cursor,
      rootKey: 'mcpServers',
      pathKeys: ['mcpServers'],
      toolCap: 40,
      toolCapKind: 'soft',
      nativeLazyTools: true,
    }),
    vscode: createJsonAdapter({
      id: 'vscode',
      label: CLIENT_LABELS.vscode,
      rootKey: 'servers',
      pathKeys: ['servers'],
      toolCap: 128,
      toolCapKind: 'hard',
      requiresRestart: true,
      serialize: vscodeSerialize,
    }),
    windsurf: createJsonAdapter({
      id: 'windsurf',
      label: CLIENT_LABELS.windsurf,
      rootKey: 'mcpServers',
      pathKeys: ['mcpServers'],
      toolCap: 100,
      toolCapKind: 'hard',
      supportsDisabledTools: true,
      requiresRestart: true,
    }),
    gemini: createJsonAdapter({
      id: 'gemini',
      label: CLIENT_LABELS.gemini,
      rootKey: 'mcpServers',
      pathKeys: ['mcpServers'],
    }),
    codex: createCodexAdapter(),
    zed: createJsonAdapter({
      id: 'zed',
      label: CLIENT_LABELS.zed,
      rootKey: 'context_servers',
      pathKeys: ['context_servers'],
      requiresRestart: true,
      serialize: zedSerialize,
    }),
    cline: createJsonAdapter({
      id: 'cline',
      label: CLIENT_LABELS.cline,
      rootKey: 'mcpServers',
      pathKeys: ['mcpServers'],
    }),
    roo: createJsonAdapter({
      id: 'roo',
      label: CLIENT_LABELS.roo,
      rootKey: 'mcpServers',
      pathKeys: ['mcpServers'],
    }),
    // The three below are detected and harvested, and get the Tier-3 rule
    // block, but we do not patch their MCP config: their schemas are not
    // stable enough across versions to edit without risking the user's setup.
    opencode: createJsonAdapter({
      id: 'opencode',
      label: CLIENT_LABELS.opencode,
      rootKey: 'mcpServers',
      pathKeys: ['mcp'],
      canWriteMcp: false,
    }),
    continue: createJsonAdapter({
      id: 'continue',
      label: CLIENT_LABELS.continue,
      rootKey: 'mcpServers',
      pathKeys: ['mcpServers'],
      canWriteMcp: false,
    }),
    aider: createJsonAdapter({
      id: 'aider',
      label: CLIENT_LABELS.aider,
      rootKey: 'mcpServers',
      pathKeys: ['mcpServers'],
      canWriteMcp: false,
    }),
  };
}

/**
 * Paths whose existence proves a client is installed, even when it has no MCP
 * config yet. Without these, a freshly installed client looks absent.
 */
export function clientMarkers(ctx: OsContext): Record<ClientId, string[]> {
  const p = pathFor(ctx);
  const home = ctx.platform === 'win32' ? (ctx.env['USERPROFILE'] ?? ctx.homedir) : ctx.homedir;
  const vsUser = vscodeUserDir(ctx);
  return {
    'claude-code': [p.join(home, '.claude'), p.join(home, '.claude.json')],
    'claude-desktop': [p.join(appConfigRoot(ctx), 'Claude')],
    cursor: [p.join(home, '.cursor')],
    vscode: [vsUser],
    windsurf: [p.join(home, '.codeium', 'windsurf'), p.join(dotConfigRoot(ctx), 'devin')],
    gemini: [p.join(home, '.gemini')],
    codex: [p.join(home, '.codex')],
    zed: [
      ctx.platform === 'win32'
        ? p.join(ctx.env['APPDATA'] ?? p.join(home, 'AppData', 'Roaming'), 'Zed')
        : p.join(dotConfigRoot(ctx), 'zed'),
    ],
    cline: [
      p.join(home, '.cline'),
      p.join(vsUser, 'globalStorage', 'saoudrizwan.claude-dev'),
    ],
    roo: [p.join(vsUser, 'globalStorage', 'rooveterinaryinc.roo-cline')],
    opencode: [p.join(home, '.opencode'), p.join(dotConfigRoot(ctx), 'opencode')],
    continue: [p.join(home, '.continue')],
    aider: [p.join(home, '.aider.conf.yml')],
  };
}

export interface DetectOptions {
  /** Project root used to resolve workspace-relative paths. */
  workspaceRoot?: string | null;
  /** Restrict detection to these clients. */
  only?: ClientId[] | null;
}

export function detectClients(ctx: OsContext, opts: DetectOptions = {}): DetectedClient[] {
  const adapters = buildAdapters();
  const specs = clientPathSpecs(ctx);
  const markers = clientMarkers(ctx);
  const p = pathFor(ctx);
  const root = opts.workspaceRoot ?? null;
  const only = opts.only && opts.only.length > 0 ? new Set(opts.only) : null;

  const out: DetectedClient[] = [];
  for (const id of ALL_CLIENT_IDS) {
    if (only && !only.has(id)) continue;
    const adapter = adapters[id];
    const spec = specs[id];

    const resolveWs = (rel: string): string | null => (root ? p.join(root, rel) : null);
    const wsConfigs = spec.workspaceConfigs
      .map(resolveWs)
      .filter((x): x is string => x !== null);
    const wsSkillDirs = spec.workspaceSkillDirs
      .map(resolveWs)
      .filter((x): x is string => x !== null);
    const wsRuleFiles = spec.workspaceRuleFiles
      .map(resolveWs)
      .filter((x): x is string => x !== null);

    const candidates = [...spec.globalConfigs, ...wsConfigs];
    const configs = candidates.filter((f) => isFile(f));
    const skillDirs = [...spec.globalSkillDirs, ...wsSkillDirs];
    const ruleFiles = [...spec.globalRuleFiles, ...wsRuleFiles];

    const detected =
      configs.length > 0 ||
      markers[id].some((m) => exists(m)) ||
      skillDirs.some((d) => isDir(d)) ||
      spec.globalRuleFiles.some((f) => isFile(f));

    out.push({
      id,
      label: adapter.label,
      detected,
      configs,
      candidates,
      format: adapter.format,
      rootKey: adapter.rootKey,
      toolCap: adapter.toolCap,
      toolCapKind: adapter.toolCapKind,
      hooksCapable: adapter.hooksCapable,
      nativeLazyTools: adapter.nativeLazyTools,
      supportsDisabledTools: adapter.supportsDisabledTools,
      ruleFiles,
      skillDirs,
      requiresRestart: adapter.requiresRestart,
      hookConfig: spec.hookConfig,
      canWriteMcp: adapter.canWriteMcp,
    });
  }
  // Deterministic order (ALL_CLIENT_IDS is already sorted) keeps summaries,
  // registry writes and prompt-cached tool lists stable across runs.
  return out;
}

export { CLIENT_LABELS } from './types.js';
export type { ClientAdapter, ReadResult } from './types.js';
