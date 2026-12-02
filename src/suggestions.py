"""Homepage cards the site works out for itself, for an admin to approve (0077).

The carousel (0030, src/trending.py) made the front of the site editable, and
it still went stale: "Relive the Scorchers' run to the WAFCON Final" led from
August to December, because every card had to be thought of and written from
a blank form. The facts for a weekend preview or a round-up were all in the
build already — the fixtures, the table, the scorers — and the only missing
step was somebody turning them into a sentence every week.

This module turns them into sentences. It does NOT put anything on the site:
it returns suggestions, build.py writes them to /report/suggestions.json, and
an administrator approves one in a tap from #/trending
(publish_trending_suggestion). That is the ask as it was made — "suggestions
that can be easily approved" — and it keeps 0030's bargain that a human
decides what leads the homepage.

What is suggested, and when (the Malawi calendar; a weekend is Fri–Sun, the
same definition #/stats uses):

  * Weekend preview — Mon to Sun, one per league with two or more fixtures
    still to play that weekend. Lower leagues rarely enter fixtures ahead, so
    in practice this is the Super League and a few others.
  * Weekend round-up — Mon to Thu, about the weekend just gone. Results keep
    arriving into Tuesday, so its `why` says how many fixtures still have no
    result: approving early freezes the numbers, and the admin should know.
  * Golden Boot race — every day, national leagues only, and only while 80%
    of the league's goals have a scorer entered. Below that the leader is
    "whoever's goals got typed", which is not a sentence to publish.
  * Upsets — Mon to Thu: a winner four or more places below the side it beat,
    in the table as it stood BEFORE that match (never the table the result
    itself produced — match_page's "never look forward" rule).
  * Player of the Week — Mon to Thu, a shortlist from the weekend's goals and
    assists. Goals, because 36 matches have a team sheet; man of the match is
    noted where a sheet has one and ranks nobody.

Every suggestion carries a `live_until`, the moment it stops being true, so an
approved card takes itself off the homepage (dataset.TrendingCard.is_live_at)
and a `key` that changes when the thing it describes changes — the portal
reads it to show which suggestions are already on the site.

Pure: no I/O, no clock. `today` is passed in, so every window is testable.
"""

from datetime import date, timedelta

from src import dataset, scorers, standings
from src.matches_page import short_date_label

# The card's own limits (0030). A sentence that would overflow is dropped
# rather than cut mid-word; the headline always has a short fallback.
HEADLINE_MAX = 90
BODY_MAX = 400

# A suggestion's end of day, in the site's clock. Spelled out as an offset so
# Postgres stores the moment the reader in Lilongwe means.
CAT = "+02:00"

# Scorer coverage below which the Golden Boot is not offered (see the header).
BOOT_COVERAGE = 0.8
BOOT_MIN_GOALS = 10
BOOT_LEAGUES = 2
# An upset is a winner this many places below the side it beat.
UPSET_GAP = 4
# Both sides must have played this many before the match, or "11th" is the
# alphabet talking.
UPSET_MIN_PLAYED = 3
UPSETS_MAX = 3
PREVIEW_MIN_FIXTURES = 2
PREVIEWS_MAX = 3
POTW_MAX = 5

_LEVEL_RANK = {"national": 0, "regional": 1, "district": 2}
_DAY_NAMES = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday",
              "Saturday", "Sunday")
_COUNT_WORDS = {2: "Two", 3: "Three", 4: "Four", 5: "Five", 6: "Six"}


# ── Calendar ─────────────────────────────────────────────────────────────────

def _d(iso: str) -> date:
    return date.fromisoformat(iso)


def upcoming_weekend(today: str) -> "tuple[str, str]":
    """(Friday, Sunday) of the weekend being played or about to be.

    On a Saturday that is THIS weekend — Sunday's fixtures are still to come.
    """
    t = _d(today)
    wd = t.weekday()                      # Monday 0 … Sunday 6
    fri = t - timedelta(days=wd - 4) if wd >= 4 else t + timedelta(days=4 - wd)
    return fri.isoformat(), (fri + timedelta(days=2)).isoformat()


