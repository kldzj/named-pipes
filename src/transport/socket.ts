import type { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as net from 'node:net';
import { resolve } from 'node:path';
import type { Duplex } from 'node:stream';
import { debug } from '../debug';
import { NamedPipeError, abortError, fromErrno, peerGone } from '../errors';
import { changedPipe, currentUid, isTrustedDir, isUnsafePipe, parentDir, unsafePipe, type DirInfo } from './trust';
import type { CreateMode, Direction, Transport, TransportOptions } from './types';

/** The longest Unix-domain socket path (the size of `sun_path`): 108 bytes on Linux, 104 on macOS and the BSDs. */
const MAX_UNIX_SOCKET_PATH = process.platform === 'linux' ? 108 : 104;

/**
 * The most connections a host holds before its session starts: queued, handed out and not closed yet (a sender's
 * candidates and fallbacks, a receiver's current candidate). One more is let in only after a connection that ended its
 * side is closed to make room; while every one held is still connected, it is closed at once. This bounds the fds (or
 * Windows handles) a flood of connections can take, at the price that 16 that stay connected hold off a real peer
 * until one of them leaves (as one squatting connection can hold off a receiver host anyway).
 */
export const MAX_HELD = 16;

/**
 * Where net.connect() on a Unix socket path is known to make its connect(2) call before it returns (libuv's
 * uv_pipe_connect2 calls connect() inline and only defers the callback), so a look at the path right after it returned
 * sees the path as it was at the connect. A test pins this ("makes its connect(2) call before it returns"); it has run
 * on Linux only so far, so elsewhere the join relies on the check after the 'connect' event alone.
 */
const CONNECTS_SYNCHRONOUSLY = process.platform === 'linux';

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError(signal.reason);
}

/** `fromErrno`; a NamedPipeError (from this transport's own checks) passes through unchanged. */
function socketError(err: unknown, path: string): NamedPipeError {
  return err instanceof NamedPipeError ? err : fromErrno(err, path);
}

/**
 * Unix: a path longer than `sun_path` is refused before anything is listened on, checked or connected to, with EINVAL
 * and the reason (`syscall`: what would have failed). This cannot be left to Node: Node 23 and later ask libuv not to
 * truncate (UV_PIPE_NO_TRUNCATE) and get a bare EINVAL, but Node 22 does not pass that flag, so libuv silently
 * truncates the path, and a listen would bind, and a connect would reach, whatever is at the path's first bytes:
 * another entry, possibly in another directory, that no check here saw.
 */
function tooLong(path: string, syscall: 'listen' | 'connect'): NamedPipeError | undefined {
  const bytes = Buffer.byteLength(path);
  if (process.platform === 'win32' || bytes <= MAX_UNIX_SOCKET_PATH) return undefined;
  return new NamedPipeError(
    `${syscall} EINVAL ${path}: a Unix socket path can be at most ${MAX_UNIX_SOCKET_PATH} bytes here and this one ` +
      `has ${bytes}; use a shorter one`,
    { code: 'EINVAL', path, syscall },
  );
}

function replacedBeforeMode(path: string): NamedPipeError {
  return new NamedPipeError(
    `${path}: the socket was replaced before its permissions could be set (it is no longer a socket this process ` +
      `created); refusing to use it`,
    { code: 'ERR_UNSAFE_PIPE', path },
  );
}

/**
 * Unix join: the socket was gone right after the connection was made, in a directory where that cannot be trusted
 * (#verifyConnected). Usually harmless: a host that starts its session at once (a sender with data waiting) closes its
 * listener, which removes the socket file (on Linux the look right after the connect makes this rare: this
 * process was then held up between its connect(2) and that look long enough for the host to commit; retrying
 * cannot help, the host has committed to this connection). But where other users can create entries, one of them
 * could have put a socket of their own there and removed it again, so the join is refused. Same code and opening
 * words as the tampering refusal (changedPipe), plus what to do instead. `dirChecked`: false if the directory could
 * not be read.
 */
