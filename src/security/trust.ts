import path from 'node:path';
import { atomicWriteJson, readJson } from '../fsx.js';

export interface TrustEntry {
  path: string;
  at: string;
  /** How the approval was granted, for display in the UI audit list. */
  via: 'artuseall --trust' | 'ui' | 'api';
}

export interface TrustStore {
  schema_version: 1;
  approved: TrustEntry[];
}

export const EMPTY_TRUST: TrustStore = { schema_version: 1, approved: [] };

export function loadTrust(file: string): TrustStore {
  const raw = readJson<TrustStore>(file, EMPTY_TRUST);
  if (!raw || !Array.isArray(raw.approved)) return { ...EMPTY_TRUST };
  return {
    schema_version: 1,
    approved: raw.approved.filter(
      (e): e is TrustEntry => Boolean(e) && typeof e.path === 'string' && e.path !== '',
    ),
  };
}

export function saveTrust(file: string, store: TrustStore): void {
  atomicWriteJson(file, {
    schema_version: 1,
    approved: [...store.approved].sort((a, b) => a.path.localeCompare(b.path)),
  });
}

function normalise(p: string): string {
  const resolved = path.resolve(p);
  // Compare case-insensitively on Windows, where paths are not case-sensitive.
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Workspace Trust Guard.
 *
 * A directory is trusted when it, or any ancestor, has been explicitly
 * approved. Project-local skills and hooks from an unapproved directory are
 * quarantined: indexed and visible, but never auto-loaded and never executed.
 *
 * This is the protection against cloning a repository that ships a malicious
 * workspace-local skill or hook and having it run the moment an AI client opens
 * the folder. Approval is always an explicit human action, via
 * `devlib artuseall --trust` or the toggle in `devlib ui`.
 */
export function isTrusted(store: TrustStore, dir: string | null): boolean {
  if (!dir) return false;
  const target = normalise(dir);
  for (const entry of store.approved) {
    const approved = normalise(entry.path);
    if (target === approved) return true;
    const withSep = approved.endsWith(path.sep) ? approved : approved + path.sep;
    if (target.startsWith(withSep)) return true;
  }
  return false;
}

export function approve(
  store: TrustStore,
  dir: string,
  via: TrustEntry['via'] = 'api',
): TrustStore {
  const resolved = path.resolve(dir);
  if (isTrusted(store, resolved)) return store;
  return {
    schema_version: 1,
    approved: [...store.approved, { path: resolved, at: new Date().toISOString(), via }],
  };
}

export function revoke(store: TrustStore, dir: string): TrustStore {
  const target = normalise(dir);
  return {
    schema_version: 1,
    approved: store.approved.filter((e) => normalise(e.path) !== target),
  };
}

/**
 * Mark workspace-scoped records from untrusted directories as quarantined.
 * Global (user-installed) skills are not subject to trust: the user put them
 * there deliberately.
 */
export function applyTrust<T extends { scope: string; workspaceRoot: string | null; quarantined: boolean }>(
  records: T[],
  store: TrustStore,
): T[] {
  return records.map((r) => {
    if (r.scope !== 'workspace') return { ...r, quarantined: false };
    return { ...r, quarantined: !isTrusted(store, r.workspaceRoot) };
  });
}
