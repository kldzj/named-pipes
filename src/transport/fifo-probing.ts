import * as fs from 'node:fs';
import * as net from 'node:net';
import { Duplex, type DuplexOptions } from 'node:stream';
import { debug } from '../debug';
import { fromErrno } from '../errors';

/*
 * XNU (macOS) does not report the other end of a FIFO leaving through kqueue: a FIFO's EVFILT_READ fires only while
 * bytes are buffered, and its EVFILT_WRITE only while there is free space (filt_vnode_common, fifo_charcount and
 * fifo_freespace). A net.Socket on a FIFO there never sees end-of-stream, and one whose writes wait on a full FIFO is
 * never told that its reader left: the reader's close keeps the unread bytes, so no space ever frees up. Go stopped
 * using kqueue for FIFOs on darwin for this (golang/go#24164). The two classes below probe the fd itself instead, with
 * a non-blocking read() or a zero-byte write() that the kernel answers at once.
 */

/** Delays between probes that find nothing; activity starts over at the first, the last repeats. */
const PROBE_MS = [1, 2, 4, 8, 16, 32, 50] as const;
/** Bytes a probe passes on at most as one chunk, as many as a net.Socket reads at once. */
const PROBE_BYTES = 64 * 1024;
/**
 * After a read that found data, how long a probe keeps reading for more: a writer blocked in a large write() refills
 * the FIFO (8 KiB on macOS) as soon as a read has made room, and kqueue reports none of that until the write() returns.
 */
const REFILL_MS = 0.5;
/** How long one probe may keep the event loop while data keeps coming, before it lets other work run. */
const SLICE_MS = 4;
/**
 * Once data has come, probes stay at most this far apart: the next write() larger than the FIFO's free space waits
 * for one (see REFILL_MS), so this bounds how late its data can arrive.
 */
const DATA_PROBE_MAX_MS = 8;
const NOTHING = Buffer.alloc(0);

function delay(step: number): number {
  return PROBE_MS[Math.min(step, PROBE_MS.length - 1)];
}

/**
 * The read end of a FIFO where kqueue reports neither the last writer leaving nor all the data (macOS, see above).
 * Data comes through the net.Socket it wraps as usual, and a non-blocking read() on the fd while the socket is idle
 * finds what kqueue does not report:
 *
 * - The end-of-stream: read() returns 0 when nothing is buffered and no writer is left. Only once a byte has arrived,
 *   though: before any writer has opened the FIFO, read() returns 0 as well.
 * - Data from a writer blocked in a write larger than the FIFO holds: XNU posts the reader's event only once such a
 *   write returns, which it does only once the reader has made room. A probe that finds data keeps reading while the
 *   writer refills the FIFO, and the next probe follows at once.
 *
 * It reads only while the socket is flowing with nothing buffered, on the thread that runs the socket's reads, so bytes
 * it gets are the next ones in the stream and are passed on in order.
 */
export class ProbingFifoReader extends Duplex {
  readonly #fd: number;
  readonly #path: string;
  readonly #socket: net.Socket;
  readonly #buf = Buffer.allocUnsafe(PROBE_BYTES);
  /** Cancels the pending probe; undefined while none is pending. */
  #pending: (() => void) | undefined;
  #step = 0;
  /** Set by the first byte: from then on read() returning 0 means the writers have left. */
  #armed = false;
  /** Data arrived since the last probe was scheduled: the stream is busy, so the next tick only reschedules. */
  #busy = false;
  #ended = false;

