import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { type Duplex, Readable, finished } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { EndpointOptions } from '../src/endpoint';
import type { NamedPipeError } from '../src/errors';
import { mkfifo } from '../src/mkfifo';
import { NamedPipe } from '../src/pipe';
import { Sender } from '../src/sender';
import { ProbingFifoReader } from '../src/transport/fifo-probing';
import { SocketTransport } from '../src/transport/socket';
import {
  KiB,
  MiB,
  SLOW,
  assertNoLeaks,
  closeOf,
  codeOf,
  fsIdle,
  isCode,
  isWindows,
  noFifos,
  onDisk,
  openFds,
  pipeFor,
  runNode,
  snapshot,
  tmpDir,
  turns,
  waitFor,
  withTimeout,
  type Kind,
} from './helpers';

const { O_RDONLY, O_NONBLOCK } = fs.constants;

/** Skip reason on Windows (measured on Windows 10: the reader's 'finish' at once, then 'end' and 'close' ~60 ms later). */
const noHalfClose = isWindows && "Windows named pipes have no half-close: the reader's end() closes the whole connection";

function sha256(b: Buffer): string {
  return createHash('sha256').update(b).digest('hex');
}

/** A Sender on `pipe` over `kind`, destroyed when the test ends. */
function sender(t: TestContext, kind: Kind, pipe: NamedPipe, opts: EndpointOptions = {}): Sender {
  const s = new Sender(pipe, { transport: kind, ...opts });
  t.after(() => s.destroy());
  return s;
}

/**
 * Attaches a raw reader (the role ffmpeg plays): a non-blocking FIFO read end wrapped in a net.Socket, or a client
 * connection to the socket host. Not flowing: data waits in it (and then in the kernel) until the test reads.
 * Its errors are ignored here; tests that care see them as missing data. Destroyed when the test ends.
 * On macOS the FIFO read end is the library's ProbingFifoReader: there a bare net.Socket never sees the end-of-stream.
 */
async function reader(t: TestContext, kind: Kind, p: string): Promise<Duplex> {
  let sock: Duplex;
  if (kind === 'fifo') {
    const fd = await new Promise<number>((resolve, reject) =>
      fs.open(p, O_RDONLY | O_NONBLOCK, (err, fd) => (err ? reject(err) : resolve(fd))),
    );
    sock =
      process.platform === 'darwin'
        ? new ProbingFifoReader(fd, p)
        : new net.Socket({ fd, readable: true, writable: false });
    sock.on('error', () => {});
  } else {
    const client = net.connect({ path: p });
    client.on('error', () => {});
    await withTimeout(once(client, 'connect'), SLOW, `connect to ${p}`);
    sock = client;
  }
  t.after(() => sock.destroy());
  return sock;
}

/**
 * Everything a raw reader (or the raw server's connection) receives until its EOF, read with 'data' events; rejects on
 * an error or a close without EOF, and destroys the socket at EOF, as `for await` does. Already marked handled, like
 * collecting(). Not `for await`: on Windows, Node 22.12 and later (libuv 1.49 to 1.51) freeze the whole process when
 * a named pipe read returns exactly 64 KiB and the consumer stops and restarts reading inside that read's callback,
 * which `for await` does (nodejs/node#58135, libuv#4738; fixed in libuv 1.52, Node 24.16). The raw reader stands in
 * for another process, but it shares this one with the sender under test, so it would freeze both.
 */
function received(r: Duplex): Promise<Buffer> {
  const got = new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    r.on('data', (chunk: Buffer) => chunks.push(chunk));
    finished(r, { writable: false }, (err) => {
      if (err) return reject(err);
      resolve(Buffer.concat(chunks));
      r.destroy();
    });
  });
  got.catch(() => {});
  return got;
}

/** A client that connects and leaves at once (a probe); resolves once it has closed. */
async function leaves(p: string): Promise<void> {
  const sock = net.connect({ path: p });
  sock.on('error', () => {});
  sock.once('connect', () => sock.destroy());
  await withTimeout(closeOf(sock), SLOW, "the probe's close");
}

/** A raw reader that shuts down its own sending side at once and keeps reading. */
async function halfClosed(t: TestContext, kind: Kind, p: string): Promise<Duplex> {
  const r = await reader(t, kind, p);
  r.end();
  await withTimeout(once(r, 'finish'), SLOW, 'the half-close');
  return r;
}

/** Counts what `r` receives from now on (it flows); errors ignored. */
function bytesOf(r: Duplex): () => number {
  let n = 0;
  r.on('data', (chunk: Buffer) => (n += chunk.length));
  return () => n;
}

/**
 * Resolves once `r` has delivered `n` bytes in all (it flows from then on). The first 'data' event is not necessarily
 * a whole write: a socket host sends the first byte of its first write on its own, then the rest, and on
 * Windows the reader gets them as two chunks.
 */
function receivedBytes(r: Duplex, n: number): Promise<void> {
  return new Promise((resolve) => {
    let got = 0;
    const onData = (chunk: Buffer) => {
      got += chunk.length;
      if (got < n) return;
      r.off('data', onData);
      resolve();
    };
    r.on('data', onData);
  });
}

/**
 * Records every net.Socket write in this process from now on (the sender's writes to its peers; the tests' readers
 * write nothing): its size, and how it completed (`'pending'`, `undefined` for success, or the error's code). With
 * `hold`, the first write's completion is held back and handed to `hold`, to be let through later. Restored when the
 * test ends.
 */
function recordWrites(t: TestContext, hold?: (complete: () => void) => void): { bytes: number; err: unknown }[] {
  const writes: { bytes: number; err: unknown }[] = [];
  const realWrite = net.Socket.prototype.write as (...args: unknown[]) => boolean;
  t.mock.method(net.Socket.prototype, 'write', function (this: net.Socket, ...args: unknown[]) {
    const entry: { bytes: number; err: unknown } = { bytes: Buffer.byteLength(args[0] as Buffer | string), err: 'pending' };
    writes.push(entry);
    const cb = typeof args[args.length - 1] === 'function' ? (args.pop() as (err?: Error | null) => void) : undefined;
    const held = hold !== undefined && writes.length === 1 ? hold : undefined;
    return realWrite.call(this, ...args, (err?: Error | null) => {
      entry.err = codeOf(err ?? undefined);
      const complete = () => cb?.(err);
      if (held !== undefined) held(complete);
      else complete();
    });
  });
  return writes;
}

/**
 * Resolves one event-loop turn after a server in this process has accepted its next connection. A socket host's sender
 * that was taking connections is then in that connection's probe watch, which lasts two turns; one that was not
 * holds it, waiting. Restored when the test ends.
 */
function accepted(t: TestContext): Promise<void> {
  return new Promise((resolve) => {
    const realEmit = net.Server.prototype.emit as (this: net.Server, event: string | symbol, ...args: unknown[]) => boolean;
    let seen = false;
    t.mock.method(net.Server.prototype, 'emit', function (this: net.Server, event: string | symbol, ...args: unknown[]) {
      const handled = realEmit.call(this, event, ...args);
      if (event === 'connection' && !seen) {
        seen = true;
        // past the microtasks that hand the connection to the sender, before the watch's second turn
        setImmediate(resolve);
      }
      return handled;
    });
  });
}

/** Number of pipe handles (sockets and servers, client or server side) open in this process. */
function pipeHandles(): number {
  return process.getActiveResourcesInfo().filter((name) => name === 'PipeWrap').length;
}

/** Two connected Unix sockets (client end, server end) in a private directory, destroyed when the test ends. */
async function socketPair(t: TestContext): Promise<[net.Socket, net.Socket]> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path.join(tmpDir(t), 'pair.sock'), resolve);
  });
  const accepted = once(server, 'connection') as Promise<[net.Socket]>;
  const client = net.connect(server.address() as string);
  t.after(() => client.destroy());
  const [[conn]] = await withTimeout(Promise.all([accepted, once(client, 'connect')]), SLOW, 'a socket pair');
  t.after(() => conn.destroy());
  server.close();
  return [client, conn];
}

