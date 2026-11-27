import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildDistForTests } from './helpers';

const DIST = join(import.meta.dirname, '../../dist');

it('T217: subsequent calls do not rebuild dist while another test file is already using it', async () => {
  await buildDistForTests();
  // A rebuild runs `rm -rf dist/`, which would delete this sentinel file.
  const sentinel = join(DIST, '.test-sentinel');
  writeFileSync(sentinel, 'x');
  try {
    await Promise.all([buildDistForTests(), buildDistForTests()]);
    expect(existsSync(sentinel)).toBe(true);
    expect(existsSync(join(DIST, 'host/host.mjs'))).toBe(true);
  } finally {
    rmSync(sentinel, { force: true });
  }
}, 120_000);
