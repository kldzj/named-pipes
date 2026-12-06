/**
 * Seeded random sequences against a socket-host Sender: its candidate, fallback and deadline state machine.
 * Hand-written tests cover the sequences people thought of; this one draws others from a seeded PRNG and checks
 * properties that must hold whatever happens (the oracle below), not a predicted outcome.
 *
 * Linux and macOS: a Sender with `transport: 'socket'` (a Unix socket). Windows: the default transport (a named pipe).
 * The clients (probes, readers, ...) are net.Sockets in this process.
 *
 * Environment:
 * - `NP_PROPERTY_SEED=<n>`: replays seed n only.
 * - `NP_PROPERTY_RUNS=<n>`: runs seeds FIRST .. FIRST+n-1 instead of the default list; `NP_PROPERTY_FIRST=<n>` (default 1).
 * - `NP_PROPERTY_PROFILE=<mixed|flood|probes|deadline>`: every seed draws that profile (the same seed then gives another
 *   sequence than without it), to run many seeds of one region.
 * - `NP_PROPERTY_REPLAY=<json>` (or `@<file>`): runs that exact sequence (as printed in a failure).
 * - `NP_PROPERTY_SHRINK=1`: a failing sequence is shrunk (delta debugging over its events) and the minimal one printed.
 * - `NP_PROPERTY_STATS=1`: a last test prints how many runs reached each state (ETIMEDOUT, the MAX_HELD cap, ...).
 *
 * What is observed, and how:
 * - Clients: what each one read, whether it saw the host end or close it, and when the test made it leave.
 * - The host's connections: every connection the sender's server accepts (net.Server 'connection', intercepted), and
 *   every write the sender makes to one of them, with how it completed (net.Socket.prototype.write, wrapped). That is
 *   how "held" is counted: connections the host accepted and has not destroyed. Seen from a client, a paused
 *   connection cannot tell that the host closed it until it reads, and a connection whose client left is still held by
 *   the host (a fallback) although no client holds it.
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { finished } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { NamedPipeError } from '../src/errors';
import { NamedPipe } from '../src/pipe';
import type { Sender } from '../src/sender';
import { KiB, MiB, codeOf, isWindows, socketPath, turns } from './helpers';

/** The most connections a host holds before its session starts. */
const MAX_HELD = 16;
/** Event-loop turns after the session committed (the first byte went through) by which every other connection is closed. */
const COMMIT_TURNS = 10;
/** After the last event: at least this long, and 10 turns, before the finale. */
const QUIET_MS = 20;
/** Invariant 4a: how long past the deadline a sender with a connection that stays is watched for ETIMEDOUT. */
const DEADLINE_MARGIN_MS = 100;
/** Invariant 4b: how long after the deadline (Windows: or the last probe) ETIMEDOUT may take. Generous: loaded hosts. */
const TIMEOUT_BOUND_MS = 2000;
/**
 * Invariant 4b on Unix, the bound that matters: event-loop turns from the deadline to ETIMEDOUT, which load does
 * not stretch. Past the deadline, at most MAX_HELD probe watches put the check off while no connection that stays is
 * seen, and one more is under way when it runs out: each watch takes two turns, and the host takes the next connection
 * within about a turn, so 3 turns a watch is a generous bound. Measured: at most 31 turns from the deadline over 1,000
 * seeds, and 33 from a reader's leaving to ETIMEDOUT under a probe every turn. Counted from a timer of the same length
 * started right after connect(), so never too many. A sender without that limit fails this only where the probe
 * stream lasts longer than the bound, which the default seeds' streams do not (such a sender passed 3 of 3 default
 * runs): sender.test.ts's steady-stream test is the one that catches it.
 */
const TIMEOUT_TURNS = 3 * (MAX_HELD + 1);
/** Invariant 5: how long a drained session with end() called may take to finish. */
const DRAIN_LIMIT_MS = 2000;
/** Once the finale has torn everything down: 'close', every callback and finished() within this, or it is a hang. */
const HARD_LIMIT_MS = 5000;

/**
 * The default run (well under 15 s on a loaded host): seeds 1–60, plus seeds whose dense probe stream reliably spans
 * the deadline, so that the deferral of ETIMEDOUT by probe watches is exercised, plus seed 1364 (`deadline` profile),
 * which reliably reaches the case the fixed sequences below pin: a connection queued in front of the reader uses up a
 * deferral, so a sender that allowed only one would give the reader, held since before the deadline, ETIMEDOUT. Where
 * the deadline lands is timing, so no seed is certain; the fixed sequences reach that case without it.
 */
const DEFAULT_SEEDS: readonly number[] = [
  ...Array.from({ length: 60 }, (_, i) => i + 1),
  ...[80, 95, 102, 113, 137, 171, 174, 277, 291, 1364],
];

/**
 * Fixed sequences, run with the default seeds: the case for letting more than one probe watch put ETIMEDOUT off. A
 * connection that stays is the candidate at the deadline; behind it wait a probe that left (or a reader that
 * half-closed) and then a real reader; past the deadline, the first leaves. A sender that allowed only one such
 * deferral would give the reader ETIMEDOUT here (I4.a): the connection in front of it would use it up.
 */
const FIXED_SEQUENCES: readonly (Sequence & { name: string })[] = [
  {
    name: 'linger, probe that left, reader; past the deadline the linger leaves',
    seed: 0,
    openTimeout: 100,
    awaitConnect: true,
    finale: 'drain',
    events: [{ t: 'linger' }, { t: 'probe', after: 'connect', reads: false }, { t: 'reader' }, { t: 'wait', ms: 130 }, { t: 'leave', pick: 0 }],
  },
  {
    name: 'linger, half-closed reader, reader; past the deadline the linger leaves',
    seed: 0,
    openTimeout: 100,
    awaitConnect: true,
    finale: 'drain',
    events: [{ t: 'linger' }, { t: 'half' }, { t: 'reader' }, { t: 'wait', ms: 130 }, { t: 'leave', pick: 0 }],
  },
];

// ---------------------------------------------------------------------------------------------------------------------
// Sequences

/** When a probe leaves: right after net.connect() returned, in its 'connect' handler, or k turns / ms after that. */
type ProbeLeave = 'sync' | 'connect' | { turns: number } | { ms: number };

type Ev =
  /** Connects, then closes fully. `reads`: it reads (flowing) while it is there. */
  | { t: 'probe'; after: ProbeLeave; reads: boolean }
  /** Unix only: connects, half-closes at once (end() with allowHalfOpen), reads everything and stays until the end. */
  | { t: 'half' }
  /** Connects and stays without reading (paused); `leave` or `read` may act on it later. */
  | { t: 'linger' }
  /** Connects, reads everything and stays until it sees the end. */
  | { t: 'reader' }
  /** A connection the test still holds leaves (destroy): the `pick % n`-th of those at that moment. */
  | { t: 'leave'; pick: number }
  /** A lingering connection starts reading: the `pick % n`-th of those still paused. */
  | { t: 'read'; pick: number }
  | { t: 'write'; size: number }
  /** sender.end(), with a last chunk of `size` bytes if it is not 0. */
  | { t: 'end'; size: number }
  /** k turns, or ms; or, `beforeDeadline`, until that many ms before the openTimeout's deadline (counted from connect()). */
  | { t: 'wait'; turns?: number; ms?: number; beforeDeadline?: number }
  | { t: 'destroy' };

