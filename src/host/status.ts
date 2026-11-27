import { constants as C, promises as fsp } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  canonicalState,
  LIMITS,
  RECEIVED_MARKER_FILE,
  STATUS_LIMITS,
  WAIT_MARKER_FILE,
  WAIT_THRESHOLD_MS,
  type NoteState,
  type NoteStatus,
} from '../shared/protocol';
import { dirState, LEGACY_NOTES_DIR, locateBundle, NOTES_DIR, verifyBundleId } from './storage';

type StatusResult = {
  plik: 'jest' | 'brak' | 'niepoprawny';
  statusy: NoteStatus[];
  historyjka: NoteStatus[];
  agent: { czeka: boolean; odebrane: boolean };
};
type StatusFileResult = Omit<StatusResult, 'agent'>;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseStatusList(raw: unknown, items: unknown): NoteStatus[] | null {
  if (!Array.isArray(items) || !Array.isArray(raw)) return null;
  const numbers = new Set<number>();
  for (const item of items) {
    if (!isRecord(item) || !Number.isSafeInteger(item.numer) || (item.numer as number) < 1 || numbers.has(item.numer as number)) {
      return null;
    }
    numbers.add(item.numer as number);
  }
  const seen = new Set<number>();
  const result: NoteStatus[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) return null;
    const state = canonicalState(entry.stan);
    if (
      Object.keys(entry).length !== 3 ||
      !Number.isSafeInteger(entry.numer) ||
      !numbers.has(entry.numer as number) ||
      seen.has(entry.numer as number) ||
      state === null ||
      typeof entry.komentarz !== 'string' ||
      entry.komentarz.length > STATUS_LIMITS.commentChars
    ) {
      return null;
    }
    seen.add(entry.numer as number);
    result.push({ numer: entry.numer as number, stan: state, komentarz: entry.komentarz });
  }
  return result;
}

export function validateStatuses(raw: unknown, bundle: unknown): Pick<StatusResult, 'statusy' | 'historyjka'> | null {
  if (!isRecord(raw) || Object.keys(raw).some(k => k !== 'uwagi' && k !== 'historyjka' && k !== 'plansza') || !isRecord(bundle)) {
    return null;
  }
  const annotations: unknown[] = [];
  if (bundle.historyjka !== undefined) {
    if (!isRecord(bundle.historyjka) || !Array.isArray(bundle.historyjka.zrzuty)) return null;
    for (const shot of bundle.historyjka.zrzuty) {
      if (!isRecord(shot) || !Array.isArray(shot.adnotacje)) return null;
      annotations.push(...shot.adnotacje);
    }
  }
  // Board drawing numbers share the note series; bundles without a board or drawings stay unchanged.
  const drawings =
    isRecord(bundle.plansza) && Array.isArray(bundle.plansza.rysunki)
      ? bundle.plansza.rysunki.filter(d => isRecord(d) && Number.isSafeInteger(d.numer) && (d.numer as number) >= 1)
      : [];
  const statusy = parseStatusList(raw.uwagi, Array.isArray(bundle.uwagi) ? [...bundle.uwagi, ...drawings] : bundle.uwagi);
  const historyjka = parseStatusList(raw.historyjka ?? [], annotations);
  if (!statusy || !historyjka || statusy.length + historyjka.length > STATUS_LIMITS.entries) return null;
  return { statusy, historyjka };
}

export function validateStatus(raw: unknown, bundle: unknown): NoteStatus[] | null {
  return validateStatuses(raw, bundle)?.statusy ?? null;
}

async function readJsonFile(path: string, limit: number): Promise<unknown> {
  const st = await fsp.lstat(path);
  if (!st.isFile() || st.size > limit) throw new Error('Invalid status file.');
  const fh = await fsp.open(path, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
  try {
    const opened = await fh.stat();
    if (!opened.isFile() || opened.size > limit || opened.ino !== st.ino || opened.dev !== st.dev) {
      throw new Error('File changed while opening.');
    }
    const buf = Buffer.alloc(limit + 1);
    let readBytes = 0;
    while (readBytes < buf.length) {
      const { bytesRead } = await fh.read(buf, readBytes, buf.length - readBytes, readBytes);
      if (!bytesRead) break;
      readBytes += bytesRead;
    }
    if (readBytes > limit) throw new Error('File too large.');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, readBytes)));
  } finally {
    await fh.close();
  }
}

