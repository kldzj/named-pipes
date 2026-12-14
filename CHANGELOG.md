# Changelog

All notable changes to this package are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package uses
[Semantic Versioning](https://semver.org/).

## 3.0.0 — 2026-12-15

Send bytes between Node.js and another process through a FIFO on Linux or macOS, or a named pipe on Windows.
The sender is a `Writable` and the receiver is a `Readable`. Both work with `pipeline()` and backpressure.

### Upgrading from v2

- Requires Node.js 22 or later. Each session has one writer and one reader. A sender no longer broadcasts to
  multiple receivers on Windows.
- By default a sender creates the pipe and fails if the name is taken. Use `create: 'auto'` on both ends to
  let either process start first.
- Call `sender.end()` to signal end-of-stream. Each endpoint's `destroy()` is synchronous. Use
  `await pipe.destroy()` to wait for cleanup.

See [Migrating from v2](https://github.com/kldzj/named-pipes/blob/v3.0.0/README.md#migrating-from-v2) for the
other changes, including FIFO permissions, events and removed exports.

### Fixed since 3.0.0-rc.2

- Aborting in a sender's `'connected'` or a receiver's `'connect'` listener rejects the pending `connect()` with
  `ABORT_ERR` without also emitting a stream error. This also covers a microtask queued by the listener.
- `createNamedPipe(null)` now throws a `TypeError` as documented. For a random path, omit the name or pass `''`.
  Names containing a NUL byte also throw if `..` would remove the affected part of the path.

## 3.0.0-rc.2 — 2026-12-11

A rewrite for correct one-way byte streams between Node.js and other processes, tested against ffmpeg. The API keeps
v2's shape; behaviour changes wherever v2 was broken. The README's "Migrating from v2" section shows what to change.

### Breaking

- Requires Node.js 22 or later (v2: 14).
- The endpoint is the stream: `Sender` is a `Writable`, `Receiver` a `Readable`. `destroy()` is the stream's own and
  synchronous (`await` on it still compiles); `await pipe.destroy()` waits until the endpoints have closed.
- One writer, one reader: each endpoint serves one session, and a pipe no longer broadcasts to several receivers (v2
  did on Windows). `createSender()`/`createReceiver()` return the live endpoint, or a fresh one once it has been
  destroyed (it waits in `connect()` until the pipe's endpoints that are still closing have closed); passing options
  while one is live throws a `TypeError`.
- `pipe.createSender()` and `pipe.createReceiver()` return a `Sender` or `Receiver`, so `instanceof FIFOSender` (and
  the other v2 classes) is false for them.
- `sender.connect()` fails with `EEXIST` when something is already at the path; v2 reused it silently. Use a unique
  name or `create: 'auto'`.
- Only the endpoint that created a FIFO removes it, and only if it is still that FIFO. Ending or destroying an
  endpoint no longer deletes whatever is at the path.
- `end()` gives the reader end-of-stream, a reader that leaves makes the next write fail with `EPIPE`, and writes are
  buffered until a reader attaches instead of "succeeding" with no reader.
- `'connected'` (sender) and `'connect'` (receiver) fire when `connect()` resolves, instead of 10 ms later, and are
  sticky: a listener added later is still called.
- Created FIFOs get mode `0o600`, set exactly (v2: the umask's default, typically `0o644`; mode `0` was ignored).
  `pipe.mode` is always a number.
- Errors are `NamedPipeError`s with a `code`; invalid arguments throw a `TypeError`.
- Debug output is enabled with `NODE_DEBUG=named-pipes` (v2: `DEBUG=named-pipe:*`).
- The package has an `exports` map: only the package root and `package.json` can be imported.

### Added

- The `create` option: `true` hosts (creates) the pipe, `false` joins an existing one, `'auto'` does either. A receiver
  can now create the pipe (`createReceiver({ create: true })`), which reading from ffmpeg needs.
- The options `openTimeout` (`ETIMEDOUT` if the other side does not attach in time), `signal` (`AbortSignal`),
  `highWaterMark` and `transport` (`'fifo'` or `'socket'`; Unix-domain sockets on Linux and macOS, for example for
  ffmpeg's `unix:` protocol).
- The `'open'` event (the other side attached) and the `state` property (`'idle'`, `'connecting'`, `'waiting'`,
  `'open'`, `'closed'`).
- `NamedPipeError`, with `code`, `path`, `syscall` and `cause`; the types `EndpointOptions`, `State` and `CreateMode`.
- Joining refuses a FIFO or Unix socket that another user may have planted (`ERR_UNSAFE_PIPE`), and never follows a
  symlink as the last component of the path.
- FIFOs a process still hosts are removed when it exits normally. Before a FIFO is removed, a program still waiting
  to open it (ffmpeg, `cat`) is let go: it sees an empty stream or `EPIPE` instead of waiting for good.
- A hosting endpoint on a named pipe or Unix socket ignores connections that leave before any data has passed
  (probes, such as the connection `fs.existsSync()` makes on Windows), still delivers to a reader that half-closed its
  side, and holds at most 16 connections before its session, so a flood of connections cannot use up file
  descriptors or handles. On Windows, `pipe.exists()` checks without connecting.
- On macOS and the BSDs, a FIFO receiver also holds the FIFO open for writing until the first byte arrives (the
  eofGuard), so that it does not see the end-of-stream BSD FIFOs can report before any writer has opened the pipe.
  `NAMED_PIPES_EOF_GUARD=1|0` overrides it. (v2 opened FIFOs for reading and writing, so its readers never saw
  end-of-stream at all.)
- The README has recipes for two Node processes that start in either order, for `diff` comparing two texts from
  Node, and for ffmpeg in both directions.

### Fixed

- A crash with `EBADF` some time after a FIFO endpoint was used: its file descriptor was closed twice.
- `'connected'` came from a fixed 10 ms timer, so it could be missed, and the README's own example then wrote nothing.
- `destroy()` deleted whatever was at the pipe's path, including files the library had not created.
- Connecting a receiver to a missing or busy socket pipe crashed (an `'error'` event nobody listened to) or hung,
  instead of rejecting.
- A Unix socket path longer than the OS allows was cut short on Node 22, so an endpoint could host at or join a
  different path. It now fails with `EINVAL` on every Node version.
- Readers never got end-of-stream.
- Writes "succeeded" with no reader attached, and the data was lost.
- `destroy()` calls raced each other and rejected with `ENOENT`.
- Calling `connect()` twice opened the pipe twice and leaked file descriptors.
- Unix and Windows behaved differently: Windows broadcast to several readers, buffered differently, and shut its pipe
  server down once its first readers had left.
- FIFOs were created with mode `0o644` in the shared temp directory, an existing path was reused silently, and mode
  `0` was ignored.
- Data that arrived before anyone read it was lost, and an unread stream stalled.
- Receivers needed write permission on the FIFO.
- An unhandled `SocketWriteError` could crash the process.
- A write with no connected reader never called its callback.
- Opening a path that was not a FIFO leaked a file descriptor.
- `exists()` always returned `true` on Windows.
- The tests missed whole scenarios, left temp directories behind and ran on end-of-life Node versions. CI now runs
  them on Linux, macOS and Windows with Node 22, 24 and 26.

### Deprecated

- `FIFOSender`, `FIFOReceiver`, `SocketSender` and `SocketReceiver`: now a `Sender` or `Receiver` with the transport
  fixed. Use `pipe.createSender({ transport })` and `pipe.createReceiver({ transport })`.
- Options passed to `getWritableStream()` and `getReadableStream()`: ignored, with a one-time `DeprecationWarning`
  (`NAMED_PIPES_DEP0001`). Both methods return the endpoint itself.

### Removed

- `getSocket()` and the `'timeout'` event (it never fired).
- The exports `getDebugLogger`, `Debugger`, `internal`, `FIFOSenderWritable` and `SocketSenderWritable`.
- The runtime dependencies `debug`, `tiny-typed-emitter` and `@kldzj/which`.
- Deep imports such as `@kldzj/named-pipes/dist/…`.

## 2.0.6 and earlier

See the [commit history](https://github.com/kldzj/named-pipes/commits/master).
