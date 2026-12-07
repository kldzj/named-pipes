/**
 * Regression suite: every test pins a defect that v2 (@kldzj/named-pipes 2.x, commit 41a63a5) really had, so v3 can
 * never fall back into it. Public API only. Unix FIFOs unless the test says otherwise.
 */
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, pbkdf2, randomBytes } from 'node:crypto';
import { getEventListeners, once } from 'node:events';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
// the public API, as the package exports it
import { NamedPipe, Receiver, Sender, createNamedPipe, mkfifo, type EndpointOptions } from '../src/index';
import {
  KiB,
  MiB,
  SLOW,
  assertNoLeaks,
  closeOf,
  codeOf,
  collecting,
  fsIdle,
  inFifoOpen,
  isCode,
  isWindows,
  onDisk,
  pipeFor,
  removeIfPipe,
  runNode,
  shell,
  snapshot,
  timesOut,
  tmpDir,
  turns,
  untilInFifoOpen,
  waitFor,
  withTimeout,
  type Kind,
} from './helpers';

type Role = 'sender' | 'receiver';
type Endpoint = Sender | Receiver;

const kinds: readonly Kind[] = isWindows ? ['socket'] : ['fifo', 'socket'];
const roles: readonly Role[] = ['sender', 'receiver'];
/** FIFOs (and the Unix file semantics these tests check) do not exist on Windows. */
const unixOnly = { skip: isWindows ? 'FIFOs are Unix-only' : false };
/** The package as a child process requires it (build/src/index.js). */
const index = JSON.stringify(path.join(__dirname, '../src/index'));

function sha256(b: Buffer): string {
  return createHash('sha256').update(b).digest('hex');
}

/** A new endpoint of `role` on `pipe` (tracked by it, so `pipe.destroy()` reaches it). */
function endpointOf(pipe: NamedPipe, role: Role, opts?: EndpointOptions): Endpoint {
  return role === 'sender' ? pipe.createSender(opts) : pipe.createReceiver(opts);
}

/** The legacy event an endpoint of `role` emits when connect() resolves. */
function legacyEvent(role: Role): 'connected' | 'connect' {
  return role === 'sender' ? 'connected' : 'connect';
}

/** Writes `chunk` and resolves once the sender has handed it to the OS. */
function written(s: Sender, chunk: Buffer | string): Promise<void> {
  return new Promise((resolve, reject) => s.write(chunk, (err) => (err ? reject(err) : resolve())));
}

/** Collects unhandled rejections while the test runs. */
function unhandledRejections(t: TestContext): unknown[] {
  const seen: unknown[] = [];
  const onUnhandled = (reason: unknown) => seen.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  return seen;
}

/** A client that connects to a socket host and leaves without a byte: what fs.stat()/existsSync() do on Windows. */
async function probe(p: string): Promise<void> {
  const sock = net.connect({ path: p });
  sock.on('error', () => {});
  sock.once('connect', () => sock.destroy());
  await withTimeout(closeOf(sock), SLOW, "the probe's close");
}

/** The 'error' events `ep` emits, from now on. */
function errorsOf(ep: Endpoint): unknown[] {
  const errors: unknown[] = [];
  ep.on('error', (err: unknown) => errors.push(err));
  return errors;
}

// v2 opened FIFOs with fs.promises.open and handed `handle.fd` to a net.Socket: the socket closed the fd, then the
// FileHandle closed the same number again when it was garbage-collected ("Closing file descriptor N on garbage
// collection"), by then often another file's fd → EBADF or a silently closed unrelated file.
test("no fd double close: 30 connect/destroy cycles then gc() in a --expose-gc child → exit 0, no 'Closing file descriptor' in stderr, unrelated file still readable", unixOnly, async (t) => {
  const dir = tmpDir(t);
  const r = await runNode(
    `
    const fs = require('node:fs');
    const path = require('node:path');
    const { createNamedPipe } = require(${index});
    const dir = ${JSON.stringify(dir)};
    const tick = () => new Promise((resolve) => setImmediate(resolve));
    const closeOf = (ep) => (ep.closed ? Promise.resolve() : new Promise((resolve) => ep.once('close', resolve)));
    const file = path.join(dir, 'unrelated.txt');
    fs.writeFileSync(file, 'unrelated content');
    // opened before the cycles, and one right after each cycle: those take the fd numbers the cycle just freed, so a
    // late second close of any of them would hit an unrelated file
    const before = fs.openSync(file, 'r');
    const after = [];
    const read = (fd) => {
      const b = Buffer.alloc(64);
      return b.subarray(0, fs.readSync(fd, b, 0, b.length, 0)).toString();
    };
    (async () => {
      for (let i = 0; i < 30; i++) {
        // every combination: who hosts, destroyed mid-session or ended normally, eofGuard on or off
        const senderHosts = i % 2 === 0;
        const endNormally = (i >> 1) % 2 === 0;
        process.env.NAMED_PIPES_EOF_GUARD = (i >> 2) % 2 === 0 ? '1' : '0';
        const pipe = createNamedPipe(path.join(dir, 'p' + i));
        const sender = pipe.createSender({ create: senderHosts });
        const receiver = pipe.createReceiver({ create: !senderHosts });
        const closed = Promise.all([closeOf(sender), closeOf(receiver)]);
        await (senderHosts ? sender : receiver).connect();
        await (senderHosts ? receiver : sender).connect();
        const got = new Promise((resolve) => receiver.once('data', resolve));
        sender.write('x');
        await got; // the sender's reader attached and the receiver's writer wrote
        if (endNormally) {
          receiver.resume();
          sender.end();
        } else {
          await pipe.destroy();
        }
        await closed;
        // and two that never meet a peer: a sender destroyed while it polls for a reader, a receiver while it waits
        const lone = createNamedPipe(path.join(dir, 'l' + i));
        const s = lone.createSender();
        await s.connect();
        await new Promise((resolve) => setTimeout(resolve, i % 5));
        const r = createNamedPipe(path.join(dir, 'm' + i)).createReceiver({ create: true });
        await r.connect();
        s.destroy();
        r.destroy();
        await Promise.all([closeOf(s), closeOf(r)]);
        after.push(fs.openSync(file, 'r'));
      }
      await tick();
      gc();
      await tick();
      gc();
      await new Promise((resolve) => setTimeout(resolve, 50));
      await tick();
      for (const fd of [before, ...after]) {
        const text = read(fd);
        if (text !== 'unrelated content') throw new Error('fd ' + fd + ' now reads ' + JSON.stringify(text));
        fs.closeSync(fd);
      }
      const left = fs.readdirSync(dir).filter((name) => name !== 'unrelated.txt');
      if (left.length !== 0) throw new Error('left behind: ' + left.join(', '));
      console.log('ok');
    })().catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
    `,
    { args: ['--expose-gc'], timeout: 25_000 },
  );
  assert.equal(r.timedOut, false, `the child hung: ${r.stderr}`);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'ok');
  assert.doesNotMatch(r.stderr, /Closing file descriptor/);
  assert.doesNotMatch(r.stderr, /EBADF/);
});

