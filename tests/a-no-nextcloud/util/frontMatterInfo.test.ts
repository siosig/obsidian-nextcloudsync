import { describe, it, expect } from '../../testkit';
import { readFrontMatterInfo } from '../../../src/util/frontMatterInfo';
import { FRONTMATTER_INFO_CORPUS } from '../../fixtures/frontMatterInfo';

describe('[SPEC:FMI-2] readFrontMatterInfo matches the recorded corpus', () => {
  it.each(FRONTMATTER_INFO_CORPUS.map(({ input, expected }) => [JSON.stringify(input), input, expected] as const))(
    '[SPEC:FMI-2] matches for %s',
    (_label, input, expected) => {
      expect(readFrontMatterInfo(input)).toEqual(expected);
    },
  );
});

describe('[SPEC:FMI-2] readFrontMatterInfo', () => {
  it('[SPEC:FMI-2] treats only the leading fence as frontmatter, not a body --- (thematic break)', () => {
    const content = '---\ntags: [a]\n---\n# H\n---\nx';
    const info = readFrontMatterInfo(content);
    expect(info.exists).toBe(true);
    // Obsidian keeps the line terminator that precedes the closing fence.
    expect(info.frontmatter).toBe('tags: [a]\n');
    // Offsets bound the inner YAML text exactly.
    expect(content.slice(info.from, info.to)).toBe('tags: [a]\n');
    // The body (starting at the first heading) still contains the trailing --- break.
    const body = content.slice(info.contentStart);
    expect(body).toBe('# H\n---\nx');
    expect(body).toContain('---');
  });

  it('[SPEC:FMI-2] recognizes CRLF fences', () => {
    const content = '---\r\ntags: [a]\r\n---\r\n\u672c\u6587';
    const info = readFrontMatterInfo(content);
    expect(info.exists).toBe(true);
    expect(info.frontmatter).toBe('tags: [a]\r\n');
    expect(content.slice(info.contentStart)).toBe('\u672c\u6587');
  });

  it('[SPEC:FMI-2] reports exists=false when the content does not open with a fence', () => {
    const content = '# Heading\n---\ntags: [a]\n---\n';
    const info = readFrontMatterInfo(content);
    expect(info.exists).toBe(false);
    expect(info.frontmatter).toBe('');
  });

  it('[SPEC:FMI-2] recognizes an empty frontmatter block', () => {
    const info = readFrontMatterInfo('---\n---');
    expect(info.exists).toBe(true);
    expect(info.frontmatter).toBe('');
    expect(info.from).toBe(info.to);
  });

  it('[SPEC:FMI-2] reports exists=false for an unterminated fence', () => {
    const info = readFrontMatterInfo('---\ntags: [a]\nno closing fence');
    expect(info.exists).toBe(false);
  });
});
