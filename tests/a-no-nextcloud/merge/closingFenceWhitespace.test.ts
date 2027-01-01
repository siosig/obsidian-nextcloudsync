import { describe, it, expect } from '../../testkit';
import { MergeEngine } from '../../../src/sync/merge/MergeEngine';
import { MergeResult } from '../../../src/types';

function merge(base: string, local: string, remote: string): MergeResult {
  return new MergeEngine().resolveMarkdown(base, local, remote, {
    frontmatterStrategy: 'merge',
    bodyStrategy: 'merge',
    ctx: { conflictStrategy: 'conflict-markers', localMtime: 1, remoteMtime: 2 },
  });
}

// The merge must not depend on the host: up to Obsidian 1.15.1 its getFrontMatterInfo read these fences differently.
describe.each([
  ['a space', '--- \n'],
  ['a tab', '---\t\n'],
  ['spaces and tabs with CRLF', '--- \t\r\n'],
])('[SPEC:HFM-15] closing fence followed by %s', (_label, fence) => {
  const note = (a: string, intro: string, outro: string): string =>
    `---\ntitle: ${a}\n${fence}${intro}\n\nmiddle\n\n---\n\n${outro}\n`;

  it('[SPEC:HFM-15] keeps body edits of both sides when the body has a thematic break', () => {
    const r = merge(note('x', 'intro', 'outro'), note('x', 'intro local', 'outro'), note('x', 'intro', 'outro remote'));
    expect(r.hadConflicts).toBe(false);
    expect(r.mergedContent.trimEnd()).toBe(note('x', 'intro local', 'outro remote').trimEnd());
  });

  it('[SPEC:HFM-15] merges a frontmatter edit with a body edit', () => {
    const r = merge(note('x', 'intro', 'outro'), note('changed', 'intro', 'outro'), note('x', 'intro', 'outro remote'));
    expect(r.hadConflicts).toBe(false);
    expect(r.mergedContent).toContain('title: changed');
    expect(r.mergedContent).toContain('outro remote');
  });

  it('[SPEC:HFM-15] writes no marker into the block when the body has no thematic break', () => {
    const plain = (a: string): string => `---\ntitle: ${a}\n${fence}body\n`;
    const r = merge(plain('x'), plain('local'), plain('remote'));
    expect(r.hadConflicts).toBe(false);
    expect(r.mergedContent).toBe('---\ntitle: remote\n---\nbody\n');
  });

  it('[SPEC:HFM-15] keeps the block and its fence byte for byte when the frontmatter is equal', () => {
    const same = note('x', 'intro', 'outro');
    expect(merge(same, same, same).mergedContent).toBe(same);
  });

  it('[SPEC:HFM-15] a fence that differs only in trailing whitespace is not a frontmatter change', () => {
    const clean = note('x', 'intro', 'outro').replace(fence, '---\n');
    const r = merge(clean, note('x', 'intro local', 'outro'), clean.replace('outro', 'outro remote'));
    expect(r.hadConflicts).toBe(false);
    expect(r.mergedContent.trimEnd()).toBe(note('x', 'intro local', 'outro remote').trimEnd());
  });
});
