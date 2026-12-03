# dev-library

[![CI](https://github.com/NavaellS2k/dev-library/actions/workflows/ci.yml/badge.svg)](https://github.com/NavaellS2k/dev-library/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org)

**One control plane for every local AI skill, plugin, connector and MCP server on your machine.**

You have skills in `~/.claude/skills`, MCP servers configured three different ways in four
different clients, a Codex TOML file, a Zed `context_servers` block, and no idea which of them are
actually loaded or what they cost you in tokens. `dev-library` finds all of it, unifies it without
reinstalling anything, and routes only the skills that apply to the project you are in.

```bash
devlib artuseall
```

That one command detects every AI coding client on the machine, harvests and audits every skill and
MCP server it can find, bridges them all, and puts a shortcut on your desktop.

- **Zero tokens spent routing.** Project detection and skill matching are deterministic local code.
  No LLM call, no network request.
- **Zero background cost.** No daemon, no watcher. The index self-heals from file mtimes on the way
  in; the dashboard exits ten seconds after you close the window.
- **Zero Electron, zero Docker, zero database.** Three runtime dependencies, a 42.6 KB dashboard
  served by Node's own `http`.
- **Four commands.** That is the entire public surface.

---

## Contents

- [Install](#install)
- [The four commands](#the-four-commands)
- [How the router works](#how-the-router-works)
- [Supported clients](#supported-clients)
- [Writing skills](#writing-skills)
- [`.devlibignore`](#devlibignore)
- [Security and workspace trust](#security-and-workspace-trust)
- [The control panel](#the-control-panel)
- [Portable packs](#portable-packs)
- [Architecture](#architecture)
- [Measured numbers](#measured-numbers)
- [What this does not do](#what-this-does-not-do)
- [Development](#development)

---

## Install

Node.js 20 or newer. Nothing else.

```bash
npm install -g github:NavaellS2k/dev-library
devlib artuseall
```

**Linux / macOS**

```bash
curl -fsSL https://raw.githubusercontent.com/NavaellS2k/dev-library/main/install.sh | sh
```

**Windows (PowerShell)**

```powershell
irm https://raw.githubusercontent.com/NavaellS2k/dev-library/main/install.ps1 | iex
```

Both installers run `devlib artuseall` at the end. Pass `--no-setup` / `-NoSetup` to skip that.

No step needs administrator rights, and nothing creates a symlink.

---

## The four commands

### `devlib artuseall`

The one you run first, and again whenever you install a new AI client or skill.

```
devlib artuseall [--dry-run] [--trust] [--no-shortcut] [--clients <list>]
```

It detects your OS, every installed AI client, every logged-in CLI profile, every IDE plugin and
connector config, every local MCP server on both transports, your global skills, and the active
project. Then it harvests, lints, deduplicates by SHA-256, flags conflicting MCP definitions,
preflights runtime binaries, security-audits everything, installs the three-tier bridge with atomic
writes and timestamped backups, and creates the desktop shortcut.

| Flag | What it does |
|---|---|
| `--dry-run` | Reports everything it would do and writes nothing at all |
| `--trust` | Approves the current directory, so project-local skills and hooks can activate |
| `--no-shortcut` | Skips the desktop shortcut |
| `--clients <list>` | Comma-separated client ids, e.g. `--clients cursor,vscode` |

Your original files are never altered in place: every change is a temp-file-plus-rename, and a
timestamped copy of the original goes into `backups/` first.

### `devlib ui`

```
devlib ui [--port <num>] [--no-open]
```

Opens the control panel in a frameless browser window. Every granular control lives here — per-client
MCP toggles, presets, conflict pickers, path pinning, health checks, pack export/import, trust
approvals, the router tester, process cleanup and backup restore.

The server binds to `127.0.0.1` only, requires a fresh random token per launch, and exits ten
seconds after you close the window.

### `devlib status`

```
devlib status [--match "<prompt>"] [--cwd <dir>] [--audit]
```

An instant report: which clients are detected, which bridge tiers are live, live token savings, MCP
token tax and tool-cap headroom, missing binaries, audit findings, and running MCP processes.

`--match` is the interesting one. It dry-runs the router against a task and shows you exactly what
would be injected and why:

```
$ devlib status --match "add a new component with a hook"

Router dry run: "add a new component with a hook"
  detected stack         javascript, node, react, typescript
  would inject           1 skill, ~11 of ~11 tokens
  • tsx-rules                    score  45 ~11 tok globs +45
```

### `devlib reset`

```
devlib reset [--yes]
```

Removes every `dev-library` bridge and the desktop shortcut.

This is **surgical, not a wholesale restore**. The backups were taken when we first touched each
file, so restoring them would also discard every unrelated change you have made since. `reset`
deletes exactly our own tagged hook group, our own MCP entry and our own marked rule block, and
leaves the rest byte-for-byte. The timestamped backups stay available, and the control panel has a
one-click full restore if you ever want the original file back.

### Hidden commands

Two more commands exist but are left out of `--help`, because AI clients call them and people do
not:

- `devlib serve` — the 2-tool stdio MCP server.
- `devlib hook` — the stdin/stdout lifecycle hook runner.

---

## How the router works

Every part of this runs locally, in ordinary code. No tokens are spent deciding which skills to use.

**1. Fingerprint the project.** Root markers (`package.json`, `tsconfig.json`, `Cargo.toml`,
`pyproject.toml`, `go.mod`, `pom.xml`, `build.gradle`, `Dockerfile`, `.github/`, framework configs)
plus dependency manifests become stack tags like `typescript`, `react`, `nextjs`, `vitest`,
`postgres`.

**2. Score every skill.**

| Signal | Weight |
|---|---|
| `match.globs` hits a real project file | **+45** |
| `match.files` exists in the project | **+30** |
| `match.stack` matches a detected tag | **+25** |
| `match.keywords` appears in the task | **+15** |

A skill activates at **30** or more by default, tunable per skill with `match.min_score`.

> One consequence worth stating plainly: a skill whose only criterion is `match.stack` scores 25 and
> therefore does **not** activate on its own. "This is a TypeScript repo" says nothing about the task
> at hand. Give it a second signal, or set `min_score: 25`.

**3. Hard rejects**, checked before scoring: `exclude_stack`, `exclude_keywords`, a `clients`
mismatch, a `.devlibignore` match, or an untrusted workspace.

**4. Resolve conflicts and dependencies.** `conflicts_with` is treated as symmetric and decided by
score, then priority, then id. `dependencies` are pulled in even if they did not score, because the
skill that needs them said so — unless they are quarantined or ignored, which outranks a dependency
edge.

**5. Fit the budget.** 1500 tokens per injection by default; `mode: always` skills share a tight 300
token cap so project conventions cannot eat the budget. Anything that does not fit is offered as an
id and a one-line summary that the model can fetch with `devlib_read`. Content already sent in this
session degrades to a pointer automatically.

**6. Emit in cache-stable order.** Selection uses score, but **emission is sorted by priority then
id** — never by score. Score shifts with every task hint, so ordering by it would rewrite the prompt
prefix each turn and cold-start the upstream prompt cache.

### The three-tier bridge

| Tier | Mechanism | Where |
|---|---|---|
| **1. Native hooks** | `devlib hook` on `SessionStart` and `UserPromptSubmit` | Clients with lifecycle hooks (Claude Code) |
| **2. MCP bridge** | `devlib serve`, two tools, absolute binary paths | Every client whose config we can safely patch |
| **3. Fallback rule** | A five-line block between `<!-- DEV-LIBRARY:START -->` markers | Clients with no hooks |

Tier 2 writes **absolute paths** for both the Node binary and the CLI script. This matters more than
it looks: Claude Desktop, Cursor, VS Code and Zed spawn MCP servers without your shell, so they do
not inherit `PATH`, and a bare `npx` or `devlib` simply never launches.

Tier 3 prefers a dedicated file in a client's user-global rules directory (so we own the whole file
and installing or removing it cannot touch anything you wrote). Project-level rule files are only
written when you pass `--trust`, because that is you telling us the workspace is yours.

### The two MCP tools

`dev-library` exposes exactly two tools, with a combined schema of **214 estimated tokens**:

```
devlib_resolve(cwd, task_hint, max_tokens?)   Skills that apply to this task
devlib_read(skill_ids[], resource_path?)      Full text, or one bundled file
```

It deliberately does **not** proxy your other MCP servers. Proxy-wrapping them would flatten every
downstream tool schema into this server's `tools/list` and defeat the native lazy tool loading that
Claude Code and Cursor rely on — the opposite of saving tokens. Other servers are managed through
the control panel and left to talk to their clients directly.

---

## Supported clients

| Client | Config | Root key | Format | Tool cap | Hooks | MCP writes |
|---|---|---|---|---|---|---|
| Claude Code | `~/.claude.json`, `~/.claude/settings.json` | `mcpServers` | JSON | — | ✅ | ✅ |
| Claude Desktop | `%APPDATA%\Claude\claude_desktop_config.json`<br>`~/Library/Application Support/Claude/…`<br>`~/.config/Claude/…` | `mcpServers` | JSON | — | — | ✅ |
| Cursor | `~/.cursor/mcp.json`, `.cursor/mcp.json` | `mcpServers` | JSON | 40 (soft) | — | ✅ |
| VS Code / Copilot | `%APPDATA%\Code\User\mcp.json`<br>`~/.config/Code/User/mcp.json`<br>`~/Library/Application Support/Code/User/mcp.json`<br>`.vscode/mcp.json` | **`servers`** | JSON | **128 (hard)** | — | ✅ |
| Windsurf / Devin | `~/.config/devin/mcp_config.json`<br>`%APPDATA%\devin\mcp_config.json`<br>`~/.codeium/windsurf/mcp_config.json` | `mcpServers` | JSON | **100 (hard)** | — | ✅ |
| Gemini CLI / Antigravity | `~/.gemini/settings.json`, `.gemini/settings.json` | `mcpServers` | JSON | — | — | ✅ |
| OpenAI Codex CLI | `~/.codex/config.toml` | **`mcp_servers`** | **TOML** | — | — | ✅ |
| Zed | `~/.config/zed/settings.json`<br>`%APPDATA%\Zed\settings.json` | **`context_servers`** | JSON | — | — | ✅ |
| Cline | `~/.cline/data/settings/cline_mcp_settings.json`<br>`$CLINE_MCP_SETTINGS_PATH`<br>VS Code `globalStorage` | `mcpServers` | JSON | — | — | ✅ |
| Roo Code | VS Code `globalStorage/rooveterinaryinc.roo-cline` | `mcpServers` | JSON | — | — | ✅ |
| OpenCode | `~/.opencode/opencode.json` | `mcp` | JSON | — | — | read only |
| Continue | `~/.continue/config.json`, `config.yaml` | `mcpServers` | JSON | — | — | read only |
| Aider | `.aider.conf.yml` | — | YAML | — | — | read only |

The last three are detected, harvested and rule-bridged, but their MCP config is **not** patched:
their schemas are not stable enough across versions to edit without risking your setup. `devlib
status` says so plainly for each client rather than quietly doing nothing.

Skills and rules are also read from `~/.dev-library/skills/`, `.agents/skills/`, `.claude/skills/`,
`.claude/commands/`, `.cursor/rules/`, `~/.gemini/skills/`, `~/.gemini/extensions/`,
`~/.codex/skills/`, `.github/instructions/`, nearest-nested `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`,
`.cursorrules`, `.windsurfrules`, `.clinerules`, `.roorules` and project `.mcp.json`.

### Where data lives

`DEVLIB_HOME` overrides everything. Otherwise an existing `~/.dev-library` is used, and failing that
the platform-correct location:

| Platform | Default |
|---|---|
| Linux | `$XDG_DATA_HOME/dev-library` or `~/.local/share/dev-library` |
| macOS | `~/Library/Application Support/dev-library` |
| Windows | `%LOCALAPPDATA%\dev-library` |

It holds `index.json`, `mcp-registry.json`, `telemetry.json`, `trust.json`, `presets.json`,
`skills/`, `backups/`, `icons/`, `sessions/` and `workspaces/`. Nothing leaves your machine.

---

## Writing skills

Three formats are read. All of them work; the first gives you the most control.

### Agent Skills (`SKILL.md`) with 3-level progressive disclosure

```
~/.dev-library/skills/api-design/
├── SKILL.md          Level 1 (frontmatter) + Level 2 (body)
├── references/       Level 3 — catalogued by path, never read until requested
├── scripts/
└── assets/
```

```markdown
---
name: api-design
description: Design and review HTTP APIs, status codes and pagination.
---

# API design

Prefer cursor pagination over offset for anything that can grow.
```

Level 1 is validated: `name` ≤ 64 characters, kebab-case, matching the folder; `description` ≤ 1024
characters. Level 2 warns past 500 lines or ~5000 estimated tokens. **Level 3 files are listed by
path and never read** until a model asks for one by name through `devlib_read` — which is the whole
point of progressive disclosure, and why a 50 KB reference file costs nothing until it is wanted.

### YAML v1 frontmatter (the full superset)

Any `*.md` in a skills directory:

```markdown
---
schema_version: 1
id: react-hooks
name: react-hooks
summary: Rules for writing and testing React hooks.   # or `description`
mode: auto            # auto | always | manual
priority: 70          # 1-100, higher wins ties and orders output
max_tokens: 1200      # author's ceiling for this skill
match:
  stack: [react, typescript]
  files: [package.json]
  globs: ["src/**/*.tsx"]
  keywords: [hook, component, useEffect]
  exclude_stack: [vue]
  exclude_keywords: [legacy]
  min_score: 30
clients: [claude-code, cursor]     # omit or ["*"] for every client
conflicts_with: [react-classes]
dependencies: [testing-conventions]
---
```

### Legacy rule files

`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursorrules`, `.windsurfrules`, `.clinerules`, `.roorules`
and `CONVENTIONS.md` are indexed with synthesised metadata. In a monorepo the **nearest** rule file
to your working directory wins and becomes `mode: always`; the rest stay `manual` — readable through
`devlib_read`, never auto-injected.

User-global rule files are deliberately indexed as `manual` too. Your client already loads its own
global rules, so injecting them again would mean paying twice for the same tokens.

### Skills with no `match:` block

Most real Agent Skills carry only `name` and `description`. Treating those as unroutable would make
the router useless on an actual skill library, so their own words become keywords (stopwords
dropped, capped at 24) and the threshold drops to the single-keyword weight of 15.

An explicit `match:` block always takes precedence. If you want tight control, declare it.

---

## `.devlibignore`

Drop one in a project root to keep things out of that project. Useful for sensitive repositories.

```gitignore
# Exclude one skill by id
secret-handling

# Or explicitly
skill:other-skill

# Everything carrying a tag (a stack tag or keyword)
tag:security

# Keep an MCP server out of the bridge entirely
mcp:github
mcp:aws-*

# Globs, matched against skill file paths
vendor/**
!vendor/keep-this.md     # a later ! line re-includes
```

Last matching rule wins.

---

## Security and workspace trust

### Workspace Trust Guard

Cloning a repository should not be enough to run its code. A project-local skill or hook from a repo
you just cloned is attacker-controlled input: it can carry shell scripts in `scripts/`, instructions
that try to override the model's own, or a hook that fires the moment an AI client opens the folder.

So `dev-library` **never auto-loads or auto-executes workspace-local skills or hooks from an
unapproved directory.** They are still indexed and visible — you can see exactly what a repo is
trying to ship you — but they are quarantined: not injected, not executed, and `devlib_read` refuses
their contents and their bundled files.

Approval is always an explicit human action:

```bash
devlib artuseall --trust          # approve the current directory
```

…or the toggle in `devlib ui`. Approving a directory also trusts its subdirectories, but never its
siblings or its parent. Our own bridges install in **user-global scope** by default, so they are
never activated by opening a folder.

### Security and skill-smell auditor

Every skill body and every bundled script is scanned at index time for:

- **Secrets** — AWS keys, GitHub / OpenAI / Anthropic / Google / Slack tokens, private key blocks,
  JWTs, and long literals assigned to secret-looking names.
- **Remote and obfuscated execution** — `curl … | sh`, base64 decoded into a shell, `eval(atob(…))`,
  `.git/hooks` tampering, reverse shells, `rm -rf` on a home or root path, environment secrets piped
  to a network endpoint.
- **Prompt injection** — instructions to ignore earlier instructions, to hide actions from you, role
  tags that try to inject a system turn, or to send conversation context somewhere.
- **Skill smells** — bodies over 500 lines or ~5000 tokens, metadata that fails validation.

Reading bundled scripts is the one place indexing opens a Level-3 file. That is deliberate: a script
that is never injected into a prompt can still be executed by a model later, so it has to be looked
at before the skill is offered.

> **A note on false positives.** These rules match patterns, not intent. A security-research or
> bug-bounty skill legitimately contains `curl | bash` examples and token formats, and the auditor
> will flag it. That is the rule working correctly, not a bug — findings are information for you to
> judge, and nothing is ever blocked on the strength of a finding alone.

### Other protections

- **Path traversal** on `devlib_read(resource_path)` is refused in layers: absolute paths and `..`
  segments up front, then a realpath check that the target is genuinely inside the skill's own
  folder, which also catches a symlink pointing out of the bundle.
- **The control panel** binds to `127.0.0.1` only, requires a cryptographically random per-launch
  token, validates `Host` against literal loopback names (the DNS-rebinding defence) and `Origin`
  against its own origin (the CSRF defence), and serves a CSP that forbids all remote script, style,
  font and connection sources.
- **Secrets are masked at the boundary.** `env` and `headers` matching
  `KEY|TOKEN|SECRET|PASS|AUTH|BEARER` are masked in every API response, with explicit
  click-to-reveal. Health-check `stderr` is redacted before it reaches the page.
- **Process kills are re-verified.** A pid is checked against the registry at kill time, not trusted
  from the caller, because a pid from a stale list may have been recycled by the OS.

---

## The control panel

```bash
devlib ui
```

Dark theme, 42.6 KB, no build step, no framework.

**Top bar** — live token savings, tokens not sent, router calls, active MCP servers, total tool
schema tax, skills indexed, plus Re-Scan and pack export/import.

**1. MCP & Connector Matrix** — rows are servers (`stdio`/`http` badge, negotiated protocol version,
binary status with one-click **Pin Path**, and a **variant picker** when a server is defined
differently in different clients), columns are your clients with live on/off switches. Plus the
**token tax meter** and **tool-cap guard bars** (VS Code 128, Windsurf 100, Cursor 40) with native
lazy-loading badges, preset switcher, **Sync to All**, per-tool disable switches for Windsurf and
Codex, **Test Ping** with a real `stderr` / HTTP error inspector, and a masked `env`/`headers` viewer.

**2. Skills, Security & Router Tester** — browse every indexed skill, inspect Level-3 files on
demand, read the audit findings, toggle workspace trust, and run interactive dry-run match tests
with the full score breakdown per skill.

**3. Process Cleaner** — live stdio MCP processes with pid, RAM, uptime, an orphan badge, and
one-click kill.

**4. Clients, Packs & Backups** — detected clients with per-tier bridge health and restart hints,
runtime preflight, pack import/export, and the backup log with one-click full restore.

Presets: `Vibe Coding Full`, `Minimal / Token Saver` (sorted by schema size, stops at a real 2000
token budget), `Web Dev`, `Backend`, and your own saved sets. The built-in web/backend presets are
keyword heuristics over server ids and tool names — a starting point you then adjust, not a curated
catalogue.

---

## Portable packs

```
devlib ui → Export Pack        →  .devlib-pack.json
```

Exports your presets, your own skills and your MCP registry as one portable JSON file. **Secrets are
never written to it.** Every sensitive `env` and `headers` value becomes a `${VAR_NAME}` placeholder,
and a skill with a confirmed hardcoded secret is left out entirely and listed as skipped — we do not
silently redact someone's file, and we do not silently leak it either.

On import, placeholders are filled from your local environment where possible and reported for a
one-time fill-in otherwise. Binary paths are always re-resolved for the importing machine: an
absolute macOS node path is meaningless on Windows, so carrying it over unchanged would import a
broken config.

---

## Architecture

```
src/
  cli.ts              4 public commands + hidden serve/hook; lazy-loads everything
  os-context.ts       the ONLY place the environment is read
  paths.ts            per-OS data dir + the full per-client path table
  jsonc.ts            comment-preserving JSON editing
  toml-edit.ts        structure-preserving TOML editing
  fsx.ts              atomic writes, timestamped backups, restore
  adapters/           13 clients: JSON (3 root keys) + Codex TOML
  harvester/          SKILL.md 3-level, YAML v1 (Zod), nested AGENTS.md, mtime index
  security/           auditor + workspace trust guard
  router/             fingerprint, glob, scorer, budget, telemetry, resolve
  mcp-server/         stdio JSON-RPC, exactly 2 tools
  hook/               lifecycle hook runner + per-session dedup
  bridges/            tier 1 hooks, tier 2 MCP, tier 3 rule, orchestrator
  mcp-manager/        registry + variants, binaries, dual-transport probes,
                      tool caps, presets, packs, masking
  process-monitor/    /proc, ps and Win32_Process parsers; registry-scoped kill
  ui/                 secured loopback server, API, static assets, browser launch
  shortcut/           Windows .lnk + hidden .vbs, Linux .desktop, macOS .app
```

Two decisions shape most of the rest:

**Nothing in `src/` reads the environment except `os-context.ts`.** No `os.homedir()`, no
`process.platform`, no `process.env` anywhere else. Every path function takes an injected context and
uses `path.win32` or `path.posix` explicitly. That is what lets the Windows and macOS path layouts be
tested from a Linux machine, which is the only honest way to claim cross-platform support without
three CI runners — and we run those too.

**Configs are edited as text, not re-serialised.** VS Code's `mcp.json` and Zed's `settings.json`
accept comments; Codex's `config.toml` is hand-written and full of them. A parse-then-stringify round
trip would silently delete every comment in your config. So we locate the exact character span of the
one member we are changing and splice around it. Everything we did not touch comes out byte-identical,
including comments, key order, indentation and CRLF line endings.

### Protocol versions

The probe advertises `2026-07-28` and falls back to `2025-11-25` when a peer rejects it, for both
transports. Both live in one constant in `src/mcp-server/protocol.ts`.

> `2026-07-28` is past this build's knowledge cutoff, so it is treated as a literal version string
> from the specification it was built to. The negotiation logic is correct either way, and changing
> the advertised revision is a one-line edit.

---

## Measured numbers

Measured by `npm run measure` in CI (ubuntu-latest, Node 22). Every one of
these is measured on each run, and the build fails if the UI or schema budget
is exceeded:

| Budget | Target | Measured |
|---|---|---|
| MCP tool schema | < 350 tokens | **214** (854 chars, measured on the wire) |
| Static UI bundle | < 200 KB | **42.6 KB** |
| CLI startup (`devlib --help`) | < 100 ms | **22 ms** |
| Bare `node` floor, same machine | — | 19 ms |
| **dev-library's own overhead** | — | **3.3 ms** |
| Tests | all pass | **576 passing**, 1 skipped (Windows-only) |
| Platforms | Linux, macOS, Windows | all green, Node 20 and 22 |
| Dependency vulnerabilities | none | **0** |

The overhead row is the honest one. Most of that 22 ms is Node booting at all, which no CLI can
avoid; what `dev-library` is accountable for is the ~3 ms it adds on top, and that is why the
output helpers live in a dependency-free module and the runtime, the adapters and all three
runtime dependencies (`zod`, `yaml`, `smol-toml`) are loaded only once a real command is
dispatched. `devlib --help` touches none of them.

On a small, busy laptop the same measurement reads about 72 ms with ~5 ms of overhead, which is
the figure that matters for the 4 GB target: the floor moves, the overhead barely does.

Overhead is computed from the fastest of each series rather than the median: on a loaded machine
medians are dominated by scheduler noise, to the point where the bare-node floor can measure slower
than the CLI. `npm run measure` prints the load average alongside the figures so you can see
whether to trust them.

> **On token counts.** `dev-library` ships no tokenizer: a BPE table would dwarf the rest of the CLI
> and is not worth the startup cost for a budgeting heuristic. Every figure uses the ~4
> characters-per-token approximation and is named `estimated*` in the API, the dashboard and this
> README, because it is an estimate and not a measurement.

---

## What this does not do

Stated plainly, so nothing here is a surprise:

- **It does not proxy your other MCP servers.** By design — see above.
- **It does not patch OpenCode, Continue or Aider MCP config.** Detected, harvested and
  rule-bridged only.
- **It does not count tokens exactly.** See the note above.
- **It does not sign or verify skills.** The auditor reports patterns; it does not establish
  provenance.
- **It does not sandbox anything.** The trust guard decides *whether* workspace skills load, not what
  they can do once a model acts on them.
- **It sends nothing anywhere.** No telemetry leaves the machine, and the router and dashboard make
  no network requests at all.

---

## Development

```bash
npm install
npm run typecheck     # tsc --noEmit over src, tests and scripts
npm run build         # tsup bundle + copy the UI with its size budget enforced
npm test              # 576 tests
npm run measure       # schema tokens, UI size, startup
```

Tests use real behaviour rather than stubs where it matters: the MCP probes run against a real stdio
child process and a real `node:http` server (including the protocol fallback path), the UI tests
drive a real loopback server over `fetch` and a raw socket, the shortcut tests write and remove real
files, and the end-to-end tests run the built CLI as a subprocess against a synthetic `HOME`.

CI runs the whole suite on Ubuntu, macOS and Windows against Node 20 and 22.

## License

MIT © NavaellS2k
