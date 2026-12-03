import { detectClients } from '../adapters/index.js';
import { applyBridges } from '../bridges/apply.js';
import { resolveSelfPaths } from '../bridges/self.js';
import { ensureIndex } from '../harvester/index-store.js';
import { preflightRuntimes } from '../mcp-manager/binaries.js';
import {
  harvestRegistry,
  hasConflict,
  listEntries,
  loadRegistry,
  saveRegistry,
} from '../mcp-manager/registry.js';
import { countBySeverity } from '../security/auditor.js';
import { approve, loadTrust, saveTrust } from '../security/trust.js';
import { findProjectRoot } from '../router/fingerprint.js';
import { bullet, formatNumber, heading, kv, plural, style, type Runtime } from '../runtime.js';
import { createShortcuts, planShortcuts } from '../shortcut/index.js';
import type { ClientId } from '../types.js';

export interface ArtuseallOptions {
  dryRun: boolean;
  trust: boolean;
  noShortcut: boolean;
  clients: ClientId[];
}

/**
 * The hero command: detect everything, harvest everything, bridge everything.
 *
 * Order matters. We index and audit before touching any config, so a run that
 * finds a problem has already reported it by the time it starts writing, and
 * --dry-run exercises the same discovery path as a real run.
 */
export async function runArtuseall(
  rt: Runtime,
  opts: ArtuseallOptions,
  out: (line: string) => void,
): Promise<number> {
  const { ctx, dataDir, paths } = rt;
  const workspaceRoot = findProjectRoot(ctx.cwd);
  const self = resolveSelfPaths();

  out(style.bold(`dev-library — ${opts.dryRun ? 'dry run' : 'setting up'}`));
  out(kv('platform', ctx.platform));
  out(kv('project', workspaceRoot));
  out(kv('data directory', paths.root));

  // --- 1. detect ---------------------------------------------------------
  const all = detectClients(ctx, {
    workspaceRoot,
    only: opts.clients.length > 0 ? opts.clients : null,
  });
  const detected = all.filter((c) => c.detected);

  out(heading(`Detected ${plural(detected.length, 'AI client')}`));
  if (detected.length === 0) {
    out(bullet(style.yellow('none found. Install an AI coding client, then run this again.')));
  }
  for (const client of detected) {
    const tags: string[] = [client.format];
    if (client.hooksCapable) tags.push('hooks');
    if (client.nativeLazyTools) tags.push('lazy tools');
    if (client.toolCap) tags.push(`${client.toolCapKind} cap ${client.toolCap}`);
    if (!client.canWriteMcp) tags.push('read-only');
    out(bullet(`${style.bold(client.label)} ${style.dim(`(${tags.join(', ')})`)}`));
    for (const config of client.configs) out(`      ${style.dim(config)}`);
  }

  // --- 2. trust ----------------------------------------------------------
  if (opts.trust && !opts.dryRun) {
    saveTrust(paths.trust, approve(loadTrust(paths.trust), workspaceRoot, 'artuseall --trust'));
    out(heading('Workspace trust'));
    out(bullet(`${style.green('approved')} ${workspaceRoot}`));
  }

  // --- 3. harvest skills -------------------------------------------------
  const index = await ensureIndex({ ctx, dataDir, workspaceRoot, cwd: ctx.cwd, force: true });
  const audit = countBySeverity(index.skills.flatMap((s) => s.audit));
  const quarantined = index.skills.filter((s) => s.quarantined);

  out(heading('Skills, plugins and rules'));
  out(kv('indexed', plural(index.skills.length, 'skill')));
  out(
    kv(
      'by kind',
      ['skill-md', 'yaml-v1', 'agents-md']
        .map((kind) => `${index.skills.filter((s) => s.source === kind).length} ${kind}`)
        .join(', '),
    ),
  );
  const totalTokens = index.skills.reduce((sum, s) => sum + s.estimatedTokens, 0);
  out(kv('estimated size', `~${formatNumber(totalTokens)} tokens if all were injected`));
  if (index.rejected.length > 0) {
    out(kv('not indexed', style.yellow(plural(index.rejected.length, 'file')), 22));
    for (const item of index.rejected.slice(0, 5)) {
      out(`      ${style.dim(item.path)} — ${item.errors[0] ?? 'invalid'}`);
    }
  }

  out(heading('Security audit'));
  out(
    kv(
      'findings',
      audit.critical > 0
        ? style.red(`${audit.critical} critical, ${audit.warn} warning(s)`)
        : audit.warn > 0
          ? style.yellow(`${audit.warn} warning(s)`)
          : style.green('clean'),
    ),
  );
  for (const skill of index.skills) {
    for (const finding of skill.audit.filter((f) => f.severity === 'critical')) {
      out(bullet(`${style.red(skill.id)}: ${finding.message} ${style.dim(finding.rule)}`));
    }
  }
  if (quarantined.length > 0) {
    out(
      kv(
        'quarantined',
        style.yellow(
          `${plural(quarantined.length, 'workspace skill')} — run with --trust to activate`,
        ),
      ),
    );
  }

  // --- 4. harvest MCP servers -------------------------------------------
  const registry = harvestRegistry(ctx, detected, loadRegistry(paths.registry));
  if (!opts.dryRun) saveRegistry(paths.registry, registry);
  const entries = listEntries(registry);
  const conflicts = entries.filter(hasConflict);
  const missingBinaries = entries.filter((e) => e.binaryStatus === 'missing');
  const relativeBinaries = entries.filter((e) => e.binaryStatus === 'relative-warning');

  out(heading('MCP servers and connectors'));
  out(kv('in master registry', plural(entries.length, 'server')));
  out(
    kv(
      'transports',
      `${entries.filter((e) => e.variants[e.canonicalVariant]?.def.transport === 'stdio').length} stdio, ${
        entries.filter((e) => e.variants[e.canonicalVariant]?.def.transport === 'http').length
      } http`,
    ),
  );
  if (conflicts.length > 0) {
    out(kv('config conflicts', style.yellow(plural(conflicts.length, 'server'))));
    for (const entry of conflicts) {
      out(bullet(`${entry.id}: ${plural(entry.variants.length, 'variant')} — pick one in devlib ui`));
    }
  }
  if (missingBinaries.length > 0) {
    out(kv('missing binaries', style.red(plural(missingBinaries.length, 'server'))));
    for (const entry of missingBinaries) {
      out(bullet(`${entry.id}: ${style.dim('use Pin Path in devlib ui')}`));
    }
  }
  if (relativeBinaries.length > 0) {
    out(kv('relative commands', style.yellow(plural(relativeBinaries.length, 'server'))));
  }

  const runtimes = preflightRuntimes(ctx);
  const missingRuntimes = Object.entries(runtimes).filter(([, r]) => r.status !== 'ok');
  out(
    kv(
      'runtime preflight',
      missingRuntimes.length === 0
        ? style.green('node, npx, uvx, python all found')
        : style.yellow(`not found: ${missingRuntimes.map(([name]) => name).join(', ')}`),
    ),
  );

  // --- 5. bridges --------------------------------------------------------
  const report = applyBridges({
    ctx,
    dataDir,
    clients: detected,
    self,
    dryRun: opts.dryRun,
    ...(opts.trust ? { trustedWorkspace: workspaceRoot } : {}),
  });

  out(heading(opts.dryRun ? 'Bridges that would be installed' : 'Bridges installed'));
  out(kv('node binary', self.nodePath));
  out(kv('cli path', self.cliPath));
  for (const client of report.clients) {
    const parts: string[] = [];
    if (client.tier1.length > 0) parts.push(`hooks ${client.tier1.map((t) => t.action).join('/')}`);
    if (client.tier2.length > 0) parts.push(`mcp ${client.tier2.map((t) => t.action).join('/')}`);
    if (client.tier3.length > 0) parts.push(`rule ${client.tier3.map((t) => t.action).join('/')}`);
    out(bullet(`${style.bold(client.label)} ${style.dim(parts.join(', ') || 'nothing to do')}`));
    for (const note of client.notes) out(`      ${style.dim(note)}`);
  }
  if (report.workspaceRule) {
    out(bullet(`workspace rule ${report.workspaceRule.action} ${style.dim(report.workspaceRule.file)}`));
  }
  if (!opts.dryRun && report.backedUp.length > 0) {
    out(kv('backups', `${plural(report.backedUp.length, 'file')} in ${paths.backups}`));
  }

  // --- 6. shortcut -------------------------------------------------------
  out(heading('Desktop shortcut'));
  if (opts.noShortcut) {
    out(bullet(style.dim('skipped (--no-shortcut)')));
  } else if (opts.dryRun) {
    for (const file of planShortcuts(ctx, self, dataDir).files) {
      out(bullet(style.dim(file.path)));
    }
  } else {
    const result = await createShortcuts(ctx, self, dataDir);
    for (const file of result.created) out(bullet(file));
    for (const failure of result.failed) {
      out(bullet(style.yellow(`${failure.path}: ${failure.error}`)));
    }
  }

  // --- 7. summary --------------------------------------------------------
  const restartNeeded = detected.filter((c) => c.requiresRestart);
  out(heading('Ready'));
  out(
    kv(
      'summary',
      `${plural(detected.length, 'client')} bridged, ${plural(index.skills.length, 'skill')} indexed, ${plural(entries.length, 'MCP server')} managed`,
    ),
  );
  if (restartNeeded.length > 0) {
    out(kv('restart to apply', restartNeeded.map((c) => c.label).join(', ')));
  }
  out(kv('next', `${style.cyan('devlib ui')} for the control panel, ${style.cyan('devlib status')} for a report`));
  if (opts.dryRun) out(`\n${style.yellow('Dry run: nothing was written.')}`);

  return 0;
}
