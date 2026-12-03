import path from 'node:path';
import { isFile } from '../fsx.js';
import type { Fingerprint, SkillRecord, SkillScope } from '../types.js';
import { parseYaml, splitFrontmatter } from './frontmatter.js';
import { buildSkillRecord, fingerprint, markdownFiles, readBody, subdirs } from './record.js';
import type { DiscoverResult } from './skill-md.js';
import { validateSkillMeta } from './schema.js';

/**
 * Discover loose YAML v1 skills: plain `*.md` files carrying frontmatter, which
 * is how ~/.dev-library/skills/ and client command folders store them.
 *
 * Files without frontmatter are handed to the legacy-rule path instead, not
 * rejected, so dropping a plain markdown note into a skills folder still works.
 */
export async function discoverYamlV1(
  roots: string[],
  scope: SkillScope,
  workspaceRoot: string | null,
): Promise<DiscoverResult & { legacyCandidates: string[] }> {
  const records: SkillRecord[] = [];
  const fingerprints: Fingerprint[] = [];
  const rejected: DiscoverResult['rejected'] = [];
  const legacyCandidates: string[] = [];

  for (const root of roots) {
    fingerprints.push(fingerprint(root));
    for (const file of collectMarkdown(root, fingerprints)) {
      if (path.basename(file) === 'SKILL.md') continue; // handled by the bundle pass
      fingerprints.push(fingerprint(file));
      const raw = readBody(file);
      if (raw === null) continue;

      const { frontmatter } = splitFrontmatter(raw);
      if (frontmatter === null) {
        legacyCandidates.push(file);
        continue;
      }

      const yaml = await parseYaml(frontmatter);
      if (!yaml.ok) {
        rejected.push({ path: file, errors: [`frontmatter is not valid YAML: ${yaml.error}`] });
        continue;
      }
      if (yaml.value === null || yaml.value === undefined) {
        legacyCandidates.push(file);
        continue;
      }

      const fallbackId = path.basename(file).replace(/\.(md|markdown)$/i, '');
      const { meta, errors, warnings } = validateSkillMeta(yaml.value, {
        expectedFolderName: null,
        fallbackId,
      });
      if (!meta) {
        rejected.push({ path: file, errors });
        continue;
      }

      records.push(
        buildSkillRecord({
          meta,
          source: 'yaml-v1',
          path: file,
          dir: null,
          rawBody: raw,
          scope,
          workspaceRoot,
          warnings,
        }),
      );
    }
  }

  return { records, fingerprints, rejected, legacyCandidates };
}

/** Level-3 bundle subdirectories, which are never indexed as skills. */
const BUNDLE_DIRS = new Set(['scripts', 'references', 'assets']);

/**
 * Collect loose markdown, skipping anything that belongs to a SKILL.md bundle.
 *
 * Without this, every file under a bundle's references/ folder gets indexed as
 * its own skill. That inflates the index, pollutes the router with fragments,
 * and breaks the whole point of progressive disclosure: Level-3 files must stay
 * unread until something asks for them by name.
 */
function collectMarkdown(root: string, fingerprints: Fingerprint[], depth = 0): string[] {
  if (depth > 3) return [];
  if (isFile(path.join(root, 'SKILL.md'))) return [];

  const out = markdownFiles(root);
  for (const sub of subdirs(root)) {
    if (BUNDLE_DIRS.has(path.basename(sub).toLowerCase())) continue;
    fingerprints.push(fingerprint(sub));
    out.push(...collectMarkdown(sub, fingerprints, depth + 1));
  }
  return out.sort();
}
