// [SPEC:WSF-7] Full sync exclusivity (docs/spec.md §5.7). While a full sync (syncManual) is running,
// `syncSingleFile` must not touch the network or the local filesystem: it only records the path (in-memory)
// and returns. Once the full sync completes, every recorded path is re-evaluated at least once, and recording
// a path more than once still yields exactly one re-evaluation. `deleteSingleFile` does NOTHING while a full
// sync runs (not even deferred): the running scan already detects local absence and propagates the deletion,
// so queuing it would risk a second delete.
// These tests drive the REAL SyncEngine (syncManual + syncSingleFile + deleteSingleFile) against a real
// StateDB (in-memory DataAdapter, same harness as untrackedBothSides.test.ts); only the WebDAV client and
// LocalAdapter are doubles. The full sync is held open by making the client's `getFiles` await a promise the
// test resolves explicitly (never a timer), giving a deterministic window in which `running === true`.
import { DataAdapter } from 'obsidian';
import { describe, it, expect, beforeEach, doubles } from '../../testkit';
import { SyncEngine } from '../../../src/sync/SyncEngine';
import { StateDB } from '../../../src/data/StateDB';
import { DEFAULT_SETTINGS, FileState, RemoteFileInfo } from '../../../src/types';

const enc = new TextEncoder();
const dec = new TextDecoder();
const toBuf = (s: string): ArrayBuffer => enc.encode(s).buffer as ArrayBuffer;
const PLUGIN_DIR = '.obsidian/plugins/nextcloud-sync';

function makeStateAdapter(): DataAdapter {
  const store: Record<string, string> = {};
  return {
    read: doubles.fn(async (p: string) => store[p] ?? ''),
    write: doubles.fn(async (p: string, d: string) => { store[p] = d; }),
    exists: doubles.fn(async (p: string) => p in store),
    remove: doubles.fn(async (p: string) => { delete store[p]; }),
    rename: doubles.fn(async (f: string, t: string) => { store[t] = store[f]; delete store[f]; }),
    stat: doubles.fn(), list: doubles.fn(), readBinary: doubles.fn(), writeBinary: doubles.fn(),
  } as unknown as DataAdapter;
}

// In-memory local vault used only for the watch-mode single-file calls. `listVaultFiles` (the full sync's own
// scan) always reports empty so the full sync completes with an empty plan: the point is the exclusivity
// gate, not full-sync classification.
function makeLocalAdapter(files: Record<string, string>) {
  return {
    files,
    listVaultFiles: doubles.fn(() => [] as Array<{ path: string; size: number; mtime: number }>),
    stat: doubles.fn(async (p: string) =>
      (p in files ? { size: enc.encode(files[p]).length, mtime: 1_000 } : null)),
    exists: doubles.fn(async (p: string) => p in files),
    read: doubles.fn(async (p: string) => files[p] ?? ''),
    readBinary: doubles.fn(async (p: string) => toBuf(files[p] ?? '')),
    atomicWrite: doubles.fn(async (p: string, d: string) => { files[p] = d; }),
    atomicWriteBinary: doubles.fn(async (p: string, d: ArrayBuffer) => { files[p] = dec.decode(d); }),
    writeBinary: doubles.fn(async (p: string, d: ArrayBuffer) => { files[p] = dec.decode(d); }),
    remove: doubles.fn(async (p: string) => { delete files[p]; }),
  };
}

// Builds a real SyncEngine wired to a real StateDB and a WebDAV client whose `getFiles` (the first network
// call of the empty-state full sync) stays pending until `releaseFullSync()` is invoked, giving a
// deterministic window in which the engine's private `running` flag is true.
async function buildEngine(files: Record<string, string> = {}) {
  const stateDB = new StateDB(makeStateAdapter(), PLUGIN_DIR, 'dev1');
  await stateDB.load();
  const localAdapter = makeLocalAdapter(files);

  let releaseFullSync!: () => void;
  const gate = new Promise<void>((resolve) => { releaseFullSync = resolve; });
  const getFiles = doubles.fn(async (): Promise<RemoteFileInfo[]> => { await gate; return []; });
  const getSyncToken = doubles.fn(async (): Promise<string | null> => null);
  const statFile = doubles.fn(async (): Promise<RemoteFileInfo | null> => null);
  const uploadFile = doubles.fn(async () => undefined);
  const deleteFile = doubles.fn(async () => undefined);
  const client = { getFiles, getSyncToken, statFile, uploadFile, deleteFile };
  const createClient = doubles.fn(async () => ({ client, features: { isNextcloud: false } }));
  const statusBar = { setStatus: doubles.fn(), setSyncComplete: doubles.fn(), setProgress: doubles.fn() };

  const engine = new SyncEngine({
    app: {}, settings: { ...DEFAULT_SETTINGS, syncOnWifiOnly: false },
    localAdapter, stateDB, statusBar, webdavFactory: { createClient },
    pluginDir: PLUGIN_DIR, configDir: '.obsidian',
  } as never);

  return { engine, stateDB, localAdapter, client, releaseFullSync };
}

// Seeds a tracked FileState so `deleteSingleFile` treats the path as a known deletion candidate.
function trackFile(stateDB: StateDB, path: string, body: string): void {
  const fs: FileState = {
    path, localHash: 'h', remoteId: 'h', idType: 'sha256',
    size: enc.encode(body).length, mtime: 1_000, remoteFileId: 'f1', isConflicted: false,
  };
  stateDB.setFile(fs);
}

