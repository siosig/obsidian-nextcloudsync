// [SPEC:EXCL-ALIAS-5] The places that change the local disk for the server other than a content write: the single local
// removal, the folder creation of the directory reconciliation, and the shared folder-creation entry. Each runs over a
// disk that resolves an unmodelled spelling to a protected entry, with the scope predicate answering "in scope" (it does
// not know the spelling), so only the last check can stop the change (docs/spec.md §9.3a).
import { App } from 'obsidian';
import { describe, it, expect, doubles } from '../../testkit';
import { removeLocalPath, LocalRemovalDeps } from '../../../src/sync/deletion/localRemoval';
import { DirectoryReconciler, DirectoryDeps } from '../../../src/sync/directory/DirectoryReconciler';
import { SyncJournal } from '../../../src/sync/session/SyncJournal';
import { TransferService } from '../../../src/sync/transfer/TransferService';
import { mkdirGuarded, ProtectedPathError } from '../../../src/data/ProtectedPathGuard';
import { isUnderHardExcludedFolder } from '../../../src/util/excludedFolders';
import { SyncSessionSummary, DirState, RemoteDirInfo } from '../../../src/types';
import { IWebDAVClient } from '../../../src/network/IWebDAVClient';
import { makeAliasingDisk, SOFT_HYPHEN, AliasingDisk } from '../support/aliasingDisk';

const CONFIG_DIR = '.obsidian';
const UNMODELLED_GIT = `.git${SOFT_HYPHEN}`;

function vaultDisk(): AliasingDisk {
  const disk = makeAliasingDisk();
  for (const folder of ['.git', '.git/hooks', '.obsidian', '.obsidian/plugins', 'Notes']) disk.addFolder(folder);
  disk.addFile('.git/hooks/pre-commit', 'hook');
  disk.addFile('Notes/a.md', 'a');
  return disk;
}

const vaultOver = (disk: AliasingDisk) => ({
  configDir: CONFIG_DIR,
  adapter: disk.adapter,
  getAllFolders: () => [],
  getAbstractFileByPath: () => null,
  getConfig: (key: string) => (key === 'trashOption' ? 'system' : undefined),
});

describe('[SPEC:EXCL-ALIAS-5] removeLocalPath asks the guard before it removes anything', () => {
  function setup() {
    const disk = vaultDisk();
    const log = doubles.fn();
    const deps = {
      app: { vault: vaultOver(disk), fileManager: { trashFile: doubles.fn() } },
      stateDB: { getAllFiles: () => [], getAllDirs: () => [] },
      markOwnEvent: doubles.fn(),
      logger: { log },
    } as unknown as LocalRemovalDeps;
    return { disk, deps, log };
  }

  it.each([
    ['an unmodelled spelling of .git', `${UNMODELLED_GIT}/hooks`, 'folder'],
    ['an unmodelled spelling of .git, one file', `${UNMODELLED_GIT}/hooks/pre-commit`, 'any'],
    ['a modelled spelling of the config folder', '.Obsidian/plugins', 'folder'],
  ] as const)('%s is skipped like an unsafe path: nothing is removed and the caller drops its tracking', async (_label, path, target) => {
    const { disk, deps, log } = setup();
    const before = JSON.stringify([...disk.nodes]);

    await expect(removeLocalPath(deps, path, target)).resolves.toBe('absent');

    expect(disk.mutations).toEqual([]);
    expect(JSON.stringify([...disk.nodes])).toBe(before);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(path));
  });

  it('removes an ordinary path as before', async () => {
    const { disk, deps } = setup();
    await expect(removeLocalPath(deps, 'Notes/a.md', 'any')).resolves.toBe('removed');
    expect(disk.nodes.has('Notes/a.md')).toBe(false);
  });

  it('removes a path whose first segment differs from a listed folder only by case (the disk resolves it there)', async () => {
    const { disk, deps } = setup();
    await expect(removeLocalPath(deps, 'notes/a.md', 'any')).resolves.toBe('removed');
    expect(disk.nodes.has('Notes/a.md')).toBe(false);
  });

  it('a failing existence check is not an "absent" path: it throws and the tracking is kept for the next sync', async () => {
    const { disk, deps } = setup();
    doubles.spyOn(disk.adapter, 'exists').mockRejectedValue(new Error('exists boom'));
    await expect(removeLocalPath(deps, 'Fresh/a.md', 'any')).rejects.toThrow('exists boom');
  });
});

describe('[SPEC:EXCL-ALIAS-5] mkdirGuarded creates a folder only after the guard approves the path', () => {
  it('creates a new top-level folder and a folder below a listed one', async () => {
    const disk = vaultDisk();
    await mkdirGuarded(vaultOver(disk), 'Fresh/deep');
    await mkdirGuarded(vaultOver(disk), 'Notes/sub');
    expect(disk.mutations).toEqual(['mkdir:Fresh/deep', 'mkdir:Notes/sub']);
  });

  it('refuses a path the disk resolves into a protected folder and leaves the disk alone', async () => {
    const disk = vaultDisk();
    await expect(mkdirGuarded(vaultOver(disk), `${UNMODELLED_GIT}/hooks/sub`)).rejects.toBeInstanceOf(ProtectedPathError);
    await expect(mkdirGuarded(vaultOver(disk), '.Obsidian/plugins/p')).rejects.toBeInstanceOf(ProtectedPathError);
    expect(disk.mutations).toEqual([]);
  });
});

