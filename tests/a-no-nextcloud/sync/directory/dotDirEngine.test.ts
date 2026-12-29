// [SPEC:LDE-2][SPEC:LDE-14] Folders that Obsidian keeps out of its vault index, run through the whole engine
// (docs/spec.md §8a.1). A path with a dot-prefixed segment never appears in the vault index, so only a disk walk
// sees it; a sync that trusted the index alone would read every such folder as "deleted locally" and delete it
// from the server. The doubles below model that rule over a disk map and an in-memory server, and every test
// drives the real engine with `syncManual({ manual: true })`.
import { DataAdapter } from 'obsidian';
// The mock classes take a path argument, which the real typings do not; the test setup maps 'obsidian' to the same module.
import { describe, it, expect, doubles } from '../../../testkit';
import { TFile, TFolder } from '../../support/obsidian';
import { SyncEngine } from '../../../../src/sync/SyncEngine';
import { StateDB } from '../../../../src/data/StateDB';
import { DEFAULT_SETTINGS, DavSyncSettings, RemoteFileInfo, RemoteDirInfo, SyncChanges, SyncSessionSummary } from '../../../../src/types';
import { massDeleteLimit } from '../../../../src/util/limits';
import { sha256 } from '../../../../src/util/hash';
import { computeSyncScopeFingerprint } from '../../../../src/sync/plugins/scopeFingerprint';

const PLUGIN_DIR = '.obsidian/plugins/obsidian-nextcloudsync';
const MTIME = 1_000;
const ROOT = 'ROOT-1';
const BREAKER_PATH = '(dir mass-delete breaker)';
// More folders of one kind than the directory mass-delete breaker tolerates for a vault of this size.
const FOLDER_COUNT = 447;

const enc = new TextEncoder();
const dec = new TextDecoder();
const toBuf = (text: string): ArrayBuffer => enc.encode(text).buffer as ArrayBuffer;

const parentOf = (path: string): string => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

// 'a/b/c' -> ['a', 'a/b', 'a/b/c']
function withAncestors(path: string): string[] {
  const parts = path.split('/');
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
}

// Obsidian keeps every path that has a dot-prefixed segment out of its vault index.
const isIndexed = (path: string): boolean => !path.split('/').some((segment) => segment.startsWith('.'));

// '.archive' plus '.archive/n0' ... '.archive/n<count-1>'.
function archiveTree(count: number): string[] {
  return ['.archive', ...Array.from({ length: count }, (_, i) => `.archive/n${i}`)];
}

// The same folders on disk, on the server and in State: the converged vault the bug turns into a mass deletion.
const bothSides = (dirs: string[]): Setup => ({ localDirs: dirs, remoteDirs: dirs, trackedDirs: dirs });

// The state file's own storage, separate from the vault disk below.
function makeStateAdapter(): DataAdapter {
  const store: Record<string, string> = {};
  return {
    read: doubles.fn(async (p: string) => store[p] ?? ''),
    write: doubles.fn(async (p: string, d: string) => { store[p] = d; }),
    readBinary: doubles.fn(), writeBinary: doubles.fn(),
    exists: doubles.fn(async (p: string) => p in store),
    remove: doubles.fn(async (p: string) => { delete store[p]; }),
    rename: doubles.fn(async (from: string, to: string) => { store[to] = store[from]; delete store[from]; }),
    stat: doubles.fn(), list: doubles.fn(),
  } as unknown as DataAdapter;
}

async function makeStateDB(): Promise<StateDB> {
  const db = new StateDB(makeStateAdapter(), PLUGIN_DIR, 'dev-1');
  await db.load();
  return db;
}

// The vault disk: every path is a folder or a file. Listings return full paths, like Obsidian's adapter.
function makeDisk() {
  const nodes = new Map<string, 'folder' | 'file'>();
  const contents = new Map<string, string>();
  // Every path a sync removed from the disk (trash or delete), in call order.
  const removed: string[] = [];
  const sizeOf = (path: string): number => enc.encode(contents.get(path) ?? '').length;
  const addFolder = (path: string): void => {
    for (const folder of withAncestors(path)) nodes.set(folder, 'folder');
  };
  const addFile = (path: string, content: string): void => {
    if (parentOf(path)) addFolder(parentOf(path));
    nodes.set(path, 'file');
    contents.set(path, content);
  };
  const removeNode = (path: string): void => {
    for (const key of [...nodes.keys()]) {
      if (key === path || key.startsWith(`${path}/`)) {
        nodes.delete(key);
        contents.delete(key);
      }
    }
    removed.push(path);
  };
  const list = (dir: string): { files: string[]; folders: string[] } => {
    const parent = dir === '/' ? '' : dir;
    if (parent !== '' && nodes.get(parent) !== 'folder') throw new Error(`ENOENT: no such directory '${dir}'`);
    const children = [...nodes.keys()].filter((p) => parentOf(p) === parent);
    return {
      files: children.filter((p) => nodes.get(p) === 'file'),
      folders: children.filter((p) => nodes.get(p) === 'folder'),
    };
  };
  const folders = (): string[] => [...nodes].filter(([, kind]) => kind === 'folder').map(([p]) => p).sort();
  return { nodes, contents, removed, sizeOf, addFolder, addFile, removeNode, list, folders };
}

