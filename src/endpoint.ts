import type { EventEmitter } from 'node:events';
import type { Readable, Writable } from 'node:stream';
import { debug } from './debug';
import { NamedPipeError, abortError, timeoutError } from './errors';
import { createTransport, defaultTransport, type TransportKind } from './transport/index';
import type { CreateMode, Direction, Transport } from './transport/types';
import { checkMode, checkPath, invalid } from './validate';

export type { CreateMode } from './transport/types';

/** `idle` → `connect()` → `connecting` → pipe ready → `waiting` → peer attached → `open`; any → `closed` (final). */
export type State = 'idle' | 'connecting' | 'waiting' | 'open' | 'closed';

/**
 * What an endpoint needs to know about its pipe: the `NamedPipe` it is made for (typed so in Sender and Receiver). It
 * is checked by shape at runtime, so an object with a valid `path` and `mode` works from JavaScript too.
 */
export interface PipeLike {
  readonly path: string;
  readonly mode: number;
}

export interface EndpointOptions {
  /** `true`: create the pipe (fail if the path exists). `false`: join an existing one. `'auto'`: create, or join. */
  create?: CreateMode;
  /**
   * Milliseconds from `connect()` until the other side attaches (`'open'`); then the endpoint fails `ETIMEDOUT`. For a
   * FIFO receiver, and a receiver hosting a named pipe or socket, that is the first byte (or a FIFO's end-of-stream). A
   * sender hosting a named pipe or socket counts until its first byte went through; at the deadline, a connection that
   * is still there counts as the reader (no error, unless it leaves before that byte: then `ETIMEDOUT` at once). At
   * most 2147483647. No default.
   */
  openTimeout?: number;
  /** Aborts connecting, waiting and the transfer (`ABORT_ERR`). */
  signal?: AbortSignal;
  highWaterMark?: number;
  /** Default: `'socket'` on Windows (named pipes), `'fifo'` elsewhere. `'socket'` on Unix: a Unix-domain socket. */
  transport?: 'fifo' | 'socket';
}

/** For an endpoint, what tells its `connect()` which endpoints to wait for (see waitForPredecessor). */
const predecessors = new WeakMap<object, () => Promise<void> | undefined>();

/**
 * Makes `endpoint`'s `connect()` call `closing()` and, before it creates or joins the pipe, wait until
 * the promise it returns resolves: the `'close'` of the endpoints of its pipe that are destroyed but have not closed at
 * that moment, which may still be undoing what they made; undefined if there are none. Asked when `connect()`
 * runs, not before: an endpoint destroyed between the two is waited for too. The wait counts against the new
 * endpoint's openTimeout, and its signal or a destroy ends it.
 */
export function waitForPredecessor(endpoint: Writable | Readable, closing: () => Promise<void> | undefined): void {
  predecessors.set(endpoint, closing);
}

/** Resolves with `p`, or rejects once `signal` aborts (with its reason). */
function unlessAborted(p: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason as Error);
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason as Error);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err as Error);
      },
    );
  });
}

/** setTimeout()'s limit: a longer delay would fire after 1 ms (with a TimeoutOverflowWarning). */
const MAX_TIMEOUT = 2 ** 31 - 1;

/** Validates the pipe an endpoint is made for (TypeError) and returns it. */
export function checkPipe(pipe: unknown): PipeLike {
  if (typeof pipe !== 'object' || pipe === null) throw invalid('The pipe', 'an object with a path and a mode', pipe);
  const { path, mode } = pipe as Partial<PipeLike>;
  checkPath("The pipe's path", path);
  checkMode("The pipe's mode", mode);
  return pipe as PipeLike;
}

/**
 * Validates endpoint options at construction: a TypeError for a bad value, unknown keys ignored. `highWaterMark`
 * is left to the stream constructor, which validates it. Returns a copy, so later changes to `opts` have no effect.
 */
