import { it } from '../index';

it('rejects after it has ended', () => {
  setImmediate(() => void Promise.reject(new Error('late-boom')));
});
