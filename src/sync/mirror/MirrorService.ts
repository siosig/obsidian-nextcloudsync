// One-way reset: make the vault look like the server, then leave the state DB so the next ordinary sync
// sees no difference. Planning and applying are separate calls; a plan that could not be built reliably
// returns `ok: false` with no actions, so a failed remote listing yields ZERO deletions.
import { TFolder, Vault, App, normalizePath } from 'obsidian';
import { FileState, RemoteFileInfo, RemoteDirInfo, SyncSessionSummary } from '../../types';
import { buildMirrorPlan, MirrorPlan, MirrorResult, LocalFileEntry } from '../mirrorPlan';
import { planStateConvergence, planDirConvergence, leftoverFileState } from './convergence';
import { LocalAdapter } from '../../data/LocalAdapter';
import { StateDB } from '../../data/StateDB';
import { IStatusBar } from '../../ui/StatusBarItem';
import { IWebDAVClient } from '../../network/IWebDAVClient';
import { SyncJournal } from '../session/SyncJournal';
import { MergeBaseRecorder } from '../session/MergeBaseRecorder';
import type { OversizeSkipNotifier } from '../session/OversizeSkipNotifier';
import type { PluginSessionPort } from '../plugins/PluginSyncCoordinator';
import { TransferService } from '../transfer/TransferService';
import { EXPECT_OVERWRITE } from '../transfer/localExpectation';
import { DeletionService } from '../deletion/DeletionService';
import { LocalScanner } from '../scan/LocalScanner';
import { RemoteListingSource } from '../scan/RemoteListingSource';
import { withPreReadSignature } from '../../data/localSignature';
import { FileLogger } from '../../util/FileLogger';
import { sha256 } from '../../util/hash';
import { MAX_HASH_SIZE } from '../../util/limits';
import { partitionPluginManifestsLast } from '../plugins/pluginPaths';
import { remoteIdOf } from '../remoteIdentity';

// A port because the counters are shared with an ordinary sync; the status bar must show one notion of progress.
export interface MirrorProgress {
  begin(total: number): void;
  tick(): number;
}

export interface MirrorDeps {
  app: App;
  localAdapter: Pick<LocalAdapter, 'stat' | 'readBinary'>;
  stateDB: Pick<StateDB,
    'getFile' | 'setFile' | 'getAllFiles' | 'deleteFile' | 'deleteDir'
    | 'getAllDirs' | 'getDir' | 'setDir' | 'setRemoteRootEtag' | 'setSyncToken'>;
  statusBar: IStatusBar;
  journal: SyncJournal;
  mergeBase: MergeBaseRecorder;
  plugins: PluginSessionPort;
  transfer: TransferService;
  deletion: DeletionService;
  localScanner: Pick<LocalScanner, 'collectLocalStats'>;
  remoteListing: Pick<RemoteListingSource, 'resolveRemoteChecksums'>;
  progress: MirrorProgress;
  // Turns the mirror's skip tally into the end-of-run notice (docs/spec.md §9.4a).
  oversizeSkips: Pick<OversizeSkipNotifier, 'sessionFinished'>;
  enumerateIncludedConfigPaths(): Promise<string[]>;
  isSystemExcluded(path: string): boolean;
  // Writes the state DB, the merge bases and the history to disk; rejects when a write fails.
  persist(): Promise<void>;
  // Mirror can run before any sync has, so this may need to connect.
  connect(): Promise<IWebDAVClient>;
  logger?: Pick<FileLogger, 'log'>;
}

// Path reported in MirrorResult.errors when the final state save fails (it belongs to no file).
export const STATE_SAVE_ERROR_PATH = '(state save)';

export class MirrorService {
  constructor(private readonly deps: MirrorDeps) {}

  async planRemoteMirror(onPhase?: (label: string) => void): Promise<MirrorPlan> {
    onPhase?.('Connecting to the server…');
    let client: IWebDAVClient;
    try {
      client = await this.deps.connect();
    } catch (err) {
      return buildMirrorPlan([], [], [], () => false, false, `Not connected to the server: ${(err as Error).message}`);
    }

    // Authoritative remote listing (no short-circuit); a failure aborts with zero deletions.
    onPhase?.('Reading the remote file list…');
    let remoteFiles: RemoteFileInfo[];
    let remoteDirs: RemoteDirInfo[];
    try {
      remoteFiles = await client.getFiles('');
      remoteDirs = await client.getDirectories('');
    } catch (err) {
      return buildMirrorPlan([], [], [], () => false, false, `Failed to list the remote: ${(err as Error).message}`);
    }

    this.deps.plugins.begin('manual');
    try {
      await this.deps.plugins.prepare(client, remoteFiles);
      return await this.planFromListing(client, remoteFiles, remoteDirs, onPhase);
    } finally {
      this.deps.plugins.discard();
    }
  }

