/**
 * Secret masking for anything that leaves this process.
 *
 * Applied to API responses and the UI by default. The UI can ask for a real
 * value explicitly (click-to-reveal), but the default has to be masked: the
 * control panel is a web page, and a screenshot or a shoulder should not leak
 * someone's GitHub token.
 */

export const SENSITIVE_KEY = /KEY|TOKEN|SECRET|PASS|AUTH|BEARER|CREDENTIAL|PRIVATE/i;

export const MASK = '\u2022\u2022\u2022\u2022';

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key);
}

/** Keep a short recognisable prefix so the user can tell two tokens apart. */
export function maskValue(value: string): string {
  if (value === '') return '';
  const prefixMatch = /^([A-Za-z]{2,6}[_-])/.exec(value);
  if (prefixMatch) return `${prefixMatch[1]}${MASK}`;
  if (value.length <= 4) return MASK;
  return `${value.slice(0, 2)}${MASK}`;
}

export interface MaskedField {
  value: string;
  masked: boolean;
}

export function maskRecord(record: Record<string, string>): Record<string, MaskedField> {
  const out: Record<string, MaskedField> = {};
  for (const key of Object.keys(record).sort()) {
    const raw = record[key]!;
    const sensitive = isSensitiveKey(key);
    out[key] = { value: sensitive ? maskValue(raw) : raw, masked: sensitive };
  }
  return out;
}

/** Mask a bearer-style header value even when the key is innocuous. */
export function maskHeaders(headers: Record<string, string>): Record<string, MaskedField> {
  const out: Record<string, MaskedField> = {};
  for (const key of Object.keys(headers).sort()) {
    const raw = headers[key]!;
    const sensitive = isSensitiveKey(key) || /^(bearer|basic|token)\s/i.test(raw);
    out[key] = { value: sensitive ? maskValue(raw) : raw, masked: sensitive };
  }
  return out;
}

/** Redact secrets from free text, for health-check stderr shown in the UI. */
export function redactText(text: string): string {
  return text
    .replace(/\b(gh[pousr]?_)[A-Za-z0-9]{10,}/g, `$1${MASK}`)
    .replace(/\b(sk-(?:ant-|proj-)?)[A-Za-z0-9_-]{10,}/g, `$1${MASK}`)
    .replace(/\b(AKIA)[0-9A-Z]{12,}/g, `$1${MASK}`)
    .replace(/\b(xox[baprs]-)[0-9A-Za-z-]{8,}/g, `$1${MASK}`)
    .replace(/\b(AIza)[0-9A-Za-z_-]{30,}/g, `$1${MASK}`)
    .replace(/\b(eyJ[A-Za-z0-9_-]{6})[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, `$1${MASK}`)
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{10,}=*/gi, `$1${MASK}`);
}
