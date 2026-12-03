import path from 'node:path';
import { buildAdapters } from '../adapters/index.js';
import { backupFile, isFile } from '../fsx.js';
import type { OsContext } from '../os-context.js';
import { clientPathSpecs, dataPaths } from '../paths.js';
import type { ClientId, DetectedClient } from '../types.js';
import { hooksInstalled, installHooks, removeHooks, type HookAction } from './tier1-hooks.js';
import { installMcp, mcpInstalled, removeMcp, type McpAction } from './tier2-mcp.js';
import {
  applyRuleBlock,
  managedRuleFile,
  pickRuleTarget,
  removeRuleBlock,
  ruleBlock,
  type RuleAction,
} from './tier3-rule.js';
import { resolveSelfPaths, type SelfPaths } from './self.js';
import { atomicWrite, readText } from '../fsx.js';
import { RULE_START } from '../harvester/minify.js';

export interface TierOutcome<A> {
  file: string;
  action: A;
}

export interface ClientBridgeReport {
  clientId: ClientId;
  label: string;
  tier1: TierOutcome<HookAction | 'not-supported'>[];
  tier2: TierOutcome<McpAction>[];
  tier3: TierOutcome<RuleAction>[];
  notes: string[];
}

export interface BridgeReport {
  dryRun: boolean;
  self: SelfPaths;
  clients: ClientBridgeReport[];
  /** Project-level rule file, written only for an explicitly trusted workspace. */
  workspaceRule: TierOutcome<RuleAction> | null;
  backedUp: string[];
}

export interface ApplyOptions {
  ctx: OsContext;
  dataDir: string;
  clients: DetectedClient[];
  dryRun?: boolean;
  /** Workspace root the user approved with --trust, if any. */
  trustedWorkspace?: string | null;
  self?: SelfPaths;
}

/** Config files to patch for a client: every one that exists, else the first. */
export function mcpTargets(client: DetectedClient, ctx: OsContext): string[] {
  const spec = clientPathSpecs(ctx)[client.id];
  const existing = spec.globalConfigs.filter((f) => isFile(f));
  if (existing.length > 0) return existing;
  return spec.globalConfigs.length > 0 ? [spec.globalConfigs[0]!] : [];
}

/**
 * Install the 3-tier bridge across every detected client.
 *
 * Tier 1 (lifecycle hooks) where the client supports them, Tier 2 (the 2-tool
 * MCP server) everywhere we can safely patch, and Tier 3 (the 5-line fallback
 * rule) for clients with no hooks. Bridges go in user-global scope, so simply
 * opening an untrusted repository never activates anything.
 */
export function applyBridges(opts: ApplyOptions): BridgeReport {
  const dryRun = opts.dryRun ?? false;
  const self = opts.self ?? resolveSelfPaths();
  const adapters = buildAdapters();
  const specs = clientPathSpecs(opts.ctx);
  const backupsDir = dataPaths(opts.dataDir, opts.ctx).backups;
  const backedUp: string[] = [];

  const backup = (file: string): void => {
    if (dryRun) return;
    backupFile(file, backupsDir);
    backedUp.push(file);
  };

  const reports: ClientBridgeReport[] = [];

  for (const client of opts.clients) {
    if (!client.detected) continue;
    const spec = specs[client.id];
    const report: ClientBridgeReport = {
      clientId: client.id,
      label: client.label,
      tier1: [],
      tier2: [],
      tier3: [],
      notes: [],
    };

    // --- Tier 1: native lifecycle hooks ---------------------------------
    if (client.hooksCapable && spec.hookConfig) {
      const file = spec.hookConfig;
      if (dryRun) {
        report.tier1.push({ file, action: hooksInstalled(file) ? 'unchanged' : 'updated' });
      } else {
        backup(file);
        report.tier1.push(installHooks(file, self));
      }
    } else {
      report.notes.push('no lifecycle hooks: enforcement relies on the MCP bridge');
    }

    // --- Tier 2: the 2-tool MCP server ----------------------------------
    if (client.canWriteMcp) {
      for (const file of mcpTargets(client, opts.ctx)) {
        if (dryRun) {
          report.tier2.push({
            file,
            action: mcpInstalled(adapters[client.id], file) ? 'unchanged' : 'installed',
          });
        } else {
          backup(file);
          report.tier2.push(installMcp(adapters[client.id], file, self));
        }
      }
    } else {
      report.tier2.push({ file: '-', action: 'unsupported' });
      report.notes.push(
        'dev-library does not patch this client’s MCP config; detected and rule-bridged only',
      );
    }

    // --- Tier 3: the fallback rule, for clients without hooks -----------
    if (!client.hooksCapable) {
      const target = pickRuleTarget(spec);
      if (!target) {
        report.notes.push('no user-global rule file: Tier 3 unavailable');
      } else if (dryRun) {
        const text = readText(target.file);
        report.tier3.push({
          file: target.file,
          action:
            text === null ? 'created' : text.includes(RULE_START) ? 'unchanged' : 'updated',
        });
      } else {
        backup(target.file);
        if (target.dedicated) {
          const content = managedRuleFile();
          const before = readText(target.file);
          if (before !== content) atomicWrite(target.file, content);
          report.tier3.push({
            file: target.file,
            action: before === null ? 'created' : before === content ? 'unchanged' : 'updated',
          });
        } else {
          report.tier3.push(applyRuleBlock(target.file));
        }
      }
    }

    reports.push(report);
  }

  // --- Project-level rule, only for a workspace the user approved --------
  let workspaceRule: TierOutcome<RuleAction> | null = null;
  if (opts.trustedWorkspace) {
    const file = path.join(opts.trustedWorkspace, 'AGENTS.md');
    if (dryRun) {
      const text = readText(file);
      workspaceRule = {
        file,
        action: text === null ? 'created' : text.includes(RULE_START) ? 'unchanged' : 'updated',
      };
    } else {
      backup(file);
      workspaceRule = applyRuleBlock(file);
    }
  }

  return { dryRun, self, clients: reports, workspaceRule, backedUp };
}

