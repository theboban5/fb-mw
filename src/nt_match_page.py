"""One page per national-team match — /match/nt-{match_id}.html.

WHAT WAS WRONG. match_page.py gave every league and cup match a URL and the
national teams none: "National-team matches are a separate schema with their
own pages and get none." So the day the Scorchers beat Thailand 8–2 in
Chongqing, theirs was the one line on the homepage that went nowhere, and
the result the most people wanted to send each other had no address. The
nearest was /scorchers/, which is a team, not a match.

WHICH MATCHES GET ONE. `page_ids` is the single source, `match_page_ids`'
rule and for its reason: the day view, the team pages and the player
profiles all link here, every one of those links is rendered before these
pages are written, and deriving the set twice is how a link 404s. It is
every match of a team with a page (nt_page.PAGES) from FIRST_YEAR on, plus a
fixture with no date yet. Not the RSSSF archive's 700 matches back to 1957
(0066): most are a date and a score, which the year pages already show, and
a page and a preview card each would say nothing new. A match before
FIRST_YEAR keeps an unlinked score. Moving FIRST_YEAR back is the whole of
extending it.

ONE SET WITH THE LEAGUE PAGES. The keys are `NTMatch.page_key` ("nt-744")
and build.py unions them into match_page_ids' set, so every list that
already links a score through render.match_href_for links these too, and
og_card draws both under one sweep. A league match_id is never "nt-"-shaped.

WHAT IS ON IT. Nothing new — every section is a fact the team pages already
show, cut per match, and each renders only when it has something in it:

  * the scoreboard: flags for crests (nt_page's rule), the home side first
    (`NTMatch.ours_first`), both sides' scorers, date, kick-off, venue;
  * OUR team sheet only. nt.team_data keeps Malawi's rows and nothing else,
    as the team pages do;
  * the group table, when one is filed under this match's competition name
    — nt_page._group_table, as recorded and never computed;
  * Malawi's form going in. Not the opponent's: the tabs hold an opponent's
    matches against Malawi and nothing else, so five of theirs would be five
    of ours, inverted;
  * head to head, counted the way history.html counts it (`in_record`), and
    the rest of it one tap away on the vs- page.
"""

from html import escape
import os

from . import adapt, flags, hubs, lineups, match_page, matches_page, nt_page, render

# The first year with pages. See the module docstring.
FIRST_YEAR = 2026

FORM_N = match_page.FORM_N
H2H_SHOWN = match_page.H2H_SHOWN


def _has_page(m, ntd) -> bool:
    if m.team_code not in ntd.nt_teams or nt_page.page_for(m.team_code) is None:
        return False
    if m.year is not None:
        return m.year >= FIRST_YEAR
    # No date and no year: a fixture still to be dated is current by
    # definition; a result nobody can place in time is the archive's.
    return m.scheduled


def page_ids(ntd) -> "set[str]":
    """Exactly the set of national-team match pages, as `page_key`s."""
    return {m.page_key for m in ntd.nt_matches.values() if _has_page(m, ntd)}


# ── History, off one team's data ─────────────────────────────────────────────

def _when(m) -> str:
    """The date, or the year alone (1957), or "" — comparable as text."""
    return m.date or (str(m.date_year) if m.date_year else "")


def _before(o, m) -> bool:
    """Did `o` happen before `m`? Strictly earlier, match_page's rule: a
    result from the same day is not form going into this one. Everything
    played is before a fixture with no date."""
    if o.match_id == m.match_id:
        return False
    if not _when(m):
        return not m.played
    return bool(_when(o)) and _when(o) < _when(m)


def _outcome(m) -> str:
    us, them = m.team_score, m.opponent_score
    return "W" if us > them else ("D" if us == them else "L")


def form_before(team_data, m, n=FORM_N) -> list:
    """Our last `n` results before `m`, oldest first. An abandoned match is a
    result to show but not one to judge form by."""
    past = [r.match for r in team_data.results
            if not r.match.abandoned and _before(r.match, m)]
    return sorted(past, key=lambda o: o.sort_key)[-n:]


def meetings_before(team_data, m) -> list:
    """Every earlier result against this opponent, newest first — by
    `country_key`, so Swaziland and Eswatini are one opponent."""
    return sorted((r.match for r in team_data.results
                   if r.match.country_key == m.country_key
                   and _before(r.match, m)),
                  key=lambda o: o.sort_key, reverse=True)


