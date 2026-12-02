#!/usr/bin/env python3
"""Build the static site from the normalized 13-tab schema.

Pipeline: fetch all 13 tabs -> validate (any ERROR aborts before a single
page is written, so production is never touched by bad data) -> snapshot to
data/canonical/ -> render every competition that has a competition_seasons
row -> landing page.

Usage:
    python build.py [--dist DIR] [--no-snapshot] [--allow-deletions]

--dist DIR          output directory (default: docs). Use a staging dir for
                    parity checks, e.g. --dist staging.
--no-snapshot       don't update data/canonical/ (staging/parity builds).
--allow-deletions   pass through to the validator's drift check.
"""

from datetime import datetime, timezone, timedelta
from html import escape
import dataclasses
import hashlib
import io
import json
import os
import subprocess
import sys
import urllib.request

ROOT = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, ROOT)

import validate  # noqa: E402
from src import (adapt, dataset, derby, events, flags, home, hubs,  # noqa: E402
                 match_page, matches_page, nt, nt_match_page, nt_page, og_card,
                 officials, render, scorers, quiz, search, standings,
                 suggestions, trending)

STATIC = os.path.join(ROOT, "static")
TEMPLATES = os.path.join(ROOT, "templates")

BACK_LINK = '<a href="../" class="back-link">&#x2190; All Leagues</a>'

# Timezone for the "last updated" stamp. Malawi is CAT (UTC+2), no DST.
TZ_OFFSET_HOURS = 2
TZ_LABEL = "CAT"

# The short tier caption under each league name on the landing page. These
# are editorial labels, not data; unknown competitions fall back to a label
# derived from competitions.tier / age_group.
TIER_LABELS = {
    "MW_SL": "Top Tier",
    "MW_NDL": "Second Division",
    "MW_SRFA": "Division One",
    "MW_CRFA": "Division One",
    "MW_NRFA": "League One",
    "MW_SRFA2": "Division Two",
    "MW_NRFA2": "Division Two",
    "MW_CRFA2": "Division Two",
    "MW_WP": "Women&#x2019;s First Division",
    "MW_KU19": "Under-19",
    "MW_U16": "Development",
    "MW_BDU16": "Under-16",
    "MW_BDU14": "Under-14",
}

_TIER_WORDS = {1: "Top Tier", 2: "Second Division", 3: "Third Division",
               4: "Fourth Division"}

# Competitions whose pages are still built — so their URLs keep working — but
# which get no row on the landing page, and so are unreachable by navigation.
# The escape hatch for a competition that is in the data before it is ready to
# be read: MW_U16 is a placeholder with entries but no results.
HIDDEN_ON_LANDING = {"MW_U16"}

# Landing-page ordering of live competitions inside a group; anything not
# listed sorts after these by (tier, name).
_LANDING_ORDER = list(adapt.COMPETITION_SLUGS)


def _tier_label(comp: "dataset.Competition") -> str:
    if comp.competition_id in TIER_LABELS:
        return TIER_LABELS[comp.competition_id]
    if comp.age_group != "senior":
        return escape(comp.age_group.upper())
    if comp.type == "cup":
        return "Cup"
    if comp.tier in _TIER_WORDS:
        return _TIER_WORDS[comp.tier]
    return "League"


def _by_month(matches):
    """An archive season's matches with each one's month as its "matchday",
    plus the labels the Matches tab heads and chips them with.

    A backfilled season has dates and no matchdays (scripts/rsssf.py says
    why none is read), and render_results pages by matchday. A month is the
    honest unit that is left: "April 2025", in the pager the current season
    uses for rounds, through the md_labels/md_chips a cup already passes for
    "SEMI-FINALS". Only the copies handed to the renderer change; nothing is
    stored. Ordered by date, so recent_form's (matchday, date) sort is a
    plain date sort — the last five of the season, which is what it means.
    """
    months = sorted({m.date[:7] for m in matches if m.date})
    index = {ym: i for i, ym in enumerate(months, start=1)}
    out = [dataclasses.replace(m, matchday=index.get(m.date[:7], 0)) for m in matches]
    labels, chips = {}, {}
    for ym, i in index.items():
        when = datetime.strptime(ym + "-01", "%Y-%m-%d")
        labels[i] = when.strftime("%B %Y")
        chips[i] = when.strftime("%b")
    return out, labels, chips


def _source_credit(ds, matches):
    """The line an archive page credits its source with, or "".

    RSSSF's condition for copying is "proper acknowledgement is given to the
    authors", so a season read off its pages says so on every page of it,
    linked to the page it came from. Read off the rows' own source_ref, never
    assumed from the season: a season corrected later from another source
    keeps the credit only while a row still cites RSSSF.
    """
    rows = [ds.matches[m.match_id] for m in matches if m.match_id in ds.matches]
    refs = sorted({r.source_ref.split(",")[0].strip() for r in rows
                   if "rsssf.org" in (r.source_ref or "")})
    if not refs:
        return ""
    link = f'<a href="{escape(refs[0], quote=True)}" rel="noopener">RSSSF</a>'
    return (f'<p class="v2-credit">Results and table from {link} — Hans '
            f'Sch&ouml;ggl and Karel Stokkermans, Rec.Sport.Soccer Statistics '
            f'Foundation.</p>')


