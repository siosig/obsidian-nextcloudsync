// Decides whether the connected server answers range requests, so that a file over the request ceiling is fetched in
// parts only after the server has shown it can (docs/spec.md §9.4b). The verdict is kept per client until reset().
import type { IWebDAVClient, RangeResponse } from '../../network/IWebDAVClient';
import { NetworkError } from '../../types';
import type { RangeSupportVerdict, RangeUnsupportedReason, RemoteFileInfo } from '../../types';
import type { FileLogger } from '../../util/FileLogger';
import { exceedsRequestCeiling, isStrongEtag } from '../../util/limits';

export interface RangeProbeCandidate { path: string; size: number }

export interface RangeSupportProbeDeps {
  /** Remote files the probe may use; the caller filters nothing. */
  candidates(): ReadonlyArray<RangeProbeCandidate>;
  logger?: Pick<FileLogger, 'log'>;
}

/** At most this many files are tried per verdict. */
export const RANGE_PROBE_MAX_CANDIDATES = 3;

// The probe asks for bytes 0-1: sabre/dav answers bytes=0-0 as the whole range, so one byte cannot tell the two apart.
const PROBE_START = 0;
const PROBE_END_INCLUSIVE = 1;
const PROBE_BODY_BYTES = 2;
const MIN_CANDIDATE_BYTES = 2;

// RFC 9110 form only: one space after "bytes", lower-case unit. A "*" total is not readable as a size.
const CONTENT_RANGE_PATTERN = /^bytes (\d+)-(\d+)\/(\d+|\*)$/;

type Remembered = Exclude<RangeSupportVerdict, { kind: 'unknown' }>;

// What one candidate yields: a verdict worth remembering, or a reason to try the next candidate.
type ProbeOutcome =
  | { kind: 'verdict'; verdict: Remembered; log: string }
  | { kind: 'next'; status: number };

export class RangeSupportProbe {
  private cache = new WeakMap<IWebDAVClient, Remembered>();

  constructor(private readonly deps: RangeSupportProbeDeps) {}

  /** Cached supported/unsupported per client until reset(); unknown is never cached. */
  async verdict(client: IWebDAVClient, maxRequestSizeMB: number): Promise<RangeSupportVerdict> {
    const known = this.cache.get(client);
    if (known) return known;
    // A reset() while the probe is in flight replaces this.cache; the late answer then lands in the discarded map.
    const cache = this.cache;
    for (const candidate of this.pickCandidates(maxRequestSizeMB)) {
      const outcome = await this.probeOne(client, candidate.path, maxRequestSizeMB);
      if (outcome === null) continue;
      if (outcome.kind === 'next') {
        this.log(`range: probe ${candidate.path} → next(${outcome.status})`);
        continue;
      }
      this.log(`range: probe ${candidate.path} → ${outcome.log}`);
      return remember(cache, client, outcome.verdict);
    }
    this.log('range: probe unknown (no candidate)');
    return { kind: 'unknown' };
  }

  /** Records an unsupported verdict found mid-transfer. */
  markUnsupported(client: IWebDAVClient, reason: RangeUnsupportedReason): void {
    this.cache.set(client, { kind: 'unsupported', reason });
  }

  /** Forgets every cached verdict. SyncEngine calls it at the start of each full sync. */
  reset(): void {
    this.cache = new WeakMap();
  }

  // Distinct paths (first listed wins), 2 bytes up to the ceiling, smallest first, at most RANGE_PROBE_MAX_CANDIDATES.
  private pickCandidates(maxRequestSizeMB: number): RangeProbeCandidate[] {
    const byPath = new Map<string, RangeProbeCandidate>();
    for (const c of this.deps.candidates()) {
      if (!byPath.has(c.path)) byPath.set(c.path, c);
    }
    return [...byPath.values()]
      .filter((c) => isProbeSize(c.size, maxRequestSizeMB))
      .sort((a, b) => a.size - b.size)
      .slice(0, RANGE_PROBE_MAX_CANDIDATES);
  }

