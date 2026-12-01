/**
 * Lifecycle supervision of the desktop companion process.
 *
 * The Host plugin decides *what* to show; this module owns *how* the companion
 * is kept alive: spawning it, the readiness handshake, the NDJSON decoder,
 * exponential-backoff restarts, and a clean shutdown. It knows nothing about
 * DSH, so it can be unit-tested with a fake `spawn` and fake timers.
 *
 * Wire protocol (see companion.py):
 *   Host -> companion: one JSON state snapshot per line.
 *   Companion -> Host: {"type":"ready"} once the window is up,
 *                      {"type":"dismiss","id":...} when a card is cleared,
 *                      {"type":"close"} when the user closed the window.
 */

import { spawn as spawnChildProcess } from 'node:child_process';

/** If the companion never announces readiness, treat it as ready after this. */
export const DEFAULT_READY_FALLBACK_MS = 5000;

function noop() {}

/**
 * Create a supervisor around one companion script.
 *
 * @param {object} options
 * @param {string} options.command - Executable to run (a Python interpreter).
 * @param {string[]} [options.args] - Arguments, normally the companion path.
 * @param {Record<string, string>} [options.env] - Extra child environment.
 * @param {object} [options.logger] - Anything with `info`/`warn`/`error`.
 * @param {object} options.policy - Restart policy from `createRestartPolicy()`.
 * @param {Function} [options.spawn] - Injectable child-process factory.
 * @param {Function} [options.setTimeout] - Injectable timer scheduler.
 * @param {Function} [options.clearTimeout] - Injectable timer canceler.
 * @param {number} [options.readyFallbackMs] - Readiness watchdog delay.
 * @param {(message: object) => void} [options.onMessage] - App-level messages.
 *   A `ready` message is synthesized after the handshake so the caller can push
 *   the first snapshot through the same path.
 * @param {() => void} [options.onUserClose] - The window was closed by the user.
 * @param {(failures: number) => void} [options.onExhausted] - Retries ran out.
 * @returns Supervisor with `setEnabled`, `push`, `stop`, `dispose`, `running`,
 *   `ready` and `enabled`.
 */
