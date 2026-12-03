import { randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Per-launch session token.
 *
 * A new one every launch, never persisted. The control panel can toggle MCP
 * servers and kill processes, so a long-lived predictable token on a loopback
 * port would be a standing privilege-escalation path for anything else running
 * on the machine.
 */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** Constant-time string compare, so the token cannot be guessed by timing. */
export function secureEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) {
    // Still do a comparison to keep the timing profile flat.
    timingSafeEqual(left, left);
    return false;
  }
  return timingSafeEqual(left, right);
}

export const ALLOWED_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * Validate the Host header.
 *
 * This is the DNS-rebinding defence: a hostile page can point a name it owns
 * at 127.0.0.1, but it cannot change the Host header the browser sends, so
 * anything other than a literal loopback host is rejected.
 */
export function hostAllowed(host: string | undefined, port: number): boolean {
  if (!host) return false;
  const trimmed = host.trim().toLowerCase();
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(trimmed);
  if (!match) return false;
  const [, hostname, hostPort] = match;
  if (!hostname || !ALLOWED_HOSTNAMES.has(hostname)) return false;
  if (hostPort !== undefined && Number(hostPort) !== port) return false;
  return true;
}

/**
 * Validate the Origin header when the browser sends one.
 *
 * A same-origin fetch from our own page omits Origin on GET and sets it to our
 * own origin on POST; anything cross-origin is refused outright, which is the
 * CSRF defence.
 */
export function originAllowed(origin: string | undefined, port: number): boolean {
  if (!origin || origin === 'null') return true; // not a cross-origin request
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (!ALLOWED_HOSTNAMES.has(url.hostname.toLowerCase())) return false;
  if (url.port !== '' && Number(url.port) !== port) return false;
  return true;
}

export interface AuthInput {
  host: string | undefined;
  origin: string | undefined;
  headerToken: string | undefined;
  queryToken: string | null;
  port: number;
  expectedToken: string;
}

export type AuthFailure = 'bad-host' | 'bad-origin' | 'bad-token';

export interface AuthResult {
  ok: boolean;
  status: number;
  reason?: AuthFailure;
}

/** Full request authorisation: host, then origin, then token. */
export function authorize(input: AuthInput): AuthResult {
  if (!hostAllowed(input.host, input.port)) {
    return { ok: false, status: 403, reason: 'bad-host' };
  }
  if (!originAllowed(input.origin, input.port)) {
    return { ok: false, status: 403, reason: 'bad-origin' };
  }
  const provided = input.headerToken ?? input.queryToken ?? '';
  if (provided === '' || !secureEqual(provided, input.expectedToken)) {
    return { ok: false, status: 401, reason: 'bad-token' };
  }
  return { ok: true, status: 200 };
}

export const TOKEN_HEADER = 'x-devlib-token';
