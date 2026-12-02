/**
 * Mirror "the agent is blocked on the user" onto the task list.
 *
 * Both of these are Cordis waterfalls whose decision belongs to the Web
 * bridge: `dsh-api-remotes` forwards the request to the browser and resolves
 * with the user's answer without calling `next()`. Listeners appended after it
 * never run, so this observer is prepended to sit outside that owner: it marks
 * the task waiting, delegates with `next()`, and clears the flag once the
 * request settles.
 */

/** Requests that mean "the agent is waiting on the user", not on the model. */
export const WAITING_EVENTS = ['approval/request', 'user-questions/request'];

/**
 * Register the user-blocking watchers on a Host context.
 * @param ctx - Anything with `on`; the plugin context in production.
 * @param handlers.setWaiting - `(id, waiting) => boolean`, the tracker's state
 *   transition; a true return means the visible snapshot may have changed.
 * @param handlers.push - Sends the current snapshot to the window.
 */
export function attachWaitingRequests(ctx, { setWaiting, push }) {
  /** Open requests per session, so overlapping ones keep the card waiting. */
  const pending = new Map();

  /**
   * Move one session's open-request count and mirror the aggregate.
   * @param id - Session id carried by the request's agent.
   * @param delta - +1 when a request opens, -1 when it settles.
   */
  function mark(id, delta) {
    if (typeof id !== 'string') return;
    const count = (pending.get(id) ?? 0) + delta;
    if (count > 0) pending.set(id, count);
    else pending.delete(id);
    if (setWaiting(id, count > 0)) push();
  }

  for (const event of WAITING_EVENTS) {
    // Prepend: the Web bridge owns the decision and resolves without calling
    // next(), so an appended observer would never be reached.
    ctx.on(
      event,
      async function trackWaiting(request, next) {
        const id = request?.agent?.id;
        mark(id, 1);
        try {
          return await next();
        } finally {
          mark(id, -1);
        }
      },
      { prepend: true },
    );
  }
}