/**
 * After the last event, the quiet period, then: `drain` (every client still there reads; a sender that was ended gets
 * its chance to finish), then everything left is destroyed; `clients-first` / `sender-first`: which is destroyed first.
 */
type Finale = 'drain' | 'clients-first' | 'sender-first';

interface Sequence {
  seed: number;
  profile?: Profile;
  openTimeout?: number;
  awaitConnect: boolean;
  finale: Finale;
  events: Ev[];
}

/** mulberry32: a small seeded PRNG, uniform in [0, 1). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function weighted<T>(rnd: () => number, items: readonly (readonly [T, number])[]): T {
  const total = items.reduce((sum, [, w]) => sum + w, 0);
  let x = rnd() * total;
  for (const [item, w] of items) {
    x -= w;
    if (x < 0) return item;
  }
  return items[items.length - 1][0];
}

/** Chunk sizes: from one byte to beyond the socket buffer. */
const SIZES: readonly (readonly [number, number])[] = [
  [1, 3],
  [2, 2],
  [KiB, 3],
  [4 * KiB, 3],
  [64 * KiB, 3],
  [MiB, 1],
];

/**
 * A sequence's profile: the same events, weighted differently, so that a fixed list of seeds also reaches the regions
 * uniform weights almost never do: floods that hit the MAX_HELD cap, probe-only streams (invariant 4b), and deadlines
 * that pass while connections come and go.
 */
type Profile = 'mixed' | 'flood' | 'probes' | 'deadline';

type Weights = readonly (readonly [Ev['t'], number])[];

interface ProfileSpec {
  length: readonly [number, number];
  /** Chance of an openTimeout, and its range in ms. */
  timeout: readonly [number, number, number];
  kinds: Weights;
  /**
   * 'probes': after a few events, a wait until 2–3 ms before the deadline, then these weights: a dense stream of probes
   * a turn or two apart, still arriving, and in their two-turn watch, when the deadline passes. Turns take
   * microseconds, so the stream lasts a few ms: the wait aims at the deadline itself, not at a length of time.
   */
  stream?: Weights;
  /** Weights of when a probe leaves: right after connecting, in its 'connect' handler, after turns, after ms. */
  probeLeave: readonly [number, number, number, number];
  /** A wait is in turns with this chance (from `turns`), else in ms (from `ms`). */
  turnWaits: number;
  turns: readonly [number, number];
  ms: readonly [number, number];
}

const PROFILES: Record<Profile, ProfileSpec> = {
  mixed: {
    length: [5, 40],
    timeout: [0.5, 30, 300],
    kinds: [['probe', 14], ['half', 6], ['linger', 8], ['reader', 10], ['leave', 8], ['read', 4], ['wait', 22], ['destroy', 0.5], ['write', 18], ['end', 3]],
    probeLeave: [15, 35, 35, 15],
    turnWaits: 0.5,
    turns: [1, 6],
    ms: [1, 15],
  },
  flood: {
    length: [25, 40],
    timeout: [0.4, 30, 300],
    kinds: [['probe', 14], ['half', 4], ['linger', 30], ['reader', 4], ['leave', 2], ['read', 1], ['wait', 4], ['destroy', 0.2], ['write', 3], ['end', 1]],
    probeLeave: [20, 40, 30, 10],
    turnWaits: 0.5,
    turns: [1, 6],
    ms: [1, 5],
  },
  probes: {
    length: [20, 40],
    timeout: [1, 30, 120],
    kinds: [['probe', 30], ['wait', 25], ['write', 6], ['end', 2], ['leave', 1], ['destroy', 0.2]],
    stream: [['probe', 35], ['wait', 25], ['write', 2.4], ['end', 0.8], ['leave', 0.4], ['destroy', 0.1]],
    probeLeave: [40, 55, 4, 1],
    turnWaits: 1,
    turns: [1, 2],
    ms: [1, 1],
  },
  deadline: {
    length: [5, 30],
    timeout: [1, 30, 150],
    kinds: [['probe', 14], ['half', 4], ['linger', 12], ['reader', 10], ['leave', 10], ['read', 3], ['wait', 30], ['destroy', 0.3], ['write', 3], ['end', 2]],
    probeLeave: [15, 30, 40, 15],
    turnWaits: 0.5,
    turns: [1, 6],
    ms: [5, 40],
  },
};

function generate(seed: number): Sequence {
  const rnd = mulberry32(seed);
  const int = (lo: number, hi: number): number => lo + Math.floor(rnd() * (hi - lo + 1));
  const chance = (p: number): boolean => rnd() < p;
  const drawn = weighted<Profile>(rnd, [
    ['mixed', 4],
    ['flood', 2],
    ['probes', 2],
    ['deadline', 2],
  ]);
  const forced = process.env.NP_PROPERTY_PROFILE;
  const profile = forced !== undefined && forced !== '' ? (forced as Profile) : drawn;
  if (!(profile in PROFILES)) throw new Error(`NP_PROPERTY_PROFILE: no profile ${profile}`);
  const spec = PROFILES[profile];
  const length = int(...spec.length);
  const openTimeout = chance(spec.timeout[0]) ? int(spec.timeout[1], spec.timeout[2]) : undefined;
  const awaitConnect = chance(0.5);
  const finale = weighted<Finale>(rnd, [
    ['drain', 2],
    ['clients-first', 1],
    ['sender-first', 1],
  ]);
  const streamAfter = spec.stream !== undefined && openTimeout !== undefined ? int(0, 5) : -1;
  const events: Ev[] = [];
  let ended = false;
  for (let i = 0; i < length; i++) {
    if (i === streamAfter) {
      events.push({ t: 'wait', beforeDeadline: int(2, 3) });
      continue;
    }
    const weights = streamAfter >= 0 && i > streamAfter && spec.stream !== undefined ? spec.stream : spec.kinds;
    const t = weighted(
      rnd,
      weights.filter(([k]) => !(isWindows && k === 'half') && !(ended && (k === 'write' || k === 'end'))),
    );
    switch (t) {
      case 'probe': {
        const [sync, connect, inTurns, inMs] = spec.probeLeave;
        const after = weighted<'sync' | 'connect' | 'turns' | 'ms'>(rnd, [
          ['sync', sync],
          ['connect', connect],
          ['turns', inTurns],
          ['ms', inMs],
        ]);
        const leave: ProbeLeave = after === 'turns' ? { turns: int(1, 8) } : after === 'ms' ? { ms: int(1, 5) } : after;
        events.push({ t, after: leave, reads: chance(0.3) });
        break;
      }
      case 'leave':
      case 'read':
        events.push({ t, pick: int(0, 1_000_000) });
        break;
      case 'write':
        events.push({ t, size: weighted(rnd, SIZES) });
        break;
      case 'end':
        ended = true;
        events.push({ t, size: chance(0.3) ? weighted(rnd, SIZES) : 0 });
        break;
      case 'wait':
        events.push(chance(spec.turnWaits) ? { t, turns: int(...spec.turns) } : { t, ms: int(...spec.ms) });
        break;
      case 'half':
      case 'linger':
      case 'reader':
      case 'destroy':
        events.push({ t });
        break;
    }
  }
  return { seed, profile, openTimeout, awaitConnect, finale, events };
}

