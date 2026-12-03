import fs from 'node:fs';
import path from 'node:path';

export interface RawProcess {
  pid: number;
  ppid: number | null;
  /** Resident memory in kilobytes. */
  rssKb: number;
  /** Seconds since the process started, when the platform reports it. */
  uptimeSec: number | null;
  /** argv[0] as reported. */
  command: string;
  args: string[];
}

/**
 * Parse `ps -axo pid=,ppid=,rss=,etime=,args=` output.
 *
 * Used on macOS and as the fallback on Linux. The args column is last and may
 * contain spaces, which is why it is split off by field count rather than by
 * whitespace.
 */
export function parsePsOutput(output: string): RawProcess[] {
  const out: RawProcess[] = [];
  for (const line of output.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const match = /^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(trimmed);
    if (!match) continue;
    const [, pid, ppid, rss, etime, argv] = match;
    const parts = splitArgs(argv ?? '');
    if (parts.length === 0) continue;
    out.push({
      pid: Number(pid),
      ppid: Number(ppid),
      rssKb: Number(rss),
      uptimeSec: parseEtime(etime ?? ''),
      command: parts[0]!,
      args: parts.slice(1),
    });
  }
  return out;
}

/** ps etime is [[dd-]hh:]mm:ss. */
export function parseEtime(etime: string): number | null {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(etime.trim());
  if (!m) return null;
  const [, days, hours, minutes, seconds] = m;
  return (
    Number(days ?? 0) * 86400 +
    Number(hours ?? 0) * 3600 +
    Number(minutes ?? 0) * 60 +
    Number(seconds ?? 0)
  );
}

function splitArgs(argv: string): string[] {
  return argv.trim().split(/\s+/).filter((s) => s !== '');
}

/**
 * Parse `Get-CimInstance Win32_Process | ConvertTo-Json` output.
 *
 * PowerShell emits a bare object rather than an array when exactly one process
 * matches, so both shapes have to be accepted.
 */
export function parseWindowsJson(json: string): RawProcess[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const out: RawProcess[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const pid = Number(row['ProcessId']);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    const commandLine = typeof row['CommandLine'] === 'string' ? row['CommandLine'] : '';
    const name = typeof row['Name'] === 'string' ? row['Name'] : '';
    const parts = commandLine !== '' ? splitWindowsCommandLine(commandLine) : [name];
    out.push({
      pid,
      ppid: Number.isFinite(Number(row['ParentProcessId'])) ? Number(row['ParentProcessId']) : null,
      rssKb: Math.round(Number(row['WorkingSetSize'] ?? 0) / 1024),
      uptimeSec: null,
      command: parts[0] ?? name,
      args: parts.slice(1),
    });
  }
  return out;
}

/** Split a Windows command line, honouring double quotes. */
export function splitWindowsCommandLine(line: string): string[] {
  const out: string[] = [];
  let current = '';
  let inQuotes = false;
  for (const ch of line) {
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && /\s/.test(ch)) {
      if (current !== '') {
        out.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current !== '') out.push(current);
  return out;
}

/**
 * Read processes from /proc.
 *
 * `root` is injectable so the parser can be tested against a fixture tree
 * rather than the live system.
 */
export function readProcFs(root = '/proc', clockTicks = 100, bootTimeSec?: number): RawProcess[] {
  const out: RawProcess[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return out;
  }
  const uptime = bootTimeSec ?? readUptime(root);

  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    const dir = path.join(root, entry);

    let cmdline: string;
    try {
      cmdline = fs.readFileSync(path.join(dir, 'cmdline'), 'utf8');
    } catch {
      continue;
    }
    const parts = cmdline.split('\0').filter((s) => s !== '');
    if (parts.length === 0) continue;

    let ppid: number | null = null;
    let startTicks: number | null = null;
    try {
      const stat = fs.readFileSync(path.join(dir, 'stat'), 'utf8');
      // The comm field can contain spaces and parentheses, so parse from the
      // last ')' rather than splitting the whole line.
      const close = stat.lastIndexOf(')');
      const fields = stat.slice(close + 2).split(/\s+/);
      ppid = Number(fields[1]);
      startTicks = Number(fields[19]);
    } catch {
      /* process vanished */
    }

    let rssKb = 0;
    try {
      const status = fs.readFileSync(path.join(dir, 'status'), 'utf8');
      const m = /VmRSS:\s+(\d+)\s+kB/.exec(status);
      if (m) rssKb = Number(m[1]);
    } catch {
      /* process vanished */
    }

    const uptimeSec =
      uptime !== null && startTicks !== null && Number.isFinite(startTicks)
        ? Math.max(0, Math.round(uptime - startTicks / clockTicks))
        : null;

    out.push({
      pid,
      ppid: Number.isFinite(ppid ?? NaN) ? ppid : null,
      rssKb,
      uptimeSec,
      command: parts[0]!,
      args: parts.slice(1),
    });
  }
  return out;
}

function readUptime(procRoot: string): number | null {
  try {
    const raw = fs.readFileSync(path.join(procRoot, 'uptime'), 'utf8');
    const value = Number(raw.trim().split(/\s+/)[0]);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}
