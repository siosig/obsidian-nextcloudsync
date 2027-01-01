import { expect, it } from '../index';

it('sync failure', () => {
  expect(1).toBe(2); // MARK sync
});

it('async failure', async () => {
  await Promise.resolve();
  await expect(Promise.resolve(1)).resolves.toBe(2); // MARK async
});