function sizeText(n: number): string {
  return n >= MiB ? `${n / MiB}MiB` : n >= KiB ? `${n / KiB}KiB` : `${n}B`;
}

function leaveText(after: ProbeLeave): string {
  if (typeof after === 'string') return after;
  return 'turns' in after ? `${after.turns}t` : `${after.ms}ms`;
}

function showEvent(ev: Ev): string {
  switch (ev.t) {
    case 'probe':
      return `probe(${leaveText(ev.after)}${ev.reads ? ',reads' : ''})`;
    case 'leave':
    case 'read':
      return `${ev.t}#${ev.pick}`;
    case 'write':
      return `write(${sizeText(ev.size)})`;
    case 'end':
      return ev.size === 0 ? 'end' : `end(${sizeText(ev.size)})`;
    case 'wait':
      if (ev.beforeDeadline !== undefined) return `wait(deadline-${ev.beforeDeadline}ms)`;
      return ev.turns !== undefined ? `wait(${ev.turns}t)` : `wait(${ev.ms}ms)`;
    default:
      return ev.t;
  }
}

function showSequence(seq: Sequence): string {
  const head = `profile=${seq.profile ?? '-'} openTimeout=${seq.openTimeout ?? 'none'} connect=${seq.awaitConnect ? 'awaited' : 'not awaited'} finale=${seq.finale}`;
  return `${head}\n    ${seq.events.map((ev, i) => `[${i}] ${showEvent(ev)}`).join(' ')}`;
}

/** Distinct, identifiable content for the `index`-th chunk of a sequence: xorshift32 from (seed, index). */
function chunkFor(seed: number, index: number, size: number): Buffer {
  const b = Buffer.allocUnsafe(size);
  let x = (Math.imul(seed + 1, 0x9e3779b1) ^ Math.imul(index + 1, 0x85ebca6b)) >>> 0 || 1;
  const next = (): number => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x;
  };
  let i = 0;
  for (; i + 4 <= size; i += 4) b.writeUInt32LE(next(), i);
  for (; i < size; i++) b[i] = next() & 0xff;
  return b;
}

// ---------------------------------------------------------------------------------------------------------------------
// One run of a sequence

const now = (): number => performance.now();

interface Failure {
  /** Which invariant (stable, for shrinking: a candidate counts as failing only with the same id). */
  id: string;
  msg: string;
}

interface ClientRec {
  id: number;
  kind: 'probe' | 'half' | 'linger' | 'reader';
  sock: net.Socket;
  startedAt: number;
  connectedAt?: number;
  /** An 'error' before 'connect': it never reached the host. */
  connectError?: string;
  flowing: boolean;
  chunks: Buffer[];
  bytes: number;
  sawEnd: boolean;
  /** When the test made it leave (an event, a probe's own leaving, or the finale). */
  leftAt?: number;
  /** When it saw the host end or close it (or an error), while the test had not made it leave. */
  hostClosedAt?: number;
  errors: string[];
}

/** A connection the host accepted. */
interface ConnRec {
  id: number;
  sock: net.Socket;
  acceptedAt: number;
  /** Closed inside the 'connection' event (the host held 16 that were all still connected). */
  rejectedAtOnce: boolean;
  /** The sender's writes to it that completed without an error, in order. */
  ok: Buffer[];
  okBytes: number;
  writes: number;
  failed: string[];
}

interface CallbackRec {
  what: string;
  calls: number;
  err?: string;
  /**
   * Node's Writable.end(cb) never calls `cb` on a stream already destroyed without an error (a plain destroy(), or a
   * rejected connect()): checked with a plain Writable on Node 22.23.5 and 24.22.2. Such a callback may not come.
   */
  mayNotCome?: boolean;
}

type Callback = (err?: Error | null) => void;
type AnyFn = (this: unknown, ...args: unknown[]) => unknown;

/** Replaces `obj[key]` (an own property, shadowing an inherited one); the returned function puts it back. */
function patchMethod(obj: object, key: string, value: AnyFn): () => void {
  const own = Object.getOwnPropertyDescriptor(obj, key);
  Object.defineProperty(obj, key, { value, writable: true, configurable: true });
  return () => {
    if (own !== undefined) Object.defineProperty(obj, key, own);
    else delete (obj as Record<string, unknown>)[key];
  };
}

function errText(err: unknown): string {
  if (err instanceof Error) return `${(err as { code?: string }).code ?? err.name}: ${err.message}`;
  return String(err);
}

function isPrefix(got: Buffer, all: Buffer): boolean {
  return got.length <= all.length && got.equals(all.subarray(0, got.length));
}

class Trial {
  readonly failures: Failure[] = [];
  readonly trace: string[] = [];
  readonly clients: ClientRec[] = [];
  readonly conns: ConnRec[] = [];
  readonly connOf = new WeakMap<net.Socket, ConnRec>();
  /** Every chunk handed to write()/end(), in order: what a reader must receive (or a prefix of it). */
  readonly chunks: Buffer[] = [];
  readonly chunkStarts: number[] = [];
  written = 0;
  readonly writeCbs: CallbackRec[] = [];
  endCb: CallbackRec | undefined;
  endCalledAt: number | undefined;
  destroyCalledAt: number | undefined;
  readonly errors: { at: number; err: unknown }[] = [];
  readonly closes: number[] = [];
  finishAt: number | undefined;
  finishedCb: { calls: number; err?: string } | undefined;
  connectResult: { at: number; calls: number; err?: unknown } | undefined;
  commitAt: number | undefined;
  session: ConnRec | undefined;
  /** The session's connection had ended its side when the first byte went to it (a fallback). */
  sessionOnFallback = false;
  server: net.Server | undefined;
  maxHeld = 0;
  t0 = 0;
  lastEventAt = 0;
  lastConnectionAt: number | undefined;
  finaleAt: number | undefined;
  /** A timer of the openTimeout's length, started right after connect(): from it on, event-loop turns are counted. */
  deadlineTimer: NodeJS.Timeout | undefined;
  turnsSinceDeadline: number | undefined;
  /** Turns counted from the deadline when ETIMEDOUT came (0: before the count began). */
  timeoutTurns: number | undefined;
  readonly origin = now();
  readonly dir: string;
  readonly pipe: NamedPipe;
  sender!: Sender;