// The server: collections and files. Calls that change it go through the client double in build().
function makeRemote() {
  const folders = new Set<string>();
  const files = new Map<string, string>();
  const addFolder = (path: string): void => {
    for (const folder of withAncestors(path)) folders.add(folder);
  };
  const addFile = (path: string, content: string): void => {
    if (parentOf(path)) addFolder(parentOf(path));
    files.set(path, content);
  };
  const removeCollection = (path: string): void => {
    for (const folder of [...folders]) if (folder === path || folder.startsWith(`${path}/`)) folders.delete(folder);
    for (const file of [...files.keys()]) if (file.startsWith(`${path}/`)) files.delete(file);
  };
  const isEmpty = (path: string): boolean =>
    ![...folders].some((f) => f.startsWith(`${path}/`)) && ![...files.keys()].some((f) => f.startsWith(`${path}/`));
  return { folders, files, addFolder, addFile, removeCollection, isEmpty };
}

// A note placed on the disk, on the server and in State independently; every flag defaults to false.
interface FileSpec {
  path: string;
  content: string;
  onDisk?: boolean;
  onServer?: boolean;
  tracked?: boolean;
}

interface Setup {
  // Folders to create on each side or to track in State; their ancestors come with them.
  localDirs?: string[];
  remoteDirs?: string[];
  trackedDirs?: string[];
  files?: FileSpec[];
  settings?: Partial<DavSyncSettings>;
  // An existing server double to sync against, so two devices (each with its own disk and State) share one server.
  sharedRemote?: ReturnType<typeof makeRemote>;
}

