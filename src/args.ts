/**
 * Hand-rolled argument parsing.
 *
 * With four public commands a parser library would cost more startup time than
 * the whole rest of the CLI: the budget is 100ms end to end, and loading a
 * general-purpose parser is a measurable slice of that for no benefit here.
 */

export interface ParsedArgs {
  command: string | null;
  /** Flags, as booleans or strings. */
  flags: Record<string, string | boolean>;
  positional: string[];
  unknown: string[];
}

export interface FlagSpec {
  /** Flags that take a value. */
  withValue?: string[];
  /** Flags that are booleans. */
  boolean?: string[];
}

export function parseArgs(argv: string[], spec: FlagSpec = {}): ParsedArgs {
  const withValue = new Set(spec.withValue ?? []);
  const booleans = new Set([...(spec.boolean ?? []), 'help', 'version']);

  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  const unknown: string[] = [];
  let command: string | null = null;
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;

    if (afterDoubleDash) {
      positional.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }

    if (arg.startsWith('--')) {
      const body = arg.slice(2);
      const eq = body.indexOf('=');
      const name = eq === -1 ? body : body.slice(0, eq);
      const inline = eq === -1 ? null : body.slice(eq + 1);

      if (withValue.has(name)) {
        if (inline !== null) {
          flags[name] = inline;
        } else {
          const next = argv[i + 1];
          if (next === undefined || next.startsWith('-')) {
            flags[name] = '';
          } else {
            flags[name] = next;
            i += 1;
          }
        }
        continue;
      }
      if (booleans.has(name)) {
        flags[name] = inline === null ? true : inline !== 'false' && inline !== '0';
        continue;
      }
      // Tolerate a tag we put in client configs so hooks keep working after an
      // upgrade that stops using it.
      if (name === 'tag') continue;
      unknown.push(arg);
      continue;
    }

    if (arg.startsWith('-') && arg.length > 1) {
      const short = arg.slice(1);
      if (short === 'h') {
        flags['help'] = true;
        continue;
      }
      if (short === 'v') {
        flags['version'] = true;
        continue;
      }
      unknown.push(arg);
      continue;
    }

    if (command === null) command = arg;
    else positional.push(arg);
  }

  return { command, flags, positional, unknown };
}

export function flagString(args: ParsedArgs, name: string): string | null {
  const value = args.flags[name];
  return typeof value === 'string' && value !== '' ? value : null;
}

export function flagBool(args: ParsedArgs, name: string): boolean {
  return args.flags[name] === true;
}

export function flagList(args: ParsedArgs, name: string): string[] {
  const raw = flagString(args, name);
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

export function flagNumber(args: ParsedArgs, name: string): number | null {
  const raw = flagString(args, name);
  if (raw === null) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}
