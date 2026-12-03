import { describe, expect, it } from 'vitest';
import { envGet, normalizePlatform, pathFor, type OsContext } from '../src/os-context.js';
import {
  appConfigRoot,
  applicationsDir,
  cacheDir,
  clientPathSpecs,
  dataDirCandidates,
  dataPaths,
  desktopDir,
  dotConfigRoot,
  platformDataDir,
  resolveDataDir,
  universalPaths,
  vscodeUserDir,
} from '../src/paths.js';

const linux: OsContext = {
  platform: 'linux',
  homedir: '/home/ada',
  cwd: '/home/ada/proj',
  env: {},
};

const mac: OsContext = {
  platform: 'darwin',
  homedir: '/Users/ada',
  cwd: '/Users/ada/proj',
  env: {},
};

const win: OsContext = {
  platform: 'win32',
  homedir: 'C:\\Users\\Ada',
  cwd: 'C:\\Users\\Ada\\proj',
  env: {
    USERPROFILE: 'C:\\Users\\Ada',
    APPDATA: 'C:\\Users\\Ada\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\Ada\\AppData\\Local',
  },
};

describe('normalizePlatform', () => {
  it('maps other posix platforms onto the XDG layout', () => {
    expect(normalizePlatform('freebsd')).toBe('linux');
    expect(normalizePlatform('win32')).toBe('win32');
    expect(normalizePlatform('darwin')).toBe('darwin');
  });
});

describe('pathFor', () => {
  it('builds windows paths on any host', () => {
    expect(pathFor(win).join('a', 'b')).toBe('a\\b');
    expect(pathFor(linux).join('a', 'b')).toBe('a/b');
  });
});

describe('envGet', () => {
  it('is case-insensitive on windows only', () => {
    const w = { ...win, env: { ...win.env, FooBar: 'x' } };
    expect(envGet(w, 'FOOBAR')).toBe('x');
    const l = { ...linux, env: { FooBar: 'x' } };
    expect(envGet(l, 'FOOBAR')).toBeUndefined();
    expect(envGet(l, 'FooBar')).toBe('x');
  });
});

describe('platform data dir', () => {
  it('uses XDG_DATA_HOME on linux', () => {
    expect(platformDataDir({ ...linux, env: { XDG_DATA_HOME: '/custom/share' } })).toBe(
      '/custom/share/dev-library',
    );
  });

  it('falls back to ~/.local/share on linux', () => {
    expect(platformDataDir(linux)).toBe('/home/ada/.local/share/dev-library');
  });

  it('ignores an empty XDG_DATA_HOME', () => {
    expect(platformDataDir({ ...linux, env: { XDG_DATA_HOME: '  ' } })).toBe(
      '/home/ada/.local/share/dev-library',
    );
  });

  it('uses Application Support on macOS', () => {
    expect(platformDataDir(mac)).toBe('/Users/ada/Library/Application Support/dev-library');
  });

  it('uses LOCALAPPDATA on windows', () => {
    expect(platformDataDir(win)).toBe('C:\\Users\\Ada\\AppData\\Local\\dev-library');
  });

  it('synthesises AppData\\Local when the variable is missing', () => {
    expect(platformDataDir({ ...win, env: { USERPROFILE: 'C:\\Users\\Ada' } })).toBe(
      'C:\\Users\\Ada\\AppData\\Local\\dev-library',
    );
  });
});

describe('resolveDataDir', () => {
  it('honours DEVLIB_HOME above everything', () => {
    const ctx = { ...linux, env: { DEVLIB_HOME: '/opt/devlib' } };
    expect(resolveDataDir(ctx, () => true)).toBe('/opt/devlib');
  });

  it('prefers an existing ~/.dev-library', () => {
    expect(resolveDataDir(linux, (p) => p === '/home/ada/.dev-library')).toBe(
      '/home/ada/.dev-library',
    );
  });

  it('falls back to the platform location when nothing exists', () => {
    expect(resolveDataDir(linux, () => false)).toBe('/home/ada/.local/share/dev-library');
    expect(resolveDataDir(win, () => false)).toBe('C:\\Users\\Ada\\AppData\\Local\\dev-library');
  });

  it('lists candidates in priority order', () => {
    const ctx = { ...linux, env: { DEVLIB_HOME: '/opt/devlib' } };
    expect(dataDirCandidates(ctx)[0]).toBe('/opt/devlib');
    expect(dataDirCandidates(linux)[0]).toBe('/home/ada/.dev-library');
  });
});

