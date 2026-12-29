import { RequestUrlParam, RequestUrlResponse } from 'obsidian';
import { requestUrlWithTimeout } from './requestWithTimeout';
import { withRetry } from '../util/retry';
import {
  NetworkError,
  ConflictError,
  RemoteDirCreateError,
  VaultRootOutcome,
  AppPasswordReader,
  CredentialsNotFoundError,
  DavSyncSettings,
} from '../types';
import { RangeResponse } from './IWebDAVClient';
import { rangeRequestHeaders, toRangeResponse } from './rangeRequest';
import { toRemotePath, encodeRemoteUrl, ensureRemoteDir, mkcolStrict, prepareMissingParentRetry, isTransportFailure } from './remotePath';
import { RemoteDirCache } from './RemoteDirCache';
import { assertVaultPath } from '../util/externalPath';
import { NO_CACHE_HEADERS } from './noCacheHeaders';

// Requests and operations that are the same on every WebDAV server.
export abstract class WebDavClientBase {
  protected readonly createdDirs = new RemoteDirCache();

  protected constructor(
    protected readonly settings: DavSyncSettings,
    private readonly readAppPassword: AppPasswordReader,
    // Remote base folder (usually the Vault name); '' = directly under the files root.
    protected readonly remoteBase: string,
  ) {}

  protected abstract get baseUrl(): string;

  protected remoteUrl(rel: string): string {
    return encodeRemoteUrl(this.baseUrl, toRemotePath(this.remoteBase, rel));
  }

  protected get authHeader(): string {
    const password = this.readAppPassword();
    // Read on every request so a changed secret applies without a restart (docs/spec.md §15.2).
    if (!password) throw new CredentialsNotFoundError();
    const credentials = `${this.settings.username}:${password}`;
    const bytes = new TextEncoder().encode(credentials);
    let binary = '';
    for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
    return `Basic ${btoa(binary)}`;
  }

  // ms; 0 = unbounded. Read live so a settings change applies on the next request.
  protected get timeoutMs(): number {
    return (this.settings.networkTimeoutSeconds ?? 0) * 1000;
  }

  // What the MKCOL helpers in remotePath.ts need.
  protected get dirContext(): { baseUrl: string; authHeader: string; timeoutMs: number } {
    return { baseUrl: this.baseUrl, authHeader: this.authHeader, timeoutMs: this.timeoutMs };
  }

  protected req(params: RequestUrlParam): Promise<RequestUrlResponse> {
    return requestUrlWithTimeout(params, this.timeoutMs);
  }

  // Read-only requests retry up to 2x: req() rejects only when no HTTP response arrived, so every rejection here is transient by construction.
  protected reqReadonly(params: RequestUrlParam): Promise<RequestUrlResponse> {
    return withRetry(() => this.req(params), 2, 1000, () => true);
  }

  async createVaultRoot(): Promise<VaultRootOutcome> {
    // A client whose remote base IS the files root has no vault folder to create; answering 'exists'
    // keeps the caller on its no-destructive-action path rather than inventing a re-seed.
    if (!this.remoteBase) return 'exists';
    const ctx = this.dirContext;
    // Ancestors are best-effort (as in the first upload); only the vault folder is judged strictly, since its 201-vs-405 decides
    // whether the caller may reset tracking and re-seed. The swallow is explicit: a transient 423 on an ancestor must not stop mkcolStrict.
    await ensureRemoteDir(ctx, this.remoteBase, this.createdDirs).catch(() => undefined);
    const outcome = await mkcolStrict(ctx, this.remoteBase);
    // A 201 means the vault folder was absent, so every cached "already created" entry under it is stale; otherwise an EMPTY
    // directory (no write to fail and re-drive MKCOL) never reappears after the re-seed.
    if (outcome === 'created') this.createdDirs.clear();
    return outcome;
  }

  async createDirectory(path: string): Promise<void> {
    // ensureRemoteDir MKCOLs every segment of the path it is given EXCEPT the last (it assumes a
    // trailing file name), so append a dummy segment to have `path` itself (and its ancestors) created.
    await ensureRemoteDir(
      this.dirContext,
      toRemotePath(this.remoteBase, `${path}/_`),
      this.createdDirs,
    );
  }

