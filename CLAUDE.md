# EveryLeague (fb-mw) — orientation

A static football results site for Malawi: **everyleague.co**. Leagues, cups,
youth and regional divisions, plus the national teams. Community-maintained,
read on a phone in a place where data is expensive, so every page is
hand-written HTML/CSS with almost no JavaScript.

Two halves:

- **The site** — `build.py` reads Supabase, validates everything, renders static
  HTML into `docs/`, which GitHub Pages serves.
- **The reporter portal** — `/report`, a no-framework SPA (`static/report/app.js`)
  where reporters enter results, scorers and team sheets on their phones.

Python 3.12, one dependency (Pillow: logo downscaling and the match link-preview
cards). No build step,
no bundler, no framework. Keep it that way.

---

## Read these first

- `DATA_MODEL.md` — the schema, ID conventions, enums, and every rule the build
  enforces. **The single most useful file in the repo.** Read it before touching
  data.
- `README.md` — how it works, the Supabase migration story, the reporter app in
  detail, deployment. Long; skim the headings and jump.

---

## Traps that will cost you an hour each

**A local build overwrites `docs/` AND `data/canonical/`.** `--dist` redirects
only the site; the snapshot always goes to the fixed canonical directory. Always:

```bash
DATASET_LOCAL_DIR=data/canonical python3 build.py --dist /tmp/site --no-snapshot
```

Reading the committed CSVs in text mode also converts CRLF→LF, so a careless run
rewrites every line of every tab. Recover with
`git checkout -- data/canonical docs && git clean -fd docs`.

**`DATASET_SOURCE` defaults to `sheets`, not Supabase.** A bare `python3 build.py`
reads a deprecated Google Sheet and reports drift errors that mean nothing. Use
`DATASET_LOCAL_DIR` (offline) or `DATASET_SOURCE=supabase` (real).

**Migrations are a separate deploy from git.** Pushing a `supabase/migrations/*.sql`
changes nothing on the server. `.env` is not shell-sourceable (unquoted URLs with
`&`), so use the repo's own parser:

```bash
DB_URL=$(python3 -c "
import sys, os; sys.path.insert(0, '.')
from src import supabase_client as sb
sb.load_dotenv('.env'); print(os.environ['SUPABASE_DB_URL'])")
npx --yes supabase db push --dry-run --db-url "$DB_URL"
```

Apply the migration **before** deploying an `app.js` that calls a new RPC.

**SSH to github.com:22 is blocked on this machine.** Push over HTTPS:

```bash
git -c credential.helper='!gh auth git-credential' \
  push https://github.com/theboban5/fb-mw.git <branch>
```

**`validate.py` aborts the build on any ERROR, and a failed build deploys
nothing.** That is the safety net, and it is why reporter writes go through RPCs
that re-check the same rules — one bad row must never be able to stop every
future deploy for everyone.

---

## Layout

```
build.py               entry point: fetch → validate → snapshot → render
validate.py            10 checks; any ERROR aborts before a page is written
src/dataset.py         the tab data layer (only place that knows a URL)
src/source_supabase.py Postgres → the same {tab: csv_text} the sheet produced
src/adapt.py           schema → renderer-ready per-league shapes
src/standings.py       table computation      src/scorers.py  goal aggregation
src/render.py          data → HTML (league, cup, club pages)
src/lineups.py         team sheets: folding + markup, shared league/national
src/hubs.py            club hubs + player profiles (cross-competition)
src/officials.py       referee + coach pages (the officials registry, 0024)
src/trending.py        the homepage carousel (the `trending` tab, 0030)
src/matches_page.py    /matches/ — every match on one date, any date
src/match_page.py      /match/<id>.html — a page per league/cup match
src/nt_match_page.py   /match/nt-<id>.html — a page per national-team match, 2026 on
src/home.py            the homepage shell: the day first, leagues beside it
src/og_card.py         a link-preview PNG per match (/og/match/), cached in CI
src/quiz.py            /quiz/ (Know Your Flames, 0067) + the banner on every page
src/derby.py           /derby/ — the referral race (0072), promoted 18 Nov
src/events.py          /events/ — every campaign and its winners; the site banner
static/report/results_grid.js  the matchday grid's rules, DOM-free and tested
static/report/fixture_import.js  the fixture importer's rules, same bargain
static/report/error_report.js  what to report when a screen breaks (0052)
static/report/match_report.js  a club's match report → the match screen's editors
static/report/squad.js  a pasted squad/staff list → one person per line (0057)
static/report/stats.js  #/stats: periods, sums, the copyable sentences (0062)
static/report/pre_match.js  a team sheet as a line-up board: box text, name styles
static/report/compare.js  two teams side by side, last five: table, form, H2H
static/report/league_stats.js  leagues against each other: metrics, ranks (Compare tab + boards)
static/report/ideas.js  #/ideas: sorting, tag filter, quick-add, ▲▼ (0075)
static/report/entries.js  #/entries: who a pasted team name is (0076)
static/report/suggestions.js  #/trending's Suggested tab: state, publish args (0077)
src/suggestions.py     homepage cards the build works out, for approval (0077)
src/nt.py, nt_page.py  national teams (the nt_* tabs, /flames/ + /scorchers/)
src/search.py          the site search index
static/report/app.js   the reporter portal (one file, no framework)
supabase/migrations/   version-controlled schema; numbered, applied in order
supabase/functions/    Edge Functions — the only place a secret may live
social/                post-pack generator; never publishes, a human posts
data/canonical/        last validated fetch — drift baseline + audit log
docs/                  build output, served by GitHub Pages
```

---

## Things that are true and easy to get wrong

- **Never derive meaning by parsing an ID.** Always join through the tabs. The
  only sanctioned string transform is the competition slug for URLs.
- **The current season comes from `seasons.status == 'active'`**, never the clock.
- **`source_type=placeholder` rows render nowhere** — they parse, then vanish.
- **Own goals never appear in scorer tables** but do count in the Own Goals total.
- **A blank `player_id` means "not identified yet"**, renders as plain text, and
  earns no page. `CAF_MW_UNKNOWN` is the reserved id and must never become a link.
- **A name is a label on an id.** Wherever a row has a resolvable `player_id`,
  the name that renders comes from `players`, never from the row's own
  `player_id`-adjacent name column — goals always worked this way, team sheets
  do since 0022. It is what makes entering "A. Josephy" off a graphic safe:
  one rename moves every page. Fix names through `#/players` in the portal
  (`rename_player`, or `merge_players` for a duplicate), never by hand.
- **`hubs.player_page_ids` is the single source of which players get a page.**
  The pages, the search index, the national-team page and every team sheet's
  links all ask it. Deriving that set anywhere else is how a link 404s.
- **Position on a team sheet is optional** (league and national alike) — youth
  and lower-league sheets arrive as names and nothing else. Anyone without one
  renders in an unlabelled group, never dropped.
- **An unused substitute gets a page but not an appearance.** "Games played"
  must not quietly become "games named in a squad". Their match still shows on
  their profile, as a DNP row — a career is not only the games you played.
- **A referee and a coach are people now** (0024), by exactly the rule above:
  `matches.referee` is the name as reported, `matches.referee_id` is who that
  turned out to be, and a blank id renders plain text. Nothing was backfilled,
  and nothing validates the id columns — an unresolvable one degrades to text.
- **Graceful degradation is the house style.** Missing data renders *nothing* —
  never a placeholder, never a build failure. Most matches have no team sheet,
  most players no `dob`, most competitions no logo.

---

## Working on it

```bash
python3 -m unittest discover -s tests -q      # ~590 tests, ~2s, no network
npm test                                      # the reporter grid's rules, no deps
RLS_LIVE=1 python3 -m unittest tests.test_rls_live   # opt-in, hits real Supabase
DATASET_LOCAL_DIR=data/canonical python3 build.py --dist /tmp/site --no-snapshot
python3 -m http.server -d /tmp/site 8000      # then look at it at 390px wide
```

`npm test` runs `node --test 'tests/js/*.mjs'`. **There is nothing to install
and this is still not a Node project** — the root `package.json` exists only
because Node reads a bare `.js` as CommonJS unless a package.json says
otherwise, and the portal's modules are ESM because browsers load them that
way. It covers `static/report/results_grid.js`,
`static/report/fixture_import.js`, `static/report/error_report.js`,
`static/report/match_report.js`, `static/report/squad.js`,
`static/report/stats.js`, `static/report/pre_match.js`,
`static/report/compare.js`, `static/report/league_stats.js` and
`static/report/ideas.js`, `static/report/entries.js` and
`static/report/suggestions.js`, which import
nothing but each other; the
moment one of them needs `document` or `supabase`, its tests stop meaning
anything.

`python3 -m unittest discover` is **green**. It ended with one long-standing
failure until 7 Sep 2026 — the search index's raw-byte ceiling, which had been
raised once and gone red again sixteen days later. It is gone, replaced by a
shape assertion; see "A tripwire that fired on success" below.

Live tests (`*_live.py`) are skipped unless `RLS_LIVE=1`; they namespace every
fixture and clean up, and they never mutate a real match.

### Conventions worth matching

- **Comments explain *why*, and say what was wrong before.** The codebase reads
  like a series of decisions with their reasons attached, including the ones
  that were mistakes. Migration headers especially: `WHAT WAS WRONG`, then
  `WHAT THIS DOES`, then the trade stated plainly. Match that register — it is
  the most distinctive thing about this repo.
- **Mobile-first, always.** Most readers are on a phone. Check any UI change at
  ~390px before anything else. Tables scroll inside their own container; the
  page body never scrolls sideways.
- **CSS is hand-written** (`static/style.css` for the site, `report.css` for the
  portal). `v2-*` classes are the site's shared layer, `el-*` the newer shared
  components, `nt-*` national-team-specific, `rp-*` the reporter portal.
- **The reporter portal must never lose typed data.** Every save keeps its state
  on failure, every lookup is optional, and a failed player search still saves
  the name. A reporter is standing at a touchline on a weak connection.
- Reporter writes go through **RPCs** where a bad row could break the build
  (goals, team sheets), and plain RLS policies where it could not (media).

---

## Recent work (Dec 2026)

Homepage suggestions, migration `0077` — `#/trending` → Suggested,
`src/suggestions.py`:

- **The carousel still aged.** 0030 made it editable, and "Relive the
  Scorchers' run to the WAFCON Final" led from August to December anyway,
  because every card had to be thought of and written from a blank form.
  The one weekend preview ever written (Aug) is the card a colleague asked
  for every week.
- **The build suggests, an admin approves.** `suggestions.py` (pure, `today`
  passed in) writes `/report/suggestions.json` on every build: a weekend
  preview per league with 2+ fixtures left (Mon–Sun; the pick is the two
  sides highest in today's table), a round-up of the weekend just gone (Mon–
  Thu; its `why` says how many fixtures still have no result, because
  approving freezes the numbers), the Golden Boot race (national leagues at
  ≥80% scorer coverage only), upsets (4+ places, the table going IN), and a
  Player of the Week shortlist (goals first; 36 matches have a sheet). Never
  on the site unapproved — the user's call: "suggestions that can be easily
  approved", not cards that publish themselves.
- **One tap**: `publish_trending_suggestion` runs `save_trending_card`'s
  rules, then makes the card live with its `live_until` and `suggestion_key`
  (unique; a double tap is one card). "Edit first" is the ordinary editor,
  filled in, publishing through the same RPC. A suggestion's picture is that
  match's og card, copied into the trending bucket on approval; if that
  fails the card publishes text-only and says so.
- **Cards take themselves down**: the build drops a live card past its
  `live_until` (`TrendingCard.is_live_at`), and a windowed card leads every
  card without one. Approving one of a shortlist answers the rest
  (`group`). The rules are `static/report/suggestions.js`, tested.
