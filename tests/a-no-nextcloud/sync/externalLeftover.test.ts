// [SPEC:EXT-7] Records about files outside the vault that an earlier version left on the device (docs/spec.md §9.3b):
// the sync state, merge base and clean sides are dropped at the start of a sync session with no server call, the crash
// guard drops only the external entries, and the sync history stays. Runs the real engine, stores and crash guard;
// only the server and the disk are doubles, and both answer for external paths, so a missing guard shows up as a call.
import type { DataAdapter } from 'obsidian';
// The mock classes take a path argument, which the real typings do not; the test setup maps 'obsidian' to the same module.
import { describe, it, expect, beforeEach, doubles, type Mock } from '../../testkit';
import { Notice, TFile, TFolder } from '../support/obsidian';
import { SyncEngine } from '../../../src/sync/SyncEngine';
import { CrashGuard } from '../../../src/sync/session/CrashGuard';
import { StateDB } from '../../../src/data/StateDB';
import { MergeBaseStore } from '../../../src/data/MergeBaseStore';
import { CleanSideStore } from '../../../src/data/CleanSideStore';
import { SyncHistoryStore } from '../../../src/data/SyncHistoryStore';
import {
  DEFAULT_SETTINGS, CrashEntry, CrashRecord, DavSyncSettings, RemoteDirInfo, RemoteFileInfo, SyncChanges,
  SyncSessionSummary,
} from '../../../src/types';
import { sha256 } from '../../../src/util/hash';
import { makeStateAdapter, PLUGIN_DIR } from '../support/engineHarness';
import { OVER, buildRangedWorld } from '../support/rangedWorld';

const MTIME = 1_000;
const ROOT = 'ROOT-1';

const EXT_FILE = 'file:/tmp/out/real.md';
const EXT_SLASH = '/file:/tmp/out/slash.md';
const EXT_DRIVE = 'file:C:/out/drive.md';
const EXT_FILES = [EXT_FILE, EXT_SLASH, EXT_DRIVE];
const EXT_DIRS = ['file:', 'file:/tmp', 'file:/tmp/out'];

const enc = new TextEncoder();
const dec = new TextDecoder();
const toBuf = (text: string): ArrayBuffer => enc.encode(text).buffer as ArrayBuffer;

// Deliberately not the production predicate, so the assertions do not depend on the code under test.
const isOutside = (value: unknown): boolean => typeof value === 'string' && /^[\\/]*file:/.test(value);

// ---------------------------------------------------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------------------------------------------------

