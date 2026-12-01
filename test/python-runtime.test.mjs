import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { resolvePythonRuntime } from '../lib/python-runtime.js';

/** Fake filesystem probe that only knows the listed paths. */
function files(...known) {
  const present = new Set(known);
  return (path) => present.has(path);
}

test('prefers the windowless interpreter shipped with the desktop runtime', () => {
  const base = join('C:', 'Program Files', 'DeepSeek Harness', 'runtime');
  const pythonw = join(base, 'dependencies', 'python', 'pythonw.exe');
  const python = join(base, 'dependencies', 'python', 'python.exe');

  const chosen = resolvePythonRuntime({
    env: { DSH_PRIMARY_RUNTIME: base },
    exists: files(pythonw, python),
  });
  assert.equal(chosen, pythonw);
});

test('falls back to the console interpreter when pythonw is missing', () => {
  const base = join('C:', 'runtime');
  const python = join(base, 'dependencies', 'python', 'python.exe');

  const chosen = resolvePythonRuntime({
    env: { DSH_PRIMARY_RUNTIME: base },
    exists: files(python),
  });
  assert.equal(chosen, python);
});

test('falls back to PATH python when the runtime variable is absent', () => {
  assert.equal(resolvePythonRuntime({ env: {}, exists: files() }), 'python');
});

test('falls back to PATH python when the runtime directory holds no interpreter', () => {
  const chosen = resolvePythonRuntime({
    env: { DSH_PRIMARY_RUNTIME: join('D:', 'broken') },
    exists: files(),
  });
  assert.equal(chosen, 'python');
});
