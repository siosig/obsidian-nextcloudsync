import { describe, it, expect, doubles, type Mock } from '../../testkit';
import { Notice } from '../support/obsidian';
import { ChunkedUploadStrategy } from '../../../src/sync/upload/ChunkedUploadStrategy';
import { SimpleUploadStrategy } from '../../../src/sync/upload/SimpleUploadStrategy';
import { UploadConfig } from '../../../src/sync/upload/IUploadStrategy';
import { FeatureUnsupportedError, NetworkError, PreconditionFailedError } from '../../../src/types';
import { IWebDAVClient } from '../../../src/network/IWebDAVClient';

interface FakeClient {
  uploadFile: Mock;
  uploadChunked: Mock;
}

function fakeClient(): FakeClient {
  return {
    uploadFile: doubles.fn().mockResolvedValue(undefined),
    uploadChunked: doubles.fn().mockResolvedValue(undefined),
  };
}

function uploadConfig(over: { maxFileSizeMB?: number; maxRequestSizeMB?: number; uploadChunkThresholdMB?: number }): UploadConfig {
  const max = over.maxFileSizeMB ?? 0;
  const ceiling = over.maxRequestSizeMB ?? 0;
  return { maxFileSizeMB: () => max, maxRequestSizeMB: () => ceiling, uploadChunkThresholdMB: over.uploadChunkThresholdMB ?? 50 };
}

const data = new ArrayBuffer(10); // about 9.5e-6 MB

// Request ceiling of 0.001 MB = floor(0.001 x 1048576) = 1048 bytes, so a chunk is 1048 bytes.
const CEILING_MB = 0.001;
const CEILING_BYTES = 1048;
const overCeiling = new ArrayBuffer(2000); // above the ceiling, far below any chunk threshold
const underCeiling = new ArrayBuffer(CEILING_BYTES); // at or under the ceiling

describe('ChunkedUploadStrategy', () => {
  it('[SPEC:OSN-1] skips files larger than maxFileSizeMB without a notice', async () => {
    Notice.instances.length = 0;
    const client = fakeClient();
    const s = new ChunkedUploadStrategy(uploadConfig({ maxFileSizeMB: 0.0000001 }));
    const outcome = await s.upload(client as unknown as IWebDAVClient, 'big.bin', data);
    expect(outcome).toBe('skipped');
    expect(client.uploadFile).not.toHaveBeenCalled();
    expect(client.uploadChunked).not.toHaveBeenCalled();
    expect(Notice.instances.length).toBe(0);
  });

  it('uses chunked upload above the chunk threshold', async () => {
    const client = fakeClient();
    const s = new ChunkedUploadStrategy(uploadConfig({ uploadChunkThresholdMB: 0.0000001, maxFileSizeMB: 100 }));
    const outcome = await s.upload(client as unknown as IWebDAVClient, 'mid.bin', data);
    expect(outcome).toBe('uploaded');
    expect(client.uploadChunked).toHaveBeenCalledTimes(1);
    expect(client.uploadFile).not.toHaveBeenCalled();
  });

  it('uses a single PUT below the chunk threshold', async () => {
    const client = fakeClient();
    const s = new ChunkedUploadStrategy(uploadConfig({ uploadChunkThresholdMB: 100, maxFileSizeMB: 1000 }));
    const outcome = await s.upload(client as unknown as IWebDAVClient, 'small.md', data);
    expect(outcome).toBe('uploaded');
    expect(client.uploadFile).toHaveBeenCalledTimes(1);
    expect(client.uploadChunked).not.toHaveBeenCalled();
  });

  it('falls back to single PUT when chunked upload fails', async () => {
    const client = fakeClient();
    client.uploadChunked.mockRejectedValueOnce(new NetworkError(500, 'boom'));
    const s = new ChunkedUploadStrategy(uploadConfig({ uploadChunkThresholdMB: 0.0000001, maxFileSizeMB: 100 }));
    const outcome = await s.upload(client as unknown as IWebDAVClient, 'mid.bin', data);
    expect(outcome).toBe('uploaded');
    expect(client.uploadChunked).toHaveBeenCalledTimes(1);
    expect(client.uploadFile).toHaveBeenCalledTimes(1);
  });

  it('[SPEC:CT-5] passes mtime and ctime to uploadChunked in the options', async () => {
    const client = fakeClient();
    const s = new ChunkedUploadStrategy(uploadConfig({ uploadChunkThresholdMB: 0.0000001, maxFileSizeMB: 100 }));
    await s.upload(client as unknown as IWebDAVClient, 'mid.bin', data, 1234, { ctime: 99, precomputedSha256: 'abc' });
    expect(client.uploadChunked).toHaveBeenCalledWith('mid.bin', data, 10 * 1024 * 1024, { ctime: 99, precomputedSha256: 'abc', mtime: 1234 });
  });

  it('[SPEC:CT-5] keeps ctime in the options when falling back to a single PUT', async () => {
    const client = fakeClient();
    client.uploadChunked.mockRejectedValueOnce(new NetworkError(500, 'boom'));
    const s = new ChunkedUploadStrategy(uploadConfig({ uploadChunkThresholdMB: 0.0000001, maxFileSizeMB: 100 }));
    await s.upload(client as unknown as IWebDAVClient, 'mid.bin', data, 1234, { ctime: 99 });
    expect(client.uploadFile).toHaveBeenCalledWith('mid.bin', data, 1234, { ctime: 99 });
  });

  it('[SPEC:CT-5] keeps ctime in the options for a single PUT below the threshold', async () => {
    const client = fakeClient();
    const s = new ChunkedUploadStrategy(uploadConfig({ uploadChunkThresholdMB: 100, maxFileSizeMB: 1000 }));
    await s.upload(client as unknown as IWebDAVClient, 'small.md', data, 1234, { ctime: 99 });
    expect(client.uploadFile).toHaveBeenCalledWith('small.md', data, 1234, { ctime: 99 });
  });
});

