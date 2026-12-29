import { diff3Merge } from 'node-diff3';
import { MergeResult } from '../../types';
import { IMergeStrategy } from './IMergeStrategy';

export class Diff3Strategy implements IMergeStrategy {
  merge(base: string, local: string, remote: string): MergeResult {
    try {
      // Use diff3Merge ({ok}|{conflict} regions), not merge(): its different result shape silently dropped
      // real conflicts (e.g. frontmatter).
      const localLines = local.split('\n');
      const baseLines = base.split('\n');
      const remoteLines = remote.split('\n');

      const result = diff3Merge(localLines, baseLines, remoteLines, { excludeFalseConflicts: true });

      let mergedContent = '';
      let conflictRegions = 0;

      for (const chunk of result) {
        if (chunk.ok) {
          mergedContent += chunk.ok.join('\n');
          if (chunk.ok.length > 0) mergedContent += '\n';
        } else if (chunk.conflict) {
          conflictRegions++;
          mergedContent += '<<<<<<< LOCAL\n';
          mergedContent += chunk.conflict.a.join('\n');
          if (chunk.conflict.a.length > 0) mergedContent += '\n';
          mergedContent += '=======\n';
          mergedContent += chunk.conflict.b.join('\n');
          if (chunk.conflict.b.length > 0) mergedContent += '\n';
          mergedContent += '>>>>>>> REMOTE\n';
        }
      }

      return {
        success: true,
        mergedContent,
        hadConflicts: conflictRegions > 0,
        conflictRegions,
      };
    } catch {
      return { success: false, mergedContent: local, hadConflicts: true, conflictRegions: -1 };
    }
  }
}