def _build_league(ds, cs, dist_root, updated, player_pages=frozenset(),
                  official_pages=frozenset(), match_pages=frozenset(),
                  season_links=None, archive_hub_ids=None):
    """Render one competition+season into dist_root/<slug>/.

    With `archive_hub_ids` (the clubs that have a hub page) it is a PAST
    season instead, into dist_root/<slug>/<season>/ — the same pages from the
    same code, one directory down, minus what a finished season read off
    another site's archive cannot honestly carry: no position arrows (there
    is no "last matchday"), no Season Overview (its x-axis is matchdays), no
    link on a score (old matches have no match page), and a team links to its
    club hub only where one exists.
    """
    league = adapt.league_data(ds, cs.competition_id, cs.season_id)
    archive = archive_hub_ids is not None
    matches = league.matches
    md_kwargs = {}
    if archive and any(not m.matchday for m in matches):
        matches, md_labels, md_chips = _by_month(matches)
        md_kwargs = {"md_labels": md_labels, "md_chips": md_chips}

    # A knockout has no table: skip every standings-shaped computation and
    # render a bracket front page instead. Penalties never reach standings.py.
    is_cup = league.kind == "cup"
    if is_cup:
        rows, form, changes, days, history = [], {}, {}, [], {}
        cup_kwargs = {
            "kind": "cup",
            "md_labels": {md: adapt.STAGE_LABELS.get(s, s)
                          for md, s in league.stage_of_matchday.items()},
            "md_chips": {md: adapt.STAGE_CHIPS.get(s, s.upper())
                         for md, s in league.stage_of_matchday.items()},
            "bracket_rounds": adapt.cup_rounds(league.matches),
            "stage_labels": adapt.STAGE_LABELS,
            # entries."group" on a cup is the region a team came through
            # (the Presidential FA Cup's play-offs), filed on those matches.
            "cup_groups": league.groups,
            "group_stages": dataset.PRELIM_STAGES,
        }
        prelim = [m for m in league.matches if m.stage in dataset.PRELIM_STAGES]
        if prelim:
            cup_kwargs["prelim"] = (sum(1 for m in prelim if m.played), len(prelim))
    else:
        table_kwargs = {
            "points_win": league.points_win,
            "points_draw": league.points_draw,
            "adjustments": league.adjustments,
            # entries."group". Empty for every competition that is one table;
            # for one played in clusters it is what makes every rank below —
            # the table, the arrows, the position graph — a rank inside a
            # cluster rather than inside a list of four tables end to end.
            "groups": league.groups,
        }
        rows = standings.compute_standings(matches, league.teams, **table_kwargs)
        form = standings.recent_form(matches, league.teams)
        if archive:
            changes, days, history = {}, [], {}
        else:
            changes = standings.position_changes(matches, league.teams, **table_kwargs)
            days, history = standings.position_history(matches, league.teams, **table_kwargs)
        cup_kwargs = dict(md_kwargs)
    played_count = sum(1 for m in matches if m.played)
    total_goals = sum(m.home_goals + m.away_goals for m in matches if m.played)
    goals_per_game = total_goals / played_count if played_count > 0 else 0.0

    if league.goals:
        goals_by_match = scorers.goals_by_match(league.goals)
        top_scorers, _og_from_rows, more_scorers = scorers.top_scorers(league.goals)
        team_scorers = scorers.team_top_scorers(league.goals, league.teams)
    else:
        goals_by_match, top_scorers, more_scorers, team_scorers = {}, [], [], []

    if archive:
        out_dir = os.path.join(dist_root, league.slug,
                               adapt.season_slug(ds.seasons[cs.season_id].label))
        prefix = "../../"
        back_link = (f'<a href="../" class="back-link">&#x2190; '
                     f'{escape(ds.competitions[cs.competition_id].name)}</a>')
        hub_ok = archive_hub_ids
    else:
        out_dir, prefix, back_link = os.path.join(dist_root, league.slug), "../", BACK_LINK
        hub_ok = None
    render.build_site(
        out_dir, TEMPLATES, STATIC,
        league.league_name, updated, rows, matches, league.teams,
        season=league.season, total_goals=total_goals, goals_per_game=goals_per_game,
        form=form, changes=changes, days=days, history=history,
        css_prefix=prefix, back_link=back_link, copy_static=False,
        season_links=season_links, overview=not archive, hub_ids=hub_ok,
        credit=_source_credit(ds, matches) if archive else "",
        goals_by_match=goals_by_match, top_scorers=top_scorers,
        lineups_by_match=league.lineups, player_pages=player_pages,
        official_pages=official_pages, match_pages=match_pages,
        # own_goal_total from the adapter, not the scorer rows: it includes
        # own goals by unresolved (CAF_MW_UNKNOWN) players.
        own_goal_total=league.own_goal_total,
        more_scorers=more_scorers, team_scorers=team_scorers,
        promotion_spots=league.promotion_places,
        relegation_spots=league.relegation_places,
        withdrawn=league.withdrawn,
        adjustment_reasons=league.adjustment_reasons,
        crest_keys={code: t.club_id for code, t in league.teams.items()},
        competition_id=league.competition_id,
        # Team names on league pages link to the cross-competition club hub;
        # the per-league club pages stay generated so their URLs keep working.
        # The #club-team-{code} fragment tells the hub which row to highlight
        # as "currently viewing" (see hubs.render_club_hub). Cup pages link
        # without it: the id belongs to the league row (a team can hold the
        # same code in a league and a cup, and ids must stay unique).
        # An archive team with no hub keeps the per-season club page
        # (render's default, clubs/<code>.html beside the table).
        club_hrefs={code: f"{prefix}clubs/{t.club_id}.html"
                          + ("" if is_cup else f"#club-team-{code}")
                    for code, t in league.teams.items()
                    if hub_ok is None or t.club_id in hub_ok},
        # Club overview pages link back up to the cross-competition hub, so
        # a visitor can hop to another of the club's squads without going
        # back through a league page (see render.render_club).
        club_names={code: ds.clubs[t.club_id].name
                    for code, t in league.teams.items() if t.club_id in ds.clubs},
        **cup_kwargs,
    )
    return league, rows, played_count


# ── Landing page ─────────────────────────────────────────────────────────────
# Live rows come from the data (grouped by competitions.gender/age_group/type);
# the "Coming Soon" roadmap rows and the tier pyramid are editorial content.

_MEN_TIER_PYRAMID = """<details class="tier-info">
      <summary>Tiers <span class="tier-info-mark" aria-hidden="true">&#x24D8;</span></summary>
      <div class="tier-pyramid">
        <div class="tier-row tier-1">
          <span class="tier-num">Tier 1</span>
          <span class="tier-name">Super League of Malawi</span>
        </div>
        <div class="tier-link" aria-hidden="true">&#x2193;</div>
        <div class="tier-row tier-2">
          <span class="tier-num">Tier 2</span>
          <span class="tier-name">National Division League</span>
        </div>
        <div class="tier-link" aria-hidden="true">&#x2193;</div>
        <div class="tier-row tier-3">
          <span class="tier-num">Tier 3</span>
          <span class="tier-name">SRFA Division League 1 // CRFA Division One League // NRFA League One</span>
        </div>
      </div>
    </details>
    """

