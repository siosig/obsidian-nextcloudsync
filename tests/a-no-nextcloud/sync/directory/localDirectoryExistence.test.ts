// Folder reconciliation must read local existence from the disk, not only from Obsidian's vault index
// (docs/spec.md §8a.1). The index never lists a folder whose path has a dot-prefixed segment, so a tracked
// dot folder that is on the remote and on the disk looked "gone locally" and was deleted from the server.
//
// Each test builds a small world (remote / index / disk / tracked) and runs one reconcileDirectories pass.
// The third argument is the set of folders the local scan found outside the index, i.e. `disk`.
import { describe, it, expect } from '../../../testkit';
import { DirectoryReconciler, DirectoryDeps } from '../../../../src/sync/directory/DirectoryReconciler';
import { SyncJournal } from '../../../../src/sync/session/SyncJournal';
import { TransferService } from '../../../../src/sync/transfer/TransferService';
import { SyncSessionSummary, RemoteDirInfo, DirState } from '../../../../src/types';
import { IWebDAVClient } from '../../../../src/network/IWebDAVClient';
import { TFolder } from '../../support/obsidian';
import { rootListing } from '../../support/rootListing';

function summary(): SyncSessionSummary {
  return {
    startedAt: 0, completedAt: null, uploadedCount: 0, downloadedCount: 0, deletedCount: 0,
    mergedCount: 0, conflictedCount: 0, errorCount: 0, retriedFiles: [], pluginsNeedingRestart: [], errors: [], oversizeSkippedPaths: new Set(), ceilingSkippedPaths: new Set(), quarantinedPaths: new Set(),
  };
}

const dir = (path: string, fileId: string | null = null): RemoteDirInfo => ({
  path, fileId, etag: null, lastModified: 0,
});

interface World {
  // Folders the remote reports.
  remote: string[];
  // Folders the vault index reports (`getAllFolders()`): never a path with a dot-prefixed segment.
  index: string[];
  // Folders on the disk that the index does not list.
  disk: string[];
  // Files on the disk.
  diskFiles: string[];
  // Paths whose `adapter.stat` throws instead of answering.
  statThrows: string[];
  // Folders the state DB tracks.
  tracked: string[];
  // Obsidian's "Deleted files" setting; undefined means the setting is unreadable.
  trashOption?: 'system' | 'local' | 'none';
  // Paths whose removal (trashSystem, trashLocal, rmdir, remove, fileManager.trashFile) throws.
  removalThrows: string[];
  // Paths a removal returns for without removing anything: the disk still has them afterwards.
  removalLeaves: string[];
}

// Optional third argument: replaces single `app.vault.adapter` methods (for example a platform's `mkdir`).
function build(world: Partial<World> = {}, over: Partial<DirectoryDeps> = {}, adapterOver: Record<string, unknown> = {}) {
  const w: World = {
    remote: [], index: [], disk: [], diskFiles: [], statThrows: [], tracked: [],
    removalThrows: [], removalLeaves: [], ...world,
  };

  const calls = {
    getDirectories: 0,
    stat: [] as string[],
    isRemoteDirEmpty: [] as string[],
    createDirectory: [] as string[],
    deleteCollection: [] as string[],
    remoteExists: [] as string[],
    mkdir: [] as string[],
    trash: [] as string[],
    rmdirArgs: [] as [string, boolean][],
    setDir: [] as string[],
    deleteDir: [] as string[],
    deleteFile: [] as string[],
    markOwnEvent: [] as string[],
    // Ordered log of disk operations and own-event registrations.
    order: [] as string[],
    // History entries as `<op>:<path>`.
    history: [] as string[],
    logs: [] as string[],
  };
  let dirsEmpty = true;
  let remoteExists = false;
  let remoteExistsThrows = false;
  let trackedDirs: DirState[] = w.tracked.map((path) => ({ path, remoteFileId: null }));

  const isUnder = (p: string, folder: string): boolean => p === folder || p.startsWith(`${folder}/`);
  // A removal takes the folder and everything under it off the disk and out of the vault index. The world's
  // arrays are replaced, never mutated: tests share constants such as ARCHIVE between worlds.
  const removeFromDisk = (p: string): void => {
    if (w.removalLeaves.includes(p)) return;
    w.index = w.index.filter((d) => !isUnder(d, p));
    w.disk = w.disk.filter((d) => !isUnder(d, p));
    w.diskFiles = w.diskFiles.filter((d) => !isUnder(d, p));
  };
  const removal = (op: string, p: string): void => {
    calls.order.push(`${op}:${p}`);
    if (w.removalThrows.includes(p)) throw new Error(`EBUSY: ${p}`);
    removeFromDisk(p);
  };

  const client = {
    getDirectories: async () => {
      calls.getDirectories++;
      return w.remote.map((p) => dir(p));
    },
    // The server keeps what the plugin creates and loses what it deletes, so a second sync sees the result.
    createDirectory: async (p: string) => {
      calls.createDirectory.push(p);
      if (!w.remote.includes(p)) w.remote = [...w.remote, p];
    },
    deleteCollection: async (p: string) => {
      calls.deleteCollection.push(p);
      w.remote = w.remote.filter((r) => !isUnder(r, p));
    },
    isRemoteDirEmpty: async (p: string) => { calls.isRemoteDirEmpty.push(p); return dirsEmpty; },
    remoteExists: async (p: string) => {
      calls.remoteExists.push(p);
      if (remoteExistsThrows) throw new Error('network down');
      return remoteExists;
    },
  } as unknown as IWebDAVClient;

  const deps: DirectoryDeps = {
    app: {
      vault: {
        adapter: {
          // Like `mkdir -p`: an existing folder is left alone. A new one joins the vault index unless a
          // dot-prefixed segment keeps it out, in which case only the disk has it.
          mkdir: async (p: string) => {
            calls.mkdir.push(p);
            if (w.index.includes(p) || w.disk.includes(p)) return;
            if (p.split('/').some((seg) => seg.startsWith('.'))) w.disk = [...w.disk, p];
            else w.index = [...w.index, p];
          },
          // The disk, not the vault index: a folder is there if the index lists it or the disk walk found it.
          // `exists` and `list` answer from the same paths as `stat` (the guard of docs/spec.md §9.3a compares them).
          exists: async (p: string) => w.index.includes(p) || w.disk.includes(p) || w.diskFiles.includes(p),
          list: async () => rootListing(w.diskFiles, [...w.index, ...w.disk]),
          stat: async (p: string) => {
            calls.stat.push(p);
            if (w.statThrows.includes(p)) throw new Error(`EACCES: ${p}`);
            if (w.index.includes(p) || w.disk.includes(p)) return { type: 'folder', size: 0, mtime: 0, ctime: 0 };
            if (w.diskFiles.includes(p)) return { type: 'file', size: 0, mtime: 0, ctime: 0 };
            return null;
          },
          trashSystem: async (p: string) => { removal('trashSystem', p); return true; },
          trashLocal: async (p: string) => { removal('trashLocal', p); },
          rmdir: async (p: string, recursive: boolean) => {
            calls.rmdirArgs.push([p, recursive]);
            removal('rmdir', p);
          },
          remove: async (p: string) => { removal('remove', p); },
          ...adapterOver,
        },
        getConfig: (key: string) => (key === 'trashOption' ? w.trashOption : undefined),
        getAllFolders: () => w.index.map((p) => new TFolder(p)),
        getAbstractFileByPath: (p: string) => (w.index.includes(p) ? new TFolder(p) : null),
      },
      fileManager: {
        trashFile: async (f: TFolder) => {
          calls.trash.push(f.path);
          removal('trash', f.path);
        },
      },
    } as unknown as DirectoryDeps['app'],
    stateDB: {
      getAllDirs: () => trackedDirs,
      // The tracked set is kept, so a second sync starts from what the first one left.
      setDir: (d: DirState) => {
        calls.setDir.push(d.path);
        trackedDirs = [...trackedDirs.filter((t) => t.path !== d.path), { path: d.path, remoteFileId: d.remoteFileId }];
      },
      deleteDir: (p: string) => {
        calls.deleteDir.push(p);
        trackedDirs = trackedDirs.filter((d) => d.path !== p);
      },
      requestSave: () => { /* noop */ },
      getAllFiles: () => [],
      deleteFile: (p: string) => { calls.deleteFile.push(p); },
    } as unknown as DirectoryDeps['stateDB'],
    journal: new SyncJournal({
      historyStore: { record: (path: string, op: string) => { calls.history.push(`${op}:${path}`); } },
    }),
    transfer: {
      acquireLock: async () => null,
      releaseLock: async () => { /* noop */ },
    } as unknown as TransferService,
    mergeBase: { drop: () => { /* noop */ } },
    dropCleanSnapshot: () => { /* noop */ },
    markOwnEvent: (p: string) => {
      calls.markOwnEvent.push(p);
      calls.order.push(`ignore:${p}`);
    },
    logger: { log: async (m: string) => { calls.logs.push(m); } } as unknown as DirectoryDeps['logger'],
    isSystemExcluded: () => false,
    massDeleteLimit: () => -1, // automatic: max(20, tracked * 0.2)
    isCancelled: () => false,
    ...over,
  };

  return {
    reconciler: new DirectoryReconciler(deps),
    client,
    calls,
    // The world itself, so a test can change the disk between two syncs.
    world: w,
    // The folders the local scan found outside the vault index (reconcileDirectories' third argument).
    unindexed: () => new Set(w.disk),
    tracked: () => trackedDirs.map((d) => d.path).sort(),
    setDirsEmpty: (v: boolean) => { dirsEmpty = v; },
    setRemoteExists: (v: boolean) => { remoteExists = v; },
    setRemoteExistsThrows: (v: boolean) => { remoteExistsThrows = v; },
  };
}