for (const kind of ['fifo', 'socket'] as const) {
  describe(`Sender over ${kind}`, { skip: kind === 'fifo' && noFifos }, () => {
    test('connect resolves before any reader exists; state is waiting; isConnected() true', async (t) => {
      const pipe = pipeFor(t, kind);
      const s = sender(t, kind, pipe);
      assert.equal(s.state, 'idle');
      assert.equal(s.isConnected(), false);
      assert.equal(s.getPipe(), pipe);
      const p = s.connect();
      assert.equal(s.state, 'connecting');
      assert.equal(s.isConnected(), false);
      assert.equal(await withTimeout(p, SLOW, 'connect'), s, 'connect() resolves with the sender');
      assert.equal(s.state, 'waiting');
      assert.equal(s.isConnected(), true);
      if (!isWindows) {
        const st = fs.lstatSync(pipe.path);
        assert.ok(kind === 'fifo' ? st.isFIFO() : st.isSocket(), 'the pipe exists for the reader to open');
      }
      await sleep(100);
      assert.equal(s.state, 'waiting', 'still waiting: nobody attached');
    });

    test('writes before a reader attaches are buffered and delivered in order after it attaches', async (t) => {
      const pipe = pipeFor(t, kind);
      const s = sender(t, kind, pipe);
      await withTimeout(s.connect(), SLOW, 'connect');
      const done: number[] = [];
      for (let i = 0; i < 3; i++) {
        s.write(`chunk${i};`, (err) => {
          assert.ifError(err);
          done.push(i);
        });
      }
      await sleep(150);
      assert.deepEqual(done, [], 'no write callback before a reader attached');
      assert.equal(s.state, 'waiting');
      const r = await reader(t, kind, pipe.path);
      const got = received(r);
      await waitFor('the write callbacks', () => done.length === 3);
      s.end();
      assert.equal((await withTimeout(got, SLOW, 'data and EOF')).toString(), 'chunk0;chunk1;chunk2;');
      assert.deepEqual(done, [0, 1, 2]);
    });

    test('writes made before connect() is called are buffered and delivered after connect + attach', async (t) => {
      const pipe = pipeFor(t, kind);
      const s = sender(t, kind, pipe);
      let called = 0;
      s.write('early;', () => called++);
      s.write('bird;', () => called++);
      await sleep(100);
      assert.equal(s.state, 'idle');
      assert.equal(called, 0);
      if (!isWindows) assert.equal(onDisk(pipe.path), false, 'nothing is created before connect()');
      await withTimeout(s.connect(), SLOW, 'connect');
      const r = await reader(t, kind, pipe.path);
      const got = received(r);
      s.end('late;');
      assert.equal((await withTimeout(got, SLOW, 'data and EOF')).toString(), 'early;bird;late;');
      assert.equal(called, 2);
    });

    test("'open' fires when the reader attaches; 'connected' fires on connect and is sticky", async (t) => {
      const pipe = pipeFor(t, kind);
      const s = sender(t, kind, pipe);
      const events: string[] = [];
      s.on('connected', () => events.push('connected'));
      s.on('open', () => events.push('open'));
      await withTimeout(s.connect(), SLOW, 'connect');
      assert.deepEqual(events, ['connected'], "'connected' fired before connect() resolved");
      let late = 0;
      s.on('connected', () => late++);
      assert.equal(late, 0, 'not synchronously');
      await withTimeout(once(s, 'connected'), SLOW, "a late events.once(sender, 'connected')");
      assert.equal(late, 1, 'a late listener is called once');
      assert.deepEqual(events, ['connected'], 'earlier listeners are not called again');
      const opened = once(s, 'open');
      await reader(t, kind, pipe.path);
      await withTimeout(opened, SLOW, "'open'");
      assert.equal(s.state, 'open');
      assert.equal(s.isConnected(), true);
      assert.deepEqual(events, ['connected', 'open']);
    });

    test('end() delivers everything then the reader gets EOF; sender emits finish then close', async (t) => {
      const pipe = pipeFor(t, kind);
      const s = sender(t, kind, pipe);
      const order: string[] = [];
      s.on('finish', () => order.push('finish'));
      const closed = closeOf(s).then(() => order.push('close'));
      await withTimeout(s.connect(), SLOW, 'connect');
      const r = await reader(t, kind, pipe.path);
      const got = received(r);
      s.write('hello ');
      s.end('world');
      assert.equal((await withTimeout(got, SLOW, 'data and EOF')).toString(), 'hello world');
      await withTimeout(closed, SLOW, "'close'");
      assert.deepEqual(order, ['finish', 'close']);
      assert.equal(s.state, 'closed');
      assert.equal(s.isConnected(), false);
      if (!isWindows) assert.equal(onDisk(pipe.path), false, 'the host removed its pipe');
    });

    test('64 MiB to a slow reader: all bytes arrive (sha256) and writableLength never exceeds highWaterMark + chunk size', { timeout: 180_000 }, async (t) => {
      const CHUNK = 64 * KiB;
      const TOTAL = 64 * MiB;
      const pipe = pipeFor(t, kind);
      const s = sender(t, kind, pipe);
      await withTimeout(s.connect(), SLOW, 'connect');
      const r = await reader(t, kind, pipe.path);

      // The reader takes at most 64 KiB every 5 ms.
      const inHash = createHash('sha256');
      let received = 0;
      const readDone = new Promise<void>((resolve, reject) => {
        const timer = setInterval(() => {
          const chunk: Buffer | null = r.read(CHUNK) ?? r.read();
          if (chunk === null) return;
          inHash.update(chunk);
          received += chunk.length;
        }, 5);
        r.once('end', () => {
          clearInterval(timer);
          resolve();
        });
        r.once('close', () => {
          clearInterval(timer);
          reject(new Error(`the reader closed after ${received} bytes without EOF`));
        });
      });

      // The writer respects backpressure. Chunks are made on the fly: no 64 MiB buffer is ever held.
      const outHash = createHash('sha256');
      let acked = 0;
      let maxLength = 0;
      let maxUnread = 0;
      const writeErrors: unknown[] = [];
      for (let sent = 0; sent < TOTAL; sent += CHUNK) {
        const chunk = randomBytes(CHUNK);
        outHash.update(chunk);
        const ok = s.write(chunk, (err) => {
          if (err) return writeErrors.push(err);
          acked += CHUNK;
          // what the sender has reported written but the reader has not read yet: only kernel buffers
          maxUnread = Math.max(maxUnread, acked - received);
        });
        maxLength = Math.max(maxLength, s.writableLength);
        if (!ok) await withTimeout(once(s, 'drain'), 60_000, "'drain'");
      }
      s.end();
      await withTimeout(readDone, 120_000, 'the reader to get everything and EOF');

      assert.deepEqual(writeErrors, []);
      assert.equal(received, TOTAL);
      assert.equal(inHash.digest('hex'), outHash.digest('hex'), 'sha256 of the received bytes');
      assert.ok(
        maxLength <= s.writableHighWaterMark + CHUNK,
        `writableLength reached ${maxLength}, more than highWaterMark ${s.writableHighWaterMark} + one ${CHUNK}-byte chunk`,
      );
      // Write callbacks follow the kernel: without backpressure this would approach 64 MiB.
      assert.ok(maxUnread <= 8 * MiB, `write callbacks ran ${maxUnread} bytes ahead of the reader`);
    });

    test("reader leaving mid-stream → 'error' with code EPIPE, then 'close'", async (t) => {
      const pipe = pipeFor(t, kind);
      const s = sender(t, kind, pipe);
      const events: string[] = [];
      const errored = new Promise<unknown>((resolve) =>
        s.once('error', (err) => {
          events.push('error');
          resolve(err);
        }),
      );
      const closed = closeOf(s).then(() => events.push('close'));
      await withTimeout(s.connect(), SLOW, 'connect');
      const r = await reader(t, kind, pipe.path);
      s.write('first');
      await withTimeout(receivedBytes(r, 5), SLOW, 'the first chunk');
      r.destroy();
      await withTimeout(once(r, 'close'), SLOW, "the reader's close");
      // Nothing is reported while the sender is idle; the next write finds the reader gone.
      await sleep(50);
      assert.deepEqual(events, []);
      s.write('second');
      const err = await withTimeout(errored, SLOW, "'error'");
      assert.ok(isCode('EPIPE')(err));
      assert.equal((err as NamedPipeError).path, pipe.path);
      await withTimeout(closed, SLOW, "'close'");
      assert.deepEqual(events, ['error', 'close']);
      assert.equal(s.state, 'closed');
    });

    test("reader leaving while a write is in flight → 'error' EPIPE (not the cancelled write's ECANCELED), the connection's own error as cause", async (t) => {
      const pipe = pipeFor(t, kind);
      const s = sender(t, kind, pipe);
      const errored = new Promise<unknown>((resolve) => s.once('error', resolve));
      const closed = closeOf(s);
      await withTimeout(s.connect(), SLOW, 'connect');
      const r = await reader(t, kind, pipe.path);
      // the session is under way: data has gone through (a socket host committed on this write's first byte)
      await withTimeout(new Promise<void>((resolve, reject) => s.write('first', (err) => (err ? reject(err) : resolve()))), SLOW, 'the first write');
      // more than the pipe holds: the write stays in flight until the reader reads it
      let big: unknown = 'pending';
      s.write(Buffer.alloc(2 * MiB), (err) => (big = err));
      await withTimeout(once(r, 'readable'), SLOW, 'the first data');
      // Linux AF_UNIX: closing with unread data resets the connection; Node closes that socket and cancels the write
      r.destroy();
      const err = await withTimeout(errored, SLOW, "'error'");
      assert.ok(isCode('EPIPE')(err));
      const cause = (err as NamedPipeError).cause as NodeJS.ErrnoException | undefined;
      assert.notEqual(cause?.code, 'ECANCELED', 'the cause is why the reader is gone, not the cancelled write');
      if (process.platform === 'linux') assert.equal(cause?.code, kind === 'socket' ? 'ECONNRESET' : 'EPIPE');
      await withTimeout(closed, SLOW, "'close'");
      assert.equal((big as { code?: string } | null)?.code, 'EPIPE', 'the in-flight write fails EPIPE too');
    });

    // The README's ffmpeg recipe destroys the sender when ffmpeg exits before it finished ("ffmpeg exited (0)"). ffmpeg
    // leaving the pipe and its exit can reach this process in the same event-loop turn (it is busy, or the machine is
    // loaded): the sender must have failed EPIPE before the next ready I/O, here another connection's data, is handled.
    test(
      'a reader leaving while a write is in flight fails the sender EPIPE before other I/O ready in the same event-loop turn is handled',
      { skip: process.platform !== 'linux' && 'relies on epoll handing out ready events in the order they happened' },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const s = sender(t, kind, pipe);
        const order: string[] = [];
        s.on('error', (err) => order.push(`sender ${codeOf(err)}`));
        const closed = closeOf(s);
        await withTimeout(s.connect(), SLOW, 'connect');
        const r = await reader(t, kind, pipe.path);
        await withTimeout(new Promise<void>((resolve, reject) => s.write('first', (err) => (err ? reject(err) : resolve()))), SLOW, 'the first write');
        s.write(Buffer.alloc(2 * MiB)); // more than the pipe holds: in flight until the reader reads it
        await withTimeout(once(r, 'readable'), SLOW, 'the first data');
        const [a, b] = await socketPair(t);
        b.on('data', () => order.push('other I/O'));
        // The reader leaves with unread data (Linux AF_UNIX: the connection is reset; a FIFO's writer gets EPIPE), then
        // other data becomes ready: the next poll of the event loop reports both, in this order.
        r.destroy();
        a.write('x');
        await withTimeout(closed, SLOW, "the sender's 'close'");
        await waitFor('the other I/O', () => order.includes('other I/O'));
        assert.deepEqual(order, ['sender EPIPE', 'other I/O']);
      },
    );

    test("a reader that leaves while the sender is idle: nothing is reported; end() still finishes", async (t) => {
      const pipe = pipeFor(t, kind);
      const s = sender(t, kind, pipe);
      const errors: unknown[] = [];
      s.on('error', (err) => errors.push(err));
      const closed = closeOf(s);
      await withTimeout(s.connect(), SLOW, 'connect');
      const r = await reader(t, kind, pipe.path);
      s.write('only');
      await withTimeout(receivedBytes(r, 4), SLOW, 'the data');
      r.destroy();
      await withTimeout(once(r, 'close'), SLOW, "the reader's close");
      await sleep(100);
      assert.deepEqual(errors, [], 'never an error while idle');
      assert.equal(s.state, 'open');
      const finished = once(s, 'finish');
      s.end();
      await withTimeout(finished, SLOW, "'finish'");
      await withTimeout(closed, SLOW, "'close'");
      assert.deepEqual(errors, []);
    });

    // Before the session starts, a socket host cannot tell a reader that half-closed from a probe that left (both
    // are an EOF) until it writes to it: such a connection gets the data, and 'open' once the first byte is in.
    test('a reader that half-closes its own side still receives everything', { skip: (kind !== 'socket' && 'sockets only: a FIFO reader cannot half-close') || noHalfClose }, async (t) => {
      const pipe = pipeFor(t, kind);
      const s = sender(t, kind, pipe);
      const errors: unknown[] = [];
      s.on('error', (err) => errors.push(err));
      let opened = false;
      s.on('open', () => (opened = true));
      const closed = closeOf(s);
      await withTimeout(s.connect(), SLOW, 'connect');
      const r = await reader(t, kind, pipe.path);
      r.end(); // nothing more from the reader, but it keeps reading
      await withTimeout(once(r, 'finish'), SLOW, "the reader's half-close");
      await turns(4); // the sender has read the reader's EOF before anything is written
      const got = received(r);
      s.write('still ');
      s.end('delivered');
      assert.equal((await withTimeout(got, SLOW, 'data and EOF')).toString(), 'still delivered');
      await withTimeout(closed, SLOW, "'close'");
      assert.equal(opened, true, "'open' by the time the data went through");
      assert.deepEqual(errors, []);
    });

    test(
      'a reader that resets the connection while the sender is idle: nothing is reported; end() still finishes',
      {
        skip:
          (kind !== 'socket' && 'sockets only: a FIFO reader cannot reset the connection') ||
          (process.platform !== 'linux' && 'needs Linux AF_UNIX, where a socket closed with unread data resets its peer'),
      },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const s = sender(t, kind, pipe);
        const errors: unknown[] = [];
        s.on('error', (err) => errors.push(err));
        const closed = closeOf(s);
        await withTimeout(s.connect(), SLOW, 'connect');
        const r = await reader(t, kind, pipe.path);
        // Linux AF_UNIX: a socket closed with unread data resets its peer. The reader (not flowing) takes one 64 KiB
        // read and stops; the rest stays unread in its kernel queue, yet the write completes.
        await withTimeout(new Promise<void>((resolve, reject) => s.write(Buffer.alloc(128 * KiB), (err) => (err ? reject(err) : resolve()))), SLOW, 'the write');
        r.destroy();
        await withTimeout(once(r, 'close'), SLOW, "the reader's close");
        await turns(); // the sender's side has read the ECONNRESET: its peer is gone
        assert.deepEqual(errors, [], 'never an error while idle');
        const finished = once(s, 'finish');
        s.end();
        await withTimeout(finished, SLOW, "'finish'");
        await withTimeout(closed, SLOW, "'close'");
        assert.deepEqual(errors, []);
      },
    );

    test('data the reader sends is read and discarded, never left to block it', { skip: kind !== 'socket' && 'sockets only: a FIFO reader cannot send anything back' }, async (t) => {
      const pipe = pipeFor(t, kind);
      const s = sender(t, kind, pipe);
      await withTimeout(s.connect(), SLOW, 'connect');
      const r = await reader(t, kind, pipe.path);
      // far more than the socket buffers hold: this completes only if the sender keeps reading
      await withTimeout(new Promise<void>((resolve, reject) => r.write(Buffer.alloc(4 * MiB), (err?: Error | null) => (err ? reject(err) : resolve()))), SLOW, "the reader's write");
      let got = '';
      const done = new Promise<void>((resolve) => {
        r.on('data', (chunk: Buffer) => (got += chunk.toString()));
        // Linux: if the sender closes while some of the reader's bytes are still unread on its side, the reader gets
        // ECONNRESET after the data instead of a plain EOF. The data itself always arrives.
        r.once('end', resolve);
        r.once('close', resolve);
      });
      s.end('ok');
      await withTimeout(done, SLOW, 'the data');
      assert.equal(got, 'ok');
    });

    test("the FIFO removed by someone else while waiting for a reader → 'error' ENOENT, then 'close'", { skip: kind !== 'fifo' && 'FIFOs only: a socket host keeps listening when its file is removed' }, async (t) => {
      const pipe = pipeFor(t, kind);
      const s = sender(t, kind, pipe);
      const events: string[] = [];
      const errored = new Promise<unknown>((resolve) =>
        s.once('error', (err) => {
          events.push('error');
          resolve(err);
        }),
      );
      const closed = closeOf(s).then(() => events.push('close'));
      await withTimeout(s.connect(), SLOW, 'connect');
      fs.unlinkSync(pipe.path);
      assert.ok(isCode('ENOENT')(await withTimeout(errored, SLOW, "'error'")));
      await withTimeout(closed, SLOW, "'close'");
      assert.deepEqual(events, ['error', 'close']);
    });

    // 1000 ms: long enough for a heavily loaded machine to create the pipe (mkfifo is a child process) before it expires
    test("openTimeout 1000 with no reader → 'error' ETIMEDOUT after connect resolved", async (t) => {
      const pipe = pipeFor(t, kind);
      const s = sender(t, kind, pipe, { openTimeout: 1000 });
      const errored = once(s, 'error');
      const closed = closeOf(s);
      const started = Date.now();
      await withTimeout(s.connect(), SLOW, 'connect');
      assert.equal(s.state, 'waiting');
      const [err] = await withTimeout(errored, SLOW, "'error'");
      assert.ok(isCode('ETIMEDOUT')(err));
      assert.ok(Date.now() - started >= 990, `timed out after ${Date.now() - started} ms`);
      await withTimeout(closed, SLOW, "'close'");
      assert.equal(s.state, 'closed');
      if (!isWindows) assert.equal(onDisk(pipe.path), false, 'the host removed its pipe');
    });

    test('openTimeout ends when the reader attaches', async (t) => {
      const pipe = pipeFor(t, kind);
      const s = sender(t, kind, pipe, { openTimeout: 1000 });
      s.on('error', (err) => assert.fail(`unexpected 'error': ${String(err)}`));
      const started = Date.now();
      await withTimeout(s.connect(), SLOW, 'connect');
      const opened = once(s, 'open');
      const r = await reader(t, kind, pipe.path);
      await withTimeout(opened, SLOW, "'open'");
      await sleep(Math.max(0, started + 1300 - Date.now())); // past the deadline it had
      assert.equal(s.state, 'open');
      const got = received(r);
      s.end('still here');
      assert.equal((await withTimeout(got, SLOW, 'data and EOF')).toString(), 'still here');
    });

    test("signal aborted while waiting → 'error' ABORT_ERR; already-aborted signal → connect rejects ABORT_ERR, no 'error' event", async (t) => {
      const ac = new AbortController();
      const pipe = pipeFor(t, kind, 'a');
      const s = sender(t, kind, pipe, { signal: ac.signal });
      const errored = once(s, 'error');
      const closed = closeOf(s);
      await withTimeout(s.connect(), SLOW, 'connect');
      ac.abort();
      const [err] = await withTimeout(errored, SLOW, "'error'");
      assert.ok(isCode('ABORT_ERR')(err));
      assert.equal((err as Error).name, 'AbortError');
      await withTimeout(closed, SLOW, "'close'");
      if (!isWindows) assert.equal(onDisk(pipe.path), false, 'the host removed its pipe');

      const pipe2 = pipeFor(t, kind, 'b');
      const s2 = sender(t, kind, pipe2, { signal: AbortSignal.abort() });
      let errors = 0;
      s2.on('error', () => errors++);
      const closed2 = closeOf(s2);
      await assert.rejects(s2.connect(), isCode('ABORT_ERR'));
      await withTimeout(closed2, SLOW, "'close'");
      await sleep(20);
      assert.equal(errors, 0, "a rejected connect() emits no 'error'");
      assert.equal(s2.state, 'closed');
      if (!isWindows) assert.equal(onDisk(pipe2.path), false, 'nothing was created');
    });

    test("signal aborted while connecting → connect rejects ABORT_ERR, no 'error' event", async (t) => {
      const ac = new AbortController();
      const pipe = pipeFor(t, kind);
      const s = sender(t, kind, pipe, { signal: ac.signal });
      let errors = 0;
      s.on('error', () => errors++);
      const closed = closeOf(s);
      const p = s.connect();
      ac.abort();
      await assert.rejects(p, isCode('ABORT_ERR'));
      await withTimeout(closed, SLOW, "'close'");
      assert.equal(errors, 0);
      if (!isWindows) assert.equal(onDisk(pipe.path), false, 'the host removed its pipe');
    });

    test("aborting in 'connected' fails a buffered write with the connection error", async (t) => {
      const ac = new AbortController();
      const s = sender(t, kind, pipeFor(t, kind), { signal: ac.signal });
      const closed = closeOf(s);
      const write = new Promise<unknown>((resolve) => s.write('buffered', resolve));
      s.once('connected', () => ac.abort());
      const failure = await s.connect().catch((err: unknown) => err);
      assert.ok(isCode('ABORT_ERR')(failure));
      assert.equal(await withTimeout(write, SLOW, 'the buffered write'), failure);
      await withTimeout(closed, SLOW, "'close'");
    });

    test('connect twice returns the same promise; one fd/handle', async (t) => {
      const pipe = pipeFor(t, kind);
      const s = sender(t, kind, pipe);
      const p1 = s.connect();
      assert.equal(s.connect(), p1);
      await withTimeout(p1, SLOW, 'connect');
      const fds = openFds();
      const p2 = s.connect();
      assert.equal(p2, p1);
      await p2;
      assert.equal(openFds(), fds);
    });

    for (const phase of ['idle', 'connecting', 'waiting', 'open', 'ending'] as const) {
      test(`destroy while ${phase}: no unhandled rejection, no leaked fds/handles, owned pipe removed`, async (t) => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        process.on('unhandledRejection', onUnhandled);
        t.after(() => process.off('unhandledRejection', onUnhandled));
        const pipe = pipeFor(t, kind);
        await fsIdle(); // an earlier test's last poll attempt
        const before = await snapshot();

        const s = new Sender(pipe, { transport: kind });
        const errors: unknown[] = [];
        s.on('error', (err) => errors.push(err));
        const closed = closeOf(s);
        const outcome = new Promise<unknown>((resolve) => finished(s, (err) => resolve(err)));
        let destroyed = false;
        let writes = 0;
        // each write callback's error, and whether it came after destroy()
        const results: { err: unknown; late: boolean }[] = [];
        const write = (chunk: string | Buffer) => {
          writes++;
          s.write(chunk, (err) => results.push({ err, late: destroyed }));
        };
        let ended: { err: unknown } | undefined;
        let connecting: Promise<unknown> | undefined;
        let raw: Duplex | undefined;

        switch (phase) {
          case 'idle':
            write('x');
            break;
          case 'connecting':
            connecting = s.connect().then(
              () => assert.fail('connect() resolved after destroy()'),
              (err: unknown) => err,
            );
            write('x');
            assert.equal(s.state, 'connecting');
            break;
          case 'waiting':
            await withTimeout(s.connect(), SLOW, 'connect');
            write('x');
            break;
          case 'open':
          case 'ending': {
            await withTimeout(s.connect(), SLOW, 'connect');
            const opened = once(s, 'open');
            raw = await reader(t, kind, pipe.path);
            await withTimeout(opened, SLOW, "'open'");
            for (let i = 0; i < 32; i++) write(Buffer.alloc(64 * KiB, i));
            if (phase === 'ending') s.end((err?: Error | null) => (ended = { err }));
            // mid-transfer: the reader got data, the rest waits in the kernel and in the sender
            await withTimeout(once(raw, 'readable'), SLOW, 'the first data');
            await sleep(20);
            assert.equal(s.writableFinished, false);
            break;
          }
        }

        destroyed = true;
        s.destroy();
        assert.equal(s.state, 'closed');
        if (connecting !== undefined) assert.ok(isCode('ERR_STREAM_DESTROYED')(await withTimeout(connecting, SLOW, 'connect to settle')));
        // a FIFO already created is gone when destroy() returns; one whose mkfifo still runs, by 'close'
        if (!isWindows && connecting === undefined) assert.equal(onDisk(pipe.path), false, 'the host removed its pipe');
        await withTimeout(closed, SLOW, "'close'");
        if (!isWindows) assert.equal(onDisk(pipe.path), false, "the host removed its pipe by 'close'");
        if (raw !== undefined) {
          // The sender closed its end: the reader drains what is left, then sees it go (EOF, or a reset).
          const r = raw;
          const sawItGo = new Promise<void>((resolve) => {
            r.once('end', resolve);
            r.once('close', resolve);
          });
          r.resume();
          await withTimeout(sawItGo, SLOW, 'the reader to see the sender go');
          r.destroy();
          if (!r.closed) await withTimeout(once(r, 'close'), SLOW, "the reader's close");
        }
        await waitFor(`all ${writes} write callbacks`, () => results.length === writes);
        // Every write still pending at destroy() failed; only writes completed before it succeeded.
        const late = results.filter((r) => r.late);
        assert.ok(late.length > 0, 'some writes were still pending at destroy()');
        for (const r of late) assert.equal((r.err as { code?: string } | null)?.code, 'ERR_STREAM_DESTROYED');
        for (const r of results.filter((r) => !r.late)) assert.equal(r.err ?? undefined, undefined);
        if (phase === 'ending') {
          await waitFor("the end() callback", () => ended !== undefined);
          assert.equal((ended?.err as { code?: string } | null)?.code, 'ERR_STREAM_DESTROYED');
        }
        // finished()/pipeline() must not report a delivery that never happened
        const err = await withTimeout(outcome, SLOW, 'finished()');
        assert.ok(err instanceof Error, 'finished() reports a failure');
        assert.ok(['ERR_STREAM_DESTROYED', 'ERR_STREAM_PREMATURE_CLOSE'].includes((err as { code?: string }).code ?? ''), String(err));
        await fsIdle();
        await assertNoLeaks(before);
        assert.deepEqual(errors, [], "destroy() without an error emits no 'error'");
        assert.deepEqual(unhandled, []);
      });
    }

    test('destroy(error) rejects pipeline() and finished() even for an empty source waiting for a reader', async (t) => {
      const s = sender(t, kind, pipeFor(t, kind));
      await withTimeout(s.connect(), SLOW, 'connect');
      const failure = new Error('cancelled');
      const done = new Promise<unknown>((resolve) => finished(s, (err) => resolve(err)));
      const piped = pipeline([], s).catch((err: unknown) => err);
      await waitFor('the empty source to end', () => s.writableEnded);
      assert.equal(s.writableFinished, false);
      s.destroy(failure);
      assert.equal(await withTimeout(done, SLOW, 'finished()'), failure);
      assert.equal(await withTimeout(piped, SLOW, 'pipeline()'), failure);
    });

    test('pipeline into a sender destroyed while it waits for a reader rejects; nothing counts as delivered', async (t) => {
      const pipe = pipeFor(t, kind);
      const s = sender(t, kind, pipe);
      let errors = 0;
      s.on('error', () => errors++);
      const piped = pipeline(Readable.from([Buffer.from('x'), Buffer.from('y')]), s).then(
        () => assert.fail('pipeline() resolved: it reported a delivery that never happened'),
        (err: unknown) => err,
      );
      await withTimeout(s.connect(), SLOW, 'connect');
      await turns(); // the source has written and ended; the first write waits for a reader
      assert.equal(s.state, 'waiting');
      s.destroy();
      const err = await withTimeout(piped, SLOW, 'pipeline()');
      // which failure depends on whether the pending write failed before or after 'close' (a FIFO poll's open may
      // still be on the threadpool): either way pipeline() rejects
      const code = (err as { code?: string }).code ?? '';
      assert.ok(['ERR_STREAM_DESTROYED', 'ERR_STREAM_PREMATURE_CLOSE'].includes(code), String(err));
      assert.equal(errors, 0, "a plain destroy() still emits no 'error'");
    });

    test("pipeline into a sender whose connect() rejects rejects with that error; no 'error' event", async (t) => {
      const pipe = pipeFor(t, kind);
      const s = sender(t, kind, pipe, { create: false }); // nothing at the path: ENOENT
      let errors = 0;
      s.on('error', () => errors++);
      const piped = pipeline(Readable.from([Buffer.from('x'), Buffer.from('y')]), s).then(
        () => assert.fail('pipeline() resolved: it reported a delivery that never happened'),
        (err: unknown) => err,
      );
      await turns(); // the source has written and ended; the first write waits for connect()
      const connectErr = await s.connect().then(
        () => assert.fail('connect() resolved'),
        (err: unknown) => err,
      );
      assert.ok(isCode('ENOENT')(connectErr));
      const err = await withTimeout(piped, SLOW, 'pipeline()');
      assert.equal(err, connectErr, 'pipeline() reports why the sender could not connect');
      assert.equal(errors, 0, "a rejected connect() emits no 'error'");
    });

    test('connect after destroy rejects ERR_STREAM_DESTROYED', async (t) => {
      const pipe = pipeFor(t, kind);
      const s = sender(t, kind, pipe);
      s.destroy();
      const p = s.connect();
      await assert.rejects(p, isCode('ERR_STREAM_DESTROYED'));
      assert.equal(s.connect(), p, 'the same promise again');
      assert.equal(s.state, 'closed');
      if (!isWindows) assert.equal(onDisk(pipe.path), false, 'nothing was created');
    });

    test("connect rejects with the transport's error when the path is taken; no 'error'; the path is left alone", { skip: isWindows && 'a Windows pipe name (\\\\.\\pipe\\…) cannot hold a regular file' }, async (t) => {
      const pipe = pipeFor(t, kind);
      fs.writeFileSync(pipe.path, 'keep me');
      const s = sender(t, kind, pipe);
      let errors = 0;
      s.on('error', () => errors++);
      const closed = closeOf(s);
      await assert.rejects(s.connect(), isCode(kind === 'fifo' ? 'EEXIST' : 'EADDRINUSE'));
      await withTimeout(closed, SLOW, "'close'");
      assert.equal(errors, 0);
      assert.equal(fs.readFileSync(pipe.path, 'utf8'), 'keep me');
    });

    test('create: false joins an existing pipe and leaves it in place', async (t) => {
      const pipe = pipeFor(t, kind);
      let got: Promise<Buffer>;
      let server: net.Server | undefined;
      if (kind === 'fifo') {
        await mkfifo(pipe.path, 0o600);
        const r = await reader(t, kind, pipe.path);
        got = received(r);
      } else {
        const srv = net.createServer();
        server = srv;
        t.after(() => srv.close());
        got = new Promise((resolve, reject) => {
          srv.once('connection', (conn: net.Socket) => {
            conn.on('error', () => {});
            received(conn).then(resolve, reject);
          });
        });
        got.catch(() => {});
        srv.listen(pipe.path);
        await withTimeout(once(srv, 'listening'), SLOW, 'listen');
      }
      const s = sender(t, kind, pipe, { create: false });
      const opened = once(s, 'open');
      const closed = closeOf(s);
      await withTimeout(s.connect(), SLOW, 'connect');
      await withTimeout(opened, SLOW, "'open'");
      s.end('joined');
      assert.equal((await withTimeout(got, SLOW, 'data and EOF')).toString(), 'joined');
      await withTimeout(closed, SLOW, "'close'");
      // Windows: fs.existsSync() would connect to the pipe; pipe.exists() only lists \\.\pipe\.
      assert.equal(isWindows ? pipe.exists() : onDisk(pipe.path), true, 'a joining sender never removes the pipe');
      server?.close();
    });

    test(
      'probe client that connects and disconnects first does not consume the session; data reaches the second client; nothing reported',
      { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const s = sender(t, kind, pipe);
        const errors: unknown[] = [];
        s.on('error', (err) => errors.push(err));
        const closed = closeOf(s);
        await withTimeout(s.connect(), SLOW, 'connect');
        const opened = once(s, 'open');
        const probe = net.connect({ path: pipe.path });
        probe.on('error', () => {});
        await withTimeout(once(probe, 'connect'), SLOW, 'the probe to connect');
        await withTimeout(opened, SLOW, "'open' on the first connection");
        probe.destroy();
        await withTimeout(once(probe, 'close'), SLOW, "the probe's close");
        s.write('hello ');
        const r = await reader(t, kind, pipe.path);
        const got = received(r);
        s.end('world');
        assert.equal((await withTimeout(got, SLOW, 'data and EOF')).toString(), 'hello world');
        await withTimeout(closed, SLOW, "'close'");
        assert.deepEqual(errors, []);
      },
    );

    // A socket host commits on the head write (the first byte of the first chunk), not when the whole first chunk
    // has been written. Before, a first chunk larger than the socket buffer committed only once the reader had read
    // most of it, so a reader that left partway through was taken for a probe: the sender dropped it and waited, with
    // no openTimeout left (it ended at the first connection), for another connection to send the whole chunk to.
    test(
      'socket host hang: a reader that leaves partway through a large first chunk → EPIPE at once, not a wait for another connection',
      { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const s = sender(t, kind, pipe);
        const errored = new Promise<unknown>((resolve) => s.once('error', resolve));
        const closed = closeOf(s);
        await withTimeout(s.connect(), SLOW, 'connect');
        const r = await reader(t, kind, pipe.path);
        // far more than the socket buffer holds: this write completes only once the reader has read most of it
        let first: unknown = 'pending';
        s.write(Buffer.alloc(4 * MiB, 1), (err) => (first = err));
        await withTimeout(once(r, 'readable'), SLOW, 'the first data');
        assert.ok(r.read() !== null, 'the reader read part of the chunk');
        r.destroy();
        // a connection after the reader left must not get the chunk (again): the session belonged to that reader
        const later = net.connect({ path: pipe.path });
        later.on('error', () => {});
        t.after(() => later.destroy());
        const laterClosed = closeOf(later);
        let laterBytes = 0;
        later.on('data', (d: Buffer) => (laterBytes += d.length));
        const err = await withTimeout(errored, SLOW, "'error' (the sender must not wait for another reader)");
        assert.ok(isCode('EPIPE')(err));
        await withTimeout(closed, SLOW, "'close'");
        assert.equal((first as { code?: string } | null)?.code, 'EPIPE', "the chunk's write callback fails EPIPE");
        await withTimeout(laterClosed, SLOW, 'the later connection to be refused or closed');
        assert.equal(laterBytes, 0, 'nothing was retried to a later connection');
      },
    );

    test(
      'socket host: a large first chunk commits the session on its first byte (another client is turned away at once), calls back only once all of it is written, and arrives intact',
      { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const s = sender(t, kind, pipe);
        const errors: unknown[] = [];
        s.on('error', (err) => errors.push(err));
        const closed = closeOf(s);
        await withTimeout(s.connect(), SLOW, 'connect');
        const r = await reader(t, kind, pipe.path); // not flowing yet: the chunk cannot be written in full
        const data = randomBytes(4 * MiB);
        let called: unknown = 'pending';
        s.write(data, (err) => (called = err ?? 'ok'));
        // committed on the head: the host stops listening (and closes a client it had queued) while the chunk is in flight
        const other = net.connect({ path: pipe.path });
        other.on('error', () => {});
        t.after(() => other.destroy());
        let otherBytes = 0;
        other.on('data', (d: Buffer) => (otherBytes += d.length));
        await withTimeout(closeOf(other), SLOW, 'the other client to be refused or closed');
        await turns();
        assert.equal(called, 'pending', "the chunk's callback waits until all of it is written");
        const got = received(r);
        s.end();
        assert.equal(sha256(await withTimeout(got, SLOW, 'data and EOF')), sha256(data));
        await withTimeout(closed, SLOW, "'close'");
        assert.equal(called, 'ok');
        assert.equal(otherBytes, 0);
        assert.deepEqual(errors, []);
      },
    );

    for (const [label, size] of [
      ['a one-byte', 1],
      ['a small', 5],
      ['a large', 4 * MiB],
    ] as const) {
      test(
        `socket host: a probe that leaves before the first write is dropped silently; the next reader gets every byte exactly once, in order (${label} first chunk)`,
        { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' },
        async (t) => {
          const pipe = pipeFor(t, kind);
          const s = sender(t, kind, pipe);
          const errors: unknown[] = [];
          s.on('error', (err) => errors.push(err));
          const closed = closeOf(s);
          await withTimeout(s.connect(), SLOW, 'connect');
          // connects and leaves without reading: what fs.stat()/existsSync() on the path do on Windows
          const probe = net.connect({ path: pipe.path });
          probe.on('error', () => {});
          await withTimeout(once(probe, 'connect'), SLOW, 'the probe to connect');
          probe.destroy();
          await withTimeout(closeOf(probe), SLOW, "the probe's close");
          const first = randomBytes(size);
          const second = randomBytes(64 * KiB);
          const done: unknown[] = [];
          s.write(first, (err) => done.push(err ?? 'ok'));
          s.write(second, (err) => done.push(err ?? 'ok'));
          const r = await reader(t, kind, pipe.path);
          const got = received(r);
          s.end();
          const all = await withTimeout(got, SLOW, 'all data and EOF');
          assert.equal(all.length, first.length + second.length, 'every byte exactly once');
          assert.equal(sha256(all), sha256(Buffer.concat([first, second])), 'in order');
          await withTimeout(closed, SLOW, "'close'");
          assert.deepEqual(done, ['ok', 'ok']);
          assert.deepEqual(errors, []);
        },
      );
    }

    // Before the session starts, the first byte of the first chunk goes out on its own and decides. If it fails
    // (the connection had left), or the connection is no longer the peer by the time it went through, the whole chunk
    // goes to the next connection.
    test(
      'socket host: the first byte fails on a connection that had stayed past the probe check and then left; the whole chunk goes to the next reader, once',
      { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const s = sender(t, kind, pipe);
        const errors: unknown[] = [];
        s.on('error', (err) => errors.push(err));
        const closed = closeOf(s);
        await withTimeout(s.connect(), SLOW, 'connect');
        const probe = net.connect({ path: pipe.path });
        probe.on('error', () => {});
        await withTimeout(once(s, 'open'), SLOW, "'open': the lingering probe is the sender's peer");
        probe.destroy();
        await withTimeout(closeOf(probe), SLOW, "the probe's close");
        await turns(4);
        const writes = recordWrites(t);
        const data = randomBytes(64 * KiB);
        let done: unknown = 'pending';
        s.write(data, (err) => (done = err ?? 'ok'));
        await waitFor('the first byte to be written and fail', () => writes.length > 0 && writes[0].err !== 'pending');
        assert.deepEqual(writes.slice(0, 1), [{ bytes: 1, err: 'EPIPE' }], 'the first byte alone, refused by the gone probe');
        const r = await reader(t, kind, pipe.path);
        const got = received(r);
        s.end();
        const all = await withTimeout(got, SLOW, 'data and EOF');
        assert.equal(all.length, data.length, 'every byte exactly once');
        assert.equal(sha256(all), sha256(data));
        await withTimeout(closed, SLOW, "'close'");
        assert.equal(done, 'ok');
        assert.deepEqual(errors, []);
      },
    );

    test(
      'socket host: a connection that arrives while the first byte is under way to another does not take over: the one that took the byte gets the whole chunk, once; the newcomer is closed with nothing',
      { skip: (kind !== 'socket' && 'socket hosts only: a FIFO has no probes') || noHalfClose },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const s = sender(t, kind, pipe);
        const errors: unknown[] = [];
        s.on('error', (err) => errors.push(err));
        const closed = closeOf(s);
        await withTimeout(s.connect(), SLOW, 'connect');
        // A reader that half-closes at once: until a byte reaches it, the sender cannot tell it from a probe that left.
        const first = await halfClosed(t, kind, pipe.path);
        await turns(4);
        const firstGot = received(first);
        // the first byte goes to it; its completion is held back until a connection that stays has arrived
        let release: (() => void) | undefined;
        const writes = recordWrites(t, (complete) => (release = complete));
        const data = randomBytes(64 * KiB);
        let done: unknown = 'pending';
        s.write(data, (err) => (done = err ?? 'ok'));
        await waitFor('the first byte to be under way', () => release !== undefined);
        const opened = once(s, 'open');
        const second = await reader(t, kind, pipe.path);
        const secondBytes = bytesOf(second);
        const secondClosed = closeOf(second);
        await withTimeout(opened, SLOW, "'open' for the connection that stays");
        release?.();
        s.end();
        const all = await withTimeout(firstGot, SLOW, 'data and EOF');
        assert.equal(all.length, data.length, 'every byte exactly once');
        assert.equal(sha256(all), sha256(data));
        await withTimeout(secondClosed, SLOW, 'the newcomer closed');
        assert.equal(secondBytes(), 0, 'the newcomer got nothing');
        await withTimeout(closed, SLOW, "'close'");
        assert.equal(done, 'ok');
        assert.deepEqual(writes[0], { bytes: 1, err: undefined });
        assert.deepEqual(errors, []);
      },
    );

    // Before the session starts, a socket host keeps every connection it took, live ones first, then the ones
    // that ended their side (a probe that left, or a reader that half-closed: only a write tells them apart). The first
    // byte goes to the best one; where it fails, the whole chunk goes to the next.
    for (const order of ['a probe that leaves, then a reader that half-closes', 'a reader that half-closes, then a probe that leaves'] as const) {
      test(
        `socket host: ${order} at once: the reader gets everything`,
        { skip: (kind !== 'socket' && 'socket hosts only: a FIFO has no probes') || noHalfClose },
        async (t) => {
          const pipe = pipeFor(t, kind);
          const s = sender(t, kind, pipe);
          const errors: unknown[] = [];
          s.on('error', (err) => errors.push(err));
          let opened = false;
          s.on('open', () => (opened = true));
          const closed = closeOf(s);
          await withTimeout(s.connect(), SLOW, 'connect');
          let r: Duplex;
          if (order.startsWith('a probe')) {
            await leaves(pipe.path);
            await turns(4);
            r = await halfClosed(t, kind, pipe.path);
          } else {
            r = await halfClosed(t, kind, pipe.path);
            await turns(4);
            await leaves(pipe.path);
          }
          await turns(4); // the sender has watched both
          const got = received(r);
          const data = randomBytes(64 * KiB);
          s.end(data);
          const all = await withTimeout(got, SLOW, 'data and EOF');
          assert.equal(all.length, data.length, 'every byte exactly once');
          assert.equal(sha256(all), sha256(data));
          await withTimeout(closed, SLOW, "'close'");
          assert.equal(opened, true, "'open' once the data went through");
          assert.deepEqual(errors, []);
        },
      );
    }

    test(
      'socket host: a reader that half-closes, then a probe that stays a while and leaves: the reader gets everything',
      { skip: (kind !== 'socket' && 'socket hosts only: a FIFO has no probes') || noHalfClose },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const s = sender(t, kind, pipe);
        const errors: unknown[] = [];
        s.on('error', (err) => errors.push(err));
        const closed = closeOf(s);
        await withTimeout(s.connect(), SLOW, 'connect');
        const r = await halfClosed(t, kind, pipe.path);
        await turns(4);
        const opened = once(s, 'open');
        const probe = net.connect({ path: pipe.path });
        probe.on('error', () => {});
        await withTimeout(opened, SLOW, "'open' for the lingering probe");
        probe.destroy();
        await withTimeout(closeOf(probe), SLOW, "the probe's close");
        await turns(4);
        const got = received(r);
        const data = randomBytes(64 * KiB);
        s.end(data);
        const all = await withTimeout(got, SLOW, 'data and EOF');
        assert.equal(all.length, data.length, 'every byte exactly once');
        assert.equal(sha256(all), sha256(data));
        await withTimeout(closed, SLOW, "'close'");
        assert.deepEqual(errors, []);
      },
    );

    test(
      'socket host: of two connections that both take data (two readers that half-closed), the first gets every chunk, the other nothing',
      { skip: (kind !== 'socket' && 'socket hosts only: a FIFO has no probes') || noHalfClose },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const s = sender(t, kind, pipe);
        const errors: unknown[] = [];
        s.on('error', (err) => errors.push(err));
        const closed = closeOf(s);
        await withTimeout(s.connect(), SLOW, 'connect');
        const first = await halfClosed(t, kind, pipe.path);
        await turns(4);
        const second = await halfClosed(t, kind, pipe.path);
        const secondClosed = closeOf(second);
        await turns(4);
        const got = received(first);
        const secondBytes = bytesOf(second);
        const data = randomBytes(64 * KiB);
        s.write(data.subarray(0, 1000));
        s.end(data.subarray(1000));
        const all = await withTimeout(got, SLOW, 'data and EOF');
        assert.equal(all.length, data.length, 'every byte exactly once');
        assert.equal(sha256(all), sha256(data));
        await withTimeout(secondClosed, SLOW, 'the other closed');
        assert.equal(secondBytes(), 0, 'the other got nothing');
        await withTimeout(closed, SLOW, "'close'");
        assert.deepEqual(errors, []);
      },
    );

    // A socket host's openTimeout bounds the wait for a real reader, whatever probes come. A connection counts as
    // the reader only while it is still connected: 'open' waits until it has outlasted the probe check, the timeout
    // runs until the session starts (the first byte went through), and at the deadline a connection that is still
    // there is the reader (no error), while none, or only ones that left, mean ETIMEDOUT.
    test(
      "socket host, openTimeout: a probe that connects and leaves at once gives no 'open', and the sender fails ETIMEDOUT at the deadline",
      { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const s = sender(t, kind, pipe, { openTimeout: 500 });
        let opened = false;
        s.on('open', () => (opened = true));
        const errored = new Promise<unknown>((resolve) => s.once('error', resolve));
        const closed = closeOf(s);
        const started = Date.now();
        await withTimeout(s.connect(), SLOW, 'connect');
        const probe = net.connect({ path: pipe.path });
        probe.on('error', () => {});
        await withTimeout(once(probe, 'connect'), SLOW, 'the probe to connect');
        probe.destroy();
        const err = await withTimeout(errored, SLOW, "'error' at the openTimeout");
        assert.ok(isCode('ETIMEDOUT')(err));
        assert.ok(Date.now() - started >= 490, `timed out after ${Date.now() - started} ms`);
        await withTimeout(closed, SLOW, "'close'");
        // Windows sees a client leave through the I/O completion port, possibly after the probe check: 'open' may come
        if (!isWindows) assert.equal(opened, false, "the probe gave 'open'");
      },
    );

    test(
      "socket host, openTimeout: a probe that stays a while gives 'open'; once it has left and no reader came, the sender still fails ETIMEDOUT at the deadline",
      { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' },
      async (t) => {
        const pipe = pipeFor(t, kind);
        // long enough for a slow machine to see the probe stay (and give 'open') well before the deadline
        const s = sender(t, kind, pipe, { openTimeout: 1500 });
        const errored = new Promise<unknown>((resolve) => s.once('error', resolve));
        const closed = closeOf(s);
        const started = Date.now();
        await withTimeout(s.connect(), SLOW, 'connect');
        const opened = once(s, 'open');
        const probe = net.connect({ path: pipe.path });
        probe.on('error', () => {});
        await withTimeout(opened, SLOW, "'open' for the lingering probe");
        await sleep(60);
        probe.destroy();
        const err = await withTimeout(errored, SLOW, "'error' at the openTimeout");
        assert.ok(isCode('ETIMEDOUT')(err));
        assert.ok(Date.now() - started >= 1490, `timed out after ${Date.now() - started} ms`);
        await withTimeout(closed, SLOW, "'close'");
        assert.equal(s.state, 'closed');
      },
    );

    test(
      'socket host, openTimeout: a reader that connects and stays idle past the deadline is the reader: no ETIMEDOUT, and a later write reaches it',
      { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' },
      async (t) => {
        const pipe = pipeFor(t, kind);
        // long enough for a slow machine to connect the reader and see it stay before the deadline
        const openTimeout = 1500;
        const s = sender(t, kind, pipe, { openTimeout });
        const errors: unknown[] = [];
        s.on('error', (err) => errors.push(err));
        const started = Date.now();
        await withTimeout(s.connect(), SLOW, 'connect');
        const opened = once(s, 'open');
        const r = await reader(t, kind, pipe.path);
        await withTimeout(opened, SLOW, "'open'");
        await sleep(Math.max(0, started + openTimeout + 300 - Date.now())); // well past the deadline it had
        assert.deepEqual(errors, []);
        assert.equal(s.state, 'open');
        const got = received(r);
        s.end('late but delivered');
        assert.equal((await withTimeout(got, SLOW, 'data and EOF')).toString(), 'late but delivered');
        assert.deepEqual(errors, []);
      },
    );

    test(
      'socket host: 20 probes that connect and leave before any reader: at most 8 of their connections are kept; then a reader gets everything',
      { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const s = sender(t, kind, pipe);
        const errors: unknown[] = [];
        s.on('error', (err) => errors.push(err));
        const closed = closeOf(s);
        await withTimeout(s.connect(), SLOW, 'connect');
        await turns(5);
        const base = pipeHandles();
        for (let i = 0; i < 20; i++) {
          await leaves(pipe.path);
          await turns(4);
        }
        await turns(5);
        const held = pipeHandles() - base;
        t.diagnostic(`connections kept after 20 probes: ${held}`);
        // each probe that left is seen as an end-of-stream and kept as a fallback (also on Windows), up to 8
        assert.ok(held <= 8, `${held} of the probes' connections are kept`);
        const r = await reader(t, kind, pipe.path);
        const got = received(r);
        const data = randomBytes(64 * KiB);
        s.end(data);
        const all = await withTimeout(got, SLOW, 'data and EOF');
        assert.equal(all.length, data.length, 'every byte exactly once');
        assert.equal(sha256(all), sha256(data));
        await withTimeout(closed, SLOW, "'close'");
        assert.deepEqual(errors, []);
      },
    );

    test(
      'socket host: 50 connections that stay without sending: at most 16 are held before the session, the newest closed at once; once they leave, a reader gets everything',
      { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const s = sender(t, kind, pipe);
        const errors: unknown[] = [];
        s.on('error', (err) => errors.push(err));
        const closed = closeOf(s);
        await withTimeout(s.connect(), SLOW, 'connect');
        const lingering: Duplex[] = [];
        let closedByHost = 0;
        for (let i = 0; i < 50; i++) {
          const c = await reader(t, kind, pipe.path);
          c.once('close', () => closedByHost++);
          c.resume();
          lingering.push(c);
        }
        await waitFor('the host to close 34 of them', () => closedByHost >= 34);
        await turns(10);
        assert.equal(closedByHost, 34, 'the host holds 16 connections');
        assert.deepEqual(
          lingering.map((c) => c.destroyed).indexOf(true),
          16,
          'the first 16 are held, the later ones were closed',
        );
        for (const c of lingering) c.destroy();
        const r = await reader(t, kind, pipe.path);
        const got = received(r);
        const data = randomBytes(64 * KiB);
        s.end(data);
        const all = await withTimeout(got, SLOW, 'data and EOF');
        assert.equal(all.length, data.length, 'every byte exactly once');
        assert.equal(sha256(all), sha256(data));
        await withTimeout(closed, SLOW, "'close'");
        assert.deepEqual(errors, []);
      },
    );

    test(
      'socket host: 16 connections held, 15 of them probes that left and one that stays: the real reader, the 17th, is let in (one that left is closed for it) and gets everything once the other leaves',
      { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const s = sender(t, kind, pipe);
        const errors: unknown[] = [];
        s.on('error', (err) => errors.push(err));
        const closed = closeOf(s);
        await withTimeout(s.connect(), SLOW, 'connect');
        const opened = once(s, 'open');
        const stays = await reader(t, kind, pipe.path);
        await withTimeout(opened, SLOW, "'open'");
        // while a connection that stays is the sender's candidate, it takes no more: these wait in the host's queue
        for (let i = 0; i < 15; i++) await leaves(pipe.path);
        await turns(10); // the host has seen them leave
        const r = await reader(t, kind, pipe.path);
        const got = received(r);
        await turns(10);
        assert.equal(r.destroyed, false, 'the 17th was let in');
        stays.destroy();
        const data = randomBytes(64 * KiB);
        s.end(data);
        const all = await withTimeout(got, SLOW, 'data and EOF');
        assert.equal(all.length, data.length, 'every byte exactly once');
        assert.equal(sha256(all), sha256(data));
        await withTimeout(closed, SLOW, "'close'");
        assert.deepEqual(errors, []);
      },
    );

    // The 16-connection cap filled by probes alone: 16 probes connect and leave in a burst while no connection stays,
    // faster than the sender takes them (here its attach loop waits until the reader is in), so the host holds all 16,
    // departed; the real reader is the 17th connection, let in by closing one of them. Written before it connects, the
    // data waits for it (the probes that left fail it); written after, it goes to it.
    for (const when of ['before', 'after'] as const) {
      test(
        `socket host: 16 probes that left in a burst are held, then the real reader connects as the 17th: it gets everything, written ${when} it connects`,
        { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' },
        async (t) => {
          const pipe = pipeFor(t, kind);
          const accepted: net.Socket[] = [];
          const realEmit = net.Server.prototype.emit as (...args: unknown[]) => boolean;
          t.mock.method(net.Server.prototype, 'emit', function (this: net.Server, ...args: unknown[]) {
            if (args[0] === 'connection') accepted.push(args[1] as net.Socket);
            return realEmit.apply(this, args);
          });
          let release!: () => void;
          const gate = new Promise<void>((resolve) => (release = resolve));
          const realNextPeer = SocketTransport.prototype.nextPeer;
          t.mock.method(SocketTransport.prototype, 'nextPeer', async function (this: SocketTransport, signal: AbortSignal) {
            await gate;
            return realNextPeer.call(this, signal);
          });
          const s = sender(t, kind, pipe);
          const errors: unknown[] = [];
          s.on('error', (err) => errors.push(err));
          const closed = closeOf(s);
          await withTimeout(s.connect(), SLOW, 'connect');
          await Promise.all(Array.from({ length: 16 }, () => leaves(pipe.path)));
          await waitFor('the host to see all 16 leave', () => accepted.length === 16 && accepted.every((c) => c.readableEnded));
          assert.equal(accepted.filter((c) => !c.destroyed).length, 16, 'the host holds all 16');
          const data = randomBytes(64 * KiB);
          if (when === 'before') {
            s.end(data);
            await turns(10);
          }
          const r = await reader(t, kind, pipe.path);
          const got = received(r);
          await turns(10);
          assert.equal(accepted.length, 17, 'the reader is the 17th connection');
          assert.equal(r.destroyed, false, 'it was let in');
          assert.equal(accepted.filter((c) => c.destroyed).length, 1, 'one that left was closed to make room');
          release();
          if (when === 'after') {
            await turns(10);
            s.end(data);
          }
          const all = await withTimeout(got, SLOW, 'data and EOF');
          assert.equal(all.length, data.length, 'every byte exactly once');
          assert.equal(sha256(all), sha256(data));
          await withTimeout(closed, SLOW, "'close'");
          assert.deepEqual(errors, []);
        },
      );
    }

    test(
      'socket host at its 16-connection cap: a reader turned away sees an empty stream that ends cleanly, without an error',
      { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const s = sender(t, kind, pipe);
        const errors: unknown[] = [];
        s.on('error', (err) => errors.push(err));
        await withTimeout(s.connect(), SLOW, 'connect');
        for (let i = 0; i < 16; i++) await reader(t, kind, pipe.path); // connections that stay
        await turns(10);
        const turnedAway = await reader(t, kind, pipe.path);
        const got = await withTimeout(received(turnedAway), SLOW, "the turned-away reader's end");
        assert.equal(got.length, 0, 'nothing, then a clean end-of-stream');
        assert.deepEqual(errors, []);
      },
    );

    test(
      'socket host at its 16-connection cap: a reader that half-closed and waits in the queue is closed to let a 17th in; it sees an empty stream, and the 17th gets the data',
      { skip: (kind !== 'socket' && 'socket hosts only: a FIFO has no probes') || noHalfClose },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const s = sender(t, kind, pipe);
        const errors: unknown[] = [];
        s.on('error', (err) => errors.push(err));
        const closed = closeOf(s);
        await withTimeout(s.connect(), SLOW, 'connect');
        const opened = once(s, 'open');
        const stays = [await reader(t, kind, pipe.path)]; // the sender's candidate: the others wait in the queue
        await withTimeout(opened, SLOW, "'open'");
        const half = await halfClosed(t, kind, pipe.path);
        const halfGot = received(half);
        for (let i = 0; i < 14; i++) stays.push(await reader(t, kind, pipe.path));
        await turns(10); // 16 held
        const r = await reader(t, kind, pipe.path);
        const got = received(r);
        assert.equal((await withTimeout(halfGot, SLOW, 'the half-closed reader closed by the host')).length, 0);
        assert.equal(r.destroyed, false, 'the 17th was let in');
        for (const c of stays) c.destroy();
        const data = randomBytes(64 * KiB);
        s.end(data);
        const all = await withTimeout(got, SLOW, 'data and EOF');
        assert.equal(sha256(all), sha256(data));
        await withTimeout(closed, SLOW, "'close'");
        assert.deepEqual(errors, []);
      },
    );

    test(
      "socket host: 16 connections held, the sender's 8 that left (fallbacks) and 8 that stay: the real reader, the 17th, is let in (the oldest fallback is closed for it) and gets everything once the others leave",
      { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const s = sender(t, kind, pipe);
        const errors: unknown[] = [];
        s.on('error', (err) => errors.push(err));
        const closed = closeOf(s);
        await withTimeout(s.connect(), SLOW, 'connect');
        for (let i = 0; i < 8; i++) {
          await leaves(pipe.path);
          await turns(4); // taken and watched: a fallback (the sender keeps 8)
        }
        const opened = once(s, 'open');
        const stays = [await reader(t, kind, pipe.path)];
        await withTimeout(opened, SLOW, "'open'");
        for (let i = 0; i < 7; i++) stays.push(await reader(t, kind, pipe.path));
        await turns(10);
        // the queue holds only connections that are still there: only the sender's fallbacks can make room
        const r = await reader(t, kind, pipe.path);
        const got = received(r);
        await turns(10);
        assert.equal(r.destroyed, false, 'the 17th was let in');
        for (const c of stays) c.destroy();
        const data = randomBytes(64 * KiB);
        s.end(data);
        const all = await withTimeout(got, SLOW, 'data and EOF');
        assert.equal(all.length, data.length, 'every byte exactly once');
        assert.equal(sha256(all), sha256(data));
        await withTimeout(closed, SLOW, "'close'");
        assert.deepEqual(errors, []);
      },
    );

    test(
      'socket host: a write while a fresh connection is in its probe watch, and the only candidate so far ended its side (a reader that half-closed), waits for the watch: the connection that is still there gets everything',
      { skip: (kind !== 'socket' && 'socket hosts only: a FIFO has no probes') || noHalfClose },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const s = sender(t, kind, pipe);
        const errors: unknown[] = [];
        s.on('error', (err) => errors.push(err));
        const closed = closeOf(s);
        await withTimeout(s.connect(), SLOW, 'connect');
        const first = await halfClosed(t, kind, pipe.path);
        await turns(4);
        const firstBytes = bytesOf(first);
        const firstClosed = closeOf(first);
        const watching = accepted(t);
        const second = net.connect({ path: pipe.path });
        second.on('error', () => {});
        t.after(() => second.destroy());
        const got = received(second);
        await withTimeout(watching, SLOW, 'the second connection to be accepted');
        const data = randomBytes(64 * KiB);
        s.end(data);
        const all = await withTimeout(got, SLOW, 'data and EOF on the connection that is still there');
        assert.equal(all.length, data.length, 'every byte exactly once');
        assert.equal(sha256(all), sha256(data));
        await withTimeout(firstClosed, SLOW, 'the half-closed one closed');
        assert.equal(firstBytes(), 0, 'the half-closed one got nothing');
        await withTimeout(closed, SLOW, "'close'");
        assert.deepEqual(errors, []);
      },
    );

    test(
      'socket host, openTimeout: once past the deadline, the reader leaving just after a fresh connection arrived is no ETIMEDOUT: the fresh one is watched first, counts, and gets everything',
      { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const openTimeout = 1000;
        const s = sender(t, kind, pipe, { openTimeout });
        const errors: unknown[] = [];
        s.on('error', (err) => errors.push(err));
        const closed = closeOf(s);
        const started = Date.now();
        await withTimeout(s.connect(), SLOW, 'connect');
        const opened = once(s, 'open');
        const first = await reader(t, kind, pipe.path);
        await withTimeout(opened, SLOW, "'open'");
        await sleep(Math.max(0, started + openTimeout + 300 - Date.now())); // past the deadline: it was the reader
        assert.deepEqual(errors, []);
        const watching = accepted(t);
        const second = net.connect({ path: pipe.path });
        second.on('error', () => {});
        t.after(() => second.destroy());
        const got = received(second);
        await withTimeout(watching, SLOW, 'the second connection to be accepted');
        first.destroy();
        await withTimeout(closeOf(first), SLOW, "the first reader's close");
        await turns(6);
        assert.deepEqual(errors, [], 'no ETIMEDOUT: the fresh connection was there');
        const data = randomBytes(64 * KiB);
        s.end(data);
        const all = await withTimeout(got, SLOW, 'data and EOF on the fresh connection');
        assert.equal(all.length, data.length, 'every byte exactly once');
        assert.equal(sha256(all), sha256(data));
        await withTimeout(closed, SLOW, "'close'");
        assert.deepEqual(errors, []);
      },
    );

    test(
      "socket host, openTimeout: the deadline passing while the first connection is still in its probe watch (no 'open' yet) is no ETIMEDOUT: the connection counts, and gets everything",
      { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' },
      async (t) => {
        // the openTimeout's timer is mocked, so it fires exactly when the test says; the watch's turns are real
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const pipe = pipeFor(t, kind);
        const openTimeout = 1000;
        const s = sender(t, kind, pipe, { openTimeout });
        const errors: unknown[] = [];
        s.on('error', (err) => errors.push(err));
        const closed = closeOf(s);
        await s.connect();
        const watching = accepted(t);
        const r = net.connect({ path: pipe.path });
        r.on('error', () => {});
        t.after(() => r.destroy());
        const got = received(r);
        await watching; // in its probe watch
        assert.equal(s.state, 'waiting');
        t.mock.timers.tick(openTimeout);
        await turns(4);
        assert.deepEqual(errors.map(codeOf), [], 'no ETIMEDOUT: a connection was in its probe watch');
        assert.equal(s.state, 'open');
        const data = randomBytes(64 * KiB);
        s.end(data);
        const all = await got;
        assert.equal(all.length, data.length, 'every byte exactly once');
        assert.equal(sha256(all), sha256(data));
        await closed;
        assert.deepEqual(errors, []);
      },
    );

    // Past the deadline, every connection the host already holds gets its probe watch before ETIMEDOUT, up to the
    // 16-connection cap: a probe (or a reader that half-closed) queued in front of the real reader must not cost it its
    // session. Ten that half-closed: more than the 8 fallbacks kept, so the oldest are closed while the later ones are
    // watched, and the reader's is the 11th watch since the deadline check found no connection that stays.
    const inFrontOfReader = [
      { name: 'a probe that left', half: false, n: 1 },
      { name: 'a reader that half-closed', half: true, n: 1 },
      { name: 'ten readers that half-closed', half: true, n: 10 },
    ] as const;
    for (const { name, half, n } of inFrontOfReader) {
      test(
        `socket host, openTimeout: a connection that stays is the candidate at the deadline, with ${name} and then the real reader waiting behind it; when it leaves, no ETIMEDOUT: the reader gets everything`,
        { skip: (kind !== 'socket' && 'socket hosts only: a FIFO has no probes') || (half && noHalfClose) },
        async (t) => {
          // the openTimeout's timer is mocked, so the deadline passes exactly when the test says; the watches' turns
          // and the connections are real
          t.mock.timers.enable({ apis: ['setTimeout'] });
          const pipe = pipeFor(t, kind);
          const openTimeout = 100;
          const s = sender(t, kind, pipe, { openTimeout });
          const errors: unknown[] = [];
          s.on('error', (err) => errors.push(err));
          const closed = closeOf(s);
          let taken = 0;
          const realNextPeer = SocketTransport.prototype.nextPeer;
          t.mock.method(SocketTransport.prototype, 'nextPeer', function (this: SocketTransport, signal: AbortSignal) {
            return realNextPeer.call(this, signal).then((peer) => {
              taken++;
              return peer;
            });
          });
          await s.connect();
          const opened = once(s, 'open');
          const lingering = await reader(t, kind, pipe.path); // 1. connects and stays, without reading
          await opened;
          for (let i = 0; i < n; i++) {
            if (half) await halfClosed(t, kind, pipe.path); // 2. waits in the host's queue
            else await leaves(pipe.path);
          }
          const r = await reader(t, kind, pipe.path); // 3. waits behind it
          const got = received(r);
          await turns(10);
          assert.equal(taken, 1, 'the sender holds the lingering connection; the others wait');
          t.mock.timers.tick(openTimeout + 30); // 4. past the deadline, the lingering connection still there
          await turns(4);
          assert.deepEqual(errors, [], 'the lingering connection counted as the reader at the deadline');
          lingering.destroy(); // 5. it leaves before anything was written
          const until = Date.now() + SLOW;
          while (taken < n + 2 && errors.length === 0 && Date.now() < until) await turns(1);
          await turns(2 * 3); // the reader's watch is over
          assert.deepEqual(errors.map(codeOf), [], 'no ETIMEDOUT: the reader was held since before the deadline');
          assert.equal(taken, n + 2, 'every waiting connection was taken');
          const data = randomBytes(64 * KiB); // 6.
          s.end(data);
          const all = await got;
          assert.equal(all.length, data.length, 'every byte exactly once');
          assert.equal(sha256(all), sha256(data));
          await closed;
          assert.deepEqual(errors, []);
        },
      );
    }

    /** Counts the connections the sender takes from its transport from now on. Restored when the test ends. */
    function countTaken(t: TestContext): () => number {
      let taken = 0;
      const realNextPeer = SocketTransport.prototype.nextPeer;
      t.mock.method(SocketTransport.prototype, 'nextPeer', function (this: SocketTransport, signal: AbortSignal) {
        return realNextPeer.call(this, signal).then((peer) => {
          taken++;
          return peer;
        });
      });
      return () => taken;
    }

    test(
      'socket host, openTimeout: once past the deadline, probes waiting in a row when the reader leaves each get their watch, then ETIMEDOUT comes',
      { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const openTimeout = 1000;
        const s = sender(t, kind, pipe, { openTimeout });
        const errored = new Promise<unknown>((resolve) => s.once('error', resolve));
        const closed = closeOf(s);
        const taken = countTaken(t);
        const started = Date.now();
        await withTimeout(s.connect(), SLOW, 'connect');
        const opened = once(s, 'open');
        const r = await reader(t, kind, pipe.path);
        await withTimeout(opened, SLOW, "'open'");
        await sleep(Math.max(0, started + openTimeout + 300 - Date.now())); // past the deadline: it was the reader
        // while the reader is the sender's candidate it takes no more: these wait in the host's queue
        for (let i = 0; i < 10; i++) await leaves(pipe.path);
        await turns(10);
        assert.equal(taken(), 1, 'only the reader was taken so far');
        r.destroy();
        const err = await withTimeout(errored, SLOW, "'error' once the reader has left");
        assert.ok(isCode('ETIMEDOUT')(err));
        assert.equal(taken() - 1, 10, 'every connection that was waiting got its watch first');
        await withTimeout(closed, SLOW, "'close'");
      },
    );

    test(
      'socket host, openTimeout: once past the deadline and the reader gone, a steady stream of probes puts ETIMEDOUT off for at most 16 watches',
      { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const openTimeout = 1000;
        const s = sender(t, kind, pipe, { openTimeout });
        let failed = false;
        const errored = new Promise<unknown>((resolve) =>
          s.once('error', (err) => {
            failed = true;
            resolve(err);
          }),
        );
        const closed = closeOf(s);
        const taken = countTaken(t);
        const started = Date.now();
        await withTimeout(s.connect(), SLOW, 'connect');
        const opened = once(s, 'open');
        const r = await reader(t, kind, pipe.path);
        await withTimeout(opened, SLOW, "'open'");
        await sleep(Math.max(0, started + openTimeout + 300 - Date.now())); // past the deadline: it was the reader
        // a probe every turn from the moment the reader leaves, until the sender fails (or 300 of them)
        const probes: Promise<void>[] = [];
        r.destroy();
        while (!failed && probes.length < 300) {
          probes.push(leaves(pipe.path).catch(() => {}));
          await turns(1);
        }
        const err = await withTimeout(errored, SLOW, "'error' under the stream of probes");
        assert.ok(isCode('ETIMEDOUT')(err));
        const watched = taken() - 1;
        t.diagnostic(`${probes.length} probes sent, ${watched} taken and watched before ETIMEDOUT`);
        // 16 watches put it off; the 17th, already taken, no longer does
        assert.ok(watched <= 17, `${watched} probes were watched before ETIMEDOUT`);
        assert.ok(probes.length > watched, 'probes were still arriving when it came');
        await Promise.all(probes);
        await withTimeout(closed, SLOW, "'close'");
      },
    );

    test(
      'socket host, openTimeout: a reader that stays past the deadline and then leaves before anything was written: ETIMEDOUT at once',
      { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const openTimeout = 1500;
        const s = sender(t, kind, pipe, { openTimeout });
        const errored = new Promise<unknown>((resolve) => s.once('error', resolve));
        let errors = 0;
        s.on('error', () => errors++);
        const closed = closeOf(s);
        const started = Date.now();
        await withTimeout(s.connect(), SLOW, 'connect');
        const opened = once(s, 'open');
        const r = await reader(t, kind, pipe.path);
        await withTimeout(opened, SLOW, "'open'");
        await sleep(Math.max(0, started + openTimeout + 300 - Date.now())); // past the deadline: it was the reader
        assert.equal(errors, 0);
        assert.equal(s.state, 'open');
        const left = Date.now();
        r.destroy();
        const err = await withTimeout(errored, SLOW, "'error' once the reader has left");
        assert.ok(isCode('ETIMEDOUT')(err));
        assert.ok(Date.now() - left < 1000, `failed ${Date.now() - left} ms after the reader left`);
        await withTimeout(closed, SLOW, "'close'");
      },
    );

    test(
      "socket host, openTimeout: a probe that leaves, then the real reader: 'open' for the reader without anything written, which then gets every byte once, no error",
      { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const s = sender(t, kind, pipe, { openTimeout: 5_000 });
        const errors: unknown[] = [];
        s.on('error', (err) => errors.push(err));
        let readerComing = false;
        let openForProbe = false;
        s.on('open', () => (openForProbe ||= !readerComing));
        const closed = closeOf(s);
        await withTimeout(s.connect(), SLOW, 'connect');
        const probe = net.connect({ path: pipe.path });
        probe.on('error', () => {});
        await withTimeout(once(probe, 'connect'), SLOW, 'the probe to connect');
        probe.destroy();
        await withTimeout(closeOf(probe), SLOW, "the probe's close");
        await turns(4); // the sender has seen it leave
        // the real reader; nothing has been written yet, so only the sender's own watch can tell it from the probe
        readerComing = true;
        const r = await reader(t, kind, pipe.path);
        await withTimeout(once(s, 'open'), SLOW, "'open' for the real reader");
        // Windows sees a client leave through the I/O completion port, possibly after the probe check: 'open' may come
        if (!isWindows) assert.equal(openForProbe, false, "the probe gave 'open'");
        const got = received(r);
        const data = randomBytes(256 * KiB);
        s.end(data);
        const all = await withTimeout(got, SLOW, 'data and EOF');
        assert.equal(all.length, data.length, 'every byte exactly once');
        assert.equal(sha256(all), sha256(data));
        await withTimeout(closed, SLOW, "'close'");
        assert.deepEqual(errors, []);
      },
    );
  });
}

