// Spec clause catalog: the source of truth for machine-checked coverage.
//
// Every in-scope clause is listed here, and coverage.test.ts maps clauses to tests by scanning for an
// explicit [SPEC:<id>] tag. A clause with no test and no `waiver` fails the meta-test; one with a
// non-empty `waiver` is reported as pending adjudication (not a failure), which keeps the known
// live-server findings F1..F5 visible instead of passing silently.
//
// Stored as a typed TS module (not YAML) to avoid adding a parser dependency.

export type Layer = 'a' | 'b-1' | 'b-2' | 'b-3' | 'b-4';

export interface Clause {
  id: string;
  source: string;
  layer: Layer;
  /** Non-empty => pending adjudication (spec vs implementation), not a failure. */
  waiver?: string;
}

// Live-server findings reused as waiver reasons.
const F1 = 'F1: server returns 415 for sync-collection REPORT -> getSyncToken null, incremental sync unusable; behaviour adjudication pending';
const F3 = 'F3: files_lock is owner-based -> 423 not reproducible with same app password; needs a second user';
const CHK_CORRUPT = 'post-assembly checksum corruption cannot be induced against an uncontrolled live server';
const SF_AGG = 'sync-folder subcategory aggregated under CG/SF-1; dedicated split deferred (not yet a test)';
// Deferred b-1 end-to-end stubs (it.skip), surfaced as waivers because the coverage scanner ignores
// skipped tests.
const DEFER_HARNESS = 'b-1 e2e deferred (it.skip) — engine-level, needs a SyncEngine harness';
const DEFER_SERVER = 'b-1 e2e deferred (it.skip) — cannot force the required live-server condition from a test';
// The tests run under plain Node (no `document`, no real Modal/Setting), so SyncStatusModal DOM
// rendering and main.ts host wiring are waived to the b-2 UI layer / manual check; the pure batch logic
// is covered by BRC-1..7/9.
const BRC_DOM =
  'DOM/host wiring verified via quickstart manual check (specs/042-bulk-resolve-conflicts/quickstart.md); ' +
  'batch logic core covered by BRC-1..7,9 (forceResolution.test.ts, layer a)';
// SyncStatusModal.addErrorSection / addDirBreakerBulkResolveRow DOM rendering cannot run under
// testEnvironment 'node' (same constraint as BRC_DOM); the pure logic is covered at layer a by MDV-6..9.
const MDV_DOM =
  'DOM rendering verified via quickstart manual check ' +
  '(specs/056-massdelete-breaker-report-bulk-resolve/quickstart.md); ' +
  'pure logic covered by MDV-6..9 (dirSync.test.ts/breakerReport.test.ts, layer a)';

