// One upload, one download, and the locking and size guards around them. It decides nothing about WHICH files
// move, only how a single file crosses. The WebDAV client and upload strategy are PARAMETERS, never fields:
// SyncEngine creates both lazily and can replace them, so a captured one would go stale.
import { FileState, RemoteFileInfo, SyncSessionSummary } from '../../types';
import { FileLockedError, FeatureUnsupportedError, NetworkError } from '../../types';
import { LocalAdapter, type LocalStat } from '../../data/LocalAdapter';
import { StateDB } from '../../data/StateDB';
import { IWebDAVClient } from '../../network/IWebDAVClient';
import type { IUploadStrategy, UploadOutcome } from '../upload/IUploadStrategy';
import { SyncJournal } from '../session/SyncJournal';
import { MergeBaseRecorder } from '../session/MergeBaseRecorder';
import { withLocalSignature, withPreReadSignature } from '../../data/localSignature';
import { FileLogger } from '../../util/FileLogger';
import { FIXED } from '../../util/fixedSyncConfig';
import { exceedsRequestCeiling, isAnomalousRemoteContent, isOverFileSizeLimit } from '../../util/limits';
import { sha256 } from '../../util/hash';
import { remoteIdOf } from '../remoteIdentity';
import { uploadCreationTimeMs, writeCreationTimeMs } from '../../util/creationTime';
import { bytesEqual } from '../identity/contentIdentity';
import { LocalExpectation, localStillAsDecided, deferChangedDuringTransfer } from './localExpectation';
import { RangedIntegrityError } from './RangedDownloader';
import type { RangedDownloader, FetchToStagingResult } from './RangedDownloader';
import type { LocalWritePort } from '../plugins/PluginSyncCoordinator';
import type { CreationTimePort } from '../ctime/CreationTimeAligner';

export interface TransferDeps {
  // Aligns the creation time of files whose body this sync left unchanged (docs/spec.md §9.7). Optional so tests
  // can omit it; the engine always passes one.
  creationTime?: CreationTimePort;
  localAdapter: Pick<LocalAdapter, 'stat' | 'readBinary' | 'atomicWriteBinary'>;
  stateDB: Pick<StateDB, 'getFile' | 'setFile'>;
  // Chooses the mtime of a fetched body and is told after each write (a plugin's data.json gets the write time).
  localWrite: LocalWritePort;
  journal: SyncJournal;
  mergeBase: MergeBaseRecorder;
  // Read at call time: the cap is a live setting.
  maxFileSizeMB(): number;
  // Read at call time: the request ceiling is a live setting (docs/spec.md §9.4b).
  maxRequestSizeMB(): number;
  // Fetches a file over the request ceiling in range blocks into a staging file; `writeRemoteRanged` finishes the write.
  ranged: RangedDownloader;
  hasFilesLocking(): boolean;
  // Asks which client is running, not what the server said: `StandardWebDAVClient` hardcodes `checksum: null`,
  // so recording a SHA-256 against plain WebDAV would mismatch what the next sync reads back (docs/spec.md §4.1).
  // Deliberately NOT the server's `hasChecksums` capability, which is false on the official Docker image even
  // though PROPFIND returns checksums.
  clientReportsChecksums(): boolean;
  // An outbound port, not a call back into the sync loop: transfer says a file needs another attempt, not when.
  queueRetry(path: string): void;
  logger?: Pick<FileLogger, 'log'>;
}

// What `writeRemoteRanged` did with one file: 'written' (replaced), 'identical' (state converged, nothing written),
// 'deferred' (the local file changed, retried), 'skipped' (could not be ranged, counted, not retried),
// 'remote-changed' (retried) and 'failed' (an integrity or commit error, recorded and retried).
type RangedWriteOutcome = 'written' | 'identical' | 'deferred' | 'skipped' | 'remote-changed' | 'failed';

type StagedFetch = Extract<FetchToStagingResult, { kind: 'staged' }>;