// A converged one-note vault on a Nextcloud double whose root ETag never changes. The records about external files are
// seeded after the convergence, as if an earlier version had written them.
async function build(serverCopy: boolean) {
  // `local` holds vault files; `outside` holds real files that only a `file:` path reaches and that are never listed.
  const local = new Map<string, string>([['a.md', 'alpha']]);
  const outside = new Map<string, string>(EXT_FILES.map((p) => [p, 'real']));
  const remote = new Map<string, string>([['a.md', 'alpha']]);
  const remoteDirs = new Set<string>();

  const diskOf = (p: string): Map<string, string> => (isOutside(p) ? outside : local);
  const textOf = (p: string): string => diskOf(p).get(p) ?? '';
  const statOf = (p: string) =>
    (diskOf(p).has(p) ? { type: 'file' as const, ctime: MTIME, mtime: MTIME, size: enc.encode(textOf(p)).length } : null);
  const put = async (p: string, data: string): Promise<void> => { diskOf(p).set(p, data); };
  const putBinary = async (p: string, data: ArrayBuffer): Promise<void> => { diskOf(p).set(p, dec.decode(data)); };
  const drop = async (p: string): Promise<void> => { diskOf(p).delete(p); };
  const listRoot = async () => ({ files: [...local.keys()], folders: [] as string[] });

  const adapter = {
    stat: doubles.fn(async (p: string) => statOf(p)),
    list: doubles.fn(listRoot),
    exists: doubles.fn(async (p: string) => diskOf(p).has(p)),
    mkdir: doubles.fn(async (_p: string) => undefined),
    read: doubles.fn(async (p: string) => textOf(p)),
    readBinary: doubles.fn(async (p: string) => toBuf(textOf(p))),
    write: doubles.fn(put),
    writeBinary: doubles.fn(putBinary),
    remove: doubles.fn(drop),
    rmdir: doubles.fn(drop),
    trashSystem: doubles.fn(async (p: string) => { await drop(p); return true; }),
    trashLocal: doubles.fn(drop),
  };
  const localAdapter = {
    listVaultFiles: doubles.fn(() => [...local].map(([path, body]) =>
      ({ path, size: enc.encode(body).length, mtime: MTIME }))),
    list: doubles.fn(listRoot),
    stat: doubles.fn(async (p: string) => statOf(p)),
    exists: doubles.fn(async (p: string) => diskOf(p).has(p)),
    read: doubles.fn(async (p: string) => textOf(p)),
    readBinary: doubles.fn(async (p: string) => toBuf(textOf(p))),
    atomicWrite: doubles.fn(put),
    atomicWriteBinary: doubles.fn(putBinary),
    writeBinary: doubles.fn(putBinary),
    remove: doubles.fn(drop),
    ignore: doubles.fn(),
  };

  const remoteInfo = async (path: string, content: string): Promise<RemoteFileInfo> => ({
    path, fileId: `fid-${path}`, checksum: await sha256(toBuf(content)), etag: null,
    size: enc.encode(content).length, lastModified: MTIME,
  });
  const client = {
    getRootEtag: doubles.fn(async () => ROOT),
    getFiles: doubles.fn(async (_path?: string): Promise<RemoteFileInfo[]> =>
      Promise.all([...remote].map(([path, content]) => remoteInfo(path, content)))),
    getSyncToken: doubles.fn(async (): Promise<string | null> => null),
    getChanges: doubles.fn(async (_token?: string): Promise<SyncChanges> =>
      ({ modified: [], deleted: [], newSyncToken: 'tok-next' })),
    getDirectories: doubles.fn(async (_path?: string): Promise<RemoteDirInfo[]> =>
      [...remoteDirs].map((path) => ({ path, fileId: `did-${path}`, etag: null, lastModified: MTIME }))),
    remoteExists: doubles.fn(async (p: string) => remote.has(p) || remoteDirs.has(p)),
    statFile: doubles.fn(async (p: string): Promise<RemoteFileInfo | null> => {
      const content = remote.get(p);
      return content === undefined ? null : remoteInfo(p, content);
    }),
    downloadFile: doubles.fn(async (p: string) => toBuf(remote.get(p) ?? '')),
    uploadFile: doubles.fn(async (p: string, data?: unknown) => {
      remote.set(p, data instanceof ArrayBuffer ? dec.decode(data) : local.get(p) ?? '');
    }),
    deleteFile: doubles.fn(async (p: string): Promise<void> => { remote.delete(p); }),
    moveFile: doubles.fn(async (_from?: string, _to?: string) => undefined),
    createDirectory: doubles.fn(async (p: string): Promise<void> => { remoteDirs.add(p); }),
    deleteCollection: doubles.fn(async (p: string): Promise<void> => { remoteDirs.delete(p); }),
    isRemoteDirEmpty: doubles.fn(async (_p: string) => false),
    recalcChecksum: doubles.fn(async (_p?: string): Promise<string | null> => null),
  };

  const db = new StateDB(makeStateAdapter(), PLUGIN_DIR, 'dev-1');
  await db.load();
  const baseStore = new MergeBaseStore(makeStateAdapter(), PLUGIN_DIR, 'dev-1');
  const cleanSideStore = new CleanSideStore(makeStateAdapter(), PLUGIN_DIR, 'dev-1');
  const historyStore = new SyncHistoryStore(makeStateAdapter(), PLUGIN_DIR);
  const trashFile = doubles.fn(async (entry: { path: string }) => { await drop(entry.path); });

  const app = {
    vault: {
      adapter,
      // A `file:` path resolves to a file object too (Obsidian's external file).
      getAbstractFileByPath: (p: string): TFile | null => {
        const stat = statOf(p);
        return stat ? new TFile(p, { size: stat.size, mtime: MTIME }) : null;
      },
      getAllFolders: (includeRoot = false): TFolder[] => (includeRoot ? [new TFolder('/')] : []),
      getFiles: (): TFile[] => [...local].map(([p, body]) => new TFile(p, { size: body.length, mtime: MTIME })),
    },
    fileManager: { trashFile },
  };
  const settings: DavSyncSettings = { ...DEFAULT_SETTINGS, syncOnWifiOnly: false };
  const engine = new SyncEngine({
    app, settings, localAdapter, stateDB: db, baseStore, cleanSideStore, historyStore,
    statusBar: { setStatus: doubles.fn(), setSyncComplete: doubles.fn(), setProgress: doubles.fn() },
    webdavFactory: { createClient: doubles.fn(async () => ({ client, features: { isNextcloud: true } })) },
    pluginDir: PLUGIN_DIR, configDir: '.obsidian', pluginsAwaitingRestart: new Set<string>(),
  } as never);

  const flush = async (): Promise<void> => {
    await db.flush();
    await baseStore.flush();
    await cleanSideStore.flush();
  };
  const sync = async (): Promise<void> => { await engine.syncManual({ manual: true }); await flush(); };
  const summary = (): SyncSessionSummary => engine.getLastSessionSummary()!;

  // Converge the note first, so that the sessions under test have nothing to do but the leftover records.
  const hash = await sha256(toBuf('alpha'));
  db.setFile({
    path: 'a.md', localHash: hash, remoteId: hash, idType: 'sha256', size: 5, mtime: MTIME,
    remoteFileId: 'fid-a.md', isConflicted: false, localMtime: MTIME, localSize: 5, remoteMtime: MTIME,
  });
  await sync();

  baseStore.set('a.md', 'alpha');
  const extHash = await sha256(toBuf('real'));
  for (const path of EXT_FILES) {
    db.setFile({
      path, localHash: extHash, remoteId: extHash, idType: 'sha256', size: 4, mtime: MTIME,
      remoteFileId: `fid-${path}`, isConflicted: path === EXT_FILE, localMtime: MTIME, localSize: 4, remoteMtime: MTIME,
    });
    baseStore.set(path, 'real');
    cleanSideStore.set(path, {
      local: 'real', remote: 'server', localMtime: MTIME, remoteMtime: MTIME, localSize: 4, remoteSize: 6,
    });
    historyStore.record(path, 'uploaded');
  }
  for (const path of EXT_DIRS) db.setDir({ path, remoteFileId: `did-${path}` });
  if (serverCopy) {
    for (const dir of EXT_DIRS) remoteDirs.add(dir);
    for (const path of EXT_FILES) remote.set(path, 'server');
  }
  const serverExternal = (): [string, string][] => [...remote].filter(([p]) => isOutside(p)).sort();
  const serverBefore = serverExternal();
  for (const mock of [...Object.values(adapter), ...Object.values(localAdapter), ...Object.values(client), trashFile]) {
    mock.mockClear();
  }
  Notice.instances.length = 0;

  const outsideArgs = (mocks: Record<string, Mock>): string[] => Object.entries(mocks).flatMap(([name, fn]) =>
    fn.mock.calls.flatMap((args: unknown[]) => args.filter(isOutside).map((arg) => `${name}(${String(arg)})`)));
  // Every disk or server call that carried a path outside the vault.
  const outsideCalls = (): string[] => [
    ...outsideArgs(adapter),
    ...outsideArgs(localAdapter),
    ...outsideArgs(client as unknown as Record<string, Mock>),
    ...trashFile.mock.calls.map(([entry]) => entry.path).filter(isOutside).map((p) => `trashFile(${p})`),
  ];
  const remoteWrites = (): number => [
    client.createDirectory, client.deleteCollection, client.uploadFile, client.deleteFile, client.moveFile,
  ].reduce((n, fn) => n + fn.mock.calls.length, 0);
  const leftovers = () => ({
    files: db.getAllFiles().map((f) => f.path).filter(isOutside),
    dirs: db.getAllDirs().map((d) => d.path).filter(isOutside),
    mergeBase: EXT_FILES.filter((p) => baseStore.get(p) !== undefined),
    cleanSides: cleanSideStore.paths().filter(isOutside),
  });
  const externalHistory = (): string[] => historyStore.recent().map((e) => e.path).filter(isOutside).sort();

  // Nothing outside the vault was touched and the server copies are as they were.
  const expectOutsideUntouched = (): void => {
    expect(outsideCalls()).toEqual([]);
    expect([...outside]).toEqual(EXT_FILES.map((p) => [p, 'real']));
    expect(serverExternal()).toEqual(serverBefore);
    expect(client.deleteFile).not.toHaveBeenCalled();
    expect(client.deleteCollection).not.toHaveBeenCalled();
    expect(externalHistory()).toEqual([...EXT_FILES].sort());
    expect(baseStore.get('a.md')).toBe('alpha');
    expect(db.getFile('a.md')).toBeDefined();
  };

  return {
    db, client, local, remote, trashFile, engine, sync, flush, summary, remoteWrites, leftovers,
    expectOutsideUntouched,
  };
}

