import { describe, expect, it } from 'vitest';
import {
  maskComments,
  objectAtPath,
  parseJsonc,
  removeJsonMember,
  rootObject,
  upsertJsonMember,
} from '../src/jsonc.js';

describe('maskComments', () => {
  it('preserves offsets exactly', () => {
    const src = '{\n  // hi\n  "a": 1 /* x */\n}';
    const masked = maskComments(src);
    expect(masked.length).toBe(src.length);
    expect(masked).not.toContain('hi');
    expect(masked).toContain('"a"');
  });

  it('does not treat // inside a string as a comment', () => {
    const src = '{"url": "https://example.com/a"}';
    expect(maskComments(src)).toBe(src);
  });

  it('keeps newlines inside block comments', () => {
    const src = '{\n/* a\nb */\n"k":1}';
    const masked = maskComments(src);
    expect(masked.split('\n').length).toBe(src.split('\n').length);
  });
});

describe('parseJsonc', () => {
  it('parses comments and trailing commas', () => {
    const src = `{
      // leading
      "servers": {
        "a": { "command": "node", }, /* trailing */
      },
    }`;
    expect(parseJsonc<{ servers: Record<string, unknown> }>(src).servers['a']).toEqual({
      command: 'node',
    });
  });
});

describe('scanning', () => {
  it('finds nested object spans', () => {
    const src = '{"a": {"b": {"c": 1}}}';
    expect(objectAtPath(src, ['a', 'b'])!.members.map((m) => m.key)).toEqual(['c']);
    expect(rootObject(src)!.members.map((m) => m.key)).toEqual(['a']);
  });

  it('returns null for a missing path', () => {
    expect(objectAtPath('{"a":1}', ['nope'])).toBeNull();
  });
});

describe('upsertJsonMember', () => {
  it('adds to an existing object and keeps comments', () => {
    const src = `{
  // keep me
  "mcpServers": {
    "existing": { "command": "foo" }
  }
}
`;
    const out = upsertJsonMember(src, ['mcpServers'], 'dev-library', {
      command: '/usr/bin/node',
      args: ['serve'],
    });
    expect(out).toContain('// keep me');
    expect(out).toContain('"existing"');
    const parsed = parseJsonc<{ mcpServers: Record<string, { command: string }> }>(out);
    expect(parsed.mcpServers['dev-library']!.command).toBe('/usr/bin/node');
    expect(parsed.mcpServers['existing']!.command).toBe('foo');
  });

  it('replaces an existing key in place', () => {
    const src = '{\n  "servers": {\n    "a": { "command": "old" }\n  }\n}\n';
    const out = upsertJsonMember(src, ['servers'], 'a', { command: 'new' });
    const parsed = parseJsonc<{ servers: Record<string, { command: string }> }>(out);
    expect(parsed.servers['a']!.command).toBe('new');
    expect(Object.keys(parsed.servers)).toEqual(['a']);
  });

  it('creates the root key when absent, keeping other settings', () => {
    const src = '{\n  "theme": "dark"\n}\n';
    const out = upsertJsonMember(src, ['mcpServers'], 'x', { command: 'c' });
    const parsed = parseJsonc<{ theme: string; mcpServers: Record<string, unknown> }>(out);
    expect(parsed.theme).toBe('dark');
    expect(parsed.mcpServers['x']).toEqual({ command: 'c' });
  });

  it('fills an empty object', () => {
    const out = upsertJsonMember('{\n  "mcpServers": {}\n}\n', ['mcpServers'], 'x', { command: 'c' });
    expect(parseJsonc<{ mcpServers: Record<string, unknown> }>(out).mcpServers['x']).toEqual({
      command: 'c',
    });
  });

  it('handles an empty document', () => {
    const out = upsertJsonMember('', ['mcpServers'], 'x', { command: 'c' });
    expect(parseJsonc<{ mcpServers: Record<string, unknown> }>(out).mcpServers['x']).toEqual({
      command: 'c',
    });
  });

  it('creates deep paths', () => {
    const out = upsertJsonMember('{}', ['a', 'b', 'c'], 'k', 1);
    expect(parseJsonc<{ a: { b: { c: Record<string, number> } } }>(out).a.b.c['k']).toBe(1);
  });

  it('is idempotent', () => {
    const src = '{\n  "mcpServers": {\n    "a": {"command":"x"}\n  }\n}\n';
    const once = upsertJsonMember(src, ['mcpServers'], 'b', { command: 'y' });
    const twice = upsertJsonMember(once, ['mcpServers'], 'b', { command: 'y' });
    expect(twice).toBe(once);
  });

  it('preserves CRLF documents', () => {
    const src = '{\r\n  "mcpServers": {\r\n    "a": {"command":"x"}\r\n  }\r\n}\r\n';
    const out = upsertJsonMember(src, ['mcpServers'], 'b', { command: 'y' });
    expect(out).toContain('\r\n');
    expect(parseJsonc<{ mcpServers: Record<string, unknown> }>(out).mcpServers['b']).toEqual({
      command: 'y',
    });
  });
});

describe('removeJsonMember', () => {
  it('removes a middle member', () => {
    const src = '{\n  "s": {\n    "a": 1,\n    "b": 2,\n    "c": 3\n  }\n}\n';
    const out = removeJsonMember(src, ['s'], 'b');
    expect(Object.keys(parseJsonc<{ s: Record<string, number> }>(out).s)).toEqual(['a', 'c']);
  });

  it('removes the last member', () => {
    const src = '{\n  "s": {\n    "a": 1,\n    "b": 2\n  }\n}\n';
    const out = removeJsonMember(src, ['s'], 'b');
    expect(Object.keys(parseJsonc<{ s: Record<string, number> }>(out).s)).toEqual(['a']);
  });

  it('removes the only member', () => {
    const out = removeJsonMember('{\n  "s": {\n    "a": 1\n  }\n}\n', ['s'], 'a');
    expect(parseJsonc<{ s: Record<string, number> }>(out).s).toEqual({});
  });

  it('keeps unrelated comments and keys', () => {
    const src = `{
  // top
  "theme": "dark",
  "mcpServers": {
    "keep": {"command":"k"},
    "dev-library": {"command":"d"}
  }
}
`;
    const out = removeJsonMember(src, ['mcpServers'], 'dev-library');
    expect(out).toContain('// top');
    const parsed = parseJsonc<{ theme: string; mcpServers: Record<string, unknown> }>(out);
    expect(parsed.theme).toBe('dark');
    expect(Object.keys(parsed.mcpServers)).toEqual(['keep']);
  });

  it('is a no-op for a missing key', () => {
    const src = '{"s":{"a":1}}';
    expect(removeJsonMember(src, ['s'], 'zz')).toBe(src);
  });

  it('round-trips upsert then remove back to an equivalent document', () => {
    const src = '{\n  "mcpServers": {\n    "a": {"command":"x"}\n  }\n}\n';
    const added = upsertJsonMember(src, ['mcpServers'], 'dev-library', { command: 'd' });
    const removed = removeJsonMember(added, ['mcpServers'], 'dev-library');
    expect(parseJsonc(removed)).toEqual(parseJsonc(src));
  });
});
