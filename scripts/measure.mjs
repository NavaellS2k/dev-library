// Report the measured numbers the README and the final report quote.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'dist', 'cli.js');

function dirBytes(dir) {
  if (!fs.existsSync(dir)) return 0;
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile())
    .reduce((sum, e) => sum + fs.statSync(path.join(dir, e.name)).size, 0);
}

// MCP tool schema size, measured from the real tools/list payload.
const toolsModule = await import(path.join(root, 'dist', 'cli.js')).catch(() => null);
const schema = spawnSync(process.execPath, ['-e', `
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, [${JSON.stringify(cli)}, 'serve'], { stdio: ['pipe','pipe','pipe'] });
  let buf = '';
  child.stdout.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\\n')) !== -1) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id === 1) {
        child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/list',params:{}}) + '\\n');
      } else if (msg.id === 2) {
        const payload = JSON.stringify(msg.result);
        console.log(JSON.stringify({ chars: payload.length, tokens: Math.ceil(payload.length / 4), tools: msg.result.tools.map(t => t.name) }));
        child.kill();
        process.exit(0);
      }
    }
  });
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2026-07-28',capabilities:{},clientInfo:{name:'measure',version:'1'}}}) + '\\n');
  setTimeout(() => { console.log('{}'); process.exit(1); }, 10000);
`], { encoding: 'utf8' });

const measured = JSON.parse((schema.stdout || '{}').trim().split('\n').pop() || '{}');

// CLI startup: time `--help`, which is the cheapest real invocation.
const runs = [];
for (let i = 0; i < 7; i += 1) {
  const started = process.hrtime.bigint();
  spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  runs.push(Number(process.hrtime.bigint() - started) / 1e6);
}
runs.sort((a, b) => a - b);

console.log(JSON.stringify({
  mcpSchema: measured,
  uiBundleKB: Number((dirBytes(path.join(root, 'dist', 'ui')) / 1024).toFixed(1)),
  cliBundleKB: Number((dirBytes(path.join(root, 'dist')) / 1024).toFixed(1)),
  startupMs: { fastest: Number(runs[0].toFixed(1)), median: Number(runs[3].toFixed(1)) },
}, null, 2));
