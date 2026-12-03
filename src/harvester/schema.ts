import { z } from 'zod';
import type { SkillMatch, SkillMeta, SkillMode } from '../types.js';

/**
 * The YAML v1 frontmatter superset.
 *
 * `description` is accepted as an alias for `summary` so that Agent Skills
 * SKILL.md files (which use `description`) and dev-library YAML v1 files (which
 * use `summary`) validate against one schema.
 */

export const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const MAX_NAME = 64;
export const MAX_DESCRIPTION = 1024;
export const MAX_BODY_LINES = 500;
export const MAX_BODY_TOKENS = 5000;

const StringList = z.array(z.string().min(1)).max(200);

export const MatchSchema = z.object({
  stack: StringList.optional(),
  files: StringList.optional(),
  globs: StringList.optional(),
  keywords: StringList.optional(),
  exclude_stack: StringList.optional(),
  exclude_keywords: StringList.optional(),
  min_score: z.number().int().min(0).max(1000).optional(),
});

export const SkillFrontmatterSchema = z.object({
  schema_version: z.number().int().min(1).max(99).optional(),
  id: z.string().min(1).max(MAX_NAME).optional(),
  name: z.string().min(1).max(MAX_NAME),
  summary: z.string().min(1).max(MAX_DESCRIPTION).optional(),
  description: z.string().min(1).max(MAX_DESCRIPTION).optional(),
  mode: z.enum(['auto', 'always', 'manual']).optional(),
  priority: z.number().int().min(1).max(100).optional(),
  max_tokens: z.number().int().min(1).max(100000).optional(),
  match: MatchSchema.optional(),
  clients: StringList.optional(),
  conflicts_with: StringList.optional(),
  dependencies: StringList.optional(),
});

export const KNOWN_KEYS = new Set([
  'schema_version',
  'id',
  'name',
  'summary',
  'description',
  'mode',
  'priority',
  'max_tokens',
  'match',
  'clients',
  'conflicts_with',
  'dependencies',
  // Tolerated Agent Skills / third-party keys we do not act on.
  'license',
  'version',
  'author',
  'allowed-tools',
  'allowed_tools',
  'metadata',
  'model',
]);

export const KNOWN_MATCH_KEYS = new Set([
  'stack',
  'files',
  'globs',
  'keywords',
  'exclude_stack',
  'exclude_keywords',
  'min_score',
]);

export interface ValidationOptions {
  /**
   * For SKILL.md bundles: the folder name the `name` field must equal, per the
   * Agent Skills spec.
   */
  expectedFolderName?: string | null;
  /** Fallback id when frontmatter omits one (derived from the file/folder). */
  fallbackId: string;
}

export interface ValidationResult {
  meta: SkillMeta | null;
  errors: string[];
  warnings: string[];
}

export function validateSkillMeta(raw: unknown, opts: ValidationOptions): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (raw === null || raw === undefined) {
    return { meta: null, errors: ['frontmatter is empty'], warnings };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { meta: null, errors: ['frontmatter must be a YAML mapping'], warnings };
  }

  const obj = raw as Record<string, unknown>;

  for (const key of Object.keys(obj)) {
    if (!KNOWN_KEYS.has(key)) warnings.push(`unknown frontmatter key "${key}" (ignored)`);
  }
  const rawMatch = obj['match'];
  if (rawMatch && typeof rawMatch === 'object' && !Array.isArray(rawMatch)) {
    for (const key of Object.keys(rawMatch as Record<string, unknown>)) {
      if (!KNOWN_MATCH_KEYS.has(key)) warnings.push(`unknown match key "${key}" (ignored)`);
    }
  }

  const parsed = SkillFrontmatterSchema.safeParse(obj);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const where = issue.path.length > 0 ? issue.path.join('.') : '(root)';
      errors.push(`${where}: ${issue.message}`);
    }
    return { meta: null, errors, warnings };
  }

  const data = parsed.data;
  const summary = data.summary ?? data.description;
  if (!summary) {
    errors.push('either "summary" or "description" is required');
    return { meta: null, errors, warnings };
  }

  const id = data.id ?? deriveId(data.name) ?? opts.fallbackId;
  if (!KEBAB.test(id)) {
    errors.push(`id "${id}" must be kebab-case (lowercase letters, digits and single hyphens)`);
    return { meta: null, errors, warnings };
  }

  if (opts.expectedFolderName) {
    // Agent Skills requires name to match the containing folder.
    if (data.name !== opts.expectedFolderName) {
      warnings.push(
        `name "${data.name}" does not match folder "${opts.expectedFolderName}" (Agent Skills requires them to match)`,
      );
    }
    if (!KEBAB.test(data.name)) {
      warnings.push(`name "${data.name}" is not kebab-case (Agent Skills requires kebab-case)`);
    }
  }

  const schemaVersion = data.schema_version ?? 1;
  if (schemaVersion > 1) {
    warnings.push(`schema_version ${schemaVersion} is newer than this build understands (treated as v1)`);
  }

  const declaredMatch = normaliseMatch(data.match);
  const meta: SkillMeta = {
    schema_version: schemaVersion,
    id,
    name: data.name,
    summary,
    mode: (data.mode ?? 'auto') as SkillMode,
    priority: data.priority ?? 50,
    match: hasCriteria(declaredMatch) ? declaredMatch : deriveMatch(id, data.name, summary),
    ...(data.max_tokens !== undefined ? { max_tokens: data.max_tokens } : {}),
    ...(data.clients !== undefined ? { clients: data.clients } : {}),
    ...(data.conflicts_with !== undefined ? { conflicts_with: data.conflicts_with } : {}),
    ...(data.dependencies !== undefined ? { dependencies: data.dependencies } : {}),
  };

  return { meta, errors, warnings };
}

