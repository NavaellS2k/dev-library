/**
 * Structure-preserving TOML editing for ~/.codex/config.toml.
 *
 * smol-toml parses faithfully but has no serialiser that round-trips comments,
 * key order or formatting. Codex's config is hand-edited and full of user
 * comments, so we edit the `[mcp_servers.<name>]` table blocks as text and
 * leave every other byte of the file alone.
 */

import type { ServerDef } from './types.js';

const TABLE_PREFIX = 'mcp_servers';

export interface TableBlock {
  name: string;
  /** Offset of the `[` that opens the header. */
  start: number;
  /** Offset one past the end of the block (start of the next header, or EOF). */
  end: number;
}

function isBareKey(name: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(name);
}

export function tomlKey(name: string): string {
  return isBareKey(name) ? name : JSON.stringify(name);
}

function headerPattern(): RegExp {
  // Matches [mcp_servers.foo] and [mcp_servers."foo.bar"] at line start.
  return /^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*("(?:[^"\\]|\\.)*"|[A-Za-z0-9_-]+)[ \t]*\][ \t]*$/gm;
}

function anyHeaderPattern(): RegExp {
  return /^[ \t]*\[\[?[^\]\n]*\]\]?[ \t]*$/gm;
}

function decodeName(raw: string): string {
  if (raw.startsWith('"')) {
    try {
      return JSON.parse(raw) as string;
    } catch {
      return raw.slice(1, -1);
    }
  }
  return raw;
}

/** Locate every `[mcp_servers.*]` table block in the document. */
export function findServerBlocks(text: string): TableBlock[] {
  const headers: { name: string; start: number; headerEnd: number }[] = [];
  const re = headerPattern();
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    headers.push({
      name: decodeName(m[1]!),
      start: m.index,
      headerEnd: m.index + m[0].length,
    });
  }
  if (headers.length === 0) return [];

  // A block ends at the next table header of ANY kind.
  const allHeaders: number[] = [];
  const allRe = anyHeaderPattern();
  let hm: RegExpExecArray | null;
  while ((hm = allRe.exec(text)) !== null) allHeaders.push(hm.index);

  return headers.map((h) => {
    const next = allHeaders.find((idx) => idx > h.start);
    if (next === undefined) return { name: h.name, start: h.start, end: text.length };
    // Comment and blank lines immediately above the NEXT header document that
    // next table, not this one. Excluding them is what stops a removal from
    // eating the comment that belongs to the following server.
    return { name: h.name, start: h.start, end: trimTrailingMeta(text, h.headerEnd, next) };
  });
}

/** Walk `end` back over blank/comment lines that belong to the following table. */
function trimTrailingMeta(text: string, lowerBound: number, end: number): number {
  let e = end;
  while (e > lowerBound) {
    const prevLineStart = text.lastIndexOf('\n', e - 2) + 1;
    if (prevLineStart < lowerBound) break;
    const line = text.slice(prevLineStart, e - 1).replace(/\r$/, '').trim();
    if (line === '' || line.startsWith('#')) {
      e = prevLineStart;
      continue;
    }
    break;
  }
  return e;
}

export function findServerBlock(text: string, name: string): TableBlock | null {
  return findServerBlocks(text).find((b) => b.name === name) ?? null;
}

function tomlString(v: string): string {
  // TOML basic strings use the same escape set as JSON for everything we emit.
  return JSON.stringify(v);
}

function tomlStringArray(items: string[]): string {
  return `[${items.map(tomlString).join(', ')}]`;
}

function tomlInlineTable(rec: Record<string, string>): string {
  const parts = Object.keys(rec)
    .sort()
    .map((k) => `${tomlKey(k)} = ${tomlString(rec[k]!)}`);
  return `{ ${parts.join(', ')} }`;
}

export interface ToolGating {
  enabledTools?: string[];
  disabledTools?: string[];
}

/** Render one `[mcp_servers.<name>]` block. */
export function renderServerBlock(name: string, def: ServerDef, gating: ToolGating = {}): string {
  const lines: string[] = [`[${TABLE_PREFIX}.${tomlKey(name)}]`];
  if (def.transport === 'stdio') {
    lines.push(`command = ${tomlString(def.resolvedBinaryPath || def.command)}`);
    if (def.args.length > 0) lines.push(`args = ${tomlStringArray(def.args)}`);
    if (Object.keys(def.env).length > 0) lines.push(`env = ${tomlInlineTable(def.env)}`);
  } else {
    lines.push(`url = ${tomlString(def.url)}`);
    if (Object.keys(def.headers).length > 0) {
      lines.push(`headers = ${tomlInlineTable(def.headers)}`);
    }
  }
  if (gating.enabledTools && gating.enabledTools.length > 0) {
    lines.push(`enabled_tools = ${tomlStringArray(gating.enabledTools)}`);
  }
  if (gating.disabledTools && gating.disabledTools.length > 0) {
    lines.push(`disabled_tools = ${tomlStringArray(gating.disabledTools)}`);
  }
  return `${lines.join('\n')}\n`;
}

function detectEol(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function withEol(block: string, nl: string): string {
  return nl === '\n' ? block : block.replace(/\n/g, '\r\n');
}

/** Insert or replace a server table, preserving everything else verbatim. */
export function upsertServerBlock(
  text: string,
  name: string,
  def: ServerDef,
  gating: ToolGating = {},
): string {
  const nl = detectEol(text);
  const block = withEol(renderServerBlock(name, def, gating), nl);
  const existing = findServerBlock(text, name);

  if (existing) {
    // Keep any trailing blank lines that separated this block from the next.
    const tail = /(\r?\n[ \t]*)*$/.exec(text.slice(existing.start, existing.end))?.[0] ?? '';
    return text.slice(0, existing.start) + block.replace(/\r?\n$/, '') + tail + text.slice(existing.end);
  }

  const base = text.length === 0 ? '' : text.replace(/(\r?\n)*$/, '');
  const separator = base === '' ? '' : `${nl}${nl}`;
  return `${base}${separator}${block}`;
}

/** Remove a server table block. */
export function removeServerBlock(text: string, name: string): string {
  const block = findServerBlock(text, name);
  if (!block) return text;
  let start = block.start;
  // Swallow the blank line(s) that preceded the header, so repeated
  // add/remove cycles do not accumulate whitespace.
  const before = text.slice(0, start);
  const trimmedBefore = before.replace(/(\r?\n[ \t]*){2,}$/, (m) =>
    m.includes('\r\n') ? '\r\n' : '\n',
  );
  start = trimmedBefore.length;
  return trimmedBefore + text.slice(block.end);
}

/** Names of every MCP server defined in the document. */
export function serverNames(text: string): string[] {
  return findServerBlocks(text).map((b) => b.name);
}
