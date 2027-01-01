// Three-way comparison (local / remote / tracked) applied to folders, so an empty folder created or deleted on
// one device propagates to the others (docs/spec.md §8a, docs/plan.md §16). A partial remote listing looks like
// "the user deleted most folders", so beyond the mass-delete threshold the destructive half of the plan is
// refused wholesale and recorded as a session error; the resolve* methods settle those paths on demand.
// Local existence is judged from the vault index PLUS the folders the disk scan found outside it: the index never
// lists a path with a dot-prefixed segment, so without them every such folder reads as "deleted locally"
// (docs/spec.md §8a.1).
import { App } from 'obsidian';
import { SyncSessionSummary, RemoteDirInfo, DirState } from '../../types';
import { StateDB } from '../../data/StateDB';
import { IWebDAVClient } from '../../network/IWebDAVClient';
import { SyncJournal } from '../session/SyncJournal';
import { MergeBaseRecorder } from '../session/MergeBaseRecorder';
import { TransferService } from '../transfer/TransferService';
import {
  classifyDirectories, shouldTripMassDeleteBreaker, breakerDenominator, DirectoryPlan,
} from './classify';
import { hasDotSegment } from '../policy';
import { dropSubtreeTracking } from '../deletion/subtreeTracking';
import { removeLocalPath } from '../deletion/localRemoval';
import { mkdirGuarded } from '../../data/ProtectedPathGuard';
import { FileLogger } from '../../util/FileLogger';
import { localFolderSet, probeLocalPresence, probeLocalPresenceAll } from '../scan/localPresence';

export interface DirectoryDeps {
  app: App;
  stateDB: Pick<StateDB,
    'getAllDirs' | 'setDir' | 'deleteDir' | 'requestSave' | 'getAllFiles' | 'deleteFile'>;
  journal: SyncJournal;
  // Used only for the lock taken around a remote collection delete.
  transfer: TransferService;
  // Dropped alongside the file state when a trashed folder's subtree stops being tracked.
  mergeBase: Pick<MergeBaseRecorder, 'drop'>;
  dropCleanSnapshot(path: string): void;
  // Registers a path so the vault event this plugin causes is not fed back to the watcher. Required: an
  // unwired no-op here turns a plugin trash back into a server DELETE.
  markOwnEvent(path: string): void;
  isSystemExcluded(path: string): boolean;
  massDeleteLimit(): number;
  // Checked between directory operations so a cancel takes effect promptly.
  isCancelled(): boolean;
  logger?: Pick<FileLogger, 'log'>;
}

const shallowFirst = (a: string, b: string): number => a.split('/').length - b.split('/').length;
const deepFirst = (a: string, b: string): number => b.split('/').length - a.split('/').length;

export class DirectoryReconciler {
  constructor(private readonly deps: DirectoryDeps) {}

  // `unindexedLocalDirs` is required: folders outside the vault index are visible only to the disk scan, and
  // omitting them makes every one of them read as "deleted locally" (docs/spec.md §8a.1).
  async reconcileDirectories(
    client: IWebDAVClient, summary: SyncSessionSummary,
    unindexedLocalDirs: ReadonlySet<string>, cachedDirs?: RemoteDirInfo[],
  ): Promise<void> {
    const remoteDirInfos = await this.obtainRemoteDirs(client, cachedDirs);
    if (!remoteDirInfos) return; // self-heals next sync

    const norm = (p: string): string => p.replace(/\/+$/, '');
    const remoteDirs = new Map(remoteDirInfos.map(d => [norm(d.path), d]));
    const localDirs = localFolderSet(this.deps.app.vault, unindexedLocalDirs);
    const tracked = new Map(this.deps.stateDB.getAllDirs().map(d => [d.path, d]));

    let plan = classifyDirectories(remoteDirs, localDirs, tracked, (p) => this.deps.isSystemExcluded(p));
    // Before the breaker counts anything: a candidate the disk still has is not a deletion (docs/spec.md §8a.1).
    plan = await this.recheckOnDisk(plan, localDirs, remoteDirs, tracked);
    const { mkcolRemote, mkdirLocal, deleteRemote, trashLocal, ensureTracked, dropTracked } = plan;

    this.applyBreaker(plan, breakerDenominator(remoteDirs, localDirs, tracked), summary);

    await this.createRemoteDirs(client, mkcolRemote, remoteDirs, summary);
    await this.createLocalDirs(mkdirLocal, remoteDirs, summary);
    await this.deleteRemoteDirs(client, deleteRemote, summary);
    await this.trashLocalDirs(client, trashLocal, summary);
    for (const d of ensureTracked) this.deps.stateDB.setDir(d);
    for (const p of dropTracked) this.deps.stateDB.deleteDir(p);
  }

