import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import { once, type EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import type { Duplex } from 'node:stream';
import { inspect } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
// The real module objects (not import-star copies): socket.ts reads their methods live, so mocks on them see every call.
import netModule = require('node:net');
import fsModule = require('node:fs');
import { NamedPipeError } from '../src/errors';
import { PATH_FD_FLAGS } from '../src/pathfd';
import { FifoTransport } from '../src/transport/fifo';
import { createTransport, defaultTransport } from '../src/transport/index';
import { SocketTransport } from '../src/transport/socket';
import type { JoinBy, TransportOptions } from '../src/transport/types';
import { assertNoLeaks, dirWithMode, isWindows, mockRootOwned, mockUid, runNode, snapshot, socketPath, tmpDir, turns, waitFor, withTimeout } from './helpers';

/** The remedy a join refused over a socket that vanished in a shared directory names (and a tampering refusal does not). */
const REMEDY = /a directory only you can write to \(for example one made with fs\.mkdtempSync\(\)\)/;

/** A signal that never aborts. */
const never = (): AbortSignal => new AbortController().signal;
/** Timeout for things that should take milliseconds: generous, the machine running the suite may be heavily loaded. */
const SLOW = 10_000;
const isRoot = process.getuid?.() === 0;
/** Skip reason for tests of Unix socket files. */
const noSocketFiles = isWindows && 'Unix sockets only: a Windows named pipe has no file, mode or owner';
/** Skip reason as root. */
const rootOwnsEverything =
  isRoot && "as root, every socket and directory the test creates is root's, which the trust rule always accepts";
/** Skip reason for tests that depend on Linux's 108-byte sun_path. */
const notLinux =
  process.platform !== 'linux' &&
  'needs Linux, where sun_path is 108 bytes (Windows named pipes have no socket path; macOS and the BSDs allow 104 bytes)';
/** Skip reason where a client cannot end its side and stay connected. */
const noHalfClose = isWindows && "Windows named pipes have no half-close: a client's end() closes the whole connection";
/** Skip reason for tests of the look at the path right after the connect. */
const noFastPath =
  process.platform !== 'linux' &&
  "the look at the socket file right after the connect is made on Linux only: elsewhere the check after the 'connect' event decides alone";
/** Skip reason for tests of the join through a pin on the checked socket. */
const noPin = process.platform !== 'linux' && 'a join pins the socket it checked on Linux only (O_PATH and /proc/self/fd)';
/** Where a join can reach the socket it checked through a private link to it (macOS's default, possible on Linux). */
const canLink = process.platform === 'linux' || process.platform === 'darwin';
/** Skip reason for tests of the join through a private link. */
const noLink = !canLink && 'a join links to the socket it checked on Linux and macOS only';
/**
 * The ways a join can reach the socket it checked here (TransportOptions.joinBy), for tests that run each: through a
 * pin on it (Linux's default), through a private link to it where the directory allows (macOS's default), or by the
 * path (elsewhere, and where the other two cannot be had).
 */
const JOINS: { by: JoinBy; how: string }[] = [
  ...(process.platform === 'linux' ? [{ by: 'pin' as const, how: 'joining through a pin on the checked socket (Linux)' }] : []),
  ...(canLink ? [{ by: 'link' as const, how: 'joining through a private link to the checked socket (macOS)' }] : []),
  { by: 'path', how: 'joining by the path (as on other systems)' },
];

function isCode(...codes: string[]) {
  return (e: unknown): boolean => {
    assert.ok(e instanceof NamedPipeError, `expected a NamedPipeError, got ${String(e)}`);
    assert.ok(codes.includes(e.code), `expected ${codes.join(' or ')}, got ${e.code}`);
    return true;
  };
}

/**
 * Test defaults: host, direction 'receive', whose host hands every connection out exactly as it arrived (a host for a
 * sender reads and discards what its connections send from the start; its own tests say so).
 */
function options(p: string, opts: Partial<TransportOptions> = {}): TransportOptions {
  return { path: p, mode: 0o600, direction: 'receive', create: true, ...opts };
}

/** A transport with test defaults (host, receive), released when the test ends. */
function make(t: TestContext, p: string, opts: Partial<TransportOptions> = {}): SocketTransport {
  const tr = new SocketTransport(options(p, opts));
  t.after(() => tr.release());
  return tr;
}

/**
 * Makes `sock` the test's: destroyed when the test ends. Its errors are ignored here; tests that care see them as
 * missing data or an early 'close'.
 */
function track<T extends Duplex>(t: TestContext, sock: T): T {
  sock.on('error', () => {});
  t.after(() => sock.destroy());
  return sock;
}

/** An outside client connected to `p` (the role ffmpeg or an fs stream plays). */
async function client(t: TestContext, p: string): Promise<net.Socket> {
  const c = track(t, net.connect({ path: p }));
  await withTimeout(once(c, 'connect'), SLOW, `connect to ${p}`);
  return c;
}

async function nextPeer(t: TestContext, tr: SocketTransport): Promise<Duplex> {
  return track(t, await withTimeout(tr.nextPeer(never()), SLOW, 'nextPeer'));
}

/** Resumes `sock` and resolves with the first `n` bytes it delivers, then pauses it again. */
function read(sock: Duplex, n: number): Promise<string> {
  const got = new Promise<string>((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < n) return;
      cleanup();
      sock.pause();
      resolve(buf.toString());
    };
    const onEnd = () => {
      cleanup();
      reject(new Error(`the stream ended after ${buf.length} of ${n} bytes`));
    };
    const cleanup = () => {
      sock.off('data', onData);
      sock.off('end', onEnd);
      sock.off('close', onEnd);
    };
    sock.on('data', onData);
    sock.on('end', onEnd);
    sock.on('close', onEnd);
    sock.resume();
  });
  return withTimeout(got, SLOW, `read ${n} bytes`);
}

/** Resumes `sock` and resolves with everything it delivers until it closes, and whether it saw 'end' (EOF). */
function drain(sock: Duplex): Promise<{ data: string; ended: boolean }> {
  const done = new Promise<{ data: string; ended: boolean }>((resolve) => {
    let data = '';
    let ended = false;
    sock.on('data', (chunk: Buffer) => (data += chunk.toString()));
    sock.once('end', () => (ended = true));
    sock.on('error', () => {}); // a probe may reset instead of ending
    sock.once('close', () => resolve({ data, ended }));
    sock.resume();
  });
  return withTimeout(done, SLOW, 'drain');
}

/**
 * Writes `data` (none: EOF only, no zero-length write) and ends `sock`, resolving once the data is in the pipe. After
 * data it never waits for 'finish' (the end() callback): on Windows libuv's shutdown flushes the pipe and completes only
 * when the other side has read everything, and that side may be a peer that is still paused. With nothing unread, the
 * shutdown completes at once, so an EOF-only end is awaited.
 */
async function writeAndEnd(sock: net.Socket, data: string): Promise<void> {
  if (data) {
    await withTimeout(
      new Promise<void>((resolve, reject) => sock.write(data, (err) => (err ? reject(err) : resolve()))),
      SLOW,
      'write callback',
    );
    sock.end();
  } else {
    sock.end();
    await withTimeout(once(sock, 'finish'), SLOW, 'EOF-only end');
  }
}

/** Unix: what a client connecting to `p` gets (undefined if it connects). */
function connectError(p: string): Promise<NodeJS.ErrnoException | undefined> {
  return new Promise((resolve) => {
    const c = net.connect({ path: p });
    c.once('error', (err) => resolve(err));
    c.once('connect', () => {
      c.destroy();
      resolve(undefined);
    });
  });
}

/** Windows: opens the pipe as a client the way fs streams (and ffmpeg) do; closes it again if that works. */
function openAsFile(p: string): Promise<void> {
  return new Promise((resolve, reject) => {
    fs.open(p, 'r', (err, fd) => {
      if (err) return reject(err);
      fs.close(fd, () => resolve());
    });
  });
}

/**
 * Calls `hook` with every server (socket) `net.createServer()` (`net.connect()`) creates, before the caller sees it.
 * Returns the mock; restored when the test ends, or earlier with `.mock.restore()`.
 */
function onCreated(t: TestContext, method: 'createServer' | 'connect', hook: (created: EventEmitter) => void) {
  const real = netModule[method] as (...args: unknown[]) => EventEmitter;
  return t.mock.method(netModule, method, function (this: unknown, ...args: unknown[]) {
    const created = real.apply(this, args);
    hook(created);
    return created;
  });
}

/** Records every net.connect() from now until the test ends; returns how many went to `p`. */
/**
 * How many connections have been attempted so far, to whatever path: a join on Linux connects through
 * /proc/self/fd/N, not to the pipe's path.
 */
function spyConnects(t: TestContext): () => number {
  const spy = t.mock.method(netModule, 'connect');
  return () => spy.mock.callCount();
}

/** The paths net.connect() is asked to connect to from now on, in order. */
function spyTargets(t: TestContext): string[] {
  const targets: string[] = [];
  const realConnect = netModule.connect as (...args: unknown[]) => net.Socket;
  t.mock.method(netModule, 'connect', function (this: unknown, ...args: unknown[]) {
    targets.push((args[0] as { path: string }).path);
    return realConnect.apply(this, args);
  });
  return targets;
}

/**
 * The fds opened through fs.openSync() from now on that fs.closeSync() has not closed since (a join's pins on
 * sockets), counted per fd number, as numbers are reused.
 */
