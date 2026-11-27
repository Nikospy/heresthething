import { mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, expect, test } from 'vitest';
import { handleRequest } from '../../src/host/dispatcher';
import { saveMapping } from '../../src/host/mappings';
import { readPresence, readStatus, validateStatus } from '../../src/host/status';
import { STATUS_LIMITS } from '../../src/shared/protocol';
import { initRepo, realBinaries, tempDir } from './helpers';

const base = tempDir();
const repo = initRepo(base, 'repo');
const bundleId = '2026-10-09-1600-status';
const bundleDir = join(repo, '.scratch/uwagi-ui', bundleId);
const statusFile = join(bundleDir, 'status.json');
const entry = { numer: 1, stan: 'zrobione', komentarz: '<img src=x onerror=alert(1)>' };
const canonical = { ...entry, stan: 'done' };

beforeEach(() => {
  rmSync(join(repo, '.scratch'), { recursive: true, force: true });
  rmSync(join(repo, '.herestt'), { recursive: true, force: true });
  mkdirSync(bundleDir, { recursive: true });
  writeFileSync(join(bundleDir, 'uwagi.json'), JSON.stringify({ uwagi: [{ numer: 1 }, { numer: 2 }] }));
});

test('missing bundle id with invalid .scratch reports brak, not niepoprawny', async () => {
  rmSync(join(repo, '.scratch'), { recursive: true, force: true });
  symlinkSync(base, join(repo, '.scratch'));
  expect(await readStatus(repo, '2026-11-05-1500-nobody')).toMatchObject({ plik: 'brak', statusy: [], historyjka: [] });
  rmSync(join(repo, '.scratch'));
  writeFileSync(join(repo, '.scratch'), 'file');
  expect(await readStatus(repo, '2026-11-05-1500-nobody')).toMatchObject({ plik: 'brak' });
});

test('null entry in status.json does not throw', () => {
  expect(() => validateStatus({ uwagi: [null] }, { uwagi: [{ numer: 1 }] })).not.toThrow();
  expect(validateStatus({ uwagi: [null] }, { uwagi: [{ numer: 1 }] })).toBeNull();
});

test('missing file and valid full response', async () => {
  expect(await readStatus(repo, bundleId)).toMatchObject({ plik: 'brak', statusy: [], historyjka: [] });
  writeFileSync(statusFile, JSON.stringify({ uwagi: [entry] }));
  expect(await readStatus(repo, bundleId)).toMatchObject({ plik: 'jest', statusy: [canonical], historyjka: [] });
});

test.each([
  '{',
  JSON.stringify({ uwagi: [{ ...entry, numer: 3 }] }),
  JSON.stringify({ uwagi: [entry, entry] }),
  JSON.stringify({ uwagi: [{ ...entry, komentarz: 'x'.repeat(501) }] }),
  JSON.stringify({ uwagi: [{ ...entry, stan: 'other' }] }),
  JSON.stringify({ uwagi: [{ ...entry, stan: ['zrobione'] }] }),
  JSON.stringify({ uwagi: [entry], extra: true }),
  JSON.stringify({ uwagi: [{ ...entry, file: '../other' }] }),
  JSON.stringify({ uwagi: [{ ...entry, numer: 1.5 }] }),
  JSON.stringify({ uwagi: Array(501).fill(entry) }),
  ' '.repeat(STATUS_LIMITS.fileBytes + 1),
])('invalid file never returns partial statuses (%#)', async content => {
  writeFileSync(statusFile, content);
  expect(await readStatus(repo, bundleId)).toMatchObject({ plik: 'niepoprawny', statusy: [], historyjka: [] });
});

test.each(['status.json', 'uwagi.json'])('rejects symlinked %s without reading the target', async name => {
  writeFileSync(statusFile, JSON.stringify({ uwagi: [entry] }));
  const foreign = join(base, 'foreign.json');
  writeFileSync(foreign, JSON.stringify({ uwagi: [entry] }));
  rmSync(join(bundleDir, name));
  symlinkSync(foreign, join(bundleDir, name));
  expect(await readStatus(repo, bundleId)).toMatchObject({ plik: 'niepoprawny', statusy: [], historyjka: [] });
});

