import { RequestUrlResponse } from 'obsidian';
import {
  NextcloudFeatures,
  RemoteFileInfo,
  RemoteDirInfo,
  SyncChanges,
  FileVersion,
  NetworkError,
  SyncTokenExpiredError,
  FeatureUnsupportedError,
  PreconditionFailedError,
  RemoteRootMissingError,
  RemoteDirCreateError,
  ServerLockedError,
  AppPasswordReader,
} from '../types';
import { IWebDAVClient } from './IWebDAVClient';
import { DavSyncSettings } from '../types';
import { toRemotePath, hrefToRelative, encodeServerUrl, prepareMissingParentRetry, isTransportFailure } from './remotePath';
import { readMultistatus, readHref, readProp, readIsCollection, readDavProps, readLockDiscoveryOwner } from './dav/propfind';
import { NO_CACHE_HEADERS } from './noCacheHeaders';
import { WebDavClientBase } from './WebDavClientBase';

const LISTING_BODY = `<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/><d:getcontentlength/><d:getlastmodified/><d:resourcetype/></d:prop></d:propfind>`;
// isRemoteDirEmpty only needs to know which entries exist.
const EMPTY_CHECK_BODY = `<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>`;

export class StandardWebDAVClient extends WebDavClientBase implements IWebDAVClient {
  constructor(
    settings: DavSyncSettings,
    readAppPassword: AppPasswordReader,
    // Remote base folder (usually the Vault name); '' = directly under the files root.
    remoteBase: string = '',
  ) {
    super(settings, readAppPassword, remoteBase);
  }

  protected get baseUrl(): string {
    // encodeServerUrl: the configured Server URL may end in a subfolder containing a space or
    // non-ASCII characters, and it is the base of every request URL (see remotePath.ts).
    return encodeServerUrl(this.settings.serverUrl.replace(/\/$/, ''));
  }

  private propfind(rel: string, depth: '0' | '1', body: string): Promise<RequestUrlResponse> {
    return this.reqReadonly({
      url: this.remoteUrl(rel),
      method: 'PROPFIND',
      headers: { Authorization: this.authHeader, Depth: depth, 'Content-Type': 'application/xml', ...NO_CACHE_HEADERS },
      body,
      throw: false,
    });
  }

  async connect(): Promise<NextcloudFeatures> {
    const res = await this.reqReadonly({
      url: this.baseUrl,
      method: 'PROPFIND',
      headers: { Authorization: this.authHeader, Depth: '0', ...NO_CACHE_HEADERS },
      throw: false,
    });
    if (res.status !== 207 && res.status !== 200) throw new NetworkError(res.status, res.text, 'PROPFIND');
    return { isNextcloud: false, version: '', hasChecksums: false, hasFilesLocking: false, hasBulkUpload: false, hasAccountDav: false, syncToken: null };
  }

  async getFiles(path: string): Promise<RemoteFileInfo[]> {
    // Many standard WebDAV servers disallow Depth:infinity, so recurse with Depth:1 to traverse the entire tree.
    const results: RemoteFileInfo[] = [];
    await this.propfindRecursive(path, results, new Set());
    return results;
  }

  // Depth:0 state of ONE file (docs/spec.md §5.7), reusing parseListing. requestRel is '' ON PURPOSE: parseListing drops the entry
  // equal to it, and here the self entry IS the file. A collection lands in `folders`, so it yields null.
  async statFile(remotePath: string): Promise<RemoteFileInfo | null> {
    const res = await this.propfind(remotePath, '0', LISTING_BODY);
    if (res.status === 404) return null;
    if (res.status !== 207) throw new NetworkError(res.status, res.text, 'PROPFIND');
    const { files } = this.parseListing(res.text, '', { op: 'statFile', path: remotePath, status: res.status });
    return files[0] ?? null;
  }

  async getRootEtag(): Promise<string | null> {
    // Nextcloud-only: plain WebDAV does not guarantee a child change propagates to the root ETag, so null forces a real full scan.
    return null;
  }

