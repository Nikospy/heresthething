import { constants as C, promises as fsp } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { readBoardStatus, readStatus, StatusError, STATUS_STATES, writeStatus } from '../host/status';
import { dirState, ensureIgnored, LEGACY_NOTES_DIR, locateBundle, NOTES_DIR, verifyBundleId } from '../host/storage';
import {
  BOARD_IMAGE_FILE,
  BUNDLE_ID_PATTERN,
  DRAWING_FILE_PATTERN,
  LIMITS,
  RECEIVED_MARKER_FILE,
  STATUS_LIMITS,
  WAIT_MARKER_FILE,
  type NoteState,
  type NoteStatus,
} from '../shared/protocol';

/**
 * Bundle inbox for a single project: new bundles in `.herestt/<id>/`, legacy
 * bundles still readable from `.scratch/uwagi-ui/<id>/`. Status updates write
 * to `status.json`, which the extension reads back via the native host.
 * The server is scoped strictly to the project directory determined at startup.
 */

const MD_BYTE_LIMIT = 512 * 1024;
const LIST_LIMIT = 20;
export const STATES: readonly NoteState[] = STATUS_STATES;

export class InboxError extends Error {}

export type BundleInfo = {
  id: string;
  directory: string;
  markdown: string;
  /** Note and numbered board drawing numbers that have no status yet. */
  open: number[];
  /** Numbers marked as `question` (waiting for the owner, not the agent). */
  questions: number[];
  storyOpen: number[];
  /** Present only for bundles with a board. `image`: legacy `plansza.png`. `drawings`: paths to `plansza-N.png`. `open`: legacy board without status. */
  board?: { open: boolean; image: string | null; drawings?: string[] };
  statusFile: 'jest' | 'brak' | 'niepoprawny';
};

export type ListResult = { project: string; bundles: BundleInfo[]; olderSkipped: number; unreadable: string[] };

type BundleJson = {
  uwagi?: unknown;
  historyjka?: { zrzuty?: { adnotacje?: unknown }[] };
  plansza?: { obraz?: { plik?: unknown; rysunki?: unknown }; rysunki?: unknown };
};

/** Resolves `plansza-N.png` paths declared in uwagi.json. Filenames outside the allowlist are ignored. */
function drawingPaths(dir: string, raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const paths: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item) || !('plik' in item) || typeof item.plik !== 'string') continue;
    if (!DRAWING_FILE_PATTERN.test(item.plik)) continue;
    paths.push(join(dir, item.plik));
  }
  return paths;
}

function extractNumbers(list: unknown): number[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap(item => (typeof item?.numer === 'number' ? [item.numer as number] : []));
}

