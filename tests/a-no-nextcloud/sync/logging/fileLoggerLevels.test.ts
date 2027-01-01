import { describe, it, expect, doubles } from '../../../testkit';
import { FileLogger, DebugLogLevel } from '../../../../src/util/FileLogger';

function fakeAdapter() {
  const files: Record<string, string> = {};
  const folders = new Set<string>(['']);
  return {
    files,
    exists: doubles.fn(async (p: string) => folders.has(p) || p in files),
    mkdir: doubles.fn(async (p: string) => { folders.add(p); }),
    append: doubles.fn(async (p: string, d: string) => { files[p] = (files[p] ?? '') + d; }),
    write: doubles.fn(async (p: string, d: string) => { files[p] = d; }),
  };
}

function makeLogger(adapter: ReturnType<typeof fakeAdapter>, opts: {
  enabled?: boolean; level?: DebugLogLevel; host?: string; version?: string; path?: string;
  onWriteError?: (err: unknown) => void;
} = {}) {
  return new FileLogger(
    adapter as never,
    () => opts.enabled ?? true,
    () => opts.level ?? 'debug',
    opts.version ?? '0.2.10',
    opts.host ?? 'desktop-a1b2c3',
    () => opts.path ?? 'logs/nextcloud-sync_debug_desktop-a1b2c3.md',
    opts.onWriteError,
  );
}

describe('FileLogger level gating', () => {
  it('writes nothing when disabled', async () => {
    const a = fakeAdapter();
    await makeLogger(a, { enabled: false }).log('hi', 'error');
    expect(a.write).not.toHaveBeenCalled();
    expect(a.append).not.toHaveBeenCalled();
  });

  it('at level "error" writes only error calls', async () => {
    const a = fakeAdapter();
    const logger = makeLogger(a, { level: 'error' });
    await logger.log('an error', 'error');
    await logger.log('a debug', 'debug');
    await logger.log('a verbose', 'verbose');
    expect(a.files['logs/nextcloud-sync_debug_desktop-a1b2c3.md']).toContain('an error');
    expect(a.files['logs/nextcloud-sync_debug_desktop-a1b2c3.md']).not.toContain('a debug');
    expect(a.files['logs/nextcloud-sync_debug_desktop-a1b2c3.md']).not.toContain('a verbose');
  });

  it('at level "debug" writes error and debug, not verbose', async () => {
    const a = fakeAdapter();
    const logger = makeLogger(a, { level: 'debug' });
    await logger.log('msg-error', 'error');
    await logger.log('msg-debug', 'debug');
    await logger.log('msg-verbose', 'verbose');
    const content = a.files['logs/nextcloud-sync_debug_desktop-a1b2c3.md'];
    expect(content).toContain('msg-error');
    expect(content).toContain('msg-debug');
    expect(content).not.toContain('msg-verbose');
  });

  it('at level "verbose" writes everything', async () => {
    const a = fakeAdapter();
    const logger = makeLogger(a, { level: 'verbose' });
    await logger.log('msg-error', 'error');
    await logger.log('msg-debug', 'debug');
    await logger.log('msg-verbose', 'verbose');
    const content = a.files['logs/nextcloud-sync_debug_desktop-a1b2c3.md'];
    expect(content).toContain('msg-error');
    expect(content).toContain('msg-debug');
    expect(content).toContain('msg-verbose');
  });

  it('defaults the level to "debug" when omitted', async () => {
    const a = fakeAdapter();
    await makeLogger(a, { level: 'error' }).log('default-level');
    // default 'debug' is above the 'error' threshold → not written
    expect(a.append).not.toHaveBeenCalled();
    expect(a.write).not.toHaveBeenCalled();
  });

  it('creates a missing log folder before the first write', async () => {
    // Adapter modelling Obsidian's real constraint: write into a missing folder throws.
    const folders = new Set<string>(['']);
    const files: Record<string, string> = {};
    const a = {
      exists: doubles.fn(async (p: string) => folders.has(p) || p in files),
      mkdir: doubles.fn(async (p: string) => { folders.add(p); }),
      append: doubles.fn(async (p: string, d: string) => { files[p] = (files[p] ?? '') + d; }),
      write: doubles.fn(async (p: string, d: string) => {
        const slash = p.lastIndexOf('/');
        const parent = slash > 0 ? p.slice(0, slash) : '';
        if (!folders.has(parent)) throw new Error(`ENOENT: no such folder ${parent}`);
        files[p] = d;
      }),
    };
    const logger = new FileLogger(
      a as never, () => true, () => 'verbose', '0.2.10', 'host',
      () => '_logs/nextcloud-sync_debug_host.txt',
    );
    await logger.log('first line', 'verbose');
    expect(a.mkdir).toHaveBeenCalledWith('_logs');
    expect(files['_logs/nextcloud-sync_debug_host.txt']).toContain('first line');
  });

  it('records the host token and binary version, and appends to an existing file', async () => {
    const a = fakeAdapter();
    const logger = makeLogger(a, { level: 'debug', host: 'laptop', version: '1.2.3' });
    await logger.log('first');
    await logger.log('second');
    const content = a.files['logs/nextcloud-sync_debug_desktop-a1b2c3.md'];
    expect(content).toContain('[laptop]');
    expect(content).toContain('v1.2.3');
    expect(content).toContain('first');
    expect(content).toContain('second');
    expect(a.write).toHaveBeenCalledTimes(1); // created once
    expect(a.append).toHaveBeenCalledTimes(1); // appended once
  });
});

describe('[SPEC:LOG-2] FileLogger surfaces write failures without breaking the flow', () => {
  it('calls onWriteError when the initial write throws, and never rejects', async () => {
    const a = fakeAdapter();
    a.write.mockRejectedValueOnce(new Error('EACCES: permission denied'));
    const onWriteError = doubles.fn();
    const logger = makeLogger(a, { onWriteError });
    // The write rejects internally; log() must still resolve (never throw) to protect the flow.
    await expect(logger.log('boom', 'error')).resolves.toBeUndefined();
    expect(onWriteError).toHaveBeenCalledTimes(1);
    expect((onWriteError.mock.calls[0][0] as Error).message).toContain('EACCES');
  });

  it('calls onWriteError when an append to an existing file throws', async () => {
    const a = fakeAdapter();
    a.files['logs/nextcloud-sync_debug_desktop-a1b2c3.md'] = 'existing';
    a.append.mockRejectedValueOnce(new Error('disk full'));
    const onWriteError = doubles.fn();
    const logger = makeLogger(a, { onWriteError });
    await expect(logger.log('boom', 'error')).resolves.toBeUndefined();
    expect(onWriteError).toHaveBeenCalledTimes(1);
  });

  it('does not call onWriteError on a successful write', async () => {
    const a = fakeAdapter();
    const onWriteError = doubles.fn();
    await makeLogger(a, { onWriteError }).log('fine', 'error');
    expect(onWriteError).not.toHaveBeenCalled();
  });

  it('is optional — a write failure with no callback still never rejects', async () => {
    const a = fakeAdapter();
    a.write.mockRejectedValueOnce(new Error('boom'));
    await expect(makeLogger(a).log('x', 'error')).resolves.toBeUndefined();
  });
});
