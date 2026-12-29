// [SPEC:ES-1..ES-10] Root-ETag short-circuit (docs/spec.md §8a.5). Nextcloud propagates child changes up
// to the vault root ETag, so a matching root ETag means the remote tree is unchanged since the last REAL
// full scan. The listing is then rebuilt from State (skipping the infinity-depth PROPFINDs) and flows
// through the unchanged full-scan logic.
import { requestUrl, DataAdapter } from 'obsidian';
import { describe, it, expect, beforeEach, beforeAll, afterAll, doubles, type Mock } from '../../testkit';
import { SyncEngine } from '../../../src/sync/SyncEngine';
import { StateDB } from '../../../src/data/StateDB';
import { NextcloudClient } from '../../../src/network/NextcloudClient';
import { StandardWebDAVClient } from '../../../src/network/StandardWebDAVClient';
import { DEFAULT_SETTINGS, DavSyncSettings, FileState, RemoteFileInfo, RemoteDirInfo } from '../../../src/types';
import { FORCE_FULL_SCAN_EVERY } from '../../../src/util/limits';
import { sha256 } from '../../../src/util/hash';
import { computeSyncScopeFingerprint } from '../../../src/sync/plugins/scopeFingerprint';
import type { SyncScopeInput } from '../../../src/sync/plugins/scopeFingerprint';

const mockRequestUrl = requestUrl as unknown as Mock;

