import { execFile } from 'node:child_process';
import { userInfo } from 'node:os';
import { HostError } from './errors';
import type { Binaries } from './config';

/**
 * The only module in the host that spawns child processes. Instead of exposing
 * a generic `exec(tool, args)`, only specific allowlisted commands are exported.
 *
 * Always uses absolute paths from config, `execFile` without a shell, and a
 * clean environment (no inherited `HERDR_*`, `GIT_DIR`, or `GIT_CONFIG_*`).
 */

export type ProcessResult = { exitCode: number; stdout: string; stderr: string };

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 5000;

function cleanEnv(): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/bin:/bin',
    // From passwd DB rather than env — a tampered HOME could point at an untrusted .gitconfig.
    HOME: userInfo().homedir,
    LANG: 'en_US.UTF-8',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
}

function runBinary(binary: string, args: string[], timeoutMs: number = TIMEOUT_MS): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      args,
      { env: cleanEnv(), timeout: timeoutMs, maxBuffer: MAX_OUTPUT_BYTES, encoding: 'utf8', shell: false, cwd: '/' },
      (err, stdout, stderr) => {
        if (err === null) return resolve({ exitCode: 0, stdout, stderr });
        const code = (err as NodeJS.ErrnoException).code;
        if (typeof code === 'number') return resolve({ exitCode: code, stdout, stderr });
        if (err.killed) return reject(new HostError('wewnetrzny', `${binary}: timed out after ${timeoutMs} ms`));
        if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(new HostError('wewnetrzny', `${binary}: output > ${MAX_OUTPUT_BYTES} B`));
        // ENOENT/EACCES on launch means the binary disappeared since install.
        reject(new HostError('konfiguracja', `${binary}: cannot execute (${String(code)}) — re-run the installer`));
      },
    );
  });
}

// --- git (read-only) ---

/** `git rev-parse --show-toplevel`; returns null when `dir` is not inside a git repo. */
export async function gitToplevel(b: Binaries, dir: string): Promise<string | null> {
  const res = await runBinary(b.git, ['-C', dir, 'rev-parse', '--show-toplevel']);
  return res.exitCode === 0 ? res.stdout.replace(/\n$/, '') : null;
}

/** `git check-ignore -q`; exit 0 = ignored, 1 = not ignored, anything else treated as not ignored. */
export async function gitIsIgnored(b: Binaries, project: string, relativePath: string): Promise<boolean> {
  const res = await runBinary(b.git, ['-C', project, 'check-ignore', '-q', '--', relativePath]);
  return res.exitCode === 0;
}

// --- native folder picker (macOS) ---

/** Default system `osascript` when config does not specify an override. */
export const SYSTEM_OSASCRIPT = '/usr/bin/osascript';

/**
 * Opens the macOS "Choose folder" dialog. The prompt text is passed via argv
 * (`item 1 of argv`) rather than interpolated into AppleScript source to avoid
 * script injection. Returns the selected path without trailing `/` or `null`
 * when cancelled (AppleScript error -128).
 */
export async function osascriptChooseFolder(binary: string, prompt: string, timeoutMs: number): Promise<string | null> {
  const res = await runBinary(
    binary,
    ['-e', 'on run argv', '-e', 'POSIX path of (choose folder with prompt (item 1 of argv))', '-e', 'end run', '--', prompt],
    timeoutMs,
  );
  if (res.exitCode !== 0) {
    if (res.stderr.includes('(-128)')) return null;
    throw new HostError('wewnetrzny', `osascript: exit code ${res.exitCode}`);
  }
  const path = res.stdout.replace(/\n$/, '');
  if (path === '') throw new HostError('wewnetrzny', 'osascript: empty output');
  return path.length > 1 ? path.replace(/\/+$/, '') : path;
}

// --- lsof ---

