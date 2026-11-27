/**
 * Local connection installer (`npx heresthething`): preview, journaled install, `doctor`, and `undo`.
 *
 * Test seams via HERESTT_* environment variables (not public CLI flags):
 * - HERESTT_PLATFORM, HERESTT_FIXED_NODES, HERESTT_XCODE_SELECT,
 *   HERESTT_APPLICATIONS, HERESTT_STORE_ID_FILE, HERESTT_TTY.
 * - Wrapper script flags (used by dev helper scripts):
 *   HERESTT_FORCE_BROWSERS=1 (allow named browser even if app is absent in /Applications),
 *   HERESTT_NO_PROMPT=1 (omit printing the agent prompt at the end),
 *   HERESTT_NO_MCP=1 (skip agent CLI cleanup for legacy MCP entries).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { createInterface, type Interface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { AGENT_PROMPT } from '../shared/agent-prompt';
import { runDoctor } from './doctor';

const ID_PATTERN = /^[a-p]{32}$/;

const BROWSERS = [
  { id: 'chrome', name: 'Chrome', app: 'Google Chrome.app', dataDir: 'Google/Chrome', verified: true },
  { id: 'edge', name: 'Edge', app: 'Microsoft Edge.app', dataDir: 'Microsoft Edge', verified: false },
  { id: 'brave', name: 'Brave', app: 'Brave Browser.app', dataDir: 'BraveSoftware/Brave-Browser', verified: false },
  { id: 'arc', name: 'Arc', app: 'Arc.app', dataDir: 'Arc/User Data', verified: false },
  { id: 'vivaldi', name: 'Vivaldi', app: 'Vivaldi.app', dataDir: 'Vivaldi', verified: false },
] as const;

const AGENTS = [
  { id: 'claude', binary: 'claude', name: 'Claude Code' },
  { id: 'codex', binary: 'codex', name: 'Codex' },
] as const;

type Browser = (typeof BROWSERS)[number];
type BrowserId = Browser['id'];
type AgentDef = (typeof AGENTS)[number];
type AgentId = AgentDef['id'];

interface CliOptions {
  dryRun: boolean;
  yes: boolean;
  verbose: boolean;
  undo: boolean;
  doctor: boolean;
  all: boolean;
  browsers: BrowserId[] | undefined;
  agents: AgentId[] | undefined;
  profile: string | undefined;
  id: string | undefined;
}

function isPolishLocale(): boolean {
  for (const key of ['LC_ALL', 'LC_MESSAGES', 'LANG'] as const) {
    const value = process.env[key];
    if (value !== undefined && value.length > 0) return value.startsWith('pl');
  }
  return false;
}

function exitWith(code: number, message: string): never {
  process.stdout.write(`${message}\n`);
  process.exit(code);
}

function findOnPath(name: string, pathEnv: string): string | undefined {
  for (const dir of pathEnv.split(':')) {
    if (dir.length === 0) continue;
    const full = join(dir, name);
    try {
      // Match shell resolution: broken symlinks or non-executable files are skipped.
      if (!statSync(full).isFile()) continue;
      accessSync(full, constants.X_OK);
      return full;
    } catch {
      // Try next PATH entry.
    }
  }
  return undefined;
}

/** Heuristic for version-manager Node paths (nvm/fnm) that can vanish on version switches. */
function isVersionedNodePath(path: string): boolean {
  return /\/v\d+\.\d+/.test(path) || path.includes('versions/node') || path.includes('node-versions');
}

function nodeMajorVersion(path: string): number {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() && !stat.isSymbolicLink()) return -1;
  } catch {
    return -1;
  }
  try {
    const out = execFileSync(path, ['--version'], {
      encoding: 'utf8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const match = /v?(\d+)/.exec(out);
    const major = match?.[1];
    return major === undefined ? -1 : Number(major);
  } catch {
    return -1;
  }
}

function isDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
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

function packageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (exists(join(dir, 'package.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) exitWith(1, 'Could not find package.json above the installer.');
    dir = parent;
  }
}

function readExtensionId(root: string, flagValue: string | undefined, pl: boolean): string {
  if (flagValue !== undefined) {
    const id = flagValue.trim();
    if (!ID_PATTERN.test(id)) {
      exitWith(1, pl ? 'Identyfikator z --id jest niepoprawny.' : 'The --id value is invalid.');
    }
    return id;
  }
  const storeFile = process.env.HERESTT_STORE_ID_FILE ?? join(root, 'src/shared/store-id.txt');
  if (exists(storeFile)) {
    const content = readFileSync(storeFile, 'utf8').trim();
    if (!ID_PATTERN.test(content)) {
      exitWith(1, pl ? 'Plik identyfikatora sklepu jest niepoprawny.' : 'The store id file is invalid.');
    }
    return content;
  }
  const extFile = join(root, 'src/shared/extension-id.txt');
  if (!exists(extFile)) {
    exitWith(1, pl ? 'Brak pliku identyfikatora wtyczki.' : 'The extension id file is missing.');
  }
  const content = readFileSync(extFile, 'utf8').trim();
  if (!ID_PATTERN.test(content)) {
    exitWith(1, pl ? 'Plik identyfikatora wtyczki jest niepoprawny.' : 'The extension id file is invalid.');
  }
  return content;
}

function isKnownBrowser(id: string): id is BrowserId {
  return BROWSERS.some(b => b.id === id);
}

function isKnownAgent(id: string): id is AgentId {
  return AGENTS.some(a => a.id === id);
}

function splitCsv(raw: string): string[] {
  return raw.split(',').map(part => part.trim()).filter(part => part.length > 0);
}

function parseArgs(argv: string[], pl: boolean): CliOptions {
  const options: CliOptions = {
    dryRun: false,
    yes: false,
    verbose: false,
    undo: false,
    doctor: false,
    all: false,
    browsers: undefined,
    agents: undefined,
    profile: undefined,
    id: undefined,
  };
  const takeValue = (i: number, arg: string): { index: number; value: string } => {
    const eq = arg.indexOf('=');
    if (eq !== -1) return { index: i, value: arg.slice(eq + 1) };
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('-')) {
      exitWith(2, pl ? `Brak wartości po ${arg}.` : `Missing value after ${arg}.`);
    }
    return { index: i + 1, value: next };
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) break;
    if (arg === 'undo') {
      options.undo = true;
      continue;
    }
    if (arg === 'doctor') {
      options.doctor = true;
      continue;
    }
    if (arg === '--all') {
      options.all = true;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (arg === '--yes') {
      options.yes = true;
      continue;
    }
    if (arg === '--verbose') {
      options.verbose = true;
      continue;
    }
    if (arg === '--browsers' || arg.startsWith('--browsers=')) {
      if (options.browsers !== undefined) exitWith(2, pl ? 'Flaga --browsers podana drugi raz.' : '--browsers was given twice.');
      const taken = takeValue(i, arg);
      i = taken.index;
      const ids = splitCsv(taken.value);
      if (ids.length === 0) exitWith(2, pl ? 'Pusta lista --browsers.' : 'Empty --browsers list.');
      const list: BrowserId[] = [];
      for (const id of ids) {
        if (!isKnownBrowser(id)) exitWith(2, pl ? `Nieznana przeglądarka: ${id}` : `Unknown browser: ${id}`);
        if (!list.includes(id)) list.push(id);
      }
      options.browsers = list;
      continue;
    }
    if (arg === '--agents' || arg.startsWith('--agents=')) {
      if (options.agents !== undefined) exitWith(2, pl ? 'Flaga --agents podana drugi raz.' : '--agents was given twice.');
      const taken = takeValue(i, arg);
      i = taken.index;
      const ids = splitCsv(taken.value);
      if (ids.length === 1 && ids[0] === 'none') {
        options.agents = [];
        continue;
      }
      if (ids.includes('none') || ids.length === 0) {
        exitWith(2, pl ? 'Lista --agents: claude, codex albo none.' : '--agents expects claude, codex, or none.');
      }
      const list: AgentId[] = [];
      for (const id of ids) {
        if (!isKnownAgent(id)) exitWith(2, pl ? `Nieznany agent: ${id}` : `Unknown agent: ${id}`);
        if (!list.includes(id)) list.push(id);
      }
      options.agents = list;
      continue;
    }
    if (arg === '--profile' || arg.startsWith('--profile=')) {
      if (options.profile !== undefined) exitWith(2, pl ? 'Flaga --profile podana drugi raz.' : '--profile was given twice.');
      const taken = takeValue(i, arg);
      i = taken.index;
      if (taken.value.length === 0) exitWith(2, pl ? 'Pusta ścieżka --profile.' : 'Empty --profile path.');
      options.profile = taken.value;
      continue;
    }
    if (arg === '--id' || arg.startsWith('--id=')) {
      if (options.id !== undefined) exitWith(2, pl ? 'Flaga --id podana drugi raz.' : '--id was given twice.');
      const taken = takeValue(i, arg);
      i = taken.index;
      options.id = taken.value;
      continue;
    }
    exitWith(2, pl ? `Nieznana opcja: ${arg}` : `Unknown option: ${arg}`);
  }
  if (options.doctor && (options.undo || options.all || options.dryRun || options.yes || options.verbose || options.browsers !== undefined || options.agents !== undefined || options.id !== undefined)) {
    exitWith(2, pl ? 'Polecenie doctor nie przyjmuje innych opcji niż --profile.' : 'The doctor command takes no options other than --profile.');
  }
  if (options.all && !options.undo) exitWith(2, pl ? 'Flaga --all tylko razem z undo.' : '--all belongs with undo.');
  return options;
}

function appRoots(home: string): string[] {
  const override = process.env.HERESTT_APPLICATIONS;
  const primary = override !== undefined && override.length > 0 ? override : '/Applications';
  return [primary, join(home, 'Applications')];
}

function isAppInstalled(browser: Browser, home: string): boolean {
  return appRoots(home).some(root => exists(join(root, browser.app)));
}

function browserDataDir(home: string, browser: Browser): string {
  return join(home, 'Library', 'Application Support', browser.dataDir);
}

/** Profile settings files larger than this are skipped rather than read into memory. */
const PROFILE_PREFS_LIMIT = 32 * 1024 * 1024;

/**
 * Checks whether a browser profile knows the extension via `extensions.settings.<id>`.
 * Unpacked extensions have no `Extensions/<id>` directory and only appear in Preferences.
 * Returns `undefined` when files cannot be read or parsed; never follows symlinks.
 */
function extensionInPrefs(profileDir: string, id: string): boolean | undefined {
  let unreadable = false;
  for (const name of ['Secure Preferences', 'Preferences']) {
    const path = join(profileDir, name);
    let data: unknown;
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > PROFILE_PREFS_LIMIT) { unreadable = true; continue; }
      data = JSON.parse(readFileSync(path, 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') unreadable = true;
      continue;
    }
    const settings = (data as { extensions?: { settings?: unknown } } | null)?.extensions?.settings;
    if (typeof settings === 'object' && settings !== null && Object.hasOwn(settings, id)) return true;
  }
  return unreadable ? undefined : false;
}

/**
 * Checks whether any profile in `browser` has the extension installed (Chrome Web Store
 * `Extensions/<id>` or unpacked entry in Preferences). Returns `undefined` when uncertain.
 */
function hasExtension(home: string, browser: Browser, id: string): boolean | undefined {
  const root = browserDataDir(home, browser);
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? false : undefined;
  }
  let uncertain = false;
  for (const entry of entries) {
    const profileDir = join(root, entry);
    if (!isDirectory(profileDir)) continue;
    if (isDirectory(join(profileDir, 'Extensions', id))) return true;
    const inPrefs = extensionInPrefs(profileDir, id);
    if (inPrefs === true) return true;
    if (inPrefs === undefined) uncertain = true;
  }
  return uncertain ? undefined : false;
}

