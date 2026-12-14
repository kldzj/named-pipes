import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import * as net from 'node:net';
import { makeSticky } from '../src/endpoint';
import type { NamedPipe } from '../src/pipe';
import { Receiver } from '../src/receiver';
import { Sender } from '../src/sender';
import { SLOW, closeOf, isCode, pipeFor, turns, withTimeout } from './helpers';

/** Lets every pending process.nextTick (and the promise jobs after it) run. */
const ticks = () => new Promise<void>((resolve) => setImmediate(resolve));

function setup(active = true) {
  const emitter = new EventEmitter();
  const state = { active };
  const sticky = makeSticky(emitter, 'connected', () => state.active);
  return { emitter, state, sticky };
}

test('late on() listener is called once on next tick', async () => {
  const { emitter, sticky } = setup();
  sticky.fire();
  let calls = 0;
  let self: unknown;
  let args: unknown[] = [];
  emitter.on('connected', function (this: unknown, ...a: unknown[]) {
    calls++;
    self = this;
    args = a;
  });
  assert.equal(calls, 0, 'not called synchronously');
  await new Promise<void>((resolve) => process.nextTick(resolve));
  assert.equal(calls, 1, 'called on the next tick');
  await ticks();
  assert.equal(calls, 1, 'exactly once');
  assert.equal(self, emitter, 'called with the emitter as this');
  assert.deepEqual(args, [], 'no payload (v2 emitted none)');
  assert.equal(emitter.listenerCount('connected'), 1, 'an on() listener stays registered');
});

test('late once() listener is called once and removed', async () => {
  const { emitter, sticky } = setup();
  sticky.fire();
  let calls = 0;
  emitter.once('connected', () => calls++);
  await ticks();
  assert.equal(calls, 1);
  assert.equal(emitter.listenerCount('connected'), 0, 'the once wrapper removed itself');
  emitter.emit('connected');
  assert.equal(calls, 1);
});

test('events.once resolves after fire', async () => {
  const { emitter, sticky } = setup();
  sticky.fire();
  const args = await withTimeout(once(emitter, 'connected'), 5_000, "events.once(emitter, 'connected')");
  assert.deepEqual(args, []);
  assert.equal(emitter.listenerCount('connected'), 0);
  assert.equal(emitter.listenerCount('error'), 0, "events.once's own 'error' listener is gone too");
});

test('listener added before fire is called once', async () => {
  const { emitter, sticky } = setup();
  let calls = 0;
  emitter.on('connected', () => calls++);
  sticky.fire();
  assert.equal(calls, 1, 'called synchronously by fire()');
  await ticks();
  assert.equal(calls, 1, 'not replayed');
});

test('not replayed when isActive() is false', async () => {
  const { emitter, state, sticky } = setup();
  sticky.fire();
  state.active = false;
  let calls = 0;
  emitter.on('connected', () => calls++);
  await ticks();
  assert.equal(calls, 0);
});

test('nothing is replayed before fire()', async () => {
  const { emitter } = setup();
  let calls = 0;
  emitter.on('connected', () => calls++);
  await ticks();
  assert.equal(calls, 0);
});

test('a late listener removed before the next tick is not called', async () => {
  const { emitter, sticky } = setup();
  sticky.fire();
  let calls = 0;
  const fn = () => calls++;
  emitter.on('connected', fn);
  emitter.off('connected', fn);
  await ticks();
  assert.equal(calls, 0);
});

test('each late addition gets one replay; other events are untouched', async () => {
  const { emitter, sticky } = setup();
  sticky.fire();
  let calls = 0;
  let others = 0;
  const fn = () => calls++;
  emitter.on('connected', fn);
  emitter.on('connected', fn);
  emitter.on('open', () => others++);
  await ticks();
  assert.equal(calls, 2, 'registered twice, replayed twice');
  assert.equal(others, 0);
});

test('a late listener is not called when isActive() turns false before the next tick (added in the same tick as destroy())', async () => {
  const { emitter, state, sticky } = setup();
  sticky.fire();
  let calls = 0;
  emitter.on('connected', () => calls++);
  emitter.once('connected', () => calls++);
  state.active = false;
  await ticks();
  assert.equal(calls, 0);
});

