/**
 * Builds the local package components: native host, CLI installer (`heresthething`), and MCP server.
 *
 * Single source for two repositories: the private repo calls `buildLocal` from `scripts/build.mjs`,
 * and the public npm package repo executes this file directly (`npm run build`).
 *
 * dist/host/host.mjs       native messaging host bundle (zero runtime deps)
 * dist/host/installer.mjs  CLI installer
 * dist/mcp/mcp.mjs         MCP server bundle
 *
 * `hostHash` hashes only the host's input files so the public package build and the private
 * extension build produce the exact same `BUILD_HASH` when host sources match.
 */

import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { chmod, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Output directory (defaults to `<root>/dist`).
 * `HERESTT_DIST` (must be an absolute path inside the system temp dir) lets parallel
 * tests run builds without deleting each other's `dist/`.
 */
export function outputDir(root) {
  const override = process.env.HERESTT_DIST;
  if (override === undefined || override === '') return join(root, 'dist');
  if (!isAbsolute(override)) {
    throw new Error('HERESTT_DIST must be an absolute path so cwd cannot change the target');
  }
  const full = resolve(override);
  const bases = [resolve(tmpdir())];
  try { bases.push(realpathSync(tmpdir())); } catch { /* tmpdir without realpath */ }
  const inside = bases.some(base => {
    const rel = relative(base, full);
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  });
  if (!inside) {
    throw new Error(`HERESTT_DIST must lie inside the temp directory, got ${full}`);
  }
  return full;
}

export async function packageVersion(root) {
  return JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
}

/**
 * Computes a deterministic 12-char SHA-256 hash of the host's bundled inputs.
 * Ping returns this hash so the extension can detect an out-of-date host build.
 * Anchored with `absWorkingDir: root` so the hash is independent of cwd.
 */
export async function hostHash(root) {
  const probe = await build({
    bundle: true,
    absWorkingDir: root,
    entryPoints: [join(root, 'src/host/host.ts')],
    format: 'esm',
    platform: 'node',
    target: 'node22',
    logLevel: 'silent',
    write: false,
    metafile: true,
    define: { BUILD_HASH: '""' },
  });
  const hash = createHash('sha256');
  for (const input of Object.keys(probe.metafile.inputs).sort()) {
    hash.update(input).update(await readFile(join(root, input)));
  }
  return hash.digest('hex').slice(0, 12);
}

/** Bundles the native host, installer CLI, and MCP server into `dist`. */
export async function buildLocal({ root, dist, hash, version }) {
  const DEFINES = { BUILD_HASH: JSON.stringify(hash), PACKAGE_VERSION: JSON.stringify(version) };
  const common = {
    bundle: true,
    target: 'node22',
    format: 'esm',
    platform: 'node',
    sourcemap: false,
    logLevel: 'warning',
    legalComments: 'none',
    absWorkingDir: root,
  };

  await build({
    ...common,
    entryPoints: [join(root, 'src/host/host.ts')],
    outfile: join(dist, 'host', 'host.mjs'),
    define: { ...DEFINES, HOST_VERSION: JSON.stringify(version) },
  });

  // Installer stays outside `hostHash`: preview, write, doctor, undo (`heresthething` bin).
  await build({
    ...common,
    entryPoints: [join(root, 'src/host/installer.ts')],
    outfile: join(dist, 'host', 'installer.mjs'),
    banner: { js: '#!/usr/bin/env node' },
  });
  await chmod(join(dist, 'host', 'installer.mjs'), 0o755);

  // MCP server stays outside `hostHash` so MCP edits do not require reloading the extension.
  await build({
    ...common,
    entryPoints: [join(root, 'src/mcp/entry.ts')],
    outfile: join(dist, 'mcp', 'mcp.mjs'),
    define: { ...DEFINES },
  });
}

// Executed directly (public package repo): build host, installer, and MCP server.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const dist = outputDir(root);
  await rm(dist, { recursive: true, force: true });
  const hash = await hostHash(root);
  await buildLocal({ root, dist, hash, version: await packageVersion(root) });
  console.log(`[build] ready -> dist/ (host, installer, MCP; hash ${hash})`);
}
