import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '../index';

const boom = (): never => {
  throw new Error('a hook of a skipped describe ran');
};

it('passes', () => {
  process.stdout.write(`TESTKIT_OUT=${process.env.TESTKIT_OUT}\n`);
  expect(1).toBe(1);
});

it.skip('single skip', boom);

describe.skip('skipped suite', () => {
  beforeAll(boom);
  afterAll(boom);
  beforeEach(boom);
  afterEach(boom);
  it('inner', boom);
  describe('nested', () => {
    it('deeper', boom);
  });
});

describe('after the skipped suite', () => {
  it('runs again', () => {});
});
