import { execFile } from 'node:child_process';
import { NamedPipeError } from './errors';
import { debug } from './debug';
import { checkMode, checkPath } from './validate';

/** [stderr substring, errno code]. GNU coreutils and BSD/macOS mkfifo both contain these phrases. */
const STDERR_CODES: ReadonlyArray<readonly [string, string]> = [
  ['File exists', 'EEXIST'],
  ['Permission denied', 'EACCES'],
  ['No such file or directory', 'ENOENT'],
  ['Not a directory', 'ENOENT'],
];

/**
 * Creates a FIFO at `path` with exactly `mode` (default 0o600, applied by `mkfifo -m`, so the umask does
 * not interfere and mode 0 is honoured). Never replaces an existing path. Rejects with a TypeError
 * (`ERR_INVALID_ARG_VALUE`) for an empty path, one with a NUL byte, or a mode that is not an integer from 0 to 0o7777.
 */
export function mkfifo(path: string, mode: number = 0o600): Promise<void> {
  try {
    checkPath('The path', path);
    checkMode('The mode', mode);
  } catch (err) {
    return Promise.reject(err as TypeError);
  }
  if (process.platform === 'win32') {
    return Promise.reject(
      new NamedPipeError('FIFOs are not supported on Windows', { code: 'ERR_UNSUPPORTED_PLATFORM', path }),
    );
  }
  return new Promise((resolve, reject) => {
    // execFile waits for 'close', so the child is reaped and its stdio fds are closed on every path.
    execFile(
      'mkfifo',
      ['-m', mode.toString(8), '--', path],
      { env: { ...process.env, LC_ALL: 'C' }, encoding: 'utf8', windowsHide: true },
      (err, _stdout, stderr) => {
        if (!err) return resolve();
        const spawnCode = (err as NodeJS.ErrnoException).code;
        if (spawnCode === 'ENOENT') {
          return reject(
            new NamedPipeError('The mkfifo command was not found on PATH', {
              code: 'ERR_MKFIFO_UNAVAILABLE',
              path,
              syscall: 'spawn mkfifo',
              cause: err,
            }),
          );
        }
        const text = String(stderr ?? '').trim();
        debug('mkfifo %s failed: %s', path, text);
        const hit = STDERR_CODES.find(([needle]) => text.includes(needle));
        if (hit) {
          return reject(
            new NamedPipeError(`mkfifo ${hit[1]} ${path}`, { code: hit[1], path, syscall: 'mkfifo', cause: err }),
          );
        }
        reject(
          new NamedPipeError(`mkfifo failed for ${path}: ${text || err.message}`, {
            code: 'ERR_MKFIFO_FAILED',
            path,
            syscall: 'mkfifo',
            cause: err,
          }),
        );
      },
    );
  });
}
