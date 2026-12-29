import { describe, it, expect, beforeEach, doubles } from '../../testkit';
import { SyncEngine } from '../../../src/sync/SyncEngine';
import { TFile, TFolder } from 'obsidian';
import type { DirectoryReconciler } from '../../../src/sync/directory/DirectoryReconciler';
import type { IWebDAVClient } from '../../../src/network/IWebDAVClient';
import type { SyncSessionSummary } from '../../../src/types';
import { Notice } from '../support/obsidian';

type Kind = 'folder' | 'file';

interface EngineOptions {
  resolved?: unknown;
  /** The disk, keyed by path. A path outside the vault index (a dot folder) is on the disk only. */
  disk?: Record<string, Kind>;
  /** What `vault.getConfig('trashOption')` returns; undefined = the setting was never changed. */
  trashOption?: unknown;
  trashRejects?: boolean;
  /** Every disk removal API (trashSystem, trashLocal, rmdir, remove) throws this before it touches the disk. */
  removalThrows?: Error;
  /** What successive `trashFile` calls resolve to; the last entry repeats. */
  trashResults?: unknown[];
  /** Tracked rows; `deleteFile` and `deleteDir` take them out. */
  tracked?: { files?: string[]; dirs?: string[] };
}

// Behavior contract tests for processRemoteDeletion (T1-T7) and for removing paths the vault index does not hold (LTR-4, LTR-5).
//
// The adapter is a stateful model of the disk, not canned answers: `stat` reads the same map the removal APIs
// delete from, so what the code decides from `stat` and what the disk looks like afterwards stay consistent.
function makeEngine(opts?: EngineOptions) {
  const disk = new Map<string, Kind>(Object.entries(opts?.disk ?? {}));
  const calls: string[] = [];
  const removeSubtree = (p: string): void => {
    for (const key of [...disk.keys()]) {
      if (key === p || key.startsWith(`${p}/`)) disk.delete(key);
    }
  };
  const failIfAsked = (): void => {
    if (opts?.removalThrows) throw opts.removalThrows;
  };

  const stat = doubles.fn(async (p: string) => {
    calls.push(`stat:${p}`);
    const type = disk.get(p);
    return type ? { type, size: 0, mtime: 0, ctime: 0 } : null;
  });
  // Part of the real adapter surface; the deletion path decides through `stat`.
  const exists = doubles.fn(async (p: string) => disk.has(p));
  const trashSystem = doubles.fn(async (p: string) => {
    calls.push(`trashSystem:${p}`);
    failIfAsked();
    removeSubtree(p);
    return true;
  });
  const trashLocal = doubles.fn(async (p: string) => {
    calls.push(`trashLocal:${p}`);
    failIfAsked();
    removeSubtree(p);
    return true;
  });
  const rmdir = doubles.fn(async (p: string, recursive: boolean) => {
    calls.push(`rmdir:${p}:${recursive}`);
    failIfAsked();
    removeSubtree(p);
  });
  const remove = doubles.fn(async (p: string) => {
    calls.push(`remove:${p}`);
    failIfAsked();
    removeSubtree(p);
  });
  // Every call that takes something off the disk, in order (stat is a query, not a removal).
  const removalCalls = (): string[] => calls.filter((c) => !c.startsWith('stat:'));

  const trashResults = [...(opts?.trashResults ?? [])];
  const trashFile = doubles.fn((_entry: unknown): Promise<unknown> => {
    if (opts?.trashRejects) return Promise.reject(new Error('boom'));
    return Promise.resolve(trashResults.length > 1 ? trashResults.shift() : trashResults[0]);
  });
  const trash = doubles.fn().mockResolvedValue(undefined);
  const getAbstractFileByPath = doubles.fn().mockReturnValue(opts?.resolved ?? null);
  const getConfig = doubles.fn((key: string) => (key === 'trashOption' ? opts?.trashOption : undefined));
  const trackedFiles = new Set(opts?.tracked?.files ?? []);
  const trackedDirs = new Set(opts?.tracked?.dirs ?? []);
  const deleteFile = doubles.fn((p: string) => { trackedFiles.delete(p); });
  const deleteDir = doubles.fn((p: string) => { trackedDirs.delete(p); });

  const app = {
    vault: {
      adapter: { stat, exists, trashSystem, trashLocal, rmdir, remove },
      getAbstractFileByPath,
      getConfig,
      trash,
      getAllFolders: () => (opts?.resolved instanceof TFolder ? [opts.resolved] : []),
    },
    fileManager: { trashFile },
  };
  const engine = new SyncEngine({
    app,
    // The scope guard in front of every deletion compares the path with the config folder; the `.obsidian/snippets`
    // path below is a config file that syncs.
    configDir: '.obsidian',
    settings: { syncConfigFolder: true, configSync: { others: true, bookmarks: false }, massDeleteLimit: -1 },
    // A trashed folder takes its contents with it, so the deletion sink enumerates the tracked subtree to forget it too.
    // A failed deletion invalidates the root ETag so the next sync rescans and retries.
    stateDB: {
      deleteFile, deleteDir, setRemoteRootEtag: doubles.fn(), setDir: doubles.fn(), requestSave: doubles.fn(),
      getAllFiles: () => [...trackedFiles].map((path) => ({ path })),
      getAllDirs: () => [...trackedDirs].map((path) => ({ path, remoteFileId: null })),
    },
    localAdapter: { ignore: doubles.fn() },
  } as never);
  const summary = { downloadedCount: 0 } as { downloadedCount: number };

  const run = (path: string) =>
    (engine as unknown as {
      processRemoteDeletion(p: string, s: unknown): Promise<void>;
    }).processRemoteDeletion(path, summary);

  // The deletion service's own result, which the engine wrapper above swallows.
  const runOutcome = (path: string) =>
    (engine as unknown as {
      deletion: {
        processRemoteDeletion(p: string, s: unknown): Promise<{ status: string; message?: string }>;
      };
    }).deletion.processRemoteDeletion(path, summary);

  // The other two routes to a local removal: directory sync, and resolving a breaker-held folder. The server
  // lists no folder and confirms the absence.
  const directories = (engine as unknown as { directories: DirectoryReconciler }).directories;
  const client = { remoteExists: async () => false } as unknown as IWebDAVClient;
  const syncDirectories = async () => {
    const session = { errorCount: 0, errors: [], deletedCount: 0 } as unknown as SyncSessionSummary;
    await directories.reconcileDirectories(client, session, new Set(), []);
    return session.errorCount;
  };
  const resolveHeldFolder = (path: string) => directories.resolveSkippedDir(client, path, 'trashLocal', 'remote');

  return {
    run, runOutcome, trashFile, trash, stat, trashSystem, trashLocal, rmdir, remove, removalCalls, disk,
    getAbstractFileByPath, deleteFile, deleteDir, summary, trackedFiles, trackedDirs, syncDirectories,
    resolveHeldFolder,
  };
}

