import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

export interface Sha256Stream {
  update(chunk: ArrayBuffer): void;
  /** Lowercase hex, the same format as sha256() in src/util/hash.ts. Call once. */
  digestHex(): string;
}

/**
 * Incremental SHA-256 for bodies that are consumed chunk by chunk (docs/spec.md §9.4b).
 * The one-shot sha256() in src/util/hash.ts needs the whole body in memory; this one does not.
 */
export function createSha256Stream(): Sha256Stream {
  const hasher = sha256.create();
  let taken = false;
  return {
    update(chunk: ArrayBuffer): void {
      // A view over the same memory: no copy of the chunk is made.
      hasher.update(new Uint8Array(chunk));
    },
    digestHex(): string {
      if (taken) throw new Error('digest already taken');
      taken = true;
      return bytesToHex(hasher.digest());
    },
  };
}
