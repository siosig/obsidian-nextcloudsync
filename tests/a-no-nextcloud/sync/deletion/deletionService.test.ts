// Direct tests for DeletionService.
//
// No [SPEC:...] tags: DEL-*, SG-* and MDV-* stay with the engine-level suites.
//
// Both directions can destroy data if they decide wrong, so both are written as "what has to be true
// before anything is removed".
//
// Outbound: a local deletion is propagated ONLY on a real content hash proving the server copy never
// diverged. An etag or a size is not proof, and the code declines rather than guessing.
//
// Inbound: the scope guard is a security boundary. A compromised server can fabricate a deletion for
// `.obsidian/...`, and that check is the only thing between it and a raw filesystem remove.
import { describe, it, expect, beforeEach, doubles } from '../../../testkit';
import { DeletionService, DeletionDeps } from '../../../../src/sync/deletion/DeletionService';
import { SyncJournal } from '../../../../src/sync/session/SyncJournal';
import { MergeBaseRecorder } from '../../../../src/sync/session/MergeBaseRecorder';
import {
  CrashGuard,
  crashEntryFor,
  crashGuardPath,
  createMemoryCrashGuard,
} from '../../../../src/sync/session/CrashGuard';
import { TransferService } from '../../../../src/sync/transfer/TransferService';
import { CrashEntry, FileState, RemoteFileInfo, SyncSessionSummary, NetworkError } from '../../../../src/types';
import { IWebDAVClient } from '../../../../src/network/IWebDAVClient';
import { TFile, TFolder, Notice } from '../../support/obsidian';
import { rootListing } from '../../support/rootListing';

function summary(): SyncSessionSummary {
  return {
    startedAt: 0, completedAt: null, uploadedCount: 0, downloadedCount: 0, deletedCount: 0,
    mergedCount: 0, conflictedCount: 0, errorCount: 0, retriedFiles: [], pluginsNeedingRestart: [], errors: [], oversizeSkippedPaths: new Set(), ceilingSkippedPaths: new Set(), quarantinedPaths: new Set(),
  };
}

const remote = (over: Partial<RemoteFileInfo> = {}): RemoteFileInfo => ({
  path: 'note.md', fileId: 'fid', checksum: null, etag: '"e"', size: 10, lastModified: 2000, ...over,
});

const base = (over: Partial<FileState> = {}): FileState => ({
  path: 'note.md', localHash: 'BASE-HASH', remoteId: 'r', idType: 'etag', size: 10, mtime: 1000,
  remoteFileId: 'fid', isConflicted: false, ...over,
});

interface Opts {
  // What recalcChecksum returns; 'throw' makes it fail.
  recalc?: string | null | 'throw';
  // Vault-tracked abstract files, by path.
  vaultFiles?: Record<string, 'file' | 'folder'>;
  // Paths on the disk outside the vault index: adapter.stat() reports them as files.
  adapterPaths?: string[];
  deleteFails?: number | 'error';
  trashFails?: boolean;
  excluded?: (path: string) => boolean;
  // File paths the state DB tracks (a trashed folder drops its subtree).
  trackedFiles?: string[];
  // Directory paths the state DB tracks.
  trackedDirs?: string[];
  // What statFile returns; 'throw' makes the probe fail.
  stat?: RemoteFileInfo | null | 'throw';
}