// A converged one-note vault (`a.md` on disk, on the server and in State, so the engine takes the incremental
// path with a full scan) on a Nextcloud double whose root ETag never changes. Tests add folders and files to
// `disk`, `remote` and `db` before the first sync.
async function build(init: Setup = {}) {
  const disk = makeDisk();
  const remote = init.sharedRemote ?? makeRemote();
  const hash = await sha256(toBuf('alpha'));
  disk.addFile('a.md', 'alpha');
  remote.addFile('a.md', 'alpha');
  for (const dir of init.localDirs ?? []) disk.addFolder(dir);
  for (const dir of init.remoteDirs ?? []) remote.addFolder(dir);
  for (const f of init.files ?? []) {
    if (f.onDisk) disk.addFile(f.path, f.content);
    if (f.onServer) remote.addFile(f.path, f.content);
  }

  const db = await makeStateDB();
  db.setFile({
    path: 'a.md', localHash: hash, remoteId: hash, idType: 'sha256', size: 5, mtime: MTIME,
    remoteFileId: 'fid-a.md', isConflicted: false, localMtime: MTIME, localSize: 5, remoteMtime: MTIME,
  });
  for (const dir of new Set((init.trackedDirs ?? []).flatMap(withAncestors))) {
    db.setDir({ path: dir, remoteFileId: `did-${dir}` });
  }
  for (const f of (init.files ?? []).filter((spec) => spec.tracked)) {
    const fileHash = await sha256(toBuf(f.content));
    const size = enc.encode(f.content).length;
    db.setFile({
      path: f.path, localHash: fileHash, remoteId: fileHash, idType: 'sha256', size, mtime: MTIME,
      remoteFileId: `fid-${f.path}`, isConflicted: false, localMtime: MTIME, localSize: size, remoteMtime: MTIME,
    });
  }

  // Obsidian's DataAdapter over the disk: it answers for every path, indexed or not.
  const adapter = {
    stat: doubles.fn(async (p: string) => {
      const kind = disk.nodes.get(p);
      return kind ? { type: kind, ctime: MTIME, mtime: MTIME, size: kind === 'file' ? disk.sizeOf(p) : 0 } : null;
    }),
    list: doubles.fn(async (p: string) => disk.list(p)),
    exists: doubles.fn(async (p: string) => disk.nodes.has(p)),
    mkdir: doubles.fn(async (p: string) => { disk.addFolder(p); }),
    read: doubles.fn(async (p: string) => disk.contents.get(p) ?? ''),
    readBinary: doubles.fn(async (p: string) => toBuf(disk.contents.get(p) ?? '')),
    write: doubles.fn(async (p: string, data: string) => { disk.addFile(p, data); }),
    writeBinary: doubles.fn(async (p: string, data: ArrayBuffer) => { disk.addFile(p, dec.decode(data)); }),
    remove: doubles.fn(async (p: string) => { disk.removeNode(p); }),
    rmdir: doubles.fn(async (p: string) => { disk.removeNode(p); }),
    trashSystem: doubles.fn(async (p: string) => { disk.removeNode(p); return true; }),
    trashLocal: doubles.fn(async (p: string) => { disk.removeNode(p); }),
  };
  // The plugin's LocalAdapter over the same disk; its vault listing comes from the index, which skips dot paths.
  const localAdapter = {
    listVaultFiles: doubles.fn(() => [...disk.nodes]
      .filter(([p, kind]) => kind === 'file' && isIndexed(p))
      .map(([p]) => ({ path: p, size: disk.sizeOf(p), mtime: MTIME }))),
    list: doubles.fn(async (p: string) => disk.list(p)),
    stat: doubles.fn(async (p: string) => (disk.nodes.has(p) ? { size: disk.sizeOf(p), mtime: MTIME } : null)),
    exists: doubles.fn(async (p: string) => disk.nodes.has(p)),
    read: doubles.fn(async (p: string) => disk.contents.get(p) ?? ''),
    readBinary: doubles.fn(async (p: string) => toBuf(disk.contents.get(p) ?? '')),
    atomicWrite: doubles.fn(async (p: string, content: string) => { disk.addFile(p, content); }),
    atomicWriteBinary: doubles.fn(async (p: string, data: ArrayBuffer) => { disk.addFile(p, dec.decode(data)); }),
    writeBinary: doubles.fn(async (p: string, data: ArrayBuffer) => { disk.addFile(p, dec.decode(data)); }),
    remove: doubles.fn(async (p: string) => { disk.removeNode(p); }),
    // Registers a path whose vault event the plugin itself causes, so the watcher does not push it back.
    ignore: doubles.fn(),
  };

  // Paths the server holds but a listing leaves out, like a partial listing (issue #46): a Depth 0 request still finds them.
  const omitFromListing = new Set<string>();
  const remoteInfo = async (path: string, content: string): Promise<RemoteFileInfo> => ({
    path, fileId: `fid-${path}`, checksum: await sha256(toBuf(content)), etag: null,
    size: enc.encode(content).length, lastModified: MTIME,
  });
  const client = {
    getRootEtag: doubles.fn(async () => ROOT),
    getFiles: doubles.fn(async (): Promise<RemoteFileInfo[]> => Promise.all([...remote.files]
      .filter(([path]) => !omitFromListing.has(path))
      .map(([path, content]) => remoteInfo(path, content)))),
    getSyncToken: doubles.fn(async (): Promise<string | null> => null),
    // The change-token path: the server reports no change unless a test says otherwise.
    getChanges: doubles.fn(async (): Promise<SyncChanges> => ({ modified: [], deleted: [], newSyncToken: 'tok-next' })),
    getDirectories: doubles.fn(async (): Promise<RemoteDirInfo[]> => [...remote.folders].map((path) => ({
      path, fileId: `did-${path}`, etag: null, lastModified: MTIME,
    }))),
    remoteExists: doubles.fn(async (p: string) => remote.folders.has(p) || remote.files.has(p)),
    // A Depth 0 request answers from the server's own state, so a file the server holds is found even when a listing omits it.
    statFile: doubles.fn(async (p: string): Promise<RemoteFileInfo | null> => {
      const content = remote.files.get(p);
      return content === undefined ? null : remoteInfo(p, content);
    }),
    downloadFile: doubles.fn(async (p: string) => toBuf(remote.files.get(p) ?? '')),
    uploadFile: doubles.fn(async () => undefined),
    deleteFile: doubles.fn(async (p: string): Promise<void> => { remote.files.delete(p); }),
    moveFile: doubles.fn(async () => undefined),
    createDirectory: doubles.fn(async (p: string): Promise<void> => { remote.addFolder(p); }),
    deleteCollection: doubles.fn(async (p: string): Promise<void> => { remote.removeCollection(p); }),
    isRemoteDirEmpty: doubles.fn(async (p: string) => remote.isEmpty(p)),
    recalcChecksum: doubles.fn(async (): Promise<string | null> => null),
  };

  const settings: DavSyncSettings = { ...DEFAULT_SETTINGS, syncOnWifiOnly: false, ...(init.settings ?? {}) };
  // Obsidian's vault index: no path with a dot-prefixed segment is ever returned.
  const app = {
    vault: {
      adapter,
      getAbstractFileByPath: (p: string): TFile | TFolder | null => {
        const kind = disk.nodes.get(p);
        if (!kind || !isIndexed(p)) return null;
        return kind === 'folder' ? new TFolder(p) : new TFile(p, { size: disk.sizeOf(p), mtime: MTIME });
      },
      getAllFolders: (includeRoot = false): TFolder[] => [
        ...(includeRoot ? [new TFolder('/')] : []),
        ...disk.folders().filter(isIndexed).map((p) => new TFolder(p)),
      ],
      getFiles: (): TFile[] => [...disk.nodes]
        .filter(([p, kind]) => kind === 'file' && isIndexed(p))
        .map(([p]) => new TFile(p, { size: disk.sizeOf(p), mtime: MTIME })),
    },
    fileManager: { trashFile: doubles.fn(async (entry: { path: string }) => { disk.removeNode(entry.path); }) },
  };
  const statusBar = { setStatus: doubles.fn(), setSyncComplete: doubles.fn(), setProgress: doubles.fn() };
  const engine = new SyncEngine({
    app, settings, localAdapter, stateDB: db, statusBar,
    webdavFactory: { createClient: doubles.fn(async () => ({ client, features: { isNextcloud: true } })) },
    pluginDir: PLUGIN_DIR, configDir: '.obsidian', pluginsAwaitingRestart: new Set<string>(),
  } as never);

  const sync = async (): Promise<void> => { await engine.syncManual({ manual: true }); await db.flush(); };
  // Clearing the stored root ETag sends the next sync through the complete listing instead of the short-circuit.
  const fullSync = async (): Promise<void> => { db.setRemoteRootEtag(null); await sync(); };
  const summary = (): SyncSessionSummary => engine.getLastSessionSummary()!;
  // Requests that change the server: collection create/delete, PUT, DELETE, MOVE.
  const remoteWrites = (): number => [
    client.createDirectory, client.deleteCollection, client.uploadFile, client.deleteFile, client.moveFile,
  ].reduce((n, fn) => n + fn.mock.calls.length, 0);
  const trackedDirs = (): string[] => db.getAllDirs().map((d) => d.path).sort();
  return { db, client, disk, remote, adapter, localAdapter, settings, engine, sync, fullSync, summary, remoteWrites, trackedDirs, omitFromListing };
}

