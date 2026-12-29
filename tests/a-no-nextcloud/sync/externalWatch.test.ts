// [SPEC:EXT-2][SPEC:EXT-3] Watch mode and files outside the vault (docs/spec.md §9.3b).
//
// Drives the REAL SyncEngine against a real StateDB; only the WebDAV client and LocalAdapter are doubles. The
// doubles answer for external paths too, so a missing guard shows up as a request rather than as a local miss.
import { describe, it, expect, beforeEach, doubles } from '../../testkit';
import { SyncEngine } from '../../../src/sync/SyncEngine';
import { StateDB } from '../../../src/data/StateDB';
import { DEFAULT_SETTINGS, FileState, NetworkError, RemoteFileInfo } from '../../../src/types';
import { makeLocalAdapter, makeStateAdapter, PLUGIN_DIR } from '../support/engineHarness';
import { Notice } from '../support/obsidian';

const EXTERNAL_FILES = ['file:/tmp/out/note.md', '/file:/tmp/out/note.md', 'file:C:/out/note.md'];
const EXTERNAL_DIR = 'file:/tmp/out/dir';
const EXTERNAL_FILE = EXTERNAL_FILES[0];

async function buildEngine(files: Record<string, string>) {
  const stateDB = new StateDB(makeStateAdapter(), PLUGIN_DIR, 'dev1');
  await stateDB.load();
  const localAdapter = {
    ...makeLocalAdapter(files),
    listVaultFiles: doubles.fn(() => Object.keys(files)
      .filter((path) => !path.includes('file:'))
      .map((path) => ({ path, size: files[path].length, mtime: 1_000 }))),
    ignore: doubles.fn(),
    shouldIgnore: doubles.fn(() => false),
  };
  const client = {
    getFiles: doubles.fn(async (): Promise<RemoteFileInfo[]> => []),
    getSyncToken: doubles.fn(async (): Promise<string | null> => null),
    statFile: doubles.fn(async (_p: string): Promise<RemoteFileInfo | null> => null),
    uploadFile: doubles.fn(async (..._args: unknown[]) => undefined),
    deleteFile: doubles.fn(async (..._args: unknown[]) => undefined),
    createDirectory: doubles.fn(async (_p: string) => undefined),
    deleteCollection: doubles.fn(async (_p: string) => undefined),
    moveFile: doubles.fn(async (_from: string, _to: string) => undefined),
    recalcChecksum: doubles.fn(async (_p: string): Promise<string | null> => null),
  };
  const createClient = doubles.fn(async () => ({ client, features: { isNextcloud: false } }));
  const statusBar = { setStatus: doubles.fn(), setSyncComplete: doubles.fn(), setProgress: doubles.fn() };
  const engine = new SyncEngine({
    app: {}, settings: { ...DEFAULT_SETTINGS, syncOnWifiOnly: false },
    localAdapter, stateDB, statusBar, webdavFactory: { createClient },
    pluginDir: PLUGIN_DIR, configDir: '.obsidian',
  } as never);
  const internals = engine as unknown as {
    retryQueue: string[];
    running: boolean;
    drainWatchPending(): Promise<void>;
  };
  return { engine, internals, stateDB, localAdapter, client, createClient };
}

type World = Awaited<ReturnType<typeof buildEngine>>;

const fileState = (path: string, localHash = 'stale'): FileState => ({
  path, localHash, remoteId: localHash, idType: 'sha256', size: 1, mtime: 1,
  remoteFileId: null, isConflicted: false,
});

const snapshot = (stateDB: StateDB): string => JSON.stringify((stateDB as unknown as { state: unknown }).state);

const totalRequests = (w: World): number =>
  w.createClient.mock.calls.length
  + Object.values(w.client).reduce((n, fn) => n + fn.mock.calls.length, 0);

const requestArgs = (w: World): string =>
  JSON.stringify(Object.values(w.client).map((fn) => fn.mock.calls.map((c) => c.filter((a) => typeof a === 'string'))));

