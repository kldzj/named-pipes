import { Readable, type Duplex } from 'node:stream';
import { debug } from './debug';
import { EndpointCore, warnIgnoredStreamOptions, type EndpointOptions, type State } from './endpoint';
import { peerClosed, peerGone } from './errors';
import type { NamedPipe } from './pipe';

/**
 * The reading end of a named pipe, as a standard `Readable`: `await receiver.connect()`, then read it (`for await`,
 * `pipeline(receiver, sink)`, `on('data')`). Data that arrives before anyone reads is kept: the receiver buffers up to
 * `highWaterMark`, then stops reading and the pipe itself holds the writer back, so nothing is lost. The writer closing
 * gives `'end'`, then `'close'`. Errors surface once, as the stream's `'error'` (then `'close'`).
 *
 * Events besides the stream's own: `'connect'` when `connect()` resolves (sticky: a listener added later is still
 * called, on the next tick) and `'open'` when the writer is first seen, before any data or EOF is delivered: a FIFO
 * reader sees its writer only by its first byte (or its EOF), a socket host by the first byte (a connection that leaves
 * before sending anything was a probe), a joining socket when it connects (already before `connect()` resolves to the
 * caller). `'open'` is sticky too, while the state is `open`.
 */
export class Receiver extends Readable {
  readonly #pipe: NamedPipe;
  readonly #core: EndpointCore;
  #connecting: Promise<this> | undefined;
  /** The peer read from; on a socket host before the session commits, the current candidate (maybe a probe). */
  #peer: Duplex | undefined;
  /** A `nextPeer()` is in flight (never two at once). */
  #acquiring = false;
  /** The first byte arrived (or the EOF of a peer that cannot be a probe): the session is established. */
  #committed = false;
  /** The peer's EOF has been pushed: the stream ends once it is read; the peer can no longer fail it. */
  #eof = false;

  constructor(pipe: NamedPipe, opts?: EndpointOptions) {
    // bytes, no default encoding (setEncoding() is the caller's choice)
    super({ highWaterMark: opts?.highWaterMark, emitClose: true, autoDestroy: true });
    this.#core = new EndpointCore(this, pipe, opts, 'receive', 'connect', false);
    this.#pipe = pipe;
  }

