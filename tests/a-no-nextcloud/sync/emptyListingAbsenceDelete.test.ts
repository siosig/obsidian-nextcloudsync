// [SPEC:EAD-1] [SPEC:EAD-2] [SPEC:EAD-3] [SPEC:EAD-4] An empty remote listing is a listing, not a
// reason to stop reconciling (GitHub issue #50): a note deleted on another device must still be trashed
// here when the remote listing is empty, otherwise a small vault never converges.
//
// Deleting on an empty listing is safe: a non-207 listing response throws and a missing vault folder is a
// separate case (VRR-*), so an empty array means the server really answered "nothing here". No file is
// trashed on the listing alone: each candidate gets a Depth 0 PROPFIND that must return 404 (EAD-3), and
// the breaker refuses the batch when too much of the vault looks gone at once (EAD-4). (docs/spec.md §8)
//
// These tests drive the REAL SyncEngine against a real StateDB (in-memory DataAdapter); only the WebDAV
// client, the LocalAdapter and Obsidian's App are test doubles, because the bug lives in the classification.
import { DataAdapter } from 'obsidian';
import { describe, it, expect, beforeEach, doubles } from '../../testkit';
import { SyncEngine } from '../../../src/sync/SyncEngine';
import { StateDB } from '../../../src/data/StateDB';
import { DEFAULT_SETTINGS, FileState, RemoteFileInfo, SyncSessionSummary } from '../../../src/types';
import { sha256 } from '../../../src/util/hash';
import { TFile } from '../support/obsidian';
import { rootListing } from '../support/rootListing';

const enc = new TextEncoder();
const dec = new TextDecoder();
const toBuf = (s: string): ArrayBuffer => enc.encode(s).buffer as ArrayBuffer;
const PLUGIN_DIR = '.obsidian/plugins/nextcloud-sync';

// 1970. Far enough from both `now` and the last-sync time that the stat-signature fast-path is not
// suppressed by its safety window, so a tracked file with a matching signature reads as "locally
// unchanged" and is never queued for upload.
const BASE_MTIME = 1_000;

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

// In-memory local vault. `listVaultFiles` is what the full scan enumerates, so it is derived from the
// file map rather than fixed: a file the sync trashes disappears from the next scan on its own.
function makeLocalAdapter(files: Record<string, string>) {
  const sizeOf = (p: string): number => enc.encode(files[p]).length;
  return {
    files,
    listVaultFiles: doubles.fn(() =>
      Object.keys(files).map(p => ({ path: p, size: sizeOf(p), mtime: BASE_MTIME }))),
    list: doubles.fn(async () => ({ files: [], folders: [] })), // no dot paths in these vaults
    stat: doubles.fn(async (p: string) => (p in files ? { size: sizeOf(p), mtime: BASE_MTIME } : null)),
    exists: doubles.fn(async (p: string) => p in files),
    read: doubles.fn(async (p: string) => files[p] ?? ''),
    readBinary: doubles.fn(async (p: string) => toBuf(files[p] ?? '')),
    atomicWrite: doubles.fn(async (p: string, d: string) => { files[p] = d; }),
    atomicWriteBinary: doubles.fn(async (p: string, d: ArrayBuffer) => { files[p] = dec.decode(d); }),
    writeBinary: doubles.fn(async (p: string, d: ArrayBuffer) => { files[p] = dec.decode(d); }),
    remove: doubles.fn(async (p: string) => { delete files[p]; }),
  };
}

// What the client double answers with, mutable between syncs within one test.
interface RemoteWorld {
  // The full-scan listing (`getFiles('')`).
  listing: RemoteFileInfo[];
  // Vault root ETag. Constant across syncs means "nothing changed" → short-circuit.
  rootEtag: string | null;
  // The per-candidate Depth 0 re-check: a blanket answer, a per-path answer, or `'reject'` for a client that cannot answer at all.
  exists: boolean | 'reject' | ((path: string) => boolean);
}

