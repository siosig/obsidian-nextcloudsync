import type { RangeResponse } from './IWebDAVClient';
import { NO_CACHE_HEADERS } from './noCacheHeaders';

/** Case-insensitive header lookup; trims the value; null when absent or empty. */
export function headerValue(headers: Record<string, string> | undefined, name: string): string | null {
  if (!headers) return null;
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    const value = headers[key];
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed !== '') return trimmed;
  }
  return null;
}

/**
 * The request headers of a range GET (docs/spec.md §9.4b): the byte range, If-Match on the ETag (quotes stripped and re-added,
 * the same format as the upload's `ifMatchEtag`), and `Accept-Encoding: identity` so the server cannot compress the range.
 */
export function rangeRequestHeaders(
  authHeader: string, start: number, endInclusive: number, etag: string,
): Record<string, string> {
  return {
    Authorization: authHeader,
    Range: `bytes=${start}-${endInclusive}`,
    'If-Match': `"${etag.replace(/^"|"$/g, '')}"`,
    'Accept-Encoding': 'identity',
    ...NO_CACHE_HEADERS,
  };
}

/** Maps a requestUrl response to RangeResponse: body only for a 206, otherwise new ArrayBuffer(0). */
export function toRangeResponse(res: { status: number; headers: Record<string, string>; arrayBuffer: ArrayBuffer }): RangeResponse {
  return {
    status: res.status,
    contentRange: headerValue(res.headers, 'Content-Range'),
    contentEncoding: headerValue(res.headers, 'Content-Encoding'),
    // Only a 206 body is the requested range. A 200 that ignored the Range header carries the whole file, which must not be touched.
    body: res.status === 206 ? res.arrayBuffer : new ArrayBuffer(0),
  };
}
