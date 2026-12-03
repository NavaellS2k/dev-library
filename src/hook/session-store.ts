import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, ensureDir, listDir, readJson, statInfo } from '../fsx.js';
import { sha256 } from '../hash.js';

/**
 * Per-session record of which skill bodies have already been injected.
 *
 * The hook runner is a fresh process on every prompt, so unlike the stdio
 * server it cannot hold this in memory. Keeping it on disk under the client's
 * own session id is what makes "never send the same skill twice in a session"
 * true for the Tier-1 path as well.
 */
export interface SessionState {
  schema_version: 1;
  servedHashes: string[];
  updatedAt: string;
}

const MAX_AGE_MS = 24 * 60 * 60 * 1000;

function sessionFile(dataDir: string, sessionId: string): string {
  return path.join(dataDir, 'sessions', `${sha256(sessionId).slice(0, 16)}.json`);
}

export function loadServed(dataDir: string, sessionId: string | null): Set<string> {
  if (!sessionId) return new Set();
  const state = readJson<SessionState | null>(sessionFile(dataDir, sessionId), null);
  if (!state || !Array.isArray(state.servedHashes)) return new Set();
  return new Set(state.servedHashes.filter((h): h is string => typeof h === 'string'));
}

export function saveServed(dataDir: string, sessionId: string | null, hashes: Set<string>): void {
  if (!sessionId) return;
  const file = sessionFile(dataDir, sessionId);
  try {
    ensureDir(path.dirname(file));
    atomicWriteJson(file, {
      schema_version: 1,
      servedHashes: [...hashes].sort(),
      updatedAt: new Date().toISOString(),
    } satisfies SessionState);
  } catch {
    // Dedup is an optimisation; failing to persist it must not break the hook.
  }
}

/** Remove session files older than a day. Cheap, and keeps the dir bounded. */
export function pruneSessions(dataDir: string, now = Date.now()): number {
  const dir = path.join(dataDir, 'sessions');
  let removed = 0;
  for (const entry of listDir(dir)) {
    if (entry.isDir) continue;
    const st = statInfo(entry.path);
    if (st && now - st.mtimeMs > MAX_AGE_MS) {
      try {
        fs.unlinkSync(entry.path);
        removed += 1;
      } catch {
        /* ignore */
      }
    }
  }
  return removed;
}
