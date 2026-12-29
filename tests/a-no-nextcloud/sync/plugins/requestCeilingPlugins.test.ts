import { describe, it, expect, doubles } from '../../../testkit';
import { PluginSyncCoordinator } from '../../../../src/sync/plugins/PluginSyncCoordinator';
import type { PluginSyncCoordinatorOptions } from '../../../../src/sync/plugins/PluginSyncCoordinator';
import { collectCommunityPluginCandidates } from '../../../../src/sync/plugins/candidates';
import type { IWebDAVClient } from '../../../../src/network/IWebDAVClient';
import { exceedsRequestCeiling } from '../../../../src/util/limits';
import type { RemoteDirInfo, RemoteFileInfo, SyncTrigger } from '../../../../src/types';

// docs/spec.md §9.4b: a community-plugin `manifest.json` over the request size ceiling is not fetched and is treated as
// unreadable, in the sync (PluginSyncCoordinator) and in the plugin picker (collectCommunityPluginCandidates). It is
// not counted as a plugin size notice or as a skipped file.

const MIB = 1024 * 1024;
// Layer a ceiling: floor(0.001 x MiB) = 1048 bytes.
const LIMIT_MB = 0.001;
const LIMIT_BYTES = Math.floor(LIMIT_MB * MIB);
// One byte over the exceedsRequestCeiling boundary.
const OVER_BY_ONE = LIMIT_BYTES + 1;
const MANIFEST_BYTES = 2048;
const BIG_MANIFEST_BYTES = 20 * MIB;

const CFG = '.obsidian';
const PLUGIN = 'foo';

const pluginFile = (id: string, file: string): string => `${CFG}/plugins/${id}/${file}`;
const MANIFEST_PATH = pluginFile(PLUGIN, 'manifest.json');
const toBuffer = (text: string): ArrayBuffer => new TextEncoder().encode(text).buffer as ArrayBuffer;

// A readable manifest that needs a newer Obsidian than the one under test (1.13.7). When the sync reads it, the plugin is
// ignored as 'min-app-version'; when the sync does not read it, nothing ignores the plugin. That tells the two apart.
const NEEDS_NEWER_APP = JSON.stringify({ name: 'Foo', version: '1.0.0', minAppVersion: '9.0.0' });
const PLAIN_MANIFEST = JSON.stringify({ name: 'Foo', version: '1.0.0' });

const OVER_LIMIT_LOG = `plugins: remote manifest over the request size limit, not fetched ${MANIFEST_PATH}`;
const SIZE_NOTICE = '⚠️ Not syncing community plugins with a code file over the size limit: foo.';
const SIZE_NOTICE_MS = 8000;

// ---- PluginSyncCoordinator fixtures (the shape of pluginCatalog.test.ts, plus a capturing logger) ----

type CoordOpts = PluginSyncCoordinatorOptions;

interface FakeFile { content: string; mtime: number; size?: number }

interface EnvInit {
  local?: Record<string, FakeFile>;
  remote?: Record<string, FakeFile>;
  maxRequestSizeMB?: number;
  maxFileSizeMB?: number;
  isMobile?: boolean;
}

