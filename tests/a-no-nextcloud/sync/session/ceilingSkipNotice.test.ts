// Direct tests for the two skip kinds that sit next to the over-the-limit skip (docs/spec.md §9.4b, §9.4c): a
// file that could not be transferred in parts, and a file left out because the app stopped twice while
// processing the same version.
// - SyncJournal.recordCeilingSkip and recordQuarantineSkip are the only writers of
//   SyncSessionSummary.ceilingSkippedPaths and quarantinedPaths: each deduplicates by path, logs the first
//   record of a path once, never throws, and never notifies.
// - OversizeSkipNotifier.sessionFinished turns the three tallies into up to three notices at the end of a
//   manual sync (size limit, then request-size ceiling, then crash guard) and only logs after an automatic one.
import { describe, it, expect, beforeEach, doubles, type Mock } from '../../../testkit';
import { Notice } from '../../support/obsidian';
import { makeSummary } from '../../support/engineHarness';
import { SyncJournal, SyncJournalDeps } from '../../../../src/sync/session/SyncJournal';
import {
  OversizeSkipNotifier, OversizeSkipNotifierDeps, OVERSIZE_SKIP_NOTICE_MS,
  ceilingSkipNoticeText, oversizeSkipNoticeText, quarantineNoticeText,
} from '../../../../src/sync/session/OversizeSkipNotifier';
import type {
  CeilingSkip, CeilingSkipReason, CrashEntry, SyncSessionSummary, SyncTrigger,
} from '../../../../src/types';

interface LogEntry { m: string; level?: string }

const LIMIT_MB = 0.001;
const CEILING_PREFIX = 'request-limit: skipped ';
const CRASH_PREFIX = 'crash-guard: skipped ';

function ceiling(path: string, direction: CeilingSkip['direction'], reason: CeilingSkipReason = 'no-partial-response', sizeBytes = 2048): CeilingSkip {
  return { path, sizeBytes, limitMB: LIMIT_MB, direction, reason };
}

function crash(path: string, direction: CrashEntry['direction'], version = 'r="e1";l=-'): CrashEntry {
  return { path, direction, version };
}

function journalWithLogger() {
  const entries: LogEntry[] = [];
  const logger = {
    log: doubles.fn(async (m: string, level?: string) => { entries.push({ m, level }); }),
  };
  const notify = doubles.fn();
  // A subtype of SyncJournalDeps: the journal has no notify dependency, so a call would be a contract break.
  const deps: SyncJournalDeps & { notify: Mock } = { logger, notify };
  const journal = new SyncJournal(deps);
  return { journal, entries, logger, notify };
}

function linesWith(entries: LogEntry[], prefix: string): string[] {
  return entries.map((e) => e.m).filter((m) => m.startsWith(prefix));
}

beforeEach(() => {
  Notice.instances = [];
});

describe('[SPEC:RQC-12][SPEC:CGD-6] the tallies on a new summary', () => {
  it('[SPEC:RQC-12] ceilingSkippedPaths starts as an empty Set', () => {
    const { journal } = journalWithLogger();
    const summary = journal.newSummary();
    expect(summary.ceilingSkippedPaths).toBeInstanceOf(Set);
    expect(summary.ceilingSkippedPaths.size).toBe(0);
  });

  it('[SPEC:CGD-6] quarantinedPaths starts as an empty Set', () => {
    const { journal } = journalWithLogger();
    const summary = journal.newSummary();
    expect(summary.quarantinedPaths).toBeInstanceOf(Set);
    expect(summary.quarantinedPaths.size).toBe(0);
  });

  it('[SPEC:RQC-12][SPEC:CGD-6] the two Sets are separate from each other and from the over-the-limit tally', () => {
    const { journal } = journalWithLogger();
    const summary = journal.newSummary();
    expect(summary.ceilingSkippedPaths).not.toBe(summary.quarantinedPaths);
    expect(summary.ceilingSkippedPaths).not.toBe(summary.oversizeSkippedPaths);
    expect(summary.quarantinedPaths).not.toBe(summary.oversizeSkippedPaths);
  });

  it('[SPEC:RQC-12][SPEC:CGD-6] the Sets are not shared between summaries', () => {
    const { journal } = journalWithLogger();
    const first = journal.newSummary();
    const second = journal.newSummary();
    expect(second.ceilingSkippedPaths).not.toBe(first.ceilingSkippedPaths);
    expect(second.quarantinedPaths).not.toBe(first.quarantinedPaths);
  });
});

