// Assertions for `node:test`. Equality is recursive: `toEqual` ignores undefined properties,
// `toStrictEqual` also compares them, array holes and prototypes.
import { AssertionError } from 'node:assert';
import { inspect } from 'node:util';

export interface Matchers<R> {
  toBe(expected: unknown): R;
  toEqual<E = unknown>(expected: E): R;
  toStrictEqual(expected: unknown): R;
  toMatchObject(expected: object): R;
  toBeUndefined(): R;
  toBeDefined(): R;
  toBeNull(): R;
  toBeNaN(): R;
  toBeTruthy(): R;
  toBeFalsy(): R;
  toBeInstanceOf(expected: abstract new (...args: never[]) => unknown): R;
  toBeGreaterThan(expected: number | bigint): R;
  toBeGreaterThanOrEqual(expected: number | bigint): R;
  toBeLessThan(expected: number | bigint): R;
  toBeLessThanOrEqual(expected: number | bigint): R;
  toContain(expected: unknown): R;
  toContainEqual(expected: unknown): R;
  toHaveLength(expected: number): R;
  toMatch(expected: string | RegExp): R;
  toHaveProperty(path: string | readonly (string | number)[], value?: unknown): R;
  toThrow(expected?: unknown): R;
  toHaveBeenCalled(): R;
  toHaveBeenCalledTimes(expected: number): R;
  toHaveBeenCalledWith(...expected: unknown[]): R;
  toHaveBeenLastCalledWith(...expected: unknown[]): R;
  toHaveBeenNthCalledWith(nth: number, ...expected: unknown[]): R;
}

export interface PromiseMatchers extends Matchers<Promise<void>> {
  not: Matchers<Promise<void>>;
}

export interface Assertion extends Matchers<void> {
  not: Matchers<void>;
  resolves: PromiseMatchers;
  rejects: PromiseMatchers;
}

// The asymmetric matchers return `any` so that they can stand in for a value of any declared type.
export interface Expect {
  (actual: unknown): Assertion;
  any(constructor: unknown): any;
  anything(): any;
  arrayContaining(sample: readonly unknown[]): any;
  objectContaining(sample: object): any;
  stringContaining(sample: string): any;
  stringMatching(sample: string | RegExp): any;
}

type Loose = Record<PropertyKey, unknown>;
type Tester = (a: unknown, b: unknown, testers: Tester[]) => boolean | undefined;
interface AsymmetricMatcher {
  asymmetricMatch(other: unknown): boolean;
}
interface MockLike {
  mock: { calls: unknown[][] };
}

const tagOf = (value: unknown): string => Object.prototype.toString.call(value);
const isObject = (value: unknown): value is Loose => value !== null && typeof value === 'object';
const hasOwn = (object: unknown, key: PropertyKey): boolean => Object.prototype.hasOwnProperty.call(object, key);

function isAsymmetric(value: unknown): value is AsymmetricMatcher {
  return !!value && tagOf((value as Loose).asymmetricMatch) === '[object Function]';
}

function enumerableSymbols(object: object): symbol[] {
  return Object.getOwnPropertySymbols(object).filter((s) => Object.prototype.propertyIsEnumerable.call(object, s));
}

function objectKeys(object: object): PropertyKey[] {
  return [...Object.keys(object), ...enumerableSymbols(object)];
}

function ownKeys(object: unknown): PropertyKey[] {
  const keys: PropertyKey[] = [];
  for (const key in object as object) {
    if (hasOwn(object, key)) keys.push(key);
  }
  return [...keys, ...enumerableSymbols(Object(object) as object)];
}

// `strict` makes a missing key differ from a key holding `undefined`.
function equals(a: unknown, b: unknown, testers: Tester[] = [], strict = false): boolean {
  return deepEquals(a, b, [], [], testers, strict);
}