  // The cached list when one is supplied, otherwise a fresh listing; null when listing failed.
  private async obtainRemoteDirs(client: IWebDAVClient, cachedDirs?: RemoteDirInfo[]): Promise<RemoteDirInfo[] | null> {
    // Root-ETag short-circuit: the remote is unchanged since the last real scan, so the tracked set IS the
    // remote set (docs/spec.md §8a.5); skip the Depth:infinity PROPFIND.
    if (cachedDirs) return cachedDirs;
    try {
      return await client.getDirectories('');
    } catch (err) {
      void this.deps.logger?.log(`dir-sync: listing failed — skip this session: ${(err as Error).message}`);
      return null;
    }
  }

  // Empties plan.deleteRemote and plan.trashLocal in place when the destructive set exceeds the limit.
  private applyBreaker(plan: DirectoryPlan, denominator: number, summary: SyncSessionSummary): void {
    const { deleteRemote, trashLocal } = plan;
    // Circuit breaker: a partial listing would make many dirs look deleted.
    if (shouldTripMassDeleteBreaker(plan, denominator, this.deps.massDeleteLimit())) {
      void this.deps.logger?.log(`dir-sync: SKIPPED ${deleteRemote.length + trashLocal.length} dir deletions — exceeds safety limit; likely a partial listing`);
      // Recorded as an error so the root-ETag convergence gate invalidates the stored etag and the next sync
      // re-scans instead of short-circuiting on stale state (docs/spec.md §8a.5).
      const skippedDeleteRemote = [...deleteRemote];
      const skippedTrashLocal = [...trashLocal];
      this.deps.journal.recordError(
        summary, '(dir mass-delete breaker)',
        new Error(`Skipped ${deleteRemote.length + trashLocal.length} dir deletions — exceeds safety limit`),
        undefined,
        { deleteRemote: skippedDeleteRemote, trashLocal: skippedTrashLocal },
      );
      deleteRemote.length = 0;
      trashLocal.length = 0;
    }
  }

  private async createRemoteDirs(
    client: IWebDAVClient, paths: string[], remoteDirs: ReadonlyMap<string, RemoteDirInfo>,
    summary: SyncSessionSummary,
  ): Promise<void> {
    // Parents before children.
    for (const p of paths.sort(shallowFirst)) {
      if (this.deps.isCancelled()) break;
      try {
        await client.createDirectory(p);
        this.deps.stateDB.setDir({ path: p, remoteFileId: remoteDirs.get(p)?.fileId ?? null });
        this.deps.journal.recordHistory(p, 'uploaded');
      } catch (err) {
        this.recordDirError(summary, p, 'dir create (remote)', err);
      }
    }
  }

  private async createLocalDirs(
    paths: string[], remoteDirs: ReadonlyMap<string, RemoteDirInfo>, summary: SyncSessionSummary,
  ): Promise<void> {
    // Parents before children.
    for (const p of paths.sort(shallowFirst)) {
      if (this.deps.isCancelled()) break;
      try {
        await mkdirGuarded(this.deps.app.vault, p);
        this.deps.stateDB.setDir({ path: p, remoteFileId: remoteDirs.get(p)?.fileId ?? null });
        this.deps.journal.recordHistory(p, 'downloaded');
      } catch (err) {
        this.recordDirError(summary, p, 'dir create (local)', err);
      }
    }
  }

