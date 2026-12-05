import { listDir, readText, statInfo, walkFiles } from '../fsx.js';
import { sha256 } from '../hash.js';
import { estimateTokens } from '../tokens.js';
import type { Fingerprint, SkillMeta, SkillRecord, SkillScope, SkillSource } from '../types.js';
import { minifySkillBody } from './minify.js';
import { MAX_BODY_LINES, MAX_BODY_TOKENS } from './schema.js';

export interface BuildArgs {
  meta: SkillMeta;
  source: SkillSource;
  /** Absolute path of the markdown file. */
  path: string;
  /** Skill bundle folder, for 3-level SKILL.md skills. */
  dir: string | null;
  rawBody: string;
  scope: SkillScope;
  workspaceRoot: string | null;
  warnings: string[];
}

/** Subdirectories that hold Level-3 bundled resources. */
export const LEVEL3_DIRS = ['scripts', 'references', 'assets'] as const;

export function buildSkillRecord(args: BuildArgs): SkillRecord {
  const minified = minifySkillBody(args.rawBody);
  const bodyLines = minified === '' ? 0 : minified.split('\n').length;
  const estimatedTokens = estimateTokens(minified);
  const warnings = [...args.warnings];

  if (bodyLines > MAX_BODY_LINES) {
    warnings.push(
      `body is ${bodyLines} lines, over the ${MAX_BODY_LINES}-line Agent Skills guideline; split detail into references/`,
    );
  }
  if (estimatedTokens > MAX_BODY_TOKENS) {
    warnings.push(
      `body is ~${estimatedTokens} estimated tokens, over the ${MAX_BODY_TOKENS}-token guideline`,
    );
  }

  return {
    ...args.meta,
    source: args.source,
    path: args.path,
    dir: args.dir,
    contentHash: sha256(minified),
    estimatedTokens,
    bodyLines,
    resources: args.dir ? discoverResources(args.dir) : [],
    scope: args.scope,
    workspaceRoot: args.workspaceRoot,
    warnings,
    audit: [],
    quarantined: false,
  };
}

/**
 * Level-3 resources are catalogued by path only and never read during indexing.
 * That is the whole point of progressive disclosure: the model asks for them
 * through devlib_read when it decides it needs them.
 */
export function discoverResources(dir: string): string[] {
  const out: string[] = [];
  for (const sub of LEVEL3_DIRS) {
    const full = joinPosix(dir, sub);
    for (const file of walkFiles(full, 4)) {
      out.push(relativePosix(dir, file));
    }
  }
  return out.sort();
}

function joinPosix(a: string, b: string): string {
  return a.endsWith('/') || a.endsWith('\\') ? `${a}${b}` : `${a}/${b}`;
}

function relativePosix(root: string, file: string): string {
  const normRoot = root.replace(/\\/g, '/').replace(/\/+$/, '');
  const normFile = file.replace(/\\/g, '/');
  return normFile.startsWith(`${normRoot}/`) ? normFile.slice(normRoot.length + 1) : normFile;
}

/** Fingerprint a path for the staleness check. Missing paths get an empty mtime. */
export function fingerprint(path: string): Fingerprint {
  const st = statInfo(path);
  return st === null
    ? { path, mtimeNs: '', size: -1 }
    : { path, mtimeNs: st.mtimeNs, size: st.size };
}

export function readBody(path: string): string | null {
  return readText(path);
}

/** Immediate markdown files in a directory, sorted for determinism. */
export function markdownFiles(dir: string): string[] {
  return listDir(dir)
    .filter((e) => !e.isDir && /\.(md|markdown)$/i.test(e.name))
    .map((e) => e.path);
}

export function subdirs(dir: string): string[] {
  return listDir(dir)
    .filter((e) => e.isDir)
    .map((e) => e.path);
}
