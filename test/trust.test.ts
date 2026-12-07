import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { currentUid, isTrustedDir, isUnsafePipe, keepsYourEntries } from '../src/transport/trust';

// The pure trust rule shared by the FIFO and the socket transport. The transports' own tests cover
// how they apply it (test/transport-fifo.test.ts, test/transport-socket.test.ts).

test("isUnsafePipe: another user's FIFO or socket is safe only in a directory owned by you or root that no group or others can write", () => {
  const me = 1000;
  const other = 1001;
  const modes = [0o40755, 0o40775, 0o40777, 0o41777];
  // Your own and root's pipes are always safe, wherever they are.
  for (const pipeUid of [me, 0]) {
    for (const dirUid of [me, 0, other]) {
      for (const mode of modes) {
        const dir = { uid: dirUid, mode };
        assert.equal(isUnsafePipe({ uid: pipeUid }, dir, me), false, `pipe ${pipeUid}, dir ${dirUid} 0o${mode.toString(8)}`);
      }
    }
  }
  // Another user's pipe: [directory owner, directory mode, unsafe?]
  const foreign: Array<[number, number, boolean]> = [
    [me, 0o40755, false], // only you can have put it there
    [me, 0o40775, true], // your group could have
    [me, 0o40777, true],
    [me, 0o41777, true], // the sticky bit does not help: whoever created the name owns it
    [0, 0o40755, false], // root's directory, only root writes
    [0, 0o40775, true],
    [0, 0o40777, true],
    [0, 0o41777, true], // /tmp
    [other, 0o40755, true], // e.g. a /tmp/myapp that another user created first
    [other, 0o40775, true],
    [other, 0o40777, true],
    [other, 0o41777, true],
    [me, 0o40700, false],
    [me, 0o40750, false], // group may read, not write
    [me, 0o40757, true], // others-write alone
    [me, 0o40770, true], // group-write alone
  ];
  for (const [dirUid, mode, unsafe] of foreign) {
    const dir = { uid: dirUid, mode };
    assert.equal(isUnsafePipe({ uid: other }, dir, me), unsafe, `foreign pipe, dir ${dirUid} 0o${mode.toString(8)}`);
  }
  // Running as root: another user's pipe is still only safe in a directory root controls.
  assert.equal(isUnsafePipe({ uid: other }, { uid: 0, mode: 0o40755 }, 0), false);
  assert.equal(isUnsafePipe({ uid: other }, { uid: 0, mode: 0o41777 }, 0), true);
  assert.equal(isUnsafePipe({ uid: other }, { uid: other, mode: 0o40755 }, 0), true);
});

test("isTrustedDir: a directory reached through another user's symlink is never trusted", () => {
  const me = 1000;
  const other = 1001;
  // [directory owner, mode, owner of the symlink naming it (undefined: not a symlink), trusted?]
  const table: Array<[number, number, number | undefined, boolean]> = [
    [me, 0o40755, undefined, true],
    [me, 0o40755, me, true], // your own symlink to your directory
    [me, 0o40755, 0, true], // root's symlink (macOS /tmp is one)
    [me, 0o40755, other, false], // another user could re-point it at their own tree at any time
    [0, 0o40755, undefined, true],
    [0, 0o40755, 0, true],
    [0, 0o40755, other, false],
    [0, 0o41777, 0, false], // macOS /tmp -> /private/tmp: a trusted link to an untrusted directory
    [other, 0o40755, me, false], // your link to someone else's directory
    [me, 0o40775, me, false],
  ];
  for (const [uid, mode, linkUid, trusted] of table) {
    const dir = linkUid === undefined ? { uid, mode } : { uid, mode, linkUid };
    const what = `dir ${uid} 0o${mode.toString(8)}, link ${String(linkUid)}`;
    assert.equal(isTrustedDir(dir, me), trusted, what);
    // Another user's pipe is unsafe exactly where the directory is not trusted; yours and root's never are.
    assert.equal(isUnsafePipe({ uid: other }, dir, me), !trusted, what);
    assert.equal(isUnsafePipe({ uid: me }, dir, me), false, what);
    assert.equal(isUnsafePipe({ uid: 0 }, dir, me), false, what);
  }
});