function deepEquals(a: unknown, b: unknown, aStack: unknown[], bStack: unknown[], testers: Tester[], strict: boolean): boolean {
  const aIsAsymmetric = isAsymmetric(a);
  const bIsAsymmetric = isAsymmetric(b);
  if (aIsAsymmetric && !bIsAsymmetric) return a.asymmetricMatch(b);
  if (bIsAsymmetric && !aIsAsymmetric) return b.asymmetricMatch(a);
  for (const tester of testers) {
    const result = tester(a, b, testers);
    if (result !== undefined) return result;
  }
  if (a instanceof Error && b instanceof Error) return a.message === b.message;
  if (Object.is(a, b)) return true;
  if (a === null || b === null) return false;
  const tag = tagOf(a);
  if (tag !== tagOf(b)) return false;
  switch (tag) {
    case '[object Boolean]':
    case '[object String]':
    case '[object Number]':
      if (typeof a !== typeof b || (typeof a !== 'object' && typeof b !== 'object')) return false;
      return Object.is((a as object).valueOf(), (b as object).valueOf());
    case '[object Date]':
      return Number(a) === Number(b);
    case '[object RegExp]':
      return (a as RegExp).source === (b as RegExp).source && (a as RegExp).flags === (b as RegExp).flags;
    case '[object URL]':
      return (a as URL).href === (b as URL).href;
  }
  if (typeof a !== 'object' || typeof b !== 'object') return false;
  // Circular structures are equal only if both refer back to the same depth.
  for (let i = aStack.length - 1; i >= 0; i--) {
    if (aStack[i] === a) return bStack[i] === b;
    if (bStack[i] === b) return false;
  }
  const x = a as Loose;
  const y = b as Loose;
  if (strict && tag === '[object Array]' && (a as unknown[]).length !== (b as unknown[]).length) return false;
  const aKeys = ownKeys(x);
  const bKeys = ownKeys(y);
  if (!strict) {
    for (const key of bKeys) {
      if ((isAsymmetric(y[key]) || y[key] === undefined) && !hasOwn(x, key)) aKeys.push(key);
    }
    for (const key of aKeys) {
      if ((isAsymmetric(x[key]) || x[key] === undefined) && !hasOwn(y, key)) bKeys.push(key);
    }
  }
  if (aKeys.length !== bKeys.length) return false;
  aStack.push(a);
  bStack.push(b);
  for (let i = aKeys.length - 1; i >= 0; i--) {
    const key = aKeys[i];
    const present = hasOwn(y, key) || (!strict && (isAsymmetric(x[key]) || x[key] === undefined));
    if (!present || !deepEquals(x[key], y[key], aStack, bStack, testers, strict)) return false;
  }
  aStack.pop();
  bStack.pop();
  return true;
}

function isNativeFunction(value: unknown): boolean {
  return typeof value === 'function' && Function.prototype.toString.call(value).includes('[native code]');
}

// Constructors differ across realms (structuredClone, vm), so native ones are matched by name.
function sameNativeConstructor(a: Function | undefined, b: Function | undefined): boolean {
  return a != null && b != null && a.name === b.name && isNativeFunction(a) && isNativeFunction(b);
}

function iterableEntries(value: object): [PropertyKey, unknown][] {
  const symbols = Object.getOwnPropertySymbols(value).filter((key) => key !== Symbol.iterator);
  return [...symbols.map((key): [PropertyKey, unknown] => [key, (value as Loose)[key]]), ...Object.entries(value)];
}

