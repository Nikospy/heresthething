import { constants as C, promises as fsp } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  BOARD_IMAGE_FILE,
  BUNDLE_ID_PATTERN,
  DRAWING_FILE_PATTERN,
  LIMITS,
  MAX_BOARD_IMAGES,
  SCREENSHOT_NAME_PATTERN,
} from '../shared/protocol';
import { isStoryValid, storyProblem } from '../shared/story';
import { HostError, fromSystemError } from './errors';
import type { Binaries } from './config';
import { gitIsIgnored } from './exec';

/**
 * Writes bundles to `<project>/.herestt/<bundleId>/`.
 *
 * Reads (listing, content, status, existing bundle lookup) also cover the legacy
 * `<project>/.scratch/uwagi-ui/` directory. Writes and `.gitignore` only target `.herestt`.
 *
 * Threat model: extension payloads are untrusted, and the repository itself may
 * contain malicious symlinks (`.herestt`, `.scratch`, `uwagi-ui`, `.gitignore`).
 * Writing uses `O_NOFOLLOW | O_EXCL` inside a temp directory followed by a single
 * atomic `rename` so agents see either a complete bundle or nothing.
 */

export const NOTES_DIR = '.herestt';
/** Legacy pre-rename bundle directory. Read-only: never created, migrated, or deleted here. */
export const LEGACY_NOTES_DIR = join('.scratch', 'uwagi-ui');
const MD_FILE = 'uwagi.md';
const JSON_FILE = 'uwagi.json';
const TMP_PREFIX = '.tmp-';
const STALE_TMP_MS = 60 * 60 * 1000;
const PATH_BYTE_LIMIT = 1000; // PATH_MAX on macOS is 1024
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
const PNG_MAX_DIMENSION = 16384;
/** ~8K x 5K; limits agent image decoder memory against small PNG decompression bombs. */
const PNG_MAX_PIXELS = 40_000_000;

export type VerifiedBundle = {
  bundleId: string;
  markdown: string;
  json: string;
  files: Array<[name: string, data: Buffer]>;
};

export type SaveResult = {
  bundle: 'zapisana' | 'istniejaca';
  /** Relative to the project root, e.g. `.herestt/<id>/uwagi.md`. */
  relativeMdPath: string;
  absoluteMdPath: string;
  warnings: string[];
};

export function verifyBundleId(id: unknown): string {
  if (typeof id !== 'string' || !BUNDLE_ID_PATTERN.test(id)) {
    throw new HostError('id_niepoprawne', 'bundleId does not match YYYY-MM-DD-HHmm-xxxxxx');
  }
  return id;
}

/** Validates PNG signature, IHDR dimensions, pixel budget, and trailing IEND chunk. */
function decodePng(name: string, b64: unknown): Buffer {
  if (typeof b64 !== 'string') throw new HostError('zrzut_niepoprawny', `${name}: missing data`);
  // Fast length check before decoding to avoid allocating huge buffers.
  if (b64.length > Math.ceil(LIMITS.screenshotBytes / 3) * 4 + 4) {
    throw new HostError('za_duzy', `${name}: screenshot > ${LIMITS.screenshotBytes} B`);
  }
  if (b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
    throw new HostError('zrzut_niepoprawny', `${name}: invalid base64`);
  }
  const buf = Buffer.from(b64, 'base64');
  if (buf.length > LIMITS.screenshotBytes) throw new HostError('za_duzy', `${name}: screenshot > ${LIMITS.screenshotBytes} B`);
  const ok =
    buf.length >= PNG_SIGNATURE.length + 25 + PNG_IEND.length &&
    buf.subarray(0, 8).equals(PNG_SIGNATURE) &&
    buf.readUInt32BE(8) === 13 &&
    buf.toString('latin1', 12, 16) === 'IHDR' &&
    buf.readUInt32BE(16) >= 1 &&
    buf.readUInt32BE(16) <= PNG_MAX_DIMENSION &&
    buf.readUInt32BE(20) >= 1 &&
    buf.readUInt32BE(20) <= PNG_MAX_DIMENSION &&
    buf.readUInt32BE(16) * buf.readUInt32BE(20) <= PNG_MAX_PIXELS &&
    buf.subarray(buf.length - PNG_IEND.length).equals(PNG_IEND);
  if (!ok) throw new HostError('zrzut_niepoprawny', `${name}: not a complete PNG`);
  return buf;
}

