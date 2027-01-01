// Suites, tests and hooks on top of node:test, adding a per-layer default timeout, parameterised
// titles and the reporting of every test inside a skipped suite.
import * as nodeTest from 'node:test';
import { inspect } from 'node:util';

type Fn = (...args: any[]) => any;
type Body<A extends any[]> = (...args: A) => any;

export interface Each {
  <T extends any[] | [any]>(cases: readonly T[]): (name: string, fn: Body<T>, timeout?: number) => void;
  <T extends readonly any[]>(cases: readonly T[]): (
    name: string,
    fn: (...args: { -readonly [K in keyof T]: T[K] } extends infer U extends any[] ? U : never) => any,
    timeout?: number,
  ) => void;
  <T>(cases: readonly T[]): (name: string, fn: (arg: T) => any, timeout?: number) => void;
}

export interface Suite {
  (name: string, fn: () => any, timeout?: number): void;
  skip: (name: string, fn?: () => any, timeout?: number) => void;
  each: Each;
}

type Hook = (fn: () => any, timeout?: number) => void;

// The `%p` notation in test titles: quoted strings, bracketed arrays and objects with sorted keys.
function pretty(value: any): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(pretty).join(', ')}]`;
  if (typeof value === 'function') return `[Function ${value.name || 'anonymous'}]`;
  if (typeof value === 'object' && value !== null) {
    if (Object.getPrototypeOf(value) !== Object.prototype) return inspect(value);
    const entries = Object.keys(value).sort().map((key) => `"${key}": ${pretty(value[key])}`);
    return `{${entries.join(', ')}}`;
  }
  return Object.is(value, -0) ? '-0' : String(value);
}

function fillVariables(template: string, source: unknown): string {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return template;
  return template.replace(/\$([\w.]+)/g, (match, path: string) => {
    let value: any = source;
    for (const key of path.split('.')) {
      if (value == null || !(key in Object(value))) return match;
      value = value[key];
    }
    return typeof value === 'string' ? value : pretty(value);
  });
}

function formatValue(specifier: string, value: any): string {
  switch (specifier) {
    case 'p':
      return pretty(value);
    case 'j':
      return JSON.stringify(value);
    case 'd':
      return String(Number(value));
    case 'i':
      return String(parseInt(value, 10));
    case 'f':
      return String(parseFloat(value));
    default:
      return typeof value === 'object' && value !== null ? inspect(value, { depth: 0, compact: 3 }) : String(value);
  }
}

function formatTitle(template: string, row: readonly unknown[], index: number): string {
  let used = 0;
  return fillVariables(template, row[0]).replace(/%([sdifjop#%])/g, (match, specifier: string) => {
    if (specifier === '%') return '%';
    if (specifier === '#') return String(index);
    return used < row.length ? formatValue(specifier, row[used++]) : match;
  });
}

function eachOf(define: (name: string, fn: () => any, timeout?: number) => void): Each {
  return ((cases: readonly unknown[]) => (name: string, fn: Fn, timeout?: number) => {
    // A computed table that came out empty would otherwise make its tests disappear unnoticed.
    if (cases.length === 0) throw new Error(`empty table for the parameterised title "${name}"`);
    cases.forEach((item, index) => {
      const row = Array.isArray(item) ? item : [item];
      define(formatTitle(name, row, index), () => fn(...row), timeout);
    });
  }) as Each;
}

// Read per call: run.mts passes the layer's default to the test processes.
const timeoutOr = (timeout?: number): number => timeout ?? Number(process.env.TESTKIT_TIMEOUT_MS ?? 5000);

// A handle left open (an interval, a socket) keeps the test process alive, and node:test then waits for it forever.
// The deadline moves with every test and hook; its timer is unref'd, so it never delays a process that can end.
const GRACE_MS = Number(process.env.TESTKIT_GRACE_MS ?? 30000);
const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = globalThis;
let deadline: NodeJS.Timeout | undefined;

function extendDeadline(limit: number): void {
  realClearTimeout(deadline);
  deadline = realSetTimeout(() => {
    const open = process.getActiveResourcesInfo().join(', ');
    process.stderr.write(`the test process is still running after its tests ended; open resources: ${open}\n`);
    process.exit(1);
  }, limit + GRACE_MS).unref();
}
extendDeadline(0);

async function runWithDeadline(fn: () => any, limit: number): Promise<void> {
  extendDeadline(limit);
  try {
    await fn();
  } finally {
    extendDeadline(0);
  }
}

// True while the body of a skipped describe registers its contents.
let skipping = false;

// node:test's own `describe.skip` does not report the tests inside, so the body is run here
// and every test in it is registered as skipped.
function defineSuite(name: string, fn: () => any, skipped: boolean): void {
  const inherited = skipped || skipping;
  nodeTest.describe(name, () => {
    const outer = skipping;
    skipping = inherited;
    try {
      // The result is dropped on purpose: a describe body is synchronous.
      fn();
    } finally {
      skipping = outer;
    }
  });
}

function defineTest(name: string, fn: () => any, timeout?: number): void {
  if (skipping) nodeTest.it(name, { skip: true });
  else {
    const limit = timeoutOr(timeout);
    nodeTest.it(name, { timeout: limit }, () => runWithDeadline(fn, limit));
  }
}

export const describe: Suite = Object.assign((name: string, fn: () => any) => defineSuite(name, fn, false), {
  skip: (name: string, fn: () => any = () => {}) => defineSuite(name, fn, true),
  each: eachOf((name, fn) => defineSuite(name, fn, false)),
});

export const it: Suite = Object.assign(defineTest, {
  skip: (name: string) => {
    nodeTest.it(name, { skip: true });
  },
  each: eachOf(defineTest),
});

const nodeHook =
  (register: (fn: () => any, options: { timeout: number }) => void): Hook =>
  (fn, timeout) => {
    if (skipping) return;
    const limit = timeoutOr(timeout);
    register(() => runWithDeadline(fn, limit), { timeout: limit });
  };

export const test: Suite = it;
export const beforeAll: Hook = nodeHook(nodeTest.before);
export const afterAll: Hook = nodeHook(nodeTest.after);
export const beforeEach: Hook = nodeHook(nodeTest.beforeEach);
export const afterEach: Hook = nodeHook(nodeTest.afterEach);
