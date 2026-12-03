import path from 'node:path';
import { openPanel } from '../ui/browser.js';
import { startUiServer } from '../ui/server.js';
import { resolveUiDir } from '../ui/static.js';
import { bullet, kv, style, type Runtime } from '../runtime.js';

export interface UiOptions {
  port: number | null;
  noOpen: boolean;
}

/**
 * Launch the control panel.
 *
 * The server exits ten seconds after the window closes, so an open dashboard
 * costs memory only while it is actually on screen and there is no daemon left
 * behind afterwards.
 */
export async function runUi(
  rt: Runtime,
  opts: UiOptions,
  out: (line: string) => void,
): Promise<number> {
  const uiDir = resolveUiDir();
  if (!uiDir) {
    out(style.red('The dashboard assets could not be found next to the installed CLI.'));
    out(style.dim('Re-run the build (npm run build) or reinstall dev-library.'));
    return 1;
  }

  const handle = await startUiServer({
    ctx: rt.ctx,
    dataDir: rt.dataDir,
    ...(opts.port !== null ? { port: opts.port } : {}),
    uiDir,
    onLog: (message) => out(style.dim(`  ${message}`)),
  });

  out(style.bold('dev-library control panel'));
  out(kv('url', handle.url));
  out(kv('bound to', `127.0.0.1:${handle.port} (loopback only)`));

  if (opts.noOpen) {
    out(bullet(style.dim('not opening a browser (--no-open); paste the url above')));
  } else {
    const plan = openPanel(rt.ctx, handle.url, path.join(rt.paths.root, 'browser-profile'));
    if (plan.mode === 'app') {
      out(bullet(`opened in app mode: ${style.dim(plan.command ?? '')}`));
    } else if (plan.mode === 'default-browser') {
      out(bullet('opened in your default browser'));
    } else {
      out(bullet(style.yellow('could not open a browser automatically; paste the url above')));
    }
  }
  out(style.dim('  The server shuts down ten seconds after the window closes.'));

  await handle.closed;
  return 0;
}
