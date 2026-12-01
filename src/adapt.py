"""Adapt the new normalized schema to the shapes the site renderer consumes.

The renderer (src/render.py), standings and scorers modules were written for
the old per-league sheets: teams keyed by a short code, flat match rows, goals
with resolved player names. This module produces exactly those shapes from a
parsed Dataset, one league (competition+season) at a time, so the pages stay
pixel-identical while the data source changes underneath.

Conventions preserved deliberately:
  * The team "code" is `teams.legacy_code` (SL_BE, CRFA_AR, ...). Club page
    URLs (/{slug}/clubs/SL_BE.html) and logo lookups are keyed by it, and
    those URLs are live — do not switch them to team_id.
  * `source_type=placeholder` matches (and their goals) are dropped here, so
    nothing downstream can ever render them.
  * Scorer names resolve via player_id -> players. A CAF_MW_UNKNOWN goal
    falls back to its `reported_player_name` and renders with a blank
    player_id — shown and ranked under the name a reporter typed, but with
    no player page to link to. Only a goal with neither is dropped from
    display/rankings (own-goal totals still count it via
    LeagueData.own_goal_total).
"""

import re
from dataclasses import dataclass, field

from . import dataset, lineups, standings

# competition_id -> live URL slug. These URLs are public and must not change.
# A competition not listed here gets the same derivation the originals used:
# the id minus its country prefix, lowercased (MW_WP -> wp).
COMPETITION_SLUGS = {
    "MW_SL": "sl",
    "MW_NDL": "ndl",
    "MW_SRFA": "srfa",
    "MW_CRFA": "crfa",
    "MW_NRFA": "nrfa",
    "MW_SRFA2": "srfa2",
    "MW_CRFA2": "crfa2",
    "MW_WP": "wp",
    "MW_KU19": "ku19",
    "MW_U16": "u16",
    "MW_BDU16": "bdu16",
    # Derivation would give the same slug, but this dict doubles as the
    # landing-page order (build._LANDING_ORDER), so listing it pins the row's
    # place in the men's cup group as well as the URL.
    # The Presidential FA Cup (0076) is the national knockout — every level
    # of the pyramid in one draw — so it heads that group.
    "MW_PFAC": "pfac",
    "MW_TOP8": "top8",
}


# Presentation of matches.stage. A md_<n> league stage is not listed here:
# stage-label lookups fall back to the classic "MATCHDAY <n>" header derived
# from MatchView.matchday, so league pages render byte-identically.
STAGE_LABELS = {
    "r64": "Round of 64",
    "r32": "Round of 32",
    "r16": "Round of 16",
    "qf": "Quarter-finals",
    "sf": "Semi-finals",
    "3p": "Third-place play-off",
    "final": "Final",
    # Before the bracket (dataset.PRELIM_STAGES): the Presidential FA Cup's
    # regional rounds, which FAM never numbers.
    "po": "Regional play-offs",
}

# Sort rank, earliest round first. The third-place play-off sits between the
# semis and the final because that is when it is played.
STAGE_ORDER = {"r64": 0, "r32": 1, "r16": 2, "qf": 3, "sf": 4, "3p": 5, "final": 6}

# A cup's rounds in order, play-offs included. Separate from STAGE_ORDER
# because nt_page builds the national-team bracket tree from that one, and a
# play-off stage in it would draw an empty column before the round of 64.
CUP_STAGE_ORDER = {"po": -1, **STAGE_ORDER}

# Short labels for the results pager chips ("SF", not a bare round number).
STAGE_CHIPS = {"r64": "R64", "r32": "R32", "r16": "R16", "qf": "QF",
               "sf": "SF", "3p": "3P", "final": "F", "po": "Play-offs"}

# Kickoffs are entered in Malawi's clock and shown with the zone named.
KICKOFF_TZ = dataset.KICKOFF_TZ


def competition_slug(competition_id: str, country: str = "mw") -> str:
    if competition_id in COMPETITION_SLUGS:
        return COMPETITION_SLUGS[competition_id]
    prefix = f"{country.upper()}_"
    slug = competition_id[len(prefix):] if competition_id.startswith(prefix) else competition_id
    return slug.lower().replace("_", "-")