/** Reads a regular file without following symlinks and verifies inode/device did not change on open. */
async function readRegularFile(path: string, limit: number): Promise<Buffer> {
  const st = await fsp.lstat(path);
  if (!st.isFile() || st.size > limit) throw new InboxError(`Invalid file: ${path}`);
  const fh = await fsp.open(path, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
  try {
    const opened = await fh.stat();
    if (opened.ino !== st.ino || opened.dev !== st.dev || opened.size > limit) throw new InboxError(`File changed during read: ${path}`);
    return await fh.readFile();
  } finally {
    await fh.close();
  }
}

async function isBoardClosed(dir: string): Promise<boolean> {
  return (await readBoardStatus(dir)) !== null;
}

const WAIT_REFRESH_MS = 3000;

/** Atomically writes a marker file, replacing rather than following any symlink at the target path. */
async function writeMarker(target: string, content: string): Promise<void> {
  const tmp = join(dirname(target), `.marker.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await fsp.writeFile(tmp, content, { flag: 'wx', mode: 0o600 });
    await fsp.rename(tmp, target);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

export class Inbox {
  private readonly seen = new Set<string>();
  private lastWaitRefresh = 0;

  constructor(readonly project: string) {}

  private get notesDir(): string {
    return join(this.project, NOTES_DIR);
  }

  /** Refreshes the "agent waiting" marker at most every 3 s; write errors never interrupt waiting. */
  private async refreshWaitMarker(): Promise<void> {
    const now = Date.now();
    if (now - this.lastWaitRefresh < WAIT_REFRESH_MS) return;
    this.lastWaitRefresh = now;
    try {
      const dir = this.notesDir;
      // Agents often start waiting before the first bundle arrives: create `.herestt` with `.gitignore` just like the host.
      await fsp.mkdir(dir, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'EEXIST') throw e;
      });
      const st = await fsp.lstat(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return;
      await ensureIgnored(dir);
      await writeMarker(join(dir, WAIT_MARKER_FILE), '');
    } catch {
      // Best-effort presence indicator only.
    }
  }

  /** Writes `odebrane.json` once when a bundle is delivered to the agent. Errors are ignored. */
  private async markReceived(id: string): Promise<void> {
    try {
      const loc = await locateBundle(this.project, id);
      if (loc.kind !== 'present') return;
      const file = join(loc.dir, RECEIVED_MARKER_FILE);
      try {
        await fsp.lstat(file);
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return;
      }
      await writeMarker(file, JSON.stringify({ czas: new Date().toISOString() }) + '\n');
    } catch {
      // Delivery marker must never break a tool call.
    }
  }

  private async idsFromDir(dir: string): Promise<string[] | 'missing' | 'invalid'> {
    const state = await dirState(dir);
    if (state !== 'present') return state;
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    return entries.filter(e => !e.isSymbolicLink() && e.isDirectory() && BUNDLE_ID_PATTERN.test(e.name)).map(e => e.name);
  }

  /** Union of bundle IDs across `.herestt` and legacy `.scratch/uwagi-ui`, deduplicated and sorted. */
  private async bundleIds(): Promise<string[]> {
    const collected = new Set<string>();
    const current = await this.idsFromDir(this.notesDir);
    if (current === 'invalid') throw new InboxError(`${this.notesDir} is not a directory`);
    if (current !== 'missing') for (const id of current) collected.add(id);

    const scratch = join(this.project, '.scratch');
    if ((await dirState(scratch)) === 'present') {
      const legacy = await this.idsFromDir(join(this.project, LEGACY_NOTES_DIR));
      if (legacy !== 'missing' && legacy !== 'invalid') for (const id of legacy) collected.add(id);
    }
    return [...collected].sort();
  }

  private async bundleDir(id: string): Promise<string> {
    const loc = await locateBundle(this.project, id);
    if (loc.kind !== 'present') throw new InboxError('Bundle directory is not a directory.');
    return loc.dir;
  }

  /** Marks pre-existing bundles as seen on startup so `wait` only returns newly arrived rounds. */
  async rememberExisting(): Promise<void> {
    for (const id of await this.bundleIds()) this.seen.add(id);
  }

  private async describeBundle(id: string): Promise<BundleInfo> {
    const dir = await this.bundleDir(id);
    const bundle = JSON.parse((await readRegularFile(join(dir, 'uwagi.json'), LIMITS.jsonBytes)).toString('utf8')) as BundleJson;
    const status = await readStatus(this.project, id);
    const closed = new Set(status.statusy.map(s => s.numer));
    const closedStory = new Set(status.historyjka.map(s => s.numer));
    const annotations = (bundle.historyjka?.zrzuty ?? []).flatMap(z => extractNumbers(z.adnotacje));
    const drawings = drawingPaths(dir, bundle.plansza?.obraz?.rysunki);
    return {
      id,
      directory: dir,
      markdown: join(dir, 'uwagi.md'),
      // Board drawing numbers share the note series and live in `status.statusy`.
      open: [...extractNumbers(bundle.uwagi), ...extractNumbers(bundle.plansza?.rysunki)].filter(n => !closed.has(n)),
      questions: status.statusy.filter(s => s.stan === 'question').map(s => s.numer),
      storyOpen: annotations.filter(n => !closedStory.has(n)),
      ...(bundle.plansza
        ? {
            board: {
              // Legacy whole-board status applies only when there are no numbered drawings.
              open: drawings.length === 0 && !(await isBoardClosed(dir)),
              image: bundle.plansza.obraz?.plik === BOARD_IMAGE_FILE ? join(dir, BOARD_IMAGE_FILE) : null,
              ...(drawings.length > 0 ? { drawings } : {}),
            },
          }
        : {}),
      statusFile: status.plik,
    };
  }

  private async describeMany(ids: string[]): Promise<{ bundles: BundleInfo[]; unreadable: string[] }> {
    const bundles: BundleInfo[] = [];
    const unreadable: string[] = [];
    for (const id of ids) {
      try {
        bundles.push(await this.describeBundle(id));
      } catch {
        unreadable.push(id);
      }
    }
    return { bundles, unreadable };
  }

  /** Lists bundles that still have open work, newest first (up to 20). */
  async list(): Promise<ListResult> {
    const ids = await this.bundleIds();
    ids.forEach(id => this.seen.add(id));
    const { bundles, unreadable } = await this.describeMany(ids);
    const pending = bundles
      .filter(b => b.open.length + b.storyOpen.length > 0 || b.board?.open === true || b.statusFile === 'niepoprawny')
      .reverse();
    const returned = pending.slice(0, LIST_LIMIT);
    for (const b of returned) await this.markReceived(b.id);
    return { project: this.project, bundles: returned, olderSkipped: Math.max(0, pending.length - LIST_LIMIT), unreadable };
  }

  /** Blocks until a new bundle arrives for this server or until `timeoutMs` elapses. */
  async wait(timeoutMs: number, signal?: AbortSignal, pollMs = 1000): Promise<{ project: string; bundles: BundleInfo[]; timedOut: boolean }> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (signal?.aborted) throw new InboxError('Wait cancelled.');
      await this.refreshWaitMarker();
      const fresh = (await this.bundleIds()).filter(id => !this.seen.has(id));
      if (fresh.length > 0) {
        const { bundles } = await this.describeMany(fresh);
        fresh.forEach(id => this.seen.add(id));
        for (const b of bundles) await this.markReceived(b.id);
        return { project: this.project, bundles, timedOut: false };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { project: this.project, bundles: [], timedOut: true };
      await new Promise<void>(resolve => {
        if (signal?.aborted) { resolve(); return; }
        const onAbort = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, Math.min(pollMs, remaining));
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
  }

  /** Reads `uwagi.md` for a bundle. Untrusted context markers and warnings are already embedded in the file. */
  async read(rawId: unknown): Promise<string> {
    const id = verifyBundleId(rawId);
    const dir = await this.bundleDir(id);
    const content = (await readRegularFile(join(dir, 'uwagi.md'), MD_BYTE_LIMIT)).toString('utf8');
    await this.markReceived(id);
    return content;
  }

  /** Merges a single status update into `status.json` (core in `host/status.ts`, shared with the extension's "Explained" button). */
  async setStatus(entry: { bundle: unknown; number: unknown; state: unknown; comment: unknown; story?: unknown; board?: unknown }): Promise<NoteStatus> {
    try {
      const result = await writeStatus(this.project, entry);
      if (!result.written) throw new InboxError('status was not written.');
      return result.entry;
    } catch (err) {
      throw err instanceof StatusError ? new InboxError(err.message) : err;
    }
  }
}
