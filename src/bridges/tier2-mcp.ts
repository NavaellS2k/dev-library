import type { ClientAdapter } from '../adapters/types.js';
import type { ServerDef } from '../types.js';
import { SERVER_ID, type SelfPaths } from './self.js';

/**
 * The server definition dev-library registers for itself.
 *
 * Always stdio, always absolute paths. `resolvedBinaryPath` carries the node
 * binary so adapters that prefer it (all of them) write something a GUI client
 * can actually spawn.
 */
export function selfServerDef(self: SelfPaths): ServerDef {
  return {
    transport: 'stdio',
    command: self.nodePath,
    args: [self.cliPath, 'serve'],
    env: {},
    resolvedBinaryPath: self.nodePath,
  };
}

export type McpAction = 'installed' | 'updated' | 'unchanged' | 'unsupported';

export interface McpResult {
  file: string;
  action: McpAction;
}

function sameDef(a: ServerDef | undefined, b: ServerDef): boolean {
  if (!a || a.transport !== b.transport) return false;
  if (a.transport === 'stdio' && b.transport === 'stdio') {
    return (
      (a.resolvedBinaryPath || a.command) === (b.resolvedBinaryPath || b.command) &&
      a.args.join('\u0000') === b.args.join('\u0000')
    );
  }
  return false;
}

/**
 * Tier 2: register dev-library as a 2-tool MCP server in one client config.
 *
 * Idempotent: an identical existing entry is left alone so the file's mtime
 * does not churn and clients do not needlessly reload.
 */
export function installMcp(
  adapter: ClientAdapter,
  file: string,
  self: SelfPaths,
): McpResult {
  if (!adapter.canWriteMcp) return { file, action: 'unsupported' };
  const def = selfServerDef(self);
  const before = adapter.read(file);
  if (sameDef(before.servers[SERVER_ID], def)) return { file, action: 'unchanged' };
  adapter.upsert(file, SERVER_ID, def);
  return { file, action: before.servers[SERVER_ID] ? 'updated' : 'installed' };
}

export function removeMcp(adapter: ClientAdapter, file: string): McpAction {
  if (!adapter.canWriteMcp) return 'unsupported';
  const before = adapter.read(file);
  if (!before.servers[SERVER_ID]) return 'unchanged';
  adapter.remove(file, SERVER_ID);
  return 'updated';
}

export function mcpInstalled(adapter: ClientAdapter, file: string): boolean {
  return Boolean(adapter.read(file).servers[SERVER_ID]);
}
