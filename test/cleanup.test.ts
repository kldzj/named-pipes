import { test } from 'node:test';
import type { TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import fsModule = require('node:fs');
import * as path from 'node:path';
import { mkfifo } from '../src/mkfifo';
import { own, releaseOwned } from '../src/cleanup';
import { NamedPipeError } from '../src/errors';
import { noFifos, runNode, tmpDir } from './helpers';

const posix = { skip: noFifos };
/** Where an owned FIFO's inode is pinned (an O_PATH fd), and /proc/self/fd shows it. */
const pinsInodes = process.platform === 'linux' && fs.existsSync('/proc/self/fd');
const cleanupModule = JSON.stringify(path.join(__dirname, '../src/cleanup'));
const mkfifoModule = JSON.stringify(path.join(__dirname, '../src/mkfifo'));

test('releaseOwned removes the FIFO it created', posix, async (t) => {
  const p = path.join(tmpDir(t), 'f');
  await mkfifo(p);
  releaseOwned(own(p));
  assert.equal(fs.existsSync(p), false);
});

test('releaseOwned leaves a FIFO that was replaced, also when the file system hands out the freed inode number again (20 rounds)', posix, async (t) => {
  const dir = tmpDir(t);
  for (let i = 0; i < 20; i++) {
    const p = path.join(dir, `f${i}`);
    await mkfifo(p);
    const entry = own(p);
    fs.unlinkSync(p);
    await mkfifo(p);
    // ext4 gives a freed inode number to the next new file; on Linux our FIFO's inode is pinned, so it cannot
    const reused = fs.lstatSync(p).ino === entry.ino;
    if (pinsInodes) assert.equal(reused, false, `round ${i}: the replacement got our inode number`);
    releaseOwned(entry);
    // unpinned, a replacement with our inode number cannot be told apart (stillOurs); elsewhere it must stay
    if (!reused) assert.ok(fs.lstatSync(p).isFIFO(), `round ${i}: the replacement was removed`);
    fs.unlinkSync(p);
  }
});

/** The fds of this process that refer to `p` (Linux: /proc/self/fd). */
function fdsOn(p: string): string[] {
  return fs.readdirSync('/proc/self/fd').filter((fd) => {
    try {
      return fs.readlinkSync(`/proc/self/fd/${fd}`) === p;
    } catch {
      return false; // closed since the listing (the listing's own fd)
    }
  });
}

test('Linux: a registered FIFO is pinned by one fd, which gives it no reader; release closes it', { skip: !pinsInodes && 'Linux only: O_PATH' }, async (t) => {
  const p = path.join(tmpDir(t), 'f');
  await mkfifo(p);
  const entry = own(p);
  assert.equal(fdsOn(p).length, 1, 'one pin while registered');
  // a sender polls with this open and must still see "no reader"
  assert.throws(() => fs.openSync(p, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK), { code: 'ENXIO' });
  releaseOwned(entry);
  assert.equal(fs.existsSync(p), false);
  assert.deepEqual(fdsOn(p), [], 'the pin is closed');
  assert.deepEqual(fdsOn(`${p} (deleted)`), [], 'the pin is closed (after the unlink)');
});

test('Linux: the pin is closed when the FIFO turns out not to be ours any more', { skip: !pinsInodes && 'Linux only: O_PATH' }, async (t) => {
  const p = path.join(tmpDir(t), 'f');
  await mkfifo(p);
  const entry = own(p);
  fs.unlinkSync(p);
  releaseOwned(entry);
  assert.deepEqual(fdsOn(`${p} (deleted)`), [], 'the pin is closed');
});

test('releaseOwned leaves a regular file that replaced the FIFO', posix, async (t) => {
  const p = path.join(tmpDir(t), 'f');
  await mkfifo(p);
  const entry = own(p);
  fs.unlinkSync(p);
  fs.writeFileSync(p, 'data');
  releaseOwned(entry);
  assert.equal(fs.readFileSync(p, 'utf8'), 'data');
});

test('releaseOwned twice is a no-op', posix, async (t) => {
  const p = path.join(tmpDir(t), 'f');
  await mkfifo(p);
  const entry = own(p);
  releaseOwned(entry);
  await mkfifo(p); // a new FIFO at the same path must survive a second release
  releaseOwned(entry);
  assert.ok(fs.lstatSync(p).isFIFO());
});

/** Makes every open of `p` fail with `code` until the returned function is called. */
function failOpens(t: TestContext, p: string, code: string): () => void {
  let failing = true;
  const realOpen = fsModule.openSync as (...args: unknown[]) => number;
  t.mock.method(fsModule, 'openSync', function (this: unknown, ...args: unknown[]) {
    if (failing && args[0] === p) throw Object.assign(new Error(`${code}: simulated, open '${p}'`), { code, syscall: 'open', path: p });
    return realOpen.apply(this, args);
  });
  return () => {
    failing = false;
  };
}

// A FIFO whose ends cannot be opened for a passing reason (no fds left) is not removed unopened, which would
// strand a peer blocked in open() on it; it stays registered, and a later release (or the exit hook) removes it.
for (const code of ['EMFILE', 'ENFILE']) {
  test(`releaseOwned leaves the FIFO, still registered, while neither end can be opened (${code}); a later release removes it`, posix, async (t) => {
    const p = path.join(tmpDir(t), 'f');
    await mkfifo(p);
    const entry = own(p);
    const stopFailing = failOpens(t, p, code);
    releaseOwned(entry);
    assert.ok(fs.lstatSync(p).isFIFO(), 'not removed unopened');
    stopFailing();
    releaseOwned(entry);
    assert.equal(fs.existsSync(p), false, 'removed by the later release');
  });
}

test('the exit hook removes a FIFO that an earlier release left because no fds were left', posix, async (t) => {
  const p = path.join(tmpDir(t), 'f');
  const r = await runNode(
    `(async () => {
       const fs = require('fs');
       await require(${mkfifoModule}).mkfifo(${JSON.stringify(p)});
       const { own, releaseOwned } = require(${cleanupModule});
       const entry = own(${JSON.stringify(p)});
       const realOpen = fs.openSync;
       fs.openSync = () => { throw Object.assign(new Error('EMFILE: simulated'), { code: 'EMFILE' }); };
       releaseOwned(entry);
       fs.openSync = realOpen;
       console.log(fs.lstatSync(${JSON.stringify(p)}).isFIFO() ? 'left' : 'removed');
       process.exit(0);
     })()`,
  );
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'left', 'the first release left it');
  assert.equal(fs.existsSync(p), false, 'the exit hook removed it');
});

