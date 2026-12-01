import test from 'node:test';
import assert from 'node:assert/strict';
import { createShowHandler, SHOW_ROUTE } from '../lib/show-request.js';

/** Read one handler response as parsed JSON. */
async function bodyOf(response) {
  assert.equal(response.status, 200);
  return response.json();
}

test('the show route sits on the same exact-route channel as the open poll', () => {
  assert.equal(SHOW_ROUTE, '/api/task-float/show');
});

test('a show request reports whether the window now runs', async () => {
  let calls = 0;
  const handler = createShowHandler(() => {
    calls += 1;
    return true;
  });

  const body = await bodyOf(await handler());
  assert.equal(calls, 1, 'the command starts the window once');
  assert.deepEqual(body, { ok: true, running: true });
});

test('a supervisor that reports no tracked process answers running:false', async () => {
  const handler = createShowHandler(() => false);
  assert.deepEqual(await bodyOf(await handler()), { ok: true, running: false });
});

test('a throwing supervisor still answers with a well-formed response', async () => {
  const handler = createShowHandler(() => {
    throw new Error('spawn quota exhausted');
  });
  assert.deepEqual(await bodyOf(await handler()), { ok: true, running: false });
});

test('the handler refuses a non-function command target', () => {
  assert.throws(() => createShowHandler(undefined), TypeError);
});