function vanishedSocket(path: string, dirChecked: boolean): NamedPipeError {
  const why = dirChecked ? 'other users can create entries in its directory' : 'its directory could not be checked';
  return new NamedPipeError(
    `${path} changed while connecting: the socket disappeared right after connecting. Most likely the other side had ` +
      `already started its session and removed it, but because ${why}, that cannot be told apart from another user ` +
      `swapping in a socket of their own; refusing to use it. Put the socket in a directory only you can write to ` +
      `(for example one made with fs.mkdtempSync()), or let the receiving side host the pipe (create: true).`,
    { code: 'ERR_UNSAFE_PIPE', path },
  );
}

function notASocket(path: string): NamedPipeError {
  return new NamedPipeError(`${path} is not a socket (a symlink is not followed)`, { code: 'ENOTSOCK', path });
}

function destroyed(path: string, why: string): NamedPipeError {
  return new NamedPipeError(`${path}: ${why}`, { code: 'ERR_STREAM_DESTROYED', path });
}

/**
 * Calls `start()`, then settles with the first of: `ok` on `target` (resolve), `'error'` on it (reject `socketError`), or
 * `s` aborting (reject `ABORT_ERR`). A synchronous throw from `start()` rejects like an `'error'`. Its listeners are
 * removed either way; the permanent `'error'` listener the caller attached stays.
 */
function settle(target: EventEmitter, ok: string, s: AbortSignal, path: string, start: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      target.off(ok, onOk);
      target.off('error', onError);
      s.removeEventListener('abort', onAbort);
    };
    const onOk = () => {
      cleanup();
      resolve();
    };
    const onError = (err: unknown) => {
      cleanup();
      reject(socketError(err, path));
    };
    const onAbort = () => {
      cleanup();
      reject(abortError(s.reason));
    };
    target.once(ok, onOk);
    target.once('error', onError);
    s.addEventListener('abort', onAbort, { once: true });
    try {
      start();
    } catch (err) {
      onError(err);
    }
  });
}

/** A host connection nobody has taken yet, with the listener that drops it from the queue if it goes away. */
interface Queued {
  readonly sock: net.Socket;
  readonly onGone: () => void;
}

/** A pending host `nextPeer()`. */
interface Waiter {
  resolve(sock: net.Socket): void;
  reject(err: NamedPipeError): void;
}

/**
 * Transport over `net`: a Windows named pipe (`\\.\pipe\name`) or a Unix-domain socket. The host runs a server and
 * accepts clients; the joining side connects as a client. Every connection is a duplex stream; `direction` matters only
 * to a host's queue (below). A Unix host gives its socket file exactly `mode` (connecting needs write permission on
 * it). On Windows `mode` is not applied: the pipe gets the default security descriptor, which Node can only widen
 * (readableAll/writableAll); tightening it needs native code.
 *
 * The host is probe-tolerant: anything that connects is queued in arrival order and handed out by `nextPeer()`, and a
 * peer that leaves before the session commits is simply dropped by the caller, who asks for the next one (Windows: an
 * `fs.stat()` or `existsSync()` on the pipe path is such a connection). The listener stays open until `commit()`. It
 * holds at most MAX_HELD connections before then (see #accept).
 *
 * Unix join (also `'auto'` after EADDRINUSE) applies the FIFO trust rule to the socket file: the path must be a
 * socket, not a symlink, and not one another user may have planted (another user's socket only in a directory that only
 * you or root can write to); right after net.connect() returned it must still be that socket, unchanged (Linux),
 * else after the 'connect' event the same inode. Windows has no counterpart.
 *
 * A host for a sender (`direction` `'send'`) reads and discards what each connection sends from the moment it accepts
 * it, and keeps it half-open (`allowHalfOpen`): a sender has no use for what its reader sends, and so a queued
 * connection that ends its side is seen at once (`readableEnded`), which the MAX_HELD cap needs to know which can be
 * closed. Every other peer is handed out paused (`readableFlowing === false`): nothing has been read from it yet, so
 * data or an EOF that arrived before `nextPeer()` is still there. The caller starts reading with `resume()`, `read()`,
 * a `'readable'` listener or `pipe()` (a `'data'` listener alone does not resume a stream paused like this). On
 * Windows, the other side's `end()` (its `'finish'`) does not complete while data it wrote is unread: libuv's pipe
 * shutdown flushes the pipe, which waits for the reader, so a peer handed out paused holds that back until it is read.
 */
