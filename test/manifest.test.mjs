import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Read and parse a JSON file from the bundle. */
function readJson(rel) {
  return JSON.parse(readFileSync(join(root, rel), 'utf8'));
}

const manifest = readJson('package.json');

test('manifest is a publishable ESM bundle with a patch', () => {
  assert.equal(manifest.name, 'dsh-task-float');
  assert.ok(!manifest.name.includes('/'), 'bundle name stays unscoped');
  assert.equal(manifest.type, 'module');
  assert.notEqual(manifest.private, true, 'the package must stay publishable to npm');
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
});

test('manifest exports every runtime entry', () => {
  assert.equal(manifest.exports['.'], './index.js');
  assert.equal(manifest.exports['./client'], './client.js');
  assert.equal(manifest.exports['./icon'], './icon.svg');
  assert.ok(manifest.exports['./locale/*.json']);
});

test('manifest declares a web client half', () => {
  const client = manifest.dsh.client;
  assert.equal(client.platform, 'web');
  assert.ok(Array.isArray(client.inject));
});

test('every shipped file exists', () => {
  const declared = manifest.files ?? [];
  assert.ok(declared.length > 0);
  // `files` lists directory entries too; check each direct file reference.
  for (const entry of declared) {
    if (entry.includes('*') || entry === 'docs') continue;
    assert.ok(existsSync(join(root, entry)), `missing shipped file: ${entry}`);
  }
  for (const required of [
    'index.js',
    'client.js',
    'companion.py',
    'companion_platform.py',
    'lib/tracker.js',
    'lib/companion-supervisor.js',
    'lib/open-bridge.js',
    'lib/python-runtime.js',
    'lib/supervisor-policy.js',
    'docs/DETAIL.md',
  ]) {
    assert.ok(existsSync(join(root, required)), `missing ${required}`);
  }
});

test('the bundle patch inserts the plugin row', () => {
  const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /^-\s*insert:/m);
  assert.match(patch, /id:\s*task-float/);
  assert.match(patch, /name:\s*'dsh-task-float'/);
});

test('locales carry display metadata that points at a real detail file', () => {
  for (const locale of ['en', 'zh']) {
    const doc = readJson(`locale/${locale}.json`);
    assert.ok(doc.meta?.title, `${locale}: meta.title`);
    assert.ok(doc.meta?.description, `${locale}: meta.description`);
    assert.equal(doc.meta.detail, 'docs/DETAIL.md');
    assert.ok(existsSync(join(root, doc.meta.detail)), `${locale}: detail file missing`);
  }
});

test('the icon is a self-contained 36x36 SVG', () => {
  const svg = readFileSync(join(root, 'icon.svg'), 'utf8');
  assert.ok(svg.trimStart().startsWith('<svg'), 'starts with <svg');
  assert.match(svg, /width="36"/);
  assert.match(svg, /height="36"/);
  assert.match(svg, /viewBox="0 0 36 36"/);
  for (const forbidden of ['<script', '<image', '<foreignObject', 'animate']) {
    assert.ok(!svg.includes(forbidden), `icon must not contain ${forbidden}`);
  }
  assert.ok(Buffer.byteLength(svg, 'utf8') <= 256 * 1024, 'icon stays under 256 KiB');
});

test('the client half registers into a declared slot and ships a style block', () => {
  const client = readFileSync(join(root, 'client.js'), 'utf8');
  assert.match(client, /__ModuleLoader__\.load/);
  assert.match(client, /id:\s*'dsh-task-float'/);
  assert.ok(client.includes(`id: '${manifest.name}'`), 'loader id matches the bundle name');
  assert.match(client, /sidebar\.panellist\.actions/);
  assert.match(client, /ctx\.slots\.inject/);
  // No Harness client package may be required at runtime.
  assert.ok(!/@deepseek-ai\/dsh-client-ui-primitives/.test(client));
});