def short_season_label(label: str) -> str:
    """'2026/27' -> '26/27' (the form the site has always displayed)."""
    a, sep, b = label.partition("/")
    if sep and len(a) == 4 and a.isdigit():
        return f"{a[2:]}/{b}"
    return label


def clock(raw: str) -> str:
    """"14:30" from the sheet's "14:30" or Sheets' "14:30:00"; "" when blank.

    Both export forms are in the matches tab — for years nothing rendered the
    kickoff column, so nothing normalised it either. A value that is neither
    (a stray note, "TBD") normalises to "", which reads as "kickoff not known
    yet" everywhere: an unannounced kickoff must never hold up a build.
    """
    raw = (raw or "").strip()
    if not raw or raw.lower() in ("tbd", "tba"):
        return ""
    h, sep, rest = raw.partition(":")
    m = rest.partition(":")[0]
    if not (sep and h.isdigit() and len(m) == 2 and m.isdigit()):
        return ""
    return f"{int(h):02d}:{m}" if 0 <= int(h) <= 23 and int(m) <= 59 else ""


@dataclass(frozen=True)
class TeamView:
    """Old-schema team shape: code + display name (+ club linkage for logos)."""
    code: str            # legacy_code — the public URL / logo key
    name: str
    location: str = ""
    team_id: str = ""
    club_id: str = ""


@dataclass
class MatchView:
    """Old-schema match shape, plus the new-schema fields the renderer shows.

    `.played` means "carries a real score into tables/results": played or
    awarded. postponed/cancelled/abandoned render as fixtures with a status
    badge, never with a score.
    """
    row: int
    matchday: int
    date: str
    home_code: str
    away_code: str
    home_goals: "int | None"
    away_goals: "int | None"
    kickoff: str = ""    # "HH:MM" in Malawi time, "" when not announced
    stadium: str = ""
    match_id: "str | None" = None
    status: str = "played"
    confidence: str = "confirmed"
    awarded_note: str = ""
    stage: str = ""
    extra_time: bool = False
    home_pens: "int | None" = None
    away_pens: "int | None" = None
    # `lineups.Officials`, or None when nobody entered any — which is almost
    # every match. Carried on the match rather than beside the team sheets
    # because a match can name a referee with no sheet entered at all, and the
    # renderers that draw a result row already have this object in hand.
    officials: object = None

    @property
    def played(self) -> bool:
        return (self.status in ("played", "awarded")
                and self.home_goals is not None and self.away_goals is not None)

    @property
    def kickoff_label(self) -> str:
        """"14:30 CAT", or "" when the sheet has no kickoff for this match.

        The zone is spelled out because the site is read from outside Malawi
        too, and it matches how the national-team pages label a kickoff.
        """
        return f"{self.kickoff} {KICKOFF_TZ}" if self.kickoff else ""

    @property
    def status_badge(self) -> str:
        """Short label shown instead of a score, or "" for normal rows."""
        return {"postponed": "PPD", "cancelled": "CANC", "abandoned": "ABD"}.get(
            self.status, "")

    @property
    def unconfirmed(self) -> bool:
        return self.confidence == "unconfirmed"

    @property
    def score_note(self) -> str:
        """"(4–3 pens)", "(AET)" or "(4–3 pens, AET)" beside a knockout score.

        Always "" on league matches (the validator keeps pens/extra_time off
        them), so league pages are untouched by rendering it unconditionally.
        """
        parts = []
        if self.home_pens is not None and self.away_pens is not None:
            parts.append(f"{self.home_pens}–{self.away_pens} pens")
        if self.extra_time:
            parts.append("AET")
        return f"({', '.join(parts)})" if parts else ""

    @property
    def winner_code(self) -> "str | None":
        """Who advances from a knockout tie: goals, else pens, else None.

        Penalties break only a level score — they never touch standings
        (standings.py reads goals alone).
        """
        if not self.played:
            return None
        if self.home_goals != self.away_goals:
            return self.home_code if self.home_goals > self.away_goals else self.away_code
        if (self.home_pens is not None and self.away_pens is not None
                and self.home_pens != self.away_pens):
            return self.home_code if self.home_pens > self.away_pens else self.away_code
        return None


