// Verdicts are judged with node:assert: a broken `expect` must not vouch for itself.
import assert, { AssertionError } from 'node:assert';
import { describe, doubles, expect, it, type Matchers } from '../../testkit';

type Name = keyof Matchers<void>;
type Row = [name: Name, actual: unknown, args: unknown[], holds: boolean];

class Point {
  constructor(readonly x: number) {}
}

const called = (...calls: unknown[][]) => {
  const mock = doubles.fn();
  for (const call of calls) mock(...call);
  return mock;
};
const thrower = (error: unknown) => () => {
  throw error;
};
const circular = (value: number): object => {
  const node: { value: number; self?: unknown } = { value };
  node.self = node;
  return node;
};

const shared = {};
const twice = called([1, { a: 2 }], ['z']);

const rows: Row[] = [
  ['toBe', shared, [shared], true],
  ['toBe', {}, [{}], false],
  ['toBe', NaN, [NaN], true],
  ['toBe', 0, [-0], false],
  ['toEqual', { a: [1, { b: 2 }] }, [{ a: [1, { b: 2 }] }], true],
  ['toEqual', { a: [1, { b: 2 }] }, [{ a: [1, { b: 3 }] }], false],
  ['toEqual', { a: 1, b: undefined }, [{ a: 1 }], true],
  // eslint-disable-next-line no-sparse-arrays
  ['toEqual', [1, , 3], [[1, undefined, 3]], true],
  ['toEqual', new Point(1), [{ x: 1 }], true],
  ['toEqual', 0, [-0], false],
  ['toEqual', new Date(1), [new Date(2)], false],
  ['toEqual', /a/g, [/a/i], false],
  ['toEqual', new Map([['k', 1]]), [new Map([['k', 1]])], true],
  ['toEqual', new Map([['k', 1]]), [new Map([['k', 2]])], false],
  ['toEqual', new Set([1, 2]), [new Set([2, 1])], true],
  ['toEqual', new Set([1, 2]), [new Set([1, 3])], false],
  ['toEqual', new Uint8Array([1, 2]), [new Uint8Array([1, 3])], false],
  ['toEqual', new Error('a'), [new Error('b')], false],
  ['toEqual', new URLSearchParams('a=1'), [new URLSearchParams('a=2')], false],
  ['toEqual', circular(1), [circular(1)], true],
  ['toEqual', circular(1), [circular(2)], false],
  ['toStrictEqual', { a: [1] }, [{ a: [1] }], true],
  ['toStrictEqual', { a: 1, b: undefined }, [{ a: 1 }], false],
  // eslint-disable-next-line no-sparse-arrays
  ['toStrictEqual', [1, , 3], [[1, undefined, 3]], false],
  ['toStrictEqual', new Point(1), [{ x: 1 }], false],
  ['toStrictEqual', new Uint8Array([1]).buffer, [new Uint8Array([2]).buffer], false],
  ['toMatchObject', { a: 1, b: { c: 2, d: 3 } }, [{ b: { c: 2 } }], true],
  ['toMatchObject', { a: 1, b: { c: 2 } }, [{ b: { c: 3 } }], false],
  ['toMatchObject', { list: [1, 2] }, [{ list: [1] }], false],
  ['toBeUndefined', undefined, [], true],
  ['toBeUndefined', null, [], false],
  ['toBeDefined', null, [], true],
  ['toBeDefined', undefined, [], false],
  ['toBeNull', null, [], true],
  ['toBeNull', undefined, [], false],
  ['toBeNaN', NaN, [], true],
  ['toBeNaN', 1, [], false],
  ['toBeTruthy', 'x', [], true],
  ['toBeTruthy', '', [], false],
  ['toBeFalsy', 0, [], true],
  ['toBeFalsy', 1, [], false],
  ['toBeInstanceOf', new Point(1), [Point], true],
  ['toBeInstanceOf', {}, [Point], false],
  ['toBeGreaterThan', 2, [1], true],
  ['toBeGreaterThan', 1, [1], false],
  ['toBeGreaterThanOrEqual', 1, [1], true],
  ['toBeGreaterThanOrEqual', 0, [1], false],
  ['toBeLessThan', 1, [2], true],
  ['toBeLessThan', 1, [1], false],
  ['toBeLessThanOrEqual', 1, [1], true],
  ['toBeLessThanOrEqual', 2, [1], false],
  ['toContain', 'abc', ['b'], true],
  ['toContain', 'abc', ['d'], false],
  ['toContain', new Set([1]), [1], true],
  ['toContain', [{ a: 1 }], [{ a: 1 }], false],
  ['toContainEqual', [{ a: 1 }], [{ a: 1 }], true],
  ['toContainEqual', [{ a: 1 }], [{ a: 2 }], false],
  ['toHaveLength', [1, 2], [2], true],
  ['toHaveLength', 'ab', [1], false],
  ['toMatch', 'abc', ['bc'], true],
  ['toMatch', 'abc', [/^a.c$/], true],
  ['toMatch', 'abc', [/^b/], false],
  ['toHaveProperty', { a: { b: [5] } }, ['a.b[0]', 5], true],
  ['toHaveProperty', { a: { b: 1 } }, [['a', 'b']], true],
  ['toHaveProperty', { a: 1 }, ['b'], false],
  ['toHaveProperty', { a: 1 }, ['a', 2], false],
  ['toThrow', thrower(new Error('boom')), [], true],
  ['toThrow', () => 1, [], false],
  ['toThrow', thrower(new Error('boom')), ['oo'], true],
  ['toThrow', thrower(new Error('boom')), ['bang'], false],
  ['toThrow', thrower(new Error('boom')), [/^bo/], true],
  ['toThrow', thrower(new Error('boom')), [/^oo/], false],
  ['toThrow', thrower(new TypeError('t')), [TypeError], true],
  ['toThrow', thrower(new Error('t')), [TypeError], false],
  ['toThrow', thrower(new Error('boom')), [new Error('boom')], true],
  ['toThrow', thrower(new Error('boom')), [new Error('other')], false],
  ['toThrow', thrower(new Error('boom')), [new TypeError('boom')], false],
  ['toHaveBeenCalled', called([]), [], true],
  ['toHaveBeenCalled', called(), [], false],
  ['toHaveBeenCalledTimes', twice, [2], true],
  ['toHaveBeenCalledTimes', twice, [1], false],
  ['toHaveBeenCalledWith', twice, [1, { a: 2 }], true],
  ['toHaveBeenCalledWith', twice, [1], false],
  ['toHaveBeenLastCalledWith', twice, ['z'], true],
  ['toHaveBeenLastCalledWith', twice, [1, { a: 2 }], false],
  ['toHaveBeenNthCalledWith', twice, [1, 1, { a: 2 }], true],
  ['toHaveBeenNthCalledWith', twice, [2, 1, { a: 2 }], false],
  ['toHaveBeenNthCalledWith', twice, [3, 'z'], false],
];

