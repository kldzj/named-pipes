/**
 * The v2 test suite (commit 41a63a5: test/receiver.test.ts and test/sender.test.ts), ported scenario by scenario with
 * the same intent and, as far as v3 allows, the same code: the default transport, createNamedPipe(), the legacy
 * 'connected' event, getReadableStream()/getWritableStream() and `await sender.destroy()`. jest's matchers became
 * node:assert, every pipe is destroyed and awaited (v2's afterEach did not await), temp dirs are removed. Where v3
 * deliberately behaves differently, the port does what v3 code does and says why (`// v3: ...`).
 */
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs';
import { join } from 'node:path';
// the public API, as the package exports it
import { createNamedPipe, type NamedPipe, type Receiver } from '../src/index';
import { SLOW, assertNoLeaks, fsIdle, isWindows, removeIfPipe, snapshot, tmpDir, withTimeout } from './helpers';

/** A unique suffix for this run: names that v2 fixed ('mode', 'multi-<i>') would collide across runs and test files. */
const run = randomBytes(4).toString('hex');

/** jest.fn(): records the arguments of every call. */
function mockFn(): { fn: (...args: unknown[]) => void; calls: unknown[][] } {
  const calls: unknown[][] = [];
  return { fn: (...args: unknown[]) => void calls.push(args), calls };
}

/** expect(callback).toHaveBeenCalledWith(expect.any(Buffer)), and what those Buffers add up to. */
function calledWithBuffers(calls: unknown[][]): string {
  assert.ok(
    calls.some((args) => args.length === 1 && Buffer.isBuffer(args[0])),
    `expected a call with a single Buffer, got ${calls.length} call(s)`,
  );
  return Buffer.concat(calls.map((args) => args[0] as Buffer)).toString();
}

/** The pipe of a test: destroyed (and its FIFO, should a failed test leave one, removed) when the test ends. */
function cleanedUp(t: TestContext, pipe: NamedPipe): NamedPipe {
  removeIfPipe(t, pipe.path);
  t.after(() => pipe.destroy());
  return pipe;
}

/** once(receiver, 'end'), already marked handled (it rejects on an 'error', which fails the test where it is awaited). */
function ending(receiver: Receiver): Promise<unknown> {
  const p = once(receiver, 'end');
  p.catch(() => {});
  return p;
}

/** A v2 scenario, with v3's resource discipline around it: no fd or handle left once its pipes are destroyed. */
function scenario(name: string, fn: (t: TestContext) => Promise<void>): void {
  test(name, async (t) => {
    await fsIdle();
    const before = await snapshot();
    await fn(t);
    await fsIdle();
    await assertNoLeaks(before);
  });
}

