import path from 'node:path';
import { atomicWrite, isDir, isFile, readText } from '../fsx.js';
import { RULE_END, RULE_START, stripRuleBlock } from '../harvester/minify.js';

/**
 * Tier 3: the ultra-thin fallback rule.
 *
 * Five content lines, for clients that have neither lifecycle hooks nor
 * reliable tool-use enforcement. It tells the model to call devlib_resolve once
 * per task, which is the whole contract.
 */
export const RULE_BODY = [
  '## dev-library skill router',
  'Before starting a task in this project, call the `devlib_resolve` MCP tool once, passing the project directory and a one-line description of the task.',
  'It returns only the skills that apply here, already filtered and within a token budget.',
  'Fetch anything it lists as available-on-request with `devlib_read`, by id.',
  'Do not call it again for follow-up turns on the same task.',
].join('\n');

export function ruleBlock(): string {
  return `${RULE_START}\n${RULE_BODY}\n${RULE_END}`;
}

export type RuleAction = 'created' | 'updated' | 'unchanged';

export interface RuleResult {
  file: string;
  action: RuleAction;
}

/** Content of a dedicated managed rule file, where we own the whole file. */
export function managedRuleFile(): string {
  return `${ruleBlock()}\n`;
}

/**
 * Append or refresh our block in a rule file the user also writes in.
 *
 * Idempotent: the block is delimited by markers, so re-running replaces it in
 * place and never duplicates or disturbs the surrounding text.
 */
export function applyRuleBlock(file: string): RuleResult {
  const existing = readText(file);
  const block = ruleBlock();

  if (existing === null) {
    atomicWrite(file, `${block}\n`);
    return { file, action: 'created' };
  }
  if (existing.includes(RULE_START)) {
    const stripped = stripRuleBlock(existing);
    const next = composeWithBlock(stripped, block);
    if (next === existing) return { file, action: 'unchanged' };
    atomicWrite(file, next);
    return { file, action: 'updated' };
  }
  atomicWrite(file, composeWithBlock(existing, block));
  return { file, action: 'updated' };
}

function composeWithBlock(body: string, block: string): string {
  const trimmed = body.replace(/\s+$/, '');
  if (trimmed === '') return `${block}\n`;
  return `${trimmed}\n\n${block}\n`;
}

export function removeRuleBlock(file: string): RuleAction {
  const existing = readText(file);
  if (existing === null) return 'unchanged';
  if (!existing.includes(RULE_START)) return 'unchanged';
  const stripped = stripRuleBlock(existing).replace(/\s+$/, '');
  atomicWrite(file, stripped === '' ? '' : `${stripped}\n`);
  return 'updated';
}

/**
 * Choose where a client's fallback rule goes.
 *
 * A dedicated file inside a rules directory is strongly preferred: we own it
 * entirely, so installing and removing it cannot touch anything the user wrote.
 */
export function pickRuleTarget(spec: {
  globalRuleDirs: string[];
  globalRuleFiles: string[];
}): { file: string; dedicated: boolean } | null {
  for (const dir of spec.globalRuleDirs) {
    if (isDir(dir)) return { file: path.join(dir, 'dev-library.md'), dedicated: true };
  }
  // The directory may not exist yet on a fresh install (Cursor only creates
  // ~/.cursor/rules once you add a user rule). If the client's own folder is
  // there, the client is installed and will read the directory, so we create
  // it rather than silently skipping Tier 3 for that client.
  for (const dir of spec.globalRuleDirs) {
    if (isDir(path.dirname(dir))) {
      return { file: path.join(dir, 'dev-library.md'), dedicated: true };
    }
  }
  const existing = spec.globalRuleFiles.find((f) => isFile(f));
  if (existing) return { file: existing, dedicated: false };
  if (spec.globalRuleFiles.length > 0) {
    return { file: spec.globalRuleFiles[0]!, dedicated: false };
  }
  return null;
}