const expectNoSafetyStop = (s: SyncSessionSummary): void => {
  expect(s.errors.map((e) => e.path)).not.toContain(BREAKER_PATH);
  // Compared as a list first so a failure prints the messages, not only a count.
  expect(s.errors.map((e) => `${e.path}: ${e.message}`)).toEqual([]);
  expect(s.errorCount).toBe(0);
};

describe('[SPEC:LDE-2][SPEC:LDE-14] dot folders outside the vault index through the whole engine', () => {
  it('[SPEC:LDE-2] 447 folders of one kind on disk, on the server and in State: ten complete syncs delete nothing and raise no error', async () => {
    const tree = archiveTree(FOLDER_COUNT);
    // The scenario only exercises the breaker when the folder count is over its limit.
    expect(FOLDER_COUNT).toBeGreaterThan(massDeleteLimit(tree.length));
    const env = await build(bothSides(tree));
    const remoteBefore = [...env.remote.folders].sort();
    expect(env.trackedDirs()).toEqual([...tree].sort());

    for (let round = 1; round <= 10; round++) {
      await env.fullSync();

      expect(env.client.getDirectories).toHaveBeenCalledTimes(round); // every round listed the whole server
      expect(env.client.deleteCollection).not.toHaveBeenCalled();
      expectNoSafetyStop(env.summary());
      expect([...env.remote.folders].sort()).toEqual(remoteBefore);
    }

    expect(env.trackedDirs()).toEqual([...tree].sort());
    expect(env.disk.removed).toEqual([]);
    expect(env.disk.folders()).toEqual([...tree].sort());
  });

  it('[SPEC:LDE-14] upgrade path a: the first sync after the update is a real scan with no error, and the next one short-circuits', async () => {
    const tree = archiveTree(FOLDER_COUNT);
    const env = await build(bothSides(tree));
    // State as the previous version left it: the root ETag is stored and the fingerprint is the old one. The
    // previous session's safety-stop error is not persisted; the tracked folders it left intact are.
    const previousFingerprint = computeSyncScopeFingerprint(env.settings).replace('scope-v3', 'scope-v2');
    expect(previousFingerprint).not.toBe(computeSyncScopeFingerprint(env.settings));
    env.db.setRemoteRootEtag(ROOT);
    env.db.setSyncScopeFingerprint(previousFingerprint);

    await env.sync();

    expectNoSafetyStop(env.summary());
    expect(env.client.getFiles).toHaveBeenCalledTimes(1);       // the old fingerprint forced a real scan
    expect(env.client.getDirectories).toHaveBeenCalledTimes(1);
    expect(env.client.deleteCollection).not.toHaveBeenCalled();
    expect(env.db.getSyncScopeFingerprint()).toBe(computeSyncScopeFingerprint(env.settings));
    expect(env.trackedDirs()).toEqual([...tree].sort());
    // Nothing was written to the server, so the root ETag stored by that scan still describes it.
    expect(env.remoteWrites()).toBe(0);

    await env.sync();

    expectNoSafetyStop(env.summary());
    expect(env.client.getFiles).toHaveBeenCalledTimes(1);       // short-circuit: no further complete listing
    expect(env.client.getDirectories).toHaveBeenCalledTimes(1);
    expect(env.client.deleteCollection).not.toHaveBeenCalled();
    expect(env.trackedDirs()).toEqual([...tree].sort());
  });

  it('[SPEC:LDE-14] upgrade path b: an empty dot folder the previous version removed from the server is recreated once, then left alone', async () => {
    const env = await build(bothSides(archiveTree(5)));
    env.disk.addFolder('.archive/empty');
    expect(env.remote.folders.has('.archive/empty')).toBe(false);
    expect(env.db.getDir('.archive/empty')).toBeUndefined();

    await env.fullSync();

    expectNoSafetyStop(env.summary());
    expect(env.client.createDirectory).toHaveBeenCalledTimes(1);
    expect(env.client.createDirectory).toHaveBeenCalledWith('.archive/empty');
    expect(env.remote.folders.has('.archive/empty')).toBe(true);
    expect(env.db.getDir('.archive/empty')).toBeDefined();
    expect(env.client.deleteCollection).not.toHaveBeenCalled();
    expect(env.disk.nodes.get('.archive/empty')).toBe('folder');

    env.client.createDirectory.mockClear();
    await env.fullSync();
    await env.fullSync();

    expectNoSafetyStop(env.summary());
    expect(env.client.createDirectory).not.toHaveBeenCalled();
    expect(env.client.deleteCollection).not.toHaveBeenCalled();
    expect(env.remote.folders.has('.archive/empty')).toBe(true);
    expect(env.db.getDir('.archive/empty')).toBeDefined();
  });

  it('[SPEC:LDE-14] upgrade path c: two devices, one still tracking a folder the previous version removed from the server, end with the folder on both and on the server', async () => {
    const shared = '.archive/shared';
    // Device B: the empty folder is on its disk and in its State, but the server lost it when device A ran the
    // previous version. The parent folder is still on the server.
    const deviceB = await build({ localDirs: [shared], remoteDirs: ['.archive'], trackedDirs: [shared] });
    // Device A: the folder is on its disk and no longer tracked (the previous version dropped the tracking when
    // it deleted the folder from the server). It syncs against the same server as device B.
    const deviceA = await build({ localDirs: [shared], trackedDirs: ['.archive'], sharedRemote: deviceB.remote });
    expect(deviceA.remote).toBe(deviceB.remote);
    expect(deviceB.remote.folders.has(shared)).toBe(false);
    expect(deviceB.trackedDirs()).toEqual(['.archive', shared]);
    expect(deviceA.trackedDirs()).toEqual(['.archive']);

    // (1) Device B syncs first after the update: the server answers 404 for the folder, so the folder is removed
    // locally per the Deleted files setting (system trash) and its tracking is dropped.
    await deviceB.fullSync();

    expectNoSafetyStop(deviceB.summary());
    expect(deviceB.client.remoteExists).toHaveBeenCalledWith(shared);
    expect(deviceB.adapter.trashSystem).toHaveBeenCalledTimes(1);
    expect(deviceB.adapter.trashSystem).toHaveBeenCalledWith(shared);
    expect(deviceB.disk.removed).toEqual([shared]);
    // The removal is the plugin's own: its vault events are registered so the watcher never reads them as a user deletion.
    expect(deviceB.localAdapter.ignore).toHaveBeenCalledWith(shared);
    expect(deviceB.disk.nodes.has(shared)).toBe(false);
    expect(deviceB.disk.nodes.get('.archive')).toBe('folder');
    expect(deviceB.db.getDir(shared)).toBeUndefined();
    expect(deviceB.trackedDirs()).toEqual(['.archive']);
    expect(deviceB.remote.folders.has(shared)).toBe(false);
    expect(deviceB.remoteWrites()).toBe(0);

    // (2) Device A syncs next: the folder is on its disk, untracked and missing on the server, so it creates it.
    await deviceA.fullSync();

    expectNoSafetyStop(deviceA.summary());
    expect(deviceA.client.createDirectory).toHaveBeenCalledTimes(1);
    expect(deviceA.client.createDirectory).toHaveBeenCalledWith(shared);
    expect(deviceA.client.deleteCollection).not.toHaveBeenCalled();
    expect(deviceA.remote.folders.has(shared)).toBe(true);
    expect(deviceA.disk.removed).toEqual([]);
    expect(deviceA.trackedDirs()).toEqual(['.archive', shared]);

    // (3) Device B syncs again: the server has the folder, its disk does not, so it recreates the folder and
    // tracks it.
    await deviceB.fullSync();

    expectNoSafetyStop(deviceB.summary());
    expect(deviceB.adapter.mkdir).toHaveBeenCalledWith(shared);
    expect(deviceB.disk.nodes.get(shared)).toBe('folder');
    expect(deviceB.db.getDir(shared)).toBeDefined();
    expect(deviceB.adapter.trashSystem).toHaveBeenCalledTimes(1); // still only the removal from step 1
    expect(deviceB.remoteWrites()).toBe(0);

    // Converged: the folder is on both devices and on the server.
    const expectConverged = (): void => {
      expect([...deviceA.remote.folders].sort()).toEqual(['.archive', shared]);
      for (const device of [deviceA, deviceB]) {
        expect(device.disk.folders()).toEqual(['.archive', shared]);
        expect(device.trackedDirs()).toEqual(['.archive', shared]);
        expect(device.disk.nodes.get('a.md')).toBe('file');
      }
    };
    expectConverged();

    // Later syncs on either device write nothing to the server, remove nothing from disk and change nothing.
    deviceA.client.createDirectory.mockClear();
    for (let round = 1; round <= 2; round++) {
      await deviceA.fullSync();
      expectNoSafetyStop(deviceA.summary());
      await deviceB.fullSync();
      expectNoSafetyStop(deviceB.summary());
    }
    expect(deviceA.remoteWrites()).toBe(0);
    expect(deviceB.remoteWrites()).toBe(0);
    expect(deviceA.disk.removed).toEqual([]);
    expect(deviceB.disk.removed).toEqual([shared]);
    expect(deviceB.adapter.trashSystem).toHaveBeenCalledTimes(1);
    expectConverged();
  });
});

