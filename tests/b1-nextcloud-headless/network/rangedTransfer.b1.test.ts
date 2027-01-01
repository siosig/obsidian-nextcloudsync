// Layer B — the request ceiling against a real Nextcloud (docs/spec.md §9.4b): the range probe, a download in range
// blocks, a remote file replaced while a ranged download is in flight, and a chunked upload of a file over the ceiling.
import { it, expect, beforeEach, afterEach } from '../../testkit';
import { isSyncTmpPath } from '../../../src/data/LocalAdapter';
import { NextcloudClient } from '../../../src/network/NextcloudClient';
import { RangeSupportProbe } from '../../../src/sync/transfer/RangeSupport';
import { describeLive } from '../support/env';
import { Device, makeDevice } from '../support/engineDevice';
import { bytesBuf, buffersEqual, MB } from '../support/helpers';
import { cleanupWorkspace, IsolatedWorkspace } from '../support/isolation';
import { RecordedRequest, recordRequests } from '../support/requestRecorder';
import { setupWorkspace } from '../support/workspace';

const CEILING_MB = 1; // the block of a ranged download is min(1 MiB, ceiling) = 1 MiB
const BLOCK = 1 * MB;
const BIG = 'ranged-big.bin';
const PROBE = 'ranged-probe.bin';
const PROBE_SIZE = 16;
const BIG_SIZE = 3 * MB + 1; // three full blocks and a one-byte tail

// Same length as bytesBuf(n) but different at every offset, so a body mixed from the two versions cannot pass as either.
function otherBytesBuf(n: number): ArrayBuffer {
  const arr = new Uint8Array(n);
  for (let i = 0; i < n; i++) arr[i] = (i + 1) % 251;
  return arr.buffer;
}

// Requests of `method` aimed at the file `name` inside the run's isolated remote folder.
function requestsTo(requests: readonly RecordedRequest[], ws: IsolatedWorkspace, name: string, method: string): RecordedRequest[] {
  return requests.filter((r) => r.method === method && r.url.endsWith(`/${ws.name}/${name}`));
}

// Temp (staging) files the plugin left in the vault root; every file of this suite lives in the root.
async function stagingLeft(d: Device): Promise<string[]> {
  return (await d.vault.adapter.list('')).files.filter(isSyncTmpPath);
}

interface PartialInterceptor {
  /** True once the first 206 of the watched file has been answered. */
  fired(): boolean;
  /** Puts the original globalThis.fetch back. */
  restore(): void;
}

// Wraps globalThis.fetch (which the b1 obsidian mock's requestUrl calls on every request). After the first 206 answer for a
// GET of the file whose URL ends with `urlSuffix`, runs `replaceRemote`, then hands the answer on: the server then holds a
// different file than the one the client has been reading. `replaceRemote` goes through this wrapper too; the flag is set
// first, so its own requests pass straight through.
function changeRemoteAfterFirstPartial(urlSuffix: string, replaceRemote: () => Promise<void>): PartialInterceptor {
  const originalFetch = globalThis.fetch;
  let fired = false;

  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    const res = await originalFetch(...args);
    const url = typeof args[0] === 'string' ? args[0] : String(args[0]);
    const method = (args[1]?.method ?? 'GET').toUpperCase();
    if (fired || method !== 'GET' || !url.endsWith(urlSuffix) || res.status !== 206) return res;
    fired = true;
    // Read the answer first so no half-read body is held while the other request runs.
    const body = await res.arrayBuffer();
    await replaceRemote();
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  }) as typeof fetch;

  return {
    fired: () => fired,
    restore(): void {
      globalThis.fetch = originalFetch;
    },
  };
}

