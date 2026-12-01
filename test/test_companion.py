"""Unit tests for the companion's pure helpers."""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import companion  # noqa: E402


class FormatTests(unittest.TestCase):
    def test_zero(self):
        self.assertEqual(companion.fmt(0), "00:00")

    def test_seconds_roll_into_minutes(self):
        self.assertEqual(companion.fmt(61_000), "01:01")

    def test_hours_are_included_when_present(self):
        self.assertEqual(companion.fmt(3_661_000), "1:01:01")

    def test_negative_and_missing_are_clamped(self):
        self.assertEqual(companion.fmt(-5), "00:00")
        self.assertEqual(companion.fmt(None), "00:00")

    def test_sub_second_rounds_down(self):
        self.assertEqual(companion.fmt(999), "00:00")


class TruncateTests(unittest.TestCase):
    def test_short_text_is_untouched(self):
        self.assertEqual(companion.truncate("abc", 10), "abc")

    def test_long_text_gets_an_ellipsis(self):
        self.assertEqual(companion.truncate("abcdef", 3), "abc…")

    def test_exact_length_is_untouched(self):
        self.assertEqual(companion.truncate("abc", 3), "abc")

    def test_none_becomes_empty(self):
        self.assertEqual(companion.truncate(None, 5), "")

    def test_chinese_counts_by_character(self):
        self.assertEqual(companion.truncate("修复登录页", 3), "修复登…")


class GroupingTests(unittest.TestCase):
    def task(self, tid, status="running", started=0, workspace=None):
        return {
            "id": tid,
            "title": tid,
            "status": status,
            "startedAt": started,
            "completedAt": None,
            "workspace": workspace,
        }

    def test_groups_by_workspace_and_sorts_names(self):
        tasks = [
            self.task("b", workspace="beta"),
            self.task("a", workspace="alpha"),
            self.task("c", workspace="alpha"),
        ]
        groups = companion.group_tasks(tasks)
        self.assertEqual([ws for ws, _ in groups], ["alpha", "beta"])
        self.assertEqual([t["id"] for t in groups[0][1]], ["a", "c"])

    def test_missing_workspace_uses_the_default_group(self):
        groups = companion.group_tasks([self.task("x", workspace=None)])
        self.assertEqual(groups[0][0], "未分组")

    def test_empty_input_yields_no_groups(self):
        self.assertEqual(companion.group_tasks([]), [])

    def test_finished_tasks_come_before_running_ones(self):
        tasks = [
            self.task("done", status="done", started=10),
            self.task("run", status="running", started=20),
        ]
        groups = companion.group_tasks(tasks)
        self.assertEqual([t["id"] for t in groups[0][1]], ["done", "run"])

    def test_tasks_order_by_start_within_a_status(self):
        tasks = [
            self.task("late", started=200),
            self.task("early", started=100),
        ]
        groups = companion.group_tasks(tasks)
        self.assertEqual([t["id"] for t in groups[0][1]], ["early", "late"])

    def test_unfinished_results_come_first_then_blocked_then_running(self):
        tasks = [
            self.task("run", status="running"),
            self.task("wait", status="waiting"),
            self.task("done", status="done"),
        ]
        groups = companion.group_tasks(tasks)
        self.assertEqual([t["id"] for t in groups[0][1]], ["done", "wait", "run"])

    def test_the_group_holding_the_finished_task_leads(self):
        tasks = [
            self.task("run", status="running", workspace="alpha"),
            self.task("done", status="done", workspace="zeta"),
        ]
        groups = companion.group_tasks(tasks)
        self.assertEqual([ws for ws, _ in groups], ["zeta", "alpha"])

    def test_equally_urgent_groups_fall_back_to_name(self):
        tasks = [
            self.task("b", status="running", workspace="beta"),
            self.task("a", status="running", workspace="alpha"),
        ]
        groups = companion.group_tasks(tasks)
        self.assertEqual([ws for ws, _ in groups], ["alpha", "beta"])


class TruncateToWidthTests(unittest.TestCase):
    def _measure(self):
        # 1 px per character, so width == length.
        return lambda s: len(s)

    def test_text_that_fits_is_untouched(self):
        self.assertEqual(companion.truncate_to_width("abc", self._measure(), 10), "abc")

    def test_text_too_wide_gets_an_ellipsis(self):
        self.assertEqual(companion.truncate_to_width("abcdef", self._measure(), 3), "ab…")

    def test_nothing_fits_yields_just_an_ellipsis(self):
        self.assertEqual(companion.truncate_to_width("ab", self._measure(), 1), "…")

    def test_empty_and_missing_text_are_untouched(self):
        self.assertEqual(companion.truncate_to_width("", self._measure(), 5), "")
        self.assertEqual(companion.truncate_to_width(None, self._measure(), 5), "")

    def test_exact_fit_is_untouched(self):
        self.assertEqual(companion.truncate_to_width("abc", self._measure(), 3), "abc")


