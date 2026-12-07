import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import type * as net from 'node:net';
import * as path from 'node:path';
// The real module objects (not import-star copies): the code under test reads their methods live.
import fsModule = require('node:fs');
import netModule = require('node:net');
import { NamedPipeError } from '../src/errors';
import { PATH_FD_FLAGS, pathFdsWork } from '../src/pathfd';
import { SocketTransport } from '../src/transport/socket';
import type { TransportOptions } from '../src/transport/types';
import { dirWithMode, tmpDir, withTimeout } from './helpers';

// node --test runs each test file in a process of its own: nothing has asked pathFdsWork() before this file does.

const never = (): AbortSignal => new AbortController().signal;

test('Linux only: while the O_PATH probe cannot tell for want of an fd, it says so and asks again later; a socket join meanwhile still pins its socket, and is refused rather than go by the path', { skip: process.platform !== 'linux' && 'O_PATH is Linux only' }, async (t) => {
  const realOpen = fsModule.openSync as (...args: unknown[]) => number;
  // the system's file table is full for O_PATH opens of these
  let full = (file: unknown): boolean => file === '/';
  const open = t.mock.method(fsModule, 'openSync', function (this: unknown, ...args: unknown[]) {
    if (args[1] === PATH_FD_FLAGS && full(args[0])) {
      const file = String(args[0]);
      throw Object.assign(new Error(`ENFILE: file table overflow, open '${file}'`), { code: 'ENFILE', syscall: 'open', path: file });
    }
    return realOpen.apply(this, args);
  });
  assert.equal(pathFdsWork(), undefined, 'not known yet');
  // nor while the kernel is out of memory, or anything else nobody would refuse O_PATH opens for
  for (const code of ['ENOMEM', 'EIO']) {
    full = () => false;
    const other = t.mock.method(fsModule, 'openSync', (file: unknown) => {
      throw Object.assign(new Error(`${code}: open '${String(file)}'`), { code, syscall: 'open' });
    });
    assert.equal(pathFdsWork(), undefined, `${code}: not known yet`);
    other.mock.restore();
  }
  full = (file: unknown): boolean => file === '/';

  const dir = dirWithMode(tmpDir(t), 'shared', 0o777); // where a join by the path is the weakest
  const p = path.join(dir, 's.sock');
  const transport = (opts: Partial<TransportOptions>): SocketTransport => {
    const tr = new SocketTransport({ path: p, mode: 0o600, direction: 'receive', create: false, ...opts });
    t.after(() => tr.release());
    return tr;
  };
  await transport({ create: true }).prepare(never());
  const targets: string[] = [];
  const realConnect = netModule.connect as (...args: unknown[]) => net.Socket;
  t.mock.method(netModule, 'connect', function (this: unknown, ...args: unknown[]) {
    targets.push((args[0] as { path: string }).path);
    return realConnect.apply(this, args);
  });

  // the socket's own pin works: the join goes through it
  await withTimeout(transport({}).prepare(never()), 10_000, 'join prepare');
  assert.equal(targets.length, 1);
  assert.match(targets[0], /^\/proc\/self\/fd\/\d+$/, 'connected through its pin');

  // the pin fails too: refused with its error, never by the path
  targets.length = 0;
  full = () => true;
  await assert.rejects(transport({}).prepare(never()), (e: unknown) => {
    assert.ok(e instanceof NamedPipeError);
    assert.equal(e.code, 'ENFILE');
    assert.equal(e.message, `open ENFILE ${p}`);
    return true;
  });
  assert.deepEqual(targets, [], 'never connected');

  open.mock.restore();
  assert.equal(pathFdsWork(), true, 'asked again, and answered');
});
