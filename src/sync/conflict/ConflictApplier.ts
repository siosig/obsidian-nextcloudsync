// Carries out ConflictResolver's decision. No outcome may report success it did not achieve: a failed
// push must leave the file conflicted with the previous baseline intact (docs/spec.md §6).
// Called by the sync loop and never calls back into it.
import {
  FileState, RemoteFileInfo, SyncSessionSummary, SyncHistoryDetail, ConflictResolution,
  FileLockedError,
} from '../../types';
import { LocalAdapter, type LocalStat } from '../../data/LocalAdapter';
import { StateDB } from '../../data/StateDB';
import { MergeBaseStore } from '../../data/MergeBaseStore';
import { IWebDAVClient } from '../../network/IWebDAVClient';
import { IUploadStrategy } from '../upload/IUploadStrategy';
import { ConflictResolver, hasOrphanMarker, MergeConfig } from '../ConflictResolver';
import { SyncJournal } from '../session/SyncJournal';
import { MergeBaseRecorder } from '../session/MergeBaseRecorder';
import { TransferService } from '../transfer/TransferService';
import { ResolutionService } from '../resolution/ResolutionService';
import { withLocalSignature, withPreReadSignature } from '../../data/localSignature';
import {
  deferChangedDuringTransfer, expectLocal, localStillAsDecided, type LocalExpectation,
} from '../transfer/localExpectation';
import { isMarkdown } from '../../util/mergeableExtensions';
import { exceedsRequestCeiling, isAnomalousRemoteContent } from '../../util/limits';
import { FileLogger } from '../../util/FileLogger';
import { sha256 } from '../../util/hash';
import { uploadCreationTimeMs, writeCreationTimeMs } from '../../util/creationTime';
import { bytesEqual, checksumProvesIdentical, convergedState } from '../identity/contentIdentity';
import type { LocalWritePort, PluginConflictRule } from '../plugins/PluginSyncCoordinator';
import type { App } from 'obsidian';
import type { CreationTimePort } from '../ctime/CreationTimeAligner';

export interface Connection {
  client: IWebDAVClient;
  uploadStrategy: IUploadStrategy;
}

export interface ConflictDeps {
  // Aligns the creation time of files whose body this sync left unchanged (docs/spec.md §9.7). Optional so tests
  // can omit it; the engine always passes one.
  creationTime?: CreationTimePort;
  app: App;
  localAdapter: LocalAdapter;
  stateDB: Pick<StateDB, 'getFile' | 'setFile' | 'setRemoteRootEtag'>;
  baseStore?: Pick<MergeBaseStore, 'get'>;
  journal: SyncJournal;
  mergeBase: MergeBaseRecorder;
  transfer: TransferService;
  resolution: Pick<ResolutionService, 'captureCleanSides'>;
  localWrite: LocalWritePort;
  // The conflict rule for a plugin file, or null for any other path.
  pluginConflictRule(path: string): PluginConflictRule | null;
  // Read at call time so a settings change takes effect.
  resolverConfig(): MergeConfig;
  maxFileSizeMB(): number;
  // Read at call time: the request ceiling is a live setting (docs/spec.md §9.4b).
  maxRequestSizeMB(): number;
  queueRetry(path: string): void;
  onConflictEncountered(): void;
  logger?: Pick<FileLogger, 'log'>;
}

// The one file being resolved; `expected` is what the decision assumes about the local file.
interface ConflictTarget {
  conn: Connection;
  path: string;
  base: FileState | undefined;
  remote: RemoteFileInfo;
  remoteId: string;
  idType: FileState['idType'];
  summary: SyncSessionSummary;
  expected: LocalExpectation;
}

type SideMetrics = { localSize: number; remoteSize: number; localMtime: number; remoteMtime: number };

export class ConflictApplier {
  constructor(private readonly deps: ConflictDeps) {}

