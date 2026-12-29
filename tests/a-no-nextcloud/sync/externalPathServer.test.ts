// [SPEC:EXT-5] A server entry whose path is outside the vault (leading `file:`) takes no part in any sync
// (docs/spec.md §9.3b). Obsidian resolves such a path to a real file of the device, so the disk double below answers
// for it as well, and every test asserts that no disk or server call is ever made with it. The first half drives the
// real engine; the second half feeds multistatus bodies to both real clients.
import { DataAdapter, requestUrl } from 'obsidian';
// The mock classes take a path argument, which the real typings do not; the test setup maps 'obsidian' to the same module.
import { describe, it, expect, beforeEach, afterAll, doubles, type Mock } from '../../testkit';
import { Notice, TFile, TFolder } from '../support/obsidian';
import { SyncEngine } from '../../../src/sync/SyncEngine';
import { StateDB } from '../../../src/data/StateDB';
import { NextcloudClient } from '../../../src/network/NextcloudClient';
import { StandardWebDAVClient } from '../../../src/network/StandardWebDAVClient';
import type { IWebDAVClient } from '../../../src/network/IWebDAVClient';
import {
  DEFAULT_SETTINGS, DavSyncSettings, RemoteFileInfo, RemoteDirInfo, SyncChanges, SyncSessionSummary,
} from '../../../src/types';
import { sha256 } from '../../../src/util/hash';
import { installBrowserLikeDOMParser } from '../support/browserLikeDOMParser';

const dom = installBrowserLikeDOMParser();
afterAll(() => dom.restore());

const PLUGIN_DIR = '.obsidian/plugins/obsidian-nextcloudsync';
const MTIME = 1_000;
const ROOT = 'ROOT-1';

const EXT_FILE = 'file:/tmp/out/real.md';
const EXT_OTHER = 'file:/tmp/out/server-only.md';
const EXT_DIRS = ['file:', 'file:/tmp', 'file:/tmp/out'];

const enc = new TextEncoder();
const dec = new TextDecoder();
const toBuf = (text: string): ArrayBuffer => enc.encode(text).buffer as ArrayBuffer;

// Deliberately not the production predicate, so the assertions do not depend on the code under test.
const isOutside = (value: unknown): boolean => typeof value === 'string' && /^[\\/]*file:/.test(value);

const parentOf = (path: string): string => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

// 'a/b/c' -> ['a', 'a/b', 'a/b/c']
function withAncestors(path: string): string[] {
  const parts = path.split('/');
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
}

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

