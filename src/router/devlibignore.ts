import path from 'node:path';
import { readText } from '../fsx.js';
import type { SkillRecord } from '../types.js';
import { matchGlob } from './glob.js';

export interface IgnoreRule {
  kind: 'skill' | 'tag' | 'mcp' | 'glob';
  value: string;
  negated: boolean;
}

export interface IgnoreRules {
  file: string | null;
  rules: IgnoreRule[];
}

export const EMPTY_IGNORE: IgnoreRules = { file: null, rules: [] };

const GLOB_CHARS = /[*?[\]{}]/;

/**
 * Parse a `.devlibignore`.
 *
 * Grammar, one rule per line:
 *   skill-id            exclude a skill by id
 *   skill:<id>          same, explicit
 *   tag:<name>          exclude any skill carrying that stack tag or keyword
 *   mcp:<id>            exclude an MCP server from being bridged
 *   some/glob/**        exclude skills whose file path matches
 *   !rule               re-include something an earlier rule excluded
 *   # comment
 */
export function parseIgnore(text: string, file: string | null = null): IgnoreRules {
  const rules: IgnoreRule[] = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;

    const negated = line.startsWith('!');
    const body = (negated ? line.slice(1) : line).trim();
    if (body === '') continue;

    const colon = body.indexOf(':');
    const prefix = colon === -1 ? '' : body.slice(0, colon).toLowerCase();
    const rest = colon === -1 ? body : body.slice(colon + 1).trim();

    if (prefix === 'tag') {
      rules.push({ kind: 'tag', value: rest.toLowerCase(), negated });
    } else if (prefix === 'mcp') {
      rules.push({ kind: 'mcp', value: rest, negated });
    } else if (prefix === 'skill') {
      rules.push({ kind: 'skill', value: rest, negated });
    } else if (GLOB_CHARS.test(body) || body.includes('/')) {
      rules.push({ kind: 'glob', value: body, negated });
    } else {
      rules.push({ kind: 'skill', value: body, negated });
    }
  }
  return { file, rules };
}

export function loadIgnore(workspaceRoot: string | null): IgnoreRules {
  if (!workspaceRoot) return EMPTY_IGNORE;
  const file = path.join(workspaceRoot, '.devlibignore');
  const text = readText(file);
  if (text === null) return EMPTY_IGNORE;
  return parseIgnore(text, file);
}

/** Tags a skill is considered to carry, for `tag:` rules. */
export function skillTags(skill: SkillRecord): string[] {
  return [
    ...(skill.match.stack ?? []),
    ...(skill.match.keywords ?? []),
    skill.source,
    skill.scope,
    skill.mode,
  ].map((t) => t.toLowerCase());
}

/**
 * Last matching rule wins, so a `!` line placed after a broad exclusion can
 * re-include a single skill.
 */
export function isSkillIgnored(ignore: IgnoreRules, skill: SkillRecord): boolean {
  let ignored = false;
  const tags = skillTags(skill);
  const relPath = skill.workspaceRoot
    ? path.relative(skill.workspaceRoot, skill.path).replace(/\\/g, '/')
    : skill.path.replace(/\\/g, '/');

  for (const rule of ignore.rules) {
    let hit = false;
    if (rule.kind === 'skill') hit = rule.value === skill.id;
    else if (rule.kind === 'tag') hit = tags.includes(rule.value);
    else if (rule.kind === 'glob') {
      hit = matchGlob(rule.value, relPath) || matchGlob(rule.value, skill.path);
    }
    if (hit) ignored = !rule.negated;
  }
  return ignored;
}

export function isMcpIgnored(ignore: IgnoreRules, mcpId: string): boolean {
  let ignored = false;
  for (const rule of ignore.rules) {
    if (rule.kind !== 'mcp') continue;
    if (rule.value === mcpId || matchGlob(rule.value, mcpId)) ignored = !rule.negated;
  }
  return ignored;
}
