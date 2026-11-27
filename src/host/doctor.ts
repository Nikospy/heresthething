/**
 * `heresthething doctor`: read-only local diagnostic report. Sends nothing and writes nothing.
 * (The smoke test starts the local host; successful pings are not logged, so `host.log` is the only file that could change on error.)
 *
 * Principles:
 * - allowlist only: only values computed by us (flags, counts, versions, codes) appear in the report;
 *   file contents, project names, and external CLI stdout/stderr are never printed,
 * - every check runs inside `safely` with bounded sizes and timeouts,
 * - not being installed is a normal state (exit code 0).
 *
 * Installer helpers are injected via `DoctorTools` because `installer.ts` runs `await main()` at module top level.
 */
import { spawnSync } from 'node:child_process';
import { accessSync, closeSync, constants, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { arch, release } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import {
  firstAction,
  hasError,
  render,
  row,
  safely,
  type Lang,
  type Mask,
  type Row,
  type Section,
} from '../shared/diagnostics';
import { PROTOCOL_RANGE } from '../shared/protocol';

export interface DoctorJournal {
  idWtyczki: string;
  stan: string;
  wybor: { przegladarki: string[]; agenci: string[] };
  kroki: Array<{ ok: boolean }>;
}

export type DoctorJournalRead = { kind: 'missing' } | { kind: 'invalid' } | { kind: 'ok'; journal: DoctorJournal };

export interface DoctorBrowser {
  id: string;
  name: string;
  verified: boolean;
}

export interface DoctorAgent {
  id: string;
  binary: string;
  name: string;
}

export interface DoctorTools {
  browsers: readonly DoctorBrowser[];
  agents: readonly DoctorAgent[];
  isAppInstalled(browser: DoctorBrowser, home: string): boolean;
  hasExtension(home: string, browser: DoctorBrowser, id: string): boolean | undefined;
  manifestPath(home: string, profile: string | undefined, browser: DoctorBrowser, name?: string): string;
  legacyConfigDir(home: string, profile: string | undefined): string;
  findOnPath(name: string, pathEnv: string): string | undefined;
  selectNode(pl: boolean): { path: string; warning?: string | undefined } | undefined;
  isXcodeAvailable(): boolean;
  readJournal(path: string): DoctorJournalRead;
  configDir(home: string, profile: string | undefined): string;
}

export interface DoctorContext {
  pl: boolean;
  home: string;
  profile: string | undefined;
  version: string;
  platform: string;
  tools: DoctorTools;
}

const ID_PATTERN = /^[a-p]{32}$/;
const PROGRAM_FILES = ['host.mjs', 'mcp.mjs', 'uruchom-host.sh', 'config.json'] as const;
const LAUNCHD_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const FILE_LIMIT = 64 * 1024;
const MAPPINGS_LIMIT = 1024 * 1024;
const RESPONSE_LIMIT = 64 * 1024;
const LOG_TAIL_BYTES = 256 * 1024;
const LOG_MAX_ENTRIES = 200;

/** Reads a regular file (never a symlink) up to `limit` bytes as UTF-8, or returns `null`. */
function readFileBounded(path: string, limit: number): string | null {
  let fd: number | undefined;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > limit) return null;
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(stat.size);
    const bytes = readSync(fd, buf, 0, stat.size, 0);
    return buf.subarray(0, bytes).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure.
      }
    }
  }
}

/** Reads the tail of a file (<= `limit` bytes) and reports whether the start was truncated mid-line. */
function readFileTail(path: string, limit: number): { text: string; truncated: boolean } | null {
  let fd: number | undefined;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) return null;
    const len = Math.min(stat.size, limit);
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(len);
    const bytes = readSync(fd, buf, 0, len, stat.size - len);
    return { text: buf.subarray(0, bytes).toString('utf8'), truncated: stat.size > limit };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure.
      }
    }
  }
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