def last_weekend(today: str) -> "tuple[str, str] | None":
    """(Friday, Sunday) just gone, or None from Friday on.

    A round-up is about a finished weekend, and by Friday the next one is the
    story; offering Sunday's round-up on Saturday would be offering stale news.
    """
    t = _d(today)
    wd = t.weekday()
    if wd > 3:
        return None
    sun = t - timedelta(days=wd + 1)
    return (sun - timedelta(days=2)).isoformat(), sun.isoformat()


def end_of(iso: str) -> str:
    """The last second of a CAT calendar day, as a timestamptz literal."""
    return f"{iso}T23:59:59{CAT}"


def _thursday(today: str) -> str:
    t = _d(today)
    return (t + timedelta(days=3 - t.weekday())).isoformat()


# ── Wording ──────────────────────────────────────────────────────────────────

def ordinal(n: int) -> str:
    if 10 <= n % 100 <= 20:
        suffix = "th"
    else:
        suffix = {1: "st", 2: "nd", 3: "rd"}.get(n % 10, "th")
    return f"{n}{suffix}"


def possessive(name: str) -> str:
    """"Mighty Wanderers'", not "Mighty Wanderers's" — the portal's rule."""
    return f"{name}'" if name.endswith("s") else f"{name}'s"


def _plural(n: int, word: str, many: str = "") -> str:
    return f"{n} {word}" if n == 1 else f"{n} {many or word + 's'}"


def _and(items: "list[str]") -> str:
    if len(items) < 2:
        return "".join(items)
    return f"{', '.join(items[:-1])} and {items[-1]}"


def _headline(*options: str) -> str:
    """The first option that fits. The last is short enough always to fit."""
    for text in options:
        if len(text) <= HEADLINE_MAX:
            return text
    return options[-1][:HEADLINE_MAX]


def _body(*sentences: str) -> str:
    """Sentences in order, stopping before the one that would overflow."""
    out = ""
    for s in sentences:
        if not s:
            continue
        nxt = f"{out} {s}" if out else s
        if len(nxt) > BODY_MAX:
            break
        out = nxt
    return out


# ── Leagues ──────────────────────────────────────────────────────────────────

def importance(comp) -> tuple:
    """How near the top of Malawian football a competition sits.

    Level first (0039: `tier` is a rung inside ONE pyramid, so the Blantyre
    U16 league is tier 1 too), then senior before youth, then tier. The id
    only makes the order stable.
    """
    return (_LEVEL_RANK.get(comp.level, 3), comp.age_group != "senior",
            comp.tier if comp.tier is not None else 99, comp.competition_id)


def _comp(ds, league):
    return ds.competitions[league.competition_id]


def _table(league, before: "str | None" = None) -> "dict[str, standings.Standing]":
    """The table by team code, from matches strictly before `before`."""
    matches = [m for m in league.matches
               if before is None or (m.date and m.date < before)]
    rows = standings.compute_standings(
        matches, league.teams, points_win=league.points_win,
        points_draw=league.points_draw, adjustments=league.adjustments,
        groups=league.groups)
    return {s.code: s for s in rows}


def _name(league, code: str) -> str:
    team = league.teams.get(code)
    return team.name if team else code


def _in(m, window) -> bool:
    return bool(m.date) and window[0] <= m.date <= window[1]


def _match_link(m, match_pages) -> str:
    if match_pages is not None and m.match_id in match_pages:
        return f"/match/{m.match_id}.html"
    return f"/matches/{m.date}.html"


def _image(og, match_id) -> "tuple[str, str]":
    return (og or {}).get(match_id, ("", ""))


