import { expect, test } from 'vitest';
import { handleRequest } from '../../src/host/dispatcher';
import { initRepo, realBinaries, tempDir } from './helpers';

const base = tempDir('version-');
const repo = initRepo(base, 'repo');
const ctx = { dir: base, config: { wersja: 1 as const, idWtyczki: 'ext', binarki: realBinaries() } };
const wide = { od: 2, do: 3 };

test('SW restart: lower-bound version from intersection passes and errors echo that version, not the ceiling', async () => {
  const res = await handleRequest(
    ctx,
    { typ: 'obecnosc', origin: 'https://example.test', wersja: 2, zakres: wide, idZadania: 'restart1' },
    wide,
  );
  expect(res).toMatchObject({ ok: false, kod: 'projekt_nieznany', wersja: 2 });
});

test('successful non-ping response echoes the request version, not the maximum', async () => {
  await handleRequest(ctx, { typ: 'mapuj', origin: 'https://example.test', projekt: repo, wersja: 2, zakres: wide, idZadania: 'mapuj1' }, wide);
  const res = await handleRequest(
    ctx,
    { typ: 'obecnosc', origin: 'https://example.test', wersja: 2, zakres: wide, idZadania: 'present1' },
    wide,
  );
  expect(res).toMatchObject({ ok: true, typ: 'obecnosc', wersja: 2 });
});

test('ping still returns the highest common version and the injected host range', async () => {
  const res = await handleRequest(ctx, { typ: 'ping', wersja: 2, zakres: wide, idZadania: 'ping1' }, wide);
  expect(res).toMatchObject({ ok: true, typ: 'ping', wersja: 3, zakres: wide });
});

test('version outside host range {2,2} is rejected', async () => {
  const res = await handleRequest(
    ctx,
    { typ: 'obecnosc', origin: 'https://example.test', wersja: 3, zakres: wide, idZadania: 'outside1' },
    { od: 2, do: 2 },
  );
  expect(res).toMatchObject({ ok: false, kod: 'wersja_nieobslugiwana' });
});
