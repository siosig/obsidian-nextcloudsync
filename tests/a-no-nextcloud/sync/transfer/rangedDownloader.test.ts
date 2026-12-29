// Direct tests for the ranged downloader (docs/spec.md §9.4b): the block loop, the streamed hash, the integrity checks, a
// remote that changes during the transfer, and the servers and files that cannot be ranged. The engine wiring (retry
// queue, notices, commit) is covered elsewhere. The probe is the real RangeSupportProbe over the same fake client.
import { describe, it, expect, doubles, type Mock } from '../../../testkit';
import { RangedDownloader, RangedIntegrityError } from '../../../../src/sync/transfer/RangedDownloader';
import type { FetchToStagingResult } from '../../../../src/sync/transfer/RangedDownloader';
import { RangeProbeCandidate, RangeSupportProbe } from '../../../../src/sync/transfer/RangeSupport';
import type { IWebDAVClient, RangeResponse } from '../../../../src/network/IWebDAVClient';
import type { LocalAdapter, StagingWriter } from '../../../../src/data/LocalAdapter';
import { NetworkError, RemoteFileInfo } from '../../../../src/types';
import { sha256 } from '../../../../src/util/hash';

// The request ceiling of the tests: floor(0.001 x 1048576) = 1048 bytes, which is also the block size.
const LIMIT_MB = 0.001;
const BLOCK = 1048;

const BIG = 'Notes/big.bin';
const PROBE = 'probe.bin';
const ETAG = '"big-1"';
const PROBE_ETAG = '"probe-1"';

function bytes(size: number, seed = 7): Uint8Array {
  const out = new Uint8Array(size);
  let x = seed;
  for (let i = 0; i < size; i++) {
    x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff;
    out[i] = (x >>> 16) & 0xff;
  }
  return out;
}

