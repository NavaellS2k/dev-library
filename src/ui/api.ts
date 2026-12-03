import path from 'node:path';
import { detectClients } from '../adapters/index.js';
import { applyBridges, bridgeHealth, removeBridges } from '../bridges/apply.js';
import { resolveSelfPaths } from '../bridges/self.js';
import { ensureIndex } from '../harvester/index-store.js';
import { earliestBackups, readBackupManifest, restoreAll } from '../fsx.js';
import { preflightRuntimes } from '../mcp-manager/binaries.js';
import { maskHeaders, maskRecord } from '../mcp-manager/mask.js';
import {
  applyImportedSkills,
  buildPack,
  PACK_FILENAME,
  planImport,
  readPack,
  writePack,
} from '../mcp-manager/pack.js';
import {
  BUILTIN_PRESETS,
  deletePreset,
  listPresets,
  loadPresets,
  resolvePreset,
  savePreset,
  savePresets,
} from '../mcp-manager/presets.js';
import { applyProbe, probeEntry } from '../mcp-manager/probe.js';
import {
  canonicalDef,
  canonicalVariant,
  harvestRegistry,
  hasConflict,
  listEntries,
  loadRegistry,
  pinAbsolutePath,
  saveRegistry,
  setCanonicalVariant,
  setDisabledTools,
  syncToAllClients,
  toggleServer,
} from '../mcp-manager/registry.js';
import { computeToolLoad } from '../mcp-manager/toolcap.js';
import { readBundledResource } from '../mcp-server/serve.js';
import type { OsContext } from '../os-context.js';
import { dataPaths } from '../paths.js';
import { killProcess, scanProcesses } from '../process-monitor/index.js';
import { findProjectRoot } from '../router/fingerprint.js';
import { resolveSkills } from '../router/resolve.js';
import { loadTelemetry, resetTelemetry } from '../router/telemetry.js';
import { approve, loadTrust, revoke, saveTrust } from '../security/trust.js';
import { countBySeverity } from '../security/auditor.js';
import type { ClientId, McpRegistry } from '../types.js';
import { VERSION } from '../version.js';

export interface ApiDeps {
  ctx: OsContext;
  dataDir: string;
  /** Called when the client asks the server to shut down. */
  requestShutdown?: () => void;
}

export interface ApiResponse {
  status: number;
  body: unknown;
}

function ok(body: unknown): ApiResponse {
  return { status: 200, body };
}

function bad(message: string): ApiResponse {
  return { status: 400, body: { error: message } };
}

