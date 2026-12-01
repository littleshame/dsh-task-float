/**
 * Copy the window sources from the companion repository into this bundle.
 *
 *     node scripts/sync-companion.mjs [path-to-companion-repo]
 *
 * The Host resolves `companion.py` relative to its own module, so the plugin
 * ships a snapshot of the window next to `index.js`. The window itself is
 * maintained in the `task-float-companion` repository: edit it there, then run
 * this script — never edit the snapshot in this repository.
 */

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = resolve(
  process.argv[2] ?? process.env.TASK_FLOAT_COMPANION ?? join(root, '..', 'task-float-companion'),
);

/** Files copied verbatim: the window and the tests that guard it. */
const FILES = [
  'companion.py',
  'companion_platform.py',
  'test/test_companion.py',
  'test/test_companion_process.py',
  'test/test_platform.py',
];

if (!existsSync(join(source, 'companion.py'))) {
  console.error(
    `sync-companion: ${source} does not look like the companion repo (no companion.py); ` +
      'pass the path as an argument or set TASK_FLOAT_COMPANION',
  );
  process.exit(1);
}

for (const rel of FILES) {
  const from = join(source, rel);
  if (!existsSync(from)) {
    console.error(`sync-companion: missing ${from}`);
    process.exit(1);
  }
  const to = join(root, rel);
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
  console.log(`synced ${rel}`);
}
console.log(`companion snapshot updated from ${source}`);
