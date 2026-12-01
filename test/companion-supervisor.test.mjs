import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createCompanionSupervisor } from '../lib/companion-supervisor.js';
import { createRestartPolicy } from '../lib/supervisor-policy.js';

/** A child process double with the surfaces the supervisor touches. */
class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdin = Object.assign(new EventEmitter(), {
      destroyed: false,
      chunks: [],
      ended: false,
      write(chunk) {
        this.chunks.push(String(chunk));
        return true;
      },
      end() {
        this.ended = true;
        this.destroyed = true;
      },
    });
    this.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
    this.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
    this.killed = false;
  }

  kill() {
    this.killed = true;
    this.emit('exit', null, 'SIGTERM');
  }

  /** Deliver raw stdout text, exactly as the OS would chunk it. */
  say(text) {
    this.stdout.emit('data', text);
  }
}

/** Deterministic stand-in for setTimeout/clearTimeout. */
function fakeTimers() {
  const pending = new Map();
  let nextId = 1;
  return {
    schedule(fn, ms) {
      const id = nextId++;
      pending.set(id, { fn, ms });
      return id;
    },
    unschedule(id) {
      pending.delete(id);
    },
    get size() {
      return pending.size;
    },
    delays() {
      return [...pending.values()].map((timer) => timer.ms);
    },
    fireNext() {
      const next = pending.entries().next();
      assert.equal(next.done, false, 'expected a pending timer');
      const [id, timer] = next.value;
      pending.delete(id);
      timer.fn();
      return timer.ms;
    },
    fireAll() {
      const timers = [...pending.values()];
      pending.clear();
      for (const timer of timers) timer.fn();
      return timers.map((timer) => timer.ms);
    },
  };
}

function harness(overrides = {}) {
  const spawns = [];
  const messages = [];
  const events = { userClose: 0, exhausted: [] };
  const timers = fakeTimers();
  const logger = { info() {}, warn() {}, error() {} };

  const supervisor = createCompanionSupervisor({
    command: 'python',
    args: ['companion.py'],
    env: { PYTHONUTF8: '1' },
    logger,
    policy: overrides.policy ?? createRestartPolicy(),
    spawn(command, args, options) {
      if (overrides.spawnThrows) throw new Error('cannot spawn');
      const child = new FakeChild();
      spawns.push({ command, args, options, child });
      return child;
    },
    setTimeout: timers.schedule,
    clearTimeout: timers.unschedule,
    readyFallbackMs: overrides.readyFallbackMs ?? 5000,
    onMessage: (message) => messages.push(message),
    onUserClose: () => events.userClose++,
    onExhausted: (failures) => events.exhausted.push(failures),
    ...overrides.options,
  });

  return { supervisor, spawns, messages, events, timers };
}

const ready = (child) => child.say('{"type":"ready"}\n');

test('enabling starts exactly one child through the injected spawn', () => {
  const { supervisor, spawns } = harness();
  supervisor.setEnabled(true);
  supervisor.setEnabled(true);

  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].command, 'python');
  assert.deepEqual(spawns[0].args, ['companion.py']);
  assert.deepEqual(spawns[0].options.stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal(spawns[0].options.windowsHide, true);
  assert.deepEqual(spawns[0].options.env, { PYTHONUTF8: '1' });
  assert.equal(supervisor.running, true);
});

test('nothing is spawned while disabled', () => {
  const { supervisor, spawns } = harness();
  supervisor.setEnabled(false);
  assert.equal(spawns.length, 0);
  assert.equal(supervisor.running, false);
});

test('push is dropped before the readiness handshake and written after it', () => {
  const { supervisor, spawns, messages } = harness();
  supervisor.setEnabled(true);
  const child = spawns[0].child;

  assert.equal(supervisor.push({ type: 'state', tasks: [] }), false);
  assert.equal(child.stdin.chunks.length, 0);

  ready(child);
  assert.equal(supervisor.ready, true);
  assert.deepEqual(messages, [{ type: 'ready' }], 'ready is forwarded to the caller');

  assert.equal(supervisor.push({ type: 'state', tasks: [{ id: 's1' }] }), true);
  assert.equal(child.stdin.chunks.length, 1);
  assert.equal(child.stdin.chunks[0], '{"type":"state","tasks":[{"id":"s1"}]}\n');
});

test('a state push is skipped once the child stdin is destroyed', () => {
  const { supervisor, spawns } = harness();
  supervisor.setEnabled(true);
  const child = spawns[0].child;
  ready(child);

  child.stdin.destroyed = true;
  assert.equal(supervisor.push({ type: 'state', tasks: [] }), false);
});

test('the ready handshake is idempotent', () => {
  const { supervisor, spawns, messages } = harness();
  supervisor.setEnabled(true);
  const child = spawns[0].child;

  ready(child);
  ready(child);

  assert.equal(messages.filter((message) => message.type === 'ready').length, 1);
});

test('a line split across chunks is decoded once the newline arrives', () => {
  const { supervisor, spawns, messages } = harness();
  supervisor.setEnabled(true);
  const child = spawns[0].child;

  child.say('{"type":"rea');
  assert.equal(supervisor.ready, false);
  child.say('dy"}\n');
  assert.equal(supervisor.ready, true);
  assert.deepEqual(messages, [{ type: 'ready' }]);
});

