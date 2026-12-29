// No request may ever carry a path outside the vault (docs/spec.md §9.3b). Every client method that takes a path is
// listed in a table, and the table is matched against the class prototype so a new method cannot be left out.
import { requestUrl } from 'obsidian';
import { describe, it, expect, beforeEach, type Mock } from '../../testkit';
import type { IWebDAVClient } from '../../../src/network/IWebDAVClient';
import { NextcloudClient } from '../../../src/network/NextcloudClient';
import { toRemotePath } from '../../../src/network/remotePath';
import { StandardWebDAVClient } from '../../../src/network/StandardWebDAVClient';
import { DEFAULT_SETTINGS, DavSyncSettings, FeatureUnsupportedError } from '../../../src/types';
import { ExternalPathError } from '../../../src/util/externalPath';

const mockRequestUrl = requestUrl as unknown as Mock;

const settings: DavSyncSettings = {
  ...DEFAULT_SETTINGS,
  serverUrl: 'https://nc/remote.php/dav/files/alice/',
  username: 'alice',
  deviceId: 'device-abcd1234',
};

const EXTERNAL = ['file:/tmp/a.md', '/file:/a'];
const INSIDE = 'dir/a.md';

type Expected =
  | { kind: 'refused' }
  | { kind: 'unsupported' } // a stub that never talks to the server
  | { kind: 'resolves'; value: unknown };

interface Row {
  method: keyof IWebDAVClient;
  label?: string;
  call(client: IWebDAVClient, path: string): Promise<unknown>;
  expected: Expected;
  /** False for a stub that sends nothing even for a vault path. */
  sends?: boolean;
}

const bytes = (): ArrayBuffer => new TextEncoder().encode('abcdef').buffer as ArrayBuffer;
const refused: Expected = { kind: 'refused' };
const unsupported: Expected = { kind: 'unsupported' };
const resolves = (value: unknown): Expected => ({ kind: 'resolves', value });

// Rows both clients implement the same way.
const sharedRows: Row[] = [
  { method: 'getFiles', call: (c, p) => c.getFiles(p), expected: refused },
  { method: 'statFile', call: (c, p) => c.statFile(p), expected: refused },
  { method: 'getDirectories', call: (c, p) => c.getDirectories(p), expected: refused },
  { method: 'isRemoteDirEmpty', call: (c, p) => c.isRemoteDirEmpty(p), expected: refused },
  { method: 'createDirectory', call: (c, p) => c.createDirectory(p), expected: refused },
  { method: 'deleteCollection', call: (c, p) => c.deleteCollection(p), expected: refused },
  { method: 'downloadFile', call: (c, p) => c.downloadFile(p), expected: refused },
  { method: 'getRange', call: (c, p) => c.getRange(p, 0, 3, 'etag'), expected: refused },
  { method: 'uploadFile', call: (c, p) => c.uploadFile(p, bytes()), expected: refused },
  { method: 'moveFile', label: 'moveFile (old path)', call: (c, p) => c.moveFile(p, 'dir/b.md'), expected: refused },
  { method: 'moveFile', label: 'moveFile (new path)', call: (c, p) => c.moveFile(INSIDE, p), expected: refused },
  { method: 'deleteFile', call: (c, p) => c.deleteFile(p, 'id'), expected: refused },
  // The existing catch answers "present", the value that never leads to a deletion.
  { method: 'remoteExists', call: (c, p) => c.remoteExists(p), expected: resolves(true) },
];

const nextcloudRows: Row[] = [
  ...sharedRows,
  { method: 'recalcChecksum', call: (c, p) => c.recalcChecksum(p), expected: refused },
  { method: 'uploadChunked', call: (c, p) => c.uploadChunked(p, bytes(), 2), expected: refused },
  { method: 'setCreationTime', call: (c, p) => c.setCreationTime(p, 1), expected: refused },
  { method: 'lockFile', call: (c, p) => c.lockFile(p), expected: refused },
  // Unlocking is best-effort and swallows every failure.
  { method: 'unlockFile', call: (c, p) => c.unlockFile(p, 'token'), expected: resolves(undefined) },
];

