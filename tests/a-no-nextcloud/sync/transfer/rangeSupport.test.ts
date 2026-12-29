// Direct tests for the range-support probe (docs/spec.md §9.4b): the decision table for the 2-byte probe request, how the
// candidates are picked and re-stated, what is remembered per client, and reset(). The engine wiring is covered elsewhere.
import { describe, it, expect, doubles, type Mock } from '../../../testkit';
import { RANGE_PROBE_MAX_CANDIDATES, RangeProbeCandidate, RangeSupportProbe } from '../../../../src/sync/transfer/RangeSupport';
import type { IWebDAVClient, RangeResponse } from '../../../../src/network/IWebDAVClient';
import { NetworkError, RangeSupportVerdict, RemoteFileInfo } from '../../../../src/types';

// The request ceiling of the tests: floor(0.001 x 1048576) = 1048 bytes.
const LIMIT_MB = 0.001;
const CEILING_BYTES = 1048;

const ETAG = '"e1"';
const twoBytes = (): ArrayBuffer => new Uint8Array([1, 2]).buffer as ArrayBuffer;

function info(path: string, size: number, etag: string | null = ETAG): RemoteFileInfo {
  return { path, fileId: null, checksum: null, etag, size, lastModified: 0 };
}

function partial(over: Partial<RangeResponse> = {}, size = 10): RangeResponse {
  return { status: 206, contentRange: `bytes 0-1/${size}`, contentEncoding: null, body: twoBytes(), ...over };
}

function status(code: number): RangeResponse {
  return { status: code, contentRange: null, contentEncoding: null, body: new ArrayBuffer(0) };
}

interface Fake {
  client: IWebDAVClient;
  statFile: Mock<Promise<RemoteFileInfo | null>, [string]>;
  getRange: Mock<Promise<RangeResponse>, [string, number, number, string]>;
}

// `stat` answers statFile per path (a path that is absent from the map is gone); `answer` answers every range GET.
function fake(stat: Record<string, RemoteFileInfo | null>, answer: (path: string) => RangeResponse | Promise<RangeResponse>): Fake {
  const statFile = doubles.fn<Promise<RemoteFileInfo | null>, [string]>(async (p) => stat[p] ?? null);
  const getRange = doubles.fn<Promise<RangeResponse>, [string, number, number, string]>(async (p) => answer(p));
  return { client: { statFile, getRange } as unknown as IWebDAVClient, statFile, getRange };
}

function oneFile(answer: (path: string) => RangeResponse | Promise<RangeResponse>, size = 10): Fake {
  return fake({ 'a.bin': info('a.bin', size) }, answer);
}

function probeOf(candidates: () => ReadonlyArray<RangeProbeCandidate>, logger?: { log: Mock }): RangeSupportProbe {
  return new RangeSupportProbe({ candidates, logger });
}

const A10: RangeProbeCandidate[] = [{ path: 'a.bin', size: 10 }];

// Lets a pending probe run up to the range GET it is waiting on.
const flush = (): Promise<void> => new Promise<void>((r) => setImmediate(r));

