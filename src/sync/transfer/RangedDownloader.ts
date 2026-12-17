// Fetches a file over the request ceiling block by block into a staging file, hashing the body as it arrives, so that
// neither the whole body nor a read-back of the written file is ever needed (docs/spec.md §9.4b). It never replaces the
// target: the caller commits the staging file once the re-checks of the write path have passed.
import type { StagingWriter, LocalAdapter } from '../../data/LocalAdapter';
import type { IWebDAVClient, RangeResponse } from '../../network/IWebDAVClient';
import { NetworkError } from '../../types';
import type { CeilingSkipReason, RangeUnsupportedReason, RemoteFileInfo } from '../../types';
import type { FileLogger } from '../../util/FileLogger';
import { isStrongEtag, rangeBlockBytes } from '../../util/limits';
import { createSha256Stream } from '../../util/sha256Stream';
import type { Sha256Stream } from '../../util/sha256Stream';
import { parseContentRange } from './RangeSupport';
import type { RangeSupportProbe } from './RangeSupport';

/** The bytes that arrived do not add up: a block of the wrong length, a short total, or a checksum that differs. */
export class RangedIntegrityError extends Error {
  constructor(
    readonly kind: 'length' | 'checksum',
    readonly path: string,
    readonly detail: string,
  ) {
    super(`Ranged download failed the ${kind} check for ${path}: ${detail}`);
    this.name = 'RangedIntegrityError';
  }
}

export type FetchToStagingResult =
  | { kind: 'staged'; staging: StagingWriter; sha256: string; size: number }
  | { kind: 'unsupported'; reason: CeilingSkipReason }
  | { kind: 'remote-changed' };

export interface RangedDownloaderDeps {
  probe: RangeSupportProbe;
  localAdapter: Pick<LocalAdapter, 'beginStaging'>;
  logger?: Pick<FileLogger, 'log'>;
}

// What one block response means for the transfer; a body that fails an integrity check is thrown instead.
type BlockOutcome =
  | { kind: 'appended' }
  | { kind: 'unsupported'; reason: RangeUnsupportedReason }
  | { kind: 'remote-changed' };

// Where a transfer that has begun staging stopped, before the staging file is dealt with.
type TransferOutcome =
  | { kind: 'complete'; sha256: string }
  | Exclude<BlockOutcome, { kind: 'appended' }>;

export class RangedDownloader {
  constructor(private readonly deps: RangedDownloaderDeps) {}

  /**
   * Fetches `remote` in blocks of rangeBlockBytes(maxRequestSizeMB) into a staging file for `targetPath` and returns it
   * uncommitted. Every result other than `staged`, and every thrown error, has already discarded the staging file.
   * @throws RangedIntegrityError when a block, the total or the checksum is wrong (the client verdict is not changed).
   * @throws NetworkError on a status that is not part of the range protocol.
   */
  async fetchToStaging(
    client: IWebDAVClient,
    remote: RemoteFileInfo,
    maxRequestSizeMB: number,
    targetPath: string,
    mtime?: number,
    ctime?: number,
  ): Promise<FetchToStagingResult> {
    const etag = remote.etag;
    if (etag === null || !isStrongEtag(etag)) return this.unsupported(remote.path, 'weak-etag');

    const verdict = await this.deps.probe.verdict(client, maxRequestSizeMB);
    if (verdict.kind === 'unsupported') return this.unsupported(remote.path, verdict.reason);
    if (verdict.kind === 'unknown') return this.unsupported(remote.path, 'unknown');

    const staging = await this.deps.localAdapter.beginStaging(targetPath, mtime, ctime);
    let outcome: TransferOutcome;
    try {
      outcome = await this.transfer(client, remote, etag, maxRequestSizeMB, staging);
    } catch (err) {
      this.log(`range: abort(${abortReason(err)}) ${remote.path}`);
      await staging.discard();
      throw err;
    }

    switch (outcome.kind) {
      case 'complete':
        this.log(`range: done ${remote.path}`);
        return { kind: 'staged', staging, sha256: outcome.sha256, size: remote.size };
      case 'unsupported':
        await staging.discard();
        this.deps.probe.markUnsupported(client, outcome.reason);
        return this.unsupported(remote.path, outcome.reason);
      case 'remote-changed':
        this.log(`range: abort(remote-changed) ${remote.path}`);
        await staging.discard();
        return { kind: 'remote-changed' };
    }
  }

