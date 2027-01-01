import { DataAdapter } from 'obsidian';
import { JsonRecordStore } from './JsonRecordStore';

// Last-synced body of each Auto Merge File, the common ancestor for 3-way conflict merges. Without a real base,
// reconcile-text duplicates the blocks both sides share. Kept out of StateDB (high-churn metadata) to avoid bloating its saves.
// Only a quality hint: a missing/stale base falls back to base='' (the expansion guard prevents a corrupt write) and re-seeds at the next convergence.
export class MergeBaseStore extends JsonRecordStore<string> {
  constructor(adapter: DataAdapter, pluginDir: string, deviceId: string) {
    super(adapter, `${pluginDir}/merge-base-${deviceId}.json`, '[MergeBaseStore] Failed to parse merge-base store; starting empty');
  }
}
