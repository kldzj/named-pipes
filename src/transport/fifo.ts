import * as fs from 'node:fs';
import * as net from 'node:net';
import { resolve } from 'node:path';
import type { Duplex } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { own, releaseOwned, type OwnedFifo } from '../cleanup';
import { debug } from '../debug';
import { NamedPipeError, abortError, fromErrno } from '../errors';
import { mkfifo } from '../mkfifo';
import { ProbingFifoReader, ProbingFifoWriter } from './fifo-probing';
import { changedPipe, currentUid, isTrustedUid, isUnsafePipe, parentDir, unsafePipe, type DirInfo } from './trust';
import type { CreateMode, Direction, Transport, TransportOptions } from './types';

const { O_RDONLY, O_WRONLY, O_NONBLOCK } = fs.constants;

/**
 * Added to every open: never block (no event-loop stall, no parked threadpool thread), never follow a symlink swapped
 * in after the lstat check, never acquire a controlling terminal. Never O_CREAT or O_TRUNC.
 */
const OPEN_FLAGS = O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NOCTTY ?? 0);

/** Delays between write-only open attempts that fail ENXIO (no reader yet); the last value repeats. */
const BACKOFF_MS = [2, 4, 8, 16, 32, 50] as const;
/** Poll attempts are logged on the first one and then every LOG_EVERY-th. */
const LOG_EVERY = 20;

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError(signal.reason);
}

function notAFifo(path: string): NamedPipeError {
  return new NamedPipeError(`${path} is not a FIFO`, { code: 'ERR_NOT_A_FIFO', path });
}

/** Closes an fd this transport still owns. Never throws (release() must not). */
function closeFd(fd: number, path: string): void {
  try {
    fs.closeSync(fd);
  } catch (err) {
    debug('%s: close(%d) failed: %o', path, fd, err);
  }
}

/**
 * Unix FIFO transport. Opens are one-way and always non-blocking: a receiver opens read-only (which succeeds with no
 * writer), a sender retries a write-only open while it fails ENXIO (no reader yet). Before every open the path is
 * lstat-checked (a FIFO, not one another user may have planted), so a non-FIFO is never opened. Every fd comes from
 * callback `fs.open` (never a FileHandle, whose GC close would double-close the fd), is checked again with `fstat`, and
 * is then owned by a `net.Socket` (a libuv pipe handle on epoll/kqueue: no threadpool, closes the fd exactly once), on
 * macOS one that also probes the fd for what kqueue does not report there (fifo-probing).
 */
export class FifoTransport implements Transport {
  readonly retriesProbes = false;

  readonly #path: string;
  readonly #mode: number;
  readonly #direction: Direction;
  readonly #create: CreateMode;
  readonly #eofGuard: boolean;
  readonly #probe: boolean;
  /** Aborted by release(); every operation listens to it together with the caller's signal. */
  readonly #released = new AbortController();
  #prepareCalled = false;
  #prepared = false;
  #peerRequested = false;
  /** The peer has come (a sender's reader opened the FIFO, or commit(): the session began): none is on its way now. */
  #peerArrived = false;
  /** The FIFO this transport created (host), until release() removes it. */
  #owned: OwnedFifo | undefined;
  /**
   * Receive side: the read fd prepare() opened, until nextPeer() wraps it in a socket and hands it out. Kept raw on
   * purpose: a socket starts reading at once, and an EOF it consumed before anyone listened would be lost.
   */
  #readFd: number | undefined;
  /** Receive side with eofGuard: our own write fd, held until commit() so the reader sees no EOF before data. */
  #guardFd: number | undefined;
  /** prepare() and nextPeer() calls still running, each as a promise that settles when it has (see settled()). */
  readonly #inFlight = new Set<Promise<void>>();

  constructor(opts: TransportOptions) {
    // Normalised once: every check, open, mkfifo and unlink uses this string. A raw `dir/link/./fifo` would make
    // dirname() hand the checks `dir/link/.`, which resolves through `link` and hides that it is a symlink; a
    // relative path would follow a later process.chdir().
    this.#path = resolve(opts.path);
    this.#mode = opts.mode;
    this.#direction = opts.direction;
    this.#create = opts.create;
    // Android runs the Linux kernel, whose FIFOs need no guard
    this.#eofGuard = opts.eofGuard ?? !(process.platform === 'linux' || process.platform === 'android');
    // macOS's kqueue never reports the other end of a FIFO leaving (see fifo-probing)
    this.#probe = opts.probeOtherEnd ?? process.platform === 'darwin';
  }

