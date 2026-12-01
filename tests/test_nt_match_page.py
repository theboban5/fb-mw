"""Tests for the national-team match pages (src/nt_match_page.py).

The same two silent failures as test_match_page: a link to a page nobody
wrote, and history that leaks forward. Plus the one this schema adds: the
league and national-team pages share /match/ and one set of ids, so a key
must never be taken for the other kind.
"""

import os
import re
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from src import flags, matches_page, nt, nt_match_page, nt_page, og_card, render  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TEMPLATES = os.path.join(ROOT, "templates")
STATIC = os.path.join(ROOT, "static")

TEAMS = (
    "team_code,team_name,category\n"
    "MW_W,Malawi (Women's),senior\n"
    "MW_M,Malawi (Men's),senior\n"
    "MW_U20W,Malawi U20 (Women's),youth\n"
)

MATCHES = (
    "match_id,team_code,date,competition,opponent,home_away,neutral,venue,"
    "city,country,team_score,opponent_score,status,coach,extra_time,"
    "penalty_shootout,extra_time_result,kickoff,unofficial,source_type\n"
    # Before FIRST_YEAR: shown on the team pages, no page of its own.
    "1,MW_W,2025-06-01,Friendly,Albania,home,FALSE,,,,1,1,played,,FALSE,FALSE,,,,\n"
    # An unofficial 2026 meeting: shown everywhere, counted in no record.
    "2,MW_W,2026-03-01,Friendly,Albania,away,FALSE,,,,0,5,played,,FALSE,FALSE,,,TRUE,\n"
    "744,MW_W,2026-11-28,Yongchuan International Tournament,Albania,home,TRUE,"
    "Yongchuan Sports Center,Chongqing,China,4,3,played,Randy Waldrum,FALSE,"
    "FALSE,,09:00,,fa\n"
    "745,MW_W,2026-12-01,Yongchuan International Tournament,Thailand,away,TRUE,"
    "Yongchuan Sports Center,Chongqing,China,8,2,played,Randy Waldrum,FALSE,"
    "FALSE,,09:00,,fa\n"
    "746,MW_W,2026-12-04,Yongchuan International Tournament,China,away,FALSE,"
    "Yongchuan Sports Center,Chongqing,China,,,scheduled,,FALSE,FALSE,,13:35,,fa\n"
    # A later meeting with Albania: must not count as history for 744.
    "747,MW_W,2027-02-01,Friendly,Albania,home,FALSE,,,,2,0,played,,FALSE,FALSE,,,,\n"
    # A fixture with no date yet: current by definition.
    "748,MW_M,tbd,Friendly,Zambia,home,FALSE,,,,,,scheduled,,FALSE,FALSE,,,,\n"
    # A team with no page: no match pages either.
    "749,MW_U20W,2026-10-01,Friendly,Zambia,home,FALSE,,,,1,0,played,,FALSE,FALSE,,,,\n"
)

GOALS = (
    "goal_id,match_id,team_id,player_name,player_id,minute,stoppage,period,"
    "goal_type,source_ref\n"
    "1,744,MW_W,Tabitha Chawinga,CAF_MW_000503,3,,1h,,ref\n"
    "2,744,ALBANIA_W,Fortesa Berisha,,6,,1h,,ref\n"
    "3,745,MW_W,Leticia Chinyamula,CAF_MW_000539,90,1,2h,,ref\n"
)

LINEUPS = (
    "match_id,team_id,player_name,player_id,shirt_number,position,role,"
    "captain,minute_on,minute_off,replaced_player,yellow_card,"
    "yellow_red_card,red_card\n"
    "744,MW_W,Tabitha Chawinga,CAF_MW_000503,11,FW,starting,TRUE,,,,FALSE,FALSE,FALSE\n"
)

COMPS = (
    "team_code,competition_name,group_name,position,played,won,drawn,lost,"
    "points,last_update,wikipedia_url,team_name,goals_for,goals_against\n"
    "MW_W,Yongchuan International Tournament,,1,2,2,0,0,6,2026-12-01,,,12,5\n"
    "CHINA_W,Yongchuan International Tournament,,2,1,1,0,0,3,2026-12-01,,China,3,0\n"
)

SQUADS = (
    "squad_id,competition,match_id_range,team_id,announcement_date,"
    "competition_context,player_name,player_id,position,shirt_number,club,"
    "domestic_team_id,club_country,notes,coach\n"
)

KNOCKOUT = (
    "tie_id,competition_name,stage,slot,home_name,away_name,home_score,"
    "away_score,home_pens,away_pens,extra_time,date,kickoff,venue,city,"
    "status,nt_match_id\n"
)


def _ntd():
    return nt.parse_all({
        "nt_teams": TEAMS, "nt_matches": MATCHES, "nt_goals": GOALS,
        "nt_squads": SQUADS, "nt_competitions": COMPS, "nt_lineups": LINEUPS,
        "nt_knockout": KNOCKOUT,
    })


class PageIdsTest(unittest.TestCase):

    def setUp(self):
        self.ntd = _ntd()
        self.ids = nt_match_page.page_ids(self.ntd)

    def test_from_first_year_on_plus_an_undated_fixture(self):
        self.assertEqual(self.ids, {"nt-2", "nt-744", "nt-745", "nt-746",
                                    "nt-747", "nt-748"})

    def test_keys_never_look_like_a_league_id(self):
        for key in self.ids:
            self.assertRegex(key, r"^nt-\d+$")
        self.assertEqual(self.ntd.nt_matches["744"].page_key, "nt-744")

    def test_a_team_with_no_page_gets_no_match_pages(self):
        self.assertNotIn("nt-749", self.ids)


