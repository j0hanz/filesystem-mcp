// Side-effect module: pins FS_MAX_WATCHERS to 1 before watcher-registry.ts reads
// it at module load. Import it first in a test file; node:test runs each file in
// its own process, so the cap does not leak into other files.
process.env['FS_MAX_WATCHERS'] = '1';
