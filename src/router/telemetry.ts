import { atomicWriteJson, readJson } from '../fsx.js';
import type { Telemetry } from '../types.js';

export const EMPTY_TELEMETRY: Telemetry = {
  schema_version: 1,
  totalIndexedTokens: 0,
  injectedTokens: 0,
  savedTokens: 0,
  savingsPercent: 0,
  invocations: 0,
  updatedAt: null,
};

export function loadTelemetry(file: string): Telemetry {
  const raw = readJson<Telemetry>(file, EMPTY_TELEMETRY);
  if (!raw || typeof raw.invocations !== 'number') return { ...EMPTY_TELEMETRY };
  return {
    schema_version: 1,
    totalIndexedTokens: num(raw.totalIndexedTokens),
    injectedTokens: num(raw.injectedTokens),
    savedTokens: num(raw.savedTokens),
    savingsPercent: num(raw.savingsPercent),
    invocations: num(raw.invocations),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  };
}

export function saveTelemetry(file: string, t: Telemetry): void {
  atomicWriteJson(file, t);
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

export function savingsPercent(total: number, injected: number): number {
  if (total <= 0) return 0;
  const pct = ((total - injected) / total) * 100;
  // Clamp: injecting more than the index would imply (repeat injections across
  // calls) must not render as a negative saving.
  if (pct < 0) return 0;
  return Math.round(pct * 10) / 10;
}

/**
 * Accumulate one router invocation.
 *
 * `totalIndexedTokens` is what a naive "inject every skill" approach would have
 * cost on this call; `injectedTokens` is what was actually sent. The difference
 * is the saving dev-library claims, and it is recorded locally only: nothing
 * about this leaves the machine.
 */
export function recordInvocation(
  current: Telemetry,
  totalIndexedTokens: number,
  injectedTokens: number,
): Telemetry {
  const total = current.totalIndexedTokens + Math.max(0, totalIndexedTokens);
  const injected = current.injectedTokens + Math.max(0, injectedTokens);
  return {
    schema_version: 1,
    totalIndexedTokens: total,
    injectedTokens: injected,
    savedTokens: Math.max(0, total - injected),
    savingsPercent: savingsPercent(total, injected),
    invocations: current.invocations + 1,
    updatedAt: new Date().toISOString(),
  };
}

/** Record an invocation straight to disk, tolerating a read-only data dir. */
export function recordToFile(
  file: string,
  totalIndexedTokens: number,
  injectedTokens: number,
): Telemetry {
  const next = recordInvocation(loadTelemetry(file), totalIndexedTokens, injectedTokens);
  try {
    saveTelemetry(file, next);
  } catch {
    // Telemetry is a convenience, never a reason to fail a resolve call.
  }
  return next;
}

export function resetTelemetry(file: string): void {
  saveTelemetry(file, { ...EMPTY_TELEMETRY, updatedAt: new Date().toISOString() });
}
