// Self-healing after the limit is raised (docs/spec.md §9.4a). The same engine, synced again after the user raises
// "Maximum file size (MB)", imports the files it skipped in both directions; the count notice disappears, or shrinks
// to what is still over the limit.
import { describe, it, expect, beforeEach } from '../../testkit';
import { oversizeSkipNoticeText } from '../../../src/sync/session/OversizeSkipNotifier';
import { LIMIT_MB, OVER, OVER_SMALL, buildOversizeWorld, notices, skipNotices } from '../support/oversizeWorld';

type SyncPath = 'initial' | 'incremental';
type RaiseCase = 'all-fit' | 'partial';

const PATHS: SyncPath[] = ['initial', 'incremental'];
const CASES: RaiseCase[] = ['all-fit', 'partial'];
// 0.01 MB (10485 bytes) holds both bodies; 0.0015 MB (1572 bytes) holds the 1500-byte one but not the 2048-byte one.
const RAISED_MB: Record<RaiseCase, number> = { 'all-fit': 0.01, partial: 0.0015 };

// Obsidian's Notice mock accumulates across tests; every case starts from an empty list.
beforeEach(() => {
  notices().length = 0;
});

describe.each(PATHS)('[SPEC:OSN-12] raising the limit and syncing again (%s sync)', (syncPath) => {
  it.each(CASES)('imports the skipped files in both directions: %s', async (raiseCase) => {
    const w = await buildOversizeWorld({
      local: [['up/a.bin', OVER_SMALL], ['up/b.bin', OVER]],
      remote: [['down/a.bin', OVER_SMALL], ['down/b.bin', OVER]],
      incremental: syncPath === 'incremental',
    });

    // First manual sync: all four files are over the limit and are reported by one notice.
    await w.manual();
    expect(skipNotices().map(n => n.message)).toEqual([oversizeSkipNoticeText(4, LIMIT_MB)]);
    expect(w.client.uploadFile).not.toHaveBeenCalled();
    expect(w.vault.has('down/a.bin')).toBe(false);
    expect(w.vault.has('down/b.bin')).toBe(false);

    // The user raises the limit in the same settings object; the same engine syncs again.
    notices().length = 0;
    w.settings.maxFileSizeMB = RAISED_MB[raiseCase];
    await w.manual();

    const uploaded = w.client.uploadFile.mock.calls.map(c => c[0]).sort();
    const stillSkipped = [...(w.engine.getLastSessionSummary()?.oversizeSkippedPaths ?? [])].sort();

    if (raiseCase === 'all-fit') {
      expect(uploaded).toEqual(['up/a.bin', 'up/b.bin']);
      expect(w.remote.get('up/a.bin')?.body).toBe(OVER_SMALL);
      expect(w.remote.get('up/b.bin')?.body).toBe(OVER);
      expect(w.vault.get('down/a.bin')?.body).toBe(OVER_SMALL);
      expect(w.vault.get('down/b.bin')?.body).toBe(OVER);
      expect(skipNotices()).toHaveLength(0);
      expect(stillSkipped).toEqual([]);
    } else {
      expect(uploaded).toEqual(['up/a.bin']);
      expect(w.remote.get('up/a.bin')?.body).toBe(OVER_SMALL);
      expect(w.remote.has('up/b.bin')).toBe(false);
      expect(w.vault.get('down/a.bin')?.body).toBe(OVER_SMALL);
      expect(w.vault.has('down/b.bin')).toBe(false);
      expect(skipNotices().map(n => n.message)).toEqual([oversizeSkipNoticeText(2, RAISED_MB.partial)]);
      expect(stillSkipped).toEqual(['down/b.bin', 'up/b.bin']);
    }
  });
});

