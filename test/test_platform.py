"""Unit tests for the per-OS shims in `companion_platform`."""

import sys
import types
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import companion_platform  # noqa: E402


class WheelDirectionTests(unittest.TestCase):
    def event(self, delta):
        return types.SimpleNamespace(delta=delta)

    def test_windows_one_notch_is_one_step(self):
        self.assertEqual(companion_platform.wheel_direction(self.event(120), "win32"), -1)
        self.assertEqual(companion_platform.wheel_direction(self.event(-120), "win32"), 1)

    def test_windows_fast_wheel_covers_several_steps(self):
        self.assertEqual(companion_platform.wheel_direction(self.event(360), "win32"), -3)

    def test_windows_sub_notch_delta_still_moves_one_step(self):
        self.assertEqual(companion_platform.wheel_direction(self.event(30), "win32"), -1)

    def test_macos_small_deltas_still_move_one_step(self):
        self.assertEqual(companion_platform.wheel_direction(self.event(1), "darwin"), -1)
        self.assertEqual(companion_platform.wheel_direction(self.event(-1), "darwin"), 1)

    def test_zero_and_malformed_deltas_are_ignored(self):
        self.assertEqual(companion_platform.wheel_direction(self.event(0), "win32"), 0)
        self.assertEqual(companion_platform.wheel_direction(object(), "win32"), 0)
        self.assertEqual(companion_platform.wheel_direction(self.event(None), "win32"), 0)


class ProbeTests(unittest.TestCase):
    def test_the_theme_probe_answers_a_boolean(self):
        self.assertIsInstance(companion_platform.dark_mode(), bool)

    def test_the_motion_probe_answers_a_boolean(self):
        self.assertIsInstance(companion_platform.animations_enabled(), bool)


if __name__ == "__main__":
    unittest.main()