describe('Receiver', () => {
  scenario('should be able to connect', async (t) => {
    const pipe = cleanedUp(t, createNamedPipe());
    const sender = pipe.createSender();
    const receiver = pipe.createReceiver();

    await sender.connect();
    await receiver.connect();
    await withTimeout(
      new Promise<void>((resolve) => {
        sender.once('connected', resolve);
      }),
      SLOW,
      "once('connected')",
    );

    assert.equal(sender.isConnected(), true);
    assert.equal(receiver.isConnected(), true);

    await pipe.destroy();
    assert.equal(pipe.exists(), false);
  });

  scenario('should be able to read', async (t) => {
    const pipe = cleanedUp(t, createNamedPipe());
    const sender = pipe.createSender();
    const receiver = pipe.createReceiver();
    const ended = ending(receiver);

    const callback = mockFn();
    receiver.on('data', callback.fn);

    await sender.connect();
    await receiver.connect();

    await withTimeout(
      new Promise<void>((resolve, reject) => {
        sender.once('connected', () => {
          sender.write('test', (err) => {
            if (err) {
              return reject(err);
            }

            resolve();
          });
        });
      }),
      SLOW,
      'the write',
    );

    // v3: destroy() is the stream's own, synchronous (it returns the sender); awaiting it, as v2 code does, still works
    await sender.destroy();
    // v3: the sender closing gives the receiver EOF ('end'): wait for that instead of v2's fixed 100 ms
    await withTimeout(ended, SLOW, "the receiver's 'end'");
    assert.equal(calledWithBuffers(callback.calls), 'test');

    await pipe.destroy();
  });

  scenario('should be able to read with mode', async (t) => {
    // v3: a unique name instead of 'mode': a sender rejects EEXIST on an existing path (v2 silently reused it)
    const pipe = cleanedUp(t, createNamedPipe(`mode-${run}`, 0o640));
    const sender = pipe.createSender();
    const receiver = pipe.createReceiver();
    const ended = ending(receiver);

    const callback = mockFn();
    receiver.on('data', callback.fn);

    await sender.connect();
    if (!isWindows) assert.equal(fs.lstatSync(pipe.path).mode & 0o777, 0o640, 'the FIFO has the mode');
    await receiver.connect();

    await withTimeout(
      new Promise<void>((resolve, reject) => {
        sender.once('connected', () => {
          sender.write('test', (err) => {
            if (err) {
              return reject(err);
            }

            resolve();
          });
        });
      }),
      SLOW,
      'the write',
    );

    await sender.destroy();
    // v3: EOF instead of a fixed 100 ms (see above)
    await withTimeout(ended, SLOW, "the receiver's 'end'");
    assert.equal(calledWithBuffers(callback.calls), 'test');

    await pipe.destroy();
    assert.equal(pipe.exists(), false);
  });

  scenario('should be able to read from readable', async (t) => {
    const pipe = cleanedUp(t, createNamedPipe());
    const sender = pipe.createSender();
    const receiver = pipe.createReceiver();
    const ended = ending(receiver);

    const callback = mockFn();
    // v3: getReadableStream() returns the receiver itself (v2: a PassThrough piped from its socket)
    assert.equal(receiver.getReadableStream(), receiver);
    await sender.connect();
    await receiver.connect();

    await withTimeout(
      new Promise<void>((resolve, reject) => {
        sender.once('connected', () => {
          receiver.getReadableStream().on('data', callback.fn);
          sender.write('hello', () => {
            sender.write('world', (err) => {
              if (err) {
                return reject(err);
              }

              resolve();
            });
          });
        });
      }),
      SLOW,
      'the writes',
    );

    await sender.destroy();
    // v3: EOF instead of a fixed 100 ms (see above)
    await withTimeout(ended, SLOW, "the receiver's 'end'");
    assert.equal(calledWithBuffers(callback.calls), 'helloworld');

    await pipe.destroy();
  });

  scenario('should be able to read with absolute path', async (t) => {
    // v3: tmpDir() removes the directory afterwards (v2's afterEach unlinkSync(dir) failed on a directory, leaking it);
    // on Windows a unique name under 'test' (pipe names are global to the machine)
    const dir = isWindows ? 'test' : tmpDir(t);
    const pipe = cleanedUp(t, createNamedPipe(join(dir, isWindows ? `sock-${run}` : 'sock')));
    if (isWindows) assert.equal(pipe.path, `\\\\.\\pipe\\test\\sock-${run}`);
    else assert.equal(pipe.path, join(dir, 'sock'));

    const callback = mockFn();
    const sender = pipe.createSender();
    const receiver = pipe.createReceiver();
    const ended = ending(receiver);
    receiver.on('data', callback.fn);

    await sender.connect();
    await receiver.connect();

    await withTimeout(
      new Promise<void>((resolve, reject) => {
        sender.once('connected', () => {
          sender.write('test', (err) => {
            if (err) {
              return reject(err);
            }

            resolve();
          });
        });
      }),
      SLOW,
      'the write',
    );

    await sender.destroy();
    // v3: EOF instead of a fixed 100 ms (see above)
    await withTimeout(ended, SLOW, "the receiver's 'end'");
    assert.equal(calledWithBuffers(callback.calls), 'test');

    await pipe.destroy();
    assert.equal(pipe.exists(), false);
  });

  scenario('should handle multiple pipes without blocking', async (t) => {
    await withTimeout(
      Promise.all(
        new Array(15).fill(0).map(async (_, i) => {
          // v3: unique names instead of `multi-${i}` (EEXIST on a stale path, see 'with mode')
          const pipe = cleanedUp(t, createNamedPipe(`multi-${run}-${i}`));
          const sender = pipe.createSender();
          const receiver = pipe.createReceiver();
          const ended = ending(receiver);

          const callback = mockFn();
          receiver.on('data', callback.fn);

          await sender.connect();
          await receiver.connect();

          await new Promise<void>((resolve, reject) => {
            sender.once('connected', () => {
              sender.write('hello');
              sender.write('world', (err) => {
                if (err) {
                  return reject(err);
                }

                resolve();
              });
            });
          });

          await sender.destroy();
          // v3: EOF instead of a fixed 100 ms (see above)
          await ended;
          await pipe.destroy();
          assert.equal(calledWithBuffers(callback.calls), 'helloworld', `pipe ${i}`);
          assert.equal(pipe.exists(), false, `pipe ${i}`);
        }),
      ),
      SLOW,
      '15 pipes at once',
    );
  });
});

describe('Sender', () => {
  scenario('should be able to connect', async (t) => {
    const pipe = cleanedUp(t, createNamedPipe());
    const sender = pipe.createSender();
    const receiver = pipe.createReceiver();

    await sender.connect();
    await receiver.connect();
    await withTimeout(
      new Promise<void>((resolve) => {
        sender.once('connected', resolve);
      }),
      SLOW,
      "once('connected')",
    );

    assert.equal(sender.isConnected(), true);

    await pipe.destroy();
    assert.equal(pipe.exists(), false);
  });

  scenario('should be able to produce a writable stream', async (t) => {
    const pipe = cleanedUp(t, createNamedPipe());
    const callback = mockFn();
    const receiver = pipe.createReceiver();
    const sender = pipe.createSender();
    const ended = ending(receiver);
    receiver.on('data', callback.fn);
    // v3: getWritableStream() returns the sender itself (v2: a Writable wrapping it)
    assert.equal(sender.getWritableStream(), sender);

    await sender.connect();
    await receiver.connect();
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        sender.once('connected', () => {
          const stream = sender.getWritableStream();
          stream.write('hello', () => {
            stream.write('world', (err) => {
              stream.end(() => {
                if (err) {
                  return reject(err);
                }

                resolve();
              });
            });
          });
        });
      }),
      SLOW,
      'the writes and end()',
    );

    // v3: end() gives the receiver EOF ('end'): wait for that instead of v2's fixed 100 ms
    await withTimeout(ended, SLOW, "the receiver's 'end'");
    await pipe.destroy();
    assert.equal(calledWithBuffers(callback.calls), 'helloworld');
    assert.equal(pipe.exists(), false);
  });
});