describe('[SPEC:EXCL-ALIAS-5] the directory reconciliation converges when the server holds a folder under an unmodelled spelling', () => {
  const summary = (): SyncSessionSummary => ({
    startedAt: 0, completedAt: null, uploadedCount: 0, downloadedCount: 0, deletedCount: 0,
    mergedCount: 0, conflictedCount: 0, errorCount: 0, retriedFiles: [], pluginsNeedingRestart: [], errors: [],
    oversizeSkippedPaths: new Set(), ceilingSkippedPaths: new Set(), quarantinedPaths: new Set(),
  });
  const dirInfo = (path: string): RemoteDirInfo => ({ path, fileId: `did-${path}`, etag: null, lastModified: 1 });

  function setup(serverDirs: string[]) {
    const disk = vaultDisk();
    let remote = serverDirs;
    const remoteWrites: string[] = [];
    const client = {
      getDirectories: async () => remote.map(dirInfo),
      createDirectory: async (p: string) => { remoteWrites.push(`mkcol:${p}`); },
      deleteCollection: async (p: string) => { remoteWrites.push(`delete:${p}`); },
      isRemoteDirEmpty: async () => true,
      remoteExists: async (p: string) => remote.includes(p),
    } as unknown as IWebDAVClient;
    const tracked = new Map<string, DirState>();
    const deps: DirectoryDeps = {
      app: { vault: vaultOver(disk), fileManager: { trashFile: doubles.fn() } } as unknown as App,
      stateDB: {
        getAllDirs: () => [...tracked.values()],
        setDir: (d: DirState) => { tracked.set(d.path, d); },
        deleteDir: (p: string) => { tracked.delete(p); },
        requestSave: () => undefined,
        getAllFiles: () => [],
        deleteFile: () => undefined,
      } as unknown as DirectoryDeps['stateDB'],
      journal: new SyncJournal({}),
      transfer: { acquireLock: async () => null, releaseLock: async () => undefined } as unknown as TransferService,
      mergeBase: { drop: () => undefined },
      dropCleanSnapshot: () => undefined,
      markOwnEvent: () => undefined,
      // The real rule for the exact spellings of the protected folders; it does not know this spelling, so the folders
      // reach the sink.
      isSystemExcluded: (p: string) => isUnderHardExcludedFolder(p) || p === CONFIG_DIR || p.startsWith(`${CONFIG_DIR}/`),
      massDeleteLimit: () => -1,
      isCancelled: () => false,
      logger: { log: async () => undefined },
    };
    const reconciler = new DirectoryReconciler(deps);
    // The disk walk reports the exact spelling of every folder, never the alias.
    const walked = (): Set<string> => new Set([...disk.nodes].filter(([, kind]) => kind === 'folder').map(([p]) => p));
    return {
      disk, tracked, remoteWrites,
      removeFromServer: (path: string) => { remote = remote.filter((d) => d !== path && !d.startsWith(`${path}/`)); },
      round: async () => {
        const s = summary();
        await reconciler.reconcileDirectories(client, s, walked());
        return s;
      },
    };
  }

  const ALIAS_DIRS = [UNMODELLED_GIT, `${UNMODELLED_GIT}/hooks`, `${UNMODELLED_GIT}/hooks/sub`];

  it('refuses every folder in every round, changes nothing on either side, then is clean once the server drops it', async () => {
    const world = setup(['Notes', ...ALIAS_DIRS]);
    const before = JSON.stringify([...world.disk.nodes]);

    for (let round = 0; round < 3; round++) {
      const s = await world.round();
      expect(s.errors.map((e) => e.path)).toEqual(ALIAS_DIRS);
      expect(s.errors.every((e) => e.message.includes('Refusing to change'))).toBe(true);
      expect(world.disk.mutations).toEqual([]);
      expect(JSON.stringify([...world.disk.nodes])).toBe(before);
      expect(world.remoteWrites).toEqual([]);
      expect([...world.tracked.keys()].filter((p) => p.startsWith('.git'))).toEqual([]);
    }

    world.removeFromServer(UNMODELLED_GIT);
    const clean = await world.round();
    expect(clean.errors).toEqual([]);
    expect(clean.errorCount).toBe(0);
    expect(world.disk.mutations).toEqual([]);
    expect(world.remoteWrites).toEqual([]);
  });

  it('creates the ordinary folders of the same listing in the same round', async () => {
    const world = setup(['Notes', 'Fresh', 'Fresh/deep', ...ALIAS_DIRS]);
    const s = await world.round();
    expect(s.errors.map((e) => e.path)).toEqual(ALIAS_DIRS);
    expect(world.disk.mutations).toEqual(['mkdir:Fresh', 'mkdir:Fresh/deep']);
    expect([...world.tracked.keys()].sort()).toEqual(['Fresh', 'Fresh/deep', 'Notes']);
  });
});
