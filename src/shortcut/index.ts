import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { quoteArg, type SelfPaths } from '../bridges/self.js';
import { atomicWrite, ensureDir, exists, isDir } from '../fsx.js';
import type { OsContext } from '../os-context.js';
import { pathFor } from '../os-context.js';
import { applicationsDir, dataPaths, desktopDir } from '../paths.js';
import { buildIco } from './ico.js';

export type ShortcutKind = 'desktop-entry' | 'vbs-launcher' | 'lnk' | 'app-bundle' | 'icon' | 'script';

export interface PlannedFile {
  path: string;
  /** Text content, or null when the file is binary (see `bytes`). */
  content: string | null;
  bytes?: Buffer;
  kind: ShortcutKind;
  executable?: boolean;
}

export interface ShortcutPlan {
  files: PlannedFile[];
  /** PowerShell invocations needed to create .lnk files on Windows. */
  powershell: string[];
  /** Paths `devlib reset` should delete. */
  removable: string[];
}

export const APP_NAME = 'Dev Library';
export const LINUX_ENTRY = 'dev-library.desktop';

const SVG_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <rect width="64" height="64" rx="14" fill="#10131a"/>
  <path d="M14 18h10a10 10 0 0 1 10 10v18H24a10 10 0 0 1-10-10V18z" fill="#4f8cff"/>
  <path d="M34 18h10a10 10 0 0 1 10 10v18H44a10 10 0 0 1-10-10V18z" fill="#22c58b" opacity="0.9"/>
  <rect x="14" y="48" width="36" height="4" rx="2" fill="#5a6472"/>
</svg>
`;

/**
 * Work out every file the desktop shortcut needs, without touching the disk.
 *
 * Planning and writing are separate so the generated content can be asserted in
 * tests for all three platforms from one machine.
 */
export function planShortcuts(ctx: OsContext, self: SelfPaths, dataDir: string): ShortcutPlan {
  const p = pathFor(ctx);
  const paths = dataPaths(dataDir, ctx);
  const files: PlannedFile[] = [];
  const powershell: string[] = [];
  const removable: string[] = [];

  if (ctx.platform === 'win32') {
    const icoPath = p.join(paths.icons, 'dev-library.ico');
    files.push({ path: icoPath, content: null, bytes: buildIco(), kind: 'icon' });

    // A .vbs launcher run through wscript.exe starts the CLI with no console
    // window at all, which is the only way to avoid a black cmd window
    // flashing up every time the shortcut is used.
    const vbsPath = p.join(paths.root, 'dev-library-ui.vbs');
    const vbs = [
      "' dev-library UI launcher. Started hidden so no console window appears.",
      'Set shell = CreateObject("WScript.Shell")',
      `shell.Run "${escapeVbs(self.nodePath)} ${escapeVbs(self.cliPath)} ui", 0, False`,
      '',
    ].join('\r\n');
    files.push({ path: vbsPath, content: vbs, kind: 'vbs-launcher' });

    for (const dir of [desktopDir(ctx), applicationsDir(ctx)]) {
      const lnk = p.join(dir, `${APP_NAME}.lnk`);
      removable.push(lnk);
      powershell.push(
        [
          '$ws = New-Object -ComObject WScript.Shell',
          `$sc = $ws.CreateShortcut(${psQuote(lnk)})`,
          '$sc.TargetPath = "wscript.exe"',
          `$sc.Arguments = ${psQuote(`"${vbsPath}"`)}`,
          `$sc.IconLocation = ${psQuote(icoPath)}`,
          '$sc.Description = "Open the dev-library control panel"',
          `$sc.WorkingDirectory = ${psQuote(paths.root)}`,
          '$sc.Save()',
        ].join('; '),
      );
    }
    removable.push(vbsPath, icoPath);
    return { files, powershell, removable };
  }

  if (ctx.platform === 'darwin') {
    const appDir = p.join(applicationsDir(ctx), `${APP_NAME}.app`);
    const script = [
      '#!/bin/sh',
      '# dev-library control panel launcher',
      `exec ${quoteArg(self.nodePath)} ${quoteArg(self.cliPath)} ui`,
      '',
    ].join('\n');
    files.push({
      path: p.join(appDir, 'Contents', 'MacOS', 'dev-library'),
      content: script,
      kind: 'app-bundle',
      executable: true,
    });
    files.push({
      path: p.join(appDir, 'Contents', 'Info.plist'),
      content: infoPlist(),
      kind: 'app-bundle',
    });
    files.push({
      path: p.join(appDir, 'Contents', 'Resources', 'icon.svg'),
      content: SVG_ICON,
      kind: 'icon',
    });
    files.push({ path: p.join(appDir, 'Contents', 'PkgInfo'), content: 'APPL????', kind: 'app-bundle' });
    removable.push(appDir);
    return { files, powershell, removable };
  }

  // Linux: an XDG desktop entry, plus a copy on the Desktop when there is one.
  const iconPath = p.join(paths.icons, 'dev-library.svg');
  files.push({ path: iconPath, content: SVG_ICON, kind: 'icon' });

  const entry = [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${APP_NAME}`,
    'Comment=Local AI skill, plugin and MCP control plane',
    `Exec=${quoteArg(self.nodePath)} ${quoteArg(self.cliPath)} ui`,
    `Icon=${iconPath}`,
    'Terminal=false',
    'Categories=Development;Utility;',
    'StartupNotify=false',
    'Keywords=MCP;AI;skills;',
    '',
  ].join('\n');

  const appsEntry = p.join(applicationsDir(ctx), LINUX_ENTRY);
  files.push({ path: appsEntry, content: entry, kind: 'desktop-entry', executable: true });
  removable.push(appsEntry, iconPath);

  const desktop = desktopDir(ctx);
  if (isDir(desktop)) {
    const desktopEntry = p.join(desktop, LINUX_ENTRY);
    files.push({ path: desktopEntry, content: entry, kind: 'desktop-entry', executable: true });
    removable.push(desktopEntry);
  }

  return { files, powershell, removable };
}