export const CLAUSES: Clause[] = [
  // CN: connection/auth
  { id: 'CN-1', source: 'report/mock_test.md §3.A', layer: 'b-1' },
  { id: 'CN-2', source: 'report/mock_test.md §3.A', layer: 'b-1' },
  { id: 'CN-3', source: 'report/mock_test.md §3.A', layer: 'b-1', waiver: DEFER_SERVER },
  { id: 'CN-4', source: 'report/mock_test.md §3.A', layer: 'b-1' },
  { id: 'CN-5', source: 'report/mock_test.md §3.A', layer: 'b-1' },
  // UP/DL/DEL/MV: CRUD
  { id: 'UP-1', source: 'report/mock_test.md §3.B', layer: 'b-1' },
  { id: 'UP-2', source: 'report/mock_test.md §3.B', layer: 'b-1' },
  { id: 'UP-3', source: 'report/mock_test.md §3.B', layer: 'b-1' },
  { id: 'UP-4', source: 'report/mock_test.md §3.B', layer: 'b-1' },
  { id: 'UP-5', source: 'report/mock_test.md §3.B', layer: 'a' },
  { id: 'DL-1', source: 'report/mock_test.md §3.B', layer: 'b-1' },
  { id: 'DL-2', source: 'report/mock_test.md §3.B', layer: 'b-1' },
  { id: 'DEL-1', source: 'report/mock_test.md §3.B', layer: 'b-1' },
  { id: 'DEL-2', source: 'report/mock_test.md §3.B', layer: 'b-1' },
  // Mass-delete circuit breaker threshold (docs/spec.md §8): a pure helper verified at layer a
  // (massDeletion.test.ts). The b-1 full-scan e2e remains a deferred it.skip (SF-1 waiver).
  { id: 'DEL-3', source: 'specs/main/spec.md §8 (mass-delete circuit breaker)', layer: 'a' },
  { id: 'MV-1', source: 'report/mock_test.md §3.B', layer: 'b-1' },
  { id: 'MV-2', source: 'report/mock_test.md §3.B', layer: 'b-1' },
  // SZ: size boundary
  { id: 'SZ-1', source: 'report/mock_test.md §3.C', layer: 'b-1' },
  { id: 'SZ-2', source: 'report/mock_test.md §3.C', layer: 'b-1' },
  { id: 'SZ-3', source: 'report/mock_test.md §3.C', layer: 'b-1' },
  { id: 'SZ-4', source: 'report/mock_test.md §3.C', layer: 'b-1' },
  { id: 'SZ-5', source: 'report/mock_test.md §3.C', layer: 'b-1' },
  { id: 'SZ-6', source: 'report/mock_test.md §3.C', layer: 'b-1' },
  { id: 'SZ-7', source: 'report/mock_test.md §3.C', layer: 'b-1' },
  // CHK: chunked
  { id: 'CHK-1', source: 'report/mock_test.md §3.D', layer: 'b-1' },
  { id: 'CHK-2', source: 'report/mock_test.md §3.D', layer: 'b-1' },
  { id: 'CHK-3', source: 'report/mock_test.md §3.D', layer: 'b-1', waiver: CHK_CORRUPT },
  { id: 'CHK-4', source: 'report/mock_test.md §3.D', layer: 'b-1', waiver: DEFER_SERVER },
  // LK: locking
  { id: 'LK-1', source: 'report/mock_test.md §3.E', layer: 'b-1', waiver: DEFER_HARNESS },
  { id: 'LK-2', source: 'report/mock_test.md §3.E', layer: 'b-1' },
  { id: 'LK-3', source: 'report/mock_test.md §3.E', layer: 'b-1', waiver: DEFER_HARNESS },
  { id: 'LK-4', source: 'report/mock_test.md §3.E', layer: 'b-1' },
  { id: 'LK-5', source: 'report/mock_test.md §3.E', layer: 'b-1', waiver: F3 },
  // LDO/SLE/SL: 423 lock discovery & ServerLockedError wiring (issue #58)
  { id: 'LDO-1', source: 'specs/main/spec.md §6.5a', layer: 'a' },
  { id: 'LDO-2', source: 'specs/main/spec.md §6.5a', layer: 'a' },
  { id: 'LDO-3', source: 'specs/main/spec.md §6.5a', layer: 'a' },
  { id: 'LDO-4', source: 'specs/main/spec.md §6.5a', layer: 'a' },
  { id: 'SLE-1', source: 'specs/main/spec.md §6.5a', layer: 'a' },
  { id: 'SLE-2', source: 'specs/main/spec.md §6.5a', layer: 'a' },
  { id: 'SLE-3', source: 'specs/main/spec.md §6.5a', layer: 'a' },
  { id: 'SLE-4', source: 'specs/main/spec.md §6.5a', layer: 'a' },
  { id: 'SLE-5', source: 'specs/main/spec.md §6.5a', layer: 'a' },
  { id: 'SLE-6', source: 'specs/main/spec.md §6.5a', layer: 'a' },
  { id: 'SLE-7', source: 'specs/main/spec.md §6.5a', layer: 'a' },
  { id: 'SLE-8', source: 'specs/main/spec.md §6.5a', layer: 'a' },
  { id: 'SLE-9', source: 'specs/main/spec.md §6.5a', layer: 'a' },
  { id: 'SLE-10', source: 'specs/main/spec.md §6.5a', layer: 'a' },
  { id: 'SLE-11', source: 'specs/main/spec.md §6.5a', layer: 'a' },
  { id: 'SLE-12', source: 'specs/main/spec.md §6.5a', layer: 'a' },
  { id: 'SL-1', source: 'specs/main/spec.md §6.5a', layer: 'b-1' },
  { id: 'SL-2', source: 'specs/main/spec.md §6.5a', layer: 'b-1' },
  // CF: conflict resolution
  { id: 'CF-1', source: 'report/mock_test.md §3.F', layer: 'b-1' },
  { id: 'CF-2', source: 'report/mock_test.md §3.F', layer: 'b-1' },
  { id: 'CF-3', source: 'report/mock_test.md §3.F', layer: 'b-1' },
  { id: 'CF-4', source: 'report/mock_test.md §3.F', layer: 'b-1' },
  { id: 'CF-5', source: 'report/mock_test.md §3.F', layer: 'b-1' },
  { id: 'CF-6', source: 'report/mock_test.md §3.F', layer: 'b-1' },
  { id: 'CF-7', source: 'report/mock_test.md §3.F', layer: 'b-1' },
  { id: 'CF-8', source: 'report/mock_test.md §3.F', layer: 'b-1' },
  // CF-9 (conflict-region cap) was removed: each body conflict region is resolved by conflictStrategy, not
  // counted against a threshold.
  { id: 'CF-10', source: 'report/mock_test.md §3.F', layer: 'b-1' },
  { id: 'CF-11', source: 'report/mock_test.md §3.F', layer: 'b-1' },
  // MergeEngine uses diff3Merge; verified at layer a.
  { id: 'CF-12', source: 'specs/main/spec.md §6.2 / §18', layer: 'a' },
  { id: 'CF-13', source: 'report/mock_test.md §3.F', layer: 'b-1', waiver: 'CF-13 If-Match 412 → conflict routing: b-1 e2e deferred (it.skip, engine-level); the 412→PreconditionFailedError client unit is exercised at layer a' },
  // F5 resolved: MergeEngine.mergeText feeds the real diff3 region count to the maxConflictRegions
  // breaker, so body conflicts reach conflictFailurePolicy once the cap is exceeded. Verified at layer a
  // (mergeEngine.test.ts).
  { id: 'CF-14', source: 'specs/main/spec.md §6.2 / §18 (F5 resolved)', layer: 'a' },
  // CSF: conflict strategy by file type
  { id: 'CSF-1', source: 'specs/037-conflict-strategy-by-filetype/contracts/conflict-strategy.md', layer: 'a' },
  { id: 'CSF-2', source: 'specs/037-conflict-strategy-by-filetype/contracts/conflict-strategy.md', layer: 'a' },
  { id: 'CSF-3', source: 'specs/037-conflict-strategy-by-filetype/contracts/conflict-strategy.md', layer: 'a' },
  { id: 'CSF-4', source: 'specs/037-conflict-strategy-by-filetype/contracts/conflict-strategy.md (FR-005a)', layer: 'a' },
  { id: 'CSF-5', source: 'specs/037-conflict-strategy-by-filetype/contracts/conflict-strategy.md (FR-005b / SC-009)', layer: 'a' },
  { id: 'CSF-6', source: 'specs/037-conflict-strategy-by-filetype/contracts/conflict-strategy.md', layer: 'a' },
  { id: 'CSF-7', source: 'specs/037-conflict-strategy-by-filetype/contracts/conflict-strategy.md', layer: 'a' },
  { id: 'CSF-8', source: 'specs/037-conflict-strategy-by-filetype/contracts/conflict-strategy.md', layer: 'a' },
  { id: 'CSF-9', source: 'specs/037-conflict-strategy-by-filetype/contracts/conflict-strategy.md (FR-009)', layer: 'a' },
  { id: 'CSF-10', source: 'specs/037-conflict-strategy-by-filetype/contracts/conflict-strategy.md', layer: 'a' },
  { id: 'CSF-11', source: 'specs/037-conflict-strategy-by-filetype/contracts/conflict-strategy.md (R3 migration)', layer: 'a' },
  { id: 'CSF-12', source: 'specs/037-conflict-strategy-by-filetype/contracts/conflict-strategy.md (FR-013)', layer: 'a' },
  { id: 'CSF-13', source: 'specs/037-conflict-strategy-by-filetype/contracts/conflict-strategy.md (FR-010)', layer: 'a' },
  // RT: retry queue
  // retryQueue enqueue policy (docs/plan.md §13): NetworkError -> retry, other errors -> record only.
  // Verified at layer a via the real processFileWithRetry wiring (retryQueue.test.ts).
  { id: 'RT-1', source: 'specs/main/spec.md §6.3 (retryQueue)', layer: 'a' },
  // withRetry() shouldRetry predicate injection (docs/plan.md §13): the default preserves NetworkError-only
  // behavior; callers may inject a custom predicate.
  { id: 'RT-2', source: 'specs/main/spec.md §6.3 (withRetry shouldRetry injection, feature 067)', layer: 'a' },
  // CG: config-folder categories
  { id: 'CG-1', source: 'report/mock_test.md §3.G', layer: 'b-1' },
  { id: 'CG-2', source: 'report/mock_test.md §3.G', layer: 'b-1' },
  { id: 'CG-3', source: 'report/mock_test.md §3.G', layer: 'b-1' },
  { id: 'CG-4', source: 'report/mock_test.md §3.G', layer: 'b-1' },
  { id: 'CG-5', source: 'report/mock_test.md §3.G', layer: 'b-1' },
  { id: 'CG-6', source: 'report/mock_test.md §3.G', layer: 'b-1' },
  { id: 'CG-7', source: 'report/mock_test.md §3.G', layer: 'b-1' },
  { id: 'CG-8', source: 'report/mock_test.md §3.G', layer: 'b-1' },
  { id: 'CG-9', source: 'report/mock_test.md §3.G', layer: 'b-1' },
  { id: 'CG-10', source: 'report/mock_test.md §3.G', layer: 'b-1', waiver: DEFER_HARNESS },
  // SF: sync-folder
  { id: 'SF-1', source: 'report/mock_test.md §3.G', layer: 'b-1', waiver: 'SF-1 full-scan deletion safety: b-1 e2e deferred (it.skip) — needs a SyncEngine harness; the mass-delete circuit-breaker threshold is verified at layer a (DEL-3)' },
  { id: 'SF-2', source: 'report/mock_test.md §3.G', layer: 'b-1', waiver: SF_AGG },
  { id: 'SF-3', source: 'report/mock_test.md §3.G', layer: 'b-1', waiver: SF_AGG },
  { id: 'SF-4', source: 'report/mock_test.md §3.G', layer: 'b-1', waiver: SF_AGG },
  // TK: sync-token
  { id: 'TK-1', source: 'report/mock_test.md §3.H', layer: 'b-1', waiver: F1 },
  { id: 'TK-2', source: 'report/mock_test.md §3.H', layer: 'b-1', waiver: F1 },
  // VR: versions
  { id: 'VR-1', source: 'report/mock_test.md §3.I', layer: 'b-1' },
  { id: 'VR-2', source: 'report/mock_test.md §3.I', layer: 'b-1' },
  { id: 'VR-3', source: 'report/mock_test.md §3.I', layer: 'b-1' },
  { id: 'VR-4', source: 'report/mock_test.md §3.I', layer: 'b-1' },
  // ST: status
  { id: 'ST-1', source: 'report/mock_test.md §3', layer: 'b-1' },
  // INIT: install initial state (lifecycle)
  { id: 'INIT-1', source: 'report/mock_test.md §7.3', layer: 'b-1' },
  { id: 'INIT-2', source: 'report/mock_test.md §7.3', layer: 'b-1' },
  { id: 'INIT-3', source: 'report/mock_test.md §7.3', layer: 'b-1' },
  // MD: multi-device convergence (lifecycle)
  { id: 'MD-1', source: 'spec 019 FR-014', layer: 'b-1' },
  { id: 'MD-2', source: 'spec 019 FR-014', layer: 'b-1' },
  { id: 'MD-3', source: 'spec 019 FR-014', layer: 'b-1' },
  // PR: pause / resume mid-sync (lifecycle)
  { id: 'PR-1', source: 'spec 019 FR-016', layer: 'b-1' },
  { id: 'PR-2', source: 'spec 019 FR-016', layer: 'b-1' },
  // CONC: concurrency / running-guard integrity
  { id: 'CONC-1', source: 'specs/main/spec.md §5 (a failed ensureClient must not strand the running guard; feature 053)', layer: 'a' },
  // NET: network request timeout
  { id: 'NET-1', source: 'specs/main/spec.md §5.6 (networkTimeoutSeconds bounds every WebDAV request so a hang cannot lock the engine)', layer: 'a' },
  // Read-only WebDAV requests (PROPFIND/GET) retry up to 2x on a transient req() rejection; writes and
  // REPORT are out of scope (docs/spec.md §5.6a).
  { id: 'NET-3', source: 'specs/main/spec.md §5.6a (read-only WebDAV requests retry up to 2x on transient failure, writes/REPORT excluded)', layer: 'a' },
  // BUG: high-priority data-safety / concurrency fixes
  { id: 'G1-1', source: 'specs/main/spec.md §18.1 (a merge upload failure keeps the file flagged; the merge result is never silently dropped)', layer: 'a' },
  { id: 'G1-2', source: 'specs/main/spec.md §18.1 (StateDB tracking is cleared only on a successful remote delete; a real failure keeps the entry so the deletion retries)', layer: 'a' },
  { id: 'G4-1', source: 'specs/main/spec.md §18.1 (atomicWrite keeps the tmp copy when rename fails after the target was removed — never loses the sole surviving copy)', layer: 'a' },
  { id: 'G4-2', source: 'specs/main/spec.md §18.1 (store load() recovers from a surviving tmp when a crash landed between remove and rename)', layer: 'a' },
  { id: 'G5-1', source: 'specs/main/spec.md §18.1 (chunked upload carries the If-Match precondition like single PUT — large files are not exempt from optimistic concurrency)', layer: 'a' },
  { id: 'G6-1', source: 'specs/main/spec.md §18.1 (force-resolve / bulk-resolve are guarded by an instance field that survives re-render, preventing double execution)', layer: 'a' },
  { id: 'G6-2', source: 'specs/main/spec.md §18.1 (version Restore is guarded by a modal-level in-flight gate)', layer: 'a' },
  { id: 'G3-1', source: 'specs/main/spec.md §18.1 (empty-base merge never silently fuses two divergent sides at the character level; line-preserving unions stay clean)', layer: 'a' },
  { id: 'G3-3', source: 'specs/main/spec.md §18.1 (MergeEngine.merge for non-markdown never splits a leading --- block as frontmatter — a one-sided in-block edit is 3-way merged, not discarded)', layer: 'a' },
  // MWM: watch mode on mobile + "Wi-Fi only" applied to watch
  { id: 'MWM-1', source: 'specs/main/spec.md §5.7c (the "Sync on file change" toggle is enabled and described identically on every platform)', layer: 'a' },
  { id: 'MWM-2', source: 'specs/main/spec.md §5.7c (while "Wi-Fi only" blocks on cellular, all six watch operations end with zero side effects and one log line)', layer: 'a' },
  { id: 'MWM-3', source: 'specs/main/spec.md §5.7c (watch changes skipped on cellular converge on a live server after the next full sync on Wi-Fi)', layer: 'b-1' },
  { id: 'MWM-4', source: 'specs/main/spec.md §5.7c (on a real Android device the WebView exposes navigator.connection.type and watch mode pushes a create and an edit without "Sync now")', layer: 'b-3', waiver: 'Verified in the b-3 layer against a real Obsidian on a real Android emulator (bash tests/docker/run.sh b3); cannot run in the default CI suite, which has no device.' },
  { id: 'MWM-5', source: 'specs/main/spec.md §5.7c (the real SyncEngine hands its own "Wi-Fi only" decision to watch mode: syncOnWifiOnly x connection type x iOS)', layer: 'a' },
  { id: 'MWM-6', source: 'specs/main/spec.md §15 (watchOnChangeEnabled stays opt-in on mobile: first-run default false, a saved value is kept)', layer: 'a' },
  // LOG: active-log self-sync exclusion + write-failure visibility
  { id: 'LOG-1', source: 'specs/main/spec.md §9.1', layer: 'a' },
  { id: 'LOG-2', source: 'specs/main/spec.md §12 (log write failures surface as a Notice)', layer: 'a' },
  // EXCL-HARD: machine-managed folders (.git/.trash) permanently excluded from sync
  { id: 'EXCL-HARD-1', source: 'specs/main/spec.md §9.3 (.git and .trash are hard-excluded regardless of the user list; targeted, not blanket — .archive/.env still sync)', layer: 'a' },
  { id: 'EXCL-ALIAS-1', source: 'docs/spec.md §9.3a (the canonical name and the Windows short-name rule; prefix siblings and nested names are no matches)', layer: 'a' },
  { id: 'EXCL-ALIAS-2', source: 'docs/spec.md §9.3a (every spelling that matches .git or .trash is out of sync scope)', layer: 'a' },
  { id: 'EXCL-ALIAS-3', source: 'docs/spec.md §9.3a, §7 (isUnderConfigDir uses the alias match, isIncluded stays exact; the user excludedFolders stay case-sensitive)', layer: 'a' },
  { id: 'EXCL-ALIAS-4', source: 'docs/spec.md §9.3a (server-only paths under another spelling are never created, downloaded or deleted; their earlier tracking is dropped at session start)', layer: 'a' },
  { id: 'EXCL-ALIAS-5', source: 'docs/spec.md §9.3a (every local content write, folder creation and removal asks ProtectedPathGuard: refuse an alias spelling or a first segment the file system resolves to an unexplained entry; read-only; case-only renames keep working)', layer: 'a' },
  // file-mix distribution
  { id: 'FR-017', source: 'spec 019', layer: 'a' },
  // Traceability mechanism
  { id: 'FR-002', source: 'spec 019 (coverage map)', layer: 'a' },
  { id: 'FR-003', source: 'spec 019 (deviation visibility)', layer: 'a' },
  { id: 'FR-025', source: 'spec 019 (b-2 UI)', layer: 'b-2' },
  // Settings tooltips + sign-in clarity (FR-001/005/010 shared above)
  // FR-006 (exhaustive tooltip catalog) is retired: tooltips were removed and their text merged into each
  // row's desc, which DSD-1..DSD-5 cover.
  { id: 'FR-007', source: 'spec 020 (Server URL desc / 405; always-visible desc since feature 077)', layer: 'a' },
  // FR-014 ("change no behaviour or data model") constrained one change and describes no current
  // behaviour, so no test can verify it; retired.
  // DP: directory propagation (docs/spec.md §8a)
  // DP-1..15 are all covered at layer a (dirSync.test.ts); DP-e2e / DP-e2e-empty at b-1.
  { id: 'DP-1',  source: 'specs/main/spec.md §8a.1 (local-only untracked → MKCOL)', layer: 'a' },
  { id: 'DP-2',  source: 'specs/main/spec.md §8a.1 (remote-only untracked → mkdir)', layer: 'a' },
  { id: 'DP-3',  source: 'specs/main/spec.md §8a.1 (tracked local-absent → DELETE remote)', layer: 'a' },
  { id: 'DP-4',  source: 'specs/main/spec.md §8a.1 (tracked remote-absent → trash local)', layer: 'a' },
  { id: 'DP-5',  source: 'specs/main/spec.md §8a.1 (present both → keep tracking)', layer: 'a' },
  { id: 'DP-6',  source: 'specs/main/spec.md §8a.1 (absent both tracked → drop)', layer: 'a' },
  { id: 'DP-7',  source: 'specs/main/spec.md §8a.1 (system-excluded → no create/delete)', layer: 'a' },
  { id: 'DP-8',  source: 'specs/main/spec.md §8a.1 (create ordering: shallow-first)', layer: 'a' },
  { id: 'DP-9',  source: 'specs/main/spec.md §8a.1 (delete ordering: deep-first)', layer: 'a' },
  { id: 'DP-10', source: 'specs/main/spec.md §8a.1 (non-empty probe skips delete)', layer: 'a' },
  { id: 'DP-11', source: 'specs/main/spec.md §8a.1 (circuit breaker)', layer: 'a' },
  // DP-12 (lock ON wraps delete) was removed: file locking is always off (see FX-4).
  { id: 'DP-13', source: 'specs/main/spec.md §8a.1 (no lock around delete — locking always off, 033)', layer: 'a' },
  { id: 'DP-14', source: 'specs/main/spec.md §8a.1 (self-healing: one failed delete continues)', layer: 'a' },
  { id: 'DP-15', source: 'specs/main/spec.md §8a.1 (self-healing: listing failure skips session)', layer: 'a' },
  { id: 'DP-e2e',       source: 'specs/main/spec.md §8a.1 (cross-device empty-dir pruning e2e)', layer: 'b-1' },
  { id: 'DP-e2e-empty', source: 'specs/main/spec.md §8a.1 (empty dir created on A propagates to remote + B)', layer: 'b-1' },
  // FX: fixed sync config (five low-value settings removed from the UI)
  { id: 'FX-1', source: 'specs/main/spec.md §15 (fixed values: locking off, chunked on, regions unlimited)', layer: 'a' },
  { id: 'FX-2', source: 'specs/main/spec.md §15 (chunked upload always on, gated by server capability)', layer: 'a' },
  { id: 'FX-3', source: 'specs/main/spec.md §15 (chunk threshold platform-derived: 50 desktop / 20 mobile)', layer: 'a' },
  { id: 'FX-4', source: 'specs/main/spec.md §15 (file locking always off; If-Match is the lost-update guard)', layer: 'a' },
  // DR: directory rename convergence (docs/spec.md §8a.2)
  { id: 'DR-local',      source: 'specs/main/spec.md §8a.2 (local rename propagates via MOVE + dir reconcile)', layer: 'b-1' },
  { id: 'DR-concurrent', source: 'specs/main/spec.md §8a.2 (concurrent rename vs create converges without data loss)', layer: 'b-1' },
  // ES: root-ETag short-circuit (docs/spec.md §8a.5)
  { id: 'ES-1',  source: 'specs/main/spec.md §8a.5 (full-scan path fetches root ETag)', layer: 'a' },
  { id: 'ES-2',  source: 'specs/main/spec.md §8a.5 (root ETag match → short-circuit, skip getFiles∞)', layer: 'a' },
  { id: 'ES-3',  source: 'specs/main/spec.md §8a.5 (rebuilt listing is complete → deletion safety unchanged)', layer: 'a' },
  { id: 'ES-4',  source: 'specs/main/spec.md §8a.5 (rebuilt files read as remote-unchanged by idType)', layer: 'a' },
  { id: 'ES-5',  source: 'specs/main/spec.md §8a.5 (mismatch / null → real full scan)', layer: 'a' },
  { id: 'ES-6',  source: 'specs/main/spec.md §8a.5 (stored ETag updated only on real scan → self-heal)', layer: 'a' },
  { id: 'ES-7',  source: 'specs/main/spec.md §8a.5 (first run / no stored ETag / non-Nextcloud → real scan)', layer: 'a' },
  { id: 'ES-8',  source: 'specs/main/spec.md §8a.5 (FORCE_FULL_SCAN_EVERY forces a real scan, resets count)', layer: 'a' },
  { id: 'ES-9',  source: 'specs/main/spec.md §8a.5 (remoteRootEtag/skipCount persist + pre-023 back-compat)', layer: 'a' },
  { id: 'ES-10', source: 'specs/main/spec.md §8a.5 (short-circuit also skips getDirectories∞ via rebuilt dirs)', layer: 'a' },
  { id: 'ES-11', source: 'specs/main/spec.md §8a.5 (tie no-op invalidates root ETag → next sync re-scans; no silent local-wins upload)', layer: 'a' },
  // SG/WB: download safety guards (docs/spec.md §9.2)
  { id: 'SG-1', source: 'specs/main/spec.md §9 (advertised size > received ⇒ anomalous remote)', layer: 'a' },
  { id: 'SG-2', source: 'specs/main/spec.md §9 (anomalous download refused: no overwrite, Base kept, retry)', layer: 'a' },
  { id: 'SG-3', source: 'specs/main/spec.md §9 (legitimate empty not flagged — zero false positives)', layer: 'a' },
  { id: 'SG-4', source: 'specs/main/spec.md §9 (guard applies to download and prefer-remote overwrite)', layer: 'a' },
  { id: 'WB-1', source: 'specs/main/spec.md §9 (atomicWriteBinary read-back: size matches ⇒ ok)', layer: 'a' },
  { id: 'WB-2', source: 'specs/main/spec.md §9 (atomicWriteBinary read-back: mismatch/missing ⇒ throws)', layer: 'a' },
  // DSG: download-side Maximum file size guard (docs/spec.md §9.4)
  { id: 'DSG-1', source: 'specs/main/spec.md §9 (sync download skips oversized remote before GET; no fetch/write/Base/retry, not an error)', layer: 'a' },
  { id: 'DSG-2', source: 'specs/main/spec.md §9 (delete-vs-edit restore routes through the same download guard)', layer: 'a' },
  { id: 'DSG-3', source: 'specs/main/spec.md §9 (conflict both-changed × oversized remote: skip, keep local, flag conflicted, no retry)', layer: 'a' },
  { id: 'DSG-4', source: 'specs/main/spec.md §9 (compare/diff preview oversized: no body fetch, metadata only)', layer: 'a' },
  { id: 'DSG-5', source: 'specs/main/spec.md §9 (manual pull oversized: throws clear error, no fetch)', layer: 'a' },
  { id: 'DSG-6', source: 'specs/main/spec.md §9 (maxFileSizeMB=0 unlimited: downloads regardless of size)', layer: 'a' },
  { id: 'DSG-7', source: 'specs/main/spec.md §9 (size exactly at cap is allowed — boundary)', layer: 'a' },
  { id: 'DSG-8', source: 'specs/main/spec.md §9 (self-healing: raising the cap downloads the once-skipped file)', layer: 'a' },
  // SNI: slider numeric input
  { id: 'SNI-1', source: 'specs/036-slider-numeric-input (numeric input clamps out-of-range to bounds)', layer: 'a' },
  { id: 'SNI-2', source: 'specs/036-slider-numeric-input (invalid/empty/NaN input reverts to current value)', layer: 'a' },
  { id: 'SNI-3', source: 'specs/036-slider-numeric-input (off-grid integers in range accepted)', layer: 'a' },
  { id: 'SNI-4', source: 'specs/036-slider-numeric-input (decimals rounded to integers then clamped)', layer: 'a' },
  { id: 'SNI-5', source: 'specs/036-slider-numeric-input (slider<->numeric input two-way sync)', layer: 'a', waiver: 'DOM wiring verified via quickstart manual check; logic core covered by SNI-1..4' },
  { id: 'SNI-6', source: 'specs/036-slider-numeric-input (numeric input commits on blur/Enter, not per keystroke)', layer: 'a', waiver: 'DOM event wiring verified via quickstart manual check' },
  { id: 'SNI-11', source: 'specs/036-slider-numeric-input (existing 5 sliders ranges/defaults unchanged)', layer: 'a' },
  // MB: merge base store for true 3-way merge
  { id: 'MB-1', source: 'specs/038-merge-base-store (base present → shared blocks not duplicated)', layer: 'a' },
  { id: 'MB-2', source: 'specs/038-merge-base-store (repeated conflicts stay clean as base advances)', layer: 'a' },
  { id: 'MB-3', source: 'specs/038-merge-base-store (base absent → empty-base duplication caught by expansion guard)', layer: 'a' },
  { id: 'MB-4', source: 'specs/038-merge-base-store (converge seeds base → next merge clean; self-healing)', layer: 'a' },
  { id: 'MB-5', source: 'specs/038-merge-base-store (download records base)', layer: 'a' },
  { id: 'MB-6', source: 'specs/038-merge-base-store (upload records base)', layer: 'a' },
  { id: 'MB-7', source: 'specs/038-merge-base-store (clean merge that reached server records base; markers do not)', layer: 'a' },
  { id: 'MB-8', source: 'specs/038-merge-base-store (prefer-local/prefer-remote incl. biggest-size/latest-mtime record base)', layer: 'a' },
  { id: 'MB-9', source: 'specs/038-merge-base-store (initial seed is lazy — no eager content read; seeds at first transfer)', layer: 'a', waiver: 'lazy by design (perf): covered by MB-5/MB-6 first-transfer seeding, not an eager initial-sync read' },
  { id: 'MB-10', source: 'specs/038-merge-base-store (deletion drops base)', layer: 'a' },
  { id: 'MB-11', source: 'specs/038-merge-base-store (non-Auto-Merge / binary files do not store base)', layer: 'a' },
  { id: 'MB-12', source: 'specs/038-merge-base-store (MergeBaseStore persistence round-trip)', layer: 'a' },
  { id: 'MB-13', source: 'specs/038-merge-base-store (base/file mismatch converges next sync; guard is the backstop)', layer: 'a', waiver: 'crash-consistency convergence covered by MB-3/MB-4 self-healing; no separate forced-crash harness' },
  { id: 'MB-14', source: 'specs/038-merge-base-store (no new DavSyncSettings key)', layer: 'a' },
  { id: 'MB-15', source: 'docs/spec.md §6.2 (a file that keeps no merge base is never decoded to text at any convergence point; a failing decode cannot fail its sync)', layer: 'a' },
  { id: 'MB-16', source: 'docs/spec.md §6.2 (a file that keeps a merge base records its decoded body at every convergence point, including the initial-sync upload and both identical-body convergences)', layer: 'a' },
  // MM: merge-marker re-entrancy guard + nested-marker backstop + base-aware 3-way
  { id: 'MM-1', source: 'specs/039-merge-marker-reentrancy (local already has plugin markers → safe-hold, no merge)', layer: 'a' },
  { id: 'MM-2', source: 'specs/039-merge-marker-reentrancy (remote already has plugin markers → safe-hold)', layer: 'a' },
  { id: 'MM-3', source: 'specs/039-merge-marker-reentrancy (markers removed → merge resumes single-level; self-healing)', layer: 'a' },
  { id: 'MM-4', source: 'specs/039-merge-marker-reentrancy (both sides carry markers → safe-hold, never wrap markers in markers)', layer: 'a' },
  { id: 'MM-5', source: 'specs/039-merge-marker-reentrancy (bare git-style <<<<<<< HEAD in prose is NOT re-entrant; no false positive)', layer: 'a' },
  { id: 'MM-6', source: 'specs/039-merge-marker-reentrancy (nested/stacked plugin markers detected)', layer: 'a' },
  { id: 'MM-7', source: 'specs/039-merge-marker-reentrancy (single well-formed region NOT flagged nested; no false positive)', layer: 'a' },
  { id: 'MM-8', source: 'specs/039-merge-marker-reentrancy (real base + non-overlapping edits → clean merge keeping both, no markers)', layer: 'a' },
  { id: 'MM-9', source: 'specs/039-merge-marker-reentrancy (real base + same-line edits → single-level conflict markers)', layer: 'a' },
  { id: 'MM-10', source: 'specs/039-merge-marker-reentrancy (empty base → legacy reconcile path preserved, no crash)', layer: 'a' },
  { id: 'MM-11', source: 'specs/039-merge-marker-reentrancy (b1: 2 devices same-file concurrent edit → markers → re-sync stays non-expanding, non-nested)', layer: 'b-1', waiver: 'live-server e2e; a-layer MM-1..10 prove the guard/backstop/3-way logic deterministically' },
  // OM: orphan-marker self-heal (FR-001..006)
  { id: 'OM-1', source: 'specs/041-orphan-marker-selfheal-force-resolve (lone closing marker → NOT safe-hold, merges/self-heals)', layer: 'a' },
  { id: 'OM-2', source: 'specs/041-orphan-marker-selfheal-force-resolve (lone opening marker → NOT safe-hold, merges)', layer: 'a' },
  { id: 'OM-3', source: 'specs/041-orphan-marker-selfheal-force-resolve (orphan on the remote side → NOT safe-hold, merges)', layer: 'a' },
  { id: 'OM-4', source: 'specs/041-orphan-marker-selfheal-force-resolve (identical orphan both sides → clean marker-free convergence)', layer: 'a' },
  // FRC: per-file force conflict resolution from the status dialog (FR-007..016)
  { id: 'FRC-1', source: 'specs/041-orphan-marker-selfheal-force-resolve (remote → pull, overwrite local with remote)', layer: 'a' },
  { id: 'FRC-2', source: 'specs/041-orphan-marker-selfheal-force-resolve (local → push, overwrite remote with local)', layer: 'a' },
  { id: 'FRC-3', source: 'specs/041-orphan-marker-selfheal-force-resolve (latest modified → newer side wins via push/pull)', layer: 'a' },
  { id: 'FRC-4', source: 'specs/041-orphan-marker-selfheal-force-resolve (biggest size → bigger side wins via push/pull)', layer: 'a' },
  { id: 'FRC-5', source: 'specs/041-orphan-marker-selfheal-force-resolve (tie equal mtime/size → no-op, no notice)', layer: 'a' },
  { id: 'FRC-6', source: 'specs/041-orphan-marker-selfheal-force-resolve (overwrite failure propagates → file stays conflicted)', layer: 'a' },
  // BRC: bulk conflict resolution from the status dialog
  // BRC-1..7 and BRC-9 are the pure `applyBulkForceResolution` fan-out (src/ui/forceResolution.ts),
  // verified directly at layer a (forceResolution.test.ts, tagged [SPEC:BRC-*]). BRC-8/10..21 are
  // SyncStatusModal DOM rendering + main.ts host wiring (see BRC_DOM above), waived to the b-2 UI layer /
  // manual check.
  { id: 'BRC-1', source: 'specs/042-bulk-resolve-conflicts/contracts/bulk-resolve.md (FR-005 / SC-003: bulk outcome === per-file outcome)', layer: 'a' },
  { id: 'BRC-2', source: 'specs/042-bulk-resolve-conflicts/contracts/bulk-resolve.md (FR-013: sequential processing, paths order)', layer: 'a' },
  { id: 'BRC-3', source: 'specs/042-bulk-resolve-conflicts/contracts/bulk-resolve.md (FR-013 / SC-004: per-file rejection caught, batch continues)', layer: 'a' },
  { id: 'BRC-4', source: 'specs/042-bulk-resolve-conflicts/contracts/bulk-resolve.md (resolved+noop+failed === paths.length invariant)', layer: 'a' },
  { id: 'BRC-5', source: 'specs/042-bulk-resolve-conflicts/contracts/bulk-resolve.md (edge: empty paths list → {0,0,0}, engine untouched)', layer: 'a' },
  { id: 'BRC-6', source: 'specs/042-bulk-resolve-conflicts/contracts/bulk-resolve.md (edge: N=1 tallies into a single bucket)', layer: 'a' },
  { id: 'BRC-7', source: 'specs/042-bulk-resolve-conflicts/contracts/bulk-resolve.md (FR-009: batch promise never rejects)', layer: 'a' },
  { id: 'BRC-8', source: 'specs/042-bulk-resolve-conflicts/contracts/bulk-resolve.md (FR-001 / mockup: bulk row placed after heading+description, before per-file list)', layer: 'a', waiver: BRC_DOM },
  // BRC-9's DOM row-label count (FR-004/SC-002) is a rendering concern (waived, see BRC_DOM), but its
  // "count = the filtered target set, not an arbitrary set" invariant is exercised directly by the
  // tagged forceResolution.test.ts case (filterReport-derived subset drives applyBulkForceResolution).
  { id: 'BRC-9', source: 'specs/042-bulk-resolve-conflicts/contracts/bulk-resolve.md (FR-004 / SC-002: count === filtered.conflictedFiles.length)', layer: 'a' },
  { id: 'BRC-10', source: 'specs/042-bulk-resolve-conflicts/contracts/bulk-resolve.md (FR-002: bulk dropdown iterates the same FORCE_CHOICES array as the per-file dropdown)', layer: 'a', waiver: 'single-source-of-truth verified by "FORCE_CHOICES lists the four options in order" (forceResolution.test.ts); DOM iteration itself is ' + BRC_DOM },
  { id: 'BRC-11', source: 'specs/042-bulk-resolve-conflicts/contracts/bulk-resolve.md (FR-003 / mockup: mod-warning button + ncs-bulk-conflict-row container)', layer: 'a', waiver: BRC_DOM },
  { id: 'BRC-12', source: 'specs/042-bulk-resolve-conflicts/contracts/bulk-resolve.md (FR-010: bulk row rendered only when onBulkForceResolve is provided — capability gate)', layer: 'a', waiver: BRC_DOM },
  { id: 'BRC-13', source: 'specs/042-bulk-resolve-conflicts/contracts/bulk-resolve.md (FR-006: per-file rows/controls unchanged alongside the bulk row)', layer: 'a', waiver: BRC_DOM },
  { id: 'BRC-14', source: 'specs/042-bulk-resolve-conflicts/contracts/bulk-resolve.md (edge: N=0 never renders the bulk row, addConflictSection early-return)', layer: 'a', waiver: BRC_DOM },
  { id: 'BRC-15', source: 'specs/042-bulk-resolve-conflicts/contracts/bulk-resolve.md (FR-011: click guard — disabled button no-ops, else disable then invoke callback)', layer: 'a', waiver: BRC_DOM },
  { id: 'BRC-16', source: 'specs/042-bulk-resolve-conflicts/contracts/bulk-resolve.md (FR-008 / FR-009: re-render on settle, click handler never throws)', layer: 'a', waiver: BRC_DOM },
  { id: 'BRC-17', source: 'specs/042-bulk-resolve-conflicts/contracts/bulk-resolve.md (FR-012: confirmModal destructive:true reused; decline/dismiss touches no file)', layer: 'a', waiver: BRC_DOM },
  { id: 'BRC-18', source: 'specs/042-bulk-resolve-conflicts/contracts/bulk-resolve.md (FR-012 / Key Entities: confirm message states count N + action, not limited to last sync)', layer: 'a', waiver: BRC_DOM },
  { id: 'BRC-19', source: 'specs/042-bulk-resolve-conflicts/contracts/bulk-resolve.md (FR-014: exactly one aggregate Notice after the batch, never one per file)', layer: 'a', waiver: BRC_DOM },
  { id: 'BRC-20', source: 'specs/042-bulk-resolve-conflicts/contracts/bulk-resolve.md (FR-007: engine loop iterates only the filtered paths set)', layer: 'a', waiver: BRC_DOM },
  { id: 'BRC-21', source: 'specs/042-bulk-resolve-conflicts/contracts/bulk-resolve.md (SC-006 / FR-006: existing per-file onForceResolve wiring unchanged — no regression to feature 041)', layer: 'a', waiver: BRC_DOM },
  // TN: atomic-write temp-file naming under the 255-byte NAME_MAX (docs/spec.md §9.3)
  { id: 'TN-1', source: 'specs/main/spec.md §9 (final name ≤255B always writes; temp suffix length not leaked)', layer: 'a' },
  { id: 'TN-2', source: 'specs/main/spec.md §9 (temp name length independent of target name length)', layer: 'a' },
  { id: 'TN-3', source: 'specs/main/spec.md §9 (temp names unique per target within a directory)', layer: 'a' },
  { id: 'TN-4', source: 'specs/main/spec.md §9 (temp name deterministic for a given target)', layer: 'a' },
  { id: 'TN-5', source: 'specs/main/spec.md §9 (temp file in target directory ⇒ atomic rename)', layer: 'a' },
  { id: 'TN-6', source: 'specs/main/spec.md §9 (final name >255B ⇒ friendly name-too-long error)', layer: 'a' },
  { id: 'TN-7', source: 'specs/main/spec.md §9 (non-length errors pass through untranslated)', layer: 'a' },
  { id: 'TN-8', source: 'specs/main/spec.md §9 (isSyncTmpPath new+legacy suffix; temp cleaned on failure)', layer: 'a' },
  // Core functional requirements asserted at the pure-logic layer
  { id: 'FR-001', source: 'specs/001-nextcloudsync-plugin', layer: 'a' },
  { id: 'FR-005', source: 'specs/001-nextcloudsync-plugin', layer: 'a' },
  { id: 'FR-008', source: 'specs/001-nextcloudsync-plugin', layer: 'a' },
  { id: 'FR-010', source: 'specs/001-nextcloudsync-plugin', layer: 'a' },
  { id: 'FR-011', source: 'specs/001-nextcloudsync-plugin', layer: 'a' },
  { id: 'FR-019', source: 'specs/001-nextcloudsync-plugin', layer: 'a' },
  { id: 'FR-020', source: 'specs/001-nextcloudsync-plugin', layer: 'a' },
  // The README settings-defaults tables match the code.
  { id: 'SC-005', source: 'specs/028-settings-simplification', layer: 'a' },
  // The Debug section is a single toggle; device name is auto-derived and logs go to the vault root (both
  // fixed); existing custom values reset on load.
  { id: 'DBG-1', source: 'specs/032-debug-settings-reduction (single Debug toggle) — re-covered by settingDefinitions.test.ts after feature 077 deleted the tooltip catalog it used to be asserted against', layer: 'a' },
  { id: 'DBG-2', source: 'specs/032-debug-settings-reduction (auto device name + vault-root logs)', layer: 'a' },
  { id: 'DBG-3', source: 'specs/032-debug-settings-reduction (custom values reset to the fixed path)', layer: 'a' },
  // The numeric settings sliders take min/max/step from SLIDER_LIMITS. Off-grid defaults stay
  // non-destructive. "Sync on startup" is folded into the startup-delay slider (0 = off) with a migration,
  // and networkConcurrency 0 is floored to 1 by consumers.
  { id: 'SLD-1', source: 'specs/main/spec.md §15.1-slider (limits match the contract)', layer: 'a' },
  { id: 'SLD-2', source: 'specs/main/spec.md §15.1-slider (max % step === 0, no fractional final step)', layer: 'a' },
  { id: 'SLD-3', source: 'specs/main/spec.md §15.1-slider (on-grid defaults reachable)', layer: 'a' },
  { id: 'SLD-4', source: 'specs/main/spec.md §15.1-slider (off-grid defaults tolerated, non-destructive)', layer: 'a' },
  { id: 'SLD-5', source: 'specs/main/spec.md §15.1-slider (sliderLimits is a pure constant module)', layer: 'a' },
  { id: 'SLD-6', source: 'specs/main/spec.md §15.1-slider (desktop mockup mirrors SLIDER_LIMITS)', layer: 'a' },
  { id: 'SLD-7', source: 'specs/main/spec.md §15.1-slider (startup-delay 0 = off folds the toggle; migrateStartupToggleToDelay converges saved state)', layer: 'a' },
  // SLD-8's guard test greps SyncEngine.ts for raw `settings.networkConcurrency` reads. One consumer lives
  // in sync/scan/RemoteListingSource, which receives an already floored accessor and floors again (its
  // batching loop advances by that value, so a 0 would never terminate). That second floor is covered by
  // tests/a-no-nextcloud/sync/scan/remoteListingSource.test.ts, not by the grep.
  { id: 'SLD-8', source: 'specs/main/spec.md §15.1-slider (networkConcurrency 0 floors to effective 1 at consumers; consumers now span SyncEngine and sync/scan/RemoteListingSource — spec.md §21)', layer: 'a' },
  // The frontmatter path is resolved STRUCTURALLY through readFrontMatterInfo and Obsidian's parseYaml /
  // stringifyYaml / parseFrontMatterStringArray: conflict-marker lines NEVER enter a `---` block, and list
  // fields merge as a base-aware 3-way SET so deletions propagate and near-duplicate spellings collapse.
  { id: 'HFM-1', source: 'specs/043-harden-frontmatter-merge/contracts/frontmatter-merge.md (FR-004: parse/serialize via parseYaml/stringifyYaml; production no longer imports raw js-yaml)', layer: 'a' },
  { id: 'HFM-2', source: 'specs/043-harden-frontmatter-merge/contracts/frontmatter-merge.md (FR-006: base-aware SET 3-way — agree→that, disagree→side≠base, both/one-side delete→absent, adds kept)', layer: 'a' },
  { id: 'HFM-3', source: 'specs/043-harden-frontmatter-merge/contracts/frontmatter-merge.md (FR-007: no base → deduplicated union, adds preserved, deletions undetectable)', layer: 'a' },
  { id: 'HFM-4', source: 'specs/043-harden-frontmatter-merge/contracts/frontmatter-merge.md (FR-008: items normalized via parseFrontMatterStringArray, #tag/tag/whitespace collapse to one)', layer: 'a' },
  { id: 'HFM-5', source: 'specs/043-harden-frontmatter-merge/contracts/frontmatter-merge.md (FR-006: stable order base-first-then-additions, deterministic, no mtime dependence for arrays)', layer: 'a' },
  { id: 'HFM-6', source: 'specs/043-harden-frontmatter-merge/contracts/frontmatter-merge.md (FR-009: scalar conflicts via existing frontmatterScalarConflictPolicy; nested objects stay opaque scalars)', layer: 'a' },
  { id: 'HFM-7', source: 'specs/043-harden-frontmatter-merge/contracts/frontmatter-merge.md (FR-005: unparseable side → merge returns success:false, never partial frontmatter with marker lines)', layer: 'a' },
  { id: 'HFM-8', source: 'specs/043-harden-frontmatter-merge/contracts/frontmatter-merge.md (FR-003: split via readFrontMatterInfo — body --- break not mistaken for delimiter, CRLF tolerated; trailing spaces or tabs are allowed on the closing fence only)', layer: 'a' },
  { id: 'HFM-9', source: 'specs/043-harden-frontmatter-merge/contracts/frontmatter-merge.md (FR-001: diff3 fallback NEVER invoked on frontmatter text — zero marker lines in a --- block)', layer: 'a' },
  { id: 'HFM-10', source: 'specs/043-harden-frontmatter-merge/contracts/frontmatter-merge.md (FR-005: unparseable side → whole-side pick per scalar policy, latest-mtime/remote-win/local-win)', layer: 'a' },
  { id: 'HFM-11', source: 'specs/043-harden-frontmatter-merge/contracts/frontmatter-merge.md (FR-002: nested-marker backstop still holds; combined with HFM-9 markers cannot originate in frontmatter)', layer: 'a' },
  // HFM-12 (FR-010) is a regression meta-clause: the refactor must not change body merge, deterministic
  // strategies, re-entrancy/self-heal, or clean auto-merge. It is verified by the existing merge/marker/base
  // corpus (MB-*/CF-*, plus the untagged clean-merge tests in mergeEngine.test.ts) staying green.
  { id: 'HFM-12', source: 'specs/043-harden-frontmatter-merge/contracts/frontmatter-merge.md (FR-010: no behavioural regression to body merge/strategies/self-heal)', layer: 'a', waiver: 'regression meta-clause; guaranteed by the pre-existing merge/marker/base corpus staying green under the refactor, not by a dedicated new test' },
  { id: 'HFM-13', source: 'specs/043-harden-frontmatter-merge/contracts/frontmatter-merge.md (FR-011: merged note converges — re-merge yields identical frontmatter, no marker growth, no array growth)', layer: 'a' },
  { id: 'HFM-14', source: 'specs/043-harden-frontmatter-merge/contracts/frontmatter-merge.md (layer-a Obsidian double: parseYaml/stringifyYaml/parseFrontMatterStringArray per documented semantics)', layer: 'a' },
  { id: 'HFM-15', source: 'docs/spec.md §6.0 (a closing fence with trailing spaces or tabs ends the frontmatter: body edits on both sides survive and no marker enters the block)', layer: 'a' },
  // Live multi-device situations (real Docker Nextcloud, pnpm test:b1): (1) two devices edit the same
  // note's frontmatter; (2) a server-side program rewrites the remote frontmatter out of band.
  { id: 'FM-B1-1', source: 'specs/043-harden-frontmatter-merge (D deletes+adds a tag / M adds a tag → base-aware set merge: deletion propagates, both adds kept, no frontmatter marker, converges)', layer: 'b-1' },
  { id: 'FM-B1-2', source: 'specs/043-harden-frontmatter-merge (D and M change the same scalar → existing frontmatterScalarConflictPolicy decides one winner, no marker)', layer: 'b-1' },
  { id: 'FM-B1-3', source: 'specs/043-harden-frontmatter-merge (server rewrites tags [t1,t2,t3]→[t2,t3,t4] out of band, local drifted → set merge deletes t1, no union resurrection)', layer: 'b-1' },
  { id: 'FM-B1-4', source: 'specs/043-harden-frontmatter-merge (server rewrite with CRLF fences → readFrontMatterInfo split → no marker inside frontmatter)', layer: 'b-1' },
  { id: 'FM-B1-5', source: 'specs/043-harden-frontmatter-merge (after a set merge, repeated no-edit syncs converge — no churn, no marker growth, no tag growth)', layer: 'b-1' },
  // Conflict clean-side snapshot: capture both clean sides at marker-conflict time so force-resolution
  // ("Use remote"/"Use local"/Latest/Biggest) recovers a REAL clean version instead of the
  // marker-corrupted current content. Internal store, no user setting.
  { id: 'CSS-1', source: 'specs/044-conflict-clean-snapshot/contracts/clean-side-recovery.md (FR-001: capture both clean sides before a marker write overwrites them)', layer: 'a' },
  { id: 'CSS-2', source: 'specs/044-conflict-clean-snapshot/contracts/clean-side-recovery.md (FR-002: Use remote/local restore the captured clean remote/local, not current marker content)', layer: 'a' },
  { id: 'CSS-3', source: 'specs/044-conflict-clean-snapshot/contracts/clean-side-recovery.md (FR-003: Latest/Biggest dispatch by snapshot metrics; equal metric → no-op)', layer: 'a' },
  { id: 'CSS-4', source: 'specs/044-conflict-clean-snapshot/contracts/clean-side-recovery.md (FR-004: after recovery note is marker-free, both sides converge, flag clears only when clean)', layer: 'a' },
  { id: 'CSS-5', source: 'specs/044-conflict-clean-snapshot/contracts/clean-side-recovery.md (FR-005: no snapshot → fall back to current pull/push, never error)', layer: 'a' },
  { id: 'CSS-6', source: 'specs/044-conflict-clean-snapshot/contracts/clean-side-recovery.md (FR-006: snapshot dropped at every convergence/resolution point — no leak)', layer: 'a' },
  { id: 'CSS-7', source: 'specs/044-conflict-clean-snapshot/contracts/clean-side-recovery.md (FR-007: no user-facing setting; DEFAULT_SETTINGS gains no key)', layer: 'a' },
  { id: 'CSS-8', source: 'specs/044-conflict-clean-snapshot/contracts/clean-side-recovery.md (FR-008: at rest, snapshot count == currently marker-conflicted file count)', layer: 'a' },
  // CSS-9 (FR-009) is a regression meta-clause: no change to body merge, clean auto-merge, marker
  // self-heal, deterministic strategies, safe-hold, or size holds. Guaranteed by the existing
  // conflict/merge/force-resolution corpus (CSF-*/MM-*/OM-*/FRC-*/MB-*) staying green.
  { id: 'CSS-9', source: 'specs/044-conflict-clean-snapshot/contracts/clean-side-recovery.md (FR-009: no regression to existing conflict/merge/force-resolution behavior)', layer: 'a', waiver: 'regression meta-clause; guaranteed by the pre-existing conflict/merge/force-resolution corpus staying green under the change, not by a dedicated new test' },
  { id: 'CSS-10', source: 'specs/044-conflict-clean-snapshot/contracts/clean-side-recovery.md (FR-010: persist to disk, survive restart — save→load round-trip)', layer: 'a' },
  { id: 'CSS-11', source: 'specs/044-conflict-clean-snapshot/contracts/clean-side-recovery.md (FR-011: a repeat marker conflict overwrites the snapshot with the two most recent clean sides)', layer: 'a' },
  { id: 'CSS-12', source: 'specs/044-conflict-clean-snapshot/contracts/clean-side-recovery.md (FR-012: capture only on the marker-write path; safe-hold/size-hold/clean-merge/deterministic capture nothing)', layer: 'a' },
  { id: 'CSS-13', source: 'specs/044-conflict-clean-snapshot/contracts/clean-side-recovery.md (CleanSideStore: atomic tmp→rename, debounce, flush, corrupt→empty)', layer: 'a' },
  { id: 'CSS-B1-1', source: 'specs/044-conflict-clean-snapshot (live 2-device: marker conflict → Use remote recovers clean remote, both converge)', layer: 'b-1' },
  { id: 'CSS-B1-2', source: 'specs/044-conflict-clean-snapshot (live 2-device: marker conflict → Use local recovers clean local, both converge)', layer: 'b-1' },
  { id: 'CSS-B1-3', source: 'specs/044-conflict-clean-snapshot (live: after recovery, a further no-edit sync converges — no marker growth, no snapshot leak)', layer: 'b-1' },
  // Remote-authoritative Pull mirror: the Maintenance "Mirror from remote" button forces this vault to
  // match the remote: download what the remote has, delete local-only files/folders (via the Obsidian trash
  // setting, recoverable), skip content-identical files. Bypasses the mass-delete breaker COUNT limit but
  // gates on a COMPLETE remote listing.
  { id: 'MIR-1', source: 'specs/045-remote-mirror-pull/spec.md (FR-002/005/006/007/010/016: buildMirrorPlan classifies download / delete files+folders(child→parent) / skip; exclusions honored; counts for the dialog)', layer: 'a' },
  { id: 'MIR-2', source: 'specs/045-remote-mirror-pull/spec.md (FR-009/SC-005: listing-completeness gate — an incomplete/failed remote listing yields ok:false and zero deletions)', layer: 'a' },
  { id: 'MIR-3', source: 'specs/045-remote-mirror-pull/spec.md (FR-008/011/SC-002: applyRemoteMirror deletes local-only via trash, reconciles StateDB to the remote (converges to zero diff), and bypasses the mass-delete breaker count limit)', layer: 'a' },
  { id: 'MIR-4', source: 'docs/spec.md §14 (a mirror persists the state DB, merge bases and history when it ends, with or without item errors; a failed save is reported as an error, never as success)', layer: 'a' },
  { id: 'MIR-5', source: 'docs/spec.md §14 (a file judged identical at plan time but changed locally before apply is not recorded as converged)', layer: 'a' },
  { id: 'MIR-6', source: 'docs/spec.md §14 (folders: remote-only folders are created locally, a folder that exists remotely is never deleted locally, directory tracking follows the folders present locally, a failed directory listing aborts the plan)', layer: 'a' },
  { id: 'MIR-7', source: 'docs/spec.md §14 (a dot folder present on both sides is neither created nor deleted by the mirror plan, keeps its tracking, and is no delete candidate in the next sync)', layer: 'a' },
  { id: 'MIR-8', source: 'docs/spec.md §14 (a local-only dot folder is part of the mirror plan\'s deletions and is removed per the Deleted files setting; a folder that could not be removed stays tracked)', layer: 'a' },
  { id: 'MDF-1', source: 'docs/spec.md §14 (a local deletion reports its outcome: deleted, absent, ignored, or failed with the reason; what an ordinary sync shows on a failure is unchanged)', layer: 'a' },
  { id: 'MDF-2', source: 'docs/spec.md §14 (a mirror counts only real deletions and lists every deletion that failed and left the path in place; a path that is gone by the end, for example with its parent folder, is not an error; other items still run)', layer: 'a' },
  { id: 'MDF-3', source: 'docs/spec.md §14 (a leftover file stays tracked at its current content, whether or not it was tracked before, and a leftover folder stays tracked)', layer: 'a' },
  { id: 'MDF-4', source: 'docs/spec.md §8a.5 (a local deletion that fails in an ordinary sync invalidates the root-ETag short circuit, so the next sync rescans and retries; a successful or absent one leaves it alone)', layer: 'a' },
  { id: 'MIR-B1-1', source: 'specs/045-remote-mirror-pull (live: mass local-only download+delete not halted by the breaker; vault ends equal to the remote)', layer: 'b-1' },
  { id: 'MIR-B1-2', source: 'specs/045-remote-mirror-pull (live: local-only folder deletion incl. empty, child→parent; listing-failure gate performs zero deletions)', layer: 'b-1' },
  { id: 'MIR-B1-3', source: 'specs/045-remote-mirror-pull (live: the sync immediately after a mirror converges with zero upload/download/delete — self-healing)', layer: 'b-1' },
  { id: 'MIR-B1-4', source: 'docs/spec.md §14 (live: mirror, reload the state from disk in a fresh engine, then sync with zero transfers; the next sync short-circuits)', layer: 'b-1' },
  { id: 'MIR-B1-5', source: 'docs/spec.md §14 (live: remote empty folders, tracked or not, exist locally after a mirror and survive the next sync)', layer: 'b-1' },
  { id: 'MIR-B1-6', source: 'docs/spec.md §14 (live: a mirror with a failed download, an oversized file, or lost persistence self-heals — the next sync handles only the leftovers and the one after is empty)', layer: 'b-1' },
  { id: 'MIR-B1-7', source: 'docs/spec.md §5.3a (live: notes identical on both sides with a stale baseline on both sides are not uploaded; remote ETags and mtimes are unchanged)', layer: 'b-1' },
  { id: 'MDF-B1-1', source: 'docs/spec.md §14 (live, files: a deletion that failed in a mirror is never uploaded by the next sync and is retried; an edit made after the mirror is kept; matrix of history x scope x edit x restart)', layer: 'b-1' },
  { id: 'MDF-B1-2', source: 'docs/spec.md §14 (live, folders: a folder whose deletion failed in a mirror is never created on the server and is retried; a file added afterwards keeps it; matrix of tracking x scope x added file x restart)', layer: 'b-1' },
  { id: 'MDF-B1-3', source: 'docs/spec.md §14 (live: when the retry fails again the file is still not uploaded, and the following sync retries once more)', layer: 'b-1' },
  { id: 'MDF-B1-4', source: 'docs/spec.md §14 (live: leftovers above the mass-delete limit are not uploaded and the skipped retry is reported; running the mirror again clears them)', layer: 'b-1' },
  // Watch mode ("Sync on file change") propagates folder create/delete/rename to the remote immediately
  // (MKCOL / trashbin delete / MOVE), mirroring the file path. The status bar reflects it; the file path is
  // unchanged (non-regression).
  { id: 'WF-1', source: 'specs/046-watch-folder-propagation/spec.md (FR-001/005/006/008: createSingleFolder MKCOL, idempotent, exclusions honored; status-bar activity)', layer: 'a' },
  { id: 'WF-2', source: 'specs/046-watch-folder-propagation/spec.md (FR-002: deleteSingleFolder — tracked-only, trashbin/recoverable, untracked no-op, exclusions honored)', layer: 'a' },
  { id: 'WF-3', source: 'specs/046-watch-folder-propagation/spec.md (FR-003/010: renameSingleFolder MOVE, retarget tracking, exclusions honored)', layer: 'a' },
  { id: 'WF-B1-1', source: 'specs/046-watch-folder-propagation (live: folder create/delete/rename propagate immediately as MKCOL/collection-delete/MOVE)', layer: 'b-1', waiver: 'deferred b-1 end-to-end stub (it.skip): needs a live Nextcloud; validated manually via quickstart until executed' },
  { id: 'WF-B1-2', source: 'specs/046-watch-folder-propagation (live: after an immediate folder-op failure, the next full sync converges remote==local — self-healing)', layer: 'b-1', waiver: 'deferred b-1 end-to-end stub (it.skip): needs a live Nextcloud; validated manually via quickstart until executed' },
  // MDV: mass-delete breaker skipped-paths visibility, report notes and dir bulk-resolve
  { id: 'MDV-2', source: 'specs/main/spec.md §8 (file mass-delete breaker records skippedPaths.all, full/uncapped)', layer: 'a' },
  { id: 'MDV-4', source: 'specs/main/spec.md §8 (ordinary errors unaffected — regression)', layer: 'a' },
  { id: 'MDV-5', source: 'specs/main/spec.md §8 (breaker report notes excluded from sync — isSystemExcluded, now in src/sync/policy per §21)', layer: 'a' },
  { id: 'MDV-6', source: 'specs/056-massdelete-breaker-report-bulk-resolve/spec.md (dir mass-delete breaker records dirBreakerSkipped, full/uncapped/category-split)', layer: 'a' },
  { id: 'MDV-7', source: 'specs/056-massdelete-breaker-report-bulk-resolve/spec.md (report note formatting: full listing, no truncation, per-category counts)', layer: 'a' },
  { id: 'MDV-8', source: 'specs/056-massdelete-breaker-report-bulk-resolve/spec.md (resolveSkippedDir: 4 category×choice branches)', layer: 'a' },
  { id: 'MDV-9', source: 'specs/056-massdelete-breaker-report-bulk-resolve/spec.md (resolveAllSkippedDirs: aggregation, in-place mutation, running-guard)', layer: 'a' },
  { id: 'MDV-10', source: 'specs/056-massdelete-breaker-report-bulk-resolve/spec.md (SyncStatusModal: click opens report note, dir-only bulk-resolve row)', layer: 'a', waiver: MDV_DOM },
  // OL: open-leaf survives sync (issue #15)
  { id: 'OL-1', source: 'specs/main/spec.md §9.5 (text file open -> in-place vault.modify, no delete event)', layer: 'a' },
  { id: 'OL-2', source: 'specs/main/spec.md §9.5 (binary file open -> in-place vault.modifyBinary, no delete event)', layer: 'a' },
  { id: 'OL-3', source: 'specs/main/spec.md §9.5 (not-open file / no workspace injected -> existing tmp-write/remove/rename path unchanged)', layer: 'a' },
  { id: 'OL-4', source: 'specs/main/spec.md §9.5 (deferred/background leaf counts as open -> in-place update; unresolvable state path falls back to OL-3) — GitHub issue #32', layer: 'a' },
  // LF: Login Flow v2 polling survives a suspended webview (issue #34)
  { id: 'LF-1', source: 'specs/main/spec.md §17 (poll waits on the interval timer OR an app-resume signal, whichever is first) — GitHub issue #34', layer: 'a' },
  { id: 'LF-2', source: 'specs/main/spec.md §17 (wall-clock deadline matched to Nextcloud LoginFlowV2Mapper::lifetime = 1200 s, replacing the 90-iteration cap)', layer: 'a' },
  // SCR: the sync-collection REPORT is never issued (issue #37)
  { id: 'SCR-1', source: 'specs/main/spec.md §18 F1a (getSyncToken never issues the REPORT; no server-side ERROR log per client) — GitHub issue #37', layer: 'a' },
  // SD: server-type detection and client dispatch
  { id: 'SD-1', source: 'docs/spec.md §3 (detection from probe answers: capabilities OR status.php versionstring; case table D-1..D-15 incl. public link shares, renamed Nextcloud, non-JSON status.php)', layer: 'a' },
  { id: 'SD-2', source: 'specs/main/spec.md §1 (detection adds no probe round-trips on the Nextcloud path — INV-4)', layer: 'a' },
  { id: 'SD-3', source: 'specs/main/spec.md §1 (degradation proven against a real plain WebDAV server: standard client, isNextcloud false, listing without Depth: infinity, full round-trip)', layer: 'b-4', waiver: 'Verified in the b-4 layer against a live Apache mod_dav container (pnpm test:b4); cannot run in the default CI suite, which has no server.' },
  { id: 'SD-4', source: 'docs/spec.md §3 (probe root = Server URL with the first /remote.php or /public.php onward removed; isPublicShare from the same match; no other normalisation)', layer: 'a' },
  { id: 'SD-5', source: 'docs/spec.md §3 (server version from capabilities, falling back to status.php versionstring)', layer: 'a' },
  { id: 'SD-6', source: 'docs/spec.md §3 (hasAccountDav: chunked upload and version history are off on a public link share; no request reaches the uploads/versions namespaces)', layer: 'a' },
  { id: 'SD-7', source: 'docs/spec.md §3 (a real Nextcloud public link share, legacy and token URL forms, is detected as Nextcloud with hasAccountDav false and no locking)', layer: 'b-1' },
  { id: 'SD-8', source: 'docs/spec.md §3 / §8a.5 (sync over a real public link share uses the Depth: infinity listing and the root-ETag short-circuit)', layer: 'b-1' },
  { id: 'SD-9', source: 'docs/spec.md §3 (sync over a real public link share sends no request to the uploads/versions namespaces and no LOCK; a file above the chunk threshold uploads in one PUT)', layer: 'b-1' },
  { id: 'SD-10', source: 'docs/spec.md §3 / §4.1 (a PUT through a real public link share alone makes the server record the SHA-256 checksum; the next sync does not re-download the file)', layer: 'b-1' },
  // SMB: Sync status "Mirror from remote" button
  // A second entry point to Mirror from remote on the Sync status dialog's top action row: pure DOM wiring
  // that delegates to runRemoteMirror() (single source of truth), whose plan/apply/guard logic MIR-1..3 cover.
  // The button rendering and host wiring cannot run under testEnvironment 'node' (no `document`;
  // constructing SyncStatusModal throws), same as BRC_DOM/MDV_DOM, so they are DOM-waived to manual check / b-2.
  { id: 'SMB-1', source: 'specs/059-sync-status-mirror-button/spec.md (FR-001/003/005 + contracts/sync-status-modal.md: Mirror button on the Sync now row, mod-warning, re-render after settle)', layer: 'a', waiver: 'DOM rendering verified via quickstart manual check (specs/059-sync-status-mirror-button/quickstart.md); the mirror logic it invokes is covered by MIR-1..3 (layer a)' },
  { id: 'SMB-2', source: 'specs/059-sync-status-mirror-button/spec.md (FR-002/004: button delegates to the same runRemoteMirror() as the Settings-tab button — single source of truth, Settings-tab button unchanged)', layer: 'a', waiver: 'host wiring verified via quickstart manual check; single-source-of-truth reuse of runRemoteMirror (covered by MIR-1..3, layer a) — no logic duplicated' },
  // DSD: declarative settings definitions
  // Obsidian 1.13.0 builds the settings search index only from getSettingDefinitions(). Coverage is
  // asymmetric: `control` rows carry a `key` bound to storage, so a typo (a row that renders, accepts input,
  // and persists nothing) is detectable; `render` rows carry no key (the numeric input beside each slider,
  // the SecretComponent for the app password, the two array settings), so it is not. DSD-3 states that
  // limit rather than implying the check covers every row.
  { id: 'DSD-1', source: 'specs/main/spec.md §15 / specs/077-declarative-settings/spec.md (FR-001/007: getSettingDefinitions() returns a non-empty array whose sections, rows and order match the pre-migration baseline; the config-folder heading is derived from Vault#configDir)', layer: 'a' },
  { id: 'DSD-2', source: 'specs/main/spec.md §15 / specs/077-declarative-settings/spec.md + baseline.md (the row set is dynamic: 27 static rows + one per excluded folder + two config-category rows while the master toggle is on — never a constant)', layer: 'a' },
  { id: 'DSD-3', source: 'specs/main/spec.md §15 / specs/077-declarative-settings/spec.md (FR-011: every control key exists in DEFAULT_SETTINGS, is unique, and matches the stored value type; every setting reaches the UI unless listed in UI_LESS_SETTING_KEYS or RENDER_ONLY_ROWS, and those lists carry no stale entries)', layer: 'a' },
  { id: 'DSD-4', source: 'specs/main/spec.md §15 / specs/077-declarative-settings/spec.md (FR-010a/010b/019: decorations are excluded from search and real settings are not; aliases attach only to real settings; every non-heading row carries a desc — the coverage guarantee inherited from the deleted tooltip catalog)', layer: 'a' },
  { id: 'DSD-6', source: 'specs/main/spec.md §15 / specs/077-declarative-settings/spec.md (FR-015 / SC-006: the real Obsidian renders rows from the definitions — a non-empty tab with both a first and last row present — and the not-signed-in banner follows sign-in state; display() is deleted, so an empty array would render a blank tab that no layer-a assertion can see)', layer: 'b-2' },
  { id: 'DSD-7', source: 'specs/main/spec.md §15 / specs/077-declarative-settings/spec.md (FR-001: dynamic rows are rebuilt by update() — excluding a folder adds exactly one row and removing it takes the row away; a renderer caching the first array would show a constant count)', layer: 'b-2' },
  { id: 'DSD-8', source: 'specs/main/spec.md §15 / specs/077-declarative-settings/spec.md (FR-003 / SC-004: setControlValue/getControlValue resolve the key path against real storage and survive a plugin reload, dotted keys included — the hazard layer a can only approximate with a fake)', layer: 'b-2' },
  { id: 'DSD-5', source: 'specs/main/spec.md §15 / specs/077-declarative-settings/spec.md (FR-008: disabled/visible predicates reflect isMobile, isIosApp and sign-in state — evaluated for both sides of each, which reading Platform directly would not allow)', layer: 'a' },
  { id: 'DSD-9', source: 'docs/spec.md §15 (ROW_SET_CONTROL_KEYS lists exactly the control keys whose value adds or removes rows: every control key is set to each of its values over the master and plugin-list states, and the keys that change the group and row keys must equal the declaration)', layer: 'a' },
  { id: 'DSD-10', source: 'docs/spec.md §15 (setControlValue saves first and then calls update() once for a key in ROW_SET_CONTROL_KEYS, on desktop and mobile; it never calls update() for any other control key; a failed save propagates and does not call update())', layer: 'a' },
  { id: 'DSD-11', source: 'docs/spec.md §15 / §15.1a (clicking the real Sync config folder toggle shows the category rows, the warning, one row per listed plugin and Choose plugins… directly below it within 1 s, in order and without duplicates, and OFF removes them; with and without focus on the toggle, with 0 and 1 listed plugins, over ten cycles and after a rapid double click; category values and the plugin list are kept; the toggle stays inside the visible area; reopening the settings shows the stored state)', layer: 'b-2' },
  { id: 'DSD-12', source: 'docs/spec.md §15.1a (on the screen just switched ON, Choose plugins… opens the picker, and applying a new plugin through both confirmations adds its row before Choose plugins… on the same screen)', layer: 'b-2' },
  { id: 'DSD-13', source: 'docs/spec.md §15 (a settings search query active while the master is switched is kept, and the results are re-run against the new rows: Choose plugins… appears after ON and disappears after OFF)', layer: 'b-2' },
  { id: 'DSD-14', source: 'docs/spec.md §15 (typing into a text control, flipping another toggle and changing a slider keep the row set; the edited field keeps its focus and its text, and text typed but not yet added in Add excluded folder survives, which a rebuild would discard)', layer: 'b-2' },
  { id: 'DOC-1', source: 'docs/spec.md §19 (every docs/spec.md / docs/plan.md section reference in a comment resolves to a heading)', layer: 'a' },
  { id: 'DOC-2', source: 'docs/spec.md §19 (no comment references a private path or carries a feature-number history marker)', layer: 'a' },
  { id: 'DEP-1', source: 'docs/spec.md §20 (TypeScript 7 provides tsc and checks sources and tests in the build, the typescript name resolves to the 6.0 API package, webdriverio resolves to one version, minAppVersion is 1.13.0, every specifier is a caret range, and tslib, mocha, @types/mocha, semver, @types/semver and @secretlint/secretlint-rule-* are not direct dependencies)', layer: 'a' },
  { id: 'DEP-2', source: 'docs/spec.md §15 / §20 (the app-password SecretComponent stores the chosen secret ID and shows the default ID when none is stored)', layer: 'a' },
  { id: 'DEP-3', source: 'docs/spec.md §15 / §20 (a null selection from SecretComponent is stored as the unset value and resolves to the default secret ID at read time)', layer: 'a' },
  { id: 'DEP-4', source: 'docs/spec.md §20 (a three-way merge whose two sides are identical returns exactly that text for an empty, equal or different base)', layer: 'a' },
  { id: 'DEP-5', source: 'docs/spec.md §20 (Node 26 and the pnpm version agree across package.json, CI, the runner image and the toolchain table)', layer: 'a' },
  { id: 'DEP-6', source: 'docs/spec.md §20 (no version in the lockfile is in the affected range of a closed advisory, and the companion overrides and the domutils patch are in place)', layer: 'a' },
  // RIB: sync ribbon button (issue #19)
  // A ribbon entry point for manual sync on mobile. Unlike the SyncStatusModal DOM clauses, the wiring is
  // extracted into registerSyncRibbon(host) against a minimal SyncRibbonHost, so it IS exercised for real at
  // layer a (a plain fake records the args and counts runSyncNow calls).
  //
  // RIB-3 asserts the route at b-3 with the navigation-bar menu open: ribbon actions are listed in a menu built
  // on tap, so probing the `.side-dock-ribbon` container proves nothing. Obsidian's native interface has no such
  // menu; SEP-5 covers that state.
  { id: 'RIB-1', source: 'specs/main/spec.md §13 / specs/060-mobile-sync-ribbon/spec.md (FR-001/006: onload registers exactly one sync ribbon icon; icon refresh-cw, label "Sync with Nextcloud")', layer: 'a' },
  { id: 'RIB-2', source: 'specs/main/spec.md §13 / specs/060-mobile-sync-ribbon/spec.md (FR-002: ribbon callback invokes the same runSyncNow() as the "Sync now" command — shared entry point, no separate path)', layer: 'a' },
  { id: 'RIB-3', source: 'specs/main/spec.md §13 / specs/060-mobile-sync-ribbon/spec.md (FR-004: on mobile the ribbon BAR is not rendered — .side-dock-ribbon is display:none — but Obsidian republishes every registered ribbon action in the navigation bar\'s "Open menu", so "Sync with Nextcloud" is reachable there in two taps while Obsidian\'s native interface is off; measured on a real Android runtime with the menu open)', layer: 'b-3' },
  // SEP: two-tap mirror and the Sync Status dialog
  // Mobile has no status bar (addStatusBarItem is "Not available on mobile"), so "Mirror from remote" gets its
  // own ribbon action: a phone without Obsidian's native interface reaches it through the navigation bar's
  // "Open menu" (see RIB-3) in two taps, and desktop in one click. It has its own icon because routing through the Sync
  // Status dialog would cost a third tap.
  //
  // The commands are the second route (a mobile-toolbar pin, or a hotkey) and carry the dialog. Both wirings
  // sit behind a minimal StatusEntryPointHost, so both ARE exercised for real at layer a.
  { id: 'SEP-1', source: 'specs/main/spec.md §13 / specs/076-mobile-sync-entry-points/spec.md (FR-001/002: exactly two commands registered — open-sync-status and mirror-from-remote — each carrying Command.icon so a mobile-toolbar pin has something to draw; the status command opens the dialog)', layer: 'a' },
  { id: 'SEP-2', source: 'specs/main/spec.md §13 / specs/076-mobile-sync-entry-points/spec.md (FR-003: both the mirror ribbon and the mirror command route through runRemoteMirror(), keeping the plan -> confirm -> apply dialog and the mirrorInProgress guard; neither calls applyRemoteMirror directly)', layer: 'a' },
  { id: 'SEP-3', source: 'specs/main/spec.md §13 / specs/076-mobile-sync-entry-points/spec.md (FR-004: onload registers exactly one mirror ribbon icon — icon cloud-download, label "Mirror from remote" — alongside feature 060\'s sync icon)', layer: 'a' },
  { id: 'SEP-4', source: 'specs/main/spec.md §13 / specs/076-mobile-sync-entry-points/spec.md (FR-005: on a real Android runtime, opening the navigation bar\'s "Open menu" lists both "Sync with Nextcloud" and "Mirror from remote", so each action is two taps while Obsidian\'s native interface is off; the commands are registered as the pin/hotkey route)', layer: 'b-3' },
  { id: 'SEP-5', source: 'docs/spec.md §13 (with Obsidian\'s native interface on, which lists no ribbon action, "Sync now" and "Mirror from remote" run from the command palette opened by pulling a note down, and with one tap from the navigation bar once pinned there)', layer: 'b-3' },
  // URE: one URL-encoding path for every platform (issue #25)
  // encodeRemoteUrl percent-encodes every path segment and keeps `/` as the separator on every platform (the
  // scheme webdav-client's encodePath uses). A raw space is NOT re-encoded by the iOS request layer (issue
  // #25), so a platform branch would 404 every such path. See remotePath.ts for why a CJK regression points
  // at a reverse proxy rather than at this function. No iOS device automation exists in this repo, so
  // on-device confirmation stays a release gate; these clauses cover what IS mechanically provable.
  { id: 'URE-1', source: 'specs/065-unify-url-encoding/contracts/remote-url-encoding.md (C-1: encodeRemoteUrl percent-encodes every segment — space, #, ?, %, &, CJK, emoji — keeps `/` as separator, and takes no platform argument)', layer: 'a' },
  { id: 'URE-2', source: 'specs/065-unify-url-encoding/contracts/remote-url-encoding.md (C-2: every remote-URL call site in both clients uses that one scheme — GET/PUT/DELETE/PROPFIND/REPORT/PATCH/MKCOL/MOVE, including the MOVE Destination header)', layer: 'a' },
  { id: 'URE-3', source: 'specs/065-unify-url-encoding/contracts/remote-url-encoding.md (C-3: encode → hrefToRelative round-trips back to the original vault-relative path)', layer: 'a' },
  { id: 'URE-4', source: 'specs/065-unify-url-encoding/contracts/remote-url-encoding.md (C-4: encodeServerUrl leaves an already-encoded Server URL untouched and encodes a raw one, never producing %25)', layer: 'a' },
  { id: 'URE-5', source: 'specs/065-unify-url-encoding/contracts/remote-url-encoding.md (C-5: NetworkError carries the HTTP method, message keeps the "HTTP <status>" prefix, and every collected sync error is written to the debug log individually without credentials)', layer: 'a' },
  { id: 'SU-1', source: 'docs/spec.md §11.2', layer: 'a' },
  { id: 'SU-2', source: 'docs/spec.md §11.2', layer: 'a' },
  { id: 'SU-3', source: 'docs/spec.md §11.2', layer: 'b-1' },
  { id: 'SU-4', source: 'docs/spec.md §11.2', layer: 'a' },
  { id: 'CTE-1', source: 'docs/spec.md §11.3', layer: 'a' },
  { id: 'CTE-2', source: 'docs/spec.md §11.3', layer: 'a' },
  { id: 'CTE-3', source: 'docs/spec.md §11.3', layer: 'a' },
  { id: 'CTE-4', source: 'docs/spec.md §11.3', layer: 'a' },
  { id: 'CTE-5', source: 'docs/spec.md §11.3', layer: 'a' },
  { id: 'CTE-6', source: 'docs/spec.md §11.3', layer: 'a' },
  { id: 'CTE-7', source: 'docs/spec.md §11.3', layer: 'b-2' },
  { id: 'CTE-8', source: 'docs/spec.md §11.3', layer: 'b-3' },
  { id: 'APW-1', source: 'docs/spec.md §15.2', layer: 'a' },
  { id: 'APW-2', source: 'docs/spec.md §15.2', layer: 'a' },
  { id: 'APW-3', source: 'docs/spec.md §15.2', layer: 'a' },
  { id: 'APW-4', source: 'docs/spec.md §15.2', layer: 'a' },
  { id: 'APW-B1-1', source: 'docs/spec.md §15.2', layer: 'b-1' },
  { id: 'APW-B2-1', source: 'docs/spec.md §15.2', layer: 'b-2' },
  { id: 'APW-B3-1', source: 'docs/spec.md §15.2', layer: 'b-3' },
  { id: 'APW-5', source: 'docs/spec.md §15.2', layer: 'a' },
  // SWC: lint gate resync with the reviewer
  // C1 (lint gate follows the reviewer-equivalent plugin version, `pnpm lint` exits 0) is a whole-gate
  // outcome, not a unit-testable value: the SWC-1/SWC-3 static checks plus a manual `pnpm lint` run cover it.
  // C5 (end-user-visible behaviour unchanged) is a regression meta-clause guaranteed by the existing a-suite
  // staying green.
  { id: 'SWC-1', source: 'specs/062-source-warning-cleanup/contracts/lint-gate-contract.md (C1: eslint-plugin-obsidianmd pinned to reviewer-equivalent ^0.4.1)', layer: 'a' },
  { id: 'SWC-2', source: 'specs/062-source-warning-cleanup/contracts/lint-gate-contract.md (C2: no createEl(\'div\'/\'span\') call sites remain in src/**, prefer-create-el promoted to error)', layer: 'a' },
  { id: 'SWC-3', source: 'specs/062-source-warning-cleanup/contracts/lint-gate-contract.md (C2/C3: eslint.config.mjs pins prefer-create-el=error and prefer-setting-definitions=off with the spec-062 deferral reason)', layer: 'a' },
  { id: 'SWC-4', source: 'specs/096-replace-js-yaml/contracts/yaml-double-contract.md (C5: package.json declares neither js-yaml nor @types/js-yaml as a direct dependency; test doubles use yaml; the transitive js-yaml override stays)', layer: 'a' },
  { id: 'SWC-5', source: 'specs/062-source-warning-cleanup/contracts/lint-gate-contract.md (C5: end-user-visible settings/UI/sync behaviour is unchanged)', layer: 'a', waiver: 'regression meta-clause; guaranteed by the pre-existing settings/UI/sync test corpus staying green under this change, not by a dedicated new test' },

  // Sync classification rows 8/9: a file present on BOTH sides with NO StateDB record (issue #23). Without a
  // base, local-change detection must not be skipped, or the download overwrites local content (silent data
  // loss). Tests drive the REAL processRemoteFile and must never reimplement the classification (a
  // reimplementation in syncEngine.test.ts `classify()` is why the bug went unnoticed).
  { id: 'UBC-1', source: 'specs/063-fix-untracked-overwrite/contracts/sync-classification.md (row 9 / C-1: untracked file on both sides with differing content — local content is never silently replaced)', layer: 'a' },
  { id: 'UBC-2', source: 'specs/063-fix-untracked-overwrite/contracts/sync-classification.md (row 9: an untracked .md on both sides is resolved by merge, so the result carries both sides)', layer: 'a' },
  { id: 'UBC-3', source: 'specs/063-fix-untracked-overwrite/contracts/sync-classification.md (row 8: an untracked file whose server checksum proves both sides match seeds the state with no transfer)', layer: 'a' },
  { id: 'UBC-5', source: 'specs/063-fix-untracked-overwrite/contracts/sync-classification.md (row 9: non-mergeable types settle via the configured strategy; a missing base never switches the strategy)', layer: 'a' },
  { id: 'UBC-6', source: 'specs/063-fix-untracked-overwrite/contracts/sync-classification.md (C-3: the outcome is counted as merged/conflicted, not as a plain download)', layer: 'a' },
  { id: 'UBC-7', source: 'specs/063-fix-untracked-overwrite/contracts/sync-classification.md (C-4: a failed push during resolution keeps the local body, stays conflicted, and converges on the next sync — completes the G1-1 fix, whose flag alone was dropped by the converged arm)', layer: 'a' },
  { id: 'UBC-4', source: 'specs/063-fix-untracked-overwrite/contracts/sync-classification.md (row 7: no record AND no local file is still a plain download — regression guard)', layer: 'a' },
  { id: 'UBC-8', source: 'specs/063-fix-untracked-overwrite/contracts/sync-classification.md (C-2: rows 1-6 — tracked files keep their existing classification: remote-only download, local-only upload, converged no-op, local deletion propagated)', layer: 'a' },
  { id: 'UBC-9', source: 'specs/063-fix-untracked-overwrite/contracts/sync-classification.md (row 9 end-to-end against a live server: same path created independently on two devices keeps both bodies)', layer: 'b-1' },

  // The watch-mode single-file path ("Sync on file change", ON by default on desktop; issue #23) must be
  // classified like a full sync (PROPFIND, base comparison, If-Match); a blind upload overwrites another
  // device's edit with no conflict, merge or notice. Tests drive the REAL syncSingleFile/deleteSingleFile
  // and must not reimplement the classification.
  // WOV: overlapping watch cycles on one path (issue #42)
  // Typing corrupts the open note: syncSingleFile runs stat -> PROPFIND -> classify -> upload -> record base
  // with no per-path exclusion (inFlight is a status-bar counter), so a second cycle can PROPFIND between
  // the first cycle's upload landing and its baseline being written. It reads its predecessor's own write as
  // "the remote changed"; the user is still typing, so both changed, and conflict resolution writes the
  // merged body over the file being edited.
  //
  // Refuted theory: "the server returns no checksums, so the recorded remoteId can never match". The same
  // official Docker image returns oc:checksums from PROPFIND regardless of the capability, so capability
  // absence is not output absence, and the implied fix would break every user of that image.
  { id: 'WOV-2', source: 'specs/main/spec.md §5.7 / specs/078-watch-typing-corruption/spec.md (a REMOTE -> LOCAL write — download or conflict resolution — is deferred while the path is being edited and re-queued; uploads are not deferred, since they only read the file)', layer: 'a' },
  { id: 'WOV-1', source: 'specs/main/spec.md §5.7 / specs/078-watch-typing-corruption/spec.md (watch cycles on one path are serialized: a second cycle neither reads the first cycle\'s own upload as a remote change nor PROPFINDs before the first has recorded its baseline)', layer: 'a' },
  { id: 'RSY-4', source: 'specs/079-mobile-foreground-sync/spec.md (verified on a real Android device: the platform delivers the foreground signal to the plugin\'s own subscription, a return after the cooldown runs a sync, and a return inside it does not)', layer: 'b-3', waiver: 'Verified in the b-3 layer against a real Obsidian on a real Android runtime (bash tests/docker/run.sh b3); cannot run in the default CI suite, which has no device.' },
  { id: 'RMO-1', source: 'specs/main/spec.md §5.8 / specs/082-respect-manual-only/spec.md (a foreground resume does not sync when startupSyncDelaySeconds is 0 — startup sync and resume sync are the same question asked at two moments, so declining the first declines the second — read fresh on every resume so a mid-session change takes effect on the very next one; the trigger is otherwise unaffected)', layer: 'a' },
  // EAD / VRR: absence deletion on an empty listing, and re-seeding a missing vault folder (issue #50)
  { id: 'EAD-1', source: 'specs/main/spec.md §8 / specs/083-empty-listing-absence-delete/spec.md (a tracked, locally-unchanged file missing from an EMPTY full-scan listing is trashed locally once a Depth 0 PROPFIND confirms the 404, and drops out of State — the listing\'s size is not part of the safety decision)', layer: 'a' },
  { id: 'EAD-2', source: 'specs/main/spec.md §8a.5 / specs/083-empty-listing-absence-delete/spec.md (applying the deletion is what makes the next sync converge: the file leaves State, so a root-ETag short-circuit cannot rebuild it as "still on the server")', layer: 'a' },
  { id: 'EAD-3', source: 'specs/083-empty-listing-absence-delete/spec.md (an empty listing the server is wrong about changes nothing: a candidate whose re-check answers "present" — or cannot answer at all — is kept and stays tracked, with the reason logged)', layer: 'a' },
  { id: 'EAD-4', source: 'specs/main/spec.md §8 / specs/083-empty-listing-absence-delete/spec.md (the mass-delete breaker still fires first on an empty listing — no re-check probe is spent when it trips — and a locally-edited file is never a deletion candidate)', layer: 'a' },
  { id: 'VRR-1', source: 'specs/083-empty-listing-absence-delete/contracts/vault-root.md C-3 (a missing vault folder proven absent by MKCOL 201 is re-created and re-seeded from local — every file uploaded, every folder including empty ones created, nothing trashed — and the sync after it is a no-op)', layer: 'a' },
  { id: 'VRR-2', source: 'specs/083-empty-listing-absence-delete/contracts/vault-root.md C-2/C-3 (MKCOL 405 disproves the 404 listing: tracking is not reset, nothing is uploaded or deleted, and the session records an error so the next sync re-scans for real)', layer: 'a' },
  { id: 'VRR-3', source: 'specs/083-empty-listing-absence-delete/contracts/vault-root.md C-2 (a MKCOL that fails outright is treated like 405 — no proof, so no destructive action)', layer: 'a' },
  { id: 'VRR-4', source: 'specs/main/spec.md §5.2 / specs/083-empty-listing-absence-delete/spec.md (with nothing tracked yet a missing vault folder is simply an empty remote: the first-run path uploads as it always has and never asks for the re-seed proof)', layer: 'a' },
  { id: 'VRR-5', source: 'specs/083-empty-listing-absence-delete/spec.md (a 207 listing with no children is NOT a missing folder: the re-seed path is not entered)', layer: 'a' },
  { id: 'VRR-6', source: 'specs/083-empty-listing-absence-delete/spec.md (Mirror from remote inherits the distinction through its existing listing guard: a missing vault folder yields an unusable plan with zero deletions, never a plan to erase the local vault)', layer: 'a' },
  { id: 'ULG-1', source: 'specs/087-unreadable-listing-guard/spec.md FR-001 (an empty listing body is not a listing at all — it is thrown, not returned as [])', layer: 'a' },
  { id: 'ULG-2', source: 'specs/087-unreadable-listing-guard/spec.md FR-001/FR-002 (a throwing DOMParser — xmldom in the test layers — is normalized to the same typed error a browser\'s non-throwing parsererror produces)', layer: 'a' },
  { id: 'ULG-3', source: 'specs/087-unreadable-listing-guard/spec.md FR-002/FR-010 (a Blink/WebKit-shaped <parsererror> document, root or nested, is rejected, and its message stays short enough for one log line)', layer: 'a' },
  { id: 'ULG-4', source: 'specs/087-unreadable-listing-guard/spec.md FR-001 (well-formed XML with the wrong root — HTML, an unrelated element, a non-DAV namespace, or no root element at all — is rejected)', layer: 'a' },
  { id: 'ULG-5', source: 'specs/087-unreadable-listing-guard/spec.md FR-004 (a genuine DAV:multistatus with zero responses still parses to [], unchanged — feature 083 depends on this)', layer: 'a' },
  { id: 'ULG-6', source: 'specs/087-unreadable-listing-guard/spec.md FR-001 (every legitimate shape a real server sends — prefix or default namespace, BOM, no XML declaration, extra namespaces, a file merely NAMED parsererror — still parses)', layer: 'a' },
  { id: 'ULG-7', source: 'specs/087-unreadable-listing-guard/spec.md FR-005 (getFiles throws RemoteListingUnreadableError, both clients, for every unreadable body; a genuinely empty or non-empty listing is unaffected)', layer: 'a' },
  { id: 'ULG-8', source: 'specs/087-unreadable-listing-guard/spec.md FR-005 (getDirectories throws RemoteListingUnreadableError instead of returning [], both clients)', layer: 'a' },
  { id: 'ULG-9', source: 'specs/087-unreadable-listing-guard/spec.md FR-005 (statFile throws RemoteListingUnreadableError instead of returning null, both clients)', layer: 'a' },
  { id: 'ULG-10', source: 'specs/087-unreadable-listing-guard/spec.md FR-005 (getChanges throws RemoteListingUnreadableError instead of an empty change set, which would otherwise read as "nothing changed")', layer: 'a' },
  { id: 'ULG-11', source: 'specs/087-unreadable-listing-guard/spec.md FR-006 (getRootEtag still resolves to null and isRemoteDirEmpty still resolves to false on an unreadable body — unchanged, now routed through the validated reader)', layer: 'a' },
  { id: 'ULG-12', source: 'specs/087-unreadable-listing-guard/spec.md FR-010 (the diagnostic message is one line: call, path, status, byte count, reason, and a fragment bounded at 256 characters — never the body verbatim)', layer: 'a' },
  { id: 'ULG-13', source: 'specs/087-unreadable-listing-guard/spec.md FR-008/US1 (an unreadable getFiles listing deletes nothing and leaves StateDB untouched, above and below the mass-delete breaker threshold)', layer: 'a' },
  { id: 'ULG-14', source: 'specs/087-unreadable-listing-guard/spec.md FR-008/US1 (self-healing: the sync after a failed one, given a readable listing, converges with no extra deletions, and a failed session does not arm the root-ETag short-circuit)', layer: 'a' },
  { id: 'ULG-15', source: 'specs/087-unreadable-listing-guard/spec.md FR-008/US2 (an unreadable getDirectories listing skips directory reconciliation only — no folder trashed or deleted, dir tracking untouched, logged)', layer: 'a' },
  { id: 'ULG-16', source: 'specs/087-unreadable-listing-guard/spec.md FR-009/US2 (an unreadable statFile probe keeps a file\'s tracking instead of deleting or forgetting it)', layer: 'a' },
  { id: 'ULG-17', source: 'specs/087-unreadable-listing-guard/spec.md FR-008 (an unreadable listing on the very first sync uploads nothing and leaves State empty, rather than treating local files as new)', layer: 'a' },
  { id: 'ULG-18', source: 'specs/087-unreadable-listing-guard/spec.md FR-005 (StandardWebDAVClient\'s recursive walk aborts the whole getFiles call on an unreadable subfolder body, never yielding a partial listing)', layer: 'a' },
  { id: 'VRR-7', source: 'specs/083-empty-listing-absence-delete/contracts/vault-root.md C-1/C-2 (both clients agree: root 404 throws RemoteRootMissingError while a subpath 404 stays an empty listing; createVaultRoot creates ancestors best-effort and reports 201/405 for the vault folder itself)', layer: 'a' },
  { id: 'EAD-B1-1', source: 'specs/083-empty-listing-absence-delete/spec.md (live, two devices: deleting the LAST tracked file propagates to the other device and stays deleted across a further sync)', layer: 'b-1' },
  { id: 'VRR-B1-1', source: 'specs/083-empty-listing-absence-delete/spec.md (live: a vault folder deleted on the server is re-created and the vault re-uploaded from local, with the local vault untouched)', layer: 'b-1' },
  { id: 'DTV-1', source: 'specs/main/spec.md §7 / specs/081-verify-before-trash-dir/spec.md (a tracked local folder absent from the remote listing is NOT trashed until a PROPFIND Depth 0 confirms the server no longer has it; an existing or unanswerable folder is kept and stays tracked, with the reason logged)', layer: 'a' },
  { id: 'DTV-2', source: 'specs/081-verify-before-trash-dir/spec.md (the guard does not silence genuine remote deletions — a definitive 404 still trashes the folder — and costs one probe per trash candidate, none when the listing agrees with disk)', layer: 'a' },
  { id: 'DTV-3', source: 'specs/main/spec.md §8a.1 / specs/086-guarded-delete-propagation/spec.md (a folder the PLUGIN moves to `.trash` takes its subtree\'s tracking with it — file state, merge base, clean-side snapshot and child dir rows — so the next sync cannot read the contents as a user deletion and push them to the server)', layer: 'a' },
  { id: 'GDP-1', source: 'specs/086-guarded-delete-propagation/spec.md FR-001 (collectSubtreePaths returns the folder itself plus everything below it)', layer: 'a' },
  { id: 'GDP-2', source: 'specs/086-guarded-delete-propagation/spec.md FR-001 (the prefix match requires a separator, so `F2/…`, `F.md` and `FF/…` survive a trash of `F`; an empty folder path sweeps nothing)', layer: 'a' },
  { id: 'GDP-3', source: 'specs/086-guarded-delete-propagation/spec.md FR-001 (every dropped file loses all three stores, never a subset; the count is reported and a second call is a no-op)', layer: 'a' },
  { id: 'GDP-4', source: 'specs/086-guarded-delete-propagation/spec.md FR-001 (DirectoryReconciler.trashLocal forgets the whole subtree, and leaves name-prefix siblings tracked)', layer: 'a' },
  { id: 'GDP-5', source: 'specs/086-guarded-delete-propagation/spec.md FR-003 (a trash that throws drops nothing — G1-2: the next sync retries rather than stranding files that are still on disk)', layer: 'a' },
  { id: 'GDP-6', source: 'specs/086-guarded-delete-propagation/spec.md FR-005 (the subtree is registered as the plugin\'s own vault event BEFORE the trash, so watch mode cannot act on the delete events first)', layer: 'a' },
  { id: 'GDP-7', source: 'specs/086-guarded-delete-propagation/spec.md FR-001 / feature 081 (the remoteExists gate stays shut: a folder the server still has is neither trashed nor forgotten)', layer: 'a' },
  { id: 'GDP-8', source: 'specs/086-guarded-delete-propagation/spec.md FR-001 (engine level: after a trash, no file state, merge base, snapshot or child dir row is left under the folder)', layer: 'a' },
  { id: 'GDP-9', source: 'specs/086-guarded-delete-propagation/spec.md FR-004 (the listing lied and the server still has the contents: the next sync downloads them back and issues no DELETE)', layer: 'a' },
  { id: 'GDP-10', source: 'specs/086-guarded-delete-propagation/spec.md FR-004 (the server really has nothing: the next sync is a no-op with nothing left tracked)', layer: 'a' },
  { id: 'GDP-11', source: 'specs/086-guarded-delete-propagation/spec.md FR-002 (processRemoteDeletion drops the subtree too, for every caller — token diff, absence deletion, Mirror)', layer: 'a' },
  { id: 'GDP-12', source: 'specs/086-guarded-delete-propagation/spec.md FR-003 (engine level: a failed trash keeps every row and records the error)', layer: 'a' },
  { id: 'GDP-13', source: 'specs/086-guarded-delete-propagation/spec.md FR-005 (engine level: the trashed subtree reaches the LocalAdapter ignore list, so watch mode never reads it as a user deletion)', layer: 'a' },
  { id: 'GDP-14', source: 'specs/086-guarded-delete-propagation/spec.md FR-007 (the server is asked before any DELETE decision, exactly once per candidate)', layer: 'a' },
  { id: 'GDP-15', source: 'specs/086-guarded-delete-propagation/spec.md FR-008 (a 404 means nothing to delete: no DELETE, tracking dropped, nothing counted as deleted)', layer: 'a' },
  { id: 'GDP-16', source: 'specs/086-guarded-delete-propagation/spec.md FR-009 (present and byte-identical to base: the deletion is provably the user\'s and propagates)', layer: 'a' },
  { id: 'GDP-17', source: 'specs/086-guarded-delete-propagation/spec.md FR-009 (present but diverged: the remote copy is restored, never deleted — the case the bare DELETE got wrong)', layer: 'a' },
  { id: 'GDP-18', source: 'specs/086-guarded-delete-propagation/spec.md FR-009 (present but unprovable — no checksum: kept, because absence of proof is not proof)', layer: 'a' },
  { id: 'GDP-19', source: 'specs/086-guarded-delete-propagation/spec.md FR-010 (an unanswerable probe, or a DELETE that really fails, keeps the tracking for the next sync)', layer: 'a' },
  { id: 'GDP-20', source: 'specs/086-guarded-delete-propagation/spec.md FR-007 (engine level: statFile precedes any deleteFile for a path missing from the listing)', layer: 'a' },
  { id: 'GDP-21', source: 'specs/086-guarded-delete-propagation/spec.md FR-008 (engine level: 404 ⇒ no DELETE, tracking dropped)', layer: 'a' },
  { id: 'GDP-22', source: 'specs/086-guarded-delete-propagation/spec.md FR-009 (engine level: matching checksum ⇒ DELETE once, tracking dropped)', layer: 'a' },
  { id: 'GDP-23', source: 'specs/086-guarded-delete-propagation/spec.md FR-009 (engine level: differing checksum ⇒ no DELETE, the server copy is downloaded back)', layer: 'a' },
  { id: 'GDP-24', source: 'specs/086-guarded-delete-propagation/spec.md FR-009 (engine level: no usable checksum ⇒ nothing deleted, tracking kept)', layer: 'a' },
  { id: 'GDP-25', source: 'specs/086-guarded-delete-propagation/spec.md FR-010 (engine level: a throwing probe deletes nothing, keeps the tracking, and records one error)', layer: 'a' },
  { id: 'GDP-26', source: 'specs/086-guarded-delete-propagation/spec.md FR-012 / US3 (regression: a genuine local file deletion still reaches the server)', layer: 'a' },
  { id: 'GDP-27', source: 'specs/086-guarded-delete-propagation/spec.md FR-012 / US3 (regression: a genuine local folder deletion still removes the child files and the emptied collection)', layer: 'a' },
  { id: 'GDP-28', source: 'specs/086-guarded-delete-propagation/spec.md FR-012 / US3 (regression: a remote folder deletion applied locally leaves no tracking and the next sync is a no-op)', layer: 'a' },
  { id: 'GDP-29', source: 'specs/086-guarded-delete-propagation/spec.md FR-011 (the added round trip is bounded: at most one statFile per deletion candidate)', layer: 'a' },
  { id: 'GDP-30', source: 'specs/086-guarded-delete-propagation/spec.md FR-016 (live: a folder deleted on the server is trashed locally and leaves nothing that a later sync could push back as a deletion)', layer: 'b-1' },
  { id: 'GDP-31', source: 'specs/086-guarded-delete-propagation/spec.md FR-016 (live: a folder the user deletes locally is still propagated to the server — the proof requirement costs no real deletions)', layer: 'b-1' },
  { id: 'GDP-32', source: 'specs/086-guarded-delete-propagation/spec.md FR-016 (live, two devices: deleting locally a note another device just edited restores it instead of destroying it)', layer: 'b-1' },
  { id: 'PWR-1', source: 'specs/main/spec.md §5.9 / specs/080-plain-webdav-remoteid/spec.md (one definition of a file\'s remote identity — checksum, else etag, else size — used by both the classifier and the post-upload recording, so a plain WebDAV server no longer reads its own uploads back as remote changes)', layer: 'a' },
  { id: 'PWR-2', source: 'specs/080-plain-webdav-remoteid/spec.md (a client that reports checksums keeps recording the local hash and makes no extra request after an upload: the fix costs the Nextcloud path nothing)', layer: 'a' },
  { id: 'PWR-3', source: 'specs/080-plain-webdav-remoteid/spec.md (when the post-upload re-read fails or returns nothing, the previous recording behaviour stands rather than leaving the baseline stranded — recording nothing would provoke a conflict on the next sync)', layer: 'a' },
  { id: 'RSY-1', source: 'specs/main/spec.md §5.8 / specs/079-mobile-foreground-sync/spec.md (returning to the foreground runs one incremental sync through the existing syncManual path, on every platform, with no resume-specific sync of its own)', layer: 'a' },
  { id: 'RSY-2', source: 'specs/079-mobile-foreground-sync/spec.md (a cooldown measured from the shared lastSyncTime suppresses repeated resumes — which also stops the resume trigger firing on top of the startup sync — and boundary/never-synced/clock-skew cases resolve to the safe side)', layer: 'a' },
  { id: 'RSY-3', source: 'specs/079-mobile-foreground-sync/spec.md (a resume with no sync engine is a silent no-op, not an error or a notice; the subscription removes every listener it added when the plugin unloads, and is inert where the DOM does not exist)', layer: 'a' },
  { id: 'WSF-1', source: 'specs/064-watch-single-file-conflict/contracts/watch-single-file-sync.md (C-0: statFile is a Depth:0 PROPFIND — file → RemoteFileInfo, 404/collection → null, other non-207 → NetworkError, never a silent "absent")', layer: 'a' },
  { id: 'WSF-2', source: 'specs/064-watch-single-file-conflict/contracts/watch-single-file-sync.md (C-1 rows 2-5: no local file / unchanged content does not even PROPFIND, absent remote uploads as new, local-only change uploads with the remote etag as precondition)', layer: 'a' },
  { id: 'WSF-3', source: 'specs/064-watch-single-file-conflict/contracts/watch-single-file-sync.md (C-1 rows 6-8: remote-only change downloads, both-sides change resolves as a conflict — .md merges and keeps both edits — and a 412 during the push switches to conflict resolution instead of overwriting)', layer: 'a' },
  { id: 'WSF-4', source: 'specs/064-watch-single-file-conflict/contracts/watch-single-file-sync.md (C-1 rows 9-10: a failed remote fetch leaves the local file untouched and queues a retry; an untracked file present on both sides follows the feature-063 rule)', layer: 'a' },
  { id: 'WSF-5', source: 'specs/064-watch-single-file-conflict/contracts/watch-single-file-sync.md (C-2: watch-mode deletion shares the full sync guard — delete only while the server checksum still matches base, restore the remote copy when it diverged, never delete without proof)', layer: 'a' },
  { id: 'WSF-6', source: 'specs/064-watch-single-file-conflict/contracts/watch-single-file-sync.md (C-4: after a successful upload the state is converged (localHash === remoteId, idType sha256), so the next sync transfers nothing instead of re-downloading what we just uploaded)', layer: 'a' },
  { id: 'WSF-7', source: 'specs/064-watch-single-file-conflict/contracts/watch-single-file-sync.md (C-5: during a full sync a single-file sync performs no I/O and is deferred, then re-evaluated exactly once per path afterwards; a deletion is left to the running scan)', layer: 'a' },
  { id: 'WSF-8', source: 'specs/064-watch-single-file-conflict/contracts/watch-single-file-sync.md (C-6: watch mode notifies only on a resolved conflict or an error — routine upload/download/no-op stay silent)', layer: 'a' },
  { id: 'WSF-9', source: 'specs/064-watch-single-file-conflict/contracts/watch-single-file-sync.md (C-3 end-to-end against a live server: two devices editing different lines keep both edits, and syncSingleFile ends in the same state as syncManual)', layer: 'b-1' },
  { id: 'WSF-10', source: 'specs/064-watch-single-file-conflict/contracts/watch-single-file-sync.md (C-7: a write made by the watch path is marked as our own, so it never triggers another single-file sync — no PUT→event→PUT loop)', layer: 'a' },
  // The Capacitor runtime layer. These four are the ONLY clauses whose layer is 'b-3', and each carries the
  // one sentence the dedup rule demands: why a / b-1 / b-2 cannot reproduce it. Desktop "mobile emulation"
  // (app.emulateMobile) is no substitute: it flips the UI mode while still running on Electron/Chromium/Node.
  { id: 'AND-1', source: 'specs/072-b3-android-e2e-layer/spec.md (US2 / issue #34: browser sign-in completes after the app is backgrounded). Not reproducible elsewhere: the failure IS the OS suspending the webview timers, which desktop Electron never does to an unfocused window.', layer: 'b-3', waiver: 'the END-TO-END half is not yet proven to catch the regression: with the issue #34 fix reverted the scenario still passes, because this emulator image does not suspend the webview timers when the app loses the foreground (verified twice — HOME key, then a real activity pushed in front). The other half (the platform delivers visibilitychange/focus on return) IS verified and passes. Needs a way to force timer suspension, e.g. Doze, before the waiver can be lifted.' },
  { id: 'AND-2', source: 'specs/072-b3-android-e2e-layer/spec.md (US2: an atomic write near NAME_MAX succeeds and leaves no temp file). Not reproducible elsewhere: the 255-byte limit is enforced by the Android filesystem; on desktop the same write simply succeeds.', layer: 'b-3' },
  { id: 'AND-3', source: 'specs/072-b3-android-e2e-layer/spec.md (US2: paths with spaces/non-ASCII and binary bodies survive a round trip byte-for-byte). Not reproducible elsewhere: requestUrl is a different implementation on Capacitor than the Electron net stack b-2 exercises.', layer: 'b-3' },
  { id: 'AND-5', source: 'specs/072-b3-android-e2e-layer/spec.md (US2: "Mirror from remote" plans and applies without timing out). Reported from a real Android device alongside the sign-in timeout. Not reproducible elsewhere: the planning stage lists the whole remote over the mobile HTTP implementation, which only exists on Capacitor.', layer: 'b-3' },
  { id: 'AND-4', source: 'specs/072-b3-android-e2e-layer/spec.md (US1: one sync round trip completes in each direction on the real Android runtime). Not reproducible elsewhere: same reason as AND-3 — the transfer itself runs through the mobile HTTP implementation.', layer: 'b-3' },

  { id: 'MSF-1', source: 'specs/088-mkcol-single-flight/spec.md FR MSF-001 (concurrent requests for the same collection share ONE MKCOL instead of racing each other into Nextcloud\'s 423 Locked)', layer: 'a' },
  { id: 'MSF-2', source: 'specs/088-mkcol-single-flight/spec.md FR MSF-002 (when the shared MKCOL fails, every waiter sees that same failure — none is told the collection is there)', layer: 'a' },
  { id: 'MSF-3', source: 'specs/088-mkcol-single-flight/spec.md FR MSF-003 (a failure is not remembered: the next request issues a fresh MKCOL rather than reusing a dead result)', layer: 'a' },
  { id: 'MSF-4', source: 'specs/088-mkcol-single-flight/spec.md FR MSF-004 (different collections are still created in parallel — one slow or failing path does not hold up an unrelated one)', layer: 'a' },
  { id: 'MSF-5', source: 'specs/088-mkcol-single-flight/spec.md FR MSF-005 (only 201 created and 405 already-exists prove existence; 409/423/401/403/5xx and a throwing request prove nothing and are not cached)', layer: 'a' },
  { id: 'MSF-6', source: 'specs/088-mkcol-single-flight/spec.md FR MSF-001/MSF-005 via contract C-3 (ensureRemoteDir issues exactly one MKCOL per uncreated level, and none for a level already proven — including across concurrent branches of one tree)', layer: 'a' },
  { id: 'MSF-7', source: 'specs/088-mkcol-single-flight/spec.md FR MSF-006/MSF-007 (a level that could not be created is reported instead of returning as success, and creation stops there and never attempts the levels below it)', layer: 'a' },
  { id: 'MSF-8', source: 'specs/088-mkcol-single-flight/spec.md FR MSF-008 via contract C-4 (a level that could not be created is reported ONLY when the retried write also fails; a 403 on MKCOL of a folder that exists still uploads, and a genuine failure names the level and its status instead of a bare HTTP 404 (PUT))', layer: 'a' },
  { id: 'MSF-9', source: 'specs/088-mkcol-single-flight/spec.md plan.md \'caller-by-caller failure handling\' (createDirectory fails when the collection was not created, so watch mode cannot track a folder the server does not have; createVaultRoot keeps its ancestors best-effort so a transient 423 above the vault folder never withholds the 201-vs-405 proof feature 083 depends on)', layer: 'a' },
  { id: 'MSF-10', source: 'specs/088-mkcol-single-flight/spec.md FR MSF-010 (both WebDAV clients follow the identical recovery sequence — the logic lives in one place, not duplicated per client)', layer: 'a' },
  { id: 'MSF-11', source: 'specs/088-mkcol-single-flight/spec.md FR MSF-011 (a PUT/MOVE that reports a missing parent drops the stale positive before re-issuing the MKCOLs, in BOTH clients and for MOVE as well as PUT — the feature 024 fix had only ever reached NextcloudClient.uploadFile)', layer: 'a' },
  { id: 'MSF-12', source: 'specs/088-mkcol-single-flight/spec.md FR MSF-001 at engine level (files under a brand-new nested folder all upload in ONE session, errorCount 0 — the failure observed against a live server)', layer: 'a' },
  { id: 'MSF-13', source: 'specs/088-mkcol-single-flight/spec.md FR MSF-001 at engine level (the shared ancestor is MKCOLed once, so the 423 that used to break the loser of the race never happens)', layer: 'a' },
  { id: 'MSF-14', source: 'specs/088-mkcol-single-flight/spec.md FR MSF-001 at engine level (three levels deep with several branches: every level created once, every file uploaded)', layer: 'a' },
  { id: 'MSF-15', source: 'specs/088-mkcol-single-flight/spec.md FR MSF-004 at engine level (files sharing one parent, which serializeByDir already serialized, keep working — no regression)', layer: 'a' },
  { id: 'MSF-16', source: 'specs/088-mkcol-single-flight/spec.md FR MSF-009 (a parent that genuinely cannot be created fails that one file and lets the session carry on, so the next sync retries it)', layer: 'a' },

  { id: 'WSF-11', source: 'specs/064-watch-single-file-conflict/spec.md (FR-011: watch-path decisions are logged with a `watch:` prefix so the two entry points are distinguishable in the debug log)', layer: 'a', waiver: 'log text is a diagnostic surface, not a behavioural contract: asserting exact strings would freeze wording without protecting any user-visible outcome. Verified by reading the debug log in quickstart.md' },
  // VSN: server-version compatibility banner visibility (issue #54)
  { id: 'VSN-1', source: 'specs/089-fix-server-version-notice/spec.md FR-003 (a server below MIN_NEXTCLOUD_VERSION still shows the "Server compatibility" banner, with the detected version in the text) — GitHub issue #54', layer: 'a' },
  { id: 'VSN-2', source: 'specs/089-fix-server-version-notice/spec.md FR-002 (a server at or above MIN_NEXTCLOUD_VERSION no longer shows the banner — the bug reported in issue #54, where the banner appeared unconditionally regardless of isSupportedNextcloudVersion())', layer: 'a' },
  { id: 'VSN-3', source: 'specs/089-fix-server-version-notice/spec.md FR-001/FR-002 (no server version detected yet -> the "Server compatibility" row is not built at all, preserving the existing outer guard)', layer: 'a' },
  // ICN: identical content is never transferred (docs/spec.md §5.3a).
  { id: 'ICN-1', source: 'docs/spec.md §5.3a (both sides read as changed, server checksum equals the local hash: no upload, no download, no local write, state converged)', layer: 'a' },
  { id: 'ICN-2', source: 'docs/spec.md §5.3a (no server checksum, equal sizes: one GET, bodies compared, no upload and no local write when equal; the baseline records the ETag)', layer: 'a' },
  { id: 'ICN-3', source: 'docs/spec.md §5.3a (remote reads as changed, local unchanged: no GET when the checksum equals the tracked hash; without a checksum the fetched body is compared and an identical one is not written)', layer: 'a' },
  { id: 'ICN-4', source: 'docs/spec.md §5.3a (a file converged this way is unchanged on the next pass)', layer: 'a' },
  { id: 'ICN-5', source: 'docs/spec.md §5.3a (content that differs keeps its previous outcome: merge, whole-side pick, markers, safe-hold; a body fetched for the comparison is reused)', layer: 'a' },
  { id: 'ICN-6', source: 'docs/spec.md §5.3a (not counted: no summary counter moves, no history entry, no conflict encounter)', layer: 'a' },
  { id: 'ICN-7', source: 'docs/spec.md §5.3a (matrix: baseline state x proof x file kind; 1,600 identical notes with a stale baseline produce zero uploads)', layer: 'a' },
  // ETG: edits saved while a transfer is in flight (docs/spec.md §5.3b).
  { id: 'ETG-1', source: 'docs/spec.md §5.3b (an upload records the signature of a stat taken before the read and the hash of the bytes sent)', layer: 'a' },
  { id: 'ETG-2', source: 'docs/spec.md §5.3b (the next watch cycle uploads an edit saved during the PUT, also at save + 2000 ms and + 1999 ms of real time)', layer: 'a' },
  { id: 'ETG-3', source: 'docs/spec.md §5.3b (every convergence record takes its signature from a stat taken before the read)', layer: 'a' },
  { id: 'ETG-4', source: 'docs/spec.md §5.3b (a transfer with no concurrent edit converges with zero transfers on the next sync)', layer: 'a' },
  { id: 'ETG-5', source: 'docs/spec.md §5.3b (a download whose local file changed during the GET is not written: retry queued, signature dropped, hash and remote id kept, no error)', layer: 'a' },
  { id: 'ETG-6', source: 'docs/spec.md §5.3b (an mtime-only change, a change reverted before the write, or no change is written; an identical body converges)', layer: 'a' },
  { id: 'ETG-7', source: 'docs/spec.md §5.3b (an absent expectation does not overwrite a file created during the GET; a file deleted during the GET is not recreated)', layer: 'a' },
  { id: 'ETG-8', source: 'docs/spec.md §5.3b (conflict merge/marker write and prefer-remote are re-checked; a deferral is not a conflict encounter and shows no notice; mirror overwrites without a re-check)', layer: 'a' },
  { id: 'ETG-9', source: 'docs/spec.md §5.3b (a deferral converges on the next sync without losing the edit; an existing stranded record converges within two syncs)', layer: 'a' },
  { id: 'ETG-10', source: 'docs/spec.md §5.3b (after an edit saved during an upload, an ETag-only listing or another device\'s change keeps the local edit)', layer: 'a' },
  // MBP: a markdown merge keeps unchanged parts byte for byte (docs/spec.md §6.2).
  { id: 'MBP-1', source: 'docs/spec.md §6.2 (identical inputs give byte-identical output: with/without frontmatter, blank lines after the fence, no trailing newline, CRLF, a blank line before the closing fence)', layer: 'a' },
  { id: 'MBP-2', source: 'docs/spec.md §6.2 (a body-only change keeps the frontmatter block and the separator bytes)', layer: 'a' },
  { id: 'MBP-3', source: 'docs/spec.md §6.2 (idempotent: merging a merge result with itself returns it unchanged)', layer: 'a' },
  { id: 'MBP-4', source: 'docs/spec.md §6.2 (a frontmatter-only change keeps the separator and the body bytes)', layer: 'a' },
  // FMI: readFrontMatterInfo equals the getFrontMatterInfo of the current Obsidian (docs/spec.md §16).
  { id: 'FMI-1', source: 'docs/spec.md §16 (the real getFrontMatterInfo returns the recorded corpus values)', layer: 'b-2' },
  { id: 'FMI-2', source: 'docs/spec.md §16 (readFrontMatterInfo returns the same recorded corpus values)', layer: 'a' },

  // NQT: automatic syncs stay silent until there is something to report (docs/spec.md §11).
  { id: 'NQT-1', source: 'specs/099-quiet-mobile-sync-toast FR-001/FR-003 (an automatic sync with zero uploads, downloads, errors and conflicts creates no toast at all)', layer: 'a' },
  { id: 'NQT-2', source: 'specs/099-quiet-mobile-sync-toast FR-002/FR-005 (an automatic sync creates the toast when progress is first reported, rewrites it to the Synced result on completion, and it disappears after 4 seconds)', layer: 'a' },
  { id: 'NQT-3', source: 'specs/099-quiet-mobile-sync-toast FR-004 (an automatic sync with an error or conflict shows the result toast for 10 seconds even when nothing was transferred)', layer: 'a' },
  { id: 'NQT-4', source: 'specs/099-quiet-mobile-sync-toast FR-006 (a manual sync keeps the Syncing toast at start and shows Up to date when nothing changed)', layer: 'a' },
  { id: 'NQT-5', source: 'specs/099-quiet-mobile-sync-toast Edge Cases (a result toast already on screen is neither rewritten nor replaced when a silent automatic sync finishes)', layer: 'a' },
  { id: 'NQT-6', source: 'specs/099-quiet-mobile-sync-toast FR-009 (silence never leaks into the next sync: automatic then manual, automatic then automatic; at most one live toast at a time)', layer: 'a' },
  { id: 'NQT-7', source: 'specs/099-quiet-mobile-sync-toast D3 (syncManual() with no argument passes automatic: true to setStatus, syncManual({ manual: true }) passes automatic: false)', layer: 'a' },
  { id: 'NQT-8', source: 'specs/099-quiet-mobile-sync-toast FR-007/D4 (a watch-triggered sync start passes automatic: true to setStatus, so no Syncing toast is created)', layer: 'a' },
  // MT: modification time of written files (docs/spec.md §9.6).
  { id: 'MT-1', source: 'docs/spec.md §9.6 (a written remote body gets the remote lastModified as its local mtime through the write options of atomicWrite/atomicWriteBinary)', layer: 'a' },
  { id: 'MT-2', source: 'docs/spec.md §9.6 (a write to a file open in a leaf passes the same mtime to Vault.modify/modifyBinary)', layer: 'a' },
  { id: 'MT-3', source: 'docs/spec.md §9.6 (without a remote lastModified the write passes no mtime, so the file gets the write time)', layer: 'a' },
  { id: 'MT-4', source: 'docs/spec.md §9.6 (a merge or conflict-marker write takes one merge time for the local write, the upload X-OC-MTime and the state mtime)', layer: 'a' },
  { id: 'MT-5', source: 'docs/spec.md §9.6 (a forced clean-side apply writes the local file with the same apply time it uploads)', layer: 'a' },
  { id: 'MT-6', source: 'docs/spec.md §9.6 (a path that writes no content leaves the local mtime unchanged)', layer: 'a' },
  // CT: creation time of synced files (docs/spec.md §9.7).
  { id: 'CT-1', source: 'docs/spec.md §9.7 (a creation time is valid only above one day (86400 s) and is compared in whole seconds; the aligned value is the oldest valid one)', layer: 'a' },
  { id: 'CT-2', source: 'docs/spec.md §9.7 (a fetched body written locally gets the oldest valid of the server and the pre-write local creation time, on the tmp-write and the open-leaf path; none valid → write time)', layer: 'a' },
  { id: 'CT-3', source: 'docs/spec.md §9.7 (a merge, marker or clean-side write keeps the oldest valid of the pre-write local and the server creation time)', layer: 'a' },
  { id: 'CT-4', source: 'docs/spec.md §9.7 (an upload sends X-OC-CTime with the oldest valid of local and server; an unknown server value sends no header; a new file sends the local value)', layer: 'a' },
  { id: 'CT-5', source: 'docs/spec.md §9.7 (the assembling MOVE of a chunked upload carries X-OC-MTime and X-OC-CTime; a property the response does not mark accepted is set by PROPPATCH)', layer: 'a' },
  { id: 'CT-6', source: 'docs/spec.md §9.7 (identical content with differing creation times is aligned without a transfer: the newer side is set to the older value (local via append with the current mtime, server via PROPPATCH nc:creation_time))', layer: 'a' },
  { id: 'CT-7', source: 'docs/spec.md §9.7 (matching or both-invalid creation times issue no write and no request)', layer: 'a' },
  { id: 'CT-8', source: 'docs/spec.md §9.7 (an ineffective or failing local fix and a rejected server update are recorded per target value and not repeated for that value; a transient server failure is not recorded and forces a real scan next sync)', layer: 'a' },
  { id: 'CT-9', source: 'docs/spec.md §9.7 (creation-time differences never cause hashing, transfer or a conflict, and never change the mtime)', layer: 'a' },
  { id: 'CT-10', source: 'docs/spec.md §9.7 (the platform probe classifies settable / readOnly / untrusted; only settable passes ctime or fixes it, untrusted never reads it)', layer: 'a' },
  { id: 'CT-11', source: 'docs/spec.md §9.7 (a listing rebuilt from State carries no creation time and aligns nothing; the scope fingerprint version forces one real scan after upgrade)', layer: 'a' },
  { id: 'CT-12', source: 'docs/spec.md §9.7 (a file being edited is not fixed locally in that sync; the next sync is a real scan)', layer: 'a' },
  { id: 'CT-13', source: 'docs/spec.md §9.7 (the engine wires one CreationTimeAligner into transfer, conflict and resolution)', layer: 'a' },
  { id: 'CT-14', source: 'docs/spec.md §9.7 (plain WebDAV: no X-OC-CTime, no PROPPATCH, no creation time in listings; the sync is unchanged)', layer: 'b-4' },
  { id: 'CT-15', source: 'docs/spec.md §9.7 (real Nextcloud: PUT X-OC-CTime is stored and returned as nc:creation_time; an overwrite without the header and a MOVE keep it)', layer: 'b-1' },
  { id: 'CT-16', source: 'docs/spec.md §9.7 (real Nextcloud: a chunked upload ends with the local mtime and creation time (seconds) on the server)', layer: 'b-1' },
  { id: 'CT-17', source: 'docs/spec.md §9.7 (real Nextcloud: PROPPATCH nc:creation_time changes only the creation time (not the mtime); the file and root ETag behaviour is recorded)', layer: 'b-1' },
  { id: 'CT-18', source: 'docs/spec.md §9.7 (real Nextcloud, two devices: a file created on one device and downloaded by another ends with the original creation time on both and on the server; differing values converge to the oldest)', layer: 'b-1' },
  { id: 'CT-19', source: 'docs/spec.md §9.7 (real Nextcloud public share: a rejected or absent creation time never fails the sync and is not retried for the same value)', layer: 'b-1' },
  { id: 'CT-20', source: 'docs/spec.md §9.7 (desktop Obsidian (Linux): the probe result is not settable and syncing with the feature fails nothing)', layer: 'b-2' },
  { id: 'CT-21', source: 'docs/spec.md §9.7 (Android: the probe result is recorded, and a download keeps the server creation time when the result is settable; nothing fails otherwise)', layer: 'b-3' },
  { id: 'CPS-1', source: 'docs/spec.md §7 (this plugin\'s own folder never syncs, whatever the list holds)', layer: 'a' },
  { id: 'CPS-2', source: 'docs/spec.md §7 (only manifest.json, main.js, styles.css and data.json directly under a listed plugin folder sync; subfolders, other files and folder paths never do)', layer: 'a' },
  { id: 'CPS-3', source: 'docs/spec.md §15.1 (syncedCommunityPlugins is normalized on load and save)', layer: 'a' },
  { id: 'CPS-4', source: 'docs/spec.md §7 (plugin versions compare as semver; a prerelease is lower than its release; unparsable compares equal)', layer: 'a' },
  { id: 'CPS-5', source: 'docs/spec.md §7 (one bundle direction per plugin per sync, decided from manifest.json, applied to all three code files)', layer: 'a' },
  { id: 'CPS-6', source: 'docs/spec.md §6.2 (plugin files never enter text merge and keep no merge base; data.json follows otherFileStrategy)', layer: 'a' },
  { id: 'CPS-7', source: 'docs/spec.md §7 (watch mode never handles paths under the plugins folder)', layer: 'a' },
  { id: 'CPS-8', source: 'docs/spec.md §7 (a listed plugin is ignored for the sync when desktop-only on mobile, over the size limit, needing a newer Obsidian (missing minor/patch parts count as 0), unreadable on mobile, or its remote or local manifest cannot be fetched or read)', layer: 'a' },
  { id: 'CPS-9', source: 'docs/spec.md §7 (restart is requested for enabled plugins whose code was written; unknown community-plugins.json counts all as enabled; a manual resolution outside a sync also requests it)', layer: 'a' },
  { id: 'CPS-10', source: 'docs/spec.md §15.1a (the plugin rows and the two destructive confirmations when adding)', layer: 'a' },
  { id: 'CPS-11', source: 'docs/spec.md §15.1a (candidates are the union of local and remote plugin folders minus this plugin; desktop-only is not selectable on mobile)', layer: 'a' },
  { id: 'CPS-12', source: 'docs/spec.md §7 (two devices exchange listed plugin bundles, converge by version, keep unlisted plugins device-local, propagate uninstall, and never delete server files after unlisting)', layer: 'b-1' },
  { id: 'CPS-13', source: 'docs/spec.md §7 (while a plugin awaits restart, and in the sync that delivers its code, its data.json is neither uploaded, downloaded nor deleted, and converges after restart)', layer: 'b-1' },
  { id: 'CPS-14', source: 'docs/spec.md §7 (a bundle left half-written by a failed transfer converges on the next sync; manifest.json is written last)', layer: 'a' },
  { id: 'CPS-15', source: 'docs/spec.md §7 (platform contract: Obsidian calls onExternalSettingsChange when data.json is replaced the way this plugin writes with mtime set to the write time, and not when the mtime is in the past)', layer: 'b-2' },
  { id: 'CPS-16', source: 'docs/spec.md §8a.5 (a changed sync-scope fingerprint, an ignored listed plugin, or a listed plugin awaiting restart disables the root-ETag short-circuit)', layer: 'a' },
  { id: 'CPS-17', source: 'docs/spec.md §7 (a list change during a sync takes effect from the next sync)', layer: 'a' },
  { id: 'CPS-18', source: 'docs/spec.md §7 (Mirror from remote writes listed plugin files, requests restart and skips data.json of plugins awaiting restart)', layer: 'a' },
  { id: 'CPS-19', source: 'docs/spec.md §9.6 (a plugin data.json is written with the write time as its mtime; the next sync does not upload it)', layer: 'a' },
  { id: 'CPS-20', source: 'docs/spec.md §15.1a (the plugin picker opens from settings and lists installed plugins)', layer: 'b-2' },
  { id: 'CPS-21', source: 'docs/spec.md §15.1a (candidates from a real server: remote-only plugin folders are listed with their manifest name and version)', layer: 'b-1' },
  { id: 'OSN-1', source: 'docs/spec.md §9.4a (an over-the-limit skip shows no per-file notice on any sync path: upload, download, conflict, first sync, delete-vs-edit restore, mirror)', layer: 'a' },
  { id: 'OSN-2', source: 'docs/spec.md §9.4a (a manual sync with at least one skip shows exactly one count notice after setSyncComplete; none with zero skips)', layer: 'a' },
  { id: 'OSN-3', source: 'docs/spec.md §9.4a (count notice text: count, current limit, re-sync hint, no paths, singular and plural, the limit-0 variant; 8000 ms)', layer: 'a' },
  { id: 'OSN-4', source: 'docs/spec.md §9.4a (the count is the number of distinct paths, combining upload, download and conflict skips)', layer: 'a' },
  { id: 'OSN-5', source: 'docs/spec.md §9.4a (the count starts from zero on every sync and is never carried over)', layer: 'a' },
  { id: 'OSN-6', source: 'docs/spec.md §9.4a (automatic syncs: startup, interval, foreground resume and watch show no size-limit notice)', layer: 'a' },
  { id: 'OSN-7', source: 'docs/spec.md §9.4a (one log line per skipped path; the number of size-limit: skipped lines equals the count)', layer: 'a' },
  { id: 'OSN-8', source: 'docs/spec.md §9.4a (a manual sync that fails after skips shows the count notice after "Sync failed")', layer: 'a' },
  { id: 'OSN-10', source: 'docs/spec.md §9.4a (a manual sync that did not start, already running or Wi-Fi only, shows no count notice)', layer: 'a' },
  { id: 'OSN-11', source: 'docs/spec.md §9.4a (Mirror from remote: one notice after it finishes, none when the plan aborts, one when applying throws)', layer: 'a' },
  { id: 'OSN-14', source: 'docs/spec.md §9.4a (skips are not news for the quiet rule: setSyncComplete arguments and status toast texts are unchanged)', layer: 'a' },
  { id: 'OSN-15', source: 'docs/spec.md §9.4a (Compare, manual pull and force resolution keep their single notice or error and are not counted)', layer: 'a' },
  { id: 'OSN-9', source: 'docs/spec.md §9.4a (a watch single-file sync deferred by or running alongside a manual sync is not in its count and shows no notice)', layer: 'a' },
  { id: 'OSN-13', source: 'docs/spec.md §9.4a (the community-plugin size notice shows on manual syncs only, is logged on automatic syncs, is not in the file count and coexists with the count notice)', layer: 'a' },
  { id: 'OSN-12', source: 'docs/spec.md §9.4a (raising the limit and syncing again on the same engine imports skipped files in both directions; the notice disappears or counts the rest)', layer: 'a' },
  { id: 'RQC-1', source: 'docs/spec.md §9.4b (maxRequestSizeMB defaults to 0 on desktop and 20 on mobile; the mobile value is applied when data.json has no such key, existing mobile users included; a saved value, 0 included, is never changed)', layer: 'a' },
  { id: 'RQC-2', source: 'docs/spec.md §15.1.1 (the "Maximum request size (MB)" slider follows "Maximum file size (MB)" with 0..2048 step 16, a typed value is clamped and rounded, the description is shown, and the row is found by its aliases)', layer: 'a' },
  { id: 'RQC-3', source: 'docs/spec.md §9.4b (the ceiling uses the declared size; exactly the ceiling is not over, one byte more is; 0 or less is unlimited; a file over maxFileSizeMB is a §9.4 skip and never reaches the ceiling; the value is read at every decision)', layer: 'a' },
  { id: 'RQC-5', source: 'docs/spec.md §9.4b (the support probe asks bytes=0-1 of at most three files between 2 bytes and the ceiling, smallest first, re-stated before the request; its verdict follows the probe table and is kept per client until the next full sync starts; no candidate leaves it unknown and unremembered; no ranged request is sent before a verdict)', layer: 'a' },
  { id: 'RQC-6', source: 'docs/spec.md §9.4b (a file over the ceiling is fetched in blocks of min(1 MiB, ceiling) with Range, If-Match on the strong ETag and Accept-Encoding: identity, appended to a temporary file named by §9.3, and moved to the final path only after all blocks arrived; a temporary file left by an interrupted transfer is never synced and is overwritten by the first block of the next transfer)', layer: 'a' },
  { id: 'RQC-7', source: 'docs/spec.md §9.4b (the SHA-256 of the received body is computed block by block and equals the one-shot hash for any split, empty and single-byte bodies included; the written file is not read back to hash it)', layer: 'a' },
  { id: 'RQC-8', source: 'docs/spec.md §9.4b (the total received must equal the declared size, and the server SHA-256 checksum when present; a short block or a mismatch writes nothing, removes the temporary file, is recorded as an error and retried, and does not change the client verdict)', layer: 'a' },
  { id: 'RQC-9', source: 'docs/spec.md §9.4b (a remote change during the transfer, 412 with a new or missing ETag, 404, 416 or a Content-Range total that differs from the declared size, stops it, removes the temporary file, is not an error, is retried and converges on the next sync)', layer: 'a' },
  { id: 'RQC-10', source: 'docs/spec.md §9.4b (a server that ignores ranges, re-encodes the body, answers a wrong Content-Range or fails If-Match on an unchanged ETag, and a file without a strong ETag, is skipped: no whole-body request, local and state unchanged, not an error, not retried; the next sync probes again, so once the server answers ranges or the ceiling is 0 the file is transferred and converges)', layer: 'a' },
  { id: 'RQC-12', source: 'docs/spec.md §9.4b (automatic syncs show no ceiling notice; each skipped path is logged once as request-limit: skipped and the sync ends with request-limit: session total; skips are not news for the quiet rule)', layer: 'a' },
  { id: 'RQC-13', source: 'docs/spec.md §9.5 (a ranged write replaces the file by temp, remove and rename even while it is open in a leaf; files at or under the ceiling keep the in-place update)', layer: 'a' },
  { id: 'RQC-16', source: 'docs/spec.md §9.4b (no merge base is kept for a body over the ceiling: recording one drops any existing base, and a ranged write drops it)', layer: 'a' },
  { id: 'CGD-6', source: 'docs/spec.md §9.4c (quarantined paths get one notice after a manual sync, after the size-limit and ceiling notices, with the singular or plural text; automatic syncs only log crash-guard lines; not an error and not news)', layer: 'a' },
  { id: 'RQC-4', source: 'docs/spec.md §9.4b (with the ceiling 0, and for files at or under it, the requests are those of the previous version: no probe, no Range header, no ranged write)', layer: 'a' },
  { id: 'RQC-14', source: 'docs/spec.md §9.4b (before the ranged result replaces the file, the local file is checked again as in §5.3b: a local edit defers the write and keeps the edit; identical content by SHA-256 writes nothing and converges the state)', layer: 'a' },
  { id: 'RQC-15', source: 'docs/spec.md §9.4b (a ranged write keeps the remote mtime and creation time, passes the size check, is not seen as a local edit, records the streamed SHA-256, history and the download count like a single GET)', layer: 'a' },
  { id: 'RQC-21', source: 'docs/spec.md §9.4b (Mirror from remote and the delete-vs-edit restore write files over the ceiling in ranges; their skips are in the mirror and sync notices)', layer: 'a' },
  { id: 'RQC-23', source: 'docs/spec.md §9.4b (the byte budget counts a file over the ceiling as one block only in the new-file download batch; other batches count the file size)', layer: 'a' },
  { id: 'RQC-11', source: 'docs/spec.md §9.4b (ceiling skips are counted per sync by distinct path, uploads and downloads together and apart from the size-limit count; a manual sync with at least one shows one notice after the result, after the size-limit notice, with the singular or plural text for 8 s)', layer: 'a' },
  { id: 'CGD-1', source: 'docs/spec.md §9.4c (the marker is persisted before a file over the ceiling is processed in any sync and cleared after it ends, success, failure or skip; with the ceiling 0, for files at or under it, and in single-file operations and Mirror from remote, nothing is written)', layer: 'a' },
  { id: 'CGD-2', source: 'docs/spec.md §9.4c (the file is crash-guard-<device>.json in the plugin folder, never synced; the version joins the remote ETag and the local size and mtime; the direction is down, up or both)', layer: 'a' },
  { id: 'CGD-3', source: 'docs/spec.md §9.4c (files over the ceiling are processed one at a time; files at or under it still run in parallel; a nested guard on the same path passes through)', layer: 'a' },
  { id: 'CGD-4', source: 'docs/spec.md §9.4c (at plugin load, before the first sync, a leftover marker adds one crash to the same version or starts a new count of one, and its temporary file is removed)', layer: 'a' },
  { id: 'CGD-5', source: 'docs/spec.md §9.4c (after two crashes of the same path and version it is skipped on every sync at every guarded site, local and state unchanged; one crash is not enough)', layer: 'a' },
  { id: 'CGD-7', source: 'docs/spec.md §9.4c (a changed version is processed and replaces the old count; a run that ends without an exception clears the count of its path; an exception keeps it)', layer: 'a' },
  { id: 'CGD-8', source: 'docs/spec.md §9.4c (Reset vault index clears the crash records, with or without a sync engine)', layer: 'a' },
  { id: 'CGD-9', source: 'docs/spec.md §9.4c (a missing, unreadable or malformed file starts empty and a failed save is only logged; the guard never throws into the sync)', layer: 'a' },
  { id: 'RQC-19', source: 'docs/spec.md §9.4b (Compare of a file over the ceiling fetches no body and shows the preview notice; a manual pull writes it in ranges and throws the unsupported or remote-changed error; these single-file operations are not counted)', layer: 'a' },
  { id: 'RQC-20', source: 'docs/spec.md §9.4b (a version restore stats the restored file and, over the ceiling, writes it in ranges with its SHA-256 as both hashes; under it the restore is unchanged)', layer: 'a' },
  { id: 'RQC-22', source: 'docs/spec.md §9.4b (a community-plugin manifest over the ceiling is not fetched and is treated as unreadable, in the sync and in the plugin picker; it is not counted)', layer: 'a' },
  { id: 'RQC-17', source: 'docs/spec.md §9.4b (a conflict over the ceiling: identical only by the server checksum; markdown and merge-strategy files stay conflicted with the local content and count as a conflict, not as a skip; other strategies decide as usual, a remote win is a ranged write and a local win a ceiling upload)', layer: 'a' },
  { id: 'RQC-18', source: 'docs/spec.md §9.4b (an upload over the ceiling is chunked with chunks of min(10 MiB, ceiling) even under the chunking threshold, never falls back to one PUT after a chunk failure, and without chunked upload it is a ceiling skip; uploads at or under the ceiling are unchanged)', layer: 'a' },
  { id: 'RQC-24', source: 'docs/spec.md §9.4b (against a real Nextcloud: the probe is supported, a file over the ceiling arrives in ranges byte-equal with no whole-body GET, a change during the transfer is detected, and an upload with ceiling 1 is chunked and reassembled)', layer: 'b-1' },
  { id: 'RQC-25', source: 'docs/spec.md §9.4b (against Apache mod_dav: a file with a strong ETag arrives in ranges byte-equal, and an upload over the ceiling is skipped as chunked upload is unavailable)', layer: 'b-4' },
  { id: 'RQC-26', source: 'docs/spec.md §9.4b (on Android with a 256 MiB heap, the mobile defaults and maxFileSizeMB 0: new 28, 60 and 100 MiB files arrive with the remote SHA-256, the app keeps running, and the next sync transfers nothing)', layer: 'b-3' },
  { id: 'LTR-1', source: 'docs/spec.md §8 (the Deleted files setting maps to system, local or none; unknown values read as system)', layer: 'a' },
  { id: 'LTR-2', source: 'docs/spec.md §8 (a path outside the vault index is removed per the Deleted files setting: system trash, vault .trash or permanent delete)', layer: 'a' },
  { id: 'LTR-3', source: 'docs/spec.md §8 (an absent path calls no delete API; unsafe paths are refused; a file is never removed as a folder; indexed entries go through the file manager)', layer: 'a' },
  { id: 'LTR-4', source: 'docs/spec.md §8 (when removal fails or the path remains, the error propagates and callers keep tracking so the next sync retries)', layer: 'a' },
  { id: 'NDP-1', source: 'docs/spec.md §9.3a (a path whose first segment is not dot-prefixed but a later one is, is out of sync scope; root dot paths and config-folder rules are unchanged)', layer: 'a' },
  { id: 'LDE-1', source: 'docs/spec.md §8a.1 (a tracked folder that exists on disk but outside the vault index — a root dot folder or a config-folder subfolder — is never a remote delete candidate)', layer: 'a' },
  { id: 'LDE-2', source: 'docs/spec.md §8a.1 (hundreds of folders outside the vault index, present on both sides, never trip the mass-delete breaker across repeated full syncs)', layer: 'a' },
  { id: 'LDE-4', source: 'docs/spec.md §8a.1 (config-folder boundary: an included theme folder is never a delete candidate; the themes folder itself and a disabled config sync are left alone)', layer: 'a' },
  { id: 'LDE-8', source: 'docs/spec.md §8a.1 (disk queries do not grow for vaults without folders outside the index: no disk check without delete candidates, at most one per candidate)', layer: 'a' },
  { id: 'LDE-12', source: 'docs/spec.md §8a.1 (the disk walk reports folders outside the index, honours exclusions without descending into excluded folders, and leaves the file results unchanged)', layer: 'a' },
  { id: 'LDE-13', source: 'docs/spec.md §8a.1 (the root-ETag short-circuit path judges folders the same way as a full listing)', layer: 'a' },
  { id: 'LDE-14', source: 'docs/spec.md §8a.1 (upgrade from a state tracked before the fix converges: no error on the first sync, emptied dot folders are recreated, two devices end up with both)', layer: 'a' },
  { id: 'LDE-3', source: 'docs/spec.md §8a.1 (below the breaker limit, folders present on disk are not deleted from the server even when empty there)', layer: 'a' },
  { id: 'LDE-5', source: 'docs/spec.md §8a.1 (a delete candidate that exists on disk as a folder or file moves to ensure-tracked and never reaches the breaker count, the held list or the session errors)', layer: 'a' },
  { id: 'LDE-6', source: 'docs/spec.md §8a.1 (a failing disk check is treated as present: nothing is deleted and tracking is kept)', layer: 'a' },
  { id: 'LDE-7', source: 'docs/spec.md §8a.1 (a folder truly absent on disk is deleted from the server as before, and truly absent folders above the limit still trip the breaker)', layer: 'a' },
  { id: 'MDV-11', source: 'docs/spec.md §8 (bulk resolve to local keeps a held delete candidate on the server when the folder is on disk and counts it as resolved)', layer: 'a' },
  { id: 'LDE-9', source: 'docs/spec.md §8a.1 (decision table over path kind, state and index/walk presence: first-run action, number of disk checks, and nothing to do on the second run)', layer: 'a' },
  { id: 'LDE-10', source: 'docs/spec.md §8a.1 (creating a folder locally that already exists on disk succeeds on desktop and mobile and starts tracking)', layer: 'a' },
  { id: 'LDE-11', source: 'docs/spec.md §8a.1 (a tracked folder outside the index that the server confirms gone is removed per the Deleted files setting; on failure tracking is kept and the next sync retries)', layer: 'a' },
  { id: 'LTR-5', source: 'docs/spec.md §8 (a file or folder deleted on the server and outside the vault index is removed per the Deleted files setting, not by a raw adapter remove)', layer: 'a' },
  { id: 'MDV-12', source: 'docs/spec.md §8 (bulk resolve covers the four branches and disk presence; a trashLocal choice for a folder outside the index follows the Deleted files setting and a failure stays listed)', layer: 'a' },
  { id: 'NDP-2', source: 'docs/spec.md §9.3a (tracked nested dot paths are no delete candidates, are not counted by the breaker, and their tracking is dropped when a session starts)', layer: 'a' },
  { id: 'NDP-3', source: 'docs/spec.md §9.3a (a nested dot file tracked by an earlier version is not deleted or moved on the server across full-listing and change-token syncs)', layer: 'a' },
  { id: 'NDP-4', source: 'docs/spec.md §9.3a (nested dot folders and files that exist only on the server are never created or downloaded locally)', layer: 'a' },
  { id: 'LDE-B1-1', source: 'docs/spec.md §8a.1 (against a real Nextcloud with a vault index that omits dot paths, a tree of dot folders on both sides survives repeated syncs and a local-only empty dot folder is created on the server)', layer: 'b-1' },
  { id: 'LDE-B2-1', source: 'docs/spec.md §8a.1 (in real Obsidian a dot folder made through the adapter is not in the vault index, is created on the server by the first sync and survives two more)', layer: 'b-2' },
  { id: 'EXT-1', source: 'docs/spec.md §9.3b (a path is external when, after leading slashes and backslashes are dropped, it starts with lower-case file:; other paths are ordinary vault paths)', layer: 'a' },
  { id: 'EXT-2', source: 'docs/spec.md §9.3b (modify, create, delete and both-sides-external rename events of external files and folders cause no request, notice, record or retry, also while a transfer waits or a full sync runs)', layer: 'a' },
  { id: 'EXT-3', source: 'docs/spec.md §9.3b (a file renamed with one external side is treated as entering or leaving the vault; a folder is left to the next full sync)', layer: 'a' },
  { id: 'EXT-4', source: 'docs/spec.md §9.3b (compare and version history are not offered for an external file, and engine operations taking a user path refuse it before they connect)', layer: 'a' },
  { id: 'EXT-5', source: 'docs/spec.md §9.3b (server entries with an external path are left out of every listing that drives a sync, with both clients)', layer: 'a' },
  { id: 'EXT-6', source: 'docs/spec.md §9.3b (the sync scope, every local disk access and every server request refuse an external path; the existence check answers present without touching the disk)', layer: 'a' },
  { id: 'EXT-7', source: 'docs/spec.md §9.3b (records an earlier version left for an external path are dropped without any server call, whether or not a server copy exists, including the crash guard; a second session does nothing more)', layer: 'a' },
  { id: 'LTR-6', source: 'docs/spec.md §8 (a false result from trashFile fails the deletion of a file or folder and keeps tracking for the next sync; true and undefined count as success)', layer: 'a' },
  { id: 'EXT-B1-1', source: 'docs/spec.md §9.3b (an external entry placed on a real Nextcloud with raw WebDAV is unchanged on both sides after two syncs and a mirror)', layer: 'b-1' },
  { id: 'EXT-B2-1', source: 'docs/spec.md §9.3b (in real Obsidian, opening, editing and deleting an external file puts nothing on the server)', layer: 'b-2' },
  { id: 'EXT-B2-2', source: 'docs/spec.md §9.3b (in real Obsidian, a server entry and a local external file with different content at the same real path both stay unchanged)', layer: 'b-2' },
];