  async handleConflict(
    conn: Connection,
    path: string, base: FileState | undefined, remote: RemoteFileInfo,
    remoteId: string, idType: FileState['idType'], summary: SyncSessionSummary,
  ): Promise<void> {
    if (this.deps.transfer.isRemoteOverSizeLimit(remote)) {
      this.holdOversizedRemote(path, base, remote, summary);
      return;
    }

    // Must precede any merge write: feeds the size/mtime strategies and the clean-side capture.
    const localStatBefore = await this.deps.localAdapter.stat(path);
    // A merge needs both whole bodies, so a side over the request ceiling rules it out (docs/spec.md §9.4b).
    const ceilingMB = this.deps.maxRequestSizeMB();
    const overCeiling = exceedsRequestCeiling(remote.size, ceilingMB)
      || (localStatBefore !== null && exceedsRequestCeiling(localStatBefore.size, ceilingMB));
    const identity = await this.convergeIfIdentical(conn, path, remote, localStatBefore);
    if (identity.converged) return;
    const localMtimeBefore = localStatBefore?.mtime ?? 0;
    const localSizeBefore = localStatBefore?.size ?? 0;
    // What this decision assumes about the local file: re-checked right before any write derived from the remote
    // body, so a save landing while the remote body was in flight is never overwritten (docs/spec.md §5.3b).
    const expected = expectLocal(localStatBefore !== null, identity.localHash ?? '');
    const target: ConflictTarget = { conn, path, base, remote, remoteId, idType, summary, expected };

    // A deferred conflict is re-evaluated next sync, so only a decided one counts as encountered.
    let outcome: 'applied' | 'deferred' = 'applied';
    try {
      // Config-folder JSON has no special branch: its extension is not in autoMergeFileTypes, so it falls to
      // `otherFileStrategy` (default latest-mtime), which never writes markers (docs/spec.md §6.1).
      const resolver = new ConflictResolver(this.deps.app, this.deps.resolverConfig());
      const ctx = {
        localSize: localSizeBefore,
        remoteSize: remote.size,
        localMtime: localMtimeBefore,
        remoteMtime: remote.lastModified || 0,
      };

      // Plugin files never enter text merge: the coordinator's rule decides without reading the local body.
      const rule = this.deps.pluginConflictRule(path);
      if (rule !== null) {
        const ruled = this.decideByPluginRule(rule, path, ctx);
        outcome = await this.applyDecision(target, ruled, identity.remoteData);
        return;
      }

      // `merge` and every markdown file need both sides' text; the other strategies decide from size/mtime,
      // so their remote download is deferred until required.
      let remoteData: ArrayBuffer | undefined = identity.remoteData;
      let decision: ConflictResolution;
      let capture: (() => void) | undefined;
      if (resolver.strategyFor(path) === 'merge' || isMarkdown(path)) {
        if (overCeiling) {
          this.holdOverCeilingMerge(path, base, summary);
          return;
        }
        ({ decision, remoteData, capture } = await this.decideFromText(target, resolver, ctx, remoteData));
      } else {
        decision = resolver.decide(path, '', '', '', ctx);
      }

      outcome = await this.applyDecision(target, decision, remoteData, capture);
    } finally {
      if (outcome !== 'deferred') this.deps.onConflictEncountered();
    }
  }

  // An oversized remote cannot be fetched without risking OOM: keep local untouched and flag the file
  // conflicted. No retry, since it would fail identically until the cap is raised.
  private holdOversizedRemote(
    path: string, base: FileState | undefined, remote: RemoteFileInfo, summary: SyncSessionSummary,
  ): void {
    this.deps.onConflictEncountered();
    this.deps.journal.recordOversizeSkip(summary, {
      path, sizeBytes: remote.size, limitMB: this.deps.maxFileSizeMB(), direction: 'download',
    });
    if (base) this.deps.stateDB.setFile({ ...base, isConflicted: true });
    void this.deps.logger?.log(`conflict: oversized remote not fetched, kept local as conflicted → ${path}`);
  }

  // Keep local and flag the file conflicted, with no retry and no ceiling skip: it stays in the list of
  // conflicts. Counted like a safe-hold conflict, or the end-of-sync root-ETag short-circuit would arm over an
  // unresolved divergence (docs/spec.md §8a.5).
  private holdOverCeilingMerge(path: string, base: FileState | undefined, summary: SyncSessionSummary): void {
    if (base) this.deps.stateDB.setFile({ ...base, isConflicted: true });
    this.deps.mergeBase.drop(path);
    summary.conflictedCount++;
    this.deps.journal.recordHistory(path, 'conflicted');
    void this.deps.logger?.log(
      `conflict: over the request size limit, merge needs the whole body → kept local as conflicted ${path}`,
    );
  }

