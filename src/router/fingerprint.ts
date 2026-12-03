import path from 'node:path';
import { isDir, isFile, listDir, readJson, readText } from '../fsx.js';

export interface ProjectFingerprint {
  root: string;
  /** Lowercase stack tags, sorted and deduplicated. */
  tags: string[];
  /** Root-relative forward-slash paths used for glob matching. */
  files: string[];
  /** Marker files that produced the tags, for `status` output. */
  markers: string[];
}

/** Root markers we recognise, mapped to the tags they imply. */
const MARKERS: { file: string; tags: string[] }[] = [
  { file: 'package.json', tags: ['node', 'javascript'] },
  { file: 'tsconfig.json', tags: ['typescript'] },
  { file: 'jsconfig.json', tags: ['javascript'] },
  { file: 'deno.json', tags: ['deno'] },
  { file: 'bun.lockb', tags: ['bun'] },
  { file: 'pnpm-lock.yaml', tags: ['pnpm'] },
  { file: 'yarn.lock', tags: ['yarn'] },
  { file: 'Cargo.toml', tags: ['rust'] },
  { file: 'pyproject.toml', tags: ['python'] },
  { file: 'requirements.txt', tags: ['python'] },
  { file: 'setup.py', tags: ['python'] },
  { file: 'Pipfile', tags: ['python'] },
  { file: 'go.mod', tags: ['go'] },
  { file: 'pom.xml', tags: ['java', 'maven'] },
  { file: 'build.gradle', tags: ['java', 'gradle'] },
  { file: 'build.gradle.kts', tags: ['kotlin', 'gradle'] },
  { file: 'Gemfile', tags: ['ruby'] },
  { file: 'composer.json', tags: ['php'] },
  { file: 'pubspec.yaml', tags: ['dart', 'flutter'] },
  { file: 'Dockerfile', tags: ['docker'] },
  { file: 'docker-compose.yml', tags: ['docker', 'compose'] },
  { file: 'docker-compose.yaml', tags: ['docker', 'compose'] },
  { file: 'Makefile', tags: ['make'] },
  { file: 'angular.json', tags: ['angular'] },
  { file: 'svelte.config.js', tags: ['svelte'] },
  { file: 'nuxt.config.ts', tags: ['nuxt', 'vue'] },
  { file: 'remix.config.js', tags: ['remix', 'react'] },
  { file: 'astro.config.mjs', tags: ['astro'] },
  { file: 'vercel.json', tags: ['vercel'] },
  { file: 'netlify.toml', tags: ['netlify'] },
  { file: 'serverless.yml', tags: ['serverless'] },
  { file: 'terraform.tf', tags: ['terraform'] },
  { file: 'main.tf', tags: ['terraform'] },
  { file: 'Chart.yaml', tags: ['helm', 'kubernetes'] },
  { file: 'CMakeLists.txt', tags: ['cmake', 'cpp'] },
  { file: '.ruby-version', tags: ['ruby'] },
];

/** Prefix-matched root files, for things like next.config.* */
const PREFIX_MARKERS: { prefix: string; tags: string[] }[] = [
  { prefix: 'next.config.', tags: ['nextjs', 'react'] },
  { prefix: 'vite.config.', tags: ['vite'] },
  { prefix: 'tailwind.config.', tags: ['tailwind', 'css'] },
  { prefix: 'vitest.config.', tags: ['vitest', 'testing'] },
  { prefix: 'jest.config.', tags: ['jest', 'testing'] },
  { prefix: 'playwright.config.', tags: ['playwright', 'testing'] },
  { prefix: 'cypress.config.', tags: ['cypress', 'testing'] },
  { prefix: 'webpack.config.', tags: ['webpack'] },
  { prefix: 'rollup.config.', tags: ['rollup'] },
  { prefix: 'eslint.config.', tags: ['eslint', 'linting'] },
  { prefix: 'svelte.config.', tags: ['svelte'] },
  { prefix: 'drizzle.config.', tags: ['drizzle', 'database'] },
];