_NAV_JS = """
(function(){
  var nav=document.querySelector('.comp-nav');
  if(!nav) return;
  var tabs=nav.querySelectorAll('.comp-tab');
  var panels=nav.querySelectorAll('.comp-panel');
  function selectTab(tab){
    var name=tab.dataset.tab;
    tabs.forEach(function(t){
      var on=(t===tab);
      t.classList.toggle('active',on);
      t.setAttribute('aria-selected',on?'true':'false');
    });
    panels.forEach(function(p){ p.hidden = (p.dataset.panel!==name); });
  }
  tabs.forEach(function(tab){
    tab.addEventListener('click',function(){ selectTab(tab); });
  });
})();
"""


def _soon(tier, name, region=None):
    return {"live": False, "tier": tier, "name": name, "region": region}


def _live_page(name, tier, href, meta, logo=""):
    """A live row for a page that is not a competition+season (the national team).

    `href` and `meta` are given outright, where a league row derives them from
    its slug and season.
    """
    return {"live": True, "tier": tier, "name": name, "href": href,
            "meta": meta, "logo": logo, "sort": (0, 0, name)}


def _live_item(ds, league):
    comp = ds.competitions[league.competition_id]
    return {
        "live": True,
        "slug": league.slug,
        "competition_id": league.competition_id,
        "tier": _tier_label(comp),
        "name": escape(league.league_name),
        "season": league.season,
        "sort": (
            _LANDING_ORDER.index(league.competition_id)
            if league.competition_id in _LANDING_ORDER else len(_LANDING_ORDER),
            comp.tier or 99,
            league.league_name,
        ),
    }


def _logo_html(item, prefix=""):
    """League logo <img> when one exists on disk (new naming, then old)."""
    if item.get("logo"):
        return f'<img class="lc-logo" src="{prefix}{item["logo"]}" alt="">'
    for subdir, key in (("competitions", item.get("competition_id", "")),
                        ("leagues", item.get("slug", ""))):
        if not key:
            continue
        for ext in (".svg", ".png"):
            if os.path.exists(os.path.join(STATIC, "logos", subdir, key + ext)):
                return (f'<img class="lc-logo" loading="lazy" '
                        f'src="{prefix}logos/{subdir}/{key}{ext}" alt="">')
    return ""


def _row(item, prefix=""):
    tier = item["tier"]
    name = item["name"]
    if item["live"]:
        meta = item.get("meta") or f"{tier} &middot; Season {item['season']}"
        href = prefix + (item.get("href") or f"{item['slug']}/")
        return (
            f'<a href="{href}" class="lc-row">'
            f"{_logo_html(item, prefix)}"
            f'<span class="lc-main">'
            f'<span class="lc-name">{name}</span>'
            f'<span class="lc-meta">{meta}</span>'
            f"</span>"
            f'<span class="lc-arrow">&#x2192;</span>'
            f"</a>"
        )
    region = item.get("region")
    meta = f"{region} Region &middot; {tier}" if region else tier
    return (
        f'<div class="lc-row is-soon" aria-disabled="true">'
        f'<span class="lc-main">'
        f'<span class="lc-name">{name}</span>'
        f'<span class="lc-meta">{meta}</span>'
        f"</span>"
        f'<span class="lc-badge">Coming Soon</span>'
        f"</div>"
    )


def _group(group, prefix=""):
    rows = "\n      ".join(_row(item, prefix) for item in group["items"])
    extra = group.get("extra", "")
    return (
        f'<h3 class="lc-group">{group["label"]}</h3>\n'
        f'      {extra}'
        f'<div class="lc-list">\n      {rows}\n      </div>'
    )


def _panel(cat, active=False, prefix=""):
    hidden = "" if active else " hidden"
    inner = "\n    ".join(_group(g, prefix) for g in cat["groups"])
    return (
        f'<section class="comp-panel" data-panel="{cat["key"]}"{hidden}>\n    '
        f"{inner}\n  </section>"
    )