// Sets and maps compare without order, other iterables item by item.
function iterableEquality(a: unknown, b: unknown, testers: Tester[], aStack: unknown[] = [], bStack: unknown[] = []): boolean | undefined {
  if (!isObject(a) || !isObject(b)) return undefined;
  if (Array.isArray(a) || Array.isArray(b) || ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) return undefined;
  const x = a as any;
  const y = b as any;
  if (!x[Symbol.iterator] || !y[Symbol.iterator]) return undefined;
  if (x.constructor !== y.constructor && !sameNativeConstructor(x.constructor, y.constructor)) return false;
  for (let i = aStack.length - 1; i >= 0; i--) {
    if (aStack[i] === a) return bStack[i] === b;
  }
  aStack.push(a);
  bStack.push(b);
  const withStack: Tester = (l, r) => iterableEquality(l, r, [...nested], [...aStack], [...bStack]);
  const nested: Tester[] = [...testers.filter((t) => t !== iterableTester), withStack];
  const same = (l: unknown, r: unknown): boolean => equals(l, r, nested);
  const done = (result: boolean): boolean => {
    aStack.pop();
    bStack.pop();
    return result;
  };

  if (x.size !== undefined) {
    if (x.size !== y.size) return false;
    if (tagOf(a) === '[object Set]') {
      return done([...x].every((value) => y.has(value) || [...y].some((other) => same(value, other))));
    }
    if (tagOf(a) === '[object Map]') {
      return done([...x].every(([key, value]) =>
        (y.has(key) && same(value, y.get(key))) || [...y].some(([k, v]) => same(key, k) && same(value, v))));
    }
  }
  let aIterator: Iterator<unknown>;
  let bIterator: Iterator<unknown>;
  try {
    aIterator = x[Symbol.iterator]();
    bIterator = y[Symbol.iterator]();
  } catch {
    done(false);
    return undefined;
  }
  for (let step = aIterator.next(); !step.done; step = aIterator.next()) {
    const other = bIterator.next();
    if (other.done || !same(step.value, other.value)) return false;
  }
  if (!bIterator.next().done) return false;
  return done(equals(iterableEntries(a), iterableEntries(b)));
}
const iterableTester: Tester = (a, b, testers) => iterableEquality(a, b, testers);

function hasPropertyInObject(object: unknown, key: PropertyKey): boolean {
  if (!isObject(object) || object === Object.prototype) return false;
  return hasOwn(object, key) || hasPropertyInObject(Object.getPrototypeOf(object), key);
}

function isObjectWithKeys(value: unknown): value is Loose {
  return isObject(value) && !(value instanceof Error) && !Array.isArray(value) && !(value instanceof Date) &&
    !(value instanceof Set) && !(value instanceof Map);
}

// Partial match of plain objects; arrays fall through to the length-checking comparison.
const subsetTester: Tester = (object, subset, testers) => {
  const others = testers.filter((t) => t !== subsetTester);
  const seen = new WeakSet<object>();
  const match: Tester = (received, expected) => {
    if (!isObjectWithKeys(expected) || seen.has(expected)) return undefined;
    seen.add(expected);
    const result = objectKeys(expected).every((key) => {
      const child = (expected as Loose)[key];
      if (isObjectWithKeys(child) && seen.has(child)) return equals((received as Loose)[key], child, others);
      const found = received != null && hasPropertyInObject(received, key) &&
        equals((received as Loose)[key], child, [...others, match]);
      if (isObject(child)) seen.delete(child);
      return found;
    });
    seen.delete(expected);
    return result;
  };
  return match(object, subset, testers);
};

const typeTester: Tester = (a, b) => {
  if (a == null || b == null) return undefined;
  const x = (a as object).constructor as Function | undefined;
  const y = (b as object).constructor as Function | undefined;
  if (x === y || (Array.isArray(a) && Array.isArray(b)) || sameNativeConstructor(x, y)) return undefined;
  return false;
};

const sparseArrayTester: Tester = (a, b, testers) => {
  if (!Array.isArray(a) || !Array.isArray(b)) return undefined;
  const others = testers.filter((t) => t !== sparseArrayTester);
  return equals(a, b, others, true) && equals(Object.keys(a), Object.keys(b));
};

const arrayBufferTester: Tester = (a, b) => {
  let x: Uint8Array;
  let y: Uint8Array;
  if (tagOf(a) === '[object ArrayBuffer]' && tagOf(b) === '[object ArrayBuffer]') {
    x = new Uint8Array(a as ArrayBuffer);
    y = new Uint8Array(b as ArrayBuffer);
  } else if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) {
    x = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    y = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  } else {
    return undefined;
  }
  return x.length === y.length && x.every((byte, i) => byte === y[i]);
};

const looseTesters: Tester[] = [iterableTester];