@dataclass(frozen=True)
class GoalView:
    """Old-schema goal shape with the player name already resolved."""
    match_id: str
    team_code: str       # the team this goal counted FOR (own goals: beneficiary)
    player_name: str
    minute: str          # display string, "" when unknown
    goal_type: str = ""  # "" normal, "penalty", or "own goal"
    player_id: str = ""  # for scorer-table links to /players/{player_id}.html
    assist_name: str = ""      # "" when nobody was credited
    assist_player_id: str = ""

    @property
    def is_own_goal(self) -> bool:
        return self.goal_type == "own goal"

    @property
    def is_penalty(self) -> bool:
        return self.goal_type == "penalty"

    @property
    def minute_sort(self) -> "tuple[int, int]":
        base, _, added = self.minute.partition("+")
        try:
            b = int(base.strip())
        except ValueError:
            return (10**6, 0)
        try:
            a = int(added.strip()) if added.strip() else 0
        except ValueError:
            a = 0
        return (b, a)

    @property
    def annotation(self) -> str:
        label = f"{self.player_name} {self.minute}'" if self.minute else self.player_name
        if self.is_penalty:
            label += " (P)"
        elif self.is_own_goal:
            label += " (OG)"
        # THE ASSISTER IS NOT NAMED ON THIS LINE. It used to be, in brackets
        # after the scorer, and that put two people in what a reader scans as
        # one fact — "Samson Phiri 31' (Rahim Mtondera)" reads for a moment
        # like a substitution or a disputed goal. The credit now shows where
        # the person actually is: a red A beside their name on the team sheet
        # (see lineups.with_goals). Where there is no team sheet it shows
        # nowhere at all, and their profile still counts it — an assist is a
        # fact about the player, and the scorer line is about the goal.
        return label


@dataclass
class LeagueData:
    """Everything one league page-set needs, in renderer-ready shape."""
    competition_id: str
    season_id: str
    slug: str
    league_name: str      # sponsor_name if set, else competitions.name
    season: str           # short label, e.g. "26/27"
    teams: "dict[str, TeamView]"
    matches: "list[MatchView]"
    goals: "list[GoalView]"
    points_win: int
    points_draw: int
    adjustments: "dict[str, int]"           # code -> points_adjustment (non-zero only)
    adjustment_reasons: "dict[str, str]"    # code -> reason (for footnotes)
    withdrawn: "dict[str, str]"             # code -> withdrawn|expelled
    own_goal_total: int                     # includes unknown-player own goals
    # code -> entries."group": the cluster a team plays its table in, present
    # only for the teams that have one. Empty for every competition that is a
    # single table, which is all of them but the NRFA Division Two League.
    groups: "dict[str, str]" = field(default_factory=dict)
    promotion_places: int = 0
    relegation_places: int = 0
    kind: str = "league"                    # competitions.type: league | cup
    # Cup only: derived matchday -> stage code, for round headers/pager chips.
    stage_of_matchday: "dict[int, str]" = field(default_factory=dict)
    # match_id -> (home sheet, away sheet), either side None when nobody has
    # entered one. Oriented here rather than in the renderer because this is
    # the module that knows team_id, and the renderer only knows legacy codes.
    lineups: "dict[str, tuple]" = field(default_factory=dict)


def _goal_display_minute(g: "dataset.Goal") -> str:
    if not g.minute:
        return ""
    return f"{g.minute}+{g.stoppage}" if g.stoppage else g.minute


# new-schema goal_type -> the old display vocabulary the renderer expects.
_GOAL_TYPE_DISPLAY = {"own_goal": "own goal", "penalty": "penalty"}


def _officials_view(ds, m):
    """The match's officials, with an identified name read from the registry.

    Same rule, and the same reason, as `lineups.with_canonical_names` applies
    to a team sheet: the column holds the name AS REPORTED ("H. Nkhoma") and
    the id holds who that turned out to be, so one rename in /report has to
    move every page that names them. A blank or unresolvable id keeps the
    reported name, which is the normal state and reads as plain text.
    """
    def named(name, official_id):
        return ds.official_name(official_id) or name

    return lineups.Officials(
        referee=named(m.referee, m.referee_id),
        assistant_referee_1=named(m.assistant_referee_1, m.assistant_referee_1_id),
        assistant_referee_2=named(m.assistant_referee_2, m.assistant_referee_2_id),
        fourth_official=named(m.fourth_official, m.fourth_official_id),
        home_coach=named(m.home_coach, m.home_coach_id),
        away_coach=named(m.away_coach, m.away_coach_id),
        referee_id=m.referee_id,
        assistant_referee_1_id=m.assistant_referee_1_id,
        assistant_referee_2_id=m.assistant_referee_2_id,
        fourth_official_id=m.fourth_official_id,
        home_coach_id=m.home_coach_id,
        away_coach_id=m.away_coach_id,
    )


