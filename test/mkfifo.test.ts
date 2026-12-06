import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { mkfifo } from '../src/mkfifo';
import { NamedPipeError } from '../src/errors';
import { isWindows, noFifos, runNode, tmpDir } from './helpers';

const posix = { skip: noFifos };

test('creates a FIFO with mode 0600 by default', posix, async (t) => {
  const p = path.join(tmpDir(t), 'f');
  await mkfifo(p);
  const st = fs.lstatSync(p);
  assert.ok(st.isFIFO());
  assert.equal(st.mode & 0o777, 0o600);
});

test('honours mode 0o640 and mode 0', posix, async (t) => {
  const dir = tmpDir(t);
  await mkfifo(path.join(dir, 'a'), 0o640);
  await mkfifo(path.join(dir, 'b'), 0);
  assert.equal(fs.lstatSync(path.join(dir, 'a')).mode & 0o777, 0o640);
  assert.equal(fs.lstatSync(path.join(dir, 'b')).mode & 0o777, 0);
});

test('rejects EEXIST when the path exists', posix, async (t) => {
  const p = path.join(tmpDir(t), 'f');
  fs.writeFileSync(p, 'keep me');
  await assert.rejects(mkfifo(p), (e: NamedPipeError) => e instanceof NamedPipeError && e.code === 'EEXIST' && e.path === p);
  assert.equal(fs.readFileSync(p, 'utf8'), 'keep me');
});

test('rejects ENOENT for a missing parent directory', posix, async (t) => {
  const p = path.join(tmpDir(t), 'missing', 'f');
  await assert.rejects(mkfifo(p), (e: NamedPipeError) => e instanceof NamedPipeError && e.code === 'ENOENT');
});

// The two other ways mkfifo(1) fails that the stderr mapping handles
test('rejects EACCES in a directory without write permission', { skip: noFifos || (process.getuid?.() === 0 && 'root bypasses permission checks') }, async (t) => {
  const dir = path.join(tmpDir(t), 'ro');
  fs.mkdirSync(dir, 0o500); // stays empty, so tmpDir's cleanup can remove it as it is
  const p = path.join(dir, 'f');
  await assert.rejects(mkfifo(p), (e: NamedPipeError) => e instanceof NamedPipeError && e.code === 'EACCES' && e.path === p && e.syscall === 'mkfifo');
  assert.equal(fs.existsSync(p), false);
});

test('rejects ERR_MKFIFO_FAILED, with mkfifo\'s message, for a failure it has no code for (a name longer than 255 bytes)', posix, async (t) => {
  const p = path.join(tmpDir(t), 'n'.repeat(300));
  await assert.rejects(mkfifo(p), (e: NamedPipeError) => {
    assert.ok(e instanceof NamedPipeError, String(e));
    assert.equal(e.code, 'ERR_MKFIFO_FAILED');
    assert.equal(e.path, p);
    assert.match(e.message, /^mkfifo failed for .+: .*(File name too long|name too long)/i);
    return true;
  });
});

test('rejects ERR_MKFIFO_UNAVAILABLE when mkfifo is not on PATH', posix, async (t) => {
  const p = path.join(tmpDir(t), 'f');
  const r = await runNode(
    `require(${JSON.stringify(path.join(__dirname, '../src/mkfifo'))}).mkfifo(${JSON.stringify(p)})
       .then(() => console.log('resolved'), (e) => console.log(e.code))`,
    { env: { PATH: '' } },
  );
  assert.equal(r.stdout.trim(), 'ERR_MKFIFO_UNAVAILABLE', r.stderr);
  assert.equal(fs.existsSync(p), false);
});

test('treats a path starting with a dash as a path, not an option', posix, async (t) => {
  const dir = tmpDir(t);
  const old = process.cwd();
  process.chdir(dir);
  try {
    await mkfifo('-dash');
  } finally {
    process.chdir(old);
  }
  assert.ok(fs.lstatSync(path.join(dir, '-dash')).isFIFO());
});

/** The TypeError (`ERR_INVALID_ARG_VALUE`) every invalid argument gets, naming the argument. */
function invalidArg(name: RegExp) {
  return (e: unknown): boolean => {
    assert.ok(e instanceof TypeError, `expected a TypeError, got ${String(e)}`);
    assert.equal((e as NodeJS.ErrnoException).code, 'ERR_INVALID_ARG_VALUE');
    assert.match(e.message, name);
    return true;
  };
}

test('rejects a mode that is not an integer from 0 to 0o7777 with ERR_INVALID_ARG_VALUE, creating nothing', async (t) => {
  const p = path.join(tmpDir(t), 'f');
  for (const mode of [0o10000, -1, 1.5, Number.NaN, '600', null]) {
    await assert.rejects(mkfifo(p, mode as number), invalidArg(/^The mode must be an integer from 0 to 0o7777/), String(mode));
  }
  assert.equal(fs.existsSync(p), false);
});

test('rejects an empty path, one with a NUL byte, or one that is not a string with ERR_INVALID_ARG_VALUE, before running mkfifo', async (t) => {
  const dir = tmpDir(t);
  const withNul = path.join(dir, 'f\0g');
  for (const p of ['', withNul, 42, undefined, null, Buffer.from(path.join(dir, 'h'))]) {
    await assert.rejects(mkfifo(p as string), invalidArg(/^The path must be a non-empty string without NUL bytes/), String(p));
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('win32: rejects ERR_UNSUPPORTED_PLATFORM', { skip: !isWindows && 'Windows only: everywhere else mkfifo works' }, async () => {
  await assert.rejects(mkfifo('C:\\x'), (e: NamedPipeError) => e.code === 'ERR_UNSUPPORTED_PLATFORM');
});
