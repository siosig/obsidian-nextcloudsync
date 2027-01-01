// A body over the request size ceiling keeps no merge base: recording one drops any existing base
// instead of storing it (docs/spec.md §9.4b). MergeBaseRecorder in isolation, both entry points.
import { describe, it, expect, beforeEach, afterEach, doubles, type Mock } from '../../testkit';
import { MergeBaseRecorder } from '../../../src/sync/session/MergeBaseRecorder';
import { spec } from '../support/specRef';

// floor(0.001 x 1048576) = 1048 bytes: the largest body that still fits under the ceiling.
const LIMIT_MB = 0.001;
const AT_CEILING = 1048;
const OVER_CEILING = 1049;

let decodeSpy: Mock;
let encodeSpy: Mock;

beforeEach(() => {
  decodeSpy = doubles.spyOn(TextDecoder.prototype, 'decode');
  encodeSpy = doubles.spyOn(TextEncoder.prototype, 'encode');
});

afterEach(() => {
  decodeSpy.mockRestore();
  encodeSpy.mockRestore();
});

const text = (byteLength: number): string => 'a'.repeat(byteLength);
const bodyOf = (s: string): ArrayBuffer => {
  const u8 = new TextEncoder().encode(s);
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;
};

function makeRecorder(opts: {
  limitMB: () => number;
  types?: () => readonly string[];
  withStore?: boolean;
}): {
  rec: MergeBaseRecorder;
  map: Map<string, string>;
  set: Mock;
  del: Mock;
  requestSave: Mock;
} {
  const map = new Map<string, string>();
  const set = doubles.fn((p: string, c: string) => { map.set(p, c); });
  const del = doubles.fn((p: string) => { map.delete(p); });
  const requestSave = doubles.fn();
  const rec = new MergeBaseRecorder({
    ...(opts.withStore === false ? {} : { baseStore: { set, delete: del, requestSave } }),
    autoMergeFileTypes: opts.types ?? (() => ['txt']),
    isPluginPath: (p: string) => p.startsWith('.obsidian/plugins/'),
    maxRequestSizeMB: opts.limitMB,
  });
  return { rec, map, set, del, requestSave };
}

describe(spec('RQC-16') + ' recordBytes drops the base of a body over the ceiling', () => {
  it('drops the existing base and stores nothing for a body one byte over the ceiling', () => {
    const { rec, map, set, del, requestSave } = makeRecorder({ limitMB: () => LIMIT_MB });
    map.set('notes/a.md', 'old base');
    decodeSpy.mockClear();
    rec.recordBytes('notes/a.md', bodyOf(text(OVER_CEILING)));
    expect(set).toHaveBeenCalledTimes(0);
    expect(del).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith('notes/a.md');
    expect(map.has('notes/a.md')).toBe(false);
    expect(requestSave).toHaveBeenCalledTimes(1);
  });

  it('does not decode the body it drops', () => {
    const { rec } = makeRecorder({ limitMB: () => LIMIT_MB });
    decodeSpy.mockClear();
    rec.recordBytes('notes/a.md', bodyOf(text(OVER_CEILING)));
    expect(decodeSpy).toHaveBeenCalledTimes(0);
  });

  it('does not throw when the body over the ceiling had no base before', () => {
    const { rec, set, del } = makeRecorder({ limitMB: () => LIMIT_MB });
    expect(() => rec.recordBytes('notes/new.txt', bodyOf(text(OVER_CEILING)))).not.toThrow();
    expect(set).toHaveBeenCalledTimes(0);
    expect(del).toHaveBeenCalledWith('notes/new.txt');
  });

  it('stores a body of exactly the ceiling and replaces the old base', () => {
    const { rec, map, set, del, requestSave } = makeRecorder({ limitMB: () => LIMIT_MB });
    map.set('notes/a.md', 'old base');
    rec.recordBytes('notes/a.md', bodyOf(text(AT_CEILING)));
    expect(del).toHaveBeenCalledTimes(0);
    expect(set).toHaveBeenCalledTimes(1);
    expect(map.get('notes/a.md')).toBe(text(AT_CEILING));
    expect(requestSave).toHaveBeenCalledTimes(1);
  });

  it('keeps recording as before when the ceiling is 0 (no ceiling)', () => {
    const { rec, map, set, del } = makeRecorder({ limitMB: () => 0 });
    rec.recordBytes('notes/a.md', bodyOf(text(OVER_CEILING * 10)));
    expect(del).toHaveBeenCalledTimes(0);
    expect(set).toHaveBeenCalledTimes(1);
    expect(map.get('notes/a.md')).toBe(text(OVER_CEILING * 10));
  });

  it('compares against the byte length in MiB: 1 MiB is kept and 1 MiB + 1 byte is dropped', () => {
    const MIB = 1024 * 1024;
    const { rec, set, del } = makeRecorder({ limitMB: () => 1 });
    rec.recordBytes('notes/a.md', new ArrayBuffer(MIB));
    expect(set).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledTimes(0);
    rec.recordBytes('notes/b.md', new ArrayBuffer(MIB + 1));
    expect(set).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith('notes/b.md');
  });

  it('reads the ceiling at call time', () => {
    let limit = 0;
    const { rec, set, del } = makeRecorder({ limitMB: () => limit });
    rec.recordBytes('notes/a.md', bodyOf(text(OVER_CEILING)));
    expect(set).toHaveBeenCalledTimes(1);
    limit = LIMIT_MB;
    rec.recordBytes('notes/a.md', bodyOf(text(OVER_CEILING)));
    expect(set).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledTimes(1);
  });

  it('records again once a later body is back under the ceiling (the base converges)', () => {
    const { rec, map } = makeRecorder({ limitMB: () => LIMIT_MB });
    map.set('notes/a.md', 'old base');
    rec.recordBytes('notes/a.md', bodyOf(text(OVER_CEILING)));
    expect(map.has('notes/a.md')).toBe(false);
    rec.recordBytes('notes/a.md', bodyOf(text(10)));
    expect(map.get('notes/a.md')).toBe(text(10));
  });
});

