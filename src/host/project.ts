import { promises as fsp } from 'node:fs';
import { isAbsolute, sep } from 'node:path';
import { FOLDER_PICKER_PROMPT_LIMIT, FOLDER_PICKER_TIMEOUT_MS, LIMITS } from '../shared/protocol';
import { HostError } from './errors';
import type { Binaries } from './config';
import { loadMappings, saveMapping } from './mappings';
import { gitToplevel, lsofCwd, lsofListening, osascriptChooseFolder, SYSTEM_OSASCRIPT } from './exec';

const PATH_LIMIT = 1024;

/** Returns true when `path` is inside `project` on a path-segment boundary (`/a/proj-2` is NOT inside `/a/proj`). */
export function isInside(project: string, path: string): boolean {
  return path === project || path.startsWith(project + sep);
}

/** Validates a project path from the extension: absolute, existing, and its realpath equals its git toplevel. */
export async function verifyProject(b: Binaries, raw: unknown): Promise<string> {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > PATH_LIMIT) {
    throw new HostError('zadanie_niepoprawne', 'project: invalid length');
  }
  if (!isAbsolute(raw) || raw.includes('\0')) throw new HostError('zadanie_niepoprawne', 'project: absolute path required');
  let real: string;
  try {
    real = await fsp.realpath(raw);
  } catch {
    throw new HostError('projekt_nie_istnieje', 'project: directory does not exist');
  }
  const top = await gitToplevel(b, real);
  if (top === null) throw new HostError('projekt_nie_git', 'project: not a git repository');
  const topReal = await fsp.realpath(top);
  if (topReal !== real) throw new HostError('projekt_nie_toplevel', 'project: subdirectory of a repository, not its root', topReal);
  return real;
}

/**
 * macOS native folder picker. Returns the chosen path or `null` when cancelled;
 * does NOT verify it is a git repo (`mapOrigin` handles that via the same path
 * as manual entry). Outside macOS without an explicit configured binary: returns
 * `zadanie_niepoprawne`, matching older hosts so the extension hides the button.
 */
export async function chooseFolder(b: Binaries, rawPrompt: unknown, timeoutMs: number = FOLDER_PICKER_TIMEOUT_MS): Promise<string | null> {
  if (typeof rawPrompt !== 'string' || rawPrompt.length === 0 || rawPrompt.length > FOLDER_PICKER_PROMPT_LIMIT || rawPrompt.includes('\0')) {
    throw new HostError('zadanie_niepoprawne', 'prompt: invalid length');
  }
  if (b.osascript === undefined && process.platform !== 'darwin') {
    throw new HostError('zadanie_niepoprawne', 'folder picker: macOS only');
  }
  return osascriptChooseFolder(b.osascript ?? SYSTEM_OSASCRIPT, rawPrompt, timeoutMs);
}

export type ParsedOrigin = { origin: string; local: boolean; port: number };

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Accepts only a clean http(s) origin matching `URL#origin` verbatim. */
export function parseOrigin(raw: unknown): ParsedOrigin {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > LIMITS.originChars) {
    throw new HostError('origin_niepoprawny', 'origin: invalid length');
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HostError('origin_niepoprawny', 'origin: not a URL');
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.origin !== raw) {
    throw new HostError('origin_niepoprawny', 'origin: bare http(s) origin required, e.g. http://localhost:3000');
  }
  const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
  // Chrome resolves `*.localhost` to loopback, so treat it as a local server too.
  const local = LOCAL_HOSTS.has(url.hostname) || url.hostname.endsWith('.localhost');
  return { origin: url.origin, local, port };
}

/**
 * lsof -> PIDs -> cwd -> git toplevel (realpath), deduplicated.
 * `complete` indicates whether every listening process on the port was resolved
 * to a git toplevel (or nothing is listening). Unreadable cwds (another user) or
 * non-git processes mark the picture incomplete so empty `candidates` is never
 * mistaken for an idle port.
 */
export type LsofCandidates = { candidates: string[]; complete: boolean };

