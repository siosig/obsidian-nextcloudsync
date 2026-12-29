import { DataAdapter } from 'obsidian';
import { JsonRecordStore } from './JsonRecordStore';
import { CleanSideSnapshot } from '../types';

// The two clean sides of each marker-conflicted note. resolveByWrite writes markers locally and remotely, so both clean
// sides would be lost; capturing them at conflict time lets force-resolution restore a real clean version.
// Own file, not StateDB (two full bodies per conflicted file would bloat its saves). Entries are dropped at every
// convergence/resolution point; a corrupt store loads empty, and snapshots re-capture at the next conflict.
export class CleanSideStore extends JsonRecordStore<CleanSideSnapshot> {
  constructor(adapter: DataAdapter, pluginDir: string, deviceId: string) {
    super(
      adapter,
      `${pluginDir}/conflict-clean-${deviceId}.json`,
      '[CleanSideStore] Failed to parse clean-side store; starting empty',
    );
  }

  size(): number {
    return this.paths().length;
  }
}
