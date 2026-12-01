"""Rendering layer: turn computed data into static HTML pages."""

from datetime import datetime, timezone
from html import escape
import hashlib
import os
import shutil

# This module has been import-free apart from the standard library. Three
# additions, all of them data-model facts rather than layers: `lineups` is the
# team-sheet markup the national-team page and this one now share, `dataset`
# supplies the reserved unknown-player id — the one player_id that must never
# become a link, because no page is written for it — and `standings` says how
# a set of rows is cut into tables, so a clustered competition is split the
# same way here as on the season overview.
from . import dataset, lineups, standings

# ── Site identity / link previews ────────────────────────────────────────────

SITE_URL = "https://everyleague.co"          # matches the CNAME build.py writes
SITE_NAME = "Everyleague"
SITE_DESCRIPTION = (
    "Fixtures, results and tables across Malawian football — top flight to "
    "regional divisions, women’s, youth and the Scorchers."
)
# Absolute by requirement: WhatsApp, Slack, iMessage and Facebook all refuse a
# relative og:image. Regenerate with scripts/make_og_image.py.
OG_IMAGE = f"{SITE_URL}/og-image.png"

# Where the build is writing, so a page can name its own absolute og:url — the
# renderers only ever see a relative "../" prefix. build.py sets this once, and
# _write resolves the placeholder below against it; if it is never set the
# og:url tag is simply dropped rather than shipped half-formed.
DIST_ROOT = ""
_OG_URL_TOKEN = "{{OG_URL}}"


def social_meta(title: str, url: str = "", image: str = "",
                image_alt: str = "", description: str = "") -> str:
    """Open Graph + Twitter tags, so a shared link previews as a card.

    Without these a chat client has nothing to show but the bare domain — it
    does not fall back to <title>. `title` is the raw (unescaped) page title.

    `url` is the page's own absolute URL. Callers that know it pass it; the
    rest leave it and _write fills it in from the path it writes to, because
    that is the only place the output path is known.

    `image` replaces the site card with a page's own (absolute, like OG_IMAGE,
    and 1200x630 — the size tags below are not per-image). Only a match page
    has one, and only near match day (og_card.py); everything else, and every
    match page without one, keeps the site card.

    `description` replaces the site's one-line description; only the quiz
    page has its own, because its preview is the invitation.
    """
    t, d = escape(title), escape(description or SITE_DESCRIPTION)
    img = escape(image) or OG_IMAGE
    alt = (escape(image_alt) if image else
           f"{SITE_NAME} — every league, every level")
    tags = [
        f'<meta name="description" content="{d}">',
        f'<meta property="og:site_name" content="{SITE_NAME}">',
        '<meta property="og:type" content="website">',
        f'<meta property="og:title" content="{t}">',
        f'<meta property="og:description" content="{d}">',
        f'<meta property="og:image" content="{img}">',
        '<meta property="og:image:width" content="1200">',
        '<meta property="og:image:height" content="630">',
        f'<meta property="og:image:alt" content="{alt}">',
        '<meta name="twitter:card" content="summary_large_image">',
        f'<meta name="twitter:title" content="{t}">',
        f'<meta name="twitter:description" content="{d}">',
        f'<meta name="twitter:image" content="{img}">',
    ]
    tags.insert(3, f'<meta property="og:url" content="{escape(url) or _OG_URL_TOKEN}">')
    return "\n".join(tags)


# ── Site footer ──────────────────────────────────────────────────────────────

# Where "Send us a message" points. Set this empty to pull the contact line
# from the footer entirely — better than shipping a dead link — and the build
# warns that it did. Every page picks up a change here on the next build.
FEEDBACK_URL = "https://forms.gle/51iV85AcdS4XJNa8A"

# When this build ran, for the footer's "Updated N minutes ago". Read at import
# so it needs no plumbing through every renderer; a build takes seconds, which
# is well inside the resolution of a relative stamp. The absolute stamp each
# page already carries stays the visible fallback when JS is off.
BUILD_ISO = datetime.now(timezone.utc).replace(microsecond=0).isoformat()

_FOOTER_JS = """
(function(){
  var el=document.querySelector('.ft-updated[datetime]');
  if(!el) return;
  var then=Date.parse(el.getAttribute('datetime'));
  if(isNaN(then)) return;               // leave the absolute stamp in place
  var secs=Math.floor((Date.now()-then)/1000);
  var out;
  if(secs<60){ out='just now'; }
  else {
    var mins=Math.floor(secs/60);
    if(mins<60){ out=mins+' minute'+(mins===1?'':'s')+' ago'; }
    else {
      var hrs=Math.floor(mins/60);
      if(hrs<24){ out=hrs+' hour'+(hrs===1?'':'s')+' ago'; }
      else { var days=Math.floor(hrs/24); out=days+' day'+(days===1?'':'s')+' ago'; }
    }
  }
  el.textContent='Updated '+out;
})();
"""


def footer(updated: str, prefix: str = "") -> str:
    """The site-wide footer. Same markup on every page, landing included.

    `updated` is the absolute build stamp ("31 July 2026, 10:35 CAT"); it is
    what a visitor without JS sees, and stays as the <time> title either way.
    `prefix` is the page's depth prefix, for the link to /events/.
    """
    contact = ""
    if FEEDBACK_URL:
        contact = (
            '<p class="ft-contact">Spot an error or want to contribute? '
            f'<a class="ft-link" href="{escape(FEEDBACK_URL)}" target="_blank" '
            'rel="noopener">Send us a message</a></p>'
        )
    stamp = escape(updated)
    return (
        '<footer class="site-footer">'
        '<p class="ft-meta">'
        f'<time class="ft-updated" datetime="{BUILD_ISO}" title="{stamp}">'
        f"Updated {stamp}</time>"
        '<span class="ft-sep" aria-hidden="true">&middot;</span>'
        "<span>Community-maintained data</span>"
        "</p>"
        '<p class="ft-about">Everyleague is an independent, community-built '
        "football results platform.</p>"
        f'<p class="ft-contact"><a class="ft-link" href="{escape(prefix)}events/">'
        "Quizzes, prizes and winners</a></p>"
        f"{contact}"
        "</footer>"
        f"<script>{_FOOTER_JS}</script>"
    )


# ── Site search ──────────────────────────────────────────────────────────────
# Both are set once by build.main(); the widget is emitted by five different
# renderers and threading two version strings through all of their signatures
# would be noise. Same pattern as BUILD_ISO above.
SEARCH_INDEX_VERSION = ""    # search.index_version(texts) — busts the JSON URL
# A site-wide strip above the search bar, `(css_prefix) -> html`, or None. The
# search bar is the one piece of chrome every page carries, so a banner set
# here reaches every page without six renderers learning about it. Set by
# build.main; today it is events.banner (the Derby race, then Know Your
# Flames' winners).
BANNER = None
SEARCH_JS_VERSION = ""       # file_version(static/search.js) — busts the script

# Two placeholders, because the descriptive one does not fit a phone. Measured
# at the shipped font: the long form needs ~273px of input width, which a
# 360px-wide screen does not have (~254px), so it was being cut mid-word to
# "…competitio". The short form needs ~181px and fits down to 320px.
# The short one ships in the HTML, so it is what a no-JS visitor sees and what
# renders before search.js runs; search.js swaps in the long one when the
# viewport is wide enough. The aria-label always carries the full description —
# it has no width to run out of.
SEARCH_PLACEHOLDER = "Search teams, players, competitions"
SEARCH_PLACEHOLDER_SHORT = "Search teams or players"
# Conservative: at 430px the long form has ~50px of headroom for font-metric
# differences across devices. At 390px it would have ~11px, which is not enough.
SEARCH_PLACEHOLDER_MIN_WIDTH = 430


def search_widget(css_prefix: str, variant: str = "bar") -> str:
    """The search bar, sized for `variant` ("bar" in page chrome, "hero" big).

    It is a real <form method="get" action="search/">, so the phone keyboard's
    Go button reaches /search/?q=… with no JavaScript at all — and keeps
    working in the window before search.js has loaded. search.js only
    intercepts the submit to answer instantly instead of navigating.

    `css_prefix` is the page's depth prefix ("", "../", "../../"): the index
    URL, the script and the form target all have to resolve from wherever the
    page happens to sit.
    """
    p = escape(css_prefix)
    idx = f"{p}search-index.json"
    if SEARCH_INDEX_VERSION:
        idx += f"?v={SEARCH_INDEX_VERSION}"
    js = f"{p}search.js"
    if SEARCH_JS_VERSION:
        js += f"?v={SEARCH_JS_VERSION}"
    cls = "site-search" + (" site-search-hero" if variant == "hero" else "")
    strip = BANNER(css_prefix) if BANNER and variant == "bar" else ""
    return (
        strip +
        f'<div class="{cls}" data-search data-search-index="{idx}" '
        f'data-search-prefix="{p}">'
        f'<form class="ss-form" action="{p}search/" method="get" role="search">'
        '<span class="ss-icon" aria-hidden="true">&#x1F50D;</span>'
        '<input class="ss-input" type="search" name="q" '
        f'placeholder="{escape(SEARCH_PLACEHOLDER_SHORT)}" '
        f'data-ss-placeholder="{escape(SEARCH_PLACEHOLDER)}" '
        f'data-ss-placeholder-min="{SEARCH_PLACEHOLDER_MIN_WIDTH}" '
        f'aria-label="{escape(SEARCH_PLACEHOLDER)}" '
        # 16px minimum (see style.css) or iOS zooms the page on focus.
        'autocomplete="off" autocorrect="off" autocapitalize="off" '
        'spellcheck="false" inputmode="search" enterkeyhint="search" '
        'role="combobox" aria-expanded="false" aria-autocomplete="list" '
        'aria-controls="ss-listbox" aria-haspopup="listbox">'
        '<button class="ss-clear" type="button" hidden '
        'aria-label="Clear search">&#x2715;</button>'
        "</form>"
        '<div class="ss-panel" id="ss-listbox" role="listbox" '
        f'aria-label="{escape(SEARCH_PLACEHOLDER)}" hidden></div>'
        '<p class="ss-status" role="status" aria-live="polite"></p>'
        f'<script defer src="{js}"></script>'
        "</div>"
    )


