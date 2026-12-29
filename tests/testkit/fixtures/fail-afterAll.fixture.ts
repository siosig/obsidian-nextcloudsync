import { afterAll, describe, it } from '../index';

describe('suite with a broken afterAll', () => {
  afterAll(() => {
    throw new Error('afterAll-boom');
  });
  it('body', () => {});
});
