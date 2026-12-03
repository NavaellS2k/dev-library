// Report the measured numbers the README quotes: MCP schema size, UI bundle
// size and CLI startup. Everything here is measured, not asserted.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'dist', 'cli.js');

if (!fs.existsSync(cli)) {
  console.error('dist/cli.js not found. Run "npm run build" first.');
  process.exit(1);
}

function dirBytes(dir) {
  if (!fs.existsSync(dir)) return 0;
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile())
    .reduce((sum, e) => sum + fs.statSync(path.join(dir, e.name)).size, 0);
}

/** Speak real JSON-RPC to `devlib serve` and measure the tools/list payload. */
function measureSchema(timeoutMs = 30_000) {
  return new Promise((resolve) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'devlib-measure-'));
    const child = spawn(process.execPath, [cli, 'serve'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, HOME: home, USERPROFILE: home, DEVLIB_HOME: path.join(home, 'data') },
    });

    let buffer = '';
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      fs.rmSync(home, { recursive: true, force: true });
      resolve(value);
    };
    const timer = setTimeout(() => done({ error: `timed out after ${timeoutMs}ms` }), timeoutMs);

    const send = (payload) => child.stdin.write(`${JSON.stringify(payload)}\n`);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let i = buffer.indexOf('\n');
      while (i !== -1) {
        const line = buffer.slice(0, i).trim();
        buffer = buffer.slice(i + 1);
        i = buffer.indexOf('\n');
        if (line === '') continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1) {
          send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        } else if (msg.id === 2) {
          const payload = JSON.stringify(msg.result);
          done({
            chars: payload.length,
            estimatedTokens: Math.ceil(payload.length / 4),
            tools: msg.result.tools.map((t) => t.name),
            protocolNegotiated: true,
          });
        }
      }
    });
    child.on('error', (err) => done({ error: err.message }));

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2026-07-28',
        capabilities: {},
        clientInfo: { name: 'measure', version: '1' },
      },
    });
  });
}

/** Median and fastest wall time of spawning a command a handful of times. */
function timeSpawn(args, runs = 7) {
  const timings = [];
  for (let i = 0; i < runs; i += 1) {
    const started = process.hrtime.bigint();
    spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000 });
    timings.push(Number(process.hrtime.bigint() - started) / 1e6);
  }
  timings.sort((a, b) => a - b);
  return {
    fastest: Number(timings[0].toFixed(1)),
    median: Number(timings[Math.floor(timings.length / 2)].toFixed(1)),
  };
}

const trivial = path.join(os.tmpdir(), `devlib-floor-${process.pid}.mjs`);
fs.writeFileSync(trivial, 'process.exitCode = 0;\n');

const mcpSchema = await measureSchema();
timeSpawn([cli, '--help'], 2); // warm the file cache
const startup = timeSpawn([cli, '--help']);
const nodeFloor = timeSpawn([trivial]);
fs.rmSync(trivial, { force: true });

console.log(
  JSON.stringify(
    {
      mcpSchema,
      uiBundleKB: Number((dirBytes(path.join(root, 'dist', 'ui')) / 1024).toFixed(1)),
      cliBundleKB: Number((dirBytes(path.join(root, 'dist')) / 1024).toFixed(1)),
      startupMs: startup,
      nodeFloorMs: nodeFloor,
      // Overhead is taken from the fastest of each series. Medians on a loaded
      // machine are dominated by scheduler noise, which can make the bare-node
      // floor look slower than the CLI and the difference meaningless.
      devlibOverheadMs: Number((startup.fastest - nodeFloor.fastest).toFixed(1)),
      cpus: os.availableParallelism?.() ?? os.cpus().length,
      loadavg: os.loadavg().map((n) => Number(n.toFixed(2))),
    },
    null,
    2,
  ),
);

if (mcpSchema.error) process.exitCode = 1;
if (mcpSchema.estimatedTokens >= 350) {
  console.error(`MCP schema is ${mcpSchema.estimatedTokens} tokens, over the 350 budget.`);
  process.exitCode = 1;
}