export class TransferService {
  // Held locks keyed by path; only acquire/release read it.
  private readonly heldLocks = new Map<string, string>();

  constructor(private readonly deps: TransferDeps) {}

  async uploadFile(
    client: IWebDAVClient, uploadStrategy: IUploadStrategy,
    path: string, localHash: string, remoteId: string,
    idType: FileState['idType'], remote: RemoteFileInfo,
    summary: SyncSessionSummary,
  ): Promise<void> {
    const stat = await this.deps.localAdapter.stat(path);
    if (!stat) return;

    const data = await this.deps.localAdapter.readBinary(path);

    // The file can be saved again between classification and this read, so `localHash` may describe older bytes
    // than `data`. Record, and send as the checksum, the hash of the bytes actually sent (docs/spec.md §5.3b).
    const sentHash = await sha256(data);
    if (sentHash !== localHash) {
      void this.deps.logger?.log(`upload: "${path}" changed after it was classified → recording the body actually sent`);
    }

    // A path locked by someone else is skipped and queued for retry.
    let token: string | null;
    try {
      token = await this.acquireLock(client, path);
    } catch (err) {
      if (err instanceof FileLockedError) {
        this.deps.queueRetry(path);
        return;
      }
      throw err;
    }

    let outcome: UploadOutcome;
    try {
      // If-Match with the known remote etag makes a remote changed since our baseline return 412
      // (PreconditionFailedError, a conflict). New local files carry a null etag, so no precondition.
      outcome = await uploadStrategy.upload(client, path, data, stat.mtime, {
        ifMatchEtag: remote.etag,
        ctime: uploadCreationTimeMs(stat.ctime, remote.creationTime),
        precomputedSha256: sentHash,
      });
    } finally {
      await this.releaseLock(client, path, token);
    }

    if (outcome === 'skipped') {
      // Over the size limit: recorded for the end-of-sync count (docs/spec.md §9.4a), no retry.
      this.deps.journal.recordOversizeSkip(summary, {
        path, sizeBytes: data.byteLength, limitMB: this.deps.maxFileSizeMB(), direction: 'upload',
      });
      return;
    }
    if (outcome === 'ceiling-unsupported') {
      // Over the request ceiling and the server cannot receive it in parts: a ceiling skip with no retry; the state,
      // the history and the merge base stay as they were (docs/spec.md §9.4b).
      this.deps.journal.recordCeilingSkip(summary, {
        path, sizeBytes: data.byteLength, limitMB: this.deps.maxRequestSizeMB(),
        direction: 'upload', reason: 'chunked-upload-unavailable',
      });
      return;
    }
    summary.uploadedCount++;
    // Record the state the server holds now, not before the PUT. Both strategies send `OC-Checksum: SHA256:<sentHash>`
    // and Nextcloud returns it as oc:checksums, so the remote id IS sentHash; keeping the pre-upload id would make
    // every later sync download the file just uploaded. Only true where the client can read a checksum back: on
    // plain WebDAV the next PROPFIND yields an ETag, so ask the server and record that instead.
    let uploadedRemoteId = sentHash;
    let uploadedIdType: FileState['idType'] = 'sha256';
    if (!this.deps.clientReportsChecksums()) {
      // A failed or empty stat keeps the sha256 values on purpose: recording nothing would strand the baseline
      // and the next sync would see BOTH sides changed (a conflict over the user's file). The cost is one
      // redundant download, after which the real remote id is recorded.
      try {
        const fresh = await client.statFile(path);
        if (fresh) ({ remoteId: uploadedRemoteId, idType: uploadedIdType } = remoteIdOf(fresh));
      } catch (err) {
        void this.deps.logger?.log(`upload: could not re-read ${path} after upload — ${(err as Error).message}`);
      }
    }
    this.deps.journal.recordHistory(path, 'uploaded', undefined, {
      localHash: sentHash, remoteId: uploadedRemoteId, remoteIdType: uploadedIdType,
      localSize: stat.size, remoteSize: remote.size,
    });

    // The signature is the stat taken before the read, never a re-stat after the PUT: a save that landed during
    // the PUT must leave a signature that no longer matches the file, so the next sync uploads it (docs/plan.md §7.4).
    this.deps.stateDB.setFile(withPreReadSignature({
      path, localHash: sentHash, remoteId: uploadedRemoteId, idType: uploadedIdType,
      size: stat.size, mtime: stat.mtime,
      remoteFileId: remote.fileId, isConflicted: false,
    }, stat, remote.lastModified));
    // The remote now equals the uploaded body, so it is the new merge base.
    this.deps.mergeBase.recordBytes(path, data);
  }

