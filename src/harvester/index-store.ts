import path from 'node:path';
import { buildAdapters, detectClients } from '../adapters/index.js';
import { atomicWriteJson, isDir, readJson, statInfo } from '../fsx.js';
import { sha256 } from '../hash.js';
import type { OsContext } from '../os-context.js';
import { clientPathSpecs, dataPaths, universalPaths } from '../paths.js';
import { auditSkill } from '../security/auditor.js';
import { applyTrust, loadTrust, type TrustStore } from '../security/trust.js';
import type { ClientId, Fingerprint, SkillIndex, SkillRecord } from '../types.js';
import { discoverLegacyRules, findNestedRuleFiles, toCandidates } from './agents-md.js';
import { discoverSkillMd } from './skill-md.js';
import { discoverYamlV1 } from './yaml-v1.js';

export interface BuildOptions {
  ctx: OsContext;
  dataDir: string;
  /** Project root; null disables all workspace discovery. */
  workspaceRoot: string | null;
  /** Directory the task is running in, for nearest-AGENTS.md resolution. */
  cwd: string;
  only?: ClientId[] | null;
}

export interface IndexBundle {
  global: SkillIndex;
  workspace: SkillIndex;
  /** Candidates that failed validation, surfaced by `devlib status --audit`. */
  rejected: { path: string; errors: string[] }[];
}

const INDEX_SCHEMA_VERSION = 2;

const EMPTY_INDEX: SkillIndex = {
  schema_version: 2,
  builtAt: new Date(0).toISOString(),
  fingerprints: [],
  skills: [],
};

export function workspaceIndexPath(dataDir: string, workspaceRoot: string, ctx: OsContext): string {
  const key = sha256(path.resolve(workspaceRoot)).slice(0, 16);
  return path.join(dataPaths(dataDir, ctx).root, 'workspaces', `${key}.json`);
}

// --- staleness --------------------------------------------------------------

/**
 * Fast mtime staleness check. No daemon, no watcher: every entry point that
 * matters (hook, devlib_resolve, status) calls this, and it only stats paths we
 * already fingerprinted, so a warm check is a few hundred microseconds.
 */
export function isStale(index: SkillIndex): boolean {
  for (const fp of index.fingerprints) {
    const st = statInfo(fp.path);
    if (st === null) {
      if (fp.mtimeNs !== '') return true;
      continue;
    }
    if (st.mtimeNs !== fp.mtimeNs || st.size !== fp.size) return true;
  }
  return false;
}

/** Paths whose fingerprint changed, for incremental reporting. */
export function changedPaths(index: SkillIndex): string[] {
  const out: string[] = [];
  for (const fp of index.fingerprints) {
    const st = statInfo(fp.path);
    if (st === null) {
      if (fp.mtimeNs !== '') out.push(fp.path);
      continue;
    }
    if (st.mtimeNs !== fp.mtimeNs || st.size !== fp.size) out.push(fp.path);
  }
  return out;
}

// --- discovery --------------------------------------------------------------

function globalSkillRoots(ctx: OsContext, dataDir: string, only?: ClientId[] | null): string[] {
  const specs = clientPathSpecs(ctx);
  const roots = [...universalPaths(ctx, dataDir).globalSkillDirs];
  const ids = (only && only.length > 0 ? only : (Object.keys(specs) as ClientId[])).slice().sort();
  for (const id of ids) {
    roots.push(...specs[id].globalSkillDirs);
  }
  return dedupe(roots).filter((d) => isDir(d));
}

function workspaceSkillRoots(
  ctx: OsContext,
  workspaceRoot: string,
  only?: ClientId[] | null,
): string[] {
  const specs = clientPathSpecs(ctx);
  const universal = universalPaths(ctx, '');
  const roots = universal.workspaceSkillDirs.map((rel) => path.join(workspaceRoot, rel));
  const ids = (only && only.length > 0 ? only : (Object.keys(specs) as ClientId[])).slice().sort();
  for (const id of ids) {
    for (const rel of specs[id].workspaceSkillDirs) roots.push(path.join(workspaceRoot, rel));
  }
  return dedupe(roots).filter((d) => isDir(d));
}

