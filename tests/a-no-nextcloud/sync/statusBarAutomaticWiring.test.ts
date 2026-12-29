// [SPEC:NQT-7] [SPEC:NQT-8] The real SyncEngine and WatchOperations tell the status bar whether a sync is
// automatic (docs/spec.md §11), so a mobile toast stays hidden until a sync has something worth reporting.
//
// Drives the REAL SyncEngine against a real StateDB (in-memory DataAdapter); only the WebDAV client and
// LocalAdapter are test doubles. The harness is copied from watchWifiOnlyWiring.test.ts (it is not exported there).
import { DataAdapter } from 'obsidian';
import { describe, it, expect, doubles, type Mock } from '../../testkit';
import { SyncEngine } from '../../../src/sync/SyncEngine';
import { StateDB } from '../../../src/data/StateDB';
import { DEFAULT_SETTINGS, RemoteFileInfo } from '../../../src/types';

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

async function buildEngine(files: Record<string, string>) {
  const stateDB = new StateDB(makeStateAdapter(), PLUGIN_DIR, 'dev1');
  await stateDB.load();
  const localAdapter = makeLocalAdapter(files);

  const getFiles = doubles.fn(async (): Promise<RemoteFileInfo[]> => []);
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

  return { engine, stateDB, statusBar };
}

/** The arguments of the first `setStatus('syncing', …)` call, or undefined when there was none. */
function firstSyncingCall(setStatus: Mock): unknown[] | undefined {
  return setStatus.mock.calls.find((c) => c[0] === 'syncing');
}

describe('[SPEC:NQT-7] SyncEngine.syncManual tells the status bar whether the run is automatic', () => {
  it('[SPEC:NQT-7] syncManual() without arguments reports an automatic run', async () => {
    const { engine, stateDB, statusBar } = await buildEngine({});

    await engine.syncManual();

    expect(firstSyncingCall(statusBar.setStatus)).toEqual(['syncing', { automatic: true }]);
    await stateDB.flush();
  });

  it('[SPEC:NQT-7] syncManual({ manual: true }) reports a manual run', async () => {
    const { engine, stateDB, statusBar } = await buildEngine({});

    await engine.syncManual({ manual: true });

    expect(firstSyncingCall(statusBar.setStatus)).toEqual(['syncing', { automatic: false }]);
    await stateDB.flush();
  });
});

describe('[SPEC:NQT-8] WatchOperations reports a single-file sync as automatic', () => {
  it('[SPEC:NQT-8] syncSingleFile starts with setStatus("syncing", { automatic: true })', async () => {
    const { engine, stateDB, statusBar } = await buildEngine({ 'note.md': 'body' });

    await engine.syncSingleFile('note.md');

    expect(firstSyncingCall(statusBar.setStatus)).toEqual(['syncing', { automatic: true }]);
    await stateDB.flush(); // drain the debounced requestSave() timer an upload may have armed
  });
});
