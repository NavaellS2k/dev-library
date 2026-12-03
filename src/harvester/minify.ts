import { splitFrontmatter } from './frontmatter.js';

/**
 * Strip frontmatter and squeeze boilerplate out of skill bodies before they are
 * served to a model.
 *
 * Fenced code blocks are passed through untouched: collapsing whitespace inside
 * a code sample changes its meaning, and a router that mangles the code it is
 * meant to inject is worse than one that sends a few extra tokens.
 */
export function minifySkillBody(raw: string): string {
  const { body } = splitFrontmatter(raw);
  const segments = splitFences(body);
  const out = segments
    .map((seg) => (seg.fenced ? seg.text : squeeze(seg.text)))
    .join('');
  return out.trim();
}

interface Segment {
  fenced: boolean;
  text: string;
}

/** Split markdown into fenced and unfenced segments, keeping fences verbatim. */
export function splitFences(text: string): Segment[] {
  const lines = text.split('\n');
  const segments: Segment[] = [];
  let buffer: string[] = [];
  let fenced = false;
  let fenceToken = '';

  const flush = (isFenced: boolean): void => {
    if (buffer.length === 0) return;
    segments.push({ fenced: isFenced, text: buffer.join('\n') + '\n' });
    buffer = [];
  };

  for (const line of lines) {
    const match = /^[ \t]*(`{3,}|~{3,})/.exec(line);
    if (!fenced && match) {
      flush(false);
      fenced = true;
      fenceToken = match[1]!.charAt(0).repeat(3);
      buffer.push(line);
      continue;
    }
    if (fenced && match && match[1]!.startsWith(fenceToken)) {
      buffer.push(line);
      flush(true);
      fenced = false;
      fenceToken = '';
      continue;
    }
    buffer.push(line);
  }
  flush(fenced);
  return segments;
}

function squeeze(text: string): string {
  return text
    // Drop HTML comments, which are pure overhead for a model.
    .replace(/<!--[\s\S]*?-->/g, '')
    // Trailing whitespace.
    .replace(/[ \t]+$/gm, '')
    // Runs of blank lines collapse to one.
    .replace(/\n{3,}/g, '\n\n');
}

/** Remove our own managed rule block from a rule file. */
export const RULE_START = '<!-- DEV-LIBRARY:START -->';
export const RULE_END = '<!-- DEV-LIBRARY:END -->';

export function stripRuleBlock(text: string): string {
  const start = text.indexOf(RULE_START);
  const end = text.indexOf(RULE_END);
  if (start === -1 || end === -1 || end < start) return text;
  const before = text.slice(0, start);
  const after = text.slice(end + RULE_END.length);
  return `${before.replace(/\n{2,}$/, '\n')}${after.replace(/^\n+/, '')}`.replace(/\n{3,}/g, '\n\n');
}