function notFound(message = 'not found'): ApiResponse {
  return { status: 404, body: { error: message } };
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

/** Registry read-modify-write, always persisted. */
function withRegistry(
  deps: ApiDeps,
  mutate: (registry: McpRegistry) => McpRegistry,
): McpRegistry {
  const file = dataPaths(deps.dataDir, deps.ctx).registry;
  const next = mutate(loadRegistry(file));
  saveRegistry(file, next);
  return next;
}

/**
 * The full dashboard payload.
 *
 * Secrets are masked here, at the boundary, rather than in the browser: the
 * raw values must not be in the page at all unless the user explicitly asks to
 * reveal one.
 */
export async function getState(deps: ApiDeps): Promise<Record<string, unknown>> {
  const { ctx, dataDir } = deps;
  const paths = dataPaths(dataDir, ctx);
  const workspaceRoot = findProjectRoot(ctx.cwd);

  const clients = detectClients(ctx, { workspaceRoot });
  const detected = clients.filter((c) => c.detected);
  const index = await ensureIndex({ ctx, dataDir, workspaceRoot, cwd: ctx.cwd });
  const registry = loadRegistry(paths.registry);
  const telemetry = loadTelemetry(paths.telemetry);
  const trust = loadTrust(paths.trust);
  const presets = loadPresets(path.join(paths.root, 'presets.json'));
  const health = bridgeHealth(ctx, detected);
  const bridged = new Set<ClientId>(health.filter((h) => h.mcp).map((h) => h.clientId));
  const loads = computeToolLoad(registry, detected, bridged);
  const processes = await scanProcesses({ ctx, registry });
  const runtimes = preflightRuntimes(ctx);

  const auditTotals = countBySeverity(index.skills.flatMap((s) => s.audit));

  return {
    version: VERSION,
    platform: ctx.platform,
    cwd: ctx.cwd,
    workspaceRoot,
    workspaceTrusted: trust.approved.some((a) => workspaceRoot.startsWith(a.path)),
    telemetry,
    clients: detected.map((c) => {
      const h = health.find((x) => x.clientId === c.id);
      const load = loads.find((l) => l.clientId === c.id);
      return {
        id: c.id,
        label: c.label,
        format: c.format,
        rootKey: c.rootKey,
        configs: c.configs,
        toolCap: c.toolCap,
        toolCapKind: c.toolCapKind,
        nativeLazyTools: c.nativeLazyTools,
        supportsDisabledTools: c.supportsDisabledTools,
        requiresRestart: c.requiresRestart,
        canWriteMcp: c.canWriteMcp,
        hooksCapable: c.hooksCapable,
        bridge: { hook: h?.hook ?? null, mcp: h?.mcp ?? false, rule: h?.rule ?? false },
        load: load
          ? {
              activeServers: load.activeServers,
              activeTools: load.activeTools,
              estimatedTokenTax: load.estimatedTokenTax,
              status: load.status,
              utilisation: load.utilisation,
            }
          : null,
      };
    }),
    servers: listEntries(registry).map((entry) => {
      const def = canonicalDef(entry);
      const variant = canonicalVariant(entry);
      return {
        id: entry.id,
        transport: def?.transport ?? 'stdio',
        command: def?.transport === 'stdio' ? def.command : null,
        args: def?.transport === 'stdio' ? def.args : [],
        url: def?.transport === 'http' ? def.url : null,
        env: def?.transport === 'stdio' ? maskRecord(def.env) : {},
        headers: def?.transport === 'http' ? maskHeaders(def.headers) : {},
        resolvedBinaryPath: def?.transport === 'stdio' ? (def.resolvedBinaryPath ?? null) : null,
        binaryStatus: entry.binaryStatus,
        enabled: entry.enabled,
        disabledTools: entry.disabledTools,
        tools: entry.tools,
        toolCount: entry.toolCount,
        estimatedSchemaTokens: entry.estimatedSchemaTokens,
        protocolVersion: entry.protocolVersion,
        lastHealthCheck: entry.lastHealthCheck,
        lastHealthOk: entry.lastHealthOk,
        lastHealthError: entry.lastHealthError,
        hasConflict: hasConflict(entry),
        canonicalVariant: entry.canonicalVariant,
        sources: variant?.sources ?? [],
        variants: entry.variants.map((v, i) => ({
          index: i,
          transport: v.def.transport,
          summary:
            v.def.transport === 'stdio'
              ? `${v.def.command} ${v.def.args.join(' ')}`.trim()
              : v.def.url,
          sources: v.sources,
        })),
      };
    }),
    skills: index.skills.map((s) => ({
      id: s.id,
      name: s.name,
      summary: s.summary,
      mode: s.mode,
      priority: s.priority,
      source: s.source,
      scope: s.scope,
      path: s.path,
      estimatedTokens: s.estimatedTokens,
      bodyLines: s.bodyLines,
      resources: s.resources,
      warnings: s.warnings,
      audit: s.audit,
      quarantined: s.quarantined,
      workspaceRoot: s.workspaceRoot,
      match: s.match,
    })),
    rejectedSkills: index.rejected,
    audit: auditTotals,
    trust: trust.approved,
    presets: { builtin: BUILTIN_PRESETS, all: listPresets(presets), active: presets.activePreset },
    processes,
    runtimes: Object.fromEntries(
      Object.entries(runtimes).map(([k, v]) => [k, { status: v.status, path: v.resolvedPath }]),
    ),
    backups: readBackupManifest(paths.backups).slice(-50).reverse(),
    backupCount: earliestBackups(paths.backups).size,
    dataDir: paths.root,
  };
}

/**
 * Handle one API call.
 *
 * Kept transport-free so every endpoint is unit-testable without standing up
 * an HTTP server, and so the auth checks in server.ts are the only thing
 * between the network and this code.
 */
export async function handleApi(
  method: string,
  pathname: string,
  query: URLSearchParams,
  body: Record<string, unknown>,
  deps: ApiDeps,
): Promise<ApiResponse> {
  const { ctx, dataDir } = deps;
  const paths = dataPaths(dataDir, ctx);
  const workspaceRoot = findProjectRoot(ctx.cwd);
  const clientsFor = () => detectClients(ctx, { workspaceRoot });

  if (method === 'GET' && pathname === '/api/state') {
    return ok(await getState(deps));
  }

  if (method === 'GET' && pathname === '/api/skill') {
    const id = str(query.get('id'));
    if (!id) return bad('id is required');
    const index = await ensureIndex({ ctx, dataDir, workspaceRoot, cwd: ctx.cwd });
    const skill = index.skills.find((s) => s.id === id);
    if (!skill) return notFound(`unknown skill: ${id}`);
    return ok({ ...skill, body: skill.quarantined ? null : undefined });
  }

  if (method === 'GET' && pathname === '/api/resource') {
    const id = str(query.get('id'));
    const resourcePath = str(query.get('path'));
    if (!id || !resourcePath) return bad('id and path are required');
    const index = await ensureIndex({ ctx, dataDir, workspaceRoot, cwd: ctx.cwd });
    const skill = index.skills.find((s) => s.id === id);
    if (!skill) return notFound(`unknown skill: ${id}`);
    const res = readBundledResource(skill, resourcePath);
    return res.ok ? ok({ text: res.text }) : bad(res.error);
  }

  if (method !== 'POST') return notFound();

  switch (pathname) {
    case '/api/rescan': {
      const clients = clientsFor();
      await ensureIndex({ ctx, dataDir, workspaceRoot, cwd: ctx.cwd, force: true });
      const registry = withRegistry(deps, (current) => harvestRegistry(ctx, clients, current));
      applyBridges({ ctx, dataDir, clients, ...(body['trust'] === true ? { trustedWorkspace: workspaceRoot } : {}) });
      return ok({ servers: Object.keys(registry.entries).length });
    }

    case '/api/toggle': {
      const id = str(body['id']);
      const clientId = str(body['clientId']) as ClientId | null;
      if (!id || !clientId) return bad('id and clientId are required');
      const enabled = body['enabled'] === true;
      let result;
      withRegistry(deps, (current) => {
        const out = toggleServer(ctx, dataDir, current, id, clientId, enabled);
        result = out.result;
        return out.registry;
      });
      return ok({ result });
    }

    case '/api/sync-all': {
      const id = str(body['id']);
      if (!id) return bad('id is required');
      let results;
      withRegistry(deps, (current) => {
        const out = syncToAllClients(ctx, dataDir, current, id, clientsFor());
        results = out.results;
        return out.registry;
      });
      return ok({ results });
    }

    case '/api/pin-path': {
      const id = str(body['id']);
      if (!id) return bad('id is required');
      let resolved: string | null = null;
      withRegistry(deps, (current) => {
        const out = pinAbsolutePath(ctx, dataDir, current, id, clientsFor());
        resolved = out.resolved;
        return out.registry;
      });
      return resolved === null
        ? bad(`could not resolve a binary for ${id}`)
        : ok({ resolved });
    }

    case '/api/canonical': {
      const id = str(body['id']);
      const index = Number(body['index']);
      if (!id || !Number.isInteger(index)) return bad('id and index are required');
      withRegistry(deps, (current) => setCanonicalVariant(current, id, index));
      return ok({ id, index });
    }

    case '/api/disabled-tools': {
      const id = str(body['id']);
      const clientId = str(body['clientId']) as ClientId | null;
      const tools = Array.isArray(body['tools']) ? (body['tools'] as unknown[]).filter((t): t is string => typeof t === 'string') : [];
      if (!id || !clientId) return bad('id and clientId are required');
      withRegistry(deps, (current) => setDisabledTools(ctx, current, id, clientId, tools));
      return ok({ id, clientId, tools });
    }

    case '/api/health': {
      const id = str(body['id']);
      if (!id) return bad('id is required');
      const registry = loadRegistry(paths.registry);
      const entry = registry.entries[id];
      if (!entry) return notFound(`unknown server: ${id}`);
      const result = await probeEntry(entry, ctx);
      saveRegistry(paths.registry, applyProbe(registry, id, result));
      return ok({ result });
    }

    case '/api/kill': {
      const pid = Number(body['pid']);
      if (!Number.isInteger(pid) || pid <= 0) return bad('a valid pid is required');
      const registry = loadRegistry(paths.registry);
      return ok({ result: await killProcess(pid, { ctx, registry }) });
    }

    case '/api/trust': {
      const target = str(body['path']) ?? workspaceRoot;
      const store = loadTrust(paths.trust);
      const next = body['approve'] === false ? revoke(store, target) : approve(store, target, 'ui');
      saveTrust(paths.trust, next);
      return ok({ approved: next.approved });
    }

    case '/api/preset/apply': {
      const preset = str(body['preset']);
      if (!preset) return bad('preset is required');
      const presetFile = path.join(paths.root, 'presets.json');
      const store = loadPresets(presetFile);
      const registry = loadRegistry(paths.registry);
      const wanted = new Set(resolvePreset(registry, preset, store.custom));
      const clients = clientsFor();
      const results: unknown[] = [];
      withRegistry(deps, (current) => {
        let next = current;
        for (const entry of listEntries(next)) {
          for (const client of clients) {
            if (!client.detected || !client.canWriteMcp) continue;
            const shouldBeOn = wanted.has(entry.id);
            const isOn = Boolean(next.entries[entry.id]?.enabled[client.id]);
            if (shouldBeOn === isOn) continue;
            const out = toggleServer(ctx, dataDir, next, entry.id, client.id, shouldBeOn);
            next = out.registry;
            results.push(out.result);
          }
        }
        return next;
      });
      savePresets(presetFile, { ...store, activePreset: preset });
      return ok({ preset, applied: [...wanted].sort(), changes: results });
    }

    case '/api/preset/save': {
      const id = str(body['id']);
      const label = str(body['label']) ?? id;
      const serverIds = Array.isArray(body['serverIds'])
        ? (body['serverIds'] as unknown[]).filter((s): s is string => typeof s === 'string')
        : [];
      if (!id || !label) return bad('id and label are required');
      const presetFile = path.join(paths.root, 'presets.json');
      savePresets(presetFile, savePreset(loadPresets(presetFile), id, label, serverIds));
      return ok({ id });
    }

    case '/api/preset/delete': {
      const id = str(body['id']);
      if (!id) return bad('id is required');
      const presetFile = path.join(paths.root, 'presets.json');
      savePresets(presetFile, deletePreset(loadPresets(presetFile), id));
      return ok({ id });
    }

    case '/api/pack/export': {
      const target = str(body['path']) ?? path.join(workspaceRoot, PACK_FILENAME);
      const index = await ensureIndex({ ctx, dataDir, workspaceRoot, cwd: ctx.cwd });
      const pack = buildPack({
        registry: loadRegistry(paths.registry),
        presets: loadPresets(path.join(paths.root, 'presets.json')),
        skills: index.skills,
        skillsRoot: paths.skills,
        platform: ctx.platform,
      });
      writePack(target, pack);
      return ok({
        file: target,
        servers: pack.servers.length,
        skills: pack.skills.length,
        placeholders: pack.placeholders,
        skipped: pack.skipped,
      });
    }

    case '/api/pack/import': {
      const source = str(body['path']);
      if (!source) return bad('path is required');
      const pack = readPack(source);
      if (!pack) return bad(`not a readable dev-library pack: ${source}`);
      const plan = planImport(pack, ctx);
      const written = body['applySkills'] === false ? [] : applyImportedSkills(plan, paths.skills);
      return ok({
        servers: plan.servers.map((s) => ({
          id: s.id,
          binaryStatus: s.binaryStatus,
          resolvedBinaryPath: s.resolvedBinaryPath,
          needsInput: s.needsInput,
        })),
        needsInput: plan.needsInput,
        sourcePlatform: plan.sourcePlatform,
        skillsWritten: written,
      });
    }

    case '/api/router-test': {
      const cwd = str(body['cwd']) ?? ctx.cwd;
      const prompt = typeof body['prompt'] === 'string' ? body['prompt'] : '';
      const clientId = str(body['clientId']) as ClientId | null;
      const result = await resolveSkills({
        ctx: { ...ctx, cwd },
        dataDir,
        cwd,
        taskHint: prompt,
        clientId,
        noTelemetry: true,
      });
      return ok({
        workspaceRoot: result.workspaceRoot,
        stack: result.project.tags,
        matched: result.matched,
        pointers: result.pointers,
        rejected: result.rejected,
        injectedTokens: result.injectedTokens,
        totalIndexedTokens: result.totalIndexedTokens,
        scores: result.all.map((s) => ({
          id: s.skill.id,
          score: s.score,
          breakdown: s.breakdown,
          rejected: s.rejected,
          detail: s.rejectedDetail ?? null,
        })),
      });
    }

    case '/api/reveal': {
      const id = str(body['id']);
      const key = str(body['key']);
      const kind = str(body['kind']) ?? 'env';
      if (!id || !key) return bad('id and key are required');
      const entry = loadRegistry(paths.registry).entries[id];
      const def = entry ? canonicalDef(entry) : null;
      if (!def) return notFound(`unknown server: ${id}`);
      if (kind === 'headers' && def.transport === 'http') {
        return ok({ value: def.headers[key] ?? null });
      }
      if (def.transport === 'stdio') return ok({ value: def.env[key] ?? null });
      return bad('no such field');
    }

    case '/api/restore': {
      return ok({ results: restoreAll(paths.backups) });
    }

    case '/api/telemetry/reset': {
      resetTelemetry(paths.telemetry);
      return ok({ reset: true });
    }

    case '/api/reset-bridges': {
      const reports = removeBridges({ ctx, clients: clientsFor(), workspaceRoot });
      return ok({ reports });
    }

    case '/api/install-bridges': {
      const report = applyBridges({
        ctx,
        dataDir,
        clients: clientsFor(),
        self: resolveSelfPaths(),
      });
      return ok({ clients: report.clients.length });
    }

    case '/api/shutdown': {
      deps.requestShutdown?.();
      return ok({ shuttingDown: true });
    }

    default:
      return notFound(`unknown endpoint: ${pathname}`);
  }
}
