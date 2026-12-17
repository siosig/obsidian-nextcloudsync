// Names under which a file system can reach one entry (docs/spec.md §9.3a): case folding, the NTFS stream suffix and
// trailing dots and spaces, the zero-width code points HFS+ ignores, composed and decomposed spellings (APFS and HFS+
// compare names by normalisation), and Windows 8.3 short names. The rules are
// those of the name-resolution documentation of these file systems; none is verified against a real volume here.

// U+200C-U+200F, U+202A-U+202E, U+206A-U+206F and U+FEFF: the code points git ignores when it matches `.git` on HFS+.
const IGNORABLE_CODE_POINTS = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;
const TRAILING_DOTS_AND_SPACES = /[. ]+$/;
// Nothing to strip from a name of only these characters, so its canonical form is its lower case. Nearly every
// vault path starts with such a name, and this skips the replacements on a hot path (every scope check).
const ORDINARY_NAME = /^[A-Za-z0-9_~-]+$/;
const LEADING_DOTS = /^\.+/;
const DIGITS = /^[0-9]+$/;
// A short name keeps the first six characters of the name, then `~` and a number (`.obsidian` -> `OBSIDI~1`).
const SHORT_NAME_BASE_LENGTH = 6;
// The short-name rule is derived only for a plain stem: dots, spaces and other characters change how Windows builds it.
const PLAIN_STEM = /^[a-z0-9_-]+$/;

interface ProtectedForm {
  canonical: string;
  shortNamePrefix: string | null;
}

// The protected names are few and fixed per vault, so their derived forms are computed once.
const protectedForms = new Map<string, ProtectedForm>();

/** The form two names share when a file system resolves them to the same entry. */
export function canonicalName(name: string): string {
  if (ORDINARY_NAME.test(name)) return name.toLowerCase();
  const colon = name.indexOf(':');
  const withoutStream = colon < 0 ? name : name.slice(0, colon);
  // Upper-casing first folds characters such as `ſ` and `ı`, which only the upper-case mapping reaches.
  return withoutStream
    .replace(IGNORABLE_CODE_POINTS, '')
    .replace(TRAILING_DOTS_AND_SPACES, '')
    .normalize('NFC')
    .toUpperCase()
    .toLowerCase();
}

function protectedForm(name: string): ProtectedForm {
  let form = protectedForms.get(name);
  if (form === undefined) {
    const canonical = canonicalName(name);
    const stem = canonical.replace(LEADING_DOTS, '');
    form = { canonical, shortNamePrefix: PLAIN_STEM.test(stem) ? stem.slice(0, SHORT_NAME_BASE_LENGTH) : null };
    protectedForms.set(name, form);
  }
  return form;
}

function isShortNameOf(canonicalCandidate: string, prefix: string): boolean {
  return (
    canonicalCandidate.startsWith(prefix) &&
    canonicalCandidate.charAt(prefix.length) === '~' &&
    DIGITS.test(canonicalCandidate.slice(prefix.length + 1))
  );
}

/** True when `candidate` is `protectedName` or another name that reaches the same entry. */
export function isNameAlias(candidate: string, protectedName: string): boolean {
  const folded = canonicalName(candidate);
  const target = protectedForm(protectedName);
  if (folded === target.canonical) return true;
  return target.shortNamePrefix !== null && isShortNameOf(folded, target.shortNamePrefix);
}

/** Folder-boundary match of `path` against `folder` (one or more segments), segment by segment through `isNameAlias`. */
export function isUnderFolderAlias(path: string, folder: string): boolean {
  const wanted = folder.split('/');
  const segments = path.split('/', wanted.length);
  if (segments.length < wanted.length) return false;
  return wanted.every((name, i) => isNameAlias(segments[i], name));
}

/** True for a path under another spelling of `folder`; the exact spelling is the folder itself, not an alias. */
export function isAliasSpelling(path: string, folder: string): boolean {
  const exact = path === folder || path.startsWith(`${folder}/`);
  return !exact && isUnderFolderAlias(path, folder);
}