// v2's README told users to wait for 'connected' "otherwise you'll have thread blocking issues": an endpoint waiting for
// its peer must never park a libuv threadpool thread (a blocking FIFO open does; with the default 4 threads, 4 waiting
// endpoints freeze every fs call, dns.lookup and crypto job of the process).
test('no threadpool starvation: UV_THREADPOOL_SIZE=1 child with 16 senders waiting for readers and 16 receivers waiting for writers → fs.readFile canary < 200 ms', unixOnly, async (t) => {
  const dir = tmpDir(t);
  const r = await runNode(
    `
    const fs = require('node:fs');
    const path = require('node:path');
    const { performance } = require('node:perf_hooks');
    const { NamedPipe } = require(${index});
    const dir = ${JSON.stringify(dir)};
    const canary = path.join(dir, 'canary.bin');
    fs.writeFileSync(canary, Buffer.alloc(64 * 1024, 7));
    const timed = async () => {
      const t0 = performance.now();
      const data = await fs.promises.readFile(canary);
      if (data.length !== 64 * 1024) throw new Error('short read');
      return performance.now() - t0;
    };
    (async () => {
      const baseline = [];
      for (let i = 0; i < 3; i++) baseline.push(await timed());
      const endpoints = [];
      for (let i = 0; i < 16; i++) endpoints.push(new NamedPipe(path.join(dir, 's' + i)).createSender({ create: true }));
      for (let i = 0; i < 16; i++) endpoints.push(new NamedPipe(path.join(dir, 'r' + i)).createReceiver({ create: true }));
      await Promise.all(endpoints.map((ep) => ep.connect()));
      const states = endpoints.map((ep) => ep.state);
      if (!states.every((s) => s === 'waiting')) throw new Error('not all waiting for their peer: ' + states.join(' '));
      // right away (the senders poll fastest then), and once their polling has backed off to its steady rate
      const loaded = [await timed()];
      await new Promise((resolve) => setTimeout(resolve, 250));
      loaded.push(await timed());
      const after = endpoints.map((ep) => ep.state);
      if (!after.every((s) => s === 'waiting')) throw new Error('not all still waiting: ' + after.join(' '));
      const closed = endpoints.map((ep) => new Promise((resolve) => ep.once('close', resolve)));
      for (const ep of endpoints) ep.destroy();
      await Promise.all(closed);
      const left = fs.readdirSync(dir).filter((name) => name !== 'canary.bin');
      if (left.length !== 0) throw new Error('left behind: ' + left.join(', '));
      console.log(JSON.stringify({ baseline, loaded }));
    })().catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
    `,
    { env: { UV_THREADPOOL_SIZE: '1' }, timeout: 25_000 },
  );
  assert.equal(r.timedOut, false, `the child hung (a parked threadpool thread blocks every fs call): ${r.stderr}`);
  assert.equal(r.code, 0, r.stderr);
  const { baseline, loaded } = JSON.parse(r.stdout) as { baseline: number[]; loaded: number[] };
  const ms = (xs: number[]) => xs.map((x) => x.toFixed(2)).join(', ');
  t.diagnostic(`fs.readFile canary: baseline ${ms(baseline)} ms; with 32 waiting endpoints ${ms(loaded)} ms`);
  for (const x of loaded) assert.ok(x < 200, `the canary took ${x.toFixed(1)} ms (baseline ${ms(baseline)} ms)`);
});

// v2 emitted 'connected' 10 ms after connect() (a timer) and only once, so the README's own order (await both connects,
// then once('connected')) lost the event whenever the second connect took longer than 10 ms: nothing was written,
// 0 chunks arrived. A busy threadpool makes the second connect slow on purpose (it opens the FIFO there).
for (const busy of [false, true]) {
  const name = busy
    ? "README pattern survives a busy threadpool (4× crypto.pbkdf2 started between the two connects; once('connected') resolves within 2 s)"
    : "README pattern delivers 'hello world' (v2 delivered 0 chunks)";
  test(name, async (t) => {
    await fsIdle();
    const before = await snapshot();
    const pipe = createNamedPipe();
    removeIfPipe(t, pipe.path);
    t.after(() => pipe.destroy());
    const sender = pipe.createSender();
    const receiver = pipe.createReceiver();
    const closed = Promise.all([closeOf(sender), closeOf(receiver)]);

    await withTimeout(sender.connect(), SLOW, 'sender.connect()');
    const senderConnected = performance.now();
    const jobs = busy
      ? Array.from(
          { length: 4 },
          () =>
            new Promise<void>((resolve, reject) =>
              pbkdf2('secret', 'salt', 300_000, 64, 'sha512', (err) => (err ? reject(err) : resolve())),
            ),
        )
      : [];
    await withTimeout(receiver.connect(), SLOW, 'receiver.connect()');
    const chunks: Buffer[] = [];
    receiver.on('data', (c: Buffer) => chunks.push(c));
    const listening = performance.now();
    const fired = new Promise<number>((resolve) =>
      sender.once('connected', () => {
        sender.write('hello world');
        resolve(performance.now());
      }),
    );
    const firedAt = await withTimeout(fired, SLOW, "once('connected')");
    assert.ok(firedAt - listening < 2000, `once('connected') took ${(firedAt - listening).toFixed(0)} ms`);
    await waitFor("'hello world' at the receiver", () => Buffer.concat(chunks).toString() === 'hello world');
    if (busy) {
      await withTimeout(Promise.all(jobs), 60_000, 'the pbkdf2 jobs');
      // The scenario really is v2's failure: the receiver's FIFO open waited for a free threadpool thread (4 by default),
      // far past v2's 10 ms timer. (A socket connect, Windows' default, needs no threadpool.)
      if (!isWindows && process.env.UV_THREADPOOL_SIZE === undefined) {
        assert.ok(listening - senderConnected > 10, `receiver.connect() took only ${(listening - senderConnected).toFixed(1)} ms`);
      }
    }
    // the README's last step
    assert.equal(await withTimeout(pipe.destroy(), SLOW, 'pipe.destroy()'), pipe);
    await withTimeout(closed, SLOW, "both 'close'");
    assert.equal(pipe.exists(), false, 'the host removed its pipe');
    assert.equal(Buffer.concat(chunks).toString(), 'hello world');
    await fsIdle();
    await assertNoLeaks(before);
  });
}

