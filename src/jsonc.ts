/**
 * Comment-preserving JSON editing.
 *
 * Several clients we patch (VS Code mcp.json, Zed settings.json) accept JSONC:
 * comments and trailing commas. A JSON.parse -> JSON.stringify round-trip would
 * silently delete every comment in the user's config, so instead we locate the
 * exact character span of the member we want to change and splice text around
 * it. Everything we did not touch comes out byte-identical.
 */

export interface Member {
  key: string;
  keyStart: number;
  valueStart: number;
  valueEnd: number;
  /** Start of the whole `"key": value` member. */
  memberStart: number;
  /** End of the whole member (== valueEnd). */
  memberEnd: number;
}

export interface ObjectSpan {
  /** Offset of the opening brace. */
  start: number;
  /** Offset one past the closing brace. */
  end: number;
  members: Member[];
}

/**
 * Replace comments with spaces, preserving the exact length and all newlines so
 * offsets in the masked text map 1:1 onto the original.
 */
export function maskComments(text: string): string {
  const out = text.split('');
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const c = text.charAt(i);
    if (inString) {
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === '"') inString = false;
      i += 1;
      continue;
    }
    if (c === '"') {
      inString = true;
      i += 1;
      continue;
    }
    if (c === '/' && text.charAt(i + 1) === '/') {
      while (i < text.length && text.charAt(i) !== '\n') {
        out[i] = ' ';
        i += 1;
      }
      continue;
    }
    if (c === '/' && text.charAt(i + 1) === '*') {
      const close = text.indexOf('*/', i + 2);
      const stop = close === -1 ? text.length : close + 2;
      for (let j = i; j < stop; j += 1) {
        if (text.charAt(j) !== '\n') out[j] = ' ';
      }
      i = stop;
      continue;
    }
    i += 1;
  }
  return out.join('');
}

/** Strip trailing commas (offset-preserving) so JSON.parse accepts the text. */
function removeTrailingCommas(masked: string): string {
  const out = masked.split('');
  for (let i = 0; i < masked.length; i += 1) {
    if (masked.charAt(i) !== ',') continue;
    let j = i + 1;
    while (j < masked.length && /\s/.test(masked.charAt(j))) j += 1;
    const next = masked.charAt(j);
    if (next === '}' || next === ']') out[i] = ' ';
  }
  return out.join('');
}

export function parseJsonc<T>(text: string): T {
  const masked = removeTrailingCommas(maskComments(stripBomLocal(text)));
  return JSON.parse(masked) as T;
}

