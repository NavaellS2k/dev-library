import path from 'node:path';
import { atomicWrite, readJson, readText } from '../fsx.js';
import { minifySkillBody } from '../harvester/minify.js';
import type { OsContext } from '../os-context.js';
import { envGet } from '../os-context.js';
import type { McpRegistry, ServerDef, SkillRecord } from '../types.js';
import { VERSION } from '../version.js';
import { resolveBinary } from './binaries.js';
import { isSensitiveKey } from './mask.js';
import type { PresetStore } from './presets.js';
import { canonicalVariant, listEntries } from './registry.js';

export const PACK_FILENAME = '.devlib-pack.json';

export interface PackSkill {
  id: string;
  name: string;
  summary: string;
  mode: SkillRecord['mode'];
  priority: number;
  match: SkillRecord['match'];
  /** Relative path inside the skills store, so imports land in the same shape. */
  relativePath: string;
  body: string;
}

export interface PackServer {
  id: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /** Per-client enablement, so a pack restores the same layout. */
  enabled: string[];
  disabledTools: Record<string, string[]>;
}

export interface Pack {
  schema_version: 1;
  exportedAt: string;
  generator: string;
  sourcePlatform: string;
  presets: PresetStore['custom'];
  skills: PackSkill[];
  servers: PackServer[];
  /** Environment variable names the importer must supply. */
  placeholders: string[];
  /** Things deliberately left out, with the reason. */
  skipped: { kind: 'skill' | 'server'; id: string; reason: string }[];
}

const PLACEHOLDER = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

/** Secret-looking values, independent of the key name. */
const SECRET_VALUE =
  /^(?:gh[pousr]_[A-Za-z0-9]{20,}|sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{10,}|AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\..+)$/;

export function placeholderName(key: string): string {
  const slug = key
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
  return slug === '' ? 'SECRET' : slug;
}

/**
 * Replace secret values with `${VAR}` placeholders.
 *
 * A pack is meant to be committed, shared between machines and moved across a
 * dual-boot partition, so raw secrets must never reach the file. Values that
 * are already placeholders are passed through so a round trip is stable.
 */
export function stripSecrets(
  record: Record<string, string>,
): { sanitised: Record<string, string>; placeholders: string[] } {
  const sanitised: Record<string, string> = {};
  const placeholders: string[] = [];
  for (const key of Object.keys(record).sort()) {
    const value = record[key]!;
    if (PLACEHOLDER.test(value)) {
      sanitised[key] = value;
      placeholders.push(PLACEHOLDER.exec(value)![1]!);
      continue;
    }
    if (isSensitiveKey(key) || SECRET_VALUE.test(value) || /^(bearer|basic|token)\s/i.test(value)) {
      const name = placeholderName(key);
      sanitised[key] = `\${${name}}`;
      placeholders.push(name);
      continue;
    }
    sanitised[key] = value;
  }
  return { sanitised, placeholders: [...new Set(placeholders)].sort() };
}

export interface ExportOptions {
  registry: McpRegistry;
  presets: PresetStore;
  skills: SkillRecord[];
  /** Only skills stored under this directory are treated as the user's own. */
  skillsRoot: string;
  platform: string;
}

export function buildPack(opts: ExportOptions): Pack {
  const placeholders: string[] = [];
  const skipped: Pack['skipped'] = [];
  const servers: PackServer[] = [];

  for (const entry of listEntries(opts.registry)) {
    const variant = canonicalVariant(entry);
    if (!variant) {
      skipped.push({ kind: 'server', id: entry.id, reason: 'no definition on record' });
      continue;
    }
    const def = variant.def;
    const enabled = Object.keys(entry.enabled)
      .filter((c) => entry.enabled[c as keyof typeof entry.enabled])
      .sort();

    if (def.transport === 'stdio') {
      const env = stripSecrets(def.env);
      placeholders.push(...env.placeholders);
      servers.push({
        id: entry.id,
        transport: 'stdio',
        command: def.command,
        args: [...def.args],
        env: env.sanitised,
        enabled,
        disabledTools: sortedRecord(entry.disabledTools),
      });
    } else {
      const headers = stripSecrets(def.headers);
      placeholders.push(...headers.placeholders);
      servers.push({
        id: entry.id,
        transport: 'http',
        url: def.url,
        headers: headers.sanitised,
        enabled,
        disabledTools: sortedRecord(entry.disabledTools),
      });
    }
  }

  const skills: PackSkill[] = [];
  for (const skill of opts.skills) {
    if (!skill.path.startsWith(opts.skillsRoot)) continue; // only the user's own store
    // A skill with a confirmed hardcoded secret is not mangled and not
    // exported: silently redacting someone's file would be worse than saying
    // plainly that it was left out.
    const hasSecret = skill.audit.some((f) => f.severity === 'critical' && f.rule.startsWith('secret.'));
    if (hasSecret) {
      skipped.push({ kind: 'skill', id: skill.id, reason: 'contains a hardcoded secret' });
      continue;
    }
    const raw = readText(skill.path);
    if (raw === null) {
      skipped.push({ kind: 'skill', id: skill.id, reason: 'file unreadable' });
      continue;
    }
    skills.push({
      id: skill.id,
      name: skill.name,
      summary: skill.summary,
      mode: skill.mode,
      priority: skill.priority,
      match: skill.match,
      relativePath: path.relative(opts.skillsRoot, skill.path).replace(/\\/g, '/'),
      body: minifySkillBody(raw),
    });
  }

  return {
    schema_version: 1,
    exportedAt: new Date().toISOString(),
    generator: `dev-library ${VERSION}`,
    sourcePlatform: opts.platform,
    presets: opts.presets.custom,
    skills: skills.sort((a, b) => a.id.localeCompare(b.id)),
    servers: servers.sort((a, b) => a.id.localeCompare(b.id)),
    placeholders: [...new Set(placeholders)].sort(),
    skipped: skipped.sort((a, b) => a.id.localeCompare(b.id)),
  };
}

