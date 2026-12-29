import { RequestUrlParam, RequestUrlResponse } from 'obsidian';
import { parseServerUrl } from './serverUrl';
import {
  NextcloudFeatures,
  RemoteFileInfo,
  RemoteDirInfo,
  SyncChanges,
  FileVersion,
  NetworkError,
  SyncTokenExpiredError,
  FeatureUnsupportedError,
  FileLockedError,
  MaintenanceModeError,
  PreconditionFailedError,
  RemoteRootMissingError,
  RemoteDirCreateError,
  ServerLockedError,
  AppPasswordReader,
} from '../types';
import { IWebDAVClient } from './IWebDAVClient';
import { DavSyncSettings } from '../types';
import { toRemotePath, hrefToRelative, encodeServerUrl, prepareMissingParentRetry, isTransportFailure } from './remotePath';
import { sha256 } from '../util/hash';
import { PARSE_YIELD_EVERY } from '../util/limits';
import { NO_CACHE_HEADERS } from './noCacheHeaders';
import { WebDavClientBase } from './WebDavClientBase';
import {
  readMultistatus, readSyncToken, readHref, readProp, readStatusText,
  readIsCollection, readDavProps, readOwncloudProps, readNextcloudProps, readLockDiscoveryOwner,
  readPropPatchOutcome, MultistatusUnreadableError, NC_NS,
} from './dav/propfind';
import { isValidCreationMs, creationSeconds } from '../util/creationTime';
import { withRetry } from '../util/retry';

const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8" ?>
<d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">
  <d:prop>
    <d:getetag/>
    <d:getcontentlength/>
    <d:getlastmodified/>
    <d:resourcetype/>
    <d:sync-token/>
    <oc:checksums/>
    <oc:fileid/>
    <nc:creation_time/>
  </d:prop>
</d:propfind>`;

// Depth:0 PROPFIND for D:lockdiscovery only, sent once after a 423.
const LOCKDISCOVERY_BODY = `<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:lockdiscovery/></D:prop></D:propfind>`;

const REPORT_BODY = (syncToken: string) => `<?xml version="1.0" encoding="utf-8" ?>
<d:sync-collection xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">
  <d:sync-token>${syncToken}</d:sync-token>
  <d:sync-level>infinite</d:sync-level>
  <d:prop>
    <d:getetag/>
    <d:getcontentlength/>
    <d:getlastmodified/>
    <d:resourcetype/>
    <oc:checksums/>
    <oc:fileid/>
    <nc:creation_time/>
  </d:prop>