const ARCHIVE = ['.archive', '.archive/skills', '.archive/skills/a'];

describe('DirectoryReconciler — a dot folder that is on the disk is local', () => {
  it('[SPEC:LDE-1] keeps a tracked dot folder and its descendants that the index omits', async () => {
    const { reconciler, client, calls, unindexed, tracked } = build({
      remote: ARCHIVE, tracked: ARCHIVE, disk: ARCHIVE, index: [],
    });
    const s = summary();
    await reconciler.reconcileDirectories(client, s, unindexed());

    expect(calls.deleteCollection).toEqual([]);
    expect(calls.deleteDir).toEqual([]);
    expect(tracked()).toEqual([...ARCHIVE].sort());
    // Present on both sides, so each path is re-confirmed as tracked rather than dropped.
    expect([...calls.setDir].sort()).toEqual([...ARCHIVE].sort());
    expect(s.errorCount).toBe(0);
    expect(s.errors).toEqual([]);
  });

  it('[SPEC:LDE-1] checks the root dot folder and a deep descendant, not only one level', async () => {
    const deep = ['.archive', '.archive/a', '.archive/a/b', '.archive/a/b/c'];
    const { reconciler, client, calls, unindexed, tracked } = build({
      remote: deep, tracked: deep, disk: deep,
    });
    const s = summary();
    await reconciler.reconcileDirectories(client, s, unindexed());

    expect(calls.deleteCollection).toEqual([]);
    expect(tracked()).toEqual([...deep].sort());
    expect(s.errorCount).toBe(0);
  });
});

describe('DirectoryReconciler — the config-folder boundary (docs/spec.md §8a.1)', () => {
  // `.obsidian/themes` itself is never synced as a folder, but a theme folder under it is a normal path.
  const excludeThemesRoot = (p: string): boolean => p === '.obsidian/themes';
  const excludeConfigFolder = (p: string): boolean => p === '.obsidian' || p.startsWith('.obsidian/');

  it('[SPEC:LDE-4] (a) keeps a tracked folder under an excluded config subfolder that is on the disk', async () => {
    const paths = ['.obsidian/themes/Minimal'];
    const { reconciler, client, calls, unindexed, tracked } = build(
      { remote: paths, tracked: paths, disk: paths },
      { isSystemExcluded: excludeThemesRoot },
    );
    const s = summary();
    await reconciler.reconcileDirectories(client, s, unindexed());

    expect(calls.deleteCollection).toEqual([]);
    expect(calls.deleteDir).toEqual([]);
    expect(tracked()).toEqual(paths);
    expect(s.errorCount).toBe(0);
  });

  it.each([
    ['remote-only', { remote: ['.obsidian/themes'] }],
    ['tracked-only', { tracked: ['.obsidian/themes'] }],
    ['disk-only', { disk: ['.obsidian/themes'] }],
  ] as [string, Partial<World>][])('[SPEC:LDE-4] (b) an excluded folder that is %s is left alone', async (_label, world) => {
    const { reconciler, client, calls, unindexed } = build(world, { isSystemExcluded: excludeThemesRoot });
    const s = summary();
    await reconciler.reconcileDirectories(client, s, unindexed());

    expect(calls.deleteCollection).toEqual([]);
    expect(calls.createDirectory).toEqual([]);
    expect(calls.mkdir).toEqual([]);
    expect(calls.setDir).toEqual([]);
    expect(calls.deleteDir).toEqual([]);
    expect(s.errorCount).toBe(0);
  });

  it('[SPEC:LDE-4] (c) with the config folder disabled, nothing under it is touched in any direction', async () => {
    const config = ['.obsidian', '.obsidian/themes', '.obsidian/themes/Minimal', '.obsidian/plugins/x'];
    const { reconciler, client, calls, unindexed } = build(
      // Remote-only, tracked-only and disk-only folders under the disabled config folder.
      { remote: ['.obsidian/a', '.obsidian/themes'], tracked: ['.obsidian/b', '.obsidian/plugins/x'], disk: config },
      { isSystemExcluded: excludeConfigFolder },
    );
    const s = summary();
    await reconciler.reconcileDirectories(client, s, unindexed());

    expect(calls.deleteCollection).toEqual([]);
    expect(calls.createDirectory).toEqual([]);
    expect(calls.mkdir).toEqual([]);
    expect(calls.setDir).toEqual([]);
    expect(calls.deleteDir).toEqual([]);
    expect(s.errorCount).toBe(0);
  });
});

