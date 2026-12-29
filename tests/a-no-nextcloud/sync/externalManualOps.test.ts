import { describe, it, expect, doubles } from '../../testkit';
import { SyncEngine } from '../../../src/sync/SyncEngine';
import { ExternalPathError } from '../../../src/util/externalPath';
import { FileVersion } from '../../../src/types';

// Every public engine method a user action reaches must refuse a path outside the vault before it connects
// (docs/spec.md §9.3b). createClient rejects with a marker, so the in-vault control proves that each call
// really gets as far as connecting and the "0 connections" assertion cannot pass vacuously.

const CONNECT_REACHED = 'connect reached';
const EXTERNAL_PATHS = ['file:/tmp/a.md', '/file:/tmp/a.md', 'file:C:/a.md'];
const VAULT_PATH = 'notes/a.md';

const version = {} as FileVersion;

type Operation = [string, (engine: SyncEngine, path: string) => Promise<unknown>];

const OPERATIONS: Operation[] = [
  ['compareWithRemote', (e, p) => e.compareWithRemote(p)],
  ['pushLocalToRemote', (e, p) => e.pushLocalToRemote(p)],
  ['pullRemoteToLocal', (e, p) => e.pullRemoteToLocal(p)],
  ['listVersions', (e, p) => e.listVersions(p)],
  ['restoreVersion', (e, p) => e.restoreVersion(p, version)],
  ['applyCleanRemote', (e, p) => e.applyCleanRemote(p)],
  ['applyCleanLocal', (e, p) => e.applyCleanLocal(p)],
  ['resolveSkippedDir(deleteRemote, remote)', (e, p) => e.resolveSkippedDir(p, 'deleteRemote', 'remote')],
  ['resolveSkippedDir(deleteRemote, local)', (e, p) => e.resolveSkippedDir(p, 'deleteRemote', 'local')],
  ['resolveSkippedDir(trashLocal, remote)', (e, p) => e.resolveSkippedDir(p, 'trashLocal', 'remote')],
  ['resolveSkippedDir(trashLocal, local)', (e, p) => e.resolveSkippedDir(p, 'trashLocal', 'local')],
];

function makeEngine() {
  const createClient = doubles.fn(async () => {
    throw new Error(CONNECT_REACHED);
  });
  const engine = new SyncEngine({
    settings: { autoMergeFileTypes: ['md'], fileLockingEnabled: false },
    localAdapter: {},
    webdavFactory: { createClient },
  } as never);
  return { engine, createClient };
}

describe.each(OPERATIONS)('SyncEngine.%s', (_name, run) => {
  it.each(EXTERNAL_PATHS)('[SPEC:EXT-4] refuses %s without connecting', async (path) => {
    const { engine, createClient } = makeEngine();

    await expect(run(engine, path)).rejects.toBeInstanceOf(ExternalPathError);
    expect(createClient).not.toHaveBeenCalled();
  });

  it('[SPEC:EXT-4] still connects for a path inside the vault', async () => {
    const { engine, createClient } = makeEngine();

    await expect(run(engine, VAULT_PATH)).rejects.toThrow(CONNECT_REACHED);
    expect(createClient).toHaveBeenCalledTimes(1);
  });
});
