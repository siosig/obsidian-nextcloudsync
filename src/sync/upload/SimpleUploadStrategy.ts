import { IWebDAVClient } from '../../network/IWebDAVClient';
import { IUploadStrategy, UploadConfig, UploadOutcome, UploadOptions } from './IUploadStrategy';
import { exceedsRequestCeiling, isOverFileSizeLimit } from '../../util/limits';

export class SimpleUploadStrategy implements IUploadStrategy {
  constructor(private readonly config: UploadConfig) {}

  async upload(client: IWebDAVClient, remotePath: string, data: ArrayBuffer, mtime?: number, opts?: UploadOptions): Promise<UploadOutcome> {
    // Skipping large files guards mobile memory (OOM). maxFileSizeMB of 0 = unlimited.
    if (isOverFileSizeLimit(data.byteLength, this.config.maxFileSizeMB())) return 'skipped';
    // A single PUT cannot carry a body over the request ceiling and this strategy has no chunked path (docs/spec.md §9.4b).
    if (exceedsRequestCeiling(data.byteLength, this.config.maxRequestSizeMB())) return 'ceiling-unsupported';
    await client.uploadFile(remotePath, data, mtime, opts);
    return 'uploaded';
  }
}