function infoPlist(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>CFBundleName</key><string>Dev Library</string>',
    '  <key>CFBundleDisplayName</key><string>Dev Library</string>',
    '  <key>CFBundleIdentifier</key><string>dev.library.panel</string>',
    '  <key>CFBundleVersion</key><string>1</string>',
    '  <key>CFBundleShortVersionString</key><string>1.0</string>',
    '  <key>CFBundlePackageType</key><string>APPL</string>',
    '  <key>CFBundleExecutable</key><string>dev-library</string>',
    '  <key>CFBundleIconFile</key><string>icon</string>',
    '  <key>LSUIElement</key><false/>',
    '  <key>LSMinimumSystemVersion</key><string>11.0</string>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function escapeVbs(value: string): string {
  // Inside a VBScript double-quoted literal, a quote is doubled. Our outer
  // string already wraps the path in quotes for the shell.
  return `""${value.replace(/"/g, '""')}""`;
}

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export interface ShortcutResult {
  created: string[];
  failed: { path: string; error: string }[];
  /** True when .lnk creation was attempted via PowerShell. */
  usedPowershell: boolean;
}

/** Write the planned files and, on Windows, create the .lnk shortcuts. */
export async function createShortcuts(
  ctx: OsContext,
  self: SelfPaths,
  dataDir: string,
): Promise<ShortcutResult> {
  const plan = planShortcuts(ctx, self, dataDir);
  const created: string[] = [];
  const failed: { path: string; error: string }[] = [];

  for (const file of plan.files) {
    try {
      ensureDir(path.dirname(file.path));
      if (file.bytes) {
        fs.writeFileSync(file.path, file.bytes);
      } else {
        atomicWrite(file.path, file.content ?? '');
      }
      if (file.executable) fs.chmodSync(file.path, 0o755);
      created.push(file.path);
    } catch (err) {
      failed.push({ path: file.path, error: (err as Error).message });
    }
  }

  for (const script of plan.powershell) {
    const result = await runPowershell(script);
    if (result === null) {
      created.push(...plan.removable.filter((r) => r.endsWith('.lnk')));
    } else {
      failed.push({ path: 'shortcut.lnk', error: result });
    }
  }

  return { created, failed, usedPowershell: plan.powershell.length > 0 };
}

/** Delete every file the shortcut created. */
export function removeShortcuts(ctx: OsContext, self: SelfPaths, dataDir: string): string[] {
  const plan = planShortcuts(ctx, self, dataDir);
  const removed: string[] = [];
  for (const target of plan.removable) {
    if (!exists(target)) continue;
    try {
      fs.rmSync(target, { recursive: true, force: true });
      removed.push(target);
    } catch {
      /* leave it; reported as not removed */
    }
  }
  return removed;
}

function runPowershell(script: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout: 15000, windowsHide: true },
      (err) => resolve(err ? err.message : null),
    );
  });
}
