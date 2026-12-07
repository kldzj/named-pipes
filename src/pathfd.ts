import { closeSync, constants, openSync, readSync } from 'node:fs';
import { debug } from './debug';

/** Linux's O_PATH (the same value on every architecture Node.js runs on; fs.constants does not list it). */
const O_PATH = 0o10000000;
/** Where O_PATH exists: Linux and Android. */
const HAS_O_PATH = process.platform === 'linux' || process.platform === 'android';
/**
 * Flags for an fd that refers to a file without opening it (O_PATH), and that refers to a symlink itself rather than
 * what it points to (O_NOFOLLOW): a pipe reached through a symlink is never pinned by mistake.
 */
export const PATH_FD_FLAGS = O_PATH | (constants.O_NOFOLLOW ?? 0);
/**
 * Why an O_PATH open can fail that nobody else can bring about: a sandbox (seccomp) or the kernel refusing it. Only
 * these settle that pins do not work here (pathFdsWork), and only these let a socket join go on without its pin
 * (#pinned in transport/socket.ts). Out of fds or memory is not among them: ENFILE is the whole system's, which others
 * can fill.
 */
export const PIN_REFUSED: ReadonlySet<string> = new Set(['EPERM', 'ENOSYS', 'EINVAL', 'EOPNOTSUPP']);
/** Whether O_PATH opens work here, once known (see pathFdsWork). */
let pathFds: boolean | undefined;

/**
 * Whether an O_PATH open really gives an fd that refers to a file without opening it: one that cannot be read
 * (EBADF; `/` opened for real would say EISDIR). With any other meaning of the flag, a pin would open a FIFO's read end
 * for real and look like a reader. Undefined while that cannot be told (out of fds or memory, ...): the next call asks
 * again. Only a refusal (PIN_REFUSED) or a wrong answer settles it as false.
 */
export function pathFdsWork(): boolean | undefined {
  if (pathFds !== undefined) return pathFds;
  if (!HAS_O_PATH) return (pathFds = false);
  let fd: number;
  try {
    fd = openSync('/', PATH_FD_FLAGS);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === undefined || !PIN_REFUSED.has(code)) return undefined;
    debug('O_PATH opens do not work here, so pipes are not pinned: %o', err);
    return (pathFds = false);
  }
  try {
    readSync(fd, Buffer.alloc(1));
    pathFds = false;
  } catch (err) {
    pathFds = (err as NodeJS.ErrnoException).code === 'EBADF';
  } finally {
    closeSync(fd);
  }
  return pathFds;
}