  private async propfindRecursive(rel: string, out: RemoteFileInfo[], visited: Set<string>): Promise<void> {
    if (visited.has(rel)) return; // Guard against self-reference and cycles
    visited.add(rel);
    const res = await this.propfind(rel, '1', LISTING_BODY);
    // Only the ROOT of the walk turns a 404 into an error: the vault folder itself is gone, which must never read as "no files".
    // Deeper, a 404 is a subfolder that vanished mid-walk: an empty subtree, not a failed listing.
    if (res.status === 404) {
      if (rel === '') throw new RemoteRootMissingError();
      return;
    }
    if (res.status !== 207) throw new NetworkError(res.status, res.text, 'PROPFIND');
    // op stays 'getFiles' at every depth: a subfolder body that fails to parse must abort the whole call, not be dropped as an empty subtree.
    const { files, folders } = this.parseListing(res.text, rel, { op: 'getFiles', path: rel, status: res.status });
    out.push(...files);
    for (const folder of folders) {
      await this.propfindRecursive(folder, out, visited);
    }
  }

  async getDirectories(path: string): Promise<RemoteDirInfo[]> {
    const out: RemoteDirInfo[] = [];
    await this.dirsRecursive(path, out, new Set());
    return out;
  }

  private async dirsRecursive(rel: string, out: RemoteDirInfo[], visited: Set<string>): Promise<void> {
    if (visited.has(rel)) return;
    visited.add(rel);
    const res = await this.propfind(rel, '1', LISTING_BODY);
    if (res.status === 404) return;
    if (res.status !== 207) throw new NetworkError(res.status, res.text, 'PROPFIND');
    const { folders } = this.parseListing(res.text, rel, { op: 'getDirectories', path: rel, status: res.status });
    for (const folder of folders) {
      out.push({ path: folder, fileId: null, etag: null, lastModified: 0 });
      await this.dirsRecursive(folder, out, visited);
    }
  }

  async isRemoteDirEmpty(path: string): Promise<boolean> {
    const res = await this.propfind(path, '1', EMPTY_CHECK_BODY);
    if (res.status !== 207) return false; // conservative: never report empty unless the server is clear.
    try {
      const { files, folders } = this.parseListing(res.text, path, { op: 'isRemoteDirEmpty', path, status: res.status });
      return files.length === 0 && folders.length === 0;
    } catch {
      return false; // an unreadable body is exactly the ambiguity this method must never trash on.
    }
  }

  // A level that could not be created fails the call (see NextcloudClient.createDirectory).
  async getChanges(_syncToken: string): Promise<SyncChanges> {
    // Standard WebDAV doesn't support sync-collection
    throw new SyncTokenExpiredError();
  }

  async recalcChecksum(_remotePath: string): Promise<string | null> {
    // Server-side checksum computation is a Nextcloud extension; not available on plain WebDAV.
    // Returning null makes the initial sync fall back to content-based conflict resolution.
    return null;
  }

  // Best-effort lock owner for a 423 (docs/spec.md §6.5a): one extra Depth:0 lockdiscovery PROPFIND. Never throws; any failure
  // means "owner unknown" (null) and the caller throws the plain NetworkError it would have thrown anyway.
  private async readLockOwnerOn423(remotePath: string): Promise<string | null> {
    try {
      const res = await this.reqReadonly({
        url: this.remoteUrl(remotePath),
        method: 'PROPFIND',
        headers: { Authorization: this.authHeader, Depth: '0', 'Content-Type': 'application/xml', ...NO_CACHE_HEADERS },
        body: `<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:lockdiscovery/></D:prop></D:propfind>`,
        throw: false,
      });
      if (res.status !== 207) return null;
      return readLockDiscoveryOwner(res.text);
    } catch {
      return null;
    }
  }

