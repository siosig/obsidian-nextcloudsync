// Records what the engine writes ABOUT a sync (session summary, per-file history, error list) and owns the
// run start time those records are grouped by. Unlike the leaf modules it holds state: a journal without
// a current run is not a journal.
import { SyncSessionSummary, SyncFileOp, SyncHistoryDetail, OversizeSkip, CeilingSkip, CrashEntry } from '../../types';
import { SyncHistoryStore } from '../../data/SyncHistoryStore';
import { FileLogger } from '../../util/FileLogger';

export interface SyncJournalDeps {
  historyStore?: Pick<SyncHistoryStore, 'record'>;
  logger?: Pick<FileLogger, 'log'>;
}

export class SyncJournal {
  // Start time of the run in progress, or null outside one (watch-mode single-file ops have no session).
  private runStartedAt: number | null = null;

  constructor(private readonly deps: SyncJournalDeps) {}

  beginRun(startedAt: number): void {
    this.runStartedAt = startedAt;
  }

  endRun(): void {
    this.runStartedAt = null;
  }

  newSummary(): SyncSessionSummary {
    return {
      startedAt: Date.now(), completedAt: null,
      uploadedCount: 0, downloadedCount: 0, deletedCount: 0,
      mergedCount: 0, conflictedCount: 0,
      errorCount: 0, retriedFiles: [], pluginsNeedingRestart: [], errors: [],
      oversizeSkippedPaths: new Set(), ceilingSkippedPaths: new Set(), quarantinedPaths: new Set(),
    };
  }

  /**
   * Records an over-the-limit skip in `summary`. The first record of a path in a summary adds it to
   * `summary.oversizeSkippedPaths` and logs one line; later records of the same path do nothing.
   * Never notifies (docs/spec.md §9.4a).
   */
  recordOversizeSkip(summary: SyncSessionSummary, skip: OversizeSkip): void {
    if (summary.oversizeSkippedPaths.has(skip.path)) return;
    summary.oversizeSkippedPaths.add(skip.path);
    this.logSkip(`size-limit: skipped ${skip.direction} (${skip.sizeBytes}B > ${skip.limitMB}MB) → ${skip.path}`);
  }

  /**
   * Records a skip over the request ceiling (a file that could not be transferred in parts) in `summary`.
   * The first record of a path adds it to `summary.ceilingSkippedPaths` and logs one line; later records of
   * the same path do nothing. Never notifies and never touches `summary.errors` (docs/spec.md §9.4b).
   */
  recordCeilingSkip(summary: SyncSessionSummary, skip: CeilingSkip): void {
    if (summary.ceilingSkippedPaths.has(skip.path)) return;
    summary.ceilingSkippedPaths.add(skip.path);
    this.logSkip(`request-limit: skipped ${skip.direction} (${skip.sizeBytes}B > ${skip.limitMB}MB, ${skip.reason}) → ${skip.path}`);
  }

  /**
   * Records a crash-quarantined skip (the app stopped twice while processing the same version) in `summary`.
   * Same dedupe, logging and no-notify rules as `recordCeilingSkip` (docs/spec.md §9.4c).
   */
  recordQuarantineSkip(summary: SyncSessionSummary, entry: CrashEntry): void {
    if (summary.quarantinedPaths.has(entry.path)) return;
    summary.quarantinedPaths.add(entry.path);
    this.logSkip(`crash-guard: skipped ${entry.direction} (${entry.version}) → ${entry.path}`);
  }

  // Logging must never affect a sync: a logger that throws or rejects is swallowed.
  private logSkip(msg: string): void {
    try {
      void Promise.resolve(this.deps.logger?.log(msg)).catch(() => undefined);
    } catch {
      /* Logging must never affect a sync. */
    }
  }

  // An empty path means a session-level error.
  recordError(
    summary: SyncSessionSummary,
    path: string,
    err: unknown,
    skippedPaths?: { all: string[] },
    dirBreakerSkipped?: { deleteRemote: string[]; trashLocal: string[] },
  ): void {
    summary.errorCount++;
    const message = err instanceof Error ? err.message : String(err);
    summary.errors.push({ path, message, skippedPaths, dirBreakerSkipped });
    if (path) this.recordHistory(path, 'error', message); // session-level errors aren't file history
  }

  recordHistory(path: string, op: SyncFileOp, message?: string, detail?: SyncHistoryDetail): void {
    const now = Date.now();
    // Group key: the active run's start time, or this op's own time for watch-mode ops so each is its own group.
    const runStartedAt = this.runStartedAt ?? now;
    this.deps.historyStore?.record(path, op, now, message, detail, runStartedAt);
  }

  // No cap on purpose: issue #25 reported `err=162` with none of the paths identifiable, which is what a
  // truncated summary costs when the log is the only evidence.
  logSessionErrors(summary: SyncSessionSummary): void {
    for (const e of summary.errors) {
      void this.deps.logger?.log(`sync: error ${e.path} — ${e.message}`);
    }
  }
}
