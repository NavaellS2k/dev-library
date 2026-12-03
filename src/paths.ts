import type { OsContext } from './os-context.js';
import { envGet, pathFor } from './os-context.js';
import type { ClientId } from './types.js';

/** Config/skill/rule locations for one client, split by scope. */
export interface ClientPathSpec {
  /** Absolute user-global config files holding MCP server maps. */
  globalConfigs: string[];
  /** Project-relative config files holding MCP server maps. */
  workspaceConfigs: string[];
  /** Absolute user-global skill directories. */
  globalSkillDirs: string[];
  /** Project-relative skill directories. */
  workspaceSkillDirs: string[];
  /** Absolute user-global rule/instruction files (Tier-3 fallback target). */
  globalRuleFiles: string[];
  /**
   * User-global rule DIRECTORIES, where the client loads every file it finds.
   * Preferred Tier-3 target when present: we can own a whole file there rather
   * than appending a block to something the user wrote.
   */
  globalRuleDirs: string[];
  /** Project-relative rule/instruction files. */
  workspaceRuleFiles: string[];
  /** Absolute file holding lifecycle hook registrations, when supported. */
  hookConfig: string | null;
}

const DIR_NAME = 'dev-library';

/**
 * Ordered data-directory candidates.
 *
 * DEVLIB_HOME wins. Otherwise a pre-existing ~/.dev-library is honoured (it is
 * the path most of the documentation refers to), and failing that we fall back
 * to the platform-correct location: XDG on Linux, Application Support on macOS,
 * LOCALAPPDATA on Windows.
 */
export function dataDirCandidates(ctx: OsContext): string[] {
  const p = pathFor(ctx);
  const out: string[] = [];
  const override = envGet(ctx, 'DEVLIB_HOME');
  if (override) out.push(override);
  out.push(p.join(ctx.homedir, '.dev-library'));
  out.push(platformDataDir(ctx));
  return dedupe(out);
}

export function platformDataDir(ctx: OsContext): string {
  const p = pathFor(ctx);
  if (ctx.platform === 'win32') {
    const base =
      envGet(ctx, 'LOCALAPPDATA') ??
      envGet(ctx, 'APPDATA') ??
      p.join(userProfile(ctx), 'AppData', 'Local');
    return p.join(base, DIR_NAME);
  }
  if (ctx.platform === 'darwin') {
    return p.join(ctx.homedir, 'Library', 'Application Support', DIR_NAME);
  }
  const xdg = envGet(ctx, 'XDG_DATA_HOME');
  return p.join(xdg && xdg.trim() !== '' ? xdg : p.join(ctx.homedir, '.local', 'share'), DIR_NAME);
}

/**
 * Pick the data directory. `exists` is injected so this stays pure and testable;
 * callers pass fs.existsSync.
 */
export function resolveDataDir(ctx: OsContext, exists: (p: string) => boolean): string {
  const candidates = dataDirCandidates(ctx);
  const override = envGet(ctx, 'DEVLIB_HOME');
  if (override) return candidates[0]!;
  for (const c of candidates) {
    if (exists(c)) return c;
  }
  // Nothing exists yet: create at the platform-correct location.
  return platformDataDir(ctx);
}

export function cacheDir(ctx: OsContext): string {
  const p = pathFor(ctx);
  if (ctx.platform === 'win32') {
    const base = envGet(ctx, 'LOCALAPPDATA') ?? p.join(userProfile(ctx), 'AppData', 'Local');
    return p.join(base, DIR_NAME, 'cache');
  }
  if (ctx.platform === 'darwin') return p.join(ctx.homedir, 'Library', 'Caches', DIR_NAME);
  const xdg = envGet(ctx, 'XDG_CACHE_HOME');
  return p.join(xdg && xdg.trim() !== '' ? xdg : p.join(ctx.homedir, '.cache'), DIR_NAME);
}

/** Files inside the data directory. */
export function dataPaths(dir: string, ctx: OsContext) {
  const p = pathFor(ctx);
  return {
    root: dir,
    index: p.join(dir, 'index.json'),
    registry: p.join(dir, 'mcp-registry.json'),
    telemetry: p.join(dir, 'telemetry.json'),
    trust: p.join(dir, 'trust.json'),
    config: p.join(dir, 'config.json'),
    skills: p.join(dir, 'skills'),
    backups: p.join(dir, 'backups'),
    icons: p.join(dir, 'icons'),
  };
}

function userProfile(ctx: OsContext): string {
  return envGet(ctx, 'USERPROFILE') ?? ctx.homedir;
}

function appData(ctx: OsContext): string {
  const p = pathFor(ctx);
  return envGet(ctx, 'APPDATA') ?? p.join(userProfile(ctx), 'AppData', 'Roaming');
}

/**
 * Root directory that holds per-application config on this platform:
 *   win32  %APPDATA%
 *   darwin ~/Library/Application Support
 *   linux  $XDG_CONFIG_HOME or ~/.config
 */
