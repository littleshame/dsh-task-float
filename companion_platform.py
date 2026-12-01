"""Per-OS behaviour for the task-float window.

Everything that is not portable lives here so porting the window — or changing
how it hooks the desktop — touches one small module instead of the renderer.
Every function degrades to a no-op or a sensible default on a platform it does
not cover; none of them raise.

Windows support is the one that ships today; the macOS and Linux branches are
deliberately small and easy to verify on the real thing.
"""

import os
import subprocess
import sys

#: Query timeout for the small OS commands used off Windows.
QUERY_TIMEOUT = 2.0

#: Window-title fragment identifying the Harness application window.
HARNESS_WINDOW_TITLE = "DeepSeek Harness"

# ---- theme and motion ----------------------------------------------------


def dark_mode():
    """True when the OS is currently in its dark appearance."""
    try:
        if sys.platform == "win32":
            return _windows_dark()
        if sys.platform == "darwin":
            return _macos_dark()
        return _linux_dark()
    except Exception:
        return False


def _windows_dark():
    import winreg

    key = winreg.OpenKey(
        winreg.HKEY_CURRENT_USER,
        r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
    )
    try:
        value, _ = winreg.QueryValueEx(key, "AppsUseLightTheme")
    finally:
        winreg.CloseKey(key)
    return value == 0


def _macos_dark():
    return _run(["defaults", "read", "-g", "AppleInterfaceStyle"]) == "Dark"


def _linux_dark():
    scheme = _run(["gsettings", "get", "org.gnome.desktop.interface", "color-scheme"])
    if "dark" in scheme:
        return True
    theme = _run(["gsettings", "get", "org.gnome.desktop.interface", "gtk-theme"])
    return "dark" in theme.lower()


def animations_enabled():
    """True when the OS still wants animation effects; the completion pulse obeys it."""
    try:
        if sys.platform == "win32":
            return _windows_animations()
        if sys.platform == "darwin":
            return _run(["defaults", "read", "com.apple.universalaccess", "reduceMotion"]) != "1"
        value = _run(["gsettings", "get", "org.gnome.desktop.interface", "enable-animations"])
        return value.lower() != "false"
    except Exception:
        return True


def _windows_animations():
    import ctypes

    enabled = ctypes.c_int(1)
    ok = ctypes.windll.user32.SystemParametersInfoW(0x1042, 0, ctypes.byref(enabled), 0)
    # A failed probe means "we do not know"; keep the cue rather than silently
    # disabling it for everyone whose SPI call happens to fail.
    return bool(enabled.value) if ok else True


def _run(command):
    """Run one small OS query, returning trimmed stdout or '' on any failure."""
    try:
        result = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=QUERY_TIMEOUT,
            check=False,
        )
        return (result.stdout or "").strip()
    except Exception:
        return ""


# ---- window integration --------------------------------------------------


def enable_dpi_awareness():
    """Make the process DPI aware before Tk starts, so a scaled display stays sharp.

    Windows only: without it the whole window is bitmap stretched. macOS and
    Linux toolkits handle this themselves.
    """
    if sys.platform != "win32":
        return
    try:
        import ctypes

        ctypes.windll.shcore.SetProcessDpiAwareness(1)
        return
    except Exception:
        pass
    try:
        import ctypes

        ctypes.windll.user32.SetProcessDPIAware()
    except Exception:
        pass


def apply_window_flags(root):
    """Borderless, always on top, and a tool window where that exists."""
    root.overrideredirect(True)
    _quietly(lambda: root.attributes("-topmost", True))
    if sys.platform == "win32":
        _quietly(lambda: root.attributes("-toolwindow", True))


def apply_window_chrome(root):
    """Rounded corners and a frame shadow where the OS offers them.

    Windows 11 exposes both through DWM; an older Windows simply ignores the
    calls, and macOS/Linux own their window decoration already.
    """
    if sys.platform != "win32":
        return
    try:
        import ctypes

        user32 = ctypes.windll.user32
        hwnd = user32.GetParent(root.winfo_id()) or root.winfo_id()
        round_pref = ctypes.c_int(2)  # DWMWCP_ROUND
        ctypes.windll.dwmapi.DwmSetWindowAttribute(
            hwnd, 33, ctypes.byref(round_pref), ctypes.sizeof(round_pref)
        )
        policy = ctypes.c_int(2)  # DWMNCRP_ENABLED
        ctypes.windll.dwmapi.DwmSetWindowAttribute(
            hwnd, 2, ctypes.byref(policy), ctypes.sizeof(policy)
        )
    except Exception:
        pass


