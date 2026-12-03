import { buildAdapters } from '../adapters/index.js';
import type { ClientAdapter } from '../adapters/types.js';
import { SERVER_ID } from '../bridges/self.js';
import { atomicWriteJson, backupFile, isFile, readJson } from '../fsx.js';
import { stableHash } from '../hash.js';
import type { OsContext } from '../os-context.js';
import { clientPathSpecs, dataPaths } from '../paths.js';
import type {
  ClientId,
  DetectedClient,
  McpRegistry,
  RegistryEntry,
  RegistryVariant,
  ServerDef,
} from '../types.js';
import { resolveBinary } from './binaries.js';

export const EMPTY_REGISTRY: McpRegistry = {
  schema_version: 1,
  updatedAt: new Date(0).toISOString(),
  entries: {},
};

export function loadRegistry(file: string): McpRegistry {
  const raw = readJson<McpRegistry>(file, EMPTY_REGISTRY);
  if (!raw || typeof raw.entries !== 'object' || raw.entries === null) {
    return { ...EMPTY_REGISTRY, entries: {} };
  }
  return { schema_version: 1, updatedAt: raw.updatedAt ?? EMPTY_REGISTRY.updatedAt, entries: raw.entries };
}

export function saveRegistry(file: string, registry: McpRegistry): void {
  atomicWriteJson(file, {
    schema_version: 1,
    updatedAt: new Date().toISOString(),
    // Sorted keys keep the file diff-friendly and the UI order stable.
    entries: Object.fromEntries(Object.keys(registry.entries).sort().map((k) => [k, registry.entries[k]!])),
  } satisfies McpRegistry);
}

function emptyEntry(id: string): RegistryEntry {
  return {
    id,
    canonicalVariant: 0,
    variants: [],
    enabled: {},
    disabledTools: {},
    tools: [],
    toolCount: 0,
    estimatedSchemaTokens: 0,
    protocolVersion: null,
    binaryStatus: 'n/a',
    lastHealthCheck: null,
    lastHealthOk: null,
    lastHealthError: null,
  };
}

export function variantOf(def: ServerDef, rawShape: Record<string, unknown> | null, source: string): RegistryVariant {
  return { def, rawShape, sources: [source], hash: stableHash(def) };
}

/**
 * Harvest every MCP server defined across every detected client.
 *
 * Conflicting definitions of the same server id are the interesting case: two
 * clients may both define "github" with different args, commands or URLs.
 * Overwriting one with the other would quietly destroy a working setup, so each
 * distinct definition is kept as a selectable variant and the user picks the
 * canonical one in the control panel.
 *
 * Previously-known servers that are no longer in any config are retained with
 * `enabled` false: that is how a toggled-off server keeps its full definition
 * and can be switched back on later.
 */
export function harvestRegistry(
  ctx: OsContext,
  clients: DetectedClient[],
  existing: McpRegistry = EMPTY_REGISTRY,
): McpRegistry {
  const adapters = buildAdapters();
  const specs = clientPathSpecs(ctx);
  const entries: Record<string, RegistryEntry> = {};

  // Start from what we already knew, so toggled-off servers survive.
  for (const [id, entry] of Object.entries(existing.entries)) {
    entries[id] = {
      ...emptyEntry(id),
      ...entry,
      // Presence is recomputed from disk below.
      enabled: {},
      disabledTools: {},
    };
  }

  for (const client of clients) {
    if (!client.detected) continue;
    const spec = specs[client.id];
    const adapter = adapters[client.id];

    for (const file of spec.globalConfigs) {
      if (!isFile(file)) continue;
      const read = adapter.read(file);
      for (const [id, def] of Object.entries(read.servers)) {
        if (id === SERVER_ID) continue; // our own bridge, managed separately
        const entry = entries[id] ?? emptyEntry(id);
        const hash = stableHash(def);
        const found = entry.variants.find((v) => v.hash === hash);
        if (found) {
          if (!found.sources.includes(file)) found.sources = [...found.sources, file].sort();
          if (!found.rawShape && read.rawShapes[id]) found.rawShape = read.rawShapes[id]!;
        } else {
          entry.variants = [...entry.variants, variantOf(def, read.rawShapes[id] ?? null, file)];
        }
        entry.enabled[client.id] = true;
        const disabled = read.disabledTools[id];
        if (disabled && disabled.length > 0) entry.disabledTools[client.id] = disabled;
        entries[id] = entry;
      }
    }
  }

  // Normalise: clamp canonical index, sort variants, resolve binary status.
  for (const entry of Object.values(entries)) {
    entry.variants = [...entry.variants].sort((a, b) => a.hash.localeCompare(b.hash));
    if (entry.canonicalVariant >= entry.variants.length) entry.canonicalVariant = 0;
    const canonical = entry.variants[entry.canonicalVariant];
    if (!canonical) {
      entry.binaryStatus = 'n/a';
      continue;
    }
    if (canonical.def.transport === 'stdio') {
      const res = resolveBinary(canonical.def.command, ctx);
      entry.binaryStatus = res.status;
      if (res.resolvedPath) canonical.def.resolvedBinaryPath = res.resolvedPath;
    } else {
      entry.binaryStatus = 'n/a';
    }
  }

  return { schema_version: 1, updatedAt: new Date().toISOString(), entries };
}