function manifestPath(home: string, profile: string | undefined, browser: Browser, name = 'com.herestt.host.json'): string {
  if (profile !== undefined) {
    if (browser.id === 'chrome') return join(profile, 'NativeMessagingHosts', name);
    return join(profile, 'browsers', browser.id, 'NativeMessagingHosts', name);
  }
  return join(browserDataDir(home, browser), 'NativeMessagingHosts', name);
}

function configDir(home: string, profile: string | undefined): string {
  return profile === undefined ? join(home, '.config', 'herestt') : join(profile, 'herestt');
}

function formatBrowserLine(browser: Browser, pl: boolean): string {
  const label = pl ? 'przeglądarka' : 'browser';
  if (browser.verified) return `${label}: ${browser.name}`;
  const note = pl ? 'niesprawdzone' : 'not verified here';
  return `${label}: ${browser.name} (${note})`;
}

function missingAgentLine(agent: AgentDef, pl: boolean): string {
  if (agent.id === 'codex') {
    return pl ? 'Nie znaleziono Codexa. Pomijam.' : 'Codex was not found. Skipping.';
  }
  return pl ? 'Nie znaleziono Claude Code. Pomijam.' : 'Claude Code was not found. Skipping.';
}

function isTty(): boolean {
  const forced = process.env.HERESTT_TTY;
  if (forced === '1') return true;
  if (forced === '0') return false;
  return process.stdout.isTTY === true;
}

function parseNumberSelection(line: string, count: number): number[] | 'default' | 'invalid' {
  const trimmed = line.trim();
  if (trimmed.length === 0) return 'default';
  const parts = trimmed.split(/[\s,]+/).filter(part => part.length > 0);
  if (parts.length === 0) return 'default';
  const numbers: number[] = [];
  for (const part of parts) {
    if (!/^[1-9]\d*$/.test(part)) return 'invalid';
    const num = Number(part);
    if (num < 1 || num > count || numbers.includes(num)) return 'invalid';
    numbers.push(num);
  }
  return numbers;
}

interface SelectedNode {
  path: string;
  warning: string | undefined;
}

function selectNode(pl: boolean): SelectedNode | undefined {
  const raw = process.env.HERESTT_FIXED_NODES;
  const fixed = raw === undefined
    ? ['/opt/homebrew/bin/node', '/usr/local/bin/node']
    : raw.split(':').filter(p => p.length > 0);
  const fromPath = findOnPath('node', process.env.PATH ?? '');
  let chosen: string | undefined;
  for (const candidate of fixed) {
    if (nodeMajorVersion(candidate) >= 22) {
      chosen = candidate;
      break;
    }
  }
  const pathIsVersioned = fromPath !== undefined && isVersionedNodePath(fromPath);
  if (chosen === undefined && fromPath !== undefined && nodeMajorVersion(fromPath) >= 22) chosen = fromPath;
  if (chosen === undefined) return undefined;
  const warning = pathIsVersioned && fromPath !== chosen
    ? (pl
      ? `Node z PATH zawiera numer wersji. Używam ${chosen}.`
      : `The Node on PATH contains a version number. Using ${chosen}.`)
    : undefined;
  return { path: chosen, warning };
}

