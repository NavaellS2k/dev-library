import { parse as parseToml } from 'smol-toml';
import { atomicWrite, readText } from '../fsx.js';
import {
  removeServerBlock,
  serverNames,
  upsertServerBlock,
} from '../toml-edit.js';
import type { ServerDef } from '../types.js';
import { asStringArray, parseServerEntry, type ClientAdapter, type ReadResult } from './types.js';

/**
 * OpenAI Codex CLI stores MCP servers as TOML tables in ~/.codex/config.toml.
 *
 * Reads go through smol-toml for correctness; writes are text splices so the
 * user's comments, key order and formatting survive (see src/toml-edit.ts).
 */
export function createCodexAdapter(): ClientAdapter {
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
    const servers: Record<string, ServerDef> = {};
    const rawShapes: Record<string, Record<string, unknown>> = {};
    const disabledTools: Record<string, string[]> = {};
    let parseError: string | null = null;

    try {
      const doc = parseToml(raw) as Record<string, unknown>;
      const table = doc['mcp_servers'];
      if (table && typeof table === 'object' && !Array.isArray(table)) {
        for (const [id, entry] of Object.entries(table as Record<string, unknown>)) {
          const def = parseServerEntry(entry);
          if (!def) continue;
          servers[id] = def;
          rawShapes[id] = entry as Record<string, unknown>;
          const dt = asStringArray((entry as Record<string, unknown>)['disabled_tools']);
          if (dt.length > 0) disabledTools[id] = dt;
        }
      }
    } catch (err) {
      parseError = (err as Error).message;
      // Fall back to the text scanner so a malformed file still reports which
      // servers exist rather than appearing empty.
      for (const name of serverNames(raw)) {
        if (!servers[name]) {
          servers[name] = { transport: 'stdio', command: '', args: [], env: {} };
        }
      }
    }

    return { path: file, exists: true, servers, rawShapes, disabledTools, parseError };
  };

  return {
    id: 'codex',
    label: 'OpenAI Codex CLI',
    format: 'toml',
    rootKey: 'mcp_servers',
    toolCap: null,
    toolCapKind: null,
    hooksCapable: false,
    nativeLazyTools: false,
    supportsDisabledTools: true,
    requiresRestart: true,
    canWriteMcp: true,
    read,
    upsert(file, id, def) {
      const current = readText(file) ?? '';
      const existing = read(file);
      const gating = existing.disabledTools[id];
      const next = upsertServerBlock(
        current,
        id,
        def,
        gating ? { disabledTools: gating } : {},
      );
      if (next !== current) atomicWrite(file, next);
    },
    remove(file, id) {
      const current = readText(file);
      if (current === null) return;
      const next = removeServerBlock(current, id);
      if (next !== current) atomicWrite(file, next);
    },
    setDisabledTools(file, id, tools) {
      const current = readText(file);
      if (current === null) return;
      const existing = read(file);
      const def = existing.servers[id];
      if (!def) return;
      const next = upsertServerBlock(current, id, def, { disabledTools: tools });
      if (next !== current) atomicWrite(file, next);
    },
  };
}
