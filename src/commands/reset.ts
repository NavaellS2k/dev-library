import { detectClients } from '../adapters/index.js';
import { removeBridges } from '../bridges/apply.js';
import { resolveSelfPaths } from '../bridges/self.js';
import { earliestBackups } from '../fsx.js';
import { findProjectRoot } from '../router/fingerprint.js';
import { bullet, heading, kv, plural, style, type Runtime } from '../runtime.js';
import { removeShortcuts } from '../shortcut/index.js';

/**
 * Remove every dev-library bridge and the desktop shortcut.
 *
 * Deliberately surgical rather than a wholesale restore from backup: the
 * backups were taken when we first touched each file, so restoring them would
 * also discard every unrelated change the user has made since. We delete only
 * our own markers and point at the backups for anyone who does want the
 * original file back.
 */
export async function runReset(
  rt: Runtime,
  opts: { yes: boolean },
  out: (line: string) => void,
): Promise<number> {
  const { ctx, paths } = rt;
  const workspaceRoot = findProjectRoot(ctx.cwd);
  const clients = detectClients(ctx, { workspaceRoot });

  if (!opts.yes) {
    out(style.bold('devlib reset will:'));
    out(bullet('remove the dev-library MCP entry from every AI client config'));
    out(bullet('remove the dev-library lifecycle hooks'));
    out(bullet('remove the dev-library rule block from rule files'));
    out(bullet('delete the desktop shortcut'));
    out('');
    out(style.dim('Your own settings, skills and other MCP servers are left untouched.'));
    out(`Re-run with ${style.cyan('devlib reset --yes')} to proceed.`);
    return 0;
  }

  const reports = removeBridges({ ctx, clients, workspaceRoot });
  out(style.bold('Removing bridges'));
  let changed = 0;
  for (const report of reports) {
    const actions = [...report.tier1, ...report.tier2, ...report.tier3].filter(
      (t) => t.action === 'updated',
    );
    if (actions.length === 0) continue;
    changed += actions.length;
    out(bullet(style.bold(report.label)));
    for (const action of actions) out(`      ${style.dim(action.file)}`);
  }
  if (changed === 0) out(bullet(style.dim('nothing was installed')));

  const removed = removeShortcuts(ctx, resolveSelfPaths(), rt.dataDir);
  out(heading('Desktop shortcut'));
  if (removed.length === 0) out(bullet(style.dim('nothing to remove')));
  for (const file of removed) out(bullet(file));

  const backups = earliestBackups(paths.backups);
  out(heading('Done'));
  out(kv('markers removed', plural(changed, 'file')));
  out(
    kv(
      'original backups',
      backups.size === 0
        ? style.dim('none')
        : `${plural(backups.size, 'file')} kept in ${paths.backups}`,
    ),
  );
  if (backups.size > 0) {
    out(style.dim('  Use "Restore all originals" in devlib ui for a full byte-for-byte restore.'));
  }
  return 0;
}