describeLive('Layer B — request ceiling: ranged download and chunked upload (RQC-24)', (getEnv) => {
  let ws: IsolatedWorkspace;
  let client: NextcloudClient;

  // A fresh remote folder per test: what a sync downloads and what the probe may pick depend on what the folder holds.
  beforeEach(async () => {
    const s = await setupWorkspace(getEnv());
    ws = s.ws;
    client = s.client;
  });

  afterEach(async () => {
    if (client && ws) await cleanupWorkspace(client, ws);
  });

  // The probe candidate (16 bytes, under the ceiling) and the file over the ceiling.
  async function seedRemote(big: ArrayBuffer): Promise<void> {
    await client.uploadFile(PROBE, bytesBuf(PROBE_SIZE));
    await client.uploadFile(BIG, big);
  }

  it('[SPEC:RQC-24] the range probe finds the real server supported', async () => {
    await client.uploadFile(PROBE, bytesBuf(PROBE_SIZE));
    const probe = new RangeSupportProbe({ candidates: () => [{ path: PROBE, size: PROBE_SIZE }] });

    expect(await probe.verdict(client, CEILING_MB)).toEqual({ kind: 'supported' });
  });

  it('[SPEC:RQC-24] a file over the ceiling arrives in range blocks and never as one full GET', async () => {
    const data = bytesBuf(BIG_SIZE);
    await seedRemote(data);
    const d = makeDevice(getEnv(), ws.remoteBase, 'rqc24-download', { maxRequestSizeMB: CEILING_MB });

    const first = recordRequests();
    try {
      await d.sync();
    } finally {
      first.restore();
    }

    expect(buffersEqual(await d.vault.adapter.readBinary(BIG), data)).toBe(true);
    expect(await stagingLeft(d)).toEqual([]);

    // The probe asks for the first two bytes of the small file; the file over the ceiling is read block by block.
    const probeRanges = requestsTo(first.requests, ws, PROBE, 'GET').map((r) => r.range).filter((r) => r !== undefined);
    expect(probeRanges).toEqual(['bytes=0-1']);
    const bigGets = requestsTo(first.requests, ws, BIG, 'GET');
    expect(bigGets.filter((r) => r.range === undefined)).toEqual([]); // no full GET
    expect(bigGets.map((r) => r.range)).toEqual([
      `bytes=0-${BLOCK - 1}`,
      `bytes=${BLOCK}-${2 * BLOCK - 1}`,
      `bytes=${2 * BLOCK}-${3 * BLOCK - 1}`,
      `bytes=${3 * BLOCK}-${3 * BLOCK}`,
    ]);

    // Converged: the next sync transfers nothing.
    const second = recordRequests();
    try {
      await d.sync();
    } finally {
      second.restore();
    }
    const transfers = [BIG, PROBE].flatMap((name) => [
      ...requestsTo(second.requests, ws, name, 'GET'),
      ...requestsTo(second.requests, ws, name, 'PUT'),
    ]);
    expect(transfers).toEqual([]);
  }, 180_000);

  it('[SPEC:RQC-24] a file replaced during a ranged download leaves no partial file, is no error, and arrives on the next sync', async () => {
    const original = bytesBuf(BIG_SIZE);
    const replacement = otherBytesBuf(BIG_SIZE);
    await seedRemote(original);
    const d = makeDevice(getEnv(), ws.remoteBase, 'rqc24-changed', { maxRequestSizeMB: CEILING_MB });

    const interceptor = changeRemoteAfterFirstPartial(`/${ws.name}/${BIG}`, () => client.uploadFile(BIG, replacement));
    try {
      await d.sync();
    } finally {
      interceptor.restore();
    }

    expect(interceptor.fired()).toBe(true);
    // The change is a retry for the next sync, not a failure: nothing is written, nothing is left behind, no error is counted.
    expect(d.vault.localExists(BIG)).toBe(false);
    expect(await stagingLeft(d)).toEqual([]);
    expect(d.engine.getLastSessionSummary()?.errorCount).toBe(0);

    await d.sync();

    expect(buffersEqual(await d.vault.adapter.readBinary(BIG), replacement)).toBe(true);
    expect(await stagingLeft(d)).toEqual([]);
  }, 180_000);

  it('[SPEC:RQC-24] a file over the ceiling is uploaded in chunks, never as one PUT of the whole body', async () => {
    const data = bytesBuf(3 * MB);
    const d = makeDevice(getEnv(), ws.remoteBase, 'rqc24-upload', { maxRequestSizeMB: CEILING_MB });
    await d.vault.adapter.writeBinary(BIG, data);

    const recorder = recordRequests();
    try {
      await d.sync();
    } finally {
      recorder.restore();
    }

    expect(requestsTo(recorder.requests, ws, BIG, 'PUT')).toEqual([]); // no PUT of the whole body to the file's own URL
    const inUploads = (method: string): RecordedRequest[] =>
      recorder.requests.filter((r) => r.method === method && r.url.includes('/remote.php/dav/uploads/'));
    expect(inUploads('MKCOL')).toHaveLength(1);
    expect(inUploads('PUT')).toHaveLength(3); // 3 MiB in blocks of the 1 MiB ceiling
    expect(inUploads('MOVE')).toHaveLength(1);

    expect(buffersEqual(await client.downloadFile(BIG), data)).toBe(true);
  }, 180_000);
});
