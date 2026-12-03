import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isAlive,
  killProcess,
  matchesDefinition,
  parseEtime,
  parsePsOutput,
  parseWindowsJson,
  readProcFs,
  scanProcesses,
  splitWindowsCommandLine,
  type RawProcess,
} from '../src/process-monitor/index.js';
import type { McpRegistry, ServerDef } from '../src/types.js';
import type { OsContext } from '../src/os-context.js';

let tmp: string;
const ctx: OsContext = { platform: 'linux', homedir: '/home/t', cwd: '/p', env: {} };

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devlib-proc-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function registry(defs: Record<string, ServerDef>): McpRegistry {
  return {
    schema_version: 1,
    updatedAt: 'x',
    entries: Object.fromEntries(
      Object.entries(defs).map(([id, def]) => [
        id,
        {
          id, canonicalVariant: 0,
          variants: [{ def, rawShape: null, sources: [], hash: id }],
          enabled: {}, disabledTools: {}, tools: [], toolCount: 0,
          estimatedSchemaTokens: 0, protocolVersion: null, binaryStatus: 'ok' as const,
          lastHealthCheck: null, lastHealthOk: null, lastHealthError: null,
        },
      ]),
    ),
  };
}

describe('parsePsOutput', () => {
  const sample = [
    '  1234  1000  51200    01:23:45 /usr/bin/node /opt/mcp/server.js --port 3000',
    '  5678     1   8192       10:00 npx -y @modelcontextprotocol/server-github',
    'garbage line',
    '',
  ].join('\n');

  it('parses pid, ppid, rss, uptime and args', () => {
    const procs = parsePsOutput(sample);
    expect(procs).toHaveLength(2);
    expect(procs[0]).toMatchObject({
      pid: 1234,
      ppid: 1000,
      rssKb: 51200,
      uptimeSec: 5025,
      command: '/usr/bin/node',
    });
    expect(procs[0]!.args).toEqual(['/opt/mcp/server.js', '--port', '3000']);
  });

  it('skips lines it cannot parse', () => {
    expect(parsePsOutput('garbage\n\n')).toEqual([]);
  });

  it('parses every etime shape', () => {
    expect(parseEtime('10:00')).toBe(600);
    expect(parseEtime('01:02:03')).toBe(3723);
    expect(parseEtime('2-03:04:05')).toBe(183845);
    expect(parseEtime('nonsense')).toBeNull();
  });
});

describe('parseWindowsJson', () => {
  it('parses an array of processes', () => {
    const json = JSON.stringify([
      { ProcessId: 4242, ParentProcessId: 100, WorkingSetSize: 52428800, Name: 'node.exe', CommandLine: '"C:\\Program Files\\nodejs\\node.exe" "C:\\mcp\\server.js" --flag' },
      { ProcessId: 7, ParentProcessId: 1, WorkingSetSize: 1048576, Name: 'other.exe', CommandLine: '' },
    ]);
    const procs = parseWindowsJson(json);
    expect(procs).toHaveLength(2);
    expect(procs[0]).toMatchObject({ pid: 4242, ppid: 100, rssKb: 51200, command: 'C:\\Program Files\\nodejs\\node.exe' });
    expect(procs[0]!.args).toEqual(['C:\\mcp\\server.js', '--flag']);
    expect(procs[1]!.command).toBe('other.exe');
  });

  it('accepts the single-object shape PowerShell emits for one result', () => {
    const json = JSON.stringify({ ProcessId: 9, ParentProcessId: 1, WorkingSetSize: 1024, Name: 'x.exe', CommandLine: 'x.exe' });
    expect(parseWindowsJson(json)).toHaveLength(1);
  });

  it('returns nothing for junk or invalid pids', () => {
    expect(parseWindowsJson('not json')).toEqual([]);
    expect(parseWindowsJson(JSON.stringify([{ ProcessId: 'x' }]))).toEqual([]);
  });

  it('splits quoted command lines', () => {
    expect(splitWindowsCommandLine('"C:\\a b\\node.exe" "x y" --z')).toEqual(['C:\\a b\\node.exe', 'x y', '--z']);
    expect(splitWindowsCommandLine('node server.js')).toEqual(['node', 'server.js']);
  });
});

