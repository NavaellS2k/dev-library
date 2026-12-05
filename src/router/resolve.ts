import path from 'node:path';
import { atomicWriteJson, isDir, readJson, readText, statInfo } from '../fsx.js';
import { sha256 } from '../hash.js';
import { ensureIndex } from '../harvester/index-store.js';
import { minifySkillBody } from '../harvester/minify.js';
import type { OsContext } from '../os-context.js';
import { dataPaths } from '../paths.js';
import { estimateTokens } from '../tokens.js';
import type { ClientId, SkillRecord } from '../types.js';
import { selectWithinBudget, type Selection } from './budget.js';
import { loadIgnore, type IgnoreRules } from './devlibignore.js';
import { findProjectRoot, fingerprintProject, type ProjectFingerprint } from './fingerprint.js';
import {
  canonicalOrder,
  resolveConflicts,
  scoreAll,
  withDependencies,
  type ScoredSkill,
} from './scorer.js';
import { recordToFile } from './telemetry.js';

/**
 * How long a project file listing stays usable.
 *
 * Walking a large repository on every resolve call would dominate the call's
 * cost, and the file list only feeds glob matching, where being a few seconds
 * stale is harmless. The root directory's own mtime is still checked, so adding
 * a top-level marker file invalidates the cache immediately.
 */
export const FINGERPRINT_TTL_MS = 60_000;

export interface ResolveOptions {
  ctx: OsContext;
  dataDir: string;
  cwd: string;
  taskHint: string;
  clientId: ClientId | null;
  maxTokens?: number;
  servedHashes?: ReadonlySet<string>;
  force?: boolean;
  /** Skip telemetry recording (used by dry-run diagnostics). */
  noTelemetry?: boolean;
}

export interface ResolvedSkillView {
  id: string;
  name: string;
  summary: string;
  mode: SkillRecord['mode'];
  priority: number;
  score: number;
  estimatedTokens: number;
  source: SkillRecord['source'];
  scope: SkillRecord['scope'];
  /** Level-3 files available through devlib_read. */
  resources: string[];
  path: string;
}

export interface ResolveResult {
  cwd: string;
  workspaceRoot: string;
  project: ProjectFingerprint;
  ignore: IgnoreRules;
  all: ScoredSkill[];
  selection: Selection;
  injected: { id: string; content: string }[];
  matched: ResolvedSkillView[];
  pointers: (ResolvedSkillView & { reason: string })[];
  rejected: { id: string; reason: string; detail?: string }[];
  dependenciesAdded: string[];
  dependenciesMissing: string[];
  totalIndexedTokens: number;
  injectedTokens: number;
  refreshed: { global: boolean; workspace: boolean };
  quarantinedCount: number;
}

function fingerprintCachePath(dataDir: string, ctx: OsContext, root: string): string {
  const key = sha256(path.resolve(root)).slice(0, 16);
  return path.join(dataPaths(dataDir, ctx).root, 'workspaces', `${key}.fp.json`);
}

interface CachedFingerprint {
  builtAt: number;
  /** Nanosecond mtime of the root; see statInfo for why not milliseconds. */
  rootMtimeNs: string;
  fingerprint: ProjectFingerprint;
}

export function cachedFingerprint(
  dataDir: string,
  ctx: OsContext,
  root: string,
  force = false,
): ProjectFingerprint {
  const file = fingerprintCachePath(dataDir, ctx, root);
  const rootStat = statInfo(root);
  const rootMtimeNs = rootStat?.mtimeNs ?? '';

  if (!force) {
    const cached = readJson<CachedFingerprint | null>(file, null);
    if (
      cached &&
      cached.fingerprint &&
      Array.isArray(cached.fingerprint.files) &&
      cached.rootMtimeNs === rootMtimeNs &&
      Date.now() - cached.builtAt < FINGERPRINT_TTL_MS
    ) {
      return cached.fingerprint;
    }
  }

  const fingerprint = fingerprintProject(root);
  try {
    atomicWriteJson(file, { builtAt: Date.now(), rootMtimeNs, fingerprint } satisfies CachedFingerprint);
  } catch {
    // A read-only data dir must not break routing.
  }
  return fingerprint;
}

export function readMinifiedBody(record: SkillRecord): string {
  const raw = readText(record.path);
  if (raw === null) return '';
  return minifySkillBody(raw);
}