  constructor(readonly seq: Sequence) {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'np-prop-'));
    this.pipe = new NamedPipe(socketPath(this.dir, 'p'), 0o600);
  }

  log(msg: string): void {
    this.trace.push(`${(now() - this.origin).toFixed(1).padStart(8)} ${msg}`);
  }

  fail(id: string, msg: string): void {
    if (this.failures.some((f) => f.id === id && f.msg === msg)) return;
    this.failures.push({ id, msg });
    this.log(`!! ${id}: ${msg}`);
  }

  /** Runs the sequence and evaluates the oracle; never throws (a throw from the harness is reported as a failure). */
  async run(): Promise<void> {
    const restores: (() => void)[] = [];
    const onUncaught = (err: unknown): void => this.fail('I3.uncaught', `uncaughtException: ${errText(err)}`);
    const onUnhandled = (reason: unknown): void => this.fail('I3.uncaught', `unhandledRejection: ${errText(reason)}`);
    const onWarning = (w: Error): void => this.fail('I3.warning', `process warning ${w.name}: ${w.message}`);
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUnhandled);
    process.on('warning', onWarning);
    try {
      this.install(restores);
      await this.drive();
    } catch (err) {
      this.fail('harness', `the test harness threw: ${err instanceof Error ? err.stack : String(err)}`);
    } finally {
      clearTimeout(this.deadlineTimer);
      for (const restore of restores.reverse()) restore();
      for (const c of this.clients) c.sock.destroy();
      this.sender?.destroy();
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onUnhandled);
      process.off('warning', onWarning);
      fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }

  /** Watches the host's connections and the sender's writes to them (see the file comment). */
  install(restores: (() => void)[]): void {
    const trial = this;
    const realEmit = net.Server.prototype.emit as unknown as AnyFn;
    restores.push(
      patchMethod(net.Server.prototype, 'emit', function (this: unknown, ...args: unknown[]): unknown {
        const server = this as net.Server;
        if (args[0] !== 'connection' || server.address() !== trial.pipe.path) return realEmit.apply(server, args);
        const sock = args[1] as net.Socket;
        const conn: ConnRec = {
          id: trial.conns.length,
          sock,
          acceptedAt: now(),
          rejectedAtOnce: false,
          ok: [],
          okBytes: 0,
          writes: 0,
          failed: [],
        };
        trial.conns.push(conn);
        trial.connOf.set(sock, conn);
        trial.server = server;
        const handled = realEmit.apply(server, args);
        conn.rejectedAtOnce = sock.destroyed;
        trial.log(`s${conn.id} accepted${conn.rejectedAtOnce ? ', closed at once' : ''}`);
        trial.sampleHeld();
        return handled;
      }),
    );
    const realWrite = net.Socket.prototype.write as unknown as AnyFn;
    restores.push(
      patchMethod(net.Socket.prototype, 'write', function (this: unknown, ...args: unknown[]): unknown {
        const sock = this as net.Socket;
        const conn = trial.connOf.get(sock);
        if (conn === undefined) return realWrite.apply(sock, args);
        const data = args[0];
        const chunk = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
        const cb = typeof args[args.length - 1] === 'function' ? (args.pop() as Callback) : undefined;
        const n = ++conn.writes;
        return realWrite.call(sock, ...args, (err?: Error | null) => {
          if (err) {
            conn.failed.push(codeOf(err) ?? String(err));
            trial.log(`s${conn.id} write #${n} (${chunk.length} B) failed ${codeOf(err) ?? String(err)}`);
          } else {
            conn.ok.push(chunk);
            conn.okBytes += chunk.length;
            trial.log(`s${conn.id} write #${n} (${chunk.length} B) ok`);
            trial.onWriteOk(conn);
          }
          cb?.(err);
        });
      }),
    );
  }

  /** The first byte went through: the session started on `conn`. Every other connection must be closed soon. */
  onWriteOk(conn: ConnRec): void {
    if (this.commitAt !== undefined) return;
    this.commitAt = now();
    this.session = conn;
    this.sessionOnFallback = conn.sock.readableEnded;
    void turns(COMMIT_TURNS).then(() => {
      const open = this.conns.filter((s) => s !== conn && !s.sock.destroyed);
      if (open.length > 0) {
        this.fail(
          'I2.commit',
          `${COMMIT_TURNS} turns after the session started on s${conn.id}, the host still held ${open.map((s) => `s${s.id}`).join(', ')}`,
        );
      }
    });
  }

  /** Connections the host accepted and has not destroyed. Sampled after every accept (the only time it grows). */
  sampleHeld(): void {
    let n = 0;
    for (const s of this.conns) if (!s.sock.destroyed) n++;
    if (n > this.maxHeld) this.maxHeld = n;
    if (n > MAX_HELD) this.fail('I2.held', `the host held ${n} connections (at most ${MAX_HELD})`);
  }

  /** Errored, closed, or connect() rejected. */
  over(): boolean {
    return this.closes.length > 0 || this.errors.length > 0 || (this.connectResult?.err !== undefined);
  }

  async until(cond: () => boolean, ms: number): Promise<boolean> {
    const deadline = now() + ms;
    while (!cond()) {
      if (now() >= deadline) return false;
      await sleep(2);
    }
    return true;
  }

  async drive(): Promise<void> {
    const { seq } = this;
    const sender = this.pipe.createSender({
      ...(isWindows ? {} : { transport: 'socket' as const }),
      openTimeout: seq.openTimeout,
    });
    this.sender = sender;
    sender.on('error', (err: unknown) => {
      this.errors.push({ at: now(), err });
      if (codeOf(err) === 'ETIMEDOUT') this.timeoutTurns ??= this.turnsSinceDeadline ?? 0;
      this.log(`sender 'error' ${errText(err)}`);
      if (this.closes.length > 0) this.fail('I3.close', "'error' after 'close'");
    });
    sender.on('close', () => this.onClose());
    sender.on('finish', () => {
      this.finishAt = now();
      this.log("sender 'finish'");
    });
    sender.on('open', () => this.log("sender 'open'"));
    finished(sender, (err) => {
      this.finishedCb = { calls: (this.finishedCb?.calls ?? 0) + 1, err: err ? (codeOf(err) ?? err.message) : undefined };
      this.log(`finished() ${err ? errText(err) : 'ok'}`);
    });
    this.t0 = now();
    this.log(`connect() (${showSequence(seq).split('\n')[0]})`);
    const connecting = sender.connect();
    connecting.then(
      () => {
        this.connectResult = { at: now(), calls: (this.connectResult?.calls ?? 0) + 1 };
        this.log('connect() resolved');
      },
      (err: unknown) => {
        this.connectResult = { at: now(), calls: (this.connectResult?.calls ?? 0) + 1, err };
        if (codeOf(err) === 'ETIMEDOUT') this.timeoutTurns ??= this.turnsSinceDeadline ?? 0;
        this.log(`connect() rejected ${errText(err)}`);
      },
    );
    if (seq.openTimeout !== undefined) this.deadlineTimer = setTimeout(() => this.countTurns(), seq.openTimeout);
    if (seq.awaitConnect && !(await this.until(() => this.connectResult !== undefined, HARD_LIMIT_MS))) {
      this.fail('I3.hang', `connect() did not settle within ${HARD_LIMIT_MS} ms`);
    }
    for (let i = 0; i < seq.events.length; i++) {
      const ev = seq.events[i];
      this.log(`[${i}] ${showEvent(ev)}`);
      try {
        await this.exec(ev);
      } catch (err) {
        this.fail('I3.throws', `[${i}] ${showEvent(ev)} threw ${errText(err)}`);
      }
    }
    this.lastEventAt = now();
    await this.quiet();
    await this.finale();
    await this.settle();
    this.evaluate();
  }

  /** From the deadline on, counts event-loop turns (check phases) until the sender is over, up to one past the bound. */
  countTurns(): void {
    this.turnsSinceDeadline = 0;
    const step = (): void => {
      if (this.over() || this.turnsSinceDeadline === undefined || this.turnsSinceDeadline > TIMEOUT_TURNS) return;
      this.turnsSinceDeadline++;
      setImmediate(step);
    };
    setImmediate(step);
  }

  async exec(ev: Ev): Promise<void> {
    switch (ev.t) {
      case 'probe':
        this.client('probe', ev.reads, ev.after);
        break;
      case 'half':
        this.client('half', true);
        break;
      case 'linger':
        this.client('linger', false);
        break;
      case 'reader':
        this.client('reader', true);
        break;
      case 'leave': {
        const held = this.clients.filter((c) => !c.sock.destroyed && c.leftAt === undefined);
        if (held.length > 0) this.leave(held[ev.pick % held.length]);
        break;
      }
      case 'read': {
        const paused = this.clients.filter((c) => c.kind === 'linger' && !c.flowing && !c.sock.destroyed);
        if (paused.length > 0) this.startReading(paused[ev.pick % paused.length]);
        break;
      }
      case 'write': {
        if (this.endCalledAt !== undefined) break; // not generated after end() (shrinking keeps the order)
        const chunk = this.nextChunk(ev.size);
        const rec: CallbackRec = { what: `write #${this.writeCbs.length} (${ev.size} B)`, calls: 0 };
        this.writeCbs.push(rec);
        this.sender.write(chunk, (err?: Error | null) => {
          rec.calls++;
          rec.err = err ? (codeOf(err) ?? err.message) : undefined;
          this.log(`${rec.what} callback ${err ? errText(err) : 'ok'}`);
        });
        break;
      }
      case 'end': {
        if (this.endCalledAt !== undefined) break;
        this.endCalledAt = now();
        const rec: CallbackRec = { what: 'end()', calls: 0, mayNotCome: this.sender.destroyed && this.sender.errored === null };
        this.endCb = rec;
        const cb = (err?: Error | null): void => {
          rec.calls++;
          rec.err = err ? (codeOf(err) ?? err.message) : undefined;
          this.log(`end() callback ${err ? errText(err) : 'ok'}`);
        };
        if (ev.size > 0) this.sender.end(this.nextChunk(ev.size), cb);
        else this.sender.end(cb);
        break;
      }
      case 'wait':
        if (ev.turns !== undefined) await turns(ev.turns);
        else if (ev.beforeDeadline !== undefined) {
          await sleep(Math.max(0, this.t0 + (this.seq.openTimeout ?? 0) - ev.beforeDeadline - now()));
        } else await sleep(ev.ms ?? 1);
        break;
      case 'destroy':
        this.destroyCalledAt ??= now();
        this.sender.destroy();
        break;
    }
  }

  nextChunk(size: number): Buffer {
    const chunk = chunkFor(this.seq.seed, this.chunks.length, size);
    this.chunks.push(chunk);
    this.chunkStarts.push(this.written);
    this.written += size;
    return chunk;
  }

  client(kind: ClientRec['kind'], flowing: boolean, after?: ProbeLeave): void {
    const sock = net.connect({ path: this.pipe.path, allowHalfOpen: kind === 'half' });
    const c: ClientRec = {
      id: this.clients.length,
      kind,
      sock,
      startedAt: now(),
      flowing,
      chunks: [],
      bytes: 0,
      sawEnd: false,
      errors: [],
    };
    this.clients.push(c);
    this.lastConnectionAt = c.startedAt;
    // paused before the 'data' listener: that listener then does not start the flow
    if (!flowing) sock.pause();
    sock.on('data', (d: Buffer) => {
      c.chunks.push(d);
      c.bytes += d.length;
    });
    sock.on('end', () => {
      c.sawEnd = true;
      this.hostClosed(c, 'end');
      sock.destroy(); // it stays until it sees the end
    });
    sock.on('error', (err: Error) => {
      const code = codeOf(err) ?? err.message;
      c.errors.push(code);
      if (c.connectedAt === undefined && c.leftAt === undefined) c.connectError ??= code;
      this.hostClosed(c, `error ${code}`);
    });
    sock.on('close', () => this.hostClosed(c, 'close'));
    sock.on('connect', () => {
      c.connectedAt = now();
      this.log(`c${c.id} (${kind}) connected`);
      if (kind === 'half') sock.end();
      if (after === 'connect') this.leave(c);
      else if (after !== undefined && after !== 'sync') {
        if ('turns' in after) void turns(after.turns).then(() => this.leave(c));
        else setTimeout(() => this.leave(c), after.ms);
      }
    });
    this.log(`c${c.id} (${kind}${flowing ? ', reading' : ''}) connecting`);
    if (after === 'sync') this.leave(c);
  }

  hostClosed(c: ClientRec, why: string): void {
    if (c.leftAt !== undefined || c.hostClosedAt !== undefined) return;
    c.hostClosedAt = now();
    this.log(`c${c.id} ${why} (${c.bytes} B read)`);
  }

  leave(c: ClientRec): void {
    if (c.leftAt !== undefined || c.sock.destroyed) return;
    c.leftAt = now();
    this.log(`c${c.id} leaves (${c.bytes} B read)`);
    c.sock.destroy();
  }

  startReading(c: ClientRec): void {
    if (c.flowing) return;
    c.flowing = true;
    this.log(`c${c.id} starts reading`);
    c.sock.resume();
  }

  /** Clients still there: connected, not left, not closed by the host as far as they can see. */
  usable(): ClientRec[] {
    return this.clients.filter(
      (c) => c.connectedAt !== undefined && c.leftAt === undefined && c.hostClosedAt === undefined && !c.sock.destroyed,
    );
  }

  /** After the last event: let things settle, and give the deadline invariants (4a, 4b) the time they need. */
  async quiet(): Promise<void> {
    await turns(10);
    await sleep(QUIET_MS);
    const ms = this.seq.openTimeout;
    if (ms === undefined || this.over()) return;
    const deadline = this.t0 + ms;
    // 4a needs a connection that stays, started before the deadline, watched until past it
    const staying = this.clients.some(
      (c) =>
        (c.kind === 'reader' || c.kind === 'linger') && c.leftAt === undefined && c.connectError === undefined && c.startedAt < deadline,
    );
    const until = this.timeoutRequired() ? this.timeoutBound(deadline) : staying ? deadline + DEADLINE_MARGIN_MS : 0;
    await this.until(() => this.over(), until - now());
  }

  async finale(): Promise<void> {
    const { sender } = this;
    this.finaleAt = now();
    this.log(`finale: ${this.seq.finale}`);
    const destroyClients = (): void => {
      for (const c of this.clients) this.leave(c);
    };
    switch (this.seq.finale) {
      case 'drain':
        for (const c of this.clients) if (!c.sock.destroyed) this.startReading(c);
        await turns(10);
        if (this.endCalledAt !== undefined && this.destroyCalledAt === undefined && !this.over()) {
          await this.until(() => this.over() || this.finishAt !== undefined || this.usable().length === 0, DRAIN_LIMIT_MS);
          await turns(10);
          const usable = this.usable();
          if (!this.over() && this.finishAt === undefined && usable.length > 0) {
            this.fail(
              'I5.progress',
              `end() was called and ${usable.map((c) => `c${c.id} (${c.kind})`).join(', ')} still connected and reading, but the sender neither finished nor failed within ${DRAIN_LIMIT_MS} ms`,
            );
          }
        }
        destroyClients();
        await turns(3);
        sender.destroy();
        break;
      case 'clients-first':
        destroyClients();
        await turns(5);
        sender.destroy();
        break;
      case 'sender-first':
        sender.destroy();
        await turns(5);
        destroyClients();
        break;
    }
  }

  /** Everything must settle within HARD_LIMIT_MS of the finale; else it is a hang. */
  async settle(): Promise<void> {
    const missing = (): string[] => {
      const out: string[] = [];
      if (this.closes.length === 0) out.push("'close'");
      if (this.finishedCb === undefined) out.push('finished()');
      if (this.connectResult === undefined) out.push('connect()');
      for (const w of this.writeCbs) if (w.calls === 0) out.push(`the ${w.what} callback`);
      if (this.endCb !== undefined && this.endCb.calls === 0 && this.endCb.mayNotCome !== true) out.push('the end() callback');
      return out;
    };
    if (!(await this.until(() => missing().length === 0, HARD_LIMIT_MS))) {
      this.fail('I3.hang', `not settled ${HARD_LIMIT_MS} ms after the finale: no ${missing().join(', ')}`);
    }
    await turns(5); // late extra calls or events show up now
  }

  /** At 'close' (invariant 2): the host holds nothing, does not listen, and its socket file is gone. */
  onClose(): void {
    this.closes.push(now());
    this.log("sender 'close'");
    if (this.closes.length > 1) this.fail('I3.close', `'close' emitted ${this.closes.length} times`);
    const open = this.conns.filter((s) => !s.sock.destroyed);
    if (open.length > 0) this.fail('I2.close', `at 'close' the host still held ${open.map((s) => `s${s.id}`).join(', ')}`);
    if (this.server?.listening === true) this.fail('I2.close', "at 'close' the host still listened");
    // Windows: a pipe name stays listed while a client still has its end open; it is not a path, so not checked
    if (!isWindows && this.pipe.exists()) this.fail('I2.close', `at 'close' the socket file ${this.pipe.path} still existed`);
  }

  /** The ETIMEDOUT the sender failed with ('error', or connect() rejected), if it did. */
  timedOutAt(): number | undefined {
    const err = this.errors.find((e) => codeOf(e.err) === 'ETIMEDOUT');
    if (err !== undefined) return err.at;
    if (codeOf(this.connectResult?.err) === 'ETIMEDOUT') return this.connectResult?.at;
    return undefined;
  }

  /**
   * Invariant 4b applies: an openTimeout, and no connection was ever live: every connection was a probe that left at
   * once (right after net.connect() or in its 'connect' handler: on Unix it has ended before its two-turn watch is
   * over). Excluded: an empty end() (it may end a probe's connection that already left, and finish); on Windows, where
   * a client's leaving can be noticed late, any write or end() (the head could meet a probe still seen as there). A
   * destroy() before the bound is excluded in evaluate().
   */
  timeoutRequired(): boolean {
    if (this.seq.openTimeout === undefined) return false;
    const connections = this.seq.events.filter((e) => e.t === 'probe' || e.t === 'half' || e.t === 'linger' || e.t === 'reader');
    const atOnce = connections.every((e) => e.t === 'probe' && (e.after === 'sync' || e.after === 'connect'));
    if (!atOnce) return false;
    // nothing is ever written after end(), so `written` is what was written before it or with it
    if (this.endCalledAt !== undefined && this.written === 0) return false;
    if (isWindows && this.seq.events.some((e) => e.t === 'write' || e.t === 'end')) return false;
    return true;
  }

  /** Invariant 4b's bound: the deadline (Windows: or the last probe, if later) plus TIMEOUT_BOUND_MS. */
  timeoutBound(deadline: number): number {
    const from = isWindows ? Math.max(deadline, this.lastConnectionAt ?? 0) : deadline;
    return from + TIMEOUT_BOUND_MS;
  }

  evaluate(): void {
    this.evaluateData();
    this.evaluateLifecycle();
    this.evaluateDeadline();
  }

  locate(offset: number): string {
    let i = this.chunkStarts.length - 1;
    while (i > 0 && this.chunkStarts[i] > offset) i--;
    return `chunk ${i} (${this.chunks[i]?.length ?? 0} B) + ${offset - (this.chunkStarts[i] ?? 0)}`;
  }

  mismatch(got: Buffer, all: Buffer): string {
    if (got.length > all.length) return `${got.length} bytes, more than the ${all.length} written`;
    let i = 0;
    while (i < got.length && got[i] === all[i]) i++;
    const sample = got.subarray(i, i + 16);
    const found = sample.length >= 4 ? all.indexOf(sample) : -1;
    return (
      `${got.length} bytes, differing from the written stream at byte ${i} (${this.locate(i)}); ` +
      (found >= 0 ? `the bytes there are those written at ${found} (${this.locate(found)})` : 'the bytes there were never written')
    );
  }

  /** Invariant 1: one connection gets the bytes, in order, once. */
  evaluateData(): void {
    const all = Buffer.concat(this.chunks);
    const sessions = this.conns.filter((s) => s.okBytes > 0);
    if (sessions.length > 1) {
      this.fail('I1.one', `the sender wrote to ${sessions.length} connections: ${sessions.map((s) => `s${s.id} (${s.okBytes} B)`).join(', ')}`);
    }
    const readers = this.clients.filter((c) => c.bytes > 0);
    if (readers.length > 1) {
      this.fail('I1.one', `${readers.length} clients received bytes: ${readers.map((c) => `c${c.id} ${c.kind} (${c.bytes} B)`).join(', ')}`);
    }
    for (const s of sessions) {
      const got = Buffer.concat(s.ok);
      if (!isPrefix(got, all)) this.fail('I1.order', `s${s.id} was sent ${this.mismatch(got, all)}`);
    }
    for (const c of readers) {
      const got = Buffer.concat(c.chunks);
      if (!isPrefix(got, all)) this.fail('I1.order', `c${c.id} (${c.kind}) received ${this.mismatch(got, all)}`);
    }
    if (this.finishAt !== undefined && this.errors.length === 0) {
      if (all.length > 0) {
        const got = sessions.length === 1 ? Buffer.concat(sessions[0].ok) : Buffer.alloc(0);
        if (!got.equals(all)) {
          this.fail('I1.exact', `'finish' without an error, but the session's connection was sent ${got.length} of ${all.length} bytes`);
        }
      }
      for (const c of readers) {
        const got = Buffer.concat(c.chunks);
        if (c.sawEnd && !got.equals(all)) {
          this.fail('I1.exact', `'finish' without an error, but c${c.id} (${c.kind}) saw the end after ${got.length} of ${all.length} bytes`);
        }
      }
    }
  }

  /**
   * Invariant 3, plus: a rejected connect() emits no 'error', and every 'error' is a NamedPipeError. 'close' and
   * 'error' order is checked as they come.
   */
  evaluateLifecycle(): void {
    if (this.errors.length > 1) {
      this.fail('I3.error', `${this.errors.length} 'error' events: ${this.errors.map((e) => errText(e.err)).join('; ')}`);
    }
    if (this.closes.length !== 1) this.fail('I3.close', `'close' emitted ${this.closes.length} times`);
    for (const e of this.errors) {
      if (!(e.err instanceof NamedPipeError)) this.fail('I3.error', `'error' with something other than a NamedPipeError: ${errText(e.err)}`);
    }
    for (const w of this.writeCbs) {
      if (w.calls !== 1) this.fail('I3.callback', `the ${w.what} callback was called ${w.calls} times`);
    }
    const end = this.endCb;
    if (end !== undefined && end.calls !== 1 && !(end.calls === 0 && end.mayNotCome === true)) {
      this.fail('I3.callback', `the end() callback was called ${end.calls} times`);
    }
    if (this.connectResult === undefined) this.fail('I3.connect', 'connect() never settled');
    else if (this.connectResult.calls !== 1) this.fail('I3.connect', `connect() settled ${this.connectResult.calls} times`);
    if (this.finishedCb === undefined) this.fail('I3.finished', 'finished() never settled');
    else if (this.finishedCb.calls !== 1) this.fail('I3.finished', `finished() called back ${this.finishedCb.calls} times`);
    if (this.connectResult?.err !== undefined && this.errors.length > 0) {
      this.fail('I3.rejected', `connect() rejected (${errText(this.connectResult.err)}) and 'error' was emitted too (a rejected connect() emits none)`);
    }
  }

  /**
   * Invariant 4a's premise: the connections that stay (readers, lingering ones), connected before the deadline, held by
   * the host, and still there at `at`; undefined if "held" cannot be decided. It is decided without knowing which
   * accepted connection is which client: if every client started before the deadline that did not fail to connect was
   * accepted before it (as many accepts as such clients, none closed at once at the cap), each of them was held.
   */
  heldStaying(deadline: number, at: number): ClientRec[] | undefined {
    const started = this.clients.filter((c) => c.startedAt < deadline && c.connectError === undefined);
    const accepted = this.conns.filter((s) => s.acceptedAt < deadline);
    if (accepted.length !== started.length || accepted.some((s) => s.rejectedAtOnce)) return undefined;
    return started.filter((c) => (c.kind === 'reader' || c.kind === 'linger') && (c.leftAt === undefined || c.leftAt > at));
  }

  /** Invariant 4: the openTimeout. */
  evaluateDeadline(): void {
    const ms = this.seq.openTimeout;
    if (ms === undefined) return;
    const deadline = this.t0 + ms;
    const timedOut = this.timedOutAt();
    // (a) A connection that stays, held before the deadline, and nothing destroyed the sender: no ETIMEDOUT.
    if (timedOut !== undefined && (this.destroyCalledAt === undefined || this.destroyCalledAt > timedOut)) {
      const staying = this.heldStaying(deadline, timedOut);
      if (staying !== undefined && staying.length > 0) {
        this.fail(
          'I4.a',
          `ETIMEDOUT ${(timedOut - deadline).toFixed(1)} ms after the deadline, though ${staying.map((c) => `c${c.id} (${c.kind})`).join(', ')} connected before it, was held, and was still there`,
        );
      }
    }
    // (b) No connection was ever live, only probes that left: ETIMEDOUT within the bound, even under a steady probe stream.
    if (this.timeoutRequired()) {
      const bound = this.timeoutBound(deadline);
      const destroyedFirst = this.destroyCalledAt !== undefined && this.destroyCalledAt <= bound && (timedOut === undefined || this.destroyCalledAt < timedOut);
      if (!destroyedFirst) {
        const other = this.errors.find((e) => codeOf(e.err) !== 'ETIMEDOUT');
        if (timedOut === undefined) {
          this.fail('I4.b', `only probes that left at once, yet no ETIMEDOUT (${other !== undefined ? `failed ${errText(other.err)}` : this.finishAt !== undefined ? "'finish'" : 'still waiting'} instead)`);
        } else if (timedOut > bound) {
          this.fail('I4.b', `only probes that left at once: ETIMEDOUT came ${(timedOut - deadline).toFixed(1)} ms after the deadline`);
        } else if (!isWindows && (this.timeoutTurns ?? Infinity) > TIMEOUT_TURNS) {
          this.fail('I4.b', `only probes that left at once: ETIMEDOUT came ${this.timeoutTurns} event-loop turns after the deadline (at most ${TIMEOUT_TURNS})`);
        } else if (other !== undefined && other.at < timedOut) {
          this.fail('I4.b', `only probes that left at once, yet it failed ${errText(other.err)} first`);
        }
      }
    }
  }

  /** What this run reached, for NP_PROPERTY_STATS: shows which states the sequences actually exercise. */
  features(): string[] {
    const out: string[] = [];
    const first = (code: string | undefined): string => code ?? 'none';
    const failure = this.errors[0]?.err ?? this.connectResult?.err;
    const finishedOk = this.finishAt !== undefined && this.errors.length === 0;
    out.push(`outcome: ${finishedOk ? 'finish' : failure !== undefined ? `failed ${first(codeOf(failure))}` : 'destroyed by the test'}`);
    out.push(`profile: ${this.seq.profile ?? '-'}`);
    if (this.destroyCalledAt !== undefined) out.push('destroy() called');
    if (this.connectResult?.err !== undefined) out.push('connect() rejected');
    if (this.commitAt !== undefined) out.push('session started');
    if (this.finishAt !== undefined && this.errors.length === 0 && this.written > 0) out.push('finished with data');
    if (this.finishAt !== undefined && this.written === 0) out.push('finished empty (an empty end() may end a probe that left)');
    if (this.sessionOnFallback) out.push('session on a connection that had ended its side (fallback)');
    if (this.maxHeld > 8) out.push('host held more than 8');
    if (this.maxHeld >= MAX_HELD) out.push(`host held ${MAX_HELD} (the cap)`);
    if (this.conns.some((s) => s.rejectedAtOnce)) out.push('a connection closed at once');
    if (this.conns.some((s) => s.failed.length > 0 && s !== this.session)) out.push('a first byte failed (probe dropped)');
    if (this.clients.filter((c) => c.bytes > 0).length === 1) out.push('a client received data');
    const ms = this.seq.openTimeout;
    if (ms !== undefined) {
      const deadline = this.t0 + ms;
      const overAt = Math.min(this.errors[0]?.at ?? Infinity, this.closes[0] ?? Infinity, this.connectResult?.err !== undefined ? this.connectResult.at : Infinity);
      if (this.timedOutAt() !== undefined) out.push('ETIMEDOUT');
      const staying = this.heldStaying(deadline, deadline);
      const openAtDeadline = overAt > deadline && (this.destroyCalledAt ?? Infinity) > deadline && (this.commitAt ?? Infinity) > deadline;
      if (openAtDeadline && staying !== undefined && staying.length > 0) {
        out.push('4a checked: deadline passed before any session, with a held connection that stays');
        const left = staying.filter((c) => c.leftAt !== undefined && c.leftAt < overAt && c.leftAt < (this.commitAt ?? Infinity));
        if (left.length > 0) out.push('a connection held at the deadline left before any session');
      }
      if (this.timeoutRequired()) {
        out.push('4b checked: only probes that left at once');
        if (this.conns.some((s) => s.acceptedAt > deadline)) out.push('4b: probes still arriving after the deadline');
        if ((this.timeoutTurns ?? 0) > 0) out.push('4b: ETIMEDOUT deferred past the deadline');
      }
    }
    if (this.seq.finale === 'drain' && this.endCalledAt !== undefined && this.destroyCalledAt === undefined) out.push('5 checked: drained after end()');
    return out;
  }

  report(): string {
    const lines = [
      `seed ${this.seq.seed} (replay: NP_PROPERTY_SEED=${this.seq.seed}${process.platform === 'win32' ? ', on Windows' : ''})`,
      `sequence: ${showSequence(this.seq)}`,
      `json: ${JSON.stringify(this.seq)}`,
      'violated:',
      ...this.failures.map((f) => `  ${f.id}: ${f.msg}`),
      `trace (${this.trace.length > 120 ? `last 120 of ${this.trace.length}` : this.trace.length} lines, ms since start):`,
      ...this.trace.slice(-120).map((l) => `  ${l}`),
    ];
    return lines.join('\n');
  }
}