describe('readProcFs', () => {
  function fakeProc(pid: number, cmdline: string[], ppid: number, rssKb: number, startTicks: number): void {
    const dir = path.join(tmp, String(pid));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'cmdline'), `${cmdline.join('\0')}\0`);
    const statFields = Array.from({ length: 50 }, (_, i) => String(i));
    statFields[1] = String(ppid);
    statFields[19] = String(startTicks);
    fs.writeFileSync(path.join(dir, 'stat'), `${pid} (node) S ${statFields.slice(1).join(' ')}`);
    fs.writeFileSync(path.join(dir, 'status'), `Name:\tnode\nVmRSS:\t${rssKb} kB\n`);
  }

  it('reads a fixture /proc tree', () => {
    fs.writeFileSync(path.join(tmp, 'uptime'), '10000.00 9000.00\n');
    fakeProc(111, ['/usr/bin/node', '/opt/server.js', '--x'], 55, 40960, 500000);
    fakeProc(222, ['npx', '-y', 'server-github'], 1, 10240, 900000);
    fs.mkdirSync(path.join(tmp, 'not-a-pid'), { recursive: true });

    const procs = readProcFs(tmp, 100).sort((a, b) => a.pid - b.pid);
    expect(procs).toHaveLength(2);
    expect(procs[0]).toMatchObject({ pid: 111, ppid: 55, rssKb: 40960, command: '/usr/bin/node' });
    expect(procs[0]!.args).toEqual(['/opt/server.js', '--x']);
    expect(procs[0]!.uptimeSec).toBe(5000);
    expect(procs[1]!.ppid).toBe(1);
  });

  it('handles a comm field containing spaces and parentheses', () => {
    fs.writeFileSync(path.join(tmp, 'uptime'), '100.0 90.0\n');
    const dir = path.join(tmp, '333');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'cmdline'), 'node\0x.js\0');
    const fields = Array.from({ length: 50 }, (_, i) => String(i));
    fields[1] = '7';
    fields[19] = '0';
    fs.writeFileSync(path.join(dir, 'stat'), `333 (my (weird) name) S ${fields.slice(1).join(' ')}`);
    fs.writeFileSync(path.join(dir, 'status'), 'VmRSS:\t100 kB\n');
    expect(readProcFs(tmp, 100)[0]!.ppid).toBe(7);
  });

  it('skips processes with an empty cmdline (kernel threads)', () => {
    const dir = path.join(tmp, '444');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'cmdline'), '');
    expect(readProcFs(tmp, 100)).toEqual([]);
  });

  it('returns nothing for a missing root', () => {
    expect(readProcFs(path.join(tmp, 'nope'))).toEqual([]);
  });
});

describe('matchesDefinition', () => {
  const proc: RawProcess = {
    pid: 1, ppid: 2, rssKb: 1000, uptimeSec: 10,
    command: '/usr/local/bin/npx',
    args: ['-y', '@modelcontextprotocol/server-github', '--verbose'],
  };

  it('matches on basename plus every configured arg', () => {
    expect(matchesDefinition(proc, 'npx', ['-y', '@modelcontextprotocol/server-github'])).toBe(true);
  });

  it('matches an absolute resolved path', () => {
    expect(matchesDefinition(proc, 'npx', [], '/usr/local/bin/npx')).toBe(true);
  });

  it('refuses when a configured arg is absent', () => {
    expect(matchesDefinition(proc, 'npx', ['-y', 'some-other-server'])).toBe(false);
  });

  it('refuses a different binary', () => {
    expect(matchesDefinition(proc, 'uvx', ['-y'])).toBe(false);
  });

  it('refuses an empty command rather than matching everything', () => {
    expect(matchesDefinition(proc, '', [])).toBe(false);
    expect(matchesDefinition(proc, '   ', [])).toBe(false);
  });

  it('matches a script invoked through a wrapper when args line up', () => {
    const wrapped: RawProcess = { ...proc, command: '/usr/bin/node', args: ['/opt/mcp/server.js', '--port', '3000'] };
    expect(matchesDefinition(wrapped, '/opt/mcp/server.js', ['--port', '3000'])).toBe(true);
    expect(matchesDefinition(wrapped, '/opt/mcp/server.js', ['--other'])).toBe(false);
  });

  it('is case-insensitive on the binary name, for Windows', () => {
    const win: RawProcess = { ...proc, command: 'C:\\Program Files\\nodejs\\NODE.EXE', args: ['s.js'] };
    expect(matchesDefinition(win, 'node.exe', ['s.js'])).toBe(true);
  });
});