export function appConfigRoot(ctx: OsContext): string {
  const p = pathFor(ctx);
  if (ctx.platform === 'win32') return appData(ctx);
  if (ctx.platform === 'darwin') return p.join(ctx.homedir, 'Library', 'Application Support');
  const xdg = envGet(ctx, 'XDG_CONFIG_HOME');
  return xdg && xdg.trim() !== '' ? xdg : p.join(ctx.homedir, '.config');
}

/** Linux/macOS XDG-style config root, used by tools that ignore Application Support. */
export function dotConfigRoot(ctx: OsContext): string {
  const p = pathFor(ctx);
  if (ctx.platform === 'win32') return appData(ctx);
  const xdg = envGet(ctx, 'XDG_CONFIG_HOME');
  return xdg && xdg.trim() !== '' ? xdg : p.join(ctx.homedir, '.config');
}

export function desktopDir(ctx: OsContext): string {
  const p = pathFor(ctx);
  if (ctx.platform === 'win32') return p.join(userProfile(ctx), 'Desktop');
  return p.join(ctx.homedir, 'Desktop');
}

export function applicationsDir(ctx: OsContext): string {
  const p = pathFor(ctx);
  if (ctx.platform === 'darwin') return p.join(ctx.homedir, 'Applications');
  if (ctx.platform === 'win32') {
    return p.join(appData(ctx), 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  }
  const xdg = envGet(ctx, 'XDG_DATA_HOME');
  return p.join(
    xdg && xdg.trim() !== '' ? xdg : p.join(ctx.homedir, '.local', 'share'),
    'applications',
  );
}

/** VS Code user directory, which several extensions nest their settings under. */
export function vscodeUserDir(ctx: OsContext): string {
  const p = pathFor(ctx);
  if (ctx.platform === 'linux') return p.join(dotConfigRoot(ctx), 'Code', 'User');
  return p.join(appConfigRoot(ctx), 'Code', 'User');
}

function vscodeGlobalStorage(ctx: OsContext, extensionId: string, file: string): string {
  const p = pathFor(ctx);
  return p.join(vscodeUserDir(ctx), 'globalStorage', extensionId, 'settings', file);
}

/**
 * The full per-client path table. Workspace entries are project-relative and
 * get resolved against a project root by the adapters.
 */
export function clientPathSpecs(ctx: OsContext): Record<ClientId, ClientPathSpec> {
  const p = pathFor(ctx);
  const home = ctx.homedir;
  const cliHome = ctx.platform === 'win32' ? userProfile(ctx) : home;

  return {
    'claude-code': {
      globalConfigs: [p.join(cliHome, '.claude.json')],
      workspaceConfigs: ['.mcp.json'],
      globalSkillDirs: [p.join(cliHome, '.claude', 'skills'), p.join(cliHome, '.claude', 'commands')],
      workspaceSkillDirs: [
        p.join('.claude', 'skills'),
        p.join('.claude', 'commands'),
        p.join('.agents', 'skills'),
      ],
      globalRuleFiles: [p.join(cliHome, '.claude', 'CLAUDE.md')],
      globalRuleDirs: [],
      workspaceRuleFiles: ['CLAUDE.md', 'AGENTS.md'],
      hookConfig: p.join(cliHome, '.claude', 'settings.json'),
    },
    'claude-desktop': {
      globalConfigs: [p.join(appConfigRoot(ctx), 'Claude', 'claude_desktop_config.json')],
      workspaceConfigs: [],
      globalSkillDirs: [p.join(appConfigRoot(ctx), 'Claude', 'skills')],
      workspaceSkillDirs: [],
      globalRuleFiles: [],
      globalRuleDirs: [],
      workspaceRuleFiles: [],
      hookConfig: null,
    },
    cursor: {
      globalConfigs: [p.join(cliHome, '.cursor', 'mcp.json')],
      workspaceConfigs: [p.join('.cursor', 'mcp.json')],
      globalSkillDirs: [p.join(cliHome, '.cursor', 'rules')],
      workspaceSkillDirs: [p.join('.cursor', 'rules')],
      globalRuleFiles: [],
      globalRuleDirs: [p.join(cliHome, '.cursor', 'rules')],
      workspaceRuleFiles: ['.cursorrules', 'AGENTS.md'],
      hookConfig: null,
    },
    vscode: {
      globalConfigs: [p.join(vscodeUserDir(ctx), 'mcp.json')],
      workspaceConfigs: [p.join('.vscode', 'mcp.json')],
      globalSkillDirs: [],
      workspaceSkillDirs: [p.join('.github', 'instructions')],
      globalRuleFiles: [],
      globalRuleDirs: [],
      workspaceRuleFiles: [p.join('.github', 'copilot-instructions.md')],
      hookConfig: null,
    },
    windsurf: {
      globalConfigs: [
        p.join(dotConfigRoot(ctx), 'devin', 'mcp_config.json'),
        p.join(cliHome, '.codeium', 'windsurf', 'mcp_config.json'),
      ],
      workspaceConfigs: [],
      globalSkillDirs: [],
      workspaceSkillDirs: [],
      globalRuleFiles: [p.join(cliHome, '.codeium', 'windsurf', 'memories', 'global_rules.md')],
      globalRuleDirs: [],
      workspaceRuleFiles: ['.windsurfrules', 'AGENTS.md'],
      hookConfig: null,
    },
    gemini: {
      globalConfigs: [p.join(cliHome, '.gemini', 'settings.json')],
      workspaceConfigs: [p.join('.gemini', 'settings.json')],
      globalSkillDirs: [
        p.join(cliHome, '.gemini', 'skills'),
        p.join(cliHome, '.gemini', 'extensions'),
      ],
      workspaceSkillDirs: [],
      globalRuleFiles: [p.join(cliHome, '.gemini', 'GEMINI.md')],
      globalRuleDirs: [],
      workspaceRuleFiles: ['GEMINI.md', 'AGENTS.md'],
      hookConfig: null,
    },
    codex: {
      globalConfigs: [p.join(cliHome, '.codex', 'config.toml')],
      workspaceConfigs: [],
      globalSkillDirs: [p.join(cliHome, '.codex', 'skills')],
      workspaceSkillDirs: [],
      globalRuleFiles: [p.join(cliHome, '.codex', 'AGENTS.md')],
      globalRuleDirs: [],
      workspaceRuleFiles: ['AGENTS.md'],
      hookConfig: null,
    },
    zed: {
      globalConfigs: [
        ctx.platform === 'win32'
          ? p.join(appData(ctx), 'Zed', 'settings.json')
          : p.join(dotConfigRoot(ctx), 'zed', 'settings.json'),
      ],
      workspaceConfigs: [],
      globalSkillDirs: [],
      workspaceSkillDirs: [],
      globalRuleFiles: [],
      globalRuleDirs: [],
      workspaceRuleFiles: ['AGENTS.md'],
      hookConfig: null,
    },
    cline: {
      globalConfigs: dedupe(
        [
          envGet(ctx, 'CLINE_MCP_SETTINGS_PATH'),
          p.join(cliHome, '.cline', 'data', 'settings', 'cline_mcp_settings.json'),
          vscodeGlobalStorage(ctx, 'saoudrizwan.claude-dev', 'cline_mcp_settings.json'),
        ].filter((x): x is string => Boolean(x)),
      ),
      workspaceConfigs: [],
      globalSkillDirs: [],
      workspaceSkillDirs: [],
      globalRuleFiles: [],
      globalRuleDirs: [],
      workspaceRuleFiles: [p.join('.clinerules'), 'AGENTS.md'],
      hookConfig: null,
    },
    roo: {
      globalConfigs: [
        vscodeGlobalStorage(ctx, 'rooveterinaryinc.roo-cline', 'mcp_settings.json'),
      ],
      workspaceConfigs: [p.join('.roo', 'mcp.json')],
      globalSkillDirs: [],
      workspaceSkillDirs: [],
      globalRuleFiles: [],
      globalRuleDirs: [],
      workspaceRuleFiles: ['.roorules', 'AGENTS.md'],
      hookConfig: null,
    },
    opencode: {
      globalConfigs: [
        p.join(cliHome, '.opencode', 'opencode.json'),
        p.join(dotConfigRoot(ctx), 'opencode', 'opencode.json'),
      ],
      workspaceConfigs: ['opencode.json'],
      globalSkillDirs: [p.join(cliHome, '.opencode', 'skills')],
      workspaceSkillDirs: [],
      globalRuleFiles: [],
      globalRuleDirs: [],
      workspaceRuleFiles: ['AGENTS.md'],
      hookConfig: null,
    },
    continue: {
      globalConfigs: [
        p.join(cliHome, '.continue', 'config.json'),
        p.join(cliHome, '.continue', 'config.yaml'),
      ],
      workspaceConfigs: [],
      globalSkillDirs: [],
      workspaceSkillDirs: [],
      globalRuleFiles: [],
      globalRuleDirs: [],
      workspaceRuleFiles: ['AGENTS.md'],
      hookConfig: null,
    },
    aider: {
      globalConfigs: [p.join(cliHome, '.aider.conf.yml')],
      workspaceConfigs: ['.aider.conf.yml'],
      globalSkillDirs: [],
      workspaceSkillDirs: [],
      globalRuleFiles: [],
      globalRuleDirs: [],
      workspaceRuleFiles: ['CONVENTIONS.md', 'AGENTS.md'],
      hookConfig: null,
    },
  };
}

/** Universal stores that are not tied to any single client. */
export function universalPaths(ctx: OsContext, dataDir: string) {
  const p = pathFor(ctx);
  return {
    globalSkillDirs: [p.join(dataDir, 'skills')],
    workspaceSkillDirs: [p.join('.agents', 'skills'), p.join('.dev-library', 'skills')],
    workspaceConfigs: ['.mcp.json'],
    ignoreFile: '.devlibignore',
  };
}

function dedupe(items: string[]): string[] {
  return [...new Set(items)];
}
