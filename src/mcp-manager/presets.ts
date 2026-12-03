import { atomicWriteJson, readJson } from '../fsx.js';
import type { McpRegistry, RegistryEntry } from '../types.js';
import { listEntries } from './registry.js';

export type BuiltinPreset = 'vibe-coding-full' | 'token-saver' | 'web-dev' | 'backend';

export interface PresetDefinition {
  id: string;
  label: string;
  builtin: boolean;
  /** Explicit server ids, for a saved custom preset. */
  serverIds?: string[];
}

export interface PresetStore {
  schema_version: 1;
  /** User-saved presets, keyed by id. */
  custom: Record<string, { label: string; serverIds: string[] }>;
  activePreset: string | null;
}

export const EMPTY_PRESETS: PresetStore = { schema_version: 1, custom: {}, activePreset: null };

export const BUILTIN_PRESETS: { id: BuiltinPreset; label: string; description: string }[] = [
  { id: 'vibe-coding-full', label: 'Vibe Coding Full', description: 'Every server that passed its last health check.' },
  { id: 'token-saver', label: 'Minimal / Token Saver', description: 'Smallest schemas first, kept under a tight token budget.' },
  { id: 'web-dev', label: 'Web Dev', description: 'Front-end, browser, design and docs servers.' },
  { id: 'backend', label: 'Backend', description: 'Databases, infrastructure, cloud and API servers.' },
];

/** Token budget the Token Saver preset keeps the total schema tax under. */
export const TOKEN_SAVER_BUDGET = 2000;

const WEB_KEYWORDS = [
  'browser', 'playwright', 'puppeteer', 'chrome', 'figma', 'design', 'css',
  'tailwind', 'react', 'next', 'vue', 'svelte', 'web', 'http', 'fetch',
  'docs', 'documentation', 'lighthouse', 'a11y', 'accessibility', 'screenshot',
];

const BACKEND_KEYWORDS = [
  'postgres', 'mysql', 'sqlite', 'mongo', 'redis', 'database', 'db', 'sql',
  'prisma', 'supabase', 'aws', 'gcp', 'azure', 'kubernetes', 'k8s', 'docker',
  'terraform', 'infra', 'queue', 'kafka', 'grpc', 'api', 'server', 'auth',
  'stripe', 'sentry', 'datadog',
];

function matchesKeywords(entry: RegistryEntry, keywords: string[]): boolean {
  const haystack = [entry.id, ...entry.tools.map((t) => t.name)].join(' ').toLowerCase();
  return keywords.some((k) => haystack.includes(k));
}

export function loadPresets(file: string): PresetStore {
  const raw = readJson<PresetStore>(file, EMPTY_PRESETS);
  if (!raw || typeof raw.custom !== 'object' || raw.custom === null) return { ...EMPTY_PRESETS };
  return { schema_version: 1, custom: raw.custom, activePreset: raw.activePreset ?? null };
}

export function savePresets(file: string, store: PresetStore): void {
  atomicWriteJson(file, store);
}

/**
 * Which servers a preset enables.
 *
 * These are heuristics over server ids and advertised tool names, not a
 * curated catalogue, so they are documented as a starting point the user then
 * adjusts. Token Saver is the one with teeth: it sorts by schema size and stops
 * at a real token budget.
 */
export function resolvePreset(
  registry: McpRegistry,
  preset: string,
  custom: PresetStore['custom'] = {},
): string[] {
  const entries = listEntries(registry);

  if (preset === 'vibe-coding-full') {
    return entries.filter((e) => e.lastHealthOk !== false).map((e) => e.id).sort();
  }

  if (preset === 'token-saver') {
    const sorted = [...entries]
      .filter((e) => e.lastHealthOk !== false)
      .sort(
        (a, b) =>
          a.estimatedSchemaTokens - b.estimatedSchemaTokens || a.id.localeCompare(b.id),
      );
    const chosen: string[] = [];
    let total = 0;
    for (const entry of sorted) {
      const cost = entry.estimatedSchemaTokens;
      if (total + cost > TOKEN_SAVER_BUDGET && chosen.length > 0) continue;
      chosen.push(entry.id);
      total += cost;
    }
    return chosen.sort();
  }

  if (preset === 'web-dev') {
    return entries.filter((e) => matchesKeywords(e, WEB_KEYWORDS)).map((e) => e.id).sort();
  }

  if (preset === 'backend') {
    return entries.filter((e) => matchesKeywords(e, BACKEND_KEYWORDS)).map((e) => e.id).sort();
  }

  const saved = custom[preset];
  return saved ? [...saved.serverIds].sort() : [];
}

export function listPresets(store: PresetStore): PresetDefinition[] {
  const builtin: PresetDefinition[] = BUILTIN_PRESETS.map((p) => ({
    id: p.id,
    label: p.label,
    builtin: true,
  }));
  const custom: PresetDefinition[] = Object.keys(store.custom)
    .sort()
    .map((id) => ({ id, label: store.custom[id]!.label, builtin: false, serverIds: store.custom[id]!.serverIds }));
  return [...builtin, ...custom];
}

export function savePreset(
  store: PresetStore,
  id: string,
  label: string,
  serverIds: string[],
): PresetStore {
  return {
    schema_version: 1,
    custom: { ...store.custom, [id]: { label, serverIds: [...serverIds].sort() } },
    activePreset: store.activePreset,
  };
}

export function deletePreset(store: PresetStore, id: string): PresetStore {
  const next = { ...store.custom };
  delete next[id];
  return { schema_version: 1, custom: next, activePreset: store.activePreset === id ? null : store.activePreset };
}