describe('SyncEngine.processRemoteDeletion', () => {
  beforeEach(() => {
    Notice.instances.length = 0;
  });

  // T1: a normal note (TFile) is removed via trashFile, not vault.trash (invariant C1 / FR-001)
  it('T1: resolving a TFile calls fileManager.trashFile and never vault.trash', async () => {
    // At runtime moduleNameMapper resolves this to the mocked TFile (the type is the real obsidian one, so `as any` allows the constructor argument).
    const file = new (TFile as unknown as new (p: string) => TFile)('Notes/a.md');
    const { run, trashFile, trash, deleteFile, summary } = makeEngine({ resolved: file });

    await run('Notes/a.md');

    expect(trashFile).toHaveBeenCalledTimes(1);
    expect(trashFile).toHaveBeenCalledWith(file);
    expect(trash).not.toHaveBeenCalled();
    expect(deleteFile).toHaveBeenCalledWith('Notes/a.md');
    expect(summary.downloadedCount).toBe(1);
  });

  // T2: a folder (TFolder) is also removed via trashFile (FR-003)
  it('T2: resolving a TFolder calls fileManager.trashFile with the folder', async () => {
    const folder = new (TFolder as unknown as new (p: string) => TFolder)('Notes/sub');
    const { run, trashFile, remove, deleteFile } = makeEngine({ resolved: folder });

    await run('Notes/sub');

    expect(trashFile).toHaveBeenCalledWith(folder);
    expect(remove).not.toHaveBeenCalled();
    expect(deleteFile).toHaveBeenCalledWith('Notes/sub');
  });

  // T3: untracked (null) but present on disk -> removed through the "Deleted files" setting (system trash by default), never a raw adapter.remove (invariant C2 / FR-004)
  it('T3: an unresolved abstract file that is on disk is trashed via adapter.trashSystem by default, never adapter.remove', async () => {
    const { run, trashFile, trashSystem, remove, disk, deleteFile } = makeEngine({
      resolved: null,
      disk: { '.obsidian/snippets/x.css': 'file' },
    });

    await run('.obsidian/snippets/x.css');

    expect(trashFile).not.toHaveBeenCalled();
    expect(trashSystem).toHaveBeenCalledWith('.obsidian/snippets/x.css');
    expect(remove).not.toHaveBeenCalled();
    expect(disk.has('.obsidian/snippets/x.css')).toBe(false);
    expect(deleteFile).toHaveBeenCalledWith('.obsidian/snippets/x.css');
  });

  // T4: untracked (null) and absent (stat is null) -> delete nothing, but StateDB still converges (invariant C4 / FR-005)
  it('T4: an already-missing path calls no delete API and only StateDB.deleteFile', async () => {
    const { run, stat, trashFile, removalCalls, deleteFile } = makeEngine({ resolved: null, disk: {} });

    await run('gone.md');

    expect(stat).toHaveBeenCalledWith('gone.md');
    expect(trashFile).not.toHaveBeenCalled();
    // No trashSystem, trashLocal, remove or rmdir call of any kind.
    expect(removalCalls()).toEqual([]);
    expect(deleteFile).toHaveBeenCalledWith('gone.md');
  });

  // T6 (security): an untracked path containing traversal must reach neither stat nor any delete API (defense in depth)
  it('T6: an unresolved abstract file with a traversal path reaches neither adapter.stat nor any delete API', async () => {
    const { run, stat, trashFile, removalCalls, disk } = makeEngine({
      resolved: null,
      disk: { '../../etc/passwd': 'file' },
    });

    await run('../../etc/passwd');

    expect(stat).not.toHaveBeenCalled();
    expect(trashFile).not.toHaveBeenCalled();
    // No trashSystem, trashLocal, remove or rmdir call of any kind.
    expect(removalCalls()).toEqual([]);
    expect(disk.has('../../etc/passwd')).toBe(true);
  });

  // T5: a delete failure does not propagate and does not call StateDB.deleteFile (invariant C3 / FR-006)
  // Issue #32 mechanism check. A remote rename is NOT applied as a rename: the engine keeps a
  // per-file `remoteFileId` (which survives a rename on Nextcloud) but has no rename-detection step
  // and calls neither `fileManager.renameFile` nor `vault.rename` anywhere for user files. The old
  // path therefore arrives here as a plain remote deletion and is trashed — including when the user
  // has that very note open, since this sink has no open-leaf awareness at all. Trashing the open
  // file is what makes Obsidian fall back to the previous note in that tab's history ("navigates
  // Back"). Asserting the CURRENT behaviour so any future rename handling has to update this test.
  it('T7: a remote deletion is trashed with no open-leaf awareness, which is what evicts an open note (issue #32)', async () => {
    const file = new (TFile as unknown as new (p: string) => TFile)('Notes/open-and-renamed-elsewhere.md');
    const { run, trashFile, remove, deleteFile } = makeEngine({ resolved: file });

    await run('Notes/open-and-renamed-elsewhere.md');

    expect(trashFile).toHaveBeenCalledWith(file);
    expect(remove).not.toHaveBeenCalled();
    expect(deleteFile).toHaveBeenCalledWith('Notes/open-and-renamed-elsewhere.md');
  });

  it('T5: when trashFile fails, the error is not propagated and deleteFile is not called (leaving room for retry)', async () => {
    const file = new (TFile as unknown as new (p: string) => TFile)('Notes/b.md');
    const { run, deleteFile } = makeEngine({ resolved: file, trashRejects: true });

    await expect(run('Notes/b.md')).resolves.toBeUndefined();
    expect(deleteFile).not.toHaveBeenCalled();
  });

  // [SPEC:LTR-5] A path the server deleted that the vault index does not hold (a config-folder file, a root dot
  // file, a root dot folder) is removed the way the "Deleted files" setting says: trashSystem (system, or the
  // setting never changed), trashLocal (local), and for 'none' the permanent remove (file) or rmdir (folder,
  // recursive). adapter.remove is never the answer for system or local.
  it.each<[string, Kind, unknown, string]>([
    // [path, what is on disk, getConfig('trashOption'), the one call that takes it off the disk]
    ['.obsidian/snippets/x.css', 'file', undefined, 'trashSystem:.obsidian/snippets/x.css'],
    ['.obsidian/snippets/x.css', 'file', 'system', 'trashSystem:.obsidian/snippets/x.css'],
    ['.obsidian/snippets/x.css', 'file', 'local', 'trashLocal:.obsidian/snippets/x.css'],
    ['.obsidian/snippets/x.css', 'file', 'none', 'remove:.obsidian/snippets/x.css'],
    ['.archive/f.md', 'file', undefined, 'trashSystem:.archive/f.md'],
    ['.archive/f.md', 'file', 'system', 'trashSystem:.archive/f.md'],
    ['.archive/f.md', 'file', 'local', 'trashLocal:.archive/f.md'],
    ['.archive/f.md', 'file', 'none', 'remove:.archive/f.md'],
    ['.archive/gone', 'folder', undefined, 'trashSystem:.archive/gone'],
    ['.archive/gone', 'folder', 'system', 'trashSystem:.archive/gone'],
    ['.archive/gone', 'folder', 'local', 'trashLocal:.archive/gone'],
    ['.archive/gone', 'folder', 'none', 'rmdir:.archive/gone:true'],
  ])(
    '[SPEC:LTR-5] %s (%s) with Deleted files = %s is removed by exactly one call: %s',
    async (path, kind, option, expectedCall) => {
      const { run, trashFile, remove, removalCalls, disk, deleteFile, summary } = makeEngine({
        resolved: null,
        disk: { [path]: kind },
        trashOption: option,
      });

      await run(path);

      expect(removalCalls()).toEqual([expectedCall]);
      // adapter.remove is the permanent delete: only the 'none' file row may reach it.
      expect(remove).toHaveBeenCalledTimes(expectedCall.startsWith('remove:') ? 1 : 0);
      expect(trashFile).not.toHaveBeenCalled();
      expect(disk.has(path)).toBe(false);
      expect(deleteFile).toHaveBeenCalledWith(path);
      expect(summary.downloadedCount).toBe(1);
      expect(Notice.instances).toHaveLength(0);
    },
  );

  // [SPEC:LTR-4] A removal API that throws is a failed deletion, not a swallowed one: the service reports
  // { status: 'failed' }, the path stays tracked (so the next sync retries) and the user gets a Notice.
  it.each<[string, Kind, unknown]>([
    ['.obsidian/snippets/x.css', 'file', 'system'],
    ['.obsidian/snippets/x.css', 'file', 'local'],
    ['.obsidian/snippets/x.css', 'file', 'none'],
    ['.archive/gone', 'folder', 'system'],
    ['.archive/gone', 'folder', 'local'],
    ['.archive/gone', 'folder', 'none'],
  ])(
    '[SPEC:LTR-4] %s (%s) with Deleted files = %s: a throwing removal API fails the deletion, keeps tracking and raises a Notice',
    async (path, kind, option) => {
      const { runOutcome, deleteFile, deleteDir, disk, summary } = makeEngine({
        resolved: null,
        disk: { [path]: kind },
        trashOption: option,
        removalThrows: new Error('disk is busy'),
      });

      const outcome = await runOutcome(path);

      expect(outcome).toMatchObject({ status: 'failed', message: 'disk is busy' });
      // Tracking is kept: nothing was forgotten and nothing is counted as deleted.
      expect(deleteFile).not.toHaveBeenCalled();
      expect(deleteDir).not.toHaveBeenCalled();
      expect(summary.downloadedCount).toBe(0);
      expect(disk.get(path)).toBe(kind);
      expect(Notice.instances).toHaveLength(1);
      expect(Notice.instances[0].message).toContain(path);
      expect(Notice.instances[0].message).toContain('disk is busy');
    },
  );

  // [SPEC:LTR-6] `trashFile` resolving to false means nothing was moved: the deletion fails, tracking stays and the
  // next sync tries again. Versions before 1.15.1 resolve to nothing, so only false counts.
  const trashTargets: [Kind, string, { files?: string[]; dirs?: string[] }][] = [
    ['file', 'Notes/b.md', { files: ['Notes/b.md'] }],
    ['folder', 'Notes/sub', { files: ['Notes/sub/a.md'], dirs: ['Notes/sub/deep'] }],
  ];
  const entryFor = (kind: Kind, path: string): unknown =>
    new ((kind === 'file' ? TFile : TFolder) as unknown as new (p: string) => unknown)(path);

  it.each(trashTargets)(
    '[SPEC:LTR-6] %s: a false result from trashFile fails the deletion and the next sync retries until it succeeds',
    async (kind, path, tracked) => {
      const entry = entryFor(kind, path);
      const { runOutcome, trashFile, deleteFile, deleteDir, trackedFiles, trackedDirs, summary } = makeEngine({
        resolved: entry,
        tracked,
        trashResults: [false, true],
      });

      expect(await runOutcome(path)).toMatchObject({ status: 'failed' });
      expect(deleteFile).not.toHaveBeenCalled();
      expect(deleteDir).not.toHaveBeenCalled();
      expect(summary.downloadedCount).toBe(0);
      expect(Notice.instances).toHaveLength(1);

      expect(await runOutcome(path)).not.toMatchObject({ status: 'failed' });
      expect(trashFile).toHaveBeenCalledTimes(2);
      expect(trashFile).toHaveBeenLastCalledWith(entry);
      expect(deleteFile).toHaveBeenCalledWith(path);
      expect([...trackedFiles, ...trackedDirs]).toEqual([]);
      expect(summary.downloadedCount).toBe(1);
    },
  );

  it.each(trashTargets.flatMap(([kind, path, tracked]) =>
    [undefined, true].map((result) => [kind, result, path, tracked] as const)))(
    '[SPEC:LTR-6] %s: trashFile resolving to %s is a successful deletion',
    async (kind, result, path, tracked) => {
      const { runOutcome, deleteFile, trackedFiles, trackedDirs, summary } = makeEngine({
        resolved: entryFor(kind, path),
        tracked,
        trashResults: [result],
      });

      expect(await runOutcome(path)).not.toMatchObject({ status: 'failed' });
      expect(deleteFile).toHaveBeenCalledWith(path);
      expect([...trackedFiles, ...trackedDirs]).toEqual([]);
      expect(summary.downloadedCount).toBe(1);
      expect(Notice.instances).toHaveLength(0);
    },
  );

  const folderRows = { files: ['F/a.md'], dirs: ['F'] };

  it('[SPEC:LTR-6] directory sync keeps the tracking of a folder trashFile refused and retries it', async () => {
    const { syncDirectories, trashFile, deleteFile, deleteDir, trackedFiles, trackedDirs } = makeEngine({
      resolved: entryFor('folder', 'F'),
      tracked: folderRows,
      trashResults: [false, true],
    });

    expect(await syncDirectories()).toBe(1);
    expect(deleteFile).not.toHaveBeenCalled();
    expect(deleteDir).not.toHaveBeenCalled();

    expect(await syncDirectories()).toBe(0);
    expect(trashFile).toHaveBeenCalledTimes(2);
    expect([...trackedFiles, ...trackedDirs]).toEqual([]);
  });

  it.each([undefined, true])(
    '[SPEC:LTR-6] directory sync forgets a folder when trashFile resolves to %s',
    async (result) => {
      const { syncDirectories, trashFile, trackedFiles, trackedDirs } = makeEngine({
        resolved: entryFor('folder', 'F'),
        tracked: folderRows,
        trashResults: [result],
      });

      expect(await syncDirectories()).toBe(0);
      expect(trashFile).toHaveBeenCalledTimes(1);
      expect([...trackedFiles, ...trackedDirs]).toEqual([]);
    },
  );

  it('[SPEC:LTR-6] resolving a held folder rejects on a false result and keeps its tracking for a retry', async () => {
    const { resolveHeldFolder, trashFile, deleteFile, deleteDir, trackedFiles, trackedDirs } = makeEngine({
      resolved: entryFor('folder', 'F'),
      tracked: folderRows,
      trashResults: [false, true],
    });

    await expect(resolveHeldFolder('F')).rejects.toThrow();
    expect(deleteFile).not.toHaveBeenCalled();
    expect(deleteDir).not.toHaveBeenCalled();

    await resolveHeldFolder('F');
    expect(trashFile).toHaveBeenCalledTimes(2);
    expect([...trackedFiles, ...trackedDirs]).toEqual([]);
  });
});
