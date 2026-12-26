export interface FrontMatterInfoShape {
  exists: boolean;
  frontmatter: string;
  from: number;
  to: number;
  contentStart: number;
}

// Values returned by getFrontMatterInfo of Obsidian 1.16.2.
export const FRONTMATTER_INFO_CORPUS: ReadonlyArray<{ input: string; expected: FrontMatterInfoShape }> = [
  { input: '---\na: 1\n---\nbody\n', expected: { exists: true, frontmatter: 'a: 1\n', from: 4, to: 9, contentStart: 13 } },
  { input: '---\na: 1\n---\n\nbody', expected: { exists: true, frontmatter: 'a: 1\n', from: 4, to: 9, contentStart: 13 } },
  { input: '---\na: 1\n---', expected: { exists: true, frontmatter: 'a: 1\n', from: 4, to: 9, contentStart: 12 } },
  { input: '---\n---\nbody', expected: { exists: true, frontmatter: '', from: 4, to: 4, contentStart: 8 } },
  { input: '---\r\na: 1\r\n---\r\nbody', expected: { exists: true, frontmatter: 'a: 1\r\n', from: 5, to: 11, contentStart: 16 } },
  { input: 'no fm\n---\nx', expected: { exists: false, frontmatter: '', from: 0, to: 0, contentStart: 0 } },
  { input: '---\na: 1\nno close', expected: { exists: false, frontmatter: '', from: 0, to: 0, contentStart: 0 } },
  { input: '---\na: 1\n\n---\nbody', expected: { exists: true, frontmatter: 'a: 1\n\n', from: 4, to: 10, contentStart: 14 } },
  { input: '', expected: { exists: false, frontmatter: '', from: 0, to: 0, contentStart: 0 } },
  { input: '---\ntitle: x\n----\n---\nb', expected: { exists: true, frontmatter: 'title: x\n----\n', from: 4, to: 18, contentStart: 22 } },
  { input: '---\na: 1\n--- \nbody\n---\nrest', expected: { exists: true, frontmatter: 'a: 1\n', from: 4, to: 9, contentStart: 14 } },
  { input: '---\na: 1\n---\t\nbody\n---\nrest', expected: { exists: true, frontmatter: 'a: 1\n', from: 4, to: 9, contentStart: 14 } },
  { input: '---\na: 1\n---  \t \nbody', expected: { exists: true, frontmatter: 'a: 1\n', from: 4, to: 9, contentStart: 17 } },
  { input: '---\na: 1\n--- ', expected: { exists: true, frontmatter: 'a: 1\n', from: 4, to: 9, contentStart: 13 } },
  { input: '---\na: 1\n--- \r\nbody', expected: { exists: true, frontmatter: 'a: 1\n', from: 4, to: 9, contentStart: 15 } },
  { input: '---\r\na: 1\r\n---\t\r\nbody', expected: { exists: true, frontmatter: 'a: 1\r\n', from: 5, to: 11, contentStart: 17 } },
  { input: '--- \na: 1\n---\nbody', expected: { exists: false, frontmatter: '', from: 0, to: 0, contentStart: 0 } },
  { input: '---\t\na: 1\n---\nbody', expected: { exists: false, frontmatter: '', from: 0, to: 0, contentStart: 0 } },
  { input: '--- \r\na: 1\r\n---\r\nbody', expected: { exists: false, frontmatter: '', from: 0, to: 0, contentStart: 0 } },
  { input: ' ---\na: 1\n---\nbody', expected: { exists: false, frontmatter: '', from: 0, to: 0, contentStart: 0 } },
  { input: '---\na: 1\n ---\nbody', expected: { exists: false, frontmatter: '', from: 0, to: 0, contentStart: 0 } },
  { input: '---\na: 1\n--- x\nbody\n---\nrest', expected: { exists: true, frontmatter: 'a: 1\n--- x\nbody\n', from: 4, to: 20, contentStart: 24 } },
  { input: '---\na: 1\n----\nbody\n---\nrest', expected: { exists: true, frontmatter: 'a: 1\n----\nbody\n', from: 4, to: 19, contentStart: 23 } },
  { input: '---\na: 1\n---\u00a0\nbody\n---\nrest', expected: { exists: true, frontmatter: 'a: 1\n---\u00a0\nbody\n', from: 4, to: 19, contentStart: 23 } },
  { input: '---\na: 1\n---\u3000\nbody\n---\nrest', expected: { exists: true, frontmatter: 'a: 1\n---\u3000\nbody\n', from: 4, to: 19, contentStart: 23 } },
  { input: '---\na: 1\n---\u000b\nbody\n---\nrest', expected: { exists: true, frontmatter: 'a: 1\n---\u000b\nbody\n', from: 4, to: 19, contentStart: 23 } },
  { input: '---\na: 1\n...\nbody\n---\nrest', expected: { exists: true, frontmatter: 'a: 1\n...\nbody\n', from: 4, to: 18, contentStart: 22 } },
  { input: '\ufeff---\na: 1\n---\nbody', expected: { exists: false, frontmatter: '', from: 0, to: 0, contentStart: 0 } },
  { input: '---\n--- \nbody', expected: { exists: true, frontmatter: '', from: 4, to: 4, contentStart: 9 } },
  { input: '---\na: |\n  x\n  ---\n---\nbody', expected: { exists: true, frontmatter: 'a: |\n  x\n  ---\n', from: 4, to: 19, contentStart: 23 } },
  { input: '---\na: 1\n---\rbody', expected: { exists: false, frontmatter: '', from: 0, to: 0, contentStart: 0 } },
  { input: '---\na: x---\n---\nbody', expected: { exists: true, frontmatter: 'a: x---\n', from: 4, to: 12, contentStart: 16 } },
  { input: '---\na: x--- \nb: 2\n---\nbody', expected: { exists: true, frontmatter: 'a: x--- \nb: 2\n', from: 4, to: 18, contentStart: 22 } },
  { input: '---', expected: { exists: false, frontmatter: '', from: 0, to: 0, contentStart: 0 } },
  { input: '---\n', expected: { exists: false, frontmatter: '', from: 0, to: 0, contentStart: 0 } },
  { input: '---\n---', expected: { exists: true, frontmatter: '', from: 4, to: 4, contentStart: 7 } },
  { input: '\n---\na: 1\n---\nbody', expected: { exists: false, frontmatter: '', from: 0, to: 0, contentStart: 0 } },
  { input: '---yaml\na: 1\n---\nb', expected: { exists: false, frontmatter: '', from: 0, to: 0, contentStart: 0 } },
  { input: '---\na: 1\n--- \n--- \nrest', expected: { exists: true, frontmatter: 'a: 1\n', from: 4, to: 9, contentStart: 14 } },
  { input: '---\na: 1\n---\n\n\nbody', expected: { exists: true, frontmatter: 'a: 1\n', from: 4, to: 9, contentStart: 13 } },
  { input: '---\n\n---\nbody', expected: { exists: true, frontmatter: '\n', from: 4, to: 5, contentStart: 9 } },
  { input: '---\n \n--- \nbody', expected: { exists: true, frontmatter: ' \n', from: 4, to: 6, contentStart: 11 } },
];
