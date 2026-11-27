import { constants as C, promises as fsp } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { HostError } from './errors';

/**
 * Origin -> project mappings are owned by the host: the extension cannot pass
 * an arbitrary repo path to `deliver` (it only passes an origin). Changing a
 * mapping requires an explicit `mapuj` request.
 *
 * A damaged mappings file is an error, never a silent reset.
 */

export const MAPPINGS_FILE = 'mapowania.json';

/**
 * Reclaims a lock directory older than 10 s (left behind by a killed process).
 * Only removes it when two consecutive `stat` calls observe the exact same
 * `(ino, mtimeMs)` so a freshly acquired lock is never removed underneath
 * another process. Returns true if the stale lock was reclaimed.
 */
export async function reclaimStaleLock(lockPath: string): Promise<boolean> {
  try {
    const stale = await fsp.stat(lockPath);
    if (Date.now() - stale.mtimeMs <= 10_000) return false;
    const still = await fsp.stat(lockPath);
    if (still.ino !== stale.ino || still.mtimeMs !== stale.mtimeMs) return false;
    await fsp.rmdir(lockPath);
    return true;
  } catch {
    return false; // Lock disappeared on its own — caller retries.
  }
}

type MappingsFile = { wersja: 1; mapowania: Record<string, string> };

export async function loadMappings(dir: string): Promise<Map<string, string>> {
  let raw: string;
  try {
    const st = await fsp.lstat(join(dir, MAPPINGS_FILE));
    if (!st.isFile()) throw new HostError('konfiguracja', `${MAPPINGS_FILE} is not a regular file`);
    raw = await fsp.readFile(join(dir, MAPPINGS_FILE), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
    throw e;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HostError('konfiguracja', `${MAPPINGS_FILE} is damaged — fix or remove it manually`);
  }
  const file = parsed as Partial<MappingsFile> | null;
  if (typeof file !== 'object' || file === null || file.wersja !== 1 || typeof file.mapowania !== 'object' || file.mapowania === null) {
    throw new HostError('konfiguracja', `${MAPPINGS_FILE}: unsupported format`);
  }
  const result = new Map<string, string>();
  for (const [origin, project] of Object.entries(file.mapowania)) {
    if (typeof project === 'string') result.set(origin, project);
  }
  return result;
}

/** Cross-process lock spans reading, updating, and atomically replacing the whole file. */
export async function saveMapping(dir: string, origin: string, project: string): Promise<void> {
  const lockPath = join(dir, `${MAPPINGS_FILE}.lock`);
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      await fsp.mkdir(lockPath, { mode: 0o700 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (await reclaimStaleLock(lockPath)) continue;
      if (Date.now() >= deadline) {
        throw new HostError('konfiguracja', `${MAPPINGS_FILE} is locked by another write — if none is running, remove ${lockPath}`);
      }
      await new Promise(r => setTimeout(r, 25));
    }
  }
  const tmp = join(dir, `.${MAPPINGS_FILE}.${randomBytes(4).toString('hex')}`);
  try {
    const mappings = await loadMappings(dir);
    mappings.set(origin, project);
    const content: MappingsFile = {
      wersja: 1,
      mapowania: Object.fromEntries([...mappings].sort(([a], [b]) => a.localeCompare(b))),
    };
    const fh = await fsp.open(tmp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
    try {
      await fh.writeFile(`${JSON.stringify(content, null, 2)}\n`);
    } finally {
      await fh.close();
    }
    await fsp.rename(tmp, join(dir, MAPPINGS_FILE));
  } finally {
    try {
      await fsp.rm(tmp, { force: true });
    } finally {
      await fsp.rmdir(lockPath);
    }
  }
}
