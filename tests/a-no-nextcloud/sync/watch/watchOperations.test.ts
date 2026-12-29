// Direct tests for WatchOperations. Only the crash guard cases carry a [SPEC:...] tag (CGD-5, docs/spec.md §9.4c);
// WSF-* and the watch folder clauses stay with the engine-level suites (docs/spec.md §5.7). Two properties carry
// most of the risk.
// During a full sync an EDIT is deferred and re-evaluated afterwards while a DELETE is dropped outright: the
// running scan would miss a late edit but already propagates a tracked path that vanished locally, so
// queuing a delete risks a second one. Getting either backwards loses data.
// Notifications: watch mode runs unattended, so it stays silent for routine outcomes and speaks up when a
// resolution discarded one side. A conflict settled deterministically shows up in NO summary counter, which
// is the most destructive case.
import { describe, it, expect } from '../../../testkit';
import { WatchOperations, WatchDeps } from '../../../../src/sync/watch/WatchOperations';
import { SyncJournal } from '../../../../src/sync/session/SyncJournal';
import { MergeBaseRecorder } from '../../../../src/sync/session/MergeBaseRecorder';
import { TransferService } from '../../../../src/sync/transfer/TransferService';
import { DeletionService } from '../../../../src/sync/deletion/DeletionService';
import { ResolutionService } from '../../../../src/sync/resolution/ResolutionService';
import { RenameTracker } from '../../../../src/sync/RenameTracker';
import { CrashGuard, crashGuardPath, createMemoryCrashGuard } from '../../../../src/sync/session/CrashGuard';
import type { CrashGuardDeps } from '../../../../src/sync/session/CrashGuard';
import { FileState, RemoteFileInfo, SyncSessionSummary, NetworkError } from '../../../../src/types';
import type { CrashEntry } from '../../../../src/types';
import { sha256 } from '../../../../src/util/hash';
import { IWebDAVClient } from '../../../../src/network/IWebDAVClient';
import { IUploadStrategy } from '../../../../src/sync/upload/IUploadStrategy';
import { noPluginPath } from '../../support/pluginPorts';

const remote = (over: Partial<RemoteFileInfo> = {}): RemoteFileInfo => ({
  path: 'note.md', fileId: 'fid', checksum: null, etag: '"e"', size: 10, lastModified: 2000, ...over,
});

const tracked = (over: Partial<FileState> = {}): FileState => ({
  path: 'note.md', localHash: 'h', remoteId: 'r', idType: 'etag', size: 10, mtime: 1000,
  remoteFileId: 'fid', isConflicted: false, ...over,
});

interface Opts {
  running?: boolean;
  localContent?: string | null;
  // The size `stat` reports, when it should differ from the content's length (a large file without its bytes).
  localSize?: number;
  // Signature recorded in the state DB, or undefined for an untracked file.
  base?: FileState;
  // What statFile returns; null ⇒ not on the server.
  onServer?: RemoteFileInfo | null;
  trackedDirs?: string[];
  // Let processFile mutate the summary so the notification rules can be driven.
  processFile?: (r: RemoteFileInfo, s: SyncSessionSummary) => Promise<void>;
  conflicts?: () => number;
  failRename?: boolean;
  failFolderDelete?: boolean;
  // Evaluated at each server call and each read, so a test can see what the crash guard's state file held then.
  mark?: () => unknown;
}

type TraceOp = 'statFile' | 'readBinary' | 'uploadFile';