// The server still holds exactly what the state DB recorded, which is what lets a deletion propagate.
function serverMatchesState(w: World): void {
  w.client.statFile.mockImplementation(async (path: string) => {
    const base = w.stateDB.getFile(path);
    return base
      ? { path, fileId: null, checksum: base.localHash, etag: 'e1', size: base.size, lastModified: 1 }
      : null;
  });
}

async function waitFor(predicate: () => boolean, turns = 100): Promise<void> {
  for (let i = 0; i < turns && !predicate(); i++) await new Promise((r) => setTimeout(r, 0));
}

beforeEach(() => {
  (globalThis as { navigator?: unknown }).navigator ??= {};
  Notice.instances.length = 0;
});

const WATCH_OPS: Array<[string, string, (e: SyncEngine, p: string) => Promise<void>]> = [
  ...EXTERNAL_FILES.flatMap((path): Array<[string, string, (e: SyncEngine, p: string) => Promise<void>]> => [
    ['syncSingleFile', path, (e, p) => e.syncSingleFile(p)],
    ['deleteSingleFile', path, (e, p) => e.deleteSingleFile(p)],
  ]),
  ['createSingleFolder', EXTERNAL_DIR, (e, p) => e.createSingleFolder(p)],
  ['deleteSingleFolder', EXTERNAL_DIR, (e, p) => e.deleteSingleFolder(p)],
];

describe('[SPEC:EXT-2] watch operations ignore paths outside the vault', () => {
  describe.each([['tracked', true], ['untracked', false]])('%s', (_label, tracked) => {
    it.each(WATCH_OPS)('%s(%s) makes no request, notice, state change or retry', async (_name, path, op) => {
      const w = await buildEngine({ [path]: 'body' });
      if (tracked) {
        w.stateDB.setFile(fileState(path));
        w.stateDB.setDir({ path, remoteFileId: null });
        serverMatchesState(w);
      }
      const before = snapshot(w.stateDB);

      await op(w.engine, path);

      expect(totalRequests(w)).toBe(0);
      expect(Notice.instances).toHaveLength(0);
      expect(snapshot(w.stateDB)).toBe(before);
      expect(w.internals.retryQueue).toHaveLength(0);
      await w.stateDB.flush();
    });
  });

  it('defers nothing for an external path while a full sync runs, and still re-evaluates the vault path', async () => {
    const w = await buildEngine({ [EXTERNAL_FILE]: 'x', 'a.md': 'a' });
    w.stateDB.setFile(fileState(EXTERNAL_FILE));
    w.stateDB.setDir({ path: EXTERNAL_DIR, remoteFileId: null });
    const before = snapshot(w.stateDB);
    w.internals.running = true;

    await w.engine.syncSingleFile(EXTERNAL_FILE);
    await w.engine.deleteSingleFile(EXTERNAL_FILE);
    await w.engine.createSingleFolder(EXTERNAL_DIR);
    await w.engine.deleteSingleFolder(EXTERNAL_DIR);
    expect(totalRequests(w)).toBe(0);
    expect(snapshot(w.stateDB)).toBe(before);
    await w.engine.syncSingleFile('a.md');
    w.internals.running = false;
    await w.internals.drainWatchPending();

    expect(w.client.uploadFile).toHaveBeenCalledTimes(1);
    expect(requestArgs(w)).not.toContain('file:');
    await w.stateDB.flush();
  });

  it('processes only the vault paths when external and vault calls are interleaved', async () => {
    const w = await buildEngine({ [EXTERNAL_FILE]: 'x', 'a.md': 'a' });
    w.stateDB.setFile(fileState(EXTERNAL_FILE));
    w.stateDB.setFile(fileState('gone.md'));
    w.stateDB.setDir({ path: EXTERNAL_DIR, remoteFileId: null });
    w.stateDB.setDir({ path: 'old', remoteFileId: null });
    serverMatchesState(w);

    await Promise.all([
      w.engine.syncSingleFile(EXTERNAL_FILE),
      w.engine.syncSingleFile('a.md'),
      w.engine.deleteSingleFile(EXTERNAL_FILE),
      w.engine.deleteSingleFile('gone.md'),
      w.engine.createSingleFolder(EXTERNAL_DIR),
      w.engine.createSingleFolder('new'),
      w.engine.deleteSingleFolder(EXTERNAL_DIR),
      w.engine.deleteSingleFolder('old'),
    ]);

    expect(w.client.uploadFile.mock.calls.map((c) => c[0])).toEqual(['a.md']);
    expect(w.client.deleteFile.mock.calls.map((c) => c[0])).toEqual(['gone.md']);
    expect(w.client.createDirectory.mock.calls).toEqual([['new']]);
    expect(w.client.deleteCollection.mock.calls).toEqual([['old']]);
    expect(requestArgs(w)).not.toContain('file:');
    expect(w.stateDB.getFile(EXTERNAL_FILE)).toBeDefined();
    expect(w.stateDB.getDir(EXTERNAL_DIR)).toBeDefined();
    await w.stateDB.flush();
  });
});