describe('DirectoryReconciler — the cached-listing (root-ETag short-circuit) path', () => {
  it('[SPEC:LDE-13] decides the same as a full listing: no listing call, no delete, tracking kept', async () => {
    const { reconciler, client, calls, unindexed, tracked } = build({
      remote: ARCHIVE, tracked: ARCHIVE, disk: ARCHIVE,
    });
    const cached = ARCHIVE.map((p) => dir(p));
    const s = summary();
    await reconciler.reconcileDirectories(client, s, unindexed(), cached);

    expect(calls.getDirectories).toBe(0);
    expect(calls.deleteCollection).toEqual([]);
    expect(calls.deleteDir).toEqual([]);
    expect(tracked()).toEqual([...ARCHIVE].sort());
    expect(s.errorCount).toBe(0);
    expect(s.errors).toEqual([]);
  });

  it('[SPEC:LDE-13] creates locally and starts tracking a cached folder that is neither tracked nor on the disk', async () => {
    const { reconciler, client, calls, unindexed } = build({
      remote: [...ARCHIVE, '.archive/x'], tracked: ARCHIVE, disk: ARCHIVE,
    });
    const cached = [...ARCHIVE, '.archive/x'].map((p) => dir(p));
    const s = summary();
    await reconciler.reconcileDirectories(client, s, unindexed(), cached);

    expect(calls.getDirectories).toBe(0);
    expect(calls.mkdir).toEqual(['.archive/x']);
    expect(calls.setDir).toContain('.archive/x');
    expect(calls.deleteCollection).toEqual([]);
    expect(s.errorCount).toBe(0);
  });
});

// `n` distinct folders under `.archive`, named so that they never collide with the fixed names above.
const names = (n: number, prefix = '.archive/n'): string[] => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
const BREAKER = '(dir mass-delete breaker)';
const breakerEntry = (s: SyncSessionSummary) => s.errors.find((e) => e.path === BREAKER);
const NO_SCAN = new Set<string>();

// "Missed by the scan": on the disk, but absent from the scan result passed as the third argument.
describe('DirectoryReconciler — a delete candidate is confirmed on the disk before anything is deleted', () => {
  it('[SPEC:LDE-3] below the breaker limit, folders on the disk are not deleted even when empty on the server', async () => {
    const paths = ['.archive/a', '.archive/b'];
    const { reconciler, client, calls, tracked } = build({ remote: paths, tracked: paths, disk: paths });
    const s = summary();
    await reconciler.reconcileDirectories(client, s, NO_SCAN);

    expect(calls.deleteCollection).toEqual([]);
    expect(calls.deleteDir).toEqual([]);
    expect(tracked()).toEqual(paths);
    expect(s.errorCount).toBe(0);
  });

  it('[SPEC:LDE-5] a candidate that is a folder or a file on the disk is not deleted and never reaches the breaker', async () => {
    const { reconciler, client, calls, tracked } = build({
      remote: ['.archive/a', '.archive/f'], tracked: ['.archive/a', '.archive/f'],
      disk: ['.archive/a'], diskFiles: ['.archive/f'],
    });
    const s = summary();
    await reconciler.reconcileDirectories(client, s, NO_SCAN);

    expect(calls.deleteCollection).toEqual([]);
    expect(calls.isRemoteDirEmpty).toEqual([]);
    expect(tracked()).toEqual(['.archive/a', '.archive/f']);
    expect(breakerEntry(s)).toBeUndefined();
    expect(s.errorCount).toBe(0);
  });

  it('[SPEC:LDE-5] 50 candidates that are all on the disk do not trip the breaker or leave a held list', async () => {
    const paths = names(50);
    const { reconciler, client, calls, tracked } = build({ remote: paths, tracked: paths, disk: paths });
    const s = summary();
    await reconciler.reconcileDirectories(client, s, NO_SCAN);

    expect(calls.deleteCollection).toEqual([]);
    expect(calls.isRemoteDirEmpty).toEqual([]);
    expect(tracked()).toEqual([...paths].sort());
    expect(breakerEntry(s)).toBeUndefined();
    expect(s.errors.some((e) => e.dirBreakerSkipped)).toBe(false);
    expect(s.errorCount).toBe(0);
  });

  it('[SPEC:LDE-6] a failing disk check counts as present: nothing is deleted, tracking is kept, the reason is logged', async () => {
    const { reconciler, client, calls, tracked, world } = build({
      remote: ['.archive/a'], tracked: ['.archive/a'], statThrows: ['.archive/a'],
    });
    const s = summary();
    await reconciler.reconcileDirectories(client, s, NO_SCAN);

    expect(calls.deleteCollection).toEqual([]);
    expect(tracked()).toEqual(['.archive/a']);
    expect(s.errorCount).toBe(0);
    expect(calls.logs).toContain(
      'local-presence: disk check failed — treating as present → .archive/a: EACCES: .archive/a',
    );

    // The next sync's disk check answers "absent": the folder is deleted as it was before the fix.
    world.statThrows = [];
    const next = summary();
    await reconciler.reconcileDirectories(client, next, NO_SCAN);

    expect(calls.deleteCollection).toEqual(['.archive/a']);
    expect(tracked()).toEqual([]);
    expect(next.deletedCount).toBe(1);
  });

  it('[SPEC:LDE-7] a folder truly absent on the disk is deleted from the server as before', async () => {
    const { reconciler, client, calls, tracked } = build({ remote: ['.archive/gone'], tracked: ['.archive/gone'] });
    const s = summary();
    await reconciler.reconcileDirectories(client, s, NO_SCAN);

    expect(calls.deleteCollection).toEqual(['.archive/gone']);
    expect(calls.deleteDir).toEqual(['.archive/gone']);
    expect(tracked()).toEqual([]);
    expect(s.deletedCount).toBe(1);
    expect(s.errorCount).toBe(0);
  });

  it('[SPEC:LDE-7] 50 folders truly absent above the limit still trip the breaker and are all held', async () => {
    const paths = names(50);
    const { reconciler, client, calls, tracked } = build({ remote: paths, tracked: paths });
    const s = summary();
    await reconciler.reconcileDirectories(client, s, NO_SCAN);

    expect(calls.deleteCollection).toEqual([]);
    expect(tracked()).toEqual([...paths].sort());
    expect(breakerEntry(s)).toBeDefined();
    expect([...breakerEntry(s)!.dirBreakerSkipped!.deleteRemote].sort()).toEqual([...paths].sort());
  });

  it('[SPEC:LDE-7] 40 on the disk and 5 truly absent: the breaker stays quiet and only the 5 are deleted', async () => {
    const onDisk = names(40, '.archive/d');
    const absent = names(5, '.archive/x');
    const { reconciler, client, calls, tracked } = build({
      remote: [...onDisk, ...absent], tracked: [...onDisk, ...absent], disk: onDisk,
    });
    const s = summary();
    await reconciler.reconcileDirectories(client, s, NO_SCAN);

    expect(breakerEntry(s)).toBeUndefined();
    expect([...calls.deleteCollection].sort()).toEqual([...absent].sort());
    expect(tracked()).toEqual([...onDisk].sort());
    expect(s.errorCount).toBe(0);
  });

  it('[SPEC:LDE-7] 50 truly absent and 5 on the disk: the breaker trips and holds only the 50', async () => {
    const onDisk = names(5, '.archive/d');
    const absent = names(50, '.archive/x');
    const { reconciler, client, calls, tracked } = build({
      remote: [...onDisk, ...absent], tracked: [...onDisk, ...absent], disk: onDisk,
    });
    const s = summary();
    await reconciler.reconcileDirectories(client, s, NO_SCAN);

    expect(calls.deleteCollection).toEqual([]);
    expect([...breakerEntry(s)!.dirBreakerSkipped!.deleteRemote].sort()).toEqual([...absent].sort());
    expect(tracked()).toEqual([...onDisk, ...absent].sort());
  });

  it('[SPEC:LDE-8] makes no disk query when there is no delete candidate', async () => {
    // Everything is in the index and on both sides; `Old` is tracked only and has no dot segment.
    const { reconciler, client, calls, tracked } = build({
      remote: ['Notes', 'Notes/sub'], index: ['Notes', 'Notes/sub'], tracked: ['Notes', 'Notes/sub', 'Old'],
    });
    await reconciler.reconcileDirectories(client, summary(), NO_SCAN);

    expect(calls.stat).toEqual([]);
    // A tracked-only folder with no dot segment is simply forgotten; it needs no disk check.
    expect(calls.deleteDir).toEqual(['Old']);
    expect(tracked()).toEqual(['Notes', 'Notes/sub']);
  });

  it('[SPEC:LDE-8] makes exactly one disk query per delete candidate', async () => {
    const paths = ['.archive/a', '.archive/b', '.archive/c'];
    const { reconciler, client, calls } = build({ remote: paths, tracked: paths });
    await reconciler.reconcileDirectories(client, summary(), NO_SCAN);

    expect([...calls.stat].sort()).toEqual(paths);
  });
});

