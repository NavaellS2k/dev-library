// A real MCP stdio server used by the probe tests. Behaviour is driven by env:
//   MOCK_MODE=ok              normal initialize + tools/list
//   MOCK_MODE=crash           write to stderr and exit non-zero
//   MOCK_MODE=old-protocol    reject anything newer than 2025-11-25
//   MOCK_MODE=hang            accept input and never answer
//   MOCK_MODE=tools-error     initialize fine, fail tools/list
const mode = process.env.MOCK_MODE ?? 'ok';

if (mode === 'crash') {
  process.stderr.write('mock: missing dependency "foo"\n');
  process.exit(3);
}

const TOOLS = [
  { name: 'beta_tool', description: 'Second tool for testing.', inputSchema: { type: 'object', properties: { x: { type: 'string' } } } },
  { name: 'alpha_tool', description: 'First tool for testing.', inputSchema: { type: 'object', properties: {} } },
];

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i = buf.indexOf('\n');
  while (i !== -1) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (line !== '') handle(line);
    i = buf.indexOf('\n');
  }
});

function handle(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (mode === 'hang') return;

  if (msg.method === 'initialize') {
    process.stderr.write('mock: starting up\n');
    const requested = msg.params?.protocolVersion;
    if (mode === 'old-protocol' && requested !== '2025-11-25') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `Unsupported protocol version: ${requested}` } });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: requested,
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-stdio', version: '1.0.0' },
      },
    });
    return;
  }
  if (msg.method === 'tools/list') {
    if (mode === 'tools-error') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'tool registry unavailable' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
  }
}
