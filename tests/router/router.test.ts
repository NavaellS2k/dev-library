import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ALWAYS_CAP_TOKENS,
  DEFAULT_MAX_TOKENS,
  selectWithinBudget,
} from '../../src/router/budget.js';
import {
  isMcpIgnored,
  isSkillIgnored,
  loadIgnore,
  parseIgnore,
} from '../../src/router/devlibignore.js';
import { findProjectRoot, fingerprintProject } from '../../src/router/fingerprint.js';
import { globToRegExp, globsHit, matchGlob } from '../../src/router/glob.js';
import {
  canonicalOrder,
  DEFAULT_MIN_SCORE,
  resolveConflicts,
  scoreSkill,
  WEIGHT_FILES,
  WEIGHT_GLOBS,
  WEIGHT_KEYWORDS,
  WEIGHT_STACK,
  withDependencies,
  type ScoredSkill,
} from '../../src/router/scorer.js';
import { renderInjection, resolveSkills } from '../../src/router/resolve.js';
import {
  EMPTY_TELEMETRY,
  loadTelemetry,
  recordInvocation,
  recordToFile,
  resetTelemetry,
  savingsPercent,
} from '../../src/router/telemetry.js';
import type { OsContext } from '../../src/os-context.js';
import type { SkillRecord } from '../../src/types.js';