export function checkOptions(opts: unknown): EndpointOptions {
  if (opts === undefined || opts === null) return {};
  if (typeof opts !== 'object') throw invalid('The options', 'an object', opts);
  const { create, openTimeout, signal, highWaterMark, transport } = opts as Record<string, unknown>;
  if (create !== undefined && create !== true && create !== false && create !== 'auto') {
    throw invalid("The option 'create'", "true, false or 'auto'", create);
  }
  if (openTimeout !== undefined && !(typeof openTimeout === 'number' && openTimeout > 0 && openTimeout <= MAX_TIMEOUT)) {
    throw invalid("The option 'openTimeout'", `a number of milliseconds greater than 0 and at most ${MAX_TIMEOUT}`, openTimeout);
  }
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw invalid("The option 'signal'", 'an AbortSignal', signal);
  if (transport !== undefined && transport !== 'fifo' && transport !== 'socket') {
    throw invalid("The option 'transport'", "'fifo' or 'socket'", transport);
  }
  return { create, openTimeout, signal, highWaterMark, transport } as EndpointOptions;
}

/** The error for using an endpoint that is closed (or closing). */
export function destroyedError(path: string): NamedPipeError {
  return new NamedPipeError(`${path}: the endpoint was destroyed`, { code: 'ERR_STREAM_DESTROYED', path });
}

/**
 * A sticky event: `fire()` emits `event` now and remembers it. A listener added later, while `isActive()`,
 * is called once on the next tick, with no arguments (v2 emitted none) — also through `once()` and `events.once()`.
 * Listeners present at `fire()` are not called again; one removed before that tick, or added in the same tick as the
 * endpoint closes (`isActive()` is checked again then), is not called.
 */
export function makeSticky(emitter: EventEmitter, event: string, isActive: () => boolean): { fire(): void } {
  let fired = false;
  emitter.on('newListener', (name: string | symbol, listener: (...args: unknown[]) => unknown) => {
    if (name !== event || !fired || !isActive()) return;
    // 'newListener' is emitted before the listener is added (and with the user's function, not a once() wrapper):
    // look it up once it is in place.
    process.nextTick(() => {
      if (!isActive()) return;
      const raw = emitter
        .rawListeners(event)
        .find((l) => l === listener || (l as { listener?: unknown }).listener === listener);
      // A once() wrapper removes itself when called; a plain listener stays registered.
      if (raw !== undefined) (raw as (...args: unknown[]) => unknown).call(emitter);
    });
  });
  return {
    fire(): void {
      // set first: a listener that one of the current listeners adds is replayed, as the emit below skips it
      fired = true;
      emitter.emit(event);
    },
  };
}

/**
 * Runs `fn`, which calls user code (listeners, write callbacks), from inside the endpoint's promise chains. Something
 * it throws escapes as an uncaught exception, as from any event callback, instead of derailing the chain (a throwing
 * 'connected' listener must not make connect() reject, nor a throwing 'open' listener become the stream's error).
 */
export function callUser(fn: () => void): void {
  try {
    fn();
  } catch (err) {
    process.nextTick(() => {
      throw err;
    });
  }
}

let warnedStreamOptions = false;

/** v2's getWritableStream(opts)/getReadableStream(opts) took stream options; v3 ignores them. Warns once per process. */
export function warnIgnoredStreamOptions(message: string): void {
  if (warnedStreamOptions) return;
  warnedStreamOptions = true;
  process.emitWarning(message, 'DeprecationWarning', 'NAMED_PIPES_DEP0001');
}

interface Deferred {
  readonly promise: Promise<void>;
  resolve(): void;
  reject(err: unknown): void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Awaited only by whoever needs it; a rejection nobody waits for is not an unhandled one.
  promise.catch(() => {});
  return { promise, resolve, reject };
}

/**
 * What a Sender and a Receiver share: the state machine, the transport, the idempotent `connect()`, `openTimeout`, the
 * caller's `signal` and the sticky events (the legacy one and `'open'`). The owner stream calls `markOpen()` when its
 * peer attaches and `close()` from its `_destroy()`.
 *
 * Failures: while `connect()` is pending, a destroy, the signal, the openTimeout or a transport error reject it
 * (`ERR_STREAM_DESTROYED`, `ABORT_ERR`, `ETIMEDOUT`, the transport's error) and destroy the owner without an `'error'`;
 * the first three at once, also while the transport is still creating the pipe.
 * Once `connect()` has resolved, the signal and the openTimeout destroy the owner with the error (`'error'`, `'close'`).
 * The signal is observed from `connect()` on: one that aborts earlier makes `connect()` reject `ABORT_ERR`.
 */
