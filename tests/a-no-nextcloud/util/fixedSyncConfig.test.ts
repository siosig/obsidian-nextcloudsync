import { describe, it, expect } from '../../testkit';
import { FIXED, chunkThresholdMB } from '../../../src/util/fixedSyncConfig';

// Five low-value settings are pinned to fixed values; fixedSyncConfig is their single source of truth.
describe('[SPEC:FX-1] fixed sync config (033)', () => {
  it('pins the three boolean/number fixed values', () => {
    expect(FIXED.fileLockingEnabled).toBe(false);  // If-Match precondition is the lost-update guard
    expect(FIXED.chunkedUploadEnabled).toBe(true);  // still gated by server capability at use-site
    expect(FIXED.maxConflictRegions).toBe(0);       // 0 = unlimited (never cap a clean merge)
  });

  it('derives the upload chunk threshold from the platform', () => {
    expect(chunkThresholdMB(false)).toBe(50); // desktop
    expect(chunkThresholdMB(true)).toBe(20);  // mobile chunks earlier to reduce peak memory
  });
});
