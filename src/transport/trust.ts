import * as fs from 'node:fs';
import { dirname } from 'node:path';
import { NamedPipeError, fromErrno } from '../errors';

/**
 * The trust rule both transports apply before using a pipe they did not create: a FIFO or Unix
 * socket file that another user may have planted at a name this process expected to use is refused, because joining it
 * would hand our data to (or take input from) that user. Unix only: Windows has no counterpart, a squatted `\\.\pipe\`
 * name (another user's pipe server) cannot be detected without native code.
 */

/** What the path is meant to be, for messages. */
export type PipeKind = 'FIFO' | 'socket';

/** The directory holding a pipe, as the safety check sees it. */
export interface DirInfo {
  /** Owner and mode of the directory itself (symlinks followed). */
  readonly uid: number;
  readonly mode: number;
  /** Owner of the symlink, if the directory's own name is one (macOS: /tmp -> /private/tmp). */
  readonly linkUid?: number;
}

export function isTrustedUid(uid: number, myUid: number): boolean {
  return uid === myUid || uid === 0;
}

/**
 * A directory only you or root can add entries to: owned by you or root, not group- or world-writable, and not named
 * by another user's symlink, which that user could re-point at a tree of their own at any moment. Also
 * where a socket join accepts that the socket it connected to is gone by its re-check: nobody else can
 * have put one there in between. A sticky directory such as /tmp does not qualify: anyone can create a new entry in it.
 */
export function isTrustedDir(dir: DirInfo, myUid: number): boolean {
  return (
    isTrustedUid(dir.uid, myUid) &&
    (dir.mode & 0o022) === 0 &&
    (dir.linkUid === undefined || isTrustedUid(dir.linkUid, myUid))
  );
}

/**
 * A sticky directory owned by you or root, and not named by another user's symlink, such as /tmp: others may create
 * entries in it, but only you or root can rename or remove yours. So a directory you create in it stays yours, at its
 * name, with only what you put in it.
 */
export function keepsYourEntries(dir: DirInfo, myUid: number): boolean {
  return (
    isTrustedUid(dir.uid, myUid) &&
    (dir.mode & 0o1000) !== 0 &&
    (dir.linkUid === undefined || isTrustedUid(dir.linkUid, myUid))
  );
}

/**
 * True for a pipe that another user may have planted. A pipe is safe if it belongs to you or root, or if its
 * directory is trusted (see isTrustedDir), so nobody else could have created it there. Anything else is refused: a
 * fixed name in /tmp, a group-writable directory, a private-looking directory such as /tmp/myapp that another user
 * created first (which `mkdirSync(..., { recursive: true })` silently accepts), or a directory reached through another
 * user's symlink. Only the immediate directory is checked, no ancestors.
 */
export function isUnsafePipe(pipe: { uid: number }, dir: DirInfo, myUid: number): boolean {
  return !isTrustedUid(pipe.uid, myUid) && !isTrustedDir(dir, myUid);
}

/**
 * The uid the trust checks count as "you": the effective uid, which owns the pipes and directories this process
 * creates (it differs from the real uid after `process.seteuid()` or in a setuid program). The real uid where there is
 * no `geteuid()`; -1 where there is no uid at all (Windows, where both transports skip these checks).
 */
export function currentUid(): number {
  return process.geteuid?.() ?? process.getuid?.() ?? -1;
}

/**
 * The directory that holds `path`, read now: its owner and mode following symlinks (the directory the pipe really
 * lives in), and the owner of its name if that is a symlink. `path` must be normalised (path.resolve): for a raw
 * `dir/link/./x`, dirname() would give `dir/link/.`, which resolves through `link` and hides the symlink.
 */
export function parentDir(path: string): DirInfo {
  const dir = dirname(path);
  try {
    const { uid, mode } = fs.statSync(dir);
    const entry = fs.lstatSync(dir);
    return entry.isSymbolicLink() ? { uid, mode, linkUid: entry.uid } : { uid, mode };
  } catch (err) {
    throw fromErrno(err, path);
  }
}

export function unsafePipe(path: string, kind: PipeKind): NamedPipeError {
  return new NamedPipeError(
    `${path} is a ${kind} that belongs to another user, and its directory is not controlled by you or root (it is ` +
      `owned by someone else, or group- or world-writable), so that user may have put it there; refusing to use it. ` +
      `Use a ${kind} you created, or one in a directory that only you or root can write to.`,
    { code: 'ERR_UNSAFE_PIPE', path },
  );
}

/** The pipe at `path` is not the one that was checked any more (`during`: e.g. "it was being opened"). */
export function changedPipe(path: string, kind: PipeKind, during: string): NamedPipeError {
  return new NamedPipeError(
    `${path} changed while ${during} (it is no longer the ${kind} that was checked at that path); refusing to use it`,
    { code: 'ERR_UNSAFE_PIPE', path },
  );
}
