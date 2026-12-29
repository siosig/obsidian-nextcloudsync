// The expansion circuit breaker. With an empty base (the State DB stores only hashes) reconcile-text can DUPLICATE
// shared blocks; the guard downgrades such a bloated "clean" merge to a conflict so the corrupted body is never written.
// The block-duplication case runs the REAL reconcile-text; the length-overflow case uses a mocked reconcile to force an
// over-long merge and lives in expansionGuardOverflow.test.ts (its own process).
import { describe, it, expect } from '../../testkit';
import { MergeEngine } from '../../../src/sync/merge/MergeEngine';

describe('[SPEC:CSF-5] expansion guard — block duplication (real reconcile, SC-009)', () => {
  it('[SPEC:CSF-5] the known empty-base duplication is downgraded to a conflict, not a clean merge', () => {
    const engine = new MergeEngine();
    // reconcile emits `line3\nline4` twice (an immediately-repeated block).
    const local = 'line1\nline2 LOCAL\nline3\nline4';
    const remote = 'line1\nline3\nline4\nREMOTE';
    const r = engine.merge('', local, remote);
    // The engine always returns a resolved result (success); `hadConflicts` signals the downgrade to a (marker)
    // conflict so the corrupted union is never written as a clean merge.
    expect(r.success).toBe(true);
    expect(r.hadConflicts).toBe(true);
  });

  it('[SPEC:CSF-5] a genuinely clean merge (distinct line edits) is NOT tripped', () => {
    const engine = new MergeEngine();
    const r = engine.merge('', 'line1\nLOCAL\nline3', 'line1\nline3\nREMOTE');
    expect(r.success).toBe(true);
    expect(r.hadConflicts).toBe(false);
  });
});