def league_data(ds: "dataset.Dataset", competition_id: str, season_id: str) -> LeagueData:
    """Build one league's renderer-ready view from the Dataset.

    Teams come from entries (a team with 0 matches still appears; withdrawn
    and expelled entries stay in the table, marked). Placeholder matches and
    their goals are excluded from everything.
    """
    comp = ds.competitions[competition_id]
    season = ds.seasons[season_id]
    cs = ds.competition_seasons.get((competition_id, season_id))
    if cs is None:
        raise dataset.DataError(
            f"no competition_seasons row for {competition_id}+{season_id}"
        )

    entries = [e for e in ds.entries.values()
               if e.competition_id == competition_id and e.season_id == season_id]

    # team_id -> legacy code, and the renderer's teams dict keyed by code.
    code_of: "dict[str, str]" = {}
    teams: "dict[str, TeamView]" = {}
    adjustments: "dict[str, int]" = {}
    adjustment_reasons: "dict[str, str]" = {}
    withdrawn: "dict[str, str]" = {}
    groups: "dict[str, str]" = {}
    for e in entries:
        team = ds.teams[e.team_id]
        club = ds.clubs[team.club_id]
        code = team.legacy_code or team.team_id
        code_of[e.team_id] = code
        teams[code] = TeamView(
            code=code, name=team.display_name, location=club.city,
            team_id=team.team_id, club_id=team.club_id,
        )
        if e.points_adjustment:
            adjustments[code] = e.points_adjustment
            if e.adjustment_reason:
                adjustment_reasons[code] = e.adjustment_reason
        if e.status in ("withdrawn", "expelled"):
            withdrawn[code] = e.status
        if e.group.strip():
            groups[code] = e.group.strip()

    kept: "list[tuple[int, dataset.Match]]" = []
    for i, m in enumerate(ds.matches.values(), start=2):
        if m.competition_id != competition_id or m.season_id != season_id:
            continue
        if m.is_placeholder:
            continue  # known-fake seed rows render nowhere
        kept.append((i, m))

    # Cups order their rounds by stage, not by a hand-maintained matchday
    # column: dense-rank the stages actually present so adding a later round
    # (quarter-finals, the final) is purely a sheet edit. The sheet's matchday
    # column is ignored for cups; leagues keep it exactly as before.
    is_cup = comp.type == "cup"
    cup_md: "dict[str, int]" = {}
    if is_cup:
        present = sorted({m.stage for _i, m in kept},
                         key=lambda s: CUP_STAGE_ORDER.get(s, len(STAGE_ORDER)))
        cup_md = {s: n for n, s in enumerate(present, start=1)}

    matches: "list[MatchView]" = []
    kept_match_ids = set()
    for i, m in kept:
        venue = ds.venues.get(m.venue_id)
        matches.append(MatchView(
            row=i,
            matchday=cup_md[m.stage] if is_cup
                     else (m.matchday if m.matchday is not None else 0),
            date=m.date,
            home_code=code_of.get(m.home_team_id, m.home_team_id),
            away_code=code_of.get(m.away_team_id, m.away_team_id),
            home_goals=m.home_goals if m.counts_for_table else None,
            away_goals=m.away_goals if m.counts_for_table else None,
            kickoff=clock(m.kickoff),
            stadium=venue.name if venue else "",
            match_id=m.match_id,
            status=m.status,
            confidence=m.confidence,
            awarded_note=m.awarded_note,
            stage=m.stage,
            extra_time=m.extra_time,
            home_pens=m.home_pens,
            away_pens=m.away_pens,
            officials=_officials_view(ds, m) if m.has_officials else None,
        ))
        kept_match_ids.add(m.match_id)

    goals: "list[GoalView]" = []
    own_goal_total = 0
    for g in ds.goals.values():
        if g.match_id not in kept_match_ids:
            continue
        if g.is_own_goal:
            own_goal_total += 1
        # An unresolved scorer is one the reporter named but EveryLeague has no
        # canonical player row for. It used to be dropped outright, which meant
        # a name typed into /report was stored and then never appeared
        # anywhere — the feature looked broken to the only person who could
        # tell. It now renders under its reported name, with a BLANK player_id:
        # scorers.py keys those by name and render.py links only ids, so the
        # line shows and ranks without inventing a player page for a name.
        #
        # A goal with neither an id nor a reported name still has nothing to
        # show and is still skipped — the old sheets' blank-scorer rows.
        unresolved = g.player_id == dataset.UNKNOWN_PLAYER_ID
        if unresolved and not g.reported_player_name:
            continue
        goals.append(GoalView(
            match_id=g.match_id,
            team_code=code_of.get(g.team_id, g.team_id),
            player_name=(g.reported_player_name if unresolved
                         else ds.player_display_name(g.player_id)),
            minute=_goal_display_minute(g),
            goal_type=_GOAL_TYPE_DISPLAY.get(g.goal_type, ""),
            player_id="" if unresolved else g.player_id,
            # An assist is only ever a canonical id — there is no "reported
            # assist name" column to fall back on, so an unresolved one is
            # simply not shown.
            assist_name=(ds.player_display_name(g.assist_player_id)
                         if g.assist_player_id in ds.players else ""),
            assist_player_id=(g.assist_player_id
                              if g.assist_player_id in ds.players else ""),
        ))

    # Team sheets, folded per side and oriented to the match's home/away.
    # `lineups.fold` is the same function the national-team page uses.
    by_side: "dict[tuple[str, str], list]" = {}
    for r in ds.lineups:
        if r.match_id in kept_match_ids:
            by_side.setdefault((r.match_id, r.team_id), []).append(r)
    sheets: "dict[str, tuple]" = {}

    # Who scored, per side, so a team sheet can put a ball beside the name.
    # Keyed by player_id where there is one and by the displayed name where
    # there is not — the same fallback `fold` uses to pair a substitution, and
    # the same one `with_goals` reads.
    #
    # An own goal is filed here against the SCORER'S OWN SIDE, not the side it
    # counted for. `goals.team_id` is the beneficiary (0001), so this flips it
    # back: the ball belongs on the sheet the player is actually named on.
    scored: "dict[tuple[str, str], dict]" = {}
    team_of = {code: team_id for team_id, code in code_of.items()}

    def _add(match_id, team_id, keys, index):
        """Add one to slot `index` of (goals, own_goals, assists)."""
        tally = scored.setdefault((match_id, team_id), {})
        # Filed under BOTH the id and the name, because either side of the
        # join can be the unidentified one: a reporter routinely names the
        # scorer properly and pastes the team sheet raw.
        for key in keys:
            if not key:
                continue
            counts = list(tally.get(key, (0, 0, 0)))
            counts[index] += 1
            tally[key] = tuple(counts)

    for g in goals:
        m = ds.matches.get(g.match_id)
        if m is None:
            continue
        team_id = team_of.get(g.team_code, g.team_code)
        scorer_side = team_id
        if g.is_own_goal:
            scorer_side = (m.away_team_id if team_id == m.home_team_id
                           else m.home_team_id)
        _add(g.match_id, scorer_side, {g.player_id, g.player_name},
             1 if g.is_own_goal else 0)
        # The assister is on the side the goal COUNTED for, which is why this
        # uses team_id and not scorer_side. An own goal never carries one
        # (DATA_MODEL.md), so the two cases cannot collide.
        if g.assist_player_id or g.assist_name:
            _add(g.match_id, team_id, {g.assist_player_id, g.assist_name}, 2)

    def _sheet(match_id, team_id):
        # Identified rows render the registry's name, not the one that was
        # typed — see lineups.with_canonical_names. It is the same rule this
        # module already applies to a goal, and it is what lets a name entered
        # off a graphic as "A. Josephy" become "Andrew Josephy" everywhere the
        # day someone learns the first name.
        #
        # with_goals comes second, and has to: it matches by name where there
        # is no id, and both sides of that comparison must already be spelled
        # the registry's way.
        tally = scored.get((match_id, team_id), {})

        def goals_of(player_id, player_name):
            return tally.get(player_id) or tally.get(player_name) or (0, 0, 0)

        return lineups.fold(lineups.with_goals(
            lineups.with_canonical_names(
                by_side.get((match_id, team_id), []), ds.registry_name),
            goals_of))

    for _i, m in kept:
        home = _sheet(m.match_id, m.home_team_id)
        away = _sheet(m.match_id, m.away_team_id)
        if home or away:
            sheets[m.match_id] = (home, away)

    return LeagueData(
        competition_id=competition_id,
        season_id=season_id,
        slug=competition_slug(competition_id, comp.country),
        league_name=ds.league_display_name(competition_id, season_id),
        season=short_season_label(season.label),
        teams=teams,
        matches=matches,
        goals=goals,
        points_win=cs.points_win,
        points_draw=cs.points_draw,
        adjustments=adjustments,
        adjustment_reasons=adjustment_reasons,
        withdrawn=withdrawn,
        own_goal_total=own_goal_total,
        groups=groups,
        promotion_places=cs.promotion_places or 0,
        relegation_places=cs.relegation_places or 0,
        kind="cup" if is_cup else "league",
        stage_of_matchday={n: s for s, n in cup_md.items()},
        lineups=sheets,
    )


