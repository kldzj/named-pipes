import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { NamedPipe, windowsPipeName } from './pipe';
import { checkPath } from './validate';

/** Unix: a bare name (no `/`) becomes `<tmpdir>/pipe-<name>`; any other name is resolved against the working directory. */
function unixPipePath(name: string): string {
  return resolve(name.includes('/') ? name : join(tmpdir(), `pipe-${name}`));
}

/**
 * Windows: a name that already starts with `\\.\pipe\` or `\\?\pipe\` (in any case) is kept as it is; any other name
 * becomes `\\.\pipe\<name>` with every `:` removed (as in v2, so a drive path such as `C:\x` makes a valid name).
 */
export function windowsPipePath(name: string): string {
  return windowsPipeName(name) === undefined ? `\\\\.\\pipe\\${name.replace(/:/g, '')}` : name;
}

/**
 * A `NamedPipe` for `name`; creates nothing yet (its sender does, on `connect()`).
 *
 * - No name (or `''`): a random one (16 hex digits).
 * - Unix: a name without `/` goes into the temp directory as `pipe-<name>`; a path is resolved against the working
 *   directory.
 * - Windows: `\\.\pipe\<name>` (with `:` removed), unless the name already starts with `\\.\pipe\` or `\\?\pipe\`.
 *
 * @param mode Permission bits for a FIFO or Unix socket an endpoint creates (default `0o600`).
 * @throws TypeError for a name that is not a string or contains a NUL byte, or an invalid mode.
 */
export function createNamedPipe(name?: string, mode?: number): NamedPipe {
  // Check before path.resolve() can remove a component containing a NUL byte.
  if (name !== undefined && name !== '') checkPath('The name', name);
  const chosen = name || randomBytes(8).toString('hex');
  return new NamedPipe(process.platform === 'win32' ? windowsPipePath(chosen) : unixPipePath(chosen), mode);
}