NAV_ITEMS = (
    ("index.html", "Standings"),
    ("results.html", "Matches"),
    ("overview.html", "Season Overview"),
)

# Cup pages: the bracket replaces standings as the front page, and there is
# no Season Overview (position-over-time is meaningless in a knockout).
CUP_NAV_ITEMS = (
    ("index.html", "Bracket"),
    ("results.html", "Matches"),
)

# Glyph + CSS modifier for the position-change arrow in the standings table.
# up = slanted top-right, down = slanted bottom-right, same = sideways.
_ARROW = {
    "up": ("v2-arrow-up", "&#x2197;"),
    "down": ("v2-arrow-down", "&#x2198;"),
    "same": ("v2-arrow-same", "&#x2192;"),
}

# Distinct line colours for the season-overview chart, assigned by final rank.
_PALETTE = (
    "#e6194B", "#3cb44b", "#4363d8", "#f58231", "#911eb4",
    "#1abc9c", "#f032e6", "#9A6324", "#469990", "#808000",
    "#e67e22", "#000075", "#7f8c8d", "#800000", "#2c3e50",
    "#d81b60", "#00897b", "#c0392b", "#8e44ad", "#27ae60",
)


# Logos are stored full-size in static/logos/ so you can drop in whatever you
# find; the build downscales them so pages stay light. Caps are generous enough
# for retina at the largest on-page size (hero league logo ~88px, crests ~54px).
_LOGO_MAX_PX = {"clubs": 128, "leagues": 256}
_LOGO_MAX_DEFAULT = 256


def copy_static_tree(static_dir, dist):
    """Copy static_dir -> dist, downscaling raster logos to keep pages light.

    Everything except logos/ is copied verbatim. PNG logos are shrunk to a sane
    cap with Pillow; if Pillow isn't installed they're copied as-is (with a
    warning) so the build never hard-fails on a missing optional dependency.
    """
    shutil.copytree(
        static_dir, dist, dirs_exist_ok=True,
        ignore=shutil.ignore_patterns(".DS_Store", "logos"),
    )
    _copy_logos(os.path.join(static_dir, "logos"), os.path.join(dist, "logos"))


def _copy_logos(src_root, dst_root):
    if not os.path.isdir(src_root):
        return
    try:
        from PIL import Image
    except ImportError:
        Image = None
        print(
            "WARNING: Pillow not installed; copying logos at full size "
            "(run 'pip install -r requirements.txt' to enable downscaling).",
        )

    for dirpath, _dirs, files in os.walk(src_root):
        rel = os.path.relpath(dirpath, src_root)
        out_dir = dst_root if rel == "." else os.path.join(dst_root, rel)
        os.makedirs(out_dir, exist_ok=True)
        subdir = "" if rel == "." else rel.split(os.sep)[0]
        max_px = _LOGO_MAX_PX.get(subdir, _LOGO_MAX_DEFAULT)
        for fname in files:
            if fname == ".DS_Store":
                continue
            src = os.path.join(dirpath, fname)
            dst = os.path.join(out_dir, fname)
            if Image is not None and fname.lower().endswith(".png"):
                _downscale_png(Image, src, dst, max_px)
            else:
                shutil.copy(src, dst)


def _downscale_png(Image, src, dst, max_px):
    """Write a copy of src capped at max_px on its longest side (never upscaled)."""
    with Image.open(src) as im:
        im = im.convert("RGBA")
        im.thumbnail((max_px, max_px), Image.LANCZOS)
        im.save(dst, "PNG", optimize=True)


def file_version(path):
    """Short content hash of a static asset, used to cache-bust its URL.

    GitHub Pages serves assets with a 10-minute cache, so without a versioned
    URL a returning visitor sees a stale file after every change. The hash
    changes only when the file changes, so caching still works between deploys.
    A missing file yields "" — the URL then ships unversioned rather than
    breaking the build.
    """
    try:
        with open(path, "rb") as fh:
            return hashlib.md5(fh.read()).hexdigest()[:8]
    except OSError:
        return ""


def css_version(static_dir):
    """Short content hash of style.css (see file_version)."""
    return file_version(os.path.join(static_dir, "style.css"))


def _logo_finder(static_dir, css_prefix, subdir):
    """Return f(key) -> web URL for static/logos/<subdir>/<key>.(svg|png), or None.

    Existence is checked against the source static dir at build time, so a club
    or league without an image simply renders nothing — no broken-image icons.
    SVG is preferred over PNG when both are present.
    """
    base = os.path.join(static_dir, "logos", subdir)

    def find(key):
        for ext in (".svg", ".png"):
            if os.path.exists(os.path.join(base, key + ext)):
                return f"{css_prefix}logos/{subdir}/{key}{ext}"
        return None

    return find


def _crest_img(url, extra_cls=""):
    """An <img> for a club crest, or empty string when there's no logo."""
    if not url:
        return ""
    cls = f"club-crest {extra_cls}".strip()
    return f'<img class="{cls}" src="{escape(url)}" alt="" loading="lazy">'


def _read(path):
    with open(path, encoding="utf-8") as fh:
        return fh.read()


def canonical_url(path):
    """The public URL of an output file, or "" if it isn't under DIST_ROOT.

    Directory indexes lose the "index.html" so the URL matches the one people
    actually share (…/bdu16/, not …/bdu16/index.html); a scraper that sees a
    different og:url than the link it followed can decide the tags aren't for
    that page.
    """
    if not DIST_ROOT:
        return ""
    rel = os.path.relpath(path, DIST_ROOT).replace(os.sep, "/")
    if rel.startswith(".."):
        return ""
    if rel == "index.html":
        rel = ""
    elif rel.endswith("/index.html"):
        rel = rel[: -len("index.html")]
    return f"{SITE_URL}/{rel}"


def _write(path, text):
    if _OG_URL_TOKEN in text:
        url = canonical_url(path)
        text = (text.replace(_OG_URL_TOKEN, escape(url)) if url else
                text.replace(
                    f'<meta property="og:url" content="{_OG_URL_TOKEN}">\n', ""))
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text)


def _format_date(iso):
    # Blank when the sheet records no date (matchday-only leagues); callers show
    # nothing rather than a placeholder.
    if not iso:
        return ""
    dt = datetime.strptime(iso, "%Y-%m-%d")
    # Avoid platform-specific %-d so it builds on Linux, macOS and Windows.
    return f"{dt.day} {dt.strftime('%b %Y')}"


def _nav(active, items=NAV_ITEMS):
    out = []
    for href, label in items:
        cls = ' class="active"' if href == active else ""
        out.append(f'<a href="{href}"{cls}>{escape(label)}</a>')
    return "\n".join(out)


def _form_cell(results):
    """Render up to five W/D/L badges, oldest on the left, newest on the right."""
    if not results:
        return '<span class="v2-form-empty">&ndash;</span>'
    return "".join(
        f'<span class="v2-form-badge v2-form-{r.lower()}">{r}</span>' for r in results
    )


# ── Goalscorers (Super League only) ───────────────────────────────────────────
# Every helper below no-ops to "" when there are no goals, so the other leagues
# (which never supply goal data) render exactly as before.

def _scorers_block(match, goals_by_match):
    """Two-column home/away scorer block under one match result, or "" if none.

    Home scorers sit left, away scorers right; each line is already minute-sorted
    by the caller.
    """
    if not goals_by_match or match.match_id is None:
        return ""
    gs = goals_by_match.get(match.match_id)
    if not gs:
        return ""
    home = [g for g in gs if g.team_code == match.home_code]
    away = [g for g in gs if g.team_code == match.away_code]
    if not home and not away:
        return ""

    def column(side, side_cls):
        lines = "".join(
            f'<span class="v2-ms-line">{escape(g.annotation)}</span>' for g in side
        )
        return f'<div class="v2-ms-{side_cls}">{lines}</div>'

    return (
        '<div class="v2-match-scorers">'
        f'{column(home, "home")}{column(away, "away")}'
        "</div>"
    )


def player_href_for(prefix="../", page_ids=None):
    """A `player_id -> URL` callback for src/lineups.py, at a given depth.

    Most pages that show a team sheet sit one level down (`/sl/results.html`,
    `/clubs/X.html`); the per-league club pages sit two (`/sl/clubs/X.html`).

    `page_ids` is hubs.player_page_ids — the set a page was actually written
    for. It matters because a team sheet names people who did NOT play: an
    unused substitute is on the bench, earns no appearance and therefore no
    page, and linking them anyway is four 404s per sheet. Omitting it links
    every non-blank id, which is right only where every id is known to have
    one.
    """
    def href(player_id: str) -> str:
        if not player_id or player_id == dataset.UNKNOWN_PLAYER_ID:
            return ""
        if page_ids is not None and player_id not in page_ids:
            return ""
        return f"{prefix}players/{player_id}.html"
    return href


def official_href_for(prefix="../", page_ids=None):
    """An `official_id -> URL` callback, the referee's counterpart of the above.

    `page_ids` is officials.official_page_ids — the set a page was written for.
    An official is in the registry the moment a reporter taps their name, and
    they earn a page as soon as they are named on a match, so the two sets are
    nearly identical; passing it anyway is what stops the near from becoming a
    404.
    """
    def href(official_id: str) -> str:
        if not official_id:
            return ""
        if page_ids is not None and official_id not in page_ids:
            return ""
        return f"{prefix}officials/{official_id}.html"
    return href


def match_href_for(prefix="../", page_ids=None):
    """A `match_id -> URL` callback for /match/{match_id}.html, at a depth.

    `page_ids` is match_page.match_page_ids — the set a page was written for.
    Every list of matches on the site is rendered before those pages are, so
    this is the only thing standing between a score and a 404; a callback
    with no set links nothing, because a guess here is exactly that.
    """
    def href(match_id) -> str:
        if not match_id or page_ids is None or match_id not in page_ids:
            return ""
        return f"{prefix}match/{match_id}.html"
    return href


_player_href = player_href_for()


def _player_link(name, player_id):
    """Scorer name linked to its player page, or plain text without an id."""
    if player_id:
        return (f'<a class="club-link" href="../players/{escape(player_id)}.html">'
                f'{escape(name)}</a>')
    return escape(name)