class NewlyCompletedTests(unittest.TestCase):
    def task(self, tid, status):
        return {"id": tid, "status": status}

    def test_a_finished_run_earns_the_attention_pulse(self):
        previous = {"s1": "running"}
        self.assertEqual(companion.newly_completed(previous, [self.task("s1", "done")]), ["s1"])

    def test_a_task_that_was_blocked_also_earns_it(self):
        previous = {"s1": "waiting"}
        self.assertEqual(companion.newly_completed(previous, [self.task("s1", "done")]), ["s1"])

    def test_an_already_finished_task_does_not_pulse_again(self):
        previous = {"s1": "done"}
        self.assertEqual(companion.newly_completed(previous, [self.task("s1", "done")]), [])

    def test_a_task_first_seen_finished_never_pulses(self):
        self.assertEqual(companion.newly_completed({}, [self.task("s1", "done")]), [])

    def test_running_and_waiting_tasks_are_not_pulses(self):
        previous = {}
        tasks = [self.task("s1", "running"), self.task("s2", "waiting")]
        self.assertEqual(companion.newly_completed(previous, tasks), [])

    def test_every_finished_transition_is_reported_in_order(self):
        previous = {"a": "running", "b": "done", "c": "waiting"}
        tasks = [
            self.task("c", "done"),
            self.task("a", "done"),
            self.task("b", "done"),
        ]
        self.assertEqual(companion.newly_completed(previous, tasks), ["c", "a"])


class SignatureTests(unittest.TestCase):
    def task(self, **overrides):
        base = {
            "id": "s1",
            "title": "修复登录页",
            "status": "running",
            "startedAt": 1,
            "completedAt": None,
            "workspace": "alpha",
        }
        base.update(overrides)
        return base

    def test_equal_states_share_a_signature(self):
        left = [self.task()]
        right = [self.task(startedAt=99, completedAt=100)]
        self.assertEqual(companion.task_signature(left), companion.task_signature(right))

    def test_every_visible_field_changes_the_signature(self):
        base = companion.task_signature([self.task()])
        for change in (
            {"status": "done"},
            {"title": "另一个任务"},
            {"workspace": "beta"},
            {"id": "s2"},
        ):
            with self.subTest(change=change):
                self.assertNotEqual(base, companion.task_signature([self.task(**change)]))

    def test_order_matters(self):
        first = self.task(id="a")
        second = self.task(id="b")
        self.assertNotEqual(
            companion.task_signature([first, second]),
            companion.task_signature([second, first]),
        )


class PaletteTests(unittest.TestCase):
    def test_light_and_dark_palettes_have_the_same_keys(self):
        self.assertEqual(set(companion.palette(False)), set(companion.palette(True)))

    def test_dark_palette_is_darker_than_the_light_one(self):
        light = companion.palette(False)
        dark = companion.palette(True)
        self.assertNotEqual(light["bg"], dark["bg"])
        self.assertNotEqual(light["fg"], dark["fg"])

    def test_both_palettes_carry_attention_colors(self):
        for dark in (False, True):
            for key in ("warn", "warnwash", "ok", "okwash", "okpulse", "borderhot"):
                self.assertRegex(companion.palette(dark)[key], r"^#[0-9a-f]{6}$")


class StatusVisualTests(unittest.TestCase):
    def test_three_states_use_three_distinct_shapes(self):
        colors = companion.palette(False)
        shapes = {
            status: companion.status_visual(status, colors)["dot"]
            for status in ("running", "waiting", "done")
        }
        self.assertEqual(len(set(shapes.values())), 3)

    def test_three_states_use_three_distinct_washes(self):
        colors = companion.palette(False)
        fills = {
            status: companion.status_visual(status, colors)["fill"]
            for status in ("running", "waiting", "done")
        }
        self.assertEqual(len(set(fills.values())), 3)

    def test_a_finished_task_carries_a_green_washed_card(self):
        colors = companion.palette(False)
        look = companion.status_visual("done", colors)
        self.assertEqual(look["dot"], "check")
        self.assertEqual(look["dot_color"], colors["ok"])
        self.assertEqual(look["fill"], colors["okwash"])
        self.assertEqual(look["title"], colors["fg"], "the result stays readable")
        self.assertEqual(look["timer"], "total")

    def test_a_running_task_stays_quiet(self):
        colors = companion.palette(False)
        look = companion.status_visual("running", colors)
        self.assertEqual(look["dot"], "ring")
        self.assertEqual(look["dot_color"], colors["dim"])
        self.assertEqual(look["title"], colors["dim"], "running text recedes")
        self.assertEqual(look["fill"], colors["card"], "no tint while it just runs")

    def test_waiting_sits_on_a_warm_wash_with_its_own_timer_mode(self):
        colors = companion.palette(False)
        look = companion.status_visual("waiting", colors)
        self.assertEqual(look["dot"], "bullseye")
        self.assertEqual(look["dot_color"], colors["warn"])
        self.assertEqual(look["fill"], colors["warnwash"])
        self.assertEqual(look["timer"], "waiting")

    def test_an_unknown_status_falls_back_to_running(self):
        look = companion.status_visual("bogus", companion.palette(False))
        self.assertEqual(look["dot"], "ring")

    def test_a_finished_task_carries_the_accent_bar_and_regular_weight(self):
        colors = companion.palette(False)
        look = companion.status_visual("done", colors)
        self.assertEqual(look["accent"], colors["ok"])
        self.assertTrue(look["strong"], "the result reads at a normal weight")

    def test_a_waiting_task_carries_the_warm_accent(self):
        colors = companion.palette(False)
        look = companion.status_visual("waiting", colors)
        self.assertEqual(look["accent"], colors["warn"])
        self.assertFalse(look["strong"])

    def test_a_running_task_carries_no_accent(self):
        look = companion.status_visual("running", companion.palette(False))
        self.assertIsNone(look["accent"])

    def test_only_the_finished_state_uses_the_strong_weight(self):
        colors = companion.palette(False)
        strong = [
            status
            for status in ("done", "waiting", "running")
            if companion.status_visual(status, colors)["strong"]
        ]
        self.assertEqual(strong, ["done"])


