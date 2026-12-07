import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { Writable, finished, type Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { EndpointOptions } from '../src/endpoint';
import type { NamedPipeError } from '../src/errors';
import { mkfifo } from '../src/mkfifo';
import { lingered } from '../src/cleanup';
import { NamedPipe } from '../src/pipe';
import { Receiver } from '../src/receiver';
import { Sender } from '../src/sender';
// The real module object: the endpoint looks createTransport up on it at call time, so a spy on it sees every transport.
import transports = require('../src/transport/index');
import {
  KiB,
  MiB,
  SLOW,
  assertNoLeaks,
  closeOf,
  collect,
  collecting,
  fsIdle,
  isCode,
  isWindows,
  noFifos,
  onDisk,
  fdBaseline,
  openFds,
  PIN_FDS,
  pipeFor,
  runNode,
  shell,
  snapshot,
  tmpDir,
  turns,
  waitFor,
  withTimeout,
  type Kind,
} from './helpers';

const { O_WRONLY, O_NONBLOCK } = fs.constants;

/** Number of pipe handles (sockets and servers, client or server side) open in this process. */
function pipeHandles(): number {
  return process.getActiveResourcesInfo().filter((name) => name === 'PipeWrap').length;
}
/** The most one socket read delivers (libuv reads into 64 KiB buffers). */
const ONE_READ = 64 * KiB;

function sha256(b: Buffer): string {
  return createHash('sha256').update(b).digest('hex');
}

/** A Receiver on `pipe` over `kind`, destroyed when the test ends. */
function receiver(t: TestContext, kind: Kind, pipe: NamedPipe, opts: EndpointOptions = {}): Receiver {
  const r = new Receiver(pipe, { transport: kind, ...opts });
  t.after(() => r.destroy());
  return r;
}

/** Runs `fn` with NAMED_PIPES_EOF_GUARD (read at construction) set to `value` (undefined: unset), then restores it. */
function withEofGuardEnv<T>(value: string | undefined, fn: () => T): T {
  const saved = process.env.NAMED_PIPES_EOF_GUARD;
  const set = (v: string | undefined) => {
    if (v === undefined) delete process.env.NAMED_PIPES_EOF_GUARD;
    else process.env.NAMED_PIPES_EOF_GUARD = v;
  };
  set(value);
  try {
    return fn();
  } finally {
    set(saved);
  }
}

/**
 * Attaches a raw writer (the role ffmpeg plays): a non-blocking write-only FIFO open wrapped in a net.Socket, or a
 * client connection to the socket host. Its errors are ignored (tests that care see missing data). Destroyed when the
 * test ends.
 */
async function writer(t: TestContext, kind: Kind, p: string): Promise<net.Socket> {
  let sock: net.Socket;
  if (kind === 'fifo') {
    const fd = await new Promise<number>((resolve, reject) =>
      fs.open(p, O_WRONLY | O_NONBLOCK, (err, fd) => (err ? reject(err) : resolve(fd))),
    );
    sock = new net.Socket({ fd, readable: false, writable: true });
    sock.on('error', () => {});
  } else {
    sock = net.connect({ path: p });
    sock.on('error', () => {});
    await withTimeout(once(sock, 'connect'), SLOW, `connect to ${p}`);
  }
  t.after(() => sock.destroy());
  return sock;
}

/** A client that connects to the socket host and leaves without writing (Windows: what fs.stat() on the path does). */
async function probe(p: string): Promise<void> {
  const sock = net.connect({ path: p });
  sock.on('error', () => {});
  sock.once('connect', () => sock.destroy());
  await withTimeout(closeOf(sock), SLOW, "the probe's close");
}

interface RawServer {
  close(): Promise<void>;
}

/**
 * A raw socket server at `p`, for a receiver to join (the role a pipe-server program plays); `serve` gets each
 * connection. Closed with its connections when the test ends; `close()` does it earlier and waits.
 */
async function rawServer(t: TestContext, p: string, serve: (conn: net.Socket) => void): Promise<RawServer> {
  const conns: net.Socket[] = [];
  const srv = net.createServer((conn) => {
    conn.on('error', () => {});
    conns.push(conn);
    serve(conn);
  });
  srv.listen({ path: p });
  await withTimeout(once(srv, 'listening'), SLOW, `listen on ${p}`);
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> =>
    (closing ??= new Promise<void>((resolve) => {
      srv.close(() => resolve());
      for (const c of conns) c.destroy();
    }));
  t.after(close);
  return { close };
}

/** Records every peer the endpoints' transports hand out (a spy on createTransport); for injecting peer failures. */
function peerSpy(t: TestContext): Duplex[] {
  const peers: Duplex[] = [];
  const real = transports.createTransport;
  t.mock.method(transports, 'createTransport', (...args: Parameters<typeof real>) => {
    const tr = real(...args);
    const next = tr.nextPeer.bind(tr);
    tr.nextPeer = async (signal: AbortSignal) => {
      const peer = await next(signal);
      peers.push(peer);
      return peer;
    };
    return tr;
  });
  return peers;
}

/** What a reset connection reports. */
function resetError(): NodeJS.ErrnoException {
  return Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET', syscall: 'read', errno: -104 });
}

/** A Writable that keeps what it gets. */
function sinkInto(chunks: Buffer[]): Writable {
  return new Writable({
    write(chunk: Buffer, _encoding, cb) {
      chunks.push(chunk);
      cb();
    },
  });
}

for (const kind of ['fifo', 'socket'] as const) {
  describe(`Receiver over ${kind}`, { skip: kind === 'fifo' && noFifos }, () => {
    test("create:false (the default) rejects ENOENT on a missing path; no 'error' event", async (t) => {
      const pipe = pipeFor(t, kind);
      const r = receiver(t, kind, pipe);
      let errors = 0;
      r.on('error', () => errors++);
      const closed = closeOf(r);
      await assert.rejects(r.connect(), isCode('ENOENT'));
      await withTimeout(closed, SLOW, "'close'");
      await turns();
      assert.equal(errors, 0, "a rejected connect() emits no 'error'");
      assert.equal(r.state, 'closed');
      assert.equal(r.isConnected(), false);
      if (!isWindows) assert.equal(onDisk(pipe.path), false, 'nothing was created');
    });

    // The other tests read with 'data' events (collect()); this is the one that reads with for await, as users may.
    test('for await over a receiver gets every byte in order, then ends', async (t) => {
      const pipe = pipeFor(t, kind);
      const r = receiver(t, kind, pipe, { create: true });
      await withTimeout(r.connect(), SLOW, 'connect');
      const w = await writer(t, kind, pipe.path);
      const data = randomBytes(MiB + 3);
      w.end(data);
      const read = (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of r) chunks.push(chunk as Buffer);
        return Buffer.concat(chunks);
      })();
      const all = await withTimeout(read, SLOW, 'for await');
      assert.equal(all.length, data.length);
      assert.equal(sha256(all), sha256(data));
    });

    test('create:true hosts the pipe; connect resolves with no writer; state waiting', async (t) => {
      const pipe = pipeFor(t, kind);
      const r = receiver(t, kind, pipe, { create: true });
      let opened = 0;
      r.on('open', () => opened++);
      assert.equal(r.state, 'idle');
      assert.equal(r.isConnected(), false);
      assert.equal(r.getPipe(), pipe);
      const p = r.connect();
      assert.equal(r.connect(), p, 'the same promise on every call');
      assert.equal(r.state, 'connecting');
      assert.equal(await withTimeout(p, SLOW, 'connect'), r, 'connect() resolves with the receiver');
      assert.equal(r.state, 'waiting');
      assert.equal(r.isConnected(), true);
      if (!isWindows) {
        const st = fs.lstatSync(pipe.path);
        assert.ok(kind === 'fifo' ? st.isFIFO() : st.isSocket(), 'the pipe exists for the writer to open');
      }
      await sleep(100);
      assert.equal(r.state, 'waiting', 'still waiting: no writer');
      assert.equal(opened, 0);
    });

    test('data written before any consumer is not lost: 1 MiB, read 300 ms later, sha256 equal', async (t) => {
      const pipe = pipeFor(t, kind);
      const r = receiver(t, kind, pipe, { create: true });
      await withTimeout(r.connect(), SLOW, 'connect');
      const w = await writer(t, kind, pipe.path);
      const data = randomBytes(MiB);
      w.end(data);
      await waitFor('the first byte', () => r.state === 'open');
      await sleep(300);
      assert.ok(r.readableLength > 0, 'data waits in the receiver');
      assert.ok(
        r.readableLength <= r.readableHighWaterMark + ONE_READ,
        `the receiver buffered ${r.readableLength} bytes: more than highWaterMark (${r.readableHighWaterMark}) + one read`,
      );
      const got = await withTimeout(collect(r), SLOW, 'all data and EOF');
      assert.equal(got.length, MiB);
      assert.equal(sha256(got), sha256(data));
    });

    test("'open' fires on the first byte, before it is delivered; openTimeout ends then", async (t) => {
      const pipe = pipeFor(t, kind);
      const r = receiver(t, kind, pipe, { create: true, openTimeout: 2000 });
      const errors: unknown[] = [];
      r.on('error', (err) => errors.push(err));
      const events: string[] = [];
      r.on('open', () => events.push(`open (${r.state})`));
      const started = Date.now();
      await withTimeout(r.connect(), SLOW, 'connect');
      const w = await writer(t, kind, pipe.path);
      await sleep(200);
      assert.equal(r.state, 'waiting', 'a writer that has sent nothing is not seen yet');
      assert.deepEqual(events, [] as string[]);
      r.on('data', (c: Buffer) => events.push(`data ${c.toString()}`));
      w.write('x');
      await waitFor('the first chunk', () => events.length >= 2);
      assert.deepEqual(events, ['open (open)', 'data x'], "'open' first, in state open");
      await sleep(Math.max(0, started + 2300 - Date.now())); // past the deadline it had
      assert.deepEqual(errors, []);
      assert.equal(r.state, 'open');
      const ended = once(r, 'end');
      w.end('yz');
      await withTimeout(ended, SLOW, "'end'");
      assert.deepEqual(events, ['open (open)', 'data x', 'data yz'], "'open' only once");
    });

    // 1000 ms: long enough for a heavily loaded machine to create the pipe (mkfifo is a child process) before it expires
    test("openTimeout 1000 with no writer → 'error' ETIMEDOUT after connect resolved; the hosted pipe is removed", async (t) => {
      const pipe = pipeFor(t, kind);
      const r = receiver(t, kind, pipe, { create: true, openTimeout: 1000 });
      const events: string[] = [];
      const errored = new Promise<unknown>((resolve) =>
        r.once('error', (err) => {
          events.push('error');
          resolve(err);
        }),
      );
      const closed = closeOf(r).then(() => events.push('close'));
      const started = Date.now();
      await withTimeout(r.connect(), SLOW, 'connect');
      assert.equal(r.state, 'waiting');
      const err = await withTimeout(errored, SLOW, "'error'");
      assert.ok(isCode('ETIMEDOUT')(err));
      assert.ok(Date.now() - started >= 990, `timed out after ${Date.now() - started} ms`);
      await withTimeout(closed, SLOW, "'close'");
      assert.deepEqual(events, ['error', 'close']);
      assert.equal(r.state, 'closed');
      if (!isWindows) assert.equal(onDisk(pipe.path), false, 'the host removed its pipe');
    });

    test("fifo join: openTimeout 1000 with no writer → 'error' ETIMEDOUT; the joined FIFO is kept", { skip: kind !== 'fifo' && 'FIFOs only: a socket join connects at once' }, async (t) => {
      const pipe = pipeFor(t, kind);
      await mkfifo(pipe.path, 0o600);
      const r = receiver(t, kind, pipe, { openTimeout: 1000 });
      const errored = once(r, 'error');
      const closed = closeOf(r);
      await withTimeout(r.connect(), SLOW, 'connect');
      assert.equal(r.state, 'waiting');
      const [err] = await withTimeout(errored, SLOW, "'error'");
      assert.ok(isCode('ETIMEDOUT')(err));
      await withTimeout(closed, SLOW, "'close'");
      assert.ok(fs.lstatSync(pipe.path).isFIFO(), 'a joining receiver never removes the FIFO');
    });

    test(
      "socket join: 'open' fires once connected, before any data, and ends the openTimeout; then data and 'end'",
      { skip: kind !== 'socket' && 'sockets only: a FIFO reader cannot see a writer before its first byte' },
      async (t) => {
        const pipe = pipeFor(t, kind);
        let conn: ((c: net.Socket) => void) | undefined;
        const connected = new Promise<net.Socket>((resolve) => (conn = resolve));
        const server = await rawServer(t, pipe.path, (c) => conn?.(c));
        // generous, so that a slow machine still connects in time; the test then waits until well past it
        const openTimeout = 1500;
        const r = receiver(t, kind, pipe, { openTimeout });
        const errors: unknown[] = [];
        r.on('error', (err) => errors.push(err));
        const opened = once(r, 'open');
        const closed = closeOf(r);
        const started = Date.now();
        await withTimeout(r.connect(), SLOW, 'connect');
        await withTimeout(opened, SLOW, "'open'");
        assert.equal(r.state, 'open');
        const c = await withTimeout(connected, SLOW, 'the connection');
        await sleep(Math.max(0, started + openTimeout + 300 - Date.now())); // past the openTimeout
        assert.deepEqual(errors, []);
        const got = collecting(r);
        c.end('hello');
        assert.equal((await withTimeout(got, SLOW, 'data and EOF')).toString(), 'hello');
        await withTimeout(closed, SLOW, "'close'");
        if (!isWindows) assert.equal(onDisk(pipe.path), true, 'a joining receiver never removes the pipe');
        await server.close();
      },
    );

    test("socket join: a host that closes without writing → an empty stream with 'open' then 'end'", { skip: kind !== 'socket' && 'sockets only: a FIFO receiver always hosts or joins a FIFO, never a server' }, async (t) => {
      const pipe = pipeFor(t, kind);
      await rawServer(t, pipe.path, (c) => c.end());
      const r = receiver(t, kind, pipe);
      const events: string[] = [];
      r.on('open', () => events.push('open'));
      r.on('data', () => events.push('data'));
      r.on('end', () => events.push('end'));
      const closed = closeOf(r);
      await withTimeout(r.connect(), SLOW, 'connect');
      await withTimeout(closed, SLOW, "'close'");
      assert.deepEqual(events, ['open', 'end']);
    });

    test(
      "fifo: a writer that opens and closes without writing → an empty stream with 'open' then 'end' (no eofGuard); with eofGuard, or on macOS, it is not seen",
      { skip: kind !== 'fifo' && "FIFOs only: the eofGuard is a FIFO receiver's" },
      async (t) => {
        for (const env of ['0', '1', undefined]) {
          const guard = env === '1' || (env === undefined && process.platform !== 'linux');
          const label = `NAMED_PIPES_EOF_GUARD=${env ?? '(unset)'}, eofGuard ${guard ? 'on' : 'off'}`;
          // macOS: before the first byte, a writer that left looks like no writer yet, guard or not
          const seen = !guard && process.platform !== 'darwin';
          const pipe = pipeFor(t, kind);
          const r = withEofGuardEnv(env, () => receiver(t, kind, pipe, { create: true }));
          const events: string[] = [];
          r.on('open', () => events.push('open'));
          r.on('data', () => events.push('data'));
          r.on('end', () => events.push('end'));
          const closed = closeOf(r);
          await withTimeout(r.connect(), SLOW, `${label}: connect`);
          fs.closeSync(fs.openSync(pipe.path, O_WRONLY | O_NONBLOCK));
          if (!seen) {
            await sleep(300);
            assert.deepEqual(events, [] as string[], `${label}: the writer is not seen`);
            assert.equal(r.state, 'waiting', label);
            r.destroy();
          } else {
            await waitFor(`${label}: 'end'`, () => events.includes('end'));
            assert.deepEqual(events, ['open', 'end'], label);
          }
          await withTimeout(closed, SLOW, `${label}: 'close'`);
          assert.equal(onDisk(pipe.path), false, `${label}: the host removed its FIFO`);
        }
      },
    );

    test(
      "fifo + eofGuard forced (NAMED_PIPES_EOF_GUARD=1): an early writer-less EOF is suppressed; data then 'end' are delivered",
      { skip: kind !== 'fifo' && "FIFOs only: the eofGuard is a FIFO receiver's" },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const r = withEofGuardEnv('1', () => receiver(t, kind, pipe, { create: true }));
        const events: string[] = [];
        r.on('open', () => events.push('open'));
        r.on('data', (c: Buffer) => events.push(`data ${c.toString()}`));
        r.on('end', () => events.push('end'));
        const closed = closeOf(r);
        await withTimeout(r.connect(), SLOW, 'connect');
        fs.closeSync(fs.openSync(pipe.path, O_WRONLY | O_NONBLOCK));
        await sleep(300);
        assert.deepEqual(events, [] as string[], 'no EOF while nobody has written');
        assert.equal(r.state, 'waiting');
        // a writer process that writes and exits: its close is the EOF, now that the guard is gone
        const exited = shell(t, 'printf "$2" > "$1"', pipe.path, 'hello');
        await waitFor("'end'", () => events.includes('end'));
        assert.deepEqual(events, ['open', 'data hello', 'end']);
        assert.equal(await withTimeout(exited, SLOW, 'writer exit'), 0);
        await withTimeout(closed, SLOW, "'close'");
      },
    );

    // The eofGuard opens the FIFO for writing too, so it needs write permission (the default on macOS and the BSDs).
    test(
      'fifo + eofGuard forced (NAMED_PIPES_EOF_GUARD=1) on a FIFO without write permission: connect() rejects EACCES, without an error event or a leaked fd; a FIFO it created is removed, a joined one kept',
      {
        skip:
          (kind !== 'fifo' && 'FIFOs only: the eofGuard is a FIFO receiver\'s') ||
          (process.getuid?.() === 0 && 'root bypasses permission checks'),
      },
      async (t) => {
        const dir = tmpDir(t);
        const before = await snapshot();
        const fdsBefore = await fdBaseline();
        const errors: unknown[] = [];
        // hosting: it creates the FIFO read-only (0o400), so the guard's write open fails
        const hosted = new NamedPipe(path.join(dir, 'hosted'), 0o400);
        const host = withEofGuardEnv('1', () => receiver(t, kind, hosted, { create: true }));
        host.on('error', (err) => errors.push(err));
        await assert.rejects(withTimeout(host.connect(), SLOW, 'connect (host)'), isCode('EACCES'));
        assert.equal(fs.existsSync(hosted.path), false, 'the FIFO it created is removed');
        // joining your own read-only FIFO: refused the same way, and the FIFO is left alone
        const joined = new NamedPipe(path.join(dir, 'joined'), 0o400);
        await mkfifo(joined.path, 0o400);
        const join = withEofGuardEnv('1', () => receiver(t, kind, joined, { create: false }));
        join.on('error', (err) => errors.push(err));
        await assert.rejects(withTimeout(join.connect(), SLOW, 'connect (join)'), isCode('EACCES'));
        assert.ok(fs.lstatSync(joined.path).isFIFO(), 'the joined FIFO is kept');
        // without the guard, read permission is enough
        const plain = withEofGuardEnv('0', () => receiver(t, kind, joined, { create: false }));
        await withTimeout(plain.connect(), SLOW, 'connect (no guard)');
        plain.destroy();
        await withTimeout(closeOf(plain), SLOW, "'close'");
        await turns();
        assert.deepEqual(errors, []);
        // the hosted FIFO was removed before any writer came: its read end stays open a moment, for one on its way
        await lingered();
        if (fdsBefore !== undefined) assert.equal(openFds(), fdsBefore, 'no fd left open');
        await fsIdle();
        await assertNoLeaks(before);
      },
    );

    test(
      "NAMED_PIPES_EOF_GUARD: '1' forces the eofGuard on, '0' off, anything else means the platform default",
      {
        skip:
          (kind !== 'fifo' && "FIFOs only: the eofGuard is a FIFO receiver's") ||
          (openFds() === undefined && 'needs the list of open fds (/proc/self/fd or /dev/fd)'),
      },
      async (t) => {
        const byDefault = process.platform !== 'linux';
        const cases: [string | undefined, boolean][] = [
          ['1', true],
          ['0', false],
          ['yes', byDefault],
          ['', byDefault],
          [undefined, byDefault],
        ];
        for (const [env, guard] of cases) {
          const label = `NAMED_PIPES_EOF_GUARD=${env === undefined ? '(unset)' : JSON.stringify(env)}`;
          const pipe = pipeFor(t, kind);
          const r = withEofGuardEnv(env, () => receiver(t, kind, pipe, { create: true }));
          const fds0 = (await fdBaseline()) ?? 0;
          await withTimeout(r.connect(), SLOW, `${label}: connect`);
          // plus the pin on the FIFO the receiver created
          const ends = guard ? 2 : 1;
          assert.equal((openFds() ?? 0) - fds0, ends + PIN_FDS, `${label}: ${guard ? 'read end + guard' : 'read end only'}`);
          const closed = closeOf(r);
          r.destroy();
          await withTimeout(closed, SLOW, `${label}: 'close'`);
        }
      },
    );

    test(
      'socket host: a client that connects and closes without writing is a probe; the next client is received; nothing reported',
      { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const r = receiver(t, kind, pipe, { create: true });
        const errors: unknown[] = [];
        r.on('error', (err) => errors.push(err));
        let opened = 0;
        r.on('open', () => opened++);
        const closed = closeOf(r);
        await withTimeout(r.connect(), SLOW, 'connect');
        await probe(pipe.path);
        await probe(pipe.path);
        await turns();
        assert.equal(opened, 0, 'a probe is not the writer');
        assert.equal(r.state, 'waiting');
        const got = collecting(r);
        const w = await writer(t, kind, pipe.path);
        w.end('hello world');
        assert.equal((await withTimeout(got, SLOW, 'data and EOF')).toString(), 'hello world');
        await withTimeout(closed, SLOW, "'close'");
        assert.equal(opened, 1);
        assert.deepEqual(errors, []);
      },
    );

    test(
      'socket host: 16 connections that stay without writing: the 17th is closed at once (a receiver reads one connection at a time and cannot see the queued ones leave); once it has gone through those that left, a writer is received',
      { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const r = receiver(t, kind, pipe, { create: true });
        const errors: unknown[] = [];
        r.on('error', (err) => errors.push(err));
        const closed = closeOf(r);
        await withTimeout(r.connect(), SLOW, 'connect');
        await turns(5);
        const base = pipeHandles();
        const lingering: net.Socket[] = [];
        let closedByHost = 0;
        for (let i = 0; i < 17; i++) {
          const c = await writer(t, kind, pipe.path);
          c.once('close', () => closedByHost++);
          c.resume();
          lingering.push(c);
        }
        await waitFor('the host to close one', () => closedByHost >= 1);
        await turns(10);
        assert.equal(closedByHost, 1, 'the host holds 16 connections');
        assert.equal(lingering[16].destroyed, true, 'the one closed is the 17th');
        for (const c of lingering) c.destroy();
        // the receiver drops each as a probe, in turn
        await waitFor('the receiver to go through the connections that left', () => pipeHandles() === base);
        const got = collecting(r);
        const w = await writer(t, kind, pipe.path);
        w.end('hello world');
        assert.equal((await withTimeout(got, SLOW, 'data and EOF')).toString(), 'hello world');
        await withTimeout(closed, SLOW, "'close'");
        assert.deepEqual(errors, []);
      },
    );

    test(
      'socket host at its 16-connection cap: a writer turned away gets EPIPE (Windows: its connection ends); connections waiting in the queue that have left are not closed to make room',
      { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const r = receiver(t, kind, pipe, { create: true });
        const errors: unknown[] = [];
        r.on('error', (err) => errors.push(err));
        await withTimeout(r.connect(), SLOW, 'connect');
        await writer(t, kind, pipe.path); // the receiver's candidate: it stays without writing
        await turns(10);
        const left: net.Socket[] = [];
        for (let i = 0; i < 15; i++) left.push(await writer(t, kind, pipe.path));
        for (const c of left) c.destroy(); // they leave while queued: 16 held still
        await turns(10);
        const turnedAway = net.connect({ path: pipe.path });
        const writerErrors: unknown[] = [];
        turnedAway.on('error', (err) => writerErrors.push(err));
        t.after(() => turnedAway.destroy());
        turnedAway.write(randomBytes(KiB)); // sent as soon as it is connected
        const timer = setInterval(() => turnedAway.destroyed || turnedAway.write(randomBytes(KiB)), 5);
        t.after(() => clearInterval(timer));
        await withTimeout(closeOf(turnedAway), SLOW, 'the turned-away writer closed');
        const codes = writerErrors.map((err) => (err as NodeJS.ErrnoException).code);
        // Unix: its write fails EPIPE. Windows: the connection ends; a write made before that may succeed, and is lost.
        if (isWindows) assert.ok(codes.every((code) => code === 'EPIPE'), String(writerErrors));
        else assert.deepEqual(codes, ['EPIPE'], String(writerErrors));
        assert.deepEqual(errors, []);
      },
    );

    test("socket host: probes are not the writer; openTimeout still expires → 'error' ETIMEDOUT", { skip: kind !== 'socket' && 'socket hosts only: a FIFO has no probes' }, async (t) => {
      const pipe = pipeFor(t, kind);
      const r = receiver(t, kind, pipe, { create: true, openTimeout: 1000 });
      let opened = 0;
      r.on('open', () => opened++);
      const errored = once(r, 'error');
      const closed = closeOf(r);
      await withTimeout(r.connect(), SLOW, 'connect');
      await probe(pipe.path);
      await probe(pipe.path);
      const [err] = await withTimeout(errored, SLOW, "'error'");
      assert.ok(isCode('ETIMEDOUT')(err));
      await withTimeout(closed, SLOW, "'close'");
      assert.equal(opened, 0);
      if (!isWindows) assert.equal(onDisk(pipe.path), false, 'the host removed its pipe');
    });

    test(
      'backpressure: an unconsumed receiver holds its writer back (write() false, no drain) and lets it go when read',
      { timeout: 60_000 },
      async (t) => {
        const pipe = pipeFor(t, kind);
        const r = receiver(t, kind, pipe, { create: true });
        await withTimeout(r.connect(), SLOW, 'connect');
        const w = await writer(t, kind, pipe.path);
        const outHash = createHash('sha256');
        let sent = 0;
        // Write until the writer is stuck: write() returned false and no 'drain' came for 500 ms.
        for (;;) {
          assert.ok(sent < 16 * MiB, `the writer never got stuck (${sent} bytes): nothing holds it back`);
          const chunk = randomBytes(ONE_READ);
          outHash.update(chunk);
          sent += chunk.length;
          if (w.write(chunk)) continue;
          const drained = await Promise.race([once(w, 'drain').then(() => true), sleep(500).then(() => false)]);
          if (!drained) break;
        }
        assert.equal(r.state, 'open');
        assert.ok(
          r.readableLength <= r.readableHighWaterMark + ONE_READ,
          `the receiver buffered ${r.readableLength} bytes: more than highWaterMark (${r.readableHighWaterMark}) + one read`,
        );
        assert.ok(w.writableLength > 0, 'the writer holds data it cannot send');
        const got = collecting(r);
        await withTimeout(once(w, 'drain'), SLOW, "the writer's 'drain' once the receiver is read");
        w.end();
        const data = await withTimeout(got, SLOW, 'everything and EOF');
        assert.equal(data.length, sent);
        assert.equal(sha256(data), outHash.digest('hex'));
      },
    );

    test("end-of-stream: 'end' then 'close' after the writer finishes; pipeline() resolves only then", async (t) => {
      const pipe = pipeFor(t, kind);
      const r = receiver(t, kind, pipe, { create: true });
      const order: string[] = [];
      r.on('open', () => order.push('open'));
      r.on('end', () => order.push('end'));
      const closed = closeOf(r).then(() => order.push('close'));
      await withTimeout(r.connect(), SLOW, 'connect');
      const chunks: Buffer[] = [];
      let piped = false;
      const done = pipeline(r, sinkInto(chunks)).then(() => {
        piped = true;
      });
      done.catch(() => {});
      const w = await writer(t, kind, pipe.path);
      w.write('hello ');
      await waitFor('the first chunk', () => chunks.length > 0);
      await sleep(100);
      assert.equal(piped, false, 'pipeline() is not done while the writer is still there');
      assert.equal(r.state, 'open');
      w.end('world');
      await withTimeout(done, SLOW, 'pipeline()');
      assert.equal(Buffer.concat(chunks).toString(), 'hello world');
      await withTimeout(closed, SLOW, "'close'");
      assert.deepEqual(order, ['open', 'end', 'close']);
      assert.equal(r.state, 'closed');
      assert.equal(r.isConnected(), false);
      if (!isWindows) assert.equal(onDisk(pipe.path), false, 'the host removed its pipe');
    });

    test("pipeline(receiver, sink) rejects when the receiver is destroyed mid-stream; no 'error' event", async (t) => {
      const pipe = pipeFor(t, kind);
      const r = receiver(t, kind, pipe, { create: true });
      let errors = 0;
      r.on('error', () => errors++);
      await withTimeout(r.connect(), SLOW, 'connect');
      const chunks: Buffer[] = [];
      const piped = pipeline(r, sinkInto(chunks)).then(
        () => assert.fail('pipeline() resolved: it reported a stream that was cut short as complete'),
        (err: unknown) => err,
      );
      const w = await writer(t, kind, pipe.path);
      w.write('partial');
      await waitFor('the first chunk', () => chunks.length > 0);
      r.destroy();
      const err = await withTimeout(piped, SLOW, 'pipeline()');
      assert.equal((err as { code?: string }).code, 'ERR_STREAM_PREMATURE_CLOSE', String(err));
      assert.equal(errors, 0, "a plain destroy() emits no 'error'");
    });

    test("pipeline(receiver, sink) rejects when connect() rejects; no 'error' event", async (t) => {
      const pipe = pipeFor(t, kind);
      const r = receiver(t, kind, pipe); // create:false and nothing there: ENOENT
      let errors = 0;
      r.on('error', () => errors++);
      const piped = pipeline(r, sinkInto([])).then(
        () => assert.fail('pipeline() resolved: it reported a stream that never started as complete'),
        (err: unknown) => err,
      );
      await assert.rejects(r.connect(), isCode('ENOENT'));
      const err = await withTimeout(piped, SLOW, 'pipeline()');
      assert.equal((err as { code?: string }).code, 'ERR_STREAM_PREMATURE_CLOSE', String(err));
      assert.equal(errors, 0, "a rejected connect() emits no 'error'");
    });

    test("a peer error after the first byte → 'error' EPIPE with the original as cause, then 'close'", async (t) => {
      const peers = peerSpy(t);
      const pipe = pipeFor(t, kind);
      const r = receiver(t, kind, pipe, { create: true });
      const events: string[] = [];
      const errored = new Promise<unknown>((resolve) =>
        r.once('error', (err) => {
          events.push('error');
          resolve(err);
        }),
      );
      const closed = closeOf(r).then(() => events.push('close'));
      await withTimeout(r.connect(), SLOW, 'connect');
      const w = await writer(t, kind, pipe.path);
      const first = once(r, 'data');
      w.write('first');
      await withTimeout(first, SLOW, 'the first chunk');
      const reset = resetError();
      peers[peers.length - 1].destroy(reset);
      const err = await withTimeout(errored, SLOW, "'error'");
      assert.ok(isCode('EPIPE')(err));
      assert.equal((err as NamedPipeError).cause, reset);
      assert.equal((err as NamedPipeError).path, pipe.path);
      await withTimeout(closed, SLOW, "'close'");
      assert.deepEqual(events, ['error', 'close']);
      assert.equal(r.state, 'closed');
    });

    test("a peer that closes without EOF after data → 'error' EPIPE (the stream was cut short)", async (t) => {
      const peers = peerSpy(t);
      const pipe = pipeFor(t, kind);
      const r = receiver(t, kind, pipe, { create: true });
      const errored = once(r, 'error');
      await withTimeout(r.connect(), SLOW, 'connect');
      const w = await writer(t, kind, pipe.path);
      const first = once(r, 'data');
      w.write('first');
      await withTimeout(first, SLOW, 'the first chunk');
      peers[peers.length - 1].destroy();
      const [err] = await withTimeout(errored, SLOW, "'error'");
      assert.ok(isCode('EPIPE')(err));
    });

    test('a peer error after its EOF changes nothing: the data and end are delivered', async (t) => {
      const peers = peerSpy(t);
      const pipe = pipeFor(t, kind);
      const r = receiver(t, kind, pipe, { create: true });
      const errors: unknown[] = [];
      r.on('error', (err) => errors.push(err));
      await withTimeout(r.connect(), SLOW, 'connect');
      const w = await writer(t, kind, pipe.path);
      await waitFor('the peer', () => peers.length > 0);
      const peer = peers[peers.length - 1];
      const peerEnded = once(peer, 'end');
      w.end('all of it');
      await withTimeout(peerEnded, SLOW, "the peer's EOF");
      peer.emit('error', resetError());
      const got = await withTimeout(collect(r), SLOW, 'data and EOF');
      assert.equal(got.toString(), 'all of it');
      assert.deepEqual(errors, []);
    });

    test(
      `a peer error before the first byte: ${kind === 'socket' ? 'a socket host drops it as a probe; a joining socket fails' : 'the FIFO receiver fails'}`,
      async (t) => {
        const peers = peerSpy(t);
        const pipe = pipeFor(t, kind);
        const r = receiver(t, kind, pipe, { create: true });
        const errors: unknown[] = [];
        r.on('error', (err) => errors.push(err));
        const closed = closeOf(r);
        await withTimeout(r.connect(), SLOW, 'connect');
        if (kind === 'fifo') {
          // the FIFO's read end is the one peer, taken at once
          await waitFor('the peer', () => peers.length === 1);
          const reset = resetError();
          peers[0].destroy(reset);
          await withTimeout(closed, SLOW, "'close'");
          assert.equal(errors.length, 1);
          assert.ok(isCode('EPIPE')(errors[0]));
          assert.equal((errors[0] as NamedPipeError).cause, reset);
          return;
        }
        // socket host: the first client fails before sending anything (a probe); the next one is the writer
        const first = net.connect({ path: pipe.path });
        first.on('error', () => {});
        t.after(() => first.destroy());
        await waitFor('the first connection taken', () => peers.length === 1);
        peers[0].destroy(resetError());
        await turns();
        assert.deepEqual(errors, [], 'a probe is dropped silently');
        assert.equal(r.state, 'waiting');
        const got = collecting(r);
        const w = await writer(t, kind, pipe.path);
        w.end('the real writer');
        assert.equal((await withTimeout(got, SLOW, 'data and EOF')).toString(), 'the real writer');
        assert.deepEqual(errors, []);

        // socket join: there are no probes; the one connection failing is an error
        const pipe2 = pipeFor(t, kind, 'join');
        await rawServer(t, pipe2.path, () => {});
        const r2 = receiver(t, kind, pipe2);
        const errored2 = once(r2, 'error');
        await withTimeout(r2.connect(), SLOW, 'join connect');
        await waitFor('the joined connection taken', () => peers.length === 3);
        peers[2].destroy(resetError());
        const [err2] = await withTimeout(errored2, SLOW, "the joining receiver's 'error'");
        assert.ok(isCode('EPIPE')(err2));
      },
    );

    test("signal aborted while waiting → 'error' ABORT_ERR, then 'close'; the hosted pipe is removed", async (t) => {
      const ac = new AbortController();
      const pipe = pipeFor(t, kind);
      const r = receiver(t, kind, pipe, { create: true, signal: ac.signal });
      const errored = once(r, 'error');
      const closed = closeOf(r);
      await withTimeout(r.connect(), SLOW, 'connect');
      ac.abort();
      const [err] = await withTimeout(errored, SLOW, "'error'");
      assert.ok(isCode('ABORT_ERR')(err));
      await withTimeout(closed, SLOW, "'close'");
      if (!isWindows) assert.equal(onDisk(pipe.path), false, 'the host removed its pipe');
    });

    test('connect after destroy rejects ERR_STREAM_DESTROYED; nothing is created', async (t) => {
      const pipe = pipeFor(t, kind);
      const r = receiver(t, kind, pipe, { create: true });
      r.destroy();
      const p = r.connect();
      await assert.rejects(p, isCode('ERR_STREAM_DESTROYED'));
      assert.equal(r.connect(), p, 'the same promise again');
      assert.equal(r.state, 'closed');
      if (!isWindows) assert.equal(onDisk(pipe.path), false, 'nothing was created');
    });

    test("'connect' (legacy) fires when connect() resolves and is sticky", async (t) => {
      const pipe = pipeFor(t, kind);
      const r = receiver(t, kind, pipe, { create: true });
      const events: string[] = [];
      r.on('connect', () => events.push('connect'));
      await withTimeout(r.connect(), SLOW, 'connect');
      assert.deepEqual(events, ['connect'], "'connect' fired before connect() resolved");
      let late = 0;
      r.on('connect', () => late++);
      assert.equal(late, 0, 'not synchronously');
      await withTimeout(once(r, 'connect'), SLOW, "a late events.once(receiver, 'connect')");
      assert.equal(late, 1, 'a late listener is called once');
      assert.deepEqual(events, ['connect'], 'earlier listeners are not called again');
      r.destroy();
      let afterClose = 0;
      r.on('connect', () => afterClose++);
      await turns();
      assert.equal(afterClose, 0, 'not replayed once closed');
    });

    test('a second session on the same path, with a fresh receiver after the first one ended', async (t) => {
      const pipe = pipeFor(t, kind);
      for (const message of ['first session', 'second session']) {
        const r = receiver(t, kind, pipe, { create: true });
        const closed = closeOf(r);
        await withTimeout(r.connect(), SLOW, `${message}: connect`);
        const got = collecting(r);
        const w = await writer(t, kind, pipe.path);
        w.end(message);
        assert.equal((await withTimeout(got, SLOW, `${message}: data and EOF`)).toString(), message);
        await withTimeout(closed, SLOW, `${message}: 'close'`);
        if (!isWindows) assert.equal(onDisk(pipe.path), false, `${message}: the host removed its pipe`);
      }
    });

    for (const host of ['sender', 'receiver'] as const) {
      test(`Sender → Receiver with the ${host} hosting: 1 MiB arrives intact; both close; the pipe is removed`, async (t) => {
        const pipe = pipeFor(t, kind);
        const s = new Sender(pipe, { transport: kind, create: host === 'sender' });
        t.after(() => s.destroy());
        const r = receiver(t, kind, pipe, { create: host === 'receiver' });
        const closed = Promise.all([closeOf(s), closeOf(r)]);
        await withTimeout<unknown>(host === 'sender' ? s.connect() : r.connect(), SLOW, 'the host connects');
        await withTimeout<unknown>(host === 'sender' ? r.connect() : s.connect(), SLOW, 'the other end joins');
        const data = randomBytes(MiB);
        const got = collecting(r);
        s.end(data);
        assert.equal(sha256(await withTimeout(got, SLOW, 'data and EOF')), sha256(data));
        await withTimeout(closed, SLOW, "both 'close'");
        if (!isWindows) assert.equal(onDisk(pipe.path), false, 'the host removed its pipe');
      });
    }

    for (const create of [true, false] as const) {
      for (const phase of ['idle', 'connecting', 'waiting', 'open'] as const) {
        const role = create ? 'hosted' : 'joined';
        // A joining socket has its writer as soon as it is connected: right after connect() it is already open (with
        // nothing sent yet), never waiting.
        const joinedSocket = kind === 'socket' && !create;
        const label = phase === 'waiting' && joinedSocket ? 'open right after connect, before any data' : phase;
        test(`destroy while ${label} (${role}): no unhandled rejection, no leaked fds/handles, pipe ${create ? 'removed' : 'kept'}`, async (t) => {
          const unhandled: unknown[] = [];
          const onUnhandled = (reason: unknown) => unhandled.push(reason);
          process.on('unhandledRejection', onUnhandled);
          t.after(() => process.off('unhandledRejection', onUnhandled));
          const pipe = pipeFor(t, kind);
          await fsIdle(); // an earlier test's last fs request
          const before = await snapshot();

          // joining: the pipe exists first (a FIFO, or a raw server that writes once the receiver is connected)
          let server: RawServer | undefined;
          if (!create) {
            if (kind === 'fifo') await mkfifo(pipe.path, 0o600);
            else server = await rawServer(t, pipe.path, (c) => (phase === 'open' ? c.write(Buffer.alloc(2 * MiB)) : undefined));
          }
          const r = new Receiver(pipe, { transport: kind, create });
          const errors: unknown[] = [];
          r.on('error', (err) => errors.push(err));
          const closed = closeOf(r);
          const outcome = new Promise<unknown>((resolve) => finished(r, (err) => resolve(err)));
          let connecting: Promise<unknown> | undefined;
          let w: net.Socket | undefined;

          switch (phase) {
            case 'idle':
              break;
            case 'connecting':
              connecting = r.connect().then(
                () => assert.fail('connect() resolved after destroy()'),
                (err: unknown) => err,
              );
              assert.equal(r.state, 'connecting');
              break;
            case 'waiting':
              await withTimeout(r.connect(), SLOW, 'connect');
              assert.equal(r.state, joinedSocket ? 'open' : 'waiting');
              break;
            case 'open': {
              const opened = once(r, 'open');
              await withTimeout(r.connect(), SLOW, 'connect');
              if (server === undefined) {
                w = await writer(t, kind, pipe.path);
                w.write(Buffer.alloc(2 * MiB));
              }
              await withTimeout(opened, SLOW, "'open'");
              // mid-transfer: data waits in the receiver, the rest in the kernel and the writer
              await waitFor('data in the receiver', () => r.readableLength > 0);
              break;
            }
          }

          r.destroy();
          assert.equal(r.state, 'closed');
          if (connecting !== undefined) assert.ok(isCode('ERR_STREAM_DESTROYED')(await withTimeout(connecting, SLOW, 'connect to settle')));
          // a FIFO already created is gone when destroy() returns; one whose mkfifo still runs, by 'close'
          if (!isWindows && connecting === undefined) {
            assert.equal(onDisk(pipe.path), !create, create ? 'the host removed its pipe' : 'a joining receiver leaves the pipe');
          }
          await withTimeout(closed, SLOW, "'close'");
          if (!isWindows) {
            assert.equal(onDisk(pipe.path), !create, create ? "the host removed its pipe by 'close'" : 'a joining receiver leaves the pipe');
          }
          if (w !== undefined) {
            w.destroy();
            if (!w.closed) await withTimeout(closeOf(w), SLOW, "the writer's close");
          }
          if (server !== undefined) await withTimeout(server.close(), SLOW, 'the raw server to close');
          // finished()/pipeline() must not report a stream that was cut short (or never started) as complete
          const err = await withTimeout(outcome, SLOW, 'finished()');
          assert.equal((err as { code?: string } | undefined)?.code, 'ERR_STREAM_PREMATURE_CLOSE', String(err));
          await fsIdle();
          await assertNoLeaks(before);
          assert.deepEqual(errors, [], "destroy() without an error emits no 'error'");
          assert.deepEqual(unhandled, []);
        });
      }
    }
  });
}

