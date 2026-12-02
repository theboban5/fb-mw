"""Homepage suggestions (0077) — what the build offers #/trending to approve.

What is protected, and why each would go wrong quietly:

  * **The calendar.** A round-up offered on Saturday is last week's news; a
    preview offered for the weekend just gone is wrong. Every window is a
    function of `today`, never the clock, so it is pinned here day by day.
  * **Never look forward.** An upset is measured against the table going IN.
    Using the table the result produced understates every upset, and on a
    one-goal swing invents or hides one.
  * **Coverage before claims.** The Golden Boot is a public sentence about who
    scores most; under 80% of goals with a scorer it is a sentence about who
    got typed in, so it is not offered.
  * **The card's limits.** Every headline fits 90 and every body 400, because
    publish_trending_suggestion refuses anything longer and a refusal after a
    tap is the worst place to find out.
  * **A card leaves on time.** live_until is honoured by the build, and a
    card with a window leads one without.
"""

import os
import sys
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from src import adapt, dataset, suggestions as sg  # noqa: E402

CAT = timezone(timedelta(hours=2))

# Wednesday 2 Dec 2026, the weekend before is Fri 27 – Sun 29 Nov, the next
# Fri 4 – Sun 6 Dec.
WED = "2026-12-02"


def comp(cid, level="national", tier=1, age="senior", type_="league"):
    return dataset.Competition(cid, "mw", cid, type_, tier, "m", age, "", "",
                               "", level)


def team(code):
    return adapt.TeamView(code=code, name=code.title())


def match(mid, date, home, away, hg=None, ag=None, status=None, kickoff="15:00"):
    if status is None:
        status = "played" if hg is not None else "scheduled"
    return adapt.MatchView(row=0, matchday=1, date=date, home_code=home,
                           away_code=away, home_goals=hg, away_goals=ag,
                           kickoff=kickoff, match_id=mid, status=status)


def goal(mid, code, name, pid="", own=False, assist=""):
    return adapt.GoalView(mid, code, name, "", "own goal" if own else "",
                          player_id=pid, assist_player_id=assist)


def league(cid, codes, matches, goals=(), kind="league", name=None, slug=None):
    return adapt.LeagueData(
        competition_id=cid, season_id="S", slug=slug or cid.lower(),
        league_name=name or f"{cid} League", season="26/27",
        teams={c: team(c) for c in codes}, matches=list(matches),
        goals=list(goals), points_win=3, points_draw=1, adjustments={},
        adjustment_reasons={}, withdrawn={}, own_goal_total=0, kind=kind)


def ds(*comps, lineups=()):
    return SimpleNamespace(competitions={c.competition_id: c for c in comps},
                           lineups=list(lineups))


def history(prefix, date, results):
    """Earlier played matches, (home, away, hg, ag) each."""
    return [match(f"{prefix}{i}", date, h, a, hg, ag)
            for i, (h, a, hg, ag) in enumerate(results)]


# A four-team table before the weekend: A top, then B, C, D.
TABLE_HISTORY = history("h", "2026-11-01", [
    ("a", "d", 3, 0), ("b", "d", 2, 0), ("c", "d", 1, 0),
    ("a", "c", 2, 0), ("b", "c", 1, 0), ("a", "b", 1, 0),
])


class CalendarTest(unittest.TestCase):
    def test_upcoming_weekend_from_midweek_and_from_inside_it(self):
        self.assertEqual(sg.upcoming_weekend(WED), ("2026-12-04", "2026-12-06"))
        self.assertEqual(sg.upcoming_weekend("2026-12-05"),
                         ("2026-12-04", "2026-12-06"))
        self.assertEqual(sg.upcoming_weekend("2026-12-06"),
                         ("2026-12-04", "2026-12-06"))

    def test_last_weekend_is_offered_monday_to_thursday_only(self):
        self.assertEqual(sg.last_weekend("2026-11-30"), ("2026-11-27", "2026-11-29"))
        self.assertEqual(sg.last_weekend("2026-12-03"), ("2026-11-27", "2026-11-29"))
        self.assertIsNone(sg.last_weekend("2026-12-04"))
        self.assertIsNone(sg.last_weekend("2026-11-29"))

    def test_end_of_is_the_last_second_in_cat(self):
        self.assertEqual(sg.end_of("2026-12-03"), "2026-12-03T23:59:59+02:00")

    def test_ordinals(self):
        self.assertEqual([sg.ordinal(n) for n in (1, 2, 3, 4, 11, 12, 13, 21, 22)],
                         ["1st", "2nd", "3rd", "4th", "11th", "12th", "13th",
                          "21st", "22nd"])

    def test_possessive(self):
        self.assertEqual(sg.possessive("Mighty Wanderers"), "Mighty Wanderers'")
        self.assertEqual(sg.possessive("Silver"), "Silver's")
        self.assertEqual(sg.possessive("Bullets FC"), "Bullets FC's")


