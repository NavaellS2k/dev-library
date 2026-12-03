import { describe, expect, it } from 'vitest';
import { parse as parseToml } from 'smol-toml';
import {
  findServerBlock,
  removeServerBlock,
  renderServerBlock,
  serverNames,
  upsertServerBlock,
} from '../src/toml-edit.js';
import type { ServerDef } from '../src/types.js';

const stdio: ServerDef = {
  transport: 'stdio',
  command: 'node',
  args: ['/abs/cli.js', 'serve'],
  env: { DEVLIB_MODE: 'router' },
};

const CODEX = `# Codex configuration
model = "o3"

# My notes about approvals
approval_policy = "on-request"

[mcp_servers.github]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-github"]

# keep this comment
[mcp_servers.filesystem]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
`;

describe('renderServerBlock', () => {
  it('renders stdio with args and env', () => {
    const out = renderServerBlock('dev-library', stdio);
    expect(out).toContain('[mcp_servers.dev-library]');
    expect(out).toContain('command = "node"');
    expect(out).toContain('args = ["/abs/cli.js", "serve"]');
    expect(out).toContain('env = { DEVLIB_MODE = "router" }');
  });

  it('prefers the resolved absolute binary path', () => {
    const out = renderServerBlock('dev-library', {
      ...stdio,
      resolvedBinaryPath: '/usr/local/bin/node',
    });
    expect(out).toContain('command = "/usr/local/bin/node"');
  });

  it('renders http servers', () => {
    const out = renderServerBlock('remote', {
      transport: 'http',
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer x' },
    });
    expect(out).toContain('url = "https://example.com/mcp"');
    expect(out).toContain('headers = { Authorization = "Bearer x" }');
  });

  it('emits tool gating arrays', () => {
    const out = renderServerBlock('x', stdio, { disabledTools: ['a', 'b'] });
    expect(out).toContain('disabled_tools = ["a", "b"]');
  });

  it('quotes names that are not bare keys', () => {
    expect(renderServerBlock('my.server', stdio)).toContain('[mcp_servers."my.server"]');
  });
});

describe('findServerBlocks', () => {
  it('lists existing servers', () => {
    expect(serverNames(CODEX)).toEqual(['github', 'filesystem']);
  });

  it('bounds a block at the next header', () => {
    const block = findServerBlock(CODEX, 'github')!;
    const text = CODEX.slice(block.start, block.end);
    expect(text).toContain('server-github');
    expect(text).not.toContain('server-filesystem');
  });
});

describe('upsertServerBlock', () => {
  it('appends a new server and preserves all comments', () => {
    const out = upsertServerBlock(CODEX, 'dev-library', stdio);
    expect(out).toContain('# Codex configuration');
    expect(out).toContain('# My notes about approvals');
    expect(out).toContain('# keep this comment');
    const parsed = parseToml(out) as {
      mcp_servers: Record<string, { command: string }>;
      model: string;
    };
    expect(Object.keys(parsed.mcp_servers).sort()).toEqual([
      'dev-library',
      'filesystem',
      'github',
    ]);
    expect(parsed.mcp_servers['dev-library']!.command).toBe('node');
    expect(parsed.model).toBe('o3');
  });

  it('replaces an existing server without touching its neighbours', () => {
    const out = upsertServerBlock(CODEX, 'github', {
      transport: 'stdio',
      command: 'bun',
      args: ['x'],
      env: {},
    });
    expect(out).toContain('# keep this comment');
    const parsed = parseToml(out) as { mcp_servers: Record<string, { command: string; args?: string[] }> };
    expect(parsed.mcp_servers['github']!.command).toBe('bun');
    expect(parsed.mcp_servers['filesystem']!.command).toBe('npx');
    expect(Object.keys(parsed.mcp_servers)).toHaveLength(2);
  });

  it('is idempotent', () => {
    const once = upsertServerBlock(CODEX, 'dev-library', stdio);
    expect(upsertServerBlock(once, 'dev-library', stdio)).toBe(once);
  });

  it('works on an empty document', () => {
    const out = upsertServerBlock('', 'dev-library', stdio);
    const parsed = parseToml(out) as { mcp_servers: Record<string, unknown> };
    expect(parsed.mcp_servers['dev-library']).toBeTruthy();
  });

  it('preserves CRLF line endings', () => {
    const crlf = CODEX.replace(/\n/g, '\r\n');
    const out = upsertServerBlock(crlf, 'dev-library', stdio);
    expect(out).toContain('\r\n');
    expect(out).not.toMatch(/[^\r]\n/);
    const parsed = parseToml(out) as { mcp_servers: Record<string, unknown> };
    expect(parsed.mcp_servers['dev-library']).toBeTruthy();
  });
});

describe('removeServerBlock', () => {
  it('removes only the named block', () => {
    const out = removeServerBlock(CODEX, 'github');
    const parsed = parseToml(out) as { mcp_servers: Record<string, unknown>; model: string };
    expect(Object.keys(parsed.mcp_servers)).toEqual(['filesystem']);
    expect(parsed.model).toBe('o3');
    expect(out).toContain('# keep this comment');
  });

  it('is a no-op for an unknown block', () => {
    expect(removeServerBlock(CODEX, 'nope')).toBe(CODEX);
  });

  it('round-trips add then remove to an equivalent document', () => {
    const added = upsertServerBlock(CODEX, 'dev-library', stdio);
    const removed = removeServerBlock(added, 'dev-library');
    expect(parseToml(removed)).toEqual(parseToml(CODEX));
  });

  it('does not strip the preceding comment when removing the last block', () => {
    const added = upsertServerBlock(CODEX, 'dev-library', stdio);
    const removed = removeServerBlock(added, 'dev-library');
    expect(removed).toContain('# keep this comment');
  });
});
