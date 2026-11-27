import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import type { Binaries } from '../../src/host/config';

const ROOT = join(import.meta.dirname, '../..');

/** Fingerprint of build inputs: added, edited, or deleted files change the digest. */
function sourceFingerprint(): string {
  let count = 0;
  let newest = 0;
  const visit = (path: string): void => {
    const stat = statSync(path);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path)) visit(join(path, entry));
      return;
    }
    count++;
    newest = Math.max(newest, stat.mtimeMs);
  };
  for (const entry of ['src', 'host', 'scripts', 'package.json']) {
    if (existsSync(join(ROOT, entry))) visit(join(ROOT, entry));
  }
  return `${count}:${newest}`;
}

/**
 * Ensures `dist/` is built once per source state across parallel test processes.
 * Uses an atomic lock directory outside `dist/` (since `npm run build` removes `dist/`).
 * A lock older than 2 minutes is treated as stale after a crashed process.
 */
export async function buildDistForTests(): Promise<void> {
  const lockDir = join(ROOT, 'node_modules', '.dist-build-lock');
  for (;;) {
    try {
      mkdirSync(lockDir);
    } catch {
      await new Promise<void>(resolve => {
        setTimeout(resolve, 300);
      });
      try {
        if (Date.now() - statSync(lockDir).mtimeMs > 120_000) rmSync(lockDir, { force: true, recursive: true });
      } catch {
        // Lock was just released — retry on the next iteration.
      }
      continue;
    }
    try {
      const stampFile = join(ROOT, 'dist', '.source-fingerprint');
      const fingerprint = sourceFingerprint();
      if (!existsSync(stampFile) || readFileSync(stampFile, 'utf8') !== fingerprint) {
        execFileSync('npm', ['run', '--silent', 'build'], { cwd: ROOT, stdio: 'pipe' });
        writeFileSync(stampFile, fingerprint);
      }
    } finally {
      rmSync(lockDir, { force: true, recursive: true });
    }
    return;
  }
}

/** Creates a realpath-resolved temporary directory (on macOS `/var` -> `/private/var`), cleaned up after the test file. */
export function tempDir(prefix = 'herestt-host-'): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function which(name: string): string {
  return execFileSync('/usr/bin/which', [name]).toString().trim();
}

/** Real host binaries from PATH so resolve/storage tests run against real `git` and `lsof`. */
export function realBinaries(herdr = '/usr/bin/false'): Binaries {
  return { git: which('git'), lsof: which('lsof'), herdr };
}

export function initRepo(parent: string, name: string): string {
  const path = join(parent, name);
  execFileSync(which('git'), ['init', '-q', path]);
  return realpathSync(path);
}
