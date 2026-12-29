// [SPEC:RQC-6] The range GET of the network layer (docs/spec.md §9.4b): getRange() on both IWebDAVClient implementations
// sends Range + If-Match + Accept-Encoding: identity, never throws on an HTTP status, and hands the body back only for a 206.
import { requestUrl } from 'obsidian';
import { describe, it, expect, beforeEach, doubles, type Mock } from '../../testkit';
import { NO_CACHE_HEADERS } from '../../../src/network/noCacheHeaders';
import { NextcloudClient } from '../../../src/network/NextcloudClient';
import { StandardWebDAVClient } from '../../../src/network/StandardWebDAVClient';
import type { IWebDAVClient, RangeResponse } from '../../../src/network/IWebDAVClient';
import { headerValue, rangeRequestHeaders, toRangeResponse } from '../../../src/network/rangeRequest';
import { DEFAULT_SETTINGS, DavSyncSettings } from '../../../src/types';

const mockRequestUrl = requestUrl as unknown as Mock;

const settings: DavSyncSettings = {
  ...DEFAULT_SETTINGS,
  serverUrl: 'https://nc/remote.php/dav/files/alice/',
  username: 'alice',
  deviceId: 'dev-1234',
};

const AUTH = `Basic ${btoa('alice:pw')}`;

const bytes = (...values: number[]): ArrayBuffer => new Uint8Array(values).buffer;

// A requestUrl response whose arrayBuffer getter counts the reads, so "never read for a non-206" is observable.
function trackedResponse(status: number, headers: Record<string, string>, body: ArrayBuffer) {
  const reads = { count: 0 };
  const response = {
    status,
    headers,
    text: '',
    json: {},
    get arrayBuffer(): ArrayBuffer {
      reads.count += 1;
      return body;
    },
  };
  return { response, reads };
}

describe('[SPEC:RQC-6] headerValue', () => {
  it('[SPEC:RQC-6] finds a header whatever the case of its name', () => {
    expect(headerValue({ 'content-range': 'bytes 0-1/10' }, 'Content-Range')).toBe('bytes 0-1/10');
    expect(headerValue({ 'CONTENT-RANGE': 'bytes 0-1/10' }, 'content-range')).toBe('bytes 0-1/10');
    expect(headerValue({ 'Content-Range': 'bytes 0-1/10' }, 'CONTENT-RANGE')).toBe('bytes 0-1/10');
  });

  it('[SPEC:RQC-6] trims the surrounding whitespace of the value', () => {
    expect(headerValue({ 'Content-Encoding': '  gzip \t' }, 'content-encoding')).toBe('gzip');
  });

  it('[SPEC:RQC-6] is null when the header is absent, empty, blank or the headers are undefined', () => {
    expect(headerValue({}, 'Content-Range')).toBeNull();
    expect(headerValue({ 'Content-Range': '' }, 'Content-Range')).toBeNull();
    expect(headerValue({ 'Content-Range': '   ' }, 'Content-Range')).toBeNull();
    expect(headerValue({ Other: 'x' }, 'Content-Range')).toBeNull();
    expect(headerValue(undefined, 'Content-Range')).toBeNull();
  });
});

describe('[SPEC:RQC-6] rangeRequestHeaders', () => {
  it('[SPEC:RQC-6] carries Authorization, Range, a quoted If-Match, Accept-Encoding: identity and NO_CACHE_HEADERS', () => {
    expect(rangeRequestHeaders(AUTH, 1048, 2095, 'abc123')).toEqual({
      Authorization: AUTH,
      Range: 'bytes=1048-2095',
      'If-Match': '"abc123"',
      'Accept-Encoding': 'identity',
      ...NO_CACHE_HEADERS,
    });
  });

  it('[SPEC:RQC-6] re-quotes the ETag: quotes already present are stripped and re-added exactly once', () => {
    expect(rangeRequestHeaders(AUTH, 0, 1, '"abc123"')['If-Match']).toBe('"abc123"');
    expect(rangeRequestHeaders(AUTH, 0, 1, 'abc123')['If-Match']).toBe('"abc123"');
    expect(rangeRequestHeaders(AUTH, 0, 1, '"abc123')['If-Match']).toBe('"abc123"');
    expect(rangeRequestHeaders(AUTH, 0, 1, 'abc123"')['If-Match']).toBe('"abc123"');
  });

  it('[SPEC:RQC-6] formats Range as bytes=<start>-<end> with an inclusive end', () => {
    expect(rangeRequestHeaders(AUTH, 0, 1, 'e').Range).toBe('bytes=0-1');
    expect(rangeRequestHeaders(AUTH, 5, 5, 'e').Range).toBe('bytes=5-5');
    expect(rangeRequestHeaders(AUTH, 10485760, 11534335, 'e').Range).toBe('bytes=10485760-11534335');
  });
});

