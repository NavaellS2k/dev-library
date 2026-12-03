// Copy the static dashboard next to the bundled CLI, and enforce its size budget.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'ui');
const dest = path.join(root, 'dist', 'ui');
const LIMIT_BYTES = 200 * 1024;

fs.rmSync(dest, { recursive: true, force: true });
fs.mkdirSync(dest, { recursive: true });

let total = 0;
const copied = [];
for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
  if (entry.isDirectory()) continue;
  const from = path.join(src, entry.name);
  const to = path.join(dest, entry.name);
  fs.copyFileSync(from, to);
  const size = fs.statSync(to).size;
  total += size;
  copied.push(`${entry.name} ${(size / 1024).toFixed(1)} KB`);
}

const kb = (total / 1024).toFixed(1);
console.log(`ui: ${copied.join(', ')}`);
console.log(`ui bundle total: ${kb} KB (limit ${(LIMIT_BYTES / 1024).toFixed(0)} KB)`);

if (total > LIMIT_BYTES) {
  console.error(`UI bundle is ${kb} KB, over the ${(LIMIT_BYTES / 1024).toFixed(0)} KB budget.`);
  process.exit(1);
}
