// Branches of the engine's phases that the end-to-end sync tests do not distinguish.
import { describe, it, expect, doubles } from '../../testkit';
import { sha256 } from '../../../src/util/hash';
import { NetworkError, RemoteRootMissingError, SyncSessionSummary, SyncTokenExpiredError } from '../../../src/types';
import {
  buildEngine, callProcessRemote, makeLocalAdapter, makeSummary, remoteOf, toBuf,
} from '../support/engineHarness';

describe('SyncEngine remote file classification', () => {
  function stubConflict(engine: unknown) {
    const handleConflict = doubles.fn(async () => undefined);
    (engine as { handleConflict: unknown }).handleConflict = handleConflict;
    return handleConflict;
  }

  it('does not converge a file whose size differs although the checksum matches', async () => {
    const adapter = makeLocalAdapter({ 'note.md': 'local body' });
    const { engine, stateDB } = await buildEngine(adapter, {});
    const handleConflict = stubConflict(engine);
    const remote = remoteOf('note.md', 'a longer remote body', { checksum: await sha256(toBuf('local body')) });

    await callProcessRemote(engine, remote, makeSummary());

    expect(handleConflict).toHaveBeenCalledTimes(1);
    expect(stateDB.getFile('note.md')).toBeUndefined();
  });

  it('leaves the baseline to conflict resolution when the recorded size diverges', async () => {
    const adapter = makeLocalAdapter({ 'note.md': 'local body' });
    const { engine, stateDB } = await buildEngine(adapter, {});
    const handleConflict = stubConflict(engine);
    stateDB.setFile({
      path: 'note.md', localHash: await sha256(toBuf('local body')), remoteId: 'remote-etag', idType: 'etag',
      size: 9999, mtime: 1000, remoteFileId: 'f1', isConflicted: true,
    });

    await callProcessRemote(engine, remoteOf('note.md', 'local body'), makeSummary());

    expect(handleConflict).toHaveBeenCalledTimes(1);
    expect(stateDB.getFile('note.md')?.isConflicted).toBe(true);
  });
});

