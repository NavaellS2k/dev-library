import type { OsContext } from '../os-context.js';
import { dataPaths } from '../paths.js';
import { renderInjection, resolveSkills } from '../router/resolve.js';
import type { ClientId } from '../types.js';
import { loadServed, pruneSessions, saveServed } from './session-store.js';

export interface HookPayload {
  hook_event_name?: string;
  hookEventName?: string;
  cwd?: string;
  prompt?: string;
  user_prompt?: string;
  session_id?: string;
  sessionId?: string;
  source?: string;
}

export interface HookOutput {
  hookSpecificOutput?: {
    hookEventName: string;
    additionalContext: string;
  };
}

/** Read all of stdin, giving up rather than hanging if nothing arrives. */
export function readStdin(
  stream: NodeJS.ReadableStream,
  timeoutMs = 2000,
): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(data);
    };
    const timer = setTimeout(finish, timeoutMs);
    if (typeof (timer as NodeJS.Timeout).unref === 'function') (timer as NodeJS.Timeout).unref();
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      data += chunk;
    });
    stream.on('end', finish);
    stream.on('error', finish);
    stream.on('close', finish);
  });
}

export function parsePayload(raw: string): HookPayload {
  if (raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as HookPayload;
  } catch {
    // A client that pipes something other than JSON still gets a valid,
    // empty response rather than a crash in the middle of its prompt.
  }
  return {};
}

export function eventName(payload: HookPayload): string {
  return payload.hook_event_name ?? payload.hookEventName ?? 'UserPromptSubmit';
}

export function taskHint(payload: HookPayload): string {
  return payload.prompt ?? payload.user_prompt ?? '';
}

export function sessionId(payload: HookPayload): string | null {
  return payload.session_id ?? payload.sessionId ?? null;
}

export interface RunHookOptions {
  ctx: OsContext;
  dataDir: string;
  clientId: ClientId | null;
  raw: string;
}

/**
 * Tier 1: inject the matched skills into the client's prompt before it runs.
 *
 * This path must never fail loudly. A hook that errors or writes junk to stdout
 * degrades the user's prompt, so every failure returns empty output and the
 * client proceeds as if dev-library were not installed.
 */
export async function runHook(opts: RunHookOptions): Promise<HookOutput> {
  const payload = parsePayload(opts.raw);
  const event = eventName(payload);
  const cwd = payload.cwd && payload.cwd !== '' ? payload.cwd : opts.ctx.cwd;
  const sid = sessionId(payload);

  try {
    const served = loadServed(opts.dataDir, sid);
    const result = await resolveSkills({
      ctx: { ...opts.ctx, cwd },
      dataDir: opts.dataDir,
      cwd,
      taskHint: taskHint(payload),
      clientId: opts.clientId,
      servedHashes: served,
    });

    for (const item of result.selection.inlined) served.add(item.scored.skill.contentHash);
    saveServed(opts.dataDir, sid, served);
    pruneSessions(opts.dataDir);

    const context = renderInjection(result);
    if (context.trim() === '') return {};

    return {
      hookSpecificOutput: {
        hookEventName: event,
        additionalContext: `<!-- injected by dev-library -->\n${context}`,
      },
    };
  } catch {
    return {};
  }
}

export function dataDirFor(ctx: OsContext, dataDir: string): string {
  return dataPaths(dataDir, ctx).root;
}
