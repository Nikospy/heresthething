import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { AGENT_PROMPT } from '../../src/shared/agent-prompt';
import { buildDistForTests, tempDir } from './helpers';
import { createHarness, omitKeys, ROOT, runInstaller, snapshotDir } from './installer-helpers';

vi.setConfig({ testTimeout: 60_000 });

const base = tempDir('herestt-installer-write-');
const DEV_ID = readFileSync(join(ROOT, 'src/shared/extension-id.txt'), 'utf8').trim();
const VERSION = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string }).version;
const MANIFEST = 'NativeMessagingHosts/com.herestt.host.json';

interface JournalData {
  idWtyczki: string;
  stan: string;
  wybor: { przegladarki: string[]; agenci: string[] };
  kroki: Array<{ rodzaj: string; cel: string; ok: boolean; sha?: string }>;
}

const readJournal = (profile: string): JournalData =>
  JSON.parse(readFileSync(join(profile, 'herestt/instalacja.json'), 'utf8')) as JournalData;

beforeAll(() => buildDistForTests(), 120_000);

describe('installer, phase 2: write', () => {
  it('T324: in English prints the same prompt as the extension panel; manifest has no legacy name', () => {
    const h = createHarness(base);
    const res = runInstaller(['--yes', '--browsers', 'chrome', '--agents', 'claude', '--profile', h.profile], h.env({ LANG: 'en_US.UTF-8' }));
    expect(res.code, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toContain('Connected.');
    expect(res.stdout).toContain('Paste the following to the agent in the project folder:');
    expect(res.stdout).toContain(AGENT_PROMPT.en);
    expect(res.stdout).not.toContain(AGENT_PROMPT.pl);
    expect(res.stdout).not.toContain('Start your agent in the project folder');
    const manifest = readFileSync(join(h.profile, MANIFEST), 'utf8');
    expect(manifest).not.toMatch(/Tryb uwag|tryb_uwag/i);
  });

  it('R7 --yes writes Chrome and Arc manifests, one claude call, zero codex, single origin', () => {
    const h = createHarness(base);
    const res = runInstaller(['--yes', '--browsers', 'chrome,arc', '--agents', 'claude', '--profile', h.profile], h.env());
    expect(res.code, res.stdout + res.stderr).toBe(0);
    const chrome = JSON.parse(readFileSync(join(h.profile, MANIFEST), 'utf8')) as { name: string; description: string; allowed_origins: string[]; path: string };
    const arc = JSON.parse(readFileSync(join(h.profile, 'browsers/arc', MANIFEST), 'utf8')) as typeof chrome;
    for (const manifest of [chrome, arc]) {
      expect(manifest.name).toBe('com.herestt.host');
      expect(manifest.description).toBe("Here's the Thing native messaging host");
      expect(manifest.allowed_origins).toEqual([`chrome-extension://${DEV_ID}/`]);
      expect(manifest.path).toBe(join(h.profile, 'herestt/uruchom-host.sh'));
    }
    const config = JSON.parse(readFileSync(join(h.profile, 'herestt/config.json'), 'utf8')) as { idWtyczki: string; binarki: Record<string, string> };
    expect(config.idWtyczki).toBe(DEV_ID);
    expect(Object.keys(config.binarki).sort()).toEqual(['git', 'lsof']);
    const log = readFileSync(h.log, 'utf8').trim().split('\n');
    expect(log.filter(line => line.startsWith('codex') && !line.includes('tryb-uwag'))).toEqual([]);
    expect(log.filter(line => line.startsWith('claude mcp add --scope user herestt -- '))).toHaveLength(1);
    expect(log.filter(line => line.includes('mcp remove tryb-uwag'))).toEqual([]);
    expect(existsSync(join(h.store, 'claude.herestt'))).toBe(true);
    expect(res.stdout).toContain(`Cofnięcie: npx heresthething@${VERSION} undo`);
    expect(res.stdout).toContain(AGENT_PROMPT.pl);
    expect(res.stdout).toContain('Wklej poniższe agentowi w folderze projektu:');
    expect(res.stdout).not.toContain('Zdejmuję ślady starej nazwy tryb-uwag:');
    expect(res.stdout).not.toContain(AGENT_PROMPT.en);
    const journal = readJournal(h.profile);
    expect(journal.stan).toBe('zapis');
    expect(journal.idWtyczki).toBe(DEV_ID);
    expect(journal.wybor).toEqual({ przegladarki: ['chrome', 'arc'], agenci: ['claude'] });
    expect(journal.kroki.filter(step => step.rodzaj === 'manifest' && step.ok)).toHaveLength(2);
    expect(journal.kroki.filter(step => step.rodzaj === 'mcp').map(step => step.cel)).toEqual(['claude']);
  });

  it('--agents none skips MCP add calls and only removes legacy entries', () => {
    const h = createHarness(base);
    expect(runInstaller(['--yes', '--browsers', 'chrome', '--agents', 'none', '--profile', h.profile], h.env()).code).toBe(0);
    const log = readFileSync(h.log, 'utf8');
    expect(log).not.toContain('mcp add');
    expect(log).not.toContain('remove herestt');
  });

  it('R10 smoke check under launchd PATH gets a ping and is recorded in the journal', () => {
    const h = createHarness(base);
    const res = runInstaller(['--yes', '--browsers', 'chrome', '--agents', 'none', '--profile', h.profile], h.env());
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('smoke check: ping OK');
    expect(res.stdout).toContain('launchd PATH');
    expect(readJournal(h.profile).kroki.find(step => step.rodzaj === 'dym')?.ok).toBe(true);
  });

  it('writes only after confirmation: Enter writes, n and EOF do not', () => {
    const cancel = createHarness(base, ['claude'], ['Google Chrome.app']);
    const declined = runInstaller(['--profile', cancel.profile], cancel.env({ HERESTT_TTY: '1' }), '\n\nn\n');
    expect(declined.code).toBe(0);
    expect(declined.stdout).toContain('Zapisać te zmiany? [Enter = zapisz, n = anuluj]');
    expect(snapshotDir(cancel.profile)).toEqual({});
    expect(readFileSync(cancel.log, 'utf8')).toBe('');

    const eof = createHarness(base, ['claude'], ['Google Chrome.app']);
    const noAnswer = runInstaller(['--profile', eof.profile], eof.env({ HERESTT_TTY: '1' }), '\n\n');
    expect(noAnswer.code).toBe(0);
    expect(noAnswer.stdout).toContain('Brak odpowiedzi. Nic nie zapisano.');
    expect(snapshotDir(eof.profile)).toEqual({});

    const invalid = createHarness(base, ['claude'], ['Google Chrome.app']);
    const garbage = runInstaller(['--profile', invalid.profile], invalid.env({ HERESTT_TTY: '1' }), '\n\ntak\n');
    expect(garbage.code).not.toBe(0);
    expect(snapshotDir(invalid.profile)).toEqual({});

    const confirm = createHarness(base, ['claude'], ['Google Chrome.app']);
    const written = runInstaller(['--profile', confirm.profile], confirm.env({ HERESTT_TTY: '1' }), '\n\n\n');
    expect(written.code, written.stdout).toBe(0);
    expect(written.stdout).toContain('Nic nie zostanie zapisane, dopóki nie potwierdzisz');
    expect(existsSync(join(confirm.profile, MANIFEST))).toBe(true);
  });

  it('R8 symlinked target folder: non-zero exit, target untouched, no files written', () => {
    const h = createHarness(base);
    const victim = join(h.home, 'victim');
    mkdirSync(victim);
    symlinkSync(victim, join(h.profile, 'herestt'));
    const res = runInstaller(['--yes', '--browsers', 'chrome,arc', '--agents', 'claude', '--profile', h.profile], h.env());
    expect(res.code).not.toBe(0);
    expect(res.stdout).toContain('symlinkiem');
    expect(snapshotDir(victim)).toEqual({});
    expect(snapshotDir(h.profile)).toEqual({ herestt: `-> ${victim}` });
    expect(readFileSync(h.log, 'utf8')).toBe('');
  });

  it('R8 symlinked manifest folder for second browser: refuses before writing anything', () => {
    const h = createHarness(base);
    const victim = join(h.home, 'victim-manifests');
    mkdirSync(victim);
    mkdirSync(join(h.profile, 'browsers/arc'), { recursive: true });
    symlinkSync(victim, join(h.profile, 'browsers/arc/NativeMessagingHosts'));
    const res = runInstaller(['--yes', '--browsers', 'chrome,arc', '--agents', 'none', '--profile', h.profile], h.env());
    expect(res.code).not.toBe(0);
    expect(snapshotDir(victim)).toEqual({});
    expect(existsSync(join(h.profile, 'herestt'))).toBe(false);
    expect(existsSync(join(h.profile, MANIFEST))).toBe(false);
  });

  it('R9 failure on second manifest: partial summary, journal records one ok manifest, undo removes only that', () => {
    const h = createHarness(base);
    const arcDir = join(h.profile, 'browsers/arc/NativeMessagingHosts');
    mkdirSync(arcDir, { recursive: true });
    chmodSync(arcDir, 0o555);
    try {
      const res = runInstaller(['--yes', '--browsers', 'chrome,arc', '--agents', 'claude', '--profile', h.profile], h.env());
      expect(res.code).not.toBe(0);
      expect(res.stdout).toContain('Zapisano 1 z 3 zmian. undo cofnie je wszystkie');
      const journal = readJournal(h.profile);
      expect(journal.stan).toBe('czesciowy');
      expect(journal.kroki.filter(step => step.rodzaj === 'manifest' && step.ok)).toHaveLength(1);
      expect(journal.kroki.filter(step => step.rodzaj === 'manifest' && !step.ok)).toHaveLength(1);
      expect(readFileSync(h.log, 'utf8')).not.toContain('mcp add'); // stops immediately after failure
      expect(existsSync(join(h.profile, MANIFEST))).toBe(true);

      const undoRes = runInstaller(['undo', '--profile', h.profile], h.env());
      expect(undoRes.code, undoRes.stdout).toBe(0);
      expect(existsSync(join(h.profile, MANIFEST))).toBe(false);
      expect(existsSync(join(h.profile, 'herestt/host.mjs'))).toBe(false);
      expect(readJournal(h.profile).stan).toBe('cofniecie');
    } finally {
      chmodSync(arcDir, 0o755);
    }
  });

  it('failed mcp add after manifests: partial summary with counter, non-zero exit, journal records manifest', () => {
    const h = createHarness(base);
    const res = runInstaller(['--yes', '--browsers', 'chrome', '--agents', 'claude', '--profile', h.profile], h.env({ STUB_FAIL_ADD: '1' }));
    expect(res.code).not.toBe(0);
    expect(res.stdout).toContain('Zapisano 1 z 2 zmian. undo cofnie je wszystkie');
    const journal = readJournal(h.profile);
    expect(journal.stan).toBe('czesciowy');
    expect(journal.kroki.find(step => step.rodzaj === 'mcp')?.ok).toBe(false);
  });

  it('invalid store ID file: writes nothing even with --yes', () => {
    const h = createHarness(base);
    const file = join(h.home, 'store.txt');
    writeFileSync(file, 'ZZZ\n');
    const res = runInstaller(['--yes', '--browsers', 'chrome', '--agents', 'none', '--profile', h.profile], h.env({ HERESTT_STORE_ID_FILE: file }));
    expect(res.code).not.toBe(0);
    expect(snapshotDir(h.profile)).toEqual({});
  });

  it('R17 write cleans up legacy tryb-uwag traces: MCP entries for both agents, manifests in five browsers, config folder after migrating mappings', () => {
    const h = createHarness(base);
    const appSupport = join(h.home, 'Library/Application Support');
    const browserDirs = ['Google/Chrome', 'Microsoft Edge', 'BraveSoftware/Brave-Browser', 'Arc/User Data', 'Vivaldi'];
    const unrelated = join(h.home, 'other-manifest.json');
    writeFileSync(unrelated, 'other');
    for (const dir of browserDirs) {
      mkdirSync(join(appSupport, dir, 'NativeMessagingHosts'), { recursive: true });
      writeFileSync(join(appSupport, dir, 'NativeMessagingHosts/pl.tryb_uwag.host.json'), '{}');
    }
    const brave = join(appSupport, 'BraveSoftware/Brave-Browser/NativeMessagingHosts/pl.tryb_uwag.host.json');
    writeFileSync(brave, '{}');
    // Legacy MCP server entries in agent stubs.
    writeFileSync(join(h.store, 'claude.tryb-uwag'), 'old');
    writeFileSync(join(h.store, 'codex.tryb-uwag'), 'old');
    // Detectable traces in the agents' configs (the installer reads them here).
    writeFileSync(join(h.home, '.claude.json'), JSON.stringify({ mcpServers: { 'tryb-uwag': { command: 'node' } } }));
    mkdirSync(join(h.home, '.codex'), { recursive: true });
    writeFileSync(join(h.home, '.codex', 'config.toml'), '[mcp_servers.inny]\ncommand = "node"\n\n[mcp_servers.tryb-uwag]\ncommand = "node"\n');
    mkdirSync(join(h.home, '.config/tryb-uwag'), { recursive: true });
    writeFileSync(join(h.home, '.config/tryb-uwag/mapowania.json'), '{"wersja":1,"mapowania":{"a":"/b"}}\n');
    writeFileSync(join(h.home, '.config/tryb-uwag/host.log'), 'log');
    expect(brave).toContain('Brave');

    const res = runInstaller(['--yes', '--browsers', 'chrome', '--agents', 'none'], h.env());
    expect(res.code, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toContain('Zdejmuję ślady starej nazwy tryb-uwag:');
    for (const dir of browserDirs) expect(existsSync(join(appSupport, dir, 'NativeMessagingHosts/pl.tryb_uwag.host.json'))).toBe(false);
    expect(existsSync(join(h.store, 'claude.tryb-uwag'))).toBe(false);
    expect(existsSync(join(h.store, 'codex.tryb-uwag'))).toBe(false);
    const log = readFileSync(h.log, 'utf8');
    expect(log).toContain('claude mcp remove tryb-uwag --scope user');
    expect(log).toContain('codex mcp remove tryb-uwag\n');
    expect(existsSync(join(h.home, '.config/tryb-uwag'))).toBe(false);
    expect(readFileSync(join(h.home, '.config/herestt/mapowania.json'), 'utf8')).toBe('{"wersja":1,"mapowania":{"a":"/b"}}\n');
    expect(existsSync(join(appSupport, 'Google/Chrome', MANIFEST))).toBe(true);
    expect(readFileSync(unrelated, 'utf8')).toBe('other');
  });

  it('R17 symlinks in place of legacy manifest and legacy folder: removes only the links, targets stay intact', () => {
    const h = createHarness(base);
    const manifestTarget = join(h.home, 'manifest-target.json');
    const dirTarget = join(h.home, 'dir-target');
    writeFileSync(manifestTarget, 'stays');
    mkdirSync(dirTarget);
    writeFileSync(join(dirTarget, 'mapowania.json'), 'stays-too');
    mkdirSync(join(h.profile, 'NativeMessagingHosts'), { recursive: true });
    symlinkSync(manifestTarget, join(h.profile, 'NativeMessagingHosts/pl.tryb_uwag.host.json'));
    symlinkSync(dirTarget, join(h.profile, 'tryb-uwag'));
    const res = runInstaller(['--yes', '--browsers', 'chrome', '--agents', 'none', '--profile', h.profile], h.env());
    expect(res.code, res.stdout).toBe(0);
    expect(() => lstatSync(join(h.profile, 'NativeMessagingHosts/pl.tryb_uwag.host.json'))).toThrow();
    expect(() => lstatSync(join(h.profile, 'tryb-uwag'))).toThrow();
    expect(readFileSync(manifestTarget, 'utf8')).toBe('stays');
    expect(readFileSync(join(dirTarget, 'mapowania.json'), 'utf8')).toBe('stays-too');
    expect(existsSync(join(h.profile, 'herestt/mapowania.json'))).toBe(false);
  });

  it('re-running reconciles to desired state: journal updates and deselected browser is removed', () => {
    const h = createHarness(base);
    expect(runInstaller(['--yes', '--browsers', 'chrome', '--agents', 'none', '--profile', h.profile], h.env()).code).toBe(0);
    expect(runInstaller(['--yes', '--browsers', 'arc', '--agents', 'none', '--profile', h.profile], h.env()).code).toBe(0);
    expect(readJournal(h.profile).kroki.filter(step => step.rodzaj === 'manifest').map(step => step.cel)).toEqual([
      join(h.profile, 'browsers/arc', MANIFEST),
    ]);
    expect(existsSync(join(h.profile, MANIFEST))).toBe(false);
    expect(omitKeys({ a: '1' }, 'a')).toEqual({});
  });
});