describe('SyncEngine local modification phase', () => {
  const sigMatching = { localMtime: 1000, mtime: 1000 };

  async function localWorld(files: Record<string, string>, settings: Record<string, unknown> = {}) {
    const adapter = makeLocalAdapter(files);
    const client = { remoteExists: doubles.fn(async (_p: string) => false) };
    const { engine, stateDB } = await buildEngine(adapter, client, settings);
    const e = engine as unknown as Record<string, unknown> & {
      processLocalModifications(r: unknown[], s: SyncSessionSummary, full: boolean): Promise<void>;
    };
    e.collectLocalStats = async (_dir: string, out: Map<string, { size: number; mtime: number }>) => {
      for (const path of Object.keys(files)) out.set(path, { size: files[path].length, mtime: 1000 });
    };
    e.configSync = { enumerateIncludedPaths: async () => [], isUnderConfigDir: () => false, isIncluded: () => true };
    const upload = doubles.fn(async (..._args: unknown[]) => undefined);
    e.uploadFile = upload;
    const deletion = {
      deleteLocallyMissing: doubles.fn(async (..._args: unknown[]) => undefined),
      processRemoteDeletion: doubles.fn(async (..._args: unknown[]) => ({ status: 'deleted' })),
    };
    e.deletion = deletion;
    const track = async (path: string, body: string, over: Record<string, unknown> = {}) => {
      stateDB.setFile({
        path, localHash: await sha256(toBuf(body)), remoteId: 'rid', idType: 'etag',
        size: body.length, mtime: 1, remoteFileId: null, isConflicted: false, ...over,
      });
    };
    const run = async (isFullScan = false, remotePaths: string[] = []) => {
      const summary = makeSummary();
      await e.processLocalModifications(remotePaths.map(p => remoteOf(p, '')), summary, isFullScan);
      return summary;
    };
    const uploaded = () => upload.mock.calls.map(c => c[0]);
    const deletedLocally = () => deletion.processRemoteDeletion.mock.calls.map(c => c[0]);
    return { e, adapter, client, upload, uploaded, deletion, deletedLocally, track, run };
  }

  it('uploads only files whose content differs from the baseline, keeping the baseline identity', async () => {
    const w = await localWorld({ 'signature.md': 'abc', 'same.md': 'abc', 'edited.md': 'new text' });
    await w.track('signature.md', 'other', { ...sigMatching, size: 3, localSize: 3 });
    await w.track('same.md', 'abc');
    await w.track('edited.md', 'old text');

    await w.run();

    expect(w.uploaded()).toEqual(['edited.md']);
    expect(w.upload.mock.calls[0].slice(2, 4)).toEqual(['rid', 'etag']);
  });

  it('does not upload a local-only file the plugin policy skips', async () => {
    const w = await localWorld({ 'skip.md': 'x', 'keep.md': 'y' });
    w.e.pluginSkips = (path: string) => path === 'skip.md';

    await w.run();

    expect(w.uploaded()).toEqual(['keep.md']);
  });

  it('records the quarantine skip both at upload and at rename hashing', async () => {
    const w = await localWorld({ 'new.md': 'x' });
    w.e.crashGuard = { guarded: async (_entry: unknown, onSkip: (e: unknown) => unknown) => onSkip({ path: 'new.md' }) };
    const recordQuarantineSkip = doubles.fn();
    w.e.journal = { recordQuarantineSkip };

    await w.run();

    expect(recordQuarantineSkip).toHaveBeenCalledTimes(2);
  });

  it('does not treat excluded or still-listed paths as locally deleted', async () => {
    const w = await localWorld({}, { excludedFolders: ['Private'] });
    await w.track('Private/secret.md', 'a');
    await w.track('listed.md', 'b');
    await w.track('gone.md', 'c');

    await w.run(false, ['listed.md']);

    expect(w.deletion.deleteLocallyMissing.mock.calls.map(c => c[1])).toEqual(['gone.md']);
  });

  it('records a failed rename and does not delete its source', async () => {
    const w = await localWorld({ 'new.md': 'body' });
    await w.track('old.md', 'body');
    w.e.getOrCreateRenameTracker = () => ({
      detectLocalRenamesByHash: () => new Map([['old.md', 'new.md']]),
      applyLocalRename: async () => { throw new Error('rename failed'); },
    });

    const summary = await w.run();

    expect(summary.errors.map(x => x.path)).toEqual(['new.md']);
    expect(w.deletion.deleteLocallyMissing).not.toHaveBeenCalled();
  });

  async function absenceWorld() {
    const w = await localWorld({ 'gone.md': 'a', 'edited.md': 'b2', 'Private/x.md': 'c' }, { excludedFolders: ['Private'] });
    await w.track('gone.md', 'a', sigMatching);
    await w.track('edited.md', 'b1');
    await w.track('Private/x.md', 'c');
    // The fake adapter reads a missing file as empty, so only the presence check keeps it out.
    await w.track('not-on-disk.md', '');
    return w;
  }

  it('removes locally only present, unedited, in-scope files absent from a complete listing', async () => {
    const w = await absenceWorld();

    await w.run(true);

    expect(w.deletedLocally()).toEqual(['gone.md']);
  });

  it('removes nothing locally on a partial listing', async () => {
    const w = await absenceWorld();

    await w.run(false);

    expect(w.deletedLocally()).toEqual([]);
  });

  it('keeps a candidate the server still has', async () => {
    const w = await absenceWorld();
    w.client.remoteExists = doubles.fn(async (_p: string) => true);

    await w.run(true);

    expect(w.deletedLocally()).toEqual([]);
  });
});