function build(o: Opts = {}, over: Partial<WatchDeps> = {}) {
  const calls = {
    processed: [] as string[],
    uploaded: [] as string[],
    deleted: [] as string[],
    deleteFile: [] as string[],
    setDir: [] as string[],
    deleteDir: [] as string[],
    droppedBase: [] as string[],
    droppedSnap: [] as string[],
    stats: [] as string[],
    history: [] as string[],
    retries: [] as string[],
    status: [] as string[],
    notices: [] as string[],
    saves: 0,
    createDirectory: [] as string[],
    deleteCollection: [] as string[],
    move: [] as Array<[string, string]>,
    renames: [] as Array<[string, string]>,
    statCalls: 0,
    readCalls: 0,
    // Server calls and reads in the order they happened, each with `o.mark()` at that moment.
    trace: [] as Array<{ op: TraceOp; mark: unknown }>,
    summaries: [] as SyncSessionSummary[],
  };
  const traced = (op: TraceOp): void => { calls.trace.push({ op, mark: o.mark?.() ?? null }); };

  const client = {
    statFile: async (p: string) => {
      calls.stats.push(p);
      traced('statFile');
      return o.onServer === undefined ? remote({ path: p }) : o.onServer;
    },
    createDirectory: async (p: string) => { calls.createDirectory.push(p); },
    deleteCollection: async (p: string) => {
      if (o.failFolderDelete) throw new Error('boom');
      calls.deleteCollection.push(p);
    },
    moveFile: async (a: string, b: string) => { calls.move.push([a, b]); },
  } as unknown as IWebDAVClient;

  const journal = new SyncJournal({});
  const newSummary = journal.newSummary.bind(journal);
  Object.assign(journal, {
    recordHistory: (p: string, op: string) => { calls.history.push(`${op}:${p}`); },
    newSummary: () => { const s = newSummary(); calls.summaries.push(s); return s; },
  });

  const deps: WatchDeps = {
    localAdapter: {
      stat: async () => {
        calls.statCalls++;
        return o.localContent == null ? null : { size: o.localSize ?? o.localContent.length, mtime: 1000 };
      },
      readBinary: async () => {
        calls.readCalls++;
        traced('readBinary');
        return new TextEncoder().encode(o.localContent ?? '').buffer;
      },
    } as unknown as WatchDeps['localAdapter'],
    stateDB: {
      getFile: () => o.base,
      deleteFile: (p: string) => { calls.deleteFile.push(p); },
      getDir: (p: string) => (o.trackedDirs?.includes(p) ? { path: p, remoteFileId: null } : undefined),
      setDir: (d: { path: string }) => { calls.setDir.push(d.path); },
      deleteDir: (p: string) => { calls.deleteDir.push(p); },
      requestSave: () => { calls.saves++; },
      getLastSyncTime: () => 0,
    } as unknown as WatchDeps['stateDB'],
    historyStore: { save: async () => { /* noop */ } } as unknown as WatchDeps['historyStore'],
    statusBar: { setStatus: (s: string) => { calls.status.push(s); } } as unknown as WatchDeps['statusBar'],
    journal,
    mergeBase: {
      record: () => { /* noop */ },
      recordBytes: () => { /* noop */ },
      drop: (p: string) => { calls.droppedBase.push(p); },
    } as unknown as MergeBaseRecorder,
    transfer: {
      uploadFile: async (_c: unknown, _u: unknown, p: string) => { traced('uploadFile'); calls.uploaded.push(p); },
    } as unknown as TransferService,
    deletion: {
      // Watch and the full scan share one guarded deletion. What it does with the path (probe, prove, forget) is
      // DeletionService's business and is tested there; here watch only hands the path over.
      deleteLocallyMissing: async (_c: unknown, p: string) => {
        calls.deleted.push(p);
        return 'deleted' as const;
      },
    } as unknown as DeletionService,
    resolution: {
      dropCleanSnapshot: (p: string) => { calls.droppedSnap.push(p); },
    } as unknown as ResolutionService,
    crashGuard: createMemoryCrashGuard(),
    maxRequestSizeMB: () => 0,
    isSystemExcluded: () => false,
    isPluginPath: noPluginPath,
    connect: async () => ({ client, uploadStrategy: {} as unknown as IUploadStrategy }),
    renameTracker: () => ({
      applyLocalRename: async (a: string, b: string) => {
        if (o.failRename) throw new Error('boom');
        calls.renames.push([a, b]);
      },
    }) as unknown as RenameTracker,
    isBlockedByWifiOnly: () => false,
    isSyncRunning: () => o.running === true,
    processFile: async (r: RemoteFileInfo, s: SyncSessionSummary) => {
      calls.processed.push(r.path);
      await o.processFile?.(r, s);
    },
    queueRetry: (p: string) => { calls.retries.push(p); },
    conflictEncounters: o.conflicts ?? (() => 0),
    notify: (m: string) => { calls.notices.push(m); },
    ...over,
  };

  return { watch: new WatchOperations(deps), calls };
}

