// Frontmatter/YAML doubles shared by the 'obsidian' test doubles of every layer, so merges behave the same in all of
// them. Backed by the yaml package (test double only; production uses Obsidian's).
import { parse as parseYamlText, stringify as stringifyYamlText } from 'yaml';

// Obsidian returns null for empty / whitespace-only input; short-circuit it before the YAML library.
export function parseYaml(s: string): any {
  if (s == null) return null;
  if (s.trim() === '') return null;
  return parseYamlText(s);
}

// version '1.1' quotes scalars a YAML 1.1 reader would retype (yes, n, dates), matching the output the
// merge tests were written against; parse stays 1.2 core. lineWidth 0 disables folding.
const YAML_STRINGIFY_OPTIONS = { version: '1.1', singleQuote: true, lineWidth: 0 } as const;
export function stringifyYaml(obj: any): string {
  return stringifyYamlText(obj, YAML_STRINGIFY_OPTIONS);
}

export interface FrontMatterInfo {
  exists: boolean;
  frontmatter: string;
  // Start of the frontmatter contents (excluding the opening `---`).
  from: number;
  // End of the frontmatter contents (excluding the closing `---`).
  to: number;
  // Offset where the block ends (including the closing `---` and its newline).
  contentStart: number;
}

// Scalars become one-element arrays; entries are string-coerced and trimmed, with a leading `#`
// stripped. Null when absent. Duplicates are preserved (callers dedup).
export function parseFrontMatterStringArray(frontmatter: any, key: string | RegExp): string[] | null {
  if (frontmatter == null || typeof frontmatter !== 'object') return null;
  let value: any = null;
  if (key instanceof RegExp) {
    for (const k of Object.keys(frontmatter)) {
      if (key.test(k)) { value = frontmatter[k]; break; }
    }
  } else if (Object.prototype.hasOwnProperty.call(frontmatter, key)) {
    value = frontmatter[key];
  }
  if (value == null) return null;
  const items = Array.isArray(value) ? value : [value];
  const out: string[] = [];
  for (const item of items) {
    if (item == null) continue;
    let s: string;
    if (typeof item === 'string') s = item;
    else if (typeof item === 'number' || typeof item === 'boolean') s = String(item);
    else continue;
    s = s.trim().replace(/^#/, '');
    if (s.length > 0) out.push(s);
  }
  return out;
}
