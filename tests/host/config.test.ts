import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/host/config';
import { realBinaries, tempDir } from './helpers';

const base = tempDir();
let counter = 0;

function dirWithConfig(content: unknown, mode = 0o600): string {
  const dir = join(base, `c${counter++}`);
  mkdirSync(dir);
  const file = join(dir, 'config.json');
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  chmodSync(file, mode);
  return dir;
}

const validConfig = () => ({ wersja: 1, idWtyczki: 'hlpoejokkmdlocmplaodddcgcimfmpoi', binarki: realBinaries('/usr/bin/true') });

describe('loadConfig', () => {
  it('accepts a valid 0600 file with existing binaries', async () => {
    const cfg = await loadConfig(dirWithConfig(validConfig()));
    expect(cfg.binarki.herdr).toBe('/usr/bin/true');
    expect(cfg.idWtyczki).toBe('hlpoejokkmdlocmplaodddcgcimfmpoi');
  });

  it('rejects a file readable by others (another user could swap binaries)', async () => {
    await expect(loadConfig(dirWithConfig(validConfig(), 0o644))).rejects.toMatchObject({ code: 'konfiguracja' });
  });

  it('rejects a symlinked config.json', async () => {
    const source = dirWithConfig(validConfig());
    const dir = join(base, 'with-symlink');
    mkdirSync(dir);
    symlinkSync(join(source, 'config.json'), join(dir, 'config.json'));
    await expect(loadConfig(dir)).rejects.toMatchObject({ code: 'konfiguracja' });
  });

  it('rejects relative and nonexistent binary paths', async () => {
    await expect(loadConfig(dirWithConfig({ ...validConfig(), binarki: { ...validConfig().binarki, git: 'git' } }))).rejects.toMatchObject({
      code: 'konfiguracja',
    });
    await expect(
      loadConfig(dirWithConfig({ ...validConfig(), binarki: { ...validConfig().binarki, herdr: '/no/such/herdr' } })),
    ).rejects.toThrow(/installer/);
  });

  it('rejects invalid extension id, malformed JSON, and missing file', async () => {
    await expect(loadConfig(dirWithConfig({ ...validConfig(), idWtyczki: 'abc' }))).rejects.toMatchObject({ code: 'konfiguracja' });
    await expect(loadConfig(dirWithConfig('{'))).rejects.toMatchObject({ code: 'konfiguracja' });
    await expect(loadConfig(join(base, 'missing'))).rejects.toThrow(/installer/);
  });

  it('herdr is optional: missing herdr works, configured broken path is an error (T261)', async () => {
    const without = validConfig() as { binarki: Record<string, unknown> };
    delete without.binarki.herdr;
    const cfg = await loadConfig(dirWithConfig(without));
    expect(cfg.binarki.herdr).toBeUndefined();
    await expect(
      loadConfig(dirWithConfig({ ...validConfig(), binarki: { ...validConfig().binarki, herdr: '/no/such/herdr' } })),
    ).rejects.toMatchObject({ code: 'konfiguracja' });
  });

  it('hc is optional: older config without hc works, valid hc is kept, broken hc is rejected (T208)', async () => {
    const without = validConfig() as { binarki: Record<string, unknown> };
    delete without.binarki.hc;
    const cfg = await loadConfig(dirWithConfig(without));
    expect(cfg.binarki.hc).toBeUndefined();
    const withHc = await loadConfig(dirWithConfig({ ...validConfig(), binarki: { ...validConfig().binarki, hc: '/usr/bin/true' } }));
    expect(withHc.binarki.hc).toBe('/usr/bin/true');
    await expect(loadConfig(dirWithConfig({ ...validConfig(), binarki: { ...validConfig().binarki, hc: 'hc' } }))).rejects.toMatchObject({
      code: 'konfiguracja',
    });
    await expect(loadConfig(dirWithConfig({ ...validConfig(), binarki: { ...validConfig().binarki, hc: '/no/such/hc' } }))).rejects.toMatchObject({
      code: 'konfiguracja',
    });
  });
});