const standardRows: Row[] = [
  ...sharedRows,
  { method: 'recalcChecksum', call: (c, p) => c.recalcChecksum(p), expected: resolves(null), sends: false },
  { method: 'uploadChunked', call: (c, p) => c.uploadChunked(p, bytes(), 2), expected: unsupported, sends: false },
  { method: 'setCreationTime', call: (c, p) => c.setCreationTime(p, 1), expected: resolves('rejected'), sends: false },
  { method: 'lockFile', call: (c, p) => c.lockFile(p), expected: unsupported, sends: false },
  { method: 'unlockFile', call: (c, p) => c.unlockFile(p, 'token'), expected: unsupported, sends: false },
];

// Public methods that take no vault path (the version methods address a file id).
const PATHLESS = [
  'connect', 'createVaultRoot', 'getChanges', 'getRootEtag', 'getSyncToken',
  'getVersionContent', 'listVersions', 'restoreVersion',
];

const clients = [
  {
    name: 'NextcloudClient',
    ctor: NextcloudClient,
    make: (): IWebDAVClient => new NextcloudClient(settings, () => 'pw', 'Vault'),
    rows: nextcloudRows,
    privateMethods: [
      'applyUploadMetadata', 'assembleChunks', 'completeAssembledTimes', 'davBase', 'errorFor423', 'parsePropfindDirectories',
      'parsePropfindResponse', 'parseSyncChanges', 'parseVersions', 'probeCapabilities', 'probeStatus', 'propfind', 'proppatch',
      'putChunks', 'remoteUrl', 'req', 'reqReadonly', 'serverBaseUrl', 'verifyRemoteChecksum', 'versionUrl',
    ],
  },
  {
    name: 'StandardWebDAVClient',
    ctor: StandardWebDAVClient,
    make: (): IWebDAVClient => new StandardWebDAVClient(settings, () => 'pw', 'Vault'),
    rows: standardRows,
    privateMethods: [
      'dirsRecursive', 'hrefToRel', 'parseListing', 'propfind', 'propfindRecursive', 'readLockOwnerOn423', 'remoteUrl', 'req',
      'reqReadonly',
    ],
  },
];

// Own and inherited methods, so moving one to a base class keeps it in the table.
// Accessors are skipped: reading them on the prototype would run them without an instance.
function prototypeMethods(prototype: object): string[] {
  const names = new Set<string>();
  for (let level = prototype; level !== Object.prototype; level = Object.getPrototypeOf(level) as object) {
    for (const [name, { value }] of Object.entries(Object.getOwnPropertyDescriptors(level))) {
      if (name !== 'constructor' && typeof value === 'function') names.add(name);
    }
  }
  return [...names];
}

beforeEach(() => {
  mockRequestUrl.mockClear();
});

describe.each(clients)('[SPEC:EXT-6] $name refuses paths outside the vault', ({ ctor, make, rows, privateMethods }) => {
  const table = rows.map((row) => ({ ...row, title: row.label ?? row.method }));

  it('has a row or an exclusion for every method on the prototype', () => {
    const covered = new Set<string>([...rows.map((row) => row.method), ...PATHLESS, ...privateMethods]);
    const actual = prototypeMethods(ctor.prototype);
    expect(actual.filter((name) => !covered.has(name))).toEqual([]);
    expect([...covered].filter((name) => !actual.includes(name))).toEqual([]);
  });

  describe.each(EXTERNAL)('path %s', (path) => {
    it.each(table)('$title sends no request', async ({ call, expected }) => {
      const result = call(make(), path);
      if (expected.kind === 'refused') {
        await expect(result).rejects.toBeInstanceOf(ExternalPathError);
      } else if (expected.kind === 'unsupported') {
        await expect(result).rejects.toBeInstanceOf(FeatureUnsupportedError);
      } else {
        await expect(result).resolves.toBe(expected.value);
      }
      expect(mockRequestUrl).not.toHaveBeenCalled();
    });
  });

  // Guards the zero-request assertions above against passing vacuously.
  it.each(table.filter((row) => row.sends !== false))('$title does send a request for a vault path', async ({ call }) => {
    await call(make(), INSIDE).catch(() => undefined);
    expect(mockRequestUrl).toHaveBeenCalled();
  });
});

describe('[SPEC:EXT-6] toRemotePath', () => {
  it.each(EXTERNAL)('throws for the relative path %s', (path) => {
    expect(() => toRemotePath('Vault', path)).toThrow(ExternalPathError);
  });

  it('does not check the base folder', () => {
    expect(toRemotePath('file:base', 'a.md')).toBe('file:base/a.md');
  });
});
