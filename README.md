# @kldzj/named-pipes

Stream bytes between Node.js and another process, such as a shell command, a second Node process or ffmpeg, through a
named pipe (a FIFO on Linux and macOS, a named pipe on Windows). The writing end is a standard `Writable` and the
reading end a standard `Readable`, so `pipeline()`, backpressure, end-of-stream and errors work the way they do for any
Node stream.

Why a named pipe? A tool's stdin and stdout give you one input and one output. A named pipe is a path, so a tool can
take as many as it needs, such as raw video on one pipe and raw audio on another, and any program that can open a file
can use one, even a program you did not start yourself. A Unix socket has a path too, but programs such as `cat` and
`sort` fail to open one. When both ends are your own code and you need two-way traffic or several clients, Node's `net`
module is the simpler choice.

Node.js 22 or later · no dependencies · TypeScript types included · Linux, macOS and Windows ([platform notes](#platform-notes))

- [Install](#install)
- [Quick start](#quick-start)
- [Recipes](#recipes)
- [ffmpeg recipes](#ffmpeg-recipes)
- [How it works](#how-it-works)
- [API](#api)
- [Platform notes](#platform-notes)
- [Security](#security)
- [Debugging](#debugging)
- [Migrating from v2](#migrating-from-v2)

## Install

```sh
npm install @kldzj/named-pipes
pnpm add @kldzj/named-pipes
yarn add @kldzj/named-pipes
bun add @kldzj/named-pipes
```

For TypeScript, install `@types/node`. With TypeScript 6.0 or later, include `"node"` in `compilerOptions.types` in your
`tsconfig.json`.

## Quick start

A sender and a receiver in one process, to show the shape of the API. Usually the other end is another program.

```ts
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { createNamedPipe } from '@kldzj/named-pipes';

const pipe = createNamedPipe();                         // a fresh random path; nothing exists yet
const sender = await pipe.createSender().connect();     // creates the pipe
const receiver = await pipe.createReceiver().connect(); // opens it

const [, received] = await Promise.all([
  pipeline(Readable.from(['hello ', 'world']), sender), // the source ends → the receiver gets end-of-stream
  text(receiver),
]);
console.log(received); // hello world
// Both endpoints have closed, and the sender has removed the pipe it created.
```

The examples are TypeScript, written as ES modules with top-level `await`. For JavaScript, drop the type annotations;
for CommonJS, use `require()` and wrap the code in an `async` function.

## Recipes

### Node → Node: two processes that start in either order

Two processes started separately, such as two services or programs in two terminals, share no stdin or stdout. When
data flows one way between them, a named pipe fits better than a `net` connection, because a `net` client that starts
before its server fails to connect. With `create: 'auto'` on both ends, either process can start first
([Who creates the pipe](#who-creates-the-pipe-create)).

The producer writes three events, one JSON document per line, because a pipe has no message boundaries:

```ts
import { pipeline } from 'node:stream/promises';
import { createNamedPipe } from '@kldzj/named-pipes';

const events = [{ type: 'started' }, { type: 'progress', percent: 50 }, { type: 'done' }];

const pipe = createNamedPipe('my-app-events');                          // the same name in both processes
try {
  const sender = await pipe.createSender({ create: 'auto' }).connect(); // creates the pipe, or joins the consumer's
  await pipeline(events.map((event) => JSON.stringify(event) + '\n'), sender);
} finally {
  await pipe.destroy();
}
```

The consumer prints each event as it arrives:

```ts
import { createInterface } from 'node:readline';
import { createNamedPipe } from '@kldzj/named-pipes';

const pipe = createNamedPipe('my-app-events');
try {
  const receiver = await pipe.createReceiver({ create: 'auto' }).connect(); // creates the pipe, or joins the producer's
  for await (const line of createInterface({ input: receiver })) console.log(JSON.parse(line));
} finally {
  await pipe.destroy();
}
```

The consumer prints each event and exits at end-of-stream, after the producer has closed its end. The producer exits
when its stream finishes. On Linux and macOS that happens once the OS has taken the events, which can be before the
consumer has read them; on Windows it happens once the consumer has read them ([Platform notes](#platform-notes)). The
recipe runs unchanged on all three.

On Linux and macOS, both processes must run as the same user ([Security](#security)) and resolve the same path. A
plain name such as `'my-app-events'` is a file in `os.tmpdir()`, so processes with different temp folders (another
`TMPDIR`, a systemd service with `PrivateTmp=`, a container) each create a pipe of their own and wait forever. Give
them the same absolute path instead, in a folder that both can reach and only your user can write to.

### Node → diff: compare two texts

`diff` compares two files, and stdin can stand in for only one of them. Node writes both texts into pipes and `diff`
reads them by path, so neither has to be saved to a file first:

```ts
import { spawn, type ChildProcess } from 'node:child_process';
import { text } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { createNamedPipe } from '@kldzj/named-pipes';

// diff exits 0 when the texts are the same, 1 when they differ and 2 on trouble
const exitOk = (child: ChildProcess) =>
  new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => (code === 0 || code === 1 ? resolve() : reject(new Error(`diff exited (${code ?? signal})`))));
  });

// Your texts: any Iterable, AsyncIterable or Readable of strings or Buffers
const before = ['host = localhost\n', 'port = 8080\n'];
const after = ['host = localhost\n', 'port = 8443\n', 'tls = on\n'];

const a = createNamedPipe();
const b = createNamedPipe();
try {
  const [senderA, senderB] = await Promise.all([a.createSender().connect(), b.createSender().connect()]);
  const diff = spawn('diff', ['-u', '--label', 'before', '--label', 'after', a.path, b.path], { stdio: ['ignore', 'pipe', 'inherit'] });
  // diff can exit without opening a pipe (with --version, for example): fail the senders instead of waiting
  diff.once('exit', (code, signal) => {
    for (const s of [senderA, senderB]) if (!s.writableFinished) s.destroy(new Error(`diff exited (${code ?? signal})`));
  });
  const [, , patch] = await Promise.all([pipeline(before, senderA), pipeline(after, senderB), text(diff.stdout), exitOk(diff)]);
  process.stdout.write(patch);
} finally {
  await Promise.all([a.destroy(), b.destroy()]);
}
```

It prints:

```diff
--- before
+++ after
@@ -1,2 +1,3 @@
 host = localhost
-port = 8080
+port = 8443
+tls = on
```

Windows has no `diff`, so this recipe is for Linux and macOS.

### What each part is for

The diff recipe and the [ffmpeg recipes](#ffmpeg-recipes) start the program they talk to, and share these parts.

- `connect()` comes before `spawn()`, so that the pipe exists when the program opens its path. `connect()` does not
  wait for the program; a sender buffers writes until the program opens its end.
- `exitOk()` tells a crash from a normal finish. When a program crashes, its output simply ends, as it does when the
  program finishes, so only the exit code tells them apart. `exitOk()` also rejects when the program cannot start
  (`ENOENT` when it is not installed). Create it right after `spawn()`, with no `await` in between, because `'exit'`
  is not replayed to listeners added later.
- The guard on `'exit'` is for recipes in which Node writes to the program. If the program exits successfully without
  ever opening the pipe (for example with `--version`), the sender would wait for a reader forever; the guard fails it
  instead.
- The `finally` destroys the endpoints and removes the pipes whatever goes wrong, even when `spawn()` throws. Without
  it, an endpoint still waiting for its peer would keep your process alive.
- In `stdio`, `'inherit'` sends the program's messages to your stderr. An output left at spawn's default, `'pipe'`,
  has to be read, as the diff recipe reads diff's output with `text()`; otherwise the program blocks once that buffer
  is full, and the transfer stalls.

## ffmpeg recipes

Each recipe is complete: copy it, replace the frames or the output file, and run it.
[What each part is for](#what-each-part-is-for) explains the parts they share with the diff recipe.

### Node → ffmpeg: feed it raw frames

```ts
import { spawn, type ChildProcess } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { createNamedPipe } from '@kldzj/named-pipes';

// ffmpeg's exit code, not the end of the stream, tells success from a crash
const exitOk = (child: ChildProcess) =>
  new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited (${code ?? signal})`))));
  });

// Your frames: any Iterable, AsyncIterable or Readable of Buffers. Here: 50 frames of 64×48 pixels, 3 bytes per pixel.
const frames = Array.from({ length: 50 }, (_, i) => Buffer.alloc(64 * 48 * 3, i * 5));

const pipe = createNamedPipe();
const sender = await pipe.createSender().connect();            // creates the FIFO / pipe server
try {
  const ff = spawn('ffmpeg', ['-nostdin', '-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '64x48', '-r', '25',
                              '-i', pipe.path, 'out.mp4'], { stdio: ['ignore', 'ignore', 'inherit'] });
  // ffmpeg can exit 0 without reading everything, or without opening the pipe: fail the sender instead of waiting
  ff.once('exit', (code, signal) => { if (!sender.writableFinished) sender.destroy(new Error(`ffmpeg exited (${code ?? signal})`)); });
  await Promise.all([pipeline(frames, sender), exitOk(ff)]);     // EOF → ffmpeg finalises; its exit code decides
} finally {
  await pipe.destroy();                                          // also when ffmpeg fails to start: nothing is left behind
}
```

### ffmpeg → Node: read what it produces

```ts
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createNamedPipe } from '@kldzj/named-pipes';

// ffmpeg's exit code, not the end of the stream, tells success from a crash
const exitOk = (child: ChildProcess) =>
  new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited (${code ?? signal})`))));
  });

const pipe = createNamedPipe();
const rx = await pipe.createReceiver({ create: true }).connect(); // creates the FIFO / pipe server
try {
  const ff = spawn('ffmpeg', ['-nostdin', '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x48:rate=25', '-t', '2',
                              '-f', 'mpegts', pipe.path], { stdio: ['ignore', 'ignore', 'inherit'] });
  await Promise.all([pipeline(rx, fs.createWriteStream('out.ts')), exitOk(ff)]);
} finally {
  await pipe.destroy();                                          // also when ffmpeg fails to start: nothing is left behind
}
```

The file stream stands in for whatever consumes the data, such as an HTTP response, a parser or an upload. By default
the receiver joins an existing pipe; here it must create it (`create: true`), because ffmpeg only opens paths.

Both recipes pass `-nostdin -y`. Without `-nostdin`, ffmpeg reads keyboard commands from stdin. Without `-y`, ffmpeg
asks before overwriting an existing output (an `out.mp4` from an earlier run; in ffmpeg → Node the pipe, which always
exists), then exits or hangs. `-loglevel error` keeps it quiet except for errors.

### ffmpeg tips

- **Use streamable formats.** A pipe cannot seek. Inputs: `rawvideo`, `s16le` (and other PCM formats), `mpegts`,
  `nut`, `matroska`. Outputs: `mpegts`, `nut`, `matroska`, `rawvideo`, or fragmented MP4 (`-f mp4 -movflags
  frag_keyframe+empty_moov`). Plain MP4 needs a seekable file, as with `out.mp4` above.
- **Describe raw input exactly.** ffmpeg cannot detect raw formats: `-f rawvideo -pix_fmt rgb24 -s 64x48 -r 25` for
  video (one frame = width × height × 3 bytes for `rgb24`), `-f s16le -ar 8000 -ac 1` for 16-bit mono audio at 8 kHz.
- **One pipe per input, all fed at once.** ffmpeg opens its inputs one after the other, so start every pipeline
  together and never wait for one pipe before feeding the next. Each sender buffers until ffmpeg opens its pipe:

  ```ts
  // imports, exitOk and frames as in the recipe; samples: your audio, as Buffers of 16-bit mono PCM at 8 kHz
  const video = createNamedPipe();
  const audio = createNamedPipe();
  try {
    const [videoSender, audioSender] = await Promise.all([video.createSender().connect(), audio.createSender().connect()]);
    const ff = spawn('ffmpeg', ['-nostdin', '-y', '-loglevel', 'error',
                                '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '64x48', '-r', '25', '-i', video.path,
                                '-f', 's16le', '-ar', '8000', '-ac', '1', '-i', audio.path,
                                'out.mkv'], { stdio: ['ignore', 'ignore', 'inherit'] });
    ff.once('exit', (code, signal) => {
      for (const s of [videoSender, audioSender]) if (!s.writableFinished) s.destroy(new Error(`ffmpeg exited (${code ?? signal})`));
    });
    await Promise.all([pipeline(frames, videoSender), pipeline(samples, audioSender), exitOk(ff)]);
  } finally {
    await Promise.all([video.destroy(), audio.destroy()]);
  }
  ```

- **Stopping early.** If you tell ffmpeg to stop before your source ends (`-frames:v 5`, `-t 2`), it closes the pipe
  while Node is still writing. The recipe then rejects with `EPIPE` (or the exit guard's `ffmpeg exited (0)`) although
  ffmpeg succeeded. Either stop your source at the same point, or treat those two errors as success when `exitOk(ff)`
  resolves.
- **Discard the output when the recipe rejects.** If your source fails partway, ffmpeg still sees a normal
  end-of-stream (a pipe cannot tell its reader "abort") and may write a truncated output that looks valid.
- **An ffmpeg that exits 0 without writing.** Options such as `-h` or `-version` make ffmpeg exit 0 without opening
  its output, and the receiver keeps waiting for data. Bound the wait with
  `createReceiver({ create: true, openTimeout: 10_000 })` (milliseconds until the first byte; then `ETIMEDOUT`) or with
  a `signal`.
- **On Windows** the recipes are the same: `pipe.path` is a `\\.\pipe\…` name, which ffmpeg opens like a file.

### Over a Unix socket instead of a FIFO

On Linux and macOS, ffmpeg can also connect to a Unix-domain socket through its `unix:` protocol, which needs no
`mkfifo` command. Pass `transport: 'socket'` and give ffmpeg `unix:<path>`; everything else is the recipe unchanged:

```ts
const pipe = createNamedPipe();
const sender = await pipe.createSender({ transport: 'socket' }).connect(); // Node hosts: by default ffmpeg's unix: connects as a client
try {
  const ff = spawn('ffmpeg', ['-nostdin', '-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '64x48', '-r', '25',
                              '-i', `unix:${pipe.path}`, 'out.mp4'], { stdio: ['ignore', 'ignore', 'inherit'] });
  ff.once('exit', (code, signal) => { if (!sender.writableFinished) sender.destroy(new Error(`ffmpeg exited (${code ?? signal})`)); });
  await Promise.all([pipeline(frames, sender), exitOk(ff)]);
} finally {
  await pipe.destroy();
}
```

For ffmpeg → Node, Node hosts too: `createReceiver({ create: true, transport: 'socket' })`. Keep the path short
([limits](#unix-sockets-transport-socket-on-linux-and-macos)).

## How it works

### One writer, one reader, one session

A `NamedPipe` is a path. A `Sender` writes into it and a `Receiver` reads from it. The other end can be this library,
in the same or another process, or any program that opens the path like a file: ffmpeg, `cat`, a shell redirect.

- One pipe carries one byte stream from one writer to one reader. There is no broadcast to several readers, and no
  message boundaries: consecutive writes can arrive merged or split, so frame the bytes yourself (raw video frames
  have a fixed size, which makes that easy).
- An endpoint serves one session, from `connect()` until it closes. For another session, call `createSender()` or
  `createReceiver()` again: once the old endpoint has closed, you get a fresh one.

### `connect()` and `'open'`

`connect()` resolves when the pipe is ready for the other side. It never waits for the other side, which is why
`await sender.connect()` followed by `spawn('ffmpeg', …)` works. When the other side actually attaches, the endpoint
emits `'open'` and its `state` becomes `'open'`. What "attaches" means:

| Endpoint | `'open'` means |
|---|---|
| Sender | the reader opened the FIFO or connected; a hosting sender waits a moment to tell a reader from a [probe](#hosting-a-named-pipe-or-unix-socket) |
| Receiver, FIFO | the first byte, or end-of-stream, arrived: a FIFO reader cannot see a writer that has opened the pipe but not written yet |
| Receiver hosting a pipe server or socket | the first byte arrived (a connection that leaves without sending anything is ignored as a [probe](#hosting-a-named-pipe-or-unix-socket)) |
| Receiver joining a pipe server or socket | it connected (before `await connect()` resumes, and `'open'` is [sticky](#events)) |

An endpoint waiting for its peer keeps the process alive, as an open server would. Nothing times out unless you ask
for it: there is no default timeout, because ffmpeg may open its later inputs long after the first. Bound the wait with
`openTimeout` or `signal` where you know a limit.

### Who creates the pipe: `create`

One endpoint *hosts* the pipe (creates it) and the other *joins* it. The `create` option decides which:

| `create` | Linux, macOS (FIFO) | Windows (named pipe), Unix socket |
|---|---|---|
| `true`: host | creates the FIFO; `EEXIST` if anything is at the path | starts a pipe server; `EADDRINUSE` if the name is taken |
| `false`: join | opens the existing FIFO; `ENOENT` if there is none | connects to the server; `ENOENT` if there is none |
| `'auto'` | hosts, or joins if the path already exists | hosts, or joins if the name is taken |

The sender hosts by default and the receiver joins, so with the defaults start the sender first: a receiver that
connects first gets `ENOENT`. To feed a tool, the sender hosts (the default). To read from a tool, the receiver must
host: `createReceiver({ create: true })`. Between two processes of yours that may start in either order, use
`create: 'auto'` on both.

### Writing, reading, end-of-stream and `EPIPE`

- Writes made before the reader attaches, even before `connect()`, are buffered in the sender. `write()` returns
  `false` above `highWaterMark`, as for any `Writable`, so `pipeline()` waits. Nothing is sent until you call
  `connect()`.
- Once the reader is attached, the OS pipe applies backpressure: a slow reader slows the writer down, and nothing
  piles up in memory.
- A receiver keeps data that arrives before you read it: it stops reading at `highWaterMark`, and the pipe holds the
  writer back. Nothing is lost. `on('data')`, `pipe()`, `pipeline()` and `for await` all work.
- `sender.end()` gives the reader end-of-stream (`'end'`). It first waits for a reader to attach.
- If the reader goes away, the sender's next write fails with `EPIPE`, so `pipeline()` rejects. `end()` after the
  reader left finishes without an error.
- A sender's success (a write callback, `'finish'`, a resolved `pipeline()`) means the OS took the bytes, not that the
  reader consumed them. If delivery matters, acknowledge it in your own protocol.
- Whatever the pipe, a writer that crashes usually looks exactly like one that finished: the OS closes its end, and
  the receiver gets a normal end-of-stream. That is why the recipes that start a program check its exit code. Only a
  reset connection (a socket writer that aborts the connection instead of closing it) makes the receiver fail with
  `EPIPE`.
- A connection failure rejects `connect()` and destroys the endpoint. The stream doesn't emit the same error.
  Once connected, errors surface on the stream (`'error'`, then `'close'`), where `pipeline()` sees them.
  If you call `destroy(err)` while connecting, the stream emits your `err` and `connect()` rejects with
  `ERR_STREAM_DESTROYED`.

### Cleanup

- Only the endpoint that created a pipe removes it, when that endpoint closes for any reason: finished, failed or
  destroyed. A FIFO is removed only if it is still the same FIFO the endpoint created; a file someone else put at the
  path is left alone. Joining endpoints never remove anything.
- `endpoint.destroy()` is synchronous, like any stream's: it discards buffered data and removes a FIFO the endpoint
  created (one that `connect()` was still creating is removed before the endpoint's `'close'`).
  `await pipe.destroy()` destroys the pipe's endpoints and resolves once they have closed and removed what they
  created.
- ffmpeg, `cat` and shell redirects open a FIFO with a blocking `open()` that waits for the other end. If the endpoint
  that created the FIFO goes away, or your process exits normally, while such a program is still waiting to open it,
  the program is released: it sees an empty stream or `EPIPE` and exits instead of hanging.
- When the process exits normally (including `process.exit()`), FIFOs it still hosts are removed. A process killed by
  a signal (SIGKILL, or SIGINT/SIGTERM without a handler) leaves them behind, and the next run with the same fixed
  name fails with `EEXIST`. Let `createNamedPipe()` pick a random name, use `create: 'auto'`, or handle the signal and
  destroy your endpoints.
- A Unix socket's file is removed once the first byte has passed (the host then stops accepting connections) or when
  the endpoint closes, so `pipe.exists()` is false while data flows. A process that exits while still hosting one
  leaves the file behind: the next host fails with `EADDRINUSE` and a joiner with `ECONNREFUSED`. It is never removed
  for you, because it may belong to a live process. Windows removes named pipes itself.

## API

```ts
import {
  createNamedPipe, NamedPipe, Sender, Receiver, NamedPipeError, mkfifo,
  type EndpointOptions, type State, type CreateMode,
} from '@kldzj/named-pipes';
```

### `createNamedPipe(name?: string, mode?: number): NamedPipe`

Returns a `NamedPipe` for a path. It creates nothing; its endpoints do, on `connect()`.

- No name (or `''`): a random 16-hex-digit name.
- Linux, macOS: a name without `/` becomes `<os.tmpdir()>/pipe-<name>`. A name with `/` is a path, resolved against the
  working directory with `path.resolve()`.
- Windows: `\\.\pipe\<name>`, with every `:` removed. A name that already starts with `\\.\pipe\` or `\\?\pipe\` is kept
  as it is.
- `mode`: permission bits for a FIFO or Unix socket an endpoint creates; default `0o600`.
- Throws a `TypeError` for a name that is not a string or contains a NUL byte, or a mode that is not an integer from 0
  to `0o7777`.

### `class NamedPipe`

- `new NamedPipe(path: string, mode = 0o600)`: the same without the naming rules. On Linux and macOS the path is
  resolved against the working directory; on Windows it must be the full `\\.\pipe\…` name.
- `path: string`, `mode: number`: read-only.
- `exists(): boolean`: whether the pipe is there now, without touching it. Linux, macOS: a FIFO or a socket is at the
  path (checked with `lstat`, never opened). Windows: the name is listed in `\\.\pipe\` (case-insensitive). Never
  throws. On Windows, use this instead of `fs.existsSync()` (see [Windows](#windows)).
- `createSender(opts?: EndpointOptions): Sender`: the pipe's live sender if it has one, else a new one. Passing options
  while one is live throws a `TypeError`. A pipe has at most one live sender and one live receiver at a time. A new
  one's `connect()` first waits for any earlier endpoint of the pipe that is still closing.
- `createReceiver(opts?: EndpointOptions): Receiver`: the same for the receiver.
- `destroy(): Promise<this>`: destroys the live sender and receiver, and any earlier endpoint of the pipe that is still
  closing, and resolves once all have closed (a pipe they created is removed by then). Never rejects; calling it again
  is harmless; the pipe stays usable. It does not know about endpoints made with `new Sender(…)` or `new Receiver(…)`.

### `class Sender extends Writable`

The writing end. Write to it, `end()` it, or use it as the last stream of a `pipeline()`.

- `connect(): Promise<this>`: creates or joins the pipe (see `create`) and resolves once a reader can open it, without
  waiting for one. Returns the same promise on every call. If it rejects (`EEXIST`, `ENOENT`, `ETIMEDOUT`,
  `ABORT_ERR`, …), the sender is destroyed without emitting that error on the stream.
- `state: State`, `isConnected(): boolean`: `isConnected()` is true in the `'waiting'` and `'open'` states, including
  inside a `'connected'` listener.
- `getPipe(): NamedPipe`.
- `destroy(err?)` discards buffered data and removes a pipe the sender created. To cancel a transfer and make
  `pipeline()` and `finished()` reject, pass an error. With an empty source, a plain `destroy()` after `end()` can
  let both resolve even before the sender emits `'finish'`.
- `new Sender(pipe: NamedPipe, opts?: EndpointOptions)`: also possible; prefer `pipe.createSender()`.

### `class Receiver extends Readable`

The reading end. Read it with `for await`, `on('data')`, `pipe()` or as the first stream of a `pipeline()`. It
produces `Buffer`s; call `setEncoding('utf8')` for text (characters split across reads arrive intact).

- `connect(): Promise<this>`: creates or joins the pipe and resolves once a writer can open it, without waiting for
  one. Same rules as the sender's. If `connect()` rejects and the receiver closes without a stream error, a
  `pipeline()` already reading from it fails with `ERR_STREAM_PREMATURE_CLOSE`. Check the rejection from `connect()`
  for the cause. If you call `destroy(err)`, the pipeline receives `err`.
- `state`, `isConnected()`, `getPipe()`, `destroy(err?)`, `new Receiver(pipe, opts?)`: as for the sender.

### `EndpointOptions`

| Option | Type | Default | Meaning |
|---|---|---|---|
| `create` | `boolean \| 'auto'` | sender `true`, receiver `false` | host or join the pipe ([table](#who-creates-the-pipe-create)) |
| `openTimeout` | `number` (ms) | none | from `connect()` until `'open'`, then `ETIMEDOUT` (for a hosting sender, see [hosting](#hosting-a-named-pipe-or-unix-socket)). At most 2147483647 |
| `signal` | `AbortSignal` | none | aborts connecting, waiting and the transfer with `ABORT_ERR`. Already aborted when `connect()` is called: `connect()` rejects |
| `highWaterMark` | `number` | Node's default | the stream's buffer size |
| `transport` | `'fifo' \| 'socket'` | `'socket'` on Windows, else `'fifo'` | `'socket'` on Linux or macOS: a Unix-domain socket |

Invalid options throw a `TypeError` (code `ERR_INVALID_ARG_VALUE`) when the endpoint is created. If the `openTimeout`
expires, the `signal` aborts or you call `destroy()` while `connect()` is pending, `connect()` rejects at once. Once
`connect()` has resolved, an expiring timeout or an abort destroys the endpoint with the error (`'error'`, then
`'close'`).

### Events

Besides the standard stream events (`'drain'`, `'finish'`, `'error'`, `'close'` on a sender; `'data'`, `'readable'`,
`'end'`, `'error'`, `'close'` on a receiver):

| Event | On | When |
|---|---|---|
| `'connected'` | Sender | the pipe is ready, just before `connect()` resolves |
| `'connect'` | Receiver | the pipe is ready, just before `connect()` resolves |
| `'open'` | both | the other side attached ([what that means](#connect-and-open)) |

These three are *sticky*: a listener added after the event, while the endpoint is still connected (`'open'`: still
open), is called once on the next tick. So `await endpoint.connect()` followed by `endpoint.once('open', …)` never
misses it. The names `'connected'` and `'connect'` are kept from v2.

Aborting during the original `'connected'` or `'connect'` event, or in a microtask queued directly by that listener,
rejects `connect()`. Aborting from `'open'` or a replayed event emits a stream `'error'` instead.

### `State`

`'idle'` → `connect()` → `'connecting'` → pipe ready → `'waiting'` → peer attached → `'open'` → `'closed'`. Any
state can go straight to `'closed'` (destroyed, failed, timed out, aborted); `'closed'` is final.

### `NamedPipeError`

Every error from the pipe itself (creating, opening or connecting to it, the other side leaving, timeouts, aborts) is
a `NamedPipeError` with `code: string`, `path?: string`, `syscall?: string` and `cause` (the original error, if any).
Its `name` is `'NamedPipeError'`, or `'AbortError'` for `ABORT_ERR`. Invalid arguments are the exception: they throw a
`TypeError` (`mkfifo()` rejects with one). Errors from Node's own stream machinery, such as
`ERR_STREAM_WRITE_AFTER_END` or an invalid `highWaterMark`, and an error you pass to `destroy(err)` reach you
unchanged.

| Code | What happened | What to do |
|---|---|---|
| `EEXIST` | `create: true`, but something is at the path, often a FIFO left by a killed run | use a random name, `create: 'auto'`, or remove the file |
| `ENOENT` | joining, and there is no pipe; often the receiver connected before the sender | start the hosting side first, or use `create: 'auto'` |
| `EADDRINUSE` | hosting a named pipe or Unix socket whose name is taken, or whose socket file is stale | pick another name; remove a stale socket file |
| `ECONNREFUSED` | joining a Unix socket nobody listens on: a stale socket file, or a host that was just closing | remove the socket file if its host is gone; otherwise join again once a host listens |
| `EACCES` | no permission for the path or its directory; a Unix socket host also reports a missing directory this way (a FIFO host gets `ENOENT`) | check the mode, and that the directory exists |
| `ERR_NOT_A_FIFO` | the path exists but is not a FIFO (a symlink is not followed) | use another path |
| `ENOTSOCK` | joining a Unix socket, but the path is not a socket (a symlink is not followed) | use another path |
| `ERR_UNSAFE_PIPE` | refused to join a pipe another user may have planted, or one that changed while connecting; rarely, a Unix socket host whose new socket file was replaced before its mode was set | see [Security](#security); for a Unix socket that disappeared right after connecting, [Unix sockets](#unix-sockets-transport-socket-on-linux-and-macos) |
| `EPIPE` | sender: the reader left before everything was written. Receiver: the writer reset the connection | for ffmpeg, check its exit code |
| `ETIMEDOUT` | `openTimeout` passed before the other side attached, or (Windows) a busy pipe stayed busy for 30 s | |
| `ABORT_ERR` | your `signal` aborted (`name` is `'AbortError'`) | |
| `ERR_STREAM_DESTROYED` | the endpoint was destroyed, for example while `connect()` was pending | |
| `EINVAL` | a Unix socket path is too long | use a shorter path |
| `ERR_MKFIFO_UNAVAILABLE` | the `mkfifo` command is not on the `PATH` | install it (coreutils on Linux) |
| `ERR_MKFIFO_FAILED` | `mkfifo` failed for another reason (its message is included) | |
| `ERR_UNSUPPORTED_PLATFORM` | a FIFO on Windows (`transport: 'fifo'`, `FIFOSender`, `mkfifo()`) | use the default transport |
| `ERR_UNKNOWN`, `ERR_INVALID_STATE` | should not happen | please open an issue |
| `ERR_INVALID_ARG_VALUE` | not a `NamedPipeError` but a `TypeError`: an invalid argument or option | fix the call |

Other system errors keep their own `code`, still as a `NamedPipeError`.

### `mkfifo(path: string, mode = 0o600): Promise<void>`

Creates a FIFO with exactly `mode`, using the system's `mkfifo` command. Never replaces an existing path (`EEXIST`).
Other rejections: `EACCES`, `ENOENT`, `ERR_MKFIFO_UNAVAILABLE`, `ERR_MKFIFO_FAILED`; on Windows
`ERR_UNSUPPORTED_PLATFORM`.
An empty path, one with a NUL byte, or a mode that is not an integer from 0 to `0o7777` rejects with a `TypeError`
(`ERR_INVALID_ARG_VALUE`).
Endpoints call it for you; you only need it to create a FIFO yourself.

### Deprecated

- `FIFOSender`, `FIFOReceiver`, `SocketSender`, `SocketReceiver`: v2's classes, now a `Sender` or `Receiver` with the
  transport fixed (`'fifo'` or `'socket'`). A different `transport` option throws a `TypeError`. Use
  `pipe.createSender({ transport })` instead. Endpoints made with these constructors are not tracked by
  `pipe.destroy()`.
- `sender.getWritableStream()`, `receiver.getReadableStream()`: return the endpoint itself, which is the stream.
  Options passed to them are ignored, with a one-time `DeprecationWarning` (`NAMED_PIPES_DEP0001`).

## Platform notes

### FIFOs (Linux and macOS)

FIFOs are created with the system's `mkfifo` command (from coreutils on Linux). Opening a FIFO never blocks the event
loop or a threadpool thread: a sender waiting for its reader notices it within 50 ms and uses next to no CPU
meanwhile.

To use a FIFO from your own process, use an endpoint, not `fs.createReadStream()` or `fs.createWriteStream()` on its
path: those open and read it with blocking calls on libuv's threadpool, which stall until the other side arrives, so
a few of them can starve the threadpool and hang the process, the very problem this package avoids.

### macOS and other BSDs

macOS does not tell either end of a FIFO that the other end has left, so endpoints there check for themselves while
they wait: a receiver notices the end of the stream, and a sender a reader that has gone, within 50 ms, using next to
no CPU meanwhile.

BSD FIFOs can report end-of-stream to a reader before any writer has opened the pipe. To prevent that, a receiver on a
FIFO (anywhere but Linux and Android) also holds the FIFO open for writing until the first byte arrives (the
*eofGuard*). Consequences:

- The receiver needs write permission on the FIFO, else `connect()` fails with `EACCES`.
- A writer that opens the pipe and leaves without writing anything produces no end-of-stream (on macOS not even
  without the eofGuard); bound the wait with `openTimeout` or `signal`.

`NAMED_PIPES_EOF_GUARD=0` turns the eofGuard off, for example for a FIFO the receiver may only read (on the other BSDs,
it can then see end-of-stream too early);
`NAMED_PIPES_EOF_GUARD=1` turns it on anywhere. The variable is read when an endpoint is created.

### Windows

Named pipes (`\\.\pipe\name`) replace FIFOs, through the `'socket'` transport. The recipes and the API are the same; the
differences come from Windows itself:

- **Only a pipe server can create a named pipe**, and ffmpeg and `fs` open it as clients. So Node must host whenever
  the other side is a tool, in either direction: the sender does by default, a receiver needs `create: true`.
- **`fs.stat()` and `fs.existsSync()` on a pipe path connect to it**, which a pipe server takes as a client. Use
  `pipe.exists()`, which only lists `\\.\pipe\`; a hosting endpoint ignores such connections as
  [probes](#hosting-a-named-pipe-or-unix-socket).
- **No half-close.** Either side's `end()` closes the pipe, and a sender's `end()` (`'finish'`) completes only once the
  reader has read everything.
- **Joining a busy pipe** (one whose server already has its client) waits up to 30 s inside Node, then fails with
  `ETIMEDOUT`. `openTimeout` or `signal` make `connect()` fail sooner, but the wait itself cannot be cancelled and can
  keep the process alive until it ends.
- **Append mode does not work.** A client that opens the pipe in append mode (`fs.createWriteStream(path, { flags:
  'a' })`) can open it, but every write fails with `EBADF`. Use `'w'`.
- **`mode` is ignored.** See [Security](#security).

### Unix sockets (`transport: 'socket'` on Linux and macOS)

- Keep the path at most 107 bytes (103 on macOS) once it is made absolute: that leaves room for the terminating NUL
  byte that programs such as ffmpeg add. A path longer than the OS accepts fails with `EINVAL` before anything is
  created or connected to.
- The socket file gets exactly `mode`; to connect, the other side needs write permission on it.
- A hosting sender that already has data starts sending as soon as a receiver connects, and removes its socket file at
  that moment. Host it in a directory only you can write to (for example from `fs.mkdtempSync()`), and a receiver
  joining it always gets the data. Elsewhere it does too on Linux, and on macOS in `/tmp`. In another directory others
  can write to, on macOS or on Linux without `/proc`, the receiver can fail with `ERR_UNSAFE_PIPE` instead, and the data
  is lost: the sender fails with `EPIPE`, or ends without an error although nothing was delivered. FIFOs and ffmpeg are
  not affected.
- A reader that sends data back while the sender closes can see `ECONNRESET` instead of a clean end-of-stream. ffmpeg
  never sends anything back.

### Hosting a named pipe or Unix socket

Programs that only check whether a pipe exists, such as `fs.existsSync()` on Windows, connect and leave at once. So an
endpoint that hosts a named pipe or Unix socket ignores a connection that leaves before any data has passed (a
*probe*) and waits for the next:

- **A hosting receiver** takes connections one at a time and ignores a writer that leaves without writing anything. A
  connection that stays open without sending anything holds back the writers queued behind it.
- **A hosting sender** gives its data to a connection that is still there. One that leaves before the first byte is
  replaced by the next; one that leaves later fails the sender with `EPIPE`. Its `'open'` means a connection was still
  there a moment after it was made, so a probe that leaves at once usually does not trigger it. `end()` with no data
  written ends whichever connection the sender has, which can be a probe: an empty stream cannot tell a probe from a
  reader.
- **`openTimeout`** on a hosting sender fails with `ETIMEDOUT` if no connection is there at the deadline, or if that
  connection later leaves before the first byte has gone through.
- **At most 16 connections** can wait before the first byte passes, so a flood of connections cannot use up file
  descriptors; more are turned away (a reader sees an empty stream, a writer gets `EPIPE`, or on Windows loses what
  it wrote).
- **On a Unix socket, a reader that half-closes** (shuts down its sending side) before receiving anything looks like
  a probe that left, but still gets the data. It counts as attached only once the first byte has been written to it:
  no `'open'` before then, and an `openTimeout` that expires first fails with `ETIMEDOUT`.

## Security

- **Who can connect.** FIFOs and Unix sockets are created with mode `0o600`, set exactly (the umask does not apply):
  only your user (and root) can open them. Pass another mode to `createNamedPipe(name, mode)` or
  `new NamedPipe(path, mode)`, for example `0o660` for your group, but only for users you trust: anyone who can open a
  FIFO can read from it, and a second reader would split the data with yours. A Unix socket gets its mode a moment
  after it is created, with your umask's permissions until then; if that matters, host it in a directory only you can
  access.
- **Joining a pipe you did not create.** A FIFO or Unix socket that belongs to another user (not root) is joined only
  if it sits in a directory owned by you or root and not group- or world-writable, so that only you or root could have
  put it there. Otherwise joining fails with `ERR_UNSAFE_PIPE`, because another user may have planted it to read your
  data or to feed you theirs. As a consequence, a pipe that another (service) user created in their own directory is
  refused too. A path whose last component is a symlink is never followed (`ERR_NOT_A_FIFO` or `ENOTSOCK`).
- **Don't host in a shared directory without the sticky bit.** In a directory where other users can rename or delete
  entries, hosting is unsafe by nature: they can swap the pipe for their own before your peer opens it, and a Unix
  socket host's cleanup removes whatever is at the path by then, possibly their entry instead of yours. Random names,
  as `createNamedPipe()` picks without a name, keep others from claiming your path first.
- **Windows.** The `mode` is ignored: libuv creates named pipes with Windows' default security, under which other
  users of the machine can connect to read, and possibly remote clients too where file sharing reaches the machine.
  A joining endpoint cannot tell whether another process created the name first; prefer random names, and let your
  own side host.

## Debugging

```sh
NODE_DEBUG=named-pipes node app.js
```

Logs every step (creating, joining, waiting, attaching, probes, cleanup) to stderr, through Node's `util.debuglog`.

## Migrating from v2

v3 keeps v2's API shape (`createNamedPipe`, `NamedPipe`, `createSender`/`createReceiver`, `connect()`), but endpoints
are now real streams with one session each, and several v2 defects are fixed. Code that relied on them behaves
differently:

| v2 | v3 |
|---|---|
| `sender.connect()` silently reused an existing FIFO | `EEXIST` for FIFOs, `EADDRINUSE` for Windows named pipes and Unix sockets. Use a unique name or `create: 'auto'`. |
| a receiver could only join an existing pipe | `createReceiver({ create: true })` hosts the pipe (needed for ffmpeg → Node) |
| every `destroy()` or stream end deleted whatever was at the path | only the endpoint that created a FIFO removes it, and only that FIFO; `end()` means end-of-stream |
| `destroy(): Promise` | `destroy()` is the stream's, synchronous (`await` on it still compiles); `await pipe.destroy()` waits for cleanup |
| several receivers; Windows broadcast to all | one reader per session |
| no end-of-stream, no `EPIPE`; writes "succeeded" with no reader | `'end'`; `EPIPE` errors; writes are buffered until a reader attaches |
| `'connected'` fired 10 ms after `connect()` and could be missed | it fires just before `connect()` resolves and is sticky. The new `'open'` means the peer attached |
| `DEBUG=named-pipe:*`; dependencies `debug`, `tiny-typed-emitter`, `@kldzj/which` | `NODE_DEBUG=named-pipes`; no dependencies |
| Node 14 or later | Node 22 or later |

Also:

- `createNamedPipe(null)` throws a `TypeError`. v2 treated `null` like no name and picked a random one, which you still
  get by omitting the name or passing `''`.
- `pipe.createSender()` and `pipe.createReceiver()` return a `Sender` or `Receiver`, so `instanceof FIFOSender` (and the
  other v2 classes) is now false for them. The v2 class names still exist, as deprecated aliases (see
  [Deprecated](#deprecated)).
- An endpoint is single-use: after it closes, `createSender()`/`createReceiver()` return a fresh one. Passing options
  while one is still live throws a `TypeError`.
- The sender is the `Writable` and the receiver the `Readable`: `sender.write()` follows `Writable` rules (it returns
  `false` under backpressure), and `getWritableStream()`/`getReadableStream()` return the endpoint itself.
- Created FIFOs get mode `0o600`, set exactly (v2 left them to the umask, typically `0o644`, and ignored mode `0`);
  `pipe.mode` is always a number.
- Receivers need no write permission on a FIFO any more (except with the macOS eofGuard).
- On Windows, `pipe.exists()` really checks; in v2 it always returned `true`.
- Removed: `getSocket()`, the `'timeout'` event (it never fired), and the exports `getDebugLogger`, `Debugger`,
  `internal`, `FIFOSenderWritable` and `SocketSenderWritable`.
- You can import `@kldzj/named-pipes` and `@kldzj/named-pipes/package.json`. Deep imports such as
  `@kldzj/named-pipes/dist/…` fail with `ERR_PACKAGE_PATH_NOT_EXPORTED`.

The changes are listed in full in the [changelog](CHANGELOG.md).

## License

[MIT](LICENSE)