export async function lsofCandidates(b: Binaries, port: number): Promise<LsofCandidates> {
  const pids = await lsofListening(b, port);
  if (pids.length === 0) return { candidates: [], complete: true };
  const toplevels = new Set<string>();
  let complete = true;
  for (const pid of pids) {
    const cwd = await lsofCwd(b, pid);
    const top = cwd === null ? null : await gitToplevel(b, cwd);
    if (top === null) {
      complete = false;
      continue;
    }
    try {
      toplevels.add(await fsp.realpath(top));
    } catch {
      complete = false; // Repo disappeared between calls.
    }
  }
  return { candidates: [...toplevels].sort(), complete };
}

export type ResolveResult = { projekt: string | null; zrodlo: 'mapowanie' | 'lsof' | 'brak'; kandydaci: string[] };

/**
 * Origin resolution rule:
 * - remote origin: saved mapping or nothing;
 * - localhost: saved mapping applies only when the port picture is complete and
 *   either nobody is listening (stopped dev server does not block delivery) or
 *   the single listening repo matches the mapping; otherwise return a proposal
 *   for the user to confirm.
 */
export async function resolveOrigin(b: Binaries, configDir: string, rawOrigin: unknown): Promise<ResolveResult> {
  const parsed = parseOrigin(rawOrigin);
  const saved = (await loadMappings(configDir)).get(parsed.origin) ?? null;
  if (!parsed.local) {
    return saved === null ? { projekt: null, zrodlo: 'brak', kandydaci: [] } : { projekt: saved, zrodlo: 'mapowanie', kandydaci: [saved] };
  }
  const { candidates, complete } = await lsofCandidates(b, parsed.port);
  if (saved !== null && complete && (candidates.length === 0 || (candidates.length === 1 && candidates[0] === saved))) {
    return { projekt: saved, zrodlo: 'mapowanie', kandydaci: candidates };
  }
  return { projekt: null, zrodlo: complete && candidates.length === 0 && saved === null ? 'brak' : 'lsof', kandydaci: candidates };
}

/** Reading status does not require the dev server to still be running; never used for writes or prompts. */
export async function projectForStatus(b: Binaries, configDir: string, rawOrigin: unknown): Promise<string> {
  const origin = parseOrigin(rawOrigin).origin;
  const project = (await loadMappings(configDir)).get(origin);
  if (project === undefined) throw new HostError('projekt_nieznany', 'no confirmed project for this origin');
  return verifyProject(b, project);
}

/** For `agents`/`deliver`/`prompt`: requires a confirmed mapping, re-checked and verified as a git toplevel. */
export async function projectForOrigin(b: Binaries, configDir: string, rawOrigin: unknown): Promise<string> {
  const parsed = parseOrigin(rawOrigin);
  const resolved = await resolveOrigin(b, configDir, parsed.origin);
  if (resolved.zrodlo !== 'mapowanie' || resolved.projekt === null) {
    if (resolved.zrodlo === 'brak') {
      throw new HostError('projekt_nieznany', 'no confirmed project for this origin — map a project first');
    }
    if (resolved.kandydaci.length === 0) {
      throw new HostError('projekt_nieznany', `a process with an unreadable repository is listening on port ${parsed.port} — confirm the project`);
    }
    throw new HostError('projekt_nieznany', `a server from a different repository is running on port ${parsed.port} — confirm the project`);
  }
  return verifyProject(b, resolved.projekt);
}

/** Confirms origin -> project mapping: project must be a git toplevel, and for localhost must match an active lsof candidate. */
export async function mapOrigin(b: Binaries, configDir: string, rawOrigin: unknown, rawProject: unknown): Promise<string> {
  const parsed = parseOrigin(rawOrigin);
  const project = await verifyProject(b, rawProject);
  if (parsed.local) {
    const { candidates, complete } = await lsofCandidates(b, parsed.port);
    if (!candidates.includes(project)) {
      throw new HostError(
        'projekt_nieznany',
        complete
          ? `no server from this repository is running on port ${parsed.port}`
          : `cannot confirm that a server from this repository is running on port ${parsed.port} (cannot inspect server process)`,
      );
    }
  }
  await saveMapping(configDir, parsed.origin, project);
  return project;
}
