import { it } from '../index';

it('leaves a rejection unhandled', async () => {
  void Promise.reject(new Error('unhandled-boom'));
  await new Promise((done) => setTimeout(done, 20));
});
