import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// Same build-time constants as scripts/build-local.mjs injects into the bundles.
export default defineConfig({
  define: {
    BUILD_HASH: '"test-hash"',
    PACKAGE_VERSION: JSON.stringify(JSON.parse(readFileSync('package.json', 'utf8')).version),
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
});
