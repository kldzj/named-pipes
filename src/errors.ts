export interface NamedPipeErrorOptions {
  code: string;
  path?: string;
  syscall?: string;
  cause?: unknown;
}

/** Every error this library produces. `code` is a Node errno name or an `ERR_*` code. */
export class NamedPipeError extends Error {
  readonly code: string;
  readonly path?: string;
  readonly syscall?: string;

  constructor(message: string, opts: NamedPipeErrorOptions) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = opts.code === 'ABORT_ERR' ? 'AbortError' : 'NamedPipeError';
    this.code = opts.code;
    if (opts.path !== undefined) this.path = opts.path;
    if (opts.syscall !== undefined) this.syscall = opts.syscall;
  }
}

/** Wraps any thrown value. Non-error values (strings, undefined, ...) become `ERR_UNKNOWN`. */
export function fromErrno(err: unknown, path: string): NamedPipeError {
  if (typeof err !== 'object' || err === null) {
    return new NamedPipeError(`error ERR_UNKNOWN ${path}: ${String(err)}`, { code: 'ERR_UNKNOWN', path, cause: err });
  }
  return fromErrnoObject(err as NodeJS.ErrnoException, path);
}

function fromErrnoObject(err: NodeJS.ErrnoException, path: string): NamedPipeError {
  const code = typeof err.code === 'string' ? err.code : 'ERR_UNKNOWN';
  const syscall = err.syscall;
  return new NamedPipeError(`${syscall ?? 'error'} ${code} ${path}`, { code, path, syscall, cause: err });
}

/**
 * Codes that mean the other side went away. ECANCELED: a write still pending when its connection failed (a reset seen
 * on the read side) is cancelled as the socket closes.
 */
const PEER_GONE = new Set(['EPIPE', 'EOF', 'ECONNRESET', 'ECANCELED', 'ERR_STREAM_WRITE_AFTER_END', 'ERR_STREAM_DESTROYED']);

/** Maps "the other side went away" socket errors to `EPIPE`; anything else goes through `fromErrno`. */
export function peerGone(err: unknown, path: string): NamedPipeError {
  if (typeof err !== 'object' || err === null) return fromErrno(err, path);
  const e = err as NodeJS.ErrnoException;
  if (typeof e.code === 'string' && PEER_GONE.has(e.code)) {
    return new NamedPipeError(`${e.syscall ?? 'write'} EPIPE ${path}: the other end closed the pipe`, {
      code: 'EPIPE',
      path,
      syscall: e.syscall,
      cause: err,
    });
  }
  return fromErrnoObject(e, path);
}

/** The other end went away without an error of its own (no EOF before it closed, or a write after it left): `EPIPE`. */
export function peerClosed(path: string, syscall: string): NamedPipeError {
  return new NamedPipeError(`${syscall} EPIPE ${path}: the other end closed the pipe`, { code: 'EPIPE', path, syscall });
}

export function abortError(reason: unknown): NamedPipeError {
  return new NamedPipeError('The operation was aborted', { code: 'ABORT_ERR', cause: reason });
}

export function timeoutError(path: string, ms: number): NamedPipeError {
  return new NamedPipeError(`Timed out after ${ms} ms waiting for ${path}`, { code: 'ETIMEDOUT', path });
}