# ── Markup ───────────────────────────────────────────────────────────────────

class _Page:
    """What every section of one team's match pages shares."""

    def __init__(self, team_data, fl, player_href, match_href):
        self.td = team_data
        self.page = nt_page.page_for(team_data.team.team_code)
        self.fl = fl
        self.player_href = player_href
        self.match_href = match_href
        self.result_of = {r.match.match_id: r for r in team_data.results}
        # The vs- pages nt_page.build_page writes: one per opponent with a
        # result. A fixture against someone never met has none to link.
        self.vs_countries = {r.match.country_key for r in team_data.results}

    @property
    def home_href(self) -> str:
        return f"../{self.page.slug}/"

    def vs_href(self, m) -> str:
        if m.country_key not in self.vs_countries:
            return ""
        return f"../{self.page.slug}/vs-{nt_page.vs_slug(m.country_key)}.html"

    def flag(self, country, cls) -> str:
        img = self.fl.img_for(country, cls)
        return img or f'<span class="{cls.split()[0]}" aria-hidden="true"></span>'


def _headline(m) -> str:
    """"Malawi 4–3 Albania" or "China v Malawi" — the page's name."""
    left, right = m.sides(nt_page.SIDE_NAME, m.opponent)
    if m.played:
        a, b = m.sides(m.team_score, m.opponent_score)
        return f"{left} {a}–{b} {right}"
    return f"{left} v {right}"


def _status(m) -> "tuple[str, str]":
    """(big middle, the line under it) for the scoreboard."""
    if m.played:
        a, b = m.sides(m.team_score, m.opponent_score)
        mid = (f'<span class="mp-score">{a}'
               f'<span class="mp-dash">&ndash;</span>{b}</span>')
        note = m.score_note.strip("()")
        bits = [note[0].upper() + note[1:]] if note else []
        if m.status == "awarded":
            bits.insert(0, "Awarded")
        elif not bits:
            bits.append("Full time")
        if m.unofficial:
            bits.append("Unofficial")
        return mid, escape(" · ".join(bits))
    date = escape(matches_page.short_date_label(m.date)) if m.date else ""
    time = adapt.clock(m.kickoff)
    if time:
        return f'<span class="mp-time">{escape(time)}</span>', date
    return '<span class="mp-vs">vs</span>', date


def _board_side(p, m, ours, side) -> str:
    country = nt_page.OUR_COUNTRY if ours else m.opponent
    name = nt_page.SIDE_NAME if ours else m.opponent
    inner = (p.flag(country, "mp-crest mp-flag")
             + f'<span class="mp-name">{escape(name)}</span>')
    href = p.home_href if ours else p.vs_href(m)
    if href:
        return f'<a class="mp-team mp-{side}" href="{escape(href)}">{inner}</a>'
    return f'<span class="mp-team mp-{side}">{inner}</span>'


def _goal_line(p, g) -> str:
    """One scorer: linked when they have a profile (ours only — an
    opponent's id is from no registry), then minute and marker."""
    href = p.player_href(g.player_id)
    name = escape(g.player_name)
    if href:
        name = f'<a class="mp-link" href="{escape(href)}">{name}</a>'
    minute = f" {escape(g.minute_label)}&#x2019;" if g.minute_label else ""
    mark = " (P)" if g.is_penalty else (" (OG)" if g.is_own_goal else "")
    return f'<li>{name}<span class="mp-min">{minute}{mark}</span></li>'


def _scorers(p, r) -> str:
    """Scorers under the score, each under the side it counted for."""
    if r is None or not (r.our_goals or r.their_goals):
        return ""
    left, right = r.match.sides(r.our_goals, r.their_goals)

    def col(side, gs):
        return (f'<ul class="mp-goals mp-goals-{side}">'
                + "".join(_goal_line(p, g) for g in gs) + "</ul>")
    return f'<div class="mp-scorers">{col("home", left)}{col("away", right)}</div>'