test("releaseOwned still removes a FIFO whose mode lets nobody open it (EACCES is lasting, not a reason to wait)", { skip: noFifos || (process.getuid?.() === 0 && 'root bypasses permission checks') }, async (t) => {
  const p = path.join(tmpDir(t), 'f');
  await mkfifo(p, 0);
  const entry = own(p);
  releaseOwned(entry);
  assert.equal(fs.existsSync(p), false);
});

// The write end is never opened by a path that may name something else by now. Here a regular file is renamed
// over the FIFO's path right after its read end was opened: the file must not be opened for write, nor unlinked.
const { O_WRONLY, O_RDWR } = fs.constants;
const forWrite = (flags: number): boolean => (flags & (O_WRONLY | O_RDWR)) !== 0;

/** Records every openSync(); after the first read-only open of `p`, renames `other` over `p`. */
function swapAfterReadOpen(t: TestContext, p: string, other: string | undefined, noProc = false): Array<[string, number]> {
  const calls: Array<[string, number]> = [];
  const realOpen = fsModule.openSync as (...args: unknown[]) => number;
  t.mock.method(fsModule, 'openSync', function (this: unknown, ...args: unknown[]) {
    const [file, flags] = args as [string, number];
    calls.push([file, flags]);
    if (noProc && file.startsWith('/proc/self/fd/')) throw Object.assign(new Error('ENOENT: simulated, no /proc'), { code: 'ENOENT' });
    const fd = realOpen.apply(this, args);
    if (other !== undefined && file === p && !forWrite(flags)) {
      fs.renameSync(other, p);
      other = undefined;
    }
    return fd;
  });
  return calls;
}