  async downloadFile(
    client: IWebDAVClient,
    remote: RemoteFileInfo, remoteId: string,
    idType: FileState['idType'], summary: SyncSessionSummary,
    expected: LocalExpectation,
  ): Promise<void> {
    // Skip oversized remote files BEFORE the GET, covering the normal download and the local-delete-vs-remote-edit
    // restore. Local and Base stay untouched and no retry is queued: the skip is permanent until the cap is
    // raised, then the next reconcile downloads it. Not an error (docs/spec.md §9.4). Counted for the
    // end-of-sync notice (docs/spec.md §9.4a).
    if (this.isRemoteOverSizeLimit(remote)) {
      this.deps.journal.recordOversizeSkip(summary, {
        path: remote.path, sizeBytes: remote.size, limitMB: this.deps.maxFileSizeMB(), direction: 'download',
      });
      return;
    }
    // A file over the request ceiling is never fetched in one request: it goes through range blocks into a staging
    // file and is replaced only after the checks (docs/spec.md §9.4b). The file size limit above is decided first.
    if (this.isRemoteOverRequestCeiling(remote)) {
      await this.writeRemoteRanged(client, remote, remoteId, idType, summary, expected, 'download');
      return;
    }
    const data = await client.downloadFile(remote.path);
    // Refuse to overwrite local with a body whose length differs from the advertised size (0-byte or truncated
    // body from a buggy server). Local and Base stay untouched and the file is retried; an advertised size 0
    // is not flagged.
    if (isAnomalousRemoteContent(remote.size, data.byteLength)) {
      this.refuseAnomalousBody(remote, data.byteLength, summary);
      return;
    }
    // The stat is taken BEFORE the read, so the signature recorded below is never newer than the bytes compared
    // (docs/spec.md §5.3b, docs/plan.md §7.4). The bytes are read when they decide something: the re-check of a
    // 'present' expectation, or the identical-body test (only possible when the sizes match).
    const localStat = await this.deps.localAdapter.stat(remote.path);
    const needBytes = localStat !== null && (expected.kind === 'present' || localStat.size === data.byteLength);
    const localData = needBytes ? await this.deps.localAdapter.readBinary(remote.path) : null;
    // A fetched body equal to the local file is not written (docs/spec.md §5.3a): the mtime stays and no vault event fires.
    if (localStat !== null && localData !== null && localData.byteLength === data.byteLength && bytesEqual(localData, data)) {
      await this.convergeIdenticalBody(client, remote, remoteId, idType, data, localStat);
      return;
    }
    // The local file must still be what the classification assumed; otherwise an edit saved during the GET would be
    // overwritten. Nothing is written: the next sync re-classifies the path (docs/spec.md §5.3b).
    if (expected.kind !== 'overwrite' && !(await localStillAsDecided(expected, localStat !== null, localData))) {
      deferChangedDuringTransfer(
        { stateDB: this.deps.stateDB, queueRetry: (p) => this.deps.queueRetry(p), logger: this.deps.logger },
        remote.path, 'download',
      );
      return;
    }
    await this.writeDownloaded(client, remote, remoteId, idType, summary, data, localStat);
  }