function makeAdapter(files: Record<string, string> = {}): DataAdapter {
  const store = { ...files };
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

const PLUGIN_DIR = '.obsidian/plugins/obsidian-nextcloudsync';

function fileState(over: Partial<FileState> & Pick<FileState, 'path' | 'remoteId' | 'idType'>): FileState {
  return {
    localHash: 'lh', size: 10, mtime: 100, remoteFileId: `fid-${over.path}`, isConflicted: false,
    remoteMtime: 200, ...over,
  } as FileState;
}

async function makeStateDB(seed?: (db: StateDB) => void): Promise<StateDB> {
  const db = new StateDB(makeAdapter(), PLUGIN_DIR, 'dev-1');
  await db.load();
  seed?.(db);
  return db;
}

interface FakeClient {
  getRootEtag: Mock;
  getFiles: Mock;
  getDirectories: Mock;
}
function fakeClient(over: Partial<FakeClient> = {}): FakeClient {
  return {
    getRootEtag: doubles.fn(async (): Promise<string | null> => null),
    getFiles: doubles.fn(async (): Promise<RemoteFileInfo[]> => []),
    getDirectories: doubles.fn(async (): Promise<RemoteDirInfo[]> => []),
    ...over,
  };
}

function makeEngine(stateDB: StateDB, isNextcloud: boolean): SyncEngine {
  const engine = new SyncEngine({
    app: {}, settings: { ...DEFAULT_SETTINGS }, localAdapter: {}, stateDB,
    statusBar: {}, webdavFactory: {}, pluginDir: PLUGIN_DIR, configDir: '.obsidian',
  } as never);
  (engine as unknown as { features: { isNextcloud: boolean } }).features = { isNextcloud };
  return engine;
}

type Privates = {
  obtainFullScanListing: (c: unknown) => Promise<{ remoteFiles: RemoteFileInfo[]; cachedDirs: RemoteDirInfo[] | null }>;
  rebuildRemoteFilesFromState: () => RemoteFileInfo[];
  rebuildRemoteDirsFromState: () => RemoteDirInfo[];
};
const priv = (e: SyncEngine): Privates => e as unknown as Privates;

describe('[SPEC:ES-1..ES-10] root-ETag short-circuit', () => {
  describe('obtainFullScanListing decision logic', () => {
    it('[SPEC:ES-2][SPEC:ES-10] stored==current root ETag on Nextcloud → SHORT-CIRCUIT: getFiles not called, dirs rebuilt', async () => {
      const db = await makeStateDB((d) => {
        d.setFile(fileState({ path: 'a.md', remoteId: 'h-a', idType: 'sha256' }));
        d.setDir({ path: 'sub', remoteFileId: 'dfid' });
        d.setRemoteRootEtag('ROOT-1');
      });
      const client = fakeClient({ getRootEtag: doubles.fn(async () => 'ROOT-1') });
      const engine = makeEngine(db, true);

      const out = await priv(engine).obtainFullScanListing(client);

      expect(client.getRootEtag).toHaveBeenCalledTimes(1);
      expect(client.getFiles).not.toHaveBeenCalled();          // ES-2: ∞ PROPFIND skipped
      expect(out.cachedDirs).not.toBeNull();                   // ES-10: dir listing rebuilt → reconcile skips getDirectories
      expect(out.cachedDirs!.map((d) => d.path)).toEqual(['sub']);
      expect(out.remoteFiles.map((f) => f.path)).toEqual(['a.md']);
      expect(db.getFullScanSkipCount()).toBe(1);               // skip budget consumed
      expect(db.getRemoteRootEtag()).toBe('ROOT-1');           // ES-6: stored etag NOT changed on short-circuit
    });

    it('[SPEC:ES-1][SPEC:ES-5] current != stored → REAL scan: getFiles called, stored etag updated, count reset', async () => {
      const db = await makeStateDB((d) => { d.setRemoteRootEtag('OLD'); d.setFullScanSkipCount(3); });
      const remote: RemoteFileInfo[] = [{ path: 'x.md', fileId: 'f', checksum: 'c', etag: null, size: 1, lastModified: 0 }];
      const client = fakeClient({ getRootEtag: doubles.fn(async () => 'NEW'), getFiles: doubles.fn(async () => remote) });
      const engine = makeEngine(db, true);

      const out = await priv(engine).obtainFullScanListing(client);

      expect(client.getRootEtag).toHaveBeenCalledTimes(1);     // ES-1: root etag fetched on full-scan path
      expect(client.getFiles).toHaveBeenCalledWith('');        // ES-5: real listing
      expect(out.cachedDirs).toBeNull();
      expect(out.remoteFiles).toBe(remote);
      expect(db.getRemoteRootEtag()).toBe('NEW');              // stored updated to current
      expect(db.getFullScanSkipCount()).toBe(0);              // ES-8 reset
    });

    it('[SPEC:ES-5] getRootEtag returns null (fetch failure) → REAL scan, stored etag set null', async () => {
      const db = await makeStateDB((d) => d.setRemoteRootEtag('OLD'));
      const client = fakeClient({ getRootEtag: doubles.fn(async () => null), getFiles: doubles.fn(async () => []) });
      const out = await priv(makeEngine(db, true)).obtainFullScanListing(client);
      expect(client.getFiles).toHaveBeenCalledWith('');
      expect(out.cachedDirs).toBeNull();
      expect(db.getRemoteRootEtag()).toBeNull();
    });

    it('[SPEC:ES-7] no stored root etag (first run after upgrade) → REAL scan even if current is present', async () => {
      const db = await makeStateDB(); // remoteRootEtag absent
      const client = fakeClient({ getRootEtag: doubles.fn(async () => 'ROOT-1'), getFiles: doubles.fn(async () => []) });
      const out = await priv(makeEngine(db, true)).obtainFullScanListing(client);
      expect(client.getFiles).toHaveBeenCalledWith('');
      expect(out.cachedDirs).toBeNull();
      expect(db.getRemoteRootEtag()).toBe('ROOT-1');           // now populated → next sync can short-circuit
    });

    it('[SPEC:ES-7] non-Nextcloud → never short-circuits and never even fetches root etag', async () => {
      const db = await makeStateDB((d) => d.setRemoteRootEtag('ROOT-1'));
      const client = fakeClient({ getRootEtag: doubles.fn(async () => 'ROOT-1'), getFiles: doubles.fn(async () => []) });
      const out = await priv(makeEngine(db, false)).obtainFullScanListing(client);
      expect(client.getRootEtag).not.toHaveBeenCalled();       // isNextcloud=false short-circuits the check
      expect(client.getFiles).toHaveBeenCalledWith('');
      expect(out.cachedDirs).toBeNull();
      expect(db.getRemoteRootEtag()).toBeNull();               // stored cur=null on non-NC
    });

    it('[SPEC:ES-8] skip budget reached → FORCED real scan despite matching etag, then count resets', async () => {
      const db = await makeStateDB((d) => { d.setRemoteRootEtag('ROOT-1'); d.setFullScanSkipCount(FORCE_FULL_SCAN_EVERY); });
      const client = fakeClient({ getRootEtag: doubles.fn(async () => 'ROOT-1'), getFiles: doubles.fn(async () => []) });
      const out = await priv(makeEngine(db, true)).obtainFullScanListing(client);
      expect(client.getFiles).toHaveBeenCalledWith('');        // forced real scan even though cur===stored
      expect(out.cachedDirs).toBeNull();
      expect(db.getFullScanSkipCount()).toBe(0);
    });

    it('[SPEC:ES-6] self-heal: a local upload changes the remote root etag → next sync real-scans', async () => {
      const db = await makeStateDB((d) => { d.setFile(fileState({ path: 'a.md', remoteId: 'h', idType: 'sha256' })); d.setRemoteRootEtag('ROOT-1'); });
      // Sync 1: unchanged → short-circuit (stored stays ROOT-1).
      const c1 = fakeClient({ getRootEtag: doubles.fn(async () => 'ROOT-1') });
      await priv(makeEngine(db, true)).obtainFullScanListing(c1);
      expect(c1.getFiles).not.toHaveBeenCalled();
      expect(db.getRemoteRootEtag()).toBe('ROOT-1');
      // Sync 2: an upload has since changed the remote → root etag differs → real scan.
      const c2 = fakeClient({ getRootEtag: doubles.fn(async () => 'ROOT-2'), getFiles: doubles.fn(async () => []) });
      await priv(makeEngine(db, true)).obtainFullScanListing(c2);
      expect(c2.getFiles).toHaveBeenCalledWith('');
      expect(db.getRemoteRootEtag()).toBe('ROOT-2');
    });
  });

  describe('[SPEC:ES-4][SPEC:ES-3] rebuilt remote listing', () => {
    it('[SPEC:ES-4] reconstructs checksum/etag/size by idType so every file reads as remote-unchanged', async () => {
      const db = await makeStateDB((d) => {
        d.setFile(fileState({ path: 'sha.md', remoteId: 'deadbeef', idType: 'sha256' }));
        d.setFile(fileState({ path: 'etag.md', remoteId: 'W/"v1"', idType: 'etag' }));
        d.setFile(fileState({ path: 'size.md', remoteId: '42', idType: 'size', size: 42 }));
      });
      const files = priv(makeEngine(db, true)).rebuildRemoteFilesFromState();
      const by = (p: string): RemoteFileInfo => files.find((f) => f.path === p)!;
      // effective id used by processRemoteFile = checksum ?? etag ?? String(size); must equal base.remoteId.
      expect(by('sha.md').checksum).toBe('deadbeef');
      expect(by('sha.md').etag).toBeNull();
      expect(by('etag.md').etag).toBe('W/"v1"');
      expect(by('etag.md').checksum).toBeNull();
      expect(by('size.md').checksum).toBeNull();
      expect(by('size.md').etag).toBeNull();
      expect(String(by('size.md').size)).toBe('42');
    });

    it('[SPEC:ES-3] rebuilt listing is COMPLETE (one entry per tracked file/dir) so absence-based deletion safety still applies', async () => {
      const db = await makeStateDB((d) => {
        d.setFile(fileState({ path: 'a.md', remoteId: 'h1', idType: 'sha256' }));
        d.setFile(fileState({ path: 'b/c.md', remoteId: 'h2', idType: 'sha256' }));
        d.setDir({ path: 'b', remoteFileId: 'dfid' });
      });
      const engine = makeEngine(db, true);
      expect(priv(engine).rebuildRemoteFilesFromState().map((f) => f.path).sort()).toEqual(['a.md', 'b/c.md']);
      expect(priv(engine).rebuildRemoteDirsFromState().map((d) => d.path)).toEqual(['b']);
    });
  });

  describe('[SPEC:ES-9] StateDB persistence & back-compat', () => {
    it('round-trips remoteRootEtag and fullScanSkipCount through save/load', async () => {
      const adapter = makeAdapter();
      const db = new StateDB(adapter, PLUGIN_DIR, 'dev-1');
      await db.load();
      db.setRemoteRootEtag('ROOT-9');
      db.setFullScanSkipCount(7);
      await db.save();
      const reopened = new StateDB(adapter, PLUGIN_DIR, 'dev-1');
      await reopened.load();
      expect(reopened.getRemoteRootEtag()).toBe('ROOT-9');
      expect(reopened.getFullScanSkipCount()).toBe(7);
    });

    it('a pre-023 state file (no fields) loads with remoteRootEtag=null and skipCount=0', async () => {
      const old = JSON.stringify({ deviceId: 'dev-1', lastSyncTime: 1, syncToken: null, files: {}, directories: {} });
      const adapter = makeAdapter({ [`${PLUGIN_DIR}/state-dev-1.json`]: old });
      const db = new StateDB(adapter, PLUGIN_DIR, 'dev-1');
      await db.load();
      expect(db.getRemoteRootEtag()).toBeNull();   // absent ⇒ real full scan next time
      expect(db.getFullScanSkipCount()).toBe(0);
    });
  });

  describe('client getRootEtag contract', () => {
    const settings: DavSyncSettings = { ...DEFAULT_SETTINGS, serverUrl: 'https://nc/remote.php/dav/files/alice/', username: 'alice', deviceId: 'dev-1234' };
    // NextcloudClient parses the PROPFIND XML with `new DOMParser()`. The a-layer `node` env has none
    // (only b1 polyfills it), so provide it from @xmldom/xmldom for the parsing assertions here.
    let prevDOMParser: unknown;
    beforeAll(() => {
      prevDOMParser = (globalThis as unknown as { DOMParser?: unknown }).DOMParser;
      // eslint-disable-next-line @typescript-eslint/no-var-requires -- test-only polyfill
      (globalThis as unknown as { DOMParser: unknown }).DOMParser = require('@xmldom/xmldom').DOMParser;
    });
    afterAll(() => { (globalThis as unknown as { DOMParser: unknown }).DOMParser = prevDOMParser; });
    beforeEach(() => mockRequestUrl.mockReset());

    it('NextcloudClient.getRootEtag returns the root getetag on 207 (quotes stripped)', async () => {
      mockRequestUrl.mockResolvedValueOnce({
        status: 207, json: {}, arrayBuffer: new ArrayBuffer(0), headers: {},
        text: '<d:multistatus xmlns:d="DAV:"><d:response><d:href>/x/</d:href><d:propstat><d:prop><d:getetag>"abc123"</d:getetag></d:prop></d:propstat></d:response></d:multistatus>',
      });
      const etag = await new NextcloudClient(settings, () => 'pw', 'Vault').getRootEtag();
      expect(etag).toBe('abc123');
      const call = mockRequestUrl.mock.calls[0][0];
      expect(call.method).toBe('PROPFIND');
      expect(call.headers.Depth).toBe('0');
    });

    it('NextcloudClient.getRootEtag returns null on 404 (folder not created yet)', async () => {
      mockRequestUrl.mockResolvedValueOnce({ status: 404, text: '', json: {}, arrayBuffer: new ArrayBuffer(0), headers: {} });
      expect(await new NextcloudClient(settings, () => 'pw', 'Vault').getRootEtag()).toBeNull();
    });

    it('NextcloudClient.getRootEtag returns null when the request throws (never propagates)', async () => {
      mockRequestUrl.mockRejectedValueOnce(new Error('network down'));
      expect(await new NextcloudClient(settings, () => 'pw', 'Vault').getRootEtag()).toBeNull();
    });

    it('NextcloudClient.getRootEtag returns null on 207 without a getetag', async () => {
      mockRequestUrl.mockResolvedValueOnce({
        status: 207, json: {}, arrayBuffer: new ArrayBuffer(0), headers: {},
        text: '<d:multistatus xmlns:d="DAV:"><d:response><d:href>/x/</d:href><d:propstat><d:prop></d:prop></d:propstat></d:response></d:multistatus>',
      });
      expect(await new NextcloudClient(settings, () => 'pw', 'Vault').getRootEtag()).toBeNull();
    });

    it('StandardWebDAVClient.getRootEtag returns null without any network call', async () => {
      const etag = await new StandardWebDAVClient(settings, () => 'pw', 'Vault').getRootEtag();
      expect(etag).toBeNull();
      expect(mockRequestUrl).not.toHaveBeenCalled();
    });
  });
});

describe('[SPEC:CPS-16] computeSyncScopeFingerprint', () => {
  const scope = (over: Partial<SyncScopeInput> = {}): SyncScopeInput => ({
    syncConfigFolder: true,
    configSync: { bookmarks: true, others: false },
    excludedFolders: ['b', 'a'],
    syncedCommunityPlugins: ['y', 'x'],
    ...over,
  });
  const fp = (over: Partial<SyncScopeInput> = {}): string => computeSyncScopeFingerprint(scope(over));

  it('ignores the order of excludedFolders, syncedCommunityPlugins and the configSync keys', () => {
    const reordered = scope({
      excludedFolders: ['a', 'b'],
      syncedCommunityPlugins: ['x', 'y'],
      configSync: { others: false, bookmarks: true },
    });
    expect(computeSyncScopeFingerprint(reordered)).toBe(fp());
  });

  it('with syncConfigFolder off, ignores configSync and syncedCommunityPlugins but not excludedFolders', () => {
    const off = fp({ syncConfigFolder: false });
    expect(fp({ syncConfigFolder: false, configSync: { bookmarks: false, others: true } })).toBe(off);
    expect(fp({ syncConfigFolder: false, syncedCommunityPlugins: ['z'] })).toBe(off);
    expect(fp({ syncConfigFolder: false, excludedFolders: ['c'] })).not.toBe(off);
  });

  it('with syncConfigFolder on, reacts to the plugin list and configSync.others', () => {
    expect(fp({ syncedCommunityPlugins: ['x', 'y', 'z'] })).not.toBe(fp());
    expect(fp({ syncedCommunityPlugins: ['x'] })).not.toBe(fp());
    expect(fp({ configSync: { bookmarks: true, others: true } })).not.toBe(fp());
  });

  it('equals the documented JSON expression', () => {
    expect(fp()).toBe(JSON.stringify([
      'scope-v3',
      true,
      [['bookmarks', true], ['others', false]],
      ['a', 'b'],
      ['x', 'y'],
    ]));
    expect(fp({ syncConfigFolder: false })).toBe(JSON.stringify(['scope-v3', false, [], ['a', 'b'], []]));
  });
});

describe('[SPEC:CPS-16] sync-scope fingerprint and the root-ETag short-circuit', () => {
  const enc = new TextEncoder();
  const toBuf = (text: string): ArrayBuffer => enc.encode(text).buffer as ArrayBuffer;
  const MTIME = 1_000;
  const ROOT = 'ROOT-1';

  interface Setup {
    settings?: Partial<DavSyncSettings>;
    awaiting?: string[];
    extraLocal?: Record<string, string>;
    storedEtag?: string | null;
  }

  // A converged one-note vault on a Nextcloud double whose root ETag never changes, so only the sync scope
  // decides whether a sync short-circuits.
  async function build(init: Setup = {}) {
    const files: Record<string, string> = { 'a.md': 'alpha', ...(init.extraLocal ?? {}) };
    const db = await makeStateDB();
    const hash = await sha256(toBuf('alpha'));
    db.setFile({
      path: 'a.md', localHash: hash, remoteId: hash, idType: 'sha256', size: 5, mtime: MTIME,
      remoteFileId: 'fid-a', isConflicted: false, localMtime: MTIME, localSize: 5, remoteMtime: MTIME,
    });
    if (init.storedEtag !== undefined) db.setRemoteRootEtag(init.storedEtag);
    const sizeOf = (p: string): number => enc.encode(files[p]).length;
    const localAdapter = {
      listVaultFiles: doubles.fn(() => Object.keys(files).map((p) => ({ path: p, size: sizeOf(p), mtime: MTIME }))),
      list: doubles.fn(async () => ({ files: [], folders: [] })),
      stat: doubles.fn(async (p: string) => (p in files ? { size: sizeOf(p), mtime: MTIME } : null)),
      exists: doubles.fn(async (p: string) => p in files),
      read: doubles.fn(async (p: string) => files[p] ?? ''),
      readBinary: doubles.fn(async (p: string) => toBuf(files[p] ?? '')),
      atomicWrite: doubles.fn(async () => undefined), atomicWriteBinary: doubles.fn(async () => undefined),
      writeBinary: doubles.fn(async () => undefined), remove: doubles.fn(async () => undefined),
    };
    const listing: RemoteFileInfo[] = [
      { path: 'a.md', fileId: 'fid-a', checksum: hash, etag: null, size: 5, lastModified: MTIME },
    ];
    const client = {
      getRootEtag: doubles.fn(async () => ROOT),
      getFiles: doubles.fn(async () => listing),
      getSyncToken: doubles.fn(async (): Promise<string | null> => null),
      getDirectories: doubles.fn(async () => []),
      remoteExists: doubles.fn(async () => true),
      statFile: doubles.fn(async () => null),
      downloadFile: doubles.fn(async () => toBuf('')),
      uploadFile: doubles.fn(async () => undefined),
      createDirectory: doubles.fn(async () => undefined),
      isRemoteDirEmpty: doubles.fn(async () => true),
      recalcChecksum: doubles.fn(async (): Promise<string | null> => null),
    };
    const settings: DavSyncSettings = { ...DEFAULT_SETTINGS, syncOnWifiOnly: false, ...(init.settings ?? {}) };
    const app = {
      vault: {
        adapter: { exists: doubles.fn(async (p: string) => p in files), mkdir: doubles.fn(async () => undefined) },
        getAbstractFileByPath: () => null, getAllFolders: () => [],
      },
      fileManager: { trashFile: doubles.fn(async () => undefined) },
    };
    const statusBar = { setStatus: doubles.fn(), setSyncComplete: doubles.fn(), setProgress: doubles.fn() };
    const engine = new SyncEngine({
      app, settings, localAdapter, stateDB: db, statusBar,
      webdavFactory: { createClient: doubles.fn(async () => ({ client, features: { isNextcloud: true } })) },
      pluginDir: PLUGIN_DIR, configDir: '.obsidian', pluginsAwaitingRestart: new Set(init.awaiting ?? []),
    } as never);
    const sync = async (): Promise<void> => { await engine.syncManual({ manual: true }); await db.flush(); };
    return { db, client, settings, sync };
  }

  it('regression guard: an unchanged scope short-circuits the next sync', async () => {
    const env = await build();
    await env.sync();
    await env.sync();
    expect(env.client.getFiles).toHaveBeenCalledTimes(1);
  });

  const scopeChanges: Array<[string, Partial<DavSyncSettings>, (s: DavSyncSettings) => void]> = [
    ['adding a plugin to syncedCommunityPlugins', { syncConfigFolder: true, syncedCommunityPlugins: ['p'] },
      (s) => { s.syncedCommunityPlugins = ['p', 'q']; }],
    ['removing a plugin from syncedCommunityPlugins', { syncConfigFolder: true, syncedCommunityPlugins: ['p', 'q'] },
      (s) => { s.syncedCommunityPlugins = ['p']; }],
    ['turning configSync.others on', { syncConfigFolder: true, configSync: { bookmarks: true, others: false } },
      (s) => { s.configSync = { ...s.configSync, others: true }; }],
    ['changing excludedFolders', {},
      (s) => { s.excludedFolders = ['skip']; }],
  ];

  it.each(scopeChanges)('%s forces a real scan on the next sync', async (_name, initial, change) => {
    const env = await build({ settings: initial });
    await env.sync();
    await env.sync();
    expect(env.client.getFiles).toHaveBeenCalledTimes(1);

    change(env.settings);
    await env.sync();

    expect(env.client.getFiles).toHaveBeenCalledTimes(2);
  });

  it('a sync where a listed plugin was ignored by the catalog leaves no root ETag', async () => {
    const manifest = JSON.stringify({ version: '1.0.0', minAppVersion: '99.0.0' });
    const env = await build({
      settings: { syncConfigFolder: true, syncedCommunityPlugins: ['p'] },
      extraLocal: { '.obsidian/plugins/p/manifest.json': manifest },
    });
    await env.sync();
    expect(env.db.getRemoteRootEtag()).toBeNull();
    await env.sync();
    expect(env.client.getFiles).toHaveBeenCalledTimes(2);
  });

  it('a sync with a listed plugin awaiting restart leaves no root ETag', async () => {
    const env = await build({
      settings: { syncConfigFolder: true, syncedCommunityPlugins: ['p'] },
      awaiting: ['p'],
    });
    await env.sync();
    expect(env.db.getRemoteRootEtag()).toBeNull();
    await env.sync();
    expect(env.client.getFiles).toHaveBeenCalledTimes(2);
  });

  it('a state without a fingerprint real-scans once, then stores the current fingerprint', async () => {
    const env = await build({ storedEtag: ROOT, settings: { syncConfigFolder: true, syncedCommunityPlugins: ['p'] } });
    expect(env.db.getSyncScopeFingerprint()).toBeNull();

    await env.sync();

    expect(env.client.getFiles).toHaveBeenCalledTimes(1);
    expect(env.db.getSyncScopeFingerprint()).toBe(computeSyncScopeFingerprint(env.settings));
    await env.sync();
    expect(env.client.getFiles).toHaveBeenCalledTimes(1);
  });
});
