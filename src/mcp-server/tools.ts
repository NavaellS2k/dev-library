/**
 * The entire MCP surface: two tools.
 *
 * dev-library deliberately does NOT proxy the user's other MCP servers. Doing
 * so would flatten every downstream tool schema into this server's tools/list
 * and defeat the native lazy tool loading that Claude Code and Cursor rely on,
 * which is the opposite of saving tokens. Other servers are managed through the
 * control panel; this server stays a thin router.
 *
 * Descriptions are terse on purpose: the combined schema has a hard budget of
 * 350 estimated tokens, enforced by a test.
 */

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

/** Cache hints for peers that honour them. */
const CACHE_META = { ttlMs: 60_000, cacheScope: 'session' } as const;

export const TOOLS: readonly McpTool[] = [
  {
    name: 'devlib_resolve',
    description:
      'Skills that apply to this task, from the local library. Call once per task, before starting.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Project directory' },
        task_hint: { type: 'string', description: 'One line: what the task is' },
        max_tokens: { type: 'integer', description: 'Token budget' },
      },
      required: ['cwd', 'task_hint'],
    },
    _meta: CACHE_META,
  },
  {
    name: 'devlib_read',
    description: 'Full text of named skills, or one bundled reference/script file.',
    inputSchema: {
      type: 'object',
      properties: {
        skill_ids: { type: 'array', items: { type: 'string' }, description: 'Skill ids' },
        resource_path: { type: 'string', description: 'Bundled file, e.g. references/api.md' },
      },
      required: ['skill_ids'],
    },
    _meta: CACHE_META,
  },
] as const;

/** Tool list in a stable order, so a cached prompt prefix stays valid. */
export function listTools(): McpTool[] {
  return [...TOOLS].sort((a, b) => a.name.localeCompare(b.name));
}

/** Exactly what goes on the wire for tools/list, for schema size measurement. */
export function toolsListPayload(): { tools: McpTool[] } {
  return { tools: listTools() };
}
