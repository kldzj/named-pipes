import { checkOptions, type EndpointOptions } from './endpoint';
import { invalid } from './validate';
import type { NamedPipe } from './pipe';
import { Receiver } from './receiver';
import { Sender } from './sender';

type Kind = 'fifo' | 'socket';

/** `opts` with `transport` set to `kind`; a different explicit transport is a TypeError naming `alias`. */
function forced(alias: string, kind: Kind, opts: EndpointOptions | undefined): EndpointOptions {
  const o = checkOptions(opts);
  if (o.transport !== undefined && o.transport !== kind) {
    throw invalid(`The option 'transport' of ${alias}`, `'${kind}' (or left out)`, o.transport);
  }
  return { ...o, transport: kind };
}

/**
 * v2's FIFO sender: a `Sender` on the `'fifo'` transport.
 * @deprecated Use `pipe.createSender({ transport: 'fifo' })`, or just `pipe.createSender()` (FIFOs are the default
 * on Unix).
 */
export class FIFOSender extends Sender {
  constructor(pipe: NamedPipe, opts?: EndpointOptions) {
    super(pipe, forced('FIFOSender', 'fifo', opts));
  }
}

/**
 * v2's FIFO receiver: a `Receiver` on the `'fifo'` transport.
 * @deprecated Use `pipe.createReceiver({ transport: 'fifo' })`, or just `pipe.createReceiver()` (FIFOs are the
 * default on Unix).
 */
export class FIFOReceiver extends Receiver {
  constructor(pipe: NamedPipe, opts?: EndpointOptions) {
    super(pipe, forced('FIFOReceiver', 'fifo', opts));
  }
}

/**
 * v2's socket sender: a `Sender` on the `'socket'` transport (a named pipe on Windows, a Unix-domain socket elsewhere).
 * @deprecated Use `pipe.createSender({ transport: 'socket' })`, or just `pipe.createSender()` on Windows.
 */
export class SocketSender extends Sender {
  constructor(pipe: NamedPipe, opts?: EndpointOptions) {
    super(pipe, forced('SocketSender', 'socket', opts));
  }
}

/**
 * v2's socket receiver: a `Receiver` on the `'socket'` transport (a named pipe on Windows, a Unix-domain socket
 * elsewhere).
 * @deprecated Use `pipe.createReceiver({ transport: 'socket' })`, or just `pipe.createReceiver()` on Windows.
 */
export class SocketReceiver extends Receiver {
  constructor(pipe: NamedPipe, opts?: EndpointOptions) {
    super(pipe, forced('SocketReceiver', 'socket', opts));
  }
}