  // Builds the plan once the plugin session has selected the listed plugins (they decide isSystemExcluded).
  private async planFromListing(
    client: IWebDAVClient, remoteFiles: RemoteFileInfo[], remoteDirs: RemoteDirInfo[], onPhase?: (label: string) => void,
  ): Promise<MirrorPlan> {
    onPhase?.('Comparing with local files…');
    const localStats = new Map<string, { size: number; mtime: number }>();
    await this.deps.localScanner.collectLocalStats(localStats);
    for (const p of await this.deps.enumerateIncludedConfigPaths()) {
      const st = await this.deps.localAdapter.stat(p);
      if (st) localStats.set(p, { size: st.size, mtime: st.mtime });
    }

    // Server-computed checksums for files on both sides (no download). Without them, files put on the server
    // by another tool carry none and are re-downloaded even when identical. Best-effort: unsupported servers
    // leave null and those files fall back to download.
    onPhase?.('Checking server checksums…');
    await this.deps.remoteListing.resolveRemoteChecksums(client, remoteFiles, localStats);

    onPhase?.('Checking local files…');
    // Reuse a previously verified convergence only while both the local signature and remote identity match.
    const remoteByPath = new Map(remoteFiles.map((r) => [r.path, r] as const));
    const localFiles: LocalFileEntry[] = [];
    for (const [path, st] of localStats) {
      let hash = '';
      const remote = remoteByPath.get(path);
      const cs = remote?.checksum;
      const base = this.deps.stateDB.getFile(path);
      const identity = remote ? remoteIdOf(remote) : null;
      const reliableIdentity = identity && (identity.idType === 'sha256'
        || (identity.idType === 'etag' && !identity.remoteId.startsWith('W/')));
      const matchesRecordedState = !!(remote && base && identity && reliableIdentity && !base.isConflicted
        && base.localHash && base.localMtime === st.mtime && base.localSize === st.size
        && remote.size === st.size
        && ((!base.remoteFileId || !remote.fileId || base.remoteFileId === remote.fileId))
        && ((base.idType === identity.idType && base.remoteId === identity.remoteId)
          || (cs && base.localHash === cs)));
      if (!matchesRecordedState && cs != null && st.size <= MAX_HASH_SIZE && !this.deps.isSystemExcluded(path)) {
        try {
          hash = await sha256(await this.deps.localAdapter.readBinary(path));
        } catch {
          hash = '';
        }
      }
      localFiles.push({ path, hash, matchesRecordedState, size: st.size, mtime: st.mtime });
    }

    // Empty folders included, for local-only folder deletion.
    const localDirs = this.readLocalDirs();

    return buildMirrorPlan(remoteFiles, localFiles, localDirs, (p) => this.deps.isSystemExcluded(p), true, null, remoteDirs);
  }

