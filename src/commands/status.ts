import { detectClients } from '../adapters/index.js';
import { bridgeHealth } from '../bridges/apply.js';
import { ensureIndex } from '../harvester/index-store.js';
import { preflightRuntimes } from '../mcp-manager/binaries.js';
import { hasConflict, listEntries, loadRegistry } from '../mcp-manager/registry.js';
import { computeToolLoad } from '../mcp-manager/toolcap.js';
import { scanProcesses } from '../process-monitor/index.js';
import { findProjectRoot } from '../router/fingerprint.js';
import { resolveSkills } from '../router/resolve.js';
import { loadTelemetry } from '../router/telemetry.js';
import { countBySeverity } from '../security/auditor.js';
import { loadTrust, isTrusted } from '../security/trust.js';
import {
  bullet,
  formatNumber,
  heading,
  kv,
  plural,
  statusMark,
  style,
  type Runtime,
} from '../runtime.js';
import type { ClientId } from '../types.js';

export interface StatusOptions {
  match: string | null;
  cwd: string | null;
  audit: boolean;
}

/** Instant diagnostic report, plus an optional dry-run router test. */
export async function runStatus(
  rt: Runtime,
  opts: StatusOptions,
  out: (line: string) => void,
): Promise<number> {
  const ctx = opts.cwd ? { ...rt.ctx, cwd: opts.cwd } : rt.ctx;
  const { dataDir, paths } = rt;
  const workspaceRoot = findProjectRoot(ctx.cwd);

  const clients = detectClients(ctx, { workspaceRoot });
  const detected = clients.filter((c) => c.detected);
  const index = await ensureIndex({ ctx, dataDir, workspaceRoot, cwd: ctx.cwd });
  const registry = loadRegistry(paths.registry);
  const telemetry = loadTelemetry(paths.telemetry);
  const trust = loadTrust(paths.trust);
  const health = bridgeHealth(ctx, detected);
  const bridged = new Set<ClientId>(health.filter((h) => h.mcp).map((h) => h.clientId));
  const loads = computeToolLoad(registry, detected, bridged);

  out(style.bold('dev-library status'));
  out(kv('project', workspaceRoot));
  out(kv('workspace trust', isTrusted(trust, workspaceRoot) ? style.green('trusted') : style.yellow('not trusted')));
  out(kv('data directory', paths.root));
  if (index.refreshed.global || index.refreshed.workspace) {
    out(kv('index', style.dim('refreshed (files had changed)')));
  }

  out(heading('AI clients and bridges'));
  if (detected.length === 0) out(bullet(style.yellow('no AI clients detected')));
  for (const client of detected) {
    const h = health.find((x) => x.clientId === client.id);
    const load = loads.find((l) => l.clientId === client.id);
    const bits = [
      `hook ${statusMark(h?.hook ?? null)}`,
      `mcp ${statusMark(h?.mcp ?? false)}`,
      `rule ${statusMark(h?.rule ?? false)}`,
    ].join('  ');
    out(bullet(`${style.bold(client.label.padEnd(26))} ${bits}`));
    if (load) {
      const capText = client.toolCap
        ? `${load.activeTools}/${client.toolCap} tools (${client.toolCapKind} cap)`
        : `${load.activeTools} tools`;
      const colour =
        load.status === 'over' ? style.red : load.status === 'warn' ? style.yellow : style.dim;
      out(
        `      ${colour(capText)} ${style.dim(`· ~${formatNumber(load.estimatedTokenTax)} schema tokens`)}${
          client.nativeLazyTools ? style.dim(' · lazy-loaded') : ''
        }${client.requiresRestart ? style.yellow(' · restart to apply') : ''}`,
      );
    }
  }

  out(heading('Live token savings'));
  out(kv('router calls', formatNumber(telemetry.invocations)));
  out(kv('indexed tokens', `~${formatNumber(telemetry.totalIndexedTokens)}`));
  out(kv('injected tokens', `~${formatNumber(telemetry.injectedTokens)}`));
  out(
    kv(
      'saved',
      `${style.green(`~${formatNumber(telemetry.savedTokens)}`)} (${telemetry.savingsPercent}%)`,
    ),
  );
  if (telemetry.invocations === 0) {
    out(bullet(style.dim('no router calls yet; figures appear once an AI client uses the bridge')));
  }

  out(heading('Skills and MCP servers'));
  const entries = listEntries(registry);
  out(kv('skills indexed', plural(index.skills.length, 'skill')));
  out(
    kv(
      'modes',
      ['always', 'auto', 'manual']
        .map((mode) => `${index.skills.filter((s) => s.mode === mode).length} ${mode}`)
        .join(', '),
    ),
  );
  out(kv('mcp servers', plural(entries.length, 'server')));
  const conflicts = entries.filter(hasConflict);
  if (conflicts.length > 0) {
    out(kv('conflicts', style.yellow(conflicts.map((e) => e.id).join(', '))));
  }
  const missing = entries.filter((e) => e.binaryStatus === 'missing');
  if (missing.length > 0) out(kv('missing binaries', style.red(missing.map((e) => e.id).join(', '))));

  const runtimes = preflightRuntimes(ctx);
  const notFound = Object.entries(runtimes).filter(([, r]) => r.status !== 'ok');
  if (notFound.length > 0) {
    out(kv('runtimes not found', style.yellow(notFound.map(([n]) => n).join(', '))));
  }

  const audit = countBySeverity(index.skills.flatMap((s) => s.audit));
  const quarantined = index.skills.filter((s) => s.quarantined);
  out(heading('Security'));
  out(
    kv(
      'audit findings',
      audit.critical > 0
        ? style.red(`${audit.critical} critical, ${audit.warn} warning(s)`)
        : audit.warn > 0
          ? style.yellow(`${audit.warn} warning(s)`)
          : style.green('clean'),
    ),
  );
  out(kv('quarantined skills', quarantined.length === 0 ? style.green('none') : style.yellow(String(quarantined.length))));
  if (opts.audit) {
    for (const skill of index.skills) {
      if (skill.audit.length === 0) continue;
      out(bullet(style.bold(skill.id)));
      for (const finding of skill.audit) {
        const colour =
          finding.severity === 'critical' ? style.red : finding.severity === 'warn' ? style.yellow : style.dim;
        out(`      ${colour(finding.severity.padEnd(8))} ${finding.rule} — ${finding.message}`);
        if (finding.file) {
          out(`      ${style.dim(`${finding.file}${finding.line ? `:${finding.line}` : ''}`)}`);
        }
      }
    }
    for (const item of index.rejected) {
      out(bullet(`${style.yellow('not indexed')} ${item.path}`));
      for (const error of item.errors) out(`      ${style.dim(error)}`);
    }
  }

  const processes = await scanProcesses({ ctx, registry });
  out(heading('stdio MCP processes'));
  if (processes.length === 0) out(bullet(style.dim('none running')));
  for (const proc of processes) {
    out(
      bullet(
        `${style.bold(proc.serverId)} pid ${proc.pid} · ${proc.rssMb} MB${
          proc.orphan ? style.yellow(' · orphan') : ''
        }`,
      ),
    );
  }

  if (opts.match !== null) {
    out(heading(`Router dry run: "${opts.match}"`));
    const result = await resolveSkills({
      ctx,
      dataDir,
      cwd: ctx.cwd,
      taskHint: opts.match,
      clientId: null,
      noTelemetry: true,
    });
    out(kv('detected stack', result.project.tags.join(', ') || style.dim('none')));
    if (result.ignore.file) out(kv('.devlibignore', result.ignore.file));
    out(
      kv(
        'would inject',
        `${plural(result.matched.length, 'skill')}, ~${formatNumber(result.injectedTokens)} of ~${formatNumber(result.totalIndexedTokens)} tokens`,
      ),
    );
    for (const view of result.matched) {
      const scored = result.all.find((s) => s.skill.id === view.id);
      const breakdown = scored
        ? Object.entries(scored.breakdown)
            .filter(([, v]) => v > 0)
            .map(([k, v]) => `${k} +${v}`)
            .join(' ')
        : '';
      out(
        bullet(
          `${style.green(view.id.padEnd(28))} score ${String(view.score).padStart(3)} ${style.dim(
            `~${view.estimatedTokens} tok ${breakdown}`,
          )}`,
        ),
      );
    }
    for (const pointer of result.pointers) {
      out(bullet(`${style.cyan(pointer.id.padEnd(28))} ${style.dim(`offered on request (${pointer.reason})`)}`));
    }
    if (result.dependenciesAdded.length > 0) {
      out(kv('pulled in as deps', result.dependenciesAdded.join(', ')));
    }
    const notes = result.rejected.filter(
      (r) => r.reason !== 'below-min-score' && r.reason !== 'manual-mode',
    );
    const MAX_NOTES = 8;
    for (const rejected of notes.slice(0, MAX_NOTES)) {
      out(
        bullet(
          `${style.dim(rejected.id.padEnd(28))} ${style.yellow(rejected.reason)}${
            rejected.detail ? style.dim(` (${rejected.detail})`) : ''
          }`,
        ),
      );
    }
    if (notes.length > MAX_NOTES) {
      out(bullet(style.dim(`...and ${notes.length - MAX_NOTES} more held back`)));
    }
    const manualCount = result.rejected.filter((r) => r.reason === 'manual-mode').length;
    if (manualCount > 0) {
      out(
        kv(
          'read-on-request',
          style.dim(`${manualCount} manual skill(s), available through devlib_read`),
        ),
      );
    }
    if (result.matched.length === 0 && result.pointers.length === 0) {
      out(bullet(style.dim('nothing matched: no tokens would be spent')));
    }
  }

  return 0;
}
