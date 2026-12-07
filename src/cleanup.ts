import { closeSync, constants, fstatSync, lstatSync, openSync, unlinkSync } from 'node:fs';
import { NamedPipeError, fromErrno } from './errors';
import { debug } from './debug';
import { PATH_FD_FLAGS, pathFdsWork } from './pathfd';

/** A FIFO this process created, known by its device and inode number. */
export interface OwnedFifo {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}

/** Each registered FIFO, with the O_PATH fd that pins its inode where there is one (see pinInode). */
const owned = new Map<OwnedFifo, number | undefined>();
let hookInstalled = false;

function installExitHook(): void {
  if (hookInstalled) return;
  hookInstalled = true;
  // Runs on normal exit and process.exit() only. A process killed by a signal (SIGKILL, or SIGINT/SIGTERM
  // without a handler) never reaches it and leaves its FIFOs behind; that is accepted.
  process.on('exit', () => {
    for (const entry of [...owned.keys()]) {
      try {
        releaseOwned(entry);
      } catch (err) {
        debug('exit cleanup of %s failed: %o', entry.path, err);
      }
    }
  });
}

/**
 * Registers the FIFO at `path`, which this process just created, for removal on exit or release. Where it can, it pins
 * the FIFO's inode first (pinInode) and takes the identity from the pinned file itself.
 */
export function own(path: string): OwnedFifo {
  const pin = pinInode(path);
  let st;
  try {
    st = pin === undefined ? lstatSync(path) : fstatSync(pin);
  } catch (err) {
    if (pin !== undefined) closeQuietly(pin, path);
    throw fromErrno(err, path);
  }
  if (!st.isFIFO()) {
    // O_PATH|O_NOFOLLOW opens a symlink swapped in as the symlink: refused here like any other non-FIFO
    if (pin !== undefined) closeQuietly(pin, path);
    throw new NamedPipeError(`${path} is not a FIFO`, { code: 'ERR_NOT_A_FIFO', path });
  }
  const entry: OwnedFifo = { path, dev: st.dev, ino: st.ino };
  owned.set(entry, pin);
  installExitHook();
  return entry;
}

/**
 * Pins the inode at `path` with an O_PATH fd, which refers to the file without opening it: a FIFO pinned this way
 * gains no reader or writer. While a reference to an inode is open, its number cannot be given to a new file (ext4
 * hands a freed one out again at once), so a FIFO created at the path after ours was removed can never match our
 * device and inode number. Linux only. Best effort: undefined if it cannot pin; dev and ino are then compared as is.
 */
function pinInode(path: string): number | undefined {
  if (pathFdsWork() !== true) return undefined;
  try {
    return openSync(path, PATH_FD_FLAGS);
  } catch (err) {
    debug('%s: could not pin its inode: %o', path, err);
    return undefined;
  }
}

/** Unregisters `entry` and closes its pin: only once nothing is left to compare against it (after the unlink). */
function forget(entry: OwnedFifo): void {
  const pin = owned.get(entry);
  owned.delete(entry);
  if (pin !== undefined) closeQuietly(pin, entry.path);
}

function closeQuietly(fd: number, path: string): void {
  try {
    closeSync(fd);
  } catch (err) {
    debug('%s: close(%d) failed: %o', path, fd, err);
  }
}

/**
 * How long the ends of a FIFO removed before its peer came stay open (see releaseOwned): long enough for a peer's
 * open() that had looked up the path just before to reach them, even on a loaded machine.
 */
const LINGER_MS = 50;
/** The ends of removed FIFOs still held open (see hold), each as a promise that resolves once they are closed. */
const held = new Set<Promise<void>>();

/**
 * Closes `fds`, the ends of the FIFO at `path` just removed, LINGER_MS from now. A peer whose open() reaches that FIFO
 * meanwhile gets them and does not block: a reader sees an empty stream, a writer's data goes nowhere (or its write
 * fails EPIPE). The path is free at once, so no endpoint waits for this; the timer does keep the process alive, so one
 * that is about to exit still holds them that long (process.exit() cannot: the exit hook closes them at once).
 */
function hold(fds: number[], path: string): void {
  debug('%s: holding its ends for %d ms', path, LINGER_MS);
  const closed = new Promise<void>((resolve) => {
    setTimeout(() => {
      for (const fd of fds) closeQuietly(fd, path);
      held.delete(closed);
      resolve();
    }, LINGER_MS);
  });
  held.add(closed);
}

/** Resolves once no end of a removed FIFO is held open any more (see hold): for a test that counts open fds. */
export async function lingered(): Promise<void> {
  while (held.size > 0) await Promise.all(held);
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
 *
 * A peer whose open() looked up the path just before the unlink reaches the FIFO itself a moment later, and if both fds
 * are closed by then it waits there for good all the same. With `holdEnds` (no peer has come yet, so one may be on
 * its way), the two fds stay open LINGER_MS after the unlink instead, in the background (see lingered()).
 */
export function releaseOwned(entry: OwnedFifo, holdEnds = false): boolean {
  if (!owned.has(entry)) return true;
  if (!stillOurs(entry)) {
    forget(entry);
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
    if (ends === 'ours' && stillOurs(entry)) {
      unlinkSync(entry.path);
      if (holdEnds && fds.length > 0) hold(fds.splice(0), entry.path);
    }
    forget(entry);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw fromErrno(err, entry.path);
    forget(entry);
    return true;
  } finally {
    for (const fd of fds) closeQuietly(fd, entry.path);
  }
}

/**
 * Whether `entry`'s path still names the FIFO this process created (lstat: same dev and ino). Exact where its inode is
 * pinned; elsewhere a FIFO created at the path after ours was removed could get our inode number again.
 */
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