test('rejects symlinked bundle directory and directory in place of status.json', async () => {
  mkdirSync(statusFile);
  expect(await readStatus(repo, bundleId)).toMatchObject({ plik: 'niepoprawny', statusy: [], historyjka: [] });
  rmSync(bundleDir, { recursive: true });
  symlinkSync(base, bundleDir);
  expect(await readStatus(repo, bundleId)).toMatchObject({ plik: 'niepoprawny', statusy: [], historyjka: [] });
});

test('rejects .. before touching disk and requires confirmed mapping', async () => {
  await expect(readStatus(repo, '../../foreign')).rejects.toMatchObject({ code: 'id_niepoprawne' });
  const ctx = { dir: base, config: { wersja: 1 as const, idWtyczki: 'ext', binarki: realBinaries() } };
  const req = { wersja: 2, idZadania: 's', typ: 'status', origin: 'https://status.example', idPaczki: bundleId };
  expect(await handleRequest(ctx, req)).toMatchObject({ ok: false, kod: 'projekt_nieznany' });
  expect(await handleRequest(ctx, { ...req, idPaczki: '../x' })).toMatchObject({ ok: false, kod: 'id_niepoprawne' });
  expect(await handleRequest(ctx, { ...req, typ: 'mapuj', projekt: repo })).toMatchObject({ ok: true });
  writeFileSync(statusFile, JSON.stringify({ uwagi: [entry] }));
  expect(await handleRequest(ctx, req)).toMatchObject({ ok: true, typ: 'status', plik: 'jest', statusy: [canonical], historyjka: [] });
});

test('single invalid entry rejects the whole file; 500-char comment boundary is allowed', () => {
  expect(validateStatus({ uwagi: [entry, { ...entry, numer: 99 }] }, { uwagi: [{ numer: 1 }] })).toBeNull();
  expect(validateStatus({ uwagi: [{ ...entry, komentarz: 'x'.repeat(500) }] }, { uwagi: [{ numer: 1 }] })).toHaveLength(1);
});

test('R11: board drawing numbers act like notes, unknown numbers rejected, bundles without drawings unchanged', () => {
  const drawing = { id: 'r1', numer: 2, komentarz: 'x', kreski: [] };
  const bundleWithBoard = { uwagi: [{ numer: 1 }], plansza: { rysunki: [drawing, { id: 'r2', numer: null, komentarz: '', kreski: [] }] } };
  expect(validateStatus({ uwagi: [{ ...entry, numer: 2 }] }, bundleWithBoard)).toHaveLength(1);
  expect(validateStatus({ uwagi: [{ ...entry, numer: 3 }] }, bundleWithBoard)).toBeNull();
  // Unnumbered drawing (null) does not open a status slot; missing `rysunki` behaves like a legacy bundle.
  expect(validateStatus({ uwagi: [{ ...entry, numer: 2 }] }, { uwagi: [{ numer: 1 }], plansza: {} })).toBeNull();
  // Numbers must be unique across notes and drawings combined: duplicates fail validation.
  expect(validateStatus({ uwagi: [{ ...entry, numer: 1 }] }, { uwagi: [{ numer: 1 }], plansza: { rysunki: [{ ...drawing, numer: 1 }] } })).toBeNull();
  expect(validateStatus({ uwagi: [entry] }, { uwagi: [{ numer: 1 }] })).toHaveLength(1);
});

test('status and deliver use confirmed localhost mapping after dev server stops (W3)', async () => {
  const origin = 'http://localhost:38765';
  await saveMapping(base, origin, repo);
  const ctx = { dir: base, config: { wersja: 1 as const, idWtyczki: 'ext', binarki: { ...realBinaries(), lsof: '/usr/bin/false' } } };
  writeFileSync(statusFile, JSON.stringify({ uwagi: [entry] }));
  writeFileSync(join(bundleDir, 'uwagi.md'), '# x');
  const req = { wersja: 2, idZadania: 'later', origin, idPaczki: bundleId };
  expect(await handleRequest(ctx, { ...req, typ: 'status' })).toMatchObject({ ok: true, plik: 'jest', statusy: [canonical], historyjka: [] });
  // Port idle (lsof returns false): bundle already exists in `.herestt`, so `deliver` returns `istniejaca`
  // without resending the prompt (idempotency); the owner can explicitly retry with `prompt`.
  const currentDir = join(repo, '.herestt', bundleId);
  mkdirSync(currentDir, { recursive: true });
  writeFileSync(join(currentDir, 'uwagi.md'), '# x');
  expect(
    await handleRequest(ctx, {
      ...req,
      typ: 'deliver',
      agent: { paneId: 'w1:p1', terminalId: 't', sesjaAgenta: null },
      markdown: '# x',
      json: '{}',
      zrzuty: [],
    }),
  ).toMatchObject({ ok: true, paczka: 'istniejaca', prompt: 'pominiety' });
});