test('a listener added while fire() is emitting is replayed once, on the next tick', async () => {
  const { emitter, sticky } = setup();
  let inner = 0;
  emitter.once('connected', () => emitter.on('connected', () => inner++));
  sticky.fire();
  assert.equal(inner, 0, 'not part of the running emit');
  await ticks();
  assert.equal(inner, 1);
});

/** A raw socket server at `p` for an endpoint to join; closed, with its connections, when the test ends. */
async function rawServer(t: TestContext, p: string): Promise<void> {
  const conns: net.Socket[] = [];
  const srv = net.createServer((c) => {
    c.on('error', () => {});
    conns.push(c);
  });
  srv.listen({ path: p });
  await withTimeout(once(srv, 'listening'), SLOW, `listen on ${p}`);
  t.after(
    () =>
      new Promise<void>((resolve) => {
        srv.close(() => resolve());
        for (const c of conns) c.destroy();
      }),
  );
}

// A joining socket endpoint has its peer as soon as it is connected, so 'open' is emitted before the caller's
// `await connect()` continues. 'open' is sticky like the legacy event, or `await connect(); once(endpoint, 'open')`
// would wait forever (the Windows Receiver joins by default).
for (const role of ['Sender', 'Receiver'] as const) {
  const legacy = role === 'Sender' ? 'connected' : 'connect';

  describe(`'open' is sticky: socket-join ${role}`, () => {
    function join(t: TestContext, pipe: NamedPipe, signal?: AbortSignal): Sender | Receiver {
      const opts = { transport: 'socket', create: false, signal } as const;
      const ep = role === 'Sender' ? new Sender(pipe, opts) : new Receiver(pipe, opts);
      t.after(() => ep.destroy());
      return ep;
    }

    test("aborting in 'open' emits one stream error and leaves connect() fulfilled", async (t) => {
      const pipe = pipeFor(t, 'socket');
      await rawServer(t, pipe.path);
      const ac = new AbortController();
      const ep = join(t, pipe, ac.signal);
      const errors: Error[] = [];
      ep.on('error', (err) => errors.push(err));
      const closed = closeOf(ep);
      ep.once('open', () => ac.abort());
      assert.equal(await withTimeout<unknown>(ep.connect(), SLOW, 'connect'), ep);
      await withTimeout(closed, SLOW, "'close'");
      assert.equal(errors.length, 1);
      assert.ok(isCode('ABORT_ERR')(errors[0]));
    });

    test("'open' fired before await connect() resumed; once(endpoint, 'open') still resolves", async (t) => {
      const pipe = pipeFor(t, 'socket');
      await rawServer(t, pipe.path);
      const ep = join(t, pipe);
      let early = 0;
      ep.on('open', () => early++);
      await withTimeout<unknown>(ep.connect(), SLOW, 'connect');
      assert.equal(ep.state, 'open', 'a joined socket has its peer by the time connect() resolves');
      assert.equal(early, 1, "'open' was emitted before await connect() resumed");
      let late = 0;
      ep.on('open', () => late++);
      assert.equal(late, 0, 'not synchronously');
      await withTimeout(once(ep, 'open'), SLOW, "events.once(endpoint, 'open') after await connect()");
      await turns();
      assert.equal(late, 1, 'a late listener is called once');
      assert.equal(early, 1, 'a listener present at the emit is not called again');
      assert.equal(ep.listenerCount('open'), 2, 'on() listeners stay registered; the once wrappers removed themselves');
    });

    test(`no replay after close: not to a listener added after destroy(), nor to one added in the same tick ('open' and '${legacy}')`, async (t) => {
      const pipe = pipeFor(t, 'socket');
      await rawServer(t, pipe.path);
      const ep = join(t, pipe);
      await withTimeout<unknown>(ep.connect(), SLOW, 'connect');
      assert.equal(ep.state, 'open');
      const calls: string[] = [];
      ep.on('open', () => calls.push('open, same tick'));
      ep.once(legacy, () => calls.push(`${legacy}, same tick`));
      const closed = closeOf(ep);
      ep.destroy();
      assert.equal(ep.state, 'closed');
      ep.on('open', () => calls.push('open, after close'));
      ep.on(legacy, () => calls.push(`${legacy}, after close`));
      await withTimeout(closed, SLOW, "'close'");
      await turns();
      assert.deepEqual(calls, []);
    });
  });
}