function isXcodeAvailable(): boolean {
  const bin = process.env.HERESTT_XCODE_SELECT !== undefined && process.env.HERESTT_XCODE_SELECT.length > 0
    ? process.env.HERESTT_XCODE_SELECT
    : 'xcode-select';
  try {
    execFileSync(bin, ['-p'], { stdio: 'ignore', timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Write, journal, and undo
// ---------------------------------------------------------------------------

const HOST_NAME = 'com.herestt.host';
const MANIFEST_FILE = `${HOST_NAME}.json`;
const LEGACY_MANIFEST = 'pl.tryb_uwag.host.json';
const MANIFEST_DESCRIPTION = "Here's the Thing native messaging host";
const PROGRAM_FILES = ['host.mjs', 'mcp.mjs', 'uruchom-host.sh', 'config.json'] as const;
const LAUNCHD_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

type StepKind = 'plik' | 'manifest' | 'mcp' | 'dym';
type JournalState = 'zapis' | 'czesciowy' | 'cofniecie';

interface JournalStep {
  rodzaj: StepKind;
  cel: string;
  ok: boolean;
  /** SHA-256 of written content (program files, manifests): `undo` will not delete files modified after install. */
  sha?: string;
}

interface Journal {
  wersja: 1;
  idWtyczki: string;
  wybor: { przegladarki: string[]; agenci: string[] };
  kroki: JournalStep[];
  stan: JournalState;
  /**
   * Directories created during install (`~/.config`, `NativeMessagingHosts`, profile parents).
   * `undo --all` removes them when empty. Optional for compatibility with 0.1.0 journals.
   */
  katalogi?: string[];
}

type JournalRead = { kind: 'missing' } | { kind: 'invalid' } | { kind: 'ok'; journal: Journal };

interface Action {
  description: string;
  /** Returns a problem description or undefined on success. Thrown errors are also captured. */
  run: () => string | undefined;
}

function sha256(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Realpath of the nearest existing ancestor plus remaining segments so non-existent profiles resolve consistently. */
function canonicalPath(path: string): string {
  const abs = resolve(path);
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    if (parent === abs) return abs;
    return join(canonicalPath(parent), basename(abs));
  }
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Rejects symlinked or non-directory targets before anything is written. */
function assertTargetDir(dir: string, pl: boolean): void {
  let stat;
  try {
    stat = lstatSync(dir);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) {
    exitWith(1, pl ? `${dir} jest symlinkiem — odmawiam. Nic nie zapisano.` : `${dir} is a symlink — refusing. Nothing was written.`);
  }
  if (!stat.isDirectory()) {
    exitWith(1, pl ? `${dir} istnieje i nie jest katalogiem. Nic nie zapisano.` : `${dir} exists and is not a directory. Nothing was written.`);
  }
}

function writeAtomically(target: string, content: string | Buffer, mode: number): void {
  const tmp = `${target}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, content, { mode });
    chmodSync(tmp, mode);
    renameSync(tmp, target);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Ignore cleanup failure.
    }
    throw err;
  }
}

function readJournal(path: string): JournalRead {
  if (!exists(path)) return { kind: 'missing' };
  try {
    if (!lstatSync(path).isFile()) return { kind: 'invalid' };
    const data: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof data !== 'object' || data === null) return { kind: 'invalid' };
    const d = data as Record<string, unknown>;
    const choice = d.wybor as { przegladarki?: unknown; agenci?: unknown } | undefined;
    const isStringArray = (x: unknown): x is string[] => Array.isArray(x) && x.every(el => typeof el === 'string');
    if (d.wersja !== 1 || typeof d.idWtyczki !== 'string') return { kind: 'invalid' };
    if (d.stan !== 'zapis' && d.stan !== 'czesciowy' && d.stan !== 'cofniecie') return { kind: 'invalid' };
    if (choice === undefined || choice === null || !isStringArray(choice.przegladarki) || !isStringArray(choice.agenci)) return { kind: 'invalid' };
    if (!Array.isArray(d.kroki)) return { kind: 'invalid' };
    if (d.katalogi !== undefined && !isStringArray(d.katalogi)) return { kind: 'invalid' };
    const kinds = ['plik', 'manifest', 'mcp', 'dym'];
    for (const step of d.kroki as unknown[]) {
      const s = step as Partial<JournalStep> | null;
      if (s === null || typeof s !== 'object') return { kind: 'invalid' };
      if (typeof s.rodzaj !== 'string' || !kinds.includes(s.rodzaj) || typeof s.cel !== 'string' || typeof s.ok !== 'boolean') {
        return { kind: 'invalid' };
      }
      if (s.sha !== undefined && typeof s.sha !== 'string') return { kind: 'invalid' };
    }
    return { kind: 'ok', journal: d as unknown as Journal };
  } catch {
    return { kind: 'invalid' };
  }
}

/** Directories created from `firstCreated` (returned by `mkdirSync(..., { recursive: true })`) down to `target` inclusive. */
function createdDirs(firstCreated: string | undefined, target: string): string[] {
  if (firstCreated === undefined) return [];
  const top = resolve(firstCreated);
  const result: string[] = [];
  for (let dir = resolve(target); ; dir = dirname(dir)) {
    result.push(dir);
    if (dir === top) return result;
    if (dirname(dir) === dir) return [];
  }
}

function recordDirs(journal: Journal, dirs: string[]): void {
  const known = new Set(journal.katalogi ?? []);
  for (const dir of dirs) known.add(dir);
  journal.katalogi = [...known];
}

/**
 * Checks whether a recorded directory is safe to `rmdir` during `undo --all`:
 * must be an ancestor of the install directory or a known browser's manifest directory,
 * never HOME or anything above it.
 */
function isRemovableDir(dir: string, home: string, profile: string | undefined, cfgDir: string): boolean {
  if (resolve(dir) !== dir) return false;
  const homeAbs = resolve(home);
  if (dir === homeAbs || homeAbs.startsWith(dir.endsWith(sep) ? dir : dir + sep)) return false;
  const isParentOf = (target: string): boolean => target.startsWith(dir + sep);
  const manifests = BROWSERS.map(b => resolve(dirname(manifestPath(home, profile, b))));
  return isParentOf(resolve(cfgDir)) || manifests.some(m => m === dir || isParentOf(m));
}

function writeJournal(path: string, journal: Journal): void {
  writeAtomically(path, `${JSON.stringify(journal, null, 2)}\n`, 0o600);
}

function upsertStep(journal: Journal, step: JournalStep): void {
  const index = journal.kroki.findIndex(s => s.rodzaj === step.rodzaj && s.cel === step.cel);
  if (index === -1) journal.kroki.push(step);
  else journal.kroki[index] = step;
}

function mcpArgs(agent: AgentId, action: 'add' | 'remove', name: string, node?: string, mcp?: string): string[] {
  if (agent === 'claude') {
    return action === 'add'
      ? ['mcp', 'add', '--scope', 'user', name, '--', node ?? '', mcp ?? '']
      : ['mcp', 'remove', name, '--scope', 'user'];
  }
  return action === 'add' ? ['mcp', 'add', name, '--', node ?? '', mcp ?? ''] : ['mcp', 'remove', name];
}

function runCli(binary: string, args: string[]): { ok: boolean; output: string } {
  const res = spawnSync(binary, args, { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] });
  const output = `${res.stdout ?? ''}${res.stderr ?? ''}`.trim().slice(0, 300);
  return { ok: res.status === 0 && res.error === undefined, output };
}

function findAgentBinary(agent: AgentDef): string | undefined {
  return findOnPath(agent.binary, process.env.PATH ?? '');
}

function runActions(actions: Action[]): string[] {
  const problems: string[] = [];
  for (const action of actions) {
    try {
      const problem = action.run();
      if (problem === undefined) process.stdout.write(`  ${action.description}\n`);
      else problems.push(problem);
    } catch (err) {
      problems.push(`${action.description}: ${errorMessage(err)}`);
    }
  }
  return problems;
}

/** Removes a file or symlink itself (never its target). Leaves directories untouched. */
function removeFileOrLink(path: string): 'removed' | 'missing' | 'directory' {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return 'missing';
  }
  if (stat.isDirectory()) return 'directory';
  unlinkSync(path);
  return 'removed';
}

function legacyConfigDir(home: string, profile: string | undefined): string {
  return profile === undefined ? join(home, '.config', 'tryb-uwag') : join(profile, 'tryb-uwag');
}

/**
 * Whether the agent still has an MCP entry `tryb-uwag` (R17). Reads the config file instead of
 * running the CLI: the preview does not call agent programs before consent.
 */
function hasLegacyMcpEntry(agent: AgentDef, home: string): boolean {
  if (agent.id === 'claude') {
    const dir = process.env.CLAUDE_CONFIG_DIR ?? '';
    const file = dir !== '' ? join(dir, '.claude.json') : join(home, '.claude.json');
    try {
      const data: unknown = JSON.parse(readFileSync(file, 'utf8'));
      const servers = typeof data === 'object' && data !== null && 'mcpServers' in data ? data.mcpServers : undefined;
      return typeof servers === 'object' && servers !== null && 'tryb-uwag' in servers;
    } catch {
      return false;
    }
  }
  const dir = process.env.CODEX_HOME ?? '';
  try {
    const file = join(dir !== '' ? dir : join(home, '.codex'), 'config.toml');
    return /^\[mcp_servers\.tryb-uwag\]/m.test(readFileSync(file, 'utf8'));
  } catch {
    return false;
  }
}

/**
 * Plans cleanup of traces from the legacy `tryb-uwag` name: MCP entry `tryb-uwag`,
 * `pl.tryb_uwag.host.json` manifests across browsers, and the old config folder after
 * one-time migration of `mapowania.json`. None of these are restored by `undo`.
 */
function planLegacyCleanup(home: string, profile: string | undefined, cfgDir: string, pl: boolean): Action[] {
  const actions: Action[] = [];
  for (const agent of process.env.HERESTT_NO_MCP === '1' ? [] : AGENTS) {
    const bin = findAgentBinary(agent);
    if (bin === undefined || !hasLegacyMcpEntry(agent, home)) continue;
    const args = mcpArgs(agent.id, 'remove', 'tryb-uwag');
    actions.push({
      description: `${agent.binary} ${args.join(' ')}`,
      run: () => {
        runCli(bin, args);
        return undefined;
      },
    });
  }
  for (const browser of BROWSERS) {
    const path = manifestPath(home, profile, browser, LEGACY_MANIFEST);
    if (!exists(path)) continue;
    actions.push({
      description: path,
      run: () => {
        if (isSymlink(dirname(path))) {
          return pl ? `${dirname(path)} jest symlinkiem — nie ruszam ${path}.` : `${dirname(path)} is a symlink — leaving ${path}.`;
        }
        removeFileOrLink(path);
        return undefined;
      },
    });
  }
  const legacyDir = legacyConfigDir(home, profile);
  if (exists(legacyDir)) {
    actions.push({
      description: legacyDir,
      run: () => {
        if (isSymlink(legacyDir)) {
          unlinkSync(legacyDir); // Removes only the symlink, never its target.
          return undefined;
        }
        if (!isDirectory(legacyDir)) return undefined;
        const targetMappings = join(cfgDir, 'mapowania.json');
        const legacyMappings = join(legacyDir, 'mapowania.json');
        let isFile = false;
        try {
          isFile = lstatSync(legacyMappings).isFile();
        } catch {
          // No legacy mappings file.
        }
        if (isFile && !exists(targetMappings)) {
          if (isSymlink(cfgDir)) {
            return pl ? `${cfgDir} jest symlinkiem — zostawiam ${legacyDir}.` : `${cfgDir} is a symlink — leaving ${legacyDir}.`;
          }
          mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
          writeAtomically(targetMappings, readFileSync(legacyMappings), 0o600);
        }
        rmSync(legacyDir, { recursive: true, force: true });
        return undefined;
      },
    });
  }
  return actions;
}

function promptLine(pl: boolean): string {
  return pl ? AGENT_PROMPT.pl : AGENT_PROMPT.en;
}

function partialSentence(done: number, total: number, pl: boolean): string {
  return pl
    ? `Zapisano ${done} z ${total} zmian. undo cofnie je wszystkie`
    : `Saved ${done} of ${total} changes. undo will revert all of them.`;
}

function lineQueue(rl: Interface): () => Promise<string | undefined> {
  const queue: string[] = [];
  let closed = false;
  let waiter: ((line: string | undefined) => void) | undefined;
  rl.on('line', line => {
    if (waiter === undefined) {
      queue.push(line);
      return;
    }
    const resolve = waiter;
    waiter = undefined;
    resolve(line);
  });
  rl.on('close', () => {
    closed = true;
    const resolve = waiter;
    waiter = undefined;
    resolve?.(undefined);
  });
  return () =>
    new Promise(resolve => {
      const line = queue.shift();
      if (line !== undefined) resolve(line);
      else if (closed) resolve(undefined);
      else waiter = resolve;
    });
}

interface InstallContext {
  root: string;
  home: string;
  profile: string | undefined;
  id: string;
  pl: boolean;
  node: string;
  git: string;
  lsof: string;
  herdr: string | undefined;
  hc: string | undefined;
  cfgDir: string;
  browsers: Browser[];
  agents: AgentDef[];
}

function install(ctx: InstallContext): never {
  const { pl, cfgDir } = ctx;
  const journalPath = join(cfgDir, 'instalacja.json');
  const hostSource = join(ctx.root, 'dist', 'host', 'host.mjs');
  const mcpSource = join(ctx.root, 'dist', 'mcp', 'mcp.mjs');
  if (!exists(hostSource)) {
    exitWith(1, pl ? 'Brak dist/host/host.mjs — uruchom npm run build.' : 'dist/host/host.mjs is missing — run npm run build.');
  }
  if (cfgDir.includes("'") || ctx.node.includes("'") || cfgDir.includes('\n') || ctx.node.includes('\n')) {
    exitWith(1, pl ? 'Ścieżka instalacji albo Node zawiera niedozwolony znak (apostrof lub nowa linia).' : 'The install or Node path contains a forbidden character (apostrophe or newline).');
  }
  // Perform all safety refusals before writing anything.
  assertTargetDir(cfgDir, pl);
  for (const browser of ctx.browsers) {
    assertTargetDir(dirname(manifestPath(ctx.home, ctx.profile, browser)), pl);
  }

  const totalChanges = ctx.browsers.length + ctx.agents.length;
  let completed = 0;
  // `cfgDir` itself is always removed by `undo --all`; record only newly created parent directories.
  const parentDirs = createdDirs(mkdirSync(cfgDir, { recursive: true, mode: 0o700 }), cfgDir).filter(d => d !== resolve(cfgDir));
  chmodSync(cfgDir, 0o700);

  const prevRead = readJournal(journalPath);
  if (prevRead.kind === 'invalid') {
    process.stdout.write(`${pl ? 'Uwaga: stary dziennik instalacja.json jest uszkodzony. Zakładam nowy.' : 'Note: the old instalacja.json journal is damaged. Starting a new one.'}\n`);
  }
  const journal: Journal = {
    wersja: 1,
    idWtyczki: ctx.id,
    wybor: { przegladarki: ctx.browsers.map(b => b.id), agenci: ctx.agents.map(a => a.id) },
    kroki: prevRead.kind === 'ok' ? prevRead.journal.kroki.filter(s => s.ok && s.rodzaj !== 'dym') : [],
    stan: 'zapis',
    katalogi: prevRead.kind === 'ok' ? [...(prevRead.journal.katalogi ?? [])] : [],
  };
  recordDirs(journal, parentDirs);

  // Reconcile against desired selection: remove previously installed browsers/agents not in the new selection.
  for (const step of [...journal.kroki]) {
    const kept = step.rodzaj === 'manifest'
      ? ctx.browsers.some(b => manifestPath(ctx.home, ctx.profile, b) === step.cel)
      : step.rodzaj === 'mcp' ? ctx.agents.some(a => a.id === step.cel) : true;
    if (kept) continue;
    let removed = false;
    if (step.rodzaj === 'mcp') {
      const agent = AGENTS.find(a => a.id === step.cel);
      const bin = agent === undefined ? undefined : findAgentBinary(agent);
      if (agent !== undefined && bin !== undefined) {
        runCli(bin, mcpArgs(agent.id, 'remove', 'herestt'));
        removed = true;
      }
    } else if (isAllowedTarget(step, cfgDir) && !isSymlink(dirname(step.cel)) && !isSymlink(step.cel)) {
      try {
        if (!exists(step.cel)) removed = true;
        else if (step.sha === undefined || sha256(readFileSync(step.cel)) === step.sha) {
          unlinkSync(step.cel);
          removed = true;
        }
      } catch {
        // Keep in journal.
      }
    }
    if (removed) journal.kroki = journal.kroki.filter(s => s !== step);
    else process.stdout.write(`${pl ? 'Uwaga: nie zdjąłem' : 'Note: could not remove'} ${step.cel}\n`);
  }

  const abort = (message: string): never => {
    journal.stan = 'czesciowy';
    try {
      writeJournal(journalPath, journal);
    } catch {
      // Journal write failed; nothing more we can record.
    }
    process.stdout.write(`${message}\n${partialSentence(completed, totalChanges, pl)}\n`);
    process.exit(1);
  };
  const stepOk = (step: JournalStep): void => {
    upsertStep(journal, step);
    try {
      writeJournal(journalPath, journal);
    } catch (err) {
      abort(pl ? `Nie udało się zapisać dziennika: ${errorMessage(err)}` : `Could not write the journal: ${errorMessage(err)}`);
    }
  };
  const stepFail = (step: JournalStep, message: string): never => {
    upsertStep(journal, { ...step, ok: false });
    return abort(message);
  };
  try {
    writeJournal(journalPath, journal);
  } catch (err) {
    exitWith(1, pl ? `Nie udało się zapisać dziennika: ${errorMessage(err)}` : `Could not write the journal: ${errorMessage(err)}`);
  }

  // 1. Program files.
  const launcher = join(cfgDir, 'uruchom-host.sh');
  const binaries: Record<string, string> = { git: ctx.git, lsof: ctx.lsof };
  if (ctx.herdr !== undefined) binaries.herdr = ctx.herdr;
  if (ctx.hc !== undefined) binaries.hc = ctx.hc;
  const files: Array<{ name: (typeof PROGRAM_FILES)[number]; content: Buffer | string; mode: number }> = [
    { name: 'host.mjs', content: readFileSync(hostSource), mode: 0o600 },
  ];
  if (exists(mcpSource)) files.push({ name: 'mcp.mjs', content: readFileSync(mcpSource), mode: 0o600 });
  files.push(
    {
      name: 'config.json',
      content: `${JSON.stringify({ wersja: 1, idWtyczki: ctx.id, binarki: binaries }, null, 2)}\n`,
      mode: 0o600,
    },
    {
      name: 'uruchom-host.sh',
      content: `#!/bin/sh\n# Generated by heresthething — do not edit; re-run the installer instead.\nexec '${ctx.node}' '${join(cfgDir, 'host.mjs')}' "$@"\n`,
      mode: 0o700,
    },
  );
  for (const file of files) {
    const target = join(cfgDir, file.name);
    const step: JournalStep = { rodzaj: 'plik', cel: target, ok: true, sha: sha256(file.content) };
    try {
      writeAtomically(target, file.content, file.mode);
    } catch (err) {
      stepFail(step, pl ? `Nie udało się zapisać ${target}: ${errorMessage(err)}` : `Could not write ${target}: ${errorMessage(err)}`);
    }
    stepOk(step);
  }

  // 2. Native messaging manifests (one origin, matching config.json).
  for (const browser of ctx.browsers) {
    const target = manifestPath(ctx.home, ctx.profile, browser);
    const manifest = `${JSON.stringify({
      name: HOST_NAME,
      description: MANIFEST_DESCRIPTION,
      path: launcher,
      type: 'stdio',
      allowed_origins: [`chrome-extension://${ctx.id}/`],
    }, null, 2)}\n`;
    const step: JournalStep = { rodzaj: 'manifest', cel: target, ok: true, sha: sha256(manifest) };
    try {
      recordDirs(journal, createdDirs(mkdirSync(dirname(target), { recursive: true }), dirname(target)));
      writeAtomically(target, manifest, 0o644);
    } catch (err) {
      stepFail(step, pl ? `Nie udało się zapisać manifestu ${browser.name}: ${errorMessage(err)}` : `Could not write the ${browser.name} manifest: ${errorMessage(err)}`);
    }
    stepOk(step);
    completed += 1;
  }

  // 3. Register MCP server with selected agents via their CLIs.
  const mcpMjs = join(cfgDir, 'mcp.mjs');
  for (const agent of ctx.agents) {
    const step: JournalStep = { rodzaj: 'mcp', cel: agent.id, ok: true };
    const bin = findAgentBinary(agent);
    if (bin === undefined) {
      stepFail(step, pl ? `${agent.name}: program ${agent.binary} zniknął z PATH.` : `${agent.name}: ${agent.binary} is no longer on PATH.`);
      continue;
    }
    runCli(bin, mcpArgs(agent.id, 'remove', 'herestt')); // Idempotency: missing entry is not an error.
    const added = runCli(bin, mcpArgs(agent.id, 'add', 'herestt', ctx.node, mcpMjs));
    if (!added.ok) {
      stepFail(
        step,
        pl
          ? `${agent.name}: polecenie mcp add nie przeszło${added.output === '' ? '.' : `: ${added.output}`}`
          : `${agent.name}: mcp add failed${added.output === '' ? '.' : `: ${added.output}`}`,
      );
    }
    stepOk(step);
    completed += 1;
  }

  // 4. Clean up legacy `tryb-uwag` traces. Failures here do not roll back the install.
  const cleanup = planLegacyCleanup(ctx.home, ctx.profile, cfgDir, pl);
  if (cleanup.length > 0) {
    process.stdout.write(`${pl ? 'Zdejmuję ślady starej nazwy tryb-uwag:' : 'Removing traces of the old tryb-uwag name:'}\n`);
    for (const problem of runActions(cleanup)) process.stdout.write(`${pl ? 'Uwaga' : 'Note'}: ${problem}\n`);
  }

  // 5. Smoke test under minimal launchd PATH.
  const smokeStep: JournalStep = { rodzaj: 'dym', cel: 'smoke-check', ok: true };
  try {
    const output = execFileSync(ctx.node, [join(ctx.root, 'host', 'smoke-check.mjs'), launcher, ctx.id], {
      encoding: 'utf8',
      timeout: 30_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PATH: LAUNCHD_PATH },
    });
    process.stdout.write(output);
  } catch (err) {
    const e = err as { stderr?: unknown };
    const details = typeof e.stderr === 'string' ? e.stderr.trim() : '';
    upsertStep(journal, { ...smokeStep, ok: false });
    journal.stan = 'czesciowy';
    try {
      writeJournal(journalPath, journal);
    } catch {
      // Journal already exists from earlier steps.
    }
    process.stdout.write(`${pl ? `Test dymny hosta nie przeszedł (szczegóły: ${join(cfgDir, 'host.log')}).` : `The host smoke test failed (details: ${join(cfgDir, 'host.log')}).`}${details === '' ? '' : `\n${details}`}\n`);
    process.stdout.write(`${partialSentence(completed, totalChanges, pl)}\n`);
    process.exit(1);
  }
  upsertStep(journal, smokeStep);
  journal.stan = 'zapis';
  try {
    writeJournal(journalPath, journal);
  } catch (err) {
    exitWith(1, pl ? `Nie udało się zapisać dziennika: ${errorMessage(err)}` : `Could not write the journal: ${errorMessage(err)}`);
  }

  const version = readPackageVersion(ctx.root);
  process.stdout.write(`${pl ? 'Połączono.' : 'Connected.'}\n`);
  process.stdout.write(`${pl ? 'Cofnięcie' : 'Undo'}: npx heresthething@${version} undo\n`);
  if (process.env.HERESTT_NO_PROMPT !== '1') {
    process.stdout.write(`\n${pl ? 'Wklej poniższe agentowi w folderze projektu:' : 'Paste the following to the agent in the project folder:'}\n${promptLine(pl)}\n`);
  }
  process.exit(0);
}

function readPackageVersion(root: string): string {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: unknown };
  return typeof pkg.version === 'string' ? pkg.version : '';
}

function isAllowedTarget(step: JournalStep, cfgDir: string): boolean {
  if (step.rodzaj === 'plik') {
    return dirname(step.cel) === cfgDir && (PROGRAM_FILES as readonly string[]).includes(basename(step.cel));
  }
  return basename(step.cel) === MANIFEST_FILE && basename(dirname(step.cel)) === 'NativeMessagingHosts';
}

function undo(options: CliOptions, home: string, pl: boolean): never {
  const cfgDir = configDir(home, options.profile);
  const journalPath = join(cfgDir, 'instalacja.json');
  if (isSymlink(cfgDir)) {
    exitWith(1, pl ? `${cfgDir} jest symlinkiem — odmawiam. Nic nie usunięto.` : `${cfgDir} is a symlink — refusing. Nothing was removed.`);
  }
  const read = readJournal(journalPath);
  const intro: string[] = [];
  if (read.kind === 'invalid') {
    intro.push(pl
      ? 'Dziennik instalacja.json jest uszkodzony, więc cofam tylko zestaw podstawowy (Chrome i pliki programu). Dziennik zostaje; undo --all go skasuje.'
      : 'The instalacja.json journal is damaged, so I only revert the basic set (Chrome and program files). The journal stays; undo --all removes it.');
  }
  const actions: Action[] = [];
  const remaining: JournalStep[] = [];

  const fileTargets: Array<{ target: string; sha?: string | undefined }> = [];
  const mcpToRemove: AgentId[] = [];
  if (read.kind === 'ok') {
    for (const step of read.journal.kroki) {
      if (!step.ok || step.rodzaj === 'dym') continue;
      if (step.rodzaj === 'mcp') {
        if (isKnownAgent(step.cel)) mcpToRemove.push(step.cel);
        continue;
      }
      if (!isAllowedTarget(step, cfgDir)) {
        intro.push(pl ? `Pomijam wpis dziennika spoza naszych miejsc: ${step.cel}` : `Skipping a journal entry outside our locations: ${step.cel}`);
        continue;
      }
      fileTargets.push({ target: step.cel, sha: step.sha });
    }
  } else {
    fileTargets.push({ target: manifestPath(home, options.profile, BROWSERS[0]) });
    for (const name of PROGRAM_FILES) fileTargets.push({ target: join(cfgDir, name) });
    for (const agent of AGENTS) mcpToRemove.push(agent.id);
  }

  // Refuse before deleting anything if any target or its parent is a symlink.
  for (const entry of fileTargets) {
    const parent = dirname(entry.target);
    if (isSymlink(parent) || isSymlink(entry.target)) {
      const culprit = isSymlink(parent) ? parent : entry.target;
      exitWith(1, pl ? `${culprit} jest symlinkiem — odmawiam. Nic nie usunięto.` : `${culprit} is a symlink — refusing. Nothing was removed.`);
    }
  }

  for (const entry of fileTargets) {
    actions.push({
      description: entry.target,
      run: () => {
        if (!exists(entry.target)) return undefined;
        if (!lstatSync(entry.target).isFile()) {
          return pl ? `${entry.target} nie jest plikiem — zostawiam. Usuń go ręcznie.` : `${entry.target} is not a file — leaving it. Remove it by hand.`;
        }
        if (entry.sha !== undefined && sha256(readFileSync(entry.target)) !== entry.sha) {
          remaining.push({ rodzaj: entry.target.endsWith(MANIFEST_FILE) ? 'manifest' : 'plik', cel: entry.target, ok: true, sha: entry.sha });
          return pl
            ? `${entry.target} zmieniono po zapisie — zostawiam. Jeśli ma zniknąć, usuń go ręcznie i powtórz undo.`
            : `${entry.target} was changed after the install — leaving it. Remove it by hand if you want it gone, then run undo again.`;
        }
        unlinkSync(entry.target);
        return undefined;
      },
    });
  }
  for (const agentId of mcpToRemove) {
    const agent = AGENTS.find(candidate => candidate.id === agentId);
    if (agent === undefined) continue;
    const args = mcpArgs(agent.id, 'remove', 'herestt');
    const cmd = `${agent.binary} ${args.join(' ')}`;
    actions.push({
      description: cmd,
      run: () => {
        const bin = findAgentBinary(agent);
        if (bin === undefined) {
          if (read.kind !== 'ok') return undefined; // Without a journal we cannot tell whether this agent had our entry.
          remaining.push({ rodzaj: 'mcp', cel: agent.id, ok: true });
          return pl ? `Nie ma ${agent.binary} na PATH. Usuń wpis ręcznie: ${cmd}` : `${agent.binary} is not on PATH. Remove the entry by hand: ${cmd}`;
        }
        const res = runCli(bin, args);
        if (!res.ok) process.stdout.write(`  ${pl ? `${cmd} nie przeszło (może wpisu już nie ma)` : `${cmd} failed (the entry may already be gone)`}\n`);
        return undefined;
      },
    });
  }
  if (read.kind !== 'ok') actions.push(...planLegacyCleanup(home, options.profile, cfgDir, pl));
  // Deepest directories first so parents become empty after children are removed.
  const dirsToRemove = read.kind === 'ok'
    ? (read.journal.katalogi ?? []).filter(d => isRemovableDir(d, home, options.profile, cfgDir)).sort((a, b) => b.length - a.length)
    : [];

  if (options.dryRun) {
    const lines = [...intro, pl ? 'Podgląd cofnięcia, nic nie zostanie usunięte:' : 'Undo preview, nothing will be removed:', ...actions.map(a => a.description)];
    if (options.all) {
      lines.push(...['mapowania.json', 'host.log', 'host.log.1', 'instalacja.json'].map(n => join(cfgDir, n)));
      for (const dir of dirsToRemove) lines.push(`${dir} ${pl ? '(katalog, jeśli pusty)' : '(folder, if empty)'}`);
    }
    exitWith(0, lines.join('\n'));
  }

  for (const line of intro) process.stdout.write(`${line}\n`);
  process.stdout.write(`${pl ? 'Cofam zapis:' : 'Reverting the install:'}\n`);
  const problems = runActions(actions);

  if (options.all) {
    for (const name of ['mapowania.json', 'host.log', 'host.log.1']) {
      try {
        removeFileOrLink(join(cfgDir, name));
      } catch (err) {
        problems.push(`${join(cfgDir, name)}: ${errorMessage(err)}`);
      }
    }
    let journalRemoved = false;
    if (read.kind !== 'ok' || problems.length === 0) {
      try {
        removeFileOrLink(journalPath);
        journalRemoved = true;
      } catch (err) {
        problems.push(`${journalPath}: ${errorMessage(err)}`);
      }
    }
    try {
      rmdirSync(cfgDir);
    } catch {
      // Non-empty or already gone.
    }
    // Only remove recorded parent directories after full cleanup; on partial errors the journal still remembers them.
    if (journalRemoved) {
      for (const dir of dirsToRemove) {
        try {
          const stat = lstatSync(dir);
          if (stat.isDirectory() && !stat.isSymbolicLink()) rmdirSync(dir);
        } catch {
          // Non-empty, missing, or no permission.
        }
      }
    }
  } else if (read.kind === 'ok') {
    const journal = read.journal;
    journal.stan = 'cofniecie';
    journal.kroki = remaining;
    try {
      writeJournal(journalPath, journal);
    } catch (err) {
      problems.push(`${journalPath}: ${errorMessage(err)}`);
    }
  }

  if (problems.length > 0) {
    process.stdout.write(`${pl ? 'Cofnięto częściowo. Do zrobienia ręcznie:' : 'Reverted only partly. To do by hand:'}\n`);
    for (const problem of problems) process.stdout.write(`- ${problem}\n`);
    process.exit(1);
  }
  process.stdout.write(`${pl ? 'Cofnięto. Uwagi w projektach zostają.' : 'Reverted. Notes in your projects stay.'}\n`);
  process.exit(0);
}

async function main(): Promise<void> {
  const pl = isPolishLocale();
  const options = parseArgs(process.argv.slice(2), pl);
  const home = process.env.HOME !== undefined && process.env.HOME.length > 0 ? process.env.HOME : homedir();
  if (options.profile !== undefined) options.profile = canonicalPath(options.profile);
  const platform = process.env.HERESTT_PLATFORM !== undefined && process.env.HERESTT_PLATFORM.length > 0
    ? process.env.HERESTT_PLATFORM
    : process.platform;
  const requireMacOS = (): void => {
    if (platform !== 'darwin') {
      exitWith(0, pl
        ? 'Połączenie z agentem działa na razie tylko na macOS. Czat działa wszędzie.'
        : 'Connection to an agent works on macOS for now. Chat works everywhere.');
    }
  };
  if (options.doctor) {
    requireMacOS();
    runDoctor({
      pl,
      home,
      profile: options.profile,
      version: (() => {
        try {
          return readPackageVersion(packageRoot());
        } catch {
          return '';
        }
      })(),
      platform,
      tools: {
        findOnPath,
        selectNode,
        isXcodeAvailable,
        readJournal,
        configDir,
        browsers: BROWSERS,
        agents: AGENTS,
        isAppInstalled,
        hasExtension,
        manifestPath,
        legacyConfigDir,
      },
    });
  }
  if (options.undo) {
    requireMacOS();
    undo(options, home, pl);
  }
  const root = packageRoot();
  const id = readExtensionId(root, options.id, pl);
  requireMacOS();

  const node = selectNode(pl);
  if (node === undefined) {
    exitWith(1, pl ? 'Nie znaleziono Node w wersji 22 albo nowszej.' : 'Node 22 or newer was not found.');
  }
  // If xcode-select fails, do not invoke `git` (Apple's shim opens a GUI install prompt).
  if (!isXcodeAvailable()) {
    exitWith(1, pl
      ? 'Brak narzędzi wiersza poleceń Apple (xcode-select -p się nie udało).'
      : 'Apple command line tools are missing (xcode-select -p failed).');
  }
  const git = findOnPath('git', process.env.PATH ?? '');
  if (git === undefined) exitWith(1, pl ? 'Nie znaleziono gita.' : 'Git was not found.');
  try {
    execFileSync(git, ['--version'], { stdio: 'ignore', timeout: 10_000 });
  } catch {
    exitWith(1, pl ? 'Git nie działa.' : 'Git does not run.');
  }
  const lsof = findOnPath('lsof', `${process.env.PATH ?? ''}:/usr/sbin:/usr/bin`);
  if (lsof === undefined) exitWith(1, pl ? 'Nie znaleziono lsof.' : 'lsof was not found.');

  const forceBrowsers = process.env.HERESTT_FORCE_BROWSERS === '1';
  const detectedBrowsers = BROWSERS.filter(browser => isAppInstalled(browser, home));
  const browsersWithExt = detectedBrowsers.filter(browser => hasExtension(home, browser, id) === true);
  const foundAgents = AGENTS.filter(agent => findAgentBinary(agent) !== undefined);
  const previous = readJournal(join(configDir(home, options.profile), 'instalacja.json'));
  const prevChoice = previous.kind === 'ok' && previous.journal.stan !== 'cofniecie' ? previous.journal.wybor : undefined;
  const defaultBrowsers = prevChoice === undefined
    ? (browsersWithExt.length > 0 ? browsersWithExt : detectedBrowsers)
    : detectedBrowsers.filter(browser => prevChoice.przegladarki.includes(browser.id));
  const defaultAgents = prevChoice === undefined
    ? foundAgents
    : foundAgents.filter(agent => prevChoice.agenci.includes(agent.id));
  const missingAgents = AGENTS.filter(agent => !foundAgents.includes(agent));

  if (options.yes && options.browsers === undefined && options.agents === undefined) {
    exitWith(1, pl ? 'Flaga --yes wymaga --browsers albo --agents.' : '--yes needs --browsers or --agents.');
  }
  if (options.browsers !== undefined && !forceBrowsers) {
    for (const browserId of options.browsers) {
      const browser = BROWSERS.find(candidate => candidate.id === browserId);
      if (browser === undefined || !detectedBrowsers.includes(browser)) {
        const name = browser?.name ?? browserId;
        exitWith(1, pl ? `Nie znaleziono przeglądarki ${name}.` : `Browser ${name} was not found.`);
      }
    }
  }
  if (options.agents !== undefined) {
    for (const agentId of options.agents) {
      const agent = AGENTS.find(candidate => candidate.id === agentId);
      if (agent === undefined || !foundAgents.includes(agent)) {
        const name = agent?.name ?? agentId;
        exitWith(1, pl ? `Nie znaleziono ${name}.` : `${name} was not found.`);
      }
    }
  }

  const pickBrowsers = (ids: BrowserId[]): Browser[] =>
    BROWSERS.filter(browser => ids.includes(browser.id) && (forceBrowsers || detectedBrowsers.includes(browser)));
  let selectedBrowsers: Browser[] = options.browsers === undefined ? [...defaultBrowsers] : pickBrowsers(options.browsers);
  let selectedAgents: AgentDef[] = options.agents === undefined
    ? [...defaultAgents]
    : foundAgents.filter(agent => options.agents?.includes(agent.id));

  const version = readPackageVersion(root);
  const lines: string[] = [`heresthething ${version}`, ''];
  if (!options.yes) {
    lines.push(pl ? 'Nic nie zostanie zapisane, dopóki nie potwierdzisz' : 'Nothing will be written until you confirm', '');
  }
  lines.push(`node: ${node.path}`);
  if (node.warning !== undefined) lines.push(node.warning);
  lines.push(`git: ${git}`, `lsof: ${lsof}`);
  const herdr = findOnPath('herdr', process.env.PATH ?? '');
  const hc = findOnPath('hc', process.env.PATH ?? '');
  const missingLabel = pl ? 'brak' : 'missing';
  lines.push(`herdr: ${herdr ?? missingLabel}`, `hc: ${hc ?? missingLabel}`);
  for (const browser of detectedBrowsers) lines.push(formatBrowserLine(browser, pl));
  for (const agent of foundAgents) lines.push(`agent: ${agent.name}`);
  for (const agent of missingAgents) lines.push(missingAgentLine(agent, pl));

  const interactive = isTty() && !options.dryRun && !options.yes;
  let rl: Interface | undefined;
  let readLine: (() => Promise<string | undefined>) | undefined;
  if (interactive) {
    process.stdout.write(`${lines.join('\n')}\n`);
    lines.length = 0;
    rl = createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
    readLine = lineQueue(rl);
  }
  let shouldWrite = options.yes && !options.dryRun;
  try {
    if (interactive && readLine !== undefined) {
      const failSelection = (msg: string): never => {
        rl?.close();
        exitWith(1, msg);
      };
      if (options.browsers === undefined && detectedBrowsers.length > 0) {
        const heading = pl
          ? 'Przeglądarki — numery (1,2) albo Enter, żeby zostawić domyślne:'
          : 'Browsers — numbers (1,2) or Enter to keep the defaults:';
        process.stdout.write(`${heading}\n`);
        detectedBrowsers.forEach((browser, index) => {
          const isDefault = defaultBrowsers.includes(browser);
          const tag = isDefault ? (pl ? ' — domyślna' : ' — default') : '';
          const note = browser.verified ? '' : (pl ? ' (niesprawdzone)' : ' (not verified here)');
          process.stdout.write(`${index + 1}. ${browser.name}${note}${tag}\n`);
        });
        const choice = parseNumberSelection((await readLine()) ?? '', detectedBrowsers.length);
        const badChoiceMsg = pl ? 'Nie rozumiem wyboru przeglądarek.' : 'I do not understand the browser choice.';
        if (Array.isArray(choice)) {
          const picked: Browser[] = [];
          for (const num of choice) {
            const browser = detectedBrowsers[num - 1];
            if (browser === undefined) failSelection(badChoiceMsg);
            else picked.push(browser);
          }
          selectedBrowsers = picked;
        } else if (choice === 'invalid') {
          failSelection(badChoiceMsg);
        }
      }
      if (options.agents === undefined && foundAgents.length > 0) {
        const picked: AgentDef[] = [];
        for (const agent of foundAgents) {
          const isDefault = defaultAgents.includes(agent);
          const question = isDefault
            ? (pl ? `${agent.name}? [Enter = tak, n = nie]` : `${agent.name}? [Enter = yes, n = no]`)
            : (pl ? `${agent.name}? [Enter = nie, t = tak]` : `${agent.name}? [Enter = no, y = yes]`);
          process.stdout.write(`${question}\n`);
          const answer = ((await readLine()) ?? '').trim();
          if (isDefault) {
            if (answer === '') picked.push(agent);
            else if (answer === 'n' || answer === 'N') continue;
            else failSelection(pl ? 'Nie rozumiem odpowiedzi. Wpisz Enter albo n.' : 'I do not understand the answer. Press Enter or n.');
          } else if (answer === '' || answer === 'n' || answer === 'N') continue;
          else if (['t', 'T', 'y', 'Y'].includes(answer)) picked.push(agent);
          else failSelection(pl ? 'Nie rozumiem odpowiedzi. Wpisz Enter albo t.' : 'I do not understand the answer. Press Enter or y.');
        }
        selectedAgents = picked;
      }
    }

    const cfgDir = configDir(home, options.profile);
    const programFileCount: number = PROGRAM_FILES.length;
    const manifestCount = selectedBrowsers.length;
    const programFilesText = pl ? (programFileCount === 1 ? '1 plik' : `${programFileCount} pliki`) : `${programFileCount} files`;
    const browserFilesText = pl
      ? (manifestCount === 1 ? '1 plik' : manifestCount >= 2 && manifestCount <= 4 ? `${manifestCount} pliki` : `${manifestCount} plików`)
      : `${manifestCount} ${manifestCount === 1 ? 'file' : 'files'}`;
    lines.push('', pl
      ? `Pliki programu: ${cfgDir} (${programFilesText}); przeglądarki: ${browserFilesText}`
      : `Program files: ${cfgDir} (${programFilesText}); browsers: ${browserFilesText}`);
    if (options.verbose) {
      for (const file of PROGRAM_FILES) lines.push(join(cfgDir, file));
      for (const browser of selectedBrowsers) lines.push(manifestPath(home, options.profile, browser));
    }
    lines.push(`chrome-extension://${id}/`);
    if (selectedAgents.length > 0) lines.push(`${pl ? 'Agenci' : 'Agents'}: ${selectedAgents.map(agent => agent.name).join(', ')}`);
    if (options.verbose) {
      const mcp = join(cfgDir, 'mcp.mjs');
      for (const agent of selectedAgents) {
        if (agent.id === 'claude') lines.push(`claude mcp add --scope user herestt -- ${node.path} ${mcp}`);
        else lines.push(`codex mcp add herestt -- ${node.path} ${mcp}`);
      }
    }
    if (prevChoice !== undefined) {
      const adding = [
        ...selectedBrowsers.filter(b => !prevChoice.przegladarki.includes(b.id)).map(b => options.verbose ? `${b.name}: ${manifestPath(home, options.profile, b)}` : b.name),
        ...selectedAgents.filter(a => !prevChoice.agenci.includes(a.id)).map(a => a.name),
      ];
      const removing = [
        ...BROWSERS.filter(b => prevChoice.przegladarki.includes(b.id) && !selectedBrowsers.includes(b)).map(b => options.verbose ? `${b.name}: ${manifestPath(home, options.profile, b)}` : b.name),
        ...AGENTS.filter(a => prevChoice.agenci.includes(a.id) && !selectedAgents.includes(a)).map(a => a.name),
      ];
      lines.push(
        '',
        pl
          ? `Poprzedni zapis: przeglądarki ${prevChoice.przegladarki.join(', ') || '—'}; agenci ${prevChoice.agenci.join(', ') || '—'}`
          : `Previous install: browsers ${prevChoice.przegladarki.join(', ') || '—'}; agents ${prevChoice.agenci.join(', ') || '—'}`,
      );
      lines.push(pl ? 'Dopisujemy:' : 'Adding:', ...(adding.length > 0 ? adding.map(x => `+ ${x}`) : ['—']));
      lines.push(pl ? 'Zdejmujemy:' : 'Removing:', ...(removing.length > 0 ? removing.map(x => `- ${x}`) : ['—']));
    }
    const legacy = planLegacyCleanup(home, options.profile, cfgDir, pl);
    if (legacy.length > 0) {
      lines.push('', pl ? `Zdejmiemy ślady starej nazwy tryb-uwag (${legacy.length}).` : `We will remove traces of the old tryb-uwag name (${legacy.length}).`);
      if (options.verbose) for (const action of legacy) lines.push(action.description);
    }
    lines.push('', pl
      ? 'Nie zmieniamy: ustawień przeglądarki, innych wpisów agentów, plików projektów'
      : 'We do not change: browser settings, other agent entries, project files');

    if (interactive && readLine !== undefined) {
      lines.push(pl ? 'Zapisać te zmiany? [Enter = zapisz, n = anuluj]' : 'Write these changes? [Enter = write, n = cancel]');
      process.stdout.write(`${lines.join('\n')}\n`);
      lines.length = 0;
      const answer = await readLine();
      if (answer === undefined) {
        // EOF is not confirmation.
        exitWith(0, pl ? 'Brak odpowiedzi. Nic nie zapisano.' : 'No answer. Nothing was written.');
      }
      const trimmed = answer.trim();
      if (trimmed === '') shouldWrite = true;
      else if (trimmed === 'n' || trimmed === 'N') exitWith(0, pl ? 'Anulowano. Nic nie zapisano.' : 'Cancelled. Nothing was written.');
      else exitWith(1, pl ? 'Nie rozumiem odpowiedzi. Nic nie zapisano.' : 'I do not understand the answer. Nothing was written.');
    } else if (!shouldWrite) {
      if (options.dryRun) lines.push(pl ? 'Podgląd (--dry-run). Nic nie zapisano.' : 'Preview (--dry-run). Nothing was written.');
      else lines.push(pl ? 'Bez terminala nie pytam o zapis. Nic nie zapisano; dodaj --yes z --browsers i --agents.' : 'Without a terminal I do not ask. Nothing was written; add --yes with --browsers and --agents.');
      process.stdout.write(`${lines.join('\n')}\n`);
      process.exit(0);
    } else {
      process.stdout.write(`${lines.join('\n')}\n`);
    }
  } finally {
    rl?.close();
  }

  install({
    root,
    home,
    profile: options.profile,
    id,
    pl,
    node: node.path,
    git,
    lsof,
    herdr,
    hc,
    cfgDir: configDir(home, options.profile),
    browsers: selectedBrowsers,
    agents: selectedAgents,
  });
}

await main();
