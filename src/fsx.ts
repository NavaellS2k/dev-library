import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from './hash.js';

export interface BackupRecord {
  original: string;
  backup: string;
  at: string;
  sha256: string;
  /** True when the original did not exist (so restore means delete). */
  createdByUs: boolean;
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

export function exists(p: string): boolean {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

export function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function readText(p: string): string | null {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

export function readJson<T>(p: string, fallback: T): T {
  const raw = readText(p);
  if (raw === null) return fallback;
  try {
    return JSON.parse(stripBom(raw)) as T;
  } catch {
    return fallback;
  }
}

/** Reads JSON and reports parse failures instead of swallowing them. */
export function readJsonStrict<T>(p: string): { ok: true; value: T } | { ok: false; error: string } {
  const raw = readText(p);
  if (raw === null) return { ok: false, error: 'not-found' };
  try {
    return { ok: true, value: JSON.parse(stripBom(raw)) as T };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export function stripBom(s: string): string {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

/**
 * Write via a temp file in the SAME directory, then rename.
 *
 * Same directory matters: a temp file in the system temp dir can land on a
 * different filesystem, where rename is not atomic and silently degrades to
 * copy. A half-written AI client config is exactly the failure we must never
 * cause.
 */
export function atomicWrite(target: string, content: string): void {
  const dir = path.dirname(target);
  ensureDir(dir);
  const tmp = path.join(dir, `.devlib-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    // Preserve the original file mode when replacing an existing file.
    try {
      const mode = fs.statSync(target).mode & 0o777;
      fs.chmodSync(tmp, mode);
    } catch {
      /* new file: keep 0600 */
    }
    fs.renameSync(tmp, target);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
}

export function atomicWriteJson(target: string, value: unknown): void {
  atomicWrite(target, `${JSON.stringify(value, null, 2)}\n`);
}

function manifestPath(backupsDir: string): string {
  return path.join(backupsDir, 'manifest.json');
}

export function readBackupManifest(backupsDir: string): BackupRecord[] {
  return readJson<BackupRecord[]>(manifestPath(backupsDir), []);
}

function writeBackupManifest(backupsDir: string, records: BackupRecord[]): void {
  ensureDir(backupsDir);
  atomicWriteJson(manifestPath(backupsDir), records);
}

function slugify(p: string): string {
  return p.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+/, '').slice(-120);
}

/**
 * Timestamped backup before any modification.
 *
 * Returns the record, including for files that do not exist yet: those are
 * recorded with createdByUs=true so `devlib reset` deletes rather than
 * resurrects them.
 */
export function backupFile(original: string, backupsDir: string): BackupRecord {
  ensureDir(backupsDir);
  const at = new Date().toISOString();
  const stamp = at.replace(/[:.]/g, '-');
  const content = readText(original);
  const record: BackupRecord = {
    original,
    backup: '',
    at,
    sha256: content === null ? '' : sha256(content),
    createdByUs: content === null,
  };
  if (content !== null) {
    const backup = path.join(backupsDir, `${stamp}__${slugify(original)}.bak`);
    atomicWrite(backup, content);
    record.backup = backup;
  }
  const manifest = readBackupManifest(backupsDir);
  manifest.push(record);
  writeBackupManifest(backupsDir, manifest);
  return record;
}

/** Most recent backup record per original path, oldest state first. */
export function earliestBackups(backupsDir: string): Map<string, BackupRecord> {
  const out = new Map<string, BackupRecord>();
  for (const rec of readBackupManifest(backupsDir)) {
    // Keep the FIRST record for each file: that is the pristine pre-dev-library state.
    if (!out.has(rec.original)) out.set(rec.original, rec);
  }
  return out;
}

export interface RestoreResult {
  original: string;
  action: 'restored' | 'deleted' | 'skipped-missing-backup' | 'skipped-absent';
}

/** Restore every touched config to its pre-dev-library state. */
export function restoreAll(backupsDir: string): RestoreResult[] {
  const results: RestoreResult[] = [];
  for (const [original, rec] of earliestBackups(backupsDir)) {
    if (rec.createdByUs) {
      if (exists(original)) {
        try {
          fs.unlinkSync(original);
          results.push({ original, action: 'deleted' });
        } catch {
          results.push({ original, action: 'skipped-absent' });
        }
      } else {
        results.push({ original, action: 'skipped-absent' });
      }
      continue;
    }
    const content = readText(rec.backup);
    if (content === null) {
      results.push({ original, action: 'skipped-missing-backup' });
      continue;
    }
    atomicWrite(original, content);
    results.push({ original, action: 'restored' });
  }
  return results;
}

/** True when `child` is inside `parent`. Blocks ../ traversal and symlink escapes. */
export function isInside(parent: string, child: string): boolean {
  const realParent = safeRealpath(path.resolve(parent));
  const realChild = safeRealpath(path.resolve(child));
  if (realParent === realChild) return true;
  const withSep = realParent.endsWith(path.sep) ? realParent : realParent + path.sep;
  return realChild.startsWith(withSep);
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    // Not on disk yet: resolve the nearest existing ancestor so we still
    // reject traversal attempts against paths that do not exist.
    let cur = p;
    const parts: string[] = [];
    for (;;) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      parts.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(fs.realpathSync(cur), ...parts);
      } catch {
        /* keep walking up */
      }
    }
    return path.resolve(p);
  }
}

export interface DirEntryInfo {
  name: string;
  path: string;
  isDir: boolean;
}

export function listDir(dir: string): DirEntryInfo[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .map((e) => ({ name: e.name, path: path.join(dir, e.name), isDir: e.isDirectory() }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

/** Recursive file walk with a depth cap, skipping noisy directories. */
export function walkFiles(dir: string, maxDepth = 6, skip = DEFAULT_SKIP): string[] {
  const out: string[] = [];
  const visit = (current: string, depth: number): void => {
    if (depth > maxDepth) return;
    for (const entry of listDir(current)) {
      if (entry.isDir) {
        if (skip.has(entry.name)) continue;
        visit(entry.path, depth + 1);
      } else {
        out.push(entry.path);
      }
    }
  };
  visit(dir, 0);
  return out.sort();
}

export const DEFAULT_SKIP = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  'target',
  '.next',
  '.nuxt',
  'vendor',
  '__pycache__',
  '.venv',
  'venv',
  '.tox',
  '.mypy_cache',
  '.pytest_cache',
  'coverage',
  '.gradle',
  '.idea',
]);

/**
 * Stat a path for the staleness check.
 *
 * Two signals, because neither covers every filesystem on its own.
 *
 * `mtimeNs` is the kernel's nanosecond timestamp. Node's plain `statSync`
 * rounds mtime to the millisecond, so a child created inside the same
 * millisecond the parent was fingerprinted leaves an identical value and the
 * new skill stays invisible. Measured here, two back-to-back directory writes
 * collide about two times in three -- the common case on a fast machine, not
 * an edge case, and exactly how CI failed. The bigint form of `statSync`
 * carries the full resolution and costs no extra syscall. Nanoseconds exceed
 * `Number.MAX_SAFE_INTEGER`, so the value is a decimal string: it is only ever
 * compared for equality and written to JSON. `mtimeMs` stays alongside it for
 * callers doing age arithmetic.
 *
 * A directory's `size` is its entry count, because nanosecond precision is
 * only as good as the filesystem underneath it. Windows updates a directory's
 * last-write time far more coarsely than NTFS's 100ns tick, and HFS+ and FAT
 * are coarser still; there the timestamp alone cannot see a child appear no
 * matter how many digits it has. The entry count is granularity-independent.
 * It costs one `readdirSync` per fingerprinted directory on a warm check --
 * 0.42ms to 0.66ms across 51 paths here -- which is the price of the check
 * being correct on the platform most of this tool's users are on.
 *
 * A rename keeps the count but moves the child's own path, whose fingerprint
 * then reads as missing, so that case stays covered too.
 */
export function statInfo(p: string): { mtimeMs: number; mtimeNs: string; size: number } | null {
  try {
    const st = fs.statSync(p, { bigint: true });
    return {
      mtimeMs: Number(st.mtimeMs),
      mtimeNs: st.mtimeNs.toString(),
      size: st.isDirectory() ? dirEntryCount(p) : Number(st.size),
    };
  } catch {
    return null;
  }
}

function dirEntryCount(p: string): number {
  try {
    return fs.readdirSync(p).length;
  } catch {
    return -1;
  }
}
