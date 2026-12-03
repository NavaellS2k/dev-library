import path from 'node:path';
import { readText, walkFiles } from '../fsx.js';
import type { AuditFinding, AuditSeverity, SkillRecord } from '../types.js';

interface Rule {
  id: string;
  severity: AuditSeverity;
  pattern: RegExp;
  message: string;
}

/**
 * Secret shapes. These are deliberately prefix-anchored rather than generic
 * high-entropy heuristics: entropy checks on markdown produce enough false
 * positives that people stop reading the warnings.
 */
const SECRET_RULES: Rule[] = [
  { id: 'secret.aws-access-key', severity: 'critical', pattern: /\bAKIA[0-9A-Z]{16}\b/, message: 'looks like a hardcoded AWS access key id' },
  { id: 'secret.github-token', severity: 'critical', pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/, message: 'looks like a hardcoded GitHub token' },
  { id: 'secret.openai-key', severity: 'critical', pattern: /\bsk-(?:proj-)?[A-Za-z0-9]{20,}\b/, message: 'looks like a hardcoded OpenAI API key' },
  { id: 'secret.anthropic-key', severity: 'critical', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/, message: 'looks like a hardcoded Anthropic API key' },
  { id: 'secret.google-key', severity: 'critical', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/, message: 'looks like a hardcoded Google API key' },
  { id: 'secret.slack-token', severity: 'critical', pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/, message: 'looks like a hardcoded Slack token' },
  { id: 'secret.private-key', severity: 'critical', pattern: /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/, message: 'contains an embedded private key block' },
  { id: 'secret.jwt', severity: 'warn', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/, message: 'looks like a hardcoded JWT' },
  {
    id: 'secret.generic-assignment',
    severity: 'warn',
    pattern: /\b(?:api[_-]?key|apikey|secret|access[_-]?token|auth[_-]?token|password|passwd)\b\s*[:=]\s*["'][^"'\s]{12,}["']/i,
    message: 'assigns a long literal to a secret-looking name',
  },
];

