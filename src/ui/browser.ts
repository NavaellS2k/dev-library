import { spawn } from 'node:child_process';
import { isFile } from '../fsx.js';
import type { OsContext } from '../os-context.js';
import { envGet, pathFor } from '../os-context.js';

/**
 * Chromium-based browsers, in preference order, with their app-mode flag.
 *
 * App mode gives a frameless window with no tabs or address bar, which is what
 * makes a local web page feel like a desktop app without shipping Electron.
 */
export function chromiumCandidates(ctx: OsContext): string[] {
  const p = pathFor(ctx);
  if (ctx.platform === 'win32') {
    const programFiles = envGet(ctx, 'ProgramFiles') ?? 'C:\\Program Files';
    const programFilesX86 = envGet(ctx, 'ProgramFiles(x86)') ?? 'C:\\Program Files (x86)';
    const localAppData = envGet(ctx, 'LOCALAPPDATA') ?? p.join(ctx.homedir, 'AppData', 'Local');
    return [
      p.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      p.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      p.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      p.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      p.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      p.join(programFiles, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      p.join(programFiles, 'Chromium', 'Application', 'chrome.exe'),
    ];
  }
  if (ctx.platform === 'darwin') {
    return [
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
  }
  return [
    '/usr/bin/microsoft-edge',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/brave-browser',
    '/snap/bin/chromium',
    '/var/lib/flatpak/exports/bin/com.google.Chrome',
  ];
}

export function findChromium(ctx: OsContext): string | null {
  return chromiumCandidates(ctx).find((candidate) => isFile(candidate)) ?? null;
}

export interface LaunchPlan {
  mode: 'app' | 'default-browser' | 'manual';
  command: string | null;
  args: string[];
}

/**
 * Decide how to open the panel without launching anything.
 *
 * `browserPath` is injectable: by default we probe the real filesystem, but a
 * caller (or a test) can pass an explicit path, or null to force the
 * default-browser fallback, so the decision is verifiable without depending on
 * which browsers happen to be installed.
 */
export function planLaunch(
  ctx: OsContext,
  url: string,
  profileDir: string,
  browserPath?: string | null,
): LaunchPlan {
  const chromium = browserPath === undefined ? findChromium(ctx) : browserPath;
  if (chromium) {
    return {
      mode: 'app',
      command: chromium,
      args: [
        `--app=${url}`,
        `--user-data-dir=${profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1280,860',
      ],
    };
  }
  if (ctx.platform === 'darwin') return { mode: 'default-browser', command: 'open', args: [url] };
  if (ctx.platform === 'win32') {
    return { mode: 'default-browser', command: 'cmd.exe', args: ['/c', 'start', '', url] };
  }
  return { mode: 'default-browser', command: 'xdg-open', args: [url] };
}

/** Open the control panel, detached so the CLI is not its parent. */
export function openPanel(
  ctx: OsContext,
  url: string,
  profileDir: string,
  browserPath?: string | null,
): LaunchPlan {
  const plan = planLaunch(ctx, url, profileDir, browserPath);
  if (!plan.command) return { ...plan, mode: 'manual' };
  try {
    const child = spawn(plan.command, plan.args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
    return plan;
  } catch {
    return { mode: 'manual', command: null, args: [] };
  }
}
