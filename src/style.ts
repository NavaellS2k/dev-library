/**
 * Terminal output helpers.
 *
 * Deliberately dependency-free. `devlib --help` imports only this and the
 * argument parser, so the help path never pays to load the filesystem layer,
 * the path tables or the client adapters.
 */

const useColor =
  process.stdout.isTTY === true &&
  process.env['NO_COLOR'] === undefined &&
  process.env['TERM'] !== 'dumb';

function wrap(code: string, text: string): string {
  return useColor ? `\u001b[${code}m${text}\u001b[0m` : text;
}

export const style = {
  bold: (t: string) => wrap('1', t),
  dim: (t: string) => wrap('2', t),
  green: (t: string) => wrap('32', t),
  yellow: (t: string) => wrap('33', t),
  red: (t: string) => wrap('31', t),
  blue: (t: string) => wrap('34', t),
  cyan: (t: string) => wrap('36', t),
};

export function heading(text: string): string {
  return `\n${style.bold(text)}`;
}

export function bullet(text: string): string {
  return `  ${style.dim('•')} ${text}`;
}

export function kv(label: string, value: string, width = 22): string {
  return `  ${label.padEnd(width)} ${value}`;
}

export function statusMark(ok: boolean | null): string {
  if (ok === null) return style.dim('–');
  return ok ? style.green('✓') : style.red('✗');
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function formatNumber(value: number): string {
  return value.toLocaleString('en-US');
}