  // Decides from both sides' text, fetching the remote body unless `fetched` already holds it. `capture` preserves
  // both clean sides; the caller runs it right before a marker write.
  private async decideFromText(
    target: ConflictTarget, resolver: ConflictResolver, ctx: SideMetrics, fetched: ArrayBuffer | undefined,
  ): Promise<{ decision: ConflictResolution; remoteData: ArrayBuffer; capture: (() => void) | undefined }> {
    const { conn, path, remote } = target;
    const localContent = await this.deps.localAdapter.read(path);
    const remoteData = fetched ?? await conn.client.downloadFile(remote.path);
    const remoteContent = new TextDecoder().decode(remoteData);
    // The stored last-synced body is the 3-way base, so shared blocks are not duplicated. Empty when none
    // is known yet; the expansion guard prevents a corrupt write and the next convergence seeds it.
    const mergeBaseContent = this.deps.baseStore?.get(path) ?? '';
    // A lone half-marker is merged normally and self-heals; log the re-entrancy-guard bypass.
    if (hasOrphanMarker(localContent) || hasOrphanMarker(remoteContent)) {
      void this.deps.logger?.log(`conflict: orphan marker detected, bypassing re-entrancy guard (self-heal) → ${path}`);
    }
    const decision = resolver.decide(path, mergeBaseContent, localContent, remoteContent, ctx);
    // Only a marker write overwrites both clean sides, so capture them before resolveByWrite runs; force
    // resolution later restores a clean version from them (docs/spec.md §6.4). Run only once the local file
    // is confirmed unchanged: a deferred write buries nothing.
    const capture = decision.action === 'write' && !decision.clean
      ? () => this.deps.resolution.captureCleanSides(
        path, localContent, remoteContent, ctx.localMtime, ctx.localSize, remote,
      )
      : undefined;
    return { decision, remoteData, capture };
  }

  private decideByPluginRule(rule: PluginConflictRule, path: string, ctx: SideMetrics): ConflictResolution {
    if (rule.kind === 'force') return { action: rule.action };
    // No auto-merge types, so the strategy alone decides and no body is read.
    const resolver = new ConflictResolver(this.deps.app, {
      ...this.deps.resolverConfig(), autoMergeFileTypes: [], otherFileStrategy: rule.strategy,
    });
    return resolver.decide(path, '', '', '', ctx);
  }

  private async applyDecision(
    target: ConflictTarget, decision: ConflictResolution, fetched: ArrayBuffer | undefined, beforeWrite?: () => void,
  ): Promise<'applied' | 'deferred'> {
    const { conn, path, base, remote, remoteId, idType, summary, expected } = target;
    let remoteData = fetched;
    switch (decision.action) {
      case 'safe-hold':
        // Markers would corrupt a non-text file: leave both sides untouched and flag it conflicted, with
        // no retry and the StateDB base unchanged so the divergence persists for manual resolution.
        if (base) this.deps.stateDB.setFile({ ...base, isConflicted: true });
        summary.conflictedCount++;
        this.deps.journal.recordHistory(path, 'conflicted');
        void this.deps.logger?.log(`conflict: non-text under merge → safe-hold, both sides untouched → ${path}`);
        return 'applied';

      case 'no-op':
        // A tie leaves both sides and the StateDB untouched and unflagged; the next sync re-evaluates.
        void this.deps.logger?.log(`conflict: deterministic tie → no-op, both sides untouched → ${path}`);
        // The tie leaves the sides divergent but changes no ETag or counter, so finalizeScan cannot see it.
        // An armed root-ETag short-circuit would misread it as a local-only change and upload over the other
        // device's edit; clearing the ETag forces a real scan (docs/spec.md §8a.5).
        this.deps.stateDB.setRemoteRootEtag(null);
        return 'applied';

      case 'prefer-local':
        await this.resolveByPreferLocal(conn, path, remote, summary);
        return 'applied';

      case 'prefer-remote': {
        if (exceedsRequestCeiling(remote.size, this.deps.maxRequestSizeMB())) {
          // The body arrives in blocks into a staging file and is never held whole. Anything but a write (or an
          // already identical file) is re-evaluated at the next sync (docs/spec.md §9.4b).
          const written = await this.deps.transfer.writeRemoteRanged(
            conn.client, remote, remoteId, idType, summary, expected, 'conflict',
          );
          return written === 'written' || written === 'identical' ? 'applied' : 'deferred';
        }
        if (!remoteData) remoteData = await conn.client.downloadFile(remote.path);
        if (!(await this.localStillAsExpected(path, expected))) {
          deferChangedDuringTransfer(this.deps, path, 'conflict');
          return 'deferred';
        }
        await this.resolveByPreferRemote(path, remote, remoteData, remoteId, idType, summary, conn.client);
        return 'applied';
      }

      case 'write':
        if (!(await this.localStillAsExpected(path, expected))) {
          deferChangedDuringTransfer(this.deps, path, 'conflict');
          return 'deferred';
        }
        beforeWrite?.();
        await this.resolveByWrite(conn, path, decision.content, decision.clean, remote, remoteId, idType, summary);
        return 'applied';
    }
  }