describe('[SPEC:RQC-12] SyncJournal.recordCeilingSkip', () => {
  describe('[SPEC:RQC-12] recording one skip', () => {
    it('[SPEC:RQC-12] adds the path to ceilingSkippedPaths only and logs one line in the documented format', () => {
      const { journal, entries } = journalWithLogger();
      const summary = journal.newSummary();

      journal.recordCeilingSkip(summary, ceiling('big.bin', 'download'));

      expect([...summary.ceilingSkippedPaths]).toEqual(['big.bin']);
      expect(summary.quarantinedPaths.size).toBe(0);
      expect(summary.oversizeSkippedPaths.size).toBe(0);
      expect(entries).toHaveLength(1);
      expect(entries[0].m).toBe('request-limit: skipped download (2048B > 0.001MB, no-partial-response) → big.bin');
      // Debug is the logger's default level, so the line is passed with no level or with 'debug'.
      expect([undefined, 'debug']).toContain(entries[0].level);
    });

    it('[SPEC:RQC-12] writes the direction, the byte size, the limit and the reason as given', () => {
      const { journal, entries } = journalWithLogger();
      const summary = journal.newSummary();

      journal.recordCeilingSkip(summary, {
        path: 'Attachments/video.mp4', sizeBytes: 314572800, limitMB: 100, direction: 'upload', reason: 'chunked-upload-unavailable',
      });

      expect(entries.map((e) => e.m)).toEqual([
        'request-limit: skipped upload (314572800B > 100MB, chunked-upload-unavailable) → Attachments/video.mp4',
      ]);
    });

    it.each<CeilingSkipReason>([
      'no-partial-response', 'content-range-mismatch', 'content-encoding', 'if-match-mismatch',
      'weak-etag', 'unknown', 'chunked-upload-unavailable',
    ])('[SPEC:RQC-12] names the reason %s in the log line', (reason) => {
      const { journal, entries } = journalWithLogger();
      const summary = journal.newSummary();

      journal.recordCeilingSkip(summary, ceiling('a.bin', 'download', reason));

      expect(entries.map((e) => e.m)).toEqual([
        `request-limit: skipped download (2048B > 0.001MB, ${reason}) → a.bin`,
      ]);
    });
  });

  describe('[SPEC:RQC-12] deduplication by path', () => {
    it('[SPEC:RQC-12] a second record of the same path adds nothing to the Set and nothing to the log', () => {
      const { journal, entries } = journalWithLogger();
      const summary = journal.newSummary();

      journal.recordCeilingSkip(summary, ceiling('big.bin', 'download'));
      journal.recordCeilingSkip(summary, ceiling('big.bin', 'download'));

      expect(summary.ceilingSkippedPaths.size).toBe(1);
      expect(linesWith(entries, CEILING_PREFIX)).toHaveLength(1);
    });

    it('[SPEC:RQC-12] ignores repeats of a path whatever direction, reason, size or limit they carry', () => {
      const { journal, entries } = journalWithLogger();
      const summary = journal.newSummary();

      journal.recordCeilingSkip(summary, ceiling('a.bin', 'download', 'no-partial-response'));
      journal.recordCeilingSkip(summary, ceiling('a.bin', 'upload', 'chunked-upload-unavailable'));
      journal.recordCeilingSkip(summary, { path: 'a.bin', sizeBytes: 9999, limitMB: 0.002, direction: 'download', reason: 'weak-etag' });

      expect(summary.ceilingSkippedPaths.size).toBe(1);
      expect(entries.map((e) => e.m)).toEqual([
        'request-limit: skipped download (2048B > 0.001MB, no-partial-response) → a.bin',
      ]);
    });

    it('[SPEC:RQC-12] counts and logs each different path once', () => {
      const { journal, entries } = journalWithLogger();
      const summary = journal.newSummary();

      journal.recordCeilingSkip(summary, ceiling('down.bin', 'download'));
      journal.recordCeilingSkip(summary, ceiling('up.bin', 'upload', 'chunked-upload-unavailable'));
      journal.recordCeilingSkip(summary, ceiling('down.bin', 'download'));

      expect([...summary.ceilingSkippedPaths].sort()).toEqual(['down.bin', 'up.bin']);
      expect(linesWith(entries, CEILING_PREFIX)).toHaveLength(2);
    });

    it('[SPEC:RQC-12] a path already in the over-the-limit tally is still recorded in its own tally', () => {
      const { journal, entries } = journalWithLogger();
      const summary = journal.newSummary();

      journal.recordOversizeSkip(summary, { path: 'a.bin', sizeBytes: 2048, limitMB: LIMIT_MB, direction: 'download' });
      journal.recordCeilingSkip(summary, ceiling('a.bin', 'download'));

      expect(summary.oversizeSkippedPaths.has('a.bin')).toBe(true);
      expect(summary.ceilingSkippedPaths.has('a.bin')).toBe(true);
      expect(entries).toHaveLength(2);
    });
  });

  describe('[SPEC:RQC-12] per-summary isolation', () => {
    it('[SPEC:RQC-12] the same path is logged again in a new summary and leaves the old one untouched', () => {
      const { journal, entries } = journalWithLogger();
      const first = journal.newSummary();
      journal.recordCeilingSkip(first, ceiling('a.bin', 'download'));

      const second = journal.newSummary();
      expect(second.ceilingSkippedPaths.size).toBe(0);
      journal.recordCeilingSkip(second, ceiling('a.bin', 'download'));

      expect(first.ceilingSkippedPaths.size).toBe(1);
      expect(second.ceilingSkippedPaths.size).toBe(1);
      expect(linesWith(entries, CEILING_PREFIX)).toHaveLength(2);
    });
  });

  describe('[SPEC:RQC-12] never throws', () => {
    it('[SPEC:RQC-12] works without a logger and still records the path', () => {
      const journal = new SyncJournal({});
      const summary = journal.newSummary();

      expect(() => journal.recordCeilingSkip(summary, ceiling('a.bin', 'download'))).not.toThrow();

      expect(summary.ceilingSkippedPaths.has('a.bin')).toBe(true);
    });

    it('[SPEC:RQC-12] does not throw when logger.log throws synchronously, and still records the path', () => {
      const logger = {
        log: doubles.fn((): Promise<void> => { throw new Error('logger exploded'); }),
      };
      const journal = new SyncJournal({ logger });
      const summary = journal.newSummary();

      expect(() => journal.recordCeilingSkip(summary, ceiling('a.bin', 'download'))).not.toThrow();

      expect(logger.log).toHaveBeenCalledTimes(1);
      expect(summary.ceilingSkippedPaths.has('a.bin')).toBe(true);
    });

    it('[SPEC:RQC-12] does not throw when logger.log rejects, and still records the path', async () => {
      const logger = {
        log: doubles.fn((): Promise<void> => Promise.reject(new Error('disk full'))),
      };
      const journal = new SyncJournal({ logger });
      const summary = journal.newSummary();

      expect(() => journal.recordCeilingSkip(summary, ceiling('a.bin', 'upload'))).not.toThrow();
      // Let the rejected promise settle so an unhandled rejection would surface inside this test.
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(logger.log).toHaveBeenCalledTimes(1);
      expect(summary.ceilingSkippedPaths.has('a.bin')).toBe(true);
    });

    it('[SPEC:RQC-12] keeps counting later paths after a logger failure', () => {
      const logger = {
        log: doubles.fn((): Promise<void> => { throw new Error('logger exploded'); }),
      };
      const journal = new SyncJournal({ logger });
      const summary = journal.newSummary();

      journal.recordCeilingSkip(summary, ceiling('a.bin', 'download'));
      journal.recordCeilingSkip(summary, ceiling('b.bin', 'upload'));
      journal.recordCeilingSkip(summary, ceiling('a.bin', 'upload'));

      expect(summary.ceilingSkippedPaths.size).toBe(2);
      // Only the first record of each path reaches the logger.
      expect(logger.log).toHaveBeenCalledTimes(2);
    });
  });

  describe('[SPEC:RQC-12] leaves errors and retries alone', () => {
    it('[SPEC:RQC-12] never notifies and changes neither errorCount, errors nor retriedFiles', () => {
      const { journal, notify } = journalWithLogger();
      const summary = journal.newSummary();

      journal.recordCeilingSkip(summary, ceiling('a.bin', 'download'));
      journal.recordCeilingSkip(summary, ceiling('b.bin', 'upload', 'chunked-upload-unavailable'));
      journal.recordCeilingSkip(summary, ceiling('a.bin', 'download'));

      expect(notify).not.toHaveBeenCalled();
      expect(Notice.instances).toHaveLength(0);
      expect(summary.errorCount).toBe(0);
      expect(summary.errors).toEqual([]);
      expect(summary.retriedFiles).toEqual([]);
    });

    it('[SPEC:RQC-12] keeps the errors an earlier step already recorded as they were', () => {
      const { journal } = journalWithLogger();
      const summary = journal.newSummary();
      journal.recordError(summary, 'x.md', new Error('boom'));
      const errorsBefore = [...summary.errors];

      journal.recordCeilingSkip(summary, ceiling('a.bin', 'download'));

      expect(summary.errorCount).toBe(1);
      expect(summary.errors).toEqual(errorsBefore);
    });
  });
});

