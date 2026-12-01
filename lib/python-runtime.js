/**
 * Locate a Python interpreter that can run the tkinter companion.
 *
 * The desktop build ships its own runtime and advertises it through
 * `DSH_PRIMARY_RUNTIME`; untiled consoles are avoided by preferring
 * `pythonw.exe`. When the variable is missing (a source checkout) we fall back
 * to whatever `python` resolves to on PATH.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * @param {object} [options]
 * @param {Record<string, string | undefined>} [options.env] - Environment to read.
 * @param {(path: string) => boolean} [options.exists] - Filesystem probe.
 * @returns Path to the interpreter, or `'python'` as a last resort.
 */
export function resolvePythonRuntime({ env = process.env, exists = existsSync } = {}) {
  const base = env.DSH_PRIMARY_RUNTIME;
  if (base) {
    const dependencies = join(base, 'dependencies', 'python');
    const windowless = join(dependencies, 'pythonw.exe');
    if (exists(windowless)) return windowless;
    const console = join(dependencies, 'python.exe');
    if (exists(console)) return console;
  }
  return 'python';
}
