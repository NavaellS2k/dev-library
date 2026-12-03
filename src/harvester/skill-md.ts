import path from 'node:path';
import { isFile } from '../fsx.js';
import type { Fingerprint, SkillRecord, SkillScope } from '../types.js';
import { parseYaml, splitFrontmatter } from './frontmatter.js';
import { buildSkillRecord, fingerprint, readBody, subdirs } from './record.js';
import { validateSkillMeta } from './schema.js';

export interface DiscoverResult {
  records: SkillRecord[];
  fingerprints: Fingerprint[];
  /** Problems that stopped a candidate from being indexed. */
  rejected: { path: string; errors: string[] }[];
}

/** How deep inside a skills root we look for `<name>/SKILL.md` bundles. */
const MAX_BUNDLE_DEPTH = 3;

/**
 * Discover Agent Skills bundles: `<skill-name>/SKILL.md`, optionally with
 * scripts/, references/ and assets/ alongside.
 *
 * Level 1 (frontmatter) is validated here, Level 2 (the body) is indexed, and
 * Level 3 (bundled files) is catalogued by path only and never read.
 */
export async function discoverSkillMd(
  roots: string[],
  scope: SkillScope,
  workspaceRoot: string | null,
): Promise<DiscoverResult> {
  const records: SkillRecord[] = [];
  const fingerprints: Fingerprint[] = [];
  const rejected: DiscoverResult['rejected'] = [];

  for (const root of roots) {
    fingerprints.push(fingerprint(root));
    for (const dir of collectBundleDirs(root, MAX_BUNDLE_DEPTH, fingerprints)) {
      const file = path.join(dir, 'SKILL.md');
      fingerprints.push(fingerprint(file));
      const raw = readBody(file);
      if (raw === null) continue;

      const { frontmatter } = splitFrontmatter(raw);
      const folderName = path.basename(dir);

      if (frontmatter === null) {
        rejected.push({
          path: file,
          errors: ['SKILL.md has no YAML frontmatter (Level 1 metadata is required)'],
        });
        continue;
      }

      const yaml = await parseYaml(frontmatter);
      if (!yaml.ok) {
        rejected.push({ path: file, errors: [`frontmatter is not valid YAML: ${yaml.error}`] });
        continue;
      }

      const { meta, errors, warnings } = validateSkillMeta(yaml.value, {
        expectedFolderName: folderName,
        fallbackId: folderName,
      });
      if (!meta) {
        rejected.push({ path: file, errors });
        continue;
      }

      records.push(
        buildSkillRecord({
          meta,
          source: 'skill-md',
          path: file,
          dir,
          rawBody: raw,
          scope,
          workspaceRoot,
          warnings,
        }),
      );
    }
  }

  return { records, fingerprints, rejected };
}

/** Directories containing a SKILL.md, searched breadth-first to a depth cap. */
export function collectBundleDirs(
  root: string,
  maxDepth: number,
  fingerprints?: Fingerprint[],
): string[] {
  const found: string[] = [];
  const visit = (dir: string, depth: number): void => {
    if (depth > maxDepth) return;
    for (const sub of subdirs(dir)) {
      if (fingerprints) fingerprints.push(fingerprint(sub));
      if (isFile(path.join(sub, 'SKILL.md'))) {
        found.push(sub);
        // A bundle's own scripts/references folders are not nested skills.
        continue;
      }
      visit(sub, depth + 1);
    }
  };
  visit(root, 1);
  return found.sort();
}