describe('[SPEC:CGD-6] SyncJournal.recordQuarantineSkip', () => {
  describe('[SPEC:CGD-6] recording one skip', () => {
    it('[SPEC:CGD-6] adds the path to quarantinedPaths only and logs one line in the documented format', () => {
      const { journal, entries } = journalWithLogger();
      const summary = journal.newSummary();

      journal.recordQuarantineSkip(summary, crash('big.bin', 'down'));

      expect([...summary.quarantinedPaths]).toEqual(['big.bin']);
      expect(summary.ceilingSkippedPaths.size).toBe(0);
      expect(summary.oversizeSkippedPaths.size).toBe(0);
      expect(entries).toHaveLength(1);
      expect(entries[0].m).toBe('crash-guard: skipped down (r="e1";l=-) → big.bin');
      expect([undefined, 'debug']).toContain(entries[0].level);
    });

    it.each<[CrashEntry['direction'], string]>([
      ['down', 'r="e1";l=-'],
      ['up', 'r=-;l=2048:1700000000000'],
      ['both', 'r="e2";l=2048:1700000000000'],
    ])('[SPEC:CGD-6] writes the direction %s and the version as given', (direction, version) => {
      const { journal, entries } = journalWithLogger();
      const summary = journal.newSummary();

      journal.recordQuarantineSkip(summary, crash('Attachments/video.mp4', direction, version));

      expect(entries.map((e) => e.m)).toEqual([
        `crash-guard: skipped ${direction} (${version}) → Attachments/video.mp4`,
      ]);
    });
  });

  describe('[SPEC:CGD-6] deduplication by path', () => {
    it('[SPEC:CGD-6] a second record of the same path adds nothing to the Set and nothing to the log', () => {
      const { journal, entries } = journalWithLogger();
      const summary = journal.newSummary();

      journal.recordQuarantineSkip(summary, crash('big.bin', 'down'));
      journal.recordQuarantineSkip(summary, crash('big.bin', 'down'));

      expect(summary.quarantinedPaths.size).toBe(1);
      expect(linesWith(entries, CRASH_PREFIX)).toHaveLength(1);
    });

    it('[SPEC:CGD-6] ignores repeats of a path whatever direction or version they carry', () => {
      const { journal, entries } = journalWithLogger();
      const summary = journal.newSummary();

      journal.recordQuarantineSkip(summary, crash('a.bin', 'down', 'r="e1";l=-'));
      journal.recordQuarantineSkip(summary, crash('a.bin', 'up', 'r=-;l=2048:1'));
      journal.recordQuarantineSkip(summary, crash('a.bin', 'both', 'r="e9";l=4096:2'));

      expect(summary.quarantinedPaths.size).toBe(1);
      expect(entries.map((e) => e.m)).toEqual(['crash-guard: skipped down (r="e1";l=-) → a.bin']);
    });

    it('[SPEC:CGD-6] counts and logs each different path once', () => {
      const { journal, entries } = journalWithLogger();
      const summary = journal.newSummary();

      journal.recordQuarantineSkip(summary, crash('down.bin', 'down'));
      journal.recordQuarantineSkip(summary, crash('up.bin', 'up', 'r=-;l=2048:1'));
      journal.recordQuarantineSkip(summary, crash('down.bin', 'down'));

      expect([...summary.quarantinedPaths].sort()).toEqual(['down.bin', 'up.bin']);
      expect(linesWith(entries, CRASH_PREFIX)).toHaveLength(2);
    });

    it('[SPEC:CGD-6] a path already in the request-limit tally is still recorded in its own tally', () => {
      const { journal, entries } = journalWithLogger();
      const summary = journal.newSummary();

      journal.recordCeilingSkip(summary, ceiling('a.bin', 'download'));
      journal.recordQuarantineSkip(summary, crash('a.bin', 'down'));

      expect(summary.ceilingSkippedPaths.has('a.bin')).toBe(true);
      expect(summary.quarantinedPaths.has('a.bin')).toBe(true);
      expect(entries).toHaveLength(2);
      expect(linesWith(entries, CEILING_PREFIX)).toHaveLength(1);
      expect(linesWith(entries, CRASH_PREFIX)).toHaveLength(1);
    });
  });

  describe('[SPEC:CGD-6] per-summary isolation', () => {
    it('[SPEC:CGD-6] the same path is logged again in a new summary and leaves the old one untouched', () => {
      const { journal, entries } = journalWithLogger();
      const first = journal.newSummary();
      journal.recordQuarantineSkip(first, crash('a.bin', 'down'));

      const second = journal.newSummary();
      expect(second.quarantinedPaths.size).toBe(0);
      journal.recordQuarantineSkip(second, crash('a.bin', 'down'));

      expect(first.quarantinedPaths.size).toBe(1);
      expect(second.quarantinedPaths.size).toBe(1);
      expect(linesWith(entries, CRASH_PREFIX)).toHaveLength(2);
    });
  });

  describe('[SPEC:CGD-6] never throws', () => {
    it('[SPEC:CGD-6] works without a logger and still records the path', () => {
      const journal = new SyncJournal({});
      const summary = journal.newSummary();

      expect(() => journal.recordQuarantineSkip(summary, crash('a.bin', 'down'))).not.toThrow();

      expect(summary.quarantinedPaths.has('a.bin')).toBe(true);
    });

    it('[SPEC:CGD-6] does not throw when logger.log throws synchronously, and still records the path', () => {
      const logger = {
        log: doubles.fn((): Promise<void> => { throw new Error('logger exploded'); }),
      };
      const journal = new SyncJournal({ logger });
      const summary = journal.newSummary();

      expect(() => journal.recordQuarantineSkip(summary, crash('a.bin', 'down'))).not.toThrow();

      expect(logger.log).toHaveBeenCalledTimes(1);
      expect(summary.quarantinedPaths.has('a.bin')).toBe(true);
    });

    it('[SPEC:CGD-6] does not throw when logger.log rejects, and still records the path', async () => {
      const logger = {
        log: doubles.fn((): Promise<void> => Promise.reject(new Error('disk full'))),
      };
      const journal = new SyncJournal({ logger });
      const summary = journal.newSummary();

      expect(() => journal.recordQuarantineSkip(summary, crash('a.bin', 'up'))).not.toThrow();
      // Let the rejected promise settle so an unhandled rejection would surface inside this test.
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(logger.log).toHaveBeenCalledTimes(1);
      expect(summary.quarantinedPaths.has('a.bin')).toBe(true);
    });

    it('[SPEC:CGD-6] keeps counting later paths after a logger failure', () => {
      const logger = {
        log: doubles.fn((): Promise<void> => { throw new Error('logger exploded'); }),
      };
      const journal = new SyncJournal({ logger });
      const summary = journal.newSummary();

      journal.recordQuarantineSkip(summary, crash('a.bin', 'down'));
      journal.recordQuarantineSkip(summary, crash('b.bin', 'up'));
      journal.recordQuarantineSkip(summary, crash('a.bin', 'both'));

      expect(summary.quarantinedPaths.size).toBe(2);
      expect(logger.log).toHaveBeenCalledTimes(2);
    });
  });

  describe('[SPEC:CGD-6] leaves errors and retries alone', () => {
    it('[SPEC:CGD-6] never notifies and changes neither errorCount, errors nor retriedFiles', () => {
      const { journal, notify } = journalWithLogger();
      const summary = journal.newSummary();

      journal.recordQuarantineSkip(summary, crash('a.bin', 'down'));
      journal.recordQuarantineSkip(summary, crash('b.bin', 'up', 'r=-;l=2048:1'));
      journal.recordQuarantineSkip(summary, crash('a.bin', 'down'));

      expect(notify).not.toHaveBeenCalled();
      expect(Notice.instances).toHaveLength(0);
      expect(summary.errorCount).toBe(0);
      expect(summary.errors).toEqual([]);
      expect(summary.retriedFiles).toEqual([]);
    });

    it('[SPEC:CGD-6] keeps the errors an earlier step already recorded as they were', () => {
      const { journal } = journalWithLogger();
      const summary = journal.newSummary();
      journal.recordError(summary, 'x.md', new Error('boom'));
      const errorsBefore = [...summary.errors];

      journal.recordQuarantineSkip(summary, crash('a.bin', 'down'));

      expect(summary.errorCount).toBe(1);
      expect(summary.errors).toEqual(errorsBefore);
    });
  });
});

