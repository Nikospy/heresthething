import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  addExtensionToProfile,
  addMcpGetStub,
  chromeManifest,
  configFile,
  DEV_ID,
  installedHarness,
  runDoctorCli,
} from './doctor-helpers';
import { buildDistForTests, tempDir } from './helpers';
import { createHarness, snapshotHarness } from './installer-helpers';

vi.setConfig({ testTimeout: 60_000 });

/** S-33 phase 3 (D10-D13): browsers, agents, and legacy traces. CLI stubs, temp HOME. */

const base = tempDir('herestt-doctor-browsers-');

beforeAll(() => buildDistForTests(), 120_000);

const readManifest = (h: ReturnType<typeof createHarness>): Record<string, unknown> =>
  JSON.parse(readFileSync(chromeManifest(h), 'utf8')) as Record<string, unknown>;

describe('doctor: browsers', () => {
  it('healthy installation: browser row with facts; Arc without manifest is informational only', () => {
    const h = installedHarness(base);
    const res = runDoctorCli(h);
    expect(res.code, res.stdout).toBe(0);
    expect(res.stdout).toMatch(/\[info\] +przegladarka: .*Chrome: aplikacja jest, opis połączenia jest, wtyczka w profilu jest/);
    expect(res.stdout).toMatch(/przegladarka: .*Arc \(niesprawdzone\): aplikacja jest, opis połączenia brak/);
    expect(res.stdout).not.toMatch(/\[uwaga\]/);
    expect(res.stdout).toContain('Wszystko gra.');
  });

  it('D10 foreign extension ID in manifest -> manifest_origin_inny (error, exit 1)', () => {
    const h = installedHarness(base);
    writeFileSync(chromeManifest(h), JSON.stringify({ ...readManifest(h), allowed_origins: [`chrome-extension://${'p'.repeat(32)}/`] }));
    const res = runDoctorCli(h);
    expect(res.code).toBe(1);
    expect(res.stdout).toMatch(/\[błąd\] +manifest_origin_inny: .*\(Chrome\)/);
  });

  it('D10 manifest points to another launcher -> manifest_sciezka_inna', () => {
    const h = installedHarness(base);
    writeFileSync(chromeManifest(h), JSON.stringify({ ...readManifest(h), path: '/other/install/uruchom-host.sh' }));
    const res = runDoctorCli(h);
    expect(res.code).toBe(1);
    expect(res.stdout).toContain('manifest_sciezka_inna');
    expect(res.stdout).not.toContain('/other/install');
  });

  it.each([
    ['garbage', Buffer.from([0xff, 0x00, 0x7b])],
    ['empty', Buffer.alloc(0)],
    ['array', Buffer.from('[]')],
  ])('D10 unreadable manifest (%s) -> manifest_zly', (_name, content) => {
    const h = installedHarness(base);
    writeFileSync(chromeManifest(h), content);
    const res = runDoctorCli(h);
    expect(res.code).toBe(1);
    expect(res.stdout).toContain('manifest_zly');
    expect(res.stderr).toBe('');
  });

  it('D10 manifest exists but extension is absent from all profiles -> wtyczki_brak_w_profilu (warn, exit 0)', () => {
    const fresh = createHarness(base);
    const resFresh = runDoctorCli(fresh);
    expect(resFresh.code).toBe(0);
    const h = installedHarness(base);
    rmSync(join(h.home, 'Library'), { recursive: true });
    const res = runDoctorCli(h);
    expect(res.code).toBe(0);
    expect(res.stdout).toMatch(/\[uwaga\] +wtyczki_brak_w_profilu: .*\(Chrome\)/);
    expect(res.stdout).toMatch(/Co teraz: Uruchom polecenie połączenia ponownie i zaznacz przeglądarkę/);
  });

  it('unpacked extension: no Extensions/<id>, entry in Secure Preferences or Preferences -> detected with no warning', () => {
    for (const file of ['Secure Preferences', 'Preferences']) {
      const h = installedHarness(base);
      const chrome = join(h.home, 'Library/Application Support/Google/Chrome');
      rmSync(join(chrome, 'Default/Extensions'), { recursive: true });
      // Another profile without the entry and a folder without prefs do not spoil detection.
      mkdirSync(join(chrome, 'Profile 1'), { recursive: true });
      writeFileSync(join(chrome, 'Profile 1/Preferences'), JSON.stringify({ extensions: { settings: { [`${'b'.repeat(32)}`]: {} } } }));
      mkdirSync(join(chrome, 'Crashpad'), { recursive: true });
      writeFileSync(join(chrome, 'Default', file), JSON.stringify({ extensions: { settings: { [DEV_ID]: { path: '/home/x/dist/ext', location: 4 } } } }));
      const res = runDoctorCli(h);
      expect(res.code, res.stdout).toBe(0);
      expect(res.stdout).toMatch(/przegladarka: .*Chrome: aplikacja jest, opis połączenia jest, wtyczka w profilu jest/);
      expect(res.stdout).not.toContain('wtyczki_brak_w_profilu');
      expect(res.stdout).not.toContain('/home/x/dist/ext');
    }
  });

  it('unreadable profile preferences and no Extensions/<id> -> unknown extension state (info), no warning', () => {
    const h = installedHarness(base);
    const profileDir = join(h.home, 'Library/Application Support/Google/Chrome/Default');
    rmSync(join(profileDir, 'Extensions'), { recursive: true });
    writeFileSync(join(profileDir, 'Secure Preferences'), '{"extensions": {"settings": ');
    const res = runDoctorCli(h);
    expect(res.code, res.stdout).toBe(0);
    expect(res.stdout).toMatch(/\[info\] +przegladarka: .*Chrome: .*wtyczka w profilu nieznana/);
    expect(res.stdout).not.toContain('wtyczki_brak_w_profilu');
    expect(res.stderr).toBe('');
  });

  it('readable preferences without the extension entry and no Extensions dir -> still wtyczki_brak_w_profilu', () => {
    const h = installedHarness(base);
    const profileDir = join(h.home, 'Library/Application Support/Google/Chrome/Default');
    rmSync(join(profileDir, 'Extensions'), { recursive: true });
    writeFileSync(join(profileDir, 'Preferences'), JSON.stringify({ extensions: { settings: { [`${'c'.repeat(32)}`]: {} } } }));
    const res = runDoctorCli(h);
    expect(res.stdout).toMatch(/\[uwaga\] +wtyczki_brak_w_profilu: .*\(Chrome\)/);
  });

  it('D10 selected browser missing manifest -> manifest_brak; unselected browser without our extension does not warn', () => {
    const h = installedHarness(base);
    rmSync(chromeManifest(h));
    const res = runDoctorCli(h);
    expect(res.stdout).toMatch(/\[uwaga\] +manifest_brak: .*\(Chrome\)/);
    const h2 = installedHarness(base);
    // Arc has a different extension in its profile, was not selected, and has no manifest.
    mkdirSync(join(h2.home, 'Library/Application Support/Arc/User Data/Default/Extensions', 'a'.repeat(32)), { recursive: true });
    expect(runDoctorCli(h2).stdout).not.toMatch(/manifest_brak: .*\(Arc\)/);
  });

  it('D10 organization-managed browser -> przegladarka_zarzadzana, plist content never leaks', () => {
    const h = installedHarness(base);
    const prefs = join(h.profile, 'managed');
    mkdirSync(prefs, { recursive: true });
    writeFileSync(join(prefs, 'com.google.Chrome.plist'), 'CANARY-SECRET-POLICY');
    const res = runDoctorCli(h, { HERESTT_MANAGED_PREFS: prefs });
    expect(res.stdout).toMatch(/\[uwaga\] +przegladarka_zarzadzana: .*\(Chrome\)/);
    expect(res.stdout).toContain('Przeglądarką zarządza organizacja.');
    expect(res.stdout + res.stderr).not.toContain('CANARY');
    // Plist inside a per-user subdirectory also counts.
    const h2 = installedHarness(base);
    const prefs2 = join(h2.profile, 'managed');
    mkdirSync(join(prefs2, 'someone'), { recursive: true });
    writeFileSync(join(prefs2, 'someone', 'com.google.Chrome.plist'), 'x');
    expect(runDoctorCli(h2, { HERESTT_MANAGED_PREFS: prefs2, USER: 'someone' }).stdout).toContain('przegladarka_zarzadzana');
  });

  it('manifest exists in browser but program directory is missing -> plik_brak:program (error), not nie_polaczono', () => {
    const h = installedHarness(base);
    rmSync(join(h.profile, 'herestt'), { recursive: true });
    const res = runDoctorCli(h);
    expect(res.code).toBe(1);
    expect(res.stdout).toContain('plik_brak:program');
    expect(res.stdout).not.toContain('nie_polaczono');
  });
});

