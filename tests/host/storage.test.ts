import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HostError } from '../../src/host/errors';
import { NOTES_DIR, existingBundlePath, saveBundle, verifyBundle } from '../../src/host/storage';
import { LIMITS } from '../../src/shared/protocol';
import { initRepo, realBinaries, tempDir } from './helpers';

const base = tempDir();
const bins = realBinaries();
const ID = '2026-10-09-1300-abc123';
const PNG1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a5f20000000049454e44ae426082',
  'hex',
);
const PNG1_B64 = PNG1.toString('base64');

function rawBundle(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { idPaczki: ID, markdown: '# Notes', json: '{}', zrzuty: [{ nazwa: 'uwaga-1.png', pngBase64: PNG1_B64 }], ...overrides };
}

function verified(overrides?: Record<string, unknown>) {
  return verifyBundle(rawBundle(overrides));
}

function save(repo: string, overrides?: Record<string, unknown>) {
  return saveBundle(bins, repo, verified(overrides));
}

/** Returns the thrown error; fails the test if nothing was thrown. */
function catchError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new Error('expected an exception, but nothing was thrown');
}

function victim(name: string): string {
  const dir = join(base, `victim-${name}`);
  mkdirSync(dir);
  return dir;
}

function notesDir(repo: string): string {
  return join(repo, NOTES_DIR);
}

/** Valid 1x1 PNG padded with a tEXt chunk to exactly `n` bytes (zero CRC; validator does not check CRC). */
function padPng(n: number): Buffer {
  const withoutIend = PNG1.subarray(0, PNG1.length - 12);
  const iend = PNG1.subarray(PNG1.length - 12);
  const dataLength = n - PNG1.length - 12;
  const chunk = Buffer.alloc(12 + dataLength);
  chunk.writeUInt32BE(dataLength, 0);
  chunk.write('tEXt', 4, 'latin1');
  return Buffer.concat([withoutIend, chunk, iend]);
}

