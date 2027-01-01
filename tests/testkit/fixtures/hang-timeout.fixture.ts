import { it } from '../index';

it('times out and leaves a timer running', () => new Promise<void>(() => {
  setInterval(() => undefined, 1000);
}), 50);
