"""Tests for the results page's previous / next bar at the foot of the list.

A colleague scrolled through a matchday and no longer read the chip strip at
the top as pages, so the foot of the list carries Previous / Next as well.
The script fills the names in from each group's data-md-name; these pin that
every group carries one, in the same words as its heading, and that the bar
ships hidden like the pager (no JS: every matchday shows, nothing to page).
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from src import render  # noqa: E402
from src.adapt import MatchView, TeamView  # noqa: E402

TEAMS = {"AAA": TeamView(code="AAA", name="Alpha FC"),
         "BBB": TeamView(code="BBB", name="Beta FC")}


def match(md, date):
    return MatchView(md, md, date, "AAA", "BBB", None, None, status="scheduled")


class FootPagerTest(unittest.TestCase):
    def test_the_bar_ships_hidden_with_both_steps(self):
        html = render.render_results([match(1, "2026-08-15"), match(2, "2026-08-22")],
                                     TEAMS, season="26/27", league_name="X")
        self.assertIn('<nav class="v2-md-foot" data-md-foot hidden', html)
        self.assertIn('data-md-step="prev"', html)
        self.assertIn('data-md-step="next"', html)

    def test_each_group_names_itself_as_its_heading_does(self):
        html = render.render_results([match(1, "2026-08-15"), match(2, "2026-08-22")],
                                     TEAMS, season="26/27", league_name="X")
        self.assertIn('data-md="2" data-md-name="Matchday 2"', html)
        self.assertIn('<td colspan="4">MATCHDAY 2</td>', html)

    def test_a_cup_round_is_named_by_its_label(self):
        html = render.render_results([match(1, "2026-08-15"), match(2, "2026-08-22")],
                                     TEAMS, season="26/27", league_name="X",
                                     md_labels={1: "Semi-finals", 2: "Final"})
        self.assertIn('data-md="1" data-md-name="Semi-finals"', html)
        self.assertIn("SEMI-FINALS", html)

    def test_no_matches_no_bar(self):
        html = render.render_results([], TEAMS, season="26/27", league_name="X")
        self.assertNotIn("data-md-foot", html)


if __name__ == "__main__":
    unittest.main()