/** Regular file (never a symlink); any read error is treated as absent. */
async function regularFileStat(path: string): Promise<import('node:fs').Stats | null> {
  try {
    const st = await fsp.lstat(path);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

/** Fresh wait marker check; mtime further in the future than the threshold also returns `false`. Checks `.herestt` first, then legacy dir. */
export async function readPresence(project: string): Promise<boolean> {
  const root = await dirState(join(project, NOTES_DIR));
  if (root === 'invalid') return false;
  if (root === 'present') {
    const current = await markerFreshness(join(project, NOTES_DIR, WAIT_MARKER_FILE));
    if (current !== 'missing') return current === 'fresh';
  }
  if ((await dirState(join(project, '.scratch'))) !== 'present') return false;
  if ((await dirState(join(project, LEGACY_NOTES_DIR))) !== 'present') return false;
  return (await markerFreshness(join(project, LEGACY_NOTES_DIR, WAIT_MARKER_FILE))) === 'fresh';
}

async function markerFreshness(path: string): Promise<'missing' | 'fresh' | 'stale'> {
  const st = await regularFileStat(path);
  if (st === null) {
    try {
      await fsp.lstat(path);
      return 'stale';
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'stale';
    }
  }
  const age = Date.now() - st.mtimeMs;
  return age <= WAIT_THRESHOLD_MS && age >= -WAIT_THRESHOLD_MS ? 'fresh' : 'stale';
}

export async function readStatus(project: string, rawId: unknown): Promise<StatusResult> {
  const bundleId = verifyBundleId(rawId);
  const loc = await locateBundle(project, bundleId);
  const result = await readStatusFile(loc);
  const received = loc.kind === 'present' && (await regularFileStat(join(loc.dir, RECEIVED_MARKER_FILE))) !== null;
  return { ...result, agent: { czeka: await readPresence(project), odebrane: received } };
}

async function readStatusFile(loc: Awaited<ReturnType<typeof locateBundle>>): Promise<StatusFileResult> {
  const invalid: StatusFileResult = { plik: 'niepoprawny', statusy: [], historyjka: [] };
  if (loc.kind === 'missing') return { plik: 'brak', statusy: [], historyjka: [] };
  if (loc.kind === 'invalid') return invalid;
  const dir = loc.dir;
  let raw: unknown;
  try {
    raw = await readJsonFile(join(dir, 'status.json'), STATUS_LIMITS.fileBytes);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { plik: 'brak', statusy: [], historyjka: [] } : invalid;
  }
  try {
    const bundle = await readJsonFile(join(dir, 'uwagi.json'), LIMITS.jsonBytes);
    const validated = validateStatuses(raw, bundle);
    return validated === null ? invalid : { plik: 'jest', ...validated };
  } catch {
    return invalid;
  }
}

export const STATUS_STATES: readonly NoteState[] = ['done', 'rejected', 'question'];

/** Status write refused (bad argument, bundle without file, corrupt `status.json`). The message is in English: the agent reads it through MCP. */
export class StatusError extends Error {}

/** Reads the whole-board status directly: the extension shows note statuses, but not the board one yet. */
export async function readBoardStatus(dir: string): Promise<{ stan: string; komentarz: string } | null> {
  try {
    const raw = (await readJsonFile(join(dir, 'status.json'), LIMITS.jsonBytes)) as {
      plansza?: { stan?: unknown; komentarz?: unknown };
    };
    const b = raw.plansza;
    const state = canonicalState(b?.stan);
    return b !== undefined && state !== null && typeof b.komentarz === 'string' ? { stan: state, komentarz: b.komentarz } : null;
  } catch {
    return null;
  }
}

export type StatusEntry = { bundle: unknown; number: unknown; state: unknown; comment: unknown; story?: unknown; board?: unknown };
export type StatusWriteResult =
  | { written: true; entry: NoteStatus }
  /** Only with `onlyIf`: the entry already had a different state (the agent changed it in the meantime), file untouched. */
  | { written: false; current: NoteStatus | null };

/** Writes to a single bundle run in order within this process; the file is replaced by one `rename`. */
const writeQueues = new Map<string, Promise<unknown>>();

/**
 * Merges a single entry into the bundle's `status.json`. Shared by MCP (`notes_status`) and the host ("Explained" button).
 * `onlyIf`: write only when the current entry of that number has this state (checked in the queue, right before writing).
 */
export function writeStatus(project: string, entry: StatusEntry, onlyIf?: NoteState): Promise<StatusWriteResult> {
  const key = `${project}\0${String(entry.bundle)}`;
  const task = (writeQueues.get(key) ?? Promise.resolve()).then(() => writeStatusNow(project, entry, onlyIf));
  const tail = task.catch(() => undefined);
  writeQueues.set(key, tail);
  void tail.then(() => {
    if (writeQueues.get(key) === tail) writeQueues.delete(key);
  });
  return task;
}

async function writeStatusNow(project: string, entry: StatusEntry, onlyIf?: NoteState): Promise<StatusWriteResult> {
  const id = verifyBundleId(entry.bundle);
  if (entry.board !== true && !Number.isSafeInteger(entry.number)) throw new StatusError('number must be an integer.');
  if (typeof entry.state !== 'string' || !STATUS_STATES.includes(entry.state as NoteState)) {
    throw new StatusError(`state must be one of: ${STATUS_STATES.join(', ')}.`);
  }
  if (typeof entry.comment !== 'string' || entry.comment.trim() === '') throw new StatusError('comment must not be empty.');
  if (entry.comment.length > STATUS_LIMITS.commentChars) {
    throw new StatusError(`comment is limited to ${STATUS_LIMITS.commentChars} characters.`);
  }

  const loc = await locateBundle(project, id);
  if (loc.kind !== 'present') throw new StatusError('Bundle directory is not a directory.');
  const dir = loc.dir;
  const current = await readStatus(project, id);
  // Do not overwrite a file we do not understand: it may be a manual edit by the agent.
  if (current.plik === 'niepoprawny') {
    throw new StatusError('status.json or uwagi.json for this bundle is invalid; fix the file by hand or delete status.json.');
  }

  const next: NoteStatus = { numer: entry.number as number, stan: entry.state as NoteState, komentarz: entry.comment };
  const forStory = entry.story === true;
  const forBoard = entry.board === true;
  if (onlyIf !== undefined) {
    const found = (forStory ? current.historyjka : current.statusy).find(s => s.numer === next.numer) ?? null;
    if (found?.stan !== onlyIf) return { written: false, current: found };
  }
  const existingBoard = await readBoardStatus(dir);
  const upsert = (list: NoteStatus[]) => [...list.filter(s => s.numer !== next.numer), next].sort((a, b) => a.numer - b.numer);
  const payload = forBoard
    ? {
        uwagi: current.statusy,
        ...(current.historyjka.length > 0 ? { historyjka: current.historyjka } : {}),
        plansza: { stan: next.stan, komentarz: next.komentarz },
      }
    : {
        uwagi: forStory ? current.statusy : upsert(current.statusy),
        ...(forStory || current.historyjka.length > 0 ? { historyjka: forStory ? upsert(current.historyjka) : current.historyjka } : {}),
        ...(existingBoard === null ? {} : { plansza: existingBoard }),
      };

  const bundle: unknown = await readJsonFile(join(dir, 'uwagi.json'), LIMITS.jsonBytes);
  if (forBoard && (!isRecord(bundle) || bundle.plansza === undefined)) throw new StatusError('This bundle has no board.');
  if (validateStatuses(payload, bundle) === null) throw new StatusError(`number ${next.numer} does not exist in this bundle.`);

  const tmp = join(dir, `.status.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await fsp.writeFile(tmp, JSON.stringify(payload, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await fsp.rename(tmp, join(dir, 'status.json'));
  } catch (err) {
    await fsp.rm(tmp, { force: true });
    throw err;
  }
  return { written: true, entry: next };
}