test("isTrustedDir as the socket join's re-check: a socket that is gone is tolerated only where nobody but you or root can create an entry; a sticky directory is not enough", () => {
  const me = 1000;
  const other = 1001;
  // [directory owner, mode, owner of the symlink naming it (undefined: not a symlink), tolerated?]
  const table: Array<[number, number, number | undefined, boolean]> = [
    // private: nobody else can create an entry
    [me, 0o40700, undefined, true],
    [me, 0o40755, undefined, true],
    [me, 0o40750, undefined, true],
    [0, 0o40755, undefined, true],
    // sticky: others cannot remove your socket, but once it is gone they can bind their own at the free name
    [0, 0o41777, undefined, false], // /tmp
    [me, 0o41777, undefined, false],
    [me, 0o41775, undefined, false],
    // writable by others without the sticky bit
    [me, 0o40777, undefined, false],
    [me, 0o40775, undefined, false],
    [me, 0o40757, undefined, false],
    [0, 0o40777, undefined, false],
    // another user's directory: its owner can create anything in it
    [other, 0o40755, undefined, false],
    [other, 0o40700, undefined, false],
    [other, 0o41777, undefined, false],
    // the directory's name is a symlink: only yours or root's, to a private directory
    [me, 0o40700, me, true],
    [0, 0o40755, 0, true],
    [0, 0o41777, 0, false], // macOS /tmp -> /private/tmp: a root link to a sticky directory
    [me, 0o40700, other, false], // another user could re-point it at a directory of their own
  ];
  for (const [uid, mode, linkUid, tolerated] of table) {
    const dir = linkUid === undefined ? { uid, mode } : { uid, mode, linkUid };
    assert.equal(isTrustedDir(dir, me), tolerated, `dir ${uid} 0o${mode.toString(8)}, link ${String(linkUid)}`);
  }
  // running as root: root's private directory only
  assert.equal(isTrustedDir({ uid: 0, mode: 0o40755 }, 0), true);
  assert.equal(isTrustedDir({ uid: 0, mode: 0o41777 }, 0), false);
  assert.equal(isTrustedDir({ uid: other, mode: 0o40755 }, 0), false);
});

test('currentUid: the effective uid, which owns what this process creates; the real uid where there is no geteuid(); -1 where there is neither (Windows)', () => {
  type Ids = { geteuid?: () => number; getuid?: () => number };
  const proc = process as unknown as Ids;
  const saved = { geteuid: proc.geteuid, getuid: proc.getuid };
  try {
    proc.geteuid = () => 1000;
    proc.getuid = () => 1001; // e.g. after process.seteuid(1000), or in a setuid program
    assert.equal(currentUid(), 1000);
    proc.geteuid = undefined;
    assert.equal(currentUid(), 1001);
    proc.getuid = undefined;
    assert.equal(currentUid(), -1);
  } finally {
    proc.geteuid = saved.geteuid;
    proc.getuid = saved.getuid;
  }
});

test("keepsYourEntries, where a socket join may make its private link: only a sticky directory owned by you or root, not named by another user's symlink", () => {
  const me = 1000;
  const other = 1001;
  // [directory owner, mode, owner of the symlink naming it (undefined: not a symlink), keeps your entries?]
  const table: Array<[number, number, number | undefined, boolean]> = [
    [0, 0o41777, undefined, true], // /tmp
    [me, 0o41777, undefined, true],
    [me, 0o41775, undefined, true],
    [0, 0o41777, 0, true], // macOS /tmp -> /private/tmp
    [me, 0o41777, me, true],
    // no sticky bit: anyone who may write to it may rename or remove your entries
    [me, 0o40777, undefined, false],
    [0, 0o40777, undefined, false],
    [me, 0o40700, undefined, false], // private: no link needed there, and none is made
    // another user's sticky directory: its owner may rename or remove anything in it
    [other, 0o41777, undefined, false],
    [other, 0o41777, 0, false],
    // named by another user's symlink: they could re-point it at a directory of their own
    [0, 0o41777, other, false],
    [me, 0o41777, other, false],
  ];
  for (const [uid, mode, linkUid, keeps] of table) {
    const dir = linkUid === undefined ? { uid, mode } : { uid, mode, linkUid };
    assert.equal(keepsYourEntries(dir, me), keeps, `dir ${uid} 0o${mode.toString(8)}, link ${String(linkUid)}`);
  }
  // running as root: root's sticky directory
  assert.equal(keepsYourEntries({ uid: 0, mode: 0o41777 }, 0), true);
  assert.equal(keepsYourEntries({ uid: other, mode: 0o41777 }, 0), false);
});