def _suggestion(kind, key, eyebrow, headline, body, link_url, link_label,
                live_until, why, image=("", ""), group=""):
    return {
        "kind": kind, "key": key, "group": group or key,
        "eyebrow": eyebrow, "headline": headline, "body": body,
        "link_url": link_url, "link_label": link_label,
        "image_url": image[0], "image_alt": image[1],
        "live_until": live_until, "why": why,
    }


# ── The suggestions ──────────────────────────────────────────────────────────

def previews(ds, leagues, today, match_pages=None, og=None) -> list:
    """One per league with fixtures left to play this weekend."""
    fri, sun = upcoming_weekend(today)
    window = (max(fri, today), sun)
    out = []
    ranked = sorted((lg for lg in leagues if lg.kind == "league"),
                    key=lambda lg: importance(_comp(ds, lg)))
    for league in ranked:
        fixtures = sorted(
            (m for m in league.matches
             if _in(m, window) and m.status == "scheduled" and not m.played),
            key=lambda m: (m.date, m.kickoff or "99:99"))
        if len(fixtures) < PREVIEW_MIN_FIXTURES:
            continue
        table = _table(league)
        has_table = any(s.played for s in table.values())

        def closeness(m):
            h, a = table.get(m.home_code), table.get(m.away_code)
            if not (h and a) or h.group != a.group:
                return (999, 999)
            return (h.position + a.position, abs(h.points - a.points))

        pick = (min(fixtures, key=lambda m: (closeness(m), m.date, m.kickoff))
                if has_table else fixtures[0])
        home, away = _name(league, pick.home_code), _name(league, pick.away_code)
        if has_table and closeness(pick)[0] < 999:
            teams = (f"{home} ({ordinal(table[pick.home_code].position)}) v "
                     f"{away} ({ordinal(table[pick.away_code].position)})")
        else:
            teams = f"{home} v {away}"
        when = short_date_label(pick.date)
        if pick.kickoff:
            when += f", {pick.kickoff}"
        if pick.stadium:
            when += f" at {pick.stadium}"
        rest = [m for m in fixtures if m is not pick]
        days = sorted({_d(m.date).weekday() for m in rest})
        n = len(fixtures)
        out.append(_suggestion(
            "preview", f"preview:{league.competition_id}:{fri}",
            "Weekend preview",
            _headline(f"{league.league_name}: {n} matches this weekend",
                      f"{n} matches this weekend"),
            _body(f"Pick of the weekend: {teams}, {when}.",
                  f"Plus {len(rest)} more on {_and([_DAY_NAMES[d] for d in days])}."
                  if rest else ""),
            f"/matches/{pick.date}.html", "All the matches",
            end_of(max(m.date for m in fixtures)),
            f"{_plural(n, 'fixture')} still to play {short_date_label(window[0])}"
            f"–{short_date_label(sun)}. The pick is the two sides highest in "
            "today's table." if has_table else
            f"{_plural(n, 'fixture')} still to play; no table yet, so the pick "
            "is simply the first kick-off.",
            _image(og, pick.match_id)))
        if len(out) == PREVIEWS_MAX:
            break
    return out