export interface RemovalReport {
  clientId: ClientId;
  label: string;
  tier1: TierOutcome<HookAction>[];
  tier2: TierOutcome<McpAction>[];
  tier3: TierOutcome<RuleAction>[];
}

export interface RemoveOptions {
  ctx: OsContext;
  clients: DetectedClient[];
  /** Also strip the block from this project's AGENTS.md. */
  workspaceRoot?: string | null;
}

/**
 * Remove every dev-library bridge, surgically.
 *
 * This deliberately does NOT restore whole files from backup. A backup captures
 * the config as it was when we first touched it, so restoring it wholesale
 * would also throw away every unrelated change the user has made since. Instead
 * we delete exactly our own tagged hook group, our own MCP entry and our own
 * marked rule block, and leave everything else untouched. The timestamped
 * backups remain available for an explicit full restore from `devlib ui`.
 */
export function removeBridges(opts: RemoveOptions): RemovalReport[] {
  const adapters = buildAdapters();
  const specs = clientPathSpecs(opts.ctx);
  const out: RemovalReport[] = [];

  for (const client of opts.clients) {
    const spec = specs[client.id];
    const report: RemovalReport = {
      clientId: client.id,
      label: client.label,
      tier1: [],
      tier2: [],
      tier3: [],
    };

    if (spec.hookConfig && isFile(spec.hookConfig)) {
      report.tier1.push({ file: spec.hookConfig, action: removeHooks(spec.hookConfig) });
    }

    for (const file of spec.globalConfigs) {
      if (!isFile(file)) continue;
      report.tier2.push({ file, action: removeMcp(adapters[client.id], file) });
    }

    const target = pickRuleTarget(spec);
    if (target && isFile(target.file)) {
      if (target.dedicated && readText(target.file)?.trim() === ruleBlock().trim()) {
        // We own this file outright; emptying it is the clean removal.
        atomicWrite(target.file, '');
        report.tier3.push({ file: target.file, action: 'updated' });
      } else {
        report.tier3.push({ file: target.file, action: removeRuleBlock(target.file) });
      }
    }

    out.push(report);
  }

  if (opts.workspaceRoot) {
    const file = path.join(opts.workspaceRoot, 'AGENTS.md');
    if (isFile(file)) {
      out.push({
        clientId: 'claude-code',
        label: 'workspace AGENTS.md',
        tier1: [],
        tier2: [],
        tier3: [{ file, action: removeRuleBlock(file) }],
      });
    }
  }

  return out;
}

/** Which tiers are currently live, for `devlib status`. */
export interface BridgeHealth {
  clientId: ClientId;
  label: string;
  hook: boolean | null;
  mcp: boolean;
  rule: boolean;
}

export function bridgeHealth(ctx: OsContext, clients: DetectedClient[]): BridgeHealth[] {
  const adapters = buildAdapters();
  const specs = clientPathSpecs(ctx);
  return clients.map((client) => {
    const spec = specs[client.id];
    const hook =
      client.hooksCapable && spec.hookConfig ? hooksInstalled(spec.hookConfig) : null;
    const mcp = spec.globalConfigs.some(
      (f) => isFile(f) && client.canWriteMcp && mcpInstalled(adapters[client.id], f),
    );
    const target = pickRuleTarget(spec);
    const rule = Boolean(
      target && isFile(target.file) && (readText(target.file) ?? '').includes(RULE_START),
    );
    return { clientId: client.id, label: client.label, hook, mcp, rule };
  });
}