export function canonicalDef(entry: RegistryEntry): ServerDef | null {
  return entry.variants[entry.canonicalVariant]?.def ?? null;
}

export function canonicalVariant(entry: RegistryEntry): RegistryVariant | null {
  return entry.variants[entry.canonicalVariant] ?? null;
}

export function hasConflict(entry: RegistryEntry): boolean {
  return entry.variants.length > 1;
}

/** Pick which discovered definition is authoritative. */
export function setCanonicalVariant(
  registry: McpRegistry,
  id: string,
  index: number,
): McpRegistry {
  const entry = registry.entries[id];
  if (!entry) return registry;
  if (index < 0 || index >= entry.variants.length) return registry;
  return {
    ...registry,
    entries: { ...registry.entries, [id]: { ...entry, canonicalVariant: index } },
  };
}

export interface ToggleResult {
  id: string;
  clientId: ClientId;
  enabled: boolean;
  files: string[];
  action: 'written' | 'removed' | 'noop' | 'unsupported' | 'no-definition' | 'no-config';
}

function targetFiles(ctx: OsContext, clientId: ClientId): string[] {
  const spec = clientPathSpecs(ctx)[clientId];
  const existing = spec.globalConfigs.filter((f) => isFile(f));
  if (existing.length > 0) return existing;
  return spec.globalConfigs.length > 0 ? [spec.globalConfigs[0]!] : [];
}

/**
 * Turn a server on or off for one client, non-destructively.
 *
 * Off removes the entry from that client's config but keeps the full
 * definition (command, args, env, url, headers) in the registry, which is what
 * makes it reversible. On translates the canonical definition into that
 * client's own dialect and writes it back.
 */
export function toggleServer(
  ctx: OsContext,
  dataDir: string,
  registry: McpRegistry,
  id: string,
  clientId: ClientId,
  enable: boolean,
): { registry: McpRegistry; result: ToggleResult } {
  const adapters = buildAdapters();
  const adapter: ClientAdapter = adapters[clientId];
  const entry = registry.entries[id];
  const base: ToggleResult = { id, clientId, enabled: enable, files: [], action: 'noop' };

  if (!entry) return { registry, result: { ...base, action: 'no-definition' } };
  if (!adapter.canWriteMcp) return { registry, result: { ...base, action: 'unsupported' } };

  const files = targetFiles(ctx, clientId);
  if (files.length === 0) return { registry, result: { ...base, action: 'no-config' } };

  const backupsDir = dataPaths(dataDir, ctx).backups;
  const variant = canonicalVariant(entry);
  if (enable && !variant) return { registry, result: { ...base, action: 'no-definition' } };

  for (const file of files) {
    backupFile(file, backupsDir);
    if (enable) {
      adapter.upsert(file, id, variant!.def, variant!.rawShape);
    } else {
      adapter.remove(file, id);
    }
  }

  const nextEnabled = { ...entry.enabled };
  if (enable) nextEnabled[clientId] = true;
  else delete nextEnabled[clientId];

  return {
    registry: { ...registry, entries: { ...registry.entries, [id]: { ...entry, enabled: nextEnabled } } },
    result: { ...base, files, action: enable ? 'written' : 'removed' },
  };
}

