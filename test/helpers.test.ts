import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as net from 'node:net';
import { assertNoLeaks, isWindows, runNode, snapshot, waitFor, withTimeout } from './helpers';

test('runNode merges env into process.env', async () => {
  const r = await runNode('console.log(!!process.env.PATH, process.env.NP_X)', { env: { NP_X: 'added' } });
  assert.equal(r.stdout.trim(), 'true added');
  assert.equal(r.timedOut, false);
});

test('runNode timeout kills the whole process tree', async () => {
  // The grandchild shares the child's stdout and stderr: left running, it would keep them open, and runNode would
  // never resolve.
  const r = await withTimeout(
    runNode(
      `const g = require('child_process').spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'inherit' });
       console.log(g.pid);
       setInterval(() => {}, 1000);`,
      { timeout: 2000 },
    ),
    15_000,
    'runNode, with a grandchild holding its stdio',
  );
  assert.equal(r.timedOut, true);
  const grandchild = Number(r.stdout.trim());
  assert.ok(Number.isInteger(grandchild) && grandchild > 0, `the grandchild's pid: ${r.stdout}`);
  const running = (): boolean => {
    try {
      process.kill(grandchild, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
  };
  // gone, and reaped by whoever inherited it
  await waitFor('the grandchild to be gone', () => !running(), 5000);
});

// killTree runs inside runNode's timer, where a throw would be an uncaught exception that fails whichever test
// is running. When the process group cannot be signalled for another reason than ESRCH (here a simulated EPERM), it
// kills the child alone and does not throw.
test('runNode timeout: a process group that cannot be signalled (EPERM) still ends with the child killed, and nothing thrown', { skip: isWindows && 'POSIX process groups' }, async (t) => {
  const realKill = process.kill.bind(process);
  t.mock.method(process, 'kill', (pid: number, signal?: string | number) => {
    if (pid < 0) throw Object.assign(new Error('kill EPERM (simulated)'), { code: 'EPERM', syscall: 'kill' });
    return realKill(pid, signal);
  });
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown) => uncaught.push(err);
  process.prependListener('uncaughtException', onUncaught);
  t.after(() => process.off('uncaughtException', onUncaught));
  const r = await runNode('setTimeout(() => {}, 5000)', { timeout: 200 });
  assert.equal(r.timedOut, true);
  assert.equal(r.signal, 'SIGKILL', 'the child was killed');
  assert.deepEqual(uncaught, []);
});

test('assertNoLeaks detects a leaked server and names it', async () => {
  const before = await snapshot();
  const server = net.createServer().listen(0);
  try {
    await assert.rejects(assertNoLeaks(before), /added \[[^\]]*(TCPServerWrap|PipeServerWrap)/);
  } finally {
    server.close();
  }
});