describe('[SPEC:RQC-18] ChunkedUploadStrategy over the request ceiling', () => {
  it('chunks a body over the ceiling even below the chunk threshold', async () => {
    const client = fakeClient();
    const s = new ChunkedUploadStrategy(uploadConfig({ uploadChunkThresholdMB: 100, maxRequestSizeMB: CEILING_MB }));
    const outcome = await s.upload(client as unknown as IWebDAVClient, 'big.bin', overCeiling);
    expect(outcome).toBe('uploaded');
    expect(client.uploadChunked).toHaveBeenCalledTimes(1);
    expect(client.uploadFile).not.toHaveBeenCalled();
  });

  it('uses min(10 MiB, ceiling) as the chunk size and forwards the options and mtime', async () => {
    const client = fakeClient();
    const s = new ChunkedUploadStrategy(uploadConfig({ uploadChunkThresholdMB: 100, maxRequestSizeMB: CEILING_MB }));
    await s.upload(client as unknown as IWebDAVClient, 'big.bin', overCeiling, 1234, { ctime: 99, ifMatchEtag: '"e1"' });
    expect(client.uploadChunked).toHaveBeenCalledWith('big.bin', overCeiling, CEILING_BYTES, { ctime: 99, ifMatchEtag: '"e1"', mtime: 1234 });
  });

  it('caps the chunk size at 10 MiB when the ceiling is larger', async () => {
    const client = fakeClient();
    const body = new ArrayBuffer(12 * 1024 * 1024);
    const s = new ChunkedUploadStrategy(uploadConfig({ uploadChunkThresholdMB: 100, maxRequestSizeMB: 11 }));
    await s.upload(client as unknown as IWebDAVClient, 'big.bin', body);
    expect(client.uploadChunked).toHaveBeenCalledWith('big.bin', body, 10 * 1024 * 1024, { mtime: undefined });
  });

  it('uses a 1-byte chunk, never 0, for a ceiling below one byte', async () => {
    const client = fakeClient();
    const s = new ChunkedUploadStrategy(uploadConfig({ uploadChunkThresholdMB: 100, maxRequestSizeMB: 0.0000001 }));
    await s.upload(client as unknown as IWebDAVClient, 'big.bin', data);
    expect(client.uploadChunked).toHaveBeenCalledWith('big.bin', data, 1, { mtime: undefined });
  });

  it('returns ceiling-unsupported when chunked upload is unavailable, without a single PUT', async () => {
    const client = fakeClient();
    client.uploadChunked.mockRejectedValueOnce(new FeatureUnsupportedError('chunked-upload'));
    const s = new ChunkedUploadStrategy(uploadConfig({ uploadChunkThresholdMB: 100, maxRequestSizeMB: CEILING_MB }));
    const outcome = await s.upload(client as unknown as IWebDAVClient, 'big.bin', overCeiling);
    expect(outcome).toBe('ceiling-unsupported');
    expect(client.uploadChunked).toHaveBeenCalledTimes(1);
    expect(client.uploadFile).not.toHaveBeenCalled();
  });

  it('rethrows a NetworkError and never falls back to a single PUT', async () => {
    const client = fakeClient();
    const failure = new NetworkError(500, 'boom');
    client.uploadChunked.mockRejectedValueOnce(failure);
    const s = new ChunkedUploadStrategy(uploadConfig({ uploadChunkThresholdMB: 100, maxRequestSizeMB: CEILING_MB }));
    await expect(s.upload(client as unknown as IWebDAVClient, 'big.bin', overCeiling)).rejects.toBe(failure);
    expect(client.uploadFile).not.toHaveBeenCalled();
  });

  it('rethrows a PreconditionFailedError and never falls back to a single PUT', async () => {
    const client = fakeClient();
    const failure = new PreconditionFailedError('big.bin');
    client.uploadChunked.mockRejectedValueOnce(failure);
    const s = new ChunkedUploadStrategy(uploadConfig({ uploadChunkThresholdMB: 100, maxRequestSizeMB: CEILING_MB }));
    await expect(s.upload(client as unknown as IWebDAVClient, 'big.bin', overCeiling, undefined, { ifMatchEtag: '"e1"' })).rejects.toBe(failure);
    expect(client.uploadFile).not.toHaveBeenCalled();
  });

  it('skips for maxFileSizeMB first, before the ceiling is looked at', async () => {
    const client = fakeClient();
    const s = new ChunkedUploadStrategy(uploadConfig({ maxFileSizeMB: 0.000001, maxRequestSizeMB: CEILING_MB, uploadChunkThresholdMB: 100 }));
    const outcome = await s.upload(client as unknown as IWebDAVClient, 'big.bin', overCeiling);
    expect(outcome).toBe('skipped');
    expect(client.uploadChunked).not.toHaveBeenCalled();
    expect(client.uploadFile).not.toHaveBeenCalled();
  });

  it('keeps a single PUT for a body at or under the ceiling below the chunk threshold', async () => {
    const client = fakeClient();
    const s = new ChunkedUploadStrategy(uploadConfig({ uploadChunkThresholdMB: 100, maxRequestSizeMB: CEILING_MB }));
    const outcome = await s.upload(client as unknown as IWebDAVClient, 'small.md', underCeiling);
    expect(outcome).toBe('uploaded');
    expect(client.uploadFile).toHaveBeenCalledTimes(1);
    expect(client.uploadChunked).not.toHaveBeenCalled();
  });

  it('keeps the threshold path and the PUT fallback for a body at or under the ceiling', async () => {
    const client = fakeClient();
    client.uploadChunked.mockRejectedValueOnce(new NetworkError(500, 'boom'));
    const s = new ChunkedUploadStrategy(uploadConfig({ uploadChunkThresholdMB: 0.0000001, maxRequestSizeMB: CEILING_MB }));
    const outcome = await s.upload(client as unknown as IWebDAVClient, 'mid.bin', underCeiling);
    expect(outcome).toBe('uploaded');
    expect(client.uploadChunked).toHaveBeenCalledTimes(1);
    expect(client.uploadFile).toHaveBeenCalledTimes(1);
  });

  it('treats a ceiling of 0 as no ceiling', async () => {
    const client = fakeClient();
    const s = new ChunkedUploadStrategy(uploadConfig({ uploadChunkThresholdMB: 100, maxRequestSizeMB: 0 }));
    const outcome = await s.upload(client as unknown as IWebDAVClient, 'big.bin', overCeiling);
    expect(outcome).toBe('uploaded');
    expect(client.uploadFile).toHaveBeenCalledTimes(1);
    expect(client.uploadChunked).not.toHaveBeenCalled();
  });
});

