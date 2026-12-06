import { closeSync, constants, fstatSync, lstatSync, openSync, unlinkSync } from 'node:fs';
import { NamedPipeError, fromErrno } from './errors';
import { debug } from './debug';

export interface OwnedFifo {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}

const owned = new Set<OwnedFifo>();
let hookInstalled = false;

function installExitHook(): void {
  if (hookInstalled) return;
  hookInstalled = true;
  // Runs on normal exit and process.exit() only. A process killed by a signal (SIGKILL, or SIGINT/SIGTERM
  // without a handler) never reaches it and leaves its FIFOs behind; that is accepted.
  process.on('exit', () => {
    for (const entry of [...owned]) {
      try {
        releaseOwned(entry);
      } catch (err) {
        debug('exit cleanup of %s failed: %o', entry.path, err);
      }
    }
  });
}

/** Registers the FIFO at `path`, which this process just created, for removal on exit or release. */
export function own(path: string): OwnedFifo {
  let st;
  try {
    st = lstatSync(path);
  } catch (err) {
    throw fromErrno(err, path);
  }
  if (!st.isFIFO()) {
    throw new NamedPipeError(`${path} is not a FIFO`, { code: 'ERR_NOT_A_FIFO', path });
  }
  const entry: OwnedFifo = { path, dev: st.dev, ino: st.ino };
  owned.add(entry);
  installExitHook();
  return entry;
}

/** As every open of this package: never block, never follow a symlink as the last component, no controlling terminal. */
const WAKE_FLAGS = constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0) | (constants.O_NOCTTY ?? 0);

/**
 * Unlinks `entry`'s path, but only if it is still the same FIFO (dev and ino), and unregisters it once that is done
 * (removed, or no longer ours). True when it is done; idempotent.
 *
 * First it opens the FIFO's two ends itself, read end first (non-blocking: a read-only open never waits, and a
 * write-only one then finds a reader), so a peer blocked in open() on it (ffmpeg, `cat`, a shell redirect, which the
 * endpoint had not noticed yet) is released, and one that opens it until the unlink does not block. Only then is it
 * unlinked, and the two fds are closed after that: the released peer reads EOF, or its write fails EPIPE. Removed
 * unopened, the FIFO could never be opened again by anyone, and that peer would wait for good. These two opens are the
 * one exception to "synchronous fs calls only for metadata": on a FIFO, a non-blocking open returns at once.
 *
 * If neither end can be opened for a reason that may pass (no fds left: EMFILE, ENFILE), the FIFO is left in
 * place and stays registered: false, and a later call (another release, or the exit hook) tries again. An end its
 * mode forbids (EACCES, EPERM) or that has no reader (ENXIO) is no such reason: then it is removed unopened, as no
 * wait would change that. If the removal fails (it throws), the entry stays registered too.
 */
export function releaseOwned(entry: OwnedFifo): boolean {
  if (!owned.has(entry)) return true;
  if (!stillOurs(entry)) {
    owned.delete(entry);
    return true;
  }
  const fds: number[] = [];
  try {
    const ends = openEnds(entry, fds);
    if (ends === 'later') {
      debug('%s: left in place for now: neither end could be opened', entry.path);
      return false;
    }
    // The path must still name that FIFO right before the unlink, which resolves the path once more
    if (ends === 'ours' && stillOurs(entry)) unlinkSync(entry.path);
    owned.delete(entry);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw fromErrno(err, entry.path);
    owned.delete(entry);
    return true;
  } finally {
    for (const fd of fds) {
      try {
        closeSync(fd);
      } catch (err) {
        debug('%s: close(%d) failed: %o', entry.path, fd, err);
      }
    }
  }
}

/** Whether `entry`'s path still names the FIFO this process created (lstat: same dev and ino). */
function stillOurs(entry: OwnedFifo): boolean {
  let st;
  try {
    st = lstatSync(entry.path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw fromErrno(err, entry.path);
  }
  return st.isFIFO() && st.dev === entry.dev && st.ino === entry.ino;
}

/** Why an open of a FIFO's end can fail for good: its mode forbids it, or (write end) it has no reader. */
const LASTING = new Set(['EACCES', 'EPERM', 'ENXIO']);

/**
 * Opens the read end, then the write end, of the FIFO at `entry`'s path, pushing each fd onto `fds` for the caller
 * to close. Each fd must be that FIFO (fstat: same dev and ino). Best effort: an end that cannot be opened is skipped.
 * `'not ours'` if the path no longer names that FIFO: then it must not be unlinked. `'later'` if neither end could be
 * opened and one failed for a reason that may pass. Else `'ours'`.
 */
function openEnds(entry: OwnedFifo, fds: number[]): 'ours' | 'not ours' | 'later' {
  let mayPass = false;
  let readFd: number | undefined;
  for (const end of ['read', 'write'] as const) {
    let fd: number | 'not ours';
    try {
      fd = end === 'read' ? openSync(entry.path, constants.O_RDONLY | WAKE_FLAGS) : openWriteEnd(entry, readFd);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // gone, or a symlink swapped in (O_NOFOLLOW): not ours any more
      if (code === 'ENOENT' || code === 'ELOOP') return 'not ours';
      debug('%s: could not open its %s end before removing it: %o', entry.path, end, err);
      if (code === undefined || !LASTING.has(code)) mayPass = true;
      continue;
    }
    if (fd === 'not ours') return 'not ours';
    fds.push(fd);
    const st = fstatSync(fd);
    if (!st.isFIFO() || st.dev !== entry.dev || st.ino !== entry.ino) return 'not ours';
    if (end === 'read') readFd = fd;
  }
  return fds.length === 0 && mayPass ? 'later' : 'ours';
}

/** Where a process can open one of its fds again through `/proc/self/fd/<fd>`. */
const REOPENS_FDS = process.platform === 'linux';

/**
 * Opens the write end without resolving the path again where it can: never open for write a path that is not
 * the FIFO. On Linux it opens the read end's fd again, through `/proc/self/fd` (that very FIFO, whatever the path names
 * by now). Else (or without the read end, or if that open fails for any reason: no /proc, no fds left, ...) it
 * opens the path, right after an lstat found the FIFO still there (`'not ours'` if not): what is left is the time
 * between the two calls. Its error, if it fails too, is the one openEnds judges.
 */
function openWriteEnd(entry: OwnedFifo, readFd: number | undefined): number | 'not ours' {
  if (readFd !== undefined && REOPENS_FDS) {
    try {
      // a link to the open file itself, not a symlink to a path: no O_NOFOLLOW, which would refuse it (ELOOP)
      return openSync(`/proc/self/fd/${readFd}`, constants.O_WRONLY | constants.O_NONBLOCK | (constants.O_NOCTTY ?? 0));
    } catch (err) {
      debug('%s: could not open the write end through /proc/self/fd, so it is opened by its path: %o', entry.path, err);
    }
  }
  if (!stillOurs(entry)) return 'not ours';
  return openSync(entry.path, constants.O_WRONLY | WAKE_FLAGS);
}
