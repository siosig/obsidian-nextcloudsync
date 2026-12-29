# Nextcloud Sync — Implementation design

This document describes the structure of the current implementation: how the sync engine is built and why each part sits where it does. The behavioural source of truth is docs/spec.md; this document is the reference for fixing logic and locating bottlenecks.

Function and method names are the stable anchors. The central file is [`src/sync/SyncEngine.ts`](../src/sync/SyncEngine.ts); the decision order of the phases and the decision conditions are the stable contract.

## §1. Components

```mermaid
flowchart TD
  Host["Plugin host (main.ts)\nmanual / interval / Vault watch triggers"] --> SE

  subgraph Engine["SyncEngine.ts"]
    SE["SyncEngine\norchestration + per-file decision"]
    CR["ConflictResolver\n(pure decide)"]
    CSR["ConfigSyncResolver\n(.obsidian include/exclude)"]
    RT["RenameTracker\n(remote=fileId, local=hash+size)"]
    US["UploadStrategy\nSimple | Chunked"]
    SE --> CR --> ME["MergeEngine\nReconcileText → Diff3"]
    SE --> CSR
    SE --> RT
    SE --> US
  end

  SE --> LA["LocalAdapter\n(Obsidian DataAdapter + Vault cache)"]
  SE --> DB["StateDB\nper-path FileState + fileIdIndex + syncToken"]
  SE --> WF["WebDAVFactory"] --> Client
  US --> Client

  subgraph Client["IWebDAVClient"]
    NC["NextcloudClient\nchecksum / locking / sync-token / chunked"]
    SW["StandardWebDAVClient\nplain WebDAV fallback"]
  end

  Client --> Server[("Nextcloud / WebDAV server")]
```

| Concern | Location |
|---|---|
| Orchestration, per-file decision | `SyncEngine.ts` |
| Server capability detection, PROPFIND/REPORT, PUT/MOVE/LOCK | `network/NextcloudClient.ts`, `network/StandardWebDAVClient.ts` |
| What both clients share: authorization and timeout on every request, read-only retry, folder creation, collection delete, download, range GET, MOVE, existence probe (server-specific behaviour stays in each client) | `network/WebDavClientBase.ts` |
| Untrusted server certificate: failure classification and guidance text, applied at the request boundary | `network/certTrust.ts`, `network/requestWithTimeout.ts` |
| Pure conflict decision (no I/O) | `sync/ConflictResolver.ts` |
| Text / frontmatter merge; the split at the frontmatter fences | `sync/merge/*` (ReconcileText → Diff3); `util/frontMatterInfo.ts` |
| Rename detection | `sync/RenameTracker.ts` |
| `.obsidian` include/exclude (category opt-in) | `sync/ConfigSyncResolver.ts` |
| Upload selection (Simple/Chunked) | `sync/upload/*` |
| Download of a file over the request ceiling: per-connection range-support probe, block-by-block fetch into a staging file with integrity checks, and the final write | `sync/transfer/RangeSupport.ts`, `sync/transfer/RangedDownloader.ts`, `sync/transfer/TransferService.ts` (`writeRemoteRanged`) |
| Range GET request headers and response mapping (used by `getRange` of both `IWebDAVClient` implementations) | `network/rangeRequest.ts` |
| Incremental SHA-256 of a received body | `util/sha256Stream.ts` |
| Crash marker around the processing of a file over the request ceiling | `sync/session/CrashGuard.ts` |
| Local FS + Vault cache enumeration | `data/LocalAdapter.ts` |
| Paths outside the vault (a leading `file:`, docs/spec.md §9.3b): the predicate and its gates, `isSystemExcluded`, `isSafeVaultRelativePath`, `toRemotePath`, `moveFile` of both clients, `ProtectedPathGuard.assertAllowed`, `probeLocalPresence`, `LocalAdapter`, the leftover drop in `CrashGuard` and the engine entries that refuse a user path | `util/externalPath.ts` (pure); `sync/policy/index.ts`, `network/remotePath.ts`, `network/NextcloudClient.ts`, `network/StandardWebDAVClient.ts`, `data/ProtectedPathGuard.ts`, `data/LocalAdapter.ts`, `sync/scan/localPresence.ts`, `sync/session/CrashGuard.ts`, `sync/SyncEngine.ts`, `sync/watch/WatchOperations.ts` |
| Persisted per-file state and sync token | `data/StateDB.ts` |
| Path-keyed JSON file with serialized, debounced, tmp-then-rename saves; base of the merge-base and clean-side stores | `data/JsonRecordStore.ts` (`data/MergeBaseStore.ts`, `data/CleanSideStore.ts`) |
| Tuning constants | `util/limits.ts` |
| Creation time: pure decision, execution (port `CreationTimePort`), platform probe | `util/creationTime.ts`, `sync/ctime/CreationTimeAligner.ts`, `data/creationTimeProbe.ts` |
| Community-plugin paths: the four bundle files, parsing `plugins/<id>/<file>`, the own-folder and state-DB exclusion | `sync/plugins/pluginPaths.ts` (pure) |
| Direction of a plugin bundle (local / remote / hold) and the per-file action for it | `sync/plugins/bundleDirection.ts` (pure) |
| Reading `manifest.json` and `community-plugins.json`; deciding which listed plugins are ignored and why | `sync/plugins/pluginCatalog.ts` |
| Which updated plugins need a restart | `sync/plugins/restart.ts` (pure) |
| Fingerprint of the sync scope (invalidates the root-ETag short-circuit) | `sync/plugins/scopeFingerprint.ts` (pure) |
| Candidate list for the plugin picker (local and remote ids merged) | `sync/plugins/candidates.ts` |
| Per-session coordinator: catalog, directions, restart set, notices | `sync/plugins/PluginSyncCoordinator.ts` |
| Two-step confirmation of the plugin selection | `ui/pluginSelection.ts` (pure) |
| Plugin picker dialog | `ui/CommunityPluginPickerModal.ts` |
| Registration of the Vault `create` / `modify` / `delete` / `rename` watchers | `sync/watch/vaultWatchers.ts` (the host is an interface) |
| Registration of "Show version history" and "Compare with remote" (command and file menu) | `ui/fileEntryPoints.ts` (the host is an interface) |

## §2. Entry points and triggers

The full sync lives in `SyncEngine.ts`. The six watch operations (sync on file change) live in `src/sync/watch/WatchOperations.ts`; the methods of the same names on `SyncEngine` only delegate.

| Trigger | Method | Scope |
|---|---|---|
| Manual button / interval timer / startup / foreground resume | `SyncEngine.syncManual()` → `SyncEngine.runSyncSession()` | Full session |
| Vault `create` / `modify` (file) | `WatchOperations.syncSingleFile(path)` | One file. Fetches the remote with `statFile`, then decides upload / download / conflict resolution with the same `processFile` classifier the full sync uses (a file missing on the remote is uploaded as new) |
| Vault `delete` (file) | `WatchOperations.deleteSingleFile(path)` | One file, remote delete |
| Vault `rename` (file) | `WatchOperations.renameSingleFile(old,new)` | One MOVE (`RenameTracker`) |
| Vault `create` (folder) | `WatchOperations.createSingleFolder(path)` | MKCOL |
| Vault `delete` (folder) | `WatchOperations.deleteSingleFolder(path)` | Remote folder delete |
| Vault `rename` (folder) | `WatchOperations.renameSingleFolder(old,new)` | One MOVE |

- **Balking guard**: if `this.running` is set, `syncManual` returns immediately. There is only ever one full session.
  The running promise is held in `currentRun` so that `abortAndWait()` can join it. Watch operations do not
  run during a full sync; they push the path onto a pending set and re-evaluate it after the full sync ends.
- **Wi-Fi gate**: `SyncEngine.isBlockedByWifiOnly()` (which calls `isCellularBlocked`; it blocks only when
  `navigator.connection.type === 'cellular'`, a fail-open check. iOS has no such API and is never blocked; desktop does not
  expose the type, so the gate is effectively off there) short-circuits the full sync.
  **Each of the six watch operations also makes the same check at entry**; while blocked it leaves a single log line and returns
  with no side effects (`skippedOnCellular`; the change is not pushed onto the retry queue or the pending set). A skipped
  change is picked up by the next full sync's difference detection.
- Each of the six watch operations calls `isSystemExcluded()` first, so excluded targets (the config folder,
  the active log, tmp files) are not synced through the watcher either (the Wi-Fi gate comes right after). For the two rename
  operations the early return applies only when both the old and the new path are excluded.

## §3. Orchestration

```mermaid
flowchart TD
  A["SyncEngine.runSyncSession()"] --> B["SyncEngine.ensureClient()\ncreate client + capabilities + choose UploadStrategy"]
  B --> C{"first sync? (no syncToken AND empty state)"}
  C -- yes --> D["SyncEngine.initialSync()"]
  C -- no  --> E["SyncEngine.incrementalSync()"]
  D --> F["finally: persist StateDB + flush history"]
  E --> F
```

- `ensureClient()` runs once only. It creates the client (Nextcloud, falling back to Standard on failure), reads the
  capabilities, and chooses the upload strategy (**Simple or Chunked only; see §10**).
- First-sync check: an empty sync token **and** an empty StateDB → `initialSync()`; anything else → `incrementalSync()`.
- `finally` always persists state and flushes history. The failure of one file never stops the whole session.
  (Per-device logging is carried by the debug log lines of each `SyncEngine` operation. The structured sync log `SyncLogWriter` has been removed; see §12.)
- **Arming the root-ETag short circuit** (the end of `SyncEngine.incrementalSync`, docs/spec.md §8a.5): the stored root ETag is cleared when the session ended unresolved, that is when any of `summary.conflictedCount`, `summary.errorCount`, a non-empty `retryQueue`, `summary.oversizeSkippedPaths`, `summary.ceilingSkippedPaths` or `summary.quarantinedPaths` is non-zero. The last three are the skips of docs/spec.md §9.4a, §9.4b and §9.4c: State lacks the skipped file or is stale for it while the remote did not change, so a listing rebuilt from State would hide it. A conflict kept because a file is over the request ceiling is counted in `conflictedCount` (§8), so it takes the same path. A sync that quarantined a file with the crash guard (§7.4) is therefore never treated as converged.

## §4. Change-detection strategy

```mermaid
flowchart TD
  S["SyncEngine.incrementalSync()"] --> T{"syncToken present?"}
  T -- yes --> R["client.getChanges(token)\nREPORT (RFC 6578 delta)"]
  R --> R1{"HTTP 410?"}
  R1 -- yes --> FS["full PROPFIND scan\n(isFullScan = true)"]
  R1 -- no  --> D["apply delta:\nmodified[] + deleted[] + newSyncToken"]
  T -- no --> FS
  FS --> P["process all remote files"]
  D --> P
```

- **Incremental (light)**: `getChanges(token)` returns only the changed/deleted paths and the new token. It does not walk the whole tree.
  The token is stored in StateDB.
- **Token expiry (410)** → `SyncTokenExpiredError` → fall back to a **full PROPFIND** (`isFullScan=true`
  enables absence-based remote-delete detection; see §7.5).
- **Plain WebDAV** does not support the sync-collection REPORT → always a full scan (recursive Depth:1).
- Retry queue: items that failed last time are reprocessed at the **start** of the next incremental sync.

## §5. Remote scan

| Path | Method | Notes |
|---|---|---|
| Full (Nextcloud) | `NextcloudClient.getFiles()` | PROPFIND `Depth: infinity`. **A 404 on the root ⇒ `RemoteRootMissingError`** (the vault folder itself is missing, which triggers the re-seed in §7.5; only the first sync reads it as an empty listing); a 404 on a subpath ⇒ empty |
| Full (Standard) | `StandardWebDAVClient.getFiles()` | Recursive `Depth: 1` DFS with a cycle guard. **Only a 404 at the top level is `RemoteRootMissingError`**; a 404 on a subfolder during recursion is an empty subtree |
| Delta | `NextcloudClient.getChanges(token)` | REPORT; 410 ⇒ expired |
| Checksum completion | `RemoteListingSource.resolveRemoteChecksums()` → `NextcloudClient.recalcChecksum()` | Server-side SHA-256 computation (no download), best-effort, with a concurrency cap |

`RemoteFileInfo = { path, fileId, checksum, etag, size, lastModified }`. `fileId` (oc:fileid) drives remote
rename detection, and `checksum` (when present) decides whether a transfer of an identical file can be skipped.

XML parsing yields to the event loop every `PARSE_YIELD_EVERY = 100` entries so that large vaults do not freeze the UI.

## §6. Local scan and hashing

```mermaid
flowchart TD
  L["LocalScanner.scanLocalFiles() / collectLocalStats()"] --> V["LocalAdapter Vault-cache enumeration\n(Vault.getFiles → TFile.stat: mtime/size, no native stat)"]
  L --> C["ConfigSyncResolver.enumerateIncludedPaths()\n(enabled .obsidian categories only)"]
  L --> Dot["LocalScanner.collectDotPaths()\n(dotfiles that Vault.getFiles drops; .obsidian/plugins is never listed)"]
  V --> H{"hash needed?"}
  C --> H
  Dot --> H
  H -- "isLocallyUnchanged() = true" --> Skip["skip hash (reuse baseline)"]
  H -- "false" --> Hash["readBinary → sha256()\n(only here)"]
```

