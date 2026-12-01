import test from 'node:test';
import assert from 'node:assert/strict';
import { createTracker } from '../lib/tracker.js';

/** Build a fake agent the tracker can read. */
function agent(id, status, cwd = 'C:/work/project-a') {
  return { id, status, session: { header: { cwd } } };
}

/** Tracker over a controllable clock. */
function makeTracker(clock = { t: 1_000 }) {
  return createTracker({
    titleOf: (id) => `title:${id}`,
    workspaceOf: (a) => a.session.header.cwd.split('/').pop(),
    now: () => clock.t,
  });
}

test('a new running agent appears in the snapshot', () => {
  const tracker = makeTracker();
  tracker.upsert(agent('s1', 'running'));

  const { type, tasks } = tracker.snapshot();
  assert.equal(type, 'state');
  assert.equal(tasks.length, 1);
  assert.deepEqual(tasks[0], {
    id: 's1',
    title: 'title:s1',
    status: 'running',
    startedAt: 1_000,
    completedAt: null,
    workspace: 'project-a',
  });
});

test('an idle agent that never ran is ignored', () => {
  const tracker = makeTracker();
  assert.equal(tracker.upsert(agent('s1', 'idle')), false);
  assert.equal(tracker.snapshot().tasks.length, 0);
  assert.equal(tracker.size(), 0);
});

test('running -> idle marks the task done and keeps its total duration', () => {
  const clock = { t: 1_000 };
  const tracker = makeTracker(clock);
  tracker.upsert(agent('s1', 'running'));
  clock.t = 6_000;
  tracker.upsert(agent('s1', 'idle'));

  const [task] = tracker.snapshot().tasks;
  assert.equal(task.status, 'done');
  assert.equal(task.startedAt, 1_000);
  assert.equal(task.completedAt, 6_000);
});

test('a finished task persists in the snapshot indefinitely', () => {
  const clock = { t: 1_000 };
  const tracker = makeTracker(clock);
  tracker.upsert(agent('s1', 'running'));
  clock.t = 2_000;
  tracker.upsert(agent('s1', 'idle'));

  clock.t = 999_999;
  assert.equal(tracker.snapshot().tasks.length, 1, 'still listed long after completion');
  assert.equal(tracker.snapshot().tasks[0].status, 'done');
});

test('dismiss removes a task', () => {
  const tracker = makeTracker();
  tracker.upsert(agent('s1', 'running'));
  assert.equal(tracker.dismiss('s1'), true);
  assert.equal(tracker.dismiss('s1'), false, 'second dismiss is a no-op');
  assert.equal(tracker.snapshot().tasks.length, 0);
});

test('finish marks a running task done', () => {
  const clock = { t: 1_000 };
  const tracker = makeTracker(clock);
  tracker.upsert(agent('s1', 'running'));
  clock.t = 4_000;
  assert.equal(tracker.finish('s1'), true);
  assert.equal(tracker.snapshot().tasks[0].status, 'done');
  assert.equal(tracker.snapshot().tasks[0].completedAt, 4_000);
});

test('finish on a done or unknown task is a no-op', () => {
  const tracker = makeTracker();
  assert.equal(tracker.finish('nope'), false);
  tracker.upsert(agent('s1', 'running'));
  tracker.finish('s1');
  assert.equal(tracker.finish('s1'), false, 'already done');
});

test('a new run restarts the elapsed clock and replaces the done card', () => {
  const clock = { t: 1_000 };
  const tracker = makeTracker(clock);
  tracker.upsert(agent('s1', 'running'));
  clock.t = 5_000;
  tracker.upsert(agent('s1', 'idle'));
  clock.t = 60_000;
  tracker.upsert(agent('s1', 'running'));

  const [task] = tracker.snapshot().tasks;
  assert.equal(task.status, 'running');
  assert.equal(task.startedAt, 60_000, 'restarted when the agent ran again');
  assert.equal(task.completedAt, null);
});

test('repeated running events do not restart the clock', () => {
  const clock = { t: 1_000 };
  const tracker = makeTracker(clock);
  tracker.upsert(agent('s1', 'running'));
  clock.t = 3_000;
  tracker.upsert(agent('s1', 'running'));

  assert.equal(tracker.snapshot().tasks[0].startedAt, 1_000);
});