describe('DirectoryReconciler — resolving the breaker\'s held deletions respects the disk', () => {
  // 50 truly absent folders trip the breaker; `.archive/n7` appears on the disk afterwards.
  async function heldWorld() {
    const paths = names(50);
    const env = build({ remote: paths, tracked: paths });
    const s = summary();
    await env.reconciler.reconcileDirectories(env.client, s, NO_SCAN);
    expect(breakerEntry(s)?.dirBreakerSkipped?.deleteRemote).toHaveLength(50);
    env.world.disk = ['.archive/n7'];
    return { ...env, s, paths };
  }

  it('[SPEC:MDV-11] resolving one held folder to "local" keeps a folder that is now on the disk', async () => {
    const { reconciler, client, calls, tracked, paths } = await heldWorld();

    await expect(reconciler.resolveSkippedDir(client, '.archive/n7', 'deleteRemote', 'local')).resolves.toBeUndefined();
    expect(calls.deleteCollection).toEqual([]);
    expect(calls.deleteDir).toEqual([]);
    expect(tracked()).toEqual([...paths].sort());
    expect(calls.logs).toContain('dir-sync: bulk resolve kept .archive/n7 on the server — it is on disk');

    // A path that is not on the disk is deleted as before.
    await reconciler.resolveSkippedDir(client, '.archive/n8', 'deleteRemote', 'local');
    expect(calls.deleteCollection).toEqual(['.archive/n8']);
    expect(calls.deleteDir).toEqual(['.archive/n8']);
  });

  it('[SPEC:MDV-11] resolving all held folders to "local" counts the one on the disk as resolved and clears the list', async () => {
    const { reconciler, client, calls, tracked, s } = await heldWorld();

    const result = await reconciler.resolveAllSkippedDirs(client, s, 'local');

    expect(result).toEqual({ resolved: 50, failed: 0 });
    expect(calls.deleteCollection).toHaveLength(49);
    expect(calls.deleteCollection).not.toContain('.archive/n7');
    expect(tracked()).toEqual(['.archive/n7']);
    expect(breakerEntry(s)).toBeUndefined();
  });
});

type Env = ReturnType<typeof build>;
type Calls = Env['calls'];

// Every change made to the server or the disk, as `<operation>:<path>`. Own-event registrations are not changes.
function writes(calls: Calls): string[] {
  return [
    ...calls.createDirectory.map((p) => `createDirectory:${p}`),
    ...calls.deleteCollection.map((p) => `deleteCollection:${p}`),
    ...calls.mkdir.map((p) => `mkdir:${p}`),
    ...calls.order.filter((o) => !o.startsWith('ignore:')),
  ];
}

const ADAPTER_REMOVAL = /^(?:trashSystem|trashLocal|rmdir|remove):(.+)$/;

// The disk checks among the `adapter.stat` calls. `removeLocalPath` stats a path it removes outside the vault
// index once before and once after the removal; those two calls belong to the removal, not to a presence check.
function probes(calls: Calls): string[] {
  const rest = [...calls.stat];
  for (const op of calls.order) {
    const removed = ADAPTER_REMOVAL.exec(op)?.[1];
    if (removed === undefined) continue;
    for (let i = 0; i < 2; i++) {
      const at = rest.indexOf(removed);
      if (at >= 0) rest.splice(at, 1);
    }
  }
  return rest;
}

const dotted = (p: string): boolean => p.split('/').some((seg) => seg.startsWith('.'));

type ScanMode = 'walk' | 'none';

interface Row {
  label: string;
  world: Partial<World>;
  // What the disk walk reports on the first and on the second run: every folder on the disk, or nothing.
  scan: [ScanMode, ScanMode];
  // Runs between the two syncs, for example the vault index catching up.
  between?: (w: World) => void;
  // First run: the changes made, the tracked set afterwards and the paths checked on the disk.
  first: { writes: string[]; tracked: string[]; probes: string[] };
  // Disk checks the second run makes (none by default).
  secondProbes?: string[];
}

const rowCases = (rows: Row[]): [string, Row][] => rows.map((r): [string, Row] => [r.label, r]);