- **Enumeration uses the Vault's in-memory index** (`Vault.getFiles` / `LocalAdapter.listVaultFiles()`) and
  avoids a native `stat` per file (the main reason mobile is fast). Dotfiles that the index drops are
  re-enumerated through the adapter, but `.obsidian/plugins` is never listed.
- **Plugin files are added by `stat`, not by listing.** `ConfigSyncResolver.enumerateIncludedPaths()` asks the plugin gate for
  `includedPluginIds()` and `stat`s the four bundle files (`manifest.json`, `main.js`, `styles.css`, `data.json`) of each id. Files that exist are
  added, and the result still passes through `isIncluded`. `list` is never called under `plugins/`, so a plugin that is not in
  the user's list costs no I/O.
- **Hashing is the heaviest step and is avoided as far as possible.** `isLocallyUnchanged()` skips the hash when the stored **stat signature**
  (`localMtime` + `localSize`) equals the current stat. However, if the mtime is within
  `SIGNATURE_SAFETY_WINDOW_MS = 2000ms` of "now" or of the "last sync" (a filesystem-granularity guard), the file is hashed once and the
  signature is regenerated. A recorded signature can be trusted only because of the invariant in §7.4: it is taken before the read that produced the
  recorded hash, or right after this device's own write.
- In the initial plan, files larger than `MAX_HASH_SIZE = 20MB` are **not** hashed. They go straight to conflict
  resolution (a mobile OOM guard).
- **A ranged download is hashed while it is received, and the written file is never read back.** Apart from the `readBinary → sha256()` path
  above, the body of a ranged download is fed block by block into an incremental SHA-256 (`@noble/hashes`, wrapped in
  `src/util/sha256Stream.ts`), so a large file never has to be held in memory again just to verify it. The Web Crypto API cannot do this:
  `SubtleCrypto.digest` is one-shot and has no incremental update. `@noble/hashes` was chosen because it has no dependencies, is MIT-licensed,
  documents its `create().update().digest()` interface and carries an independent third-party audit; the bundled code adds about 15 kB, and
  hashing ran at about 155 MiB/s in Node (speed on a mobile WebView was not measured). Its 2.x line ships ESM only, which the esbuild bundle
  accepts and which Node loads from the CommonJS output of the test runner (§17.4). Rejected: `@noble/hashes` 1.x (an unmaintained line that no longer receives fixes),
  `hash-wasm` (needs WebAssembly, whose loading is reported to be refused in Obsidian mobile and under a CSP), `js-sha256` (no audit, and it
  writes to the global object on load), `node:crypto` (not available on mobile) and a hand-written SHA-256 (unaudited cryptography).

## §7. Per-file decision (four quadrants)

`SyncEngine.processRemoteFile()` classifies each remote file with two booleans:

- `remoteChanged = !base || base.remoteId !== (remote.checksum ?? remote.etag ?? String(size))`
- `localChanged`  = the local stat exists **and** (`!isLocallyUnchanged` → the hash differs). If the local
  stat is missing ⇒ local deletion → `applyLocalDeletion()`.

```mermaid
flowchart TD
  X["SyncEngine.processRemoteFile()"] --> Q{"local & remote changed?"}
  Q -- "neither" --> U["unchanged → return\n(clear a stale isConflicted; a baseline with a size mismatch is a conflict)"]
  Q -- "local only" --> UP["uploadFile()\n(If-Match 412 ⇒ handleConflict)"]
  Q -- "remote only" --> DL["downloadFile()"]
  Q -- "both" --> CF["handleConflict()"]
```

**Identical content is checked before the four-quadrant decision.** When the local file exists and either side is marked changed,
the engine compares sizes and then the server checksum against the local hash (the local hash is the freshly computed one, or
`base.localHash` when the stat signature matched and the file was not read). If they match, the file is recorded as converged
(`convergedState()` plus the stat signature taken before the hash was read, §7.4) and nothing is transferred, whatever the baseline says. An ETag or a size alone never
proves identity; only the SHA-256 does. The decision table (local file present):

| Baseline present? | Stat signature | Remote changed | Local changed | Checksum and size match | Result |
|---|---|---|---|---|---|
| no | n/a | yes | yes | yes | Record convergence; no transfer |
| no | n/a | yes | yes | no | `handleConflict()` |
| yes | matches (file not read) | yes | no | yes | Record convergence; no read, no transfer |
| yes | matches (file not read) | yes | no | no | `downloadFile()` |
| yes | differs (file read) | yes | yes | yes | Record convergence; no transfer |
| yes | differs (file read) | yes | yes | no | `handleConflict()` |
| yes | differs (file read) | no | yes | yes | Record convergence; no transfer |
| yes | differs (file read) | no | yes | no | `uploadFile()` (unchanged) |
| yes | either | no | no | n/a | Unchanged behaviour (a size mismatch goes to `handleConflict()`, otherwise nothing happens) |

**Plugin code files take a separate route first.** For `plugins/<id>/main.js`, `manifest.json` and `styles.css`, `processRemoteFile()` asks
`PluginSyncCoordinator.fileAction(path, state)` before the quadrant decision, passing whether each side is present, whether the file is
tracked, and whether the content is identical. `data.json` and every other path return `null` and use the quadrants above.

| `action` | Handling |
|---|---|
| `null`, `'normal'` | Fall through to the quadrants above |
| `'skip'` | Do nothing |
| `'download'` | Same call as the remote-only branch (`deferIfBeingEdited` then `downloadFile()`) |
| `'upload'` | Same call as the local-only branch (If-Match `uploadFile()`; 412 goes to `handleConflict()`) |
| `'hold'` | `handleConflict()`, which resolves to `safe-hold` through the plugin rule (§8) |

The same `fileAction` filters the upload candidates of `processLocalModifications()` and the uploads and downloads of the initial plan; the
conflicts of the initial plan stay conflicts and are resolved in `handleConflict()`. The direction itself is decided once per session, per
plugin, by the pure `decideBundleDirection()` from the manifest versions, the change flags and the mtimes; the action table is `planBundleFileAction()`.

### §7.4 Upload, download and delete

The `SyncEngine` methods below delegate to extracted services (see §17); the behaviour is described at the level of the operation.

- **`uploadFile()`** (`TransferService.uploadFile()`) — stat → readBinary → `sha256` of the bytes just read (`sentHash`) → `acquireLock()`
  (when Files Locking is in use) → `uploadStrategy.upload(client, path, data, mtime, {ifMatchEtag, precomputedSha256: sentHash})` →
  `releaseLock()` → `setFile(withPreReadSignature(..., stat))` with `localHash = sentHash` → history `uploaded`. The `localHash` argument
  is the classification-time hash and is only logged when it differs from `sentHash`: the baseline and the `OC-Checksum` header carry the
  hash of the body that was sent (the local-signature invariant below). `FileLockedError` (423) ⇒ retry queue. A `'skipped'` outcome (over the size
  limit) is recorded with `SyncJournal.recordOversizeSkip` and the method returns without a retry (docs/spec.md §9.4a).
- **`downloadFile(client, remote, remoteId, idType, summary, expected)`** (`TransferService.downloadFile()`) — a remote over the size limit
  is recorded the same way and not fetched (docs/spec.md §9.4); otherwise `client.downloadFile()` → a stat of the local file → the local bytes
  are read only when they decide something (the re-check of a `present` expectation, or the identical-body test when the sizes match) →
  `atomicWriteBinary(path, data, remote.lastModified)` → `sha256` → `setFile(withLocalSignature(...))`. **A fetched body that equals the
  local file is not written**: the state is recorded as converged from the stat taken before that read (`withPreReadSignature`), and there is
  no write (the mtime stays, so no vault event fires), no history entry and no download count. **A local file that no longer matches
  `expected` is not written either** (the local-expectation re-check below).
- **Ranged download** (`TransferService.writeRemoteRanged`, docs/spec.md §9.4b) — `downloadFile` calls it right after the size-limit guard when `exceedsRequestCeiling(remote.size, maxRequestSizeMB())`; the ceiling is read through the `maxRequestSizeMB` accessor at every decision and never cached. `RangedDownloader.fetchToStaging` returns `staged` (a `StagingWriter` holding the complete temporary file, plus the streamed SHA-256), `unsupported` (with a reason) or `remote-changed`, and `writeRemoteRanged` returns a `RangedWriteOutcome` (`written`, `identical`, `deferred`, `skipped`, `remote-changed`, `failed`). The body is fetched in blocks of `rangeBlockBytes(ceiling)` with `Range`, `If-Match` on the strong ETag and `Accept-Encoding: identity`; each block is hashed (`createSha256Stream`) and appended to the temporary file through `LocalAdapter.beginStaging`, so one block and the hash state are the only body bytes in memory, and the written file is never read back. The outcomes:

  | Fetch result | Handling |
  |---|---|
  | `unsupported` | `SyncJournal.recordCeilingSkip`; not retried, local file and state unchanged |
  | `remote-changed` | Logged, `queueRetry`; not an error |
  | `RangedIntegrityError` (`length` or `checksum`) | `recordError` and `queueRetry`; not marked conflicted, state unchanged. Any other exception (a `NetworkError`) propagates to the engine's retry path |
  | `staged`, local file identical by SHA-256 | Staging discarded, state converged from the stat taken before the read (`withPreReadSignature`), no write |
  | `staged`, local file changed meanwhile | Staging discarded, `deferChangedDuringTransfer` (the re-check below, with the streamed hash in place of a body hash) |
  | `staged` otherwise | `StagingWriter.commit(size)` (remove the target, rename, size check), then count, history, `withLocalSignature`, `MergeBaseRecorder.drop` (no merge base for a body that never sat in memory) and `CreationTimeAligner.align` |

  The `'conflict'` context (prefer-remote, §8) differs in two ways: the history entry is `remote-wins`, and a failed commit is recorded and queued instead of thrown. `commit` replaces the file by remove and rename even when it is open in a leaf, because `Vault.modifyBinary` needs the whole body in memory (the exception of docs/spec.md §9.5). Mirror from remote and the restore of a remote edit over a local deletion reach this path through `downloadFile`, so they need no branch of their own.