describe('[SPEC:RQC-5] RangeSupportProbe decision table', () => {
  const remembered: Array<{ name: string; res: RangeResponse; verdict: RangeSupportVerdict }> = [
    { name: '206, exact Content-Range, 2-byte body, no Content-Encoding', res: partial(), verdict: { kind: 'supported' } },
    { name: '206 with Content-Encoding identity', res: partial({ contentEncoding: 'identity' }), verdict: { kind: 'supported' } },
    { name: '206 with Content-Encoding Identity (any case)', res: partial({ contentEncoding: 'Identity' }), verdict: { kind: 'supported' } },
    { name: '200 (the Range header was ignored)', res: status(200), verdict: { kind: 'unsupported', reason: 'no-partial-response' } },
    { name: '206 with Content-Encoding gzip', res: partial({ contentEncoding: 'gzip' }), verdict: { kind: 'unsupported', reason: 'content-encoding' } },
    { name: '206 with Content-Encoding br and a bad Content-Range: the encoding row comes first', res: partial({ contentEncoding: 'br', contentRange: null }), verdict: { kind: 'unsupported', reason: 'content-encoding' } },
    { name: '206 without Content-Range', res: partial({ contentRange: null }), verdict: { kind: 'unsupported', reason: 'content-range-mismatch' } },
    { name: '206 with an unreadable Content-Range', res: partial({ contentRange: 'garbage' }), verdict: { kind: 'unsupported', reason: 'content-range-mismatch' } },
    { name: '206 with a * total', res: partial({ contentRange: 'bytes 0-1/*' }), verdict: { kind: 'unsupported', reason: 'content-range-mismatch' } },
    { name: '206 with an unsatisfied-range form', res: partial({ contentRange: 'bytes */10' }), verdict: { kind: 'unsupported', reason: 'content-range-mismatch' } },
    { name: '206 with a capitalised unit', res: partial({ contentRange: 'Bytes 0-1/10' }), verdict: { kind: 'unsupported', reason: 'content-range-mismatch' } },
    { name: '206 with two spaces after bytes', res: partial({ contentRange: 'bytes  0-1/10' }), verdict: { kind: 'unsupported', reason: 'content-range-mismatch' } },
    { name: '206 with no space after bytes', res: partial({ contentRange: 'bytes0-1/10' }), verdict: { kind: 'unsupported', reason: 'content-range-mismatch' } },
    { name: '206 with a different range part (0-0)', res: partial({ contentRange: 'bytes 0-0/10' }), verdict: { kind: 'unsupported', reason: 'content-range-mismatch' } },
    { name: '206 with a different range part (0-9)', res: partial({ contentRange: 'bytes 0-9/10' }), verdict: { kind: 'unsupported', reason: 'content-range-mismatch' } },
    { name: '206 with a different range part (1-2)', res: partial({ contentRange: 'bytes 1-2/10' }), verdict: { kind: 'unsupported', reason: 'content-range-mismatch' } },
  ];

  it.each(remembered)('$name -> $verdict, remembered', async ({ res, verdict }) => {
    const f = oneFile(() => res);
    const probe = probeOf(() => A10);
    expect(await probe.verdict(f.client, LIMIT_MB)).toEqual(verdict);
    expect(f.getRange).toHaveBeenCalledTimes(1);
    // Remembered: the next verdict sends nothing.
    expect(await probe.verdict(f.client, LIMIT_MB)).toEqual(verdict);
    expect(f.getRange).toHaveBeenCalledTimes(1);
    expect(f.statFile).toHaveBeenCalledTimes(1);
  });

  const nextCandidate: Array<{ name: string; res: RangeResponse }> = [
    { name: '206 whose total differs from the re-stated size (the file changed in between)', res: partial({ contentRange: 'bytes 0-1/11' }) },
    { name: '206 with a matching Content-Range and a 1-byte body', res: partial({ body: new Uint8Array([1]).buffer as ArrayBuffer }) },
    { name: '206 with a matching Content-Range and a 3-byte body', res: partial({ body: new Uint8Array([1, 2, 3]).buffer as ArrayBuffer }) },
    { name: '206 with a matching Content-Range and an empty body', res: partial({ body: new ArrayBuffer(0) }) },
    { name: '404', res: status(404) },
    { name: '416', res: status(416) },
  ];

  it.each(nextCandidate)('$name -> next candidate; with none left the verdict is unknown and is not remembered', async ({ res }) => {
    const f = oneFile(() => res);
    const probe = probeOf(() => A10);
    expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'unknown' });
    expect(f.getRange).toHaveBeenCalledTimes(1);
    // Unknown is never remembered: the next verdict asks again.
    expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'unknown' });
    expect(f.getRange).toHaveBeenCalledTimes(2);
  });

  it('a total-mismatch candidate falls through to the next candidate, which can give the verdict', async () => {
    const f = fake(
      { 'a.bin': info('a.bin', 10), 'b.bin': info('b.bin', 20) },
      (p) => (p === 'a.bin' ? partial({ contentRange: 'bytes 0-1/11' }) : partial({ contentRange: 'bytes 0-1/20' })),
    );
    const probe = probeOf(() => [{ path: 'a.bin', size: 10 }, { path: 'b.bin', size: 20 }]);
    expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'supported' });
    expect(f.getRange.mock.calls.map((c) => c[0])).toEqual(['a.bin', 'b.bin']);
  });

  it('compares the Content-Range total with the re-stated size, not the size the caller listed', async () => {
    const f = fake({ 'a.bin': info('a.bin', 12) }, () => partial({ contentRange: 'bytes 0-1/12' }));
    const probe = probeOf(() => [{ path: 'a.bin', size: 10 }]);
    expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'supported' });
  });

  describe('412 (If-Match failed)', () => {
    it('the re-stat shows the same ETag -> unsupported (if-match-mismatch), remembered', async () => {
      const f = oneFile(() => status(412));
      const probe = probeOf(() => A10);
      expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'unsupported', reason: 'if-match-mismatch' });
      expect(f.statFile).toHaveBeenCalledTimes(2); // the candidate re-stat and the 412 re-stat
      expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'unsupported', reason: 'if-match-mismatch' });
      expect(f.getRange).toHaveBeenCalledTimes(1);
    });

    it('the re-stat shows another ETag -> next candidate, not remembered', async () => {
      const stats: Array<RemoteFileInfo | null> = [info('a.bin', 10, ETAG), info('a.bin', 10, '"e2"')];
      const f = oneFile(() => status(412));
      f.statFile.mockImplementation(async () => stats.shift() ?? null);
      const probe = probeOf(() => A10);
      expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'unknown' });
      f.statFile.mockImplementation(async () => info('a.bin', 10));
      expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'unsupported', reason: 'if-match-mismatch' });
    });

    it('the re-stat finds the file gone -> next candidate, which can give the verdict', async () => {
      const f = fake(
        { 'a.bin': info('a.bin', 10), 'b.bin': info('b.bin', 20) },
        (p) => (p === 'a.bin' ? status(412) : partial({ contentRange: 'bytes 0-1/20' })),
      );
      const stats = new Map<string, Array<RemoteFileInfo | null>>([
        ['a.bin', [info('a.bin', 10), null]],
        ['b.bin', [info('b.bin', 20)]],
      ]);
      f.statFile.mockImplementation(async (p) => stats.get(p)?.shift() ?? null);
      const probe = probeOf(() => [{ path: 'a.bin', size: 10 }, { path: 'b.bin', size: 20 }]);
      expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'supported' });
    });
  });

  it.each([201, 204, 301, 400, 401, 403, 405, 500, 503])('status %i throws a NetworkError and remembers nothing', async (code) => {
    const f = oneFile(() => status(code));
    const probe = probeOf(() => A10);
    const err = await probe.verdict(f.client, LIMIT_MB).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect(err).toMatchObject({ status: code, body: '', method: 'GET' });
    await expect(probe.verdict(f.client, LIMIT_MB)).rejects.toBeInstanceOf(NetworkError);
    expect(f.getRange).toHaveBeenCalledTimes(2);
  });
});

