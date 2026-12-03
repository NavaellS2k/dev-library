/**
 * YAML frontmatter splitting.
 *
 * Deliberately tolerant: a skill with unparseable frontmatter is reported with
 * a warning rather than dropped, because silently ignoring a user's skill file
 * is the worst possible failure mode for a router.
 */

export interface SplitResult {
  /** Raw YAML text between the fences, or null when there is no frontmatter. */
  frontmatter: string | null;
  body: string;
  /** Line number (1-based) where the body starts, for audit line reporting. */
  bodyStartLine: number;
}

export function splitFrontmatter(raw: string): SplitResult {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const lines = text.split('\n');
  const first = lines[0];
  if (first === undefined || first.trim() !== '---') {
    return { frontmatter: null, body: text, bodyStartLine: 1 };
  }
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]!.trim() === '---') {
      return {
        frontmatter: lines.slice(1, i).join('\n'),
        body: lines.slice(i + 1).join('\n'),
        bodyStartLine: i + 2,
      };
    }
  }
  // Opening fence with no close: treat the whole file as body rather than
  // swallowing it, so a typo never makes a skill silently disappear.
  return { frontmatter: null, body: text, bodyStartLine: 1 };
}

export async function parseYaml(text: string): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  try {
    const { parse } = await import('yaml');
    return { ok: true, value: parse(text, { maxAliasCount: 100 }) };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}