  // The advertised size and the fetched body disagree: record the error, retry, and flag a known file.
  private refuseAnomalousBody(remote: RemoteFileInfo, receivedBytes: number, summary: SyncSessionSummary): void {
    this.deps.journal.recordError(summary, remote.path, new Error(`Refused remote overwrite: server advertised ${remote.size} bytes but returned ${receivedBytes} (server anomaly)`));
    this.deps.queueRetry(remote.path);
    const base = this.deps.stateDB.getFile(remote.path);
    if (base) this.deps.stateDB.setFile({ ...base, isConflicted: true });
    void this.deps.logger?.log(`download: REFUSED anomalous remote (size ${remote.size}≠${receivedBytes}) → kept local, queued retry → ${remote.path}`);
  }

  // The fetched body equals the local file: write nothing and converge the state (docs/spec.md §5.3a).
  private async convergeIdenticalBody(
    client: IWebDAVClient, remote: RemoteFileInfo, remoteId: string,
    idType: FileState['idType'], data: ArrayBuffer, localStat: LocalStat,
  ): Promise<void> {
    const sameHash = await sha256(data);
    this.deps.stateDB.setFile(withPreReadSignature({
      path: remote.path, localHash: sameHash, remoteId, idType,
      size: remote.size, mtime: remote.lastModified || localStat.mtime,
      remoteFileId: remote.fileId, isConflicted: false,
    }, localStat, remote.lastModified));
    this.deps.mergeBase.recordBytes(remote.path, data);
    void this.deps.logger?.log(`download: body identical to the local file → state converged, no write → ${remote.path}`);
    await this.deps.creationTime?.align(client, remote, localStat);
  }

  // Writes the fetched body, then counts it and records history, state and merge base.
  private async writeDownloaded(
    client: IWebDAVClient, remote: RemoteFileInfo, remoteId: string,
    idType: FileState['idType'], summary: SyncSessionSummary,
    data: ArrayBuffer, localStat: LocalStat | null,
  ): Promise<void> {
    const writeMtime = this.deps.localWrite.mtimeFor(remote.path, remote.lastModified || undefined);
    await this.deps.localAdapter.atomicWriteBinary(remote.path, data, writeMtime, writeCreationTimeMs(localStat?.ctime, remote.creationTime));
    this.deps.localWrite.written(remote.path);
    summary.downloadedCount++;

    const localHash = await sha256(data);
    this.deps.journal.recordHistory(remote.path, 'downloaded', undefined, {
      localHash, remoteId, remoteIdType: idType,
      localSize: data.byteLength, remoteSize: remote.size,
    });
    const mtime = remote.lastModified || (await this.deps.localAdapter.stat(remote.path))?.mtime || Date.now();
    this.deps.stateDB.setFile(await withLocalSignature(this.deps.localAdapter, {
      path: remote.path, localHash, remoteId, idType,
      size: remote.size, mtime,
      remoteFileId: remote.fileId, isConflicted: false,
    }, remote.lastModified));
    // Local now equals the remote body, so it is the new merge base.
    this.deps.mergeBase.recordBytes(remote.path, data);
    await this.deps.creationTime?.align(client, remote);
  }

  // Decided BEFORE any GET from the PROPFIND-advertised size; `maxFileSizeMB` 0 means unlimited. The single
  // decision point for every remote-body fetch: `requestUrl` buffers the whole body (and Android base64-encodes
  // it), so a large file would OOM the app (issue #8, docs/spec.md §9.4).
  isRemoteOverSizeLimit(remote: RemoteFileInfo): boolean {
    return isOverFileSizeLimit(remote.size, this.deps.maxFileSizeMB());
  }

  // True when the PROPFIND-advertised size is over `maxRequestSizeMB` (0 = no ceiling). Decided before any request, and
  // only for files that the size limit above did not already exclude (docs/spec.md §9.4b).
  isRemoteOverRequestCeiling(remote: RemoteFileInfo): boolean {
    return exceedsRequestCeiling(remote.size, this.deps.maxRequestSizeMB());
  }