function build(o: Opts = {}, over: Partial<DeletionDeps> = {}) {
  let trackedFiles = [...(o.trackedFiles ?? [])];
  let trackedDirs = [...(o.trackedDirs ?? [])];
  const onDisk = new Set(o.adapterPaths ?? []);
  const calls = {
    remoteDeletes: [] as string[],
    trashed: [] as string[],
    adapterRemoved: [] as string[],
    // Paths moved to the system trash through adapter.trashSystem (the default Deleted files setting).
    adapterTrashed: [] as string[],
    stateDeletes: [] as string[],
    stateDirDeletes: [] as string[],
    droppedBase: [] as string[],
    droppedSnapshot: [] as string[],
    markedOwn: [] as string[],
    history: [] as string[],
    downloads: [] as string[],
    // The expectation (sixth argument) each restore download was started with.
    expectations: [] as unknown[],
    stats: [] as string[],
    // Ordered log, so "ignore registered BEFORE trashFile" is checkable (FR-005).
    order: [] as string[],
  };

  const client = {
    recalcChecksum: async () => {
      if (o.recalc === 'throw') throw new Error('unsupported');
      return o.recalc ?? null;
    },
    statFile: async (p: string) => {
      calls.stats.push(p);
      if (o.stat === 'throw') throw new NetworkError(503, 'unavailable');
      return o.stat ?? null;
    },
    deleteFile: async (p: string) => {
      if (o.deleteFails === 'error') throw new Error('boom');
      if (typeof o.deleteFails === 'number') throw new NetworkError(o.deleteFails, '');
      calls.remoteDeletes.push(p);
    },
  } as unknown as IWebDAVClient;

  const deps: DeletionDeps = {
    app: {
      vault: {
        getAbstractFileByPath: (p: string) => {
          const kind = o.vaultFiles?.[p];
          if (kind === 'file') return new TFile(p);
          if (kind === 'folder') return new TFolder(p);
          return null;
        },
        // A disk that only knows the paths the test lists: stat answers for them until they are trashed.
        adapter: {
          // `exists` and `list` answer from the same paths as `stat` (the guard of docs/spec.md §9.3a compares them).
          exists: async (p: string) => onDisk.has(p),
          list: async () => rootListing(onDisk),
          stat: async (p: string) => (onDisk.has(p) ? { type: 'file', ctime: 0, mtime: 0, size: 0 } : null),
          trashSystem: async (p: string) => { calls.adapterTrashed.push(p); onDisk.delete(p); return true; },
          trashLocal: async (p: string) => { calls.adapterTrashed.push(p); onDisk.delete(p); },
          rmdir: async (p: string) => { calls.adapterRemoved.push(p); onDisk.delete(p); },
          remove: async (p: string) => { calls.adapterRemoved.push(p); onDisk.delete(p); },
        },
      },
      fileManager: {
        trashFile: async (f: TFile | TFolder) => {
          if (o.trashFails) throw new Error('EACCES');
          calls.trashed.push(f.path);
          calls.order.push(`trash:${f.path}`);
        },
      },
    } as unknown as DeletionDeps['app'],
    stateDB: {
      deleteFile: (p: string) => {
        calls.stateDeletes.push(p);
        trackedFiles = trackedFiles.filter((f) => f !== p);
      },
      getFile: (p: string) => (trackedFiles.includes(p) ? base({ path: p }) : undefined),
      getAllFiles: () => trackedFiles.map((path) => ({ path })),
      getAllDirs: () => trackedDirs.map((path) => ({ path })),
      deleteDir: (p: string) => {
        calls.stateDirDeletes.push(p);
        trackedDirs = trackedDirs.filter((d) => d !== p);
      },
    } as unknown as DeletionDeps['stateDB'],
    journal: Object.assign(new SyncJournal({}), {
      recordHistory: (p: string, op: string) => { calls.history.push(`${op}:${p}`); },
    }) as unknown as SyncJournal,
    mergeBase: {
      record: () => { /* noop */ },
      recordBytes: () => { /* noop */ },
      drop: (p: string) => { calls.droppedBase.push(p); },
    } as unknown as MergeBaseRecorder,
    transfer: {
      downloadFile: async (_c: unknown, r: RemoteFileInfo, _id: unknown, _t: unknown, _s: unknown, expected: unknown) => {
        calls.downloads.push(r.path);
        calls.expectations.push(expected);
      },
    } as unknown as TransferService,
    isSystemExcluded: o.excluded ?? (() => false),
    dropCleanSnapshot: (p: string) => { calls.droppedSnapshot.push(p); },
    markOwnEvent: (p: string) => {
      calls.markedOwn.push(p);
      calls.order.push(`ignore:${p}`);
    },
    // No ceiling and an empty guard by default, so only the crash-guard tests below ever consult it.
    crashGuard: createMemoryCrashGuard(),
    maxRequestSizeMB: () => 0,
    ...over,
  };

  return { deletion: new DeletionService(deps), client, calls };
}