export async function buildGlobalIndex(opts: BuildOptions): Promise<{
  index: SkillIndex;
  rejected: { path: string; errors: string[] }[];
}> {
  const roots = globalSkillRoots(opts.ctx, opts.dataDir, opts.only);
  const specs = clientPathSpecs(opts.ctx);

  const bundles = await discoverSkillMd(roots, 'global', null);
  const loose = await discoverYamlV1(roots, 'global', null);

  const globalRuleFiles = dedupe(
    Object.values(specs).flatMap((s) => s.globalRuleFiles),
  );
  const legacy = await discoverLegacyRules(
    toCandidates([], dedupe([...globalRuleFiles, ...loose.legacyCandidates])),
    null,
  );

  const skills = finalise([...bundles.records, ...loose.records, ...legacy.records]);
  return {
    index: {
      schema_version: 2,
      builtAt: new Date().toISOString(),
      fingerprints: dedupeFingerprints([
        ...bundles.fingerprints,
        ...loose.fingerprints,
        ...legacy.fingerprints,
      ]),
      skills,
    },
    rejected: [...bundles.rejected, ...loose.rejected],
  };
}

export async function buildWorkspaceIndex(opts: BuildOptions): Promise<{
  index: SkillIndex;
  rejected: { path: string; errors: string[] }[];
}> {
  if (!opts.workspaceRoot) return { index: { ...EMPTY_INDEX }, rejected: [] };
  const root = opts.workspaceRoot;
  const roots = workspaceSkillRoots(opts.ctx, root, opts.only);

  const bundles = await discoverSkillMd(roots, 'workspace', root);
  const loose = await discoverYamlV1(roots, 'workspace', root);

  const ruleFingerprints: Fingerprint[] = [];
  const nested = findNestedRuleFiles(opts.cwd, root, ruleFingerprints);
  const legacy = await discoverLegacyRules(
    toCandidates(dedupe([...nested, ...loose.legacyCandidates]), []),
    root,
  );

  const skills = finalise([...bundles.records, ...loose.records, ...legacy.records]);
  return {
    index: {
      schema_version: 2,
      builtAt: new Date().toISOString(),
      fingerprints: dedupeFingerprints([
        ...bundles.fingerprints,
        ...loose.fingerprints,
        ...legacy.fingerprints,
        ...ruleFingerprints,
      ]),
      skills,
    },
    rejected: [...bundles.rejected, ...loose.rejected],
  };
}

/**
 * Deduplicate, audit and canonically order records.
 *
 * SHA-256 of the minified body is the dedup key, so the same skill installed
 * for three different clients is indexed once. Ties are broken by metadata
 * richness then path, which keeps the result identical run to run.
 */
export function finalise(records: SkillRecord[]): SkillRecord[] {
  const sorted = [...records].sort(
    (a, b) =>
      sourceRank(b.source) - sourceRank(a.source) ||
      scopeRank(a.scope) - scopeRank(b.scope) ||
      a.path.localeCompare(b.path),
  );

  const byHash = new Map<string, SkillRecord>();
  for (const rec of sorted) {
    if (!byHash.has(rec.contentHash)) byHash.set(rec.contentHash, rec);
  }

  const byId = new Map<string, SkillRecord>();
  for (const rec of byHash.values()) {
    const existing = byId.get(rec.id);
    if (!existing) {
      byId.set(rec.id, rec);
      continue;
    }
    // Same id, different content: keep the stronger one and say so.
    const keep =
      existing.priority >= rec.priority && sourceRank(existing.source) >= sourceRank(rec.source)
        ? existing
        : rec;
    const drop = keep === existing ? rec : existing;
    keep.warnings = [
      ...keep.warnings,
      `id "${rec.id}" is also defined by ${drop.path}; that copy was ignored`,
    ];
    byId.set(rec.id, keep);
  }

  const out = [...byId.values()].map((rec) => ({ ...rec, audit: auditSkill(rec) }));
  return canonicalSort(out);
}

/**
 * Canonical order: priority descending, then id ascending.
 *
 * Emitting skills in a stable order is what keeps an upstream prompt cache warm
 * across turns and reconnects, so this ordering is load-bearing, not cosmetic.
 */