  private async deleteRemoteDirs(client: IWebDAVClient, paths: string[], summary: SyncSessionSummary): Promise<void> {
    // Children before parents; probe emptiness first, under an optional lock.
    for (const p of paths.sort(deepFirst)) {
      if (this.deps.isCancelled()) break;
      let token: string | null = null;
      try {
        token = await this.deps.transfer.acquireLock(client, p);
        if (!(await client.isRemoteDirEmpty(p))) {
          void this.deps.logger?.log(`dir-sync: remote dir not empty yet — keeping → ${p}`);
          continue; // children pending; self-heals next sync
        }
        await client.deleteCollection(p);
        this.deps.stateDB.deleteDir(p);
        summary.deletedCount++;
        this.deps.journal.recordHistory(p, 'deleted');
      } catch (err) {
        this.recordDirError(summary, p, 'dir delete (remote)', err);
      } finally {
        await this.deps.transfer.releaseLock(client, p, token);
      }
    }
  }

  private async trashLocalDirs(client: IWebDAVClient, paths: string[], summary: SyncSessionSummary): Promise<void> {
    // Children before parents.
    for (const p of paths.sort(deepFirst)) {
      if (this.deps.isCancelled()) break;
      // A folder absent from the listing is a reason to look, not to delete (issue #46): one missing folder
      // is below the mass-delete breaker. remoteExists treats everything but a definitive 404 as present, and
      // a rejecting client likewise: no proof, no deletion. The folder stays tracked for the next listing.
      let confirmedGone: boolean;
      try { confirmedGone = !(await client.remoteExists(p)); } catch { confirmedGone = false; }
      if (!confirmedGone) {
        void this.deps.logger?.log(`dir-sync: listing omitted ${p} but the server still has it — keeping it (not trashed)`);
        continue;
      }
      try {
        // Removed per the Deleted files setting; a folder outside the vault index goes through the disk adapter.
        // A failure throws before the tracking is touched, so the next sync retries (docs/spec.md §8a.1).
        const outcome = await removeLocalPath(this.deps, p, 'folder');
        // Our own removal is not a user deletion: leftover child rows would be read next sync as local
        // deletions and pushed to the server.
        this.forgetSubtree(p);
        if (outcome === 'removed') this.deps.journal.recordHistory(p, 'deleted');
      } catch (err) {
        this.recordDirError(summary, p, 'dir delete (local)', err);
      }
    }
  }

  private recordDirError(summary: SyncSessionSummary, path: string, label: string, err: unknown): void {
    summary.errorCount++;
    summary.errors.push({ path, message: `${label} failed: ${(err as Error).message}` });
  }

  // The enumeration (vault index plus disk walk) can still miss a folder, and a missed folder would be deleted
  // from the server. Every remote-delete candidate, and every forget candidate with a dot-prefixed segment (the
  // index cannot vouch for those), is therefore checked on the disk; the ones present are moved into the local
  // set and the plan is built again, so they become "present on both sides" before the breaker counts anything.
  // With no candidate this makes no disk query at all (docs/spec.md §8a.1).
  private async recheckOnDisk(
    plan: DirectoryPlan, localDirs: Set<string>, remoteDirs: ReadonlyMap<string, RemoteDirInfo>,
    tracked: ReadonlyMap<string, DirState>,
  ): Promise<DirectoryPlan> {
    const candidates = [...plan.deleteRemote, ...plan.dropTracked.filter(hasDotSegment)];
    if (candidates.length === 0) return plan;
    const present = await probeLocalPresenceAll(this.deps.app.vault.adapter, candidates, this.deps.logger);
    if (present.size === 0) return plan;
    for (const p of [...present].sort()) {
      localDirs.add(p);
      void this.deps.logger?.log(`dir-sync: not in the folder enumeration but on disk — keeping → ${p}`);
    }
    return classifyDirectories(remoteDirs, localDirs, tracked, (p) => this.deps.isSystemExcluded(p));
  }

  // Only ever called after a successful removal (or when the folder was already gone).
  private forgetSubtree(path: string): void {
    const dropped = dropSubtreeTracking(this.deps, path);
    if (dropped.files + dropped.dirs > 0) {
      void this.deps.logger?.log(
        `dir-sync: plugin trash — dropped tracking for ${dropped.files} files / ${dropped.dirs} dirs under ${path} (not a local deletion)`,
      );
    }
  }

