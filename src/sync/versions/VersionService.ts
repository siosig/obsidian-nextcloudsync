// Nextcloud account URLs only (not public link shares): both operations throw FeatureUnsupportedError elsewhere (the modal shows it).
// They take no part in a sync session: no summary, no history entry, no merge base.
// A restored file over the request ceiling is written in ranges and never fetched in one request (docs/spec.md §9.4b).
import { FileVersion, FeatureUnsupportedError, NextcloudFeatures } from '../../types';
import type { CeilingSkipReason, RemoteFileInfo } from '../../types';
import { LocalAdapter } from '../../data/LocalAdapter';
import { StateDB } from '../../data/StateDB';
import { IWebDAVClient } from '../../network/IWebDAVClient';
import { withLocalSignature } from '../../data/localSignature';
import { sha256 } from '../../util/hash';
import { exceedsRequestCeiling } from '../../util/limits';
import type { RangedDownloader } from '../transfer/RangedDownloader';

export interface VersionDeps {
  localAdapter: Pick<LocalAdapter, 'stat' | 'atomicWriteBinary'>;
  stateDB: Pick<StateDB, 'getFile' | 'setFile' | 'save'>;
  /** Read at call time: the request ceiling is a live setting. 0 = no ceiling. */
  maxRequestSizeMB(): number;
  ranged: RangedDownloader;
}

// The same wording as a manual pull of a file over the ceiling: a restore is a download of the restored version, and the
// user's remedy is the same, so the message is not reworded for it (docs/spec.md §9.4b).
const cannotDownloadInParts = (path: string, reason: CeilingSkipReason): string =>
  `Cannot download ${path} in parts (${reason}). Set "Maximum request size (MB)" to 0 to download it in one request `
  + '(this can crash the app on mobile).';
const changedDuringDownload = (path: string): string =>
  `The remote file changed during the download: ${path}. Try again.`;

export class VersionService {
  constructor(private readonly deps: VersionDeps) {}

  async listVersions(client: IWebDAVClient, features: NextcloudFeatures, path: string): Promise<FileVersion[]> {
    const fileId = this.requireFileId(features, path);
    return client.listVersions(fileId);
  }

  async restoreVersion(
    client: IWebDAVClient, features: NextcloudFeatures, path: string, version: FileVersion,
  ): Promise<void> {
    const fileId = this.requireFileId(features, path);

    await client.restoreVersion(version, fileId);

    // The restored file's size is only known from the server, so it is stat'ed (once, and only when a ceiling is set).
    const ceilingMB = this.deps.maxRequestSizeMB();
    const remote = ceilingMB > 0 ? await client.statFile(path) : null;
    // With a ceiling set, a file whose size is unknown is never fetched whole.
    if (ceilingMB > 0 && remote === null) throw new Error(`Cannot restore: the restored file is not on the server: ${path}`);
    if (remote !== null && exceedsRequestCeiling(remote.size, ceilingMB)) {
      await this.restoreRanged(client, remote, ceilingMB, fileId);
      return;
    }

    const data = await client.downloadFile(path);
    await this.deps.localAdapter.atomicWriteBinary(path, data);
    await this.recordRestored(path, await sha256(data), data.byteLength, fileId);
  }

  // Writes the restored file in ranges. The server has already restored the version, so a failure here only means this
  // device did not fetch it: the local file and the state stay as they were (the staging file is already discarded).
  private async restoreRanged(
    client: IWebDAVClient, remote: RemoteFileInfo, ceilingMB: number, fileId: string,
  ): Promise<void> {
    const { path } = remote;
    const fetched = await this.deps.ranged.fetchToStaging(client, remote, ceilingMB, path);
    if (fetched.kind === 'unsupported') throw new Error(cannotDownloadInParts(path, fetched.reason));
    if (fetched.kind === 'remote-changed') throw new Error(changedDuringDownload(path));
    // `commit` cleans up after itself on failure, so there is nothing to discard here.
    await fetched.staging.commit(remote.size);
    // The received SHA-256 is both hashes: the listing's checksum may be absent or of another type.
    await this.recordRestored(path, fetched.sha256, remote.size, fileId);
  }

  // Converges the state DB with the file this device just wrote; both hashes are the restored content's hash.
  private async recordRestored(path: string, localHash: string, fallbackSize: number, fileId: string): Promise<void> {
    const stat = await this.deps.localAdapter.stat(path);
    this.deps.stateDB.setFile(await withLocalSignature(this.deps.localAdapter, {
      path, localHash, remoteId: localHash, idType: 'sha256',
      size: stat?.size ?? fallbackSize, mtime: stat?.mtime ?? Date.now(),
      remoteFileId: fileId, isConflicted: false,
    }));
    await this.deps.stateDB.save();
  }

  // Versions are addressed by fileId and live in the account-only versions namespace, which a public link share lacks.
  private requireFileId(features: NextcloudFeatures, path: string): string {
    if (!features.isNextcloud || !features.hasAccountDav) throw new FeatureUnsupportedError('versions');
    const fileId = this.deps.stateDB.getFile(path)?.remoteFileId;
    if (!fileId) throw new FeatureUnsupportedError('versions');
    return fileId;
  }
}