describe('SyncEngine incremental sync listing', () => {
  async function world(token: string | null) {
    const client = {
      getChanges: doubles.fn(async (_t: string) => ({ newSyncToken: 't2', modified: [], deleted: ['gone.md'] })),
      getSyncToken: doubles.fn(async () => 't3'),
    };
    const { engine, stateDB } = await buildEngine(makeLocalAdapter({}), client);
    stateDB.setSyncToken(token);
    stateDB.setRemoteRootEtag('root-etag');
    const e = engine as unknown as Record<string, unknown> & { incrementalSync(s: SyncSessionSummary): Promise<void> };
    const spies = {
      obtainFullScanListing: doubles.fn(async () => ({ remoteFiles: [], cachedDirs: null })),
      preparePluginSession: doubles.fn(async () => undefined),
      processRemoteDeletion: doubles.fn(async () => undefined),
      processLocalModifications: doubles.fn(async (..._args: unknown[]) => undefined),
      reconcileDirectories: doubles.fn(async () => undefined),
      reseedFromLocal: doubles.fn(async () => undefined),
    };
    Object.assign(e, spies);
    const applyRemoteRename = doubles.fn(async () => undefined);
    e.getOrCreateRenameTracker = () => ({ detectRemoteRenames: () => new Map([['a.md', 'b.md']]), applyRemoteRename });
    const setProgress = doubles.fn();
    (e.opts as { statusBar: unknown }).statusBar = { setProgress };
    const run = () => e.incrementalSync(makeSummary());
    return { e, client, stateDB, run, applyRemoteRename, setProgress, ...spies };
  }

  it('applies renames and deletions from the token diff without absence reconciliation', async () => {
    const w = await world('t1');

    await w.run();

    expect(w.stateDB.getSyncToken()).toBe('t2');
    expect(w.applyRemoteRename).toHaveBeenCalledWith('a.md', 'b.md');
    expect(w.processRemoteDeletion).toHaveBeenCalledWith('gone.md', expect.anything());
    expect(w.reconcileDirectories).not.toHaveBeenCalled();
    expect(w.setProgress).not.toHaveBeenCalled();
    expect(w.stateDB.getRemoteRootEtag()).toBe('root-etag');
  });

  async function expectFullScan(w: Awaited<ReturnType<typeof world>>) {
    await w.run();
    expect(w.stateDB.getSyncToken()).toBe('t3');
    expect(w.processLocalModifications.mock.calls[0][2]).toBe(true);
    expect(w.reconcileDirectories).toHaveBeenCalledTimes(1);
  }

  it('runs a full scan when there is no token', async () => {
    await expectFullScan(await world(null));
  });

  it('falls back to a full scan when the token has expired', async () => {
    const w = await world('t1');
    w.client.getChanges = doubles.fn(async (_t: string): Promise<never> => { throw new SyncTokenExpiredError(); });

    await expectFullScan(w);
  });

  it('propagates any other failure of the token request', async () => {
    const w = await world('t1');
    w.client.getChanges = doubles.fn(async (_t: string): Promise<never> => { throw new NetworkError(503, 'unavailable'); });

    await expect(w.run()).rejects.toThrow(NetworkError);
    expect(w.obtainFullScanListing).not.toHaveBeenCalled();
  });

  it('reseeds and stops when the vault folder is missing', async () => {
    const w = await world(null);
    w.e.obtainFullScanListing = async () => { throw new RemoteRootMissingError(); };

    await w.run();

    expect(w.reseedFromLocal).toHaveBeenCalledTimes(1);
    expect(w.processLocalModifications).not.toHaveBeenCalled();
  });

  it('propagates any other listing failure', async () => {
    const w = await world(null);
    w.e.obtainFullScanListing = async () => { throw new NetworkError(503, 'unavailable'); };

    await expect(w.run()).rejects.toThrow(NetworkError);
    expect(w.reseedFromLocal).not.toHaveBeenCalled();
  });

  it('forgets the root ETag when the session ends with an error', async () => {
    const w = await world(null);
    w.e.processLocalModifications = async (_r: unknown, summary: SyncSessionSummary) => { summary.errorCount = 1; };

    await w.run();

    expect(w.stateDB.getRemoteRootEtag()).toBeNull();
  });
});
