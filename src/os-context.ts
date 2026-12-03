import os from 'node:os';
import path from 'node:path';

/**
 * Every OS-dependent fact dev-library relies on, in one injectable bag.
 *
 * This is the ONLY place the process environment is read. Nothing else in src/
 * touches os.homedir(), process.platform or process.env, which is what lets the
 * Windows and macOS path layouts be unit-tested on a Linux box.
 */
export interface OsContext {
  platform: 'win32' | 'darwin' | 'linux';
  env: Record<string, string | undefined>;
  homedir: string;
  cwd: string;
}

export function createOsContext(overrides: Partial<OsContext> = {}): OsContext {
  const platform = normalizePlatform(process.platform);
  return {
    platform,
    env: { ...process.env },
    homedir: os.homedir(),
    cwd: process.cwd(),
    ...overrides,
  };
}

export function normalizePlatform(p: string): 'win32' | 'darwin' | 'linux' {
  if (p === 'win32' || p === 'darwin') return p;
  // Every other POSIX target (freebsd, openbsd, sunos, android...) follows XDG.
  return 'linux';
}

/** Path helpers bound to the context's platform, so win32 paths build on Linux. */
export function pathFor(ctx: OsContext): path.PlatformPath {
  return ctx.platform === 'win32' ? path.win32 : path.posix;
}

/**
 * Windows environment variables are case-insensitive; Node preserves whatever
 * case the parent process used. Look up accordingly.
 */
export function envGet(ctx: OsContext, name: string): string | undefined {
  const direct = ctx.env[name];
  if (direct !== undefined) return direct;
  if (ctx.platform !== 'win32') return undefined;
  const lower = name.toLowerCase();
  for (const key of Object.keys(ctx.env)) {
    if (key.toLowerCase() === lower) return ctx.env[key];
  }
  return undefined;
}

export function isWindows(ctx: OsContext): boolean {
  return ctx.platform === 'win32';
}