test('the host half stays wiring-only and imports its helpers', () => {
  const host = readFileSync(join(root, 'index.js'), 'utf8');
  assert.match(host, /from '\.\/lib\/tracker\.js'/);
  assert.match(host, /from '\.\/lib\/waiting\.js'/);
  assert.match(host, /from '\.\/lib\/companion-supervisor\.js'/);
  assert.match(host, /from '\.\/lib\/python-runtime\.js'/);
  assert.match(host, /@deepseek-ai\/schemastery/);
  // Process spawning and interpreter lookup live in the tested lib modules.
  assert.ok(!/node:child_process/.test(host), 'host must not spawn children directly');
  assert.ok(!/node:fs/.test(host), 'host must not touch the filesystem directly');
  assert.ok(!/dsh-client-ui/.test(host), 'host must not import client packages');
});

test('card clicks reach the browser through the exact Fetch route', () => {
  const host = readFileSync(join(root, 'index.js'), 'utf8');
  assert.match(host, /from '\.\/lib\/open-bridge\.js'/);
  assert.match(host, /connection\.fetch\.register/);
  assert.match(host, /path: OPEN_ROUTE/);

  const client = readFileSync(join(root, 'client.js'), 'utf8');
  assert.match(client, /api\/task-float\/requests/, 'client polls the route host half registers');
  assert.match(client, /uiWorkspace/, 'navigation belongs to the Client');
  // Cordis throws on a service read that is not declared, and the throw would
  // be swallowed by the poll's retry loop; the dependency must be injected.
  assert.match(client, /inject: \[[^\]]*'uiWorkspace'/, 'the navigation service is declared in inject');

  const companion = readFileSync(join(root, 'companion.py'), 'utf8');
  assert.match(companion, /"type": "open"/, 'the window reports a click');
});

test('the More row asks the Host to start the window directly', () => {
  const host = readFileSync(join(root, 'index.js'), 'utf8');
  assert.match(host, /from '\.\/lib\/show-request\.js'/);
  assert.match(host, /path: SHOW_ROUTE/);
  assert.match(host, /setEnabled\(true\)/);

  const client = readFileSync(join(root, 'client.js'), 'utf8');
  assert.match(client, /api\/task-float\/show/, 'client posts the show command');
  // Remote methods resolve `{ ok:false }` instead of throwing, so a failure
  // must be inspected rather than swallowed into a dead menu row.
  assert.ok(!/\.catch\(\(\) => \{\}\)/.test(client), 'show failures are not swallowed silently');
});

test('the waiting state is observed from the request waterfalls', () => {
  const host = readFileSync(join(root, 'index.js'), 'utf8');
  const waiting = readFileSync(join(root, 'lib/waiting.js'), 'utf8');
  assert.match(host, /attachWaitingRequests\(ctx/);
  assert.match(waiting, /'approval\/request'/);
  assert.match(waiting, /'user-questions\/request'/);
  assert.match(waiting, /request\?\.agent\?\.id/);
  // The Web bridge owns these waterfalls and resolves without calling next(),
  // so the observer must be prepended to sit outside that owner.
  assert.match(waiting, /prepend: true/);
});

test('per-OS behaviour lives behind one module', () => {
  const companion = readFileSync(join(root, 'companion.py'), 'utf8');
  assert.match(companion, /import companion_platform as platform_support/);
  assert.match(companion, /platform_support\.apply_window_flags/);
  assert.match(companion, /platform_support\.bind_wheel/);
  // Nothing platform-specific may sneak back into the renderer.
  assert.ok(!/winreg/.test(companion), 'registry access belongs to the platform module');
  assert.ok(!/DwmSetWindowAttribute/.test(companion), 'DWM belongs to the platform module');
  assert.ok(!/SystemParametersInfoW/.test(companion), 'OS probes belong to the platform module');

  const platform = readFileSync(join(root, 'companion_platform.py'), 'utf8');
  for (const os of ['win32', 'darwin', 'linux']) {
    assert.ok(platform.includes(os), `platform module handles ${os}`);
  }
});
