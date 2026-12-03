import { flagBool, flagList, flagNumber, flagString, parseArgs } from './args.js';
import { style } from './style.js';
import { ALL_CLIENT_IDS, type ClientId } from './types.js';
import { VERSION } from './version.js';

/**
 * Public help: four commands, nothing else.
 *
 * `serve` and `hook` are real commands but they are invoked by AI clients, not
 * by people. Listing them would make the surface look twice as complicated as
 * it is, so they stay out of the help and are documented in the README.
 */
const HELP = `${style.bold('dev-library')} — one control plane for every local AI skill, plugin, connector and MCP server

${style.bold('USAGE')}
  devlib <command> [options]

${style.bold('COMMANDS')}
  ${style.cyan('artuseall')}   Detect every AI client, unify all skills and MCP servers, bridge them all
  ${style.cyan('ui')}          Open the local control panel in a browser window
  ${style.cyan('status')}      Diagnostic report: bridges, token savings, security, processes
  ${style.cyan('reset')}       Remove every dev-library bridge and the desktop shortcut

${style.bold('OPTIONS')}
  artuseall  --dry-run            show what would change, write nothing
             --trust              approve the current workspace for project-local skills
             --no-shortcut        skip creating the desktop shortcut
             --clients <list>     limit to specific clients, comma separated
  ui         --port <num>         bind a specific port (default: an open one)
             --no-open            print the url instead of opening a browser
  status     --match "<prompt>"   dry-run the router against a task and show scores
             --cwd <dir>          report on another project directory
             --audit              include every security and skill-smell finding
  reset      --yes                skip the confirmation

  -h, --help      show this help
  -v, --version   show the version

${style.bold('GETTING STARTED')}
  ${style.cyan('devlib artuseall')}     once, to set everything up
  ${style.cyan('devlib ui')}            whenever you want to change what is on

${style.dim('Docs: https://github.com/NavaellS2k/dev-library')}
`;

const FLAG_SPEC = {
  boolean: ['dry-run', 'trust', 'no-shortcut', 'no-open', 'audit', 'yes'],
  withValue: ['clients', 'port', 'match', 'cwd', 'client'],
};

function parseClientList(values: string[], warn: (line: string) => void): ClientId[] {
  const valid = new Set<string>(ALL_CLIENT_IDS);
  const out: ClientId[] = [];
  for (const value of values) {
    if (valid.has(value)) out.push(value as ClientId);
    else warn(style.yellow(`Unknown client "${value}". Known: ${[...valid].join(', ')}`));
  }
  return out;
}

export async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv, FLAG_SPEC);
  const out = (line: string): void => {
    process.stdout.write(`${line}\n`);
  };
  const err = (line: string): void => {
    process.stderr.write(`${line}\n`);
  };

  if (flagBool(args, 'version')) {
    out(VERSION);
    return 0;
  }
  if (args.command === null || flagBool(args, 'help') || args.command === 'help') {
    out(HELP);
    return 0;
  }
  if (args.unknown.length > 0) {
    err(style.red(`Unknown option: ${args.unknown.join(', ')}`));
    err(style.dim('Run "devlib --help" for usage.'));
    return 2;
  }

  // Loaded only once a real command is dispatched, so --help and --version
  // never touch the filesystem layer.
  const runtime = async () => (await import('./runtime.js')).createRuntime;

  // The client id a bridge passes so the router can honour `clients:` filters.
  const clientFlag = flagString(args, 'client');
  const clientId =
    clientFlag && (ALL_CLIENT_IDS as readonly string[]).includes(clientFlag)
      ? (clientFlag as ClientId)
      : null;

  // `hook` and `serve` run before anything prints, so stdout stays clean.
  if (args.command === 'hook') {
    const { runHookCommand } = await import('./commands/hook.js');
    return runHookCommand((await runtime())(), clientId);
  }
  if (args.command === 'serve') {
    const { runServe } = await import('./commands/serve.js');
    return runServe((await runtime())(), clientId);
  }

  switch (args.command) {
    case 'artuseall': {
      const { runArtuseall } = await import('./commands/artuseall.js');
      return runArtuseall(
        (await runtime())(),
        {
          dryRun: flagBool(args, 'dry-run'),
          trust: flagBool(args, 'trust'),
          noShortcut: flagBool(args, 'no-shortcut'),
          clients: parseClientList(flagList(args, 'clients'), err),
        },
        out,
      );
    }

    case 'ui': {
      const { runUi } = await import('./commands/ui.js');
      return runUi(
        (await runtime())(),
        { port: flagNumber(args, 'port'), noOpen: flagBool(args, 'no-open') },
        out,
      );
    }

    case 'status': {
      const { runStatus } = await import('./commands/status.js');
      const cwd = flagString(args, 'cwd');
      return runStatus(
        (await runtime())(cwd ? { cwd } : {}),
        {
          match: args.flags['match'] === undefined ? null : (flagString(args, 'match') ?? ''),
          cwd,
          audit: flagBool(args, 'audit'),
        },
        out,
      );
    }

    case 'reset': {
      const { runReset } = await import('./commands/reset.js');
      return runReset((await runtime())(), { yes: flagBool(args, 'yes') }, out);
    }

    default:
      err(style.red(`Unknown command: ${args.command}`));
      err(style.dim('Run "devlib --help" for usage.'));
      return 2;
  }
}

const isDirectRun =
  process.argv[1] !== undefined && !process.env['DEVLIB_SUPPRESS_MAIN'];

if (isDirectRun) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(`${style.red('dev-library failed:')} ${(error as Error).message}\n`);
      if (process.env['DEVLIB_DEBUG']) {
        process.stderr.write(`${(error as Error).stack ?? ''}\n`);
      }
      process.exitCode = 1;
    });
}