function spyOpenFds(t: TestContext): () => number[] {
  const open = t.mock.method(fsModule, 'openSync');
  const close = t.mock.method(fsModule, 'closeSync');
  return () => {
    const count = new Map<number, number>();
    for (const c of open.mock.calls) if (c.error === undefined) count.set(c.result as number, (count.get(c.result as number) ?? 0) + 1);
    for (const c of close.mock.calls) count.set(c.arguments[0] as number, (count.get(c.arguments[0] as number) ?? 0) - 1);
    return [...count].filter(([, n]) => n > 0).map(([fd]) => fd);
  };
}

/**
 * A prepared host on `p`. Unix: must work at once. Windows: a released listener's close completes asynchronously, so
 * EADDRINUSE is retried for up to 500 ms.
 */
async function hostWhenFree(p: string): Promise<SocketTransport> {
  const deadline = performance.now() + 500;
  for (;;) {
    const tr = new SocketTransport(options(p));
    try {
      await tr.prepare(never());
      return tr;
    } catch (err) {
      // a failed prepare() has already released `tr`
      const retry = isWindows && err instanceof NamedPipeError && err.code === 'EADDRINUSE' && performance.now() < deadline;
      if (!retry) throw err;
      await sleep(20);
    }
  }
}

describe('SocketTransport', () => {
  test('host listens; a client connects; nextPeer yields it; data flows both ways', async (t) => {
    const p = socketPath(tmpDir(t), 'flow');
    const host = make(t, p);
    assert.equal(host.retriesProbes, true);
    await host.prepare(never());
    const pending = host.nextPeer(never()); // nobody has connected yet: it waits
    const c = await client(t, p);
    const peer = await withTimeout(pending, SLOW, 'nextPeer');
    assert.ok(peer.listenerCount('error') > 0, 'what the transport accepted keeps its error listener');
    track(t, peer);
    peer.write('ping');
    assert.equal(await read(c, 4), 'ping');
    c.write('pong');
    assert.equal(await read(peer, 4), 'pong');
  });

  test('join connects to a listening host; nextPeer yields the client socket once', async (t) => {
    const p = socketPath(tmpDir(t), 'join');
    const host = make(t, p);
    await host.prepare(never());
    const join = make(t, p, { create: false, direction: 'receive' });
    assert.equal(join.retriesProbes, false);
    await join.prepare(never());
    const jpeer = await withTimeout(join.nextPeer(never()), SLOW, 'join nextPeer');
    assert.ok(jpeer.listenerCount('error') > 0, 'the join socket keeps its error listener');
    track(t, jpeer);
    const hpeer = await nextPeer(t, host);
    hpeer.write('to join');
    assert.equal(await read(jpeer, 7), 'to join');
    jpeer.write('to host');
    assert.equal(await read(hpeer, 7), 'to host');
    await assert.rejects(join.nextPeer(never()), isCode('ERR_STREAM_DESTROYED'));
  });

  test('second host on the same path rejects EADDRINUSE (the first keeps working)', async (t) => {
    const p = socketPath(tmpDir(t), 'taken');
    const first = make(t, p);
    await first.prepare(never());
    const second = make(t, p);
    await assert.rejects(second.prepare(never()), (e: unknown) => isCode('EADDRINUSE')(e) && (e as NamedPipeError).path === p);
    // (an lstat on Windows would connect to the pipe: a probe)
    if (!isWindows) assert.ok(fs.lstatSync(p).isSocket(), 'the failed listen left the socket file alone');
    const c = await client(t, p);
    const peer = await nextPeer(t, first);
    c.write('x');
    assert.equal(await read(peer, 1), 'x');
  });

  test('auto: second endpoint joins as client when the path is taken', async (t) => {
    const p = socketPath(tmpDir(t), 'auto-join');
    const host = make(t, p);
    await host.prepare(never());
    const auto = make(t, p, { create: 'auto', direction: 'receive' });
    await auto.prepare(never());
    assert.equal(auto.retriesProbes, false, 'it joined, so it has no probes to retry');
    const [hpeer, apeer] = await withTimeout(Promise.all([host.nextPeer(never()), auto.nextPeer(never())]), SLOW, 'peers');
    track(t, hpeer);
    track(t, apeer);
    hpeer.write('hello');
    assert.equal(await read(apeer, 5), 'hello');
    apeer.write('back');
    assert.equal(await read(hpeer, 4), 'back');
  });

  test('auto hosts when the path is free', async (t) => {
    const p = socketPath(tmpDir(t), 'auto-host');
    const auto = make(t, p, { create: 'auto' });
    await auto.prepare(never());
    assert.equal(auto.retriesProbes, true);
    const c = await client(t, p);
    const peer = await nextPeer(t, auto);
    c.write('y');
    assert.equal(await read(peer, 1), 'y');
  });

  test('join rejects ENOENT when nothing listens (within 1 s)', async (t) => {
    const p = socketPath(tmpDir(t), 'nobody');
    const join = make(t, p, { create: false });
    await assert.rejects(withTimeout(join.prepare(never()), 1000, 'join prepare'), isCode('ENOENT'));
  });

  test('Unix only: a relative path is resolved against the cwd at construction: a later chdir cannot redirect listen, connect or the cleanup', { skip: noSocketFiles }, async (t) => {
    const dir = tmpDir(t);
    const elsewhere = tmpDir(t);
    const cwd = process.cwd();
    t.after(() => process.chdir(cwd));
    process.chdir(dir);
    const host = make(t, 'rel.sock');
    const join = make(t, 'rel.sock', { create: false });
    process.chdir(elsewhere);
    await host.prepare(never());
    assert.ok(fs.lstatSync(path.join(dir, 'rel.sock')).isSocket(), 'listening where the path pointed at construction');
    await join.prepare(never());
    const [hpeer, jpeer] = await withTimeout(Promise.all([host.nextPeer(never()), join.nextPeer(never())]), SLOW, 'peers');
    track(t, hpeer);
    track(t, jpeer);
    jpeer.write('r');
    assert.equal(await read(hpeer, 1), 'r');
    assert.deepEqual(fs.readdirSync(elsewhere), []);
    host.release();
    assert.equal(fs.existsSync(path.join(dir, 'rel.sock')), false, 'removed from there too');
    process.chdir(cwd);
  });

  test('Unix only: a stale socket file (its server was killed) is left alone: host rejects EADDRINUSE, join and auto reject ECONNREFUSED', { skip: noSocketFiles }, async (t) => {
    const p = path.join(tmpDir(t), 'stale.sock');
    const r = await runNode(
      `const s = require('net').createServer();
       s.listen(${JSON.stringify(p)}, () => process.kill(process.pid, 'SIGKILL'));`,
      { timeout: SLOW },
    );
    assert.equal(r.signal, 'SIGKILL', r.stderr);
    assert.ok(fs.lstatSync(p).isSocket(), 'the killed server left its socket file behind');
    await assert.rejects(make(t, p).prepare(never()), isCode('EADDRINUSE'));
    await assert.rejects(make(t, p, { create: false }).prepare(never()), isCode('ECONNREFUSED'));
    await assert.rejects(make(t, p, { create: 'auto' }).prepare(never()), isCode('ECONNREFUSED'));
    assert.ok(fs.lstatSync(p).isSocket(), 'never removed: it might belong to a live process');
  });

  test('Unix only: the host applies mode to the socket file whatever the umask, before prepare() resolves', { skip: noSocketFiles }, async (t) => {
    const dir = tmpDir(t);
    const umask = process.umask(0); // permissive: without the chmod the socket file would be 0777
    t.after(() => process.umask(umask));
    for (const mode of [0o600, 0o640]) {
      const p = path.join(dir, `${mode.toString(8)}.sock`);
      const host = make(t, p, { mode });
      const pending = host.prepare(never());
      assert.equal(fs.lstatSync(p).mode & 0o777, mode, `0o${mode.toString(8)}: set in the same step as the listen`);
      await pending;
      const c = await client(t, p); // the owner can still connect
      const peer = await nextPeer(t, host);
      c.write('m');
      assert.equal(await read(peer, 1), 'm');
    }
    process.umask(umask);
  });

  test('Unix only: a host whose listen fails, or that joins instead, never changes the mode of what is already at the path', { skip: noSocketFiles }, async (t) => {
    const dir = tmpDir(t);
    const p = path.join(dir, 'taken.sock');
    await make(t, p, { mode: 0o600 }).prepare(never());
    await assert.rejects(make(t, p, { mode: 0o666 }).prepare(never()), isCode('EADDRINUSE'));
    const auto = make(t, p, { create: 'auto', mode: 0o666 });
    await auto.prepare(never());
    assert.equal(auto.retriesProbes, false);
    assert.equal(fs.lstatSync(p).mode & 0o777, 0o600, "the other host's socket file");
    const file = path.join(dir, 'file');
    fs.writeFileSync(file, 'keep me');
    fs.chmodSync(file, 0o644);
    await assert.rejects(make(t, file, { mode: 0o600 }).prepare(never()), isCode('EADDRINUSE'));
    assert.equal(fs.lstatSync(file).mode & 0o777, 0o644, 'a regular file at the path');
  });

  test('Unix only: a chmod failure closes the server and rejects with the errno', { skip: noSocketFiles }, async (t) => {
    const p = path.join(tmpDir(t), 'chmod.sock');
    const before = await snapshot();
    t.mock.method(fsModule, 'chmodSync', () => {
      throw Object.assign(new Error(`EPERM: operation not permitted, chmod '${p}'`), { code: 'EPERM', syscall: 'chmod', path: p });
    });
    const host = new SocketTransport(options(p));
    t.after(() => host.release());
    await assert.rejects(host.prepare(never()), (e: unknown) => isCode('EPERM')(e) && (e as NamedPipeError).path === p);
    assert.equal(fs.existsSync(p), false, 'the server was closed, which removes its socket file');
    await assertNoLeaks(before);
  });

  test('Unix only: a socket file replaced before its mode is set (a symlink to one of your files, or not yours) is refused with ERR_UNSAFE_PIPE; nothing is chmodded', { skip: noSocketFiles }, async (t) => {
    const dir = tmpDir(t);
    const before = await snapshot();
    const target = path.join(dir, 'private');
    fs.writeFileSync(target, 'keep me');
    fs.chmodSync(target, 0o600);
    const p = path.join(dir, 'swapped.sock');
    // right after listen() bound the socket file, before the transport sets its mode: what an attacker who can delete
    // entries in the directory would do
    const hook = onCreated(t, 'createServer', (created) => {
      const server = created as net.Server;
      const listen = server.listen.bind(server) as (...args: unknown[]) => net.Server;
      (server as unknown as { listen: (...args: unknown[]) => net.Server }).listen = (...args: unknown[]) => {
        const out = listen(...args);
        fs.unlinkSync(p);
        fs.symlinkSync(target, p);
        return out;
      };
    });
    const host = new SocketTransport(options(p, { mode: 0o666 }));
    t.after(() => host.release());
    await assert.rejects(host.prepare(never()), (e: unknown) => {
      isCode('ERR_UNSAFE_PIPE')(e);
      assert.match((e as NamedPipeError).message, /replaced before its permissions could be set/);
      return true;
    });
    hook.mock.restore();
    assert.equal(fs.statSync(target).mode & 0o777, 0o600, 'the symlink target keeps its mode');
    assert.equal(fs.readFileSync(target, 'utf8'), 'keep me');

    // a socket file that is not yours (uid mocked: as if another user had put their own socket there)
    const q = path.join(dir, 'theirs.sock');
    const me = process.getuid!();
    const uid = mockUid(t, () => me + 1);
    const other = new SocketTransport(options(q, { mode: 0o666 }));
    t.after(() => other.release());
    await assert.rejects(other.prepare(never()), isCode('ERR_UNSAFE_PIPE'));
    uid.mock.restore();
    assert.equal(fs.existsSync(q), false, 'the server was closed');
    await assertNoLeaks(before);
  });

  test('Unix only: the trust checks follow the effective uid: with only the real uid another user\'s (as after process.seteuid()), a host accepts its own fresh socket and a join its own socket in a world-writable directory', { skip: noSocketFiles }, async (t) => {
    const p = path.join(dirWithMode(tmpDir(t), 'pub', 0o1777), 'pub.sock');
    const me = process.geteuid!();
    t.mock.method(process as unknown as { getuid(): number }, 'getuid', () => me + 1);
    const host = make(t, p);
    await host.prepare(never());
    assert.ok(fs.lstatSync(p).isSocket());
    for (const create of [false, 'auto'] as const) {
      const join = make(t, p, { create, direction: 'receive' });
      await join.prepare(never());
      track(t, await withTimeout(join.nextPeer(never()), SLOW, 'join nextPeer'));
    }
  });

  test('Unix only: join accepts its own socket in a world-writable directory', { skip: noSocketFiles }, async (t) => {
    const p = path.join(dirWithMode(tmpDir(t), 'pub', 0o1777), 'pub.sock');
    const host = make(t, p);
    await host.prepare(never());
    for (const create of [false, 'auto'] as const) {
      const join = make(t, p, { create, direction: 'receive' });
      await join.prepare(never());
      assert.equal(join.retriesProbes, false);
      track(t, await withTimeout(join.nextPeer(never()), SLOW, 'join nextPeer'));
    }
  });

  test("Unix only: join refuses another user's socket in a directory you or root do not control with ERR_UNSAFE_PIPE, without connecting (uid mocked)", { skip: noSocketFiles || rootOwnsEverything }, async (t) => {
    // With getuid mocked, the sockets *and* the directories this test creates belong to "another user" (see the FIFO
    // counterpart; a foreign socket in a directory you control is covered by the isUnsafePipe table).
    const dir = tmpDir(t);
    const paths = [
      path.join(dirWithMode(dir, 'world', 0o1777), 's.sock'),
      path.join(dirWithMode(dir, 'group', 0o775), 's.sock'),
      path.join(dirWithMode(dir, 'theirs', 0o755), 's.sock'),
    ];
    for (const p of paths) await make(t, p).prepare(never());
    const connects = spyConnects(t);
    const me = process.getuid!();
    mockUid(t, () => me + 1);
    for (const p of paths) {
      for (const create of [false, 'auto'] as const) {
        await assert.rejects(make(t, p, { create }).prepare(never()), (e: unknown) => {
          isCode('ERR_UNSAFE_PIPE')(e);
          const { message } = e as NamedPipeError;
          assert.ok(message.includes(p), message);
          assert.match(message, /is a socket that belongs to another user/);
          assert.match(message, /not controlled by you or root/);
          return true;
        });
      }
      assert.equal(connects(), 0, `${p}: never connected`);
      assert.ok(fs.lstatSync(p).isSocket(), `${p}: left alone`);
    }
  });

  test("Unix only: another user's socket in a directory root controls joins, but not through another user's symlink (uid mocked, directory mocked root-owned)", { skip: noSocketFiles || rootOwnsEverything }, async (t) => {
    const dir = tmpDir(t);
    const real = dirWithMode(dir, 'real', 0o755);
    const link = path.join(dir, 'link');
    fs.symlinkSync(real, link);
    const p = path.join(real, 's.sock');
    await make(t, p).prepare(never());
    mockRootOwned(t, [real, link]);
    const connects = spyConnects(t);
    const me = process.getuid!();
    mockUid(t, () => me + 1); // the socket and the symlink now belong to "another user"; the directory to root
    const join = make(t, p, { create: false });
    await join.prepare(never());
    track(t, await withTimeout(join.nextPeer(never()), SLOW, 'join nextPeer'));
    const joined = connects();
    const viaLink = path.join(link, 's.sock');
    for (const create of [false, 'auto'] as const) {
      await assert.rejects(make(t, viaLink, { create }).prepare(never()), isCode('ERR_UNSAFE_PIPE'));
    }
    assert.equal(connects(), joined, 'never connected through the foreign symlink');
  });

  test('Unix only: join refuses what is not a socket (a regular file, a symlink even to a live socket) with ENOTSOCK, without connecting', { skip: noSocketFiles }, async (t) => {
    const dir = tmpDir(t);
    const live = path.join(dir, 'live.sock');
    await make(t, live).prepare(never());
    const file = path.join(dir, 'file');
    fs.writeFileSync(file, 'keep me');
    const link = path.join(dir, 'link.sock');
    fs.symlinkSync(live, link);
    const connects = spyConnects(t);
    for (const p of [file, link]) {
      await assert.rejects(make(t, p, { create: false }).prepare(never()), isCode('ENOTSOCK'));
      assert.equal(connects(), 0, `${p}: never connected`);
    }
    assert.equal(fs.readFileSync(file, 'utf8'), 'keep me');
  });

  for (const { by, how } of JOINS) {
    const reachesChecked = by !== 'path';
    test(`Unix only, ${how}: a socket swapped in between the check and the connect, in a sticky directory like /tmp, is ${reachesChecked ? 'never reached: the join connects to the checked socket' : 'refused (dev/ino changed) and the connection closed'}`, { skip: noSocketFiles }, async (t) => {
      const dir = dirWithMode(tmpDir(t), 'shared', 0o1777);
      const p = path.join(dir, 'checked.sock');
      const q = path.join(dir, 'swapped.sock');
      const checked = make(t, p);
      await checked.prepare(never());
      const swapped = make(t, q);
      await swapped.prepare(never());
      const realConnect = netModule.connect as (...args: unknown[]) => net.Socket;
      t.mock.method(netModule, 'connect', function (this: unknown, ...args: unknown[]) {
        fs.renameSync(q, p); // after the check, before the connect: the path now names another socket
        return realConnect.apply(this, args);
      });
      const join = make(t, p, { create: false, joinBy: by });
      if (reachesChecked) {
        await withTimeout(join.prepare(never()), SLOW, 'join prepare');
        const served = track(t, await withTimeout(checked.nextPeer(never()), SLOW, 'nextPeer on the checked socket'));
        const client = track(t, await withTimeout(join.nextPeer(never()), SLOW, 'join nextPeer'));
        const got = drain(client);
        served.end('from the checked socket');
        assert.deepEqual(await got, { data: 'from the checked socket', ended: true });
        return;
      }
      await assert.rejects(join.prepare(never()), (e: unknown) => {
        isCode('ERR_UNSAFE_PIPE')(e);
        const { message } = e as NamedPipeError;
        assert.match(message, /changed while connecting \(it is no longer the socket that was checked at that path\)/);
        // another socket is there: tampering, not the session that started early, so no "where to put it instead"
        assert.doesNotMatch(message, REMEDY);
        return true;
      });
      // the connection went to the swapped-in socket, and the refused join closed it
      const reached = await withTimeout(swapped.nextPeer(never()), SLOW, 'nextPeer on the swapped-in socket');
      assert.equal((await drain(reached)).data, '');
    });
  }

  test('Unix only: net.connect() on a Unix socket path makes its connect(2) call before it returns: the socket file removed right after it returned does not stop the connection (a join through a pin or a private link, and the look at the path right after the connect, depend on this)', { skip: noSocketFiles }, async (t) => {
    const p = path.join(tmpDir(t), 'pin.sock');
    const server = net.createServer((s) => {
      track(t, s);
      s.end('reached');
    });
    t.after(() => server.close());
    server.listen({ path: p });
    await withTimeout(once(server, 'listening'), SLOW, 'listen');
    const c = net.connect({ path: p });
    fs.unlinkSync(p); // nothing has yielded since net.connect() returned: a connect(2) made later would fail ENOENT
    track(t, c);
    await withTimeout(once(c, 'connect'), SLOW, 'connect');
    assert.deepEqual(await drain(c), { data: 'reached', ended: true });
  });

  // A host that commits to a join at once closes its listener, and libuv then removes the socket file, often
  // before the joining process sees its connection made (a sender host with data already written does this). A Linux
  // join by the path (no pin or private link to be had) looks at the path again right after net.connect() returned, when
  // the connect(2) call has been made: the same socket, unchanged (dev, ino, link count, owner, ctime), proves the
  // connection reached the socket that was checked, wherever the socket lives. The listener is left open here, so an
  // accepted connection is served as usual.
  for (const [where, mode] of [
    ['a private directory', 0o700],
    ['a directory you own with mode 1777 (sticky, like /tmp: others may create entries)', 0o1777],
    ['a directory you own with mode 0777 (no sticky bit)', 0o777],
  ] as const) {
    test(`Linux only, joining by the path: a join whose socket is removed once its connection is made (the host committed and closed its listener) is accepted in ${where}: the path named the checked socket right after the connect`, { skip: noFastPath }, async (t) => {
      const p = path.join(dirWithMode(tmpDir(t), 'd', mode), 'gone.sock');
      const host = make(t, p);
      await host.prepare(never());
      const realConnect = netModule.connect as (...args: unknown[]) => net.Socket;
      t.mock.method(netModule, 'connect', function (this: unknown, ...args: unknown[]) {
        const sock = realConnect.apply(this, args);
        // first 'connect' listener, so before the transport's own continuation
        sock.once('connect', () => fs.unlinkSync(p));
        return sock;
      });
      const join = make(t, p, { create: false, direction: 'receive', joinBy: 'path' });
      await withTimeout(join.prepare(never()), SLOW, 'join prepare');
      const served = track(t, await withTimeout(host.nextPeer(never()), SLOW, 'host nextPeer'));
      const client = track(t, await withTimeout(join.nextPeer(never()), SLOW, 'join nextPeer'));
      const got = drain(client);
      served.end('hello');
      assert.deepEqual(await got, { data: 'hello', ended: true }, 'the accepted connection works');
      assert.equal(fs.existsSync(p), false);
    });
  }

  // The socket is gone in the very instant of the connect, as when the host committed to this connection at once. A
  // join through a pin reached the checked socket all the same: accepted wherever it lives; so did one through a
  // private link, which it makes where the directory keeps its entries (sticky). A join by the path decides
  // by the check after the 'connect' event (on Linux, when the path changed between the connect and the look right
  // after it): a missing path is accepted only where nobody but you or root can create an entry; a different socket
  // there is always refused (the swap tests). The sticky bit is not enough: once the socket is gone, anyone may bind a
  // new one at the free name and remove it again.
  for (const [where, mode, acceptedByPath] of [
    ['a private directory', 0o700, true],
    ['a directory you own with mode 1777 (sticky, like /tmp: others may create entries)', 0o1777, false],
    ['a directory you own with mode 0777 (no sticky bit)', 0o777, false],
  ] as const) for (const { by, how } of JOINS) {
    const sticky = (mode & 0o1000) !== 0;
    const accepted = by === 'pin' || (by === 'link' && sticky) || acceptedByPath;
    const note = by === 'link' && !sticky ? ' (where no private link is needed or safe, so it goes by the path)' : '';
    test(`Unix only, ${how}${note}: a join whose socket is removed in the instant of its connect is ${accepted ? 'accepted' : 'refused'} in ${where}`, { skip: noSocketFiles }, async (t) => {
      const p = path.join(dirWithMode(tmpDir(t), 'd', mode), 'gone.sock');
      const host = make(t, p);
      await host.prepare(never());
      const realConnect = netModule.connect as (...args: unknown[]) => net.Socket;
      t.mock.method(netModule, 'connect', function (this: unknown, ...args: unknown[]) {
        const sock = realConnect.apply(this, args);
        fs.unlinkSync(p); // after the connect(2) call, before net.connect() returns
        return sock;
      });
      const join = make(t, p, { create: false, direction: 'receive', joinBy: by });
      if (accepted) {
        await withTimeout(join.prepare(never()), SLOW, 'join prepare');
        const served = track(t, await withTimeout(host.nextPeer(never()), SLOW, 'host nextPeer'));
        const client = track(t, await withTimeout(join.nextPeer(never()), SLOW, 'join nextPeer'));
        const got = drain(client);
        served.end('hello');
        assert.deepEqual(await got, { data: 'hello', ended: true }, 'the accepted connection works');
      } else {
        await assert.rejects(join.prepare(never()), (e: unknown) => {
          isCode('ERR_UNSAFE_PIPE')(e);
          const { message } = e as NamedPipeError;
          assert.ok(message.includes(p), message);
          assert.match(message, /changed while connecting/);
          assert.match(message, /disappeared right after connecting/);
          assert.match(message, /had already started its session/);
          assert.match(message, /other users can create entries in its directory/);
          assert.match(message, REMEDY);
          assert.match(message, /create: true/);
          assert.doesNotMatch(message, /inode/);
          return true;
        });
        // the refused join closed its connection
        const served = await withTimeout(host.nextPeer(never()), SLOW, 'host nextPeer');
        assert.equal((await drain(served)).data, '');
      }
      assert.equal(fs.existsSync(p), false);
    });
  }

  test('Unix only, joining by the path: a join whose socket is gone at the check after the connect, in a directory that cannot be read any more, is refused', { skip: noSocketFiles }, async (t) => {
    const dir = dirWithMode(tmpDir(t), 'd', 0o700);
    const p = path.join(dir, 'gone.sock');
    const host = make(t, p);
    await host.prepare(never());
    let connected = false;
    const realConnect = netModule.connect as (...args: unknown[]) => net.Socket;
    t.mock.method(netModule, 'connect', function (this: unknown, ...args: unknown[]) {
      const sock = realConnect.apply(this, args);
      connected = true;
      fs.unlinkSync(p);
      return sock;
    });
    // the directory reads fine for the check before the connect, and fails (EACCES) for the check after it
    const realStat = fsModule.statSync as (...args: unknown[]) => fs.Stats;
    t.mock.method(fsModule, 'statSync', function (this: unknown, ...args: unknown[]) {
      if (connected && args[0] === dir) throw Object.assign(new Error(`EACCES: permission denied, stat '${dir}'`), { code: 'EACCES' });
      return realStat.apply(this, args);
    });
    await assert.rejects(make(t, p, { create: false, direction: 'receive', joinBy: 'path' }).prepare(never()), (e: unknown) => {
      isCode('ERR_UNSAFE_PIPE')(e);
      const { message } = e as NamedPipeError;
      assert.match(message, /changed while connecting/);
      assert.match(message, /disappeared right after connecting/);
      assert.match(message, /its directory could not be checked/);
      assert.match(message, REMEDY);
      return true;
    });
    assert.ok(connected, 'it got as far as the check after the connect');
    const served = await withTimeout(host.nextPeer(never()), SLOW, 'host nextPeer');
    assert.equal((await drain(served)).data, '', 'the refused join closed its connection');
  });

  // The look right after the connect accepts only the very socket the check saw, unchanged. The checked inode
  // cannot leave the path and come back without its link count or ctime changing: here another socket takes the path
  // for the connect, and the checked one is linked back at once, through a second link made for that. The connection
  // reached the other socket; the look sees the checked socket's dev and ino again, but one more link and a new ctime, so
  // the check after the 'connect' event decides, and by then the path is gone, in a shared directory: refused.
  test('Linux only, joining by the path: a join is not accepted because the checked socket was linked back at the path right after the connect (its link count and ctime changed): the check after the connect decides', { skip: noFastPath }, async (t) => {
    const dir = dirWithMode(tmpDir(t), 'shared', 0o1777);
    const p = path.join(dir, 'checked.sock');
    const q = path.join(dir, 'other.sock');
    const kept = path.join(dir, 'kept-link');
    const checked = make(t, p);
    await checked.prepare(never());
    const other = make(t, q);
    await other.prepare(never());
    const realConnect = netModule.connect as (...args: unknown[]) => net.Socket;
    t.mock.method(netModule, 'connect', function (this: unknown, ...args: unknown[]) {
      fs.linkSync(p, kept); // a second link to the checked socket
      fs.renameSync(q, p); // the path now names the other socket
      const sock = realConnect.apply(this, args);
      fs.unlinkSync(p);
      fs.linkSync(kept, p); // the checked socket is back at the path before net.connect() returns
      sock.once('connect', () => fs.unlinkSync(p)); // and gone again when the connection is reported
      return sock;
    });
    await assert.rejects(make(t, p, { create: false, direction: 'receive', joinBy: 'path' }).prepare(never()), (e: unknown) => {
      isCode('ERR_UNSAFE_PIPE')(e);
      assert.match((e as NamedPipeError).message, /disappeared right after connecting/);
      return true;
    });
    // the connection had reached the other socket, and the refused join closed it
    const reached = await withTimeout(other.nextPeer(never()), SLOW, 'nextPeer on the other socket');
    assert.equal((await drain(reached)).data, '');
  });

  test('Linux only: a join connects through /proc/self/fd to the socket it pinned, and closes the pin right after, as when the check refuses what it pinned (a regular file, a symlink)', { skip: noPin }, async (t) => {
    const dir = tmpDir(t);
    const p = path.join(dir, 'pinned.sock');
    const host = make(t, p);
    await host.prepare(never());
    const file = path.join(dir, 'file');
    fs.writeFileSync(file, '');
    const link = path.join(dir, 'link.sock');
    fs.symlinkSync(p, link);
    const stillOpen = spyOpenFds(t);
    const connects = t.mock.method(netModule, 'connect');
    for (const q of [file, link]) {
      await assert.rejects(make(t, q, { create: false }).prepare(never()), isCode('ENOTSOCK'));
      assert.deepEqual(stillOpen(), [], `${q}: its pin is closed`);
    }
    assert.equal(connects.mock.callCount(), 0, 'nothing was connected to');
    const join = make(t, p, { create: false });
    await withTimeout(join.prepare(never()), SLOW, 'join prepare');
    assert.deepEqual(stillOpen(), [], 'the pin is closed once net.connect() returned');
    assert.equal(connects.mock.callCount(), 1);
    assert.match((connects.mock.calls[0].arguments[0] as unknown as { path: string }).path, /^\/proc\/self\/fd\/\d+$/);
    const served = track(t, await withTimeout(host.nextPeer(never()), SLOW, 'host nextPeer'));
    const client = track(t, await withTimeout(join.nextPeer(never()), SLOW, 'join nextPeer'));
    const got = drain(client);
    served.end('through the pin');
    assert.deepEqual(await got, { data: 'through the pin', ended: true });
  });

  type StatFn = (...args: unknown[]) => fs.BigIntStats;
  for (const [proc, mockProc] of [
    ['cannot be followed', (_stat: StatFn, args: unknown[]) => {
      throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${String(args[0])}'`), { code: 'ENOENT' });
    }],
    // the directory the test works in: the same device, another inode
    ['leads to another file', (stat: StatFn, _args: unknown[], base: string) => stat(base, { bigint: true })],
    ['leads to the same inode number on another device', (stat: StatFn, args: unknown[]) => {
      const real = stat(args[0], { bigint: true });
      return Object.assign(Object.create(Object.getPrototypeOf(real) as object) as fs.BigIntStats, real, { dev: real.dev + 1n });
    }],
  ] as const) {
    test(`Linux only: where /proc/self/fd/N ${proc} (no /proc), a join closes its pin and goes through a private link in a sticky directory, else by the path`, { skip: noPin }, async (t) => {
      const base = tmpDir(t);
      const realStat = fsModule.statSync as StatFn;
      t.mock.method(fsModule, 'statSync', function (this: unknown, ...args: unknown[]) {
        if (String(args[0]).startsWith('/proc/self/fd/')) return mockProc((...a: unknown[]) => realStat.apply(this, a), args, base);
        return realStat.apply(this, args);
      });
      const stillOpen = spyOpenFds(t);
      const targets: string[] = [];
      let removeAtConnect: string | undefined;
      const realConnect = netModule.connect as (...args: unknown[]) => net.Socket;
      t.mock.method(netModule, 'connect', function (this: unknown, ...args: unknown[]) {
        targets.push((args[0] as { path: string }).path);
        const sock = realConnect.apply(this, args);
        if (removeAtConnect !== undefined) fs.unlinkSync(removeAtConnect);
        return sock;
      });
      for (const [mode, linked] of [[0o1777, true], [0o777, false]] as const) {
        const dir = dirWithMode(base, mode.toString(8), mode);
        const p = path.join(dir, 's.sock');
        await make(t, p).prepare(never());
        // removed in the instant of the connect: accepted through the link, refused by the path (others may create
        // entries in both directories)
        targets.length = 0;
        removeAtConnect = p;
        const join = make(t, p, { create: false });
        if (linked) {
          await withTimeout(join.prepare(never()), SLOW, 'join prepare');
          assert.equal(targets.length, 1);
          assert.match(path.basename(path.dirname(targets[0])), /^\.np-/, 'connected through a private link');
        } else {
          await assert.rejects(join.prepare(never()), (e: unknown) => {
            isCode('ERR_UNSAFE_PIPE')(e);
            assert.match((e as NamedPipeError).message, /disappeared right after connecting/);
            return true;
          });
          assert.deepEqual(targets, [p], 'connected to the path');
        }
        removeAtConnect = undefined;
        assert.deepEqual(stillOpen(), [], 'the pin is closed');
        assert.deepEqual(fs.readdirSync(dir), [], 'nothing left behind');
      }
    });
  }

  test('Linux only: where the pin is refused (a sandbox or the kernel refusing O_PATH: EPERM, ENOSYS, EINVAL, EOPNOTSUPP), a join checks the path itself and goes by it; a socket missing at the pin fails as lstat says', { skip: noPin }, async (t) => {
    const dir = tmpDir(t);
    const p = path.join(dir, 's.sock');
    await make(t, p).prepare(never());
    const realOpen = fsModule.openSync as (...args: unknown[]) => number;
    let code = 'EPERM';
    t.mock.method(fsModule, 'openSync', function (this: unknown, ...args: unknown[]) {
      if (args[0] === p && args[1] === PATH_FD_FLAGS) throw Object.assign(new Error(`${code}: open '${p}'`), { code });
      return realOpen.apply(this, args);
    });
    const targets = spyTargets(t);
    for (code of ['EPERM', 'ENOSYS', 'EINVAL', 'EOPNOTSUPP']) {
      targets.length = 0;
      const join = make(t, p, { create: false });
      await withTimeout(join.prepare(never()), SLOW, 'join prepare');
      assert.deepEqual(targets, [p], `${code}: connected to the path`);
    }
    const missing = path.join(dir, 'missing.sock');
    await assert.rejects(make(t, missing, { create: false }).prepare(never()), (e: unknown) => {
      isCode('ENOENT')(e);
      assert.equal((e as NamedPipeError).syscall, 'lstat');
      assert.equal((e as NamedPipeError).message, `lstat ENOENT ${missing}`);
      return true;
    });
  });

  for (const [code, why] of [
    ['ENOENT', 'moved away'],
    ['ENOTDIR', 'moved away (a directory on its path swapped for a file)'],
    ['EACCES', 'out of reach (search permission taken away on a directory of someone else\'s)'],
    ['ENFILE', 'out of reach (the system\'s file table filled up)'],
  ] as const) {
    test(`Linux only: a socket ${why} for the instant of the pin, but there for the check, is pinned again, and the join refused if the pin fails again: it never pushes the join onto the path`, { skip: noPin }, async (t) => {
      const dir = dirWithMode(tmpDir(t), 'shared', 0o777); // where a join by the path is the weakest
      const p = path.join(dir, 's.sock');
      await make(t, p).prepare(never());
      const realOpen = fsModule.openSync as (...args: unknown[]) => number;
      let failFor = 0;
      t.mock.method(fsModule, 'openSync', function (this: unknown, ...args: unknown[]) {
        if (args[0] === p && args[1] === PATH_FD_FLAGS && failFor > 0) {
          failFor--;
          throw Object.assign(new Error(`${code}: open '${p}'`), { code, syscall: 'open', path: p });
        }
        return realOpen.apply(this, args);
      });
      const stillOpen = spyOpenFds(t);
      const targets = spyTargets(t);
      failFor = 1;
      await withTimeout(make(t, p, { create: false }).prepare(never()), SLOW, 'join prepare');
      assert.equal(targets.length, 1);
      assert.match(targets[0], /^\/proc\/self\/fd\/\d+$/, 'connected through the second pin');
      targets.length = 0;
      failFor = 2;
      await assert.rejects(make(t, p, { create: false }).prepare(never()), (e: unknown) => {
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          isCode('ERR_UNSAFE_PIPE')(e);
          assert.match((e as NamedPipeError).message, /changed while connecting/);
        } else {
          isCode(code)(e);
          assert.equal((e as NamedPipeError).message, `open ${code} ${p}`);
        }
        return true;
      });
      assert.deepEqual(targets, [], 'never connected');
      assert.deepEqual(stillOpen(), [], 'no pin left open');
    });
  }

  for (const { by, how } of JOINS) {
    test(`Unix only, ${how}: a join to a socket you may not write to, in a sticky directory like /tmp, fails EACCES, naming the pipe's path`, { skip: noSocketFiles || (isRoot && 'root may connect to any socket') }, async (t) => {
      const dir = dirWithMode(tmpDir(t), 'shared', 0o1777);
      const p = path.join(dir, 'read-only.sock');
      await make(t, p, { mode: 0o400 }).prepare(never());
      await assert.rejects(make(t, p, { create: false, joinBy: by }).prepare(never()), (e: unknown) => {
        isCode('EACCES')(e);
        const err = e as NamedPipeError;
        assert.equal(err.path, p);
        assert.equal(err.message, `connect EACCES ${p}`);
        // so does its cause: not the pin's /proc/self/fd/N, nor the private link that is gone by now
        const shown = inspect(err, { depth: 5 });
        assert.doesNotMatch(shown, /\/proc\/self\/fd|\.np-/, shown);
        assert.ok(shown.includes(p), shown);
        return true;
      });
      assert.deepEqual(fs.readdirSync(dir), ['read-only.sock'], 'nothing left behind');
    });

    test(`Unix only, ${how}: a join whose net.connect() throws fails naming the pipe's path, and leaves nothing behind`, { skip: noSocketFiles }, async (t) => {
      const dir = dirWithMode(tmpDir(t), 'shared', 0o1777);
      const p = path.join(dir, 's.sock');
      await make(t, p).prepare(never());
      t.mock.method(netModule, 'connect', (options: { path: string }) => {
        throw Object.assign(new Error(`connect EINVAL ${options.path}`), { code: 'EINVAL', address: options.path });
      });
      const stillOpen = spyOpenFds(t);
      await assert.rejects(make(t, p, { create: false, joinBy: by }).prepare(never()), (e: unknown) => {
        isCode('EINVAL')(e);
        const shown = inspect(e, { depth: 5 });
        assert.doesNotMatch(shown, /\/proc\/self\/fd|\.np-/, shown);
        assert.ok(shown.includes(p), shown);
        return true;
      });
      assert.deepEqual(stillOpen(), [], 'no pin left open');
      assert.deepEqual(fs.readdirSync(dir), ['s.sock'], 'nothing left behind');
    });
  }

  test('Unix only (Linux and macOS): a join through a private link connects through a hard link in a directory of its own next to the socket, and leaves nothing behind', { skip: noLink }, async (t) => {
    const dir = dirWithMode(tmpDir(t), 'shared', 0o1777);
    const p = path.join(dir, 's.sock');
    const host = make(t, p);
    await host.prepare(never());
    const targets = spyTargets(t);
    const join = make(t, p, { create: false, joinBy: 'link' });
    await withTimeout(join.prepare(never()), SLOW, 'join prepare');
    assert.equal(targets.length, 1);
    assert.equal(path.dirname(path.dirname(targets[0])), dir, targets[0]);
    assert.match(path.basename(path.dirname(targets[0])), /^\.np-.{6}$/);
    assert.deepEqual(fs.readdirSync(dir), ['s.sock'], 'the link and its directory are gone');
    const served = track(t, await withTimeout(host.nextPeer(never()), SLOW, 'host nextPeer'));
    const client = track(t, await withTimeout(join.nextPeer(never()), SLOW, 'join nextPeer'));
    const got = drain(client);
    served.end('through the link');
    assert.deepEqual(await got, { data: 'through the link', ended: true });
  });

  test('Unix only (Linux and macOS): a join through a private link refuses a path that changed between the check and the link (another socket, or a symlink to one, which macOS would follow), without connecting, and leaves nothing behind', { skip: noLink }, async (t) => {
    const dir = dirWithMode(tmpDir(t), 'shared', 0o1777);
    const p = path.join(dir, 'checked.sock');
    const q = path.join(dir, 'other.sock');
    await make(t, p).prepare(never());
    await make(t, q).prepare(never());
    const connects = spyConnects(t);
    const realLink = fsModule.linkSync as (...args: unknown[]) => void;
    for (const swap of [
      () => fs.renameSync(q, p),
      () => {
        fs.unlinkSync(p);
        fs.symlinkSync(q, p);
      },
    ]) {
      let swapped = false;
      const link = t.mock.method(fsModule, 'linkSync', function (this: unknown, ...args: unknown[]) {
        if (!swapped) {
          swapped = true;
          swap(); // after the check, before the link
        }
        return realLink.apply(this, args);
      });
      await assert.rejects(make(t, p, { create: false, joinBy: 'link' }).prepare(never()), (e: unknown) => {
        isCode('ERR_UNSAFE_PIPE')(e);
        assert.match((e as NamedPipeError).message, /changed while connecting \(it is no longer the socket that was checked at that path\)/);
        return true;
      });
      link.mock.restore();
      assert.ok(swapped);
      assert.equal(connects(), 0, 'never connected');
      assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith('.np-')), [], 'nothing left behind');
      // for the next round: a fresh pair
      fs.rmSync(p, { force: true });
      fs.rmSync(q, { force: true });
      await make(t, p).prepare(never());
      await make(t, q).prepare(never());
    }
  });

  test('Unix only (Linux and macOS): a join through a private link refuses a link that is not a socket owned by the checked socket\'s owner (the same inode number reused for another file), without connecting, and leaves nothing behind', { skip: noLink }, async (t) => {
    const dir = dirWithMode(tmpDir(t), 'shared', 0o1777);
    const p = path.join(dir, 's.sock');
    await make(t, p).prepare(never());
    const connects = spyConnects(t);
    const realLstat = fsModule.lstatSync as (...args: unknown[]) => fs.BigIntStats;
    for (const [what, change] of [
      ['another owner', (st: fs.BigIntStats) => Object.assign(st, { uid: st.uid + 1n })],
      ['not a socket', (st: fs.BigIntStats) => Object.assign(st, { isSocket: () => false })],
    ] as const) {
      const lstat = t.mock.method(fsModule, 'lstatSync', function (this: unknown, ...args: unknown[]) {
        const st = realLstat.apply(this, args);
        return path.basename(path.dirname(String(args[0]))).startsWith('.np-') ? change(st) : st;
      });
      await assert.rejects(make(t, p, { create: false, joinBy: 'link' }).prepare(never()), (e: unknown) => {
        isCode('ERR_UNSAFE_PIPE')(e);
        assert.match((e as NamedPipeError).message, /changed while connecting/, what);
        return true;
      });
      assert.ok(lstat.mock.calls.some((c) => String(c.arguments[0]).includes('.np-')), `${what}: the link was looked at`);
      lstat.mock.restore();
      assert.equal(connects(), 0, `${what}: never connected`);
      assert.deepEqual(fs.readdirSync(dir), ['s.sock'], `${what}: nothing left behind`);
    }
  });

  test('Unix only (Linux and macOS): a join goes by the path where a private link is not needed (a directory only you can write to), not safe (no sticky bit), or cannot be made (mkdtemp or link fails, or its path would be too long)', { skip: noLink }, async (t) => {
    const base = tmpDir(t);
    const max = process.platform === 'linux' ? 108 : 104;
    // a sticky directory whose path leaves room for the socket's, but not for `/.np-XXXXXX/s`
    let long = dirWithMode(base, 'l', 0o755);
    const room = max - 10 - Buffer.byteLength(long) - 1;
    assert.ok(room > 0, 'the temporary directory leaves room');
    long = dirWithMode(long, 'x'.repeat(room), 0o1777);
    const cases: [string, string, () => void][] = [
      ['a directory only you can write to', dirWithMode(base, 'private', 0o700), () => {}],
      ['a directory without the sticky bit', dirWithMode(base, 'open', 0o777), () => {}],
      ['a sticky directory where mkdtemp fails', dirWithMode(base, 'm', 0o1777), () => {
        t.mock.method(fsModule, 'mkdtempSync', () => {
          throw Object.assign(new Error('EACCES: permission denied, mkdtemp'), { code: 'EACCES' });
        });
      }],
      ['a sticky directory where link fails', dirWithMode(base, 'k', 0o1777), () => {
        t.mock.method(fsModule, 'linkSync', () => {
          throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' });
        });
      }],
      ['a sticky directory with no room for the link', long, () => {}],
    ];
    for (const [where, dir, mock] of cases) {
      const p = path.join(dir, 's');
      await make(t, p).prepare(never());
      mock();
      const targets = spyTargets(t);
      const join = make(t, p, { create: false, joinBy: 'link' });
      await withTimeout(join.prepare(never()), SLOW, `${where}: join prepare`);
      assert.deepEqual(targets, [p], `${where}: connected to the path`);
      assert.deepEqual(fs.readdirSync(dir), ['s'], `${where}: nothing left behind`);
      t.mock.restoreAll();
    }
  });

  test('probe connections before the real peer are each yielded and can be dropped; the next nextPeer yields the real client', async (t) => {
    const p = socketPath(tmpDir(t), 'probes');
    const host = make(t, p);
    await host.prepare(never());
    // two probes, like fs.existsSync() on Windows: connect, then leave at once without a byte
    for (let i = 0; i < 2; i++) {
      const probe = net.connect({ path: p });
      probe.on('error', () => {});
      await withTimeout(once(probe, 'connect'), SLOW, 'probe connect');
      probe.destroy();
      await once(probe, 'close');
    }
    const real = await client(t, p);
    real.write('x');
    for (let i = 0; i < 2; i++) {
      const probe = await withTimeout(host.nextPeer(never()), SLOW, `nextPeer (probe ${i + 1})`);
      assert.equal((await drain(probe)).data, '', `probe ${i + 1}: no data, then gone`);
    }
    const peer = await nextPeer(t, host);
    assert.equal(await read(peer, 1), 'x');
  });

  test('peers are handed out paused: data and EOF that arrive before nextPeer() still reach the caller (also an EOF-only session)', async (t) => {
    const dir = tmpDir(t);
    // host: clients write and end before anyone takes their connections
    const p = socketPath(dir, 'early-host');
    const host = make(t, p);
    await host.prepare(never());
    for (const data of ['early', '']) await writeAndEnd(await client(t, p), data);
    await sleep(50); // an unpaused socket would consume the data and the EOF meanwhile
    for (const data of ['early', '']) {
      const hpeer = await nextPeer(t, host);
      assert.equal(hpeer.readableFlowing, false, 'handed out paused');
      assert.deepEqual(await drain(hpeer), { data, ended: true });
    }

    // join: the server writes (or not) and ends as soon as the client connects
    const q = socketPath(dir, 'early-join');
    const replies = ['hi', ''];
    let sent!: () => void;
    const server = net.createServer((s) => {
      track(t, s);
      writeAndEnd(s, replies.shift() ?? '').then(
        () => sent(),
        () => {}, // shows up as a timeout waiting for 'server end'
      );
    });
    t.after(() => server.close());
    server.listen({ path: q });
    await withTimeout(once(server, 'listening'), SLOW, 'listen');
    for (const data of ['hi', '']) {
      const ended = new Promise<void>((resolve) => (sent = resolve));
      const join = make(t, q, { create: false, direction: 'receive' });
      await join.prepare(never());
      await withTimeout(ended, SLOW, 'server end');
      await sleep(50);
      const jpeer = await nextPeer(t, join);
      assert.equal(jpeer.readableFlowing, false, 'handed out paused');
      assert.deepEqual(await drain(jpeer), { data, ended: true });
    }
  });

  test('after commit, further clients are refused; a queued extra is closed; the session keeps working', async (t) => {
    const p = socketPath(tmpDir(t), 'commit');
    const host = make(t, p);
    await host.prepare(never());
    const c = await client(t, p);
    const peer = await nextPeer(t, host);
    const extra = await client(t, p); // connected before the commit: queued (or still in the listen backlog)
    host.commit();
    await withTimeout(once(extra, 'close'), SLOW, 'the queued extra is closed');
    if (isWindows) {
      // net.connect would wait up to 30 s for the busy pipe; a file open fails at once
      await assert.rejects(openAsFile(p), { code: 'EBUSY' });
    } else {
      const err = await withTimeout(connectError(p), SLOW, 'connect after commit');
      assert.ok(err?.code === 'ENOENT' || err?.code === 'ECONNREFUSED', `expected ENOENT or ECONNREFUSED, got ${err?.code}`);
    }
    await assert.rejects(host.nextPeer(never()), isCode('ERR_STREAM_DESTROYED'));
    peer.write('a');
    assert.equal(await read(c, 1), 'a');
    c.write('b');
    assert.equal(await read(peer, 1), 'b');

    // a nextPeer() still waiting when the session commits is rejected too, not left hanging
    const other = make(t, socketPath(tmpDir(t), 'commit-waiting'));
    await other.prepare(never());
    const waiting = other.nextPeer(never());
    other.commit();
    await assert.rejects(withTimeout(waiting, SLOW, 'nextPeer'), isCode('ERR_STREAM_DESTROYED'));
  });

  // A host holds at most 16 connections before its session (queued, or handed out and not closed yet).
  /** Connects `n` clients to `p` that send nothing and read what comes; `closed()` counts those the host has closed. */
  async function clients(t: TestContext, p: string, n: number): Promise<{ socks: net.Socket[]; closed: () => number }> {
    const socks: net.Socket[] = [];
    let closed = 0;
    for (let i = 0; i < n; i++) {
      const c = await client(t, p);
      c.once('close', () => closed++);
      c.resume();
      socks.push(c);
    }
    return { socks, closed: () => closed };
  }

  /** Asserts that `c` is still connected some turns from now: the host kept it. */
  async function kept(c: net.Socket, what: string): Promise<void> {
    await turns(10);
    assert.equal(c.destroyed, false, `${what}: the host closed it`);
  }

  for (const direction of ['receive', 'send'] as const) {
    test(`a host (${direction}) holds at most 16 connections before its session: with 16 still connected, the 17th is closed at once; one the caller closes makes room again`, async (t) => {
      const p = socketPath(tmpDir(t), `cap-${direction}`);
      const host = make(t, p, { direction });
      await host.prepare(never());
      const taking = host.nextPeer(never()); // the first is handed out: it counts until it closes
      const held = await clients(t, p, 17);
      const first = track(t, await withTimeout(taking, SLOW, 'nextPeer'));
      // 15 more are queued; the 17th is closed
      await waitFor('the host to close one', () => held.closed() >= 1);
      await turns(10);
      assert.equal(held.closed(), 1, 'only the newest was closed');
      assert.equal(held.socks[16].destroyed, true, 'the one closed is the 17th');
      first.destroy();
      const next = await client(t, p);
      await kept(next, 'the connection after one was closed');
    });
  }

  test('a host for a sender reads and drops what its queued connections send and keeps them half-open: one that ended its side is handed out ended, and can still be written to', { skip: noHalfClose }, async (t) => {
    const p = socketPath(tmpDir(t), 'send-queue');
    const host = make(t, p, { direction: 'send' });
    await host.prepare(never());
    const c = await client(t, p);
    c.write('dropped');
    c.end(); // half-closes: it still reads
    const got = drain(c);
    await turns(10); // queued meanwhile: nobody has taken it
    const peer = await nextPeer(t, host);
    assert.equal(peer.readableEnded, true, 'its end was seen while it was queued');
    let data = '';
    peer.on('data', (chunk: Buffer) => (data += chunk.toString()));
    peer.end('reply');
    assert.deepEqual(await got, { data: 'reply', ended: true }, 'the half-closed client still receives');
    assert.equal(data, '', 'what it sent was dropped');
  });

  test('a host for a sender at 16 connections closes the oldest queued one that ended its side to let a 17th in; while all are still connected, the 17th is closed at once', { skip: noHalfClose }, async (t) => {
    const p = socketPath(tmpDir(t), 'send-cap');
    const host = make(t, p, { direction: 'send' });
    await host.prepare(never());
    const held = await clients(t, p, 16);
    for (const c of held.socks.slice(0, 4)) c.end(); // four end their side (half-close): still connected
    await turns(10); // the host has read their ends
    const late = await client(t, p);
    await withTimeout(once(held.socks[0], 'close'), SLOW, 'the oldest that ended its side closed by the host');
    await kept(late, 'the 17th');
    assert.equal(held.socks[1].destroyed, false, 'only the oldest that ended was closed');
    assert.equal(held.closed(), 1);
    // take the three others that ended, and the live ones: the queue hands out in arrival order
    for (let i = 1; i < 16; i++) {
      const peer = await nextPeer(t, host);
      assert.equal(peer.readableEnded, i < 4, `connection ${i + 1} ${i < 4 ? 'ended' : 'is still connected'}`);
    }
    // now 16 held again (15 taken, the late one queued), three of them ended but handed out: this transport cannot
    // close those (the caller can, through makeRoom), so with every queued one still connected, the newcomer goes
    const refused = await client(t, p);
    await withTimeout(once(refused, 'close'), SLOW, 'the 18th closed at once');
  });

  test("a host at 16 connections asks the endpoint's makeRoom first: if it closes one it was handed, the newcomer is let in; if not, the newcomer is closed", async (t) => {
    const p = socketPath(tmpDir(t), 'make-room');
    let mayClose: Duplex | undefined;
    let asked = 0;
    const host = make(t, p, {
      makeRoom: () => {
        asked++;
        if (mayClose === undefined) return false;
        mayClose.destroy();
        mayClose = undefined;
        return true;
      },
    });
    await host.prepare(never());
    await clients(t, p, 1);
    const taken = await nextPeer(t, host);
    await clients(t, p, 15); // queued: 16 held
    const refused = await client(t, p);
    await withTimeout(once(refused, 'close'), SLOW, 'the 17th closed: makeRoom closed nothing');
    assert.equal(asked, 1);
    mayClose = taken;
    const late = await client(t, p);
    await kept(late, 'the 17th once makeRoom closed one');
    assert.equal(asked, 2);
    assert.equal(taken.destroyed, true);
  });

  test('release before any client: path is free again', async (t) => {
    const p = socketPath(tmpDir(t), 'free');
    const before = await snapshot();
    const first = new SocketTransport(options(p));
    t.after(() => first.release());
    await first.prepare(never());
    first.release();
    if (!isWindows) assert.equal(fs.existsSync(p), false, 'the socket file is gone at once');
    const second = await hostWhenFree(p);
    second.release();
    await assertNoLeaks(before);
  });

  test('release destroys queued connections, leaves a handed-out peer alone and frees the path', async (t) => {
    const p = socketPath(tmpDir(t), 'release');
    const before = await snapshot();
    const host = new SocketTransport(options(p));
    t.after(() => host.release());
    await host.prepare(never());
    const c1 = await client(t, p);
    const peer = await withTimeout(host.nextPeer(never()), SLOW, 'nextPeer');
    track(t, peer);
    const c2 = await client(t, p);
    host.release();
    await withTimeout(once(c2, 'close'), SLOW, 'the queued connection is closed');
    assert.equal(peer.destroyed, false);
    peer.write('z');
    assert.equal(await read(c1, 1), 'z');
    if (!isWindows) assert.equal(fs.existsSync(p), false);
    await assert.rejects(host.nextPeer(never()), isCode('ABORT_ERR'));
    peer.destroy();
    c1.destroy();
    await assertNoLeaks(before);
  });

  test('release() during prepare() rejects ABORT_ERR and leaves nothing behind (host: listener closed; join: socket destroyed)', async (t) => {
    const dir = tmpDir(t);
    const p = socketPath(dir, 'listening');
    const before = await snapshot();
    const host = new SocketTransport(options(p));
    t.after(() => host.release());
    const listening = host.prepare(never());
    host.release();
    await assert.rejects(withTimeout(listening, SLOW, 'host prepare'), isCode('ABORT_ERR'));
    if (!isWindows) assert.equal(fs.existsSync(p), false);
    (await hostWhenFree(p)).release();

    const q = socketPath(dir, 'connecting');
    const server = new SocketTransport(options(q));
    t.after(() => server.release());
    await server.prepare(never());
    const join = new SocketTransport(options(q, { create: false }));
    t.after(() => join.release());
    const connecting = join.prepare(never());
    join.release();
    await assert.rejects(withTimeout(connecting, SLOW, 'join prepare'), isCode('ABORT_ERR'));
    // The connect itself went through (it is synchronous for a local socket or pipe): the host sees that connection
    // close, because release() destroyed the client.
    const accepted = await withTimeout(server.nextPeer(never()), SLOW, 'server nextPeer');
    assert.equal((await drain(accepted)).data, '');
    server.release();
    await assertNoLeaks(before);
  });

  test("a release() that lands between 'listening'/'connect' and prepare()'s continuation still rejects ABORT_ERR", async (t) => {
    const dir = tmpDir(t);
    const before = await snapshot();
    // The release() is queued as a microtask from the event itself: it runs after the transport saw the event, but
    // before prepare() continues.
    const p = socketPath(dir, 'listened');
    const host = new SocketTransport(options(p));
    t.after(() => host.release());
    const listenHook = onCreated(t, 'createServer', (server) => server.once('listening', () => queueMicrotask(() => host.release())));
    await assert.rejects(withTimeout(host.prepare(never()), SLOW, 'host prepare'), isCode('ABORT_ERR'));
    listenHook.mock.restore();
    if (!isWindows) assert.equal(fs.existsSync(p), false, 'the listener is closed');

    const q = socketPath(dir, 'connected');
    const server = new SocketTransport(options(q));
    t.after(() => server.release());
    await server.prepare(never());
    const join = new SocketTransport(options(q, { create: false }));
    t.after(() => join.release());
    const connectHook = onCreated(t, 'connect', (sock) => sock.once('connect', () => queueMicrotask(() => join.release())));
    await assert.rejects(withTimeout(join.prepare(never()), SLOW, 'join prepare'), isCode('ABORT_ERR'));
    connectHook.mock.restore();
    const accepted = await withTimeout(server.nextPeer(never()), SLOW, 'server nextPeer');
    assert.equal((await drain(accepted)).data, '', 'the client was destroyed');
    server.release();
    await assertNoLeaks(before);
  });

  test("the caller's signal aborts prepare() (already aborted: nothing is created) and leaves nothing behind", async (t) => {
    const dir = tmpDir(t);
    const p = socketPath(dir, 'aborted');
    const before = await snapshot();
    for (const create of [true, false, 'auto'] as const) {
      await assert.rejects(make(t, p, { create }).prepare(AbortSignal.abort()), isCode('ABORT_ERR'));
    }
    if (!isWindows) assert.deepEqual(fs.readdirSync(dir), []);
    const ac = new AbortController();
    const pending = make(t, p).prepare(ac.signal);
    ac.abort();
    await assert.rejects(withTimeout(pending, SLOW, 'prepare'), isCode('ABORT_ERR'));
    if (!isWindows) assert.deepEqual(fs.readdirSync(dir), []);
    (await hostWhenFree(p)).release();
    await assertNoLeaks(before);
  });

  test('nextPeer aborts with ABORT_ERR', async (t) => {
    const p = socketPath(tmpDir(t), 'abort');
    const before = await snapshot();
    const host = new SocketTransport(options(p));
    t.after(() => host.release());
    await host.prepare(never());
    const ac = new AbortController();
    const reason = new Error('stop');
    const pending = host.nextPeer(ac.signal);
    ac.abort(reason);
    await assert.rejects(pending, (e: unknown) => isCode('ABORT_ERR')(e) && (e as NamedPipeError).cause === reason);
    await assert.rejects(host.nextPeer(AbortSignal.abort()), isCode('ABORT_ERR'));
    // the aborted calls swallowed nothing: the next call gets the next connection
    const c = await client(t, p);
    const peer = await withTimeout(host.nextPeer(never()), SLOW, 'nextPeer');
    track(t, peer);
    // release() rejects a pending call too
    const waiting = host.nextPeer(never());
    host.release();
    await assert.rejects(waiting, isCode('ABORT_ERR'));
    peer.destroy();
    c.destroy();
    await assertNoLeaks(before);
  });

  test('misuse: a second prepare() rejects ERR_STREAM_DESTROYED and leaves the first intact; nextPeer() before prepare() rejects ERR_INVALID_STATE; commit() before prepare() resolved is ignored', async (t) => {
    const dir = tmpDir(t);
    const early = make(t, socketPath(dir, 'early'));
    await assert.rejects(early.nextPeer(never()), isCode('ERR_INVALID_STATE'));
    const p = socketPath(dir, 'twice');
    const host = make(t, p);
    const preparing = host.prepare(never());
    host.commit(); // too early: ignored, so prepare() still completes and the host still accepts
    await withTimeout(preparing, SLOW, 'prepare');
    await assert.rejects(host.prepare(never()), isCode('ERR_STREAM_DESTROYED'));
    const c = await client(t, p);
    const peer = await nextPeer(t, host);
    c.write('ok');
    assert.equal(await read(peer, 2), 'ok');
  });

  test('join: a connection that fails before nextPeer() takes it rejects EPIPE instead of handing out a dead socket', async (t) => {
    const p = socketPath(tmpDir(t), 'reset');
    const host = make(t, p);
    await host.prepare(never());
    let sock: net.Socket | undefined;
    onCreated(t, 'connect', (created) => (sock = created as net.Socket));
    const join = make(t, p, { create: false });
    await join.prepare(never());
    assert.ok(sock !== undefined);
    // what a reset by the other side looks like
    const closed = new Promise((resolve) => sock!.once('close', resolve)); // (events.once would reject on the 'error')
    sock.destroy(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET', syscall: 'read' }));
    await closed;
    await assert.rejects(join.nextPeer(never()), (e: unknown) => isCode('EPIPE')(e) && (e as NamedPipeError).cause instanceof Error);
    await assert.rejects(join.nextPeer(never()), isCode('ERR_STREAM_DESTROYED'));
  });

  test('Unix only: a 200-byte socket path makes prepare() reject EINVAL in every create mode, before anything is listened on or connected to (never a synchronous throw or crash)', { skip: noSocketFiles }, async (t) => {
    // Checked by the transport itself, not left to Node: Node 23 and later ask libuv not to truncate (UV_PIPE_NO_TRUNCATE)
    // and get EINVAL, but Node 22 does not pass that flag, so libuv silently truncates the path: a host listened on
    // another path and was then refused as "replaced" (Docker, Node 22).
    const createServer = t.mock.method(netModule, 'createServer');
    const connect = t.mock.method(netModule, 'connect');
    const dir = tmpDir(t);
    const p = path.join(dir, 'x'.repeat(200 - Buffer.byteLength(dir) - 1));
    assert.equal(Buffer.byteLength(p), 200);
    for (const create of [true, 'auto', false] as const) {
      const tr = make(t, p, { create });
      let pending: Promise<void> | undefined;
      assert.doesNotThrow(() => {
        pending = tr.prepare(never());
      });
      await assert.rejects(pending!, (e: unknown) => {
        assert.ok(e instanceof NamedPipeError, `create: ${String(create)}: expected a NamedPipeError, got ${String(e)}`);
        assert.equal(e.code, 'EINVAL', `create: ${String(create)}`);
        assert.equal(e.syscall, create === false ? 'connect' : 'listen', `create: ${String(create)}`);
        assert.equal(e.path, p);
        assert.match(e.message, /at most \d+ bytes here and this one has 200/, 'says why');
        return true;
      });
    }
    assert.equal(createServer.mock.callCount(), 0, 'no server was created');
    assert.equal(connect.mock.callCount(), 0, 'no connection was attempted');
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  test('Linux only: a socket path of exactly 108 bytes (the size of sun_path) hosts and joins; 109 bytes is refused EINVAL', { skip: notLinux }, async (t) => {
    const dir = tmpDir(t);
    const at = (bytes: number) => path.join(dir, 'y'.repeat(bytes - Buffer.byteLength(dir) - 1));
    const host = make(t, at(108));
    await host.prepare(never());
    const join = make(t, at(108), { create: false });
    await join.prepare(never());
    const [hpeer, jpeer] = await withTimeout(Promise.all([host.nextPeer(never()), join.nextPeer(never())]), SLOW, 'peers');
    track(t, hpeer);
    track(t, jpeer);
    jpeer.write('b');
    assert.equal(await read(hpeer, 1), 'b');
    await assert.rejects(make(t, at(109)).prepare(never()), isCode('EINVAL'));
  });

  test('Linux only: a join on an over-long path never reaches the socket at its first sun_path bytes (Node 22 truncated the path there, past every trust check)', { skip: notLinux }, async (t) => {
    // A real socket at a 150-byte path (bound relative to its directory, the only way to make one) and a decoy at that
    // path's first 108 bytes, where Node 22 would have connected (libuv truncates without UV_PIPE_NO_TRUNCATE): a
    // sibling of the real socket's directory.
    const dir = tmpDir(t);
    const sub = path.join(dir, 'd'.repeat(120 - Buffer.byteLength(dir) - 1));
    fs.mkdirSync(sub);
    const long = path.join(sub, 's'.repeat(150 - Buffer.byteLength(sub) - 1));
    assert.equal(Buffer.byteLength(long), 150);
    const decoyPath = long.slice(0, 108);
    assert.equal(path.dirname(decoyPath), dir, 'the decoy sits beside the directory, not in it');
    const servers: net.Server[] = [];
    t.after(() => {
      for (const server of servers) server.close();
    });
    let reached = 0;
    const decoy = net.createServer((sock) => {
      reached++;
      sock.destroy();
    });
    servers.push(decoy);
    await new Promise<void>((resolve, reject) => decoy.once('error', reject).listen({ path: decoyPath }, resolve));
    const real = net.createServer((sock) => sock.destroy());
    servers.push(real);
    const cwd = process.cwd();
    t.after(() => process.chdir(cwd));
    process.chdir(sub);
    await new Promise<void>((resolve, reject) => real.once('error', reject).listen({ path: path.basename(long) }, resolve));
    process.chdir(cwd);
    assert.ok(fs.lstatSync(long).isSocket(), 'a socket is at the long path');
    await assert.rejects(make(t, long, { create: false }).prepare(never()), isCode('EINVAL'));
    await sleep(50); // a connection the decoy accepted would have arrived by now
    assert.equal(reached, 0, 'nothing connected to the socket at the truncated path');
  });
});

describe('createTransport', () => {
  test('creates the requested transport; the default is socket on Windows and fifo elsewhere', () => {
    const opts = options('unused');
    assert.ok(createTransport('fifo', opts) instanceof FifoTransport);
    assert.ok(createTransport('socket', opts) instanceof SocketTransport);
    assert.equal(defaultTransport(), isWindows ? 'socket' : 'fifo');
    assert.throws(() => createTransport('pigeon' as never, opts), isCode('ERR_INVALID_ARG_VALUE'));
  });
});