function isExecutable(path: string): boolean {
  try {
    const st = lstatSync(path);
    if (!st.isFile() && !st.isSymbolicLink()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function smokeTimeoutMs(): number {
  const raw = Number(process.env.HERESTT_DOCTOR_TIMEOUT_MS);
  return Number.isInteger(raw) && raw >= 100 && raw <= 60_000 ? raw : 10_000;
}

interface ParsedConfig {
  id: string;
  binaries: Record<string, string>;
}

type ConfigRead = { kind: 'missing' } | { kind: 'invalid'; reason: string } | { kind: 'ok'; config: ParsedConfig };

function readConfig(dir: string): ConfigRead {
  const raw = readFileBounded(join(dir, 'config.json'), FILE_LIMIT);
  if (raw === null) return exists(join(dir, 'config.json')) ? { kind: 'invalid', reason: 'unreadable' } : { kind: 'missing' };
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { kind: 'invalid', reason: 'invalid JSON' };
  }
  const c = data as Record<string, unknown> | null;
  if (typeof c !== 'object' || c === null || Array.isArray(c) || c.wersja !== 1) return { kind: 'invalid', reason: 'unknown config version' };
  if (typeof c.idWtyczki !== 'string' || !ID_PATTERN.test(c.idWtyczki)) return { kind: 'invalid', reason: 'invalid extension id' };
  const b = c.binarki as Record<string, unknown> | null | undefined;
  if (typeof b !== 'object' || b === null || Array.isArray(b)) return { kind: 'invalid', reason: 'missing binaries section' };
  const binaries: Record<string, string> = {};
  for (const name of ['git', 'lsof', 'herdr', 'hc', 'osascript']) {
    const value = b[name];
    if (value === undefined || value === null) {
      if (name === 'git' || name === 'lsof') return { kind: 'invalid', reason: `missing ${name}` };
      continue;
    }
    if (typeof value !== 'string') return { kind: 'invalid', reason: `invalid ${name} entry` };
    binaries[name] = value;
  }
  return { kind: 'ok', config: { id: c.idWtyczki, binaries } };
}

type SmokeResult = { ok: true; hostVersion: string; protocolVersion: number } | { ok: false; reason: string };

/** Sends a single native messaging `ping` frame through the launcher under minimal launchd PATH. Never throws. */
function runSmoke(launcher: string, id: string, home: string): SmokeResult {
  const req = Buffer.from(JSON.stringify({ typ: 'ping', zakres: { od: PROTOCOL_RANGE.od, do: PROTOCOL_RANGE.do }, wersja: PROTOCOL_RANGE.od, idZadania: 'doctor' }));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(req.length, 0);
  const res = spawnSync(launcher, [`chrome-extension://${id}/`], {
    input: Buffer.concat([header, req]),
    env: { PATH: LAUNCHD_PATH, HOME: home, USER: process.env.USER ?? '' },
    timeout: smokeTimeoutMs(),
    maxBuffer: RESPONSE_LIMIT,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  if (res.error !== undefined) {
    const code = (res.error as NodeJS.ErrnoException).code;
    if (code === 'ETIMEDOUT') return { ok: false, reason: 'timed out' };
    if (code === 'ENOBUFS') return { ok: false, reason: 'unreadable response' };
    return { ok: false, reason: 'failed to start' };
  }
  const buf = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.alloc(0);
  let response: unknown = null;
  try {
    const len = buf.length >= 4 ? buf.readUInt32LE(0) : -1;
    if (len >= 0 && len <= buf.length - 4) response = JSON.parse(buf.subarray(4, 4 + len).toString('utf8'));
  } catch {
    // Handled below.
  }
  const o = response as Record<string, unknown> | null;
  if (res.status !== 0) return { ok: false, reason: `exit code ${typeof res.status === 'number' ? res.status : '?'}` };
  if (typeof o !== 'object' || o === null || o.ok !== true || o.typ !== 'ping') return { ok: false, reason: 'unreadable response' };
  const hostVersion = typeof o.wersjaHosta === 'string' && /^[\w.+-]{1,20}$/.test(o.wersjaHosta) ? o.wersjaHosta : '?';
  const protocolVersion = typeof o.wersja === 'number' && Number.isInteger(o.wersja) && o.wersja > 0 && o.wersja < 1000 ? o.wersja : 0;
  return { ok: true, hostVersion, protocolVersion };
}

function connectCommand(ctx: DoctorContext): string {
  return ctx.version === '' ? 'npx heresthething' : `npx heresthething@${ctx.version}`;
}

function systemSection(ctx: DoctorContext, lang: Lang): Section {
  const rows: Row[] = [];
  rows.push(...safely('system', () => row('info', 'system', lang, { detail: `${ctx.platform} ${release()} ${arch()}` }), lang));
  rows.push(...safely('node', () => row('info', 'node', lang, { detail: process.version }), lang));
  rows.push(...safely('node_selected', () => {
    const selected = ctx.tools.selectNode(ctx.pl);
    if (selected === undefined) return row('error', 'node_brak', lang, { command: connectCommand(ctx) });
    const out = [row('info', 'node_wybrany', lang, { detail: selected.path })];
    if (selected.warning !== undefined) out.push(row('warn', 'node_wersjonowany', lang, { command: connectCommand(ctx) }));
    return out;
  }, lang));
  rows.push(...safely('xcode', () => (ctx.tools.isXcodeAvailable() ? row('ok', 'xcode', lang) : row('warn', 'xcode_brak', lang)), lang));
  return { title: lang === 'pl' ? 'System i narzędzia' : 'System and tools', rows };
}

function countMappings(dir: string): number | null {
  const raw = readFileBounded(join(dir, 'mapowania.json'), MAPPINGS_LIMIT);
  if (raw === null) return null;
  try {
    const data = JSON.parse(raw) as { mapowania?: unknown } | null;
    const m = data?.mapowania;
    return typeof m === 'object' && m !== null && !Array.isArray(m) ? Object.keys(m).length : null;
  } catch {
    return null;
  }
}

/** Summarizes the tail of `host.log`: total entries, error counts by safe code shape, and damaged lines. */
function summarizeLog(dir: string): { entries: number; errors: Map<string, number>; damaged: number; last?: string } | null {
  const tail = readFileTail(join(dir, 'host.log'), LOG_TAIL_BYTES);
  if (tail === null) return null;
  let lines = tail.text.split('\n').filter(l => l.length > 0);
  if (tail.truncated) lines = lines.slice(1);
  lines = lines.slice(-LOG_MAX_ENTRIES);
  const errors = new Map<string, number>();
  let damaged = 0;
  let last: string | undefined;
  for (const line of lines) {
    try {
      const entry = JSON.parse(line) as Record<string, unknown> | null;
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry) || typeof entry.ok !== 'boolean') {
        damaged++;
        continue;
      }
      if (entry.ok === false) {
        const code = typeof entry.kod === 'string' && /^[a-z_]{1,40}$/.test(entry.kod) ? entry.kod : 'inny';
        errors.set(code, (errors.get(code) ?? 0) + 1);
        if (typeof entry.t === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(entry.t)) last = entry.t;
      }
    } catch {
      damaged++;
    }
  }
  return { entries: lines.length, errors, damaged, ...(last === undefined ? {} : { last }) };
}

interface ProgramState {
  section: Section;
  /** True when any installed files remain (false on a fresh machine or after `undo`). */
  installed: boolean;
  config: ParsedConfig | undefined;
  journal: DoctorJournal | undefined;
}

function programSection(ctx: DoctorContext, lang: Lang, manifestsExist: boolean): ProgramState {
  const title = lang === 'pl' ? 'Program lokalny' : 'Local program';
  const dir = ctx.tools.configDir(ctx.home, ctx.profile);
  const rows: Row[] = [];
  const journal = ctx.tools.readJournal(join(dir, 'instalacja.json'));
  const anyFile = PROGRAM_FILES.some(name => exists(join(dir, name)));
  const reverted = journal.kind === 'ok' && journal.journal.stan === 'cofniecie';
  // After `undo`, the folder stays behind (mappings, log, journal) — not an error.
  if (!anyFile && (journal.kind !== 'ok' || reverted)) {
    if (manifestsExist) rows.push(row('error', 'plik_brak:program', lang, { command: connectCommand(ctx) }));
    else rows.push(row('info', 'nie_polaczono', lang));
    return { section: { title, rows }, installed: false, config: undefined, journal: undefined };
  }

  rows.push(row('info', 'katalog', lang, { detail: dir }));
  for (const name of PROGRAM_FILES) {
    rows.push(...safely(`file_${name}`, () => {
      const path = join(dir, name);
      const ok = name === 'uruchom-host.sh' ? isExecutable(path) : isRegularFile(path);
      return ok ? undefined : row('error', `plik_brak:${name}`, lang, { command: connectCommand(ctx) });
    }, lang));
  }

  const cfgRead = readConfig(dir);
  if (cfgRead.kind === 'invalid') rows.push(row('error', 'config_zly', lang, { detail: cfgRead.reason, command: connectCommand(ctx) }));
  if (cfgRead.kind !== 'missing') {
    rows.push(...safely('config_mode', () => {
      const mode = lstatSync(join(dir, 'config.json')).mode;
      return (mode & 0o077) !== 0 ? row('warn', 'config_prawa', lang, { command: connectCommand(ctx) }) : undefined;
    }, lang));
  }
  if (cfgRead.kind === 'ok') {
    for (const [name, path] of Object.entries(cfgRead.config.binaries)) {
      rows.push(...safely(`binary_${name}`, () => (isAbsolute(path) && isExecutable(path)
        ? undefined
        : row('error', `binarka_brak:${name}`, lang, { command: connectCommand(ctx) })), lang));
    }
  }

  if (journal.kind === 'invalid') rows.push(row('warn', 'dziennik_zly', lang, { command: connectCommand(ctx) }));
  if (journal.kind === 'ok') {
    const j = journal.journal;
    if (j.stan === 'czesciowy' || j.kroki.some(s => s.ok === false)) {
      rows.push(row('warn', 'dziennik_czesciowy', lang, { command: connectCommand(ctx) }));
    }
    if (cfgRead.kind === 'ok' && j.idWtyczki !== cfgRead.config.id) {
      rows.push(row('error', 'id_rozne', lang, { command: connectCommand(ctx) }));
    }
  }

  rows.push(...safely('mappings', () => {
    const count = countMappings(dir);
    return count === null ? undefined : row('info', 'mapowania', lang, { detail: String(count) });
  }, lang));

  rows.push(...safely('log', () => {
    const log = summarizeLog(dir);
    if (log === null) return undefined;
    const out: Row[] = [];
    const totalErrors = [...log.errors.values()].reduce((a, b) => a + b, 0);
    const codes = [...log.errors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, n]) => `${k}×${n}`).join(', ');
    const detail = totalErrors === 0
      ? `0 / ${log.entries}`
      : `${totalErrors} / ${log.entries}: ${codes}${log.last === undefined ? '' : `; ${lang === 'pl' ? 'ostatni' : 'last'} ${log.last}`}`;
    out.push(row('info', 'log_bledy', lang, { detail }));
    if (log.damaged > 0) out.push(row('info', 'log_uszkodzony', lang, { detail: String(log.damaged) }));
    return out;
  }, lang));

  if (cfgRead.kind === 'ok') {
    const launcher = join(dir, 'uruchom-host.sh');
    if (isExecutable(launcher)) {
      const id = cfgRead.config.id;
      rows.push(...safely('smoke', () => {
        const res = runSmoke(launcher, id, ctx.home);
        return res.ok
          ? row('ok', 'host_ping_ok', lang, { detail: `program ${res.hostVersion}, ${lang === 'pl' ? 'protokół' : 'protocol'} ${res.protocolVersion}` })
          : row('error', 'host_ping_blad', lang, { detail: res.reason, command: connectCommand(ctx) });
      }, lang));
    }
  }
  return {
    section: { title, rows },
    installed: true,
    config: cfgRead.kind === 'ok' ? cfgRead.config : undefined,
    journal: journal.kind === 'ok' ? journal.journal : undefined,
  };
}

