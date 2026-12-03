import http from 'node:http';
import type { OsContext } from '../os-context.js';
import { handleApi, type ApiDeps } from './api.js';
import { authorize, randomToken, TOKEN_HEADER } from './security.js';
import { readAsset, resolveUiDir } from './static.js';

export interface UiServerOptions {
  ctx: OsContext;
  dataDir: string;
  port?: number;
  /** Seconds to wait after the last browser tab closes before exiting. */
  idleShutdownMs?: number;
  /** How long to wait for the first connection before giving up. */
  startupGraceMs?: number;
  uiDir?: string | null;
  onLog?: (message: string) => void;
}

export interface UiServerHandle {
  url: string;
  port: number;
  token: string;
  close: () => Promise<void>;
  /** Resolves when the server shuts itself down. */
  closed: Promise<void>;
}

export const DEFAULT_IDLE_SHUTDOWN_MS = 10_000;
export const DEFAULT_STARTUP_GRACE_MS = 90_000;
const MAX_BODY_BYTES = 1024 * 1024;

/**
 * The local control panel server.
 *
 * Bound to 127.0.0.1 only, gated on a per-launch token plus Host and Origin
 * checks, and it exits ten seconds after the last tab closes so an idle
 * dashboard costs nothing. There is no daemon: closing the window really does
 * stop the process.
 */
export async function startUiServer(opts: UiServerOptions): Promise<UiServerHandle> {
  const token = randomToken();
  const idleMs = opts.idleShutdownMs ?? DEFAULT_IDLE_SHUTDOWN_MS;
  const graceMs = opts.startupGraceMs ?? DEFAULT_STARTUP_GRACE_MS;
  const log = opts.onLog ?? (() => {});
  const uiDir = opts.uiDir ?? resolveUiDir();

  let resolveClosed: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const clients = new Set<http.ServerResponse>();
  let idleTimer: NodeJS.Timeout | null = null;
  let graceTimer: NodeJS.Timeout | null = null;
  let shuttingDown = false;

  const deps: ApiDeps = {
    ctx: opts.ctx,
    dataDir: opts.dataDir,
    requestShutdown: () => {
      // Deferred by a tick so the 200 for this very request is flushed before
      // we start dropping sockets — otherwise the caller never learns that its
      // shutdown request succeeded.
      const timer = setTimeout(() => {
        void shutdown('client requested shutdown');
      }, 50);
      if (typeof timer.unref === 'function') timer.unref();
    },
  };

  const server = http.createServer((req, res) => {
    void handle(req, res);
  });

  const shutdown = async (reason: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`shutting down: ${reason}`);
    if (idleTimer) clearTimeout(idleTimer);
    if (graceTimer) clearTimeout(graceTimer);
    for (const client of clients) {
      try {
        client.end();
      } catch {
        /* already gone */
      }
    }
    clients.clear();
    // server.close() waits for every open connection to end, and an idle
    // keep-alive socket will happily sit there for the keep-alive timeout. The
    // promise of this panel is that closing the window really does stop the
    // process, so drop the remaining sockets rather than waiting them out.
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resolveClosed();
  };

  const armIdleTimer = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (clients.size === 0) void shutdown('window closed');
    }, idleMs);
  };

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const auth = authorize({
      host: req.headers.host,
      origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
      headerToken: headerValue(req, TOKEN_HEADER),
      queryToken: url.searchParams.get('token'),
      port,
      expectedToken: token,
    });

    if (!auth.ok) {
      log(`rejected ${req.method} ${url.pathname}: ${auth.reason}`);
      res.writeHead(auth.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: auth.reason }));
      return;
    }

    // Server-sent events double as the heartbeat that tells us the window is
    // still open. No connections means nobody is looking, so we exit.
    if (url.pathname === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        ...securityHeaders(),
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ version: 1 })}\n\n`);
      clients.add(res);
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      const ping = setInterval(() => {
        try {
          res.write(`event: ping\ndata: ${Date.now()}\n\n`);
        } catch {
          /* closed */
        }
      }, 5000);
      if (typeof ping.unref === 'function') ping.unref();
      const onClose = (): void => {
        clearInterval(ping);
        clients.delete(res);
        if (clients.size === 0) armIdleTimer();
      };
      req.on('close', onClose);
      res.on('close', onClose);
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      let body: Record<string, unknown> = {};
      if (req.method === 'POST') {
        const raw = await readBody(req);
        if (raw === null) {
          // Answer, then close. Destroying the request before replying leaves a
          // client that is still uploading waiting for a response that never
          // arrives, which looks exactly like a hang.
          res.writeHead(413, {
            'content-type': 'application/json',
            connection: 'close',
            ...securityHeaders(),
          });
          res.end(JSON.stringify({ error: 'body too large' }));
          req.destroy();
          return;
        }
        if (raw.trim() !== '') {
          try {
            const parsed = JSON.parse(raw) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              body = parsed as Record<string, unknown>;
            }
          } catch {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid JSON body' }));
            return;
          }
        }
      }

      try {
        const result = await handleApi(req.method ?? 'GET', url.pathname, url.searchParams, body, deps);
        res.writeHead(result.status, { 'content-type': 'application/json', ...securityHeaders() });
        res.end(JSON.stringify(result.body));
      } catch (err) {
        log(`api error on ${url.pathname}: ${(err as Error).message}`);
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
      return;
    }

    if (req.method !== 'GET') {
      res.writeHead(405).end();
      return;
    }

    if (!uiDir) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('dev-library UI assets were not found next to the installed CLI.');
      return;
    }

    const asset = readAsset(uiDir, url.pathname);
    if (!asset) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    res.writeHead(200, {
      'content-type': asset.contentType,
      'cache-control': 'no-store',
      ...securityHeaders(),
    });
    res.end(asset.body);
  }

  const port = await listen(server, opts.port ?? 0);

  graceTimer = setTimeout(() => {
    if (clients.size === 0) void shutdown('no browser connected');
  }, graceMs);
  if (typeof graceTimer.unref === 'function') graceTimer.unref();

  return {
    url: `http://127.0.0.1:${port}/?token=${token}`,
    port,
    token,
    close: () => shutdown('closed by caller'),
    closed,
  };
}

function securityHeaders(): Record<string, string> {
  return {
    // The dashboard is entirely local: no remote script, style, font or
    // connection is ever needed, so the policy forbids all of them.
    'content-security-policy':
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
  };
}

function headerValue(req: http.IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** Read the body, or resolve null once it exceeds the cap. */
function readBody(req: http.IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    let data = '';
    let size = 0;
    let settled = false;
    const settle = (value: string | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      if (settled) return;
      size += Buffer.byteLength(chunk, 'utf8');
      if (size > MAX_BODY_BYTES) {
        // Stop reading but leave the socket alone: the caller replies first.
        req.pause();
        settle(null);
        return;
      }
      data += chunk;
    });
    req.on('end', () => settle(data));
    req.on('error', () => settle(data));
    req.on('aborted', () => settle(data));
  });
}

function listen(server: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    // 127.0.0.1 only: never 0.0.0.0, which would expose the control panel to
    // the local network.
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : port);
    });
  });
}
