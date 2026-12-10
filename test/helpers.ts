import type { TestContext } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
// The real module object (not an import-star copy): the code under test reads its methods live, so mocks on it work.
import fsModule = require('node:fs');
import * as os from 'node:os';
import * as path from 'node:path';
import * as assert from 'node:assert/strict';
import { finished, type Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { lingered } from '../src/cleanup';
import { NamedPipeError } from '../src/errors';
import { NamedPipe } from '../src/pipe';

export const isWindows = process.platform === 'win32';
/** Skip reason for FIFO tests (false where they run). */
export const noFifos = isWindows && 'Windows has no FIFOs';
/** Skip reason for Windows-only tests. */
export const windowsOnly = !isWindows && 'Windows named pipes only';

/** Timeout for things that should take milliseconds: generous, the machine running the suite may be heavily loaded. */
export const SLOW = 10_000;
export const KiB = 1024;
export const MiB = 1024 * KiB;

/** The transports an endpoint suite runs over. */
export type Kind = 'fifo' | 'socket';

/** An `assert.rejects`/`assert.throws` validator: a NamedPipeError with `code`. */
export function isCode(code: string) {
  return (e: unknown): boolean => {
    assert.ok(e instanceof NamedPipeError, `expected a NamedPipeError, got ${String(e)}`);
    assert.equal(e.code, code);
    return true;
  };
}

/** A NamedPipe (mode 0o600) for `kind` in a private temp dir (a unique `\\.\pipe\` name for sockets on Windows). */
export function pipeFor(t: TestContext, kind: Kind, name = 'p'): NamedPipe {
  const dir = tmpDir(t);
  return new NamedPipe(kind === 'socket' ? socketPath(dir, name) : path.join(dir, name), 0o600);
}

/** collect(), already marked handled: a test that fails before awaiting it must not leave an unhandled rejection. */
export function collecting(r: Readable): Promise<Buffer> {
  const p = collect(r);
  p.catch(() => {});
  return p;
}

/** Resolves on the stream's 'close' (events.once would reject on an 'error' first, which these tests expect). */
export function closeOf(s: EventEmitter): Promise<void> {
  return new Promise((resolve) => s.once('close', () => resolve()));
}

/**
 * Lets the event loop go round `n` times. Unlike a timer, a check-phase callback runs only after a poll phase, so an
 * event the kernel already has ready for this process (a peer's EOF or reset) has been processed by then.
 */
export async function turns(n = 2): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

export async function waitFor(what: string, cond: () => boolean, ms = SLOW): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(5);
  }
}

/** Whether the host's pipe is still on disk. Never touches a Windows pipe path (a stat there is a connection). */
export function onDisk(p: string): boolean {
  return fs.existsSync(p);
}

/** Runs `sh -c script FIFO ...args` (the FIFO is $1), killed when the test ends; resolves with its exit code. */
export function shell(t: TestContext, script: string, fifo: string, ...args: string[]): Promise<number | null> {
  const child = spawn('sh', ['-c', script, 'sh', fifo, ...args], { stdio: 'ignore' });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolve(code));
  });
}

/**
 * Removes `p` when the test ends if it is still a FIFO or socket (a test that failed half-way left it, e.g. in the shared
 * temp dir); never anything else.
 */
export function removeIfPipe(t: TestContext, p: string): void {
  if (isWindows) return;
  t.after(() => {
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (st !== undefined && (st.isFIFO() || st.isSocket())) fs.unlinkSync(p);
  });
}

/** Creates a private temp directory, removed when the test finishes. */
export function tmpDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'np-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

/** The fds a FIFO this process created holds while it is registered for removal: Linux pins its inode (O_PATH). */
export const PIN_FDS = process.platform === 'linux' ? 1 : 0;

/** A Unix socket path inside `dir`, or a unique `\\.\pipe\` name on Windows. */
export function socketPath(dir: string, name: string): string {
  if (isWindows) return `\\\\.\\pipe\\np-${randomBytes(4).toString('hex')}-${name}`;
  return path.join(dir, name + '.sock');
}

/**
 * openFds() to count from, once the ends of FIFOs removed before their peer came (held open a moment on purpose, by
 * this or an earlier test) have closed: they would otherwise close while counting.
 */
export async function fdBaseline(): Promise<number | undefined> {
  await lingered();
  return openFds();
}

/** Number of open fds of this process, or undefined where it cannot be counted (Windows). */
export function openFds(): number | undefined {
  if (isWindows) return undefined;
  const dir = process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd';
  try {
    return fs.readdirSync(dir).length;
  } catch {
    return undefined;
  }
}

/**
 * Whether this platform shows a process blocked in open() on a FIFO (inFifoOpen): Linux, where /proc/<pid>/wchan names
 * the kernel function a process sleeps in.
 */
