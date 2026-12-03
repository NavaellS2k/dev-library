import { execFile } from 'node:child_process';
import path from 'node:path';
import type { OsContext } from '../os-context.js';
import type { McpRegistry } from '../types.js';
import { canonicalDef, listEntries } from './../mcp-manager/registry.js';
import {
  parseEtime,
  parsePsOutput,
  parseWindowsJson,
  readProcFs,
  splitWindowsCommandLine,
  type RawProcess,
} from './parsers.js';

export interface TrackedProcess {
  pid: number;
  ppid: number | null;
  /** Registry server id this process was matched to. */
  serverId: string;
  command: string;
  args: string[];
  rssMb: number;
  uptimeSec: number | null;
  /** Parent is gone or init, so nothing is supervising it any more. */
  orphan: boolean;
}

function basename(command: string): string {
  return path.basename(command.replace(/\\/g, '/')).toLowerCase();
}

/**
 * Decide whether a running process is a given server.
 *
 * Deliberately strict: the executable must match, and every argument from the
 * configured definition must be present. We only ever offer to kill processes
 * matched this way, so a loose match here would mean killing something the user
 * never asked us to touch.
 */
export function matchesDefinition(
  proc: RawProcess,
  command: string,
  args: string[],
  resolvedBinaryPath?: string | null,
): boolean {
  if (command.trim() === '') return false;

  const procCmd = proc.command;
  const sameBinary =
    procCmd === command ||
    procCmd === resolvedBinaryPath ||
    basename(procCmd) === basename(command) ||
    (resolvedBinaryPath ? basename(procCmd) === basename(resolvedBinaryPath) : false);

  if (!sameBinary) {
    // A node process launched via a wrapper shows the script as argv[1]; allow
    // matching on that, but only when the configured args also line up.
    const viaScript = proc.args.length > 0 && basename(proc.args[0]!) === basename(command);
    if (!viaScript) return false;
  }

  const haystack = proc.args;
  return args.every((arg) => haystack.includes(arg));
}

async function run(command: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        resolve(err && !stdout ? '' : stdout);
      },
    );
  });
}

/**
 * List running processes.
 *
 * No native addons: /proc on Linux, `ps` on macOS, and a single PowerShell
 * CIM query on Windows.
 */
export async function listProcesses(ctx: OsContext, timeoutMs = 4000): Promise<RawProcess[]> {
  if (ctx.platform === 'linux') {
    const fromProc = readProcFs();
    if (fromProc.length > 0) return fromProc;
    return parsePsOutput(await run('ps', ['-axo', 'pid=,ppid=,rss=,etime=,args='], timeoutMs));
  }
  if (ctx.platform === 'darwin') {
    return parsePsOutput(await run('ps', ['-axo', 'pid=,ppid=,rss=,etime=,args='], timeoutMs));
  }
  const script =
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,Name,CommandLine | ConvertTo-Json -Compress -Depth 3';
  const out = await run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    timeoutMs,
  );
  return parseWindowsJson(out);
}

export interface ScanOptions {
  ctx: OsContext;
  registry: McpRegistry;
  timeoutMs?: number;
  /** Injected process list, for tests. */
  processes?: RawProcess[];
}

/** Find running processes belonging to registry-known stdio servers. */
export async function scanProcesses(opts: ScanOptions): Promise<TrackedProcess[]> {
  const processes = opts.processes ?? (await listProcesses(opts.ctx, opts.timeoutMs));
  const livePids = new Set(processes.map((p) => p.pid));
  const out: TrackedProcess[] = [];

  for (const entry of listEntries(opts.registry)) {
    const def = canonicalDef(entry);
    if (!def || def.transport !== 'stdio') continue;
    for (const proc of processes) {
      if (!matchesDefinition(proc, def.command, def.args, def.resolvedBinaryPath)) continue;
      out.push({
        pid: proc.pid,
        ppid: proc.ppid,
        serverId: entry.id,
        command: proc.command,
        args: proc.args,
        rssMb: Math.round((proc.rssKb / 1024) * 10) / 10,
        uptimeSec: proc.uptimeSec,
        orphan: proc.ppid === null || proc.ppid === 1 || !livePids.has(proc.ppid),
      });
    }
  }

  return out.sort((a, b) => a.serverId.localeCompare(b.serverId) || a.pid - b.pid);
}

export type KillOutcome = 'terminated' | 'killed' | 'not-matched' | 'already-gone' | 'failed';

export interface KillResult {
  pid: number;
  outcome: KillOutcome;
  error?: string;
}

/**
 * Terminate one process, but only if it is a verified registry match.
 *
 * The pid is re-verified against the registry at kill time rather than trusted
 * from the caller: a pid from a stale UI list could have been recycled by the
 * OS and now belong to something else entirely.
 */
export async function killProcess(
  pid: number,
  opts: ScanOptions,
  graceMs = 1500,
): Promise<KillResult> {
  const tracked = await scanProcesses(opts);
  if (!tracked.some((p) => p.pid === pid)) {
    return { pid, outcome: 'not-matched' };
  }

  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return { pid, outcome: 'already-gone' };
    return { pid, outcome: 'failed', error: (err as Error).message };
  }

  await delay(graceMs);
  if (!isAlive(pid)) return { pid, outcome: 'terminated' };

  try {
    process.kill(pid, 'SIGKILL');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return { pid, outcome: 'terminated' };
    return { pid, outcome: 'failed', error: (err as Error).message };
  }
  await delay(200);
  return { pid, outcome: isAlive(pid) ? 'failed' : 'killed' };
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

export { parseEtime, parsePsOutput, parseWindowsJson, readProcFs, splitWindowsCommandLine };
export type { RawProcess };