- The home screen's Homepage button reads "Homepage · N to approve". The
  graphics "Save as homepage draft" now links results/fixtures boards to
  their first day's page (scorers boards stay blank: the portal has no
  slugs).
- **Deploy order**: migration first — the portal selects the new columns,
  so `#/trending` fails to load without it.
- Not built: a fan vote for Player of the Week, a Flames/Scorchers card,
  AI-written words, news links, and publishing a suggestion nobody tapped.

The Presidential FA Cup, migration `0076` — `/pfac/`, `#/entries`, and a
shootout box on the match screen:

- **FAM's new national knockout** (2026/27, the first): 99 teams, regional
  play-offs 28 Nov–27 Dec for sixteen places (four from each of the
  Northern, Central, Southern and Eastern regions), then a round of 32 with
  the Premiership's sixteen in January, final 20 March. `MW_PFAC`, a
  `type=cup` row, pinned first among the men's cups.
- **The play-offs are one stage, `po`** (`dataset.PRELIM_STAGES`), because
  FAM never numbers their rounds. Not a bracket round: the Bracket page
  says "N of M played" and links to Matches, where they come first and are
  filed by REGION — the team's `entries."group"`, labelling only `po`
  matches (`render_results(group_stages=)`). `KNOCKOUT_STAGES` is unchanged
  because nt_knockout shares it; validate check 7 reads `CUP_STAGES`.
