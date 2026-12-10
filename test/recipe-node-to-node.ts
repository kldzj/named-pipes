// The README recipe "Node → Node: two processes that start in either order" as one program, which
// test/recipes.test.ts runs as two processes: `node recipe-node-to-node.js producer|consumer <name>` runs that side.
// Each side is the README's code, line for line (keep in sync; test/recipes.test.ts checks it), with these
// substitutions: the pipe's name comes from the command line (the README's is 'my-app-events'), the package is
// imported from ../src, and the code is inside a function, because this file is compiled to CommonJS, which has no
// top-level await.
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { createNamedPipe } from '../src/index';

async function producer(name: string): Promise<void> {
  // README recipe — keep in sync: the producer
  const events = [{ type: 'started' }, { type: 'progress', percent: 50 }, { type: 'done' }];

  const pipe = createNamedPipe(name);                                     // the same name in both processes
  try {
    const sender = await pipe.createSender({ create: 'auto' }).connect(); // creates the pipe, or joins the consumer's
    await pipeline(events.map((event) => JSON.stringify(event) + '\n'), sender);
  } finally {
    await pipe.destroy();
  }
  // end of the README recipe
}

async function consumer(name: string): Promise<void> {
  // README recipe — keep in sync: the consumer
  const pipe = createNamedPipe(name);
  try {
    const receiver = await pipe.createReceiver({ create: 'auto' }).connect(); // creates the pipe, or joins the producer's
    for await (const line of createInterface({ input: receiver })) console.log(JSON.parse(line));
  } finally {
    await pipe.destroy();
  }
  // end of the README recipe
}

const [side, name] = process.argv.slice(2);
const run = side === 'producer' ? producer : side === 'consumer' ? consumer : undefined;
if (run === undefined || name === undefined) throw new Error('usage: node recipe-node-to-node.js producer|consumer <name>');
// What a rejected top-level await does in an ES module: the error is printed and the exit code is 1.
run(name).catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