describe('verifyBundle: validation before saving', () => {
  it.each(['../x.png', '/etc/x.png', 'uwaga-1.png/../../x.png', 'uwaga-1.PNG', 'uwaga-1.png\0', '.uwaga-1.png', 'uwagi.md', 'uwaga-1.png '])(
    'rejects disallowed screenshot name %j',
    name => {
      expect(catchError(() => verified({ zrzuty: [{ nazwa: name, pngBase64: PNG1_B64 }] }))).toMatchObject({ code: 'nazwa_niepoprawna' });
    },
  );

  it('rejects duplicate screenshot names', () => {
    const zrzuty = [
      { nazwa: 'uwaga-1.png', pngBase64: PNG1_B64 },
      { nazwa: 'uwaga-1.png', pngBase64: PNG1_B64 },
    ];
    expect(catchError(() => verified({ zrzuty }))).toMatchObject({ code: 'nazwa_niepoprawna' });
  });

  it.each(['../../x', '2026-10-09-1300', '2026-10-09-1300-ABC123', '2026-10-09-1300-abc123/..'])('rejects idPaczki %j', idPaczki => {
    expect(catchError(() => verified({ idPaczki }))).toMatchObject({ code: 'id_niepoprawne' });
  });

  it('rejects a screenshot that is not a PNG', () => {
    const pngBase64 = Buffer.from('<svg/>xx').toString('base64');
    expect(catchError(() => verified({ zrzuty: [{ nazwa: 'uwaga-1.png', pngBase64 }] }))).toMatchObject({ code: 'zrzut_niepoprawny' });
  });

  it('rejects base64 with trailing garbage', () => {
    const pngBase64 = PNG1_B64 + '!!!!';
    expect(catchError(() => verified({ zrzuty: [{ nazwa: 'uwaga-1.png', pngBase64 }] }))).toMatchObject({ code: 'zrzut_niepoprawny' });
  });

  it('rejects a screenshot exceeding the limit already at base64 string length', () => {
    const pngBase64 = 'A'.repeat(Math.ceil(LIMITS.screenshotBytes / 3) * 4 + 8);
    expect(catchError(() => verified({ zrzuty: [{ nazwa: 'uwaga-1.png', pngBase64 }] }))).toMatchObject({ code: 'za_duzy' });
  });

  it('rejects a screenshot 1 byte larger than LIMITS.screenshotBytes (post-decode limit)', () => {
    const pngBase64 = padPng(LIMITS.screenshotBytes + 1).toString('base64');
    expect(catchError(() => verified({ zrzuty: [{ nazwa: 'uwaga-1.png', pngBase64 }] }))).toMatchObject({ code: 'za_duzy' });
  });

  it('accepts a screenshot of exactly LIMITS.screenshotBytes bytes', () => {
    const pngBase64 = padPng(LIMITS.screenshotBytes).toString('base64');
    expect(() => verified({ zrzuty: [{ nazwa: 'uwaga-1.png', pngBase64 }] })).not.toThrow();
  });

  it('rejects markdown larger than the limit', () => {
    expect(catchError(() => verified({ markdown: 'x'.repeat(LIMITS.markdownBytes + 1) }))).toMatchObject({ code: 'za_duzy' });
  });

  it('rejects more screenshots than the limit', () => {
    const zrzuty = Array.from({ length: LIMITS.screenshots + 1 }, (_, i) => ({ nazwa: `uwaga-${i + 1}.png`, pngBase64: PNG1_B64 }));
    expect(catchError(() => verified({ zrzuty }))).toMatchObject({ code: 'za_duzo_zrzutow' });
  });

  it('accepts 50 crops plus a board sketch, but not 51 crops: the sketch has its own slot without changing the crop limit', () => {
    const crops = (count: number) => Array.from({ length: count }, (_, i) => ({ nazwa: `uwaga-${i + 1}.png`, pngBase64: PNG1_B64 }));
    const withSketch = JSON.stringify({ plansza: { obraz: { plik: 'plansza.png', tlo: 'strona' } } });
    expect(() => verified({ json: withSketch, zrzuty: [...crops(LIMITS.screenshotsWithoutBoard), { nazwa: 'plansza.png', pngBase64: PNG1_B64 }] })).not.toThrow();
    expect(catchError(() => verified({ zrzuty: crops(LIMITS.screenshotsWithoutBoard + 1) }))).toMatchObject({ code: 'za_duzo_zrzutow' });
  });

  it('board image must match uwagi.json in both directions', () => {
    const file = { nazwa: 'plansza.png', pngBase64: PNG1_B64 };
    const manifest = (obraz: unknown) => JSON.stringify({ plansza: { obraz } });
    expect(() => verified({ json: manifest({ plik: 'plansza.png', tlo: 'czyste' }), zrzuty: [file] })).not.toThrow();
    expect(() => verified({ json: manifest({ plik: null, tlo: 'czyste' }), zrzuty: [] })).not.toThrow();
    expect(catchError(() => verified({ json: '{}', zrzuty: [file] }))).toMatchObject({ code: 'zrzut_niepoprawny' });
    expect(catchError(() => verified({ json: manifest({ plik: 'plansza.png', tlo: 'czyste' }), zrzuty: [] }))).toMatchObject({ code: 'zrzut_niepoprawny' });
    expect(catchError(() => verified({ json: manifest({ plik: '../x.png', tlo: 'czyste' }), zrzuty: [] }))).toMatchObject({ code: 'zrzut_niepoprawny' });
  });

  it('R9: accepts declared plansza-N.png and rejects undeclared files', () => {
    const manifest = JSON.stringify({ plansza: { obraz: { plik: null, tlo: 'strona', rysunki: [{ numer: 2, plik: 'plansza-2.png' }] } } });
    const file = { nazwa: 'plansza-2.png', pngBase64: PNG1_B64 };
    expect(() => verified({ json: manifest, zrzuty: [file] })).not.toThrow();
    expect(catchError(() => verified({ json: manifest, zrzuty: [file, { nazwa: 'plansza-9.png', pngBase64: PNG1_B64 }] }))).toMatchObject({ code: 'zrzut_niepoprawny' });
    expect(catchError(() => verified({ json: manifest, zrzuty: [] }))).toMatchObject({ code: 'zrzut_niepoprawny' });
    expect(catchError(() => verified({
      json: JSON.stringify({ plansza: { obraz: { plik: null, tlo: 'strona', rysunki: [{ numer: 2, plik: 'plansza-3.png' }] } } }),
      zrzuty: [{ nazwa: 'plansza-3.png', pngBase64: PNG1_B64 }],
    }))).toMatchObject({ code: 'zrzut_niepoprawny' });
  });

  it('accepts a note without a type: host does not require the typ field (FR-025)', () => {
    expect(() => verified({ json: JSON.stringify({ uwagi: [{ numer: 1, typ: null }] }) })).not.toThrow();
  });

  it('rejects unparseable json', () => {
    expect(catchError(() => verified({ json: '{' }))).toMatchObject({ code: 'json_niepoprawny' });
  });

  it.each(['null', '123', '[]', '"x"'])('rejects json %s because a note bundle must be an object', json => {
    expect(catchError(() => verified({ json }))).toMatchObject({ code: 'json_niepoprawny' });
  });

  it('rejects a null bundle with zadanie_niepoprawne rather than TypeError', () => {
    const err = catchError(() => verifyBundle(null));
    expect(err).toBeInstanceOf(HostError);
    expect(err).toMatchObject({ code: 'zadanie_niepoprawne' });
  });

  it('rejects a PNG with a valid header and garbage instead of IEND', () => {
    const garbage = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100, 0x41)]);
    expect(catchError(() => verified({ zrzuty: [{ nazwa: 'uwaga-1.png', pngBase64: garbage.toString('base64') }] }))).toMatchObject({
      code: 'zrzut_niepoprawny',
    });
  });

  it('rejects a bare 8-byte PNG signature', () => {
    const headerOnly = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(catchError(() => verified({ zrzuty: [{ nazwa: 'uwaga-1.png', pngBase64: headerOnly.toString('base64') }] }))).toMatchObject({
      code: 'zrzut_niepoprawny',
    });
  });
});

