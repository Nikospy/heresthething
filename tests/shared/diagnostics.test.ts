import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { SYMPTOMS, firstAction, hasError, mask, render, row, safely, type Row } from '../../src/shared/diagnostics';

/** S-33 phase 1 (D1–D4): diagnostic report core. Pure text, no I/O. */

const ROOT = join(import.meta.dirname, '../..');
const MASKS = [
  { prefix: '/home/alice', as: '~' },
  { prefix: '/private/var/x/profile', as: '<profile>' },
  { prefix: '/private/var/x', as: '<tmp>' },
];

describe('D1 mask', () => {
  test('prefixes collapse to ~ and <profile>, longest first, respecting path segment boundaries', () => {
    expect(mask('/home/alice/.config/herestt/config.json', MASKS)).toBe('~/.config/herestt/config.json');
    expect(mask('/private/var/x/profile/herestt', MASKS)).toBe('<profile>/herestt');
    expect(mask('/private/var/x/other', MASKS)).toBe('<tmp>/other');
    expect(mask('/home/alicia/a', MASKS)).toBe('/home/alicia/a');
    expect(mask('/home/alice', MASKS)).toBe('~');
  });

  test.each([
    ['sk-abcdefghijklmnop1234', 'sk-'],
    ['ghp_ABCDEFGHIJKLMNOPQRSTU', 'ghp_'],
    ['xoxb-12345678-abcdefgh', 'xoxb-'],
    ['Bearer eyJhbGciOiJIUzI1NiJ9.abc', 'eyJ'],
    ['token=secretvalue123', 'secretvalue'],
    ['API_KEY: "secret value"', 'secret'],
    ['hasło=zaq12wsx', 'zaq12'],
    [`seq ${'a1B2'.repeat(12)} end`, 'a1B2a1B2'],
    // Concatenated at runtime so secret scanners in the public repo do not flag an AWS-shaped literal (S-37).
    [`AKIA${'ABCDEFGHIJKLMNOP'}`, 'AKIA'],
  ])('secret %s is redacted', (input, canary) => {
    const result = mask(input);
    expect(result).not.toContain(canary.length > 4 ? canary : input);
    expect(result).toContain('[redacted]');
  });

  test('extension id (32 chars a-p) is preserved', () => {
    const id = 'abcdefghijklmnopabcdefghijklmnop';
    expect(mask(`chrome-extension://${id}/`)).toContain(id);
  });

  test('ESC, NUL, and newlines are stripped into a single line', () => {
    const result = mask('a\u001b[31mb\u0000c\nd\r\ne\tf');
    expect(result).toBe('a[31mbc d e f');
    expect(result).not.toMatch(/[\u0000-\u001f]/);
  });

  test('1 MB input: <= 300 chars, no exception, fast', () => {
    const start = Date.now();
    const result = mask('x '.repeat(500_000), MASKS);
    expect(result.length).toBeLessThanOrEqual(300);
    expect(result.endsWith('…')).toBe(true);
    expect(Date.now() - start).toBeLessThan(1000);
  });

  test('non-string input does not throw', () => {
    expect(mask(undefined)).toBe('undefined');
    expect(mask(42)).toBe('42');
    expect(mask({ toString() { throw new Error('x'); } })).toBe('');
    expect(mask(null)).toBe('null');
  });
});

