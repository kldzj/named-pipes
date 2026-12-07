// The acceptance test: real ffmpeg, both directions, over the platform's default transport (a FIFO on Unix, a named pipe
// on Windows) and, on Unix, over a Unix-domain socket through ffmpeg's `unix:` protocol. Skipped, with the reason shown,
// when no ffmpeg is found ($FFMPEG, else `ffmpeg` on PATH).
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  spawn as spawnProcess,
  spawnSync,
  type ChildProcess,
  type ChildProcessByStdio,
  type SpawnOptions,
} from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
// the public API, as the package exports it
import {
  NamedPipe,
  NamedPipeError,
  createNamedPipe,
  type EndpointOptions,
  type Receiver,
  type Sender,
  type State,
} from '../src/index';
import {
  SLOW,
  assertNoLeaks,
  codeOf,
  collecting,
  ffmpegPath,
  fsIdle,
  inFifoOpen,
  isWindows,
  pipeFor,
  seesFifoOpen,
  snapshot,
  tmpDir,
  untilInFifoOpen,
  waitFor,
  withTimeout,
  type Kind,
} from './helpers';

/** The platform's default transport. */
const native: Kind = isWindows ? 'socket' : 'fifo';
const kinds: Kind[] = isWindows ? ['socket'] : ['fifo', 'socket'];

/** A hung ffmpeg is killed after this long, so the test fails instead of hanging the runner. */
const KILL_AFTER = 60_000;
/** Above KILL_AFTER (and above `yarn test`'s 30 s default), so a hung ffmpeg is reported as such. */
const TEST = { timeout: 90_000 };

/** One rgb24 frame of 64×48 pixels. */
const FRAME = 64 * 48 * 3;
/** ffmpeg input options for our frames. */
const RAWVIDEO = ['-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '64x48', '-r', '25'];
/** ffmpeg output: one line per packet with the md5 of its bytes, on stdout; frames stay rgb24 as sent. */
const FRAMEMD5 = ['-c:v', 'rawvideo', '-pix_fmt', 'rgb24', '-f', 'framemd5', '-'];
/** ffmpeg input and output options for 2 s of its test pattern as MPEG-TS; the output path follows. */
const TESTSRC = ['-f', 'lavfi', '-i', 'testsrc=size=64x48:rate=25', '-t', '2', '-f', 'mpegts'];
/** Global options for every ffmpeg run: no stdin, overwrite without asking, errors only. */
const QUIET = ['-nostdin', '-y', '-loglevel', 'error'];

interface FfmpegRun {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** Killed after KILL_AFTER. */
  hung: boolean;
  /** Why it could not be started (spawn's 'error': then there is no 'exit', only 'close'). */
  error?: NodeJS.ErrnoException;
}

type Ffmpeg = ChildProcessByStdio<null, Readable, Readable> & {
  /** Resolves on 'close': the exit status and all of ffmpeg's output are in. */
  readonly done: Promise<FfmpegRun>;
};

/**
 * `spawn()` for test `t`, with the harness every ffmpeg run gets: stdin ignored, stdout and stderr collected, killed after
 * KILL_AFTER, and killed and waited for when the test ends, so nothing is left running. If the test failed, what ffmpeg
 * wrote to stderr is added to its output.
 *
 * The recipes pass the stdio the README shows (`['ignore', 'ignore', 'inherit']`). The harness replaces it with pipes
 * that it reads (a documented substitution: the tests check ffmpeg's stdout and report its stderr). A pipe that is read
 * never stalls ffmpeg; one left unread would, once its buffer is full.
 */
function spawner(t: TestContext): Spawn {
  const runs: Ffmpeg[] = [];
  const spawn = (command: string, args: string[], options?: SpawnOptions): Ffmpeg => {
    const child = spawnProcess(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let hung = false;
    child.stdout.setEncoding('utf8').on('data', (s: string) => (stdout += s));
    child.stderr.setEncoding('utf8').on('data', (s: string) => (stderr += s));
    const timer = setTimeout(() => {
      hung = true;
      child.kill('SIGKILL');
    }, KILL_AFTER);
    let error: NodeJS.ErrnoException | undefined;
    // a spawn that fails (ENOENT) emits 'error', no 'exit', then 'close' once its stdio pipes are closed
    child.on('error', (err) => (error ??= err));
    const done = new Promise<FfmpegRun>((resolve) => {
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, stdout, stderr, hung, error });
      });
    });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await withTimeout(done, SLOW, 'ffmpeg to close').catch(() => {});
      // a test can fail before an assertion about this run reports it (a pipeline rejecting unexpectedly)
      if (!passed(t) && stderr.trim() !== '') t.diagnostic(`ffmpeg ${args.join(' ')}\n${stderr.trim()}`);
    });
    const run = Object.assign(child, { done });
    runs.push(run);
    return run;
  };
  return Object.assign(spawn, { runs });
}

/** spawner()'s `spawn()`; `runs` are the processes it started, oldest first. */
type Spawn = ((command: string, args: string[], options?: SpawnOptions) => Ffmpeg) & { readonly runs: readonly Ffmpeg[] };

/** The last process `spawn` started, once it has closed (exit status and output in): the one a recipe started. */
function lastRun(spawn: Spawn): Promise<FfmpegRun> {
  const ff = spawn.runs.at(-1);
  assert.ok(ff !== undefined, 'nothing was spawned');
  return ff.done;
}