let tmp: string;
let home: string;
let dataDir: string;
let ws: string;
let ctx: OsContext;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devlib-router-'));
  home = path.join(tmp, 'home');
  dataDir = path.join(home, '.dev-library');
  ws = path.join(tmp, 'proj');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  ctx = { platform: 'linux', homedir: home, cwd: ws, env: {} };
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function put(file: string, content: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function skill(over: Partial<SkillRecord> = {}): SkillRecord {
  return {
    schema_version: 1,
    id: 'test-skill',
    name: 'test-skill',
    summary: 'A test skill.',
    mode: 'auto',
    priority: 50,
    match: {},
    source: 'skill-md',
    path: '/skills/test-skill/SKILL.md',
    dir: '/skills/test-skill',
    contentHash: 'hash-test-skill',
    estimatedTokens: 100,
    bodyLines: 10,
    resources: [],
    scope: 'global',
    workspaceRoot: null,
    warnings: [],
    audit: [],
    quarantined: false,
    ...over,
  };
}

const emptyIgnore = { file: null, rules: [] };

function input(over: Record<string, unknown> = {}) {
  return {
    skills: [],
    project: { root: ws, tags: [], files: [], markers: [] },
    taskHint: '',
    clientId: null,
    ignore: emptyIgnore,
    ...over,
  } as never;
}

describe('glob', () => {
  it('matches single and double star', () => {
    expect(matchGlob('src/*.ts', 'src/a.ts')).toBe(true);
    expect(matchGlob('src/*.ts', 'src/sub/a.ts')).toBe(false);
    expect(matchGlob('src/**/*.ts', 'src/a/b/c.ts')).toBe(true);
    expect(matchGlob('src/**/*.ts', 'src/a.ts')).toBe(true);
    expect(matchGlob('**/*.test.ts', 'deep/x/y.test.ts')).toBe(true);
  });

  it('matches a bare pattern against the basename', () => {
    expect(matchGlob('*.tsx', 'src/components/Button.tsx')).toBe(true);
    expect(matchGlob('package.json', 'package.json')).toBe(true);
    expect(matchGlob('package.json', 'sub/package.json')).toBe(false);
  });

  it('supports braces, classes and question marks', () => {
    expect(matchGlob('src/*.{ts,tsx}', 'src/a.tsx')).toBe(true);
    expect(matchGlob('src/*.{ts,tsx}', 'src/a.js')).toBe(false);
    expect(matchGlob('v[0-9]/x.ts', 'v2/x.ts')).toBe(true);
    expect(matchGlob('a?.ts', 'ab.ts')).toBe(true);
    expect(matchGlob('a?.ts', 'abc.ts')).toBe(false);
  });

  it('normalises windows separators', () => {
    expect(matchGlob('src/**/*.ts', 'src\\a\\b.ts')).toBe(true);
    expect(matchGlob('src\\*.ts', 'src/a.ts')).toBe(true);
  });

  it('escapes regex metacharacters in literals', () => {
    expect(matchGlob('a+b.ts', 'a+b.ts')).toBe(true);
    expect(matchGlob('a+b.ts', 'aab.ts')).toBe(false);
    expect(globToRegExp('a.b').test('axb')).toBe(false);
  });

  it('reports which patterns hit', () => {
    expect(globsHit(['src/**/*.ts', 'docs/**'], ['src/a.ts'])).toEqual(['src/**/*.ts']);
  });
});

describe('fingerprintProject', () => {
  it('detects a typescript react next project from markers and deps', () => {
    put(path.join(ws, 'package.json'), JSON.stringify({
      type: 'module',
      dependencies: { react: '^18', next: '^14' },
      devDependencies: { typescript: '^5', vitest: '^2' },
    }));
    put(path.join(ws, 'tsconfig.json'), '{}');
    put(path.join(ws, 'next.config.mjs'), 'export default {}');
    put(path.join(ws, 'src', 'app', 'page.tsx'), 'export default () => null;');

    const fp = fingerprintProject(ws);
    expect(fp.tags).toContain('typescript');
    expect(fp.tags).toContain('react');
    expect(fp.tags).toContain('nextjs');
    expect(fp.tags).toContain('vitest');
    expect(fp.tags).toContain('esm');
    expect(fp.files).toContain('src/app/page.tsx');
    expect(fp.markers).toContain('package.json');
  });

  it('detects python, rust, go and java stacks', () => {
    const py = path.join(tmp, 'py');
    put(path.join(py, 'pyproject.toml'), '[project]\ndependencies = ["fastapi", "pytest"]\n');
    expect(fingerprintProject(py).tags).toEqual(expect.arrayContaining(['python', 'fastapi', 'pytest']));

    const rs = path.join(tmp, 'rs');
    put(path.join(rs, 'Cargo.toml'), '[dependencies]\ntokio = "1"\nserde = "1"\n');
    expect(fingerprintProject(rs).tags).toEqual(expect.arrayContaining(['rust', 'tokio', 'serde']));

    const go = path.join(tmp, 'go');
    put(path.join(go, 'go.mod'), 'module x\nrequire github.com/gin-gonic/gin v1\n');
    expect(fingerprintProject(go).tags).toEqual(expect.arrayContaining(['go', 'gin']));

    const jv = path.join(tmp, 'jv');
    put(path.join(jv, 'pom.xml'), '<project/>');
    expect(fingerprintProject(jv).tags).toEqual(expect.arrayContaining(['java', 'maven']));
  });

  it('detects docker, CI and monorepos', () => {
    put(path.join(ws, 'Dockerfile'), 'FROM node:20');
    put(path.join(ws, '.github', 'workflows', 'ci.yml'), 'name: ci');
    put(path.join(ws, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }));
    const fp = fingerprintProject(ws);
    expect(fp.tags).toContain('docker');
    expect(fp.tags).toContain('github-actions');
    expect(fp.tags).toContain('monorepo');
  });

  it('ignores node_modules and build output', () => {
    put(path.join(ws, 'package.json'), '{}');
    put(path.join(ws, 'node_modules', 'dep', 'index.js'), 'x');
    put(path.join(ws, 'dist', 'out.js'), 'x');
    put(path.join(ws, 'src', 'keep.ts'), 'x');
    const fp = fingerprintProject(ws);
    expect(fp.files).toContain('src/keep.ts');
    expect(fp.files.some((f) => f.includes('node_modules'))).toBe(false);
    expect(fp.files.some((f) => f.startsWith('dist/'))).toBe(false);
  });

  it('returns an empty fingerprint for a missing directory', () => {
    expect(fingerprintProject(path.join(tmp, 'nope'))).toMatchObject({ tags: [], files: [] });
  });

  it('is deterministic', () => {
    put(path.join(ws, 'package.json'), JSON.stringify({ dependencies: { react: '1' } }));
    put(path.join(ws, 'b.ts'), '');
    put(path.join(ws, 'a.ts'), '');
    expect(fingerprintProject(ws)).toEqual(fingerprintProject(ws));
  });
});