export function createCompanionSupervisor(options = {}) {
  const {
    command,
    args = [],
    env,
    logger = console,
    policy,
    spawn = spawnChildProcess,
    setTimeout: schedule = setTimeout,
    clearTimeout: unschedule = clearTimeout,
    readyFallbackMs = DEFAULT_READY_FALLBACK_MS,
    onMessage = noop,
    onUserClose = noop,
    onExhausted = noop,
  } = options;

  if (typeof command !== 'string' || command.length === 0) {
    throw new TypeError('createCompanionSupervisor: command must be a non-empty string');
  }
  if (!Array.isArray(args)) {
    throw new TypeError('createCompanionSupervisor: args must be an array');
  }
  if (!policy || typeof policy.nextDelay !== 'function' || typeof policy.reset !== 'function') {
    throw new TypeError('createCompanionSupervisor: policy must provide reset() and nextDelay()');
  }
  if (typeof spawn !== 'function') {
    throw new TypeError('createCompanionSupervisor: spawn must be a function');
  }
  if (!Number.isFinite(readyFallbackMs) || readyFallbackMs < 0) {
    throw new RangeError('createCompanionSupervisor: readyFallbackMs must be non-negative');
  }

  /**
   * @typedef {object} CompanionHandle
   * @property {object} proc - The child process (or a test double).
   * @property {boolean} ready - The readiness handshake finished.
   * @property {boolean} stopRequested - A deliberate stop is in progress.
   * @property {boolean} userClosed - The companion reported a user close.
   * @property {boolean} failed - This run already counted as one failure.
   * @property {string} lastError - Last stderr line, for the exit reason.
   * @property {any} readyTimer - Pending readiness watchdog timer, if any.
   */

  /** @type {CompanionHandle | null} */
  let handle = null;
  let enabled = false;
  let disposed = false;
  let restartTimer = null;

  /** Take one companion message; `ready` and `close` are protocol-level. */
  function receive(current, line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) return;

    if (message.type === 'ready') {
      markReady(current);
      return;
    }
    if (message.type === 'close') {
      current.userClosed = true;
      return;
    }
    onMessage(message);
  }

  /** Finish the readiness handshake exactly once and hand the call back. */
  function markReady(current) {
    if (current.ready) return;
    cancelWatchdog(current);
    current.ready = true;
    policy.reset();
    onMessage({ type: 'ready' });
  }

  function cancelWatchdog(current) {
    if (current.readyTimer) {
      unschedule(current.readyTimer);
      current.readyTimer = null;
    }
  }

  function bind(current) {
    const { proc } = current;
    let stdoutBuffer = '';

    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', (chunk) => {
      stdoutBuffer += String(chunk);
      let index;
      while ((index = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, index).trim();
        stdoutBuffer = stdoutBuffer.slice(index + 1);
        if (line) receive(current, line);
      }
    });

    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (chunk) => {
      const text = String(chunk).trim();
      if (!text) return;
      current.lastError = text;
      logger.warn('task-float companion: %s', text);
    });

    proc.stdin?.on('error', noop);

    proc.on('error', (error) => {
      cancelWatchdog(current);
      if (handle === current) handle = null;
      handleFailure(current, error instanceof Error ? error.message : String(error));
    });

    proc.on('exit', () => {
      cancelWatchdog(current);
      if (handle === current) handle = null;
      if (disposed || current.stopRequested) return;
      if (current.userClosed) {
        enabled = false;
        onUserClose();
        return;
      }
      handleFailure(current, current.lastError || 'exited unexpectedly');
    });

    // Safety net: a companion that never says `ready` must still be fed. The
    // timer is cancelled by the handshake or by the exit path, whichever wins.
    current.readyTimer = schedule(() => {
      current.readyTimer = null;
      if (disposed || handle !== current || current.ready) return;
      markReady(current);
    }, readyFallbackMs);
  }

  /** Count one failed run; restart with backoff or give up for good. */
  function handleFailure(current, reason) {
    if (disposed || (current && (current.stopRequested || current.failed))) return;
    if (current) current.failed = true;
    if (reason) logger.warn('task-float: companion exited (%s)', reason);
    if (restartTimer) return;
    const delay = policy.nextDelay();
    if (delay === null) {
      enabled = false;
      logger.error(
        'task-float: companion failed %d times in a row; disabling the window',
        policy.maxFailures,
      );
      onExhausted(policy.maxFailures);
      return;
    }
    restartTimer = schedule(() => {
      restartTimer = null;
      start();
    }, delay);
  }

  /** Spawn the companion unless one already runs or it is not wanted. */
  function start() {
    if (handle || disposed || !enabled) return;

    let proc;
    try {
      proc = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
    } catch (error) {
      handleFailure(null, error instanceof Error ? error.message : String(error));
      return;
    }

    const current = {
      proc,
      ready: false,
      stopRequested: false,
      userClosed: false,
      failed: false,
      lastError: '',
      readyTimer: null,
    };
    handle = current;
    bind(current);
  }

  function cancelRestart() {
    if (restartTimer) {
      unschedule(restartTimer);
      restartTimer = null;
    }
  }

  /** Kill the current companion (if any) without scheduling a restart. */
  function stop() {
    cancelRestart();
    const current = handle;
    handle = null;
    if (!current) return;
    cancelWatchdog(current);
    current.stopRequested = true;
    try {
      current.proc.stdin?.end();
    } catch {
      /* the child may already be gone */
    }
    try {
      current.proc.kill();
    } catch {
      /* the child may already be gone */
    }
  }

  return {
    /**
     * Turn the companion on or off. Enabling starts it once; disabling stops it
     * and cancels any pending restart.
     * @param {boolean} next
     */
    setEnabled(next) {
      if (disposed) return;
      enabled = next !== false;
      if (!enabled) {
        stop();
        return;
      }
      if (handle) return;
      cancelRestart();
      policy.reset();
      start();
    },

    /**
     * Send one state snapshot. Ignored before the readiness handshake so no
     * snapshot is lost in the child's startup race.
     * @param {object} state
     * @returns true when the snapshot was written.
     */
    push(state) {
      const current = handle;
      if (!current || !current.ready) return false;
      if (current.proc.stdin?.destroyed) return false;
      try {
        current.proc.stdin.write(JSON.stringify(state) + '\n');
        return true;
      } catch {
        return false;
      }
    },

    stop,

    /** Forget the companion for good; no restart may follow. */
    dispose() {
      disposed = true;
      enabled = false;
      stop();
    },

    /** @returns true while a child process is tracked. */
    get running() {
      return handle !== null;
    },

    /** @returns true once the readiness handshake completed. */
    get ready() {
      return handle !== null && handle.ready;
    },

    /** @returns true while the companion is wanted (not stopped or given up). */
    get enabled() {
      return enabled;
    },
  };
}
