import path from 'node:path';
import { isInside, readText } from '../fsx.js';
import { ensureIndex } from '../harvester/index-store.js';
import { minifySkillBody } from '../harvester/minify.js';
import type { OsContext } from '../os-context.js';
import { findProjectRoot } from '../router/fingerprint.js';
import { renderInjection, resolveSkills } from '../router/resolve.js';
import type { ClientId, SkillRecord } from '../types.js';
import { VERSION } from '../version.js';
import {
  ERR_INTERNAL,
  ERR_INVALID_PARAMS,
  ERR_METHOD_NOT_FOUND,
  ERR_PARSE,
  failure,
  negotiateProtocol,
  SERVER_NAME,
  SERVER_TITLE,
  success,
  type JsonRpcId,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from './protocol.js';
import { toolsListPayload } from './tools.js';

export interface ServeOptions {
  ctx: OsContext;
  dataDir: string;
  /** Which client is hosting us, when the bridge could tell us. */
  clientId: ClientId | null;
  write: (line: string) => void;
  log: (message: string) => void;
}

/**
 * Content hashes already served in this process.
 *
 * One stdio server process is one client session, so this is exactly the right
 * scope for "do not send the same skill body twice".
 */
export class Session {
  readonly servedHashes = new Set<string>();
  protocolVersion: string | null = null;
}

export async function handleMessage(
  raw: string,
  opts: ServeOptions,
  session: Session,
): Promise<JsonRpcResponse | null> {
  let msg: JsonRpcRequest;
  try {
    msg = JSON.parse(raw) as JsonRpcRequest;
  } catch {
    return failure(null, ERR_PARSE, 'Parse error');
  }
  if (!msg || typeof msg.method !== 'string') {
    return failure(msg?.id ?? null, ERR_PARSE, 'Invalid request');
  }

  const id: JsonRpcId = msg.id ?? null;
  const isNotification = msg.id === undefined;

  try {
    switch (msg.method) {
      case 'initialize': {
        const version = negotiateProtocol(msg.params?.['protocolVersion']);
        session.protocolVersion = version;
        return success(id, {
          protocolVersion: version,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, title: SERVER_TITLE, version: VERSION },
        });
      }
      case 'notifications/initialized':
      case 'initialized':
        return null;
      case 'ping':
        return isNotification ? null : success(id, {});
      case 'tools/list':
        return success(id, toolsListPayload());
      case 'resources/list':
        return success(id, { resources: [] });
      case 'prompts/list':
        return success(id, { prompts: [] });
      case 'tools/call':
        return await handleToolCall(id, msg, opts, session);
      default:
        if (isNotification) return null;
        return failure(id, ERR_METHOD_NOT_FOUND, `Unknown method: ${msg.method}`);
    }
  } catch (err) {
    opts.log(`error handling ${msg.method}: ${(err as Error).message}`);
    if (isNotification) return null;
    return failure(id, ERR_INTERNAL, (err as Error).message);
  }
}

function textResult(text: string, structured?: unknown) {
  return {
    content: [{ type: 'text', text }],
    ...(structured !== undefined ? { structuredContent: structured } : {}),
  };
}

function errorResult(text: string) {
  return { content: [{ type: 'text', text }], isError: true };
}