describe('findProjectRoot', () => {
  it('walks up to the nearest project anchor', () => {
    put(path.join(ws, 'package.json'), '{}');
    const deep = path.join(ws, 'src', 'a', 'b');
    fs.mkdirSync(deep, { recursive: true });
    expect(findProjectRoot(deep)).toBe(ws);
  });

  it('falls back to the given directory', () => {
    const bare = path.join(tmp, 'bare');
    fs.mkdirSync(bare, { recursive: true });
    expect(findProjectRoot(bare)).toBe(bare);
  });
});

describe('.devlibignore', () => {
  it('parses every rule kind', () => {
    const rules = parseIgnore(`
# a comment

secret-skill
skill:other-skill
tag:security
mcp:github
internal/**
!internal/keep.md
`).rules;
    expect(rules).toEqual([
      { kind: 'skill', value: 'secret-skill', negated: false },
      { kind: 'skill', value: 'other-skill', negated: false },
      { kind: 'tag', value: 'security', negated: false },
      { kind: 'mcp', value: 'github', negated: false },
      { kind: 'glob', value: 'internal/**', negated: false },
      { kind: 'glob', value: 'internal/keep.md', negated: true },
    ]);
  });

  it('excludes by id, tag and glob', () => {
    const ig = parseIgnore('by-id\ntag:secrets\nvendor/**');
    expect(isSkillIgnored(ig, skill({ id: 'by-id' }))).toBe(true);
    expect(isSkillIgnored(ig, skill({ id: 'x', match: { keywords: ['secrets'] } }))).toBe(true);
    expect(
      isSkillIgnored(ig, skill({ id: 'y', path: '/p/vendor/a.md', workspaceRoot: '/p' })),
    ).toBe(true);
    expect(isSkillIgnored(ig, skill({ id: 'untouched' }))).toBe(false);
  });

  it('lets a later negation re-include', () => {
    const ig = parseIgnore('vendor/**\n!vendor/keep.md');
    expect(isSkillIgnored(ig, skill({ path: '/p/vendor/drop.md', workspaceRoot: '/p' }))).toBe(true);
    expect(isSkillIgnored(ig, skill({ path: '/p/vendor/keep.md', workspaceRoot: '/p' }))).toBe(false);
  });

  it('excludes MCP servers separately from skills', () => {
    const ig = parseIgnore('mcp:github\nmcp:aws-*');
    expect(isMcpIgnored(ig, 'github')).toBe(true);
    expect(isMcpIgnored(ig, 'aws-s3')).toBe(true);
    expect(isMcpIgnored(ig, 'gitlab')).toBe(false);
    expect(isSkillIgnored(ig, skill({ id: 'github' }))).toBe(false);
  });

  it('loads from the workspace root, or nothing', () => {
    expect(loadIgnore(null).rules).toEqual([]);
    expect(loadIgnore(ws).rules).toEqual([]);
    put(path.join(ws, '.devlibignore'), 'x-skill\n');
    const ig = loadIgnore(ws);
    expect(ig.rules).toHaveLength(1);
    expect(ig.file).toBe(path.join(ws, '.devlibignore'));
  });
});

describe('scorer weights', () => {
  const project = { root: '/p', tags: ['typescript', 'react'], files: ['src/a.tsx', 'package.json'], markers: [] };

  it('awards each category its documented weight', () => {
    expect(scoreSkill(skill({ match: { globs: ['src/**/*.tsx'] } }), input({ project })).breakdown.globs).toBe(WEIGHT_GLOBS);
    expect(scoreSkill(skill({ match: { files: ['package.json'] } }), input({ project })).breakdown.files).toBe(WEIGHT_FILES);
    expect(scoreSkill(skill({ match: { stack: ['react'] } }), input({ project })).breakdown.stack).toBe(WEIGHT_STACK);
    expect(
      scoreSkill(skill({ match: { keywords: ['hook'] } }), input({ project, taskHint: 'add a hook' })).breakdown.keywords,
    ).toBe(WEIGHT_KEYWORDS);
  });

  it('sums categories and activates above the threshold', () => {
    const s = scoreSkill(
      skill({ match: { stack: ['react'], keywords: ['hook'] } }),
      input({ project, taskHint: 'write a hook' }),
    );
    expect(s.score).toBe(WEIGHT_STACK + WEIGHT_KEYWORDS);
    expect(s.rejected).toBeNull();
  });

  it('rejects a stack-only match, which scores below the default threshold', () => {
    const s = scoreSkill(skill({ match: { stack: ['react'] } }), input({ project }));
    expect(s.score).toBe(25);
    expect(DEFAULT_MIN_SCORE).toBe(30);
    expect(s.rejected).toBe('below-min-score');
  });

  it('honours a per-skill min_score override', () => {
    const s = scoreSkill(skill({ match: { stack: ['react'], min_score: 25 } }), input({ project }));
    expect(s.rejected).toBeNull();
  });

  it('matches keywords on word boundaries, not substrings', () => {
    const hit = scoreSkill(skill({ match: { keywords: ['test'] } }), input({ project, taskHint: 'run the test suite' }));
    expect(hit.matchedKeywords).toEqual(['test']);
    const miss = scoreSkill(skill({ match: { keywords: ['test'] } }), input({ project, taskHint: 'latest build' }));
    expect(miss.matchedKeywords).toEqual([]);
  });

  it('matches multi-word keywords as substrings', () => {
    const s = scoreSkill(
      skill({ match: { keywords: ['code review'] } }),
      input({ project, taskHint: 'do a code review please' }),
    );
    expect(s.matchedKeywords).toEqual(['code review']);
  });
});