describe('DeletionService.applyLocalDeletion — proof before propagation', () => {
  it('deletes on the server when the recomputed checksum matches our base', async () => {
    const { deletion, client, calls } = build({ recalc: 'BASE-HASH' });
    const s = summary();
    await deletion.applyLocalDeletion(client, remote(), base(), 'rid', 'etag', s);
    expect(calls.remoteDeletes).toEqual(['note.md']);
    expect(s.deletedCount).toBe(1);
    expect(calls.history).toEqual(['deleted:note.md']);
    expect(calls.stateDeletes).toEqual(['note.md']);
    expect(calls.droppedBase).toEqual(['note.md']);
  });

  it('uses the checksum the listing already carried instead of asking again', async () => {
    let asked = 0;
    const { deletion, client, calls } = build({}, {});
    (client as unknown as { recalcChecksum: () => Promise<string> }).recalcChecksum =
      async () => { asked++; return 'BASE-HASH'; };
    await deletion.applyLocalDeletion(client, remote({ checksum: 'BASE-HASH' }), base(), 'rid', 'etag', summary());
    expect(asked).toBe(0);
    expect(calls.remoteDeletes).toEqual(['note.md']);
  });

  it('RESTORES the remote copy when it diverged from our base', async () => {
    // Someone else edited the file after our last sync. Deleting it would discard their edit.
    const { deletion, client, calls } = build({ recalc: 'SOMEONE-ELSE-EDITED' });
    await deletion.applyLocalDeletion(client, remote(), base(), 'rid', 'etag', summary());
    expect(calls.remoteDeletes).toEqual([]);
    expect(calls.downloads).toEqual(['note.md']);
    expect(calls.stateDeletes).toEqual([]);
  });

  it('does NOTHING when the server cannot produce a checksum', async () => {
    // A plain WebDAV server, or a failed recalc. The etag and size are not proof of unchanged
    // content, so deleting here could discard a remote edit. The deletion still propagates via the
    // incremental token path later.
    for (const recalc of [null, 'throw' as const]) {
      const { deletion, client, calls } = build({ recalc });
      await deletion.applyLocalDeletion(client, remote(), base(), 'rid', 'etag', summary());
      expect(calls.remoteDeletes).toEqual([]);
      expect(calls.downloads).toEqual([]);
      expect(calls.stateDeletes).toEqual([]); // still tracked — nothing was decided
    }
  });

  it('treats a 404 as the desired end state', async () => {
    const { deletion, client, calls } = build({ recalc: 'BASE-HASH', deleteFails: 404 });
    await deletion.applyLocalDeletion(client, remote(), base(), 'rid', 'etag', summary());
    expect(calls.stateDeletes).toEqual(['note.md']); // already gone remotely ⇒ stop tracking
    expect(calls.droppedBase).toEqual(['note.md']);
  });

  it('propagates any other delete failure instead of dropping the entry', async () => {
    // Keeping the state entry is what makes the next sync retry rather than re-download.
    const { deletion, client, calls } = build({ recalc: 'BASE-HASH', deleteFails: 500 });
    await expect(
      deletion.applyLocalDeletion(client, remote(), base(), 'rid', 'etag', summary()),
    ).rejects.toThrow();
    expect(calls.stateDeletes).toEqual([]);
  });
});

describe('[SPEC:ETG-7] the restore download expects the local file to be absent', () => {
  // docs/spec.md §5.3b: the file was deleted locally, so a file that appears while the remote body is fetched is the
  // user's new work and must not be overwritten by the restore.
  it('passes an absent expectation when it restores a remote edit over a local deletion', async () => {
    const { deletion, client, calls } = build({ recalc: 'SOMEONE-ELSE-EDITED' });
    await deletion.applyLocalDeletion(client, remote(), base(), 'rid', 'etag', summary());
    expect(calls.downloads).toEqual(['note.md']);
    expect(calls.expectations).toEqual([{ kind: 'absent' }]);
  });
});