async function runOnce(seq: Sequence): Promise<Trial> {
  const trial = new Trial(seq);
  await trial.run();
  return trial;
}

/**
 * Delta debugging (ddmin) over the events, keeping the rest of the sequence: the smallest list of events (1-minimal)
 * that still fails with invariant `id`. A candidate counts as failing if one of `tries` runs fails that way.
 */
async function shrink(seq: Sequence, id: string, tries = 2): Promise<Sequence> {
  const fails = async (events: Ev[]): Promise<boolean> => {
    for (let i = 0; i < tries; i++) {
      const trial = await runOnce({ ...seq, events });
      if (trial.failures.some((f) => f.id === id)) return true;
    }
    return false;
  };
  let cur = seq.events;
  let n = 2;
  while (cur.length >= 2) {
    const size = Math.ceil(cur.length / n);
    let reduced = false;
    for (let i = 0; i < n && !reduced; i++) {
      const complement = [...cur.slice(0, i * size), ...cur.slice((i + 1) * size)];
      if (complement.length > 0 && complement.length < cur.length && (await fails(complement))) {
        cur = complement;
        n = Math.max(n - 1, 2);
        reduced = true;
      }
    }
    if (!reduced) {
      if (n >= cur.length) break;
      n = Math.min(cur.length, n * 2);
    }
  }
  // one event at a time, until none can go
  for (let i = cur.length - 1; i >= 0 && cur.length > 1; i--) {
    const without = [...cur.slice(0, i), ...cur.slice(i + 1)];
    if (await fails(without)) cur = without;
  }
  return { ...seq, events: cur };
}

