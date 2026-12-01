"""Process-level tests for the companion's stdio protocol.

These spawn a real Python process and exercise the wire contract the Host
plugin relies on: UTF-8 NDJSON in, a clean exit on stdin EOF, and the
explicit {"type": "close"} handshake when the user closes the window.
"""

import json
import os
import subprocess
import sys
import textwrap
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
COMPANION = ROOT / "companion.py"

# A Chinese title is the regression we care about: the Host writes UTF-8, but
# the Windows code page would garble it if the companion trusted the default.
CHINESE_TITLE = "修复登录页的中文乱码问题"


def start(script, args=()):
    return subprocess.Popen(
        [sys.executable, str(script), *args],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        cwd=str(ROOT),
    )


def close_pipes(proc):
    """Release the pipes so a passing test does not emit ResourceWarnings."""
    for stream in (proc.stdin, proc.stdout, proc.stderr):
        try:
            if stream is not None:
                stream.close()
        except Exception:
            pass


def write_state(proc, tasks):
    payload = json.dumps({"type": "state", "tasks": tasks}, ensure_ascii=False)
    proc.stdin.write(payload.encode("utf-8") + b"\n")
    proc.stdin.flush()


class StdioProtocolTests(unittest.TestCase):
    def test_companion_announces_ready_before_anything_else(self):
        proc = start(COMPANION)
        try:
            line = proc.stdout.readline()
            self.assertEqual(json.loads(line), {"type": "ready"})
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            close_pipes(proc)

    def test_companion_stays_alive_and_exits_on_stdin_eof(self):
        proc = start(COMPANION)
        try:
            proc.stdout.readline()  # ready handshake
            write_state(proc, [{
                "id": "s1",
                "title": CHINESE_TITLE,
                "status": "running",
                "startedAt": int(time.time() * 1000) - 5000,
                "completedAt": None,
                "workspace": "demo",
            }])
            time.sleep(1.0)
            self.assertIsNone(proc.poll(), "companion must stay running while fed")
            proc.stdin.close()
            self.assertEqual(proc.wait(timeout=10), 0, "clean exit after EOF")
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            close_pipes(proc)

    def test_malformed_lines_do_not_kill_the_companion(self):
        proc = start(COMPANION)
        try:
            proc.stdout.readline()  # ready handshake
            proc.stdin.write(b"not json\n")
            proc.stdin.write(b'{"type":"state","tasks":[]}\n')
            proc.stdin.write(b"\xff\xfe garbage\n")
            proc.stdin.flush()
            time.sleep(0.8)
            self.assertIsNone(proc.poll())
            proc.stdin.close()
            self.assertEqual(proc.wait(timeout=10), 0)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            close_pipes(proc)

    def test_user_close_emits_the_close_handshake(self):
        driver = HERE / "_close_driver.py"
        driver.write_text(textwrap.dedent("""
            import sys
            sys.path.insert(0, r"%s")
            import companion
            root = companion.tk.Tk()
            root.withdraw()
            window = companion.FloatingWindow(root)
            window.close_by_user()
            root.mainloop()
            if window.user_closed:
                companion.send_message({"type": "close"})
        """) % str(ROOT), encoding="utf-8")
        try:
            proc = start(driver)
            out, err = proc.communicate(timeout=15)
            self.assertEqual(proc.returncode, 0, err.decode("utf-8", "replace"))
            lines = [line for line in out.decode("utf-8").splitlines() if line.strip()]
            self.assertEqual(json.loads(lines[-1]), {"type": "close"})
        finally:
            driver.unlink(missing_ok=True)

    def test_double_click_raises_the_harness_window_and_opens_the_session(self):
        driver = HERE / "_double_click_driver.py"
        driver.write_text(textwrap.dedent("""
            import json
            import sys
            sys.path.insert(0, r"%s")
            import companion

            raised = []
            companion.platform_support.focus_app_window = (
                lambda *args, **kwargs: raised.append(True) or True
            )
            root = companion.tk.Tk()
            root.withdraw()
            window = companion.FloatingWindow(root)
            window.feed(
                '{"type":"state","tasks":[{"id":"s1","title":"任务","status":"done",'
                '"startedAt":1,"completedAt":2,"workspace":"w"}]}'
            )
            window._open_and_raise("s1")
            parts = window._card_parts.get("s1") or []
            print(json.dumps({
                "raised": len(raised),
                "parts": len(parts),
                "open_bindings": len([w for w in parts if w.bind("<Double-Button-1>")]),
                "own_click": len([w for w in parts if getattr(w, "_tf_own_click", False)]),
            }))
            root.destroy()
        """) % str(ROOT), encoding="utf-8")
        try:
            proc = start(driver)
            out, err = proc.communicate(timeout=15)
            self.assertEqual(proc.returncode, 0, err.decode("utf-8", "replace"))
            lines = [line for line in out.decode("utf-8").splitlines() if line.strip()]
            messages = [json.loads(line) for line in lines]
            self.assertTrue(
                any(message == {"type": "open", "id": "s1"} for message in messages),
                "double-click must still open the task's Session",
            )
            summary = messages[-1]
            self.assertEqual(summary["raised"], 1, "the Harness window must be raised once")
            # The ✓ acknowledgement owns its click, so it must not carry the
            # card's open bindings; every other card part must.
            self.assertEqual(summary["own_click"], 1)
            self.assertEqual(summary["open_bindings"], summary["parts"] - 1)
        finally:
            driver.unlink(missing_ok=True)

    def test_dismiss_removes_locally_and_emits_the_dismiss_message(self):
        driver = HERE / "_dismiss_driver.py"
        driver.write_text(textwrap.dedent("""
            import sys
            sys.path.insert(0, r"%s")
            import companion
            root = companion.tk.Tk()
            root.withdraw()
            window = companion.FloatingWindow(root)
            window.feed('{"type":"state","tasks":[{"id":"s1","title":"任务","status":"done","startedAt":1,"completedAt":2,"workspace":"w"}]}')
            window._dismiss("s1")
            assert all(t.get("id") != "s1" for t in window.tasks), "task should be gone locally"
            root.destroy()
        """) % str(ROOT), encoding="utf-8")
        try:
            proc = start(driver)
            out, err = proc.communicate(timeout=15)
            self.assertEqual(proc.returncode, 0, err.decode("utf-8", "replace"))
            lines = [line for line in out.decode("utf-8").splitlines() if line.strip()]
            self.assertTrue(
                any(json.loads(line) == {"type": "dismiss", "id": "s1"} for line in lines),
                "expected a dismiss message on stdout",
            )
        finally:
            driver.unlink(missing_ok=True)


if __name__ == "__main__":
    unittest.main()