export const seesFifoOpen = process.platform === 'linux' && fs.existsSync('/proc/self/wchan');

/**
 * Whether process `pid` is blocked in open() on a FIFO, waiting for the other end: Linux shows `wait_for_partner` as its
 * wchan. False if it is not, or has exited; undefined where this cannot be seen (seesFifoOpen).
 */
export function inFifoOpen(pid: number | undefined): boolean | undefined {
  if (!seesFifoOpen) return undefined;
  if (pid === undefined) return false;
  try {
    return fs.readFileSync(`/proc/${pid}/wchan`, 'utf8').trim() === 'wait_for_partner';
  } catch {
    return false;
  }
}

/**
 * Waits, checking every event-loop turn, until process `pid` is blocked in open() on a FIFO (inFifoOpen). Resolves true
 * then; false after `ms`, or at once where this cannot be seen.
 */
export async function untilInFifoOpen(pid: number | undefined, ms = 2000): Promise<boolean> {
  if (!seesFifoOpen) return false;
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (inFifoOpen(pid)) return true;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return false;
}

/** The `code` of an error, if it has one. */
export function codeOf(err: unknown): string | undefined {
  return (err as { code?: string } | undefined)?.code;
}

/**
 * Connects `ep`, which has a short openTimeout and no peer coming, and waits until it has closed; asserts it timed out.
 * The timeout normally hits while it waits for its peer (connect() resolved, then 'error' ETIMEDOUT); on a loaded
 * machine it can already hit while connecting (connect() rejects ETIMEDOUT, no 'error'). Either is the timeout working.
 * `errors`: the endpoint's 'error' events, collected from before connect().
 */
export async function timesOut(ep: EventEmitter & { connect(): Promise<unknown> }, errors: unknown[]): Promise<void> {
  const closed = closeOf(ep);
  const rejected = await withTimeout(
    ep.connect().then(
      () => undefined,
      (err: unknown) => err,
    ),
    SLOW,
    'connect()',
  );
  await withTimeout(closed, SLOW, "'close' after the openTimeout");
  if (rejected === undefined) {
    assert.deepEqual(errors.map(codeOf), ['ETIMEDOUT']);
  } else {
    assert.ok(isCode('ETIMEDOUT')(rejected));
    assert.deepEqual(errors, [], "a rejected connect() emits no 'error'");
  }
}

