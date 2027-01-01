// MergeEngine against the REAL node-diff3 library (no mock): the 3-way merge must consume diff3Merge's MergeRegion[]
// ({ok}|{conflict}) and surface a real conflict (e.g. diverging YAML frontmatter) with full-file markers, instead of
// silently dropping it (docs/spec.md §6.2).
import { describe, it, expect } from '../../testkit';
import { MergeEngine } from '../../../src/sync/merge/MergeEngine';

describe('[SPEC:CF-12] MergeEngine detects real conflicts via node-diff3 diff3Merge', () => {
  const engine = new MergeEngine();

  it('non-overlapping edits → clean merge (no conflict regions)', () => {
    const base = 'line one\nline two\nline three\n';
    const local = 'LOCAL one\nline two\nline three\n';
    const remote = 'line one\nline two\nREMOTE three\n';
    const r = engine.merge(base, local, remote);
    expect(r.success).toBe(true);
    expect(r.hadConflicts).toBe(false);
    expect(r.conflictRegions).toBe(0);
    expect(r.mergedContent).not.toContain('<<<<<<<');
    expect(r.mergedContent).toContain('LOCAL one');
    expect(r.mergedContent).toContain('REMOTE three');
  });

  it('diverging frontmatter (same line changed on both sides) → conflict markers, not a silent merge', () => {
    // Must never report conflictRegions 0 (silently merged); MergeEngine reports -1 for a marked result.
    const base = '---\ntitle: base\n---\n\nbody\n';
    const local = '---\ntitle: local\n---\n\nbody\n';
    const remote = '---\ntitle: remote\n---\n\nbody\n';
    const r = engine.merge(base, local, remote);
    expect(r.success).toBe(true);
    expect(r.hadConflicts).toBe(true);
    expect(r.conflictRegions).toBe(-1);
    expect(r.mergedContent).toContain('<<<<<<< LOCAL');
    expect(r.mergedContent).toContain('=======');
    expect(r.mergedContent).toContain('>>>>>>> REMOTE');
  });

  it('keeps multiple independent conflict regions separate', () => {
    const base = 'a\nx\nb\ny\nc\n';
    const local = 'a\nX1\nb\nY1\nc\n';
    const remote = 'a\nX2\nb\nY2\nc\n';
    const r = engine.merge(base, local, remote);
    expect(r.hadConflicts).toBe(true);
    expect(r.mergedContent.match(/^<<<<<<< LOCAL$/gm)).toHaveLength(2);
    expect(r.mergedContent).toContain('<<<<<<< LOCAL\nX1\n=======\nX2\n>>>>>>> REMOTE\nb\n<<<<<<< LOCAL\nY1\n=======\nY2\n>>>>>>> REMOTE\n');
  });
});
