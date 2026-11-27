import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

/**
 * S-33 phase 5 (D19): static guard against quietly introducing network or filesystem write calls
 * into diagnostics modules (complements runtime leak tests in `doctor.test.ts`).
 */

const ROOT = join(import.meta.dirname, '../..');
const readSource = (relPath: string): string =>
  readFileSync(join(ROOT, relPath), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

// The public local-only repo (S-37) does not include the extension. In the full repo the report must exist.
const HAS_EXTENSION = existsSync(join(ROOT, 'src/ext'));
const EXTENSION_REPORT = HAS_EXTENSION ? ['src/ext/polaczenie/raport.ts'] : [];
const FILES = ['src/shared/diagnostics.ts', 'src/host/doctor.ts', ...EXTENSION_REPORT];
const NETWORK = /node:(net|http|https|http2|dns|tls|dgram)\b|\bundici\b|\bfetch\s*\(|XMLHttpRequest|\bWebSocket\b|sendBeacon|EventSource/;
const WRITE = /\b(writeFile|writeFileSync|appendFile|appendFileSync|mkdir|mkdirSync|rm|rmSync|rmdir|rmdirSync|unlink|unlinkSync|rename|renameSync|chmod|chmodSync|copyFile|copyFileSync|createWriteStream|symlink|symlinkSync|truncate|truncateSync)\b/;

describe('D19 diagnostics static guard', () => {
  test.each(FILES)('%s makes no network calls', file => {
    expect(readSource(file).match(NETWORK)?.[0]).toBeUndefined();
  });

  test('doctor.ts neither imports nor calls filesystem write functions', () => {
    expect(readSource('src/host/doctor.ts').match(WRITE)?.[0]).toBeUndefined();
  });

  test('doctor.ts never invokes mcp add or mcp remove', () => {
    expect(readSource('src/host/doctor.ts')).not.toMatch(/['"]add['"]|['"]remove['"]/);
  });

  test('shared core and extension report import nothing from node:* or host/', () => {
    for (const file of ['src/shared/diagnostics.ts', ...EXTENSION_REPORT]) {
      const imports = [...readSource(file).matchAll(/from\s+'([^']+)'/g)].map(m => m[1] ?? '');
      for (const spec of imports) {
        expect(spec, `${file}: ${spec}`).not.toMatch(/^node:|host\//);
      }
    }
  });

  test('guard detects forbidden patterns (positive control)', () => {
    expect('import x from "node:http"').toMatch(NETWORK);
    expect('fetch(url)').toMatch(NETWORK);
    expect('writeFileSync(a, b)').toMatch(WRITE);
    expect('lstatSync(a)').not.toMatch(WRITE);
  });
});
