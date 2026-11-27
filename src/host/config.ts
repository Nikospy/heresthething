import { constants as C, promises as fsp } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { HostError } from './errors';

/**
 * Configuration written by the installer next to the installed host.
 *
 * Why a file instead of PATH: Chrome launched from the Dock passes a minimal
 * `PATH=/usr/bin:/bin:/usr/sbin:/sbin` to the host — Homebrew/user binaries
 * are missing and bare `git` resolves to Apple Git. The host never searches
 * PATH itself; it only runs verified absolute paths recorded at install time.
 */

export type Binaries = {
  git: string;
  lsof: string;
  /** Legacy Herdr TUI: present only when detected during install. */
  herdr?: string;
  /** herdr-core (`hc`): present only when detected during install; absence does not disable TUI. */
  hc?: string;
  /** Native folder picker binary. Defaults to `/usr/bin/osascript` on macOS; primarily used by tests. */
  osascript?: string;
};

export type Config = {
  wersja: 1;
  /** Extension ID from `src/shared/extension-id.txt`; compared against argv from Chrome. */
  idWtyczki: string;
  binarki: Binaries;
};

export const CONFIG_FILE = 'config.json';
const EXTENSION_ID_PATTERN = /^[a-p]{32}$/;

async function verifyBinary(name: string, path: unknown): Promise<string> {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) {
    throw new HostError('konfiguracja', `binary ${name}: absolute path required`);
  }
  try {
    await fsp.access(path, C.X_OK);
  } catch {
    throw new HostError('konfiguracja', `binary ${name}: ${path} does not exist or is not executable — re-run the installer`);
  }
  return path;
}

/**
 * Reads `config.json` from the install directory. The file must be a regular
 * file owned by the current user with no group/other permissions, preventing
 * another user from swapping binary paths.
 */
export async function loadConfig(dir: string): Promise<Config> {
  const file = join(dir, CONFIG_FILE);
  let st;
  try {
    st = await fsp.lstat(file);
  } catch {
    throw new HostError('konfiguracja', `missing ${CONFIG_FILE} — run the installer`);
  }
  if (!st.isFile()) throw new HostError('konfiguracja', `${CONFIG_FILE} is not a regular file`);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new HostError('konfiguracja', `${CONFIG_FILE} is owned by another user`);
  }
  if ((st.mode & 0o077) !== 0) throw new HostError('konfiguracja', `${CONFIG_FILE} permissions are too wide (0600 required)`);

  let raw: unknown;
  try {
    raw = JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    throw new HostError('konfiguracja', `${CONFIG_FILE} is not valid JSON`);
  }
  const cfg = raw as Partial<Record<string, unknown>> | null;
  if (typeof cfg !== 'object' || cfg === null || cfg.wersja !== 1) throw new HostError('konfiguracja', 'unsupported config version');
  if (typeof cfg.idWtyczki !== 'string' || !EXTENSION_ID_PATTERN.test(cfg.idWtyczki)) throw new HostError('konfiguracja', 'invalid extension id');
  const bins = cfg.binarki as Partial<Record<string, unknown>> | null | undefined;
  if (typeof bins !== 'object' || bins === null) throw new HostError('konfiguracja', 'missing binarki section');

  // Optional binaries: without them only terminal agent delivery is unavailable. A configured broken path is still an error.
  const herdr = bins.herdr === undefined || bins.herdr === null ? undefined : await verifyBinary('herdr', bins.herdr);
  const hc = bins.hc === undefined || bins.hc === null ? undefined : await verifyBinary('hc', bins.hc);
  const osascript = bins.osascript === undefined || bins.osascript === null ? undefined : await verifyBinary('osascript', bins.osascript);

  return {
    wersja: 1,
    idWtyczki: cfg.idWtyczki,
    binarki: {
      git: await verifyBinary('git', bins.git),
      lsof: await verifyBinary('lsof', bins.lsof),
      ...(herdr !== undefined ? { herdr } : {}),
      ...(hc !== undefined ? { hc } : {}),
      ...(osascript !== undefined ? { osascript } : {}),
    },
  };
}