export class EndpointCore {
  readonly transport: Transport;
  /** Which transport: what the endpoint can observe about its peer depends on it (a FIFO reader cannot see a writer). */
  readonly kind: TransportKind;
  /** Aborted when the endpoint closes; every transport operation gets it. */
  readonly signal: AbortSignal;
  state: State = 'idle';

  readonly #owner: Writable | Readable;
  readonly #path: string;
  readonly #label: string;
  readonly #openTimeout: number | undefined;
  readonly #userSignal: AbortSignal | undefined;
  readonly #closed = new AbortController();
  /** The legacy event (`'connected'`/`'connect'`): sticky while connected. */
  readonly #sticky: { fire(): void };
  /** `'open'`: sticky while open. A joining socket endpoint is open before `await connect()` continues. */
  readonly #open: { fire(): void };
  readonly #connected = deferred();
  /** The owner's answer when its openTimeout fires once connected; see the constructor. */
  readonly #readerPresent: (() => boolean) | undefined;
  #connectResolved = false;
  #timer: NodeJS.Timeout | undefined;
  /** Why the endpoint closes: what a pending `connect()` rejects with. */
  #failure: NamedPipeError | undefined;

  /**
   * `readerPresent`: asked when the openTimeout fires after `connect()` resolved (a socket host's Sender,
   * whose timer runs on after `'open'` through `markOpen(true)`, and whose connection may still be in its probe watch
   * in `'waiting'`): true means the peer is there after all, and the timeout ends without an error. `makeRoom`: the
   * transport's `makeRoom`.
   */
  constructor(
    owner: Writable | Readable,
    pipe: PipeLike,
    opts: EndpointOptions | undefined,
    direction: Direction,
    legacyEvent: 'connected' | 'connect',
    defaultCreate: CreateMode,
    readerPresent?: () => boolean,
    makeRoom?: () => boolean,
  ) {
    const { path, mode } = checkPipe(pipe);
    const o = checkOptions(opts);
    this.#owner = owner;
    this.#path = path;
    this.#label = `${direction === 'send' ? 'sender' : 'receiver'} ${path}`;
    this.#openTimeout = o.openTimeout;
    this.#userSignal = o.signal;
    this.#readerPresent = readerPresent;
    this.signal = this.#closed.signal;
    this.kind = o.transport ?? defaultTransport();
    this.transport = createTransport(this.kind, {
      path,
      mode,
      direction,
      create: o.create ?? defaultCreate,
      makeRoom,
    });
    this.#sticky = makeSticky(owner, legacyEvent, () => this.isConnected());
    this.#open = makeSticky(owner, 'open', () => this.state === 'open');
  }

