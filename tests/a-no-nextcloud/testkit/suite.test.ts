import assert from 'node:assert';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnRunner } from '../../testkit/fixtures/spawnRunner.fixture';
import { afterAll, afterEach, beforeAll, beforeEach, describe, it, test } from '../../testkit';

describe('suite', () => {
  it('exposes test as it', () => {
    assert.strictEqual(test, it);
  });

  const events: string[] = [];

  describe('hooks', () => {
    beforeAll(async () => {
      await Promise.resolve();
      events.push('beforeAll');
    });
    afterAll(() => events.push('afterAll'));
    beforeEach(() => events.push('beforeEach'));
    afterEach(() => events.push('afterEach'));

    it('one', () => {
      events.push('one');
    });
    it('two', async () => {
      await Promise.resolve();
      events.push('two');
    });
  });

  it('runs the hooks around the tests', () => {
    assert.deepStrictEqual(events, [
      'beforeAll', 'beforeEach', 'one', 'afterEach', 'beforeEach', 'two', 'afterEach', 'afterAll',
    ]);
  });

  const rows: unknown[][] = [];

  describe('each', () => {
    it.each([[1, 'a'], [2, 'b']])('spreads the row %d', (n: number, s: string) => {
      rows.push([n, s]);
    });
    it.each(['plain'])('passes a scalar %s', (value: string) => {
      rows.push([value]);
    });
  });

  it('passes every row of each to its test', () => {
    assert.deepStrictEqual(rows, [[1, 'a'], [2, 'b'], ['plain']]);
  });

  it('formats the titles of each', async () => {
    const work = mkdtempSync(join(tmpdir(), 'suite-test-'));
    try {
      const list = join(work, 'list.json');
      const result = await spawnRunner('titles.fixture.ts', ['--list', list]);
      assert.strictEqual(result.status, 0, result.output);
      const names = (JSON.parse(readFileSync(list, 'utf8')) as { name: string }[]).map((entry) => entry.name);
      assert.deepStrictEqual(names, [
        's=x d=1.5',
        'i=7 f=2.5',
        'j={"a":1} o=5',
        'p={"a": -0, "b": "q"}',
        '0 % first',
        '1 % second',
        'n 2 $missing',
        'suite k leaf',
      ]);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 60000);
});