  // The caller must pass an `ok:true` plan and have aborted any in-flight sync. Local-only files go through
  // the user's "Deleted files" setting, so they are recoverable.
  async applyRemoteMirror(
    client: IWebDAVClient, plan: MirrorPlan, onProgress?: (done: number, total: number) => void,
  ): Promise<MirrorResult> {
    const result: MirrorResult = { downloaded: 0, deleted: 0, skipped: plan.skipCount, createdDirs: 0, errors: [], pluginsNeedingRestart: [] };
    if (!plan.ok) return result;

    const summary = this.deps.journal.newSummary();

    // Total = every action item (downloads + file/folder deletions).
    const total = plan.downloads.length + plan.deleteFiles.length + plan.deleteDirs.length;
    this.deps.progress.begin(total);
    this.deps.statusBar.setStatus('syncing');
    if (total > 0) this.deps.statusBar.setProgress(0, total);
    onProgress?.(0, total);
    // Two statements on purpose: `onProgress?.(this.deps.progress.tick(), ...)` would skip the tick when no
    // callback is supplied, and the status bar would never move.
    const tick = (): void => {
      const done = this.deps.progress.tick();
      onProgress?.(done, total);
    };

    // Whatever happens below, a manual run that skipped files ends with its one count notice (docs/spec.md §9.4a).
    try {
      this.deps.plugins.begin('manual');
      try {
        await this.deps.plugins.prepare(client, plan.remoteFiles);
        await this.runDownloads(client, plan, summary, result, tick);

        // Failures are judged after every deletion ran: a path can still disappear with its parent folder.
        const failedDeletes: Array<{ path: string; message: string; isDir: boolean }> = [];
        const removeLocal = async (path: string, isDir: boolean): Promise<void> => {
          try {
            const outcome = await this.deps.deletion.processRemoteDeletion(path, summary);
            if (outcome.status === 'deleted') result.deleted++;
            else if (outcome.status === 'failed') failedDeletes.push({ path, message: outcome.message, isDir });
          } catch (err) {
            failedDeletes.push({ path, message: (err as Error).message, isDir });
          }
          tick();
        };
        for (const path of plan.deleteFiles.filter((p) => !this.deps.isSystemExcluded(p))) await removeLocal(path, false);
        // Local-only folders, child to parent. Dir tracking is dropped inside processRemoteDeletion with the subtree's.
        for (const path of plan.deleteDirs) await removeLocal(path, true);

        const leftoverFiles = new Set<string>();
        const leftoverDirs = new Set<string>();
        for (const f of failedDeletes) {
          if (await this.deps.app.vault.adapter.exists(normalizePath(f.path))) {
            result.errors.push({ path: f.path, message: f.message });
            (f.isDir ? leftoverDirs : leftoverFiles).add(f.path);
          } else {
            result.deleted++;
          }
        }

        // Remote folders missing locally; progress is not ticked because creation is not part of the total.
        for (const path of plan.createDirs) {
          try {
            await this.deps.app.vault.adapter.mkdir(normalizePath(path));
            result.createdDirs++;
          } catch (err) {
            result.errors.push({ path, message: (err as Error).message });
          }
        }

        const { toTrack, toDrop } = planStateConvergence(
          plan.remoteFiles,
          new Set(plan.downloads.map((d) => d.path)),
          this.deps.stateDB.getAllFiles().map((f) => f.path),
          (p) => this.deps.isSystemExcluded(p),
          leftoverFiles,
        );
        const plannedByPath = new Map(plan.skipped.map((s) => [s.path, s] as const));
        // Skipped files (content already matched) never ran downloadFile; track them as unchanged
        // (localHash === remoteId), else the next sync reads them as a conflict.
        for (const remote of toTrack) {
          const remoteId = remote.checksum ?? remote.etag ?? String(remote.size);
          const idType: FileState['idType'] = remote.checksum ? 'sha256' : (remote.etag ? 'etag' : 'size');
          // A file that changed after the plan was built must not be marked converged: the next sync decides.
          const planned = plannedByPath.get(remote.path);
          const nowStat = await this.deps.localAdapter.stat(remote.path);
          if (!planned || !nowStat || nowStat.size !== planned.size || nowStat.mtime !== planned.mtime) {
            void this.deps.logger?.log(`mirror: ${remote.path} changed locally since the plan — left for the next sync`);
            continue;
          }
          const existing = this.deps.stateDB.getFile(remote.path);
          const localHash = remote.checksum ?? existing?.localHash ?? remoteId;
          // nowStat is the signature source: it matched the plan and no read follows (docs/spec.md §5.3b).
          this.deps.stateDB.setFile(withPreReadSignature({
            path: remote.path, localHash, remoteId, idType,
            size: remote.size, mtime: remote.lastModified || (existing?.mtime ?? 0),
            remoteFileId: remote.fileId, isConflicted: false,
          }, nowStat, remote.lastModified));
        }
        // Also clears entries whose local file was already absent but still tracked.
        for (const path of toDrop) {
          this.deps.stateDB.deleteFile(path);
          this.deps.mergeBase.drop(path);
        }
        // A leftover stays tracked at its current content, so the next sync retries the deletion instead of uploading it.
        for (const path of leftoverFiles) {
          const st = await this.deps.localAdapter.stat(path);
          if (!st) continue;
          let localHash = '';
          try {
            if (st.size <= MAX_HASH_SIZE) localHash = await sha256(await this.deps.localAdapter.readBinary(path));
          } catch {
            localHash = '';
          }
          const remoteFileId = this.deps.stateDB.getFile(path)?.remoteFileId ?? null;
          // st was taken before the read above, so the signature is never newer than the hashed bytes (docs/spec.md §5.3b).
          this.deps.stateDB.setFile(withPreReadSignature(leftoverFileState(path, localHash, st, remoteFileId), st));
        }
        const localDirsNow = new Set(this.readLocalDirs());
        const dirs = planDirConvergence(
          plan.remoteDirs,
          localDirsNow,
          this.deps.stateDB.getAllDirs().map((d) => d.path),
          (p) => this.deps.isSystemExcluded(p),
          leftoverDirs,
        );
        for (const d of dirs.toTrack) this.deps.stateDB.setDir({ path: d.path, remoteFileId: d.remoteFileId });
        for (const path of dirs.toDrop) this.deps.stateDB.deleteDir(path);
        // A leftover folder stays tracked: untracked it would be created on the server by the next sync.
        for (const path of leftoverDirs) {
          this.deps.stateDB.setDir({ path, remoteFileId: this.deps.stateDB.getDir(path)?.remoteFileId ?? null });
        }
        // Force a real full scan next sync so convergence is verified without a short-circuit.
        this.deps.stateDB.setRemoteRootEtag(null);
        this.deps.stateDB.setSyncToken('');
      } finally {
        this.finishPlugins(result);
        await this.persistSafely(result);
      }

      // Deletions are counted in summary.downloadedCount (processRemoteDeletion increments it), as in a normal sync.
      summary.errorCount = result.errors.length;
      this.deps.statusBar.setSyncComplete(0, summary.downloadedCount, 0, result.errors.length);
      this.deps.oversizeSkips.sessionFinished(summary, 'manual');
    } catch (err) {
      this.deps.oversizeSkips.sessionFinished(summary, 'manual');
      throw err;
    }

    void this.deps.logger?.log(
      `mirror: applied — downloaded=${result.downloaded}, deleted=${result.deleted}, skipped=${result.skipped}, createdDirs=${result.createdDirs}, errors=${result.errors.length}`,
    );
    return result;
  }