const fdReopen = process.platform === 'linux' ? false : 'opening the write end through /proc/self/fd is Linux only';
const variants: Array<[string, boolean, boolean | string]> = [
  ['through /proc/self/fd', false, noFifos || fdReopen],
  ['by its path after an lstat (no /proc/self/fd, as on macOS)', true, noFifos],
];
for (const [how, noProc, skip] of variants) {
  test(`releaseOwned opens the write end ${how}: a file renamed over the FIFO after its read end was opened is never opened for write, nor removed`, { skip }, async (t) => {
    const dir = tmpDir(t);
    const p = path.join(dir, 'f');
    const other = path.join(dir, 'other');
    fs.writeFileSync(other, 'not yours');
    await mkfifo(p);
    const entry = own(p);
    const calls = swapAfterReadOpen(t, p, other, noProc);
    releaseOwned(entry);
    assert.deepEqual(calls.filter(([file, flags]) => file === p && forWrite(flags)), [], 'no open of the path for write');
    assert.equal(fs.readFileSync(p, 'utf8'), 'not yours', 'the file is still there, unchanged');
    t.mock.restoreAll();
    releaseOwned(entry);
    assert.equal(fs.readFileSync(p, 'utf8'), 'not yours', 'and a second release leaves it too');
  });
}

test('releaseOwned on Linux opens the write end through /proc/self/fd, not by the path, and removes the FIFO', { skip: noFifos || fdReopen }, async (t) => {
  const p = path.join(tmpDir(t), 'f');
  await mkfifo(p);
  const entry = own(p);
  const calls = swapAfterReadOpen(t, p, undefined);
  releaseOwned(entry);
  assert.equal(fs.existsSync(p), false);
  assert.equal(calls.length, 2, JSON.stringify(calls));
  assert.deepEqual([calls[0][0], forWrite(calls[0][1])], [p, false], 'the read end by its path');
  assert.match(calls[1][0], /^\/proc\/self\/fd\/\d+$/, 'the write end through the read end\'s fd');
  assert.equal(forWrite(calls[1][1]), true);
});

// An open through /proc/self/fd that fails for any reason (here no fds left, EMFILE) falls back to the open by the path
// after an lstat, and the outcome is the usual one: removed once an end was opened (with both opened if the path's open
// works, so a peer blocked in open() on either end is released), left in place while neither can be (without a read
// end, /proc/self/fd is not tried).
const procFails: Array<[string, 'none' | 'write' | 'all', boolean]> = [
  ['the open by its path works: both ends opened, removed', 'none', true],
  ['its write end cannot be opened by its path either: the read end was, removed', 'write', true],
  ['no end can be opened by its path either: left in place, still registered', 'all', false],
];
for (const [what, pathFails, removed] of procFails) {
  test(`releaseOwned on Linux, the open through /proc/self/fd failing EMFILE: ${what}`, { skip: noFifos || fdReopen }, async (t) => {
    const p = path.join(tmpDir(t), 'f');
    await mkfifo(p);
    const entry = own(p);
    const calls: Array<[string, number, string]> = [];
    const realOpen = fsModule.openSync as (...args: unknown[]) => number;
    t.mock.method(fsModule, 'openSync', function (this: unknown, ...args: unknown[]) {
      const [file, flags] = args as [string, number];
      const fails = file.startsWith('/proc/self/fd/') || (file === p && (pathFails === 'all' || (pathFails === 'write' && forWrite(flags))));
      calls.push([file, flags, fails ? 'EMFILE' : 'ok']);
      if (fails) throw Object.assign(new Error(`EMFILE: simulated, open '${file}'`), { code: 'EMFILE', syscall: 'open', path: file });
      return realOpen.apply(this, args);
    });
    releaseOwned(entry);
    const shown = JSON.stringify(calls);
    if (pathFails === 'all') {
      assert.deepEqual(calls.map(([file]) => file), [p, p], `the read end, then the write end by its path: ${shown}`);
    } else {
      assert.equal(calls.length, 3, shown);
      assert.deepEqual([calls[0][0], forWrite(calls[0][1]), calls[0][2]], [p, false, 'ok'], 'the read end by its path');
      assert.match(calls[1][0], /^\/proc\/self\/fd\/\d+$/, 'then the write end through /proc/self/fd, which fails');
      assert.deepEqual([calls[2][0], forWrite(calls[2][1])], [p, true], 'then the write end by its path');
    }
    assert.equal(fs.existsSync(p), !removed, removed ? 'removed' : 'left in place');
    t.mock.restoreAll();
    releaseOwned(entry);
    assert.equal(fs.existsSync(p), false, removed ? 'and a second release changes nothing' : 'still registered: a later release removes it');
  });
}