test('getReadableStream() returns the receiver; options emit one DeprecationWarning per process, shared with getWritableStream()', (t) => {
  const warn = t.mock.method(process as unknown as { emitWarning(...args: unknown[]): void }, 'emitWarning', () => {});
  const pipe = new NamedPipe('unused');
  const r = new Receiver(pipe);
  const s = new Sender(pipe);
  t.after(() => {
    r.destroy();
    s.destroy();
  });
  assert.equal(r.getReadableStream(), r);
  assert.equal(warn.mock.callCount(), 0, 'no warning without options');
  assert.equal(r.getReadableStream({ highWaterMark: 1 }), r);
  assert.equal(r.getReadableStream({}), r);
  assert.equal(s.getWritableStream({}), s);
  assert.equal(warn.mock.callCount(), 1, 'once per process, for both');
  assert.deepEqual(warn.mock.calls[0].arguments, [
    'getReadableStream() options are ignored in v3; the Receiver is the stream',
    'DeprecationWarning',
    'NAMED_PIPES_DEP0001',
  ]);
});

test('options: invalid ones throw a TypeError synchronously; highWaterMark reaches the stream; bytes, no encoding', () => {
  const pipe = new NamedPipe('unused');
  const bad: unknown[] = ['options', { create: 'yes' }, { openTimeout: 0 }, { signal: {} }, { transport: 'tcp' }, { highWaterMark: -1 }];
  for (const opts of bad) {
    assert.throws(() => new Receiver(pipe, opts as EndpointOptions), TypeError, `options ${JSON.stringify(opts)}`);
  }
  for (const p of [undefined, null, { path: '', mode: 0o600 }, { path: 'a\0b', mode: 0o600 }, { path: 'p' }]) {
    assert.throws(() => new Receiver(p as unknown as NamedPipe), TypeError, `pipe ${JSON.stringify(p)}`);
  }
  const r = new Receiver(pipe, { highWaterMark: 1234, somethingElse: true } as EndpointOptions);
  assert.equal(r.state, 'idle');
  assert.equal(r.readableHighWaterMark, 1234);
  assert.equal(r.readableObjectMode, false);
  assert.equal(r.readableEncoding, null);
  r.destroy();
});

