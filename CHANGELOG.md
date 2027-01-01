# Changelog

All notable changes to **Nextcloud Sync for Obsidian** are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Only stable releases (`x.y.z`) are listed. Pre-release `-beta.N` builds are
published as GitHub [Pre-releases](https://github.com/siosig/obsidian-nextcloudsync/releases)
and folded into the next stable entry.

> A Japanese translation is available at [`CHANGELOG.ja.md`](CHANGELOG.ja.md).

## [1.0.22] - 2027-01-01

### Fixed
- **Files outside the vault are no longer synced.** Opening, editing or deleting a file that is not part of the vault no longer causes sync errors and never sends it to the server. Server entries whose path points outside the vault are ignored. Copies that an earlier version uploaded stay on the server; delete them there if you do not want them.
- **Body edits are no longer lost when the closing frontmatter fence has trailing spaces.** With Obsidian 1.15.1 or earlier, a note whose closing `---` was followed by a space or a tab was split differently from how the app reads it now, and merging such a note could drop body edits without showing a conflict. The plugin now splits frontmatter itself, the same way on every Obsidian version.
- **A failed move to the trash is reported.** When Obsidian cannot move a file to the system trash, the plugin now counts it as an error and tries again at the next sync.

### Changed
- **Phone instructions match current Obsidian.** With Obsidian's **Native interface** on, there is no **Open menu**. Run **Sync now** or **Mirror from remote** from the command palette, or add them to the navigation bar.
- **Updated dependencies.** Libraries and development tools, including those with published security advisories, were updated, and the plugin no longer ships `semver`.
- **Internal cleanup.** The sync code was simplified: unused code is gone, duplicated code is shared, and the largest functions are split into smaller steps. Settings and stored data work as before, so there is nothing to change after the update.

## [1.0.21] - 2026-12-26

### Fixed
- **Sync config folder now shows and hides its rows on the same screen.** Turning **Sync config folder** on did not show the category rows, the community plugin warning, the rows of the synced plugins or **Choose plugins…**, and turning it off left them on screen. Reopening the settings did not help: the rows appeared only after some other change rebuilt the settings screen, or after Obsidian was restarted. Now the rows appear within a second of switching the toggle on and disappear when it is switched off, without reopening the settings or restarting Obsidian. A settings search that is active while you switch keeps its text and is run again against the new rows. Other settings are untouched, so a field you are typing into keeps its focus and its text.

## [1.0.20] - 2026-12-17

### Fixed
- **Large files no longer make the mobile app run out of memory.** The app keeps a whole response in memory, so downloading a large file could make the mobile app run out of memory and close. A new setting, **Maximum request size (MB)**, limits how much one request may carry. On mobile it defaults to 20 MB; on desktop it defaults to `0`, meaning no limit. A file larger than the limit is downloaded 1 MiB at a time into a temporary file. Its length and SHA-256 are checked before it replaces the local file. A file over the limit is uploaded in chunks. Some files over the limit cannot be transferred this way: the server does not answer range requests, the file has no strong ETag, or the destination cannot take chunked uploads (a public-link share or plain WebDAV). These files are skipped rather than fetched in one request, and a manual sync ends with one notice that counts them. If the app stops twice while handling the same version of a file, that version is left out of sync, with a notice, until the file changes. A pane showing a file replaced this way can switch to an empty view.
- **Files skipped by "Maximum file size" now sync once you raise the limit.** Previously, a skipped file could stay unsynced after the limit was raised: when nothing had changed on the server, the next sync ended early without looking at it. Now every sync checks all files while any file is skipped, so the file syncs at the next sync.
- **Dot-prefixed folders are no longer deleted on the server.** Obsidian leaves every path with a dot-prefixed name out of its vault index, so a folder at the top of the vault such as `.config` was read as missing from the disk. The first sync created it from the server; the next sync then queued it for deletion on the server, and the mass-delete safeguard stopped the sync on every run. Now every folder queued for deletion on the server is checked against the disk first, and a folder that is still there is kept. If that check fails for any reason other than "not found", the folder is treated as present, so an I/O error can never cause a deletion. Dot-prefixed paths below a regular folder stay outside the sync scope. There is no setting for this.
- **Protected folders are recognised under every spelling a file system resolves.** The folders the plugin never syncs (`.git`, `.trash` and Obsidian's config folder) were recognised by their exact spelling only. A file system can reach one folder under other names: another letter case, a trailing dot, a Windows short name. A path on the server under such a name is now treated like the folder itself: it is not downloaded, uploaded or deleted, and the tracking an earlier version kept for it is dropped at the start of the next sync. In addition, every place that changes the vault on behalf of the server (file writes, folder creation, removal) now checks the first part of the path against the vault root before it acts, and refuses a name that the file system resolves to a different existing entry. A refused path shows in the error list of the sync status and is refused again in each sync until the server entry is renamed or removed.

## [1.0.19] - 2026-12-06

### Fixed
- **An edit saved while a file is being transferred is no longer lost.** If you saved a note while the plugin was uploading or downloading it, the edit could be left behind or replaced. After an upload, a later sync could skip the newer content, and a change from another device could then overwrite it without a conflict. During a download, the fetched content could overwrite the note you had just saved. Now the plugin checks the local file again right before it writes the remote content: if the note changed in the meantime, it writes nothing and compares the two sides again at the next sync, so your edit is kept or merged as a normal conflict. There is no new setting, and no notice is shown for this check.

## [1.0.18] - 2026-11-21

### Fixed
- **A changed app password applies without a restart.** Selecting another secret for the app password, rewriting the value of the selected secret, or entering the password for the first time after Obsidian started now applies from the next sync. Previously the password read at start-up kept being used, so syncs failed with HTTP 401 until Obsidian or the plugin was restarted. When the password changes, the plugin reconnects so that nothing detected under a failed sign-in is kept. There is no new setting.

## [1.0.17] - 2026-11-14

### Changed
- **Clearer error when the server certificate is not trusted.** When a request fails because the device does not trust the server's certificate (on Android, `Trust anchor for certification path not found`; on desktop, `net::ERR_CERT_AUTHORITY_INVALID`), the failure message now says that no plugin setting can fix this and what to do instead, and points to a new FAQ entry that explains which certificates each platform accepts. Other failures keep their messages, and there is no setting.

## [1.0.16] - 2026-11-13

### Changed
- **Development and test dependencies updated for security advisories.** The build and test tooling (Appium and its Android driver, plus several packages they pull in) moves to versions with the published fixes. These packages are not bundled into the plugin, so the plugin code and sync behaviour are unchanged and there is no setting.

## [1.0.15] - 2026-11-12

### Changed
- **The README now says which servers are supported.** Nextcloud is the only supported server. Other WebDAV servers can connect, but their behaviour is not guaranteed. A server that answers Nextcloud's probes, such as ownCloud, is treated as Nextcloud and does not fall back to plain WebDAV. Only the documentation changes; sync behaviour is the same and there is no setting.

## [1.0.14] - 2026-11-09

### Changed
- **One skipped-file notice, only after a manual sync.** Files over the "Maximum file size" limit used to raise a separate notice for each file, during automatic syncs too. Now a manual sync shows a single notice with the number of skipped files once it finishes. Automatic syncs show nothing and write the count to the log. The notice about plugin files over the limit follows the same rule. The limit setting is read at upload time, so a changed limit applies right away. There is no new setting.

### Fixed
- **The browser sign-in wait is shown correctly.** The "Log in via browser" notice and the setting description said the flow waits up to 3 minutes. The flow has waited up to 20 minutes since 0.7.41, so the text now shows the real limit. Only the wording changes; sign-in behaviour is the same and there is no setting.

## [1.0.13] - 2026-10-27

### Added
- **Sync selected community plugins.** With **Sync config folder** ON, **Choose plugins…** lets each device pick the community plugins to sync; the list is empty by default, so nothing changes until you add one. Only `manifest.json`, `main.js`, `styles.css` and `data.json` of a listed plugin sync, and only between devices that list it. **Dangerous:** syncing a plugin copies its code to your other devices, where Obsidian runs it, so adding one asks for confirmation twice. When the code of an enabled plugin changes, you are asked to restart Obsidian, and its settings (`data.json`) wait until then. Plugins that are desktop-only on mobile, over the size limit, or need a newer Obsidian are skipped on that device. Which plugins are enabled stays local to each device.
- **Creation times are kept across devices.** A downloaded file now keeps the creation time it has on the server instead of getting the time of the sync, and an upload sends the device's creation time to the server. When the device and the server disagree, both are set to the older value on the next sync, without transferring the file again, so files synced before this update are repaired as well. There is no setting. On platforms that cannot set a file's creation time (Linux desktop, for example), the creation time is not changed on that device and syncing works as before. A change of only the creation time can take up to 21 syncs to reach other devices.

### Changed
- **Public link shares are detected as Nextcloud.** A Server URL that points at a Nextcloud public link share (`/public.php/webdav/` or the newer `/public.php/dav/files/<token>/`) is now recognised as Nextcloud, so syncing uses the fast change detection (one listing request and the root-ETag shortcut) instead of walking every folder with a separate request. On a public share, version history and chunked upload stay off because they need the account's own endpoints; large files upload in a single request. A renamed (themed) Nextcloud whose OCS endpoint is blocked is now detected as well. No settings were added.
- **Dependency update and a safer password-secret selection.** The libraries and the build and test toolchain are updated to their latest compatible versions. Clearing the selected password secret in the settings is now stored as "not set", so sign-in falls back to the default secret name exactly as before instead of keeping an invalid value. There is no setting and sync behaviour is unchanged.

### Fixed
- **Large binary files no longer fail to sync.** After a transfer, files that are not merged as text (images, videos, PDFs, archives and so on) are no longer converted to text for the merge base. This removes wasted CPU time and memory, and fixes a sync failure for very large binaries that happened after the file had already been transferred. Markdown and Auto Merge files behave as before. There is no setting.

## [1.0.12] - 2026-10-19

### Changed
- **Downloaded files keep the server's modification time on every device.** A file downloaded from Nextcloud now gets the same modification time as on the server, on mobile as well as on desktop, so "sort by modified time" shows the same order on every device. A merged note (automatic merge, conflict markers, or a resolved conflict) gets the time of the merge, on your device and on the server. A sync that writes no content leaves the time unchanged. There is no new setting.
- **Quieter automatic syncs on mobile.** A sync that you did not start (startup, returning to the app, periodic, or sync-on-edit) no longer shows a toast when nothing was transferred and there are no errors or conflicts, so reopening Obsidian does not leave a notification to dismiss. Errors and conflicts are still reported, and "Sync now" and "Mirror from remote" show their toasts as before. A sync-on-edit toast that could stay on screen is also gone. There is no new setting.
- **Test suite no longer changes the host's kernel settings.** The Android test layer runs its emulated device in a container that used to rewrite kernel settings of the machine running the tests. It is now confined so that a test run leaves the machine as it was. None of this changes the packaged plugin's behavior.

## [1.0.11] - 2026-10-10

### Fixed
- **A sync after "Mirror from remote" no longer re-uploads the vault.** The sync that followed a mirror could treat most notes as conflicts and upload them again, adding a blank line before the closing `---` of the frontmatter. Three things changed. The mirror now saves its sync state when it finishes; it used to stay in memory until the next sync completed, so closing the app in between lost it. A file whose content is identical on both sides is never transferred, whatever the sync state says. And a merge no longer changes the parts of a note that neither side edited. The mirror also creates folders that exist only on the server, so an empty remote folder is no longer deleted by the next sync. Notes that already received the extra blank line are left as they are; they can be restored from the Nextcloud version history.
- **A file "Mirror from remote" could not delete is no longer uploaded.** When the mirror could not move a local-only file or folder to the trash, it used to report success, and the next sync uploaded that file (or created that folder) on the server. The mirror now shows each item it could not delete, with the reason, and counts only what was really deleted. The item stays off the server: the next sync does not upload it and tries the deletion again. A file you edit after the mirror is kept and synced as your edit. A deletion that fails during an ordinary sync is now also retried on the very next sync; it could previously wait for many syncs.

## [1.0.10] - 2026-10-08

### Changed
- **Clearer error when the Server URL subfolder is missing.** If the Server URL ends in a subfolder that does not exist in Nextcloud, the sync used to fail with a bare `HTTP 409 (MKCOL)`. The notice and the Sync Status listing now say that a parent folder is missing and that the subfolder must be created in Nextcloud first (the plugin does not create it). The README explains this too. Sync behavior is unchanged.
- **Development dependency cleanup.** The YAML library used only by the test suite was replaced, so the community-directory review no longer flags it. None of this changes the packaged plugin's behavior.

## [1.0.9] - 2026-10-08

### Added
- **"Sync on file change" now works on mobile.** The watch mode can be turned on in Android and iOS; it stays off by default there. It runs only while Obsidian is open, and any change it misses (the app was backgrounded, the connection dropped) is sent by the next sync, so nothing is lost. When **Sync on Wi-Fi only** is on, the watch pauses on a cellular connection exactly as a full sync does, and the skipped changes — edits, deletions, renames and folder operations alike — are picked up by the next full sync. No new setting was added, and the way Wi-Fi only is judged is unchanged.

### Changed
- **The specification and the design notes are now public.** `docs/spec.md` describes the current behavior in one document and `docs/plan.md` describes the internal design. Comments in the source point to them instead of to the development history.
- **The test suite runs entirely in Docker.** One command runs every layer, including a live Nextcloud, a plain WebDAV server and an Android runtime, and cleans up after itself. One flaky end-to-end test was made deterministic. None of this changes the packaged plugin's behavior.

## [1.0.8] - 2026-09-23

### Fixed
- **`HTTP 423` after a force-resolve or a normal sync gave no indication of why.** When a file was locked on the Nextcloud server side (most commonly a lock left behind by the Nextcloud Text web editor), every failed PUT/DELETE just showed a bare `HTTP 423 (PUT)` with no explanation. The plugin now looks up the lock owner when the server reports one and includes it in the notice and the Sync Status result listing, so you know who or what is holding the file and can act accordingly. No in-app "unlock" action is provided, since the lock's origin can't be confirmed and force-releasing it risks overwriting another session's in-progress edit — see the new README FAQ entry.

## [1.0.7] - 2026-09-18

### Fixed
- **The settings screen recommended upgrading Nextcloud even on servers that already met the recommended version.** As soon as the plugin detected any server version at all, it showed a "a newer server is recommended" banner, regardless of what that version actually was. The plugin already had the logic to check a server against the recommended minimum (Nextcloud Hub 26 / server 33), but the settings screen never called it — it just always showed the banner. Now the banner only appears when the connected server is genuinely below that recommended minimum.

## [1.0.6] - 2026-09-10

### Fixed
- **Notes in a brand-new folder could fail to upload, all of them at once.** Creating a folder with a subfolder and syncing could end with an error on every note inside it, and none of them reaching the server. WebDAV does not create folders on its own, so the plugin makes them as it goes; when several notes needed the same folder at the same moment, they each asked for it to be created at the same moment, and Nextcloud — which locks a folder while it is being made — turned all but one of those requests away. Worse, the plugin took a refused request as proof the folder was there, so for the rest of that sync it never tried again and the uploads kept failing. It now asks for a folder once and lets everyone waiting share the answer, and only counts a folder as created when the server actually says so. Nothing was ever lost: the notes stayed on your device and the next sync picked them up. If a folder genuinely cannot be created, the error now names it instead of reporting a bare failure on the note.
- **Renaming a note into a folder another device had deleted never recovered** — and for anyone syncing to a plain WebDAV server rather than Nextcloud, the same was true of uploading into one. The plugin remembered having created the folder earlier, so it skipped recreating it and the write failed every time. Both now notice that the server disagrees and put the folder back.

## [1.0.5] - 2026-09-10

### Fixed
- **Notes vanished from the server after the plugin moved a folder to the trash.** A follow-up to [#46](https://github.com/siosig/obsidian-nextcloudsync/issues/46), where notes turned up in both the local trash and Nextcloud's own deleted files. Moving a folder to the trash takes its contents with it, but the plugin only forgot the folder itself and kept a record of every note inside. On the next sync that record read as "this note was synced and you have since deleted it here", so the deletion was passed on to the server for real — whatever made the folder go missing could only ever have affected one device, and the plugin turned it into a permanent loss on the server. A trashed folder now forgets everything inside it at the same moment, which means that if the folder should never have been trashed, the next sync simply downloads the notes back.
- **A note the server still had could be deleted without ever being asked about.** The same investigation found a second path with no such check: when a note was gone from a device and also missing from the listing the server sent back, the plugin deleted it outright, on the assumption that a note absent from the listing cannot be on the server either. That report is exactly what showed the assumption to be wrong. The plugin now asks the server about that one note directly before deciding — genuinely gone means there is nothing to delete, present and unchanged means the deletion is passed on as before, and edited on another device in the meantime means the newer version is brought back rather than destroyed. On a healthy connection this costs no extra time, because it replaces the delete request that used to be sent.
- **A listing the server could not answer properly was read as "there is nothing here".** Reported in [#51](https://github.com/siosig/obsidian-nextcloudsync/issues/51), where a fresh sync warned that 588 files appeared deleted on the remote while every one of them was still present and viewable. The plugin only ever checked whether the response arrived with the right status code, never whether the response itself could be read: a reply that arrived cut short, or came back as an error page instead of a listing, parsed to the same thing as a server genuinely reporting an empty folder. Nothing was deleted — the safety limit and the per-file checks caught it, as designed — but the sync could not complete and the warning was alarming and wrong. A response that cannot be made sense of is now treated as a failed attempt to reach the server rather than as the server's answer, and the sync tries again next time.

## [1.0.4] - 2026-09-08

### Fixed
- **Deleting the last note in a Vault never reached your other devices.** Reported in [#50](https://github.com/siosig/obsidian-nextcloudsync/issues/50). When a full sync found the server listing empty, the plugin skipped its "these files are gone from the server, remove them here too" step entirely. If every file it was tracking had been deleted elsewhere — easiest to hit in a small Vault — the notes stayed on disk, and because they also stayed in the plugin's index, the next sync rebuilt the listing from that index and concluded they were still on the server, so it never recovered on its own. The guard dated from before the two protections that actually matter existed, and they subsume it: a limit that refuses a suspiciously large batch of deletions, and a direct check with the server for every single candidate before anything is removed. An empty listing can no longer be a failure in disguise either — a listing that fails now raises an error instead of quietly looking empty.
- **A Vault folder deleted on the server is now put back, not obeyed.** The same investigation found that a missing Vault folder left the Vault in limbo: files were neither uploaded nor removed. A missing folder says nothing about any individual file — a rename, a permissions change or a half-finished migration all look the same — and the folder's remote path is derived from the Vault name by the plugin rather than chosen by the user. The plugin now re-creates the folder and re-uploads the Vault from that device, deleting nothing locally, and only once the server has confirmed the folder really was absent. If it turns out to be present after all, nothing is reset, uploaded or deleted and the next sync tries again.
- **An empty folder was not put back when the Vault folder had to be re-created.** The plugin keeps a note of which folders it has already created on the server, and that note outlived the folder it described, so the MKCOL that would have restored an empty one was skipped as redundant. Files were unaffected because a write into a missing parent fails and that failure already forces a retry; an empty folder has no failing write to trigger it.

### Changed
- **Development toolchain refreshed.** Every dependency that tests, lints or bundles the plugin moved to its current release, along with pnpm, Node and the CI actions. The packaged output is byte-for-byte identical, and nothing in the plugin's own behaviour changed.

## [1.0.3] - 2026-09-03

### Fixed
- **A folder you had just created could be moved to `.trash`, contents and all.** Reported in [#46](https://github.com/siosig/obsidian-nextcloudsync/issues/46). When the plugin creates a folder on the server it immediately records it as synced; if the next full sync's listing then failed to mention that folder, the plugin read it as "deleted on the server" and trashed the local copy. One folder is one deletion, so the mass-delete safety limit never noticed. Files have long refused to delete anything without proof (the server checksum has to match); folders now do the same: before a local folder is trashed, the server is asked directly whether it is really gone, and only a definitive "not found" proceeds. A folder the listing merely omitted is kept and stays tracked. Why the listing omitted it in the reported case is still under investigation; this closes the step that turned that into data loss, whatever the cause.
- **Turning off startup sync no longer stops the sync that runs when you return to the app.** Reported in [#49](https://github.com/siosig/obsidian-nextcloudsync/issues/49) — a regression from 1.0.2. Before that release, setting **Startup sync delay** to `0`, together with the periodic interval and watch mode, gave you a fully manual plugin. The resume-on-return sync added in 1.0.2 ignored that choice. Startup sync and resume sync ask the same question — "the app just became available, should it sync?" — at two different moments, so turning the first off now turns the second off too. No new setting; this restores a state 1.0.1 already had.
- **On a plain WebDAV server, the plugin read its own uploads back as someone else's changes.** After uploading, it recorded a content hash as the file's remote identity. That is right for Nextcloud, which stores the checksum and hands it back, but never matches on a plain WebDAV server, where only an ETag comes back. Every uploaded file then looked remotely changed: a redundant download at best, and — if the file had been edited again since — a conflict resolved against the plugin's own upload, writing a merged body over the user's text. The plugin now reads back what the server actually holds on those servers. Nextcloud is unaffected and makes no extra requests.

### Added
- **Sync now runs when you come back to the app.** Leaving Obsidian in the background on a phone meant nothing synced at all until you opened it again or synced by hand: periodic sync and *Sync on file change* are both off on mobile, because the OS suspends background timers. Returning to the app now triggers one incremental sync. It applies on desktop too, where a machine waking from sleep has the same gap. Repeated app switching costs nothing — a sync only runs if the last one finished more than five minutes ago, and there is no setting to configure.

### Security
- Three transitive development-only dependencies were pinned past their advisories (`fast-uri`, `@xmldom/xmldom`, `browserslist`). None of them ships in the plugin.

## [1.0.2] - 2026-09-02

### Added
- **Sync runs when you come back to the app.** Leaving Obsidian in the background on a phone meant nothing synced at all until you opened it again or synced by hand: periodic sync and *Sync on file change* are both off on mobile, because the OS suspends background timers. Returning to the app now triggers one incremental sync. It applies on desktop too, where a machine waking from sleep has the same gap. Repeated app switching costs nothing — a sync only runs if the last one finished more than five minutes ago, and there is no setting to configure.

### Fixed
- **On a plain WebDAV server, the plugin read its own uploads back as someone else's changes.** After uploading, it recorded a content hash as the file's remote identity. That is right for Nextcloud, which stores the checksum and hands it back, but never matches on a plain WebDAV server, where only an ETag comes back. Every uploaded file then looked remotely changed: a redundant download at best, and — if the file had been edited again since — a conflict resolved against the plugin's own upload, writing a merged body over the user's text. The plugin now reads back what the server actually holds on those servers. Nextcloud is unaffected and makes no extra requests.

## [1.0.1] - 2026-09-01

### Fixed
- **Typing could corrupt the note you were editing.** With **Sync on file change** on, text could vanish, reformat, or fill with conflict-marker blocks while you typed — on a single device, with nothing else touching the server. The plugin was competing with itself: a sync cycle could read the server between a previous cycle's upload and the moment that upload was recorded, conclude the remote had changed, and "resolve" a conflict that never existed by writing a merged body over the file under your cursor. Cycles for one file are now serialized; different files still sync in parallel.
- **Remote changes are no longer written to a file while you are typing in it.** Even a genuine conflict should not rewrite the paragraph under your cursor. Those writes now wait until typing stops, then land. Uploads are unaffected, so **Sync on file change** still propagates your edits as you make them.

## [1.0.0] - 2026-08-31

### Changed
- **Plugin settings are now findable in Obsidian's settings search.** Typing "conflict", "Wi-Fi" or "exclude" into Obsidian's own settings search finds the matching row and jumps to it. None of this plugin's settings appeared there before, because Obsidian builds that index only from the declarative settings API this release adopts.
- **Requires Obsidian `1.13.0` or later** (was `1.11.4`). That API arrived in 1.13.0, and below it the settings screen would come up empty — hence the major version. Obsidian keeps offering `0.7.44` to installs below 1.13.0, so nobody is stranded.
- **Row help is visible on every platform.** 23 settings carried supplementary help — defaults, ranges, units, common mistakes — that only appeared on hover, so on mobile nobody ever saw it. That wording is now part of each row's description. Descriptions are longer; nothing was dropped.
- No settings were added, removed or renamed, and `data.json` is unchanged: existing configurations are read as-is.

## [0.7.44] - 2026-08-29

### Added
- Mobile reaches both manual actions in two taps. Obsidian mobile does not draw a ribbon bar, but it lists every registered ribbon action under **Open menu**, the last item on the navigation bar. **Mirror from remote** now has an icon there, beside **Sync with Nextcloud**, so either action is two taps with nothing to configure — previously the mirror was about six taps deep in the settings tab, because mobile has no status bar to open the Sync Status dialog from.
- Commands for **Open sync status** and **Mirror from remote**, so either can be pinned to the mobile toolbar for a single tap (Settings → Mobile → Manage toolbar options → Add global command) or bound to a hotkey.

### Changed
- Mirror from remote is unchanged in behaviour: every entry point — ribbon, command, Sync Status dialog and settings tab — goes through the same confirmation showing the download and delete counts before anything is written.

## [0.7.43] - 2026-08-27

### Changed
- Internal restructuring of the sync engine, with no user-visible change. The engine was split into focused modules — policy, scanning, session recording, transfer, conflict application, deletion, resolution, directories, watch-mode operations and mirroring — and the decisions it still makes were separated from the file and network operations around them. Syncing, conflict resolution, deletion, folder handling and Mirror from remote behave exactly as before.
- What the restructuring buys is testability. The plugin's test suite grew from 992 to 1,325 cases, and abnormal server responses — a truncated listing, a missing property, an unexpected checksum format — can now be exercised directly instead of only against a live Nextcloud. Every extracted piece was verified by deliberately breaking it and confirming a test caught it.

## [0.7.42] - 2026-08-27

### Fixed
- A WebDAV server that is not Nextcloud was still driven as if it were. The plugin is documented to switch its Nextcloud-only features off and fall back to standard WebDAV in that case, but the fallback only took effect when the connection attempt failed outright — and the probes it uses answer, rather than fail, against an ordinary WebDAV server. Server type is now decided from what the probes answered, so such servers get the standard client, including the folder listing that plain WebDAV servers accept. Connecting to Nextcloud is unchanged.
- A server in maintenance mode did not say so. The maintenance message was swallowed while deciding the server type, so a temporary state surfaced as a generic `HTTP 503` error instead.

## [0.7.41] - 2026-08-23

### Fixed
- Signing in via the browser never completed on Android ([#34](https://github.com/siosig/obsidian-nextcloudsync/issues/34)). Approving the request in the browser put Obsidian in the background, where the system suspends its timers, so the plugin stopped polling for the granted credentials and the login silently stalled. Polling now resumes the moment the app returns to the foreground, and keeps running for the full 20 minutes the server allows.
- An occasional sync failure right after returning to Obsidian. The first read-only WebDAV request issued as the app resumed from the background could time out even though the connection was fine a moment later. Read-only requests are now retried on a transient timeout instead of surfacing as a sync failure.
- An error was written to the Nextcloud server log on every plugin load ([#37](https://github.com/siosig/obsidian-nextcloudsync/issues/37)). The plugin issued a `sync-collection` REPORT, which Nextcloud's file storage does not implement, and the server logged the rejection as an ERROR with a stack trace. That request is no longer sent at all; syncing is unaffected and only the server log is quieter.

## [0.7.40] - 2026-08-18

### Fixed
- A note open in a background (inactive) tab could still be closed by a sync ([#32](https://github.com/siosig/obsidian-nextcloudsync/issues/32)). The in-place update added in 0.7.30 recognised an open file only through its loaded view, but since Obsidian 1.7.2 a background tab carries a placeholder view instead, so such notes were replaced on disk and the tab jumped back to the previously viewed note. Background tabs are now updated in place as well, for both notes and binary attachments.

### Security
- Closed the remaining advisories against the development and test dependencies by removing `extract-zip` from the tree (via `@puppeteer/browsers` 3.x) and pinning `deepmerge-ts` to 8.x. These are build- and test-time packages only; the runtime dependencies are unchanged.

## [0.7.39] - 2026-08-07

### Security
- Closed every outstanding advisory against the development and test dependencies by pinning patched versions of `undici`, `ip-address`, `fast-uri`, `brace-expansion` and `diff`. These are build- and test-time packages only; the runtime dependencies are unchanged and the released `main.js` is byte-for-byte identical to 0.7.38, so there is no change in behaviour.

## [0.7.38] - 2026-08-01

### Fixed
- On iOS, files and folders whose names contain a space failed to sync ([#25](https://github.com/siosig/obsidian-nextcloudsync/issues/25)). Every path with a space in it came back as HTTP 404, so those notes never synced at all. Version 0.7.33 had stopped URL-encoding paths on iOS to fix a different problem; that turned out to be the wrong call, and encoding is now done the same way on every platform.
- A Server URL ending in a folder whose name contains a space or non-Latin characters is now encoded correctly, while one you pasted already encoded is left untouched.

### Added
- The debug log now names every file that failed. A failed sync used to log only the number of errors, which made it impossible to tell which files were affected. Each failure is listed with its path, and network errors say which operation failed (for example `HTTP 404 (GET)`).

## [0.7.37] - 2026-07-30

### Fixed
- "Sync on file change" uploaded an edited note without first checking the server, so an edit made on another device since the last sync was replaced with no conflict, no merge and no notice ([#23](https://github.com/siosig/obsidian-nextcloudsync/issues/23)). That path now reads the file's current remote state and runs the same conflict resolution a full sync uses, so both sides survive (Markdown is merged). A local delete no longer removes a copy another device just edited — it is restored instead.
- A file was downloaded again immediately after being uploaded: the sync state kept the pre-upload remote identifier, so the next sync always classified it as "changed on the server".

### Added
- Automatic conflict resolutions are now reported. Background syncs stay silent for ordinary uploads and downloads, but a merge, conflict markers, or a resolution that had to pick one side is surfaced.

## [0.7.36] - 2026-07-27

### Security
- Bumped `js-yaml` to 5.2.2, fixing [GHSA-pm4m-ph32-ghv5](https://github.com/nodeca/js-yaml/security/advisories/GHSA-pm4m-ph32-ghv5) (exponential parsing time in flow collections).
- Pinned the transitive `fast-uri` copy to a patched version, fixing [GHSA-4c8g-83qw-93j6](https://github.com/advisories/GHSA-4c8g-83qw-93j6) and [GHSA-v2hh-gcrm-f6hx](https://github.com/advisories/GHSA-v2hh-gcrm-f6hx) (host confusion).
- Pinned the transitive `fast-xml-parser` copy to a patched version, fixing [GHSA-8r6m-32jq-jx6q](https://github.com/advisories/GHSA-8r6m-32jq-jx6q) (entity-expansion limits reset by repeated DOCTYPE declarations).
- Pinned the transitive `tar` copy to a patched version, fixing [GHSA-w8wr-v893-vjvp](https://github.com/advisories/GHSA-w8wr-v893-vjvp) (process crash via PAX numeric path type confusion).
- All four are development-only dependencies used by the test and lint tooling, not bundled into the plugin; no user-visible behavior change.

## [0.7.35] - 2026-07-27

### Fixed
- **A note that exists on two devices is no longer silently overwritten** — when a file existed both locally and on the server but the plugin had no synced record of it (for example the same note was created independently on two devices), the sync treated it as a remote-only change and downloaded straight over the local file, losing the local edit without reporting a conflict. Such files are now resolved as a real conflict — Markdown is merged, so both sides survive — exactly like the first-ever sync already did. If both copies are byte-identical the plugin just records them as in sync, with no transfer at all ([#23](https://github.com/siosig/obsidian-nextcloudsync/issues/23)).
- **A merge whose upload failed is no longer stranded** — if the network dropped while pushing a merged file, the next sync could read the file as already converged and never retry, so the merged result stayed on that device and never reached the others. The retry now happens on the next sync.

## [0.7.34] - 2026-07-22

### Security
- Bumped `js-yaml` to 5.2.1, fixing [GHSA-724g-mxrg-4qvm](https://github.com/nodeca/js-yaml/security/advisories/GHSA-724g-mxrg-4qvm) (quadratic-complexity DoS via `!!omap`).
- Pinned transitive `brace-expansion` copies (pulled in by three different `minimatch` major lines) to their patched versions, fixing [GHSA-3jxr-9vmj-r5cp](https://github.com/juliangruber/brace-expansion/security/advisories/GHSA-3jxr-9vmj-r5cp) (exponential-time DoS).
- Both are development-only dependencies used by the test/lint tooling, not bundled into the plugin; no user-visible behavior change.

## [0.7.33] - 2026-07-18

### Fixed
- Avoid double-encoding remote URLs on iOS — the iOS WebDAV client was percent-encoding paths that `requestUrl` already encodes internally, corrupting URLs containing spaces or other special characters. Encoding is now skipped on iOS while remaining unchanged on desktop and Android.
- Sync status: less redundant "Recent activity" list — the per-run separator (`— sync HH:MM —`) is now only shown when a run synced more than one file. A single-file run no longer repeats the same timestamp on both the separator and the row below it.

### Changed
- Internal: lint gate resynced with the Obsidian reviewer — bumped `eslint-plugin-obsidianmd` to the version the Obsidian community-directory reviewer uses and fixed the resulting `createEl`-shortcut warnings. No user-visible behavior change.

## [0.7.32] - 2026-07-16

### Added
- **Sync button in the ribbon** — a "Sync with Nextcloud" ribbon icon now triggers a manual sync in one click. On mobile, Obsidian shows ribbon icons inside the hamburger menu, so you can start a sync without opening the command palette or the plugin settings ([#19](https://github.com/siosig/obsidian-nextcloudsync/issues/19)). It runs the exact same "Sync now" action; the command and the settings button are unchanged.

## [0.7.31] - 2026-07-14

### Added
- Mirror from remote is now reachable from the Sync status dialog: a **Mirror from remote** button sits next to **Sync now**, opening the same confirmation (download/delete counts) and running the exact same action as the existing Settings → Maintenance button — just a second, more convenient entry point. The Settings button is unchanged.

### Changed
- Internal: stricter coding-rule enforcement in the merge engine (no user-visible behavior change). `any` types and stray `console.log` calls are now blocked by lint rules instead of relying on manual review, and one merge-strategy dependency was switched from a CommonJS require to a standard ES module import (verified against the full test suite, including a real Nextcloud server run).

## [0.7.30] - 2026-07-12

### Fixed
- Background sync no longer closes the note you're editing. When a sync (automatic or "Sync now") applied a remote change to a file you had open, the note's view used to disappear, leaving an empty pane until you reopened it. Files that are currently open are now updated in place instead, so your view stays put and simply shows the latest content.

## [0.7.29] - 2026-07-09

### Added
- The mass-delete safety breaker now records every skipped path in full (no cap), instead of only a count.
- Clicking a mass-delete breaker error in the sync status dialog opens a full report note listing every skipped path, instead of a capped inline preview.
- The directory mass-delete breaker gained a single "Use remote" / "Use local" action to resolve every skipped directory at once.

### Fixed
- Clicking a mass-delete breaker error row used to be able to create an empty note named after the error label; it now opens the report note instead.

## [0.7.28] - 2026-07-08

### Fixed
- The plugin dropped out of the community plugin directory because the previous release's automated review failed: the Obsidian reviewer disallows disabling its `sentence-case` UI-text rule, and a rule-suppressing comment had been used to work around a false positive on the literal folder name `.git`. Fixed the actual cause instead of suppressing the check — the rule's brand list forces "git" to "Git" wherever it appears, which is wrong for a real, always-lowercase filesystem folder name; the brand override no longer includes it. No user-facing behavior changes.

## [0.7.27] - 2026-07-07

### Fixed
- `.git` and `.trash` folders are never synced anymore. Obsidian's local trash folder (`.trash`) and a repository's `.git` folder were being uploaded and pulled to every device — syncing `.trash` cluttered every device's trash and churned against the plugin's own delete-to-trash behaviour, and syncing `.git` piece by piece can corrupt the repository. Both are now permanently excluded regardless of your *Excluded folders* list, matching what the settings screen already stated. This is a targeted exclusion: other dot-folders at your vault root (for example `.archive/`) keep syncing as before. Already-uploaded `.trash`/`.git` copies on the server are left alone (not deleted); remove them there manually if you want.

## [0.7.26] - 2026-07-06

### Fixed
- Fixed a sync that could get stuck on "A sync is already in progress" forever: if the very first step (connecting to the server and reading its capabilities) failed, the engine stayed flagged as "sync in progress" and swallowed the error, so every later sync was skipped — and a restart didn't help because the startup sync hit the same failing step. That connection step is now inside the error handling, so the failure surfaces and the engine recovers for the next attempt.
- The **Network timeout** setting now actually applies to requests. It was never wired in, so a server that accepted the connection but never responded could hang a sync indefinitely (and lock the engine as above). Every WebDAV request is now bounded by the configured timeout (default 30s; 0 = unbounded), and a stalled request fails so the next sync retries.
- A source-wide audit fixed a batch of data-safety failure paths where one failed step could silently lose or resurrect content: a clean merge whose upload fails stays flagged; a file/folder is untracked only when the remote delete truly succeeds; an interrupted atomic write never loses both the old and new content; large (chunked) uploads honour the same optimistic-concurrency check as small ones; a mid-sync crash recovers the on-disk state instead of restarting empty; and empty-base merges no longer fuse two independent edits into one corrupted line. Also added double-click guards on force-resolve / restore, and mobile watch-mode is now disabled at runtime.

## [0.7.25] - 2026-07-06

### Fixed
- Fixed a permanently stuck sync caused by client-side caching: a file could keep failing to sync forever (even across restarts and manual "Sync now" / "Use remote" attempts) if the app's own network cache had ever stored a bad, incomplete response for it. Every request now explicitly disables that caching, so a bad response is never replayed and the next sync always reaches the server for a fresh answer.

### Changed
- Troubleshooting logging is redesigned into one findable file: enabling **Debug → Enable logging** now writes a single per-device file, `nextcloud-debug_<device>.txt`, at the vault root (the old two separate log files are merged). Turning it on immediately shows a notice naming the exact file and reminding you that Obsidian hides `.txt` unless **Settings → Files & Links → Detect all file extensions** is on (you can also open it via your OS or Nextcloud). A failed log write now surfaces a notice instead of being silent.

## [0.7.24] - 2026-07-05

### Added
- Frontmatter now has its own conflict strategy, independent of the body: a `.md` file's frontmatter block and body are resolved separately, with a new **Frontmatter strategy** setting (default: merge) covering the frontmatter and the existing file-type merge strategy still covering the body.
- Two-level conflict resolution: when the primary strategy (frontmatter / auto-merge / other-file) can't fully resolve a clash, the remaining conflicting region or field falls back to a second, explicit **Conflict strategy** (default: conflict markers) instead of an all-or-nothing decision.
- **Mirror from remote** now opens a progress dialog immediately and shows live progress through every stage (reading the remote, comparing, then downloading/deleting) instead of appearing frozen.
- The mass-delete safety limit is now configurable under a new **Advanced (use with caution)** section: `-1` = automatic (the safe default), `0` = no limit, or a fixed number.

## [0.7.23] - 2026-07-04

### Fixed
- The **Sync interval** slider now reads honestly on mobile. Periodic auto-sync never runs on mobile (the OS suspends background timers), yet the slider still showed the desktop default of 15 minutes while greyed out, as if a timed sync were active. On a fresh mobile install the interval now defaults to 0 (manual only), so the disabled slider matches actual behavior. Desktop is unchanged, and any interval already set is preserved.

## [0.7.22] - 2026-07-04

### Added
- Folder changes now propagate instantly in watch mode. With **Sync on file change** on, creating, deleting, or renaming a folder is pushed to the server right away (create → the folder is made, delete → moved to the trash, rename → moved), matching the behavior files already had. The status bar shows when a change is being pushed, and the setting description now correctly states that it covers files *and* folders across create/edit/delete/rename (desktop only).
- New **Mirror from remote** maintenance action under **Settings → Maintenance** that forces this device's vault to exactly match the remote: it downloads everything the remote has and moves local files and folders the remote no longer has to the Obsidian trash (recoverable). A confirmation first shows how many files will be downloaded and deleted; unsynced local changes are discarded. It bypasses the mass-delete safety limit (you have explicitly declared the remote authoritative) but aborts without deleting anything if the remote listing can't be fully read — handy for making a device follow the remote after migrating from another sync tool.

## [0.7.21] - 2026-07-04

### Added
- Bulk force-resolution in the Sync status dialog: pick a strategy (Use remote / Use local / Latest modified / Biggest size) once and apply it to every listed conflict at once, instead of clearing them one dropdown at a time. Ties (equal modification time / size) are left untouched and failures stay conflicted, so nothing is silently lost.

### Fixed
- Frontmatter (YAML properties) conflicts are now resolved as structured data, never as text. Conflict markers (`<<<<<<<` / `>>>>>>>`) can no longer land inside a note's `---` block (which used to break Obsidian's Properties and re-nest on the next sync). List fields (tags, aliases, related) merge as a true 3-way set: a tag deleted on one device is actually removed instead of resurrecting, near-duplicate spellings (`#tag` vs `tag`) collapse to one, and out-of-band changes made by server-side tools propagate correctly.
- "Use remote" / "Use local" / "Latest modified" / "Biggest size" force-resolution now recovers a genuine marker-free version. When a text conflict wrote merge markers into a note, force-resolving from the Sync status dialog used to re-sync the marker-filled content while only clearing the warning; the plugin now snapshots both clean sides at conflict time and clears the conflict only once the note is actually clean.

## [0.7.20] - 2026-07-02

### Fixed
- Conflicts caused by a leftover conflict-marker line (a lone `<<<<<<< LOCAL` or `>>>>>>> REMOTE` from an incomplete manual resolution) no longer dead-lock. Such a file used to re-conflict on every sync forever because it was held without ever being pushed; it is now merged normally, converges, and removes the stray marker from both local and remote (self-heal). Complete marker sets and nested markers are still held as before.

### Added
- Per-file force resolution in the Sync status dialog: each conflicted file gets a dropdown (Use remote / Use local / Latest modified / Biggest size) and an Apply button that resolves it immediately. Ties (equal modification time / size) do nothing; failures leave the file conflicted.

## [0.7.19] - 2026-07-01

### Changed
- Frontmatter merge is now semantic: array fields (`tags`, `aliases`, `related`, …) are union-merged across devices with deduplication; scalar fields (`title`, `status`, …) are resolved by 3-way comparison — a one-sided change auto-resolves, a true conflict is decided by a new configurable policy (latest-modified / remote-wins / local-wins, default: latest-modified). Notes without frontmatter are unaffected. The policy is exposed as "Frontmatter scalar conflict [experimental]" in the Conflict Resolution section of settings.

## [0.7.18] - 2026-06-30

### Fixed
- Conflict merges are now more accurate: when the same note is edited on two devices, the plugin uses the last-synced version as a true 3-way merge base, so automatic merges are cleaner and lose fewer edits.
- Stopped a re-entrancy loop where existing conflict markers were re-merged on every sync, which previously made affected notes grow without bound.
- A no-op "tie" no longer short-circuits a needed re-sync via the root-ETag fast path, closing a path that could drop changes.

## [0.7.17] - 2026-06-30

### Fixed
- On phones, the editable number box added beside each settings slider in 0.7.16 expanded to the full row and pushed the slider off-screen. It is now pinned to a compact width so both the number box and the slider stay visible and usable.

## [0.7.16] - 2026-06-30

### Changed
- Conflict resolution is now chosen per file type. The three former settings (auto-merge toggle, frontmatter conflict strategy, merge-failure policy) collapse into an **Auto merge file types** list plus an **Auto merge file strategy** and an **Other file strategy**. Each strategy is one of Merge (3-way), Latest modified, Biggest size, Local wins, or Remote wins; every conflict is always decided (no hold/error mode). A size/mtime tie is left untouched and re-evaluated next sync. Old settings migrate automatically and the obsolete keys are pruned.
- Under the Merge strategy, a non-text (binary) file is left untouched and flagged instead of having conflict markers written into it, and an expansion guard downgrades a merge that would duplicate content (a rare empty-base reconcile bug) to a conflict rather than writing the corrupted result.

### Added
- Every numeric settings slider now has an editable number box beside it, so an exact value can be typed with the keyboard. Out-of-range values are clamped, invalid entries revert to the previous value, and the box and slider stay in sync.

## [0.7.15] - 2026-06-29

### Changed
- The "Maximum file size" setting now applies to downloads as well as uploads. A remote file larger than the limit is skipped before it is fetched — using the size the server advertises in PROPFIND (`getcontentlength`) as the source of truth — so a large note can no longer crash the app by being buffered into memory on mobile (issue #8). The skip is non-destructive and self-healing: raising the limit lets the next sync download the file normally.

## [0.7.14] - 2026-06-27

### Fixed
- Fixed slider value truncation on mobile: multi-digit values such as "15" or "30" were clipped to ".." on narrow screens. The value label now uses `flex-shrink: 0; white-space: nowrap` so it stays fully visible at all screen widths.

## [0.7.13] - 2026-06-27

### Changed
- Folded the separate *Sync on startup* toggle into the *Startup sync delay* slider: `0` now means no startup sync and `1`–`10` s sets the delay. Revised the numeric slider ranges and steps so *Sync interval* steps in 4-minute increments (0–60, where 0 = manual only) and *Network concurrency* runs 0–60 in steps of 4 (0 behaves as 1).

### Migration
- Existing settings are preserved automatically on upgrade: an install that previously had startup sync turned off keeps it off (delay collapses to 0).

## [0.7.12] - 2026-06-27

### Changed
- Removed five low-value settings from the UI and pinned each to its best fixed behavior: file locking is always off (an always-on `If-Match` precondition provides lost-update safety without LOCK/UNLOCK round trips), chunked upload is always on, the chunk threshold is platform-derived (50 MB on desktop, 20 MB on mobile), max conflict regions is always unlimited, and *Compare with remote* is always available in the explorer menu and command.

### Migration
- Any custom values previously saved for these five settings are cleaned up automatically on upgrade, so every install follows the same single path.

## [0.7.11] - 2026-06-26

### Changed
- Debug settings reduced to a single toggle: the Device name and Log folder fields were removed, leaving only *Enable logging (troubleshooting)*. The device name is now derived automatically and logs always go to the vault root (sync log records all operations, debug log is verbose).

### Migration
- Any custom device name or log folder previously set is reset to the automatic/vault-root defaults on upgrade, so every install follows the same path. Log files already written to a previous custom folder are left in place.

## [0.7.10] - 2026-06-26

### Added
- User-configurable excluded folders: specify folder paths to skip during sync
- Inline autocomplete suggestions when adding excluded folder paths
- Selectable conflict-failure policy: choose between `mark` (conflict markers), `keep-local`, `keep-remote`, or `revert` when auto-merge fails
- Compare with remote command now available on mobile (vertical diff layout)
- Startup sync toggle for mobile devices

### Changed
- Config-folder sync reorganised into two categories: **Bookmarks** and **Others**
- All sync settings are now user-editable in the Settings UI; `DEFAULT_SETTINGS` is the single source of truth. A new **Debug** section groups device name, log folder, and the logging toggle.

## [0.7.9] - 2026-06-25

- **Fix: notes with very long names failed to sync onto Android** — a file whose own name was within the filesystem's 255-byte per-component limit could still fail to download with a `FILE_NOTCREATED` error, because the temporary file used during the atomic write appended an 18-byte suffix that pushed the temporary name over the limit (Japanese titles, at 3 bytes per character, hit this around 80 characters). The temporary file now uses a short, fixed-length hashed name in the target's own directory, so its length no longer depends on the target name and any note whose own name fits is written reliably (the rename stays atomic). A name that genuinely exceeds 255 bytes — unavoidable at the OS level — is now reported as a clear "file name too long (N bytes / max 255)" message instead of an opaque error.

## [0.7.8] - 2026-06-23

- **Fix: regression where downloads were refused on mobile** — the download safety guard added in 0.7.7 compared the received `arrayBuffer.byteLength` against the server-advertised `getcontentlength` and rejected any mismatch. On iOS, Obsidian's `requestUrl` reports a byte length that legitimately differs from the server's content-length (verified against the live server: PROPFIND == GET Content-Length == actual bytes are all consistent; only the client count differs, scaling with multi-byte content), so legitimate downloads were refused and remote→local sync stalled. The guard now only rejects a genuinely empty (0-byte) body for a file advertised as non-empty. Write-back verification (size of what was just written) is unaffected.
- **Fix: Sync Status filter readability on mobile** — the per-status filter is rendered as a full-width set of chips with a clear selected state instead of cramped, overlapping checkboxes.

## [0.7.7] - 2026-06-23

- **Multi-device data-safety hardening** — several rare cross-device edge cases that could lose or strand changes are fixed: (1) a file edited or created inside a folder another device had deleted now syncs reliably instead of failing repeatedly with HTTP 404 (a stale "already-created directory" cache no longer defeats the reactive folder re-creation); (2) the mass-deletion safety brake now records an error so the unchanged-sync fast path is disarmed and "re-sync to retry" actually re-evaluates; (3) a misbehaving server that advertises a non-empty file but returns an empty/truncated body is refused instead of overwriting the local copy (legitimately emptied files still sync — zero false positives), and local writes are size-verified after saving to catch truncation/corruption.
- **Expanded automated testing** — a new live two-device end-to-end suite checks many cross-device scenarios (deletes, renames, concurrent edits, every conflict-policy combination) for data loss, endless re-syncing, and one-way sync gaps.

## [0.7.6] - 2026-06-23

- **Fix: a rare multi-device data-loss case is closed** — when a conflict was left unresolved (the "error" failure policy) and the remote was otherwise unchanged, the next sync could silently overwrite the other device's edit with the local copy via the unchanged-sync fast path introduced in 0.7.5. The fast path now disarms itself after any sync that leaves a conflict, error, or pending retry, so an unresolved remote change is always re-detected instead of being lost.

## [0.7.5] - 2026-06-23

- **Faster unchanged syncs on Nextcloud** — when the vault's remote contents have not changed since the last scan, the sync now skips the full remote directory listing and reuses cached state, detected via the root folder's ETag. Measured on a real server, an unchanged sync drops from two large directory listings to a single tiny request. Correctness is unaffected: any remote change is still picked up on the next sync, and the optimization only applies to Nextcloud (plain WebDAV is unchanged).
- **Security maintenance** — patched vulnerable build/test-only dependencies (no change to the shipped plugin).

## [0.7.4] - 2026-06-22

- **Dependency updates** — dev dependencies bumped to their latest versions: `@types/node` 25→26, `eslint` 10.4→10.5, `typescript-eslint` 8.60→8.61. No user-facing behaviour changes.

## [0.7.3] - 2026-06-21

- **Empty directories now sync correctly** — directories are treated as first-class entities alongside files. An empty folder created on one device now propagates to the remote and to every other device. A folder that is emptied and deleted on one device is now pruned from the remote and from every other device — fixing the long-standing bug where empty year folders like `2011/` lingered on the remote after all their files were deleted.

## [0.7.2] - 2026-06-21

- **Settings tooltips now appear anywhere on the row** — the hover tooltips added for every settings row previously attached only to the short bold title, so hovering the long description (where you actually read) showed nothing and the tooltips looked broken. They now label the whole row and appear on hover across it. The Server URL description still spells out the required full WebDAV endpoint (`https://<host>/remote.php/dav/files/<user>/`) so entering only a host no longer fails with an HTTP 405, and the sign-in area leads with "Log in via browser" with a clear divider before the manual Username/App password fields.
- **The conflict-region limit now applies to body text, not just frontmatter** — body merge conflicts are now counted with diff3, so exceeding your "max conflict regions" setting routes the file to your conflict-failure policy instead of always auto-merging. The default (`0` = unlimited) keeps the existing auto-merge behaviour.
- **Consistent 24-hour clock in the Sync Status dialog** — the last-session summary now shows `HH:mm` (date-prefixed across midnight), matching the per-entry rows, instead of a locale-dependent time.

## [0.7.1] - 2026-06-21

- **Fix: the plugin's own log files no longer error or churn during sync** — a per-device debug/sync log written *while* a sync runs raced its own write and reported "Destination file already exists!" every sync. The plugin now keeps a log file out of sync only while that log's output toggle is ON.
- **Frontmatter conflicts are now detected instead of silently merged** — a bug in the three-way merge made diverging YAML frontmatter merge silently even when conflict markers were requested. Conflicting frontmatter is now surfaced according to your conflict policy.
- **Reliable first upload into new folders on Nextcloud** — Nextcloud returns 404 (not the standard WebDAV 409) when a file's parent folder does not exist yet. The plugin now creates the missing folders and retries, so the first sync from a fresh device — or into a deep new path — no longer fails.
- **Fewer redundant server round-trips** — when a server does not support the incremental sync-collection report, the plugin now detects this once and goes straight to a full scan instead of retrying it on every sync.

## [0.7.0] - 2026-06-20

- **Faster mobile sync via Vault-cache enumeration** — local scanning now reads Obsidian's in-memory file index (`Vault.getFiles`) instead of making per-file native filesystem calls, removing the O(N) bridge round-trips that made sync slow on mobile. The initial scan also hashes only the files that actually need a checksum comparison, and network concurrency now scales with device memory uniformly across desktop and mobile (no platform-specific branch). Dot paths that `Vault.getFiles` omits are re-enumerated so they keep syncing.

## [0.6.1] - 2026-06-20

- **New "Reset vault index" maintenance action** — a new **Settings → Maintenance** section adds a button that clears this device's sync tracking index back to its first-install state (behind a confirmation), so the next sync re-scans everything from scratch. No Vault or remote files are deleted, and an in-progress sync is aborted first. The existing **Last session summary** entry now lives in this Maintenance section too.
- **First sync no longer shows a preview/approval step** — the initial-sync "dry run" confirmation modal has been removed; the first sync now scans and applies its plan directly. The reset action's confirmation is the deliberate point at which a full re-scan is acknowledged.

## [0.6.0] - 2026-06-20

- **Much faster sync — mobile/Android no longer stalls** — change detection now uses a stat signature recorded *as written* instead of relying on setting the modification time (a no-op on mobile), so a re-sync no longer re-reads and re-hashes the whole vault; the first sync no longer hashes the vault twice; transfers run with bounded parallelism capped by a memory-safe byte budget; file locking now defaults off with an `If-Match` optimistic-concurrency guard (fewer round trips, still no lost updates); and large server listings no longer freeze the UI.
- **Sync Status dialog reachable on mobile, grouped by sync run** — the settings **Last session summary** button opens the full Sync Status dialog on both desktop and mobile. Recent activity is grouped by sync run, each group headed by a separator showing that run's start time in 24-hour format, and your status-filter selection is remembered across restarts.

## [0.5.0] - 2026-06-20

- **Selective `.obsidian` config folder sync** — opt in via **Sync config folder** in settings to sync chosen categories of the Obsidian config folder across devices: Appearance, Themes & snippets, Hotkeys, Core plugin settings, and Bookmarks (each its own toggle, modelled on Obsidian native Sync). Off by default — notes still sync as before. **Community plugins (`.obsidian/plugins/`) and the plugin's own sync-state database are never synced** (executable code / device-specific state). Config files conflict-resolve by newest-wins so they are never corrupted with conflict markers. The previous standalone **Sync bookmarks** setting migrates automatically into the Bookmarks category, so existing bookmark-sync users keep working with no change. Resolves [#1](https://github.com/siosig/obsidian-nextcloudsync/issues/1).

## [0.4.1] - 2026-06-20

- **Log files are now created even when the log folder does not exist yet** — fixes a bug where, if the configured log folder (e.g. `_logs`) did not already exist, the per-device sync and debug logs were silently never written. The plugin now creates the parent folder before the first write.

## [0.4.0] - 2026-06-20

- **Filter the sync-status dialog by status** — the status dialog gained a checkbox row (Uploaded, Downloaded, Deleted, Merged, Conflicted, Local wins, Remote wins, Error) so you can focus on, say, only conflicts.
- **Compare a file with its remote version** — opt in via "Compare with remote (explorer menu)" in settings, then right-click any file in the explorer to open a popup comparing local vs remote modification time, checksum (with a match/mismatch badge), and a line diff. Resolve the difference there with **push** or **pull**, each behind a confirmation.
- **Files that differ between local and remote now always reconcile** — fixes a case where, on servers that return no content checksum (ETag fallback), a note could differ between this device and the server yet never sync; such a file is now detected and reconciled through normal conflict resolution.
- **Plain-text log files now use a .txt extension** — per-device sync and debug logs are plain text, so they use a `.txt` extension to avoid being rendered as Markdown. Existing `.md` log files are left untouched.
- **Internal refactor & documentation alignment** — brings the code in line with the official Obsidian developer guidelines: vault watchers and engine init are deferred to `onLayoutReady`, local paths are normalized at the IO boundary, modal titles use the native title bar, and the diff/error styling follows your theme's colors.

## [0.3.1] - 2026-06-19

- **Maintenance release (requires Obsidian 1.11.4+)** — no functional changes. Restores the community-directory listing by fixing an internal lint issue (an undescribed ESLint directive) that failed the 0.3.0 automated review, and re-enables the repository's git hooks so the pre-push gate mirrors the directory reviewer.

## [0.3.0] - 2026-06-19

- **Reorganized settings into four sections** — settings are grouped under **Nextcloud**, **Sync**, **Merge**, and **Debug** headings instead of one long flat list. "Max conflict regions" now shows its numeric value beside the slider and defaults to **0 = unlimited** (the region-count circuit-breaker no longer forces conflict markers by default).
- **Per-device logging** — two opt-in logs written to a folder you pick (a fuzzy folder picker; defaults to the vault root) and named per device so multiple devices never overwrite one another:
  - **Sync log** (`nextcloud-sync_sync_<device>.txt`) — one appended block per sync with the plugin version and all merge-related settings in the header, then one line per operation showing the marker, path, and local/remote checksums and sizes. A level switch records *important events only* (conflicts, merges, side-wins, errors) or *all operations*.
  - **Debug log** (`nextcloud-sync_debug_<device>.txt`) — a timestamped diagnostic log with selectable verbosity (error / debug / verbose), the plugin version, and a snapshot of all settings. Replaces the old single vault-root debug file; the legacy "Debug mode" toggle migrates automatically.
- **Stuck conflict count fixed** — a file that was once flagged as conflicted but has since converged (identical on both sides) now clears its flag on the next sync, so the conflict count no longer stays stuck at a non-zero number.
- **No telemetry** — the plugin collects no usage data, analytics, or crash reports; the only network traffic is the sync with your own server. Obsolete settings from earlier builds are also pruned from `data.json` on load.

## [0.2.10] - 2026-06-17

- **Clearer conflict reporting** — the sync-status dialog and summary now distinguish between two outcomes: **merged** (the file was auto-merged cleanly) and **conflicted** (conflict markers were left in the file). Previously both were lumped under a single "conflict" count, making it hard to tell whether action was needed.

## [0.2.9] - 2026-06-16

- **Passes Obsidian's automated store review** — inline styling moved to CSS classes and UI text to sentence case, clearing the Community-plugins automated checks that had delisted the entry.

## [0.2.8] - 2026-06-16

- **Installs on more setups** — the minimum required Obsidian version was corrected down to `1.11.4` (the true minimum the plugin needs), instead of effectively requiring only the very latest release.

## [0.2.7] - 2026-06-16

- **Manual "Sync now" button and live 24-hour activity** — the sync-status dialog gained a **Sync now** button at the top, a scrollable **last-24h activity history** (one compact, icon-led line per file), and now applies a changed auto-sync interval immediately without needing a reload.

## [0.2.6] - 2026-06-11

- **Watch-mode self-feedback loop fixed** — the plugin's own writes (downloads, merged conflicts) are no longer re-detected as user edits, eliminating spurious re-uploads, error storms, and unintended remote deletes when "Sync on file change" is enabled.
- **One failing file no longer aborts the sync** — a per-file error (e.g. a server-side 403) is recorded and the rest of the session continues; network errors are still queued for retry with backoff.
- **Error details in the sync-status dialog** — clicking the status bar now also shows an "Errors in last sync" list (one row per failed file, clickable to open it) instead of only an opaque error count.
- **State database saves are serialized** — concurrent watch-mode syncs can no longer race each other into a corrupted or missing sync-state file.

## [0.2.5] - 2026-06-11

- **Remote-deletion scope guard (security hardening)** — server-reported deletions are validated against the sync scope before being applied, so a malicious or compromised server can no longer make the client delete files outside the synced folder (e.g. under `.obsidian/`).

## [0.2.4] - 2026-06-10

- **Sturdier downloads** — the parent folder is created before each atomic write, and per-file non-network errors no longer stop the remaining files from syncing.

## [0.2.2] - 2026-06-09

- **Conflict-resolution policy** — choose what happens when a conflict can't be cleanly auto-merged: leave both sides untouched and retry (**Error**, the default), keep **Local**, keep **Remote**, or embed **conflict markers**. Configurable in settings.
- **Merge limited to text files** — only configurable extensions (default `md`, `txt`) are ever text-merged. Other files (images, PDFs, binaries) are never merged, so conflict markers can no longer corrupt them. The default conflict outcome changed from embedding `<<<<<<<` markers to **Error** (skip and retry on the next sync).

## [0.2.0] - 2026-06-09

Initial public releases (0.2.0 – 0.2.1) of the Nextcloud-specific sync engine:

- **Reliable cross-device deletions** — deleting a file on one device now propagates correctly instead of the file reappearing on the next sync (sync-token handling fixed, with content-verified, recoverable deletions and a mass-deletion safety guard).
- **Auto-merged conflicts now reach the server** — a merged conflict is uploaded so all devices converge, instead of the same conflict re-appearing every sync.
- **Mobile diagnostics** — the debug log writes a per-device `nextcloud-sync_debug_<device>.txt` on mobile too, and "Sync now" shows a result notice.
- **Mobile (iOS / Android) support** — the plugin now runs on mobile, with platform-aware behavior so desktop is unchanged.
- **Clickable status bar → sync-status dialog** — click the status bar item to open a dialog summarizing the current sync state, the last sync, any unresolved conflicts, and (since 0.2.6) any per-file errors from the last sync.
- **"Sync now" promoted to the top of settings** and gated on authentication, so you can trigger a sync the moment you're signed in.
- **Platform-aware default settings** — defaults are tuned per platform (e.g. network concurrency, sync-on-startup, maximum file size).
- **YAML frontmatter is now auto-merged** — non-overlapping frontmatter edits merge cleanly (via diff3), falling back to conflict markers only when both sides change the same lines.
- **Clearer conflict outcomes in the dry-run** — the first-sync preview now explains what conflict resolution will produce, and each conflicted file is clickable to preview the exact merged before/after result.
- **Faster than generic WebDAV** — by diffing content hashes against Nextcloud's `sync-token`, each sync transfers only what actually changed instead of recursively walking the entire remote tree on every run, so syncs complete noticeably faster than modification-time-based WebDAV plugins.

[1.0.22]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/1.0.22
[1.0.21]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/1.0.21
[1.0.20]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/1.0.20
[1.0.19]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/1.0.19
[1.0.18]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/1.0.18
[1.0.17]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/1.0.17
[1.0.16]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/1.0.16
[1.0.15]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/1.0.15
[1.0.14]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/1.0.14
[1.0.13]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/1.0.13
[1.0.12]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/1.0.12
[1.0.11]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/1.0.11
[1.0.10]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/1.0.10
[1.0.9]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/1.0.9
[1.0.8]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/1.0.8
[1.0.7]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/1.0.7
[1.0.6]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/1.0.6
[1.0.5]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/1.0.5
[1.0.4]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/1.0.4
[1.0.3]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/1.0.3
[1.0.2]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/1.0.2
[1.0.1]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/1.0.1
[1.0.0]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/1.0.0
[0.7.44]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.44
[0.7.43]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.43
[0.7.42]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.42
[0.7.41]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.41
[0.7.40]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.40
[0.7.39]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.39
[0.7.38]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.38
[0.7.37]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.37
[0.7.36]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.36
[0.7.35]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.35
[0.7.34]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.34
[0.7.33]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.33
[0.7.32]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.32
[0.7.31]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.31
[0.7.30]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.30
[0.7.29]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.29
[0.7.28]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.28
[0.7.27]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.27
[0.7.26]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.26
[0.7.25]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.25
[0.7.24]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.24
[0.7.23]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.23
[0.7.22]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.22
[0.7.21]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.21
[0.7.20]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.20
[0.7.19]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.19
[0.7.18]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.18
[0.7.17]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.17
[0.7.16]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.16
[0.7.15]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.15
[0.7.14]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.14
[0.7.13]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.13
[0.7.12]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.12
[0.7.11]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.11
[0.7.10]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.10
[0.7.9]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.9
[0.7.8]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.8
[0.7.7]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.7
[0.7.6]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.6
[0.7.5]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.5
[0.7.4]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.4
[0.7.3]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.3
[0.7.2]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.2
[0.7.1]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.1
[0.7.0]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.7.0
[0.6.1]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.6.1
[0.6.0]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.6.0
[0.5.0]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.5.0
[0.4.1]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.4.1
[0.4.0]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.4.0
[0.3.1]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.3.1
[0.3.0]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.3.0
[0.2.10]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.2.10
[0.2.9]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.2.9
[0.2.8]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.2.8
[0.2.7]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.2.7
[0.2.6]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.2.6
[0.2.5]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.2.5
[0.2.4]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.2.4
[0.2.2]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.2.2
[0.2.0]: https://github.com/siosig/obsidian-nextcloudsync/releases/tag/0.2.0
