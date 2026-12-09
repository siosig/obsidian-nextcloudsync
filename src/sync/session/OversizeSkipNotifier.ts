// Turns a session's skip tallies (over the size limit, over the request ceiling, crash-guard quarantine) into one notice
// per kind at the end of a manual sync (docs/spec.md §9.4a, §9.4b, §9.4c). Recording the skips is SyncJournal's job; this
// class only reports the totals.
import type { FileLogger } from '../../util/FileLogger';
import type { SyncSessionSummary, SyncTrigger } from '../../types';

/** Display time of the skip-count notice, the same as the community-plugin notices. */
export const OVERSIZE_SKIP_NOTICE_MS = 8000;

/** The notice text for `count` (≥ 1) files skipped while the limit is `limitMB` (docs/spec.md §9.4a). */
export function oversizeSkipNoticeText(count: number, limitMB: number): string {
  const noun = count === 1 ? 'file' : 'files';
  const pronoun = count === 1 ? 'it' : 'them';
  if (limitMB > 0) {
    return `⚠️ Skipped ${count} ${noun} over the ${limitMB} MB size limit. Raise "Maximum file size (MB)" and sync again to include ${pronoun}.`;
  }
  return `⚠️ Skipped ${count} ${noun} over the size limit. Sync again to include ${pronoun}.`;
}

/** The notice text for `count` (≥ 1) files that could not be transferred in parts under the `limitMB` ceiling (docs/spec.md §9.4b). */
export function ceilingSkipNoticeText(count: number, limitMB: number): string {
  const noun = count === 1 ? 'file' : 'files';
  const subject = count === 1 ? 'it' : 'they';
  const object = count === 1 ? 'it' : 'them';
  return `⚠️ Skipped ${count} ${noun} over the ${limitMB} MB request size limit: ${subject} could not be transferred in parts. `
    + `Set "Maximum request size (MB)" to 0 to transfer ${object} in one request (this can crash the app on mobile).`;
}

/** The notice text for `count` (≥ 1) files left out because the app stopped during their previous transfer (docs/spec.md §9.4c). */
export function quarantineNoticeText(count: number): string {
  if (count === 1) {
    return '⚠️ Skipped 1 file: the app stopped during its previous transfer. It will be tried again when the file changes.';
  }
  return `⚠️ Skipped ${count} files: the app stopped during their previous transfer. They will be tried again when the files change.`;
}

export interface OversizeSkipNotifierDeps {
  /** Read at finish time so the notice shows the current limit. */
  maxFileSizeMB(): number;
  /** Read at finish time so the notice shows the current ceiling. */
  maxRequestSizeMB(): number;
  notify(message: string, timeout: number): void;
  logger?: Pick<FileLogger, 'log'>;
}

export class OversizeSkipNotifier {
  constructor(private readonly deps: OversizeSkipNotifierDeps) {}

  /**
   * The single place that turns a session's skip tallies into notices: after a manual session, one notice per kind with at
   * least one skip (size limit, then request ceiling, then crash guard), nothing for a kind without skips. An automatic
   * session only logs. Never throws (docs/spec.md §9.4a, §9.4b, §9.4c).
   */
  sessionFinished(summary: SyncSessionSummary, trigger: SyncTrigger): void {
    try {
      this.reportKind('size-limit', summary.oversizeSkippedPaths.size, trigger,
        (count) => oversizeSkipNoticeText(count, this.deps.maxFileSizeMB()));
      this.reportKind('request-limit', summary.ceilingSkippedPaths.size, trigger,
        (count) => ceilingSkipNoticeText(count, this.deps.maxRequestSizeMB()));
      this.reportKind('crash-guard', summary.quarantinedPaths.size, trigger, quarantineNoticeText);
    } catch {
      /* A skip report must never affect a sync. */
    }
  }

  // One kind: a notice when the sync is manual, then the session line. A notice that fails is logged and does not stop the
  // next kind.
  private reportKind(label: string, count: number, trigger: SyncTrigger, text: (count: number) => string): void {
    if (count === 0) return;
    if (trigger === 'manual') {
      try {
        this.deps.notify(text(count), OVERSIZE_SKIP_NOTICE_MS);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.log(`${label}: notice failed — ${message}`, 'error');
      }
    }
    this.log(`${label}: session total=${count} trigger=${trigger} notice=${trigger === 'manual' ? 'shown' : 'suppressed'}`);
  }

  private log(message: string, level?: 'error'): void {
    try {
      void Promise.resolve(level ? this.deps.logger?.log(message, level) : this.deps.logger?.log(message)).catch(() => undefined);
    } catch {
      /* Logging must never affect a sync. */
    }
  }
}