const CEILING_TEXT_ONE_100 =
  '⚠️ Skipped 1 file over the 100 MB request size limit: it could not be transferred in parts. Set "Maximum request size (MB)" to 0 to transfer it in one request (this can crash the app on mobile).';
const CEILING_TEXT_THREE_100 =
  '⚠️ Skipped 3 files over the 100 MB request size limit: they could not be transferred in parts. Set "Maximum request size (MB)" to 0 to transfer them in one request (this can crash the app on mobile).';
const QUARANTINE_TEXT_ONE =
  '⚠️ Skipped 1 file: the app stopped during its previous transfer. It will be tried again when the file changes.';
const QUARANTINE_TEXT_THREE =
  '⚠️ Skipped 3 files: the app stopped during their previous transfer. They will be tried again when the files change.';

const TRIGGERS: SyncTrigger[] = ['manual', 'automatic'];
const SIZE_PREFIX = 'size-limit: ';
const REQUEST_PREFIX = 'request-limit: ';
const GUARD_PREFIX = 'crash-guard: ';
const ALL_PREFIXES = [SIZE_PREFIX, REQUEST_PREFIX, GUARD_PREFIX];

interface Tallies { oversize?: string[]; ceiling?: string[]; quarantined?: string[] }

function summaryOf(tallies: Tallies): SyncSessionSummary {
  return {
    ...makeSummary(),
    oversizeSkippedPaths: new Set(tallies.oversize ?? []),
    ceilingSkippedPaths: new Set(tallies.ceiling ?? []),
    quarantinedPaths: new Set(tallies.quarantined ?? []),
  };
}

interface Limits { sizeMB: number; requestMB: number }

// The one place a notifier is built, so the deps shape is written once.
function buildNotifier(
  limits: Limits,
  notify: Mock<void, [string, number]>,
  logger?: OversizeSkipNotifierDeps['logger'],
  readRequestMB: () => number = () => limits.requestMB,
): OversizeSkipNotifier {
  return new OversizeSkipNotifier({
    maxFileSizeMB: () => limits.sizeMB,
    maxRequestSizeMB: readRequestMB,
    notify,
    logger,
  });
}

function setupNotifier(init: Partial<Limits> = {}) {
  const limits: Limits = { sizeMB: init.sizeMB ?? 20, requestMB: init.requestMB ?? 100 };
  const notify = doubles.fn<void, [string, number]>();
  const entries: LogEntry[] = [];
  const logger = { log: doubles.fn(async (m: string, level?: string) => { entries.push({ m, level }); }) };
  const notifier = buildNotifier(limits, notify, logger);
  return { limits, notify, entries, logger, notifier };
}

// A rejected log promise nobody handles is reported by the test runner only once the microtask queue has drained; a
// macrotask turn makes sure it has.
const flush = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

describe('[SPEC:RQC-11] ceilingSkipNoticeText', () => {
  it('[SPEC:RQC-11] uses the singular text for one file', () => {
    expect(ceilingSkipNoticeText(1, 100)).toBe(CEILING_TEXT_ONE_100);
  });

  it('[SPEC:RQC-11] uses the plural text for more than one file and prints the count', () => {
    expect(ceilingSkipNoticeText(3, 100)).toBe(CEILING_TEXT_THREE_100);
  });

  it('[SPEC:RQC-11] prints the count without a separator', () => {
    expect(ceilingSkipNoticeText(1000, 100)).toBe(
      '⚠️ Skipped 1000 files over the 100 MB request size limit: they could not be transferred in parts. Set "Maximum request size (MB)" to 0 to transfer them in one request (this can crash the app on mobile).',
    );
  });

  it('[SPEC:RQC-11] prints a fractional limit as is', () => {
    expect(ceilingSkipNoticeText(2, 0.001)).toBe(
      '⚠️ Skipped 2 files over the 0.001 MB request size limit: they could not be transferred in parts. Set "Maximum request size (MB)" to 0 to transfer them in one request (this can crash the app on mobile).',
    );
  });

  it('[SPEC:RQC-11] prints a limit of 0 as 0 MB without branching on it', () => {
    expect(ceilingSkipNoticeText(1, 0)).toBe(
      '⚠️ Skipped 1 file over the 0 MB request size limit: it could not be transferred in parts. Set "Maximum request size (MB)" to 0 to transfer it in one request (this can crash the app on mobile).',
    );
    expect(ceilingSkipNoticeText(2, 0)).toContain('over the 0 MB request size limit');
  });

  it('[SPEC:RQC-11] names the setting that lifts the ceiling and says nothing about a file path', () => {
    const text = ceilingSkipNoticeText(1, 100);
    expect(text).toContain('"Maximum request size (MB)"');
    expect(text).not.toContain('Maximum file size');
  });
});