describe('WatchOperations.syncSingleFile — never alongside a full sync', () => {
  it('defers the path instead of racing the running scan', async () => {
    const { watch, calls } = build({ running: true, localContent: 'x' });
    await watch.syncSingleFile('note.md');
    expect(calls.processed).toEqual([]);
    expect(calls.statCalls).toBe(0); // it does not even look at the file
  });

  it('re-evaluates deferred paths once the run finishes', async () => {
    let running = true;
    const { watch, calls } = build({ localContent: 'new body' }, { isSyncRunning: () => running });
    await watch.syncSingleFile('a.md');
    await watch.syncSingleFile('b.md');
    expect(calls.processed).toEqual([]);
    running = false;
    await watch.drainPending();
    expect(calls.processed).toEqual(['a.md', 'b.md']);
  });

  it('drains only once — a second drain has nothing left', async () => {
    let running = true;
    const { watch, calls } = build({ localContent: 'x' }, { isSyncRunning: () => running });
    await watch.syncSingleFile('a.md');
    running = false;
    await watch.drainPending();
    await watch.drainPending();
    expect(calls.processed).toEqual(['a.md']);
  });
});

describe('WatchOperations.syncSingleFile — deciding whether a round-trip is worth it', () => {
  it('returns without touching the network when the stat signature says unchanged', async () => {
    const { watch, calls } = build({
      localContent: '0123456789',
      base: tracked({ localMtime: 1000, localSize: 10 }),
    });
    await watch.syncSingleFile('note.md');
    expect(calls.readCalls).toBe(0); // the fast path answers before reading the file
    expect(calls.processed).toEqual([]);
  });

  it('returns when the content hashes the same as the recorded baseline (mtime-only touch)', async () => {
    const body = 'same body';
    const hash = await (await import('../../../../src/util/hash')).sha256(new TextEncoder().encode(body).buffer);
    const { watch, calls } = build({ localContent: body, base: tracked({ localHash: hash }) });
    await watch.syncSingleFile('note.md');
    expect(calls.readCalls).toBe(1); // it had to read to find out
    expect(calls.processed).toEqual([]);
  });

  it('hands a changed file to the full sync classifier rather than deciding itself', async () => {
    const { watch, calls } = build({ localContent: 'edited', base: tracked() });
    await watch.syncSingleFile('note.md');
    expect(calls.processed).toEqual(['note.md']);
    expect(calls.uploaded).toEqual([]); // no separate upload path
  });

  it('uploads as new when the file is not on the server at all', async () => {
    const { watch, calls } = build({ localContent: 'brand new', onServer: null });
    await watch.syncSingleFile('note.md');
    expect(calls.uploaded).toEqual(['note.md']);
    expect(calls.processed).toEqual([]);
  });

  it('[SPEC:CT-4] hands the upload a synthetic remote with creationTime 0 when the file is not on the server', async () => {
    const remotes: RemoteFileInfo[] = [];
    const transfer = {
      uploadFile: async (_c: unknown, _u: unknown, _p: string, _h: string, _r: string, _t: string, r: RemoteFileInfo) => { remotes.push(r); },
    } as unknown as TransferService;
    const { watch } = build({ localContent: 'brand new', onServer: null }, { transfer });
    await watch.syncSingleFile('note.md');
    expect(remotes).toHaveLength(1);
    expect(remotes[0].creationTime).toBe(0);
  });

  it('does nothing for an excluded path', async () => {
    const { watch, calls } = build({ localContent: 'x' }, { isSystemExcluded: () => true });
    await watch.syncSingleFile('.obsidian/plugins/other/main.js');
    expect(calls.statCalls).toBe(0);
  });

  it('does nothing when the file was deleted before the debounce fired', async () => {
    const { watch, calls } = build({ localContent: null });
    await watch.syncSingleFile('note.md');
    expect(calls.processed).toEqual([]);
  });

  it('queues a retry on a network failure, and only on a network failure', async () => {
    const net = build({
      localContent: 'x',
      processFile: () => { throw new NetworkError(500, '', 'PUT'); },
    });
    await net.watch.syncSingleFile('note.md');
    expect(net.calls.retries).toEqual(['note.md']);

    const local = build({
      localContent: 'x',
      processFile: () => { throw new Error('ENOENT'); },
    });
    await local.watch.syncSingleFile('note.md');
    expect(local.calls.retries).toEqual([]); // retrying a local I/O error just fails again
  });
});

