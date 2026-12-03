import fs from 'node:fs';
import { isDir, isFile, listDir } from '../fsx.js';
import type { OsContext } from '../os-context.js';
import { envGet, pathFor } from '../os-context.js';
import type { BinaryStatus } from '../types.js';

export interface BinaryResolution {
  command: string;
  status: BinaryStatus;
  /** Absolute path found on disk, when one was. */
  resolvedPath: string | null;
  /** Directories consulted, for a useful "not found" message. */
  searched: string[];
}

/**
 * Executable extensions to try on Windows.
 *
 * `npx` on Windows is npx.cmd, not npx, so a PATH scan that only looks for the
 * bare name finds nothing and the user gets a mysterious launch failure.
 */
function windowsExtensions(ctx: OsContext): string[] {
  const pathext = envGet(ctx, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD';
  const declared = pathext.split(';').filter((e) => e !== '');
  // Lowercase first: PATHEXT is conventionally uppercase, but the files on disk
  // are not, and resolving to "npx.CMD" when the file is "npx.cmd" produces a
  // path that works but reads as wrong in a config file.
  const lowered = declared.map((e) => e.toLowerCase());
  return [...new Set(['', ...lowered, ...declared])];
}

/**
 * Extra locations version managers install into.
 *
 * These are the directories that are on an interactive shell's PATH but not on
 * a GUI application's, which is exactly the gap that makes MCP servers fail to
 * spawn from Claude Desktop, Cursor and VS Code.
 */
export function extraSearchDirs(ctx: OsContext): string[] {
  const p = pathFor(ctx);
  const home = ctx.platform === 'win32' ? (envGet(ctx, 'USERPROFILE') ?? ctx.homedir) : ctx.homedir;
  const dirs: string[] = [];

  if (ctx.platform === 'win32') {
    const appData = envGet(ctx, 'APPDATA');
    const localAppData = envGet(ctx, 'LOCALAPPDATA');
    if (appData) dirs.push(p.join(appData, 'npm'));
    if (localAppData) {
      dirs.push(p.join(localAppData, 'Programs', 'Python', 'Scripts'));
      dirs.push(p.join(localAppData, 'Microsoft', 'WindowsApps'));
      dirs.push(p.join(localAppData, 'pnpm'));
      dirs.push(p.join(localAppData, 'fnm_multishells'));
    }
    dirs.push(p.join(home, '.volta', 'bin'));
    dirs.push(p.join(home, '.cargo', 'bin'));
    dirs.push(p.join(home, '.local', 'bin'));
    dirs.push(p.join(home, '.bun', 'bin'));
    // nvm-windows, fnm and asdf-style layouts, one directory per version.
    if (appData) {
      dirs.push(...versionManagerBins(ctx, p.join(appData, 'nvm'), []));
      dirs.push(...versionManagerBins(ctx, p.join(appData, 'fnm', 'node-versions'), ['installation']));
    }
    if (localAppData) {
      dirs.push(...versionManagerBins(ctx, p.join(localAppData, 'fnm', 'node-versions'), ['installation']));
      dirs.push(...versionManagerBins(ctx, p.join(localAppData, 'nvm'), []));
    }
    dirs.push(...versionManagerBins(ctx, p.join(home, '.nvm', 'versions', 'node'), ['bin']));
    dirs.push(...versionManagerBins(ctx, p.join(home, 'scoop', 'apps', 'nodejs', 'current'), []));
    dirs.push('C:\\Program Files\\nodejs');
  } else {
    // Order matters. Someone running nvm or fnm expects the runtime they
    // selected, not whatever ancient node a distro package left in /usr/bin,
    // so the user's own toolchain is searched before the system directories.
    dirs.push(p.join(home, '.local', 'bin'));
    dirs.push(p.join(home, '.cargo', 'bin'));
    dirs.push(p.join(home, '.volta', 'bin'));
    dirs.push(p.join(home, '.bun', 'bin'));
    dirs.push(p.join(home, '.deno', 'bin'));
    // nvm and fnm keep one bin dir per installed node version.
    dirs.push(...versionManagerBins(ctx, p.join(home, '.nvm', 'versions', 'node'), ['bin']));
    dirs.push(
      ...versionManagerBins(ctx, p.join(home, '.local', 'share', 'fnm', 'node-versions'), [
        'installation',
        'bin',
      ]),
    );
    dirs.push(
      ...versionManagerBins(ctx, p.join(home, '.fnm', 'node-versions'), ['installation', 'bin']),
    );
    dirs.push(...versionManagerBins(ctx, p.join(home, '.asdf', 'installs', 'nodejs'), ['bin']));
    dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin');
  }

  return [...new Set(dirs)];
}

/**
 * One bin directory per installed runtime version, newest first.
 *
 * Paths are built with the context's path module rather than the host's, so a
 * Windows context produces Windows paths even when the test runs on Linux and
 * the other way round.
 */
function versionManagerBins(ctx: OsContext, root: string, suffix: string[]): string[] {
  if (!isDir(root)) return [];
  const p = pathFor(ctx);
  return listDir(root)
    .filter((e) => e.isDir)
    .map((e) => p.join(e.path, ...suffix))
    .filter((d) => isDir(d))
    // Newest version first, so a resolved path points at a current runtime.
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
}

export function pathDirs(ctx: OsContext): string[] {
  const raw = envGet(ctx, 'PATH') ?? envGet(ctx, 'Path') ?? '';
  const sep = ctx.platform === 'win32' ? ';' : ':';
  return raw.split(sep).filter((d) => d !== '');
}

function isExecutable(file: string, ctx: OsContext): boolean {
  if (!isFile(file)) return false;
  if (ctx.platform === 'win32') return true;
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Find the absolute path of an stdio command.
 *
 * Statuses:
 *   ok                 found on disk, absolute path available
 *   relative-warning   contains a path separator but does not exist as given
 *   missing            a bare command name we could not find anywhere
 */
export function resolveBinary(command: string, ctx: OsContext): BinaryResolution {
  const p = pathFor(ctx);
  const searched: string[] = [];

  if (command.trim() === '') {
    return { command, status: 'missing', resolvedPath: null, searched };
  }

  const absolute = p.isAbsolute(command) || /^[A-Za-z]:[\\/]/.test(command);
  if (absolute) {
    if (isExecutable(command, ctx)) {
      return { command, status: 'ok', resolvedPath: command, searched };
    }
    for (const ext of ctx.platform === 'win32' ? windowsExtensions(ctx) : ['']) {
      const candidate = `${command}${ext}`;
      if (isExecutable(candidate, ctx)) {
        return { command, status: 'ok', resolvedPath: candidate, searched };
      }
    }
    return { command, status: 'missing', resolvedPath: null, searched: [command] };
  }

  if (command.includes('/') || command.includes('\\')) {
    // A relative path depends on the client's working directory, which GUI
    // clients do not set predictably. Flag rather than silently accept.
    return { command, status: 'relative-warning', resolvedPath: null, searched };
  }

  const dirs = [...pathDirs(ctx), ...extraSearchDirs(ctx)];
  const extensions = ctx.platform === 'win32' ? windowsExtensions(ctx) : [''];
  for (const dir of dirs) {
    searched.push(dir);
    for (const ext of extensions) {
      const candidate = p.join(dir, `${command}${ext}`);
      if (isExecutable(candidate, ctx)) {
        return { command, status: 'ok', resolvedPath: candidate, searched };
      }
    }
  }

  return { command, status: 'missing', resolvedPath: null, searched };
}

/** Preflight the runtimes MCP servers usually need. */
export const COMMON_RUNTIMES = ['node', 'npx', 'uvx', 'python', 'python3', 'bun', 'deno'] as const;

export function preflightRuntimes(ctx: OsContext): Record<string, BinaryResolution> {
  const out: Record<string, BinaryResolution> = {};
  for (const name of COMMON_RUNTIMES) out[name] = resolveBinary(name, ctx);
  return out;
}