  // Downloads `remote` over the request ceiling in blocks and, unless the local file changed meanwhile, replaces the
  // local file with it and records the state exactly as `downloadFile` does for a single GET. `context` says who is
  // asking: a conflict resolution records a failed commit and moves on, a plain download lets it propagate to the
  // caller's retry handling. The body is never held in memory, so no merge base is recorded (docs/spec.md §9.4b).
  async writeRemoteRanged(
    client: IWebDAVClient,
    remote: RemoteFileInfo, remoteId: string,
    idType: FileState['idType'], summary: SyncSessionSummary,
    expected: LocalExpectation, context: 'download' | 'conflict',
  ): Promise<RangedWriteOutcome> {
    const { path } = remote;
    const limitMB = this.deps.maxRequestSizeMB();
    const preStat = await this.deps.localAdapter.stat(path);
    const mtime = this.deps.localWrite.mtimeFor(path, remote.lastModified || undefined);
    const ctime = writeCreationTimeMs(preStat?.ctime, remote.creationTime);
    let fetched: FetchToStagingResult;
    try {
      fetched = await this.deps.ranged.fetchToStaging(client, remote, limitMB, path, mtime, ctime);
    } catch (err) {
      // A body that does not add up is this file's error; anything else (a network error) reaches the caller's retry.
      if (!(err instanceof RangedIntegrityError)) throw err;
      this.deps.journal.recordError(summary, path, err);
      this.deps.queueRetry(path);
      return 'failed';
    }
    if (fetched.kind === 'unsupported') {
      // Local and Base stay untouched and nothing is queued: the skip lasts until the server answers ranges or the
      // ceiling is raised, then the next reconcile downloads the file (docs/spec.md §9.4b).
      this.deps.journal.recordCeilingSkip(summary, {
        path, sizeBytes: remote.size, limitMB, direction: 'download', reason: fetched.reason,
      });
      return 'skipped';
    }
    if (fetched.kind === 'remote-changed') {
      void this.deps.logger?.log(`range: remote changed during the transfer → retry next sync ${path}`);
      this.deps.queueRetry(path);
      return 'remote-changed';
    }
    return this.applyStaged(client, remote, remoteId, idType, summary, expected, context, fetched);
  }

  // Steps after the last block arrived: the same re-check of the local file as `downloadFile`, then the commit.
  private async applyStaged(
    client: IWebDAVClient,
    remote: RemoteFileInfo, remoteId: string,
    idType: FileState['idType'], summary: SyncSessionSummary,
    expected: LocalExpectation, context: 'download' | 'conflict',
    fetched: StagedFetch,
  ): Promise<RangedWriteOutcome> {
    const { path } = remote;
    const { staging, sha256: streamedHash } = fetched;
    let localStat: LocalStat | null;
    let identical: boolean;
    let changed: boolean;
    try {
      // The stat is taken BEFORE the read, so a signature recorded from it is never newer than the bytes compared.
      localStat = await this.deps.localAdapter.stat(path);
      const needBytes = localStat !== null && (expected.kind === 'present' || localStat.size === remote.size);
      const localData = needBytes ? await this.deps.localAdapter.readBinary(path) : null;
      identical = localStat !== null && localData !== null && localData.byteLength === remote.size
        && (await sha256(localData)) === streamedHash;
      changed = !identical && expected.kind !== 'overwrite'
        && !(await localStillAsDecided(expected, localStat !== null, localData));
    } catch (err) {
      // Nothing was committed yet, so the staging file is only a leftover. (After `commit` starts it owns the file.)
      await staging.discard();
      throw err;
    }
    if (identical && localStat !== null) {
      await staging.discard();
      await this.convergeIdentical(client, remote, remoteId, idType, streamedHash, localStat);
      return 'identical';
    }
    if (changed) {
      await staging.discard();
      deferChangedDuringTransfer(
        { stateDB: this.deps.stateDB, queueRetry: (p) => this.deps.queueRetry(p), logger: this.deps.logger },
        path, context,
      );
      return 'deferred';
    }
    try {
      await staging.commit(remote.size);
    } catch (err) {
      // `commit` cleans up after itself (and must keep the temp file once the target was removed): no discard here.
      if (context !== 'conflict') throw err;
      this.deps.journal.recordError(summary, path, err);
      this.deps.queueRetry(path);
      return 'failed';
    }
    await this.recordRangedWrite(client, remote, remoteId, idType, summary, context, streamedHash);
    return 'written';
  }