/** NP_PROPERTY_STATS=1: how many runs reached each feature (printed by a last test). */
const stats = new Map<string, number>();
let statRuns = 0;

async function check(seq: Sequence): Promise<void> {
  const trial = await runOnce(seq);
  statRuns++;
  for (const f of trial.features()) stats.set(f, (stats.get(f) ?? 0) + 1);
  if (trial.failures.length === 0) return;
  let message = `property violated\n${trial.report()}`;
  if (process.env.NP_PROPERTY_SHRINK === '1') {
    const min = await shrink(seq, trial.failures[0].id);
    const again = await runOnce(min);
    message += `\n\nshrunk for ${trial.failures[0].id} to ${min.events.length} of ${seq.events.length} events:\n${again.report()}`;
  }
  assert.fail(message);
}

function seeds(): readonly number[] {
  const one = process.env.NP_PROPERTY_SEED;
  if (one !== undefined && one !== '') return [Number(one)];
  const runs = process.env.NP_PROPERTY_RUNS;
  if (runs === undefined || runs === '') return DEFAULT_SEEDS;
  const first = Number(process.env.NP_PROPERTY_FIRST ?? 1);
  return Array.from({ length: Number(runs) }, (_, i) => first + i);
}

function replayed(): Sequence | undefined {
  const raw = process.env.NP_PROPERTY_REPLAY;
  if (raw === undefined || raw === '') return undefined;
  return JSON.parse(raw.startsWith('@') ? fs.readFileSync(raw.slice(1), 'utf8') : raw) as Sequence;
}

// shrinking re-runs a sequence many times: no per-test timeout then
const timeout = process.env.NP_PROPERTY_SHRINK === '1' ? Infinity : 60_000;

describe(`socket-host Sender, seeded random sequences (${isWindows ? 'named pipe' : 'Unix socket'})`, () => {
  const replay = replayed();
  if (replay !== undefined) {
    test(`replay of seed ${replay.seed}: ${replay.events.length} events`, { timeout }, () => check(replay));
    return;
  }
  for (const seed of seeds()) {
    test(`seed ${seed}`, { timeout }, () => check(generate(seed)));
  }
  if (seeds() === DEFAULT_SEEDS) {
    for (const seq of FIXED_SEQUENCES) {
      const halfClose = isWindows && seq.events.some((e) => e.t === 'half');
      test(seq.name, { timeout, skip: halfClose && 'named pipes have no half-close' }, () => check(seq));
    }
  }
  if (process.env.NP_PROPERTY_STATS === '1') {
    test('statistics', (t) => {
      const rows = [...stats].sort((a, b) => b[1] - a[1]).map(([f, n]) => `${String(n).padStart(6)}  ${f}`);
      t.diagnostic(`${statRuns} runs\n${rows.join('\n')}`);
    });
  }
});
