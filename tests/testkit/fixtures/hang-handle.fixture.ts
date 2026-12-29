import { it } from '../index';

it('passes but leaves a timer running', () => {
  setInterval(() => undefined, 1000);
});
