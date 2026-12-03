import path from 'node:path';
import { isFile } from '../fsx.js';
import type { Fingerprint, SkillMeta, SkillRecord, SkillScope } from '../types.js';
import { splitFrontmatter } from './frontmatter.js';
import { buildSkillRecord, fingerprint, readBody } from './record.js';
import { deriveId, MAX_DESCRIPTION } from './schema.js';

/** Legacy rule filenames that carry project conventions. */
export const LEGACY_RULE_FILES = [
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  '.cursorrules',
  '.windsurfrules',
  '.clinerules',
  '.roorules',
  'CONVENTIONS.md',
] as const;

export interface LegacyCandidate {
  path: string;
  scope: SkillScope;
  /**
   * True for the rule file nearest the active cwd. Only the nearest one is
   * auto-injected; the rest stay readable on demand.
   */
  nearest: boolean;
}

/**
 * Walk up from `from` to `stopAt` collecting legacy rule files, nearest first.
 *
 * This is what makes monorepos behave: a package's own AGENTS.md wins over the
 * one at the repository root.
 */
export function findNestedRuleFiles(
  from: string,
  stopAt: string | null,
  fingerprints?: Fingerprint[],
): string[] {
  const found: string[] = [];
  const root = stopAt ? path.resolve(stopAt) : null;
  let dir = path.resolve(from);

  for (let i = 0; i < 64; i += 1) {
    for (const name of LEGACY_RULE_FILES) {
      const candidate = path.join(dir, name);
      if (fingerprints) fingerprints.push(fingerprint(candidate));
      if (isFile(candidate)) found.push(candidate);
    }
    if (root && dir === root) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    // Without an explicit root, stop at the repository boundary.
    if (!root && isFile(path.join(dir, '.git'))) break;
    if (!root && isFile(path.join(dir, 'package.json')) && found.length > 0) break;
    dir = parent;
  }
  return found;
}

export function toCandidates(
  workspaceFiles: string[],
  globalFiles: string[],
): LegacyCandidate[] {
  const out: LegacyCandidate[] = [];
  workspaceFiles.forEach((p, i) => {
    out.push({ path: p, scope: 'workspace', nearest: i === 0 });
  });
  for (const p of globalFiles) {
    out.push({ path: p, scope: 'global', nearest: false });
  }
  return out;
}

/**
 * Index legacy rule files with synthesised metadata.
 *
 * Mode policy, which is a deliberate token decision:
 *  - the workspace rule file nearest the cwd becomes `always`, because project
 *    conventions apply to every task in that project;
 *  - every other rule file becomes `manual`, readable through devlib_read but
 *    never auto-injected. User-global rule files in particular are already
 *    loaded by the client itself, so injecting them again would be paying
 *    twice for the same tokens.
 */
export async function discoverLegacyRules(
  candidates: LegacyCandidate[],
  workspaceRoot: string | null,
): Promise<{ records: SkillRecord[]; fingerprints: Fingerprint[] }> {
  const records: SkillRecord[] = [];
  const fingerprints: Fingerprint[] = [];
  const usedIds = new Set<string>();

  for (const cand of candidates) {
    fingerprints.push(fingerprint(cand.path));
    const raw = readBody(cand.path);
    if (raw === null) continue;
    const { body } = splitFrontmatter(raw);
    if (body.trim() === '') continue;

    const id = uniqueId(virtualId(cand.path, workspaceRoot), usedIds);
    const meta: SkillMeta = {
      schema_version: 1,
      id,
      name: path.basename(cand.path),
      summary: synthesiseSummary(body, cand.path),
      mode: cand.nearest && cand.scope === 'workspace' ? 'always' : 'manual',
      priority: cand.nearest ? 40 : 20,
      match: {},
    };

    records.push(
      buildSkillRecord({
        meta,
        source: 'agents-md',
        path: cand.path,
        dir: null,
        rawBody: raw,
        scope: cand.scope,
        workspaceRoot,
        warnings: [],
      }),
    );
  }

  return { records, fingerprints };
}

function virtualId(file: string, workspaceRoot: string | null): string {
  const base = path.basename(file).replace(/\.(md|markdown)$/i, '').replace(/^\./, '');
  const rel = workspaceRoot ? path.relative(workspaceRoot, path.dirname(file)) : '';
  const dirPart = rel && rel !== '' && !rel.startsWith('..') ? rel : '';
  const slug = deriveId(`legacy ${dirPart} ${base}`) ?? 'legacy-rule';
  return slug;
}

function uniqueId(base: string, used: Set<string>): string {
  let id = base;
  let n = 2;
  while (used.has(id)) {
    id = `${base}-${n}`;
    n += 1;
  }
  used.add(id);
  return id;
}

/** First heading or paragraph, as the one-line summary the router shows. */
export function synthesiseSummary(body: string, file: string): string {
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    if (/^#{1,6}\s/.test(trimmed)) {
      const text = trimmed.replace(/^#{1,6}\s+/, '').trim();
      if (text !== '') return clamp(text);
    } else if (!trimmed.startsWith('<!--')) {
      return clamp(trimmed);
    }
  }
  return clamp(`Project conventions from ${path.basename(file)}`);
}

function clamp(s: string): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_DESCRIPTION ? `${flat.slice(0, MAX_DESCRIPTION - 1)}…` : flat;
}
