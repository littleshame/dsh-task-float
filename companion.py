"""Always-on-top desktop companion for the task-float plugin.

The Host streams one JSON state snapshot per line on stdin; this program renders
the tasks in a tkinter window and answers on stdout:

    {"type": "ready"}                     once the window is up
    {"type": "dismiss", "id": "..."}       when the user clears a finished card
    {"type": "open", "id": "..."}          when the user clicks a card
    {"type": "close"}                     when the user closed the window

A card click asks the Host to bring that task's Session up in the DeepSeek
Harness window; the window itself never navigates anything. A double-click does
that and also raises the Harness window, which a background window cannot do for
itself; double-clicking the title bar only raises it.

It is spawned by ``index.js`` and must stay dependency-free: only the standard
library and tkinter, which the bundled Python runtime already ships.
"""

import json
import queue
import sys
import threading
import time
import tkinter as tk
import tkinter.font as tkfont

import companion_platform as platform_support

# The Host writes UTF-8 JSON. On a Chinese Windows the piped stdio defaults to
# the ANSI code page (cp936/GBK), which would garble every Chinese title, so
# force UTF-8 for both directions before doing anything else.
for _stream in (sys.stdin, sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

# ---- layout --------------------------------------------------------------
#: Logical pixels, multiplied by `SCALE` at draw time so a 150% display keeps
#: the same proportions instead of a bitmap-stretched window.
WIDTH = 380
MIN_HEIGHT = 30
MAX_HEIGHT_FRACTION = 0.7
MARGIN = 16
BODY_PADDING = 1
GROUP_PADX = 14
CARD_SPACING = 4
TITLE_MAX_PX = 180
WORKSPACE_MAX_PX = 230
DOT_SIZE = 14
DEFAULT_WORKSPACE = "未分组"

#: Tk reports "pixels per point"; 96 DPI is the 1.0 baseline.
BASE_SCALING = 96.0 / 72.0
SCALE = 1.0

# ---- timing --------------------------------------------------------------
PULSE_MS = 60
PULSE_STEPS = 12  # ~0.7s of breath when a task finishes, then stillness
TICK_MS = 1000
DRAIN_MS = 100

# ---- palette -------------------------------------------------------------
# Light theme. Soft by construction: the card sits barely above the background,
# the hairline is almost invisible, and state is carried by a tinted fill and the
# status mark rather than by coloured borders.
L_BG = "#f0f1f4"
L_CARD = "#fcfcfd"
L_FG = "#222a33"
L_DIM = "#66707c"
L_BORDER = "#eceef2"
L_BORDER_HOT = "#cfd5dd"
L_WARN = "#b06f2a"
L_WARN_WASH = "#fbf6ee"
L_OK = "#3f9d6b"
L_OK_WASH = "#e6f5ec"
L_OK_PULSE = "#d5efdd"
# Dark theme
D_BG = "#141517"
D_CARD = "#212226"
D_FG = "#e6e8ec"
D_DIM = "#9ba4b0"
D_BORDER = "#2b2d31"
D_BORDER_HOT = "#454a52"
D_WARN = "#c79a5b"
D_WARN_WASH = "#24201a"
D_OK = "#5fb98a"
D_OK_WASH = "#1d2a24"
D_OK_PULSE = "#25382d"

FONT_CANDIDATES = [
    "Microsoft YaHei UI",
    "Microsoft YaHei",
    "DengXian",
    "SimHei",
    "PingFang SC",
    "Hiragino Sans GB",
    "Noto Sans CJK SC",
    "Source Han Sans SC",
]
#: Lighter faces read softer at the same size; the regular family is the fallback.
FONT_LIGHT_CANDIDATES = [
    "Microsoft YaHei UI Light",
    "Noto Sans SC Light",
    "Noto Sans SC DemiLight",
    "Microsoft YaHei UI",
    "PingFang SC",
    "Noto Sans CJK SC",
]
if sys.platform == "win32":
    FONT = "Microsoft YaHei UI"
    FONT_LIGHT = "Microsoft YaHei UI Light"
elif sys.platform == "darwin":
    FONT = "PingFang SC"
    FONT_LIGHT = "PingFang SC"
else:
    FONT = "Noto Sans CJK SC"
    FONT_LIGHT = "Noto Sans CJK SC"


def resolve_font(root):
    """Pick the first installed CJK family so text never falls back to tofu."""
    global FONT, FONT_LIGHT
    try:
        families = set(tkfont.families(root))
    except Exception:
        return
    for name in FONT_CANDIDATES:
        if name in families:
            FONT = name
            break
    for name in FONT_LIGHT_CANDIDATES:
        if name in families:
            FONT_LIGHT = name
            return
    FONT_LIGHT = FONT


def effective_scale(scaling, minimum=1.0, maximum=3.0):
    """Turn Tk's pixels-per-point into a layout multiplier.

    At 96 DPI Tk reports ~1.333 and the multiplier is 1.0; at 150% it reports
    2.0 and the multiplier is 1.5, so hand-tuned pixel constants keep their
    proportions next to text that Tk already scales.
    @returns The clamped multiplier.
    """
    try:
        factor = float(scaling) / BASE_SCALING
    except (TypeError, ValueError):
        return minimum
    return max(minimum, min(maximum, factor))


def configure_scale(root):
    """Read Tk's DPI scaling once and expose it through `px()`."""
    global SCALE
    try:
        SCALE = effective_scale(root.tk.call("tk", "scaling"))
    except Exception:
        SCALE = 1.0
    return SCALE


def px(value):
    """Scale one logical pixel value for the current display."""
    return int(round(value * SCALE))


def tooltip_position(x, y, width, height, screen_w, screen_h, margin=8):
    """Keep a tooltip fully on screen, preferring its requested spot.

    The window hugs the right edge, so an unclamped tooltip would be cut off.
    @returns (x, y) clamped into the screen's margin box.
    """
    x = min(x, screen_w - width - margin)
    y = min(y, screen_h - height - margin)
    return max(margin, x), max(margin, y)


def palette(dark):
    if dark:
        return {
            "bg": D_BG,
            "card": D_CARD,
            "fg": D_FG,
            "dim": D_DIM,
            "border": D_BORDER,
            "borderhot": D_BORDER_HOT,
            "warn": D_WARN,
            "warnwash": D_WARN_WASH,
            "ok": D_OK,
            "okwash": D_OK_WASH,
            "okpulse": D_OK_PULSE,
        }
    return {
        "bg": L_BG,
        "card": L_CARD,
        "fg": L_FG,
        "dim": L_DIM,
        "border": L_BORDER,
        "borderhot": L_BORDER_HOT,
        "warn": L_WARN,
        "warnwash": L_WARN_WASH,
        "ok": L_OK,
        "okwash": L_OK_WASH,
        "okpulse": L_OK_PULSE,
    }


#: The window exists so a finished task cannot sit unnoticed. Ranked by what
#: the user came for: the result, then a blocked agent, then work in flight.
STATUS_ORDER = {"done": 0, "waiting": 1, "running": 2}


def status_visual(status, colors):
    """Map one task status to the shapes and colors its card uses.

    The finished card is the one that must catch the eye, but softly: a green
    wash, a 3px accent on its left edge, a tick and a regular-weight title. No
    coloured hairline, no bold. A blocked task gets the amber wash and a thinner
    presence; a running task is the plain card with dimmed text.
    """
    if status == "waiting":
        return {
            "dot": "bullseye",
            "dot_color": colors["warn"],
            "title": colors["fg"],
            "fill": colors["warnwash"],
            "accent": colors["warn"],
            "strong": False,
            "timer": "waiting",
        }
    if status == "done":
        return {
            "dot": "check",
            "dot_color": colors["ok"],
            "title": colors["fg"],
            "fill": colors["okwash"],
            "accent": colors["ok"],
            "strong": True,
            "timer": "total",
        }
    return {
        "dot": "ring",
        "dot_color": colors["dim"],
        "title": colors["dim"],
        "fill": colors["card"],
        "accent": None,
        "strong": False,
        "timer": "elapsed",
    }


def group_marker(tasks, expanded, colors):
    """Dot shown on a collapsed group header that is hiding work worth seeing.

    The marker follows the same rank as the cards: a hidden result is the worst
    case, so it wins over a hidden approval.
    @returns (text, color): empty text when nothing needs attention.
    """
    if expanded:
        return "", colors["dim"]
    statuses = [task.get("status") for task in tasks]
    for status, key in (("done", "ok"), ("waiting", "warn"), ("running", "dim")):
        if status in statuses:
            return "\u25cf", colors[key]
    return "", colors["dim"]


def newly_completed(previous, tasks):
    """Ids that finished since the previously rendered snapshot.

    Only a real transition earns the attention pulse: a task first seen already
    finished (a seeded session, a reload) must not animate.
    @param previous - `{id: status}` read before the snapshot was replaced.
    @param tasks - The incoming snapshot.
    @returns Ids to pulse, in snapshot order.
    """
    finished = []
    for task in tasks:
        if task.get("status") != "done":
            continue
        if previous.get(task.get("id")) in ("running", "waiting"):
            finished.append(task.get("id"))
    return finished


def header_state(tasks):
    """The status word in the header.

    With nothing to list the window collapses to this header bar, so the word is
    what tells the user the window is up but idle. With results waiting it turns
    into a count, which keeps them visible even when the cards are scrolled away.
    @returns '空闲', 'N 待查看', or an empty string.
    """
    if not tasks:
        return "空闲"
    results = sum(1 for task in tasks if task.get("status") == "done")
    return "%d 待查看" % results if results else ""


def fmt(ms):
    """Format a duration in milliseconds as mm:ss, or h:mm:ss past an hour."""
    if ms is None or ms < 0:
        ms = 0
    s = int(ms // 1000)
    h, s = divmod(s, 3600)
    m, sec = divmod(s, 60)
    if h:
        return "%d:%02d:%02d" % (h, m, sec)
    return "%02d:%02d" % (m, sec)


def send_message(message):
    """Write one JSON message to the Host over stdout, as UTF-8 bytes."""
    try:
        payload = (json.dumps(message, ensure_ascii=False) + "\n").encode("utf-8")
        out = getattr(sys.stdout, "buffer", None)
        if out is not None:
            out.write(payload)
            out.flush()
        else:
            sys.stdout.write(payload.decode("utf-8"))
            sys.stdout.flush()
    except Exception:
        pass


def truncate(text, limit):
    text = str(text or "")
    if len(text) > limit:
        return text[:limit] + "…"
    return text


def truncate_to_width(text, measure, max_px):
    """Truncate text with an ellipsis so it fits within max_px pixels."""
    text = str(text or "")
    if max_px <= 0 or measure(text) <= max_px:
        return text
    ellipsis = "…"
    limit = len(text)
    while limit > 0 and measure(text[:limit] + ellipsis) > max_px:
        limit -= 1
    return (text[:limit] + ellipsis) if limit > 0 else ellipsis


def sort_tasks(tasks):
    """Unread results first, then blocked agents, then running work."""
    return sorted(
        tasks,
        key=lambda task: (STATUS_ORDER.get(task.get("status"), 2), task.get("startedAt") or 0),
    )


def group_tasks(tasks):
    """Group tasks by workspace, most urgent group first.

    A group is as urgent as its most urgent task, so a finished task in one
    Workspace is never buried under a run in another.

    @returns [(workspace, [tasks...])] ordered by best status, then by name.
    """
    groups = {}
    for task in tasks:
        groups.setdefault(task.get("workspace") or DEFAULT_WORKSPACE, []).append(task)
    ordered = [(ws, sort_tasks(groups[ws])) for ws in groups]
    ordered.sort(key=lambda pair: (STATUS_ORDER.get(pair[1][0].get("status"), 2), pair[0]))
    return ordered


def task_signature(tasks):
    """The fields that change what is drawn, so identical states skip a rebuild."""
    return tuple(
        (task.get("id"), task.get("status"), task.get("title"), task.get("workspace"))
        for task in tasks
    )


class Tooltip:
    """A delayed hover tooltip showing the untruncated text, kept on screen."""

    #: Long enough that sweeping the pointer across a row of cards does not
    #: flash a string of tooltips, short enough to feel immediate.
    DELAY_MS = 350
    WRAP_PX = 320

    def __init__(self, widget, text, bg, fg, border, font):
        self.widget = widget
        self.text = text
        self.bg = bg
        self.fg = fg
        self.border = border
        self.font = font
        self.tip = None
        self._timer = None
        widget.bind("<Enter>", self._schedule)
        widget.bind("<Leave>", self._hide)
        # The owning widget is destroyed on every rebuild; never keep a stale
        # reference to the tooltip window it took down with it.
        widget.bind("<Destroy>", self._forget)

    def _schedule(self, _event):
        self._cancel()
        try:
            self._timer = self.widget.after(self.DELAY_MS, self._show)
        except Exception:
            self._timer = None

    def _cancel(self):
        if self._timer is not None:
            try:
                self.widget.after_cancel(self._timer)
            except Exception:
                pass
            self._timer = None

    def _show(self):
        self._timer = None
        if self.tip is not None or not self.text:
            return
        try:
            self.tip = tk.Toplevel(self.widget)
            self.tip.wm_overrideredirect(True)
            try:
                self.tip.attributes("-topmost", True)
            except Exception:
                pass
            label = tk.Label(
                self.tip,
                text=self.text,
                bg=self.bg,
                fg=self.fg,
                font=self.font,
                padx=px(8),
                pady=px(4),
                relief="solid",
                bd=1,
                highlightbackground=self.border,
                justify="left",
                wraplength=px(self.WRAP_PX),
            )
            label.pack()
            self.tip.update_idletasks()
            x = self.widget.winfo_rootx() + px(4)
            y = self.widget.winfo_rooty() + self.widget.winfo_height() + px(4)
            x, y = tooltip_position(
                x,
                y,
                self.tip.winfo_reqwidth(),
                self.tip.winfo_reqheight(),
                self.widget.winfo_screenwidth(),
                self.widget.winfo_screenheight(),
            )
            self.tip.wm_geometry("+%d+%d" % (x, y))
        except Exception:
            self._hide()

    def _hide(self, _event=None):
        self._cancel()
        if self.tip is not None:
            try:
                self.tip.destroy()
            except Exception:
                pass
            self.tip = None

    def _forget(self, _event):
        self._cancel()
        self.tip = None


class FloatingWindow:
    def __init__(self, root):
        self.root = root
        self.tasks = []
        self.signature = None
        self.inbox = queue.Queue()
        self._colors = palette(platform_support.dark_mode())
        self.expanded = {}
        self._time_labels = {}
        # One-shot attention pulse: task id -> remaining frames, and the card
        # each id is currently drawn on (cards are rebuilt on every change).
        self._pulse_steps = {}
        # Every widget of every card, so the pulse can repaint a whole card.
        self._card_parts = {}
        self._animating = False
        # Honour the OS "animation effects" switch: the completion pulse is
        # decoration, and a user who turned motion off means it.
        self._motion = platform_support.animations_enabled()
        self.user_closed = False
        # Set by the stdin thread; polled on the Tk thread (Tk is not thread-safe).
        self._stop_event = threading.Event()
        self._max_height = int(root.winfo_screenheight() * MAX_HEIGHT_FRACTION)
        self._build()
        self._rebuild()

    # ---- lifecycle -------------------------------------------------------
    def request_stop(self):
        """Ask the Tk thread to close the window (safe to call from any thread)."""
        self._stop_event.set()

    def close_by_user(self, _event=None):
        """Hide the window because the user asked to; tell the plugin why."""
        self.user_closed = True
        self.root.destroy()

    def _alive(self):
        try:
            return bool(self.root.winfo_exists())
        except Exception:
            return False

    # ---- UI skeleton -----------------------------------------------------
    def colors(self):
        return self._colors

    def _build(self):
        root = self.root
        c = self.colors()

        self._font_title = tkfont.Font(root=root, family=FONT_LIGHT, size=11)
        #: The finished card reads at a normal weight: light text everywhere keeps
        #: the result legible without going back to bold.
        self._font_done = tkfont.Font(root=root, family=FONT, size=11)
        self._font_ws = tkfont.Font(root=root, family=FONT, size=9)

        root.title("DeepSeek Harness")
        platform_support.apply_window_flags(root)
        root.configure(bg=c["border"])

        self.body = tk.Frame(root, bg=c["bg"])
        self.body.pack(fill="both", expand=True, padx=px(BODY_PADDING), pady=px(BODY_PADDING))

        self.head = tk.Frame(self.body, bg=c["bg"], cursor="fleur")
        self.head.pack(fill="x")
        title = tk.Label(
            self.head,
            text="DeepSeek Harness",
            bg=c["bg"],
            fg=c["dim"],
            font=(FONT, 9),
            anchor="w",
            cursor="fleur",
        )
        title.pack(side="left", padx=px(14), pady=px(9))

        # Filled with '空闲' only while nothing is listed, so the collapsed bar
        # still explains itself.
        self._state_label = tk.Label(
            self.head,
            text="",
            bg=c["bg"],
            fg=c["dim"],
            font=(FONT, 9),
            anchor="e",
        )
        self._state_label.pack(side="right", padx=(0, px(2)))

        close = tk.Label(
            self.head,
            text="×",
            bg=c["bg"],
            fg=c["dim"],
            font=(FONT, 13),
            cursor="hand2",
            padx=px(10),
            pady=px(2),
        )
        close.pack(side="right")
        close.bind("<Button-1>", self.close_by_user)
        Tooltip(close, "隐藏悬浮窗", c["card"], c["fg"], c["border"], (FONT, 10))
        root.protocol("WM_DELETE_WINDOW", self.close_by_user)

        for widget in (self.head, title):
            widget.bind("<Button-1>", self._drag_start)
            widget.bind("<B1-Motion>", self._drag_move)
            # Double-clicking the title bar raises the Harness window without
            # navigating; a card does the same and also opens its Session.
            widget.bind("<Double-Button-1>", lambda _event: self._raise_harness())

        self._separator(self.body)

        # Scrollable area without a visible scrollbar; the mouse wheel still works.
        self.canvas = tk.Canvas(self.body, bg=c["bg"], highlightthickness=0, bd=0)
        self.canvas.pack(side="left", fill="both", expand=True)
        self._canvas_visible = True

        self.content = tk.Frame(self.canvas, bg=c["bg"])
        self._window = self.canvas.create_window((0, 0), window=self.content, anchor="nw")

        self.content.bind(
            "<Configure>",
            lambda _event: self.canvas.configure(scrollregion=self.canvas.bbox("all")),
        )
        self.canvas.bind(
            "<Configure>",
            lambda event: self.canvas.itemconfigure(self._window, width=event.width),
        )
        platform_support.bind_wheel(self.canvas, self._scroll)

        x = root.winfo_screenwidth() - px(WIDTH) - px(MARGIN)
        y = px(MARGIN)
        root.geometry("%dx%d+%d+%d" % (px(WIDTH), px(MIN_HEIGHT), x, y))
        platform_support.apply_window_chrome(root)

    def _separator(self, parent, padx=0, pady=0):
        tk.Frame(parent, bg=self.colors()["border"], height=1).pack(
            fill="x", padx=padx, pady=pady
        )

    def _scroll(self, direction):
        """Move the list by whole rows; the platform layer decides the direction."""
        if direction:
            self.canvas.yview_scroll(direction, "units")

    def _drag_start(self, event):
        self._dx = event.x_root - self.root.winfo_x()
        self._dy = event.y_root - self.root.winfo_y()

    def _drag_move(self, event):
        self.root.geometry("+%d+%d" % (event.x_root - self._dx, event.y_root - self._dy))

    # ---- data ------------------------------------------------------------
    def feed(self, line):
        try:
            message = json.loads(line)
        except Exception:
            return
        if message.get("type") != "state":
            return
        tasks = message.get("tasks") or []
        signature = task_signature(tasks)
        if signature == self.signature:
            return
        previous = {task.get("id"): task.get("status") for task in self.tasks}
        self.signature = signature
        # Arm the pulse before the rebuild so the new cards can claim it.
        completed = newly_completed(previous, tasks)
        if self._motion:
            for task_id in completed:
                self._pulse_steps[task_id] = PULSE_STEPS
        # A completion inside a collapsed group would be invisible, which is the
        # one thing this window must not allow.
        for task in tasks:
            if task.get("id") in completed:
                workspace = task.get("workspace") or DEFAULT_WORKSPACE
                if self.expanded.get(workspace) is False:
                    self.expanded[workspace] = True
        self.tasks = tasks
        self._rebuild()
        if self._pulse_steps and not self._animating:
            self._animating = True
            self._animate()

    # ---- render ----------------------------------------------------------
    def _rebuild(self):
        if not self._alive():
            return
        c = self.colors()
        # Keep the reader where they were scrolled; the rebuild throws the
        # widgets away, and with them the canvas offset.
        offset = self.canvas.yview()[0] if self._canvas_visible else 0.0
        for child in self.content.winfo_children():
            child.destroy()
        self._time_labels.clear()
        self._card_parts.clear()
        state = header_state(self.tasks)
        self._state_label.configure(
            text=state,
            fg=c["ok"] if state.endswith("待查看") else c["dim"],
        )

        if not self.tasks:
            # Nothing to scroll: drop the canvas so the window collapses to its
            # header bar instead of holding an empty 150px box on screen.
            self._show_canvas(False)
            self._resize()
            return

        self._show_canvas(True)
        for index, (workspace, tasks) in enumerate(group_tasks(self.tasks)):
            self.expanded.setdefault(workspace, True)
            self._build_group(workspace, tasks, first=index == 0)

        self._resize()
        if offset:
            try:
                self.canvas.yview_moveto(offset)
            except Exception:
                pass

    def _show_canvas(self, visible):
        """Ensure the scrolling area is packed exactly when there are cards."""
        if visible == self._canvas_visible:
            return
        self._canvas_visible = visible
        if visible:
            self.canvas.pack(side="left", fill="both", expand=True)
        else:
            self.canvas.pack_forget()

    def _resize(self):
        """Grow or shrink the window to fit the current cards (up to a cap)."""
        if not self._alive():
            return
        try:
            self.root.update_idletasks()
            head_h = self.head.winfo_reqheight()
            # An unpacked canvas keeps reporting the size it had before its
            # children were destroyed, so idle means zero content by definition.
            content_h = self.content.winfo_reqheight() if self._canvas_visible else 0
            # header + 1px rule + body padding above and below the canvas.
            total = head_h + 1 + content_h + 2 * px(BODY_PADDING)
            height = int(min(self._max_height, max(px(MIN_HEIGHT), total)))
            x = self.root.winfo_x()
            y = self.root.winfo_y()
            self.root.geometry("%dx%d+%d+%d" % (px(WIDTH), height, x, y))
        except Exception:
            pass

    def _dismiss(self, task_id):
        """Remove a finished task locally and tell the Host to forget it."""
        self.tasks = [task for task in self.tasks if task.get("id") != task_id]
        self.signature = task_signature(self.tasks)
        send_message({"type": "dismiss", "id": task_id})
        self._rebuild()

    def _build_group(self, workspace, tasks, first=False):
        c = self.colors()

        # A hairline rule separates groups; the first group starts flush.
        if not first:
            self._separator(self.content, padx=px(16), pady=(px(8), px(4)))

        header = tk.Frame(self.content, bg=c["bg"], cursor="hand2")
        header.pack(fill="x", padx=px(GROUP_PADX), pady=(px(6) if first else 0, 0))

        # Drawn rather than typed: the diamond glyphs (▾ ▸) are font-dependent
        # and sit off the baseline in several CJK families.
        arrow = tk.Canvas(
            header, width=px(10), height=px(10), bg=c["bg"], highlightthickness=0, bd=0
        )
        arrow.pack(side="left", padx=(0, px(4)))

        shown = truncate_to_width(workspace, self._font_ws.measure, px(WORKSPACE_MAX_PX))
        name = tk.Label(
            header,
            text=shown,
            bg=c["bg"],
            fg=c["dim"],
            font=self._font_ws,
            anchor="w",
        )
        name.pack(side="left")
        if shown != workspace:
            Tooltip(name, workspace, c["card"], c["fg"], c["border"], (FONT, 10))

        count = tk.Label(
            header,
            text="(%d)" % len(tasks),
            bg=c["bg"],
            fg=c["dim"],
            font=(FONT, 9),
            anchor="w",
        )
        count.pack(side="left", padx=px(6))

        marker = tk.Label(header, bg=c["bg"], font=(FONT, 9), anchor="w")
        marker.pack(side="left", padx=(0, 2))

        cards = tk.Frame(self.content, bg=c["bg"])
        for task in tasks:
            self._build_card(cards, task)

        expanded = self.expanded.get(workspace, True)
        if expanded:
            self._pack_cards(cards)
        marker_text, marker_color = group_marker(tasks, expanded, c)
        marker.configure(text=marker_text, fg=marker_color)
        self._draw_chevron(arrow, expanded)

        def toggle(_event=None):
            # Rebuild instead of pack/unpack: a frame packed again lands at the
            # end of the packing order, so its cards would render under a later
            # group's header. Deferred so the clicked widget still exists while
            # Tk finishes dispatching the event.
            self.expanded[workspace] = not self.expanded.get(workspace, True)
            self.root.after_idle(self._rebuild)

        for widget in (header, arrow, name, count, marker):
            widget.bind("<Button-1>", toggle)

    def _draw_chevron(self, canvas, expanded):
        """Paint the collapse arrow as a triangle, so its weight matches the text."""
        c = self.colors()
        canvas.delete("all")
        s = px(10)
        mid = s / 2.0
        if expanded:
            points = (px(2), px(3.5), px(8), px(3.5), mid, px(7))
        else:
            points = (px(3.5), px(2), px(3.5), px(8), px(7), mid)
        canvas.create_polygon(*points, fill=c["dim"], outline="")

    def _pack_cards(self, cards):
        cards.pack(fill="x", padx=px(GROUP_PADX), pady=(px(2), px(2)))

    def _build_card(self, parent, task):
        c = self.colors()
        task_id = task.get("id")
        status = task.get("status") or "running"
        look = status_visual(status, c)
        title = task.get("title") or str(task_id)

        card = tk.Frame(
            parent,
            bg=look["fill"],
            highlightbackground=c["border"],
            highlightthickness=1,
        )
        card.pack(fill="x", pady=px(CARD_SPACING))

        # A left accent carries the state at a glance without wrapping the card
        # in a coloured border.
        accent = None
        if look["accent"]:
            accent = tk.Frame(card, bg=look["accent"], width=px(3))
            accent.pack(side="left", fill="y")

        clickable = [card]
        if accent is not None:
            clickable.append(accent)
        clickable.append(self._build_dot(card, task_id, status, look))
        clickable.append(self._build_title(card, title, look))
        if status == "done":
            clickable.append(self._build_dismiss(card, task_id, look))
        clickable.append(self._build_time(card, task, look))

        # The pulse repaints the wash only; the accent keeps its colour.
        self._card_parts[task_id] = [w for w in clickable if w is not accent]

        self._bind_open(card, clickable, task_id)
        card.bind(
            "<Leave>",
            lambda event, frame=card, base=c["border"]: self._hover_out(frame, base, event),
        )

    def _bind_open(self, card, widgets, task_id):
        """Make the whole card open its Session, with a pointer affordance."""
        for widget in widgets:
            widget.configure(cursor="hand2")
            # A widget that owns its click (the ✓ button) keeps it; rebinding
            # the sequence here would silently replace that handler.
            if not getattr(widget, "_tf_own_click", False):
                widget.bind("<Button-1>", lambda _event, tid=task_id: self._open(tid))
                # Double-click is the deliberate gesture: it opens the Session
                # *and* lifts the Harness window, which a background window
                # cannot do for itself.
                widget.bind(
                    "<Double-Button-1>",
                    lambda _event, tid=task_id: self._open_and_raise(tid),
                )
            # "+" keeps any binding the widget already carries (the title's
            # truncation tooltip listens on <Enter>).
            widget.bind(
                "<Enter>",
                lambda _event, frame=card, base=card.cget("highlightbackground"): self._hover_in(
                    frame, base
                ),
                "+",
            )

    def _hover_in(self, card, base):
        """Lift the card's hairline while the pointer is inside it."""
        card._resting_border = base
        card.configure(highlightbackground=self.colors()["borderhot"])

    def _hover_out(self, card, base, event):
        """Restore the outline once the pointer leaves the whole card."""
        try:
            x, y = card.winfo_pointerxy()
            inside = (
                card.winfo_rootx() <= x < card.winfo_rootx() + card.winfo_width()
                and card.winfo_rooty() <= y < card.winfo_rooty() + card.winfo_height()
            )
        except Exception:
            inside = False
        if not inside:
            card.configure(highlightbackground=getattr(card, "_resting_border", base))

    def _open(self, task_id):
        """Ask the Host to bring this task's Session up in the Harness window."""
        send_message({"type": "open", "id": task_id})

    def _open_and_raise(self, task_id):
        """Double-click a card: lift the Harness window, then open its Session.

        The click that produced this event made the companion the foreground
        process, so the operating system permits handing the foreground to the
        Harness window — something a background browser window cannot do.
        """
        self._raise_harness()
        self._open(task_id)

    def _raise_harness(self):
        """Bring the Harness window to the front; a no-op where unsupported."""
        platform_support.focus_app_window()

    def _build_dot(self, card, task_id, status, look):
        c = self.colors()
        size = px(DOT_SIZE)
        dot = tk.Canvas(card, width=size, height=size, bg=look["fill"], highlightthickness=0, bd=0)
        dot.pack(side="left", padx=(px(12), px(9)), pady=px(10))
        color = look["dot_color"]
        if look["dot"] == "bullseye":
            dot.create_oval(px(1), px(1), px(13), px(13), outline=color, width=px(2))
            dot.create_oval(px(4.5), px(4.5), px(9.5), px(9.5), fill=color, outline="")
        elif look["dot"] == "check":
            # Filled disc with a cut-out tick: a finished task reads as finished
            # at a glance, in shape and not only in colour.
            dot.create_oval(px(2), px(2), px(12), px(12), fill=color, outline="")
            dot.create_line(
                px(4.6), px(7.2), px(6.6), px(9.2), px(9.8), px(5.2),
                fill=look["fill"], width=max(1, px(1.6)), capstyle="round", joinstyle="round",
            )
        else:
            dot.create_oval(px(3), px(3), px(11), px(11), outline=color, width=1)
        return dot

    def _build_title(self, card, title, look):
        c = self.colors()
        font = self._font_done if look.get("strong") else self._font_title
        shown = truncate_to_width(title, font.measure, px(TITLE_MAX_PX))
        label = tk.Label(
            card,
            text=shown,
            bg=look["fill"],
            fg=look["title"],
            font=font,
            anchor="w",
        )
        label.pack(side="left", padx=px(4), pady=px(10))
        if shown != title:
            Tooltip(label, title, c["card"], c["fg"], c["border"], (FONT, 10))
        return label

    def _build_dismiss(self, card, task_id, look):
        """The acknowledgement: a tick, not a cross, because nothing is deleted."""
        c = self.colors()
        button = tk.Label(
            card,
            text="✓",
            bg=look["fill"],
            fg=c["dim"],
            font=(FONT, 11),
            cursor="hand2",
            padx=px(9),
            pady=px(7),
        )
        button.pack(side="right")
        button.bind("<Button-1>", lambda _event, tid=task_id: self._dismiss(tid))
        # The card binds its own open handler across every painted part; this
        # marker keeps that from replacing the acknowledgement click.
        button._tf_own_click = True
        Tooltip(button, "标记已读", c["card"], c["fg"], c["border"], (FONT, 10))
        button.bind("<Enter>", lambda _event: button.configure(fg=self.colors()["ok"]), "+")
        button.bind("<Leave>", lambda _event: button.configure(fg=self.colors()["dim"]), "+")
        return button

    def _build_time(self, card, task, look):
        c = self.colors()
        waiting = look["timer"] == "waiting"
        label = tk.Label(
            card,
            bg=look["fill"],
            fg=c["warn"] if waiting else c["dim"],
            font=(FONT, 10),
            anchor="e",
        )
        label.pack(side="right", padx=px(10), pady=px(10))
        if look["timer"] == "elapsed":
            self._time_labels[task.get("id")] = (label, task)
        elif waiting:
            label.configure(text="等待确认")
        else:
            total = (task.get("completedAt") or 0) - (task.get("startedAt") or 0)
            label.configure(text="用时 " + fmt(total))
        return label

    def _update_times(self):
        now = int(time.time() * 1000)
        for label, task in self._time_labels.values():
            elapsed = now - (task.get("startedAt") or now)
            label.configure(text="已运行 " + fmt(elapsed))

    # ---- periodic loops --------------------------------------------------
    def start(self):
        """Start the periodic loops exactly once (each self-reschedules)."""
        self._tick()
        self._drain()

    def _tick(self):
        if not self._alive():
            return
        self._update_times()
        self.root.after(TICK_MS, self._tick)

    def _animate(self):
        """Breathe a just-finished card's wash, then leave it at rest.

        Motion is spent on completion, where a glance elsewhere is the failure
        mode, and only for the arrival. A tinted wash is far softer than the
        outline flash it replaced: nothing about a finished task should shout.
        """
        if not self._alive():
            self._animating = False
            return
        c = self.colors()
        for task_id, remaining in list(self._pulse_steps.items()):
            parts = self._card_parts.get(task_id)
            if not parts:
                self._pulse_steps.pop(task_id, None)
                continue
            remaining -= 1
            fill = c["okpulse"] if (remaining // 2) % 2 else c["okwash"]
            for widget in parts:
                try:
                    widget.configure(bg=fill)
                except Exception:
                    pass
            if remaining <= 0:
                self._pulse_steps.pop(task_id, None)
            else:
                self._pulse_steps[task_id] = remaining
        if self._pulse_steps:
            self.root.after(PULSE_MS, self._animate)
        else:
            self._animating = False

    def _drain(self):
        # Closing from here keeps every Tk call on the main thread.
        if self._stop_event.is_set():
            try:
                self.root.destroy()
            except Exception:
                pass
            return
        try:
            while True:
                self.feed(self.inbox.get_nowait())
        except queue.Empty:
            pass
        if self._alive():
            self.root.after(DRAIN_MS, self._drain)


def stdin_reader(window):
    """Read NDJSON from the Host as raw bytes so the code page cannot interfere."""
    stream = getattr(sys.stdin, "buffer", sys.stdin)
    while True:
        raw = stream.readline()
        if not raw:
            break
        if isinstance(raw, bytes):
            line = raw.decode("utf-8", "replace")
        else:
            line = raw
        window.inbox.put(line)
    # The Host went away; let the Tk thread tear the window down.
    window.request_stop()


def main():
    # Before Tk exists: an unaware process gets its pixels bitmap-stretched on
    # any display above 100%.
    platform_support.enable_dpi_awareness()
    root = tk.Tk()
    resolve_font(root)
    configure_scale(root)
    window = FloatingWindow(root)
    thread = threading.Thread(target=stdin_reader, args=(window,), daemon=True)
    thread.start()
    window.start()
    send_message({"type": "ready"})
    root.mainloop()
    if window.user_closed:
        send_message({"type": "close"})


if __name__ == "__main__":
    main()
