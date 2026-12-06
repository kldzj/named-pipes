import { NamedPipeError } from '../errors';
import { FifoTransport } from './fifo';
import { SocketTransport } from './socket';
import type { Transport, TransportOptions } from './types';

export type { CreateMode, Direction, Transport, TransportOptions } from './types';

export type TransportKind = 'fifo' | 'socket';

/**
 * `NAMED_PIPES_EOF_GUARD`: `'1'` forces the FIFO receiver's eofGuard on, `'0'` off; anything else, or unset,
 * leaves the platform default (on everywhere but Linux and Android). An escape hatch where the default is wrong
 * for a system, and the way tests force the guard on Linux. Read when a transport is made, so it applies to endpoints
 * constructed after.
 */
function eofGuardFromEnv(): boolean | undefined {
  const value = process.env.NAMED_PIPES_EOF_GUARD;
  if (value === '1') return true;
  if (value === '0') return false;
  return undefined;
}

/**
 * The transport for `kind`. FIFOs on Windows are refused later, by prepare() (`ERR_UNSUPPORTED_PLATFORM`). An explicit
 * `opts.eofGuard` wins over `NAMED_PIPES_EOF_GUARD`.
 */
export function createTransport(kind: TransportKind, opts: TransportOptions): Transport {
  switch (kind) {
    case 'fifo':
      return new FifoTransport({ ...opts, eofGuard: opts.eofGuard ?? eofGuardFromEnv() });
    case 'socket':
      return new SocketTransport(opts);
    default:
      // only reachable from untyped callers
      throw new NamedPipeError(`unknown transport ${String(kind)}; expected 'fifo' or 'socket'`, {
        code: 'ERR_INVALID_ARG_VALUE',
      });
  }
}

/** Windows has no FIFOs: named pipes there are sockets. Everywhere else, a FIFO. */
export function defaultTransport(): TransportKind {
  return process.platform === 'win32' ? 'socket' : 'fifo';
}
