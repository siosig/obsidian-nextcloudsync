/**
 * Test doubles and fake time on top of `node:test`, plus module replacement
 * through `require.cache`.
 */
import { Module } from 'node:module';
import { mock } from 'node:test';

type Fn = (...args: any[]) => any;

export interface MockState<R, A extends any[]> {
  calls: A[];
  results: { type: 'return' | 'throw' | 'incomplete'; value: any }[];
  invocationCallOrder: number[];
}

export interface Mock<R = any, A extends any[] = any> extends Function {
  (...args: A): R;
  new (...args: A): R;
  mock: MockState<R, A>;
  /** Forgets the recorded calls. */
  mockClear(): this;
  /** Forgets the recorded calls and every implementation. */
  mockReset(): this;
  /** Resets, and puts the original member back when created by `spyOn`. */
  mockRestore(): void;
  getMockImplementation(): ((...args: A) => R) | undefined;
  mockImplementation(f?: (...args: A) => R): this;
  mockImplementationOnce(f: (...args: A) => R): this;
  mockReturnValue(v: R): this;
  mockReturnValueOnce(v: R): this;
  mockResolvedValue(v: Awaited<R>): this;
  mockResolvedValueOnce(v: Awaited<R>): this;
  mockRejectedValue(v: unknown): this;
  mockRejectedValueOnce(v: unknown): this;
}

type Method<T> = {
  [K in keyof T]-?: Required<T>[K] extends (...a: any[]) => any ? K : never;
}[keyof T] &
  string;

type Spy<F> = F extends (...a: infer A) => infer R ? Mock<R, A> : never;

interface MockFactory {
  (): Mock;
  <R, A extends any[] = any>(impl?: (...args: A) => R): Mock<R, A>;
}

interface Doubles {
  fn: MockFactory;
  spyOn<T extends object, K extends Method<T>>(target: T, key: K): Spy<Required<T>[K]>;
  /** Restores every `spyOn` target; doubles made by `fn` are left alone. */
  restoreAllMocks(): void;
  clearAllMocks(): void;
  useFakeTimers(): void;
  useRealTimers(): void;
  /** Drops the pending fake timers and keeps the fake clock installed. */
  clearAllTimers(): void;
  advanceTimersByTime(ms: number): void;
  advanceTimersByTimeAsync(ms: number): Promise<void>;
  /** Makes later `require` calls of `id`, resolved from `req`, return `exports`. */
  module(req: NodeJS.Require, id: string, exports: unknown): void;
  /** Resolves the bare `specifier` to the file at `absolutePath`. */
  alias(specifier: string, absolutePath: string): void;
}

let callOrder = 0;
const allMocks = new Set<any>();
const spies = new Set<any>();

interface Implementations {
  base: Fn | undefined;
  once: Fn[];
}

function callRecorded(m: any, impl: Implementations, self: unknown, args: unknown[]): unknown {
  m.mock.calls.push(args);
  m.mock.invocationCallOrder.push(++callOrder);
  const result: { type: 'return' | 'throw' | 'incomplete'; value: unknown } = {
    type: 'incomplete',
    value: undefined,
  };
  m.mock.results.push(result);
  try {
    const f = impl.once.shift() ?? impl.base;
    const value = f?.apply(self, args);
    result.type = 'return';
    result.value = value;
    return value;
  } catch (error) {
    result.type = 'throw';
    result.value = error;
    throw error;
  }
}

/** The `mockReturnValue` family, expressed through the two implementation setters. */
function addValueStubs(m: any): void {
  const rejecting = (v: unknown) => async () => {
    throw v;
  };
  m.mockReturnValue = (v: unknown) => m.mockImplementation(() => v);
  m.mockReturnValueOnce = (v: unknown) => m.mockImplementationOnce(() => v);
  m.mockResolvedValue = (v: unknown) => m.mockImplementation(async () => v);
  m.mockResolvedValueOnce = (v: unknown) => m.mockImplementationOnce(async () => v);
  m.mockRejectedValue = (v: unknown) => m.mockImplementation(rejecting(v));
  m.mockRejectedValueOnce = (v: unknown) => m.mockImplementationOnce(rejecting(v));
}

function createMock(base?: Fn): any {
  const impl: Implementations = { base, once: [] };
  const m: any = function (this: unknown, ...args: unknown[]) {
    return callRecorded(m, impl, this, args);
  };

  m.mockClear = () => {
    m.mock = { calls: [], results: [], invocationCallOrder: [] };
    return m;
  };
  m.mockReset = () => {
    impl.base = undefined;
    impl.once = [];
    return m.mockClear();
  };
  m.mockRestore = () => {
    m.mockReset();
  };
  m.getMockImplementation = () => impl.base;
  m.mockImplementation = (f?: Fn) => {
    impl.base = f;
    return m;
  };
  m.mockImplementationOnce = (f: Fn) => {
    impl.once.push(f);
    return m;
  };
  addValueStubs(m);

  m.mockClear();
  allMocks.add(m);
  return m;
}

function spyOnMethod(target: any, key: string): any {
  const own = Object.getOwnPropertyDescriptor(target, key);
  const original = target[key];
  if (typeof original !== 'function') throw new TypeError(`spyOn: ${key} is not a function`);
  // Wrapping a double a second time would leave the first one behind on restore.
  if (allMocks.has(original)) return original;

  const spy = createMock(function (this: unknown, ...args: unknown[]) {
    return original.apply(this, args);
  });
  spy.mockRestore = () => {
    spy.mockReset();
    if (own) Object.defineProperty(target, key, own);
    else delete target[key];
    spies.delete(spy);
  };
  Object.defineProperty(target, key, {
    value: spy,
    writable: true,
    configurable: true,
    enumerable: own?.enumerable ?? true,
  });
  spies.add(spy);
  return spy;
}

// Captured before any test can fake the timers.
const realImmediate = setImmediate;
const nextImmediate = () => new Promise<void>((done) => realImmediate(done));
let timersFaked = false;

function installFakeTimers(now: number): void {
  mock.timers.reset();
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'setImmediate', 'Date'], now });
  timersFaked = true;
}

export const doubles: Doubles = {
  fn: createMock as MockFactory,
  spyOn: spyOnMethod as Doubles['spyOn'],
  restoreAllMocks() {
    for (const spy of [...spies]) spy.mockRestore();
  },
  clearAllMocks() {
    for (const m of allMocks) m.mockClear();
  },
  useFakeTimers() {
    // Reset first so that `Date.now()` reads the real clock.
    mock.timers.reset();
    installFakeTimers(Date.now());
  },
  useRealTimers() {
    mock.timers.reset();
    timersFaked = false;
  },
  clearAllTimers() {
    // `node:test` can only drop timers by resetting, so reinstall at the same fake time.
    if (timersFaked) installFakeTimers(Date.now());
  },
  advanceTimersByTime(ms) {
    mock.timers.tick(ms);
  },
  async advanceTimersByTimeAsync(ms) {
    await nextImmediate();
    for (let i = 0; i < ms; i++) {
      mock.timers.tick(1);
      await nextImmediate();
    }
  },
  module(req, id, exports) {
    const filename = req.resolve(id);
    req.cache[filename] = Object.assign(new Module(filename), {
      filename,
      loaded: true,
      exports,
    });
  },
  alias(specifier, absolutePath) {
    // The map is created by the loader hooks that resolve from it.
    (globalThis as any).__testkitModules.aliases.set(specifier, absolutePath);
  },
};