export function tryParseJsonc<T>(text: string): { ok: true; value: T } | { ok: false; error: string } {
  try {
    return { ok: true, value: parseJsonc<T>(text) };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

function stripBomLocal(s: string): string {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

// --- structural scanner -----------------------------------------------------

class Scanner {
  constructor(
    private readonly s: string,
    public pos = 0,
  ) {}

  private at(i: number): string {
    return this.s.charAt(i);
  }

  skipWs(): void {
    while (this.pos < this.s.length && /\s/.test(this.at(this.pos))) this.pos += 1;
  }

  /** Scan one value, returning [start, end). Assumes pos is at its first char. */
  scanValue(): { start: number; end: number } {
    this.skipWs();
    const start = this.pos;
    const c = this.at(this.pos);
    if (c === '{' || c === '[') {
      const open = c;
      const close = c === '{' ? '}' : ']';
      let depth = 0;
      let inString = false;
      while (this.pos < this.s.length) {
        const ch = this.at(this.pos);
        if (inString) {
          if (ch === '\\') {
            this.pos += 2;
            continue;
          }
          if (ch === '"') inString = false;
          this.pos += 1;
          continue;
        }
        if (ch === '"') {
          inString = true;
          this.pos += 1;
          continue;
        }
        if (ch === open) depth += 1;
        else if (ch === close) {
          depth -= 1;
          if (depth === 0) {
            this.pos += 1;
            return { start, end: this.pos };
          }
        }
        this.pos += 1;
      }
      return { start, end: this.pos };
    }
    if (c === '"') {
      this.pos += 1;
      while (this.pos < this.s.length) {
        const ch = this.at(this.pos);
        if (ch === '\\') {
          this.pos += 2;
          continue;
        }
        if (ch === '"') {
          this.pos += 1;
          break;
        }
        this.pos += 1;
      }
      return { start, end: this.pos };
    }
    // number / true / false / null
    while (this.pos < this.s.length && !/[,\}\]\s]/.test(this.at(this.pos))) this.pos += 1;
    return { start, end: this.pos };
  }

  scanString(): { start: number; end: number; value: string } | null {
    this.skipWs();
    if (this.at(this.pos) !== '"') return null;
    const span = this.scanValue();
    const rawInner = this.s.slice(span.start, span.end);
    let value: string;
    try {
      value = JSON.parse(rawInner) as string;
    } catch {
      value = rawInner.slice(1, -1);
    }
    return { ...span, value };
  }
}

/** Parse the object starting at `start` in masked text into member spans. */
export function scanObject(masked: string, start: number): ObjectSpan | null {
  const sc = new Scanner(masked, start);
  sc.skipWs();
  if (masked.charAt(sc.pos) !== '{') return null;
  const objStart = sc.pos;
  sc.pos += 1;
  const members: Member[] = [];
  for (;;) {
    sc.skipWs();
    const c = masked.charAt(sc.pos);
    if (c === '}') {
      sc.pos += 1;
      return { start: objStart, end: sc.pos, members };
    }
    if (c === ',') {
      sc.pos += 1;
      continue;
    }
    if (c === '') return { start: objStart, end: masked.length, members };
    const keySpan = sc.scanString();
    if (!keySpan) {
      // Malformed: bail out rather than corrupt the file.
      return null;
    }
    sc.skipWs();
    if (masked.charAt(sc.pos) !== ':') return null;
    sc.pos += 1;
    const valueSpan = sc.scanValue();
    members.push({
      key: keySpan.value,
      keyStart: keySpan.start,
      valueStart: valueSpan.start,
      valueEnd: valueSpan.end,
      memberStart: keySpan.start,
      memberEnd: valueSpan.end,
    });
  }
}

/** Find the root object span of a JSONC document. */
export function rootObject(text: string): ObjectSpan | null {
  const masked = maskComments(stripBomLocal(text));
  const sc = new Scanner(masked, 0);
  sc.skipWs();
  if (masked.charAt(sc.pos) !== '{') return null;
  return scanObject(masked, sc.pos);
}

/** Walk a key path, returning the object span each key's value holds. */
export function objectAtPath(text: string, pathKeys: string[]): ObjectSpan | null {
  const masked = maskComments(stripBomLocal(text));
  let span = rootObject(text);
  if (!span) return null;
  for (const key of pathKeys) {
    const member = span.members.find((m) => m.key === key);
    if (!member) return null;
    const next = scanObject(masked, member.valueStart);
    if (!next) return null;
    span = next;
  }
  return span;
}

function detectIndentUnit(text: string): string {
  const tabMatch = /\n(\t+)\S/.exec(text);
  const spaceMatch = /\n( +)\S/.exec(text);
  if (spaceMatch?.[1] && (!tabMatch || (spaceMatch.index ?? 0) < (tabMatch.index ?? 0))) {
    return spaceMatch[1].length >= 2 ? ' '.repeat(Math.min(spaceMatch[1].length, 4)) : '  ';
  }
  if (tabMatch) return '\t';
  return '  ';
}

function lineIndentAt(text: string, offset: number): string {
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  const match = /^[\t ]*/.exec(text.slice(lineStart, offset));
  return match ? match[0] : '';
}

function usesCrlf(text: string): boolean {
  return text.includes('\r\n');
}

function eol(text: string): string {
  return usesCrlf(text) ? '\r\n' : '\n';
}

/** Re-indent a JSON fragment so it sits correctly inside the target file. */
function indentFragment(json: string, baseIndent: string, unit: string, newline: string): string {
  const lines = json.split('\n');
  return lines
    .map((line, i) => {
      if (i === 0) return line;
      const stripped = line.replace(/^ {2}/, unit).replace(/^(\s*)/, (m) => m);
      const depthMatch = /^(\s*)/.exec(line);
      const spaces = depthMatch?.[1]?.length ?? 0;
      const depth = Math.floor(spaces / 2);
      return baseIndent + unit.repeat(depth) + stripped.trimStart();
    })
    .join(newline);
}

/**
 * Insert or replace `key` inside the object at `pathKeys`, creating missing
 * intermediate objects. Returns the new document text.
 */
export function upsertJsonMember(
  text: string,
  pathKeys: string[],
  key: string,
  value: unknown,
): string {
  const source = text.trim() === '' ? '{}' : text;
  const unit = detectIndentUnit(source);
  const newline = eol(source);
  const fragmentRaw = JSON.stringify(value, null, 2);

  // Ensure the whole path exists, outermost first.
  for (let depth = 1; depth <= pathKeys.length; depth += 1) {
    const sub = pathKeys.slice(0, depth);
    if (!objectAtPath(source, sub)) {
      const parentPath = sub.slice(0, -1);
      const missingKey = sub[sub.length - 1]!;
      return upsertJsonMember(
        upsertJsonMember(source, parentPath, missingKey, {}),
        pathKeys,
        key,
        value,
      );
    }
  }

  const span = objectAtPath(source, pathKeys);
  if (!span) {
    // Root is not an object at all; replace the document wholesale.
    const built = buildNested(pathKeys, key, value);
    return `${JSON.stringify(built, null, 2)}${newline}`;
  }

  const existing = span.members.find((m) => m.key === key);
  if (existing) {
    const baseIndent = lineIndentAt(source, existing.keyStart);
    const fragment = indentFragment(fragmentRaw, baseIndent, unit, newline);
    return source.slice(0, existing.valueStart) + fragment + source.slice(existing.valueEnd);
  }

  const objIndent = lineIndentAt(source, span.start);
  const memberIndent =
    span.members.length > 0 ? lineIndentAt(source, span.members[0]!.keyStart) : objIndent + unit;
  const fragment = indentFragment(fragmentRaw, memberIndent, unit, newline);
  const newMember = `${memberIndent}${JSON.stringify(key)}: ${fragment}`;

  if (span.members.length === 0) {
    const inner = source.slice(span.start + 1, span.end - 1);
    const needsNewline = inner.trim() === '';
    const body = needsNewline
      ? `${newline}${newMember}${newline}${objIndent}`
      : `${newline}${newMember}${newline}${objIndent}`;
    return source.slice(0, span.start + 1) + body + source.slice(span.end - 1);
  }

  const last = span.members[span.members.length - 1]!;
  // Insert after the last member, before any trailing comma/whitespace.
  return (
    source.slice(0, last.memberEnd) + `,${newline}${newMember}` + source.slice(last.memberEnd)
  );
}

function buildNested(pathKeys: string[], key: string, value: unknown): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let cur = root;
  for (const k of pathKeys) {
    const next: Record<string, unknown> = {};
    cur[k] = next;
    cur = next;
  }
  cur[key] = value;
  return root;
}

