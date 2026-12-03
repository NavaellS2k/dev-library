import type { ClientId, SkillRecord } from '../types.js';
import { isSkillIgnored, type IgnoreRules } from './devlibignore.js';
import { globsHit } from './glob.js';
import type { ProjectFingerprint } from './fingerprint.js';

/** Category weights, per the routing spec. */
export const WEIGHT_GLOBS = 45;
export const WEIGHT_FILES = 30;
export const WEIGHT_STACK = 25;
export const WEIGHT_KEYWORDS = 15;

/**
 * Default activation threshold.
 *
 * Note the consequence, which is deliberate: a skill whose only criterion is
 * `match.stack` scores 25 and therefore does NOT activate on its own. Stack
 * alone is a weak signal ("this is a TypeScript repo" says nothing about the
 * task), so a skill needs a second signal or an explicit lower `min_score`.
 */
export const DEFAULT_MIN_SCORE = 30;

export type RejectReason =
  | 'quarantined'
  | 'devlibignore'
  | 'client-mismatch'
  | 'exclude-stack'
  | 'exclude-keyword'
  | 'manual-mode'
  | 'below-min-score'
  | 'conflict-lost';

export interface ScoreBreakdown {
  globs: number;
  files: number;
  stack: number;
  keywords: number;
}

export interface ScoredSkill {
  skill: SkillRecord;
  score: number;
  breakdown: ScoreBreakdown;
  matchedGlobs: string[];
  matchedFiles: string[];
  matchedStack: string[];
  matchedKeywords: string[];
  minScore: number;
  /** null when the skill is eligible for injection. */
  rejected: RejectReason | null;
  /** Extra detail for `devlib status --match`. */
  rejectedDetail?: string;
}

export interface ScoreInput {
  skills: SkillRecord[];
  project: ProjectFingerprint;
  taskHint: string;
  clientId: ClientId | null;
  ignore: IgnoreRules;
}