- **Range support probe** (`RangeSupportProbe`, `src/sync/transfer/RangeSupport.ts`) — `SyncEngine` owns one probe and one `RangedDownloader`, shared by `TransferService`, `ResolutionService` and `VersionService`. The verdict (`supported` or `unsupported`, per client in a `WeakMap`) is forgotten by `reset()` at the start of every full sync (`SyncEngine.beginRangeSession`, called by the initial and the incremental sync with the freshly fetched listing), and `unknown` is never stored. The candidates are `SyncEngine.rangeProbeListing` merged by path with `StateDB.getAllFiles()`. **`rangeProbeListing` is replaced at the start of both full syncs and in `SyncEngine.applyRemoteMirror`, which sets it to `plan.remoteFiles` (the latest listing) and keeps any cached verdict, because only the start of a full sync forgets one.** At most `RANGE_PROBE_MAX_CANDIDATES` files from 2 bytes up to the ceiling are tried, smallest first, each re-stated with `statFile` just before `Range: bytes=0-1` (sabre/dav treats `bytes=0-0` as the whole range). A file without a strong ETag is skipped on its own (`weak-etag`) without touching the verdict. The verdict table is in docs/spec.md §9.4b and is not repeated here. The test is `rangedTransferEngine.test.ts` (the Mirror case under `RQC-21` and `RQC-5`).
- **Single-file operations over the ceiling** (docs/spec.md §9.4b `RQC-19`, `RQC-20`) — none is counted or followed by a count notice. `ResolutionService.compareWithRemote` fetches no body and returns the metadata-only result with a notice. `pullRemoteToLocal` (and the forced resolution to the remote) writes through `RangedDownloader.fetchToStaging` and throws a user-facing `Error` when the server cannot be ranged or the file changed. `pushLocalToRemote` and `applyCleanSide` throw when the upload outcome is `'ceiling-unsupported'`. `VersionService.restoreVersion` restores on the server, then, only when the ceiling is above 0, stats the restored file once with `statFile`: over the ceiling it writes in ranges and records the streamed SHA-256 as both `localHash` and `remoteId` (errors worded like a manual pull); at or under the ceiling it downloads as before; **when `statFile` returns null the size is unknown, so nothing is fetched whole: it throws `Cannot restore: the restored file is not on the server: <path>` and leaves the local file and the state unchanged**. With the ceiling at 0 there is no stat and the restore is unchanged. `PluginSyncCoordinator.readRemoteManifest` and `collectCommunityPluginCandidates` do not fetch a `manifest.json` over the ceiling (the latter stats it first when the ceiling is above 0).
- **Crash guard** (`src/sync/session/CrashGuard.ts`, docs/spec.md §9.4c) — `crashEntryFor(path, remote, localStat, ceilingMB)` builds the marker entry and returns `null` when neither side is over the ceiling, so files at or under it are never guarded. `CrashGuard.guarded(entry, onQuarantined, fn)` runs `fn` under a queue (one over-ceiling file at a time; a nested guard on the same path passes through) and persists `{ version, inFlight, crashes }` to `<pluginDir>/crash-guard-<deviceId>.json` before and after it; `StateDB` is not used because its saves are debounced and the marker must be on disk before the work starts. `load()` at plugin start counts a leftover `inFlight` as a crash and removes its staging file (`LocalAdapter.removeTmp(tmpPathFor(path))`); `CRASH_QUARANTINE_COUNT` crashes of the same path and version make `isQuarantined` true, and `guarded` calls `onQuarantined` (`SyncJournal.recordQuarantineSkip`) instead of `fn`. The sites are `SyncEngine.processRemoteFile` (only when the file is new or changed), the upload branch of `processLocalModifications`, the rename-detection read, `DeletionService` (a locally missing file whose remote copy still exists), the initial-sync upload and download batches and its conflicts in `executePlan`, and `WatchOperations.uploadAsNewGuarded` (the single-file sync after an edit: a file that exists on the remote goes through `processRemoteFile`, a file that does not is read, hashed and uploaded under the guard). `SyncEngine.resetVaultIndex` clears the records (`CrashGuard.reset`, or `CrashGuard.resetFile` when there is no engine). A persistence failure is logged and never reaches the sync.
- **Local signature invariant** (docs/spec.md §5.3b; `src/data/localSignature.ts`) — the `localMtime` / `localSize` recorded next to a
  `localHash` come from a stat taken **before** the read that produced that hash. Three helpers carry the rule:

  | Helper | Use |
  |---|---|
  | `withPreReadSignature(fs, sig, remoteMtime?)` | Pure. Returns a copy of `fs` stamped with `sig` (a `LocalSignature`: `{ mtime, size }`, taken before the read). Used for every record whose hash came from reading the file: upload, identical-body and checksum convergence, the initial plan's `unchanged` paths, prefer-local, the forced push, the mirror |
  | `withLocalSignature(localAdapter, fs, remoteMtime?)` | Stats **now**. Valid only immediately after this device's own write: the download, the prefer-remote write, the forced pull, the clean-side write (`applyCleanSide`), the version restore. Never after a read that hashed or uploaded the bytes |
  | `withoutLocalSignature(fs)` | Pure. Drops the signature (keys stay present, set to `undefined`) so the next sync reads and hashes the file |

  A stat taken after the read could describe bytes newer than the hash; the next sync would then see a matching signature and treat a real
  edit as unchanged. Taking the stat first reverses the error: a save that lands during the read, the PUT or the hash leaves a signature that
  no longer matches the file, so the next sync detects the change and uploads it. The paths that stat before they read are
  `TransferService.uploadFile`, the identical-body branch of `downloadFile`, `SyncEngine.processRemoteFile` (checksum convergence),
  `SyncEngine.buildInitialPlan` (the stat is kept per path in `unchangedSignatures` and used by `executePlan`), the initial-sync upload
  batch of `executePlan`, `ConflictApplier.convergeIfIdentical` and `resolveByPreferLocal`, `ConflictApplier.resolveByWrite` (the stat taken right
  after its own write and before it reads the merged body back), `ResolutionService.pushLocalToRemote` (the forced push) and
  `MirrorService.applyRemoteMirror`.
- **Local expectation** (`src/sync/transfer/localExpectation.ts`) — what a remote-to-local write assumed about the local file when the sync
  classified the path. `LocalExpectation` is a discriminated union: `absent` (the file did not exist), `present` with the content `hash` it
  had, or `overwrite` (the user asked to replace it). The pure `localStillAsDecided(expected, localPresent, localBytes)` is the re-check,
  made **after the remote body was fetched and before it is written**: `overwrite` is always true; `absent` is true while the file is
  still absent; `present` is true only when the file still exists and its `sha256` still equals the hash (content, never the stat
  signature, so an mtime-only change or a change reverted before the write does not defer). Callers build the expectation with
  `EXPECT_ABSENT`, `EXPECT_OVERWRITE`, `expectPresent(hash)` or `expectLocal(localPresent, hash)`:

  | Caller | Expectation |
  |---|---|
  | `SyncEngine.processRemoteFile` remote-only branch, and the plugin-file `'download'` action | `expectLocal(localStat !== null, localHash)` |
  | Initial-sync downloads (`executePlan`) and the restore of a remote edit over a local deletion (`DeletionService.applyLocalDeletion`) | `EXPECT_ABSENT` |
  | `ConflictApplier.handleConflict` (merge or marker write, prefer-remote) | `expectLocal(localStatBefore !== null, hash read before the decision)`, re-read through `localStillAsExpected` right before the write |
  | `MirrorService.applyRemoteMirror` | `EXPECT_OVERWRITE` (an explicit replace: no re-check). Compare "use remote", the forced pull and the version restore also write without a re-check |

  On a mismatch `deferChangedDuringTransfer(deps, path, what)` (`what` is `'download'` or `'conflict'`) writes nothing: it logs, keeps the baseline's hash, remote id
  and merge base, drops only the signature (`withoutLocalSignature`) and calls `queueRetry(path)`. It records no error, no history entry and no
  summary count, and a deferred conflict does not call `onConflictEncountered` (`ConflictApplier.handleConflict` counts the encounter only when
  the decision was applied). A non-empty retry queue clears the stored root ETag at the end of the session (docs/spec.md §8a.5), so the next sync is a real scan
  that classifies the path again, normally as a change on both sides. The window between the re-check and the write remains: Obsidian's adapter has
  no compare-and-swap (docs/spec.md §5.3b).
- **Modification time of a write** (docs/spec.md §9.6) — `LocalAdapter.atomicWrite()` / `atomicWriteBinary()` take an optional `mtime` and pass it
  as Obsidian's `DataWriteOptions.mtime` to the same write call (`adapter.write`/`writeBinary` on the tmp file, or `Vault.modify`/`modifyBinary`
  for a file open in a leaf). There is no separate mtime step and no platform branch, so desktop and mobile take one path. Without a
  positive `mtime` the argument is omitted and the file gets the write time. The state database records the real post-write stat.
  That the platform honours the option (adapter stat and vault cache, after the tmp-write rename and after `modifyBinary`) is checked
  on real Obsidian by `tests/b2-nextcloud-ui/scenarios/writeMtimeContract.b2.test.ts` (desktop) and
  `tests/b3-android-ui/scenarios/writeMtimeContract.b3.test.ts` (Android).
- **Creation time of a write and an upload** (docs/spec.md §9.7) — `writeCreationTimeMs` (pure, `src/util/creationTime.ts`) gives the creation time for a body written
  locally, and `LocalAdapter.atomicWrite()` / `atomicWriteBinary()` take it as an optional argument. It is applied only on a platform whose
  support is `settable`; otherwise the write time applies. `uploadCreationTimeMs` gives the `ctime` option of the upload strategy, which
  becomes `X-OC-CTime` (see §10); it is `undefined` (no header) when the server value is unknown or neither side is valid. On a path where the
  body was not sent (a fetched body equal to the local file, a converged compare), `CreationTimeAligner.align` runs afterwards (§18.5).
- **`manifest.json` is written last.** Obsidian reads a plugin's `manifest.json` to decide that the plugin is installed and at which version, so
  it must not appear before `main.js` and `styles.css`. The pure `partitionPluginManifestsLast()` splits a list stably into the rest and the
  `plugins/<id>/manifest.json` items, and it is applied in three places: `incrementalSync` orders `eligible` as `[...rest, ...manifests]` before
  the batch that serialises each folder; `executePlan` runs uploads, downloads (rest), unchanged, conflicts (rest), downloads (manifests) and
  conflicts (manifests) in that order, so parallelism is kept; `MirrorService.applyRemoteMirror` orders `plan.downloads` the same way before its sequential loop.
- **Local deletion** `applyLocalDeletion()` (`DeletionService.applyLocalDeletion()`) — confirmed with the server checksum. Baseline match ⇒ delete the remote
  (to the trash); divergence ⇒ **restore** to local (the remote edit is not lost); no checksum ⇒ skip (the safe side).
- **Remote deletion** `processRemoteDeletion()` (`DeletionService.processRemoteDeletion()`) — **a security boundary**: `isSystemExcluded()` comes first
  (a malicious server cannot make the client delete config / plugins / the active log) → Vault trash / raw remove →
  `deleteFile()`.

`processRemoteDeletion()` returns a `RemoteDeletionOutcome` (`DeletionService.ts`), so a caller that must report failures (the mirror, §18.3)
can tell what happened:

| `status` | Meaning |
|---|---|
| `deleted` | The local file or folder was removed (Vault trash or raw remove) |
| `absent` | There was nothing locally to remove |
| `ignored` | The path is system-excluded; nothing was touched |
| `failed` (with `message`) | The removal threw; the user was notified |

An ordinary sync uses the return value for one thing only: when the removal `failed`, `SyncEngine.processRemoteDeletion()` clears the stored root ETag. The entry kept for the retry describes a file the server no longer has, and a short-circuited scan would rebuild the remote listing from State, see that file as still on the server and never retry. What the user sees is unchanged (the wrapper still returns `void`).

### §7.5 Renames and absence deletes

- **Remote rename**: `RenameTracker.detectRemoteRenames()` maps `oc:fileid` to the destination path
  (O(1) through `fileIdIndex`).
- **Local rename**: `detectLocalRenamesByHash()` matches "paths that are in StateDB but gone locally" against new
  local files by **hash+size** → `applyLocalRename()` issues a WebDAV `MOVE` (Overwrite:F; 412 ⇒
  ConflictError, swallowed).
- **Absence delete on a full scan** (in `SyncEngine.processLocalModifications()`): a tracked path that exists neither locally nor remotely
  is a deletion candidate, but if the number of candidates exceeds `Math.max(20, floor(tracked*0.2))` a **circuit
  breaker** skips them (preventing mass false deletion from a partial or failed listing). Before a candidate is confirmed it is re-checked
  with `remoteExists` (PROPFIND) for a 404.