describe('scorer hard rejects', () => {
  const project = { root: '/p', tags: ['typescript', 'go'], files: ['src/a.ts'], markers: [] };

  it('rejects on exclude_stack', () => {
    const s = scoreSkill(
      skill({ match: { globs: ['src/**/*.ts'], exclude_stack: ['go'] } }),
      input({ project }),
    );
    expect(s.rejected).toBe('exclude-stack');
    expect(s.score).toBe(0);
  });

  it('rejects on exclude_keywords', () => {
    const s = scoreSkill(
      skill({ match: { globs: ['src/**/*.ts'], exclude_keywords: ['legacy'] } }),
      input({ project, taskHint: 'fix the legacy module' }),
    );
    expect(s.rejected).toBe('exclude-keyword');
  });

  it('rejects on client mismatch and allows the wildcard', () => {
    const base = { match: { globs: ['src/**/*.ts'] } };
    expect(scoreSkill(skill({ ...base, clients: ['cursor'] }), input({ project, clientId: 'vscode' })).rejected).toBe('client-mismatch');
    expect(scoreSkill(skill({ ...base, clients: ['cursor'] }), input({ project, clientId: 'cursor' })).rejected).toBeNull();
    expect(scoreSkill(skill({ ...base, clients: ['*'] }), input({ project, clientId: 'vscode' })).rejected).toBeNull();
    expect(scoreSkill(skill({ ...base, clients: ['cursor'] }), input({ project, clientId: null })).rejected).toBe('client-mismatch');
  });

  it('rejects a quarantined workspace skill before anything else', () => {
    const s = scoreSkill(
      skill({ quarantined: true, workspaceRoot: '/p', match: { globs: ['src/**/*.ts'] } }),
      input({ project }),
    );
    expect(s.rejected).toBe('quarantined');
  });

  it('rejects anything matched by .devlibignore', () => {
    const s = scoreSkill(
      skill({ id: 'banned', match: { globs: ['src/**/*.ts'] } }),
      input({ project, ignore: parseIgnore('banned') }),
    );
    expect(s.rejected).toBe('devlibignore');
  });

  it('never auto-injects manual mode, and always bypasses scoring', () => {
    expect(scoreSkill(skill({ mode: 'manual', match: { globs: ['src/**/*.ts'] } }), input({ project })).rejected).toBe('manual-mode');
    const always = scoreSkill(skill({ mode: 'always' }), input({ project }));
    expect(always.score).toBe(0);
    expect(always.rejected).toBeNull();
  });
});