test('v2 separates note and story numbers and rejects unknown story numbers', async () => {
  writeFileSync(join(bundleDir, 'uwagi.json'), JSON.stringify({ uwagi: [{ numer: 1 }], historyjka: { zrzuty: [{ adnotacje: [{ numer: 1 }, { numer: 2 }] }] } }));
  writeFileSync(statusFile, JSON.stringify({ uwagi: [entry], historyjka: [{ ...entry, stan: 'pytanie' }] }));
  expect(await readStatus(repo, bundleId)).toMatchObject({ plik: 'jest', statusy: [canonical], historyjka: [{ ...canonical, stan: 'question' }] });
  writeFileSync(statusFile, JSON.stringify({ uwagi: [], historyjka: [{ ...entry, numer: 3 }] }));
  expect(await readStatus(repo, bundleId)).toMatchObject({ plik: 'niepoprawny', statusy: [], historyjka: [] });
});

const waitMarker = join(repo, '.scratch/uwagi-ui', '.agent-czeka');
function touchWaitMarker(ageMs: number) {
  writeFileSync(waitMarker, '');
  const time = new Date(Date.now() - ageMs);
  utimesSync(waitMarker, time, time);
}

test('legacy wait marker is read when alone, while a file in .herestt takes precedence even when stale', async () => {
  touchWaitMarker(1_000);
  expect(await readPresence(repo)).toBe(true);
  const currentMarker = join(repo, '.herestt', '.agent-czeka');
  mkdirSync(join(repo, '.herestt'), { recursive: true });
  writeFileSync(currentMarker, '');
  const time = new Date(Date.now() - 11_000);
  utimesSync(currentMarker, time, time);
  expect(await readPresence(repo)).toBe(false);
});

test('R7: fresh wait marker returns true; >10s old, future mtime, or symlink returns false', async () => {
  expect(await readPresence(repo)).toBe(false);
  touchWaitMarker(1_000);
  expect(await readPresence(repo)).toBe(true);
  touchWaitMarker(11_000);
  expect(await readPresence(repo)).toBe(false);
  touchWaitMarker(-60_000);
  expect(await readPresence(repo)).toBe(false);
  rmSync(waitMarker);
  const foreign = join(base, 'foreign-wait');
  writeFileSync(foreign, '');
  symlinkSync(foreign, waitMarker);
  expect(await readPresence(repo)).toBe(false);
});

test('R8: status includes agent.czeka and agent.odebrane, and obecnosc responds for the project', async () => {
  const origin = 'https://presence.example';
  const ctx = { dir: base, config: { wersja: 1 as const, idWtyczki: 'ext', binarki: realBinaries() } };
  const req = { wersja: 2, idZadania: 'o', origin };
  expect(await handleRequest(ctx, { ...req, typ: 'obecnosc' })).toMatchObject({ ok: false, kod: 'projekt_nieznany' });
  await handleRequest(ctx, { ...req, typ: 'mapuj', projekt: repo });
  expect(await handleRequest(ctx, { ...req, typ: 'obecnosc' })).toMatchObject({ ok: true, typ: 'obecnosc', czeka: false });
  touchWaitMarker(500);
  writeFileSync(join(bundleDir, 'odebrane.json'), '{}');
  expect(await handleRequest(ctx, { ...req, typ: 'obecnosc' })).toMatchObject({ ok: true, typ: 'obecnosc', czeka: true });
  expect(await handleRequest(ctx, { ...req, typ: 'status', idPaczki: bundleId })).toMatchObject({
    ok: true,
    typ: 'status',
    agent: { czeka: true, odebrane: true },
  });
  // Malformed marker (directory instead of file) does not break the response.
  rmSync(waitMarker);
  mkdirSync(waitMarker);
  rmSync(join(bundleDir, 'odebrane.json'));
  mkdirSync(join(bundleDir, 'odebrane.json'));
  expect(await handleRequest(ctx, { ...req, typ: 'status', idPaczki: bundleId })).toMatchObject({
    ok: true,
    plik: 'brak',
    agent: { czeka: false, odebrane: false },
  });
});