def _scorers_table(top_scorers, own_goal_total, teams, crest=None, more_scorers=None):
    """The overall Top Scorers table (Rank/Player/Team/Goals + Own Goals row).

    Reuses the league-table classes (`v2-standings`) so it inherits the page's
    existing table styling, with a few scr-* classes for alignment.

    `more_scorers` (list of (goals, num_players)) adds a summarised line per tier
    below the cutoff — e.g. "16 other scorers" with 1 in the goals column — so the
    reader knows how many further scorers there are without listing them.
    """
    crest = crest or (lambda code: None)
    if not top_scorers and not own_goal_total:
        return ""
    outer, table_cls, title_cls = "v2-table-outer", "v2-standings scorers-table", "v2-sec-title"
    head = ("#", "PLAYER", "TEAM", "GOALS")

    body = []
    for t in top_scorers:
        team_name = teams[t.team_code].name if t.team_code in teams else t.team_code
        team_c = _crest_img(crest(t.team_code), "crest-pre")
        player = _player_link(t.player_name, getattr(t, "player_id", ""))
        body.append(
            "<tr>"
            f'<td class="scr-rank">{t.rank}</td>'
            f'<td class="scr-player">{player}</td>'
            f'<td class="scr-team">{team_c}{escape(team_name)}</td>'
            f'<td class="scr-goals">{t.goals}</td>'
            "</tr>"
        )
    for g, num in (more_scorers or []):
        label = f"{num} other scorer{'s' if num != 1 else ''}"
        body.append(
            '<tr class="scr-more-row">'
            '<td class="scr-rank"></td>'
            f'<td class="scr-player">{label}</td>'
            '<td class="scr-team"></td>'
            f'<td class="scr-goals">{g}</td>'
            "</tr>"
        )
    if own_goal_total:
        body.append(
            '<tr class="scr-og-row">'
            '<td class="scr-rank"></td>'
            '<td class="scr-player">Own Goals</td>'
            '<td class="scr-team"></td>'
            f'<td class="scr-goals">{own_goal_total}</td>'
            "</tr>"
        )
    return (
        f'<h3 class="{title_cls}">Top Scorers</h3>'
        f'<div class="{outer}">'
        f'<table class="{table_cls}">'
        "<thead><tr>"
        f'<th class="scr-th-rank">{head[0]}</th>'
        f'<th class="scr-th-player">{head[1]}</th>'
        f'<th class="scr-th-team">{head[2]}</th>'
        f'<th class="scr-th-goals">{head[3]}</th>'
        "</tr></thead>"
        f"<tbody>{''.join(body)}</tbody>"
        "</table></div>"
    )


def _team_scorers_section(team_scorers, crest=None):
    """Compact per-team top-3 cards below the overall table (own goals excluded)."""
    crest = crest or (lambda code: None)
    if not team_scorers:
        return ""
    title_cls = "v2-sec-title"
    cards = []
    for code, name, players in team_scorers:
        items = "".join(
            f'<li class="ts-item"><span class="ts-name">'
            f'{_player_link(entry[0], entry[2] if len(entry) > 2 else "")}</span>'
            f'<span class="ts-goals">{entry[1]}</span></li>'
            for entry in players
        )
        team_c = _crest_img(crest(code), "ts-crest")
        cards.append(
            f'<div class="ts-card"><h4 class="ts-team">{team_c}{escape(name)}</h4>'
            f'<ul class="ts-list">{items}</ul></div>'
        )
    return (
        f'<h3 class="{title_cls}">Top Scorers by Team</h3>'
        f'<div class="ts-grid">{"".join(cards)}</div>'
    )


# Number of teams relegated from the bottom of each league's table. Leagues
# not listed here have no relegation zone. National Division League also
# promotes its top 3 (see NDL_PROMOTION_SPOTS) so 2nd/3rd get a lighter green
# than the outright leader.
RELEGATION_SPOTS = {"sl": 3, "ndl": 4}
NDL_PROMOTION_SPOTS = 3


def _group_chips(labels):
    """Chip text per group label — the part that actually distinguishes them.

    Four chips reading "Cluster A"…"Cluster D" push each other off a 390px
    strip and repeat a word the heading above already says. When every label
    starts with the same word, the chip is what is left after it ("A"); when
    they do not, it is the whole label, because then the whole label is the
    distinguishing part.
    """
    parts = [label.split() for label in labels]
    if len(labels) > 1 and all(len(p) > 1 for p in parts):
        firsts = {p[0].lower() for p in parts}
        if len(firsts) == 1:
            return {label: " ".join(p[1:]) for label, p in zip(labels, parts)}
    return {label: label for label in labels}


def season_nav(links, filename="index.html", past="Past seasons",
               change="Change season", label="Seasons"):
    """The season picker: one button under the league name that opens a grid
    of every season this competition has a table for.

    `links` is [(label, directory href, is_current)] relative to the page's
    own directory, newest first, the competition's live season first;
    `filename` is the page being written, so switching season from the
    Matches tab lands on that season's Matches tab. Nothing at all for a
    competition with one season — a picker with one choice is a label
    pretending to be a control.

    It was a row of every season as a pill, which read as ten buttons of
    equal weight and gets worse with every season backfilled (2006 would
    make it twenty). The hero already says which season is on screen, so
    the button only has to say there are others: "Past seasons" on the live
    table, "Change season" on an old one, whose grid tags the live season
    "Now" so the way back is obvious. A <details>, so it opens with no
    script and is a link list to a screen reader; the open grid sits over
    the stats rather than pushing the page down.
    """
    if not links or len(links) < 2:
        return ""
    page = "" if filename == "index.html" else filename
    on_live = links[0][2]
    items = []
    for n, (label, base, current) in enumerate(links):
        text = escape(label) + (' <span class="v2-season-now">Now</span>' if n == 0 else "")
        if current:
            items.append(f'<span class="v2-season-opt is-current" '
                         f'aria-current="page">{text}</span>')
        else:
            items.append(f'<a class="v2-season-opt" '
                         f'href="{escape(base + page, quote=True)}">{text}</a>')
    # The wording is a parameter because a national team's pages are years,
    # not seasons (nt_page: "Past years").
    button = escape(past if on_live else change)
    return ('<details class="v2-seasons">'
            f'<summary class="v2-seasons-btn">{button}'
            '<span class="v2-seasons-caret" aria-hidden="true"></span></summary>'
            f'<nav class="v2-seasons-menu" aria-label="{escape(label, quote=True)}">'
            + "".join(items) + "</nav></details>")


def _standings_table(rows, form, changes, crest, club_hrefs, withdrawn,
                     adjustment_reasons, promotion_spots, relegation_spots,
                     footnotes):
    """One table body — the whole table for a league, one cluster's for a
    competition played in groups. Zones are read INSIDE the rows given: the
    bottom two of a cluster of eight are the bottom two, not rows 31 and 32 of
    a competition of thirty-two."""
    out = [
        '<div class="v2-table-outer">',
        '<table class="v2-standings">',
        "<thead><tr>",
        '<th class="v2-th-pos">POS</th>',
        '<th class="v2-th-team">TEAM</th>',
        # v2-hide-narrow is the phone's column budget, spelled out on the cells
        # rather than counted off in CSS. DIFF is deliberately not in it: it is
        # the number that breaks a tie on points, so a table without it cannot
        # be checked by the reader, and it is the cheapest of the five to keep.
        "<th>P</th>",
        '<th class="v2-hide-narrow">W</th>'
        '<th class="v2-hide-narrow">D</th>'
        '<th class="v2-hide-narrow">L</th>',
        '<th class="v2-hide-narrow">GOALS</th><th class="v2-th-gd">DIFF</th>',
        '<th class="v2-th-pts">PTS</th>',
        '<th class="v2-th-form">FORM</th>',
        "</tr></thead>",
        "<tbody>",
    ]
    total = len(rows)
    for s in rows:
        # The rank comes off the row (standings.Standing.position), never from
        # the loop counter: in a grouped competition the loop counter is a
        # position in a concatenation and nobody holds it.
        i = s.position
        gd = f"+{s.gd}" if s.gd > 0 else str(s.gd)
        tor = f"{s.gf}:{s.ga}"
        if i == 1:
            zone_cls = " v2-pos-leader"
        elif i <= promotion_spots:
            zone_cls = " v2-pos-promotion"
        elif relegation_spots and i > total - relegation_spots:
            zone_cls = " v2-pos-relegation"
        else:
            zone_cls = ""
        # No entry means no arrow at all: an archive's final table has no
        # "since last matchday" to point at (see build._build_league).
        change = changes.get(s.code)
        arrow = ""
        if change:
            arrow_cls, arrow_glyph = _ARROW[change]
            arrow = f'<span class="v2-arrow {arrow_cls}">{arrow_glyph}</span> '

        c = _crest_img(crest(s.code), "crest-pre")
        # Withdrawn/expelled entries stay in the table, struck through, with
        # a footnote; a non-zero points adjustment gets a marker + footnote.
        name_cls = "club-link v2-team-withdrawn" if s.code in withdrawn else "club-link"
        href = club_hrefs.get(s.code, f"clubs/{s.code}.html")
        if s.code in withdrawn:
            footnotes.append(f"{escape(s.name)}: {escape(withdrawn[s.code])}")
        adjustment = getattr(s, "adjustment", 0)
        pts = str(s.points)
        if adjustment:
            pts += '<span class="v2-pts-adj">*</span>'
            sign = "+" if adjustment > 0 else ""
            reason = adjustment_reasons.get(s.code, "")
            note = f"{escape(s.name)}: {sign}{adjustment} pts"
            if reason:
                note += f" ({escape(reason)})"
            footnotes.append("* " + note)
        out.append(
            f'<tr class="pos-{i}">'
            f'<td class="v2-pos{zone_cls}">{arrow}{i}.</td>'
            f'<td class="v2-team-name">'
            f'<a class="{name_cls}" href="{escape(href)}">{c}{escape(s.name)}</a></td>'
            f"<td>{s.played}</td>"
            f'<td class="v2-hide-narrow">{s.won}</td>'
            f'<td class="v2-hide-narrow">{s.drawn}</td>'
            f'<td class="v2-hide-narrow">{s.lost}</td>'
            f'<td class="v2-tor v2-hide-narrow">{tor}</td>'
            f'<td class="v2-gd">{gd}</td>'
            f'<td class="v2-pts">{pts}</td>'
            f'<td class="v2-form">{_form_cell(form.get(s.code, []))}</td>'
            "</tr>"
        )
    out += [
        "</tbody></table>",
        "</div>",  # /v2-table-outer
    ]
    return out


