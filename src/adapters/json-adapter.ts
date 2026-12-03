import { atomicWrite, readText } from '../fsx.js';
import {
  objectAtPath,
  removeJsonMember,
  tryParseJsonc,
  upsertJsonMember,
} from '../jsonc.js';
import type { ClientId, RootKey, ServerDef } from '../types.js';
import { asStringArray, parseServerEntry, type ClientAdapter, type ReadResult } from './types.js';

export type Serializer = (
  def: ServerDef,
  rawShape: Record<string, unknown> | null,
) => Record<string, unknown>;

export interface JsonAdapterSpec {
  id: ClientId;
  label: string;
  rootKey: RootKey;
  /** Key path from the document root down to the server map. */
  pathKeys: string[];
  toolCap?: number | null;
  toolCapKind?: 'hard' | 'soft' | null;
  hooksCapable?: boolean;
  nativeLazyTools?: boolean;
  supportsDisabledTools?: boolean;
  requiresRestart?: boolean;
  canWriteMcp?: boolean;
  serialize?: Serializer;
}

/**
 * Serialise a definition for a client.
 *
 * When we have the original object (because we harvested it from a config
 * before toggling it off), we write that back verbatim. Reconstructing it from
 * our normalised form would quietly drop fields we do not model.
 */
export const defaultSerialize: Serializer = (def, rawShape) => {
  if (rawShape) return rawShape;
  if (def.transport === 'stdio') {
    const out: Record<string, unknown> = { command: def.resolvedBinaryPath || def.command };
    if (def.args.length > 0) out['args'] = def.args;
    if (Object.keys(def.env).length > 0) out['env'] = def.env;
    return out;
  }
  const out: Record<string, unknown> = { type: 'http', url: def.url };
  if (Object.keys(def.headers).length > 0) out['headers'] = def.headers;
  return out;
};

/** VS Code tags every entry with its transport and requires it for HTTP. */
export const vscodeSerialize: Serializer = (def, rawShape) => {
  if (rawShape) {
    const copy = { ...rawShape };
    if (def.transport === 'http' && typeof copy['type'] !== 'string') copy['type'] = 'http';
    return copy;
  }
  if (def.transport === 'stdio') {
    const out: Record<string, unknown> = {
      type: 'stdio',
      command: def.resolvedBinaryPath || def.command,
    };
    if (def.args.length > 0) out['args'] = def.args;
    if (Object.keys(def.env).length > 0) out['env'] = def.env;
    return out;
  }
  const out: Record<string, unknown> = { type: 'http', url: def.url };
  if (Object.keys(def.headers).length > 0) out['headers'] = def.headers;
  return out;
};

/** Zed's current schema marks user-supplied servers with source: "custom". */
export const zedSerialize: Serializer = (def, rawShape) => {
  if (rawShape) return rawShape;
  if (def.transport === 'stdio') {
    const out: Record<string, unknown> = {
      source: 'custom',
      command: def.resolvedBinaryPath || def.command,
      args: def.args,
    };
    if (Object.keys(def.env).length > 0) out['env'] = def.env;
    return out;
  }
  const out: Record<string, unknown> = { source: 'custom', url: def.url };
  if (Object.keys(def.headers).length > 0) out['headers'] = def.headers;
  return out;
};

export function createJsonAdapter(spec: JsonAdapterSpec): ClientAdapter {
  const serialize = spec.serialize ?? defaultSerialize;
  const canWriteMcp = spec.canWriteMcp ?? true;

  const read = (file: string): ReadResult => {
    const raw = readText(file);
    if (raw === null) {
      return {
        path: file,
        exists: false,
        servers: {},
        rawShapes: {},
        disabledTools: {},
        parseError: null,
      };
    }
    const parsed = tryParseJsonc<unknown>(raw);
    if (!parsed.ok) {
      return {
        path: file,
        exists: true,
        servers: {},
        rawShapes: {},
        disabledTools: {},
        parseError: parsed.error,
      };
    }
    let node: unknown = parsed.value;
    for (const key of spec.pathKeys) {
      if (!node || typeof node !== 'object' || Array.isArray(node)) {
        node = undefined;
        break;
      }
      node = (node as Record<string, unknown>)[key];
    }
    const servers: Record<string, ServerDef> = {};
    const rawShapes: Record<string, Record<string, unknown>> = {};
    const disabledTools: Record<string, string[]> = {};
    if (node && typeof node === 'object' && !Array.isArray(node)) {
      for (const [id, entry] of Object.entries(node as Record<string, unknown>)) {
        const def = parseServerEntry(entry);
        if (!def) continue;
        servers[id] = def;
        rawShapes[id] = entry as Record<string, unknown>;
        const dt = (entry as Record<string, unknown>)['disabledTools'];
        const list = asStringArray(dt);
        if (list.length > 0) disabledTools[id] = list;
      }
    }
    return { path: file, exists: true, servers, rawShapes, disabledTools, parseError: null };
  };

  const assertWritable = (): void => {
    if (!canWriteMcp) {
      throw new Error(
        `${spec.label}: dev-library does not patch this client's MCP config (detection and rule-file bridging only).`,
      );
    }
  };

  return {
    id: spec.id,
    label: spec.label,
    format: 'json',
    rootKey: spec.rootKey,
    toolCap: spec.toolCap ?? null,
    toolCapKind: spec.toolCapKind ?? null,
    hooksCapable: spec.hooksCapable ?? false,
    nativeLazyTools: spec.nativeLazyTools ?? false,
    supportsDisabledTools: spec.supportsDisabledTools ?? false,
    requiresRestart: spec.requiresRestart ?? false,
    canWriteMcp,
    read,
    upsert(file, id, def, rawShape = null) {
      assertWritable();
      const current = readText(file) ?? '';
      const next = upsertJsonMember(current, spec.pathKeys, id, serialize(def, rawShape));
      if (next !== current) atomicWrite(file, next);
    },
    remove(file, id) {
      assertWritable();
      const current = readText(file);
      if (current === null) return;
      const next = removeJsonMember(current, spec.pathKeys, id);
      if (next !== current) atomicWrite(file, next);
    },
    setDisabledTools(file, id, tools) {
      assertWritable();
      if (!(spec.supportsDisabledTools ?? false)) return;
      const current = readText(file);
      if (current === null) return;
      const span = objectAtPath(current, [...spec.pathKeys, id]);
      if (!span) return;
      const existing = read(file);
      const shape = { ...(existing.rawShapes[id] ?? {}) };
      if (tools.length > 0) shape['disabledTools'] = tools;
      else delete shape['disabledTools'];
      const next = upsertJsonMember(current, spec.pathKeys, id, shape);
      if (next !== current) atomicWrite(file, next);
    },
  };
}