  // Re-reads the local file right before a remote-derived write (docs/spec.md §5.3b).
  private async localStillAsExpected(path: string, expected: LocalExpectation): Promise<boolean> {
    const st = await this.deps.localAdapter.stat(path);
    const bytes = st && expected.kind === 'present' ? await this.deps.localAdapter.readBinary(path) : null;
    return localStillAsDecided(expected, st !== null, bytes);
  }

  // Proof of identity is the server checksum, or the fetched body when the server has none and the sizes match.
  private async convergeIfIdentical(
    conn: Connection, path: string, remote: RemoteFileInfo,
    localStat: LocalStat | null,
  ): Promise<{ converged: boolean; remoteData?: ArrayBuffer; localHash: string | null }> {
    if (!localStat) return { converged: false, localHash: null };
    const localData = await this.deps.localAdapter.readBinary(path);
    const localHash = await sha256(localData);
    let remoteData: ArrayBuffer | undefined;
    let identical = false;
    if (remote.checksum) {
      identical = checksumProvesIdentical(remote, localHash);
    } else if (!exceedsRequestCeiling(remote.size, this.deps.maxRequestSizeMB()) && localData.byteLength === remote.size) {
      // Over the request ceiling nothing is fetched for a comparison: without a checksum the sides are not identical.
      remoteData = await conn.client.downloadFile(remote.path);
      identical = bytesEqual(localData, remoteData);
    }
    if (!identical) return { converged: false, remoteData, localHash };
    // localStat was taken before the read that produced localHash, so the signature is never newer than the hashed
    // bytes (docs/spec.md §5.3b).
    this.deps.stateDB.setFile(withPreReadSignature(
      convergedState(remote, localHash, localStat), localStat, remote.lastModified,
    ));
    this.deps.mergeBase.recordBytes(path, localData);
    await this.deps.creationTime?.align(conn.client, remote, localStat);
    void this.deps.logger?.log(`conflict: content identical to the remote → state converged, no transfer → ${path}`);
    return { converged: true, localHash };
  }

  async resolveByWrite(
    conn: Connection,
    path: string, content: string, clean: boolean, remote: RemoteFileInfo,
    remoteId: string, idType: FileState['idType'], summary: SyncSessionSummary,
  ): Promise<void> {
    // One merge time, read once: the local write, the X-OC-MTime of the upload and the stored state all use it.
    // (PROPPATCH of mtime is silently ignored on Nextcloud, so the upload header is what sets the remote time.)
    const mergeMtime = Date.now();
    const before = await this.deps.localAdapter.stat(path);
    await this.deps.localAdapter.atomicWrite(
      path, content, mergeMtime, writeCreationTimeMs(before?.ctime, remote.creationTime),
    );
    // Taken right after our own write and before the read below, so the recorded signature is never newer than the
    // bytes that were hashed and uploaded (docs/spec.md §5.3b).
    const written = await this.deps.localAdapter.stat(path);

    // Without this push the merge stays local-only and every later sync re-detects the same conflict.
    const mergedData = await this.deps.localAdapter.readBinary(path);
    const mergedHash = await sha256(mergedData);
    const uploaded = await this.pushMerged(conn, path, mergedData, mergeMtime, before, remote, summary);

    const prior = this.deps.stateDB.getFile(path);
    const nextState: FileState = {
      path,
      // A failed push keeps the old baseline so the next sync still sees a local change and re-pushes.
      localHash: uploaded ? mergedHash : (prior?.localHash ?? ''),
      remoteId: uploaded ? mergedHash : remoteId,
      idType: uploaded ? 'sha256' : idType,
      size: written?.size ?? 0, mtime: mergeMtime,
      remoteFileId: remote.fileId,
      // Stays true after a failed upload even for a clean merge, or the next sync reads the state as converged.
      isConflicted: !clean || !uploaded,
    };
    // After a failed push localHash deliberately differs from the file; a signature would let the
    // local-unchanged fast path skip the re-hash that drives the retry.
    this.deps.stateDB.setFile(
      uploaded && written ? withPreReadSignature(nextState, written, remote.lastModified) : nextState,
    );
    const mergeDetail: SyncHistoryDetail = {
      localHash: mergedHash,
      remoteId: uploaded ? mergedHash : remoteId,
      remoteIdType: uploaded ? 'sha256' : idType,
      localSize: written?.size ?? 0,
      remoteSize: remote.size,
    };
    this.recordMergeOutcome(path, content, clean, uploaded, mergeDetail, summary);
  }