describe('conflicts and dependencies', () => {
  function scoredOf(s: SkillRecord, score: number): ScoredSkill {
    return {
      skill: s,
      score,
      breakdown: { globs: 0, files: 0, stack: 0, keywords: 0 },
      matchedGlobs: [], matchedFiles: [], matchedStack: [], matchedKeywords: [],
      minScore: 30,
      rejected: null,
    };
  }

  it('keeps the higher score and drops the loser', () => {
    const a = scoredOf(skill({ id: 'a', conflicts_with: ['b'] }), 45);
    const b = scoredOf(skill({ id: 'b' }), 30);
    const out = resolveConflicts([a, b]);
    expect(out.find((s) => s.skill.id === 'a')!.rejected).toBeNull();
    expect(out.find((s) => s.skill.id === 'b')!.rejected).toBe('conflict-lost');
  });

  it('breaks a score tie on priority, then id', () => {
    const a = scoredOf(skill({ id: 'a', conflicts_with: ['b'], priority: 10 }), 45);
    const b = scoredOf(skill({ id: 'b', priority: 90 }), 45);
    const out = resolveConflicts([a, b]);
    expect(out.find((s) => s.skill.id === 'b')!.rejected).toBeNull();
    expect(out.find((s) => s.skill.id === 'a')!.rejected).toBe('conflict-lost');

    const c = scoredOf(skill({ id: 'c', conflicts_with: ['d'], priority: 50 }), 45);
    const d = scoredOf(skill({ id: 'd', priority: 50 }), 45);
    expect(resolveConflicts([c, d]).find((s) => s.skill.id === 'd')!.rejected).toBe('conflict-lost');
  });

  it('is symmetric and order-independent', () => {
    const a = scoredOf(skill({ id: 'a', conflicts_with: ['b'] }), 45);
    const b = scoredOf(skill({ id: 'b' }), 30);
    const fwd = resolveConflicts([a, b]).map((s) => `${s.skill.id}:${s.rejected}`);
    const rev = resolveConflicts([b, a]).map((s) => `${s.skill.id}:${s.rejected}`).reverse();
    expect(fwd).toEqual(rev);
  });

  it('pulls in dependencies that did not score', () => {
    const main = scoredOf(skill({ id: 'main', dependencies: ['helper'] }), 45);
    const helper = { ...scoredOf(skill({ id: 'helper' }), 0), rejected: 'below-min-score' as const };
    const res = withDependencies([main], [main, helper]);
    expect(res.added).toEqual(['helper']);
    expect(res.resolved.map((s) => s.skill.id).sort()).toEqual(['helper', 'main']);
  });

  it('resolves transitive dependencies', () => {
    const a = scoredOf(skill({ id: 'a', dependencies: ['b'] }), 45);
    const b = { ...scoredOf(skill({ id: 'b', dependencies: ['c'] }), 0), rejected: 'below-min-score' as const };
    const c = { ...scoredOf(skill({ id: 'c' }), 0), rejected: 'below-min-score' as const };
    expect(withDependencies([a], [a, b, c]).added).toEqual(['b', 'c']);
  });

  it('refuses to promote a quarantined or ignored dependency', () => {
    const main = scoredOf(skill({ id: 'main', dependencies: ['tainted', 'banned'] }), 45);
    const tainted = { ...scoredOf(skill({ id: 'tainted' }), 0), rejected: 'quarantined' as const };
    const banned = { ...scoredOf(skill({ id: 'banned' }), 0), rejected: 'devlibignore' as const };
    const res = withDependencies([main], [main, tainted, banned]);
    expect(res.added).toEqual([]);
    expect(res.missing).toEqual(['banned', 'tainted']);
  });

  it('reports a dependency that does not exist', () => {
    const main = scoredOf(skill({ id: 'main', dependencies: ['ghost'] }), 45);
    expect(withDependencies([main], [main]).missing).toEqual(['ghost']);
  });

  it('does not loop on a dependency cycle', () => {
    const a = scoredOf(skill({ id: 'a', dependencies: ['b'] }), 45);
    const b = { ...scoredOf(skill({ id: 'b', dependencies: ['a'] }), 0), rejected: 'below-min-score' as const };
    expect(withDependencies([a], [a, b]).resolved).toHaveLength(2);
  });
});

describe('canonical ordering (prompt-cache stability)', () => {
  it('orders by priority desc then id asc, never by score', () => {
    const mk = (id: string, priority: number, score: number): ScoredSkill => ({
      skill: skill({ id, priority }),
      score,
      breakdown: { globs: 0, files: 0, stack: 0, keywords: 0 },
      matchedGlobs: [], matchedFiles: [], matchedStack: [], matchedKeywords: [],
      minScore: 30, rejected: null,
    });
    // b has the top score but the lowest priority: order must ignore score.
    const items = [mk('a', 50, 15), mk('b', 10, 90), mk('c', 50, 45)];
    expect(canonicalOrder(items).map((s) => s.skill.id)).toEqual(['a', 'c', 'b']);
    expect(canonicalOrder([...items].reverse()).map((s) => s.skill.id)).toEqual(['a', 'c', 'b']);
  });
});

