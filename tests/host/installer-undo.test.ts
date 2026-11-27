import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { buildDistForTests, tempDir } from './helpers';
import { createHarness, omitKeys, runInstaller, snapshotDir, snapshotHarness, type TestHarness } from './installer-helpers';

vi.setConfig({ testTimeout: 60_000 });

const base = tempDir('herestt-installer-undo-');
const MANIFEST = 'NativeMessagingHosts/com.herestt.host.json';
const DATA_FILES = ['herestt/mapowania.json', 'herestt/host.log', 'herestt/instalacja.json'];

interface JournalData {
  stan: string;
  kroki: Array<{ rodzaj: string; cel: string; ok: boolean }>;
}

const readJournal = (profile: string): JournalData =>
  JSON.parse(readFileSync(join(profile, 'herestt/instalacja.json'), 'utf8')) as JournalData;

/** Pre-install state: foreign manifest, project with `.herestt/`, and foreign MCP entry in stub store. */
function prepareHarness(): TestHarness {
  const h = createHarness(base);
  mkdirSync(join(h.profile, 'NativeMessagingHosts'), { recursive: true });
  writeFileSync(join(h.profile, 'NativeMessagingHosts/foreign.json'), '{"foreign":true}\n');
  mkdirSync(join(h.home, 'project/.herestt'), { recursive: true });
  writeFileSync(join(h.home, 'project/.herestt/notes.md'), 'note\n');
  writeFileSync(join(h.store, 'claude.foreign'), 'foreign entry\n');
  return h;
}

function install(h: TestHarness, browsers = 'chrome,arc', agents = 'claude'): void {
  const res = runInstaller(['--yes', '--browsers', browsers, '--agents', agents, '--profile', h.profile], h.env());
  expect(res.code, res.stdout + res.stderr).toBe(0);
}

beforeAll(() => buildDistForTests(), 120_000);