function strictEquals(received: unknown, expected: unknown): boolean {
  return equals(received, expected, [iterableTester, typeTester, sparseArrayTester, arrayBufferTester], true);
}

function asymmetric(asymmetricMatch: (other: unknown) => boolean): AsymmetricMatcher {
  return { asymmetricMatch };
}

const primitiveWrappers = new Map<unknown, string>([
  [String, 'string'], [Number, 'number'], [Function, 'function'], [Boolean, 'boolean'], [BigInt, 'bigint'], [Symbol, 'symbol'],
]);

function anyOf(constructor: unknown): AsymmetricMatcher {
  if (constructor === undefined) throw new TypeError('expect.any: a constructor is required');
  return asymmetric((other) => {
    const primitive = primitiveWrappers.get(constructor);
    if (primitive !== undefined) return typeof other === primitive || other instanceof (constructor as Function);
    if (constructor === Object) return typeof other === 'object';
    if (constructor === Array) return Array.isArray(other);
    return other instanceof (constructor as Function);
  });
}

function arrayContaining(sample: readonly unknown[]): AsymmetricMatcher {
  if (!Array.isArray(sample)) throw new TypeError('expect.arrayContaining: the sample must be an array');
  return asymmetric((other) =>
    sample.length === 0 || (Array.isArray(other) && sample.every((item) => other.some((value) => equals(item, value)))));
}

function objectContaining(sample: object): AsymmetricMatcher {
  if (typeof sample !== 'object') throw new TypeError('expect.objectContaining: the sample must be an object');
  return asymmetric((other) => {
    if (typeof other !== 'object' || Array.isArray(other)) return false;
    return objectKeys(sample).every((key) => {
      let owner: unknown = other;
      while (owner && !hasOwn(owner, key)) owner = Object.getPrototypeOf(owner);
      return !!owner && equals((sample as Loose)[key], (other as Loose)[key]);
    });
  });
}

function stringContaining(sample: string): AsymmetricMatcher {
  if (tagOf(sample) !== '[object String]') throw new TypeError('expect.stringContaining: the sample must be a string');
  return asymmetric((other) => tagOf(other) === '[object String]' && (other as string).includes(sample));
}

function stringMatching(sample: string | RegExp): AsymmetricMatcher {
  if (tagOf(sample) !== '[object String]' && tagOf(sample) !== '[object RegExp]') {
    throw new TypeError('expect.stringMatching: the sample must be a string or a RegExp');
  }
  const pattern = new RegExp(sample);
  return asymmetric((other) => tagOf(other) === '[object String]' && pattern.test(other as string));
}

const show = (value: unknown): string => inspect(value, { depth: 6, maxArrayLength: 50, breakLength: 100 });

function invalid(matcher: string, problem: string, value: unknown): never {
  throw new TypeError(`${matcher}: ${problem}: ${show(value)}`);
}

function compareNumbers(
  matcher: string, received: unknown, expected: unknown, compare: (a: number, b: number) => boolean,
): boolean {
  for (const value of [received, expected]) {
    if (typeof value !== 'number' && typeof value !== 'bigint') invalid(matcher, 'not a number', value);
  }
  return compare(received as number, expected as number);
}

function nonNegativeInteger(matcher: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    invalid(matcher, 'expected a non-negative integer', value);
  }
  return value;
}

function contains(received: unknown, expected: unknown): boolean {
  if (received == null) invalid('toContain', 'received is null or undefined', received);
  if (typeof received === 'string') {
    if (typeof expected !== 'string') invalid('toContain', 'expected is not a string', expected);
    return received.includes(expected);
  }
  return [...(received as Iterable<unknown>)].indexOf(expected) !== -1;
}

function containsEqual(received: unknown, expected: unknown): boolean {
  if (received == null) invalid('toContainEqual', 'received is null or undefined', received);
  return [...(received as Iterable<unknown>)].some((item) => equals(item, expected, looseTesters));
}

function hasLength(received: unknown, expected: unknown): boolean {
  const length = (received as { length?: unknown } | null | undefined)?.length;
  if (typeof length !== 'number') invalid('toHaveLength', 'received has no length', received);
  return length === nonNegativeInteger('toHaveLength', expected);
}