class PreviewTest(unittest.TestCase):
    def build(self, fixtures, today=WED):
        lg = league("MW_SL", "abcd", TABLE_HISTORY + fixtures)
        return sg.previews(ds(comp("MW_SL")), [lg], today)

    def test_the_pick_is_the_top_two(self):
        out = self.build([
            match("f1", "2026-12-05", "c", "d"),
            match("f2", "2026-12-06", "a", "b", kickoff="14:00"),
        ])
        self.assertEqual(len(out), 1)
        s = out[0]
        self.assertEqual(s["key"], "preview:MW_SL:2026-12-04")
        self.assertIn("A (1st) v B (2nd), Sun 6 Dec, 14:00", s["body"])
        self.assertIn("Plus 1 more on Saturday.", s["body"])
        self.assertEqual(s["link_url"], "/matches/2026-12-06.html")
        # Live until the end of the last fixture day, not a fixed Sunday.
        self.assertEqual(s["live_until"], "2026-12-06T23:59:59+02:00")

    def test_one_fixture_is_not_a_weekend(self):
        self.assertEqual(self.build([match("f1", "2026-12-05", "a", "b")]), [])

    def test_a_played_fixture_is_not_previewed(self):
        out = self.build([match("f1", "2026-12-05", "a", "b"),
                          match("f2", "2026-12-05", "c", "d")], today="2026-12-06")
        self.assertEqual(out, [])

    def test_cups_are_not_previewed(self):
        lg = league("MW_TOP8", "abcd", [match("f1", "2026-12-05", "a", "b"),
                                        match("f2", "2026-12-05", "c", "d")],
                    kind="cup")
        self.assertEqual(sg.previews(ds(comp("MW_TOP8", type_="cup")), [lg], WED), [])


class RecapTest(unittest.TestCase):
    def weekend(self):
        return [
            match("w1", "2026-11-28", "d", "a", 0, 4),
            match("w2", "2026-11-29", "b", "c", 1, 1),
            match("w3", "2026-11-29", "c", "d"),            # no result yet
        ]

    def test_counts_and_says_what_is_missing(self):
        lg = league("MW_SL", "abcd", TABLE_HISTORY + self.weekend(),
                    name="Super League")
        out = sg.recap(ds(comp("MW_SL")), [lg], WED)
        self.assertEqual(len(out), 1)
        s = out[0]
        self.assertEqual(s["key"], "recap:2026-11-27")
        self.assertEqual(s["headline"], "6 goals in 2 matches this weekend")
        self.assertIn("Biggest win: D 0–4 A in the Super League.", s["body"])
        self.assertIn("A stay top of the Super League", s["body"])
        self.assertIn("1 fixture from that weekend still has no result", s["why"])
        self.assertEqual(s["live_until"], "2026-12-03T23:59:59+02:00")
        self.assertEqual(s["link_url"], "/matches/2026-11-28.html")

    def test_a_new_leader_goes_top(self):
        lg = league("MW_SL", "abcd", TABLE_HISTORY + [
            match("w1", "2026-11-28", "b", "a", 5, 0),
            match("w2", "2026-11-28", "b", "d", 5, 0),
        ], name="Super League")
        s = sg.recap(ds(comp("MW_SL")), [lg], WED)[0]
        self.assertIn("B go top of the Super League.", s["body"])

    def test_not_offered_from_friday(self):
        lg = league("MW_SL", "abcd", TABLE_HISTORY + self.weekend())
        self.assertEqual(sg.recap(ds(comp("MW_SL")), [lg], "2026-12-04"), [])

    def test_the_biggest_win_is_the_top_levels(self):
        sl = league("MW_SL", "abcd", TABLE_HISTORY + self.weekend())
        u14 = league("MW_U14", "wxyz", [match("y1", "2026-11-28", "w", "x", 12, 0)])
        out = sg.recap(ds(comp("MW_SL"), comp("MW_U14", level="district",
                                              age="u14")), [sl, u14], WED)
        self.assertIn("D 0–4 A", out[0]["body"])
        self.assertIn("across 2 competitions", out[0]["headline"])