// The root-ETag short circuit (docs/spec.md §8a.5) rebuilds the remote listing from the state while the vault root ETag matches
// the one stored by the last real scan. A file skipped over the size limit is absent from the state, but the server did not
// change, so a sync with a size-limit skip must not leave the ETag armed: after the limit is raised the next sync has to list
// the file again. The layer-a fake server answers no root ETag (null), which never matches, so these tests give it a constant one.
describe('[SPEC:OSN-12] a size-limit skip keeps the root-ETag short circuit off', () => {
  type SkipDirection = 'download' | 'upload';
  type SyncKind = 'manual' | 'automatic';
  type EtagWorld = Awaited<ReturnType<typeof buildOversizeWorld>>;
  const DIRECTIONS: SkipDirection[] = ['download', 'upload'];
  const KINDS: SyncKind[] = ['manual', 'automatic'];
  const ROOT_ETAG = '"root-1"';
  const BIG = 'big.bin';
  const RAISED_LIMIT_MB = 0.01;
  const REAL_SCAN = 'REAL full scan';
  const SHORT_CIRCUIT = 'SHORT-CIRCUIT';

  // `incremental` tracks one unrelated note, so the engine takes the incremental path, the one that stores and checks the root ETag.
  async function buildEtagWorld(direction: SkipDirection): Promise<EtagWorld> {
    const w = await buildOversizeWorld({
      ...(direction === 'download' ? { remote: [[BIG, OVER]] } : { local: [[BIG, OVER]] }),
      incremental: true,
    });
    w.client.getRootEtag.mockImplementation(async () => ROOT_ETAG);
    return w;
  }

  const sync = (w: EtagWorld, kind: SyncKind): Promise<void> => (kind === 'manual' ? w.manual() : w.automatic());
  const linesWith = (lines: string[], marker: string): string[] => lines.filter(l => l.includes(marker));

  it('control: a sync that skips nothing stores the root ETag of its real scan', async () => {
    const w = await buildOversizeWorld({ incremental: true });
    w.client.getRootEtag.mockImplementation(async () => ROOT_ETAG);

    await w.manual();

    expect(w.engine.getLastSessionSummary()?.oversizeSkippedPaths.size).toBe(0);
    expect(linesWith(w.logs, REAL_SCAN)).toHaveLength(1);
    expect(w.stateDB.getRemoteRootEtag()).toBe(ROOT_ETAG);
  });

  describe.each(DIRECTIONS)('a %s over the limit', (direction) => {
    describe.each(KINDS)('%s sync', (kind) => {
      it('the stored root ETag is null after the sync that skipped the file', async () => {
        const w = await buildEtagWorld(direction);

        await sync(w, kind);

        expect([...(w.engine.getLastSessionSummary()?.oversizeSkippedPaths ?? [])]).toEqual([BIG]);
        expect(w.client.getRootEtag).toHaveBeenCalledTimes(1);
        expect(linesWith(w.logs, REAL_SCAN)).toHaveLength(1);
        expect(w.stateDB.getRemoteRootEtag()).toBeNull();
      });

      it('after the limit is raised the next sync lists again and converges, and the sync after is short-circuited with no transfer', async () => {
        const w = await buildEtagWorld(direction);
        await sync(w, kind);
        expect(w.client.uploadFile).not.toHaveBeenCalled();
        expect(w.client.downloadFile).not.toHaveBeenCalled();
        w.settings.maxFileSizeMB = RAISED_LIMIT_MB;
        const logsBefore = w.logs.length;

        await sync(w, kind);

        // The ETag did not change on the server, yet the listing was real, not rebuilt from the state.
        const second = w.logs.slice(logsBefore);
        expect(linesWith(second, REAL_SCAN)).toHaveLength(1);
        expect(linesWith(second, SHORT_CIRCUIT)).toEqual([]);
        expect(w.engine.getLastSessionSummary()?.oversizeSkippedPaths.size).toBe(0);
        expect(w.engine.getLastSessionSummary()).toMatchObject({ errorCount: 0, retriedFiles: [] });
        expect(w.vault.get(BIG)?.body).toBe(OVER);
        expect(w.remote.get(BIG)?.body).toBe(OVER);
        if (direction === 'download') {
          expect(w.client.downloadFile.mock.calls.map(c => c[0])).toEqual([BIG]);
          expect(w.client.uploadFile).not.toHaveBeenCalled();
        } else {
          expect(w.client.uploadFile.mock.calls.map(c => c[0])).toEqual([BIG]);
          expect(w.client.downloadFile).not.toHaveBeenCalled();
        }
        const tracked = w.stateDB.getFile(BIG);
        expect(tracked).toMatchObject({ path: BIG, size: OVER.length, isConflicted: false });
        expect(tracked?.localHash).toBe(tracked?.remoteId);
        // The converged real scan armed the short circuit again.
        expect(w.stateDB.getRemoteRootEtag()).toBe(ROOT_ETAG);

        // Converged: the sync after is short-circuited, transfers nothing and keeps the stored root ETag.
        const downloadsAfterHeal = w.client.downloadFile.mock.calls.length;
        const uploadsAfterHeal = w.client.uploadFile.mock.calls.length;
        const logsAfterHeal = w.logs.length;
        await sync(w, kind);

        const third = w.logs.slice(logsAfterHeal);
        expect(linesWith(third, SHORT_CIRCUIT)).toHaveLength(1);
        expect(linesWith(third, REAL_SCAN)).toEqual([]);
        expect(w.client.downloadFile.mock.calls).toHaveLength(downloadsAfterHeal);
        expect(w.client.uploadFile.mock.calls).toHaveLength(uploadsAfterHeal);
        expect(w.engine.getLastSessionSummary()).toMatchObject({ downloadedCount: 0, uploadedCount: 0, errorCount: 0 });
        expect(w.vault.get(BIG)?.body).toBe(OVER);
        expect(w.stateDB.getRemoteRootEtag()).toBe(ROOT_ETAG);
      });
    });
  });
});