// Runs the row's world through two full syncs. The second one starts from what the first left behind.
async function runRow(row: Row): Promise<void> {
  const env = build(row.world);
  const scanOf = (mode: ScanMode): ReadonlySet<string> => (mode === 'walk' ? env.unindexed() : NO_SCAN);

  const first = summary();
  await env.reconciler.reconcileDirectories(env.client, first, scanOf(row.scan[0]));
  expect(writes(env.calls)).toEqual(row.first.writes);
  expect(env.tracked()).toEqual(row.first.tracked);
  expect(probes(env.calls)).toEqual(row.first.probes);
  expect(first.errorCount).toBe(0);
  expect(first.errors).toEqual([]);

  const writesAfterFirst = writes(env.calls);
  const probesAfterFirst = probes(env.calls).length;
  row.between?.(env.world);
  const second = summary();
  await env.reconciler.reconcileDirectories(env.client, second, scanOf(row.scan[1]));
  // The second sync has nothing to do: no change to the server or the disk, and tracking stays as it was.
  expect(writes(env.calls)).toEqual(writesAfterFirst);
  expect(env.tracked()).toEqual(row.first.tracked);
  expect(probes(env.calls).slice(probesAfterFirst)).toEqual(row.secondProbes ?? []);
  expect(second.errorCount).toBe(0);
  expect(second.errors).toEqual([]);
}

// The vault index catches up with a folder that was on the disk but not yet in the index.
const indexCatchesUp = (p: string) => (w: World): void => {
  w.disk = w.disk.filter((d) => d !== p);
  w.index = [...w.index, p];
};

// A folder without a dot-prefixed segment. The disk walk reports dot folders only, so it never reports this
// one; a folder that is on the disk but not in the index is the vault index lagging behind (`scan: none`).
function normalFolderRows(p: string): Row[] {
  const none: [ScanMode, ScanMode] = ['none', 'none'];
  return [
    {
      label: 'on disk and in the index, not on the server, not tracked: creates it on the server and starts tracking',
      world: { index: [p] }, scan: none,
      first: { writes: [`createDirectory:${p}`], tracked: [p], probes: [] },
    },
    {
      label: 'not on disk, on the server, not tracked: creates it locally and starts tracking',
      world: { remote: [p] }, scan: none,
      first: { writes: [`mkdir:${p}`], tracked: [p], probes: [] },
    },
    {
      label: 'not on disk, on the server, tracked: one disk check finds nothing, so the empty folder is deleted from the server and tracking is dropped',
      world: { remote: [p], tracked: [p] }, scan: none,
      first: { writes: [`deleteCollection:${p}`], tracked: [], probes: [p] },
    },
    {
      label: 'on disk and in the index, not on the server, tracked: the server answers 404, so the vault trashes it and tracking is dropped',
      world: { index: [p], tracked: [p] }, scan: none,
      first: { writes: [`trash:${p}`], tracked: [], probes: [] },
    },
    {
      label: 'on disk and in the index, on the server, not tracked: starts tracking',
      world: { index: [p], remote: [p] }, scan: none,
      first: { writes: [], tracked: [p], probes: [] },
    },
    {
      label: 'on disk and in the index, on the server, tracked: keeps tracking',
      world: { index: [p], remote: [p], tracked: [p] }, scan: none,
      first: { writes: [], tracked: [p], probes: [] },
    },
    {
      label: 'tracked only: drops tracking without a disk check',
      world: { tracked: [p] }, scan: none,
      first: { writes: [], tracked: [], probes: [] },
    },
    {
      label: 'index lag, on the server, tracked: one disk check finds it, so it is not deleted from the server and tracking is kept',
      world: { disk: [p], remote: [p], tracked: [p] }, scan: none, between: indexCatchesUp(p),
      first: { writes: [], tracked: [p], probes: [p] },
    },
    {
      label: 'index lag, on the server, not tracked: mkdir succeeds on the existing folder and starts tracking',
      world: { disk: [p], remote: [p] }, scan: none, between: indexCatchesUp(p),
      first: { writes: [`mkdir:${p}`], tracked: [p], probes: [] },
    },
    {
      label: 'index lag, not on the server, tracked: drops tracking without a disk check (as before)',
      world: { disk: [p], tracked: [p] }, scan: none,
      first: { writes: [], tracked: [], probes: [] },
    },
    {
      label: 'index lag, not on the server, not tracked: nothing happens',
      world: { disk: [p] }, scan: none,
      first: { writes: [], tracked: [], probes: [] },
    },
  ];
}

// A root dot folder or a config-folder subfolder: the vault index never lists it, only the disk walk can.
// With `indexed`, the index lists it as well (a double of the index that is more generous than Obsidian);
// that only changes the rows where the walk reported the folder, and how the vault trashes it.
function dotFolderRows(p: string, indexed: boolean): Row[] {
  const idx: Partial<World> = indexed ? { index: [p] } : {};
  const removal = indexed ? `trash:${p}` : `trashSystem:${p}`;
  const walk: [ScanMode, ScanMode] = ['walk', 'walk'];
  const walked: Row[] = [
    {
      label: 'on disk and walked, not on the server, not tracked: creates it on the server, empty or not, and starts tracking',
      world: { disk: [p], ...idx }, scan: walk,
      first: { writes: [`createDirectory:${p}`], tracked: [p], probes: [] },
    },
    {
      label: 'on disk and walked, on the server, not tracked: starts tracking',
      world: { disk: [p], remote: [p], ...idx }, scan: walk,
      first: { writes: [], tracked: [p], probes: [] },
    },
    {
      label: 'on disk and walked, on the server, tracked: keeps tracking',
      world: { disk: [p], remote: [p], tracked: [p], ...idx }, scan: walk,
      first: { writes: [], tracked: [p], probes: [] },
    },
    {
      label: 'on disk and walked, not on the server, tracked: the server answers 404, so it is removed per the Deleted files setting and tracking is dropped',
      world: { disk: [p], tracked: [p], ...idx }, scan: walk,
      first: { writes: [removal], tracked: [], probes: [] },
    },
  ];
  if (indexed) return walked;

  const walkFailed: [ScanMode, ScanMode] = ['none', 'walk'];
  return [
    walked[0],
    {
      label: 'not on disk, on the server, not tracked: creates it locally and starts tracking',
      world: { remote: [p] }, scan: walk,
      first: { writes: [`mkdir:${p}`], tracked: [p], probes: [] },
    },
    walked[1],
    walked[2],
    {
      label: 'not on disk, on the server, tracked: one disk check finds nothing, so the empty folder is deleted from the server and tracking is dropped',
      world: { remote: [p], tracked: [p] }, scan: walk,
      first: { writes: [`deleteCollection:${p}`], tracked: [], probes: [p] },
    },
    walked[3],
    {
      label: 'not on disk, not on the server, tracked: one disk check finds nothing, so tracking is dropped',
      world: { tracked: [p] }, scan: walk,
      first: { writes: [], tracked: [], probes: [p] },
    },
    {
      label: 'walk failed, on disk, on the server, tracked: one disk check finds it, so tracking is kept',
      world: { disk: [p], remote: [p], tracked: [p] }, scan: walkFailed,
      first: { writes: [], tracked: [p], probes: [p] },
    },
    {
      label: 'walk failed, on disk, not on the server, tracked: one disk check finds it, the server answers 404, so it is removed per the Deleted files setting',
      world: { disk: [p], tracked: [p] }, scan: walkFailed,
      first: { writes: [`trashSystem:${p}`], tracked: [], probes: [p] },
    },
    {
      label: 'walk failed, on disk, on the server, not tracked: mkdir succeeds on the existing folder and starts tracking',
      world: { disk: [p], remote: [p] }, scan: walkFailed,
      first: { writes: [`mkdir:${p}`], tracked: [p], probes: [] },
    },
    {
      label: 'walk failed, the disk check throws, on the server, tracked: treated as present, tracking is kept and the next sync judges again',
      world: { disk: [p], remote: [p], tracked: [p], statThrows: [p] }, scan: ['none', 'none'],
      first: { writes: [], tracked: [p], probes: [p] }, secondProbes: [p],
    },
  ];
}

