// Answers "is this path on the disk?" and "which folders exist locally?" for sync, mirror and bulk resolve,
// so all three judge local presence the same way (docs/spec.md §8a.1). The vault index is not consulted
// for presence: it never lists dot-prefixed folders, so only the disk can say whether one still exists.
import { normalizePath, DataAdapter, TFolder, Vault } from 'obsidian';
import { FileLogger } from '../../util/FileLogger';
import { createLimiter } from '../../util/ConcurrencyLimiter';
import { isExternalPath } from '../../util/externalPath';
import { LOCAL_PROBE_CONCURRENCY } from '../../util/limits';

export type LocalPresence = 'present' | 'absent';

/**
 * Asks the disk, not the vault index. `stat` answers null only for ENOENT; any other failure is
 * treated as present so that an unanswerable check never leads to a deletion (docs/spec.md §8a.1).
 */
export async function probeLocalPresence(
  adapter: Pick<DataAdapter, 'stat'>,
  path: string,
  logger?: Pick<FileLogger, 'log'>,
): Promise<LocalPresence> {
  // A path outside the vault is never looked up, and 'absent' could be read as a deletion. Not logged: it may name a user.
  if (isExternalPath(path)) return 'present';
  try {
    const stat = await adapter.stat(normalizePath(path));
    return stat === null ? 'absent' : 'present';
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    void logger?.log(`local-presence: disk check failed — treating as present → ${path}: ${message}`);
    return 'present';
  }
}

/**
 * Runs probeLocalPresence over `paths` with at most LOCAL_PROBE_CONCURRENCY in flight
 * (createLimiter) and returns the paths found present. An empty input makes no disk call.
 */
export async function probeLocalPresenceAll(
  adapter: Pick<DataAdapter, 'stat'>,
  paths: readonly string[],
  logger?: Pick<FileLogger, 'log'>,
): Promise<Set<string>> {
  const present = new Set<string>();
  if (paths.length === 0) return present;
  const limit = createLimiter(LOCAL_PROBE_CONCURRENCY);
  await Promise.all(
    paths.map((path) =>
      limit(async () => {
        if ((await probeLocalPresence(adapter, path, logger)) === 'present') present.add(path);
      }),
    ),
  );
  return present;
}

/**
 * The local folder set L: the vault index (root excluded) plus the folders the disk walk found
 * outside the index. The only place sync, mirror and bulk resolve build L (docs/spec.md §8a.1).
 */
export function localFolderSet(vault: Vault, unindexedDirs: ReadonlySet<string>): Set<string> {
  const indexed = vault as Vault & { getAllFolders?: (includeRoot?: boolean) => TFolder[] };
  const folders = new Set<string>(
    (indexed.getAllFolders?.() ?? []).map((f) => f.path).filter((p) => p && p !== '/'),
  );
  for (const dir of unindexedDirs) {
    if (dir && dir !== '/') folders.add(dir);
  }
  return folders;
}
