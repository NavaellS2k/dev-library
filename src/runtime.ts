import { ensureDir, exists } from './fsx.js';
import { createOsContext, type OsContext } from './os-context.js';
import { dataPaths, resolveDataDir } from './paths.js';

export interface Runtime {
  ctx: OsContext;
  dataDir: string;
  paths: ReturnType<typeof dataPaths>;
}

/** Build the shared runtime context and make sure the data directory exists. */
export function createRuntime(overrides: Partial<OsContext> = {}): Runtime {
  const ctx = createOsContext(overrides);
  const dataDir = resolveDataDir(ctx, exists);
  ensureDir(dataDir);
  return { ctx, dataDir, paths: dataPaths(dataDir, ctx) };
}

export * from './style.js';
