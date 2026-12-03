import type { SkillRecord } from '../types.js';
import { canonicalOrder, type ScoredSkill } from './scorer.js';

/** Default ceiling on tokens injected per resolve call. */
export const DEFAULT_MAX_TOKENS = 1500;

/** Combined ceiling for every `mode: always` skill. */
export const ALWAYS_CAP_TOKENS = 300;

export type PointerReason = 'always-cap' | 'budget' | 'dedup' | 'skill-cap';

export interface SelectedSkill {
  scored: ScoredSkill;
  tokens: number;
  reason?: PointerReason;
}

export interface Selection {
  /** Skills whose cleaned body is injected now. */
  inlined: SelectedSkill[];
  /** Skills offered as id + summary only, fetchable via devlib_read. */
  pointers: SelectedSkill[];
  injectedTokens: number;
  budget: number;
  alwaysCap: number;
  alwaysTokens: number;
}

export interface SelectOptions {
  maxTokens?: number;
  alwaysCapTokens?: number;
  /**
   * Content hashes already sent earlier in this session. Re-sending identical
   * content is pure waste, so repeats degrade to pointers.
   */
  servedHashes?: ReadonlySet<string>;
}

/** The author's declared ceiling for one skill, if any. */
function effectiveCap(skill: SkillRecord): number | null {
  return skill.max_tokens ?? null;
}

/**
 * Choose what to inline inside the token budget.
 *
 * Selection is by score (most relevant first), but emission is in canonical
 * priority/id order so the injected prefix stays cache-stable across turns.
 */
export function selectWithinBudget(scored: ScoredSkill[], opts: SelectOptions = {}): Selection {
  const budget = opts.maxTokens ?? DEFAULT_MAX_TOKENS;
  const alwaysCap = opts.alwaysCapTokens ?? ALWAYS_CAP_TOKENS;
  const served = opts.servedHashes ?? new Set<string>();

  const eligible = scored.filter((s) => s.rejected === null);
  const inlined: SelectedSkill[] = [];
  const pointers: SelectedSkill[] = [];

  let injected = 0;
  let alwaysUsed = 0;

  // `always` skills first: they are project conventions and apply to every
  // task, but they get their own tight cap so they cannot eat the budget.
  const always = canonicalOrder(eligible.filter((s) => s.skill.mode === 'always'));
  for (const s of always) {
    const tokens = s.skill.estimatedTokens;
    const cap = effectiveCap(s.skill);
    if (served.has(s.skill.contentHash)) {
      pointers.push({ scored: s, tokens, reason: 'dedup' });
      continue;
    }
    if (cap !== null && tokens > cap) {
      pointers.push({ scored: s, tokens, reason: 'skill-cap' });
      continue;
    }
    if (alwaysUsed + tokens > alwaysCap || injected + tokens > budget) {
      pointers.push({ scored: s, tokens, reason: 'always-cap' });
      continue;
    }
    inlined.push({ scored: s, tokens });
    alwaysUsed += tokens;
    injected += tokens;
  }

  // Then auto-matched skills, most relevant first.
  const auto = [...eligible.filter((s) => s.skill.mode === 'auto')].sort(
    (a, b) =>
      b.score - a.score ||
      b.skill.priority - a.skill.priority ||
      a.skill.id.localeCompare(b.skill.id),
  );
  for (const s of auto) {
    const tokens = s.skill.estimatedTokens;
    const cap = effectiveCap(s.skill);
    if (served.has(s.skill.contentHash)) {
      pointers.push({ scored: s, tokens, reason: 'dedup' });
      continue;
    }
    if (cap !== null && tokens > cap) {
      pointers.push({ scored: s, tokens, reason: 'skill-cap' });
      continue;
    }
    if (injected + tokens > budget) {
      pointers.push({ scored: s, tokens, reason: 'budget' });
      continue;
    }
    inlined.push({ scored: s, tokens });
    injected += tokens;
  }

  return {
    inlined: canonicalOrder(inlined.map((i) => i.scored)).map(
      (s) => inlined.find((i) => i.scored.skill.id === s.skill.id)!,
    ),
    pointers: canonicalOrder(pointers.map((i) => i.scored)).map(
      (s) => pointers.find((i) => i.scored.skill.id === s.skill.id)!,
    ),
    injectedTokens: injected,
    budget,
    alwaysCap,
    alwaysTokens: alwaysUsed,
  };
}