// v2 set `connected = true` and emitted 'connected'/'connect' from a 10 ms timer that a destroy() did not cancel: the
// event fired on a destroyed endpoint and isConnected() turned true again after destroy().
for (const kind of kinds) {
  for (const role of roles) {
    const event = legacyEvent(role);
    test(`'connected' never fires after destroy; isConnected() false after destroy (${role} '${event}', ${kind})`, async (t) => {
      const pipe = pipeFor(t, kind);
      t.after(() => pipe.destroy());
      // destroyed while connecting: connect() rejects; the event never fires, not even 50 ms later (v2: 10 ms)
      {
        const ep = endpointOf(pipe, role, { transport: kind, create: true });
        let calls = 0;
        ep.on(event, () => calls++);
        const connecting = ep.connect();
        ep.destroy();
        assert.equal(ep.isConnected(), false);
        await assert.rejects(withTimeout<unknown>(connecting, SLOW, 'connect()'), isCode('ERR_STREAM_DESTROYED'));
        ep.on(event, () => calls++);
        await sleep(50);
        await turns();
        assert.equal(calls, 0, `'${event}' fired for an endpoint destroyed while connecting`);
        assert.equal(ep.isConnected(), false);
        assert.equal(ep.state, 'closed');
      }
      // destroyed right after connect() resolved: it fired once (on connect); nothing after the destroy, not for a
      // listener added in the same tick, nor for one added later
      {
        const ep = endpointOf(pipe, role, { transport: kind, create: true });
        let calls = 0;
        ep.on(event, () => calls++);
        await withTimeout<unknown>(ep.connect(), SLOW, 'connect()');
        assert.equal(calls, 1, `'${event}' fires when connect() resolves`);
        assert.equal(ep.isConnected(), true);
        let late = 0;
        ep.once(event, () => late++);
        ep.destroy();
        assert.equal(ep.isConnected(), false, 'isConnected() is false at once');
        ep.on(event, () => late++);
        await sleep(50);
        await turns();
        assert.equal(calls, 1, `'${event}' fired again after destroy`);
        assert.equal(late, 0, `a '${event}' listener added around the destroy was called`);
        assert.equal(ep.isConnected(), false);
        assert.equal(ep.state, 'closed');
        await withTimeout(pipe.destroy(), SLOW, 'pipe.destroy()');
      }
    });
  }
}