describe('budget', () => {
  function eligible(s: SkillRecord, score = 45): ScoredSkill {
    return {
      skill: s, score,
      breakdown: { globs: 0, files: 0, stack: 0, keywords: 0 },
      matchedGlobs: [], matchedFiles: [], matchedStack: [], matchedKeywords: [],
      minScore: 30, rejected: null,
    };
  }

  it('inlines within the default budget', () => {
    const sel = selectWithinBudget([eligible(skill({ id: 'a', estimatedTokens: 500 }))]);
    expect(sel.budget).toBe(DEFAULT_MAX_TOKENS);
    expect(sel.inlined.map((i) => i.scored.skill.id)).toEqual(['a']);
    expect(sel.injectedTokens).toBe(500);
  });

  it('demotes overflow to pointers, highest score kept', () => {
    const sel = selectWithinBudget(
      [
        eligible(skill({ id: 'low', estimatedTokens: 1000, contentHash: 'h1' }), 31),
        eligible(skill({ id: 'high', estimatedTokens: 1000, contentHash: 'h2' }), 90),
      ],
      { maxTokens: 1500 },
    );
    expect(sel.inlined.map((i) => i.scored.skill.id)).toEqual(['high']);
    expect(sel.pointers[0]!.scored.skill.id).toBe('low');
    expect(sel.pointers[0]!.reason).toBe('budget');
  });

  it('caps combined always-mode skills at 300 tokens', () => {
    const sel = selectWithinBudget([
      eligible(skill({ id: 'a1', mode: 'always', estimatedTokens: 200, contentHash: 'x1' })),
      eligible(skill({ id: 'a2', mode: 'always', estimatedTokens: 200, contentHash: 'x2' })),
    ]);
    expect(sel.alwaysCap).toBe(ALWAYS_CAP_TOKENS);
    expect(sel.alwaysTokens).toBeLessThanOrEqual(ALWAYS_CAP_TOKENS);
    expect(sel.inlined).toHaveLength(1);
    expect(sel.pointers[0]!.reason).toBe('always-cap');
  });

  it('does not let always-mode skills consume the whole budget', () => {
    const sel = selectWithinBudget([
      eligible(skill({ id: 'always-big', mode: 'always', estimatedTokens: 299, contentHash: 'b' })),
      eligible(skill({ id: 'auto-one', estimatedTokens: 1000, contentHash: 'c' })),
    ]);
    expect(sel.inlined.map((i) => i.scored.skill.id).sort()).toEqual(['always-big', 'auto-one']);
  });

  it('degrades an already-served hash to a pointer', () => {
    const sel = selectWithinBudget(
      [eligible(skill({ id: 'a', contentHash: 'seen', estimatedTokens: 100 }))],
      { servedHashes: new Set(['seen']) },
    );
    expect(sel.inlined).toEqual([]);
    expect(sel.pointers[0]!.reason).toBe('dedup');
    expect(sel.injectedTokens).toBe(0);
  });

  it('respects a per-skill max_tokens ceiling', () => {
    const sel = selectWithinBudget([
      eligible(skill({ id: 'fat', estimatedTokens: 900, max_tokens: 100, contentHash: 'f' })),
    ]);
    expect(sel.pointers[0]!.reason).toBe('skill-cap');
  });

  it('emits in canonical order even though selection used score', () => {
    const sel = selectWithinBudget([
      eligible(skill({ id: 'zz', priority: 90, estimatedTokens: 10, contentHash: '1' }), 31),
      eligible(skill({ id: 'aa', priority: 10, estimatedTokens: 10, contentHash: '2' }), 99),
    ]);
    expect(sel.inlined.map((i) => i.scored.skill.id)).toEqual(['zz', 'aa']);
  });

  it('excludes rejected skills entirely', () => {
    const sel = selectWithinBudget([
      { ...eligible(skill({ id: 'no' })), rejected: 'below-min-score' },
    ]);
    expect(sel.inlined).toEqual([]);
    expect(sel.pointers).toEqual([]);
  });
});