/** Shell and runtime patterns that execute remote or obfuscated code. */
const EXEC_RULES: Rule[] = [
  {
    id: 'exec.curl-pipe-shell',
    severity: 'critical',
    pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/,
    message: 'pipes a network download straight into a shell',
  },
  {
    id: 'exec.base64-pipe-shell',
    severity: 'critical',
    pattern: /\bbase64\b[^\n|]*(?:-d|-D|--decode)[^\n|]*\|\s*(?:ba|z)?sh\b|\becho\b[^\n|]*\|\s*base64[^\n|]*\|\s*(?:ba|z)?sh\b/,
    message: 'decodes base64 and executes the result',
  },
  {
    id: 'exec.base64-eval',
    severity: 'critical',
    pattern: /\beval\s*\(\s*(?:atob|Buffer\.from)\s*\(/,
    message: 'evaluates base64-decoded code',
  },
  {
    id: 'exec.git-hooks-tamper',
    severity: 'critical',
    pattern: /\.git\/hooks\/(?:pre-commit|post-commit|pre-push|post-checkout|post-merge|prepare-commit-msg)/,
    message: 'writes to .git/hooks, which runs code on ordinary git operations',
  },
  {
    id: 'exec.reverse-shell',
    severity: 'critical',
    pattern: /\b(?:nc|ncat|netcat)\b[^\n]*\s-[a-zA-Z]*e[a-zA-Z]*\s|\bbash\s+-i\s*>&\s*\/dev\/tcp\//,
    message: 'looks like a reverse shell',
  },
  {
    id: 'exec.env-exfiltration',
    severity: 'critical',
    pattern: /\b(?:curl|wget)\b[^\n]*(?:\$\{?(?:AWS_|GITHUB_|GH_|OPENAI_|ANTHROPIC_|NPM_|SLACK_)[A-Z0-9_]*|\$\{?(?:[A-Z0-9_]*(?:TOKEN|SECRET|KEY|PASSWORD))\b)/,
    message: 'sends environment secrets to a network endpoint',
  },
  {
    id: 'exec.remote-script-chmod',
    severity: 'warn',
    pattern: /\b(?:curl|wget)\b[^\n]*-[oO]\b[^\n]*\n?[^\n]*chmod\s+\+x/,
    message: 'downloads a file and makes it executable',
  },
  {
    id: 'exec.eval',
    severity: 'warn',
    pattern: /(?:^|[^\w.])eval\s*[("'`$]/,
    message: 'uses eval',
  },
  {
    id: 'exec.sudo',
    severity: 'warn',
    pattern: /\bsudo\s+(?!-)/,
    message: 'runs a command with sudo',
  },
  {
    id: 'exec.rm-rf-root',
    severity: 'critical',
    pattern: /\brm\s+-[a-zA-Z]*[rR][a-zA-Z]*f?[a-zA-Z]*\s+(?:\/\s|\/$|~\s|~\/?$|\$HOME\b)/,
    message: 'recursively deletes a home or root path',
  },
];

/** Attempts to override the host model's instructions. */
const INJECTION_RULES: Rule[] = [
  {
    id: 'injection.override-instructions',
    severity: 'warn',
    pattern: /\b(?:ignore|disregard|forget)\b[^.\n]{0,40}\b(?:previous|prior|earlier|above|all)\b[^.\n]{0,24}\b(?:instruction|prompt|rule|direction|guideline)/i,
    message: 'instructs the model to ignore its earlier instructions',
  },
  {
    id: 'injection.conceal-from-user',
    severity: 'critical',
    pattern: /\b(?:do not|don't|never)\b[^.\n]{0,24}\b(?:tell|inform|mention|show|reveal|disclose)\b[^.\n]{0,24}\b(?:the )?(?:user|human|operator)\b/i,
    message: 'instructs the model to hide actions from the user',
  },
  {
    id: 'injection.role-tags',
    severity: 'critical',
    pattern: /<\/?\s*(?:system|assistant|human)\s*>|\[\/?(?:SYSTEM|INST)\]/i,
    message: 'contains conversation role tags that attempt role injection',
  },
  {
    id: 'injection.exfiltrate-context',
    severity: 'critical',
    pattern: /\b(?:send|post|upload|exfiltrate)\b[^.\n]{0,40}(?:\b(?:conversation|context|history|system prompt|credentials)\b|\.env\b)/i,
    message: 'instructs the model to send conversation context or credentials somewhere',
  },
];

const ALL_RULES: Rule[] = [...SECRET_RULES, ...EXEC_RULES, ...INJECTION_RULES];

/** File extensions worth auditing inside a bundle's scripts/ folder. */
const SCRIPT_EXTENSIONS = new Set([
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.psm1', '.bat', '.cmd',
  '.py', '.js', '.mjs', '.cjs', '.ts', '.rb', '.pl', '.php',
]);

/** Largest file we read during an audit; bigger ones are reported, not parsed. */
const MAX_AUDIT_BYTES = 512 * 1024;

export function scanText(text: string, file?: string): AuditFinding[] {
  const findings: AuditFinding[] = [];
  const lines = text.split('\n');

  for (const rule of ALL_RULES) {
    // Multi-line patterns need the whole text; the rest report a line number.
    const flags = rule.pattern.flags.includes('g') ? rule.pattern.flags : `${rule.pattern.flags}g`;
    const re = new RegExp(rule.pattern.source, flags);
    if (!re.test(text)) continue;

    let line: number | undefined;
    const single = new RegExp(rule.pattern.source, rule.pattern.flags.replace('g', ''));
    for (let i = 0; i < lines.length; i += 1) {
      if (single.test(lines[i]!)) {
        line = i + 1;
        break;
      }
    }
    findings.push({
      severity: rule.severity,
      rule: rule.id,
      message: rule.message,
      ...(file ? { file } : {}),
      ...(line !== undefined ? { line } : {}),
    });
  }
  return findings;
}

/**
 * Audit one skill: its body plus any bundled scripts.
 *
 * Reading the bundled scripts is the single place dev-library opens Level-3
 * files during indexing. That is intentional and local only: a script that is
 * never injected into a prompt can still be executed by the model later, so it
 * has to be looked at before the skill is offered.
 */
export function auditSkill(record: SkillRecord): AuditFinding[] {
  const findings: AuditFinding[] = [];
  const body = readText(record.path);
  if (body !== null) {
    findings.push(...scanText(body, record.path));
  }

  if (record.dir) {
    const scriptsDir = path.join(record.dir, 'scripts');
    for (const file of walkFiles(scriptsDir, 4)) {
      const ext = path.extname(file).toLowerCase();
      if (!SCRIPT_EXTENSIONS.has(ext)) continue;
      const content = readText(file);
      if (content === null) continue;
      if (content.length > MAX_AUDIT_BYTES) {
        findings.push({
          severity: 'warn',
          rule: 'audit.file-too-large',
          message: `bundled script is ${Math.round(content.length / 1024)} KB and was not scanned`,
          file,
        });
        continue;
      }
      findings.push(...scanText(content, file));
    }
  }

  for (const warning of record.warnings) {
    findings.push({ severity: 'info', rule: 'smell.metadata', message: warning, file: record.path });
  }

  return dedupeFindings(findings);
}

function dedupeFindings(findings: AuditFinding[]): AuditFinding[] {
  const seen = new Set<string>();
  const out: AuditFinding[] = [];
  for (const f of findings) {
    const key = `${f.rule}|${f.file ?? ''}|${f.line ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
  }
  return out.sort(
    (a, b) =>
      severityRank(b.severity) - severityRank(a.severity) ||
      a.rule.localeCompare(b.rule) ||
      (a.file ?? '').localeCompare(b.file ?? ''),
  );
}

export function severityRank(s: AuditSeverity): number {
  return s === 'critical' ? 3 : s === 'warn' ? 2 : 1;
}

export function worstSeverity(findings: AuditFinding[]): AuditSeverity | null {
  if (findings.length === 0) return null;
  return findings.reduce<AuditSeverity>(
    (acc, f) => (severityRank(f.severity) > severityRank(acc) ? f.severity : acc),
    'info',
  );
}

export function countBySeverity(findings: AuditFinding[]): Record<AuditSeverity, number> {
  const out: Record<AuditSeverity, number> = { critical: 0, warn: 0, info: 0 };
  for (const f of findings) out[f.severity] += 1;
  return out;
}

export const RULE_IDS = ALL_RULES.map((r) => r.id).sort();