</d:sync-collection>`;

// OCS answered nothing: the capability set used when OCS is not asked at all or does not answer.
const NO_CAPABILITIES = { ocsAnswered: false, version: '', hasChecksums: false, hasFilesLocking: false, hasBulkUpload: false };

// Reads a probe body as a JSON object; anything else is "no evidence", never an exception (docs/spec.md §3).
function readJsonObject(res: RequestUrlResponse): Record<string, unknown> | null {
  try {
    const v: unknown = res.json;
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
    return v as Record<string, unknown>;
  } catch {
    // The body is not JSON: treat it as no evidence rather than failing the connection.
    return null;
  }
}

export class NextcloudClient extends WebDavClientBase implements IWebDAVClient {
  private features: NextcloudFeatures | null = null;

  constructor(
    settings: DavSyncSettings,
    readAppPassword: AppPasswordReader,
    // Remote base folder (usually the Vault name); '' = directly under the files root.
    remoteBase: string = '',
    private readonly diag?: (msg: string) => void,
  ) {
    super(settings, readAppPassword, remoteBase);
  }

  protected get baseUrl(): string {
    // encodeServerUrl: the configured Server URL may end in a subfolder containing a space or
    // non-ASCII characters, and it is the base of every request URL (see remotePath.ts).
    return encodeServerUrl(this.settings.serverUrl.replace(/\/$/, ''));
  }

  // Derived by stripping /remote.php/... or /public.php/... and everything after it from the WebDAV endpoint URL (docs/spec.md §3).
  private serverBaseUrl(): string {
    return encodeServerUrl(parseServerUrl(this.settings.serverUrl).rootUrl.replace(/\/$/, ''));
  }

  // Base URL for the account-only DAV namespaces (versions, uploads). A public link share has no account behind its
  // credentials, so building this URL is refused before any request leaves (docs/spec.md §3).
  private davBase(namespace: 'versions' | 'uploads'): string {
    if (parseServerUrl(this.settings.serverUrl).isPublicShare) {
      throw new FeatureUnsupportedError(namespace === 'versions' ? 'versions' : 'chunked-upload');
    }
    return `${this.serverBaseUrl()}/remote.php/dav/${namespace}/${encodeURIComponent(this.settings.username)}`;
  }

  // Read-only requests (PROPFIND/GET) retry up to 2x: req() rejects only when no HTTP response arrived, so every rejection here is
  // transient. Logs one debug line per retry. Writes and the REPORT-based sync-token/getChanges calls stay on plain req() (docs/spec.md §5.6a).
  protected reqReadonly(params: RequestUrlParam): Promise<RequestUrlResponse> {
    return withRetry(() => this.req(params), 2, 1000, (err) => {
      this.diag?.(`reqReadonly retry: ${params.method ?? 'GET'} ${params.url} (${err instanceof Error ? err.message : String(err)})`);
      return true;
    });
  }

  async connect(): Promise<NextcloudFeatures> {
    const { rootUrl, isPublicShare } = parseServerUrl(this.settings.serverUrl);
    const status = await this.probeStatus(rootUrl);
    // A public link share authenticates with the share token; sending that to OCS counts as a failed login for the server's
    // brute-force protection, which then blocks the source IP with 429. So no OCS request is sent for a public share (docs/spec.md §3).
    const cap = isPublicShare ? NO_CAPABILITIES : await this.probeCapabilities(rootUrl);
    const syncToken = await this.getSyncToken();

    // Detection comes from what the probes ANSWERED. Capabilities is the primary witness (every flag derives from it);
    // the /status.php versionstring is the second, so a genuine Nextcloud with OCS closed off (401/403) or a public share
    // is not misfiled as plain WebDAV. The product name field is deliberately not read: it can be customised or absent.
    // Neither answering means WebDAVFactory should use StandardWebDAVClient.
    const isNextcloud = cap.ocsAnswered || status.versionString !== null;

    this.features = {
      isNextcloud,
      version: cap.version || status.versionString || '',
      hasChecksums: cap.hasChecksums,
      hasFilesLocking: cap.hasFilesLocking,
      hasBulkUpload: cap.hasBulkUpload,
      hasAccountDav: isNextcloud && !isPublicShare,
      syncToken,
    };
    return this.features;
  }

  /** GET <root>/status.php without credentials. Throws MaintenanceModeError when the server says so; otherwise returns the versionstring witness (null = no witness). */
  private async probeStatus(rootUrl: string): Promise<{ versionString: string | null }> {
    const res = await this.reqReadonly({ url: rootUrl + '/status.php', method: 'GET', headers: { ...NO_CACHE_HEADERS }, throw: false });
    if (res.status !== 200) return { versionString: null };
    const body = readJsonObject(res);
    if (body?.maintenance === true) {
      throw new MaintenanceModeError();
    }
    return { versionString: typeof body?.versionstring === 'string' ? body.versionstring : null };
  }

  /** GET <root>/ocs/v1.php/cloud/capabilities with credentials. Every capability flag derives from this answer. */
  private async probeCapabilities(rootUrl: string): Promise<{
    ocsAnswered: boolean;
    version: string;
    hasChecksums: boolean;
    hasFilesLocking: boolean;
    hasBulkUpload: boolean;
  }> {
    const res = await this.reqReadonly({
      url: rootUrl + '/ocs/v1.php/cloud/capabilities?format=json',
      method: 'GET',
      headers: { Authorization: this.authHeader, 'OCS-APIRequest': 'true', ...NO_CACHE_HEADERS },
      throw: false,
    });
    if (res.status !== 200) return NO_CAPABILITIES;
    const ocs = readJsonObject(res)?.ocs;
    const data = typeof ocs === 'object' && ocs !== null ? (ocs as Record<string, unknown>).data as Record<string, unknown> | undefined : undefined;
    const versionString = (data?.version as Record<string, unknown> | undefined)?.string;
    const caps = data?.capabilities as Record<string, unknown> | undefined;
    const checksums = caps?.checksums as Record<string, unknown> | undefined;
    // When the files_lock app is enabled, capabilities.files.locking contains a version string.
    const files = caps?.files as Record<string, unknown> | undefined;
    // capabilities.dav.bulkupload (a version string) when supported; absent => per-file PUT.
    const dav = caps?.dav as Record<string, unknown> | undefined;
    return {
      ocsAnswered: data != null,
      version: typeof versionString === 'string' ? versionString : '',
      hasChecksums: Array.isArray(checksums?.supportedTypes) && (checksums.supportedTypes as string[]).length > 0,
      hasFilesLocking: files?.locking != null && files.locking !== false,
      hasBulkUpload: dav?.bulkupload != null && dav.bulkupload !== false,
    };
  }

  private propfind(rel: string, depth: '0' | 'infinity'): Promise<RequestUrlResponse> {
    return this.reqReadonly({
      url: this.remoteUrl(rel),
      method: 'PROPFIND',
      headers: {
        Authorization: this.authHeader,
        Depth: depth,
        'Content-Type': 'application/xml; charset=utf-8',
        ...NO_CACHE_HEADERS,
      },
      body: PROPFIND_BODY,
      throw: false,
    });
  }

  async getFiles(path: string): Promise<RemoteFileInfo[]> {
    const res = await this.propfind(path, 'infinity');
    // A 404 on the vault folder itself is NOT an empty listing (issue #50, docs/spec.md §5.2): an empty listing drives absence-based
    // deletion, a missing folder drives a re-seed. Subpaths keep the empty meaning.
    if (res.status === 404) {
      if (path === '') throw new RemoteRootMissingError();
      return [];
    }
    if (res.status !== 207) throw new NetworkError(res.status, res.text, 'PROPFIND');
    return await this.parsePropfindResponse(res.text, { op: 'getFiles', path, status: res.status, method: 'PROPFIND' });
  }

  // Depth:0 state of ONE file (docs/spec.md §5.7), parsed by the SAME parsePropfindResponse as the full scan so processRemoteFile
  // can be reused. A collection yields no entry, hence null. Unlike getFiles, a non-207 other than 404 THROWS: reading an
  // ambiguous failure as "absent" would send the caller down the create path and blind-overwrite the file.
  async statFile(remotePath: string): Promise<RemoteFileInfo | null> {
    const res = await this.propfind(remotePath, '0');
    if (res.status === 404) return null; // no such file (or its parent folder does not exist)
    if (res.status !== 207) throw new NetworkError(res.status, res.text, 'PROPFIND');
    const entries = await this.parsePropfindResponse(res.text, { op: 'statFile', path: remotePath, status: res.status, method: 'PROPFIND' });
    return entries[0] ?? null;
  }

  async getRootEtag(): Promise<string | null> {
    // One Depth:0 PROPFIND on the vault root (docs/spec.md §8a.5): Nextcloud propagates descendant changes to the root ETag.
    // Never throws; any non-207, unreadable body or other error yields null so the caller full-scans.
    try {
      const res = await this.propfind('', '0');
      if (res.status !== 207) return null;
      const responses = readMultistatus(res.text, { op: 'getRootEtag', path: '', status: res.status, method: 'PROPFIND' });
      const etag = readProp(responses[0])
        ?.getElementsByTagNameNS('DAV:', 'getetag')[0]?.textContent?.replace(/"/g, '') ?? null;
      return etag && etag.length > 0 ? etag : null;
    } catch {
      return null;
    }
  }

  async getDirectories(path: string): Promise<RemoteDirInfo[]> {
    const res = await this.propfind(path, 'infinity');
    if (res.status === 404) return [];
    if (res.status !== 207) throw new NetworkError(res.status, res.text, 'PROPFIND');
    return await this.parsePropfindDirectories(res.text, { op: 'getDirectories', path, status: res.status, method: 'PROPFIND' });
  }

  async isRemoteDirEmpty(path: string): Promise<boolean> {
    // Depth:1 lists the collection plus its children; "empty" (rmdir semantics) iff the only response is the collection itself.
    // Conservative on any ambiguity, including an unreadable body, so a recursive DELETE never targets a dir that might hold data.
    const res = await this.reqReadonly({
      url: this.remoteUrl(path),
      method: 'PROPFIND',
      headers: { Authorization: this.authHeader, Depth: '1', 'Content-Type': 'application/xml; charset=utf-8', ...NO_CACHE_HEADERS },
      body: PROPFIND_BODY,
      throw: false,
    });
    if (res.status !== 207) return false;
    let responses: Element[];
    try {
      responses = readMultistatus(res.text, { op: 'isRemoteDirEmpty', path, status: res.status, method: 'PROPFIND' });
    } catch {
      return false;
    }
    let children = 0;
    for (const resp of responses) {
      const href = readHref(resp);
      const rel = hrefToRelative(this.baseUrl, this.remoteBase, href);
      // rel === '' is the collection itself (or the base); any other entry is a child.
      if (rel !== null && rel !== '' && rel !== path) children++;
    }
    return children === 0;
  }

  // Fails if any level could not be created: watch mode tracks the folder right after this returns, and a tracked folder
  // the server lacks drives delete propagation (issue #46).
  async getChanges(syncToken: string): Promise<SyncChanges> {
    // Run the sync-collection REPORT scoped to the base folder (the Vault folder) only.
    const res = await this.req({
      url: this.remoteUrl(''),
      method: 'REPORT',
      headers: {
        Authorization: this.authHeader,
        'Content-Type': 'application/xml; charset=utf-8',
        ...NO_CACHE_HEADERS,
      },
      body: REPORT_BODY(syncToken),
      throw: false,
    });
    if (res.status === 410) throw new SyncTokenExpiredError();
    if (res.status !== 207) throw new NetworkError(res.status, res.text, 'REPORT');
    return await this.parseSyncChanges(res.text, { op: 'getChanges', path: '', status: res.status, method: 'REPORT' });
  }

  // A PUT or DELETE just came back 423. Always throws: ServerLockedError naming the lock owner, or the plain NetworkError.
  // The owner lookup is best-effort and must never replace or hide the original 423 (docs/spec.md §6.5a).
  private async errorFor423(path: string, method: 'PUT' | 'DELETE', originalText: string): Promise<never> {
    try {
      const res = await this.reqReadonly({
        url: this.remoteUrl(path),
        method: 'PROPFIND',
        headers: { Authorization: this.authHeader, Depth: '0', 'Content-Type': 'application/xml; charset=utf-8', ...NO_CACHE_HEADERS },
        body: LOCKDISCOVERY_BODY,
        throw: false,
      });
      if (res.status === 207) {
        const owner = readLockDiscoveryOwner(res.text);
        if (owner) throw new ServerLockedError(path, method, owner);
      }
    } catch (err) {
      if (err instanceof ServerLockedError) throw err;
      // The lookup itself failed (transport error, unreadable body) — fall through to the plain
      // NetworkError below rather than let this failure mask the original 423.
    }
    throw new NetworkError(423, originalText, method);
  }

  async uploadFile(
    remotePath: string, data: ArrayBuffer, mtime?: number,
    opts?: { precomputedSha256?: string; ifMatchEtag?: string | null; ctime?: number },
  ): Promise<void> {
    // PUT first and MKCOL the parents only on a missing parent, then retry once: drops the per-upload directory probe on the common path.
    const checksum = `SHA256:${opts?.precomputedSha256 ?? await sha256(data)}`;
    const headers: Record<string, string> = {
      Authorization: this.authHeader,
      'OC-Checksum': checksum,
      ...NO_CACHE_HEADERS,
    };
    this.applyUploadMetadata(headers, { ifMatchEtag: opts?.ifMatchEtag, mtime, ctime: opts?.ctime });

    let res = await this.req({ url: this.remoteUrl(remotePath), method: 'PUT', headers, body: data, throw: false });
    // Missing parent: create the ancestors, then retry the PUT once. Standard WebDAV answers 409, Nextcloud 404; handle both.
    let dirError: RemoteDirCreateError | null = null;
    if (res.status === 409 || res.status === 404) {
      dirError = await prepareMissingParentRetry(this.dirContext, toRemotePath(this.remoteBase, remotePath), this.createdDirs);
      if (isTransportFailure(dirError)) throw dirError;
      res = await this.req({ url: this.remoteUrl(remotePath), method: 'PUT', headers, body: data, throw: false });
    }
    if (res.status === 412) throw new PreconditionFailedError(remotePath); // remote changed (If-Match)
    if (res.status === 423) {
      // A server-side lock explains the failure on its own; dirError (from a MISSING-parent retry, an unrelated cause)
      // never applies here. errorFor423 always throws.
      await this.errorFor423(remotePath, 'PUT', res.text);
    }
    // A parent we could not create explains the failure better than the PUT's own status, so it wins, but only after the retry had its chance.
    if (res.status < 200 || res.status >= 300) throw dirError ?? new NetworkError(res.status, res.text, 'PUT');
  }

  async recalcChecksum(remotePath: string): Promise<string | null> {
    // Nextcloud's ChecksumUpdatePlugin computes the hash server-side for an existing file
    // (no download) and persists it, returning it in the OC-Checksum response header.
    const res = await this.req({
      url: this.remoteUrl(remotePath),
      method: 'PATCH',
      headers: { Authorization: this.authHeader, 'X-Recalculate-Hash': 'sha256', ...NO_CACHE_HEADERS },
      throw: false,
    });
    if (res.status !== 204 && res.status !== 200) return null;
    const header = res.headers['oc-checksum'] ?? res.headers['OC-Checksum'] ?? '';
    const m = header.match(/SHA256:([0-9a-fA-F]+)/i);
    return m ? m[1].toLowerCase() : null;
  }

  async deleteFile(path: string, _expectedRemoteId: string): Promise<void> {
    const res = await this.req({
      url: this.remoteUrl(path), method: 'DELETE', headers: { Authorization: this.authHeader, ...NO_CACHE_HEADERS }, throw: false,
    });
    // Blind delete: a 404 means already gone, the desired end state; no pre-deletion existence probe is needed.
    if (res.status === 404) return;
    // A server-side lock explains the failure on its own; errorFor423 always throws.
    if (res.status === 423) await this.errorFor423(path, 'DELETE', res.text);
    if (res.status < 200 || res.status >= 300) throw new NetworkError(res.status, res.text, 'DELETE');
  }

  async listVersions(fileId: string): Promise<FileVersion[]> {
    if (!fileId) throw new FeatureUnsupportedError('versions');
    const collectionUrl = `${this.davBase('versions')}/versions/${encodeURIComponent(fileId)}`;
    const res = await this.reqReadonly({
      url: collectionUrl,
      method: 'PROPFIND',
      headers: {
        Authorization: this.authHeader,
        Depth: '1',
        'Content-Type': 'application/xml; charset=utf-8',
        ...NO_CACHE_HEADERS,
      },
      body: `<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getlastmodified/><d:getcontentlength/></d:prop></d:propfind>`,
      throw: false,
    });
    if (res.status === 404) return [];
    if (res.status !== 207) throw new NetworkError(res.status, res.text, 'PROPFIND');
    return this.parseVersions(res.text, fileId);
  }

  async getVersionContent(version: FileVersion, fileId: string): Promise<ArrayBuffer> {
    if (!fileId) throw new FeatureUnsupportedError('versions');
    const res = await this.reqReadonly({
      url: this.versionUrl(version, fileId),
      method: 'GET',
      headers: { Authorization: this.authHeader, ...NO_CACHE_HEADERS },
      throw: false,
    });
    if (res.status !== 200) throw new NetworkError(res.status, '', 'GET');
    return res.arrayBuffer;
  }

  async restoreVersion(version: FileVersion, fileId: string): Promise<void> {
    if (!fileId) throw new FeatureUnsupportedError('versions');
    const destination = `${this.davBase('versions')}/restore/target`;
    const res = await this.req({
      url: this.versionUrl(version, fileId),
      method: 'MOVE',
      headers: { Authorization: this.authHeader, Destination: destination, ...NO_CACHE_HEADERS },
      throw: false,
    });
    if (res.status < 200 || res.status >= 300) throw new NetworkError(res.status, res.text, 'MOVE');
  }

  private versionUrl(version: FileVersion, fileId: string): string {
    return `${this.davBase('versions')}/versions/${encodeURIComponent(fileId)}/${encodeURIComponent(version.versionId)}`;
  }

  private parseVersions(xml: string, fileId: string): FileVersion[] {
    const versions: FileVersion[] = [];
    const parser = new DOMParser();
    const doc = parser.parseFromString(xml, 'text/xml');
    const responses = doc.getElementsByTagNameNS('DAV:', 'response');
    for (let i = 0; i < responses.length; i++) {
      const resp = responses[i];
      const href = resp.getElementsByTagNameNS('DAV:', 'href')[0]?.textContent ?? '';
      // Skip a trailing slash (the collection itself).
      if (href.endsWith('/')) continue;
      const segments = decodeURIComponent(href).split('/').filter(Boolean);
      const versionId = segments[segments.length - 1] ?? '';
      // Exclude the collection itself (the fileId folder) and restore.
      if (!versionId || versionId === fileId) continue;
      const prop = resp.getElementsByTagNameNS('DAV:', 'prop')[0];
      const lastModifiedStr = prop?.getElementsByTagNameNS('DAV:', 'getlastmodified')[0]?.textContent ?? '';
      const lastModified = lastModifiedStr ? new Date(lastModifiedStr).getTime() : 0;
      const size = parseInt(prop?.getElementsByTagNameNS('DAV:', 'getcontentlength')[0]?.textContent ?? '0', 10);
      versions.push({ versionId, href, lastModified, size });
    }
    // Newest first (descending by lastModified).
    versions.sort((a, b) => b.lastModified - a.lastModified);
    return versions;
  }


  async uploadChunked(
    remotePath: string, data: ArrayBuffer, chunkSizeBytes: number,
    opts?: { precomputedSha256?: string; ifMatchEtag?: string | null; mtime?: number; ctime?: number },
  ): Promise<void> {
    const uploadId = `obsidian-${this.settings.deviceId.slice(-8)}-${Date.now()}`;
    const sessionUrl = `${this.davBase('uploads')}/${uploadId}`;
    const finalUrl = this.remoteUrl(remotePath);
    const total = data.byteLength;

    // Compute the SHA-256 once here; reuse it for both the OC-Checksum header and
    // post-assembly verification so the full buffer is never hashed more than once.
    const sum = await sha256(data);

    try {
      await this.putChunks(sessionUrl, data, chunkSizeBytes);
      await this.assembleChunks(sessionUrl, remotePath, finalUrl, total, sum, opts);

      // Verify the checksum after assembly (FR-012), passing the precomputed hash to avoid hashing the buffer twice.
      await this.verifyRemoteChecksum(remotePath, data, sum);
    } catch (err) {
      // On abort, discard the session so no incomplete file is left at the final path (FR-011).
      await this.req({ url: sessionUrl, method: 'DELETE', headers: { Authorization: this.authHeader, ...NO_CACHE_HEADERS }, throw: false }).catch(() => undefined);
      throw err;
    }
  }

  // Opens the upload session and sends the chunks in order.
  private async putChunks(sessionUrl: string, data: ArrayBuffer, chunkSizeBytes: number): Promise<void> {
    const mk = await this.req({ url: sessionUrl, method: 'MKCOL', headers: { Authorization: this.authHeader, ...NO_CACHE_HEADERS }, throw: false });
    if (mk.status < 200 || mk.status >= 300) throw new NetworkError(mk.status, mk.text, 'MKCOL');

    // PUT each chunk named by its start byte offset (15-digit zero-padded) so lexical order = assembly order.
    const total = data.byteLength;
    for (let offset = 0; offset < total; offset += chunkSizeBytes) {
      const end = Math.min(offset + chunkSizeBytes, total);
      const chunk = data.slice(offset, end);
      const chunkName = String(offset).padStart(15, '0');
      const put = await this.req({
        url: `${sessionUrl}/${chunkName}`,
        method: 'PUT',
        headers: { Authorization: this.authHeader, ...NO_CACHE_HEADERS },
        body: chunk,
        throw: false,
      });
      if (put.status < 200 || put.status >= 300) throw new NetworkError(put.status, put.text, 'PUT');
    }
  }

  // Assembles the session into the final file and completes the times the server did not acknowledge.
  private async assembleChunks(
    sessionUrl: string, remotePath: string, finalUrl: string, total: number, sum: string,
    opts?: { ifMatchEtag?: string | null; mtime?: number; ctime?: number },
  ): Promise<void> {
    // Ensure the final file's parent exists, then assemble by MOVE-ing .file. Drop stale "already created" entries first so a folder
    // another device deleted is re-created. The failure is kept but not acted on yet: the MOVE fails for many reasons unrelated to the parent.
    const dirError = await prepareMissingParentRetry(this.dirContext, toRemotePath(this.remoteBase, remotePath), this.createdDirs);
    const moveHeaders: Record<string, string> = {
      Authorization: this.authHeader,
      Destination: finalUrl,
      'OC-Total-Length': String(total),
      // Persist the SHA-256 on the assembled file (same rationale as uploadFile).
      'OC-Checksum': `SHA256:${sum}`,
      ...NO_CACHE_HEADERS,
    };
    // Same rules as uploadFile: the MOVE carries If-Match and the times; times the server does not acknowledge are set afterwards.
    const { sentMtime, sentCtime } = this.applyUploadMetadata(moveHeaders, opts);
    const move = await this.req({
      url: `${sessionUrl}/.file`,
      method: 'MOVE',
      headers: moveHeaders,
      throw: false,
    });
    if (move.status === 412) throw new PreconditionFailedError(remotePath); // remote changed (If-Match)
    // The assembling MOVE has no retry (the upload session is single-use), so when the server says the parent is missing, the level
    // we could not create IS the explanation, instead of "HTTP 404 (MOVE)". Any other failure is reported as itself.
    const parentMissing = move.status === 404 || move.status === 409;
    if (move.status < 200 || move.status >= 300) {
      throw (parentMissing && dirError) ? dirError : new NetworkError(move.status, move.text, 'MOVE');
    }

    await this.completeAssembledTimes(remotePath, move.headers, sentMtime, sentCtime);
  }

  // Adds the If-Match and time headers shared by the direct PUT and the assembling MOVE; returns the times sent, in seconds.
  private applyUploadMetadata(
    headers: Record<string, string>, opts?: { ifMatchEtag?: string | null; mtime?: number; ctime?: number },
  ): { sentMtime: number | null; sentCtime: number | null } {
    // If-Match optimistic concurrency: a remote changed since this etag returns 412, mapped to PreconditionFailedError.
    if (opts?.ifMatchEtag) headers['If-Match'] = `"${opts.ifMatchEtag.replace(/^"|"$/g, '')}"`;
    // X-OC-MTime (Unix seconds) tells Nextcloud to preserve the local file's modification time.
    const sentMtime = opts?.mtime ? Math.floor(opts.mtime / 1000) : null;
    // X-OC-CTime (Unix seconds) sets the creation time (docs/spec.md §9.7); an invalid value is not sent.
    const sentCtime = opts?.ctime !== undefined && isValidCreationMs(opts.ctime) ? creationSeconds(opts.ctime) : null;
    if (sentMtime !== null) headers['X-OC-MTime'] = String(sentMtime);
    if (sentCtime !== null) headers['X-OC-CTime'] = String(sentCtime);
    return { sentMtime, sentCtime };
  }

  // PROPPATCH for the attributes the assembling MOVE did not acknowledge with `accepted`; only attributes that were sent are
  // completed. Best-effort: a failure is logged and never fails the upload.
  private async completeAssembledTimes(
    remotePath: string, headers: Record<string, string> | undefined, mtimeSec: number | null, ctimeSec: number | null,
  ): Promise<void> {
    const accepted = (name: string): boolean => {
      const key = Object.keys(headers ?? {}).find((k) => k.toLowerCase() === name);
      return key !== undefined && (headers?.[key] ?? '').trim().toLowerCase() === 'accepted';
    };
    const props: string[] = [];
    if (mtimeSec !== null && !accepted('x-oc-mtime')) props.push(`<d:lastmodified>${mtimeSec}</d:lastmodified>`);
    if (ctimeSec !== null && !accepted('x-oc-ctime')) props.push(`<nc:creation_time>${ctimeSec}</nc:creation_time>`);
    if (props.length === 0) return;
    try {
      const res = await this.proppatch(remotePath, props.join(''));
      if (res.status !== 207) console.warn(`PROPPATCH after chunked upload failed: HTTP ${res.status} ${remotePath}`);
    } catch (err) {
      console.warn(`PROPPATCH after chunked upload failed: ${remotePath}`, err);
    }
  }

  private proppatch(remotePath: string, propXml: string): Promise<RequestUrlResponse> {
    return this.req({
      url: this.remoteUrl(remotePath),
      method: 'PROPPATCH',
      headers: { Authorization: this.authHeader, 'Content-Type': 'application/xml; charset=utf-8', ...NO_CACHE_HEADERS },
      body: `<?xml version="1.0" encoding="utf-8" ?>\n<d:propertyupdate xmlns:d="DAV:" xmlns:nc="${NC_NS}">\n  <d:set><d:prop>${propXml}</d:prop></d:set>\n</d:propertyupdate>`,
      throw: false,
    });
  }

  async setCreationTime(remotePath: string, seconds: number): Promise<'applied' | 'rejected'> {
    const res = await this.proppatch(remotePath, `<nc:creation_time>${seconds}</nc:creation_time>`);
    if (res.status === 207) {
      try {
        return readPropPatchOutcome(res.text, NC_NS, 'creation_time');
      } catch (err) {
        if (err instanceof MultistatusUnreadableError) throw new NetworkError(207, res.text, 'PROPPATCH');
        throw err;
      }
    }
    if ([400, 403, 405, 409, 415, 422, 501].includes(res.status)) return 'rejected';
    throw new NetworkError(res.status, res.text, 'PROPPATCH');
  }

  // Fetches the remote checksum after upload and compares it with the local SHA-256; skipped if unavailable.
  // A precomputed hash avoids rehashing the same buffer (uploadChunked).
  private async verifyRemoteChecksum(remotePath: string, data: ArrayBuffer, precomputed?: string): Promise<void> {
    const res = await this.reqReadonly({
      url: this.remoteUrl(remotePath),
      method: 'PROPFIND',
      headers: { Authorization: this.authHeader, Depth: '0', 'Content-Type': 'application/xml; charset=utf-8', ...NO_CACHE_HEADERS },
      body: `<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop><oc:checksums/></d:prop></d:propfind>`,
      throw: false,
    });
    if (res.status !== 207) return;
    const m = res.text.match(/SHA256:([0-9a-fA-F]+)/i);
    if (!m) return;
    const remoteHash = m[1].toLowerCase();
    const localHash = precomputed ?? await sha256(data);
    if (remoteHash !== localHash) {
      throw new NetworkError(0, `Checksum mismatch after chunked upload: ${remotePath}`);
    }
  }


  async lockFile(remotePath: string): Promise<string> {
    const res = await this.req({
      url: this.remoteUrl(remotePath),
      method: 'LOCK',
      headers: { Authorization: this.authHeader, 'X-User-Lock': '1', ...NO_CACHE_HEADERS },
      throw: false,
    });
    if (res.status === 423) throw new FileLockedError(remotePath);
    if (res.status < 200 || res.status >= 300) throw new NetworkError(res.status, res.text, 'LOCK');
    // Nextcloud's files_lock app returns the token in the XML body (<nc:lock-token>files_lock/…),
    // NOT in a Lock-Token response header. Parse the body first; fall back to headers for
    // RFC-4918 servers that do use the header. Without this the token is '' and UNLOCK cannot
    // release the lock (it would leak until the next sync's recovery).
    let token: string;
    try {
      const doc = new DOMParser().parseFromString(res.text, 'text/xml');
      token = doc.getElementsByTagNameNS('http://nextcloud.org/ns', 'lock-token')[0]?.textContent?.trim() ?? '';
    } catch {
      token = '';
    }
    if (!token) token = res.headers['lock-token'] ?? res.headers['oc-lock-token'] ?? '';
    return token;
  }

  async unlockFile(remotePath: string, token: string): Promise<void> {
    try {
      await this.req({
        url: this.remoteUrl(remotePath),
        method: 'UNLOCK',
        headers: { Authorization: this.authHeader, 'Lock-Token': token, 'X-User-Lock': '1', ...NO_CACHE_HEADERS },
        throw: false,
      });
    } catch {
      // Best-effort. A leftover lock is recovered on the next sync (FR-016).
    }
  }

  private async parsePropfindResponse(
    xml: string, ctx: { op: string; path: string; status: number; method: 'PROPFIND' | 'REPORT' },
  ): Promise<RemoteFileInfo[]> {
    const results: RemoteFileInfo[] = [];
    const responses = readMultistatus(xml, ctx);
    for (let i = 0; i < responses.length; i++) {
      // Yield periodically so parsing a large Depth:infinity listing does not freeze the UI or trigger an Android ANR (FR-027).
      if (i > 0 && i % PARSE_YIELD_EVERY === 0) await new Promise((r) => window.setTimeout(r, 0));
      const resp = responses[i];
      const prop = readProp(resp);
      if (!prop) continue;
      if (readIsCollection(prop)) continue; // files only; parsePropfindDirectories keeps the inverse

      const path = hrefToRelative(this.baseUrl, this.remoteBase, readHref(resp));
      if (path === null || path === '') continue; // Skip entries outside the base folder or the folder itself
      const { etag, size, lastModified } = readDavProps(prop);
      const { checksum, fileId } = readOwncloudProps(prop);
      const { creationTime } = readNextcloudProps(prop);
      results.push({ path, fileId, checksum, etag, size, lastModified, creationTime });
    }
    return results;
  }

  private async parsePropfindDirectories(
    xml: string, ctx: { op: string; path: string; status: number; method: 'PROPFIND' | 'REPORT' },
  ): Promise<RemoteDirInfo[]> {
    const results: RemoteDirInfo[] = [];
    const responses = readMultistatus(xml, ctx);
    for (let i = 0; i < responses.length; i++) {
      if (i > 0 && i % PARSE_YIELD_EVERY === 0) await new Promise((r) => window.setTimeout(r, 0));
      const resp = responses[i];
      const prop = readProp(resp);
      if (!prop) continue;
      if (!readIsCollection(prop)) continue; // mirror of parsePropfindResponse: here we KEEP only collections.

      const path = hrefToRelative(this.baseUrl, this.remoteBase, readHref(resp));
      if (path === null || path === '') continue; // outside the base folder, or the base folder itself
      const { etag, lastModified } = readDavProps(prop);
      const { fileId } = readOwncloudProps(prop);
      results.push({ path, fileId, etag, lastModified });
    }
    return results;
  }

  private async parseSyncChanges(
    xml: string, ctx: { op: string; path: string; status: number; method: 'PROPFIND' | 'REPORT' },
  ): Promise<SyncChanges> {
    const modified: RemoteFileInfo[] = [];
    const deleted: string[] = [];
    // Validate FIRST: an unreadable body must never resolve to "no changes, empty token", which reads as "in sync" and stalls the vault.
    const responses = readMultistatus(xml, ctx);
    const newSyncToken = readSyncToken(xml);

    for (let i = 0; i < responses.length; i++) {
      // Yield periodically (anti-ANR) — see parsePropfindResponse.
      if (i > 0 && i % PARSE_YIELD_EVERY === 0) await new Promise((r) => window.setTimeout(r, 0));
      const resp = responses[i];
      const path = hrefToRelative(this.baseUrl, this.remoteBase, readHref(resp));
      if (path === null || path === '') continue; // Skip entries outside the base folder or the folder itself
      if (readStatusText(resp)?.includes('404')) {
        deleted.push(path);
        continue;
      }
      const prop = readProp(resp);
      if (!prop) continue;
      const { etag, size, lastModified } = readDavProps(prop);
      const { checksum, fileId } = readOwncloudProps(prop);
      const { creationTime } = readNextcloudProps(prop);
      modified.push({ path, fileId, checksum, etag, size, lastModified, creationTime });
    }
    return { modified, deleted, newSyncToken };
  }
}
