/**
 * Write package.json's version into src/version.ts.
 *
 * The CLI cannot read package.json at runtime without paying a file read on
 * the startup path, so the version is a literal in the source. That makes it a
 * second place to edit, and `npm version` does not know about it -- 0.1.1 was
 * built with 0.1.0 baked in before this existed. npm runs the `version`
 * lifecycle script in the middle of `npm version`, between the bump and the
 * commit, so hooking it there keeps the two in step with nothing to remember.
 *
 * The integration suite asserts `devlib --version` equals package.json's
 * version, so a drift still fails the build rather than shipping.
 */
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

const root = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');
const target = path.join(root, 'src', 'version.ts');

const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
if (typeof version !== 'string' || !/^\d+\.\d+\.\d+/.test(version)) {
  throw new Error(`package.json has no usable version: ${JSON.stringify(version)}`);
}

const next = `export const VERSION = '${version}';\n`;
const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
if (current === next) {
  console.log(`src/version.ts already at ${version}`);
} else {
  fs.writeFileSync(target, next);
  console.log(`src/version.ts -> ${version}`);
}
