import { describe, it, expect, doubles } from '../../testkit';

// reconcile-text's reconcile() returns a TextWithCursors object ({ text, cursors }); the strategy must use `.text`,
// not stringify the object ("[object Object]").
doubles.module(require, 'reconcile-text', {
  reconcile: (_b: string, local: string, _r: string) => ({ text: `MERGED:${local}`, cursors: [] }),
});
const { ReconcileTextStrategy } =
  require('../../../src/sync/merge/ReconcileTextStrategy') as typeof import('../../../src/sync/merge/ReconcileTextStrategy');

describe('ReconcileTextStrategy', () => {
  it('extracts the merged string from the reconcile() result object (.text)', () => {
    const result = new ReconcileTextStrategy().merge('', 'hello', 'hello');
    expect(result.success).toBe(true);
    expect(typeof result.mergedContent).toBe('string');
    expect(result.mergedContent).toBe('MERGED:hello');
    // Must never leak the object's stringification into content.
    expect(result.mergedContent).not.toContain('[object Object]');
  });
});