def _landing_categories(ds, leagues, nt_metas=None):
    """Group the live leagues by competitions.gender / age_group / type.

    Men's / Women's / Youth tabs; leagues vs cups within each. Roadmap
    ("Coming Soon") rows stay editorial until those competitions have data.
    `nt_metas` ({team_code: card meta}, one per national-team page built)
    turns that team's National Team row from a roadmap card into a live link. Anything in
    HIDDEN_ON_LANDING gets no row at all — its pages exist but nothing links
    to them.
    """
    buckets = {
        ("men", "league"): [], ("men", "cup"): [],
        ("women", "league"): [], ("women", "cup"): [],
        ("youth-boys", "league"): [], ("youth-girls", "league"): [],
    }
    for league in leagues:
        if league.competition_id in HIDDEN_ON_LANDING:
            continue
        comp = ds.competitions[league.competition_id]
        if comp.age_group != "senior":
            key = "youth-girls" if comp.gender == "w" else "youth-boys"
        elif comp.gender == "w":
            key = "women"
        else:
            key = "men"
        kind = "cup" if comp.type == "cup" else "league"
        buckets.setdefault((key, kind), []).append(_live_item(ds, league))
    for items in buckets.values():
        items.sort(key=lambda it: it["sort"])

    # The Airtel Top 8 left this roadmap when it went live from the data;
    # listing it here as well would show it twice.
    men_cups = buckets[("men", "cup")] + [
        _soon("Cup", "FAM Charity Shield"),
        _soon("Cup", "Castel Challenge Cup"),
        _soon("Cup", "FDH Bank Cup"),
    ]
    # The Southern Region row left this roadmap when MW_SRWFL went live from
    # the data, as the Top 8 did above.
    women_leagues = buckets[("women", "league")] + [
        _soon("Premier Division", "Central Region Women&#x2019;s Premier Division", region="Central"),
        _soon("Premier Division", "Northern Region Women&#x2019;s Premier Division", region="Northern"),
    ]
    boys = buckets[("youth-boys", "league")]
    boys_items = [_soon("Under-23", "National Bank U23 Championship")] + boys
    girls_items = buckets[("youth-girls", "league")] + [
        _soon("Youth", "Girls&#x2019; Youth Competitions"),
    ]
    # The Flames and Scorchers pages are built from the nt_* tabs; the youth
    # National Team rows stay on the roadmap until those tabs are filled in.
    nt_metas = nt_metas or {}

    def national(page):
        meta = nt_metas.get(page.team_code)
        if meta is None:
            return _soon("National Team", page.display_name)
        return _live_page(page.display_name, "National Team", f"{page.slug}/",
                          meta, logo=nt_page.FLAG_FILE)

    return [
        {"key": "men", "label": "Men&#x2019;s", "groups": [
            {"label": "Leagues", "extra": _MEN_TIER_PYRAMID,
             "items": buckets[("men", "league")]},
            {"label": "Cups", "items": men_cups},
            {"label": "National Team", "items": [national(nt_page.FLAMES)]},
        ]},
        {"key": "women", "label": "Women&#x2019;s", "groups": [
            {"label": "Leagues", "items": women_leagues},
            {"label": "Cups", "items": buckets[("women", "cup")] + [
                _soon("Cup", "Women&#x2019;s Cups"),
            ]},
            {"label": "National Team", "items": [national(nt_page.SCORCHERS)]},
        ]},
        {"key": "youth", "label": "Youth", "groups": [
            {"label": "Boys", "items": boys_items},
            {"label": "Girls", "items": girls_items},
            # The four youth sides already have nt_teams rows (MW_U20M,
            # MW_U17M, MW_U20W, MW_U17W); they stay on the roadmap until those
            # tabs carry matches, the same way the Scorchers row did.
            {"label": "National Team", "items": [
                _soon("Under-20", "U20 National Team (Men&#x2019;s)"),
                _soon("Under-17", "U17 National Team (Men&#x2019;s)"),
                _soon("Under-20", "U20 National Team (Women&#x2019;s)"),
                _soon("Under-17", "U17 National Team (Women&#x2019;s)"),
            ]},
        ]},
    ]


def _leagues_nav(categories, prefix=""):
    """The Men's / Women's / Youth competition tabs, for a page at `prefix`.

    What used to be the whole homepage, and is now its sidebar (src/home.py)
    — on the homepage and on every /matches/ date page, which is why it takes
    a prefix: the same list is written from two directory depths.
    """
    tabs = "".join(
        f'<button class="comp-tab{" active" if i == 0 else ""}" type="button" '
        f'data-tab="{cat["key"]}" aria-selected="{"true" if i == 0 else "false"}">'
        f'{cat["label"]}</button>'
        for i, cat in enumerate(categories)
    )
    panels = "\n    ".join(
        _panel(cat, active=(i == 0), prefix=prefix)
        for i, cat in enumerate(categories)
    )
    return f"""<div class="comp-nav">
    <div class="comp-sticky">
      <div class="comp-tab-row" role="tablist" aria-label="Competition category">{tabs}</div>
    </div>
    <div class="comp-panels">
    {panels}
    </div>
  </div>"""


def _scorchers_feature(fl, team_data):
    """The featured Scorchers card, or "" when the national-team page is absent.

    SINCE 0030 THIS IS THE FALLBACK, not the front page. A published trending
    card takes this slot; this renders only while `trending` holds no live
    card — which is the state of every site that has not written one, and of
    every offline build. Everything below still applies whenever it does show.

    One <a> wrapping the whole card — the CTA is a styled span, since a link
    inside a link is invalid — so the hit area is the card and the keyboard
    focus ring lands on it once. With a match scheduled the card runs two
    columns and the next-match panel takes the right one; without, it is a
    single column and the logo watermark fills the space instead.

    THE COPY BELOW IS HAND-WRITTEN AND DATES. It said "Follow the Scorchers as
    they take on Cameroon on Sunday" for a day after Cameroon had won that
    final 3-0, because nothing here reads the result — only `landing_next_match`
    is derived, and it correctly went quiet once there was no fixture left,
    which is what made the stale sentence beside it so obvious. Whoever changes
    the tournament this card points at must rewrite these three lines by hand.
    Last edited after the 2026 WAFCON final, 16 Aug 2026.
    """
    flag = fl.img_for("Malawi", cls="el-flag")
    nxt = nt_page.landing_next_match(team_data, fl)
    split = " has-next" if nxt else ""
    return f"""<a class="el-feature{split}" href="{nt_page.SCORCHERS.slug}/">
    <div class="el-feature-body">
      <span class="el-feature-eyebrow">{flag}Scorchers at WAFCON</span>
      <span class="el-feature-title">The journey to the final</span>
      <span class="el-feature-copy">Malawi beat Nigeria, Ghana and Algeria on the way to the Women&#x2019;s Africa
        Cup of Nations final, where Cameroon won 3&#x2013;0. Every result,
        line-up and scorer.</span>
      <span class="el-feature-cta">Fixtures, results and squad
        <span class="el-feature-arrow">&#x2192;</span></span>
    </div>
    {nxt}
  </a>"""


# ── Trending: the homepage carousel's photos ─────────────────────────────────
# The cards themselves are a Dataset tab; their images are objects in the
# Supabase `trending-media` bucket (0030), and this brings them INTO the site
# rather than pointing the homepage at another origin.
#
# Why bother, when a public bucket URL would work in one line: everyleague.co
# is a static site whose whole point is that everything it needs is in docs/.
# A remote <img> on the most-visited page makes the front of the site depend
# on a second service being up, adds a DNS lookup and a TLS handshake on a
# connection where both are expensive, and hands over the one decision that
# actually matters here — how many kilobytes a reader pays for a decorative
# photo. Shrinking to TRENDING_MAX_PX turns a 4 MB phone photo into ~120 KB.
#
# It is best-effort, in the house style. A download that fails falls back to
# the bucket's own public URL, which still renders — one origin worse, not one
# card missing. An offline build (DATASET_LOCAL_DIR, every test, every parity
# check) has no SUPABASE_URL and therefore no fallback either, and the cards
# render text-only. None of the three states can fail a build.
TRENDING_DIR = "trending"
TRENDING_MAX_PX = 1200
TRENDING_QUALITY = 82
TRENDING_TIMEOUT = 10


