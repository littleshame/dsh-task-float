/**
 * Host-side queue behind the Client's "open this Session" long poll.
 *
 * The floating window runs in its own process and can only talk to us over
 * stdin/stdout. Opening a Session, however, is a Client-side navigation:
 * `ctx.uiWorkspace.openSession(id)`. The only channel DSH gives a third-party
 * plugin from the Host to the browser is an exact Fetch route, so the Client
 * holds one GET open on this queue and we answer the moment a card is clicked.
 *
 * The queue keeps a short history instead of draining it, so several Clients
 * (Desktop plus a browser tab) each track their own cursor and neither steals
 * the other's requests.
 *
 * This module is pure: the clock and timers are injected for tests.
 */

/** How many recent requests stay addressable by a slow Client. */
export const DEFAULT_MAX_ITEMS = 32;

/** How long one long poll may stay unanswered before it returns empty. */
export const DEFAULT_HOLD_MS = 15_000;

/**
 * Parse one non-negative integer query value.
 * @param value - Raw `URLSearchParams` value, or null.
 * @returns The number, or undefined when absent or malformed.
 */
export function queryIndex(value) {
  if (value === null) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * Answer one long poll from the browser.
 *
 * The glue lives here rather than in `index.js` so the route's contract — how
 * cursors and boot markers are parsed, and what the body looks like — is unit
 * tested without a live Harness.
 *
 * @param bridge - Queue from {@link createOpenBridge}.
 * @param request - WHATWG request received on the exact Fetch route.
 * @returns JSON `{ boot, head, items }`.
 */
export async function handleOpenRequest(bridge, request) {
  const query = new URL(request.url).searchParams;
  const body = await bridge.poll(queryIndex(query.get('since')), query.get('boot') ?? undefined);
  return new Response(JSON.stringify(body), {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

/**
 * Create the request queue.
 *
 * @param options.maxItems - Recent requests kept for lagging Clients.
 * @param options.holdMs - Longest a single poll waits before answering empty.
 * @param options.setTimeout - Injectable timer scheduler.
 * @param options.clearTimeout - Injectable timer canceler.
 * @returns Queue with `push`, `poll`, and `dispose`.
 */
export function createOpenBridge({
  maxItems = DEFAULT_MAX_ITEMS,
  holdMs = DEFAULT_HOLD_MS,
  setTimeout: schedule = setTimeout,
  clearTimeout: unschedule = clearTimeout,
} = {}) {
  if (!Number.isInteger(maxItems) || maxItems < 1) {
    throw new RangeError('createOpenBridge: maxItems must be a positive integer');
  }
  if (!Number.isFinite(holdMs) || holdMs < 0) {
    throw new RangeError('createOpenBridge: holdMs must be non-negative');
  }

  /** @type {{ id: string, seq: number }[]} Newest last. */
  const items = [];
  /** Open long polls, each waiting for `seq > since`. */
  const waiters = new Set();
  /** Identifies this process run, so a Client re-bases after a Host restart. */
  const bootMarker = `${process.pid}-${Math.random().toString(36).slice(2)}`;
  let seq = 0;
  let disposed = false;

  /**
   * Queue one Session id for delivery.
   * @param id - Session id from a card click.
   * @returns true when the id was accepted.
   */
  function push(id) {
    if (disposed || typeof id !== 'string' || id.length === 0) return false;
    seq += 1;
    items.push({ id, seq });
    while (items.length > maxItems) items.shift();
    for (const waiter of [...waiters]) settle(waiter);
    return true;
  }

  /** Resolve one waiter if its cursor is behind the queue, or resync it. */
  function settle(waiter) {
    if (waiter.since > seq) {
      // The Host restarted and the counter went backwards; answer at once so
      // the Client re-bases instead of ignoring every future request.
      finish(waiter, []);
      return;
    }
    const pending = items.filter((item) => item.seq > waiter.since);
    if (pending.length === 0) return;
    finish(waiter, pending.map((item) => item.id));
  }

  function finish(waiter, ids) {
    waiters.delete(waiter);
    if (waiter.timer !== null) unschedule(waiter.timer);
    waiter.resolve({ boot: waiter.boot, head: seq, items: ids });
  }

  /**
   * Long-poll for requests newer than `since`.
   *
   * @param since - Last `head` the caller saw; `undefined` starts from now so a
   *   freshly loaded page does not replay clicks from before it existed.
   * @param boot - Server boot marker the caller last saw; a new one re-bases.
   * @returns `{ boot, head, items }`, where `items` are Session ids.
   */
  function poll(since, boot) {
    if (disposed) return Promise.resolve({ boot, head: seq, items: [] });
    if (since === undefined || boot === undefined || boot !== bootMarker) {
      return Promise.resolve({ boot: bootMarker, head: seq, items: [] });
    }
    if (since >= seq) {
      return new Promise((resolve) => {
        const waiter = { since, boot: bootMarker, resolve, timer: null };
        waiters.add(waiter);
        waiter.timer = schedule(() => finish(waiter, []), holdMs);
        settle(waiter);
      });
    }
    return Promise.resolve({
      boot: bootMarker,
      head: seq,
      items: items.filter((item) => item.seq > since).map((item) => item.id),
    });
  }

  /** Release every open long poll so a reloaded plugin leaves no held sockets. */
  function dispose() {
    disposed = true;
    for (const waiter of [...waiters]) finish(waiter, []);
    items.length = 0;
  }

  return {
    push,
    poll,
    dispose,
    /** @returns The highest sequence number handed out. */
    get head() {
      return seq;
    },
    /** @returns Open long polls. */
    get waiting() {
      return waiters.size;
    },
  };
}
