import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildIco, pixelAt } from '../src/shortcut/ico.js';
import {
  APP_NAME,
  LINUX_ENTRY,
  createShortcuts,
  planShortcuts,
  removeShortcuts,
} from '../src/shortcut/index.js';
import { normalizePlatform, type OsContext } from '../src/os-context.js';

const HOST = normalizePlatform(process.platform);

const self = { nodePath: '/usr/local/bin/node', cliPath: '/opt/dev-library/dist/cli.js' };
let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devlib-shortcut-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const linux: OsContext = { platform: 'linux', homedir: '/home/ada', cwd: '/p', env: {} };
const mac: OsContext = { platform: 'darwin', homedir: '/Users/ada', cwd: '/p', env: {} };
const win: OsContext = {
  platform: 'win32',
  homedir: 'C:\\Users\\Ada',
  cwd: 'C:\\p',
  env: {
    USERPROFILE: 'C:\\Users\\Ada',
    APPDATA: 'C:\\Users\\Ada\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\Ada\\AppData\\Local',
  },
};

describe('icon', () => {
  it('writes a structurally valid 32x32 32bpp .ico', () => {
    const ico = buildIco();
    expect(ico.readUInt16LE(0)).toBe(0);
    expect(ico.readUInt16LE(2)).toBe(1); // type: icon
    expect(ico.readUInt16LE(4)).toBe(1); // one image
    expect(ico.readUInt8(6)).toBe(32); // width
    expect(ico.readUInt8(7)).toBe(32); // height
    expect(ico.readUInt16LE(12)).toBe(32); // bits per pixel
    const declared = ico.readUInt32LE(14);
    const offset = ico.readUInt32LE(18);
    expect(offset).toBe(22);
    expect(ico.length).toBe(offset + declared);
    expect(ico.readUInt32LE(offset)).toBe(40); // BITMAPINFOHEADER size
    expect(ico.readInt32LE(offset + 8)).toBe(64); // doubled height
  });

  it('draws transparent corners and opaque spines', () => {
    expect(pixelAt(0, 0).a).toBe(0);
    expect(pixelAt(31, 31).a).toBe(0);
    expect(pixelAt(10, 15)).toMatchObject({ r: 0x4f, g: 0x8c, b: 0xff, a: 255 });
    expect(pixelAt(20, 15)).toMatchObject({ r: 0x22, g: 0xc5, b: 0x8b, a: 255 });
    expect(pixelAt(16, 26)).toMatchObject({ a: 255 });
  });
});

describe('linux desktop entry', () => {
  it('plans an XDG entry with an absolute Exec line', () => {
    const plan = planShortcuts(linux, self, '/home/ada/.dev-library');
    const entry = plan.files.find((f) => f.path.endsWith(LINUX_ENTRY))!;
    expect(entry.path).toBe(`/home/ada/.local/share/applications/${LINUX_ENTRY}`);
    expect(entry.executable).toBe(true);
    expect(entry.content).toContain('[Desktop Entry]');
    expect(entry.content).toContain(`Name=${APP_NAME}`);
    expect(entry.content).toContain('Exec=/usr/local/bin/node /opt/dev-library/dist/cli.js ui');
    expect(entry.content).toContain('Terminal=false');
    expect(entry.content).toContain('Categories=Development;Utility;');
    expect(entry.content).toContain('Icon=/home/ada/.dev-library/icons/dev-library.svg');
  });

  it('ships an SVG icon and no PowerShell', () => {
    const plan = planShortcuts(linux, self, '/home/ada/.dev-library');
    expect(plan.files.some((f) => f.path.endsWith('dev-library.svg'))).toBe(true);
    expect(plan.powershell).toEqual([]);
  });

  it.skipIf(HOST === 'win32')('adds a Desktop copy only when a Desktop directory exists', () => {
    const withoutDesktop = planShortcuts({ ...linux, homedir: tmp }, self, path.join(tmp, '.dev-library'));
    expect(withoutDesktop.files.filter((f) => f.path.endsWith(LINUX_ENTRY))).toHaveLength(1);

    fs.mkdirSync(path.join(tmp, 'Desktop'), { recursive: true });
    const withDesktop = planShortcuts({ ...linux, homedir: tmp }, self, path.join(tmp, '.dev-library'));
    expect(withDesktop.files.filter((f) => f.path.endsWith(LINUX_ENTRY))).toHaveLength(2);
    expect(withDesktop.removable).toContain(path.join(tmp, 'Desktop', LINUX_ENTRY));
  });
});