test('malformed lines are ignored and app messages are forwarded', () => {
  const { supervisor, spawns, messages } = harness();
  supervisor.setEnabled(true);
  const child = spawns[0].child;

  child.say('not json\n');
  child.say('[]\n');
  child.say('{"type":"dismiss","id":"s1"}\n');

  assert.deepEqual(messages, [{ type: 'dismiss', id: 's1' }]);
});

test('an unexpected exit is retried with the policy delay', () => {
  const { supervisor, spawns, timers } = harness();
  supervisor.setEnabled(true);
  spawns[0].child.emit('exit', 1, null);

  assert.equal(supervisor.running, false);
  assert.deepEqual(timers.delays(), [1000]);

  timers.fireNext();
  assert.equal(spawns.length, 2);
  assert.equal(supervisor.running, true);
});

test('one crashed run counts as a single failure when error and exit both fire', () => {
  const { supervisor, spawns, timers, events } = harness({
    policy: createRestartPolicy({ maxFailures: 1, baseDelay: 1000, maxDelay: 15000 }),
  });
  supervisor.setEnabled(true);
  const child = spawns[0].child;

  child.emit('error', new Error('spawn failed'));
  child.emit('exit', 1, null);

  assert.deepEqual(timers.delays(), [1000], 'one retry, not two');
  timers.fireNext();
  spawns[1].child.emit('exit', 1, null);
  assert.deepEqual(events.exhausted, [1]);
});

test('the failure budget exhausts the restart policy and reports it', () => {
  const { supervisor, spawns, timers, events } = harness({
    policy: createRestartPolicy({ maxFailures: 2, baseDelay: 1000, maxDelay: 15000 }),
  });
  supervisor.setEnabled(true);

  spawns[0].child.emit('exit', 1, null);
  timers.fireNext(); // retry #1
  spawns[1].child.emit('exit', 1, null);
  timers.fireNext(); // retry #2
  spawns[2].child.emit('exit', 1, null);

  assert.deepEqual(events.exhausted, [2]);
  assert.equal(supervisor.enabled, false);
  assert.equal(timers.size, 0, 'no retry after giving up');
});

test('a user close ends the run without a restart', () => {
  const { supervisor, spawns, timers, events } = harness();
  supervisor.setEnabled(true);
  const child = spawns[0].child;

  child.say('{"type":"close"}\n');
  child.emit('exit', 0, null);

  assert.equal(events.userClose, 1);
  assert.equal(supervisor.enabled, false);
  assert.equal(timers.size, 0);
});

test('stopping kills a running child', () => {
  const { supervisor, spawns } = harness();
  supervisor.setEnabled(true);
  const child = spawns[0].child;

  supervisor.stop();

  assert.equal(child.killed, true);
  assert.equal(child.stdin.ended, true);
  assert.equal(supervisor.running, false);
});

test('stopping cancels a pending restart', () => {
  const { supervisor, spawns, timers } = harness();
  supervisor.setEnabled(true);
  spawns[0].child.emit('exit', 1, null);
  assert.equal(timers.size, 1);

  supervisor.stop();

  assert.equal(timers.size, 0);
  assert.equal(spawns.length, 1, 'the pending retry never spawned anything');
});

test('disposing forbids every later start', () => {
  const { supervisor, spawns } = harness();
  supervisor.setEnabled(true);
  supervisor.dispose();
  supervisor.setEnabled(true);

  assert.equal(spawns.length, 1);
  assert.equal(supervisor.running, false);
});

test('a spawn failure is retried instead of throwing', () => {
  const { supervisor, timers } = harness({ spawnThrows: true });

  supervisor.setEnabled(true);

  assert.deepEqual(timers.delays(), [1000]);
  assert.equal(supervisor.running, false);
});

test('the readiness fallback marks a silent companion ready', () => {
  const { supervisor, spawns, timers, messages } = harness({ readyFallbackMs: 5000 });
  supervisor.setEnabled(true);

  assert.deepEqual(timers.delays(), [5000]);
  timers.fireNext();

  assert.equal(supervisor.ready, true);
  assert.deepEqual(messages, [{ type: 'ready' }]);
  assert.equal(spawns.length, 1);
});

test('the readiness fallback does nothing after a real handshake', () => {
  const { supervisor, spawns, timers, messages } = harness();
  supervisor.setEnabled(true);
  ready(spawns[0].child);

  timers.fireAll();
  assert.deepEqual(messages, [{ type: 'ready' }]);
});

test('constructor rejects an unusable configuration', () => {
  const policy = createRestartPolicy();
  assert.throws(
    () => createCompanionSupervisor({ policy }),
    /command must be a non-empty string/,
  );
  assert.throws(
    () => createCompanionSupervisor({ command: 'python', policy: {} }),
    /policy must provide/,
  );
  assert.throws(
    () => createCompanionSupervisor({ command: 'python', policy, readyFallbackMs: -1 }),
    /readyFallbackMs/,
  );
});