describe('cache dir', () => {
  it('respects XDG_CACHE_HOME', () => {
    expect(cacheDir({ ...linux, env: { XDG_CACHE_HOME: '/c' } })).toBe('/c/dev-library');
    expect(cacheDir(linux)).toBe('/home/ada/.cache/dev-library');
  });

  it('uses Caches on macOS', () => {
    expect(cacheDir(mac)).toBe('/Users/ada/Library/Caches/dev-library');
  });
});

describe('dataPaths', () => {
  it('derives every store path from the root', () => {
    const d = dataPaths('/home/ada/.dev-library', linux);
    expect(d.registry).toBe('/home/ada/.dev-library/mcp-registry.json');
    expect(d.telemetry).toBe('/home/ada/.dev-library/telemetry.json');
    expect(d.trust).toBe('/home/ada/.dev-library/trust.json');
    expect(d.backups).toBe('/home/ada/.dev-library/backups');
    expect(d.skills).toBe('/home/ada/.dev-library/skills');
  });

  it('uses windows separators under a windows context', () => {
    expect(dataPaths('C:\\d', win).index).toBe('C:\\d\\index.json');
  });
});

describe('config roots', () => {
  it('maps per platform', () => {
    expect(appConfigRoot(linux)).toBe('/home/ada/.config');
    expect(appConfigRoot({ ...linux, env: { XDG_CONFIG_HOME: '/xc' } })).toBe('/xc');
    expect(appConfigRoot(mac)).toBe('/Users/ada/Library/Application Support');
    expect(appConfigRoot(win)).toBe('C:\\Users\\Ada\\AppData\\Roaming');
  });

  it('keeps dotConfigRoot on ~/.config for macOS tools that ignore Application Support', () => {
    expect(dotConfigRoot(mac)).toBe('/Users/ada/.config');
  });
});

describe('vscode user dir', () => {
  it('differs per platform', () => {
    expect(vscodeUserDir(linux)).toBe('/home/ada/.config/Code/User');
    expect(vscodeUserDir(mac)).toBe('/Users/ada/Library/Application Support/Code/User');
    expect(vscodeUserDir(win)).toBe('C:\\Users\\Ada\\AppData\\Roaming\\Code\\User');
  });
});

describe('desktop and applications dirs', () => {
  it('resolves shortcut targets per platform', () => {
    expect(desktopDir(linux)).toBe('/home/ada/Desktop');
    expect(desktopDir(win)).toBe('C:\\Users\\Ada\\Desktop');
    expect(applicationsDir(mac)).toBe('/Users/ada/Applications');
    expect(applicationsDir(linux)).toBe('/home/ada/.local/share/applications');
    expect(applicationsDir(win)).toContain('Start Menu\\Programs');
  });
});

