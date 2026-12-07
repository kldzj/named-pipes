import type { Duplex } from 'node:stream';

/** Which way data flows, seen from this endpoint: a Sender sends, a Receiver receives. */
export type Direction = 'send' | 'receive';

/** How a Unix-socket join reaches the socket it checked (see TransportOptions.joinBy). */
export type JoinBy = 'pin' | 'link' | 'path';

/** `true`: host (create the pipe; fail if the path exists). `false`: join an existing pipe. `'auto'`: host, or join if it exists. */
export type CreateMode = boolean | 'auto';

export interface TransportOptions {
  /** FIFO path, Unix-socket path or Windows pipe name. */
  path: string;
  /** Permission bits for a pipe this endpoint creates. */
  mode: number;
  direction: Direction;
  create: CreateMode;
  /**
   * FIFO receiver only: hold an extra write fd on the FIFO until `commit()`, so a reader never sees EOF before a
   * writer has delivered its first byte (BSD/macOS report EOF to a reader that has no writer yet).
   */
  eofGuard?: boolean;
  /**
   * FIFO only: find the other end leaving by probing the fd (a receiver: end-of-stream; a sender: its reader gone), for
   * kernels whose kqueue does not report it (macOS, the default there). Internal; tests force it elsewhere.
   */
  probeOtherEnd?: boolean;
  /**
   * Unix-socket join: how it reaches the socket the trust check saw. `'pin'` (the default on Linux): through an O_PATH
   * fd on it, else as `'link'`. `'link'` (the default on macOS): through a hard link to it in a private directory, where
   * the socket's directory allows that, else as `'path'`. `'path'` (the default elsewhere): by its path, checked again
   * after the connect. Internal; tests pick each.
   */
  joinBy?: JoinBy;
  /**
   * Socket host: called when a connection arrives while the host already holds as many connections before its
   * session as it may. The endpoint closes the oldest connection it was handed that has ended its side, if it has one
   * it can spare, and returns whether it did; otherwise the transport closes one of its own queued connections that
   * ended, or else the new one.
   */
  makeRoom?: () => boolean;
}

/**
 * The plumbing below one Sender/Receiver session. The endpoint calls `prepare()` once, then `nextPeer()` until a
 * peer commits (only a socket host ever needs more than one), `commit()` once the session is established, and
 * `release()` when it is done, at any time, as often as it likes.
 */
export interface Transport {
  /**
   * True only for a socket host: a peer from `nextPeer()` may be a probe (something that connects and leaves without
   * committing), after which the endpoint asks for the next one. A FIFO has exactly one peer.
   */
  readonly retriesProbes: boolean;
  /** Makes the pipe ready for the other side to open (`connect()` resolves after this). Never waits for the peer. */
  prepare(signal: AbortSignal): Promise<void>;
  /**
   * Resolves with the next candidate peer, a stream that from then on belongs to the caller (`release()` leaves it
   * alone). It may start reading at once, so attach listeners right after the `await`, before yielding to the event
   * loop. A FIFO has exactly one peer: a second call rejects `ERR_STREAM_DESTROYED`.
   */
  nextPeer(signal: AbortSignal): Promise<Duplex>;
  /** The session is established: stop accepting further peers and drop the eofGuard. */
  commit(): void;
  /**
   * Synchronous, idempotent, never throws. Aborts whatever is pending, closes everything not yet handed out and, for
   * a host, removes the pipe it created.
   */
  release(): void;
  /**
   * Undefined when no operation of this transport is in flight. Otherwise a promise that resolves (never rejects) once
   * every operation in flight has finished, and so, after a `release()`, once each has also released what it acquired
   * too late to be released at once (a FIFO from an mkfifo that was still running, an fd from an open). The endpoint
   * emits `'close'` only after that, so a closed endpoint has left nothing behind. (The ends of a FIFO removed before
   * its peer came stay open a moment longer, for a peer on its way, but the path is free and nothing waits for them.)
   */
  settled(): Promise<void> | undefined;
}