describe('DirectoryReconciler — decision table, folders without a dot-prefixed segment (docs/spec.md §8a.1)', () => {
  it.each(rowCases(normalFolderRows('Notes')))('[SPEC:LDE-9] %s', async (_label, row) => {
    await runRow(row);
  });

  it.each<[string, string[]]>([
    ['tracked', ['Notes']],
    ['not tracked', []],
  ])('[SPEC:LDE-9] index lag, not on the server, %s: once the index catches up the folder is created on the server', async (_label, tracked) => {
    const env = build({ disk: ['Notes'], tracked });
    await env.reconciler.reconcileDirectories(env.client, summary(), NO_SCAN);
    expect(writes(env.calls)).toEqual([]);
    expect(env.tracked()).toEqual([]);

    indexCatchesUp('Notes')(env.world);
    const next = summary();
    await env.reconciler.reconcileDirectories(env.client, next, NO_SCAN);
    expect(writes(env.calls)).toEqual(['createDirectory:Notes']);
    expect(env.tracked()).toEqual(['Notes']);
    expect(next.errorCount).toBe(0);
  });
});

describe.each<[string, string]>([
  ['a root dot folder', '.archive'],
  ['a config-folder subfolder', '.obsidian/themes/Minimal'],
])('DirectoryReconciler — decision table, %s (docs/spec.md §8a.1)', (_kind, p) => {
  it.each(rowCases(dotFolderRows(p, false)))('[SPEC:LDE-9] %s', async (_label, row) => {
    await runRow(row);
  });

  // Same expectations when the index lists the folder too, apart from the vault doing the trashing.
  it.each(rowCases(dotFolderRows(p, true)))('[SPEC:LDE-9] also in the vault index, %s', async (_label, row) => {
    await runRow(row);
  });
});

describe('DirectoryReconciler — paths out of scope are never touched (docs/spec.md §8a.1)', () => {
  const kinds: [string, string][] = [
    ['a dot folder under a non-dot folder', 'Example/.hidden'],
    ['a hard-excluded folder', '.git'],
    ['a folder the user excluded', 'Private'],
  ];
  const cases = kinds.flatMap(([kind, path]) => {
    const out: [string, string, boolean, boolean, boolean][] = [];
    for (const onDisk of [false, true]) {
      for (const onServer of [false, true]) {
        for (const isTracked of [false, true]) {
          const label = `${kind}, ${onDisk ? 'on disk' : 'not on disk'}, ${onServer ? 'on the server' : 'not on the server'}, ${isTracked ? 'tracked' : 'not tracked'}`;
          out.push([label, path, onDisk, onServer, isTracked]);
        }
      }
    }
    return out;
  });

  it.each(cases)('[SPEC:LDE-9] %s: nothing is written, tracking is unchanged and the disk is not checked', async (_label, path, onDisk, onServer, isTracked) => {
    const world: Partial<World> = {
      remote: onServer ? [path] : [],
      tracked: isTracked ? [path] : [],
      ...(onDisk ? (dotted(path) ? { disk: [path] } : { index: [path] }) : {}),
    };
    const env = build(world, { isSystemExcluded: (p) => p === path || p.startsWith(`${path}/`) });
    const trackedBefore = env.tracked();

    for (let run = 0; run < 2; run++) {
      const s = summary();
      await env.reconciler.reconcileDirectories(env.client, s, env.unindexed());
      expect(s.errorCount).toBe(0);
      expect(s.errors).toEqual([]);
    }
    expect(writes(env.calls)).toEqual([]);
    expect(env.calls.stat).toEqual([]);
    expect(env.calls.setDir).toEqual([]);
    expect(env.calls.deleteDir).toEqual([]);
    expect(env.tracked()).toEqual(trackedBefore);
  });
});

describe('DirectoryReconciler — creating a folder locally that is already on the disk (docs/spec.md §8a.1)', () => {
  // The folder is on the server only and untracked, and the walk did not report it, so the plan is `mkdirLocal`
  // for a folder the disk already has. The adapter's `mkdir` returns without throwing in both platform models.
  async function createOverExistingFolder(mkdir: (p: string) => Promise<void>): Promise<{ env: Env; s: SyncSessionSummary }> {
    const env = build({ remote: ['.archive'], disk: ['.archive'] }, {}, { mkdir });
    const s = summary();
    await env.reconciler.reconcileDirectories(env.client, s, NO_SCAN);
    return { env, s };
  }

  it('[SPEC:LDE-10] desktop model: mkdir on an existing folder succeeds, no error is reported and tracking starts', async () => {
    // Desktop model: Node's `fs.mkdir` with `recursive: true` resolves for a folder that already exists.
    const seen: string[] = [];
    const mkdir = async (p: string): Promise<void> => { seen.push(p); };
    const { env, s } = await createOverExistingFolder(mkdir);

    expect(seen).toEqual(['.archive']);
    expect(s.errorCount).toBe(0);
    expect(s.errors).toEqual([]);
    expect(env.calls.setDir).toEqual(['.archive']);
    expect(env.tracked()).toEqual(['.archive']);
    expect(env.calls.createDirectory).toEqual([]);
  });

  it('[SPEC:LDE-10] mobile model: mkdir on an existing folder succeeds, no error is reported and tracking starts', async () => {
    // Mobile model: the native plugin rejects with 'Directory exists'. The mobile adapter swallows the
    // 'Directory exists' error itself, so the plugin never sees it.
    const seen: string[] = [];
    const nativeMkdir = async (): Promise<void> => { throw new Error('Directory exists'); };
    const mkdir = async (p: string): Promise<void> => {
      seen.push(p);
      try {
        await nativeMkdir();
      } catch (err) {
        if (!(err instanceof Error) || err.message !== 'Directory exists') throw err;
      }
    };
    const { env, s } = await createOverExistingFolder(mkdir);

    expect(seen).toEqual(['.archive']);
    expect(s.errorCount).toBe(0);
    expect(s.errors).toEqual([]);
    expect(env.calls.setDir).toEqual(['.archive']);
    expect(env.tracked()).toEqual(['.archive']);
    expect(env.calls.createDirectory).toEqual([]);
  });
});