function matchesPattern(received: unknown, expected: unknown): boolean {
  if (typeof received !== 'string') invalid('toMatch', 'received is not a string', received);
  if (typeof expected === 'string') return received.includes(expected);
  if (typeof (expected as RegExp | undefined)?.test !== 'function') invalid('toMatch', 'expected is not a pattern', expected);
  return new RegExp(expected as RegExp).test(received);
}

function matchesObject(received: unknown, expected: unknown): boolean {
  if (!isObject(received)) invalid('toMatchObject', 'received is not an object', received);
  if (!isObject(expected)) invalid('toMatchObject', 'expected is not an object', expected);
  return equals(received, expected, [iterableTester, subsetTester]);
}

// A string path is split on dots and brackets.
function splitPath(path: string): string[] {
  if (path === '') return [''];
  const parts = path[0] === '.' ? [''] : [];
  return [...parts, ...(path.match(/[^.[\]]+|(?=(?:\.)(?:\.|$))/g) ?? [])];
}

function hasProperty(received: unknown, args: unknown[]): boolean {
  const [path, expected] = args;
  if (received === null || received === undefined) invalid('toHaveProperty', 'received is null or undefined', received);
  if (typeof path !== 'string' && !Array.isArray(path)) invalid('toHaveProperty', 'path is not a string or an array', path);
  const parts: PropertyKey[] = typeof path === 'string' ? splitPath(path) : (path as PropertyKey[]);
  if (Array.isArray(path) && parts.length === 0) invalid('toHaveProperty', 'path is empty', path);
  let owner: unknown = received;
  for (const key of parts.slice(0, -1)) {
    owner = (owner as Loose)[key];
    if (owner === null || owner === undefined) return false;
  }
  if (parts.length === 0) return false;
  const last = parts[parts.length - 1];
  const value = (owner as Loose)[last];
  const defined = Object(owner) === owner && last in (owner as object);
  if (args.length === 2 && defined) return equals(value, expected, looseTesters);
  return value !== undefined || defined;
}

function mockCalls(matcher: string, received: unknown): unknown[][] {
  const calls = typeof received === 'function' ? (received as Partial<MockLike>).mock?.calls : undefined;
  if (!Array.isArray(calls)) invalid(matcher, 'received is not a mock function', received);
  return calls;
}

function sameCall(expected: unknown[], call: unknown[]): boolean {
  return call.length === expected.length && equals(expected, call, looseTesters);
}

function nthCallMatches(received: unknown, args: unknown[]): boolean {
  const [nth, ...expected] = args;
  const calls = mockCalls('toHaveBeenNthCalledWith', received);
  if (typeof nth !== 'number' || !Number.isSafeInteger(nth) || nth < 1) {
    invalid('toHaveBeenNthCalledWith', 'n is not a positive integer', nth);
  }
  return nth <= calls.length && sameCall(expected, calls[nth - 1]);
}

interface Thrown {
  value: unknown;
  message: string;
  isError: boolean;
}

function describeThrown(value: unknown): Thrown {
  const error = value as Partial<Error> | null | undefined;
  const hasMessage = typeof error?.message === 'string';
  return {
    value,
    message: hasMessage ? (error.message as string) : String(value),
    isError: hasMessage && typeof error.name === 'string' && typeof error.stack === 'string',
  };
}

const isErrorValue = (value: unknown): boolean =>
  ['[object Error]', '[object Exception]', '[object DOMException]'].includes(tagOf(value)) || value instanceof Error;

// A settled promise passes its value instead of a function to call.
function catchThrown(received: unknown, fromPromise: boolean): Thrown | null {
  if (fromPromise && isErrorValue(received)) return describeThrown(received);
  if (typeof received !== 'function') {
    if (!fromPromise) invalid('toThrow', 'received is not a function', received);
    return null;
  }
  try {
    received();
  } catch (error) {
    return describeThrown(error);
  }
  return null;
}