  // The staged body equals the local file: write nothing, keep the mtime, converge the state (docs/spec.md §5.3a).
  private async convergeIdentical(
    client: IWebDAVClient, remote: RemoteFileInfo, remoteId: string,
    idType: FileState['idType'], streamedHash: string, localStat: LocalStat,
  ): Promise<void> {
    this.deps.stateDB.setFile(withPreReadSignature({
      path: remote.path, localHash: streamedHash, remoteId, idType,
      size: remote.size, mtime: remote.lastModified || localStat.mtime,
      remoteFileId: remote.fileId, isConflicted: false,
    }, localStat, remote.lastModified));
    this.deps.mergeBase.drop(remote.path);
    void this.deps.logger?.log(`range: body identical to the local file → state converged, no write → ${remote.path}`);
    await this.deps.creationTime?.align(client, remote, localStat);
  }

  // Counts, history, state and merge base after a committed ranged write, like `writeDownloaded`.
  private async recordRangedWrite(
    client: IWebDAVClient, remote: RemoteFileInfo, remoteId: string,
    idType: FileState['idType'], summary: SyncSessionSummary,
    context: 'download' | 'conflict', streamedHash: string,
  ): Promise<void> {
    const { path } = remote;
    this.deps.localWrite.written(path);
    summary.downloadedCount++;
    this.deps.journal.recordHistory(path, context === 'conflict' ? 'remote-wins' : 'downloaded', undefined, {
      localHash: streamedHash, remoteId, remoteIdType: idType,
      localSize: remote.size, remoteSize: remote.size,
    });
    const mtime = remote.lastModified || (await this.deps.localAdapter.stat(path))?.mtime || Date.now();
    this.deps.stateDB.setFile(await withLocalSignature(this.deps.localAdapter, {
      path, localHash: streamedHash, remoteId, idType,
      size: remote.size, mtime,
      remoteFileId: remote.fileId, isConflicted: false,
    }, remote.lastModified));
    // The body never sat in memory, so any older merge base is dropped rather than recorded.
    this.deps.mergeBase.drop(path);
    await this.deps.creationTime?.align(client, remote);
  }

  // Returns null if locking is disabled/unsupported; on 423 retries with backoff, then throws FileLockedError.
  // Public because the conflict-resolution and clean-side write paths take the same lock around their writes.
  async acquireLock(client: IWebDAVClient, path: string): Promise<string | null> {
    // File locking is always off: lost-update safety is the If-Match precondition, without LOCK/UNLOCK
    // round-trips. The mechanism is retained but not engaged by the normal sync path (docs/spec.md §6.5).
    if (!FIXED.fileLockingEnabled || !this.deps.hasFilesLocking()) return null;
    const maxAttempts = 3;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const token = await client.lockFile(path);
        if (token) this.heldLocks.set(path, token);
        return token;
      } catch (err) {
        if (err instanceof FileLockedError) {
          if (attempt < maxAttempts - 1) {
            await this.sleep(500 * Math.pow(2, attempt));
            continue;
          }
          throw err;
        }
        if (err instanceof FeatureUnsupportedError) return null;
        // A NetworkError (e.g. 404 for a file not yet on the server) must not abort the sync; proceed without a lock.
        if (err instanceof NetworkError) return null;
        throw err;
      }
    }
    return null;
  }

  async releaseLock(client: IWebDAVClient, path: string, token: string | null): Promise<void> {
    if (!token) return;
    await client.unlockFile(path, token);
    this.heldLocks.delete(path);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }
}