// v2's destroy() (sender and receiver alike) ran `if (exists()) unlink(path)`: joining someone else's FIFO and then
// destroying the endpoint deleted it.
// ffmpeg, cat or a shell redirect opens a FIFO with a blocking open() and sleeps in the kernel until the other end
// is opened. If the endpoint that created the FIFO goes in that window (a sender sees its reader only at its next poll,
// up to 50 ms later; a receiver opens its end only once mkfifo has finished), removing the FIFO unopened would leave
// that peer asleep for good: nobody can open a removed FIFO again. Linux shows a process waiting there (wchan
// wait_for_partner), so these tests destroy right inside that window; elsewhere they pause briefly and hit it less often.
describe('a peer blocked in open() on a FIFO the endpoint created is released when the endpoint goes', unixOnly, () => {
  /** How soon a released peer must have exited. */
  const RELEASED_WITHIN = 3000;
  /**
   * sh: wait until $1 is a FIFO, checking as fast as the shell can (builtins only, no fork). Exits 3 once `$1.stop`
   * exists: the test creates it when the FIFO is gone for good, so a shell that missed it stops at once.
   */
  const UNTIL_FIFO = 'while [ ! -p "$1" ]; do [ -e "$1.stop" ] && exit 3; done;';

  interface Exit {
    code: number | null;
    signal: NodeJS.Signals | null;
  }
  interface Peer {
    pid: number | undefined;
    exited: Promise<Exit>;
    /** What it wrote to stderr so far. */
    stderr(): string;
  }

  /** Runs `sh -c script sh fifo` (the FIFO is $1), killed when the test ends. */
  function peer(t: TestContext, script: string, fifo: string): Peer {
    const child = spawn('sh', ['-c', script, 'sh', fifo], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (s: string) => (stderr += s));
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });
    const exited = new Promise<Exit>((resolve, reject) => {
      child.once('error', reject);
      // 'close': stderr has been read to the end
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    return { pid: child.pid, exited, stderr: () => stderr };
  }

  /**
   * Resolves with how `p` exited; fails if it is still there RELEASED_WITHIN ms from now. (withTimeout clears its
   * timer: a timer left running would show up in the resource snapshots of the tests that follow.)
   */
  async function released(p: Peer, what: string): Promise<Exit> {
    try {
      return await withTimeout(p.exited, RELEASED_WITHIN, `${what} to exit`);
    } catch (err) {
      const blocked = inFifoOpen(p.pid) ? ', blocked in open() on the removed FIFO' : '';
      assert.fail(`${what} was still running ${RELEASED_WITHIN} ms after the endpoint closed${blocked} (${String(err)})`);
    }
  }

  for (const when of ['between two polls (backed off to 50 ms)', 'while it still polls every few ms'] as const) {
    test(`a sender destroyed while \`cat fifo\` is blocked in open(), ${when}: cat reads an empty stream and exits (5 rounds)`, async (t) => {
      const seen: boolean[] = [];
      // rounds where cat had not reached open() yet when the FIFO was removed: they test nothing, so they are repeated
      let late = 0;
      for (let i = 0; i < 5; i++) {
        const pipe = pipeFor(t, 'fifo', `p${i}`);
        t.after(() => pipe.destroy());
        const s = pipe.createSender();
        s.on('error', () => {});
        const closed = closeOf(s);
        await withTimeout(s.connect(), SLOW, 'connect()');
        if (when.startsWith('between')) await sleep(150);
        const cat = peer(t, ': > "$1.ready"; exec cat "$1" > /dev/null', pipe.path);
        const inOpen = await untilInFifoOpen(cat.pid);
        if (!inOpen) {
          // Unseen: once the shell is about to exec cat, give cat a moment to reach open()
          await waitFor('the shell to start', () => fs.existsSync(`${pipe.path}.ready`));
          await sleep(10);
        }
        seen.push(inOpen);
        s.destroy();
        await withTimeout(closed, SLOW, "the sender's 'close'");
        assert.equal(onDisk(pipe.path), false, 'the sender removed its FIFO');
        const how = await released(cat, `round ${i}: cat`);
        if (!inOpen && how.code === 1 && cat.stderr().includes('No such file')) {
          late++;
          assert.ok(late <= 20, `cat came too late in ${late} rounds`);
          i--;
          continue;
        }
        assert.deepEqual(how, { code: 0, signal: null }, `round ${i}: cat read an empty stream (stderr: ${cat.stderr()})`);
      }
      t.diagnostic(`cat seen blocked in open() before the destroy: ${seen.filter(Boolean).length} of ${seen.length} rounds; too late (repeated): ${late}`);
    });
  }

  // Destroyed while its mkfifo runs: the FIFO appears, then the endpoint (which has not opened it) removes it. A
  // shell waiting for the FIFO opens it in between, often enough: a reader for a sender's FIFO, a writer for a receiver's.
  const roles = {
    sender: { make: (pipe: NamedPipe): Endpoint => pipe.createSender(), opens: 'a reader (`: < fifo`)', script: `${UNTIL_FIFO} : < "$1"` },
    receiver: { make: (pipe: NamedPipe): Endpoint => pipe.createReceiver({ create: true }), opens: 'a writer (`echo x > fifo`)', script: `${UNTIL_FIFO} echo x > "$1"` },
  } as const;
  for (const [role, { make, opens, script }] of Object.entries(roles)) {
    test(`a ${role} destroyed while it creates its FIFO, with ${opens} waiting for the FIFO to appear: the shell never stays blocked in open() (30 rounds)`, async (t) => {
      const outcomes = new Map<string, number>();
      for (let i = 0; i < 30; i++) {
        const pipe = pipeFor(t, 'fifo', `p${i}`);
        t.after(() => pipe.destroy());
        const sh = peer(t, script, pipe.path);
        const ep = make(pipe);
        ep.on('error', () => {});
        const closed = closeOf(ep);
        ep.connect().catch(() => {});
        assert.equal(ep.state, 'connecting');
        ep.destroy();
        await withTimeout(closed, SLOW, `the ${role}'s 'close'`);
        // a writer whose open() came after the removal created a regular file there (`>` creates); never a FIFO
        assert.notEqual(fs.lstatSync(pipe.path, { throwIfNoEntry: false })?.isFIFO(), true, `round ${i}: the ${role} removed its FIFO`);
        fs.writeFileSync(`${pipe.path}.stop`, '');
        const how = await released(sh, `round ${i}: the shell`);
        const key = how.signal ?? `exit ${how.code}`;
        outcomes.set(key, (outcomes.get(key) ?? 0) + 1);
      }
      t.diagnostic(`how the shells ended: ${[...outcomes].map(([k, n]) => `${k} ×${n}`).join(', ')}`);
    });
  }

  test('a process that exits while a reader is blocked in open() on the FIFO its sender created releases that reader', async (t) => {
    const r = await runNode(`
      const { createNamedPipe } = require(${index});
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const seesWchan = fs.existsSync('/proc/self/wchan');
      const inOpen = (pid) => { try { return fs.readFileSync('/proc/' + pid + '/wchan', 'utf8').trim() === 'wait_for_partner'; } catch { return false; } };
      (async () => {
        const pipe = createNamedPipe();
        await pipe.createSender().connect();
        await new Promise((r) => setTimeout(r, 150));
        // exec: cat keeps the shell's pid
        const cat = spawn('sh', ['-c', ': > "$1.ready"; exec cat "$1"', 'sh', pipe.path], { stdio: 'ignore' });
        console.log(JSON.stringify({ pid: cat.pid, path: pipe.path }));
        if (seesWchan) {
          for (let k = 0; k < 200000 && !inOpen(cat.pid); k++) await new Promise((r) => setImmediate(r));
        } else {
          // cat cannot be seen in open() here: once the shell is about to exec it, give it a moment to get there
          while (!fs.existsSync(pipe.path + '.ready')) await new Promise((r) => setTimeout(r, 1));
          await new Promise((r) => setTimeout(r, 200));
        }
        fs.rmSync(pipe.path + '.ready', { force: true });
        process.exit(0); // the exit hook removes the FIFO (after releasing the reader)
      })();
    `);
    assert.equal(r.code, 0, r.stderr);
    const { pid, path: fifo } = JSON.parse(r.stdout.trim()) as { pid: number; path: string };
    t.after(() => fs.rmSync(`${fifo}.ready`, { force: true })); // the child removes it, unless it failed first
    const alive = (): boolean => {
      try {
        process.kill(pid, 0);
      } catch {
        return false;
      }
      // a zombie (exited, not yet reaped by its new parent) counts as gone
      try {
        return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
      } catch {
        return true;
      }
    };
    t.after(() => {
      if (alive()) process.kill(pid, 'SIGKILL');
    });
    await waitFor('cat to exit', () => !alive(), RELEASED_WITHIN).catch(() => {
      assert.fail(`cat was still running ${RELEASED_WITHIN} ms after its parent exited${inFifoOpen(pid) ? ', blocked in open() on the removed FIFO' : ''}`);
    });
    assert.equal(onDisk(fifo), false, 'the exit hook removed the FIFO');
  });
});

test('foreign FIFO is never removed by a joining receiver or sender', unixOnly, async (t) => {
  const dir = tmpDir(t);
  const fifo = path.join(dir, 'foreign');
  await mkfifo(fifo, 0o600);
  const { ino } = fs.lstatSync(fifo);
  const intact = (after: string) => {
    const st = fs.lstatSync(fifo, { throwIfNoEntry: false });
    assert.ok(st?.isFIFO() && st.ino === ino, `${after}: the foreign FIFO is gone or replaced`);
  };
  const pipe = new NamedPipe(fifo);
  t.after(() => pipe.destroy());

  for (const create of [false, 'auto'] as const) {
    const r = pipe.createReceiver({ create });
    const s = pipe.createSender({ create });
    const closed = Promise.all([closeOf(s), closeOf(r)]);
    await withTimeout(r.connect(), SLOW, 'receiver.connect()');
    await withTimeout(s.connect(), SLOW, 'sender.connect()');
    const got = collecting(r);
    s.end(`create: ${String(create)}`);
    assert.equal((await withTimeout(got, SLOW, 'data and EOF')).toString(), `create: ${String(create)}`);
    await withTimeout(closed, SLOW, "both 'close'");
    intact(`a session that ended normally (create: ${String(create)})`);
  }

  // a receiver destroyed while it waits for a writer, a sender while it waits for a reader
  for (const role of roles) {
    const ep = endpointOf(pipe, role, { create: false });
    await withTimeout<unknown>(ep.connect(), SLOW, 'connect()');
    ep.destroy();
    await withTimeout(closeOf(ep), SLOW, "'close'");
    intact(`a ${role} destroyed while waiting`);
  }

  // one that times out, one that is aborted
  for (const role of roles) {
    const ac = new AbortController();
    const timedOut = endpointOf(pipe, role, { create: false, openTimeout: 50 });
    await timesOut(timedOut, errorsOf(timedOut));
    intact(`a ${role} that timed out`);
    const aborted = endpointOf(pipe, role, { create: false, signal: ac.signal });
    const abortErrors = errorsOf(aborted);
    await withTimeout<unknown>(aborted.connect(), SLOW, 'connect()');
    ac.abort();
    await withTimeout(closeOf(aborted), SLOW, "'close' after the abort");
    assert.deepEqual(abortErrors.map(codeOf), ['ABORT_ERR']);
    intact(`a ${role} that was aborted`);
  }

  // pipe.destroy() mid-session, and v2's own clean-up calls (`await sender.destroy()`, `await receiver.destroy()`)
  for (const how of ['pipe.destroy()', 'await endpoint.destroy()'] as const) {
    const r = pipe.createReceiver();
    const s = pipe.createSender({ create: false });
    const closed = Promise.all([closeOf(s), closeOf(r)]);
    await withTimeout(r.connect(), SLOW, 'receiver.connect()');
    await withTimeout(s.connect(), SLOW, 'sender.connect()');
    s.write(Buffer.alloc(256 * KiB));
    await withTimeout(once(r, 'readable'), SLOW, 'the first data');
    if (how === 'pipe.destroy()') {
      await withTimeout(pipe.destroy(), SLOW, 'pipe.destroy()');
    } else {
      // v3: destroy() is the stream's, synchronous; awaiting it still works
      await s.destroy();
      await r.destroy();
    }
    await withTimeout(closed, SLOW, "both 'close'");
    intact(how);
  }
});