describe('[SPEC:WSF-7] C-5 — full sync exclusivity for watch-mode single-file ops', () => {
  beforeEach(() => {
    // testEnvironment is 'node'; isBlockedByWifiOnly reads navigator.connection. syncOnWifiOnly=false
    // short-circuits before it, but guard the global so environments without `navigator` don't throw.
    (globalThis as { navigator?: unknown }).navigator ??= {};
  });

  it('defers syncSingleFile while a full sync is running — no network I/O, no local read', async () => {
    const { engine, stateDB, localAdapter, client, releaseFullSync } = await buildEngine({ 'note.md': 'local body' });

    const fullSyncDone = engine.syncManual({ manual: true }); // running becomes true synchronously
    await engine.syncSingleFile('note.md');

    expect(localAdapter.stat).not.toHaveBeenCalled();
    expect(localAdapter.readBinary).not.toHaveBeenCalled();
    expect(client.statFile).not.toHaveBeenCalled();

    releaseFullSync();
    await fullSyncDone; // this also drains the deferred path — flush its resulting requestSave() timer
    await stateDB.flush();
  });

  it('re-evaluates a deferred path once the full sync completes', async () => {
    const { engine, stateDB, client, releaseFullSync } = await buildEngine({ 'note.md': 'local body' });

    const fullSyncDone = engine.syncManual({ manual: true });
    await engine.syncSingleFile('note.md'); // deferred: queued, not run
    expect(client.statFile).not.toHaveBeenCalled();

    releaseFullSync(); // let the full sync finish
    await fullSyncDone;

    expect(client.statFile).toHaveBeenCalledWith('note.md');
    await stateDB.flush(); // drain the debounced requestSave() timer the upload triggered
  });

  it('coalesces repeated defers of the same path into a single re-evaluation', async () => {
    const { engine, stateDB, client, releaseFullSync } = await buildEngine({ 'note.md': 'local body' });

    const fullSyncDone = engine.syncManual({ manual: true });
    await engine.syncSingleFile('note.md');
    await engine.syncSingleFile('note.md'); // queued again — must not double the re-evaluation
    await engine.syncSingleFile('note.md');

    releaseFullSync();
    await fullSyncDone;

    // Two reads, not one: one re-evaluation of the deferred path, plus the post-upload re-read. This harness
    // reports `isNextcloud: false`, so the upload has to ask the server what identity it now holds rather than
    // assuming the checksum it sent came back. Three defers that failed to coalesce would show as six.
    expect(client.statFile).toHaveBeenCalledTimes(2);
    expect(client.statFile).toHaveBeenCalledWith('note.md');
    await stateDB.flush();
  });

  it('re-evaluates two distinct deferred paths independently after the full sync completes', async () => {
    const { engine, stateDB, client, releaseFullSync } = await buildEngine({ 'note.md': 'a', 'other.md': 'b' });

    const fullSyncDone = engine.syncManual({ manual: true });
    await engine.syncSingleFile('note.md');
    await engine.syncSingleFile('other.md');

    releaseFullSync();
    await fullSyncDone;

    expect(client.statFile).toHaveBeenCalledWith('note.md');
    expect(client.statFile).toHaveBeenCalledWith('other.md');
    await stateDB.flush();
  });

  it('does not throw when a re-evaluated path has since vanished locally', async () => {
    const { engine, localAdapter, client, releaseFullSync } = await buildEngine({ 'note.md': 'local body' });

    const fullSyncDone = engine.syncManual({ manual: true });
    await engine.syncSingleFile('note.md'); // deferred while the file still exists

    // The file is removed locally before the deferred re-evaluation runs (e.g. the user deleted it
    // mid-sync). The re-evaluation must see it as gone and no-op — not throw.
    delete localAdapter.files['note.md'];

    releaseFullSync();
    await expect(fullSyncDone).resolves.toBeUndefined();

    // stat() is consulted during the re-evaluation (proving it ran) and reports "gone", so the
    // classification never reaches the network.
    expect(localAdapter.stat).toHaveBeenCalledWith('note.md');
    expect(client.statFile).not.toHaveBeenCalled();
  });

  it('deleteSingleFile does nothing while a full sync is running and leaves StateDB tracking untouched', async () => {
    // 'tracked.md' is tracked in StateDB but absent from the local vault (files: {}): the real-world trigger for
    // a watch-mode deleteSingleFile call. The running full sync's own absence-detection is expected to pick it
    // up; the SKIPPED deleteSingleFile call must contribute nothing extra (no client call, no StateDB mutation,
    // no deferral), which is not the same as the delete never happening.
    const { engine, stateDB, client, releaseFullSync } = await buildEngine();
    trackFile(stateDB, 'tracked.md', 'server body');
    const before = stateDB.getFile('tracked.md');

    const fullSyncDone = engine.syncManual({ manual: true });
    await engine.deleteSingleFile('tracked.md');

    // The skipped call itself made no client calls and mutated no state...
    expect(client.statFile).not.toHaveBeenCalled();
    expect(client.deleteFile).not.toHaveBeenCalled();
    expect(stateDB.getFile('tracked.md')).toEqual(before); // neither dropped nor re-queued

    // The scan does not delete a path just because the listing lacks it; it asks the server first, so the world
    // has to say what the server holds. Here: still there and byte-identical to our base, which makes the
    // deletion provably the user's.
    client.statFile.mockResolvedValue({
      path: 'tracked.md', fileId: 'f1', checksum: 'h', etag: null, size: 11, lastModified: 0,
    });

    releaseFullSync();
    await fullSyncDone;

    // ...and the running scan (not the skipped call) is the sole actor: exactly one delete, no
    // duplicate from a queued watch-mode retry (deleteSingleFile never queues).
    expect(client.deleteFile).toHaveBeenCalledTimes(1);
    expect(client.deleteFile).toHaveBeenCalledWith('tracked.md', 'h');
  });
});
