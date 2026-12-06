import { inspect } from 'node:util';

/** The TypeError (`ERR_INVALID_ARG_VALUE`) for an argument that is not what it must be. */
export function invalid(what: string, expected: string, value: unknown): TypeError {
  const err = new TypeError(`${what} must be ${expected}. Received ${inspect(value, { depth: 0 })}`);
  return Object.assign(err, { code: 'ERR_INVALID_ARG_VALUE' });
}

/** Permission bits, as `mkfifo()` takes them: an integer from 0 to 0o7777, else a TypeError naming `what`. */
export function checkMode(what: string, mode: unknown): asserts mode is number {
  if (typeof mode !== 'number' || !Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
    throw invalid(what, 'an integer from 0 to 0o7777', mode);
  }
}

/**
 * A pipe's path: a non-empty string without NUL bytes, else a TypeError naming `what`. Refusing the NUL byte here means
 * it never reaches a system call or `mkfifo`'s arguments.
 */
export function checkPath(what: string, path: unknown): asserts path is string {
  if (typeof path !== 'string' || path === '' || path.includes('\0')) {
    throw invalid(what, 'a non-empty string without NUL bytes', path);
  }
}