  // The block loop and the final checks. The caller owns the staging file: it discards it unless this returns 'complete'.
  private async transfer(
    client: IWebDAVClient,
    remote: RemoteFileInfo,
    etag: string,
    maxRequestSizeMB: number,
    staging: StagingWriter,
  ): Promise<TransferOutcome> {
    const block = rangeBlockBytes(maxRequestSizeMB);
    const hash = createSha256Stream();
    this.log(`range: start ${remote.path} size=${remote.size} blocks=${Math.ceil(remote.size / block)}`);

    let received = 0;
    for (let start = 0; start < remote.size; start += block) {
      const end = Math.min(start + block, remote.size) - 1;
      const res = await client.getRange(remote.path, start, end, etag);
      const outcome = await this.handleBlock(client, remote, { start, end }, res, hash, staging);
      if (outcome.kind !== 'appended') return outcome;
      received += end - start + 1;
    }

    // Every block was checked against its own length, so this holds by construction; it states the invariant the
    // caller relies on before the staging file may replace the target.
    if (received !== remote.size) {
      throw new RangedIntegrityError('length', remote.path, `received ${received} bytes, expected ${remote.size}`);
    }
    const sha256 = hash.digestHex();
    if (remote.checksum && remote.checksum !== sha256) {
      throw new RangedIntegrityError('checksum', remote.path, 'the SHA-256 of the received body differs from the server checksum');
    }
    return { kind: 'complete', sha256 };
  }

  private async handleBlock(
    client: IWebDAVClient,
    remote: RemoteFileInfo,
    range: { start: number; end: number },
    res: RangeResponse,
    hash: Sha256Stream,
    staging: StagingWriter,
  ): Promise<BlockOutcome> {
    switch (res.status) {
      case 206: {
        const refused = judgePartial(res, range, remote.size);
        if (refused !== null) return refused;
        const expected = range.end - range.start + 1;
        if (res.body.byteLength !== expected) {
          throw new RangedIntegrityError(
            'length', remote.path, `bytes ${range.start}-${range.end} came back as ${res.body.byteLength} bytes, expected ${expected}`,
          );
        }
        hash.update(res.body);
        await staging.append(res.body);
        return { kind: 'appended' };
      }
      case 412:
        return this.judgePreconditionFailed(client, remote);
      case 200:
        return { kind: 'unsupported', reason: 'no-partial-response' };
      case 404:
      case 416:
        return { kind: 'remote-changed' };
      default:
        throw new NetworkError(res.status, '', 'GET');
    }
  }

  // If-Match failed: a changed or removed file is the file's doing; the same ETag refused means the server cannot be trusted.
  private async judgePreconditionFailed(client: IWebDAVClient, remote: RemoteFileInfo): Promise<BlockOutcome> {
    const again = await client.statFile(remote.path);
    if (again === null || again.etag !== remote.etag) return { kind: 'remote-changed' };
    return { kind: 'unsupported', reason: 'if-match-mismatch' };
  }

  private unsupported(path: string, reason: CeilingSkipReason): FetchToStagingResult {
    this.log(`range: unsupported(${reason}) ${path}`);
    return { kind: 'unsupported', reason };
  }

  private log(message: string): void {
    void this.deps.logger?.log(message);
  }
}

// The 206 rows of the block table, applied top to bottom: Content-Encoding, the Content-Range form and range part, then
// the total length. null means the headers are fine; the body length is judged by the caller.
function judgePartial(
  res: RangeResponse,
  range: { start: number; end: number },
  size: number,
): Exclude<BlockOutcome, { kind: 'appended' }> | null {
  const encoding = res.contentEncoding?.trim().toLowerCase() ?? '';
  if (encoding !== '' && encoding !== 'identity') return { kind: 'unsupported', reason: 'content-encoding' };
  const parsed = parseContentRange(res.contentRange);
  if (parsed === null || parsed.start !== range.start || parsed.end !== range.end) {
    return { kind: 'unsupported', reason: 'content-range-mismatch' };
  }
  if (parsed.total !== size) return { kind: 'remote-changed' };
  return null;
}

// The reason shown in the abort line: a short code, never the error text (it can carry server or file-system detail).
function abortReason(err: unknown): string {
  if (err instanceof RangedIntegrityError) return err.kind;
  if (err instanceof NetworkError) return `http-${err.status}`;
  return 'error';
}
