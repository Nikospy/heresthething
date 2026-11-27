import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, test } from 'vitest';
import { readStatus, StatusError, writeStatus } from '../../src/host/status';
import { handleRequest } from '../../src/host/dispatcher';
import { initRepo, realBinaries, tempDir } from './helpers';

const base = tempDir();
const repo = initRepo(base, 'repo');
const id = '2026-10-09-1600-abc123';
const bundleDir = join(repo, '.scratch/uwagi-ui', id);
const status = join(bundleDir, 'status.json');
const entry = { bundle: id, number: 1, state: 'done', comment: 'Wyjaśnione z właścicielem w rozmowie.' };
const question = { numer: 1, stan: 'question', komentarz: 'Który przycisk?' };

beforeEach(() => {
  rmSync(join(repo, '.scratch'), { recursive: true, force: true });
  rmSync(join(repo, '.herestt'), { recursive: true, force: true });
  mkdirSync(bundleDir, { recursive: true });
  writeFileSync(join(bundleDir, 'uwagi.json'), JSON.stringify({ uwagi: [{ numer: 1 }, { numer: 2 }] }));
});

describe('writeStatus with onlyIf (the "Explained" button)', () => {
  test('a question becomes done, the rest of the file stays', async () => {
    writeFileSync(status, JSON.stringify({ uwagi: [question, { numer: 2, stan: 'rejected', komentarz: 'Nie.' }] }));
    expect(await writeStatus(repo, entry, 'question')).toEqual({ written: true, entry: { numer: 1, stan: 'done', komentarz: entry.comment } });
    expect((await readStatus(repo, id)).statusy).toEqual([{ numer: 1, stan: 'done', komentarz: entry.comment }, { numer: 2, stan: 'rejected', komentarz: 'Nie.' }]);
  });

  test('an entry already settled by the agent stays, and the result is written:false', async () => {
    writeFileSync(status, JSON.stringify({ uwagi: [{ numer: 1, stan: 'rejected', komentarz: 'Poza zakresem.' }] }));
    const before = readFileSync(status, 'utf8');
    expect(await writeStatus(repo, entry, 'question')).toEqual({ written: false, current: { numer: 1, stan: 'rejected', komentarz: 'Poza zakresem.' } });
    expect(readFileSync(status, 'utf8')).toBe(before);
  });

  test('no entry or no file is not a write and does not create the file', async () => {
    expect(await writeStatus(repo, entry, 'question')).toEqual({ written: false, current: null });
    expect(existsSync(status)).toBe(false);
  });

  test('a corrupt status.json is rejected without changing the file; a number outside the bundle too without onlyIf', async () => {
    writeFileSync(status, '{ zepsuty');
    await expect(writeStatus(repo, entry, 'question')).rejects.toBeInstanceOf(StatusError);
    expect(readFileSync(status, 'utf8')).toBe('{ zepsuty');
    writeFileSync(status, JSON.stringify({ uwagi: [question] }));
    const before = readFileSync(status, 'utf8');
    await expect(writeStatus(repo, { ...entry, number: 9 }, 'question')).resolves.toEqual({ written: false, current: null });
    await expect(writeStatus(repo, { ...entry, number: 9 })).rejects.toThrow(/does not exist/);
    expect(readFileSync(status, 'utf8')).toBe(before);
  });

  test('a story annotation and a board drawing have separate number series', async () => {
    writeFileSync(join(bundleDir, 'uwagi.json'), JSON.stringify({ uwagi: [{ numer: 1 }], plansza: { rysunki: [{ numer: 5 }] }, historyjka: { zrzuty: [{ adnotacje: [{ numer: 1 }] }] } }));
    writeFileSync(status, JSON.stringify({ uwagi: [question, { numer: 5, stan: 'question', komentarz: 'Rysunek?' }], historyjka: [{ numer: 1, stan: 'question', komentarz: 'Krok?' }] }));
    await writeStatus(repo, { ...entry, number: 1, story: true }, 'question');
    await writeStatus(repo, { ...entry, number: 5 }, 'question');
    const w = await readStatus(repo, id);
    expect(w.historyjka.map(s => s.stan)).toEqual(['done']);
    expect(w.statusy.map(s => `${s.numer}:${s.stan}`)).toEqual(['1:question', '5:done']);
  });

  test('dispatcher: wyjasnij writes done, the second time reports juz_rozstrzygniete, a bad file is status_niezapisany', async () => {
    const k = { dir: base, config: { wersja: 1 as const, idWtyczki: 'ext', binarki: realBinaries() } };
    const z = { wersja: 2, idZadania: 'w', zakres: { od: 2, do: 2 }, typ: 'wyjasnij', origin: 'https://status.example', idPaczki: id, numer: 1, komentarz: entry.comment };
    await handleRequest(k, { ...z, typ: 'mapuj', projekt: repo });
    writeFileSync(status, JSON.stringify({ uwagi: [question] }));
    expect(await handleRequest(k, z)).toMatchObject({ ok: true, typ: 'wyjasnij', wynik: 'zapisano' });
    expect(await handleRequest(k, z)).toMatchObject({ ok: true, typ: 'wyjasnij', wynik: 'juz_rozstrzygniete' });
    writeFileSync(status, '{ zepsuty');
    expect(await handleRequest(k, z)).toMatchObject({ ok: false, kod: 'status_niezapisany' });
    expect(await handleRequest(k, { ...z, numer: 'x' })).toMatchObject({ ok: false, kod: 'zadanie_niepoprawne' });
    expect(await handleRequest(k, { ...z, komentarz: 'x'.repeat(501) })).toMatchObject({ ok: false });
  });
});