describe('saveBundle: symlinks in a malicious repo', () => {
  it('.herestt is a symlink outside the project -> sciezka_symlink, victim untouched', async () => {
    const repo = initRepo(base, 'symlink-herestt');
    const target = victim('herestt');
    symlinkSync(target, join(repo, '.herestt'));
    await expect(save(repo)).rejects.toMatchObject({ code: 'sciezka_symlink' });
    expect(readdirSync(target)).toEqual([]);
  });

  it('legacy uwagi-ui as a symlink does not receive writes', async () => {
    const repo = initRepo(base, 'symlink-uwagi');
    const target = victim('uwagi');
    mkdirSync(join(repo, '.scratch'));
    symlinkSync(target, join(repo, '.scratch', 'uwagi-ui'));
    const result = await save(repo);
    expect(result.relativeMdPath).toBe(join('.herestt', ID, 'uwagi.md'));
    expect(readdirSync(target)).toEqual([]);
    expect(existsSync(join(repo, '.herestt', ID, 'uwagi.md'))).toBe(true);
  });

  it('bundle directory is a symlink -> sciezka_symlink, target untouched', async () => {
    const repo = initRepo(base, 'symlink-target');
    const target = victim('target');
    mkdirSync(notesDir(repo), { recursive: true });
    symlinkSync(target, join(notesDir(repo), ID));
    await expect(save(repo)).rejects.toMatchObject({ code: 'sciezka_symlink' });
    expect(readdirSync(target)).toEqual([]);
  });

  it('.herestt is a regular file -> sciezka_symlink', async () => {
    const repo = initRepo(base, 'herestt-file');
    writeFileSync(join(repo, '.herestt'), 'x');
    await expect(save(repo)).rejects.toMatchObject({ code: 'sciezka_symlink' });
  });

  it('.gitignore inside notes dir is a symlink to a victim file -> sciezka_symlink, victim file untouched', async () => {
    const repo = initRepo(base, 'symlink-gitignore');
    const target = victim('gitignore');
    mkdirSync(notesDir(repo), { recursive: true });
    writeFileSync(join(target, 'zshrc'), 'orig');
    symlinkSync(join(target, 'zshrc'), join(notesDir(repo), '.gitignore'));
    await expect(save(repo)).rejects.toMatchObject({ code: 'sciezka_symlink' });
    expect(readFileSync(join(target, 'zshrc'), 'utf8')).toBe('orig');
    expect(readdirSync(target)).toEqual(['zshrc']);
  });
});

