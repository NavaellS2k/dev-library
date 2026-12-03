/**
 * MCP protocol constants.
 *
 * PREFERRED is the revision dev-library advertises; FALLBACK is what it drops
 * to when a peer rejects that. Both are plain constants in one place so a spec
 * revision is a one-line change rather than a hunt through the codebase.
 */
export const PREFERRED_PROTOCOL = '2026-07-28';
export const FALLBACK_PROTOCOL = '2025-11-25';

/** Every revision we can speak, newest first. */
export const SUPPORTED_PROTOCOLS = [
  PREFERRED_PROTOCOL,
  FALLBACK_PROTOCOL,
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const;

export const SERVER_NAME = 'dev-library';
export const SERVER_TITLE = 'dev-library skill router';

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcSuccess {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcError {
  jsonrpc: '2.0';
  id: JsonRpcId;
  error: { code: number; message: string; data?: unknown };
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcError;

export const ERR_PARSE = -32700;
export const ERR_INVALID_REQUEST = -32600;
export const ERR_METHOD_NOT_FOUND = -32601;
export const ERR_INVALID_PARAMS = -32602;
export const ERR_INTERNAL = -32603;

export function success(id: JsonRpcId, result: unknown): JsonRpcSuccess {
  return { jsonrpc: '2.0', id, result };
}

export function failure(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcError {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

/**
 * Pick the protocol version to run with.
 *
 * If the peer asks for something we know, agree to it. If not, answer with our
 * preferred revision and let the peer decide, which is what the spec's
 * negotiation step is for.
 */
export function negotiateProtocol(requested: unknown): string {
  if (typeof requested === 'string' && (SUPPORTED_PROTOCOLS as readonly string[]).includes(requested)) {
    return requested;
  }
  return PREFERRED_PROTOCOL;
}