describe('[SPEC:RQC-5] RangeSupportProbe request and candidates', () => {
  it('sends GET bytes 0-1 with the re-stated strong ETag', async () => {
    const f = fake({ 'a.bin': info('a.bin', 10, '"fresh"') }, () => partial());
    await probeOf(() => A10).verdict(f.client, LIMIT_MB);
    expect(f.statFile).toHaveBeenCalledWith('a.bin');
    expect(f.getRange).toHaveBeenCalledWith('a.bin', 0, 1, '"fresh"');
  });

  it('tries distinct paths, 2 bytes up to the ceiling, smallest first, at most 3', async () => {
    const sizes: Record<string, number> = { d: 400, e: CEILING_BYTES, c: 300, a: 2, b: 5, z1: 1, z0: 0, big: CEILING_BYTES + 1 };
    const stat: Record<string, RemoteFileInfo | null> = {};
    for (const [p, s] of Object.entries(sizes)) stat[p] = info(p, s);
    const f = fake(stat, () => status(404));
    const list: RangeProbeCandidate[] = [
      { path: 'd', size: 400 }, { path: 'e', size: CEILING_BYTES }, { path: 'c', size: 300 }, { path: 'a', size: 2 },
      { path: 'b', size: 5 }, { path: 'z1', size: 1 }, { path: 'z0', size: 0 }, { path: 'big', size: CEILING_BYTES + 1 },
      { path: 'a', size: 2 }, // the same path again
    ];
    expect(await probeOf(() => list).verdict(f.client, LIMIT_MB)).toEqual({ kind: 'unknown' });
    expect(RANGE_PROBE_MAX_CANDIDATES).toBe(3);
    expect(f.getRange.mock.calls.map((c) => c[0])).toEqual(['a', 'b', 'c']);
    expect(f.statFile.mock.calls.map((c) => c[0])).toEqual(['a', 'b', 'c']);
  });

  it('the size range edges: 2 bytes and exactly the ceiling are usable, 1 byte and one byte over are not', async () => {
    const f = fake(
      { lo: info('lo', 2), hi: info('hi', CEILING_BYTES) },
      () => status(404),
    );
    const list: RangeProbeCandidate[] = [
      { path: 'under', size: 1 }, { path: 'lo', size: 2 }, { path: 'hi', size: CEILING_BYTES }, { path: 'over', size: CEILING_BYTES + 1 },
    ];
    await probeOf(() => list).verdict(f.client, LIMIT_MB);
    expect(f.getRange.mock.calls.map((c) => c[0])).toEqual(['lo', 'hi']);
  });

  it('a path listed twice is used once, with the first listed size', async () => {
    const f = fake({ a: info('a', 10) }, () => status(404));
    await probeOf(() => [{ path: 'a', size: 10 }, { path: 'a', size: 20 }]).verdict(f.client, LIMIT_MB);
    expect(f.getRange).toHaveBeenCalledTimes(1);
  });

  describe('each candidate is re-stated; one that is not usable is skipped without a request', () => {
    const skipped: Array<{ name: string; stat: RemoteFileInfo | null }> = [
      { name: 'gone (null)', stat: null },
      { name: 'no ETag', stat: info('a', 10, null) },
      { name: 'an empty ETag', stat: info('a', 10, '') },
      { name: 'a weak ETag', stat: info('a', 10, 'W/"w"') },
      { name: 'now 1 byte', stat: info('a', 1) },
      { name: 'now over the ceiling', stat: info('a', CEILING_BYTES + 1) },
    ];

    it.each(skipped)('$name', async ({ stat }) => {
      const f = fake({ a: stat, b: info('b', 20) }, () => partial({ contentRange: 'bytes 0-1/20' }));
      const probe = probeOf(() => [{ path: 'a', size: 10 }, { path: 'b', size: 20 }]);
      expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'supported' });
      expect(f.getRange.mock.calls.map((c) => c[0])).toEqual(['b']);
    });

    it('a skipped candidate still counts toward the 3 that are tried', async () => {
      const f = fake({ a: null, b: info('b', 20), c: info('c', 30), d: info('d', 40) }, () => status(404));
      const list: RangeProbeCandidate[] = [
        { path: 'a', size: 10 }, { path: 'b', size: 20 }, { path: 'c', size: 30 }, { path: 'd', size: 40 },
      ];
      expect(await probeOf(() => list).verdict(f.client, LIMIT_MB)).toEqual({ kind: 'unknown' });
      expect(f.statFile.mock.calls.map((c) => c[0])).toEqual(['a', 'b', 'c']);
      expect(f.getRange.mock.calls.map((c) => c[0])).toEqual(['b', 'c']);
    });

    it('every candidate unusable -> unknown, not remembered', async () => {
      const f = fake({}, () => partial());
      const probe = probeOf(() => A10);
      expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'unknown' });
      expect(f.getRange).not.toHaveBeenCalled();
      expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'unknown' });
      expect(f.statFile).toHaveBeenCalledTimes(2);
    });
  });

  it('no candidate at all -> unknown without any request, not remembered; a later candidate is picked up', async () => {
    const f = oneFile(() => partial());
    let list: RangeProbeCandidate[] = [];
    const probe = probeOf(() => list);
    expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'unknown' });
    expect(f.statFile).not.toHaveBeenCalled();
    expect(f.getRange).not.toHaveBeenCalled();
    list = A10;
    expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'supported' });
    expect(f.getRange).toHaveBeenCalledTimes(1);
  });

  it('candidates() is read at each probe, so the list may change between sync passes', async () => {
    const f = fake({ a: info('a', 10), b: info('b', 20) }, () => status(404));
    const candidates = doubles.fn<ReadonlyArray<RangeProbeCandidate>, []>();
    candidates.mockReturnValueOnce([{ path: 'a', size: 10 }]).mockReturnValueOnce([{ path: 'b', size: 20 }]);
    const probe = probeOf(candidates);
    await probe.verdict(f.client, LIMIT_MB);
    await probe.verdict(f.client, LIMIT_MB);
    expect(f.getRange.mock.calls.map((c) => c[0])).toEqual(['a', 'b']);
  });
});

