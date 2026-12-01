import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import z from '@deepseek-ai/schemastery';
import { createCompanionSupervisor } from './lib/companion-supervisor.js';
import { createOpenBridge, handleOpenRequest } from './lib/open-bridge.js';
import { resolvePythonRuntime } from './lib/python-runtime.js';
import { createShowHandler, SHOW_ROUTE } from './lib/show-request.js';
import { createRestartPolicy } from './lib/supervisor-policy.js';
import { createTracker } from './lib/tracker.js';

export const inject = ['agents', 'sessions'];

export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
});

/** How much of a session id to show when the title service has no answer. */
const FALLBACK_TITLE_LENGTH = 10;

/** The path the browser long-polls for card clicks; matches `client.js`. */
const OPEN_ROUTE = '/api/task-float/requests';

/** Requests that mean "the agent is waiting on the user", not on the model. */
const WAITING_EVENTS = ['approval/request', 'user-questions/request'];

/**
 * Host half of the task-float plugin.
 *
 * Responsibilities are split so only the DSH wiring lives here:
 *   - `lib/tracker.js`            turns agent events into the visible task list.
 *   - `lib/open-bridge.js`        queues card clicks for the browser's long poll.
 *   - `lib/companion-supervisor.js` keeps the desktop window process alive.
 *   - `lib/python-runtime.js`     finds the bundled interpreter.
 */