describe('DeletionService.processRemoteDeletion — the scope guard', () => {
  beforeEach(() => { Notice.instances = []; });

  it('ignores a server-reported deletion for a path outside sync scope', async () => {
    // A compromised server fabricating a deletion for the config folder must not reach the raw fs
    // remove below. This check is the boundary.
    const { deletion, calls } = build({
      excluded: (p) => p.startsWith('.obsidian/'),
      adapterPaths: ['.obsidian/plugins/other/main.js'],
    });
    await deletion.processRemoteDeletion('.obsidian/plugins/other/main.js', summary());
    expect(calls.adapterRemoved).toEqual([]);
    expect(calls.trashed).toEqual([]);
    expect(calls.stateDeletes).toEqual([]);
  });

  it('refuses a path that escapes the vault even when it is in scope', async () => {
    // Defense in depth: the boundary guard above should already have caught it.
    const { deletion, calls } = build({ adapterPaths: ['../outside.md', '/etc/passwd'] });
    await deletion.processRemoteDeletion('../outside.md', summary());
    await deletion.processRemoteDeletion('/etc/passwd', summary());
    expect(calls.adapterRemoved).toEqual([]);
  });
});

describe('DeletionService.processRemoteDeletion — applying it locally', () => {
  beforeEach(() => { Notice.instances = []; });

  it('routes a vault-tracked file through the user\'s own deletion setting', async () => {
    const { deletion, calls } = build({ vaultFiles: { 'note.md': 'file' } });
    const s = summary();
    await deletion.processRemoteDeletion('note.md', s);
    expect(calls.trashed).toEqual(['note.md']);
    expect(calls.adapterRemoved).toEqual([]); // never a raw remove for tracked content
    expect(s.downloadedCount).toBe(1);
    expect(calls.history).toEqual(['deleted:note.md']);
    expect(calls.stateDeletes).toEqual(['note.md']);
    expect(calls.droppedBase).toEqual(['note.md']);
  });

  it('handles a folder the same way', async () => {
    const { deletion, calls } = build({ vaultFiles: { Folder: 'folder' } });
    await deletion.processRemoteDeletion('Folder', summary());
    expect(calls.trashed).toEqual(['Folder']);
  });

  it('removes a config dotfile through the Deleted files setting, since the vault does not index it', async () => {
    const { deletion, calls } = build({ adapterPaths: ['.obsidian/bookmarks.json'] });
    await deletion.processRemoteDeletion('.obsidian/bookmarks.json', summary());
    expect(calls.adapterTrashed).toEqual(['.obsidian/bookmarks.json']);
    expect(calls.adapterRemoved).toEqual([]); // never a raw remove outside the user's setting
    expect(calls.stateDeletes).toEqual(['.obsidian/bookmarks.json']);
  });

  it('still cleans up state for a file that is already gone locally', async () => {
    const { deletion, calls } = build({ vaultFiles: {}, adapterPaths: [] });
    const s = summary();
    await deletion.processRemoteDeletion('note.md', s);
    expect(calls.trashed).toEqual([]);
    expect(calls.adapterRemoved).toEqual([]);
    expect(s.downloadedCount).toBe(0); // nothing was deleted, so nothing is counted
    expect(calls.stateDeletes).toEqual(['note.md']); // but tracking is dropped
  });

  it('keeps the state entry when the deletion fails, so the next sync retries', async () => {
    const { deletion, calls } = build({ vaultFiles: { 'note.md': 'file' }, trashFails: true });
    await deletion.processRemoteDeletion('note.md', summary());
    expect(calls.stateDeletes).toEqual([]);
    expect(calls.droppedBase).toEqual([]);
    expect(Notice.instances).toHaveLength(1); // and the user is told
  });

  it('does not abort the session for one failed deletion', async () => {
    const { deletion } = build({ vaultFiles: { 'note.md': 'file' }, trashFails: true });
    await expect(deletion.processRemoteDeletion('note.md', summary())).resolves.toEqual({ status: 'failed', message: expect.any(String) });
  });
});