  /** The owner keeps this promise and starts looking for its peer in `ready`. */
  connect<T>(ready: () => T): Promise<T> {
    return this.#prepare().then(() => {
      // The legacy event sees 'waiting', but its listeners or their microtasks can still abort connect().
      if (this.#isClosed()) throw this.#failure ?? destroyedError(this.#path);
      this.#connectResolved = true;
      this.#connected.resolve();
      return ready();
    });
  }

  /** Resolves when `connect()` has resolved; rejects when the endpoint closes first. */
  whenConnected(): Promise<void> {
    return this.#connected.promise;
  }

  /**
   * The peer attached: state `open`, `'open'` (sticky). Once; not after close. The openTimeout ends here, unless
   * `untilCommit` (a socket host's Sender, whose peer can still turn out to be a probe that left): then it runs on
   * until `endTimeout()`, and if it fires first, `readerPresent` decides.
   */
  markOpen(untilCommit = false): void {
    if (this.state !== 'waiting') return;
    this.state = 'open';
    if (!untilCommit) this.#clearTimer();
    debug('%s: open (the peer attached)', this.#label);
    callUser(() => this.#open.fire());
  }

  /** The session started: an openTimeout still running after `'open'` ends. */
  endTimeout(): void {
    this.#clearTimer();
  }

  /** The openTimeout's deadline has passed and the peer that was there then has left: fail `ETIMEDOUT` now. */
  timeOut(): void {
    this.#clearTimer();
    this.#fail(timeoutError(this.#path, this.#openTimeout ?? 0));
  }

  isConnected(): boolean {
    return this.state === 'waiting' || this.state === 'open';
  }

  /**
   * Why the endpoint closed (or is closing): the error `connect()` rejected with, `ETIMEDOUT`, `ABORT_ERR`, or
   * `ERR_STREAM_DESTROYED` for a `destroy()`. Undefined until then.
   */
  get reason(): NamedPipeError | undefined {
    return this.#failure;
  }

  /**
   * Synchronous, idempotent, never throws: aborts everything pending, clears the timer, releases the transport (which
   * removes a pipe it created). Called by the owner's `_destroy()`.
   */
  close(): void {
    if (this.#isClosed()) return;
    debug('%s: close (was %s)', this.#label, this.state);
    this.#failure ??= destroyedError(this.#path);
    this.state = 'closed';
    this.#clearTimer();
    this.#userSignal?.removeEventListener('abort', this.#onAbort);
    this.#connected.reject(this.#failure);
    this.#closed.abort(this.#failure);
    this.transport.release();
  }

  /**
   * Calls `done` once the transport has settled: at once if nothing of it is in flight, else as soon as what was
   * in flight has finished and released what it made meanwhile (a FIFO from an mkfifo that was still running). The
   * owner's `_destroy()` calls back through this, so its `'close'`, and with it `finished()`, `pipeline()` and
   * `pipe.destroy()`, means the endpoint has left nothing behind (but the two ends of a FIFO it removed before its peer
   * came, held open a moment longer for a peer on its way; see releaseOwned). `close()` itself stays synchronous.
   */
  afterSettled(done: () => void): void {
    const settling = this.transport.settled();
    if (settling === undefined) done();
    else void settling.then(() => callUser(done));
  }

  async #prepare(): Promise<void> {
    try {
      if (this.#isClosed()) throw this.#failure ?? destroyedError(this.#path);
      const signal = this.#userSignal;
      if (signal?.aborted) throw abortError(signal.reason);
      signal?.addEventListener('abort', this.#onAbort, { once: true });
      this.state = 'connecting';
      debug('%s: connecting', this.#label);
      const ms = this.#openTimeout;
      if (ms !== undefined) this.#timer = setTimeout(() => this.#timedOut(ms), ms);
      const predecessor = predecessors.get(this.#owner)?.();
      predecessors.delete(this.#owner);
      if (predecessor !== undefined) {
        debug('%s: waiting for the endpoints of its pipe that are still closing', this.#label);
        await unlessAborted(predecessor, this.signal);
      }
      // a destroy, the signal or the openTimeout rejects at once, though what prepare() runs (an mkfifo) may go
      // on for a while: it settles in the background, and the owner's 'close' waits for it (afterSettled)
      await unlessAborted(this.transport.prepare(this.signal), this.signal);
      // a destroy can land between prepare() settling and this continuation
      if (this.#isClosed()) throw this.#failure ?? destroyedError(this.#path);
      this.state = 'waiting';
      debug('%s: waiting for the peer', this.#label);
      callUser(() => this.#sticky.fire());
    } catch (err) {
      const out = this.#failure ?? err;
      // kept as the reason: what operations still pending on the owner fail with (no 'error' event)
      if (this.#failure === undefined && out instanceof NamedPipeError) this.#failure = out;
      debug('%s: connect failed: %o', this.#label, out);
      this.#owner.destroy();
      throw out;
    }
  }

  #timedOut(ms: number): void {
    this.#timer = undefined;
    // once connect() has resolved, a timeout ends without an error if the peer is there after all (a socket
    // host's Sender: after 'open', or in 'waiting' with a connection still in its probe watch)
    if ((this.state === 'open' || this.state === 'waiting') && this.#readerPresent?.() === true) {
      debug('%s: openTimeout: the peer is connected, so the timeout ends', this.#label);
      return;
    }
    this.#fail(timeoutError(this.#path, ms));
  }

  readonly #onAbort = (): void => {
    this.#fail(abortError(this.#userSignal?.reason));
  };

  #fail(err: NamedPipeError): void {
    if (this.#isClosed()) return;
    debug('%s: %s', this.#label, err.message);
    this.#failure = err;
    // Only the stream reports errors after connect() resolves. Until then the promise reports #failure.
    if (this.#connectResolved) this.#owner.destroy(err);
    else this.#owner.destroy();
  }

  #clearTimer(): void {
    if (this.#timer === undefined) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** A method, not `this.state === 'closed'` inline: TypeScript would keep the narrowing from before an await. */
  #isClosed(): boolean {
    return this.state === 'closed';
  }
}
