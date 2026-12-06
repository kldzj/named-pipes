import * as fs from 'node:fs';
import { resolve } from 'node:path';
import { finished } from 'node:stream';
import { waitForPredecessor, type EndpointOptions } from './endpoint';
import { Receiver } from './receiver';
import { Sender } from './sender';
import { checkMode, checkPath } from './validate';

/** `\\.\pipe\` or `\\?\pipe\`, in any case: what a Windows named pipe's path starts with. */
const WINDOWS_PIPE_PREFIX = /^\\\\[.?]\\pipe\\/i;

/** The name of a Windows pipe path without its `\\.\pipe\` / `\\?\pipe\` prefix; undefined if it has none. */
export function windowsPipeName(path: string): string | undefined {
  const prefix = WINDOWS_PIPE_PREFIX.exec(path);
  return prefix === null ? undefined : path.slice(prefix[0].length);
}

/**
 * A Windows pipe name folded for a case-insensitive comparison the way Windows does it: each UTF-16 unit to its simple
 * uppercase, so the length never changes. `toUpperCase()` alone turns 'ß' into 'SS', which would let a different,
 * longer name match ('straße' and 'STRASSE', or 'ßs' and 'sß').
 */
function foldPipeName(name: string): string {
  let out = '';
  for (let i = 0; i < name.length; i++) {
    const unit = name[i];
    const upper = unit.toUpperCase();
    out += upper.length === 1 ? upper : unit;
  }
  return out;
}

/** Whether two Windows pipe names (without the `\\.\pipe\` prefix) name the same pipe: case-insensitive, same length. */
export function samePipeName(a: string, b: string): boolean {
  return a.length === b.length && foldPipeName(a) === foldPipeName(b);
}

/**
 * Resolves once `endpoint` has closed (at once if it already has). Waits through `finished()`, registered now: it adds
 * no `'error'` listener, and it does not depend on a `'close'` listener registered earlier, which the caller may have
 * removed (`removeAllListeners('close')`).
 */
function closed(endpoint: Sender | Receiver): Promise<void> {
  return new Promise((resolve) => {
    let cleanup: (() => void) | undefined;
    cleanup = finished(endpoint, { error: false }, () => {
      cleanup?.();
      resolve();
    });
  });
}

function alreadyLive(role: 'sender' | 'receiver', method: string): TypeError {
  const err = new TypeError(
    `a ${role} for this pipe is already live; destroy it first or call ${method}() without options`,
  );
  return Object.assign(err, { code: 'ERR_INVALID_ARG_VALUE' });
}

/**
 * A named pipe's path: a FIFO on Unix, a named pipe (`\\.\pipe\...`) on Windows, or a Unix-domain socket with
 * `transport: 'socket'`. On its own it creates nothing; its endpoints do: `createSender()` (hosts the pipe by default)
 * and `createReceiver()` (joins it by default). A pipe has at most one live sender and one live receiver at a time,
 * and can serve several sessions one after another.
 */
export class NamedPipe {
  readonly #path: string;
  readonly #mode: number;
  #sender: Sender | undefined;
  #receiver: Receiver | undefined;
  /** Every endpoint this pipe made that has not closed yet, of either role. */
  readonly #unclosed = new Set<Sender | Receiver>();

  /**
   * @param path Unix: a file path, resolved against the working directory. Windows: the pipe's full name
   * (`\\.\pipe\name`), kept as given. `createNamedPipe()` applies the naming rules for you.
   * @param mode Permission bits for a pipe an endpoint creates (default `0o600`; FIFOs and Unix sockets only).
   * @throws TypeError for an empty path, one with a NUL byte, or a mode that is not an integer from 0 to 0o7777.
   */
  constructor(path: string, mode: number = 0o600) {
    checkPath('The path', path);
    checkMode('The mode', mode);
    this.#path = process.platform === 'win32' ? path : resolve(path);
    this.#mode = mode;
  }

  get path(): string {
    return this.#path;
  }

  get mode(): number {
    return this.#mode;
  }

  /**
   * Whether the pipe is there now, without touching it. Unix: the path is a FIFO or a socket (`lstat`). Windows: the
   * name is listed in `\\.\pipe\` (on Windows, `fs.stat()`/`existsSync()` on a pipe path would connect to it and use
   * up the server's connection). Never throws.
   */
  exists(): boolean {
    if (process.platform === 'win32') {
      const name = windowsPipeName(this.#path);
      if (name === undefined) return false;
      try {
        // pipe names are case-insensitive
        return fs.readdirSync('\\\\.\\pipe\\').some((entry) => samePipeName(entry, name));
      } catch {
        return false;
      }
    }
    try {
      const st = fs.lstatSync(this.#path, { throwIfNoEntry: false });
      return st !== undefined && (st.isFIFO() || st.isSocket());
    } catch {
      return false;
    }
  }

  /**
   * The live sender of this pipe (not destroyed), or a new one. Options configure a new sender only: passing them
   * while one is live throws a TypeError. A new one waits inside connect() for every endpoint of this pipe that is
   * destroyed but has not closed yet when connect() is called, of either role.
   */
  createSender(opts?: EndpointOptions): Sender {
    const live = this.#sender;
    if (live !== undefined && !live.destroyed) {
      if (opts !== undefined) throw alreadyLive('sender', 'createSender');
      return live;
    }
    const sender = this.#track(new Sender(this, opts));
    this.#sender = sender;
    return sender;
  }

  /**
   * The live receiver of this pipe (not destroyed), or a new one. Options configure a new receiver only: passing them
   * while one is live throws a TypeError. A new one waits inside connect() for every endpoint of this pipe that is
   * destroyed but has not closed yet when connect() is called, of either role.
   */
  createReceiver(opts?: EndpointOptions): Receiver {
    const live = this.#receiver;
    if (live !== undefined && !live.destroyed) {
      if (opts !== undefined) throw alreadyLive('receiver', 'createReceiver');
      return live;
    }
    const receiver = this.#track(new Receiver(this, opts));
    this.#receiver = receiver;
    return receiver;
  }

  /**
   * Destroys this pipe's endpoints (the live sender and receiver, and any earlier one still closing) and resolves with
   * the pipe once all have closed (a pipe they host is removed by then). Never rejects; calling it again is harmless.
   * The pipe stays usable: `createSender()` and `createReceiver()` afterwards make fresh endpoints. A path this pipe's
   * endpoints did not create is left alone.
   */
  async destroy(): Promise<this> {
    const closing: Promise<void>[] = [];
    for (const endpoint of new Set([this.#sender, this.#receiver, ...this.#unclosed])) {
      if (endpoint === undefined) continue;
      endpoint.destroy();
      closing.push(closed(endpoint));
    }
    await Promise.all(closing);
    return this;
  }

  /**
   * Registers `endpoint`, new, until it closes, and makes it wait inside connect() for every endpoint of this pipe
   * that is destroyed but has not closed: it may still be removing a FIFO it made, whatever its role, and the
   * new one would otherwise race it for the path (EEXIST, or a FIFO removed under it). Which ones is decided when
   * its connect() runs, so one that was still live when this endpoint was made, and has been destroyed since, counts.
   */
  #track<T extends Sender | Receiver>(endpoint: T): T {
    waitForPredecessor(endpoint, () => {
      const closing = [...this.#unclosed].filter((other) => other !== endpoint && other.destroyed && !other.closed);
      return closing.length === 0 ? undefined : Promise.all(closing.map(closed)).then(() => undefined);
    });
    this.#unclosed.add(endpoint);
    void closed(endpoint).then(() => this.#unclosed.delete(endpoint));
    return endpoint;
  }
}