def render_standings(rows, season="", league_name="", total_goals=0, goals_per_game=0.0,
                     updated="", form=None, changes=None, crest=None, league_logo="",
                     league_slug="", promotion_spots=None, relegation_spots=None,
                     withdrawn=None, adjustment_reasons=None, club_hrefs=None,
                     seasons_html=""):
    # promotion/relegation spots come from competition_seasons in the new
    # schema; None falls back to the per-slug constants for old callers.
    # `withdrawn` maps code -> withdrawn|expelled; `adjustment_reasons` maps
    # code -> footnote text for a non-zero points adjustment. `club_hrefs`
    # maps code -> href (the club hub); default is the per-league club page.
    #
    # A competition played in clusters (entries."group", carried on every
    # Standing) renders one table per cluster, in group order, under a chip
    # strip that filters between them. The strip is the matchday pager's
    # bargain exactly: it ships hidden, JS reveals it (see templates/base.html),
    # and with no JS every cluster shows under its own heading — which is a
    # perfectly good page, just a longer one.
    form = form or {}
    changes = changes or {}
    withdrawn = withdrawn or {}
    adjustment_reasons = adjustment_reasons or {}
    club_hrefs = club_hrefs or {}
    crest = crest or (lambda code: None)
    gpg_str = f"{goals_per_game:.1f}" if total_goals > 0 else "0.0"
    v2 = [
        '<div class="v2-content">',
        '<div class="v2-hero">',
        f'<img class="v2-hero-logo" src="{escape(league_logo)}" alt="">' if league_logo else "",
        f'<p class="v2-season">SEASON {escape(season)}</p>',
        f'<h2 class="v2-league-name">{escape(league_name.upper())}</h2>',
        seasons_html,
        '<div class="v2-stats">',
        f'<div class="v2-stat">'
        f'<span class="v2-stat-num">{total_goals}</span>'
        f'<span class="v2-stat-label">GOALS</span>'
        f'</div>',
        f'<div class="v2-stat">'
        f'<span class="v2-stat-num">{gpg_str}</span>'
        f'<span class="v2-stat-label">GOALS/GAME</span>'
        f'</div>',
        "</div>",  # /v2-stats
        f'<p class="v2-updated">{escape(updated)}</p>' if updated else "",
        "</div>",  # /v2-hero
    ]
    if relegation_spots is None:
        relegation_spots = RELEGATION_SPOTS.get(league_slug, 0)
    if promotion_spots is None:
        promotion_spots = NDL_PROMOTION_SPOTS if league_slug == "ndl" else 0
    footnotes = []

    def table(subset):
        return _standings_table(
            subset, form, changes, crest, club_hrefs, withdrawn,
            adjustment_reasons, promotion_spots, relegation_spots, footnotes)

    tables = standings.by_group(rows)
    if standings.has_groups(rows):
        labels = [label for label, _ in tables]
        chips = _group_chips(labels)
        # "All" first, and the default: no cluster in this competition is the
        # one a reader is presumed to want, and a table that opens showing a
        # quarter of itself would hide three tables from anyone who never taps.
        v2.append('<div class="v2-md-pager v2-grp-pager" data-grp-pager hidden>')
        v2.append('<div class="v2-md-strip" data-grp-strip>')
        v2.append('<button type="button" class="v2-md-chip" data-grp-chip="">All</button>')
        for label in labels:
            v2.append(f'<button type="button" class="v2-md-chip" '
                      f'data-grp-chip="{escape(label, quote=True)}">'
                      f'{escape(chips[label] or label)}</button>')
        v2.append("</div>")  # /v2-md-strip
        v2.append("</div>")  # /v2-grp-pager
        for label, subset in tables:
            v2.append(f'<section class="v2-grp" data-grp="{escape(label, quote=True)}">')
            # An unlabelled group only ever appears beside labelled ones (see
            # standings.group_key), so it needs a heading of its own rather
            # than passing itself off as part of the cluster above it.
            v2.append(f'<h3 class="v2-grp-head">{escape(label or "Other teams")}</h3>')
            v2 += table(subset)
            v2.append("</section>")
    else:
        v2 += table(rows)

    if footnotes:
        notes = "".join(f'<li class="v2-footnote">{n}</li>' for n in footnotes)
        v2.append(f'<ul class="v2-footnotes">{notes}</ul>')
    v2.append("</div>")  # /v2-content

    return "\n".join(v2)


def _score_cell(m, href=""):
    """The RESULT cell + row modifier class for one match.

    Played (and awarded) matches show the score — with an asterisk when the
    result is unconfirmed. postponed/cancelled/abandoned show a status badge.
    Anything else is an upcoming fixture ("vs"). getattr defaults keep the
    old-schema Match objects working unchanged.

    `href` is the match's own page (match_href_for), and the score is the
    link: the names beside it already go to the clubs, and the score is the
    one thing in the row that is about the match rather than a side of it.
    """
    def cell(cls, inner):
        if href:
            inner = f'<a class="v2-res-link" href="{escape(href)}">{inner}</a>'
        return f'<td class="{cls}">{inner}</td>'

    if m.played:
        star = '<span class="v2-res-unconf">*</span>' if getattr(m, "unconfirmed", False) else ""
        # Knockout context — "(4–3 pens)" / "(AET)". Always "" on league
        # matches, so their pages keep rendering byte-identically.
        note = getattr(m, "score_note", "")
        note_html = f'<span class="v2-res-note">{escape(note)}</span>' if note else ""
        return cell("v2-res-score",
                    f"{m.home_goals}:{m.away_goals}{star}{note_html}"), ""
    badge = getattr(m, "status_badge", "")
    if badge:
        return (cell("v2-res-score v2-res-badge", escape(badge)),
                " v2-res-row-fixture")
    return cell("v2-res-score v2-res-vs", "vs"), " v2-res-row-fixture"


def _match_meta(m, date):
    """The caption line above a compact result: date · kickoff · venue · note.

    The kickoff sits next to the date because that is the pair a reader asks
    for together ("when is it on"). It is simply absent when the sheet has no
    kickoff for the match — an unannounced time shows nothing, never a
    placeholder. getattr keeps old-schema Match objects rendering unchanged.
    """
    meta = date
    kickoff = getattr(m, "kickoff_label", "")
    if kickoff:
        meta = f"{meta} &middot; {escape(kickoff)}" if meta else escape(kickoff)
    if m.stadium:
        meta = f"{meta} &middot; {escape(m.stadium)}" if meta else escape(m.stadium)
    note = getattr(m, "awarded_note", "")
    if note:
        label = f"Awarded: {escape(note)}"
        meta = f"{meta} &middot; {label}" if meta else label
    return meta


def _unconfirmed_legend(matches):
    if any(getattr(m, "unconfirmed", False) and m.played for m in matches):
        return '<p class="v2-res-legend">* result not yet confirmed</p>'
    return ""