def recap(ds, leagues, today, og=None) -> list:
    """The weekend just gone, across every competition built."""
    window = last_weekend(today)
    if window is None:
        return []
    fri, sun = window
    rows = [(lg, m) for lg in leagues for m in lg.matches if _in(m, window)]
    results = [(lg, m) for lg, m in rows if m.played]
    if not results:
        return []
    pending = sum(1 for _lg, m in rows if not m.played and m.status == "scheduled")
    goals = sum(m.home_goals + m.away_goals for _lg, m in results)
    comps = {lg.competition_id for lg, _m in results}

    # The biggest win at the top level that played: a 12–0 in an U14 league
    # is a fact, and not the one to lead the homepage with.
    best = min(importance(_comp(ds, lg))[0] for lg, _m in results)
    top = [(lg, m) for lg, m in results
           if importance(_comp(ds, lg))[0] == best and m.home_goals != m.away_goals]
    # Margin, then goals, then the higher league: a 3–0 in the Super League
    # leads a 3–0 in the National Division.
    big = min(top, key=lambda lm: (-abs(lm[1].home_goals - lm[1].away_goals),
                                   -(lm[1].home_goals + lm[1].away_goals),
                                   importance(_comp(ds, lm[0])),
                                   lm[1].match_id),
              default=None)
    big_line = ""
    if big:
        lg, m = big
        big_line = (f"Biggest win: {_name(lg, m.home_code)} {m.home_goals}–"
                    f"{m.away_goals} {_name(lg, m.away_code)} in the "
                    f"{lg.league_name}.")

    leader_line = ""
    played_leagues = sorted({lg.competition_id: lg for lg, _m in results
                             if lg.kind == "league" and not lg.groups}.values(),
                            key=lambda lg: importance(_comp(ds, lg)))
    if played_leagues:
        lg = played_leagues[0]
        before = _table(lg, before=fri)
        after = sorted(_table(lg, before=(_d(sun) + timedelta(days=1)).isoformat())
                       .values(), key=lambda s: s.position)
        if len(after) >= 2:
            first, second = after[0], after[1]
            was = min(before.values(), key=lambda s: s.position)
            gap = first.points - second.points
            if was.code != first.code and was.played:
                leader_line = f"{first.name} go top of the {lg.league_name}."
            elif gap:
                leader_line = (f"{first.name} stay top of the {lg.league_name}, "
                               f"{_plural(gap, 'point')} clear.")
            else:
                leader_line = (f"{first.name} stay top of the {lg.league_name}, "
                               f"level on points with {second.name}.")

    n = len(results)
    matches = _plural(n, "match", "matches")
    sat = (_d(fri) + timedelta(days=1)).isoformat()
    return [_suggestion(
        "recap", f"recap:{fri}", "Weekend round-up",
        _headline(f"{_plural(goals, 'goal')} in {matches} across "
                  f"{len(comps)} competitions" if len(comps) > 1 else
                  f"{_plural(goals, 'goal')} in {matches} this weekend",
                  f"{_plural(goals, 'goal')} in {matches}"),
        _body(big_line, leader_line),
        f"/matches/{sat}.html", "All the results",
        end_of(_thursday(today)),
        f"Counts the {_plural(n, 'result')} entered so far for "
        f"{short_date_label(fri)}–{short_date_label(sun)}"
        + (f"; {_plural(pending, 'fixture')} from that weekend still "
           f"{'has' if pending == 1 else 'have'} no result, and approving now "
           "freezes these numbers." if pending else "."),
        _image(og, big[1].match_id) if big else ("", ""))]


