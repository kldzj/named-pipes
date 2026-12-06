import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Duplex } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
// The real module object (not an import-star copy): fifo.ts reads its methods live, so spies on it see every call.
import fsModule = require('node:fs');
import { FifoTransport } from '../src/transport/fifo';
import type { TransportOptions } from '../src/transport/types';
import { mkfifo } from '../src/mkfifo';
import { NamedPipeError } from '../src/errors';
import { assertNoLeaks, dirWithMode, isWindows, mockRootOwned, mockUid, noFifos, openFds, runNode, snapshot, tmpDir, withTimeout } from './helpers';

const { O_RDONLY, O_WRONLY, O_NONBLOCK } = fs.constants;
const isRoot = process.getuid?.() === 0;
/** Skip reasons as root. */
const rootBypassesPermissions = isRoot && 'root bypasses permission checks';
const rootOwnsEverything =
  isRoot && "as root, every pipe and directory the test creates is root's, which the trust rule always accepts";
/** A signal that never aborts. */
const never = (): AbortSignal => new AbortController().signal;
const PAST = new Date('2020-01-01T00:00:00Z');

function isCode(code: string) {
  return (e: unknown): boolean => {
    assert.ok(e instanceof NamedPipeError, `expected a NamedPipeError, got ${String(e)}`);
    assert.equal(e.code, code);
    return true;
  };
}

/** A transport with test defaults (host, send, 0600), released when the test ends. */
function make(t: TestContext, opts: Partial<TransportOptions> & { path: string }): FifoTransport {
  const tr = new FifoTransport({ mode: 0o600, direction: 'send', create: true, ...opts });
  t.after(() => tr.release());
  return tr;
}

/** Opens a raw non-blocking reader on `p`, closed when the test ends unless closed earlier via the returned fn. */
function rawReader(t: TestContext, p: string): { fd: number; close(): void } {
  const fd = fs.openSync(p, O_RDONLY | O_NONBLOCK);
  let open = true;
  const close = () => {
    if (open) fs.closeSync(fd);
    open = false;
  };
  t.after(close);
  return { fd, close };
}

/** Runs `sh -c script FIFO ...args` (the FIFO is $1), killed when the test ends; resolves with its exit code. */
function shell(t: TestContext, script: string, fifo: string, ...args: string[]): Promise<number | null> {
  const child = spawn('sh', ['-c', script, 'sh', fifo, ...args], { stdio: 'ignore' });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolve(code));
  });
}

/** Records every fs.open() of the code under test; returns the flags of the calls on `p` so far. Restored after the test. */
function spyOpens(t: TestContext): (p: string) => number[] {
  const spy = t.mock.method(fsModule, 'open');
  return (p) =>
    spy.mock.calls.map((c) => c.arguments as unknown[]).filter((args) => args[0] === p).map((args) => args[1] as number);
}

/**
 * Runs `hook.before` right before the next real fs.open() (a swap in the lstat → open window) and `hook.after` right
 * after it completed, before the code under test sees the fd (a swap in the open → re-check window). Each runs once.
 */
function hookOpen(t: TestContext): { before?: () => void; after?: () => void } {
  const realOpen = fsModule.open as (...args: unknown[]) => void;
  const hook: { before?: () => void; after?: () => void } = {};
  t.mock.method(fsModule, 'open', function (this: unknown, ...args: unknown[]) {
    const before = hook.before;
    hook.before = undefined;
    before?.();
    const after = hook.after;
    hook.after = undefined;
    if (after !== undefined) {
      const callback = args[args.length - 1] as (...result: unknown[]) => void;
      args[args.length - 1] = (...result: unknown[]) => {
        after();
        callback(...result);
      };
    }
    return realOpen.apply(this, args);
  });
  return hook;
}

/** Waits until this process has no fs request in flight (a poll attempt's open or fstat). */
async function fsIdle(): Promise<void> {
  const busy = () => process.getActiveResourcesInfo().includes('FSReqCallback');
  for (let i = 0; i < 200 && busy(); i++) await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(busy(), false, 'fs requests still in flight');
}

function fileState(p: string): { content: string; mtimeMs: number } {
  return { content: fs.readFileSync(p, 'utf8'), mtimeMs: fs.statSync(p).mtimeMs };
}

/** A regular file with known content and an old mtime, so any open-for-write with truncation or a write shows. */
function regularFile(p: string): { content: string; mtimeMs: number } {
  fs.writeFileSync(p, 'keep me');
  fs.utimesSync(p, PAST, PAST);
  return fileState(p);
}

