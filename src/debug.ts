import { debuglog } from 'node:util';

export const debug: (fmt: string, ...args: unknown[]) => void = debuglog('named-pipes');