function ab(u: Uint8Array): ArrayBuffer {
  return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

function info(path: string, size: number, etag: string | null, checksum: string | null = null): RemoteFileInfo {
  return { path, fileId: null, checksum, etag, size, lastModified: 0 };
}

function status(code: number): RangeResponse {
  return { status: code, contentRange: null, contentEncoding: null, body: new ArrayBuffer(0) };
}

interface RangeCall { path: string; start: number; end: number; etag: string; index: number }
type Responder = (call: RangeCall, normal: RangeResponse) => RangeResponse | Promise<RangeResponse>;

interface WorldOptions {
  /** The remote body of BIG. */
  content: Uint8Array;
  /** Rewrites the answer to a range request for BIG; `index` counts the BIG requests from 0. */
  respond?: Responder;
  /** Rewrites the answer to the probe's 2-byte request. */
  probeRespond?: Responder;
  /** The checksum that the listing reports for BIG. */
  checksum?: string | null;
  etag?: string | null;
  probeCandidates?: RangeProbeCandidate[];
}

interface FakeStaging extends StagingWriter {
  appended: Uint8Array[];
  discard: Mock<Promise<void>, []>;
  commit: Mock<Promise<void>, [number]>;
}

// A staging writer that keeps what was appended and records the order of append and discard in `events`.
function newStaging(tmpPath: string, events: string[], append?: (block: ArrayBuffer) => Promise<void>): FakeStaging {
  const staging: FakeStaging = {
    tmpPath,
    appended: [],
    append: append ?? (async (block: ArrayBuffer): Promise<void> => {
      events.push('append');
      staging.appended.push(new Uint8Array(block.slice(0)));
    }),
    discard: doubles.fn<Promise<void>, []>(async () => {
      events.push('discard');
    }),
    commit: doubles.fn<Promise<void>, [number]>(async () => undefined),
  };
  return staging;
}

// A normal server: the answer to Range: bytes=start-end is a 206 with the exact slice and a Content-Range for the whole size.
function normalAnswer(content: Uint8Array, start: number, end: number): RangeResponse {
  const last = Math.min(end, content.byteLength - 1);
  return {
    status: 206,
    contentRange: `bytes ${start}-${last}/${content.byteLength}`,
    contentEncoding: null,
    body: ab(content.subarray(start, last + 1)),
  };
}

function makeWorld(options: WorldOptions) {
  const probeContent = bytes(16, 3);
  const stat: Record<string, RemoteFileInfo | null> = {
    [PROBE]: info(PROBE, 16, PROBE_ETAG),
    [BIG]: info(BIG, options.content.byteLength, options.etag === undefined ? ETAG : options.etag),
  };
  const events: string[] = [];
  const bigCalls: RangeCall[] = [];

  const statFile = doubles.fn<Promise<RemoteFileInfo | null>, [string]>(async (p) => stat[p] ?? null);
  const downloadFile = doubles.fn();
  const uploadFile = doubles.fn();
  const getRange = doubles.fn<Promise<RangeResponse>, [string, number, number, string]>(async (path, start, end, etag) => {
    events.push(`getRange ${path} ${start}-${end}`);
    if (path === PROBE) {
      const normal = normalAnswer(probeContent, start, end);
      return options.probeRespond ? options.probeRespond({ path, start, end, etag, index: 0 }, normal) : normal;
    }
    const call: RangeCall = { path, start, end, etag, index: bigCalls.length };
    bigCalls.push(call);
    const normal = normalAnswer(options.content, start, end);
    return options.respond ? options.respond(call, normal) : normal;
  });
  const client = { statFile, getRange, downloadFile, uploadFile } as unknown as IWebDAVClient;

  let candidates: RangeProbeCandidate[] = options.probeCandidates ?? [{ path: PROBE, size: 16 }];
  const probe = new RangeSupportProbe({ candidates: () => candidates });

  const stagings: FakeStaging[] = [];
  const beginStaging = doubles.fn<Promise<StagingWriter>, [string, number?, number?]>(async (target) => {
    events.push('beginStaging');
    const staging = newStaging(`${target}.ncs.tmp`, events);
    stagings.push(staging);
    return staging;
  });
  const localAdapter = { beginStaging } as unknown as Pick<LocalAdapter, 'beginStaging'>;

  const logger = { log: doubles.fn<Promise<void>, [string, string?]>(async () => undefined) };
  const downloader = new RangedDownloader({ probe, localAdapter, logger });
  const remote = (): RemoteFileInfo => ({ ...(stat[BIG] as RemoteFileInfo), checksum: options.checksum ?? null });

  return {
    client, probe, downloader, statFile, getRange, downloadFile, uploadFile, beginStaging, stagings, stat, bigCalls, events,
    remote, logger,
    setCandidates: (next: RangeProbeCandidate[]) => { candidates = next; },
    messages: (): string[] => logger.log.mock.calls.map((c) => c[0]),
    fetch: (maxMB = LIMIT_MB, remoteInfo = remote()): Promise<FetchToStagingResult> =>
      downloader.fetchToStaging(client, remoteInfo, maxMB, BIG, 1700000000000, 1690000000000),
    /** Requests for the real file only: [start, end, etag]. */
    ranges: () => bigCalls.map((c) => [c.start, c.end, c.etag] as [number, number, string]),
    /** Requests the probe made for its own sake. */
    probeRequests: (): number => getRange.mock.calls.filter((c) => c[0] === PROBE).length,
  };
}

type World = ReturnType<typeof makeWorld>;

async function expectRejects(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error('expected the promise to reject');
}

function expectNoWholeBodyRequest(w: World): void {
  expect(w.downloadFile).not.toHaveBeenCalled();
  expect(w.uploadFile).not.toHaveBeenCalled();
}

function expectDiscardedOnce(w: World): void {
  expect(w.stagings).toHaveLength(1);
  expect(w.stagings[0].discard).toHaveBeenCalledTimes(1);
  expect(w.stagings[0].commit).not.toHaveBeenCalled();
}

describe('[SPEC:RQC-6] RangedDownloader fetches in blocks', () => {
  it('requests rangeBlockBytes(c) per block, the last one a remainder, each with remote.etag, and appends them in order', async () => {
    const content = bytes(3000);
    const w = makeWorld({ content });
    const result = await w.fetch();
    expect(result.kind).toBe('staged');
    expect(w.ranges()).toEqual([
      [0, 1047, ETAG],
      [1048, 2095, ETAG],
      [2096, 2999, ETAG],
    ]);
    expect(w.stagings).toHaveLength(1);
    expect(w.stagings[0].appended.map((b) => b.byteLength)).toEqual([1048, 1048, 904]);
    expect(concat(w.stagings[0].appended)).toEqual(content);
    expectNoWholeBodyRequest(w);
  });

  it('returns the staging file uncommitted, the size, and forwards target, mtime and ctime to beginStaging', async () => {
    const w = makeWorld({ content: bytes(3000) });
    const result = await w.fetch();
    if (result.kind !== 'staged') throw new Error(`expected staged, got ${result.kind}`);
    expect(result.staging).toBe(w.stagings[0]);
    expect(result.size).toBe(3000);
    expect(w.beginStaging).toHaveBeenCalledTimes(1);
    expect(w.beginStaging).toHaveBeenCalledWith(BIG, 1700000000000, 1690000000000);
    expect(w.stagings[0].discard).not.toHaveBeenCalled();
    expect(w.stagings[0].commit).not.toHaveBeenCalled();
  });

  it('keeps the mtime and ctime optional', async () => {
    const w = makeWorld({ content: bytes(3000) });
    await w.downloader.fetchToStaging(w.client, w.remote(), LIMIT_MB, BIG);
    expect(w.beginStaging).toHaveBeenCalledWith(BIG, undefined, undefined);
  });

  it('asks the server for the ranges of remote.path while the staging file is named by targetPath', async () => {
    const w = makeWorld({ content: bytes(1500) });
    await w.downloader.fetchToStaging(w.client, w.remote(), LIMIT_MB, 'Local/copy.bin');
    expect(w.bigCalls.every((c) => c.path === BIG)).toBe(true);
    expect(w.beginStaging.mock.calls[0][0]).toBe('Local/copy.bin');
  });

  const shapes: Array<{ name: string; size: number; blocks: Array<[number, number]> }> = [
    { name: 'a body of exactly one block is one request', size: 1048, blocks: [[0, 1047]] },
    { name: 'a body of exactly two blocks has no empty third request', size: 2096, blocks: [[0, 1047], [1048, 2095]] },
    { name: 'a remainder of one byte is a block of its own', size: 1049, blocks: [[0, 1047], [1048, 1048]] },
    { name: 'a body shorter than a block is one short request', size: 700, blocks: [[0, 699]] },
    { name: 'a body of three blocks and a remainder', size: 3 * 1048 + 7, blocks: [[0, 1047], [1048, 2095], [2096, 3143], [3144, 3150]] },
  ];
  it.each(shapes)('$name', async ({ size, blocks }) => {
    const content = bytes(size);
    const w = makeWorld({ content });
    const result = await w.fetch();
    expect(result.kind).toBe('staged');
    expect(w.ranges().map(([s, e]) => [s, e])).toEqual(blocks);
    expect(concat(w.stagings[0].appended)).toEqual(content);
  });

  it('uses a smaller block when the ceiling is smaller than the 1 MiB maximum', async () => {
    // floor(0.0005 x 1048576) = 524
    const w = makeWorld({ content: bytes(1500) });
    const result = await w.fetch(0.0005);
    expect(result.kind).toBe('staged');
    expect(w.ranges().map(([s, e]) => [s, e])).toEqual([[0, 523], [524, 1047], [1048, 1499]]);
  });

  it('caps the block at 1 MiB when the ceiling is larger', async () => {
    const MIB = 1048576;
    const content = bytes(MIB + 5);
    const w = makeWorld({ content });
    const result = await w.fetch(2);
    expect(result.kind).toBe('staged');
    expect(w.ranges().map(([s, e]) => [s, e])).toEqual([[0, MIB - 1], [MIB, MIB + 4]]);
    expect(w.stagings[0].appended.map((b) => b.byteLength)).toEqual([MIB, 5]);
  });

  it('has the staging file hold the body block by block: no append is larger than a block', async () => {
    const w = makeWorld({ content: bytes(5000) });
    await w.fetch();
    expect(Math.max(...w.stagings[0].appended.map((b) => b.byteLength))).toBeLessThanOrEqual(BLOCK);
  });

  it('begins staging only after the probe has said the server can be ranged, and before the first block request', async () => {
    const w = makeWorld({ content: bytes(3000) });
    await w.fetch();
    const firstProbe = w.events.indexOf(`getRange ${PROBE} 0-1`);
    const begin = w.events.indexOf('beginStaging');
    const firstBlock = w.events.indexOf(`getRange ${BIG} 0-1047`);
    expect(firstProbe).toBeGreaterThanOrEqual(0);
    expect(firstProbe).toBeLessThan(begin);
    expect(begin).toBeLessThan(firstBlock);
    expect(w.probeRequests()).toBe(1);
  });

  it('asks the probe once per client: a second file on the same client sends no new probe request', async () => {
    const w = makeWorld({ content: bytes(3000) });
    await w.fetch();
    await w.fetch();
    expect(w.probeRequests()).toBe(1);
    expect(w.stagings).toHaveLength(2);
  });

  it('logs the start with the size and the block count, then the end, and no abort line', async () => {
    const w = makeWorld({ content: bytes(3000) });
    await w.fetch();
    const lines = w.messages().filter((m) => m.startsWith('range:'));
    expect(lines).toEqual([`range: start ${BIG} size=3000 blocks=3`, `range: done ${BIG}`]);
  });

  it('counts a one-byte remainder as a block in the start line', async () => {
    const w = makeWorld({ content: bytes(1049) });
    await w.fetch();
    expect(w.messages()).toContain(`range: start ${BIG} size=1049 blocks=2`);
  });

  it('does not put the ETag, a query string or a credential in the log', async () => {
    const w = makeWorld({ content: bytes(3000) });
    await w.fetch();
    for (const line of w.messages()) {
      expect(line).not.toContain(ETAG);
      expect(line).not.toMatch(/[?&]|password|token|authorization/i);
    }
  });

  describe('a status outside the range protocol', () => {
    it.each([301, 401, 403, 500, 503])('%d on the first block is a NetworkError and the staging file is discarded', async (code) => {
      const w = makeWorld({ content: bytes(3000), respond: () => status(code) });
      const err = await expectRejects(w.fetch());
      expect(err).toBeInstanceOf(NetworkError);
      expect((err as NetworkError).status).toBe(code);
      expect((err as NetworkError).method).toBe('GET');
      expect((err as NetworkError).body).toBe('');
      expectDiscardedOnce(w);
      expect(w.messages()).toContain(`range: abort(http-${code}) ${BIG}`);
    });

    it('a 503 on a later block discards what the earlier blocks wrote', async () => {
      const w = makeWorld({ content: bytes(3000), respond: (c, normal) => (c.index === 2 ? status(503) : normal) });
      await expect(w.fetch()).rejects.toBeInstanceOf(NetworkError);
      expect(w.stagings[0].appended).toHaveLength(2);
      expectDiscardedOnce(w);
      expect(w.events.at(-1)).toBe('discard');
    });

    it('leaves the client verdict as it was', async () => {
      const w = makeWorld({ content: bytes(3000), respond: () => status(500) });
      await expect(w.fetch()).rejects.toBeInstanceOf(NetworkError);
      expect(await w.probe.verdict(w.client, LIMIT_MB)).toEqual({ kind: 'supported' });
      expect(w.probeRequests()).toBe(1);
    });
  });

  describe('an exception on the way', () => {
    it('a getRange that throws discards the staging file and rethrows the same error', async () => {
      const boom = new Error('socket closed');
      const w = makeWorld({ content: bytes(3000), respond: (c, normal) => { if (c.index === 1) throw boom; return normal; } });
      const err = await expectRejects(w.fetch());
      expect(err).toBe(boom);
      expect(w.stagings[0].appended).toHaveLength(1);
      expectDiscardedOnce(w);
      expect(w.messages()).toContain(`range: abort(error) ${BIG}`);
    });

    it('an append that fails stops the loop, discards the staging file and rethrows the same error', async () => {
      const w = makeWorld({ content: bytes(3000) });
      const failing = new Error('disk full');
      w.beginStaging.mockImplementationOnce(async () => {
        const staging = newStaging('x.ncs.tmp', w.events, async () => { throw failing; });
        w.stagings.push(staging);
        return staging;
      });
      const err = await expectRejects(w.fetch());
      expect(err).toBe(failing);
      expect(w.bigCalls).toHaveLength(1);
      expectDiscardedOnce(w);
    });

    it('a statFile that throws on the 412 re-stat discards the staging file and rethrows', async () => {
      const w = makeWorld({ content: bytes(3000), respond: (c, normal) => (c.index === 1 ? status(412) : normal) });
      const down = new NetworkError(503, '', 'PROPFIND');
      w.statFile.mockImplementation(async (p) => {
        if (p === BIG) throw down;
        return w.stat[p] ?? null;
      });
      const err = await expectRejects(w.fetch());
      expect(err).toBe(down);
      expectDiscardedOnce(w);
    });

    it('a beginStaging that fails sends no block request and leaves nothing to discard', async () => {
      const w = makeWorld({ content: bytes(3000) });
      w.beginStaging.mockRejectedValueOnce(new Error('cannot create the parent folder'));
      await expect(w.fetch()).rejects.toThrow('cannot create the parent folder');
      expect(w.bigCalls).toHaveLength(0);
      expect(w.stagings).toHaveLength(0);
    });
  });

  it('discards after the last append, never before the transfer has stopped', async () => {
    const w = makeWorld({ content: bytes(3000), respond: (c, normal) => (c.index === 2 ? status(404) : normal) });
    await w.fetch();
    expect(w.events.filter((e) => e === 'append' || e === 'discard')).toEqual(['append', 'append', 'discard']);
  });

  it('never sends a whole-body request, whatever the outcome', async () => {
    const outcomes: Responder[] = [
      (_c, normal) => normal,
      () => status(200),
      () => status(404),
      () => status(412),
      () => status(500),
    ];
    for (const respond of outcomes) {
      const w = makeWorld({ content: bytes(3000), respond });
      await w.fetch().catch(() => undefined);
      expectNoWholeBodyRequest(w);
    }
  });
});

describe('[SPEC:RQC-7] the received body is hashed block by block', () => {
  const sizes = [1, 2, 1048, 1049, 2096, 3000, 3 * 1048 + 7, 10000];
  it.each(sizes)('staged.sha256 equals the one-shot hash of the whole body (%d bytes)', async (size) => {
    const content = bytes(size, size);
    const w = makeWorld({ content });
    const result = await w.fetch();
    if (result.kind !== 'staged') throw new Error(`expected staged, got ${result.kind}`);
    expect(result.sha256).toBe(await sha256(ab(content)));
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('hashes the same bytes that it appends: the hash follows the staged content, not the request', async () => {
    const content = bytes(3000);
    const w = makeWorld({ content });
    const result = await w.fetch();
    if (result.kind !== 'staged') throw new Error(`expected staged, got ${result.kind}`);
    expect(result.sha256).toBe(await sha256(ab(concat(w.stagings[0].appended))));
  });

  it('gives different bodies of the same length different hashes', async () => {
    const a = makeWorld({ content: bytes(3000, 1) });
    const b = makeWorld({ content: bytes(3000, 2) });
    const [ra, rb] = [await a.fetch(), await b.fetch()];
    if (ra.kind !== 'staged' || rb.kind !== 'staged') throw new Error('expected staged');
    expect(ra.sha256).not.toBe(rb.sha256);
  });
});

describe('[SPEC:RQC-8] integrity of the received body', () => {
  function shortBy(index: number, cut: number): Responder {
    return (c, normal) => (c.index === index ? { ...normal, body: normal.body.slice(0, normal.body.byteLength - cut) } : normal);
  }
  function longerBy(index: number, extra: number): Responder {
    return (c, normal) => (c.index === index ? { ...normal, body: ab(concat([new Uint8Array(normal.body), new Uint8Array(extra)])) } : normal);
  }

  const lengthCases: Array<{ name: string; respond: Responder; appendedBefore: number }> = [
    { name: 'a block one byte short', respond: shortBy(0, 1), appendedBefore: 0 },
    { name: 'a middle block one byte short', respond: shortBy(1, 1), appendedBefore: 1 },
    { name: 'a block one byte too long', respond: longerBy(1, 1), appendedBefore: 1 },
    { name: 'a block of the right Content-Range with an empty body', respond: shortBy(0, 1048), appendedBefore: 0 },
    { name: 'the last, remainder block one byte short', respond: shortBy(2, 1), appendedBefore: 2 },
    { name: 'the last, remainder block one byte too long', respond: longerBy(2, 1), appendedBefore: 2 },
  ];

  it.each(lengthCases)('$name is a RangedIntegrityError(length) and the staging file is discarded', async ({ respond, appendedBefore }) => {
    const w = makeWorld({ content: bytes(3000), respond });
    const err = await expectRejects(w.fetch());
    expect(err).toBeInstanceOf(RangedIntegrityError);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(NetworkError);
    const integrity = err as RangedIntegrityError;
    expect(integrity.kind).toBe('length');
    expect(integrity.path).toBe(BIG);
    expect(integrity.detail).not.toBe('');
    expect(integrity.name).toBe('RangedIntegrityError');
    expect(w.stagings[0].appended).toHaveLength(appendedBefore);
    expectDiscardedOnce(w);
    expect(w.messages()).toContain(`range: abort(length) ${BIG}`);
    expect(w.messages()).not.toContain(`range: done ${BIG}`);
  });

  it('stops at the bad block: no later block is requested', async () => {
    const w = makeWorld({ content: bytes(3000), respond: shortBy(0, 1) });
    await expect(w.fetch()).rejects.toBeInstanceOf(RangedIntegrityError);
    expect(w.ranges()).toHaveLength(1);
  });

  it('names the block and the two lengths in the detail, and nothing else of the response', async () => {
    const w = makeWorld({ content: bytes(3000), respond: shortBy(0, 1) });
    const err = (await expectRejects(w.fetch())) as RangedIntegrityError;
    expect(err.detail).toContain('0-1047');
    expect(err.detail).toContain('1047');
    expect(err.detail).toContain('1048');
    expect(err.message).toContain(BIG);
  });

  describe('the checksum', () => {
    it('a streamed hash that differs from the server checksum is a RangedIntegrityError(checksum) and the staging file is discarded', async () => {
      const w = makeWorld({ content: bytes(3000), checksum: await sha256(ab(bytes(3000, 99))) });
      const err = await expectRejects(w.fetch());
      expect(err).toBeInstanceOf(RangedIntegrityError);
      expect((err as RangedIntegrityError).kind).toBe('checksum');
      expect((err as RangedIntegrityError).path).toBe(BIG);
      expect(w.stagings[0].appended).toHaveLength(3);
      expectDiscardedOnce(w);
      expect(w.events.at(-1)).toBe('discard');
      expect(w.messages()).toContain(`range: abort(checksum) ${BIG}`);
      expect(w.messages()).not.toContain(`range: done ${BIG}`);
    });

    it('a streamed hash that equals the server checksum is staged', async () => {
      const content = bytes(3000);
      const w = makeWorld({ content, checksum: await sha256(ab(content)) });
      const result = await w.fetch();
      if (result.kind !== 'staged') throw new Error(`expected staged, got ${result.kind}`);
      expect(result.sha256).toBe(await sha256(ab(content)));
      expect(w.stagings[0].discard).not.toHaveBeenCalled();
    });

    it('no server checksum means nothing to compare: staged', async () => {
      const w = makeWorld({ content: bytes(3000), checksum: null });
      expect((await w.fetch()).kind).toBe('staged');
    });

    it('an empty server checksum counts as none', async () => {
      const w = makeWorld({ content: bytes(3000), checksum: '' });
      expect((await w.fetch()).kind).toBe('staged');
    });

  });

  describe('the client verdict', () => {
    it('a length error does not change it, and the next file on the same client is ranged without a new probe', async () => {
      let broken = true;
      const w = makeWorld({ content: bytes(3000), respond: (c, normal) => (broken && c.index === 1 ? { ...normal, body: normal.body.slice(1) } : normal) });
      await expect(w.fetch()).rejects.toBeInstanceOf(RangedIntegrityError);
      expect(await w.probe.verdict(w.client, LIMIT_MB)).toEqual({ kind: 'supported' });
      broken = false;
      const again = await w.fetch();
      expect(again.kind).toBe('staged');
      expect(w.probeRequests()).toBe(1);
    });

    it('a checksum error does not change it', async () => {
      const w = makeWorld({ content: bytes(3000), checksum: await sha256(ab(bytes(10, 5))) });
      await expect(w.fetch()).rejects.toBeInstanceOf(RangedIntegrityError);
      expect(await w.probe.verdict(w.client, LIMIT_MB)).toEqual({ kind: 'supported' });
      expect(w.probeRequests()).toBe(1);
    });

    it('an integrity failure writes nothing to the target: the staging file is never committed', async () => {
      const w = makeWorld({ content: bytes(3000), respond: shortBy(2, 4) });
      await expect(w.fetch()).rejects.toBeInstanceOf(RangedIntegrityError);
      expect(w.stagings[0].commit).not.toHaveBeenCalled();
    });
  });
});

describe('[SPEC:RQC-9] the remote changes during the transfer', () => {
  const stops: Array<{ name: string; respond: Responder }> = [
    { name: '412 and the re-stat shows a new ETag', respond: () => status(412) },
    { name: '404', respond: () => status(404) },
    { name: '416', respond: () => status(416) },
    { name: 'a 206 whose Content-Range total is larger than the declared size', respond: (_c, n) => ({ ...n, contentRange: n.contentRange?.replace('/3000', '/3001') ?? null }) },
    { name: 'a 206 whose Content-Range total is smaller than the declared size', respond: (_c, n) => ({ ...n, contentRange: n.contentRange?.replace('/3000', '/2999') ?? null }) },
  ];

  function changedRemote(w: World): void {
    w.stat[BIG] = info(BIG, 3000, '"big-2"');
  }

  describe.each([0, 1, 2])('at block %d', (at) => {
    it.each(stops)('$name stops the transfer with remote-changed, discards the staging file and throws nothing', async ({ respond }) => {
      const w = makeWorld({ content: bytes(3000), respond: (c, normal) => (c.index === at ? respond(c, normal) : normal) });
      // The listing the downloader was given is the old one; the server's current ETag has moved on.
      const old = w.remote();
      changedRemote(w);
      const result = await w.fetch(LIMIT_MB, old);
      expect(result).toEqual({ kind: 'remote-changed' });
      expect(w.stagings[0].appended).toHaveLength(at);
      expectDiscardedOnce(w);
      expect(w.ranges()).toHaveLength(at + 1);
      expect(w.messages()).toContain(`range: abort(remote-changed) ${BIG}`);
      expect(w.messages()).not.toContain(`range: done ${BIG}`);
      expectNoWholeBodyRequest(w);
    });
  });

  it('a 412 with the file gone from the re-stat is remote-changed', async () => {
    const w = makeWorld({ content: bytes(3000), respond: (c, normal) => (c.index === 1 ? status(412) : normal) });
    const old = w.remote();
    w.stat[BIG] = null;
    expect(await w.fetch(LIMIT_MB, old)).toEqual({ kind: 'remote-changed' });
    expectDiscardedOnce(w);
  });

  it('the re-stat after a 412 is of remote.path and sends no range request', async () => {
    const w = makeWorld({ content: bytes(3000), respond: () => status(412) });
    const old = w.remote();
    w.stat[BIG] = info(BIG, 3000, '"big-2"');
    await w.fetch(LIMIT_MB, old);
    expect(w.statFile.mock.calls.filter((c) => c[0] === BIG)).toEqual([[BIG]]);
    expect(w.ranges()).toHaveLength(1);
  });

  it('the first block is sent with the ETag of the listing, not the current one', async () => {
    const w = makeWorld({ content: bytes(3000), respond: () => status(412) });
    const old = w.remote();
    w.stat[BIG] = info(BIG, 3000, '"big-2"');
    await w.fetch(LIMIT_MB, old);
    expect(w.ranges()[0][2]).toBe(ETAG);
  });

  it('does not change the client verdict', async () => {
    const w = makeWorld({ content: bytes(3000), respond: () => status(404) });
    expect(await w.fetch()).toEqual({ kind: 'remote-changed' });
    expect(await w.probe.verdict(w.client, LIMIT_MB)).toEqual({ kind: 'supported' });
    expect(w.probeRequests()).toBe(1);
  });

  it('a Content-Range total mismatch does not change the client verdict either', async () => {
    const w = makeWorld({ content: bytes(3000), respond: (_c, n) => ({ ...n, contentRange: n.contentRange?.replace('/3000', '/4000') ?? null }) });
    expect(await w.fetch()).toEqual({ kind: 'remote-changed' });
    expect(await w.probe.verdict(w.client, LIMIT_MB)).toEqual({ kind: 'supported' });
  });

  it('a wrong range part is judged before a wrong total: it is a Content-Range mismatch, not a remote change', async () => {
    const w = makeWorld({ content: bytes(3000), respond: (_c, n) => ({ ...n, contentRange: 'bytes 1-1048/4000' }) });
    expect(await w.fetch()).toEqual({ kind: 'unsupported', reason: 'content-range-mismatch' });
  });

  it('a wrong total is judged before a wrong body length: it is a remote change, not an integrity error', async () => {
    const w = makeWorld({
      content: bytes(3000),
      respond: (_c, n) => ({ ...n, contentRange: n.contentRange?.replace('/3000', '/4000') ?? null, body: n.body.slice(1) }),
    });
    expect(await w.fetch()).toEqual({ kind: 'remote-changed' });
  });

  it('converges: the next fetch from the same client with the fresh listing stages the new body', async () => {
    const newContent = bytes(2500, 2);
    let mode: 'changing' | 'settled' = 'changing';
    const w = makeWorld({
      content: bytes(3000, 1),
      respond: (c, normal) => {
        if (mode === 'settled') return normalAnswer(newContent, c.start, c.end);
        return c.index === 1 ? status(412) : normal;
      },
    });
    const stale = w.remote();
    w.stat[BIG] = info(BIG, newContent.byteLength, '"big-2"');
    expect(await w.fetch(LIMIT_MB, stale)).toEqual({ kind: 'remote-changed' });

    mode = 'settled';
    const fresh = info(BIG, newContent.byteLength, '"big-2"', await sha256(ab(newContent)));
    const result = await w.fetch(LIMIT_MB, fresh);
    if (result.kind !== 'staged') throw new Error(`expected staged, got ${result.kind}`);
    expect(result.sha256).toBe(await sha256(ab(newContent)));
    expect(concat(w.stagings[1].appended)).toEqual(newContent);
    expect(w.stagings[0].discard).toHaveBeenCalledTimes(1);
    expect(w.stagings[1].discard).not.toHaveBeenCalled();
    expect(w.probeRequests()).toBe(1);
  });
});

describe('[SPEC:RQC-10] a server or file that cannot be ranged', () => {
  type Reason = 'no-partial-response' | 'content-range-mismatch' | 'content-encoding' | 'if-match-mismatch';

  const refusals: Array<{ name: string; reason: Reason; respond: Responder }> = [
    { name: '200 (the Range header was ignored)', reason: 'no-partial-response', respond: () => status(200) },
    { name: '206 with Content-Encoding gzip', reason: 'content-encoding', respond: (_c, n) => ({ ...n, contentEncoding: 'gzip' }) },
    { name: '206 with Content-Encoding br', reason: 'content-encoding', respond: (_c, n) => ({ ...n, contentEncoding: 'br' }) },
    { name: '206 with Content-Encoding gzip and no Content-Range: the encoding is judged first', reason: 'content-encoding', respond: (_c, n) => ({ ...n, contentEncoding: 'gzip', contentRange: null }) },
    { name: '206 without Content-Range', reason: 'content-range-mismatch', respond: (_c, n) => ({ ...n, contentRange: null }) },
    { name: '206 with an unreadable Content-Range', reason: 'content-range-mismatch', respond: (_c, n) => ({ ...n, contentRange: 'garbage' }) },
    { name: '206 with a * total', reason: 'content-range-mismatch', respond: (c, n) => ({ ...n, contentRange: `bytes ${c.start}-${c.end}/*` }) },
    { name: '206 with an unsatisfied-range form', reason: 'content-range-mismatch', respond: () => ({ status: 206, contentRange: 'bytes */3000', contentEncoding: null, body: new ArrayBuffer(1048) }) },
    { name: '206 with a capitalised unit', reason: 'content-range-mismatch', respond: (c, n) => ({ ...n, contentRange: `Bytes ${c.start}-${c.end}/3000` }) },
    { name: '206 with two spaces after bytes', reason: 'content-range-mismatch', respond: (c, n) => ({ ...n, contentRange: `bytes  ${c.start}-${c.end}/3000` }) },
    { name: '206 with no space after bytes', reason: 'content-range-mismatch', respond: (c, n) => ({ ...n, contentRange: `bytes${c.start}-${c.end}/3000` }) },
    { name: '206 whose start is not the requested one', reason: 'content-range-mismatch', respond: (c, n) => ({ ...n, contentRange: `bytes ${c.start + 1}-${c.end}/3000` }) },
    { name: '206 whose end is not the requested one', reason: 'content-range-mismatch', respond: (c, n) => ({ ...n, contentRange: `bytes ${c.start}-${c.end + 1}/3000` }) },
    { name: '412 with the ETag unchanged', reason: 'if-match-mismatch', respond: () => status(412) },
  ];

  describe.each([0, 1])('at block %d', (at) => {
    it.each(refusals)('$name is unsupported($reason), the staging file is discarded and nothing is thrown', async ({ reason, respond }) => {
      // The probe is answered normally so that the mid-transfer judgement is the one under test.
      const w = makeWorld({ content: bytes(3000), respond: (c, normal) => (c.index >= at ? respond(c, normal) : normal) });
      const result = await w.fetch();
      expect(result).toEqual({ kind: 'unsupported', reason });
      expect(w.stagings[0].appended).toHaveLength(at);
      expectDiscardedOnce(w);
      expect(w.messages()).toContain(`range: unsupported(${reason}) ${BIG}`);
      expect(w.messages()).not.toContain(`range: done ${BIG}`);
      expectNoWholeBodyRequest(w);
    });

    it.each(refusals)('$name is remembered: the verdict is unsupported and the next file sends no request', async ({ reason, respond }) => {
      const w = makeWorld({ content: bytes(3000), respond: (c, normal) => (c.index >= at ? respond(c, normal) : normal) });
      await w.fetch();
      expect(await w.probe.verdict(w.client, LIMIT_MB)).toEqual({ kind: 'unsupported', reason });

      const requests = w.getRange.mock.calls.length;
      const stats = w.statFile.mock.calls.length;
      const second = await w.fetch();
      expect(second).toEqual({ kind: 'unsupported', reason });
      expect(w.getRange.mock.calls.length).toBe(requests);
      expect(w.statFile.mock.calls.length).toBe(stats);
      expect(w.beginStaging).toHaveBeenCalledTimes(1);
      expectNoWholeBodyRequest(w);
    });
  });

  it('a server that answers the first range for every block is a Content-Range mismatch from the second block on', async () => {
    const w = makeWorld({ content: bytes(3000), respond: (_c, n) => ({ ...n, contentRange: 'bytes 0-1047/3000' }) });
    expect(await w.fetch()).toEqual({ kind: 'unsupported', reason: 'content-range-mismatch' });
    expect(w.stagings[0].appended).toHaveLength(1);
    expectDiscardedOnce(w);
  });

  describe('Content-Encoding identity is not a re-encoding', () => {
    it.each(['identity', 'Identity', ' identity '])('"%s" is accepted', async (value) => {
      const w = makeWorld({ content: bytes(3000), respond: (_c, n) => ({ ...n, contentEncoding: value }) });
      expect((await w.fetch()).kind).toBe('staged');
    });
  });

  describe('a file without a strong ETag', () => {
    it.each<[string, string | null]>([
      ['a weak ETag', 'W/"abc"'],
      ['a weak ETag in lower case', 'w/"abc"'],
      ['no ETag', null],
      ['an empty ETag', ''],
    ])('%s is skipped on its own: weak-etag, no request, no staging file', async (_name, etag) => {
      const w = makeWorld({ content: bytes(3000), etag });
      const result = await w.fetch();
      expect(result).toEqual({ kind: 'unsupported', reason: 'weak-etag' });
      expect(w.getRange).not.toHaveBeenCalled();
      expect(w.statFile).not.toHaveBeenCalled();
      expect(w.beginStaging).not.toHaveBeenCalled();
      expectNoWholeBodyRequest(w);
      expect(w.messages()).toEqual([`range: unsupported(weak-etag) ${BIG}`]);
    });

    it('is not remembered for the connection: the next file with a strong ETag is ranged on the same client', async () => {
      const w = makeWorld({ content: bytes(3000), etag: 'W/"abc"' });
      expect(await w.fetch()).toEqual({ kind: 'unsupported', reason: 'weak-etag' });
      w.stat[BIG] = info(BIG, 3000, ETAG);
      const result = await w.fetch();
      expect(result.kind).toBe('staged');
      expect(await w.probe.verdict(w.client, LIMIT_MB)).toEqual({ kind: 'supported' });
    });
  });

  describe('an undecidable connection', () => {
    it('a probe that is unknown gives unsupported(unknown): no staging file, no block request', async () => {
      const w = makeWorld({ content: bytes(3000), probeCandidates: [] });
      const result = await w.fetch();
      expect(result).toEqual({ kind: 'unsupported', reason: 'unknown' });
      expect(w.beginStaging).not.toHaveBeenCalled();
      expect(w.bigCalls).toHaveLength(0);
      expectNoWholeBodyRequest(w);
      expect(w.messages()).toContain(`range: unsupported(unknown) ${BIG}`);
    });

    it('is not remembered: once a candidate exists the next fetch probes and is staged', async () => {
      const w = makeWorld({ content: bytes(3000), probeCandidates: [] });
      expect(await w.fetch()).toEqual({ kind: 'unsupported', reason: 'unknown' });
      w.setCandidates([{ path: PROBE, size: 16 }]);
      expect((await w.fetch()).kind).toBe('staged');
    });
  });

  describe('a server that the probe already judged', () => {
    const probeRefusals: Array<{ name: string; reason: Reason; probeRespond: Responder }> = [
      { name: '200', reason: 'no-partial-response', probeRespond: () => status(200) },
      { name: 'a gzip 206', reason: 'content-encoding', probeRespond: (_c, n) => ({ ...n, contentEncoding: 'gzip' }) },
      { name: 'a wrong Content-Range', reason: 'content-range-mismatch', probeRespond: (_c, n) => ({ ...n, contentRange: 'bytes 0-0/16' }) },
      { name: '412 on an unchanged ETag', reason: 'if-match-mismatch', probeRespond: () => status(412) },
    ];

    it.each(probeRefusals)('$name gives unsupported($reason) without a staging file or a block request', async ({ reason, probeRespond }) => {
      const w = makeWorld({ content: bytes(3000), probeRespond });
      expect(await w.fetch()).toEqual({ kind: 'unsupported', reason });
      expect(w.beginStaging).not.toHaveBeenCalled();
      expect(w.bigCalls).toHaveLength(0);
      expectNoWholeBodyRequest(w);
      expect(w.messages()).toEqual([`range: unsupported(${reason}) ${BIG}`]);
    });
  });

  it('self-heals: after reset() the next fetch probes again, and once the server answers ranges the file is staged', async () => {
    let ignoresRanges = true;
    const w = makeWorld({ content: bytes(3000), respond: (_c, normal) => (ignoresRanges ? status(200) : normal) });
    expect(await w.fetch()).toEqual({ kind: 'unsupported', reason: 'no-partial-response' });
    expect(await w.fetch()).toEqual({ kind: 'unsupported', reason: 'no-partial-response' });
    expect(w.beginStaging).toHaveBeenCalledTimes(1);

    ignoresRanges = false;
    w.probe.reset();
    const result = await w.fetch();
    if (result.kind !== 'staged') throw new Error(`expected staged, got ${result.kind}`);
    expect(concat(w.stagings[1].appended)).toHaveLength(3000);
    expect(w.probeRequests()).toBe(2);
  });

  it('an unsupported result leaves the target alone: the staging file is discarded and never committed', async () => {
    const w = makeWorld({ content: bytes(3000), respond: () => status(200) });
    await w.fetch();
    expectDiscardedOnce(w);
    expect(w.stagings[0].appended).toHaveLength(0);
  });
});