class HistoryTest(unittest.TestCase):

    def setUp(self):
        self.td = nt.team_data(_ntd(), "MW_W")
        self.m = {r.match.match_id: r.match for r in self.td.results}

    def test_form_is_strictly_before_and_oldest_first(self):
        ids = [o.match_id for o in nt_match_page.form_before(self.td, self.m["745"])]
        self.assertEqual(ids, ["1", "2", "744"])

    def test_meetings_never_look_forward(self):
        ids = [o.match_id for o in
               nt_match_page.meetings_before(self.td, self.m["744"])]
        self.assertEqual(ids, ["2", "1"])     # newest first, 747 is after

    def test_an_undated_fixture_has_everything_before_it(self):
        fixture = nt.parse_nt_matches(MATCHES)["748"]
        self.assertTrue(nt_match_page._before(self.m["747"], fixture))


class RenderTest(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        cls.ntd = _ntd()
        cls.ids = nt_match_page.page_ids(cls.ntd)
        cls.national = [nt.team_data(cls.ntd, p.team_code) for p in nt_page.PAGES]
        cls.tmp = tempfile.TemporaryDirectory()
        cls.n = nt_match_page.build_pages(
            cls.tmp.name, TEMPLATES, STATIC, cls.national, "now",
            player_pages={"CAF_MW_000503"}, page_ids=cls.ids)
        cls.dir = os.path.join(cls.tmp.name, "match")

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def page(self, key):
        with open(os.path.join(self.dir, f"{key}.html"), encoding="utf-8") as fh:
            return fh.read()

    def test_exactly_the_page_ids_are_written(self):
        self.assertEqual(self.n, len(self.ids))
        self.assertEqual({f[:-5] for f in os.listdir(self.dir)}, self.ids)

    def test_every_match_link_on_a_page_was_written(self):
        for key in self.ids:
            for target in re.findall(r'href="\.\./match/([^"]+)\.html"',
                                     self.page(key)):
                self.assertIn(target, self.ids, f"{key} links {target}")

    def test_the_scoreboard(self):
        html = self.page("nt-744")
        self.assertIn("<title>Malawi 4–3 Albania · Yongchuan International "
                      "Tournament</title>", html)
        self.assertIn('src="../flags/al.png"', html)
        # Ours links to a profile, the opponent's scorer is plain text.
        self.assertIn('href="../players/CAF_MW_000503.html">Tabitha Chawinga', html)
        self.assertIn("Fortesa Berisha", html)
        self.assertNotIn("players/.html", html)
        self.assertIn("Head coach", html)

    def test_the_home_side_reads_first(self):
        # China at home in Chongqing: China on the left, kick-off in the middle.
        html = self.page("nt-746")
        self.assertIn("<title>China v Malawi", html)
        self.assertIn('<span class="mp-time">13:35</span>', html)

    def test_the_table_filed_under_this_competition(self):
        self.assertIn("nt-table", self.page("nt-745"))
        self.assertNotIn("nt-table", self.page("nt-747"))   # a friendly

    def test_head_to_head_counts_only_the_record(self):
        html = self.page("nt-744")
        # One prior meeting counts (the 2025 draw); the unofficial one is
        # listed and said to be left out.
        self.assertRegex(html, r'mp-h2h-n">0</span><span class="mp-h2h-l">Malawi')
        self.assertRegex(html, r'mp-h2h-n">1</span><span class="mp-h2h-l">Drawn')
        self.assertIn("1 unofficial or abandoned match not counted", html)


class LinksIntoPagesTest(unittest.TestCase):
    """The day view and the team pages link a score only where a page exists."""

    def setUp(self):
        self.ntd = _ntd()
        self.ids = nt_match_page.page_ids(self.ntd)
        self.td = nt.team_data(self.ntd, "MW_W")
        self.fl = flags.Flags(STATIC, prefix="../")

    def test_team_results_link_from_first_year_only(self):
        html = nt_page.render_results(
            self.td, self.fl, year=2026,
            match_href=render.match_href_for("../", self.ids))
        self.assertIn('href="../match/nt-744.html"', html)
        old = nt_page.render_results(
            self.td, self.fl, year=2025,
            match_href=render.match_href_for("../", self.ids))
        self.assertNotIn("../match/", old)

    def test_a_day_line_is_one_link_to_the_match(self):
        team = self.ntd.nt_teams["MW_W"]
        m = self.ntd.nt_matches["745"]
        row = matches_page._nt_rows(team, [m], self.fl, "../",
                                    render.match_href_for("../", self.ids))[0]
        self.assertIn('class="dm-go" href="../match/nt-745.html"', row)
        self.assertIn('aria-label="Malawi 8–2 Thailand"', row)
        self.assertNotIn('href="../scorchers/"', row)
        # With no page, "Malawi" still goes to the team page.
        bare = matches_page._nt_rows(team, [m], self.fl, "../")[0]
        self.assertIn('href="../scorchers/"', bare)
        self.assertNotIn("dm-go", bare)


class CardFactsTest(unittest.TestCase):

    def test_a_result_reads_home_first(self):
        f = og_card.nt_facts(_ntd().nt_matches["745"])
        self.assertEqual((f["home"], f["middle"], f["away"]),
                         ("Malawi", "8–2", "Thailand"))   # neutral: Malawi first
        self.assertEqual(f["status"], "Full time")

    def test_a_fixture_shows_its_kickoff(self):
        f = og_card.nt_facts(_ntd().nt_matches["746"])
        self.assertEqual((f["home"], f["middle"], f["kind"]),
                         ("China", "13:35", "fixture"))


if __name__ == "__main__":
    unittest.main()