  // Uploads the merged body under a lock and returns whether it reached the server.
  private async pushMerged(
    conn: Connection, path: string, data: ArrayBuffer, mergeMtime: number, before: LocalStat | null,
    remote: RemoteFileInfo, summary: SyncSessionSummary,
  ): Promise<boolean> {
    let uploaded = false;
    try {
      const lockToken = await this.deps.transfer.acquireLock(conn.client, path);
      try {
        const outcome = await conn.uploadStrategy.upload(conn.client, path, data, mergeMtime, {
          ctime: uploadCreationTimeMs(before?.ctime, remote.creationTime),
        });
        if (outcome === 'uploaded') {
          summary.uploadedCount++; uploaded = true; this.deps.journal.recordHistory(path, 'uploaded');
        } else if (outcome === 'skipped') {
          this.deps.journal.recordOversizeSkip(summary, {
            path, sizeBytes: data.byteLength, limitMB: this.deps.maxFileSizeMB(), direction: 'upload',
          });
        } else {
          // Both sides may be under the ceiling while the merged body is over it, with no chunked upload to send it.
          this.deps.journal.recordCeilingSkip(summary, {
            path, sizeBytes: data.byteLength, limitMB: this.deps.maxRequestSizeMB(),
            direction: 'upload', reason: 'chunked-upload-unavailable',
          });
        }
      } finally {
        await this.deps.transfer.releaseLock(conn.client, path, lockToken);
      }
    } catch (err) {
      // Locked or transient failure: keep the conflict and retry next sync.
      this.deps.queueRetry(path);
      if (!(err instanceof FileLockedError)) {
        void this.deps.logger?.log(`conflict: merge upload failed (${(err as Error).message}); queued retry → ${path}`);
      }
    }
    return uploaded;
  }

  private recordMergeOutcome(
    path: string, content: string, clean: boolean, uploaded: boolean, detail: SyncHistoryDetail,
    summary: SyncSessionSummary,
  ): void {
    if (clean) {
      summary.mergedCount++;
      this.deps.journal.recordHistory(path, 'merged', undefined, detail);
      // Advance the merge base only once the merge reached the server; otherwise the sides have not converged.
      if (uploaded) this.deps.mergeBase.record(path, content);
    } else {
      summary.conflictedCount++;
      this.deps.journal.recordHistory(path, 'conflicted', undefined, detail);
    }
    void this.deps.logger?.log(`conflict: ${clean ? 'auto-merged clean' : 'wrote conflict markers'}, uploaded=${uploaded} → ${path}`);
  }