/** Pure validation (no filesystem I/O): payload shape, byte limits, and filename allowlists. */
export function verifyBundle(raw: unknown): VerifiedBundle {
  if (typeof raw !== 'object' || raw === null) throw new HostError('zadanie_niepoprawne', 'missing bundle');
  const p = raw as Record<string, unknown>;
  const bundleId = verifyBundleId(p.idPaczki);
  if (typeof p.markdown !== 'string' || p.markdown.length === 0) throw new HostError('zadanie_niepoprawne', 'missing markdown');
  if (Buffer.byteLength(p.markdown) > LIMITS.markdownBytes) throw new HostError('za_duzy', 'markdown');
  if (typeof p.json !== 'string') throw new HostError('zadanie_niepoprawne', 'missing json');
  if (Buffer.byteLength(p.json) > LIMITS.jsonBytes) throw new HostError('za_duzy', 'json');
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(p.json);
  } catch {
    throw new HostError('json_niepoprawny', 'json failed to parse');
  }
  if (typeof parsedJson !== 'object' || parsedJson === null || Array.isArray(parsedJson)) {
    throw new HostError('json_niepoprawny', 'json must be an object');
  }
  if (!Array.isArray(p.zrzuty)) throw new HostError('zadanie_niepoprawne', 'screenshots must be an array');
  if (p.zrzuty.length > LIMITS.screenshots) {
    throw new HostError('za_duzo_zrzutow', `screenshots ${p.zrzuty.length} > ${LIMITS.screenshots}`);
  }

  const names = new Set<string>();
  const files: Array<[string, Buffer]> = [];
  for (const shot of p.zrzuty as unknown[]) {
    const name = (shot as { nazwa?: unknown } | null)?.nazwa;
    if (typeof name !== 'string' || !SCREENSHOT_NAME_PATTERN.test(name) || names.has(name)) {
      throw new HostError('nazwa_niepoprawna', `disallowed screenshot name: ${JSON.stringify(String(name).slice(0, 60))}`);
    }
    names.add(name);
    files.push([name, decodePng(name, (shot as { pngBase64?: unknown }).pngBase64)]);
  }
  if (files.filter(([n]) => n !== BOARD_IMAGE_FILE && !DRAWING_FILE_PATTERN.test(n)).length > LIMITS.screenshotsWithoutBoard) {
    throw new HostError('za_duzo_zrzutow', `screenshots ${files.length} > ${LIMITS.screenshotsWithoutBoard}`);
  }

  // Board files must match declarations in uwagi.json: legacy single `plansza.png` or numbered `plansza-N.png` in `obraz.rysunki`.
  const declared = new Set<string>();
  const boardJson =
    'plansza' in parsedJson && typeof parsedJson.plansza === 'object' && parsedJson.plansza !== null && !Array.isArray(parsedJson.plansza)
      ? parsedJson.plansza
      : null;
  const imageJson =
    boardJson !== null && 'obraz' in boardJson && typeof boardJson.obraz === 'object' && boardJson.obraz !== null && !Array.isArray(boardJson.obraz)
      ? boardJson.obraz
      : null;
  const boardFile = imageJson !== null && 'plik' in imageJson ? imageJson.plik : null;
  if (boardFile !== null && boardFile !== BOARD_IMAGE_FILE) {
    throw new HostError('zrzut_niepoprawny', 'Board image does not match uwagi.json.');
  }
  if (boardFile === BOARD_IMAGE_FILE) declared.add(BOARD_IMAGE_FILE);
  const declarations = imageJson !== null && 'rysunki' in imageJson && Array.isArray(imageJson.rysunki) ? imageJson.rysunki : [];
  for (const decl of declarations) {
    if (typeof decl !== 'object' || decl === null || Array.isArray(decl)) {
      throw new HostError('zrzut_niepoprawny', 'Board image does not match uwagi.json.');
    }
    const number = 'numer' in decl ? decl.numer : undefined;
    const file = 'plik' in decl ? decl.plik : undefined;
    const numberFromName = typeof file === 'string' ? Number(DRAWING_FILE_PATTERN.exec(file)?.[1]) : NaN;
    if (typeof file !== 'string' || !DRAWING_FILE_PATTERN.test(file) || number !== numberFromName || declared.has(file)) {
      throw new HostError('zrzut_niepoprawny', 'Board image does not match uwagi.json.');
    }
    declared.add(file);
  }
  const boardFiles = files.filter(([n]) => n === BOARD_IMAGE_FILE || DRAWING_FILE_PATTERN.test(n)).map(([n]) => n);
  if (boardFiles.length > MAX_BOARD_IMAGES) {
    throw new HostError('za_duzo_zrzutow', `board images ${boardFiles.length} > ${MAX_BOARD_IMAGES}`);
  }
  if (boardFiles.length !== declared.size || boardFiles.some(n => !declared.has(n))) {
    throw new HostError('zrzut_niepoprawny', 'Board image does not match uwagi.json.');
  }

  const rawStory = (parsedJson as { historyjka?: unknown }).historyjka;
  const storyNames = files.filter(([n]) => n.startsWith('zrzut-')).map(([n]) => n);
  if (rawStory !== undefined) {
    const s = rawStory as { id?: unknown; zrzuty?: unknown };
    if (!s || !Array.isArray(s.zrzuty)) throw new HostError('json_niepoprawny', 'Invalid story.');
    const shots = s.zrzuty.map((z: Record<string, unknown>) => ({ ...z, ...(z?.kontekstStrony as object) }));
    const story = { id: s.id, zrzuty: shots };
    if (!isStoryValid(story) || storyProblem(story)) throw new HostError('json_niepoprawny', 'Invalid story annotations.');
    let number = 0;
    for (const [i, shot] of s.zrzuty.entries()) {
      for (const ann of shot.adnotacje) {
        if (ann.numer !== ++number) throw new HostError('json_niepoprawny', 'Invalid story numbering.');
      }
      for (const name of [`zrzut-${i + 1}.png`, `zrzut-${i + 1}-oryginal.png`]) {
        const buf = files.find(([n]) => n === name)?.[1];
        if (!buf || buf.readUInt32BE(16) !== shot.szerokosc || buf.readUInt32BE(20) !== shot.wysokosc) {
          throw new HostError('zrzut_niepoprawny', 'Missing PNG pair or mismatched dimensions.');
        }
      }
      if (shot.plik !== `zrzut-${i + 1}.png` || shot.oryginal !== `zrzut-${i + 1}-oryginal.png`) {
        throw new HostError('json_niepoprawny', 'Invalid story filenames.');
      }
    }
    if (storyNames.length !== shots.length * 2) throw new HostError('zrzut_niepoprawny', 'Unexpected extra story PNGs.');
  } else if (storyNames.length) {
    throw new HostError('json_niepoprawny', 'Story PNGs without story manifest.');
  }

  return { bundleId, markdown: p.markdown, json: p.json, files };
}

