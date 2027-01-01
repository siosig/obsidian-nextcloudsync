import { describe, it } from '../index';

it('is not affected by the empty tables', () => undefined);

describe('it table', () => {
  it.each([] as number[])('row %d', () => undefined);
});

describe('describe table', () => {
  describe.each([] as number[])('row %d', () => {
    it('never registered', () => undefined);
  });
});