describe('[SPEC:RQC-5] RangeSupportProbe memory (per client, markUnsupported, reset)', () => {
  it('a remembered verdict is kept per client instance', async () => {
    const one = oneFile(() => partial());
    const two = oneFile(() => status(200));
    const probe = probeOf(() => A10);
    expect(await probe.verdict(one.client, LIMIT_MB)).toEqual({ kind: 'supported' });
    expect(await probe.verdict(two.client, LIMIT_MB)).toEqual({ kind: 'unsupported', reason: 'no-partial-response' });
    expect(await probe.verdict(one.client, LIMIT_MB)).toEqual({ kind: 'supported' });
    expect(await probe.verdict(two.client, LIMIT_MB)).toEqual({ kind: 'unsupported', reason: 'no-partial-response' });
    expect(one.getRange).toHaveBeenCalledTimes(1);
    expect(two.getRange).toHaveBeenCalledTimes(1);
  });

  it('a remembered verdict needs no candidate and does not read candidates()', async () => {
    const f = oneFile(() => partial());
    const candidates = doubles.fn<ReadonlyArray<RangeProbeCandidate>, []>(() => A10);
    const probe = probeOf(candidates);
    await probe.verdict(f.client, LIMIT_MB);
    candidates.mockClear();
    expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'supported' });
    expect(candidates).not.toHaveBeenCalled();
  });

  it('the remembered verdict is returned whatever the ceiling of the later call', async () => {
    const f = oneFile(() => partial());
    const probe = probeOf(() => A10);
    await probe.verdict(f.client, LIMIT_MB);
    expect(await probe.verdict(f.client, 0.0005)).toEqual({ kind: 'supported' });
    expect(f.getRange).toHaveBeenCalledTimes(1);
  });

  it('markUnsupported records a verdict that verdict() then returns without a request', async () => {
    const f = oneFile(() => partial());
    const probe = probeOf(() => A10);
    probe.markUnsupported(f.client, 'content-range-mismatch');
    expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'unsupported', reason: 'content-range-mismatch' });
    expect(f.statFile).not.toHaveBeenCalled();
    expect(f.getRange).not.toHaveBeenCalled();
  });

  it('markUnsupported replaces a remembered supported verdict (a failure found mid-transfer)', async () => {
    const f = oneFile(() => partial());
    const probe = probeOf(() => A10);
    expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'supported' });
    probe.markUnsupported(f.client, 'if-match-mismatch');
    expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'unsupported', reason: 'if-match-mismatch' });
  });

  it('markUnsupported affects only the client it was given', async () => {
    const one = oneFile(() => partial());
    const two = oneFile(() => partial());
    const probe = probeOf(() => A10);
    probe.markUnsupported(one.client, 'content-encoding');
    expect(await probe.verdict(two.client, LIMIT_MB)).toEqual({ kind: 'supported' });
  });

  it('reset() forgets supported and unsupported verdicts, and the next verdict sends the probe again', async () => {
    let res: RangeResponse = partial();
    const f = oneFile(() => res);
    const probe = probeOf(() => A10);
    expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'supported' });
    probe.reset();
    res = status(200);
    expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'unsupported', reason: 'no-partial-response' });
    expect(f.getRange).toHaveBeenCalledTimes(2);
    probe.reset();
    res = partial();
    expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'supported' });
    expect(f.getRange).toHaveBeenCalledTimes(3);
  });

  it('reset() also forgets a markUnsupported verdict', async () => {
    const f = oneFile(() => partial());
    const probe = probeOf(() => A10);
    probe.markUnsupported(f.client, 'content-encoding');
    probe.reset();
    expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'supported' });
    expect(f.getRange).toHaveBeenCalledTimes(1);
  });

  it('reset() applies to every client', async () => {
    const one = oneFile(() => partial());
    const two = oneFile(() => partial());
    const probe = probeOf(() => A10);
    await probe.verdict(one.client, LIMIT_MB);
    await probe.verdict(two.client, LIMIT_MB);
    probe.reset();
    await probe.verdict(one.client, LIMIT_MB);
    await probe.verdict(two.client, LIMIT_MB);
    expect(one.getRange).toHaveBeenCalledTimes(2);
    expect(two.getRange).toHaveBeenCalledTimes(2);
  });

  it('an answer that arrives after reset() is not remembered for the new sync', async () => {
    let release: (r: RangeResponse) => void = () => undefined;
    const late = new Promise<RangeResponse>((resolve) => { release = resolve; });
    let first = true;
    const f = oneFile(() => {
      if (first) { first = false; return late; }
      return status(200);
    });
    const probe = probeOf(() => A10);
    const pending = probe.verdict(f.client, LIMIT_MB);
    await flush();
    probe.reset();
    release(partial());
    expect(await pending).toEqual({ kind: 'supported' });
    // The new sync probes for itself.
    expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'unsupported', reason: 'no-partial-response' });
    expect(f.getRange).toHaveBeenCalledTimes(2);
  });

  it('a supported answer that arrives after markUnsupported does not undo the unsupported verdict', async () => {
    let release: (r: RangeResponse) => void = () => undefined;
    const late = new Promise<RangeResponse>((resolve) => { release = resolve; });
    const f = oneFile(() => late);
    const probe = probeOf(() => A10);
    const pending = probe.verdict(f.client, LIMIT_MB);
    await flush();
    probe.markUnsupported(f.client, 'content-range-mismatch');
    release(partial());
    expect(await pending).toEqual({ kind: 'unsupported', reason: 'content-range-mismatch' });
    expect(await probe.verdict(f.client, LIMIT_MB)).toEqual({ kind: 'unsupported', reason: 'content-range-mismatch' });
    expect(f.getRange).toHaveBeenCalledTimes(1);
  });
});

