import { FeatureUnsupportedError, NetworkError } from '../../types';
import { IWebDAVClient } from '../../network/IWebDAVClient';
import { IUploadStrategy, UploadConfig, UploadOutcome, UploadOptions } from './IUploadStrategy';
import { chunkedUploadChunkBytes, exceedsRequestCeiling, isOverFileSizeLimit } from '../../util/limits';

// 10MB per chunk keeps memory use modest.
const CHUNK_SIZE_BYTES = 10 * 1024 * 1024;

// Above maxFileSizeMB: skip (the caller records it). Above maxRequestSizeMB: chunked whatever the threshold, never a single PUT
// ('ceiling-unsupported' where chunked upload is unavailable; docs/spec.md §9.4b). Above uploadChunkThresholdMB: chunked,
// falling back to a single PUT on a network failure.
export class ChunkedUploadStrategy implements IUploadStrategy {
  constructor(private readonly config: UploadConfig) {}

  async upload(client: IWebDAVClient, remotePath: string, data: ArrayBuffer, mtime?: number, opts?: UploadOptions): Promise<UploadOutcome> {
    const sizeMB = data.byteLength / 1024 / 1024;

    // maxFileSizeMB of 0 means unlimited.
    if (isOverFileSizeLimit(data.byteLength, this.config.maxFileSizeMB())) return 'skipped';

    // Over the request ceiling: chunked even below the threshold. A failed chunk is rethrown and never retried as one PUT,
    // which the ceiling forbids; only an unavailable chunked upload (public link share, plain WebDAV) is a ceiling skip.
    const ceilingMB = this.config.maxRequestSizeMB();
    if (exceedsRequestCeiling(data.byteLength, ceilingMB)) {
      try {
        await client.uploadChunked(remotePath, data, chunkedUploadChunkBytes(ceilingMB), { ...opts, mtime });
        return 'uploaded';
      } catch (err) {
        if (err instanceof FeatureUnsupportedError) return 'ceiling-unsupported';
        throw err;
      }
    }

    if (sizeMB > this.config.uploadChunkThresholdMB) {
      try {
        await client.uploadChunked(remotePath, data, CHUNK_SIZE_BYTES, { ...opts, mtime });
        return 'uploaded';
      } catch (err) {
        // A failed chunked upload falls back to a single PUT.
        console.warn(`[ChunkedUploadStrategy] chunked upload failed, falling back to PUT: ${remotePath}`, err);
        if (err instanceof NetworkError) {
          await client.uploadFile(remotePath, data, mtime, opts);
          return 'uploaded';
        }
        throw err;
      }
    }

    await client.uploadFile(remotePath, data, mtime, opts);
    return 'uploaded';
  }
}
