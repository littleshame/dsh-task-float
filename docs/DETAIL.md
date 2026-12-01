# Task float

A floating, always-on-top desktop window built for one failure mode: a task finishes while you are working in another application and then sits unattended because nobody noticed.

## What it shows

- Tasks grouped by workspace, ordered by what the window is for: a group holding a finished task leads the others, then one holding a blocked task.
- Inside a group the same rank holds — unfinished results first, then a task blocked on you, then work still running.
- Each task is a card showing a status mark, the task name, and its time. The mark carries the state in its shape, not only in colour:
  - a filled green tick is a task that has **finished** and not yet been acknowledged — the state this window exists for;
  - an amber bullseye means the task is blocked on you, waiting for an approval or an answer;
  - a thin grey ring is a task that is still running.
- A card that has just finished breathes its tint for about 0.7 seconds and then rests. Motion is spent on completion only: a card that stayed animated would become wallpaper.
- A finished card sits on a green wash with a green edge on its left, its total `用时`, and a `✓` button that marks it read and removes it. Clicking the card opens its Session so you can look at the result.
- Running cards show live elapsed time. A blocked card says `等待确认` instead of a timer.
- The window grows and shrinks to fit the cards, and scrolls with the mouse wheel when there are more than fit on screen.
- The header carries the count of results still waiting to be read (`2 待查看`), so they stay visible even when the cards are scrolled away.
- With nothing to show, the window collapses to its header bar: no empty box, just the title, the word `空闲`, and the close button.
- Hovering a card outlines it, and clicking a card brings that task's Session up in the DeepSeek Harness window.
- Double-clicking a card does the same and also raises the DeepSeek Harness window itself; double-clicking the title bar only raises it.
- Hovering a truncated title, the workspace name, the close button, or the `✓` button reveals a tooltip after a short delay, kept inside the screen.

## How it works

The plugin launches a small standalone companion window (a bundled Python/tkinter program) and streams the live task list into it. The window is a separate OS-level window, so it stays above other applications even when DeepSeek Harness is minimized or in the background.

A card click travels back to the Host, which hands the Session id to the browser through one long-polled route; the browser then navigates. That is why opening a card needs the DeepSeek Harness window to be running, even though the floating window itself keeps rendering without it.

## How to open and close it

- **Settings**: enable or disable the plugin's `enabled` toggle on its Plugins settings card.
- **In-app**: use the "Show task float" entry in the sidebar's More menu.
- The floating window's own close button also hides it.

## Notes

- The companion needs the bundled Python runtime (Python 3.12 with tkinter), which the desktop build already ships.
- "Waiting" is derived from the approval and question requests the agent blocks on, because the agent status itself only knows `idle` and `running`.
- A finished task stays listed until you dismiss it; that is the acknowledgement, not a timeout.

## Code layout

- `index.js` — Host plugin wiring: config, tracker callbacks, DSH events, persistence, the Session-open route.
- `lib/tracker.js` — framework-free task state machine (waiting / running → done → dismissed).
- `lib/open-bridge.js` — the queue behind the browser's long poll for card clicks.
- `lib/companion-supervisor.js` — spawns the companion, owns the NDJSON handshake and restart backoff.
- `lib/python-runtime.js` — finds the bundled interpreter.
- `companion.py` — the tkinter window itself; plain standard library only.
- `companion_platform.py` — everything OS-specific: theme probe, motion preference, DPI awareness, window flags and chrome, wheel units.
- `client.js` — the sidebar entry that turns the window back on, plus the long poll that opens the clicked Session.

The `lib/` modules are pure and unit-tested; `index.js` only connects them to the Harness.