describe('DirectoryReconciler — a tracked folder outside the index that the server confirms gone (docs/spec.md §8a.1)', () => {
  const GONE = '.archive/gone';
  const removalOps = (calls: Calls): string[] => calls.order.filter((o) => !o.startsWith('ignore:'));

  it.each<[string, 'system' | 'local' | 'none', string]>([
    ["'system' (trashSystem succeeds)", 'system', `trashSystem:${GONE}`],
    ["'local'", 'local', `trashLocal:${GONE}`],
    ["'none'", 'none', `rmdir:${GONE}`],
  ])('[SPEC:LDE-11] the server answers 404: Deleted files %s removes it, drops tracking and records a deletion', async (_label, trashOption, op) => {
    const env = build({ tracked: [GONE], disk: [GONE], trashOption });
    const s = summary();
    await env.reconciler.reconcileDirectories(env.client, s, env.unindexed());

    expect(env.calls.remoteExists).toEqual([GONE]);
    expect(probes(env.calls)).toEqual([]);
    expect(removalOps(env.calls)).toEqual([op]);
    if (trashOption === 'none') expect(env.calls.rmdirArgs).toEqual([[GONE, true]]);
    expect(env.calls.markOwnEvent).toContain(GONE);
    expect(env.world.disk).toEqual([]);
    expect(env.tracked()).toEqual([]);
    expect(env.calls.history).toContain(`deleted:${GONE}`);
    expect(env.calls.createDirectory).toEqual([]);
    expect(s.errorCount).toBe(0);
    expect(s.errors).toEqual([]);
  });

  it('[SPEC:LDE-11] a tracked descendant is removed first and every tracking row under the folder is dropped', async () => {
    const leaf = `${GONE}/leaf`;
    const env = build({ tracked: [GONE, leaf], disk: [GONE, leaf] });
    const s = summary();
    await env.reconciler.reconcileDirectories(env.client, s, env.unindexed());

    expect(removalOps(env.calls)).toEqual([`trashSystem:${leaf}`, `trashSystem:${GONE}`]);
    expect(env.tracked()).toEqual([]);
    expect(env.calls.history).toEqual(expect.arrayContaining([`deleted:${leaf}`, `deleted:${GONE}`]));
    expect(s.errorCount).toBe(0);
  });

  const failures: [string, 'system' | 'local' | 'none', 'throws' | 'leaves', string][] = [];
  for (const [option, op] of [['system', 'trashSystem'], ['local', 'trashLocal'], ['none', 'rmdir']] as const) {
    failures.push([`Deleted files '${option}', the removal throws`, option, 'throws', `${op}:${GONE}`]);
    failures.push([`Deleted files '${option}', the folder is still on disk after the removal`, option, 'leaves', `${op}:${GONE}`]);
  }

  it.each(failures)('[SPEC:LDE-11] %s: tracking is kept, one error is reported and the next sync retries the removal', async (_label, trashOption, failure, op) => {
    const env = build({
      tracked: [GONE], disk: [GONE], trashOption,
      ...(failure === 'throws' ? { removalThrows: [GONE] } : { removalLeaves: [GONE] }),
    });
    const s = summary();
    await env.reconciler.reconcileDirectories(env.client, s, env.unindexed());

    expect(s.errorCount).toBe(1);
    expect(s.errors).toHaveLength(1);
    expect(s.errors[0].path).toBe(GONE);
    expect(s.errors[0].message.startsWith('dir delete (local) failed:')).toBe(true);
    expect(env.tracked()).toEqual([GONE]);
    expect(env.calls.history).not.toContain(`deleted:${GONE}`);
    expect(env.calls.createDirectory).toEqual([]);

    // The next sync, with the failure gone, removes the folder through the same path rather than creating it on the server.
    env.world.removalThrows = [];
    env.world.removalLeaves = [];
    const next = summary();
    await env.reconciler.reconcileDirectories(env.client, next, env.unindexed());

    expect(next.errorCount).toBe(0);
    expect(next.errors).toEqual([]);
    expect(removalOps(env.calls)).toEqual([op, op]);
    expect(env.world.disk).toEqual([]);
    expect(env.tracked()).toEqual([]);
    expect(env.calls.history).toContain(`deleted:${GONE}`);
    expect(env.calls.createDirectory).toEqual([]);
  });

  it.each<[string, (env: Env) => void]>([
    ['reports that the server has it', (env) => env.setRemoteExists(true)],
    ['rejects', (env) => env.setRemoteExistsThrows(true)],
  ])('[SPEC:LDE-11] remoteExists %s: nothing is removed and tracking is kept', async (_label, arrange) => {
    const env = build({ tracked: [GONE], disk: [GONE] });
    arrange(env);
    const s = summary();
    await env.reconciler.reconcileDirectories(env.client, s, env.unindexed());

    expect(env.calls.remoteExists).toEqual([GONE]);
    expect(removalOps(env.calls)).toEqual([]);
    expect(env.world.disk).toEqual([GONE]);
    expect(env.tracked()).toEqual([GONE]);
    expect(env.calls.createDirectory).toEqual([]);
    expect(env.calls.history).not.toContain(`deleted:${GONE}`);
    expect(s.errorCount).toBe(0);
  });

  it('[SPEC:LDE-11] a failed disk walk (nothing reported): the disk check moves the tracked dot folder to trashLocal and a 404 removes it per the setting', async () => {
    const env = build({ tracked: [GONE], disk: [GONE], trashOption: 'local' });
    const s = summary();
    await env.reconciler.reconcileDirectories(env.client, s, NO_SCAN);

    expect(probes(env.calls)).toEqual([GONE]);
    expect(env.calls.remoteExists).toEqual([GONE]);
    expect(removalOps(env.calls)).toEqual([`trashLocal:${GONE}`]);
    expect(env.tracked()).toEqual([]);
    expect(env.calls.history).toContain(`deleted:${GONE}`);
    expect(s.errorCount).toBe(0);
  });

  it('[SPEC:LDE-11] a failed disk walk (nothing reported) and the server still has the folder: nothing is removed and tracking is kept', async () => {
    const env = build({ tracked: [GONE], disk: [GONE] });
    env.setRemoteExists(true);
    const s = summary();
    await env.reconciler.reconcileDirectories(env.client, s, NO_SCAN);

    expect(probes(env.calls)).toEqual([GONE]);
    expect(removalOps(env.calls)).toEqual([]);
    expect(env.world.disk).toEqual([GONE]);
    expect(env.tracked()).toEqual([GONE]);
    expect(s.errorCount).toBe(0);
  });
});