type Kind = 'file' | 'folder';
type Outcome = 'move' | 'none' | 'upload' | 'delete';

const RENAMES: Array<[Kind, string, string, Outcome]> = [
  ['file', 'old.md', 'new.md', 'move'],
  ['folder', 'old', 'new', 'move'],
  ['file', EXTERNAL_FILE, 'file:/tmp/out/other.md', 'none'],
  ['folder', EXTERNAL_DIR, 'file:/tmp/out/other', 'none'],
  ['file', EXTERNAL_FILE, 'new.md', 'upload'],
  ['folder', EXTERNAL_DIR, 'new', 'none'],
  ['file', 'old.md', EXTERNAL_FILE, 'delete'],
  ['folder', 'old', EXTERNAL_DIR, 'none'],
];

describe('[SPEC:EXT-3] a rename with one or both ends outside the vault', () => {
  it.each(RENAMES)('%s %s -> %s: %s', async (kind, from, to, outcome) => {
    const w = await buildEngine({ [to]: 'body' });
    if (kind === 'file') w.stateDB.setFile(fileState(from));
    else w.stateDB.setDir({ path: from, remoteFileId: null });
    serverMatchesState(w);
    const before = snapshot(w.stateDB);

    if (kind === 'file') await w.engine.renameSingleFile(from, to);
    else await w.engine.renameSingleFolder(from, to);

    expect(Notice.instances).toHaveLength(0);
    if (outcome === 'none') {
      expect(totalRequests(w)).toBe(0);
      expect(snapshot(w.stateDB)).toBe(before);
    }
    expect(w.client.moveFile.mock.calls).toEqual(outcome === 'move' ? [[from, to]] : []);
    expect(w.client.uploadFile.mock.calls.map((c) => c[0])).toEqual(outcome === 'upload' ? [to] : []);
    expect(w.client.deleteFile.mock.calls.map((c) => c[0])).toEqual(outcome === 'delete' ? [from] : []);
    if (outcome === 'upload') expect(w.stateDB.getFile(to)).toBeDefined();
    if (outcome === 'delete') expect(w.stateDB.getFile(from)).toBeUndefined();
    if (outcome !== 'move') expect(requestArgs(w)).not.toContain('file:');
    await w.stateDB.flush();
  });

  it('defers the upload and leaves the deletion to the scan while a full sync runs', async () => {
    const w = await buildEngine({ 'new.md': 'body' });
    w.stateDB.setFile(fileState('old.md'));
    serverMatchesState(w);
    w.internals.running = true;

    await w.engine.renameSingleFile(EXTERNAL_FILE, 'new.md');
    await w.engine.renameSingleFile('old.md', EXTERNAL_FILE);
    expect(w.client.uploadFile).not.toHaveBeenCalled();
    expect(w.client.deleteFile).not.toHaveBeenCalled();
    expect(w.client.moveFile).not.toHaveBeenCalled();

    w.internals.running = false;
    await w.internals.drainWatchPending();
    expect(w.client.uploadFile.mock.calls.map((c) => c[0])).toEqual(['new.md']);
    expect(w.stateDB.getFile('old.md')).toBeDefined();
    await w.stateDB.flush();
  });

  const observe = (w: World) => ({
    retry: [...w.internals.retryQueue],
    notices: Notice.instances.map((n) => n.message),
    tracked: w.stateDB.getAllFiles().map((f) => f.path),
  });

  it('handles a failed upload like a failed edit, and the next sync converges', async () => {
    const run = async (act: (e: SyncEngine) => Promise<void>) => {
      Notice.instances.length = 0;
      const w = await buildEngine({ 'new.md': 'body' });
      w.client.uploadFile.mockRejectedValueOnce(new NetworkError(500, ''));
      await act(w.engine);
      return { w, seen: observe(w) };
    };
    const edit = await run((e) => e.syncSingleFile('new.md'));
    const rename = await run((e) => e.renameSingleFile(EXTERNAL_FILE, 'new.md'));

    expect(rename.seen).toEqual(edit.seen);
    expect(rename.seen.retry).toEqual(['new.md']);

    await rename.w.engine.syncManual({ manual: true });

    expect(rename.w.client.uploadFile).toHaveBeenCalledTimes(2);
    expect(rename.w.stateDB.getFile('new.md')).toBeDefined();
    expect(requestArgs(rename.w)).not.toContain('file:');
    await rename.w.stateDB.flush();
  });

  it('handles a failed deletion like a failed delete, and the next sync converges', async () => {
    const run = async (act: (e: SyncEngine) => Promise<void>) => {
      Notice.instances.length = 0;
      const w = await buildEngine({});
      w.stateDB.setFile(fileState('old.md'));
      serverMatchesState(w);
      w.client.deleteFile.mockRejectedValueOnce(new NetworkError(500, ''));
      await act(w.engine);
      return { w, seen: observe(w) };
    };
    const remove = await run((e) => e.deleteSingleFile('old.md'));
    const rename = await run((e) => e.renameSingleFile('old.md', EXTERNAL_FILE));

    expect(rename.seen).toEqual(remove.seen);
    expect(rename.seen.tracked).toEqual(['old.md']);

    await rename.w.engine.syncManual({ manual: true });

    expect(rename.w.client.deleteFile).toHaveBeenCalledTimes(2);
    expect(rename.w.stateDB.getFile('old.md')).toBeUndefined();
    expect(requestArgs(rename.w)).not.toContain('file:');
    await rename.w.stateDB.flush();
  });

  // Holds the first PROPFIND so a single-file sync keeps the path lock while the rename arrives.
  function holdFirstStat(w: World): () => void {
    serverMatchesState(w);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    w.client.statFile.mockImplementationOnce(async () => { await gate; return null; });
    return release;
  }

  it('waits for the lock on the new path and does not upload it twice', async () => {
    const w = await buildEngine({ 'new.md': 'body' });
    const release = holdFirstStat(w);
    const first = w.engine.syncSingleFile('new.md');
    await waitFor(() => w.client.statFile.mock.calls.length === 1);

    const rename = w.engine.renameSingleFile(EXTERNAL_FILE, 'new.md');
    await waitFor(() => false, 10);
    expect(w.client.statFile).toHaveBeenCalledTimes(1);
    expect(w.client.uploadFile).not.toHaveBeenCalled();

    release();
    await Promise.all([first, rename]);
    expect(w.client.uploadFile).toHaveBeenCalledTimes(1);
    expect(w.client.moveFile).not.toHaveBeenCalled();
    await w.stateDB.flush();
  });

  it('waits for the lock on the old path before deleting it', async () => {
    const w = await buildEngine({ 'old.md': 'edited' });
    w.stateDB.setFile(fileState('old.md'));
    const release = holdFirstStat(w);
    const first = w.engine.syncSingleFile('old.md');
    await waitFor(() => w.client.statFile.mock.calls.length === 1);

    const rename = w.engine.renameSingleFile('old.md', EXTERNAL_FILE);
    await waitFor(() => false, 10);
    expect(w.client.statFile).toHaveBeenCalledTimes(1);
    expect(w.client.deleteFile).not.toHaveBeenCalled();

    release();
    await Promise.all([first, rename]);
    expect(w.client.uploadFile.mock.invocationCallOrder[0])
      .toBeLessThan(w.client.deleteFile.mock.invocationCallOrder[0]);
    expect(w.stateDB.getFile('old.md')).toBeUndefined();
    await w.stateDB.flush();
  });
});