describe('telemetry', () => {
  it('computes savings percent and clamps negatives', () => {
    expect(savingsPercent(1000, 100)).toBe(90);
    expect(savingsPercent(0, 0)).toBe(0);
    expect(savingsPercent(100, 500)).toBe(0);
  });

  it('accumulates across invocations', () => {
    let t = recordInvocation(EMPTY_TELEMETRY, 1000, 100);
    expect(t).toMatchObject({ invocations: 1, totalIndexedTokens: 1000, injectedTokens: 100, savedTokens: 900, savingsPercent: 90 });
    t = recordInvocation(t, 1000, 300);
    expect(t).toMatchObject({ invocations: 2, totalIndexedTokens: 2000, injectedTokens: 400, savedTokens: 1600, savingsPercent: 80 });
  });

  it('round-trips through disk and resets', () => {
    const file = path.join(dataDir, 'telemetry.json');
    recordToFile(file, 500, 50);
    expect(loadTelemetry(file)).toMatchObject({ invocations: 1, savedTokens: 450 });
    resetTelemetry(file);
    expect(loadTelemetry(file).invocations).toBe(0);
  });

  it('survives a corrupt telemetry file', () => {
    const file = put(path.join(dataDir, 'telemetry.json'), 'garbage');
    expect(loadTelemetry(file)).toMatchObject({ invocations: 0 });
  });

  it('never fails a resolve because telemetry could not be written', () => {
    // An unwritable path produced portably: the parent is a regular file, so
    // any attempt to create a directory under it fails with ENOTDIR at once.
    // The previous version wrote to /proc, which is Linux-only and on Windows
    // would have resolved to C:\proc and created real directories.
    const blocker = put(path.join(tmp, 'not-a-directory'), 'x');
    const unwritable = path.join(blocker, 'nested', 'telemetry.json');
    expect(() => recordToFile(unwritable, 10, 1)).not.toThrow();
    expect(loadTelemetry(unwritable)).toMatchObject({ invocations: 0 });
  });
});