function serializeError(error: unknown): unknown {
  if (!isObject(error)) return error;
  const result: Loose = {};
  for (const name of Object.getOwnPropertyNames(error).sort()) {
    if (name === 'stack' || name === 'fileName' || name === 'lineNumber') continue;
    result[name] = name === 'cause' ? serializeError(error[name]) : error[name];
  }
  return result;
}

function messageAndCause(error: unknown): unknown {
  const { cause, message } = error as Error;
  if (!cause) return message;
  const seen = new WeakSet<object>();
  return JSON.stringify(serializeError(error), (_key, value: unknown) => {
    if (isObject(value)) {
      if (seen.has(value)) return undefined;
      seen.add(value);
    }
    return typeof value === 'bigint' || value === undefined ? String(value) : value;
  });
}

function throwsExpected(received: unknown, expected: unknown, fromPromise: boolean): boolean {
  const thrown = catchThrown(received, fromPromise);
  if (expected === undefined) return thrown !== null;
  if (typeof expected === 'function') return thrown !== null && thrown.value instanceof expected;
  if (typeof expected === 'string') return thrown !== null && thrown.message.includes(expected);
  if (expected !== null && typeof (expected as RegExp).test === 'function') {
    return thrown !== null && (expected as RegExp).test(thrown.message);
  }
  if (expected !== null && typeof (expected as AsymmetricMatcher).asymmetricMatch === 'function') {
    return thrown !== null && (expected as AsymmetricMatcher).asymmetricMatch(thrown.value);
  }
  if (expected === null || typeof expected !== 'object') invalid('toThrow', 'unsupported expected value', expected);
  const wanted = expected as Error;
  const wantedDetail = messageAndCause(wanted);
  // Read before the message check: a thrown `null` or `undefined` is a TypeError even under `.not`.
  const thrownDetail = thrown === null ? null : messageAndCause(thrown.value);
  if (thrown === null || thrown.message !== wanted.message || thrownDetail !== wantedDetail) return false;
  return !thrown.isError || !(wanted instanceof Error) || wanted.constructor.name === Error.name ||
    thrown.value instanceof wanted.constructor;
}

type Predicate = (received: unknown, args: unknown[], fromPromise: boolean) => boolean;

const predicates: Record<keyof Matchers<void>, Predicate> = {
  toBe: (r, [e]) => Object.is(r, e),
  toEqual: (r, [e]) => equals(r, e, looseTesters),
  toStrictEqual: (r, [e]) => strictEquals(r, e),
  toMatchObject: (r, [e]) => matchesObject(r, e),
  toBeUndefined: (r) => r === undefined,
  toBeDefined: (r) => r !== undefined,
  toBeNull: (r) => r === null,
  toBeNaN: (r) => Number.isNaN(r),
  toBeTruthy: (r) => !!r,
  toBeFalsy: (r) => !r,
  toBeInstanceOf: (r, [e]) => {
    if (typeof e !== 'function') invalid('toBeInstanceOf', 'expected is not a constructor', e);
    return r instanceof e;
  },
  toBeGreaterThan: (r, [e]) => compareNumbers('toBeGreaterThan', r, e, (a, b) => a > b),
  toBeGreaterThanOrEqual: (r, [e]) => compareNumbers('toBeGreaterThanOrEqual', r, e, (a, b) => a >= b),
  toBeLessThan: (r, [e]) => compareNumbers('toBeLessThan', r, e, (a, b) => a < b),
  toBeLessThanOrEqual: (r, [e]) => compareNumbers('toBeLessThanOrEqual', r, e, (a, b) => a <= b),
  toContain: (r, [e]) => contains(r, e),
  toContainEqual: (r, [e]) => containsEqual(r, e),
  toHaveLength: (r, [e]) => hasLength(r, e),
  toMatch: (r, [e]) => matchesPattern(r, e),
  toHaveProperty: (r, args) => hasProperty(r, args),
  toThrow: (r, [e], fromPromise) => throwsExpected(r, e, fromPromise),
  toHaveBeenCalled: (r) => mockCalls('toHaveBeenCalled', r).length > 0,
  toHaveBeenCalledTimes: (r, [n]) =>
    mockCalls('toHaveBeenCalledTimes', r).length === nonNegativeInteger('toHaveBeenCalledTimes', n),
  toHaveBeenCalledWith: (r, args) => mockCalls('toHaveBeenCalledWith', r).some((call) => sameCall(args, call)),
  toHaveBeenLastCalledWith: (r, args) => {
    const calls = mockCalls('toHaveBeenLastCalledWith', r);
    return calls.length > 0 && sameCall(args, calls[calls.length - 1]);
  },
  toHaveBeenNthCalledWith: (r, args) => nthCallMatches(r, args),
};