describe('[SPEC:RQC-5] RangeSupportProbe debug log', () => {
  function logged(logger: { log: Mock }): string[] {
    return logger.log.mock.calls.map((c) => c[0] as string);
  }

  it.each([
    { name: 'supported', res: partial(), line: 'range: probe a.bin → supported' },
    { name: 'no-partial-response', res: status(200), line: 'range: probe a.bin → unsupported(no-partial-response)' },
    { name: 'content-encoding', res: partial({ contentEncoding: 'gzip' }), line: 'range: probe a.bin → unsupported(content-encoding)' },
    { name: 'content-range-mismatch', res: partial({ contentRange: null }), line: 'range: probe a.bin → unsupported(content-range-mismatch)' },
    { name: 'if-match-mismatch', res: status(412), line: 'range: probe a.bin → unsupported(if-match-mismatch)' },
  ])('a verdict is logged: $name', async ({ res, line }) => {
    const logger = { log: doubles.fn() };
    const f = oneFile(() => res);
    await probeOf(() => A10, logger).verdict(f.client, LIMIT_MB);
    expect(logged(logger)).toEqual([line]);
  });

  it('a candidate that moves on is logged with its status, and so is the unknown that follows', async () => {
    const logger = { log: doubles.fn() };
    const f = oneFile(() => status(404));
    await probeOf(() => A10, logger).verdict(f.client, LIMIT_MB);
    expect(logged(logger)).toEqual(['range: probe a.bin → next(404)', 'range: probe unknown (no candidate)']);
  });

  it('a 206 that moves on is logged as next(206); a 412 that moves on as next(412)', async () => {
    const logger = { log: doubles.fn() };
    const f = fake(
      { a: info('a', 10), b: info('b', 20) },
      (p) => (p === 'a' ? partial({ contentRange: 'bytes 0-1/11' }) : status(412)),
    );
    f.statFile.mockImplementation(async (p) => (p === 'b' && f.getRange.mock.calls.length > 1 ? info('b', 20, '"e2"') : info(p, p === 'a' ? 10 : 20)));
    await probeOf(() => [{ path: 'a', size: 10 }, { path: 'b', size: 20 }], logger).verdict(f.client, LIMIT_MB);
    expect(logged(logger)).toEqual([
      'range: probe a → next(206)',
      'range: probe b → next(412)',
      'range: probe unknown (no candidate)',
    ]);
  });

  it('no candidate is logged as unknown; a skipped candidate and a remembered verdict log nothing', async () => {
    const logger = { log: doubles.fn() };
    const f = oneFile(() => partial());
    const probe = probeOf(() => [], logger);
    await probe.verdict(f.client, LIMIT_MB);
    expect(logged(logger)).toEqual(['range: probe unknown (no candidate)']);

    const logger2 = { log: doubles.fn() };
    const g = fake({ a: null, b: info('b', 20) }, () => partial({ contentRange: 'bytes 0-1/20' }));
    const probe2 = probeOf(() => [{ path: 'a', size: 10 }, { path: 'b', size: 20 }], logger2);
    await probe2.verdict(g.client, LIMIT_MB);
    await probe2.verdict(g.client, LIMIT_MB);
    expect(logged(logger2)).toEqual(['range: probe b → supported']);
  });

  it('works without a logger', async () => {
    const f = oneFile(() => partial());
    await expect(probeOf(() => A10).verdict(f.client, LIMIT_MB)).resolves.toEqual({ kind: 'supported' });
  });
});
