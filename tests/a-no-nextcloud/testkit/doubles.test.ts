// Verdicts are judged with node:assert, independently of the testkit's own `expect`.
import assert from 'node:assert';
import { join } from 'node:path';
import { afterEach, describe, doubles, it } from '../../testkit';

// A file no other test here replaces.
const ALIAS_TARGET = join(__dirname, '../../testkit/fixtures/spawnRunner.fixture.ts');

class Base {
  greet(name: string): string {
    return `hi ${name}`;
  }
}

describe('doubles', () => {
  afterEach(() => {
    doubles.restoreAllMocks();
    doubles.useRealTimers();
  });

  it('records arguments, results and the order of calls', () => {
    const first = doubles.fn((n: number) => n * 2);
    const second = doubles.fn(() => {
      throw new Error('boom');
    });
    first(1);
    assert.throws(() => second(), /boom/);
    first(2);
    assert.deepStrictEqual(first.mock.calls, [[1], [2]]);
    assert.deepStrictEqual(first.mock.results, [{ type: 'return', value: 2 }, { type: 'return', value: 4 }]);
    assert.strictEqual(second.mock.results[0].type, 'throw');
    const [a, c] = first.mock.invocationCallOrder;
    const [b] = second.mock.invocationCallOrder;
    assert.ok(a < b && b < c);
  });

  it('marks a call incomplete while it runs and keeps this', () => {
    let seen: string | undefined;
    const mock = doubles.fn(function (this: { id: number }) {
      seen = mock.mock.results[0].type;
      return this.id;
    });
    assert.strictEqual(mock.call({ id: 7 }), 7);
    assert.strictEqual(seen, 'incomplete');
    assert.strictEqual(doubles.fn()(), undefined);
  });

  it('prefers one-time implementations, in order', () => {
    const mock = doubles.fn<number>();
    mock.mockReturnValue(3).mockReturnValueOnce(1).mockImplementationOnce(() => 2);
    assert.deepStrictEqual([mock(), mock(), mock()], [1, 2, 3]);
  });

  it('settles the resolved and rejected values', async () => {
    const mock = doubles.fn<Promise<string>>();
    mock.mockResolvedValue('always').mockRejectedValueOnce(new Error('once')).mockResolvedValueOnce('next');
    await assert.rejects(mock(), /once/);
    assert.strictEqual(await mock(), 'next');
    assert.strictEqual(await mock(), 'always');
    mock.mockRejectedValue(new Error('forever'));
    await assert.rejects(mock(), /forever/);
    await assert.rejects(mock(), /forever/);
  });

  it('forgets only the records on mockClear', () => {
    const mock = doubles.fn(() => 1);
    mock.mockReturnValueOnce(2);
    mock();
    mock.mockReturnValueOnce(3);
    mock.mockClear();
    assert.deepStrictEqual(mock.mock, { calls: [], results: [], invocationCallOrder: [] });
    assert.deepStrictEqual([mock(), mock()], [3, 1]);
  });

  it('forgets records and implementations on mockReset', () => {
    const mock = doubles.fn(() => 1);
    mock();
    mock.mockReturnValueOnce(2);
    mock.mockReset();
    assert.deepStrictEqual(mock.mock.calls, []);
    assert.strictEqual(mock(), undefined);
    assert.strictEqual(mock.getMockImplementation(), undefined);
  });

  it('spies through to the original and restores an own property', () => {
    const original = (n: number) => n + 1;
    const target = { inc: original };
    const spy = doubles.spyOn(target, 'inc');
    assert.strictEqual(target.inc(1), 2);
    assert.deepStrictEqual(spy.mock.calls, [[1]]);
    assert.strictEqual(doubles.spyOn(target, 'inc'), spy);
    spy.mockReturnValue(0);
    assert.strictEqual(target.inc(1), 0);
    spy.mockRestore();
    assert.strictEqual(target.inc, original);
  });

  it('removes the added property when it restores an inherited method', () => {
    const target = new Base();
    const spy = doubles.spyOn(target, 'greet');
    assert.strictEqual(target.greet('a'), 'hi a');
    spy.mockRestore();
    assert.ok(!Object.hasOwn(target, 'greet'));
    assert.strictEqual(target.greet, Base.prototype.greet);
  });

  it('refuses to spy on a member that is not a function', () => {
    assert.throws(() => doubles.spyOn({ n: 1 } as any, 'n' as never), TypeError);
  });

  it('restores spies only on restoreAllMocks', () => {
    const target = new Base();
    doubles.spyOn(target, 'greet').mockReturnValue('spied');
    const mock = doubles.fn(() => 1);
    mock();
    doubles.restoreAllMocks();
    assert.strictEqual(target.greet('b'), 'hi b');
    assert.strictEqual(mock.mock.calls.length, 1);
    assert.strictEqual(mock(), 1);
  });

  it('clears the records of every double on clearAllMocks', () => {
    const target = new Base();
    const spy = doubles.spyOn(target, 'greet').mockReturnValue('spied');
    const mock = doubles.fn(() => 1);
    target.greet('c');
    mock();
    doubles.clearAllMocks();
    assert.deepStrictEqual([spy.mock.calls, mock.mock.calls], [[], []]);
    assert.deepStrictEqual([target.greet('c'), mock()], ['spied', 1]);
  });

  it('fires fake timeouts, intervals and immediates only when advanced', () => {
    doubles.useFakeTimers();
    const fired: string[] = [];
    const start = Date.now();
    setTimeout(() => fired.push('timeout'), 100);
    const interval = setInterval(() => fired.push('interval'), 40);
    setImmediate(() => fired.push('immediate'));
    assert.deepStrictEqual(fired, []);
    doubles.advanceTimersByTime(99);
    assert.deepStrictEqual([...fired].sort(), ['immediate', 'interval', 'interval']);
    doubles.advanceTimersByTime(1);
    assert.strictEqual(fired.at(-1), 'timeout');
    assert.strictEqual(Date.now() - start, 100);
    clearInterval(interval);
  });

  it('drops pending timers and keeps the fake clock on clearAllTimers', () => {
    doubles.useFakeTimers();
    let fired = 0;
    setTimeout(() => fired++, 10);
    doubles.advanceTimersByTime(5);
    const now = Date.now();
    doubles.clearAllTimers();
    assert.strictEqual(Date.now(), now);
    setTimeout(() => (fired += 10), 10);
    doubles.advanceTimersByTime(20);
    assert.strictEqual(fired, 10);
    assert.strictEqual(Date.now(), now + 20);
  });

  it('lets promise chains schedule the next timer while advancing asynchronously', async () => {
    doubles.useFakeTimers();
    const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
    let steps = 0;
    void (async () => {
      for (let i = 0; i < 3; i++) {
        await sleep(10);
        steps++;
      }
    })();
    await doubles.advanceTimersByTimeAsync(30);
    assert.strictEqual(steps, 3);
  });

  it('brings the real timers and clock back on useRealTimers', async () => {
    const fake = setTimeout;
    doubles.useFakeTimers();
    assert.notStrictEqual(setTimeout, fake);
    doubles.advanceTimersByTime(3_600_000);
    const ahead = Date.now();
    doubles.useRealTimers();
    assert.strictEqual(setTimeout, fake);
    assert.ok(Date.now() < ahead);
    await new Promise((done) => setTimeout(done, 1));
  });

  it('replaces a package for later require calls', () => {
    const replacement = { marker: 'replaced' };
    doubles.module(require, 'esbuild', replacement);
    assert.strictEqual(require('esbuild'), replacement);
  });

  it('replaces a relative TypeScript module for later require calls', () => {
    const replacement = { origin: 'fake' };
    doubles.module(require, '../../testkit/fixtures/replaced.fixture', replacement);
    assert.strictEqual(require('../../testkit/fixtures/replaced.fixture'), replacement);
  });

  it('resolves an alias to the given file', () => {
    doubles.alias('testkit-alias-target', ALIAS_TARGET);
    const loaded = require('testkit-alias-target') as { spawnRunner: unknown };
    assert.strictEqual(typeof loaded.spawnRunner, 'function');
  });
});