class GroupMarkerTests(unittest.TestCase):
    DOT = "\u25cf"

    def task(self, status):
        return {"status": status}

    def test_expanded_groups_show_nothing(self):
        text, _ = companion.group_marker([self.task("waiting")], True, companion.palette(False))
        self.assertEqual(text, "")

    def test_a_collapsed_group_hiding_a_result_is_marked_green(self):
        colors = companion.palette(False)
        text, color = companion.group_marker([self.task("done")], False, colors)
        self.assertEqual(text, self.DOT)
        self.assertEqual(color, colors["ok"])

    def test_a_hidden_result_outranks_a_hidden_approval(self):
        colors = companion.palette(False)
        _, color = companion.group_marker([self.task("waiting"), self.task("done")], False, colors)
        self.assertEqual(color, colors["ok"])

    def test_a_collapsed_waiting_group_is_marked_amber(self):
        colors = companion.palette(False)
        text, color = companion.group_marker([self.task("waiting")], False, colors)
        self.assertEqual(text, self.DOT)
        self.assertEqual(color, colors["warn"])

    def test_a_collapsed_running_group_is_marked_dim(self):
        colors = companion.palette(False)
        text, color = companion.group_marker([self.task("running")], False, colors)
        self.assertEqual(text, self.DOT)
        self.assertEqual(color, colors["dim"])


class HeaderStateTests(unittest.TestCase):
    def test_an_idle_window_says_so(self):
        self.assertEqual(companion.header_state([]), "空闲")

    def test_a_listed_task_clears_the_word(self):
        self.assertEqual(companion.header_state([{"status": "running"}]), "")

    def test_waiting_results_are_counted_in_the_header(self):
        tasks = [{"status": "done"}, {"status": "done"}, {"status": "running"}]
        self.assertEqual(companion.header_state(tasks), "2 待查看")


class FocusAppWindowTests(unittest.TestCase):
    def test_other_platforms_are_a_quiet_no_op(self):
        self.assertFalse(companion.platform_support.focus_app_window(platform="darwin"))
        self.assertFalse(companion.platform_support.focus_app_window(platform="linux"))


class ScaleTests(unittest.TestCase):
    def test_96_dpi_is_the_baseline(self):
        self.assertAlmostEqual(companion.effective_scale(96 / 72), 1.0)

    def test_a_150_percent_display_scales_the_layout(self):
        self.assertAlmostEqual(companion.effective_scale(2.0), 1.5)

    def test_unreadable_input_falls_back_to_one(self):
        self.assertEqual(companion.effective_scale(None), 1.0)
        self.assertEqual(companion.effective_scale("x"), 1.0)

    def test_the_multiplier_is_clamped(self):
        self.assertEqual(companion.effective_scale(10), 3.0)
        self.assertEqual(companion.effective_scale(0.1), 1.0)

    def test_px_rounds_to_whole_pixels(self):
        self.assertIsInstance(companion.px(380), int)


class TooltipPositionTests(unittest.TestCase):
    def test_a_tooltip_that_fits_keeps_its_spot(self):
        self.assertEqual(companion.tooltip_position(100, 100, 200, 50, 1920, 1080), (100, 100))

    def test_the_right_edge_pulls_it_back(self):
        x, _ = companion.tooltip_position(1800, 100, 200, 50, 1920, 1080)
        self.assertEqual(x, 1920 - 200 - 8)

    def test_the_bottom_edge_pulls_it_up(self):
        _, y = companion.tooltip_position(100, 1050, 200, 50, 1920, 1080)
        self.assertEqual(y, 1080 - 50 - 8)

    def test_it_never_leaves_the_screen(self):
        self.assertEqual(companion.tooltip_position(-50, -50, 200, 50, 1920, 1080), (8, 8))


if __name__ == "__main__":
    unittest.main()
