import { FALLBACK_PROTOCOL, PREFERRED_PROTOCOL } from '../mcp-server/protocol.js';
import type { HttpServerDef } from '../types.js';
import { redactText } from './mask.js';
import { summariseTools, type ProbeResult, DEFAULT_TIMEOUT_MS } from './probe-stdio.js';

interface RpcOutcome {
  status: number;
  /** Parsed JSON-RPC payload, from JSON or an SSE frame. */
  payload: Record<string, unknown> | null;
  bodyText: string;
  sessionId: string | null;
}

/**
 * Parse a Streamable HTTP response.
 *
 * A server may answer a POST with plain JSON or with an SSE stream carrying one
 * `data:` frame, and both are legal. Handling only JSON would make every
 * SSE-answering server look broken.
 */
export function parseRpcBody(contentType: string, body: string): Record<string, unknown> | null {
  const text = body.trim();
  if (text === '') return null;

  if (contentType.includes('text/event-stream') || text.startsWith('event:') || text.startsWith('data:')) {
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const data = trimmed.slice(5).trim();
      if (data === '' || data === '[DONE]') continue;
      try {
        return JSON.parse(data) as Record<string, unknown>;
      } catch {
        continue;
      }
    }
    return null;
  }

  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function postRpc(
  url: string,
  headers: Record<string, string>,
  protocolVersion: string,
  body: Record<string, unknown>,
  method: string,
  timeoutMs: number,
  sessionId: string | null,
): Promise<RpcOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': protocolVersion,
        // Requested by the control-plane spec; harmless to servers that ignore it.
        'Mcp-Method': method,
        ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
        ...headers,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return {
      status: res.status,
      payload: parseRpcBody(res.headers.get('content-type') ?? '', text),
      bodyText: text,
      sessionId: res.headers.get('mcp-session-id'),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** A rejection we should retry at the older protocol revision. */
function looksLikeVersionRejection(outcome: RpcOutcome): boolean {
  if (outcome.status === 400 || outcome.status === 406 || outcome.status === 422) return true;
  const err = outcome.payload?.['error'] as { message?: unknown; data?: unknown } | undefined;
  const text = `${String(err?.message ?? '')} ${JSON.stringify(err?.data ?? '')} ${outcome.bodyText.slice(0, 400)}`;
  return /protocol\s*version|unsupported\s*version|protocolVersion/i.test(text);
}

/**
 * Probe a Streamable HTTP MCP server with a real stateless JSON-RPC exchange.
 *
 * Tries the preferred protocol revision first and falls back to the older one
 * when the server rejects it, which is the negotiation behaviour the spec
 * requires and the reason a brand-new client still works against last year's
 * server.
 */
export async function probeHttp(
  def: HttpServerDef,
  preferred = PREFERRED_PROTOCOL,
  fallback = FALLBACK_PROTOCOL,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<ProbeResult> {
  const base: ProbeResult = {
    ok: false,
    transport: 'http',
    protocolVersion: null,
    serverName: null,
    tools: [],
    toolCount: 0,
    estimatedSchemaTokens: 0,
    stderr: '',
    exitCode: null,
    httpStatus: null,
    error: null,
    durationMs: 0,
  };
  const started = Date.now();

  if (!/^https?:\/\//i.test(def.url)) {
    return { ...base, error: `unsupported url: ${def.url}`, durationMs: Date.now() - started };
  }

  const initBody = (version: string): Record<string, unknown> => ({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: version,
      capabilities: {},
      clientInfo: { name: 'dev-library', version: '0.1.0' },
    },
  });

  try {
    let version = preferred;
    let init = await postRpc(def.url, def.headers, version, initBody(version), 'initialize', timeoutMs, null);

    if ((init.status >= 400 || init.payload?.['error']) && looksLikeVersionRejection(init)) {
      version = fallback;
      init = await postRpc(def.url, def.headers, version, initBody(version), 'initialize', timeoutMs, null);
    }

    base.httpStatus = init.status;

    if (init.status >= 400) {
      return {
        ...base,
        error: `HTTP ${init.status}`,
        stderr: redactText(init.bodyText).slice(0, 4000),
        durationMs: Date.now() - started,
      };
    }
    const initErr = init.payload?.['error'] as { message?: unknown } | undefined;
    if (initErr) {
      return {
        ...base,
        error: `initialize failed: ${String(initErr.message ?? 'unknown error')}`,
        stderr: redactText(init.bodyText).slice(0, 4000),
        durationMs: Date.now() - started,
      };
    }

    const initResult = (init.payload?.['result'] ?? {}) as Record<string, unknown>;
    base.protocolVersion =
      typeof initResult['protocolVersion'] === 'string' ? initResult['protocolVersion'] : version;
    const info = initResult['serverInfo'] as { name?: unknown } | undefined;
    base.serverName = typeof info?.name === 'string' ? info.name : null;

    const list = await postRpc(
      def.url,
      def.headers,
      version,
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      'tools/list',
      timeoutMs,
      init.sessionId,
    );
    base.httpStatus = list.status;

    if (list.status >= 400) {
      return {
        ...base,
        error: `tools/list HTTP ${list.status}`,
        stderr: redactText(list.bodyText).slice(0, 4000),
        durationMs: Date.now() - started,
      };
    }
    const listErr = list.payload?.['error'] as { message?: unknown } | undefined;
    if (listErr) {
      return {
        ...base,
        error: `tools/list failed: ${String(listErr.message ?? 'unknown error')}`,
        stderr: redactText(list.bodyText).slice(0, 4000),
        durationMs: Date.now() - started,
      };
    }

    const listResult = (list.payload?.['result'] ?? {}) as Record<string, unknown>;
    const summary = summariseTools(listResult['tools']);
    return {
      ...base,
      ok: true,
      tools: summary.tools,
      toolCount: summary.tools.length,
      estimatedSchemaTokens: summary.estimatedSchemaTokens,
      durationMs: Date.now() - started,
    };
  } catch (err) {
    const message = (err as Error).name === 'AbortError' ? `timed out after ${timeoutMs}ms` : (err as Error).message;
    return { ...base, error: message, durationMs: Date.now() - started };
  }
}