  /**
   * Creates (or joins) the pipe. Resolves with this receiver once a writer can open it, without waiting for one; the
   * same promise on every call. Rejects `ENOENT`, `EEXIST`, `ABORT_ERR`, `ETIMEDOUT`, `ERR_STREAM_DESTROYED`, ..., and
   * then the receiver is destroyed without an `'error'` event.
   */
  connect(): Promise<this> {
    this.#connecting ??= this.#core.connect().then(() => {
      // from now on the peer is read, even before anyone reads the receiver: early data is buffered, not lost
      this.#attach();
      return this;
    });
    return this.#connecting;
  }

  /** True from `connect()` resolving until the receiver closes (state `waiting` or `open`). */
  isConnected(): boolean {
    return this.#core.isConnected();
  }

  get state(): State {
    return this.#core.state;
  }

  getPipe(): NamedPipe {
    return this.#pipe;
  }

  /** v2 compatibility: the receiver is the stream. Options are ignored (one DeprecationWarning per process). */
  getReadableStream(opts?: unknown): this {
    if (opts !== undefined) {
      warnIgnoredStreamOptions('getReadableStream() options are ignored in v3; the Receiver is the stream');
    }
    return this;
  }

  /** The consumer wants more: a peer held back because this stream was full may go on. */
  override _read(): void {
    const peer = this.#peer;
    if (peer !== undefined && peer.isPaused()) peer.resume();
  }

  override _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    this.#core.close();
    const peer = this.#peer;
    this.#peer = undefined;
    peer?.destroy();
    this.#core.afterSettled(() => cb(err));
  }

  /** Takes the next peer in the background. A failure other than the receiver closing destroys it with that error. */
  #attach(): void {
    if (this.#acquiring || this.#peer !== undefined || this.#core.state === 'closed') return;
    this.#acquiring = true;
    this.#take().catch((err: unknown) => {
      if (this.#core.state !== 'closed') this.destroy(err instanceof Error ? err : peerGone(err, this.#pipe.path));
    });
  }

  async #take(): Promise<void> {
    let peer: Duplex;
    try {
      peer = await this.#core.transport.nextPeer(this.#core.signal);
    } finally {
      this.#acquiring = false;
    }
    // listeners at once, before anything can yield to the event loop
    peer.on('data', (chunk: Buffer) => this.#onData(peer, chunk));
    peer.on('end', () => this.#onEnd(peer));
    peer.on('error', (err: unknown) => this.#onError(peer, err));
    peer.on('close', () => this.#onClose(peer));
    if (this.#core.state === 'closed') {
      // destroyed while nextPeer() was settling
      peer.destroy();
      return;
    }
    this.#peer = peer;
    // a connection this receiver made is the writer itself; a FIFO's read end and a host's connection (maybe a
    // probe) are not, until something arrives
    if (this.#core.kind === 'socket' && !this.#core.transport.retriesProbes) this.#core.markOpen();
    // Peers are handed out paused (transport contract): read now, into this stream's buffer until it is full.
    peer.resume();
  }

  #onData(peer: Duplex, chunk: Buffer): void {
    if (peer !== this.#peer) return;
    if (!this.#committed) {
      this.#commit();
      if (peer !== this.#peer) return; // an 'open' listener destroyed the receiver
    }
    // Full: stop reading; the kernel then holds the writer back until _read() asks for more.
    if (!this.push(chunk)) peer.pause();
  }

  #onEnd(peer: Duplex): void {
    if (peer !== this.#peer) return;
    if (this.#retrying()) return this.#dropProbe(peer, 'ended');
    this.#eof = true;
    if (!this.#committed) {
      // a writer that left without writing anything: an empty stream
      this.#commit();
      if (peer !== this.#peer) return;
    }
    this.push(null);
  }

  #onError(peer: Duplex, err: unknown): void {
    if (peer !== this.#peer) return;
    if (this.#eof) {
      // everything it sent is in this stream already
      debug('receiver %s: the writer failed after its EOF, ignored: %o', this.#pipe.path, err);
      return;
    }
    if (this.#retrying()) return this.#dropProbe(peer, `failed (${String(err)})`);
    // after the first byte, or the one peer a FIFO or a joined socket has: the stream fails ("the other end left"
    // becomes EPIPE, with the original as the cause)
    this.destroy(peerGone(err, this.#pipe.path));
  }

  #onClose(peer: Duplex): void {
    if (peer !== this.#peer || this.#eof) return;
    if (this.#retrying()) return this.#dropProbe(peer, 'closed');
    // closed without an EOF or an error of its own: the stream was cut short
    this.destroy(peerClosed(this.#pipe.path, 'read'));
  }

  /** Socket host before the session committed: the candidate left without sending a byte (a probe). Take the next. */
  #dropProbe(peer: Duplex, how: string): void {
    debug('receiver %s: a connection %s before sending anything (a probe); waiting for the next', this.#pipe.path, how);
    this.#peer = undefined;
    peer.destroy();
    this.#attach();
  }

  /** Socket host before the session committed: the peer may be a probe, to be dropped and replaced. */
  #retrying(): boolean {
    return !this.#committed && this.#core.transport.retriesProbes;
  }

  /**
   * The first byte (or the EOF of a peer that cannot be a probe): the session is established. The transport stops
   * accepting connections and drops the eofGuard; `'open'` is emitted before anything is delivered.
   */
  #commit(): void {
    this.#committed = true;
    this.#core.transport.commit();
    debug('receiver %s: committed', this.#pipe.path);
    this.#core.markOpen();
  }
}