export function canonicalSort(records: SkillRecord[]): SkillRecord[] {
  return [...records].sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
}

function sourceRank(s: SkillRecord['source']): number {
  return s === 'skill-md' ? 3 : s === 'yaml-v1' ? 2 : 1;
}

function scopeRank(s: SkillRecord['scope']): number {
  return s === 'global' ? 0 : 1;
}

// --- persistence ------------------------------------------------------------

export function loadIndex(file: string): SkillIndex {
  const raw = readJson<SkillIndex>(file, EMPTY_INDEX);
  if (!raw || !Array.isArray(raw.skills) || !Array.isArray(raw.fingerprints)) {
    return { ...EMPTY_INDEX };
  }
  // An index written by an older schema has fingerprints of a different shape.
  // Discarding it costs one rebuild; reading it could compare the wrong field
  // and report a stale tree as fresh, which is the one failure this check
  // exists to prevent.
  if (raw.schema_version !== INDEX_SCHEMA_VERSION) return { ...EMPTY_INDEX };
  return raw;
}

export function saveIndex(file: string, index: SkillIndex): void {
  atomicWriteJson(file, index);
}

export interface EnsureResult {
  global: SkillIndex;
  workspace: SkillIndex;
  skills: SkillRecord[];
  refreshed: { global: boolean; workspace: boolean };
  changed: string[];
  rejected: { path: string; errors: string[] }[];
  trust: TrustStore;
}

/**
 * Load both indexes, re-indexing only the stale one, then apply trust.
 *
 * This is the self-healing path: no daemon and no watcher, just an mtime check
 * on the way in. `force` is used by `artuseall`.
 */
export async function ensureIndex(
  opts: BuildOptions & { force?: boolean },
): Promise<EnsureResult> {
  const paths = dataPaths(opts.dataDir, opts.ctx);
  const trust = loadTrust(paths.trust);

  let global = loadIndex(paths.index);
  const changed: string[] = [];
  let rejected: { path: string; errors: string[] }[] = [];
  let globalRefreshed = false;

  const globalEmpty = global.skills.length === 0 && global.fingerprints.length === 0;
  if (opts.force || globalEmpty || isStale(global)) {
    changed.push(...changedPaths(global));
    const built = await buildGlobalIndex(opts);
    global = built.index;
    rejected = [...rejected, ...built.rejected];
    saveIndex(paths.index, global);
    globalRefreshed = true;
  }

  let workspace: SkillIndex = { ...EMPTY_INDEX };
  let workspaceRefreshed = false;
  if (opts.workspaceRoot) {
    const wsFile = workspaceIndexPath(opts.dataDir, opts.workspaceRoot, opts.ctx);
    workspace = loadIndex(wsFile);
    const wsEmpty = workspace.fingerprints.length === 0;
    if (opts.force || wsEmpty || isStale(workspace)) {
      changed.push(...changedPaths(workspace));
      const built = await buildWorkspaceIndex(opts);
      workspace = built.index;
      rejected = [...rejected, ...built.rejected];
      saveIndex(wsFile, workspace);
      workspaceRefreshed = true;
    }
  }

  const merged = canonicalSort(applyTrust([...global.skills, ...workspace.skills], trust));

  return {
    global,
    workspace,
    skills: merged,
    refreshed: { global: globalRefreshed, workspace: workspaceRefreshed },
    changed: dedupe(changed),
    rejected,
    trust,
  };
}

/** Detected clients for the current machine, used by several commands. */
export function detect(ctx: OsContext, workspaceRoot: string | null, only?: ClientId[] | null) {
  return detectClients(ctx, { workspaceRoot, only: only ?? null });
}

export { buildAdapters };

function dedupe<T>(items: T[]): T[] {
  return [...new Set(items)];
}

function dedupeFingerprints(items: Fingerprint[]): Fingerprint[] {
  const map = new Map<string, Fingerprint>();
  for (const fp of items) map.set(fp.path, fp);
  return [...map.values()].sort((a, b) => a.path.localeCompare(b.path));
}
