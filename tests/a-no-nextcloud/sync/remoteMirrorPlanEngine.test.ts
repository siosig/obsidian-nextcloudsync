// [SPEC:MIR-1] Regression: planRemoteMirror must lazily connect via ensureClient (like a normal sync),
// not read a possibly-null this.client, which aborted with "Not signed in" before any sync had run.
import { describe, it, expect, doubles, type Mock } from '../../testkit';
import { SyncEngine } from '../../../src/sync/SyncEngine';
import { sha256 } from '../../../src/util/hash';
import {
  DavSyncSettings, NextcloudFeatures, RemoteFileInfo, RemoteRootMissingError,
} from '../../../src/types';

const remote = (path: string, checksum: string | null): RemoteFileInfo => ({
  path, fileId: null, checksum, etag: null, size: 1, lastModified: 0,
});

function settings(): DavSyncSettings {
  return {
    configDir: '.obsidian', syncConfigFolder: false, excludedFolders: [], maxFileSizeMB: 0,
    networkConcurrency: 4,
    configSync: { appearance: false, themesSnippets: false, hotkeys: false, corePlugins: false, bookmarks: false },
  } as unknown as DavSyncSettings;
}

function makeEngine(over: {
  getFiles?: Mock;
  createThrows?: boolean;
  localFiles?: Array<{ path: string; content: Uint8Array }>;
  recalcChecksum?: Mock;
  getDirectories?: Mock;
}) {
  const feats: NextcloudFeatures = {
    isNextcloud: true, version: '30', hasChecksums: true, hasFilesLocking: false,
    hasBulkUpload: false, hasAccountDav: true, syncToken: null,
  };
  const localFiles = over.localFiles ?? [];
  const byPath = new Map(localFiles.map((f) => [f.path, f.content]));
  const client = {
    getFiles: over.getFiles ?? doubles.fn(async () => [] as RemoteFileInfo[]),
    recalcChecksum: over.recalcChecksum ?? doubles.fn(async () => null),
    getDirectories: over.getDirectories ?? doubles.fn(async () => []),
  };
  const localAdapter = {
    listVaultFiles: () => localFiles.map((f) => ({ path: f.path, size: f.content.byteLength, mtime: 0 })),
    list: doubles.fn(async () => ({ files: [], folders: [] })),
    stat: doubles.fn(async () => null),
    readBinary: doubles.fn(async (p: string) => {
      const c = byPath.get(p);
      return (c ? c.buffer.slice(c.byteOffset, c.byteOffset + c.byteLength) : new ArrayBuffer(0)) as ArrayBuffer;
    }),
  };
  const vault = { adapter: localAdapter, getAllFolders: () => [] };
  const stateDB = { getFile: () => undefined, getAllFiles: () => [], getAllDirs: () => [] };
  const createClient = over.createThrows
    ? doubles.fn(async () => { throw new Error('no credentials'); })
    : doubles.fn(async () => ({ client, features: feats }));
  const engine = new SyncEngine({
    app: { vault, fileManager: {} }, settings: settings(), localAdapter,
    stateDB, statusBar: {}, webdavFactory: { createClient }, onFeatures: doubles.fn(),
    pluginDir: '.obsidian/plugins/nextcloud-sync', configDir: '.obsidian',
  } as never);
  return { engine, client, createClient };
}

