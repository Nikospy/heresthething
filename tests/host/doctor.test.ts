import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { configFile, installedHarness as createInstalledHarness, runDoctorCli } from './doctor-helpers';
import { buildDistForTests, tempDir } from './helpers';
import { createHarness, runInstaller, snapshotHarness, type TestHarness } from './installer-helpers';

vi.setConfig({ testTimeout: 60_000 });

/** S-33 phase 2 (D5-D9) and CLI options (D14): `doctor` against the built installer with temp HOME/profile and CLI stubs. */

const base = tempDir('herestt-doctor-');

beforeAll(() => buildDistForTests(), 120_000);

const installed = (): TestHarness => createInstalledHarness(base);

describe('doctor: state and healthy installation', () => {
  it('D5 not installed: nie_polaczono, exit 0, no error, zero files written', () => {
    const h = createHarness(base);
    const before = snapshotHarness(h);
    const res = runDoctorCli(h);
    expect(res.code, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toContain('nie_polaczono: Połączenie nie jest skonfigurowane. Czat działa bez niego.');
    expect(res.stdout).not.toContain('[błąd]');
    expect(res.stdout).toContain('Niczego nie wysyła');
    expect(snapshotHarness(h)).toEqual(before);
  });

  it('D6 healthy installation: smoke check ok, exit 0, "Wszystko gra.", doctor writes nothing itself', () => {
    const h = installed();
    const before = snapshotHarness(h);
    const res = runDoctorCli(h);
    expect(res.code, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toMatch(/\[ok\] +host_ping_ok: .*protokół \d+/);
    expect(res.stdout).not.toContain('[błąd]');
    expect(res.stdout).toContain('Wszystko gra.');
    const after = snapshotHarness(h);
    // Doctor does not write. Successful pings are not logged, so only host.log could ever differ.
    const changed = Object.keys({ ...before, ...after }).filter(k => before[k] !== after[k]);
    expect(changed.filter(k => k !== 'profile/herestt/host.log')).toEqual([]);
  });

  it('after undo (folder stays with mappings and journal) doctor reports not configured, not an error', () => {
    const h = installed();
    const undoRes = runInstaller(['undo', '--profile', h.profile], h.env());
    expect(undoRes.code, undoRes.stdout + undoRes.stderr).toBe(0);
    const res = runDoctorCli(h);
    expect(res.code, res.stdout).toBe(0);
    expect(res.stdout).toContain('nie_polaczono');
    expect(res.stdout).not.toContain('[błąd]');
  });
});

describe('doctor: damaged installations', () => {
  it('D7 missing mcp.mjs -> plik_brak, exit 1, versioned reconnect action', () => {
    const h = installed();
    rmSync(configFile(h, 'mcp.mjs'));
    const res = runDoctorCli(h);
    expect(res.code).toBe(1);
    expect(res.stdout).toContain('plik_brak:mcp.mjs');
    expect(res.stdout).toMatch(/Działanie: Uruchom ponownie polecenie połączenia: npx heresthething@\d/);
    expect(res.stdout).toMatch(/Co teraz: Uruchom ponownie polecenie połączenia/);
  });

  it.each([
    ['binary garbage', Buffer.from([0xff, 0xfe, 0x00, 0x01, 0x80])],
    ['empty file', Buffer.alloc(0)],
    ['invalid JSON', Buffer.from('not json {')],
    ['array', Buffer.from('[1,2,3]')],
    ['invalid extension ID', Buffer.from(JSON.stringify({ wersja: 1, idWtyczki: 'x', binarki: {} }))],
    ['oversized', Buffer.alloc(200_000, 0x20)],
  ])('D7 config.json: %s -> config_zly, exit 1, no exception', (_name, content) => {
    const h = installed();
    writeFileSync(configFile(h, 'config.json'), content, { mode: 0o600 });
    const res = runDoctorCli(h);
    expect(res.code, res.stdout + res.stderr).toBe(1);
    expect(res.stdout).toContain('config_zly');
    expect(res.stderr).toBe('');
  });

  it('D7 binary recorded in config.json disappeared -> binarka_brak:git', () => {
    const h = installed();
    const data = JSON.parse(readFileSync(configFile(h, 'config.json'), 'utf8')) as { binarki: Record<string, string> };
    data.binarki.git = '/no/such/git/binary';
    writeFileSync(configFile(h, 'config.json'), JSON.stringify({ wersja: 1, ...data }), { mode: 0o600 });
    const res = runDoctorCli(h);
    expect(res.code).toBe(1);
    expect(res.stdout).toContain('binarka_brak:git');
  });

  it('D7 corrupt install journal -> dziennik_zly (warning, not error) and remaining checks continue', () => {
    const h = installed();
    writeFileSync(configFile(h, 'instalacja.json'), Buffer.from([0x00, 0xff, 0x7b]));
    const res = runDoctorCli(h);
    expect(res.stdout).toContain('dziennik_zly');
    expect(res.stdout).toMatch(/\[ok\] +host_ping_ok/);
    expect(res.code).toBe(0);
  });

  it('D7 partial install journal -> dziennik_czesciowy with undo command', () => {
    const h = installed();
    const journal = JSON.parse(readFileSync(configFile(h, 'instalacja.json'), 'utf8')) as { stan: string };
    journal.stan = 'czesciowy';
    writeFileSync(configFile(h, 'instalacja.json'), JSON.stringify(journal));
    const res = runDoctorCli(h);
    expect(res.stdout).toMatch(/\[uwaga\] +dziennik_czesciowy/);
    expect(res.stdout).toMatch(/npx heresthething@\d\S* undo/);
  });

  it('D7 journal and settings point to different extension IDs -> id_rozne', () => {
    const h = installed();
    const journal = JSON.parse(readFileSync(configFile(h, 'instalacja.json'), 'utf8')) as { idWtyczki: string };
    journal.idWtyczki = 'p'.repeat(32);
    writeFileSync(configFile(h, 'instalacja.json'), JSON.stringify(journal));
    const res = runDoctorCli(h);
    expect(res.code).toBe(1);
    expect(res.stdout).toContain('id_rozne');
  });

  it('D7 overly permissive config.json mode -> config_prawa', () => {
    const h = installed();
    chmodSync(configFile(h, 'config.json'), 0o644);
    const res = runDoctorCli(h);
    expect(res.stdout).toMatch(/\[uwaga\] +config_prawa/);
  });

  it('D7 host.log with truncated line, missing fields, and errors: counts without throwing or leaking content', () => {
    const h = installed();
    const ts = '2026-11-13T10:00:00.000Z';
    writeFileSync(configFile(h, 'host.log'), [
      `{"t":"${ts}","typ":"deliver","ok":false,"kod":"projekt_nie_git","ms":3}`,
      `{"t":"${ts}","typ":"deliver","ok":false,"kod":"projekt_nie_git","ms":3}`,
      '{"t":"2026-11-13T10:00:01.000Z","typ":"ping","ok":true,"ms":1}',
      '{"no":"fields"}',
      '{"t":"2026-11-13',
      '[1,2]',
    ].join('\n'));
    const res = runDoctorCli(h);
    expect(res.stdout).toMatch(/log_bledy: .*2 \/ 6: projekt_nie_git×2; ostatni 2026-11-13T10:00:00\.000Z/);
    expect(res.stdout).toMatch(/log_uszkodzony: .*\(3\)/);
    expect(res.code).toBe(0);
  });

  it('mappings: reports only project count without paths or origins', () => {
    const h = installed();
    writeFileSync(
      configFile(h, 'mapowania.json'),
      JSON.stringify({ wersja: 1, mapowania: { 'https://a.example': '/secret/project-1', 'https://b.example': '/secret/project-2' } }),
    );
    const res = runDoctorCli(h);
    expect(res.stdout).toMatch(/mapowania: .*\(2\)/);
    expect(res.stdout).not.toContain('/secret/');
    expect(res.stdout).not.toContain('a.example');
  });
});

describe('doctor: smoke check under minimal PATH', () => {
  const writeLauncher = (h: TestHarness, body: string): void => {
    const path = configFile(h, 'uruchom-host.sh');
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    chmodSync(path, 0o755);
  };

  it.each([
    ['empty, exit 0', 'exit 0', 'unreadable response'],
    ['header lies about length', "printf '\\377\\377\\377\\377'", 'unreadable response'],
    ['1 MB garbage', 'head -c 1048576 /dev/zero', 'unreadable response'],
    ['exit code 3', 'exit 3', 'exit code 3'],
    ['truncated frame', "printf '\\020\\000\\000\\000{\"ok\":tr'", 'unreadable response'],
  ])('D8 launcher: %s -> host_ping_blad (%s), no exception and no raw output', (_name, script, reason) => {
    const h = installed();
    writeLauncher(h, `echo CANARY-STDERR-SECRET 1>&2\n${script}`);
    const res = runDoctorCli(h);
    expect(res.code, res.stdout + res.stderr).toBe(1);
    expect(res.stdout).toMatch(new RegExp(`\\[błąd\\] +host_ping_blad: .*\\(${reason}\\)`));
    expect(res.stdout + res.stderr).not.toContain('CANARY');
    expect(res.stderr).toBe('');
  });

  it('D8 smoke check uses minimal Dock PATH: tool only on test PATH is invisible to launcher', () => {
    const h = installed();
    const tool = join(h.bin, 'only-on-full-path');
    writeFileSync(tool, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const payload = '{"ok":true,"typ":"ping","wersjaHosta":"0.1.0","wersja":2}';
    const lenOctal = payload.length.toString(8).padStart(3, '0');
    writeLauncher(h, `command -v only-on-full-path >/dev/null 2>&1 || exit 7\nprintf '\\${lenOctal}\\000\\000\\000${payload}'`);
    // Control check: the same launcher succeeds under the full test PATH.
    const fullPathRun = spawnSync(configFile(h, 'uruchom-host.sh'), [], { env: h.env(), input: '' });
    expect(fullPathRun.status).toBe(0);
    // doctor runs it with PATH=/usr/bin:/bin:/usr/sbin:/sbin, so it must report the failure.
    const res = runDoctorCli(h);
    expect(res.code, res.stdout).toBe(1);
    expect(res.stdout).toMatch(/\[błąd\] +host_ping_blad: .*\(exit code 7\)/);
  });

  it('D8 hanging launcher -> timed out under shortened timeout', () => {
    const h = installed();
    writeLauncher(h, 'exec sleep 20');
    const start = Date.now();
    const res = runDoctorCli(h, { HERESTT_DOCTOR_TIMEOUT_MS: '400' });
    expect(Date.now() - start).toBeLessThan(15_000);
    expect(res.stdout).toMatch(/host_ping_blad: .*\(timed out\)/);
  });
});

describe('doctor: leak prevention', () => {
  it('D9 canaries in config files and launcher output never appear in report; home path is masked', () => {
    const h = installed();
    const config = JSON.parse(readFileSync(configFile(h, 'config.json'), 'utf8')) as Record<string, unknown>;
    config.secret = 'CANARY-TOKEN-sk-abcdefghijklmnopqrstuvwx';
    writeFileSync(configFile(h, 'config.json'), JSON.stringify(config), { mode: 0o600 });
    const journal = JSON.parse(readFileSync(configFile(h, 'instalacja.json'), 'utf8')) as Record<string, unknown>;
    journal.secret = 'CANARY-JOURNAL';
    writeFileSync(configFile(h, 'instalacja.json'), JSON.stringify(journal));
    writeFileSync(
      configFile(h, 'mapowania.json'),
      JSON.stringify({ wersja: 1, mapowania: { 'https://secret-site.example': `${h.home}/SECRET-PROJECT-NAME` } }),
    );
    writeFileSync(
      configFile(h, 'host.log'),
      `${JSON.stringify({ t: '2026-11-13T10:00:00.000Z', typ: 'deliver', ok: false, kod: 'CANARY-CODE', projekt: `${h.home}/SECRET-PROJECT-NAME`, ms: 1 })}\n`,
    );
    mkdirSync(join(h.home, 'SECRET-PROJECT-NAME'), { recursive: true });
    const res = runDoctorCli(h);
    const output = res.stdout + res.stderr;
    for (const canary of ['CANARY', 'SECRET-PROJECT-NAME', 'secret-site', h.home, h.profile, 'sk-abcdefgh']) {
      expect(output, canary).not.toContain(canary);
    }
    expect(output).toContain('<profile>/herestt');
  });
});

describe('doctor: options and locale', () => {
  it.each([['--yes'], ['--dry-run'], ['--all'], ['--browsers', 'chrome'], ['--agents', 'claude'], ['--id', 'a'.repeat(32)], ['undo']])(
    'D14 doctor %s -> exit 2, zero files written',
    (...flags) => {
      const h = createHarness(base);
      const before = snapshotHarness(h);
      const res = runInstaller(['doctor', ...flags, '--profile', h.profile], h.env());
      expect(res.code).toBe(2);
      expect(res.stdout).toContain('doctor');
      expect(snapshotHarness(h)).toEqual(before);
    },
  );

  it('D14 non-macOS platform: D15 message, exit 0', () => {
    const h = createHarness(base);
    const res = runDoctorCli(h, { HERESTT_PLATFORM: 'linux' });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('Połączenie z agentem działa na razie tylko na macOS. Czat działa wszędzie.');
  });

  it('D14 locale: LANG=pl gives Polish, LANG=C gives English', () => {
    const h = createHarness(base);
    expect(runDoctorCli(h).stdout).toContain('Raport powstał na tym komputerze');
    const en = runDoctorCli(h, { LANG: 'C', LC_ALL: '' });
    expect(en.stdout).toContain('This report was made on this computer');
    expect(en.stdout).toContain('The connection is not set up. Chat works without it.');
    expect(en.stdout).toContain('All good.');
  });
});
