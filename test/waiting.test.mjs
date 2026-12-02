import test from 'node:test';
import assert from 'node:assert/strict';
import { attachWaitingRequests, WAITING_EVENTS } from '../lib/waiting.js';

/**
 * Minimal Cordis-like waterfall bus: listeners run in registration order,
 * `prepend` puts a listener at the front, and the chain ends at the built-in
 * answerer. This is the composition rule the observer has to be registered for.
 */
function createBus() {
  /** @type {Map<string, Function[]>} */
  const hooks = new Map();
  return {
    on(name, listener, options = {}) {
      const list = hooks.get(name) ?? [];
      if (options.prepend) list.unshift(listener);
      else list.push(listener);
      hooks.set(name, list);
    },
    dispatch(name, request, fallback = async () => 'unavailable') {
      const listeners = [...(hooks.get(name) ?? [])];
      const run = () => {
        const listener = listeners.shift();
        if (listener === undefined) return fallback();
        return listener(request, run);
      };
      return run();
    },
  };
}

/** A tracker-like flag that reports whether the value changed. */
function createFlag() {
  let value = false;
  return {
    setWaiting(_id, next) {
      const changed = value !== next;
      value = next;
      return changed;
    },
    get value() {
      return value;
    },
  };
}

test('the request is observed even when the Web bridge terminates the chain', async () => {
  const bus = createBus();
  const flag = createFlag();
  const observed = [];
  const pushed = [];
  // The Web bridge owns the decision: registered first, returns the answer
  // without calling next(). An appended observer would never run.
  bus.on('user-questions/request', async () => 'answered');
  attachWaitingRequests(bus, {
    setWaiting(id, waiting) {
      observed.push([id, waiting]);
      return flag.setWaiting(id, waiting);
    },
    push() {
      pushed.push(flag.value);
    },
  });

  const answer = await bus.dispatch('user-questions/request', { agent: { id: 's1' } });

  assert.equal(answer, 'answered');
  assert.deepEqual(observed, [['s1', true], ['s1', false]]);
  assert.deepEqual(pushed, [true, false]);
  assert.equal(flag.value, false);
});

test('both user-blocking waterfalls are watched', async () => {
  for (const event of WAITING_EVENTS) {
    const bus = createBus();
    const flag = createFlag();
    const observed = [];
    bus.on(event, async () => 'answered');
    attachWaitingRequests(bus, {
      setWaiting(id, waiting) {
        observed.push([id, waiting]);
        return flag.setWaiting(id, waiting);
      },
      push() {},
    });

    await bus.dispatch(event, { agent: { id: 's1' } });

    assert.deepEqual(observed, [['s1', true], ['s1', false]], event);
  }
});

test('overlapping requests keep the card waiting until the last one settles', async () => {
  const bus = createBus();
  const flag = createFlag();
  attachWaitingRequests(bus, {
    setWaiting: (id, waiting) => flag.setWaiting(id, waiting),
    push() {},
  });
  /** @type {Array<(value: string) => void>} */
  const gates = [];
  const fallback = () => new Promise((resolve) => gates.push(resolve));

  const first = bus.dispatch('approval/request', { agent: { id: 's1' } }, fallback);
  const second = bus.dispatch('user-questions/request', { agent: { id: 's1' } }, fallback);
  await Promise.resolve();
  assert.equal(flag.value, true);

  gates[0]('one');
  await first;
  assert.equal(flag.value, true, 'still waiting while the second request is open');

  gates[1]('two');
  await second;
  assert.equal(flag.value, false);
});

test('a request without an agent is passed through untouched', async () => {
  const bus = createBus();
  let calls = 0;
  attachWaitingRequests(bus, {
    setWaiting() {
      calls += 1;
      return true;
    },
    push() {
      calls += 1;
    },
  });

  const value = await bus.dispatch(
    'user-questions/request',
    { questions: [] },
    async () => 'no-agent',
  );

  assert.equal(value, 'no-agent');
  assert.equal(calls, 0);
});

test('a rejected request still clears the waiting flag', async () => {
  const bus = createBus();
  const flag = createFlag();
  const observed = [];
  bus.on('approval/request', async () => {
    throw new Error('client gone');
  });
  attachWaitingRequests(bus, {
    setWaiting(id, waiting) {
      observed.push([id, waiting]);
      return flag.setWaiting(id, waiting);
    },
    push() {},
  });

  await assert.rejects(
    bus.dispatch('approval/request', { agent: { id: 's1' } }),
    /client gone/,
  );
  assert.deepEqual(observed, [['s1', true], ['s1', false]]);
  assert.equal(flag.value, false);
});
