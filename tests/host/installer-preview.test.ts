import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildDistForTests, tempDir } from './helpers';
import { INSTALLER, ROOT } from './installer-helpers';

vi.setConfig({ testTimeout: 20_000 });

const DEV_ID = readFileSync(join(ROOT, 'src/shared/extension-id.txt'), 'utf8').trim();
const VERSION = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string }).version;
const STORE_ID = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const FLAG_ID = 'abcdefghijklmnopabcdefghijklmnop';
const PREVIEW_FOOTER = 'Podgląd (--dry-run). Nic nie zapisano.';
const base = tempDir('herestt-installer-preview-');

const REAL_CONFIGS = [join(homedir(), '.claude.json'), join(homedir(), '.codex', 'config.toml')];
const fingerprints = new Map<string, string>();

/**
 * Fingerprints only what the installer could touch: `herestt` and `tryb-uwag` MCP server entries.
 * Hashing the whole file (size, mtime) causes false failures when a live Claude session writes to it.
 */
function fingerprint(path: string): string {
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch {
    return 'missing';
  }
  const names = ['herestt', 'tryb-uwag'];
  if (path.endsWith('.json')) {
    try {
      const servers = (JSON.parse(content) as { mcpServers?: Record<string, unknown> }).mcpServers ?? {};
      return JSON.stringify(names.map(name => servers[name] ?? null));
    } catch {
      return 'unreadable';
    }
  }
  const sections = names.map(name => {
    const start = content.indexOf(`[mcp_servers.${name}]`);
    if (start === -1) return null;
    const rest = content.slice(start + 1);
    const end = rest.search(/^\[/m);
    return end === -1 ? rest : rest.slice(0, end);
  });
  return JSON.stringify(sections);
}

function listFiles(root: string): string[] {
  const result: string[] = [];
  const stack: Array<{ dir: string; rel: string }> = [{ dir: root, rel: '' }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    let entries: string[];
    try {
      entries = readdirSync(current.dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(current.dir, entry);
      const rel = current.rel === '' ? entry : `${current.rel}/${entry}`;
      if (lstatSync(full).isDirectory()) stack.push({ dir: full, rel });
      else result.push(rel);
    }
  }
  return result.sort();
}

function createHome(): string {
  const path = join(base, `home-${Math.random().toString(36).slice(2)}`);
  mkdirSync(path, { recursive: true });
  return path;
}

function makeEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    HOME: home,
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    LANG: 'pl_PL.UTF-8',
    TMPDIR: process.env.TMPDIR ?? '/tmp',
    ...extra,
  };
}

function writeScript(path: string, content: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content, { mode: 0o755 });
  chmodSync(path, 0o755);
}

function runCli(args: string[], env: NodeJS.ProcessEnv, input?: string): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [INSTALLER, ...args], {
      env,
      encoding: 'utf8',
      timeout: 15_000,
      ...(input === undefined ? {} : { input }),
    });
    return { code: 0, stdout, stderr: '' };
  } catch (e) {
    const err = e as { status?: number | null; stdout?: unknown; stderr?: unknown };
    const toText = (value: unknown): string => {
      if (typeof value === 'string') return value;
      if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
      return '';
    };
    return { code: err.status ?? 1, stdout: toText(err.stdout), stderr: toText(err.stderr) };
  }
}

function lastLine(stdout: string): string {
  const lines = stdout.split('\n').filter(line => line.trim().length > 0);
  return lines.at(-1) ?? '';
}

