import { describe, it, expect } from '../../testkit';
import {
  coerceSemver,
  compareSemver,
  compareVersions,
  isSupportedNextcloudVersion,
  MIN_NEXTCLOUD_VERSION,
} from '../../../src/util/version';

describe('compareVersions', () => {
  it.each([
    ['33', '33', 0],
    ['33.0.0', '33', 0],
    ['33.0.4', '33', 1],
    ['32.0.5', '33', -1],
    ['34', '33', 1],
  ])('compareVersions(%s, %s) sign = %s', (a, b, sign) => {
    expect(Math.sign(compareVersions(a as string, b as string))).toBe(sign);
  });
});

describe('isSupportedNextcloudVersion', () => {
  it('treats the whole 33.x line (and above) as supported', () => {
    expect(isSupportedNextcloudVersion('33')).toBe(true);
    expect(isSupportedNextcloudVersion('33.0.0')).toBe(true);
    expect(isSupportedNextcloudVersion('33.0.4')).toBe(true);
    expect(isSupportedNextcloudVersion('34.1.2')).toBe(true);
  });

  it('flags servers below the recommended minimum', () => {
    expect(isSupportedNextcloudVersion('32.0.5')).toBe(false);
    expect(isSupportedNextcloudVersion('25')).toBe(false);
  });

  it('does not warn when the version is unknown/empty', () => {
    expect(isSupportedNextcloudVersion('')).toBe(true);
  });

  it('keeps the recommended minimum at the 33 major (Hub 26), not a patch pin', () => {
    expect(MIN_NEXTCLOUD_VERSION).toBe('33');
  });
});

describe('[SPEC:CPS-4] compareSemver', () => {
  it.each([
    ['1.2.0-beta.3', '1.2.0', -1],
    ['1.2.0-beta.2', '1.2.0-beta.10', -1],
    ['1.0.0-alpha', '1.0.0-beta', -1],
    ['1.10.0', '1.9.0', 1],
    ['1.2.3', '1.2.3', 0],
    ['abc', '1.0.0', 0],
    ['1.0.0', '', 0],
    ['', '', 0],
  ])('compareSemver(%j, %j) = %s', (a, b, expected) => {
    expect(compareSemver(a as string, b as string)).toBe(expected);
  });
});

const MAX_SAFE = '9007199254740991';
const UNSAFE = '9007199254740992';
const prereleaseOfLength = (length: number) => `1.0.0-${'a'.repeat(length - '1.0.0-'.length)}`;

// semver.org "precedence" example, lowest first.
const PRECEDENCE = [
  '1.0.0-alpha',
  '1.0.0-alpha.1',
  '1.0.0-alpha.beta',
  '1.0.0-beta',
  '1.0.0-beta.2',
  '1.0.0-beta.11',
  '1.0.0-rc.1',
  '1.0.0',
];

const PRECEDENCE_PAIRS: Array<[string, string, number]> = PRECEDENCE.flatMap((a, i) =>
  PRECEDENCE.map((b, j): [string, string, number] => [a, b, Math.sign(i - j)]),
);

const EDGE_PAIRS: Array<[string, string, number]> = [
  ['1.0.0+build.1', '1.0.0+build.2', 0],
  ['1.0.0+build', '1.0.0', 0],
  ['1.0.0-rc.1+b', '1.0.0-rc.1', 0],
  ['v1.2.3', '1.2.3', 0],
  ['v1.2.4', 'v1.2.3', 1],
  [' 1.2.3 ', '1.2.3', 0],
  ['\t1.2.4\n', '1.2.3', 1],
  ['=1.2.3', '1.0.0', 0],
  ['V1.2.3', '1.0.0', 0],
  ['01.2.3', '1.0.0', 0],
  ['1.02.3', '1.0.0', 0],
  ['1.2.03', '1.0.0', 0],
  ['1.0.0-01', '1.0.0', 0],
  ['1.0.0-0a', '1.0.0', -1],
  ['1.0.0-0', '1.0.0-a', -1],
  [`${MAX_SAFE}.0.0`, '1.0.0', 1],
  [`${UNSAFE}.0.0`, '1.0.0', 0],
  [`0.${MAX_SAFE}.0`, '0.1.0', 1],
  [`0.${UNSAFE}.0`, '0.1.0', 0],
  [`0.0.${MAX_SAFE}`, '0.0.1', 1],
  [`0.0.${UNSAFE}`, '0.0.1', 0],
  [prereleaseOfLength(256), '1.0.0', -1],
  [prereleaseOfLength(257), '1.0.0', 0],
  ['1.2', '1.0.0', 0],
  ['1.2.3.4', '1.0.0', 0],
  ['1.2.3-', '1.0.0', 0],
  ['1.2.3+', '1.0.0', 0],
  ['1.2.3-a..b', '1.0.0', 0],
  ['1.2.3-a_b', '1.0.0', 0],
  ['-1.2.3', '1.0.0', 0],
  ['1.2.x', '1.0.0', 0],
];

describe('[SPEC:CPS-4] compareSemver precedence and edge inputs', () => {
  it.each([...PRECEDENCE_PAIRS, ...EDGE_PAIRS])('compareSemver(%j, %j) = %s', (a, b, expected) => {
    expect(compareSemver(a, b)).toBe(expected);
  });

  it.each([...PRECEDENCE_PAIRS, ...EDGE_PAIRS])('compareSemver(%j, %j) is antisymmetric', (a, b, _expected) => {
    expect(compareSemver(a, b) + compareSemver(b, a)).toBe(0);
  });

  // Above 2^53 Number() would round both identifiers to the same value.
  it('orders numeric prerelease identifiers beyond the safe integer range', () => {
    expect(compareSemver(`1.0.0-${UNSAFE}`, '1.0.0-9007199254740993')).toBe(-1);
  });
});

describe('[SPEC:CPS-8] coerceSemver', () => {
  it.each<[string, string | null]>([
    ['1', '1.0.0'],
    ['1.10', '1.10.0'],
    ['v1.2', '1.2.0'],
    ['1.2.3.4', '1.2.3'],
    ['1.2.3-beta', '1.2.3'],
    ['1'.repeat(16), `${'1'.repeat(16)}.0.0`],
    ['1'.repeat(17), null],
    [MAX_SAFE, `${MAX_SAFE}.0.0`],
    [UNSAFE, null],
    ['01.2', null],
    ['app 1.5 or later', '1.5.0'],
    ['abc', null],
    ['', null],
  ])('coerceSemver(%j) = %j', (value, expected) => {
    expect(coerceSemver(value)).toBe(expected);
  });
});