async function buildEngine(vault: Record<string, string>, world: RemoteWorld) {
  const stateDB = new StateDB(makeStateAdapter(), PLUGIN_DIR, 'dev1');
  await stateDB.load();
  const localAdapter = makeLocalAdapter(vault);

  const client = {
    getRootEtag: doubles.fn(async () => world.rootEtag),
    getFiles: doubles.fn(async () => world.listing),
    getSyncToken: doubles.fn(async (): Promise<string | null> => null), // Nextcloud: REPORT unsupported
    remoteExists: doubles.fn(async (p: string) => {
      if (world.exists === 'reject') throw new Error('offline');
      return typeof world.exists === 'function' ? world.exists(p) : world.exists;
    }),
    statFile: doubles.fn(async (): Promise<RemoteFileInfo | null> => null),
    uploadFile: doubles.fn(async () => undefined),
    deleteFile: doubles.fn(async () => undefined),
    getDirectories: doubles.fn(async () => []),
    createDirectory: doubles.fn(async () => undefined),
    deleteCollection: doubles.fn(async () => undefined),
    isRemoteDirEmpty: doubles.fn(async () => true),
    recalcChecksum: doubles.fn(async (): Promise<string | null> => null),
    downloadFile: doubles.fn(async () => toBuf('')),
  };
  // isNextcloud drives two things this file depends on: the root-ETag short-circuit (Nextcloud-only)
  // and the "the server reports checksums" assumption that keeps uploads from re-statting.
  const createClient = doubles.fn(async () => ({ client, features: { isNextcloud: true } }));

  const trashed: string[] = [];
  const app = {
    vault: {
      adapter: {
        exists: doubles.fn(async (p: string) => p in vault),
        list: doubles.fn(async () => rootListing(Object.keys(vault))),
        remove: doubles.fn(async (p: string) => { delete vault[p]; }),
        mkdir: doubles.fn(async () => undefined),
      },
      getAbstractFileByPath: (p: string) => (p in vault ? new TFile(p) : null),
      getAllFolders: () => [],
    },
    fileManager: {
      trashFile: doubles.fn(async (f: TFile) => { trashed.push(f.path); delete vault[f.path]; }),
    },
  };

  const logs: string[] = [];
  const logger = { log: doubles.fn(async (m: string) => { logs.push(m); }) };
  const statusBar = { setStatus: doubles.fn(), setSyncComplete: doubles.fn(), setProgress: doubles.fn() };

  const engine = new SyncEngine({
    app, settings: { ...DEFAULT_SETTINGS, syncOnWifiOnly: false },
    localAdapter, stateDB, statusBar, webdavFactory: { createClient }, logger,
    pluginDir: PLUGIN_DIR, configDir: '.obsidian',
  } as never);

  const sync = async (): Promise<SyncSessionSummary> => {
    await engine.syncManual({ manual: true });
    await stateDB.flush(); // drain the debounced requestSave() timer
    return engine.getLastSessionSummary()!;
  };

  return { engine, stateDB, localAdapter, client, app, trashed, logs, sync, vault };
}

// Records `path` as converged: the recorded hash matches the body on disk, and the stat signature
// matches what the vault double reports. Both matter — the signature keeps the file out of the upload
// pass, and the hash is what the absence pass compares against before considering it a candidate.
async function track(stateDB: StateDB, path: string, body: string): Promise<FileState> {
  const hash = await sha256(toBuf(body));
  const size = enc.encode(body).length;
  const fs: FileState = {
    path, localHash: hash, remoteId: hash, idType: 'sha256',
    size, mtime: BASE_MTIME, remoteFileId: `fid-${path}`, isConflicted: false,
    localMtime: BASE_MTIME, localSize: size, remoteMtime: BASE_MTIME,
  };
  stateDB.setFile(fs);
  return fs;
}

beforeEach(() => {
  // testEnvironment is 'node'; isBlockedByWifiOnly reads navigator.connection. syncOnWifiOnly=false
  // short-circuits before it, but guard the global so this environment does not throw.
  (globalThis as { navigator?: unknown }).navigator ??= {};
});

describe('[SPEC:EAD-1] the last file in a vault, deleted on another device, is deleted here', () => {
  it('confirms the absence with a Depth 0 re-check and trashes the file', async () => {
    const world: RemoteWorld = { listing: [], rootEtag: 'etag-empty', exists: false };
    const h = await buildEngine({ '\u30e1\u30e2.md': 'note body' }, world);
    await track(h.stateDB, '\u30e1\u30e2.md', 'note body');

    const summary = await h.sync();

    // The listing said nothing; the server was asked about this one path directly, and said 404.
    expect(h.client.getFiles).toHaveBeenCalledTimes(1);
    expect(h.client.remoteExists).toHaveBeenCalledTimes(1);
    expect(h.client.remoteExists).toHaveBeenCalledWith('\u30e1\u30e2.md');

    expect(h.trashed).toEqual(['\u30e1\u30e2.md']);
    expect(h.app.fileManager.trashFile).toHaveBeenCalledTimes(1);
    expect(h.vault['\u30e1\u30e2.md']).toBeUndefined();
    expect(h.stateDB.getFile('\u30e1\u30e2.md')).toBeUndefined(); // FR-005: no ghost left for the rebuild
    expect(summary.errorCount).toBe(0);

    // A remote deletion applied locally is counted by processRemoteDeletion, which has always
    // incremented `downloadedCount` (the "changes brought down from the server" counter) rather than
    // `deletedCount` (which counts local deletions pushed UP).
    expect(summary.downloadedCount).toBe(1);

    // Nothing was pushed the other way: the file is gone because the server says so, and it is not
    // re-uploaded, nor is a DELETE sent for a file that is already absent there.
    expect(h.client.uploadFile).not.toHaveBeenCalled();
    expect(h.client.deleteFile).not.toHaveBeenCalled();
  });
});

