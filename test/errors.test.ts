import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { NamedPipeError, abortError, fromErrno, peerGone, timeoutError } from '../src/errors';

function errno(code: string, syscall = 'open'): NodeJS.ErrnoException {
  const e: NodeJS.ErrnoException = new Error(`${code} boom`);
  e.code = code;
  e.syscall = syscall;
  return e;
}

test('fromErrno keeps code, syscall, path and cause', () => {
  const orig = errno('ENOENT');
  const e = fromErrno(orig, '/x/y');
  assert.equal(e.code, 'ENOENT');
  assert.equal(e.syscall, 'open');
  assert.equal(e.path, '/x/y');
  assert.equal(e.message, 'open ENOENT /x/y');
  assert.equal(e.cause, orig);
  assert.equal(e.name, 'NamedPipeError');
});

test('peerGone maps EPIPE, EOF, ECONNRESET, ECANCELED, ERR_STREAM_WRITE_AFTER_END, ERR_STREAM_DESTROYED to EPIPE with original as cause', () => {
  // ECANCELED: a write still pending when its connection failed (and was closed) is cancelled
  for (const code of ['EPIPE', 'EOF', 'ECONNRESET', 'ECANCELED', 'ERR_STREAM_WRITE_AFTER_END', 'ERR_STREAM_DESTROYED']) {
    const orig = errno(code, 'write');
    const e = peerGone(orig, '/p');
    assert.equal(e.code, 'EPIPE', code);
    assert.equal(e.path, '/p');
    assert.equal(e.cause, orig);
  }
});

test('peerGone passes other errnos through', () => {
  const orig = errno('EACCES');
  const e = peerGone(orig, '/p');
  assert.equal(e.code, 'EACCES');
  assert.equal(e.cause, orig);
  assert.equal(e.syscall, 'open');
});

test('peerGone never throws on non-object inputs', () => {
  for (const v of [undefined, null, 'str', 42]) {
    const e = peerGone(v, '/p');
    assert.ok(e instanceof NamedPipeError);
    assert.equal(e.code, 'ERR_UNKNOWN');
    assert.equal(e.path, '/p');
    assert.equal(e.cause, v);
    assert.match(e.message, new RegExp(String(v)));
  }
});

test('fromErrno on an error without code or syscall yields ERR_UNKNOWN', () => {
  const e = fromErrno(new Error('plain'), '/p');
  assert.equal(e.code, 'ERR_UNKNOWN');
  assert.equal(e.syscall, undefined);
});

test('abortError has name AbortError, code ABORT_ERR, cause = reason', () => {
  const reason = new Error('why');
  const e = abortError(reason);
  assert.equal(e.name, 'AbortError');
  assert.equal(e.code, 'ABORT_ERR');
  assert.equal(e.cause, reason);
});

test('timeoutError message mentions path and ms, code ETIMEDOUT', () => {
  const e = timeoutError('/tmp/p', 1500);
  assert.equal(e.code, 'ETIMEDOUT');
  assert.match(e.message, /\/tmp\/p/);
  assert.match(e.message, /1500/);
  assert.equal(e.path, '/tmp/p');
});

test('instanceof NamedPipeError and Error', () => {
  const e = new NamedPipeError('m', { code: 'EINVAL' });
  assert.ok(e instanceof NamedPipeError);
  assert.ok(e instanceof Error);
  assert.equal(e.path, undefined);
});