  /** Takes over `fd`. If this throws, the caller still owns the fd and closes it. */
  constructor(fd: number, path: string) {
    // read-only, like the net.Socket it wraps; Node takes `writable: false`, @types/node does not list it
    const options: DuplexOptions & { writable: boolean } = { writable: false };
    super(options);
    this.#fd = fd;
    this.#path = path;
    const socket = new net.Socket({ fd, readable: true, writable: false });
    this.#socket = socket;
    socket.on('data', (chunk: Buffer) => {
      this.#armed = true;
      this.#busy = true;
      this.#step = 0;
      if (!this.push(chunk)) socket.pause();
      this.#schedule();
    });
    this.#schedule();
    // where kqueue does report it after all
    socket.on('end', () => this.#end());
    socket.on('error', (err: Error) => this.destroy(err));
    socket.on('close', () => {
      if (!this.#ended) this.destroy();
    });
  }

  override _read(): void {
    if (this.#socket.isPaused()) this.#socket.resume();
    this.#schedule();
  }

  override _destroy(err: Error | null, callback: (error?: Error | null) => void): void {
    this.#stop();
    this.#socket.destroy();
    callback(err);
  }

  /** The next probe: at once after one that found data (`now`), else after the current delay. */
  #schedule(now = false): void {
    if (this.#ended || this.destroyed || this.#pending !== undefined) return;
    if (now) {
      // Kept ref'd: an unref'd immediate does not stop the event loop from waiting in kevent for the next timer or
      // I/O, and while a writer is inside a write kqueue reports nothing, so data would stall until some timer fired.
      const immediate = setImmediate(() => this.#tick());
      this.#pending = () => clearImmediate(immediate);
    } else {
      // The socket keeps the process alive while it waits for data; the probe's timer adds nothing to that. An
      // unref'd timer still wakes the event loop when it is due.
      const ms = this.#armed ? Math.min(delay(this.#step), DATA_PROBE_MAX_MS) : delay(this.#step);
      const timer = setTimeout(() => this.#tick(), ms).unref();
      this.#pending = () => clearTimeout(timer);
    }
  }

  #stop(): void {
    this.#pending?.();
    this.#pending = undefined;
  }

  #tick(): void {
    this.#pending = undefined;
    // Checked before every read: a destroyed socket has closed the fd, whose number may already belong to another file.
    if (this.#ended || this.destroyed || this.#socket.destroyed) return;
    if (this.#busy) {
      this.#busy = false;
      this.#schedule();
      return;
    }
    // Paused for backpressure, or holding bytes not yet passed on: _read() schedules the next probe.
    if (this.#socket.readableFlowing !== true || this.#socket.readableLength > 0) return;
    const start = performance.now();
    // bytes read into #buf and not yet passed on; reading goes on until this time while data keeps coming
    let got = 0;
    let until = 0;
    for (;;) {
      // Again before each read: a listener of the data just passed on may have destroyed the stream, and its fd
      if (this.destroyed || this.#socket.destroyed) return;
      let n: number;
      try {
        n = fs.readSync(this.#fd, this.#buf, got, PROBE_BYTES - got, null);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EAGAIN' && code !== 'EWOULDBLOCK' && code !== 'EINTR') {
          if (got > 0) this.#pass(got);
          this.destroy(fromErrno(err, this.#path));
          return;
        }
        const now = performance.now();
        if (now < until && now - start < SLICE_MS) continue;
        break;
      }
      if (n === 0) {
        // no writer left: the end-of-stream, once data has come (before, no writer has come yet, or one that left
        // without writing, the same to this end)
        if (got > 0) this.#pass(got);
        if (!this.#armed) break;
        debug('%s: end-of-stream found by probing', this.#path);
        this.#end();
        return;
      }
      this.#armed = true;
      got += n;
      const now = performance.now();
      until = now + REFILL_MS;
      if (got === PROBE_BYTES || now - start >= SLICE_MS) {
        const more = this.#pass(got);
        got = 0;
        if (!more) return;
        if (now - start >= SLICE_MS) {
          this.#step = 0;
          this.#schedule(true);
          return;
        }
      }
    }
    if (got > 0 && !this.#pass(got)) return;
    if (until > 0) {
      // found data: look again at once
      this.#step = 0;
      this.#schedule(true);
    } else {
      this.#step++;
      this.#schedule();
    }
  }

  /** Passes on the first `n` bytes of #buf; false (and the socket paused) if the consumer wants no more for now. */
  #pass(n: number): boolean {
    // data came: once the consumer wants more, the next probe is the first of a new series
    this.#step = 0;
    if (this.push(Buffer.from(this.#buf.subarray(0, n)))) return true;
    this.#socket.pause();
    return false;
  }

  #end(): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#stop();
    this.push(null);
    // Everything was read: the socket's own end, or a probe that found the FIFO empty with no writer left.
    this.#socket.destroy();
  }
}

/**
 * The write end of a FIFO where kqueue never reports that the reader left (macOS, see above): a net.Socket that, while
 * its writes wait for room in the FIFO, writes zero bytes to the fd now and then. That moves no data and never blocks,
 * but fails with EPIPE once no reader is left, and the socket is then destroyed with that error, as if its own write
 * had failed. While nothing waits, nothing is probed: the next write finds out itself.
 */
export class ProbingFifoWriter extends net.Socket {
  readonly #fd: number;
  #timer: NodeJS.Timeout | undefined;
  #step = 0;

  /** Takes over `fd`. If this throws, the caller still owns the fd and closes it. */
  constructor(fd: number) {
    super({ fd, readable: false, writable: true });
    this.#fd = fd;
    this.once('close', () => this.#stop());
  }

  override _write(chunk: unknown, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    super._write(chunk, encoding, callback);
    this.#progress();
  }

  override _writev(
    chunks: Array<{ chunk: unknown; encoding: BufferEncoding }>,
    callback: (error?: Error | null) => void,
  ): void {
    super._writev!(chunks, callback);
    this.#progress();
  }

  /** A write was handed to the OS: probe soon if it has to wait. */
  #progress(): void {
    this.#step = 0;
    this.#schedule();
  }

  #schedule(): void {
    if (this.#timer !== undefined || this.destroyed || this.writableLength === 0) return;
    this.#timer = setTimeout(() => this.#tick(), delay(this.#step));
    this.#timer.unref();
  }

  #stop(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #tick(): void {
    this.#timer = undefined;
    // Checked before every write: a destroyed socket has closed the fd, whose number may belong to another file by now
    if (this.destroyed || this.writableLength === 0) return;
    try {
      fs.writeSync(this.#fd, NOTHING);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EAGAIN' && code !== 'EWOULDBLOCK' && code !== 'EINTR') {
        debug('fd %d: the reader is gone (found by probing): %o', this.#fd, err);
        this.destroy(err as Error);
        return;
      }
    }
    this.#step++;
    this.#schedule();
  }
}