function sortedRecord(rec: Record<string, string[]>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const key of Object.keys(rec).sort()) out[key] = [...(rec[key] ?? [])].sort();
  return out;
}

export function writePack(file: string, pack: Pack): void {
  atomicWrite(file, `${JSON.stringify(pack, null, 2)}\n`);
}

export function readPack(file: string): Pack | null {
  const raw = readJson<Pack | null>(file, null);
  if (!raw || raw.schema_version !== 1 || !Array.isArray(raw.servers)) return null;
  return {
    ...raw,
    skills: Array.isArray(raw.skills) ? raw.skills : [],
    placeholders: Array.isArray(raw.placeholders) ? raw.placeholders : [],
    skipped: Array.isArray(raw.skipped) ? raw.skipped : [],
    presets: raw.presets ?? {},
  };
}

export interface ImportedServer {
  id: string;
  def: ServerDef;
  enabled: string[];
  disabledTools: Record<string, string[]>;
  /** Placeholders we could not fill from the local environment. */
  needsInput: string[];
  /** Binary path re-resolved for this machine. */
  resolvedBinaryPath: string | null;
  binaryStatus: string;
}

export interface ImportPlan {
  servers: ImportedServer[];
  skills: PackSkill[];
  presets: PresetStore['custom'];
  /** Every placeholder still unfilled, across all servers. */
  needsInput: string[];
  sourcePlatform: string;
}

/**
 * Turn a pack into something applicable on this machine.
 *
 * Placeholders are filled from the local environment where possible and
 * otherwise reported for a one-time fill-in. Binary paths are always
 * re-resolved: an absolute node path from a macOS machine is meaningless on
 * Windows, so carrying it over unchanged would import a broken config.
 */
export function planImport(pack: Pack, ctx: OsContext): ImportPlan {
  const servers: ImportedServer[] = [];
  const allNeeded: string[] = [];

  for (const server of pack.servers) {
    const needsInput: string[] = [];
    const fill = (record: Record<string, string>): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const key of Object.keys(record).sort()) {
        const value = record[key]!;
        const match = PLACEHOLDER.exec(value);
        if (!match) {
          out[key] = value;
          continue;
        }
        const name = match[1]!;
        const local = envGet(ctx, name);
        if (local !== undefined && local !== '') {
          out[key] = local;
        } else {
          out[key] = value; // leave the placeholder visible for the user to fill
          needsInput.push(name);
        }
      }
      return out;
    };

    if (server.transport === 'stdio') {
      const command = server.command ?? '';
      const resolution = resolveBinary(command, ctx);
      servers.push({
        id: server.id,
        def: {
          transport: 'stdio',
          command: resolution.resolvedPath ?? command,
          args: [...(server.args ?? [])],
          env: fill(server.env ?? {}),
          resolvedBinaryPath: resolution.resolvedPath,
        },
        enabled: [...server.enabled].sort(),
        disabledTools: server.disabledTools ?? {},
        needsInput: [...new Set(needsInput)].sort(),
        resolvedBinaryPath: resolution.resolvedPath,
        binaryStatus: resolution.status,
      });
    } else {
      servers.push({
        id: server.id,
        def: { transport: 'http', url: server.url ?? '', headers: fill(server.headers ?? {}) },
        enabled: [...server.enabled].sort(),
        disabledTools: server.disabledTools ?? {},
        needsInput: [...new Set(needsInput)].sort(),
        resolvedBinaryPath: null,
        binaryStatus: 'n/a',
      });
    }
    allNeeded.push(...needsInput);
  }

  return {
    servers: servers.sort((a, b) => a.id.localeCompare(b.id)),
    skills: [...pack.skills].sort((a, b) => a.id.localeCompare(b.id)),
    presets: pack.presets ?? {},
    needsInput: [...new Set(allNeeded)].sort(),
    sourcePlatform: pack.sourcePlatform ?? 'unknown',
  };
}

/** Write imported skills into the local skills store. */
export function applyImportedSkills(plan: ImportPlan, skillsRoot: string): string[] {
  const written: string[] = [];
  for (const skill of plan.skills) {
    const safeRel = skill.relativePath
      .replace(/\\/g, '/')
      .split('/')
      .filter((seg) => seg !== '' && seg !== '.' && seg !== '..')
      .join('/');
    const target = path.join(skillsRoot, safeRel === '' ? `${skill.id}.md` : safeRel);
    const frontmatter = [
      '---',
      `schema_version: 1`,
      `id: ${skill.id}`,
      `name: ${skill.name}`,
      `summary: ${JSON.stringify(skill.summary)}`,
      `mode: ${skill.mode}`,
      `priority: ${skill.priority}`,
      ...(Object.keys(skill.match).length > 0
        ? [`match: ${JSON.stringify(skill.match)}`]
        : []),
      '---',
      '',
    ].join('\n');
    atomicWrite(target, `${frontmatter}${skill.body}\n`);
    written.push(target);
  }
  return written.sort();
}