describe('clientPathSpecs', () => {
  it('maps Claude Desktop config per platform', () => {
    expect(clientPathSpecs(win)['claude-desktop'].globalConfigs[0]).toBe(
      'C:\\Users\\Ada\\AppData\\Roaming\\Claude\\claude_desktop_config.json',
    );
    expect(clientPathSpecs(mac)['claude-desktop'].globalConfigs[0]).toBe(
      '/Users/ada/Library/Application Support/Claude/claude_desktop_config.json',
    );
    expect(clientPathSpecs(linux)['claude-desktop'].globalConfigs[0]).toBe(
      '/home/ada/.config/Claude/claude_desktop_config.json',
    );
  });

  it('maps VS Code mcp.json per platform and keeps the workspace file', () => {
    expect(clientPathSpecs(win).vscode.globalConfigs[0]).toBe(
      'C:\\Users\\Ada\\AppData\\Roaming\\Code\\User\\mcp.json',
    );
    expect(clientPathSpecs(linux).vscode.globalConfigs[0]).toBe(
      '/home/ada/.config/Code/User/mcp.json',
    );
    expect(clientPathSpecs(linux).vscode.workspaceConfigs).toContain('.vscode/mcp.json');
    expect(clientPathSpecs(linux).vscode.workspaceRuleFiles).toContain(
      '.github/copilot-instructions.md',
    );
  });

  it('detects both the devin and legacy codeium windsurf configs', () => {
    const linuxWs = clientPathSpecs(linux).windsurf.globalConfigs;
    expect(linuxWs).toContain('/home/ada/.config/devin/mcp_config.json');
    expect(linuxWs).toContain('/home/ada/.codeium/windsurf/mcp_config.json');
    const winWs = clientPathSpecs(win).windsurf.globalConfigs;
    expect(winWs).toContain('C:\\Users\\Ada\\AppData\\Roaming\\devin\\mcp_config.json');
  });

  it('places Zed under APPDATA on windows and .config elsewhere', () => {
    expect(clientPathSpecs(win).zed.globalConfigs[0]).toBe(
      'C:\\Users\\Ada\\AppData\\Roaming\\Zed\\settings.json',
    );
    expect(clientPathSpecs(linux).zed.globalConfigs[0]).toBe('/home/ada/.config/zed/settings.json');
  });

  it('honours CLINE_MCP_SETTINGS_PATH first', () => {
    const ctx = { ...linux, env: { CLINE_MCP_SETTINGS_PATH: '/tmp/cline.json' } };
    expect(clientPathSpecs(ctx).cline.globalConfigs[0]).toBe('/tmp/cline.json');
  });

  it('includes the VS Code globalStorage paths for Cline and Roo', () => {
    expect(clientPathSpecs(linux).cline.globalConfigs.join('|')).toContain(
      'globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json',
    );
    expect(clientPathSpecs(linux).roo.globalConfigs.join('|')).toContain(
      'globalStorage/rooveterinaryinc.roo-cline/settings/mcp_settings.json',
    );
  });

  it('points Codex at config.toml and its skills dir', () => {
    expect(clientPathSpecs(linux).codex.globalConfigs[0]).toBe('/home/ada/.codex/config.toml');
    expect(clientPathSpecs(linux).codex.globalSkillDirs).toContain('/home/ada/.codex/skills');
  });

  it('covers the Claude Code skill, command and hook locations', () => {
    const spec = clientPathSpecs(linux)['claude-code'];
    expect(spec.globalConfigs).toContain('/home/ada/.claude.json');
    expect(spec.globalSkillDirs).toContain('/home/ada/.claude/skills');
    expect(spec.globalSkillDirs).toContain('/home/ada/.claude/commands');
    expect(spec.hookConfig).toBe('/home/ada/.claude/settings.json');
    expect(spec.workspaceConfigs).toContain('.mcp.json');
  });

  it('covers Gemini skills and extensions', () => {
    const spec = clientPathSpecs(linux).gemini;
    expect(spec.globalSkillDirs).toContain('/home/ada/.gemini/skills');
    expect(spec.globalSkillDirs).toContain('/home/ada/.gemini/extensions');
    expect(spec.workspaceRuleFiles).toContain('GEMINI.md');
  });

  it('gives every client a spec', () => {
    const specs = clientPathSpecs(linux);
    expect(Object.keys(specs)).toHaveLength(13);
  });
});

describe('universalPaths', () => {
  it('exposes the dev-library skill store and project opt-out file', () => {
    const u = universalPaths(linux, '/home/ada/.dev-library');
    expect(u.globalSkillDirs).toContain('/home/ada/.dev-library/skills');
    expect(u.workspaceSkillDirs).toContain('.agents/skills');
    expect(u.ignoreFile).toBe('.devlibignore');
  });
});