def render_results(matches, teams, season="", league_name="", crest=None, league_logo="",
                   goals_by_match=None, compact=False, club_hrefs=None,
                   md_labels=None, md_chips=None, lineups_by_match=None,
                   player_pages=None, official_pages=None, groups=None,
                   match_pages=None, seasons_html="", group_stages=None):
    # `md_labels`/`md_chips` (cup pages) override the round header and the
    # pager chip text per matchday — "SEMI-FINALS"/"SF" instead of
    # "MATCHDAY 1"/"1". Leagues never pass them.
    # `compact` (the Super League, which shows scorers) drops the DATE/VENUE
    # columns to a centred caption so the v2 table fits the 660px column without
    # horizontal scroll — which is what lets the away scorers stay on screen.
    # `lineups_by_match` is {match_id: (home sheet, away sheet)} from
    # adapt.league_data — absent, or empty for a match nobody has entered one
    # for, which is still almost every match. The block simply does not render.
    # `groups` is the same code -> entries."group" map render_standings reads
    # (empty for every competition but the NRFA Division Two League): every
    # match already sits under a MATCHDAY heading, and a cluster is a second,
    # independent cut across the same fixture list, so it renders as a label
    # on each row plus its own chip filter rather than a second nested table.
    # `group_stages`, when given, limits that label to matches in those
    # stages: a cup's team is filed under its region for the regional
    # play-offs, and a round-of-32 tie is not "Northern Region" because one
    # side came through the north.
    crest = crest or (lambda code: None)
    club_hrefs = club_hrefs or {}
    lineups_by_match = lineups_by_match or {}
    groups = groups or {}
    has_groups = bool(groups)
    match_href = match_href_for("../", match_pages)

    def cluster_of(m):
        if group_stages is not None and m.stage not in group_stages:
            return ""
        return groups.get(m.home_code) or groups.get(m.away_code, "")
    # Group every match by matchday — played results and not-yet-played fixtures
    # alike. A row with blank goals is a fixture (Match.played is False): it shows
    # kickoff info instead of a score, and standings/scorers already ignore it.
    by_day = {}
    for m in matches:
        by_day.setdefault(m.matchday, []).append(m)
    all_days = sorted(by_day)
    has_venue = any(m.stadium for m in matches)

    # The season's "live edge": the matchday in progress, or the next one up
    # once the current one is fully played. Picking the *earliest* unplayed
    # fixture used to get this wrong forever once anything was postponed — a
    # single postponed match from months back would pin the default there,
    # even with the season several rounds further on. Instead we track the
    # furthest matchday that has kicked off at all (any match played) and only
    # advance past it once every match in it is played, so a lone postponed
    # game just sits on its own matchday rather than freezing the pager.
    played_days = [md for md in all_days if any(m.played for m in by_day[md])]
    if not played_days:
        default_md = all_days[0] if all_days else None
    else:
        latest_played = played_days[-1]
        if all(m.played for m in by_day[latest_played]):
            later = [md for md in all_days if md > latest_played]
            default_md = later[0] if later else latest_played
        else:
            default_md = latest_played

    # ── Content (fussball.de style) ────────────────────────
    v2 = [
        '<div class="v2-content">',
        '<div class="v2-mini-banner">',
        f'<img class="v2-mini-logo" src="{escape(league_logo)}" alt="">' if league_logo else "",
        f'<p class="v2-season">SEASON {escape(season)}</p>',
        f'<h2 class="v2-mini-league">{escape(league_name.upper())}</h2>',
        seasons_html,
        "</div>",  # /v2-mini-banner
    ]
    if not by_day:
        v2.append('<div class="v2-results-outer">')
        v2.append('<p class="v2-empty">No matches have been scheduled yet.</p>')
        v2.append("</div>")  # /v2-results-outer
    else:
        # Matchday pager. Progressive enhancement: it ships hidden and JS reveals
        # it, hides all but the selected matchday, and wires up the chips/arrows.
        # With no JS the pager stays hidden and every matchday shows (scroll).
        # data-md-default is the live edge the tab opens on; chips for rounds with
        # no played match yet get a modifier class so they read as upcoming.
        v2.append(f'<div class="v2-md-pager" data-md-pager '
                  f'data-md-default="{default_md}" hidden>')
        v2.append('<button type="button" class="v2-md-nav" data-md-prev '
                  'aria-label="Earlier matchday">&lsaquo;</button>')
        v2.append('<div class="v2-md-strip" data-md-strip>')
        for md in all_days:
            up_cls = "" if any(m.played for m in by_day[md]) else " v2-md-chip-upcoming"
            chip = escape(str((md_chips or {}).get(md, md)))
            v2.append(f'<button type="button" class="v2-md-chip{up_cls}" '
                      f'data-md-chip="{md}">{chip}</button>')
        v2.append("</div>")  # /v2-md-strip
        v2.append('<button type="button" class="v2-md-nav" data-md-next '
                  'aria-label="Later matchday">&rsaquo;</button>')
        v2.append("</div>")  # /v2-md-pager
        if has_groups:
            labelled = ({g for g in groups.values() if g} if group_stages is None
                        else {cluster_of(m) for m in matches} - {""})
            grp_labels = sorted(labelled, key=standings.group_key)
            chip_text = _group_chips(grp_labels)
            v2.append('<div class="v2-cluster-pager" data-cluster-pager hidden>')
            v2.append('<div class="v2-md-strip" data-cluster-strip>')
            v2.append('<button type="button" class="v2-md-chip" '
                      'data-cluster-chip="">All</button>')
            for label in grp_labels:
                v2.append(f'<button type="button" class="v2-md-chip" '
                          f'data-cluster-chip="{escape(label, quote=True)}">'
                          f'{escape(chip_text[label] or label)}</button>')
            v2.append("</div>")  # /v2-md-strip
            v2.append("</div>")  # /v2-cluster-pager
        v2.append('<div class="v2-results-outer">')
        colspan = 3 if compact else (5 if has_venue else 4)
        table_cls = "v2-results-table v2-results-compact" if compact else "v2-results-table"
        v2.append(f'<table class="{table_cls}">')
        v2.append("<thead><tr>")
        if not compact:
            v2.append('<th class="v2-res-th-date">DATE</th>')
        v2 += [
            '<th class="v2-res-th-home">HOME</th>',
            '<th class="v2-res-th-score">RESULT</th>',
            '<th class="v2-res-th-away">AWAY</th>',
        ]
        if not compact and has_venue:
            v2.append('<th class="v2-res-th-venue">VENUE</th>')
        v2 += ["</tr></thead>"]
        for md in sorted(by_day, reverse=True):
            # Chronological within a matchday: date, then kickoff time (a
            # blank kickoff — not yet announced — sorts after a known one on
            # the same date rather than before it), home_code as a stable
            # tiebreaker for same-day matches with no announced kickoff. A
            # clustered competition sorts by cluster first, so a matchday
            # reads as its clusters' blocks rather than an interleaved shuffle
            # — the same order a reader with no JS (so no chip filter) gets.
            day_matches = sorted(
                by_day[md],
                key=lambda x: (
                    standings.group_key(cluster_of(x)) if has_groups else (False, ""),
                    x.date, x.kickoff == "", x.kickoff, x.home_code),
            )
            label = (md_labels or {}).get(md) or f"Matchday {md}"
            v2.append(f'<tbody class="v2-md-group" data-md="{md}" '
                      f'data-md-name="{escape(label, quote=True)}">')
            header = escape(label.upper())
            v2.append(
                f'<tr class="v2-md-row"><td colspan="{colspan}">{header}</td></tr>'
            )
            for j, m in enumerate(day_matches):
                alt_cls = " alt" if j % 2 == 1 else ""
                home = escape(teams[m.home_code].name)
                away = escape(teams[m.away_code].name)
                home_c = _crest_img(crest(m.home_code), "crest-post")
                away_c = _crest_img(crest(m.away_code), "crest-pre")
                home_href = club_hrefs.get(m.home_code, f"clubs/{m.home_code}.html")
                away_href = club_hrefs.get(m.away_code, f"clubs/{m.away_code}.html")
                home_cell = (
                    f'<a class="club-link" href="{escape(home_href)}">'
                    f'{home}{home_c}</a>'
                )
                away_cell = (
                    f'<a class="club-link" href="{escape(away_href)}">'
                    f'{away_c}{away}</a>'
                )
                # A fixture (no goals yet) shows "vs" in place of the score;
                # postponed/cancelled/abandoned show a badge instead.
                score_cell, fix_cls = _score_cell(m, match_href(m.match_id))
                date = escape(_format_date(m.date))
                # The wide table has a DATE column, so the kickoff goes under
                # the date rather than into a caption row: same information,
                # one column, no extra row per match.
                kickoff = escape(getattr(m, "kickoff_label", ""))
                date_cell = date + (f'<span class="v2-res-time">{kickoff}</span>'
                                    if kickoff else "")
                # The cluster, when this competition has any: every row this
                # match produces (meta/result/scorers/line-ups) carries the
                # same data-cluster, so the chip filter hides them together.
                grp = cluster_of(m) if has_groups else ""
                grp_attr = f' data-cluster="{escape(grp, quote=True)}"' if grp else ""
                if compact:
                    meta = _match_meta(m, date)
                    if grp:
                        meta = f"{meta} &middot; {escape(grp)}" if meta else escape(grp)
                    # No date and no venue (e.g. matchday-only leagues): skip the
                    # caption row entirely rather than render an empty line.
                    if meta:
                        v2.append(
                            f'<tr class="v2-res-meta-row{alt_cls}"{grp_attr}>'
                            f'<td colspan="3"><span class="v2-res-meta">{meta}</span></td></tr>'
                        )
                    v2.append(
                        f'<tr class="v2-res-row v2-res-row-compact{fix_cls}{alt_cls}"{grp_attr}>'
                        f'<td class="v2-res-home">{home_cell}</td>'
                        f'{score_cell}'
                        f'<td class="v2-res-away">{away_cell}</td></tr>'
                    )
                else:
                    if grp:
                        date_cell += f'<span class="v2-res-time">{escape(grp)}</span>'
                    row = (
                        f'<tr class="v2-res-row{fix_cls}{alt_cls}"{grp_attr}>'
                        f'<td class="v2-res-date">{date_cell}</td>'
                        f'<td class="v2-res-home">{home_cell}</td>'
                        f'{score_cell}'
                        f'<td class="v2-res-away">{away_cell}</td>'
                    )
                    if has_venue:
                        row += f'<td class="v2-res-venue">{escape(m.stadium)}</td>'
                    row += "</tr>"
                    v2.append(row)
                scorers_html = _scorers_block(m, goals_by_match)
                if scorers_html:
                    v2.append(
                        f'<tr class="v2-scorers-row{alt_cls}"{grp_attr}>'
                        f'<td colspan="{colspan}">{scorers_html}</td></tr>'
                    )
                home_sheet, away_sheet = lineups_by_match.get(
                    m.match_id, (None, None))
                lineup_html = lineups.two_sided_row_html(
                    home_sheet, away_sheet,
                    teams[m.home_code].name, teams[m.away_code].name,
                    player_href=player_href_for("../", player_pages),
                    colspan=colspan, officials=m.officials,
                    official_href=official_href_for("../", official_pages))
                if lineup_html and grp_attr:
                    lineup_html = lineup_html.replace(
                        '<tr class="el-lineup-row">',
                        f'<tr class="el-lineup-row"{grp_attr}>', 1)
                if lineup_html:
                    v2.append(lineup_html)
            v2.append("</tbody>")  # /v2-md-group
        v2 += ["</table>"]
        legend = _unconfirmed_legend(matches)
        if legend:
            v2.append(legend)
        v2.append("</div>")  # /v2-results-outer
        # Previous / next at the foot of the list, because a reader who has
        # scrolled through a matchday has long since stopped seeing the chips
        # and does not read them as pages anyway. The same bargain as the
        # pager above: hidden until JS takes it over, and the script fills the
        # names in from each group's data-md-name ("Matchday 14", "Semi-finals",
        # "April 2025"), so the two can never disagree about where they are.
        v2.append('<nav class="v2-md-foot" data-md-foot hidden '
                  'aria-label="Other matchdays">')
        for edge, word, arrow in (("prev", "Previous", "&lsaquo;"),
                                  ("next", "Next", "&rsaquo;")):
            v2.append(
                f'<button type="button" class="v2-md-step v2-md-step-{edge}" '
                f'data-md-step="{edge}">'
                f'<span class="v2-md-step-arrow" aria-hidden="true">{arrow}</span>'
                f'<span class="v2-md-step-text"><span class="v2-md-step-word">'
                f'{word}</span><span class="v2-md-step-name" data-md-step-name>'
                f'</span></span></button>')
        v2.append("</nav>")  # /v2-md-foot
    v2.append("</div>")  # /v2-content

    return "\n".join(v2)


# ── Cup bracket ──────────────────────────────────────────────────────────────

def _bracket_side(code, score_html, is_winner, teams, crest, club_hrefs):
    name = teams[code].name if code in teams else code
    c = _crest_img(crest(code), "crest-pre")
    href = (club_hrefs or {}).get(code)
    label = (f'<a class="club-link" href="{escape(href)}">{c}{escape(name)}</a>'
             if href else f"{c}{escape(name)}")
    cls = "v2-br-side v2-br-win" if is_winner else "v2-br-side"
    return (f'<div class="{cls}"><span class="v2-br-team">{label}</span>'
            f"{score_html}</div>")