export async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms: ${what}`)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export interface RunNodeResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * Kills `pid` and everything it spawned (POSIX: its process group; Windows: taskkill /T). Never throws: it runs
 * in a timer, where a throw would fail whichever test is running. If the group cannot be signalled (other than ESRCH:
 * already gone), it kills `pid` alone.
 */
function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (isWindows) {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // gone meanwhile, or not ours to kill: the 'close' or the test's own timeout reports it
    }
  }
}

/**
 * Runs `node [...args] -e code` in a child process. The child's env is `{ ...process.env, ...opts.env }`
 * (merged, so a caller wanting to clear PATH passes `{ PATH: '' }`). On timeout (default 20 s) the whole
 * process tree is killed and `timedOut` is true.
 */
export function runNode(
  code: string,
  opts: { env?: NodeJS.ProcessEnv; args?: string[]; timeout?: number } = {},
): Promise<RunNodeResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...(opts.args ?? []), '-e', code], {
      env: { ...process.env, ...opts.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      // own process group on POSIX so the timeout can kill grandchildren too
      detached: !isWindows,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, opts.timeout ?? 20_000);
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (c, signal) => {
      clearTimeout(timer);
      resolve({ code: c, signal, stdout, stderr, timedOut });
    });
  });
}

/**
 * Everything `r` delivers until its end-of-stream. Settles as `for await` would: rejects with the stream's error, or
 * `ERR_STREAM_PREMATURE_CLOSE` if it closes without an end-of-stream, and destroys `r` once it has ended. Not `for
 * await` itself: on Windows, Node 22.12 and later 22.x and 24.0 to 24.15 freeze the whole process when a read from a
 * named pipe returns exactly 64 KiB and reading stops and restarts inside that read's callback, which `for await` does
 * (nodejs/node#58135). receiver.test.ts covers `for await` over a Receiver on its own.
 */
export function collect(r: Readable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    r.on('data', (chunk: Buffer | string) => chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
    finished(r, { writable: false }, (err) => {
      if (err) return reject(err);
      resolve(Buffer.concat(chunks));
      r.destroy();
    });
  });
}

/** Path of a usable ffmpeg (`$FFMPEG` or `ffmpeg` on PATH), or undefined. */
export function ffmpegPath(): string | undefined {
  if (!ffmpegMemo) {
    const bin = process.env.FFMPEG || 'ffmpeg';
    const r = spawnSync(bin, ['-version'], { stdio: 'ignore' });
    ffmpegMemo = { value: r.status === 0 ? bin : undefined };
  }
  return ffmpegMemo.value;
}
let ffmpegMemo: { value: string | undefined } | undefined;

export interface Snapshot {
  fds?: number;
  resources: string[];
}

/**
 * Resource types the node:test runner keeps alive: observed empirically inside an empty test
 * (Node 24), the test file's own process has two `PipeWrap` entries (its stdout/stderr pipes to
 * the runner). They are deliberately NOT filtered by type, because `PipeWrap` is also what leaked
 * net.Sockets/servers show up as; `snapshot()` is taken inside the test, so these baseline
 * entries are in `before` and cancel out in the comparison.
 */
function resources(): string[] {
  return process.getActiveResourcesInfo().sort();
}

function multisetDiff(before: string[], after: string[]): { added: string[]; removed: string[] } {
  const counts = new Map<string, number>();
  for (const r of before) counts.set(r, (counts.get(r) ?? 0) - 1);
  for (const r of after) counts.set(r, (counts.get(r) ?? 0) + 1);
  const added: string[] = [];
  const removed: string[] = [];
  for (const [name, n] of counts) {
    for (let i = 0; i < Math.abs(n); i++) (n > 0 ? added : removed).push(name);
  }
  return { added, removed };
}

/**
 * Lets handles closed just before leave process.getActiveResourcesInfo(): a handle stays listed until its close
 * callback has run. Measured for a pipe server, a client and the connection it accepted, destroyed idle, mid-transfer
 * or after an end(): gone within 3 turns of the event loop on Linux (Unix sockets) and on Windows 10 (named pipes,
 * whose cancelled reads complete through the I/O completion port first). Two turns, as before, were too few on
 * Windows. 5 leaves a margin; a handle or timer that is still there then is a leak. First, the ends of FIFOs removed
 * before their peer came, which stay open a moment on purpose, are let close.
 */
const settle = async (): Promise<void> => {
  await lingered();
  await turns(5);
};

export async function snapshot(): Promise<Snapshot> {
  await settle();
  return { fds: openFds(), resources: resources() };
}

/** Asserts that no fds or active resources were leaked since `before` was taken. */
export async function assertNoLeaks(before: Snapshot): Promise<void> {
  await settle();
  const now = resources();
  const { added, removed } = multisetDiff(before.resources, now);
  assert.ok(added.length === 0 && removed.length === 0, `active resources changed: added [${added.join(', ')}], removed [${removed.join(', ')}]`);
  const fds = openFds();
  if (before.fds !== undefined && fds !== undefined) {
    assert.equal(fds, before.fds, `fd leak: ${before.fds} before, ${fds} after`);
  }
}

/**
 * Waits until this process has no fs request in flight. A FIFO sender polls for its reader with non-blocking opens on
 * the threadpool; one that is in flight when the endpoint closes finishes afterwards and closes its own fd, so it is
 * transient, not a leak: wait for it before taking or comparing a snapshot.
 */
export async function fsIdle(ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (process.getActiveResourcesInfo().includes('FSReqCallback')) {
    if (Date.now() > deadline) throw new Error(`fs requests still in flight after ${ms} ms`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/**
 * Collects what must never happen in a test: an unhandled rejection, a rejection handled too late, a warning.
 * Returns the assertion for the end of the test.
 */
export function processWatch(t: TestContext): () => void {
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
 * Makes the code under test see `uid()` as this process's (effective) uid, the one its trust checks use. Restored after
 * the test, or earlier with `.mock.restore()`.
 */
export function mockUid(t: TestContext, uid: () => number) {
  return t.mock.method(process as unknown as { geteuid(): number }, 'geteuid', uid);
}

/**
 * Makes fs.statSync() report the given paths as owned by root (mode and everything else real), as if root had created
 * those directories: the only way to put a "foreign" FIFO or socket (see mockUid) into a trusted directory without privileges.
 */
export function mockRootOwned(t: TestContext, paths: string[]): void {
  const realStat = fsModule.statSync as (...args: unknown[]) => fs.Stats;
  t.mock.method(fsModule, 'statSync', function (this: unknown, ...args: unknown[]) {
    const st = realStat.apply(this, args);
    if (!paths.includes(args[0] as string)) return st;
    return Object.assign(Object.create(Object.getPrototypeOf(st) as object) as fs.Stats, st, { uid: 0 });
  });
}

/** A directory inside `dir` with exactly `mode` (mkdir alone is subject to the umask). */
export function dirWithMode(dir: string, name: string, mode: number): string {
  const d = path.join(dir, name);
  fs.mkdirSync(d);
  fs.chmodSync(d, mode);
  return d;
}