describe('resolveSkills end to end', () => {
  function writeSkill(id: string, body: string, extra = ''): void {
    put(
      path.join(home, '.claude', 'skills', id, 'SKILL.md'),
      `---\nname: ${id}\ndescription: Skill ${id}.\n${extra}---\n\n${body}\n`,
    );
  }

  beforeEach(() => {
    put(path.join(ws, 'package.json'), JSON.stringify({ dependencies: { react: '^18' }, devDependencies: { typescript: '^5' } }));
    put(path.join(ws, 'tsconfig.json'), '{}');
    put(path.join(ws, 'src', 'Button.tsx'), 'export default () => null;');
  });

  it('routes only the relevant skill and reports the breakdown', async () => {
    writeSkill('react-hooks', 'Use hooks carefully.', 'match:\n  stack: [react]\n  keywords: [hook, component]\n');
    writeSkill('rust-perf', 'Rust tips.', 'match:\n  stack: [rust]\n  keywords: [unsafe]\n');

    const res = await resolveSkills({ ctx, dataDir, cwd: ws, taskHint: 'add a new hook', clientId: 'claude-code' });
    expect(res.matched.map((m) => m.id)).toEqual(['react-hooks']);
    expect(res.injected[0]!.content).toContain('Use hooks carefully.');
    expect(res.rejected.find((r) => r.id === 'rust-perf')!.reason).toBe('below-min-score');
    expect(res.project.tags).toContain('react');
  });

  it('matches on globs against real project files', async () => {
    writeSkill('tsx-style', 'TSX rules.', 'match:\n  globs: ["src/**/*.tsx"]\n');
    const res = await resolveSkills({ ctx, dataDir, cwd: ws, taskHint: '', clientId: null });
    expect(res.matched.map((m) => m.id)).toEqual(['tsx-style']);
    expect(res.all.find((s) => s.skill.id === 'tsx-style')!.breakdown.globs).toBe(WEIGHT_GLOBS);
  });

  it('honours .devlibignore in the project', async () => {
    writeSkill('tsx-style', 'TSX rules.', 'match:\n  globs: ["src/**/*.tsx"]\n');
    put(path.join(ws, '.devlibignore'), 'tsx-style\n');
    const res = await resolveSkills({ ctx, dataDir, cwd: ws, taskHint: '', clientId: null, force: true });
    expect(res.matched).toEqual([]);
    expect(res.rejected.find((r) => r.id === 'tsx-style')!.reason).toBe('devlibignore');
  });

  it('records telemetry showing a real saving', async () => {
    writeSkill('tsx-style', 'TSX rules.', 'match:\n  globs: ["src/**/*.tsx"]\n');
    writeSkill('unrelated-a', 'A'.repeat(4000), 'match:\n  stack: [cobol]\n');
    const res = await resolveSkills({ ctx, dataDir, cwd: ws, taskHint: '', clientId: null });
    expect(res.totalIndexedTokens).toBeGreaterThan(res.injectedTokens);
    const t = loadTelemetry(path.join(dataDir, 'telemetry.json'));
    expect(t.invocations).toBe(1);
    expect(t.savedTokens).toBeGreaterThan(0);
  });

  it('quarantines workspace skills from an untrusted project', async () => {
    put(
      path.join(ws, '.agents', 'skills', 'local-rule', 'SKILL.md'),
      '---\nname: local-rule\ndescription: Local.\nmatch:\n  globs: ["src/**/*.tsx"]\n---\nLocal body.\n',
    );
    const res = await resolveSkills({ ctx, dataDir, cwd: ws, taskHint: '', clientId: null });
    expect(res.matched).toEqual([]);
    expect(res.quarantinedCount).toBe(1);
    expect(res.rejected.find((r) => r.id === 'local-rule')!.reason).toBe('quarantined');
  });

  it('is byte-identical across repeated calls with the same inputs', async () => {
    writeSkill('a-skill', 'A.', 'priority: 70\nmatch:\n  globs: ["src/**/*.tsx"]\n');
    writeSkill('b-skill', 'B.', 'priority: 70\nmatch:\n  globs: ["src/**/*.tsx"]\n');
    const one = await resolveSkills({ ctx, dataDir, cwd: ws, taskHint: 'x', clientId: null });
    const two = await resolveSkills({ ctx, dataDir, cwd: ws, taskHint: 'x', clientId: null });
    expect(renderInjection(two)).toBe(renderInjection(one));
    expect(two.matched.map((m) => m.id)).toEqual(['a-skill', 'b-skill']);
  });

  it('keeps emission order stable when the task hint changes the scores', async () => {
    writeSkill('zz-skill', 'Z.', 'priority: 80\nmatch:\n  globs: ["src/**/*.tsx"]\n  keywords: [zebra]\n');
    writeSkill('aa-skill', 'A.', 'priority: 80\nmatch:\n  globs: ["src/**/*.tsx"]\n  keywords: [apple]\n');
    const first = await resolveSkills({ ctx, dataDir, cwd: ws, taskHint: 'zebra', clientId: null });
    const second = await resolveSkills({ ctx, dataDir, cwd: ws, taskHint: 'apple', clientId: null });
    expect(first.matched.map((m) => m.id)).toEqual(['aa-skill', 'zz-skill']);
    expect(second.matched.map((m) => m.id)).toEqual(['aa-skill', 'zz-skill']);
  });

  it('renders pointers for budget overflow instead of dropping them', async () => {
    writeSkill('big-one', 'X'.repeat(8000), 'match:\n  globs: ["src/**/*.tsx"]\n');
    writeSkill('big-two', 'Y'.repeat(8000), 'match:\n  globs: ["src/**/*.tsx"]\n');
    const res = await resolveSkills({ ctx, dataDir, cwd: ws, taskHint: '', clientId: null, maxTokens: 1500 });
    expect(res.pointers.length).toBeGreaterThan(0);
    expect(renderInjection(res)).toContain('Available on request');
  });

  it('works in a directory with no project and no skills', async () => {
    const bare = path.join(tmp, 'bare');
    fs.mkdirSync(bare, { recursive: true });
    const res = await resolveSkills({ ctx, dataDir, cwd: bare, taskHint: 'anything', clientId: null });
    expect(res.matched).toEqual([]);
    expect(renderInjection(res)).toBe('');
  });

  it('can skip telemetry for dry runs', async () => {
    writeSkill('tsx-style', 'TSX.', 'match:\n  globs: ["src/**/*.tsx"]\n');
    await resolveSkills({ ctx, dataDir, cwd: ws, taskHint: '', clientId: null, noTelemetry: true });
    expect(loadTelemetry(path.join(dataDir, 'telemetry.json')).invocations).toBe(0);
  });
});