test('own rejects a path that is not a FIFO and a path that does not exist', posix, (t) => {
  const dir = tmpDir(t);
  const f = path.join(dir, 'file');
  fs.writeFileSync(f, 'x');
  assert.throws(() => own(f), (e: NamedPipeError) => e instanceof NamedPipeError && e.code === 'ERR_NOT_A_FIFO');
  assert.throws(() => own(path.join(dir, 'nope')), (e: NamedPipeError) => e.code === 'ENOENT');
});

test('exit hook removes owned FIFOs', posix, async (t) => {
  const p = path.join(tmpDir(t), 'f');
  const r = await runNode(
    `(async () => {
       await require(${mkfifoModule}).mkfifo(${JSON.stringify(p)});
       require(${cleanupModule}).own(${JSON.stringify(p)});
       process.exit(0);
     })()`,
  );
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fs.existsSync(p), false);
});

test('exit hook survives a failing release and still removes the others', { skip: noFifos || (process.getuid?.() === 0 && 'root bypasses permission checks') }, async (t) => {
  const dir = tmpDir(t);
  const sub = path.join(dir, 'sub');
  fs.mkdirSync(sub);
  const a = path.join(sub, 'a');
  const b = path.join(dir, 'b');
  const r = await runNode(
    `(async () => {
       const { mkfifo } = require(${mkfifoModule});
       const { own } = require(${cleanupModule});
       await mkfifo(${JSON.stringify(a)});
       await mkfifo(${JSON.stringify(b)});
       own(${JSON.stringify(a)});
       own(${JSON.stringify(b)});
       // lstat(a) will now fail with EACCES inside the exit hook
       require('fs').chmodSync(${JSON.stringify(sub)}, 0);
       process.exit(0);
     })()`,
  );
  fs.chmodSync(sub, 0o700);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fs.existsSync(b), false);
  assert.ok(fs.lstatSync(a).isFIFO());
});

test('exit hook installed once', posix, async (t) => {
  const dir = tmpDir(t);
  const a = path.join(dir, 'a');
  const b = path.join(dir, 'b');
  const r = await runNode(
    `(async () => {
       const { mkfifo } = require(${mkfifoModule});
       const { own } = require(${cleanupModule});
       await mkfifo(${JSON.stringify(a)});
       await mkfifo(${JSON.stringify(b)});
       const before = process.listenerCount('exit');
       own(${JSON.stringify(a)});
       own(${JSON.stringify(b)});
       console.log(process.listenerCount('exit') - before);
     })()`,
  );
  assert.equal(r.stdout.trim(), '1', r.stderr);
});
