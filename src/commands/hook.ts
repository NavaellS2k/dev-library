import { readStdin, runHook } from '../hook/run.js';
import type { Runtime } from '../runtime.js';
import type { ClientId } from '../types.js';

/**
 * Hidden command: the lifecycle hook runner.
 *
 * Reads a hook payload on stdin and writes the injection on stdout. It must
 * never fail loudly: a hook that errors degrades the user's prompt, so every
 * failure path produces valid empty output instead.
 */
export async function runHookCommand(rt: Runtime, clientId: ClientId | null): Promise<number> {
  try {
    const raw = await readStdin(process.stdin);
    const output = await runHook({ ctx: rt.ctx, dataDir: rt.dataDir, clientId, raw });
    process.stdout.write(JSON.stringify(output));
  } catch {
    process.stdout.write('{}');
  }
  return 0;
}