def _bucket_url(path):
    """The public URL of one object in the trending-media bucket, or "".

    Imported here rather than at the top, the way src/dataset.py does it, so a
    build that never reaches Supabase never touches its credentials module.
    """
    from src import supabase_client as sb
    try:
        base = sb.url()
    except sb.SupabaseError:
        # No SUPABASE_URL configured — an offline build. Not an error: the
        # card renders without its photo, which is a whole card.
        return ""
    return f"{base}/storage/v1/object/public/trending-media/{path}"


def _shrink_jpeg(raw, dst):
    """Write `raw` to `dst` as a JPEG no wider than TRENDING_MAX_PX.

    Pillow is the repo's one dependency and is already only used for making
    images smaller (render._downscale_png). Without it the bytes are written
    through untouched: a bigger file is a worse page, not a broken one, and
    the portal has already shrunk this photo once on the phone that took it.
    """
    try:
        from PIL import Image
    except ImportError:
        with open(dst, "wb") as fh:
            fh.write(raw)
        return
    with Image.open(io.BytesIO(raw)) as im:
        im = im.convert("RGB")
        if max(im.size) > TRENDING_MAX_PX:
            im.thumbnail((TRENDING_MAX_PX, TRENDING_MAX_PX), Image.LANCZOS)
        im.save(dst, "JPEG", quality=TRENDING_QUALITY, optimize=True,
                progressive=True)


def _trending_images(cards, dist):
    """{image_path: url} for every live card that has a photo.

    The filename is a hash of the object's own path, which already contains a
    uuid minted at upload — so it is stable across builds (the browser cache
    survives a rebuild) and unique per upload (replacing a card's photo busts
    that cache, because it is a new object at a new path).
    """
    wanted = sorted({c.image_path for c in cards if c.image_path})
    if not wanted:
        return {}
    out_dir = os.path.join(dist, TRENDING_DIR)
    os.makedirs(out_dir, exist_ok=True)
    urls = {}
    for path in wanted:
        remote = _bucket_url(path)
        name = f"{hashlib.sha1(path.encode('utf-8')).hexdigest()[:12]}.jpg"
        dst = os.path.join(out_dir, name)
        if os.path.exists(dst):
            urls[path] = f"{TRENDING_DIR}/{name}"
            continue
        if not remote:
            continue
        try:
            req = urllib.request.Request(remote,
                                         headers={"User-Agent": "fb-mw-build"})
            with urllib.request.urlopen(req, timeout=TRENDING_TIMEOUT) as resp:
                raw = resp.read()
            _shrink_jpeg(raw, dst)
            urls[path] = f"{TRENDING_DIR}/{name}"
        except (OSError, ValueError) as err:
            # Including whatever Pillow raises on a file that is not an image.
            print(f"WARNING: trending image {path} could not be brought local "
                  f"({err}); the card links at the bucket instead.")
            if os.path.exists(dst):
                os.remove(dst)
            urls[path] = remote
    return urls


def _write_landing(dist, ds, updated, days, today, categories, club_hub_ids,
                   scorchers=None, trending_html="",
                   match_pages=None):
    """The homepage: today's football, the feature, every competition.

    The shell is src/home.py's, shared with every /matches/ date page; the
    day region is matches_page's. See home.py for why the day leads now.
    """
    css_ver = render.css_version(STATIC)
    fl = flags.Flags(STATIC)
    # THE EDITORIAL SLOT, and there is only one of it. A published trending
    # card is what an administrator decided the site should lead with today,
    # so it wins; the hand-written Scorchers card below is the fallback for an
    # empty `trending` table — which is every build before 0030 and every
    # offline build — and NOT a second card stacked underneath. Two features
    # competing for the same slot is how neither gets read.
    #
    # And no national-team page built means even the fallback would link at a
    # 404, so the slot is then simply absent.
    feature = trending_html or (
        _scorchers_feature(fl, scorchers) if scorchers is not None else "")

    day_html, empty = matches_page.home_day(ds, days, today, STATIC,
                                            club_hub_ids, fl, match_pages)
    scripts = (f"<script>{_NAV_JS}"
               f"{trending.CAROUSEL_JS if trending_html else ''}</script>"
               + matches_page.today_script(today, f"{matches_page.SLUG}/",
                                           TZ_OFFSET_HOURS))
    html = home.page(
        title="Malawi Football",
        social=render.social_meta("Everyleague — Malawi football",
                                  url=render.SITE_URL + "/"),
        css_prefix="", css_ver=css_ver, fl=fl, day_html=day_html,
        leagues_html=_leagues_nav(categories), feature_html=feature,
        updated=updated, empty=empty, scripts=scripts)
    render._write(os.path.join(dist, "index.html"), html)


def _write_report_config(dist):
    """Write /report/config.js from the environment.

    The reporter app is static, so its Supabase endpoint has to be baked in at
    build time. Only the PUBLISHABLE key goes here: it is designed to be public
    and is subject to Row Level Security, under which every policy grants
    SELECT on football data and nothing else. The secret key must never reach
    this file — see the RLS tests, which prove the boundary holds for a real
    signed-in reporter.

    An unset environment writes empty values rather than failing: the public
    site does not depend on /report, and a missing key must never be able to
    stop a results deploy. The app then says it is unconfigured.
    """
    url = os.environ.get("SUPABASE_URL", "").strip()
    key = os.environ.get("SUPABASE_PUBLISHABLE_KEY", "").strip()
    if not (url and key):
        print("WARNING: SUPABASE_URL / SUPABASE_PUBLISHABLE_KEY unset; "
              "/report ships unconfigured (the public site is unaffected).")
    if "secret" in key:
        raise SystemExit(
            "REFUSING TO BUILD: SUPABASE_PUBLISHABLE_KEY looks like a secret "
            "key. It would be published to everyleague.co/report/config.js.")
    out = os.path.join(dist, "report")
    os.makedirs(out, exist_ok=True)
    render._write(os.path.join(out, "config.js"), (
        "// Generated by build.py — do not edit. See static/report/config.js.\n"
        f'export const SUPABASE_URL = "{url}";\n'
        f'export const SUPABASE_PUBLISHABLE_KEY = "{key}";\n'
    ))