def golden_boot(ds, leagues, today) -> list:
    """The scoring race in the national leagues whose scorers are entered."""
    out = []
    t = _d(today)
    monday = (t - timedelta(days=t.weekday())).isoformat()
    week_ago = (t - timedelta(days=7)).isoformat()
    ranked = sorted((lg for lg in leagues if lg.kind == "league"
                     and _comp(ds, lg).level == "national"),
                    key=lambda lg: importance(_comp(ds, lg)))
    for league in ranked:
        total = sum(m.home_goals + m.away_goals for m in league.matches if m.played)
        if total < BOOT_MIN_GOALS or len(league.goals) / total < BOOT_COVERAGE:
            continue
        tallies, _own, _more = scorers.top_scorers(league.goals)
        if not tallies:
            continue
        lead = tallies[0]
        tied = [s for s in tallies if s.goals == lead.goals]
        chasing = next((s for s in tallies if s.goals < lead.goals), None)
        recent_ids = {m.match_id for m in league.matches
                      if m.played and m.date and week_ago < m.date <= today}

        def who(s):
            return f"{s.player_name} ({_name(league, s.team_code)})"

        if len(tied) == 1:
            recent = sum(1 for g in league.goals
                         if g.match_id in recent_ids and not g.is_own_goal
                         and (g.player_id or g.player_name) ==
                         (lead.player_id or lead.player_name))
            headline = _headline(
                f"Golden Boot: {lead.player_name} leads the {league.league_name}",
                f"Golden Boot: {lead.player_name} leads the way")
            body = _body(
                f"{who(lead)} has {_plural(lead.goals, 'league goal')}"
                + (f", {lead.goals - chasing.goals} clear of {who(chasing)}."
                   if chasing else "."),
                f"{_COUNT_WORDS.get(recent, recent)} of them came in the last week."
                if recent > 1 else
                "One of them came in the last week." if recent == 1 else "")
        else:
            names = [who(s) for s in tied[:3]]
            if len(tied) > 3:
                names.append(_plural(len(tied) - 3, "other"))
            headline = _headline(
                f"Golden Boot: {len(tied)} level at the top of the "
                f"{league.league_name}",
                f"Golden Boot: {len(tied)} level at the top")
            body = _body(f"{_and(names)} have {lead.goals} league goals each.")
        out.append(_suggestion(
            "boot", f"boot:{league.competition_id}:{monday}", "Top scorers",
            headline, body, f"/{league.slug}/goalscorers.html", "Top scorers",
            end_of((t + timedelta(days=6)).isoformat()),
            f"{len(league.goals)} of {total} goals in this league have a scorer "
            f"entered ({round(100 * len(league.goals) / total)}%). Offered only "
            f"above {round(100 * BOOT_COVERAGE)}%."))
        if len(out) == BOOT_LEAGUES:
            break
    return out


def upsets(ds, leagues, today, match_pages=None, og=None) -> list:
    """Winners well below the side they beat, in the table going in."""
    window = last_weekend(today)
    if window is None:
        return []
    found = []
    for league in leagues:
        if league.kind != "league":
            continue
        tables = {}
        for m in league.matches:
            if not (_in(m, window) and m.played) or m.home_goals == m.away_goals:
                continue
            if m.date not in tables:
                tables[m.date] = _table(league, before=m.date)
            table = tables[m.date]
            home_won = m.home_goals > m.away_goals
            w_code, l_code = ((m.home_code, m.away_code) if home_won
                              else (m.away_code, m.home_code))
            w, lo = table.get(w_code), table.get(l_code)
            if not (w and lo) or w.group != lo.group:
                continue
            if min(w.played, lo.played) < UPSET_MIN_PLAYED:
                continue
            gap = w.position - lo.position
            if gap < UPSET_GAP:
                continue
            found.append((gap, league, m, w, lo, home_won))
    found.sort(key=lambda f: (-f[0], importance(_comp(ds, f[1])), f[2].match_id))
    out = []
    for gap, league, m, w, lo, home_won in found[:UPSETS_MAX]:
        wg, lg_ = ((m.home_goals, m.away_goals) if home_won
                   else (m.away_goals, m.home_goals))
        out.append(_suggestion(
            "upset", f"upset:{m.match_id}", "Upset",
            _headline(f"{w.name} stun {lo.name}", f"{w.name} cause an upset"),
            _body(f"{w.name}, {ordinal(w.position)} in the {league.league_name}, "
                  f"beat {ordinal(lo.position)}-placed {lo.name} {wg}–{lg_}"
                  f"{' away from home' if not home_won else ''}."),
            _match_link(m, match_pages), "Match report",
            end_of(_thursday(today)),
            f"Going in, {w.name} were {ordinal(w.position)} and {lo.name} "
            f"{ordinal(lo.position)}: {gap} places apart.",
            _image(og, m.match_id)))
    return out