function buildMasks(ctx: DoctorContext): Mask[] {
  const result: Mask[] = [];
  const push = (prefix: string | undefined, as: string): void => {
    if (prefix === undefined || prefix.length === 0) return;
    result.push({ prefix, as });
    try {
      const real = realpathSync(prefix);
      if (real !== prefix) result.push({ prefix: real, as });
    } catch {
      // Missing directory: given string is enough.
    }
  };
  push(ctx.home, '~');
  push(ctx.profile, '<profile>');
  return result;
}

/** Managed preferences plist identifiers per browser; Arc has none. Checks presence only without reading content. */
const MANAGED_PLISTS: Record<string, string> = {
  chrome: 'com.google.Chrome',
  edge: 'com.microsoft.Edge',
  brave: 'com.brave.Browser',
  vivaldi: 'com.vivaldi.Vivaldi',
};

function isManagedBrowser(id: string, home: string): boolean {
  const plist = MANAGED_PLISTS[id];
  if (plist === undefined) return false;
  const dir = process.env.HERESTT_MANAGED_PREFS !== undefined && process.env.HERESTT_MANAGED_PREFS.length > 0
    ? process.env.HERESTT_MANAGED_PREFS
    : '/Library/Managed Preferences';
  const user = process.env.USER !== undefined && process.env.USER.length > 0 ? process.env.USER : basename(home);
  return isRegularFile(join(dir, `${plist}.plist`)) || isRegularFile(join(dir, user, `${plist}.plist`));
}

