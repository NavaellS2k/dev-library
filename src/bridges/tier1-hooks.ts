import { atomicWrite, readText } from '../fsx.js';
import { parseJsonc, removeJsonMember, upsertJsonMember } from '../jsonc.js';
import { BRIDGE_TAG, hookCommand, type SelfPaths } from './self.js';

/** Lifecycle events we register for. */
export const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit'] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

/** SessionStart fires for several reasons; we want the ones that start work. */
const SESSION_START_MATCHER = 'startup|resume|clear';

interface HookCommandEntry {
  type: 'command';
  command: string;
  timeout?: number;
}

interface HookGroup {
  matcher?: string;
  hooks: HookCommandEntry[];
}

export type HookAction = 'created' | 'updated' | 'unchanged';

export interface HookResult {
  file: string;
  action: HookAction;
  events: HookEvent[];
}

function readGroups(text: string, event: HookEvent): HookGroup[] {
  try {
    const doc = parseJsonc<{ hooks?: Record<string, unknown> }>(text);
    const raw = doc.hooks?.[event];
    if (!Array.isArray(raw)) return [];
    return raw.filter((g): g is HookGroup => Boolean(g) && typeof g === 'object');
  } catch {
    return [];
  }
}

/** True when a group was installed by dev-library. */
export function isOurs(group: HookGroup): boolean {
  return (group.hooks ?? []).some(
    (h) => typeof h?.command === 'string' && h.command.includes(BRIDGE_TAG),
  );
}

function ourGroup(event: HookEvent, self: SelfPaths): HookGroup {
  const group: HookGroup = {
    hooks: [{ type: 'command', command: hookCommand(self), timeout: 10 }],
  };
  if (event === 'SessionStart') group.matcher = SESSION_START_MATCHER;
  return group;
}

/**
 * Tier 1: register `devlib hook` in a hook-capable client.
 *
 * Deterministic injection beats asking a model to remember to call a tool, so
 * where a client supports lifecycle hooks this is the primary enforcement path
 * and the MCP bridge becomes the on-demand half.
 *
 * Groups the user wrote are preserved untouched; only our own tagged group is
 * replaced, which makes repeated runs idempotent.
 */
export function installHooks(file: string, self: SelfPaths): HookResult {
  const before = readText(file);
  let text = before ?? '{}';

  for (const event of HOOK_EVENTS) {
    const groups = readGroups(text, event);
    const theirs = groups.filter((g) => !isOurs(g));
    const next = [...theirs, ourGroup(event, self)];
    text = upsertJsonMember(text, ['hooks'], event, next);
  }

  if (before === null) {
    atomicWrite(file, text);
    return { file, action: 'created', events: [...HOOK_EVENTS] };
  }
  if (text === before) return { file, action: 'unchanged', events: [...HOOK_EVENTS] };
  atomicWrite(file, text);
  return { file, action: 'updated', events: [...HOOK_EVENTS] };
}

/** Remove our hook groups, leaving the user's own hooks in place. */
export function removeHooks(file: string): HookAction {
  const before = readText(file);
  if (before === null) return 'unchanged';
  let text = before;

  for (const event of HOOK_EVENTS) {
    const groups = readGroups(text, event);
    if (groups.length === 0) continue;
    const theirs = groups.filter((g) => !isOurs(g));
    if (theirs.length === groups.length) continue;
    text =
      theirs.length === 0
        ? removeJsonMember(text, ['hooks'], event)
        : upsertJsonMember(text, ['hooks'], event, theirs);
  }

  if (text === before) return 'unchanged';
  atomicWrite(file, text);
  return 'updated';
}

/** Whether our hooks are currently registered in this file. */
export function hooksInstalled(file: string): boolean {
  const text = readText(file);
  if (text === null) return false;
  return HOOK_EVENTS.every((event) => readGroups(text, event).some(isOurs));
}
