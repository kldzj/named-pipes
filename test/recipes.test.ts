// The README's general recipes ("## Recipes"), run as the README shows them, with the substitutions named at each
// copy. The first tests check that each copy still is the README's code. Node → Node runs its two programs
// (test/recipe-node-to-node.ts) as two processes, in every order. The diff recipe is for Linux and macOS, as the README
// says: it is skipped on Windows, and, with the reason shown, where diff is missing.
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawn as spawnProcess, spawnSync, type ChildProcess, type ChildProcessByStdio } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
// the public API, as the package exports it
import { NamedPipe, createNamedPipe, type EndpointOptions } from '../src/index';
import {
  SLOW,
  assertNoLeaks,
  codeOf,
  fsIdle,
  isWindows,
  processWatch,
  removeIfPipe,
  snapshot,
  tmpDir,
  waitFor,
  withTimeout,
} from './helpers';

/** Whether the test has passed (`context.passed`: Node >= 21.7, not yet typed in @types/node 22). */
function passed(t: TestContext): boolean {
  return (t as TestContext & { readonly passed?: boolean }).passed === true;
}

/** Resolves with the error `p` rejects with; fails with `message` if it resolves. */
function rejection(p: Promise<unknown>, message: string): Promise<unknown> {
  return p.then(
    () => assert.fail(message),
    (err: unknown) => err,
  );
}

/** Skip reason for a recipe that needs `command` (run with `args` to see that it works), false where it runs. */
function needs(command: string, args: string[]): string | false {
  if (isWindows) return 'the README offers this recipe for Linux and macOS';
  return spawnSync(command, args, { stdio: 'ignore' }).status === 0 ? false : `${command} not found`;
}

/** A process a recipe started. Its stdout is a stream only if the recipe asked for one ('pipe'). */
type Child = ChildProcessByStdio<null, Readable, Readable>;

/** spawner()'s `spawn()`; `runs` are the processes it started, oldest first. */
type Spawn = ((command: string, args: string[], options: { stdio: ['ignore', 'pipe' | 'ignore', 'inherit'] }) => Child) & {
  readonly runs: ReadonlyArray<{ readonly child: Child; readonly closed: Promise<void> }>;
};

/**
 * `spawn()` for test `t`, in place of node:child_process's in the recipes below: the same, except that the child's
 * stderr, which the README passes on ('inherit'), is collected and shown if the test fails, and that a child still
 * running when the test ends is killed and waited for.
 */
function spawner(t: TestContext): Spawn {
  const runs: Array<{ child: Child; closed: Promise<void> }> = [];
  const spawn = (command: string, args: string[], options: { stdio: ['ignore', 'pipe' | 'ignore', 'inherit'] }): Child => {
    const child = spawnProcess(command, args, { stdio: [options.stdio[0], options.stdio[1], 'pipe'] }) as unknown as Child;
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (s: string) => (stderr += s));
    // a spawn that fails (ENOENT) emits 'error', no 'exit', then 'close' once its stdio pipes are closed
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await withTimeout(closed, SLOW, `${command} to close`).catch(() => {});
      if (!passed(t) && stderr.trim() !== '') t.diagnostic(`${command} ${args.join(' ')}\n${stderr.trim()}`);
    });
    runs.push({ child, closed });
    return child;
  };
  return Object.assign(spawn, { runs });
}

/** Resolves once every process `spawn` started has closed (exit status and all output in). */
async function allClosed(spawn: Spawn): Promise<void> {
  await withTimeout(Promise.all(spawn.runs.map((run) => run.closed)), SLOW, 'the processes to close');
}

/**
 * Watches the pipes a recipe uses during test `t`. Returns those of them whose `destroy()` is called (the recipe's
 * `finally`), in order. When the test ends, every pipe the recipe made an endpoint on is destroyed, so a test that fails before
 * the recipe settles leaves no endpoint waiting for its peer (which would keep the test process alive) and no FIFO.
 */
function watchPipes(t: TestContext): NamedPipe[] {
  const used = new Set<NamedPipe>();
  const destroyed: NamedPipe[] = [];
  const { createSender, createReceiver, destroy } = NamedPipe.prototype;
  t.mock.method(NamedPipe.prototype, 'createSender', function (this: NamedPipe, opts?: EndpointOptions) {
    used.add(this);
    return createSender.call(this, opts);
  });
  t.mock.method(NamedPipe.prototype, 'createReceiver', function (this: NamedPipe, opts?: EndpointOptions) {
    used.add(this);
    return createReceiver.call(this, opts);
  });
  t.mock.method(NamedPipe.prototype, 'destroy', function (this: NamedPipe) {
    // only this test's: the recipe of an earlier test that failed can still be settling
    if (used.has(this)) destroyed.push(this);
    return destroy.call(this);
  });
  t.after(() => Promise.all([...used].map((pipe) => destroy.call(pipe))));
  return destroyed;
}

