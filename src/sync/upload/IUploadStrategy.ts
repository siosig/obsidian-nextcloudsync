import { IWebDAVClient } from '../../network/IWebDAVClient';

/**
 * Outcome of an upload: sent, skipped (over the size limit), or `'ceiling-unsupported'` (over the request
 * size ceiling and the server cannot receive it in parts; docs/spec.md §9.4b).
 */
export type UploadOutcome = 'uploaded' | 'skipped' | 'ceiling-unsupported';

/** Size limits an upload strategy applies. */
export interface UploadConfig {
  /** Absolute size cap (MB), read on every upload so a settings change applies at once; files above it are skipped. `0` = unlimited. */
  maxFileSizeMB(): number;
  /** Request size ceiling (MB), read on every upload; a body above it is never sent in one request (docs/spec.md §9.4b). `0` = no ceiling. */
  maxRequestSizeMB(): number;
  /** Size (MB) above which a chunked upload is used instead of a single PUT. */
  uploadChunkThresholdMB: number;
}

/** Optional per-upload hints. */
export interface UploadOptions {
  /** Reuse this already-computed SHA-256 (hex) for the OC-Checksum header instead of re-hashing. */
  precomputedSha256?: string;
  /** Send `If-Match` with this ETag so a remote that changed since then answers 412. */
  ifMatchEtag?: string | null;
  /** Creation time in ms to store on the server (X-OC-CTime, seconds). Omitted = header not sent. */
  ctime?: number;
}

/** Uploads a file by single PUT, chunked upload or skip, depending on size and server capabilities. */
export interface IUploadStrategy {
  /** Uploads one file; resolves to `'skipped'` when over the size limit and `'ceiling-unsupported'` when over the request ceiling and it cannot be sent in parts. */
  upload(client: IWebDAVClient, remotePath: string, data: ArrayBuffer, mtime?: number, opts?: UploadOptions): Promise<UploadOutcome>;
}
