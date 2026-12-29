import { reconcile } from 'reconcile-text';
import { ReconcileTextStrategy } from '../../../src/sync/merge/ReconcileTextStrategy';

// Passing a tokenizer would change how edits are split, so the library default must stay in charge.
jest.mock('reconcile-text', () => ({
  reconcile: jest.fn(() => ({ text: 'merged', cursors: [] })),
}));

describe('reconcile-text default tokenizer', () => {
  it('calls reconcile() with base, local and remote only', () => {
    new ReconcileTextStrategy().merge('base', 'local', 'remote');

    expect(jest.mocked(reconcile).mock.calls).toEqual([['base', 'local', 'remote']]);
  });
});