  // null: the candidate is not usable (gone, no strong ETag, outside the size range); nothing was requested.
  private async probeOne(client: IWebDAVClient, path: string, maxRequestSizeMB: number): Promise<ProbeOutcome | null> {
    const fresh = await client.statFile(path);
    if (!usableStat(fresh, maxRequestSizeMB)) return null;
    const res = await client.getRange(path, PROBE_START, PROBE_END_INCLUSIVE, fresh.etag);
    return this.judge(client, path, fresh, res);
  }

  private async judge(client: IWebDAVClient, path: string, fresh: UsableStat, res: RangeResponse): Promise<ProbeOutcome> {
    switch (res.status) {
      case 206: return judgePartial(res, fresh.size);
      case 200: return unsupported('no-partial-response');
      case 404:
      case 416: return { kind: 'next', status: res.status };
      case 412: return this.judgePreconditionFailed(client, path, fresh.etag, res.status);
      default: throw new NetworkError(res.status, '', 'GET');
    }
  }

  // If-Match failed: a changed or removed file is the file's doing; the same ETag refused means the server cannot be trusted.
  private async judgePreconditionFailed(client: IWebDAVClient, path: string, etag: string, status: number): Promise<ProbeOutcome> {
    const again = await client.statFile(path);
    if (again === null || again.etag !== etag) return { kind: 'next', status };
    return unsupported('if-match-mismatch');
  }

  private log(message: string): void {
    void this.deps.logger?.log(message);
  }
}

interface UsableStat extends RemoteFileInfo { etag: string }

function isProbeSize(size: number, maxRequestSizeMB: number): boolean {
  return size >= MIN_CANDIDATE_BYTES && !exceedsRequestCeiling(size, maxRequestSizeMB);
}

function usableStat(info: RemoteFileInfo | null, maxRequestSizeMB: number): info is UsableStat {
  return info !== null && isStrongEtag(info.etag) && isProbeSize(info.size, maxRequestSizeMB);
}

function unsupported(reason: RangeUnsupportedReason): ProbeOutcome {
  return { kind: 'verdict', verdict: { kind: 'unsupported', reason }, log: `unsupported(${reason})` };
}

// The 206 rows of the decision table, applied top to bottom: Content-Encoding, the Content-Range form and range part,
// the total length, then the body length.
function judgePartial(res: RangeResponse, size: number): ProbeOutcome {
  const encoding = res.contentEncoding?.trim().toLowerCase() ?? '';
  if (encoding !== '' && encoding !== 'identity') return unsupported('content-encoding');
  const range = parseContentRange(res.contentRange);
  if (range === null || range.start !== PROBE_START || range.end !== PROBE_END_INCLUSIVE) {
    return unsupported('content-range-mismatch');
  }
  if (range.total !== size) return { kind: 'next', status: res.status };
  if (res.body.byteLength !== PROBE_BODY_BYTES) return { kind: 'next', status: res.status };
  return { kind: 'verdict', verdict: { kind: 'supported' }, log: 'supported' };
}

/** Parses `bytes <start>-<end>/<size>`; null when absent, malformed, or the size is `*`. Shared with RangedDownloader. */
export function parseContentRange(value: string | null): { start: number; end: number; total: number } | null {
  if (value === null) return null;
  const m = CONTENT_RANGE_PATTERN.exec(value);
  if (m === null || m[3] === '*') return null;
  return { start: Number(m[1]), end: Number(m[2]), total: Number(m[3]) };
}

// An unsupported verdict is never replaced by a late supported one (e.g. a probe that was in flight when markUnsupported ran).
function remember(cache: WeakMap<IWebDAVClient, Remembered>, client: IWebDAVClient, verdict: Remembered): Remembered {
  const existing = cache.get(client);
  if (existing !== undefined && existing.kind === 'unsupported') return existing;
  cache.set(client, verdict);
  return verdict;
}
