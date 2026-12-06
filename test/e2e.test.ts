import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
// the public API, as the package exports it
import {
  FIFOReceiver,
  FIFOSender,
  NamedPipe,
  Receiver,
  Sender,
  SocketReceiver,
  SocketSender,
  type EndpointOptions,
} from '../src/index';
import {
  KiB,
  MiB,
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
  runNode,
  snapshot,
  waitFor,
  withTimeout,
  type Kind,
} from './helpers';

/** The platform's default transport. */
const native: Kind = isWindows ? 'socket' : 'fifo';

function sha256(b: Buffer): string {
  return createHash('sha256').update(b).digest('hex');
}

/**
 * The endpoint options for `kind`: the platform's default transport with no options is used exactly as the README
 * calls it (`createSender()`); otherwise `transport` is added.
 */
function optsFor(kind: Kind, o?: EndpointOptions): EndpointOptions | undefined {
  if (kind === native && o === undefined) return undefined;
  return { ...o, transport: kind };
}

/** Writes `chunk` and resolves once the sender has handed it to the OS. */
function written(s: Sender, chunk: Buffer | string): Promise<void> {
  return new Promise((resolve, reject) => s.write(chunk, (err) => (err ? reject(err) : resolve())));
}

for (const kind of ['fifo', 'socket'] as const) {
  describe(`end to end over ${kind}`, { skip: kind === 'fifo' && noFifos }, () => {
    test("README flow: connect sender, connect receiver, write, end → the receiver gets all data and 'end'; both close; the pipe is removed", async (t) => {
      const pipe = pipeFor(t, kind);
      t.after(() => pipe.destroy());
      await fsIdle();
      const before = await snapshot();
      const sender = pipe.createSender(optsFor(kind));
      const receiver = pipe.createReceiver(optsFor(kind));
      const events: string[] = [];
      for (const [name, ep] of [['sender', sender], ['receiver', receiver]] as const) {
        ep.on('error', (err: unknown) => events.push(`${name} error ${String(err)}`));
      }
      const closed = Promise.all([closeOf(sender), closeOf(receiver)]);
      await withTimeout(sender.connect(), SLOW, 'sender.connect()'); // creates the pipe
      await withTimeout(receiver.connect(), SLOW, 'receiver.connect()'); // joins it
      let got = '';
      receiver.on('data', (c: Buffer) => (got += c.toString()));
      receiver.on('end', () => events.push(`end after ${JSON.stringify(got)}`));
      sender.write('hello ');
      sender.end('world');
      await withTimeout(closed, SLOW, "both 'close'");
      assert.deepEqual(events, ['end after "hello world"']);
      if (!isWindows) assert.equal(onDisk(pipe.path), false, 'the host removed its pipe');
      assert.equal(await withTimeout(pipe.destroy(), SLOW, 'pipe.destroy()'), pipe);
      await fsIdle();
      await assertNoLeaks(before);
    });

    test("defaults: receiver first → connect() rejects ENOENT with no 'error' event; sender first works (with a fresh receiver)", async (t) => {
      const pipe = pipeFor(t, kind);
      t.after(() => pipe.destroy());
      await fsIdle();
      const before = await snapshot();
      const early = pipe.createReceiver(optsFor(kind));
      let errors = 0;
      early.on('error', () => errors++);
      const earlyClosed = closeOf(early);
      await assert.rejects(early.connect(), isCode('ENOENT'));
      await withTimeout(earlyClosed, SLOW, "the rejected receiver's 'close'");
      assert.equal(errors, 0, "a rejected connect() emits no 'error'");
      if (!isWindows) assert.equal(onDisk(pipe.path), false, 'a receiver does not create the pipe by default');

      const sender = pipe.createSender(optsFor(kind));
      const senderClosed = closeOf(sender);
      await withTimeout(sender.connect(), SLOW, 'sender.connect()');
      const receiver = pipe.createReceiver(optsFor(kind));
      assert.notEqual(receiver, early, 'the rejected receiver was destroyed: a fresh one');
      const closed = Promise.all([senderClosed, closeOf(receiver)]);
      await withTimeout(receiver.connect(), SLOW, 'receiver.connect()');
      const got = collecting(receiver);
      sender.end('sender first');
      assert.equal((await withTimeout(got, SLOW, 'data and EOF')).toString(), 'sender first');
      await withTimeout(closed, SLOW, "both 'close'");
      await fsIdle();
      await assertNoLeaks(before);
    });

    for (const order of ['receiver first', 'sender first', 'Promise.all'] as const) {
      test(`create: 'auto' on both endpoints: ${order} works; the pipe is removed afterwards`, async (t) => {
        const pipe = pipeFor(t, kind);
        t.after(() => pipe.destroy());
        await fsIdle();
        const before = await snapshot();
        const sender = pipe.createSender(optsFor(kind, { create: 'auto' }));
        const receiver = pipe.createReceiver(optsFor(kind, { create: 'auto' }));
        const closed = Promise.all([closeOf(sender), closeOf(receiver)]);
        if (order === 'receiver first') {
          await withTimeout(receiver.connect(), SLOW, 'receiver.connect()');
          await withTimeout(sender.connect(), SLOW, 'sender.connect()');
        } else if (order === 'sender first') {
          await withTimeout(sender.connect(), SLOW, 'sender.connect()');
          await withTimeout(receiver.connect(), SLOW, 'receiver.connect()');
        } else {
          await withTimeout(Promise.all([sender.connect(), receiver.connect()]), SLOW, 'both connect()');
        }
        const data = randomBytes(256 * KiB);
        const got = collecting(receiver);
        sender.end(data);
        assert.equal(sha256(await withTimeout(got, SLOW, 'data and EOF')), sha256(data));
        await withTimeout(closed, SLOW, "both 'close'");
        if (!isWindows) assert.equal(onDisk(pipe.path), false, 'whichever endpoint hosted removed its pipe');
        await fsIdle();
        await assertNoLeaks(before);
      });
    }

    test("v2 pattern: await both connects, wait 50 ms, then once('connected') still fires and its write arrives", async (t) => {
      const pipe = pipeFor(t, kind);
      t.after(() => pipe.destroy());
      await fsIdle();
      const before = await snapshot();
      const sender = pipe.createSender(optsFor(kind));
      const receiver = pipe.createReceiver(optsFor(kind));
      const closed = Promise.all([closeOf(sender), closeOf(receiver)]);
      await withTimeout(sender.connect(), SLOW, 'sender.connect()');
      await withTimeout(receiver.connect(), SLOW, 'receiver.connect()');
      await sleep(50);
      const got = collecting(receiver);
      const fired = new Promise<void>((resolve) =>
        sender.once('connected', () => {
          sender.end('hello world');
          resolve();
        }),
      );
      await withTimeout(fired, SLOW, "a late once('connected')");
      await withTimeout(once(receiver, 'connect'), SLOW, "a late once('connect') on the receiver");
      assert.equal((await withTimeout(got, SLOW, 'data and EOF')).toString(), 'hello world');
      await withTimeout(closed, SLOW, "both 'close'");
      await fsIdle();
      await assertNoLeaks(before);
    });

    test("utf8 text split across chunks, inside multibyte characters, round-trips with setEncoding('utf8')", async (t) => {
      const pipe = pipeFor(t, kind);
      t.after(() => pipe.destroy());
      await fsIdle();
      const before = await snapshot();
      const sender = pipe.createSender(optsFor(kind));
      const receiver = pipe.createReceiver(optsFor(kind));
      const closed = Promise.all([closeOf(sender), closeOf(receiver)]);
      await withTimeout(sender.connect(), SLOW, 'sender.connect()');
      await withTimeout(receiver.connect(), SLOW, 'receiver.connect()');
      // The chunks the receiver reads from the pipe, before decoding: observed to make sure the split really happens.
      const reads: number[] = [];
      const push = receiver.push.bind(receiver);
      receiver.push = ((chunk: Buffer | null, encoding?: BufferEncoding) => {
        if (chunk !== null) reads.push(chunk.length);
        return push(chunk, encoding);
      }) as typeof receiver.push;
      receiver.setEncoding('utf8');
      let text = '';
      receiver.on('data', (s: string) => (text += s));
      const ended = once(receiver, 'end');

      // One byte at a time, each written once the receiver has read the one before: every boundary is a separate read,
      // including those inside 'é', 'ö' and the 4-byte '🎉'.
      const small = 'héllo wörld 🎉';
      const smallBytes = Buffer.from(small);
      for (let i = 0; i < smallBytes.length; i++) {
        await withTimeout(written(sender, smallBytes.subarray(i, i + 1)), SLOW, `write byte ${i}`);
        await waitFor(`byte ${i} in the receiver`, () => reads.reduce((a, b) => a + b, 0) === i + 1);
      }
      assert.equal(reads.length, smallBytes.length, 'one read per byte');
      assert.equal(text, small);
      // Then a large text in odd-sized writes, split wherever the pipe splits it.
      const large = 'ü🎉€ab'.repeat(40_000);
      const largeBytes = Buffer.from(large);
      for (let i = 0; i < largeBytes.length; i += 1001) sender.write(largeBytes.subarray(i, i + 1001));
      sender.end();
      await withTimeout(ended, SLOW, "'end'");
      assert.equal(text, small + large);
      assert.ok(!text.includes('�'), 'no replacement characters');
      await withTimeout(closed, SLOW, "both 'close'");
      await fsIdle();
      await assertNoLeaks(before);
    });

    test('cross-process: a receiver in a child process (the built package) gets 4 MiB with a matching sha256', async (t) => {
      const pipe = pipeFor(t, kind);
      t.after(() => pipe.destroy());
      await fsIdle();
      const before = await snapshot();
      const sender = pipe.createSender(optsFor(kind));
      const closed = closeOf(sender);
      await withTimeout(sender.connect(), SLOW, 'sender.connect()');
      const index = JSON.stringify(path.join(__dirname, '../src/index'));
      const opts = optsFor(kind);
      const child = runNode(
        `
        const { createHash } = require('node:crypto');
        const { finished } = require('node:stream/promises');
        const { NamedPipe } = require(${index});
        (async () => {
          const receiver = new NamedPipe(${JSON.stringify(pipe.path)}).createReceiver(${opts === undefined ? '' : JSON.stringify(opts)});
          await receiver.connect();
          const hash = createHash('sha256');
          let bytes = 0;
          // 'data', not for await (nodejs/node#58135, see collect() in test/helpers.ts)
          receiver.on('data', (chunk) => {
            hash.update(chunk);
            bytes += chunk.length;
          });
          await finished(receiver);
          console.log(JSON.stringify({ bytes, sha256: hash.digest('hex') }));
        })().catch((err) => {
          console.error(err);
          process.exitCode = 1;
        });
        `,
        { timeout: 25_000 }, // below the 30 s per-test timeout of `yarn test`, so a hung child never outlives its test
      );
      const data = randomBytes(4 * MiB);
      sender.end(data);
      const res = await child;
      assert.equal(res.timedOut, false, res.stderr);
      assert.equal(res.code, 0, res.stderr);
      assert.deepEqual(JSON.parse(res.stdout), { bytes: data.length, sha256: sha256(data) });
      await withTimeout(closed, SLOW, "the sender's 'close'");
      if (!isWindows) assert.equal(onDisk(pipe.path), false, 'the host removed its pipe');
      await fsIdle();
      await assertNoLeaks(before);
    });

    // The host has written already, so (over socket) it commits as soon as the child connects, and closing
    // its listener removes the socket file, usually before the child has re-checked the path. In a private directory
    // nobody but you or root can create entries, so the child's join accepts that the file is gone (on Linux the look
    // right after the connect has accepted it before that; the sticky-directory test below needs it).
    test('cross-process, the host has already written a small payload when a receiver in a child process joins (a private directory): the receiver gets all of it', async (t) => {
      const pipe = pipeFor(t, kind);
      t.after(() => pipe.destroy());
      await fsIdle();
      const before = await snapshot();
      const sender = pipe.createSender(optsFor(kind));
      const errors: unknown[] = [];
      sender.on('error', (err) => errors.push(err));
      const closed = closeOf(sender);
      await withTimeout(sender.connect(), SLOW, 'sender.connect()');
      const data = randomBytes(KiB);
      sender.end(data);
      const index = JSON.stringify(path.join(__dirname, '../src/index'));
      const opts = optsFor(kind);
      const res = await runNode(
        `
        const { createHash } = require('node:crypto');
        const { finished } = require('node:stream/promises');
        const { NamedPipe } = require(${index});
        (async () => {
          const receiver = new NamedPipe(${JSON.stringify(pipe.path)}).createReceiver(${opts === undefined ? '' : JSON.stringify(opts)});
          await receiver.connect();
          const hash = createHash('sha256');
          let bytes = 0;
          // 'data', not for await (nodejs/node#58135, see collect() in test/helpers.ts)
          receiver.on('data', (chunk) => {
            hash.update(chunk);
            bytes += chunk.length;
          });
          await finished(receiver);
          console.log(JSON.stringify({ bytes, sha256: hash.digest('hex') }));
        })().catch((err) => {
          console.error(err);
          process.exitCode = 1;
        });
        `,
        { timeout: 25_000 },
      );
      assert.equal(res.timedOut, false, res.stderr);
      assert.equal(res.code, 0, res.stderr);
      assert.deepEqual(JSON.parse(res.stdout), { bytes: data.length, sha256: sha256(data) });
      await withTimeout(closed, SLOW, "the sender's 'close'");
      assert.deepEqual(errors, []);
      if (!isWindows) assert.equal(onDisk(pipe.path), false, 'the host removed its socket');
      await fsIdle();
      await assertNoLeaks(before);
    });

    test('second session: after the first ends, fresh createSender/createReceiver on the same NamedPipe work', async (t) => {
      const pipe = pipeFor(t, kind);
      t.after(() => pipe.destroy());
      await fsIdle();
      const before = await snapshot();
      let first: { sender: Sender; receiver: Receiver } | undefined;
      for (const message of ['first session', 'second session']) {
        const sender = pipe.createSender(optsFor(kind));
        const receiver = pipe.createReceiver(optsFor(kind));
        if (first !== undefined) {
          assert.notEqual(sender, first.sender, 'a fresh sender');
          assert.notEqual(receiver, first.receiver, 'a fresh receiver');
        }
        const closed = Promise.all([closeOf(sender), closeOf(receiver)]);
        await withTimeout(sender.connect(), SLOW, `${message}: sender.connect()`);
        await withTimeout(receiver.connect(), SLOW, `${message}: receiver.connect()`);
        const got = collecting(receiver);
        sender.end(message);
        assert.equal((await withTimeout(got, SLOW, `${message}: data and EOF`)).toString(), message);
        await withTimeout(closed, SLOW, `${message}: both 'close'`);
        if (!isWindows) assert.equal(onDisk(pipe.path), false, `${message}: the host removed its pipe`);
        first ??= { sender, receiver };
      }
      await fsIdle();
      await assertNoLeaks(before);
    });

    const aliases = kind === 'fifo' ? ([FIFOSender, FIFOReceiver] as const) : ([SocketSender, SocketReceiver] as const);
    test(`compat aliases: new ${aliases[0].name}(pipe) / new ${aliases[1].name}(pipe) work and are instanceof Sender/Receiver`, async (t) => {
      const [SenderAlias, ReceiverAlias] = aliases;
      const pipe = pipeFor(t, kind);
      await fsIdle();
      const before = await snapshot();
      const sender = new SenderAlias(pipe);
      const receiver = new ReceiverAlias(pipe);
      t.after(() => {
        sender.destroy();
        receiver.destroy();
      });
      assert.ok(sender instanceof Sender && sender instanceof SenderAlias);
      assert.ok(receiver instanceof Receiver && receiver instanceof ReceiverAlias);
      assert.equal(sender.getPipe(), pipe);
      assert.equal(receiver.getPipe(), pipe);
      const closed = Promise.all([closeOf(sender), closeOf(receiver)]);
      await withTimeout(sender.connect(), SLOW, 'sender.connect()');
      if (!isWindows) {
        const st = fs.lstatSync(pipe.path);
        assert.ok(kind === 'fifo' ? st.isFIFO() : st.isSocket(), `the alias uses the ${kind} transport`);
      }
      await withTimeout(receiver.connect(), SLOW, 'receiver.connect()');
      const got = collecting(receiver);
      sender.end('compat');
      assert.equal((await withTimeout(got, SLOW, 'data and EOF')).toString(), 'compat');
      await withTimeout(closed, SLOW, "both 'close'");
      if (!isWindows) assert.equal(onDisk(pipe.path), false, 'the host removed its pipe');
      await fsIdle();
      await assertNoLeaks(before);
    });
  });
}

