import { describe, it, expect, doubles, type Mock } from '../../testkit';

// Passing a tokenizer would change how edits are split, so the library default must stay in charge.
doubles.module(require, 'reconcile-text', {
  reconcile: doubles.fn(() => ({ text: 'merged', cursors: [] })),
});
const { reconcile } = require('reconcile-text') as typeof import('reconcile-text');
const { ReconcileTextStrategy } =
  require('../../../src/sync/merge/ReconcileTextStrategy') as typeof import('../../../src/sync/merge/ReconcileTextStrategy');

describe('reconcile-text default tokenizer', () => {
  it('calls reconcile() with base, local and remote only', () => {
    new ReconcileTextStrategy().merge('base', 'local', 'remote');

    expect((reconcile as unknown as Mock).mock.calls).toEqual([['base', 'local', 'remote']]);
  });
});