test('getWritableStream() returns the sender; passing options emits one DeprecationWarning', (t) => {
  const warn = t.mock.method(process as unknown as { emitWarning(...args: unknown[]): void }, 'emitWarning', () => {});
  const pipe = new NamedPipe('unused');
  const s = new Sender(pipe);
  const s2 = new Sender(pipe);
  t.after(() => {
    s.destroy();
    s2.destroy();
  });
  assert.equal(s.getWritableStream(), s);
  assert.equal(warn.mock.callCount(), 0, 'no warning without options');
  assert.equal(s.getWritableStream({ highWaterMark: 1 }), s);
  assert.equal(s.getWritableStream({}), s);
  assert.equal(s2.getWritableStream({ encoding: 'utf8' }), s2);
  assert.equal(warn.mock.callCount(), 1, 'once per process');
  assert.deepEqual(warn.mock.calls[0].arguments, [
    'getWritableStream() options are ignored in v3; the Sender is the stream',
    'DeprecationWarning',
    'NAMED_PIPES_DEP0001',
  ]);
});

test('invalid options or pipe throw a TypeError synchronously; unknown option keys are ignored', () => {
  const pipe = new NamedPipe('unused');
  const bad: unknown[] = [
    'options',
    42,
    { create: 'yes' },
    { create: 1 },
    { openTimeout: 0 },
    { openTimeout: -5 },
    { openTimeout: Number.NaN },
    { openTimeout: Number.POSITIVE_INFINITY },
    { openTimeout: '100' },
    { openTimeout: 2 ** 31 },
    { signal: {} },
    { signal: 'abort' },
    { transport: 'tcp' },
    { highWaterMark: -1 },
    { highWaterMark: 'big' },
  ];
  for (const opts of bad) {
    assert.throws(() => new Sender(pipe, opts as EndpointOptions), TypeError, `options ${JSON.stringify(opts)}`);
  }
  const badPipes: unknown[] = [undefined, null, 'p', { path: 1, mode: 0o600 }, { path: '', mode: 0o600 }, { path: 'a\0b', mode: 0o600 }, { path: 'p' }, { path: 'p', mode: -1 }, { path: 'p', mode: 1.5 }];
  for (const p of badPipes) {
    assert.throws(() => new Sender(p as unknown as NamedPipe), TypeError, `pipe ${JSON.stringify(p)}`);
  }
  const ok = [
    undefined,
    null,
    {},
    { create: true },
    { create: false },
    { create: 'auto', openTimeout: 1, signal: new AbortController().signal, transport: 'socket', highWaterMark: 1 },
    { transport: 'fifo', openTimeout: 2 ** 31 - 1, highWaterMark: 0, somethingElse: true },
  ];
  for (const opts of ok) {
    const s = new Sender(pipe, opts as EndpointOptions);
    assert.equal(s.state, 'idle');
    s.destroy();
  }
});