/** Asserts that the recipe's `finally` destroyed its two pipes and that they are gone. */
function assertBothRemoved(pipes: NamedPipe[]): void {
  assert.equal(pipes.length, 2, "the recipe's finally destroyed both pipes");
  for (const pipe of pipes) assert.equal(pipe.exists(), false, `${pipe.path} is removed`);
}

/** The diff recipe's options before the two paths, as the README passes them, and the patch the README says it prints. */
const DIFF_OPTIONS = ['-u', '--label', 'before', '--label', 'after'];
const PATCH = '--- before\n+++ after\n@@ -1,2 +1,3 @@\n host = localhost\n-port = 8080\n+port = 8443\n+tls = on\n';

describe("README recipes: the copies these tests run are the README's code", () => {
  /** The repository, where README.md and the test sources are (the compiled tests run from build/test). */
  const ROOT = path.join(__dirname, '..', '..');
  const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');

  /**
   * Each TypeScript block of the README's Recipes section, in order, and where its copy is. A copy is one or more parts
   * of a test source, each between `// README recipe — keep in sync: <part>` and `// end of the README recipe`; the
   * parts follow one another in the README, one blank line apart, after the imports. `substitutions` turn the copy back
   * into the README's code; each must still apply.
   */
  const COPIES: Array<{ recipe: string; file: string; parts: string[]; substitutions: Array<[copy: string, readme: string]> }> = [
    {
      recipe: 'Node → Node, the producer',
      file: 'test/recipe-node-to-node.ts',
      parts: ['the producer'],
      substitutions: [['createNamedPipe(name)', "createNamedPipe('my-app-events')"]],
    },
    {
      recipe: 'Node → Node, the consumer',
      file: 'test/recipe-node-to-node.ts',
      parts: ['the consumer'],
      substitutions: [['createNamedPipe(name)', "createNamedPipe('my-app-events')"]],
    },
    {
      recipe: 'Node → diff',
      file: 'test/recipes.test.ts',
      parts: ['the helper', 'the texts', 'the rest'],
      substitutions: [
        ['spawn(command, [...options, ', `spawn('diff', [${DIFF_OPTIONS.map((option) => `'${option}'`).join(', ')}, `],
        ['print(patch)', 'process.stdout.write(patch)'],
      ],
    },
  ];

  /** The README's Recipes section, up to the next `## ` heading. */
  function recipesSection(): string {
    const readme = read('README.md');
    const start = readme.indexOf('\n## Recipes\n');
    assert.ok(start >= 0, 'README.md has a "## Recipes" section');
    const end = readme.indexOf('\n## ', start + 1);
    return readme.slice(start, end < 0 ? undefined : end);
  }

  /** The contents of the section's fenced blocks in `language`, in order. */
  function blocks(section: string, language: string): string[] {
    return [...section.matchAll(new RegExp('^```' + language + '\\n([\\s\\S]*?)^```$', 'gm'))].map((match) => match[1]);
  }

  /** The lines of `part` in `file`, without the indentation of its first marker. */
  function part(file: string, source: string, name: string): string {
    const lines = source.split('\n');
    const begin = lines.findIndex((line) => line.trim() === `// README recipe — keep in sync: ${name}`);
    assert.ok(begin >= 0, `${file} has a copy of ${name}`);
    const end = lines.findIndex((line, i) => i > begin && line.trim() === '// end of the README recipe');
    assert.ok(end > begin, `${file}: the copy of ${name} ends`);
    const indent = /^ */.exec(lines[begin])![0];
    return lines
      .slice(begin + 1, end)
      .map((line) => {
        assert.ok(line === '' || line.startsWith(indent), `${file}: "${line}" is indented like the rest of the copy`);
        return line.slice(indent.length);
      })
      .join('\n');
  }

  /** The bindings `source` imports, as `module: name`; an `as` alias is dropped, `type ` is kept. */
  function imports(source: string): Set<string> {
    const found = new Set<string>();
    for (const [, names, module] of source.matchAll(/^import \{([^}]*)\} from '([^']+)';$/gm)) {
      for (const name of names.split(',')) if (name.trim() !== '') found.add(`${module}: ${name.trim().replace(/ as \w+$/, '')}`);
    }
    return found;
  }

  /** `code` with the spaces that align trailing comments reduced to one. */
  const unaligned = (code: string) => code.replace(/(\S) {2,}\/\/ /g, '$1 // ');

  test('the Recipes section has one TypeScript block per copy, and the patch the diff recipe prints', () => {
    const section = recipesSection();
    assert.equal(blocks(section, 'ts').length, COPIES.length, `the Recipes section's TypeScript blocks: ${COPIES.map((c) => c.recipe).join('; ')}`);
    assert.deepEqual(blocks(section, 'diff'), [PATCH], "the diff recipe's output is PATCH");
  });

  for (const [i, copy] of COPIES.entries()) {
    test(`the Recipes section's TypeScript block ${i + 1} (${copy.recipe}) is the code ${copy.file} runs`, () => {
      const block = blocks(recipesSection(), 'ts')[i];
      assert.ok(block !== undefined, `the README has a TypeScript block ${i + 1}`);
      const split = block.indexOf('\n\n');
      const [head, body] = [block.slice(0, split + 1), block.slice(split + 2)];
      assert.match(head, /^(import .*;\n)+$/, 'the block starts with its imports, then a blank line');

      const source = read(copy.file);
      const available = imports(source);
      const missing = [...imports(head.replaceAll("'@kldzj/named-pipes'", "'../src/index'"))].filter((name) => !available.has(name));
      assert.deepEqual(missing, [], `${copy.file} imports what the README's block imports (the package from ../src/index)`);

      let code = copy.parts.map((name) => part(copy.file, source, name)).join('\n\n') + '\n';
      for (const [from, to] of copy.substitutions) {
        assert.ok(code.includes(from), `the substitution of ${from} still applies to ${copy.file}`);
        code = code.replaceAll(from, to);
      }
      assert.equal(unaligned(code), unaligned(body), `${copy.file}'s copy, with its substitutions, is the README's code`);
    });
  }
});