class GoldenBootTest(unittest.TestCase):
    def build(self, goals):
        played = [match(f"m{i}", "2026-11-28", "a", "b", 1, 0) for i in range(12)]
        lg = league("MW_SL", "ab", played, goals, name="Super League", slug="sl")
        return sg.golden_boot(ds(comp("MW_SL")), [lg], WED)

    def test_a_leader_with_a_gap(self):
        goals = ([goal(f"m{i}", "a", "Kondowe", "P1") for i in range(7)]
                 + [goal(f"m{i}", "a", "Banda", "P2") for i in range(7, 11)])
        s = self.build(goals)[0]
        self.assertEqual(s["headline"], "Golden Boot: Kondowe leads the Super League")
        self.assertIn("Kondowe (A) has 7 league goals, 3 clear of Banda (A).", s["body"])
        self.assertEqual(s["link_url"], "/sl/goalscorers.html")
        self.assertEqual(s["key"], "boot:MW_SL:2026-11-30")

    def test_under_the_coverage_bar_it_is_not_offered(self):
        # 9 of 12 goals entered is 75%.
        goals = [goal(f"m{i}", "a", "Kondowe", "P1") for i in range(9)]
        self.assertEqual(self.build(goals), [])

    def test_only_national_leagues(self):
        played = [match(f"m{i}", "2026-11-28", "a", "b", 1, 0) for i in range(12)]
        goals = [goal(f"m{i}", "a", "Kondowe", "P1") for i in range(12)]
        lg = league("MW_D", "ab", played, goals)
        self.assertEqual(sg.golden_boot(ds(comp("MW_D", level="district")), [lg], WED), [])


class UpsetTest(unittest.TestCase):
    def test_measured_against_the_table_going_in(self):
        # Eight teams; h is last on 0 points going in, a top. h winning moves
        # h off the bottom, so the table AFTER the match would understate it.
        codes = "abcdefgh"
        hist = []
        for i, home in enumerate(codes[:-1]):
            for away in codes[i + 1:]:
                hist.append(match(f"h{home}{away}", "2026-11-01", home, away, 1, 0))
        upset = match("u1", "2026-11-28", "a", "h", 0, 2)
        lg = league("MW_SL", codes, hist + [upset], name="Super League")
        out = sg.upsets(ds(comp("MW_SL")), [lg], WED, match_pages={"u1"})
        self.assertEqual(len(out), 1)
        s = out[0]
        self.assertEqual(s["headline"], "H stun A")
        self.assertIn("H, 8th in the Super League, beat 1st-placed A 2–0 away "
                      "from home.", s["body"])
        self.assertEqual(s["link_url"], "/match/u1.html")

    def test_too_few_games_is_not_an_upset(self):
        hist = [match("h1", "2026-11-01", "a", "b", 1, 0)]
        lg = league("MW_SL", "abcdefgh", hist + [
            match("u1", "2026-11-28", "h", "a", 1, 0)])
        self.assertEqual(sg.upsets(ds(comp("MW_SL")), [lg], WED), [])

    def test_a_draw_is_not_an_upset(self):
        lg = league("MW_SL", "abcd", TABLE_HISTORY + [
            match("u1", "2026-11-28", "d", "a", 1, 1)])
        self.assertEqual(sg.upsets(ds(comp("MW_SL")), [lg], WED), [])


class PlayerOfTheWeekTest(unittest.TestCase):
    def test_hat_trick_beats_brace_and_assists_count_in_any_order(self):
        sl = league("MW_SL", "ab", [match("s1", "2026-11-28", "a", "b", 2, 0)], [
            # The assist arrives BEFORE the assister's own goals in the list.
            goal("s1", "a", "Joseph", "P2", assist="P3"),
            goal("s1", "a", "Joseph", "P2"),
        ], name="Super League")
        lo = league("MW_D", "xy", [match("d1", "2026-11-29", "x", "y", 3, 1)], [
            goal("d1", "x", "Jere", "P1"), goal("d1", "x", "Jere", "P1"),
            goal("d1", "x", "Jere", "P1"),
            goal("d1", "y", "Nobody", "", own=False),
        ], name="District League")
        sl.goals.append(goal("s1", "a", "Phiri", "P3"))
        sl.goals.append(goal("s1", "a", "Phiri", "P3"))
        sl.matches[0].home_goals = 4
        out = sg.player_of_the_week(
            ds(comp("MW_SL"), comp("MW_D", level="district")), [sl, lo], WED,
            player_pages={"P1", "P2", "P3"})
        self.assertEqual([s["key"] for s in out],
                         # P3's assist breaks the tie with P2's equal brace.
                         ["potw:2026-11-27:P1", "potw:2026-11-27:P3",
                          "potw:2026-11-27:P2"])
        self.assertTrue(all(s["group"] == "potw:2026-11-27" for s in out))
        self.assertIn("A hat-trick in X's 3–1 win over Y in the District League.",
                      out[0]["body"])
        self.assertIn("Plus 1 assist.", out[1]["body"])

    def test_no_page_no_suggestion_and_own_goals_do_not_count(self):
        lg = league("MW_SL", "ab", [match("s1", "2026-11-28", "a", "b", 3, 0)], [
            goal("s1", "a", "Banda", "P1", own=True),
            goal("s1", "a", "Banda", "P1", own=True),
            goal("s1", "a", "Mwale", "P9"), goal("s1", "a", "Mwale", "P9"),
        ])
        out = sg.player_of_the_week(ds(comp("MW_SL")), [lg], WED,
                                    player_pages={"P1"})
        self.assertEqual(out, [])

    def test_man_of_the_match_is_noted(self):
        lg = league("MW_SL", "ab", [match("s1", "2026-11-28", "a", "b", 2, 0)], [
            goal("s1", "a", "Joseph", "P2"), goal("s1", "a", "Joseph", "P2")])
        sheet = SimpleNamespace(match_id="s1", player_id="P2", motm=True)
        out = sg.player_of_the_week(ds(comp("MW_SL"), lineups=[sheet]), [lg], WED)
        self.assertIn("Named man of the match.", out[0]["body"])