  async deleteCollection(path: string): Promise<void> {
    const res = await this.req({
      url: this.remoteUrl(path), method: 'DELETE', headers: { Authorization: this.authHeader, ...NO_CACHE_HEADERS }, throw: false,
    });
    if (res.status === 404) return; // already gone — the desired end state.
    if (res.status < 200 || res.status >= 300) throw new NetworkError(res.status, res.text, 'DELETE');
  }

  async downloadFile(remotePath: string): Promise<ArrayBuffer> {
    const res = await this.reqReadonly({ url: this.remoteUrl(remotePath), method: 'GET', headers: { Authorization: this.authHeader, ...NO_CACHE_HEADERS }, throw: false });
    if (res.status !== 200) throw new NetworkError(res.status, '', 'GET');
    // Return the bytes directly (no shared field) so concurrent downloads cannot race each other.
    return res.arrayBuffer;
  }

  // One block of a ranged download (docs/spec.md §9.4b). An HTTP status never throws here: the caller (the support probe or the
  // ranged downloader) decides what a 200, 404, 412, 416 or 500 means. A rejection (no HTTP response) retries like any read-only GET.
  async getRange(remotePath: string, start: number, endInclusive: number, etag: string): Promise<RangeResponse> {
    const res = await this.reqReadonly({
      url: this.remoteUrl(remotePath),
      method: 'GET',
      headers: rangeRequestHeaders(this.authHeader, start, endInclusive, etag),
      throw: false,
    });
    return toRangeResponse(res);
  }

  async moveFile(oldPath: string, newPath: string): Promise<void> {
    // Both ends are checked before ensureRemoteDir, which would otherwise send MKCOL for a refused move.
    assertVaultPath(oldPath);
    assertVaultPath(newPath);
    // Ensure the destination parent exists before MOVE. This deliberately does NOT drop stale cache entries: if the folder went away
    // after we created it, the MKCOL is skipped, the MOVE 404s, and the recovery below puts it back.
    const ctx = this.dirContext;
    const target = toRemotePath(this.remoteBase, newPath);
    // A failure here is DISCARDED on purpose. This call is speculative — it runs before the MOVE has
    // said anything — so it cannot explain a MOVE that fails for some entirely unrelated reason. Only
    // the recovery below, which the server's own "missing parent" answer triggers, may do that.
    await ensureRemoteDir(ctx, target, this.createdDirs).catch((err) => {
      if (!(err instanceof RemoteDirCreateError)) throw err;
    });
    const move = () => this.req({
      url: this.remoteUrl(oldPath),
      method: 'MOVE',
      headers: { Authorization: this.authHeader, Destination: this.remoteUrl(newPath), Overwrite: 'F', ...NO_CACHE_HEADERS },
      throw: false,
    });
    let res = await move();
    let dirError: RemoteDirCreateError | null = null;
    // Same missing-parent recovery as uploadFile: a destination folder another device deleted leaves a stale "already created" entry
    // that makes the MKCOL above a no-op.
    if (res.status === 409 || res.status === 404) {
      dirError = await prepareMissingParentRetry(ctx, target, this.createdDirs);
      if (isTransportFailure(dirError)) throw dirError;
      res = await move();
    }
    if (res.status === 412) throw new ConflictError(newPath);
    if (res.status < 200 || res.status >= 300) throw dirError ?? new NetworkError(res.status, res.text, 'MOVE');
  }

  // Always null. Plain WebDAV has no sync token. Nextcloud's files DAV does not implement the sync-collection REPORT (Sabre
  // answers 415), so sending it cost a guaranteed-415 round-trip and wrote a server-side ERROR stack trace on every plugin load
  // (issue #37, docs/spec.md §18). NextcloudClient.getChanges() is kept: it is the only implementation of the incremental path
  // should a token ever arrive.
  async getSyncToken(): Promise<string | null> {
    return null;
  }

  async remoteExists(remotePath: string): Promise<boolean> {
    // Targeted existence probe (PROPFIND Depth 0). Only a definitive 404 means "gone"; any other
    // status (incl. transient errors) is treated as "present" so callers never delete on ambiguity.
    try {
      const res = await this.reqReadonly({
        url: this.remoteUrl(remotePath),
        method: 'PROPFIND',
        headers: { Authorization: this.authHeader, Depth: '0', ...NO_CACHE_HEADERS },
        throw: false,
      });
      return res.status !== 404;
    } catch {
      return true; // conservative: never report "gone" on a failed check
    }
  }
}