// v2's sender.connect() skipped mkfifo when the path existed and opened whatever was there O_RDWR, so a regular file
// was written into; every destroy() then unlinked it.
test('regular file at the path: host rejects EEXIST, join rejects ERR_NOT_A_FIFO, file content and mtime unchanged, pipe.destroy() leaves it', unixOnly, async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'file');
  fs.writeFileSync(file, 'keep me');
  const past = new Date('2020-01-02T03:04:05Z');
  fs.utimesSync(file, past, past);
  const { ino } = fs.statSync(file);
  const untouched = (after: string) => {
    const st = fs.lstatSync(file);
    assert.ok(st.isFile() && st.ino === ino, `${after}: the file was replaced`);
    assert.equal(st.mtimeMs, past.getTime(), `${after}: the file was written to`);
    assert.equal(fs.readFileSync(file, 'utf8'), 'keep me', `${after}: the content changed`);
  };
  const pipe = new NamedPipe(file);
  t.after(() => pipe.destroy());

  const cases: [Role, EndpointOptions | undefined, string][] = [
    ['sender', undefined, 'EEXIST'], // the default: the sender hosts
    ['sender', { create: true }, 'EEXIST'],
    ['receiver', { create: true }, 'EEXIST'],
    ['receiver', undefined, 'ERR_NOT_A_FIFO'], // the default: the receiver joins
    ['sender', { create: false }, 'ERR_NOT_A_FIFO'],
    ['sender', { create: 'auto' }, 'ERR_NOT_A_FIFO'],
    ['receiver', { create: 'auto' }, 'ERR_NOT_A_FIFO'],
  ];
  for (const [role, opts, code] of cases) {
    const what = `${role} ${JSON.stringify(opts ?? {})}`;
    const ep = endpointOf(pipe, role, opts);
    const errors = errorsOf(ep);
    const closed = closeOf(ep);
    // a write made before connect() is buffered: it must fail, never reach the file
    const wrote =
      ep instanceof Sender ? new Promise<unknown>((resolve) => ep.write('overwritten!', (err) => resolve(err))) : undefined;
    await assert.rejects(withTimeout<unknown>(ep.connect(), SLOW, `${what}: connect()`), isCode(code), what);
    await withTimeout(closed, SLOW, `${what}: 'close'`);
    if (wrote !== undefined) assert.equal(codeOf(await withTimeout(wrote, SLOW, `${what}: the write callback`)), code, what);
    assert.deepEqual(errors, [], `${what}: a rejected connect() emits no 'error'`);
    untouched(what);
  }
  assert.equal(await withTimeout(pipe.destroy(), SLOW, 'pipe.destroy()'), pipe);
  untouched('pipe.destroy()');
  assert.equal(pipe.exists(), false, 'a regular file is not a pipe');
});

// v2 opened the path (whatever it was) through a FileHandle and never closed it when the endpoint failed.
test('no fd leak on ERR_NOT_A_FIFO / EEXIST paths', unixOnly, async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'file');
  fs.writeFileSync(file, 'x');
  const fifo = path.join(dir, 'fifo');
  await mkfifo(fifo, 0o600);
  const link = path.join(dir, 'link');
  fs.symlinkSync(fifo, link);
  const cases: [string, Role, EndpointOptions, string][] = [
    [file, 'sender', { create: true }, 'EEXIST'],
    [file, 'receiver', { create: true }, 'EEXIST'],
    [fifo, 'sender', { create: true }, 'EEXIST'],
    [fifo, 'receiver', { create: true }, 'EEXIST'],
    [file, 'sender', { create: false }, 'ERR_NOT_A_FIFO'],
    [file, 'receiver', { create: false }, 'ERR_NOT_A_FIFO'],
    [file, 'receiver', { create: 'auto' }, 'ERR_NOT_A_FIFO'],
    [link, 'sender', { create: false }, 'ERR_NOT_A_FIFO'],
    [link, 'receiver', { create: false }, 'ERR_NOT_A_FIFO'],
    [path.join(dir, 'missing'), 'receiver', { create: false }, 'ENOENT'],
  ];
  await fsIdle();
  const before = await snapshot();
  for (let round = 0; round < 10; round++) {
    for (const [p, role, opts, code] of cases) {
      const pipe = new NamedPipe(p);
      const ep = endpointOf(pipe, role, opts);
      const closed = closeOf(ep);
      await assert.rejects(withTimeout<unknown>(ep.connect(), SLOW, 'connect()'), isCode(code), `${path.basename(p)} ${role} ${JSON.stringify(opts)}`);
      await withTimeout(closed, SLOW, "'close'");
    }
  }
  await fsIdle();
  await assertNoLeaks(before); // the fd count included
  assert.equal(fs.readFileSync(file, 'utf8'), 'x');
  assert.ok(fs.lstatSync(fifo).isFIFO(), 'the existing FIFO is left alone');
});

