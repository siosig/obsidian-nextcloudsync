// The expansion circuit breaker, length-overflow case: a mocked reconcile forces an over-long merge. The mock stays
// in this file's process, so it does not reach the real-reconcile cases in expansionGuard.test.ts.
import { describe, it, expect, doubles } from '../../testkit';

describe('[SPEC:CSF-5] expansion guard — length overflow (mocked reconcile)', () => {
  it('[SPEC:CSF-5] a merged body longer than local+remote combined is treated as a conflict', () => {
    // Force reconcile to return a body far longer than the two inputs combined.
    doubles.module(require, 'reconcile-text', {
      reconcile: (_b: string, l: string, r: string) => ({ text: (l + r).repeat(5) }),
    });
    doubles.module(require, 'node-diff3', { diff3Merge: () => [{ ok: [] }] });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { MergeEngine: ME } = require('../../../src/sync/merge/MergeEngine') as typeof import('../../../src/sync/merge/MergeEngine');
    const engine = new ME();
    const res = engine.merge('', 'alpha', 'bravo');
    expect(res.hadConflicts).toBe(true); // downgraded to a conflict (success stays true)
  });
});