def _single_leg_tie(m, teams, crest, club_hrefs):
    """The tie card for an ordinary one-match tie."""
    winner = getattr(m, "winner_code", None)
    parts = []
    meta = _match_meta(m, escape(_format_date(m.date)))
    if meta:
        parts.append(f'<p class="v2-br-meta">{meta}</p>')
    if m.played:
        # One unconfirmed-star per tie, as on the results page; it sits on
        # the second score so the pair still reads as a single result.
        star = ('<span class="v2-res-unconf">*</span>'
                if getattr(m, "unconfirmed", False) else "")
        home_score = f'<span class="v2-br-score">{m.home_goals}</span>'
        away_score = f'<span class="v2-br-score">{m.away_goals}{star}</span>'
        parts.append(_bracket_side(m.home_code, home_score,
                                   winner == m.home_code, teams, crest, club_hrefs))
        parts.append(_bracket_side(m.away_code, away_score,
                                   winner == m.away_code, teams, crest, club_hrefs))
        note = getattr(m, "score_note", "")
        if note:
            parts.append(f'<p class="v2-br-note">{escape(note)}</p>')
    else:
        badge = getattr(m, "status_badge", "")
        divider = (f'<p class="v2-br-vs v2-br-badge">{escape(badge)}</p>' if badge
                   else '<p class="v2-br-vs">vs</p>')
        parts.append(_bracket_side(m.home_code, "", False, teams, crest, club_hrefs))
        parts.append(divider)
        parts.append(_bracket_side(m.away_code, "", False, teams, crest, club_hrefs))
    return f'<div class="v2-br-tie">{"".join(parts)}</div>'


def _leg_breakdown(tie):
    """"1st leg 0–0 · 2nd leg 1–1 (7–6 pens, AET)" for the played/abnormal legs.

    The pens/AET note stays attached to its own leg so it is clear where the
    shootout happened; an abnormal leg shows its badge ("2nd leg PPD").
    """
    bits = []
    for i, m in enumerate(tie.legs, start=1):
        label = f"{_ordinal(i)} leg"
        if m.played:
            leg = f"{label} {m.home_goals}–{m.away_goals}"
            note = getattr(m, "score_note", "")
            if note:
                leg += f" {note}"
            bits.append(escape(leg))
        else:
            badge = getattr(m, "status_badge", "")
            if badge:
                bits.append(escape(f"{label} {badge}"))
    return " &middot; ".join(bits)


def _two_leg_tie(tie, teams, crest, club_hrefs):
    """The tie card for a two-legged tie: aggregate sides, per-leg breakdown."""
    parts = []
    if tie.any_played:
        next_leg = next((m for m in tie.legs if not m.played), None)
        if next_leg is None:
            parts.append('<p class="v2-br-meta">Aggregate</p>')
        else:
            label = f"{_ordinal(tie.legs.index(next_leg) + 1)} leg"
            meta = _match_meta(next_leg, escape(_format_date(next_leg.date)))
            parts.append(f'<p class="v2-br-meta">{escape(label)}'
                         + (f" &middot; {meta}" if meta else "") + "</p>")
        star = '<span class="v2-res-unconf">*</span>' if tie.unconfirmed else ""
        winner = tie.winner_code
        home_score = f'<span class="v2-br-score">{tie.agg_home}</span>'
        away_score = f'<span class="v2-br-score">{tie.agg_away}{star}</span>'
        parts.append(_bracket_side(tie.home_code, home_score,
                                   winner == tie.home_code, teams, crest, club_hrefs))
        parts.append(_bracket_side(tie.away_code, away_score,
                                   winner == tie.away_code, teams, crest, club_hrefs))
        breakdown = _leg_breakdown(tie)
        if breakdown:
            parts.append(f'<p class="v2-br-note">{breakdown}</p>')
        if tie.decided_by_away_goals:
            name = teams[winner].name if winner in teams else winner
            parts.append(f'<p class="v2-br-note">{escape(name)} advance on '
                         f"away goals</p>")
    else:
        dates = [escape(_format_date(m.date)) for m in tie.legs]
        legs = " &middot; ".join(
            f"{_ordinal(i)} leg {d}" for i, d in enumerate(dates, start=1) if d)
        if legs:
            parts.append(f'<p class="v2-br-meta">{legs}</p>')
        parts.append(_bracket_side(tie.home_code, "", False, teams, crest, club_hrefs))
        parts.append('<p class="v2-br-vs">vs</p>')
        parts.append(_bracket_side(tie.away_code, "", False, teams, crest, club_hrefs))
    return f'<div class="v2-br-tie">{"".join(parts)}</div>'


def _bracket_tie(tie, teams, crest, club_hrefs):
    """One tie card; a two-legged tie reads as one tie, not two matches."""
    if getattr(tie, "two_legged", False):
        return _two_leg_tie(tie, teams, crest, club_hrefs)
    m = tie.legs[0] if hasattr(tie, "legs") else tie
    return _single_leg_tie(m, teams, crest, club_hrefs)


def _bracket_placeholder():
    """The empty slot for a round with no match row yet (e.g. the final while
    the semis run): em-dash sides, no date. Unknown participants are a
    rendering concern — never fake rows in clubs/teams."""
    side = ('<div class="v2-br-side v2-br-tbd">'
            '<span class="v2-br-team">&mdash;</span></div>')
    return (f'<div class="v2-br-tie v2-br-tie-tbd">{side}'
            f'<p class="v2-br-vs">vs</p>{side}</div>')


def render_bracket(rounds, teams, stage_labels=None, season="", league_name="",
                   league_logo="", crest=None, club_hrefs=None, prelim=None):
    """The knockout bracket: one block per round, earliest round first.

    `prelim`, when given, is (played, total) for the rounds before the
    bracket (dataset.PRELIM_STAGES), which cup_rounds leaves out: one line
    sending the reader to the Matches tab, where they are filed by region.

    Plain HTML/CSS, no JS: rounds stack vertically on phones and sit
    side-by-side from 560px up. `rounds` comes from adapt.cup_rounds; an
    empty round renders a single placeholder tie.
    """
    crest = crest or (lambda code: None)
    stage_labels = stage_labels or {}
    cols = []
    all_matches = []
    for stage, ties in rounds:
        title = escape(stage_labels.get(stage, stage).upper())
        cards = ([_bracket_tie(t, teams, crest, club_hrefs) for t in ties]
                 or [_bracket_placeholder()])
        cols.append(
            f'<section class="v2-br-round">'
            f'<h3 class="v2-br-title">{title}</h3>'
            f'<div class="v2-br-ties">{"".join(cards)}</div>'
            f"</section>"
        )
        for t in ties:
            all_matches += getattr(t, "legs", [t])

    v2 = [
        '<div class="v2-content">',
        '<div class="v2-mini-banner">',
        f'<img class="v2-mini-logo" src="{escape(league_logo)}" alt="">' if league_logo else "",
        f'<p class="v2-season">SEASON {escape(season)}</p>',
        f'<h2 class="v2-mini-league">{escape(league_name.upper())}</h2>',
        "</div>",  # /v2-mini-banner
        '<div class="v2-br-outer">',
    ]
    if prelim:
        played, total = prelim
        v2.append(
            f'<p class="v2-br-prelim">Regional play-offs: {played} of {total} '
            f'played. <a href="results.html">Results and fixtures by region '
            f'&rarr;</a></p>')
    if cols:
        v2.append(f'<div class="v2-bracket">{"".join(cols)}</div>')
        legend = _unconfirmed_legend(all_matches)
        if legend:
            v2.append(legend)
    elif not prelim:
        v2.append('<p class="v2-empty">No matches have been scheduled yet.</p>')
    v2 += ["</div>", "</div>"]  # /v2-br-outer /v2-content
    return "\n".join(v2)


def _ordinal(n):
    """1 -> '1st', 2 -> '2nd', 3 -> '3rd', 4 -> '4th', 11 -> '11th', ..."""
    if 10 <= n % 100 <= 20:
        suffix = "th"
    else:
        suffix = {1: "st", 2: "nd", 3: "rd"}.get(n % 10, "th")
    return f"{n}{suffix}"


def _club_match_rows(m, teams, crest, goals_by_match, show_scorers,
                     lineups_by_match=None, player_pages=None,
                     official_pages=None, match_pages=None):
    """The compact meta-row + result-row (+ optional scorers) for one match.

    Same markup as the compact branch of render_results, so a club page inherits
    the identical result styling. A fixture (no goals yet) shows "vs".
    """
    home = escape(teams[m.home_code].name)
    away = escape(teams[m.away_code].name)
    home_c = _crest_img(crest(m.home_code), "crest-post")
    away_c = _crest_img(crest(m.away_code), "crest-pre")
    score_cell, fix_cls = _score_cell(
        m, match_href_for("../../", match_pages)(m.match_id))
    meta = _match_meta(m, escape(_format_date(m.date)))
    home_link = f'<a class="club-link" href="{escape(m.home_code)}.html">{home}{home_c}</a>'
    away_link = f'<a class="club-link" href="{escape(m.away_code)}.html">{away_c}{away}</a>'
    out = []
    # No date and no venue: skip the caption row rather than render an empty line.
    if meta:
        out.append(
            f'<tr class="v2-res-meta-row"><td colspan="3">'
            f'<span class="v2-res-meta">{meta}</span></td></tr>'
        )
    out.append(
        f'<tr class="v2-res-row v2-res-row-compact{fix_cls}">'
        f'<td class="v2-res-home">{home_link}</td>'
        f'{score_cell}'
        f'<td class="v2-res-away">{away_link}</td></tr>'
    )
    if show_scorers:
        scorers_html = _scorers_block(m, goals_by_match)
        if scorers_html:
            out.append(
                f'<tr class="v2-scorers-row"><td colspan="3">{scorers_html}</td></tr>'
            )
    home_sheet, away_sheet = (lineups_by_match or {}).get(
        m.match_id, (None, None))
    # Two levels down here, unlike every other page that renders this block.
    out.append(lineups.two_sided_row_html(
        home_sheet, away_sheet,
        teams[m.home_code].name, teams[m.away_code].name,
        player_href=player_href_for("../../", player_pages),
        officials=m.officials,
        official_href=official_href_for("../../", official_pages)))
    return "".join(out)


