// [SPEC:RQC-25] The request ceiling and the ranged download, proven against a real plain WebDAV server.
// Apache httpd + mod_dav answers `Range` requests with 206 and strong ETags (FileETag MTime Size), but has no chunked
// upload, so it is the live counterpart of the two ceiling paths: a file over the ceiling arrives in ranges, and an upload
// over the ceiling is refused without a single PUT (docs/spec.md §9.4b).
import { createHash } from 'node:crypto';
import { it, expect } from '../../testkit';
import { WebDAVFactory } from '../../../src/network/WebDAVFactory';
import { IWebDAVClient } from '../../../src/network/IWebDAVClient';
import type { StagingWriter } from '../../../src/data/LocalAdapter';
import { RangeSupportProbe } from '../../../src/sync/transfer/RangeSupport';
import { RangedDownloader } from '../../../src/sync/transfer/RangedDownloader';
import { SimpleUploadStrategy } from '../../../src/sync/upload/SimpleUploadStrategy';
import { ChunkedUploadStrategy } from '../../../src/sync/upload/ChunkedUploadStrategy';
import type { IUploadStrategy, UploadConfig } from '../../../src/sync/upload/IUploadStrategy';
import { FIXED, chunkThresholdMB } from '../../../src/util/fixedSyncConfig';
import { isStrongEtag } from '../../../src/util/limits';
import { DEFAULT_SETTINGS, DavSyncSettings, NextcloudFeatures } from '../../../src/types';
import { describePlainDav, uniqueRunFolder, PlainDavEnv } from '../support/env';

const MIB = 1048576;
// A request size limit of 1 MB puts the 3 MiB files below over the ceiling and makes the block size exactly 1 MiB.
const CEILING_MB = 1;
// Apache answers a request made within a second of the last modification with a weak ETag; waiting this long after the
// PUTs makes every ETag read below strong (docs/spec.md §9.4b).
const WEAK_ETAG_WINDOW_MS = 1500;

function settingsFor(env: PlainDavEnv): DavSyncSettings {
  return { ...DEFAULT_SETTINGS, serverUrl: env.serverUrl, username: env.username };
}

// Builds a client through the factory, as production does. The factory derives the remote base from the Vault name,
// so a unique name per test keeps runs (and reruns against the same container) from colliding.
async function connectInOwnFolder(env: PlainDavEnv): Promise<{ client: IWebDAVClient; features: NextcloudFeatures }> {
  const vault = uniqueRunFolder();
  const app = { vault: { getName: () => vault } } as never;
  return new WebDAVFactory(app, settingsFor(env), () => env.password).createClient();
}

// A body whose bytes depend on the position, so a block fetched from the wrong offset or in the wrong order changes the
// result (a constant or short-period fill would not).
function patternBody(size: number): Uint8Array {
  const body = new Uint8Array(size);
  for (let i = 0; i < size; i++) body[i] = (i * 131 + (i >>> 10) + (i >>> 20)) & 0xff;
  return body;
}

const asArrayBuffer = (body: Uint8Array): ArrayBuffer => body.buffer as ArrayBuffer;
const sha256Hex = (body: Uint8Array): string => createHash('sha256').update(body).digest('hex');
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// A StagingWriter that keeps every appended block in memory, in the order received.
function collectingStaging(): StagingWriter & { blocks: Uint8Array[]; discarded: boolean } {
  const staging = {
    tmpPath: 'collected.tmp',
    blocks: [] as Uint8Array[],
    discarded: false,
    async append(block: ArrayBuffer): Promise<void> {
      staging.blocks.push(new Uint8Array(block));
    },
    async discard(): Promise<void> {
      staging.discarded = true;
    },
    async commit(): Promise<void> {
      throw new Error('commit is not expected in this layer');
    },
  };
  return staging;
}

// Records the HTTP method of every request sent through the fetch that this layer's requestUrl mock calls.
async function recordMethods(run: () => Promise<void>): Promise<string[]> {
  const originalFetch = globalThis.fetch;
  const methods: string[] = [];
  globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
    methods.push((args[1]?.method ?? 'GET').toUpperCase());
    return originalFetch(...args);
  }) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
  return methods;
}

describePlainDav('[SPEC:RQC-25] b-4 — request ceiling and ranged download against a real plain WebDAV server', (getEnv) => {
  it('[SPEC:RQC-25] fetches a file over the ceiling in blocks that add up to the same bytes, from a strong ETag', async () => {
    const { client } = await connectInOwnFolder(getEnv());
    await client.createDirectory('');

    // The probe needs a small file (2 bytes up to the ceiling) to ask for bytes 0-1; the big file is over the ceiling.
    const probeBody = patternBody(16);
    const bigBody = patternBody(3 * MIB + 1);
    await client.uploadFile('probe.bin', asArrayBuffer(probeBody));
    await client.uploadFile('big.bin', asArrayBuffer(bigBody));
    await sleep(WEAK_ETAG_WINDOW_MS);

    const remote = await client.statFile('big.bin');
    expect(remote).not.toBeNull();
    expect(remote!.size).toBe(bigBody.byteLength);
    expect(isStrongEtag(remote!.etag)).toBe(true);

    const probe = new RangeSupportProbe({
      candidates: () => [
        { path: 'probe.bin', size: probeBody.byteLength },
        { path: 'big.bin', size: bigBody.byteLength },
      ],
    });
    await expect(probe.verdict(client, CEILING_MB)).resolves.toEqual({ kind: 'supported' });

    const staging = collectingStaging();
    const downloader = new RangedDownloader({
      probe,
      localAdapter: { beginStaging: async () => staging },
    });
    const result = await downloader.fetchToStaging(client, remote!, CEILING_MB, 'big.bin');

    expect(result.kind).toBe('staged');
    if (result.kind !== 'staged') return;
    expect(result.size).toBe(bigBody.byteLength);
    expect(result.sha256).toBe(sha256Hex(bigBody));
    expect(staging.discarded).toBe(false);

    // Three full 1 MiB blocks and the last byte on its own: no request carried more than the ceiling.
    expect(staging.blocks.map((b) => b.byteLength)).toEqual([MIB, MIB, MIB, 1]);
    expect(Buffer.concat(staging.blocks).equals(Buffer.from(bigBody))).toBe(true);
  });

  it('[SPEC:RQC-25] refuses an upload over the ceiling without sending a PUT, because plain WebDAV has no chunked upload', async () => {
    const { client, features } = await connectInOwnFolder(getEnv());
    await client.createDirectory('');
    expect(features.isNextcloud).toBe(false);

    // The same choice SyncEngine makes after connecting: chunked upload needs a Nextcloud account, so Apache gets the
    // simple strategy.
    const config: UploadConfig = {
      maxFileSizeMB: () => 0,
      maxRequestSizeMB: () => CEILING_MB,
      uploadChunkThresholdMB: chunkThresholdMB(false),
    };
    const strategy: IUploadStrategy = (FIXED.chunkedUploadEnabled && features.isNextcloud && features.hasAccountDav)
      ? new ChunkedUploadStrategy(config)
      : new SimpleUploadStrategy(config);
    expect(strategy).toBeInstanceOf(SimpleUploadStrategy);

    let outcome: string | undefined;
    const methods = await recordMethods(async () => {
      outcome = await strategy.upload(client, 'over-ceiling.bin', asArrayBuffer(patternBody(3 * MIB)));
    });

    expect(outcome).toBe('ceiling-unsupported');
    expect(methods).not.toContain('PUT');
    await expect(client.remoteExists('over-ceiling.bin')).resolves.toBe(false);
  });
});
