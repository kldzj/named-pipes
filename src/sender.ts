import { Writable, type Duplex } from 'node:stream';
import { debug } from './debug';
import {
  EndpointCore,
  callUser,
  destroyedError,
  warnIgnoredStreamOptions,
  type EndpointOptions,
  type State,
} from './endpoint';
import { peerClosed, peerGone, type NamedPipeError } from './errors';
import type { NamedPipe } from './pipe';
import { MAX_HELD } from './transport/socket';

type Callback = (err?: Error | null) => void;

/**
 * Writes `chunk` to `peer`. Resolves with the write's error, or undefined once the OS has taken the data. A peer that
 * fails meanwhile settles it at once, with its own error: a connection that failed reading (the reader reset it) calls
 * back the write it cancels only once its handle has closed, after the rest of that event-loop turn's I/O. The user
 * code that I/O runs (the README's guard on ffmpeg's exit destroys the sender) would see a sender that had not failed.
 */
function writeTo(peer: Duplex, chunk: Buffer): Promise<unknown> {
  return new Promise((resolve) => {
    const settle = (err?: unknown): void => {
      peer.off('error', settle);
      resolve(err);
    };
    peer.on('error', settle);
    try {
      peer.write(chunk, (err?: Error | null) => settle(err ?? undefined));
    } catch (err) {
      settle(err);
    }
  });
}

/**
 * Event-loop turns a socket host watches a fresh connection before it counts as the reader. It arrives in a
 * poll phase and is read from only after that, so the first turn can end before anything was read; by the end of the
 * second, a connection that had already left has delivered its EOF (or its error). One that leaves later is noticed
 * when it does.
 */
const PROBE_CHECK_TURNS = 2;

/**
 * Before its session starts, a socket host keeps at most this many connections that ended their side (fallbacks:
 * probes that left, or readers that half-closed). A ninth closes the oldest; the newest are kept, as a reader that has
 * just arrived is the one a write is about to need. What bounds the fds (or Windows handles) all connections take
 * before the session is the transport's cap on connections held, which closes these first to make room.
 */
const MAX_FALLBACKS = 8;

/**
 * Past the openTimeout's deadline, with no candidate still connected, how many connections' probe watches may put
 * ETIMEDOUT off until a connection that is still there is seen again: as many as the host can hold,
 * so every connection already waiting gets its watch, while a steady stream of probes cannot put it off for longer.
 */
const MAX_DEFERRING_WATCHES = MAX_HELD;

/** Still connected, as far as can be seen without writing to it: not closed or failed, and its side not ended. */
function isLive(peer: Duplex): boolean {
  return !peer.destroyed && !peer.readableEnded;
}

/** Ends `peer`. Resolves on its `'finish'` or `'close'`, whichever comes first; rejects if an `'error'` comes first. */
function endPeer(peer: Duplex): Promise<void> {
  if (peer.destroyed) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const settle = (failed: boolean, err?: unknown): void => {
      peer.off('finish', onDone);
      peer.off('close', onDone);
      peer.off('error', onError);
      if (failed) reject(err);
      else resolve();
    };
    const onDone = (): void => settle(false);
    const onError = (err: unknown): void => settle(true, err);
    peer.once('finish', onDone);
    peer.once('close', onDone);
    peer.once('error', onError);
    peer.end();
  });
}

/**
 * The writing end of a named pipe, as a standard `Writable`: `await sender.connect()`, then write to it or
 * `pipeline(source, sender)`. Writes made before the reader attaches (even before `connect()`) are buffered; `end()`
 * gives the reader EOF; a reader that leaves makes the next write fail `EPIPE`. Errors surface once, as the stream's
 * `'error'` (then `'close'`).
 *
 * Events besides the stream's own: `'connected'` just before `connect()` resolves (sticky: a listener added later is still
 * called, on the next tick) and `'open'` when the reader attaches (sticky too, while the state is `open`).
 */