/** Ensures a real directory exists at `path`, never following or accepting a symlink. */
async function ensureNonSymlinkDir(path: string): Promise<void> {
  try {
    await fsp.mkdir(path, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  const st = await fsp.lstat(path);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new HostError('sciezka_symlink', `${path} is not a regular directory`);
}

/** `O_EXCL` prevents overwriting; `O_NOFOLLOW` rejects a symlink at the leaf. */
async function writeNewFile(path: string, data: string | Buffer): Promise<void> {
  const fh = await fsp.open(path, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
  try {
    await fh.writeFile(data);
  } finally {
    await fh.close();
  }
}

async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await fsp.lstat(path)).isFile();
  } catch {
    return false;
  }
}

/** Creates `.herestt/.gitignore` containing `*` without touching the project's root `.gitignore`. */
export async function ensureIgnored(notesDir: string): Promise<void> {
  const file = join(notesDir, '.gitignore');
  try {
    await writeNewFile(file, "# Here's the Thing: agent note bundles, not for git.\n*\n");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    if (!(await isRegularFile(file))) throw new HostError('sciezka_symlink', '.herestt/.gitignore is not a regular file');
    // Do not overwrite user-edited .gitignore — `git check-ignore` checks effectiveness after writing.
  }
}

/** Cleans up `.tmp-*` directories left behind if a previous host process was killed mid-write. */
async function cleanStaleTmp(notesDir: string): Promise<void> {
  const now = Date.now();
  for (const name of await fsp.readdir(notesDir)) {
    if (!name.startsWith(TMP_PREFIX)) continue;
    const path = join(notesDir, name);
    try {
      const st = await fsp.lstat(path);
      if (st.isDirectory() && !st.isSymbolicLink() && now - st.mtimeMs > STALE_TMP_MS) {
        await fsp.rm(path, { recursive: true, force: true });
      }
    } catch {
      // A concurrent host may have already removed it.
    }
  }
}