def _facts(m) -> str:
    """Date, kick-off, venue and the archive's extras — each only when known."""
    rows = []
    if m.date:
        rows.append(("Date", matches_page.full_date_label(m.date)))
    elif m.date_year:
        rows.append(("Date", str(m.date_year)))
    if m.kickoff_label:
        rows.append(("Kick-off", m.kickoff_label))
    venue = m.venue_label
    if m.country and m.country.lower() not in venue.lower():
        venue = ", ".join(x for x in (venue, m.country) if x)
    if venue:
        rows.append(("Venue", f"{venue} ({m.ground_label.lower()})"))
    if m.half_time and m.played:
        # Stored ours first ("1-0"), read home first like the score above it.
        ours, _, theirs = m.half_time.partition("-")
        rows.append(("Half-time",
                     "–".join(m.sides(ours, theirs)) if theirs else ours))
    if m.crowd:
        rows.append(("Crowd", f"{m.crowd:,}"))
    if not rows:
        return ""
    return ('<dl class="mp-facts">' + "".join(
        f'<div class="mp-fact"><dt>{k}</dt><dd>{escape(v)}</dd></div>'
        for k, v in rows) + "</dl>")


def _board(p, m, r) -> str:
    logo = p.fl.img_for(nt_page.OUR_COUNTRY, "mp-comp-logo")
    comp = m.competition or "International"
    stage = nt_page._STAGE_NAMES.get(m.stage, "")
    rnd = (f'<span class="mp-round"> &middot; {escape(stage)}</span>'
           if stage else "")
    mid, under = _status(m)
    under_html = f'<span class="mp-under">{under}</span>' if under else ""
    ours_left = m.ours_first
    return (
        '<section class="mp-board">'
        f'<a class="mp-comp" href="{escape(p.home_href)}">{logo}'
        f'<span class="mp-comp-name">{escape(p.page.display_name)} &middot; '
        f"{escape(comp)}{rnd}</span></a>"
        '<div class="mp-teams">'
        f'{_board_side(p, m, ours_left, "home")}'
        f'<div class="mp-mid">{mid}{under_html}</div>'
        f'{_board_side(p, m, not ours_left, "away")}'
        "</div>"
        f"{_scorers(p, r)}"
        f"{_facts(m)}"
        f'<div class="mp-actions">'
        f'{match_page._share(_headline(m) + " · " + comp)}</div>'
        "</section>"
    )


def _lineup(p, m, r) -> str:
    """Our team sheet and coach, open — this page is the match, so nothing is
    folded away. The opponent's sheet is not held (see the docstring)."""
    body = lineups.lineup_body(r.lineup if r else None, p.player_href)
    coach = lineups.coach_html(m.coach)
    if not body and not coach:
        return ""
    return ('<section class="mp-sec"><h3 class="v2-sec-title">Line-up</h3>'
            '<div class="mp-sheet el-lineup"><div class="mp-sides">'
            '<div class="el-lineup-side">'
            f'<p class="el-lineup-side-name">{escape(nt_page.SIDE_NAME)}</p>'
            f"{body}{coach}</div></div></div></section>")


def _table(p, m) -> str:
    """The table filed under this match's competition, as recorded.

    By name, the join `current_groups` makes: WAFCON's table is filed as
    "2026 Women's Africa Cup of Nations" and its matches as "WAFCON", so it
    reaches none of them, and that is a fact about the data to fix there.
    """
    groups = [g for g in p.td.groups if m.competition
              and g.competition_name == m.competition
              and any(row.played or row.points or row.position for row in g.rows)]
    return "".join(f'<section class="mp-sec">{nt_page._group_table(g, p.fl)}'
                   "</section>" for g in groups)


def _form(p, m) -> str:
    recent = form_before(p.td, m)
    if not recent:
        return ""
    badges = []
    for o in recent:
        res = _outcome(o)
        label = f"{res} {o.team_score}–{o.opponent_score} v {o.opponent}"
        badge = f'<span class="v2-form-badge v2-form-{res.lower()}">{res}</span>'
        href = p.match_href(o.page_key)
        badges.append(
            f'<a class="mp-form-a" href="{escape(href)}" title="{escape(label)}" '
            f'aria-label="{escape(label)}">{badge}</a>' if href else
            f'<span title="{escape(label)}">{badge}</span>')
    heading = "Form going in" if m.played else "Form"
    return (f'<section class="mp-sec"><h3 class="v2-sec-title">{heading}</h3>'
            '<ul class="mp-form"><li class="mp-form-row">'
            f'{p.flag(nt_page.OUR_COUNTRY, "mp-form-crest mp-flag")}'
            f'<span class="mp-form-name">{escape(nt_page.SIDE_NAME)}</span>'
            f'<span class="mp-form-badges">{"".join(badges)}</span></li></ul>'
            "</section>")