function toView(s: ScoredSkill): ResolvedSkillView {
  return {
    id: s.skill.id,
    name: s.skill.name,
    summary: s.skill.summary,
    mode: s.skill.mode,
    priority: s.skill.priority,
    score: s.score,
    estimatedTokens: s.skill.estimatedTokens,
    source: s.skill.source,
    scope: s.skill.scope,
    resources: s.skill.resources,
    path: s.skill.path,
  };
}

/**
 * The whole router, end to end, with zero AI calls and zero network.
 *
 * Shared by `devlib hook` (Tier 1) and the `devlib_resolve` MCP tool (Tier 2)
 * so both paths are guaranteed to make the same decisions.
 */
export async function resolveSkills(opts: ResolveOptions): Promise<ResolveResult> {
  const cwd = path.resolve(opts.cwd);
  const workspaceRoot = isDir(cwd) ? findProjectRoot(cwd) : cwd;

  const index = await ensureIndex({
    ctx: opts.ctx,
    dataDir: opts.dataDir,
    workspaceRoot,
    cwd,
    ...(opts.force ? { force: true } : {}),
  });

  const project = cachedFingerprint(opts.dataDir, opts.ctx, workspaceRoot, opts.force ?? false);
  const ignore = loadIgnore(workspaceRoot);

  const scored = scoreAll({
    skills: index.skills,
    project,
    taskHint: opts.taskHint,
    clientId: opts.clientId,
    ignore,
  });
  const afterConflicts = resolveConflicts(scored);

  const eligible = afterConflicts.filter((s) => s.rejected === null);
  const deps = withDependencies(eligible, afterConflicts);

  const selection = selectWithinBudget(deps.resolved, {
    ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
    ...(opts.servedHashes ? { servedHashes: opts.servedHashes } : {}),
  });

  const injected = selection.inlined.map((item) => ({
    id: item.scored.skill.id,
    content: readMinifiedBody(item.scored.skill),
  }));

  // What a naive "inject everything indexed" approach would have cost.
  const totalIndexedTokens = index.skills.reduce((sum, s) => sum + s.estimatedTokens, 0);
  const injectedTokens = injected.reduce((sum, i) => sum + estimateTokens(i.content), 0);

  if (!opts.noTelemetry) {
    recordToFile(dataPaths(opts.dataDir, opts.ctx).telemetry, totalIndexedTokens, injectedTokens);
  }

  return {
    cwd,
    workspaceRoot,
    project,
    ignore,
    all: canonicalOrder(afterConflicts),
    selection,
    injected,
    matched: canonicalOrder(selection.inlined.map((i) => i.scored)).map(toView),
    pointers: selection.pointers.map((p) => ({ ...toView(p.scored), reason: p.reason ?? 'budget' })),
    rejected: afterConflicts
      .filter((s) => s.rejected !== null)
      .map((s) => ({
        id: s.skill.id,
        reason: s.rejected!,
        ...(s.rejectedDetail ? { detail: s.rejectedDetail } : {}),
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    dependenciesAdded: deps.added,
    dependenciesMissing: deps.missing,
    totalIndexedTokens,
    injectedTokens,
    refreshed: index.refreshed,
    quarantinedCount: index.skills.filter((s) => s.quarantined).length,
  };
}

/**
 * Render the injected skills as one compact block.
 *
 * Pointers are listed by id and summary only: that is the progressive
 * disclosure contract, and it is what keeps the token cost flat as a user's
 * skill library grows.
 */
export function renderInjection(result: ResolveResult): string {
  if (result.injected.length === 0 && result.pointers.length === 0) return '';
  const parts: string[] = [];

  for (const view of result.matched) {
    const content = result.injected.find((i) => i.id === view.id)?.content ?? '';
    if (content.trim() === '') continue;
    parts.push(`## ${view.id}\n${content}`);
  }

  if (result.pointers.length > 0) {
    const lines = result.pointers.map(
      (p) => `- ${p.id}: ${p.summary} (~${p.estimatedTokens} tokens, ${p.reason})`,
    );
    parts.push(
      `## Available on request\nCall devlib_read with these ids if the task needs them:\n${lines.join('\n')}`,
    );
  }

  return parts.join('\n\n');
}