  async uploadFile(
    remotePath: string, data: ArrayBuffer, mtime?: number,
    opts?: { precomputedSha256?: string; ifMatchEtag?: string | null; ctime?: number },
  ): Promise<void> {
    const headers: Record<string, string> = { Authorization: this.authHeader, ...NO_CACHE_HEADERS };
    if (mtime) headers['X-OC-MTime'] = String(Math.floor(mtime / 1000));
    if (opts?.ifMatchEtag) headers['If-Match'] = `"${opts.ifMatchEtag.replace(/^"|"$/g, '')}"`;
    // PUT first; on a missing parent MKCOL the ancestors and retry once. Standard WebDAV answers 409, Nextcloud 404.
    let res = await this.req({ url: this.remoteUrl(remotePath), method: 'PUT', headers, body: data, throw: false });
    let dirError: RemoteDirCreateError | null = null;
    if (res.status === 409 || res.status === 404) {
      // Forget the stale ancestors first: a folder another device deleted would stay cached as "already created",
      // the MKCOL would be skipped and the retried PUT would 404 for good.
      dirError = await prepareMissingParentRetry(this.dirContext, toRemotePath(this.remoteBase, remotePath), this.createdDirs);
      if (isTransportFailure(dirError)) throw dirError;
      res = await this.req({ url: this.remoteUrl(remotePath), method: 'PUT', headers, body: data, throw: false });
    }
    if (res.status === 412) throw new PreconditionFailedError(remotePath);
    if (res.status < 200 || res.status >= 300) {
      if (res.status === 423) {
        const owner = await this.readLockOwnerOn423(remotePath);
        if (owner) throw new ServerLockedError(remotePath, 'PUT', owner);
      }
      throw dirError ?? new NetworkError(res.status, res.text, 'PUT');
    }
  }

  async deleteFile(path: string, _expectedRemoteId: string): Promise<void> {
    const res = await this.req({ url: this.remoteUrl(path), method: 'DELETE', headers: { Authorization: this.authHeader, ...NO_CACHE_HEADERS }, throw: false });
    if (res.status === 404) return; // blind delete: already gone = success
    if (res.status < 200 || res.status >= 300) {
      if (res.status === 423) {
        const owner = await this.readLockOwnerOn423(path);
        if (owner) throw new ServerLockedError(path, 'DELETE', owner);
      }
      throw new NetworkError(res.status, res.text, 'DELETE');
    }
  }

  async listVersions(_fileId: string): Promise<FileVersion[]> {
    throw new FeatureUnsupportedError('versions');
  }

  async getVersionContent(_version: FileVersion, _fileId: string): Promise<ArrayBuffer> {
    throw new FeatureUnsupportedError('versions');
  }

  async restoreVersion(_version: FileVersion, _fileId: string): Promise<void> {
    throw new FeatureUnsupportedError('versions');
  }

  async uploadChunked(
    _remotePath: string, _data: ArrayBuffer, _chunkSizeBytes: number,
    _opts?: { precomputedSha256?: string; ifMatchEtag?: string | null; mtime?: number; ctime?: number },
  ): Promise<void> {
    throw new FeatureUnsupportedError('chunked-upload');
  }

  /** Plain WebDAV has no creation-time property; never sends a request (docs/spec.md §9.7). */
  async setCreationTime(_remotePath: string, _seconds: number): Promise<'applied' | 'rejected'> {
    return 'rejected';
  }

  async lockFile(_remotePath: string): Promise<string> {
    throw new FeatureUnsupportedError('file-locking');
  }

  async unlockFile(_remotePath: string, _token: string): Promise<void> {
    throw new FeatureUnsupportedError('file-locking');
  }

  // Classifies a Depth:1 PROPFIND response into files and subfolders (Vault-relative paths), excluding the requested
  // collection itself (requestRel) and entries outside the base folder.
  private parseListing(
    xml: string, requestRel: string, ctx: { op: string; path: string; status: number },
  ): { files: RemoteFileInfo[]; folders: string[] } {
    const files: RemoteFileInfo[] = [];
    const folders: string[] = [];
    for (const resp of readMultistatus(xml, { ...ctx, method: 'PROPFIND' })) {
      const prop = readProp(resp);
      if (!prop) continue;
      const rel = this.hrefToRel(readHref(resp));
      if (rel === null || rel === '' || rel === requestRel) continue; // Skip entries outside the base or the collection itself
      if (readIsCollection(prop)) {
        folders.push(rel);
        continue;
      }
      const { etag, size, lastModified } = readDavProps(prop);
      // A plain WebDAV server offers neither a checksum nor a file id: readOwncloudProps is not
      // called at all, rather than called and discarded.
      files.push({ path: rel, fileId: null, checksum: null, etag, size, lastModified });
    }
    return { files, folders };
  }

  private hrefToRel(href: string): string | null {
    return hrefToRelative(this.baseUrl, this.remoteBase, href);
  }
}