/** Resolves with the error `p` rejects with; fails with `message` if it resolves. */
function rejection(p: Promise<unknown>, message: string): Promise<unknown> {
  return p.then(
    () => assert.fail(message),
    (err: unknown) => err,
  );
}

/** Whether the test has passed (`context.passed`: Node >= 21.7, not yet typed in @types/node 22). */
function passed(t: TestContext): boolean {
  return (t as TestContext & { readonly passed?: boolean }).passed === true;
}

/** How an ffmpeg run ended and what it said: the message of an assertion about it. */
function explain(run: FfmpegRun): string {
  const how = run.error !== undefined
    ? `did not start (${run.error.message})`
    : run.hung
      ? `was killed after ${KILL_AFTER / 1000} s`
      : run.signal !== null
        ? `was killed by ${run.signal}`
        : `exited ${run.code}`;
  return `ffmpeg ${how}; stderr: ${run.stderr.trim() || '(empty)'}`;
}

/**
 * For the tests that await only a pipeline, not ffmpeg's exit as the recipes do: ffmpeg not starting, or exiting before
 * a sender has finished, fails it (no wait). The `'exit'` part is the guard the Node → ffmpeg recipe keeps.
 */
function guardSenders(ff: Ffmpeg, ...senders: Sender[]): void {
  ff.once('error', (err) => {
    for (const sender of senders) sender.destroy(err);
  });
  ff.once('exit', (code, signal) => {
    for (const sender of senders) if (!sender.writableFinished) sender.destroy(new Error(`ffmpeg exited (${code ?? signal})`));
  });
}

/** For the tests that await only a pipeline: ffmpeg not starting, or failing, fails the receiver (no wait). */
function guardReceiver(ff: Ffmpeg, rx: Receiver): void {
  ff.once('error', (err) => rx.destroy(err));
  ff.once('exit', (code, signal) => {
    if (code !== 0) rx.destroy(new Error(`ffmpeg exited (${code ?? signal})`));
  });
}

/** A generator of `n` random 64×48 rgb24 frames; each one is also pushed onto `sent` as it is produced. */
function* rgbFrames(n: number, sent: Buffer[] = []): Generator<Buffer> {
  for (let i = 0; i < n; i++) {
    const frame = randomBytes(FRAME);
    sent.push(frame);
    yield frame;
  }
}

/** `data` in chunks of `size` bytes. */
function* chunks(data: Buffer, size: number): Generator<Buffer> {
  for (let i = 0; i < data.length; i += size) yield data.subarray(i, i + size);
}

function md5(b: Buffer): string {
  return createHash('md5').update(b).digest('hex');
}

function sha256(b: Buffer): string {
  return createHash('sha256').update(b).digest('hex');
}

interface Packet {
  stream: number;
  size: number;
  hash: string;
}

/** The packets of ffmpeg's framemd5 output (`stream, dts, pts, duration, size, hash`; `#` lines are headers). */
function framemd5(out: string): Packet[] {
  return out
    .split('\n')
    .filter((line) => line.trim() !== '' && !line.startsWith('#'))
    .map((line) => {
      const fields = line.split(',').map((f) => f.trim());
      return { stream: Number(fields[0]), size: Number(fields[4]), hash: fields[5] };
    });
}

/** Asserts that `got` is byte for byte `expected`. */
function assertSameBytes(got: Buffer, expected: Buffer, what: string): void {
  assert.ok(
    got.equals(expected),
    `${what}: ${got.length} bytes (sha256 ${sha256(got)}), expected ${expected.length} bytes (sha256 ${sha256(expected)})`,
  );
}

/**
 * Collects what must never happen in these tests: an unhandled rejection, a rejection handled too late, a warning.
 * Returns the assertion for the end of the test.
 */
function processWatch(t: TestContext): () => void {
  const seen: string[] = [];
  const onUnhandled = (reason: unknown): void => void seen.push(`unhandledRejection: ${String(reason)}`);
  const onHandledLate = (): void => void seen.push('rejectionHandled: a rejection was handled late');
  const onWarning = (warning: Error): void => void seen.push(`warning: ${warning.name}: ${warning.message}`);
  process.on('unhandledRejection', onUnhandled);
  process.on('rejectionHandled', onHandledLate);
  process.on('warning', onWarning);
  t.after(() => {
    process.off('unhandledRejection', onUnhandled);
    process.off('rejectionHandled', onHandledLate);
    process.off('warning', onWarning);
  });
  return () => assert.deepEqual(seen, [], 'no unhandled rejection, late-handled rejection or warning');
}

/**
 * What a recipe had cleaned up on its own by the time its `finally` called `pipe.destroy()`. For every
 * `NamedPipe#destroy()` call during test `t`, records (before the call runs) `state()`, the state of the recipe's
 * endpoint, and whether the pipe was still there.
 */
function cleanupWatch(t: TestContext, state: () => State): AtCleanup[] {
  const seen: AtCleanup[] = [];
  const destroy = NamedPipe.prototype.destroy;
  t.mock.method(NamedPipe.prototype, 'destroy', function (this: NamedPipe) {
    seen.push({ state: state(), exists: this.exists() });
    return destroy.call(this);
  });
  return seen;
}

/** What a recipe's endpoint and pipe looked like when the recipe's `finally` called `pipe.destroy()`. */
interface AtCleanup {
  state: State;
  exists: boolean;
}