export function apply(ctx, config) {
  const pluginRoot = dirname(fileURLToPath(import.meta.url));
  const companionPath = join(pluginRoot, 'companion.py');
  const pythonPath = resolvePythonRuntime();

  function titleOf(id) {
    try {
      const session = ctx.get('sessions')?.get(id);
      const snapshot = session && ctx.get('sessionTitle')?.get(session);
      if (snapshot?.title) return snapshot.title;
    } catch {
      /* fall through to the id fallback */
    }
    return String(id).slice(0, FALLBACK_TITLE_LENGTH) + '…';
  }

  function workspaceOf(agent) {
    try {
      const cwd = agent?.session?.header?.cwd;
      if (cwd) return basename(cwd) || cwd;
    } catch {
      /* fall through */
    }
    return '未分组';
  }

  const tracker = createTracker({ titleOf, workspaceOf });
  const openBridge = createOpenBridge();
  /** Open user-facing requests per session, so overlapping ones cannot flicker. */
  const pending = new Map();

  /**
   * Track one open approval/question per session and mirror the aggregate onto
   * the card, so two overlapping requests keep the task waiting till both settle.
   * @param id - Session id carried by the request's agent.
   * @param delta - +1 when a request opens, -1 when it settles.
   */
  function markPending(id, delta) {
    if (typeof id !== 'string') return;
    const count = (pending.get(id) ?? 0) + delta;
    if (count > 0) pending.set(id, count);
    else pending.delete(id);
    if (tracker.setWaiting(id, count > 0)) push();
  }

  // `agent.status` only knows idle/running, so the "blocked on the user" state
  // is observed from the requests that actually block it. Not an arrow
  // function: a scope-filtered waterfall binds the routed Agent as `this`, and
  // a request may carry no `agent` field of its own.
  for (const event of WAITING_EVENTS) {
    ctx.on(event, async function trackPending(request, next) {
      const id = request?.agent?.id ?? this?.id;
      markPending(id, 1);
      try {
        return await next();
      } finally {
        markPending(id, -1);
      }
    });
  }

  // The only Host -> browser channel a third-party plugin has: one exact Fetch
  // route that the Client holds open (see client.js and lib/open-bridge.js).
  // `ctx.inject` waits for the Connection service instead of assuming this
  // plugin applied after it; a profile without a web carrier simply never
  // registers the route.
  ctx.inject(['connection'], (scoped) => {
    /** Disposers for every exact route registered below. */
    const disposers = [];
    try {
      disposers.push(scoped.connection.fetch.register({
        path: OPEN_ROUTE,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: (request) => handleOpenRequest(openBridge, request),
      }));
      // The sidebar row's "show" command. Exact routes require an owner Peer,
      // so only the authenticated page can reach it.
      disposers.push(scoped.connection.fetch.register({
        path: SHOW_ROUTE,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: createShowHandler(reveal),
      }));
      scoped.effect(() => () => {
        openBridge.dispose();
        for (const dispose of disposers) {
          try {
            void Promise.resolve(dispose()).catch(() => {});
          } catch {
            /* a withdrawn registry needs no cleanup */
          }
        }
      });
    } catch (error) {
      scoped.logger.warn(
        'task-float: could not register the window routes: %s',
        error instanceof Error ? error.message : String(error),
      );
    }
  });

  /** Push the current task list to the window if it is ready to receive. */
  function push() {
    supervisor.push(tracker.snapshot());
  }

  /** Persist the enabled toggle so the Settings card reflects the real state. */
  async function writeEnabled(value) {
    try {
      const settings = ctx.get('settings');
      if (settings && typeof settings.update === 'function') {
        await settings.update('task-float', { enabled: value }, undefined);
        return;
      }
    } catch (error) {
      ctx.logger.warn(
        'task-float: could not persist enabled=%s: %s',
        value,
        error instanceof Error ? error.message : String(error),
      );
    }
    try {
      const editor = ctx.get('configEditor');
      const entry = ctx.fiber?.entry;
      if (editor && entry) await editor.edit(entry, (current) => ({ ...current, enabled: value }));
    } catch (error) {
      ctx.logger.warn(
        'task-float: config editor fallback failed: %s',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  /**
   * Start the window from an explicit user command — the sidebar's Show row —
   * instead of waiting for a config diff. Enabling the supervisor is
   * idempotent: a running window is left alone. The `enabled` field is still
   * persisted so the Settings card stays truthful.
   * @returns Whether a companion process is tracked after the call.
   */
  function reveal() {
    const wasRunning = supervisor.running;
    supervisor.setEnabled(true);
    if (!wasRunning && supervisor.running) {
      ctx.logger.info('task-float: starting the window from the sidebar');
    }
    void writeEnabled(true);
    return supervisor.running;
  }

  const supervisor = createCompanionSupervisor({
    command: pythonPath,
    args: [companionPath],
    env: {
      ...process.env,
      // Windows piped stdio defaults to the ANSI code page; force UTF-8 so
      // Chinese task titles survive the JSON handoff.
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
    },
    logger: ctx.logger,
    policy: createRestartPolicy(),
    onMessage(message) {
      if (message.type === 'ready') {
        push();
        return;
      }
      if (
        message.type === 'dismiss' &&
        typeof message.id === 'string' &&
        tracker.dismiss(message.id)
      ) {
        push();
        return;
      }
      if (message.type === 'open' && typeof message.id === 'string') {
        // The browser picks it up from the long poll and navigates there.
        openBridge.push(message.id);
      }
    },
    onUserClose() {
      ctx.logger.info('task-float: window closed by user');
      void writeEnabled(false);
    },
    onExhausted() {
      void writeEnabled(false);
    },
  });

  function upsertAgent(agent) {
    if (tracker.upsert(agent)) push();
  }

  function finishAgent(id) {
    if (tracker.finish(id)) push();
  }

  function sync() {
    supervisor.setEnabled(config.enabled.get() !== false);
  }

  // Seed agents that were already running before this plugin activated.
  try {
    for (const agent of ctx.agents.list()) upsertAgent(agent);
  } catch (error) {
    ctx.logger.warn(
      'task-float: could not seed agents: %s',
      error instanceof Error ? error.message : String(error),
    );
  }

  ctx.on('agent/created', (payload) => upsertAgent(payload?.agent));
  ctx.on('agent/status', (payload) => upsertAgent(payload?.agent));
  ctx.on('agent/disposed', (payload) => finishAgent(payload?.agent?.id));

  ctx.on('loader/volatile-update', sync);

  ctx.effect(() => () => {
    supervisor.dispose();
  });

  sync();
}