  async resolveByPreferLocal(
    conn: Connection, path: string, remote: RemoteFileInfo, summary: SyncSessionSummary,
  ): Promise<void> {
    const stat = await this.deps.localAdapter.stat(path);
    const mtime = stat?.mtime ?? Date.now();
    const localData = await this.deps.localAdapter.readBinary(path);
    const localHash = await sha256(localData);
    try {
      const lockToken = await this.deps.transfer.acquireLock(conn.client, path);
      try {
        const outcome = await conn.uploadStrategy.upload(conn.client, path, localData, mtime, {
          ctime: uploadCreationTimeMs(stat?.ctime, remote.creationTime),
        });
        if (outcome === 'skipped') {
          // Skipped (e.g. size limit): leave the conflict unresolved.
          this.deps.journal.recordOversizeSkip(summary, {
            path, sizeBytes: localData.byteLength, limitMB: this.deps.maxFileSizeMB(), direction: 'upload',
          });
          this.deps.queueRetry(path);
          return;
        }
        if (outcome === 'ceiling-unsupported') {
          // Over the request ceiling and the server cannot receive it in parts: counted, never retried (it would
          // fail identically until the ceiling is raised); the state stays as it was (docs/spec.md §9.4b).
          this.deps.journal.recordCeilingSkip(summary, {
            path, sizeBytes: localData.byteLength, limitMB: this.deps.maxRequestSizeMB(),
            direction: 'upload', reason: 'chunked-upload-unavailable',
          });
          return;
        }
      } finally {
        await this.deps.transfer.releaseLock(conn.client, path, lockToken);
      }
    } catch (err) {
      // Never mark converged on failure.
      this.deps.journal.recordError(summary, path, err);
      this.deps.queueRetry(path);
      if (!(err instanceof FileLockedError)) {
        void this.deps.logger?.log(`conflict: prefer-local upload failed (${(err as Error).message}); queued retry → ${path}`);
      }
      return;
    }
    summary.uploadedCount++;
    this.deps.journal.recordHistory(path, 'local-wins', undefined, {
      localHash, remoteId: localHash, remoteIdType: 'sha256',
      localSize: stat?.size ?? localData.byteLength, remoteSize: remote.size,
    });
    const resolved: FileState = {
      path, localHash, remoteId: localHash, idType: 'sha256',
      size: stat?.size ?? localData.byteLength, mtime,
      remoteFileId: remote.fileId, isConflicted: false,
    };
    // `stat` is the one taken before the read above, so the signature is never newer than the uploaded bytes
    // (docs/spec.md §5.3b).
    this.deps.stateDB.setFile(stat ? withPreReadSignature(resolved, stat, remote.lastModified) : resolved);
    this.deps.mergeBase.recordBytes(path, localData);
    void this.deps.logger?.log(`conflict: resolved by prefer-local (remote overwritten) → ${path}`);
  }

  async resolveByPreferRemote(
    path: string, remote: RemoteFileInfo, remoteData: ArrayBuffer,
    remoteId: string, idType: FileState['idType'], summary: SyncSessionSummary,
    client?: IWebDAVClient,
  ): Promise<void> {
    // Never overwrite local with a body whose length disagrees with the advertised size (0-byte or truncated).
    if (isAnomalousRemoteContent(remote.size, remoteData.byteLength)) {
      this.deps.journal.recordError(summary, path, new Error(`Refused prefer-remote overwrite: advertised ${remote.size} bytes but body is ${remoteData.byteLength} (server anomaly)`));
      this.deps.queueRetry(path);
      void this.deps.logger?.log(`conflict: prefer-remote REFUSED anomalous remote (size ${remote.size}≠${remoteData.byteLength}) → kept local, queued retry → ${path}`);
      return;
    }
    try {
      const before = await this.deps.localAdapter.stat(path);
      await this.deps.localAdapter.atomicWriteBinary(
        path, remoteData, this.deps.localWrite.mtimeFor(path, remote.lastModified || undefined),
        writeCreationTimeMs(before?.ctime, remote.creationTime),
      );
      this.deps.localWrite.written(path);
    } catch (err) {
      this.deps.journal.recordError(summary, path, err);
      this.deps.queueRetry(path);
      void this.deps.logger?.log(`conflict: prefer-remote write failed (${(err as Error).message}); queued retry → ${path}`);
      return;
    }
    const localHash = await sha256(remoteData);
    const mtime = remote.lastModified || (await this.deps.localAdapter.stat(path))?.mtime || Date.now();
    summary.downloadedCount++;
    this.deps.journal.recordHistory(path, 'remote-wins', undefined, {
      localHash, remoteId, remoteIdType: idType,
      localSize: remoteData.byteLength, remoteSize: remote.size,
    });
    this.deps.stateDB.setFile(await withLocalSignature(this.deps.localAdapter, {
      path, localHash, remoteId, idType,
      size: remote.size, mtime,
      remoteFileId: remote.fileId, isConflicted: false,
    }, remote.lastModified));
    this.deps.mergeBase.recordBytes(path, remoteData);
    if (client) await this.deps.creationTime?.align(client, remote);
    void this.deps.logger?.log(`conflict: resolved by prefer-remote (local overwritten) → ${path}`);
  }
}
