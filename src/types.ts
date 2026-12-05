/** Shared domain types for dev-library. */

export type ClientId =
  | 'claude-code'
  | 'claude-desktop'
  | 'cursor'
  | 'vscode'
  | 'windsurf'
  | 'gemini'
  | 'codex'
  | 'zed'
  | 'cline'
  | 'roo'
  | 'opencode'
  | 'continue'
  | 'aider';

export const ALL_CLIENT_IDS: readonly ClientId[] = [
  'aider',
  'claude-code',
  'claude-desktop',
  'cline',
  'codex',
  'continue',
  'cursor',
  'gemini',
  'opencode',
  'roo',
  'vscode',
  'windsurf',
  'zed',
] as const;

/** Root key a client uses to hold its MCP server map. */
export type RootKey = 'mcpServers' | 'servers' | 'context_servers' | 'mcp_servers';

export type ConfigFormat = 'json' | 'toml' | 'yaml';

// --- MCP server definitions -------------------------------------------------

export interface StdioServerDef {
  transport: 'stdio';
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Absolute path the command resolved to on disk, when known. */
  resolvedBinaryPath?: string | null;
}

export interface HttpServerDef {
  transport: 'http';
  url: string;
  headers: Record<string, string>;
}

export type ServerDef = StdioServerDef | HttpServerDef;

export type BinaryStatus = 'ok' | 'missing' | 'relative-warning' | 'n/a';

export interface RegistryVariant {
  def: ServerDef;
  /**
   * The exact object as it appeared in the client's config.
   *
   * Kept so that toggling a server back ON restores byte-for-byte what the user
   * originally had, rather than our best guess at that client's dialect.
   */
  rawShape: Record<string, unknown> | null;
  /** Config file paths this exact definition was harvested from. */
  sources: string[];
  /** SHA-256 of the canonicalised definition. */
  hash: string;
}

export interface CachedTool {
  name: string;
  estimatedTokens: number;
}

export interface RegistryEntry {
  id: string;
  /** Index into variants[] chosen as canonical. */
  canonicalVariant: number;
  variants: RegistryVariant[];
  enabled: Partial<Record<ClientId, boolean>>;
  disabledTools: Partial<Record<ClientId, string[]>>;
  tools: CachedTool[];
  toolCount: number;
  estimatedSchemaTokens: number;
  protocolVersion: string | null;
  binaryStatus: BinaryStatus;
  lastHealthCheck: string | null;
  lastHealthOk: boolean | null;
  lastHealthError: string | null;
}

export interface McpRegistry {
  schema_version: 1;
  updatedAt: string;
  entries: Record<string, RegistryEntry>;
}

// --- Skills -----------------------------------------------------------------

export type SkillMode = 'auto' | 'always' | 'manual';
export type SkillSource = 'skill-md' | 'yaml-v1' | 'agents-md';
export type SkillScope = 'global' | 'workspace';

export interface SkillMatch {
  stack?: string[];
  files?: string[];
  globs?: string[];
  keywords?: string[];
  exclude_stack?: string[];
  exclude_keywords?: string[];
  min_score?: number;
}

export interface SkillMeta {
  schema_version: number;
  id: string;
  name: string;
  summary: string;
  mode: SkillMode;
  priority: number;
  max_tokens?: number;
  match: SkillMatch;
  /** Allowed clients; undefined or ['*'] means every client. */
  clients?: string[];
  conflicts_with?: string[];
  dependencies?: string[];
}

export type AuditSeverity = 'info' | 'warn' | 'critical';

export interface AuditFinding {
  severity: AuditSeverity;
  rule: string;
  message: string;
  file?: string;
  line?: number;
}

export interface SkillRecord extends SkillMeta {
  source: SkillSource;
  /** Absolute path of the markdown body. */
  path: string;
  /** Skill folder, for SKILL.md 3-level bundles. */
  dir: string | null;
  contentHash: string;
  estimatedTokens: number;
  bodyLines: number;
  /** Level-3 bundled files, relative to dir. Lazy-loaded, never inlined. */
  resources: string[];
  scope: SkillScope;
  workspaceRoot: string | null;
  warnings: string[];
  audit: AuditFinding[];
  /** True when scope is workspace and the workspace is not trusted. */
  quarantined: boolean;
}

// --- Index ------------------------------------------------------------------

export interface Fingerprint {
  path: string;
  /** Nanosecond mtime as a decimal string; '' when the path is missing. */
  mtimeNs: string;
  size: number;
}

export interface SkillIndex {
  schema_version: 2;
  builtAt: string;
  /** mtime fingerprints of every scanned dir and file, for staleness checks. */
  fingerprints: Fingerprint[];
  skills: SkillRecord[];
}

// --- Telemetry --------------------------------------------------------------

export interface Telemetry {
  schema_version: 1;
  totalIndexedTokens: number;
  injectedTokens: number;
  savedTokens: number;
  savingsPercent: number;
  invocations: number;
  updatedAt: string | null;
}

// --- Detection --------------------------------------------------------------

export interface DetectedConfig {
  path: string;
  exists: boolean;
}

export interface DetectedClient {
  id: ClientId;
  label: string;
  detected: boolean;
  /** Config files that exist on disk. */
  configs: string[];
  /** Config files searched, whether or not present. */
  candidates: string[];
  format: ConfigFormat;
  rootKey: RootKey;
  /** Hard or soft ceiling on exposed tools, when the client has one. */
  toolCap: number | null;
  toolCapKind: 'hard' | 'soft' | null;
  hooksCapable: boolean;
  /** Native lazy tool loading (Tool Search) support. */
  nativeLazyTools: boolean;
  supportsDisabledTools: boolean;
  /** Rule file used for the Tier-3 fallback block. */
  ruleFiles: string[];
  skillDirs: string[];
  requiresRestart: boolean;
  /** Settings file holding lifecycle hook registrations, when supported. */
  hookConfig: string | null;
  /** Whether dev-library patches this client's MCP config at all. */
  canWriteMcp: boolean;
}