/** Remove `key` from the object at `pathKeys`, preserving the rest verbatim. */
export function removeJsonMember(text: string, pathKeys: string[], key: string): string {
  const span = objectAtPath(text, pathKeys);
  if (!span) return text;
  const idx = span.members.findIndex((m) => m.key === key);
  if (idx === -1) return text;
  const member = span.members[idx]!;

  let cutStart = member.memberStart;
  let cutEnd = member.memberEnd;

  if (span.members.length === 1) {
    // Only member: collapse to an empty object body.
    cutStart = span.start + 1;
    cutEnd = span.end - 1;
    return text.slice(0, cutStart) + text.slice(cutEnd);
  }

  if (idx === span.members.length - 1) {
    // Last member: also eat the comma that precedes it.
    const prev = span.members[idx - 1]!;
    const between = text.slice(prev.memberEnd, member.memberStart);
    const commaRel = between.indexOf(',');
    if (commaRel !== -1) cutStart = prev.memberEnd + commaRel;
  } else {
    // Eat the comma that follows it, plus the whitespace up to the next member.
    const next = span.members[idx + 1]!;
    cutEnd = next.memberStart;
  }

  // Tidy the leading blank line left behind.
  let out = text.slice(0, cutStart) + text.slice(cutEnd);
  out = out.replace(/\{\s*\n(\s*\n)+/g, (m) => m.replace(/(\s*\n)+$/, '\n'));
  return out;
}