async function handleToolCall(
  id: JsonRpcId,
  msg: JsonRpcRequest,
  opts: ServeOptions,
  session: Session,
): Promise<JsonRpcResponse> {
  const name = msg.params?.['name'];
  const args = (msg.params?.['arguments'] ?? {}) as Record<string, unknown>;

  if (name === 'devlib_resolve') {
    const cwd = typeof args['cwd'] === 'string' && args['cwd'] !== '' ? args['cwd'] : opts.ctx.cwd;
    const taskHint = typeof args['task_hint'] === 'string' ? args['task_hint'] : '';
    const maxTokens =
      typeof args['max_tokens'] === 'number' && args['max_tokens'] > 0
        ? Math.floor(args['max_tokens'])
        : undefined;

    const result = await resolveSkills({
      ctx: opts.ctx,
      dataDir: opts.dataDir,
      cwd,
      taskHint,
      clientId: opts.clientId,
      servedHashes: session.servedHashes,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
    });

    for (const item of result.selection.inlined) {
      session.servedHashes.add(item.scored.skill.contentHash);
    }

    const header = [
      `project: ${result.workspaceRoot}`,
      `stack: ${result.project.tags.join(', ') || 'none detected'}`,
      `matched: ${result.matched.length}, offered: ${result.pointers.length}, injected ~${result.injectedTokens} tokens of ~${result.totalIndexedTokens} indexed`,
    ].join('\n');

    const body = renderInjection(result);
    const text = body === '' ? `${header}\n\nNo skills apply to this task.` : `${header}\n\n${body}`;

    return success(
      id,
      textResult(text, {
        matched: result.matched,
        pointers: result.pointers,
        stack: result.project.tags,
        injectedTokens: result.injectedTokens,
        totalIndexedTokens: result.totalIndexedTokens,
        quarantined: result.quarantinedCount,
      }),
    );
  }

  if (name === 'devlib_read') {
    const rawIds = args['skill_ids'];
    const ids = Array.isArray(rawIds) ? rawIds.filter((x): x is string => typeof x === 'string') : [];
    if (ids.length === 0) {
      return success(id, errorResult('devlib_read requires at least one skill id in skill_ids.'));
    }
    const resourcePath = typeof args['resource_path'] === 'string' ? args['resource_path'] : null;

    const cwd = opts.ctx.cwd;
    const workspaceRoot = findProjectRoot(cwd);
    const index = await ensureIndex({
      ctx: opts.ctx,
      dataDir: opts.dataDir,
      workspaceRoot,
      cwd,
    });
    const byId = new Map(index.skills.map((s) => [s.id, s]));

    if (resourcePath !== null) {
      const skill = byId.get(ids[0]!);
      if (!skill) return success(id, errorResult(`Unknown skill id: ${ids[0]}`));
      const read = readBundledResource(skill, resourcePath);
      if (!read.ok) return success(id, errorResult(read.error));
      return success(
        id,
        textResult(read.text, { skill: skill.id, resource: resourcePath, bytes: read.text.length }),
      );
    }

    const parts: string[] = [];
    const missing: string[] = [];
    for (const wanted of ids) {
      const skill = byId.get(wanted);
      if (!skill) {
        missing.push(wanted);
        continue;
      }
      if (skill.quarantined) {
        parts.push(
          `## ${skill.id}\n(withheld: this skill comes from an untrusted workspace. Approve it with \`devlib artuseall --trust\` or in \`devlib ui\`.)`,
        );
        continue;
      }
      const raw = readText(skill.path);
      parts.push(`## ${skill.id}\n${raw === null ? '(file unreadable)' : minifySkillBody(raw)}`);
      session.servedHashes.add(skill.contentHash);
    }
    if (missing.length > 0) parts.push(`## not found\n${missing.join(', ')}`);

    return success(id, textResult(parts.join('\n\n'), { requested: ids, missing }));
  }

  return failure(id, ERR_INVALID_PARAMS, `Unknown tool: ${String(name)}`);
}

/**
 * Read one Level-3 bundled file.
 *
 * Path traversal protection is strict and layered: reject absolute paths and
 * explicit `..` segments up front, then verify through realpath that the
 * resolved target is genuinely inside the skill's own folder, which also
 * catches a symlink pointing out of the bundle.
 */
export function readBundledResource(
  skill: SkillRecord,
  resourcePath: string,
): { ok: true; text: string } | { ok: false; error: string } {
  if (!skill.dir) {
    return { ok: false, error: `Skill ${skill.id} has no bundled files.` };
  }
  if (skill.quarantined) {
    return {
      ok: false,
      error: `Skill ${skill.id} is from an untrusted workspace; its bundled files are withheld.`,
    };
  }
  if (resourcePath.trim() === '') {
    return { ok: false, error: 'resource_path is empty.' };
  }
  if (path.isAbsolute(resourcePath) || /^[A-Za-z]:[\\/]/.test(resourcePath)) {
    return { ok: false, error: 'resource_path must be relative to the skill folder.' };
  }
  const normalised = resourcePath.replace(/\\/g, '/');
  if (normalised.split('/').some((seg) => seg === '..')) {
    return { ok: false, error: 'resource_path must not contain ".." segments.' };
  }

  const target = path.resolve(skill.dir, normalised);
  if (!isInside(skill.dir, target)) {
    return { ok: false, error: 'resource_path resolves outside the skill folder.' };
  }

  const text = readText(target);
  if (text === null) {
    return { ok: false, error: `Bundled file not found: ${normalised}` };
  }
  return { ok: true, text };
}

/**
 * Run the stdio server.
 *
 * Nothing but JSON-RPC may ever reach stdout: a stray console.log corrupts the
 * stream and the client disconnects, so diagnostics go to stderr.
 */
export async function runStdioServer(opts: {
  ctx: OsContext;
  dataDir: string;
  clientId: ClientId | null;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}): Promise<void> {
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;

  const serve: ServeOptions = {
    ctx: opts.ctx,
    dataDir: opts.dataDir,
    clientId: opts.clientId,
    write: (line) => stdout.write(`${line}\n`),
    log: (m) => stderr.write(`[dev-library] ${m}\n`),
  };
  const session = new Session();

  let buffer = '';
  // Messages are handled strictly in order: a resolve that triggers a re-index
  // must not interleave with the next request.
  let chain: Promise<void> = Promise.resolve();

  return new Promise<void>((resolve) => {
    stdin.setEncoding('utf8');
    stdin.on('data', (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line !== '') {
          chain = chain.then(async () => {
            const response = await handleMessage(line, serve, session);
            if (response) serve.write(JSON.stringify(response));
          });
        }
        newline = buffer.indexOf('\n');
      }
    });
    stdin.on('end', () => {
      void chain.then(() => resolve());
    });
    stdin.on('error', () => {
      void chain.then(() => resolve());
    });
  });
}
