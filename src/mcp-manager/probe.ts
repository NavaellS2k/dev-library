import type { OsContext } from '../os-context.js';
import { FALLBACK_PROTOCOL, PREFERRED_PROTOCOL } from '../mcp-server/protocol.js';
import type { McpRegistry, RegistryEntry } from '../types.js';
import { canonicalDef } from './registry.js';
import { probeHttp } from './probe-http.js';
import { probeStdio, type ProbeResult, DEFAULT_TIMEOUT_MS } from './probe-stdio.js';

/** Probe whichever transport this server uses. */
export async function probeEntry(
  entry: RegistryEntry,
  ctx: OsContext,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<ProbeResult> {
  const def = canonicalDef(entry);
  if (!def) {
    return {
      ok: false, transport: 'stdio', protocolVersion: null, serverName: null,
      tools: [], toolCount: 0, estimatedSchemaTokens: 0, stderr: '',
      exitCode: null, httpStatus: null, error: 'no definition', durationMs: 0,
    };
  }
  if (def.transport === 'http') {
    return probeHttp(def, undefined, undefined, timeoutMs);
  }

  const first = await probeStdio(def, ctx, PREFERRED_PROTOCOL, timeoutMs);
  if (first.ok || !mentionsProtocolVersion(first)) return first;
  // The server rejected the newer revision. Retrying once at the older one
  // costs a single extra spawn and is the difference between reporting
  // "broken" and actually working against a server built last year.
  const retry = await probeStdio(def, ctx, FALLBACK_PROTOCOL, timeoutMs);
  return retry.ok ? retry : first;
}

function mentionsProtocolVersion(result: ProbeResult): boolean {
  return /protocol\s*version|unsupported\s*version|protocolVersion/i.test(
    `${result.error ?? ''} ${result.stderr}`,
  );
}

/** Fold a probe result back into the registry entry's cached metadata. */
export function applyProbe(registry: McpRegistry, id: string, result: ProbeResult): McpRegistry {
  const entry = registry.entries[id];
  if (!entry) return registry;
  return {
    ...registry,
    entries: {
      ...registry.entries,
      [id]: {
        ...entry,
        tools: result.tools,
        toolCount: result.toolCount,
        estimatedSchemaTokens: result.estimatedSchemaTokens,
        protocolVersion: result.protocolVersion,
        lastHealthCheck: new Date().toISOString(),
        lastHealthOk: result.ok,
        lastHealthError: result.error,
      },
    },
  };
}

export type { ProbeResult };
export { probeHttp, probeStdio, DEFAULT_TIMEOUT_MS };