function presenceText(present: boolean, lang: Lang, label: string): string {
  return lang === 'pl' ? `${label} ${present ? 'jest' : 'brak'}` : `${label} ${present ? 'present' : 'missing'}`;
}

function browsersSection(ctx: DoctorContext, lang: Lang, state: ProgramState): Section {
  const t = ctx.tools;
  const rows: Row[] = [];
  const launcher = join(t.configDir(ctx.home, ctx.profile), 'uruchom-host.sh');
  for (const browser of t.browsers) {
    rows.push(...safely(`browser_${browser.id}`, () => {
      const path = t.manifestPath(ctx.home, ctx.profile, browser);
      const hasManifest = isRegularFile(path);
      const hasApp = t.isAppInstalled(browser, ctx.home);
      if (!hasApp && !hasManifest) return undefined;
      const id = state.config?.id;
      const ext = id === undefined ? undefined : t.hasExtension(ctx.home, browser, id);
      const summary = [
        presenceText(hasApp, lang, lang === 'pl' ? 'aplikacja' : 'app'),
        presenceText(hasManifest, lang, lang === 'pl' ? 'opis połączenia' : 'connection description'),
        ext === undefined
          ? (lang === 'pl' ? 'wtyczka w profilu nieznana' : 'extension in profile unknown')
          : presenceText(ext, lang, lang === 'pl' ? 'wtyczka w profilu' : 'extension in profile'),
      ].join(', ');
      const suffix = browser.verified ? '' : (lang === 'pl' ? ' (niesprawdzone)' : ' (not verified here)');
      const out: Row[] = [row('info', 'przegladarka', lang, { detail: `${browser.name}${suffix}: ${summary}` })];
      const cmd = connectCommand(ctx);
      if (hasManifest) {
        const raw = readFileBounded(path, FILE_LIMIT);
        let manifest: Record<string, unknown> | null = null;
        try {
          const parsed: unknown = raw === null ? null : JSON.parse(raw);
          manifest = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
        } catch {
          manifest = null;
        }
        if (manifest === null) {
          out.push(row('error', 'manifest_zly', lang, { detail: browser.name, command: cmd }));
        } else {
          if (id !== undefined) {
            const origins = manifest.allowed_origins;
            const matches = Array.isArray(origins) && origins.length === 1 && origins[0] === `chrome-extension://${id}/`;
            if (!matches) out.push(row('error', 'manifest_origin_inny', lang, { detail: browser.name, command: cmd }));
          }
          if (manifest.path !== launcher) out.push(row('error', 'manifest_sciezka_inna', lang, { detail: browser.name, command: cmd }));
          if (ext === false) out.push(row('warn', 'wtyczki_brak_w_profilu', lang, { detail: browser.name, command: cmd }));
        }
      } else if (state.installed && (ext === true || state.journal?.wybor.przegladarki.includes(browser.id) === true)) {
        out.push(row('warn', 'manifest_brak', lang, { detail: browser.name, command: cmd }));
      }
      if (isManagedBrowser(browser.id, ctx.home)) out.push(row('warn', 'przegladarka_zarzadzana', lang, { detail: browser.name }));
      return out;
    }, lang));
  }
  return { title: lang === 'pl' ? 'Przeglądarki' : 'Browsers', rows };
}