describe('saveBundle: persistence, idempotency, and git', () => {
  it('writes uwaga-1.png, uwagi.json, and uwagi.md under .herestt/<id>/ and returns paths', async () => {
    const repo = initRepo(base, 'happy');
    const result = await save(repo);
    expect(result).toEqual({
      bundle: 'zapisana',
      relativeMdPath: join(NOTES_DIR, ID, 'uwagi.md'),
      absoluteMdPath: join(repo, NOTES_DIR, ID, 'uwagi.md'),
      warnings: [],
    });
    const dest = join(notesDir(repo), ID);
    expect(readdirSync(dest).sort()).toEqual(['uwaga-1.png', 'uwagi.json', 'uwagi.md']);
    expect(readFileSync(join(dest, 'uwaga-1.png')).equals(PNG1)).toBe(true);
    expect(readFileSync(join(dest, 'uwagi.json'), 'utf8')).toBe('{}');
    expect(readFileSync(join(dest, 'uwagi.md'), 'utf8')).toBe('# Notes');
  });

  it('retrying a bundle that only exists in the legacy directory does not create a copy in .herestt', async () => {
    const repo = initRepo(base, 'legacy-retry');
    const dir = join(repo, '.scratch', 'uwagi-ui', ID);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'uwagi.md'), '# legacy');
    writeFileSync(join(dir, 'uwagi.json'), JSON.stringify({ uwagi: [{ numer: 1 }] }));
    writeFileSync(join(dir, 'status.json'), JSON.stringify({ uwagi: [{ numer: 1, stan: 'zrobione', komentarz: 'done before' }] }));
    const result = await save(repo);
    expect(result.bundle).toBe('istniejaca');
    expect(result.relativeMdPath).toBe(join('.scratch', 'uwagi-ui', ID, 'uwagi.md'));
    expect(existsSync(join(repo, '.herestt', ID))).toBe(false);
    const { readStatus } = await import('../../src/host/status');
    expect(await readStatus(repo, ID)).toMatchObject({ plik: 'jest', statusy: [{ numer: 1, stan: 'done', komentarz: 'done before' }] });
  });

  it('re-saving the same id with different content -> istniejaca, original content preserved', async () => {
    const repo = initRepo(base, 'idempotency');
    await save(repo, { markdown: '# FIRST', json: '{}' });
    const second = await save(repo, { markdown: '# SECOND', json: '{"x":1}' });
    expect(second.bundle).toBe('istniejaca');
    const dest = join(notesDir(repo), ID);
    expect(readFileSync(join(dest, 'uwagi.md'), 'utf8')).toBe('# FIRST');
    expect(readFileSync(join(dest, 'uwagi.json'), 'utf8')).toBe('{}');
  });

  it('git status --porcelain --untracked-files=all does not list .herestt after saving', async () => {
    const repo = initRepo(base, 'git-status');
    await save(repo);
    const status = execFileSync(bins.git, ['-C', repo, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' });
    expect(status).not.toContain('.herestt');
    expect(existsSync(join(repo, '.scratch'))).toBe(false);
  });

  it('bundle files have mode 0600 and directories have mode 0700', async () => {
    const repo = initRepo(base, 'permissions');
    await save(repo);
    const dest = join(notesDir(repo), ID);
    for (const file of [join(dest, 'uwaga-1.png'), join(dest, 'uwagi.json'), join(dest, 'uwagi.md'), join(notesDir(repo), '.gitignore')]) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    for (const dir of [notesDir(repo), dest]) {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
  });
});

describe('saveBundle: red-team regressions', () => {
  it('committed .herestt/.gitignore with "!*" -> save succeeds, warnings includes nie_ignorowane, file untouched', async () => {
    const repo = initRepo(base, 'gitignore-hostile');
    mkdirSync(notesDir(repo), { recursive: true });
    writeFileSync(join(notesDir(repo), '.gitignore'), '!*\n');
    const result = await save(repo);
    expect(result.bundle).toBe('zapisana');
    expect(result.warnings).toContain('nie_ignorowane');
    expect(readFileSync(join(notesDir(repo), '.gitignore'), 'utf8')).toBe('!*\n');
  });

  it('.tmp-* directory older than 1 h is cleaned up after a successful save; fresh .tmp-* remains', async () => {
    const repo = initRepo(base, 'cleanup-tmp');
    const root = notesDir(repo);
    mkdirSync(root, { recursive: true });
    const stale = join(root, '.tmp-stale');
    mkdirSync(stale);
    writeFileSync(join(stale, 'leftover.png'), 'x');
    const twoHoursAgo = (Date.now() - 2 * 60 * 60 * 1000) / 1000;
    utimesSync(stale, twoHoursAgo, twoHoursAgo);
    const fresh = join(root, '.tmp-fresh');
    mkdirSync(fresh);

    await save(repo);

    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it('3 concurrent saveBundle calls with the same id: all succeed, exactly one zapisana, rest istniejaca, no .tmp-* left', async () => {
    const repo = initRepo(base, 'concurrency');
    const bundle = verified();
    const results = await Promise.all([saveBundle(bins, repo, bundle), saveBundle(bins, repo, bundle), saveBundle(bins, repo, bundle)]);
    expect(results.filter(r => r.bundle === 'zapisana')).toHaveLength(1);
    expect(results.filter(r => r.bundle === 'istniejaca')).toHaveLength(2);
    const root = notesDir(repo);
    expect(readdirSync(root).filter(n => n.startsWith('.tmp-'))).toEqual([]);
    expect(readFileSync(join(root, ID, 'uwagi.md'), 'utf8')).toBe('# Notes');
  });

  it('empty existing bundle directory (without uwagi.md) -> wewnetrzny error, not istniejaca', async () => {
    const repo = initRepo(base, 'empty-bundle');
    mkdirSync(join(notesDir(repo), ID), { recursive: true });
    await expect(save(repo)).rejects.toMatchObject({ code: 'wewnetrzny' });
    expect(readdirSync(join(notesDir(repo), ID))).toEqual([]);
  });

  it('very long project path (~980 B) -> za_duzy, without raw ENAMETOOLONG', async () => {
    const segment = 'd'.repeat(200);
    const repoName = 'long';
    const tail = `/${repoName}`;
    const targetLen = 980;
    let p = base;
    while (Buffer.byteLength(p) + segment.length + 1 + tail.length <= targetLen) {
      p = join(p, segment);
      mkdirSync(p);
    }
    const remaining = targetLen - Buffer.byteLength(p) - tail.length;
    if (remaining > 1) {
      p = join(p, 'e'.repeat(remaining - 1));
      mkdirSync(p);
    }
    const repo = initRepo(p, repoName);
    expect(Buffer.byteLength(repo)).toBeGreaterThan(950);
    await expect(save(repo)).rejects.toMatchObject({ code: 'za_duzy' });
  });
});

describe('existingBundlePath', () => {
  it('returns the path for an existing bundle', async () => {
    const repo = initRepo(base, 'existing-path');
    await save(repo);
    expect(await existingBundlePath(repo, ID)).toEqual({
      bundle: 'istniejaca',
      relativeMdPath: join(NOTES_DIR, ID, 'uwagi.md'),
      absoluteMdPath: join(repo, NOTES_DIR, ID, 'uwagi.md'),
      warnings: [],
    });
  });

  it('throws id_niepoprawne for a non-existent bundle', async () => {
    const repo = initRepo(base, 'missing-bundle');
    await save(repo);
    await expect(existingBundlePath(repo, '2026-10-09-1300-zzzzzz')).rejects.toMatchObject({ code: 'id_niepoprawne' });
  });

  it('legacy bundle without .herestt still resolves to .scratch/uwagi-ui', async () => {
    const repo = initRepo(base, 'legacy-path');
    const dir = join(repo, '.scratch', 'uwagi-ui', ID);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'uwagi.md'), '# legacy');
    expect(await existingBundlePath(repo, ID)).toMatchObject({
      bundle: 'istniejaca',
      relativeMdPath: join('.scratch', 'uwagi-ui', ID, 'uwagi.md'),
    });
  });

  it('throws id_niepoprawne when neither .herestt nor .scratch exists', async () => {
    const repo = initRepo(base, 'no-scratch');
    await expect(existingBundlePath(repo, ID)).rejects.toMatchObject({ code: 'id_niepoprawne' });
  });

  it('treats missing bundle when .scratch is a symlink as id_niepoprawne, target untouched', async () => {
    const repo = initRepo(base, 'scratch-symlink-read');
    const target = victim('read');
    symlinkSync(target, join(repo, '.scratch'));
    await expect(existingBundlePath(repo, ID)).rejects.toMatchObject({ code: 'id_niepoprawne' });
    expect(readdirSync(target)).toEqual([]);
  });
});

describe('truncated PNG', () => {
  it('valid header and IHDR without trailing IEND -> zrzut_niepoprawny', () => {
    const truncated = PNG1.subarray(0, PNG1.length - 12).toString('base64').padEnd(Math.ceil((PNG1.length - 12) / 3) * 4, '=');
    expect(() => verifyBundle(rawBundle({ zrzuty: [{ nazwa: 'uwaga-1.png', pngBase64: truncated }] }))).toThrow(
      expect.objectContaining({ code: 'zrzut_niepoprawny' }),
    );
  });
});

describe('Codex review regressions (codex-host.md)', () => {
  /** 1x1 PNG with overridden IHDR dimensions — tiny file, huge decoded image. */
  function pngWithDimensions(width: number, height: number): string {
    const buf = Buffer.from(PNG1);
    buf.writeUInt32BE(width, 16);
    buf.writeUInt32BE(height, 20);
    return buf.toString('base64');
  }

  it('#7: 16384x16384 (268M pixels) in 70 bytes -> zrzut_niepoprawny; 8000x5000 passes', () => {
    expect(() => verifyBundle(rawBundle({ zrzuty: [{ nazwa: 'uwaga-1.png', pngBase64: pngWithDimensions(16384, 16384) }] }))).toThrow(
      expect.objectContaining({ code: 'zrzut_niepoprawny' }),
    );
    expect(() => verifyBundle(rawBundle({ zrzuty: [{ nazwa: 'uwaga-1.png', pngBase64: pngWithDimensions(8000, 5000) }] }))).not.toThrow();
  });

  it('#9: retry after a dropped response still warns that the bundle is not ignored', async () => {
    const repo = initRepo(base, 'retry-warning');
    mkdirSync(notesDir(repo), { recursive: true });
    writeFileSync(join(notesDir(repo), '.gitignore'), '!*\n');
    expect((await save(repo)).warnings).toEqual(['nie_ignorowane']);
    const retry = await save(repo);
    expect(retry).toMatchObject({ bundle: 'istniejaca', warnings: ['nie_ignorowane'] });
  });
});

describe('story v2', () => {
  const story = {
    id: 'h',
    zrzuty: [
      {
        id: 'z',
        szerokosc: 1,
        wysokosc: 1,
        kontekstStrony: { url: 'https://a/', czas: 'now' },
        plik: 'zrzut-1.png',
        oryginal: 'zrzut-1-oryginal.png',
        adnotacje: [{ id: 'a', numer: 1, narzedzie: 'tekst', punkty: [{ x: 0.5, y: 0.5 }], kolor: '#ff0000', etykieta: 'Here', komentarz: 'Fix' }],
      },
    ],
  };
  const images = ['zrzut-1.png', 'zrzut-1-oryginal.png'].map(nazwa => ({ nazwa, pngBase64: PNG1_B64 }));

  it('accepts a complete pair, rejects missing original, wrong numbering, and extra PNGs', () => {
    expect(verified({ json: JSON.stringify({ uwagi: [], historyjka: story }), zrzuty: images }).files).toHaveLength(2);
    expect(() => verified({ json: JSON.stringify({ uwagi: [], historyjka: story }), zrzuty: images.slice(0, 1) })).toThrow('Missing PNG pair');
    const bad = structuredClone(story);
    bad.zrzuty[0]!.adnotacje[0]!.numer = 2;
    expect(() => verified({ json: JSON.stringify({ uwagi: [], historyjka: bad }), zrzuty: images })).toThrow('numbering');
    expect(() => verified({ json: JSON.stringify({ uwagi: [], historyjka: story }), zrzuty: [...images, { nazwa: 'zrzut-9.png', pngBase64: PNG1_B64 }] })).toThrow();
    expect(() => verified({ zrzuty: images })).toThrow('without story manifest');
  });
});