/** Asserts that the recipe's endpoint had closed, and (Unix) removed its pipe, before the recipe's own cleanup ran. */
function assertCleanedUpOnItsOwn(seen: AtCleanup | undefined, role: 'sender' | 'receiver'): void {
  assert.ok(seen !== undefined, "the recipe's finally ran");
  assert.equal(seen.state, 'closed', `the ${role} had closed on its own when the recipe's finally ran`);
  if (!isWindows) assert.equal(seen.exists, false, `the ${role} had removed the pipe it created when the recipe's finally ran`);
}

// README recipe — keep in sync: the helper both recipes use. ffmpeg's exit code, not the end of the stream, tells
// success from a crash.
const exitOk = (child: ChildProcess) =>
  new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited (${code ?? signal})`))));
  });

const found = ffmpegPath();

describe('ffmpeg end to end', { skip: found === undefined ? 'ffmpeg not found (set FFMPEG)' : false }, () => {
  const ffmpeg = found as string;

  /** ffprobe next to ffmpeg (on PATH, if ffmpeg is), or undefined if it is not there. */
  function ffprobe(): string | undefined {
    const probe = path.join(path.dirname(ffmpeg), 'ffprobe' + path.extname(ffmpeg));
    return spawnSync(probe, ['-version'], { stdio: 'ignore' }).status === 0 ? probe : undefined;
  }

  /** The number of video frames ffprobe decodes from `file`. */
  function countFrames(probe: string, file: string): number {
    const r = spawnSync(
      probe,
      ['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=nb_read_frames', '-of', 'default=noprint_wrappers=1:nokey=1', file],
      { encoding: 'utf8', timeout: KILL_AFTER },
    );
    assert.equal(r.status, 0, `ffprobe failed: ${r.stderr}`);
    return Number(r.stdout.trim());
  }

  /** What the TESTSRC command writes into a regular file: the bytes a pipe must deliver. */
  async function reference(spawn: Spawn, dir: string): Promise<Buffer> {
    const file = path.join(dir, 'reference.ts');
    const run = await spawn(ffmpeg, [...QUIET, ...TESTSRC, file]).done;
    assert.equal(run.code, 0, `the reference run: ${explain(run)}`);
    const bytes = fs.readFileSync(file);
    assert.ok(bytes.length > 0, 'the reference run wrote nothing');
    return bytes;
  }

  for (const kind of kinds) {
    /** Endpoint options: none for the default transport (exactly as the README calls it), else the transport. */
    const via: EndpointOptions | undefined = kind === native ? undefined : { transport: kind };
    /** What ffmpeg is given for a pipe: a Unix socket through its `unix:` protocol; a FIFO or Windows pipe as a file. */
    const url = (p: string): string => (kind === 'socket' && !isWindows ? `unix:${p}` : p);
    const label = kind === 'fifo' ? 'a FIFO' : isWindows ? 'a named pipe' : "a Unix socket (ffmpeg's unix: protocol)";

    /** What the recipe helpers below expose while and after they run. */
    interface RecipeRun {
      pipe: NamedPipe;
      /** The recipe from its `try` on: it settles once its `finally` has run. */
      outcome: Promise<void>;
      /** ffmpeg, as the harness started it; undefined if `spawn()` threw. */
      ff?: Ffmpeg;
      /** Test only: the endpoint's state and whether the pipe was there when the `finally` began. */
      atCleanup?: AtCleanup;
    }

    /** The ffmpeg a recipe helper started (asserting that `spawn()` did not throw). */
    function started(run: RecipeRun): Ffmpeg {
      assert.ok(run.ff !== undefined, 'spawn() threw');
      return run.ff;
    }

    /**
     * The recipe 'Node → ffmpeg' below, line for line (keep in sync), with the ffmpeg binary, its arguments and the
     * frames as parameters: what the recipe does when ffmpeg fails. The one added line (marked "test only") records
     * the endpoint's state, and whether its pipe was still there, when the recipe's `finally` began.
     */
    async function toFfmpeg(t: TestContext, spawn: Spawn, bin: string, args: (input: string) => string[], frames: Iterable<Buffer> | AsyncIterable<Buffer>) {
      const pipe = createNamedPipe();
      t.after(() => pipe.destroy()); // the test may fail before the recipe settles
      const sender = await pipe.createSender(via).connect();
      const run: RecipeRun & { sender: Sender } = { pipe, sender, outcome: Promise.resolve() };
      run.outcome = (async () => {
        try {
          const ff = (run.ff = spawn(bin, args(url(pipe.path)), { stdio: ['ignore', 'ignore', 'inherit'] }));
          ff.once('exit', (code, signal) => { if (!sender.writableFinished) sender.destroy(new Error(`ffmpeg exited (${code ?? signal})`)); });
          await Promise.all([pipeline(frames, sender), exitOk(ff)]);
        } finally {
          run.atCleanup = { state: sender.state, exists: pipe.exists() }; // test only
          await pipe.destroy();
        }
      })();
      run.outcome.catch(() => {}); // the test awaits it; handled now, so a test that fails first leaves no unhandled rejection
      return run;
    }

    /**
     * The recipe 'ffmpeg → Node' below, line for line (keep in sync), with the ffmpeg binary and its arguments as
     * parameters, as toFfmpeg(). `flow` is the pipeline alone (what the recipe awaited before it checked the exit code).
     */
    async function fromFfmpeg(t: TestContext, spawn: Spawn, bin: string, args: (output: string) => string[], out: string) {
      const pipe = createNamedPipe();
      t.after(() => pipe.destroy()); // the test may fail before the recipe settles
      const rx = await pipe.createReceiver({ create: true, ...via }).connect();
      const run: RecipeRun & { rx: Receiver; flow?: Promise<void> } = { pipe, rx, outcome: Promise.resolve() };
      run.outcome = (async () => {
        try {
          const ff = (run.ff = spawn(bin, args(url(pipe.path)), { stdio: ['ignore', 'ignore', 'inherit'] }));
          await Promise.all([(run.flow = pipeline(rx, fs.createWriteStream(out))), exitOk(ff)]);
        } finally {
          run.atCleanup = { state: rx.state, exists: pipe.exists() }; // test only
          await pipe.destroy();
        }
      })();
      run.outcome.catch(() => {}); // as in toFfmpeg()
      return run;
    }

    describe(`over ${label}`, () => {
      test('recipe: Node → ffmpeg', TEST, async (t) => {
        const spawn = spawner(t);
        const calm = processWatch(t);
        const dir = tmpDir(t);
        const frames = rgbFrames(50);
        const atCleanup = cleanupWatch(t, () => sender.state);
        await fsIdle();
        const before = await snapshot();

        // README recipe — keep in sync. The README shows the default transport: there `via` is undefined and `url()`
        // returns the path unchanged; over a Unix socket they are `{ transport: 'socket' }` and `unix:<path>`.
        const pipe = createNamedPipe();
        const sender = await pipe.createSender(via).connect();            // creates the FIFO / pipe server
        try {
          const ff = spawn(ffmpeg, ['-nostdin', '-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '64x48', '-r', '25',
                                    '-i', url(pipe.path), path.join(dir, 'out.mp4')], { stdio: ['ignore', 'ignore', 'inherit'] });
          // ffmpeg can exit 0 without reading everything, or without opening the pipe: fail the sender instead of waiting
          ff.once('exit', (code, signal) => { if (!sender.writableFinished) sender.destroy(new Error(`ffmpeg exited (${code ?? signal})`)); });
          await Promise.all([pipeline(frames, sender), exitOk(ff)]);     // EOF → ffmpeg finalises; its exit code decides
        } finally {
          await pipe.destroy();                                          // also when ffmpeg fails to start: nothing is left behind
        }
        // end of the README recipe

        const run = await lastRun(spawn);
        assert.equal(run.code, 0, explain(run));
        assert.equal(atCleanup.length, 1, "the recipe's finally called pipe.destroy() once");
        assertCleanedUpOnItsOwn(atCleanup[0], 'sender');
        const out = path.join(dir, 'out.mp4');
        assert.ok(fs.statSync(out).size > 0, 'out.mp4 is empty');
        const probe = ffprobe();
        if (probe === undefined) t.diagnostic('no ffprobe next to ffmpeg: the frame count of out.mp4 is not checked');
        else assert.equal(countFrames(probe, out), 50, 'frames in out.mp4');
        await fsIdle();
        await assertNoLeaks(before);
        calm();
      });

      test('recipe: ffmpeg → Node', TEST, async (t) => {
        const spawn = spawner(t);
        const calm = processWatch(t);
        const dir = tmpDir(t);
        const expected = await reference(spawn, dir);
        const atCleanup = cleanupWatch(t, () => rx.state);
        await fsIdle();
        const before = await snapshot();

        // README recipe — keep in sync (`via` and `url()` as in the recipe above)
        const pipe = createNamedPipe();
        const rx = await pipe.createReceiver({ create: true, ...via }).connect(); // creates the FIFO / pipe server
        try {
          const ff = spawn(ffmpeg, ['-nostdin', '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x48:rate=25', '-t', '2',
                                    '-f', 'mpegts', url(pipe.path)], { stdio: ['ignore', 'ignore', 'inherit'] });
          await Promise.all([pipeline(rx, fs.createWriteStream(path.join(dir, 'out.ts'))), exitOk(ff)]);
        } finally {
          await pipe.destroy();                                          // also when ffmpeg fails to start: nothing is left behind
        }
        // end of the README recipe

        const run = await lastRun(spawn);
        assert.equal(run.code, 0, explain(run));
        assert.equal(atCleanup.length, 1, "the recipe's finally called pipe.destroy() once");
        assertCleanedUpOnItsOwn(atCleanup[0], 'receiver');
        assertSameBytes(fs.readFileSync(path.join(dir, 'out.ts')), expected, 'out.ts');
        await fsIdle();
        await assertNoLeaks(before);
        calm();
      });

      test('recipe: Node → ffmpeg, ffmpeg killed (SIGKILL) mid-stream → the recipe rejects, with EPIPE or the exit, whichever comes first', TEST, async (t) => {
        const spawn = spawner(t);
        const calm = processWatch(t);
        await fsIdle();
        const before = await snapshot();
        let produced = 0;
        const endless = (function* (): Generator<Buffer> {
          for (;;) {
            produced++;
            yield randomBytes(FRAME);
          }
        })();
        const run = await toFfmpeg(t, spawn, ffmpeg, (input) => [...QUIET, ...RAWVIDEO, '-i', input, ...FRAMEMD5], endless);
        // well past what the pipe and the streams buffer: ffmpeg is reading
        await waitFor('ffmpeg to read some frames', () => produced >= 100);
        started(run).kill('SIGKILL');
        const failure = await withTimeout(rejection(run.outcome, 'the recipe resolved, though ffmpeg was killed'), SLOW, 'the recipe to settle');
        const ffRun = await started(run).done;
        assert.equal(ffRun.signal, 'SIGKILL', explain(ffRun));
        const epipe = failure instanceof NamedPipeError && failure.code === 'EPIPE';
        const exited = failure instanceof Error && failure.message === `ffmpeg exited (${ffRun.code ?? ffRun.signal})`;
        assert.ok(epipe || exited, `expected EPIPE or "ffmpeg exited (SIGKILL)", the recipe rejected with ${String(failure)}`);
        assertCleanedUpOnItsOwn(run.atCleanup, 'sender');
        await fsIdle();
        await assertNoLeaks(before);
        calm();
      });

      test('recipe: ffmpeg → Node, ffmpeg killed (SIGKILL) after the first chunk → the recipe rejects naming the signal', TEST, async (t) => {
        const spawn = spawner(t);
        const calm = processWatch(t);
        const dir = tmpDir(t);
        await fsIdle();
        const before = await snapshot();
        const out = path.join(dir, 'out.ts');
        // -re: the test pattern in real time, so ffmpeg is still writing when it is killed
        const args = (output: string) => [...QUIET, '-re', '-f', 'lavfi', '-i', 'testsrc=size=64x48:rate=25', '-t', '10', '-f', 'mpegts', output];
        const run = await fromFfmpeg(t, spawn, ffmpeg, args, out);
        const ff = started(run);
        run.rx.once('data', () => ff.kill('SIGKILL'));
        assert.ok(run.flow !== undefined);
        const pipelineAlone = run.flow.then(
          () => 'resolved: the EOF looked like a normal end',
          (err: unknown) => `rejected (${String(err)})`,
        );
        const failure = await withTimeout(rejection(run.outcome, 'the recipe resolved, though ffmpeg was killed'), SLOW, 'the recipe to settle');
        const ffRun = await ff.done;
        assert.equal(ffRun.signal, 'SIGKILL', explain(ffRun));
        assert.ok(failure instanceof Error, `the recipe rejected with ${String(failure)}`);
        assert.equal(failure.message, `ffmpeg exited (${ffRun.code ?? ffRun.signal})`, 'the rejection names the signal');
        t.diagnostic(`without exitOk: the pipeline alone ${await pipelineAlone}, with ${fs.statSync(out).size} bytes`);
        assert.equal(run.rx.state, 'closed', 'the receiver is closed');
        if (!isWindows) assert.equal(run.pipe.exists(), false, "the receiver's pipe is removed");
        await fsIdle();
        await assertNoLeaks(before);
        calm();
      });

      test('recipe with an ffmpeg that does not exist (spawn fails ENOENT), both directions → the recipe rejects ENOENT within 5 s; nothing is left behind', TEST, async (t) => {
        const spawn = spawner(t);
        const calm = processWatch(t);
        const dir = tmpDir(t);
        const missing = path.join(dir, 'no-such-ffmpeg');
        await fsIdle();
        const before = await snapshot();

        const send = await toFfmpeg(t, spawn, missing, (input) => [...QUIET, ...RAWVIDEO, '-i', input, ...FRAMEMD5], rgbFrames(50));
        const sendFailure = await withTimeout(rejection(send.outcome, 'Node → ffmpeg: the recipe resolved'), 5_000, 'Node → ffmpeg: the recipe to reject');
        assert.equal(codeOf(sendFailure), 'ENOENT', `Node → ffmpeg: rejected with ${String(sendFailure)}`);
        assert.equal(codeOf((await started(send).done).error), 'ENOENT');
        assert.equal(send.sender.state, 'closed', 'Node → ffmpeg: the sender is closed');
        if (!isWindows) assert.equal(send.pipe.exists(), false, "Node → ffmpeg: the sender's pipe is removed");

        const receive = await fromFfmpeg(t, spawn, missing, (output) => [...QUIET, ...TESTSRC, output], path.join(dir, 'out.ts'));
        const receiveFailure = await withTimeout(rejection(receive.outcome, 'ffmpeg → Node: the recipe resolved'), 5_000, 'ffmpeg → Node: the recipe to reject');
        assert.equal(codeOf(receiveFailure), 'ENOENT', `ffmpeg → Node: rejected with ${String(receiveFailure)}`);
        assert.equal(codeOf((await started(receive).done).error), 'ENOENT');
        assert.equal(receive.rx.state, 'closed', 'ffmpeg → Node: the receiver is closed');
        if (!isWindows) assert.equal(receive.pipe.exists(), false, "ffmpeg → Node: the receiver's pipe is removed");

        await fsIdle();
        await assertNoLeaks(before);
        calm();
      });

      // spawn() throws (instead of emitting 'error') for an invalid argument, such as an unset binary path, and
      // for most failures to start other than ENOENT/EACCES, such as ENOTDIR. Without the recipe's try/finally, the
      // hosted pipe would then stay up, waiting for a peer, and keep the process alive.
      test("recipe with a spawn() that throws (an unset binary path; Unix: a path through a regular file), both directions → the recipe rejects with spawn()'s error; its finally closes the endpoint and removes the pipe", TEST, async (t) => {
        const spawn = spawner(t);
        const calm = processWatch(t);
        const dir = tmpDir(t);
        const file = path.join(dir, 'not-a-directory');
        fs.writeFileSync(file, '');
        const cases: Array<[bin: string, code: string]> = [[undefined as unknown as string, 'ERR_INVALID_ARG_TYPE']];
        if (!isWindows) cases.push([path.join(file, 'ffmpeg'), 'ENOTDIR']);
        await fsIdle();
        const before = await snapshot();

        for (const [bin, code] of cases) {
          const send = await toFfmpeg(t, spawn, bin, (input) => [...QUIET, ...RAWVIDEO, '-i', input, ...FRAMEMD5], rgbFrames(50));
          const sendFailure = await withTimeout(rejection(send.outcome, 'Node → ffmpeg: the recipe resolved'), 5_000, 'Node → ffmpeg: the recipe to reject');
          assert.equal(send.ff, undefined, 'Node → ffmpeg: spawn() threw');
          assert.equal(codeOf(sendFailure), code, `Node → ffmpeg: rejected with ${String(sendFailure)}`);
          assert.ok(send.atCleanup !== undefined && send.atCleanup.state !== 'closed', 'Node → ffmpeg: spawn() threw before the exit guard was attached; the finally cleaned up');
          assert.equal(send.sender.state, 'closed', 'Node → ffmpeg: the sender is closed');
          if (!isWindows) assert.equal(send.pipe.exists(), false, "Node → ffmpeg: the sender's pipe is removed");

          const receive = await fromFfmpeg(t, spawn, bin, (output) => [...QUIET, ...TESTSRC, output], path.join(dir, 'out.ts'));
          const receiveFailure = await withTimeout(rejection(receive.outcome, 'ffmpeg → Node: the recipe resolved'), 5_000, 'ffmpeg → Node: the recipe to reject');
          assert.equal(receive.ff, undefined, 'ffmpeg → Node: spawn() threw');
          assert.equal(codeOf(receiveFailure), code, `ffmpeg → Node: rejected with ${String(receiveFailure)}`);
          assert.ok(receive.atCleanup !== undefined && receive.atCleanup.state !== 'closed', 'ffmpeg → Node: the endpoint was still open; the finally cleaned up');
          assert.equal(receive.rx.state, 'closed', 'ffmpeg → Node: the receiver is closed');
          if (!isWindows) assert.equal(receive.pipe.exists(), false, "ffmpeg → Node: the receiver's pipe is removed");
        }
        assert.equal(spawn.runs.length, 0, 'nothing was started');

        await fsIdle();
        await assertNoLeaks(before);
        calm();
      });

      test('Node → ffmpeg: 50 rawvideo frames (rgb24 64x48) → ffmpeg -f framemd5 - prints 50 frame md5s equal to md5 of each frame we sent', TEST, async (t) => {
        const spawn = spawner(t);
        const calm = processWatch(t);
        const pipe = pipeFor(t, kind);
        await fsIdle();
        const before = await snapshot();
        const sender = await withTimeout(pipe.createSender(via).connect(), SLOW, 'connect()');
        const ff = spawn(ffmpeg, [...QUIET, ...RAWVIDEO, '-i', url(pipe.path), ...FRAMEMD5]);
        guardSenders(ff, sender);
        const sent: Buffer[] = [];
        await pipeline(rgbFrames(50, sent), sender);
        const run = await ff.done;
        assert.equal(run.code, 0, explain(run));
        const packets = framemd5(run.stdout);
        assert.deepEqual(packets.map((p) => p.hash), sent.map(md5), `every frame arrived intact and in order; ${explain(run)}`);
        assert.ok(packets.every((p) => p.stream === 0 && p.size === FRAME), 'one rgb24 64x48 video frame per packet');
        await withTimeout(pipe.destroy(), SLOW, 'pipe.destroy()');
        if (!isWindows) assert.equal(pipe.exists(), false, 'the sender removed its pipe');
        await fsIdle();
        await assertNoLeaks(before);
        calm();
      });

      test('ffmpeg → Node: testsrc 2 s mpegts through the pipe equals the same command written to a regular file (byte equality)', TEST, async (t) => {
        const spawn = spawner(t);
        const calm = processWatch(t);
        const expected = await reference(spawn, tmpDir(t));
        const pipe = pipeFor(t, kind);
        await fsIdle();
        const before = await snapshot();
        const rx = await withTimeout(pipe.createReceiver({ create: true, ...via }).connect(), SLOW, 'connect()');
        const got = collecting(rx);
        const ff = spawn(ffmpeg, [...QUIET, ...TESTSRC, url(pipe.path)]);
        guardReceiver(ff, rx);
        const bytes = await got;
        const run = await ff.done;
        assert.equal(run.code, 0, explain(run));
        assertSameBytes(bytes, expected, 'what came through the pipe');
        await withTimeout(pipe.destroy(), SLOW, 'pipe.destroy()');
        if (!isWindows) assert.equal(pipe.exists(), false, 'the receiver removed the pipe it created');
        await fsIdle();
        await assertNoLeaks(before);
        calm();
      });

      test('ffmpeg quitting early (-frames:v 5) while Node writes 500 frames → pipeline rejects with code EPIPE', TEST, async (t) => {
        const spawn = spawner(t);
        const calm = processWatch(t);
        const pipe = pipeFor(t, kind);
        await fsIdle();
        const before = await snapshot();
        const sender = await withTimeout(pipe.createSender(via).connect(), SLOW, 'connect()');
        const ff = spawn(ffmpeg, [...QUIET, ...RAWVIDEO, '-i', url(pipe.path), '-frames:v', '5', ...FRAMEMD5]);
        // The sender must notice by itself that ffmpeg left the pipe: this guard only stops one that never does.
        let guard: NodeJS.Timeout | undefined;
        ff.once('error', (err) => sender.destroy(err));
        ff.once('exit', () => {
          guard = setTimeout(() => sender.destroy(new Error('the sender had not failed 5 s after ffmpeg exited')), 5_000);
        });
        const sent: Buffer[] = [];
        const failure = await pipeline(rgbFrames(500, sent), sender).then(
          () => assert.fail('the pipeline resolved, but ffmpeg read only 5 of 500 frames'),
          (err: unknown) => err,
        );
        const run = await ff.done;
        clearTimeout(guard);
        // EPIPE: the sender fails as soon as ffmpeg has left the pipe, with or without a guard on its exit
        assert.ok(
          failure instanceof NamedPipeError && failure.code === 'EPIPE',
          `expected EPIPE, the pipeline rejected with ${String(failure)}; ${explain(run)}`,
        );
        assert.equal(run.code, 0, explain(run));
        assert.deepEqual(framemd5(run.stdout).map((p) => p.hash), sent.slice(0, 5).map(md5), 'ffmpeg got the first 5 frames intact');
        assert.ok(sent.length < 500, 'the source was stopped');
        assert.equal(sender.state, 'closed');
        await withTimeout(pipe.destroy(), SLOW, 'pipe.destroy()');
        if (!isWindows) assert.equal(pipe.exists(), false, 'the sender removed its pipe');
        await fsIdle();
        await assertNoLeaks(before);
        calm();
      });

      test("recipe with ffmpeg failing before it opens the pipe (invalid option), both directions → the recipe rejects within 5 s with ffmpeg's exit code; nothing is left behind", TEST, async (t) => {
        const spawn = spawner(t);
        const calm = processWatch(t);
        const dir = tmpDir(t);
        await fsIdle();
        const before = await snapshot();

        /** Awaits a recipe that must reject within 5 s with exitOk's error for ffmpeg's exit code, for this reason. */
        async function failsWithExitCode(direction: string, run: RecipeRun): Promise<void> {
          const failure = await withTimeout(rejection(run.outcome, `${direction}: the recipe resolved`), 5_000, `${direction}: the recipe to reject`);
          const ffRun = await started(run).done;
          assert.notEqual(ffRun.code, 0, `${direction}: ${explain(ffRun)}`);
          assert.match(ffRun.stderr, /definitely-not-an-option/, `${direction}: ffmpeg failed for another reason; ${explain(ffRun)}`);
          assert.ok(failure instanceof Error, `${direction}: rejected with ${String(failure)}`);
          assert.equal(failure.message, `ffmpeg exited (${ffRun.code})`, `${direction}: the rejection names the exit code`);
        }

        const send = await toFfmpeg(t, spawn, ffmpeg, (input) => [...QUIET, '-definitely-not-an-option', ...RAWVIDEO, '-i', input, ...FRAMEMD5], rgbFrames(50));
        await failsWithExitCode('Node → ffmpeg', send);
        assert.equal(send.sender.state, 'closed', 'Node → ffmpeg: the sender is closed');
        if (!isWindows) assert.equal(send.pipe.exists(), false, "Node → ffmpeg: the sender's pipe is removed");

        const receive = await fromFfmpeg(t, spawn, ffmpeg, (output) => [...QUIET, '-definitely-not-an-option', ...TESTSRC, output], path.join(dir, 'out.ts'));
        await failsWithExitCode('ffmpeg → Node', receive);
        assert.equal(receive.rx.state, 'closed', 'ffmpeg → Node: the receiver is closed');
        if (!isWindows) assert.equal(receive.pipe.exists(), false, "ffmpeg → Node: the receiver's pipe is removed");

        await fsIdle();
        await assertNoLeaks(before);
        calm();
      });

      // The recipe's exit guard: an ffmpeg that exits 0 without opening the pipe resolves exitOk(ff), so without
      // the guard the sender would wait for a reader forever and the recipe would never settle.
      test('recipe: Node → ffmpeg with an ffmpeg that exits 0 without opening the pipe (-version) → the exit guard makes the recipe reject "ffmpeg exited (0)" within 5 s; nothing is left behind', TEST, async (t) => {
        const spawn = spawner(t);
        const calm = processWatch(t);
        await fsIdle();
        const before = await snapshot();
        const run = await toFfmpeg(t, spawn, ffmpeg, () => ['-version'], rgbFrames(50));
        const failure = await withTimeout(rejection(run.outcome, 'the recipe resolved, though ffmpeg read nothing'), 5_000, 'the recipe to reject');
        const ffRun = await started(run).done;
        assert.equal(ffRun.code, 0, explain(ffRun));
        assert.ok(failure instanceof Error, `the recipe rejected with ${String(failure)}`);
        assert.equal(failure.message, 'ffmpeg exited (0)', "the exit guard's error");
        assertCleanedUpOnItsOwn(run.atCleanup, 'sender');
        await fsIdle();
        await assertNoLeaks(before);
        calm();
      });

      // ffmpeg opens its input FIFO with a blocking open() and sleeps there until a writer opens it; the sender
      // notices it only at its next poll (every 50 ms by then). A source that fails in that window destroys the sender,
      // which removes the FIFO: unopened, it would leave ffmpeg asleep in open() for good, and the Node process with it.
      test('recipe: Node → ffmpeg, the frame source fails while ffmpeg is blocked opening the FIFO → the recipe rejects with that error; ffmpeg is released and exits on its own within 5 s', {
        ...TEST,
        skip: kind !== 'fifo' ? 'FIFOs only: ffmpeg does not block opening a socket or a Windows pipe' : !seesFifoOpen && 'needs /proc/<pid>/wchan (Linux) to see ffmpeg blocked in open()',
      }, async (t) => {
        const spawn = spawner(t);
        const calm = processWatch(t);
        await fsIdle();
        const before = await snapshot();
        let inOpen = false;
        async function* failing(): AsyncGenerator<Buffer> {
          inOpen = await untilInFifoOpen(spawn.runs.at(-1)?.pid, SLOW);
          throw new Error('the frame source failed');
        }
        const run = await toFfmpeg(t, spawn, ffmpeg, (input) => [...QUIET, ...RAWVIDEO, '-i', input, ...FRAMEMD5], failing());
        const failure = await withTimeout(rejection(run.outcome, 'the recipe resolved'), SLOW, 'the recipe to reject');
        assert.ok(inOpen, 'ffmpeg was seen blocked in open() on the FIFO');
        assert.ok(failure instanceof Error && failure.message === 'the frame source failed', `the recipe rejected with ${String(failure)}`);
        const ff = started(run);
        const ffRun = await withTimeout(ff.done, 5_000, 'ffmpeg to exit').catch((err: unknown) => {
          assert.fail(`${String(err)}${inFifoOpen(ff.pid) ? ': ffmpeg is blocked in open() on the removed FIFO' : ''}`);
        });
        assert.equal(ffRun.signal, null, `ffmpeg exited on its own; ${explain(ffRun)}`);
        assertCleanedUpOnItsOwn(run.atCleanup, 'sender');
        await fsIdle();
        await assertNoLeaks(before);
        calm();
      });

      test('two inputs: video and audio senders on separate pipes, ffmpeg (-f framemd5 -) exits 0', TEST, async (t) => {
        const spawn = spawner(t);
        const calm = processWatch(t);
        const videoPipe = pipeFor(t, kind, 'video');
        const audioPipe = pipeFor(t, kind, 'audio');
        await fsIdle();
        const before = await snapshot();
        const video = await withTimeout(videoPipe.createSender(via).connect(), SLOW, 'video connect()');
        const audio = await withTimeout(audioPipe.createSender(via).connect(), SLOW, 'audio connect()');
        // ffmpeg opens and reads its inputs one after the other: each sender buffers until its own reader attaches
        const ff = spawn(ffmpeg, [
          ...QUIET,
          ...RAWVIDEO, '-i', url(videoPipe.path),
          '-f', 's16le', '-ar', '8000', '-ac', '1', '-i', url(audioPipe.path),
          '-c:a', 'pcm_s16le', ...FRAMEMD5,
        ]);
        guardSenders(ff, video, audio);
        const frames: Buffer[] = [];
        const samples = randomBytes(8000 * 2); // 1 s of s16le mono at 8000 Hz
        await Promise.all([pipeline(rgbFrames(25, frames), video), pipeline(chunks(samples, 1600), audio)]);
        const run = await ff.done;
        assert.equal(run.code, 0, explain(run));
        const packets = framemd5(run.stdout);
        const videoPackets = packets.filter((p) => p.stream === 0);
        const audioPackets = packets.filter((p) => p.stream === 1);
        assert.equal(videoPackets.length + audioPackets.length, packets.length, 'two streams');
        assert.deepEqual(videoPackets.map((p) => p.hash), frames.map(md5), '25 video frames, each intact');
        assert.ok(audioPackets.length > 0, 'audio packets');
        // the audio packets are consecutive slices of what was sent, whatever size ffmpeg cuts them
        let offset = 0;
        const expectedAudio = audioPackets.map((p) => {
          const slice = samples.subarray(offset, offset + p.size);
          offset += p.size;
          return md5(slice);
        });
        assert.deepEqual(audioPackets.map((p) => p.hash), expectedAudio, 'the audio, intact');
        assert.equal(offset, samples.length, 'all of the audio');
        await withTimeout(Promise.all([videoPipe.destroy(), audioPipe.destroy()]), SLOW, 'pipe.destroy()');
        if (!isWindows) assert.ok(!videoPipe.exists() && !audioPipe.exists(), 'the senders removed their pipes');
        await fsIdle();
        await assertNoLeaks(before);
        calm();
      });

      test('receiver created first with create:true, ffmpeg spawned 500 ms later → identical bytes', TEST, async (t) => {
        const spawn = spawner(t);
        const calm = processWatch(t);
        const expected = await reference(spawn, tmpDir(t));
        const pipe = pipeFor(t, kind);
        await fsIdle();
        const before = await snapshot();
        const rx = await withTimeout(pipe.createReceiver({ create: true, ...via }).connect(), SLOW, 'connect()');
        const got = collecting(rx);
        await sleep(500);
        assert.equal(rx.state, 'waiting', 'no writer yet');
        const ff = spawn(ffmpeg, [...QUIET, ...TESTSRC, url(pipe.path)]);
        guardReceiver(ff, rx);
        const bytes = await got;
        const run = await ff.done;
        assert.equal(run.code, 0, explain(run));
        assertSameBytes(bytes, expected, 'what came through the pipe');
        await withTimeout(pipe.destroy(), SLOW, 'pipe.destroy()');
        if (!isWindows) assert.equal(pipe.exists(), false, 'the receiver removed the pipe it created');
        await fsIdle();
        await assertNoLeaks(before);
        calm();
      });
    });
  }
});