test("a throwing 'connect' or 'open' listener surfaces as an uncaught exception; the receiver keeps working", async () => {
  const receiverModule = JSON.stringify(path.resolve(__dirname, '../src/receiver'));
  // The Windows pipe name goes in through JSON.stringify: written into this template literal as is, its backslashes
  // would be unescaped twice, and the child would listen on '\.pipe', a newline and 'p-throw…' (EACCES on Windows 10).
  const r = await runNode(`
    const fs = require('node:fs'), net = require('node:net'), os = require('node:os'), path = require('node:path');
    const { Receiver } = require(${receiverModule});
    process.on('uncaughtException', (err) => console.log('uncaught ' + err.message));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'np-'));
    process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
    const p = process.platform === 'win32' ? ${JSON.stringify('\\\\.\\pipe\\np-throw-rx-')} + process.pid : path.join(dir, 'r.sock');
    (async () => {
      const r = new Receiver({ path: p, mode: 0o600 }, { transport: 'socket', create: true });
      r.on('connect', () => { throw new Error('from connect'); });
      r.on('open', () => { throw new Error('from open'); });
      r.on('error', (err) => console.log('stream error ' + err.message));
      r.on('close', () => console.log('closed'));
      await r.connect();
      console.log('connected ' + r.state);
      let got = '';
      r.on('data', (d) => (got += d));
      r.on('end', () => console.log('got ' + got));
      net.connect({ path: p }).end('data');
    })().catch((err) => console.log('rejected ' + err.message));
  `);
  assert.equal(r.timedOut, false, r.stderr);
  const lines = r.stdout.trim().split('\n').sort();
  assert.deepEqual(lines, ['closed', 'connected waiting', 'got data', 'uncaught from connect', 'uncaught from open'], r.stdout + r.stderr);
});
