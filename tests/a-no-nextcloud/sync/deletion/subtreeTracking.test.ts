// When the plugin itself moves a folder to `.trash`, the tracking for everything under it must go too:
// a leftover file row reads as "synced, now gone locally" and the next sync would propagate it as a server deletion.
// Two properties: (a) ALL THREE stores are dropped for every path, never a subset; (b) the prefix match
// requires a real separator, so a sibling named `F2` is untouched. (docs/spec.md §8)
import { describe, it, expect } from '../../../testkit';
import {
  collectSubtreePaths, dropSubtreeTracking, dropTrackingWhere, SubtreeTrackingDeps,
} from '../../../../src/sync/deletion/subtreeTracking';
import { isNestedDotPath } from '../../../../src/sync/policy';

function build(trackedFiles: string[], trackedDirs: string[]) {
  let files = [...trackedFiles];
  let dirs = [...trackedDirs];
  const calls = {
    deleteFile: [] as string[],
    deleteDir: [] as string[],
    dropBase: [] as string[],
    dropSnapshot: [] as string[],
  };
  const deps: SubtreeTrackingDeps = {
    stateDB: {
      getAllFiles: () => files.map((path) => ({ path })),
      getAllDirs: () => dirs.map((path) => ({ path })),
      deleteFile: (p: string) => { calls.deleteFile.push(p); files = files.filter((f) => f !== p); },
      deleteDir: (p: string) => { calls.deleteDir.push(p); dirs = dirs.filter((d) => d !== p); },
    } as unknown as SubtreeTrackingDeps['stateDB'],
    mergeBase: { drop: (p: string) => { calls.dropBase.push(p); } },
    dropCleanSnapshot: (p: string) => { calls.dropSnapshot.push(p); },
  };
  return { deps, calls, remaining: () => ({ files, dirs }) };
}

describe('[SPEC:GDP-1] collectSubtreePaths — what counts as "under" a folder', () => {
  it('collects the folder itself and everything below it', () => {
    const { deps } = build(['F/a.md', 'F/sub/b.md'], ['F', 'F/sub']);
    const found = collectSubtreePaths(deps.stateDB, 'F');
    expect(found.files.sort()).toEqual(['F/a.md', 'F/sub/b.md']);
    expect(found.dirs.sort()).toEqual(['F', 'F/sub']);
  });

  // The separator is the whole guard. Without it, trashing `F` would also forget `F2` and `F.md`,
  // and those rows would then be re-uploaded as brand-new files on the next sync.
  it('[SPEC:GDP-2] requires a path separator, so siblings sharing a name prefix are never included', () => {
    const { deps } = build(
      ['F/a.md', 'F2/note.md', 'F.md', 'FF/note.md', 'G/F/note.md'],
      ['F', 'F2', 'FF', 'G/F'],
    );
    const found = collectSubtreePaths(deps.stateDB, 'F');
    expect(found.files).toEqual(['F/a.md']);
    expect(found.dirs).toEqual(['F']);
  });

  it('[SPEC:GDP-2] returns nothing for an empty folder path, so the vault root is never swept', () => {
    const { deps } = build(['a.md', 'F/b.md'], ['F']);
    expect(collectSubtreePaths(deps.stateDB, '')).toEqual({ files: [], dirs: [] });
  });
});