def focus_app_window(platform=None, title=HARNESS_WINDOW_TITLE):
    """Bring the Harness application window to the foreground.

    Called from a click inside the floating window, so this process owns the
    foreground at that moment and Windows permits handing it to another window.
    A minimized window is restored first. Every other platform, and a window
    the user has since closed, is a quiet no-op.

    @param platform - OS name to act for; defaults to the running interpreter's.
    @param title - Window-title fragment identifying the Harness window.
    @returns Whether a matching window was raised.
    """
    platform = sys.platform if platform is None else platform
    if not platform.startswith("win"):
        return False
    try:
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.windll.user32
        own_pid = os.getpid()
        found = []

        @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        def visit(hwnd, _lparam):
            pid = wintypes.DWORD()
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            # Our own window carries the same title, so never raise ourselves.
            if pid.value == own_pid or not user32.IsWindowVisible(hwnd):
                return True
            length = user32.GetWindowTextLengthW(hwnd)
            if length <= 0:
                return True
            text = ctypes.create_unicode_buffer(length + 1)
            user32.GetWindowTextW(hwnd, text, length + 1)
            if title not in text.value:
                return True
            # Another task-float window (a second Harness instance, or this
            # plugin reloaded) is titled the same, but it is a Tk toplevel —
            # never the application window the user asked to raise.
            klass = ctypes.create_unicode_buffer(256)
            user32.GetClassNameW(hwnd, klass, 256)
            if klass.value.startswith("Tk"):
                return True
            found.append(hwnd)
            return True

        user32.EnumWindows(visit, 0)
        if not found:
            return False
        hwnd = found[0]
        if user32.IsIconic(hwnd):
            user32.ShowWindow(hwnd, 9)  # SW_RESTORE
        user32.AllowSetForegroundWindow(0xFFFFFFFF)  # ASFW_ANY
        user32.SetForegroundWindow(hwnd)
        if user32.GetForegroundWindow() != hwnd:
            # A borderless, tool-window companion may never become the
            # foreground process itself, and Windows then refuses the hand-off.
            # Attaching to the foreground input queue makes the request legal.
            try:
                kernel32 = ctypes.windll.kernel32
                foreground = user32.GetForegroundWindow()
                target_thread = wintypes.DWORD()
                user32.GetWindowThreadProcessId(foreground, ctypes.byref(target_thread))
                current_thread = kernel32.GetCurrentThreadId()
                if target_thread.value and target_thread.value != current_thread:
                    user32.AttachThreadInput(current_thread, target_thread.value, True)
                    try:
                        user32.SetForegroundWindow(hwnd)
                    finally:
                        user32.AttachThreadInput(current_thread, target_thread.value, False)
            except Exception:
                pass
        user32.BringWindowToTop(hwnd)
        return True
    except Exception:
        return False


# ---- wheel ---------------------------------------------------------------

def wheel_direction(event, platform=None):
    """Translate one wheel event into scroll steps: -1 up, +1 down, 0 ignore.

    Windows reports 120 units per notch (so a fast wheel can cover several
    steps), macOS reports small deltas that must still move exactly one step,
    and X11 delivers no wheel event at all — it sends Button-4/5 instead.
    """
    platform = sys.platform if platform is None else platform
    try:
        delta = int(getattr(event, "delta", 0))
    except (TypeError, ValueError):
        return 0
    if not delta:
        return 0
    if platform.startswith("win"):
        return -int(delta / 120) or (-1 if delta > 0 else 1)
    return -1 if delta > 0 else 1


def bind_wheel(widget, scroll):
    """Bind wheel scrolling for this OS; `scroll(direction)` moves the view."""
    widget.bind_all("<MouseWheel>", lambda event: scroll(wheel_direction(event)))
    if sys.platform.startswith("linux"):
        widget.bind_all("<Button-4>", lambda _event: scroll(-1))
        widget.bind_all("<Button-5>", lambda _event: scroll(1))


def _quietly(action):
    try:
        action()
    except Exception:
        pass