// v2's NamedPipe kept every receiver it ever created and destroy() destroyed them all at once, each running
// `if (exists()) await unlink(path)`: the unlinks raced and pipe.destroy() rejected ENOENT (or hit endpoints long gone).
for (const kind of kinds) {
  test(`pipe.destroy() with several endpoints created over time never rejects (${kind})`, async (t) => {
    const unhandled = unhandledRejections(t);
    const pipe = pipeFor(t, kind);
    t.after(() => pipe.destroy());
    await fsIdle();
    const before = await snapshot();
    const outcomes: Promise<unknown>[] = [];
    /** pipe.destroy(), checked later: it must resolve with the pipe. */
    const destroy = () => {
      const p = pipe.destroy();
      outcomes.push(p);
      return p;
    };
    const opts = { transport: kind } as const;

    // a receiver that found no pipe
    const r0 = pipe.createReceiver(opts);
    await assert.rejects(r0.connect(), isCode('ENOENT'));
    await destroy();
    // a full session that ended on its own
    {
      const s = pipe.createSender(opts);
      const r = pipe.createReceiver(opts);
      const closed = Promise.all([closeOf(s), closeOf(r)]);
      await withTimeout(s.connect(), SLOW, 'session 1: sender.connect()');
      await withTimeout(r.connect(), SLOW, 'session 1: receiver.connect()');
      const got = collecting(r);
      s.end('one');
      assert.equal((await withTimeout(got, SLOW, 'session 1: data and EOF')).toString(), 'one');
      await withTimeout(closed, SLOW, "session 1: both 'close'");
    }
    await destroy();
    // a session cut short: the sender destroyed by hand, then pipe.destroy() twice at once, mid-transfer
    {
      const s = pipe.createSender(opts);
      const r = pipe.createReceiver(opts);
      await withTimeout(s.connect(), SLOW, 'session 2: sender.connect()');
      await withTimeout(r.connect(), SLOW, 'session 2: receiver.connect()');
      s.write(Buffer.alloc(256 * KiB));
      await withTimeout(once(r, 'readable'), SLOW, 'session 2: the first data');
      s.destroy();
      await Promise.all([destroy(), destroy()]);
      assert.ok(s.destroyed && r.destroyed);
    }
    // an endpoint that errored (openTimeout), a receiver that hosts, a rival whose connect() rejected (path taken)
    {
      const s = pipe.createSender({ ...opts, openTimeout: 50 });
      await timesOut(s, errorsOf(s));
      const r = pipe.createReceiver({ ...opts, create: true });
      await withTimeout(r.connect(), SLOW, 'session 3: receiver.connect()');
      const rival = new Receiver(pipe, { ...opts, create: true });
      await assert.rejects(rival.connect(), isCode(kind === 'fifo' ? 'EEXIST' : 'EADDRINUSE'));
      await Promise.all([destroy(), destroy(), destroy()]);
    }
    // a pipe with nothing live, again and again
    await Promise.all([destroy(), destroy()]);

    const results = await withTimeout(Promise.allSettled(outcomes), SLOW, 'every pipe.destroy()');
    for (const [i, res] of results.entries()) {
      assert.equal(res.status, 'fulfilled', `pipe.destroy() #${i} rejected: ${res.status === 'rejected' ? String(res.reason) : ''}`);
      assert.equal(res.status === 'fulfilled' ? res.value : undefined, pipe, `pipe.destroy() #${i} resolves with the pipe`);
    }
    if (!isWindows) assert.equal(onDisk(pipe.path), false, 'nothing left at the path');
    await fsIdle();
    await assertNoLeaks(before);
    assert.deepEqual(unhandled, []);
  });
}

// v2's writable stream ended by destroying the sender (its _destroy ran sender.destroy()), which unlinked the FIFO at
// once and could drop data still queued in the socket; and the reader never saw EOF (both ends were opened O_RDWR, so a
// writer always remained).
for (const reader of ['Receiver', 'cat'] as const) {
  test(`ending the writable stream sends EOF and does not delete the FIFO until the sender closes (reader: ${reader})`, unixOnly, async (t) => {
    const dir = tmpDir(t);
    const pipe = new NamedPipe(path.join(dir, 'p'));
    t.after(() => pipe.destroy());
    await fsIdle();
    const before = await snapshot();
    const sender = pipe.createSender();
    const seen: string[] = [];
    const where = () => (onDisk(pipe.path) ? 'FIFO present' : 'FIFO gone');
    sender.on('finish', () => seen.push(`finish: ${where()}`));
    sender.on('close', () => seen.push(`close: ${where()}`));
    const senderClosed = closeOf(sender);
    await withTimeout(sender.connect(), SLOW, 'sender.connect()');

    let got: Promise<string>;
    let readerClosed: Promise<unknown> = Promise.resolve();
    if (reader === 'Receiver') {
      const receiver = pipe.createReceiver();
      readerClosed = closeOf(receiver);
      await withTimeout(receiver.connect(), SLOW, 'receiver.connect()');
      const ended = once(receiver, 'end');
      got = collecting(receiver).then(async (b) => {
        await ended;
        return b.toString();
      });
    } else {
      // cat exits only on EOF
      const out = path.join(dir, 'out');
      got = shell(t, 'cat "$1" > "$2"', pipe.path, out).then((code) => {
        assert.equal(code, 0, 'cat exit code');
        return fs.readFileSync(out, 'utf8');
      });
    }
    const stream = sender.getWritableStream();
    assert.equal(stream, sender, 'v3: the sender is the stream');
    stream.write('hello ');
    stream.end('world');
    assert.equal(onDisk(pipe.path), true, 'end() does not delete the FIFO');
    assert.equal(await withTimeout(got, SLOW, 'everything, then EOF at the reader'), 'hello world');
    await withTimeout(Promise.all([senderClosed, readerClosed]), SLOW, "'close'");
    assert.deepEqual(seen, ['finish: FIFO present', 'close: FIFO gone'], 'removed only when the sender closed');
    await fsIdle();
    await assertNoLeaks(before);
  });
}

