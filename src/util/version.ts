// A recommended minimum, not a hard gate: older servers still connect and sync (features degrade via
// capability detection) and the settings screen shows a recommendation banner.
export const MIN_NEXTCLOUD_VERSION = '33';

export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

// An empty/unknown version counts as supported: no warning on missing data.
export function isSupportedNextcloudVersion(version: string): boolean {
  if (!version) return true;
  return compareVersions(version, MIN_NEXTCLOUD_VERSION) >= 0;
}

const MAX_VERSION_LENGTH = 256;
const NUMERIC = '0|[1-9]\\d*';
const PRERELEASE_ID = `(?:${NUMERIC}|\\d*[a-zA-Z-][a-zA-Z0-9-]*)`;
const FULL_VERSION = new RegExp(
  `^v?(${NUMERIC})\\.(${NUMERIC})\\.(${NUMERIC})(?:-(${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*))?(?:\\+[a-zA-Z0-9-]+(?:\\.[a-zA-Z0-9-]+)*)?$`,
);
const LOOSE_VERSION = /(?:^|\D)(\d{1,16})(?:\.(\d{1,16}))?(?:\.(\d{1,16}))?(?:$|\D)/;

interface ParsedVersion {
  core: [number, number, number];
  pre: string[];
}

function parseSemver(value: string): ParsedVersion | null {
  if (value.length > MAX_VERSION_LENGTH) return null;
  const m = FULL_VERSION.exec(value.trim());
  if (!m) return null;
  const core: ParsedVersion['core'] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (!core.every(Number.isSafeInteger)) return null;
  return { core, pre: m[4] === undefined ? [] : m[4].split('.') };
}

function order<T extends string | number>(a: T, b: T): -1 | 0 | 1 {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareIdentifier(a: string, b: string): -1 | 0 | 1 {
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  // No leading zeros, so the longer number is the larger one; Number() would round above 2^53.
  if (aNumeric && bNumeric) return order(a.length, b.length) || order(a, b);
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
  return order(a, b);
}

/** Semver precedence of two plugin versions; 0 when either side is not valid semver (docs/spec.md §7, CPS-4). */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) {
    const diff = order(x.core[i], y.core[i]);
    if (diff) return diff;
  }
  // A release ranks above any of its prereleases.
  if (!x.pre.length || !y.pre.length) return order(y.pre.length ? 1 : 0, x.pre.length ? 1 : 0);
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++) {
    const diff = compareIdentifier(x.pre[i], y.pre[i]);
    if (diff) return diff;
  }
  return order(x.pre.length, y.pre.length);
}

/** The first version-like number in `value` as `x.y.z`, missing parts filled with 0; null when there is none. */
export function coerceSemver(value: string): string | null {
  const m = LOOSE_VERSION.exec(value);
  if (!m) return null;
  const version = `${m[1]}.${m[2] ?? '0'}.${m[3] ?? '0'}`;
  return parseSemver(version) ? version : null;
}
