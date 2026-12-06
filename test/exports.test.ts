import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
// type-only: compiling this file fails if one of the public types is missing
import type { CreateMode, EndpointOptions, State } from '../src/index';
import { runNode } from './helpers';

const INDEX = path.join(__dirname, '../src/index');

test('the package exports exactly the public API', () => {
  const api = require(INDEX) as Record<string, unknown>;
  assert.deepEqual(Object.keys(api).sort(), [
    'FIFOReceiver',
    'FIFOSender',
    'NamedPipe',
    'NamedPipeError',
    'Receiver',
    'Sender',
    'SocketReceiver',
    'SocketSender',
    'createNamedPipe',
    'mkfifo',
  ]);
  for (const name of Object.keys(api)) assert.equal(typeof api[name], 'function', name);
  const create: CreateMode = 'auto';
  const opts: EndpointOptions = { create, openTimeout: 1, transport: 'socket' };
  const state: State = 'idle';
  assert.ok(opts && state);
});

test('requiring the package, and making pipes, has no side effects: no process listeners, no handles or timers, no files', async () => {
  const r = await runNode(`
    const fs = require('node:fs');
    const listeners = () => process.eventNames().map((e) => String(e) + ':' + process.listenerCount(e)).sort();
    const state = () => ({ listeners: listeners(), resources: process.getActiveResourcesInfo().sort() });
    const before = state();
    const api = require(${JSON.stringify(INDEX)});
    const afterRequire = state();
    const pipes = [api.createNamedPipe(), api.createNamedPipe('np-side-effects-' + process.pid), new api.NamedPipe('np-side-effects')];
    const afterPipes = state();
    const created = process.platform === 'win32' ? [] : pipes.filter((p) => fs.existsSync(p.path)).map((p) => p.path);
    console.log(JSON.stringify({ before, afterRequire, afterPipes, created }));
  `);
  assert.equal(r.timedOut, false, r.stderr);
  assert.equal(r.code, 0, r.stderr);
  const { before, afterRequire, afterPipes, created } = JSON.parse(r.stdout) as Record<string, unknown>;
  assert.deepEqual(afterRequire, before, 'require() added nothing');
  assert.deepEqual(afterPipes, before, 'creating NamedPipe objects added nothing');
  assert.deepEqual(created, [], 'a NamedPipe creates nothing on disk');
});