describe('doctor: agents', () => {
  it('D11 entry present: agent_wpis_ok, token in agent output stays out of report, restart reminder, exit 0', () => {
    const h = installedHarness(base);
    const res = runDoctorCli(h);
    expect(res.code, res.stdout).toBe(0);
    expect(res.stdout).toMatch(/\[ok\] +agent_wpis_ok: .*\(Claude Code\)/);
    expect(res.stdout).toContain('agent_nowa_sesja');
    expect(res.stdout + res.stderr).not.toContain('CANARY');
    expect(res.stdout).not.toContain('TOKEN');
    // Codex was not selected: missing entry is info, not warn.
    expect(res.stdout).toMatch(/\[info\] +agent_bez_wpisu: .*\(Codex\)/);
  });

  it('D11 entry removed: agent_bez_wpisu warning with action, exit 0', () => {
    const h = installedHarness(base);
    rmSync(join(h.store, 'claude.herestt'));
    const res = runDoctorCli(h);
    expect(res.code).toBe(0);
    expect(res.stdout).toMatch(/\[uwaga\] +agent_bez_wpisu: .*\(Claude Code\)/);
    expect(res.stdout).toMatch(/Co teraz: Uruchom polecenie połączenia ponownie i zaznacz agenta/);
  });

  it('D11 entry points to a different install -> agent_wpis_inna_sciezka', () => {
    const h = installedHarness(base);
    const res = runDoctorCli(h, { DOCTOR_GET_MODE: 'other' });
    expect(res.stdout).toMatch(/\[uwaga\] +agent_wpis_inna_sciezka: .*\(Claude Code\)/);
    expect(res.stdout).not.toContain('/somewhere/else');
  });

  it.each([['junk'], ['binary']])('D11 agent output: %s (1 MB / binary) -> no exception, no leak', mode => {
    const h = installedHarness(base);
    const res = runDoctorCli(h, { DOCTOR_GET_MODE: mode });
    expect(res.stderr).toBe('');
    expect(res.stdout + res.stderr).not.toContain('CANARY');
    expect(res.stdout).toContain('Claude Code');
    expect([0, 1]).toContain(res.code);
  });

  it('D11 codex missing from PATH -> agent_brak', () => {
    const h = installedHarness(base, ['claude']);
    const res = runDoctorCli(h);
    expect(res.stdout).toMatch(/\[info\] +agent_brak: .*\(Codex\)/);
  });

  it('D11 hanging agent -> hits timeout without hanging the run', () => {
    const h = installedHarness(base);
    writeFileSync(join(h.bin, 'claude'), '#!/bin/sh\nexec sleep 20\n', { mode: 0o755 });
    const start = Date.now();
    const res = runDoctorCli(h, { HERESTT_DOCTOR_TIMEOUT_MS: '400' });
    expect(Date.now() - start).toBeLessThan(15_000);
    expect(res.stdout).toMatch(/agent_bez_wpisu: .*\(Claude Code\)/);
  });

  it('D12 doctor invokes only `mcp get`, never add or remove', () => {
    const h = installedHarness(base);
    const beforeCount = readFileSync(h.log, 'utf8').split('\n').filter(line => line.length > 0).length;
    runDoctorCli(h);
    const added = readFileSync(h.log, 'utf8').split('\n').filter(line => line.length > 0).slice(beforeCount);
    expect(added.length).toBeGreaterThan(0);
    for (const line of added) expect(line).toMatch(/^(claude|codex) mcp get herestt$/);
  });
});