export class Sender extends Writable {
  readonly #pipe: NamedPipe;
  readonly #core: EndpointCore;
  #connecting: Promise<this> | undefined;
  /**
   * The peer written to: a FIFO's or a joined socket's one peer, or a socket host's once its session has started.
   * Before that, a socket host has #candidates instead.
   */
  #peer: Duplex | undefined;
  /**
   * A socket host before its session starts: every connection that outlasted its probe watch and has not left,
   * in arrival order. The best of them (#best) gets the first byte; the others are closed when the session starts.
   */
  readonly #candidates: Duplex[] = [];
  /** A socket host's fresh connection during its probe watch, not yet a candidate. */
  #candidate: Duplex | undefined;
  /** Resolves when the probe watch of #candidate is over. */
  #watched: Promise<void> | undefined;
  /** The one take of peers in flight (#takeNext), shared by the attach loop, `_write` and `_final`. */
  #acquiring: Promise<void> | undefined;
  /** The candidate a first byte is under way to. */
  #heading: Duplex | undefined;
  /** The openTimeout passed while a candidate was still connected. */
  #deadlinePassed = false;
  /**
   * Past the deadline, how many probe watches have put the deadline check off since a live candidate was last seen,
   * and the last one counted (#watched of that time): a watch is counted once, however often it puts the check off.
   */
  #deferrals = 0;
  #deferringWatch: Promise<void> | undefined;
  /** The peer left when it could no longer be replaced: the next write fails `EPIPE`, `end()` just finishes. */
  #gone: { readonly err: unknown } | undefined;
  #committed = false;