describe('[SPEC:EAD-2] the deleted file does not come back on the next sync', () => {
  it('is absent from the State-rebuilt listing when the next scan short-circuits', async () => {
    // An empty listing (the bug's condition) over two tracked files, where the re-check confirms one
    // gone and one still there. The survivor is what keeps this vault in the incremental path at all:
    // once State holds no files and there is no sync token, the next session is classified as a FIRST
    // sync and takes the initial-sync route instead — so a listing "rebuilt from State with 0 files"
    // is not a state the engine can be in (that vault shape is covered separately below). With one
    // file left, the short-circuit is reached and the question this test exists to answer can be asked
    // directly: is the deleted path in what the rebuild produces?
    const world: RemoteWorld = {
      listing: [], rootEtag: 'etag-stable', exists: (p) => p === 'keep.md',
    };
    const h = await buildEngine({ '\u30e1\u30e2.md': 'gone body', 'keep.md': 'kept body' }, world);
    await track(h.stateDB, '\u30e1\u30e2.md', 'gone body');
    await track(h.stateDB, 'keep.md', 'kept body');

    await h.sync();
    expect(h.trashed).toEqual(['\u30e1\u30e2.md']);
    expect(h.stateDB.getFile('\u30e1\u30e2.md')).toBeUndefined();

    const summary = await h.sync();

    // The root ETag has not moved, so the second scan rebuilds the listing from State instead of
    // asking the server for it.
    expect(h.client.getFiles).toHaveBeenCalledTimes(1);
    expect(h.logs.join('\n')).toContain('SHORT-CIRCUIT');
    expect(h.logs.join('\n')).toContain('rebuilt 1 files'); // keep.md only — the deleted path is gone

    // Nothing resurrects it: no second trash, no download, no upload, and it stays out of both the
    // vault and State.
    expect(h.trashed).toEqual(['\u30e1\u30e2.md']);
    expect(h.vault['\u30e1\u30e2.md']).toBeUndefined();
    expect(h.stateDB.getFile('\u30e1\u30e2.md')).toBeUndefined();
    expect(h.client.downloadFile).not.toHaveBeenCalled();
    expect(h.client.uploadFile).not.toHaveBeenCalled();
    expect(summary.uploadedCount).toBe(0);
    expect(summary.downloadedCount).toBe(0);
    expect(summary.errorCount).toBe(0);
  });

  it('is not re-uploaded when emptying the vault sends the next sync down the initial-sync path', async () => {
    // The reporter's exact vault: one file, now deleted on both sides. State is empty afterwards, so
    // the next session is a "first sync" — the one path that could plausibly push the local file back
    // up. It cannot here, because the file is gone locally too; this pins that the fix converges
    // rather than trading a stranded file for a resurrected one.
    const world: RemoteWorld = { listing: [], rootEtag: 'etag-empty', exists: false };
    const h = await buildEngine({ '\u30e1\u30e2.md': 'note body' }, world);
    await track(h.stateDB, '\u30e1\u30e2.md', 'note body');

    await h.sync();
    expect(h.trashed).toEqual(['\u30e1\u30e2.md']);

    const summary = await h.sync();

    expect(h.trashed).toEqual(['\u30e1\u30e2.md']); // not trashed twice
    expect(h.vault['\u30e1\u30e2.md']).toBeUndefined();
    expect(h.stateDB.getFile('\u30e1\u30e2.md')).toBeUndefined();
    expect(h.client.uploadFile).not.toHaveBeenCalled();
    expect(summary.uploadedCount).toBe(0);
    expect(summary.errorCount).toBe(0);
  });
});

