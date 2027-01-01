// [SPEC:MWM-2] While "Wi-Fi only" blocks on cellular, every watch operation ends with zero side effects and one log line (docs/spec.md §5.7c).
import { describe, it, expect, doubles, type Mock } from '../../../testkit';
import { WatchOperations, WatchDeps } from '../../../../src/sync/watch/WatchOperations';
import { SyncJournal } from '../../../../src/sync/session/SyncJournal';
import { createMemoryCrashGuard } from '../../../../src/sync/session/CrashGuard';
import type { FileState } from '../../../../src/types';
import { noPluginPath } from '../../support/pluginPorts';

interface Harness {
  watch: WatchOperations;
  deps: WatchDeps;
  mocks: Record<string, Mock>;
  logs: string[];
  client: Record<string, Mock>;
}

function build(opts: { blocked: boolean; running?: boolean }): Harness {
  const logs: string[] = [];
  const tracked: FileState = {
    path: 'x', localHash: 'h', remoteId: 'h', idType: 'sha256',
    size: 999, mtime: 1, remoteFileId: 'f', isConflicted: false,
  };

  const client = {
    statFile: doubles.fn(async () => null),
    createDirectory: doubles.fn(async () => undefined),
    deleteCollection: doubles.fn(async () => undefined),
    moveFile: doubles.fn(async () => undefined),
  };
  const localAdapter = {
    stat: doubles.fn(async () => ({ size: 1, mtime: 2 })),
    readBinary: doubles.fn(async () => new TextEncoder().encode('z').buffer as ArrayBuffer),
  };
  const stateDB = {
    getFile: doubles.fn(() => tracked),
    deleteFile: doubles.fn(),
    getDir: doubles.fn(() => ({ path: 'd', remoteFileId: null })),
    setDir: doubles.fn(),
    deleteDir: doubles.fn(),
    requestSave: doubles.fn(),
    getLastSyncTime: doubles.fn(() => 0),
  };
  const historyStore = { save: doubles.fn(async () => undefined) };
  const statusBar = { setStatus: doubles.fn() };
  const journal = new SyncJournal({});
  const newSummary = doubles.spyOn(journal, 'newSummary');
  const recordError = doubles.spyOn(journal, 'recordError');
  const mergeBase = { record: doubles.fn(), drop: doubles.fn() };
  const transfer = { uploadFile: doubles.fn(async () => undefined) };
  const deletion = { deleteLocallyMissing: doubles.fn(async () => 'deleted') };
  const resolution = { dropCleanSnapshot: doubles.fn() };
  const isSystemExcluded = doubles.fn(() => false);
  const connect = doubles.fn(async () => ({ client, uploadStrategy: {} }));
  const renameTracker = doubles.fn(() => ({ applyLocalRename: doubles.fn(async () => undefined) }));
  const isSyncRunning = doubles.fn(() => opts.running === true);
  const isBlockedByWifiOnly = doubles.fn(() => opts.blocked);
  const processFile = doubles.fn(async () => undefined);
  const queueRetry = doubles.fn();
  const conflictEncounters = doubles.fn(() => 0);
  const logger = { log: doubles.fn(async (m: string) => { logs.push(m); }) };
  const notify = doubles.fn();

  const deps = {
    localAdapter, stateDB, historyStore, statusBar, journal, mergeBase, transfer, deletion, resolution,
    crashGuard: createMemoryCrashGuard(), maxRequestSizeMB: () => 0,
    isSystemExcluded, isPluginPath: noPluginPath, connect, renameTracker, isBlockedByWifiOnly, isSyncRunning, processFile,
    queueRetry, conflictEncounters, logger, notify,
  } as unknown as WatchDeps;

  // Every port that would leave a trace. isSystemExcluded, isBlockedByWifiOnly and logger.log are
  // left out on purpose: the gate itself is allowed (and required) to consult them.
  const mocks: Record<string, Mock> = {
    statFile: client.statFile,
    createDirectory: client.createDirectory,
    deleteCollection: client.deleteCollection,
    moveFile: client.moveFile,
    stat: localAdapter.stat,
    readBinary: localAdapter.readBinary,
    getFile: stateDB.getFile,
    deleteFile: stateDB.deleteFile,
    getDir: stateDB.getDir,
    setDir: stateDB.setDir,
    deleteDir: stateDB.deleteDir,
    requestSave: stateDB.requestSave,
    getLastSyncTime: stateDB.getLastSyncTime,
    historySave: historyStore.save,
    setStatus: statusBar.setStatus,
    newSummary: newSummary as unknown as Mock,
    recordError: recordError as unknown as Mock,
    mergeBaseRecord: mergeBase.record,
    mergeBaseDrop: mergeBase.drop,
    uploadFile: transfer.uploadFile,
    deleteLocallyMissing: deletion.deleteLocallyMissing,
    dropCleanSnapshot: resolution.dropCleanSnapshot,
    connect,
    renameTracker,
    isSyncRunning,
    processFile,
    queueRetry,
    conflictEncounters,
    notify,
  };

  return { watch: new WatchOperations(deps), deps, mocks, logs, client };
}

const OPS: Array<[string, (w: WatchOperations) => Promise<void>, string]> = [
  ['sync', w => w.syncSingleFile('a.md'),
    'watch: skipped sync a.md — Wi-Fi only is on and the connection is cellular'],
  ['delete', w => w.deleteSingleFile('a.md'),
    'watch: skipped delete a.md — Wi-Fi only is on and the connection is cellular'],
  ['rename', w => w.renameSingleFile('a.md', 'b.md'),
    'watch: skipped rename a.md → b.md — Wi-Fi only is on and the connection is cellular'],
  ['folder-create', w => w.createSingleFolder('d'),
    'watch: skipped folder-create d — Wi-Fi only is on and the connection is cellular'],
  ['folder-delete', w => w.deleteSingleFolder('d'),
    'watch: skipped folder-delete d — Wi-Fi only is on and the connection is cellular'],
  ['folder-rename', w => w.renameSingleFolder('d', 'e'),
    'watch: skipped folder-rename d → e — Wi-Fi only is on and the connection is cellular'],
];

describe('[SPEC:MWM-2] watch mode honours "Wi-Fi only" on cellular', () => {
  it.each(OPS)('[SPEC:MWM-2] blocked: %s has zero side effects', async (_name, run, expectedLog) => {
    const { watch, deps, mocks, logs } = build({ blocked: true });

    await run(watch);

    for (const [name, mock] of Object.entries(mocks)) {
      // The named form first, so a failure says WHICH port was touched.
      expect({ name, calls: mock.mock.calls.length }).toEqual({ name, calls: 0 });
      expect(mock).not.toHaveBeenCalled();
    }
    expect(logs).toEqual([expectedLog]);
    expect(deps.notify).not.toHaveBeenCalled();
  });

  it.each(OPS)('[SPEC:MWM-2] not blocked: %s proceeds to the server', async (_name, run) => {
    const { watch, mocks, logs } = build({ blocked: false });

    await run(watch);

    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(logs.filter(l => l.startsWith('watch: skipped'))).toEqual([]);
  });

  it('[SPEC:MWM-2] a sync skipped during a full sync is not deferred', async () => {
    const { watch, deps, mocks } = build({ blocked: true, running: true });

    await watch.syncSingleFile('a.md');
    (deps.isBlockedByWifiOnly as Mock).mockReturnValue(false);
    (deps.isSyncRunning as Mock).mockReturnValue(false);
    await watch.drainPending();

    // Had the skip pushed the path into pendingPaths, the drain would now stat and connect.
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(mocks.stat).not.toHaveBeenCalled();
  });
});
