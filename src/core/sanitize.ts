import { redact } from '../host/logs.js';

const SENSITIVE_KEY_RE =
  /^(?:.*[_-])?(?:token|secret|password|passwd|passphrase|api_?key|authorization|cookie|cookies|credential|credentials|private_?key|session_?key|email)$/i;

const URL_OR_UNIX_ABS_PATH_RE =
  /\b(?:https?|wss?):\/\/[^\s"'`,;)}\]]+|\bfile:\/\/\/[^\s"'`,;)}\]]+|(?<![A-Za-z0-9_.-/])\/(?:[A-Za-z0-9._~+@%-]+\/)+[A-Za-z0-9._~+@%-]*/gi;

const KNOWN_SINGLE_ROOT_RE =
  /(?<![A-Za-z0-9_.-/])\/(?:home|Users|tmp|var|opt|etc|usr|root|mnt|srv|private)\b(?![A-Za-z0-9_.-/])/g;

const TILDE_PATH_RE = /(?<![A-Za-z0-9_.-])~\/[A-Za-z0-9._~+@%/-]+/g;

const WINDOWS_ABS_PATH_RE = /\b[A-Za-z]:[\\/][^\s"'`,;)}\]]+/g;

/** Sanitize protocol-exposed text by redacting credentials and host absolute paths (Supervisor §16.3). */
export function sanitizeText(text: string): string {
  let out = redact(text)
    .replace(/\bmact_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\b(?:AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, '[REDACTED]')
    .replace(/(Basic\s+)[A-Za-z0-9+/=]+/gi, '$1[REDACTED]')
    .replace(/(\b(?:api[_-]?key|secret|token|password|passwd|passphrase|credential)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[REDACTED]');

  out = out.replace(URL_OR_UNIX_ABS_PATH_RE, match => {
    if (/^(?:https?|wss?):\/\//i.test(match)) {
      return match.replace(/^((?:https?|wss?):\/\/)([^/@\s]+@)/i, '$1[REDACTED]@');
    }
    return '[REDACTED_PATH]';
  });

  return out
    .replace(KNOWN_SINGLE_ROOT_RE, '[REDACTED_PATH]')
    .replace(TILDE_PATH_RE, '[REDACTED_PATH]')
    .replace(WINDOWS_ABS_PATH_RE, '[REDACTED_PATH]');
}

/** Recursively sanitize structured error details for non-admin protocol responses (Supervisor §16.3). */
export function sanitizeValue(value: unknown, keyHint?: string): unknown {
  if (keyHint && SENSITIVE_KEY_RE.test(keyHint)) {
    return '[REDACTED]';
  }
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeText(value);
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => sanitizeValue(item));

  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    result[key] = SENSITIVE_KEY_RE.test(key) ? '[REDACTED]' : sanitizeValue(entry, key);
  }
  return result;
}
