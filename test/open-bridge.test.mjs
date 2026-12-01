import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createOpenBridge,
  DEFAULT_HOLD_MS,
  DEFAULT_MAX_ITEMS,
  handleOpenRequest,
  queryIndex,
} from '../lib/open-bridge.js';

/** Deterministic timer double the bridge can hold long polls on. */
function fakeTimers() {
  let nextId = 1;
  const pending = new Map();
  return {
    setTimeout(fn) {
      const id = nextId;
      nextId += 1;
      pending.set(id, fn);
      return id;
    },
    clearTimeout(id) {
      pending.delete(id);
    },
    /** Fire every scheduled callback once, as a timeout would. */
    fire() {
      const callbacks = [...pending.values()];
      pending.clear();
      for (const callback of callbacks) callback();
    },
    get size() {
      return pending.size;
    },
  };
}

/** Bridge over a controllable timer set. */
function makeBridge(options = {}) {
  const timers = fakeTimers();
  const bridge = createOpenBridge({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    ...options,
  });
  return { bridge, timers };
}

/** Open the stream the way a freshly loaded page does. */
async function baseline(bridge) {
  return bridge.poll(undefined, undefined);
}

test('a fresh page starts from now and replays nothing', async () => {
  const { bridge } = makeBridge();
  bridge.push('old');

  const opening = await baseline(bridge);
  assert.equal(opening.items.length, 0, 'clicks from before the page existed are not replayed');
  assert.equal(typeof opening.boot, 'string');
  assert.equal(opening.head, 1);
});

test('a queued click is delivered on the next poll', async () => {
  const { bridge } = makeBridge();
  const { boot, head } = await baseline(bridge);

  bridge.push('s1');
  const batch = await bridge.poll(head, boot);

  assert.deepEqual(batch.items, ['s1']);
  assert.equal(batch.head, head + 1);
  assert.equal(batch.boot, boot);
});

test('a held poll answers as soon as a card is clicked', async () => {
  const { bridge } = makeBridge();
  const { boot, head } = await baseline(bridge);

  const held = bridge.poll(head, boot);
  assert.equal(bridge.waiting, 1);

  bridge.push('s2');
  const batch = await held;

  assert.deepEqual(batch.items, ['s2']);
  assert.equal(bridge.waiting, 0, 'the poll is released, not left open');
});

test('a held poll gives up empty when the hold time passes', async () => {
  const { bridge, timers } = makeBridge({ holdMs: 20 });
  const { boot, head } = await baseline(bridge);

  const held = bridge.poll(head, boot);
  assert.equal(timers.size, 1);

  timers.fire();
  const batch = await held;

  assert.deepEqual(batch.items, []);
  assert.equal(batch.head, head);
  assert.equal(bridge.waiting, 0);
});

test('the cursor is exclusive, so one click is delivered once', async () => {
  const { bridge } = makeBridge();
  const { boot, head } = await baseline(bridge);
  bridge.push('s1');

  const first = await bridge.poll(head, boot);
  assert.deepEqual(first.items, ['s1']);

  bridge.push('s2');
  const second = await bridge.poll(first.head, boot);
  assert.deepEqual(second.items, ['s2'], 'the earlier id is not repeated');
});

test('clicks queued between polls arrive in order', async () => {
  const { bridge } = makeBridge();
  const { boot, head } = await baseline(bridge);
  bridge.push('a');
  bridge.push('b');
  bridge.push('c');

  const batch = await bridge.poll(head, boot);
  assert.deepEqual(batch.items, ['a', 'b', 'c']);
});

test('a cursor ahead of the queue re-bases instead of hanging', async () => {
  const { bridge } = makeBridge();
  const { boot } = await baseline(bridge);

  // A Host restart resets the counter under a Client that still holds `9`.
  const resync = await bridge.poll(9, boot);

  assert.deepEqual(resync.items, []);
  assert.equal(resync.head, 0);
  assert.equal(bridge.waiting, 0, 'the poll answered immediately');
});

test('a stale boot marker re-bases the stream', async () => {
  const { bridge } = makeBridge();
  const { head } = await baseline(bridge);
  bridge.push('s1');

  const batch = await bridge.poll(head, 'from-a-previous-process');

  assert.equal(typeof batch.boot, 'string');
  assert.notEqual(batch.boot, 'from-a-previous-process');
  assert.equal(batch.head, 1);
});

test('only recent clicks stay addressable', async () => {
  const { bridge } = makeBridge({ maxItems: 2 });
  const { boot, head } = await baseline(bridge);
  bridge.push('a');
  bridge.push('b');
  bridge.push('c');

  const batch = await bridge.poll(head, boot);
  assert.deepEqual(batch.items, ['b', 'c'], 'the oldest id falls out of the window');
});

test('invalid ids are refused', async () => {
  const { bridge } = makeBridge();
  assert.equal(bridge.push(''), false);
  assert.equal(bridge.push(undefined), false);
  assert.equal(bridge.push(42), false);
  assert.equal(bridge.head, 0);
});

test('dispose releases open polls and refuses later clicks', async () => {
  const { bridge } = makeBridge();
  const { boot, head } = await baseline(bridge);

  const held = bridge.poll(head, boot);
  bridge.dispose();

  const batch = await held;
  assert.deepEqual(batch.items, []);
  assert.equal(bridge.push('s1'), false);
  assert.equal(bridge.waiting, 0);
});

test('the defaults stay sane', () => {
  assert.equal(DEFAULT_MAX_ITEMS, 32);
  assert.equal(DEFAULT_HOLD_MS, 15_000);
  assert.throws(() => createOpenBridge({ maxItems: 0 }), RangeError);
  assert.throws(() => createOpenBridge({ holdMs: -1 }), RangeError);
});

test('query values are parsed as non-negative integers', () => {
  assert.equal(queryIndex(null), undefined);
  assert.equal(queryIndex('7'), 7);
  assert.equal(queryIndex('0'), 0);
  assert.equal(queryIndex('-1'), undefined);
  assert.equal(queryIndex('abc'), undefined);
  assert.equal(queryIndex('1.5'), undefined);
});

test('the route answers a fresh request with no replay', async () => {
  const { bridge } = makeBridge();
  const response = await handleOpenRequest(bridge, new Request('http://host/api/task-float/requests'));

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/json/);
  assert.equal(response.headers.get('cache-control'), 'no-store');

  const body = await response.json();
  assert.equal(typeof body.boot, 'string');
  assert.equal(body.head, 0);
  assert.deepEqual(body.items, []);
});

test('the route delivers a queued click to a cursor behind it', async () => {
  const { bridge } = makeBridge();
  const opening = await (await handleOpenRequest(bridge, new Request('http://host/api/task-float/requests'))).json();
  bridge.push('s9');

  const response = await handleOpenRequest(
    bridge,
    new Request(`http://host/api/task-float/requests?since=${opening.head}&boot=${opening.boot}`),
  );
  const body = await response.json();

  assert.deepEqual(body.items, ['s9']);
});

test('a malformed cursor never crashes the route', async () => {
  const { bridge } = makeBridge();
  const response = await handleOpenRequest(
    bridge,
    new Request('http://host/api/task-float/requests?since=nope&boot=whatever'),
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(body.items, []);
});