def _club_match_table(section_matches, teams, crest, goals_by_match, show_scorers,
                      empty_msg, lineups_by_match=None, player_pages=None,
                      official_pages=None, match_pages=None):
    """A compact results table for one club section, or an empty-state paragraph."""
    if not section_matches:
        return f'<p class="v2-empty">{escape(empty_msg)}</p>'
    body = "".join(
        _club_match_rows(m, teams, crest, goals_by_match, show_scorers,
                         lineups_by_match, player_pages, official_pages,
                         match_pages)
        for m in section_matches
    )
    return (
        '<div class="v2-results-outer">'
        '<table class="v2-results-table v2-results-compact">'
        "<thead><tr>"
        '<th class="v2-res-th-home">HOME</th>'
        '<th class="v2-res-th-score">RESULT</th>'
        '<th class="v2-res-th-away">AWAY</th>'
        "</tr></thead>"
        f"<tbody>{body}</tbody>"
        "</table></div>"
    )


def render_club(code, matches, teams, rows, season="", league_name="", crest=None,
                club_logo="", form=None, goals_by_match=None,
                club_hub_href=None, club_name=None, lineups_by_match=None,
                player_pages=None, official_pages=None, match_pages=None):
    """A single club's overview: crest, table position + form, fixtures, results.

    Scoped to one team within one league (the team you clicked). Fixtures are
    listed soonest-first, results newest-first. Scorers show under results only
    when the league supplies goal data (currently the Super League). No JS: a
    single club needs no matchday pager, so this works with JavaScript off.

    `club_hub_href`/`club_name`, when given, add a link up to the club's
    cross-competition hub (see hubs.render_club_hub) so a visitor can jump
    to the club's other squads without going back through a league page.
    """
    crest = crest or (lambda c: None)
    form = form or {}
    team = teams.get(code)
    name = team.name if team else code

    club_matches = [m for m in matches if code in (m.home_code, m.away_code)]
    upcoming = sorted(
        (m for m in club_matches if not m.played), key=lambda m: (m.date, m.matchday)
    )
    results = sorted(
        (m for m in club_matches if m.played),
        key=lambda m: (m.date, m.matchday), reverse=True,
    )
    show_scorers = bool(goals_by_match)

    # Current league position + record, pulled from this team's standings row.
    # The position is ON the row: in a competition played in clusters it is the
    # rank inside this team's cluster, and counting down the list would give
    # the rank inside a concatenation of four tables.
    standing = next((s for s in rows if s.code == code), None)
    position = standing.position if standing is not None else None

    crest_img = (
        f'<img class="v2-mini-logo" src="{escape(club_logo)}" alt="">' if club_logo else ""
    )

    hub_link = (
        f'<a class="v2-hub-link" href="{escape(club_hub_href)}">'
        f'All {escape(club_name or name)} Teams &rarr;</a>'
        if club_hub_href else ""
    )

    v2 = [
        '<div class="v2-content">',
        '<div class="v2-mini-banner">',
        crest_img,
        f'<p class="v2-season">SEASON {escape(season)}</p>',
        f'<h2 class="v2-mini-league">{escape(name.upper())}</h2>',
        hub_link,
        "</div>",  # /v2-mini-banner
    ]

    if standing is not None and position:
        gd = f"+{standing.gd}" if standing.gd > 0 else str(standing.gd)
        # "NRFA Division Two &middot; Cluster A &middot; 3rd" — the cluster is
        # named because 3rd means nothing without saying 3rd of what.
        where = escape(league_name) + (
            f' &middot; {escape(standing.group)}' if standing.group else "")
        v2 += [
            '<div class="v2-club-summary">',
            f'<p class="v2-club-standing">{where} &middot; '
            f'{_ordinal(position)} &middot; {standing.points} pts</p>',
            f'<p class="v2-club-record">P{standing.played} &middot; '
            f'{standing.won}W {standing.drawn}D {standing.lost}L &middot; GD {gd}</p>',
            f'<div class="v2-club-form">{_form_cell(form.get(code, []))}</div>',
            "</div>",  # /v2-club-summary
        ]

    v2 += [
        '<h3 class="v2-sec-title">Upcoming Fixtures</h3>',
        _club_match_table(
            upcoming, teams, crest, goals_by_match, False, "No upcoming fixtures.",
            match_pages=match_pages,
        ),
        '<h3 class="v2-sec-title">Recent Results</h3>',
        _club_match_table(
            results, teams, crest, goals_by_match, show_scorers, "No results yet.",
            lineups_by_match, player_pages, official_pages, match_pages,
        ),
        "</div>",  # /v2-content
    ]
    return "\n".join(v2)


def _overview_svg(days, history, rows, color):
    """Build a self-contained SVG line chart of league position by matchday.

    Position 1 is at the top; the y-axis is inverted so a rising line means a
    rising team. One coloured polyline per team, ordered/coloured by final rank.
    """
    n = len(days)
    teams_n = len(rows)
    pad_l, pad_r, pad_t, pad_b = 30, 16, 16, 30
    step_x = 46  # horizontal gap between matchdays
    step_y = 30  # vertical gap between positions
    plot_w = (n - 1) * step_x if n > 1 else step_x
    plot_h = (teams_n - 1) * step_y if teams_n > 1 else step_y
    width = pad_l + plot_w + pad_r
    height = pad_t + plot_h + pad_b

    def x(i):
        return pad_l + (i * step_x if n > 1 else plot_w / 2)

    def y(pos):
        return pad_t + (pos - 1) * step_y

    parts = [
        f'<svg viewBox="0 0 {width} {height}" width="{width}" height="{height}" '
        f'xmlns="http://www.w3.org/2000/svg" role="img" '
        f'aria-label="League position by matchday">',
        f'<rect x="0" y="0" width="{width}" height="{height}" fill="#ffffff"/>',
    ]

    # Horizontal gridlines + position labels down the left edge.
    for pos in range(1, teams_n + 1):
        gy = y(pos)
        parts.append(
            f'<line x1="{pad_l}" y1="{gy:.1f}" x2="{pad_l + plot_w}" y2="{gy:.1f}" '
            f'stroke="#ededed" stroke-width="1"/>'
        )
        parts.append(
            f'<text x="{pad_l - 8}" y="{gy + 3:.1f}" text-anchor="end" '
            f'font-size="9" fill="#888">{pos}</text>'
        )

    # Matchday labels along the bottom.
    for i, md in enumerate(days):
        parts.append(
            f'<text x="{x(i):.1f}" y="{height - 10}" text-anchor="middle" '
            f'font-size="9" fill="#888">{md}</text>'
        )

    # One polyline per team, plus a marker on its current (latest) position.
    for s in rows:
        positions = history[s.code]
        pts = " ".join(f"{x(i):.1f},{y(p):.1f}" for i, p in enumerate(positions))
        c = color[s.code]
        parts.append(
            f'<polyline points="{pts}" fill="none" stroke="{c}" '
            f'stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>'
        )
        last_i = len(positions) - 1
        parts.append(
            f'<circle cx="{x(last_i):.1f}" cy="{y(positions[last_i]):.1f}" '
            f'r="3.2" fill="{c}"/>'
        )

    parts.append("</svg>")
    return "".join(parts)


def _overview_legend(rows, color):
    items = [
        f'<li class="ov-legend-item">'
        f'<span class="ov-swatch" style="background:{color[s.code]}"></span>'
        f'<span class="ov-legend-name">{escape(s.name)}</span></li>'
        for s in rows
    ]
    return '<ul class="ov-legend">' + "".join(items) + "</ul>"


def render_overview(matches, teams, days, history, rows, season="", league_name="", league_logo=""):
    played = bool(days) and bool(rows)
    caption = '<p class="ov-caption">League position after each matchday &middot; position 1 is top.</p>'

    charts = []
    if played:
        # One chart per cluster. The y-axis of this chart IS the table, so
        # four clusters on one pair of axes would draw four different 1st
        # places on the same line — the same reason the table itself splits.
        # An ungrouped competition is the single-table case of the same loop.
        grouped = standings.has_groups(rows)
        for label, subset in standings.by_group(rows):
            color = {s.code: _PALETTE[i % len(_PALETTE)] for i, s in enumerate(subset)}
            if grouped:
                charts.append(
                    f'<h3 class="v2-grp-head">{escape(label or "Other teams")}</h3>')
            charts.append(
                f'<div class="ov-chart-wrap">'
                f'{_overview_svg(days, history, subset, color)}</div>'
                f"{_overview_legend(subset, color)}"
            )
    else:
        charts.append('<p class="empty">No matches have been played yet.</p>')

    v2 = [
        '<div class="v2-content">',
        '<div class="v2-mini-banner">',
        f'<img class="v2-mini-logo" src="{escape(league_logo)}" alt="">' if league_logo else "",
        f'<p class="v2-season">SEASON {escape(season)}</p>',
        f'<h2 class="v2-mini-league">{escape(league_name.upper())}</h2>',
        "</div>",  # /v2-mini-banner
        '<div class="ov-outer">',
        caption,
        *charts,
        "</div>",  # /ov-outer
        "</div>",  # /v2-content
    ]
    return "\n".join(v2)


def render_goalscorers(teams, top_scorers, own_goal_total, team_scorers,
                       season="", league_name="", league_logo="", crest=None,
                       more_scorers=None):
    """The Goal Scorers tab: overall Top Scorers table + per-team top-3 cards.

    Only built for the Super League (the only league with goal data), so this is
    never reached with empty data in practice — but it degrades gracefully if so.
    """
    table_v2 = _scorers_table(top_scorers, own_goal_total, teams, crest, more_scorers)
    teams_v2 = _team_scorers_section(team_scorers, crest)
    empty = not (top_scorers or own_goal_total or team_scorers)

    v2 = [
        '<div class="v2-content">',
        '<div class="v2-mini-banner">',
        f'<img class="v2-mini-logo" src="{escape(league_logo)}" alt="">' if league_logo else "",
        f'<p class="v2-season">SEASON {escape(season)}</p>',
        f'<h2 class="v2-mini-league">{escape(league_name.upper())}</h2>',
        "</div>",  # /v2-mini-banner
        '<div class="ov-outer">',
    ]
    if empty:
        v2.append('<p class="v2-empty">No goals have been recorded yet.</p>')
    else:
        v2 += [table_v2, teams_v2]
    v2 += ["</div>", "</div>"]  # /ov-outer /v2-content
    return "\n".join(v2)