  constructor(pipe: NamedPipe, opts?: EndpointOptions) {
    super({ highWaterMark: opts?.highWaterMark, emitClose: true, autoDestroy: true, decodeStrings: true });
    this.#core = new EndpointCore(
      this,
      pipe,
      opts,
      'send',
      'connected',
      true,
      () => this.#readerPresent(),
      () => this.#makeRoom(),
    );
    this.#pipe = pipe;
  }

  /**
   * Creates (or joins) the pipe. Resolves with this sender once a reader can open it, without waiting for one;
   * the same promise on every call. Rejects `EEXIST`, `ENOENT`, `ABORT_ERR`, `ETIMEDOUT`, `ERR_STREAM_DESTROYED`, ...,
   * and then the sender is destroyed without emitting that error on the stream.
   */
  connect(): Promise<this> {
    this.#connecting ??= this.#core.connect(() => {
      // the attach loop: take the reader even if nothing is written, so 'open' fires when it attaches
      this.#attach();
      return this;
    });
    return this.#connecting;
  }

  /** True in state `waiting` or `open`, including in a `'connected'` listener. */
  isConnected(): boolean {
    return this.#core.isConnected();
  }

  get state(): State {
    return this.#core.state;
  }

  getPipe(): NamedPipe {
    return this.#pipe;
  }

  /** v2 compatibility: the sender is the stream. Options are ignored (one DeprecationWarning per process). */
  getWritableStream(opts?: unknown): this {
    if (opts !== undefined) {
      warnIgnoredStreamOptions('getWritableStream() options are ignored in v3; the Sender is the stream');
    }
    return this;
  }

  // The callbacks run user code (write callbacks, 'drain', 'finish' listeners): see callUser().
  override _write(chunk: Buffer, _encoding: BufferEncoding, cb: Callback): void {
    this.#deliver(chunk).then(
      () => callUser(() => cb()),
      (err: unknown) => callUser(() => this.#failed(cb, err)),
    );
  }

  override _final(cb: Callback): void {
    this.#finish().then(
      () => callUser(() => cb()),
      (err: unknown) => callUser(() => this.#failed(cb, err)),
    );
  }

  override _destroy(err: Error | null, cb: Callback): void {
    this.#core.close();
    const peers = [this.#peer, this.#candidate, ...this.#candidates.splice(0)];
    this.#peer = undefined;
    this.#candidate = undefined;
    for (const peer of peers) peer?.destroy();
    this.#core.afterSettled(() => cb(err));
  }

  /**
   * Settles a pending `_write`/`_final` callback that failed. Once the sender is destroyed, an operation still pending
   * did not complete, so it fails: with the destroy error, else why the sender closed (the error `connect()` rejected
   * with, or `ERR_STREAM_DESTROYED` after a plain `destroy()`). Node keeps that as the stream's `errored` without
   * emitting `'error'` (a rejected `connect()` must not emit one). Reporting success here could count a delivery
   * that never happened. For an empty source Node can already consider the stream finished by the time we get here.
   */
  #failed(cb: Callback, err: unknown): void {
    if (this.destroyed) cb(this.errored ?? this.#core.reason ?? destroyedError(this.#pipe.path));
    else cb(err instanceof Error ? err : peerGone(err, this.#pipe.path));
  }

  async #deliver(chunk: Buffer): Promise<void> {
    await this.#core.whenConnected();
    for (;;) {
      const peer = await this.#usablePeer();
      if (this.#gone !== undefined) throw this.#goneError();
      if (!this.#retrying()) {
        await this.#writeCommitted(peer, chunk);
        return this.#commit(peer);
      }
      // socket host, not committed yet: the head write, only the first byte of the chunk (an empty chunk is
      // its own head), goes to the best candidate and decides. It goes through at once on a connection that is still
      // there, even one that half-closed its own side, whatever the chunk's size: the session commits on it, the other
      // candidates are closed, and the rest of the chunk follows under the committed rules (a reader that leaves
      // partway is EPIPE). It fails on a connection that has left: that was a probe, dropped, and the whole chunk goes
      // to the next candidate.
      const head = chunk.subarray(0, 1);
      let err: unknown;
      this.#heading = peer;
      try {
        err = await writeTo(peer, head);
      } finally {
        this.#heading = undefined;
      }
      this.#throwIfClosed();
      if (err !== undefined || peer.destroyed || !this.#candidates.includes(peer)) {
        debug('sender %s: a connection failed before the first byte went through (a probe): %o', this.#pipe.path, err);
        this.#drop(peer);
        this.#attach();
        this.#checkDeadline();
        continue;
      }
      this.#commit(peer);
      if (chunk.length > head.length) await this.#writeCommitted(peer, chunk.subarray(head.length));
      return;
    }
  }

  /** Writes `chunk` to the peer of an established session (or to a FIFO / a joined socket, which have no probes). */
  async #writeCommitted(peer: Duplex, chunk: Buffer): Promise<void> {
    const err = await writeTo(peer, chunk);
    // Closed meanwhile: failed, even if the write reported success. net.Socket reports a write that destroy()
    // cancelled as a success, so that cannot be trusted, and a success here would hide chunks dropped behind it.
    this.#throwIfClosed();
    // The reader left: report why (its connection's own error), not what that did to this write (ECANCELED when the
    // failing socket closed with the write still pending).
    if (err !== undefined) throw this.#gone !== undefined ? this.#goneError() : peerGone(err, this.#pipe.path);
  }

  async #finish(): Promise<void> {
    await this.#core.whenConnected();
    const peer = await this.#usablePeer();
    // a reader that already left gets nothing more; there is nothing to report (as with a FIFO reader).
    if (this.#gone !== undefined) return;
    try {
      await endPeer(peer);
    } catch (err) {
      this.#throwIfClosed();
      throw peerGone(err, this.#pipe.path);
    }
  }

  /**
   * The connection to write to (or end), once there is one: the peer, or a socket host's best candidate. When the best
   * is a fallback while a fresh connection is in its probe watch, that watch is waited for first: the fresh one
   * may be a reader that is still there, which is preferred.
   */
  async #usablePeer(): Promise<Duplex> {
    for (;;) {
      this.#throwIfClosed();
      const peer = this.#retrying() ? this.#best() : this.#peer;
      if (peer !== undefined && (this.#watched === undefined || !this.#retrying() || isLive(peer))) return peer;
      await (peer !== undefined ? this.#watched : (this.#acquiring ?? this.#startTake()));
    }
  }

  /**
   * The first candidate that is still connected (the reader, as far as can be told), else the first that ended
   * its side (a probe that left, or a reader that half-closed: only the first byte tells).
   */
  #best(): Duplex | undefined {
    return this.#candidates.find(isLive) ?? this.#candidates.find((peer) => !peer.destroyed);
  }

  /** Starts the one take (#takeNext); once it is over, the attach loop looks again if it found no live candidate. */
  #startTake(): Promise<void> {
    const take = this.#takeNext();
    this.#acquiring = take;
    take.then(
      () => this.#attach(),
      () => {},
    );
    return take;
  }

  /**
   * Takes the next peer from the transport. A FIFO's or a joined socket's one peer is the peer. A socket host watches
   * each connection for PROBE_CHECK_TURNS first:
   * - one that is gone by then was a probe: dropped, and the next one is taken;
   * - one still connected is the reader, as far as can be told: a candidate, preferred, and `'open'`;
   * - one that ended its side meanwhile is a probe that left, or a reader that half-closed, which only a write
   *   can tell apart: a candidate too, after the live ones. It does not count as the reader for `'open'` or the
   *   openTimeout, and the attach loop keeps looking.
   */
  async #takeNext(): Promise<void> {
    try {
      for (;;) {
        let peer: Duplex;
        try {
          peer = await this.#core.transport.nextPeer(this.#core.signal);
        } catch (err) {
          // the session started meanwhile, so the transport turns further connections away
          if (this.#committed && !this.#isClosed()) return;
          throw err;
        }
        // listeners at once, before anything can yield to the event loop
        peer.on('error', (err: unknown) => this.#lost(peer, err));
        peer.on('close', () => this.#lost(peer));
        if (this.#isClosed()) {
          // destroyed while nextPeer() was settling
          peer.destroy();
          throw destroyedError(this.#pipe.path);
        }
        if (this.#committed) {
          // a socket host's session started on another connection while this one was being handed out
          peer.destroy();
          return;
        }
        // a reader that half-closes its own side still gets everything; once the session has started, only
        // 'close', 'error' or a failed write mean it left.
        peer.allowHalfOpen = true;
        // what the reader sends is read and discarded, so its leaving is noticed. Peers come paused (transport
        // contract); a write-only FIFO end is not readable.
        if (peer.readable) peer.resume();
        if (!this.#retrying()) {
          this.#peer = peer;
          this.#core.markOpen();
          return;
        }
        peer.on('end', () => this.#ended(peer));
        this.#candidate = peer;
        const watched = (async () => {
          for (let i = 0; i < PROBE_CHECK_TURNS; i++) await new Promise<void>((resolve) => setImmediate(resolve));
        })();
        this.#watched = watched;
        await watched;
        if (this.#candidate === peer) this.#candidate = undefined;
        if (this.#watched === watched) this.#watched = undefined;
        if (this.#isClosed()) {
          peer.destroy();
          throw destroyedError(this.#pipe.path);
        }
        if (this.#committed) {
          // the session started on another candidate while this one was watched
          peer.destroy();
          return;
        }
        if (peer.destroyed) {
          debug('sender %s: a connection left at once (a probe); waiting for the next', this.#pipe.path);
          // a deadline check put off during the watch
          this.#checkDeadline();
          continue;
        }
        this.#candidates.push(peer);
        if (isLive(peer)) {
          debug('sender %s: a connection that is still there: the reader, as far as can be told', this.#pipe.path);
          // a connection that is still there is seen again
          this.#deferrals = 0;
          this.#deferringWatch = undefined;
          // the openTimeout runs on until the session starts; at its deadline #readerPresent() decides
          this.#core.markOpen(true);
        } else {
          debug('sender %s: a connection ended its side at once (a probe, or a reader that half-closed): kept, after any live one', this.#pipe.path);
          this.#capFallbacks();
          this.#checkDeadline();
        }
        return;
      }
    } finally {
      this.#acquiring = undefined;
    }
  }

  /** A peer closed or errored. A candidate was a probe: dropped, and the attach loop looks again. Else it is gone. */
  #lost(peer: Duplex, err?: unknown): void {
    if (this.#retrying()) {
      const i = this.#candidates.indexOf(peer);
      if (i === -1) return;
      debug('sender %s: a connection left before the session started (a probe)', this.#pipe.path);
      this.#candidates.splice(i, 1);
      peer.destroy();
      // the attach loop first: a connection already waiting is handed out at once, and #checkDeadline waits for it
      this.#attach();
      this.#checkDeadline();
      return;
    }
    if (peer !== this.#peer) return;
    // reported by the next write, never while idle
    debug('sender %s: the reader left%s', this.#pipe.path, err === undefined ? '' : ` (${String(err)})`);
    this.#gone ??= { err };
  }

  /**
   * A socket host's candidate ended its side before the session started: it may have left (on Unix, a client that
   * closes is seen only as an EOF until something is written to it). It stays a candidate, behind any live one,
   * and the attach loop looks for a connection that is still there.
   */
  #ended(peer: Duplex): void {
    if (!this.#retrying() || !this.#candidates.includes(peer)) return;
    debug('sender %s: a connection ended its side before the session started; looking for another', this.#pipe.path);
    this.#capFallbacks();
    this.#attach();
    this.#checkDeadline();
  }

  /**
   * At most MAX_FALLBACKS candidates that ended their side; beyond that, the oldest are closed, except one a first
   * byte is under way to. Candidates that are still connected are not limited.
   */
  #capFallbacks(): void {
    const fallbacks = this.#candidates.filter((peer) => !isLive(peer));
    let excess = fallbacks.length - MAX_FALLBACKS;
    for (const peer of fallbacks) {
      if (excess <= 0) return;
      if (peer === this.#heading) continue;
      debug('sender %s: more than %d connections that ended their side: closing the oldest', this.#pipe.path, MAX_FALLBACKS);
      this.#drop(peer);
      excess--;
    }
  }

  /**
   * Asked by the transport when it holds as many connections as it may and another arrives: closes the oldest
   * connection this sender holds that ended its side (a fallback, else a fresh one in its probe watch that already
   * did), never one a first byte is under way to. False if there is none.
   */
  #makeRoom(): boolean {
    if (!this.#retrying()) return false;
    const held = this.#candidate === undefined ? this.#candidates : [...this.#candidates, this.#candidate];
    const peer = held.find((p) => !p.destroyed && !isLive(p) && p !== this.#heading);
    if (peer === undefined) return false;
    debug('sender %s: closing the oldest connection that ended its side, to make room for a new one', this.#pipe.path);
    if (peer === this.#candidate) peer.destroy();
    else this.#drop(peer);
    return true;
  }

  #drop(peer: Duplex): void {
    const i = this.#candidates.indexOf(peer);
    if (i !== -1) this.#candidates.splice(i, 1);
    if (this.#peer === peer) this.#peer = undefined;
    peer.destroy();
  }

  /**
   * The attach loop: takes a peer in the background, so `'open'` fires when the reader attaches even if nothing
   * is written; before a socket host's session starts, until it has a candidate that is still connected. A
   * failure other than the sender closing destroys it with that error.
   */
  #attach(): void {
    if (this.#isClosed() || this.#acquiring !== undefined) return;
    if (this.#retrying() ? this.#candidates.some(isLive) : this.#peer !== undefined) return;
    this.#startTake().catch((err: unknown) => {
      if (!this.#isClosed()) this.destroy(err instanceof Error ? err : peerGone(err, this.#pipe.path));
    });
  }

  /**
   * When the openTimeout fires before the session started (after `'open'`, or still `'waiting'`): whether
   * the reader counts as there, which is a candidate that is still connected, or a fresh connection still in its probe
   * watch (it is checked once the watch is over). If so, the deadline check keeps watching: see #checkDeadline.
   */
  #readerPresent(): boolean {
    if (!this.#retrying() || !(this.#candidates.some(isLive) || this.#watchDefers())) return false;
    this.#deadlinePassed = true;
    return true;
  }

  /**
   * Whether the probe watch in progress (#watched) may put ETIMEDOUT off. The first time a watch does, it counts;
   * after MAX_DEFERRING_WATCHES counted since a live candidate was last seen, a new one may not. One watch counts once
   * however many times this is asked during it (at the deadline, when a fallback ends, when another check runs): only
   * a different #watched, which only the next connection taken brings, counts again.
   */
  #watchDefers(): boolean {
    const watch = this.#watched;
    if (watch === undefined) return false;
    if (watch === this.#deferringWatch) return true;
    if (this.#deferrals >= MAX_DEFERRING_WATCHES) return false;
    this.#deferrals++;
    this.#deferringWatch = watch;
    return true;
  }

  /**
   * Once the openTimeout has passed with a candidate still connected, the sender fails `ETIMEDOUT` as soon as no
   * such candidate is left before the session starts (one that ended its side does not count). Not while a first
   * byte is under way, nor while a fresh connection is in its probe watch: their outcome is checked first, and
   * this runs again after it. But at most MAX_DEFERRING_WATCHES watches put it off until a live candidate is seen again
   * (see #watchDefers): enough for every connection the host already holds, while a stream of probes, one in its
   * watch whenever this runs, cannot put ETIMEDOUT off for good. While the attach loop is taking a connection, it
   * decides one turn later (`mayWait`): a connection that has already arrived is handed out within the turn, and its
   * watch has begun by then.
   */
  #checkDeadline(mayWait = true): void {
    if (!this.#deadlinePassed || !this.#retrying() || this.#isClosed()) return;
    if (this.#heading !== undefined) return;
    if (this.#candidates.some(isLive)) return;
    if (this.#watchDefers()) return;
    if (this.#watched === undefined && mayWait && this.#acquiring !== undefined) {
      setImmediate(() => this.#checkDeadline(false));
      return;
    }
    debug('sender %s: the reader left after the openTimeout had passed', this.#pipe.path);
    this.#core.timeOut();
  }

  /** Socket host before the session committed: the peer may be a probe, to be dropped and replaced. */
  #retrying(): boolean {
    return !this.#committed && this.#core.transport.retriesProbes;
  }

  /**
   * The session is established: on a socket host, the head write went through, and the host stops accepting
   * connections; elsewhere, the first write did.
   */
  #commit(peer: Duplex): void {
    if (this.#committed) return;
    this.#committed = true;
    this.#peer = peer;
    // the session is on `peer`; any other candidate is closed
    for (const other of this.#candidates.splice(0)) if (other !== peer) other.destroy();
    this.#core.transport.commit();
    // a fallback that took the first byte was the reader: open now; the openTimeout ends here
    this.#core.markOpen();
    this.#core.endTimeout();
    debug('sender %s: committed', this.#pipe.path);
  }

  #goneError(): NamedPipeError {
    const err = this.#gone?.err;
    return err === undefined ? peerClosed(this.#pipe.path, 'write') : peerGone(err, this.#pipe.path);
  }

  #throwIfClosed(): void {
    if (this.#isClosed()) throw destroyedError(this.#pipe.path);
  }

  /** A method, not `this.#core.state === 'closed'` inline: TypeScript would keep the narrowing from before an await. */
  #isClosed(): boolean {
    return this.#core.state === 'closed';
  }
}