function agentTimeoutMs(): number {
  const raw = Number(process.env.HERESTT_DOCTOR_TIMEOUT_MS);
  return Number.isInteger(raw) && raw >= 100 && raw <= 60_000 ? raw : 20_000;
}

function agentsSection(ctx: DoctorContext, lang: Lang, state: ProgramState): Section {
  const rows: Row[] = [];
  const mcp = join(ctx.tools.configDir(ctx.home, ctx.profile), 'mcp.mjs');
  let anyRegistered = false;
  for (const agent of ctx.tools.agents) {
    rows.push(...safely(`agent_${agent.id}`, () => {
      const bin = ctx.tools.findOnPath(agent.binary, process.env.PATH ?? '');
      if (bin === undefined) return row('info', 'agent_brak', lang, { detail: agent.name });
      // Only inspect exit code and whether output mentions the expected `mcp.mjs` path; never print raw CLI output.
      const res = spawnSync(bin, ['mcp', 'get', 'herestt'], {
        encoding: 'utf8',
        timeout: agentTimeoutMs(),
        maxBuffer: 256 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const output = `${typeof res.stdout === 'string' ? res.stdout : ''}${typeof res.stderr === 'string' ? res.stderr : ''}`;
      if (res.error === undefined && res.status === 0) {
        anyRegistered = true;
        if (output.includes('mcp.mjs') && !output.includes(mcp)) {
          return row('warn', 'agent_wpis_inna_sciezka', lang, { detail: agent.name, command: connectCommand(ctx) });
        }
        return row('ok', 'agent_wpis_ok', lang, { detail: agent.name });
      }
      // An agent not chosen during install is informational rather than a warning.
      const selected = state.journal === undefined || state.journal.wybor.agenci.includes(agent.id);
      return row(selected ? 'warn' : 'info', 'agent_bez_wpisu', lang, { detail: agent.name, command: connectCommand(ctx) });
    }, lang));
  }
  if (anyRegistered) rows.push(row('info', 'agent_nowa_sesja', lang));
  return { title: lang === 'pl' ? 'Agenci' : 'Agents', rows };
}

function legacyTracesSection(ctx: DoctorContext, lang: Lang): Section | undefined {
  const t = ctx.tools;
  const rows = safely('legacy_traces', () => {
    let count = exists(t.legacyConfigDir(ctx.home, ctx.profile)) ? 1 : 0;
    for (const browser of t.browsers) {
      if (exists(t.manifestPath(ctx.home, ctx.profile, browser, 'pl.tryb_uwag.host.json'))) count++;
    }
    return count === 0 ? undefined : row('warn', 'stare_slady', lang, { detail: String(count), command: connectCommand(ctx) });
  }, lang);
  return rows.length === 0 ? undefined : { title: lang === 'pl' ? 'Ślady starej wersji' : 'Traces of the old version', rows };
}

/** Collects all report sections. Never throws. */
export function collectReport(ctx: DoctorContext): Section[] {
  const lang: Lang = ctx.pl ? 'pl' : 'en';
  const t = ctx.tools;
  const manifestsExist = t.browsers.some(b => {
    try {
      return isRegularFile(t.manifestPath(ctx.home, ctx.profile, b));
    } catch {
      return false;
    }
  });
  const sections: Section[] = [systemSection(ctx, lang)];
  const state = programSection(ctx, lang, manifestsExist);
  sections.push(state.section);
  if (state.installed || manifestsExist) {
    sections.push(browsersSection(ctx, lang, state));
    sections.push(agentsSection(ctx, lang, state));
  }
  const traces = legacyTracesSection(ctx, lang);
  if (traces !== undefined) sections.push(traces);
  return sections;
}

/** Prints the diagnostic report and exits: 0 when no error rows exist, 1 otherwise. */
export function runDoctor(ctx: DoctorContext): never {
  const lang: Lang = ctx.pl ? 'pl' : 'en';
  const sections = collectReport(ctx);
  const header = [
    `heresthething doctor${ctx.version === '' ? '' : ` ${ctx.version}`}`,
    lang === 'pl'
      ? 'Raport powstał na tym komputerze. Niczego nie wysyła. Ścieżka domowa jest skrócona do ~.'
      : 'This report was made on this computer. It sends nothing. The home path is shortened to ~.',
  ];
  let text = render(header, sections, lang, buildMasks(ctx));
  const action = firstAction(sections);
  text += `\n${action === undefined
    ? (lang === 'pl' ? 'Wszystko gra.' : 'All good.')
    : `${lang === 'pl' ? 'Co teraz:' : 'What now:'} ${action}`}\n`;
  process.stdout.write(text);
  process.exit(hasError(sections) ? 1 : 0);
}