def _crest_lookup(static_dir, css_prefix, crest_keys=None):
    """Crest finder for a team code, tolerant of the logo-file rename.

    Tries logos/clubs/<code> (legacy naming) first so a team with its own
    file (e.g. a women's-team crest kept alongside the club's) keeps it,
    then logos/clubs/<club_id> via `crest_keys` (new naming), so builds work
    both before and after the rename commit.
    """
    find = _logo_finder(static_dir, css_prefix, "clubs")
    crest_keys = crest_keys or {}

    def crest(code):
        url = find(code)
        if url:
            return url
        mapped = crest_keys.get(code)
        return find(mapped) if mapped else None

    return crest


def _league_logo_lookup(static_dir, css_prefix, slug, competition_id=""):
    """logos/competitions/<competition_id> (new) else logos/leagues/<slug> (old)."""
    if competition_id:
        url = _logo_finder(static_dir, css_prefix, "competitions")(competition_id)
        if url:
            return url
    return _logo_finder(static_dir, css_prefix, "leagues")(slug) or ""


def build_site(dist, templates_dir, static_dir, league_name, updated, rows, matches, teams,
               season="", total_goals=0, goals_per_game=0.0,
               form=None, changes=None, days=None, history=None,
               css_prefix="", back_link="", copy_static=True,
               goals_by_match=None, top_scorers=None, own_goal_total=0, team_scorers=None,
               more_scorers=None, promotion_spots=None, relegation_spots=None,
               withdrawn=None, adjustment_reasons=None, crest_keys=None,
               competition_id="", club_hrefs=None, club_names=None,
               kind="league", md_labels=None, md_chips=None,
               bracket_rounds=None, stage_labels=None, lineups_by_match=None,
               player_pages=None, official_pages=None, match_pages=None,
               season_links=None, overview=True, credit="", hub_ids=None,
               cup_groups=None, group_stages=None, prelim=None):
    # `season_links` feeds the season picker (season_nav). `overview=False`
    # drops the Season Overview tab, whose chart is a position per MATCHDAY —
    # an archive season has none, and a chart of invented rounds is worse
    # than no chart. `credit` is a line under every page's content (an
    # archive names its source there). `hub_ids`, when given, is the set of
    # clubs with a hub page; a per-season club page links up to its hub only
    # for those, because a club that has not played since 2016 has none.
    os.makedirs(dist, exist_ok=True)
    base = _read(os.path.join(templates_dir, "base.html"))

    # Logos are keyed off the data: a club crest by its club_id (falling back
    # to the legacy team code), the league logo by competition_id (falling
    # back to this league's output-directory slug: sl / ndl / wp / u16).
    crest = _crest_lookup(static_dir, css_prefix, crest_keys)
    css_ver = css_version(static_dir)
    slug = os.path.basename(os.path.normpath(dist))
    league_logo = _league_logo_lookup(static_dir, css_prefix, slug, competition_id)
    header_logo = (
        f'<img class="site-logo" src="{escape(league_logo)}" alt="">' if league_logo else ""
    )

    # code -> cluster, the same map render_standings reads off `rows` —
    # empty for every competition but the NRFA Division Two League.
    groups = {s.code: s.group for s in rows if s.group}
    # A cup has no rows. `cup_groups` is its entries' groups — the
    # Presidential FA Cup's play-off regions — and they label only the
    # matches in `group_stages`. `prelim` is what the bracket says while
    # those are the only matches there are.
    if kind == "cup" and cup_groups:
        groups = dict(cup_groups)

    results_page = ("Matches", render_results(
        matches, teams, season=season, league_name=league_name,
        crest=crest, league_logo=league_logo,
        # Every league uses the compact (centred date/venue caption above
        # each result) layout — it fits without horizontal scroll and leaves
        # room for an optional scorer block. The block stays empty until a
        # league supplies goal data, so leagues without goals are unchanged
        # apart from the tidier layout.
        goals_by_match=goals_by_match, compact=True, club_hrefs=club_hrefs,
        md_labels=md_labels, md_chips=md_chips,
        lineups_by_match=lineups_by_match, player_pages=player_pages,
        official_pages=official_pages, groups=groups,
        match_pages=match_pages,
        seasons_html=season_nav(season_links, "results.html"),
        group_stages=group_stages,
    ))

    if kind == "cup":
        pages = {
            "index.html": ("Bracket", render_bracket(
                bracket_rounds or [], teams, stage_labels=stage_labels,
                season=season, league_name=league_name, league_logo=league_logo,
                crest=crest, club_hrefs=club_hrefs, prelim=prelim,
            )),
            "results.html": results_page,
        }
        nav_items = list(CUP_NAV_ITEMS)
    else:
        pages = {
            "index.html": ("Standings", render_standings(
                rows, season=season, league_name=league_name,
                total_goals=total_goals, goals_per_game=goals_per_game, updated=updated,
                form=form, changes=changes, crest=crest, league_logo=league_logo,
                league_slug=slug, promotion_spots=promotion_spots,
                relegation_spots=relegation_spots, withdrawn=withdrawn,
                adjustment_reasons=adjustment_reasons, club_hrefs=club_hrefs,
                seasons_html=season_nav(season_links, "index.html"),
            )),
            "results.html": results_page,
        }
        nav_items = list(NAV_ITEMS)
        if overview:
            pages["overview.html"] = ("Season Overview", render_overview(
                matches, teams, days or [], history or {}, rows,
                season=season, league_name=league_name, league_logo=league_logo,
            ))
        else:
            nav_items = [item for item in nav_items if item[0] != "overview.html"]

    # The Goal Scorers tab/page exists only when there is goal data (the Super
    # League). Other leagues keep the original three-tab nav untouched.
    if top_scorers or own_goal_total or team_scorers:
        nav_items.insert(2, ("goalscorers.html", "Goal Scorers"))
        pages["goalscorers.html"] = ("Goal Scorers", render_goalscorers(
            teams, top_scorers or [], own_goal_total, team_scorers or [],
            season=season, league_name=league_name, league_logo=league_logo,
            crest=crest, more_scorers=more_scorers or [],
        ))

    for filename, (title, content) in pages.items():
        html = (
            base.replace("{{TITLE}}", escape(f"{title} · {league_name}"))
            .replace("{{LEAGUE_NAME}}", escape(league_name))
            .replace("{{LEAGUE_LOGO}}", header_logo)
            .replace("{{LAST_UPDATED}}", escape(updated))
            .replace("{{NAV}}", _nav(filename, nav_items))
            .replace("{{SEARCH}}", search_widget(css_prefix))
            .replace("{{CONTENT}}", content + credit)
            .replace("{{CSS_PREFIX}}", css_prefix)
            .replace("{{CSS_VER}}", css_ver)
            .replace("{{BACK_LINK}}", back_link)
            .replace("{{FOOTER}}", footer(updated, css_prefix))
            .replace("{{SOCIAL}}", social_meta(f"{title} · {league_name}"))
        )
        _write(os.path.join(dist, filename), html)

    # Cups get no per-competition club pages: every team name on a cup page
    # already links to the cross-competition club hub (club_hrefs), so no
    # clubs/{code}.html URL is ever emitted for them.
    if kind == "cup":
        return

    # One overview page per club under clubs/<code>.html. These sit a directory
    # deeper than the league pages, so their asset paths and nav/back links need
    # an extra "../"; crest/logo finders are rebuilt with that deeper prefix.
    clubs_dir = os.path.join(dist, "clubs")
    os.makedirs(clubs_dir, exist_ok=True)
    club_css_prefix = css_prefix + "../"
    club_crest = _crest_lookup(static_dir, club_css_prefix, crest_keys)
    club_league_logo = _league_logo_lookup(
        static_dir, club_css_prefix, slug, competition_id)
    club_header_logo = (
        f'<img class="site-logo" src="{escape(club_league_logo)}" alt="">'
        if club_league_logo else ""
    )
    # Same league tabs, re-pointed up one level so they navigate back into the
    # league; plus a back link to this league's standings.
    club_nav_items = [("../" + href, label) for href, label in nav_items]
    club_back = (
        f'<a href="../index.html" class="back-link">&#x2190; {escape(league_name)}</a>'
    )
    club_names = club_names or {}
    for code, team in teams.items():
        hub_href = (
            f"{club_css_prefix}clubs/{team.club_id}.html#club-team-{code}"
            if team.club_id and (hub_ids is None or team.club_id in hub_ids)
            else None
        )
        content = render_club(
            code, matches, teams, rows, season=season, league_name=league_name,
            crest=club_crest, club_logo=club_crest(code) or "",
            form=form, goals_by_match=goals_by_match,
            club_hub_href=hub_href, club_name=club_names.get(code, team.name),
            lineups_by_match=lineups_by_match, player_pages=player_pages,
            official_pages=official_pages, match_pages=match_pages,
        )
        html = (
            base.replace("{{TITLE}}", escape(f"{team.name} · {league_name}"))
            .replace("{{LEAGUE_NAME}}", escape(league_name))
            .replace("{{LEAGUE_LOGO}}", club_header_logo)
            .replace("{{LAST_UPDATED}}", escape(updated))
            .replace("{{NAV}}", _nav("", club_nav_items))
            .replace("{{SEARCH}}", search_widget(club_css_prefix))
            .replace("{{CONTENT}}", content + credit)
            .replace("{{CSS_PREFIX}}", club_css_prefix)
            .replace("{{CSS_VER}}", css_ver)
            .replace("{{BACK_LINK}}", club_back)
            .replace("{{FOOTER}}", footer(updated, club_css_prefix))
            .replace("{{SOCIAL}}", social_meta(f"{team.name} · {league_name}"))
        )
        _write(os.path.join(clubs_dir, f"{code}.html"), html)

    if copy_static:
        copy_static_tree(static_dir, dist)
        _write(os.path.join(dist, ".nojekyll"), "")