describe('[SPEC:MDF-1] DeletionService.processRemoteDeletion — the reported outcome', () => {
  beforeEach(() => { Notice.instances = []; });

  it('reports deleted for a vault-tracked file', async () => {
    const { deletion } = build({ vaultFiles: { 'note.md': 'file' } });
    await expect(deletion.processRemoteDeletion('note.md', summary())).resolves.toEqual({ status: 'deleted' });
  });

  it('reports deleted for a vault-tracked folder', async () => {
    const { deletion } = build({ vaultFiles: { Folder: 'folder' } });
    await expect(deletion.processRemoteDeletion('Folder', summary())).resolves.toEqual({ status: 'deleted' });
  });

  it('reports deleted for a config dotfile removed through the Deleted files setting', async () => {
    const { deletion } = build({ adapterPaths: ['.obsidian/bookmarks.json'] });
    await expect(deletion.processRemoteDeletion('.obsidian/bookmarks.json', summary()))
      .resolves.toEqual({ status: 'deleted' });
  });

  it('reports absent when nothing is there locally', async () => {
    const { deletion } = build({ vaultFiles: {}, adapterPaths: [] });
    await expect(deletion.processRemoteDeletion('note.md', summary())).resolves.toEqual({ status: 'absent' });
  });

  it('reports ignored for a path outside sync scope', async () => {
    const { deletion } = build({
      excluded: (p) => p.startsWith('.obsidian/'),
      adapterPaths: ['.obsidian/plugins/other/main.js'],
    });
    await expect(deletion.processRemoteDeletion('.obsidian/plugins/other/main.js', summary()))
      .resolves.toEqual({ status: 'ignored' });
  });

  it('reports failed with a message when the trash fails, keeping state and notifying once', async () => {
    const { deletion, calls } = build({ vaultFiles: { 'note.md': 'file' }, trashFails: true });
    const outcome = await deletion.processRemoteDeletion('note.md', summary());
    expect(outcome.status).toBe('failed');
    if (outcome.status === 'failed') expect(outcome.message.length).toBeGreaterThan(0);
    expect(Notice.instances).toHaveLength(1);
    expect(calls.stateDeletes).toEqual([]);
  });
});

// Listing absence is not proof of remote deletion: the listing can drop a file, and a bare DELETE would
// destroy a copy the server really had. One Depth 0 PROPFIND answers both "is it there" and "what is its
// checksum", as in the guarded path and watch mode. (docs/plan.md §7.5)
describe('DeletionService.deleteLocallyMissing — proof before an unlisted DELETE', () => {
  // The file is tracked — that is the whole premise: a row saying "synced, now absent locally".
  const run = (o: Opts) => {
    const h = build({ trackedFiles: ['note.md'], ...o });
    const s = summary();
    return { h, s, go: () => h.deletion.deleteLocallyMissing(h.client, 'note.md', base(), s) };
  };

  it('[SPEC:GDP-14] asks the server before deciding, exactly once', async () => {
    const { h, go } = run({ stat: null });
    await go();
    expect(h.calls.stats).toEqual(['note.md']);
  });

  it('[SPEC:GDP-15] a 404 means nothing to delete: no DELETE, and the tracking goes', async () => {
    const { h, s, go } = run({ stat: null });

    expect(await go()).toBe('untracked');

    expect(h.calls.remoteDeletes).toEqual([]);
    expect(h.calls.stateDeletes).toEqual(['note.md']);
    expect(h.calls.droppedBase).toEqual(['note.md']);
    expect(h.calls.droppedSnapshot).toEqual(['note.md']);
    // Nothing was deleted on the server, so nothing is counted as deleted.
    expect(s.deletedCount).toBe(0);
  });

  it('[SPEC:GDP-16] present and unchanged: the deletion is real and propagates', async () => {
    const { h, s, go } = run({ stat: remote({ checksum: 'BASE-HASH' }) });

    expect(await go()).toBe('deleted');

    expect(h.calls.remoteDeletes).toEqual(['note.md']);
    expect(h.calls.stateDeletes).toEqual(['note.md']);
    expect(s.deletedCount).toBe(1);
  });

  // The file was absent from the listing but present and EDITED on the server; a bare DELETE would throw away another device's work.
  it('[SPEC:GDP-17] present but diverged: the remote copy is restored, never deleted', async () => {
    const { h, go } = run({ stat: remote({ checksum: 'THEIR-EDIT' }) });

    expect(await go()).toBe('restored');

    expect(h.calls.remoteDeletes).toEqual([]);
    expect(h.calls.downloads).toEqual(['note.md']);
    expect(h.calls.stateDeletes).toEqual([]); // still tracked — the file is back
  });

  it('[SPEC:GDP-18] present but unprovable (no checksum): kept, because absence of proof is not proof', async () => {
    const { h, go } = run({ stat: remote({ checksum: null }), recalc: null });

    expect(await go()).toBe('kept');

    expect(h.calls.remoteDeletes).toEqual([]);
    expect(h.calls.downloads).toEqual([]);
    expect(h.calls.stateDeletes).toEqual([]);
  });

  // An indeterminate answer keeps the tracking so the next sync retries. Dropping it would let
  // the next sync see the still-present remote file as new and download it back, quietly undoing the
  // user's deletion.
  it('[SPEC:GDP-19] an unanswerable probe deletes nothing and leaves the tracking for the next sync', async () => {
    const { h, go } = run({ stat: 'throw' });

    await expect(go()).rejects.toThrow();

    expect(h.calls.remoteDeletes).toEqual([]);
    expect(h.calls.stateDeletes).toEqual([]);
    expect(h.calls.droppedBase).toEqual([]);
  });

  it('[SPEC:GDP-19] a DELETE that really fails also keeps the tracking', async () => {
    const { h, go } = run({ stat: remote({ checksum: 'BASE-HASH' }), deleteFails: 423 });

    await expect(go()).rejects.toThrow();

    expect(h.calls.stateDeletes).toEqual([]);
  });
});