def _quiz_endpoint():
    """Where /quiz/ sends an entry: submit_quiz_entry, with the publishable key.

    The same key and the same refusal as /report/config.js above, and the same
    degradation: unset, the page renders and says it cannot send.
    """
    url = os.environ.get("SUPABASE_URL", "").strip().rstrip("/")
    key = os.environ.get("SUPABASE_PUBLISHABLE_KEY", "").strip()
    if "secret" in key:
        raise SystemExit(
            "REFUSING TO BUILD: SUPABASE_PUBLISHABLE_KEY looks like a secret "
            "key. It would be published in everyleague.co/quiz/.")
    if not (url and key):
        return {}
    return {"rpc_url": f"{url}/rest/v1/rpc/submit_quiz_entry", "key": key}


def _crest_report(ds, club_ids):
    """Which of `club_ids` would render with no crest on the live site.

    Mirrors hubs.build_club_hubs exactly — logos/clubs/<club_id> first, then the
    legacy_code of any of the club's teams — because a list that disagreed with
    what the site actually shows would be worse than no list. The truth here is
    the FILESYSTEM, not clubs.crest: that column is populated on rows whose file
    does not exist, so it cannot answer this.
    """
    find = render._logo_finder(STATIC, "", "clubs")
    teams_of_club = {}
    for team in ds.teams.values():
        teams_of_club.setdefault(team.club_id, []).append(team)
    missing = []
    for club_id in sorted(club_ids):
        if find(club_id):
            continue
        if any(t.legacy_code and find(t.legacy_code)
               for t in teams_of_club.get(club_id, [])):
            continue
        missing.append(club_id)
    return missing


def _commit_sha():
    """The commit being built, for the ops dashboard. Best effort."""
    sha = os.environ.get("GITHUB_SHA", "")
    if sha:
        return sha[:8]
    try:
        return subprocess.run(
            ["git", "rev-parse", "--short=8", "HEAD"],
            cwd=ROOT, capture_output=True, text=True, timeout=5,
        ).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ""


def _write_suggestions(dist, ds, leagues, today, now, match_pages,
                       player_pages, match_cards):
    """/report/suggestions.json: the cards #/trending offers for approval.

    Public, like everything it is made from — fixtures, tables, scorers — and
    under /report/ only because that is the one screen that reads it. Never
    a reason to fail a build: a suggestion that cannot be worked out is a
    suggestion nobody is offered, and the homepage is exactly as it was.
    """
    try:
        items = suggestions.suggestions(ds, leagues, today,
                                        match_pages=match_pages,
                                        player_pages=player_pages,
                                        og=match_cards)
    except Exception as exc:  # noqa: BLE001 — see the docstring
        print(f"WARNING: homepage suggestions skipped: {exc!r}")
        items = []
    out = os.path.join(dist, "report", "suggestions.json")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, "w", encoding="utf-8") as fh:
        json.dump({"built_at": now.isoformat(timespec="seconds"),
                   "today": today, "suggestions": items},
                  fh, ensure_ascii=False, indent=1)
    return len(items)


def _write_build_info(dist, ds, club_ids, data_read_at, tz):
    """Publish what the ops dashboard needs to know about this build.

    Two questions live here that Postgres cannot answer. "Is the site up to
    date?" needs the moment this build READ the database — nothing records it,
    and rebuild_state only knows when a rebuild was dispatched. "Which clubs
    have no crest?" needs the contents of static/logos/, which is in git, not
    in the database.

    A file rather than a write back to Supabase, deliberately: /report is served
    from the same origin as this file, so the dashboard can fetch it with no
    CORS, no credential and no new table. Everything in it is already public —
    a build time, a commit, and which clubs are missing a logo you could see by
    looking at the site.

    NEVER FAILS THE BUILD. A deploy that stops because its telemetry could not
    be written would be a far worse outcome than a dashboard with a stale
    timestamp, so every error here is a warning and the build carries on.
    """
    try:
        info = {
            # Taken here rather than reusing main()'s `now`, which is stamped
            # before the fetch: the dashboard reads this as "when the site was
            # last rebuilt", and a value that predates data_read_at reads as a
            # build that finished before it started.
            "built_at": datetime.now(tz).isoformat(),
            "data_read_at": data_read_at.isoformat(),
            "commit": _commit_sha(),
            "season_id": ds.active_season().season_id,
            "counts": {
                "matches": len(ds.matches),
                "goals": len(ds.goals),
                # Clubs that get a hub page — the same set hubs.build_club_hubs
                # writes. Deliberately not "clubs entered this season": a crest
                # is missing from a page a reader can open, and the completed
                # Women's Premiership is still on the site. That makes this 142
                # rather than the 137 entered in the active season.
                "clubs_with_page": len(club_ids),
            },
            "clubs_missing_crest": _crest_report(ds, club_ids),
        }
        render._write(os.path.join(dist, "build-info.json"),
                      json.dumps(info, indent=2) + "\n")
    except Exception as err:                                  # noqa: BLE001
        print(f"WARNING: could not write build-info.json: {err}")