export class SocketTransport implements Transport {
  readonly #path: string;
  readonly #mode: number;
  readonly #create: CreateMode;
  readonly #direction: Direction;
  readonly #makeRoom: (() => boolean) | undefined;
  /** Aborted by release(); every operation listens to it together with the caller's signal. */
  readonly #released = new AbortController();
  /** Host or join. Decided by `create`; `'auto'` starts as host and switches to join if the path is taken. */
  #hosting: boolean;
  #prepareCalled = false;
  #prepared = false;
  #committed = false;
  /** Host: the listening server, until commit() or release() closes it. */
  #server: net.Server | undefined;
  /** Host: accepted connections nobody has taken yet, oldest first. */
  readonly #queue: Queued[] = [];
  /** Host before commit(): every connection accepted and not closed yet, queued or handed out, oldest first. */
  readonly #held = new Set<net.Socket>();
  /** Host: nextPeer() calls waiting for a connection, oldest first. */
  readonly #waiters: Waiter[] = [];
  /** Join: the connection to the host, until nextPeer() hands it out. */
  #client: net.Socket | undefined;
  #clientTaken = false;
  /** Join: the first error the connection had, if it failed before nextPeer() took it. */
  #clientError: unknown;

  constructor(opts: TransportOptions) {
    // Normalised once: every check, listen, connect and the cleanup use this string, so a relative path cannot
    // follow a later process.chdir(). A Windows pipe name is kept verbatim: it is not a filesystem path, and
    // path.win32.resolve() would rewrite it (it folds `..` and drops a trailing backslash).
    this.#path = process.platform === 'win32' ? opts.path : resolve(opts.path);
    this.#mode = opts.mode;
    this.#create = opts.create;
    this.#direction = opts.direction;
    this.#makeRoom = opts.makeRoom;
    this.#hosting = opts.create !== false;
  }

  /** True when hosting (final once prepare() has resolved: `'auto'` may have switched to join). */
  get retriesProbes(): boolean {
    return this.#hosting;
  }

