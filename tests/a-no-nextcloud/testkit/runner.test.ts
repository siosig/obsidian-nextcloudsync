import assert from 'node:assert';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT, spawnRunner, type RunnerResult } from '../../testkit/fixtures/spawnRunner.fixture';
import { afterAll, beforeAll, describe, it } from '../../testkit';

const SUMMARY = /^tests (\d+), passed (\d+), failed (\d+), skipped (\d+), files (\d+)$/m;

const summaryOf = (result: RunnerResult): number[] => (SUMMARY.exec(result.output) ?? []).slice(1).map(Number);

function markedLine(file: string, mark: string): number {
  const lines = readFileSync(join(ROOT, 'tests/testkit/fixtures', file), 'utf8').split('\n');
  return lines.findIndex((line) => line.includes(mark)) + 1;
}

describe('runner', () => {
  let work: string;
  let temp: string;
  let passing: RunnerResult;
  let failing: RunnerResult;
  let nothing: RunnerResult;
  let hanging: RunnerResult;

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), 'runner-test-'));
    temp = mkdtempSync(join(work, 'tmp-'));
    const env = { TMPDIR: temp };
    [passing, failing, nothing, hanging] = await Promise.all([
      spawnRunner('pass.fixture.ts', ['--list', join(work, 'list.json')], env),
      spawnRunner('fail-*.fixture.ts', [], env),
      spawnRunner('no-such-*.fixture.ts', [], env),
      spawnRunner('hang-*.fixture.ts', [], { ...env, TESTKIT_GRACE_MS: '500' }),
    ]);
  }, 60000);

  afterAll(() => rmSync(work, { recursive: true, force: true }));

  const assertFailure = (file: string, title: string, cause: string): void => {
    const blocks = failing.output.split('\nFAIL ');
    const head = `tests/testkit/fixtures/${file} > ${title}\n`;
    const found = blocks.some((block) => block.startsWith(head) && block.includes(cause));
    assert.ok(found, `no failure "${head.trim()}" with "${cause}" in:\n${failing.output}`);
  };

  it('exits with 0 when every test passes or is skipped', () => {
    assert.strictEqual(passing.status, 0, passing.output);
    assert.deepStrictEqual(summaryOf(passing), [5, 2, 0, 3, 1]);
  });

  it('lists the tests of a skipped describe as skipped', () => {
    const list = JSON.parse(readFileSync(join(work, 'list.json'), 'utf8')) as unknown;
    const file = 'testkit/fixtures/pass.fixture.ts';
    assert.deepStrictEqual(list, [
      { file, name: 'passes', skipped: false },
      { file, name: 'single skip', skipped: true },
      { file, name: 'skipped suite inner', skipped: true },
      { file, name: 'skipped suite nested deeper', skipped: true },
      { file, name: 'after the skipped suite runs again', skipped: false },
    ]);
  });

  it('exits with 1 when no file matches', () => {
    assert.strictEqual(nothing.status, 1, nothing.output);
    assert.deepStrictEqual(summaryOf(nothing), [0, 0, 0, 0, 0]);
  });

  it('exits with 1 on failures and counts the files', () => {
    assert.strictEqual(failing.status, 1, failing.output);
    assert.strictEqual(summaryOf(failing)[4], 9, failing.output);
  });

  it('reports a file without tests', () => {
    assertFailure('fail-empty.fixture.ts', 'no tests', 'the file has no tests');
  });

  it('reports leaf failures at the line of the TypeScript source', () => {
    const file = 'fail-leaf.fixture.ts';
    assertFailure(file, 'sync failure', `${file}:${markedLine(file, 'MARK sync')}:`);
    assertFailure(file, 'async failure', `${file}:${markedLine(file, 'MARK async')}:`);
  });

  it('reports an exception thrown by beforeAll or afterAll', () => {
    for (const hook of ['beforeAll', 'afterAll']) {
      assert.match(failing.output, new RegExp(`FAIL tests/testkit/fixtures/fail-${hook}\\.fixture\\.ts > `));
      assert.ok(failing.output.includes(`${hook}-boom`), failing.output);
    }
  });

  it('reports an unhandled rejection, during and after a test', () => {
    assert.match(failing.output, /FAIL tests\/testkit\/fixtures\/fail-unhandled\.fixture\.ts > /);
    assert.match(failing.output, /FAIL tests\/testkit\/fixtures\/fail-late\.fixture\.ts > /);
    assert.ok(failing.output.includes('unhandled-boom'), failing.output);
    assert.ok(failing.output.includes('late-boom'), failing.output);
  });

  it('reports a test that runs out of time', () => {
    assertFailure('fail-timeout.fixture.ts', 'never settles', 'timed out after 50ms');
  });

  it('reports an empty table of parameterised tests', () => {
    assertFailure('fail-emptyTable.fixture.ts', 'it table', 'empty table');
    assertFailure('fail-emptyTable.fixture.ts', 'describe table', 'empty table');
  });

  it('ends a test process that something keeps alive after its tests', () => {
    assert.strictEqual(hanging.status, 1, hanging.output);
    assert.match(hanging.output, /FAIL tests\/testkit\/fixtures\/hang-handle\.fixture\.ts > test process failed\n/);
    // node:test reports the process only when none of its tests failed.
    assert.match(hanging.output, /FAIL tests\/testkit\/fixtures\/hang-timeout\.fixture\.ts > times out and leaves/);
    assert.ok(hanging.output.includes('still running after its tests ended'), hanging.output);
  });

  it('reports a test process that calls process.exit(0)', () => {
    assertFailure('fail-exit.fixture.ts', 'test process failed', 'process.exit(0) called');
  });

  it('removes its temporary directory', () => {
    const out = /^TESTKIT_OUT=(.+)$/m.exec(passing.output)?.[1] ?? '';
    assert.ok(out.startsWith(join(temp, 'testkit-')), passing.output);
    assert.ok(!existsSync(out), out);
    assert.deepStrictEqual(readdirSync(temp).filter((name) => name.startsWith('testkit-')), []);
  });
});