// v2's SocketSender emitted the server's 'error' (EADDRINUSE) as an event and never settled connect(); its
// SocketReceiver both rejected and emitted 'error'. Without an 'error' listener, either crashed the process.
test("socket: connect() rejects on EADDRINUSE and ENOENT without crashing when no 'error' listener exists", async (t) => {
  const dir = tmpDir(t);
  const taken = isWindows ? pipeFor(t, 'socket', 'taken').path : path.join(dir, 'taken.sock');
  const missing = isWindows ? pipeFor(t, 'socket', 'missing').path : path.join(dir, 'missing.sock');
  const file = path.join(dir, 'file');
  fs.writeFileSync(file, 'a regular file');
  // in a child process, so a crash is a crash (exit code, stderr), not something the test runner catches
  const r = await runNode(
    `
    const { NamedPipe, Receiver, Sender } = require(${index});
    const socket = { transport: 'socket' };
    const taken = new NamedPipe(${JSON.stringify(taken)});
    const missing = new NamedPipe(${JSON.stringify(missing)});
    const file = new NamedPipe(${JSON.stringify(file)});
    const attempts = [
      ['sender hosting a taken path', () => new Sender(taken, socket)],
      ['receiver hosting a taken path', () => new Receiver(taken, { ...socket, create: true })],
      ['receiver joining a missing path', () => new Receiver(missing, socket)],
      ['sender joining a missing path', () => new Sender(missing, { ...socket, create: false })],
      ...(process.platform === 'win32' ? [] : [['sender hosting where a regular file is', () => new Sender(file, socket)]]),
    ];
    (async () => {
      const host = taken.createSender(socket);
      await host.connect();
      const results = {};
      for (const [what, make] of attempts) {
        const ep = make();
        const res = (results[what] = {});
        if (ep instanceof Sender) ep.write('pending', (err) => (res.write = err ? err.code : 'ok'));
        const closed = new Promise((resolve) => ep.once('close', resolve));
        try {
          await ep.connect();
          res.connect = 'resolved';
        } catch (err) {
          res.connect = err.code;
        }
        await closed;
        res.isConnected = ep.isConnected();
        res.errorListeners = ep.listenerCount('error');
      }
      const hostState = host.state;
      host.destroy();
      await new Promise((resolve) => host.once('close', resolve));
      console.log(JSON.stringify({ hostState, results }));
    })().catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
    `,
    { timeout: 25_000 },
  );
  assert.equal(r.timedOut, false, `connect() hung: ${r.stderr}`);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, '', 'nothing on stderr: no crash, no warning');
  const { hostState, results } = JSON.parse(r.stdout) as { hostState: string; results: Record<string, unknown> };
  const failed = (code: string, sender: boolean) => ({
    connect: code,
    ...(sender ? { write: code } : {}),
    isConnected: false,
    errorListeners: 0,
  });
  const expected: Record<string, unknown> = {
    'sender hosting a taken path': failed('EADDRINUSE', true),
    'receiver hosting a taken path': failed('EADDRINUSE', false),
    'receiver joining a missing path': failed('ENOENT', false),
    'sender joining a missing path': failed('ENOENT', true),
  };
  if (!isWindows) expected['sender hosting where a regular file is'] = failed('EADDRINUSE', true);
  assert.deepEqual(results, expected);
  assert.equal(hostState, 'waiting', 'the first host kept listening');
  assert.equal(fs.readFileSync(file, 'utf8'), 'a regular file');
});

// v2's SocketSender closed its server as soon as its last client left: one probe (Windows: any fs.stat() or
// existsSync() on the path is a connection) and the pipe was gone for the real reader. Inverted: probes come and go,
// then one real session runs to the end on the same host.
for (const host of roles) {
  const peer = host === 'sender' ? 'reader' : 'writer';
  test(`socket host keeps working for the session after its first ${peer} connected (${host} hosting, probes first)`, async (t) => {
    const unhandled = unhandledRejections(t);
    const pipe = pipeFor(t, 'socket');
    t.after(() => pipe.destroy());
    await fsIdle();
    const before = await snapshot();
    const sender = pipe.createSender({ transport: 'socket', create: host === 'sender' });
    const receiver = pipe.createReceiver({ transport: 'socket', create: host === 'receiver' });
    const errors = [errorsOf(sender), errorsOf(receiver)];
    const closed = Promise.all([closeOf(sender), closeOf(receiver)]);
    const hosting = host === 'sender' ? sender : receiver;
    await withTimeout<unknown>(hosting.connect(), SLOW, 'the host connect()');
    for (let i = 0; i < 3; i++) await probe(pipe.path);
    await turns(4);
    assert.equal(hosting.isConnected(), true, 'the host survived the probes');
    assert.equal(pipe.exists(), true, 'the host still listens');

    await withTimeout<unknown>((host === 'sender' ? receiver : sender).connect(), SLOW, `the ${peer} connect()`);
    const got = collecting(receiver);
    // a session that lasts: many writes, with pauses, well after the first connection came and went
    const data = randomBytes(1 * MiB);
    for (let i = 0; i < 16; i++) {
      await withTimeout(written(sender, data.subarray(i * 64 * KiB, (i + 1) * 64 * KiB)), SLOW, `write ${i}`);
      if (i % 4 === 3) await sleep(20);
    }
    sender.end();
    assert.equal(sha256(await withTimeout(got, SLOW, 'all data and EOF')), sha256(data));
    await withTimeout(closed, SLOW, "both 'close'");
    assert.deepEqual(errors, [[], []]);
    if (!isWindows) assert.equal(onDisk(pipe.path), false, 'the host removed its socket');
    // a socket host that dropped probes before its real peer leaves nothing behind
    await fsIdle();
    await assertNoLeaks(before);
    assert.deepEqual(unhandled, []);
  });
}