// A file over the request ceiling is read and sent only while the crash guard has it marked, and a version that
// stopped the app twice is never read (docs/spec.md §9.4c, §5.7). 0.001 MB is 1048 bytes, so 5000 is over it.
describe('[SPEC:CGD-5] WatchOperations.syncSingleFile — a file over the request ceiling', () => {
  const CEILING_MB = 0.001;
  const OVER = 5000;
  const BODY = 'edited body';
  // Not on the server and the local file is 5000 bytes at mtime 1000: direction up, no remote ETag.
  const ENTRY: CrashEntry = { path: 'note.md', direction: 'up', version: `r=-;l=${OVER}:1000` };
  const STATE = crashGuardPath('plugin', 'device');

  // A guard over a Map, so a test can read what the state file holds at any moment and start from a seeded one.
  const adapterOver = (store: Map<string, string>): CrashGuardDeps['adapter'] => ({
    exists: async (p) => store.has(p),
    read: async (p) => store.get(p) ?? '',
    write: async (p, data) => { store.set(p, data); },
    remove: async (p) => { store.delete(p); },
  });
  const guardOver = (store: Map<string, string>): CrashGuard =>
    new CrashGuard({ adapter: adapterOver(store), pluginDir: 'plugin', deviceId: 'device', removeStagingFor: async () => undefined });
  const markIn = (store: Map<string, string>): unknown =>
    (JSON.parse(store.get(STATE) ?? '{"inFlight":null}') as { inFlight: CrashEntry | null }).inFlight;
  const crashesIn = (store: Map<string, string>): unknown =>
    (JSON.parse(store.get(STATE) ?? '{"crashes":[]}') as { crashes: unknown[] }).crashes;
  const opsOf = (calls: { trace: Array<{ op: TraceOp }> }): TraceOp[] => calls.trace.map((t) => t.op);
  const hashOfBody = (): Promise<string> => sha256(new TextEncoder().encode(BODY).buffer);

  it('[SPEC:CGD-5] does not read the file when the server has it: the classifier decides', async () => {
    const { watch, calls } = build(
      { localContent: BODY, localSize: OVER, base: tracked(), onServer: remote() },
      { maxRequestSizeMB: () => CEILING_MB },
    );
    await watch.syncSingleFile('note.md');
    expect(calls.readCalls).toBe(0);
    expect(opsOf(calls)).toEqual(['statFile']);
    expect(calls.processed).toEqual(['note.md']);
    expect(calls.uploaded).toEqual([]);
  });

  it('[SPEC:CGD-5] reads and sends a file the server lacks only after the server call, with the file marked', async () => {
    const store = new Map<string, string>();
    const { watch, calls } = build(
      { localContent: BODY, localSize: OVER, onServer: null, mark: () => markIn(store) },
      { maxRequestSizeMB: () => CEILING_MB, crashGuard: guardOver(store) },
    );
    await watch.syncSingleFile('note.md');
    // Nothing is read before the PROPFIND, and the read and the upload both happen under the mark.
    expect(calls.trace).toEqual([
      { op: 'statFile', mark: null },
      { op: 'readBinary', mark: ENTRY },
      { op: 'uploadFile', mark: ENTRY },
    ]);
    expect(calls.uploaded).toEqual(['note.md']);
    // The run ended without an exception: nothing is in flight and no stop is on record.
    expect(markIn(store)).toBeNull();
    expect(crashesIn(store)).toEqual([]);
  });

  it('[SPEC:CGD-5] leaves out a version that stopped the app twice: never read, recorded as skipped, not an error', async () => {
    const store = new Map<string, string>();
    store.set(STATE, JSON.stringify({ version: 1, inFlight: null, crashes: [{ ...ENTRY, count: 2 }] }));
    const guard = guardOver(store);
    await guard.load();
    const { watch, calls } = build(
      { localContent: BODY, localSize: OVER, onServer: null },
      { maxRequestSizeMB: () => CEILING_MB, crashGuard: guard },
    );
    await watch.syncSingleFile('note.md');
    expect(calls.readCalls).toBe(0);
    expect(calls.uploaded).toEqual([]);
    expect(opsOf(calls)).toEqual(['statFile']);
    // Recorded through the journal's quarantine skip, so a manual sync counts it and an automatic one only logs.
    expect(calls.summaries).toHaveLength(1);
    expect([...calls.summaries[0].quarantinedPaths]).toEqual(['note.md']);
    expect(calls.summaries[0].errorCount).toBe(0);
    // No notice, no retry, no state change; the count stays as it was.
    expect(calls.notices).toEqual([]);
    expect(calls.retries).toEqual([]);
    expect(calls.deleteFile).toEqual([]);
    expect(crashesIn(store)).toEqual([{ ...ENTRY, count: 2 }]);
    expect(markIn(store)).toBeNull();
  });

  it('[SPEC:CGD-5] still returns without an upload when the content turns out unchanged, with the mark cleared', async () => {
    const store = new Map<string, string>();
    const { watch, calls } = build(
      { localContent: BODY, localSize: OVER, onServer: null, base: tracked({ localHash: await hashOfBody() }), mark: () => markIn(store) },
      { maxRequestSizeMB: () => CEILING_MB, crashGuard: guardOver(store) },
    );
    await watch.syncSingleFile('note.md');
    expect(calls.trace).toEqual([
      { op: 'statFile', mark: null },
      { op: 'readBinary', mark: ENTRY },
    ]);
    expect(calls.uploaded).toEqual([]);
    expect(markIn(store)).toBeNull();
    expect(crashesIn(store)).toEqual([]);
  });

  it('[SPEC:CGD-5] keeps the stat signature fast path: an unchanged large file touches neither the file nor the server', async () => {
    const { watch, calls } = build(
      { localContent: BODY, localSize: OVER, base: tracked({ localMtime: 1000, localSize: OVER }) },
      { maxRequestSizeMB: () => CEILING_MB },
    );
    await watch.syncSingleFile('note.md');
    expect(calls.trace).toEqual([]);
    expect(calls.processed).toEqual([]);
    expect(calls.summaries).toEqual([]);
  });

  it('[SPEC:CGD-5] reads a file within the ceiling before the server call, as before, and does not mark it', async () => {
    const store = new Map<string, string>();
    const { watch, calls } = build(
      { localContent: BODY, base: tracked({ localHash: await hashOfBody() }), onServer: null },
      { maxRequestSizeMB: () => CEILING_MB, crashGuard: guardOver(store) },
    );
    await watch.syncSingleFile('note.md');
    // Unchanged content ends the cycle after the read, before any server call.
    expect(opsOf(calls)).toEqual(['readBinary']);
    expect(calls.stats).toEqual([]);
    expect(store.size).toBe(0);
  });

  it('[SPEC:CGD-5] uploads a new file within the ceiling after the read, with nothing marked', async () => {
    const store = new Map<string, string>();
    const { watch, calls } = build(
      { localContent: BODY, onServer: null, mark: () => markIn(store) },
      { maxRequestSizeMB: () => CEILING_MB, crashGuard: guardOver(store) },
    );
    await watch.syncSingleFile('note.md');
    expect(calls.trace).toEqual([
      { op: 'readBinary', mark: null },
      { op: 'statFile', mark: null },
      { op: 'uploadFile', mark: null },
    ]);
    expect(store.size).toBe(0);
  });

  it('[SPEC:CGD-5] reads a file of any size first when the ceiling is 0 (no ceiling)', async () => {
    const store = new Map<string, string>();
    const { watch, calls } = build(
      { localContent: BODY, localSize: OVER, base: tracked({ localHash: await hashOfBody() }), onServer: null },
      { maxRequestSizeMB: () => 0, crashGuard: guardOver(store) },
    );
    await watch.syncSingleFile('note.md');
    expect(opsOf(calls)).toEqual(['readBinary']);
    expect(calls.stats).toEqual([]);
    expect(store.size).toBe(0);
  });
});