function makeEnv(init: EnvInit = {}) {
  const local = new Map(Object.entries(init.local ?? {}));
  const remote = new Map(Object.entries(init.remote ?? {}));
  const logs: string[] = [];
  const localAdapter = {
    read: doubles.fn(async (path: string): Promise<string> => {
      const file = local.get(path);
      if (!file) throw new Error(`ENOENT: ${path}`);
      return file.content;
    }),
    readBinary: doubles.fn(async (path: string): Promise<ArrayBuffer> => {
      const file = local.get(path);
      if (!file) throw new Error(`ENOENT: ${path}`);
      return toBuffer(file.content);
    }),
    stat: doubles.fn(async (path: string) => {
      const file = local.get(path);
      return file ? { size: file.size ?? file.content.length, mtime: file.mtime } : null;
    }),
    exists: doubles.fn(async (path: string): Promise<boolean> => local.has(path)),
  };
  const stateDB = {
    getFile: doubles.fn(() => undefined),
    getAllFiles: doubles.fn(() => []),
    getAllDirs: doubles.fn(() => []),
  };
  const downloadFile = doubles.fn(async (remotePath: string): Promise<ArrayBuffer> => {
    for (const [path, file] of remote) {
      if (remotePath.endsWith(path)) return toBuffer(file.content);
    }
    throw new Error(`404: ${remotePath}`);
  });
  const client = { downloadFile } as unknown as IWebDAVClient;
  const notify = doubles.fn();
  const remoteFiles: RemoteFileInfo[] = [...remote].map(([path, file]) => ({
    path, fileId: `fid-${path}`, checksum: null, etag: `etag-${path}`,
    size: file.size ?? file.content.length, lastModified: file.mtime,
  }));
  const coordinator = new PluginSyncCoordinator({
    configDir: CFG,
    ownId: 'own',
    settings: {
      syncConfigFolder: true,
      syncedCommunityPlugins: [PLUGIN],
      maxFileSizeMB: init.maxFileSizeMB ?? 50,
      otherFileStrategy: 'latest-mtime',
      maxRequestSizeMB: init.maxRequestSizeMB ?? LIMIT_MB,
    },
    localAdapter, stateDB, awaitingRestart: new Set<string>(),
    obsidianVersion: '1.13.7',
    isMobile: () => init.isMobile ?? false,
    now: () => 1_000_000,
    notify,
    logger: { log: doubles.fn(async (m: string) => { logs.push(m); }) },
  } satisfies CoordOpts);
  return { coordinator, client, downloadFile, notify, remoteFiles, logs };
}

type Env = ReturnType<typeof makeEnv>;

// One sync session; the gate and the direction are read before finish() closes the session.
async function runSync(env: Env, trigger: SyncTrigger = 'manual') {
  env.coordinator.begin(trigger);
  await env.coordinator.prepare(env.client, env.remoteFiles);
  const included = env.coordinator.isPluginFileIncluded(PLUGIN, 'main.js');
  const direction = env.coordinator.directionFor(PLUGIN);
  const outcome = env.coordinator.finish();
  return { included, direction, outcome };
}

const remoteManifest = (size: number, content = NEEDS_NEWER_APP): Record<string, FakeFile> => ({
  [MANIFEST_PATH]: { content, mtime: 5_000, size },
});