describe('[SPEC:CGD-6] quarantineNoticeText', () => {
  it('[SPEC:CGD-6] uses the singular text for one file', () => {
    expect(quarantineNoticeText(1)).toBe(QUARANTINE_TEXT_ONE);
  });

  it('[SPEC:CGD-6] uses the plural text for more than one file and prints the count', () => {
    expect(quarantineNoticeText(3)).toBe(QUARANTINE_TEXT_THREE);
  });

  it('[SPEC:CGD-6] prints the count without a separator', () => {
    expect(quarantineNoticeText(1000)).toBe(
      '⚠️ Skipped 1000 files: the app stopped during their previous transfer. They will be tried again when the files change.',
    );
  });

  it('[SPEC:CGD-6] the two plural texts do not depend on a limit', () => {
    expect(quarantineNoticeText(2)).not.toContain('MB');
  });
});

describe('[SPEC:RQC-11][SPEC:RQC-12][SPEC:CGD-6] OversizeSkipNotifier.sessionFinished with the three kinds', () => {
  describe('[SPEC:RQC-11][SPEC:CGD-6] a manual sync', () => {
    it('[SPEC:RQC-11][SPEC:CGD-6] shows the size-limit notice, then the ceiling notice, then the quarantine notice, each once for 8 s', () => {
      const { notify, notifier } = setupNotifier({ sizeMB: 20, requestMB: 100 });

      notifier.sessionFinished(summaryOf({
        oversize: ['o1.bin', 'o2.bin'],
        ceiling: ['c1.bin', 'c2.bin', 'c3.bin'],
        quarantined: ['q1.bin'],
      }), 'manual');

      expect(OVERSIZE_SKIP_NOTICE_MS).toBe(8000);
      expect(notify.mock.calls).toEqual([
        [oversizeSkipNoticeText(2, 20), 8000],
        [CEILING_TEXT_THREE_100, 8000],
        [QUARANTINE_TEXT_ONE, 8000],
      ]);
    });

    it('[SPEC:RQC-11] shows only the ceiling notice when only a ceiling skip was recorded', () => {
      const { notify, notifier } = setupNotifier({ requestMB: 100 });

      notifier.sessionFinished(summaryOf({ ceiling: ['a.bin'] }), 'manual');

      expect(notify.mock.calls).toEqual([[CEILING_TEXT_ONE_100, 8000]]);
    });

    it('[SPEC:CGD-6] shows only the quarantine notice when only a quarantined path was recorded', () => {
      const { notify, notifier } = setupNotifier();

      notifier.sessionFinished(summaryOf({ quarantined: ['a.bin', 'b.bin', 'c.bin'] }), 'manual');

      expect(notify.mock.calls).toEqual([[QUARANTINE_TEXT_THREE, 8000]]);
    });

    it('[SPEC:RQC-11] shows only the size-limit notice when only an over-the-limit skip was recorded', () => {
      const { notify, notifier } = setupNotifier({ sizeMB: 20 });

      notifier.sessionFinished(summaryOf({ oversize: ['a.bin'] }), 'manual');

      expect(notify.mock.calls).toEqual([[oversizeSkipNoticeText(1, 20), 8000]]);
    });

    it('[SPEC:RQC-11][SPEC:CGD-6] shows the ceiling and quarantine notices in that order when the size limit has nothing', () => {
      const { notify, notifier } = setupNotifier({ requestMB: 100 });

      notifier.sessionFinished(summaryOf({ ceiling: ['a.bin'], quarantined: ['b.bin'] }), 'manual');

      expect(notify.mock.calls).toEqual([
        [CEILING_TEXT_ONE_100, 8000],
        [QUARANTINE_TEXT_ONE, 8000],
      ]);
    });

    it('[SPEC:RQC-11][SPEC:CGD-6] counts each kind apart: one path in all three tallies is one file in each notice', () => {
      const { notify, notifier } = setupNotifier({ sizeMB: 20, requestMB: 100 });

      notifier.sessionFinished(summaryOf({ oversize: ['a.bin'], ceiling: ['a.bin'], quarantined: ['a.bin'] }), 'manual');

      expect(notify.mock.calls).toEqual([
        [oversizeSkipNoticeText(1, 20), 8000],
        [CEILING_TEXT_ONE_100, 8000],
        [QUARANTINE_TEXT_ONE, 8000],
      ]);
    });

    it('[SPEC:RQC-11][SPEC:CGD-6] counts distinct paths, not skip events', () => {
      const { notify, notifier } = setupNotifier({ requestMB: 100 });

      notifier.sessionFinished(summaryOf({ ceiling: ['a.bin', 'a.bin', 'b.bin', 'c.bin'], quarantined: ['q.bin', 'q.bin'] }), 'manual');

      expect(notify.mock.calls).toEqual([
        [CEILING_TEXT_THREE_100, 8000],
        [QUARANTINE_TEXT_ONE, 8000],
      ]);
    });

    it('[SPEC:RQC-11][SPEC:CGD-6] never puts a skipped path into any text handed to notify', () => {
      const { notify, notifier } = setupNotifier();
      const ceilingPaths = ['secret/a.bin', 'dir/sub/b.bin'];
      const quarantinedPaths = ['private/c.bin'];

      notifier.sessionFinished(summaryOf({ ceiling: ceilingPaths, quarantined: quarantinedPaths }), 'manual');

      expect(notify).toHaveBeenCalledTimes(2);
      for (const [body] of notify.mock.calls) {
        for (const path of [...ceilingPaths, ...quarantinedPaths]) expect(body).not.toContain(path);
        expect(body).not.toContain('.bin');
      }
    });

    it('[SPEC:RQC-12][SPEC:CGD-6] logs a session line per kind as shown, in the documented format', () => {
      const { entries, notifier } = setupNotifier();

      notifier.sessionFinished(summaryOf({ oversize: ['o.bin'], ceiling: ['a.bin', 'b.bin'], quarantined: ['c.bin', 'd.bin', 'e.bin'] }), 'manual');

      expect(linesWith(entries, SIZE_PREFIX)).toEqual(['size-limit: session total=1 trigger=manual notice=shown']);
      expect(linesWith(entries, REQUEST_PREFIX)).toEqual(['request-limit: session total=2 trigger=manual notice=shown']);
      expect(linesWith(entries, GUARD_PREFIX)).toEqual(['crash-guard: session total=3 trigger=manual notice=shown']);
    });
  });

  describe('[SPEC:RQC-12][SPEC:CGD-6] an automatic sync', () => {
    it('[SPEC:RQC-12][SPEC:CGD-6] shows no notice of any kind and logs each kind as suppressed', () => {
      const { notify, entries, notifier } = setupNotifier();

      notifier.sessionFinished(summaryOf({ oversize: ['o.bin'], ceiling: ['a.bin', 'b.bin'], quarantined: ['c.bin', 'd.bin', 'e.bin'] }), 'automatic');

      expect(notify).not.toHaveBeenCalled();
      expect(linesWith(entries, SIZE_PREFIX)).toEqual(['size-limit: session total=1 trigger=automatic notice=suppressed']);
      expect(linesWith(entries, REQUEST_PREFIX)).toEqual(['request-limit: session total=2 trigger=automatic notice=suppressed']);
      expect(linesWith(entries, GUARD_PREFIX)).toEqual(['crash-guard: session total=3 trigger=automatic notice=suppressed']);
    });

    it('[SPEC:RQC-12] logs the request-limit line and no notice when only a ceiling skip was recorded', () => {
      const { notify, entries, notifier } = setupNotifier();

      notifier.sessionFinished(summaryOf({ ceiling: ['a.bin'] }), 'automatic');

      expect(notify).not.toHaveBeenCalled();
      expect(entries.map((e) => e.m)).toEqual(['request-limit: session total=1 trigger=automatic notice=suppressed']);
    });

    it('[SPEC:CGD-6] logs the crash-guard line and no notice when only a quarantined path was recorded', () => {
      const { notify, entries, notifier } = setupNotifier();

      notifier.sessionFinished(summaryOf({ quarantined: ['a.bin'] }), 'automatic');

      expect(notify).not.toHaveBeenCalled();
      expect(entries.map((e) => e.m)).toEqual(['crash-guard: session total=1 trigger=automatic notice=suppressed']);
    });
  });

  describe('[SPEC:RQC-12][SPEC:CGD-6] a kind with no skips', () => {
    it.each(TRIGGERS)('[SPEC:RQC-12][SPEC:CGD-6] does nothing and logs nothing when all three tallies are empty (%s)', (trigger) => {
      const { notify, entries, logger, notifier } = setupNotifier();

      notifier.sessionFinished(summaryOf({}), trigger);

      expect(notify).not.toHaveBeenCalled();
      expect(logger.log).not.toHaveBeenCalled();
      expect(entries).toEqual([]);
    });

    it.each(TRIGGERS)('[SPEC:RQC-12] writes no request-limit line and no crash-guard line when only the size-limit tally has paths (%s)', (trigger) => {
      const { entries, notifier } = setupNotifier();

      notifier.sessionFinished(summaryOf({ oversize: ['a.bin'] }), trigger);

      expect(linesWith(entries, SIZE_PREFIX)).toHaveLength(1);
      expect(linesWith(entries, REQUEST_PREFIX)).toEqual([]);
      expect(linesWith(entries, GUARD_PREFIX)).toEqual([]);
    });

    it.each(TRIGGERS)('[SPEC:RQC-12] writes no size-limit line and no crash-guard line when only the ceiling tally has paths (%s)', (trigger) => {
      const { entries, notifier } = setupNotifier();

      notifier.sessionFinished(summaryOf({ ceiling: ['a.bin'] }), trigger);

      expect(linesWith(entries, REQUEST_PREFIX)).toHaveLength(1);
      expect(linesWith(entries, SIZE_PREFIX)).toEqual([]);
      expect(linesWith(entries, GUARD_PREFIX)).toEqual([]);
    });

    it.each(TRIGGERS)('[SPEC:CGD-6] writes no size-limit line and no request-limit line when only the quarantine tally has paths (%s)', (trigger) => {
      const { entries, notifier } = setupNotifier();

      notifier.sessionFinished(summaryOf({ quarantined: ['a.bin'] }), trigger);

      expect(linesWith(entries, GUARD_PREFIX)).toHaveLength(1);
      expect(linesWith(entries, SIZE_PREFIX)).toEqual([]);
      expect(linesWith(entries, REQUEST_PREFIX)).toEqual([]);
    });

    it('[SPEC:RQC-11][SPEC:CGD-6] does not notify for an empty kind while another kind has paths', () => {
      const { notify, notifier } = setupNotifier({ sizeMB: 20, requestMB: 100 });

      notifier.sessionFinished(summaryOf({ oversize: ['a.bin'], quarantined: ['b.bin'] }), 'manual');

      expect(notify.mock.calls).toEqual([
        [oversizeSkipNoticeText(1, 20), 8000],
        [QUARANTINE_TEXT_ONE, 8000],
      ]);
    });
  });

  describe('[SPEC:RQC-11] a maximum file size of 0', () => {
    it('[SPEC:RQC-11][SPEC:CGD-6] still shows the ceiling and quarantine notices', () => {
      const { notify, notifier } = setupNotifier({ sizeMB: 0, requestMB: 100 });

      notifier.sessionFinished(summaryOf({ ceiling: ['a.bin', 'b.bin', 'c.bin'], quarantined: ['d.bin'] }), 'manual');

      expect(notify.mock.calls).toEqual([
        [CEILING_TEXT_THREE_100, 8000],
        [QUARANTINE_TEXT_ONE, 8000],
      ]);
    });

    it('[SPEC:RQC-12][SPEC:CGD-6] still writes the request-limit and crash-guard session lines and no size-limit line', () => {
      const { entries, notifier } = setupNotifier({ sizeMB: 0, requestMB: 100 });

      notifier.sessionFinished(summaryOf({ ceiling: ['a.bin'], quarantined: ['b.bin'] }), 'manual');

      expect(linesWith(entries, SIZE_PREFIX)).toEqual([]);
      expect(linesWith(entries, REQUEST_PREFIX)).toEqual(['request-limit: session total=1 trigger=manual notice=shown']);
      expect(linesWith(entries, GUARD_PREFIX)).toEqual(['crash-guard: session total=1 trigger=manual notice=shown']);
    });

    it('[SPEC:RQC-12] still logs the ceiling skip of an automatic sync', () => {
      const { notify, entries, notifier } = setupNotifier({ sizeMB: 0, requestMB: 100 });

      notifier.sessionFinished(summaryOf({ ceiling: ['a.bin'] }), 'automatic');

      expect(notify).not.toHaveBeenCalled();
      expect(entries.map((e) => e.m)).toEqual(['request-limit: session total=1 trigger=automatic notice=suppressed']);
    });
  });

  describe('[SPEC:RQC-11] limits are read when the session finishes', () => {
    it('[SPEC:RQC-11] shows the request size limit in force at the end, not the one at the time of the skip', () => {
      const { limits, notify, notifier } = setupNotifier({ requestMB: 100 });
      const summary = summaryOf({ ceiling: ['a.bin'] });

      limits.requestMB = 50;
      notifier.sessionFinished(summary, 'manual');

      expect(notify).toHaveBeenCalledTimes(1);
      const body = notify.mock.calls[0][0];
      expect(body).toContain('50 MB');
      expect(body).not.toContain('100 MB');
      expect(body).toBe(ceilingSkipNoticeText(1, 50));
    });

    it('[SPEC:RQC-11] shows 0 MB as is when the ceiling was set to 0 during the sync', () => {
      const { limits, notify, notifier } = setupNotifier({ requestMB: 100 });
      const summary = summaryOf({ ceiling: ['a.bin'] });

      limits.requestMB = 0;
      notifier.sessionFinished(summary, 'manual');

      expect(notify.mock.calls).toEqual([[ceilingSkipNoticeText(1, 0), 8000]]);
      expect(notify.mock.calls[0][0]).toContain('over the 0 MB request size limit');
    });

    it('[SPEC:RQC-11] reads the maximum file size and the request size limit independently', () => {
      const { notify, notifier } = setupNotifier({ sizeMB: 20, requestMB: 100 });

      notifier.sessionFinished(summaryOf({ oversize: ['a.bin'], ceiling: ['b.bin'] }), 'manual');

      expect(notify.mock.calls[0][0]).toBe(oversizeSkipNoticeText(1, 20));
      expect(notify.mock.calls[1][0]).toBe(ceilingSkipNoticeText(1, 100));
    });
  });

  describe('[SPEC:RQC-11][SPEC:CGD-6] state', () => {
    it('[SPEC:RQC-11][SPEC:CGD-6] keeps no state between sessions', () => {
      const { notify, notifier } = setupNotifier({ requestMB: 100 });

      notifier.sessionFinished(summaryOf({ ceiling: ['a.bin'] }), 'manual');
      notifier.sessionFinished(summaryOf({ ceiling: ['a.bin', 'b.bin', 'c.bin'], quarantined: ['q.bin'] }), 'manual');
      notifier.sessionFinished(summaryOf({}), 'manual');

      expect(notify.mock.calls).toEqual([
        [CEILING_TEXT_ONE_100, 8000],
        [CEILING_TEXT_THREE_100, 8000],
        [QUARANTINE_TEXT_ONE, 8000],
      ]);
    });

    it('[SPEC:RQC-12][SPEC:CGD-6] leaves the tallies, the error count and the retry list as they were', () => {
      const { notifier } = setupNotifier();
      const summary = summaryOf({ oversize: ['o.bin'], ceiling: ['a.bin'], quarantined: ['q.bin'] });

      notifier.sessionFinished(summary, 'manual');

      expect([...summary.oversizeSkippedPaths]).toEqual(['o.bin']);
      expect([...summary.ceilingSkippedPaths]).toEqual(['a.bin']);
      expect([...summary.quarantinedPaths]).toEqual(['q.bin']);
      expect(summary.errorCount).toBe(0);
      expect(summary.errors).toEqual([]);
      expect(summary.retriedFiles).toEqual([]);
    });
  });

  describe('[SPEC:RQC-11][SPEC:CGD-6] a notice that fails', () => {
    it('[SPEC:RQC-11] logs a failed size-limit notice at error level and still shows the ceiling and quarantine notices', () => {
      const { notify, entries, notifier } = setupNotifier({ sizeMB: 20, requestMB: 100 });
      notify.mockImplementationOnce(() => { throw new Error('boom'); });

      expect(() => notifier.sessionFinished(summaryOf({ oversize: ['o.bin'], ceiling: ['a.bin'], quarantined: ['q.bin'] }), 'manual')).not.toThrow();

      expect(notify.mock.calls).toEqual([
        [oversizeSkipNoticeText(1, 20), 8000],
        [CEILING_TEXT_ONE_100, 8000],
        [QUARANTINE_TEXT_ONE, 8000],
      ]);
      expect(linesWith(entries, SIZE_PREFIX)).toEqual([
        'size-limit: notice failed — boom',
        'size-limit: session total=1 trigger=manual notice=shown',
      ]);
      expect(entries.find((e) => e.m === 'size-limit: notice failed — boom')?.level).toBe('error');
      expect(linesWith(entries, REQUEST_PREFIX)).toEqual(['request-limit: session total=1 trigger=manual notice=shown']);
      expect(linesWith(entries, GUARD_PREFIX)).toEqual(['crash-guard: session total=1 trigger=manual notice=shown']);
    });

    it('[SPEC:RQC-11] logs a failed ceiling notice as request-limit: notice failed and still shows the quarantine notice', () => {
      const { notify, entries, notifier } = setupNotifier({ sizeMB: 20, requestMB: 100 });
      notify.mockImplementation((text: string) => {
        if (text === CEILING_TEXT_ONE_100) throw new Error('ceiling boom');
      });

      expect(() => notifier.sessionFinished(summaryOf({ oversize: ['o.bin'], ceiling: ['a.bin'], quarantined: ['q.bin'] }), 'manual')).not.toThrow();

      expect(notify.mock.calls).toEqual([
        [oversizeSkipNoticeText(1, 20), 8000],
        [CEILING_TEXT_ONE_100, 8000],
        [QUARANTINE_TEXT_ONE, 8000],
      ]);
      expect(linesWith(entries, REQUEST_PREFIX)).toEqual([
        'request-limit: notice failed — ceiling boom',
        'request-limit: session total=1 trigger=manual notice=shown',
      ]);
      expect(entries.find((e) => e.m === 'request-limit: notice failed — ceiling boom')?.level).toBe('error');
      expect(linesWith(entries, SIZE_PREFIX)).toEqual(['size-limit: session total=1 trigger=manual notice=shown']);
      expect(linesWith(entries, GUARD_PREFIX)).toEqual(['crash-guard: session total=1 trigger=manual notice=shown']);
    });

    it('[SPEC:CGD-6] logs a failed quarantine notice as crash-guard: notice failed and keeps the earlier notices', () => {
      const { notify, entries, notifier } = setupNotifier({ sizeMB: 20, requestMB: 100 });
      notify.mockImplementation((text: string) => {
        if (text === QUARANTINE_TEXT_ONE) throw new Error('guard boom');
      });

      expect(() => notifier.sessionFinished(summaryOf({ oversize: ['o.bin'], ceiling: ['a.bin'], quarantined: ['q.bin'] }), 'manual')).not.toThrow();

      expect(notify).toHaveBeenCalledTimes(3);
      expect(linesWith(entries, GUARD_PREFIX)).toEqual([
        'crash-guard: notice failed — guard boom',
        'crash-guard: session total=1 trigger=manual notice=shown',
      ]);
      expect(entries.find((e) => e.m === 'crash-guard: notice failed — guard boom')?.level).toBe('error');
      expect(linesWith(entries, SIZE_PREFIX)).toEqual(['size-limit: session total=1 trigger=manual notice=shown']);
      expect(linesWith(entries, REQUEST_PREFIX)).toEqual(['request-limit: session total=1 trigger=manual notice=shown']);
    });

    it('[SPEC:RQC-11][SPEC:CGD-6] tries every kind when every notice fails, and logs one failure per kind', () => {
      const { notify, entries, notifier } = setupNotifier({ sizeMB: 20, requestMB: 100 });
      notify.mockImplementation(() => { throw new Error('boom'); });

      expect(() => notifier.sessionFinished(summaryOf({ oversize: ['o.bin'], ceiling: ['a.bin'], quarantined: ['q.bin'] }), 'manual')).not.toThrow();

      expect(notify).toHaveBeenCalledTimes(3);
      expect(entries.map((e) => e.m).filter((m) => m.includes('notice failed'))).toEqual([
        'size-limit: notice failed — boom',
        'request-limit: notice failed — boom',
        'crash-guard: notice failed — boom',
      ]);
      for (const prefix of ALL_PREFIXES) expect(linesWith(entries, prefix).filter((m) => m.includes('session total'))).toHaveLength(1);
    });

    it('[SPEC:RQC-12] never calls notify in an automatic sync, so no notice can fail there', () => {
      const { notify, entries, notifier } = setupNotifier();
      notify.mockImplementation(() => { throw new Error('boom'); });

      notifier.sessionFinished(summaryOf({ oversize: ['o.bin'], ceiling: ['a.bin'], quarantined: ['q.bin'] }), 'automatic');

      expect(notify).not.toHaveBeenCalled();
      expect(entries.map((e) => e.m).filter((m) => m.includes('notice failed'))).toEqual([]);
    });
  });

  describe('[SPEC:RQC-12][SPEC:CGD-6] never throws', () => {
    const ALL_THREE: Tallies = { oversize: ['o.bin'], ceiling: ['a.bin'], quarantined: ['q.bin'] };

    it('[SPEC:RQC-12][SPEC:CGD-6] does not let a logger that throws synchronously escape, and still notifies each kind', () => {
      const notify = doubles.fn<void, [string, number]>();
      const log = doubles.fn((): Promise<void> => { throw new Error('log boom'); });
      const notifier = buildNotifier({ sizeMB: 20, requestMB: 100 }, notify, { log });

      for (const trigger of TRIGGERS) {
        expect(() => notifier.sessionFinished(summaryOf(ALL_THREE), trigger)).not.toThrow();
      }

      expect(notify).toHaveBeenCalledTimes(3);
      expect(log).toHaveBeenCalled();
    });

    it('[SPEC:RQC-12][SPEC:CGD-6] does not let a logger that rejects escape', async () => {
      const notify = doubles.fn<void, [string, number]>();
      const log = doubles.fn(async (): Promise<void> => { throw new Error('log reject'); });
      const notifier = buildNotifier({ sizeMB: 20, requestMB: 100 }, notify, { log });

      for (const trigger of TRIGGERS) {
        expect(() => notifier.sessionFinished(summaryOf(ALL_THREE), trigger)).not.toThrow();
      }
      await flush();

      expect(notify).toHaveBeenCalledTimes(3);
      expect(log).toHaveBeenCalled();
    });

    it('[SPEC:RQC-12][SPEC:CGD-6] survives notices that throw together with a logger that throws', async () => {
      const notify = doubles.fn<void, [string, number]>(() => { throw new Error('boom'); });
      const log = doubles.fn((): Promise<void> => { throw new Error('log boom'); });
      const notifier = buildNotifier({ sizeMB: 20, requestMB: 100 }, notify, { log });

      expect(() => notifier.sessionFinished(summaryOf(ALL_THREE), 'manual')).not.toThrow();
      await flush();

      expect(notify).toHaveBeenCalledTimes(3);
    });

    it('[SPEC:RQC-11][SPEC:CGD-6] works without a logger', () => {
      const notify = doubles.fn<void, [string, number]>();
      const notifier = buildNotifier({ sizeMB: 20, requestMB: 100 }, notify);

      expect(() => notifier.sessionFinished(summaryOf({ ceiling: ['a.bin'], quarantined: ['q.bin'] }), 'manual')).not.toThrow();
      expect(notify.mock.calls).toEqual([
        [CEILING_TEXT_ONE_100, 8000],
        [QUARANTINE_TEXT_ONE, 8000],
      ]);
      expect(() => notifier.sessionFinished(summaryOf(ALL_THREE), 'automatic')).not.toThrow();
      expect(() => notifier.sessionFinished(summaryOf({}), 'manual')).not.toThrow();
      expect(notify).toHaveBeenCalledTimes(2);
    });

    it('[SPEC:RQC-12] does not throw when reading the request size limit throws', () => {
      const notify = doubles.fn<void, [string, number]>();
      const notifier = buildNotifier({ sizeMB: 20, requestMB: 100 }, notify, undefined, () => { throw new Error('settings unavailable'); });

      for (const trigger of TRIGGERS) {
        expect(() => notifier.sessionFinished(summaryOf({ ceiling: ['a.bin'] }), trigger)).not.toThrow();
      }
    });
  });
});