describe('WatchOperations.deleteSingleFile', () => {
  it('DROPS the deletion during a full sync instead of deferring it', async () => {
    // The asymmetry with syncSingleFile is deliberate: the running scan already propagates a tracked
    // path that is gone locally, so queuing this would risk a second delete.
    const { watch, calls } = build({ running: true, base: tracked() });
    await watch.deleteSingleFile('note.md');
    expect(calls.deleted).toEqual([]);
    expect(calls.deleteFile).toEqual([]);
  });

  it('does nothing for an untracked file — it was never on the server', async () => {
    const { watch, calls } = build({ base: undefined });
    await watch.deleteSingleFile('note.md');
    expect(calls.deleted).toEqual([]);
  });

  it('runs the SAME guarded deletion the full sync uses', async () => {
    const { watch, calls } = build({ base: tracked() });
    await watch.deleteSingleFile('note.md');
    expect(calls.deleted).toEqual(['note.md']); // not a blind DELETE
  });

  // The "already gone on the server" cleanup lives in DeletionService, where the full scan reaches it too
  // (GDP-15). Watch keeps only its own concerns (the path lock, the full-sync exclusion, the coalesced save),
  // which is what is checked here.
  it('hands the path to the shared deletion instead of probing the server itself', async () => {
    const { watch, calls } = build({ base: tracked(), onServer: null });
    await watch.deleteSingleFile('note.md');
    expect(calls.deleted).toEqual(['note.md']);
    expect(calls.stats).toEqual([]); // watch no longer probes; the shared deletion does
    expect(calls.deleteFile).toEqual([]); // the state row is DeletionService's to drop
  });
});

