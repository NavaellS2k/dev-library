import type {
  ClientId,
  ConfigFormat,
  RootKey,
  ServerDef,
} from '../types.js';

export interface ReadResult {
  path: string;
  exists: boolean;
  servers: Record<string, ServerDef>;
  /** Original per-server objects, for byte-faithful re-injection. */
  rawShapes: Record<string, Record<string, unknown>>;
  /** Per-server disabled tool lists, where the client supports them. */
  disabledTools: Record<string, string[]>;
  parseError: string | null;
}

export interface ClientAdapter {
  id: ClientId;
  label: string;
  format: ConfigFormat;
  rootKey: RootKey;
  /** Ceiling on simultaneously exposed tools, where the client has one. */
  toolCap: number | null;
  toolCapKind: 'hard' | 'soft' | null;
  /** Client can run dev-library as a lifecycle hook (Tier 1). */
  hooksCapable: boolean;
  /** Client lazily loads tool schemas (native Tool Search), so proxying hurts. */
  nativeLazyTools: boolean;
  supportsDisabledTools: boolean;
  /** Config changes need an app restart to take effect. */
  requiresRestart: boolean;
  /**
   * Whether dev-library writes MCP entries into this client's config.
   *
   * False for clients whose MCP config shape is not stable enough to patch
   * safely; those get detection, harvesting and the Tier-3 rule block only.
   */
  canWriteMcp: boolean;
  read(file: string): ReadResult;
  /** Upsert one server. Caller is responsible for backing the file up first. */
  upsert(file: string, id: string, def: ServerDef, rawShape?: Record<string, unknown> | null): void;
  /** Remove one server, leaving the rest of the file untouched. */
  remove(file: string, id: string): void;
  /** Replace a server's disabled-tool list, when supported. */
  setDisabledTools?(file: string, id: string, tools: string[]): void;
}

export const CLIENT_LABELS: Record<ClientId, string> = {
  'claude-code': 'Claude Code',
  'claude-desktop': 'Claude Desktop',
  cursor: 'Cursor',
  vscode: 'VS Code / GitHub Copilot',
  windsurf: 'Windsurf / Devin Desktop',
  gemini: 'Gemini CLI / Antigravity',
  codex: 'OpenAI Codex CLI',
  zed: 'Zed',
  cline: 'Cline',
  roo: 'Roo Code',
  opencode: 'OpenCode',
  continue: 'Continue',
  aider: 'Aider',
};

/** Normalise one raw config entry into a transport-tagged definition. */
export function parseServerEntry(raw: unknown): ServerDef | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const url = obj['url'];
  if (typeof url === 'string' && url.trim() !== '') {
    return {
      transport: 'http',
      url,
      headers: asStringRecord(obj['headers']),
    };
  }

  const command = obj['command'];
  if (typeof command === 'string' && command.trim() !== '') {
    return {
      transport: 'stdio',
      command,
      args: asStringArray(obj['args']),
      env: asStringRecord(obj['env']),
    };
  }

  // Zed's older shape nests the invocation under `command`.
  if (command && typeof command === 'object' && !Array.isArray(command)) {
    const inner = command as Record<string, unknown>;
    const pathLike = inner['path'] ?? inner['command'];
    if (typeof pathLike === 'string' && pathLike.trim() !== '') {
      return {
        transport: 'stdio',
        command: pathLike,
        args: asStringArray(inner['args']),
        env: asStringRecord(inner['env']),
      };
    }
  }

  return null;
}

export function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === 'string');
}

export function asStringRecord(v: unknown): Record<string, string> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === 'string') out[k] = val;
    else if (typeof val === 'number' || typeof val === 'boolean') out[k] = String(val);
  }
  return out;
}