def main(argv):
    dist = os.path.join(ROOT, "docs")
    if "--dist" in argv:
        dist = os.path.abspath(argv[argv.index("--dist") + 1])
    snapshot = "--no-snapshot" not in argv
    allow_deletions = "--allow-deletions" in argv
    # Lets every page state its own og:url; a staging build resolves the same
    # URLs as production, which is what makes a parity diff meaningful.
    render.DIST_ROOT = dist

    tz = timezone(timedelta(hours=TZ_OFFSET_HOURS), TZ_LABEL)
    now = datetime.now(tz)
    updated = f"{now.day} {now.strftime('%B %Y, %H:%M')} {TZ_LABEL}"
    # "Today" for the by-date pages. The Malawi calendar day, not the runner's:
    # the site's whole clock is CAT (see TZ_OFFSET_HOURS).
    today = now.date().isoformat()

    # 1. Fetch + validate. Any error aborts before a single page is written,
    # so a broken sheet can never produce a partial or wrong site.
    try:
        texts = dataset.fetch_all()
        nt_texts = dataset.fetch_nt_all()
        # The moment this build saw the database. The ops dashboard compares it
        # against matches.updated_at to answer "is there a saved result the site
        # has not shown yet?", so it is taken here — after the read, not at the
        # start of the job — or it would claim to have seen changes it missed.
        data_read_at = datetime.now(tz)
    except OSError as err:
        print(f"ERROR: could not fetch data: {err}", file=sys.stderr)
        return 1
    ds, errors = validate.validate(texts, allow_deletions=allow_deletions,
                                   nt_texts=nt_texts)
    if errors:
        print(f"VALIDATION FAILED — {len(errors)} error(s):", file=sys.stderr)
        for e in errors:
            print(f"  ERROR: {e}", file=sys.stderr)
        return 1

    # 2. Snapshot the validated fetch (git history of data/canonical/ is the
    # audit log; also the drift baseline for the next build).
    if snapshot:
        validate.write_snapshot(texts, nt_texts=nt_texts)

    # 3. Search asset versions. Both have to be known before the first page is
    # rendered, because every page embeds the versioned URLs. The index version
    # hashes the fetched CSVs rather than the finished index, which is what
    # makes it available this early (see search.index_version).
    render.SEARCH_INDEX_VERSION = search.index_version(texts, nt_texts)
    render.SEARCH_JS_VERSION = render.file_version(
        os.path.join(STATIC, "search.js"))
    # The strip above every page's search bar: the Derby race, then Know Your
    # Flames' winners (events.banner). Set before the first page renders,
    # like the two versions above, because every page carries it.
    render.BANNER = lambda prefix: events.banner(prefix, now)

    # 4. Render.
    if not render.FEEDBACK_URL:
        print("WARNING: render.FEEDBACK_URL is unset; the footer ships without "
              "its 'Send us a message' line (better than a dead link).")
    os.makedirs(dist, exist_ok=True)
    render.copy_static_tree(STATIC, dist)
    _write_report_config(dist)
    render._write(os.path.join(dist, ".nojekyll"), "")
    # Custom domain for GitHub Pages; rewritten every build because the Pages
    # artifact deploy would otherwise drop it (see repo history).
    render._write(os.path.join(dist, "CNAME"), "everyleague.co\n")

    # Parsed here rather than beside the national-team page it feeds, because
    # player_page_ids needs it and the leagues below need THAT: a team sheet
    # links a name only when a page was written for it, and a league renders
    # before any of those pages exist.
    nt_data = nt.parse_all(nt_texts)
    # Exactly the players hubs.build_player_pages will write a page for, and
    # for the same reason club_hub_ids exists further down: an unused
    # substitute is on the team sheet but has not PLAYED, so they earn no page
    # — and without this every bench name on every sheet is a 404.
    player_pages = hubs.player_page_ids(ds, ntd=nt_data)
    # And the officials, for the same reason and from the same kind of
    # function: a referee's name under a result links only where a page was
    # written, and every one of those links is rendered before the pages are.
    official_pages = officials.official_page_ids(ds)
    # And the matches, for the same reason again: every list of matches on
    # the site — a day, a results tab, a club — links a score to its page,
    # and all of them are rendered before match_page writes a single one.
    # The national teams' are in the same set under their own "nt-" keys
    # (nt_match_page), so every one of those lists links them for free.
    match_pages = (match_page.match_page_ids(ds)
                   | nt_match_page.page_ids(nt_data))

    # Past seasons (adapt.archive_competition_seasons is the single source)
    # and the picker that reaches them, from the current table and from each
    # other. Hrefs are relative to the page's own directory: the current
    # season is /<slug>/, a past one /<slug>/<season>/.
    archives = {}
    for acs in adapt.archive_competition_seasons(ds):
        archives.setdefault(acs.competition_id, []).append(acs)

    def label_of(c):
        return adapt.short_season_label(ds.seasons[c.season_id].label)

    def season_links(cs, current):
        past = archives.get(cs.competition_id, [])
        if not past:
            return None
        here = cs.season_id
        up = "" if here == current.season_id else "../"
        links = [(label_of(current), up or "./", here == current.season_id)]
        links += [(label_of(a),
                   f"{up}{adapt.season_slug(ds.seasons[a.season_id].label)}/",
                   a.season_id == here) for a in past]
        return links

    leagues = []
    standings_by_slug = {}
    parts = []
    current_by_comp = {}
    for cs in adapt.current_competition_seasons(ds):
        current_by_comp[cs.competition_id] = cs
        league, rows, n_played = _build_league(ds, cs, dist, updated,
                                              player_pages, official_pages,
                                              match_pages,
                                              season_links=season_links(cs, cs))
        leagues.append(league)
        standings_by_slug[league.slug] = rows
        parts.append(f"{league.slug}: {len(league.teams)} teams, {n_played} results")

    # The national teams (nt_* tabs): their own schema, a page each. Built
    # before the landing page, which needs each one's current competition for
    # its card meta. Parsed once here because the daily match pages need every
    # nt team's matches, not just the ones nt_page renders. A page in PAGES
    # whose team has no nt_teams row is simply not built.
    national = {p.team_code: nt.team_data(nt_data, p.team_code,
                                          registry_name=ds.registry_name)
                for p in nt_page.PAGES if p.team_code in nt_data.nt_teams}
    scorchers = national.get(nt_page.SCORCHERS.team_code)
    # Club hubs exist for every club with a team in a built league — the same
    # set hubs.build_club_hubs writes — so squad club links only point at one
    # of those.
    club_hub_ids = {tv.club_id for league in leagues
                    for tv in league.teams.values() if tv.club_id}

    # Past seasons, after the current ones: which clubs have a hub is only
    # known once those are built, and an archive links a team to its hub only
    # where there is one (Wizards FC last played the Super League in 2017).
    archived = []       # [(league, season_slug, rows)], for the club hubs
    n_archive = 0
    for comp_id, past in archives.items():
        current = current_by_comp.get(comp_id)
        if current is None:
            continue
        for acs in past:
            league, rows, _n = _build_league(
                ds, acs, dist, updated, season_links=season_links(acs, current),
                archive_hub_ids=club_hub_ids)
            archived.append(
                (league, adapt.season_slug(ds.seasons[acs.season_id].label), rows))
            n_archive += 1
    for team_data in national.values():
        nt_page.build_page(dist, TEMPLATES, STATIC, team_data, ds, updated,
                           club_hub_ids=club_hub_ids,
                           player_page_ids=player_pages,
                           match_pages=match_pages)

    # The by-date view. Collected before the homepage, which IS today's page
    # of it, and reused when the dated pages themselves are written below.
    days = matches_page.collect(ds, nt_data)
    matches_page.set_versions(STATIC)
    nt_metas = {code: nt_page.landing_meta(td) for code, td in national.items()}
    categories = _landing_categories(ds, leagues, nt_metas)

    # The homepage carousel (0030). Its photos are fetched before the page is
    # written because the markup names their local filenames; a card whose
    # photo could not be brought local still renders, pointing at the bucket.
    # `now` drops a card past its live_until (0077): an approved round-up
    # takes itself off on Thursday night, at the 00:01 CAT build.
    live_cards = ds.live_trending(now)
    if len(live_cards) > trending.COMFORTABLE_LIVE:
        print(f"WARNING: {len(live_cards)} trending cards are live. Every one "
              f"is a photo on the homepage; {trending.COMFORTABLE_LIVE} or "
              f"fewer keeps it light. Archive the older ones in /report.")
    trending_html = trending.carousel(live_cards,
                                      _trending_images(live_cards, dist))

    _write_landing(dist, ds, updated, days, today, categories, club_hub_ids,
                   scorchers=scorchers,
                   trending_html=trending_html, match_pages=match_pages)

    # Cross-competition pages: club hubs and player pages.
    n_clubs = hubs.build_club_hubs(
        dist, TEMPLATES, STATIC, ds, leagues, standings_by_slug, updated,
        official_pages=official_pages, match_pages=match_pages,
        archived=archived)
    n_players = hubs.build_player_pages(dist, TEMPLATES, STATIC, ds, updated,
                                        club_hub_ids=club_hub_ids, ntd=nt_data,
                                        match_pages=match_pages)
    n_officials = officials.build_official_pages(
        dist, TEMPLATES, STATIC, ds, updated)
    # The link-preview cards (og_card.py). Written before the pages because
    # each page's <head> names its card.
    match_cards = og_card.build_cards(dist, STATIC, ds, match_pages, ntd=nt_data)
    n_matches = match_page.build_pages(
        dist, TEMPLATES, STATIC, ds, leagues, standings_by_slug, updated,
        club_hub_ids=club_hub_ids, player_pages=player_pages,
        official_pages=official_pages, page_ids=match_pages,
        cards=match_cards)
    n_matches += nt_match_page.build_pages(
        dist, TEMPLATES, STATIC, list(national.values()), updated,
        player_pages=player_pages, page_ids=match_pages, cards=match_cards)

    # The by-date pages, written after the club hubs they link into.
    n_day_pages, n_match_dates = matches_page.build_pages(
        dist, TEMPLATES, STATIC, ds, updated, today, nt_data=nt_data,
        club_hub_ids=club_hub_ids, tz_offset_hours=TZ_OFFSET_HOURS, days=days,
        leagues_html=_leagues_nav(categories, prefix="../"), nav_js=_NAV_JS,
        match_pages=match_pages)

    # Site search: the index every page's bar fetches, plus the /search/ page
    # the bar's form submits to. Built last because the index covers the club
    # hubs and player pages written just above.
    n_search = search.write_index(dist, ds, leagues,
                                  national=list(national.values()), ntd=nt_data,
                                  hidden=HIDDEN_ON_LANDING)
    search.build_page(dist, TEMPLATES, STATIC, updated)
    quiz_ep = _quiz_endpoint()
    quiz.build_page(dist, css_ver=render.css_version(STATIC),
                    fl=flags.Flags(STATIC), updated=updated, now=now,
                    **quiz_ep)
    # /derby/ (0072): the same PostgREST base and publishable key. The
    # banner points here from 18 Nov (derby.ANNOUNCED).
    derby.build_page(dist, css_ver=render.css_version(STATIC),
                     fl=flags.Flags(STATIC), updated=updated, now=now,
                     rpc_base=quiz_ep.get("rpc_url", "").rsplit("/", 1)[0],
                     key=quiz_ep.get("key", ""))
    events.build_page(dist, css_ver=render.css_version(STATIC),
                      fl=flags.Flags(STATIC), updated=updated, now=now)

    # The homepage suggestions (0077) for #/trending to approve. After the
    # match cards, because a suggestion about a match borrows its card as the
    # photo. Written on every build, so the list follows the results in.
    n_suggested = _write_suggestions(dist, ds, leagues, today, now,
                                     match_pages, player_pages, match_cards)

    # Written last: club_hub_ids is only known once the leagues are built, and
    # the file should describe a build that actually finished.
    _write_build_info(dist, ds, club_hub_ids, data_read_at, tz)

    print(f"Built {dist}/  " + " | ".join(parts)
          + (f" | {n_archive} past seasons" if n_archive else "")
          + (f" | {len(live_cards)} trending" if live_cards else "")
          + (f" | {n_suggested} suggested" if n_suggested else "")
          + f" | {n_clubs} club hubs | {n_players} player pages"
          + f" | {n_matches} match pages ({len(match_cards)} with a card)"
          + (f" | {n_officials} official pages" if n_officials else "")
          + "".join(f" | {nt_page.page_for(code).slug}: {len(td.results)}"
                    f" results, {len(td.fixtures)} fixtures"
                    for code, td in national.items())
          + f" | {matches_page.SLUG}: {n_day_pages} pages,"
          + f" {n_match_dates} match dates"
          + f" | search: {n_search} records")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
