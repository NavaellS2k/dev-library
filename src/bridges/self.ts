import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { isFile } from '../fsx.js';

export interface SelfPaths {
  /** Absolute path to the node binary running us. */
  nodePath: string;
  /** Absolute path to dev-library's CLI entry point. */
  cliPath: string;
}

/**
 * Resolve the absolute paths to write into GUI client configs.
 *
 * This matters more than it looks. Claude Desktop, Cursor, VS Code and Zed
 * spawn MCP servers without the user's shell, so they do not inherit PATH and a
 * bare `devlib` or `npx` simply fails to launch. Writing the absolute node
 * binary and the absolute script path is the difference between a bridge that
 * works and one that silently never starts.
 */
export function resolveSelfPaths(overrides: Partial<SelfPaths> = {}): SelfPaths {
  const nodePath = overrides.nodePath ?? process.env['DEVLIB_NODE_PATH'] ?? process.execPath;
  const cliPath = overrides.cliPath ?? process.env['DEVLIB_CLI_PATH'] ?? detectCliPath();
  return { nodePath: path.resolve(nodePath), cliPath: path.resolve(cliPath) };
}

function detectCliPath(): string {
  // argv[1] is the entry script, which is what we want even when this module
  // has been split into a separate chunk by the bundler.
  const argv1 = process.argv[1];
  if (argv1 && path.isAbsolute(argv1) && isFile(argv1)) return argv1;
  try {
    return fileURLToPath(import.meta.url);
  } catch {
    return argv1 ?? 'devlib';
  }
}

/** Quote a path for a shell command on any platform. */
export function quoteArg(value: string): string {
  return /[\s"']/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

/** Marker that identifies a command line dev-library installed. */
export const BRIDGE_TAG = '--tag=dev-library';

export function hookCommand(self: SelfPaths): string {
  return `${quoteArg(self.nodePath)} ${quoteArg(self.cliPath)} hook ${BRIDGE_TAG}`;
}

/** The MCP server id dev-library registers itself under. */
export const SERVER_ID = 'dev-library';
