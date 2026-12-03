import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildGlobalIndex } from '../../src/harvester/index-store.js';
import { deriveMatch, hasCriteria, validateSkillMeta, WEIGHT_KEYWORDS_ONLY } from '../../src/harvester/schema.js';
import { discoverSkillMd } from '../../src/harvester/skill-md.js';
import { discoverYamlV1 } from '../../src/harvester/yaml-v1.js';
import { resolveSkills } from '../../src/router/resolve.js';
import { WEIGHT_KEYWORDS } from '../../src/router/scorer.js';
import type { OsContext } from '../../src/os-context.js';

let tmp: string;
let home: string;
let dataDir: string;
let ws: string;
let ctx: OsContext;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devlib-derive-'));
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

describe('hasCriteria', () => {
  it('is true only when the author gave something matchable', () => {
    expect(hasCriteria({})).toBe(false);
    expect(hasCriteria({ min_score: 10 })).toBe(false);
    expect(hasCriteria({ exclude_stack: ['go'] })).toBe(false);
    expect(hasCriteria({ stack: ['ts'] })).toBe(true);
    expect(hasCriteria({ globs: ['a'] })).toBe(true);
    expect(hasCriteria({ files: ['a'] })).toBe(true);
    expect(hasCriteria({ keywords: ['a'] })).toBe(true);
  });
});

describe('deriveMatch', () => {
  it('derives keywords from the skill’s own words', () => {
    const match = deriveMatch('pdf-forms', 'pdf-forms', 'Fill and flatten PDF forms with pdftk.');
    expect(match.keywords).toContain('forms');
    expect(match.keywords).toContain('flatten');
    expect(match.keywords).toContain('pdftk');
  });

  it('drops stopwords, short words and bare numbers', () => {
    const match = deriveMatch('x', 'x', 'Use the a an and 42 with your skill to do it');
    expect(match.keywords ?? []).not.toContain('the');
    expect(match.keywords ?? []).not.toContain('use');
    expect(match.keywords ?? []).not.toContain('42');
    expect(match.keywords ?? []).not.toContain('it');
  });

  it('lowers the threshold so a single keyword hit activates', () => {
    expect(deriveMatch('a-skill', 'a-skill', 'Writes migrations').min_score).toBe(WEIGHT_KEYWORDS_ONLY);
    expect(WEIGHT_KEYWORDS_ONLY).toBe(WEIGHT_KEYWORDS);
  });

  it('caps how many keywords it derives', () => {
    const long = Array.from({ length: 80 }, (_, i) => `distinctword${i}`).join(' ');
    expect((deriveMatch('x', 'x', long).keywords ?? []).length).toBeLessThanOrEqual(24);
  });

  it('returns nothing matchable when there are no usable words', () => {
    expect(deriveMatch('a', 'a', 'the and of to')).toEqual({});
  });

  it('never overrides an explicit match block', () => {
    const r = validateSkillMeta(
      { name: 'x', description: 'Some long description here', match: { stack: ['rust'] } },
      { fallbackId: 'x' },
    );
    expect(r.meta!.match).toEqual({ stack: ['rust'] });
    expect(r.meta!.match.keywords).toBeUndefined();
  });

  it('fills in a match block when the author gave none', () => {
    const r = validateSkillMeta(
      { name: 'graphql-schema', description: 'Design and review GraphQL schemas.' },
      { fallbackId: 'graphql-schema' },
    );
    expect(r.meta!.match.keywords).toContain('graphql');
    expect(r.meta!.match.min_score).toBe(WEIGHT_KEYWORDS_ONLY);
  });
});

describe('metadata-only skills route end to end', () => {
  it('matches a bare SKILL.md on its own description', async () => {
    put(path.join(ws, 'package.json'), '{}');
    put(
      path.join(home, '.claude', 'skills', 'graphql-schema', 'SKILL.md'),
      '---\nname: graphql-schema\ndescription: Design and review GraphQL schemas and resolvers.\n---\nSchema guidance.\n',
    );
    const hit = await resolveSkills({ ctx, dataDir, cwd: ws, taskHint: 'review our graphql resolvers', clientId: null });
    expect(hit.matched.map((m) => m.id)).toEqual(['graphql-schema']);

    const miss = await resolveSkills({ ctx, dataDir, cwd: ws, taskHint: 'rename a css class', clientId: null });
    expect(miss.matched).toEqual([]);
  });
});

describe('Level-3 bundle files are never indexed as skills', () => {
  it('ignores references, scripts and assets inside a bundle', async () => {
    const root = path.join(home, '.claude', 'skills');
    put(
      path.join(root, 'api-design', 'SKILL.md'),
      '---\nname: api-design\ndescription: Design HTTP APIs.\n---\nBody.\n',
    );
    put(path.join(root, 'api-design', 'references', 'deep-dive.md'), '# Deep dive\n\nLots of detail.\n');
    put(path.join(root, 'api-design', 'references', 'nested', 'more.md'), '# More\n');
    put(path.join(root, 'api-design', 'scripts', 'helper.md'), '# Helper\n');
    put(path.join(root, 'api-design', 'assets', 'notes.md'), '# Notes\n');

    const loose = await discoverYamlV1([root], 'global', null);
    expect(loose.records).toEqual([]);
    expect(loose.legacyCandidates).toEqual([]);

    const built = await buildGlobalIndex({ ctx, dataDir, workspaceRoot: null, cwd: ws });
    expect(built.index.skills.map((s) => s.id)).toEqual(['api-design']);
    expect(built.index.skills[0]!.resources.sort()).toEqual([
      'assets/notes.md',
      'references/deep-dive.md',
      'references/nested/more.md',
      'scripts/helper.md',
    ]);
  });

  it('still indexes loose markdown that is not part of a bundle', async () => {
    const root = path.join(dataDir, 'skills');
    put(path.join(root, 'standalone.md'), '---\nname: standalone\nsummary: A loose skill.\n---\nBody.\n');
    put(path.join(root, 'folder', 'another.md'), '---\nname: another\nsummary: Also loose.\n---\nBody.\n');
    const loose = await discoverYamlV1([root], 'global', null);
    expect(loose.records.map((r) => r.id).sort()).toEqual(['another', 'standalone']);
  });

  it('does not treat a bundle’s own SKILL.md as loose markdown', async () => {
    const root = path.join(home, 'skills');
    put(path.join(root, 'b', 'SKILL.md'), '---\nname: b\ndescription: B.\n---\nBody.\n');
    expect((await discoverSkillMd([root], 'global', null)).records.map((r) => r.id)).toEqual(['b']);
    expect((await discoverYamlV1([root], 'global', null)).records).toEqual([]);
  });
});
