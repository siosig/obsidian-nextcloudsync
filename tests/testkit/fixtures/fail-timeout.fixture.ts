import { it } from '../index';

it('never settles', () => new Promise<void>((done) => setTimeout(done, 2000)), 50);
