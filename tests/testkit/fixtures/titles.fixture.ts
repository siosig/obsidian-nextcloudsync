import { describe, it } from '../index';

const noop = (): void => {};

it.each([['x', 1.5]])('s=%s d=%d', noop);
it.each([['7.9px', '2.5em']])('i=%i f=%f', noop);
it.each([[{ a: 1 }, 5]])('j=%j o=%o', noop);
it.each([[{ b: 'q', a: -0 }]])('p=%p', noop);
it.each(['first', 'second'])('%# %% %s', noop);
it.each([{ name: 'n', a: { b: 2 } }])('$name $a.b $missing', noop);
describe.each([['k']])('suite %s', () => {
  it('leaf', noop);
});