  // Resolves one breaker-skipped directory immediately. `category` is the side reconcileDirectories would have
  // deleted from (`deleteRemote`: local absent/remote present; `trashLocal`: the reverse). `choice` "remote" makes
  // local match remote, "local" the reverse. Recreated directories get `remoteFileId: null`; the next full sync
  // fills in the real id. Throws without touching StateDB; resolveAllSkippedDirs isolates per-path failures.
  async resolveSkippedDir(
    client: IWebDAVClient,
    path: string,
    category: 'deleteRemote' | 'trashLocal',
    choice: 'remote' | 'local',
  ): Promise<void> {
    if (category === 'deleteRemote') {
      if (choice === 'remote') {
        // Remote is correct: undo the apparent local deletion by recreating the folder locally.
        await mkdirGuarded(this.deps.app.vault, path);
        this.deps.stateDB.setDir({ path, remoteFileId: null });
      } else {
        // Local absence is correct: let the deletion proceed on the remote, unless the folder is on the disk
        // after all (it appeared since the breaker held it, or the walk missed it).
        if ((await probeLocalPresence(this.deps.app.vault.adapter, path, this.deps.logger)) === 'present') {
          void this.deps.logger?.log(`dir-sync: bulk resolve kept ${path} on the server — it is on disk`);
          return;
        }
        await client.deleteCollection(path);
        this.deps.stateDB.deleteDir(path);
      }
    } else {
      if (choice === 'remote') {
        // Remote absence is correct: let the deletion proceed locally, per the Deleted files setting. A failure
        // throws before the tracking is touched, and resolveAllSkippedDirs keeps the path listed.
        await removeLocalPath(this.deps, path, 'folder');
        this.forgetSubtree(path);
      } else {
        // Local is correct: undo the apparent remote deletion by recreating it on the remote.
        await client.createDirectory(path);
        this.deps.stateDB.setDir({ path, remoteFileId: null });
      }
    }
    this.deps.stateDB.requestSave();
  }

  // Applies one choice to every path in the `(dir mass-delete breaker)` error's `dirBreakerSkipped`, tallying
  // per-path failures instead of throwing. Mutates the caller's summary errors IN PLACE (removes the entry, or
  // narrows it to the failed paths) because getStatusReport() returns the same `lastSummary` reference.
  // The caller must refuse to run this during a full sync: reconcileDirectories uses the same StateDB rows.
  async resolveAllSkippedDirs(
    client: IWebDAVClient,
    lastSummary: SyncSessionSummary | null,
    choice: 'remote' | 'local',
  ): Promise<{ resolved: number; failed: number }> {
    const errors = lastSummary?.errors;
    const entry = errors?.find((e) => e.path === '(dir mass-delete breaker)' && e.dirBreakerSkipped);
    if (!entry?.dirBreakerSkipped) return { resolved: 0, failed: 0 };

    const candidates: { path: string; category: 'deleteRemote' | 'trashLocal' }[] = [
      ...entry.dirBreakerSkipped.deleteRemote.map((path) => ({ path, category: 'deleteRemote' as const })),
      ...entry.dirBreakerSkipped.trashLocal.map((path) => ({ path, category: 'trashLocal' as const })),
    ];

    let resolved = 0;
    const failedDeleteRemote: string[] = [];
    const failedTrashLocal: string[] = [];
    for (const { path, category } of candidates) {
      try {
        await this.resolveSkippedDir(client, path, category, choice);
        resolved++;
      } catch {
        (category === 'deleteRemote' ? failedDeleteRemote : failedTrashLocal).push(path);
      }
    }

    const failed = failedDeleteRemote.length + failedTrashLocal.length;
    if (failed === 0) {
      const idx = errors!.indexOf(entry);
      if (idx >= 0) errors!.splice(idx, 1);
    } else {
      entry.dirBreakerSkipped = { deleteRemote: failedDeleteRemote, trashLocal: failedTrashLocal };
    }
    return { resolved, failed };
  }
}