// Every way an endpoint ends releases everything it holds — no fd, no libuv handle (Pipe, a
// listening server), no Timeout (openTimeout, the poll backoff), no fs request in flight. v2 leaked fds and handles on
// several of these paths.
describe('all endpoints destroyed → process.getActiveResourcesInfo() has no Pipe/Timeout/FSReqCallback from the library', () => {
  for (const kind of kinds) {
    for (const hostRole of roles) {
      // (a) a session that completes on its own: autoDestroy after 'finish' and 'end', through pipeline() both ways
      test(`${kind}, ${hostRole} hosting: a session that completes normally (autoDestroy after 'finish'/'end'), with openTimeout and signal set`, async (t) => {
        const unhandled = unhandledRejections(t);
        const pipe = pipeFor(t, kind);
        t.after(() => pipe.destroy());
        await fsIdle();
        const before = await snapshot();
        const ac = new AbortController();
        const opts = { transport: kind, openTimeout: 60_000, signal: ac.signal } as const;
        const sender = pipe.createSender({ ...opts, create: hostRole === 'sender' });
        const receiver = pipe.createReceiver({ ...opts, create: hostRole === 'receiver' });
        const closed = Promise.all([closeOf(sender), closeOf(receiver)]);
        await withTimeout<unknown>((hostRole === 'sender' ? sender : receiver).connect(), SLOW, 'host connect()');
        await withTimeout<unknown>((hostRole === 'sender' ? receiver : sender).connect(), SLOW, 'joiner connect()');
        const data = randomBytes(512 * KiB);
        const chunks: Buffer[] = [];
        const sink = new Writable({
          write(chunk: Buffer, _encoding, cb) {
            chunks.push(chunk);
            cb();
          },
        });
        const parts = Array.from({ length: 8 }, (_, i) => data.subarray(i * 64 * KiB, (i + 1) * 64 * KiB));
        await withTimeout(
          Promise.all([pipeline(Readable.from(parts), sender), pipeline(receiver, sink)]),
          SLOW,
          'both pipelines',
        );
        assert.equal(sha256(Buffer.concat(chunks)), sha256(data));
        await withTimeout(closed, SLOW, "both 'close'");
        assert.ok(sender.writableFinished && receiver.readableEnded, "ended by 'finish' and 'end', not by a destroy");
        if (!isWindows) assert.equal(onDisk(pipe.path), false, 'the host removed its pipe');
        assert.equal(getEventListeners(ac.signal, 'abort').length, 0, "no listener left on the caller's signal");
        await fsIdle();
        await assertNoLeaks(before);
        assert.deepEqual(unhandled, []);
      });
    }

    if (kind === 'socket') {
      // (b) a socket host that dropped probes, then was destroyed before its real peer came
      for (const role of roles) {
        test(`socket, ${role} hosting: probes dropped, then destroyed while waiting for the real peer`, async (t) => {
          const unhandled = unhandledRejections(t);
          const pipe = pipeFor(t, 'socket');
          t.after(() => pipe.destroy());
          await fsIdle();
          const before = await snapshot();
          const ep = endpointOf(pipe, role, { transport: 'socket', create: true });
          const errors = errorsOf(ep);
          const closed = closeOf(ep);
          await withTimeout<unknown>(ep.connect(), SLOW, 'connect()');
          for (let i = 0; i < 3; i++) await probe(pipe.path);
          await turns(4);
          assert.equal(ep.isConnected(), true, 'still waiting after the probes');
          ep.destroy();
          await withTimeout(closed, SLOW, "'close'");
          assert.deepEqual(errors, []);
          if (!isWindows) assert.equal(onDisk(pipe.path), false, 'the host removed its socket');
          await fsIdle();
          await assertNoLeaks(before);
          assert.deepEqual(unhandled, []);
        });
      }
    }

    // (c) every destroy path, for the endpoint that hosts (the joining peer, where there is one, is the other role)
    const paths = [
      'destroy() while waiting',
      'destroy(err) while waiting',
      'signal aborted while waiting',
      'openTimeout expired',
      'connect() rejected (path taken, path missing)',
      'pipe.destroy() mid-transfer',
      'the peer destroyed mid-transfer',
    ] as const;
    for (const role of roles) {
      for (const how of paths) {
        test(`${kind}, ${role}: ${how}`, async (t) => {
          const unhandled = unhandledRejections(t);
          const pipe = pipeFor(t, kind);
          t.after(() => pipe.destroy());
          await fsIdle();
          const before = await snapshot();
          const other: Role = role === 'sender' ? 'receiver' : 'sender';
          // every endpoint under test has a timer and an abort listener pending, which every path must release
          const ac = new AbortController();
          const ep = endpointOf(pipe, role, {
            transport: kind,
            create: true,
            signal: ac.signal,
            openTimeout: how === 'openTimeout expired' ? 100 : 60_000,
          });
          const errors = errorsOf(ep);
          const ended: Promise<unknown>[] = [closeOf(ep)];
          let expected: string[] = [];

          if (how === 'connect() rejected (path taken, path missing)') {
            await withTimeout<unknown>(ep.connect(), SLOW, 'connect()');
            for (const [p, create, code] of [
              [pipe, true, kind === 'fifo' ? 'EEXIST' : 'EADDRINUSE'],
              [pipeFor(t, kind, 'missing'), false, 'ENOENT'],
            ] as const) {
              const rival = role === 'sender' ? new Sender(p, { transport: kind, create }) : new Receiver(p, { transport: kind, create });
              const rivalErrors = errorsOf(rival);
              const rivalClosed = closeOf(rival);
              await assert.rejects(withTimeout<unknown>(rival.connect(), SLOW, 'the rival connect()'), isCode(code));
              await withTimeout(rivalClosed, SLOW, "the rival's 'close'");
              assert.deepEqual(rivalErrors, []);
            }
            ep.destroy();
          } else if (how === 'pipe.destroy() mid-transfer' || how === 'the peer destroyed mid-transfer') {
            const peer = endpointOf(pipe, other, { transport: kind, create: false });
            const peerErrors = errorsOf(peer);
            ended.push(closeOf(peer));
            await withTimeout<unknown>(ep.connect(), SLOW, 'connect()');
            await withTimeout<unknown>(peer.connect(), SLOW, 'the peer connect()');
            const [sender, receiver] = (role === 'sender' ? [ep, peer] : [peer, ep]) as [Sender, Receiver];
            // More than the pipe holds is in flight from the first write on: a socket host commits on its first byte,
            // so the session is established while the rest of it waits for the reader.
            sender.write(Buffer.alloc(2 * MiB));
            await withTimeout(once(receiver, 'readable'), SLOW, 'the first data');
            if (how === 'pipe.destroy() mid-transfer') {
              assert.equal(await withTimeout(pipe.destroy(), SLOW, 'pipe.destroy()'), pipe);
              assert.deepEqual(peerErrors, []);
            } else if (role === 'sender') {
              // the reader leaves: the sender's next write fails EPIPE
              peer.destroy();
              await withTimeout(closeOf(peer), SLOW, "the reader's 'close'");
              (ep as Sender).write('more', () => {});
              expected = ['EPIPE'];
            } else {
              // the writer leaves: the receiver reads what is left, then ends (or fails EPIPE if it was cut short)
              peer.destroy();
              (ep as Receiver).resume();
            }
          } else if (how === 'openTimeout expired') {
            const rejected = await withTimeout(
              (ep.connect() as Promise<unknown>).then(
                () => undefined,
                (err: unknown) => err,
              ),
              SLOW,
              'connect()',
            );
            // normally 'error' ETIMEDOUT while waiting; on a loaded machine connect() itself may reject ETIMEDOUT
            if (rejected === undefined) expected = ['ETIMEDOUT'];
            else assert.ok(isCode('ETIMEDOUT')(rejected));
          } else {
            await withTimeout<unknown>(ep.connect(), SLOW, 'connect()');
            switch (how) {
              case 'destroy() while waiting':
                ep.destroy();
                break;
              case 'destroy(err) while waiting':
                ep.destroy(new Error('boom'));
                expected = ['boom'];
                break;
              case 'signal aborted while waiting':
                ac.abort();
                expected = ['ABORT_ERR'];
                break;
            }
          }

          await withTimeout(Promise.all(ended), SLOW, "every endpoint's 'close'");
          const got = errors.map((e) => codeOf(e) ?? (e as Error).message);
          if (how === 'the peer destroyed mid-transfer' && role === 'receiver') {
            assert.ok(got.length === 0 || (got.length === 1 && got[0] === 'EPIPE'), `errors: ${got.join(', ')}`);
          } else {
            assert.deepEqual(got, expected);
          }
          assert.equal(ep.isConnected(), false);
          if (!isWindows) assert.equal(onDisk(pipe.path), false, 'the host removed its pipe');
          assert.equal(getEventListeners(ac.signal, 'abort').length, 0, "no listener left on the caller's signal");
          await fsIdle();
          await assertNoLeaks(before);
          assert.deepEqual(unhandled, []);
        });
      }
    }
  }
});