@dataclass
class TieView:
    """One knockout tie: a single match, or a two-legged pair in leg order.

    Two matches form a tie when they share a stage and pair the same two
    teams with home and away swapped — that mirror is what distinguishes a
    second leg from a replay, so no `leg` column is needed in the sheet.
    The tie's winner is decided by aggregate, then away goals (the rule this
    pyramid's ties observably play to), then the deciding leg's shootout.
    """
    legs: "list[MatchView]"

    @property
    def two_legged(self) -> bool:
        return len(self.legs) > 1

    # Sides are presented in first-leg order throughout.
    @property
    def home_code(self) -> str:
        return self.legs[0].home_code

    @property
    def away_code(self) -> str:
        return self.legs[0].away_code

    @property
    def all_played(self) -> bool:
        return all(m.played for m in self.legs)

    @property
    def any_played(self) -> bool:
        return any(m.played for m in self.legs)

    def _totals(self, code: str) -> "tuple[int, int]":
        """(aggregate goals, away goals) for one side over the played legs."""
        agg = away = 0
        for m in self.legs:
            if not m.played:
                continue
            if m.home_code == code:
                agg += m.home_goals
            else:
                agg += m.away_goals
                away += m.away_goals
        return agg, away

    @property
    def agg_home(self) -> "int | None":
        return self._totals(self.home_code)[0] if self.any_played else None

    @property
    def agg_away(self) -> "int | None":
        return self._totals(self.away_code)[0] if self.any_played else None

    @property
    def winner_code(self) -> "str | None":
        if not self.all_played:
            return None
        if not self.two_legged:
            return self.legs[0].winner_code
        (h_agg, h_away) = self._totals(self.home_code)
        (a_agg, a_away) = self._totals(self.away_code)
        if h_agg != a_agg:
            return self.home_code if h_agg > a_agg else self.away_code
        if h_away != a_away:
            return self.home_code if h_away > a_away else self.away_code
        # Level on aggregate and away goals: the deciding leg's shootout.
        last = self.legs[-1]
        if (last.home_pens is not None and last.away_pens is not None
                and last.home_pens != last.away_pens):
            return (last.home_code if last.home_pens > last.away_pens
                    else last.away_code)
        return None

    @property
    def decided_by_away_goals(self) -> bool:
        """True when only the away-goals rule separates the sides."""
        if not (self.two_legged and self.all_played):
            return False
        (h_agg, h_away) = self._totals(self.home_code)
        (a_agg, a_away) = self._totals(self.away_code)
        return h_agg == a_agg and h_away != a_away

    @property
    def unconfirmed(self) -> bool:
        return any(m.unconfirmed and m.played for m in self.legs)