describe('README recipe Node → Node', () => {
  /** The README's two programs, compiled next to this file. */
  const PROGRAM = path.join(__dirname, 'recipe-node-to-node.js');
  /** What the consumer prints. */
  const PRINTED = "{ type: 'started' }\n{ type: 'progress', percent: 50 }\n{ type: 'done' }\n";

  type Side = 'producer' | 'consumer';

  interface Run {
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
  }

  /** Starts one side as its own process, killed when the test ends. `output()` is what it has printed so far. */
  function start(t: TestContext, side: Side, name: string): { done: Promise<Run>; output: () => string } {
    const child = spawnProcess(process.execPath, [PROGRAM, side, name], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (s: string) => (stdout += s));
    child.stderr.setEncoding('utf8').on('data', (s: string) => (stderr += s));
    const done = new Promise<Run>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await withTimeout(done, SLOW, `the ${side} to close`).catch(() => {});
    });
    return { done, output: () => `stdout: ${stdout || '(empty)'}; stderr: ${stderr || '(empty)'}` };
  }

  for (const order of ['consumer first', 'producer first', 'both at once'] as const) {
    test(`recipe: Node → Node, ${order} → the consumer prints the three events, both exit 0 and the pipe is removed`, async (t) => {
      const name = `np-recipe-${randomBytes(6).toString('hex')}`; // the README's is 'my-app-events'
      const pipe = createNamedPipe(name); // the path both processes use; this process only looks at it
      removeIfPipe(t, pipe.path);
      const first: Side = order === 'producer first' ? 'producer' : 'consumer';
      const second: Side = first === 'producer' ? 'consumer' : 'producer';
      const started = { [first]: start(t, first, name) } as Partial<Record<Side, ReturnType<typeof start>>>;
      if (order !== 'both at once') {
        await waitFor(`the ${first} to create the pipe`, () => pipe.exists()).catch((err: unknown) => {
          throw new Error(`${String(err)}; the ${first} printed ${started[first]?.output()}`);
        });
      }
      started[second] = start(t, second, name);
      const [producer, consumer] = await withTimeout(
        Promise.all([started.producer!.done, started.consumer!.done]),
        20_000,
        'both processes to exit',
      );
      assert.deepEqual(producer, { code: 0, signal: null, stdout: '', stderr: '' }, 'the producer');
      assert.deepEqual(consumer, { code: 0, signal: null, stdout: PRINTED, stderr: '' }, 'the consumer');
      assert.equal(pipe.exists(), false, 'the process that created the pipe removed it');
    });
  }
});