describe('scanProcesses', () => {
  const processes: RawProcess[] = [
    { pid: 100, ppid: 50, rssKb: 51200, uptimeSec: 120, command: '/usr/local/bin/npx', args: ['-y', 'server-github'] },
    { pid: 200, ppid: 1, rssKb: 20480, uptimeSec: 9000, command: '/usr/local/bin/npx', args: ['-y', 'server-github'] },
    { pid: 300, ppid: 999, rssKb: 1024, uptimeSec: 10, command: '/usr/bin/unrelated', args: [] },
    { pid: 50, ppid: 1, rssKb: 100, uptimeSec: 100, command: '/usr/bin/code', args: [] },
  ];
  const reg = registry({
    github: { transport: 'stdio', command: 'npx', args: ['-y', 'server-github'], env: {} },
    remote: { transport: 'http', url: 'https://x/mcp', headers: {} },
  });

  it('finds only registry-matched processes', async () => {
    const found = await scanProcesses({ ctx, registry: reg, processes });
    expect(found.map((p) => p.pid).sort()).toEqual([100, 200]);
    expect(found.every((p) => p.serverId === 'github')).toBe(true);
  });

  it('reports RAM in MB and uptime', async () => {
    const found = await scanProcesses({ ctx, registry: reg, processes });
    expect(found.find((p) => p.pid === 100)).toMatchObject({ rssMb: 50, uptimeSec: 120 });
  });

  it('flags orphans whose parent is init or already gone', async () => {
    const found = await scanProcesses({ ctx, registry: reg, processes });
    expect(found.find((p) => p.pid === 200)!.orphan).toBe(true);
    expect(found.find((p) => p.pid === 100)!.orphan).toBe(false);
  });

  it('ignores http servers, which have no local process', async () => {
    const found = await scanProcesses({ ctx, registry: reg, processes });
    expect(found.some((p) => p.serverId === 'remote')).toBe(false);
  });

  it('returns a stable order', async () => {
    const a = await scanProcesses({ ctx, registry: reg, processes });
    const b = await scanProcesses({ ctx, registry: reg, processes: [...processes].reverse() });
    expect(a.map((p) => p.pid)).toEqual(b.map((p) => p.pid));
  });

  it('returns nothing with an empty registry', async () => {
    expect(await scanProcesses({ ctx, registry: registry({}), processes })).toEqual([]);
  });
});

describe('killProcess safety', () => {
  const reg = registry({ github: { transport: 'stdio', command: 'npx', args: ['-y', 'server-github'], env: {} } });

  it('refuses a pid that is not a verified registry match', async () => {
    const res = await killProcess(99999, { ctx, registry: reg, processes: [] });
    expect(res.outcome).toBe('not-matched');
  });

  it('refuses to kill an unrelated process even if the caller asks', async () => {
    const processes: RawProcess[] = [
      { pid: 4321, ppid: 1, rssKb: 100, uptimeSec: 1, command: '/usr/bin/sshd', args: [] },
    ];
    expect((await killProcess(4321, { ctx, registry: reg, processes })).outcome).toBe('not-matched');
  });

  it('terminates a real matched child process', async () => {
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 150));
    const pid = child.pid!;
    const liveRegistry = registry({
      mine: { transport: 'stdio', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], env: {} },
    });
    const processes: RawProcess[] = [
      { pid, ppid: process.pid, rssKb: 1000, uptimeSec: 1, command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'] },
    ];
    const res = await killProcess(pid, { ctx, registry: liveRegistry, processes }, 400);
    expect(['terminated', 'killed']).toContain(res.outcome);
    expect(isAlive(pid)).toBe(false);
  });

  it('reports a process that is already gone', async () => {
    const processes: RawProcess[] = [
      { pid: 99998, ppid: 1, rssKb: 1, uptimeSec: 1, command: 'npx', args: ['-y', 'server-github'] },
    ];
    const res = await killProcess(99998, { ctx, registry: reg, processes }, 100);
    expect(['already-gone', 'failed']).toContain(res.outcome);
  });
});

describe('isAlive', () => {
  it('is true for this process and false for an impossible pid', () => {
    expect(isAlive(process.pid)).toBe(true);
    expect(isAlive(2147483646)).toBe(false);
  });
});