def _pair_legs(stage_matches: "list[MatchView]") -> "list[TieView]":
    """Fold a round's matches into ties, pairing mirrored home/away legs."""
    ties: "list[TieView]" = []
    open_tie: "dict[frozenset, TieView]" = {}
    for m in sorted(stage_matches, key=lambda m: (m.date, m.row)):
        key = frozenset((m.home_code, m.away_code))
        first = open_tie.get(key)
        # Only a reversed fixture is a second leg; a repeat with the same
        # home team is something else (a replay) and stays its own tie.
        if first is not None and m.home_code == first.away_code:
            first.legs.append(m)
            del open_tie[key]
            continue
        tie = TieView([m])
        ties.append(tie)
        open_tie[key] = tie
    return ties


def cup_rounds(matches: "list[MatchView]") -> "list[tuple[str, list[TieView]]]":
    """Group a cup's matches into bracket rounds of ties, earliest round first.

    When the highest round present is not the final, an empty ("final", [])
    round is appended: the bracket renders it as a placeholder tie fed by the
    winners of the last round present. Unknown participants are a rendering
    concern — never fake team rows — and "final comes last" is read off
    STAGE_ORDER, not hardcoded per competition.

    Play-off rounds (dataset.PRELIM_STAGES) are not bracket rounds and are
    left out: the Presidential FA Cup's run to dozens of ties a region, in
    no order FAM publishes, and would be one column longer than the rest of
    the page. They are the Matches tab's, filed by region. A cup that has so
    far played only play-offs therefore has no rounds at all.
    """
    by_stage: "dict[str, list[MatchView]]" = {}
    for m in matches:
        if m.stage in dataset.PRELIM_STAGES:
            continue
        by_stage.setdefault(m.stage, []).append(m)
    stages = sorted(by_stage, key=lambda s: STAGE_ORDER.get(s, len(STAGE_ORDER)))
    rounds = [(s, _pair_legs(by_stage[s])) for s in stages]
    if stages and stages[-1] != "final":
        rounds.append(("final", []))
    return rounds