describe('[SPEC:GDP-3] dropSubtreeTracking — all three stores, or none', () => {
  it('drops file state, merge base and clean-side snapshot for every file under the folder', () => {
    const { deps, calls } = build(['F/a.md', 'F/sub/b.md', 'Other/c.md'], ['F', 'F/sub', 'Other']);

    dropSubtreeTracking(deps, 'F');

    // Every dropped file must appear in ALL THREE lists: a partial drop leaks a merge base or a
    // clean-side snapshot, which later mis-merges the file if it ever comes back.
    for (const p of ['F/a.md', 'F/sub/b.md']) {
      expect(calls.deleteFile).toContain(p);
      expect(calls.dropBase).toContain(p);
      expect(calls.dropSnapshot).toContain(p);
    }
    expect(calls.deleteDir.sort()).toEqual(['F', 'F/sub']);
  });

  it('leaves everything outside the folder alone', () => {
    const { deps, calls, remaining } = build(['F/a.md', 'Other/c.md', 'F.md'], ['F', 'Other']);
    dropSubtreeTracking(deps, 'F');
    expect(calls.deleteFile).toEqual(['F/a.md']);
    expect(remaining().files.sort()).toEqual(['F.md', 'Other/c.md']);
    expect(remaining().dirs).toEqual(['Other']);
  });

  it('reports how many rows it dropped, so the caller can say so in the log', () => {
    const { deps } = build(['F/a.md', 'F/sub/b.md'], ['F', 'F/sub']);
    expect(dropSubtreeTracking(deps, 'F')).toEqual({ files: 2, dirs: 2 });
  });

  it('is idempotent — a second call finds nothing left and touches no store', () => {
    const { deps, calls } = build(['F/a.md'], ['F']);
    dropSubtreeTracking(deps, 'F');
    const before = calls.deleteFile.length + calls.deleteDir.length;
    expect(dropSubtreeTracking(deps, 'F')).toEqual({ files: 0, dirs: 0 });
    expect(calls.deleteFile.length + calls.deleteDir.length).toBe(before);
  });

  it('does nothing at all for an empty folder path', () => {
    const { deps, calls } = build(['a.md'], ['F']);
    expect(dropSubtreeTracking(deps, '')).toEqual({ files: 0, dirs: 0 });
    expect(calls.deleteFile).toEqual([]);
    expect(calls.deleteDir).toEqual([]);
  });
});

describe('[SPEC:NDP-2] dropTrackingWhere — a path leaves the sync scope by rule, not by user choice', () => {
  const trackedFiles = ['Example/.hidden/note.md', 'Notes/a.md'];
  const trackedDirs = ['Example/.hidden', 'Example/.hidden/child', 'Notes'];

  it('drops all three stores for the files and the folders the predicate selects, and nothing else', () => {
    const { deps, calls, remaining } = build(trackedFiles, trackedDirs);
    const dropped = dropTrackingWhere(deps, isNestedDotPath);
    expect(dropped).toEqual({ files: 1, dirs: 2 });
    expect(calls.deleteFile).toEqual(['Example/.hidden/note.md']);
    expect(calls.dropBase).toEqual(['Example/.hidden/note.md']);
    expect(calls.dropSnapshot).toEqual(['Example/.hidden/note.md']);
    expect(calls.deleteDir.sort()).toEqual(['Example/.hidden', 'Example/.hidden/child']);
    expect(remaining()).toEqual({ files: ['Notes/a.md'], dirs: ['Notes'] });
  });

  it('touches no store when the predicate selects nothing', () => {
    const { deps, calls } = build(trackedFiles, trackedDirs);
    expect(dropTrackingWhere(deps, () => false)).toEqual({ files: 0, dirs: 0 });
    expect(calls.deleteFile).toEqual([]);
    expect(calls.deleteDir).toEqual([]);
    expect(calls.dropBase).toEqual([]);
    expect(calls.dropSnapshot).toEqual([]);
  });

  it('is idempotent: a second call finds nothing left', () => {
    const { deps } = build(trackedFiles, trackedDirs);
    dropTrackingWhere(deps, isNestedDotPath);
    expect(dropTrackingWhere(deps, isNestedDotPath)).toEqual({ files: 0, dirs: 0 });
  });

  it('does not skip a row when a delete shrinks the stored list during the walk', () => {
    // The store hands out a fresh array per call but deletes from the live one: the paths must be copied first.
    const files = ['x/.a/1.md', 'x/.a/2.md', 'x/.a/3.md', 'keep.md'];
    const live = [...files];
    const deleted: string[] = [];
    const deps: SubtreeTrackingDeps = {
      stateDB: {
        getAllFiles: () => live.map((path) => ({ path })),
        getAllDirs: () => [],
        deleteFile: (p: string) => { deleted.push(p); live.splice(live.indexOf(p), 1); },
        deleteDir: () => { /* none */ },
      } as unknown as SubtreeTrackingDeps['stateDB'],
      mergeBase: { drop: () => { /* noop */ } },
      dropCleanSnapshot: () => { /* noop */ },
    };
    expect(dropTrackingWhere(deps, isNestedDotPath)).toEqual({ files: 3, dirs: 0 });
    expect(deleted).toEqual(['x/.a/1.md', 'x/.a/2.md', 'x/.a/3.md']);
    expect(live).toEqual(['keep.md']);
  });
});