describe('FifoTransport', { skip: noFifos }, () => {
  test('host prepare creates FIFO 0600; release removes it', async (t) => {
    const dir = tmpDir(t);
    for (const direction of ['send', 'receive'] as const) {
      const p = path.join(dir, direction);
      const before = await snapshot();
      const tr = new FifoTransport({ path: p, mode: 0o600, direction, create: true });
      assert.equal(tr.retriesProbes, false);
      await tr.prepare(never());
      const st = fs.lstatSync(p);
      assert.ok(st.isFIFO(), direction);
      assert.equal(st.mode & 0o777, 0o600, direction);
      tr.release();
      assert.equal(fs.existsSync(p), false, `${direction}: FIFO removed synchronously by release()`);
      tr.release(); // idempotent
      await assertNoLeaks(before);
    }
  });

  test('host prepare rejects EEXIST on existing FIFO and on regular file (file untouched)', async (t) => {
    const dir = tmpDir(t);
    const fifo = path.join(dir, 'fifo');
    await mkfifo(fifo, 0o640);
    const file = path.join(dir, 'file');
    const original = regularFile(file);
    for (const p of [fifo, file]) {
      for (const direction of ['send', 'receive'] as const) {
        const tr = make(t, { path: p, direction, create: true });
        await assert.rejects(tr.prepare(never()), isCode('EEXIST'));
        tr.release();
      }
    }
    const st = fs.lstatSync(fifo);
    assert.ok(st.isFIFO(), 'a FIFO it did not create is never removed');
    assert.equal(st.mode & 0o777, 0o640);
    assert.deepEqual(fileState(file), original);
  });

  test('auto joins an existing FIFO and release does not remove it', async (t) => {
    const dir = tmpDir(t);
    for (const direction of ['send', 'receive'] as const) {
      const p = path.join(dir, direction);
      await mkfifo(p, 0o640);
      const st = fs.lstatSync(p);
      const tr = make(t, { path: p, direction, create: 'auto' });
      await tr.prepare(never());
      tr.release();
      const after = fs.lstatSync(p);
      assert.ok(after.isFIFO(), direction);
      assert.equal(after.ino, st.ino, `${direction}: the same FIFO, not a re-created one`);
      assert.equal(after.mode & 0o777, 0o640);
    }
  });

  test('auto hosts when the path is missing (removes it on release) and rejects a regular file', async (t) => {
    const dir = tmpDir(t);
    const p = path.join(dir, 'fifo');
    const tr = make(t, { path: p, direction: 'receive', create: 'auto' });
    await tr.prepare(never());
    assert.ok(fs.lstatSync(p).isFIFO());
    tr.release();
    assert.equal(fs.existsSync(p), false);

    const file = path.join(dir, 'file');
    const original = regularFile(file);
    for (const direction of ['send', 'receive'] as const) {
      await assert.rejects(make(t, { path: file, direction, create: 'auto' }).prepare(never()), isCode('ERR_NOT_A_FIFO'));
    }
    assert.deepEqual(fileState(file), original);
  });

  test('join rejects ENOENT for missing path and ERR_NOT_A_FIFO for a regular file (file untouched, never opened for write: mtime and content unchanged)', async (t) => {
    const dir = tmpDir(t);
    const missing = path.join(dir, 'missing');
    const file = path.join(dir, 'file');
    const original = regularFile(file);
    const opensOf = spyOpens(t);
    for (const direction of ['send', 'receive'] as const) {
      await assert.rejects(make(t, { path: missing, direction, create: false }).prepare(never()), isCode('ENOENT'));
      await assert.rejects(make(t, { path: file, direction, create: false }).prepare(never()), isCode('ERR_NOT_A_FIFO'));
    }
    assert.equal(fs.existsSync(missing), false, 'never creates the path');
    assert.deepEqual(fileState(file), original);
    assert.deepEqual(opensOf(file), [], 'never opened at all');
  });

  test('join refuses a symlink, even one pointing at a FIFO', async (t) => {
    const dir = tmpDir(t);
    const target = path.join(dir, 'target');
    await mkfifo(target);
    const link = path.join(dir, 'link');
    fs.symlinkSync(target, link);
    for (const direction of ['send', 'receive'] as const) {
      await assert.rejects(make(t, { path: link, direction, create: false }).prepare(never()), isCode('ERR_NOT_A_FIFO'));
    }
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    assert.ok(fs.lstatSync(target).isFIFO());
  });

  test('send nextPeer waits through ENXIO and resolves when a reader opens 300 ms later', async (t) => {
    const p = path.join(tmpDir(t), 'fifo');
    const tr = make(t, { path: p });
    await tr.prepare(never());
    let reader: { fd: number; close(): void } | undefined;
    const start = performance.now();
    const timer = setTimeout(() => (reader = rawReader(t, p)), 300);
    t.after(() => clearTimeout(timer));
    const peer = await withTimeout(tr.nextPeer(never()), 10_000, 'nextPeer');
    const elapsed = performance.now() - start;
    t.after(() => peer.destroy());
    assert.ok(reader, 'resolved only after the reader opened');
    assert.ok(elapsed >= 250, `resolved after ${elapsed.toFixed(0)} ms`);
    assert.equal(peer.readable, false);
    await new Promise<void>((resolve, reject) => peer.write('hi', (err) => (err ? reject(err) : resolve())));
    const buf = Buffer.alloc(16);
    const n = fs.readSync(reader.fd, buf);
    assert.equal(buf.toString('utf8', 0, n), 'hi');
  });

  test('send nextPeer stops polling when aborted', async (t) => {
    const p = path.join(tmpDir(t), 'fifo');
    const before = await snapshot();
    const fdsBefore = openFds();
    const tr = make(t, { path: p });
    await tr.prepare(never());
    const ac = new AbortController();
    const reason = new Error('stop');
    const pending = tr.nextPeer(ac.signal);
    await sleep(100);
    ac.abort(reason);
    await assert.rejects(withTimeout(pending, 10_000, 'nextPeer'), (e: unknown) => {
      isCode('ABORT_ERR')(e);
      assert.equal((e as NamedPipeError).name, 'AbortError');
      assert.equal((e as NamedPipeError).cause, reason);
      return true;
    });
    assert.equal(openFds(), fdsBefore, 'no write fd left open');
    // A reader arriving now must not be picked up: polling has stopped.
    const reader = rawReader(t, p);
    await sleep(150);
    assert.equal(openFds(), (fdsBefore ?? 0) + 1, 'only the test reader is open');
    reader.close();
    tr.release();
    assert.equal(fs.existsSync(p), false);
    await assertNoLeaks(before);
  });

  test('release while polling rejects ABORT_ERR; a second nextPeer rejects ERR_STREAM_DESTROYED', async (t) => {
    const p = path.join(tmpDir(t), 'fifo');
    const before = await snapshot();
    const tr = make(t, { path: p });
    await tr.prepare(never());
    const first = tr.nextPeer(never());
    await assert.rejects(tr.nextPeer(never()), isCode('ERR_STREAM_DESTROYED'));
    await sleep(50);
    tr.release();
    assert.equal(fs.existsSync(p), false);
    await assert.rejects(withTimeout(first, 10_000, 'nextPeer'), isCode('ABORT_ERR'));
    await assert.rejects(tr.nextPeer(never()), isCode('ERR_STREAM_DESTROYED'));
    await assertNoLeaks(before);

    const q = path.join(tmpDir(t), 'fifo');
    const rt = make(t, { path: q, direction: 'receive' });
    await rt.prepare(never());
    const peer = await rt.nextPeer(never());
    t.after(() => peer.destroy());
    await assert.rejects(rt.nextPeer(never()), isCode('ERR_STREAM_DESTROYED'));
  });

  test('polling rejects other errors instead of retrying, and never opens what replaced the FIFO: ENOENT, a regular file, a symlink', async (t) => {
    const dir = tmpDir(t);
    const p = path.join(dir, 'fifo');
    const target = path.join(dir, 'target');
    await mkfifo(target);
    const targetReader = rawReader(t, target);
    const opensOf = spyOpens(t);
    const allFlags: number[] = [];

    let original: { content: string; mtimeMs: number } | undefined;
    const cases: Array<[string, () => void, string, () => void]> = [
      ['removed', () => fs.unlinkSync(p), 'ENOENT', () => {}],
      [
        'regular file',
        () => {
          // rename() swaps atomically, so no poll attempt can see the path missing
          original = regularFile(p + '.tmp');
          fs.renameSync(p + '.tmp', p);
        },
        'ERR_NOT_A_FIFO',
        () => assert.deepEqual(fileState(p), original),
      ],
      [
        'symlink to a FIFO with a reader',
        () => {
          fs.symlinkSync(target, p + '.lnk');
          fs.renameSync(p + '.lnk', p);
        },
        'ERR_NOT_A_FIFO',
        () => {},
      ],
    ];
    for (const [what, swap, code, after] of cases) {
      fs.rmSync(p, { force: true });
      await mkfifo(p);
      const fdsBefore = openFds();
      const tr = make(t, { path: p, create: false });
      await tr.prepare(never());
      const pending = tr.nextPeer(never());
      await sleep(50);
      // Swap while the loop sleeps between attempts, so no open is already on its way to the old FIFO.
      await fsIdle();
      const opened = opensOf(p).length;
      assert.ok(opened > 0, `${what}: polled the FIFO before the swap`);
      swap();
      await assert.rejects(withTimeout(pending, 10_000, what), isCode(code), what);
      assert.equal(opensOf(p).length, opened, `${what}: refused by the lstat before the next attempt, never opened`);
      after();
      assert.equal(openFds(), fdsBefore, `${what}: no fd left open`);
      tr.release();
      allFlags.push(...opensOf(p));
    }
    targetReader.close();
    const { O_NOFOLLOW, O_NOCTTY, O_CREAT, O_TRUNC, O_APPEND } = fs.constants;
    for (const flags of allFlags) {
      assert.equal(flags & (O_NONBLOCK | O_NOFOLLOW | O_NOCTTY), O_NONBLOCK | O_NOFOLLOW | O_NOCTTY, `flags ${flags}`);
      assert.equal(flags & (O_CREAT | O_TRUNC | O_APPEND), 0, `flags ${flags}`);
    }
  });

  test('a swap between the pre-open check and the open is still caught: fstat, O_NOFOLLOW', async (t) => {
    const dir = tmpDir(t);
    const p = path.join(dir, 'fifo');
    const target = path.join(dir, 'target');
    await mkfifo(target);
    rawReader(t, target);
    const hook = hookOpen(t);

    let original: { content: string; mtimeMs: number } | undefined;
    const cases: Array<[string, () => void, (e: unknown) => boolean]> = [
      [
        'regular file',
        () => {
          original = regularFile(p + '.tmp');
          fs.renameSync(p + '.tmp', p);
        },
        (e) => {
          isCode('ERR_NOT_A_FIFO')(e);
          assert.deepEqual(fileState(p), original, 'opened without O_TRUNC and closed without writing');
          return true;
        },
      ],
      [
        'symlink to a FIFO with a reader',
        () => {
          fs.symlinkSync(target, p + '.lnk');
          fs.renameSync(p + '.lnk', p);
        },
        // O_NOFOLLOW: without it the open would succeed through the link
        (e) => {
          assert.ok(e instanceof NamedPipeError);
          assert.ok(['ELOOP', 'EMLINK'].includes(e.code), e.code);
          return true;
        },
      ],
    ];
    for (const [what, swap, check] of cases) {
      fs.rmSync(p, { force: true });
      await mkfifo(p);
      const fdsBefore = openFds();
      const tr = make(t, { path: p, create: false });
      await tr.prepare(never());
      hook.before = swap;
      await assert.rejects(withTimeout(tr.nextPeer(never()), 10_000, what), check, what);
      assert.equal(hook.before, undefined, `${what}: the swap ran`);
      assert.equal(openFds(), fdsBefore, `${what}: no fd left open`);
      tr.release();
    }
  });

  test('join accepts its own FIFO in a world-writable directory', async (t) => {
    const pub = dirWithMode(tmpDir(t), 'pub', 0o1777);
    const p = path.join(pub, 'fifo');
    await mkfifo(p);
    for (const direction of ['send', 'receive'] as const) {
      for (const create of [false, 'auto'] as const) {
        const tr = make(t, { path: p, direction, create });
        await tr.prepare(never());
        tr.release();
      }
    }
    assert.ok(fs.lstatSync(p).isFIFO());
  });

  test("the trust checks follow the effective uid: with only the real uid another user's (as after process.seteuid()), a join accepts its own FIFO in a world-writable directory", { skip: rootOwnsEverything }, async (t) => {
    const p = path.join(dirWithMode(tmpDir(t), 'pub', 0o1777), 'fifo');
    await mkfifo(p);
    const me = process.geteuid!();
    t.mock.method(process as unknown as { getuid(): number }, 'getuid', () => me + 1);
    for (const direction of ['send', 'receive'] as const) {
      for (const create of [false, 'auto'] as const) {
        const tr = make(t, { path: p, direction, create });
        await tr.prepare(never());
        tr.release();
      }
    }
    assert.ok(fs.lstatSync(p).isFIFO());
  });

  test("join refuses another user's FIFO in a directory you or root do not control with ERR_UNSAFE_PIPE, without opening it (uid mocked)", { skip: rootOwnsEverything }, async (t) => {
    // With getuid mocked, the FIFOs *and* the directories this test creates belong to "another user". That covers
    // every rejection, including a private 0755 directory someone else created first (e.g. /tmp/myapp); a foreign
    // FIFO in a directory you control cannot be set up without root and is covered by the isUnsafePipe table (test/trust.test.ts).
    const dir = tmpDir(t);
    const fifos = [
      path.join(dirWithMode(dir, 'world', 0o1777), 'fifo'),
      path.join(dirWithMode(dir, 'group', 0o775), 'fifo'),
      path.join(dirWithMode(dir, 'theirs', 0o755), 'fifo'),
    ];
    for (const p of fifos) await mkfifo(p);
    const opensOf = spyOpens(t);
    const me = process.getuid!();
    mockUid(t, () => me + 1);
    for (const p of fifos) {
      for (const direction of ['send', 'receive'] as const) {
        for (const create of [false, 'auto'] as const) {
          await assert.rejects(make(t, { path: p, direction, create }).prepare(never()), (e: unknown) => {
            isCode('ERR_UNSAFE_PIPE')(e);
            const { message } = e as NamedPipeError;
            assert.ok(message.includes(p), message);
            assert.match(message, /belongs to another user/);
            assert.match(message, /not controlled by you or root/);
            return true;
          });
        }
      }
      assert.deepEqual(opensOf(p), [], `${p}: never opened`);
      assert.ok(fs.lstatSync(p).isFIFO(), `${p}: left alone`);
    }
  });

  test("the fd actually opened is checked too: a FIFO that turns out to be another user's is closed and refused (uid mocked)", { skip: rootOwnsEverything }, async (t) => {
    const p = path.join(dirWithMode(tmpDir(t), 'pub', 0o1777), 'fifo');
    await mkfifo(p);
    const hook = hookOpen(t);
    const me = process.getuid!();
    let uid = me;
    mockUid(t, () => uid);
    const fdsBefore = openFds();
    const tr = make(t, { path: p, direction: 'receive', create: false });
    hook.before = () => (uid = me + 1); // passes the pre-open check, then the fstat of the fd says another user
    await assert.rejects(tr.prepare(never()), isCode('ERR_UNSAFE_PIPE'));
    assert.equal(hook.before, undefined, 'the open ran');
    assert.equal(openFds(), fdsBefore, 'the fd was closed');
  });

  test("another user's FIFO in a directory root controls joins, but not through another user's symlink (uid mocked, directory mocked root-owned)", { skip: rootOwnsEverything }, async (t) => {
    const dir = tmpDir(t);
    const real = dirWithMode(dir, 'real', 0o755);
    const link = path.join(dir, 'link');
    fs.symlinkSync(real, link);
    await mkfifo(path.join(real, 'fifo'));
    mockRootOwned(t, [real, link]);
    const opensOf = spyOpens(t);
    const me = process.getuid!();
    mockUid(t, () => me + 1); // the FIFO and the symlink now belong to "another user"; the directory to root
    for (const direction of ['send', 'receive'] as const) {
      const tr = make(t, { path: path.join(real, 'fifo'), direction, create: false });
      await tr.prepare(never()); // the receiver also opens it and passes the post-open re-check
      tr.release();
    }
    const viaLink = path.join(link, 'fifo');
    for (const direction of ['send', 'receive'] as const) {
      await assert.rejects(make(t, { path: viaLink, direction, create: false }).prepare(never()), isCode('ERR_UNSAFE_PIPE'));
    }
    assert.deepEqual(opensOf(viaLink), [], 'never opened through the foreign symlink');
  });

  test("the path is normalised once: a foreign symlink hidden behind 'link/./' is still refused, without an open; the real directory still joins (uid mocked, directory mocked root-owned)", { skip: rootOwnsEverything }, async (t) => {
    const dir = tmpDir(t);
    const real = dirWithMode(dir, 'real', 0o755);
    const link = path.join(dir, 'link');
    fs.symlinkSync(real, link);
    await mkfifo(path.join(real, 'fifo'));
    // root-owned as stat sees them, also as `link/.`: what dirname() of the raw path would hand to the checks
    mockRootOwned(t, [real, link, `${link}/.`]);
    const opensOf = spyOpens(t);
    const me = process.getuid!();
    mockUid(t, () => me + 1); // the FIFO and the symlink now belong to "another user"
    const hidden = `${link}/./fifo`;
    await assert.rejects(make(t, { path: hidden, direction: 'receive', create: false }).prepare(never()), isCode('ERR_UNSAFE_PIPE'));
    assert.deepEqual([...opensOf(hidden), ...opensOf(path.join(link, 'fifo'))], [], 'never opened through the foreign symlink');
    const tr = make(t, { path: path.join(real, 'fifo'), direction: 'receive', create: false });
    await tr.prepare(never());
    tr.release();
  });

  test('a relative path is resolved against the cwd at construction: a later chdir cannot redirect mkfifo, open or unlink', async (t) => {
    const dir = tmpDir(t);
    const elsewhere = tmpDir(t);
    const cwd = process.cwd();
    t.after(() => process.chdir(cwd));
    process.chdir(dir);
    const tr = make(t, { path: 'fifo', direction: 'receive' });
    process.chdir(elsewhere);
    await tr.prepare(never());
    assert.ok(fs.lstatSync(path.join(dir, 'fifo')).isFIFO(), 'created where the path pointed at construction');
    assert.deepEqual(fs.readdirSync(elsewhere), []);
    tr.release();
    assert.equal(fs.existsSync(path.join(dir, 'fifo')), false, 'removed from there too');
    process.chdir(cwd);
  });

  test('a FIFO that is replaced between the open and the re-check is refused as changed while opening', { skip: rootOwnsEverything }, async (t) => {
    const real = dirWithMode(tmpDir(t), 'real', 0o755);
    const p = path.join(real, 'fifo');
    const replacement = path.join(real, 'replacement');
    await mkfifo(p);
    await mkfifo(replacement);
    mockRootOwned(t, [real]);
    const me = process.getuid!();
    mockUid(t, () => me + 1); // another user's FIFO in a root-controlled directory: passes the pre-open check
    const hook = hookOpen(t);
    hook.after = () => fs.renameSync(replacement, p); // the path names a different FIFO by the time of the re-check
    const fdsBefore = openFds();
    const tr = make(t, { path: p, direction: 'receive', create: false });
    await assert.rejects(tr.prepare(never()), (e: unknown) => {
      isCode('ERR_UNSAFE_PIPE')(e);
      assert.match((e as NamedPipeError).message, /changed while/);
      return true;
    });
    assert.equal(hook.after, undefined, 'the swap ran');
    assert.equal(openFds(), fdsBefore, 'the fd was closed');
  });

  test('the post-open re-check reads the directory afresh: one that stopped being trusted after the pre-open check is refused', { skip: rootOwnsEverything }, async (t) => {
    const real = dirWithMode(tmpDir(t), 'real', 0o755);
    const p = path.join(real, 'fifo');
    await mkfifo(p);
    mockRootOwned(t, [real]);
    const me = process.getuid!();
    mockUid(t, () => me + 1);
    const hook = hookOpen(t);
    hook.after = () => fs.chmodSync(real, 0o777); // anyone may write to it from now on
    const fdsBefore = openFds();
    const tr = make(t, { path: p, direction: 'receive', create: false });
    await assert.rejects(tr.prepare(never()), (e: unknown) => {
      isCode('ERR_UNSAFE_PIPE')(e);
      assert.match((e as NamedPipeError).message, /not controlled by you or root/);
      return true;
    });
    assert.equal(hook.after, undefined, 'the chmod ran');
    assert.equal(openFds(), fdsBefore, 'the fd was closed');
  });

  test('receive peer emits data then end when an external writer exits', async (t) => {
    const p = path.join(tmpDir(t), 'fifo');
    const tr = make(t, { path: p, direction: 'receive' });
    await tr.prepare(never());
    const peer = await tr.nextPeer(never());
    t.after(() => peer.destroy());
    assert.equal(peer.writable, false);
    const chunks: Buffer[] = [];
    // The endpoint commits on the first byte; that also releases eofGuard where it is on by default.
    peer.on('data', (c: Buffer) => {
      chunks.push(c);
      tr.commit();
    });
    const ended = new Promise<void>((resolve) => peer.once('end', resolve));
    const exited = shell(t, 'printf hello > "$1"', p);
    await withTimeout(ended, 10_000, "'end'");
    assert.equal(Buffer.concat(chunks).toString(), 'hello');
    assert.equal(await withTimeout(exited, 10_000, 'writer exit'), 0);
  });

  test('receive peer waits quietly with no writer', async (t) => {
    const p = path.join(tmpDir(t), 'fifo');
    const tr = make(t, { path: p, direction: 'receive' });
    await tr.prepare(never());
    const peer = await tr.nextPeer(never());
    t.after(() => peer.destroy());
    const events: string[] = [];
    for (const ev of ['data', 'end', 'error', 'close']) peer.on(ev, () => events.push(ev));
    peer.resume();
    const cpu0 = process.cpuUsage();
    await sleep(300);
    const cpu = process.cpuUsage(cpu0);
    assert.deepEqual(events, []);
    assert.equal(peer.destroyed, false);
    assert.ok(cpu.user + cpu.system < 150_000, `no busy loop: ${cpu.user + cpu.system} µs CPU in 300 ms`);
  });

  test('without eofGuard, a writer that opens and closes without writing ends the stream empty', async (t) => {
    const p = path.join(tmpDir(t), 'fifo');
    const tr = make(t, { path: p, direction: 'receive', eofGuard: false });
    await tr.prepare(never());
    const peer = await tr.nextPeer(never());
    t.after(() => peer.destroy());
    const chunks: Buffer[] = [];
    peer.on('data', (c: Buffer) => chunks.push(c));
    const ended = new Promise<void>((resolve) => peer.once('end', resolve));
    fs.closeSync(fs.openSync(p, O_WRONLY | O_NONBLOCK));
    await withTimeout(ended, 10_000, "'end'");
    assert.equal(Buffer.concat(chunks).length, 0);
  });

  test('nothing is lost before nextPeer(): data and an EOF-only session that arrive in the gap still reach the consumer', async (t) => {
    const dir = tmpDir(t);
    for (const payload of ['early', '']) {
      const p = path.join(dir, payload || 'empty');
      const tr = make(t, { path: p, direction: 'receive', eofGuard: false });
      await tr.prepare(never());
      // The writer comes and goes between connect() and the endpoint asking for its peer (a macrotask gap).
      assert.equal(await withTimeout(shell(t, 'printf "$2" > "$1"', p, payload), 10_000, 'writer exit'), 0);
      await sleep(50);
      const peer = await tr.nextPeer(never());
      t.after(() => peer.destroy());
      assert.equal(peer.destroyed, false, `${payload || 'empty'}: handed out alive`);
      const chunks: Buffer[] = [];
      peer.on('data', (c: Buffer) => chunks.push(c));
      await withTimeout(new Promise<void>((resolve) => peer.once('end', resolve)), 10_000, `${payload || 'empty'}: 'end'`);
      assert.equal(Buffer.concat(chunks).toString(), payload);
    }
  });

  test('eofGuard: no EOF until the first byte, then EOF after the writer closes', async (t) => {
    const p = path.join(tmpDir(t), 'fifo');
    const tr = make(t, { path: p, direction: 'receive', eofGuard: true });
    await tr.prepare(never());
    const peer = await tr.nextPeer(never());
    t.after(() => peer.destroy());
    const events: string[] = [];
    const chunks: Buffer[] = [];
    peer.on('data', (c: Buffer) => {
      events.push('data');
      chunks.push(c);
      tr.commit();
      events.push('commit');
      tr.commit(); // idempotent
    });
    const ended = new Promise<void>((resolve) =>
      peer.once('end', () => {
        events.push('end');
        resolve();
      }),
    );
    // A writer that opens and closes without data: the guard keeps the FIFO from reporting EOF.
    fs.closeSync(fs.openSync(p, O_WRONLY | O_NONBLOCK));
    await sleep(300);
    assert.deepEqual(events, [], 'no EOF while the guard is held');
    const exited = shell(t, 'printf x > "$1"', p);
    await withTimeout(ended, 10_000, "'end'");
    assert.equal(Buffer.concat(chunks).toString(), 'x');
    assert.deepEqual(events, ['data', 'commit', 'end']);
    assert.equal(await withTimeout(exited, 10_000, 'writer exit'), 0);
  });

  test('eofGuard defaults to on everywhere but Linux and Android (one extra fd held after prepare)', async (t) => {
    const dir = tmpDir(t);
    const expected = { default: process.platform === 'linux' ? 1 : 2, forced: 2 };
    for (const [label, eofGuard] of [['default', undefined], ['forced', true]] as const) {
      const p = path.join(dir, label);
      const fds0 = openFds();
      const tr = make(t, { path: p, direction: 'receive', ...(eofGuard === undefined ? {} : { eofGuard }) });
      await tr.prepare(never());
      if (fds0 !== undefined) assert.equal(openFds()! - fds0, expected[label], label);
      tr.release();
    }
  });

  test("eofGuard defaults to off on Android too, which runs the Linux kernel", { skip: (process.platform !== 'linux' || openFds() === undefined) && 'needs Linux, where the fds can be counted' }, async (t) => {
    const dir = tmpDir(t);
    const real = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const expected = { linux: 1, android: 1, darwin: 2, freebsd: 2 };
    for (const [platform, fds] of Object.entries(expected)) {
      const p = path.join(dir, platform);
      Object.defineProperty(process, 'platform', { ...real, value: platform });
      let tr;
      try {
        tr = make(t, { path: p, direction: 'receive' });
      } finally {
        Object.defineProperty(process, 'platform', real);
      }
      const fds0 = openFds()!;
      await tr.prepare(never());
      assert.equal(openFds()! - fds0, fds, platform);
      tr.release();
    }
  });

  test('release closes everything prepare opened (unclaimed read fd, eofGuard fd) and removes the FIFO', async (t) => {
    const p = path.join(tmpDir(t), 'fifo');
    const before = await snapshot();
    const tr = make(t, { path: p, direction: 'receive', eofGuard: true });
    await tr.prepare(never());
    tr.release();
    assert.equal(fs.existsSync(p), false);
    await assert.rejects(tr.nextPeer(never()), isCode('ABORT_ERR'));
    await assertNoLeaks(before);
  });

  test('release does not destroy a peer it already handed out', async (t) => {
    const dir = tmpDir(t);
    const r = path.join(dir, 'r');
    const rt = make(t, { path: r, direction: 'receive' });
    await rt.prepare(never());
    const rpeer = await rt.nextPeer(never());
    t.after(() => rpeer.destroy());
    rt.release();
    assert.equal(rpeer.destroyed, false);
    assert.equal(fs.existsSync(r), false);

    const s = path.join(dir, 's');
    const st = make(t, { path: s });
    await st.prepare(never());
    rawReader(t, s);
    const speer: Duplex = await withTimeout(st.nextPeer(never()), 10_000, 'nextPeer');
    t.after(() => speer.destroy());
    st.release();
    assert.equal(speer.destroyed, false);
    assert.equal(fs.existsSync(s), false);
  });

  test('release during an in-flight mkfifo removes the FIFO and rejects ABORT_ERR', async (t) => {
    const p = path.join(tmpDir(t), 'fifo');
    const before = await snapshot();
    const opensOf = spyOpens(t);
    const tr = make(t, { path: p, direction: 'receive' });
    const pending = tr.prepare(never());
    tr.release();
    await assert.rejects(withTimeout(pending, 10_000, 'prepare'), isCode('ABORT_ERR'));
    assert.equal(fs.existsSync(p), false);
    assert.deepEqual(opensOf(p), [], 'nothing opened after release()');
    await assertNoLeaks(before);
  });

  test('settled(): undefined while idle; after a release that overtook mkfifo or a poll, it resolves once that work has finished and released what it made', async (t) => {
    const dir = tmpDir(t);
    const p = path.join(dir, 'fifo');
    const tr = make(t, { path: p });
    assert.equal(tr.settled(), undefined, 'nothing in flight before prepare()');
    const pending = tr.prepare(never());
    pending.catch(() => {});
    tr.release();
    const settling = tr.settled();
    assert.ok(settling instanceof Promise, 'the mkfifo is still running');
    await withTimeout(settling, 10_000, 'settled()');
    assert.equal(fs.existsSync(p), false, 'the FIFO created after the release is already removed');
    await assert.rejects(pending, isCode('ABORT_ERR'));
    assert.equal(tr.settled(), undefined, 'idle again');

    // a sender polling for its reader: the poll is in flight until release() ends it
    const q = path.join(dir, 'polled');
    const sender = make(t, { path: q });
    await sender.prepare(never());
    assert.equal(sender.settled(), undefined, 'prepare() is over');
    const polling = sender.nextPeer(never());
    polling.catch(() => {});
    await sleep(20); // a few ENXIO attempts
    assert.ok(sender.settled() instanceof Promise, 'the poll is in flight');
    sender.release();
    await withTimeout(sender.settled() ?? Promise.resolve(), 10_000, 'settled()');
    await assert.rejects(polling, isCode('ABORT_ERR'));
    assert.equal(sender.settled(), undefined);
    assert.equal(fs.existsSync(q), false);
  });

  test('release() while prepare() is between awaits: a joining receiver never opens the FIFO afterwards', async (t) => {
    const p = path.join(tmpDir(t), 'fifo');
    await mkfifo(p);
    const before = await snapshot();
    const opensOf = spyOpens(t);
    const tr = make(t, { path: p, direction: 'receive', create: false });
    const pending = tr.prepare(never()); // suspended after the join check, before the read open
    tr.release();
    await assert.rejects(withTimeout(pending, 10_000, 'prepare'), isCode('ABORT_ERR'));
    assert.deepEqual(opensOf(p), [], 'nothing opened after release()');
    assert.ok(fs.lstatSync(p).isFIFO(), 'joined, so not removed');
    await assertNoLeaks(before);
  });

  test('an open that completes after release() is closed at once (the open is held in flight behind a busy threadpool)', async (t) => {
    const dir = tmpDir(t);
    const r = await runNode(
      `const fs = require('fs');
       const path = require('path');
       const crypto = require('crypto');
       const { FifoTransport } = require(${JSON.stringify(path.join(__dirname, '../src/transport/fifo'))});
       const { mkfifo } = require(${JSON.stringify(path.join(__dirname, '../src/mkfifo'))});
       const never = new AbortController().signal;
       const fds = () => fs.readdirSync(process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd').length;
       // With a single threadpool thread, an fs.open submitted after this waits until it finishes.
       const busy = () => crypto.pbkdf2('x', 'y', 100000, 32, 'sha256', () => {});
       // Lets the transport run up to its fs.open (microtasks only: nothing can complete meanwhile), then reports
       // whether that open is really queued, i.e. in flight when release() comes.
       const openInFlight = async () => {
         for (let i = 0; i < 100; i++) {
           if (process.getActiveResourcesInfo().includes('FSReqCallback')) return true;
           await Promise.resolve();
         }
         return false;
       };
       (async () => {
         const p = path.join(${JSON.stringify(dir)}, 'fifo');
         await mkfifo(p);
         // a reader, so the sender's write-only open succeeds once it runs
         const reader = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
         const out = {};
         for (const direction of ['send', 'receive']) {
           // join, so release() does not unlink the path under the queued open
           const tr = new FifoTransport({ path: p, mode: 0o600, direction, create: false });
           if (direction === 'send') await tr.prepare(never);
           const before = fds();
           busy();
           const pending = direction === 'send' ? tr.nextPeer(never) : tr.prepare(never);
           out[direction + 'InFlight'] = await openInFlight();
           tr.release();
           out[direction] = await pending.then(() => 'resolved', (e) => e.code);
           out[direction + 'Leaked'] = fds() - before;
         }
         fs.closeSync(reader);
         console.log(JSON.stringify(out));
       })().catch((e) => {
         console.error(e);
         process.exitCode = 1;
       });`,
      { env: { UV_THREADPOOL_SIZE: '1' }, timeout: 15_000 },
    );
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), {
      sendInFlight: true,
      send: 'ABORT_ERR',
      sendLeaked: 0,
      receiveInFlight: true,
      receive: 'ABORT_ERR',
      receiveLeaked: 0,
    });
  });

  test('an already-aborted signal or an earlier release rejects ABORT_ERR without creating anything', async (t) => {
    const dir = tmpDir(t);
    const ac = new AbortController();
    ac.abort();
    const p = path.join(dir, 'a');
    await assert.rejects(make(t, { path: p }).prepare(ac.signal), isCode('ABORT_ERR'));
    const q = path.join(dir, 'b');
    const tr = make(t, { path: q });
    tr.release();
    await assert.rejects(tr.prepare(never()), isCode('ABORT_ERR'));
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  test('misuse: a second prepare() rejects ERR_STREAM_DESTROYED and leaves the first intact; nextPeer() before prepare() rejects ERR_INVALID_STATE', async (t) => {
    const dir = tmpDir(t);
    const early = make(t, { path: path.join(dir, 'early') });
    await assert.rejects(early.nextPeer(never()), isCode('ERR_INVALID_STATE'));
    const p = path.join(dir, 'fifo');
    const tr = make(t, { path: p, direction: 'receive' });
    await tr.prepare(never());
    await assert.rejects(tr.prepare(never()), isCode('ERR_STREAM_DESTROYED'));
    assert.ok(fs.lstatSync(p).isFIFO());
    const peer = await tr.nextPeer(never());
    t.after(() => peer.destroy());
    assert.equal(peer.destroyed, false);
  });

  test('misuse: a nextPeer() that fails (before prepare(), or with its signal already aborted) does not use up the one peer', async (t) => {
    const p = path.join(tmpDir(t), 'fifo');
    const tr = make(t, { path: p, direction: 'receive' });
    await assert.rejects(tr.nextPeer(never()), isCode('ERR_INVALID_STATE'));
    await tr.prepare(never());
    await assert.rejects(tr.nextPeer(AbortSignal.abort()), isCode('ABORT_ERR'));
    const peer = await tr.nextPeer(never());
    t.after(() => peer.destroy());
    assert.equal(peer.destroyed, false);
    await assert.rejects(tr.nextPeer(never()), isCode('ERR_STREAM_DESTROYED'), 'the one peer is taken now');
  });

  test('a prepare that fails after creating the FIFO removes it', { skip: rootBypassesPermissions }, async (t) => {
    const p = path.join(tmpDir(t), 'fifo');
    const before = await snapshot();
    // Mode 0: mkfifo succeeds, then the receive-side open fails EACCES.
    const tr = make(t, { path: p, mode: 0, direction: 'receive' });
    await assert.rejects(tr.prepare(never()), isCode('EACCES'));
    assert.equal(fs.existsSync(p), false);
    await assertNoLeaks(before);
  });

  test('a release that cannot open the FIFO (no fds left) leaves it, and the next release() removes it', { skip: noFifos }, async (t) => {
    const p = path.join(tmpDir(t), 'fifo');
    const tr = make(t, { path: p });
    await tr.prepare(never());
    let failing = true;
    const realOpen = fsModule.openSync as (...args: unknown[]) => number;
    t.mock.method(fsModule, 'openSync', function (this: unknown, ...args: unknown[]) {
      if (failing && args[0] === p) throw Object.assign(new Error('EMFILE: simulated'), { code: 'EMFILE', syscall: 'open', path: p });
      return realOpen.apply(this, args);
    });
    tr.release();
    assert.ok(fs.lstatSync(p).isFIFO(), 'not removed unopened');
    failing = false;
    tr.release();
    assert.equal(fs.existsSync(p), false, 'removed by the next release()');
  });

  test('release never throws, even when the FIFO cannot be removed', { skip: rootBypassesPermissions }, async (t) => {
    const sub = path.join(tmpDir(t), 'sub');
    fs.mkdirSync(sub);
    const p = path.join(sub, 'fifo');
    const tr = make(t, { path: p });
    await tr.prepare(never());
    fs.chmodSync(sub, 0);
    try {
      assert.doesNotThrow(() => tr.release());
    } finally {
      fs.chmodSync(sub, 0o700);
    }
    assert.ok(fs.lstatSync(p).isFIFO(), 'left in place because lstat failed EACCES');
  });

  test("fd ownership: after peer.destroy() and release(), a GC in a --expose-gc child prints no 'Closing file descriptor' warning and exits 0", async (t) => {
    const dir = tmpDir(t);
    const mod = JSON.stringify(path.join(__dirname, '../src/transport/fifo'));
    const r = await runNode(
      `const fs = require('fs');
       const path = require('path');
       const { FifoTransport } = require(${mod});
       const dir = ${JSON.stringify(dir)};
       const never = new AbortController().signal;
       const tick = () => new Promise((resolve) => setImmediate(resolve));
       (async () => {
         for (let i = 0; i < 3; i++) {
           const s = path.join(dir, 's' + i);
           const st = new FifoTransport({ path: s, mode: 0o600, direction: 'send', create: true });
           await st.prepare(never);
           const reader = fs.openSync(s, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
           const speer = await st.nextPeer(never);
           speer.destroy();
           st.release();
           fs.closeSync(reader);

           const r = path.join(dir, 'r' + i);
           const rt = new FifoTransport({ path: r, mode: 0o600, direction: 'receive', create: true, eofGuard: true });
           await rt.prepare(never);
           const rpeer = await rt.nextPeer(never);
           rt.commit();
           rpeer.destroy();
           rt.release();

           const u = path.join(dir, 'u' + i);
           const ut = new FifoTransport({ path: u, mode: 0o600, direction: 'receive', create: true, eofGuard: true });
           await ut.prepare(never);
           ut.release();

           const w = path.join(dir, 'w' + i);
           const wt = new FifoTransport({ path: w, mode: 0o600, direction: 'send', create: true });
           await wt.prepare(never);
           const polling = wt.nextPeer(never).catch((e) => e.code);
           await new Promise((resolve) => setTimeout(resolve, 20));
           wt.release();
           if ((await polling) !== 'ABORT_ERR') throw new Error('expected ABORT_ERR');
         }
         await tick();
         gc();
         await tick();
         gc();
         await tick();
         if (fs.readdirSync(dir).length !== 0) throw new Error('left behind: ' + fs.readdirSync(dir));
         console.log('ok');
       })().catch((e) => {
         console.error(e);
         process.exitCode = 1;
       });`,
      { args: ['--expose-gc'], timeout: 15_000 },
    );
    assert.equal(r.timedOut, false, 'the child exits on its own: nothing keeps its event loop alive');
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'ok');
    assert.doesNotMatch(r.stderr, /Closing file descriptor/);
    assert.doesNotMatch(r.stderr, /EBADF/);
  });
});

test('win32: prepare rejects ERR_UNSUPPORTED_PLATFORM', { skip: !isWindows && 'Windows only: everywhere else FIFOs exist' }, async () => {
  const tr = new FifoTransport({ path: 'C:\\x', mode: 0o600, direction: 'receive', create: false });
  await assert.rejects(tr.prepare(never()), isCode('ERR_UNSUPPORTED_PLATFORM'));
  tr.release();
});