function origins(stdout: string): string[] {
  return stdout.match(/chrome-extension:\/\/[a-p]{32}\//g) ?? [];
}

beforeAll(async () => {
  for (const file of REAL_CONFIGS) fingerprints.set(file, fingerprint(file));
  await buildDistForTests();
}, 120_000);

afterAll(() => {
  for (const file of REAL_CONFIGS) expect(fingerprint(file), file).toBe(fingerprints.get(file));
});

describe('installer, phase 1: preview writes nothing', () => {
  it('R1 no store ID file: origin uses the extension ID', () => {
    const home = createHome();
    const before = listFiles(home);
    const res = runCli(['--dry-run'], makeEnv(home));
    expect(res.code).toBe(0);
    expect(origins(res.stdout)).toEqual([`chrome-extension://${DEV_ID}/`]);
    expect(res.stdout).toContain(`heresthething ${VERSION}`);
    expect(res.stdout).not.toContain('numer wersji');
    expect(listFiles(home)).toEqual(before);
  });

  it('R1 --id is the sole origin', () => {
    const home = createHome();
    const res = runCli(['--dry-run', '--id', FLAG_ID], makeEnv(home));
    expect(res.code).toBe(0);
    expect(origins(res.stdout)).toEqual([`chrome-extension://${FLAG_ID}/`]);
    expect(res.stdout).not.toContain(DEV_ID);
    expect(listFiles(home)).toEqual([]);
  });

  it('R1 temporary store ID file is the sole origin', () => {
    const home = createHome();
    const file = join(base, `store-${Math.random().toString(36).slice(2)}.txt`);
    writeFileSync(file, `${STORE_ID}\n`);
    const res = runCli(['--dry-run'], makeEnv(home, { HERESTT_STORE_ID_FILE: file }));
    expect(res.code).toBe(0);
    expect(origins(res.stdout)).toEqual([`chrome-extension://${STORE_ID}/`]);
    expect(res.stdout).not.toContain(DEV_ID);
    expect(listFiles(home)).toEqual([]);
  });

  it('R1 invalid store ID file and invalid --id fail before preview', () => {
    const home = createHome();
    const file = join(base, `bad-store-${Math.random().toString(36).slice(2)}.txt`);
    writeFileSync(file, 'ZZZ\n');
    const badFile = runCli(['--dry-run'], makeEnv(home, { HERESTT_STORE_ID_FILE: file }));
    const badId = runCli(['--dry-run', '--id', 'ZZZ'], makeEnv(home));
    for (const res of [badFile, badId]) {
      expect(res.code).not.toBe(0);
      expect(res.stdout).not.toContain('chrome-extension://');
      expect(res.stdout).not.toContain(PREVIEW_FOOTER);
      expect(res.stdout).not.toContain('heresthething');
      expect(listFiles(home)).toEqual([]);
    }
  });

  it('R2 --dry-run ends with the preview footer and does not prompt', () => {
    const home = createHome();
    const res = runCli(['--dry-run'], makeEnv(home, { HERESTT_TTY: '1' }), 'ZZZ\n');
    expect(res.code).toBe(0);
    expect(lastLine(res.stdout)).toBe(PREVIEW_FOOTER);
    expect(res.stdout).not.toContain('Enter = zapisz');
    expect(res.stdout).toContain('Nic nie zostanie zapisane, dopóki nie potwierdzisz');
    expect(res.stdout).toContain('Nie zmieniamy: ustawień przeglądarki, innych wpisów agentów, plików projektów');
    expect(res.stdout).not.toContain('Zdejmiemy ślady');
    expect(res.stdout).not.toContain('żeby zostawić domyślne');
    expect(res.stdout).not.toMatch(/\u001b\[/);
    expect(listFiles(home)).toEqual([]);
    expect(res.stdout).toContain(`Pliki programu: ${join(home, '.config/herestt')} (4 pliki)`);
    expect(res.stdout).not.toContain(join(home, '.config/herestt/host.mjs'));
    const details = runCli(['--dry-run', '--verbose'], makeEnv(home));
    expect(details.code).toBe(0);
    expect(details.stdout).toContain(join(home, '.config/herestt/host.mjs'));
  });

  it('R2 no TTY and no --yes: preview only without consuming invalid input', () => {
    const home = createHome();
    const res = runCli([], makeEnv(home), 'ZZZ\n');
    expect(res.code).toBe(0);
    expect(lastLine(res.stdout)).toContain('Bez terminala nie pytam o zapis.');
    expect(res.stdout).not.toContain('Enter = zapisz');
    expect(listFiles(home)).toEqual([]);
  });

  it('R2 in English the last line is Preview (--dry-run). Nothing was written.', () => {
    const home = createHome();
    const res = runCli(['--dry-run'], makeEnv(home, { LANG: 'en_US.UTF-8' }));
    expect(res.code).toBe(0);
    expect(lastLine(res.stdout)).toBe('Preview (--dry-run). Nothing was written.');
    expect(res.stdout).toContain('We do not change: browser settings, other agent entries, project files');
    expect(res.stdout).not.toContain(PREVIEW_FOOTER);
    expect(res.stdout).not.toContain('We will remove traces');
    expect(listFiles(home)).toEqual([]);
  });

  it('R2 interactive flow asks to confirm; n cancels, does not invoke claude, and writes nothing', () => {
    const home = createHome();
    const apps = join(base, `apps-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(apps, 'Arc.app'), { recursive: true });
    const marker = join(base, `claude-${Math.random().toString(36).slice(2)}`);
    const bin = join(base, `bin-${Math.random().toString(36).slice(2)}`);
    writeScript(join(bin, 'claude'), `#!/bin/sh\nprintf x >> ${JSON.stringify(marker)}\n`);
    const res = runCli([], makeEnv(home, {
      HERESTT_TTY: '1',
      HERESTT_APPLICATIONS: apps,
      PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
    }), '\n\nn\n');
    expect(res.code).toBe(0);
    expect(lastLine(res.stdout)).toBe('Anulowano. Nic nie zapisano.');
    expect(res.stdout).toContain('Zapisać te zmiany? [Enter = zapisz, n = anuluj]');
    expect(res.stdout).toContain('żeby zostawić domyślne');
    expect(res.stdout.match(/\[Enter = tak, n = nie\]/g)).toEqual(['[Enter = tak, n = nie]']);
    expect(res.stdout).toContain('Nie znaleziono Codexa. Pomijam.');
    expect(res.stdout).toContain('przeglądarka: Arc');
    expect(res.stdout).toContain('Agenci: Claude Code');
    expect(res.stdout).not.toContain('codex mcp add');
    expect(existsSync(marker)).toBe(false);
    expect(listFiles(home)).toEqual([]);
  });

  it('R3 non-macOS platform: D15 message, exit 0, no files written, no save prompt', () => {
    const home = createHome();
    const polish = runCli([], makeEnv(home, { HERESTT_PLATFORM: 'linux' }));
    expect(polish.code).toBe(0);
    expect(polish.stdout).toBe('Połączenie z agentem działa na razie tylko na macOS. Czat działa wszędzie.\n');
    expect(listFiles(home)).toEqual([]);
    const english = runCli([], makeEnv(home, { HERESTT_PLATFORM: 'linux', LANG: 'en_US.UTF-8' }));
    expect(english.code).toBe(0);
    expect(english.stdout).toBe('Connection to an agent works on macOS for now. Chat works everywhere.\n');
    expect(english.stdout).not.toContain('Saving comes');
  });

  it('R4 browser data folder without an installed app is excluded', () => {
    const home = createHome();
    const apps = join(base, `apps-r4-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(apps, 'Arc.app'), { recursive: true });
    mkdirSync(join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'Default'), { recursive: true });
    const res = runCli(['--dry-run'], makeEnv(home, { HERESTT_APPLICATIONS: apps }));
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('przeglądarka: Arc');
    expect(res.stdout).not.toContain('przeglądarka: Chrome');
    expect(listFiles(home).some(rel => rel.endsWith('herestt') || rel.includes('NativeMessagingHosts'))).toBe(false);
  });

  it('R4 app without a data folder is detected, and default selection prefers the browser with the extension', () => {
    const home = createHome();
    const apps = join(base, `apps-r4b-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(apps, 'Google Chrome.app'), { recursive: true });
    mkdirSync(join(apps, 'Arc.app'), { recursive: true });
    mkdirSync(join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'Default', 'Extensions', DEV_ID, '1.0'), { recursive: true });
    const res = runCli(['--dry-run'], makeEnv(home, { HERESTT_APPLICATIONS: apps }));
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('przeglądarka: Chrome');
    expect(res.stdout).toContain('przeglądarka: Arc');
    expect(res.stdout).toContain('przeglądarka: Arc (niesprawdzone)');
    expect(res.stdout).not.toContain('przeglądarka: Chrome (niesprawdzone)');
    const chromeManifest = join(home, 'Library/Application Support/Google/Chrome/NativeMessagingHosts/com.herestt.host.json');
    const arcManifest = join(home, 'Library/Application Support/Arc/User Data/NativeMessagingHosts/com.herestt.host.json');
    expect(res.stdout).toContain('przeglądarki: 1 plik');
    expect(res.stdout).not.toContain(arcManifest);
    expect(existsSync(chromeManifest)).toBe(false);
    const details = runCli(['--dry-run', '--verbose'], makeEnv(home, { HERESTT_APPLICATIONS: apps }));
    expect(details.code).toBe(0);
    expect(details.stdout).toContain(chromeManifest);
    expect(details.stdout).not.toContain(arcManifest);
    expect(existsSync(chromeManifest)).toBe(false);
  });

  it('R5 fixed Node path wins over versioned PATH Node and warns once', () => {
    const home = createHome();
    const fixedNode = join(base, `fixed-${Math.random().toString(36).slice(2)}`, 'bin', 'node');
    const versionedNode = join(base, `versions-${Math.random().toString(36).slice(2)}`, 'versions', 'node', 'v22.0.0', 'bin', 'node');
    writeScript(fixedNode, '#!/bin/sh\necho v22.14.0\n');
    writeScript(versionedNode, '#!/bin/sh\necho v22.0.0\n');
    const res = runCli(['--dry-run'], makeEnv(home, {
      HERESTT_FIXED_NODES: fixedNode,
      PATH: `${join(versionedNode, '..')}:/usr/bin:/bin:/usr/sbin:/sbin`,
    }));
    expect(res.code).toBe(0);
    expect(res.stdout.split('\n').filter(line => line.startsWith('node: '))).toEqual([`node: ${fixedNode}`]);
    expect(res.stdout).not.toContain(`node: ${versionedNode}`);
    expect(res.stdout.split('Node z PATH zawiera numer wersji.').length - 1).toBe(1);
    expect(lastLine(res.stdout)).toBe(PREVIEW_FOOTER);
    expect(listFiles(home)).toEqual([]);
  });

  it('R6 failed xcode-select exits before invoking git', () => {
    const home = createHome();
    const marker = join(base, `git-${Math.random().toString(36).slice(2)}`);
    const bin = join(base, `gitbin-${Math.random().toString(36).slice(2)}`);
    const git = join(bin, 'git');
    const xcode = join(base, `xcode-${Math.random().toString(36).slice(2)}`);
    writeScript(git, `#!/bin/sh\nprintf x >> ${JSON.stringify(marker)}\n`);
    writeScript(xcode, '#!/bin/sh\nexit 1\n');
    execFileSync(git);
    expect(readFileSync(marker, 'utf8').length).toBeGreaterThan(0);
    rmSync(marker);
    const res = runCli(['--dry-run'], makeEnv(home, {
      HERESTT_XCODE_SELECT: xcode,
      PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
    }));
    expect(res.code).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(res.stdout).not.toContain(PREVIEW_FOOTER);
    expect(res.stdout).not.toContain('chrome-extension://');
    expect(res.stdout).toContain('xcode-select -p');
    expect(listFiles(home)).toEqual([]);
  });

  it('--yes without lists fails before preview, and with lists + --dry-run writes nothing', () => {
    const home = createHome();
    const apps = join(base, `apps-yes-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(apps, 'Google Chrome.app'), { recursive: true });
    mkdirSync(join(apps, 'Arc.app'), { recursive: true });
    const bare = runCli(['--yes'], makeEnv(home, { HERESTT_APPLICATIONS: apps }));
    expect(bare.code).not.toBe(0);
    expect(bare.stdout).not.toContain(PREVIEW_FOOTER);
    const arcOnly = join(base, `apps-arc-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(arcOnly, 'Arc.app'), { recursive: true });
    const missing = runCli(['--yes', '--browsers', 'chrome', '--agents', 'none'], makeEnv(home, { HERESTT_APPLICATIONS: arcOnly }));
    expect(missing.code).not.toBe(0);
    expect(missing.stdout).toContain('Nie znaleziono przeglądarki Chrome.');
    expect(missing.stdout).not.toContain(PREVIEW_FOOTER);
    const profile = join(home, 'profile');
    mkdirSync(profile);
    const before = listFiles(home);
    const preview = runCli(
      ['--yes', '--dry-run', '--browsers', 'chrome,arc', '--agents', 'none', '--profile', profile],
      makeEnv(home, { HERESTT_APPLICATIONS: apps }),
    );
    expect(preview.code).toBe(0);
    expect(lastLine(preview.stdout)).toBe(PREVIEW_FOOTER);
    expect(preview.stdout).toContain(`Pliki programu: ${join(profile, 'herestt')} (4 pliki)`);
    expect(preview.stdout).not.toContain(join(profile, 'herestt/host.mjs'));
    const details = runCli(
      ['--yes', '--dry-run', '--verbose', '--browsers', 'chrome,arc', '--agents', 'none', '--profile', profile],
      makeEnv(home, { HERESTT_APPLICATIONS: apps }),
    );
    expect(details.code).toBe(0);
    expect(details.stdout).toContain(join(profile, 'NativeMessagingHosts/com.herestt.host.json'));
    expect(details.stdout).toContain(join(profile, 'browsers/arc/NativeMessagingHosts/com.herestt.host.json'));
    expect(details.stdout).toContain(join(profile, 'herestt/host.mjs'));
    expect(preview.stdout).not.toContain('~/.config/herestt');
    expect(preview.stdout).not.toContain('claude mcp add');
    expect(origins(preview.stdout)).toEqual([`chrome-extension://${DEV_ID}/`]);
    expect(listFiles(home)).toEqual(before);
  });

  it('undo without a journal on an empty HOME and an unknown flag create no files', () => {
    const home = createHome();
    const undo = runCli(['undo', '--all'], makeEnv(home));
    expect(undo.code).toBe(0);
    const unknown = runCli(['--does-not-exist'], makeEnv(home));
    expect(unknown.code).toBe(2);
    expect(unknown.stdout).not.toContain(PREVIEW_FOOTER);
    expect(listFiles(home)).toEqual([]);
  });
});
