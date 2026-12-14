import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createNamedPipe, windowsPipePath } from '../src/create';
import type { EndpointOptions } from '../src/endpoint';
import { mkfifo } from '../src/mkfifo';
import { NamedPipe, samePipeName, windowsPipeName } from '../src/pipe';
import { Receiver } from '../src/receiver';
import { Sender } from '../src/sender';
import { FifoTransport } from '../src/transport/fifo';
import {
  KiB,
  SLOW,
  assertNoLeaks,
  closeOf,
  codeOf,
  collecting,
  fsIdle,
  isCode,
  isWindows,
  noFifos,
  onDisk,
  pipeFor,
  removeIfPipe,
  runNode,
  snapshot,
  socketPath,
  timesOut,
  tmpDir,
  waitFor,
  windowsOnly,
  withTimeout,
  type Kind,
} from './helpers';

/** The platform's default transport: endpoints made without a `transport` option use it. */
const native: Kind = isWindows ? 'socket' : 'fifo';
const kinds: readonly Kind[] = isWindows ? ['socket'] : ['fifo', 'socket'];
/** Skip reason for the Unix naming rules. */
const unixNames = isWindows && 'Unix naming rules: Windows pipe names are \\\\.\\pipe\\…';

function sha256(b: Buffer): string {
  return createHash('sha256').update(b).digest('hex');
}

/** The temp dir as createNamedPipe() resolves it. */
const tmp = () => path.resolve(os.tmpdir());

describe('createNamedPipe: path rules', () => {
  test('no name (or an empty one, as in v2): a random 16-hex-digit name, pipe-<name> in the temp dir (Unix) or \\\\.\\pipe\\<name> (Windows)', () => {
    const pipes = [createNamedPipe(), createNamedPipe(), createNamedPipe(''), createNamedPipe(undefined, 0o640)];
    assert.equal(new Set(pipes.map((p) => p.path)).size, pipes.length, 'a new name every time');
    for (const pipe of pipes) {
      if (isWindows) {
        assert.match(pipe.path, /^\\\\\.\\pipe\\[0-9a-f]{16}$/);
      } else {
        assert.equal(path.dirname(pipe.path), tmp());
        assert.match(path.basename(pipe.path), /^pipe-[0-9a-f]{16}$/);
        assert.equal(onDisk(pipe.path), false, 'a NamedPipe creates nothing');
      }
    }
    assert.equal(pipes[3].mode, 0o640);
  });

  test('Unix: a bare name → <tmpdir>/pipe-<name>', { skip: unixNames }, () => {
    assert.equal(createNamedPipe('my-pipe').path, path.join(tmp(), 'pipe-my-pipe'));
    assert.equal(createNamedPipe('with space').path, path.join(tmp(), 'pipe-with space'));
    assert.equal(createNamedPipe('C:x').path, path.join(tmp(), 'pipe-C:x'), "':' is only special on Windows");
  });

  test('Unix: a relative name containing / is resolved against the working directory', { skip: unixNames }, () => {
    assert.equal(createNamedPipe('sub/dir/p').path, path.join(process.cwd(), 'sub', 'dir', 'p'));
    assert.equal(createNamedPipe('./p').path, path.join(process.cwd(), 'p'));
    assert.equal(createNamedPipe('../p').path, path.resolve(process.cwd(), '..', 'p'));
  });

  test('Unix: an absolute path is kept (normalised)', { skip: unixNames }, () => {
    const abs = path.join(tmp(), 'abs-pipe');
    assert.equal(createNamedPipe(abs).path, abs);
    assert.equal(createNamedPipe('/var/run/../tmp//x.sock').path, '/var/tmp/x.sock');
  });

  test('Windows rules (pure, so checked on every platform): a \\\\.\\pipe\\ or \\\\?\\pipe\\ prefix (any case) is kept; else \\\\.\\pipe\\ + the name without ":"', () => {
    assert.equal(windowsPipePath('\\\\.\\pipe\\foo'), '\\\\.\\pipe\\foo');
    assert.equal(windowsPipePath('\\\\?\\pipe\\foo:bar'), '\\\\?\\pipe\\foo:bar', 'a prefixed name is kept verbatim');
    assert.equal(windowsPipePath('\\\\.\\PIPE\\Foo'), '\\\\.\\PIPE\\Foo');
    assert.equal(windowsPipePath('foo'), '\\\\.\\pipe\\foo');
    assert.equal(windowsPipePath('my pipe ü 🎉'), '\\\\.\\pipe\\my pipe ü 🎉');
    assert.equal(windowsPipePath('C:\\temp\\x'), '\\\\.\\pipe\\C\\temp\\x', 'v2 rule: every ":" removed');
    assert.equal(windowsPipePath('a:b:c'), '\\\\.\\pipe\\abc');
    assert.equal(windowsPipePath('\\\\.\\pipe'), '\\\\.\\pipe\\\\\\.\\pipe', 'no separator after "pipe": not a prefix');
    assert.equal(windowsPipeName('\\\\.\\pipe\\foo'), 'foo');
    assert.equal(windowsPipeName('\\\\?\\Pipe\\a\\b'), 'a\\b');
    assert.equal(windowsPipeName('\\\\.\\pipe\\'), '');
    assert.equal(windowsPipeName('foo'), undefined);
    assert.equal(windowsPipeName('\\\\.\\pipes\\foo'), undefined);
  });

  test("Windows names match case-insensitively one UTF-16 unit at a time, never across lengths ('straße' is not 'STRASSE'; pure, so checked on every platform)", () => {
    const same: [string, string][] = [
      ['', ''],
      ['abc', 'ABC'],
      ['np-1a2B', 'NP-1A2b'],
      ['grüße 🎉', 'GRÜßE 🎉'], // 'ß' has no one-unit uppercase: it stays 'ß'
      ['straße', 'STRAßE'],
      ['ǆ', 'Ǆ'],
      ['é', 'É'],
    ];
    for (const [a, b] of same) {
      assert.equal(samePipeName(a, b), true, `${a} = ${b}`);
      assert.equal(samePipeName(b, a), true, `${b} = ${a}`);
    }
    const different: [string, string][] = [
      ['straße', 'STRASSE'], // toUpperCase() would make them equal
      ['ßs', 'sß'], // same length, and still equal under toUpperCase() ('SSS')
      ['ﬁle', 'FILE'], // a ligature is not its letters
      ['é', 'é'], // no Unicode normalisation
      ['a', 'b'],
      ['a', 'a '],
      ['', 'x'],
    ];
    for (const [a, b] of different) {
      assert.equal(samePipeName(a, b), false, `${a} ≠ ${b}`);
      assert.equal(samePipeName(b, a), false, `${b} ≠ ${a}`);
    }
  });

  test('win32: createNamedPipe applies the Windows rules', { skip: !isWindows && 'Windows only: its pipe naming rules (\\\\.\\pipe\\…)' }, () => {
    assert.equal(createNamedPipe('foo').path, '\\\\.\\pipe\\foo');
    assert.equal(createNamedPipe('\\\\?\\pipe\\x').path, '\\\\?\\pipe\\x');
    assert.equal(createNamedPipe('\\\\.\\Pipe\\x').path, '\\\\.\\Pipe\\x');
    assert.equal(createNamedPipe('C:\\x').path, '\\\\.\\pipe\\C\\x');
  });

  test('invalid names: a non-string or a NUL byte throws a TypeError', () => {
    for (const bad of [null, 42, {}, ['p'], true]) {
      assert.throws(() => createNamedPipe(bad as unknown as string), TypeError, `name ${String(bad)}`);
    }
    assert.throws(() => createNamedPipe('a\0b'), TypeError);
    assert.throws(() => createNamedPipe('dir/a\0b'), TypeError);
    assert.throws(() => createNamedPipe('a\0b/../pipe'), TypeError);
  });
});