describe('D2 render', () => {
  test('text, action, title, and header all pass through mask', () => {
    const canary = 'token=CANARY12345 /home/alice/secret';
    const r: Row = { level: 'error', code: 'x', text: canary, action: canary };
    const result = render([canary], [{ title: canary, rows: [r] }], 'pl', MASKS);
    expect(result).not.toContain('CANARY12345');
    expect(result).not.toContain('/home/alice');
    expect(result).toContain('~/secret');
  });

  test('labels and action wording in both languages', () => {
    const plRow = row('error', 'plik_brak:mcp.mjs', 'pl', { detail: 'mcp.mjs', command: 'npx heresthething@1.2.3' });
    expect(render([], [{ title: 'T', rows: [plRow] }], 'pl')).toMatch(/\[błąd\] {2}plik_brak:mcp\.mjs: .*\(mcp\.mjs\)\n {8}Działanie: .*npx heresthething@1\.2\.3/);
    const enRow = row('warn', 'agent_bez_wpisu', 'en', { command: 'npx heresthething@1.2.3' });
    expect(render([], [{ title: 'T', rows: [enRow] }], 'en')).toMatch(/\[warn\] {2}agent_bez_wpisu: .*\n {8}Action: /);
  });

  test('action is attached only for warn and error', () => {
    expect(row('info', 'plik_brak', 'pl').action).toBeUndefined();
    expect(row('ok', 'plik_brak', 'pl').action).toBeUndefined();
    expect(row('warn', 'plik_brak', 'pl').action).toContain('npx heresthething');
  });

  test('hasError and firstAction: error takes priority over warn', () => {
    const warnRow = row('warn', 'agent_bez_wpisu', 'pl', { command: 'A' });
    const errorRow = row('error', 'plik_brak', 'pl', { command: 'B' });
    expect(hasError([{ title: 't', rows: [warnRow] }])).toBe(false);
    expect(hasError([{ title: 't', rows: [warnRow, errorRow] }])).toBe(true);
    expect(firstAction([{ title: 't', rows: [warnRow, errorRow] }])).toContain('B');
    expect(firstAction([{ title: 't', rows: [warnRow] }])).toContain('A');
    expect(firstAction([{ title: 't', rows: [row('info', 'system', 'pl')] }])).toBeUndefined();
  });
});

describe('D3 safely', () => {
  test.each([
    ['exception', () => { throw new Error('boom'); }],
    ['invalid shape', () => ({ not: 'a row' }) as unknown as Row],
    ['array with garbage', () => [row('ok', 'system', 'pl'), 42] as unknown as Row[]],
    ['null', () => null as unknown as Row],
    ['string', () => 'x' as unknown as Row],
  ])('%s -> single error row kontrola_nieudana', (_label, fn) => {
    const result = safely('probe', fn, 'pl');
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ level: 'error', code: 'kontrola_nieudana:probe' });
  });

  test('undefined yields no rows, valid row passes through, and the rest of the report continues', () => {
    expect(safely('a', () => undefined, 'pl')).toEqual([]);
    const ok = row('ok', 'system', 'pl');
    expect(safely('a', () => ok, 'pl')).toEqual([ok]);
    const combined = [
      ...safely('a', () => { throw new Error('x'); }, 'pl'),
      ...safely('b', () => ok, 'pl'),
    ];
    expect(combined.map(r => r.code)).toEqual(['kontrola_nieudana:a', 'system']);
  });
});

describe('D4 symptoms dictionary', () => {
  test('every entry has pl and en wording, and action is present in both languages or neither', () => {
    for (const [code, s] of Object.entries(SYMPTOMS)) {
      expect(s.pl.length, code).toBeGreaterThan(0);
      expect(s.en.length, code).toBeGreaterThan(0);
      expect(s.actionPl === undefined, code).toBe(s.actionEn === undefined);
    }
  });

  test('unknown code throws (programmer error), known code with suffix succeeds', () => {
    expect(() => row('ok', 'no_such_code', 'pl')).toThrow();
    expect(row('ok', 'plik_brak:host.mjs', 'pl').code).toBe('plik_brak:host.mjs');
  });

  test('all symptom codes used in doctor.ts and raport.ts exist in SYMPTOMS', () => {
    for (const file of ['src/host/doctor.ts', 'src/ext/polaczenie/raport.ts']) {
      const path = join(ROOT, file);
      if (!existsSync(path)) continue;
      const source = readFileSync(path, 'utf8');
      const used = [...source.matchAll(/\b(?:row|wiersz)\(\s*[^,]+,\s*[`'"]([a-z_]+)/g)].map(m => m[1] ?? '');
      expect(used.length, file).toBeGreaterThan(0);
      for (const code of used) expect(SYMPTOMS[code], `${file}: ${code}`).toBeDefined();
    }
  });

  test('the same code yields the same sentence regardless of caller options', () => {
    expect(row('error', 'host_padl', 'pl', { command: 'X' }).text).toBe(row('error', 'host_padl', 'pl', { command: 'Y' }).text);
  });
});