describe('doctor: legacy traces', () => {
  it('D13 legacy folder and legacy manifest -> single stare_slady warning with count, read-only', () => {
    const h = installedHarness(base);
    mkdirSync(join(h.profile, 'tryb-uwag'), { recursive: true });
    writeFileSync(join(h.profile, 'tryb-uwag', 'mapowania.json'), '{}');
    writeFileSync(join(h.profile, 'NativeMessagingHosts/pl.tryb_uwag.host.json'), '{}');
    const before = snapshotHarness(h);
    const res = runDoctorCli(h);
    expect(res.stdout).toMatch(/\[uwaga\] +stare_slady: .*\(2\)/);
    expect(res.stdout).toMatch(/Uruchom polecenie połączenia: zdejmie je\./);
    const after = snapshotHarness(h);
    expect(Object.keys(after).filter(k => !k.endsWith('host.log') && after[k] !== before[k])).toEqual([]);
  });

  it('D13 on a clean account legacy traces are still reported with exit 0', () => {
    const h = createHarness(base);
    mkdirSync(join(h.profile, 'tryb-uwag'), { recursive: true });
    const res = runDoctorCli(h);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('nie_polaczono');
    expect(res.stdout).toContain('stare_slady');
    expect(readdirSync(h.profile)).toEqual(['tryb-uwag']);
  });

  it('helper utilities are idempotent when an agent is absent', () => {
    const h = createHarness(base, ['claude']);
    expect(() => {
      addMcpGetStub(h, 'codex');
      addExtensionToProfile(h);
    }).not.toThrow();
    expect(configFile(h, 'x')).toContain('herestt');
  });
});