  async prepare(signal: AbortSignal): Promise<void> {
    if (this.#prepareCalled) throw destroyed(this.#path, 'prepare() was already called');
    this.#prepareCalled = true;
    const s = AbortSignal.any([signal, this.#released.signal]);
    try {
      throwIfAborted(s);
      const long = tooLong(this.#path, this.#hosting ? 'listen' : 'connect');
      if (long !== undefined) throw long;
      if (!this.#hosting || !(await this.#listen(s))) await this.#connect(s);
      // A release() can land between 'listening'/'connect' and this continuation (from another microtask); it has
      // already closed the server or destroyed the client, so this must not resolve.
      throwIfAborted(s);
      this.#prepared = true;
      debug('%s: prepared (%s)', this.#path, this.#hosting ? 'host' : 'join');
    } catch (err) {
      // Decided before release(), which aborts `s` itself: once aborted, the rejection is ABORT_ERR whatever failed.
      const out = s.aborted ? abortError(s.reason) : err;
      debug('%s: prepare failed: %o', this.#path, out);
      // A failed prepare() leaves nothing behind: the server is closed (which frees the path), the client destroyed.
      this.release();
      throw out;
    }
  }

  async nextPeer(signal: AbortSignal): Promise<Duplex> {
    if (this.#committed) throw destroyed(this.#path, 'the session is established; there is no next peer');
    if (this.#clientTaken) throw destroyed(this.#path, 'a client connection has only one peer and it was already taken');
    const s = AbortSignal.any([signal, this.#released.signal]);
    throwIfAborted(s);
    if (!this.#prepared) {
      throw new NamedPipeError(`${this.#path}: nextPeer() called before prepare() resolved`, {
        code: 'ERR_INVALID_STATE',
        path: this.#path,
      });
    }
    return this.#hosting ? this.#nextConnection(s) : this.#takeClient();
  }

  commit(): void {
    // Before prepare() resolved there is no session to commit (and closing a server that is still starting to listen
    // would leave prepare() waiting for a 'listening' that never comes): ignored.
    if (this.#committed || !this.#prepared) return;
    this.#committed = true;
    if (!this.#hosting) return;
    debug('%s: committed, no longer accepting connections', this.#path);
    this.#stopAccepting();
    const err = destroyed(this.#path, 'the session is established; there is no next peer');
    for (const waiter of this.#waiters.splice(0)) waiter.reject(err);
  }

  release(): void {
    try {
      if (!this.#released.signal.aborted) {
        debug('%s: release', this.#path);
        // rejects every pending prepare()/nextPeer() with ABORT_ERR
        this.#released.abort();
      }
      this.#stopAccepting();
      const client = this.#client;
      if (client !== undefined) {
        // never handed out, so still ours
        this.#client = undefined;
        client.destroy();
      }
    } catch (err) {
      debug('%s: release failed: %o', this.#path, err);
    }
  }

  /**
   * Always undefined: nothing this transport starts can leave something behind after release(). On Unix, listen()
   * binds (creates the socket file) and connect() connects synchronously, and release() closes the server (libuv
   * removes the socket file as it closes it) and destroys the client, synchronously too; nothing is created later.
   * On Windows, a pipe server's instances are closed at once as well. The one late event there: a join to a busy pipe
   * that was released while libuv's thread pool waited for the pipe (up to 30 s, which cannot be cancelled) connects
   * when the pipe frees up, and libuv closes that connection at once, before any data. It is not waited for: that
   * would make `'close'` wait up to 30 s for a connection that leaves nothing behind.
   */
  settled(): undefined {
    return undefined;
  }

  /**
   * Host: listen on the path. Resolves true once listening, false if the path is taken and `create` is `'auto'` (the
   * caller then joins instead). Errors (also a synchronous throw from listen()) reject `fromErrno`.
   */
  async #listen(s: AbortSignal): Promise<boolean> {
    const path = this.#path;
    // Paused connections: nothing is read before nextPeer() hands one out, so no data or EOF is consumed unseen.
    const server = net.createServer({ pauseOnConnect: true });
    server.on('error', (err) => debug('%s: server error: %o', path, err)); // permanent
    server.on('connection', (sock: net.Socket) => this.#accept(sock));
    // Parked at once, so release() closes it even while listen() is in progress (no 'listening' then).
    this.#server = server;
    try {
      await settle(server, 'listening', s, path, () => {
        // exclusive: in a cluster worker, a server of its own (a shared handle would hide EADDRINUSE)
        server.listen({ path, exclusive: true });
        this.#applyMode(server);
      });
    } catch (err) {
      const taken = err instanceof NamedPipeError && err.code === 'EADDRINUSE';
      if (!(taken && this.#create === 'auto') || s.aborted) throw err;
      // a stale socket file is not removed (it may belong to a live process); joining it fails ECONNREFUSED.
      this.#stopAccepting();
      this.#hosting = false;
      debug('%s: taken, joining it', path);
      return false;
    }
    debug('%s: listening', path);
    return true;
  }

  /**
   * Unix host, right after listen() returned: the socket file gets exactly `mode`, whatever the umask, in the same
   * synchronous step, before any connection is accepted and before prepare() resolves. Node binds a pipe path inside
   * listen(), so `server.listening` already tells whether this server created the file: if the bind failed
   * (EADDRINUSE, reported later as an 'error'), the file at the path is someone else's and is left alone. A throw
   * (e.g. EPERM) rejects prepare(), which closes the server.
   *
   * chmod follows symlinks (Linux has no lchmod, and a socket file cannot be opened for fchmod), so right before it the
   * path must still be a socket (not a symlink) that this uid owns; otherwise ERR_UNSAFE_PIPE, and nothing is
   * chmodded. Someone who can delete entries in the directory could have swapped the fresh socket for a symlink to one
   * of your files, whose permissions the chmod would then change. Residual windows: lstat → chmod (a swap in that
   * instant still redirects the chmod), and bind → chmod (the file briefly has the umask's permissions, so with a
   * permissive umask another user's connect in that instant would sit in the listen backlog and be accepted later).
   * Both need an attacker who can modify entries in the socket's directory, who could already replace or hijack the
   * endpoint itself: hosting in such a directory is unsafe by nature (README). Not used, on purpose: process.umask()
   * juggling (process-global, races file creation on the threadpool, throws in worker threads) and bind-then-rename
   * (rename silently replaces whatever is at the path).
   */
  #applyMode(server: net.Server): void {
    if (process.platform === 'win32' || !server.listening) return;
    let st: fs.Stats | undefined;
    try {
      st = fs.lstatSync(this.#path);
    } catch {
      st = undefined; // gone: replaced too
    }
    if (st === undefined || !st.isSocket() || st.uid !== currentUid()) throw replacedBeforeMode(this.#path);
    fs.chmodSync(this.#path, this.#mode);
    debug('%s: socket file mode 0o%s', this.#path, this.#mode.toString(8));
  }

  /**
   * Join: connect to the host as a client. Rejects `fromErrno` (ENOENT, ECONNREFUSED, ETIMEDOUT, EINVAL, ...), and on
   * Unix `ENOTSOCK` or `ERR_UNSAFE_PIPE` from the trust checks around the connect.
   */
  async #connect(s: AbortSignal): Promise<void> {
    throwIfAborted(s);
    const path = this.#path;
    // Windows pipe names are not files: nothing to check (squatting cannot be detected without native code).
    const checked = process.platform === 'win32' ? undefined : this.#checkSocket();
    let sock: net.Socket;
    try {
      // The object form: a path string that looks like a number would be taken as a TCP port.
      sock = net.connect({ path });
    } catch (err) {
      throw socketError(err, path);
    }
    // Checked first thing after net.connect() returned, with nothing in between that could yield (#stillChecked).
    const reached = checked !== undefined && CONNECTS_SYNCHRONOUSLY && this.#stillChecked(checked);
    // Paused before it connects: it reads nothing (no data, no EOF) until nextPeer() hands it out.
    sock.pause();
    sock.on('error', (err) => {
      debug('%s: client connection error: %o', path, err);
      this.#clientError ??= err;
    }); // permanent
    // Parked at once, so release() destroys it even while connecting.
    this.#client = sock;
    // Its events are emitted asynchronously, so the listeners settle() adds now miss nothing.
    await settle(sock, 'connect', s, path, () => {});
    // Throwing makes prepare() release, which destroys the connection.
    if (checked !== undefined && !reached) this.#verifyConnected(checked);
    debug('%s: connected', path);
  }

  /**
   * Unix join, before connecting (the FIFO trust rule): the path itself must be a socket (a symlink is not
   * followed: it could lead anywhere), and not one another user may have planted: another user's socket is accepted
   * only in a directory that only you or root can write to. Returns what lstat saw (with ctime in nanoseconds), for
   * #stillChecked() and #verifyConnected().
   */
  #checkSocket(): fs.BigIntStats {
    const path = this.#path;
    let st: fs.BigIntStats;
    try {
      st = fs.lstatSync(path, { bigint: true });
    } catch (err) {
      throw socketError(err, path);
    }
    if (!st.isSocket()) throw notASocket(path);
    if (isUnsafePipe({ uid: Number(st.uid) }, parentDir(path), currentUid())) throw unsafePipe(path, 'socket');
    return st;
  }

  /**
   * Unix join right after net.connect() returned (Linux, see CONNECTS_SYNCHRONOUSLY): whether the path still names
   * the very socket that was checked, unchanged: same dev, ino, link count, owner and ctime (in nanoseconds). Then the
   * connection reached that socket, and the check after the 'connect' event (#verifyConnected) is not needed: libuv makes
   * the connect(2) call inside net.connect(), so the path was looked up between the check and this look, and the checked
   * inode cannot leave the path and come back meanwhile without its link count or ctime changing (link() changes both, a
   * rename the ctime), and in a sticky directory such as /tmp nobody else can rename or remove it at all. Anything else
   * (a different inode, changed metadata, the path gone, an lstat error) is false: #verifyConnected() decides, as without
   * this look. Never throws: the socket must be parked first, so release() can destroy it.
   *
   * This takes the usual case out of #verifyConnected()'s refusal of a socket that is gone: a host with data waiting
   * commits to the connection at once and closes its listener, which removes the socket file, usually before the
   * 'connect' event reaches the joining side. In a directory others can create entries in, #verifyConnected() then has
   * to refuse; this look usually happens before the host can even have accepted the connection. Not always: if this
   * process is held up between the connect(2) and this look (a busy machine), the host may have committed and removed
   * the file by then, and the join is refused.
   */
  #stillChecked(checked: fs.BigIntStats): boolean {
    let now: fs.BigIntStats;
    try {
      now = fs.lstatSync(this.#path, { bigint: true });
    } catch {
      return false;
    }
    return (
      now.isSocket() &&
      now.dev === checked.dev &&
      now.ino === checked.ino &&
      now.nlink === checked.nlink &&
      now.uid === checked.uid &&
      now.ctimeNs === checked.ctimeNs
    );
  }

  /**
   * Unix join, after the 'connect' event, when #stillChecked() could not show that the connection reached the checked
   * socket (everywhere but Linux, always): the path must still name the very socket that was checked (lstat: same
   * dev/ino), else the connection may have reached one swapped in after the check. Residual race: connect() and the two
   * lstat calls each look the path up on their own, and a connected Unix socket does not tell which inode it reached, so
   * a swap to another socket and back between the check and this re-check goes unnoticed. That takes someone who can
   * rename entries in the directory: for another user's socket, only you or root (the directory is trusted); for your
   * own, a user who can write to a directory without the sticky bit.
   *
   * A path that is gone is the normal case when the host committed to this connection at once:
   * committing closes its listener, and libuv removes a listening socket's file when it closes it (a sender host that
   * has data waiting does this as soon as it accepts). It is accepted only where nobody but you or root can create an
   * entry (isTrustedDir, on a fresh read of the directory): then the connection can only have reached the socket that
   * was checked, or one you or root put there. Anywhere else it is refused, as is a directory that cannot be read now.
   * A sticky directory such as /tmp is not enough: the sticky bit stops others removing your socket, but once your host
   * has removed it (committing to another client between the check and the connect), anyone may bind a socket at the
   * free name, take this connection and remove their socket before this re-check. A socket swapped in and still there
   * is caught by dev/ino everywhere. A refused missing path gets its own message (vanishedSocket): it is almost always
   * that early session, so it says where to put the socket instead; a different socket there keeps the tampering one.
   */
  #verifyConnected(checked: fs.BigIntStats): void {
    const path = this.#path;
    let now: fs.BigIntStats | undefined;
    let missing = false;
    try {
      now = fs.lstatSync(path, { bigint: true });
    } catch (err) {
      missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
    }
    if (now !== undefined) {
      if (now.isSocket() && now.dev === checked.dev && now.ino === checked.ino) return;
    } else if (missing) {
      let dir: DirInfo | undefined;
      try {
        dir = parentDir(path);
      } catch (err) {
        debug('%s: the socket is gone and its directory cannot be read: %o', path, err);
      }
      if (dir !== undefined && isTrustedDir(dir, currentUid())) {
        debug('%s: the socket is gone (the host closed its listener); only you or root can create entries here', path);
        return;
      }
      throw vanishedSocket(path, dir !== undefined);
    }
    throw changedPipe(path, 'socket', 'connecting');
  }

  /** Host: the oldest still-open queued connection, or the next one to arrive. */
  #nextConnection(s: AbortSignal): Promise<net.Socket> {
    for (let entry = this.#queue.shift(); entry !== undefined; entry = this.#queue.shift()) {
      entry.sock.off('close', entry.onGone);
      if (!entry.sock.destroyed) {
        debug('%s: handing out a queued connection (%d left)', this.#path, this.#queue.length);
        return Promise.resolve(entry.sock);
      }
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const i = this.#waiters.indexOf(waiter);
        if (i !== -1) this.#waiters.splice(i, 1);
        reject(abortError(s.reason));
      };
      const waiter: Waiter = {
        resolve: (sock) => {
          s.removeEventListener('abort', onAbort);
          resolve(sock);
        },
        reject: (err) => {
          s.removeEventListener('abort', onAbort);
          reject(err);
        },
      };
      s.addEventListener('abort', onAbort, { once: true });
      this.#waiters.push(waiter);
    });
  }

  /**
   * Host: a new connection. Handed to a waiting nextPeer(), else queued; refused after commit() or release().
   * While MAX_HELD connections are held, it is let in only once one that ended its side has been closed to make
   * room: the endpoint's oldest first (it was handed out, so it came earlier), else the oldest queued one (only a
   * sender's queue reads its connections, so only there can that be seen); if every connection held is still connected,
   * the new one is closed at once.
   */
  #accept(sock: net.Socket): void {
    const path = this.#path;
    sock.on('error', (err) => {
      debug('%s: connection error: %o', path, err);
      this.#unqueue(sock);
    }); // permanent
    if (this.#committed || this.#released.signal.aborted) {
      debug('%s: connection after %s, closing it', path, this.#committed ? 'commit' : 'release');
      sock.destroy();
      return;
    }
    if (this.#heldCount() >= MAX_HELD && !this.#closeEnded()) {
      debug('%s: %d connections held, all still connected: closing the new one', path, MAX_HELD);
      sock.destroy();
      return;
    }
    this.#held.add(sock);
    sock.once('close', () => this.#held.delete(sock));
    if (this.#direction === 'send') {
      // half-open, so a reader that ended its side is kept; read (and dropped) from now on
      sock.allowHalfOpen = true;
      sock.resume();
    }
    const waiter = this.#waiters.shift();
    if (waiter !== undefined) {
      debug('%s: connection accepted, handing it out', path);
      waiter.resolve(sock);
      return;
    }
    const onGone = () => {
      debug('%s: a queued connection went away before it was taken (a probe)', path);
      this.#unqueue(sock);
    };
    sock.once('close', onGone);
    this.#queue.push({ sock, onGone });
    debug('%s: connection accepted, queued (%d in the queue)', path, this.#queue.length);
  }

  /** Connections accepted before commit() that are not closed (or being closed) yet. */
  #heldCount(): number {
    let n = 0;
    for (const sock of this.#held) if (!sock.destroyed) n++;
    return n;
  }

  /** Closes the oldest held connection that ended its side (see #accept). False if there is none. */
  #closeEnded(): boolean {
    if (this.#makeRoom?.() === true) {
      debug('%s: the endpoint closed a connection that had ended its side, to make room', this.#path);
      return true;
    }
    const entry = this.#queue.find(({ sock }) => sock.readableEnded && !sock.destroyed);
    if (entry === undefined) return false;
    debug('%s: closing a queued connection that ended its side, to make room', this.#path);
    this.#unqueue(entry.sock);
    entry.sock.destroy();
    return true;
  }

  #unqueue(sock: net.Socket): void {
    const i = this.#queue.findIndex((entry) => entry.sock === sock);
    if (i === -1) return;
    const [entry] = this.#queue.splice(i, 1);
    sock.off('close', entry.onGone);
  }

  /** Join: the client connection, exactly once. */
  #takeClient(): net.Socket {
    const sock = this.#client;
    this.#client = undefined;
    this.#clientTaken = true;
    if (sock === undefined) throw destroyed(this.#path, 'the client connection is gone'); // unreachable: prepared, not released
    if (sock.destroyed) {
      // it failed while nobody was listening; its 'error' and 'close' are already over
      throw this.#clientError === undefined
        ? new NamedPipeError(`${this.#path}: the other end closed the pipe`, { code: 'EPIPE', path: this.#path })
        : peerGone(this.#clientError, this.#path);
    }
    debug('%s: handing out the client connection', this.#path);
    return sock;
  }

  /** Host: close the listener (on Unix this removes the socket file at once) and destroy every queued connection. */
  #stopAccepting(): void {
    const server = this.#server;
    this.#server = undefined;
    // the connections handed out are the caller's from here on
    this.#held.clear();
    if (server !== undefined) {
      try {
        // Not awaited: its callback waits for the connections already handed out, which belong to the caller.
        server.close();
      } catch (err) {
        debug('%s: closing the server failed: %o', this.#path, err);
      }
    }
    for (const { sock, onGone } of this.#queue.splice(0)) {
      sock.off('close', onGone);
      sock.destroy();
    }
  }
}