describe('NamedPipe', () => {
  test('constructor: the path must be a non-empty string without NUL bytes (TypeError); Unix paths are resolved, Windows names kept', () => {
    for (const bad of [undefined, null, 42, '', 'a\0b', {}]) {
      assert.throws(() => new NamedPipe(bad as string), TypeError, `path ${JSON.stringify(bad)}`);
    }
    if (isWindows) {
      assert.equal(new NamedPipe('\\\\.\\pipe\\Some Name').path, '\\\\.\\pipe\\Some Name');
    } else {
      assert.equal(new NamedPipe('rel/p').path, path.resolve('rel/p'));
      assert.equal(new NamedPipe('/a/../b').path, '/b');
    }
  });

  test('mode defaults to 0o600; 0 and 0o7777 are kept; an invalid mode throws a TypeError', () => {
    assert.equal(new NamedPipe('p').mode, 0o600);
    assert.equal(new NamedPipe('p', undefined).mode, 0o600);
    assert.equal(createNamedPipe('x').mode, 0o600);
    assert.equal(createNamedPipe('x', 0o640).mode, 0o640);
    assert.equal(new NamedPipe('p', 0).mode, 0);
    assert.equal(new NamedPipe('p', 0o7777).mode, 0o7777);
    for (const bad of [-1, 0o10000, 1.5, NaN, Infinity, '600', null]) {
      assert.throws(() => new NamedPipe('p', bad as number), TypeError, `mode ${String(bad)}`);
      assert.throws(() => createNamedPipe('p', bad as number), TypeError, `mode ${String(bad)}`);
    }
  });

  test('path and mode are read-only', () => {
    const pipe = new NamedPipe('p', 0o640);
    const path0 = pipe.path;
    assert.throws(() => {
      (pipe as unknown as { path: string }).path = 'other';
    }, TypeError);
    assert.throws(() => {
      (pipe as unknown as { mode: number }).mode = 0o777;
    }, TypeError);
    assert.equal(pipe.path, path0);
    assert.equal(pipe.mode, 0o640);
  });

  test('the mode reaches the pipe a sender hosts (FIFO and Unix socket get exactly it)', { skip: isWindows && "Windows ignores mode: named pipes get Windows' default security" }, async (t) => {
    for (const kind of kinds) {
      const dir = tmpDir(t);
      const pipe = new NamedPipe(kind === 'socket' ? socketPath(dir, 'm') : path.join(dir, 'm'), 0o640);
      t.after(() => pipe.destroy());
      const s = pipe.createSender({ transport: kind });
      await withTimeout(s.connect(), SLOW, 'connect');
      assert.equal(fs.lstatSync(pipe.path).mode & 0o7777, 0o640, kind);
      await pipe.destroy();
    }
  });

  for (const kind of kinds) {
    test(`exists() (${kind}): false before, true while a sender hosts, false after pipe.destroy(); it neither opens nor connects`, async (t) => {
      const pipe = pipeFor(t, kind);
      t.after(() => pipe.destroy());
      await fsIdle();
      const before = await snapshot();
      assert.equal(pipe.exists(), false, 'nothing there yet');
      const s = pipe.createSender({ transport: kind });
      const closed = closeOf(s);
      await withTimeout(s.connect(), SLOW, 'connect');
      for (let i = 0; i < 3; i++) assert.equal(pipe.exists(), true, 'the sender hosts the pipe');
      // A FIFO reader or a socket client would make the sender attach it ('open'); a socket host takes every
      // connection it is offered, so for sockets this proves no connection was made.
      await sleep(150);
      assert.equal(s.state, 'waiting', 'exists() neither opened nor connected to the pipe');
      assert.equal(await pipe.destroy(), pipe);
      await withTimeout(closed, SLOW, "'close'");
      assert.equal(pipe.exists(), false, 'gone after pipe.destroy()');
      await fsIdle();
      await assertNoLeaks(before);
    });
  }

  test('exists() (Unix) is false, never throwing, for a regular file, a directory, a symlink to a FIFO, a missing parent and an unreadable directory', { skip: isWindows && 'Unix files only: on Windows exists() lists \\\\.\\pipe\\' }, async (t) => {
    const dir = tmpDir(t);
    const at = (name: string) => new NamedPipe(path.join(dir, name));
    fs.writeFileSync(path.join(dir, 'file'), 'x');
    fs.mkdirSync(path.join(dir, 'dir'));
    await mkfifo(path.join(dir, 'fifo'));
    fs.symlinkSync(path.join(dir, 'fifo'), path.join(dir, 'link'));
    assert.equal(at('fifo').exists(), true, 'an existing FIFO');
    assert.equal(at('file').exists(), false, 'a regular file');
    assert.equal(at('dir').exists(), false, 'a directory');
    assert.equal(at('link').exists(), false, 'a symlink, even to a FIFO (endpoints refuse a symlinked final component)');
    assert.equal(at('missing/p').exists(), false, 'a missing parent');
    assert.equal(at('file/p').exists(), false, 'a parent that is a file (ENOTDIR)');
    const locked = path.join(dir, 'locked');
    fs.mkdirSync(locked);
    await mkfifo(path.join(locked, 'fifo'));
    fs.chmodSync(locked, 0o000);
    try {
      // root reads it anyway
      if (process.getuid?.() !== 0) assert.equal(new NamedPipe(path.join(locked, 'fifo')).exists(), false, 'EACCES');
    } finally {
      fs.chmodSync(locked, 0o700);
    }
  });

  test('win32: exists() is true while a pipe server listens (any case), and the server sees no connection from it', { skip: windowsOnly }, async (t) => {
    const name = `np-exists-${randomBytes(4).toString('hex')}`;
    const pipe = new NamedPipe(`\\\\.\\pipe\\${name}`);
    assert.equal(pipe.exists(), false);
    let connections = 0;
    const srv = net.createServer((c) => {
      connections++;
      c.destroy();
    });
    srv.listen(pipe.path);
    await withTimeout(once(srv, 'listening'), SLOW, 'listen');
    t.after(() => {
      if (srv.listening) srv.close();
    });
    for (let i = 0; i < 3; i++) assert.equal(pipe.exists(), true);
    assert.equal(new NamedPipe(`\\\\.\\PIPE\\${name.toUpperCase()}`).exists(), true, 'pipe names are case-insensitive');
    assert.equal(new NamedPipe(`\\\\?\\pipe\\${name}`).exists(), true);
    await sleep(150);
    assert.equal(connections, 0, 'exists() made no connection');
    srv.close();
    await withTimeout(once(srv, 'close'), SLOW, "the server's close");
    assert.equal(pipe.exists(), false);
  });

  for (const role of ['sender', 'receiver'] as const) {
    const create = role === 'sender' ? 'createSender' : 'createReceiver';
    test(`${create}() returns the live ${role}; a new one once it is destroyed; options while it is live → TypeError`, (t) => {
      const pipe = pipeFor(t, native);
      const make = (opts?: EndpointOptions): Sender | Receiver => (role === 'sender' ? pipe.createSender(opts) : pipe.createReceiver(opts));
      const a = make({ highWaterMark: 1234 });
      t.after(() => a.destroy());
      assert.ok(a instanceof (role === 'sender' ? Sender : Receiver));
      assert.equal(a.getPipe(), pipe);
      assert.equal(a.state, 'idle', 'not connected');
      assert.equal(make(), a, 'the live one');
      assert.equal(make(undefined), a);
      for (const opts of [{}, { create: true }, { highWaterMark: 1234 }] as EndpointOptions[]) {
        assert.throws(
          () => make(opts),
          (err: unknown) => err instanceof TypeError && err.message.includes(`a ${role} for this pipe is already live`),
          JSON.stringify(opts),
        );
      }
      // the other role is independent
      const other = role === 'sender' ? pipe.createReceiver() : pipe.createSender();
      t.after(() => other.destroy());
      assert.notEqual(other, a);
      a.destroy();
      const b = make({ highWaterMark: 99 });
      t.after(() => b.destroy());
      assert.notEqual(b, a, 'a destroyed one is replaced');
      assert.equal(make(), b);
      assert.equal(role === 'sender' ? (b as Sender).writableHighWaterMark : (b as Receiver).readableHighWaterMark, 99);
      assert.throws(() => make({ create: 'maybe' as unknown as boolean }), TypeError);
      b.destroy();
      assert.throws(() => make({ create: 'maybe' as unknown as boolean }), TypeError, 'invalid options still throw');
      const c = make();
      t.after(() => c.destroy());
      assert.notEqual(c, b, 'a failed construction leaves no live endpoint behind');
    });
  }

  for (const kind of kinds) {
    test(`pipe.destroy() (${kind}) with a sender and a receiver mid-session: resolves with the pipe once both closed (no ENOENT), removes the pipe, is idempotent`, async (t) => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      t.after(() => process.off('unhandledRejection', onUnhandled));
      const pipe = pipeFor(t, kind);
      t.after(() => pipe.destroy());
      await fsIdle();
      const before = await snapshot();
      const s = pipe.createSender({ transport: kind });
      const r = pipe.createReceiver({ transport: kind });
      const errors: unknown[] = [];
      s.on('error', (err) => errors.push(err));
      r.on('error', (err) => errors.push(err));
      let closes = 0;
      s.once('close', () => closes++);
      r.once('close', () => closes++);
      await withTimeout(s.connect(), SLOW, 'sender connect');
      await withTimeout(r.connect(), SLOW, 'receiver connect');
      s.write(Buffer.alloc(4 * KiB));
      await withTimeout(once(r, 'readable'), SLOW, 'the first data');

      const first = pipe.destroy();
      const second = pipe.destroy();
      assert.ok(s.destroyed && r.destroyed, 'the endpoints are destroyed at once');
      if (!isWindows) assert.equal(onDisk(pipe.path), false, 'the host removed its pipe at once');
      assert.equal(await withTimeout(first, SLOW, 'pipe.destroy()'), pipe);
      assert.equal(closes, 2, "resolved after both endpoints' 'close'");
      assert.equal(await withTimeout(second, SLOW, 'a concurrent pipe.destroy()'), pipe);
      assert.equal(await withTimeout(pipe.destroy(), SLOW, 'pipe.destroy() again'), pipe, 'again, with nothing live');
      assert.equal(closes, 2);
      assert.deepEqual(errors, [], "a plain destroy emits no 'error'");
      await fsIdle();
      await assertNoLeaks(before);
      assert.deepEqual(unhandled, []);
    });
  }

  test('pipe.destroy() never rejects (an endpoint that timed out, one whose connect() rejected); afterwards the pipe works again', async (t) => {
    const pipe = pipeFor(t, native);
    t.after(() => pipe.destroy());
    await withTimeout(pipe.destroy(), SLOW, 'pipe.destroy() with no endpoints');
    // Normally it errors ETIMEDOUT while waiting for a sender; on a loaded machine its connect() can already reject
    // ETIMEDOUT. Either way it is an endpoint that failed, which pipe.destroy() must not report.
    const r = pipe.createReceiver({ create: true, openTimeout: 50 });
    const errors: unknown[] = [];
    r.on('error', (err) => errors.push(err));
    await timesOut(r, errors);
    const s = pipe.createSender({ create: false });
    await assert.rejects(s.connect(), isCode('ENOENT'));
    assert.equal(await withTimeout(pipe.destroy(), SLOW, 'pipe.destroy()'), pipe);

    // the pipe object is reusable: fresh endpoints, a full session
    const s2 = pipe.createSender();
    const r2 = pipe.createReceiver();
    assert.notEqual(s2, s);
    assert.notEqual(r2, r);
    await withTimeout(s2.connect(), SLOW, 'sender connect');
    await withTimeout(r2.connect(), SLOW, 'receiver connect');
    const got = collecting(r2);
    s2.end('again');
    assert.equal((await withTimeout(got, SLOW, 'data and EOF')).toString(), 'again');
    assert.equal(await withTimeout(pipe.destroy(), SLOW, 'pipe.destroy()'), pipe);
  });

  for (const kind of kinds) {
    test(`pipe.destroy() (${kind}) settles even when the endpoints' 'close' listeners were removed, adds no 'error' listener and leaves no listener behind`, async (t) => {
      const pipe = pipeFor(t, kind);
      t.after(() => pipe.destroy());
      await fsIdle();
      const before = await snapshot();
      const s = pipe.createSender({ transport: kind });
      const r = pipe.createReceiver({ transport: kind });
      await withTimeout(s.connect(), SLOW, 'sender connect');
      await withTimeout(r.connect(), SLOW, 'receiver connect');
      s.write(Buffer.alloc(4 * KiB));
      await withTimeout(once(r, 'readable'), SLOW, 'the first data');
      const counts = (ep: NodeJS.EventEmitter) => ['close', 'error', 'finish', 'end'].map((e) => ep.listenerCount(e));
      for (const ep of [s, r]) ep.removeAllListeners('close');
      const listeners = [counts(s), counts(r)];

      const destroying = pipe.destroy();
      assert.deepEqual([counts(s)[1], counts(r)[1]], [listeners[0][1], listeners[1][1]], "no 'error' listener added");
      assert.equal(await withTimeout(destroying, SLOW, 'pipe.destroy()'), pipe);
      assert.ok(s.closed && r.closed, 'resolved after both closed');
      if (!isWindows) assert.equal(onDisk(pipe.path), false, 'the host removed its pipe');
      assert.deepEqual([counts(s), counts(r)], listeners, 'the listeners pipe.destroy() added are gone');
      // again, with both closed long ago (and still no 'close' listeners of their own)
      assert.equal(await withTimeout(pipe.destroy(), SLOW, 'pipe.destroy() again'), pipe);
      assert.deepEqual([counts(s), counts(r)], listeners);
      await fsIdle();
      await assertNoLeaks(before);
    });
  }

  test('pipe.destroy() leaves what it did not host: a FIFO both endpoints joined, a regular file at the path', { skip: isWindows && 'FIFOs are Unix-only' }, async (t) => {
    const dir = tmpDir(t);
    const foreign = new NamedPipe(path.join(dir, 'foreign'));
    t.after(() => foreign.destroy());
    await mkfifo(foreign.path);
    const r = foreign.createReceiver();
    await withTimeout(r.connect(), SLOW, 'the receiver joins');
    const s = foreign.createSender({ create: false });
    await withTimeout(s.connect(), SLOW, 'the sender joins');
    await withTimeout(foreign.destroy(), SLOW, 'pipe.destroy()');
    assert.ok(s.destroyed && r.destroyed);
    assert.ok(fs.lstatSync(foreign.path).isFIFO(), 'a FIFO the endpoints joined is kept');

    const file = new NamedPipe(path.join(dir, 'file'));
    t.after(() => file.destroy());
    fs.writeFileSync(file.path, 'keep me');
    await assert.rejects(file.createSender().connect(), isCode('EEXIST'));
    await withTimeout(file.destroy(), SLOW, 'pipe.destroy()');
    assert.equal(fs.readFileSync(file.path, 'utf8'), 'keep me');
  });

  // An endpoint destroyed while its connect() is still creating the FIFO (mkfifo runs as a child process for a
  // few milliseconds) must not report 'close' at once: the FIFO would appear after pipe.destroy() had resolved, and
  // hosting the same path again would fail EEXIST. A socket host binds and a join connects synchronously, so sockets
  // have no such window; the socket variant pins that. Rounds alternate the three ways to host.
  for (const kind of kinds) {
    test(`pipe.destroy() (${kind}) while an endpoint is still creating its pipe: the pipe is gone when it resolves, and the path can be hosted again at once (40 rounds)`, async (t) => {
      const pipe = pipeFor(t, kind);
      t.after(() => pipe.destroy());
      const hosts: Array<() => Sender | Receiver> = [
        () => pipe.createSender({ transport: kind }),
        () => pipe.createReceiver({ transport: kind, create: true }),
        () => pipe.createSender({ transport: kind, create: 'auto' }),
      ];
      const left: number[] = [];
      const refused: string[] = [];
      for (let i = 0; i < 40; i++) {
        const ep = hosts[i % hosts.length]();
        const connecting = ep.connect().then(
          () => 'resolved',
          (err: unknown) => codeOf(err),
        );
        assert.equal(ep.state, 'connecting');
        await withTimeout(pipe.destroy(), SLOW, 'pipe.destroy()');
        if (pipe.exists()) left.push(i);
        const again = pipe.createSender({ transport: kind });
        try {
          await withTimeout(again.connect(), SLOW, 'hosting the path again');
        } catch (err) {
          refused.push(`round ${i}: ${codeOf(err) ?? String(err)}`);
        }
        await withTimeout(pipe.destroy(), SLOW, 'pipe.destroy() of the second host');
        assert.equal(await withTimeout(connecting, SLOW, 'the first connect() to settle'), 'ERR_STREAM_DESTROYED');
      }
      assert.deepEqual(left, [], 'rounds whose pipe was still there when pipe.destroy() resolved');
      assert.deepEqual(refused, [], 'rounds whose path could not be hosted again at once');
      assert.equal(pipe.exists(), false);
    });
  }

  for (const transport of kinds) {
    for (const event of ['connected', 'connect'] as const) {
      for (const queued of [false, true]) {
        const when = queued ? 'in a microtask from' : 'inside';
        test(`aborting ${when} the '${event}' listener (${transport}) rejects connect() without a stream error`, async (t) => {
          const pipe = pipeFor(t, transport);
          t.after(() => pipe.destroy());
          const ac = new AbortController();
          const opts = { transport, create: true, signal: ac.signal };
          const ep = event === 'connected' ? pipe.createSender(opts) : pipe.createReceiver(opts);
          const errors: Error[] = [];
          ep.on('error', (err) => errors.push(err));
          const closed = closeOf(ep);
          ep.once(event, () => {
            if (queued) queueMicrotask(() => ac.abort());
            else ac.abort();
          });
          const connecting = ep.connect();
          assert.equal(ep.connect(), connecting);
          await assert.rejects(withTimeout<unknown>(connecting, SLOW, 'connect()'), isCode('ABORT_ERR'));
          await withTimeout(closed, SLOW, "'close'");
          assert.deepEqual(errors, []);
          assert.equal(ep.state, 'closed');
          assert.equal(pipe.exists(), false);
        });
      }
    }
  }

  // connect() rejects as soon as it is destroyed, aborted or timed out while its mkfifo is still running; that
  // mkfifo finishes in the background, and the endpoint's 'close' still waits for it and for the removal.
  describe('while the mkfifo of connect() is still running', { skip: noFifos }, () => {
    /** Puts an `mkfifo` first on PATH that waits for `<path>.go` before it runs the real one; `<path>.started` says it runs. */
    function slowMkfifo(t: TestContext): void {
      const bin = tmpDir(t);
      const realPath = process.env.PATH ?? '';
      fs.writeFileSync(
        path.join(bin, 'mkfifo'),
        `#!/bin/sh\nfor last; do :; done\n: > "$last.started"\nwhile [ ! -e "$last.go" ]; do sleep 0.01; done\nPATH=${JSON.stringify(realPath)} exec mkfifo "$@"\n`,
        { mode: 0o755 },
      );
      process.env.PATH = `${bin}${path.delimiter}${realPath}`;
      t.after(() => {
        process.env.PATH = realPath;
      });
    }
    const triggers: Array<{ name: string; code: string; options: () => { opts: EndpointOptions; fire: (ep: Sender | Receiver) => void } }> = [
      { name: 'destroy()', code: 'ERR_STREAM_DESTROYED', options: () => ({ opts: {}, fire: (ep) => ep.destroy() }) },
      {
        name: 'its signal aborting',
        code: 'ABORT_ERR',
        options: () => {
          const ac = new AbortController();
          return { opts: { signal: ac.signal }, fire: () => ac.abort() };
        },
      },
      { name: 'its openTimeout', code: 'ETIMEDOUT', options: () => ({ opts: { openTimeout: 50 }, fire: () => {} }) },
    ];
    for (const role of ['sender', 'receiver'] as const) {
      for (const { name, code, options } of triggers) {
        test(`a ${role}: ${name} rejects connect() at once; 'close' comes once the mkfifo has finished and its FIFO is removed`, async (t) => {
          slowMkfifo(t);
          const pipe = pipeFor(t, 'fifo');
          t.after(() => pipe.destroy());
          const { opts, fire } = options();
          const ep = role === 'sender' ? pipe.createSender(opts) : pipe.createReceiver({ ...opts, create: true });
          ep.on('error', () => {});
          let closed = false;
          const closing = closeOf(ep).then(() => {
            closed = true;
          });
          const connecting: Promise<unknown> = ep.connect();
          connecting.catch(() => {});
          try {
            await waitFor('the mkfifo to run', () => fs.existsSync(`${pipe.path}.started`));
            fire(ep);
            await assert.rejects(withTimeout(connecting, SLOW, 'connect() to reject'), isCode(code));
            await sleep(50);
            assert.equal(closed, false, "no 'close' while the mkfifo still runs");
          } finally {
            fs.writeFileSync(`${pipe.path}.go`, '');
          }
          await withTimeout(closing, SLOW, "'close'");
          assert.equal(onDisk(pipe.path), false, 'the FIFO it created meanwhile is removed');
        });
      }
    }
  });

  // A destroyed endpoint may still be creating its FIFO ('close' comes once that is undone). Its replacement
  // waits for that 'close' before it creates or joins the pipe.
  test("a replacement endpoint made while its destroyed predecessor is still creating the FIFO waits for it: never EEXIST, never a FIFO that is removed under it (40 rounds)", { skip: noFifos }, async (t) => {
    const pipe = pipeFor(t, 'fifo');
    t.after(() => pipe.destroy());
    const hosts: Array<() => Sender | Receiver> = [
      () => pipe.createSender(),
      () => pipe.createReceiver({ create: true }),
      () => pipe.createSender({ create: 'auto' }),
      () => pipe.createReceiver({ create: 'auto' }),
    ];
    const failed: string[] = [];
    const lost: number[] = [];
    for (let i = 0; i < 40; i++) {
      const make = hosts[i % hosts.length];
      const first = make();
      const firstClosed = closeOf(first);
      first.connect().catch(() => {});
      first.destroy();
      const second = make();
      assert.notEqual(second, first, 'a fresh endpoint');
      try {
        await withTimeout<unknown>(second.connect(), SLOW, 'the replacement connect()');
        // the predecessor's cleanup, if any, has run by now: the pipe the replacement uses is still there
        await withTimeout(firstClosed, SLOW, "the predecessor's 'close'");
        if (!pipe.exists()) lost.push(i);
      } catch (err) {
        failed.push(`round ${i}: ${codeOf(err) ?? String(err)}`);
      }
      await withTimeout(pipe.destroy(), SLOW, 'pipe.destroy()');
    }
    assert.deepEqual(failed, [], 'rounds whose replacement failed to connect');
    assert.deepEqual(lost, [], 'rounds whose replacement was left on a FIFO that its predecessor removed');
    assert.equal(pipe.exists(), false);
  });

  // The wait covers every endpoint of the pipe that is destroyed but still closing, of either role, not only the
  // one the new endpoint replaces.
  const chains: Array<{ name: string; first: (pipe: NamedPipe) => Sender | Receiver; next: (pipe: NamedPipe) => Sender | Receiver }> = [
    { name: 'sender → sender destroyed before connect() → sender', first: (pipe) => pipe.createSender(), next: (pipe) => pipe.createSender() },
    { name: "sender → receiver { create: true }", first: (pipe) => pipe.createSender(), next: (pipe) => pipe.createReceiver({ create: true }) },
    { name: "receiver { create: true } → sender { create: 'auto' }", first: (pipe) => pipe.createReceiver({ create: true }), next: (pipe) => pipe.createSender({ create: 'auto' }) },
  ];
  for (const { name, first, next } of chains) {
    test(`an endpoint waits for every endpoint of its pipe that is still closing, of either role (${name}): never EEXIST, never a FIFO removed under it (40 rounds)`, { skip: noFifos }, async (t) => {
      const failed: string[] = [];
      const lost: number[] = [];
      for (let i = 0; i < 40; i++) {
        const pipe = pipeFor(t, 'fifo', `p${i}`);
        t.after(() => pipe.destroy());
        const a = first(pipe);
        const aClosed = closeOf(a);
        a.connect().catch(() => {});
        await sleep(1); // its mkfifo is running
        a.destroy();
        if (name.includes('destroyed before connect')) {
          const between = next(pipe);
          const betweenClosed = closeOf(between);
          between.destroy(); // closes at once: it never connected
          await withTimeout(betweenClosed, SLOW, 'the endpoint in between to close');
        }
        const b = next(pipe);
        try {
          await withTimeout<unknown>(b.connect(), SLOW, 'connect()');
          await withTimeout(aClosed, SLOW, "the first endpoint's 'close'");
          if (!pipe.exists()) lost.push(i);
        } catch (err) {
          failed.push(`round ${i}: ${codeOf(err) ?? String(err)}`);
        }
        await withTimeout(pipe.destroy(), SLOW, 'pipe.destroy()');
      }
      assert.deepEqual(failed, [], 'rounds whose last endpoint failed to connect');
      assert.deepEqual(lost, [], 'rounds whose last endpoint was left on a FIFO that the first removed');
    });
  }

  // Which endpoints a new one waits for is decided when its connect() runs, not when it was made: here the
  // receiver is made while the sender is live, and the sender is destroyed (its mkfifo still running) before the
  // receiver connects.
  test("an endpoint made while the pipe's other endpoint was live still waits in connect() for it, if that one was destroyed meanwhile and is still closing (20 rounds)", { skip: noFifos }, async (t) => {
    const realPrepare = FifoTransport.prototype.prepare;
    let order: string[] = [];
    t.mock.method(FifoTransport.prototype, 'prepare', function (this: FifoTransport, signal: AbortSignal) {
      order.push('prepare');
      return realPrepare.call(this, signal);
    });
    const wrong: string[] = [];
    for (let i = 0; i < 20; i++) {
      const pipe = pipeFor(t, 'fifo', `p${i}`);
      t.after(() => pipe.destroy());
      const s = pipe.createSender();
      const r = pipe.createReceiver({ create: 'auto' }); // s is live: nothing to wait for yet
      s.connect().catch(() => {}); // its mkfifo is running
      s.destroy();
      order = [];
      const sClosed = closeOf(s).then(() => order.push('sender closed'));
      try {
        await withTimeout<unknown>(r.connect(), SLOW, 'the receiver connect()');
        await withTimeout(sClosed, SLOW, "the sender's 'close'");
        if (order.join() !== 'sender closed,prepare') wrong.push(`round ${i}: ${order.join(' → ')}`);
        if (!pipe.exists()) wrong.push(`round ${i}: the receiver's FIFO was removed under it`);
      } catch (err) {
        wrong.push(`round ${i}: ${codeOf(err) ?? String(err)}`);
      }
      await withTimeout(pipe.destroy(), SLOW, 'pipe.destroy()');
    }
    assert.deepEqual(wrong, [], 'rounds where the receiver did not wait for the closing sender');
  });

  test('pipe.destroy() also waits for an earlier endpoint of the pipe that is still closing: once it resolves, every endpoint has closed and the FIFO is gone (20 rounds)', { skip: noFifos }, async (t) => {
    const late: number[] = [];
    for (let i = 0; i < 20; i++) {
      const pipe = pipeFor(t, 'fifo', `p${i}`);
      t.after(() => pipe.destroy());
      const first = pipe.createSender();
      first.connect().catch(() => {});
      first.destroy(); // still closing: its mkfifo is running
      const second = pipe.createSender();
      second.connect().catch(() => {});
      await withTimeout(pipe.destroy(), SLOW, 'pipe.destroy()');
      if (!first.closed || !second.closed || pipe.exists()) late.push(i);
    }
    assert.deepEqual(late, [], 'rounds where pipe.destroy() resolved before every endpoint had closed and removed its FIFO');
  });

  test("a replacement waits for its predecessor's 'close' inside connect(), within its own openTimeout and signal", { skip: noFifos }, async (t) => {
    const pipe = pipeFor(t, 'fifo');
    t.after(() => pipe.destroy());
    const first = pipe.createSender();
    const firstClosed = closeOf(first);
    first.connect().catch(() => {});
    first.destroy();
    const ac = new AbortController();
    const second = pipe.createSender({ signal: ac.signal });
    const connecting = second.connect();
    assert.equal(second.state, 'connecting');
    ac.abort();
    await assert.rejects(withTimeout(connecting, SLOW, 'connect()'), isCode('ABORT_ERR'));
    await withTimeout(firstClosed, SLOW, "the predecessor's 'close'");
    assert.equal(pipe.exists(), false);
  });

  test('process.exit() right after pipe.destroy() during mkfifo leaves no FIFO behind (10 child processes)', { skip: isWindows && 'FIFOs are Unix-only' }, async (t) => {
    const dir = tmpDir(t);
    const paths = Array.from({ length: 10 }, (_, i) => path.join(dir, `f${i}`));
    for (const p of paths) {
      const r = await runNode(`
        const { NamedPipe } = require(${JSON.stringify(path.join(__dirname, '../src/index'))});
        (async () => {
          const pipe = new NamedPipe(${JSON.stringify(p)});
          pipe.createSender().connect().catch(() => {});
          await pipe.destroy(); // the documented clean shutdown
          process.exit(0);
        })();
      `);
      assert.equal(r.code, 0, r.stderr);
    }
    // An mkfifo still running when its parent exited would create its FIFO only now.
    await sleep(500);
    assert.deepEqual(paths.filter(onDisk).map((p) => path.basename(p)), [], 'FIFOs left behind');
  });

  for (const kind of kinds) {
    test(`names with spaces and non-ASCII characters work end to end (${kind})`, async (t) => {
      const name = `my pipe ü 🎉 ${randomBytes(4).toString('hex')}`;
      // Unix: a bare name lands in the temp dir; the socket gets a suffix so the two kinds never share a path
      const pipe = createNamedPipe(kind === 'socket' && !isWindows ? `${name}.sock` : name);
      assert.ok(pipe.path.includes(name), pipe.path);
      if (kind === 'socket' && !isWindows && Buffer.byteLength(pipe.path) > 103) {
        t.skip(`the temp dir is too long for a Unix socket path (${Buffer.byteLength(pipe.path)} bytes)`);
        return;
      }
      removeIfPipe(t, pipe.path);
      t.after(() => pipe.destroy());
      await fsIdle();
      const before = await snapshot();
      const s = pipe.createSender({ transport: kind });
      const r = pipe.createReceiver({ transport: kind });
      const closed = Promise.all([closeOf(s), closeOf(r)]);
      await withTimeout(s.connect(), SLOW, 'sender connect');
      assert.equal(pipe.exists(), true);
      if (!isWindows) assert.equal(fs.readdirSync(tmp()).includes(path.basename(pipe.path)), true, 'the name on disk is the one given');
      await withTimeout(r.connect(), SLOW, 'receiver connect');
      const data = Buffer.concat([Buffer.from('grüße 🎉 '), randomBytes(64 * KiB)]);
      const got = collecting(r);
      s.end(data);
      assert.equal(sha256(await withTimeout(got, SLOW, 'data and EOF')), sha256(data));
      await withTimeout(closed, SLOW, "both 'close'");
      assert.equal(pipe.exists(), false, 'the host removed its pipe');
      await fsIdle();
      await assertNoLeaks(before);
    });
  }
});