def _meetings(p, m) -> str:
    """Head to head: the record over meetings that count, then the latest."""
    past = meetings_before(p.td, m)
    if not past:
        return ""
    counted = [o for o in past if o.in_record]
    won = sum(1 for o in counted if _outcome(o) == "W")
    lost = sum(1 for o in counted if _outcome(o) == "L")
    drawn = len(counted) - won - lost

    def tile(n, label):
        return (f'<div class="mp-h2h-t"><span class="mp-h2h-n">{n}</span>'
                f'<span class="mp-h2h-l">{escape(label)}</span></div>')

    record = ('<div class="mp-h2h">' + tile(won, nt_page.SIDE_NAME)
              + tile(drawn, "Drawn") + tile(lost, m.country_key) + "</div>")
    rows = "".join(matches_page._nt_rows(p.td.team, past[:H2H_SHOWN], p.fl,
                                         "../", p.match_href, dated=True))
    n = len(past)
    href = p.vs_href(m)
    more = ""
    if href and n > H2H_SHOWN:
        more = (f'<p class="mp-more"><a href="{escape(href)}">All {n} '
                "meetings &#x203A;</a></p>")
    elif href:
        more = (f'<p class="mp-more"><a href="{escape(href)}">'
                f"Malawi v {escape(m.country_key)} &#x203A;</a></p>")
    left_out = len(past) - len(counted)
    note = (f'<p class="v2-res-legend">{left_out} unofficial or abandoned '
            f'match{"" if left_out == 1 else "es"} not counted.</p>'
            if left_out else "")
    return ('<section class="mp-sec"><h3 class="v2-sec-title">Head to head</h3>'
            f'{record}{note}<div class="day-comp"><ul class="day-list">{rows}'
            f"</ul></div>{more}</section>")


def render_match(p, m) -> str:
    """The body of one national-team match page."""
    r = p.result_of.get(m.match_id)
    parts = [
        '<div class="v2-content mp">',
        _board(p, m, r),
        _lineup(p, m, r),
        _form(p, m),
        _table(p, m),
        _meetings(p, m),
        nt_page._credit([m]),
        "</div>",
    ]
    return "\n".join(x for x in parts if x)


def build_pages(dist, templates_dir, static_dir, national, updated,
                player_pages=None, page_ids=None, cards=None):
    """Write /match/nt-{match_id}.html for every match in `page_ids`.

    `national` is build.py's list of NTTeamData, one per team page; `page_ids`
    the build's whole set of match pages (league ids too, which this ignores).
    `cards` is og_card.build_cards' answer, keyed the same way. Returns the
    number written.
    """
    cards = cards or {}
    page_ids = page_ids or set()
    base = render._read(os.path.join(templates_dir, "base.html"))
    css_ver = render.css_version(static_dir)
    out_dir = os.path.join(dist, match_page.SLUG)
    os.makedirs(out_dir, exist_ok=True)
    fl = flags.Flags(static_dir, prefix="../")
    player_href = nt_page._player_href_for(player_pages)
    match_href = render.match_href_for("../", page_ids)

    count = 0
    for team_data in national:
        if nt_page.page_for(team_data.team.team_code) is None:
            continue
        p = _Page(team_data, fl, player_href, match_href)
        for m in [r.match for r in team_data.results] + team_data.fixtures:
            if m.page_key not in page_ids:
                continue
            title = (f"{_headline(m)} · "
                     f"{m.competition or p.page.display_name}")
            image, alt = cards.get(m.page_key, ("", ""))
            html = hubs._page(base, title, render_match(p, m), updated, css_ver,
                              back=hubs.PLAYER_BACK, social_image=image,
                              social_image_alt=alt)
            render._write(os.path.join(out_dir, f"{m.page_key}.html"), html)
            count += 1
    return count