  // Remote wins: forced overwrite, not a 3-way merge. Excluded paths (unlisted plugins, data.json of a plugin
  // awaiting restart) are skipped, and plugin manifests go last so a plugin is only loadable once its files are in.
  private async runDownloads(
    client: IWebDAVClient, plan: MirrorPlan, summary: SyncSessionSummary, result: MirrorResult, tick: () => void,
  ): Promise<void> {
    const eligible = plan.downloads.filter((d) => !this.deps.isSystemExcluded(d.path));
    const { rest, manifests } = partitionPluginManifestsLast(eligible, (d) => d.path, this.deps.app.vault.configDir);
    for (const remote of [...rest, ...manifests]) {
      const remoteId = remote.checksum ?? remote.etag ?? String(remote.size);
      const idType: FileState['idType'] = remote.checksum ? 'sha256' : (remote.etag ? 'etag' : 'size');
      try {
        const before = summary.downloadedCount;
        await this.deps.transfer.downloadFile(client, remote, remoteId, idType, summary, EXPECT_OVERWRITE);
        if (summary.downloadedCount > before) result.downloaded++;
      } catch (err) {
        result.errors.push({ path: remote.path, message: (err as Error).message });
      }
      tick();
    }
  }

  // Never throws: a failed plugin session end must not stop the state save.
  private finishPlugins(result: MirrorResult): void {
    try {
      result.pluginsNeedingRestart = this.deps.plugins.finish().pluginsNeedingRestart;
    } catch (err) {
      void this.deps.logger?.log(`mirror: plugin session finish failed — ${(err as Error).message}`, 'error');
    }
  }

  // Empty folders included; the vault root is not a folder to track.
  private readLocalDirs(): string[] {
    const vault = this.deps.app.vault as Vault & { getAllFolders?: (includeRoot?: boolean) => TFolder[] };
    return (vault.getAllFolders?.() ?? []).map((f) => f.path).filter((p) => p && p !== '/');
  }

  // Never throws: a failed save is reported as one more error so the result is not shown as a success.
  private async persistSafely(result: MirrorResult): Promise<void> {
    try {
      await this.deps.persist();
    } catch (err) {
      result.errors.push({ path: STATE_SAVE_ERROR_PATH, message: `Could not save the sync state: ${(err as Error).message}` });
      void this.deps.logger?.log(`mirror: state save FAILED — ${(err as Error).message}`, 'error');
    }
  }
}
