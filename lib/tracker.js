/**
 * Framework-free task tracking for the floating window.
 *
 * The Host plugin owns the DSH wiring (events, services, child process); this
 * module owns only the state machine, so it can be unit-tested without a
 * running Harness.
 *
 * Lifecycle semantics:
 *   - A task enters the list when its agent starts running.
 *   - It flips to `done` when the agent idles or is disposed, and then STAYS in
 *     the list until the user explicitly dismissed it (an idle agent that never
 *     ran is ignored, so a freshly opened session does not appear). The card is
 *     the acknowledgement: finished work is what this window exists to surface,
 *     so it outranks everything still running.
 *   - While the agent is running, an open approval or question request marks it
 *     `waiting`: the same run, but the user is the blocker. That flag is
 *     observed from the approval/question waterfalls, not from `agent.status`,
 *     which only knows `idle` and `running`.
 *   - Ranked `done`, then `waiting`, then `running`: a result waiting to be
 *     collected is the point of the window, a blocked agent is worth a glance,
 *     and work still in flight is context at the bottom.
 */

/** Display rank: unread results first, then blocked agents, then running work. */
const STATUS_RANK = { done: 0, waiting: 1, running: 2 };

/**
 * Create a tracker over live task sessions.
 * @param options.titleOf - Maps a session id to its display title (must not throw).
 * @param options.workspaceOf - Maps an agent to its workspace group name (must not throw).
 * @param options.now - Clock, injectable for tests.
 * @returns Tracker API.
 */
export function createTracker({ titleOf, workspaceOf, now = Date.now } = {}) {
  if (typeof titleOf !== 'function') throw new TypeError('createTracker: titleOf must be a function');
  if (typeof workspaceOf !== 'function') throw new TypeError('createTracker: workspaceOf must be a function');

  /** agentId -> { id, title, status, waiting, startedAt, completedAt, workspace } */
  const entries = new Map();

  /**
   * Record the current state of one agent.
   * A fresh run (done -> running) restarts the elapsed clock; a run that ends
   * records its completion time. Idle agents that never ran are ignored.
   * @param agent - Live agent whose id and status are read.
   * @returns true when the visible snapshot may have changed.
   */
  function upsert(agent) {
    if (!agent || typeof agent.id !== 'string') return false;
    const running = agent.status === 'running';
    const stamp = now();
    const entry = entries.get(agent.id);

    if (!running) {
      // An idle agent only matters if it was running before; otherwise ignore.
      if (entry === undefined || entry.status !== 'running') return false;
      entry.status = 'idle';
      entry.waiting = false;
      entry.completedAt = stamp;
      entry.title = titleOf(agent.id);
      entry.workspace = workspaceOf(agent);
      return true;
    }

    if (entry === undefined) {
      entries.set(agent.id, {
        id: agent.id,
        title: titleOf(agent.id),
        status: 'running',
        waiting: false,
        startedAt: stamp,
        completedAt: null,
        workspace: workspaceOf(agent),
      });
      return true;
    }

    entry.title = titleOf(agent.id);
    entry.workspace = workspaceOf(agent);
    if (entry.status !== 'running') {
      entry.startedAt = stamp;
      entry.status = 'running';
      entry.waiting = false;
      entry.completedAt = null;
    }
    return true;
  }

  /**
   * Mark an agent's run finished (e.g. on `agent/disposed`).
   * A no-op when it is already done or was never tracked.
   * @param id - Session id.
   * @returns true when the state changed.
   */
  function finish(id) {
    const entry = entries.get(id);
    if (entry === undefined || entry.status !== 'running') return false;
    entry.status = 'idle';
    entry.waiting = false;
    entry.completedAt = now();
    return true;
  }

  /**
   * Mark (or unmark) one running task as blocked on the user.
   *
   * Called from the approval and question waterfalls, so it must stay cheap and
   * must never affect an untracked or finished agent.
   *
   * @param id - Session id.
   * @param waiting - True while a user-facing request is open.
   * @returns true when the visible snapshot may have changed.
   */
  function setWaiting(id, waiting) {
    const entry = entries.get(id);
    if (entry === undefined || entry.status !== 'running') return false;
    const next = waiting !== false;
    if (entry.waiting === next) return false;
    entry.waiting = next;
    return true;
  }

  /**
   * Explicitly dismiss a task (the user marked it read).
   * @param id - Session id.
   * @returns true when an entry was removed.
   */
  function dismiss(id) {
    return entries.delete(id);
  }

  /**
   * Build the wire snapshot the companion renders.
   * @returns `{ type: 'state', tasks }` with tasks ranked waiting, running, done.
   */
  function snapshot() {
    const tasks = [];
    for (const entry of entries.values()) {
      const status = entry.status === 'running' ? (entry.waiting ? 'waiting' : 'running') : 'done';
      tasks.push({
        id: entry.id,
        title: entry.title,
        status,
        startedAt: entry.startedAt,
        completedAt: entry.completedAt,
        workspace: entry.workspace,
      });
    }
    tasks.sort((a, b) => {
      const rank = STATUS_RANK[a.status] - STATUS_RANK[b.status];
      return rank !== 0 ? rank : a.startedAt - b.startedAt;
    });
    return { type: 'state', tasks };
  }

  /** @param id - Session id. @returns The stored entry, or undefined. */
  function get(id) {
    return entries.get(id);
  }

  /** @returns Number of tracked entries. */
  function size() {
    return entries.size;
  }

  return { upsert, finish, dismiss, setWaiting, snapshot, get, size };
}