/** A bundle is complete only when a regular directory exists and contains `uwagi.md`. */
async function targetState(targetDir: string): Promise<'missing' | 'complete'> {
  let st;
  try {
    st = await fsp.lstat(targetDir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw e;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new HostError('sciezka_symlink', 'bundle directory is not a regular directory');
  if (!(await isRegularFile(join(targetDir, MD_FILE)))) throw new HostError('wewnetrzny', 'bundle directory exists without uwagi.md');
  return 'complete';
}

function makeResult(project: string, bundleId: string, bundle: SaveResult['bundle'], warnings: string[], dir = NOTES_DIR): SaveResult {
  const relativePath = join(dir, bundleId, MD_FILE);
  return { bundle, relativeMdPath: relativePath, absoluteMdPath: join(project, relativePath), warnings };
}

export type DirState = 'present' | 'missing' | 'invalid';

/** Regular directory check: symlinks and non-directories return `invalid` and are never followed. */
export async function dirState(path: string): Promise<DirState> {
  try {
    const st = await fsp.lstat(path);
    return st.isSymbolicLink() || !st.isDirectory() ? 'invalid' : 'present';
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw e;
  }
}

export type BundleLocation =
  | { kind: 'present'; dir: string; relativeRoot: string }
  | { kind: 'missing' }
  | { kind: 'invalid' };

/**
 * Resolves a bundle directory. `.herestt/<id>` wins when present as a regular
 * directory; otherwise falls back to `.scratch/uwagi-ui/<id>`. Symlinks/files are never followed.
 */
export async function locateBundle(project: string, bundleId: string): Promise<BundleLocation> {
  const newRoot = join(project, NOTES_DIR);
  const newState = await dirState(newRoot);
  if (newState === 'invalid') return { kind: 'invalid' };
  if (newState === 'present') {
    const dir = join(newRoot, bundleId);
    const state = await dirState(dir);
    if (state === 'present') return { kind: 'present', dir, relativeRoot: NOTES_DIR };
    if (state === 'invalid') return { kind: 'invalid' };
  }
  // An invalid legacy root (file or symlink) is treated as missing so it doesn't turn missing bundles into errors.
  const scratch = await dirState(join(project, '.scratch'));
  if (scratch !== 'present') return { kind: 'missing' };
  const legacyRoot = join(project, LEGACY_NOTES_DIR);
  const legacyState = await dirState(legacyRoot);
  if (legacyState !== 'present') return { kind: 'missing' };
  const dir = join(legacyRoot, bundleId);
  const state = await dirState(dir);
  if (state !== 'present') return state === 'invalid' ? { kind: 'invalid' } : { kind: 'missing' };
  return { kind: 'present', dir, relativeRoot: LEGACY_NOTES_DIR };
}

/**
 * `project` must already be verified via `verifyProject`. Idempotent:
 * if a bundle with this `bundleId` already exists, returns `istniejaca` without rewriting.
 */
export async function saveBundle(b: Binaries, project: string, bundle: VerifiedBundle): Promise<SaveResult> {
  const notesDir = join(project, NOTES_DIR);
  const targetDir = join(notesDir, bundle.bundleId);
  const tmpDir = join(notesDir, `${TMP_PREFIX}${bundle.bundleId}-${randomBytes(4).toString('hex')}`);
  // Longest path we may create: tmpDir + longest allowed screenshot filename.
  if (Buffer.byteLength(join(tmpDir, 'uwaga-0000-abcdefgh.png')) > PATH_BYTE_LIMIT) {
    throw new HostError('za_duzy', 'project path too long');
  }

  // Retrying a bundle from the legacy directory must not create a shadow copy in `.herestt`.
  const loc = await locateBundle(project, bundle.bundleId);
  if (loc.kind === 'invalid') throw new HostError('sciezka_symlink', 'bundle directory is not a regular directory');
  if (loc.kind === 'present' && (await targetState(loc.dir)) === 'complete') {
    return makeResult(project, bundle.bundleId, 'istniejaca', await gitWarnings(b, project, bundle.bundleId, loc.relativeRoot), loc.relativeRoot);
  }

  try {
    await ensureNonSymlinkDir(notesDir);
    await ensureIgnored(notesDir);
    await cleanStaleTmp(notesDir);
    if ((await targetState(targetDir)) === 'complete') {
      return makeResult(project, bundle.bundleId, 'istniejaca', await gitWarnings(b, project, bundle.bundleId));
    }

    await fsp.mkdir(tmpDir, { mode: 0o700 });
    try {
      for (const [name, data] of bundle.files) await writeNewFile(join(tmpDir, name), data);
      await writeNewFile(join(tmpDir, JSON_FILE), bundle.json);
      await writeNewFile(join(tmpDir, MD_FILE), bundle.markdown);
      await fsp.rename(tmpDir, targetDir);
    } catch (e) {
      await fsp.rm(tmpDir, { recursive: true, force: true });
      // A concurrent write for the same bundle ID won the race.
      const code = (e as NodeJS.ErrnoException).code;
      if ((code === 'ENOTEMPTY' || code === 'EEXIST') && (await targetState(targetDir)) === 'complete') {
        return makeResult(project, bundle.bundleId, 'istniejaca', await gitWarnings(b, project, bundle.bundleId));
      }
      throw e;
    }
  } catch (e) {
    throw fromSystemError(e, 'save bundle');
  }

  return makeResult(project, bundle.bundleId, 'zapisana', await gitWarnings(b, project, bundle.bundleId));
}

/**
 * A committed `!*` or higher-level rule could un-ignore the bundle.
 * Checked on `istniejaca` as well so retries after a dropped response still report warnings.
 */
async function gitWarnings(b: Binaries, project: string, bundleId: string, dir = NOTES_DIR): Promise<string[]> {
  return (await gitIsIgnored(b, project, join(dir, bundleId, MD_FILE))) ? [] : ['nie_ignorowane'];
}

/** For `typ: 'prompt'`: resolves an existing bundle path or throws. */
export async function existingBundlePath(project: string, bundleId: string): Promise<SaveResult> {
  verifyBundleId(bundleId);
  try {
    const loc = await locateBundle(project, bundleId);
    if (loc.kind === 'invalid') throw new HostError('sciezka_symlink', 'bundle directory is not a regular directory');
    if (loc.kind !== 'present' || (await targetState(loc.dir)) !== 'complete') {
      throw new HostError('id_niepoprawne', 'no bundle with this bundleId');
    }
    return makeResult(project, bundleId, 'istniejaca', [], loc.relativeRoot);
  } catch (e) {
    if (e instanceof HostError) throw e;
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new HostError('id_niepoprawne', 'no bundle with this bundleId');
    throw fromSystemError(e, 'read bundle');
  }
}
