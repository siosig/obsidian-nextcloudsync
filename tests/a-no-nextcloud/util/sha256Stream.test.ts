import { describe, it, expect } from '../../testkit';
import { createSha256Stream } from '../../../src/util/sha256Stream';
import { sha256 } from '../../../src/util/hash';

// [SPEC:RQC-7] The incremental SHA-256 must return exactly the same lowercase hex as the one-shot
// sha256() in src/util/hash.ts, whatever the chunking of the body, so a streamed download can be
// verified against the hash of the same bytes held in memory (docs/spec.md §9.4b).

const BLOCK = 1048; // chunk size used by the layer-a limit (floor(0.001 * 1048576))

function makeBody(length: number): Uint8Array {
  const body = new Uint8Array(length);
  for (let i = 0; i < length; i++) body[i] = (i * 31 + 7) & 0xff;
  return body;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

/** Splits `body` into consecutive pieces of the given sizes; the last piece takes whatever is left. */
function splitBy(body: Uint8Array, sizes: number[]): ArrayBuffer[] {
  const pieces: ArrayBuffer[] = [];
  let offset = 0;
  for (const size of sizes) {
    if (offset >= body.length) break;
    pieces.push(toArrayBuffer(body.subarray(offset, Math.min(offset + size, body.length))));
    offset += size;
  }
  if (offset < body.length) pieces.push(toArrayBuffer(body.subarray(offset)));
  return pieces;
}

function repeat(size: number, length: number): number[] {
  return new Array<number>(Math.ceil(length / size)).fill(size);
}

function streamHex(chunks: ArrayBuffer[]): string {
  const stream = createSha256Stream();
  for (const chunk of chunks) stream.update(chunk);
  return stream.digestHex();
}

describe('[SPEC:RQC-7] createSha256Stream matches the one-shot sha256()', () => {
  const lengths = [0, 1, 1047, 1048, 1049, 2096, 3000];

  for (const length of lengths) {
    describe(`body of ${length} byte(s)`, () => {
      const body = makeBody(length);

      it('[SPEC:RQC-7] one update with the whole body', async () => {
        expect(streamHex([toArrayBuffer(body)])).toBe(await sha256(toArrayBuffer(body)));
      });

      it('[SPEC:RQC-7] one byte at a time', async () => {
        expect(streamHex(splitBy(body, repeat(1, length)))).toBe(await sha256(toArrayBuffer(body)));
      });

      it('[SPEC:RQC-7] 1048 bytes at a time', async () => {
        expect(streamHex(splitBy(body, repeat(BLOCK, length)))).toBe(await sha256(toArrayBuffer(body)));
      });

      it('[SPEC:RQC-7] uneven pieces that cross the 64-byte hash block and the 1048-byte chunk boundaries', async () => {
        const sizes = [3, 61, 64, 1, 1000, 919, 7, 1048, 13];
        expect(streamHex(splitBy(body, sizes))).toBe(await sha256(toArrayBuffer(body)));
      });

      it('[SPEC:RQC-7] zero-length updates interleaved with data change nothing', async () => {
        const pieces = splitBy(body, repeat(BLOCK, length));
        const withEmpties: ArrayBuffer[] = [new ArrayBuffer(0)];
        for (const piece of pieces) withEmpties.push(piece, new ArrayBuffer(0));
        expect(streamHex(withEmpties)).toBe(await sha256(toArrayBuffer(body)));
      });
    });
  }

  it('[SPEC:RQC-7] the empty body gives the well-known SHA-256 of the empty string', () => {
    expect(createSha256Stream().digestHex()).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
  });

  it('[SPEC:RQC-7] the result is lowercase hex of 64 characters', () => {
    const stream = createSha256Stream();
    stream.update(toArrayBuffer(makeBody(3000)));
    expect(stream.digestHex()).toMatch(/^[0-9a-f]{64}$/);
  });

  it('[SPEC:RQC-7] update() consumes the bytes before it returns, so the caller may reuse its buffer', async () => {
    const body = makeBody(BLOCK);
    const buffer = toArrayBuffer(body);
    const expected = await sha256(toArrayBuffer(body));
    const stream = createSha256Stream();
    stream.update(buffer);
    new Uint8Array(buffer).fill(0xff); // the caller may reuse its buffer after update() returns
    expect(stream.digestHex()).toBe(expected);
  });

  it('[SPEC:RQC-7] independent streams do not share state', async () => {
    const a = createSha256Stream();
    const b = createSha256Stream();
    const bodyA = makeBody(1500);
    const bodyB = makeBody(700).map(v => v ^ 0x5a);
    a.update(toArrayBuffer(bodyA.subarray(0, 500)));
    b.update(toArrayBuffer(bodyB));
    a.update(toArrayBuffer(bodyA.subarray(500)));
    expect(a.digestHex()).toBe(await sha256(toArrayBuffer(bodyA)));
    expect(b.digestHex()).toBe(await sha256(toArrayBuffer(bodyB)));
  });
});

describe('[SPEC:RQC-7] createSha256Stream digestHex() is single-use', () => {
  it('[SPEC:RQC-7] a second digestHex() throws "digest already taken"', () => {
    const stream = createSha256Stream();
    stream.update(toArrayBuffer(makeBody(10)));
    stream.digestHex();
    expect(() => stream.digestHex()).toThrow(new Error('digest already taken'));
  });

  it('[SPEC:RQC-7] a second digestHex() throws even when no data was ever added', () => {
    const stream = createSha256Stream();
    stream.digestHex();
    expect(() => stream.digestHex()).toThrow('digest already taken');
  });

  it('[SPEC:RQC-7] the failed second call does not poison a fresh stream', async () => {
    const first = createSha256Stream();
    first.digestHex();
    expect(() => first.digestHex()).toThrow('digest already taken');
    const second = createSha256Stream();
    second.update(toArrayBuffer(makeBody(1)));
    expect(second.digestHex()).toBe(await sha256(toArrayBuffer(makeBody(1))));
  });
});