/** PIDs of processes listening on a TCP port (IPv4 and IPv6). */
export async function lsofListening(b: Binaries, port: number): Promise<number[]> {
  const res = await runBinary(b.lsof, ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp']);
  // Exit 1 means nothing is listening. Any other non-zero exit is an error:
  // masking it as an empty list would make a foreign server look like an empty port.
  if (res.exitCode === 1) return [];
  if (res.exitCode !== 0) {
    throw new HostError('wewnetrzny', `lsof: unexpected exit code ${res.exitCode} while inspecting port ${port}`);
  }
  const pids = new Set<number>();
  for (const line of res.stdout.split('\n')) {
    const match = /^p(\d+)$/.exec(line);
    if (match) pids.add(Number(match[1]));
  }
  return [...pids];
}

/** Working directory of a process; null when the process exited or belongs to another user. */
export async function lsofCwd(b: Binaries, pid: number): Promise<string | null> {
  const res = await runBinary(b.lsof, ['-a', '-nP', '-p', String(pid), '-d', 'cwd', '-Fn']);
  if (res.exitCode !== 0) return null;
  const line = res.stdout.split('\n').find(l => l.startsWith('n'));
  return line ? line.slice(1) : null;
}

// --- herdr ---

export type HerdrError = { code: string; message: string };
export type HerdrResult = { ok: true; json: unknown } | { ok: false; error: HerdrError };

/** Both `herdr` and `herdr-core` (`hc`) write JSON errors to stderr (`code` in herdr, `kind` in hc). */
function parseHerdrResult(res: ProcessResult): HerdrResult {
  if (res.exitCode === 0) {
    try {
      return { ok: true, json: JSON.parse(res.stdout) as unknown };
    } catch {
      return { ok: false, error: { code: 'unreadable_response', message: res.stdout.slice(0, 200) } };
    }
  }
  try {
    const raw: unknown = JSON.parse(res.stderr);
    if (raw !== null && typeof raw === 'object' && 'error' in raw) {
      const e: unknown = raw.error;
      if (e !== null && typeof e === 'object') {
        const code = 'code' in e && typeof e.code === 'string' ? e.code : 'kind' in e && typeof e.kind === 'string' ? e.kind : null;
        if (code !== null) {
          const message = 'message' in e && typeof e.message === 'string' ? e.message : '';
          return { ok: false, error: { code, message } };
        }
      }
    }
  } catch {
    // Fall through to generic exit error.
  }
  return { ok: false, error: { code: `exit_${res.exitCode}`, message: res.stderr.slice(0, 200) } };
}

const PANE_PATTERN = /^w[0-9A-Za-z]+:p[0-9A-Za-z]+$/;

function assertPane(paneId: string): void {
  // Passed to argv; pattern rejects anything that could be parsed as a flag.
  if (!PANE_PATTERN.test(paneId)) throw new HostError('zadanie_niepoprawne', 'invalid paneId');
}

function requireHerdr(b: Binaries): string {
  if (b.herdr === undefined) throw new HostError('herdr_niedostepny', 'herdr is not configured — reinstall with herdr on PATH');
  return b.herdr;
}

export async function herdrListAgents(b: Binaries): Promise<HerdrResult> {
  return parseHerdrResult(await runBinary(requireHerdr(b), ['agent', 'list']));
}

export async function herdrAgent(b: Binaries, paneId: string): Promise<HerdrResult> {
  assertPane(paneId);
  return parseHerdrResult(await runBinary(requireHerdr(b), ['agent', 'get', paneId]));
}

/** Bottom screen window: recorded dialog headings fit within the last 15 lines. */
export const SCREEN_LINES = 15;

/**
 * `herdr agent read <pane> --source detection` — read-only.
 * Returns plain text; errors arrive as JSON on stderr like other commands.
 */
export async function herdrScreen(b: Binaries, paneId: string): Promise<{ ok: true; text: string } | { ok: false; error: HerdrError }> {
  assertPane(paneId);
  const res = await runBinary(requireHerdr(b), ['agent', 'read', paneId, '--source', 'detection', '--lines', String(SCREEN_LINES)]);
  if (res.exitCode === 0) return { ok: true, text: res.stdout };
  const err = parseHerdrResult(res);
  return { ok: false, error: err.ok ? { code: 'unreadable_response', message: '' } : err.error };
}

/**
 * `herdr agent prompt <pane> <text>` — positional argument; `--` is not a
 * separator in herdr 0.9.3, so we pass exactly four arguments and forbid a leading `-`.
 */
export async function herdrPrompt(b: Binaries, paneId: string, text: string): Promise<HerdrResult> {
  assertPane(paneId);
  if (text.length === 0 || text.startsWith('-')) throw new HostError('wewnetrzny', 'prompt text must start with a fixed prefix');
  return parseHerdrResult(await runBinary(requireHerdr(b), ['agent', 'prompt', paneId, text]));
}

// --- herdr-core (`hc`) ---

/**
 * Herdr app agents (`t…` addresses). Validated separately from legacy TUI pane IDs
 * (`w…:p…`) so an identifier from one source can never reach the other command.
 */
const HC_ADDRESS_PATTERN = /^t[0-9a-z]{1,31}$/;

function assertHcAddress(address: string): void {
  if (!HC_ADDRESS_PATTERN.test(address)) throw new HostError('zadanie_niepoprawne', 'invalid hc terminal address');
}

function requireHc(b: Binaries): string {
  if (b.hc === undefined) throw new HostError('herdr_niedostepny', 'hc is not configured — reinstall with herdr-core on PATH');
  return b.hc;
}

/** `hc ls --json` — compact list: `{terminals:[{address,agent,cwd,name,state,turn}]}`. */
export async function hcList(b: Binaries): Promise<HerdrResult> {
  return parseHerdrResult(await runBinary(requireHc(b), ['ls', '--json']));
}

/** `hc get <address> --json` — full record: agent status, `foreground.cwd`, argv. */
export async function hcAgent(b: Binaries, address: string): Promise<HerdrResult> {
  assertHcAddress(address);
  return parseHerdrResult(await runBinary(requireHc(b), ['get', address, '--json']));
}

/** `hc read <address> --lines 0` — visible viewport only, plain text (equivalent to `herdr agent read --source detection`). */
export async function hcScreen(b: Binaries, address: string): Promise<{ ok: true; text: string } | { ok: false; error: HerdrError }> {
  assertHcAddress(address);
  const res = await runBinary(requireHc(b), ['read', address, '--lines', '0']);
  if (res.exitCode === 0) return { ok: true, text: res.stdout };
  const err = parseHerdrResult(res);
  return { ok: false, error: err.ok ? { code: 'unreadable_response', message: '' } : err.error };
}

/**
 * `hc send <address> <text>` — without `--force` (never writes into a blocked
 * program) and without `--if` (status is evaluated here just like the TUI path).
 */
export async function hcSend(b: Binaries, address: string, text: string): Promise<HerdrResult> {
  assertHcAddress(address);
  if (text.length === 0 || text.startsWith('-')) throw new HostError('wewnetrzny', 'prompt text must start with a fixed prefix');
  return parseHerdrResult(await runBinary(requireHc(b), ['send', address, text]));
}