function normaliseMatch(m: z.infer<typeof MatchSchema> | undefined): SkillMatch {
  if (!m) return {};
  const out: SkillMatch = {};
  // Lowercase the tag-like fields so matching is case-insensitive without
  // having to re-normalise on every router call.
  if (m.stack) out.stack = lower(m.stack);
  if (m.files) out.files = m.files.slice();
  if (m.globs) out.globs = m.globs.slice();
  if (m.keywords) out.keywords = lower(m.keywords);
  if (m.exclude_stack) out.exclude_stack = lower(m.exclude_stack);
  if (m.exclude_keywords) out.exclude_keywords = lower(m.exclude_keywords);
  if (m.min_score !== undefined) out.min_score = m.min_score;
  return out;
}

function lower(items: string[]): string[] {
  return items.map((s) => s.trim().toLowerCase()).filter((s) => s !== '');
}

/** Turn an arbitrary name into a kebab-case id, or null if nothing survives. */
export function deriveId(name: string): string | null {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  return slug === '' ? null : slug.slice(0, MAX_NAME);
}

/** True when the author gave the router something to match on. */
export function hasCriteria(match: SkillMatch): boolean {
  return Boolean(
    (match.globs && match.globs.length > 0) ||
      (match.files && match.files.length > 0) ||
      (match.stack && match.stack.length > 0) ||
      (match.keywords && match.keywords.length > 0),
  );
}

/** Words too common to be worth matching on. */
const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'this', 'that', 'these',
  'those', 'for', 'of', 'to', 'in', 'on', 'at', 'by', 'with', 'from', 'as',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'do', 'does', 'did',
  'use', 'uses', 'used', 'using', 'when', 'what', 'which', 'who', 'how', 'why',
  'should', 'would', 'could', 'can', 'may', 'might', 'must', 'will', 'shall',
  'you', 'your', 'user', 'users', 'it', 'its', 'any', 'all', 'also', 'into',
  'about', 'more', 'most', 'other', 'such', 'only', 'own', 'same', 'than',
  'too', 'very', 'skill', 'skills', 'help', 'helps', 'make', 'makes', 'need',
  'needs', 'want', 'wants', 'asks', 'ask', 'asked', 'via', 'per', 'e.g',
  'including', 'includes', 'include', 'etc', 'like', 'over', 'out', 'up',
]);

/** Shortest word worth deriving a keyword from. */
const MIN_KEYWORD_LENGTH = 4;

/** How many derived keywords to keep. */
const MAX_DERIVED_KEYWORDS = 24;

/**
 * Synthesise match criteria for a skill whose author gave none.
 *
 * The overwhelming majority of real Agent Skills carry only `name` and
 * `description`. Treating those as unroutable would make the router useless on
 * an actual skill library, so their own words become the keywords, and the
 * activation threshold is lowered to the single-keyword weight. Authors who
 * want tighter control still get it by declaring `match` explicitly, which
 * always takes precedence over this.
 */
export function deriveMatch(id: string, name: string, summary: string): SkillMatch {
  const words = `${id} ${name} ${summary}`
    .toLowerCase()
    .split(/[^a-z0-9+#.-]+/)
    .map((w) => w.replace(/^[.-]+|[.-]+$/g, ''))
    .filter((w) => w.length >= MIN_KEYWORD_LENGTH && !STOPWORDS.has(w) && !/^\d+$/.test(w));

  const keywords = [...new Set(words)].slice(0, MAX_DERIVED_KEYWORDS);
  if (keywords.length === 0) return {};
  return { keywords, min_score: WEIGHT_KEYWORDS_ONLY };
}

/**
 * Threshold for derived keywords: one keyword hit is enough.
 *
 * Mirrors the keyword weight in the scorer. Kept here as a named constant so
 * the relationship is explicit rather than a coincidence of two numbers.
 */
export const WEIGHT_KEYWORDS_ONLY = 15;
