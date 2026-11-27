import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Shared test harness for installer write and `undo` tests.
 * Always isolated: temp HOME, PATH without real `claude`/`codex` (stubs in `bin/`),
 * and stripped `CLAUDE_CONFIG_DIR` / `CODEX_HOME`.
 */

export const ROOT = join(import.meta.dirname, '../..');
export const INSTALLER = join(ROOT, 'dist/host/installer.mjs');

const { CLAUDE_CONFIG_DIR: _claude, CODEX_HOME: _codex, ...BASE_ENV } = process.env;

/** Agent CLI stub: logs argv and stores MCP entries as files in `$STUB_STORE`. */
const AGENT_STUB = `#!/bin/sh
name="$(basename "$0")"
echo "$name $*" >> "$STUB_LOG"
if [ "$1 $2" = "mcp add" ]; then
  [ -z "$STUB_FAIL_ADD" ] || exit 1
  if [ "$3" = "--scope" ]; then entry="$5"; else entry="$3"; fi
  echo "$*" > "$STUB_STORE/$name.$entry"
  exit 0
fi
if [ "$1 $2" = "mcp remove" ]; then
  if [ "$3" = "--scope" ]; then entry="$5"; else entry="$3"; fi
  [ -e "$STUB_STORE/$name.$entry" ] || exit 1
  rm -f "$STUB_STORE/$name.$entry"
  exit 0
fi
exit 2
`;

export interface TestHarness {
  home: string;
  profile: string;
  apps: string;
  bin: string;
  log: string;
  store: string;
  env: (extra?: Record<string, string>) => NodeJS.ProcessEnv;
}

export function createHarness(
  base: string,
  agents: Array<'claude' | 'codex'> = ['claude', 'codex'],
  appNames: string[] = ['Google Chrome.app', 'Arc.app'],
): TestHarness {
  const root = join(base, `h-${Math.random().toString(36).slice(2)}`);
  const home = join(root, 'home');
  const profile = join(root, 'profile');
  const apps = join(root, 'apps');
  const bin = join(root, 'bin');
  const store = join(root, 'store');
  const log = join(root, 'cli.log');
  for (const dir of [home, profile, bin, store]) mkdirSync(dir, { recursive: true });
  for (const app of appNames) mkdirSync(join(apps, app), { recursive: true });
  mkdirSync(apps, { recursive: true });
  symlinkSync(process.execPath, join(bin, 'node'));
  writeFileSync(log, '');
  for (const agent of agents) {
    writeFileSync(join(bin, agent), AGENT_STUB, { mode: 0o755 });
    chmodSync(join(bin, agent), 0o755);
  }
  return {
    home,
    profile,
    apps,
    bin,
    log,
    store,
    env: (extra = {}) => ({
      ...BASE_ENV,
      HOME: home,
      PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
      LANG: 'pl_PL.UTF-8',
      LC_ALL: '',
      LC_MESSAGES: '',
      HERESTT_APPLICATIONS: apps,
      HERESTT_FIXED_NODES: '',
      STUB_LOG: log,
      STUB_STORE: store,
      ...extra,
    }),
  };
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function runInstaller(args: string[], env: NodeJS.ProcessEnv, stdin?: string): RunResult {
  try {
    const stdout = execFileSync(process.execPath, [INSTALLER, ...args], {
      env,
      encoding: 'utf8',
      timeout: 40_000,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(stdin === undefined ? { input: '' } : { input: stdin }),
    });
    return { code: 0, stdout, stderr: '' };
  } catch (e) {
    const err = e as { status?: number | null; stdout?: unknown; stderr?: unknown };
    const toText = (v: unknown): string => (typeof v === 'string' ? v : v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : '');
    return { code: err.status ?? 1, stdout: toText(err.stdout), stderr: toText(err.stderr) };
  }
}

/** Snapshots all files and symlinks under `root`: relative path -> content (or `-> target`). Empty directories omitted. */
export function snapshotDir(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (dir: string, rel: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry);
      const nextRel = rel === '' ? entry : `${rel}/${entry}`;
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) result[nextRel] = `-> ${readlinkSync(full)}`;
      else if (stat.isDirectory()) walk(full, nextRel);
      else result[nextRel] = readFileSync(full, 'utf8');
    }
  };
  if (existsSync(root)) walk(root, '');
  return result;
}

export function omitKeys(map: Record<string, string>, ...keys: string[]): Record<string, string> {
  const copy = { ...map };
  for (const key of keys) delete copy[key];
  return copy;
}

/** Snapshots both HOME and profile trees together under `home/` and `profile/` prefixes. */
export function snapshotHarness(h: TestHarness): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(snapshotDir(h.home))) result[`home/${k}`] = v;
  for (const [k, v] of Object.entries(snapshotDir(h.profile))) result[`profile/${k}`] = v;
  return result;
}