describe('DirectoryReconciler — bulk resolution of held folder deletions removes through one path (docs/spec.md §8a.1)', () => {
  const HELD = '.archive/held';
  type Category = 'deleteRemote' | 'trashLocal';
  type Choice = 'remote' | 'local';
  interface Resolution { writes: string[]; setDir: string[]; deleteDir: string[]; tracked: string[] }

  const branches: [string, Category, Choice, Partial<World>, Resolution][] = [
    [
      'deleteRemote x remote, not on disk: recreates it locally and starts tracking',
      'deleteRemote', 'remote', { tracked: [HELD] },
      { writes: [`mkdir:${HELD}`], setDir: [HELD], deleteDir: [], tracked: [HELD] },
    ],
    [
      'deleteRemote x remote, on disk: mkdir succeeds on the existing folder and tracking starts',
      'deleteRemote', 'remote', { tracked: [HELD], disk: [HELD] },
      { writes: [`mkdir:${HELD}`], setDir: [HELD], deleteDir: [], tracked: [HELD] },
    ],
    [
      'deleteRemote x local, not on disk: deletes it from the server and drops tracking',
      'deleteRemote', 'local', { tracked: [HELD] },
      { writes: [`deleteCollection:${HELD}`], setDir: [], deleteDir: [HELD], tracked: [] },
    ],
    [
      'deleteRemote x local, on disk: keeps it on the server and keeps tracking',
      'deleteRemote', 'local', { tracked: [HELD], disk: [HELD] },
      { writes: [], setDir: [], deleteDir: [], tracked: [HELD] },
    ],
    [
      'trashLocal x remote, on disk outside the index: removes it per the Deleted files setting and drops tracking',
      'trashLocal', 'remote', { tracked: [HELD], disk: [HELD] },
      { writes: [`trashSystem:${HELD}`], setDir: [], deleteDir: [HELD], tracked: [] },
    ],
    [
      'trashLocal x remote, in the vault index: the vault trashes it and tracking is dropped',
      'trashLocal', 'remote', { tracked: [HELD], index: [HELD] },
      { writes: [`trash:${HELD}`], setDir: [], deleteDir: [HELD], tracked: [] },
    ],
    [
      'trashLocal x remote, not on disk: calls nothing and drops tracking',
      'trashLocal', 'remote', { tracked: [HELD] },
      { writes: [], setDir: [], deleteDir: [HELD], tracked: [] },
    ],
    [
      'trashLocal x local, on disk: creates it on the server and starts tracking',
      'trashLocal', 'local', { tracked: [HELD], disk: [HELD] },
      { writes: [`createDirectory:${HELD}`], setDir: [HELD], deleteDir: [], tracked: [HELD] },
    ],
    [
      'trashLocal x local, not on disk: creates it on the server and starts tracking',
      'trashLocal', 'local', { tracked: [HELD] },
      { writes: [`createDirectory:${HELD}`], setDir: [HELD], deleteDir: [], tracked: [HELD] },
    ],
  ];

  it.each(branches)('[SPEC:MDV-12] %s', async (_label, category, choice, world, expected) => {
    const env = build(world);
    await expect(env.reconciler.resolveSkippedDir(env.client, HELD, category, choice)).resolves.toBeUndefined();

    expect(writes(env.calls)).toEqual(expected.writes);
    expect(env.calls.setDir).toEqual(expected.setDir);
    expect(env.calls.deleteDir).toEqual(expected.deleteDir);
    expect(env.tracked()).toEqual(expected.tracked);
  });

  it('[SPEC:MDV-12] trashLocal x remote, the removal fails: resolveSkippedDir throws and tracking is kept', async () => {
    const env = build({ tracked: [HELD], disk: [HELD], removalThrows: [HELD] });

    await expect(env.reconciler.resolveSkippedDir(env.client, HELD, 'trashLocal', 'remote')).rejects.toThrow('EBUSY');
    expect(env.calls.deleteDir).toEqual([]);
    expect(env.tracked()).toEqual([HELD]);
    expect(env.world.disk).toEqual([HELD]);
  });

  const heldEntry = (held: { deleteRemote?: string[]; trashLocal?: string[] }) => ({
    path: BREAKER,
    message: 'Skipped dir deletions — exceeds safety limit',
    dirBreakerSkipped: { deleteRemote: held.deleteRemote ?? [], trashLocal: held.trashLocal ?? [] },
  });

  it('[SPEC:MDV-12] resolving all to "remote": a folder that cannot be removed counts as failed, stays held and stays tracked; a retry succeeds', async () => {
    const ok = '.archive/ok';
    const stuck = '.archive/stuck';
    const absent = '.archive/absent';
    const env = build({ tracked: [ok, stuck, absent], disk: [ok, stuck], removalThrows: [stuck] });
    const s = summary();
    s.errors.push(heldEntry({ trashLocal: [ok, stuck, absent] }));

    const result = await env.reconciler.resolveAllSkippedDirs(env.client, s, 'remote');

    expect(result).toEqual({ resolved: 2, failed: 1 });
    // The folder that is not on the disk needs no removal call; the stuck one was tried and failed.
    expect(writes(env.calls)).toEqual([`trashSystem:${ok}`, `trashSystem:${stuck}`]);
    expect(breakerEntry(s)?.dirBreakerSkipped).toEqual({ deleteRemote: [], trashLocal: [stuck] });
    expect(env.tracked()).toEqual([stuck]);

    env.world.removalThrows = [];
    const retry = await env.reconciler.resolveAllSkippedDirs(env.client, s, 'remote');

    expect(retry).toEqual({ resolved: 1, failed: 0 });
    expect(breakerEntry(s)).toBeUndefined();
    expect(env.tracked()).toEqual([]);
    expect(env.world.disk).toEqual([]);
  });

  it('[SPEC:MDV-12] resolving all to "remote" recreates held remote deletions locally and removes held local ones', async () => {
    const [a, b, c] = ['.archive/a', '.archive/b', '.archive/c'];
    const env = build({ tracked: [a, b, c], disk: [c] });
    const s = summary();
    s.errors.push(heldEntry({ deleteRemote: [a, b], trashLocal: [c] }));

    const result = await env.reconciler.resolveAllSkippedDirs(env.client, s, 'remote');

    expect(result).toEqual({ resolved: 3, failed: 0 });
    expect(writes(env.calls)).toEqual([`mkdir:${a}`, `mkdir:${b}`, `trashSystem:${c}`]);
    expect(breakerEntry(s)).toBeUndefined();
    expect(env.tracked()).toEqual([a, b]);
  });

  it('[SPEC:MDV-12] resolving all to "local" recreates held local deletions on the server and deletes held remote ones unless they are on the disk', async () => {
    const [a, b, c] = ['.archive/a', '.archive/b', '.archive/c'];
    const env = build({ tracked: [a, b, c], disk: [b, c] });
    const s = summary();
    s.errors.push(heldEntry({ deleteRemote: [a, b], trashLocal: [c] }));

    const result = await env.reconciler.resolveAllSkippedDirs(env.client, s, 'local');

    expect(result).toEqual({ resolved: 3, failed: 0 });
    expect(writes(env.calls)).toEqual([`createDirectory:${c}`, `deleteCollection:${a}`]);
    expect(breakerEntry(s)).toBeUndefined();
    expect(env.tracked()).toEqual([b, c]);
  });
});