def current_competition_seasons(ds: "dataset.Dataset") -> "list[dataset.CompetitionSeason]":
    """The competition_seasons row to build for each competition.

    Prefers the active season's row; a competition with no row for the active
    season (e.g. Women's Premiership while 25/26 is its latest) falls back to
    its most recent season by start_date. Season choice always comes from the
    seasons tab, never the system clock.
    """
    active = ds.active_season()
    by_comp: "dict[str, list[dataset.CompetitionSeason]]" = {}
    for cs in ds.competition_seasons.values():
        by_comp.setdefault(cs.competition_id, []).append(cs)
    out = []
    for comp_id in ds.competitions:
        rows = by_comp.get(comp_id, [])
        if not rows:
            continue
        exact = [cs for cs in rows if cs.season_id == active.season_id]
        if exact:
            out.append(exact[0])
        else:
            out.append(max(rows, key=lambda cs: ds.seasons[cs.season_id].start_date))
    return out


def archive_competition_seasons(ds: "dataset.Dataset") -> "list[dataset.CompetitionSeason]":
    """Every past season of a league that gets an archive page, newest first.

    THE SINGLE SOURCE, by match_page_ids' rule: the archive pages, the season
    picker on every table, and the /matches/ day view (which leaves these
    seasons out) all ask this function, so a season cannot have a picker link
    and no page, or a page and also a day line.

    A past season is any competition_seasons row the build does not render as
    current (current_competition_seasons' choice, not a second copy of it), of
    a league — a cup has a bracket, not a table, and none is backfilled yet —
    with at least one played match. A row with nothing played would be an
    empty table, which the house style renders as nothing.

    That includes a season nobody backfilled: the Women's Premiership's 25/26
    had no page from the day 26/27 became its current season, and gets one
    here. Its dates leave /matches/ for the same reason the Super League's
    2016 do — a finished season is read as a season, on its own page.
    """
    current = {(cs.competition_id, cs.season_id)
               for cs in current_competition_seasons(ds)}
    played = {(m.competition_id, m.season_id) for m in ds.matches.values()
              if not m.is_placeholder and m.counts_for_table and m.has_score}
    out = []
    for cs in ds.competition_seasons.values():
        key = (cs.competition_id, cs.season_id)
        comp = ds.competitions.get(cs.competition_id)
        if (key in current or key not in played or comp is None
                or comp.type != "league" or cs.season_id not in ds.seasons):
            continue
        out.append(cs)
    out.sort(key=lambda cs: ds.seasons[cs.season_id].start_date, reverse=True)
    return out


def season_slug(label: str) -> str:
    """A season label as a URL segment: '2025' -> '2025', '2020/21' -> '2020-21'.

    The label, not the season_id: an id is never parsed for meaning, and the
    label is what a reader sees and would type."""
    return re.sub(r"[^0-9A-Za-z]+", "-", label).strip("-").lower()