const NAMES: Name[] = [
  'toBe', 'toEqual', 'toStrictEqual', 'toMatchObject', 'toBeUndefined', 'toBeDefined', 'toBeNull', 'toBeNaN',
  'toBeTruthy', 'toBeFalsy', 'toBeInstanceOf', 'toBeGreaterThan', 'toBeGreaterThanOrEqual', 'toBeLessThan',
  'toBeLessThanOrEqual', 'toContain', 'toContainEqual', 'toHaveLength', 'toMatch', 'toHaveProperty', 'toThrow',
  'toHaveBeenCalled', 'toHaveBeenCalledTimes', 'toHaveBeenCalledWith', 'toHaveBeenLastCalledWith',
  'toHaveBeenNthCalledWith',
];

// Loosely typed so that the table can name the matcher.
const on = (actual: unknown): any => expect(actual);
const label = ([name, , , holds]: Row, index: number): string => `row ${index}: ${name} holds=${holds}`;

describe('expect', () => {
  it('has a passing and a failing row for every matcher', () => {
    assert.deepStrictEqual(Object.keys(on(0).not), NAMES);
    for (const name of NAMES) {
      const verdicts = new Set(rows.filter((row) => row[0] === name).map((row) => row[3]));
      assert.strictEqual(verdicts.size, 2, name);
    }
  });

  it('gives the verdict of each row, plain and negated', () => {
    rows.forEach((row, index) => {
      const [name, actual, args, holds] = row;
      const plain = () => on(actual)[name](...args);
      const negated = () => on(actual).not[name](...args);
      const [passing, failing] = holds ? [plain, negated] : [negated, plain];
      assert.doesNotThrow(passing, label(row, index));
      assert.throws(failing, AssertionError, label(row, index));
    });
  });

  // A settled value is not a function to call, so toThrow has its own test below.
  for (const mode of ['resolves', 'rejects'] as const) {
    it(`gives the same verdicts through .${mode} and .${mode}.not`, async () => {
      const settle = (value: unknown) => (mode === 'resolves' ? Promise.resolve(value) : Promise.reject(value));
      for (const [index, row] of rows.entries()) {
        const [name, actual, args, holds] = row;
        if (name === 'toThrow') continue;
        const plain = () => on(settle(actual))[mode][name](...args) as Promise<void>;
        const negated = () => on(settle(actual))[mode].not[name](...args) as Promise<void>;
        const [passing, failing] = holds ? [plain, negated] : [negated, plain];
        await assert.doesNotReject(passing, label(row, index));
        await assert.rejects(failing, AssertionError, label(row, index));
      }
    });
  }

  it('fails when the promise settles the other way', async () => {
    const no = () => Promise.reject(new Error('no'));
    await assert.rejects(expect(no()).resolves.toBeDefined(), AssertionError);
    await assert.rejects(expect(no()).resolves.not.toBeUndefined(), AssertionError);
    await assert.rejects(expect(Promise.resolve(1)).rejects.toBeDefined(), AssertionError);
    await assert.rejects(expect(Promise.resolve(1)).rejects.not.toBeUndefined(), AssertionError);
  });

  it('matches a rejection reason with toThrow', async () => {
    const no = () => Promise.reject(new TypeError('boom'));
    await assert.doesNotReject(expect(no()).rejects.toThrow('boom'));
    await assert.doesNotReject(expect(no).rejects.toThrow(TypeError));
    await assert.doesNotReject(expect(no()).rejects.not.toThrow('bang'));
    await assert.rejects(expect(no()).rejects.toThrow('bang'), AssertionError);
    await assert.rejects(expect(no()).rejects.not.toThrow('boom'), AssertionError);
    await assert.doesNotReject(expect(Promise.resolve(() => 1)).resolves.not.toThrow());
    await assert.rejects(expect(Promise.resolve(() => 1)).resolves.toThrow(), AssertionError);
  });

  it('raises a TypeError for input it cannot compare, negated or not', async () => {
    const invalid: [Name, unknown, unknown[]][] = [
      ['toHaveBeenCalled', () => 1, []],
      ['toHaveBeenCalledTimes', {}, [0]],
      ['toHaveBeenCalledWith', 1, []],
      ['toHaveBeenLastCalledWith', undefined, []],
      ['toHaveBeenNthCalledWith', null, [1]],
      ['toHaveLength', 1, [0]],
      ['toHaveLength', undefined, [0]],
      ['toMatch', 1, ['1']],
      ['toMatch', 'a', [1]],
      ['toContain', null, [1]],
      ['toContainEqual', undefined, [1]],
      ['toBeGreaterThan', '2', [1]],
      ['toBeLessThan', 1, ['2']],
      ['toBeInstanceOf', {}, [1]],
      ['toMatchObject', 1, [{}]],
      ['toHaveProperty', null, ['a']],
      ['toThrow', 1, []],
    ];
    for (const [name, actual, args] of invalid) {
      assert.throws(() => on(actual)[name](...args), TypeError, name);
      assert.throws(() => on(actual).not[name](...args), TypeError, `not.${name}`);
    }
    await assert.rejects(expect(1).resolves.toBe(1), TypeError);
    await assert.rejects(expect(1).rejects.not.toBe(1), TypeError);
  });

  const asymmetric: [string, unknown, unknown, unknown][] = [
    ['any(Number)', expect.any(Number), 1, '1'],
    ['any(Point)', expect.any(Point), new Point(1), {}],
    ['anything', expect.anything(), 0, null],
    ['arrayContaining', expect.arrayContaining([2]), [1, 2], [1]],
    ['objectContaining', expect.objectContaining({ a: 1 }), { a: 1, b: 2 }, { a: 2 }],
    ['stringContaining', expect.stringContaining('b'), 'abc', 'ac'],
    ['stringMatching', expect.stringMatching(/^a/), 'ab', 'ba'],
  ];

  it.each(asymmetric)('applies %s at the top level and nested', (_name, matcher, good, bad) => {
    for (const wrap of [(value: unknown) => value, (value: unknown) => ({ list: [{ value }] })]) {
      assert.doesNotThrow(() => expect(wrap(good)).toEqual(wrap(matcher)));
      assert.doesNotThrow(() => expect(wrap(bad)).not.toEqual(wrap(matcher)));
      assert.throws(() => expect(wrap(bad)).toEqual(wrap(matcher)), AssertionError);
      assert.throws(() => expect(wrap(good)).not.toEqual(wrap(matcher)), AssertionError);
    }
    assert.doesNotThrow(() => expect(called([good])).toHaveBeenCalledWith(matcher));
    assert.throws(() => expect(called([bad])).toHaveBeenCalledWith(matcher), AssertionError);
  });
});