describe('[SPEC:OSN-1] SimpleUploadStrategy', () => {
  it('skips files larger than maxFileSizeMB without a notice', async () => {
    Notice.instances.length = 0;
    const client = fakeClient();
    const s = new SimpleUploadStrategy(uploadConfig({ maxFileSizeMB: 0.0000001 }));
    const outcome = await s.upload(client as unknown as IWebDAVClient, 'big.bin', data);
    expect(outcome).toBe('skipped');
    expect(client.uploadFile).not.toHaveBeenCalled();
    expect(Notice.instances.length).toBe(0);
  });
});

describe('[SPEC:RQC-18] SimpleUploadStrategy over the request ceiling', () => {
  it('returns ceiling-unsupported for a body over the ceiling without a PUT', async () => {
    const client = fakeClient();
    const s = new SimpleUploadStrategy(uploadConfig({ maxRequestSizeMB: CEILING_MB }));
    const outcome = await s.upload(client as unknown as IWebDAVClient, 'big.bin', overCeiling);
    expect(outcome).toBe('ceiling-unsupported');
    expect(client.uploadFile).not.toHaveBeenCalled();
    expect(client.uploadChunked).not.toHaveBeenCalled();
  });

  it('skips for maxFileSizeMB first, before the ceiling is looked at', async () => {
    const client = fakeClient();
    const s = new SimpleUploadStrategy(uploadConfig({ maxFileSizeMB: 0.000001, maxRequestSizeMB: CEILING_MB }));
    const outcome = await s.upload(client as unknown as IWebDAVClient, 'big.bin', overCeiling);
    expect(outcome).toBe('skipped');
    expect(client.uploadFile).not.toHaveBeenCalled();
  });

  it('uploads a body at or under the ceiling with a single PUT', async () => {
    const client = fakeClient();
    const s = new SimpleUploadStrategy(uploadConfig({ maxRequestSizeMB: CEILING_MB }));
    const outcome = await s.upload(client as unknown as IWebDAVClient, 'small.md', underCeiling, 1234, { ctime: 99 });
    expect(outcome).toBe('uploaded');
    expect(client.uploadFile).toHaveBeenCalledWith('small.md', underCeiling, 1234, { ctime: 99 });
  });

  it('treats a ceiling of 0 as no ceiling', async () => {
    const client = fakeClient();
    const s = new SimpleUploadStrategy(uploadConfig({ maxRequestSizeMB: 0 }));
    const outcome = await s.upload(client as unknown as IWebDAVClient, 'big.bin', overCeiling);
    expect(outcome).toBe('uploaded');
    expect(client.uploadFile).toHaveBeenCalledTimes(1);
  });
});
