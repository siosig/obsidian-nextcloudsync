import { debounce, EventRef, TAbstractFile, TFile, TFolder, Vault } from 'obsidian';
import { isSyncTmpPath } from '../../data/LocalAdapter';
import { isExternalPath } from '../../util/externalPath';
import type { SyncEngine } from '../SyncEngine';

export type WatchEngine = Pick<SyncEngine,
  'syncSingleFile' | 'deleteSingleFile' | 'renameSingleFile'
  | 'createSingleFolder' | 'deleteSingleFolder' | 'renameSingleFolder'>;

export interface VaultWatchHost {
  app: { vault: Pick<Vault, 'on'> };
  registerEvent(ref: EventRef): void;
  isWatchEnabled(): boolean;                 // read at event time
  getEngine(): WatchEngine | undefined;      // read at event time
  shouldIgnore(path: string): boolean;
  noteLocalEdit(path: string): void;
}

/** Registers the modify, create, delete and rename watchers. Call from onLayoutReady only. */
export function registerVaultWatchers(host: VaultWatchHost, editWindowMs: number): void {
  // Watch mode: single-file operations; full sync is left to manual Sync Now and the interval.
  // Runs on every platform: on mobile it only fires in the foreground, and whatever it misses is
  // found by the next full sync. "Wi-Fi only" is enforced inside each operation (docs/spec.md §5.7c).
  const guard = (file: TAbstractFile): file is TFile =>
    host.isWatchEnabled() && file instanceof TFile;

  // The plugin's own writes (atomic tmp-write -> rename) must not propagate back, or every download
  // becomes a spurious upload/MOVE/DELETE storm. SyncEngine marks them in the LocalAdapter
  // ignore list; tmp paths are always filtered.
  const isOwnSyncEvent = (path: string): boolean =>
    isSyncTmpPath(path) || host.shouldIgnore(path);

  // Batches paths over the debounce window so each keystroke does not cost a request.
  const pendingUploads = new Set<string>();
  const debouncedUpload = debounce(() => {
    const paths = [...pendingUploads];
    pendingUploads.clear();
    for (const path of paths) {
      void host.getEngine()?.syncSingleFile(path);
    }
  }, editWindowMs, true);

  // Files outside the vault are never synced (docs/spec.md §9.3b).
  host.registerEvent(host.app.vault.on('modify', (file: TAbstractFile) => {
    if (isExternalPath(file.path)) return;
    if (!guard(file) || isOwnSyncEvent(file.path)) return;
    host.noteLocalEdit(file.path);
    pendingUploads.add(file.path);
    debouncedUpload();
  }));
  // Folders propagate immediately via single-folder ops; files use the debounced upload.
  const watchOn = (): boolean => host.isWatchEnabled();
  host.registerEvent(host.app.vault.on('create', (file: TAbstractFile) => {
    if (isExternalPath(file.path)) return;
    if (!watchOn() || isOwnSyncEvent(file.path)) return;
    if (file instanceof TFolder) { void host.getEngine()?.createSingleFolder(file.path); return; }
    if (!(file instanceof TFile)) return;
    pendingUploads.add(file.path);
    debouncedUpload();
  }));
  host.registerEvent(host.app.vault.on('delete', (file: TAbstractFile) => {
    if (isExternalPath(file.path)) return;
    if (!watchOn()) return;
    pendingUploads.delete(file.path);
    if (isOwnSyncEvent(file.path)) return; // e.g. atomic write replacing the old copy
    if (file instanceof TFolder) { void host.getEngine()?.deleteSingleFolder(file.path); return; }
    void host.getEngine()?.deleteSingleFile(file.path);
  }));
  host.registerEvent(host.app.vault.on('rename', (file: TAbstractFile, oldPath: string) => {
    // A rename with only one end outside the vault still reaches the engine.
    if (isExternalPath(oldPath) && isExternalPath(file.path)) return;
    if (!watchOn()) return;
    pendingUploads.delete(oldPath);
    // tmp -> target renames are the tail of the plugin's own atomic writes.
    if (isOwnSyncEvent(oldPath) || isOwnSyncEvent(file.path)) return;
    if (file instanceof TFolder) { void host.getEngine()?.renameSingleFolder(oldPath, file.path); return; }
    void host.getEngine()?.renameSingleFile(oldPath, file.path);
  }));
}