/** Enable one server across every client we can safely patch. */
export function syncToAllClients(
  ctx: OsContext,
  dataDir: string,
  registry: McpRegistry,
  id: string,
  clients: DetectedClient[],
): { registry: McpRegistry; results: ToggleResult[] } {
  let current = registry;
  const results: ToggleResult[] = [];
  for (const client of clients) {
    if (!client.detected || !client.canWriteMcp) continue;
    const out = toggleServer(ctx, dataDir, current, id, client.id, true);
    current = out.registry;
    results.push(out.result);
  }
  return { registry: current, results };
}

/**
 * Pin the absolute binary path for a server and rewrite it everywhere.
 *
 * This is the one-click fix for the single most common MCP failure: a config
 * saying `npx` that works in a terminal and fails from a GUI client because the
 * app's PATH does not include the version manager's shims.
 */
export function pinAbsolutePath(
  ctx: OsContext,
  dataDir: string,
  registry: McpRegistry,
  id: string,
  clients: DetectedClient[],
): { registry: McpRegistry; results: ToggleResult[]; resolved: string | null } {
  const entry = registry.entries[id];
  if (!entry) return { registry, results: [], resolved: null };
  const variant = canonicalVariant(entry);
  if (!variant || variant.def.transport !== 'stdio') {
    return { registry, results: [], resolved: null };
  }

  const res = resolveBinary(variant.def.command, ctx);
  if (!res.resolvedPath) {
    return {
      registry: {
        ...registry,
        entries: { ...registry.entries, [id]: { ...entry, binaryStatus: res.status } },
      },
      results: [],
      resolved: null,
    };
  }

  // Rewrite the canonical variant with the absolute path, and drop the raw
  // shape so the adapter re-serialises using it rather than the old command.
  const pinnedVariants = entry.variants.map((v, i) =>
    i === entry.canonicalVariant
      ? {
          ...v,
          rawShape: null,
          def: { ...v.def, command: res.resolvedPath!, resolvedBinaryPath: res.resolvedPath! } as ServerDef,
        }
      : v,
  );
  let current: McpRegistry = {
    ...registry,
    entries: {
      ...registry.entries,
      [id]: { ...entry, variants: pinnedVariants, binaryStatus: 'ok' },
    },
  };

  const results: ToggleResult[] = [];
  for (const client of clients) {
    if (!client.detected || !client.canWriteMcp) continue;
    if (!current.entries[id]!.enabled[client.id]) continue;
    const out = toggleServer(ctx, dataDir, current, id, client.id, true);
    current = out.registry;
    results.push(out.result);
  }

  return { registry: current, results, resolved: res.resolvedPath };
}

export function setDisabledTools(
  ctx: OsContext,
  registry: McpRegistry,
  id: string,
  clientId: ClientId,
  tools: string[],
): McpRegistry {
  const adapters = buildAdapters();
  const adapter = adapters[clientId];
  const entry = registry.entries[id];
  if (!entry) return registry;

  if (adapter.setDisabledTools && adapter.supportsDisabledTools) {
    for (const file of targetFiles(ctx, clientId)) {
      if (isFile(file)) adapter.setDisabledTools(file, id, tools);
    }
  }

  const next = { ...entry.disabledTools };
  if (tools.length > 0) next[clientId] = [...tools].sort();
  else delete next[clientId];

  return { ...registry, entries: { ...registry.entries, [id]: { ...entry, disabledTools: next } } };
}

/** Servers in a stable display order. */
export function listEntries(registry: McpRegistry): RegistryEntry[] {
  return Object.keys(registry.entries)
    .sort()
    .map((k) => registry.entries[k]!);
}