describe('installer, phase 2: undo', () => {
  it('R11 undo keeps mappings, log, and journal (state cofniecie); everything else reverts byte-for-byte', () => {
    const h = prepareHarness();
    const before = snapshotHarness(h);
    const entriesBefore = snapshotDir(h.store);
    install(h);
    writeFileSync(join(h.profile, 'herestt/mapowania.json'), '{"wersja":1,"mapowania":{}}\n');
    writeFileSync(join(h.profile, 'herestt/host.log'), 'log\n');
    expect(runInstaller(['undo', '--profile', h.profile], h.env()).code).toBe(0);
    const after = snapshotHarness(h);
    expect(omitKeys(after, ...DATA_FILES.map(d => `profile/${d}`))).toEqual(before);
    expect(after['profile/herestt/mapowania.json']).toBe('{"wersja":1,"mapowania":{}}\n');
    expect(after['profile/herestt/host.log']).toBe('log\n');
    expect(readJournal(h.profile).stan).toBe('cofniecie');
    expect(readJournal(h.profile).kroki).toEqual([]);
    // herestt entry removed from stub store, foreign entry preserved, project untouched
    expect(snapshotDir(h.store)).toEqual(entriesBefore);
    expect(readFileSync(join(h.home, 'project/.herestt/notes.md'), 'utf8')).toBe('note\n');
    expect(readFileSync(join(h.profile, 'NativeMessagingHosts/foreign.json'), 'utf8')).toBe('{"foreign":true}\n');
    expect(readFileSync(h.log, 'utf8')).toContain('claude mcp remove herestt --scope user');
  });

  it('R12 undo --all also removes mappings, log, and journal: restores pre-install state completely', () => {
    const h = prepareHarness();
    const before = snapshotHarness(h);
    install(h);
    writeFileSync(join(h.profile, 'herestt/mapowania.json'), '{}\n');
    writeFileSync(join(h.profile, 'herestt/host.log'), 'log\n');
    writeFileSync(join(h.profile, 'herestt/host.log.1'), 'log1\n');
    const res = runInstaller(['undo', '--all', '--profile', h.profile], h.env());
    expect(res.code, res.stdout).toBe(0);
    expect(snapshotHarness(h)).toEqual(before);
    expect(existsSync(join(h.profile, 'herestt'))).toBe(false);
  });

  it('R13 missing journal: reverts only Chrome and program files, keeping mappings and log', () => {
    const h = prepareHarness();
    install(h);
    rmSync(join(h.profile, 'herestt/instalacja.json'));
    writeFileSync(join(h.profile, 'herestt/mapowania.json'), '{}\n');
    writeFileSync(join(h.profile, 'herestt/host.log'), 'log\n');
    const res = runInstaller(['undo', '--profile', h.profile], h.env());
    expect(res.code, res.stdout).toBe(0);
    expect(existsSync(join(h.profile, MANIFEST))).toBe(false);
    for (const file of ['host.mjs', 'mcp.mjs', 'uruchom-host.sh', 'config.json']) {
      expect(existsSync(join(h.profile, 'herestt', file))).toBe(false);
    }
    // Arc is not in the pre-journal basic set, so it stays; foreign manifest stays too.
    expect(existsSync(join(h.profile, 'browsers/arc', MANIFEST))).toBe(true);
    expect(existsSync(join(h.profile, 'NativeMessagingHosts/foreign.json'))).toBe(true);
    expect(readFileSync(join(h.profile, 'herestt/mapowania.json'), 'utf8')).toBe('{}\n');
    expect(readFileSync(join(h.profile, 'herestt/host.log'), 'utf8')).toBe('log\n');
    const log = readFileSync(h.log, 'utf8');
    expect(log).toContain('claude mcp remove herestt --scope user');
    expect(log).toContain('codex mcp remove herestt\n');
  });

  it('R13/R17 missing journal also cleans up legacy tryb-uwag traces after copying mappings', () => {
    const h = createHarness(base);
    mkdirSync(join(h.profile, 'tryb-uwag'), { recursive: true });
    writeFileSync(join(h.profile, 'tryb-uwag/mapowania.json'), 'old\n');
    mkdirSync(join(h.profile, 'NativeMessagingHosts'), { recursive: true });
    writeFileSync(join(h.profile, 'NativeMessagingHosts/pl.tryb_uwag.host.json'), '{}');
    writeFileSync(join(h.store, 'claude.tryb-uwag'), 'old');
    writeFileSync(join(h.home, '.claude.json'), JSON.stringify({ mcpServers: { 'tryb-uwag': { command: 'node' } } }));
    const res = runInstaller(['undo', '--profile', h.profile], h.env());
    expect(res.code, res.stdout).toBe(0);
    expect(existsSync(join(h.profile, 'tryb-uwag'))).toBe(false);
    expect(existsSync(join(h.profile, 'NativeMessagingHosts/pl.tryb_uwag.host.json'))).toBe(false);
    expect(existsSync(join(h.store, 'claude.tryb-uwag'))).toBe(false);
    expect(readFileSync(join(h.profile, 'herestt/mapowania.json'), 'utf8')).toBe('old\n');
  });

  it('file modified after install is left alone: undo explains what to do, exits non-zero, removes the rest', () => {
    const h = prepareHarness();
    install(h);
    const arc = join(h.profile, 'browsers/arc', MANIFEST);
    writeFileSync(arc, '{"edited":true}\n');
    const res = runInstaller(['undo', '--profile', h.profile], h.env());
    expect(res.code).not.toBe(0);
    expect(res.stdout).toContain(arc);
    expect(res.stdout).toContain('zmieniono po zapisie');
    expect(res.stdout).toContain('usuń go ręcznie');
    expect(readFileSync(arc, 'utf8')).toBe('{"edited":true}\n');
    expect(existsSync(join(h.profile, MANIFEST))).toBe(false);
    expect(existsSync(join(h.profile, 'herestt/host.mjs'))).toBe(false);
    expect(readJournal(h.profile).kroki.map(step => step.cel)).toEqual([arc]);
    // After manual removal, a second undo succeeds cleanly.
    rmSync(arc);
    expect(runInstaller(['undo', '--profile', h.profile], h.env()).code).toBe(0);
  });

  it('corrupt journal: does not crash, reverts basic set and warns about journal; --all deletes it', () => {
    const h = prepareHarness();
    install(h, 'chrome', 'none');
    writeFileSync(join(h.profile, 'herestt/instalacja.json'), '{ not valid json');
    const res = runInstaller(['undo', '--profile', h.profile], h.env());
    expect(res.code, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toContain('Dziennik instalacja.json jest uszkodzony');
    expect(res.stderr).not.toContain('at ');
    expect(existsSync(join(h.profile, MANIFEST))).toBe(false);
    expect(readFileSync(join(h.profile, 'herestt/instalacja.json'), 'utf8')).toBe('{ not valid json');
    expect(runInstaller(['undo', '--all', '--profile', h.profile], h.env()).code).toBe(0);
    expect(existsSync(join(h.profile, 'herestt'))).toBe(false);
  });

  it('corrupt journal does not block a fresh install', () => {
    const h = createHarness(base);
    mkdirSync(join(h.profile, 'herestt'), { recursive: true });
    writeFileSync(join(h.profile, 'herestt/instalacja.json'), 'garbage');
    const res = runInstaller(['--yes', '--browsers', 'chrome', '--agents', 'none', '--profile', h.profile], h.env());
    expect(res.code, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toContain('jest uszkodzony');
    expect(readJournal(h.profile).stan).toBe('zapis');
  });

  it('symlink along target path: refuses, exits non-zero, deletes nothing', () => {
    const h = prepareHarness();
    install(h);
    const arcDir = join(h.profile, 'browsers/arc/NativeMessagingHosts');
    const logBefore = readFileSync(h.log, 'utf8');
    const victim = join(h.home, 'victim');
    mkdirSync(victim);
    writeFileSync(join(victim, 'com.herestt.host.json'), 'foreign');
    rmSync(arcDir, { recursive: true });
    symlinkSync(victim, arcDir);
    const res = runInstaller(['undo', '--profile', h.profile], h.env());
    expect(res.code).not.toBe(0);
    expect(res.stdout).toContain('symlinkiem');
    expect(readFileSync(join(victim, 'com.herestt.host.json'), 'utf8')).toBe('foreign');
    expect(existsSync(join(h.profile, MANIFEST))).toBe(true);
    expect(existsSync(join(h.profile, 'herestt/host.mjs'))).toBe(true);
    expect(readFileSync(h.log, 'utf8')).toBe(logBefore);

    // Symlink in place of the program directory.
    const h2 = prepareHarness();
    install(h2, 'chrome', 'none');
    const target = join(h2.home, 'moved');
    mkdirSync(join(h2.profile, 'herestt'), { recursive: true });
    rmSync(join(h2.profile, 'herestt'), { recursive: true });
    mkdirSync(target);
    writeFileSync(join(target, 'config.json'), 'foreign');
    symlinkSync(target, join(h2.profile, 'herestt'));
    const res2 = runInstaller(['undo', '--profile', h2.profile], h2.env());
    expect(res2.code).not.toBe(0);
    expect(readFileSync(join(target, 'config.json'), 'utf8')).toBe('foreign');
  });

  it('journal entry outside allowed locations is skipped and the file stays untouched', () => {
    const h = prepareHarness();
    install(h, 'chrome', 'none');
    const foreign = join(h.home, 'foreign-file.txt');
    writeFileSync(foreign, 'do not touch');
    const journal = readJournal(h.profile);
    journal.kroki.push({ rodzaj: 'plik', cel: foreign, ok: true });
    writeFileSync(join(h.profile, 'herestt/instalacja.json'), JSON.stringify({ ...journal, wersja: 1 }));
    const res = runInstaller(['undo', '--profile', h.profile], h.env());
    expect(res.code, res.stdout).toBe(0);
    expect(readFileSync(foreign, 'utf8')).toBe('do not touch');
  });

  it('missing agent CLI during undo: prints manual removal command, exits non-zero, removes the rest', () => {
    const h = prepareHarness();
    install(h, 'chrome', 'claude');
    rmSync(join(h.bin, 'claude'));
    const res = runInstaller(['undo', '--profile', h.profile], h.env());
    expect(res.code).not.toBe(0);
    expect(res.stdout).toContain('claude mcp remove herestt --scope user');
    expect(existsSync(join(h.profile, MANIFEST))).toBe(false);
    chmodSync(h.profile, 0o755);
  });

  it('undo --dry-run removes nothing', () => {
    const h = prepareHarness();
    install(h);
    const before = snapshotHarness(h);
    const entries = snapshotDir(h.store);
    const res = runInstaller(['undo', '--dry-run', '--profile', h.profile], h.env());
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(join(h.profile, MANIFEST));
    expect(snapshotHarness(h)).toEqual(before);
    expect(snapshotDir(h.store)).toEqual(entries);
  });
});

describe('installer, phase 3: re-run', () => {
  it('R14 second preview with chrome in journal shows adding arc and writes nothing', () => {
    const h = prepareHarness();
    install(h, 'chrome', 'none');
    const before = snapshotHarness(h);
    const res = runInstaller(['--dry-run', '--yes', '--browsers', 'chrome,arc', '--agents', 'none', '--profile', h.profile], h.env());
    expect(res.code, res.stdout).toBe(0);
    expect(res.stdout).toContain('Poprzedni zapis: przeglądarki chrome; agenci —');
    expect(res.stdout).toContain('+ Arc');
    expect(res.stdout).not.toContain('- Chrome');
    expect(snapshotHarness(h)).toEqual(before);
  });

  it('default selection comes from journal; write updates it in place and removes deselected targets', () => {
    const h = prepareHarness();
    install(h, 'chrome', 'claude');
    // Without --agents: claude carries over from the previous selection.
    const res = runInstaller(['--yes', '--browsers', 'chrome,arc', '--profile', h.profile], h.env());
    expect(res.code, res.stdout + res.stderr).toBe(0);
    const journal = readJournal(h.profile) as JournalData & { wybor: { przegladarki: string[]; agenci: string[] } };
    expect(journal.wybor).toEqual({ przegladarki: ['chrome', 'arc'], agenci: ['claude'] });
    expect(journal.kroki.filter(step => step.rodzaj === 'manifest')).toHaveLength(2);
    expect(journal.kroki.filter(step => step.rodzaj === 'mcp')).toHaveLength(1);
    // Deselect arc and claude: both manifest and MCP entry are removed.
    const removed = runInstaller(['--yes', '--browsers', 'chrome', '--agents', 'none', '--profile', h.profile], h.env());
    expect(removed.code, removed.stdout).toBe(0);
    expect(existsSync(join(h.profile, 'browsers/arc', MANIFEST))).toBe(false);
    expect(existsSync(join(h.store, 'claude.herestt'))).toBe(false);
    expect(existsSync(join(h.store, 'claude.foreign'))).toBe(true);
    expect(readJournal(h.profile).kroki.filter(step => step.rodzaj === 'manifest' || step.rodzaj === 'mcp')).toHaveLength(1);
  });

  it('preview shows removals; after undo or without journal defaults fall back to phase 1', () => {
    const h = prepareHarness();
    install(h, 'chrome,arc', 'claude');
    const preview = runInstaller(['--dry-run', '--yes', '--browsers', 'chrome', '--agents', 'none', '--profile', h.profile], h.env());
    expect(preview.stdout).toContain('- Arc');
    expect(preview.stdout).toContain('- Claude Code');
    expect(runInstaller(['undo', '--profile', h.profile], h.env()).code).toBe(0);
    const afterUndo = runInstaller(['--dry-run', '--yes', '--browsers', 'chrome', '--profile', h.profile], h.env());
    expect(afterUndo.stdout).not.toContain('Poprzedni zapis');
    expect(afterUndo.stdout).toContain('Agenci:');
  });
});

/** Lists files and directories (with trailing `/`), since `snapshotDir` skips empty folders and T323 checks them. */
function listTree(root: string): string[] {
  const result: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const nextRel = rel === '' ? entry : `${rel}/${entry}`;
      const stat = lstatSync(full);
      if (stat.isDirectory()) {
        result.push(`${nextRel}/`);
        walk(full, nextRel);
      } else {
        result.push(stat.isSymbolicLink() ? `${nextRel} -> ${readlinkSync(full)}` : nextRel);
      }
    }
  };
  walk(root, '');
  return result.sort();
}

