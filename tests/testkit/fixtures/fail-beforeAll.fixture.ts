import { beforeAll, describe, it } from '../index';

describe('suite with a broken beforeAll', () => {
  beforeAll(() => {
    throw new Error('beforeAll-boom');
  });
  it('body', () => {});
});