// A sender hosting a Unix socket that has already written commits as soon as a receiver connects,
// and closing its listener removes the socket file, usually before the receiver in the other process sees its
// connection made. In a directory others can create entries in, such as /tmp, the receiver would then be refused
// (ERR_UNSAFE_PIPE) most of the time under load, were it not for the look at the path right after net.connect()
// returned, which proves it reached the socket it checked. 40 sessions in a row, each joined by a receiver in one
// child process.
// Still refused, rarely (likelier on a busy machine), when the child is held up between its connect(2) and that
// look long enough for the host to commit and remove the file. So this tolerates refusals of exactly that kind, and
// no other failure, as long as at least 36 of the 40 get their data.
test('Linux only, cross-process: 40 receivers in a child process each join a Unix socket whose sender has already written, in a sticky directory like /tmp: at least 36 get the data, and any other is refused only because the socket was gone right after its connect', { skip: process.platform !== 'linux' && "the look at the socket file right after the connect is made on Linux only: elsewhere such a join can still be refused" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'np-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const shared = path.join(dir, 'shared');
  fs.mkdirSync(shared);
  fs.chmodSync(shared, 0o1777);
  const index = JSON.stringify(path.join(__dirname, '../src/index'));
  // One child for all sessions: it reads socket paths from stdin, one per line, joins each, and prints what it got.
  const child = spawn(
    process.execPath,
    [
      '-e',
      `
      const { NamedPipe } = require(${index});
      const { createInterface } = require('node:readline');
      const lines = createInterface({ input: process.stdin });
      (async () => {
        for await (const p of lines) {
          let line;
          try {
            const receiver = await new NamedPipe(p).createReceiver({ transport: 'socket' }).connect();
            const chunks = [];
            receiver.on('data', (chunk) => chunks.push(chunk));
            await new Promise((resolve, reject) => {
              receiver.once('end', resolve);
              receiver.once('error', reject);
            });
            line = { data: Buffer.concat(chunks).toString() };
          } catch (err) {
            line = { code: err.code, message: err.message };
          }
          process.stdout.write(JSON.stringify(line) + '\\n');
        }
      })();
      `,
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  t.after(() => child.kill('SIGKILL'));
  const results: string[] = [];
  let waiting: (() => void) | undefined;
  let buffered = '';
  child.stdout.setEncoding('utf8').on('data', (d: string) => {
    buffered += d;
    for (let nl = buffered.indexOf('\n'); nl !== -1; nl = buffered.indexOf('\n')) {
      results.push(buffered.slice(0, nl));
      buffered = buffered.slice(nl + 1);
      waiting?.();
    }
  });
  const outcomes: unknown[] = [];
  for (let i = 0; i < 40; i++) {
    const pipe = new NamedPipe(path.join(shared, `s${i}.sock`));
    const sender = pipe.createSender({ transport: 'socket' });
    const errors: unknown[] = [];
    sender.on('error', (err) => errors.push(err));
    await withTimeout(sender.connect(), SLOW, `session ${i}: sender.connect()`);
    sender.end(`session ${i}`);
    const answered = new Promise<void>((resolve) => (waiting = resolve));
    child.stdin.write(pipe.path + '\n');
    await withTimeout(answered, SLOW, `session ${i}: the child's receiver`);
    const got = JSON.parse(results[i]) as { data?: string; code?: string; message?: string };
    if (got.data === `session ${i}` && errors.length === 0) outcomes.push('ok');
    // the receiver refused because the socket was gone right after its connect; the host's sender finishes (what
    // it wrote fitted in the connection's buffer) or fails EPIPE
    else if (
      got.code === 'ERR_UNSAFE_PIPE' &&
      got.message?.includes('the socket disappeared right after connecting') === true &&
      errors.every((err) => codeOf(err) === 'EPIPE')
    ) {
      outcomes.push('refused');
    } else outcomes.push({ session: i, got, errors: errors.map(String) });
    await withTimeout(pipe.destroy(), SLOW, `session ${i}: pipe.destroy()`);
  }
  child.stdin.end();
  assert.equal(outcomes.length, 40);
  assert.deepEqual(outcomes.filter((o) => o !== 'ok' && o !== 'refused'), [], 'no failure of another kind');
  const ok = outcomes.filter((o) => o === 'ok').length;
  if (ok < 40) t.diagnostic(`${40 - ok} of 40 refused because the socket was gone right after the connect`);
  assert.ok(ok >= 36, `only ${ok} of 40 sessions delivered their data`);
});

test('compat aliases force their transport: other options are kept, a conflicting transport → TypeError', (t) => {
  const pipe = new NamedPipe(isWindows ? '\\\\.\\pipe\\np-unused' : 'unused');
  const all = [
    [FIFOSender, 'fifo'],
    [FIFOReceiver, 'fifo'],
    [SocketSender, 'socket'],
    [SocketReceiver, 'socket'],
  ] as const;
  for (const [Alias, transport] of all) {
    const ok: (EndpointOptions | undefined)[] = [undefined, {}, { transport }, { highWaterMark: 1234 }];
    for (const opts of ok) {
      const ep = new Alias(pipe, opts);
      t.after(() => ep.destroy());
      if (opts?.highWaterMark !== undefined) {
        const hwm = ep instanceof Sender ? ep.writableHighWaterMark : (ep as Receiver).readableHighWaterMark;
        assert.equal(hwm, 1234, `${Alias.name}: other options reach the endpoint`);
      }
    }
    const other = transport === 'fifo' ? 'socket' : 'fifo';
    assert.throws(
      () => new Alias(pipe, { transport: other }),
      (err: unknown) => err instanceof TypeError && err.message.includes(Alias.name),
      `${Alias.name} with transport '${other}'`,
    );
    assert.throws(() => new Alias(pipe, 'opts' as unknown as EndpointOptions), TypeError, `${Alias.name}: invalid options`);
    assert.throws(() => new Alias(pipe, { openTimeout: -1 }), TypeError, `${Alias.name}: invalid options`);
  }
});

test('win32: the FIFO aliases reject ERR_UNSUPPORTED_PLATFORM on connect()', { skip: !isWindows && 'Windows only: everywhere else the FIFO aliases work' }, async () => {
  const pipe = new NamedPipe('\\\\.\\pipe\\np-no-fifo');
  await assert.rejects(new FIFOSender(pipe).connect(), isCode('ERR_UNSUPPORTED_PLATFORM'));
  await assert.rejects(new FIFOReceiver(pipe).connect(), isCode('ERR_UNSUPPORTED_PLATFORM'));
});