const CHROME_DATA = 'Library/Application Support/Google/Chrome';
const readHomeJournal = (home: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(home, '.config/herestt/instalacja.json'), 'utf8')) as Record<string, unknown>;

describe('T323: undo --all leaves the machine as before install, including removing empty directories', () => {
  /** Without --profile, matching `npx heresthething`: HOME without ~/.config or Chrome folder. */
  function installInHome(h: TestHarness): void {
    const res = runInstaller(['--yes', '--browsers', 'chrome', '--agents', 'none'], h.env());
    expect(res.code, res.stdout + res.stderr).toBe(0);
  }

  it('empty HOME: after undo --all neither ~/.config nor NativeMessagingHosts remains', () => {
    const h = createHarness(base, []);
    expect(listTree(h.home)).toEqual([]);
    installInHome(h);
    expect(existsSync(join(h.home, CHROME_DATA, MANIFEST))).toBe(true);
    expect(readHomeJournal(h.home).katalogi).toEqual(
      expect.arrayContaining([join(h.home, '.config'), join(h.home, CHROME_DATA, 'NativeMessagingHosts'), join(h.home, 'Library')]),
    );
    const res = runInstaller(['undo', '--all'], h.env());
    expect(res.code, res.stdout).toBe(0);
    expect(listTree(h.home)).toEqual([]);
  });

  it('directories that existed before install remain, even when empty', () => {
    const h = createHarness(base, []);
    mkdirSync(join(h.home, '.config'));
    mkdirSync(join(h.home, CHROME_DATA, 'NativeMessagingHosts'), { recursive: true });
    const before = listTree(h.home);
    installInHome(h);
    expect(readHomeJournal(h.home).katalogi).toEqual([]);
    expect(runInstaller(['undo', '--all'], h.env()).code).toBe(0);
    expect(listTree(h.home)).toEqual(before);
  });

  it('directory containing a foreign file stays; the rest is removed with exit 0', () => {
    const h = createHarness(base, []);
    installInHome(h);
    mkdirSync(join(h.home, '.config/other'));
    writeFileSync(join(h.home, '.config/other/settings'), 'x\n');
    const res = runInstaller(['undo', '--all'], h.env());
    expect(res.code, res.stdout).toBe(0);
    expect(listTree(h.home)).toEqual(['.config/', '.config/other/', '.config/other/settings']);
  });

  it('second install preserves directories recorded by the first; undo then undo --all cleans completely', () => {
    const h = createHarness(base, []);
    installInHome(h);
    installInHome(h);
    expect(runInstaller(['undo'], h.env()).code).toBe(0);
    expect(readHomeJournal(h.home).katalogi).toEqual(expect.arrayContaining([join(h.home, '.config')]));
    expect(runInstaller(['undo', '--all'], h.env()).code).toBe(0);
    expect(listTree(h.home)).toEqual([]);
  });

  it('undo --all --dry-run lists directories and removes nothing', () => {
    const h = createHarness(base, []);
    installInHome(h);
    const before = listTree(h.home);
    const res = runInstaller(['undo', '--all', '--dry-run'], h.env());
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(`${join(h.home, '.config')} (katalog, jeśli pusty)`);
    expect(listTree(h.home)).toEqual(before);
  });

  it('safety: tampered journal cannot remove HOME, directories outside allowed roots, or paths with ..', () => {
    const h = createHarness(base, []);
    const foreign = join(h.home, '..', 'foreign-empty');
    mkdirSync(foreign);
    mkdirSync(join(h.home, 'Documents'));
    installInHome(h);
    const journal = readHomeJournal(h.home);
    journal.katalogi = [
      ...(journal.katalogi as string[]),
      h.home,
      join(h.home, '..'),
      foreign,
      join(h.home, 'Documents'),
      `${h.home}/.config/../Documents`,
      '/',
    ];
    writeFileSync(join(h.home, '.config/herestt/instalacja.json'), JSON.stringify(journal));
    expect(runInstaller(['undo', '--all'], h.env()).code).toBe(0);
    expect(existsSync(foreign)).toBe(true);
    expect(listTree(h.home)).toEqual(['Documents/']);
  });

  it('safety: symlink replacing a recorded directory stays along with its target', () => {
    const h = createHarness(base, []);
    installInHome(h);
    expect(runInstaller(['undo'], h.env()).code).toBe(0);
    const target = join(h.home, '..', 'symlink-target');
    mkdirSync(target);
    rmdirSync(join(h.home, CHROME_DATA, 'NativeMessagingHosts'));
    symlinkSync(target, join(h.home, CHROME_DATA, 'NativeMessagingHosts'));
    expect(runInstaller(['undo', '--all'], h.env()).code).toBe(0);
    expect(lstatSync(join(h.home, CHROME_DATA, 'NativeMessagingHosts')).isSymbolicLink()).toBe(true);
    expect(existsSync(target)).toBe(true);
    expect(existsSync(join(h.home, '.config'))).toBe(false);
  });

  it('malformed katalogi array: treated as damaged journal, reverts basic set, ~/.config stays', () => {
    const h = createHarness(base, []);
    installInHome(h);
    const journal = readHomeJournal(h.home);
    journal.katalogi = [1];
    writeFileSync(join(h.home, '.config/herestt/instalacja.json'), JSON.stringify(journal));
    const res = runInstaller(['undo', '--all'], h.env());
    expect(res.stdout).toContain('uszkodzony');
    expect(existsSync(join(h.home, '.config'))).toBe(true);
    expect(existsSync(join(h.home, CHROME_DATA, MANIFEST))).toBe(false);
  });
});