describe(spec('RQC-16') + ' record drops the base of a body over the ceiling', () => {
  it('drops the existing base and stores nothing for a string one byte over the ceiling', () => {
    const { rec, map, set, del, requestSave } = makeRecorder({ limitMB: () => LIMIT_MB });
    map.set('notes/a.md', 'old base');
    rec.record('notes/a.md', text(OVER_CEILING));
    expect(set).toHaveBeenCalledTimes(0);
    expect(del).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith('notes/a.md');
    expect(map.has('notes/a.md')).toBe(false);
    expect(requestSave).toHaveBeenCalledTimes(1);
  });

  it('stores a string of exactly the ceiling', () => {
    const { rec, map, set, del } = makeRecorder({ limitMB: () => LIMIT_MB });
    rec.record('notes/a.md', text(AT_CEILING));
    expect(del).toHaveBeenCalledTimes(0);
    expect(set).toHaveBeenCalledTimes(1);
    expect(map.get('notes/a.md')).toBe(text(AT_CEILING));
  });

  it('measures UTF-8 bytes, not UTF-16 code units', () => {
    // 350 x U+3042 is 350 code units but 1050 bytes; 349 x U+3042 is 1047 bytes.
    const over = '\u3042'.repeat(350);
    const under = '\u3042'.repeat(349);
    expect(over.length).toBeLessThanOrEqual(AT_CEILING);
    const { rec, map, set, del } = makeRecorder({ limitMB: () => LIMIT_MB });
    rec.record('notes/over.md', over);
    expect(set).toHaveBeenCalledTimes(0);
    expect(del).toHaveBeenCalledWith('notes/over.md');
    rec.record('notes/under.md', under);
    expect(set).toHaveBeenCalledTimes(1);
    expect(map.get('notes/under.md')).toBe(under);
  });

  it('keeps recording as before when the ceiling is 0, without measuring the string', () => {
    const { rec, map, set, del } = makeRecorder({ limitMB: () => 0 });
    encodeSpy.mockClear();
    rec.record('notes/a.md', text(OVER_CEILING * 10));
    expect(encodeSpy).toHaveBeenCalledTimes(0);
    expect(del).toHaveBeenCalledTimes(0);
    expect(set).toHaveBeenCalledTimes(1);
    expect(map.get('notes/a.md')).toBe(text(OVER_CEILING * 10));
  });

  it('reads the ceiling at call time', () => {
    let limit = LIMIT_MB;
    const { rec, set, del } = makeRecorder({ limitMB: () => limit });
    rec.record('notes/a.md', text(OVER_CEILING));
    expect(set).toHaveBeenCalledTimes(0);
    expect(del).toHaveBeenCalledTimes(1);
    limit = 0;
    rec.record('notes/a.md', text(OVER_CEILING));
    expect(set).toHaveBeenCalledTimes(1);
  });

  it('records again once a later string is back under the ceiling (the base converges)', () => {
    const { rec, map } = makeRecorder({ limitMB: () => LIMIT_MB });
    map.set('notes/a.md', 'old base');
    rec.record('notes/a.md', text(OVER_CEILING));
    expect(map.has('notes/a.md')).toBe(false);
    rec.record('notes/a.md', text(10));
    expect(map.get('notes/a.md')).toBe(text(10));
  });
});

describe(spec('RQC-16') + ' the ceiling does not widen which files are touched', () => {
  it('leaves a file that keeps no base alone even when its body is over the ceiling', () => {
    const { rec, set, del, requestSave } = makeRecorder({ limitMB: () => LIMIT_MB });
    rec.recordBytes('img/a.png', bodyOf(text(OVER_CEILING)));
    rec.record('img/a.png', text(OVER_CEILING));
    expect(set).toHaveBeenCalledTimes(0);
    expect(del).toHaveBeenCalledTimes(0);
    expect(requestSave).toHaveBeenCalledTimes(0);
  });

  it('leaves a plugin path alone even when its body is over the ceiling', () => {
    const { rec, set, del, requestSave } = makeRecorder({ limitMB: () => LIMIT_MB, types: () => ['js'] });
    rec.recordBytes('.obsidian/plugins/p/main.js', bodyOf(text(OVER_CEILING)));
    rec.record('.obsidian/plugins/p/main.js', text(OVER_CEILING));
    expect(set).toHaveBeenCalledTimes(0);
    expect(del).toHaveBeenCalledTimes(0);
    expect(requestSave).toHaveBeenCalledTimes(0);
  });

  it('does nothing and does not throw when no base store is injected', () => {
    const { rec } = makeRecorder({ limitMB: () => LIMIT_MB, withStore: false });
    expect(() => rec.recordBytes('notes/a.md', bodyOf(text(OVER_CEILING)))).not.toThrow();
    expect(() => rec.record('notes/a.md', text(OVER_CEILING))).not.toThrow();
  });

  it('drop() is unchanged: it removes the base whatever the ceiling is', () => {
    const { rec, map, del, requestSave } = makeRecorder({ limitMB: () => LIMIT_MB });
    map.set('notes/a.md', 'old base');
    rec.drop('notes/a.md');
    expect(del).toHaveBeenCalledWith('notes/a.md');
    expect(map.has('notes/a.md')).toBe(false);
    expect(requestSave).toHaveBeenCalledTimes(1);
  });
});
