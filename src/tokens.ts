/**
 * Token estimation.
 *
 * dev-library ships no tokenizer: a BPE table would dwarf the rest of the CLI
 * and is not worth the startup cost for a budgeting heuristic. We use the
 * widely-cited ~4 characters-per-token approximation for English + code.
 *
 * Every value derived from this is named `estimated*` in the API, the UI and
 * the README, because it is an estimate and not a measurement.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

export function estimateJsonTokens(value: unknown): number {
  return estimateTokens(JSON.stringify(value) ?? '');
}