test('title and workspace are refreshed on every update', () => {
  const clock = { t: 1_000 };
  const tracker = createTracker({
    titleOf: (id) => (clock.t > 1_000 ? 'renamed' : 'original'),
    workspaceOf: () => 'ws',
    now: () => clock.t,
  });
  tracker.upsert(agent('s1', 'running'));
  assert.equal(tracker.snapshot().tasks[0].title, 'original');

  clock.t = 2_000;
  tracker.upsert(agent('s1', 'running'));
  assert.equal(tracker.snapshot().tasks[0].title, 'renamed');
});

test('malformed agents are ignored', () => {
  const tracker = makeTracker();
  assert.equal(tracker.upsert(undefined), false);
  assert.equal(tracker.upsert({}), false);
  assert.equal(tracker.upsert({ id: 42 }), false);
  assert.equal(tracker.size(), 0);
});

test('a finished task outranks a running one so it cannot be missed', () => {
  const clock = { t: 1_000 };
  const tracker = makeTracker(clock);
  tracker.upsert(agent('done', 'running'));
  clock.t = 2_000;
  tracker.upsert(agent('done', 'idle'));
  clock.t = 3_000;
  tracker.upsert(agent('run', 'running'));

  const tasks = tracker.snapshot().tasks;
  assert.deepEqual(tasks.map((t) => [t.id, t.status]), [['done', 'done'], ['run', 'running']]);
});

test('dismissing one task leaves the others intact', () => {
  const tracker = makeTracker();
  tracker.upsert(agent('a', 'running'));
  tracker.upsert(agent('b', 'running'));
  tracker.dismiss('a');
  assert.deepEqual(tracker.snapshot().tasks.map((t) => t.id), ['b']);
});

test('a pending approval turns the running task into a waiting one', () => {
  const tracker = makeTracker();
  tracker.upsert(agent('s1', 'running'));

  assert.equal(tracker.setWaiting('s1', true), true);
  assert.equal(tracker.snapshot().tasks[0].status, 'waiting');
  assert.equal(tracker.setWaiting('s1', true), false, 'already waiting');
});

test('settling the request returns the task to running', () => {
  const tracker = makeTracker();
  tracker.upsert(agent('s1', 'running'));
  tracker.setWaiting('s1', true);

  assert.equal(tracker.setWaiting('s1', false), true);
  assert.equal(tracker.snapshot().tasks[0].status, 'running');
  assert.equal(tracker.setWaiting('s1', false), false, 'already running');
});

test('results lead, then a blocked task, then work in flight', () => {
  const clock = { t: 1_000 };
  const tracker = makeTracker(clock);
  tracker.upsert(agent('done', 'running'));
  clock.t = 2_000;
  tracker.upsert(agent('done', 'idle'));
  clock.t = 3_000;
  tracker.upsert(agent('waiting', 'running'));
  tracker.setWaiting('waiting', true);
  clock.t = 4_000;
  tracker.upsert(agent('running', 'running'));

  assert.deepEqual(
    tracker.snapshot().tasks.map((t) => [t.id, t.status]),
    [['done', 'done'], ['waiting', 'waiting'], ['running', 'running']],
  );
});

test('a finished or unknown task never becomes waiting', () => {
  const tracker = makeTracker();
  assert.equal(tracker.setWaiting('ghost', true), false);

  tracker.upsert(agent('s1', 'running'));
  tracker.finish('s1');
  assert.equal(tracker.setWaiting('s1', true), false);
  assert.equal(tracker.snapshot().tasks[0].status, 'done');
});

test('finishing a waiting task clears the flag', () => {
  const clock = { t: 1_000 };
  const tracker = makeTracker(clock);
  tracker.upsert(agent('s1', 'running'));
  tracker.setWaiting('s1', true);
  clock.t = 3_000;
  tracker.finish('s1');

  const [task] = tracker.snapshot().tasks;
  assert.equal(task.status, 'done');
  assert.equal(tracker.setWaiting('s1', true), false, 'a done task stays done');
});

test('a new run starts unblocked even if the previous one waited', () => {
  const clock = { t: 1_000 };
  const tracker = makeTracker(clock);
  tracker.upsert(agent('s1', 'running'));
  tracker.setWaiting('s1', true);
  clock.t = 2_000;
  tracker.upsert(agent('s1', 'idle'));
  clock.t = 3_000;
  tracker.upsert(agent('s1', 'running'));

  assert.equal(tracker.snapshot().tasks[0].status, 'running');
});
