import type { FrontMatterInfo } from 'obsidian';

const OPENING_FENCE = /^---\r?\n/;
// The closing fence may carry trailing spaces or tabs; the opening one may not.
const CLOSING_FENCE = /\n---[ \t]*(?:\r?\n|$)/;

// Splits a note at its frontmatter fences by the rule of Obsidian 1.16.2, on every Obsidian version.
// The host's own getFrontMatterInfo is not called: up to 1.15.1 it does not end the block at a closing
// fence with trailing whitespace, so body text would be taken for frontmatter (docs/spec.md §16).
export function readFrontMatterInfo(content: string): FrontMatterInfo {
  const none: FrontMatterInfo = { exists: false, frontmatter: '', from: 0, to: 0, contentStart: 0 };
  const open = OPENING_FENCE.exec(content);
  if (!open) return none;
  // Searching the whole text is safe: the first "\n" that can precede a closing fence is the opening line's own.
  const close = CLOSING_FENCE.exec(content);
  if (!close) return none;
  const from = open[0].length;
  const to = close.index + 1;
  return { exists: true, frontmatter: content.slice(from, to), from, to, contentStart: close.index + close[0].length };
}