  prepare(signal: AbortSignal): Promise<void> {
    return this.#track(this.#prepare(signal));
  }

  nextPeer(signal: AbortSignal): Promise<Duplex> {
    return this.#track(this.#nextPeer(signal));
  }

  settled(): Promise<void> | undefined {
    if (this.#inFlight.size === 0) return undefined;
    return Promise.all(this.#inFlight).then(() => undefined);
  }

  /**
   * Registers `op` as in flight until it settles. Each operation settles only after its own cleanup: one that a
   * release() overtook has by then closed the fd it opened late, and prepare() has removed a FIFO its mkfifo created
   * after the release (it is owned at once, and prepare's failure path releases again). mkfifo is never killed: it
   * finishes within milliseconds, and a killed one would leave it unknown whether the FIFO was created.
   */
  #track<T>(op: Promise<T>): Promise<T> {
    // Removed in the reaction registered first, so a caller awaiting `op` already finds it gone.
    const forget = (): void => {
      this.#inFlight.delete(done);
    };
    const done: Promise<void> = op.then(forget, forget);
    this.#inFlight.add(done);
    return op;
  }

  async #prepare(signal: AbortSignal): Promise<void> {
    if (this.#prepareCalled) {
      throw new NamedPipeError(`${this.#path}: prepare() was already called`, { code: 'ERR_STREAM_DESTROYED', path: this.#path });
    }
    this.#prepareCalled = true;
    const s = AbortSignal.any([signal, this.#released.signal]);
    try {
      if (process.platform === 'win32') {
        throw new NamedPipeError('FIFOs are not supported on Windows', { code: 'ERR_UNSUPPORTED_PLATFORM', path: this.#path });
      }
      throwIfAborted(s);
      await this.#ensureFifo(s);
      if (this.#direction === 'receive') await this.#openReader(s);
      this.#prepared = true;
      debug('%s: prepared (%s, %s)', this.#path, this.#direction, this.#owned ? 'host' : 'join');
    } catch (err) {
      // Decided before release(), which aborts `s` itself: once aborted, the rejection is ABORT_ERR whatever failed.
      const out = s.aborted ? abortError(s.reason) : err;
      debug('%s: prepare failed: %o', this.#path, out);
      // A failed prepare() leaves nothing behind: close what it opened and remove the FIFO if it created one (whose
      // ends stay open a moment, see releaseOwned).
      this.release();
      throw out;
    }
  }

  async #nextPeer(signal: AbortSignal): Promise<Duplex> {
    if (this.#peerRequested) {
      throw new NamedPipeError(`${this.#path}: a FIFO has only one peer and it was already requested`, {
        code: 'ERR_STREAM_DESTROYED',
        path: this.#path,
      });
    }
    const s = AbortSignal.any([signal, this.#released.signal]);
    throwIfAborted(s);
    if (!this.#prepared) {
      throw new NamedPipeError(`${this.#path}: nextPeer() called before prepare() resolved`, {
        code: 'ERR_INVALID_STATE',
        path: this.#path,
      });
    }
    // only now: a call refused above has not used up the one peer
    this.#peerRequested = true;
    return this.#direction === 'receive' ? this.#handOutReader() : this.#awaitReader(s);
  }

  commit(): void {
    this.#peerArrived = true;
    if (this.#guardFd === undefined) return;
    closeFd(this.#guardFd, this.#path);
    this.#guardFd = undefined;
    debug('%s: committed, eofGuard released', this.#path);
  }

  release(): void {
    try {
      if (!this.#released.signal.aborted) {
        debug('%s: release', this.#path);
        this.#released.abort();
      }
      // Runs on every call, not just the first: an operation that was in flight during release() parks what it
      // acquired late (a FIFO from mkfifo, an fd) on this object, then calls release() again to drop it.
      this.#dropHeld();
    } catch (err) {
      debug('%s: release failed: %o', this.#path, err);
    }
  }

  #dropHeld(): void {
    // The FIFO first, then the fds: a writer's open() that reaches the FIFO while a read end is open does not block
    // (releaseOwned releases one that is already waiting, and holds the ends a moment for one still on its way).
    // #owned is kept until releaseOwned() is done with it, for the next release() (the exit hook has it too)
    if (this.#owned !== undefined) {
      try {
        // Until the peer has come, it may be opening the FIFO right now: its ends stay open a moment longer
        if (releaseOwned(this.#owned, !this.#peerArrived)) {
          this.#owned = undefined;
          debug('%s: removed the FIFO it created', this.#path);
        }
      } catch (err) {
        debug('%s: could not remove the FIFO: %o', this.#path, err);
      }
    }
    if (this.#guardFd !== undefined) {
      closeFd(this.#guardFd, this.#path);
      this.#guardFd = undefined;
    }
    if (this.#readFd !== undefined) {
      // never handed out, so still ours
      closeFd(this.#readFd, this.#path);
      this.#readFd = undefined;
    }
  }

  /** Host: create the FIFO (`'auto'`: unless it exists). Join: the path must already be a FIFO, safe to use. */
  async #ensureFifo(s: AbortSignal): Promise<void> {
    if (this.#create === false) return this.#join();
    try {
      await mkfifo(this.#path, this.#mode);
    } catch (err) {
      if (!(this.#create === 'auto' && err instanceof NamedPipeError && err.code === 'EEXIST')) throw err;
      throwIfAborted(s);
      debug('%s: exists, joining it', this.#path);
      return this.#join();
    }
    // Owned before the abort check, so a release() that raced the mkfifo still removes it.
    this.#owned = own(this.#path);
    debug('%s: created the FIFO (mode 0o%s)', this.#path, this.#mode.toString(8));
    throwIfAborted(s);
  }

  #join(): void {
    this.#checkPath();
    debug('%s: joining the existing FIFO', this.#path);
  }

  /**
   * Run when joining and again right before every open, so a path that is not a FIFO is rejected without ever being
   * opened: the path itself (not a symlink) must be a FIFO, and not one another user may have planted.
   */
  #checkPath(): void {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(this.#path);
    } catch (err) {
      throw fromErrno(err, this.#path);
    }
    if (!st.isFIFO()) throw notAFifo(this.#path);
    if (isUnsafePipe(st, parentDir(this.#path), currentUid())) throw unsafePipe(this.#path, 'FIFO');
  }

  /**
   * The check on the fd an open produced. It must be a FIFO. If it belongs to you or root, that is enough. If
   * it belongs to another user, the pre-open check proves nothing about it (a symlink in the path may have been
   * re-pointed in between), so it is re-verified with fresh syscalls: the path must still name this very inode
   * (lstat: same dev/ino), and the directory now holding it must be trusted (fresh stat + lstat of the parent).
   *
   * Why that is sound: only you or root can add an entry to a trusted directory, so if the inode is linked into one,
   * one of you put it there, whoever owns it. Residual race: lstat(path) and the directory reads are separate
   * syscalls, so a symlink in an ancestor, which is not checked, could be re-pointed between them. Closing that needs
   * openat()/fstatat() on directory fds, which Node does not offer.
   */
  #verifyOpened(st: fs.Stats): NamedPipeError | undefined {
    const path = this.#path;
    if (!st.isFIFO()) return notAFifo(path);
    const me = currentUid();
    if (isTrustedUid(st.uid, me)) return undefined; // yours or root's: no directory checks, as before the open
    let now: fs.Stats;
    try {
      now = fs.lstatSync(path);
    } catch {
      return changedPipe(path, 'FIFO', 'it was being opened');
    }
    if (!now.isFIFO() || now.dev !== st.dev || now.ino !== st.ino) return changedPipe(path, 'FIFO', 'it was being opened');
    let dir: DirInfo;
    try {
      dir = parentDir(path);
    } catch {
      return unsafePipe(path, 'FIFO');
    }
    return isUnsafePipe(st, dir, me) ? unsafePipe(path, 'FIFO') : undefined;
  }

  /**
   * Receive side: open the read end now, so a writer's open succeeds as soon as connect() has resolved. Until
   * nextPeer() wraps it, nothing reads from it: data and EOF wait in the kernel (which applies backpressure).
   */
  async #openReader(s: AbortSignal): Promise<void> {
    // Each fd is parked on `this` right away, so release() (or the failure path) closes it. #open() itself refuses
    // to start once `s` is aborted, so nothing is opened after a release() that came in during an earlier await.
    this.#readFd = await this.#open(O_RDONLY, s);
    throwIfAborted(s);
    if (this.#eofGuard) {
      this.#guardFd = await this.#open(O_WRONLY, s);
      throwIfAborted(s);
    }
    debug('%s: read end open%s', this.#path, this.#eofGuard ? ', eofGuard held' : '');
  }

  #handOutReader(): Duplex {
    const fd = this.#readFd;
    if (fd === undefined) {
      // unreachable: prepare() succeeded, nothing was released, and this is the only nextPeer() call
      throw new NamedPipeError(`${this.#path}: the read end is gone`, { code: 'ERR_STREAM_DESTROYED', path: this.#path });
    }
    this.#readFd = undefined;
    // Synchronous from here to the caller's continuation: it attaches its listeners before the socket reads anything.
    const reader = this.#probe
      ? this.#wrapProbing(fd, 'read')
      : this.#wrap(fd, { readable: true, writable: false });
    debug('%s: handing out the reader', this.#path);
    return reader;
  }

  /** Send side: retry the write-only open while it fails ENXIO (no reader yet), backing off up to 50 ms. */
  async #awaitReader(s: AbortSignal): Promise<Duplex> {
    for (let attempt = 1; ; attempt++) {
      let fd: number;
      try {
        // checks `s` and lstat-checks the path before every attempt: a non-FIFO swapped in is never opened
        fd = await this.#open(O_WRONLY, s);
      } catch (err) {
        throwIfAborted(s);
        // Anything but "no reader yet" (ENOENT: removed, ERR_NOT_A_FIFO: replaced, ERR_UNSAFE_PIPE, EACCES, ELOOP: a
        // symlink swapped in after the lstat, ...) is final.
        if (!(err instanceof NamedPipeError && err.code === 'ENXIO')) throw err;
        if (attempt === 1 || attempt % LOG_EVERY === 0) debug('%s: no reader yet (attempt %d)', this.#path, attempt);
        try {
          await sleep(BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)], undefined, { signal: s });
        } catch (sleepErr) {
          throwIfAborted(s);
          throw sleepErr;
        }
        continue;
      }
      if (s.aborted) {
        debug('%s: write end opened after an abort, closing it', this.#path);
        closeFd(fd, this.#path);
        throw abortError(s.reason);
      }
      debug('%s: reader attached (attempt %d)', this.#path, attempt);
      this.#peerArrived = true;
      return this.#probe ? this.#wrapProbing(fd, 'write') : this.#wrap(fd, { readable: false, writable: true });
    }
  }

  /**
   * The only place this transport opens anything for a session (removing a FIFO it created, releaseOwned() opens its
   * two ends once more). Not once `s` is aborted; only after #checkPath() found a safe FIFO at the path; with
   * `flags | OPEN_FLAGS`. The fd is then checked by #verifyOpened(), which covers a swap in the lstat → open window
   * (O_NOFOLLOW already refuses a symlink as the last component). Resolves with an fd the caller now owns; on every
   * failure path the fd is already closed (exactly once). Rejects `ABORT_ERR`, `fromErrno`, `ERR_NOT_A_FIFO`,
   * `ERR_UNSAFE_PIPE`.
   */
  #open(flags: number, s: AbortSignal): Promise<number> {
    const path = this.#path;
    return new Promise((resolve, reject) => {
      const opened = (openErr: NodeJS.ErrnoException | null, fd: number): void => {
        if (openErr) return reject(fromErrno(openErr, path));
        fs.fstat(fd, (statErr, st) => {
          let err: NamedPipeError | undefined;
          try {
            err = statErr ? fromErrno(statErr, path) : this.#verifyOpened(st);
          } catch (verifyErr) {
            err = verifyErr instanceof NamedPipeError ? verifyErr : fromErrno(verifyErr, path);
          }
          if (err !== undefined) {
            closeFd(fd, path);
            return reject(err);
          }
          resolve(fd);
        });
      };
      try {
        throwIfAborted(s);
        this.#checkPath();
        fs.open(path, flags | OPEN_FLAGS, opened);
      } catch (err) {
        // our own checks, or fs.open's argument validation (e.g. a path containing a NUL byte)
        reject(err instanceof NamedPipeError ? err : fromErrno(err, path));
      }
    });
  }

  /** Hands `fd` to a ProbingFifoReader or ProbingFifoWriter, which owns it from then on. If that fails, closes it. */
  #wrapProbing(fd: number, end: 'read' | 'write'): Duplex {
    try {
      return end === 'read' ? new ProbingFifoReader(fd, this.#path) : new ProbingFifoWriter(fd);
    } catch (err) {
      closeFd(fd, this.#path);
      throw fromErrno(err, this.#path);
    }
  }

  /** Hands `fd` to a net.Socket, which owns and closes it from then on. If that fails, closes it here, once. */
  #wrap(fd: number, opts: { readable: boolean; writable: boolean }): net.Socket {
    try {
      return new net.Socket({ fd, ...opts });
    } catch (err) {
      closeFd(fd, this.#path);
      throw fromErrno(err, this.#path);
    }
  }
}