- **Teams arrive a graphic at a time**, so `#/entries` (admins) adds them
  to an existing competition: paste the names, set the region once, and
  each name is offered the teams it could be (`entries.js`: rare shared
  words weigh most, one-letter typos count, FC is noise), a new team of a
  club whose other teams do not fit (Nsuwadzi Queens' men), or a new club.
  Only an exact name or alias is pre-chosen. `add_competition_teams` is
  told what each row is and never matches a name; a NEW club whose name a
  club already has is refused. The printed spelling is filed as a team
  alias (0046) so #/import matches it next time.
- **Shootouts**: `set_match_shootout`, its own save under the score on a
  cup match with a published level score. Not on the grid. A trigger takes
  a shootout off when a correction makes it impossible (check 7 would
  otherwise stop every deploy). The Airtel Top 8's 1-1s can have theirs now.
- **The first twenty matches** (ten results, ten fixtures off FAM's two
  graphics of 1 Dec) are `data/backfill/fam/pfac-2026-27-playoffs.json`,
  applied with `scripts/season.py`, which learned `po`, a team's `group`,
  a fixture's `home_pens`/`away_pens` and a competition's `level`. Existing
  teams are named by `team_id` there, because the graphics spell them their
  own way and `season.py` reuses a team only on an exact name.
- Not built: shootouts on the matchday grid and #/import, numbered play-off
  rounds, the seeding, and anything from the article's prize money.

A page per national-team match, no migration — `/match/nt-<id>.html`
(`src/nt_match_page.py`):

- **The Scorchers beat Thailand 8–2 and theirs was the one line on the
  homepage that went nowhere.** match_page.py was league-only by design, so
  an international had no URL to send anyone.
- **2026 on, both teams** (`FIRST_YEAR`), plus a fixture with no date yet,
  archive rows included. Not the RSSSF years back to 1957: mostly a date and
  a score, already on the year pages. Moving `FIRST_YEAR` is the whole of
  extending it.
- **One set of page ids with the league.** The keys are `NTMatch.page_key`
  ("nt-744", because nt ids are bare integers) and build.py unions
  `nt_match_page.page_ids` into `match_page_ids`' set, so
  `render.match_href_for` links both and og_card draws both under one sweep
  (`nt_facts`, flags grown 2× where crests go). Linked from the day view (the
  whole line, as league lines), every score on /flames/ and /scorchers/
  (`match_href` threaded like `player_href`), and every result on a player
  profile — league rows too (`Appearance.page_key`), which closes match_page's
  "links from player profile rows" gap.
- **What is on it**: scoreboard (home side first, `ours_first`), both sides'
  scorers, OUR sheet only, the group table filed under exactly this
  competition name (so WAFCON's, filed as "2026 Women's Africa Cup of
  Nations", reaches none of its matches), Malawi's form (never the
  opponent's — we hold only their matches against us), head to head counted
  `in_record`, the RSSSF credit on an archive row.
- Not built: officials (nt_matches has the 0033 columns; `NTMatch` does not
  parse them), the opponent's sheet.

`current_groups` (same day): the national-team home page drew every group
table the team ever had, so Yongchuan arrived under WAFCON's Group C. It now
draws the tables named exactly as the current competition, else all of them.

## Recent work (Nov 2026)

The ideas board, migration `0075` — `#/ideas`, admins only:

- **Every idea for the site had nowhere to live** — a stepper thumbs miss,
  a WhatsApp launch, "move to a private repo" — so nothing could be sorted
  or ticked off, and a thing done looked like a thing forgotten.
- **A kanban that is a list on a phone**: lane tabs with counts, one lane
  at a time; from 900px every lane is a column (`main.is-board`). The same
  markup either way — every lane is drawn and CSS shows the selected one.
- **Lanes are rows** (`idea_lanes`), added, renamed, reordered and removed
  under ⚙ Edit lanes; Done is never a lane. ✓ closes an idea into the
  Archive (`closed_at` + `outcome` done/dropped) with Undo in place of the
  card; Reopen puts it back in its lane. Delete is two taps and only for
  mistakes.
- Quick-add takes `#tag`, `!high`, `!low`. Tags are free text offered back
  as chips (most used first); sort is My order / Priority / Quick wins
  (small first) / Newest / Oldest; search covers title, notes and tags.
- **Never a Dataset tab**: `data/canonical/` is public, so plain RLS
  (`is_admin()` for reading too) and `tests/test_ideas_private.py` guarding
  the build. A draft typed into an open card survives a save elsewhere
  (`ideasState.drafts`), because every save redraws the board.

Bring your friends to the Derby, migration `0072` — `/derby/`, `#/ops?tab=quiz`:

- **A referral race before Bullets v Wanderers** (Sun 22 Nov): MK50,000 for
  whoever brings the most, two VIP tickets drawn among everyone else with 3+.
  A fan signs up and gets `/derby/?r=<code>`; a friend counts when they sign
  up through it with a NEW phone number, inside the window (Wed 18 15:00 →
  Sat 21 12:00 CAT), and was not already a quiz opt-in. Clicks are never
  counted: a refreshed page is not a person. UTMs ride the share buttons only
  for GA4's per-platform split.
- **`referral_rows` is the single definition of a counted referral**, read by
  the page's "you've brought N" (`referral_count`, anon) and the admin race
  (`admin_referrers`, `admin_referral_referees` for the verification call,
  `admin_draw_referral_tickets` — 0068's draw rules). A code belongs to a
  person, a window to a `referral_campaigns` row: the next race is one row.
- 0071's rules moved into `apply_update_signup` (0041's move);
  `submit_update_signup` is unchanged. Following on Facebook / the WhatsApp
  channel / LinkedIn is required and **self-declared** (`follows`): no
  platform lets a page verify it, so winners are asked to show it.
- **Shipped unlisted, promoted 18 Nov** after two rounds of trying it: the
  site banner points at it from `derby.ANNOUNCED` ("starts Thursday") to a
  few days after the close, and `NOINDEX` is off. `0074` opened the race
  the same afternoon (Wed 15:00, not Thu 00:00), with no referral yet made.
- **Written for people who do not sign up for things online** (second cut,
  `0073`): "1 friend who joins = 1 point", the prize in big type, and the
  flow as three lit steps (Join → Get your link → Share it). Joining jumps
  to "You're in! Now share it" with WhatsApp first. Follow is one tap per
  platform (the tick boxes are hidden state). A friend arriving reads
  "Chikondi invited you" (`referral_inviter`: a code's first name, nothing
  else). The prediction is gone for now; the columns stay for its own
  competition later.

Events and winners, no migration — `/events/`, and the site banner:

- **Winners outlive their campaign.** Know Your Flames' winners sat on
  /quiz/ under a quiz nobody could play, reached only by a banner that took
  itself down on the 21st. `/events/` is every campaign, newest first,
  "Coming up / On now / Finished" re-picked on the reader's clock, linked
  from every page's footer ("Quizzes, prizes and winners") and from /derby/.
- **A winner's name is typed once**: the cards are built from
  `quiz.QUIZZES` and `derby.WINNER_NAMES`, which the campaigns' own pages
  read. Photos are the one thing only this page has: `events.PHOTOS`, files
  under `static/events/`, shrunk before committing (copied verbatim;
  `test_events` holds each under 300 kB and fails on a missing file).
- **The banner speaks for more than one campaign**: `quiz.strip` renders any
  list of segments, each with its own link and icon, first match wins;
  `events.banner` puts the Derby's in front of the quiz's. `render.footer`
  takes the page's prefix now, for the one link it carries.

Know Your Flames, migrations `0067`–`0068` — `/quiz/`, `#/ops?tab=quiz`:

- **A prize quiz to bring visits to the Flames pages** around Egypt (Cairo
  13 Nov, Lilongwe 17 Nov). Two rounds of three questions, every answer on a
  Flames page, each with a "Find it:" link to the tab it is on. Round 1
  (jerseys) closes 18:00 CAT on the 13th; Round 2 (tickets) opens at midnight
  after the match, because its first question is the Cairo score, and closes 10:00 CAT
  on Monday the 16th (0069 moved the opening to midnight, 0070 the close).
- **`quiz.QUIZZES` is the single source** for the page; 0067's seed carries
  the same windows and question ids for the database, and `test_quiz` fails
  if they disagree. The page ships every round and every closed-state message,
  with the one the build saw showing; `static/quiz/quiz.js` re-picks it on the
  reader's clock, and the database enforces it on its own.
- **The schema's first anon write**, against 0052's stated trade. A quiz you
  must sign in to enter is one nobody enters, so the endpoint is made small
  instead: one function, no table grants, one entry per normalised phone, a
  row cap per round, a honeypot. No per-IP limit, deliberately: Malawi's
  mobile networks put many subscribers behind one address.
- **The entries never reach the repo.** Not a tab, so not in
  `data/canonical/`; `scripts/quiz.py export` refuses a path inside the repo.
  `draw` marks against `QUIZZES` (and nt_matches for the score), picks with
  `secrets.SystemRandom`, and records the pool and key in `quiz_draws`.
- **`#/ops?tab=quiz` (0068) is where the campaign is run**, admins only:
  per round the entries, how many got every answer right, who wants updates,
  a CSV of each round and of the subscribers (made on the phone), and the
  draw. The answer key moved INTO `quizzes` so the database marks entries
  itself (`answers @> key`), and the Cairo score is read from nt_matches, so
  until that result is entered Round 2 cannot be marked or drawn.
  `admin_draw_quiz` is two taps, uses `gen_random_uuid()` order, and a redraw
  leaves out everyone already drawn: the replacement for a winner who cannot
  be reached is a new person, and a new `quiz_draws` row. `scripts/quiz.py`
  does the same from a laptop.
- **A banner, not a pop-up**, on every page that has a search bar
  (`render.BANNER`, emitted by `search_widget`), until the last round closes.
  Its inline script re-picks the words on the reader's clock, removes it once
  the campaign is over (a page built on Sunday is still served on Tuesday),
  and remembers a dismissal per round.
- Consent: contacting a winner is required to enter; updates are a second,
  optional box. That list is the subscriber list. A WhatsApp channel cannot
  be joined on anyone's behalf, so `WHATSAPP_CHANNEL_URL` is a follow button
  (empty: none yet).

The men's national team page, no migration — `/flames/`:

- **19 `MW_M` rows sat in `nt_matches` with nowhere to render.** `nt_page`
  was the Scorchers' page, with their name and URL as module constants, so
  the men's results, line-ups and squad were in the data and on no page —
  and on `/matches/` the Flames' friendlies in Ethiopia rendered under a
  "Malawi Scorchers" card linking to the women's page.
- **`nt_page.PAGES` is the single source of which national teams get a
  page** (`TeamPage`: code, slug, display name, nickname). build.py builds
  one per entry, and the homepage row, the search row and the day view's
  card all ask `page_for(team_code)`. The day view is one card per team now;
  a team with no page (the youth sides) gets a card under its `team_name`
  that links nowhere.
- The fallback feature card is still the Scorchers' hand-written WAFCON one.
- Next: the RSSSF archive. Decided: opponents as printed ("Swaziland",
  "Zaire"); unofficial (`*`) and pre-independence matches shown, marked
  unofficial, and left out of the record totals; a History tab with
  head-to-head and the record.

Every Flames international since 1957, parsed, no migration yet —
`scripts/rsssf_nt.py`:

- **RSSSF's "Malawi - List of International Matches"** (Barrie Courtney),
  fetched once to `data/backfill/rsssf/malaw-intres.html`: 710 matches, 35
  of them `*` (unofficial), 788 scorer rows. `parse` writes a REVIEW file,
  `nt_mw_m.json`, one match per line; nothing loads it yet, because an
  unofficial flag, an abandoned status, a stage and a year-only date (1957)
  need columns nt_matches does not have.
- **The table is NOT the answer key here**, unlike the Super League's.
  RSSSF's by-country summary is hand-kept over decades and disagrees with
  itself (its rows sum to D199 L249 F790 A838, its TOTAL says D201 L247
  F793 A840; its São Tomé row is arithmetically impossible). The site
  follows the lines. Every remaining difference is PINNED in
  `nt_names.json` `table_differences` with both figures and a reason, and
  parse fails on a new one, a moved one or a stale pin — so the check still
  catches a misread line, a lost wrap or a dropped `*`. The one exact
  figure, 25 unidentified scorers, agrees.
- Two lines contradict themselves and are settled by the page's other
  statements (`corrections`): Kenya 1984 printed `w 1-1` (a draw), and
  Swaziland 2004 printed `d 1-1` with two scorers (2-1).
- **Names** (`nt_names.json`): the name of the day, RSSSF's capitals and
  abbreviations undone; `country` groups head-to-head across a rename
  (Swaziland/Eswatini, Zaire/DR Congo) but keeps the Rhodesias apart from
  Zambia and Zimbabwe, as RSSSF does. Venue codes carry date ranges.
- **Against nt_matches**: two of the 2025 COSAFA dates are wrong in the
  database (Namibia was 8 June, Angola 10 June); Equatorial Guinea (awarded)
  and every 2026 match are not on RSSSF, which stops in Jan 2026.
- **The load, migration `0066`** — `rsssf_nt.py apply [--dry-run]`:
  nine columns on nt_matches (see DATA_MODEL) and `abandoned` as a status.
  It pairs with the live table by opponent and score within ten days,
  corrects a paired row's DATE and fills its blank archive fields, never its
  score, status or goals; everything else inserts as `backfill`, Malawi's
  scorers as name-only nt_goals rows. Ids are the next integers, because
  `next_nt_id` (0012) casts every id. A neutral ground stores
  `home_away='away'`. Plain inserts, so a taken id fails rather than
  overwrites; a second run plans nothing.
- **The pages** (`nt_page`, both teams): Results is the latest year, every
  other year `results-YYYY.html` behind render.season_nav's picker ("Past
  years"); a **History** tab — Head to Head (by `opponent_country`, each a
  `vs-<slug>.html` of every meeting), By Competition, Biggest Wins, Heaviest
  Defeats — counting only `in_record` and saying how many it left out. The
  RSSSF credit (`_credit`) goes on any page showing a row whose source_ref
  is rsssf.org. Home's "current competition" is now this EDITION
  (`competition_results`: a run with no gap over 400 days back from the next
  dated fixture or the latest result), because a competition name has no
  year. A group table with no figures at all renders nothing.
- **Deploy order**: migration, then the code (source_supabase selects the
  new columns, so the code first fails every build), then the results
  pages, THEN `apply`. Rehearsed against a snapshot copy: validate passes,
  but results.html is 471 kB with 715 results, and the Home tab's "current
  competition" (AFCON Qualification, no year in the name) pulls in every
  qualifier since the 1970s.

League stat boards, no migration — `#/graphics?type=leagues`:

- **The Compare tab's figures, as posts.** Admins could see which league
  scores most and where clean sheets are kept only on `#/ops?tab=compare`,
  and the only way to post it was a screenshot. Three boards from the same
  two views (`ops_competition_stats`, `ops_team_stats`): **League ranking**
  (one figure, a bar per league — or per level or category, summed),
  **Season in numbers** (up to four figures, the top three in each) and
  **Top teams** (a team metric across the leagues ticked). Square or story,
  download / copy / share; no homepage draft.
- **One definition of every figure.** The metrics, levels and categories
  moved out of app.js into `league_stats.js`; the Compare tab imports them,
  so a board cannot print a number the admin screen disagrees with. Scorer
  coverage is `board: false` — a fact about our data entry, not football.
- **A league under the minimum is left off and named** (default 20 played).
  Mangochi's U14 league has played three at 4.67 a game and would top every
  scoring board. Every bar prints its denominator.
- **Joint means level AS PRINTED**: regional and district football both read
  2.93 (2.932 v 2.930), so they are "=1", not 1 and 2. A cut never splits a
  tie unless keeping it would flood the board (`cutAt`).
- **The leagues are picked by section, not filtered.** The tick list is
  grouped National / Northern / Central / Southern (`competitions.region`,
  `regionGroups`), each with a tick-all, under one-tap picks (Women's,
  Youth, District, Southern…) that tick exactly what they match. The
  board's subtitle names what every ticked league shares
  (`describeSelection`). Nsanje's two leagues have no region and sit under
  "No region set" rather than being guessed south.
- Not built: one league across seasons as a trend (the Super League's ten
  seasons are there now), and a minimum for a level or category's sum.

Past Super League seasons, no migration — `scripts/rsssf.py`, `/sl/2025/`:

- **The site only knew the season being played.** RSSSF's Malawi pages carry
  every Super League result since 2006 under date headers, and the final
  table. 2016–2025 are in (nine seasons, 2,160 matches; there is no separate
  2021). The pages are **fetched once and committed** under
  `data/backfill/rsssf/` — RSSSF has no API, changes rarely, and nothing at
  build time talks to it. Latin-1, some with bare-CR line endings.
- **The table is the test.** `parse` recomputes RSSSF's final table from the
  parsed results with `src/standings.py` and refuses to write unless every
  team's P W D L GF GA Pts and position agrees. All nine agree. It is what
  caught "Civil" (RSSSF's own typo, 2018) and the tiebreak below.
- **Names are a human decision**, in `names.json`: every spelling ("Bullets",
  "Be Forward Wanderers", "Kawinga FC") to today's team_id, or to a new club
  (Wizards, CIVO United, Max Bullets, Nchalo United, Baka City…). Old names
  file under the club as it is now, following RSSSF's rename notes; the site
  shows today's name in every season (one `display_name` per team). **A
  licence handed on is not a rename**: EPAC United ceded its place to Civil
  Service United in 2017 and was dissolved, so it is its own club, against
  RSSSF's "renamed" note. The 2017 Blantyre United is not the club whose U16
  side plays now (`"new_club": true` in season.py stops the name match).
- **League names**: 2016–2017 are "TNM Super League"; 2018 on carry no
  sponsor and render as "Super League of Malawi".
- **Loading is `season.py apply`**, which grew a `season` block (creates a
  past season, always `complete`), scored fixtures (`status`, goals,
  `source_type=backfill`, `source_ref`, `confirmed` — `unconfirmed` would
  asterisk 2,000 matches) and `points_adjustment` on a team.
- **No matchday is stored.** 2022 has 33 "weeks" for 30 rounds, 2023 prints
  rounds for the first half only. A wrong matchday is worse than none, so the
  archive's Matches tab groups by month (`build._by_month`, through the cup's
  md_labels) and there is no Season Overview.
- **Head to head now breaks a full tie** (`standings._head_to_head`) before
  the name: Blue Eagles and Moyale Barracks finished 2023 level on points, GD
  and goals; Moyale took four points off Blue Eagles, who went down. This
  reorders a CURRENT table too, but only between teams level on all three
  who have met.
- **Archives** (`adapt.archive_competition_seasons`, the single source): the
  same `_build_league` one directory down, no arrows, no score links, a team
  linked to its hub only where one exists, an RSSSF credit on every page
  (RSSSF's condition for copying). A season picker on every table. Club hubs
  get a Past Seasons table. Women's Premiership 25/26 gets `/wp/2025-26/` by
  the same rule, and leaves `/matches/` with every other archived season.
- **Deploy order matters**: the code must be live before the rows are
  applied, or the old `matches_page.collect` writes a day page for every
  Saturday since 2016.
- Not built: 2006–2015 (same pipeline, more defunct clubs), era names, cups
  and the National Division from the same pages, scorers (RSSSF league
  pages have none).

Comparison and form boards, no migration — `#/graphics?type=compare`:

- **Match comparison** (both sides' position, points, W-D-L, goals, clean
  sheets and more, mirrored bars, form chips, top scorer, head to head) and
  **form guides** (one side's last five, or both). Picked by match; a match
  screen links to it for admins. Every figure is computed, never typed: the
  reporter chooses rows with tick boxes and that is all the editing there is.
- **The period is this competition, this season, strictly before the
  match's date**, so the position matches the site's table
  (`compare.leagueTable` is src/standings.py's sort, clusters included) and
  a board drawn after the match still describes it going in. Head to head
  is every earlier meeting, any competition or season. A cup has no table,
  so no position or points row.
- **A top scorer only when every goal has a scorer row**; otherwise the row
  is left off and the screen says how many of how many — the board is
  posted publicly (stats.js's rule for cards).
- **Fixed on the way**: `.rp-btn` set `display`, which beat the `hidden`
  attribute, so every button shipped hidden was showing — Copy and Share on
  phones that cannot do either, Save as homepage draft on Line-ups, Remove
  photo with no photo.

Pre-match reports, migrations `0064`–`0065` — `#/graphics?type=lineups` and
the match screen's "Fill in from a match report":

- **FAM's competition system issues a PDF per match**: both XIs and benches,
  shirts, captain and keeper (icon badges, no text behind them), staff,
  officials, and a registration number beside every name. 0064 lets the
  report-imports bucket take a PDF, and import-extract sends it as a
  `document` block, so the model reads the text layer AND sees the badges.
  It is the existing report pass (`REPORT_PROMPT` explains the layout), so
  it stages through the match screen's review exactly like a club report.
- **Line-up boards** (`pre_match.js`, `graphics.js` `lineup_team` /
  `lineup_match`): one team's XI or both, square or story, optional photo,
  surname / initial / full names, with a shared surname taking its initial
  back. The text box IS the editor, in the paste box's format, so a saved
  sheet, a read PDF and a typed list are one shape. The board saves nothing;
  "Save these to the match →" opens the match screen holding the same
  import, so the model is paid once.
- **The first sheet saved linked 11 of 37 names** — the rest were new to
  the site, and the reader never invents a player. 0065 makes the number the
  identity: a staged row carries `reg_no`, `fam_players` links by it BEFORE
  names are tried, and on save `register_fam_players` links the holder,
  attaches a new number to a linked player with none (never a second one —
  a wrong name-link must not poison every later sheet), and CREATES anyone
  unlinked, always as a new id. A tick box on the sheet says so before the
  tap and can be unticked. Created players that share a name with someone
  are named in the flash, for #/players to merge; `merge_players` carries
  the numbers.
- **The numbers live in `player_fam_regs`, not on `players`**, because
  `players` is published in `data/canonical/` and the number carries a sex
  and a birth year. No table grants; two functions.
- Not built: FAM numbers for coaches and referees (read, kept in
  `report_imports.extracted`, not stored), matching a match by FAM "Match
  No", and the PDFs as eval cases (personal data).

## Recent work (Oct 2026)

Stats for any period, and "publish without match officials?", migrations
`0061`–`0062` — `#/stats`, `#/ops?tab=officials`:

- **The reporters asked for the sentences they post**: "27 goals on matchday
  15 in the FDH Bank Premiership", "4 red cards this weekend across all
  leagues", and which referee shows the most cards. The Compare tab (0039)
  could say none of them: admin-only, grouped by competition-season, so it
  had no idea what a weekend is, and nothing about cards.
- **`#/stats` is every reporter's**, because everything on it is public on
  the site. `stats_match_facts` is one row per played match (never a
  walkover), raw counts. The PERIOD is the query (a date range, the active
  season, or one competition's season for a matchday) and the COMPETITIONS
  filter locally, so any combination is a tap. A weekend is **Fri–Sun** and
  the label always prints the dates. Paged past PostgREST's 1,000 rows,
  because a season is already more than that.
- **Cards are a team sheet's and nowhere else**: 34 matches have one. Every
  card figure prints its coverage, and the copyable line only claims a total
  when every side in scope has a sheet ("1 red card in the 1 match with a
  team sheet" otherwise). That line gets posted publicly, and a red-card
  total built from two sheets is a false statement about every other match.
- **`goal_type` was already there** (penalty, free kick, header, open play,
  own goal) and never shown. It is now, with "recorded for N of M goals".
- **16 of 1,085 played matches named a referee, and requiring one was the
  wrong fix**: a score that cannot publish until someone finds the referee
  never reaches the site. So Publish ASKS. On the match screen the question
  replaces the button in the sticky bar. On the grid and the import the same
  button asks once, then becomes "Yes, publish without match officials",
  held against exactly those rows (`officialsAckKey`), so changing the batch
  asks again. "Match officials" means the four of them, never the coaches.
- **The answer is recorded** (`officials_skips`, `skip_match_officials`) as a
  separate fire-and-forget call AFTER the publish, because a result must
  never wait on its own audit note. That is what separates "the reporter
  looked" from "nothing asked" on the Officials tab: named / published
  without / never asked, per competition (`ops_competition_officials`
  counts `ops_match_officials`, 0056's arrangement).
- **Unknown never asks.** `grid.hasMatchOfficials` is `undefined` when the
  columns were not fetched, and the match screen does not ask while its
  detail block is still loading. The grid's query carries the four names, and
  `MATCH_FIELDS` deliberately does not (the home list, see drawDetail).
  `#/import` looks them up once at publish time.
- **A referee typed and not saved goes with Publish** ("+ officials" on the
  button), after the score, like staged scorers.
- **Fixed on the way**: `drawMatch` added its stepper listener to `view`,
  which outlives every draw. After a publish redrew the screen, one tap on +
  moved the score by two. It is on the buttons now.
- Not built: cards without a team sheet (a table, an RPC and validate rules
  of their own, deferred until the coverage numbers have been seen), top
  scorers for a period, and officials on the grid itself.

A merge stopped the site, migration `0060` + `validate.py`:

- **`merge_players` deletes the loser, and check 8 (drift) made that fatal**
  — 0032's fixture-delete trap one table over. On 24 Oct a stray "Kumwembe"
  was merged into the real one and every build failed on "players player_id
  'CAF_MW_001235' … is gone"; a matchday's results published in the portal
  and never reached the site. `check_drift` now reads a missing player as a
  WARNING when an alias says `merged from <that id>` on a player who still
  exists (`_merged_players`) — merge_players writes exactly that and nothing
  else does. Any other vanished player is still an ERROR.
- **It had only cleared by accident**: `next_player_id` was max+1, so the
  next player created was handed the freed id and the check saw it "come
  back" — CAF_MW_001235 is now Moses Shaba. 0060 gives it a sequence started
  past every live id and every merged-away one, never behind the table
  either. Ids now have gaps; nothing reads meaning into the number.
- `#/players` also creates a player now (type the name, pick league + team →
  `create_player` then `save_squad_player`), and the match screen shows a
  sheet row under the player's name rather than the one typed on the sheet
  (`canonicalSheetNames`, `clubSquad`), so a rename reaches the editor.

Backfilling team sheets fast, migration `0059` — the match screen's paste box,
`#/squad`, and `#/ops?tab=lineups`:

- **The paste box read one name a line and linked only an exact match**, so
  every FDH graphic ("31. MKUNGULA", a bench run together as "01.SANDE 3 12.
  LUNGU") and every "J. Banda" arrived unlinked. `static/report/lineup_paste.js`
  (DOM-free, `tests/js/test_lineup_paste.mjs`) reads the three shapes clubs
  post: numbered graphics, "Bullets XI: a; b, c (C)" sentences, and full
  reports with both teams, substitutions inside the starter's brackets
  ("29 Gumbo (8 Paul Master 46’)"), a colon-less "Substitutes not used", and a
  Match Statistics block that is skipped. The old one-a-line format parses
  exactly as before; `parseTeamSheet` in app.js is gone.
- **The shirt is the tiebreak, never the evidence.** `matchRowsToSquad`
  (match_report.js, beside `findPerson`) links "MWALE" when the squad has one
  Mwale, and "23 MWALE" when it has two and only one wears 23. One player, one
  row, settled to a fixed point. `linkToSquad` (the AI report path) uses it
  too. `compatible()` ignores a Jnr/Jr/Snr suffix to find the surname, and
  `personCandidates` prefers whoever carries it.
- **A paste is a review, not rows.** "Read these names" shows each printed line
  and who it turned out to be: green (squad), amber (pick one, with clubs),
  new (create on Add, name editable — type the first name if you know it).
  Names the squad cannot place are searched (`sq.resolveSquadName`, 0057's
  rule). Untapped amber rows go on as names, never dropped. A block whose
  heading names the other team goes to that team's sheet; one that cannot be
  placed asks. "Rename them to 'Joseph Banda'" is offered when the printed
  name is fuller than the saved one. "Player of the Match:" sets the star.
- **0059: `save_lineup` registers everyone it identifies** for (team, the
  match's season), add-only, shirt blank — a registered shirt beats the
  tally in `clubSquad`, so copying one match's number would freeze it. Plus a
  one-time backfill from this season's sheets.
- `#/squad` offers "players who have played, scored or assisted for this team
  this season and are not on the list" as green staged rows (`squadFromMatches`).
- **The walk:** ops lineups rows link with `&walk=lineups&comp=&team=`; the
  match screen opens that side's paste box, offers "Skip — no sheet found"
  (sessionStorage), and once that side is saved, "Next missing →".
- Squad chips sort by shirt, and a number in the filter box finds that shirt.
  `clubSquad` no longer counts an own goal's scorer as this club's player.
- Not built: a bare shirt number with no name ("23") linking anyone.

A team's squad and staff, migration `0057` — `#/squad?team=<team_id>`,
reached from each card on `#/teams`:

- **The table was already there.** `registrations` (player, team, season,
  shirt) has existed since 0001, is read into the Dataset and repointed by
  `merge_players` — and had never had a row, because nothing could write one.
  A squad list IS that table. Staff are new: `team_staff` (team, season,
  official, free-text `role`) against the officials registry, kind `coach`,
  which here means "on a team's side of the touchline" — so a head coach
  typed on the squad screen is the id the match screen's coach box finds.
- **A squad arrives a few names at a time, so everything is one person at a
  time.** `save_squad_player` / `save_squad_staff` add or update ONE row;
  there is no whole-list save, because save_lineup's shape would make "add
  these three" mean "forget the other twenty-five". The whole website list
  and three names off a signing graphic go through the same paste box.
- **NULL leaves a field alone, '' clears it.** Shirt is the registration's;
  position, `dob`, `birth_year` and `photo_path` are the person's, on
  `players`. Adding an existing player from a pasted line must never clear a
  date of birth another reporter entered. The row editor sends every field
  (it shows them all); the paste sends only what the line said.
- **An age is a `birth_year`, never an invented date** — current year minus
  age, one year late for anyone whose birthday is still to come. A date sets
  the year from itself; an age contradicting a stored date is refused and
  names the date.
- **Who each pasted name is** (`squad.js` `resolveSquadName`): on the list
  already → updated; someone this team has fielded, scored through or listed
  → linked, findPerson's unique-or-nothing; a similar name elsewhere →
  offered with their club (0034), and the row waits amber while the greens
  add; nobody → new. A search hit is never green on its own.
- Photos: a public `squad-media` bucket, `players/<id>/…` and `staff/<id>/…`,
  shrunk to 800px on the phone. Any live reporter may upload; a path reaches
  a row only through the RPCs, which carry `can_name_team`. Nothing deletes
  an object.
- **The payoff inside the portal:** `clubSquad` reads this season's
  registrations, so the team-sheet editor offers a squad as chips before the
  first sheet exists, a registered shirt beating the tally; `search_players`
  counts a registration as a club hint. `merge_officials` repoints
  `team_staff`, or its FK would refuse every merge.
- **Sources, migration `0058`**: one `squad_sources` row per team per
  season — the squad's, not one per person, because one club page gives
  twenty players. Written whole by `set_squad_sources` (the match source
  box's rule, not 0055's append), 2,000 characters, readable only by a
  signed-in reporter, never in the Dataset.
- **What renders: position only** (a profile's fallback when no sheet says
  otherwise), so a save nudges a rebuild. Not built: a squad page on the club
  hub, photos and ages on profiles, `team_staff` in the Dataset, past
  seasons' squads, `browse_players`' Team filter reading registrations, and
  carrying a loser's dob/photo through `merge_players`.

Whose team sheets are missing, migration `0056` — `#/ops?tab=lineups`:

- One row per team per competition, worst first: "✓ lineups up to date" or
  "⚠ N lineups missing", and the red chip opens those matches
  (`&team=<team_id>`), newest first, each linking to `#/m/<id>` where "Fill in
  from a match report" lives. A sheet is one SIDE's, so the unit is the team —
  the job is finding that club's reports.
- `ops_lineup_sides` (a row per side of every played match, `has_lineup`) and
  `ops_team_lineups` (its count per team) — the second selects from the first,
  so a chip and its list cannot disagree. 0016's arrangement; admin gate in
  each body, anon revoked.
- `played` only: a walkover has no sheet to find. Any lineups row counts — a
  partial sheet is the match screen's problem, not this list's.
- Competitions with sheets being entered sort first, then tier: tier alone put
  a district U19 league above the Super League. A league with no sheet at all
  stays folded — sixteen red rows are one fact.

Team sheets, cards and assists from a club's match report, migrations
`0054`–`0055` — **on the match's own screen** ("Fill in from a match report"),
and from `#/import`:

- **The match comes first.** The first cut sent a report through `#/import`,
  which has to MATCH it before anything else, and a club report is the hardest
  thing there is to match — the first real one came back "these teams meet
  more than once". On `#/m/<id>` the reporter has already said which match:
  link, text or screenshot → `extractImport(id, "match_report")` →
  `runReportOnly` (the report pass alone, one call) → `stageReport`. The
  resolver is asked only which way round the report printed it, with
  `orientationByName` behind it for a name it has no alias for.
  `createImport`/`extractImport` are lifted out of `renderImport` for this.
- **0055 `add_match_source`** appends the report's link to `source_ref` —
  comma-separated, the format reporters were already typing two links into
  one box with; a duplicate is a no-op, and nothing is ever replaced. The
  score screen's source box still edits the whole column, so it is brought up
  to date when it still shows what was saved.

- Only 32 matches had a team sheet, every one typed a row at a time, while
  every FDH Bank Premiership club publishes a full match report: XI, bench,
  subs with minutes, cards, captain, man of the match, scorer AND assister,
  coach, all four officials. **Every column for that already existed** —
  cards are booleans on `lineups` since 0018. What was missing was a way in.
- **A match report is a results import with one row, read twice.** The first
  pass is the results schema exactly as it was, plus `document_kind:
  "match_report"`, so the matcher, the team fixer and the score's
  `channel='import'` are unchanged. Only when it says `match_report` does a
  second pass run with `REPORT_SCHEMA`/`REPORT_PROMPT` (players with side and
  role, subs, goals with assister, cards, officials, coaches), and
  `mergeReport` puts it on `results[0]`, swapping sides if the report printed
  the fixture the other way round.
- **The first version broke every import for an hour.** It grew each results
  row instead, stayed inside both PUBLISHED limits (16 `anyOf`, 24 optional
  parameters) and hit the unpublished one: **"The compiled grammar is too
  large"**, on every results and fixture import too, because they share the
  schema. Reverted within minutes; the shape now cannot repeat it — the report
  schema has no optional and no nullable property (a test says so), the
  results schema is pinned field by field, and a failed second pass leaves the
  result importable with `extracted.report_error` saying why.
- **The review is the match screen**, not a second sheet editor. The import
  review row links to `#/m/<public_id>?import=<id>`, and `stageReport` fills
  the editors that were already there: an EMPTY side gets the sheet (linked to
  the club's squad by `findPerson` — exact, then initial+surname or bare
  surname, **unique or nothing**); a SAVED side is only offered ("Use the
  report's sheet instead"), because `save_lineup` replaces a side whole. Nothing
  saves until a tap; "Save everything" runs sheets → amendments → new scorers →
  officials, each independently.
- **"Several fixtures" is a match report's commonest red.** Two clubs meet
  twice a season, and a club report's post date is not a match date the
  importer trusts (the page header carries TODAY's date too). So the review
  lists the resolver's candidate fixtures under a report it could not place,
  each a link to that match; `reportFor` accepts only a fixture the resolver
  listed, and the tap is the choice.
- **What cannot be placed is said, not dropped**: a card for a player on no
  sheet (one club's report has one sheet), a red card for a team manager
  (`is_player: false`; `lineups` holds players), a sub with no minute.
- **0054 `amend_match_goals`**: the assist was the point — 232 of 248 Super
  League goals had none and no way to get one short of delete-and-retype. Fill
  blanks, never overwrite; never make a goal an own goal, never give one an
  assist. The assist rules moved into `goal_assist_id`, called by
  `apply_match_goal` too (0053's move again).
- `htmlToText` decodes numeric entities: club reports are WordPress, and
  `Shema&#8217;s` reached the model as written. `max_tokens` 8000 → 16000.
- The eval takes a `.txt` case and scores sheets, subs and cards as sets;
  `ss-moyale-report` is its first case.
- Not built: card minutes and shots/corners (no columns), team-official
  cards, lineup provenance (`save_lineup` has no `p_import_id`).

## Recent work (Sep 2026)

A card per match, no migration — `src/og_card.py`:

- **A shared result previewed as the site logo.** WhatsApp and Facebook draw
  og:image and little else, so the scoreline, the reason the link was sent,
  was in the small print. `/og/match/<match_id>-<hash8>.png`, 1200×630: the
  competition and round, both crests, the score (or kick-off, or Postponed).
- **It had been costed and declined** at ~40 MB a build. Measured it is ~30 MB
  for 985 cards (the match pages are 19 MB), and the real cost was the
  drawing: ~35 s from nothing. So `deploy.yml` keeps `docs/og/match` in
  `actions/cache` and a build draws only cards whose hash is new; a warm build
  spends ~0 s on them. Stale cards are deleted, or the cache would grow by
  every edit. A first cut drew only matches near today; that meant a result
  shared a month later previewed as the logo again, so it was dropped.
- **The filename hashes everything drawn**, plus `og_card.DESIGN`. Chat
  clients cache a preview by image URL, so Friday's "v 15:00" must not come
  back on Sunday. It is also what makes the cache safe: a restored card is
  either still right or deleted. Bump `DESIGN` when the drawing changes, or
  the redesign ships under the old URLs (and a bump redraws all ~1,000 once).
- The font is `assets/fonts/Inter.ttf` (OFL), the portal's Inter converted
  from woff2 once, because loading woff2 in Pillow depends on its FreeType
  build and CI is not the place to find that out. Outside `static/`, never
  shipped. No Pillow or no font means no cards; the build carries on.
- 256-colour palette PNG: about a third of the bytes, no visible loss.
- `tests/test_og_card.py` holds the repo's first assertions about a page's
  `og:` tags.

Overdue results by matchday, no migration — portal home:

- The "Awaiting result" list was flat, and every card opened ONE match. A
  result is late a matchday at a time, so it is now one block per competition
  · matchday with **Fill in this matchday →** into `#/results?comp=&md=`,
  which takes the whole matchday in one publish. The "N matches need a
  result" box lands on the same blocks. No new query: `loadHome` already had
  every row.

A page per match, no migration — `/match/<match_id>.html` (`src/match_page.py`):

- There was no URL that meant "this match", so a result could not be sent to
  anyone. Scoreboard, scorers, open team sheets, form going in, the table with
  both sides highlighted (own cluster only; none for a cup), head-to-head. All
  of it is data the build already had; every section renders only when full.
- **`match_page.match_page_ids` is the single source**, `player_page_ids`'
  rule: every non-placeholder match in a built competition+season. The day
  view, results tabs and club hubs link through `render.match_href_for`, and
  a callback with no set links nothing.
- **A day-view line is now one link to the match**, a stretched `.dm-go`
  anchor — its team names are plain text there; the clubs are one tap on.
  On results tables the SCORE is the link. National-team lines are unchanged.
- Form and head-to-head read `ds.matches` by team_id, any competition or
  season, and never look forward: strictly earlier date, never the match
  itself (tests pin both). The table is today's, not a pre-match snapshot.
- Share button ships `hidden`: Web Share, else Copy link, else nothing. The
  preview image is the site's own; only the title names the match.
- ~20 kB raw / ~5 kB gzipped a page, ~19 MB across ~1,000 in the Pages
  artifact; `docs/` is not committed by CI, so git does not grow.
- Not built: links from player/official profile rows and the cup bracket.

The day is the front page, no migration — `/` and `/matches/`:

- **The homepage answered the question every visitor has on its SECOND
  page.** It led with a hero, a search box, a card *about* today's matches and
  a feature, then the competition list; the matches were a tap away on
  `/matches/`. It now IS today's `/matches/` page, FotMob's shape: date bar,
  one card per competition, one line per match.
- **One shell for both** (`src/home.py`). Every `/matches/YYYY-MM-DD.html`
  carries the same header and competition sidebar, so Yesterday is the same
  page with a different date, not a different kind of page. The sidebar is
  ~2 kB gzipped on each; that is the trade.
- **Three regions, one DOM order, CSS places them.** Phone: day, feature,
  leagues (a "Leagues" pill in the header jumps there). ≥960px: leagues are
  a sticky left sidebar. ≥1240px: the feature takes a right rail. A date with
  no football is `.is-empty`: one centred column, leagues straight under "No
  matches", feature after them.
- **The venue did not survive the move.** It was a second row on every match;
  it is still on the competition's results page, one tap from the card header.
- The day view used the V2 tables' hardcoded white, so it was a white slab on
  a dark page; it is theme tokens now. The date links take a `base`
  (`matches/` from the root) — `calendar.js` reads it from the inlined JSON.
- Gone: the "N matches on Sat" card (`landing_card`), the hero headline and
  tagline. The midnight hop (`today_script`) runs on the homepage too.

A matchday's scorers in one submission, migration `0053` — `#/results`:

- 0041 made a matchday's RESULTS one screen and left its scorers on
  `#/m/<public_id>`, one match at a time. The graphic that gives eight results
  is the same graphic that names the scorers under them, so the half that fills
  in top-scorer tables still cost eight screens. **The Women's Premiership has
  260 goals and zero goal rows** — that is an entry cost, not a reporting
  failure.
- `apply_match_goal` + `submit_match_goals`, which is **0041's move exactly**:
  the rules move out of `submit_match_goal` into one internal function with two
  callers, because two of them ARE validate.py check 5 and a second copy kept by
  hand is a bug with a date on it. `submit_match_goal`'s signature and behaviour
  are unchanged; browsers in the field keep working.
- **A flat list of goals, each carrying its own match_id**, not a list of
  matches each holding goals. Nesting would address a failure two indexes deep
  for no gain — every failure here is about one scorer.
- **It has to be a SECOND PASS**, and the block only renders on a row whose
  score is PUBLISHED. `apply_match_goal` refuses a goal on a match with no
  score, so offering the box earlier would collect names the database is about
  to reject. Closed until tapped: eight open scorer forms is unreadable at 390px
  and most rows never get one.
- **`teamId` is the side that BENEFITED and is always explicit.** For an own
  goal that is not the side the scorer plays for, and a rule reading "invert
  when own_goal" is one confident line from filing a goal against the wrong
  team, invisibly. The `<select>` asks, exactly as `sideButtons` does.
- **`gridRowHtml` grew a `scorers` flag that defaults OFF.** Both screens build
  rows with `grid.gridRow`, so `#/import`'s review rows would have grown the
  block on any already-played fixture — on a screen where nothing wires it.
  Buttons that do nothing.
- **Four layout bugs, all found at 390px and none by a test**: `.rp-btn` is
  `width:100%` so the × took a line of its own; the sticky publish bar went four
  elements tall and covered a grid row; `flex-basis:auto` on the name made it
  claim a line and push the × to a third (wrapping is decided before shrinking,
  so `min-width:0` does not save it); and `> span` also matched the SAVED badge
  beside it, so the two grew in step and the name wrapped to pay for it.
- **`DATA_MODEL.md` was right and the old brief was wrong**: an unidentified
  goal with a reported name *does* rank in the scorer table, under that name,
  with a blank `player_id` so nothing links (`src/adapt.py`). It earns no player
  page, and two spellings rank as two people — that is the whole cost, and it is
  smaller than "never reaches a scorer table". Only 6 of 1195 goals are
  unidentified: reporters do tap the picker, so the grid reuses it.
- `possessive()` — "Mighty Wanderers'", not "Mighty Wanderers's". The
  single-match screen had been getting this wrong since 0007 on nearly every
  club name in the country, and a 1-0 now reads "…only goal already has a
  scorer" rather than "All 1 of…".
- Not built: `resolve_scorer_candidates`.

Scorers from a picture, no migration — `#/import`:

- The AI has extracted scorers since 0042 and nothing ever read them: zero
  references to `extracted.results[].scorers` anywhere in the client. They
  publish now, through the **same rows, same block, same `submit_match_goals`**
  as a typed one — `wireGridScorers` is called on both screens with the same
  arguments.
- **No migration.** `resolve_import_candidates` copies fields into `raw` by
  name and `scorers` is not among them, but its `idx` is 1-based over
  `extracted.results` in order, so `extracted.results[item.idx - 1]` IS that
  candidate's row. Carrying it through `raw` would have been a migration to
  move data the client already holds.
- **The orientation goes with the scorer.** A graphic that drew the fixture the
  other way round has its scorers on the wrong side too, and `proposalFor`
  already swaps the scores for exactly that. A scorer left unswapped would be
  the same bug one field over, and it would look completely right on screen.
- **An own goal arrives with NO side and asks.** `team_side` is where the name
  was printed and `goals.team_id` is the beneficiary; on an own goal those are
  different teams and the picture only ever said the first. A `team_side` of
  `unknown` asks for the same reason. It stays in the list, renders amber with
  a "Which side?" `<select>`, and **`collectGoals` holds it back** — the greens
  around it publish, which is 0043's "publish the confident ones without losing
  the unresolved one" one row down.
- Staged automatically the moment their results publish, because they were read
  off the same picture as those scores and publishing was the only thing
  stopping them. Nothing leaves the phone until **Save scorers** is tapped.
- A graphic naming three scorers against a 2-1 stages what fits and says so,
  rather than producing a failure per line at save time.

**`SYSTEM_PROMPT` never mentioned scorers at all** — fixed the same day:

- The schema has asked for `team_side`, `own_goal`, `penalty` and `minute`
  since 0042 and the instructions defined none of them, so every scorer row in
  `report_imports.extracted` was read under a convention nobody wrote down. No
  fixture covered an own goal either (`WITH_SCORERS` is three ordinary goals),
  which is why nothing caught it.
- **`team_side` is now defined as WHERE THE NAME IS PRINTED** — an observation
  about the picture, not a conclusion about who the goal counted for. That is
  the extractor's existing bargain ("a date you inferred from context is worse
  than no date at all") applied to the one field where the two readings differ:
  `goals.team_id` is the beneficiary and an own-goal scorer plays for the other
  side. The prompt says outright not to move a scorer to the side it thinks the
  goal counted for, because graphics disagree with each other and moving it
  destroys the evidence.
- **Nothing is backfilled and nothing can be.** An own goal stored before this
  change has no fact to repair it from — which is exactly why `#/results` asks
  the reporter for the side outright.
- The prompt grew ~1,100 characters, which is one cache write on the first
  import after the deploy. It also sits it further above the 1,024-token
  minimum cacheable prefix on Sonnet 5 that the file's own comment names — it
  was close to that line before, and the stored `cache_read_input_tokens` will
  say whether that was ever costing anything.

A tripwire that fired on success, no migration — `tests/test_search.py`:

- The search index had a raw-byte ceiling "against indexing a whole category
  that does not belong". It **never once fired for that reason**. It was 80 kB,
  went red at 1,016 records, was raised to 120 kB on 22 August, and was red
  again sixteen days later at 122,392 — both times because players had arrived,
  which is the site working. A test everyone reads past is the `#/add` failure
  in miniature: not a wrong answer, an unread one.
- **It could not be satisfied honestly either.** The obvious shrink is to store
  an id and derive the URL from the type, dropping `players/` and `.html` from a
  thousand rows: **−21 kB raw and −0.6 kB on the wire**, because those prefixes
  are the most compressible bytes in the file and gzip deduplicates them to
  nothing. The ceiling was denominated in bytes no reader ever pays for.
- **And one total cannot separate the two failures.** Indexing every match costs
  ~52 kB; ordinary player growth is ~12 kB a month. Any ceiling generous enough
  to survive a year of success is one the mistake no longer trips.
- So the size assertion is now **gzip only** — 20.5 kB against 40 kB, the one
  number with a person on the other end of it, reached in about two years at
  the current rate. Beside it sit the two things the byte count was conflating:
  every row's URL must match **one of the five forms the build writes** (a
  category with no page needs a sixth form or a new type; both fail by name),
  and **mean bytes per row** stays under 120 (85 today) — rows getting *fatter*
  is worth catching, rows getting *more numerous* is not.
- Verified by injecting each mistake into the real index: all 872 matches as
  rows → caught; the same smuggled in under a new type → caught; a paragraph in
  every player's `meta` → caught; **another year of players → passes silently**,
  which is the whole point.

When a screen breaks, migration `0052` — `#/ops?tab=errors`:

- **`#/add` threw on every draw for a month and nobody said anything**, because
  of HOW it failed rather than how badly. The first draw painted "Loading
  teams…", the throw landed on the second, and the spinner stayed. On the
  connection this app is written for, a spinner that never resolves is not a
  broken screen — it is Tuesday. That is the failure mode to build against: an
  error a reporter can SEE gets mentioned; a screen that merely never finishes
  does not.
- Two halves, and the second is the one a reporter experiences: the error is
  recorded once per distinct problem per session, and `safeRoute` replaces the
  spinner with a sentence saying the screen did not draw, that it is not their
  connection, and that nothing they saved is gone. **Not the message and not a
  stack** — "Cannot read properties of undefined" is true, useless and
  frightening.
- **Nothing in the reporting path may throw.** It runs on a page that has
  already gone wrong, so every call is inside a try and the RPC's promise is
  swallowed. `record_portal_error` returns quietly rather than raising for the
  same reason, and caps at 20 an hour per reporter — the client dedupes too,
  and neither is trusted to be the only one working. 201 throws produce 2
  reports, verified in a real browser.
- **Four columns and no page contents**: route, message, stack, browser. The
  route is `/m/…` rather than the match id, and the query string goes, because
  it can carry a search term. Admin-only, not even the reporter who hit it.
- `ops_portal_errors` groups by route and message, so `#/add` would have been
  ONE line — "/add · Cannot read properties of undefined · 340 times · 11
  reporters · first seen 5 September". The urgent strip counts distinct broken
  screens, not hits, and puts them first.
- Anon is refused the RPC outright, so an error on the sign-in screen is not
  recorded. A real gap, and the right trade against an unauthenticated write
  endpoint on a public database.
- The tests caught the `token=None` trap `test_import_matching_live` warns
  about: a default of `None` behind `token or self.tokens["a"]` runs the anon
  check as an authorized reporter. It is invisible when the assertion is only
  about a status code.

Reading a fixture list off a picture, migrations `0049`–`0051` — `#/import`:

- **The extraction contract did not change.** It already asked for `date`,
  `kickoff`, `venue_raw`, `matchday` and `competition_hint` and already
  returned `document_kind: "fixtures"`, so every fixture graphic already in
  `report_imports.extracted` can be replayed. That is what 0042's "I have saved
  what was in it" was for.
- **A fixture graphic asks a different question.** A results graphic asks which
  fixture this is; a fixture graphic asks whether the fixture exists yet.
  Answering it with the results matcher returns "no fixture between these
  teams" on every row — true and useless.
- **The obvious use is not the useful one.** Both fixtures on the Super League
  MATCH DAY poster that prompted this were already stored with that date, that
  kick-off and those grounds — a poster CONFIRMS a top league's list. Where the
  list genuinely does not exist is district and youth football: MW_MDU14 has
  sixteen teams and zero fixtures, MW_MGDU20 ten and zero. So the state is on
  the row: `new` publishes, `existing_agrees` is a tick, `existing_differs`
  offers a correction through `reschedule_match`/`set_match_venue`. Detected in
  the resolver, not left to `insert_fixture`'s duplicate guard — "already in
  the list" arriving as a per-row failure AFTER publishing reads as an error
  and is the opposite of one.
- **The competition comes from the teams; the hint only ever breaks a tie**,
  and only between competitions `entries` already nominated. The tie is real:
  every Airtel Top 8 side is also a Super League side, so every row of a cup
  graphic shares two and votes for neither. A running intersection beside the
  vote is what stops the resolver giving up on every cup.
- **`import_venue_match` is `resolve_venue` with the insert removed.** That
  function mints an unknown ground and argues the case well — but every word of
  the argument is about a reporter TYPING it. A matched ground is pre-filled
  with the name `venues` holds; an unmatched one is left blank with the printed
  name beside it.
- **`import_kickoff`** turns "2:30 PM" into 14:30. A bare "2:30" is read as
  afternoon and FLAGGED, because that is an inference. The bare form requires a
  colon — `06.09.2026` in a kickoff field would otherwise become 18:09.
- `0050` is **0044's bug made again**: `v_reasons || 'literal'` resolves to
  array_cat and raises 22P02. It came back because 0044 repaired 0043 with
  `create or replace` in a NEW migration, so `0043_import_matching.sql` still
  contains the broken line — it is a record of a request, not the definition
  that is running. **To know what a function does today, grep the whole
  migrations directory for its name and read the LAST one.**
- `0051` is two things the live tests found: the competition was tested before
  the teams, so an unknown name reported "I cannot tell which league" instead
  of the one thing a reporter can fix; and the cup gap above.
- Not built: `document_kind: "mixed"` still goes down the results path.

How a result was submitted, migrations `0047`–`0048` — `#/ops?tab=submitted`:

- `match_change_log.source` defaulted to `'reporter'` from 0003 and **no
  function ever set it**, so a result a model read off a screenshot and a
  reporter approved was, in the audit trail, identical to one typed by hand.
  The row that answers "where did this come from" was already being written; it
  just was not being filled in.
- **The channel is derived, never claimed.** There is deliberately no
  `p_channel` argument. `submit_match_reports` takes an optional
  `p_import_id`, validates it exists and belongs to the caller, and the channel
  follows: an import means `'import'`, no import means `'grid'`,
  `submit_match_report` means `'single'`. So `source='import'` cannot appear on
  a row with nothing behind it. 0043's rule about confidence, one table over.
- **`match_change_log` is a MATCH audit, not a result log** — seven functions
  write to it (score, reschedule, venue, officials in two forms, matchday), and
  only the first records a channel. `ops_submissions` labels each row by which
  keys its payload carries, because none of the other six says what it was.
  Discovered by the CHECK constraint refusing to apply: eight rows already read
  `'admin'`, a bulk matchday correction made by hand with the secret key in
  August — 0003's own suggestion working as intended, so `'admin'` stays legal.
- **Nothing is backfilled.** 496 rows keep `'reporter'`, which now means "not
  recorded", and the screen says so. Inventing a channel for them would put a
  fact in an audit log that nobody ever observed.
- The day is bucketed in CAT in SQL (`at time zone 'Africa/Blantyre'`) and the
  clock time is formatted in CAT in JS, because a Malawian Saturday evening
  lands after 22:00 UTC and the two halves must agree.
- `submit_match_reports` was **dropped and recreated**, not overloaded: a
  defaulted parameter added by `create or replace` makes a second function and
  PostgREST's named call then matches both. Inside the migration's transaction
  the window is milliseconds, and the four-argument call every browser in the
  field makes still resolves afterwards — there is a live test that says so.
- `0048` is the `revoke all ... from anon` that `0047` forgot. **This project's
  default privileges grant new objects to `anon`**, which is why 0016 and 0039
  both revoke explicitly; the view's own `is_admin()` meant no row ever leaked,
  but it answered 200 where every other ops view answers 401. Caught by
  test_ops_live's access sweep, one line after adding the view to its list.
- Not built: the daily email roundup. No mail infrastructure exists at all —
  scheduler, provider, secret, renderer, recipients, SPF/DKIM — five new moving
  parts for what the screen already shows.

The names a league actually prints, migration `0046` — `#/teams`:

- An import came back **NOT MATCHED — MAFCO FC 1–2 MOYALE FC**. The database
  has Moyale Barracks. That is not an error in either of them, and the matching
  half was already built — `import_team_candidates` reads team aliases at tier
  2 and club aliases at tier 4, and 30 club rows were already in the table.
  **What was missing was any way to write one**: 0022 and 0024 file a person's
  old spelling as a side effect of renaming them, and nothing anywhere wrote an
  alias for a team. So the one repair a reporter could see the need for was the
  one the portal could not make.
- **The alias goes on the TEAM, not the club.** A club alias reaches every team
  of that club through tier 4 — Moyale Barracks *and* Moyale Sisters — so
  filing it there would turn a red row into an ambiguous one wherever a
  reporter covers both, which is the same fix failing more quietly. Tier 2
  resolves alone, and survives into next season because `team_id` is stable
  across entries.
- **The guard is the collision check.** `MW_MB` is Moyale Barracks and `MW_MR`
  is Moyale Reserve FC — different clubs — so a careless alias does not fail to
  match, it matches the wrong team and publishes a result against it. A name
  another team answers to at tier 1 or 2 is refused and the message names that
  team. Tiers 3 and 4 are deliberately not a collision: a team alias outranks a
  club name, so filing "Bullets" on the men's first team is how four Bullets
  squads stop being ambiguous, not a way of making them so.
- **Adding a name is a reporter's; removing and renaming are an admin's.** An
  alias references nothing and nothing references it, so a wrong one is one
  delete from repaired — unlike a duplicate club, which is why `create_league`
  is still the only way to mint one and `#/teams` has no "add a team".
- The unmatched import row **re-resolves through the same RPC** rather than
  patching itself: the matcher is the only thing allowed to decide which
  fixture a row is. What the reporter already typed on the other rows survives
  it (`currentEdits()` keys on `match_id`, because re-resolving reorders rows).
- **Recording a name needs no rebuild.** `src/search.py` reads `aliases` for
  competition and club ids only, so a team alias renders nowhere. `rename_team`
  does need one — a `display_name` is on the standings table and every fixture
  line — which is the other half of why it is admin-only.
- Not built: club-level aliases from the portal, and any way to add a team.

## Recent work (Aug 2026)

Reading results off a picture, migrations `0042`–`0045` — `#/import`:

- **The model reads, the database resolves.** There is no `match_id`,
  `team_id`, `competition_id` or `season_id` anywhere in the extraction schema,
  and `normalizeItem()` copies fields across BY NAME — so an invented id is not
  stripped so much as never picked up. A model asked for an id produces one:
  well-formed, plausible, and wrong in a way nothing downstream can detect.
- **It publishes through the grid, not beside it.** The review rows are the
  same objects `#/results` uses, drawn by the same `gridRowHtml`, wired by the
  same `wireGridRows`, published by the same `submit_match_reports`. That is
  why `gridRowHtml` and friends are at module scope — two screens draw them.
  Nothing here can put a result on the site that could not have been typed.
- **Green is pre-filled, yellow is offered, red is not publishable.** A yellow
  row never tapped simply does not publish and the greens around it still do —
  the brief's "publish the confident ones without losing the unresolved one",
  using the rule the grid already had rather than a second concept.
- **Confidence comes from evidence, never from the model.** `0043` decides it
  from how the name matched, how many fixtures the pairing has, whether the
  date agrees, and whether another team answers to the same name. The model's
  own certainty is not consulted anywhere in the system.
- **The scope IS the authorization** (`0043`): candidates come only from
  competitions the caller may report, so the review screen cannot show a row
  `submit_match_reports` would refuse. Batch consensus breaks ties and only
  ties, and always to yellow.
- **The Edge Function does not match, deliberately.** Matching needs
  `auth.uid()` and the function cannot call PostgREST as the caller — the
  `SUPABASE_ANON_KEY` slot holds a digest on a new-API-key project, which is
  the trap `trigger-rebuild`'s header records. So it does the part needing the
  ANTHROPIC secret, and the client does the part needing the REPORTER's
  identity (`resolve_and_save_import`, `0045`).
- `extract.js`, `provider.js`, `fetch_page.js` are plain `.js` importing
  nothing, so `node --test` loads them; `index.ts` is a Deno wrapper holding
  nothing that matters. 92 JS tests, no key, no network, no cost.
- **`report_imports` is evidence, not a write path.** The row is created BEFORE
  the model runs, so a failure still records what was submitted. Screenshots go
  in a PRIVATE bucket — never `match-media`, which is public because the site
  has to `<img src>` it.
- Two bugs the tests caught and no reading would have: `new URL()`
  canonicalizes `[::ffff:127.0.0.1]` to `[::ffff:7f00:1]`, so an SSRF check
  looking for dotted quads missed every IPv4-mapped address; and
  `collectReports` cleared `row.error` while both screens were calling it to
  render, so a failed row's reason was wiped before it was ever drawn.
- Not built: publishing scorers (read and stored, deliberately not published),
  fixture-list import (recognised and deferred, extraction kept), and an admin
  screen over `report_imports`.

A matchday in one submission, migration `0041` — `#/results`:

- A matchday is not a match, and the portal only knew how to report one. Eight
  results meant eight screens and eight round trips on one bar of signal, with
  the **same source typed eight times** because it is the same graphic. The
  grid is 0014's fixture form applied to scores: shared things once at the top,
  a line per match, one button, per-line answers.
- **`apply_match_report` is the whole point of the migration.** The rules moved
  out of `submit_match_report` into an internal function with two callers —
  `insert_fixture`'s relationship to `create_fixture`/`create_fixtures`,
  exactly. Every rule there is load-bearing elsewhere (score/status agreement
  is validate.py check 4, and an ERROR deploys nothing for anyone), so a second
  copy kept by hand is a bug with a date on it. `submit_match_report`'s
  signature and behaviour are unchanged; browsers in the field keep working.
- **Authorization once, then each row pinned to that competition and season.**
  Without the pin the single check would be about the competition the *client
  named* rather than the match it sent, and a reporter could publish into a
  league they are not assigned to by putting its `match_id` on a line.
- **`expect` is an optional conflict guard**, not a protocol. A row says what
  the client believed was saved; if the database moved while the reporter was
  typing, that row alone is refused with a sentence NAMING what is actually
  there, and the rest publish. A deliberate correction omits it — which is what
  the grid's "Replace 2–1" tap does, and why that tap means something.
- **A blank shared source leaves each row's own alone.** Already true since
  0008; it is what makes one box at the top of a screen full of history safe. A
  *new* result with no source anywhere is refused client-side instead: it is
  one tap to answer and the reporter is the only person who will ever know.
- **The rules live in `static/report/results_grid.js`, which imports nothing.**
  Which lines changed, what to send, how to fold the answer back — plain
  functions over plain objects, so "after a failure, is everything the reporter
  typed still there?" is an assertion rather than a person with aeroplane mode.
- It caught a real bug that no unit test would have: gating the score boxes on
  `isScored()` disabled them on `scheduled` — the one row every reporter opens
  the screen to fill in. `acceptsScore()` is the distinction, and looking at the
  screen at 390px is what found it.
- The conflict block is rendered for every already-decided row and shipped
  `hidden`, then revealed — the carousel-dots pattern. Redrawing the line the
  moment it became a conflict would throw away the box being typed into and
  take the focus with it, which is the team-sheet lesson below.
- Not built: scorers from the grid, and a season filter. The grid is also
  **Phase 2's review screen** — an AI importer fills these same rows and
  publishes through this same button. There is one grid, not two.

Comparing levels, migration `0039` — `#/ops?tab=compare`:

- The reporters asked how district football compares with regional and
  national, and youth with women's and men's. Nothing in the database could
  answer it: **`tier` is a rung inside one pyramid**, so the Super League and
  the Blantyre District U16 League are both tier 1; `region` names the regional
  FA and reads SRFA on both Blantyre *district* leagues; `governing_body` was
  blank on eight of twenty rows, all of them the district youth leagues the
  question was about. So `competitions.level` — `national | regional |
  district`, nullable, backfilled by id. Category needed nothing: `gender` +
  `age_group` already are the answer, and women's beats youth where both apply.
- **A competition with no level renders in an Unclassified bucket with a Level
  select beside it** (`set_competition_level`), because the only thing that can
  go wrong with a nullable column is a competition created without it, and the
  screen that notices should be the screen that fixes it. `create_league` takes
  `p_level` too. Nothing validates the value — the DB `CHECK` is the guard, and
  a wrong level is a wrong bar on one admin screen, never a failed build.
- `ops_competition_stats` / `ops_team_stats` are 0016's pattern exactly, with
  two differences that carry weight. They **span every season**, because every
  other `ops_*` view scopes to the active one and the Women's Premiership's
  only season is complete — scoping it the same way would drop the entire
  women's dataset from the screen built to compare women's football. And they
  **emit counts, never rates**: every figure on the tab is a ratio of two sums,
  so the browser regroups by level, category or season with no second
  round-trip and no second SQL definition of "goals per match" to drift.
- **A clean sheet belongs to a SIDE**, so a 0-0 is two and the denominator is
  `played * 2`. Counting matches would make the column mean something different
  in a league with more goalless draws.
- **The one visualisation is a bar** — label, track, figure — and that is the
  whole budget. A plotted axis is unreadable at 390px and a six-column table is
  worse; three elements with no script still read as text if the CSS never
  arrives. Every bar is one accent except Coverage, the only block where a
  short bar is a job rather than a fact about football.
- Not built: top scorers by segment. Scorer coverage is 100% in the Super
  League and **0% in the Women's Premiership** (260 goals, no goal rows), so
  that panel would render an empty women's column. Coverage says so instead.
  Discipline, positions, assists and attendance are out for the same reason.

Who a player plays for, no migration:

- A profile could name a club only from a team sheet, and 1007 of the 1060
  identified goals in this dataset belong to a match that has no sheet. So a
  ten-goal U20 scorer's page opened with his name and a table saying "10 —
  Mzuzu District FCB Katswiri U20 League", and never said who for. All 971
  pages name a club now.
- **A goal is evidence of a side.** `goals.team_id` was in every row the
  goals table was already counting — the same "who has actually worn this
  shirt" rule 0034 built for the portal's club hints. The scorer and the
  assister are teammates by definition; an own goal is read INVERTED (it
  names the beneficiary, so it says which side the scorer was not on, and a
  league match has only two), which is the whole record of seven players.
- `hubs.TeamCredit` is that fact and is deliberately weaker than an
  `Appearance`: which side and when, nothing about starting, so it can never
  be counted as a game played. `Career.side` picks between them — club over
  country, a team sheet over a goal, newest first.
- The competition under the club is a **level, not the last thing they
  played in**: a Super League season ends in the Airtel Top 8, which
  introduced nine players by a cup. `Career._level` prefers a league.
- `player_goal_credits` keys on (season, competition, **team**), so Goals by
  Competition names the club under each competition — a second line in the
  cell, never a fourth column, because that table is `table-layout: fixed`
  on a phone and the GOALS figure is what must stay visible. A player who
  moved mid-season is two rows now instead of one merged total.
- Switch Player works in a league that has never had a team sheet, which is
  where it was empty and most needed.

Browsing `#/players`, migration `0037`:

- `search_players` (0022/0034) only ever ranks a typed guess against a name —
  the right shape for "confirm this is the person the reporter meant", the
  wrong one for "walk this roster and see what looks wrong", which had no way
  in at all short of already knowing a misspelled name to search for.
- `browse_players` is a listing, not a ranking: an optional term (blank lists
  everyone alphabetically), optional League and Team filters, paginated with a
  running `total_count` for "Load more". League narrows to a competition's
  whole player pool; League + Team narrows to one squad — both derived from
  `lineups`/`goals` joined through `matches`, the same "who has actually worn
  this shirt" logic 0034 built for `search_players`' club hints, own goals
  excluded for the same reason (`goals.team_id` is the beneficiary).
- The `#/players` screen keeps its search box but gains the two filter
  `<select>`s beside it; picking a League populates Team from `entries` for
  that competition, any season, so a duplicate from a season that already
  ended is still findable by team. `searchPlayers`/`search_players` are
  unchanged — the merge picker still needs a ranked guess, not a filtered
  list — and `browsePlayers` falls back to an unfiltered `ilike` listing if
  the RPC is not yet live, the same deploy-ordering trade 0034 made.
- Not built: a season filter. A player's whole history at a club is treated as
  the useful browsing unit.

A league that is four tables, migration `0035`:

- The 2026 NRFA Division Two League is 32 clubs in four clusters of eight,
  each playing its own round-robin, top two into a quarter-final later in the
  season. `entries."group"` has been in the schema since 0001 and had never
  once been written, so the only shape a competition could be created in was
  a single table.
- **The label is a heading and a filter chip, never an id.** Free text, capped
  at 40 characters. Nothing joins on it, nothing parses it; the tables sort by
  it (`standings.group_key`) and that is the whole of its meaning.
- **A rank is a rank inside a cluster.** `Standing` carries `group` and
  `position`, and `compute_standings` fills the position in per group. It used
  to be the row's index in the returned list, worked out again by the
  standings table, the club page and the club hub — the same fact derived
  three times, right only while a competition was one table. Every consumer
  reads it off the row now.
- The standings page is one table per cluster under a chip strip; the strip
  ships `hidden` and JS reveals it, the matchday pager's bargain exactly, so
  with no JS every cluster shows under its own heading. It opens on **All** —
  no cluster is the one a reader is presumed to have come for. The season
  overview draws one chart per cluster, because that chart's y-axis IS the
  table.
- A team with no cluster is not an error: it gets an "Other teams" table at
  the bottom rather than being dropped or filed under Cluster A.
- `/report` → New league gained a **Shape** select and a cluster block per
  table (name + team list, add/remove). The screen is redrawn now, so it keeps
  everything in state — and only a `<select>` or a button redraws it, never a
  text box losing focus. The fixture picker shows the cluster beside each team
  name, which is 0034's club hints for the same reason: thirty-two teams
  behind one box.
- `set_entry_group` moves one team between clusters (admin). It has **no
  screen yet** — the state `rename_official` has been in since 0024.
- Not built: the quarter-finals. A `qf` stage on a `type=league` match is an
  ERROR from check 7, and an ERROR deploys nothing, so that is its own
  migration — and it is not needed until the cluster stage ends.

Two people, one name, migration `0034`:

- The Mzuzu District U20 league broke the assumption every player tool rests
  on. Steve Phiri (Mzuzu City Hammers Youth) and Steven Phiri (Chizumulu
  United, NRFA) are two people; the U20 scorer table credited one's goals to
  the other's page. Gift Phiri appeared in that table twice — once linked to
  the National Division player of that name, once unlinked, which is a
  reporter doing the only thing the portal left them.
- **The picker showed a name and nothing else, so there was no fact to choose
  BY.** `search_players` now also returns the clubs a player has been named
  for, derived from `lineups` and `goals` at query time — the record already
  existed, it had just never been shown to the person who needed it. Own goals
  are excluded: `goals.team_id` is the beneficiary, so counting one files a
  player at the club he scored against.
- **And when they did know, they could not act.** `create_player` is
  idempotent on the name and the portal hid "＋ Add as a new player" whenever
  the typed name matched exactly, so a second Gift Phiri was unreachable.
  `create_player(name, force)` inserts anyway — offered only from a list of
  the people who already hold that name, with their clubs beside them.
- The club hint is what makes the force flag safe, not the other way round.
  The trade: the guarantee drops from "the database will not let you" to "the
  reporter can see who they are choosing between", because the database cannot
  know whether two Gift Phiris are one person and the reporter can.
- Three places asked the question and only one of them can now get it wrong
  silently: the scorer picker, the team-sheet link box, and the squad chip
  "＋ Add", which used to call `create_player` blind — the chip list is one
  club's squad, so its silence never meant the name was free. It asks first.
- `knownScorers` is gone. It was a query per match screen that read goals
  alone; `team_ids` says the same thing from the same call and counts team
  sheets too, so a defender with nine appearances is no longer invisible to it.

Team-sheet entry, no migration — four things that made filling one in slow:

- **A `change` fires when a box loses focus, which on a phone is the same
  gesture as the tap onto the next box.** The shirt-number field redrew the
  whole block on change, so that tap landed on a node that had already been
  thrown away and every field after the first cost two taps. Not a mobile
  quirk — a redraw-on-blur. Text boxes now patch only what they control (the
  shirt in the row heading); a `<select>` may still redraw, because its change
  lands when the picker closes and the next tap is a fresh one.
- **Off' fills itself in.** Naming a starter on the substitute's row already
  says when he came off; the minute sat in a placeholder so pale that reporters
  typed it again. It renders filled and read-only, and is NOT stored —
  `save_lineup` derives the same minute, and a copy would go stale the moment
  the substitution was corrected. Editable when nothing derives it (a
  sending-off, an unreplaced withdrawal), and editable again the moment a
  minute is typed, so an explicit one can be taken back out.
- **The bench is one list.** Sub-on used to be its own heading between the XI
  and the unused subs, so marking a substitute as having come on threw them up
  the screen and the reporter's eye went with them. They stay put now; an ↑
  beside the name is what says they came on.
- **A shirt number is the one a reporter entered twice, not the last one
  entered.** `clubSquad` tallies each player's numbers across the active season
  and pre-fills the commonest, ties going to the most recent — so one slip no
  longer has to be corrected every week after. It also ordered by `ord` and
  called that "most recent": `save_lineup` writes ord as 1..N *within a sheet*,
  so that was an arbitrary row, not the latest. It is `created_at` now.

The homepage carousel, migration `0030` — a lite CMS for the front page:

- The featured card was three sentences inside an f-string in `build.py`, and
  its own docstring recorded the cost: it invited readers to follow a final
  that had already been played and lost, because changing it meant editing
  Python and waiting for CI. `trending` is that slot as data.
- **A card is the smallest thing that can carry a story**: photo, eyebrow,
  headline, paragraph, link — nearly always a link to somewhere else on this
  site, because the homepage is a way IN. Everything but the headline is
  optional and every omission renders as nothing.
- **`carousel([])` returns `""` and the old Scorchers card comes back.** That
  is what makes this invisible on a site with no published card, and it is why
  the two never stack — two features above the fold is how neither gets read.
- **The carousel needs no JavaScript.** A scroll-snap flex row IS a phone
  carousel; the inlined script only adds the dots (shipped `hidden`, so they
  are never buttons that do nothing) and the auto-advance: 5s a card, wrapping
  at the end. Input HOLDS it for 15s rather than stopping it for good — a
  reader who swiped once and then sat still should get the rest of the cards.
  A mouse resting on it holds it too, guarded on `pointerType`, because on a
  phone `pointerenter` fires on a tap and `pointerleave` may never come.
- **`image_credit` (0031) is not `image_alt`.** One says whose photo it is and
  renders small under the card; the other is read aloud to someone who cannot
  see it and must not carry a byline. A credit with no photo renders nothing.
- Photos live in a `trending-media` bucket; `build.py` pulls each live card's
  photo local and shrinks it, so the homepage depends on no second origin. A
  failed download falls back to the bucket URL; an offline build renders text.
  **Nothing ever deletes an object** — a duplicate shares its path.
- `/report` → `#/trending` (admin only): three tabs, an editor that opens with
  a preview of the card as the reader will see it, ▲▼ ordering, Duplicate, and
  a two-tap Delete. Only a change touching a LIVE card nudges a rebuild.
- The trade: three states means publishing is a second tap after writing. That
  is on purpose — `save_trending_card` cannot change status, so a hand
  slipping on the way to Save cannot put a half-written preview on the site.

Man of the match, migration `0028`:

- One boolean on the team sheet (`lineups.motm` / `nt_lineups.motm`), because
  the award belongs to a player IN A MATCH and a lineups row already is that
  sentence. On `matches` it would have been a second place a player is named
  per match, free to disagree with the sheet beside it.
- **One per MATCH, across both sides** — the armband beside it is one per side.
  A partial unique index says so, `save_lineup` clears the other side before it
  writes (so marking the away keeper takes the star off the home striker rather
  than failing), and check 10 re-checks it at build time.
- Renders as an amber ★ beside the name wherever a sheet renders, and in the
  role column of the player's own match table. No summary tile yet: a total
  means something only once enough matches carry one.
- In `/report` it is a chip beside Captain, reading `★ MOTM` until it is set
  and `★ Man of the match` when it is — three spelled-out chips do not fit a
  390px row, and the abbreviation is only ambiguous on the rows where it is off.
- The trade: a man of the match who is not on the team sheet cannot be recorded
  at all.

The reporter pool from the portal, migration `0026` + a second Edge Function:

- `#/reporters` (admin only): create an account with a generated password, tap
  leagues on and off, promote/demote, deactivate, reset a password. It replaces
  needing `scripts/reporters.py` — and therefore a trusted laptop — for the
  operations that happen weekly.
- **Split by what needs the secret key, not by what feels risky.** Assigning a
  competition and changing a role are `is_admin()`-gated RPCs. Creating a login
  and resetting a password are the GoTrue admin API, so they live in
  `supabase/functions/manage-reporters` — the same arrangement, and the same
  CORS rules, as `trigger-rebuild`.
- `admin_create_reporter` takes an `auth_user_id` and a role, so **the grant is
  the authorization**: revoked from `authenticated`, reachable only with the
  secret key. It also re-checks its `p_actor`, because the secret key has no
  `auth.uid()` and `is_admin()` is false inside it.
- Two rules nothing here can undo: an admin may not change their own role or
  deactivate themselves, and the last active admin may not be removed.
- None of it triggers a rebuild — no page renders a reporter.
- Not built: national-team assignments (`nt-assign` is still CLI-only), and
  `--season`-scoped assignments, which the RPC supports and the UI does not.

Team sheets and player profiles, migrations `0018`–`0021`:

- `lineups` tab (league/cup team sheets) — deliberately the same shape as
  `nt_lineups` so `src/lineups.py` folds and renders both from one implementation.
- Assists on the goal (`goals.assist_player_id`, dormant since 0001).
- National-team `player_id`s merged into the canonical `players` registry, so a
  profile shows club and country together. Opponents keep their own ids and
  render as plain text — this site knows one match of their career.
- Player profiles: header, summary tiles, per-match stats table. A page is
  written for anyone with a goal, an assist, an appearance or a bench call.
- The reporter's team sheet is one squad-first screen: tap a name and it arrives
  carrying its `player_id`. That tap is the design — it is faster than typing
  *and* it is the path that carries the id, which is what makes names clickable.

Not built: the Wikipedia-style senior-career table on a profile. No data for it.

Goals on the sheet, officials as people, migrations `0024`–`0025`:

- A ball beside every scorer on a team sheet, one per goal, and a red A beside
  every assister (`lineups.with_goals`, joined in `src/adapt.py` and
  `src/nt.py`). Own goals get their own marker and are filed against the
  scorer's own side — `goals.team_id` is the beneficiary. The scorer line under
  the result no longer names the assister in brackets; with no team sheet the
  assist renders nowhere and still counts on the assister's profile.
- Scorers on the club hub. It had the team sheets and not the scorer block, so
  a match there listed twenty-two names without saying who scored.
- `officials` registry + `/officials/{id}.html`: every match a referee took,
  or a coach's W/D/L. `create_official`, `rename_official`, `merge_officials`
  (admin), `search_officials(term, kind)`. The portal's officials panel is six
  labelled pickers; tapping a name is what makes it a link on the site.
- `matches.notes` — reporter working notes, never rendered, and deliberately
  NOT in `data/canonical/` (that directory is public; a note about people
  should not be).

Not built: an officials management screen in `/report`. `rename_official` and
`merge_officials` exist and have no UI yet.

Player identity and officials, migrations `0022`–`0023`:

- `rename_player` / `merge_players` / `search_players`, and the `#/players`
  screen in the portal. Renaming is any reporter's; merging is admin-only,
  because it deletes a row. Old spellings live on in `aliases`, which is what
  the surname-aware search reads.
- Team sheets resolve an identified row's name through `players`
  (`lineups.with_canonical_names`), so a rename reaches every sheet.
- Officials: six free-text columns on `matches` (referee, two assistants,
  fourth official, both coaches) written by `set_match_officials`, rendered
  inside the line-up block.
- Player profiles: a back link that goes BACK (not home) when the referrer is
  this site, and a "Switch player" list of the rest of that squad.