const SUFFIX_MARKERS: { suffix: string; tags: string[] }[] = [
  { suffix: '.csproj', tags: ['dotnet', 'csharp'] },
  { suffix: '.sln', tags: ['dotnet'] },
  { suffix: '.tf', tags: ['terraform'] },
  { suffix: '.podspec', tags: ['ios', 'swift'] },
];

/** npm dependency names mapped to the tags they imply. */
const DEP_TAGS: Record<string, string[]> = {
  react: ['react'],
  'react-dom': ['react'],
  next: ['nextjs', 'react'],
  vue: ['vue'],
  nuxt: ['nuxt', 'vue'],
  svelte: ['svelte'],
  '@angular/core': ['angular'],
  'solid-js': ['solid'],
  express: ['express', 'backend'],
  fastify: ['fastify', 'backend'],
  '@nestjs/core': ['nestjs', 'backend'],
  koa: ['koa', 'backend'],
  hono: ['hono', 'backend'],
  typescript: ['typescript'],
  vitest: ['vitest', 'testing'],
  jest: ['jest', 'testing'],
  mocha: ['mocha', 'testing'],
  '@playwright/test': ['playwright', 'testing'],
  cypress: ['cypress', 'testing'],
  prisma: ['prisma', 'database'],
  '@prisma/client': ['prisma', 'database'],
  'drizzle-orm': ['drizzle', 'database'],
  mongoose: ['mongodb', 'database'],
  pg: ['postgres', 'database'],
  mysql2: ['mysql', 'database'],
  redis: ['redis'],
  tailwindcss: ['tailwind', 'css'],
  'styled-components': ['css-in-js'],
  graphql: ['graphql'],
  '@apollo/client': ['graphql', 'apollo'],
  trpc: ['trpc'],
  '@trpc/server': ['trpc'],
  zod: ['zod', 'validation'],
  electron: ['electron'],
  'react-native': ['react-native', 'mobile'],
  expo: ['expo', 'mobile'],
  three: ['threejs', '3d'],
  eslint: ['eslint', 'linting'],
  prettier: ['prettier', 'formatting'],
};

/** Python/Rust/Go dependency keywords found in their manifests. */
const TEXT_DEP_TAGS: { needle: RegExp; tags: string[] }[] = [
  { needle: /\bdjango\b/i, tags: ['django', 'backend'] },
  { needle: /\bflask\b/i, tags: ['flask', 'backend'] },
  { needle: /\bfastapi\b/i, tags: ['fastapi', 'backend'] },
  { needle: /\bpytest\b/i, tags: ['pytest', 'testing'] },
  { needle: /\bnumpy\b/i, tags: ['numpy', 'data'] },
  { needle: /\bpandas\b/i, tags: ['pandas', 'data'] },
  { needle: /\btorch\b/i, tags: ['pytorch', 'ml'] },
  { needle: /\btensorflow\b/i, tags: ['tensorflow', 'ml'] },
  { needle: /\bsqlalchemy\b/i, tags: ['sqlalchemy', 'database'] },
  { needle: /\btokio\b/i, tags: ['tokio', 'async'] },
  { needle: /\bactix\b/i, tags: ['actix', 'backend'] },
  { needle: /\baxum\b/i, tags: ['axum', 'backend'] },
  { needle: /\bserde\b/i, tags: ['serde'] },
  { needle: /\bgin-gonic\b/i, tags: ['gin', 'backend'] },
  { needle: /\brails\b/i, tags: ['rails', 'backend'] },
  { needle: /\blaravel\b/i, tags: ['laravel', 'backend'] },
];

/** How many root-relative files we collect for glob matching. */
const MAX_FILES = 4000;

/**
 * Fingerprint a project with no AI involvement and no network: just a scan of
 * root markers and dependency manifests. This is the zero-token half of the
 * router.
 */