def player_of_the_week(ds, leagues, today, player_pages=None, og=None) -> list:
    """A shortlist: approving one approves that one, for that weekend."""
    window = last_weekend(today)
    if window is None:
        return []
    fri = window[0]
    motm = {(r.match_id, r.player_id) for r in ds.lineups if r.motm and r.player_id}

    def has_page(pid):
        return (pid and pid != dataset.UNKNOWN_PLAYER_ID
                and (player_pages is None or pid in player_pages))

    # player_id -> {name, league, goals: {match_id: [count, match, team_code]}}
    people = {}
    assists = {}
    for league in leagues:
        matches = {m.match_id: m for m in league.matches
                   if _in(m, window) and m.played}
        for g in league.goals:
            m = matches.get(g.match_id)
            if m is None:
                continue
            if has_page(g.assist_player_id):
                assists[g.assist_player_id] = assists.get(g.assist_player_id, 0) + 1
            if g.is_own_goal or not has_page(g.player_id):
                continue
            p = people.setdefault(g.player_id, {
                "name": g.player_name, "league": league, "goals": {}})
            p["goals"].setdefault(m.match_id, [0, m, g.team_code])[0] += 1
    # An assist counts only for somebody who also scored: assists alone are
    # not a case this shortlist can make in one sentence.
    for pid, p in people.items():
        p["assists"] = assists.get(pid, 0)

    def total(p):
        return sum(n for n, _m, _t in p["goals"].values())

    ranked = sorted(
        (pid for pid, p in people.items() if total(p) >= 2),
        key=lambda pid: (-(total(people[pid]) >= 3), -total(people[pid]),
                         importance(_comp(ds, people[pid]["league"])),
                         -people[pid]["assists"], people[pid]["name"].lower()))
    out = []
    for i, pid in enumerate(ranked[:POTW_MAX], start=1):
        p = people[pid]
        league = p["league"]
        g = total(p)
        n, m, code = max(p["goals"].values(), key=lambda x: x[0])
        team = _name(league, code)
        if len(p["goals"]) == 1:
            ours = m.home_goals if code == m.home_code else m.away_goals
            theirs = m.away_goals if code == m.home_code else m.home_goals
            opp = _name(league, m.away_code if code == m.home_code else m.home_code)
            result = (f"{ours}–{theirs} win over" if ours > theirs else
                      f"{ours}–{theirs} draw with" if ours == theirs else
                      f"{ours}–{theirs} defeat to")
            what = "A hat-trick" if g == 3 else f"{_COUNT_WORDS.get(g, g)} goals"
            first = (f"{what} in {possessive(team)} {result} {opp} in the "
                     f"{league.league_name}.")
        else:
            first = (f"{g} goals in {len(p['goals'])} matches for {team} in the "
                     f"{league.league_name}.")
        starred = any((mid, pid) in motm for mid in p["goals"])
        out.append(_suggestion(
            "potw", f"potw:{fri}:{pid}", "Player of the week",
            _headline(f"Player of the week: {p['name']}", p["name"]),
            _body(first,
                  f"Plus {_plural(p['assists'], 'assist')}." if p["assists"] else "",
                  "Named man of the match." if starred else ""),
            f"/players/{pid}.html", "Player profile",
            end_of(_thursday(today)),
            f"Shortlist {i} of {min(len(ranked), POTW_MAX)}: {_plural(g, 'goal')}, "
            f"{_plural(p['assists'], 'assist')}"
            + (", ★ man of the match on the team sheet." if starred else "."),
            _image(og, m.match_id), group=f"potw:{fri}"))
    return out


def suggestions(ds, leagues, today, match_pages=None, player_pages=None,
                og=None) -> list:
    """Every suggestion for `today`, in the order the portal lists them.

    `leagues` is build.py's list of current adapt.LeagueData; `og` maps a
    match_id to its link-preview card (url, alt), og_card.build_cards' answer.
    Each part is independent: one with nothing to say returns [], never None.
    """
    return (recap(ds, leagues, today, og)
            + previews(ds, leagues, today, match_pages, og)
            + golden_boot(ds, leagues, today)
            + upsets(ds, leagues, today, match_pages, og)
            + player_of_the_week(ds, leagues, today, player_pages, og))
