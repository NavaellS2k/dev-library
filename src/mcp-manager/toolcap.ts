import type { ClientId, DetectedClient, McpRegistry, RegistryEntry } from '../types.js';
import { TOOLS } from '../mcp-server/tools.js';
import { estimateJsonTokens } from '../tokens.js';
import { listEntries } from './registry.js';

/** dev-library's own contribution: exactly two tools. */
export const DEVLIB_TOOL_COUNT = TOOLS.length;
export const DEVLIB_SCHEMA_TOKENS = estimateJsonTokens({ tools: TOOLS });

export type CapStatus = 'ok' | 'warn' | 'over' | 'no-cap';

export interface ServerLoad {
  id: string;
  toolCount: number;
  estimatedSchemaTokens: number;
  disabledTools: string[];
}

export interface ClientToolLoad {
  clientId: ClientId;
  label: string;
  toolCap: number | null;
  toolCapKind: 'hard' | 'soft' | null;
  /** Client lazily loads tool schemas, so the tax is paid on demand. */
  nativeLazyTools: boolean;
  activeServers: number;
  activeTools: number;
  estimatedTokenTax: number;
  status: CapStatus;
  /** 0..1 against the cap; 0 when the client has no cap. */
  utilisation: number;
  servers: ServerLoad[];
}

/** Fraction of the cap at which we start warning. */
export const WARN_THRESHOLD = 0.8;

/**
 * Tools and schema tokens a server contributes to one client.
 *
 * Disabled tools are subtracted, including their share of the schema tokens,
 * because a tool the client never sees costs nothing. Where we have no
 * per-tool breakdown we fall back to a proportional estimate rather than
 * pretending the saving is zero.
 */
export function loadForClient(entry: RegistryEntry, clientId: ClientId): ServerLoad | null {
  if (!entry.enabled[clientId]) return null;
  const disabled = new Set(entry.disabledTools[clientId] ?? []);
  if (disabled.size === 0) {
    return {
      id: entry.id,
      toolCount: entry.toolCount,
      estimatedSchemaTokens: entry.estimatedSchemaTokens,
      disabledTools: [],
    };
  }

  if (entry.tools.length > 0) {
    const kept = entry.tools.filter((t) => !disabled.has(t.name));
    return {
      id: entry.id,
      toolCount: kept.length,
      estimatedSchemaTokens: kept.reduce((sum, t) => sum + t.estimatedTokens, 0),
      disabledTools: [...disabled].sort(),
    };
  }

  const remaining = Math.max(0, entry.toolCount - disabled.size);
  const ratio = entry.toolCount > 0 ? remaining / entry.toolCount : 0;
  return {
    id: entry.id,
    toolCount: remaining,
    estimatedSchemaTokens: Math.round(entry.estimatedSchemaTokens * ratio),
    disabledTools: [...disabled].sort(),
  };
}

export function capStatus(active: number, cap: number | null): CapStatus {
  if (cap === null) return 'no-cap';
  if (active > cap) return 'over';
  if (active >= Math.floor(cap * WARN_THRESHOLD)) return 'warn';
  return 'ok';
}

/**
 * Per-client tool load and token tax.
 *
 * The caps are real limits with real consequences: VS Code hard-caps at 128
 * tools and Windsurf at 100, and going over does not degrade gracefully, it
 * breaks tool use. Cursor's 40 is a soft performance cliff rather than a hard
 * stop, which is why it is tracked separately.
 */
export function computeToolLoad(
  registry: McpRegistry,
  clients: DetectedClient[],
  bridgedClients: ReadonlySet<ClientId> = new Set(),
): ClientToolLoad[] {
  const entries = listEntries(registry);

  return clients
    .filter((c) => c.detected)
    .map((client) => {
      const servers: ServerLoad[] = [];
      for (const entry of entries) {
        const load = loadForClient(entry, client.id);
        if (load) servers.push(load);
      }

      const bridged = bridgedClients.has(client.id);
      const activeTools =
        servers.reduce((sum, s) => sum + s.toolCount, 0) + (bridged ? DEVLIB_TOOL_COUNT : 0);
      const estimatedTokenTax =
        servers.reduce((sum, s) => sum + s.estimatedSchemaTokens, 0) +
        (bridged ? DEVLIB_SCHEMA_TOKENS : 0);

      return {
        clientId: client.id,
        label: client.label,
        toolCap: client.toolCap,
        toolCapKind: client.toolCapKind,
        nativeLazyTools: client.nativeLazyTools,
        activeServers: servers.length,
        activeTools,
        estimatedTokenTax,
        status: capStatus(activeTools, client.toolCap),
        utilisation: client.toolCap ? Math.min(1, activeTools / client.toolCap) : 0,
        servers,
      };
    });
}

export function overCapClients(loads: ClientToolLoad[]): ClientToolLoad[] {
  return loads.filter((l) => l.status === 'over');
}