- **Absence deletes run even when the remote listing is empty** (issue #50). The old `remotePathSet.size > 0`
  guard has been removed, and the defence is only the two stages above (the breaker plus the `remoteExists` re-check). A failure to fetch the listing
  raises an exception, so "failure = empty array" cannot happen. For the details and the reason the old guard existed, see docs/spec.md §8.
- **If the vault folder itself is missing (root 404), the engine re-seeds instead of deleting.** Only when the `createVaultRoot()`
  MKCOL **returns 201 (it really did not exist)** does it call `StateDB.reset()` and take the first-sync path, uploading every local
  file and issuing MKCOL for every local folder (zero local deletions). **On 405 (it actually exists) or on failure it performs
  no destructive operation at all**, records the error, and leaves the matter to the next real scan. A first sync (empty State) behaves as before.

## §8. Conflict resolution

File kind → a single `SyncStrategy` through a single dispatch. The dedicated newest-wins branch for the config folder has been removed; `json` files are resolved through the Other File / `latest-mtime` path.

```mermaid
flowchart TD
  H["SyncEngine.handleConflict()"] --> Dec["ConflictResolver.decide() (pure; size/mtime supplied by SyncEngine)"]
  Dec --> Cls{"extension in autoMergeFileTypes?"}
  Cls -- yes --> SA["autoMergeFileStrategy"]
  Cls -- "no (including no extension)" --> SO["otherFileStrategy (cannot merge)"]
  SA --> Strat{"SyncStrategy"}
  SO --> Strat
  Strat -- merge --> Bin{"non-text?"}
  Bin -- yes --> SH["action: safe-hold (both sides unchanged + conflicted, no markers)"]
  Bin -- no --> Merge["MergeEngine.merge()\nReconcileText → Diff3 + inflation guard"]
  Merge -- clean --> W["action: write (clean=merged)"]
  Merge -- "conflict / frontmatter mismatch / inflation" --> WM["action: write (markers, clean=false)"]
  Strat -- "biggest-size / latest-mtime" --> Cmp{"compare size / mtime"}
  Cmp -- "local larger/newer" --> PL["prefer-local"]
  Cmp -- "remote larger/newer" --> PR["prefer-remote"]
  Cmp -- "equal" --> NO["action: no-op (both sides unchanged, not conflicted, success)"]
  Strat -- local-win --> PL
  Strat -- remote-win --> PR
```

Action execution on the `SyncEngine` side (implemented in `ConflictApplier`):

| Action | Method | Effect |
|---|---|---|
| `write` | `resolveByWrite()` | Takes one merge time (`Date.now()`), writes the merged / marker content to local with it as the mtime, and **pushes the merge result to the server** with the same time as `X-OC-MTime` to converge; the state mtime is the same value. History is `merged` (clean) / `conflicted` (markers) |
| `prefer-local` | `resolveByPreferLocal()` | Overwrites the remote with local. If the upload fails, the conflict is kept and a retry is queued. A `'ceiling-unsupported'` outcome is a ceiling skip instead, with no retry |
| `prefer-remote` | `resolveByPreferRemote()` | Overwrites local with the remote bytes, written with the remote mtime. A remote over the request ceiling is written through `TransferService.writeRemoteRanged(..., 'conflict')` (§7.4) |
| `safe-hold` | inline | Non-text × merge. Touches neither side and sets `isConflicted=true` (no markers, zero corruption; FR-005a). No error is counted and no retry is made |
| `no-op` | inline | A tie (equal size/mtime). Touches neither side; not conflicted and not an error (FR-009). StateDB is unchanged, so it is re-evaluated next time |

MergeEngine circuit breakers: (1) the conflict-region count exceeds `maxConflictRegions` (**fixed at 0 = unlimited**, so it does not fire in practice; guarded by `!== 0 &&` in `MergeEngine.ts`); (2) the merged length is under 50% of `max(local,remote)` (a content-loss guard, always active); (3) the **inflation guard (FR-005b)**: a clean candidate longer than the sum of both input bodies, or containing a run of two or more duplicated lines, is demoted to a conflict (a countermeasure for the reconcile duplication bug that comes from an empty base; the reconcile clean path only). A frontmatter mismatch is always treated as a conflict (markers).

`ConflictApplier.handleConflict()` runs its steps in this order:

1. **Size limit** — a remote over the size limit is counted as a conflict encounter, flagged and returned.
2. **Identity check** — `convergeIfIdentical()` reads the local file and hashes it. With a server checksum, the checksum decides.
   Without one, and only when the sizes match, the remote body is fetched and compared byte for byte. If identical, the state and the
   merge base are recorded as converged and the method returns: no summary count, no history entry, no write, no upload and
   no conflict-encounter count. A body fetched for this comparison is **reused** by the later merge branch instead of being downloaded again.
3. **Conflict-encounter count** — only a real conflict is counted.
4. **Decision** — `ConflictResolver.decide()` and the action execution below.

**Request ceiling in `ConflictApplier.handleConflict()`** (docs/spec.md §9.4b `RQC-17`). The `maxFileSizeMB` branch stays first. Right after `localStatBefore` is read, `overCeiling` is true when the remote size or the local size exceeds `maxRequestSizeMB()`.

- **Identity check**: `convergeIfIdentical()` fetches no body for a byte comparison when the remote is over the ceiling; the server checksum still decides, and without one the sides count as not identical.
- **Merge or markdown decision with `overCeiling`**: a merge needs both whole bodies, so the local content is kept, `isConflicted` is set on the baseline, the merge base is dropped and the log line `conflict: over the request size limit, merge needs the whole body → kept local as conflicted <path>` is written. No retry is queued and no ceiling skip is recorded. **`summary.conflictedCount` is incremented and a `conflicted` history entry is written, as for `safe-hold`.** That count is what keeps the root-ETag short circuit unarmed at the end of the session (§3): without it the next sync would rebuild the remote from State, read the divergence as a local-only change and upload the kept local copy over the other device's edit.
- **Other strategies**: a remote win is `writeRemoteRanged` in the `'conflict'` context (`written` and `identical` are `applied`, any other outcome is `deferred`: `onConflictEncountered` is not called and the next sync decides again). A local win and the upload of a merged body go through the upload strategies (§10), where `'ceiling-unsupported'` is a ceiling skip.

Markdown assembly goes through `splitMarkdown()` / `joinMarkdown()` in `MergeEngine`. `splitMarkdown()` returns the raw frontmatter block
(everything up to `contentStart`, both fences and the closing fence's line terminator included), the inner frontmatter text, `lead` (the
whitespace between the block and the body) and the body. Frontmatter equality is decided on the inner text, and an equal frontmatter keeps the local
raw block byte for byte. The invariant is `fm + lead + body` equals the input for any input; `joinMarkdown(fm, lead, body)` puts the
merged parts back together, adding a line break only when the block does not already end with one. `lead` follows the side that differs from the base (local when both differ).

**Exception for community-plugin files.** `ConflictApplier` asks `pluginConflictRule(path)` right after the identical-content check. A non-null rule
decides the outcome and the merge path is skipped; the rule is `null` for every other path, so behaviour there is unchanged.

| Path | Rule |
|---|---|
| `plugins/<id>/` code file, direction `remote` | force `prefer-remote` |
| same, direction `local` | force `prefer-local` |
| same, direction `hold` | force `safe-hold` |
| same, no direction | strategy `latest-mtime` |
| `plugins/<id>/data.json` | strategy `otherFileStrategy` (never merged, so no markers are written into settings) |
| anything else | `null` (existing route) |

When a forced or strategy decision writes the remote copy, the write goes through `LocalWritePort` (`mtimeFor`, `written`) so that `data.json` gets
its write-time mtime and code writes are recorded for the restart notice.

## §9. Settings that change the algorithm

| Setting | Effect on the algorithm |
|---|---|
| `autoMergeFileTypes` | Classifies non-markdown extensions. In the list = Auto Merge File (`autoMergeFileStrategy`); otherwise Other File (`otherFileStrategy`). Empty = everything is Other File. Markdown (`md`) is always special-cased regardless of the list |
| `frontmatterStrategy` | Strategy for markdown frontmatter (default `merge`). The body follows `autoMergeFileStrategy` |
| `conflictStrategy` | Handling of a conflict the 3-way merge cannot solve (default `conflict-markers` = markers on both sides) |
| `autoMergeFileStrategy` | Strategy for Auto Merge Files (`merge`/`biggest-size`/`latest-mtime`/`local-win`/`remote-win`) |
| `otherFileStrategy` | Strategy for Other Files (the 4 values other than `merge`) |
| `FIXED.maxConflictRegions` | Merge circuit breaker (fixed at 0 = unlimited; never fires) |
| `FIXED.chunkedUploadEnabled` | Chunked or Simple (fixed on; chunked upload needs a Nextcloud account DAV area, so public shares use Simple) |
| `chunkThresholdMB(isMobile)` / `maxFileSizeMB` | Chunk threshold (fixed: 50 desktop / 20 mobile) / forced-skip ceiling |
| `maxRequestSizeMB` | Largest body of one HTTP request or response (0 = none; the first-run default is 0 on desktop and 20 on mobile). A file over it is downloaded in range blocks (§7.4) and uploaded as chunks (§10); a file over `maxFileSizeMB` never reaches this rule. It is read through an accessor at every decision and never cached, and its slider is bounded by `SLIDER_LIMITS.maxRequestSize` |
| `FIXED.fileLockingEnabled` | Fixed off (no LOCK/UNLOCK is issued; If-Match is the lost-update defence) |
| `networkConcurrency` | Cap on parallel workers (§11) |
| `syncConfigFolder` + `configSync.*` | Which `.obsidian` categories are in scope |
| `syncedCommunityPlugins` | Per-device allow-list of community-plugin ids whose folder is synced (only while `syncConfigFolder` is ON). Normalised by `normalizePluginIdList` (own id removed, duplicates dropped). Each listed id is then filtered per session by the catalog (ignored when too large, newer than the app, desktop-only on mobile, and so on) |
| `loggingEnabled` | While ON, this device's own log is excluded from sync (`isActiveOwnLog`; this setting replaces the former `debugLogEnabled` / `syncLogEnabled`) |
| `massDeleteLimit` | Ceiling of the mass-delete breaker (`-1` = automatic dynamic limit / `0` = unlimited / `N` = fixed; `effectiveMassDeleteLimit`) |
| `syncOnWifiOnly` | When ON and the connection is cellular, short-circuits the full sync and the six watch operations (the Wi-Fi gate in §2) |
| `watchOnChangeEnabled` | Gate for whether each vault event starts the six watch operations (common to all platforms; the first-run default on mobile is OFF) |

The `FIXED` constants and `chunkThresholdMB` are defined in `src/util/fixedSyncConfig.ts`.

## §10. Upload strategy

```mermaid
flowchart TD
  E["SyncEngine.ensureClient()"] --> P{"FIXED.chunkedUploadEnabled (always true) AND isNextcloud AND hasAccountDav?"}
  P -- yes --> Ch["ChunkedUploadStrategy"]
  P -- no  --> Si["SimpleUploadStrategy"]
  Ch --> D{"size vs settings"}
  D -- "> maxFileSizeMB" --> Skip["skip (recorded in the session tally)"]
  D -- "> maxRequestSizeMB" --> CC["chunked, chunk = min(10 MiB, ceiling), never a single PUT\n(chunked upload unavailable: 'ceiling-unsupported')"]
  D -- "> chunkThresholdMB(isMobile) = 50/20" --> CU["chunked: MKCOL → PUT chunks (10MB) → MOVE .file assemble → PROPFIND checksum verify"]
  D -- else --> PUT["single PUT"]
  Si --> PUT2["single PUT (> maxFileSizeMB: skip; > maxRequestSizeMB: 'ceiling-unsupported')"]
```

- **Size ceiling** (`UploadConfig.maxFileSizeMB()`): both strategies read the limit through a function on every upload, so a changed
  setting applies at once, and return `'skipped'` without any notice. The caller records the skip (`SyncJournal.recordOversizeSkip`);
  after a manual sync `OversizeSkipNotifier.sessionFinished` turns the tally into one notice (docs/spec.md §9.4a).

- **Request ceiling** (`UploadConfig.maxRequestSizeMB()`, read on every upload like `maxFileSizeMB`; docs/spec.md §9.4b `RQC-18`): `ChunkedUploadStrategy.upload` judges `maxFileSizeMB` first (`'skipped'`) and then `exceedsRequestCeiling(byteLength, maxRequestSizeMB())`. **Over the ceiling the body is always sent through `NextcloudClient.uploadChunked` with chunks of `chunkedUploadChunkBytes` = `min(10 MiB, ceiling)`, even when it is below `uploadChunkThresholdMB`, and a failed chunk is rethrown and never retried as one PUT, which the ceiling forbids.** Only a `FeatureUnsupportedError` (a public link share, plain WebDAV) returns `'ceiling-unsupported'`; `SimpleUploadStrategy` returns it for every body over the ceiling. `UploadOutcome` is `'uploaded' | 'skipped' | 'ceiling-unsupported'`, and every caller that handled `'skipped'` handles the new outcome next to it: `TransferService.uploadFile`, the initial-sync upload batch of `SyncEngine.executePlan`, `ConflictApplier.resolveByWrite` and `resolveByPreferLocal` call `SyncJournal.recordCeilingSkip` (reason `chunked-upload-unavailable`) and queue no retry, leaving state, history and merge base unchanged, while `ResolutionService.pushLocalToRemote` and `applyCleanSide` throw an `Error` (single-file operations are not counted). A body at or under the ceiling takes the paths below unchanged.
- **Single PUT** (`NextcloudClient.uploadFile`): `OC-Checksum` + `X-OC-MTime` + an optional `If-Match`
  (optimistic concurrency control → 412 ⇒ conflict). Directory creation is reactive: PUT first, and on `409` the parent is
  MKCOLed and the PUT is retried once (a `createdDirs` cache avoids repeated MKCOL).
- **Chunked** (`NextcloudClient.uploadChunked`): `CHUNK_SIZE_BYTES = 10MB` (the chunk size of a body over the request ceiling is `chunkedUploadChunkBytes`, see the Request ceiling item), assembled with `MOVE .file`, checksum verified after
  assembly. For a body at or under the request ceiling a `NetworkError` falls back to a single PUT; a body over the ceiling never does.
- **Creation time on upload**: `uploadFile` adds `X-OC-CTime` (Unix seconds) beside `X-OC-MTime` when `opts.ctime` is a valid value (`isValidCreationMs`);
  an invalid value is not sent. The assembling `MOVE .file` of `uploadChunked` carries the same `X-OC-MTime` / `X-OC-CTime` headers. Whatever the
  server does not acknowledge with `accepted` in the response header is completed afterwards by `completeAssembledTimes`, a best-effort PROPPATCH
  (`d:lastmodified`, `nc:creation_time`) whose failure is logged and never fails the upload.
- **Bulk upload is not wired into the upload path.** `hasBulkUpload` is *detected* from the capabilities
  (`dav.bulkupload`), but the strategy selector returns only Simple or Chunked, and no bulk threshold constants or
  `bulkUploadEnabled` setting exist in `src/`. Treat bulk as a hook for the future.

## §11. Concurrency and memory budget

```mermaid
flowchart LR
  Q["work items (paths)"] --> RB["SyncEngine.runFileBatch()"]
  RB --> CL["count cap\n(networkConcurrency)"]
  RB --> BS["ByteSemaphore\n(in-flight byte budget)"]
  RB --> DS["per-directory serialisation\n(avoid Nextcloud 423 dir-lock)"]
  CL --> Wk["worker → remote op"]
  BS --> Wk
  DS --> Wk
  Wk -- "NetworkError" --> RQ["retryQueue"]
```

- **Count cap**: `networkConcurrency` (the default follows RAM: `≥8GB→16`, `≥4GB→8`, otherwise `4`, unknown/iOS →
  `3`; `resolveConcurrencyDefault()`).
- **Byte cap**: `ByteSemaphore` (`src/util/ConcurrencyLimiter.ts`) limits the total in-flight bytes to `MAX_INFLIGHT_BYTES_DESKTOP = 100MB` /
  `MAX_INFLIGHT_BYTES_MOBILE = 30MB` (because Obsidian's `requestUrl` buffers the whole body in memory). A huge
  file is clamped to occupy the budget alone (deadlock avoidance).
- **Per-directory serialisation** prevents simultaneous writes into the same folder (a Nextcloud directory lock returns
  423).
- **Ranged downloads in the byte budget**: `SyncEngine.downloadPlanned` (the batch that downloads files the local vault does not have) counts a file over the request ceiling as `rangeBlockBytes(ceiling)`, one block, instead of its size, because a ranged download holds one block at a time (docs/spec.md §9.4b `RQC-23`). Every other batch (uploads, conflicts, modified files) keeps counting the whole file size, because the local body is still read in full there. Files over the ceiling are also processed one at a time by the crash guard (§7.4), while files at or under it stay parallel.

## §12. State (StateDB)

`FileState = { path, localHash, remoteId, idType('sha256'|'etag'|'size'), size, mtime,
remoteFileId, isConflicted, localMtime?, localSize?, remoteMtime? }`.

- `localMtime`/`localSize` = the **stat signature** that backs the no-hash fast path (§6). It describes the bytes `localHash` was computed from:
  it comes from a stat taken before the read, or right after this device's own write (§7.4). A record with no signature is hashed on the next sync.
- `remoteId` + `idType` express how "did the remote change" is decided (checksum > etag > size).
- `fileIdIndex` (remoteFileId → path) makes rename detection O(1).
- **Atomic write** to `<pluginDir>/state-<deviceId>.json` (tmp → remove → rename), serialised by a save mutex. In watch mode
  saves are **debounced** (`requestSave`, about 2000ms) and force-flushed at the end of a session.
  StateDB also holds the `syncToken` for incremental sync.
- **`directories`**: holds a map of `DirState = { path, remoteFileId: string|null }`.
  This is directory tracking independent of files (see §16). For backward compatibility with old state (pre-DP),
  `load()` applies `if (!this.state.directories) this.state.directories = {}`.
  Read through `getDir / setDir / deleteDir / getAllDirs`.
- **Mirror persistence**: the mirror's `persist` saves, in this order, the state DB, the merge bases (flush) and the history. It runs in a
  `finally`, so it also runs when some items failed; a failed save is appended to the result's errors instead of being thrown, so the result is not shown as a success.
- **`syncScopeFingerprint`** (`SyncState`, optional) is a digest of everything that changes which paths are in scope: `syncConfigFolder`, the
  `configSync.*` categories, `excludedFolders`, the normalised `syncedCommunityPlugins` (`computeSyncScopeFingerprint`). At the start of a session the
  engine compares it with the stored value; when it differs or is missing (an old state file) it clears the stored root ETag once, so the next
  scan is a real one instead of a short-circuit, and then stores the new value. `StateDB.getSyncScopeFingerprint()` / `setSyncScopeFingerprint()`
  mark the state dirty like `setRemoteRootEtag`, and `resetVaultIndex` clears the field with the root ETag. The root ETag is also cleared at the end of a
  session when any listed plugin was ignored or a restart is still pending, because those states change without any remote change.
- **`crash-guard-<deviceId>.json`** is a second per-device state file in the plugin folder, outside the sync scope and separate from `StateDB` (§7.4): `{ version: 1, inFlight: CrashEntry | null, crashes: [{ path, direction, version, count }] }`, one record per path, written through a serialised queue (`adapter.write`) and read tolerantly (a missing, unreadable or malformed file starts empty). The entry `version` joins the remote ETag and the local size and mtime.
- **`ctimeLocalAttempt` / `ctimeRemoteAttempt`** (`FileState`, optional) hold the target creation time, in Unix seconds, of the last local fix the
  platform did not apply and of the last server update the server rejected (docs/spec.md §9.7). `CreationTimeAligner` records one only on an
  `ineffective` / `rejected` / failed attempt, and a planned fix to the same target is then skipped. It removes the field when a fix to the
  target is applied; a different target is always tried again.
- `SyncSessionSummary` aggregates the counts (uploaded/downloaded/deleted/merged/conflicted/error) + `retriedFiles`
  + `errors[]` and is reflected in the Sync Status dialog and the debug log.

## §13. Errors, retries and cancellation

| Error | Handling |
|---|---|
| `NetworkError` | Record a per-file error + add to `retryQueue`. The session continues |
| `PreconditionFailedError` (If-Match 412) | Promoted to a conflict (download + resolve). A lost-update overwrite is never made |
| `ConflictError` (MOVE 412) | The rename target already exists → swallowed (log only) |
| `FileLockedError` (423) | Lock retry (bounded) → retry queue |
| A local file that changed while its remote body was in flight | Not an error. `deferChangedDuringTransfer` writes nothing, drops the stat signature and adds the path to `retryQueue`; no error, history entry, summary count or notice (§7.4) |
| `RangedIntegrityError` (`length` or `checksum`) | Thrown by `RangedDownloader`, caught in `TransferService.writeRemoteRanged`: recorded as a per-file error and queued for retry. Nothing is written, the path is not marked conflicted, the state is unchanged and the client's range verdict is not changed (§7.4) |
| A remote file that changed during a ranged transfer (412 with a new or missing ETag, 404, 416, or a different `Content-Range` total) | Not an error. The staging file is discarded, the path is queued for retry and the next sync converges (§7.4) |
| A file over the request ceiling that cannot be transferred in parts (server answers 200, re-encodes, a wrong `Content-Range`, a failing `If-Match`, a weak ETag, or no chunked upload) | Not an error and not retried: `SyncJournal.recordCeilingSkip`, local file and state unchanged. It converges at the next full sync once the server can be ranged or the ceiling is raised (§7.4, §10) |
| A file the crash guard left out | Not an error: `SyncJournal.recordQuarantineSkip`; the stored root ETag is cleared so the next sync lists the remote for real (§3) |
| `SyncTokenExpiredError` (410) | Fall back to a full PROPFIND |
| `FeatureUnsupportedError` | Graceful degradation (for example, versions on plain WebDAV) |
| `CertTrustError` (untrusted server certificate) | Thrown at the request boundary in place of the runtime's rejection; message `<original> — <guidance>`. Extends `Error`, not `NetworkError`, so it is handled exactly like the plain rejection it replaces (no retry-queue change) |
| `CredentialsNotFoundError` (no app password) | Thrown when the app password resolves to nothing or an empty value: at the start of every sync in `SyncEngine.ensureClient`, in `WebDAVFactory.createClient`, and whenever a client builds its `Authorization` header (`authHeader`). The sync fails before any request is sent. `WebDAVFactory.createClient` rethrows it instead of falling back to the standard client, since a local state says nothing about the server type (docs/spec.md §15.2) |

The classification and the guidance text live in `src/network/certTrust.ts`; `requestUrlWithGuidance` in `src/network/requestWithTimeout.ts` applies them at the request boundary. The two login-flow requests (`src/auth/LoginFlowV2.ts`) call `withCertTrustGuidance` in a `try`/`catch` around their own `requestUrl` call instead of using that wrapper, so a successful response takes the same number of promise hops as before: the poll loop's wake-up on app resume (`LF-1`) depends on that timing.

The app password is never held by a client or the factory: `main.ts` (`initSyncEngine`) builds one `AppPasswordReader` (`() => string | null`, backed by `loadAppPassword` and the current `passwordSecretId`) and passes it to `WebDAVFactory` (which hands it to both clients) and to `SyncEngine` (`readAppPassword`); each call to it resolves the secret again. `SyncEngine.ensureClient` calls it at the start of every sync and remembers the value the cached connection was made with (`connectedPassword`). When the value differs, it rebuilds the connection, because `NextcloudClient.connect()` does not throw on a 401 and a connection made under a failed sign-in can cache features derived from that failure. The previous `client` and `features` stay in place until `WebDAVFactory.createClient` has returned a replacement; only then are `client`, `features`, `connectedPassword` and the upload strategy replaced, in one synchronous block. A concurrent caller (the version list, the plugin picker) therefore always sees a usable client, and a failed rebuild leaves the previous connection and the previous `connectedPassword` untouched, so the next call retries it. With an unchanged password the cached connection is reused (docs/spec.md §15.2).

Cancellation has two phases: `requestStop()` sets `cancelled` (queued workers become no-ops), and
`abortAndWait()` joins `currentRun` before a maintenance reset. `finally` always persists state and history.

## §14. Where the bottlenecks are

| Hotspot | Cost | Existing mitigation | Tuning / risk |
|---|---|---|---|
| **Local hashing** | CPU + reading every file | Stat-signature fast path (`isLocallyUnchanged`), the initial plan's `MAX_HASH_SIZE` skip | The `SIGNATURE_SAFETY_WINDOW_MS` guard re-hashes right after a write; frequent edits re-hash |
| **Full PROPFIND scan** | XML for the whole tree, O(N) | Incremental token preferred, `PARSE_YIELD_EVERY` keeps the UI responsive | Every token expiry (410) falls back to a full scan; plain WebDAV is always full + recursive Depth:1 |
| **Per-file round trips** | upload PUT(+MKCOL), download GET, conflict GET+PUT, lock LOCK/UNLOCK, chunked MKCOL+N·PUT+MOVE+PROPFIND | Count + byte concurrency caps | Many small files ⇒ many round trips (bulk batching is not active; §10) |
| **In-flight memory** | `requestUrl` buffers the whole body | `ByteSemaphore` (100MB/30MB); a file over `maxRequestSizeMB` is fetched in range blocks (one block plus the hash state in memory) and uploaded as chunks | Large files serialise; a huge file blocks others while in flight. A ranged download of a new file counts one block in the budget, but an upload still reads the whole local body |
| **Ranged download** | `ceil(size / block)` sequential GETs per file (1 MiB blocks), plus at most `RANGE_PROBE_MAX_CANDIDATES` probe requests per full sync, and only when a file is over the ceiling | Files over the ceiling run one at a time (`CrashGuard`); the probe verdict is cached per connection | A slow link makes a large file take many round trips; the block size is fixed (§15) |
| **Checksum completion** | Extra server calls on the first sync | Best-effort with a concurrency cap | A server without `recalcChecksum` ⇒ every file goes through conflict resolution |
| **Absence-delete re-check** | One PROPFIND per candidate (full scan) | `max(20, 20% of tracked)` circuit breaker | A mass delete is skipped by the breaker |
| **StateDB save** | JSON write of the whole map | Debounce + atomic + mutex | A huge vault serialises a large payload on every flush |

## §15. Constants (src/util/limits.ts)

| Constant | Value | Purpose |
|---|---|---|
| `MAX_HASH_SIZE` | 20 MB | Skip hashing large files in the initial plan |
| `SIGNATURE_SAFETY_WINDOW_MS` | 2000 ms | Freshness guard for the stat signature |
| `MAX_INFLIGHT_BYTES_DESKTOP` / `_MOBILE` | 100 MB / 30 MB | `ByteSemaphore` budget |
| `CHUNK_SIZE_BYTES` | 10 MB | Chunk size for chunked upload (**a private constant in `src/sync/upload/ChunkedUploadStrategy.ts`, not in `limits.ts`**) |
| `RANGE_BLOCK_MAX_BYTES` | 1 MiB | Largest range block of a ranged download; `rangeBlockBytes(ceilingMB)` is `max(2, min(1 MiB, ceiling))`, at least 2 bytes because sabre/dav answers a 1-byte range whole |
| `CEILING_CHUNK_MAX_BYTES` | 10 MiB | Largest chunk of an upload sent because of the request ceiling; `chunkedUploadChunkBytes(ceilingMB)` is `max(1, min(10 MiB, ceiling))` |
| `RANGE_PROBE_MAX_CANDIDATES` | 3 | Files the range probe may try per verdict (`src/sync/transfer/RangeSupport.ts`) |
| `CRASH_QUARANTINE_COUNT` | 2 | Stops on the same version of a file after which it is left out (`src/sync/session/CrashGuard.ts`) |
| `LOCAL_PROBE_CONCURRENCY` | 8 | Disk checks in flight at once for the presence of folders (`src/sync/scan/localPresence.ts`, §16.2); not a user setting |
| `PARSE_YIELD_EVERY` | 100 | Event-loop yield during XML parsing |
| Bulk thresholds | none | The former bulk-upload size thresholds no longer exist; only the `hasBulkUpload` capability detection remains (§10) |
| Default concurrency | RAM-linked 16/8/4; 3 when RAM is unknown | Initial default of `networkConcurrency` |

`limits.ts` also holds the pure decisions `exceedsRequestCeiling` (the same comparison as `isOverFileSizeLimit`; 0 or less means no ceiling) and `isStrongEtag` (a non-empty ETag without a leading `W/`). Two more constants live in the same file: `FORCE_FULL_SCAN_EVERY = 20` (after that many consecutive root-ETag short-circuited full scans, a real full scan is forced) and `MASS_DELETE_MIN = 20` / `MASS_DELETE_FRACTION = 0.2` (floor and fraction of the tracked set used by `massDeleteLimit()`).

## §16. Directory sync

### §16.1 Basic policy

Directories are tracked in `StateDB.directories` as **first-class entities**, symmetric with files (see §12).
The "delete when there are zero child files" heuristic is not used — an empty directory is kept and synced.

Four methods were added to the client interface (`IWebDAVClient`):

| Method | Purpose |
|---|---|
| `getDirectories(basePath)` | Enumerate every collection (directory) under the vault root with PROPFIND |
| `isRemoteDirEmpty(path)` | Confirm with a Depth:1 PROPFIND that the remote is empty (a probe before deletion) |
| `deleteCollection(path)` | WebDAV DELETE (for collections only) |
| `createDirectory(path)` | MKCOL |

### §16.2 Orchestration of reconcileDirectories

`DirectoryReconciler.reconcileDirectories()` (called through `SyncEngine.reconcileDirectories(summary)`) is called only on a full scan
(the token-delta path cannot treat absence as deletion).

```mermaid
flowchart TD
  A["reconcileDirectories()"] --> B["client.getDirectories('')\nPROPFIND enumerate all collections"]
  B -- "failure" --> Skip["skip the session (self-heal)"]
  B -- "success" --> C["localFolderSet(vault, walk)\nvault.getAllFolders() plus the folders the disk walk found outside the index"]
  C --> D["StateDB.getAllDirs()\nlist of tracked directories"]
  D --> E["classify into 6 patterns\n(L=local, R=remote, T=tracked)"]
  E --> PC["disk check of the candidates (probeLocalPresenceAll)\nremote-delete candidates and dot-prefixed dropTracked; found on disk → added to L and classified again"]
  PC --> CB["massDeleteLimit circuit breaker\ntotal deletions > limit → empty the delete-type lists"]
  CB --> CR["CREATE remote\nshallow-first (parent→child)"]
  CB --> CL["CREATE local\nshallow-first (parent→child)"]
  CB --> DR["DELETE remote\ndeep-first + isRemoteDirEmpty probe"]
  CB --> TL["TRASH local\ndeep-first"]
  CR & CL & DR & TL --> ET["ensureTracked: setDir\ndropTracked: deleteDir"]
```

**Classification rules for the 6 patterns:**

| L | R | T | Result |
|---|---|---|------|
| yes | no | no | `mkcolRemote` — created locally (including an empty dir) |
| no | yes | no | `mkdirLocal` — created on another device |
| no | yes | yes | `deleteRemote` — deleted here → remote DELETE |
| yes | no | yes | `trashLocal` — deleted on another device → local trash |
| yes | yes | * | `ensureTracked` — present on both sides → keep tracking |
| no | no | yes | `dropTracked` — vanished → drop tracking |

### §16.3 Safety constraints

- **Operation order**: CREATE is shallow-first (parents first), DELETE is deep-first (children first).
- **Data-loss-prevention probe**: just before `deleteCollection()`, `isRemoteDirEmpty()` is called, and if the directory is not empty
  the engine `continue`s (leaving it to self-healing).
- **Circuit breaker**: `deleteRemote.length + trashLocal.length > massDeleteLimit(denom)` refuses the
  bulk delete. The denominator is normalised as `denom = max(tracked, remoteDirs, localDirs)`. CREATE
  continues after the breaker fires (only destructive operations are stopped).
- **Locking**: fixed off (`FIXED.fileLockingEnabled === false`). `acquireLock` always returns null, and the
  remote DELETE is not wrapped in lock/unlock. Lost-update safety is guaranteed by the If-Match precondition.
- **Self-healing**: a failed operation only does `summary.errorCount++` and is left to the next sync. When the listing fails,
  the whole session is skipped (no directory operation).
- **System exclusion**: targets of `isSystemExcluded()` are excluded before classification (`.obsidian/plugins/<id>` and so on).
- **Disk check before the breaker**: the remote-delete candidates and the dot-prefixed tracked folders absent from both sides are checked with `probeLocalPresenceAll` after classification and before the breaker (see the diagram in §16.2). A path found on disk is not a deletion: it joins L and is classified again. The breaker counts only the confirmed plan, and a vault without candidates makes no disk query.
- **Local removal**: a folder is removed locally (`trashLocal`, and the bulk resolution's "Use remote") only through `removeLocalPath` (`src/sync/deletion/localRemoval.ts`). It follows the `trashOption` setting for paths outside the vault index, and it throws on failure, so the caller keeps the tracking and the next sync retries.

### §16.4 Convergence of directory renames (DR)

A directory rename has no dedicated MOVE; it converges naturally through the following combination:

1. **File layer**: `SyncEngine.processLocalModifications()` processes `old/file.md` → `new/file.md` on a hash+size match through
   `RenameTracker.applyLocalRename()` → WebDAV MOVE (see §7.5).
2. **Directory layer**: `reconcileDirectories` handles `old/` = L no R yes T yes → `deleteRemote`, and
   `new/` = L yes R yes (after the MOVE) → `ensureTracked`.

In the concurrent scenario (A renames `1111/` → `2222/` while B newly creates `2222/other.md`), the state converges after A's sync and then
B's sync to the union of `2222/` (files with the same name get the normal conflict resolution of §8).

## §17. Sync engine internals

**What remains in `SyncEngine` is only "the core sync loop and the lifetime of the session".** The parts that are
**called in one direction only** from it (and parts such as watch that **call back in one direction only**) live in
separate modules. `SyncEngine.ts` keeps orchestration and the per-file decision; the extracted modules own transfer, deletion, directory reconciliation, mirroring, conflict application and resolution.

| Location | Contents | Form |
|---|---|---|
| `src/sync/policy/index.ts` | `isSystemExcluded` / `isLocallyUnchanged` / `withinSafetyWindow` / `isTextEligible` / `parentDir` / `isDotName` / `hasDotSegment` (any segment is dot-prefixed, so Obsidian keeps the path out of its vault index) / `isNestedDotPath` (a dot-prefixed segment below a regular first segment: out of sync scope, docs/spec.md §9.3a) | **Pure functions only** (no classes) |
| `src/sync/scan/LocalScanner.ts` | `scanLocalFiles` / `collectLocalStats` (dot-path completion inside, and the optional `dirsOut` that collects the folders the walk finds outside the vault index) | Class (dependency injection) |
| `src/sync/scan/localPresence.ts` | Presence of a path on the disk (`probeLocalPresence`, and `probeLocalPresenceAll` limited by `LOCAL_PROBE_CONCURRENCY`) and the local folder set L (`localFolderSet`: the vault index plus the folders the walk found outside it) | Functions (the adapter and the vault are parameters) |
| `src/sync/scan/RemoteListingSource.ts` | `obtainFullScanListing` (root-ETag short-circuit) / `rebuildRemote*FromState` / `resolveRemoteChecksums` | Class |
| `src/sync/session/SyncJournal.ts` | Summary creation, history recording, error recording, log output of session errors, the three skip tallies (`recordOversizeSkip`, `recordCeilingSkip`, `recordQuarantineSkip`) | Class (**owns the run start time**) |
| `src/sync/session/OversizeSkipNotifier.ts` | `sessionFinished`: after a manual session, one notice per non-empty tally (size limit, then request ceiling, then crash guard; nothing for an automatic one), and their texts | Class (dependency injection; never throws) |
| `src/sync/session/MergeBaseRecorder.ts` | Decision on whether a merge base may be recorded (made before a byte body is decoded; none for a body over the request ceiling, and recording one drops an existing base), and the save request | Class |
| `src/sync/session/CrashGuard.ts` | The in-flight marker, the crash records, `guarded` / `run` / `load` / `reset` (§7.4) | Class (**owns the marker, the records and the run queue**) |
| `src/data/localSignature.ts` | The `LocalSignature` type and the three ways a record gets its stat signature: `withPreReadSignature` (a stat taken before the read), `withLocalSignature` (a stat right after this device's own write), `withoutLocalSignature` (drop it) (§7.4) | Free functions (the first and last are pure) |
| `src/sync/transfer/TransferService.ts` | Single `uploadFile` / `downloadFile`, locking, size guard (records the skip, shows no notice), the local-expectation re-check before a write, and `writeRemoteRanged` for a file over the request ceiling | Class (**owns the held locks**) |
| `src/sync/transfer/RangeSupport.ts` | `RangeSupportProbe`: the per-connection range-support verdict (§7.4) | Class (**owns the verdicts**) |
| `src/sync/transfer/RangedDownloader.ts` | `fetchToStaging` (blocks into a staging file, streamed SHA-256, length and checksum checks) and `RangedIntegrityError` | Class (holds the probe and the adapter; no state of its own) |
| `src/network/rangeRequest.ts` | `rangeRequestHeaders`, `toRangeResponse`, `headerValue` | Free functions |
| `src/util/sha256Stream.ts` | `createSha256Stream` on `@noble/hashes` (§6) | Function |
| `src/sync/transfer/localExpectation.ts` | `LocalExpectation` (`absent` / `present(hash)` / `overwrite`), its constructors, the re-check `localStillAsDecided`, and `deferChangedDuringTransfer` (log, drop the signature, queue a retry) (§7.4) | Pure functions plus one small side-effecting deferral; holds no state |
| `src/sync/versions/VersionService.ts` | Nextcloud version listing and restore (a restored file over the request ceiling is written in ranges; §7.4) | Class |
| `src/sync/deletion/DeletionService.ts` | Deletion propagation (local→remote / remote→local, the remote→local removal through `removeLocalPath`), proven deletion of files absent from the listing | Class |
| `src/sync/deletion/localRemoval.ts` | `removeLocalPath`: the single exit for removing a local path, indexed or not, per the "Deleted files" setting (`readTrashOption`); throws on failure | Functions (the app and the state store are parameters) |
| `src/sync/deletion/subtreeTracking.ts` | Dropping the tracking under a trashed folder from all three stores at once, and dropping the tracking of paths that left the sync scope by rule (`dropTrackingWhere`: nested dot paths, and alias spellings of the protected folders, docs/spec.md §9.3a) | Pure function |
| `src/sync/resolution/ResolutionService.ts` | Compare with remote, forced resolution (push/pull), clean-side snapshot; the request-ceiling rules of §7.4 | Class |
| `src/sync/conflict/ConflictApplier.ts` | **Execution** of `ConflictResolver` decisions (write / prefer-local / prefer-remote), with the local-expectation re-check before a write or prefer-remote and the request-ceiling rules of §8 | Class |
| `src/sync/directory/DirectoryReconciler.ts` | Directory 3-way reconciliation, the disk check of the deletion candidates before the breaker, the mass-delete breaker, its resolution, and the local removal through `removeLocalPath` | Class |
| `src/sync/watch/WatchOperations.ts` | Single-file / single-folder operations driven by watch | Class (**owns the in-flight and pending sets**) |
| `src/sync/watch/vaultWatchers.ts` | `registerVaultWatchers`: the four Vault watchers, taken out of `main.ts`. It ignores events whose paths are all outside the vault (docs/spec.md §9.3b) and passes the rest to the engine's watch methods | Function (the host is an interface) |
| `src/sync/identity/contentIdentity.ts` | Proof that local and remote content are identical, and the converged baseline | Functions |
| `src/sync/mirror/MirrorService.ts` | Mirror from remote (plan and apply). The folder set is `localFolderSet`, the local removal goes through `DeletionService.processRemoteDeletion`, and the failed deletions are checked on the disk | Class |
| `src/sync/plugins/PluginSyncCoordinator.ts` | Community-plugin session: catalog, per-plugin direction, `fileAction`, `conflictRuleFor`, restart set and notices (the size-limit notice only on a manual session, chosen by `begin(trigger)`) | Class (**owns the session state and the awaiting-restart set**); implements `PluginPathGate`, `LocalWritePort`, `PluginSessionPort` |
| `src/util/pathAliases.ts` | The alias match of the protected names (`.git`, `.trash`, the config folder): `canonicalName` (stream suffix, zero-width code points, trailing dots and spaces, case fold), `isNameAlias` (adds the Windows short-name rule), `isUnderFolderAlias`, `isAliasSpelling` (an alias that is not the exact spelling); the canonical form also normalises to NFC. `isUnderHardExcludedFolder` and `isProtectedAliasSpelling` (`src/util/excludedFolders.ts`; the second selects, with `isNestedDotPath`, the tracking that `SyncEngine.dropOutOfScopeTracking` drops at session start) and `ConfigSyncResolver.isUnderConfigDir` use it; docs/spec.md §9.3a | **Pure functions only** |
| `src/util/externalPath.ts` | `isExternalPath` (a path with a leading `file:` is outside the vault), `ExternalPathError` and `assertVaultPath` (docs/spec.md §9.3b). The gates: `isSystemExcluded` returns true, `isSafeVaultRelativePath` returns false, and `toRemotePath`, `ProtectedPathGuard.assertAllowed` (as `ProtectedPathError`) and `LocalAdapter` throw. `moveFile` of both clients checks both paths before it sends any request, and `probeLocalPresence` answers `present` without touching the disk, so such a path is never taken for a deletion | **Pure functions** and an error class |
| `src/data/ProtectedPathGuard.ts` | The last check before the local disk is changed for the server (docs/spec.md §9.3a, `EXCL-ALIAS-5`): `ProtectedPathGuard.assertAllowed` first refuses a path outside the vault, then decides on the first segment of a path (alias spelling of a protected name, exact root entry, absent, or an existing entry that the root listing does not explain) and throws `ProtectedPathError`; `protectedPathGuardFor` shares one guard, with its kept root listing, per adapter and config folder; `mkdirGuarded` is the folder-creation entry. Asked by `LocalAdapter.atomicWrite` / `atomicWriteBinary` / `beginStaging`, by `DirectoryReconciler` and `MirrorService` before a local folder is created, and by `removeLocalPath` before a removal (a refusal there is logged and skipped like an unsafe path). It only reads | Class + free functions |
| `src/util/creationTime.ts` | Valid-value check, aligned target, `writeCreationTimeMs` / `uploadCreationTimeMs`, `planCreationTimeAlignment` | **Pure functions only** |
| `src/sync/ctime/CreationTimeAligner.ts` | **Execution** of the creation-time plan (local and server fix, State record); port `CreationTimePort` | Class (dependency injection) |
| `src/data/creationTimeProbe.ts` | One-time classification of the platform (`settable` / `readOnly` / `untrusted`) | Free function |
| `src/sync/SyncEngine.ts` | **Core loop** (3-point comparison, state transitions, plan execution), the **lifetime of the session**, the composition root, and delegation | Class |

### §17.1 Conventions the modules follow

- **Do not import `SyncEngineOptions`.** Each module declares for itself the minimal interface it needs.
- **`IWebDAVClient` / `IUploadStrategy` are received as arguments, not fields.** This follows the lazy creation and
  replacement done by `ensureClient` (holding one would grab a stale client).
- **Values that change during the engine's lifetime are passed through accessors.** The two times of `isLocallyUnchanged` (`Date.now()` /
  `getLastSyncTime()`), `isNextcloud` (the capability arrives after connect), `networkConcurrency` /
  `maxFileSizeMB` / `maxRequestSizeMB` / `autoMergeFileTypes` (settings), and `isCancelled`. This includes `UploadConfig.maxFileSizeMB` and `UploadConfig.maxRequestSizeMB`, which the
  upload strategies call on every upload instead of keeping the value read when the client connected.
  For the times, **lazy evaluation is itself the specification**: passing a value would touch the state DB for every file
  even on the most frequent early return.
- **Mutable state lives with its "owner".** The state of the core loop and the session (`running` / `cancelled` /
  `retryQueue` / `syncProgress` / `conflictEncounters`) stays in `SyncEngine`. In contrast,
  **state that only a module reads belongs to that module** (the run start time of `SyncJournal`, the held locks of
  `TransferService`, the in-flight and pending sets of `WatchOperations`).
  The criterion is "is it borrowed from the engine, or is it its own?".
- **Outward ports** are passed as functions (`queueRetry` / `onConflictEncountered` / `isCancelled` /
  `processFile` / `notify` / progress). These are not callbacks into the core loop; they are
  **the outlets through which a module notifies the outside**.
- **A thin delegation stays on `SyncEngine` only while it has a caller or a test.** A thin delegation is a method whose whole body is
  one statement that forwards to a module or a store, at most adding the current client. There are 31: the six watch operations and
  `drainWatchPending`; the calls into `SyncJournal`, `TransferService`, `ConflictApplier`, `DeletionService`, `DirectoryReconciler`,
  `ResolutionService`, `MirrorService`, the scan classes and the merge-base recorder; and `getLastSyncTime`. They decide nothing.
  Some are public API, some are the ports the engine hands to a module, and some exist because a suite drives the module through the
  engine, which keeps proving that **the engine is wired to the modules**.
- **A long procedure is one orchestrating method over private steps.** The method reads top to bottom as the order of work; the order of
  the `await`s, the lock scope and the `try` / `catch` / `finally` scope are visible there, and an early exit of a step is returned to it
  as a value.

  | Orchestrating method | Its steps |
  |---|---|
  | `SyncEngine.incrementalSync` | obtain the changes (by token, or a full scan, which is also the fallback for an expired token), process the remote files and the local modifications, reconcile folders after a full scan, then clear the root ETag if anything is unresolved |
  | `SyncEngine.processRemoteFileBody` | detect the local change (reading and hashing only when needed), then dispatch: plugin rule, local deletion, identical content, unchanged, upload, download or conflict |
  | `SyncEngine.processLocalModifications` | collect the local files, upload changed ones, hash new ones, propagate renames, propagate deletions, and after a full scan reconcile files absent from the listing |
  | `DirectoryReconciler.reconcileDirectories` | obtain the remote folders, classify and re-check on disk, apply the mass-delete breaker, then create remote, create local, delete remote, trash local, update tracking |
  | `MirrorService.applyRemoteMirror` | download, delete what is local only, judge the failed deletions, create missing folders, converge the file state, converge the folder state |
  | `ConflictApplier.handleConflict` | hold what is too large, try identical convergence, decide (from the plugin rule, the two texts, or size and mtime), apply the decision to one `ConflictTarget` |
  | `ConflictApplier.resolveByWrite` | write the merged body locally, push it, record the state from whether the push succeeded |
  | `TransferService.downloadFile` | skip or range a large file, fetch, refuse an anomalous body, converge an identical body, re-check the local expectation, write |
  | `NextcloudClient.uploadChunked` | send the chunks, assemble them (which completes the times), verify the checksum; a failure deletes the upload session. The direct PUT and the assembling MOVE build their `If-Match` and time headers in one place |

### §17.2 Direction of dependencies

```mermaid
graph TD
  Watch[watch/WatchOperations] -->|processFile port| Engine[SyncEngine core loop]
  Engine --> Conflict[conflict/ConflictApplier]
  Engine --> Transfer[transfer/TransferService]
  Engine --> Scan[scan/*]
  Engine --> Dir[directory/DirectoryReconciler]
  Engine --> Deletion[deletion/DeletionService]
  Mirror[mirror/MirrorService] --> Transfer
  Mirror --> Deletion
  Conflict --> Transfer
  Transfer --> Expect[transfer/localExpectation]
  Transfer --> Ranged[transfer/RangedDownloader]
  Resolution --> Ranged
  Versions[versions/VersionService] --> Ranged
  Ranged --> Probe[transfer/RangeSupport]
  Conflict --> Expect
  Conflict --> Resolution[resolution/ResolutionService]
  Watch --> Transfer
  Watch --> Deletion
  Conflict --> Session[session/*]
  Transfer -->|CreationTimePort| Ctime[ctime/CreationTimeAligner]
  Conflict -->|CreationTimePort| Ctime
  Resolution -->|CreationTimePort| Ctime
  Transfer --> Session
  Dir --> Session
  Deletion --> Session
  Resolution --> Session
  Scan --> Policy[policy pure functions]
  Watch --> Policy
  Dir --> Policy
  Dir --> Presence[scan/localPresence]
  Mirror --> Presence
  Dir --> LocalRemoval[deletion/localRemoval]
  Deletion --> LocalRemoval
```

**Only `watch` calls back into `SyncEngine`.** This is by design: the rule (C-3) is that "watch decides nothing itself and
goes through the same classifier as the full sync". Because `processFile` is **injected as a port**, there is no
import cycle.

**Plugin session.** The coordinator is created by `SyncEngine` (the composition root) and handed to the services only as narrow ports, so
no service imports the coordinator class: `ConfigSyncResolver` and the scanner know `PluginPathGate`
(`isPluginFileIncluded`, `includedPluginIds`), `TransferService` and `ConflictApplier` know `LocalWritePort` (`mtimeFor`, `written`), and
`MirrorService` knows `PluginSessionPort` (`begin`, `prepare`, `finish`, `discard`). Only `SyncEngine` calls `fileAction`, `conflictRuleFor` and `staleTrackedIds`.

When the session methods run:

| Moment | Call |
|---|---|
| Start of a session, after the client exists | `begin()`; then compare the scope fingerprint (§12) |
| After the remote listing is known, before the local scan (initial sync) or before `eligible` is filtered (incremental sync) | `prepare(client, remoteFiles)`, then drop the tracking of ids that are no longer included (`staleTrackedIds`) |
| Planning a mirror / applying a mirror | `begin()` then `prepare()`; planning ends with `discard()` (also on error); applying ends with `finish()` in a `finally` |
| End of a session, in `finally`, before the state is saved | `finish()`: decides which updated plugins need a restart, adds them to the awaiting-restart set, shows the notices once, and reports whether to clear the root ETag; errors are logged, never thrown |
| Outside a session (a write with no open session) | `written(path)` adds the id to the awaiting-restart set and shows the restart notice once |

Before `begin()`, and between `begin()` and `prepare()`, the gate answers "not included" and `includedPluginIds()` is empty, so nothing under
`plugins/` is touched by accident.

### §17.3 For transfer, the extraction order was the essence (record)

Transfer initially **failed** the leaf-ness decision gate. It depended on `retryQueue` / `heldLocks` (mutable state)
and on `recordHistory` / `recordError` / `withLocalSignature` / `recordMergeBase` (side effects), so extracting it
would only have produced a **shell that keeps returning to the engine**.

By following the prescription that the gate's conclusion pointed to — "**first tidy up history/error recording and session state**" —
and extracting `session/` first, transfer became a leaf. Every later extraction (deletion, resolution, conflict,
directory, watch, mirror) depends on transfer, and **it could only have worked in this order**.

### §17.4 Tests

The extracted modules get **direct tests that carry no clause tags** (`tests/a-no-nextcloud/sync/policy/` /
`sync/scan/`). The clauses (`EXCL-HARD-1` / `LOG-1` / `MDV-5` / `ES-1` to `ES-10` / `CSF-12` and others) continue to be carried by
`SyncEngine`-level tests — tagging the same clause twice would make the coverage checker double-count it,
and would lose the verification that "it really passes through the engine".

Layers a, b-1 and b-4 run on `node:test` through `tests/testkit/`:

| File | Role |
|---|---|
| `run.mts` | The runner. It builds `src/` and the tests with esbuild into a temporary directory, runs the files of one layer with `node:test`, and fails on a failed test, a failed test process, a file without tests or an empty selection |
| `layers.mts` | Per layer: the test files, the setup module, the default timeout and the concurrency |
| `register.mts` | Module hooks of each test process: serves the built CommonJS for a `.ts` file, resolves extensionless relative imports, applies registered aliases, and turns an explicit `process.exit` into a failure |
| `index.ts` | The API the test files import |
| `suite.ts` | `describe` / `it` and the hooks over `node:test`: per-layer timeout, parameterised titles (an empty table is an error), reporting of every test in a skipped suite, and ending a test process that an open handle keeps alive |
| `expect.ts` | Assertions and asynchronous matchers |
| `doubles.ts` | Mocks and spies, fake timers, and module replacement through `require.cache` |

## §18. Decision and execution separation

**The way to reduce branching is to peel "decision (pure functions)" apart from "execution (procedures that involve I/O)".**
Where §17 fixed "where things are", this chapter deals with "how many decisions a single function makes at once".

### §18.1 Reading a PROPFIND response (`src/network/dav/`)

| Function | Responsibility |
|---|---|
| `parseResponses` / `readSyncToken` | multistatus body → the `DAV:response` element list / the sync-token |
| `readHref` / `readProp` / `readStatusText` / `readIsCollection` | Individual reads from one element |
| `readDavProps` | The single reading point for the **RFC 4918 standard properties** (etag / size / lastModified) |
| `readOwncloudProps` | **Nextcloud-specific** (the SHA-256 in `oc:checksums` / `oc:fileid`) |

- **Reading only answers; it does not decide.** Whether to accept a collection, skipping out-of-scope entries, dispatching a 404 → delete, and
  filling defaults are **all left to the caller**, because the same read is accepted or rejected the opposite way depending on the call.
- **`readOwncloudProps` is a separate function**, not a flag argument. The plain WebDAV path simply does not call it,
  so branches do not grow.
- **The loop and the yield that avoids an ANR stay on the client side.** The parser is `async` only because of the
  `setTimeout(0)` every `PARSE_YIELD_EVERY` (=100) entries, and
  **keeping timers out of the pure-function side makes it structurally impossible to lose the yield**.

- **Each client sends its listing requests through its own `propfind` method** (`NextcloudClient` with depth `0` or `infinity`,
  `StandardWebDAVClient` with depth `0` or `1`), so headers and body are built in one place per server type.

> **DOMParser implementation difference**: `@xmldom/xmldom` (layers a / b-1 / b-4) **throws** on malformed XML, but
> the browser `DOMParser` that Obsidian actually uses returns a document containing `<parsererror>` (= 0 elements).
> Neither produces a partial entry, but **the failure that is visible differs between the test layers and production**.

### §18.2 Classifying directory differences (`src/sync/directory/classify.ts`)

`classifyDirectories` is a pure function that sorts every path appearing in the three sets local (L) / remote (R) / tracked (T) into
**exactly one of six outcomes**.

| L | R | T | Result | Meaning |
|:-:|:-:|:-:|---|---|
| yes | yes | — | `ensureTracked` | Present on both sides → keep tracking |
| yes | no | no | `mkcolRemote` | **Created here** → to the remote |
| yes | no | yes | `trashLocal` | **(Apparently) deleted elsewhere** → confirm the 404 with `remoteExists`, then delete here and forget the tracking beneath it as well (`DTV-1`/`DTV-3`) |
| no | yes | no | `mkdirLocal` | Created elsewhere → to here |
| no | yes | yes | `deleteRemote` | Deleted here → delete from the remote |
| no | no | yes | `dropTracked` | Nowhere → forget |

**Swapping the second and third rows either resurrects a deleted folder or deletes a created one.**
The table makes this symmetry visible.

`shouldTripMassDeleteBreaker` is a pure function that answers whether the total on the destructive side exceeds the threshold.
**When the threshold is exceeded, all of the destructive side is refused** (it does not trim only the excess). A
listing that is wrong about many folders gives no reason to trust it for any single folder. The denominator takes the **maximum** of the three sets
(with the minimum, a truncated listing could shrink its own safety margin).

### §18.3 State convergence after a mirror (`src/sync/mirror/convergence.ts`)

`planStateConvergence` is a pure function that answers which two holes the State DB must fill after a mirror is applied.

| Hole | If left alone |
|---|---|
| A file that was skipped but exists on the remote (the transfer did not record it) | The next sync misreads it as **untracked = a conflict**, so the mirror appears to cancel itself |
| A file that is tracked but absent from the remote | The next sync **recreates it locally** |

**Excluded paths are touched on neither side.** The config folder is tracked by a separate mechanism, and dropping it here makes
the next sync re-download the whole folder.

**Folders** are converged by `planDirConvergence`, a pure function. It tracks only the remote folders that exist on the disk now, judged by the local folder set rebuilt after the apply (the vault index plus a new disk walk, §16.2), and drops every other tracked folder: those gone from the remote and those still missing locally. The set is rebuilt after the deletions and creations, not reused from the plan, so a dot folder that the mirror created or removed is judged as it is at the end of the apply. The reason: a tracked
folder that is missing locally is read by the next sync as a local deletion and is removed from the server.

**Files are recorded only if they are still what the plan saw.** Each file to track is compared with the plan's `skipped` entries (path, size, mtime) and
the current stat. A file that is not in `skipped`, has no stat, or differs in size or mtime is left for the next sync.

**Local deletions that failed (`keepTracked`, `leftoverFileState`).** `planStateConvergence` and `planDirConvergence` take a trailing
`keepTracked` set: paths that must stay tracked although the remote lacks them. The mirror fills it with the local leftovers whose deletion failed.
A failure is judged only after **every** deletion has run, by checking whether the path still exists, because a path whose own deletion failed can
still disappear with its parent folder. Only paths that still exist are reported as errors and kept; the others count as deleted.

- **A leftover file** is recorded with `leftoverFileState`: its current content hash is stored as both the local hash and the remote id, so the
  baseline reads "in sync at this content with a remote that no longer has it". The next full scan reads it as a remote deletion and retries
  the removal (an edit made in the meantime is uploaded instead, as for any remote deletion of a locally edited file); it is never uploaded as new.
- **A leftover folder** stays tracked. An untracked local-only folder would be created on the server by the next sync.

**The state is saved in a `finally`** (see §12), so a partly failed mirror still persists what it converged.

### §18.4 What was decided not to separate (record of the decision gate)

The decisions in `SyncEngine.processRemoteFileBody` and `processLocalModifications` are
**interleaved with I/O and are not peeled apart**. They are split into private steps (§17.1), which keep their I/O inside.

- `detectLocalChange` **computes the hash conditionally, depending on the result of the stat-signature check**.
  If the decision were made a pure function that takes `localHash` as an argument, **the caller would always compute the hash**,
  which would disable the fast path (P0-A) and bring back a full re-hash on every sync on mobile.
- "Pass a lazy thunk and it stays pure" does not hold. **The inside of the thunk is I/O**, so the decision function is no longer pure the moment it calls it.
- `processLocalModifications` has already moved most of its decisions out to `sync/policy`, and
  what remains is a single equality comparison of a hash. **There is effectively nothing left to extract.**

**Reducing branches on paper alone is possible, but it would not make the code easier to understand.** To reduce them for real,
conditional hashing would have to be redesigned as a data flow, and that would change the number and timing of sync I/O —
a **change of behaviour**.

**Community-plugin decisions follow the same split.** The decisions are pure functions with no I/O: `parsePluginPath` and the exclusion helpers in
`pluginPaths`, `decideBundleDirection` and `planBundleFileAction` in `bundleDirection`, `evaluatePluginCatalogEntry` in `pluginCatalog`,
`pluginsNeedingRestart` in `restart`, `computeSyncScopeFingerprint` in `scopeFingerprint`, `mergePluginCandidates` in `candidates`, and the
selection logic in `ui/pluginSelection`. The execution (reading `manifest.json` and `community-plugins.json`, fetching a remote manifest,
`stat`, notices, logging, the awaiting-restart set) lives in `PluginSyncCoordinator`, and the transfers themselves stay in `SyncEngine` and
`TransferService`. The coordinator gathers facts and calls the pure functions; it holds no decision table of its own, so directions and
actions are tested as tables without a vault or a server.

### §18.5 Creation-time alignment (`src/sync/ctime/`)

The creation time (docs/spec.md §9.7) follows the same decision/execution split.

- **Decision**: `planCreationTimeAlignment` (`src/util/creationTime.ts`, pure). It takes the local ctime, the server `creationTime`, whether the
  platform can set a local creation time, and the two attempted targets recorded in State (§12). It returns `{ setLocalSeconds, setRemoteSeconds }`,
  each a target in seconds or `null`. The target is the oldest valid value of the two; an unknown server value, or no valid value, plans nothing.
  A side is planned only when it differs from the target and was not already tried for that target. The local side is planned only on a
  `settable` platform.
- **Execution**: `CreationTimeAligner.align(client, remote, localStat?)` (the `CreationTimePort` implementation, created by `SyncEngine`). It reads the
  stat (or takes the caller's fresh one), asks `LocalAdapter.creationTimeSupport()`, calls the plan, then applies it: `LocalAdapter.setCreationTime`
  for the local side and `client.setCreationTime` (PROPPATCH `nc:creation_time`) for the server side. It never throws; every failure is logged.
  The WebDAV client is a parameter, not a field (§17.1).
- **Outcomes**: a local fix on a file being edited is deferred and the stored root ETag is cleared so the next sync retries. An `ineffective` local
  result or a `rejected` server result records the target as `ctimeLocalAttempt` / `ctimeRemoteAttempt`; an applied fix removes the record (a
  local fix does not take a new `localMtime` / `localSize` from a post-set stat; see the next item). A thrown server error clears the root ETag.
- **Signature after a local fix** (`CreationTimeAligner.alignLocal`; §7.4): the recorded hash was read before the fix, so a re-stat after
  the set must not become the signature (a save landing during the set would look unchanged). `alignLocal` stats the file before the set (`pre`) and
  after it (`fresh`) and only compares them; it never copies `fresh` into the record. The record keeps its signature only when the signature equals
  `pre` (the file did not change since the record) and `fresh` does not differ from `pre` in `mtime` or `size` (the set keeps both). Otherwise
  (no `pre`, a signature that differs from `pre`, or a `fresh` that differs from `pre`) `withoutLocalSignature` drops the signature and the next sync
  reads the content.
- **Callers**: `TransferService`, `ConflictApplier`, `ResolutionService` and the engine call `align` after a path where the body was not sent.
  They receive it only as the `CreationTimePort` (§17.2). The platform classification (`settable` / `readOnly` / `untrusted`) is computed once by
  `probeCreationTimeSupport` (`src/data/creationTimeProbe.ts`) and cached by `LocalAdapter`.

## §19. Layer structure

```
UI:       SettingTab / StatusBar(+NoticeStatusBar) / SyncStatusModal / VersionHistoryModal / ConflictResolver UI / fileEntryPoints (version history and compare commands, file menu)
Sync:     SyncEngine (capability detection, 3-point comparison, state decision, queue, session lifetime) / RenameTracker / ConflictResolver
          sync/policy/ (pure decisions) / sync/session/ (history, errors, merge base, skip tallies, crash guard)
          sync/scan/ (LocalScanner / RemoteListingSource) / sync/transfer/ (TransferService, RangeSupport, RangedDownloader)
          sync/conflict/ (ConflictApplier) / sync/resolution/ (Compare, forced resolution, clean-side)
          sync/deletion/ / sync/directory/ / sync/watch/ / sync/versions/ / sync/mirror/
          merge/ (MergeEngine, ReconcileTextStrategy)
Network:  WebDAVFactory (clients take an AppPasswordReader and read the app password on every request) / NextcloudClient (extended PROPFIND, sync-token, OCS, chunk, lock, versions) / StandardWebDAVClient / serverUrl (parseServerUrl: probe root and public-share detection)
          WebDavClientBase (shared base of the two clients) / network/dav/ (pure functions that read PROPFIND responses) / network/rangeRequest.ts (range GET headers and response mapping)
Data:     LocalAdapter (atomic, staging writer for ranged downloads, IgnoreList) / StateDB (per device, atomic, recovery) / MergeBaseStore (per device, 3-way base) / CleanSideStore (both on JsonRecordStore) / SyncHistoryStore
Core:     main.ts (initialisation, DI, lifecycle, command registration; the Vault watchers and the per-file entry points are registered through sync/watch/vaultWatchers and ui/fileEntryPoints)
```

**Status-bar surface (docs/spec.md §11).** `IStatusBar.setStatus(status, opts?: { automatic?: boolean })` carries whether a sync was started by the user. `SyncEngine.runSyncSession(manual)` and `WatchOperations.begin()` pass `{ automatic: true }` for syncs the user did not start; `MirrorService` and "Sync now" omit it. The optional second argument keeps existing `IStatusBar` stubs valid. `NoticeStatusBar` keeps a private `quiet` flag: `setStatus('syncing', …)` sets it from `automatic` (and creates no toast when quiet), `setProgress` clears it (the toast appears once there are transfers), and `setSyncComplete` stays silent only when quiet and there is nothing to report (no transfers, errors or unresolved conflicts). The flag is recomputed at every sync start, so it holds no state across syncs.

**Settings tab rows (docs/spec.md §15).** `SettingTab` is an adapter over `buildSettingDefinitions()` (`src/settings/settingDefinitions.ts`). Obsidian stores the definitions only in `SettingTab.update()` and renders the tab from that stored array, also when the settings are reopened. After a `control` change it calls `setControlValue()` and then only `refreshDomState()`, which re-evaluates `visible` / `disabled` on the rows already built and cannot add or remove rows. A value that adds or removes rows must therefore reach `update()`. The control keys of that kind are declared once, in `ROW_SET_CONTROL_KEYS` (today only `syncConfigFolder`), and `setControlValue()` calls `update()` after the save for those keys only; a failed save propagates and does not rebuild. The imperative paths that change the row set (`addExcludedFolder`, `removeExcludedFolder`, the picker's `onChanged`, `removeSyncedCommunityPlugin`, the app-password `SecretComponent`, a successful browser login) call `update()` themselves. `update()` keeps the scroll position (checked by `DSD-11`). In Obsidian 1.13 to 1.15 it re-renders in place: rows are matched by key, a `control` row that holds the focus is left as it is, and every other row is rebuilt, which also drops text typed but not yet added in "Add excluded folder". That is why the other controls do not call `update()` (`DSD-14` checks that such text survives typing into a text field, flipping another toggle and moving a slider). Layer a sets every control key to each of its values, compares the group and row keys of the definitions, and requires the keys that change them to equal `ROW_SET_CONTROL_KEYS`. `lastKnownServerVersion` also adds a row (Server compatibility), but the sync engine writes it, not a control, and the tab is not rebuilt then; the row appears at the next `update()` or start.
