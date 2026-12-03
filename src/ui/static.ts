import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDir, isFile, readText, walkFiles } from '../fsx.js';

export interface StaticAsset {
  body: Buffer;
  contentType: string;
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

/**
 * Locate the static dashboard.
 *
 * Built installs have it beside the bundled CLI; a checkout has it at the repo
 * root. DEVLIB_UI_DIR overrides both, which is what the tests use.
 */
export function resolveUiDir(): string | null {
  const override = process.env['DEVLIB_UI_DIR'];
  if (override && isDir(override)) return override;

  const candidates: string[] = [];
  const argv1 = process.argv[1];
  if (argv1) {
    candidates.push(path.join(path.dirname(path.resolve(argv1)), 'ui'));
    candidates.push(path.join(path.dirname(path.dirname(path.resolve(argv1))), 'ui'));
  }
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(path.join(here, 'ui'));
    candidates.push(path.join(here, '..', 'ui'));
    candidates.push(path.join(here, '..', '..', 'ui'));
  } catch {
    /* not a file URL */
  }
  for (const candidate of candidates) {
    if (isFile(path.join(candidate, 'index.html'))) return candidate;
  }
  return null;
}

/**
 * Read one static file.
 *
 * Any path that escapes the UI directory is refused, so a crafted request
 * cannot turn the control panel into a file server for the whole disk.
 */
export function readAsset(uiDir: string, urlPath: string): StaticAsset | null {
  const clean = urlPath.split('?')[0]!.split('#')[0]!;
  const rel = clean === '/' || clean === '' ? 'index.html' : clean.replace(/^\/+/, '');
  if (rel.split('/').some((seg) => seg === '..')) return null;

  const target = path.resolve(uiDir, rel);
  const root = path.resolve(uiDir);
  if (target !== root && !target.startsWith(root + path.sep)) return null;
  if (!isFile(target)) return null;

  const text = readText(target);
  if (text === null) return null;
  return {
    body: Buffer.from(text, 'utf8'),
    contentType: TYPES[path.extname(target).toLowerCase()] ?? 'application/octet-stream',
  };
}

/** Total size of the static bundle, used by the size budget test. */
export function uiBundleBytes(uiDir: string): number {
  return walkFiles(uiDir, 4).reduce((sum, file) => {
    const text = readText(file);
    return sum + (text === null ? 0 : Buffer.byteLength(text, 'utf8'));
  }, 0);
}
