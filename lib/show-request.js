/**
 * Host side of the Client's "show the floating window" command.
 *
 * The sidebar row used to toggle the plugin's `enabled` config field and rely on
 * the volatile-update event to start the window. That coupling made the row a
 * no-op whenever the write changed nothing: the stored value could already be
 * `true` while the supervisor sat stopped after a user close, and the client's
 * `.catch(() => {})` hid any rejection. The command below is authoritative — it
 * asks the supervisor to start the window directly, so the outcome never
 * depends on a config diff.
 */

/** The path the browser posts to; matches `client.js`. */
export const SHOW_ROUTE = '/api/task-float/show';

/**
 * Build the exact-route handler for {@link SHOW_ROUTE}.
 *
 * @param show - Starts (or confirms) the window; returns whether it now runs.
 * @returns A Fetch handler answering `{ ok, running }` as JSON.
 */
export function createShowHandler(show) {
  if (typeof show !== 'function') {
    throw new TypeError('createShowHandler: show must be a function');
  }
  return async function handleShowRequest() {
    let running = false;
    try {
      running = show() !== false;
    } catch {
      // The supervisor owns the failure diagnostic; the Client still gets a
      // well-formed answer so a missing window is never an unhandled rejection.
      running = false;
    }
    return new Response(JSON.stringify({ ok: true, running }), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  };
}