describe('windows shortcut', () => {
  it('uses a hidden VBS launcher so no console window flashes', () => {
    const plan = planShortcuts(win, self, 'C:\\Users\\Ada\\AppData\\Local\\dev-library');
    const vbs = plan.files.find((f) => f.kind === 'vbs-launcher')!;
    expect(vbs.path).toBe('C:\\Users\\Ada\\AppData\\Local\\dev-library\\dev-library-ui.vbs');
    expect(vbs.content).toContain('CreateObject("WScript.Shell")');
    // The trailing 0 is the window style: hidden.
    expect(vbs.content).toContain(', 0, False');
    expect(vbs.content).toContain('/usr/local/bin/node');
    expect(vbs.content).toContain('\r\n');
  });

  it('writes a real .ico rather than relying on an SVG', () => {
    const plan = planShortcuts(win, self, 'C:\\d');
    const icon = plan.files.find((f) => f.kind === 'icon')!;
    expect(icon.path.endsWith('.ico')).toBe(true);
    expect(icon.bytes).toBeInstanceOf(Buffer);
    expect(icon.content).toBeNull();
  });

  it('creates both Desktop and Start Menu shortcuts via WScript.Shell', () => {
    const plan = planShortcuts(win, self, 'C:\\d');
    expect(plan.powershell).toHaveLength(2);
    expect(plan.powershell[0]).toContain('WScript.Shell');
    expect(plan.powershell[0]).toContain('CreateShortcut');
    expect(plan.powershell[0]).toContain('wscript.exe');
    expect(plan.powershell[0]).toContain('IconLocation');
    expect(plan.removable.some((r) => r.includes('Desktop') && r.endsWith('.lnk'))).toBe(true);
    expect(plan.removable.some((r) => r.includes('Start Menu') && r.endsWith('.lnk'))).toBe(true);
  });

  it('never requires an admin-only symlink', () => {
    const plan = planShortcuts(win, self, 'C:\\d');
    const text = [...plan.powershell, ...plan.files.map((f) => f.content ?? '')].join('\n');
    expect(text.toLowerCase()).not.toContain('mklink');
    expect(text.toLowerCase()).not.toContain('new-item -itemtype symboliclink');
  });

  it('escapes quotes safely in the VBS literal', () => {
    const plan = planShortcuts(
      win,
      { nodePath: 'C:\\Program Files\\nodejs\\node.exe', cliPath: 'C:\\a b\\cli.js' },
      'C:\\d',
    );
    const vbs = plan.files.find((f) => f.kind === 'vbs-launcher')!;
    expect(vbs.content).toContain('""C:\\Program Files\\nodejs\\node.exe""');
  });
});

describe('macOS app bundle', () => {
  it('plans a minimal .app invoking devlib ui', () => {
    const plan = planShortcuts(mac, self, '/Users/ada/.dev-library');
    const paths = plan.files.map((f) => f.path);
    expect(paths).toContain(`/Users/ada/Applications/${APP_NAME}.app/Contents/Info.plist`);
    expect(paths).toContain(`/Users/ada/Applications/${APP_NAME}.app/Contents/MacOS/dev-library`);
    expect(paths).toContain(`/Users/ada/Applications/${APP_NAME}.app/Contents/Resources/icon.svg`);
    expect(paths).toContain(`/Users/ada/Applications/${APP_NAME}.app/Contents/PkgInfo`);

    const script = plan.files.find((f) => f.path.endsWith('MacOS/dev-library'))!;
    expect(script.executable).toBe(true);
    expect(script.content).toContain('#!/bin/sh');
    expect(script.content).toContain('/usr/local/bin/node /opt/dev-library/dist/cli.js ui');

    const plist = plan.files.find((f) => f.path.endsWith('Info.plist'))!;
    expect(plist.content).toContain('<key>CFBundleExecutable</key><string>dev-library</string>');
    expect(plist.content).toContain('CFBundleIdentifier');
  });

  it('removes the whole bundle directory on reset', () => {
    const plan = planShortcuts(mac, self, '/Users/ada/.dev-library');
    expect(plan.removable).toContain(`/Users/ada/Applications/${APP_NAME}.app`);
  });
});

describe('create and remove on this machine', () => {
  /** A context matching the host, so planned paths match the real filesystem. */
  function hostCtx(): OsContext {
    return {
      platform: HOST,
      homedir: tmp,
      cwd: tmp,
      env: {
        USERPROFILE: tmp,
        APPDATA: path.join(tmp, 'AppData', 'Roaming'),
        LOCALAPPDATA: path.join(tmp, 'AppData', 'Local'),
        XDG_DATA_HOME: path.join(tmp, '.local', 'share'),
      },
    };
  }

  it('writes every planned file and removes them all again', async () => {
    const ctx = hostCtx();
    const dataDir = path.join(tmp, '.dev-library');
    fs.mkdirSync(path.join(tmp, 'Desktop'), { recursive: true });

    const planned = planShortcuts(ctx, self, dataDir);
    const result = await createShortcuts(ctx, self, dataDir);

    // Every file we planned to write exists, whatever this platform's shape is.
    for (const file of planned.files) {
      expect(fs.existsSync(file.path), file.path).toBe(true);
    }
    expect(result.created.length).toBeGreaterThan(0);
    for (const file of planned.files.filter((f) => f.executable)) {
      expect(fs.statSync(file.path).mode & 0o111, file.path).toBeGreaterThan(0);
    }

    removeShortcuts(ctx, self, dataDir);
    for (const target of planned.removable) {
      expect(fs.existsSync(target), target).toBe(false);
    }
  });

  it('writes a .desktop entry and an svg icon on linux', async () => {
    if (HOST !== 'linux') return;
    const ctx = hostCtx();
    const dataDir = path.join(tmp, '.dev-library');
    fs.mkdirSync(path.join(tmp, 'Desktop'), { recursive: true });
    const result = await createShortcuts(ctx, self, dataDir);
    expect(result.failed).toEqual([]);
    expect(result.usedPowershell).toBe(false);
    expect(fs.existsSync(path.join(tmp, '.local', 'share', 'applications', LINUX_ENTRY))).toBe(true);
    expect(fs.existsSync(path.join(tmp, 'Desktop', LINUX_ENTRY))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'icons', 'dev-library.svg'))).toBe(true);
  });

  it('removing twice is harmless', () => {
    expect(removeShortcuts(hostCtx(), self, path.join(tmp, '.dev-library'))).toEqual([]);
  });
});