describe('README recipe Node → diff', { skip: needs('diff', [os.devNull, os.devNull]) }, () => {
  // README recipe — keep in sync: the helper
  // diff exits 0 when the texts are the same, 1 when they differ and 2 on trouble
  const exitOk = (child: ChildProcess) =>
    new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => (code === 0 || code === 1 ? resolve() : reject(new Error(`diff exited (${code ?? signal})`))));
    });
  // end of the README recipe

  // README recipe — keep in sync: the texts
  // Your texts: any Iterable, AsyncIterable or Readable of strings or Buffers
  const before = ['host = localhost\n', 'port = 8080\n'];
  const after = ['host = localhost\n', 'port = 8443\n', 'tls = on\n'];
  // end of the README recipe

  /**
   * The rest of the README recipe, line for line (keep in sync), with these substitutions: `spawn` is spawner()'s; the
   * command, the options before the two paths and the texts are parameters (the README's are 'diff', DIFF_OPTIONS,
   * `before` and `after`); `print` stands in for `process.stdout.write`.
   */
  async function nodeToDiff(spawn: Spawn, command: string, options: string[], before: string[], after: string[], print: (patch: string) => void) {
    // README recipe — keep in sync: the rest
    const a = createNamedPipe();
    const b = createNamedPipe();
    try {
      const [senderA, senderB] = await Promise.all([a.createSender().connect(), b.createSender().connect()]);
      const diff = spawn(command, [...options, a.path, b.path], { stdio: ['ignore', 'pipe', 'inherit'] });
      // diff can exit without opening a pipe (with --version, for example): fail the senders instead of waiting
      diff.once('exit', (code, signal) => {
        for (const s of [senderA, senderB]) if (!s.writableFinished) s.destroy(new Error(`diff exited (${code ?? signal})`));
      });
      const [, , patch] = await Promise.all([pipeline(before, senderA), pipeline(after, senderB), text(diff.stdout), exitOk(diff)]);
      print(patch);
    } finally {
      await Promise.all([a.destroy(), b.destroy()]);
    }
    // end of the README recipe
  }

  test("recipe: Node → diff prints the README's patch, which is what diff prints for the texts saved as files; both pipes are removed", async (t) => {
    const spawn = spawner(t);
    const calm = processWatch(t);
    const pipes = watchPipes(t);
    const dir = tmpDir(t);
    await fsIdle();
    const baseline = await snapshot();

    const printed: string[] = [];
    await withTimeout(nodeToDiff(spawn, 'diff', DIFF_OPTIONS, before, after, (patch) => printed.push(patch)), SLOW, 'the recipe');
    assert.deepEqual(printed, [PATCH]);
    const files = [path.join(dir, 'before'), path.join(dir, 'after')];
    fs.writeFileSync(files[0], before.join(''));
    fs.writeFileSync(files[1], after.join(''));
    const fromFiles = spawnSync('diff', [...DIFF_OPTIONS, ...files], { encoding: 'utf8' });
    assert.equal(fromFiles.status, 1, fromFiles.stderr);
    assert.equal(printed[0], fromFiles.stdout, 'the same patch as from regular files');
    assertBothRemoved(pipes);

    await allClosed(spawn);
    await fsIdle();
    await assertNoLeaks(baseline);
    calm();
  });

  test('recipe: Node → diff with equal texts → diff exits 0, the recipe prints an empty patch', async (t) => {
    const spawn = spawner(t);
    const calm = processWatch(t);
    const pipes = watchPipes(t);
    const printed: string[] = [];
    await withTimeout(nodeToDiff(spawn, 'diff', DIFF_OPTIONS, before, before, (patch) => printed.push(patch)), SLOW, 'the recipe');
    assert.deepEqual(printed, ['']);
    assertBothRemoved(pipes);
    await allClosed(spawn);
    calm();
  });

  // `true` stands for a diff that exits 0 without opening either pipe, as with --version: exitOk resolves, so without
  // the guard on 'exit' both senders would wait for a reader forever.
  const failures: Array<[what: string, command: string, options: string[], expected: (code: number | null) => string]> = [
    ['a command that exits 0 without opening the pipes (true)', 'true', DIFF_OPTIONS, () => 'diff exited (0)'],
    ['an invalid option', 'diff', ['--definitely-not-an-option'], (code) => `diff exited (${code})`],
    ['a command that is not there', 'no-such-diff-command', DIFF_OPTIONS, () => 'ENOENT'],
  ];
  for (const [what, command, options, expected] of failures) {
    test(`recipe: Node → diff with ${what} → the recipe rejects within 5 s; both pipes are removed`, async (t) => {
      const spawn = spawner(t);
      const calm = processWatch(t);
      const pipes = watchPipes(t);
      await fsIdle();
      const baseline = await snapshot();

      const printed: string[] = [];
      const failure = await withTimeout(
        rejection(nodeToDiff(spawn, command, options, before, after, (patch) => printed.push(patch)), 'the recipe resolved'),
        5_000,
        'the recipe to reject',
      );
      await allClosed(spawn);
      const { child } = spawn.runs[0];
      if (command === 'diff') assert.ok(child.exitCode !== null && child.exitCode > 1, `diff exited ${child.exitCode}`);
      const message = expected(child.exitCode);
      assert.ok(
        message === 'ENOENT' ? codeOf(failure) === 'ENOENT' : failure instanceof Error && failure.message === message,
        `expected ${message}, the recipe rejected with ${String(failure)}`,
      );
      assert.deepEqual(printed, [], 'nothing printed');
      assertBothRemoved(pipes);

      await fsIdle();
      await assertNoLeaks(baseline);
      calm();
    });
  }
});
