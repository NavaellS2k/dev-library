import { spawn } from 'node:child_process';
import type { OsContext } from '../os-context.js';
import { estimateJsonTokens } from '../tokens.js';
import type { CachedTool, StdioServerDef } from '../types.js';
import { redactText } from './mask.js';

export interface ProbeResult {
  ok: boolean;
  transport: 'stdio' | 'http';
  protocolVersion: string | null;
  serverName: string | null;
  tools: CachedTool[];
  toolCount: number;
  estimatedSchemaTokens: number;
  /** Raw stderr (secret-redacted), which is where MCP servers explain failures. */
  stderr: string;
  exitCode: number | null;
  /** HTTP status, for the http transport. */
  httpStatus: number | null;
  error: string | null;
  durationMs: number;
}

export const DEFAULT_TIMEOUT_MS = 3000;

function emptyResult(transport: 'stdio' | 'http'): ProbeResult {
  return {
    ok: false,
    transport,
    protocolVersion: null,
    serverName: null,
    tools: [],
    toolCount: 0,
    estimatedSchemaTokens: 0,
    stderr: '',
    exitCode: null,
    httpStatus: null,
    error: null,
    durationMs: 0,
  };
}

export function summariseTools(raw: unknown): { tools: CachedTool[]; estimatedSchemaTokens: number } {
  if (!Array.isArray(raw)) return { tools: [], estimatedSchemaTokens: 0 };
  const tools: CachedTool[] = [];
  let total = 0;
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const name = (item as { name?: unknown }).name;
    if (typeof name !== 'string') continue;
    const tokens = estimateJsonTokens(item);
    tools.push({ name, estimatedTokens: tokens });
    total += tokens;
  }
  // Stable order so the token-tax figure does not jitter between probes.
  tools.sort((a, b) => a.name.localeCompare(b.name));
  return { tools, estimatedSchemaTokens: total };
}

/**
 * Probe an stdio MCP server for real: spawn it, speak JSON-RPC, read the answer.
 *
 * This is a genuine `initialize` + `tools/list` exchange rather than a liveness
 * guess, because "the binary exists" and "the server actually starts and
 * advertises tools" are different questions, and only the second one matters to
 * someone whose client shows no tools.
 */
export async function probeStdio(
  def: StdioServerDef,
  ctx: OsContext,
  protocolVersion: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<ProbeResult> {
  const result = emptyResult('stdio');
  const started = Date.now();
  const command = def.resolvedBinaryPath || def.command;

  if (command.trim() === '') {
    return { ...result, error: 'no command configured', durationMs: 0 };
  }

  return new Promise<ProbeResult>((resolve) => {
    let child;
    try {
      child = spawn(command, def.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...ctx.env, ...def.env } as NodeJS.ProcessEnv,
        // Never a shell: the command and args come from config files, and
        // handing them to a shell would make quoting a code-execution bug.
        shell: false,
        windowsHide: true,
      });
    } catch (err) {
      resolve({ ...result, error: (err as Error).message, durationMs: Date.now() - started });
      return;
    }

    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;
    let toolsRequested = false;
    const out = { ...result };

    const finish = (extra: Partial<ProbeResult> = {}): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill('SIGTERM');
      } catch {
        /* already gone */
      }
      resolve({
        ...out,
        ...extra,
        stderr: redactText(stderrBuf).slice(0, 4000),
        durationMs: Date.now() - started,
      });
    };

    const timer = setTimeout(() => {
      finish({ ok: false, error: `timed out after ${timeoutMs}ms` });
    }, timeoutMs);

    const send = (payload: unknown): void => {
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch {
        finish({ error: 'server closed stdin' });
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBuf += chunk;
      let nl = stdoutBuf.indexOf('\n');
      while (nl !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (line !== '') handleLine(line);
        nl = stdoutBuf.indexOf('\n');
      }
    });

    const handleLine = (line: string): void => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg['id'] === 1 && msg['result']) {
        const r = msg['result'] as Record<string, unknown>;
        out.protocolVersion = typeof r['protocolVersion'] === 'string' ? r['protocolVersion'] : null;
        const info = r['serverInfo'] as { name?: unknown } | undefined;
        out.serverName = typeof info?.name === 'string' ? info.name : null;
        if (!toolsRequested) {
          toolsRequested = true;
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        }
        return;
      }
      if (msg['id'] === 1 && msg['error']) {
        const e = msg['error'] as { message?: unknown };
        finish({ ok: false, error: `initialize failed: ${String(e.message ?? 'unknown error')}` });
        return;
      }
      if (msg['id'] === 2) {
        if (msg['error']) {
          const e = msg['error'] as { message?: unknown };
          finish({ ok: false, error: `tools/list failed: ${String(e.message ?? 'unknown error')}` });
          return;
        }
        const r = (msg['result'] ?? {}) as Record<string, unknown>;
        const summary = summariseTools(r['tools']);
        finish({
          ok: true,
          tools: summary.tools,
          toolCount: summary.tools.length,
          estimatedSchemaTokens: summary.estimatedSchemaTokens,
        });
      }
    };

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrBuf += chunk;
      if (stderrBuf.length > 16_000) stderrBuf = stderrBuf.slice(-16_000);
    });

    child.on('error', (err) => {
      finish({ ok: false, error: err.message });
    });
    child.on('exit', (code) => {
      out.exitCode = code;
      // Exiting before tools/list answered is a failure, with stderr as the
      // only clue the user has; that is why it is captured verbatim.
      finish({ ok: false, error: out.error ?? `server exited with code ${String(code)}` });
    });

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: 'dev-library', version: '0.1.0' },
      },
    });
  });
}