describe('[SPEC:MIR-1] SyncEngine.planRemoteMirror — connects on demand', () => {
  it('connects via ensureClient (does not require a prior sync) and classifies the remote', async () => {
    const getFiles = doubles.fn(async () => [remote('a.md', 'ha'), remote('b.md', 'hb')]);
    const { engine, createClient } = makeEngine({ getFiles });
    const plan = await engine.planRemoteMirror();
    expect(createClient).toHaveBeenCalledTimes(1); // built the client itself — no "Not signed in"
    expect(plan.ok).toBe(true);
    expect(plan.downloads.map((d) => d.path).sort()).toEqual(['a.md', 'b.md']);
  });

  it('[SPEC:MIR-1] skips an identical file whose server checksum was absent but is resolved on demand (no re-download)', async () => {
    // Migration case: the remote file was placed by another tool → PROPFIND returns checksum=null.
    // planRemoteMirror must recalc the checksum server-side (no download) so an identical local file
    // is SKIPPED, not re-downloaded (SC-004).
    const content = new TextEncoder().encode('same bytes on both sides');
    const hash = await sha256(content.buffer.slice(0) as ArrayBuffer);
    const getFiles = doubles.fn(async () => [remote('same.md', null)]); // server has no stored checksum
    const recalcChecksum = doubles.fn(async () => hash); // server computes it on demand (no download)
    const { engine } = makeEngine({
      getFiles, recalcChecksum,
      localFiles: [{ path: 'same.md', content }],
    });
    const plan = await engine.planRemoteMirror();
    expect(recalcChecksum).toHaveBeenCalledWith('same.md');
    expect(plan.downloads).toHaveLength(0); // NOT re-downloaded
    expect(plan.skipCount).toBe(1);
  });

  it('returns ok:false (not a crash) when the server cannot be connected', async () => {
    const { engine } = makeEngine({ createThrows: true });
    const plan = await engine.planRemoteMirror();
    expect(plan.ok).toBe(false);
    expect(plan.reason).toContain('Not connected');
    expect(plan.deleteFiles).toHaveLength(0);
  });

  it('returns ok:false when the remote listing throws (abort gate, zero deletions)', async () => {
    const getFiles = doubles.fn(async () => { throw new Error('PROPFIND 500'); });
    const { engine } = makeEngine({ getFiles });
    const plan = await engine.planRemoteMirror();
    expect(plan.ok).toBe(false);
    expect(plan.reason).toContain('Failed to list the remote');
    expect(plan.deleteFiles).toHaveLength(0);
  });

  it('[SPEC:MIR-6] returns ok:false with zero deletions or creations when the folder listing throws', async () => {
    const getDirectories = doubles.fn(async () => { throw new Error('boom'); });
    const { engine } = makeEngine({
      getDirectories,
      localFiles: [{ path: 'keepme.md', content: new TextEncoder().encode('local only') }],
    });
    const plan = await engine.planRemoteMirror();

    expect(plan.ok).toBe(false);
    expect(plan.reason).toMatch(/^Failed to list the remote/);
    expect(plan.deleteFiles).toHaveLength(0);
    expect(plan.deleteDirs).toHaveLength(0);
    expect(plan.createDirs).toHaveLength(0);
  });

  it('[SPEC:VRR-6] plans zero deletions when the vault folder itself is missing from the server', async () => {
    // Mirror-from-remote deletes whatever the listing does not hold, so a root 404 read as "[]" would plan the
    // deletion of every local file. The typed throw routes it through the abort gate, which keeps the plan
    // empty: it must stay `ok:false`, never "mirror an empty server". The repair is the sync path's (VRR-1).
    const getFiles = doubles.fn(async (): Promise<RemoteFileInfo[]> => { throw new RemoteRootMissingError(); });
    const { engine } = makeEngine({
      getFiles,
      localFiles: [{ path: 'keepme.md', content: new TextEncoder().encode('local only') }],
    });
    const plan = await engine.planRemoteMirror();

    expect(plan.ok).toBe(false);
    expect(plan.reason).toContain('Failed to list the remote');
    expect(plan.deleteFiles).toHaveLength(0);
    expect(plan.deleteDirs).toHaveLength(0);
    expect(plan.downloads).toHaveLength(0);
  });
});

describe('[SPEC:EXCL-ALIAS-4] SyncEngine.planRemoteMirror — another spelling of a protected folder is out of scope', () => {
  it('plans no download for a server path under another spelling of .git, .trash or the config folder', async () => {
    const getFiles = doubles.fn(async () => [
      remote('a.md', 'ha'),
      remote('.Obsidian/snippets/a.css', 'h1'),
      remote('OBSIDI~1/snippets/a.css', 'h2'),
      remote('.GIT/config', 'h3'),
      remote('GIT~1/config', 'h4'),
      remote('.Trash/n.md', 'h5'),
      remote('.GITHUB/workflows/ci.yml', 'h6'),
    ]);
    const { engine } = makeEngine({ getFiles });

    const plan = await engine.planRemoteMirror();

    expect(plan.ok).toBe(true);
    // `.GITHUB` only shares a prefix with `.git`: a root dot folder that syncs.
    expect(plan.downloads.map((d) => d.path).sort()).toEqual(['.GITHUB/workflows/ci.yml', 'a.md']);
  });
});