function keywordHits(keywords: string[], hint: string): string[] {
  if (keywords.length === 0 || hint === '') return [];
  const lower = hint.toLowerCase();
  return keywords.filter((kw) => {
    if (kw === '') return false;
    if (/[^a-z0-9]/.test(kw)) return lower.includes(kw);
    return new RegExp(`\\b${escapeRe(kw)}\\b`).test(lower);
  });
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function scoreSkill(skill: SkillRecord, input: ScoreInput): ScoredSkill {
  const minScore = skill.match.min_score ?? DEFAULT_MIN_SCORE;
  const base: ScoredSkill = {
    skill,
    score: 0,
    breakdown: { globs: 0, files: 0, stack: 0, keywords: 0 },
    matchedGlobs: [],
    matchedFiles: [],
    matchedStack: [],
    matchedKeywords: [],
    minScore,
    rejected: null,
  };

  // --- hard rejects, cheapest first ---------------------------------------
  if (skill.quarantined) {
    return { ...base, rejected: 'quarantined', rejectedDetail: skill.workspaceRoot ?? undefined };
  }
  if (isSkillIgnored(input.ignore, skill)) {
    return { ...base, rejected: 'devlibignore', rejectedDetail: input.ignore.file ?? undefined };
  }
  if (skill.clients && skill.clients.length > 0 && !skill.clients.includes('*')) {
    if (!input.clientId || !skill.clients.includes(input.clientId)) {
      return {
        ...base,
        rejected: 'client-mismatch',
        rejectedDetail: `allowed: ${skill.clients.join(', ')}`,
      };
    }
  }

  const stackSet = new Set(input.project.tags);
  const excludedStack = (skill.match.exclude_stack ?? []).filter((t) => stackSet.has(t));
  if (excludedStack.length > 0) {
    return { ...base, rejected: 'exclude-stack', rejectedDetail: excludedStack.join(', ') };
  }

  const excludedKeywords = keywordHits(skill.match.exclude_keywords ?? [], input.taskHint);
  if (excludedKeywords.length > 0) {
    return { ...base, rejected: 'exclude-keyword', rejectedDetail: excludedKeywords.join(', ') };
  }

  // --- weighted scoring ---------------------------------------------------
  const matchedGlobs = globsHit(skill.match.globs ?? [], input.project.files);
  const projectFiles = new Set(input.project.files);
  const matchedFiles = (skill.match.files ?? []).filter((f) =>
    projectFiles.has(f.replace(/\\/g, '/').replace(/^\.\//, '')),
  );
  const matchedStack = (skill.match.stack ?? []).filter((t) => stackSet.has(t));
  const matchedKeywords = keywordHits(skill.match.keywords ?? [], input.taskHint);

  const breakdown: ScoreBreakdown = {
    globs: matchedGlobs.length > 0 ? WEIGHT_GLOBS : 0,
    files: matchedFiles.length > 0 ? WEIGHT_FILES : 0,
    stack: matchedStack.length > 0 ? WEIGHT_STACK : 0,
    keywords: matchedKeywords.length > 0 ? WEIGHT_KEYWORDS : 0,
  };
  const score = breakdown.globs + breakdown.files + breakdown.stack + breakdown.keywords;

  const scored: ScoredSkill = {
    skill,
    score,
    breakdown,
    matchedGlobs,
    matchedFiles,
    matchedStack,
    matchedKeywords,
    minScore,
    rejected: null,
  };

  // `always` bypasses scoring entirely; `manual` is never auto-injected.
  if (skill.mode === 'always') return scored;
  if (skill.mode === 'manual') return { ...scored, rejected: 'manual-mode' };
  if (score < minScore) {
    return { ...scored, rejected: 'below-min-score', rejectedDetail: `${score} < ${minScore}` };
  }
  return scored;
}

export function scoreAll(input: ScoreInput): ScoredSkill[] {
  return input.skills.map((s) => scoreSkill(s, input));
}

/**
 * Resolve `conflicts_with` groups: highest score wins, then priority, then id.
 *
 * Conflicts are treated as symmetric. If A declares a conflict with B, B is in
 * conflict with A even if B does not say so, because the author of A is the one
 * who knows they clash.
 */
export function resolveConflicts(scored: ScoredSkill[]): ScoredSkill[] {
  const eligible = scored.filter((s) => s.rejected === null);
  const byId = new Map(eligible.map((s) => [s.skill.id, s]));
  const losers = new Set<string>();

  const pairs: [string, string][] = [];
  for (const s of eligible) {
    for (const other of s.skill.conflicts_with ?? []) {
      if (byId.has(other)) pairs.push([s.skill.id, other]);
    }
  }
  // Sorting the pairs keeps the outcome identical regardless of input order.
  pairs.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));

  for (const [aId, bId] of pairs) {
    if (losers.has(aId) || losers.has(bId)) continue;
    const a = byId.get(aId)!;
    const b = byId.get(bId)!;
    const loser = compareForWin(a, b) <= 0 ? b : a;
    losers.add(loser.skill.id);
  }

  return scored.map((s) =>
    losers.has(s.skill.id) && s.rejected === null
      ? { ...s, rejected: 'conflict-lost' as RejectReason, rejectedDetail: conflictPartner(s, losers) }
      : s,
  );
}

function conflictPartner(s: ScoredSkill, _losers: Set<string>): string {
  return (s.skill.conflicts_with ?? []).join(', ');
}

/** Negative when `a` wins. */
function compareForWin(a: ScoredSkill, b: ScoredSkill): number {
  if (a.score !== b.score) return b.score - a.score;
  if (a.skill.priority !== b.skill.priority) return b.skill.priority - a.skill.priority;
  return a.skill.id.localeCompare(b.skill.id);
}

/**
 * Pull in declared dependencies of selected skills.
 *
 * A dependency is included even if it did not score, because the skill that
 * needs it says it is required. Dependencies that lost a conflict or are
 * quarantined stay out: trust and conflicts outrank a dependency edge.
 */
export function withDependencies(
  selected: ScoredSkill[],
  all: ScoredSkill[],
): { resolved: ScoredSkill[]; added: string[]; missing: string[] } {
  const byId = new Map(all.map((s) => [s.skill.id, s]));
  const chosen = new Map(selected.map((s) => [s.skill.id, s]));
  const added: string[] = [];
  const missing: string[] = [];

  const queue = [...selected];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const depId of current.skill.dependencies ?? []) {
      if (chosen.has(depId)) continue;
      const dep = byId.get(depId);
      if (!dep) {
        missing.push(depId);
        continue;
      }
      if (dep.rejected === 'quarantined' || dep.rejected === 'conflict-lost' || dep.rejected === 'devlibignore') {
        missing.push(depId);
        continue;
      }
      const promoted: ScoredSkill = { ...dep, rejected: null };
      chosen.set(depId, promoted);
      added.push(depId);
      queue.push(promoted);
    }
  }

  return {
    resolved: [...chosen.values()],
    added: [...new Set(added)].sort(),
    missing: [...new Set(missing)].sort(),
  };
}

/**
 * Canonical emission order: priority descending, then id ascending.
 *
 * Deliberately NOT score order. Score shifts with every task hint, so ordering
 * by it would rewrite the prefix of the prompt on each turn and cold-start the
 * upstream prompt cache. Priority and id are stable across turns.
 */
export function canonicalOrder(items: ScoredSkill[]): ScoredSkill[] {
  return [...items].sort(
    (a, b) => b.skill.priority - a.skill.priority || a.skill.id.localeCompare(b.skill.id),
  );
}