describe('[SPEC:EAD-3] a file the server still has is kept, whatever the listing said', () => {
  it('keeps it when the re-check says it is there', async () => {
    // A listing that is wrong about a file it omitted. The re-check is the only thing standing between
    // that and a deleted note, so it is asked, and its answer wins over the listing.
    const world: RemoteWorld = { listing: [], rootEtag: 'etag-empty', exists: true };
    const h = await buildEngine({ '\u30e1\u30e2.md': 'note body' }, world);
    await track(h.stateDB, '\u30e1\u30e2.md', 'note body');

    const summary = await h.sync();

    expect(h.client.remoteExists).toHaveBeenCalledWith('\u30e1\u30e2.md');
    expect(h.trashed).toEqual([]);
    expect(h.vault['\u30e1\u30e2.md']).toBe('note body');
    expect(h.stateDB.getFile('\u30e1\u30e2.md')).toBeDefined();
    expect(summary.downloadedCount).toBe(0);
    expect(h.logs.join('\n')).toContain('re-check found it still on server');
  });

  it('keeps it when the server cannot be asked at all', async () => {
    // No answer is not the same as "gone" — the same rule the folder side follows (DTV-1). An
    // undecidable re-check falls back to "present", so an offline or erroring probe can never delete.
    const world: RemoteWorld = { listing: [], rootEtag: 'etag-empty', exists: 'reject' };
    const h = await buildEngine({ '\u30e1\u30e2.md': 'note body' }, world);
    await track(h.stateDB, '\u30e1\u30e2.md', 'note body');

    await h.sync();

    expect(h.client.remoteExists).toHaveBeenCalledWith('\u30e1\u30e2.md');
    expect(h.trashed).toEqual([]);
    expect(h.vault['\u30e1\u30e2.md']).toBe('note body');
    expect(h.stateDB.getFile('\u30e1\u30e2.md')).toBeDefined();
  });
});

describe('[SPEC:EAD-4] the breaker still refuses a vault-sized batch, and local edits are not candidates', () => {
  it('refuses 21 candidates against a limit of 20 without asking the server about any of them', async () => {
    // massDeleteLimit: -1 (the default) means max(20, 20% of tracked) → 20 for 21 tracked files. The
    // breaker fires BEFORE the re-check loop, so a listing that lost the whole vault costs zero extra
    // round-trips and destroys nothing.
    const vault: Record<string, string> = {};
    for (let i = 0; i < 21; i++) vault[`note-${i}.md`] = `body ${i}`;
    const world: RemoteWorld = { listing: [], rootEtag: 'etag-empty', exists: false };
    const h = await buildEngine(vault, world);
    for (let i = 0; i < 21; i++) await track(h.stateDB, `note-${i}.md`, `body ${i}`);

    const summary = await h.sync();

    expect(h.client.remoteExists).not.toHaveBeenCalled();
    expect(h.trashed).toEqual([]);
    expect(h.stateDB.getAllFiles()).toHaveLength(21);
    expect(summary.errors.map(e => e.path)).toContain('(mass-delete breaker)');
    expect(h.logs.join('\n')).toContain('exceeds safety limit (20)');
  });

  it('leaves a locally edited file out of the candidate set and uploads it instead', async () => {
    // The edit is the whole point: absence deletion compares real content against the recorded base,
    // never mtime, so a file whose body has moved on is protected and pushed up rather than trashed —
    // the resurrection side of a delete/edit race, which the user still has locally.
    const world: RemoteWorld = { listing: [], rootEtag: 'etag-empty', exists: true };
    const h = await buildEngine({ '\u30e1\u30e2.md': 'edited body, longer than the base' }, world);
    await track(h.stateDB, '\u30e1\u30e2.md', 'base body'); // recorded hash/size ≠ what is on disk now

    const summary = await h.sync();

    expect(h.client.uploadFile).toHaveBeenCalledTimes(1);
    expect(h.client.uploadFile).toHaveBeenCalledWith('\u30e1\u30e2.md', expect.anything(), BASE_MTIME, expect.anything());
    expect(summary.uploadedCount).toBe(1);

    // Nothing was trashed, and the file is still tracked — now against the body that was uploaded.
    expect(h.trashed).toEqual([]);
    expect(h.vault['\u30e1\u30e2.md']).toBe('edited body, longer than the base');
    expect(h.stateDB.getFile('\u30e1\u30e2.md')!.localHash).toBe(await sha256(toBuf('edited body, longer than the base')));
    expect(summary.errorCount).toBe(0);
  });
});