type Mode = 'resolves' | 'rejects';
type MatcherFunction = (...args: unknown[]) => unknown;

interface Check {
  name: keyof Matchers<void>;
  args: unknown[];
  negated: boolean;
  mode: Mode | undefined;
  from: MatcherFunction;
}

function check(received: unknown, { name, args, negated, mode, from }: Check): void {
  if (predicates[name](received, args, mode !== undefined) !== negated) return;
  const label = `expect(received)${mode ? `.${mode}` : ''}${negated ? '.not' : ''}.${name}`;
  throw new AssertionError({
    message: `${label}\nexpected: ${args.map(show).join(', ')}\nreceived: ${show(received)}`,
    actual: received,
    expected: args[0],
    operator: name,
    stackStartFn: from,
  });
}

type SettledCheck = Check & { mode: Mode };

async function checkSettled(target: unknown, request: SettledCheck): Promise<void> {
  const { mode, name } = request;
  const promise = (typeof target === 'function' ? target() : target) as PromiseLike<unknown> | null | undefined;
  if (typeof promise?.then !== 'function') invalid(mode, 'received is not a promise', promise);
  let outcome: { rejected: boolean; value: unknown };
  try {
    outcome = { rejected: false, value: await promise };
  } catch (error) {
    outcome = { rejected: true, value: error };
  }
  if (outcome.rejected !== (mode === 'rejects')) {
    throw new AssertionError({
      message: `expect(received).${mode}.${name}: the promise ${outcome.rejected ? 'rejected' : 'resolved'}\n` +
        `expected: ${request.args.map(show).join(', ')}\nreceived: ${show(outcome.value)}`,
      actual: outcome.value,
      operator: name,
    });
  }
  check(outcome.value, request);
}

// A failure raised after `await` has lost the caller's frame, so it takes the stack of the call.
function checkSettledAtCallSite(target: unknown, request: SettledCheck): Promise<void> {
  const site: { stack?: string } = {};
  Error.captureStackTrace(site, request.from);
  return checkSettled(target, request).catch((error: unknown) => {
    if (error instanceof Error && site.stack !== undefined) {
      error.stack = `${error.name}: ${error.message}${site.stack.slice(site.stack.indexOf('\n'))}`;
    }
    throw error;
  });
}

function matchersFor(received: unknown, negated: boolean, mode?: Mode): any {
  const matchers: Partial<Record<keyof Matchers<void>, MatcherFunction>> = {};
  for (const name of Object.keys(predicates) as (keyof Matchers<void>)[]) {
    const matcher: MatcherFunction = (...args) => {
      const request = { name, args, negated, mode, from: matcher };
      return mode ? checkSettledAtCallSite(received, { ...request, mode }) : check(received, request);
    };
    matchers[name] = matcher;
  }
  return matchers;
}

function assertion(actual: unknown): Assertion {
  const promiseMatchers = (mode: Mode): PromiseMatchers =>
    Object.assign(matchersFor(actual, false, mode), { not: matchersFor(actual, true, mode) });
  return Object.assign(matchersFor(actual, false), {
    not: matchersFor(actual, true),
    resolves: promiseMatchers('resolves'),
    rejects: promiseMatchers('rejects'),
  });
}

export const expect: Expect = Object.assign(assertion, {
  any: anyOf,
  anything: () => asymmetric((other) => other != null),
  arrayContaining,
  objectContaining,
  stringContaining,
  stringMatching,
});
