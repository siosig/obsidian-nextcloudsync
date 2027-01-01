import { describe, it, expect } from '../../testkit';
import {
  CEILING_CHUNK_MAX_BYTES,
  RANGE_BLOCK_MAX_BYTES,
  chunkedUploadChunkBytes,
  exceedsRequestCeiling,
  isStrongEtag,
  rangeBlockBytes,
} from '../../../src/util/limits';

const MIB = 1048576;
// The layer-a ceiling: floor(0.001 * MiB) = 1048 bytes.
const TINY_MB = 0.001;
const TINY_BYTES = 1048;

describe('[SPEC:RQC-3] request ceiling constants', () => {
  it('[SPEC:RQC-3] the range block is 1 MiB and the ceiling chunk is 10 MiB', () => {
    expect(RANGE_BLOCK_MAX_BYTES).toBe(MIB);
    expect(CEILING_CHUNK_MAX_BYTES).toBe(10 * MIB);
  });
});

describe('[SPEC:RQC-3] exceedsRequestCeiling', () => {
  it.each([0, -1, -0.5, -1000])('[SPEC:RQC-3] ceiling %p means no ceiling', (ceiling) => {
    expect(exceedsRequestCeiling(0, ceiling)).toBe(false);
    expect(exceedsRequestCeiling(1, ceiling)).toBe(false);
    expect(exceedsRequestCeiling(Number.MAX_SAFE_INTEGER, ceiling)).toBe(false);
  });

  it.each([1, 20, 100])('[SPEC:RQC-3] a whole-MB ceiling of %p MB: equal is allowed, one more byte exceeds', (mb) => {
    expect(exceedsRequestCeiling(mb * MIB - 1, mb)).toBe(false);
    expect(exceedsRequestCeiling(mb * MIB, mb)).toBe(false);
    expect(exceedsRequestCeiling(mb * MIB + 1, mb)).toBe(true);
  });

  it('[SPEC:RQC-3] a fractional ceiling is compared at floor(ceiling * MiB) bytes', () => {
    expect(Math.floor(TINY_MB * MIB)).toBe(TINY_BYTES);
    expect(exceedsRequestCeiling(TINY_BYTES - 1, TINY_MB)).toBe(false);
    expect(exceedsRequestCeiling(TINY_BYTES, TINY_MB)).toBe(false);
    expect(exceedsRequestCeiling(TINY_BYTES + 1, TINY_MB)).toBe(true);
  });

  it('[SPEC:RQC-3] a fractional ceiling that is an exact byte count behaves the same at the boundary', () => {
    const bytes = Math.floor(1.5 * MIB);
    expect(exceedsRequestCeiling(bytes, 1.5)).toBe(false);
    expect(exceedsRequestCeiling(bytes + 1, 1.5)).toBe(true);
  });

  it('[SPEC:RQC-3] an empty body never exceeds a positive ceiling', () => {
    expect(exceedsRequestCeiling(0, TINY_MB)).toBe(false);
    expect(exceedsRequestCeiling(0, 1)).toBe(false);
  });
});

describe('[SPEC:RQC-3] rangeBlockBytes', () => {
  it('[SPEC:RQC-3] the layer-a ceiling gives a 1048-byte block', () => {
    expect(rangeBlockBytes(TINY_MB)).toBe(TINY_BYTES);
  });

  it.each([1, 2, 20, 100, 1000])('[SPEC:RQC-3] a ceiling of %p MB is capped at the 1 MiB block', (mb) => {
    expect(rangeBlockBytes(mb)).toBe(MIB);
  });

  it('[SPEC:RQC-3] a ceiling below 1 MiB bounds the block at floor(ceiling * MiB)', () => {
    expect(rangeBlockBytes(0.5)).toBe(MIB / 2);
  });

  it('[SPEC:RQC-3] the block never drops below 2 bytes (a 1-byte range is answered whole)', () => {
    expect(rangeBlockBytes(0.0000001)).toBe(2);
    expect(rangeBlockBytes(1 / MIB)).toBe(2);
  });

  it.each([0, -1])('[SPEC:RQC-3] a no-ceiling value %p returns the lower bound', (mb) => {
    expect(rangeBlockBytes(mb)).toBe(2);
  });
});

describe('[SPEC:RQC-3] chunkedUploadChunkBytes', () => {
  it('[SPEC:RQC-3] the layer-a ceiling gives a 1048-byte chunk', () => {
    expect(chunkedUploadChunkBytes(TINY_MB)).toBe(TINY_BYTES);
  });

  it.each([1, 5, 10])('[SPEC:RQC-3] a ceiling of %p MB bounds the chunk at that many MiB', (mb) => {
    expect(chunkedUploadChunkBytes(mb)).toBe(mb * MIB);
  });

  it.each([11, 20, 100])('[SPEC:RQC-3] a ceiling of %p MB is capped at the 10 MiB chunk', (mb) => {
    expect(chunkedUploadChunkBytes(mb)).toBe(10 * MIB);
  });

  it('[SPEC:RQC-3] the chunk never drops below 1 byte', () => {
    expect(chunkedUploadChunkBytes(0.0000001)).toBe(1);
  });

  it.each([0, -1])('[SPEC:RQC-3] a no-ceiling value %p returns the lower bound', (mb) => {
    expect(chunkedUploadChunkBytes(mb)).toBe(1);
  });
});

describe('[SPEC:RQC-3] isStrongEtag', () => {
  it.each([null, undefined, ''])('[SPEC:RQC-3] %p is not a strong validator', (etag) => {
    expect(isStrongEtag(etag)).toBe(false);
  });

  it.each(['W/"x"', 'w/"x"', 'W/""', 'w/abc'])('[SPEC:RQC-3] the weak validator %p is rejected', (etag) => {
    expect(isStrongEtag(etag)).toBe(false);
  });

  it.each(['"x"', '"abc123"', '""', 'abc'])('[SPEC:RQC-3] the strong validator %p is accepted', (etag) => {
    expect(isStrongEtag(etag)).toBe(true);
  });

  it('[SPEC:RQC-3] a W/ that is not a prefix does not make the validator weak', () => {
    expect(isStrongEtag('"W/x"')).toBe(true);
  });
});
