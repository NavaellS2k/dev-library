/**
 * Minimal glob matcher.
 *
 * Supports the subset skill authors actually write: `*`, `**`, `?`, `{a,b}`
 * and character classes. Patterns are matched against forward-slash,
 * root-relative paths on every platform, so a skill written on macOS routes
 * correctly on Windows.
 */

const cache = new Map<string, RegExp>();

export function globToRegExp(pattern: string): RegExp {
  const cached = cache.get(pattern);
  if (cached) return cached;

  let out = '';
  let i = 0;
  const p = pattern.replace(/\\/g, '/').replace(/^\.\//, '');

  while (i < p.length) {
    const c = p.charAt(i);

    if (c === '*') {
      const doubled = p.charAt(i + 1) === '*';
      if (doubled) {
        const after = p.charAt(i + 2);
        if (after === '/') {
          // `**/` matches zero or more leading directories.
          out += '(?:[^/]*/)*';
          i += 3;
          continue;
        }
        out += '.*';
        i += 2;
        continue;
      }
      out += '[^/]*';
      i += 1;
      continue;
    }

    if (c === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }

    if (c === '{') {
      const close = p.indexOf('}', i);
      if (close === -1) {
        out += '\\{';
        i += 1;
        continue;
      }
      const options = p.slice(i + 1, close).split(',');
      out += `(?:${options.map((o) => escapeLiteral(o)).join('|')})`;
      i = close + 1;
      continue;
    }

    if (c === '[') {
      const close = p.indexOf(']', i + 1);
      if (close === -1) {
        out += '\\[';
        i += 1;
        continue;
      }
      let body = p.slice(i + 1, close);
      if (body.startsWith('!')) body = `^${body.slice(1)}`;
      out += `[${body}]`;
      i = close + 1;
      continue;
    }

    out += escapeChar(c);
    i += 1;
  }

  const re = new RegExp(`^${out}$`);
  cache.set(pattern, re);
  return re;
}

function escapeChar(c: string): string {
  return /[.+^${}()|[\]\\]/.test(c) ? `\\${c}` : c;
}

function escapeLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalisePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

/**
 * True when `filePath` matches `pattern`.
 *
 * A wildcard pattern with no slash also matches on basename, which is what
 * people mean by `*.tsx` rather than `**\/*.tsx`. A pattern with no wildcard at
 * all stays anchored: `package.json` means the one at the project root, not
 * every package.json in the tree. Write `**\/package.json` for that.
 */
export function matchGlob(pattern: string, filePath: string): boolean {
  const file = normalisePath(filePath);
  const pat = normalisePath(pattern);
  const re = globToRegExp(pat);
  if (re.test(file)) return true;
  if (!pat.includes('/') && META.test(pat)) {
    const base = file.slice(file.lastIndexOf('/') + 1);
    return re.test(base);
  }
  return false;
}

const META = /[*?[\]{}]/;

export function matchAnyGlob(patterns: string[], filePath: string): boolean {
  return patterns.some((p) => matchGlob(p, filePath));
}

/** Patterns that match at least one of the given files. */
export function globsHit(patterns: string[], files: string[]): string[] {
  return patterns.filter((p) => files.some((f) => matchGlob(p, f)));
}