// Dot paths below a regular folder (`Example/.hidden/...`) are out of the sync scope (docs/spec.md §9.3a): the local
// scan never lists them, so a sync that tracked them would read every one as "deleted locally" and delete it from the
// server. The previous version tracked them; the engine drops that tracking and leaves both sides alone.
describe('[SPEC:NDP-2][SPEC:NDP-3][SPEC:NDP-4] dot paths below a regular folder are out of scope through the whole engine', () => {
  const HIDDEN = 'Example/.hidden';
  const CHILD = `${HIDDEN}/child`;
  const NOTE = `${HIDDEN}/note.md`;
  const SERVER_ONLY_DIR = `${HIDDEN}/dir`;
  const SERVER_ONLY_FILE = `${SERVER_ONLY_DIR}/f.md`;
  const folders = ['Example', HIDDEN, CHILD];

  // What the previous version left behind: the nested folders and the note on both sides and in State.
  const trackedByPreviousVersion = (extra: Setup = {}): Setup => ({
    localDirs: [...folders, ...(extra.localDirs ?? [])],
    remoteDirs: [...folders, ...(extra.remoteDirs ?? [])],
    trackedDirs: [...folders, ...(extra.trackedDirs ?? [])],
    files: [{ path: NOTE, content: 'nested', onDisk: true, onServer: true, tracked: true }, ...(extra.files ?? [])],
    settings: extra.settings,
  });

  // Paths that contain `.hidden` among the first arguments of every call to the given doubles.
  const hiddenArgs = (...mocks: Array<{ mock: { calls: unknown[][] } }>): string[] =>
    mocks.flatMap((m) => m.mock.calls.map((c) => String(c[0]))).filter((p) => p.includes('.hidden'));

  const expectScopeUntouched = (env: Awaited<ReturnType<typeof build>>): void => {
    expectNoSafetyStop(env.summary());
    expect(env.remoteWrites()).toBe(0);
    expect(env.disk.removed).toEqual([]);
    expect(env.disk.nodes.get(HIDDEN)).toBe('folder');
    expect(env.disk.nodes.get(CHILD)).toBe('folder');
    expect(env.disk.nodes.get(NOTE)).toBe('file');
    expect(env.disk.contents.get(NOTE)).toBe('nested');
  };

  it('[SPEC:NDP-2] tracked nested dot folders and a note on disk and on the server: one sync deletes nothing and drops their tracking', async () => {
    const env = await build(trackedByPreviousVersion());
    expect(env.db.getDir(HIDDEN)).toBeDefined();
    expect(env.db.getFile(NOTE)).toBeDefined();

    await env.fullSync();

    expectScopeUntouched(env);
    expect(env.remote.folders.has(HIDDEN)).toBe(true);
    expect(env.remote.files.get(NOTE)).toBe('nested');
    expect(env.trackedDirs()).toEqual(['Example']);
    expect(env.db.getDir(HIDDEN)).toBeUndefined();
    expect(env.db.getDir(CHILD)).toBeUndefined();
    expect(env.db.getFile(NOTE)).toBeUndefined();
    expect(env.db.getAllFiles().map((f) => f.path)).toEqual(['a.md']);
    // The note is neither fetched nor sent: it is out of scope, not merely unchanged.
    expect(env.client.downloadFile).not.toHaveBeenCalled();
    expect(env.client.uploadFile).not.toHaveBeenCalled();

    // Self-healing: later complete syncs keep both sides as they are and do not track the paths again.
    for (let round = 1; round <= 2; round++) {
      await env.fullSync();
      expectScopeUntouched(env);
      expect(env.trackedDirs()).toEqual(['Example']);
      expect(env.db.getFile(NOTE)).toBeUndefined();
    }
  });

  it('[SPEC:NDP-2] tracked nested dot folders and a note the server listing no longer has: nothing is removed from the disk and the tracking is dropped', async () => {
    const env = await build({
      localDirs: folders,
      remoteDirs: ['Example'],
      trackedDirs: folders,
      files: [{ path: NOTE, content: 'nested', onDisk: true, tracked: true }],
    });

    await env.fullSync();

    expectNoSafetyStop(env.summary());
    expect(env.remoteWrites()).toBe(0);
    expect(env.disk.removed).toEqual([]);
    expect(env.adapter.trashSystem).not.toHaveBeenCalled();
    expect(env.adapter.trashLocal).not.toHaveBeenCalled();
    expect(env.adapter.remove).not.toHaveBeenCalled();
    expect(env.adapter.rmdir).not.toHaveBeenCalled();
    expect(env.disk.nodes.get(HIDDEN)).toBe('folder');
    expect(env.disk.nodes.get(NOTE)).toBe('file');
    expect(env.trackedDirs()).toEqual(['Example']);
    expect(env.db.getFile(NOTE)).toBeUndefined();
    // The folders are not created on the server either: the server never learns about the out-of-scope paths.
    expect(env.client.createDirectory).not.toHaveBeenCalled();
  });

  it('[SPEC:NDP-2] only the nested dot tracking is dropped: a folder the user excluded keeps its tracking', async () => {
    const env = await build(trackedByPreviousVersion({
      localDirs: ['.tooling', '.tooling/cache'],
      remoteDirs: ['.tooling', '.tooling/cache'],
      trackedDirs: ['.tooling/cache'],
      settings: { excludedFolders: ['.tooling'] },
    }));

    await env.fullSync();

    expectScopeUntouched(env);
    expect(env.db.getDir(HIDDEN)).toBeUndefined();
    expect(env.db.getFile(NOTE)).toBeUndefined();
    expect(env.db.getDir('.tooling/cache')).toBeDefined();
    expect(env.disk.nodes.get('.tooling/cache')).toBe('folder');
    expect(env.remote.folders.has('.tooling/cache')).toBe(true);
  });

  it('[SPEC:NDP-3] a note the previous version tracked below a dot folder is never deleted from the server: the first sync after the update uses the change token', async () => {
    const env = await build(trackedByPreviousVersion());
    env.db.setSyncToken('tok-1');

    await env.sync();

    expect(env.client.getChanges).toHaveBeenCalledWith('tok-1');
    expectScopeUntouched(env);
    expect(env.client.deleteFile).not.toHaveBeenCalled();
    expect(env.client.moveFile).not.toHaveBeenCalled();
    expect(env.client.deleteCollection).not.toHaveBeenCalled();
    expect(env.remote.files.get(NOTE)).toBe('nested');
    expect(env.db.getFile(NOTE)).toBeUndefined();

    // The same vault through two complete listings afterwards: still nothing sent to the server.
    env.db.setSyncToken(null);
    for (let round = 1; round <= 2; round++) {
      await env.fullSync();
      expect(env.client.getChanges).toHaveBeenCalledTimes(1);
      expectScopeUntouched(env);
    }
    expect(env.client.deleteFile).not.toHaveBeenCalled();
    expect(env.client.moveFile).not.toHaveBeenCalled();
  });

  it('[SPEC:NDP-3] two complete listings and then one change-token sync send no DELETE and no MOVE for the note', async () => {
    const env = await build(trackedByPreviousVersion());

    for (let round = 1; round <= 2; round++) {
      await env.fullSync();
      expectScopeUntouched(env);
      expect(env.client.deleteFile).not.toHaveBeenCalled();
      expect(env.client.moveFile).not.toHaveBeenCalled();
    }

    env.db.setSyncToken('tok-2');
    await env.sync();

    expect(env.client.getChanges).toHaveBeenCalledWith('tok-2');
    expectScopeUntouched(env);
    expect(env.client.deleteFile).not.toHaveBeenCalled();
    expect(env.client.moveFile).not.toHaveBeenCalled();
    expect(env.remote.files.get(NOTE)).toBe('nested');
  });

  it('[SPEC:NDP-3] a complete listing that leaves the tracked note out (issue #46) never turns into a DELETE of the note', async () => {
    const env = await build(trackedByPreviousVersion());
    env.omitFromListing.add(NOTE);

    for (let round = 1; round <= 2; round++) {
      await env.fullSync();
      expectScopeUntouched(env);
      expect(env.client.deleteFile).not.toHaveBeenCalled();
      expect(env.client.moveFile).not.toHaveBeenCalled();
      expect(env.remote.files.get(NOTE)).toBe('nested');
    }
    expect(env.db.getFile(NOTE)).toBeUndefined();
  });

  it('[SPEC:NDP-4] server-only dot folders and a note below a regular folder are never created or downloaded: first sync and later syncs', async () => {
    const env = await build({
      localDirs: ['Example'],
      remoteDirs: ['Example', SERVER_ONLY_DIR],
      trackedDirs: ['Example'],
      files: [{ path: SERVER_ONLY_FILE, content: 'server', onServer: true }],
    });

    for (let round = 1; round <= 3; round++) {
      await env.fullSync();

      expectNoSafetyStop(env.summary());
      expect(env.remoteWrites()).toBe(0);
      expect(hiddenArgs(env.adapter.mkdir, env.adapter.write, env.adapter.writeBinary)).toEqual([]);
      expect(hiddenArgs(env.localAdapter.atomicWrite, env.localAdapter.atomicWriteBinary, env.localAdapter.writeBinary)).toEqual([]);
      expect(hiddenArgs(env.client.downloadFile)).toEqual([]);
      expect([...env.disk.nodes.keys()].filter((p) => p.includes('.hidden'))).toEqual([]);
      expect(env.db.getDir(SERVER_ONLY_DIR)).toBeUndefined();
      expect(env.db.getFile(SERVER_ONLY_FILE)).toBeUndefined();
      // The server keeps what it has.
      expect(env.remote.files.get(SERVER_ONLY_FILE)).toBe('server');
      expect(env.remote.folders.has(SERVER_ONLY_DIR)).toBe(true);
    }
  });

  it('[SPEC:NDP-4] a device that has never synced (empty State) does not create or download them either', async () => {
    const env = await build({
      localDirs: ['Example'],
      remoteDirs: ['Example', SERVER_ONLY_DIR],
      files: [{ path: SERVER_ONLY_FILE, content: 'server', onServer: true }],
    });
    // No tracked file and no token: the engine takes the first-sync path.
    env.db.deleteFile('a.md');

    await env.sync();

    expectNoSafetyStop(env.summary());
    expect(hiddenArgs(env.adapter.mkdir, env.adapter.write, env.adapter.writeBinary)).toEqual([]);
    expect(hiddenArgs(env.localAdapter.atomicWrite, env.localAdapter.atomicWriteBinary, env.localAdapter.writeBinary)).toEqual([]);
    expect(hiddenArgs(env.client.downloadFile)).toEqual([]);
    expect([...env.disk.nodes.keys()].filter((p) => p.includes('.hidden'))).toEqual([]);
    expect(env.db.getDir(SERVER_ONLY_DIR)).toBeUndefined();
    expect(env.db.getFile(SERVER_ONLY_FILE)).toBeUndefined();
    expect(env.remote.files.get(SERVER_ONLY_FILE)).toBe('server');
  });
});

