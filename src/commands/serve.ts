import { runStdioServer } from '../mcp-server/serve.js';
import type { Runtime } from '../runtime.js';
import type { ClientId } from '../types.js';

/**
 * Hidden command: the 2-tool stdio MCP server.
 *
 * Invoked by AI clients, never by a person, which is why it is omitted from
 * `devlib --help`. Nothing but JSON-RPC may touch stdout here.
 */
export async function runServe(rt: Runtime, clientId: ClientId | null): Promise<number> {
  await runStdioServer({ ctx: rt.ctx, dataDir: rt.dataDir, clientId });
  return 0;
}
