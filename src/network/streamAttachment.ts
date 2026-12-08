import type { RequestUrlParam, RequestUrlResponse } from 'obsidian';
import { NO_CACHE_HEADERS } from './noCacheHeaders';
import { sha256 } from 'js-sha256';
import { NetworkError, type RemoteFileInfo } from '../types';

const BLOCK_BYTES = 1024 * 1024;

// Obsidian stores the response in memory before the plugin can check its size.
// The server must return only the bytes in the requested range.
// If the ETag changes, If-Match stops the download. If-Range can cause the server to send the entire file.
export async function downloadAttachmentRanges(
  url: string, authorization: string, remote: RemoteFileInfo,
  append: (block: ArrayBuffer) => Promise<void>,
  request: (params: RequestUrlParam) => Promise<Pick<RequestUrlResponse, 'status' | 'headers' | 'arrayBuffer'>>,
): Promise<string> {
  if (!remote.etag || remote.etag.startsWith('W/')) throw new Error('Native range downloads require a strong WebDAV ETag.');
  const etag = '"' + remote.etag.replace(/^"|"$/g, '') + '"';
  const hash = sha256.create();
  for (let start = 0; start < remote.size; start += BLOCK_BYTES) {
    const end = Math.min(start + BLOCK_BYTES, remote.size) - 1;
    const response = await request({
      url, method: 'GET', throw: false,
      headers: { ...NO_CACHE_HEADERS, Authorization: authorization, Range: `bytes=${start}-${end}`, 'If-Match': etag },
    });
    if (response.status !== 206) throw new NetworkError(response.status, '', 'GET');
    const headers = new Headers(response.headers);
    if (headers.get('content-range')?.toLowerCase() !== `bytes ${start}-${end}/${remote.size}`) {
      throw new Error('The DAV server returned an unexpected Content-Range.');
    }
    if (headers.has('etag') && headers.get('etag') !== etag) throw new Error('The attachment ETag changed during download.');
    const data = response.arrayBuffer;
    if (data.byteLength !== end - start + 1) throw new Error('The DAV range response has an unexpected length.');
    hash.update(new Uint8Array(data));
    await append(data);
  }
  const digest = hash.hex();
  if (remote.checksum && digest !== remote.checksum) throw new Error('Attachment SHA-256 verification failed.');
  return digest;
}