type Env = Awaited<ReturnType<typeof build>>;

const counts = (s: SyncSessionSummary) => ({
  uploaded: s.uploadedCount, downloaded: s.downloadedCount, deleted: s.deletedCount,
  merged: s.mergedCount, conflicted: s.conflictedCount, errors: s.errors.map((e) => `${e.path}: ${e.message}`),
  errorCount: s.errorCount,
});
const NOTHING = { uploaded: 0, downloaded: 0, deleted: 0, merged: 0, conflicted: 0, errors: [], errorCount: 0 };
const NO_LEFTOVERS = { files: [], dirs: [], mergeBase: [], cleanSides: [] };

function expectQuietSession(env: Env): void {
  expect(counts(env.summary())).toEqual(NOTHING);
  expect(env.remoteWrites()).toBe(0);
  expect(env.trashFile).not.toHaveBeenCalled();
  env.expectOutsideUntouched();
  expect(Notice.instances.map((n) => n.message)).toEqual([]);
}

const SERVER_CASES: [string, boolean][] = [['with a server copy', true], ['without a server copy', false]];

beforeEach(() => {
  Notice.instances.length = 0;
});

describe('[SPEC:EXT-7] sync state left by an earlier version', () => {
  it.each(SERVER_CASES)('[SPEC:EXT-7] is dropped by a full listing sync, %s', async (_name, serverCopy) => {
    const env = await build(serverCopy);
    for (let run = 1; run <= 2; run++) {
      env.db.setRemoteRootEtag(null);
      await env.sync();
      expect(env.leftovers()).toEqual(NO_LEFTOVERS);
      expectQuietSession(env);
    }
    expect(env.client.getFiles).toHaveBeenCalled();
  });

  it.each(SERVER_CASES)('[SPEC:EXT-7] is dropped by the root ETag short circuit, %s', async (_name, serverCopy) => {
    const env = await build(serverCopy);
    for (let run = 1; run <= 2; run++) {
      await env.sync();
      expect(env.leftovers()).toEqual(NO_LEFTOVERS);
      expectQuietSession(env);
    }
    expect(env.client.getFiles).not.toHaveBeenCalled();
  });

  it.each(SERVER_CASES)('[SPEC:EXT-7] converges after a session that failed to list, %s', async (_name, serverCopy) => {
    const env = await build(serverCopy);
    env.local.set('b.md', 'beta');
    env.db.setRemoteRootEtag(null);
    env.client.getFiles.mockRejectedValueOnce(new Error('network down'));

    await env.sync();
    expect(env.summary().errorCount).toBe(1);
    expect(env.leftovers()).toEqual(NO_LEFTOVERS);
    expect(env.remoteWrites()).toBe(0);
    env.expectOutsideUntouched();

    Notice.instances.length = 0;
    env.db.setRemoteRootEtag(null);
    await env.sync();
    expect(counts(env.summary())).toEqual({ ...NOTHING, uploaded: 1 });
    expect(env.remote.get('b.md')).toBe('beta');
    env.expectOutsideUntouched();

    env.client.uploadFile.mockClear();
    env.db.setRemoteRootEtag(null);
    await env.sync();
    expect(env.leftovers()).toEqual(NO_LEFTOVERS);
    expectQuietSession(env);
  });

  it.each(SERVER_CASES)('[SPEC:EXT-7] does not make the mirror act on external files, %s', async (_name, serverCopy) => {
    const env = await build(serverCopy);
    const plan = await env.engine.planRemoteMirror();
    expect(plan.ok).toBe(true);
    await env.engine.applyRemoteMirror(plan);
    await env.flush();
    expect(env.remoteWrites()).toBe(0);
    expect(env.trashFile).not.toHaveBeenCalled();
    env.expectOutsideUntouched();

    Notice.instances.length = 0;
    await env.sync();
    expect(env.leftovers()).toEqual(NO_LEFTOVERS);
    expectQuietSession(env);
  });
});