export function fingerprintProject(root: string): ProjectFingerprint {
  const tags = new Set<string>();
  const markers: string[] = [];

  if (!isDir(root)) {
    return { root, tags: [], files: [], markers: [] };
  }

  const rootEntries = listDir(root);
  const rootNames = new Set(rootEntries.filter((e) => !e.isDir).map((e) => e.name));

  for (const m of MARKERS) {
    if (rootNames.has(m.file)) {
      m.tags.forEach((t) => tags.add(t));
      markers.push(m.file);
    }
  }
  for (const name of rootNames) {
    for (const m of PREFIX_MARKERS) {
      if (name.startsWith(m.prefix)) {
        m.tags.forEach((t) => tags.add(t));
        markers.push(name);
      }
    }
    for (const m of SUFFIX_MARKERS) {
      if (name.endsWith(m.suffix)) {
        m.tags.forEach((t) => tags.add(t));
        markers.push(name);
      }
    }
  }

  if (isDir(path.join(root, '.github', 'workflows'))) {
    tags.add('github-actions');
    tags.add('ci');
    markers.push('.github/workflows');
  }
  if (isDir(path.join(root, '.git'))) {
    tags.add('git');
  }
  if (isFile(path.join(root, 'prisma', 'schema.prisma'))) {
    tags.add('prisma');
    tags.add('database');
    markers.push('prisma/schema.prisma');
  }
  if (isDir(path.join(root, 'k8s')) || isDir(path.join(root, 'kubernetes'))) {
    tags.add('kubernetes');
  }

  // package.json dependencies
  if (rootNames.has('package.json')) {
    const pkg = readJson<{
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      type?: string;
      workspaces?: unknown;
      packageManager?: string;
    }>(path.join(root, 'package.json'), {});
    const deps = {
      ...(pkg.dependencies ?? {}),
      ...(pkg.devDependencies ?? {}),
      ...(pkg.peerDependencies ?? {}),
    };
    for (const name of Object.keys(deps)) {
      const mapped = DEP_TAGS[name];
      if (mapped) mapped.forEach((t) => tags.add(t));
    }
    if (pkg.type === 'module') tags.add('esm');
    if (pkg.workspaces) tags.add('monorepo');
    if (typeof pkg.packageManager === 'string') {
      const pm = pkg.packageManager.split('@')[0];
      if (pm) tags.add(pm);
    }
  }

  // Text manifests for the other ecosystems.
  for (const manifest of ['pyproject.toml', 'requirements.txt', 'Cargo.toml', 'go.mod', 'Gemfile', 'composer.json']) {
    if (!rootNames.has(manifest)) continue;
    const text = readText(path.join(root, manifest));
    if (text === null) continue;
    for (const dep of TEXT_DEP_TAGS) {
      if (dep.needle.test(text)) dep.tags.forEach((t) => tags.add(t));
    }
  }

  return {
    root,
    tags: [...tags].sort(),
    files: collectFiles(root),
    markers: [...new Set(markers)].sort(),
  };
}

/** Root-relative forward-slash file list, capped and depth-limited. */
function collectFiles(root: string): string[] {
  const out: string[] = [];
  const skip = new Set([
    'node_modules', '.git', 'dist', 'build', 'out', 'target', '.next', '.nuxt',
    'vendor', '__pycache__', '.venv', 'venv', 'coverage', '.gradle', '.idea',
    '.turbo', '.cache', 'tmp', '.svelte-kit',
  ]);

  const visit = (dir: string, depth: number): void => {
    if (depth > 6 || out.length >= MAX_FILES) return;
    for (const entry of listDir(dir)) {
      if (out.length >= MAX_FILES) return;
      if (entry.isDir) {
        if (skip.has(entry.name)) continue;
        visit(entry.path, depth + 1);
      } else {
        out.push(path.relative(root, entry.path).replace(/\\/g, '/'));
      }
    }
  };
  visit(root, 0);
  return out.sort();
}

/**
 * Nearest ancestor of `from` that looks like a project root.
 *
 * Falls back to `from` itself so the router always has a workspace to reason
 * about, even in a bare directory.
 */
export function findProjectRoot(from: string): string {
  const anchors = [
    '.git', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod',
    'pom.xml', 'build.gradle', 'build.gradle.kts', 'composer.json', 'Gemfile',
  ];
  let dir = path.resolve(from);
  for (let i = 0; i < 64; i += 1) {
    for (const anchor of anchors) {
      if (isFile(path.join(dir, anchor)) || isDir(path.join(dir, anchor))) return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(from);
}