test("a throwing 'connected' or 'open' listener surfaces as an uncaught exception; the sender keeps working", async () => {
  const sender = JSON.stringify(path.resolve(__dirname, '../src/sender'));
  // The Windows pipe name goes in through JSON.stringify: written into this template literal as is, its backslashes
  // would be unescaped twice, and the child would listen on '\.pipe', a newline and 'p-throw…' (EACCES on Windows 10).
  const r = await runNode(`
    const fs = require('node:fs'), net = require('node:net'), os = require('node:os'), path = require('node:path');
    const { Sender } = require(${sender});
    process.on('uncaughtException', (err) => console.log('uncaught ' + err.message));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'np-'));
    process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
    const p = process.platform === 'win32' ? ${JSON.stringify('\\\\.\\pipe\\np-throw-')} + process.pid : path.join(dir, 's.sock');
    (async () => {
      const s = new Sender({ path: p, mode: 0o600 }, { transport: 'socket' });
      s.on('connected', () => { throw new Error('from connected'); });
      s.on('open', () => { throw new Error('from open'); });
      s.on('error', (err) => console.log('stream error ' + err.message));
      await s.connect();
      console.log('connected ' + s.state);
      const c = net.connect({ path: p });
      let got = '';
      c.on('data', (d) => (got += d));
      c.on('end', () => console.log('got ' + got));
      s.end('data');
      s.on('close', () => console.log('closed'));
    })().catch((err) => console.log('rejected ' + err.message));
  `);
  assert.equal(r.timedOut, false, r.stderr);
  const lines = r.stdout.trim().split('\n').sort();
  assert.deepEqual(lines, ['closed', 'connected waiting', 'got data', 'uncaught from connected', 'uncaught from open'], r.stdout + r.stderr);
});