describe('[SPEC:EXT-7] the status report before the leftovers are dropped', () => {
  it('[SPEC:EXT-7] lists the vault conflicts only', async () => {
    const env = await build(false);
    env.db.setFile({ ...env.db.getFile('a.md')!, isConflicted: true });

    expect(env.leftovers().files).toContain(EXT_FILE);
    expect(env.engine.getStatusReport().conflictedFiles).toEqual(['a.md']);
  });
});

// The range-support probe picks the smallest tracked file, and single-file operations can run before the first session
// that drops the leftover records.
describe('[SPEC:EXT-7] a pull over the request ceiling before the leftovers are dropped', () => {
  it('[SPEC:EXT-7] probes the server with vault files only and writes the file', async () => {
    const world = await buildRangedWorld({
      vault: [['big.md', 'old'], ['small.md', 'a small vault note']],
      remote: [['big.md', OVER], ['small.md', 'a small vault note']],
      state: [
        { path: 'big.md', body: 'old' },
        { path: 'small.md', body: 'a small vault note' },
        { path: EXT_FILE, body: 'real' },
      ],
    });
    // The real clients refuse such a path before any request.
    const stat = world.client.statFile.getMockImplementation()!;
    world.client.statFile.mockImplementation(async (path: string) => {
      if (isOutside(path)) throw new Error(`Refusing to use "${path}"`);
      return stat(path);
    });

    await world.engine.pullRemoteToLocal('big.md');

    expect(world.client.statFile.mock.calls.flat().filter(isOutside)).toEqual([]);
    expect(world.requests.some((r) => r.path === 'small.md')).toBe(true);
    expect(await world.localAdapter.read('big.md')).toBe(OVER);
    expect(world.logs.filter((line) => line.includes('file:'))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The crash guard file
// ---------------------------------------------------------------------------------------------------------------------

const STATE_PATH = `${PLUGIN_DIR}/crash-guard-dev1.json`;

const entry = (path: string): CrashEntry => ({ path, direction: 'up', version: 'r=-;l=3000:1' });
const crashed = (path: string, count = 2): CrashRecord => ({ ...entry(path), count });

const VAULT_CRASH = crashed('big/kept.bin');
const PROBE = entry('big/probe.bin');

async function loadGuard(inFlight: CrashEntry | null, crashes: CrashRecord[]) {
  const adapter: DataAdapter = makeStateAdapter();
  await adapter.write(STATE_PATH, JSON.stringify({ version: 1, inFlight, crashes }));
  const removeStagingFor = doubles.fn(async (_path: string) => undefined);
  const log = doubles.fn(async (_message: string) => undefined);
  const guard = new CrashGuard({ adapter, pluginDir: PLUGIN_DIR, deviceId: 'dev1', removeStagingFor, logger: { log } });
  await guard.load();

  // A guarded run of another path saves the whole state, which shows what the guard holds after the load.
  const saved = async (): Promise<{ inFlight: CrashEntry | null; crashes: CrashRecord[] }> => {
    await guard.run(PROBE, async () => undefined);
    return JSON.parse(await adapter.read(STATE_PATH)) as { inFlight: CrashEntry | null; crashes: CrashRecord[] };
  };
  const logs = (): string[] => log.mock.calls.map(([message]) => message);
  return { guard, removeStagingFor, logs, saved };
}

describe('[SPEC:EXT-7] the crash guard drops only the external entries', () => {
  const externalCrashes = EXT_FILES.map((p) => crashed(p));

  it.each(EXT_FILES)('[SPEC:EXT-7] forgets an external inFlight and external crashes (%s)', async (path) => {
    const g = await loadGuard(entry(path), [...externalCrashes, VAULT_CRASH]);

    expect(g.removeStagingFor).not.toHaveBeenCalled();
    expect(g.logs()).toEqual([]);
    for (const record of externalCrashes) expect(g.guard.isQuarantined(record)).toBe(false);
    expect(g.guard.isQuarantined(VAULT_CRASH)).toBe(true);
    expect(await g.saved()).toEqual({ version: 1, inFlight: null, crashes: [VAULT_CRASH] });
  });

  it('[SPEC:EXT-7] still counts a vault inFlight next to external crashes', async () => {
    const leftover = entry('big/stopped.bin');
    const g = await loadGuard(leftover, [...externalCrashes, VAULT_CRASH]);

    expect(g.removeStagingFor.mock.calls).toEqual([[leftover.path]]);
    expect(g.logs().filter((message) => message.includes('file:'))).toEqual([]);
    expect(await g.saved()).toEqual({ version: 1, inFlight: null, crashes: [VAULT_CRASH, { ...leftover, count: 1 }] });
  });

  it('[SPEC:EXT-7] keeps the vault crashes when only the inFlight is external', async () => {
    const g = await loadGuard(entry(EXT_FILE), [VAULT_CRASH]);

    expect(g.removeStagingFor).not.toHaveBeenCalled();
    expect(g.logs()).toEqual([]);
    expect(await g.saved()).toEqual({ version: 1, inFlight: null, crashes: [VAULT_CRASH] });
  });
});
