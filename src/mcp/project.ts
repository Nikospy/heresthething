import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { LEGACY_NOTES_DIR, NOTES_DIR } from '../host/storage';

/** Agents may be launched in a repo subdirectory while note bundles live at the repo root. */
export function findProject(start: string): string {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, '.git')) || existsSync(join(dir, NOTES_DIR)) || existsSync(join(dir, LEGACY_NOTES_DIR))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) return resolve(start);
    dir = parent;
  }
}