describe('[SPEC:RQC-6] toRangeResponse', () => {
  it('[SPEC:RQC-6] returns the body, Content-Range and Content-Encoding of a 206', () => {
    const body = bytes(1, 2, 3);
    const { response } = trackedResponse(206, { 'content-range': ' bytes 0-2/10 ', 'Content-Encoding': 'identity' }, body);
    const out: RangeResponse = toRangeResponse(response);
    expect(out.status).toBe(206);
    expect(out.body).toBe(body);
    expect(out.contentRange).toBe('bytes 0-2/10');
    expect(out.contentEncoding).toBe('identity');
  });

  it('[SPEC:RQC-6] reports absent Content-Range and Content-Encoding as null', () => {
    const { response } = trackedResponse(206, {}, bytes(9));
    const out = toRangeResponse(response);
    expect(out.contentRange).toBeNull();
    expect(out.contentEncoding).toBeNull();
  });

  it.each([200, 412, 404, 416, 500, 301, 204])(
    '[SPEC:RQC-6] status %i yields an empty body and the arrayBuffer is never read',
    (status) => {
      const { response, reads } = trackedResponse(status, { 'Content-Range': 'bytes */10' }, bytes(1, 2, 3, 4));
      const out = toRangeResponse(response);
      expect(out.status).toBe(status);
      expect(out.body).toBeInstanceOf(ArrayBuffer);
      expect(out.body.byteLength).toBe(0);
      expect(reads.count).toBe(0);
    },
  );

  it('[SPEC:RQC-6] still reports the headers of a non-206 (a 416 carries Content-Range: bytes */size)', () => {
    const { response } = trackedResponse(416, { 'content-range': 'bytes */10', 'content-encoding': 'gzip' }, bytes());
    const out = toRangeResponse(response);
    expect(out.contentRange).toBe('bytes */10');
    expect(out.contentEncoding).toBe('gzip');
  });

  it('[SPEC:RQC-6] reads the arrayBuffer of a 206 exactly once', () => {
    const { response, reads } = trackedResponse(206, {}, bytes(1));
    toRangeResponse(response);
    expect(reads.count).toBe(1);
  });
});

const IMPLEMENTATIONS: ReadonlyArray<[string, () => IWebDAVClient]> = [
  ['NextcloudClient', () => new NextcloudClient(settings, () => 'pw', 'Vault')],
  ['StandardWebDAVClient', () => new StandardWebDAVClient(settings, () => 'pw', 'Vault')],
];

describe.each(IMPLEMENTATIONS)('[SPEC:RQC-6] %s.getRange', (_name, make) => {
  beforeEach(() => mockRequestUrl.mockReset());

  it('[SPEC:RQC-6] sends a GET to the same URL as downloadFile with the range headers and throw: false', async () => {
    mockRequestUrl.mockResolvedValueOnce({ status: 200, text: '', json: {}, arrayBuffer: new ArrayBuffer(0), headers: {} });
    await make().downloadFile('Notes/a.md');
    const downloadUrl = mockRequestUrl.mock.calls[0][0].url as string;

    mockRequestUrl.mockReset();
    mockRequestUrl.mockResolvedValueOnce({ status: 206, text: '', json: {}, arrayBuffer: bytes(7), headers: {} });
    await make().getRange('Notes/a.md', 1048, 2095, '"etag-1"');

    expect(mockRequestUrl).toHaveBeenCalledTimes(1);
    const call = mockRequestUrl.mock.calls[0][0];
    expect(call.method).toBe('GET');
    expect(call.url).toBe(downloadUrl);
    expect(call.throw).toBe(false);
    expect(call.headers).toEqual({
      Authorization: AUTH,
      Range: 'bytes=1048-2095',
      'If-Match': '"etag-1"',
      'Accept-Encoding': 'identity',
      ...NO_CACHE_HEADERS,
    });
  });

  it('[SPEC:RQC-6] re-quotes an ETag that arrives without quotes', async () => {
    mockRequestUrl.mockResolvedValueOnce({ status: 206, text: '', json: {}, arrayBuffer: bytes(7), headers: {} });
    await make().getRange('a.md', 0, 1, 'plain-etag');
    expect(mockRequestUrl.mock.calls[0][0].headers['If-Match']).toBe('"plain-etag"');
  });

  it('[SPEC:RQC-6] returns the body, status and headers of a 206 (headers read case-insensitively)', async () => {
    const body = bytes(1, 2, 3, 4);
    mockRequestUrl.mockResolvedValueOnce({
      status: 206, text: '', json: {}, arrayBuffer: body,
      headers: { 'content-range': 'bytes 0-3/100', 'CONTENT-ENCODING': 'identity' },
    });
    const out = await make().getRange('a.md', 0, 3, 'e');
    expect(out.status).toBe(206);
    expect(out.body).toBe(body);
    expect(out.contentRange).toBe('bytes 0-3/100');
    expect(out.contentEncoding).toBe('identity');
  });

  it.each([200, 412, 404, 416, 500])(
    '[SPEC:RQC-6] status %i resolves with an empty body, does not throw and never reads the arrayBuffer',
    async (status) => {
      const { response, reads } = trackedResponse(status, {}, bytes(1, 2, 3));
      mockRequestUrl.mockResolvedValueOnce(response);
      const out = await make().getRange('a.md', 0, 1, 'e');
      expect(out.status).toBe(status);
      expect(out.body.byteLength).toBe(0);
      expect(reads.count).toBe(0);
      expect(mockRequestUrl).toHaveBeenCalledTimes(1);
    },
  );

  it('[SPEC:RQC-6] a requestUrl rejection propagates unchanged (after the read-only retries)', async () => {
    doubles.useFakeTimers();
    try {
      const boom = new Error('net::ERR_CONNECTION_RESET');
      mockRequestUrl.mockImplementation(() => Promise.reject(boom));
      const promise = make().getRange('a.md', 0, 1, 'e');
      promise.catch(() => undefined);
      await doubles.advanceTimersByTimeAsync(1000);
      await doubles.advanceTimersByTimeAsync(2000);
      await expect(promise).rejects.toBe(boom);
    } finally {
      doubles.useRealTimers();
    }
  });
});