// The device disk. `nodes` is the vault; `outside` holds real files that only a `file:` path reaches. Those are never
// listed, yet the adapter resolves them, as Obsidian's does.
function makeDisk() {
  const nodes = new Map<string, 'folder' | 'file'>();
  const contents = new Map<string, string>();
  const outside = new Map<string, string>();
  const removed: string[] = [];
  const kindOf = (path: string): 'folder' | 'file' | undefined =>
    (outside.has(path) ? 'file' : nodes.get(path));
  const textOf = (path: string): string => outside.get(path) ?? contents.get(path) ?? '';
  const sizeOf = (path: string): number => enc.encode(textOf(path)).length;
  const addFolder = (path: string): void => {
    for (const folder of withAncestors(path)) nodes.set(folder, 'folder');
  };
  const addFile = (path: string, content: string): void => {
    if (isOutside(path)) { outside.set(path, content); return; }
    if (parentOf(path)) addFolder(parentOf(path));
    nodes.set(path, 'file');
    contents.set(path, content);
  };
  const removeNode = (path: string): void => {
    outside.delete(path);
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
  return { nodes, contents, outside, removed, kindOf, textOf, sizeOf, addFolder, addFile, removeNode, list, folders };
}

function makeRemote() {
  const folders = new Set<string>();
  const files = new Map<string, string>();
  // File ids that differ from the default `fid-<path>`, for a server-side rename.
  const fileIds = new Map<string, string>();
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
  return { folders, files, fileIds, addFolder, addFile, removeCollection, isEmpty };
}

interface FileSpec {
  path: string;
  content: string;
  onDisk?: boolean;
  onServer?: boolean;
  tracked?: boolean;
}

interface Setup {
  localDirs?: string[];
  remoteDirs?: string[];
  trackedDirs?: string[];
  files?: FileSpec[];
}

// A converged one-note vault (`a.md` on disk, on the server and in State) on a Nextcloud double whose root ETag never
// changes.
async function build(init: Setup = {}) {
  const disk = makeDisk();
  const remote = makeRemote();
  const hash = await sha256(toBuf('alpha'));
  disk.addFile('a.md', 'alpha');
  remote.addFile('a.md', 'alpha');
  for (const dir of init.localDirs ?? []) disk.addFolder(dir);
  for (const dir of init.remoteDirs ?? []) remote.addFolder(dir);
  for (const f of init.files ?? []) {
    if (f.onDisk) disk.addFile(f.path, f.content);
    if (f.onServer) remote.addFile(f.path, f.content);
  }

  const db = new StateDB(makeStateAdapter(), PLUGIN_DIR, 'dev-1');
  await db.load();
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

  const adapter = {
    stat: doubles.fn(async (p: string) => {
      const kind = disk.kindOf(p);
      return kind ? { type: kind, ctime: MTIME, mtime: MTIME, size: kind === 'file' ? disk.sizeOf(p) : 0 } : null;
    }),
    list: doubles.fn(async (p: string) => disk.list(p)),
    exists: doubles.fn(async (p: string) => disk.kindOf(p) !== undefined),
    mkdir: doubles.fn(async (p: string) => { disk.addFolder(p); }),
    read: doubles.fn(async (p: string) => disk.textOf(p)),
    readBinary: doubles.fn(async (p: string) => toBuf(disk.textOf(p))),
    write: doubles.fn(async (p: string, data: string) => { disk.addFile(p, data); }),
    writeBinary: doubles.fn(async (p: string, data: ArrayBuffer) => { disk.addFile(p, dec.decode(data)); }),
    remove: doubles.fn(async (p: string) => { disk.removeNode(p); }),
    rmdir: doubles.fn(async (p: string) => { disk.removeNode(p); }),
    trashSystem: doubles.fn(async (p: string) => { disk.removeNode(p); return true; }),
    trashLocal: doubles.fn(async (p: string) => { disk.removeNode(p); }),
  };
  const localAdapter = {
    listVaultFiles: doubles.fn(() => [...disk.nodes]
      .filter(([, kind]) => kind === 'file')
      .map(([p]) => ({ path: p, size: disk.sizeOf(p), mtime: MTIME }))),
    list: doubles.fn(async (p: string) => disk.list(p)),
    stat: doubles.fn(async (p: string) => (disk.kindOf(p) ? { size: disk.sizeOf(p), mtime: MTIME } : null)),
    exists: doubles.fn(async (p: string) => disk.kindOf(p) !== undefined),
    read: doubles.fn(async (p: string) => disk.textOf(p)),
    readBinary: doubles.fn(async (p: string) => toBuf(disk.textOf(p))),
    atomicWrite: doubles.fn(async (p: string, content: string) => { disk.addFile(p, content); }),
    atomicWriteBinary: doubles.fn(async (p: string, data: ArrayBuffer) => { disk.addFile(p, dec.decode(data)); }),
    writeBinary: doubles.fn(async (p: string, data: ArrayBuffer) => { disk.addFile(p, dec.decode(data)); }),
    remove: doubles.fn(async (p: string) => { disk.removeNode(p); }),
    ignore: doubles.fn(),
  };

  const remoteInfo = async (path: string, content: string): Promise<RemoteFileInfo> => ({
    path, fileId: remote.fileIds.get(path) ?? `fid-${path}`, checksum: await sha256(toBuf(content)), etag: null,
    size: enc.encode(content).length, lastModified: MTIME,
  });
  const client = {
    getRootEtag: doubles.fn(async () => ROOT),
    getFiles: doubles.fn(async (_path?: string): Promise<RemoteFileInfo[]> =>
      Promise.all([...remote.files].map(([path, content]) => remoteInfo(path, content)))),
    getSyncToken: doubles.fn(async (): Promise<string | null> => null),
    getChanges: doubles.fn(async (_token?: string): Promise<SyncChanges> =>
      ({ modified: [], deleted: [], newSyncToken: 'tok-next' })),
    getDirectories: doubles.fn(async (_path?: string): Promise<RemoteDirInfo[]> => [...remote.folders].map((path) => ({
      path, fileId: `did-${path}`, etag: null, lastModified: MTIME,
    }))),
    remoteExists: doubles.fn(async (p: string) => remote.folders.has(p) || remote.files.has(p)),
    statFile: doubles.fn(async (p: string): Promise<RemoteFileInfo | null> => {
      const content = remote.files.get(p);
      return content === undefined ? null : remoteInfo(p, content);
    }),
    downloadFile: doubles.fn(async (p: string) => toBuf(remote.files.get(p) ?? '')),
    uploadFile: doubles.fn(async (_p?: string) => undefined),
    deleteFile: doubles.fn(async (p: string): Promise<void> => { remote.files.delete(p); }),
    moveFile: doubles.fn(async (_from?: string, _to?: string) => undefined),
    createDirectory: doubles.fn(async (p: string): Promise<void> => { remote.addFolder(p); }),
    deleteCollection: doubles.fn(async (p: string): Promise<void> => { remote.removeCollection(p); }),
    isRemoteDirEmpty: doubles.fn(async (p: string) => remote.isEmpty(p)),
    recalcChecksum: doubles.fn(async (_p?: string): Promise<string | null> => null),
  };

  const settings: DavSyncSettings = { ...DEFAULT_SETTINGS, syncOnWifiOnly: false };
  const trashFile = doubles.fn(async (entry: { path: string }) => { disk.removeNode(entry.path); });
  const app = {
    vault: {
      adapter,
      // A `file:` path resolves to a file object too (Obsidian's external file).
      getAbstractFileByPath: (p: string): TFile | TFolder | null => {
        const kind = disk.kindOf(p);
        if (!kind) return null;
        return kind === 'folder' ? new TFolder(p) : new TFile(p, { size: disk.sizeOf(p), mtime: MTIME });
      },
      getAllFolders: (includeRoot = false): TFolder[] => [
        ...(includeRoot ? [new TFolder('/')] : []),
        ...disk.folders().map((p) => new TFolder(p)),
      ],
      getFiles: (): TFile[] => [...disk.nodes]
        .filter(([, kind]) => kind === 'file')
        .map(([p]) => new TFile(p, { size: disk.sizeOf(p), mtime: MTIME })),
    },
    fileManager: { trashFile },
  };
  const statusBar = { setStatus: doubles.fn(), setSyncComplete: doubles.fn(), setProgress: doubles.fn() };
  const historyStore = { record: doubles.fn(), save: doubles.fn(async () => undefined), recent: doubles.fn(() => []) };
  const engine = new SyncEngine({
    app, settings, localAdapter, stateDB: db, statusBar, historyStore,
    webdavFactory: { createClient: doubles.fn(async () => ({ client, features: { isNextcloud: true } })) },
    pluginDir: PLUGIN_DIR, configDir: '.obsidian', pluginsAwaitingRestart: new Set<string>(),
  } as never);

  const sync = async (): Promise<void> => { await engine.syncManual({ manual: true }); await db.flush(); };
  // Clearing the stored root ETag sends the next sync through the complete listing instead of the short-circuit.
  const fullSync = async (): Promise<void> => { db.setRemoteRootEtag(null); await sync(); };
  const summary = (): SyncSessionSummary => engine.getLastSessionSummary()!;
  const remoteWrites = (): number => [
    client.createDirectory, client.deleteCollection, client.uploadFile, client.deleteFile, client.moveFile,
  ].reduce((n, fn) => n + fn.mock.calls.length, 0);

  const outsideArgs = (mocks: Record<string, unknown>): string[] => Object.entries(mocks).flatMap(([name, fn]) => {
    const calls = (fn as { mock?: { calls: unknown[][] } }).mock?.calls ?? [];
    return calls.flatMap((args) => args.filter(isOutside).map((arg) => `${name}(${String(arg)})`));
  });
  // Every disk or server call that carried a path outside the vault.
  const outsideCalls = (): string[] => [
    ...outsideArgs(adapter),
    ...outsideArgs(localAdapter),
    ...outsideArgs(client),
    ...trashFile.mock.calls.map(([entry]) => entry.path).filter(isOutside).map((p) => `trashFile(${p})`),
  ];
  const outsideTracked = (): string[] => [...db.getAllFiles(), ...db.getAllDirs()].map((e) => e.path).filter(isOutside);
  const outsideHistory = (): unknown[] => historyStore.record.mock.calls.filter(([path]) => isOutside(path));

  return {
    db, client, disk, remote, adapter, localAdapter, trashFile, engine, sync, fullSync, summary, remoteWrites,
    outsideCalls, outsideTracked, outsideHistory,
  };
}

type Env = Awaited<ReturnType<typeof build>>;

const counts = (s: SyncSessionSummary) => ({
  uploaded: s.uploadedCount, downloaded: s.downloadedCount, deleted: s.deletedCount,
  merged: s.mergedCount, conflicted: s.conflictedCount, errors: s.errors.map((e) => `${e.path}: ${e.message}`),
  errorCount: s.errorCount,
});
const NOTHING = { uploaded: 0, downloaded: 0, deleted: 0, merged: 0, conflicted: 0, errors: [], errorCount: 0 };

// The external file of the device keeps its content, and nothing about `file:` reaches the disk, the server, State,
// history or a notice.
function expectOutsideUntouched(env: Env): void {
  expect(env.outsideCalls()).toEqual([]);
  expect(env.outsideTracked()).toEqual([]);
  expect(env.outsideHistory()).toEqual([]);
  expect([...env.disk.nodes.keys()].filter(isOutside)).toEqual([]);
  expect([...env.disk.outside]).toEqual([[EXT_FILE, 'real']]);
  expect(Notice.instances.map((n) => n.message)).toEqual([]);
}

function expectNothingHappened(env: Env): void {
  expect(counts(env.summary())).toEqual(NOTHING);
  expect(env.remoteWrites()).toBe(0);
  expect(env.adapter.mkdir).not.toHaveBeenCalled();
  expect(env.disk.removed).toEqual([]);
  expectOutsideUntouched(env);
}

// The server holds `file:` folders with content; the device has a real file at one of the same paths.
async function buildWithOutsideEntries(init: Setup = {}): Promise<Env> {
  const env = await build(init);
  for (const dir of EXT_DIRS) env.remote.addFolder(dir);
  env.remote.addFile(EXT_FILE, 'server');
  env.remote.addFile(EXT_OTHER, 'server');
  env.disk.addFile(EXT_FILE, 'real');
  return env;
}

beforeEach(() => {
  Notice.instances.length = 0;
});

describe('[SPEC:EXT-5] server entries outside the vault through the whole engine', () => {
  it('[SPEC:EXT-5] a first sync and later full listings do nothing with them', async () => {
    const env = await buildWithOutsideEntries();
    // No tracked file and no token: the engine takes the first-sync path.
    env.db.deleteFile('a.md');

    await env.sync();
    expectNothingHappened(env);

    for (let round = 1; round <= 2; round++) {
      await env.fullSync();
      expectNothingHappened(env);
    }
    for (const dir of EXT_DIRS) expect(env.remote.folders.has(dir)).toBe(true);
    expect(env.remote.files.get(EXT_FILE)).toBe('server');
    expect(env.remote.files.get(EXT_OTHER)).toBe('server');
  });

  it('[SPEC:EXT-5] an incremental sync whose changes name them does nothing with them', async () => {
    const env = await buildWithOutsideEntries();
    env.db.setSyncToken('tok-1');
    const modified = await env.client.getFiles('');
    env.client.getChanges.mockResolvedValue({
      modified: modified.filter((f) => isOutside(f.path)),
      deleted: ['file:/tmp/out/gone.md', EXT_FILE, 'file:/tmp/out'],
      newSyncToken: 'tok-2',
    });

    await env.sync();

    expect(env.client.getChanges).toHaveBeenCalled();
    expectNothingHappened(env);
  });

  it('[SPEC:EXT-5] the root-ETag short circuit after a full scan does nothing with them', async () => {
    const env = await buildWithOutsideEntries();
    await env.sync();
    const listings = env.client.getFiles.mock.calls.length;

    await env.sync();
    await env.sync();

    expect(env.client.getFiles.mock.calls.length).toBe(listings);
    expectNothingHappened(env);
  });

  it('[SPEC:EXT-5] the mirror neither plans nor applies anything for them', async () => {
    const env = await buildWithOutsideEntries();

    const plan = await env.engine.planRemoteMirror();

    expect(plan.ok).toBe(true);
    expect(plan.downloads.map((d) => d.path)).toEqual([]);
    expect(plan.deleteFiles).toEqual([]);
    expect(plan.deleteDirs).toEqual([]);
    expect(plan.createDirs).toEqual([]);

    const result = await env.engine.applyRemoteMirror(plan);

    expect(result).toMatchObject({ downloaded: 0, deleted: 0, createdDirs: 0, errors: [] });
    expect(env.remoteWrites()).toBe(0);
    expect(env.adapter.mkdir).not.toHaveBeenCalled();
    expect(env.disk.removed).toEqual([]);
    expectOutsideUntouched(env);
  });

  it('[SPEC:EXT-5] creating, renaming and deleting their folders on the server changes nothing', async () => {
    const env = await buildWithOutsideEntries();
    await env.fullSync();
    expectNothingHappened(env);

    env.remote.addFolder('file:/tmp/new/empty');
    await env.fullSync();
    expectNothingHappened(env);

    env.remote.removeCollection('file:/tmp/new');
    env.remote.addFile('file:/tmp/renamed/server-only.md', 'server');
    env.remote.removeCollection('file:/tmp/out');
    await env.fullSync();
    expectNothingHappened(env);

    env.remote.removeCollection('file:');
    await env.fullSync();
    expectNothingHappened(env);
  });

  it('[SPEC:EXT-5] deleting vault folders on either side is unaffected by them', async () => {
    const env = await buildWithOutsideEntries({
      localDirs: ['gone-on-server'],
      remoteDirs: ['gone-on-disk'],
      trackedDirs: ['gone-on-server', 'gone-on-disk'],
    });

    await env.fullSync();

    expect(env.summary().errors).toEqual([]);
    expect(env.client.deleteCollection.mock.calls).toEqual([['gone-on-disk']]);
    expect(env.remoteWrites()).toBe(1);
    expect(env.disk.removed).toEqual(['gone-on-server']);
    for (const dir of EXT_DIRS) expect(env.remote.folders.has(dir)).toBe(true);
    expectOutsideUntouched(env);
  });

  it('[SPEC:EXT-5] a server rename from the vault to outside is only the deletion of the vault file', async () => {
    const env = await buildWithOutsideEntries({
      files: [{ path: 'moved.md', content: 'note', onDisk: true, tracked: true }],
    });
    env.remote.addFile('file:/tmp/out/moved.md', 'note');
    env.remote.fileIds.set('file:/tmp/out/moved.md', 'fid-moved.md');

    await env.fullSync();

    expect(env.summary().errors).toEqual([]);
    expect(env.disk.removed).toEqual(['moved.md']);
    expect(env.db.getFile('moved.md')).toBeUndefined();
    expect(env.remoteWrites()).toBe(0);
    expect(env.remote.files.get('file:/tmp/out/moved.md')).toBe('note');
    expectOutsideUntouched(env);
  });

  it('[SPEC:EXT-5] a server rename from outside into the vault is only the download of the vault file', async () => {
    const env = await buildWithOutsideEntries();
    await env.fullSync();
    env.remote.files.delete(EXT_OTHER);
    env.remote.addFile('back.md', 'server');
    env.remote.fileIds.set('back.md', `fid-${EXT_OTHER}`);

    await env.fullSync();

    expect(counts(env.summary())).toEqual({ ...NOTHING, downloaded: 1 });
    expect(env.disk.contents.get('back.md')).toBe('server');
    expect(env.disk.removed).toEqual([]);
    expect(env.remoteWrites()).toBe(0);
    expectOutsideUntouched(env);
  });

  it('[SPEC:EXT-5] a name that only contains `file:` below a folder is an ordinary vault file', async () => {
    const env = await buildWithOutsideEntries();
    env.remote.addFile('sub/file:x.md', 'ordinary');

    await env.fullSync();

    expect(counts(env.summary())).toEqual({ ...NOTHING, downloaded: 1 });
    expect(env.disk.contents.get('sub/file:x.md')).toBe('ordinary');
    expectOutsideUntouched(env);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The two clients: PROPFIND and REPORT bodies that name entries outside the vault.

const mockRequestUrl = requestUrl as unknown as Mock;

const clientSettings: DavSyncSettings = {
  ...DEFAULT_SETTINGS,
  serverUrl: 'https://nc/remote.php/dav/files/alice/',
  username: 'alice',
  deviceId: 'device-abcd1234',
};

const HREF_ROOT = '/remote.php/dav/files/alice/Vault';

const entry = (rel: string, collection = false): string => `
  <d:response>
    <d:href>${HREF_ROOT}/${rel}</d:href>
    <d:propstat>
      <d:prop>
        <d:getetag>"etag"</d:getetag>
        <d:getcontentlength>6</d:getcontentlength>
        <d:getlastmodified>Mon, 12 Jan 2026 10:00:00 GMT</d:getlastmodified>
        <d:resourcetype>${collection ? '<d:collection/>' : ''}</d:resourcetype>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>`;

const gone = (rel: string): string => `
  <d:response>
    <d:href>${HREF_ROOT}/${rel}</d:href>
    <d:status>HTTP/1.1 404 Not Found</d:status>
  </d:response>`;

const multistatus = (body: string, token = ''): string =>
  `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">${body}${token}</d:multistatus>`;

const reply = (text: string) =>
  Promise.resolve({ status: 207, text, json: {}, arrayBuffer: new ArrayBuffer(0), headers: {} });

// Both spellings of the colon, as servers encode it differently.
const TREE = [
  entry('', true),
  entry('top.md'),
  entry('dir/', true),
  entry('dir/in.md'),
  entry('file%3A/', true),
  entry('file%3A/tmp/', true),
  entry('file%3A/tmp/out/', true),
  entry('file%3A/tmp/out/real.md'),
  entry('file:/tmp/plain.md'),
];

// One multistatus for a Depth:infinity request; for Depth:1, the requested collection and its direct children.
function serveTree(): void {
  mockRequestUrl.mockImplementation((params: { url: string; headers: Record<string, string> }) => {
    if (params.headers.Depth !== '1') return reply(multistatus(TREE.join('')));
    const path = decodeURIComponent(new URL(params.url).pathname).replace(/\/+$/, '');
    const under = TREE.filter((xml) => {
      const href = decodeURIComponent(/<d:href>(.*?)<\/d:href>/.exec(xml)![1]).replace(/\/+$/, '');
      return href === path || href.slice(0, href.lastIndexOf('/')) === path;
    });
    return reply(multistatus(under.join('')));
  });
}

const requestedUrls = (): string[] =>
  mockRequestUrl.mock.calls.map(([params]) => decodeURIComponent((params as { url: string }).url));

const CLIENTS: ReadonlyArray<[string, () => IWebDAVClient]> = [
  ['NextcloudClient', () => new NextcloudClient(clientSettings, () => 'pw', 'Vault')],
  ['StandardWebDAVClient', () => new StandardWebDAVClient(clientSettings, () => 'pw', 'Vault')],
];

describe.each(CLIENTS)('[SPEC:EXT-5] %s listings leave out entries outside the vault', (_name, create) => {
  beforeEach(() => {
    mockRequestUrl.mockReset();
    serveTree();
  });

  it('[SPEC:EXT-5] getFiles returns the vault files only and asks nothing about the others', async () => {
    const files = await create().getFiles('');

    expect(files.map((f) => f.path).sort()).toEqual(['dir/in.md', 'top.md']);
    expect(requestedUrls().filter((url) => url.includes('file:'))).toEqual([]);
  });

  it('[SPEC:EXT-5] getDirectories returns the vault folders only and asks nothing about the others', async () => {
    const dirs = await create().getDirectories('');

    expect(dirs.map((d) => d.path)).toEqual(['dir']);
    expect(requestedUrls().filter((url) => url.includes('file:'))).toEqual([]);
  });
});

// The plain WebDAV client has no change report: it always falls back to a full listing.
describe('[SPEC:EXT-5] NextcloudClient change report', () => {
  it('[SPEC:EXT-5] neither modified nor deleted entries outside the vault are returned', async () => {
    mockRequestUrl.mockReset();
    mockRequestUrl.mockImplementation(() => reply(multistatus(
      entry('top.md') + entry('file%3A/tmp/out/real.md') + gone('old.md') + gone('file%3A/tmp/out/gone.md'),
      '<d:sync-token>tok-2</d:sync-token>',
    )));

    const changes = await new NextcloudClient(clientSettings, () => 'pw', 'Vault').getChanges('tok-1');

    expect(changes.modified.map((f) => f.path)).toEqual(['top.md']);
    expect(changes.deleted).toEqual(['old.md']);
  });
});