// A server copy over the request ceiling is processed under the crash guard (docs/spec.md §9.4c). A version that
// stopped the app twice is left out: no DELETE, no restore, tracking and local state untouched, and the path is
// reported through the journal. Anything else is handled exactly as without the guard.
describe('[SPEC:CGD-5] DeletionService.deleteLocallyMissing — the crash guard', () => {
  // 0.001 MB = floor(0.001 x 1048576) = 1048 bytes.
  const LIMIT_MB = 0.001;
  const OVER = 2048;
  const AT_LIMIT = 1048;

  // A guard that loaded a state file holding `count` stops for `entry`, as if the app had stopped that many
  // times while processing that version.
  async function guardWithStops(entry: CrashEntry, count: number): Promise<CrashGuard> {
    const store = new Map<string, string>();
    store.set(
      crashGuardPath('.memory', 'dev'),
      JSON.stringify({ version: 1, inFlight: null, crashes: [{ ...entry, count }] }),
    );
    const guard = new CrashGuard({
      adapter: {
        exists: async (p: string) => store.has(p),
        read: async (p: string) => {
          const content = store.get(p);
          if (content === undefined) throw new Error(`ENOENT: ${p}`);
          return content;
        },
        write: async (p: string, data: string) => { store.set(p, data); },
        remove: async (p: string) => { store.delete(p); },
      },
      pluginDir: '.memory',
      deviceId: 'dev',
      removeStagingFor: async () => undefined,
    });
    await guard.load();
    return guard;
  }

  // The entry the service computes for `statted` at the given ceiling (the version joins the etag and sizes).
  function entryFor(statted: RemoteFileInfo): CrashEntry {
    const entry = crashEntryFor('note.md', statted, null, LIMIT_MB);
    if (entry === null) throw new Error('the test remote is not over the ceiling');
    return entry;
  }

  // The server copy is over the ceiling and its checksum equals the base, so without the guard this is a DELETE.
  const overRemote = (over: Partial<RemoteFileInfo> = {}): RemoteFileInfo =>
    remote({ checksum: 'BASE-HASH', size: OVER, ...over });

  const run = (statted: RemoteFileInfo, guard: CrashGuard, ceilingMB: number = LIMIT_MB) => {
    const h = build(
      { trackedFiles: ['note.md'], stat: statted },
      { crashGuard: guard, maxRequestSizeMB: () => ceilingMB },
    );
    const s = summary();
    const applySpy = doubles.spyOn(h.deletion, 'applyLocalDeletion');
    return { h, s, applySpy, go: () => h.deletion.deleteLocallyMissing(h.client, 'note.md', base(), s) };
  };

  it('a version that stopped the app twice is kept: applyLocalDeletion is not called and nothing changes', async () => {
    const statted = overRemote();
    const { h, s, applySpy, go } = run(statted, await guardWithStops(entryFor(statted), 2));

    expect(await go()).toBe('kept');

    expect(applySpy).not.toHaveBeenCalled();
    expect(h.calls.stats).toEqual(['note.md']); // the Depth 0 probe still ran
    expect(h.calls.remoteDeletes).toEqual([]);
    expect(h.calls.downloads).toEqual([]);
    expect(h.calls.stateDeletes).toEqual([]); // still tracked, so the next sync reaches the same decision
    expect(h.calls.droppedBase).toEqual([]);
    expect(h.calls.droppedSnapshot).toEqual([]);
    expect(h.calls.history).toEqual([]);
    expect(s.deletedCount).toBe(0);
    expect([...s.quarantinedPaths]).toEqual(['note.md']);
  });

  it('a quarantined version is not restored either when the server copy diverged', async () => {
    const statted = overRemote({ checksum: 'THEIR-EDIT' });
    const { h, s, applySpy, go } = run(statted, await guardWithStops(entryFor(statted), 2));

    expect(await go()).toBe('kept');

    expect(applySpy).not.toHaveBeenCalled();
    expect(h.calls.downloads).toEqual([]);
    expect(h.calls.remoteDeletes).toEqual([]);
    expect([...s.quarantinedPaths]).toEqual(['note.md']);
  });

  it('a quarantined version stays kept on every call and is listed once', async () => {
    const statted = overRemote();
    const { h, s, applySpy, go } = run(statted, await guardWithStops(entryFor(statted), 2));

    expect(await go()).toBe('kept');
    expect(await go()).toBe('kept');

    expect(applySpy).not.toHaveBeenCalled();
    expect(h.calls.remoteDeletes).toEqual([]);
    expect([...s.quarantinedPaths]).toEqual(['note.md']);
  });

  it('one stop is not enough: the version is processed as usual', async () => {
    const statted = overRemote();
    const { h, s, applySpy, go } = run(statted, await guardWithStops(entryFor(statted), 1));

    expect(await go()).toBe('deleted');

    expect(applySpy).toHaveBeenCalledTimes(1);
    expect(h.calls.remoteDeletes).toEqual(['note.md']);
    expect(h.calls.stateDeletes).toEqual(['note.md']);
    expect(h.calls.droppedSnapshot).toEqual(['note.md']);
    expect(s.quarantinedPaths.size).toBe(0);
  });

  it('a changed version of the same path is processed as usual', async () => {
    const stopped = overRemote({ etag: '"old"' });
    const { h, s, applySpy, go } = run(overRemote({ etag: '"new"' }), await guardWithStops(entryFor(stopped), 2));

    expect(await go()).toBe('deleted');

    expect(applySpy).toHaveBeenCalledTimes(1);
    expect(h.calls.remoteDeletes).toEqual(['note.md']);
    expect(s.quarantinedPaths.size).toBe(0);
  });

  it('a ceiling of 0 never guards, even when the guard holds two stops for that version', async () => {
    const statted = overRemote();
    const { h, s, applySpy, go } = run(statted, await guardWithStops(entryFor(statted), 2), 0);

    expect(await go()).toBe('deleted');

    expect(applySpy).toHaveBeenCalledTimes(1);
    expect(h.calls.remoteDeletes).toEqual(['note.md']);
    expect(s.quarantinedPaths.size).toBe(0);
  });

  it('a server copy at the ceiling is not guarded, even when the guard holds two stops for its version', async () => {
    // The two stops were recorded for the same path and etag when the copy was over the ceiling.
    const stopped = overRemote();
    const atLimit = overRemote({ size: AT_LIMIT });
    const { h, s, applySpy, go } = run(atLimit, await guardWithStops(entryFor(stopped), 2));

    expect(await go()).toBe('deleted');

    expect(applySpy).toHaveBeenCalledTimes(1);
    expect(h.calls.remoteDeletes).toEqual(['note.md']);
    expect(s.quarantinedPaths.size).toBe(0);
  });
});