class LimitsTest(unittest.TestCase):
    def test_long_names_fall_back_and_never_overflow(self):
        long = "The Extremely Long Sponsored Name Of A League " * 3
        lg = league("MW_SL", "abcd", TABLE_HISTORY + [
            match("f1", "2026-12-05", "a", "b"), match("f2", "2026-12-05", "c", "d"),
            match("w1", "2026-11-28", "d", "a", 0, 4),
        ], name=long)
        out = sg.suggestions(ds(comp("MW_SL")), [lg], WED)
        self.assertTrue(out)
        for s in out:
            self.assertLessEqual(len(s["headline"]), sg.HEADLINE_MAX, s)
            self.assertLessEqual(len(s["body"]), sg.BODY_MAX, s)
        self.assertEqual(len({s["key"] for s in out}), len(out))

    def test_nothing_to_say_is_an_empty_list(self):
        self.assertEqual(sg.suggestions(ds(), [], WED), [])


class CardWindowTest(unittest.TestCase):
    NOW = datetime(2026, 12, 3, 12, 0, tzinfo=CAT)

    def card(self, card_id, live_until="", status="live", sort_order=1):
        return dataset.TrendingCard(card_id, status, "", "A win", "", "", "",
                                    "", "", "", sort_order, "", live_until)

    def test_a_card_past_its_window_is_not_live(self):
        self.assertFalse(self.card("x", "2026-12-02T23:59:59+02:00").is_live_at(self.NOW))
        self.assertTrue(self.card("x", "2026-12-03T23:59:59+02:00").is_live_at(self.NOW))
        self.assertTrue(self.card("x", "").is_live_at(self.NOW))
        self.assertFalse(self.card("x", "", status="draft").is_live_at(self.NOW))

    def test_a_window_that_does_not_parse_still_renders(self):
        self.assertTrue(self.card("x", "next thursday").is_live_at(self.NOW))

    def test_windowed_cards_lead_and_expired_ones_vanish(self):
        d = dataset.Dataset()
        for c in (self.card("old", "", sort_order=1),
                  self.card("recap", "2026-12-03T23:59:59+02:00", sort_order=5),
                  self.card("gone", "2026-12-01T23:59:59+02:00", sort_order=0)):
            d.trending[c.card_id] = c
        self.assertEqual([c.card_id for c in d.live_trending(self.NOW)],
                         ["recap", "old"])
        # Without a clock nothing is dropped; windowed cards still lead, in
        # sort_order among themselves.
        self.assertEqual([c.card_id for c in d.live_trending()],
                         ["gone", "recap", "old"])

    def test_the_new_columns_parse_and_old_snapshots_still_do(self):
        header = ("card_id,status,headline,sort_order,live_until,suggestion_key\n")
        cards = dataset.parse_trending(
            header + "MW_TRD_000009,live,Hi,1,2026-12-03T23:59:59+02:00,recap:x\n")
        c = cards["MW_TRD_000009"]
        self.assertEqual((c.live_until, c.suggestion_key),
                         ("2026-12-03T23:59:59+02:00", "recap:x"))
        old = dataset.parse_trending("card_id,status,headline\nA,live,Hi\n")
        self.assertEqual((old["A"].live_until, old["A"].suggestion_key), ("", ""))


if __name__ == "__main__":
    unittest.main()