describe('WatchOperations — folder operations (feature 046)', () => {
  it('creates a folder on the remote and tracks it', async () => {
    const { watch, calls } = build();
    await watch.createSingleFolder('New');
    expect(calls.createDirectory).toEqual(['New']);
    expect(calls.setDir).toEqual(['New']);
  });

  it('does not propagate the deletion of an untracked folder', async () => {
    const { watch, calls } = build({ trackedDirs: [] });
    await watch.deleteSingleFolder('Never');
    expect(calls.deleteCollection).toEqual([]);
  });

  it('deletes a tracked folder and drops its tracking', async () => {
    const { watch, calls } = build({ trackedDirs: ['Old'] });
    await watch.deleteSingleFolder('Old');
    expect(calls.deleteCollection).toEqual(['Old']);
    expect(calls.deleteDir).toEqual(['Old']);
  });

  it('KEEPS the tracking when the remote delete failed', async () => {
    // Dropping it would make the next sync re-create the folder locally.
    const { watch, calls } = build({ trackedDirs: ['Old'], failFolderDelete: true });
    await watch.deleteSingleFolder('Old');
    expect(calls.deleteDir).toEqual([]);
  });

  it('moves a folder and re-tracks it under the new path', async () => {
    const { watch, calls } = build();
    await watch.renameSingleFolder('Old', 'New');
    expect(calls.move).toEqual([['Old', 'New']]);
    expect(calls.deleteDir).toEqual(['Old']);
    expect(calls.setDir).toEqual(['New']);
  });

  it('renames a file through the rename tracker', async () => {
    const { watch, calls } = build();
    await watch.renameSingleFile('a.md', 'b.md');
    expect(calls.renames).toEqual([['a.md', 'b.md']]);
  });

  it('swallows a rename failure rather than surfacing it — the next sync converges', async () => {
    const { watch, calls } = build({ failRename: true });
    await expect(watch.renameSingleFile('a.md', 'b.md')).resolves.toBeUndefined();
    expect(calls.renames).toEqual([]);
  });

  it('skips a folder operation only when BOTH sides of a rename are excluded', async () => {
    const { watch, calls } = build({}, { isSystemExcluded: (p) => p === 'Old' });
    await watch.renameSingleFolder('Old', 'Visible');
    expect(calls.move).toEqual([['Old', 'Visible']]); // moving INTO scope still propagates
  });
});