describe('[SPEC:RQC-22] community-plugin manifest over the request size limit', () => {
  it('[SPEC:RQC-22] keeps the fixture sizes on the intended side of the exceedsRequestCeiling boundary', () => {
    expect(LIMIT_BYTES).toBe(1048);
    expect(exceedsRequestCeiling(LIMIT_BYTES, LIMIT_MB)).toBe(false);
    expect(exceedsRequestCeiling(OVER_BY_ONE, LIMIT_MB)).toBe(true);
    expect(exceedsRequestCeiling(MANIFEST_BYTES, LIMIT_MB)).toBe(true);
    expect(exceedsRequestCeiling(BIG_MANIFEST_BYTES, 0)).toBe(false);
  });

  describe('in the sync (PluginSyncCoordinator)', () => {
    it.each([OVER_BY_ONE, MANIFEST_BYTES, BIG_MANIFEST_BYTES])(
      '[SPEC:RQC-22] does not fetch a %i-byte remote manifest over the limit and treats it as unreadable',
      async (size) => {
        const env = makeEnv({ remote: remoteManifest(size) });
        const { included, direction, outcome } = await runSync(env);

        expect(env.downloadFile).not.toHaveBeenCalled();
        // Unreadable, not a failed fetch: a desktop does not ignore it, and it is not read as 'min-app-version'.
        expect(outcome.ignored.size).toBe(0);
        expect(included).toBe(true);
        expect(direction).toBe('remote');
        expect(env.logs.filter((line) => line.includes('over the request size limit'))).toEqual([OVER_LIMIT_LOG]);
        expect(env.logs.some((line) => line.startsWith('plugins: remote manifest fetch failed'))).toBe(false);
      },
    );

    it('[SPEC:RQC-22] on mobile, an over-limit manifest with no readable local manifest is manifest-unreadable', async () => {
      const env = makeEnv({ remote: remoteManifest(MANIFEST_BYTES), isMobile: true });
      const { included, outcome } = await runSync(env);

      expect(env.downloadFile).not.toHaveBeenCalled();
      expect([...outcome.ignored]).toEqual([[PLUGIN, 'manifest-unreadable']]);
      expect(included).toBe(false);
      expect(env.logs).toContain(OVER_LIMIT_LOG);
    });

    it('[SPEC:RQC-22] on mobile, an over-limit remote manifest does not ignore a plugin with a readable local manifest', async () => {
      const env = makeEnv({
        local: { [MANIFEST_PATH]: { content: PLAIN_MANIFEST, mtime: 5_000 } },
        remote: remoteManifest(MANIFEST_BYTES),
        isMobile: true,
      });
      const { included, outcome } = await runSync(env);

      expect(env.downloadFile).not.toHaveBeenCalled();
      expect(outcome.ignored.size).toBe(0);
      expect(included).toBe(true);
    });

    it.each([100, LIMIT_BYTES])(
      '[SPEC:RQC-22] still fetches and reads a %i-byte remote manifest at or under the limit',
      async (size) => {
        const env = makeEnv({ remote: remoteManifest(size) });
        const { included, outcome } = await runSync(env);

        expect(env.downloadFile).toHaveBeenCalledTimes(1);
        expect(env.downloadFile).toHaveBeenCalledWith(MANIFEST_PATH);
        // Read: its minAppVersion ignores the plugin.
        expect([...outcome.ignored]).toEqual([[PLUGIN, 'min-app-version']]);
        expect(included).toBe(false);
        expect(env.logs.some((line) => line.includes('over the request size limit'))).toBe(false);
      },
    );

    it.each([MANIFEST_BYTES, BIG_MANIFEST_BYTES])(
      '[SPEC:RQC-22] still fetches and reads a %i-byte remote manifest when the limit is 0',
      async (size) => {
        const env = makeEnv({ remote: remoteManifest(size), maxRequestSizeMB: 0 });
        const { included, outcome } = await runSync(env);

        expect(env.downloadFile).toHaveBeenCalledTimes(1);
        expect(env.downloadFile).toHaveBeenCalledWith(MANIFEST_PATH);
        expect([...outcome.ignored]).toEqual([[PLUGIN, 'min-app-version']]);
        expect(included).toBe(false);
        expect(env.logs.some((line) => line.includes('over the request size limit'))).toBe(false);
      },
    );

    it('[SPEC:RQC-22] on mobile, a readable remote manifest at the limit is read, so the plugin is not manifest-unreadable', async () => {
      const env = makeEnv({ remote: remoteManifest(LIMIT_BYTES, PLAIN_MANIFEST), isMobile: true });
      const { included, direction, outcome } = await runSync(env);

      expect(env.downloadFile).toHaveBeenCalledWith(MANIFEST_PATH);
      expect(outcome.ignored.size).toBe(0);
      expect(included).toBe(true);
      expect(direction).toBe('remote');
    });

    describe('is not counted', () => {
      const remote = {
        ...remoteManifest(MANIFEST_BYTES, PLAIN_MANIFEST),
        [pluginFile(PLUGIN, 'main.js')]: { content: 'x', mtime: 5_000, size: 2 * MIB },
      };

      it.each<SyncTrigger>(['manual', 'automatic'])(
        '[SPEC:RQC-22] raises no plugin size notice and no suppressed-notice log (%s sync)',
        async (trigger) => {
          // The manifest and main.js are over the ceiling but under maxFileSizeMB (50).
          const env = makeEnv({ remote });
          const { included, outcome } = await runSync(env, trigger);

          expect(env.logs).toContain(OVER_LIMIT_LOG);
          expect(included).toBe(true);
          // Nothing is ignored, so nothing reaches the size notice or the skipped-file count.
          expect([...outcome.ignored.values()]).not.toContain('too-large');
          expect(outcome.ignored.size).toBe(0);
          expect(env.notify).not.toHaveBeenCalled();
          expect(env.logs.some((line) => line.includes('size-limit notice suppressed'))).toBe(false);
        },
      );

      it('[SPEC:RQC-22] still announces a code file over maxFileSizeMB, so the absence above is not vacuous', async () => {
        const env = makeEnv({ remote, maxFileSizeMB: 1 });
        const { outcome } = await runSync(env, 'manual');

        expect([...outcome.ignored]).toEqual([[PLUGIN, 'too-large']]);
        expect(env.notify).toHaveBeenCalledWith(SIZE_NOTICE, SIZE_NOTICE_MS);
      });
    });
  });

  describe('in the plugin picker (collectCommunityPluginCandidates)', () => {
    const manifestPathOf = (id: string): string => `${CFG}/plugins/${id}/manifest.json`;
    const idOf = (path: string): string => path.split('/')[2];
    const enc = (o: object): ArrayBuffer => toBuffer(JSON.stringify(o));
    const dir = (path: string): RemoteDirInfo => ({ path, fileId: null, etag: null, lastModified: 0 });
    const statInfo = (path: string, size: number): RemoteFileInfo => ({
      path, fileId: `fid-${path}`, checksum: null, etag: `etag-${path}`, size, lastModified: 1_000,
    });
    const REMOTE_MANIFEST = { name: 'Remote R', version: '4.0.0' };

    function fakeLocal(manifests: Record<string, object> = {}) {
      return {
        list: doubles.fn(async (_path: string) => ({ files: [], folders: Object.keys(manifests).map((id) => `${CFG}/plugins/${id}`) })),
        exists: doubles.fn(async (path: string) => idOf(path) in manifests),
        read: doubles.fn(async (path: string) => JSON.stringify(manifests[idOf(path)])),
      };
    }

    // `size`: the statFile answer (null = the file is absent, an Error = the call fails). `manifest`: what a download returns.
    interface RemotePlugin { size: number | null | Error; manifest?: object }

    function fakeClient(plugins: Record<string, RemotePlugin>) {
      return {
        getDirectories: doubles.fn(async () => Object.keys(plugins).map((id) => dir(`${CFG}/plugins/${id}`))),
        statFile: doubles.fn(async (path: string): Promise<RemoteFileInfo | null> => {
          const { size } = plugins[idOf(path)];
          if (size instanceof Error) throw size;
          return size === null ? null : statInfo(path, size);
        }),
        downloadFile: doubles.fn(async (path: string): Promise<ArrayBuffer> => {
          const { manifest } = plugins[idOf(path)];
          if (manifest === undefined) throw new Error('404');
          return enc(manifest);
        }),
      };
    }

    const deps = (localAdapter: ReturnType<typeof fakeLocal>, client: unknown, maxRequestSizeMB: number = LIMIT_MB) => ({
      localAdapter,
      client: client as IWebDAVClient | null,
      configDir: CFG,
      ownId: 'own',
      isMobile: false,
      maxRequestSizeMB: () => maxRequestSizeMB,
    });

    const NO_MANIFEST = { id: 'r', name: 'r', version: null, isDesktopOnly: false, location: 'remote', selectable: true };

    it.each([OVER_BY_ONE, MANIFEST_BYTES, BIG_MANIFEST_BYTES])(
      '[SPEC:RQC-22] returns no manifest for a %i-byte remote manifest over the limit, without downloading it',
      async (size) => {
        const client = fakeClient({ r: { size, manifest: REMOTE_MANIFEST } });
        const result = await collectCommunityPluginCandidates(deps(fakeLocal(), client));

        expect(client.statFile).toHaveBeenCalledTimes(1);
        expect(client.statFile).toHaveBeenCalledWith(manifestPathOf('r'));
        expect(client.downloadFile).not.toHaveBeenCalled();
        expect(result.remoteAvailable).toBe(true);
        expect(result.candidates).toEqual([NO_MANIFEST]);
      },
    );

    it.each([100, LIMIT_BYTES])(
      '[SPEC:RQC-22] reads a %i-byte remote manifest at or under the limit, after statFile',
      async (size) => {
        const client = fakeClient({ r: { size, manifest: REMOTE_MANIFEST } });
        const result = await collectCommunityPluginCandidates(deps(fakeLocal(), client));

        expect(client.statFile).toHaveBeenCalledWith(manifestPathOf('r'));
        expect(client.downloadFile).toHaveBeenCalledTimes(1);
        expect(client.downloadFile).toHaveBeenCalledWith(manifestPathOf('r'));
        expect(client.statFile.mock.invocationCallOrder[0]).toBeLessThan(client.downloadFile.mock.invocationCallOrder[0]);
        expect(result.candidates).toEqual([
          { id: 'r', name: 'Remote R', version: '4.0.0', isDesktopOnly: false, location: 'remote', selectable: true },
        ]);
      },
    );

    it.each([MANIFEST_BYTES, BIG_MANIFEST_BYTES])(
      '[SPEC:RQC-22] reads a %i-byte remote manifest without statFile when the limit is 0',
      async (size) => {
        const client = fakeClient({ r: { size, manifest: REMOTE_MANIFEST } });
        const result = await collectCommunityPluginCandidates(deps(fakeLocal(), client, 0));

        expect(client.statFile).not.toHaveBeenCalled();
        expect(client.downloadFile).toHaveBeenCalledTimes(1);
        expect(client.downloadFile).toHaveBeenCalledWith(manifestPathOf('r'));
        expect(result.candidates).toMatchObject([{ id: 'r', name: 'Remote R', version: '4.0.0' }]);
      },
    );

    it('[SPEC:RQC-22] returns no manifest and downloads nothing when statFile finds no file', async () => {
      const client = fakeClient({ r: { size: null, manifest: REMOTE_MANIFEST } });
      const result = await collectCommunityPluginCandidates(deps(fakeLocal(), client));

      expect(client.statFile).toHaveBeenCalledWith(manifestPathOf('r'));
      expect(client.downloadFile).not.toHaveBeenCalled();
      expect(result.candidates).toEqual([NO_MANIFEST]);
    });

    it('[SPEC:RQC-22] does not throw when statFile fails, and still lists the plugin', async () => {
      // No manifest to download either, so the plugin has none whichever way the failure is handled.
      const client = fakeClient({ r: { size: new Error('offline') } });
      const result = await collectCommunityPluginCandidates(deps(fakeLocal(), client));

      expect(result.remoteAvailable).toBe(true);
      expect(result.candidates).toEqual([NO_MANIFEST]);
    });

    it('[SPEC:RQC-22] stats and downloads only the remote-only plugins, and only downloads those within the limit', async () => {
      const local = fakeLocal({ both: { name: 'Local Both', version: '2.0.0' } });
      const client = fakeClient({
        big: { size: MANIFEST_BYTES, manifest: { name: 'Big', version: '1.0.0' } },
        small: { size: 100, manifest: { name: 'Small', version: '1.0.0' } },
        both: { size: MANIFEST_BYTES, manifest: { name: 'Remote Both', version: '1.0.0' } },
      });
      const result = await collectCommunityPluginCandidates(deps(local, client));

      expect(client.statFile.mock.calls.map(([path]) => path).sort()).toEqual([manifestPathOf('big'), manifestPathOf('small')]);
      expect(client.downloadFile.mock.calls.map(([path]) => path)).toEqual([manifestPathOf('small')]);
      expect(result.candidates.map((c) => [c.id, c.name, c.version, c.location])).toEqual([
        ['big', 'big', null, 'remote'],
        ['both', 'Local Both', '2.0.0', 'both'],
        ['small', 'Small', '1.0.0', 'remote'],
      ]);
    });

    it('[SPEC:RQC-22] never runs more than 4 remote manifest reads at once, statFile included', async () => {
      const ids = Array.from({ length: 9 }, (_, i) => `p${i}`);
      let inflight = 0;
      let peak = 0;
      const tick = async <T>(value: T): Promise<T> => {
        inflight++;
        peak = Math.max(peak, inflight);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        inflight--;
        return value;
      };
      const client = {
        getDirectories: doubles.fn(async () => ids.map((id) => dir(`${CFG}/plugins/${id}`))),
        statFile: doubles.fn((path: string) => tick<RemoteFileInfo | null>(statInfo(path, 100))),
        downloadFile: doubles.fn(() => tick(enc({ name: 'N', version: '1.0.0' }))),
      };
      const result = await collectCommunityPluginCandidates(deps(fakeLocal(), client));

      expect(client.statFile).toHaveBeenCalledTimes(9);
      expect(client.downloadFile).toHaveBeenCalledTimes(9);
      expect(result.candidates).toHaveLength(9);
      expect(peak).toBeLessThanOrEqual(4);
    });
  });
});