// [SPEC:EXCL-ALIAS-4] Another spelling of a protected name (`.git`, `.trash`, the config folder) is out of sync scope on
// every route (docs/spec.md §9.3a). The disk double here is exact-spelling, so "never reaches the disk" is asserted on
// the calls themselves.
describe('[SPEC:EXCL-ALIAS-4] another spelling of a protected folder is out of scope through the whole engine', () => {
  const REAL_FILE = '.obsidian/snippets/a.css';
  const REAL_CONFIG = '.obsidian/app.json';
  const ALIASED = [
    '.Obsidian/snippets/a.css',
    '.GIT/config',
    '.Trash/note.md',
    'OBSIDI~1/snippets/a.css',
    'GIT~1/config',
  ];
  const ALIAS_ROOTS = ['.Obsidian', '.GIT', '.Trash', 'OBSIDI~1', 'GIT~1'];
  const isAliasPath = (p: string): boolean => ALIAS_ROOTS.some((root) => p === root || p.includes(`${root}/`));
  const aliasArgs = (...mocks: Array<{ mock: { calls: unknown[][] } }>): string[] =>
    mocks.flatMap((m) => m.mock.calls.map((c) => String(c[0]))).filter(isAliasPath);
  const aliasNodes = (env: Awaited<ReturnType<typeof build>>): string[] => [...env.disk.nodes.keys()].filter(isAliasPath);

  const serverOnly = (): Setup => ({
    files: [
      { path: REAL_FILE, content: 'local', onDisk: true },
      ...ALIASED.map((path) => ({ path, content: 'server', onServer: true })),
    ],
  });

  const expectNeverReached = (env: Awaited<ReturnType<typeof build>>): void => {
    expectNoSafetyStop(env.summary());
    expect(env.remoteWrites()).toBe(0);
    expect(aliasArgs(env.adapter.mkdir, env.adapter.write, env.adapter.writeBinary, env.adapter.remove, env.adapter.trashLocal)).toEqual([]);
    expect(aliasArgs(env.localAdapter.atomicWrite, env.localAdapter.atomicWriteBinary, env.localAdapter.writeBinary)).toEqual([]);
    expect(aliasArgs(env.client.downloadFile)).toEqual([]);
    expect(aliasNodes(env)).toEqual([]);
    expect(env.disk.contents.get(REAL_FILE)).toBe('local');
    expect(env.disk.removed).toEqual([]);
    for (const path of ALIASED) {
      expect(env.db.getFile(path)).toBeUndefined();
      expect(env.remote.files.get(path)).toBe('server');
    }
  };

  it('[SPEC:EXCL-ALIAS-4] server-only files under another spelling are never downloaded: first sync and later syncs', async () => {
    const env = await build(serverOnly());

    for (let round = 1; round <= 3; round++) {
      await env.fullSync();
      expectNeverReached(env);
    }
  });

  it('[SPEC:EXCL-ALIAS-4] a device that has never synced (empty State) does not download them either', async () => {
    const env = await build(serverOnly());
    // No tracked file and no token: the engine takes the first-sync path.
    env.db.deleteFile('a.md');

    await env.sync();

    expectNeverReached(env);
  });

  it('[SPEC:EXCL-ALIAS-4] an incremental sync after the server gained such a file does not download it', async () => {
    const env = await build({ files: [{ path: REAL_FILE, content: 'local', onDisk: true }] });
    await env.fullSync();

    for (const path of ALIASED) env.remote.addFile(path, 'server');
    await env.fullSync();
    await env.sync();

    expectNeverReached(env);
  });

  it('[SPEC:EXCL-ALIAS-4] tracking an earlier version recorded under another spelling is dropped; the exact spelling keeps its tracking', async () => {
    const env = await build({
      settings: { syncConfigFolder: true, configSync: { others: true, bookmarks: true } },
      files: [
        { path: REAL_CONFIG, content: '{}', onDisk: true, onServer: true, tracked: true },
        // On both sides and in State, as an earlier version left it.
        { path: '.Obsidian/snippets/a.css', content: 'old', onDisk: true, onServer: true, tracked: true },
        // Tracked, on disk, and gone from the server: without the scope rule this reads as a remote deletion.
        { path: '.GIT/config', content: 'old', onDisk: true, onServer: false, tracked: true },
        { path: 'OBSIDI~1/snippets/a.css', content: 'old', onDisk: true, onServer: false, tracked: true },
      ],
    });

    await env.sync();

    expectNoSafetyStop(env.summary());
    expect(env.remoteWrites()).toBe(0);
    expect(env.disk.removed).toEqual([]);
    for (const path of ['.Obsidian/snippets/a.css', '.GIT/config', 'OBSIDI~1/snippets/a.css']) {
      expect(env.db.getFile(path)).toBeUndefined();
      expect(env.disk.contents.get(path)).toBe('old');
    }
    expect(env.db.getFile(REAL_CONFIG)).toBeDefined();
    expect(env.disk.contents.get(REAL_CONFIG)).toBe('{}');
  });

  it('[SPEC:EXCL-ALIAS-4] tracked folders under another spelling that the server has and the disk lacks are not deleted from the server and leave State', async () => {
    const env = await build({
      remoteDirs: ['.GIT/objects', '.Trash/sub', 'OBSIDI~1/snippets'],
      trackedDirs: ['.GIT/objects', '.Trash/sub', 'OBSIDI~1/snippets'],
    });
    expect(env.trackedDirs().filter(isAliasPath)).not.toEqual([]);

    for (let round = 1; round <= 2; round++) {
      await env.fullSync();

      expectNoSafetyStop(env.summary());
      expect(env.remoteWrites()).toBe(0);
      expect(env.trackedDirs().filter(isAliasPath)).toEqual([]);
      for (const dir of ['.GIT/objects', '.Trash/sub', 'OBSIDI~1/snippets']) expect(env.remote.folders.has(dir)).toBe(true);
    }
  });

  it('[SPEC:EXCL-ALIAS-4] the guard of a remote deletion refuses a path under another spelling', async () => {
    const env = await build({
      files: ALIASED.map((path) => ({ path, content: 'on disk', onDisk: true })),
    });
    const summary: SyncSessionSummary = {
      startedAt: 0, completedAt: null, uploadedCount: 0, downloadedCount: 0, deletedCount: 0, mergedCount: 0,
      conflictedCount: 0, errorCount: 0, retriedFiles: [], pluginsNeedingRestart: [], errors: [],
      oversizeSkippedPaths: new Set(), ceilingSkippedPaths: new Set(), quarantinedPaths: new Set(),
    };
    const deletion = (env.engine as unknown as {
      deletion: { processRemoteDeletion(path: string, s: SyncSessionSummary): Promise<void> };
    }).deletion;

    for (const path of ALIASED) await deletion.processRemoteDeletion(path, summary);

    expect(env.disk.removed).toEqual([]);
    for (const path of ALIASED) expect(env.disk.contents.get(path)).toBe('on disk');
  });
});