describe('WatchOperations — the notification rule', () => {
  async function outcome(mutate: (s: SyncSessionSummary) => void, conflicts = () => 0) {
    const { watch, calls } = build({
      localContent: 'edited', base: tracked(), conflicts,
      processFile: async (_r, s) => { mutate(s); },
    });
    await watch.syncSingleFile('note.md');
    return calls.notices;
  }

  it('says nothing about a routine upload or download', async () => {
    expect(await outcome((s) => { s.uploadedCount++; })).toEqual([]);
    expect(await outcome((s) => { s.downloadedCount++; })).toEqual([]);
  });

  it('reports a failure', async () => {
    expect((await outcome((s) => { s.errorCount++; }))[0]).toContain('Sync failed');
  });

  it('reports a conflict that left both versions in the note', async () => {
    expect((await outcome((s) => { s.conflictedCount++; }))[0]).toContain('Conflict in');
  });

  it('reports a merge', async () => {
    expect((await outcome((s) => { s.mergedCount++; }))[0]).toContain('Merged remote changes');
  });

  it('reports a conflict settled deterministically, which no counter records', async () => {
    // This is the case where one side's content was dropped outright. Notifying only on
    // merged/conflicted would stay silent about the most destructive resolution of all.
    let n = 0;
    const notices = await outcome((s) => { s.uploadedCount++; n = 1; }, () => n);
    expect(notices[0]).toContain('changed on both sides');
  });

  it('prefers the failure message when a run both failed and conflicted', async () => {
    const notices = await outcome((s) => { s.errorCount++; s.conflictedCount++; });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('Sync failed');
  });
});

describe('WatchOperations — the status bar', () => {
  it('shows activity for the duration of an operation and returns to idle', async () => {
    const { watch, calls } = build({ localContent: 'edited', base: tracked() });
    await watch.syncSingleFile('note.md');
    expect(calls.status).toEqual(['syncing', 'idle']);
  });

  it('leaves the status alone while a full sync owns it', async () => {
    // The status is set before the running check for a delete, so drive it through a folder op.
    const { watch, calls } = build({ running: true, trackedDirs: ['Old'] });
    await watch.deleteSingleFolder('Old');
    expect(calls.status).toEqual([]);
  });
});

describe('[SPEC:CPS-7] watch never handles plugin paths', () => {
  const isPluginPath = (p: string) => p.startsWith('.obsidian/plugins');
  const PLUGIN = '.obsidian/plugins/p/main.js';
  const PLUGIN_DIR = '.obsidian/plugins/p';

  function guarded() {
    let connects = 0;
    const connect = async () => { connects++; return { client: {} as unknown as IWebDAVClient, uploadStrategy: {} as unknown as IUploadStrategy }; };
    const built = build({ localContent: 'x', trackedDirs: [PLUGIN_DIR, 'Old'] }, { isPluginPath, connect });
    const untouched = () => {
      const c = built.calls;
      expect(connects).toBe(0);
      expect([c.statCalls, c.readCalls, c.saves]).toEqual([0, 0, 0]);
      expect([c.processed, c.uploaded, c.deleted, c.deleteFile, c.setDir, c.deleteDir, c.stats, c.history,
        c.createDirectory, c.deleteCollection, c.move, c.renames, c.droppedBase, c.droppedSnap]).toEqual(
        Array.from({ length: 14 }, () => []));
    };
    return { watch: built.watch, untouched };
  }

  it('syncSingleFile ignores a plugin file', async () => {
    const { watch, untouched } = guarded();
    await watch.syncSingleFile(PLUGIN);
    untouched();
  });

  it('deleteSingleFile ignores a plugin file', async () => {
    const { watch, untouched } = guarded();
    await watch.deleteSingleFile(PLUGIN);
    untouched();
  });

  it('renameSingleFile ignores a rename whose old path is a plugin path', async () => {
    const { watch, untouched } = guarded();
    await watch.renameSingleFile(PLUGIN, 'notes/a.js');
    untouched();
  });

  it('renameSingleFile ignores a rename whose new path is a plugin path', async () => {
    const { watch, untouched } = guarded();
    await watch.renameSingleFile('notes/a.js', PLUGIN);
    untouched();
  });

  it('createSingleFolder ignores a plugin folder', async () => {
    const { watch, untouched } = guarded();
    await watch.createSingleFolder(PLUGIN_DIR);
    untouched();
  });

  it('deleteSingleFolder ignores a tracked plugin folder', async () => {
    const { watch, untouched } = guarded();
    await watch.deleteSingleFolder(PLUGIN_DIR);
    untouched();
  });

  it('renameSingleFolder ignores a rename whose old path is a plugin path', async () => {
    const { watch, untouched } = guarded();
    await watch.renameSingleFolder(PLUGIN_DIR, 'Old2');
    untouched();
  });

  it('renameSingleFolder ignores a rename whose new path is a plugin path', async () => {
    const { watch, untouched } = guarded();
    await watch.renameSingleFolder('Old', '.obsidian/plugins/q');
    untouched();
  });
});
