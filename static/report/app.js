/* Everyleague Reporter.
 *
 * One page, hash-routed, no framework. The reporter this is written for is on
 * an inexpensive Android phone at the side of a pitch with one or two bars of
 * signal, and the job is to get "2-1, full time" into the database in a few
 * seconds without losing it if the network drops.
 *
 * Routes
 *   #/            the reporter's fixtures, bucketed and filterable
 *   #/login       email + password (no signup — accounts are made by CLI)
 *   #/m/<uuid>    one match, the reporting screen. This is the WhatsApp link.
 *   #/results     a whole matchday's scores on one screen, published at once
 *   #/import      read those results off a screenshot, post or pasted text
 *   #/add         add a whole fixture list to a competition you cover
 *   #/league/new  create a competition and its teams (administrators only)
 *   #/entries     add teams to one as it goes — a cup's play-offs (admins)
 *   #/squad       one team's squad and staff for the season (from #/teams)
 *   #/ideas       the ideas board: what to do to the site next (admins only)
 *   #/account     who am I, change password, sign out
 *
 * Three rules the code keeps:
 *   1. Entered data is never destroyed by a failure. The score lives in
 *      component state and a failed publish leaves it exactly as typed.
 *   2. Nothing is submitted twice. Every submit disables its own button for
 *      the duration of the request, whatever the outcome.
 *   3. The reporter is never shown a database error. Every failure is mapped
 *      to a sentence that says what to do about it.
 *
 * Authorization is NOT enforced here. The UI asks can_report_match() only so
 * it can show a useful message; the real boundary is RLS and the reporting
 * RPC, which do not trust this file at all.
 */

import { createClient } from "./vendor/supabase.min.js";
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from "./config.js";
import * as graphics from "./graphics.js";
// A team sheet as a line-up board — the text the boxes hold, and how a name
// prints on one. DOM-free for the same reason as the modules below.
import * as prematch from "./pre_match.js";
// Comparison and form boards' rules, DOM-free and tested (tests/js/test_compare.mjs).
import * as cmp from "./compare.js";
// Leagues against each other — shared by the Compare tab and its board.
import * as ls from "./league_stats.js";
// The matchday grid's rules, kept out of this file so they can be tested
// without a browser — see the section header on renderResults.
import * as grid from "./results_grid.js";
// The fixture importer's rules, out here for the same reason.
import * as fx from "./fixture_import.js";
// A club's match report staged onto the match screen's editors — the same
// bargain again, tested in tests/js/test_match_report.mjs.
import * as mr from "./match_report.js";
// What to report when a screen breaks, and how often. Out here because it must
// work on a page that has already gone wrong — see 0052.
import * as crash from "./error_report.js";
// #/stats' period arithmetic and sums — tested in tests/js/test_stats.mjs.
import * as st from "./stats.js";
// A squad list read line by line, and who each name is (0057).
import * as sq from "./squad.js";
// A pasted team sheet in any of the shapes clubs post one, and who each
// printed name is in the squad (0059).
import * as lp from "./lineup_paste.js";
// #/ideas' sorting, filtering and quick-add rules (0075), tested in
// tests/js/test_ideas.mjs.
import * as ix from "./ideas.js";
// Who a pasted team name is when a competition gains teams (0076), tested in
// tests/js/test_entries.mjs.
import * as en from "./entries.js";
// The homepage suggestions the build works out (0077): which are on the site,
// which are answered, what Publish sends. tests/js/test_suggestions.mjs.
import * as sgx from "./suggestions.js";

const view = document.querySelector("[data-view]");
const flashEl = document.querySelector("[data-flash]");
const accountBtn = document.querySelector("[data-account]");

let supabase = null;
let context = null;      // { reporter, competitions, isAdmin } once signed in
let flashTimer = null;

// ── Small helpers ────────────────────────────────────────────────────────────

const h = (html) => { view.innerHTML = html; };

function esc(value) {
  return String(value == null ? "" : value).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function flash(message, kind = "ok", ms = 4000) {
  clearTimeout(flashTimer);
  flashEl.textContent = message;
  flashEl.className = `rp-flash is-${kind}`;
  flashEl.hidden = false;
  // Errors stay until the next action: a reporter who looked away should not
  // come back to a screen that has quietly forgotten something went wrong.
  if (kind !== "error") flashTimer = setTimeout(() => { flashEl.hidden = true; }, ms);
}

const clearFlash = () => { clearTimeout(flashTimer); flashEl.hidden = true; };

/** Today's date on Malawi's clock, whatever the phone is set to.
 *  The whole site runs on CAT (UTC+2, no DST), and "today's fixtures" has to
 *  mean the Malawi calendar day or a reporter travelling — or a phone with a
 *  wrong timezone — sees the wrong list. */
function catToday() {
  return new Date(Date.now() + 2 * 3600 * 1000).toISOString().slice(0, 10);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
                "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatDate(iso) {
  if (!iso) return "Date TBC";
  const [y, m, d] = iso.split("-").map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

/** A kickoff is shown only when it is known — never a placeholder time. */
function formatKickoff(kickoff) {
  const value = (kickoff || "").trim();
  if (!/^\d{1,2}:\d{2}/.test(value)) return "";
  const [hh, mm] = value.split(":");
  return `${String(Number(hh)).padStart(2, "0")}:${mm} CAT`;
}

// The six statuses are the existing database vocabulary and are not negotiable
// — standings, results and every renderer key off them. Only the LABEL is
// reporter-facing: "Full time" publishes status='played'.
const STATUSES = [
  { value: "played", label: "Full time", short: "FT", scored: true },
  { value: "scheduled", label: "Not played yet", short: "", scored: false },
  { value: "postponed", label: "Postponed", short: "P-P", scored: false },
  { value: "abandoned", label: "Abandoned", short: "ABD", scored: false },
  { value: "cancelled", label: "Cancelled", short: "CAN", scored: false },
];
const statusMeta = (value) =>
  STATUSES.find((s) => s.value === value) || STATUSES[1];

/** Turn any failure into something a reporter can act on.
 *  Raw Postgres messages leak schema and help nobody holding a phone. */
function humanError(error) {
  const code = error?.code || "";
  const message = (error?.message || "").toLowerCase();

  if (message.includes("failed to fetch") || message.includes("networkerror")
      || error?.name === "TypeError") {
    return "No connection. Nothing was lost — try again when you have signal.";
  }
  if (code === "PGRST301" || error?.status === 401
      || message.includes("jwt") || message.includes("token is expired")) {
    return "Your session has expired. Please sign in again.";
  }
  if (code === "PGRST202") {
    // The reporting function is not deployed yet (arrives with 0003).
    return "Publishing is not enabled on this server yet.";
  }
  if (message.includes("not assigned") || message.includes("not authori")) {
    return "You are not assigned to this competition.";
  }
  if (message.includes("inactive")) {
    return "Your reporter account is inactive. Ask an administrator.";
  }
  if (message.includes("match not found")) {
    return "That match no longer exists. Go back and pick it again.";
  }
  if (message.includes("only an administrator")) {
    return error.message.charAt(0).toUpperCase() + error.message.slice(1) + ".";
  }
  // create_fixture and create_league phrase every rejection for a person to
  // read — they are the same rules validate.py enforces at build time, said
  // once here where the reporter can still do something about them. Passing
  // them straight through is the point; rewriting them would lose the detail
  // that makes them actionable.
  if (message.includes("cannot play itself")
      || message.includes("not entered")
      || message.includes("already in the list")
      || message.includes("kickoff must look like")
      || message.includes("at least two")
      || message.includes("already exists")
      || message.includes("short code")
      || message.includes("age group")
      || message.includes("round")
      || message.includes("no active season")
      || message.includes("outside the")
      || message.includes("both teams are required")
      // ...and the whole-list rules from 0014, which are about the SUBMISSION
      // rather than about any one fixture in it.
      || message.includes("at least one fixture")
      || message.includes("a list of fixtures")
      || message.includes("in two goes")
      // ...and the matchday grid's rules from 0041. "someone else published"
      // is the one that matters most: it names the result that is actually in
      // the database, and rewriting it would throw away the only thing that
      // lets the reporter decide whose line is right.
      || message.includes("someone else published")
      || message.includes("at least one result")
      || message.includes("a list of results")
      || message.includes("not in this competition")
      || message.includes("no match on it")
      || message.includes("gender must be")
      || message.includes("type must be")
      // ...and the scorer-identity rules from 0010, phrased the same way.
      || message.includes("name is too long")
      || message.includes("not in the database")
      || message.includes("already have a scorer")
      || message.includes("did not play in this match")
      || message.includes("publish the score before")
      || message.includes("needs a name")
      // ...and the reporter-pool rules from 0026. "that is the last
      // administrator" and "you cannot change your own role" are the two an
      // admin will actually meet, and both are refusals they can only
      // understand if the sentence survives.
      || message.includes("needs an email")
      || message.includes("role must be")
      || message.includes("last administrator")
      || message.includes("you cannot")
      || message.includes("no competition")
      || message.includes("no reporter")
      // ...and delete_fixture (0032): only an administrator, only a
      // scheduled fixture, only one with nothing already reported onto it.
      || message.includes("only an administrator can delete a fixture")
      || message.includes("can be deleted")
      || message.includes("cannot be deleted")
      // ...and the team-name rules from 0046. "MOYALE FC already means Moyale
      // Reserve FC" is the one that has to survive: it is raised with 23505,
      // which the branch at the bottom of this function would otherwise reduce
      // to "that could not be saved" — and a refusal naming nobody leaves the
      // reporter with no move except to give up on the row.
      || message.includes("already means")
      || message.includes("already this team")
      || message.includes("too short to match")
      || message.includes("the graphic prints")
      || message.includes("not in a competition you report")
      || message.includes("not a team alias")
      // ...and the squad rules from 0057. "date of birth is already recorded
      // as 4 May 2003" names the fact an age off a graphic disagreed with,
      // which is the only thing that lets the reporter decide which is right.
      || message.includes("do not report a competition this team")
      || message.includes("shirt number is up to")
      || message.includes("position must be")
      || message.includes("date of birth")
      || message.includes("age is not possible")
      || message.includes("birth year is")
      || message.includes("photo did not upload")
      || message.includes("referees' list")
      || message.includes("role is too long")
      || message.includes("sources are too long")) {
    return error.message.charAt(0).toUpperCase() + error.message.slice(1);
  }
  // The RPC's own validation, which is phrased for a person to read.
  if (message.includes("invalid score") || message.includes("invalid status")) {
    return error.message;
  }
  if (code === "23514" || code === "23503" || code === "23505") {
    return "That could not be saved — please check what you entered.";
  }
  return "Something went wrong. Your entry is still here — please try again.";
}

// ── Auth + context ───────────────────────────────────────────────────────────

async function loadContext() {
  // WHO AM I IS A FILTERED READ, NEVER "THE FIRST ROW".
  //
  // This used to take reporters[0], on the reasoning that RLS filters the
  // table to the caller. That is true for an ordinary reporter and FALSE for
  // an administrator: the policy is
  //
  //     using (auth_user_id = auth.uid() or public.is_admin())
  //
  // so an admin reads every row and [0] is whichever one Postgres felt like
  // returning. With a single reporter in the database that was always the
  // right answer, which is why it survived; the moment a second account
  // existed, one admin was greeted by the other's name.
  //
  // It was not only cosmetic. context.reporter.reporter_id is sent as
  // `reported_by` when saving a card, substitution, line-up or photo, and
  // those policies check `reported_by = current_reporter_id()` — so the
  // mismatched admin could not save any match detail at all. Scores and
  // scorers were unaffected: their RPCs derive the reporter server-side and
  // never trust this value.
  const { data: { session } } = await supabase.auth.getSession();
  const authUserId = session?.user?.id;
  if (!authUserId) return { reporter: null, isAdmin: false, competitions: [] };

  const [{ data: reporters, error: rErr }, { data: assignments },
         { data: isAdmin }] = await Promise.all([
    supabase.from("reporters").select("reporter_id,name,public_byline,active")
      .eq("auth_user_id", authUserId).limit(1),
    // Same policy shape, same trap: an admin sees everyone's assignments.
    // reporter_id comes back so the rows can be narrowed to this account
    // below — filtering here would mean waiting for the query above and
    // giving up the parallel fetch for a list that is at most a few rows.
    supabase.from("reporter_assignments")
      .select("reporter_id,competition_id,season_id"),
    supabase.rpc("is_admin"),
  ]);
  if (rErr) throw rErr;

  const reporter = (reporters || [])[0] || null;
  return {
    reporter,
    isAdmin: Boolean(isAdmin),
    // An admin is not assigned to anything, and does not need to be.
    competitions: (assignments || [])
      .filter((a) => a.reporter_id === reporter?.reporter_id)
      .map((a) => a.competition_id),
  };
}

// Competition names and the active season change about once a year, and every
// screen needs them. Fetching them per render would put three extra round
// trips in front of a list the phone could already draw.
let referenceCache = {};

const invalidateReference = () => { referenceCache = {}; };

function once(key, load) {
  if (!referenceCache[key]) {
    // The PROMISE is cached, not the value: two screens rendering together ask
    // once between them rather than racing.
    referenceCache[key] = load().catch((error) => {
      delete referenceCache[key];       // a failure must not be cached
      throw error;
    });
  }
  return referenceCache[key];
}

/** competition_id -> display name (sponsor_name wins, exactly as the site). */
function competitionNames() {
  return once("names", async () => {
    const [{ data: comps }, { data: seasons }] = await Promise.all([
      supabase.from("competitions").select("competition_id,name"),
      supabase.from("competition_seasons").select("competition_id,sponsor_name,status"),
    ]);
    const names = {};
    (comps || []).forEach((c) => { names[c.competition_id] = c.name; });
    (seasons || []).forEach((cs) => {
      if (cs.sponsor_name) names[cs.competition_id] = cs.sponsor_name;
    });
    return names;
  });
}

const MATCH_FIELDS =
  "match_id,public_id,competition_id,season_id,date,kickoff,status,stage," +
  "matchday,home_goals,away_goals,home_pens,away_pens,home_team_id," +
  "away_team_id,source_ref," +
  "home:teams!matches_home_team_id_fkey(display_name)," +
  "away:teams!matches_away_team_id_fkey(display_name)," +
  "venue:venues(name)";

// ── Views ────────────────────────────────────────────────────────────────────

function renderLogin(next) {
  h(`
    <h1 class="rp-login-head">Sign in</h1>
    <p class="rp-login-sub">Use the email and password you were given.</p>
    <form class="rp-form" data-login>
      <label class="rp-label" for="email">Email</label>
      <input class="rp-input" id="email" name="email" type="email" required
             autocomplete="username" inputmode="email" autocapitalize="off"
             autocorrect="off" spellcheck="false">
      <label class="rp-label" for="password">Password</label>
      <input class="rp-input" id="password" name="password" type="password"
             required autocomplete="current-password">
      <button class="rp-btn" type="submit" data-submit>Sign in</button>
      <p class="rp-hint">Accounts are created by an administrator. There is no
        public signup.</p>
    </form>
  `);

  const form = view.querySelector("[data-login]");
  const button = form.querySelector("[data-submit]");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (button.disabled) return;               // rule 2: never submit twice
    clearFlash();
    button.disabled = true;
    button.textContent = "Signing in…";
    const { error } = await supabase.auth.signInWithPassword({
      email: form.email.value.trim(),
      password: form.password.value,
    });
    button.disabled = false;
    button.textContent = "Sign in";
    if (error) {
      // Deliberately not "no such user" vs "wrong password": that difference
      // tells an outsider which addresses are reporters.
      flash(error.message?.includes("Invalid login")
        ? "Email or password not recognised."
        : humanError(error), "error");
      return;
    }
    // Straight back to the match they tapped in WhatsApp. A deep link renders
    // the login form in place, without changing the URL, so the hash is often
    // ALREADY the target — and assigning the same value fires no hashchange.
    // Re-route by hand in that case or the reporter is left staring at the
    // form they just completed.
    const target = next || "#/";
    if (location.hash === target) safeRoute();
    else location.hash = target;
  });
}

function matchCard(match, names, { showScore, from }) {
  const meta = [formatDate(match.date), formatKickoff(match.kickoff),
                match.venue?.name].filter(Boolean).join(" · ");
  const info = statusMeta(match.status);
  const scored = match.home_goals != null && match.away_goals != null;

  let badge = "";
  if (scored) badge = `<span class="rp-badge is-done">${esc(info.short || "Result")}</span>`;
  else if (match.status !== "scheduled") badge = `<span class="rp-badge is-off">${esc(info.label)}</span>`;
  else if (showScore) badge = '<span class="rp-badge is-late">Needs result</span>';

  return `
    <article class="rp-card">
      <div class="rp-card-comp">${esc(names[match.competition_id] || match.competition_id)}</div>
      <div class="rp-teams">
        <span class="rp-team">${esc(match.home?.display_name || match.home_team_id)}</span>
        <span class="rp-score">${scored ? esc(match.home_goals) : ""}</span>
        <span class="rp-team">${esc(match.away?.display_name || match.away_team_id)}</span>
        <span class="rp-score">${scored ? esc(match.away_goals) : ""}</span>
      </div>
      <p class="rp-card-meta">${esc(meta)} ${badge}</p>
      <a class="rp-btn${scored ? " is-ghost" : ""}" href="${esc(matchHref(match, from))}">
        ${scored ? "Edit result" : "Report match"}
      </a>
    </article>`;
}

function group(title, matches, names, options = {}) {
  if (!matches.length) return "";
  return `<h2 class="rp-group-head">${esc(title)}
            <span class="rp-count">${matches.length}</span></h2>`
    + matches.map((m) => matchCard(m, names, options)).join("");
}

/** Overdue matches, one block per competition · matchday.
 *
 *  They were one flat list, oldest first across every league, and every card
 *  opened ONE match. But a result is late a matchday at a time — the graphic
 *  never arrived, or it arrived and nobody typed it — so the list was eight
 *  cards that all wanted the same screen, reached eight times. Each block now
 *  says which matchday it is and links to it on the grid (#/results), which
 *  takes the whole matchday in one publish. The cards stay under it for the
 *  match that really is on its own.
 *
 *  Returns the markup and the matches in the order drawn, because the "next
 *  match" queue must follow the screen, not the query. A match with no stage
 *  gets a block with no grid link: the grid has no way to open it. */
function awaitingGroups(title, matches, names, options = {}) {
  if (!matches.length) return { html: "", ordered: [] };
  const blocks = new Map();
  for (const m of matches) {
    const key = `${m.competition_id}|${m.stage || ""}`;
    if (!blocks.has(key)) blocks.set(key, []);
    blocks.get(key).push(m);
  }
  const ordered = [];
  const html = [...blocks.values()].map((ms) => {
    ordered.push(...ms);
    const { competition_id: comp, stage } = ms[0];
    const label = [names[comp] || comp, stage ? stageLabel(stage) : ""]
      .filter(Boolean).join(" · ");
    const grid = stage && options.canGrid
      ? `<a class="rp-btn is-ghost rp-md-link" href="#/results?${esc(
          new URLSearchParams({ comp, md: stage }).toString())}">Fill in this matchday →</a>`
      : "";
    return `<section class="rp-md-block">
        <h3 class="rp-md-head">${esc(label)}
          <span class="rp-count">${ms.length}</span></h3>
        ${ms.length > 1 ? grid : ""}
        ${ms.map((m) => matchCard(m, names, options)).join("")}
      </section>`;
  }).join("");
  return {
    html: `<h2 class="rp-group-head">${esc(title)}
             <span class="rp-count">${matches.length}</span></h2>${html}`,
    ordered,
  };
}

// ── Carrying the list into the match, and back out ───────────────────────────
// A reporter working through a matchday sets three filters, taps a match,
// publishes, and used to land back on an unfiltered list with all of it to do
// again. The filters they chose travel with them as `from` — the home screen's
// own query string, url-encoded once so it survives being a value inside
// another query string.
//
// It is carried in the URL rather than in a variable for the same reason the
// filters themselves are: the browser back button, a reload and a shared link
// all keep working without anything remembering anything.

function matchHref(match, from) {
  const tail = from ? `?from=${encodeURIComponent(from)}` : "";
  return `#/m/${match.public_id}${tail}`;
}

/** Where "My matches" goes from a match screen: back to the list they came
 *  from, or the plain home screen when they arrived by a WhatsApp deep link. */
function backHash(params) {
  const from = params?.get("from") || "";
  // Re-read through readFilters/filterHash rather than trusting the string:
  // `from` is user input like every other part of the hash, and this is what
  // stops a hand-edited one from being echoed into an href.
  return from ? filterHash(readFilters(new URLSearchParams(from))) : "#/";
}

// ── Home filters ─────────────────────────────────────────────────────────────
// The unfiltered list is one long scroll in no order a reporter cares about,
// because it is ordered by date across every competition at once. These
// filters are the questions actually asked of it: which league, which bucket,
// which day — and which team, the one a reporter asks first when a club's
// result is the thing they came to fix.

const SHOW_OPTIONS = [
  { value: "all", label: "Everything" },
  { value: "today", label: "Today" },
  { value: "awaiting", label: "Awaiting result" },
  { value: "upcoming", label: "Upcoming" },
  { value: "reported", label: "Recently reported" },
];

/** Filters live in the URL (#/?comp=…&show=…&date=…&md=…&team=…), not in a variable.
 *  The back button then works, a reload keeps the view, and "my league,
 *  matchday 5" is a link a reporter can keep. Every value is validated on the
 *  way in — the hash is user input. */
function readFilters(params) {
  const show = params.get("show");
  const team = params.get("team") || "";
  const date = params.get("date") || "";
  const md = params.get("md") || "";
  return {
    comp: params.get("comp") || "",
    show: SHOW_OPTIONS.some((o) => o.value === show) ? show : "all",
    date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : "",
    // A stage value: md_<n> on a league, a knockout round on a cup. Anything
    // else came from a hand-edited URL and is ignored rather than queried.
    md: /^(md_\d{1,3}|po|r64|r32|r16|qf|sf|final|3p)$/.test(md) ? md : "",
    // A team_id (MW_BULL_M1). Interpolated into a PostgREST or() filter by
    // loadHome, so anything that is not the shape of an id is dropped here.
    team: /^[A-Za-z0-9_-]{1,64}$/.test(team) ? team : "",
  };
}

function filterHash(filters) {
  const query = new URLSearchParams();
  if (filters.comp) query.set("comp", filters.comp);
  if (filters.show !== "all") query.set("show", filters.show);
  if (filters.date) query.set("date", filters.date);
  if (filters.md) query.set("md", filters.md);
  if (filters.team) query.set("team", filters.team);
  const encoded = query.toString();
  return encoded ? `#/?${encoded}` : "#/";
}

/** "md_5" → "Matchday 5"; "qf" → "Quarter-final".
 *
 *  `stage` is the field that works for both: create_fixture writes md_<n> for
 *  a league and the round for a cup, and the existing data agrees — 554 of 556
 *  rows carry one, where `matchday` is null on every cup tie. So the filter
 *  keys off stage and this is the only place its shape is interpreted. */
function stageLabel(stage) {
  const round = CUP_ROUNDS.find((r) => r.value === stage);
  if (round) return round.label;
  const md = /^md_(\d+)$/.exec(stage || "");
  return md ? `Matchday ${md[1]}` : (stage || "—");
}

/** Stages present in a set of matches, in the order they are played:
 *  matchdays numerically, then knockout rounds by depth. */
function stageOptions(matches) {
  const present = [...new Set(matches.map((m) => m.stage).filter(Boolean))];
  const rank = (stage) => {
    const md = /^md_(\d+)$/.exec(stage);
    if (md) return Number(md[1]);            // 1, 2, 3 … before any round
    const i = CUP_ROUNDS.findIndex((r) => r.value === stage);
    return i === -1 ? 9999 : 1000 + i;
  };
  return present.sort((a, b) => rank(a) - rank(b));
}

// The fixture list is re-read from the network only when it might have
// changed. The `show` and `md` filters are then applied locally: on the
// connection this app is written for, re-fetching a list the phone already
// holds just to hide half of it would be the slowest thing on the screen.
//
// The COMPETITION and DATE filters are different, and are part of the cache
// key, because both are ways of asking for matches the unfiltered list does
// not hold. Played results are capped in the unfiltered list — every league at
// once is hundreds of rows and a phone should not download them all — and a
// cap applied before filtering would silently hide an older league's results
// behind sixty newer ones from everywhere else. So each of those two filters
// asks the database again, scoped to what was asked for.
//
// WHAT WAS WRONG: the cap survived the narrowing. Choosing one competition
// still fetched only its sixty most recent results, so the FDH Bank
// Premiership — 104 played by August 2026 — began at matchday 6, halfway
// through it, and matchdays 1–5 could not be reached from the portal at all.
// The matchday menu is built from the matches on screen, so those rounds were
// not merely empty, they were not offered. It read like the pre-Supabase
// fixtures had been left behind by the migration; they had not, they were
// simply row 61 and after.
//
// A competition asked for by name is bounded by its own history — hundreds of
// rows across every season it has ever played, not thousands — so it is
// fetched whole. If a competition ever grows past what a phone should carry,
// the answer is a season filter in the UI, not a cap that decides in silence
// which half of the season a reporter is allowed to fix.
let homeCache = null;   // { key, matches, names }

// The list the reporter is currently working through, captured whenever the
// home screen draws: enough to offer "next match" from inside a match screen
// without a second query, and deliberately NOT cleared by invalidateHome().
//
// It is a snapshot on purpose. Publishing a result invalidates the fixture
// cache, and a queue rebuilt from fresh data would re-order itself under the
// reporter's feet — the match they just did would leave the "awaiting" bucket
// and every position after it would shift. Walking the list as it looked when
// they started is the only version that behaves like a list.
let queue = null;       // { from, items: [{ id, label, needsResult }] }

// The overdue count, cached the same way homeCache is: not per-filter (it
// deliberately ignores the screen's own comp/show/date filters — see
// overdueCount), just loaded-or-not for this session. Without this, picking
// a filter that does not even touch homeCache's own key — Awaiting result
// from the Show menu, or the status box itself — would still force a fresh
// network round trip before anything on screen could change, on a screen
// that shows no spinner for a filter-only change because homeCache's key
// did not move. That read as the tap not having registered at all.
let overdueCache = null;   // integer, or null when not yet loaded

// #/stats' rows, one entry per period query (see loadStatsRows). Cleared by
// the same publishes that clear the home screen: a reporter who publishes a
// result and opens Stats to post "27 goals this weekend" must not be handed
// the count from before their own result.
const statsCache = new Map();

const invalidateHome = () => {
  homeCache = null; overdueCache = null; statsCache.clear();
};

const RESULT_LIMIT = 60;

const DECIDED = ["played", "awarded", "postponed", "abandoned", "cancelled"];

/** What a cached list is a list OF. Anything that changes which rows the
 *  database is asked for belongs here, or a filter silently reuses the wrong
 *  cache. */
const homeKey = (filters) =>
  `${filters.comp || "*"}|${filters.date || ""}|${filters.team || ""}`;

async function loadHome(filters) {
  const { comp, date, team } = filters;
  const key = homeKey(filters);
  if (homeCache && homeCache.key === key) return homeCache;

  // Scoping every query the same way, in one place: a reporter sees their own
  // competitions, an admin sees all of them, and a chosen one wins over both.
  const scope = (query) => {
    // A team is a question about rows the capped list may not hold, the same
    // as a competition: "every Moyale Barracks match" has to reach back past
    // the sixty newest results from everywhere else. It narrows ON TOP of the
    // competition scope, never instead of it. readFilters has already pinned
    // the id to [A-Za-z0-9_-], so it cannot smuggle a comma into the or().
    if (team) query = query.or(`home_team_id.eq.${team},away_team_id.eq.${team}`);
    if (comp) return query.eq("competition_id", comp);
    // An admin reports everywhere and has no assignments to narrow by.
    if (!context.isAdmin) return query.in("competition_id", context.competitions);
    return query;
  };

  let pending = scope(supabase.from("matches").select(MATCH_FIELDS)
    .eq("status", "scheduled").order("date", { ascending: true }));
  // Not played, but decided: these belong in the list too, or a postponed
  // match vanishes and looks like a fixture nobody ever entered.
  let other = scope(supabase.from("matches").select(MATCH_FIELDS)
    .in("status", DECIDED).order("date", { ascending: false }));
  // The cap is for the list nobody has narrowed. See the note above homeCache.
  // One team's whole history is a few dozen rows a season, so it is fetched
  // whole for the same reason one competition is.
  if (!comp && !team) other = other.limit(RESULT_LIMIT);

  // A date is a precise question — "the match in that Facebook report, on the
  // 30th" — and one day across every competition is a handful of rows, so it
  // is asked in full rather than answered out of a capped list that may not
  // reach back that far. Merged into the list rather than replacing it so the
  // competition and matchday menus still hold everything they held before.
  const older = date
    ? scope(supabase.from("matches").select(MATCH_FIELDS)
        .eq("date", date).order("date", { ascending: false }))
    : null;

  const [pendingRes, otherRes, olderRes, names] = await Promise.all([
    pending, other, older, competitionNames(),
  ]);
  if (pendingRes.error || otherRes.error || olderRes?.error) {
    throw pendingRes.error || otherRes.error || olderRes.error;
  }

  // Deduped: a match on the chosen date is very likely in the first two
  // queries as well, and a reporter must never see the same fixture twice.
  const seen = new Set();
  const matches = [...(pendingRes.data || []), ...(otherRes.data || []),
                   ...(olderRes?.data || [])]
    .filter((m) => {
      if (seen.has(m.match_id)) return false;
      seen.add(m.match_id);
      return true;
    });

  homeCache = { key, matches, names };
  return homeCache;
}

/** How many of this account's matches are overdue — scheduled, dated, and
 *  that date has passed. A standing status, not scoped to whatever the home
 *  screen's own comp/date filters currently show: a reporter who has
 *  narrowed the list to one league should not see the count quietly shrink
 *  to match. An admin gets every competition, same as the "Awaiting result"
 *  bucket already does when nothing is filtered. A head-only count query, so
 *  checking in costs nothing beyond the round trip — cached across renders
 *  the same way loadHome's own cache is: see the comment above overdueCache. */
async function overdueCount() {
  if (overdueCache !== null) return overdueCache;
  let q = supabase.from("matches").select("match_id", { count: "exact", head: true })
    .eq("status", "scheduled").lt("date", catToday());
  if (!context.isAdmin) q = q.in("competition_id", context.competitions);
  const { count, error } = await q;
  if (error) throw error;
  overdueCache = count || 0;
  return overdueCache;
}

// A separate field list from MATCH_FIELDS: #/graphics needs club_id and
// legacy_code to draw a crest (graphics.loadCrest's lookup order) and venue
// name for the fixture sub-line, which the home list has no use for and
// MATCH_FIELDS is relied on elsewhere for its exact (narrower) shape.
const GRAPHICS_MATCH_FIELDS =
  "match_id,competition_id,date,kickoff,status,home_goals,away_goals," +
  "home:teams!matches_home_team_id_fkey(display_name,club_id,legacy_code)," +
  "away:teams!matches_away_team_id_fkey(display_name,club_id,legacy_code)," +
  "venue:venues(name)";

// A real competition_id never collides with this — every id in the sheet is
// upper-snake-case with no double underscore. Chosen over "" so "nothing
// picked yet" and "picked, on purpose, every competition" stay distinguishable
// in the <select> and in loadMatches().
const GRAPHICS_ALL_COMPS = "__all__";

// Every competition at once is still one query, capped the same way the home
// list caps an unfiltered one (see RESULT_LIMIT) — a phone building a weekend
// roundup does not need the 60th match past what fits on a board.
const GRAPHICS_MATCH_CAP = 60;

/** Scheduled matches for one competition (or every one, for GRAPHICS_ALL_COMPS),
 *  soonest first, for the fixture board template's match picker. */
async function loadUpcomingMatches(compId, from, to) {
  let query = supabase.from("matches").select(GRAPHICS_MATCH_FIELDS)
    .eq("status", "scheduled").gte("date", from).lte("date", to)
    .order("date", { ascending: true }).order("kickoff", { ascending: true })
    .limit(GRAPHICS_MATCH_CAP);
  if (compId !== GRAPHICS_ALL_COMPS) query = query.eq("competition_id", compId);
  const { data, error } = await query;
  if (error) throw error;
  return data || [];
}

/** Played (or awarded) matches for one competition (or every one), most
 *  recent first, for the results board template's match picker. */
async function loadRecentResults(compId, from, to) {
  let query = supabase.from("matches").select(GRAPHICS_MATCH_FIELDS)
    .in("status", ["played", "awarded"]).gte("date", from).lte("date", to)
    .order("date", { ascending: false }).order("kickoff", { ascending: false })
    .limit(GRAPHICS_MATCH_CAP);
  if (compId !== GRAPHICS_ALL_COMPS) query = query.eq("competition_id", compId);
  const { data, error } = await query;
  if (error) throw error;
  return data || [];
}

/** Every team, for the Announcement template's optional single-crest picker.
 *  A flat list rather than filtered by competition — an announcement is not
 *  always about a team that currently has a fixture. */
function graphicsTeams() {
  return once("graphicsTeams", async () => {
    const { data, error } = await supabase.from("teams")
      .select("team_id,display_name,club_id,legacy_code").order("display_name");
    if (error) throw error;
    return data || [];
  });
}

/** competition_id -> accent_color, for competitions that have one set.
 *  Read directly from `competitions` rather than folded into
 *  allCompetitions() — that function is shared by screens with no stake in
 *  this column, and a "column not there yet" error there would break the
 *  whole portal rather than just leave every card the house green. Resolves
 *  to {} on a not-yet-migrated database, the same defensive shape
 *  loadOpsCompare() uses for its own views (a migration is a separate
 *  deploy from git). */
function competitionAccents() {
  return once("competition-accents", async () => {
    const { data, error } = await supabase.from("competitions")
      .select("competition_id,accent_color");
    if (error) {
      const missing = error.code === "42703" || /accent_color/.test(error.message || "");
      if (missing) {
        console.warn("[everyleague] competitions.accent_color not available yet:", error);
        return {};
      }
      throw error;
    }
    const map = {};
    (data || []).forEach((r) => { if (r.accent_color) map[r.competition_id] = r.accent_color; });
    return map;
  });
}

/** The season one competition is currently building: its active row, else
 *  its most recent by start date — the browser twin of social/data.py's
 *  season_for(), needed because the Top scorers board has to name a season
 *  and a competition with no active row (a completed one-off) still has to
 *  resolve to something. */
async function seasonForCompetition(compId) {
  const { data, error } = await supabase.from("competition_seasons")
    .select("season_id,seasons(label,status,start_date)")
    .eq("competition_id", compId);
  if (error) throw error;
  const rows = data || [];
  const active = rows.find((r) => r.seasons?.status === "active");
  if (active) return { season_id: active.season_id, label: active.seasons.label };
  const byRecency = rows.slice()
    .sort((a, b) => (b.seasons?.start_date || "").localeCompare(a.seasons?.start_date || ""));
  const latest = byRecency[0];
  return latest ? { season_id: latest.season_id, label: latest.seasons?.label || "" } : null;
}

/** Top N scorers in one competition's current season, ties kept whole past
 *  the cut — the same rule social/data.py's top_scorers() follows: showing
 *  four of six players level on 5 goals would assert an order the data does
 *  not have. Own goals and the unnamed-scorer placeholder are excluded from
 *  the ranking, exactly the house rule (CLAUDE.md: "Own goals never appear in
 *  scorer tables"). A player's crest is their most-scored-for team in this
 *  filtered set — the simple case of Career.side's "newest/most" tie-break,
 *  good enough for a leaderboard where nobody reads it as a transfer record. */
async function loadTopScorers(compId, topN) {
  const season = await seasonForCompetition(compId);
  if (!season) return { rows: [], seasonLabel: "" };
  const { data, error } = await supabase.from("goals")
    .select("player_id,team_id,goal_type," +
      // goals has two FKs into players (player_id, assist_player_id), so the
      // embed has to name which one — otherwise PostgREST rejects the whole
      // query as ambiguous (PGRST201) rather than guessing.
      "player:players!goals_player_id_fkey(known_as,full_name)," +
      "team:teams(display_name,club_id,legacy_code)," +
      "match:matches!inner(competition_id,season_id)")
    .eq("match.competition_id", compId).eq("match.season_id", season.season_id)
    .neq("player_id", "CAF_MW_UNKNOWN").neq("goal_type", "own_goal");
  if (error) throw error;

  const tally = new Map();
  (data || []).forEach((g) => {
    if (!tally.has(g.player_id)) {
      tally.set(g.player_id, {
        name: g.player?.known_as || g.player?.full_name || g.player_id,
        goals: 0, teams: new Map(),
      });
    }
    const entry = tally.get(g.player_id);
    entry.goals += 1;
    if (g.team) {
      const t = entry.teams.get(g.team_id) || { team: g.team, count: 0 };
      t.count += 1;
      entry.teams.set(g.team_id, t);
    }
  });

  const ranked = [...tally.values()].map((t) => {
    let team = null, best = -1;
    t.teams.forEach((entry) => { if (entry.count > best) { best = entry.count; team = entry.team; } });
    return { name: t.name, goals: t.goals, team };
  }).sort((a, b) => b.goals - a.goals);

  let rank = 0, prevGoals = null;
  ranked.forEach((r, i) => {
    if (r.goals !== prevGoals) rank = i + 1;
    r.position = rank;
    prevGoals = r.goals;
  });
  const kept = ranked.slice(0, topN);
  for (let i = topN; i < ranked.length; i++) {
    if (kept.length && ranked[i].goals === kept[kept.length - 1].goals) kept.push(ranked[i]);
    else break;
  }
  const counts = {};
  kept.forEach((r) => { counts[r.position] = (counts[r.position] || 0) + 1; });
  kept.forEach((r) => { r.joint = counts[r.position] > 1; });

  return { rows: kept, seasonLabel: season.label };
}

/** Which bucket a match falls in. One function so the filter dropdown and the
 *  section headings can never disagree about what "awaiting" means. */
function bucketOf(match, today) {
  if (match.status !== "scheduled") return "reported";
  if (match.date === today) return "today";
  if (match.date && match.date < today) return "awaiting";
  return "upcoming";
}

const anyFilterSet = (filters) =>
  Boolean(filters.comp || filters.show !== "all" || filters.date || filters.md
          || filters.team);

function filterBar(filters, names, competitions, stages, teamName) {
  // A competition in the hash that is not in the list — a hand-edited URL, or
  // an assignment removed since the link was saved — is still shown as the
  // chosen one. Dropping it silently would leave the menu reading "All
  // competitions" over a list that is anything but.
  const ids = filters.comp && !competitions.includes(filters.comp)
    ? [filters.comp, ...competitions] : competitions;
  const compOptions = ['<option value="">All competitions</option>']
    .concat(ids.map((id) => `
      <option value="${esc(id)}"${id === filters.comp ? " selected" : ""}>
        ${esc(names[id] || id)}</option>`))
    .join("");
  const showOptions = SHOW_OPTIONS.map((o) => `
    <option value="${o.value}"${o.value === filters.show ? " selected" : ""}>
      ${esc(o.label)}</option>`).join("");

  // Same reasoning as the competition menu: a matchday chosen before the list
  // narrowed must stay selectable, or the filter cannot be undone from the UI.
  const mdValues = filters.md && !stages.includes(filters.md)
    ? [filters.md, ...stages] : stages;
  const mdOptions = ['<option value="">All matchdays</option>']
    .concat(mdValues.map((s) => `
      <option value="${esc(s)}"${s === filters.md ? " selected" : ""}>
        ${esc(stageLabel(s))}</option>`))
    .join("");

  // The team box is not a <select> and carries no data-filter: a club list is
  // hundreds long, so it is a search (wireTeamFinder), and its answer is a
  // tap that sets the hash rather than a change the bar's listener reads.
  return `
    <div class="rp-filters" data-filters>
      <div class="rp-filter rp-filter-wide rp-pick" data-team-find>
        <span class="rp-filter-label">Team${filters.team ? `
          <button class="rp-team-clear" type="button" data-team-clear>All teams</button>` : ""}</span>
        <input class="rp-input" type="search" data-team-input
               value="${esc(teamName || "")}" placeholder="Find a team, e.g. Moyale"
               autocomplete="off" autocorrect="off" autocapitalize="words"
               spellcheck="false" enterkeyhint="search" aria-label="Find a team">
        <ul class="rp-suggest" data-team-suggest hidden></ul>
      </div>
      <label class="rp-filter rp-filter-wide">
        <span class="rp-filter-label">Competition</span>
        <select class="rp-select" data-filter="comp">${compOptions}</select>
      </label>
      ${mdValues.length ? `
        <label class="rp-filter rp-filter-wide">
          <span class="rp-filter-label">Matchday</span>
          <select class="rp-select" data-filter="md">${mdOptions}</select>
        </label>` : ""}
      <label class="rp-filter">
        <span class="rp-filter-label">Show</span>
        <select class="rp-select" data-filter="show">${showOptions}</select>
      </label>
      <label class="rp-filter">
        <span class="rp-filter-label">Date</span>
        <input class="rp-input rp-date" type="date" data-filter="date"
               value="${esc(filters.date)}">
      </label>
      ${anyFilterSet(filters)
        ? '<button class="rp-btn is-quiet rp-filter-clear" type="button" data-clear>Clear filters</button>'
        : ""}
    </div>`;
}

/** The overdue-results box at the top of the home screen: "N matches need a
 *  result", or "up to date" once nothing does. Same is-ok/is-bad language as
 *  the admin ops dashboard's urgent strip (report.css .ops-urgent-item), so
 *  the two screens read as one system rather than two different vocabularies
 *  for the same idea. `null` (the count failed to load) renders nothing —
 *  a missing status is not the same claim as "up to date". */
function overdueBox(n) {
  if (n === null) return "";
  if (n === 0) {
    return `<div class="ops-urgent rp-home-status">
      <a class="ops-urgent-item is-ok"><span class="ops-urgent-n">&#x2713;</span>
        <span class="ops-urgent-l">up to date</span></a></div>`;
  }
  // The from=home-status marker is not one of readFilters' recognised keys,
  // so it never leaks into a saved filter link — it is read once, directly
  // off params, purely to decide whether to scroll the list into view. See
  // the scrollIntoView call below.
  return `<div class="ops-urgent rp-home-status">
    <a class="ops-urgent-item is-bad" href="#/?show=awaiting&amp;from=home-status">
      <span class="ops-urgent-n">${n}</span>
      <span class="ops-urgent-l">match${n === 1 ? "" : "es"} need${n === 1 ? "s" : ""}
        a result</span></a></div>`;
}

async function renderHome(params) {
  const filters = readFilters(params || new URLSearchParams());

  if (!context.reporter) {
    // A signed-in auth user with no reporters row: the account exists but has
    // not been linked. Nothing they can fix themselves.
    h(`<h1 class="rp-greeting">Almost there</h1>
       <p class="rp-sub">This login is not linked to a reporter account yet.
         Ask an administrator to finish setting it up.</p>
       <button class="rp-btn is-quiet" data-signout>Sign out</button>`);
    view.querySelector("[data-signout]").onclick = signOut;
    return;
  }

  if (!context.isAdmin && !context.competitions.length) {
    h(`<h1 class="rp-greeting">Hi ${esc(firstName())}</h1>
       <p class="rp-sub">You have no competitions assigned yet. An
         administrator needs to assign you one before you can report.</p>`);
    return;
  }

  if (!homeCache || homeCache.key !== homeKey(filters)) {
    h('<div class="rp-loading"><span class="rp-spinner"></span><p>Loading your matches…</p></div>');
  }

  let data, choices, overdue;
  try {
    // The dropdown's options come from what this account may report, NOT from
    // the matches on screen: deriving them from a list that is itself filtered
    // would leave the menu holding only the league already chosen, with no way
    // back to any other.
    //
    // overdueCount is its own catch, not part of this Promise.all: a status
    // box is worth losing quietly on a bad connection, and must never be why
    // the whole screen fails to load.
    [data, choices, overdue] = await Promise.all([
      loadHome(filters), entryCompetitions(), overdueCount().catch(() => null),
    ]);
  } catch (error) {
    h(`<p class="rp-empty">Could not load your matches.</p>
       <button class="rp-btn" data-retry>Try again</button>`);
    view.querySelector("[data-retry]").onclick = () => renderHome(params);
    flash(humanError(error), "error");
    return;
  }

  const today = catToday();
  const { names } = data;
  const competitions = choices.map((c) => c.competition_id);

  // The chosen team's name, read off its own matches rather than asked for:
  // every row loadHome returned names it on one side or the other. A team with
  // no match in scope falls back to its id, which is still an honest answer
  // to "which team is this list about".
  let teamName = "";
  if (filters.team) {
    const m = data.matches.find((x) =>
      x.home_team_id === filters.team || x.away_team_id === filters.team);
    teamName = !m ? filters.team
      : m.home_team_id === filters.team ? (m.home?.display_name || filters.team)
      : (m.away?.display_name || filters.team);
  }

  // The matchday menu lists the stages available in the CHOSEN COMPETITION,
  // not in the filtered result — otherwise picking matchday 5 would leave 5 as
  // the only option and no way back. Competition is the only filter that
  // narrows it, because "matchday 5" means different fixtures in each league.
  const inScope = filters.comp
    ? data.matches.filter((m) => m.competition_id === filters.comp)
    : data.matches;
  const stages = stageOptions(inScope);

  const shown = data.matches.filter((m) => {
    if (filters.comp && m.competition_id !== filters.comp) return false;
    if (filters.date && m.date !== filters.date) return false;
    if (filters.md && m.stage !== filters.md) return false;
    if (filters.show !== "all" && bucketOf(m, today) !== filters.show) return false;
    return true;
  });

  // The filters travel with every match link, so publishing a result and
  // coming back lands on the same list rather than on an unfiltered one.
  const from = filterHash(filters).replace(/^#\/\??/, "");

  // Filtered to one thing: a flat list, because the headings would each hold
  // the whole list and say nothing. Unfiltered: the buckets, which are the
  // reason the home screen is useful at all.
  let body;
  let ordered;
  const canAdd = context.isAdmin || context.competitions.length > 0;
  if (filters.show === "all" && !filters.date && !filters.md) {
    const bucket = (name) => shown.filter((m) => bucketOf(m, today) === name);
    const today_ = bucket("today");
    const awaiting = awaitingGroups("Awaiting result", bucket("awaiting"), names,
                                    { showScore: true, from, canGrid: canAdd });
    const upcoming = bucket("upcoming");
    // Twelve is "what happened lately" across every league. Asked about one
    // team, the reporter wants its season, so nothing is cut.
    const reported = filters.team ? bucket("reported")
      : bucket("reported").slice(0, 12);
    body = [
      group("Today", today_, names, { showScore: true, from }),
      awaiting.html,
      group("Upcoming", upcoming, names, { from }),
      group(filters.team ? "Reported" : "Recently reported", reported, names, { from }),
    ].join("");
    ordered = [...today_, ...awaiting.ordered, ...upcoming, ...reported];
  } else if (filters.show === "awaiting") {
    // Arrived from the "N matches need a result" box: the same blocks, so the
    // box leads to the matchdays rather than to a longer version of itself.
    const heading = filters.md ? stageLabel(filters.md)
      : filters.date ? formatDate(filters.date) : "Awaiting result";
    ({ html: body, ordered } = awaitingGroups(
      heading, shown, names, { showScore: true, from, canGrid: canAdd }));
  } else {
    // The most specific filter names the list, because that is what the
    // reporter just asked for.
    const heading = filters.md ? stageLabel(filters.md)
      : filters.date ? formatDate(filters.date)
      : SHOW_OPTIONS.find((o) => o.value === filters.show).label;
    body = group(heading, shown, names,
                 { showScore: filters.show !== "upcoming", from });
    ordered = shown;
  }

  // Captured in the order it is about to be drawn, so "next match" means the
  // next one down the screen and nothing cleverer.
  queue = {
    from,
    items: ordered.map((m) => ({
      id: m.public_id,
      label: `${m.home?.display_name || m.home_team_id} v `
             + `${m.away?.display_name || m.away_team_id}`,
      needsResult: m.status === "scheduled",
    })),
  };

  // Only offered to someone who has a national team to report: for an ordinary
  // league reporter the whole section is empty and the link would be a dead
  // end. Resolved rather than assumed because an admin always has one.
  const hasNT = (await ntTeams().catch(() => [])).length > 0;
  // The grid opens on whatever the reporter is already looking at. Filtering
  // to "FDH Bank Premiership, matchday 6" and then being asked both questions
  // again on the next screen is the app forgetting what it was just told.
  const gridQuery = new URLSearchParams();
  if (filters.comp) gridQuery.set("comp", filters.comp);
  if (filters.md) gridQuery.set("md", filters.md);
  if (filters.date) gridQuery.set("date", filters.date);
  const gridHref = `#/results${gridQuery.toString() ? `?${gridQuery}` : ""}`;

  const actions = `
    ${canAdd ? `<a class="rp-btn is-lead" href="${esc(gridHref)}">＋ Add matchday results</a>` : ""}
    ${canAdd ? '<a class="rp-btn is-lead is-alt" href="#/import">Fill from screenshot, post or text</a>' : ""}
    <div class="rp-actions">
      ${canAdd ? '<a class="rp-btn is-ghost" href="#/add">＋ Add fixtures</a>' : ""}
      ${context.isAdmin ? '<a class="rp-btn is-ghost" href="#/league/new">＋ New league</a>' : ""}
      ${context.isAdmin ? '<a class="rp-btn is-ghost" href="#/entries">＋ Add teams</a>' : ""}
      <a class="rp-btn is-ghost" href="#/players">Players</a>
      <a class="rp-btn is-ghost" href="#/stats">Stats</a>
      ${canAdd ? '<a class="rp-btn is-ghost" href="#/teams">Teams</a>' : ""}
      ${context.isAdmin ? '<a class="rp-btn is-ghost" href="#/ops">Operations</a>' : ""}
      ${context.isAdmin ? '<a class="rp-btn is-ghost" href="#/trending">Homepage</a>' : ""}
      ${context.isAdmin ? '<a class="rp-btn is-ghost" href="#/graphics">Graphics</a>' : ""}
      ${context.isAdmin ? '<a class="rp-btn is-ghost" href="#/reporters">Reporters</a>' : ""}
      ${context.isAdmin ? '<a class="rp-btn is-ghost" href="#/ideas">Ideas</a>' : ""}
      ${hasNT ? '<a class="rp-btn is-ghost" href="#/nt">National teams</a>' : ""}
      <button class="rp-btn is-quiet" type="button" data-refresh>Refresh</button>
    </div>`;

  h(`<h1 class="rp-greeting">Hi ${esc(firstName())}</h1>
     <p class="rp-sub">${esc(formatDate(today))}${
        context.isAdmin ? " · administrator" : ""}</p>
     ${overdueBox(overdue)}
     ${actions}
     ${filterBar(filters, names, competitions, stages, teamName)}
     ${body || `<p class="rp-empty">Nothing matches these filters.${
        anyFilterSet(filters) ? " Try clearing them." : ""}</p>`}`);

  // Arrived by tapping the status box: the Show filter just changed to
  // Awaiting result, but nothing above the fold looks any different — same
  // greeting, same buttons, same box — so a tap that genuinely worked could
  // still read as dead. Scrolling the filter bar (and the list right under
  // it) into view is the confirmation a filter value alone does not give.
  if (params?.get("from") === "home-status") {
    view.querySelector("[data-filters]")?.scrollIntoView({ block: "start" });
  }

  view.querySelector("[data-filters]").addEventListener("change", (event) => {
    const key = event.target.dataset.filter;
    if (!key) return;
    const next = { ...filters, [key]: event.target.value };
    // Matchdays belong to a competition. Carrying "matchday 12" across to a
    // league that has only played six would show an empty list and read as a
    // bug rather than as a stale filter.
    if (key === "comp") next.md = "";
    location.hash = filterHash(next);
  });
  const clear = view.querySelector("[data-clear]");
  if (clear) clear.onclick = () => { location.hash = "#/"; };
  wireTeamFinder(filters);
  // Refresh means "forget everything you think you know" — including the
  // competition menu, which is stale after someone else creates a league.
  view.querySelector("[data-refresh]").onclick = () => {
    invalidateHome();
    invalidateReference();
    renderHome(params);
  };
  if (context.isAdmin) nudgeSuggestions();
}

/** "Homepage · 3 to approve" on the home screen's button (0077). After the
 *  screen is drawn and never in its way: two small reads, and any failure
 *  leaves the button saying "Homepage", which is what it said before. */
async function nudgeSuggestions() {
  try {
    const [offered, keyed] = await Promise.all([
      loadSuggestions(),
      supabase.from("trending").select("suggestion_key").neq("suggestion_key", ""),
    ]);
    if (keyed.error || !offered.length) return;
    const n = sgx.pendingCount(offered, keyed.data || [], new Date());
    const button = view.querySelector('a[href="#/trending"]');
    if (n && button) {
      button.textContent = `Homepage · ${n} to approve`;
      button.href = "#/trending?tab=suggested";
    }
  } catch {
    // Quietly: this is a hint, not a screen.
  }
}

/** The team box on the home screen: type part of a name, tap the team, and
 *  the list becomes that team's matches.
 *
 *  The list comes from search_report_teams (0046) — the teams screen's own
 *  search — because it already answers the two things this needs: only teams
 *  this account may report (so a tap can never lead to an empty list the
 *  reporter could not fill anyway), and the competitions beside each name,
 *  which is what tells Moyale Barracks from Moyale Sisters.
 *
 *  Picking a team clears the other filters. A competition chosen first would
 *  otherwise quietly hide every match the team played in a cup, and "all the
 *  games of that team" is what was asked; narrowing afterwards still works. */
function wireTeamFinder(filters) {
  const wrap = view.querySelector("[data-team-find]");
  if (!wrap) return;
  const input = wrap.querySelector("[data-team-input]");
  const list = wrap.querySelector("[data-team-suggest]");
  const shown = input.value;
  let rows = [];
  let timer = null;
  // Only the newest search may paint — on a slow connection the answer to
  // "Mo" arrives after the answer to "Moyale" often enough to matter.
  let latest = 0;

  const close = () => { list.hidden = true; };
  const pick = (teamId) => {
    location.hash = filterHash({ comp: "", show: "all", date: "", md: "", team: teamId });
  };

  function draw(message) {
    if (message) {
      list.innerHTML = `<li><button class="rp-suggest-btn" type="button" disabled>${
        esc(message)}</button></li>`;
    } else {
      list.innerHTML = rows.map((t) => `
        <li><button class="rp-suggest-btn" type="button" data-team-pick="${esc(t.team_id)}">
          ${esc(t.display_name)}${t.competitions ? `<em>${esc(t.competitions)}</em>` : ""}
        </button></li>`).join("");
    }
    list.hidden = false;
  }

  async function search() {
    const term = input.value.trim();
    const mine = ++latest;
    // The box arrives holding the chosen team's name. That is a label, not a
    // question, so it opens nothing until the reporter changes it.
    if (!term || term === shown) { rows = []; close(); return; }
    let found;
    try {
      found = await searchReportTeams(term, null);
    } catch {
      // A lookup is optional: the list below is still there and still works.
      if (mine === latest) draw("Could not search just now");
      return;
    }
    if (mine !== latest) return;
    rows = found.slice(0, 8);
    draw(rows.length ? "" : `No team of yours matches “${term}”`);
  }

  input.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(search, 250);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Escape") { close(); return; }
    if (event.key !== "Enter") return;
    event.preventDefault();
    // Enter takes the top answer, which after "moyale b" is the only one.
    // Before the answer has arrived it does nothing rather than guess.
    if (!list.hidden && rows.length) pick(rows[0].team_id);
  });
  // A tap on the box once a team is chosen selects its name, so typing the
  // next one replaces it instead of being appended to it.
  input.addEventListener("focus", () => { if (filters.team) input.select(); });
  list.addEventListener("click", (event) => {
    const button = event.target.closest("[data-team-pick]");
    if (button) pick(button.dataset.teamPick);
  });
  wrap.querySelector("[data-team-clear]")?.addEventListener("click", () => {
    location.hash = filterHash({ ...filters, team: "" });
  });
  // One listener for the screen, the scorer pickers' arrangement; route()
  // clears it on the way out.
  dismissPicker = (event) => { if (!wrap.contains(event.target)) close(); };
}

function firstName() {
  const name = context.reporter?.name || "";
  return name.split(" ")[0] || "there";
}

// ── Adding fixtures ──────────────────────────────────────────────────────────
// A result can only be reported against a fixture that exists, so a reporter
// who covers a league nobody has entered a fixture list for cannot do anything
// at all. This is that missing step.
//
// A WHOLE LIST, NOT ONE FIXTURE. A fixture list does not arrive as a fixture.
// It arrives as one Facebook graphic: a week, seven matches, two dates, one
// kick-off time repeated seven times, and a ground printed under every
// pairing. Entering them one at a time meant seven round trips on a phone with
// one bar of signal, each able to fail on its own and leave the week half
// entered with nothing saying how far the reporter had got. So the form is the
// shape of the picture — the things the whole graphic shares said once at the
// top, a numbered line per match, and one button.
//
// PART OF IT FAILING MUST NOT COST THE REST. create_fixtures answers per line:
// the lines that saved leave the form and appear under "Added just now", and
// the lines that did not stay exactly as typed with the reason on them. That
// is rule 1 of this app — entered data is never destroyed by a failure — at
// the scale of a list rather than a field.
//
// The form deliberately offers ONLY teams entered in the chosen competition
// this season. That is validate.py check 3, which fails the whole build if it
// is broken — so rather than let it be typed wrong and rejected, the wrong
// answer is not offered. create_fixtures checks it again anyway; the client is
// not the boundary.

const CUP_ROUNDS = [
  // Before the bracket (0076): the Presidential FA Cup's regional play-offs,
  // one stage because FAM never numbers their rounds.
  { value: "po", label: "Regional play-off" },
  { value: "r64", label: "Round of 64" },
  { value: "r32", label: "Round of 32" },
  { value: "r16", label: "Round of 16" },
  { value: "qf", label: "Quarter-final" },
  { value: "sf", label: "Semi-final" },
  { value: "final", label: "Final" },
  { value: "3p", label: "Third-place play-off" },
];

// Three lines to start with. Enough that the screen reads as a list rather
// than as a single form with an odd button under it, few enough that a
// reporter adding one midweek fixture is not looking at a wall.
const START_ROWS = 3;

// What create_fixtures accepts in one call. Nothing in Malawi plays a round
// this big; it is there so a malformed or replayed submission cannot sit on a
// connection inserting for minutes.
const MAX_ROWS = 60;

/** The competitions this account may enter data for. An admin may use any;
 *  everyone else gets exactly their assignments. */
function entryCompetitions() {
  return once("entryComps", async () => {
    const [{ data: comps, error }, names] = await Promise.all([
      supabase.from("competitions").select("competition_id,name,type"),
      competitionNames(),
    ]);
    if (error) throw error;
    const allowed = (comps || []).filter((c) =>
      context.isAdmin || context.competitions.includes(c.competition_id));
    allowed.forEach((c) => { c.label = names[c.competition_id] || c.name; });
    allowed.sort((a, b) => a.label.localeCompare(b.label));
    return allowed;
  });
}

function activeSeason() {
  return once("season", async () => {
    const { data } = await supabase.from("seasons")
      .select("season_id,label").eq("status", "active").limit(1);
    return (data || [])[0] || null;
  });
}

/** Every ground already in the database, for the suggestion list under each
 *  venue box. resolve_venue matches a typed name exactly (after case and
 *  punctuation), and mints a new venue when it does not match — so picking the
 *  name that is already there is what keeps one ground from acquiring two ids.
 *  This list is that prevention; the resolver is only the fallback. */
function venueNames() {
  return once("venues", async () => {
    const { data } = await supabase.from("venues").select("name").order("name");
    return (data || []).map((v) => v.name).filter(Boolean);
  });
}

/** Every competition, for the League filter on #/players. Unlike
 *  entryCompetitions this is not narrowed to this account's assignments —
 *  renaming and merging a player is any reporter's job regardless of which
 *  leagues they file scores for (see the header on renderPlayers). */
function allCompetitions() {
  return once("allComps", async () => {
    const [{ data: comps, error }, names] = await Promise.all([
      supabase.from("competitions").select("competition_id,name"),
      competitionNames(),
    ]);
    if (error) throw error;
    const list = (comps || []).map((c) => ({
      id: c.competition_id, label: names[c.competition_id] || c.name,
    }));
    list.sort((a, b) => a.label.localeCompare(b.label));
    return list;
  });
}

/** Every team ever entered in one competition, any season — for the Team
 *  filter once a League is chosen. Any season, not just the active one,
 *  because a duplicate player id can date from a season that already ended
 *  and the point of browsing is finding it regardless of when it happened. */
function competitionTeams(competitionId) {
  return once(`compTeams:${competitionId}`, async () => {
    const { data, error } = await supabase.from("entries")
      .select("team_id,team:teams(display_name)")
      .eq("competition_id", competitionId);
    if (error) throw error;
    const byId = new Map();
    (data || []).forEach((e) => {
      if (!byId.has(e.team_id)) byId.set(e.team_id, e.team?.display_name || e.team_id);
    });
    return Array.from(byId, ([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  });
}

// `home`/`away` are team_ids — the answer. `homeText`/`awayText` are what is
// half-typed in the box beside them, kept because adding or removing a line
// redraws every other line, and a name someone was in the middle of typing
// must survive that (rule 1).
const blankRow = () => ({
  home: "", away: "", homeText: "", awayText: "",
  date: "", kickoff: "", venue: "", error: "",
});

/** A per-line failure comes back as the sentence create_fixtures raised, not
 *  as a PostgREST error object — but they are the same sentences, raised by
 *  the same rules, so humanError already knows every one of them. */
const rowError = (message) => humanError({ message: message || "" });

/** A guess at the next matchday for a competition+season: one past the
 *  highest already on the books, so a reporter who has just finished
 *  matchday 5 opens the form to "6" rather than a blank box that quietly
 *  becomes 0 the moment it is left that way. A hint, never an answer — the
 *  field stays required and editable, this only saves typing the common
 *  case. Best-effort: a failed lookup returns null and costs the reporter
 *  nothing beyond typing it themselves, same bargain as every other optional
 *  lookup in this portal (loadGridMatches' scorer counts, for one). */
async function suggestNextMatchday(competitionId, seasonId) {
  if (!competitionId || !seasonId) return null;
  try {
    const { data, error } = await supabase.from("matches")
      .select("matchday")
      .eq("competition_id", competitionId)
      .eq("season_id", seasonId)
      .not("matchday", "is", null)
      .order("matchday", { ascending: false })
      .limit(1);
    if (error) throw error;
    const top = data?.[0]?.matchday;
    return typeof top === "number" ? top + 1 : 1;
  } catch {
    return null;
  }
}

// ── One line of the fixture form ─────────────────────────────────────────────
// AT MODULE SCOPE, because two screens draw it: #/add, where a reporter types
// a fixture list, and the import review, where the same list arrives read off
// a picture. It is the same argument gridRowHtml makes for results — an
// imported fixture and a typed one have to be the same object, on the same
// row, published by the same create_fixtures call, or "nothing here can put a
// fixture on the site that could not have been typed" is a claim about two
// code paths rather than a property of one.
//
// IT IS ALSO WHY THE HOIST IS A SEPARATE CHANGE FROM THE ONE THAT SHARES IT.
// When gridRowHtml was moved out here for the results import, #/add's own
// `line()` was replaced by a call to it — a rename that resolved, compiled and
// threw on every draw, because a fixture row has no `saved`. Nobody could add
// a fixture for a month. So these take `teams` and `rows` as arguments rather
// than closing over a particular screen's state: a caller that has not got
// them cannot silently be pointed at the wrong function.

const fixtureTeamName = (teams, id) =>
  (teams || []).find((t) => t.id === id)?.name || id;

/** A team box: type to narrow, tap to commit.
 *
 *  The scorer picker's pattern, and simpler — the teams are already in memory,
 *  so filtering is a string match rather than a search, and there is no "add a
 *  new one". A team not entered in this competition is exactly what validate.py
 *  check 3 refuses, so it is never offered; the box can only ever produce a
 *  team_id that is already legal here.
 *
 *  Two inputs, as in the scorer picker: what the reporter reads is a NAME, and
 *  what is submitted is the hidden id beside it. */
function fixturePicker(row, i, side, label, teams) {
  return `
    <div class="rp-pick" data-pick="${i}:${side}">
      <input class="rp-input" type="text" data-row="${i}" data-text="${side}"
             value="${esc(row[side] ? fixtureTeamName(teams, row[side])
                                    : row[`${side}Text`] || "")}"
             placeholder="${esc(label)}" role="combobox" aria-expanded="false"
             aria-autocomplete="list" autocomplete="off" autocorrect="off"
             autocapitalize="words" aria-label="${esc(label)}, match ${i + 1}">
      <input type="hidden" data-row="${i}" data-field="${side}"
             value="${esc(row[side])}">
      <ul class="rp-suggest" role="listbox" data-suggest hidden></ul>
    </div>`;
}

/** `extra` is markup the import review puts at the top of the row — the
 *  confidence chip, the names the model read, what disagrees with the fixture
 *  already stored. #/add passes nothing and gets exactly what it had.
 *
 *  `heading` is "Match 3" on #/add, where the lines are blank and the number is
 *  the only thing telling them apart. The import review passes "" — its rows
 *  arrive with the teams already in them, and they are grouped into sections by
 *  what should happen to each, so a number taken from the underlying array
 *  reads as an ordinal that skips: one row under "To add", called Match 4. */
function fixtureRowHtml(row, i, teams,
                        { extra = "", canDrop = true, heading } = {}) {
  const head = heading === undefined ? `Match ${i + 1}` : heading;
  return `
    <li class="rp-fx${row.error ? " is-bad" : ""}" data-fx="${i}">
      ${head || canDrop ? `
        <div class="rp-fx-head">
          <span class="rp-fx-no">${esc(head)}</span>
          ${canDrop
            ? `<button class="rp-fx-drop" type="button" data-drop="${i}">Remove</button>`
            : ""}
        </div>` : ""}
      ${extra}
      ${fixturePicker(row, i, "home", "Home team", teams)}
      <span class="rp-fx-v">v</span>
      ${fixturePicker(row, i, "away", "Away team", teams)}
      <div class="rp-row">
        <input class="rp-input rp-date" type="date" data-row="${i}" data-field="date"
               value="${esc(row.date)}" aria-label="Date, match ${i + 1}">
        <input class="rp-input rp-date" type="time" data-row="${i}" data-field="kickoff"
               value="${esc(row.kickoff)}" aria-label="Kick-off, match ${i + 1}">
      </div>
      <input class="rp-input" type="text" list="rp-venues" maxlength="120"
             data-row="${i}" data-field="venue" value="${esc(row.venue)}"
             placeholder="Ground" autocapitalize="words" autocorrect="off"
             aria-label="Ground, match ${i + 1}">
      ${row.error ? `<p class="rp-fx-error">${esc(row.error)}</p>` : ""}
    </li>`;
}

/** Read the lines back into their rows.
 *
 *  [data-field] rather than [data-row]: a team picker carries BOTH a visible
 *  box holding a name and a hidden input holding the team_id, and only the
 *  second is the answer. The visible one has no data-field. */
function syncFixtureRowsFromDom(form, rows) {
  if (!form) return;
  form.querySelectorAll("[data-field]").forEach((el) => {
    const row = rows[Number(el.dataset.row)];
    if (row) row[el.dataset.field] = el.value;
  });
  form.querySelectorAll("[data-text]").forEach((el) => {
    const row = rows[Number(el.dataset.row)];
    if (row) row[`${el.dataset.text}Text`] = el.value;
  });
}

/** The team pickers on every line, wired once for whichever screen drew them.
 *
 *  Delegated to the form rather than bound per box: there are two per line and
 *  the whole list is redrawn whenever a line is added or removed, so per-box
 *  listeners would be re-attached on every redraw and hold detached nodes. The
 *  form is replaced with them, so these die at the right time.
 *
 *  `emptyNote` is what an empty list says, which differs by screen: on #/add
 *  it names the competition the reporter chose, and on the import it names the
 *  one the resolver worked out. */
function wireFixturePickers(form, { rows, teams, emptyNote, onSync }) {
  let blurTimer = null;

  const closeLists = () => {
    form.querySelectorAll("[data-suggest]").forEach((ul) => {
      if (ul.hidden) return;
      ul.hidden = true;
      ul.innerHTML = "";
      ul.parentElement.querySelector("[data-text]")
        ?.setAttribute("aria-expanded", "false");
    });
  };

  function openList(wrap, term) {
    const [index, side] = wrap.dataset.pick.split(":");
    const row = rows[Number(index)];
    const opposite = side === "home" ? row?.away : row?.home;
    const needle = term.trim().toLowerCase();
    const matches = (teams || []).filter(
      (t) => !needle || t.name.toLowerCase().includes(needle));
    const list = wrap.querySelector("[data-suggest]");

    list.innerHTML = matches.length
      ? matches.map((t) => `
          <li role="option"><button type="button" class="rp-suggest-btn"
            data-team="${esc(t.id)}" data-name="${esc(t.name)}"${
              t.id === opposite ? " disabled" : ""}>
            <span>${esc(t.name)}</span>${t.id === opposite
              ? "<em>already the other side of this match</em>"
              : (t.group ? `<em>${esc(t.group)}</em>` : "")}
          </button></li>`).join("")
      // Not a dead end, and not phrased as one: the reason a name is absent is
      // almost always that the team is not entered in this competition this
      // season, which is a thing an administrator fixes.
      : `<li><button type="button" class="rp-suggest-btn" disabled>
           <span>No team here matches that</span>
           <em>${esc(emptyNote)}</em></button></li>`;
    list.hidden = false;
    wrap.querySelector("[data-text]").setAttribute("aria-expanded", "true");
  }

  // Focusing a box shows everything, so it is still one tap to browse the list
  // the way the old dropdown worked. Typing narrows it.
  form.addEventListener("focusin", (event) => {
    if (event.target.closest("[data-suggest]")) return;
    clearTimeout(blurTimer);
    closeLists();
    const input = event.target.closest("[data-text]");
    if (input) openList(input.parentElement, "");
  });

  // Belt and braces for the same hazard: keeping the press from moving focus
  // at all means the box never blurs and the list is still there when the
  // click arrives. The deferred close below is the fallback for touch.
  form.addEventListener("mousedown", (event) => {
    if (event.target.closest("[data-suggest]")) event.preventDefault();
  });

  form.addEventListener("input", (event) => {
    const input = event.target.closest("[data-text]");
    if (!input) return;
    // The typed name no longer belongs to whoever was picked.
    input.parentElement.querySelector("[data-field]").value = "";
    onSync?.();
    openList(input.parentElement, input.value);
  });

  // The tap that chooses an option lands just after the blur it causes, so
  // closing is deferred rather than immediate.
  form.addEventListener("focusout", (event) => {
    if (!event.target.closest("[data-text]")) return;
    clearTimeout(blurTimer);
    blurTimer = setTimeout(closeLists, 180);
  });

  form.addEventListener("click", (event) => {
    const option = event.target.closest(".rp-suggest-btn");
    if (!option || option.disabled || !option.dataset.team) return;
    const wrap = option.closest("[data-pick]");
    wrap.querySelector("[data-field]").value = option.dataset.team;
    wrap.querySelector("[data-text]").value = option.dataset.name;
    clearTimeout(blurTimer);
    closeLists();
    onSync?.();
  });

  form.addEventListener("keydown", (event) => {
    const input = event.target.closest("[data-text]");
    if (!input || event.key !== "Enter") return;
    // Enter inside a picker means "the one at the top of the list", never
    // "submit the other six fixtures".
    event.preventDefault();
    input.parentElement
      .querySelector(".rp-suggest-btn[data-team]:not([disabled])")?.click();
  });

  return { closeLists };
}

async function renderAddFixture(params) {
  h('<div class="rp-loading"><span class="rp-spinner"></span><p>Loading…</p></div>');

  let competitions, season, venues;
  try {
    [competitions, season, venues] = await Promise.all([
      entryCompetitions(),
      activeSeason(),
      // The ground list is a convenience, not a requirement: a reporter can
      // still type one. Losing the whole screen because it did not load would
      // be a worse trade than losing the suggestions.
      venueNames().catch(() => []),
    ]);
  } catch (error) {
    h('<p class="rp-empty">Could not load your competitions.</p>'
      + '<a class="rp-btn is-ghost" href="#/">Back to my matches</a>');
    flash(humanError(error), "error");
    return;
  }

  if (!competitions.length) {
    h(`<a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
       <p class="rp-empty">You have no competitions to add fixtures to.
         ${context.isAdmin ? "Create a league first."
                           : "Ask an administrator to assign you one."}</p>
       ${context.isAdmin ? '<a class="rp-btn" href="#/league/new">＋ New league</a>' : ""}`);
    return;
  }
  if (!season) {
    h(`<a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
       <p class="rp-empty">No season is marked active, so there is nothing to
         add a fixture to. An administrator needs to set one.</p>`);
    return;
  }

  const wanted = params?.get("comp");
  const state = {
    competition: competitions.find((c) => c.competition_id === wanted)
                 || competitions[0],
    teams: null,
    // Shared by every line, because the graphic shares them.
    matchday: "",
    matchdayHint: null,
    stage: "",
    date: "",
    kickoff: "",
    source: "",
    rows: Array.from({ length: START_ROWS }, blankRow),
    busy: false,
    added: [],
  };

  async function loadTeams() {
    state.teams = null;
    drawAddFixture();
    // entries."group" comes back with the name because a clustered
    // competition puts thirty-two teams behind one box, and the cluster is
    // what tells a reporter that the fixture they are entering is the right
    // one. Same fix, same reason, as the club hints in the scorer picker
    // (0034): the fact was already in the database, just not on the row.
    const { data, error } = await supabase.from("entries")
      .select("team_id,group,team:teams(display_name)")
      .eq("competition_id", state.competition.competition_id)
      .eq("season_id", season.season_id);
    if (error) {
      state.teams = [];
      flash(humanError(error), "error");
    } else {
      state.teams = (data || [])
        .map((e) => ({ id: e.team_id, name: e.team?.display_name || e.team_id,
                       group: (e.group || "").trim() }))
        // Cluster first, so browsing the list by tapping an empty box walks
        // one cluster at a time — which is the order a fixture list arrives in.
        .sort((a, b) => a.group.localeCompare(b.group)
                        || a.name.localeCompare(b.name));
    }
    drawAddFixture();
  }

  /** Runs beside loadTeams, not inside it — a slow or failed guess must never
   *  hold up the team list the form actually needs to be usable. */
  async function loadMatchdayHint() {
    state.matchdayHint = state.competition.type === "cup" ? null
      : await suggestNextMatchday(state.competition.competition_id, season.season_id);
    // Pre-filled only while the reporter has not already typed over it —
    // the same rule the fixture list's shared date/kickoff spread uses.
    if (state.matchdayHint && !state.matchday) {
      state.matchday = String(state.matchdayHint);
    }
    drawAddFixture();
  }

  const teamName = (id) => fixtureTeamName(state.teams, id);

  /** Read the form back into state.
   *
   *  The alternative — a listener per field writing through on every keystroke
   *  — buys nothing here and costs a re-render argument on a slow phone. This
   *  runs before anything that redraws (adding a line, removing one, changing
   *  competition, submitting), which is the only time state and DOM can
   *  disagree in a way that matters. */
  function syncFromDom() {
    const form = view.querySelector("[data-fixtures]");
    if (!form) return;
    const value = (selector) => form.querySelector(selector)?.value ?? "";
    state.matchday = value("[data-matchday]");
    state.stage = value("[data-stage]");
    state.date = value("[data-all-date]");
    state.kickoff = value("[data-all-kickoff]");
    state.source = value("[data-source]");
    // The lines themselves are read by the shared helper — the same one the
    // import review uses, because they are the same lines.
    syncFixtureRowsFromDom(form, state.rows);
  }

  function drawAddFixture() {
    const isCup = state.competition.type === "cup";

    const compOptions = competitions.map((c) => `
      <option value="${esc(c.competition_id)}"${
        c.competition_id === state.competition.competition_id ? " selected" : ""}>
        ${esc(c.label)}</option>`).join("");

    // The line and its pickers are drawn by the module-scope helpers, which
    // the import review draws with too. `canDrop` is the only thing this
    // screen asks for differently: the last remaining line has no Remove,
    // because a form with no lines is not a form.
    const line = (row, i) => fixtureRowHtml(row, i, state.teams,
                                            { canDrop: state.rows.length > 1 });

    const count = state.rows.filter((r) => r.home && r.away).length;

    const body = state.teams === null
      ? '<div class="rp-loading"><span class="rp-spinner"></span><p>Loading teams…</p></div>'
      : state.teams.length < 2
        ? `<p class="rp-empty">${esc(state.competition.label)} has fewer than
             two teams entered for ${esc(season.label)}, so it cannot hold a
             fixture yet.</p>`
        : `
      ${isCup ? `
        <label class="rp-label" for="fx-stage">Round</label>
        <select class="rp-select" id="fx-stage" data-stage>
          <option value="">Choose…</option>
          ${CUP_ROUNDS.map((r) => `<option value="${r.value}"${
            r.value === state.stage ? " selected" : ""}>${esc(r.label)}</option>`).join("")}
        </select>
        <p class="rp-hint">The round every match below is in.</p>`
      : `
        <label class="rp-label" for="fx-matchday">Matchday</label>
        <input class="rp-input" id="fx-matchday" type="number" required
               data-matchday min="1" step="1" inputmode="numeric"
               value="${esc(state.matchday)}">
        <p class="rp-hint">${state.matchdayHint
          ? "Suggested from what is already entered — check it before adding."
          : "Applies to every match below — a fixture list is published a "
            + "week at a time."}</p>`}

      <h2 class="rp-field-head">Applies to every match</h2>
      <div class="rp-row">
        <input class="rp-input rp-date" type="date" data-all-date
               value="${esc(state.date)}" aria-label="Date for every match">
        <input class="rp-input rp-date" type="time" data-all-kickoff
               value="${esc(state.kickoff)}" aria-label="Kick-off for every match">
      </div>
      <p class="rp-hint">Filled into the lines below. Change any line that is
        different — a list spread over two days is normal.</p>

      <label class="rp-label" for="fx-source">Source (where is this information from?)</label>
      <input class="rp-input" id="fx-source" type="text" data-source maxlength="500"
             value="${esc(state.source)}" placeholder="Facebook link, or how you know"
             autocapitalize="sentences" autocorrect="off" spellcheck="false">
      <p class="rp-hint">Never shown publicly, and recorded against every match
        added — it is there so a fixture can be checked later.</p>

      <h2 class="rp-field-head">The fixtures</h2>
      <p class="rp-hint" style="margin-top:0">Start typing a team and tap it
        from the list. Only teams entered in this competition are offered.</p>
      <ol class="rp-fixtures">${state.rows.map(line).join("")}</ol>
      <button class="rp-btn is-ghost" type="button" data-more>＋ Add another</button>

      <div class="rp-publish">
        <button class="rp-btn" type="submit" data-submit>${
          count ? `Add ${count} fixture${count === 1 ? "" : "s"}` : "Add fixtures"}</button>
      </div>`;

    const addedList = state.added.length ? `
      <h2 class="rp-field-head">Added just now</h2>
      ${state.added.map((m) => `
        <article class="rp-card">
          <div class="rp-teams">
            <span class="rp-team">${esc(m.homeName)}</span><span></span>
            <span class="rp-team">${esc(m.awayName)}</span><span></span>
          </div>
          <p class="rp-card-meta">${[formatDate(m.date), formatKickoff(m.kickoff),
                                     m.venue].filter(Boolean).map(esc).join(" · ")}</p>
          <a class="rp-btn is-ghost" href="#/m/${esc(m.public_id)}">Report this match</a>
        </article>`).join("")}` : "";

    h(`<a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
       <h1 class="rp-login-head">Add fixtures</h1>
       <p class="rp-login-sub">${esc(season.label)} season.</p>
       <form class="rp-form" data-fixtures autocomplete="off">
         <label class="rp-label" for="fx-comp">Competition</label>
         <select class="rp-select" id="fx-comp" data-comp>${compOptions}</select>
         ${body}
       </form>
       <datalist id="rp-venues">${
         venues.map((n) => `<option value="${esc(n)}"></option>`).join("")}</datalist>
       ${addedList}`);

    wire(isCup);
  }

  function wire(isCup) {
    const form = view.querySelector("[data-fixtures]");

    form.querySelector("[data-comp]").addEventListener("change", (event) => {
      syncFromDom();
      state.competition = competitions.find(
        (c) => c.competition_id === event.target.value) || competitions[0];
      // A round chosen for a cup means nothing in a league and vice versa, and
      // the teams on every line belong to the competition that was showing
      // when they were picked — carrying either across would offer a fixture
      // that validate.py check 3 exists to refuse.
      state.stage = "";
      // A matchday typed for the last competition means nothing in this one
      // — carrying it across is how a wrong number gets published silently.
      state.matchday = "";
      state.matchdayHint = null;
      state.rows.forEach((row) => {
        row.home = ""; row.away = ""; row.homeText = ""; row.awayText = "";
        row.error = "";
      });
      loadTeams();
      loadMatchdayHint();
    });

    form.querySelector("[data-more]")?.addEventListener("click", () => {
      syncFromDom();
      // The same ceiling create_fixtures enforces, said before the reporter
      // has typed a line that would be refused.
      if (state.rows.length >= MAX_ROWS) {
        flash(`${MAX_ROWS} matches is the most in one go — add these, then`
              + " start the next lot.", "warn");
        return;
      }
      const row = blankRow();
      // A new line starts where the list said it would, so adding the seventh
      // match of a Saturday is one pair of taps rather than four.
      row.date = state.date;
      row.kickoff = state.kickoff;
      state.rows.push(row);
      drawAddFixture();
      view.querySelector(`[data-row="${state.rows.length - 1}"]`)?.focus();
    });

    form.querySelectorAll("[data-drop]").forEach((button) => {
      button.addEventListener("click", () => {
        syncFromDom();
        state.rows.splice(Number(button.dataset.drop), 1);
        drawAddFixture();
      });
    });

    // Changing "applies to every match" fills the lines that were following it
    // — the empty ones, and the ones still showing the previous shared value.
    // A line the reporter has already made different is left alone, because
    // the day that differs is the thing they went out of their way to say.
    const spread = (field, el) => el?.addEventListener("change", () => {
      const previous = state[field];
      syncFromDom();
      const next = state[field];
      state.rows.forEach((row) => {
        if (!row[field] || row[field] === previous) row[field] = next;
      });
      drawAddFixture();
    });
    spread("date", form.querySelector("[data-all-date]"));
    spread("kickoff", form.querySelector("[data-all-kickoff]"));

    // The button counts what will be sent, so "Add 7 fixtures" is a statement
    // about the screen rather than a label.
    const button = form.querySelector("[data-submit]");
    if (!button) return;
    const countLines = () => {
      const n = state.rows.filter((r) => r.home && r.away).length;
      button.textContent = n ? `Add ${n} fixture${n === 1 ? "" : "s"}` : "Add fixtures";
    };

    // The team pickers, wired by the shared helper — the same boxes the import
    // review draws, behaving the same way.
    const { closeLists } = wireFixturePickers(form, {
      rows: state.rows,
      teams: state.teams,
      emptyNote: `only teams entered in ${state.competition.label} this season `
                 + "can be given a fixture",
      onSync: () => { syncFromDom(); countLines(); },
    });

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (state.busy) return;                  // rule 2: never submit twice
      clearFlash();
      syncFromDom();
      closeLists();

      // A name typed in full and never tapped is still an answer. The picker
      // is a convenience, not a checkpoint, so an exact match (bar case and
      // spacing) resolves itself rather than being refused for the sake of a
      // gesture the reporter did not know was required.
      state.rows.forEach((row) => {
        ["home", "away"].forEach((side) => {
          if (row[side]) return;
          const typed = (row[`${side}Text`] || "").trim().toLowerCase();
          if (!typed) return;
          const hit = (state.teams || []).find(
            (t) => t.name.trim().toLowerCase() === typed);
          if (hit) row[side] = hit.id;
        });
      });

      // Asked first, because it is one control and it applies to all of them:
      // sending seven cup fixtures with no round would fail seven times over
      // for a reason that is nothing to do with any of the seven lines.
      if (isCup && !state.stage) {
        flash("Choose the round these matches are in.", "warn");
        return;
      }
      // Same reasoning, the league side: a blank matchday is how a fixture
      // renders under "Matchday 0" and nobody notices until it is a table of
      // eight to fix by hand instead of one field to have filled in.
      if (!isCup && !state.matchday) {
        flash("Enter the matchday these matches are in.", "warn");
        return;
      }

      // What is worth sending, and what is wrong before the network is
      // involved. A line with neither team is a spare line, not a mistake —
      // there are three on an empty form and nobody has to delete them.
      const sending = [];
      state.rows.forEach((row) => {
        row.error = "";
        const started = row.home || row.away || row.homeText || row.awayText;
        if (!started) return;
        if (!row.home || !row.away) {
          // Distinguishes "you left it blank" from "what you typed is not a
          // team here", which are different mistakes with different fixes.
          const unmatched = (!row.home && row.homeText)
                         || (!row.away && row.awayText);
          row.error = unmatched
            ? "Pick both teams from the list — type a few letters and tap one."
            : "Pick both teams.";
          return;
        }
        if (row.home === row.away) { row.error = "A team cannot play itself."; return; }
        sending.push(row);
      });

      if (!sending.length) {
        drawAddFixture();
        flash(state.rows.some((r) => r.error)
          ? "Some lines are not finished — see below."
          : "Fill in at least one match.", "warn");
        return;
      }
      state.busy = true;
      button.disabled = true;
      button.textContent = `Adding ${sending.length}…`;

      const { data, error } = await supabase.rpc("create_fixtures", {
        p_competition_id: state.competition.competition_id,
        p_source_ref: state.source.trim(),
        p_fixtures: sending.map((row) => {
          const fixture = {
            home: row.home, away: row.away,
            date: row.date, kickoff: row.kickoff, venue: row.venue.trim(),
          };
          if (isCup) fixture.stage = state.stage;
          else fixture.matchday = state.matchday;
          return fixture;
        }),
      });

      state.busy = false;
      button.disabled = false;

      if (error) {
        // The call itself failed, so nothing was written and nothing typed is
        // lost — the form is redrawn exactly as it stands.
        drawAddFixture();
        flash(humanError(error), "error");
        return;
      }

      // One result per line sent, in order, saying which. A line that saved
      // leaves the form; a line that did not keeps everything on it and gains
      // the reason, which is the only state worth being in after a partial
      // success.
      const results = new Map((data || []).map((r) => [r.idx, r]));
      let saved = 0;
      sending.forEach((row, i) => {
        const result = results.get(i + 1);
        if (result?.ok) {
          saved += 1;
          state.added.unshift({
            public_id: result.public_id,
            homeName: teamName(row.home), awayName: teamName(row.away),
            date: row.date, kickoff: row.kickoff, venue: row.venue.trim(),
          });
          // A ground typed on this screen joins the suggestion list for the
          // rest of it. The second half of a fixture list often repeats a
          // ground from the first, and re-typing it slightly differently is
          // precisely how one place ends up with two venue_ids.
          const ground = row.venue.trim();
          if (ground && !venues.some((n) => n.toLowerCase() === ground.toLowerCase())) {
            venues.push(ground);
            venues.sort((a, b) => a.localeCompare(b));
          }
          row.done = true;
        } else {
          row.error = result ? rowError(result.message)
                             : "That line was not saved — please try it again.";
        }
      });
      state.rows = state.rows.filter((row) => !row.done);
      const failed = state.rows.filter((row) => row.error).length;

      if (saved) {
        // The home screen is now out of date in a way the reporter can see,
        // and so is the published fixture list.
        invalidateHome();
        requestRebuild();
      }
      // Everything landed: come back empty and ready for the next graphic,
      // keeping the competition, matchday and source — which is what the
      // second week of a fixture list shares with the first.
      if (!state.rows.length) {
        state.rows = Array.from({ length: START_ROWS }, () => {
          const row = blankRow();
          row.date = state.date;
          row.kickoff = state.kickoff;
          return row;
        });
      }

      drawAddFixture();
      if (saved && !failed) {
        flash(`${saved} fixture${saved === 1 ? "" : "s"} added.`, "ok");
      } else if (saved) {
        flash(`${saved} added. ${failed} still ${failed === 1 ? "needs" : "need"}`
              + " attention below.", "warn", 9000);
      } else {
        flash("Nothing was added — see the lines below.", "error");
      }
    });
  }

  loadTeams();
  loadMatchdayHint();
}

// ── The matchday grid ────────────────────────────────────────────────────────
// A matchday is not a match, and the portal only ever knew how to report one
// match. Eight results meant eight screens: open, tap the steppers, type the
// source, publish, go back, find the next one — eight round trips on one bar
// of signal, with the SAME source typed eight times because it is the same
// graphic. This is that whole afternoon as one screen and one button.
//
// It is the fixture form's shape, deliberately: the things the whole matchday
// shares said once at the top, a line per match, one submission, and per-line
// answers so a failure costs only the line it belongs to. The reporter who has
// used #/add already knows how to use this.
//
// THE RULES LIVE IN results_grid.js, not here. Which lines changed, which are
// safe to send, what to do with the answer, whether a result has any
// provenance — all of it is plain functions over plain objects in that file,
// because those are the decisions that must survive a dropped connection and
// they cannot be checked by looking at a rendered screen. This function is the
// markup and the wiring; `node --test tests/js/` is where the behaviour is
// verified.
//
// IT IS ALSO PHASE 2'S REVIEW SCREEN. The AI importer fills these same rows
// and publishes through this same button — there is one grid, not two.
// (`grid` is imported at the top of this file, with the other modules.)

// The same ceiling submit_match_reports enforces, said before a reporter has
// filled in a line that would be refused.
const RESULTS_MAX = 60;

// ── One line of the grid ─────────────────────────────────────────────────────
// AT MODULE SCOPE, not inside renderResults, because TWO screens draw it: the
// manual grid and the AI import review. That is not code-sharing for its own
// sake — it is the whole safety argument. An imported result and a typed one
// have to be the same object, on the same row, published by the same button,
// or "nothing is published because the AI is confident" becomes a claim about
// two code paths instead of a property of one.
//
// Stacked, not tabular. A five-column table of team/score/score/team/status is
// unreadable at 390px and scrolls sideways, which the site's own rule forbids.
// Each side gets its own line with its score box beside it, so the pairing is
// never ambiguous and nothing has to be scrolled to.

/** What the confirmation button offers to publish, in words. Used by both the
 *  markup and the patch that follows the typing, so the two cannot end up
 *  saying different things. */
const replaceLabel = (row) =>
  grid.isScored(row.status) && row.home !== "" && row.away !== ""
    ? `${row.home}–${row.away}`
    : statusMeta(row.status).label.toLowerCase();

/** `extra` is markup the import screen puts at the top of the row — the
 *  confidence chip, the raw names the model read, the ambiguity. The manual
 *  grid passes nothing and gets exactly what it had. */
/* `scorers` is opt-in and defaults OFF for a reason worth stating. Both screens
 * that draw a grid row build it with grid.gridRow, so both have everything the
 * scorers block reads — and the import review would therefore grow one on any
 * row whose fixture is already played, on a screen where nothing wires it.
 * Buttons that do nothing, which is the fault the carousel's hidden dots exist
 * to avoid. #/results asks for the block; #/import is unchanged by all of this,
 * which is also the promise the shared row path is worth keeping. */
function gridRowHtml(row, i, { extra = "", scorers = false } = {}) {
  // acceptsScore, NOT isScored: a scheduled fixture is the row every reporter
  // opens this screen to fill in, and typing the score is how it stops being
  // scheduled. Only a match somebody has said did not happen has its boxes
  // disabled.
  const scored = grid.acceptsScore(row.status);
  const conflict = grid.isConflict(row);
  const changed = grid.isChanged(row);
  const meta = [formatDate(row.date), formatKickoff(row.kickoff)]
    .filter(Boolean).join(" · ");

  const badge = row.published
    ? '<span class="rp-badge is-done">Published just now</span>'
    : conflict
      ? '<span class="rp-badge is-off">Already has a result</span>'
      : changed
        ? '<span class="rp-badge is-late">Not published yet</span>'
        : grid.isDecided(row.saved.status)
          ? `<span class="rp-badge is-done">${
               esc(statusMeta(row.saved.status).short
                   || statusMeta(row.saved.status).label)}</span>`
          : "";

  const side = (name, value, key) => `
    <div class="rp-gr-side">
      <span class="rp-gr-team">${esc(name)}</span>
      <input class="rp-gr-score" type="text" inputmode="numeric"
             maxlength="2" data-score="${i}:${key}" value="${esc(value)}"
             ${scored ? "" : "disabled"}
             aria-label="${esc(name)} goals, match ${i + 1}">
    </div>`;

  return `
  <li class="rp-gr${conflict ? " is-bad" : changed ? " is-edit" : ""}"
      data-i="${i}">
    <div class="rp-gr-head">
      <span class="rp-gr-meta">${esc(meta)}</span>${badge}
    </div>
    ${extra}
    ${side(row.homeName, row.home, "home")}
    ${side(row.awayName, row.away, "away")}
    <select class="rp-select rp-gr-status" data-row-status="${i}"
            aria-label="What happened, match ${i + 1}">
      ${STATUSES.map((s) => `<option value="${s.value}"${
        s.value === row.status ? " selected" : ""}>${esc(s.label)}</option>`).join("")}
    </select>
    ${grid.isDecided(row.saved.status) ? `
      <div class="rp-gr-conflict" data-conflict="${i}"${conflict ? "" : " hidden"}>
        <p>This match is already published as
           <strong>${esc(grid.savedScoreline(row))}</strong>. Replacing it
           is a correction, and it is recorded as one.</p>
        <div class="rp-btn-row">
          <button class="rp-btn is-ghost" type="button" data-replace="${i}">
            Replace with <span data-replace-label>${esc(replaceLabel(row))}</span></button>
          <button class="rp-btn is-quiet" type="button" data-keep="${i}">
            Keep ${esc(grid.savedScoreline(row))}</button>
        </div>
      </div>` : ""}
    ${row.error ? `<p class="rp-fx-error">${esc(row.error)}</p>` : ""}
    ${scorers ? gridScorersHtml(row, i) : ""}
  </li>`;
}

/** The scorers block under one published grid line.
 *
 *  SHIPPED CLOSED, AND ONLY ON A ROW THAT CAN HOLD GOALS. A matchday of eight
 *  lines with eight open scorer forms is unreadable at 390px, and most rows on
 *  most screens will never get a scorer — the graphic gives the scores and the
 *  names come later, or not at all. So it is a summary line the reporter taps,
 *  which is the carousel-dots bargain again: rendered in the markup and
 *  revealed, never built on demand.
 *
 *  It appears only where grid.acceptsScorers is true — a row whose score is
 *  PUBLISHED, not merely typed. See the Scorers section of results_grid.js:
 *  apply_match_goal refuses a goal on a match with no score, so offering the
 *  box before publishing would collect names the database is about to reject. */
function gridScorersHtml(row, i) {
  if (!grid.acceptsScorers(row)) return "";

  const total = row.scorers.length
    + (row.existing?.home || 0) + (row.existing?.away || 0);
  const room = grid.scorerRoom(row, row.homeTeamId)
    + grid.scorerRoom(row, row.awayTeamId);

  const staged = row.scorers.map((s, j) => {
    const bits = [
      s.minute ? `${esc(s.minute)}'` : "",
      esc(s.playerName),
      s.goalType === "own_goal" ? '<em class="rp-sc-og">OG</em>'
        : s.goalType === "penalty" ? '<em>pen</em>' : "",
    ].filter(Boolean).join(" ");

    // A SIDELESS SCORER ASKS, IT DOES NOT GUESS. Only ever from an import: an
    // own goal, or a column the model could not read. It stays in the list —
    // it is real, it was read off the picture — and simply does not publish
    // until somebody answers, which is the grid's own rule for a row it is not
    // sure about rather than a second idea.
    const ask = s.teamId ? "" : `
      <div class="rp-sc-ask">
        <p>${s.needsSide === "own_goal"
              ? "An own goal counts for the other side. Which side did it count for?"
              : "The graphic did not say which side. Which was it?"}</p>
        <select class="rp-select" data-sc-setside="${i}:${j}"
                aria-label="Which side this goal counted for">
          <option value="">Which side?</option>
          <option value="${esc(row.homeTeamId)}">${esc(row.homeName)}</option>
          <option value="${esc(row.awayTeamId)}">${esc(row.awayName)}</option>
        </select>
      </div>`;

    return `
      <li class="rp-sc-row${s.error ? " is-bad" : ""}${s.teamId ? "" : " is-ask"}">
        <span class="rp-sc-name">${bits}
          ${s.teamId
            ? `<em>${esc(s.teamId === row.homeTeamId ? row.homeName : row.awayName)}</em>`
            : '<em class="rp-sc-unknown">needs a side</em>'}${s.playerId ? "" : `
          <em class="rp-sc-unknown" title="Not linked to a player page">unidentified</em>`}</span>
        ${s.saved
          ? '<span class="rp-badge is-done">Saved</span>'
          : `<button class="rp-btn is-quiet" type="button"
                     data-sc-del="${i}:${j}" aria-label="Remove ${esc(s.playerName)}">×</button>`}
        ${s.error ? `<p class="rp-fx-error">${esc(s.error)}</p>` : ""}
        ${ask}
      </li>`;
  }).join("");

  // The side is a <select> and not a pair of radios for one reason: it is the
  // control that decides goals.team_id, which for an own goal is NOT the side
  // the scorer plays for, and a labelled list of two named teams is harder to
  // tap through without reading than two bare radio buttons are.
  const sideOption = (teamId, name) => {
    const left = grid.scorerRoom(row, teamId);
    return `<option value="${esc(teamId)}"${left ? "" : " disabled"}>${
      esc(name)}${left ? ` (${left} left)` : " (full)"}</option>`;
  };

  return `
  <button class="rp-sc-toggle" type="button" data-sc-toggle="${i}"
          aria-expanded="${row.scorers.length ? "true" : "false"}"
          aria-controls="rp-sc-${i}">${total ? `Scorers (${total})` : "＋ Scorers"}</button>
  <div class="rp-sc" id="rp-sc-${i}" data-scorers="${i}"${
      row.scorers.length ? "" : " hidden"}>
    <ul class="rp-sc-list">${staged}</ul>
    ${room ? `
    <div class="rp-sc-add">
      <select class="rp-select" data-sc-side="${i}"
              aria-label="Which side the goal counted for, match ${i + 1}">
        ${sideOption(row.homeTeamId, row.homeName)}
        ${sideOption(row.awayTeamId, row.awayName)}
      </select>
      <div class="rp-pick" data-pick="scorer">
        <input class="rp-input" name="scorer" placeholder="Scorer's name"
               autocomplete="off" autocapitalize="words" role="combobox"
               aria-expanded="false" aria-autocomplete="list"
               aria-controls="rp-sc-list-${i}">
        <input type="hidden" name="scorer_id" value="">
        <ul class="rp-suggest" id="rp-sc-list-${i}" role="listbox" data-suggest hidden></ul>
      </div>
      <p class="rp-hint" data-pick-note="scorer">Pick the player so the goal
        counts on their page. A name nobody picks still saves and still ranks,
        under the name as typed.</p>
      <div class="rp-row">
        <input class="rp-input" data-sc-min="${i}" placeholder="Min" inputmode="numeric">
        <select class="rp-select" data-sc-type="${i}"
                aria-label="Goal type, match ${i + 1}">
          <option value="">Goal</option>
          <option value="penalty">Penalty</option>
          <option value="own_goal">Own goal</option>
          <option value="header">Header</option>
          <option value="free_kick">Free kick</option>
        </select>
      </div>
      <button class="rp-btn is-ghost" type="button" data-sc-add="${i}">Add scorer</button>
    </div>` : '<p class="rp-hint">Every goal in this match has a scorer.</p>'}
  </div>`;
}

/** Everything about ONE line that the typing can change, patched in place.
 *
 *  The conflict block is rendered for every row that already carries a result
 *  and shipped `hidden`, then revealed here — the homepage carousel's dots,
 *  for the same reason. The alternative was redrawing the line the moment it
 *  became a conflict, which would throw away the very box the reporter is
 *  typing in and take the focus with it. */
function patchGridRow(i, row) {
  const el = view.querySelector(`.rp-gr[data-i="${i}"]`);
  if (!el) return;
  const conflict = grid.isConflict(row);
  el.classList.toggle("is-bad", conflict);
  el.classList.toggle("is-edit", !conflict && grid.isChanged(row));
  const block = el.querySelector("[data-conflict]");
  if (block) {
    block.hidden = !conflict;
    const label = block.querySelector("[data-replace-label]");
    if (label) label.textContent = replaceLabel(row);
  }
}

/** Read the score boxes and status selects back into a row list. Shared for
 *  the same reason the markup is: two screens, one set of controls. */
function syncGridFromDom(form, rows) {
  if (!form) return;
  form.querySelectorAll("[data-score]").forEach((el) => {
    const [i, side] = el.dataset.score.split(":");
    const row = rows[Number(i)];
    if (row) grid.setScore(row, side, el.value);
  });
  form.querySelectorAll("[data-row-status]").forEach((el) => {
    const row = rows[Number(el.dataset.rowStatus)];
    if (row && row.status !== el.value) grid.setStatus(row, el.value);
  });
}

/** The controls on every grid row, wired once for whichever screen drew them.
 *
 *  `onPatch` runs after an in-place change (update the publish button);
 *  `onRedraw` runs when the row's shape has to change (a status that empties
 *  the score boxes, a confirmation being taken back). The split is the
 *  redraw-on-blur rule: a text box may never redraw, a <select> or a button
 *  may. */
function wireGridRows(form, rows, { onPatch, onRedraw }) {
  form.addEventListener("input", (event) => {
    const box = event.target.closest("[data-score]");
    if (!box) return;
    const [i, side] = box.dataset.score.split(":");
    const row = rows[Number(i)];
    if (!row) return;
    grid.setScore(row, side, box.value);
    // Digits only, said back to the box, so a typed letter never sits there
    // looking accepted.
    if (box.value !== row[side]) box.value = row[side];
    // A score marks the match full time — the select beside it has to say so.
    // Patched, not redrawn.
    const statusEl = form.querySelector(`[data-row-status="${i}"]`);
    if (statusEl && statusEl.value !== row.status) statusEl.value = row.status;
    // Editing a confirmed replacement withdraws the confirmation: 2–1 was
    // agreed to and 4–1 is a different claim. Redrawing is right here — the
    // row has to grow its confirmation block back — and safe, because it can
    // only happen on a row the reporter has already stopped at.
    if (row.confirmed) { grid.unconfirm(row); onRedraw(); return; }
    onPatch(i, row);
  });

  // A redraw is correct on a status change: it has to disable and empty both
  // score boxes, and may reveal a conflict block that was not there before.
  form.addEventListener("change", (event) => {
    const el = event.target.closest("[data-row-status]");
    if (!el) return;
    syncGridFromDom(form, rows);
    const row = rows[Number(el.dataset.rowStatus)];
    if (row) { grid.setStatus(row, el.value); grid.unconfirm(row); }
    onRedraw();
  });

  form.addEventListener("click", (event) => {
    const replace = event.target.closest("[data-replace]");
    if (replace) {
      syncGridFromDom(form, rows);
      const row = rows[Number(replace.dataset.replace)];
      if (row) row.confirmed = true;
      onRedraw();
      return;
    }
    const keep = event.target.closest("[data-keep]");
    if (keep) {
      syncGridFromDom(form, rows);
      const row = rows[Number(keep.dataset.keep)];
      if (row) {
        // Back to exactly what is saved, which makes the row unchanged and
        // takes it out of the submission.
        row.home = row.saved.home == null ? "" : String(row.saved.home);
        row.away = row.saved.away == null ? "" : String(row.saved.away);
        row.status = row.saved.status;
        row.confirmed = false;
        row.error = "";
      }
      onRedraw();
    }
  });
}

/** The scorer controls on every published grid row.
 *
 *  Separate from wireGridRows because the two screens that draw grid rows do
 *  not both want this: #/import's review rows have not published yet, so none
 *  of them accepts a scorer and the block never renders. One function per
 *  concern rather than a flag.
 *
 *  THE REDRAW RULE IS THE SAME ONE, AND IT IS WHY THIS IS WIRED AT ALL RATHER
 *  THAN BOUND PER FIELD. Adding a scorer is a BUTTON, so redrawing the screen
 *  under it is safe — the tap has already landed and there is no box holding
 *  focus. The name, minute and side boxes never redraw anything by themselves;
 *  they are read at the moment Add is tapped. That is the team-sheet lesson
 *  (a `change` fires when a box loses focus, which on a phone is the same
 *  gesture as the tap onto the next box) applied before it can bite. */
function wireGridScorers(form, rows, { onRedraw, playerHost }) {
  // A <select> may redraw: its change lands when the picker closes and the
  // next tap is a fresh one. (A text box may not — see the team-sheet lesson
  // in CLAUDE.md.) Answering it turns a held-back scorer into a publishable
  // one, so the row genuinely has to change shape.
  form.addEventListener("change", (event) => {
    const el = event.target.closest("[data-sc-setside]");
    if (!el || !el.value) return;
    const [i, j] = el.dataset.scSetside.split(":").map(Number);
    const row = rows[i];
    if (!row) return;
    const reason = grid.setScorerSide(row, j, el.value);
    if (reason) {
      // Put the select back, so the screen never shows an answer that was not
      // taken. The reason is nearly always "that side did not score", which is
      // the reporter learning something about the graphic.
      el.value = "";
      flash(reason, "warn");
      return;
    }
    onRedraw();
  });

  form.addEventListener("click", (event) => {
    const toggle = event.target.closest("[data-sc-toggle]");
    if (toggle) {
      const block = form.querySelector(
        `[data-scorers="${toggle.dataset.scToggle}"]`);
      if (block) {
        block.hidden = !block.hidden;
        toggle.setAttribute("aria-expanded", String(!block.hidden));
      }
      return;
    }

    const del = event.target.closest("[data-sc-del]");
    if (del) {
      const [i, j] = del.dataset.scDel.split(":").map(Number);
      // Only an unsaved one. A goal already in the database is removed on the
      // match screen by delete_match_goal, which checks it was yours.
      if (rows[i] && grid.removeScorer(rows[i], j)) onRedraw();
      return;
    }

    const add = event.target.closest("[data-sc-add]");
    if (!add) return;
    const i = Number(add.dataset.scAdd);
    const row = rows[i];
    if (!row) return;

    const block = form.querySelector(`[data-scorers="${i}"]`);
    const nameBox = block?.querySelector('input[name="scorer"]');
    const idBox = block?.querySelector('input[name="scorer_id"]');
    const reason = grid.addScorer(row, {
      teamId: block?.querySelector(`[data-sc-side="${i}"]`)?.value || "",
      playerName: nameBox?.value || "",
      playerId: idBox?.value || "",
      minute: block?.querySelector(`[data-sc-min="${i}"]`)?.value || "",
      goalType: block?.querySelector(`[data-sc-type="${i}"]`)?.value || "",
    });

    // The name is NOT cleared on a refusal, and that is the point: "all 2 of
    // Blue Eagles' goals already have a scorer" means the reporter picked the
    // wrong side, not that they typed the wrong person.
    if (reason) { flash(reason, "warn"); return; }
    onRedraw();
  });

  // Reused wholesale from the match screen. It only ever asks its `match` for
  // the two team ids (playsHere), so a grid row shims one — which is what
  // makes a player who has actually worn one of these two shirts sort to the
  // top of the list here exactly as it does there.
  rows.forEach((row, i) => {
    const block = form.querySelector(`[data-scorers="${i}"]`);
    const wrap = block?.querySelector("[data-pick]");
    if (wrap) {
      wirePlayerPicker(wrap, playerHost, {
        home_team_id: row.homeTeamId, away_team_id: row.awayTeamId });
    }
  });
  // A tap anywhere outside every open list means "not that one". One listener
  // for the screen, as wirePlayerPickers does it.
  dismissPicker = (event) => {
    form.querySelectorAll("[data-pick]").forEach((wrap) => {
      if (!wrap.contains(event.target)) wrap._closePicker?.();
    });
  };
}

/** "Yes, publish without match officials" on a grid's publish bar (0061).
 *
 *  The match screen asks with a block of its own; this bar cannot afford one
 *  (it is stuck to the bottom of a 390px screen, and a second line in it
 *  covers a grid row — 0053). So the SAME button asks: the first tap names
 *  how many rows have no officials and turns the button into the answer, and
 *  the second tap publishes. The answer is held against exactly those rows
 *  (grid.officialsAckKey), so changing the batch afterwards asks again.
 *
 *  Returns null when the tap should go ahead, or the rows it is asking about. */
function gridOfficialsGate(state, sending) {
  const missing = grid.rowsWithoutOfficials(sending);
  if (!missing.length) return null;
  const key = grid.officialsAckKey(missing);
  if (state.officialsAsked === key) return null;
  state.officialsAsked = key;
  return missing;
}

/** What the bar should say while the question stands, or null. */
function gridOfficialsAsking(state, sending) {
  const missing = grid.rowsWithoutOfficials(sending);
  if (!missing.length || state.officialsAsked !== grid.officialsAckKey(missing)) return null;
  const n = missing.length;
  return {
    button: "Yes, publish without match officials",
    note: n === sending.length
      ? `${n === 1 ? "This match has" : `None of these ${n} have`} match officials named.`
        + " They go on each match's own screen — publish anyway?"
      : `${n} of these ${sending.length} have no match officials named — publish anyway?`,
  };
}

/** Record the answer for the rows that actually published. A row that
 *  failed keeps its error and was not published, so it is not "published
 *  without officials". Fire-and-forget: the results are already on the site. */
function recordOfficialsSkip(state, sending, channel) {
  const missing = grid.rowsWithoutOfficials(sending);
  if (!missing.length || state.officialsAsked !== grid.officialsAckKey(missing)) return;
  state.officialsAsked = "";
  const ids = missing.filter((row) => !row.error).map((row) => row.matchId);
  if (!ids.length) return;
  supabase.rpc("skip_match_officials", { p_match_ids: ids, p_channel: channel })
    .then(({ error }) => {
      if (error) console.warn("[everyleague] officials skip not recorded:", error);
    });
  // Published now, and the answer recorded: the rows stop asking.
  missing.forEach((row) => { if (!row.error) row.officials = undefined; });
}

/** Fill in row.officials for rows that came from somewhere other than
 *  loadGridMatches — #/import's rows are built from the resolver, which knows
 *  nothing about officials. One query, at publish time, and only for rows
 *  never looked up. A failure leaves them unknown, and unknown never asks:
 *  the question is a nudge, and it is not worth a refused publish. */
async function fillGridOfficials(rows) {
  const unknown = rows.filter((r) => r.officials === undefined && !r.officialsLooked);
  if (!unknown.length) return;
  try {
    const { data, error } = await supabase.from("matches")
      .select(`match_id,${grid.OFFICIAL_NAME_KEYS.join(",")}`)
      .in("match_id", unknown.map((r) => r.matchId));
    if (error) throw error;
    const byId = new Map((data || []).map((m) => [m.match_id, m]));
    unknown.forEach((row) => {
      row.officialsLooked = true;
      const m = byId.get(row.matchId);
      if (m) row.officials = grid.hasMatchOfficials(m);
    });
  } catch (error) {
    console.warn("[everyleague] officials lookup failed:", error);
  }
}

/** Rows the grid can offer at all: a fixture that exists, in the chosen
 *  competition and season. `scheduled` first is not a filter — every one of
 *  them is shown, because correcting last week's result is the other reason to
 *  open this screen. */
async function loadGridMatches(competitionId, seasonId) {
  const { data, error } = await supabase.from("matches")
    // The four officials' names ride along here and NOT on MATCH_FIELDS (the
    // home screen's list, which should not carry eighty referees it never
    // shows — see drawDetail). They are what lets Publish ask "without match
    // officials?" (0061) without a second round-trip; grid.gridRow reads them.
    .select(`${MATCH_FIELDS},${grid.OFFICIAL_NAME_KEYS.join(",")}`)
    .eq("competition_id", competitionId)
    .eq("season_id", seasonId)
    .order("date", { ascending: true })
    .order("match_id", { ascending: true });
  if (error) throw error;
  const matches = data || [];

  // Goal rows these matches already have, per side, so the grid can say "all 2
  // of Blue Eagles' goals already have a scorer" before the RPC has to.
  //
  // A SECOND QUERY AND A FAILED ONE IS NOT AN ERROR. Every count it fills in
  // is an early warning that submit_match_goals repeats under a row lock, so
  // losing it costs a rejection the reporter could have been spared and
  // nothing else. Refusing to draw the whole matchday because a count query
  // timed out would be the wrong trade on this connection — the same bargain
  // every optional lookup in this portal makes.
  try {
    const { data: goals } = await supabase.from("goals")
      .select("match_id,team_id")
      .in("match_id", matches.map((m) => m.match_id));
    const tally = new Map();
    (goals || []).forEach((g) => {
      tally.set(`${g.match_id}:${g.team_id}`,
                (tally.get(`${g.match_id}:${g.team_id}`) || 0) + 1);
    });
    matches.forEach((m) => {
      m.scorer_count_home = tally.get(`${m.match_id}:${m.home_team_id}`) || 0;
      m.scorer_count_away = tally.get(`${m.match_id}:${m.away_team_id}`) || 0;
    });
  } catch { /* counts stay 0; the RPC is still the authority */ }

  return matches;
}

/** The matchday to open on: the earliest one that still has a fixture with no
 *  result. That is what a reporter came here to fill in — opening on the
 *  newest would land on a round that has not been played, and opening on the
 *  first would land on one finished months ago. */
function likeliestStage(matches) {
  const stages = stageOptions(matches);
  const pending = stages.find((s) => matches.some(
    (m) => m.stage === s && m.status === "scheduled"));
  return pending || stages[stages.length - 1] || "";
}

async function renderResults(params) {
  h('<div class="rp-loading"><span class="rp-spinner"></span><p>Loading…</p></div>');

  let competitions, season;
  try {
    [competitions, season] = await Promise.all([entryCompetitions(), activeSeason()]);
  } catch (error) {
    h('<p class="rp-empty">Could not load your competitions.</p>'
      + '<a class="rp-btn is-ghost" href="#/">Back to my matches</a>');
    flash(humanError(error), "error");
    return;
  }

  if (!competitions.length) {
    h(`<a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
       <p class="rp-empty">You have no competitions to report results for.
         ${context.isAdmin ? "Create a league first."
                           : "Ask an administrator to assign you one."}</p>`);
    return;
  }
  if (!season) {
    h(`<a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
       <p class="rp-empty">No season is marked active, so there is nothing to
         report. An administrator needs to set one.</p>`);
    return;
  }

  // Arriving from a filtered home screen keeps the context: the reporter has
  // already said which league and which round, and being asked again is the
  // app forgetting something it was just told. The same parameter names as
  // the home filters, so the link is a plain hand-off.
  const wanted = params?.get("comp");
  const state = {
    competition: competitions.find((c) => c.competition_id === wanted)
                 || competitions[0],
    matches: null,
    stage: params?.get("md") || "",
    date: params?.get("date") || "",
    rows: [],
    // The shared source, one for the whole submission.
    sourceText: "",
    sourceChoice: "",
    sourceDirect: false,
    busy: false,
    // Whether the stage was chosen by the reporter or guessed for them. A
    // guess must not survive changing competition.
    stagePicked: Boolean(params?.get("md") || params?.get("date")),
  };

  const sharedSource = () => grid.resolveSource({
    text: state.sourceText,
    choice: state.sourceChoice,
    direct: state.sourceDirect,
    reporterName: context.reporter?.name || "",
    today: formatDate(catToday()),
  });

  async function loadMatches() {
    state.matches = null;
    drawResults();
    try {
      state.matches = await loadGridMatches(
        state.competition.competition_id, season.season_id);
    } catch (error) {
      state.matches = [];
      flash(humanError(error), "error");
    }
    if (!state.stagePicked) state.stage = likeliestStage(state.matches);
    rebuildRows();
    drawResults();
  }

  /** The rows for the current narrowing. Rebuilt only when the narrowing
   *  changes — never on a redraw — because a row holds what the reporter has
   *  typed and rebuilding would be rule 1 broken in the least visible way. */
  function rebuildRows() {
    const shown = (state.matches || []).filter((m) => {
      if (state.stage && m.stage !== state.stage) return false;
      if (state.date && m.date !== state.date) return false;
      return true;
    });
    state.rows = shown.slice(0, RESULTS_MAX).map(grid.gridRow);
    state.overflow = Math.max(0, shown.length - RESULTS_MAX);
  }

  /** Read the boxes back into state before anything that redraws. The score
   *  inputs also write through on every keystroke (see wireResults) so the
   *  publish count can follow the typing; this is the belt to that's braces,
   *  and it is what makes changing the matchday safe. */
  function syncFromDom() {
    const form = view.querySelector("[data-grid]");
    if (!form) return;
    // The shared source belongs to this screen; the rows are read by the same
    // helper the import review uses.
    state.sourceText = form.querySelector("[data-source]")?.value ?? state.sourceText;
    syncGridFromDom(form, state.rows);
  }

  function drawResults() {
    const compOptions = competitions.map((c) => `
      <option value="${esc(c.competition_id)}"${
        c.competition_id === state.competition.competition_id ? " selected" : ""}>
        ${esc(c.label)}</option>`).join("");

    const stages = stageOptions(state.matches || []);
    const stagePicker = `
      <label class="rp-label" for="gr-stage">Matchday</label>
      <select class="rp-select" id="gr-stage" data-stage>
        <option value="">Every matchday</option>
        ${stages.map((s) => `<option value="${esc(s)}"${
          s === state.stage ? " selected" : ""}>${esc(stageLabel(s))}</option>`).join("")}
      </select>
      <label class="rp-label" for="gr-date">…or one date</label>
      <input class="rp-input rp-date" id="gr-date" type="date" data-date
             value="${esc(state.date)}">
      <p class="rp-hint">Narrow to the list in front of you. Both can be set;
        a matchday spread over two days is normal.</p>`;

    const { sending, conflicts } = grid.collectReports(state.rows);
    const n = sending.length;
    // Staged scorers are counted separately from changed results, because they
    // are a separate submission to a separate RPC: the results above are
    // already published, which is the only reason these rows can hold a goal
    // at all.
    const scorerCount = grid.collectGoals(state.rows).goals.length;

    const body = state.matches === null
      ? '<div class="rp-loading"><span class="rp-spinner"></span><p>Loading fixtures…</p></div>'
      : !state.rows.length
        ? `<p class="rp-empty">No fixtures here. ${
             state.matches.length
               ? "Try another matchday or clear the date."
               : `${esc(state.competition.label)} has no fixtures for
                  ${esc(season.label)} yet.`}</p>
           <a class="rp-btn is-ghost" href="#/add?comp=${esc(
              state.competition.competition_id)}">＋ Add fixtures</a>`
        : `
      <h2 class="rp-field-head">Source (where is this information from?)</h2>
      <div class="rp-chips" data-source-chips>
        ${grid.SOURCE_CHOICES.map((c) => `
          <button class="rp-chip${c.key === state.sourceChoice ? " is-on" : ""}"
                  type="button" data-choice="${esc(c.key)}"
                  aria-pressed="${c.key === state.sourceChoice}">${esc(c.label)}</button>`).join("")}
        <button class="rp-chip${state.sourceDirect ? " is-on" : ""}" type="button"
                data-choice="__direct" aria-pressed="${state.sourceDirect}">Direct report by me</button>
      </div>
      <input class="rp-input" type="text" data-source maxlength="500"
             value="${esc(state.sourceText)}"
             placeholder="Facebook link, or how you know"
             autocapitalize="sentences" autocorrect="off" spellcheck="false">
      <p class="rp-hint">Never shown publicly, and recorded against every
        result published below. Leave it empty and each match keeps the source
        it already has.</p>

      <h2 class="rp-field-head">The results</h2>
      <p class="rp-hint" style="margin-top:0">Type the score and the match is
        marked full time. Only the lines you change are published.${
        state.overflow ? ` Showing the first ${RESULTS_MAX} — narrow to a
        matchday to see the rest.` : ""}</p>
      <ol class="rp-grid-list">${state.rows.map((row, i) => gridRowHtml(row, i, { scorers: true })).join("")}</ol>

      <div class="rp-publish">
        ${scorerCount ? `
        <button class="rp-btn" type="button" data-save-scorers>Save ${
          scorerCount} scorer${scorerCount === 1 ? "" : "s"}</button>` : ""}
        <button class="rp-btn" type="button" data-publish ${n ? "" : "disabled"}>${
          n ? `Publish ${n} result${n === 1 ? "" : "s"}` : "Nothing changed yet"}</button>
        <p class="rp-publish-note" data-note>${
          // ONE note, whatever is pending. This bar is stuck to the bottom of a
          // 390px screen and every line in it is a line of the matchday the
          // reporter cannot see; a second button already costs 48px, and a
          // second explanation under it was covering a whole grid row.
          scorerCount
            ? `Scorers save separately — the results above are already published.`
            : conflicts.length
            ? `${conflicts.length} match${conflicts.length === 1 ? "" : "es"}
               already ${conflicts.length === 1 ? "has" : "have"} a result —
               confirm ${conflicts.length === 1 ? "it" : "them"} above to
               include ${conflicts.length === 1 ? "it" : "them"}.`
            : n ? "These will appear on everyleague.co within a few minutes."
                : "Enter a score, or say what happened instead."}</p>
      </div>`;

    h(`<a class="rp-btn is-quiet" href="#/" style="margin-top:0">&larr; My matches</a>
       <h1 class="rp-login-head">Matchday results</h1>
       <p class="rp-login-sub">${esc(season.label)} season.</p>
       <form class="rp-form" data-grid autocomplete="off">
         <label class="rp-label" for="gr-comp">Competition</label>
         <select class="rp-select" id="gr-comp" data-comp>${compOptions}</select>
         ${state.matches === null ? "" : stagePicker}
         ${body}
       </form>`);

    wireResults();
  }

  function wireResults() {
    const form = view.querySelector("[data-grid]");
    if (!form) return;
    const button = form.querySelector("[data-publish]");
    const note = form.querySelector("[data-note]");

    // No submit button exists on this form — publishing is an explicit tap —
    // so Enter in the source box must not reload the page with the whole
    // matchday still unsent.
    form.addEventListener("submit", (event) => event.preventDefault());

    form.querySelector("[data-comp]").addEventListener("change", (event) => {
      syncFromDom();
      state.competition = competitions.find(
        (c) => c.competition_id === event.target.value) || competitions[0];
      // A matchday belongs to a competition: "matchday 12" in a league that
      // has played six would show an empty screen and read as a bug. The date
      // is kept, because a Saturday is a Saturday everywhere.
      state.stage = "";
      state.stagePicked = false;
      state.rows = [];
      loadMatches();
    });

    // A <select> may redraw: its change lands when the picker closes and the
    // next tap is a fresh one. A text box may NOT — see the score inputs
    // below, and the team-sheet lesson that rule came from.
    form.querySelector("[data-stage]")?.addEventListener("change", (event) => {
      syncFromDom();
      state.stage = event.target.value;
      state.stagePicked = true;
      rebuildRows();
      drawResults();
    });
    form.querySelector("[data-date]")?.addEventListener("change", (event) => {
      syncFromDom();
      state.date = event.target.value;
      state.stagePicked = true;
      rebuildRows();
      drawResults();
    });

    // While the fixtures are loading, and on a matchday with none, there is no
    // grid below the pickers — so there is nothing further to wire. The three
    // controls above are the whole screen in that state.
    if (!button || !note) return;

    // ── The publish button follows the typing ────────────────────────────────
    // Patched, never redrawn. A `change` fires when a box loses focus, which on
    // a phone is the same gesture as the tap onto the next box — redrawing
    // there throws away the node the tap is travelling towards and costs every
    // field after the first a second tap. So the score boxes patch exactly
    // what they control: their own row's status select, this row's classes,
    // and the button.
    function refreshButton() {
      const { sending, conflicts } = grid.collectReports(state.rows);
      const n = sending.length;
      const asking = gridOfficialsAsking(state, sending);
      button.disabled = state.busy || !n;
      button.textContent = state.busy
        ? `Publishing ${n}…`
        : asking ? asking.button
        : n ? `Publish ${n} result${n === 1 ? "" : "s"}` : "Nothing changed yet";
      note.textContent = asking && !state.busy ? asking.note
        : conflicts.length
        ? `${conflicts.length} match${conflicts.length === 1 ? "" : "es"} already `
          + `${conflicts.length === 1 ? "has" : "have"} a result — confirm `
          + `${conflicts.length === 1 ? "it" : "them"} above to include `
          + `${conflicts.length === 1 ? "it" : "them"}.`
        : n ? "These will appear on everyleague.co within a few minutes."
            : "Enter a score, or say what happened instead.";
    }

    // The score boxes, the status selects and the confirm/keep buttons — the
    // same controls the import review screen draws, wired by the same helper.
    // onRedraw syncs first because a redraw throws the DOM away and the
    // half-typed scores have to survive it (rule 1).
    wireGridRows(form, state.rows, {
      onPatch: (i, row) => { refreshButton(); patchGridRow(i, row); },
      onRedraw: () => { syncFromDom(); drawResults(); },
    });

    wireGridScorers(form, state.rows, {
      onRedraw: () => { syncFromDom(); drawResults(); },
      playerHost: form,
    });

    // The source chips. One choice at a time, and tapping the one already on
    // turns it off — a chip that cannot be un-tapped is a trap when the
    // reporter meant to type a link instead.
    form.querySelector("[data-source-chips]")?.addEventListener("click", (event) => {
      const chip = event.target.closest("[data-choice]");
      if (!chip) return;
      syncFromDom();
      const key = chip.dataset.choice;
      if (key === "__direct") {
        state.sourceDirect = !state.sourceDirect;
        if (state.sourceDirect) state.sourceChoice = "";
      } else {
        state.sourceChoice = state.sourceChoice === key ? "" : key;
        if (state.sourceChoice) state.sourceDirect = false;
      }
      drawResults();
    });

    // SCORERS ARE THEIR OWN SUBMISSION, not part of Publish. The results they
    // hang off are already saved — that is what made the block appear — so
    // folding them into the publish button would put a second, differently
    // shaped failure behind a button whose sentence is about results. Two
    // buttons, each saying what it is about to do.
    view.querySelector("[data-save-scorers]")?.addEventListener("click", async (event) => {
      if (state.busy) return;                  // rule 2: never submit twice
      clearFlash();
      const { sending, goals } = grid.collectGoals(state.rows);
      if (!goals.length) return;

      state.busy = true;
      event.currentTarget.disabled = true;

      const { data, error } = await supabase.rpc("submit_match_goals", {
        p_competition_id: state.competition.competition_id,
        p_season_id: season.season_id,
        p_goals: goals,
      });

      state.busy = false;

      if (error) {
        // Nothing was written, so nothing typed is lost: the screen is redrawn
        // exactly as it stands and every staged scorer is still on its row.
        drawResults();
        flash(humanError(error), "error");
        return;
      }

      const { saved, failed } = grid.applyGoalsResult(sending, data, humanError);
      // A scorer renders under the result on everyleague.co, so it earns a
      // build the same way a score does — and one build for the batch.
      if (saved) requestRebuild();

      drawResults();
      const { message, kind } = grid.summarizeGoals(saved, failed);
      flash(saved && !failed
        ? `${message} The site updates in a few minutes.`
        : message, kind, failed ? 9000 : 5000);
    });

    button?.addEventListener("click", async () => {
      if (state.busy) return;                  // rule 2: never submit twice
      clearFlash();
      syncFromDom();

      const { sending, reports, conflicts } = grid.collectReports(state.rows);
      if (!sending.length) {
        drawResults();
        flash(conflicts.length
          ? "Confirm the matches that already have a result, or change them back."
          : state.rows.some((r) => r.error)
            ? "Some lines are not finished — see below."
            : "Nothing has changed yet.", "warn");
        return;
      }

      // PROVENANCE IS NOT OPTIONAL FOR A NEW RESULT. A score that arrives with
      // nothing at all saying where it came from cannot be checked by anyone
      // later, and the reporter is the only person who will ever know. It is
      // one tap to answer, so it is asked rather than assumed.
      const source = sharedSource();
      const needing = grid.rowsNeedingSource(sending, source);
      if (needing.length) {
        drawResults();
        flash(`Say where ${needing.length === 1 ? "this result comes"
                                                : "these results come"} from —`
              + " tap one of the buttons above, or type a link.", "warn", 8000);
        view.querySelector("[data-source-chips]")
          ?.scrollIntoView({ block: "center", behavior: "smooth" });
        return;
      }

      // The officials question (0061): asked by this tap, answered by the next.
      if (gridOfficialsGate(state, sending)) {
        refreshButton();
        return;
      }

      state.busy = true;
      refreshButton();

      const { data, error } = await supabase.rpc("submit_match_reports", {
        p_competition_id: state.competition.competition_id,
        p_season_id: season.season_id,
        p_source_ref: source,
        p_reports: reports,
      });

      state.busy = false;

      if (error) {
        // The call itself failed, so nothing was written and nothing typed is
        // lost — the screen is redrawn exactly as it stands (rule 1).
        drawResults();
        flash(humanError(error), "error");
        return;
      }

      const { saved, failed } = grid.applyBatchResult(sending, data, humanError);
      recordOfficialsSkip(state, sending, "grid");

      if (saved) {
        // The home screen's buckets are now wrong for these matches, and so is
        // the published site. ONE rebuild for the whole batch — the nudge is
        // debounced server-side anyway, but asking once is the honest shape.
        invalidateHome();
        requestRebuild();
      }

      drawResults();
      const { message, kind } = grid.summarize(saved, failed);
      flash(saved && !failed
        ? `${message} The site updates in a few minutes.`
        : message, kind, failed ? 9000 : 5000);
    });

    refreshButton();
  }

  loadMatches();
}

// ── Reading results off a picture ────────────────────────────────────────────
// #/import. A reporter has the results already — on a Facebook graphic, in a
// WhatsApp message, on a printed sheet — and the work is retyping them. This
// removes the typing and keeps every decision.
//
// IT PUBLISHES THROUGH THE GRID, NOT BESIDE IT. The rows below are the same
// objects #/results uses, drawn by the same gridRowHtml, wired by the same
// wireGridRows, and published by the same submit_match_reports. There is no
// path here that can put a result on the site that a reporter could not have
// typed by hand, which is what makes "nothing is published because the AI is
// confident" a fact about the architecture instead of a promise.
//
// THREE CONFIDENCES, AND ONLY ONE OF THEM IS PRE-FILLED.
//   green   the proposal is applied to the row, so it is a changed row and
//           will publish — the reporter is confirming a filled-in grid.
//   yellow  the fixture is shown and the score is NOT applied. There is a
//           button offering it. That is what "confirmation required" means
//           here: one tap, on the row, with the reason beside it.
//   red     no fixture, or several. Listed with what the model read and what
//           the database offered, and not publishable at all.
//
// A yellow row that is never tapped simply does not publish, and the green
// ones around it still do — which is the brief's "publish the confident ones
// without losing the unresolved one", achieved by the rule the grid already
// had rather than by a second concept.

const IMPORT_BUCKET = "report-imports";

const CONFIDENCE = {
  green: { label: "Ready", cls: "is-green" },
  yellow: { label: "Check this", cls: "is-yellow" },
  red: { label: "Not matched", cls: "is-red" },
};

// Reasons the matcher returns, said in words a reporter can act on. An unknown
// reason renders as nothing rather than as a code — the list is allowed to
// grow in SQL without this file being wrong.
const REASON_TEXT = {
  sides_swapped: "The graphic lists the teams the other way round.",
  name_guessed: "The name was matched loosely, not exactly.",
  home_name_ambiguous: "More than one team answers to that home name.",
  away_name_ambiguous: "More than one team answers to that away name.",
  already_has_result: "This match already has a published result.",
  date_disagrees: "The date on the graphic is not this fixture's date.",
  date_not_found: "No fixture on that date — matched without it.",
  batch_consensus: "Matched using the rest of the page, not this row alone.",
  several_fixtures: "These teams meet more than once — say which.",
  no_fixture: "No fixture between these teams this season.",
  team_not_found: "That team is not in a competition you report.",
  narrowed_by_date: "",
  narrowed_by_matchday: "",

  // ...and the fixture side (0049). Same table, because they are the same
  // kind of sentence: a reason a reporter can act on, or nothing at all.
  no_competition: "I could not tell which competition this is — choose one.",
  same_team: "The two sides read as the same team.",
  already_listed: "",
  differs_from_listed: "",
  several_existing: "These teams already meet more than once — say which.",
  reversed_existing: "These teams are already listed the other way round on "
                     + "that date.",
  kickoff_guessed: "The kick-off had no am/pm, so it was read as afternoon.",
  no_date: "The graphic did not give a date.",
  venue_unknown: "That ground is not one I know — type it to add it.",
};

/** A resolved item becomes a grid row, on the DATABASE's terms.
 *
 *  The fixture decides which side is home, not the graphic — so when the
 *  matcher says the sides were swapped, the scores are swapped back to match
 *  the fixture rather than the fixture being described the way the picture
 *  drew it. The row then reads like every other row on the site. */
function importRow(item, i) {
  const m = item.match;
  const row = grid.gridRow({
    match_id: m.match_id,
    public_id: m.public_id,
    date: m.date, kickoff: "", stage: m.stage,
    status: m.status,
    home_goals: m.home_goals, away_goals: m.away_goals,
    home_team_id: m.home_team_id, away_team_id: m.away_team_id,
    home: { display_name: m.home_name }, away: { display_name: m.away_name },
    // Blank on purpose: an imported result must carry the import's own
    // source, and a blank here is what makes rowsNeedingSource insist on it.
    source_ref: "",
  });
  row.idx = i;
  row.item = item;
  row.proposal = proposalFor(item);
  return row;
}

/** The scorers the model read for one resolved item.
 *
 *  JOINED BY INDEX, AND THE INDEX IS SOUND BY CONSTRUCTION.
 *  resolve_import_candidates numbers its items 1..n over `extracted.results`
 *  in order, so `extracted.results[item.idx - 1]` IS the row this candidate
 *  came from. It is read here rather than carried through `raw` because the
 *  resolver copies fields across by name and scorers is not one of them —
 *  adding it there would be a migration to move data the client already holds.
 *
 *  The orientation goes with it: a graphic that drew the fixture the other way
 *  round has its scorers on the wrong side too, and scorersFromImport is where
 *  that is undone. */
function importScorerDrafts(item, extracted) {
  const source = (extracted?.results || [])[Number(item.idx) - 1];
  const m = item.match || {};
  return grid.scorersFromImport(source?.scorers, {
    homeTeamId: m.home_team_id,
    awayTeamId: m.away_team_id,
    flipped: m.orientation === "flipped",
  });
}

/** What the model read, expressed the way the fixture is stored. */
function proposalFor(item) {
  const raw = item.raw || {};
  const flipped = item.match?.orientation === "flipped";
  const home = flipped ? raw.away_score : raw.home_score;
  const away = flipped ? raw.home_score : raw.away_score;
  const status = raw.status && raw.status !== "unknown" ? raw.status : "";
  if (status && status !== "played") return { status, home: null, away: null };
  if (home === null || home === undefined || away === null || away === undefined) {
    return null;
  }
  return { status: "played", home: Number(home), away: Number(away) };
}

const proposalLabel = (p) =>
  !p ? "" : p.status === "played" ? `${p.home}–${p.away}`
                                  : statusMeta(p.status).label.toLowerCase();

/** Put the proposal on the row. This is the ONLY way an extracted score
 *  reaches a publishable state, and it happens either automatically for a
 *  green row or on an explicit tap for a yellow one. */
function applyProposal(row) {
  const p = row.proposal;
  if (!p) return row;
  if (p.status === "played") {
    grid.setStatus(row, "played");
    grid.setScore(row, "home", String(p.home));
    grid.setScore(row, "away", String(p.away));
  } else {
    grid.setStatus(row, p.status);
  }
  row.applied = true;
  return row;
}

/** Upload the photo, if there is one, and open an import row for whatever
 *  was sent. Returns the import id; throws, because each caller owns its own
 *  screen and decides what a failure there looks like.
 *
 *  Shared by #/import and the match screen's "Fill in from a match report":
 *  one place that knows the storage path rule and the channel vocabulary. */
// The report-imports bucket's cap (0042), said before the upload rather than
// after it.
const PDF_MAX_BYTES = 10 * 1024 * 1024;

const isPdf = (file) => file?.type === "application/pdf"
  || /\.pdf$/i.test(file?.name || "");

async function createImport({ file, url = "", text = "" }) {
  let storagePath = "";
  if (file) {
    // '<reporter_id>/<uuid>.jpg' — the path IS the authorization, which is
    // what the storage policy in 0042 reads. The bucket is private. A photo
    // has been shrunk to a JPEG by now; a PDF (0064, a pre-match report) is
    // sent as it is, and its extension is how import-extract knows to read
    // it as a document.
    const pdf = isPdf(file);
    storagePath = `${context.reporter.reporter_id}/${crypto.randomUUID()}.${pdf ? "pdf" : "jpg"}`;
    const { error } = await supabase.storage.from(IMPORT_BUCKET)
      .upload(storagePath, file, { contentType: pdf ? "application/pdf" : "image/jpeg" });
    if (error) throw error;
  }
  const channel = file && url ? "image_url"
    : file ? "image" : url && !text ? "url" : "text";
  const { data: importId, error } = await supabase.rpc("create_report_import", {
    p_channel: channel,
    p_source_url: url,
    p_pasted_text: text,
    p_storage_path: storagePath,
  });
  if (error) throw error;
  return importId;
}

/** Run import-extract on an import. Returns {payload} on an answer — which
 *  may itself be an expected "could not read the link" — {reason} for a
 *  refusal the caller words, or {error}. Never throws.
 *
 *  `mode: "match_report"` reads ONLY the report (runReportOnly): the caller
 *  already knows the match. */
async function extractImport(importId, mode = "") {
  try {
    const body = mode ? { import_id: importId, mode } : { import_id: importId };
    const { data, error } = await supabase.functions.invoke("import-extract", { body });
    if (error) return { reason: await functionError(error, data) };
    return { payload: data };
  } catch (error) {
    return { error };
  }
}

async function renderImport(params) {
  const state = {
    step: "submit",
    file: null, preview: "", text: "", url: "",
    importId: params?.get("id") || "",
    extracted: null, resolved: null,
    groups: [], unmatched: [],
    busy: false, note: "", linkReason: "",
    // The open team-namer, if any: { key, raw, term, results, note, busy }.
    // One at a time — this is a 390px screen and two open search boxes on it
    // is two lists nobody asked for.
    fix: null,
  };

  const sourceRef = () => (state.url.trim()
    || `Imported from a screenshot by ${context.reporter?.name || "a reporter"}`
       + `, ${formatDate(catToday())}`).slice(0, 500);

  // ── Submitting ─────────────────────────────────────────────────────────────

  function drawSubmit() {
    h(`<a class="rp-btn is-quiet" href="#/" style="margin-top:0">&larr; My matches</a>
       <h1 class="rp-login-head">Fill from a screenshot</h1>
       <p class="rp-login-sub">Send whatever you have. Nothing is published
         until you approve it.</p>
       <form class="rp-form" data-import autocomplete="off">
         <label class="rp-label" for="im-file">Screenshot or photo</label>
         <input class="rp-input" id="im-file" type="file" data-file
                accept="image/jpeg,image/png,image/webp" capture="environment">
         <p class="rp-hint">A results graphic, a team-sheet graphic, or a photo
           of a printed sheet. It is shrunk on this phone before it is sent.</p>
         ${state.preview
           ? `<img class="rp-imp-preview" src="${esc(state.preview)}" alt="">`
           : ""}

         <label class="rp-label" for="im-url">Link (optional)</label>
         <input class="rp-input" id="im-url" type="url" data-url inputmode="url"
                value="${esc(state.url)}" placeholder="https://facebook.com/..."
                autocapitalize="off" autocorrect="off" spellcheck="false">
         <p class="rp-hint">Kept as the source whether or not it can be read.
           A club's match report on its own website can usually be read
           straight from the link — line-ups, cards, officials and all.
           Facebook usually cannot be — send a screenshot with it.</p>

         <label class="rp-label" for="im-text">…or paste the text</label>
         <textarea class="rp-input rp-textarea" id="im-text" data-text rows="5"
                   placeholder="Blue Eagles 2-1 Silver Strikers&#10;Wanderers 0-0 Bullets"
                   >${esc(state.text)}</textarea>

         ${state.note ? `<p class="rp-hint is-warn">${esc(state.note)}</p>` : ""}

         <div class="rp-publish">
           <button class="rp-btn" type="button" data-read>Read it</button>
           <p class="rp-publish-note">Or
             <a href="#/results">enter the results by hand</a>.</p>
         </div>
       </form>`);

    const form = view.querySelector("[data-import]");
    form.addEventListener("submit", (e) => e.preventDefault());
    form.querySelector("[data-file]").addEventListener("change", async (event) => {
      const file = event.target.files?.[0];
      if (!file) return;
      state.url = form.querySelector("[data-url]").value;
      state.text = form.querySelector("[data-text]").value;
      try {
        const blob = await shrinkImage(file);
        state.file = blob;
        state.preview = URL.createObjectURL(blob);
      } catch {
        state.file = null; state.preview = "";
        state.note = "That file is not a photo I can read. Try a JPG or PNG.";
      }
      drawSubmit();
    });
    form.querySelector("[data-read]").addEventListener("click", () => {
      state.url = form.querySelector("[data-url]").value.trim();
      state.text = form.querySelector("[data-text]").value.trim();
      submit();
    });
  }

  function drawReading(message) {
    h(`<div class="rp-loading"><span class="rp-spinner"></span>
         <p>${esc(message)}</p>
         <p class="rp-hint">Nothing is published until you have looked at it.</p>
       </div>`);
  }

  async function submit() {
    if (state.busy) return;                      // rule 2
    if (!state.file && !state.text && !state.url) {
      flash("Add a screenshot, some text, or a link.", "warn");
      return;
    }
    state.busy = true;
    clearFlash();
    drawReading("Sending…");

    try {
      state.importId = await createImport(state);
    } catch (error) {
      state.busy = false;
      state.note = "";
      drawSubmit();
      flash(humanError(error), "error");
      return;
    }

    await read();
  }

  /** Extract, then resolve. Two calls because they need two different things:
   *  the first needs the model key and runs server-side, the second needs THIS
   *  reporter's identity and so has to run as them. */
  async function read() {
    drawReading("Reading it…");
    const { payload, reason, error } = await extractImport(state.importId);
    if (error) {
      state.busy = false;
      drawSubmit();
      flash(humanError(error), "error");
      return;
    }
    if (reason) {
      state.busy = false;
      if (reason === "import_disabled") {
        state.note = "Reading from screenshots is not switched on yet.";
        drawSubmit();
        flash("Reading from screenshots is not switched on. You can still "
              + "enter results by hand.", "warn", 8000);
        return;
      }
      drawSubmit();
      flash(reason === "not an active reporter"
        ? "Your reporter account is inactive. Ask an administrator."
        : "I could not read that one. You can still enter the results by "
          + "hand.", "error");
      return;
    }

    // An unreadable link is an expected state, not a failure. The link is
    // already saved as the source; what is needed is a picture, which can be
    // added to THIS import rather than starting again.
    if (payload?.error) {
      state.busy = false;
      state.linkReason = payload.link_reason || "";
      state.note = payload.message
        || "I could not read that one. You can still enter the results by hand.";
      drawSubmit();
      return;
    }

    state.extracted = payload?.extracted || null;
    state.linkReason = payload?.link_reason || "";

    // A FIXTURE LIST GOES DOWN ITS OWN PATH (0049). It asks a different
    // question — does this fixture exist yet? — and answering it with the
    // results matcher would come back "no fixture between these teams" on
    // every row, which is true and useless.
    if (state.extracted?.document_kind === "fixtures") {
      await readFixtures();
      return;
    }

    drawReading("Matching it to your fixtures…");
    try {
      const { data, error } = await supabase.rpc("resolve_and_save_import", {
        p_import_id: state.importId,
      });
      if (error) throw error;
      state.resolved = data;
    } catch (error) {
      state.busy = false;
      drawSubmit();
      flash(humanError(error), "error");
      return;
    }

    buildGroups();
    state.busy = false;
    state.step = "review";
    drawReview();
  }

  /** What every row currently holds, keyed by the match it is about.
   *
   *  Taken before a re-resolve and handed back to buildGroups, because naming
   *  a team the matcher did not know rebuilds every row from a fresh proposal
   *  — and rule 1 says fixing line eight may not cost what was typed on lines
   *  one to seven. Keyed on match_id rather than position: the whole point of
   *  re-resolving is that the row order changes. */
  function currentEdits() {
    return new Map(allRows().map((row) => [row.matchId, {
      home: row.home, away: row.away, status: row.status,
      confirmed: row.confirmed, applied: row.applied,
    }]));
  }

  /** Group the proposals by competition. NOT forced into one: a submission
   *  spanning two leagues is a real thing (a district page posting both), and
   *  assuming one would file half the results in the wrong competition. Each
   *  group publishes with its own submit_match_reports call, because that RPC
   *  takes one competition — which is also what keeps its authorization check
   *  meaningful.
   *
   *  `keep` is currentEdits()' answer, present only on a re-resolve. */
  function buildGroups(keep) {
    const items = (state.resolved?.items || []);
    const byComp = new Map();
    state.unmatched = [];
    // Index-aligned and dense: gridRowHtml stamps `data-i` and wireGridRows
    // reads it back as an array subscript, so the row at position n must BE
    // the row whose idx is n. Grouping by competition reorders the rows on
    // screen, which is exactly why the lookup cannot be the on-screen order.
    state.rowsByIdx = [];
    let i = 0;

    items.forEach((item) => {
      if (!item.match || item.confidence === "red") {
        state.unmatched.push(item);
        return;
      }
      const comp = item.match.competition_id;
      if (!byComp.has(comp)) byComp.set(comp, []);
      const row = importRow(item, i);
      // Read now, offered later: a scorer cannot be staged until the score it
      // belongs to is published, so these sit on the row until the reporter
      // has pressed Publish and the block appears.
      row.aiScorers = importScorerDrafts(item, state.extracted);
      state.rowsByIdx[i] = row;
      i += 1;
      const prior = keep?.get(row.matchId);
      if (prior) {
        // This row was on the screen before the re-resolve. Whatever state the
        // reporter left it in is restored — including a green row they
        // deliberately emptied, which re-applying the proposal would silently
        // fill back in.
        row.home = prior.home; row.away = prior.away;
        row.status = prior.status;
        row.confirmed = prior.confirmed;
        row.applied = prior.applied;
      } else if (item.confidence === "green") {
        // GREEN IS PRE-FILLED, YELLOW IS OFFERED. A yellow row that is never
        // tapped does not publish, and the greens around it still do.
        applyProposal(row);
      }
      byComp.get(comp).push(row);
    });

    state.groups = [...byComp].map(([competition_id, rows]) => ({
      competition_id, rows,
    }));
  }

  // ── Reviewing ──────────────────────────────────────────────────────────────

  // ── A fixture list (0049) ──────────────────────────────────────────────────
  // The other half of this screen. A results graphic asks "which fixture is
  // this?"; a fixture graphic asks "does this fixture exist yet?", and on a
  // top-flight MATCH DAY poster the answer is nearly always yes — the list is
  // entered and the poster is confirming a kick-off and a ground. Where it is
  // genuinely new is the district and youth leagues, half of which have no
  // fixture list at all.
  //
  // So the screen has four sections and only one of them publishes. That is
  // not a compromise between two features; it is what the data on the picture
  // actually means.
  //
  // IT PUBLISHES THROUGH #/add's ROWS, NOT BESIDE THEM. The lines below are
  // drawn by fixtureRowHtml and wired by wireFixturePickers — the same ones
  // the fixture form uses — and go out through the same create_fixtures call.
  // Corrections go through reschedule_match and set_match_venue, which are the
  // same RPCs the match screen uses. There is no path here that can put a
  // fixture on the site that a reporter could not have typed.

  function fixtureRowsBy(kind) {
    return (state.fixRows || [])
      .map((row, i) => ({ row, i }))
      .filter(({ row }) => fx.classify(row) === kind);
  }

  const fixCompetition = () => state.fixResolved?.competition_id || "";
  const fixIsCup = () => (state.fixComps || []).find(
    (c) => c.competition_id === fixCompetition())?.type === "cup";

  /** Rebuild the lines from the stored proposal, keeping whatever the reporter
   *  has already done to them. Keyed on the item index, because re-resolving
   *  after naming a team returns the same rows in the same order. */
  function buildFixtureRows(keep) {
    state.fixRows = (state.fixResolved?.items || []).map((item) => {
      const row = fx.fixtureRow(item);
      const prior = keep?.get(item.idx);
      if (prior) {
        row.date = prior.date; row.kickoff = prior.kickoff;
        row.venue = prior.venue;
        row.confirmed = prior.confirmed; row.updated = prior.updated;
        row.done = prior.done; row.error = prior.error;
        if (prior.home) { row.home = prior.home; row.homeText = prior.homeText; }
        if (prior.away) { row.away = prior.away; row.awayText = prior.awayText; }
      }
      return row;
    });
  }

  const fixtureEdits = () => new Map((state.fixRows || []).map((row) => [
    row.idx, { date: row.date, kickoff: row.kickoff, venue: row.venue,
               home: row.home, away: row.away, homeText: row.homeText,
               awayText: row.awayText, confirmed: row.confirmed,
               updated: row.updated, done: row.done, error: row.error }]));

  /** The teams of the chosen competition, for the pickers. Any season, like
   *  #/players' filter: a fixture is being added for the active one, but the
   *  list a reporter recognises is the club list. */
  async function loadFixtureTeams() {
    const comp = fixCompetition();
    if (!comp) { state.fixTeams = []; return; }
    try {
      state.fixTeams = await competitionTeams(comp);
    } catch {
      state.fixTeams = [];
    }
  }

  /** The same guess #/add offers, for the same reason — a graphic that names
   *  no matchday at all is the common case here ("most graphics do not print
   *  it"), which is exactly when a hint is worth the most. Pre-fills only
   *  over a blank the reporter has not already answered. */
  async function loadFixtureMatchdayHint() {
    state.fixMatchdayHint = fixIsCup() ? null
      : await suggestNextMatchday(fixCompetition(), state.fixResolved?.season_id);
    if (state.fixMatchdayHint && !state.fixMatchday) {
      state.fixMatchday = String(state.fixMatchdayHint);
    }
  }

  async function readFixtures() {
    drawReading("Matching it to your teams…");
    // The competition list and the ground suggestions, which the shared row
    // markup expects. Both are optional: losing the ground list costs the
    // autocomplete, not the screen (#/add's bargain, for #/add's reason).
    [state.fixComps, state.fixVenues] = await Promise.all([
      entryCompetitions().catch(() => []),
      venueNames().catch(() => []),
    ]);
    try {
      const { data, error } = await supabase.rpc(
        "resolve_and_save_import_fixtures", { p_import_id: state.importId });
      if (error) throw error;
      state.fixResolved = data;
    } catch (error) {
      state.busy = false;
      drawSubmit();
      flash(humanError(error), "error");
      return;
    }
    buildFixtureRows();
    await loadFixtureTeams();
    await loadFixtureMatchdayHint();
    state.busy = false;
    state.step = "fixtures";
    drawFixtures();
  }

  /** Re-run the matcher, optionally pinning a competition. Everything already
   *  typed survives it — the same bargain the results side makes. */
  async function reResolveFixtures(competitionId) {
    const keep = fixtureEdits();
    const previousComp = fixCompetition();
    drawReading("Matching it again…");
    try {
      const { data, error } = await supabase.rpc(
        "resolve_and_save_import_fixtures", {
          p_import_id: state.importId,
          p_competition_id: competitionId ?? fixCompetition() ?? null,
        });
      if (error) throw error;
      state.fixResolved = data;
    } catch (error) {
      buildFixtureRows(keep);
      drawFixtures();
      flash(humanError(error), "error");
      return;
    }
    buildFixtureRows(keep);
    // A matchday typed for the competition this screen had before means
    // nothing in the one it was just pinned to — #/add's same rule. Naming an
    // unrecognised team (0046) re-resolves without pinning anything, so that
    // path leaves it alone.
    if (fixCompetition() !== previousComp) {
      state.fixMatchday = "";
      state.fixMatchdayHint = null;
    }
    await loadFixtureTeams();
    await loadFixtureMatchdayHint();
    drawFixtures();
  }

  function drawFixtures() {
    const names = state.names || {};
    const comp = fixCompetition();
    const isCup = fixIsCup();

    const chip = (item) => {
      const c = CONFIDENCE[item.confidence] || CONFIDENCE.red;
      return `<span class="rp-conf ${c.cls}">${esc(c.label)}</span>`;
    };
    const asRead = (item) => `<p class="rp-imp-raw">Read as:
      <span>${esc(item.raw?.home || "?")} v ${esc(item.raw?.away || "?")}</span>${
        item.raw?.date ? ` <em>${esc(item.raw.date)}</em>` : ""}</p>`;
    const reasons = (item) => {
      const lines = (item.reasons || []).map((r) => REASON_TEXT[r]).filter(Boolean);
      return lines.length
        ? `<p class="rp-imp-why">${lines.map(esc).join(" ")}</p>` : "";
    };

    // ── The competition, which everything else depends on ────────────────────
    const compOptions = (state.fixComps || []).map((c) => `
      <option value="${esc(c.competition_id)}"${
        c.competition_id === comp ? " selected" : ""}>${esc(c.label)}</option>`).join("");
    const compBlock = `
      <label class="rp-label" for="fx-imp-comp">Competition</label>
      <select class="rp-select" id="fx-imp-comp" data-fix-comp>
        <option value="">Choose…</option>${compOptions}</select>
      <p class="rp-hint">${comp
        ? (state.fixResolved.competition_source === "hint"
            ? "Read from the heading on the graphic, from the leagues these "
              + "teams play in. Change it if it is wrong."
            : "Worked out from the teams themselves. Change it if it is wrong.")
        : "These teams play in more than one competition, or none I could "
          + "find. Choose the one this list is for."}</p>`;

    const toAdd = fixtureRowsBy("new");
    const differs = fixtureRowsBy("differs");
    const agrees = fixtureRowsBy("agrees");
    const blocked = fixtureRowsBy("blocked");
    const n = fx.collectFixtures((state.fixRows || []).filter((r) => !r.done)).sending.length;

    const addSection = toAdd.length ? `
      <section class="rp-imp-group">
        <h2 class="rp-field-head">To add (${toAdd.length})</h2>
        <ol class="rp-fixtures">${toAdd.map(({ row, i }) =>
          fixtureRowHtml(row, i, state.fixTeams, {
            canDrop: false, heading: "",
            extra: `<div class="rp-imp-head">${chip(row.item)}${asRead(row.item)}</div>
                    ${reasons(row.item)}${row.done
                      ? '<p class="rp-imp-why">Added.</p>' : ""}`,
          })).join("")}</ol>
      </section>` : "";

    const differsSection = differs.length ? `
      <section class="rp-imp-group">
        <h2 class="rp-field-head">Already listed, but different (${differs.length})</h2>
        <p class="rp-hint" style="margin-top:0">These fixtures exist. The
          graphic says something else about them — correcting one is a
          reschedule or a change of ground, recorded as one.</p>
        <ol class="rp-fixtures">${differs.map(({ row, i }) =>
          fixtureRowHtml(row, i, state.fixTeams, {
            canDrop: false, heading: "",
            extra: `<div class="rp-imp-head">${chip(row.item)}${asRead(row.item)}</div>
              <p class="rp-imp-why">${esc(fx.differenceLabel(row))}</p>
              ${row.updated
                ? '<p class="rp-imp-why">Corrected.</p>'
                : `<button class="rp-btn is-ghost rp-imp-use" type="button"
                     data-fx-update="${i}">${row.confirmed
                       ? "Correcting…" : "Correct this fixture"}</button>`}`,
          })).join("")}</ol>
      </section>` : "";

    const agreesSection = agrees.length ? `
      <section class="rp-imp-group">
        <h2 class="rp-field-head">Already in the list (${agrees.length})</h2>
        <p class="rp-hint" style="margin-top:0">The graphic agrees with what is
          stored. Nothing to do — and nothing wrong.</p>
        ${agrees.map(({ row }) => `
          <a class="ops-row" href="#/m/${esc(row.item.existing?.public_id || "")}">
            <span class="ops-row-teams">${esc(row.homeText)}
              <span class="ops-row-v">v</span> ${esc(row.awayText)}</span>
            <span class="ops-row-meta">${esc([formatDate(row.date),
              formatKickoff(row.kickoff), row.venue].filter(Boolean).join(" · "))}</span>
          </a>`).join("")}
      </section>` : "";

    const blockedSection = blocked.length ? `
      <section class="rp-imp-group">
        <h2 class="rp-field-head">Not matched (${blocked.length})</h2>
        <p class="rp-hint" style="margin-top:0">Nothing here will be added.
          Where a name is the problem, say which team it is and the whole list
          is matched again.</p>
        ${blocked.map(({ row }) => `
          <div class="rp-gr is-bad">
            <div class="rp-imp-head">${chip(row.item)}${asRead(row.item)}</div>
            ${reasons(row.item)}
            ${fixerHtml(row.item)}
          </div>`).join("")}
      </section>` : "";

    const source = state.url
      ? `<a href="${esc(state.url)}" rel="noopener noreferrer" target="_blank">
           ${esc(state.url.slice(0, 60))}</a>`
      : "this screenshot";

    h(`<a class="rp-btn is-quiet" href="#/" style="margin-top:0">&larr; My matches</a>
       <h1 class="rp-login-head">A fixture list</h1>
       <p class="rp-login-sub">Read from ${source}. Nothing below is on the site
         yet.</p>
       ${state.preview ? `<details class="rp-sec"><summary>
           <span class="rp-sec-name">What you sent</span></summary>
           <div class="rp-sec-body">
             <img class="rp-imp-preview" src="${esc(state.preview)}" alt=""></div>
         </details>` : ""}
       ${state.extracted?.notes
         ? `<p class="rp-hint is-warn">${esc(state.extracted.notes)}</p>` : ""}
       <form class="rp-form" data-fixtures autocomplete="off">
         ${compBlock}
         ${comp ? `
           ${isCup ? `
             <label class="rp-label" for="fx-imp-stage">Round</label>
             <select class="rp-select" id="fx-imp-stage" data-fx-stage>
               <option value="">Choose…</option>
               ${CUP_ROUNDS.map((r) => `<option value="${r.value}"${
                 r.value === state.fixStage ? " selected" : ""}>${esc(r.label)}</option>`).join("")}
             </select>
             <p class="rp-hint">The round every fixture below is in.</p>`
           : `
             <label class="rp-label" for="fx-imp-md">Matchday</label>
             <input class="rp-input" id="fx-imp-md" type="number" required
                    data-fx-md min="1" step="1" inputmode="numeric"
                    value="${esc(state.fixMatchday || "")}">
             <p class="rp-hint">Applies to every fixture added. ${
               state.fixMatchdayHint
                 ? "Suggested from what is already entered — check it before adding."
                 : "Most graphics do not print it — enter it yourself."}</p>`}
           ${addSection}${differsSection}${agreesSection}${blockedSection}
           <div class="rp-publish">
             <button class="rp-btn" type="button" data-fx-add ${n ? "" : "disabled"}>${
               n ? `Add ${n} fixture${n === 1 ? "" : "s"}` : "Nothing to add"}</button>
             <p class="rp-publish-note" data-fx-note>${
               n ? "These will appear on everyleague.co within a few minutes."
                 : agrees.length && !toAdd.length && !differs.length
                   ? "Every fixture on this list is already in the database."
                   : "Nothing on this list is new."}</p>
           </div>` : ""}
       </form>
       <datalist id="rp-venues">${
         (state.fixVenues || []).map((v) => `<option value="${esc(v)}"></option>`).join("")}</datalist>
       <a class="rp-btn is-quiet" href="#/import">Send something else</a>`);

    wireFixtures();
  }

  function wireFixtures() {
    const form = view.querySelector("[data-fixtures]");
    if (!form) return;
    form.addEventListener("submit", (e) => e.preventDefault());

    const rows = state.fixRows || [];
    const sync = () => syncFixtureRowsFromDom(form, rows);

    form.querySelector("[data-fix-comp]")?.addEventListener("change", (event) => {
      sync();
      reResolveFixtures(event.target.value || null);
    });

    if (!fixCompetition()) return;

    wireFixturePickers(form, {
      rows, teams: state.fixTeams,
      emptyNote: "only teams entered in this competition this season can be "
                 + "given a fixture",
      onSync: sync,
    });

    form.querySelector("[data-fx-md]")?.addEventListener("change", (event) => {
      state.fixMatchday = event.target.value;
    });
    form.querySelector("[data-fx-stage]")?.addEventListener("change", (event) => {
      state.fixStage = event.target.value;
    });

    form.addEventListener("click", (event) => {
      const fixOpen = event.target.closest("[data-fix-open]");
      if (fixOpen) {
        sync();
        const key = fixOpen.dataset.fixOpen;
        const raw = fixOpen.dataset.fixRaw || "";
        state.fix = state.fix?.key === key
          ? null
          : { key, raw, term: raw, results: [], note: "", busy: false };
        drawFixtures();
        if (state.fix) {
          view.querySelector("[data-fix-term]")?.focus();
          runFixSearch();
        }
        return;
      }
      const pick = event.target.closest("[data-fix-pick]");
      if (pick) { applyFix(pick.dataset.fixPick, pick); return; }

      const update = event.target.closest("[data-fx-update]");
      if (update) {
        sync();
        const row = rows[Number(update.dataset.fxUpdate)];
        if (row) { row.confirmed = true; runFixtureUpdates(update); }
      }
    });

    form.addEventListener("input", (event) => {
      const box = event.target.closest("[data-fix-term]");
      if (!box || !state.fix) return;
      state.fix.term = box.value;
      clearTimeout(fixTimer);
      fixTimer = setTimeout(runFixSearch, 250);
    });

    form.querySelector("[data-fx-add]")?.addEventListener("click", () => addFixtures());
  }

  /** The corrections, one match at a time.
   *
   *  Sequential and only for rows the reporter tapped — which will usually be
   *  none, or one. reschedule_match and set_match_venue are per-match RPCs and
   *  building a batch pair for a button pressed twice a week would be
   *  machinery for a problem that has not happened; if a matchday of eight
   *  confirmations ever proves slow, 0041's refactor is the shape to copy. */
  async function runFixtureUpdates(button) {
    if (state.busy) return;                        // rule 2
    state.busy = true;
    button.disabled = true;
    button.textContent = "Correcting…";

    let done = 0;
    let failed = 0;
    for (const update of fx.collectUpdates(state.fixRows || [])) {
      let error = null;
      if (update.reschedule) {
        ({ error } = await supabase.rpc("reschedule_match", {
          p_match_id: update.matchId,
          p_date: update.reschedule.date,
          p_kickoff: update.reschedule.kickoff,
        }));
      }
      if (!error && update.venue !== null) {
        ({ error } = await supabase.rpc("set_match_venue", {
          p_match_id: update.matchId, p_venue_name: update.venue,
        }));
      }
      if (error) {
        failed += 1;
        update.row.confirmed = false;
        update.row.error = humanError(error);
      } else {
        done += 1;
        update.row.updated = true;
        update.row.error = "";
      }
    }

    state.busy = false;
    if (done) { invalidateHome(); requestRebuild(); }
    drawFixtures();
    flash(failed
      ? `${done} corrected; ${failed} could not be.`
      : `${done} fixture${done === 1 ? "" : "s"} corrected. The site updates in `
        + "a few minutes.",
      failed ? "warn" : "ok");
  }

  async function addFixtures() {
    if (state.busy) return;                        // rule 2
    clearFlash();
    // Same rule as #/add, said before the network is involved: a league
    // fixture with no matchday is how one ends up filed under "Matchday 0".
    if (!fixIsCup() && !state.fixMatchday) {
      flash("Enter the matchday these fixtures are in.", "warn");
      return;
    }
    const form = view.querySelector("[data-fixtures]");
    syncFixtureRowsFromDom(form, state.fixRows || []);

    const shared = state.fixStage
      ? { stage: state.fixStage }
      : { matchday: state.fixMatchday || "" };
    const { sending, fixtures } = fx.collectFixtures(
      (state.fixRows || []).filter((r) => !r.done), shared);

    if (!sending.length) {
      drawFixtures();
      flash("Nothing on this list is new.", "warn");
      return;
    }

    state.busy = true;
    drawFixtures();

    const { data, error } = await supabase.rpc("create_fixtures", {
      p_competition_id: fixCompetition(),
      p_season_id: state.fixResolved?.season_id || null,
      p_source_ref: sourceRef(),
      p_fixtures: fixtures,
    });

    state.busy = false;

    if (error) {
      // Rule 1: nothing proposed or typed is lost — the screen comes back
      // exactly as it stands and the button can be pressed again.
      drawFixtures();
      flash(humanError(error), "error");
      return;
    }

    const { added, failed } = fx.applyFixtureResult(sending, data, humanError);
    if (added) {
      invalidateHome();
      requestRebuild();
      // Closed only once something came of it, as the results path does.
      supabase.rpc("set_import_outcome", {
        p_import_id: state.importId, p_status: "published",
      }).then(({ error: err }) => {
        if (err) console.warn("[everyleague] import not closed:", err);
      });
    }

    drawFixtures();
    const { message, kind } = fx.summarizeFixtures(added, 0, failed);
    flash(added && !failed ? `${message} The site updates in a few minutes.`
                           : message, kind, failed ? 9000 : 5000);
  }

  function allRows() {
    return state.groups.flatMap((g) => g.rows);
  }

  // ── Naming a team the matcher did not know (0046) ──────────────────────────
  // A red row said "that team is not in a competition you report" and that was
  // the end of it. The reporter could see the answer — the database has Moyale
  // Barracks and the graphic says MOYALE FC — and had nowhere to put it, so the
  // same graphic failed the same way the following week.
  //
  // Now they pick the team, add_team_alias records the name against it, and the
  // import is matched AGAIN by the same RPC that matched it the first time. It
  // is re-resolved rather than patched here: the matcher is the only thing
  // allowed to decide which fixture a row is, and deciding it in the client
  // would be exactly the second path this screen exists not to have.

  let fixTimer = null;
  let fixLatest = 0;

  /** The names on this row that resolved to nothing at all. A row can be red
   *  because the pairing has no fixture — both names fine — and there is
   *  nothing to teach the database about that one. */
  function unresolvedSides(item) {
    const raw = item.raw || {};
    const out = [];
    if (!(item.home_candidates || []).length && (raw.home || "").trim()) {
      out.push(["home", raw.home.trim()]);
    }
    if (!(item.away_candidates || []).length && (raw.away || "").trim()) {
      out.push(["away", raw.away.trim()]);
    }
    return out;
  }

  const fixHint = (raw) => `Pick the team this is. “${raw}” is remembered as a `
    + "name for it, so the next graphic resolves on its own.";

  const fixListHtml = () => (state.fix?.results || []).map((t) => `
    <li role="option"><button type="button" class="rp-suggest-btn"
      data-fix-pick="${esc(t.team_id)}">
      <span>${esc(t.display_name)}</span>${
        t.competitions || t.club_name
          ? `<em>${esc(t.competitions || t.club_name)}</em>` : ""}</button></li>`)
    .join("");

  function fixerHtml(item) {
    return unresolvedSides(item).map(([side, raw]) => {
      const key = `${item.idx}:${side}`;
      const open = state.fix?.key === key;
      return `
        <div class="rp-imp-fix" data-fix="${esc(key)}">
          <button class="rp-btn is-ghost rp-imp-use" type="button"
                  data-fix-open="${esc(key)}" data-fix-raw="${esc(raw)}">${
            open ? "Cancel" : `Which team is “${esc(raw)}”?`}</button>
          ${open ? `
            <div class="rp-pick">
              <input class="rp-input" type="text" data-fix-term
                     value="${esc(state.fix.term)}" placeholder="Search your teams"
                     autocapitalize="words" autocorrect="off" spellcheck="false">
              <ul class="rp-suggest" data-fix-list${
                state.fix.results.length ? "" : " hidden"}>${fixListHtml()}</ul>
            </div>
            <p class="rp-hint" data-fix-note>${
              esc(state.fix.note || fixHint(raw))}</p>` : ""}
        </div>`;
    }).join("");
  }

  /** The list and the note, in place. NEVER a redraw: the reporter is typing
   *  into the box above it, and redrawing would throw that box away mid-word —
   *  the team-sheet lesson, and the same rule the grid rows follow. */
  function patchFix() {
    const list = view.querySelector("[data-fix-list]");
    const note = view.querySelector("[data-fix-note]");
    if (list) {
      list.innerHTML = fixListHtml();
      list.hidden = !(state.fix?.results || []).length;
    }
    if (note) note.textContent = state.fix?.note || fixHint(state.fix?.raw || "");
  }

  async function runFixSearch() {
    const f = state.fix;
    if (!f) return;
    const mine = ++fixLatest;
    let rows;
    try {
      rows = await searchReportTeams(
        f.term,
        (state.step === "fixtures" ? state.fixResolved : state.resolved)
          ?.season_id || null);
    } catch (error) {
      // Rule 3: a failed lookup is not a failed screen. The row is still red,
      // the results below it still publish, and the reporter can still enter
      // this match by hand from the matchday grid.
      if (mine !== fixLatest || state.fix !== f) return;
      f.results = [];
      f.note = "Could not search your teams just now. Try again in a moment.";
      patchFix();
      return;
    }
    if (mine !== fixLatest || state.fix !== f) return;
    f.results = rows;
    f.note = rows.length ? "" : "No team of yours answers to that. Try the "
                                + "club's name instead of the sponsor's.";
    patchFix();
  }

  async function applyFix(teamId, button) {
    const f = state.fix;
    if (!f || f.busy) return;                    // rule 2
    f.busy = true;
    button.disabled = true;
    const { error } = await supabase.rpc("add_team_alias", {
      p_team_id: teamId, p_alias_text: f.raw,
    });
    if (error) {
      // add_team_alias refuses a name another team already answers to, and
      // says which — that sentence is the whole value of the refusal, so it
      // goes on the row rather than into a flash that scrolls away.
      f.busy = false;
      button.disabled = false;
      f.note = humanError(error);
      patchFix();
      return;
    }
    const raw = f.raw;
    state.fix = null;
    flash(`“${raw}” is now a name for that team.`, "ok");
    // BOTH SCREENS RE-RESOLVE THROUGH THEIR OWN MATCHER. The namer is shared
    // because the problem is — a graphic printing MOYALE FC is the same
    // problem whether it carries scores or kick-offs — but what to do with the
    // repaired name is not: one asks which fixture this is, the other whether
    // the fixture exists.
    await (state.step === "fixtures" ? reResolveFixtures() : reResolve());
  }

  async function reResolve() {
    const keep = currentEdits();
    drawReading("Matching it again…");
    try {
      const { data, error } = await supabase.rpc("resolve_and_save_import", {
        p_import_id: state.importId,
      });
      if (error) throw error;
      state.resolved = data;
    } catch (error) {
      // The old proposal is still in state, so rebuilding from it puts the
      // screen back exactly as it was, with everything typed still on it.
      buildGroups(keep);
      drawReview();
      flash(humanError(error), "error");
      return;
    }
    buildGroups(keep);
    drawReview();
  }

  function drawReview() {
    const rows = allRows();
    const { sending } = grid.collectReports(rows);
    const n = sending.length;
    // Staged only after their results published, and counted separately
    // because they are a separate submission to a separate RPC.
    const scorerCount = grid.collectGoals(rows).goals.length;
    const names = state.names || {};

    const chip = (item) => {
      const c = CONFIDENCE[item.confidence] || CONFIDENCE.red;
      return `<span class="rp-conf ${c.cls}">${esc(c.label)}</span>`;
    };

    const reasons = (item) => {
      const lines = (item.reasons || []).map((r) => REASON_TEXT[r])
        .filter(Boolean);
      return lines.length
        ? `<p class="rp-imp-why">${lines.map(esc).join(" ")}</p>` : "";
    };

    // What the model read, kept beside the row it produced. It is what a
    // reporter checks against the picture when something looks wrong, and it
    // is the reason a bad reading is diagnosable at all.
    const asRead = (item) => {
      const raw = item.raw || {};
      const score = raw.home_score === null || raw.home_score === undefined
        ? "" : ` ${raw.home_score}–${raw.away_score}`;
      return `<p class="rp-imp-raw">Read as:
        <span>${esc(raw.home || "?")}${esc(score)} ${esc(raw.away || "?")}</span></p>`;
    };

    // A MATCH REPORT CARRIES MORE THAN THIS SCREEN EDITS. The score publishes
    // here like any other row; the team sheets, cards and officials go to the
    // match's own screen, which already has an editor for each, staged and
    // unsaved (match_report.js). There is one sheet editor, not two.
    const reportLink = (row) => {
      const source = (state.extracted?.results || [])[Number(row.item.idx) - 1];
      if (!mr.hasReport(source) || !row.publicId) return "";
      return `<a class="rp-btn is-ghost rp-imp-use"
          href="#/m/${esc(row.publicId)}?import=${esc(state.importId)}">
          Team sheets, cards and officials &rarr;</a>
        <p class="rp-hint">They open on the match's own screen, filled in from
          this report and not yet saved.${row.saved.home === null
            ? " Publish the score first if you want its scorers saved too." : ""}</p>`;
    };

    // A MATCH REPORT THE MATCHER COULD NOT PLACE IS USUALLY ONE OF TWO. Two
    // clubs meet twice a season and a report's post date is not a match date
    // the importer trusts, so "several fixtures" is its commonest red — and a
    // reporter knows at a glance which of two dates it was. Each candidate is a
    // link straight to that match with the report; the tap is the choice
    // (reportFor accepts only a fixture the resolver listed). The score is not
    // published from here: on the match screen it is the stepper, pre-set.
    const reportPicker = (item) => {
      const source = (state.extracted?.results || [])[Number(item.idx) - 1];
      const fixtures = (item.fixtures || []).filter((f) => f.public_id);
      if (!mr.hasReport(source) || !fixtures.length) return "";
      return `<p class="rp-imp-why">Which match is this report about?</p>
        ${fixtures.map((f) => {
          const score = f.home_goals == null ? "v" : `${f.home_goals}–${f.away_goals}`;
          return `<a class="rp-btn is-ghost rp-imp-use"
              href="#/m/${esc(f.public_id)}?import=${esc(state.importId)}">
              ${esc(formatDate(f.date) || "No date")} · ${esc(f.home_name)}
              ${esc(score)} ${esc(f.away_name)} &rarr;</a>`;
        }).join("")}`;
    };

    const extra = (row) => {
      const item = row.item;
      const offer = !row.applied && row.proposal
        ? `<button class="rp-btn is-ghost rp-imp-use" type="button"
             data-use="${row.idx}">Use ${esc(proposalLabel(row.proposal))}</button>`
        : "";
      return `<div class="rp-imp-head">${chip(item)}${asRead(item)}</div>
              ${reasons(item)}${offer}${reportLink(row)}`;
    };

    const groupHtml = (group) => `
      <section class="rp-imp-group">
        <h2 class="rp-field-head">${esc(names[group.competition_id]
                                        || group.competition_id)}</h2>
        <ol class="rp-grid-list">${
          group.rows.map((row) => gridRowHtml(row, row.idx,
            { extra: extra(row), scorers: true }))
            .join("")}</ol>
      </section>`;

    const unmatchedHtml = state.unmatched.length ? `
      <section class="rp-imp-group">
        <h2 class="rp-field-head">Not matched (${state.unmatched.length})</h2>
        <p class="rp-hint" style="margin-top:0">These could not be tied to a
          fixture you report, and nothing here will be published. Where a name
          is the problem, say which team it is and the whole page is matched
          again; where it could be one of several matches, pick it; otherwise
          add the match from the matchday screen.</p>
        ${state.unmatched.map((item) => `
          <div class="rp-gr is-bad">
            <div class="rp-imp-head">${chip(item)}${asRead(item)}</div>
            ${reasons(item)}
            ${(item.home_candidates || []).length > 1 ? `
              <p class="rp-imp-why">Could be:
                ${item.home_candidates.slice(0, 4)
                   .map((c) => esc(c.name)).join(", ")}</p>` : ""}
            ${reportPicker(item)}
            ${fixerHtml(item)}
          </div>`).join("")}
      </section>` : "";

    const source = state.url
      ? `<a href="${esc(state.url)}" rel="noopener noreferrer" target="_blank">
           ${esc(state.url.slice(0, 60))}</a>`
      : "this screenshot";

    h(`<a class="rp-btn is-quiet" href="#/" style="margin-top:0">&larr; My matches</a>
       <h1 class="rp-login-head">Check before publishing</h1>
       <p class="rp-login-sub">Read from ${source}. Nothing below is on the site
         yet.</p>
       ${state.preview ? `<details class="rp-sec"><summary>
           <span class="rp-sec-name">What you sent</span></summary>
           <div class="rp-sec-body">
             <img class="rp-imp-preview" src="${esc(state.preview)}" alt=""></div>
         </details>` : ""}
       ${state.extracted?.notes
         ? `<p class="rp-hint is-warn">${esc(state.extracted.notes)}</p>` : ""}
       <form class="rp-form" data-grid autocomplete="off">
         ${state.groups.map(groupHtml).join("")}
         ${unmatchedHtml}
         <div class="rp-publish">
           ${scorerCount ? `
           <button class="rp-btn" type="button" data-save-scorers>Save ${
             scorerCount} scorer${scorerCount === 1 ? "" : "s"}</button>` : ""}
           <button class="rp-btn" type="button" data-publish ${n ? "" : "disabled"}>${
             n ? `Approve and publish ${n} result${n === 1 ? "" : "s"}`
               : "Nothing to publish yet"}</button>
           <p class="rp-publish-note" data-note></p>
         </div>
       </form>
       <a class="rp-btn is-quiet" href="#/import">Send something else</a>`);

    wireReview();
  }

  function wireReview() {
    const form = view.querySelector("[data-grid]");
    if (!form) return;
    const button = form.querySelector("[data-publish]");
    const note = form.querySelector("[data-note]");
    form.addEventListener("submit", (e) => e.preventDefault());

    const rows = allRows();
    const byIdx = state.rowsByIdx;

    function refresh() {
      const { sending, conflicts } = grid.collectReports(rows);
      const n = sending.length;
      const waiting = rows.filter((r) => !r.applied && r.proposal
                                         && !grid.isChanged(r)).length;
      const asking = gridOfficialsAsking(state, sending);
      button.disabled = state.busy || !n;
      button.textContent = state.busy
        ? `Publishing ${n}…`
        : asking ? asking.button
        : n ? `Approve and publish ${n} result${n === 1 ? "" : "s"}`
            : "Nothing to publish yet";
      note.textContent = asking && !state.busy ? asking.note
        : conflicts.length
        ? `${conflicts.length} already ${conflicts.length === 1 ? "has" : "have"}`
          + " a result — confirm above to include."
        : waiting
          ? `${waiting} still to check.`
          : n ? "These will appear on everyleague.co within a few minutes."
              : "Tap a suggestion above, or type a score.";
    }

    // The score boxes and status selects, wired exactly as on #/results —
    // an imported row is editable in every way a typed one is.
    wireGridRows(form, byIdx, {
      onPatch: (i, row) => { refresh(); patchGridRow(i, row); },
      onRedraw: () => { syncGridFromDom(form, byIdx); drawReview(); },
    });

    // The same controls #/results has, on the same rows, from the same
    // function. The block only exists on a row that has already published, so
    // before Publish is tapped this wires nothing at all.
    wireGridScorers(form, byIdx, {
      onRedraw: () => { syncGridFromDom(form, byIdx); drawReview(); },
      playerHost: form,
    });

    form.querySelector("[data-save-scorers]")?.addEventListener("click", async (event) => {
      if (state.busy) return;                    // rule 2
      clearFlash();
      state.busy = true;
      event.currentTarget.disabled = true;

      let saved = 0;
      let failed = 0;
      // One call per competition, sequentially, for the reason the publish
      // loop above gives: three requests at once on this connection is how all
      // three time out. submit_match_goals takes one competition anyway, which
      // is what keeps its authorization check meaningful.
      for (const group of state.groups) {
        const { sending, goals } = grid.collectGoals(group.rows);
        if (!goals.length) continue;
        const { data, error } = await supabase.rpc("submit_match_goals", {
          p_competition_id: group.competition_id,
          p_season_id: state.resolved?.season_id || null,
          p_goals: goals,
        });
        if (error) {
          failed += sending.length;
          flash(humanError(error), "error");
          continue;
        }
        const outcome = grid.applyGoalsResult(sending, data, humanError);
        saved += outcome.saved;
        failed += outcome.failed;
      }

      state.busy = false;
      if (saved) requestRebuild();

      drawReview();
      const held = grid.sidelessScorers(rows);
      const { message, kind } = grid.summarizeGoals(saved, failed);
      flash(held
        ? `${message} ${held} still ${held === 1 ? "needs" : "need"} a side.`
        : saved && !failed
          ? `${message} The site updates in a few minutes.`
          : message, kind, failed || held ? 9000 : 5000);
    });

    form.addEventListener("click", (event) => {
      const use = event.target.closest("[data-use]");
      if (use) {
        syncGridFromDom(form, byIdx);
        const row = byIdx[Number(use.dataset.use)];
        if (row) applyProposal(row);
        drawReview();
        return;
      }

      // Opening or closing a team-namer redraws — it is a button, not a text
      // box, so the redraw-on-blur rule permits it, and the block has to grow.
      const open = event.target.closest("[data-fix-open]");
      if (open) {
        syncGridFromDom(form, byIdx);
        const key = open.dataset.fixOpen;
        const raw = open.dataset.fixRaw || "";
        state.fix = state.fix?.key === key
          ? null
          // Seeded with the name as printed: "Moyale" finds Moyale Barracks
          // through the club, which is the answer often enough to be worth
          // showing before a letter is typed.
          : { key, raw, term: raw, results: [], note: "", busy: false };
        drawReview();
        if (state.fix) {
          view.querySelector("[data-fix-term]")?.focus();
          runFixSearch();
        }
        return;
      }

      const pick = event.target.closest("[data-fix-pick]");
      if (pick) applyFix(pick.dataset.fixPick, pick);
    });

    form.addEventListener("input", (event) => {
      const box = event.target.closest("[data-fix-term]");
      if (!box || !state.fix) return;
      state.fix.term = box.value;
      clearTimeout(fixTimer);
      // The same 250ms the player picker waits: long enough that a two-finger
      // typist does not fire a query per letter, short enough to keep up.
      fixTimer = setTimeout(runFixSearch, 250);
    });

    button?.addEventListener("click", async () => {
      if (state.busy) return;                    // rule 2
      clearFlash();
      syncGridFromDom(form, byIdx);

      // The officials question (0061), over every group at once — one
      // question for one button, however many competitions the picture held.
      const allSending = state.groups.flatMap((g) => grid.collectReports(g.rows).sending);
      if (allSending.some((r) => r.status === "played" && r.officials === undefined
                                 && !r.officialsLooked)) {
        state.busy = true;
        refresh();
        await fillGridOfficials(allSending);
        state.busy = false;
      }
      if (gridOfficialsGate(state, allSending)) {
        refresh();
        return;
      }

      const source = sourceRef();
      let saved = 0;
      let failed = 0;
      state.busy = true;
      refresh();

      // One call per competition. Sequential rather than parallel: on the
      // connection this app is written for, three requests at once is how all
      // three time out.
      for (const group of state.groups) {
        const { sending, reports } = grid.collectReports(group.rows);
        if (!sending.length) continue;
        const { data, error } = await supabase.rpc("submit_match_reports", {
          p_competition_id: group.competition_id,
          p_season_id: state.resolved?.season_id || null,
          p_source_ref: source,
          p_reports: reports,
          // WHICH IMPORT THIS CAME FROM (0047). It is what makes the change
          // log say 'import' rather than 'grid', and it is checked server-side
          // — an import that does not exist, or belongs to somebody else, is
          // refused rather than recorded. Without it a result a model read off
          // a blurry photo is indistinguishable afterwards from one typed by
          // hand, which is exactly the question an operator asks about a
          // scoreline that turned out to be wrong.
          p_import_id: state.importId || null,
        });
        if (error) {
          // Rule 1: nothing typed or proposed is lost — the rows are untouched
          // and the button can simply be pressed again.
          failed += sending.length;
          flash(humanError(error), "error");
          continue;
        }
        const outcome = grid.applyBatchResult(sending, data, humanError);
        saved += outcome.saved;
        failed += outcome.failed;

        // THE SCORERS THE MODEL READ, STAGED THE MOMENT THEY HAVE A RESULT TO
        // BELONG TO. They were extracted with these scores off the same
        // picture; publishing the score is the only thing that was ever
        // stopping them, so staging them here is the "green is pre-filled"
        // rule arriving one step late rather than a new decision. Nothing
        // leaves the phone until Save scorers is tapped, and an own goal
        // arrives without a side and asks for one.
        group.rows.forEach((row) => {
          if (!row.published || row.scorersOffered) return;
          row.scorersOffered = true;
          grid.offerScorers(row, row.aiScorers);
        });
      }

      state.busy = false;
      recordOfficialsSkip(state, allSending, "import");

      if (saved) {
        invalidateHome();
        requestRebuild();
        // The import is closed only once something actually came of it. A
        // failed publish leaves it open, which is what makes the retry sane.
        supabase.rpc("set_import_outcome", {
          p_import_id: state.importId, p_status: "published",
        }).then(({ error }) => {
          if (error) console.warn("[everyleague] import not closed:", error);
        });
      }

      drawReview();
      const { message, kind } = grid.summarize(saved, failed);
      flash(saved && !failed
        ? `${message} The site updates in a few minutes.`
        : message, kind, failed ? 9000 : 5000);
    });

    refresh();
  }

  // ── Go ─────────────────────────────────────────────────────────────────────
  competitionNames().then((names) => {
    state.names = names;
    if (state.step === "review") drawReview();
  }).catch(() => { state.names = {}; });

  drawSubmit();
}

// ── Creating a league ────────────────────────────────────────────────────────
// Admin only. One screen, because a competition with no teams cannot hold a
// fixture and is not a useful thing to have made — so the teams are part of
// creating it, not a second step.

const AGE_GROUPS = [
  "senior", "u20", "u19", "u17", "u16", "u15", "u14", "u13", "u12", "u11", "u10",
];

// A cluster's name is a heading and a filter chip on the site, never an id,
// so anything typed here is fine — but two blocks called the same thing would
// silently become one table, which is the one mistake worth refusing.
const CLUSTER_NAMES = ["Cluster A", "Cluster B", "Cluster C", "Cluster D",
                       "Cluster E", "Cluster F", "Cluster G", "Cluster H"];

async function renderNewLeague() {
  if (!context.isAdmin) {
    h(`<a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
       <p class="rp-empty">Only an administrator can create a competition.</p>`);
    return;
  }

  const season = await activeSeason();
  if (!season) {
    h(`<a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
       <p class="rp-empty">No season is marked active. An administrator needs
         to set one before a competition can be created.</p>`);
    return;
  }

  // Everything typed lives here, because this form is now redrawn — adding a
  // cluster, or switching between one table and several, rebuilds it — and
  // rule 1 says a redraw must never cost the reporter a name they typed.
  // Only structural taps redraw: a select changing, a button. A text box is
  // never redrawn out from under a thumb (see the team-sheet notes in
  // CLAUDE.md for what that costs on a phone).
  const state = {
    name: "", code: "", type: "league", gender: "m", age: "senior",
    tier: "", region: "", level: "",
    shape: "single",
    teams: "",
    clusters: [{ name: CLUSTER_NAMES[0], teams: "" },
               { name: CLUSTER_NAMES[1], teams: "" }],
    busy: false,
  };

  const lines = (text) => (text || "").split("\n")
    .map((line) => line.trim()).filter(Boolean);

  /** Read the form back into state before anything that redraws it.
   *
   *  A box that is NOT on screen keeps what it had. Only one of the two team
   *  lists is drawn at a time, so reading a missing box as "" would mean
   *  switching Shape to look at the other one threw away everything typed
   *  into this one — which is rule 1, on the screen where the typing is a
   *  division's worth of names. */
  function syncFromDom() {
    const form = view.querySelector("[data-league]");
    if (!form) return;
    const read = (key, name) => {
      const el = form.querySelector(`[name="${name}"]`);
      if (el) state[key] = el.value;
    };
    ["name", "code", "type", "gender", "age", "tier", "region", "level",
     "shape", "teams"].forEach((key) => read(key, key));
    form.querySelectorAll("[data-cluster-name]").forEach((el) => {
      const cluster = state.clusters[Number(el.dataset.clusterName)];
      if (cluster) cluster.name = el.value;
    });
    form.querySelectorAll("[data-cluster-teams]").forEach((el) => {
      const cluster = state.clusters[Number(el.dataset.clusterTeams)];
      if (cluster) cluster.teams = el.value;
    });
  }

  /** The teams as the RPC wants them: one flat list, and the cluster each
   *  line belongs to running alongside it. A single-table league sends no
   *  second list at all, which is what create_league defaults to. */
  function payload() {
    if (state.shape !== "clusters") {
      return { teams: lines(state.teams), groups: null };
    }
    const teams = [];
    const groups = [];
    state.clusters.forEach((cluster) => {
      lines(cluster.teams).forEach((name) => {
        teams.push(name);
        groups.push(cluster.name.trim());
      });
    });
    return { teams, groups };
  }

  function draw() {
    const clustered = state.shape === "clusters";
    const clusterBlocks = state.clusters.map((cluster, i) => `
      <div class="rp-cluster">
        <div class="rp-fx-head">
          <span class="rp-fx-no">Cluster ${i + 1}</span>
          ${state.clusters.length > 1
            ? `<button class="rp-fx-drop" type="button" data-drop-cluster="${i}">Remove</button>`
            : ""}
        </div>
        <input class="rp-input" type="text" data-cluster-name="${i}"
               value="${esc(cluster.name)}" maxlength="40"
               placeholder="Cluster name" autocapitalize="words"
               aria-label="Name of cluster ${i + 1}">
        <textarea class="rp-input rp-textarea" rows="8" data-cluster-teams="${i}"
                  placeholder="One team per line"
                  aria-label="Teams in cluster ${i + 1}">${esc(cluster.teams)}</textarea>
      </div>`).join("");

    h(`
      <a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
      <h1 class="rp-login-head">New league</h1>
      <p class="rp-login-sub">Creates the competition, its teams and their
        entries for ${esc(season.label)} — ready for fixtures straight away.</p>

      <form class="rp-form" data-league>
        <label class="rp-label" for="lg-name">Name</label>
        <input class="rp-input" id="lg-name" name="name" required
               value="${esc(state.name)}"
               placeholder="SRFA Division 3" autocapitalize="words">

        <label class="rp-label" for="lg-code">Short code</label>
        <input class="rp-input" id="lg-code" name="code" required maxlength="12"
               value="${esc(state.code)}"
               placeholder="SRFA3" autocapitalize="characters" autocorrect="off"
               spellcheck="false">
        <p class="rp-hint">Letters and numbers, used in the competition's
          permanent id. It cannot be changed later.</p>

        <label class="rp-label" for="lg-type">Type</label>
        <select class="rp-select" id="lg-type" name="type">
          <option value="league"${state.type === "league" ? " selected" : ""}>League</option>
          <option value="cup"${state.type === "cup" ? " selected" : ""}>Cup</option>
        </select>

        <label class="rp-label" for="lg-gender">Gender</label>
        <select class="rp-select" id="lg-gender" name="gender">
          <option value="m"${state.gender === "m" ? " selected" : ""}>Men</option>
          <option value="w"${state.gender === "w" ? " selected" : ""}>Women</option>
        </select>

        <label class="rp-label" for="lg-age">Age group</label>
        <select class="rp-select" id="lg-age" name="age">
          ${AGE_GROUPS.map((a) => `<option value="${a}"${
            a === state.age ? " selected" : ""}>${
            a === "senior" ? "Senior" : a.toUpperCase()}</option>`).join("")}
        </select>

        <label class="rp-label" for="lg-tier">Tier</label>
        <input class="rp-input" id="lg-tier" name="tier" type="number" min="1"
               max="10" step="1" inputmode="numeric" value="${esc(state.tier)}"
               placeholder="3">
        <p class="rp-hint">Optional. 1 is the top division.</p>

        <label class="rp-label" for="lg-region">Region</label>
        <input class="rp-input" id="lg-region" name="region"
               value="${esc(state.region)}" placeholder="SRFA">
        <p class="rp-hint">Optional.</p>

        <label class="rp-label" for="lg-level">Level</label>
        <select class="rp-select" id="lg-level" name="level">
          <option value=""${state.level === "" ? " selected" : ""}>Not set</option>
          <option value="national"${state.level === "national" ? " selected" : ""}>National</option>
          <option value="regional"${state.level === "regional" ? " selected" : ""}>Regional</option>
          <option value="district"${state.level === "district" ? " selected" : ""}>District</option>
        </select>
        <p class="rp-hint">Optional, and not the same thing as tier — tier is a
          rung inside one pyramid, so a district U16 league and the Super League
          are both tier 1. This is what groups competitions on the Compare tab
          in Operations, and it can be set there later.</p>

        <label class="rp-label" for="lg-shape">Shape</label>
        <select class="rp-select" id="lg-shape" name="shape">
          <option value="single"${!clustered ? " selected" : ""}>One table</option>
          <option value="clusters"${clustered ? " selected" : ""}>Clusters</option>
        </select>
        <p class="rp-hint">Clusters are for a league played as several tables
          at once — the NRFA Division Two League is four clusters of eight, and
          each one has its own table on the site. They share one fixture list,
          one set of scorers and one page.</p>

        ${clustered ? `
          <h2 class="rp-field-head">The clusters</h2>
          <p class="rp-hint" style="margin-top:0">One team per line, as in the
            single list. A club already in the database is reused; anything new
            gets a club and a team created for it.</p>
          ${clusterBlocks}
          <button class="rp-btn is-ghost" type="button" data-add-cluster>＋ Add another cluster</button>
        ` : `
          <label class="rp-label" for="lg-teams">Teams</label>
          <textarea class="rp-input rp-textarea" id="lg-teams" name="teams" rows="10"
                    required placeholder="One team per line, e.g.&#10;Chilomoni United&#10;Bangwe All Stars&#10;Ndirande Sparrows">${esc(state.teams)}</textarea>
          <p class="rp-hint">One per line. A club already in the database is
            reused; anything new gets a club and a team created for it.</p>
        `}

        <button class="rp-btn" type="submit" data-submit>Create league</button>
      </form>
    `);
    wire();
  }

  function wire() {
    const form = view.querySelector("[data-league]");
    const button = form.querySelector("[data-submit]");

    // A <select> is safe to redraw on: its change lands when the picker
    // closes, so the next tap is on a node this redraw drew.
    form.querySelector('[name="shape"]').addEventListener("change", () => {
      syncFromDom();
      draw();
    });

    form.querySelector("[data-add-cluster]")?.addEventListener("click", () => {
      syncFromDom();
      state.clusters.push({
        name: CLUSTER_NAMES[state.clusters.length] || "", teams: "",
      });
      draw();
      view.querySelector(
        `[data-cluster-name="${state.clusters.length - 1}"]`)?.focus();
    });

    form.querySelectorAll("[data-drop-cluster]").forEach((el) => {
      el.addEventListener("click", () => {
        syncFromDom();
        state.clusters.splice(Number(el.dataset.dropCluster), 1);
        draw();
      });
    });

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (state.busy) return;                    // rule 2
      clearFlash();
      syncFromDom();

      const { teams, groups } = payload();
      // Said here as well as in the RPC so the reporter is not made to wait for
      // a round trip to learn something the page already knew.
      const unique = new Set(teams.map((t) => t.toLowerCase()));
      if (unique.size < 2) {
        flash("Add at least two different teams, one per line.", "error");
        return;
      }
      if (groups) {
        const named = state.clusters.filter((c) => lines(c.teams).length);
        if (named.some((c) => !c.name.trim())) {
          flash("Give every cluster with teams in it a name — it is the"
                + " heading on the site.", "error");
          return;
        }
        // Two clusters under one name are one table on the site, which is not
        // what anyone typing them into two boxes meant.
        const labels = named.map((c) => c.name.trim().toLowerCase());
        if (new Set(labels).size < labels.length) {
          flash("Two clusters have the same name — they would end up as one"
                + " table.", "error");
          return;
        }
      }

      state.busy = true;
      button.disabled = true;
      button.textContent = "Creating…";

      const args = {
        p_name: state.name.trim(),
        p_short_code: state.code.trim(),
        p_teams: teams,
        p_groups: groups,
        p_type: state.type,
        p_gender: state.gender,
        p_age_group: state.age,
        p_tier: state.tier ? Number(state.tier) : null,
        p_region: state.region.trim(),
      };
      // p_level is added only when one was chosen, so this form still works
      // against a database where 0039 has not been applied yet. PostgREST
      // resolves an RPC by the names it is sent, and an argument the function
      // does not have is a hard failure rather than a default — sending it
      // unconditionally would break creating a league entirely for the window
      // between this file reaching a phone and the migration reaching Postgres.
      if (state.level) args.p_level = state.level;

      const { data, error } = await supabase.rpc("create_league", args);

      state.busy = false;
      button.disabled = false;
      button.textContent = "Create league";

      if (error) {
        // Rule 1: everything typed — including four lists of eight — is still
        // here, because the screen is drawn from state and state was never
        // touched.
        flash(humanError(error), "error");
        return;
      }

      // A new competition changes what the home screen and the fixture form can
      // offer, and the assignment list the context was built from.
      invalidateHome();
      invalidateReference();
      context = await loadContext().catch(() => context);
      const where = groups
        ? ` in ${state.clusters.filter((c) => lines(c.teams).length).length} clusters`
        : "";
      flash(`Created ${unique.size} teams${where}. Now add its fixtures.`,
            "ok", 8000);
      location.hash = `#/add?comp=${encodeURIComponent(data)}`;
    });
  }

  draw();
}

// ── Walking one club's missing team sheets ───────────────────────────────────
// #/ops?tab=lineups lists a club's played matches with no sheet, and the job
// is all of them: find the club's post, paste, save, next. Going back to the
// list between every match was most of the clicking, so a match opened from
// that list carries the walk with it (&walk=lineups&comp=&team=) and offers
// the next one the moment this side is saved — or a Skip, for the match whose
// sheet the club never posted. The list is the ops view itself, so the walk
// and the list cannot disagree about what is missing.

const lineupWalkQuery = (comp, team) =>
  `&walk=lineups&comp=${encodeURIComponent(comp)}&team=${encodeURIComponent(team)}`;

function lineupWalkFrom(params, match) {
  if (params?.get("walk") !== "lineups") return null;
  const comp = params.get("comp") || "";
  const team = params.get("team") || "";
  if (!comp || !team || comp !== match.competition_id) return null;
  return { comp, team, next: undefined };
}

// Skipped matches live for the session only, and a storage that will not
// answer only means a skipped match is offered again.
const WALK_SKIP_KEY = "everyleague:lineup-walk-skips";
function walkSkips() {
  try { return new Set(JSON.parse(sessionStorage.getItem(WALK_SKIP_KEY) || "[]")); }
  catch { return new Set(); }
}
function skipInWalk(matchId) {
  try {
    const skips = walkSkips();
    skips.add(matchId);
    sessionStorage.setItem(WALK_SKIP_KEY, JSON.stringify([...skips]));
  } catch { /* see walkSkips */ }
}

/** The next match in this walk still missing this team's sheet, or null when
 *  there is none. Read once per visit; the current match is never its own
 *  next, saved or not. Undefined while it loads, and on a failed read — the
 *  ops view is admin-only, and a walk link opened by anyone else simply has
 *  no Next. */
async function loadWalkNext(walk, match) {
  try {
    const rows = await loadOpsMissingLineups(walk.comp, walk.team);
    const skips = walkSkips();
    const left = rows.filter((m) => m.match_id !== match.match_id && !skips.has(m.match_id));
    walk.left = left.length;
    walk.teamName = rows[0]?.team_name || "";
    walk.next = left[0] || null;
  } catch (err) {
    console.warn("[everyleague] lineup walk unavailable:", err);
    walk.next = undefined;
    walk.failed = true;
  }
}

function walkBarHtml(walk, match, teamName, saved) {
  if (!walk || walk.failed || walk.next === undefined) return "";
  const team = teamName(walk.team);
  const href = walk.next
    ? `#/m/${walk.next.public_id}?from=ops${lineupWalkQuery(walk.comp, walk.team)}` : "";
  const label = walk.next
    ? `${walk.next.home_name} v ${walk.next.away_name}${walk.next.date ? `, ${formatDate(walk.next.date)}` : ""}`
    : "";
  if (saved) {
    return `
      <div class="rp-walk is-done">
        <p class="rp-hint" style="margin-top:0">✓ ${esc(grid.possessive(team))} sheet is saved.
          ${walk.next ? `${walk.left} more to go.` : "That was the last one missing."}</p>
        ${walk.next
          ? `<a class="rp-btn" href="${esc(href)}">Next missing: ${esc(label)} &rarr;</a>`
          : `<a class="rp-btn is-ghost" href="#/ops?tab=lineups&comp=${encodeURIComponent(walk.comp)}">All done for ${esc(team)} — back to the list</a>`}
      </div>`;
  }
  return `
    <div class="rp-walk">
      <p class="rp-hint" style="margin-top:0">Filling in ${esc(grid.possessive(team))}
        missing sheets${walk.next ? ` · ${walk.left} after this one` : " · this is the last"}.</p>
      ${walk.next ? `<button class="rp-btn is-quiet" type="button" data-walk-skip
                       data-walk-href="${esc(href)}">Skip — no sheet found &rarr;</button>` : ""}
    </div>`;
}
async function renderMatch(publicId, params) {
  h('<div class="rp-loading"><span class="rp-spinner"></span><p>Loading match…</p></div>');
  const back = backHash(params);

  const { data: matches, error } = await supabase.from("matches")
    .select(MATCH_FIELDS).eq("public_id", publicId).limit(1);
  if (error) {
    h('<p class="rp-empty">Could not load this match.</p>');
    flash(humanError(error), "error");
    return;
  }
  const match = (matches || [])[0];
  if (!match) {
    h(`<p class="rp-empty">That match could not be found. The link may be
         out of date.</p>
       <a class="rp-btn is-ghost" href="${esc(back)}">Back to my matches</a>`);
    return;
  }

  const [{ data: allowed }, names, venues] = await Promise.all([
    supabase.rpc("can_report_match", { p_match_id: match.match_id }),
    competitionNames(),
    // For the ground box in "Change date or ground". A convenience, never a
    // requirement — the name can still be typed — so a failure here must not
    // cost the reporter the screen they came for.
    venueNames().catch(() => []),
  ]);

  if (!allowed) {
    // The UI mirroring the database's answer, not enforcing it.
    h(`<div class="rp-card">
         <div class="rp-card-comp">${esc(names[match.competition_id] || match.competition_id)}</div>
         <div class="rp-teams">
           <span class="rp-team">${esc(match.home?.display_name)}</span><span></span>
           <span class="rp-team">${esc(match.away?.display_name)}</span><span></span>
         </div>
       </div>
       <p class="rp-empty">You are not assigned to this competition, so you
         cannot report this match. If that looks wrong, ask an administrator.</p>
       <a class="rp-btn is-ghost" href="${esc(back)}">Back to my matches</a>`);
    return;
  }

  // Everything the reporter types lives here. A failed publish leaves it
  // untouched, which is what makes retrying safe (rule 1).
  const state = {
    home: match.home_goals ?? 0,
    away: match.away_goals ?? 0,
    status: match.home_goals != null ? match.status : "played",
    source: match.source_ref || "",
    published: match.home_goals != null || match.status !== "scheduled",
    busy: false,
    back,
    from: params?.get("from") || "",
    venues,
    // Which of the collapsed sections were open, so a redraw does not shut
    // them. See drawDetail.
    open: {},
    // Scorers typed BEFORE the score exists, waiting on the publish that will
    // give them a goal to belong to. Empty once the match is published: from
    // then on a scorer saves the moment it is added, because there is
    // something for it to attach to. See stageOrSaveGoal.
    pendingGoals: [],
    // A match report from #/import, staged onto the editors below by
    // stageReport the first time the detail block draws. See there.
    importId: params?.get("import") || "",
    report: null,
    walk: lineupWalkFrom(params, match),
  };
  if (state.walk) {
    // The side this walk is about is the job: its sheet and its paste box
    // open, and "back" is the list the reporter is working through.
    state.back = `#/ops?tab=lineups&comp=${encodeURIComponent(state.walk.comp)}`
      + `&team=${encodeURIComponent(state.walk.team)}`;
    if (!(state.walk.team === match.home_team_id || state.walk.team === match.away_team_id)) {
      state.walk = null;
    } else {
      state.open[`sheet-${state.walk.team}`] = true;
      state.open[`paste-${state.walk.team}`] = true;
    }
  }

  drawMatch(match, names, state);
}

/** The next match in the list the reporter came from that still needs a
 *  result, or null. Sits on the queue captured by the home screen, so it costs
 *  nothing and is in the order they saw. */
function nextInQueue(publicId, from) {
  // A different list (or none) is not this reporter's run — offering to walk
  // it would send them somewhere they never asked to be.
  if (!queue || queue.from !== from) return null;
  const at = queue.items.findIndex((it) => it.id === publicId);
  if (at === -1) return null;
  return queue.items.slice(at + 1).find((it) => it.needsResult) || null;
}

/** Mark a match done in the queue so walking the list never offers it twice. */
function markQueued(publicId) {
  const item = queue?.items.find((it) => it.id === publicId);
  if (item) item.needsResult = false;
}

function drawMatch(match, names, state) {
  // Publishing, and saving a new date, both redraw this whole screen. Neither
  // should shut a section the reporter had opened underneath.
  captureDetailState(state);
  const meta = [formatDate(match.date), formatKickoff(match.kickoff),
                match.venue?.name].filter(Boolean).join(" · ");
  const homeName = match.home?.display_name || match.home_team_id;
  const awayName = match.away?.display_name || match.away_team_id;

  const statusOptions = STATUSES.map((s) => `
    <label class="rp-status-opt">
      <input type="radio" name="status" value="${s.value}"
             ${s.value === state.status ? "checked" : ""}>
      <span>${esc(s.label)}</span>
    </label>`).join("");

  // A cup tie's round IS its stage (DATA_MODEL.md) — the sheet's matchday
  // column is ignored for cups, so the field below has no meaning there.
  const isCupTie = CUP_ROUNDS.some((r) => r.value === match.stage);

  // Walking a matchday: the next fixture in the list they came from that still
  // needs a result. Offered only after publishing, because before that the
  // reporter is still on the job in front of them.
  const next = state.published ? nextInQueue(match.public_id, state.from) : null;
  const nextBtn = next ? `
    <a class="rp-btn" href="${esc(matchHref({ public_id: next.id }, state.from))}">
      Next: ${esc(next.label)} &rarr;</a>` : "";

  const done = state.published ? `
    <div class="rp-done">
      <div class="rp-done-tick" aria-hidden="true">&#10003;</div>
      <p class="rp-done-head">Published</p>
      <p class="rp-done-score">${esc(homeName)} ${esc(match.home_goals ?? state.home)}&ndash;${esc(match.away_goals ?? state.away)} ${esc(awayName)}</p>
      <p class="rp-done-status">${esc(statusMeta(match.status).label)}</p>
      <p class="rp-done-status">Live on everyleague.co within a few minutes.</p>
      ${nextBtn}
    </div>` : "";

  h(`
    <a class="rp-btn is-quiet" href="${esc(state.back)}" style="margin-top:0">&larr; My matches</a>
    ${done}
    <p class="rp-report-comp">${esc(names[match.competition_id] || match.competition_id)}</p>
    <p class="rp-report-meta">${esc(meta)}</p>

    <section class="rp-side">
      <h2 class="rp-side-name">${esc(homeName)}</h2>
      <div class="rp-stepper">
        <button class="rp-step" type="button" data-step="home:-1" aria-label="One fewer goal for ${esc(homeName)}">&minus;</button>
        <span class="rp-step-value" data-value="home" aria-live="polite">${state.home}</span>
        <button class="rp-step" type="button" data-step="home:1" aria-label="One more goal for ${esc(homeName)}">+</button>
      </div>
    </section>

    <section class="rp-side">
      <h2 class="rp-side-name">${esc(awayName)}</h2>
      <div class="rp-stepper">
        <button class="rp-step" type="button" data-step="away:-1" aria-label="One fewer goal for ${esc(awayName)}">&minus;</button>
        <span class="rp-step-value" data-value="away" aria-live="polite">${state.away}</span>
        <button class="rp-step" type="button" data-step="away:1" aria-label="One more goal for ${esc(awayName)}">+</button>
      </div>
    </section>

    <h2 class="rp-field-head">Match status</h2>
    <div class="rp-status" data-status>${statusOptions}</div>

    <h2 class="rp-field-head">Source (where is this information from?)</h2>
    <input class="rp-input" type="text" data-source maxlength="500"
           value="${esc(state.source)}"
           placeholder="Facebook link, or how you know"
           autocapitalize="sentences" autocorrect="off" spellcheck="false">
    <p class="rp-hint">Never shown publicly — it is there so a result can be
      checked later. A link, or plain words like &ldquo;told to me by the
      referee&rdquo;.</p>

    <div class="rp-publish">
      <button class="rp-btn" type="button" data-publish></button>
      <p class="rp-publish-note" data-note></p>
      <div class="rp-officials-ask" data-officials-ask hidden>
        <p>No match officials are named. They are optional — publish anyway?</p>
        <button class="rp-btn" type="button" data-officials-skip>Yes, publish without match officials</button>
        <button class="rp-btn is-ghost" type="button" data-officials-add>Add officials first</button>
      </div>
    </div>

    ${section("reschedule", "Change date, matchday or ground", 0, `
      <p class="rp-hint" style="margin-top:0">The fixture list said one thing
        and it happened another way? Change it here. Each of these saves on its
        own — none of them is part of publishing the score.</p>
      <label class="rp-label" for="rs-date">Date</label>
      <input class="rp-input" id="rs-date" type="date" data-rs-date
             value="${esc(match.date || "")}">
      <p class="rp-hint">Clear it if the match no longer has a fixed day.</p>
      <label class="rp-label" for="rs-kickoff">Kick-off</label>
      <input class="rp-input" id="rs-kickoff" type="time" data-rs-kickoff
             value="${esc((match.kickoff || "").slice(0, 5))}">
      <p class="rp-hint">Malawi time.</p>
      <button class="rp-btn is-ghost" type="button" data-rs-save>Save new date</button>

      ${isCupTie ? "" : `
      <label class="rp-label" for="rs-matchday">Matchday</label>
      <input class="rp-input" id="rs-matchday" type="number" data-rs-matchday
             min="0" step="1" inputmode="numeric"
             value="${esc(match.matchday ?? "")}">
      <p class="rp-hint">Filed under the wrong round? Move it here rather than
        re-entering the fixture — this keeps its score and team sheet.</p>
      <button class="rp-btn is-ghost" type="button" data-rs-matchday-save>Save matchday</button>
      `}

      <label class="rp-label" for="rs-venue">Ground</label>
      <input class="rp-input" id="rs-venue" type="text" list="rp-venues"
             maxlength="120" data-rs-venue value="${esc(match.venue?.name || "")}"
             placeholder="Ground" autocapitalize="words" autocorrect="off">
      <p class="rp-hint">Pick one that is already there where you can — a
        ground typed a second way becomes a second ground. Clear the box if it
        is no longer settled.</p>
      <button class="rp-btn is-ghost" type="button" data-rs-venue-save>Save ground</button>
      <datalist id="rp-venues">${
        (state.venues || []).map((n) => `<option value="${esc(n)}"></option>`).join("")}</datalist>
    `, state.open?.reschedule)}

    ${context.isAdmin && match.status === "scheduled" ? section("delete",
      "Delete this fixture", 0, `
      <p class="rp-hint" style="margin-top:0">For a duplicate or a fixture
        entered by mistake — not a way to take down a result. Only works
        while nothing has been reported onto it: no scorers, no team sheet.</p>
      <button class="rp-btn is-quiet" type="button" data-delete-fixture>Delete fixture</button>
    `, state.open?.delete) : ""}

    ${shootoutSection(match, homeName, awayName, state)}

    <div data-detail></div>
  `);

  drawDetail(match, state);
  wireReschedule(match, names, state);
  wireShootout(match, names, state);
  wireDeleteFixture(match, state);

  const valueEls = {
    home: view.querySelector('[data-value="home"]'),
    away: view.querySelector('[data-value="away"]'),
  };
  const publishBtn = view.querySelector("[data-publish]");
  const note = view.querySelector("[data-note]");
  const sourceEl = view.querySelector("[data-source]");

  // Kept in state on every keystroke, for the same reason the score is: a
  // failed publish redraws the screen, and a pasted link that vanished would
  // be the most annoying thing in the app to type again.
  sourceEl.addEventListener("input", () => { state.source = sourceEl.value; });

  const askEl = view.querySelector("[data-officials-ask]");

  /** The officials as they stand right now, for the question below.
   *
   *  The boxes win over what was loaded, because they are what the reporter
   *  has seen — including a referee typed and not yet saved, or one staged
   *  from a match report. `known` is false while the detail block is still
   *  loading: "we have not looked" must never ask "are you sure there are
   *  none?" about a match that has them (grid.hasMatchOfficials' rule).
   *  `dirty` means the boxes differ from what is saved, so publishing saves
   *  them too — a referee typed and then Publish tapped must not be lost. */
  function officialsNow() {
    const form = view.querySelector("[data-officials-form]");
    const saved = state.detail?.officials;
    if (!form) {
      return saved
        ? { known: true, any: grid.hasMatchOfficials(saved) === true, dirty: false }
        : { known: false };
    }
    const values = {};
    OFFICIAL_KEYS.forEach((key) => {
      values[key] = form[key].value.trim();
      values[`${key}_id`] = form[`${key}_id`].value.trim();
    });
    return {
      known: true,
      any: grid.hasMatchOfficials(values) === true,
      dirty: Object.keys(values).some(
        (k) => values[k] !== String(saved?.[k] || "").trim()),
      values,
    };
  }

  function refresh() {
    const info = statusMeta(state.status);
    valueEls.home.textContent = state.home;
    valueEls.away.textContent = state.away;
    // A postponed or cancelled match has no score to enter.
    view.querySelectorAll("[data-step]").forEach((b) => {
      b.disabled = state.busy || !info.scored;
    });
    view.querySelectorAll('[data-status] input').forEach((i) => {
      i.disabled = state.busy;
    });
    const waiting = state.pendingGoals.length;
    const scorers = `${waiting} scorer${waiting === 1 ? "" : "s"}`;
    const off = officialsNow();
    const withOfficials = off.dirty && off.any ? " + officials" : "";
    // The question replaces the button rather than joining it: this bar is
    // stuck to the bottom of a 390px screen, and two ways to publish showing
    // at once is how the wrong one gets tapped.
    askEl.hidden = !state.officialsAsk || state.busy;
    publishBtn.hidden = !askEl.hidden;
    note.hidden = !askEl.hidden;
    publishBtn.disabled = state.busy;
    publishBtn.textContent = state.busy
      ? "Publishing…"
      : info.scored
        // The button names everything it is about to do, scorers included —
        // they are staged on this phone and nowhere else until it is pressed.
        ? `Publish ${state.home}–${state.away} ${info.short}`
          + (waiting ? ` + ${scorers}` : "") + withOfficials
        : `Publish as ${info.label.toLowerCase()}`;
    // The button says exactly what will become public.
    note.textContent = info.scored
      ? (waiting ? `The result and ${scorers} will appear on everyleague.co.`
                 : "This will appear on everyleague.co.")
      : (waiting ? `No score will be published, so the ${scorers} you added `
                   + "cannot be saved yet."
                 : "No score will be published for this match.");
  }

  // drawDetail redraws only the detail block, but staging a scorer changes
  // what the publish button says. Handed over rather than exported so there is
  // one owner of the button's text.
  state.refreshPublish = refresh;

  // Typing a referee changes what the button promises ("+ officials"), and
  // answers the question if it was showing. On [data-detail], which this draw
  // created, so the listener goes when the screen does.
  view.querySelector("[data-detail]").addEventListener("input", (event) => {
    if (!event.target.closest("[data-officials-form]")) return;
    if (state.officialsAsk && officialsNow().any) state.officialsAsk = false;
    refresh();
  });

  // Anything that changes what is being published takes back an answer given
  // about the old version of it.
  const changed = () => { state.officialsAsk = false; };

  view.querySelector("[data-status]").addEventListener("change", (event) => {
    state.status = event.target.value;
    changed();
    refresh();
  });

  // On the buttons themselves, NOT on `view`. `view` outlives every draw, so a
  // listener added to it here was added again on each redraw — after a
  // publish redrew this screen, one tap on + moved the score by two.
  view.querySelectorAll("[data-step]").forEach((button) => {
    button.addEventListener("click", () => {
      if (button.disabled) return;
      const [side, delta] = button.dataset.step.split(":");
      // 0..99: a negative score is meaningless and a fat-fingered 3-digit
      // score is a typo, not a scoreline.
      state[side] = Math.max(0, Math.min(99, state[side] + Number(delta)));
      changed();
      refresh();
    });
  });

  // "YES, PUBLISH WITHOUT MATCH OFFICIALS" (0061). A question, never a
  // refusal: most results arrive with no referee anyone can find, and a
  // score that cannot publish until one is found never reaches the site. The
  // tap is recorded — that is what tells "the reporter looked" apart from
  // "nothing asked" on the Officials tab.
  publishBtn.addEventListener("click", () => {
    if (state.busy) return;                    // rule 2
    const off = officialsNow();
    if (state.status === "played" && off.known && !off.any) {
      state.officialsAsk = true;
      refresh();
      return;
    }
    publish(false);
  });

  askEl.querySelector("[data-officials-skip]").addEventListener("click", () => {
    if (state.busy) return;
    publish(true);
  });

  askEl.querySelector("[data-officials-add]").addEventListener("click", () => {
    state.officialsAsk = false;
    refresh();
    const sec = view.querySelector('[data-sec="officials"]');
    if (sec) {
      sec.open = true;
      sec.scrollIntoView({ block: "start", behavior: "smooth" });
      view.querySelector("#off-referee")?.focus({ preventScroll: true });
    }
  });

  async function publish(withoutOfficials) {
    if (state.busy) return;                    // rule 2
    clearFlash();
    // Read BEFORE the publish redraws anything: these are the boxes the
    // reporter was looking at when they tapped.
    const off = officialsNow();
    state.officialsAsk = false;
    state.busy = true;
    refresh();
    const info = statusMeta(state.status);
    const { data, error } = await supabase.rpc("submit_match_report", {
      p_match_id: match.match_id,
      p_home_score: info.scored ? state.home : null,
      p_away_score: info.scored ? state.away : null,
      p_status: state.status,
      p_source_ref: state.source.trim(),
    });

    state.busy = false;
    if (error) {
      // Rule 1: state is untouched, so the score is still on screen and the
      // reporter can simply press publish again.
      refresh();
      flash(humanError(error), "error");
      return;
    }

    Object.assign(match, data && data[0] ? data[0] : {
      home_goals: info.scored ? state.home : null,
      away_goals: info.scored ? state.away : null,
      status: state.status,
    });
    state.published = true;
    // The home screen's buckets are now wrong for this match.
    invalidateHome();
    // ...and the run this match belongs to has one fewer match left in it.
    markQueued(match.public_id);

    // The goals now exist for the staged scorers to belong to. This is the
    // second half of the one button press, and it deliberately runs AFTER the
    // score is safely published — see flushPendingGoals.
    let message = "Published. The site updates in a few minutes.";
    let kind = "ok";
    if (state.pendingGoals.length) {
      if (!info.scored) {
        // Postponed, abandoned, cancelled: there is no score, so there are no
        // goals to attach to. The names are kept rather than thrown away.
        message = "Published. The scorers you added were not saved — a match "
                  + "with no score cannot have any.";
        kind = "warn";
      } else {
        state.busy = true;
        refresh();
        const { saved, failed, firstError } = await flushPendingGoals(match, state);
        state.busy = false;
        if (failed) {
          message = `Published${saved ? `, with ${saved} of `
            + `${saved + failed} scorers` : ""}. ${humanError(firstError)}`;
          kind = "error";
        } else {
          message = `Published with ${saved} scorer${saved === 1 ? "" : "s"}. `
                    + "The site updates in a few minutes.";
        }
      }
    }

    // Officials typed below and never saved go with the result — after it,
    // like the scorers, so a failure here can only cost the officials and
    // never the score. The button said "+ officials", so this is not a
    // surprise.
    if (off.dirty && off.any && state.detail) {
      const args = { p_match_id: match.match_id };
      OFFICIAL_KEYS.forEach((key) => {
        args[`p_${key}`] = off.values[key];
        args[`p_${key}_id`] = off.values[`${key}_id`];
      });
      const { error: offError } = await supabase.rpc("set_match_officials", args);
      if (offError) {
        message += ` The officials were not saved: ${humanError(offError)}`;
        kind = kind === "ok" ? "warn" : kind;
      } else {
        Object.assign(state.detail.officials, off.values);
        if (state.report?.done) state.report.done.officials = true;
      }
    }

    // The answer to the question, recorded. Fire-and-forget: the result is
    // already on the site, and this is a line on an admin screen.
    if (withoutOfficials) {
      supabase.rpc("skip_match_officials", {
        p_match_ids: [match.match_id], p_channel: "single",
      }).then(({ error: skipError }) => {
        if (skipError) console.warn("[everyleague] officials skip not recorded:", skipError);
      });
    }

    flash(message, kind, 6000);
    requestRebuild();
    drawMatch(match, names, state);
  }

  refresh();
}

/** Moving a fixture to another day.
 *
 *  Its own call to its own RPC, not part of publishing. submit_match_report
 *  cannot write `date` by design — being allowed to report a score is not
 *  permission to move a fixture — so rescheduling goes through
 *  reschedule_match, which writes date and kickoff and nothing else.
 *
 *  It also saves on its own, like every other section below the result: a
 *  reporter who came to enter a score must not have to think about the date,
 *  and someone fixing the date must not risk the score. */
function wireReschedule(match, names, state) {
  const dateEl = view.querySelector("[data-rs-date]");
  const timeEl = view.querySelector("[data-rs-kickoff]");
  const save = view.querySelector("[data-rs-save]");
  if (!dateEl || !save) return;

  // One lock for both buttons in this section. They write different columns
  // through different RPCs, but they share a screen: either save redraws the
  // whole match, so letting the second start while the first is in flight
  // would wipe what is typed in the other box.
  const lock = { busy: false };

  wireVenue(match, names, state, lock);
  wireMatchday(match, names, state, lock);

  save.addEventListener("click", async () => {
    if (lock.busy) return;                     // rule 2: never submit twice
    clearFlash();

    const date = dateEl.value || null;
    const kickoff = timeEl.value || "";
    if (date === (match.date || null)
        && kickoff === (match.kickoff || "").slice(0, 5)) {
      flash("That is already the date and kick-off.", "warn");
      return;
    }
    // A kickoff with no day is a time nobody can turn up for.
    if (!date && kickoff) {
      flash("Set a date as well, or clear the kick-off time.", "error");
      return;
    }

    lock.busy = true;
    save.disabled = true;
    save.textContent = "Saving…";

    const { data, error } = await supabase.rpc("reschedule_match", {
      p_match_id: match.match_id,
      p_date: date,
      p_kickoff: kickoff,
    });

    lock.busy = false;
    save.disabled = false;
    save.textContent = "Save new date";

    if (error) {
      // Rule 1: the inputs are untouched, so nothing typed is lost.
      flash(humanError(error), "error");
      return;
    }

    Object.assign(match, (data || [])[0] || { date, kickoff });
    // The match has probably moved between Today / Awaiting / Upcoming.
    invalidateHome();
    flash(match.date ? `Moved to ${formatDate(match.date)}.`
                     : "Date removed.", "ok");
    // The date is printed in the header line above the score, so the whole
    // screen is redrawn rather than patched. drawMatch records which sections
    // were open before it redraws, so this one comes back open and the
    // reporter can see the change landed where they made it.
    drawMatch(match, names, state);
    // Only a published result is live on the site; moving an unplayed fixture
    // still changes the fixture list, so both are worth a rebuild.
    requestRebuild();
  });
}


/** A cup tie's penalty shootout (0076), under the score it decided.
 *
 *  Offered only on a PUBLISHED level score, or where one is already saved:
 *  set_match_shootout refuses anything else (validate.py check 7), and a
 *  box that can only fail is worse than no box. The one case that hides is
 *  a second leg won on the night but level on aggregate — the server takes
 *  it, but no cup here plays two legs this season. Its own save, like the
 *  date: a shootout is two in a hundred results and never part of Publish. */
function shootoutSection(match, homeName, awayName, state) {
  if (!CUP_ROUNDS.some((r) => r.value === match.stage)) return "";
  const saved = match.home_pens != null;
  const level = match.status === "played" && match.home_goals != null
    && match.home_goals === match.away_goals;
  if (!saved && !level) return "";
  const box = (side, name, value) => `
    <label class="rp-label" for="so-${side}">${esc(name)}</label>
    <input class="rp-input" id="so-${side}" type="number" min="0" max="99"
           step="1" inputmode="numeric" data-so-${side}
           value="${esc(value ?? "")}">`;
  return section("shootout", "Penalty shootout",
    saved ? `${match.home_pens}–${match.away_pens}` : 0, `
      <p class="rp-hint" style="margin-top:0">Level after full time and went to
        penalties? Enter the shootout score here — kicks scored, not taken. It
        decides who goes through; it is not part of the ${esc(match.home_goals)}–${esc(match.away_goals)}.</p>
      ${box("home", homeName, match.home_pens)}
      ${box("away", awayName, match.away_pens)}
      <button class="rp-btn is-ghost" type="button" data-so-save>Save shootout</button>
      ${saved ? `<button class="rp-btn is-quiet" type="button" data-so-clear>No shootout — remove it</button>` : ""}
    `, state.open?.shootout);
}

function wireShootout(match, names, state) {
  const homeEl = view.querySelector("[data-so-home]");
  const awayEl = view.querySelector("[data-so-away]");
  const save = view.querySelector("[data-so-save]");
  const clear = view.querySelector("[data-so-clear]");
  if (!homeEl || !save) return;
  let busy = false;

  async function send(home, away, btn, label) {
    if (busy) return;                          // rule 2: never submit twice
    busy = true;
    btn.disabled = true;
    btn.textContent = "Saving…";
    const { data, error } = await supabase.rpc("set_match_shootout", {
      p_match_id: match.match_id, p_home_pens: home, p_away_pens: away,
    });
    busy = false;
    btn.disabled = false;
    btn.textContent = label;
    if (error) {
      // The boxes are untouched, so nothing typed is lost.
      flash(humanError(error), "error");
      return;
    }
    Object.assign(match, (data || [])[0] || { home_pens: home, away_pens: away });
    flash(home == null ? "Shootout removed."
      : `Saved: ${home}–${away} on penalties.`, "ok");
    drawMatch(match, names, state);
    requestRebuild();
  }

  save.addEventListener("click", () => {
    clearFlash();
    const read = (el) => (el.value.trim() === "" ? NaN : Number(el.value));
    const home = read(homeEl);
    const away = read(awayEl);
    if (![home, away].every((n) => Number.isInteger(n) && n >= 0 && n <= 99)) {
      flash("Enter both sides of the shootout, as whole numbers.", "error");
      return;
    }
    if (home === away) {
      flash("A shootout has a winner — check the two numbers.", "error");
      return;
    }
    send(home, away, save, "Save shootout");
  });
  clear?.addEventListener("click", () => {
    clearFlash();
    send(null, null, clear, "No shootout — remove it");
  });
}


/** Moving a fixture to another matchday.
 *
 *  Its own button and its own RPC, next to the date for the same reason the
 *  ground is: set_match_matchday writes matchday (and the md_<n> stage it
 *  implies) and nothing else, so a fixture entered under the wrong round can
 *  be moved without re-entering it — its score, scorers and team sheet stay
 *  put. The field is absent for a cup tie in the first place (drawMatch),
 *  because a cup round IS its stage and there is nothing here to move. */
function wireMatchday(match, names, state, lock) {
  const mdEl = view.querySelector("[data-rs-matchday]");
  const save = view.querySelector("[data-rs-matchday-save]");
  if (!mdEl || !save) return;

  save.addEventListener("click", async () => {
    if (lock.busy) return;                     // rule 2: never submit twice
    clearFlash();

    const raw = mdEl.value.trim();
    const matchday = raw === "" ? null : Number(raw);
    if (raw !== "" && (!Number.isInteger(matchday) || matchday < 0)) {
      flash("Matchday must be a whole number.", "error");
      return;
    }
    if (matchday === (match.matchday ?? null)) {
      flash(matchday === null ? "No matchday is set."
                               : "That is already the matchday.", "warn");
      return;
    }

    lock.busy = true;
    save.disabled = true;
    save.textContent = "Saving…";

    const { data, error } = await supabase.rpc("set_match_matchday", {
      p_match_id: match.match_id,
      p_matchday: matchday,
    });

    lock.busy = false;
    save.disabled = false;
    save.textContent = "Save matchday";

    if (error) {
      // Rule 1: the box is untouched, so nothing typed is lost.
      flash(humanError(error), "error");
      return;
    }

    Object.assign(match, (data || [])[0] || { matchday });
    // The match has probably moved between matchday filters on the home screen.
    invalidateHome();
    flash(matchday !== null ? `Moved to Matchday ${matchday}.`
                             : "Matchday removed.", "ok");
    drawMatch(match, names, state);
    requestRebuild();
  });
}


/** Moving a fixture to another ground.
 *
 *  Its own button and its own RPC, next to the date rather than merged with
 *  it. set_match_venue writes venue_id and nothing else, for the same reason
 *  reschedule_match writes date and kickoff and nothing else: two narrow doors
 *  are what make either of them safe to put in front of a reporter. One button
 *  saving both would also mean one failure that could have half happened, and
 *  a screen that cannot say which half.
 *
 *  The name typed here is resolved server-side, so what comes back may not be
 *  what was typed — "likuni ground" matches the Likuni Ground already in the
 *  database and the canonical spelling wins. That is the answer worth showing,
 *  so the box is redrawn from the response rather than left as typed. */
function wireVenue(match, names, state, lock) {
  const venueEl = view.querySelector("[data-rs-venue]");
  const save = view.querySelector("[data-rs-venue-save]");
  if (!venueEl || !save) return;

  save.addEventListener("click", async () => {
    if (lock.busy) return;                     // rule 2: never submit twice
    clearFlash();

    const typed = venueEl.value.trim();
    const current = match.venue?.name || "";
    if (typed.toLowerCase() === current.toLowerCase()) {
      flash(typed ? "That is already the ground." : "No ground is set.", "warn");
      return;
    }

    lock.busy = true;
    save.disabled = true;
    save.textContent = "Saving…";

    const { data, error } = await supabase.rpc("set_match_venue", {
      p_match_id: match.match_id,
      p_venue_name: typed,
    });

    lock.busy = false;
    save.disabled = false;
    save.textContent = "Save ground";

    if (error) {
      // Rule 1: the box is untouched, so nothing typed is lost.
      flash(humanError(error), "error");
      return;
    }

    const row = (data || [])[0];
    match.venue_id = row?.venue_id ?? null;
    // MATCH_FIELDS joins the name in as `venue`, and the rest of the screen
    // reads it from there — the header meta line above the score included. It
    // has to be patched to match, or the change lands in the database and the
    // screen goes on showing the old ground.
    match.venue = row?.venue_name ? { name: row.venue_name } : null;
    if (match.venue && !(state.venues || []).some(
          (n) => n.toLowerCase() === match.venue.name.toLowerCase())) {
      state.venues = (state.venues || []).concat(match.venue.name)
        .sort((a, b) => a.localeCompare(b));
    }

    // The ground is printed on the site's fixture list and on the home
    // screen's cards, so both are now out of date.
    invalidateHome();
    flash(match.venue ? `Ground set to ${match.venue.name}.`
                      : "Ground removed.", "ok");
    drawMatch(match, names, state);
    requestRebuild();
  });
}

/** Removing a fixture that never should have existed — a duplicate entry, or
 *  the wrong pairing tapped in on #/add. Admin-only (delete_fixture, 0032,
 *  checks again in Postgres) and only offered while the fixture is still
 *  'scheduled' — the section itself is absent from drawMatch's markup for
 *  anyone else or anything else. */
function wireDeleteFixture(match, state) {
  const del = view.querySelector("[data-delete-fixture]");
  if (!del) return;

  // Two taps, never a browser dialog — confirm() blocks every other event on
  // a page being read on a weak connection. Same rule trending's delete
  // follows (0030), for the same reason.
  let armed = false;
  del.addEventListener("click", async () => {
    if (del.disabled) return;
    if (!armed) {
      armed = true;
      del.textContent = "Tap again to delete for good";
      del.classList.add("is-danger");
      return;
    }

    del.disabled = true;
    del.textContent = "Deleting…";

    const { data: ok, error } = await supabase.rpc("delete_fixture", {
      p_match_id: match.match_id,
    });

    if (error || !ok) {
      del.disabled = false;
      armed = false;
      del.textContent = "Delete fixture";
      del.classList.remove("is-danger");
      flash(error ? humanError(error)
                  : "That fixture is already gone.", "error");
      return;
    }

    // Nothing left to redraw — the match this screen was showing no longer
    // exists, so leave rather than ask drawMatch to refetch it.
    invalidateHome();
    flash("Fixture deleted.", "ok");
    requestRebuild();
    location.hash = state.back;
  });
}

// ── Optional match detail ────────────────────────────────────────────────────
// Everything below the result is optional, and the app is built so a reporter
// can ignore all of it: score, status, publish, leave. These sections stay
// collapsed until asked for, so the screen a reporter sees in a hurry is the
// short one.
//
// Each section saves independently and immediately. Nothing here is part of
// the publish, so a failed photo upload cannot cost someone the result they
// already got in — the mistake the whole design is trying to avoid.

// ── Naming a scorer ──────────────────────────────────────────────────────────
// A goal has to say WHO, and "who" on everyleague.co is a player_id: that is
// what puts the goal in the league's top-scorer table and on the player's own
// page. A reporter has a name and a phone, so the gap between the two is this
// picker — type a few letters, tap the player, and if the player is genuinely
// new, tap once more to add them.
//
// It never blocks. A reporter with no signal, or one who simply types a name
// and presses Add, still gets the goal saved under that name (see
// submit_match_goal's optional p_player_id) — it shows on the match line and
// can be reconciled to a player later. Refusing to save a scorer because a
// lookup failed would be exactly the wrong trade for the connection this app
// is written for.

const UNKNOWN_PLAYER = "CAF_MW_UNKNOWN";

// Set by whichever scorer picker is currently on screen, so the one document
// click listener (see start()) can close its suggestion list.
let dismissPicker = null;

/** Characters that would be read as PostgREST filter syntax rather than as
 *  part of a name. Stripped rather than escaped: no Malawian player's name
 *  contains a bracket, and a stripped character costs one wrong suggestion
 *  where a mis-escaped one costs a 400. */
const FILTER_UNSAFE = /[(),"\\*]/g;

/** Find a player by whatever the reporter typed.
 *
 *  Through search_players (0022), which matches a substring, then an alias,
 *  then the surname with agreeing initials — so a sheet entered off a graphic
 *  as "A. Josephy" is found by someone typing "Andrew Josephy", instead of
 *  being invisible and inviting them to create a second Josephy. Duplicates
 *  are what this whole picker exists to avoid.
 *
 *  The ilike query it replaces is kept as a fallback, for one deployment-shaped
 *  reason: a migration is a separate deploy from git (see CLAUDE.md), so this
 *  file can reach a phone minutes before the function exists in the database.
 *  Falling back means those minutes cost recall, not the feature.
 */
async function searchPlayers(term) {
  const q = term.trim().replace(FILTER_UNSAFE, " ").replace(/\s+/g, " ").trim();
  // One letter matches most of the database and is not a search.
  if (q.length < 2) return [];
  const { data, error } = await supabase.rpc("search_players", { p_term: q });
  if (!error) return data || [];
  console.warn("[everyleague] search_players unavailable:", error);
  return await searchPlayersByName(q);
}

async function searchPlayersByName(q) {
  const like = `*${q}*`;
  const { data, error } = await supabase.from("players")
    .select("player_id,full_name,known_as")
    .or(`full_name.ilike.${like},known_as.ilike.${like}`)
    .neq("player_id", UNKNOWN_PLAYER)
    .limit(8);
  if (error) throw error;
  return data || [];
}

/** The #/players screen's listing (0037): optional name filter, optional
 *  team/competition filter, paginated. Unlike searchPlayers this never
 *  ranks — an empty term lists everyone alphabetically, which is what makes
 *  browsing (rather than guessing a spelling) possible at all.
 *
 *  Same deploy-ordering fallback as searchPlayers, and for the same reason:
 *  a migration is a separate deploy from git, so this file can reach a phone
 *  before browse_players exists in the database. The fallback drops the
 *  team/competition filter and the running total rather than the screen.
 */
async function browsePlayers({ term, teamId, competitionId, limit, offset }) {
  const q = (term || "").trim().replace(FILTER_UNSAFE, " ").replace(/\s+/g, " ").trim();
  const { data, error } = await supabase.rpc("browse_players", {
    p_term: q || null,
    p_team_id: teamId || null,
    p_competition_id: competitionId || null,
    p_limit: limit,
    p_offset: offset,
  });
  if (!error) return data || [];
  console.warn("[everyleague] browse_players unavailable:", error);
  let query = supabase.from("players")
    .select("player_id,full_name,known_as")
    .neq("player_id", UNKNOWN_PLAYER)
    .order("full_name")
    .range(offset, offset + limit - 1);
  if (q) query = query.or(`full_name.ilike.*${q}*,known_as.ilike.*${q}*`);
  const { data: rows, error: err2 } = await query;
  if (err2) throw err2;
  return (rows || []).map((r) => ({ ...r, teams: "", team_ids: [], total_count: null }));
}

const playerLabel = (p) => p.known_as || p.full_name || p.player_id;

/** The line under a name in every player picker: WHICH ONE IS THIS?
 *
 *  A picker that shows names and nothing else is how the Mzuzu District U20
 *  scorer table ended up crediting Steve Phiri's goals to a senior player at
 *  Chizumulu United. The reporter did nothing wrong — there was one row on
 *  screen, it read "Steve Phiri", and no fact on it could have said otherwise.
 *
 *  So the club comes first, because it is the fact that separates two people.
 *  The alias below it explains why a row is in the list at all (a surname
 *  match is trustworthy once you can see it was filed as "S. Phiri" before),
 *  and matters most for the players who have no club yet — which is exactly
 *  when it is free to show.
 *
 *  Everything here is optional and every omission renders as nothing: a player
 *  created a minute ago has never been named on a sheet, and the honest answer
 *  to "which one is this" is then silence, not a placeholder. `teams` is also
 *  absent when search_players predates 0034 or the ilike fallback ran. */
function playerHint(p) {
  if (p.teams) return p.teams;
  const name = playerLabel(p);
  if (p.matched && p.matched !== name) return `also filed as ${p.matched}`;
  if (p.known_as && p.full_name && p.known_as !== p.full_name) return p.full_name;
  return "";
}

/** Has this player been named for either side of the match on screen?
 *
 *  Replaces knownScorers, a query per match screen that read goals alone. The
 *  team sheets say the same thing and say it earlier — a defender who has
 *  played nine games and scored none was invisible to it — and search_players
 *  now returns both (0034), so the answer arrives with the search rather than
 *  beside it. */
const playsHere = (p, match) => (p.team_ids || []).some(
  (id) => id === match.home_team_id || id === match.away_team_id);

/** One scorer, saved. Returns the error rather than throwing, like every other
 *  save on this screen. */
async function saveGoal(match, entry) {
  const { error } = await supabase.rpc("submit_match_goal", {
    p_match_id: match.match_id,
    p_team_id: entry.team_id,
    p_player_name: entry.player_name,
    p_minute: entry.minute,
    p_goal_type: entry.goal_type,
    // Blank when the reporter typed a name without picking anyone. The goal
    // is still saved and still shown — see submit_match_goal.
    p_player_id: entry.player_id,
    // An assist has no name column to fall back on, so it is the picked id or
    // nothing at all. A typed name that resolved to nobody is simply dropped.
    p_assist_player_id: entry.assist_player_id || "",
  });
  return error;
}

/** Save the scorers staged before the score existed, now that it does.
 *
 *  ONE AT A TIME, IN ORDER, AND NOT IN PARALLEL. submit_match_goal takes a row
 *  lock on the match and counts the existing goals for that side before
 *  inserting, so concurrent calls would serialise on the lock anyway — and
 *  firing them together would make goal_id numbering depend on which request
 *  won, and turn one failure into an unattributable one.
 *
 *  A failure does NOT roll anything back. The score is already published and
 *  is the thing that mattered; a scorer that would not save stays staged so
 *  the reporter can press publish again. Losing a result because a name
 *  failed would be the trade this whole screen is built to avoid. */
async function flushPendingGoals(match, state) {
  const stuck = [];
  let saved = 0;
  let firstError = null;
  for (const entry of state.pendingGoals) {
    const error = await saveGoal(match, entry);
    if (error) {
      stuck.push(entry);
      firstError = firstError || error;
    } else {
      saved += 1;
    }
  }
  state.pendingGoals = stuck;
  return { saved, failed: stuck.length, firstError };
}

/** How many goals a side is credited with on the screen right now.
 *
 *  Before publishing that is the stepper the reporter is looking at; after, it
 *  is what the database holds. submit_match_goal enforces this again under a
 *  row lock — it has to, it is validate.py check 5 and a broken build — but a
 *  reporter should be told they are adding a third scorer to a 2-0 while they
 *  can still see the score, not by a rejection afterwards. */
function scoreFor(match, state, teamId) {
  const home = teamId === match.home_team_id;
  if (state.published) {
    const value = home ? match.home_goals : match.away_goals;
    return value == null ? 0 : value;
  }
  return home ? state.home : state.away;
}

/** Scorers already counted against a side: saved rows plus staged ones. */
function goalsNamedFor(saved, state, teamId) {
  return saved.filter((g) => g.team_id === teamId).length
    + (state.pendingGoals || []).filter((g) => g.team_id === teamId).length;
}

/** Which side did it. `checked` keeps the reporter's choice across the redraw
 *  that follows a save — a second scorer for the same team is the common case,
 *  and re-tapping the same button every time is the sort of small tax that
 *  stops people entering detail at all. */
function sideButtons(match, name, checked) {
  const home = checked ? checked === match.home_team_id : true;
  return `
    <div class="rp-side-pick" role="radiogroup">
      <label><input type="radio" name="${name}" value="${esc(match.home_team_id)}"${home ? " checked" : ""}>
        <span>${esc(match.home?.display_name || match.home_team_id)}</span></label>
      <label><input type="radio" name="${name}" value="${esc(match.away_team_id)}"${home ? "" : " checked"}>
        <span>${esc(match.away?.display_name || match.away_team_id)}</span></label>
    </div>`;
}

function section(key, title, count, inner, open) {
  const badge = count ? `<span class="rp-sec-count">${count}</span>` : "";
  return `<details class="rp-sec" data-sec="${key}"${open ? " open" : ""}>
    <summary>${esc(title)}${badge}</summary>
    <div class="rp-sec-body">${inner}</div>
  </details>`;
}

/** Everyone on a team-sheet graphic who is not a player (0023).
 *
 *  The coaches are held apart from the four officials because their labels
 *  name the two teams, which this list cannot know — and because the count on
 *  the section header deliberately does NOT include them: a coach is the thing
 *  a reporter copying a graphic will always have, so counting it would make
 *  every match look like its officials were entered when only the coaches
 *  were.
 */
const OFFICIAL_ROLES = [
  ["referee", "Referee", "referee"],
  ["assistant_referee_1", "Assistant referee 1", "referee"],
  ["assistant_referee_2", "Assistant referee 2", "referee"],
  ["fourth_official", "Fourth official", "referee"],
];
const OFFICIAL_COACHES = ["home_coach", "away_coach"];
const OFFICIAL_KEYS = OFFICIAL_ROLES.map(([key]) => key).concat(OFFICIAL_COACHES);
const OFFICIAL_COLUMNS = OFFICIAL_KEYS
  .concat(OFFICIAL_KEYS.map((key) => `${key}_id`))
  .join(",");

/** Find a referee or a coach by whatever the reporter typed.
 *
 *  search_officials (0024) is search_players with a kind filter, so the same
 *  thing is true of it: the name that gets typed first is the one off a
 *  graphic ("H. Nkhoma"), and someone later typing "Hassan Nkhoma" has to find
 *  that row rather than mint a second one.
 *
 *  Unlike searchPlayers there is no fallback query to fall back TO — before
 *  0024 there was no table. An error is therefore just an empty list, and the
 *  typed name still saves, which is the whole point of the id being optional.
 */
async function searchOfficials(term, kind) {
  const q = term.trim().replace(FILTER_UNSAFE, " ").replace(/\s+/g, " ").trim();
  if (q.length < 2) return [];
  const { data, error } = await supabase.rpc("search_officials", {
    p_term: q, p_kind: kind,
  });
  if (error) {
    console.warn("[everyleague] search_officials unavailable:", error);
    return [];
  }
  return data || [];
}

const officialLabel = (o) => o.known_as || o.full_name || o.official_id;

/** The officials panel: six optional boxes, saved as one.
 *
 *  One save for the whole panel, not one per box, because set_match_officials
 *  writes all twelve columns and a blank means blank — that is what lets a
 *  reporter delete a referee they mistyped. Splitting it per field would make
 *  "cleared" and "not sent" the same keystroke.
 *
 *  EVERY BOX CARRIES ITS LABEL ABOVE IT, not only inside it as a placeholder.
 *  A placeholder is gone the moment the first letter is typed, and six
 *  identical-looking boxes with nothing to tell them apart is how an assistant
 *  ends up in the fourth official's row. The two coach boxes name their team
 *  for the same reason.
 *
 *  Each box is a picker (0024): type, tap the person, and the hidden id beside
 *  it is what turns their name on everyleague.co into a link to their page.
 *  Tapping is optional and always was — a name with no id saves exactly as it
 *  did before, and renders as plain text.
 */
function officialsForm(match, officials) {
  const box = (name, label, kind) => `
    <label class="rp-label" for="off-${name}">${esc(label)}</label>
    <div class="rp-pick" data-official="${name}" data-kind="${kind}">
      <input class="rp-input" id="off-${name}" name="${name}"
             value="${esc(officials[name] || "")}" placeholder="${esc(label)}"
             role="combobox" aria-expanded="false" aria-autocomplete="list"
             autocomplete="off" autocapitalize="words" maxlength="80">
      <input type="hidden" name="${name}_id"
             value="${esc(officials[`${name}_id`] || "")}">
      <ul class="rp-suggest" role="listbox" data-suggest hidden></ul>
    </div>`;
  return `
    <form data-officials-form autocomplete="off">
      ${OFFICIAL_ROLES.map(([key, label, kind]) => box(key, label, kind)).join("")}
      ${box("home_coach", `${match.home?.display_name || "Home"} head coach`, "coach")}
      ${box("away_coach", `${match.away?.display_name || "Away"} head coach`, "coach")}
      <button class="rp-btn is-ghost" type="submit">Save officials</button>
      <p class="rp-hint" data-official-note>Every box is optional and an empty one
        shows nothing on everyleague.co — fill in whatever the graphic or the post
        actually says. Tap a name from the list and it becomes a link to that
        person's page. Clearing a box and saving removes that name.</p>
    </form>`;
}

/** Wire the six official comboboxes.
 *
 *  Deliberately not wirePlayerPicker: that one knows about goals, about which
 *  team the scorer is on, and about staging a name before the score exists.
 *  None of that is true here, and the half of it that would have to be
 *  disabled is more code than this whole function.
 */
function wireOfficialPickers(host) {
  host.querySelectorAll("[data-official]").forEach((wrap) => {
    const field = wrap.dataset.official;
    const kind = wrap.dataset.kind;
    const input = wrap.querySelector(`input[name="${field}"]`);
    const hidden = wrap.querySelector(`input[name="${field}_id"]`);
    const list = wrap.querySelector("[data-suggest]");
    const note = host.querySelector("[data-official-note]");
    if (!input || !hidden || !list) return;

    let timer = null;
    // Only the most recent search may paint: on a slow connection the answer
    // to "Nk" can arrive after the answer to "Nkhoma".
    let latest = 0;

    const close = () => {
      list.hidden = true;
      list.innerHTML = "";
      input.setAttribute("aria-expanded", "false");
    };
    wrap._closePicker = close;

    function choose(officialId, name) {
      hidden.value = officialId;
      input.value = name;
      close();
      if (note) {
        note.textContent = `${name} is identified — their name will link to `
          + "their own page. Save to keep it.";
        note.className = "rp-hint is-good";
      }
    }

    function paint(people, term) {
      const rows = people.map((o) => {
        const name = officialLabel(o);
        // Why this row is in the list: an alias hit is a spelling they used to
        // be filed under, and saying so is what makes it trustworthy.
        const hint = (o.matched && o.matched !== name)
          ? `also filed as ${o.matched}`
          : (o.known_as && o.full_name && o.known_as !== o.full_name
              ? o.full_name : "");
        return `<li role="option"><button type="button" class="rp-suggest-btn"
          data-official-id="${esc(o.official_id)}" data-name="${esc(name)}">
          <span>${esc(name)}</span>${hint ? `<em>${esc(hint)}</em>` : ""}</button></li>`;
      });
      const typed = term.trim();
      const exact = people.some(
        (o) => officialLabel(o).toLowerCase() === typed.toLowerCase());
      if (!exact) {
        rows.push(`<li role="option"><button type="button"
          class="rp-suggest-btn is-new" data-create="${esc(typed)}">
          <span>＋ Add “${esc(typed)}” as a new ${kind === "coach" ? "coach" : "referee"}</span>
          <em>only if they are not in the list above</em></button></li>`);
      }
      list.innerHTML = rows.join("");
      list.hidden = false;
      input.setAttribute("aria-expanded", "true");
    }

    input.addEventListener("input", () => {
      // The typed name no longer belongs to whoever was picked.
      hidden.value = "";
      clearTimeout(timer);
      const term = input.value;
      if (term.trim().length < 2) { close(); return; }
      timer = setTimeout(async () => {
        const mine = ++latest;
        const people = await searchOfficials(term, kind);
        if (mine !== latest) return;
        paint(people, term);
      }, 250);
    });

    input.addEventListener("focus", () => {
      if (!hidden.value && input.value.trim().length >= 2) {
        input.dispatchEvent(new Event("input"));
      }
    });

    list.addEventListener("click", async (event) => {
      const button = event.target.closest("button");
      if (!button) return;
      if (button.dataset.officialId) {
        choose(button.dataset.officialId, button.dataset.name);
        return;
      }
      const name = button.dataset.create;
      if (!name || button.disabled) return;
      button.disabled = true;
      button.querySelector("span").textContent = "Adding…";
      const { data, error } = await supabase.rpc("create_official", {
        p_full_name: name, p_kind: kind,
      });
      if (error) {
        button.disabled = false;
        close();
        // Rule 3: a failed lookup must never read as a failed entry.
        if (note) {
          note.textContent = "Could not add that name to the register — it "
            + "will still be saved on the match as plain text.";
          note.className = "rp-hint is-warn";
        }
        console.warn("[everyleague] create_official failed:", error);
        return;
      }
      const created = (data || [])[0];
      // create_official is idempotent on (name, kind), so this may be someone
      // who already existed under a spelling the search did not surface.
      choose(created.official_id, officialLabel(created));
    });
  });

  // A tap anywhere outside every wrap means "not that list". The listener
  // goes on the body wrapper, NOT on `host`: host survives every redraw while
  // its innerHTML is replaced, so a listener added there would be added again
  // on the next draw and again on the one after that.
  host.querySelector("[data-detail-body]")?.addEventListener("click", (event) => {
    host.querySelectorAll("[data-official]").forEach((wrap) => {
      if (!wrap.contains(event.target)) wrap._closePicker?.();
    });
  });
}


/** Remember which sections are open and which side each form is set to.
 *
 *  Every save redraws the whole detail block from fresh data, which is what
 *  keeps the lists honest — but a <details> rebuilt from HTML is a CLOSED
 *  <details>. Entering two scorers therefore meant: type, save, watch the
 *  section shut, re-open it, re-pick the team, type. This is that bug's fix,
 *  and it is a read of the live DOM rather than a flag set on click, so it
 *  cannot drift out of step with what is actually on screen. */
function captureDetailState(state) {
  state.open = state.open || {};
  view.querySelectorAll("[data-sec]").forEach((el) => {
    state.open[el.dataset.sec] = el.open;
  });
  state.pick = state.pick || {};
  view.querySelectorAll(".rp-side-pick input:checked").forEach((el) => {
    state.pick[el.name] = el.value;
  });
}

// ── A match report, staged ──────────────────────────────────────────────────
// #/import reads a club's report (extract.js "match_report") and the score
// publishes there like any other row; the rest of the report comes HERE,
// because this screen already has an editor for every part of it. Nothing is
// saved by arriving: the sheets are filled in, the scorers staged, the officials
// typed into their boxes, and the reporter checks them where they will edit
// them. The rules are match_report.js, which is tested; this is the drawing.

/** Who a printed name is on this side: a linked sheet row first, the squad
 *  second, "" when neither knows — findPerson's unique-or-nothing rule. */
function reportPerson(sides, teamId, raw) {
  const side = sides.find((s) => s.key === teamId);
  if (!side || !raw) return "";
  const row = mr.findPerson(raw, side.sheet.rows.filter((r) => r.player_id),
                            (r) => r.player_name);
  if (row) return row.player_id;
  return mr.findPerson(raw, (side.squad || []).filter((p) => p.player_id))
    ?.player_id || "";
}

/** Read the import and stage it onto this screen. Never throws: a report that
 *  cannot be read costs the reporter the shortcut, never the screen. */
async function stageReport(match, state, sides, teamName) {
  try {
    const { data, error } = await supabase.from("report_imports")
      .select("import_id,extracted,resolved,source_url")
      .eq("import_id", state.importId).limit(1);
    if (error) throw error;
    const row = (data || [])[0];
    if (!row) {
      return { failed: "That report could not be opened from this account, so "
        + "nothing from it was filled in." };
    }
    let found = mr.reportFor(row.extracted, row.resolved, match.match_id);
    // Read from this screen, the reporter has already said which match it is;
    // a team name the resolver has no alias for should not undo that. The
    // names then only have to say which way round it was printed.
    const only = (row.extracted?.results || []).length === 1
      ? row.extracted.results[0] : null;
    if (!found && only && row.extracted?.document_kind === "match_report") {
      const turn = mr.orientationByName(only, teamName(match.home_team_id),
                                        teamName(match.away_team_id));
      if (turn) found = { source: only, flipped: turn.flipped };
    }
    if (!found) {
      const read = only ? ` It is about ${only.home_team_raw} v ${only.away_team_raw}.` : "";
      return { failed: "That report does not look like it is about this match, "
        + `so nothing from it was filled in here.${read}` };
    }
    const { source, flipped } = found;
    const ctx = { homeTeamId: match.home_team_id, awayTeamId: match.away_team_id,
                  flipped, teamName };

    // ── Sheets: an empty side is filled; a saved one is only OFFERED ──
    // save_lineup replaces a whole side, so a saved sheet staying put until
    // the reporter taps "Replace" is this screen's conflict guard.
    const { sheets, unplaced } = mr.sheetsFromReport(source, ctx);
    // A pre-match report's FAM numbers link first, and exactly (0065); the
    // names below fill in whoever the site has no number for yet. A failed
    // lookup only means the names do all of it, as before.
    const numbers = Object.values(sheets).flat().map((r) => r.reg_no).filter(Boolean);
    if (numbers.length) {
      const { data: holders, error: famError } = await supabase.rpc("fam_players",
        { p_reg_nos: numbers });
      if (famError) console.warn("[everyleague] FAM lookup:", famError);
      else Object.values(sheets).forEach((rows) => prematch.linkByFam(rows, holders));
    }
    const staged = [];
    const replace = {};
    sides.forEach((side) => {
      const rows = sheets[side.key];
      if (!rows) return;
      mr.linkToSquad(rows, side.squad);
      if (side.sheet.rows.length) { replace[side.key] = rows; return; }
      side.sheet.rows = rows;
      side.sheet.adding = "unused_sub";
      staged.push(side.key);
      state.open[`sheet-${side.key}`] = true;
    });

    // ── The score, when this screen is the one that will publish it ──
    if (!state.published && source.status === "played"
        && Number.isInteger(source.home_score) && Number.isInteger(source.away_score)) {
      state.home = flipped ? source.away_score : source.home_score;
      state.away = flipped ? source.home_score : source.away_score;
      state.status = "played";
      state.refreshPublish?.();
    }

    // ── Goals: amend what is saved, add what is missing ──
    const score = {
      [match.home_team_id]: state.published ? match.home_goals : state.home,
      [match.away_team_id]: state.published ? match.away_goals : state.away,
    };
    const goals = mr.reconcileGoals(state.detail.goals, source.scorers, ctx, score);
    goals.add.forEach((g) => {
      g.player_id = reportPerson(sides, g.team_id, g.player_name);
      g.assist_player_id = reportPerson(sides, g.team_id, g.assist_raw);
    });
    if (!state.published) {
      // The publish button already saves staged scorers after the score; these
      // join that queue rather than inventing a second one.
      state.pendingGoals.push(...goals.add);
      goals.add = [];
    }
    if (goals.add.length || goals.amend.length) state.open.goals = true;

    // ── Officials: blank boxes only, identified where the name is exact ──
    const named = mr.officialsFromReport(source, ctx, state.detail.officials);
    const officials = {};
    await Promise.all(Object.entries(named).map(async ([column, name]) => {
      officials[column] = name;
      const kind = OFFICIAL_COACHES.includes(column) ? "coach" : "referee";
      const people = await searchOfficials(name, kind).catch(() => []);
      const exact = people.filter(
        (o) => officialLabel(o).toLowerCase() === name.toLowerCase());
      if (exact.length === 1) officials[`${column}_id`] = exact[0].official_id;
    }));
    if (Object.keys(named).length) state.open.officials = true;

    return { staged, replace, goals, officials,
             sourceUrl: (row.source_url || "").trim(),
             unplaced: unplaced.concat(goals.unplaced), done: {} };
  } catch (error) {
    console.warn("[everyleague] match report could not be staged:", error);
    return { failed: "The match report could not be loaded — "
      + "nothing from it was filled in. You can still enter everything here." };
  }
}

/** "Fill in from a match report", on the match's own screen.
 *
 *  THE MATCH COMES FIRST. A report sent to #/import has to be matched before
 *  anything else can happen, and a club report is the hardest thing to match:
 *  two clubs meet twice a season and its post date is not a match date the
 *  importer trusts, so it came back "these teams meet more than once" on a
 *  report whose match the reporter knew perfectly well. Here the reporter is
 *  already on it. Only the report pass runs (runReportOnly), and the resolver
 *  is asked only which way round the report printed the fixture.
 *
 *  What is typed lives in state.reportIn, so a redraw — any save below —
 *  does not lose it (rule 1). */
function reportInHtml(state) {
  const ri = state.reportIn || {};
  return `
    <p class="rp-hint" style="margin-top:0">The club's match report, a
      team-sheet graphic, the league's pre-match report (the PDF), or the text
      of any of them. The line-ups, substitutions, cards, assists and
      officials are filled in below for you to check — nothing is saved until
      you say so.</p>
    <label class="rp-label" for="ri-url">Link</label>
    <input class="rp-input" id="ri-url" type="url" inputmode="url" data-ri-url
           value="${esc(ri.url || "")}" placeholder="https://…"
           autocapitalize="off" autocorrect="off" spellcheck="false">
    <p class="rp-hint">A club's own website can usually be read from the link,
      and the link is added to this match's sources. Facebook cannot — paste
      the text or add a screenshot as well.</p>
    <label class="rp-label" for="ri-text">…or paste the text</label>
    <textarea class="rp-input rp-textarea" id="ri-text" data-ri-text rows="4"
              placeholder="Starting XI: …">${esc(ri.text || "")}</textarea>
    <label class="rp-label" for="ri-file">…or a screenshot or PDF</label>
    <input class="rp-input" id="ri-file" type="file" data-ri-file
           accept="image/jpeg,image/png,image/webp,application/pdf">
    ${ri.preview ? `<img class="rp-imp-preview" src="${esc(ri.preview)}" alt="">` : ""}
    ${ri.file && isPdf(ri.file) ? `<p class="rp-hint">${esc(ri.file.name || "PDF")} ·
      ${Math.max(1, Math.round(ri.file.size / 1024))} KB</p>` : ""}
    ${ri.note ? `<p class="rp-hint is-warn">${esc(ri.note)}</p>` : ""}
    <button class="rp-btn" type="button" data-ri-read>Read the report</button>`;
}

function wireReportIn(host, match, state) {
  const button = host.querySelector("[data-ri-read]");
  if (!button) return;
  state.reportIn = state.reportIn || {};
  const ri = state.reportIn;
  const urlEl = host.querySelector("[data-ri-url]");
  const textEl = host.querySelector("[data-ri-text]");
  urlEl.addEventListener("input", () => { ri.url = urlEl.value; });
  textEl.addEventListener("input", () => { ri.text = textEl.value; });
  host.querySelector("[data-ri-file]").addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      // A PDF goes as it is: there is nothing to shrink, and its text is the
      // whole point of sending it rather than a screenshot.
      if (isPdf(file)) {
        if (file.size > PDF_MAX_BYTES) throw new Error("too big");
        ri.file = file;
        ri.preview = "";
      } else {
        ri.file = await shrinkImage(file);
        ri.preview = URL.createObjectURL(ri.file);
      }
      ri.note = "";
    } catch {
      ri.file = null; ri.preview = "";
      ri.note = isPdf(file) ? "That PDF is over 10 MB — send a screenshot instead."
        : "That file is not a photo I can read. Try a JPG or PNG.";
    }
    state.open["report-in"] = true;
    drawDetail(match, state, { local: true });
  });

  button.addEventListener("click", async () => {
    if (button.disabled) return;                  // rule 2
    const url = (ri.url || "").trim();
    const text = (ri.text || "").trim();
    if (!url && !text && !ri.file) {
      flash("Add a link, some text or a screenshot.", "warn");
      return;
    }
    clearFlash();
    button.disabled = true;
    button.textContent = "Reading the report… (up to a minute)";
    const stop = (note, kind = "warn") => {
      ri.note = note;
      button.disabled = false;
      button.textContent = "Read the report";
      state.open["report-in"] = true;
      drawDetail(match, state, { local: true });
      if (kind === "error") flash(note, "error");
    };

    let importId = "";
    try {
      importId = await createImport({ file: ri.file, url, text });
    } catch (error) {
      stop(humanError(error), "error");
      return;
    }
    const { payload, reason, error } = await extractImport(importId, "match_report");
    if (error) { stop(humanError(error), "error"); return; }
    if (reason) {
      stop(reason === "import_disabled"
        ? "Reading reports is not switched on yet."
        : "I could not read that one. Everything below can still be typed in.");
      return;
    }
    if (payload?.error) {
      stop(payload.message || "I could not read that one.");
      return;
    }
    // Which way round the report printed the match. Best effort: a report
    // the resolver cannot place still stages by its team names (stageReport).
    await supabase.rpc("resolve_and_save_import", { p_import_id: importId })
      .then(({ error: e }) => {
        if (e) console.warn("[everyleague] report not resolved:", e);
      });
    state.importId = importId;
    state.report = null;
    state.reportIn = {};
    state.detail = null;
    await drawDetail(match, state);
    view.querySelector("[data-report]")?.scrollIntoView({ block: "start" });
  });
}

/** The panel at the top of the detail block: what arrived, what could not
 *  be placed, and one button for all of it. */
function reportBannerHtml(report, teamName, sides, state) {
  if (report.failed) {
    return `<p class="rp-hint is-warn" style="margin-top:0">${esc(report.failed)}</p>`;
  }
  const lines = [];
  report.staged.filter((key) => !report.done[`sheet-${key}`]).forEach((key) => {
    const rows = sides.find((s) => s.key === key)?.sheet.rows || [];
    const cards = rows.filter((r) => r.yellow_card || r.yellow_red_card
      || r.red_card).length;
    const subs = rows.filter((r) => r.role === "sub_on").length;
    const unlinked = rows.filter((r) => !r.player_id).length;
    lines.push(`<li><span>${esc(teamName(key))} team sheet
      <em>${rows.length} players · ${subs} substitution${subs === 1 ? "" : "s"}
        · ${cards} card${cards === 1 ? "" : "s"}${unlinked
          ? ` · ${unlinked} not linked to a player yet` : ""}</em></span></li>`);
  });
  // Outside the list, not in a row of it: .rp-btn is width:100%, and a list
  // row is a name and a × side by side (0053's first layout bug).
  const offers = Object.entries(report.replace).map(([key, rows]) => {
    const saved = sides.find((s) => s.key === key)?.sheet.rows.length || 0;
    return `<p class="rp-hint">${esc(teamName(key))} already has a saved sheet
        of ${saved}. The report has its own, with ${rows.length} players —
        nothing changes unless you replace it.</p>
      <button class="rp-btn is-ghost" type="button" data-report-replace="${esc(key)}"
        >Use the report's ${esc(teamName(key))} sheet instead</button>`;
  }).join("");
  if (!report.done.amend) {
    report.goals.amend.forEach((a) => {
      const bits = [];
      if (a.assist_raw) bits.push(`assist ${a.assist_raw}`);
      if (a.minute) bits.push(`${a.minute}'`);
      if (a.goal_type) bits.push(a.goal_type.replace("_", " "));
      lines.push(`<li><span>${esc(a.scorer)}'s goal
        <em>adds ${esc(bits.join(" · "))}</em></span></li>`);
    });
  }
  if (!report.done.add) {
    report.goals.add.forEach((g) => lines.push(`<li><span>${esc(g.player_name)}
      <em>new scorer for ${esc(teamName(g.team_id))}${g.minute
        ? ` · ${esc(g.minute)}'` : ""}</em></span></li>`));
  }
  const waiting = (state.pendingGoals || []).length;
  if (waiting && !state.published) {
    lines.push(`<li><span>${waiting} scorer${waiting === 1 ? "" : "s"}
      <em>saved by the Publish button above, with the score</em></span></li>`);
  }
  const officials = OFFICIAL_KEYS.filter((k) => report.officials[k]).length;
  if (officials && !report.done.officials) {
    lines.push(`<li><span>${officials} official${officials === 1 ? "" : "s"}
      and coaches <em>in their boxes below, where they were empty</em></span></li>`);
  }
  if (report.sourceUrl && !report.done.source) {
    lines.push(`<li><span>Source <em>${esc(report.sourceUrl)} — added to this
      match's sources, beside any already there</em></span></li>`);
  }
  const pending = report.staged.some((k) => !report.done[`sheet-${k}`])
    || (!report.done.amend && report.goals.amend.length)
    || (!report.done.add && report.goals.add.length)
    || (!report.done.officials && officials)
    // Parts saved by their own buttons still leave the link to be listed.
    || (report.sourceUrl && !report.done.source);
  return `
    <section class="rp-imp-report" data-report>
      <p class="rp-imp-report-head">From the match report</p>
      ${lines.length ? `<ul class="rp-list">${lines.join("")}</ul>`
        : offers ? "" : '<p class="rp-hint">Everything from the report is saved.</p>'}
      ${offers}
      ${report.unplaced.length ? `
        <p class="rp-hint is-warn">Not recorded:</p>
        <ul class="rp-imp-unplaced">${report.unplaced
          .map((u) => `<li>${esc(u)}</li>`).join("")}</ul>` : ""}
      ${pending ? `
        <button class="rp-btn" type="button" data-report-save>Save everything
          from the report</button>
        <p class="rp-hint">Check the sheets below first — anything you change
          there is what gets saved. Each part saves on its own, so one that
          fails keeps everything you typed in it.</p>` : ""}
    </section>`;
}

/** Wire the report panel's two buttons. */
function wireReport(host, match, state, sides, teamName) {
  const report = state.report;
  if (!report || report.failed) return;

  host.querySelectorAll("[data-report-replace]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.reportReplace;
      const side = sides.find((s) => s.key === key);
      if (!side || !report.replace[key]) return;
      side.sheet.rows = report.replace[key];
      side.sheet.adding = "unused_sub";
      delete report.replace[key];
      report.staged.push(key);
      state.open[`sheet-${key}`] = true;
      // Nothing left the phone: the saved sheet is still the saved sheet
      // until this side's Save (or Save everything) is tapped.
      drawDetail(match, state, { local: true });
    });
  });

  host.querySelector("[data-report-save]")?.addEventListener("click", async (e) => {
    const button = e.currentTarget;
    if (button.disabled) return;                  // rule 2: never twice
    clearFlash();
    button.disabled = true;
    button.textContent = "Saving…";
    const failures = [];
    const notes = [];
    let wrote = false;

    // 1. Sheets first: the assists below are looked up on them.
    for (const key of report.staged) {
      if (report.done[`sheet-${key}`]) continue;
      const side = sides.find((s) => s.key === key);
      if (!side) continue;
      const problems = mr.sheetProblems(side.sheet.rows);
      if (problems.length) {
        failures.push(`${teamName(key)}: ${problems[0]}`);
        continue;
      }
      const famNote = await registerFamNumbers(side.sheet);
      if (famNote) notes.push(`${teamName(key)}: ${famNote}`);
      const { error } = await supabase.rpc("save_lineup", {
        p_match_id: match.match_id, p_team_id: key,
        p_rows: sheetPayload(side.sheet.rows),
      });
      if (error) { failures.push(`${teamName(key)}: ${humanError(error)}`); continue; }
      report.done[`sheet-${key}`] = true;
      wrote = true;
    }

    // 2. What the saved goals are missing (0054). An assist is an id or
    //    nothing — goals have no column for a name that matched nobody.
    if (!report.done.amend && report.goals.amend.length) {
      const rows = [];
      report.goals.amend.forEach((a) => {
        const assist = a.assist_raw ? reportPerson(sides, a.team_id, a.assist_raw) : "";
        if (a.assist_raw && !assist) {
          failures.push(`${a.assist_raw}'s assist needs ${a.assist_raw} linked `
            + "to a player on the team sheet first.");
        }
        if (assist || a.minute || a.goal_type) {
          rows.push({ goal_id: a.goal_id, assist_player_id: assist,
                      minute: a.minute || "", goal_type: a.goal_type || "" });
        }
      });
      if (rows.length) {
        const { data, error } = await supabase.rpc("amend_match_goals", {
          p_match_id: match.match_id, p_amendments: rows,
        });
        if (error) {
          failures.push(humanError(error));
        } else {
          (data || []).filter((r) => !r.ok).forEach((r) => failures.push(r.message));
          if ((data || []).some((r) => r.ok)) wrote = true;
          report.done.amend = true;
        }
      }
    }

    // 3. Scorers the match does not have yet — one at a time, in order, for
    //    flushPendingGoals' reasons.
    if (!report.done.add && report.goals.add.length) {
      const stuck = [];
      for (const g of report.goals.add) {
        g.assist_player_id = g.assist_player_id
          || reportPerson(sides, g.team_id, g.assist_raw);
        g.player_id = g.player_id || reportPerson(sides, g.team_id, g.player_name);
        const error = await saveGoal(match, g);
        if (error) { stuck.push(g); failures.push(`${g.player_name}: ${humanError(error)}`); }
        else wrote = true;
      }
      report.goals.add = stuck;
      if (!stuck.length) report.done.add = true;
    }

    // 4. Officials, from the form — what is in the boxes is what the reporter
    //    has seen, and set_match_officials writes all twelve columns at once.
    const form = host.querySelector("[data-officials-form]");
    if (!report.done.officials && form
        && OFFICIAL_KEYS.some((k) => report.officials[k])) {
      const args = { p_match_id: match.match_id };
      OFFICIAL_KEYS.forEach((key) => {
        args[`p_${key}`] = form[key].value.trim();
        args[`p_${key}_id`] = form[`${key}_id`].value.trim();
      });
      const { error } = await supabase.rpc("set_match_officials", args);
      if (error) failures.push(humanError(error));
      else { report.done.officials = true; wrote = true; }
    }

    // 5. The report's link joins the match's sources (0055) — appended, never
    //    replacing the score's own. Only once something from it was saved: a
    //    source is a claim that this match's data came from there.
    const savedAny = wrote || Object.values(report.done).some(Boolean);
    if (savedAny && report.sourceUrl && !report.done.source) {
      const { data, error } = await supabase.rpc("add_match_source", {
        p_match_id: match.match_id, p_source: report.sourceUrl,
      });
      if (error) {
        failures.push(`The link was not added to the sources: ${humanError(error)}`);
      } else {
        report.done.source = true;
        // The score's source box edits the whole column. If it still shows
        // what was saved, it is brought up to date, or the next publish would
        // write the old list back over this one. If the reporter has typed in
        // it, their words stand.
        const box = view.querySelector("[data-source]");
        if (box && box.value.trim() === (match.source_ref || "").trim()) {
          box.value = data || "";
          state.source = data || "";
        }
        match.source_ref = data || "";
      }
    }

    if (wrote) {
      requestRebuild();
      supabase.rpc("set_import_outcome", {
        p_import_id: state.importId, p_status: "published",
      }).then(({ error }) => {
        if (error) console.warn("[everyleague] import not closed:", error);
      });
    }
    // Saved sheets are re-read (save_lineup derives each starter's Off'); one
    // that failed keeps its state, which is rule 1.
    report.staged.forEach((key) => {
      if (report.done[`sheet-${key}`]) delete state.sheets[key];
    });
    state.detail = null;
    await drawDetail(match, state);
    const told = notes.length ? ` ${notes.join(" ")}` : "";
    flash(failures.length
      ? `Saved what could be. ${failures.join(" ")}${told}`
      : `Saved everything from the report.${told} The site updates in a few minutes.`,
      failures.length ? "warn" : "ok", notes.length ? 12000 : 8000);
  });
}

/** Redraw the optional-detail block.
 *
 *  `local` means "nothing on the server changed" — staging a scorer, or
 *  removing one that was never saved. Those only move client state, and on the
 *  connection this app is written for, four round trips to redraw a list the
 *  phone just edited itself is the slowest thing on the screen. Every path
 *  that DOES touch the database still refetches, because that is what keeps
 *  the lists honest about what actually saved. */
async function drawDetail(match, state, { local = false } = {}) {
  const host = view.querySelector("[data-detail]");
  if (!host) return;

  // Read the screen BEFORE the queries below replace it: after the await the
  // reporter may already have collapsed something, and this has to record what
  // they last did, not what the page looked like when it finally answered.
  captureDetailState(state);
  const open = state.open || {};
  const pick = state.pick || {};

  const teamName = (id) => id === match.home_team_id
    ? (match.home?.display_name || id) : (match.away?.display_name || id);

  if (!local || !state.detail) {
    const [goalsRes, lineupRes, mediaRes, officialsRes] = await Promise.all([
      supabase.from("goals")
        .select("goal_id,team_id,reported_player_name,minute,goal_type,player_id,assist_player_id")
        .eq("match_id", match.match_id).order("ord"),
      // The player's own name rides along: a sheet row keeps the name as it
      // was typed ("Hermas"), and a rename on #/players must reach this
      // screen the way it reaches every page (canonicalSheetNames).
      supabase.from("lineups").select("*,players(full_name,known_as)")
        .eq("match_id", match.match_id).order("ord"),
      supabase.from("match_media").select("*")
        .eq("match_id", match.match_id).order("created_at"),
      // The officials AND the reporter's private notes (0025), which ride
      // along because they are columns on the same row and this is already
      // the one query that reads them.
      //
      // Its own query rather than six more columns on MATCH_FIELDS: that
      // constant is also the home screen's fixture list, and a phone loading
      // eighty fixtures should not be carrying eighty referees it will not
      // show. Separate also means that on a phone running this file before
      // 0023 reaches the database, the failure is an empty officials panel
      // and not a match screen with no scorers on it.
      supabase.from("matches").select(`${OFFICIAL_COLUMNS},notes`)
        .eq("match_id", match.match_id).limit(1),
    ]);
    state.detail = {
      goals: goalsRes.data || [],
      lineup: canonicalSheetNames(lineupRes.data || []),
      media: mediaRes.data || [],
      officials: (officialsRes.data || [])[0] || {},
    };
  }

  const { goals, lineup, media, officials } = state.detail;
  const scored = match.home_goals != null;

  // One team sheet per side, each with the squad that side has already
  // fielded. Both squads are fetched together and cached, so opening the
  // second sheet costs nothing.
  const sides = [
    { key: match.home_team_id, teamName: teamName(match.home_team_id) },
    { key: match.away_team_id, teamName: teamName(match.away_team_id) },
  ];
  const squads = await Promise.all(sides.map((side) => clubSquad(side.key)));
  sides.forEach((side, i) => {
    side.squad = squads[i];
    side.sheet = sheetState(state, side.key,
      lineup.filter((r) => r.team_id === side.key));
  });

  // Once per visit: after this the report lives in the editors' own state
  // (state.sheets, state.pendingGoals) and in state.report, and a refetch of
  // what is saved does not re-stage it over what the reporter has since done.
  if (state.importId && !state.report) {
    state.report = await stageReport(match, state, sides, teamName);
  }
  const report = state.report && !state.report.failed ? state.report : null;
  if (state.walk && state.walk.next === undefined && !state.walk.failed) {
    await loadWalkNext(state.walk, match);
  }
  // Staged officials show IN the form until they are saved, so the reporter
  // checks them where they will edit them. Only blank columns were staged.
  const shownOfficials = report && !report.done.officials
    ? { ...officials, ...report.officials } : officials;

  // A goal names its scorer twice over: reported_player_name is what someone
  // typed, and player_id is who that turned out to be. The list shows the
  // typed name — it is the one a reporter recognises — and marks whether it
  // reached a player page or is still just a name.
  const goalList = goals.map((g) => {
    const identified = g.player_id && g.player_id !== UNKNOWN_PLAYER;
    return `
    <li><span>${esc(g.reported_player_name || "Unknown")}
      <em>${esc(teamName(g.team_id))}${g.minute ? " · " + esc(g.minute) + "'" : ""}
        · ${identified ? "in the scorer table" : "name only"}</em></span>
      <button class="rp-x" type="button" data-del-goal="${esc(g.goal_id)}"
              aria-label="Remove ${esc(g.reported_player_name)}">&times;</button></li>`;
  }).join("");

  // Scorers typed before the score exists. They are shown in the same list as
  // saved ones — a reporter who has entered four names wants to see four
  // names — but marked as not yet saved, because until publish they exist
  // only on this phone.
  const stagedList = (state.pendingGoals || []).map((g, i) => `
    <li><span>${esc(g.player_name)}
      <em>${esc(teamName(g.team_id))}${g.minute ? " · " + esc(g.minute) + "'" : ""}
        · saves when you publish</em></span>
      <button class="rp-x" type="button" data-del-staged="${i}"
              aria-label="Remove ${esc(g.player_name)}">&times;</button></li>`).join("");

  const goalForm = `
    <form data-goal-form autocomplete="off">
      ${sideButtons(match, "goal-team", pick["goal-team"])}
      <div class="rp-pick" data-pick="player">
        <input class="rp-input" name="player" placeholder="Scorer's name" required
               autocomplete="off" autocapitalize="words" role="combobox"
               aria-expanded="false" aria-autocomplete="list"
               aria-controls="rp-player-list">
        <input type="hidden" name="player_id" value="">
        <ul class="rp-suggest" id="rp-player-list" role="listbox" data-suggest hidden></ul>
      </div>
      <p class="rp-hint" data-pick-note="player">Start typing and pick the player, so the
        goal counts towards their record and the league's top scorers.</p>
      <div class="rp-pick" data-pick="assist">
        <input class="rp-input" name="assist" placeholder="Assisted by (optional)"
               autocomplete="off" autocapitalize="words" role="combobox"
               aria-expanded="false" aria-autocomplete="list"
               aria-controls="rp-assist-list">
        <input type="hidden" name="assist_id" value="">
        <ul class="rp-suggest" id="rp-assist-list" role="listbox" data-suggest hidden></ul>
      </div>
      <p class="rp-hint" data-pick-note="assist">Leave blank if nobody set it up,
        or if you are not sure who did. An assist has to be picked from the list
        — there is nowhere to keep a name that matches no player.</p>
      <div class="rp-row">
        <input class="rp-input" name="minute" placeholder="Min" inputmode="numeric">
        <select class="rp-input" name="type">
          <option value="">Goal</option>
          <option value="penalty">Penalty</option>
          <option value="own_goal">Own goal</option>
          <option value="header">Header</option>
          <option value="free_kick">Free kick</option>
        </select>
      </div>
      <button class="rp-btn is-ghost" type="submit">Add scorer</button>
      <p class="rp-hint">${scored
        ? "Scorers show under the result on everyleague.co. Add one at a time — this stays open for the next."
        : "Add them now and they publish together with the score — one button, one go."}</p>
    </form>`;

  // Everything is inside one wrapper, and the delegated listener below goes on
  // THAT rather than on `host`. `host` survives every redraw while its
  // innerHTML is replaced, so a listener added to it would be added again on
  // the next draw — and one of these handlers splices a staged scorer out of
  // local state, which a duplicate would do twice. Redrawing is now what
  // happens on every tap of a squad name, so this stopped being theoretical.
  host.innerHTML = `
    <div data-detail-body>
    ${walkBarHtml(state.walk, match, teamName,
                  lineup.some((r) => r.team_id === state.walk?.team))}
    <h2 class="rp-field-head">Match detail <span class="rp-optional">optional</span></h2>
    ${state.report ? reportBannerHtml(state.report, teamName, sides, state) : ""}
    ${!state.report || state.report.failed
      ? section("report-in", "Fill in from a match report", 0,
                reportInHtml(state), open["report-in"]) : ""}

    ${section("goals", "Goalscorers",
      goals.length + (state.pendingGoals || []).length,
      `<ul class="rp-list">${goalList}${stagedList}</ul>${goalForm}`, open.goals)}

    ${sides.map((side) => section(
      `sheet-${side.key}`, `${side.teamName} team sheet`, side.sheet.rows.length,
      sheetHtml(side), open[`sheet-${side.key}`])).join("")}
    ${context.isAdmin && lineup.length ? `<p class="rp-hint"><a
      href="#/graphics?type=lineups&match=${esc(match.match_id)}"
      >Line-up graphics from these sheets &rarr;</a></p>` : ""}
    ${context.isAdmin ? `<p class="rp-hint"><a
      href="#/graphics?type=compare&match=${esc(match.match_id)}"
      >Comparison and form graphics &rarr;</a></p>` : ""}

    ${section("officials", "Officials and coaches",
      OFFICIAL_ROLES.filter(([key]) => officials[key]).length,
      officialsForm(match, shownOfficials), open.officials)}

    ${section("photo", "Photos", media.length, `
      <ul class="rp-list">${media.map((m) => `
        <li><span>${esc(m.caption || "Photo")}
          <em>${Math.round((m.byte_size || 0) / 1024)} KB</em></span>
          <button class="rp-x" type="button" data-del-media="${esc(m.id)}"
                  data-path="${esc(m.storage_path)}" aria-label="Remove photo">&times;</button></li>`).join("")}</ul>
      <form data-photo-form>
        <input class="rp-input" type="file" name="photo" accept="image/jpeg,image/png,image/webp">
        <input class="rp-input" name="caption" placeholder="Caption (optional)"
               autocomplete="off">
        <button class="rp-btn is-ghost" type="submit">Upload photo</button>
        <p class="rp-hint" data-upload-note>Large photos are shrunk on the phone
          before sending, so this works on a slow connection.</p>
      </form>`, open.photo)}

    ${section("notes", "Notes", officials.notes ? 1 : 0, `
      <form data-notes-form>
        <textarea class="rp-input rp-textarea" name="notes" rows="4"
                  maxlength="4000" autocapitalize="sentences"
                  placeholder="Anything you are not sure about, or want to check later"
                  >${esc(officials.notes || "")}</textarea>
        <button class="rp-btn is-ghost" type="submit">Save notes</button>
        <p class="rp-hint">Only reporters see this — it is never shown on
          everyleague.co and it is not in the public data files. Somewhere to
          write down that the second goal might be Phiri, or that the graphic
          lists twelve names. Clearing the box and saving deletes it.</p>
      </form>`, open.notes)}
    </div>`;

  wireDetail(match, state, goals, sides);
}

/** Run an action with a button locked, then redraw. Never throws at the caller. */
async function detailAction(button, busyLabel, fn, match, state) {
  if (button.disabled) return;                    // no double submits
  const original = button.textContent;
  button.disabled = true;
  button.textContent = busyLabel;
  try {
    const error = await fn();
    if (error) { flash(humanError(error), "error"); return; }
    flash("Saved.", "ok", 2500);
    await drawDetail(match, state);
  } catch (err) {
    flash(humanError(err), "error");
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

/** Wire every player combobox on the screen.
 *
 *  There is more than one now: the scorer, and beside it whoever assisted. A
 *  wrap names its own fields through data-pick="<name>", so the two cannot
 *  read each other's input, and each carries its own note element. */
function wirePlayerPickers(host, match) {
  host.querySelectorAll("[data-pick]").forEach((wrap) => wirePlayerPicker(wrap, host, match));
  // A tap anywhere outside EVERY wrap means "not that list". One listener for
  // the screen rather than one per picker (see start()).
  dismissPicker = (event) => {
    host.querySelectorAll("[data-pick]").forEach((wrap) => {
      if (!wrap.contains(event.target)) wrap._closePicker?.();
    });
  };
}

/** The scorer combobox: search as you type, tap to identify, or add a player.
 *
 *  The hidden player_id field is the output. Everything else here exists to
 *  fill it in, and to be honest on screen about whether it is filled — a
 *  reporter should never have to guess whether the goal they just entered
 *  reached the scorer table. */
function wirePlayerPicker(wrap, host, match) {
  const field = wrap.dataset.pick || "player";
  const input = wrap.querySelector(`input[name="${field}"]`);
  const hidden = wrap.querySelector(`input[name="${field}_id"]`);
  const list = wrap.querySelector("[data-suggest]");
  const note = wrap.parentElement.querySelector(`[data-pick-note="${field}"]`)
    || host.querySelector("[data-pick-note]");
  if (!input || !hidden || !list || !note) return;
  const defaultNote = note.textContent;

  let timer = null;
  // Only the most recent search may paint. On a slow connection the answer to
  // "Th" can easily arrive after the answer to "Thandiwe", and a list that
  // rewinds under a moving finger is worse than no list.
  let latest = 0;

  const close = () => {
    list.hidden = true;
    list.innerHTML = "";
    input.setAttribute("aria-expanded", "false");
  };

  function setNote(text, kind) {
    note.textContent = text;
    note.className = kind ? `rp-hint is-${kind}` : "rp-hint";
  }

  function choose(playerId, name) {
    hidden.value = playerId;
    input.value = name;
    close();
    // Which record. Both boxes on this form resolve a name to a player and
    // both said "this goal counts towards their record", so picking an
    // assister told the reporter their goal tally had gone up — the one thing
    // an assist is not. The note is the only feedback either box gives, so it
    // has to be about the field it belongs to.
    setNote(field === "assist"
      ? `${name} is identified — the assist counts towards their record.`
      : `${name} is identified — this goal counts towards their record.`,
      "good");
  }

  // Read by the one document listener wirePlayerPickers installs.
  wrap._closePicker = close;

  function render(players, term) {
    const rows = players.map((p) => {
      const name = playerLabel(p);
      const hint = playerHint(p);
      // A player already named for one of THESE two teams is almost always the
      // one meant, so the club reads in the accent colour rather than grey.
      // The rows are sorted on the same fact; the colour is what makes the
      // sort legible instead of merely lucky.
      const here = playsHere(p, match);
      return `<li role="option"><button type="button" class="rp-suggest-btn"
        data-player="${esc(p.player_id)}" data-name="${esc(name)}">
        <span>${esc(name)}</span>${hint
          ? `<em${here ? ' class="is-here"' : ""}>${esc(hint)}</em>` : ""}</button></li>`;
    });

    // TWO DIFFERENT BUTTONS, BECAUSE THEY ARE TWO DIFFERENT CLAIMS.
    //
    // With no exact match, "add a new player" is the ordinary end of the list
    // and create_player's idempotence is the safety net under it: a name that
    // ranked too low to be shown is still found rather than cloned.
    //
    // With an exact match the old code offered nothing at all, on the
    // reasoning that a reporter looking straight at "Gift Phiri" must not be
    // invited to create a second one. That reasoning held right up until the
    // second Gift Phiri turned out to exist — and then it left the reporter
    // with no move but to save the goal unlinked, which is what the U20
    // scorer table now shows. So the offer is made, and it is a different
    // offer: it says SECOND, it says check the club, and it forces the insert
    // past the idempotence that would otherwise hand back the first one.
    const typed = term.trim();
    const exact = players.filter(
      (p) => playerLabel(p).toLowerCase() === typed.toLowerCase());
    if (!exact.length) {
      rows.push(`<li role="option"><button type="button"
        class="rp-suggest-btn is-new" data-create="${esc(typed)}">
        <span>＋ Add “${esc(typed)}” as a new player</span>
        <em>only if they are not in the list above</em></button></li>`);
    } else {
      rows.push(`<li role="option"><button type="button"
        class="rp-suggest-btn is-new" data-create="${esc(typed)}" data-force="1">
        <span>＋ Add a second “${esc(typed)}”</span>
        <em>a different person — check the club above first</em></button></li>`);
    }
    list.innerHTML = rows.join("");
    list.hidden = false;
    input.setAttribute("aria-expanded", "true");
  }

  input.addEventListener("input", () => {
    // The typed name no longer belongs to whoever was picked.
    hidden.value = "";
    setNote(defaultNote);
    clearTimeout(timer);
    const term = input.value;
    if (term.trim().length < 2) { close(); return; }
    // Long enough that a two-finger typist does not fire a query per letter,
    // short enough to feel like it is keeping up.
    timer = setTimeout(async () => {
      const mine = ++latest;
      try {
        const players = await searchPlayers(term);
        if (mine !== latest) return;
        // Familiar faces first: someone already named for one of these two
        // teams is far more likely to be the person meant. A stable sort, so
        // search_players' own ranking still decides the order within each half.
        players.sort((a, b) =>
          Number(playsHere(b, match)) - Number(playsHere(a, match)));
        render(players, term);
      } catch (err) {
        if (mine !== latest) return;
        // Rule 3, and the reason the picker is optional: a failed lookup must
        // not read as a failed entry. The name they typed still saves.
        close();
        setNote("Could not search players just now — the name you typed will "
                + "still be saved with the goal.", "warn");
      }
    }, 250);
  });

  input.addEventListener("focus", () => {
    if (!hidden.value && input.value.trim().length >= 2) {
      input.dispatchEvent(new Event("input"));
    }
  });

  list.addEventListener("click", async (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    if (button.dataset.player) {
      choose(button.dataset.player, button.dataset.name);
      return;
    }
    const name = button.dataset.create;
    if (!name || button.disabled) return;
    const force = button.dataset.force === "1";
    button.disabled = true;
    button.querySelector("span").textContent = "Adding…";
    const { data, error } = await supabase.rpc("create_player", {
      p_full_name: name, p_force: force,
    });
    if (error) {
      button.disabled = false;
      close();
      setNote("Could not add that player — the name will still be saved with "
              + "the goal.", "warn");
      console.warn("[everyleague] create_player failed:", error);
      return;
    }
    const created = (data || [])[0];
    // Without force, create_player is idempotent on the name, so this may be a
    // player who already existed under a spelling the search did not surface.
    // With it, it is always a new row and always a deliberate one.
    choose(created.player_id, playerLabel(created));
  });

}

function wireDetail(match, state, goals, sides) {
  const host = view.querySelector("[data-detail]");
  const pick = (name) =>
    host.querySelector(`input[name="${name}"]:checked`)?.value;
  const reporterId = context.reporter?.reporter_id;
  const teamName = (id) => id === match.home_team_id
    ? (match.home?.display_name || id) : (match.away?.display_name || id);

  wirePlayerPickers(host, match);
  wireOfficialPickers(host);
  // The officials boxes now exist (and may hold a report's staged names), so
  // what the publish button promises — and whether it asks — can be known.
  state.refreshPublish?.();
  wireReport(host, match, state, sides || [], teamName);
  wireReportIn(host, match, state);

  // ADDING A SCORER MEANS TWO DIFFERENT THINGS, DEPENDING ON ONE FACT.
  //
  // Before the score is published there is no goal for a scorer to belong to —
  // submit_match_goal refuses, and it is right to, because validate.py check 5
  // rejects goal rows on a match with no score. So the name is STAGED on the
  // phone and saved by the publish that creates the goals it needs. One
  // button: "Publish 2–0 FT + 2 scorers".
  //
  // Afterwards the goals exist, so a scorer saves the moment it is added, as
  // it always has. That is the right behaviour for editing a published result
  // and there was no reason to change it.
  host.querySelector("[data-goal-form]")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const f = e.target;
    const teamId = pick("goal-team");
    const playerName = f.player.value.trim();
    if (!playerName) { flash("Type the scorer's name first.", "warn"); return; }

    // Said here as well as in the RPC so the reporter is told while the score
    // is still on screen and editable, rather than by a rejection.
    const allowed = scoreFor(match, state, teamId);
    if (goalsNamedFor(goals, state, teamId) >= allowed) {
      flash(allowed === 0
        ? `${teamName(teamId)} did not score in this match.`
        // grid.possessive, because "Mighty Wanderers's" is what a bare 's
        // gives on most club names in this country. Same sentence as the
        // matchday grid's, from the same function, deliberately.
        : `All ${allowed} of ${grid.possessive(teamName(teamId))} goals `
          + "already have a scorer.",
        "warn");
      return;
    }

    const entry = {
      team_id: teamId,
      player_name: playerName,
      player_id: f.player_id.value,
      assist_player_id: f.assist_id.value,
      minute: f.minute.value.trim(),
      goal_type: f.type.value,
    };

    if (!state.published) {
      state.pendingGoals.push(entry);
      // The publish button names what it is about to do, so it has to be
      // redrawn as well as the list. Nothing left the phone, hence local.
      drawDetail(match, state, { local: true });
      state.refreshPublish?.();
      flash("Added — it saves when you publish.", "ok", 2500);
      return;
    }

    detailAction(f.querySelector('button[type="submit"]'), "Adding…", async () => {
      const error = await saveGoal(match, entry);
      if (!error) {
        // Unlike a card or a line-up, a scorer is rendered on the public site,
        // so it is worth a build the same way a score is.
        requestRebuild();
      }
      return error;
    }, match, state);
  });

  wireSheets(host, (sides || []).map((side) => ({
    key: side.key, teamName: side.teamName, sheet: side.sheet, squad: side.squad,
    save: async (rows) => (await supabase.rpc("save_lineup", {
      p_match_id: match.match_id, p_team_id: side.key, p_rows: rows,
    })).error,
    saved: () => {
      // A staged report sheet saved by its own button is as saved as one
      // saved by the report panel's, and the panel must stop offering it.
      if (state.report?.done) state.report.done[`sheet-${side.key}`] = true;
      // Re-read after a save: save_lineup derives each starter's minute_off
      // from the substitutions, so what came back is not quite what went up.
      state.detail = null;
      delete state.sheets[side.key];
      drawDetail(match, state);
    },
  })), () => drawDetail(match, state, { local: true }));

  host.querySelector("[data-walk-skip]")?.addEventListener("click", (e) => {
    skipInWalk(match.match_id);
    location.hash = e.currentTarget.dataset.walkHref;
  });
  // Once per visit, the sheet this walk is about is brought into view — it is
  // below the score and the scorers, and it is the only thing to do here.
  if (state.walk && !state.walk.scrolled) {
    state.walk.scrolled = true;
    host.querySelector(`[data-sec="sheet-${CSS.escape(state.walk.team)}"]`)
      ?.scrollIntoView({ block: "start" });
  }

  host.querySelector("[data-officials-form]")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const f = e.target;
    detailAction(f.querySelector('button[type="submit"]'), "Saving…", async () => {
      const args = { p_match_id: match.match_id };
      // Name and id together, every box, every save. A box whose name was
      // typed and never tapped sends a blank id and saves as plain text —
      // which is the state almost every referee on this site is in.
      OFFICIAL_KEYS.forEach((key) => {
        args[`p_${key}`] = f[key].value.trim();
        args[`p_${key}_id`] = f[`${key}_id`].value.trim();
      });
      const { error } = await supabase.rpc("set_match_officials", args);
      // A referee and a coach both render on the public site, under the
      // result, so they earn a build the same way a scorer does.
      if (!error) requestRebuild();
      // ...and staged report officials in these boxes are now the saved ones.
      if (!error && state.report?.done) state.report.done.officials = true;
      return error;
    }, match, state);
  });

  host.querySelector("[data-notes-form]")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const f = e.target;
    detailAction(f.querySelector('button[type="submit"]'), "Saving…", async () => {
      const { error } = await supabase.rpc("set_match_notes", {
        p_match_id: match.match_id, p_notes: f.notes.value,
      });
      // NO requestRebuild. A note changes nothing on the public site, and
      // asking CI to rebuild the world because someone wrote themselves a
      // reminder would be the one save on this screen that does nothing twice.
      return error;
    }, match, state);
  });

  host.querySelector("[data-photo-form]")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const f = e.target;
    const file = f.photo.files?.[0];
    if (!file) { flash("Choose a photo first.", "warn"); return; }
    const note = host.querySelector("[data-upload-note]");
    detailAction(f.querySelector("button"), "Uploading…", async () => {
      let blob;
      try {
        note.textContent = "Shrinking…";
        blob = await shrinkImage(file);
      } catch (err) {
        return { message: "That file is not a supported image." };
      }
      note.textContent = `Sending ${Math.round(blob.size / 1024)} KB…`;
      // Unique filename, never upsert: two reporters uploading at the same
      // second must not overwrite each other.
      const path = `${match.public_id}/${crypto.randomUUID()}.jpg`;
      const up = await supabase.storage.from("match-media")
        .upload(path, blob, { contentType: "image/jpeg", upsert: false });
      if (up.error) return up.error;
      const { error } = await supabase.from("match_media").insert({
        match_id: match.match_id, storage_path: path,
        caption: f.caption.value.trim(), content_type: "image/jpeg",
        byte_size: blob.size, reported_by: reporterId,
      });
      return error;
    }, match, state);
  });

  host.querySelector("[data-detail-body]")?.addEventListener("click", (e) => {
    // A staged scorer has never been saved, so removing it is a splice, not a
    // request. Handled before the others because it must not fall through to
    // detailAction, which would try to redraw against a network call.
    const stagedRow = e.target.closest("[data-del-staged]");
    if (stagedRow) {
      state.pendingGoals.splice(Number(stagedRow.dataset.delStaged), 1);
      drawDetail(match, state, { local: true });
      state.refreshPublish?.();
      return;
    }
    const goal = e.target.closest("[data-del-goal]");
    const photo = e.target.closest("[data-del-media]");
    if (goal) {
      detailAction(goal, "…", async () => {
        const { error } = await supabase.rpc("delete_match_goal",
          { p_goal_id: goal.dataset.delGoal });
        // A removed scorer is a change to a published page, same as an added
        // one — the site should stop showing a name the reporter took back.
        if (!error) requestRebuild();
        return error;
      }, match, state);
    } else if (photo) {
      detailAction(photo, "…", async () => {
        await supabase.storage.from("match-media").remove([photo.dataset.path]);
        return (await supabase.from("match_media").delete()
          .eq("id", photo.dataset.delMedia)).error;
      }, match, state);
    }
  });
}

/** Shrink a phone photo before sending it over a weak connection.
 *
 * A modern Android camera produces 4-8 MB; the interesting content survives
 * 1600px and ~200 KB perfectly well. The bucket also caps size and MIME type
 * server-side, so a client that skipped this could not sneak a huge file past
 * it — this is about the reporter's data bundle, not about trust.
 */
async function shrinkImage(file, maxPx = 1600, quality = 0.82) {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) {
    throw new Error("unsupported image type");
  }
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxPx / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((resolve) =>
    canvas.toBlob(resolve, "image/jpeg", quality));
  bitmap.close?.();
  return blob || file;
}

/** Ask for a site rebuild. Deliberately not awaited, and never shown to the
 *  reporter — but no longer silent to anyone.
 *
 * everyleague.co is static, so the result is in the database but not yet on
 * the page until GitHub Actions rebuilds. This nudges that along.
 *
 * It is best-effort by design: the publish has ALREADY succeeded, and the
 * reporter's job is done. If this request never lands — the phone dropped
 * signal the moment after publishing, which is exactly when it would — the
 * daily cron still ships the result, and the next reporter to publish
 * dispatches a build that includes it. Turning a successful publish into a
 * visible failure over a deploy nudge would be a lie about what happened.
 *
 * WHAT CHANGED, AND WHY. The failure was previously swallowed by `() => {}`,
 * which is how two separate faults — a dead anon key, then a missing CORS
 * preflight — each ran for a day with results piling up unbuilt and nothing
 * anywhere saying so. "Do not alarm the reporter" is right; "leave no trace"
 * was not. The outcome now goes to the console either way, so the next time
 * this breaks, opening the browser console on the phone answers it in one
 * line instead of requiring a database forensics session.
 */
function requestRebuild() {
  try {
    supabase.functions.invoke("trigger-rebuild", { body: {} })
      .then(({ data, error }) => {
        if (error) console.warn("[everyleague] rebuild nudge failed:", error);
        else console.info("[everyleague] rebuild nudge:", data);
      }, (err) => console.warn("[everyleague] rebuild nudge threw:", err));
  } catch (err) {
    console.warn("[everyleague] rebuild nudge could not be sent:", err);
  }
}

async function renderAccount() {
  const { data: { user } } = await supabase.auth.getUser();
  h(`
    <h1 class="rp-login-head">Account</h1>
    <div class="rp-account-row"><span>Name</span><span>${esc(context.reporter?.name || "—")}</span></div>
    <div class="rp-account-row"><span>Email</span><span>${esc(user?.email || "—")}</span></div>
    <div class="rp-account-row"><span>Role</span><span>${context.isAdmin ? "Administrator" : "Reporter"}</span></div>

    <h2 class="rp-field-head">Change password</h2>
    <form class="rp-form" data-password>
      <label class="rp-label" for="new-password">New password</label>
      <input class="rp-input" id="new-password" name="password" type="password"
             required minlength="8" autocomplete="new-password">
      <p class="rp-hint">At least 8 characters.</p>
      <button class="rp-btn" type="submit" data-submit>Change password</button>
    </form>

    ${context.isAdmin ? `
    <h2 class="rp-field-head">Reporters</h2>
    <p class="rp-hint">Create an account for somebody new, give them leagues,
      or reset a password.</p>
    <a class="rp-btn is-ghost" href="#/reporters">Manage reporters</a>` : ""}

    <div class="rp-btn-row" style="margin-top:24px">
      <a class="rp-btn is-ghost" href="#/">My matches</a>
      <button class="rp-btn is-quiet" type="button" data-signout>Sign out</button>
    </div>
  `);

  const form = view.querySelector("[data-password]");
  const button = form.querySelector("[data-submit]");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    button.textContent = "Saving…";
    const { error } = await supabase.auth.updateUser({
      password: form.password.value,
    });
    button.disabled = false;
    button.textContent = "Change password";
    if (error) { flash(humanError(error), "error"); return; }
    form.reset();
    flash("Password changed.", "ok");
  });

  view.querySelector("[data-signout]").onclick = signOut;
}

// ── Players ──────────────────────────────────────────────────────────────────
// THE SCREEN THAT MAKES A SHORT NAME SAFE TO ENTER.
//
// A team-sheet graphic gives an initial and a surname — "4. A. Josephy" — and
// that is what goes into the sheet, because the alternative is not entering
// the line-up at all. The id minted for that name is the person; the name is a
// label on it, and the site renders the label from the players row wherever an
// id resolves (see src/lineups.py). So the first name turning up later is not
// a problem, PROVIDED there is somewhere to say so. This is that somewhere.
//
// Three ways in, and browsing (0037) is the one that does not require already
// knowing a spelling: League then Team narrows the list to who has actually
// been named for that team or in that competition (derived from lineups and
// goals, same as search_players' club hints), and an empty search box lists
// everyone alphabetically. That is what makes "walk the whole U20 roster and
// see what looks wrong" possible instead of only "search for a name someone
// already suspects is wrong".
//
// Two operations on the player found, and the split in who may run them is
// deliberate:
//
//   * Rename — any reporter. It is the other half of create_player, which
//     they already have, and it is reversible.
//   * Merge  — admins only. It deletes a row and repoints history across
//     seven tables, and nothing in this portal can undo it. The admin picks
//     which of the two names survives by picking which player is the winner.

const PLAYERS_PAGE_SIZE = 30;

// Used only by the merge picker below (searchPlayers ranks a typed guess and
// one letter matches most of the database). The main listing has no such
// floor: an empty term is what makes browsing possible.
const PLAYER_SEARCH_MIN = 2;

async function renderPlayers(params) {
  const state = {
    term: params.get("q") || "",
    compId: params.get("comp") || "",
    teamId: params.get("team") || "",
    teams: null,        // null until a league is chosen (or while loading)
    results: [],
    totalCount: null,   // null = unknown (fallback path or not yet run)
    lastBatchSize: 0,
    busy: false,
    // The "add a new player" box under the results. `same` holds the people
    // who already carry the typed name, once asked; `minted` remembers an id
    // created for a name, so a retry after a failed registration reuses it
    // rather than minting a second one.
    add: { shirt: "", busy: false, same: null, minted: null, done: "" },
  };

  let competitions;
  try {
    competitions = await allCompetitions();
  } catch (error) {
    competitions = [];
  }

  let searchTimer = null;
  // Only the most recent request may paint — the same rule the scorer picker
  // follows, and for the same reason: a list that rewinds under a moving
  // finger, or under a filter someone already changed, is worse than no list.
  let latest = 0;

  function syncUrl() {
    const q = new URLSearchParams();
    if (state.term) q.set("q", state.term);
    if (state.compId) q.set("comp", state.compId);
    if (state.teamId) q.set("team", state.teamId);
    const qs = q.toString();
    // A back button, or a reload after a rename, comes back to the same
    // filtered list rather than to an empty one.
    history.replaceState(null, "", `#/players${qs ? "?" + qs : ""}`);
  }

  async function loadTeamsFor(compId) {
    state.teams = null;
    drawScreen();
    try {
      state.teams = await competitionTeams(compId);
    } catch (error) {
      state.teams = [];
      flash(humanError(error), "error");
    }
    drawScreen();
  }

  async function runSearch(reset) {
    if (reset) { state.results = []; state.totalCount = null; }
    syncUrl();
    const mine = ++latest;
    state.busy = true;
    drawResults();
    let rows;
    try {
      rows = await browsePlayers({
        term: state.term, teamId: state.teamId, competitionId: state.compId,
        limit: PLAYERS_PAGE_SIZE, offset: state.results.length,
      });
    } catch (error) {
      if (mine !== latest) return;
      state.busy = false;
      drawResults();
      flash(humanError(error), "error");
      return;
    }
    if (mine !== latest) return;
    state.busy = false;
    state.lastBatchSize = rows.length;
    state.totalCount = rows.length ? rows[0].total_count : state.totalCount;
    state.results = state.results.concat(rows);
    drawResults();
  }

  function drawResults() {
    const host = view.querySelector("[data-player-results]");
    if (!host) return;
    if (state.busy && !state.results.length) {
      host.innerHTML = '<p class="rp-hint">Searching…</p>';
      return;
    }
    if (!state.results.length) {
      host.innerHTML = `<p class="rp-empty">Nobody found${
        state.term ? ` for “${esc(state.term)}”` : ""
      }.</p>` + addBoxHtml();
      wireAddBox(host);
      return;
    }
    // total_count is only known once the RPC (not the fallback) has answered;
    // a full last page with no count yet just means "there may be more".
    const hasMore = typeof state.totalCount === "number"
      ? state.results.length < state.totalCount
      : state.lastBatchSize === PLAYERS_PAGE_SIZE;
    const countLine = typeof state.totalCount === "number"
      ? `<p class="rp-hint">${state.totalCount} player${state.totalCount === 1 ? "" : "s"}.</p>`
      : "";
    host.innerHTML = state.results.map(playerCard).join("")
      + (hasMore ? `<button class="rp-btn is-ghost" type="button" data-load-more
           ${state.busy ? "disabled" : ""}>${state.busy ? "Loading…" : "Load more"}</button>` : "")
      + countLine + addBoxHtml();
    wirePlayerCards(host, () => runSearch(true));
    wireAddBox(host);
    host.querySelector("[data-load-more]")
      ?.addEventListener("click", () => runSearch(false));
  }

  // The name being added is the search box's, so typing it once both checks
  // whether they already exist (the list above) and names the new player.
  const addName = () => lp.displayName(state.term.replace(/\s+/g, " ").trim());
  const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();
  const teamName = () =>
    (state.teams || []).find((t) => t.id === state.teamId)?.name || "";

  function addBoxHtml() {
    const name = addName();
    const done = state.add.done
      ? `<p class="rp-hint rp-add-done">${state.add.done}</p>` : "";
    if (name.length < 2) return done;
    const team = state.teamId ? teamName() : "";
    const same = state.add.same;
    const sameBlock = same && same.length ? `
      <p class="rp-hint">Already in the database as “${esc(name)}” — is it
        one of these? Their clubs are beside them.</p>
      ${same.map((p) => `<button class="rp-btn is-ghost" type="button"
          data-add-existing="${esc(p.player_id)}" ${state.add.busy ? "disabled" : ""}>
          ${team ? `That’s them — add to ${esc(team)}` : "That’s them"}
          <span class="rp-hint">${esc(playerLabel(p))}${
            playerHint(p) ? ` · ${esc(playerHint(p))}` : ""}</span></button>`).join("")}
      <button class="rp-btn" type="button" data-add-force
              ${state.add.busy ? "disabled" : ""}>＋ No, a different ${esc(name)}</button>` : "";
    return `
      ${done}
      <form class="rp-add-player" data-add-player autocomplete="off">
        <h2 class="rp-field-head">Add a new player</h2>
        ${team ? `
        <label class="rp-label" for="add-shirt">Shirt number (optional)</label>
        <input class="rp-input" id="add-shirt" name="shirt" inputmode="numeric"
               maxlength="3" value="${esc(state.add.shirt)}">` : `
        <p class="rp-hint">Choose a league and team above to put them in that
          team’s squad as well.</p>`}
        ${sameBlock || `<button class="rp-btn" type="submit"
            ${state.add.busy ? "disabled" : ""}>${state.add.busy ? "Adding…"
            : `＋ Add ${esc(name)}${team ? ` to ${esc(team)}` : ""}`}</button>`}
      </form>`;
  }

  function wireAddBox(host) {
    const form = host.querySelector("[data-add-player]");
    if (!form) return;
    form.shirt?.addEventListener("input", () => { state.add.shirt = form.shirt.value; });
    form.addEventListener("submit", (e) => { e.preventDefault(); addPlayer(null); });
    form.querySelector("[data-add-force]")
      ?.addEventListener("click", () => addPlayer({ force: true }));
    form.querySelectorAll("[data-add-existing]").forEach((b) => b.addEventListener(
      "click", () => addPlayer({ playerId: b.dataset.addExisting })));
  }

  /** Mint (or pick) the player, then register them on the chosen team for the
   *  active season — the two calls #/squad's paste box makes, so a player
   *  added here is the same row a squad list or a team sheet would have made.
   *  Nothing typed is cleared until both have answered. */
  async function addPlayer(choice) {
    if (state.add.busy) return;
    const name = addName();
    if (name.length < 2) return;
    const teamId = state.teamId;
    const team = teamId ? teamName() : "";
    state.add.busy = true;
    state.add.done = "";
    drawResults();
    const stop = (message) => {
      state.add.busy = false;
      drawResults();
      if (message) flash(message, "error", 8000);
    };

    let playerId = choice?.playerId
      || (state.add.minted?.name === name ? state.add.minted.id : null);
    if (!playerId) {
      // create_player without force hands back whoever already has the name,
      // which may be a different person entirely, so ask first — the same
      // question the squad chip's "＋ Add" asks (0034).
      if (!choice?.force && state.add.same === null) {
        let hits = [];
        try { hits = await searchPlayers(name); } catch (error) { hits = []; }
        const same = hits.filter((p) => sameName(p.full_name || "", name)
          || sameName(playerLabel(p), name));
        if (same.length) { state.add.same = same; stop(); return; }
      }
      const { data, error } = await supabase.rpc("create_player", {
        p_full_name: name, p_force: Boolean(choice?.force),
      });
      if (error) { stop(humanError(error)); return; }
      playerId = (Array.isArray(data) ? data[0] : data)?.player_id;
      if (!playerId) { stop("That player could not be created. Try again."); return; }
      state.add.minted = { name, id: playerId };
    }

    if (teamId) {
      const { error } = await supabase.rpc("save_squad_player", {
        p_team_id: teamId, p_season_id: null, p_player_id: playerId,
        p_shirt_number: state.add.shirt.trim() || null,
      });
      if (error) {
        stop(`${name} is saved as a player, but not yet in ${team}’s squad: `
          + `${humanError(error)} Tap Add again to retry.`);
        return;
      }
      invalidateSquad(teamId);
      requestRebuild();
    }

    state.add = { shirt: "", busy: false, same: null, minted: null,
      done: teamId
        ? `✓ ${esc(name)} is in ${esc(team)}’s squad. <a href="#/squad?team=${
            encodeURIComponent(teamId)}">See the squad →</a>`
        : `✓ ${esc(name)} is saved as a player.` };
    flash(`${name} added.`, "ok");
    // The team filter reads team sheets and goals, which a new player has
    // none of — so the list is re-run on the name alone to show them.
    state.term = "";
    const input = view.querySelector('[data-player-search] input[name="q"]');
    if (input) { input.value = ""; input.focus(); }
    runSearch(true);
  }

  function drawScreen() {
    const compOptions = ['<option value="">All leagues</option>'].concat(
      competitions.map((c) => `<option value="${esc(c.id)}"${
        c.id === state.compId ? " selected" : ""}>${esc(c.label)}</option>`)
    ).join("");
    const teamOptions = state.compId
      ? ['<option value="">All teams</option>'].concat(
          (state.teams || []).map((t) => `<option value="${esc(t.id)}"${
            t.id === state.teamId ? " selected" : ""}>${esc(t.name)}</option>`)
        ).join("")
      : '<option value="">All teams</option>';

    h(`
      <h1 class="rp-login-head">Players</h1>
      <p class="rp-login-sub">Find a player to correct their name or merge a
        duplicate, or type a new name, pick their team and add them to its
        squad. Leave the search box blank to browse.</p>
      <form class="rp-form" data-player-search autocomplete="off">
        <input class="rp-input" name="q" value="${esc(state.term)}"
               autocomplete="off" autocapitalize="words" placeholder="Search by name">
        <label class="rp-label" for="player-league">League</label>
        <select class="rp-input" id="player-league" data-league>${compOptions}</select>
        <label class="rp-label" for="player-team">Team</label>
        <select class="rp-input" id="player-team" data-team
                ${state.compId ? "" : "disabled"}>${teamOptions}</select>
        ${state.compId ? "" : '<p class="rp-hint">Choose a league to filter by team too.</p>'}
      </form>
      <div data-player-results></div>
      <div class="rp-btn-row" style="margin-top:24px">
        <a class="rp-btn is-ghost" href="#/">My matches</a>
      </div>
    `);

    const form = view.querySelector("[data-player-search]");
    const input = form.querySelector('input[name="q"]');
    input.addEventListener("input", () => {
      state.term = input.value;
      // A different name is a different question about who already has it.
      state.add.same = null;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => runSearch(true), 250);
    });
    form.addEventListener("submit", (e) => { e.preventDefault(); runSearch(true); });

    form.querySelector("[data-league]").addEventListener("change", (e) => {
      state.compId = e.target.value;
      state.teamId = "";
      if (state.compId) loadTeamsFor(state.compId);
      else { state.teams = null; drawScreen(); }
      runSearch(true);
    });
    form.querySelector("[data-team]").addEventListener("change", (e) => {
      state.teamId = e.target.value;
      state.add.done = "";
      runSearch(true);
    });

    // A tap anywhere outside a merge box means "not that list" — one listener
    // for the screen rather than one per card, the same arrangement the scorer
    // pickers use. route() clears it on the way out.
    dismissPicker = (event) => {
      view.querySelectorAll("[data-merge]").forEach((wrap) => {
        if (!wrap.contains(event.target)) wrap._closeMerge?.();
      });
    };

    drawResults();
  }

  if (state.compId) loadTeamsFor(state.compId);
  else drawScreen();
  runSearch(true);
}

function playerCard(p) {
  const name = playerLabel(p);
  const alias = p.matched && p.matched !== name
    ? `<p class="rp-hint">Also filed as “${esc(p.matched)}”.</p>` : "";
  // On the summary line, beside the id, because this screen's whole job is
  // telling people apart and a search for "Phiri" returns a column of them.
  const clubs = p.teams ? `<span class="rp-sec-note">${esc(p.teams)}</span>` : "";
  return `
    <details class="rp-sec" data-player-card data-player-id="${esc(p.player_id)}"
             data-player-name="${esc(name)}">
      <summary><span class="rp-sec-name">${esc(name)}</span>${clubs}<span
        class="rp-sec-count">${esc(p.player_id.replace(/^CAF_MW_/, ""))}</span></summary>
      <div class="rp-sec-body">
        ${alias}
        <p class="rp-hint" data-player-activity>Counting what is attached…</p>

        <h2 class="rp-field-head">Name</h2>
        <form data-rename-form autocomplete="off">
          <input class="rp-input" name="full_name" value="${esc(p.full_name || "")}"
                 autocapitalize="words" maxlength="80" required
                 placeholder="Full name">
          <input class="rp-input" name="known_as" value="${esc(p.known_as || "")}"
                 autocapitalize="words" maxlength="80"
                 placeholder="Known as (optional)">
          <button class="rp-btn is-ghost" type="submit">Save name</button>
          <p class="rp-hint">The old spelling is kept, so this player is still
            found by searching for it.</p>
        </form>

        ${context.isAdmin ? `
        <h2 class="rp-field-head">Merge</h2>
        <div class="rp-pick" data-merge>
          <input class="rp-input" name="merge" placeholder="Merge THIS player into…"
                 autocomplete="off" autocapitalize="words">
          <ul class="rp-suggest" data-suggest hidden></ul>
        </div>
        <p class="rp-hint" data-merge-note>Everything ${esc(name)} is named on
          moves to the player you pick, and ${esc(name)} is deleted. This cannot
          be undone here.</p>` : ""}
      </div>
    </details>`;
}

/** Wire every player card on the screen. `redraw` re-runs the search. */
function wirePlayerCards(host, redraw) {
  host.querySelectorAll("[data-player-card]").forEach((card) => {
    const playerId = card.dataset.playerId;
    const name = card.dataset.playerName;

    // What is attached, fetched only when the card is opened: it is two
    // queries per player and the answer only matters to someone deciding which
    // of two duplicates should survive.
    card.addEventListener("toggle", () => {
      if (!card.open || card._counted) return;
      card._counted = true;
      playerActivity(playerId).then((text) => {
        const el = card.querySelector("[data-player-activity]");
        if (el) el.textContent = text;
      });
    });

    card.querySelector("[data-rename-form]")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const f = e.target;
      const button = f.querySelector('button[type="submit"]');
      if (button.disabled) return;
      button.disabled = true;
      button.textContent = "Saving…";
      supabase.rpc("rename_player", {
        p_player_id: playerId,
        p_full_name: f.full_name.value.trim(),
        p_known_as: f.known_as.value.trim(),
      }).then(({ error }) => {
        button.disabled = false;
        button.textContent = "Save name";
        if (error) { flash(humanError(error), "error"); return; }
        // A name is on every page this player appears on, so correcting one is
        // a change to the published site, exactly as a scorer is.
        requestRebuild();
        // And on every squad's chips: those are cached for the session, so
        // without this the match screen kept the old name until a reload.
        invalidateSquads();
        flash("Name saved.", "ok");
        redraw();
      });
    });

    const merge = card.querySelector("[data-merge]");
    if (merge) wireMergePicker(merge, playerId, name, redraw);
  });
}

/** goals + team sheets attached to a player, as one readable line. */
async function playerActivity(playerId) {
  try {
    const [goals, sheets] = await Promise.all([
      supabase.from("goals").select("goal_id", { count: "exact", head: true })
        .eq("player_id", playerId),
      supabase.from("lineups").select("match_id", { count: "exact", head: true })
        .eq("player_id", playerId),
    ]);
    const g = goals.count || 0;
    const s = sheets.count || 0;
    if (!g && !s) return "Nothing attached to this id yet.";
    return `${g} goal${g === 1 ? "" : "s"} · ${s} team sheet${s === 1 ? "" : "s"}.`;
  } catch (err) {
    // A count that will not load costs information, never the screen.
    return "";
  }
}

/** The "merge into…" box on one card.
 *
 *  Two taps, never a browser dialog: the first tap names what is about to
 *  happen in the button itself, the second does it. A confirm() would block
 *  every other event on the page while it sits there, and this portal is
 *  written for a phone on a bad connection where that reads as a freeze.
 */
function wireMergePicker(wrap, loserId, loserName, redraw) {
  const input = wrap.querySelector('input[name="merge"]');
  const list = wrap.querySelector("[data-suggest]");
  const note = wrap.parentElement.querySelector("[data-merge-note]");
  let timer = null;
  let latest = 0;
  let armed = "";

  const close = () => { list.hidden = true; list.innerHTML = ""; armed = ""; };
  // Read by the one document listener renderPlayers installs.
  wrap._closeMerge = close;

  input.addEventListener("input", () => {
    clearTimeout(timer);
    const term = input.value.trim();
    if (term.length < PLAYER_SEARCH_MIN) { close(); return; }
    timer = setTimeout(async () => {
      const mine = ++latest;
      let players;
      try {
        players = await searchPlayers(term);
      } catch (error) {
        if (mine !== latest) return;
        close();
        flash(humanError(error), "error");
        return;
      }
      if (mine !== latest) return;
      // The club matters more here than anywhere else in the portal: this
      // list ends in a DELETE, and two players of one name are now a thing
      // the portal deliberately allows. "Keep this one" beside the wrong club
      // is how the fix for a split record becomes a worse split record.
      const rows = players
        .filter((p) => p.player_id !== loserId)
        .map((p) => `<li role="option"><button type="button" class="rp-suggest-btn"
          data-winner="${esc(p.player_id)}" data-winner-name="${esc(playerLabel(p))}">
          <span>${esc(playerLabel(p))}</span>
          <em>keep this one${p.teams ? ` — ${esc(p.teams)}` : ""}</em></button></li>`);
      list.innerHTML = rows.length ? rows.join("")
        : '<li><button type="button" class="rp-suggest-btn" disabled><span>Nobody else found</span></button></li>';
      list.hidden = false;
    }, 250);
  });

  list.addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-winner]");
    if (!button || button.disabled) return;
    const winnerId = button.dataset.winner;
    const winnerName = button.dataset.winnerName;

    if (armed !== winnerId) {
      armed = winnerId;
      button.querySelector("span").textContent =
        `Tap again: delete ${loserName}, keep ${winnerName}`;
      button.classList.add("is-new");
      return;
    }

    button.disabled = true;
    button.querySelector("span").textContent = "Merging…";
    const { error } = await supabase.rpc("merge_players", {
      p_loser: loserId, p_winner: winnerId,
    });
    if (error) {
      button.disabled = false;
      close();
      flash(humanError(error), "error");
      return;
    }
    requestRebuild();
    // The loser's id is gone, and a cached squad would still offer it.
    invalidateSquads();
    close();
    input.value = "";
    if (note) note.textContent = `Merged into ${winnerName}.`;
    flash(`Merged ${loserName} into ${winnerName}.`, "ok");
    redraw();
  });
}


// ── Adding teams to a competition ────────────────────────────────────────────
// #/entries (0076), admins only. create_league enters a competition's teams
// once, from one pasted list, and reuses a club only on an exact name. The
// Presidential FA Cup gains teams a graphic at a time all season — the
// Premiership's sixteen on 29 December — and its graphics spell clubs their
// own way, so this screen asks, for every printed name, WHICH team it is:
// one already in the database, a new team of a club that is (Nsuwadzi
// Queens' men), or a new club. entries.js ranks the candidates; only an
// exact name is chosen without a tap.
//
// The region goes on entries."group" — a cup files its regional play-offs
// under it — and is shared by the whole paste, because a graphic is one
// region's.

function allTeamsForEntries() {
  return once("entryTeams", async () => {
    const [teams, aliases] = await Promise.all([
      supabase.from("teams")
        .select("team_id,display_name,club_id,gender,age_group,club:clubs(name)")
        .limit(5000),
      supabase.from("aliases").select("entity_id,alias_text")
        .eq("entity_type", "team").limit(5000),
    ]);
    if (teams.error) throw teams.error;
    const byTeam = {};
    (aliases.data || []).forEach((a) => {
      (byTeam[a.entity_id] = byTeam[a.entity_id] || []).push(a.alias_text);
    });
    return (teams.data || []).map((t) => ({
      team_id: t.team_id, display_name: t.display_name || t.team_id,
      club_id: t.club_id, club_name: t.club?.name || "",
      gender: t.gender, age_group: t.age_group,
      aliases: byTeam[t.team_id] || [],
    }));
  });
}

async function renderEntries(params) {
  if (!context.isAdmin) {
    h(`<a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
       <p class="rp-empty">Only an administrator can add teams to a competition.</p>`);
    return;
  }
  h('<div class="rp-loading"><span class="rp-spinner"></span><p>Loading…</p></div>');

  let competitions, season, comps;
  try {
    [competitions, season, comps] = await Promise.all([
      entryCompetitions(), activeSeason(),
      supabase.from("competitions").select("competition_id,gender,age_group"),
    ]);
    if (comps.error) throw comps.error;
  } catch (error) {
    h('<p class="rp-empty">Could not load the competitions.</p>'
      + '<a class="rp-btn is-ghost" href="#/">Back to my matches</a>');
    flash(humanError(error), "error");
    return;
  }
  if (!season) {
    h(`<a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
       <p class="rp-empty">No season is marked active.</p>`);
    return;
  }
  const shape = Object.fromEntries((comps.data || []).map((c) => [c.competition_id, c]));

  const wanted = params?.get("comp");
  const state = {
    comp: (competitions.find((c) => c.competition_id === wanted)
           || competitions.find((c) => c.type === "cup") || competitions[0])
          ?.competition_id || "",
    entered: null,          // [{team_id, group, name}] for comp + season
    group: "",
    text: "",
    rows: [],               // [{name, choices, pick, newName}]
    busy: false,
  };

  async function loadEntered() {
    state.entered = null;
    draw();
    const { data, error } = await supabase.from("entries")
      .select("team_id,group,team:teams(display_name)")
      .eq("competition_id", state.comp).eq("season_id", season.season_id)
      .limit(1000);
    if (error) { flash(humanError(error), "error"); state.entered = []; }
    else {
      state.entered = (data || []).map((e) => ({
        team_id: e.team_id, group: (e.group || "").trim(),
        name: e.team?.display_name || e.team_id,
      }));
    }
    draw();
  }

  function syncFromDom() {
    const g = view.querySelector("[data-en-group]");
    if (g) state.group = g.value;
    const t = view.querySelector("[data-en-text]");
    if (t) state.text = t.value;
  }

  const groupsNow = () => [...new Set((state.entered || [])
    .map((e) => e.group).filter(Boolean))].sort();
  const isEntered = (teamId) => (state.entered || []).some((e) => e.team_id === teamId);
  const chosen = (r) => r.choices[r.pick] || null;

  function rowHtml(r, i) {
    const pick = chosen(r);
    const tone = pick ? (pick.kind === "team" ? " is-good" : " is-new") : " is-warn";
    const ask = r.choices.length > 1
      ? "Is it one of these? Nothing is chosen unless the name is exact."
      : "Nobody of a similar name — a new club.";
    const chip = (c, k) => {
      const what = c.kind === "team"
        ? `${esc(c.label)}${c.club_name && c.club_name !== c.label
            ? `<em>${esc(c.club_name)}</em>` : ""}${isEntered(c.team_id)
            ? "<em>already in — sets its region</em>" : ""}`
        : c.kind === "club"
          ? `＋ New team of ${esc(c.label)} <em>same club, this competition's side</em>`
          : "＋ New club <em>a club the site has never had</em>";
      return `<button type="button" class="rp-squad-chip${r.pick === k ? " is-on" : ""}${
        c.kind === "team" ? "" : " is-new"}" data-en-pick="${k}" data-en-i="${i}"
        aria-pressed="${r.pick === k}">${what}</button>`;
    };
    const named = pick && pick.kind !== "team";
    return `
      <li class="rp-stage-row rp-review-row${tone}">
        <div class="rp-review-printed"><span>${esc(r.name)}</span>
          <button type="button" class="rp-chip" data-en-drop="${i}"
                  aria-label="Leave ${esc(r.name)} out">&times;</button></div>
        ${r.message ? `<p class="rp-review-who"><em class="is-warn">${esc(r.message)}</em></p>` : ""}
        ${pick && pick.kind === "team" && !r.open ? `
          <p class="rp-review-who"><em class="is-good">&rarr; ${esc(pick.label)}</em>
            <button type="button" class="rp-chip" data-en-open="${i}">Change</button></p>` : `
          <p class="rp-review-who"><em class="${pick ? "" : "is-warn"}">${esc(ask)}</em></p>
          <div class="rp-squad-chips is-samename">${r.choices.map(chip).join("")}</div>
          ${named ? `
            <input class="rp-input" data-en-name="${i}" value="${esc(r.newName)}"
                   maxlength="80" autocomplete="off" autocapitalize="words"
                   aria-label="Name for the new ${pick.kind === "club" ? "team" : "club"}">
            <p class="rp-hint">The name it will have everywhere on the site. Fix a
              graphic's spelling here.</p>` : ""}`}
      </li>`;
  }

  function draw() {
    const entered = state.entered;
    const byGroup = {};
    (entered || []).forEach((e) => { byGroup[e.group || ""] = (byGroup[e.group || ""] || 0) + 1; });
    const ready = state.rows.filter((r) => chosen(r)).length;
    const waiting = state.rows.length - ready;

    h(`
      <a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
      <h1 class="rp-login-head">Add teams</h1>
      <p class="rp-hint">For a competition that gains teams as it goes — the
        Presidential FA Cup's play-offs a graphic at a time. Paste the names as
        printed; you choose who each one is.</p>

      <label class="rp-label" for="en-comp">Competition</label>
      <select class="rp-input" id="en-comp" data-en-comp>
        ${competitions.map((c) => `<option value="${esc(c.competition_id)}"${
          c.competition_id === state.comp ? " selected" : ""}>${esc(c.label)}</option>`).join("")}
      </select>
      <p class="rp-hint">${entered == null ? "Loading who is in it…"
        : entered.length
          ? `${entered.length} team${entered.length === 1 ? "" : "s"} in ${esc(season.label)}: ${
              Object.entries(byGroup).sort().map(([g, n]) =>
                `${esc(g || "no region")} ${n}`).join(" · ")}`
          : `No teams in ${esc(season.label)} yet.`}</p>

      <label class="rp-label" for="en-group">Region (or group)</label>
      <input class="rp-input" id="en-group" data-en-group list="en-groups"
             maxlength="40" value="${esc(state.group)}"
             placeholder="Northern Region" autocapitalize="words">
      <datalist id="en-groups">${groupsNow().map((g) =>
        `<option value="${esc(g)}"></option>`).join("")}</datalist>
      <p class="rp-hint">Every name below goes under it. Pick one already there
        so one region is not spelled two ways. Leave it blank for teams with no
        region — the Premiership clubs in a cup.</p>

      <label class="rp-label" for="en-text">Team names, one a line</label>
      <textarea class="rp-input" id="en-text" data-en-text rows="6"
                placeholder="Chandamale&#10;Karonga Pirates">${esc(state.text)}</textarea>
      <button class="rp-btn is-ghost" type="button" data-en-check>Check these names</button>

      ${state.rows.length ? `
        <div class="rp-review">
          <h3 class="rp-sheet-group">Who is each one? <span>${state.rows.length}</span></h3>
          <ul class="rp-stage-list">${state.rows.map(rowHtml).join("")}</ul>
        </div>
        <div class="rp-publish">
          <button class="rp-btn" type="button" data-en-save${
            state.busy || !ready ? " disabled" : ""}>${state.busy ? "Adding…"
            : `Add ${ready} team${ready === 1 ? "" : "s"}${
                state.group.trim() ? ` to ${esc(state.group.trim())}` : ""}`}</button>
          <p class="rp-publish-note">${waiting
            ? `${waiting} still to choose — they stay here and are not added.`
            : "Nothing is published until a match is: a team with no match is on no page."}</p>
        </div>` : ""}
    `);
    wire();
  }

  function wire() {
    view.querySelector("[data-en-comp]").addEventListener("change", (ev) => {
      syncFromDom();
      state.comp = ev.target.value;
      loadEntered();
    });
    // Text boxes keep state on every keystroke and never redraw: a redraw on
    // blur throws away the tap that caused it (the team-sheet lesson).
    view.querySelector("[data-en-group]").addEventListener("input", (ev) => {
      state.group = ev.target.value;
      const btn = view.querySelector("[data-en-save]");
      if (btn && !state.busy) {
        const ready = state.rows.filter((r) => chosen(r)).length;
        btn.textContent = `Add ${ready} team${ready === 1 ? "" : "s"}${
          state.group.trim() ? ` to ${state.group.trim()}` : ""}`;
      }
    });
    view.querySelector("[data-en-text]").addEventListener("input", (ev) => {
      state.text = ev.target.value;
    });
    view.querySelectorAll("[data-en-name]").forEach((el) => {
      el.addEventListener("input", () => {
        state.rows[Number(el.dataset.enName)].newName = el.value;
      });
    });
    view.querySelector("[data-en-check]").addEventListener("click", check);
    view.querySelectorAll("[data-en-pick]").forEach((el) => {
      el.addEventListener("click", () => {
        syncFromDom();
        const r = state.rows[Number(el.dataset.enI)];
        const k = Number(el.dataset.enPick);
        r.pick = r.pick === k ? null : k;
        r.open = false;
        r.message = "";
        draw();
      });
    });
    view.querySelectorAll("[data-en-open]").forEach((el) => {
      el.addEventListener("click", () => {
        syncFromDom();
        state.rows[Number(el.dataset.enOpen)].open = true;
        draw();
      });
    });
    view.querySelectorAll("[data-en-drop]").forEach((el) => {
      el.addEventListener("click", () => {
        syncFromDom();
        state.rows.splice(Number(el.dataset.enDrop), 1);
        draw();
      });
    });
    view.querySelector("[data-en-save]")?.addEventListener("click", save);
  }

  async function check() {
    syncFromDom();
    clearFlash();
    const names = [...new Set(state.text.split("\n").map((l) => l.trim())
      .filter(Boolean))];
    if (!names.length) { flash("Paste at least one team name.", "warn"); return; }
    let teams;
    try {
      teams = await allTeamsForEntries();
    } catch (error) {
      flash(humanError(error), "error");
      return;
    }
    const want = shape[state.comp] || {};
    const have = new Set(state.rows.map((r) => r.name.toLowerCase()));
    names.filter((n) => !have.has(n.toLowerCase())).forEach((name) => {
      const choices = en.choicesFor(name, en.teamCandidates(name, teams, want));
      const def = en.defaultChoice(choices);
      state.rows.push({ name, choices, pick: def ? choices.indexOf(def) : null,
                        newName: name, open: false, message: "" });
    });
    // The paste has become rows; it stays in the box only until they exist.
    state.text = "";
    draw();
  }

  async function save() {
    if (state.busy) return;                    // rule 2: never submit twice
    syncFromDom();
    clearFlash();
    const group = state.group.trim();
    const sending = state.rows.map((r, i) => ({ r, i,
      row: en.payloadRow(chosen(r), r.newName, group) })).filter((x) => x.row);
    if (!sending.length) return;

    state.busy = true;
    draw();
    const { data, error } = await supabase.rpc("add_competition_teams", {
      p_competition_id: state.comp,
      p_rows: sending.map((x) => x.row),
      p_season_id: season.season_id,
    });
    state.busy = false;

    if (error) {
      // Rule 1: every row and every choice is still here.
      flash(humanError(error), "error");
      draw();
      return;
    }

    const teams = await allTeamsForEntries().catch(() => []);
    const done = new Set();
    const added = [];
    (data || []).forEach((answer) => {
      const sent = sending[answer.idx - 1];
      if (!sent) return;
      if (!answer.ok) { sent.r.message = answer.message; return; }
      done.add(sent.i);
      added.push(answer.display_name);
      // The graphic's spelling, filed on the team it turned out to be, so
      // the next graphic matches on #/import too (0046). Fire and forget:
      // a refused alias (another team answers to it) costs nothing here.
      const pick = chosen(sent.r);
      const team = teams.find((t) => t.team_id === answer.team_id);
      if (pick?.kind === "team" && en.aliasWorthFiling(sent.r.name, team)) {
        supabase.rpc("add_team_alias", {
          p_team_id: answer.team_id, p_alias_text: sent.r.name,
        }).then(() => {}, () => {});
      }
    });
    state.rows = state.rows.filter((_r, i) => !done.has(i));
    // A new club is a new team: the next check must be able to offer it.
    if ((data || []).some((a) => a.ok && (a.created === "club" || a.created === "team"))) {
      delete referenceCache.entryTeams;
    }
    flash(added.length
      ? `Added ${added.length}: ${added.join(", ")}.`
        + (state.rows.length ? ` ${state.rows.length} still here.` : "")
      : "Nothing was added — see the rows below.",
      added.length ? "ok" : "error", 6000);
    loadEntered();
  }

  await loadEntered();
}


// ── Teams: the names a league actually prints ────────────────────────────────
// #/teams (0046). The other half of the import fixer. That one repairs ONE name
// in the middle of publishing, when the reporter is looking straight at the row
// that failed; this is where the same names are looked at on purpose — what is
// a team already known as, what should it be called, and which of the names
// filed against it was a mistake.
//
// ADDING A NAME IS ANY REPORTER'S. REMOVING ONE, AND RENAMING, ARE AN ADMIN'S.
// An alias references nothing and nothing references it, so a wrong one is one
// delete away from repaired — and the person who can see that the graphic says
// MOYALE FC is the person holding the phone. A display_name is on the standings
// table and every fixture line, so changing it is a change to the published
// site: admin only, and it asks for a rebuild.
//
// THERE IS DELIBERATELY NO "ADD A TEAM" HERE. Minting a club stays in
// create_league, because a duplicate club splits that club's history across the
// site permanently and is not repairable by editing one row. Everything on this
// screen is reversible; that is what makes it a reporter's screen at all.

const TEAM_PAGE_SIZE = 40;

/** Teams the caller may report, with their club, their competitions and the
 *  names already recorded for them. A blank term lists them — browsing is the
 *  point, the same way #/players' listing is (0037).
 *
 *  No fallback, unlike searchPlayers. The fallback there degrades to a worse
 *  list and the screen still works; here every button calls an RPC from the
 *  same migration, so a fallback would produce a list that can do nothing. The
 *  honest answer in that deploy window is the error. */
async function searchReportTeams(term, seasonId) {
  const { data, error } = await supabase.rpc("search_report_teams", {
    p_term: (term || "").trim(),
    p_season_id: seasonId || null,
    p_limit: TEAM_PAGE_SIZE,
  });
  if (error) throw error;
  return data || [];
}

async function renderTeams(params) {
  const state = { term: params.get("q") || "", teams: null, busy: false };

  let searchTimer = null;
  // Only the most recent search may paint — the picker's rule, for the picker's
  // reason: on a slow connection the answer to "Mo" arrives after the answer to
  // "Moyale" often enough to matter.
  let latest = 0;

  async function runSearch() {
    const mine = ++latest;
    state.busy = true;
    drawResults();
    let rows;
    try {
      rows = await searchReportTeams(state.term, null);
    } catch (error) {
      if (mine !== latest) return;
      state.busy = false;
      state.teams = [];
      drawResults();
      flash(humanError(error), "error");
      return;
    }
    if (mine !== latest) return;
    state.busy = false;
    state.teams = rows;
    const q = state.term.trim();
    history.replaceState(null, "", `#/teams${q ? `?q=${encodeURIComponent(q)}` : ""}`);
    drawResults();
  }

  function drawResults() {
    const host = view.querySelector("[data-team-results]");
    if (!host) return;
    if (state.busy && state.teams === null) {
      host.innerHTML = '<p class="rp-hint">Loading…</p>';
      return;
    }
    if (!(state.teams || []).length) {
      host.innerHTML = `<p class="rp-empty">No team of yours matches${
        state.term.trim() ? ` “${esc(state.term.trim())}”` : ""}. Teams are
        created with their league, never here.</p>`;
      return;
    }
    const full = state.teams.length === TEAM_PAGE_SIZE;
    host.innerHTML = state.teams.map(teamCard).join("")
      + (full ? `<p class="rp-hint">Showing the first ${TEAM_PAGE_SIZE}. Type a
           name to narrow it.</p>` : "");
    wireTeamCards(host, runSearch);
  }

  h(`<a class="rp-btn is-quiet" href="#/" style="margin-top:0">&larr; My matches</a>
     <h1 class="rp-login-head">Teams</h1>
     <p class="rp-login-sub">The names each team is printed under. Record the
       one a league's graphics use and the importer will resolve it by itself
       next time. Open a team for its squad and staff. Leave the box blank to
       browse.</p>
     <form class="rp-form" data-team-search autocomplete="off">
       <input class="rp-input" name="q" value="${esc(state.term)}"
              autocomplete="off" autocapitalize="words"
              placeholder="Search your teams">
     </form>
     <div data-team-results></div>`);

  const form = view.querySelector("[data-team-search]");
  const input = form.querySelector('input[name="q"]');
  input.addEventListener("input", () => {
    state.term = input.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearch, 250);
  });
  form.addEventListener("submit", (e) => { e.preventDefault(); runSearch(); });

  runSearch();
}

function teamCard(t) {
  const aliases = Array.isArray(t.aliases) ? t.aliases : [];
  // Which team this is, on the summary line — the competitions are what tell
  // Moyale Barracks from Moyale Sisters, and this screen's whole job is being
  // sure which of the two a name is about.
  const note = t.competitions || t.club_name || "";
  return `
    <details class="rp-sec" data-team-card data-team-id="${esc(t.team_id)}">
      <summary><span class="rp-sec-name">${esc(t.display_name)}</span>${
        note ? `<span class="rp-sec-note">${esc(note)}</span>` : ""}${
        // Omitted rather than emptied: .rp-sec-count has a background, so a
        // team with no recorded names would otherwise wear a blank pill that
        // reads as a broken badge rather than as a zero.
        aliases.length
          ? `<span class="rp-sec-count">${aliases.length}</span>` : ""}</summary>
      <div class="rp-sec-body">
        <a class="rp-btn is-ghost" style="margin-top:0"
           href="#/squad?team=${encodeURIComponent(t.team_id)}">Squad and staff &rarr;</a>
        <h2 class="rp-field-head">Also printed as</h2>
        ${aliases.length ? `<ul class="rp-alias-list">${aliases.map((a) => `
          <li><span>${esc(a.alias_text)}</span>${context.isAdmin ? `
            <button class="rp-btn is-quiet" type="button"
                    data-alias-remove="${a.id}">Remove</button>` : ""}</li>`).join("")}
          </ul>` : '<p class="rp-hint">No other names recorded yet.</p>'}

        <form data-alias-form autocomplete="off">
          <input class="rp-input" name="alias" maxlength="80"
                 placeholder="Add a name, e.g. MOYALE FC"
                 autocomplete="off" autocorrect="off" spellcheck="false">
          <button class="rp-btn is-ghost" type="submit">Add this name</button>
          <p class="rp-hint">Exactly as the graphic prints it. Nothing on the
            site changes — this is only how an import finds this team.</p>
        </form>

        ${context.isAdmin ? `
        <h2 class="rp-field-head">Name on the site</h2>
        <form data-team-rename autocomplete="off">
          <input class="rp-input" name="display_name" maxlength="80" required
                 value="${esc(t.display_name)}" autocapitalize="words">
          <button class="rp-btn is-ghost" type="submit">Save name</button>
          <p class="rp-hint">Readers see this on the standings table and every
            fixture line. The old name is kept above, so graphics still printing
            it keep resolving.</p>
        </form>` : ""}
      </div>
    </details>`;
}

/** Every team card on the screen. `redraw` re-runs the search, which is what
 *  brings a new alias back down from the database rather than assuming it
 *  landed. */
function wireTeamCards(host, redraw) {
  host.querySelectorAll("[data-team-card]").forEach((card) => {
    const teamId = card.dataset.teamId;

    card.querySelector("[data-alias-form]").addEventListener("submit", async (e) => {
      e.preventDefault();
      const f = e.target;
      const button = f.querySelector('button[type="submit"]');
      if (button.disabled) return;                 // rule 2
      const text = f.alias.value.trim();
      if (!text) return;
      button.disabled = true;
      button.textContent = "Adding…";
      const { error } = await supabase.rpc("add_team_alias", {
        p_team_id: teamId, p_alias_text: text,
      });
      button.disabled = false;
      button.textContent = "Add this name";
      if (error) { flash(humanError(error), "error", 8000); return; }
      // NO REBUILD. A team alias is read by the importer and by nothing the
      // site renders — src/search.py reads aliases for competition and club ids
      // only — so asking CI to rebuild the world for it would be a build that
      // changes no page.
      f.alias.value = "";
      flash(`“${text}” added.`, "ok");
      redraw();
    });

    // Two taps, like every other delete in this app: the first says what is
    // about to happen, the second does it. An alias is cheap to re-add, so the
    // ceremony stops at that.
    card.querySelectorAll("[data-alias-remove]").forEach((button) => {
      let armed = false;
      let timer = null;
      button.addEventListener("click", async () => {
        if (!armed) {
          armed = true;
          button.textContent = "Sure?";
          timer = setTimeout(() => { armed = false; button.textContent = "Remove"; },
                             4000);
          return;
        }
        clearTimeout(timer);
        button.disabled = true;
        button.textContent = "…";
        const { error } = await supabase.rpc("remove_team_alias", {
          p_alias_id: Number(button.dataset.aliasRemove),
        });
        if (error) {
          button.disabled = false;
          armed = false;
          button.textContent = "Remove";
          flash(humanError(error), "error");
          return;
        }
        flash("Name removed.", "ok");
        redraw();
      });
    });

    card.querySelector("[data-team-rename]")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const f = e.target;
      const button = f.querySelector('button[type="submit"]');
      if (button.disabled) return;
      button.disabled = true;
      button.textContent = "Saving…";
      const { error } = await supabase.rpc("rename_team", {
        p_team_id: teamId, p_display_name: f.display_name.value.trim(),
      });
      button.disabled = false;
      button.textContent = "Save name";
      if (error) { flash(humanError(error), "error", 8000); return; }
      // This one IS on the site — the standings table, every fixture line, the
      // club hub — so it is a change to published pages, exactly as a player
      // rename is.
      invalidateReference();
      requestRebuild();
      flash("Name saved.", "ok");
      redraw();
    });
  });
}


// ── Squad: who a team has, written down before the first team sheet ─────────
// #/squad?team=<team_id> (0057), reached from a card on #/teams.
//
// A SQUAD ARRIVES A FEW NAMES AT A TIME, SO EVERYTHING HERE IS ONE PERSON AT A
// TIME. The whole list off a club website goes through the same box as three
// names off a signing graphic: paste, check, add. Each line is its own save,
// a line that fails stays on screen with its reason, and nothing ever replaces
// the list whole — the save_lineup shape would make "add these three" mean
// "and forget the rest".
//
// WHO EACH NAME IS comes from squad.js: linked only to someone this team has
// already fielded or listed, unique or nothing; anyone else of a similar name
// is OFFERED with their club beside them (0034's rule), and the row waits for
// a tap rather than guessing. The greens around it still add.
//
// THE DETAILS COME AFTER. A pasted line carries a shirt and a position when
// the list printed them; a date of birth, an age and a photo are filled in on
// each person's row in the list, whenever they turn up. Nothing is required
// but the name.
//
// THE LIST IS REDRAWN BY KEY, never wholesale. Adding twenty players while a
// reporter has one row open half-way through typing a date of birth must not
// throw that row away — the team-sheet lesson (redraw-on-blur) again.

const SQUAD_BUCKET = "squad-media";

const squadPhotoUrl = (path) => (path
  ? supabase.storage.from(SQUAD_BUCKET).getPublicUrl(path).data.publicUrl : "");

/** Shrink a head shot and send it; returns the object name. 800px is plenty
 *  for a face and keeps the upload small on the connection this is for. */
async function uploadSquadPhoto(folder, personId, file) {
  const blob = await shrinkImage(file, 800, 0.82);
  const path = `${folder}/${personId}/${crypto.randomUUID()}.jpg`;
  const { error } = await supabase.storage.from(SQUAD_BUCKET)
    .upload(path, blob, { contentType: "image/jpeg", upsert: false });
  if (error) throw error;
  return path;
}

/** `limit` at a time, in order. A full squad is thirty lookups, and thirty at
 *  once on one bar of signal is thirty timeouts. */
async function inBatches(items, limit, work) {
  const out = new Array(items.length);
  let next = 0;
  async function lane() {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return out;
}

/** Everyone this team has fielded, scored through or had an assist from in
 *  this season, who is not on its list yet — the squad it already has.
 *
 *  A squad screen opened for the first time was empty even when the season's
 *  goals had already named most of the club, so the first job on it was
 *  retyping people the database knew. Season-scoped here, unlike clubSquad's
 *  chips: a squad list is this season's. Own goals excluded, because
 *  goals.team_id is the beneficiary. A failure is an empty answer — this is a
 *  shortcut, and the paste box below it still works. */
async function squadFromMatches(teamId, seasonId, listed) {
  const inSeason = (q) => q.eq("team_id", teamId).eq("matches.season_id", seasonId)
    .limit(1000);
  const [sheets, scorers, assists] = await Promise.all([
    inSeason(supabase.from("lineups").select("player_id,matches!inner(season_id)")),
    inSeason(supabase.from("goals").select("player_id,matches!inner(season_id)")
      .neq("goal_type", "own_goal")),
    inSeason(supabase.from("goals").select("assist_player_id,matches!inner(season_id)")
      .neq("goal_type", "own_goal")),
  ]);
  const ids = new Set([
    ...(sheets.data || []).map((r) => r.player_id),
    ...(scorers.data || []).map((r) => r.player_id),
    ...(assists.data || []).map((r) => r.assist_player_id),
  ].filter((id) => id && id !== UNKNOWN_PLAYER && !listed.has(id)));
  if (!ids.size) return [];
  const [{ data: people }, squad] = await Promise.all([
    supabase.from("players").select("player_id,full_name,known_as,position")
      .in("player_id", [...ids]),
    clubSquad(teamId),
  ]);
  return (people || []).map((p) => {
    // The shirt the chips would pre-fill — the season's commonest — so a
    // registration starts with the number reporters have actually typed.
    const known = squad.find((q) => q.player_id === p.player_id);
    return { player_id: p.player_id, name: playerLabel(p),
             shirt_number: known?.shirt_number || "", position: p.position || "" };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

async function loadSquad(teamId, seasonId) {
  const [team, players, staff, sources] = await Promise.all([
    supabase.from("teams").select("team_id,display_name").eq("team_id", teamId).limit(1),
    supabase.from("registrations")
      .select("player_id,shirt_number,players(full_name,known_as,position,dob,birth_year,photo_path)")
      .eq("team_id", teamId).eq("season_id", seasonId),
    supabase.from("team_staff")
      .select("official_id,role,officials(full_name,known_as,photo_path)")
      .eq("team_id", teamId).eq("season_id", seasonId).order("ord"),
    supabase.from("squad_sources").select("source_ref")
      .eq("team_id", teamId).eq("season_id", seasonId).limit(1),
  ]);
  if (team.error) throw team.error;
  if (players.error) throw players.error;
  // No team_staff yet means 0057 is not applied; the players half still works.
  if (staff.error) console.warn("[everyleague] team_staff unavailable:", staff.error);
  // The same for 0058. `null` rather than "", so the screen can tell "nothing
  // recorded" from "could not be read" and never offers to save over a list
  // it did not manage to load.
  if (sources.error) console.warn("[everyleague] squad_sources unavailable:", sources.error);
  return {
    sources: sources.error ? null : ((sources.data || [])[0]?.source_ref || ""),
    team: (team.data || [])[0] || null,
    players: (players.data || []).map((r) => squadPlayerFrom({
      player_id: r.player_id, shirt_number: r.shirt_number, ...(r.players || {}) })),
    staff: (staff.data || []).map((r) => squadStaffFrom({
      official_id: r.official_id, role: r.role, ...(r.officials || {}) })),
  };
}

/** One shape for a player whether it came from the table or from an RPC. */
const squadPlayerFrom = (r) => ({
  player_id: r.player_id,
  name: r.known_as || r.full_name || r.player_id,
  shirt_number: r.shirt_number || "",
  position: r.position || "",
  dob: r.dob || "",
  birth_year: r.birth_year || null,
  photo_path: r.photo_path || "",
});

const squadStaffFrom = (r) => ({
  official_id: r.official_id,
  name: r.known_as || r.full_name || r.official_id,
  role: r.role || "",
  photo_path: r.photo_path || "",
});

async function renderSquad(params) {
  const teamId = params.get("team") || "";
  const back = '<a class="rp-btn is-quiet" href="#/teams" style="margin-top:0">&larr; Teams</a>';
  if (!teamId) {
    h(`${back}<p class="rp-empty">Pick a team on the Teams screen first.</p>`);
    return;
  }
  h(`${back}<p class="rp-hint">Loading the squad…</p>`);

  const season = await activeSeason().catch(() => null);
  if (!season) {
    h(`${back}<p class="rp-empty">There is no active season to write a squad for.</p>`);
    return;
  }
  let loaded;
  let canEdit = false;
  try {
    [loaded, canEdit] = await Promise.all([
      loadSquad(teamId, season.season_id),
      supabase.rpc("can_name_team", { p_team_id: teamId })
        .then(({ data }) => Boolean(data), () => false),
    ]);
  } catch (error) {
    h(`${back}<p class="rp-empty">The squad could not be loaded.</p>`);
    flash(humanError(error), "error");
    return;
  }
  if (!loaded.team) {
    h(`${back}<p class="rp-empty">That team is not in the database.</p>`);
    return;
  }

  const state = {
    players: loaded.players,
    staff: loaded.staff,
    staged: [],          // pasted players, checked, not yet added
    stagedStaff: [],     // pasted staff, not yet added
    checking: false,
    adding: false,
  };
  let uid = 0;           // keys for staged rows, which have no id yet

  h(`${back}
     <h1 class="rp-login-head">${esc(loaded.team.display_name)}</h1>
     <p class="rp-login-sub">${esc(season.label)} squad and staff. Add the whole
       list at once or a few names at a time — each person saves on their own,
       and only the name is ever required.</p>
     ${canEdit ? "" : `<p class="rp-hint is-warn">You can read this squad but
       not change it: you do not report a competition this team plays in.</p>`}

     <h2 class="rp-field-head">Players <span class="rp-sec-count" data-player-count></span></h2>
     <div data-squad-players></div>

     ${canEdit ? `
     <h2 class="rp-field-head">Add players</h2>
     <form data-add-players autocomplete="off">
       <textarea class="rp-input rp-textarea" name="list" rows="6"
                 autocapitalize="words" spellcheck="false"
                 placeholder="One per line, e.g.&#10;1 Charles Thom GK&#10;7. John Banda&#10;Patrick Phiri | Forward | 24"></textarea>
       <p class="rp-hint">Paste a club's list or type a few names. A number in
         front is the shirt; GK, DF, MF or FW (or Goalkeeper, Defender…) is the
         position, and a heading like <em>Defenders</em> applies to the names
         under it. An age needs saying as one — <em>(23)</em> or
         <em>23 yrs</em> — or a column of its own.</p>
       <button class="rp-btn is-ghost" type="submit">Check these names</button>
     </form>
     <div data-squad-known></div>
     <div data-staged-players></div>` : ""}

     <h2 class="rp-field-head">Staff <span class="rp-sec-count" data-staff-count></span></h2>
     <div data-squad-staff></div>

     ${canEdit ? `
     <h2 class="rp-field-head">Add staff</h2>
     <form data-add-staff autocomplete="off">
       <textarea class="rp-input rp-textarea" name="list" rows="4"
                 autocapitalize="words" spellcheck="false"
                 placeholder="One per line, e.g.&#10;Audlow Makonyola - Head Coach&#10;Team Doctor: Fred Chiwambo"></textarea>
       <p class="rp-hint">Name and job, either way round — or the name on one
         line and the job on the next, the way a club's website lists them.
         The job is optional.</p>
       <button class="rp-btn is-ghost" type="submit">Check these names</button>
     </form>
     <div data-staged-staff></div>` : ""}

     ${loaded.sources !== null && (canEdit || loaded.sources) ? `
     <h2 class="rp-field-head">Sources (where is this squad from?)</h2>
     <form data-squad-sources autocomplete="off">
       <textarea class="rp-input rp-textarea" name="sources" rows="4" maxlength="2000"
                 autocorrect="off" spellcheck="false"${canEdit ? "" : " disabled"}
                 placeholder="One per line, e.g.&#10;https://www.karongaunitedfc.online/team&#10;Signing graphic on the club's Facebook, 3 Oct">${
         esc(loaded.sources)}</textarea>
       <p class="rp-hint">For the whole squad, not one per person. Never shown
         publicly — it is there so a shirt number or a date of birth can be
         checked later. Links, or plain words like &ldquo;team manager on
         WhatsApp&rdquo;.</p>
       ${canEdit ? '<button class="rp-btn is-ghost" type="submit">Save sources</button>' : ""}
     </form>` : ""}`);

  const playersHost = view.querySelector("[data-squad-players]");
  const staffHost = view.querySelector("[data-squad-staff]");
  const stagedHost = view.querySelector("[data-staged-players]");
  const knownHost = view.querySelector("[data-squad-known]");
  const stagedStaffHost = view.querySelector("[data-staged-staff]");

  // ── the list ───────────────────────────────────────────────────────────────

  const playerById = (id) => state.players.find((p) => p.player_id === id);
  const staffById = (id) => state.staff.find((s) => s.official_id === id);

  function thumb(path, fallback) {
    const url = squadPhotoUrl(path);
    return url
      ? `<img class="rp-squad-thumb" src="${esc(url)}" alt="" loading="lazy">`
      : `<span class="rp-squad-thumb is-empty">${esc(fallback)}</span>`;
  }

  function playerSummary(p) {
    const note = [p.position, sq.ageLabel(p)].filter(Boolean).join(" · ");
    // The shirt sits in the circle when there is no face to put there, and
    // beside the name when there is — once, either way.
    return `${thumb(p.photo_path, p.shirt_number || "–")}
      <span class="rp-sec-name">${p.photo_path && p.shirt_number
        ? `<b>${esc(p.shirt_number)}</b> ` : ""}${esc(p.name)}</span>${note ? `<span class="rp-sec-note">${esc(note)}</span>` : ""}`;
  }

  function staffSummary(s) {
    return `${thumb(s.photo_path, "")}
      <span class="rp-sec-name">${esc(s.name)}</span>${
        s.role ? `<span class="rp-sec-note">${esc(s.role)}</span>` : ""}`;
  }

  const photoField = (path, id) => `
    <label class="rp-label" for="${id}">Photo <span class="rp-optional">optional</span></label>
    <div class="rp-squad-photo">
      ${path ? `<img src="${esc(squadPhotoUrl(path))}" alt="" data-photo-preview>`
             : '<span class="rp-squad-thumb is-empty is-big" data-photo-preview></span>'}
      <div>
        <input class="rp-input" id="${id}" type="file" name="photo"
               accept="image/jpeg,image/png,image/webp">
        ${path ? `<label class="rp-inline"><input type="checkbox" name="clear_photo">
          Remove this photo</label>` : ""}
      </div>
    </div>`;

  function playerRowHtml(p) {
    const id = esc(p.player_id);
    const lock = canEdit ? "" : " disabled";
    // An age shown for a stored year, so resaving the row unchanged sends the
    // same year back; a stored date shows as the date and leaves age empty.
    const age = !p.dob && p.birth_year ? String(new Date().getFullYear() - p.birth_year) : "";
    return `
      <details class="rp-sec rp-squad-row" data-squad-player="${id}">
        <summary>${playerSummary(p)}</summary>
        <div class="rp-sec-body">
          <form data-squad-edit autocomplete="off">
            <div class="rp-squad-pair">
              <div>
                <label class="rp-label" for="sq-shirt-${id}">Shirt</label>
                <input class="rp-input" id="sq-shirt-${id}" name="shirt_number"
                       inputmode="numeric" maxlength="3" value="${esc(p.shirt_number)}"${lock}>
              </div>
              <div>
                <label class="rp-label" for="sq-pos-${id}">Position</label>
                <select class="rp-input" id="sq-pos-${id}" name="position"${lock}>
                  ${["", ...sq.POSITIONS].map((pos) => `<option value="${pos}"${
                    pos === p.position ? " selected" : ""}>${pos || "—"}</option>`).join("")}
                </select>
              </div>
            </div>
            <div class="rp-squad-pair">
              <div>
                <label class="rp-label" for="sq-dob-${id}">Date of birth</label>
                <input class="rp-input" id="sq-dob-${id}" name="dob" type="date"
                       value="${esc(p.dob)}"${lock}>
              </div>
              <div>
                <label class="rp-label" for="sq-age-${id}">or age</label>
                <input class="rp-input" id="sq-age-${id}" name="age" inputmode="numeric"
                       maxlength="2" value="${esc(age)}"${lock}>
              </div>
            </div>
            <p class="rp-hint">A date of birth when you have one; an age when
              that is all the list says. Either is optional.</p>
            ${canEdit ? photoField(p.photo_path, `sq-photo-${id}`) : ""}
            ${canEdit ? `<div class="rp-btn-row">
              <button class="rp-btn" type="submit">Save</button>
              <button class="rp-btn is-quiet" type="button" data-remove>Remove</button>
            </div>` : ""}
            <p class="rp-hint">Spelling wrong? <a href="#/players?q=${
              encodeURIComponent(p.name)}">Rename them in Players</a> — every
              page that names them follows.</p>
          </form>
        </div>
      </details>`;
  }

  function staffRowHtml(s) {
    const id = esc(s.official_id);
    return `
      <details class="rp-sec rp-squad-row" data-squad-staff="${id}">
        <summary>${staffSummary(s)}</summary>
        <div class="rp-sec-body">
          <form data-staff-edit autocomplete="off">
            <label class="rp-label" for="st-role-${id}">Job</label>
            <input class="rp-input" id="st-role-${id}" name="role" maxlength="60"
                   value="${esc(s.role)}" list="rp-staff-roles" autocapitalize="sentences"
                   ${canEdit ? "" : "disabled"}>
            ${canEdit ? photoField(s.photo_path, `st-photo-${id}`) : ""}
            ${canEdit ? `<div class="rp-btn-row">
              <button class="rp-btn" type="submit">Save</button>
              <button class="rp-btn is-quiet" type="button" data-remove>Remove</button>
            </div>` : ""}
          </form>
        </div>
      </details>`;
  }

  const fromHtml = (html) => {
    const t = document.createElement("template");
    t.innerHTML = html.trim();
    return t.content.firstElementChild;
  };

  /** Keyed redraw: an existing row keeps its node — and so whatever is typed
   *  in it and whether it is open — and only its summary line is rewritten. */
  function drawList(host, rows, keyAttr, keyOf, rowHtml, summary, wire, empty) {
    const existing = new Map([...host.querySelectorAll(`[${keyAttr}]`)]
      .map((n) => [n.getAttribute(keyAttr), n]));
    const frag = document.createDocumentFragment();
    rows.forEach((r) => {
      let node = existing.get(keyOf(r));
      if (node) {
        node.querySelector("summary").innerHTML = summary(r);
      } else {
        node = fromHtml(rowHtml(r));
        wire(node, keyOf(r));
      }
      frag.appendChild(node);
    });
    host.replaceChildren(frag);
    if (!rows.length) host.innerHTML = `<p class="rp-empty">${empty}</p>`;
  }

  function drawPlayers() {
    drawList(playersHost, sq.sortSquad(state.players), "data-squad-player",
      (p) => p.player_id, playerRowHtml, playerSummary, wirePlayerRow,
      "No players yet.");
    view.querySelector("[data-player-count]").textContent = state.players.length || "";
  }

  function drawStaff() {
    drawList(staffHost, state.staff, "data-squad-staff",
      (s) => s.official_id, staffRowHtml, staffSummary, wireStaffRow,
      "No staff yet.");
    view.querySelector("[data-staff-count]").textContent = state.staff.length || "";
  }

  /** Two taps, like every other removal in this app. */
  function armRemove(button, label, act) {
    let armed = false;
    let timer = null;
    button.addEventListener("click", async () => {
      if (button.disabled) return;
      if (!armed) {
        armed = true;
        button.textContent = "Sure?";
        timer = setTimeout(() => { armed = false; button.textContent = label; }, 4000);
        return;
      }
      clearTimeout(timer);
      armed = false;
      button.disabled = true;
      button.textContent = "Removing…";
      await act();
      button.disabled = false;
      button.textContent = label;
    });
  }

  /** The photo half of a row's save. A failed upload does not stop the rest of
   *  the row saving — it is reported, and the file stays chosen for a retry. */
  async function photoFor(form, folder, personId) {
    if (form.clear_photo?.checked) return "";
    const file = form.photo?.files?.[0];
    if (!file) return null;
    try {
      return await uploadSquadPhoto(folder, personId, file);
    } catch (error) {
      console.warn("[everyleague] squad photo upload failed:", error);
      flash(/unsupported/.test(error?.message || "")
        ? "That photo is not a JPEG, PNG or WebP. The rest was saved."
        : "The photo did not upload — the rest was saved. Try the photo again.",
      "error", 8000);
      return undefined;     // "leave it alone", distinct from cleared
    }
  }

  function wirePhotoPreview(form) {
    form.photo?.addEventListener("change", () => {
      const file = form.photo.files?.[0];
      const old = form.querySelector("[data-photo-preview]");
      if (!file || !old) return;
      const img = document.createElement("img");
      img.dataset.photoPreview = "";
      img.alt = "";
      img.src = URL.createObjectURL(file);
      old.replaceWith(img);
    });
  }

  function wirePlayerRow(node, playerId) {
    const form = node.querySelector("[data-squad-edit]");
    if (!canEdit || !form) return;
    wirePhotoPreview(form);

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const button = form.querySelector('button[type="submit"]');
      if (button.disabled) return;
      // A date wins; an age is used only when there is no date; both empty
      // clears both. The edit form shows every field, so whole is right here.
      const dob = form.dob.value.trim();
      const ageText = form.age.value.trim();
      const age = ageText ? sq.ageFrom(ageText) : null;
      if (!dob && ageText && age === null) {
        flash("An age is a number between 10 and 75.", "error");
        return;
      }
      button.disabled = true;
      button.textContent = "Saving…";
      const photo = await photoFor(form, "players", playerId);
      const { data, error } = await supabase.rpc("save_squad_player", {
        p_team_id: teamId, p_season_id: season.season_id, p_player_id: playerId,
        p_shirt_number: form.shirt_number.value.trim(),
        p_position: form.position.value,
        p_dob: dob,
        p_birth_year: dob ? null : (age === null ? "" : String(sq.birthYearFromAge(age))),
        p_photo_path: photo === undefined ? null : photo,
      });
      button.disabled = false;
      button.textContent = "Save";
      if (error) { flash(humanError(error), "error", 8000); return; }
      Object.assign(playerById(playerId), squadPlayerFrom(data));
      if (photo !== null && photo !== undefined) {
        // The row's photo field is drawn from the saved path; redraw that one
        // row so the remove box matches what is now stored.
        node.replaceWith(fromHtml(playerRowHtml(playerById(playerId))));
        const fresh = playersHost.querySelector(`[data-squad-player="${CSS.escape(playerId)}"]`);
        if (fresh) { fresh.open = true; wirePlayerRow(fresh, playerId); }
      }
      drawPlayers();
      invalidateSquad(teamId);
      // Position renders on a profile with no team sheet behind it.
      requestRebuild();
      flash("Saved.", "ok");
    });

    armRemove(form.querySelector("[data-remove]"), "Remove", async () => {
      const { error } = await supabase.rpc("remove_squad_player", {
        p_team_id: teamId, p_season_id: season.season_id, p_player_id: playerId,
      });
      if (error) { flash(humanError(error), "error"); return; }
      const name = playerById(playerId)?.name || "Player";
      state.players = state.players.filter((p) => p.player_id !== playerId);
      drawPlayers();
      invalidateSquad(teamId);
      flash(`${name} removed from the squad. Their matches and goals are untouched.`, "ok");
    });
  }

  function wireStaffRow(node, officialId) {
    const form = node.querySelector("[data-staff-edit]");
    if (!canEdit || !form) return;
    wirePhotoPreview(form);

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const button = form.querySelector('button[type="submit"]');
      if (button.disabled) return;
      button.disabled = true;
      button.textContent = "Saving…";
      const photo = await photoFor(form, "staff", officialId);
      const { data, error } = await supabase.rpc("save_squad_staff", {
        p_team_id: teamId, p_season_id: season.season_id, p_official_id: officialId,
        p_role: form.role.value.trim(),
        p_photo_path: photo === undefined ? null : photo,
      });
      button.disabled = false;
      button.textContent = "Save";
      if (error) { flash(humanError(error), "error", 8000); return; }
      Object.assign(staffById(officialId), squadStaffFrom(data));
      if (photo !== null && photo !== undefined) {
        node.replaceWith(fromHtml(staffRowHtml(staffById(officialId))));
        const fresh = staffHost.querySelector(`[data-squad-staff="${CSS.escape(officialId)}"]`);
        if (fresh) { fresh.open = true; wireStaffRow(fresh, officialId); }
      }
      drawStaff();
      // NO REBUILD: no page renders team_staff yet.
      flash("Saved.", "ok");
    });

    armRemove(form.querySelector("[data-remove]"), "Remove", async () => {
      const { error } = await supabase.rpc("remove_squad_staff", {
        p_team_id: teamId, p_season_id: season.season_id, p_official_id: officialId,
      });
      if (error) { flash(humanError(error), "error"); return; }
      const name = staffById(officialId)?.name || "They";
      state.staff = state.staff.filter((s) => s.official_id !== officialId);
      drawStaff();
      flash(`${name} removed from the staff.`, "ok");
    });
  }

  // ── adding players ─────────────────────────────────────────────────────────

  const ready = (r) => r.kind === "new" || r.kind === "linked" || r.kind === "squad"
    || (r.kind === "choose" && r.choice);

  function stagedStatus(r) {
    const extra = [r.dob ? `born ${r.dob}` : "", r.age !== null ? `age ${r.age}` : ""]
      .filter(Boolean).join(", ");
    const tail = extra ? ` · ${esc(extra)}` : "";
    if (r.error) return `<em class="is-bad">${esc(r.error)}</em>`;
    if (r.kind === "squad") {
      return `<em class="is-good">Already in the squad as ${esc(r.match_name)} — saving
        updates their row${tail}</em>`;
    }
    if (r.kind === "linked") {
      return `<em class="is-good">Has played for this team as ${esc(r.match_name)}${tail}</em>`;
    }
    if (r.kind === "new") return `<em class="is-good">New player${tail}</em>`;
    return `<em class="is-warn">Someone of a similar name is already in the
      database. Who is this?${tail}</em>
      <select class="rp-input" data-stage-choice>
        <option value="">Choose…</option>
        ${r.options.map((o) => `<option value="${esc(o.player_id)}"${
          r.choice === o.player_id ? " selected" : ""}>${esc(o.name)}${
          o.teams ? ` — ${esc(o.teams)}` : " — no club yet"}</option>`).join("")}
        <option value="new"${r.choice === "new" ? " selected" : ""}>A different person — add as new</option>
      </select>`;
  }

  function drawStaged() {
    if (!stagedHost) return;
    if (state.checking) {
      stagedHost.innerHTML = '<p class="rp-hint">Checking names…</p>';
      return;
    }
    if (!state.staged.length) { stagedHost.innerHTML = ""; return; }
    const n = state.staged.filter(ready).length;
    const waiting = state.staged.length - n;
    stagedHost.innerHTML = `
      <ul class="rp-stage-list">
        ${state.staged.map((r) => `
          <li class="rp-stage-row${r.kind === "choose" && !r.choice ? " is-warn" : ""}${
            r.error ? " is-bad" : ""}" data-stage="${r.key}">
            <div class="rp-stage-line">
              <input class="rp-input rp-stage-shirt" data-stage-shirt inputmode="numeric"
                     maxlength="3" value="${esc(r.shirt_number)}" aria-label="Shirt">
              <span class="rp-stage-name">${esc(r.name)}</span>
              <select class="rp-input rp-stage-pos" data-stage-pos aria-label="Position">
                ${["", ...sq.POSITIONS].map((pos) => `<option value="${pos}"${
                  pos === r.position ? " selected" : ""}>${pos || "—"}</option>`).join("")}
              </select>
              <button class="rp-x" type="button" data-stage-drop
                      aria-label="Leave ${esc(r.name)} out">×</button>
            </div>
            ${stagedStatus(r)}
          </li>`).join("")}
      </ul>
      <div class="rp-btn-row">
        <button class="rp-btn" type="button" data-stage-add${n && !state.adding ? "" : " disabled"}>${
          state.adding ? "Adding…" : `Add ${n} to the squad`}</button>
        <button class="rp-btn is-quiet rp-stage-clear" type="button" data-stage-clear>Clear</button>
      </div>
      ${waiting ? `<p class="rp-hint is-warn">${waiting} waiting for you to say who
        they are. The rest add without them.</p>` : ""}`;

    stagedHost.querySelectorAll("[data-stage]").forEach((li) => {
      const row = state.staged.find((r) => String(r.key) === li.dataset.stage);
      // Text boxes write to state and never redraw (the redraw-on-blur
      // lesson); only a <select> may, because its change lands when it closes.
      li.querySelector("[data-stage-shirt]").addEventListener("input", (e) => {
        row.shirt_number = e.target.value.trim();
      });
      li.querySelector("[data-stage-pos]").addEventListener("change", (e) => {
        row.position = e.target.value;
      });
      li.querySelector("[data-stage-choice]")?.addEventListener("change", (e) => {
        row.choice = e.target.value;
        row.error = "";
        drawStaged();
      });
      li.querySelector("[data-stage-drop]").addEventListener("click", () => {
        state.staged = state.staged.filter((r) => r !== row);
        drawStaged();
      });
    });
    stagedHost.querySelector("[data-stage-clear]").addEventListener("click", () => {
      state.staged = [];
      drawStaged();
    });
    stagedHost.querySelector("[data-stage-add]").addEventListener("click", addStaged);
  }

  // The players this team already has, offered as one tap into the staging
  // list below — where they arrive green, with the shirt the sheets agree on,
  // and add through the same "Add N" as anything pasted. Nothing is saved by
  // the tap; the reporter sees who before they are added.
  let known = [];
  function drawKnown() {
    if (!knownHost) return;
    const listed = new Set([...state.players.map((p) => p.player_id),
                            ...state.staged.map((r) => r.player_id).filter(Boolean)]);
    const left = known.filter((p) => !listed.has(p.player_id));
    knownHost.innerHTML = left.length ? `
      <div class="rp-card rp-known">
        <p class="rp-hint" style="margin-top:0"><b>${left.length}
          ${left.length === 1 ? "player has" : "players have"}</b> played, scored
          or made an assist for ${esc(loaded.team.display_name)} this season and
          ${left.length === 1 ? "is" : "are"} not on this list.</p>
        <button class="rp-btn is-ghost" type="button" data-stage-known>Check and add
          ${left.length === 1 ? "them" : `all ${left.length}`}</button>
      </div>` : "";
    knownHost.querySelector("[data-stage-known]")?.addEventListener("click", () => {
      state.staged = state.staged.concat(left.map((p) => ({
        name: p.name, shirt_number: p.shirt_number, position: p.position,
        dob: "", age: null, kind: "linked", player_id: p.player_id,
        match_name: p.name, key: ++uid, choice: "", error: "",
      })));
      drawStaged();
      drawKnown();
      stagedHost?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }
  if (canEdit && knownHost) {
    squadFromMatches(teamId, season.season_id,
                     new Set(state.players.map((p) => p.player_id)))
      .then((rows) => { known = rows; drawKnown(); })
      .catch((err) => console.warn("[everyleague] squad from matches failed:", err));
  }

  view.querySelector("[data-add-players]")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (state.checking) return;
    const form = e.target;
    const lines = sq.dedupeLines(sq.parseSquadList(form.list.value));
    if (!lines.length) { flash("There are no names in that box.", "error"); return; }
    state.checking = true;
    drawStaged();
    // Who this team already has: its list, and everyone it has fielded or
    // scored through. A lookup that fails costs links, never the lines.
    const played = (await clubSquad(teamId)).filter((p) => p.player_id);
    const registered = state.players.map((p) => ({ player_id: p.player_id, name: p.name }));
    const already = new Set(state.staged.map((r) => sq.normalizeName(r.name)));
    const fresh = lines.filter((l) => !already.has(sq.normalizeName(l.name)));
    const resolved = await inBatches(fresh, 4, async (line) => {
      let res = sq.resolveSquadName(line.name, { teamId, registered, played });
      if (res.kind === "new") {
        const candidates = await searchPlayers(line.name).catch(() => []);
        res = sq.resolveSquadName(line.name, { teamId, registered, played, candidates });
      }
      return { ...line, ...res, match_name: res.name || "", name: line.name,
               key: ++uid, choice: "", error: "" };
    });
    state.staged = state.staged.concat(resolved);
    state.checking = false;
    // The box is emptied only once every line is safely staged below it.
    form.list.value = "";
    drawStaged();
  });

  async function addStaged() {
    if (state.adding) return;
    const rows = state.staged.filter(ready);
    if (!rows.length) return;
    state.adding = true;
    drawStaged();
    let added = 0;
    await inBatches(rows, 3, async (row) => {
      row.error = "";
      let playerId = row.kind === "choose" && row.choice !== "new" ? row.choice : row.player_id;
      if (!playerId) {
        const { data, error } = await supabase.rpc("create_player", {
          p_full_name: row.name, p_force: Boolean(row.kind === "choose" && row.force),
        });
        if (error) { row.error = humanError(error); return; }
        playerId = (Array.isArray(data) ? data[0] : data)?.player_id;
        if (!playerId) { row.error = "That player could not be created. Try again."; return; }
        // Once minted, a retry must reuse this id rather than mint another.
        row.kind = "linked";
        row.player_id = playerId;
        row.match_name = row.name;
      }
      // NULL for anything the line did not say, so adding someone already in
      // the database never clears a fact another reporter entered.
      const { data, error } = await supabase.rpc("save_squad_player", {
        p_team_id: teamId, p_season_id: season.season_id, p_player_id: playerId,
        p_shirt_number: row.shirt_number || null,
        p_position: row.position || null,
        p_dob: row.dob || null,
        p_birth_year: !row.dob && row.age !== null
          ? String(sq.birthYearFromAge(row.age)) : null,
      });
      if (error) { row.error = humanError(error); return; }
      const saved = squadPlayerFrom(data);
      const have = playerById(saved.player_id);
      if (have) Object.assign(have, saved);
      else state.players.push(saved);
      row.done = true;
      added += 1;
    });
    state.staged = state.staged.filter((r) => !r.done);
    state.adding = false;
    drawStaged();
    drawPlayers();
    drawKnown();
    if (added) {
      invalidateSquad(teamId);
      requestRebuild();
    }
    const failed = state.staged.filter((r) => r.error).length;
    flash(failed
      ? `${added} added. ${failed} could not be — each says why above.`
      : `${added} added to the squad.`, failed ? "error" : "ok", failed ? 8000 : 4000);
  }

  // ── adding staff ───────────────────────────────────────────────────────────

  function drawStagedStaff() {
    if (!stagedStaffHost) return;
    if (!state.stagedStaff.length) { stagedStaffHost.innerHTML = ""; return; }
    stagedStaffHost.innerHTML = `
      <ul class="rp-stage-list">
        ${state.stagedStaff.map((r) => `
          <li class="rp-stage-row${r.error ? " is-bad" : ""}" data-stage="${r.key}">
            <div class="rp-stage-line">
              <span class="rp-stage-name">${esc(r.name)}</span>
              <button class="rp-x" type="button" data-stage-drop
                      aria-label="Leave ${esc(r.name)} out">×</button>
            </div>
            <input class="rp-input" data-stage-role maxlength="60" list="rp-staff-roles"
                   value="${esc(r.role)}" placeholder="Job, e.g. Assistant coach"
                   aria-label="Job" autocapitalize="sentences">
            ${r.error ? `<em class="is-bad">${esc(r.error)}</em>` : ""}
          </li>`).join("")}
      </ul>
      <div class="rp-btn-row">
        <button class="rp-btn" type="button" data-stage-add${state.adding ? " disabled" : ""}>${
          state.adding ? "Adding…" : `Add ${state.stagedStaff.length} to the staff`}</button>
        <button class="rp-btn is-quiet rp-stage-clear" type="button" data-stage-clear>Clear</button>
      </div>`;
    stagedStaffHost.querySelectorAll("[data-stage]").forEach((li) => {
      const row = state.stagedStaff.find((r) => String(r.key) === li.dataset.stage);
      li.querySelector("[data-stage-role]").addEventListener("input", (e) => {
        row.role = e.target.value;
      });
      li.querySelector("[data-stage-drop]").addEventListener("click", () => {
        state.stagedStaff = state.stagedStaff.filter((r) => r !== row);
        drawStagedStaff();
      });
    });
    stagedStaffHost.querySelector("[data-stage-clear]").addEventListener("click", () => {
      state.stagedStaff = [];
      drawStagedStaff();
    });
    stagedStaffHost.querySelector("[data-stage-add]").addEventListener("click", addStagedStaff);
  }

  view.querySelector("[data-add-staff]")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const form = e.target;
    const rows = sq.parseStaffList(form.list.value);
    if (!rows.length) { flash("There are no names in that box.", "error"); return; }
    state.stagedStaff = state.stagedStaff.concat(
      rows.map((r) => ({ ...r, key: ++uid, error: "" })));
    form.list.value = "";
    drawStagedStaff();
  });

  async function addStagedStaff() {
    if (state.adding || !state.stagedStaff.length) return;
    state.adding = true;
    drawStagedStaff();
    let added = 0;
    await inBatches(state.stagedStaff, 3, async (row) => {
      row.error = "";
      // create_official is idempotent on name and kind, so a head coach typed
      // here is the same id the match screen's coach box finds on Saturday.
      if (!row.official_id) {
        const { data, error } = await supabase.rpc("create_official", {
          p_full_name: row.name, p_kind: "coach",
        });
        if (error) { row.error = humanError(error); return; }
        row.official_id = (Array.isArray(data) ? data[0] : data)?.official_id || "";
        if (!row.official_id) { row.error = "That name could not be saved. Try again."; return; }
      }
      const { data, error } = await supabase.rpc("save_squad_staff", {
        p_team_id: teamId, p_season_id: season.season_id,
        p_official_id: row.official_id, p_role: row.role.trim() || null,
      });
      if (error) { row.error = humanError(error); return; }
      const saved = squadStaffFrom(data);
      const have = staffById(saved.official_id);
      if (have) Object.assign(have, saved);
      else state.staff.push(saved);
      row.done = true;
      added += 1;
    });
    state.stagedStaff = state.stagedStaff.filter((r) => !r.done);
    state.adding = false;
    drawStagedStaff();
    drawStaff();
    const failed = state.stagedStaff.length;
    flash(failed
      ? `${added} added. ${failed} could not be — each says why above.`
      : `${added} added to the staff.`, failed ? "error" : "ok", failed ? 8000 : 4000);
  }

  // One list of common jobs for every job box on the screen. A datalist, so
  // "Second Assistant Coach" is still one keystroke away from "Assistant coach".
  view.insertAdjacentHTML("beforeend", `<datalist id="rp-staff-roles">${
    sq.STAFF_ROLES.map((r) => `<option value="${esc(r)}">`).join("")}</datalist>`);

  // ── sources ────────────────────────────────────────────────────────────────
  // Written whole, like the match screen's source box: the text on screen IS
  // the list, so a blank save clears it. Never reaches a page, so no rebuild.
  view.querySelector("[data-squad-sources]")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.target;
    const button = form.querySelector('button[type="submit"]');
    if (!button || button.disabled) return;
    button.disabled = true;
    button.textContent = "Saving…";
    const { data, error } = await supabase.rpc("set_squad_sources", {
      p_team_id: teamId, p_season_id: season.season_id,
      p_source_ref: form.sources.value,
    });
    button.disabled = false;
    button.textContent = "Save sources";
    // On failure the box keeps exactly what was typed.
    if (error) { flash(humanError(error), "error", 8000); return; }
    // Only if nothing was typed while the save was in flight.
    if (form.sources.value.trim() === String(data ?? "").trim()) {
      form.sources.value = data || "";
    }
    flash(data ? "Sources saved." : "Sources cleared.", "ok");
  });

  drawPlayers();
  drawStaff();
}

/** A saved squad changes what the team-sheet editor offers as chips. */
function invalidateSquad(teamId) {
  delete referenceCache[`squad:${teamId}`];
}

/** Every cached squad — a rename does not say which teams the player is in. */
function invalidateSquads() {
  Object.keys(referenceCache).forEach((key) => {
    if (key.startsWith("squad:")) delete referenceCache[key];
  });
}


async function signOut() {
  await supabase.auth.signOut();
  context = null;
  // The next person to sign in on this phone must not see the last one's
  // fixture list, or a competition menu built from their assignments.
  invalidateHome();
  invalidateReference();
  location.hash = "#/login";
}

// ── Trending ─────────────────────────────────────────────────────────────────
// THE FRONT OF EVERYLEAGUE.CO, EDITABLE WITHOUT A DEPLOY.
//
// The homepage used to lead with one card written into build.py as an
// f-string. Changing a sentence on it meant editing Python and pushing to
// main, so it was changed roughly never and the first thing a reader saw was
// usually last month's story — at one point it was still inviting people to
// follow a final that had been played and lost.
//
// This is the lite CMS behind that slot (0030): write a card, put a photo on
// it, point it at a page on the site, publish. Three states, and the middle
// one is the point:
//
//   Drafts    written, not on the site. Thursday's weekend preview.
//   On site   live, in the carousel, in the order set here.
//   Archive   taken down and KEPT. Last month's preview is the skeleton of
//             this month's, which is what Duplicate is for.
//
// Admin only, in the router and in Postgres both — every write below is an
// is_admin()-gated RPC, so a reporter who reaches this URL gets a refusal from
// the database and not just a hidden button.
//
// EVERY CHANGE THAT TOUCHES A LIVE CARD NUDGES A REBUILD, and only those do.
// The site is static: publishing a card puts it in the database and nowhere a
// reader can see it until GitHub Actions runs. Saving a draft changes no
// published page and asking CI to rebuild the world for it would be a build
// that does nothing.

const TRENDING_BUCKET = "trending-media";
const TRENDING_HEADLINE_MAX = 90;
const TRENDING_BODY_MAX = 400;
// Matches src/trending.py. Above this the homepage is carrying more photos
// than a phone on an expensive connection should be asked to fetch — a warning
// on the screen, never a refusal, because which card comes down is an
// editorial decision and not this app's.
const TRENDING_COMFORTABLE_LIVE = 5;

// Tappable suggestions rather than a fixed enum. The column is free text on
// purpose — the useful set is not knowable in advance — but a card that says
// "Weekend preview" this week and "Weekend Preview!!" next week is exactly the
// inconsistency this screen exists to fix, so the common ones are one tap.
//
// These are only the STARTING vocabulary. trendingLabels() adds every label
// already used on any card, so a label typed once through ＋ is a chip from
// then on. That is why nothing new was stored to remember them: the cards
// already are the record of what this site calls things, and a second list of
// "known labels" would be one more thing to keep in step with them.
const TRENDING_EYEBROWS = [
  "Weekend preview", "Matchday review", "Player of the week",
  "Top scorers", "Team of the week", "Cup special", "Transfer news",
];

/** The chip row: the presets, then everything already in use, deduped.
 *
 *  Case-insensitively, keeping the first spelling seen — so the presets win
 *  the casing and "weekend preview" typed in a hurry does not become a second
 *  chip beside "Weekend preview". Used labels sort alphabetically after the
 *  presets rather than by recency: a row that reorders itself between renders
 *  makes the tap you were about to make land on something else.
 */
function trendingLabels(cards) {
  const out = [];
  const seen = new Set();
  const add = (label) => {
    const key = (label || "").trim().toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(label.trim());
  };
  TRENDING_EYEBROWS.forEach(add);
  const used = cards.map((c) => c.eyebrow || "").filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
  used.forEach(add);
  return out;
}

const sameLabel = (a, b) =>
  (a || "").trim().toLowerCase() === (b || "").trim().toLowerCase();

const TRENDING_TABS = [
  ["suggested", "Suggested"],
  ["live", "On the site"],
  ["draft", "Drafts"],
  ["archived", "Archive"],
];

const TRENDING_STATUS_WORD = {
  live: "On the site", draft: "Draft", archived: "Archived",
};

/** Every card, drafts and archive included. Public read (the cards are
 *  published on the homepage), so this needs no special key — the WRITES are
 *  what is gated. */
async function loadTrending() {
  const { data, error } = await supabase.from("trending")
    .select("card_id,status,eyebrow,headline,body,link_url,link_label," +
            "image_path,image_alt,image_credit,sort_order,published_at,updated_at," +
            "live_until,suggestion_key")
    .order("sort_order", { ascending: true })
    .order("card_id", { ascending: true });
  if (error) throw error;
  return data || [];
}

/** The cards the build worked out for this week (0077), or [] — a missing
 *  file (a local build, a deploy still running) is no suggestions, never an
 *  error: the rest of the screen works exactly as it did before them. Same
 *  origin as the portal, so no key and no CORS. */
async function loadSuggestions() {
  try {
    const res = await fetch("suggestions.json", { cache: "no-store" });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data.suggestions) ? data.suggestions : [];
  } catch {
    return [];
  }
}

/** The build's picture for a suggestion — a match's link-preview card —
 *  brought into the trending bucket, because a card's photo is a bucket
 *  object (0030) and the homepage must not depend on a second origin.
 *  Returns "" rather than throwing: a card that publishes without its photo
 *  beats an approval that fails over one. */
async function importSuggestionImage(url) {
  if (!url) return "";
  try {
    const res = await fetch(url, { cache: "force-cache" });
    if (!res.ok) return "";
    return await uploadTrendingImage(await res.blob());
  } catch {
    return "";
  }
}

/** The bucket is public — the static site has to be able to <img src> the
 *  result and a signed URL would expire long before the next rebuild. */
function trendingImageUrl(path) {
  if (!path) return "";
  return supabase.storage.from(TRENDING_BUCKET).getPublicUrl(path).data.publicUrl;
}

/** Shrink and send one photo; returns its object name.
 *
 *  The path is dated rather than keyed on the card, because an image is
 *  uploaded BEFORE a new card has an id — and because duplicating a card
 *  copies the path, so an object never belonged to exactly one card anyway.
 *  Nothing here ever deletes an object: see 0030's header.
 */
async function uploadTrendingImage(file) {
  const blob = await shrinkImage(file);
  const now = new Date();
  const folder = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const path = `${folder}/${crypto.randomUUID()}.jpg`;
  const { error } = await supabase.storage.from(TRENDING_BUCKET)
    .upload(path, blob, { contentType: "image/jpeg", upsert: false });
  if (error) throw error;
  return path;
}

/** What the card will look like on the homepage. Not decoration: the whole
 *  ask was a front page that grips, and a headline that is three words too
 *  long is obvious here and invisible in a form field. */
function trendingPreview(card) {
  // A suggestion's picture is still a URL on the site (image_url); it only
  // becomes a bucket object when the suggestion is approved.
  const url = card.image_url || trendingImageUrl(card.image_path);
  return `
    <div class="rp-trend-preview" data-trend-preview>
      ${url ? `<img src="${esc(url)}" alt="${esc(card.image_alt || "")}">`
            : '<div class="rp-trend-noimg">No photo</div>'}
      <div class="rp-trend-text">
        ${card.eyebrow ? `<span class="rp-trend-eyebrow">${esc(card.eyebrow)}</span>` : ""}
        <span class="rp-trend-title">${esc(card.headline || "Untitled")}</span>
        ${card.body ? `<span class="rp-trend-copy">${esc(card.body)}</span>` : ""}
        ${card.link_url
          ? `<span class="rp-trend-cta">${esc(card.link_label || "Read more")} &rarr;</span>`
          : ""}
        ${card.image_path && card.image_credit
          ? `<span class="rp-trend-credit">Photo: ${esc(card.image_credit)}</span>`
          : ""}
      </div>
    </div>`;
}

/** The editor. One function for a new card and an existing one — it is the
 *  same form either way, which is also why save_trending_card is one RPC. */
function trendingFields(card, labels) {
  const c = card || {};
  return `
    <label class="rp-label" for="tr-eyebrow-${esc(c.card_id || "new")}">Label</label>
    <input class="rp-input" id="tr-eyebrow-${esc(c.card_id || "new")}" name="eyebrow"
           maxlength="40" autocapitalize="sentences" autocomplete="off"
           value="${esc(c.eyebrow || "")}" placeholder="Weekend preview">
    <div class="rp-chip-row" data-eyebrow-chips>
      ${labels.map((e) =>
        `<button class="rp-chip${sameLabel(c.eyebrow, e) ? " is-on" : ""}" type="button"
                 data-eyebrow="${esc(e)}">${esc(e)}</button>`).join("")}
      <button class="rp-chip is-add" type="button" data-eyebrow-new
              aria-label="Write a new label" title="Write a new label">＋</button>
    </div>
    <p class="rp-hint">Tap one, or <strong>＋</strong> to write your own — the
      box above takes anything. A label you use once is a chip here from then
      on, so the site keeps calling the same thing the same name.</p>

    <label class="rp-label" for="tr-headline-${esc(c.card_id || "new")}">Headline</label>
    <input class="rp-input" id="tr-headline-${esc(c.card_id || "new")}" name="headline"
           maxlength="${TRENDING_HEADLINE_MAX}" required autocapitalize="sentences"
           autocomplete="off" value="${esc(c.headline || "")}"
           placeholder="The journey to the final">
    <p class="rp-hint" data-count="headline"></p>

    <label class="rp-label" for="tr-body-${esc(c.card_id || "new")}">Words</label>
    <textarea class="rp-input rp-textarea" id="tr-body-${esc(c.card_id || "new")}"
              name="body" rows="4" maxlength="${TRENDING_BODY_MAX}"
              autocapitalize="sentences"
              placeholder="Two or three sentences. Say what happened, not that something happened."
              >${esc(c.body || "")}</textarea>
    <p class="rp-hint" data-count="body"></p>

    <label class="rp-label" for="tr-link-${esc(c.card_id || "new")}">Link</label>
    <div class="rp-btn-row">
      <input class="rp-input" id="tr-link-${esc(c.card_id || "new")}" name="link_url"
             autocapitalize="off" autocorrect="off" spellcheck="false"
             autocomplete="off" value="${esc(c.link_url || "")}"
             placeholder="/scorchers/">
      <button class="rp-btn is-quiet" type="button" data-open-link>Open</button>
    </div>
    <p class="rp-hint">Where the card goes when it is tapped — almost always a
      page on this site, written from the slash: <code>/scorchers/</code>,
      <code>/matches/</code>, <code>/players/CAF_MW_000123.html</code>.
      An outside link must start with <code>https://</code>. Open it first;
      a card pointing at a 404 is worse than no card. Leave it blank for a
      card that is only an announcement.</p>

    <label class="rp-label" for="tr-linklabel-${esc(c.card_id || "new")}">Button</label>
    <input class="rp-input" id="tr-linklabel-${esc(c.card_id || "new")}" name="link_label"
           maxlength="40" autocapitalize="sentences" autocomplete="off"
           value="${esc(c.link_label || "")}" placeholder="Read more">

    <h2 class="rp-field-head">Photo</h2>
    <input class="rp-input" type="file" name="photo"
           accept="image/jpeg,image/png,image/webp">
    <p class="rp-hint" data-upload-note>Landscape works best — the card crops to
      a wide box. Large photos are shrunk on the phone before sending, so this
      works on a slow connection. Choosing one replaces what is there when you
      save.</p>
    <input type="hidden" name="image_path" value="${esc(c.image_path || "")}">
    <input type="hidden" name="image_url" value="${esc(c.image_url || "")}">
    ${c.image_path || c.image_url ? `
      <button class="rp-btn is-quiet" type="button" data-drop-photo>Remove photo</button>` : ""}

    <label class="rp-label" for="tr-credit-${esc(c.card_id || "new")}">Photo credit</label>
    <input class="rp-input" id="tr-credit-${esc(c.card_id || "new")}" name="image_credit"
           maxlength="80" autocapitalize="words" autocomplete="off"
           value="${esc(c.image_credit || "")}" placeholder="FAM Media">
    <p class="rp-hint">Whose photo it is — a club, an association, a
      photographer. It renders small under the card as “Photo: …”, and only
      when the card has a photo. Worth filling in on anything that is not your
      own picture.</p>

    <label class="rp-label" for="tr-alt-${esc(c.card_id || "new")}">Photo description</label>
    <input class="rp-input" id="tr-alt-${esc(c.card_id || "new")}" name="image_alt"
           maxlength="140" autocapitalize="sentences" autocomplete="off"
           value="${esc(c.image_alt || "")}" placeholder="Optional">
    <p class="rp-hint">Read aloud to somebody who cannot see the photo — so it
      describes the picture and carries no byline, which is what the credit
      above is for. Leave it blank when the headline already says the same
      thing.</p>`;
}

// The move arrows sit OUTSIDE the <details> so a card can be reordered
// without opening it — a phone reading "3 of 3" and wanting it first
// shouldn't have to expand every card between here and there. (Buttons
// can't nest inside <summary> either, so outside is also where they have
// to live.)
function trendingMoveControl(cardId, index, total) {
  return `
    <div class="rp-trend-move" role="group" aria-label="Reorder on the homepage">
      <button class="rp-trend-arrow" type="button" data-move="up"
              data-card-id="${esc(cardId)}" aria-label="Move earlier"
              ${index === 0 ? "disabled" : ""}>&uarr;</button>
      <button class="rp-trend-arrow" type="button" data-move="down"
              data-card-id="${esc(cardId)}" aria-label="Move later"
              ${index === total - 1 ? "disabled" : ""}>&darr;</button>
    </div>`;
}

function trendingCard(card, index, total, labels) {
  const live = card.status === "live";
  const details = `
    <details class="rp-sec" data-trend-card="${esc(card.card_id)}">
      <summary>${esc(card.headline)}
        <span class="rp-sec-count">${esc(TRENDING_STATUS_WORD[card.status])}${
          live ? ` · ${index + 1} of ${total}` : ""}${
          live && card.live_until ? ` · ${esc(sgx.windowNote(card, new Date()))}` : ""}</span></summary>
      <div class="rp-sec-body">
        ${trendingPreview(card)}

        ${card.live_until ? `<p class="rp-hint rp-trend-window">${
          esc(sgx.windowNote(card, new Date()))}. It was approved from a
          suggestion, so it takes itself off the homepage then.</p>` : ""}

        ${live ? `<p class="rp-hint">The first card is the one most people
          see — the carousel starts there and most readers never swipe. Use
          the &uarr;&darr; beside the card to reorder it.</p>` : ""}

        <form class="rp-form" data-trend-form autocomplete="off">
          ${trendingFields(card, labels)}
          <button class="rp-btn" type="submit">Save changes</button>
        </form>

        <h2 class="rp-field-head">Where it is</h2>
        <div class="rp-chip-row">
          ${TRENDING_TABS.map(([key, label]) =>
            `<button class="rp-chip${card.status === key ? " is-on" : ""}"
                     type="button" data-status="${esc(key)}"
                     aria-pressed="${card.status === key}">${esc(label)}</button>`
          ).join("")}
        </div>
        <p class="rp-hint">${live
          ? "On the site now. Archiving takes it down and keeps it here."
          : "Not on the site. Tap “On the site” to publish it."}${
          card.published_at
            ? ` First published ${esc(formatDate(card.published_at.slice(0, 10)))}.`
            : ""}</p>

        <h2 class="rp-field-head">Reuse</h2>
        <div class="rp-btn-row">
          <button class="rp-btn is-ghost" type="button" data-duplicate>Duplicate</button>
          <button class="rp-btn is-quiet" type="button" data-delete>Delete</button>
        </div>
        <p class="rp-hint">A duplicate arrives as a draft with the same photo
          and link — the quick way to turn last month's preview into this
          month's. Deleting is for a card typed by mistake; to take one off the
          site and keep it, archive it instead.</p>
      </div>
    </details>`;

  if (!live) return details;
  return `
    <div class="rp-trend-item">
      ${trendingMoveControl(card.card_id, index, total)}
      ${details}
    </div>`;
}

async function renderTrending(params) {
  if (!context.isAdmin) {
    h(`<a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
       <p class="rp-empty">Only an administrator can change the homepage.</p>`);
    return;
  }

  h(`<div class="rp-loading"><span class="rp-spinner" aria-hidden="true"></span>
       <p>Loading the homepage…</p></div>`);

  let cards, offered;
  try {
    [cards, offered] = await Promise.all([loadTrending(), loadSuggestions()]);
  } catch (error) {
    h(`<a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
       <p class="rp-empty">Could not load the homepage cards.</p>`);
    flash(humanError(error), "error");
    return;
  }

  // The suggestions are classified against EVERY card, archive included: one
  // that was approved and later taken down was still answered.
  const suggested = sgx.classify(offered, cards, new Date());
  const pending = suggested.filter((x) => x.state === "new").length;
  // With no tab named, open where the work is: suggestions waiting, else
  // what is on the site.
  const tab = TRENDING_TABS.some(([k]) => k === params.get("tab"))
    ? params.get("tab") : pending ? "suggested" : "live";

  const live = cards.filter((c) => c.status === "live");
  // The archive reads newest-first: it is a history, and the card somebody
  // wants to duplicate is nearly always the last one down.
  const shown = tab === "live" ? live
    : cards.filter((c) => c.status === tab)
        .sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));

  const counts = {};
  TRENDING_TABS.forEach(([key]) => {
    counts[key] = key === "suggested" ? pending
      : cards.filter((c) => c.status === key).length;
  });

  // Built from EVERY card, not just the tab on screen: a label used on an
  // archived card a year ago is exactly the one worth offering again.
  const labels = trendingLabels(cards);

  const tabs = TRENDING_TABS.map(([key, label]) =>
    `<a class="ops-tab${key === tab ? " is-on" : ""}" href="#/trending?tab=${key}"
       >${esc(label)} <em>${counts[key]}</em></a>`).join("");

  const heavy = live.length > TRENDING_COMFORTABLE_LIVE
    ? `<p class="rp-hint rp-trend-warn">${live.length} cards are on the site.
       Every one is a photo the homepage has to load; ${TRENDING_COMFORTABLE_LIVE}
       or fewer keeps it quick on a phone. Archive the older ones.</p>`
    : "";

  const blank = {
    suggested: "Nothing to approve right now. Each weekend the site suggests "
        + "cards of its own: a preview from Monday, and a round-up, upsets and "
        + "a Player of the Week shortlist from Monday to Thursday.",
    live: "Nothing is on the homepage. Until a card is published the site "
        + "shows the built-in Scorchers card, exactly as it always has.",
    draft: "No drafts. Write one below and it stays here until you publish it.",
    archived: "Nothing archived yet. Cards taken off the site land here.",
  }[tab];

  h(`
    <a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
    <h1 class="rp-login-head">Homepage</h1>
    <p class="rp-login-sub">The cards at the top of everyleague.co. Write one,
      give it a photo and a link, publish it. They go live at the next build —
      a minute or two after you publish.</p>

    <nav class="ops-tabs">${tabs}</nav>
    ${heavy}

    <details class="rp-sec" data-trend-new>
      <summary>＋ Write a card</summary>
      <div class="rp-sec-body">
        <form class="rp-form" data-trend-form autocomplete="off">
          ${trendingFields(null, labels)}
          <button class="rp-btn" type="submit">Save as draft</button>
          <p class="rp-hint">It is saved as a draft — nothing reaches the
            homepage until you publish it.</p>
        </form>
      </div>
    </details>

    <div data-trend-list>
      ${tab === "suggested"
        ? suggestionList(suggested, labels) || `<p class="rp-empty">${blank}</p>`
        : shown.map((c, i) => trendingCard(c, i, shown.length, labels)).join("")
          || `<p class="rp-empty">${blank}</p>`}
    </div>
  `);

  wireTrending(tab);
  if (tab === "suggested") wireSuggestions(suggested, tab);
}

// ── Suggested (0077) ─────────────────────────────────────────────────────────
// Cards the build worked out — a weekend preview, a round-up, the Golden
// Boot race, upsets, a Player of the Week shortlist — drawn exactly as the
// homepage would draw them, each one tap from the site. The point is that the
// slot stops depending on somebody remembering to write a card every weekend;
// the human is still the one who decides it goes up.
//
// Publish sends the build's words untouched. "Edit first" opens the ordinary
// editor filled in, and ITS Publish sends what is in the boxes — same RPC,
// same key, same window, so an edited approval is still recognised as this
// suggestion and still takes itself down on time.

function suggestionList(suggested, labels) {
  return suggested.map((x, i) => {
    if (x.state === "approved") {
      const where = x.card.status === "live"
        ? `On the site${x.card.live_until ? ` · ${esc(sgx.windowNote(x.card, new Date()))}` : ""}`
        : esc(TRENDING_STATUS_WORD[x.card.status] || x.card.status);
      return `
        <div class="rp-offer is-done">
          <span class="rp-offer-done">✓ ${esc(x.card.headline)}</span>
          <span class="rp-hint">${where} ·
            <a href="#/trending?tab=${esc(x.card.status)}">see it</a></span>
        </div>`;
    }
    if (x.state !== "new") return "";
    const fields = { ...x, card_id: `sg${i}`, image_credit: "" };
    return `
      <section class="rp-offer" data-offer="${i}">
        ${trendingPreview(x)}
        <p class="rp-hint">${esc(x.why)} Comes off the homepage after
          ${esc(sgx.untilLabel(x.live_until))}.</p>
        <div class="rp-btn-row">
          <button class="rp-btn" type="button" data-offer-publish>Publish</button>
          <button class="rp-btn is-ghost" type="button" data-offer-edit>Edit first</button>
        </div>
        <div data-offer-editor hidden>
          <form class="rp-form" data-trend-form data-offer-form autocomplete="off">
            ${trendingFields(fields, labels)}
            <button class="rp-btn" type="submit">Publish</button>
          </form>
        </div>
      </section>`;
  }).join("");
}

function wireSuggestions(suggested, tab) {
  const reload = () => renderTrending(new URLSearchParams(`tab=${tab}`));
  const done = (noPhoto) => {
    requestRebuild();
    flash(noPhoto
      ? "Published without its picture (it could not be fetched) — it appears "
        + "on the homepage at the next build."
      : "Published — it appears on the homepage at the next build.",
      noPhoto ? "warn" : "ok");
    reload();
  };

  view.querySelectorAll("[data-offer]").forEach((host) => {
    const item = suggested[Number(host.dataset.offer)];
    const editor = host.querySelector("[data-offer-editor]");

    host.querySelector("[data-offer-edit]").onclick = (event) => {
      editor.hidden = !editor.hidden;
      event.target.textContent = editor.hidden ? "Edit first" : "Close the editor";
      if (!editor.hidden) editor.querySelector('[name="headline"]').focus();
    };

    const publish = host.querySelector("[data-offer-publish]");
    publish.onclick = async () => {
      let noPhoto = false;
      const ok = await trendingAction(publish, "Publishing…", async () => {
        const path = await importSuggestionImage(item.image_url);
        noPhoto = Boolean(item.image_url) && !path;
        const { error } = await supabase.rpc("publish_trending_suggestion",
          sgx.publishArgs(item, {}, path));
        if (error) throw error;
      });
      if (ok) done(noPhoto);
    };

    // The edited version. trendingArgs uploads a photo chosen here; with none
    // chosen, the suggestion's own picture comes along unless Remove photo
    // cleared it. Whatever fails, the boxes keep what was typed.
    const form = host.querySelector("[data-offer-form]");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const note = form.querySelector("[data-upload-note]");
      const button = form.querySelector('button[type="submit"]');
      let noPhoto = false;
      const ok = await trendingAction(button, "Publishing…", async () => {
        const { p_card_id: _unused, ...edits } = await trendingArgs(form, null, note);
        if (!edits.p_image_path && form.image_url.value) {
          edits.p_image_path = await importSuggestionImage(form.image_url.value);
          noPhoto = !edits.p_image_path;
        }
        const { error } = await supabase.rpc("publish_trending_suggestion",
          sgx.publishArgs(item, edits));
        if (error) throw error;
      });
      if (ok) done(noPhoto);
    });
  });
}

/** Read one editor form into the argument list save_trending_card takes,
 *  uploading a chosen photo first. Throws only on a failed upload — every
 *  other failure is the RPC's to report. */
async function trendingArgs(form, cardId, note) {
  let imagePath = form.image_path.value;
  const file = form.photo.files?.[0];
  if (file) {
    if (note) note.textContent = "Shrinking…";
    const blob = await shrinkImage(file);
    if (note) note.textContent = `Sending ${Math.round(blob.size / 1024)} KB…`;
    imagePath = await uploadTrendingImage(file);
  }
  return {
    p_card_id: cardId || null,
    p_eyebrow: form.eyebrow.value.trim(),
    p_headline: form.headline.value.trim(),
    p_body: form.body.value.trim(),
    p_link_url: form.link_url.value.trim(),
    p_link_label: form.link_label.value.trim(),
    p_image_path: imagePath,
    p_image_alt: form.image_alt.value.trim(),
    p_image_credit: form.image_credit.value.trim(),
  };
}

/** Lock a button, run, unlock. The portal's rule everywhere: a form NEVER
 *  loses what was typed into it, whatever comes back. */
async function trendingAction(button, busyLabel, fn) {
  if (button.disabled) return false;
  const original = button.textContent;
  button.disabled = true;
  button.textContent = busyLabel;
  try {
    await fn();
    return true;
  } catch (error) {
    flash(humanError(error), "error");
    button.disabled = false;
    button.textContent = original;
    return false;
  }
}

function wireTrending(tab) {
  const reload = () => renderTrending(new URLSearchParams(`tab=${tab}`));
  // A new card and a duplicate both land in drafts, so both go there to show
  // it. Assigning the hash it ALREADY holds fires no hashchange and would
  // leave the list looking as though nothing had been created — the same trap
  // renderLogin documents about its `next` redirect.
  const showDrafts = () => {
    if (tab === "draft") reload();
    else location.hash = "#/trending?tab=draft";
  };

  // The live counters under the headline and the body. A limit you only meet
  // by being refused is a limit you meet at the wrong moment.
  view.querySelectorAll("[data-trend-form]").forEach((form) => {
    const counters = [
      [form.headline, form.querySelector('[data-count="headline"]'), TRENDING_HEADLINE_MAX],
      [form.body, form.querySelector('[data-count="body"]'), TRENDING_BODY_MAX],
    ];
    counters.forEach(([field, out, max]) => {
      if (!field || !out) return;
      const paint = () => {
        const left = max - field.value.length;
        out.textContent = left > max / 4 ? "" : `${left} characters left`;
      };
      field.addEventListener("input", paint);
      paint();
    });

    // THE BOX IS THE TRUTH; THE CHIPS ARE A SHORTCUT TO IT. Every chip writes
    // into the field, and the lit chip is worked out FROM the field — so
    // typing a label by hand lights its chip, and a label that matches no chip
    // simply lights none. Nothing here can put a value on a card that is not
    // the one on screen in the box.
    const chipRow = form.querySelector("[data-eyebrow-chips]");
    const paintChips = () => {
      const value = form.eyebrow.value.trim();
      chipRow.querySelectorAll("[data-eyebrow]").forEach((chip) =>
        chip.classList.toggle("is-on",
          Boolean(value) && sameLabel(chip.dataset.eyebrow, value)));
    };
    chipRow.querySelectorAll("[data-eyebrow]").forEach((chip) => {
      chip.onclick = () => {
        // Tapping the lit chip takes the label off — one tap to add, one to
        // remove, the same gesture in both directions.
        const on = chip.classList.contains("is-on");
        form.eyebrow.value = on ? "" : chip.dataset.eyebrow;
        paintChips();
      };
    });
    // ＋ empties the box and puts the cursor in it. It is not a second way to
    // store a label — a new one becomes a chip by being SAVED on a card, which
    // is why there is nothing here to confirm.
    chipRow.querySelector("[data-eyebrow-new]").onclick = () => {
      form.eyebrow.value = "";
      paintChips();
      form.eyebrow.focus();
    };
    form.eyebrow.addEventListener("input", paintChips);

    // Check the link before publishing a card that points at it. A new tab,
    // never this one: the form is full of unsaved words.
    form.querySelector("[data-open-link]").onclick = () => {
      const href = form.link_url.value.trim();
      if (!href) { flash("There is no link to open.", "warn"); return; }
      window.open(href, "_blank", "noopener");
    };

    form.querySelector("[data-drop-photo]")?.addEventListener("click", (e) => {
      form.image_path.value = "";
      form.image_url.value = "";
      form.photo.value = "";
      // The credit goes with the photo it credits. The site already drops an
      // orphaned one, so leaving it would be invisible — right up until a NEW
      // photo went on this card and inherited somebody else's byline.
      form.image_credit.value = "";
      e.target.remove();
      const preview = form.closest(".rp-sec-body, .rp-offer")
        ?.querySelector("[data-trend-preview] img");
      if (preview) preview.replaceWith(
        Object.assign(document.createElement("div"),
          { className: "rp-trend-noimg", textContent: "No photo" }));
      flash("Photo and credit removed here — save the card to make it stick.", "warn");
    });
  });

  // A new card.
  const fresh = view.querySelector("[data-trend-new]");
  const newForm = fresh.querySelector("[data-trend-form]");
  newForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const note = newForm.querySelector("[data-upload-note]");
    const button = newForm.querySelector('button[type="submit"]');
    const ok = await trendingAction(button, "Saving…", async () => {
      const args = await trendingArgs(newForm, null, note);
      const { error } = await supabase.rpc("save_trending_card", args);
      if (error) throw error;
    });
    // NO requestRebuild: a draft changes no published page.
    if (ok) {
      flash("Saved as a draft.", "ok");
      showDrafts();
    }
  });

  // Reorder arrows — outside the per-card <details>, so wired on their own.
  view.querySelectorAll("[data-move]").forEach((button) => {
    button.onclick = async () => {
      const ok = await trendingAction(button, "…", async () => {
        const { error } = await supabase.rpc("move_trending_card", {
          p_card_id: button.dataset.cardId, p_direction: button.dataset.move,
        });
        if (error) throw error;
      });
      if (!ok) return;
      requestRebuild();
      reload();
    };
  });

  // Every existing card.
  view.querySelectorAll("[data-trend-card]").forEach((host) => {
    const cardId = host.dataset.trendCard;
    const wasLive = tab === "live";
    const form = host.querySelector("[data-trend-form]");

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const note = form.querySelector("[data-upload-note]");
      const button = form.querySelector('button[type="submit"]');
      const ok = await trendingAction(button, "Saving…", async () => {
        const args = await trendingArgs(form, cardId, note);
        const { error } = await supabase.rpc("save_trending_card", args);
        if (error) throw error;
      });
      if (!ok) return;
      // Only a card that is ON the site has changed a published page.
      if (wasLive) requestRebuild();
      flash(wasLive ? "Saved — the homepage updates at the next build."
                    : "Saved.", "ok");
      reload();
    });

    host.querySelectorAll("[data-status]").forEach((chip) => {
      chip.onclick = async () => {
        const next = chip.dataset.status;
        // The chip for where the card already IS does nothing. It has to stay
        // on screen — it is what says where the card is — but running the RPC
        // would nudge a rebuild of the whole site for a tap that changed
        // nothing.
        if (chip.classList.contains("is-on")) return;
        const ok = await trendingAction(chip, "…", async () => {
          const { error } = await supabase.rpc("set_trending_status", {
            p_card_id: cardId, p_status: next,
          });
          if (error) throw error;
        });
        if (!ok) return;
        // Either leaving the site or arriving on it changes the homepage.
        if (wasLive || next === "live") requestRebuild();
        flash(next === "live"
          ? "Published — it appears on the homepage at the next build."
          : `Moved to ${TRENDING_STATUS_WORD[next].toLowerCase()}.`, "ok");
        reload();
      };
    });

    host.querySelector("[data-duplicate]").onclick = async (event) => {
      const ok = await trendingAction(event.target, "Copying…", async () => {
        const { error } = await supabase.rpc("duplicate_trending_card", {
          p_card_id: cardId,
        });
        if (error) throw error;
      });
      // The copy is a draft, so nothing published moved.
      if (ok) {
        flash("Copied into drafts.", "ok");
        showDrafts();
      }
    };

    // Two taps, never a browser dialog — the same rule the merge picker
    // follows, and for the same reason: a confirm() blocks every other event
    // on a page being read on a phone with a bad connection.
    const del = host.querySelector("[data-delete]");
    let armed = false;
    del.onclick = async () => {
      if (!armed) {
        armed = true;
        del.textContent = "Tap again to delete for good";
        del.classList.add("is-danger");
        return;
      }
      const ok = await trendingAction(del, "Deleting…", async () => {
        const { error } = await supabase.rpc("delete_trending_card", {
          p_card_id: cardId,
        });
        if (error) throw error;
      });
      if (!ok) return;
      if (wasLive) requestRebuild();
      flash("Deleted.", "ok");
      reload();
    };
  });
}


// ── Ideas ────────────────────────────────────────────────────────────────────
// #/ideas — everything worth doing to the site, from a 28px stepper to "move
// to a private repo", on one board (0075). Administrators only, reading
// included: none of it is football, and the tables are deliberately not a
// Dataset tab, because data/canonical/ is public.
//
// A phone sees one lane at a time under a strip of tabs; from 900px every
// lane is a column. It is the SAME markup either way — every lane is drawn,
// and on a phone CSS shows the selected one — so there is no second renderer
// to drift. ✓ ticks an idea off into the Archive; nothing finished is ever
// deleted, and Reopen puts it back where it was.
//
// The rules (sorting, the tag filter, "#ui !high", which card ▲ swaps with)
// are in ideas.js, tested in tests/js/test_ideas.mjs.

// What the board is showing, kept for the session so a save, a tab tap or a
// lane rename does not forget the filter the admin was in. Not in the URL
// (only the lane is): a search box that rewrote the hash on every keystroke
// would re-route and lose its own focus.
//
// `drafts` is what has been typed into an open card and not saved, keyed by
// idea_id. A save elsewhere redraws the board, and the board draws a draft
// over its row — so ticking one card off never wipes what was half-typed into
// another. Cleared on that card's own save.
const ideasState = {
  lanes: [], ideas: [], lane: null,
  sort: "manual", tags: [], text: "", outcome: "", quick: "",
  open: new Set(), drafts: new Map(),
};

async function loadIdeas() {
  const [lanes, open, closed] = await Promise.all([
    supabase.from("idea_lanes").select("*").order("sort_order"),
    supabase.from("ideas").select("*").is("closed_at", null),
    // The archive only ever grows, and the newest 200 is more history than
    // anyone scrolls; search runs over what was loaded.
    supabase.from("ideas").select("*").not("closed_at", "is", null)
      .order("closed_at", { ascending: false }).limit(200),
  ]);
  for (const res of [lanes, open, closed]) if (res.error) throw res.error;
  ideasState.lanes = ix.sortLanes(lanes.data);
  ideasState.ideas = [...open.data, ...closed.data];
}

const ideaById = (id) => ideasState.ideas.find((i) => i.idea_id === id);
const laneName = (id) => ideasState.lanes.find((l) => l.lane_id === id)?.name || "";
const openInLane = (laneId) => ix.sortIdeas(
  ideasState.ideas.filter((i) => ix.isOpen(i) && i.lane_id === laneId), "manual");

function ideasReplace(row) {
  const at = ideasState.ideas.findIndex((i) => i.idea_id === row.idea_id);
  if (at < 0) ideasState.ideas.push(row);
  else ideasState.ideas[at] = row;
}

async function ideaUpdate(id, patch) {
  const { data, error } = await supabase.from("ideas").update(patch)
    .eq("idea_id", id).select().single();
  if (error) throw error;
  ideasReplace(data);
  return data;
}

/** The card editor's values: the unsaved draft if there is one, else the row. */
function ideaDraft(idea) {
  return ideasState.drafts.get(idea.idea_id) || {
    title: idea.title, notes: idea.notes || "",
    tags: (idea.tags || []).join(", "),
    priority: idea.priority, size: idea.size || "",
  };
}

function ideaMeta(idea) {
  const bits = [...(idea.tags || [])];
  if (idea.size) bits.push(ix.SIZES.find((s) => s.value === idea.size)?.label.toLowerCase());
  if (ix.isOpen(idea)) {
    bits.push(ix.ageLabel(idea.created_at));
  } else {
    const when = new Date(idea.closed_at)
      .toLocaleDateString("en-GB", { day: "numeric", month: "short" });
    bits.unshift(`${idea.outcome === "dropped" ? "Dropped" : "Done"} ${when}`);
  }
  if (idea.notes) bits.push("notes");
  return bits.filter(Boolean).join(" · ");
}

function ideaChips(name, options, current) {
  return options.map((o) => `
    <button class="rp-chip${String(o.value) === String(current) ? " is-on" : ""}"
            type="button" data-${name}="${esc(o.value)}">${esc(o.label)}</button>`).join("");
}

function ideaEditor(idea, laneList) {
  const d = ideaDraft(idea);
  const manual = ideasState.sort === "manual";
  const index = laneList.findIndex((i) => i.idea_id === idea.idea_id);
  const own = ix.tagsFromText(d.tags).map((t) => t.toLowerCase());
  const tagChips = ix.allTags(ideasState.ideas).map((t) => `
    <button class="rp-chip${own.includes(t.toLowerCase()) ? " is-on" : ""}"
            type="button" data-tag-toggle="${esc(t)}">${esc(t)}</button>`).join("");
  return `
    <form class="rp-form rp-idea-form" data-idea-form autocomplete="off">
      <label class="rp-label" for="idea-title-${idea.idea_id}">Idea</label>
      <input class="rp-input" id="idea-title-${idea.idea_id}" name="title"
             maxlength="${ix.TITLE_MAX}" value="${esc(d.title)}">
      <label class="rp-label" for="idea-notes-${idea.idea_id}">Notes</label>
      <textarea class="rp-input rp-idea-notes" id="idea-notes-${idea.idea_id}"
                name="notes" rows="4" maxlength="${ix.NOTES_MAX}"
                placeholder="Why, how, links…">${esc(d.notes)}</textarea>
      <label class="rp-label" for="idea-tags-${idea.idea_id}">Tags</label>
      <input class="rp-input" id="idea-tags-${idea.idea_id}" name="tags"
             value="${esc(d.tags)}" placeholder="UI, Marketing">
      <div class="rp-chip-row" data-tag-chips>${tagChips}</div>
      <span class="rp-label">Priority</span>
      <div class="rp-chip-row" data-chip-group="priority">
        ${ideaChips("priority", ix.PRIORITIES, d.priority)}</div>
      <span class="rp-label">Size</span>
      <div class="rp-chip-row" data-chip-group="size">
        ${ideaChips("size", ix.SIZES, d.size)}</div>
      <label class="rp-label" for="idea-lane-${idea.idea_id}">Lane</label>
      <select class="rp-input" id="idea-lane-${idea.idea_id}" data-idea-lane>
        ${ideasState.lanes.map((l) => `<option value="${l.lane_id}"${
          l.lane_id === idea.lane_id ? " selected" : ""}>${esc(l.name)}</option>`).join("")}
      </select>
      <div class="rp-idea-order" role="group" aria-label="Order in this lane">
        <button class="rp-trend-arrow" type="button" data-idea-move="top"
                ${!manual || index <= 0 ? "disabled" : ""} aria-label="Move to the top">&#8676;</button>
        <button class="rp-trend-arrow" type="button" data-idea-move="up"
                ${!manual || index <= 0 ? "disabled" : ""} aria-label="Move up">&uarr;</button>
        <button class="rp-trend-arrow" type="button" data-idea-move="down"
                ${!manual || index >= laneList.length - 1 ? "disabled" : ""}
                aria-label="Move down">&darr;</button>
        ${manual ? "" : '<span class="rp-hint">Sort by My order to move it.</span>'}
      </div>
      <button class="rp-btn" type="submit">Save</button>
      <div class="rp-btn-row">
        <button class="rp-btn is-quiet" type="button" data-idea-drop>Drop it</button>
        <button class="rp-btn is-quiet" type="button" data-idea-delete>Delete</button>
      </div>
    </form>`;
}

function ideaArchived(idea) {
  return `
    ${idea.notes ? `<p class="rp-idea-notes-read">${esc(idea.notes)}</p>` : ""}
    <div class="rp-btn-row">
      <button class="rp-btn" type="button" data-idea-reopen>Reopen</button>
      <button class="rp-btn is-quiet" type="button" data-idea-delete>Delete</button>
    </div>`;
}

function ideaCard(idea, laneList) {
  const open = ix.isOpen(idea);
  const dot = { 1: "is-high", 2: "is-normal", 3: "is-low" }[idea.priority] || "is-normal";
  const unsaved = ideasState.drafts.has(idea.idea_id)
    ? ' <span class="rp-idea-unsaved">unsaved</span>' : "";
  return `
    <div class="rp-idea${open ? "" : ` is-${esc(idea.outcome)}`}" data-idea="${idea.idea_id}">
      <details class="rp-idea-card"${ideasState.open.has(idea.idea_id) ? " open" : ""}>
        <summary>
          <span class="rp-idea-dot ${dot}" aria-label="${
            esc(ix.PRIORITIES.find((p) => p.value === idea.priority)?.label || "")} priority"></span>
          <span class="rp-idea-text">
            <span class="rp-idea-title">${esc(idea.title)}${unsaved}</span>
            <span class="rp-idea-meta">${esc(ideaMeta(idea))}</span>
          </span>
        </summary>
        <div class="rp-idea-body">
          ${open ? ideaEditor(idea, laneList) : ideaArchived(idea)}
        </div>
      </details>
      ${open ? `<button class="rp-idea-tick" type="button" data-idea-tick
                  aria-label="Tick off: done">&#10003;</button>` : ""}
    </div>`;
}

function ideasBoardHtml() {
  const filter = { tags: ideasState.tags, text: ideasState.text };
  const filtering = ideasState.tags.length || ideasState.text.trim();
  if (ideasState.lane === "archive") {
    const list = ix.filterIdeas(ix.archivedIdeas(ideasState.ideas, ideasState.outcome), filter);
    return `<div class="rp-ideas-archive">${list.map((i) => ideaCard(i, [])).join("")
      || `<p class="rp-empty">${filtering || ideasState.outcome
        ? "Nothing in the archive matches."
        : "Nothing ticked off yet. Ideas you finish or drop land here."}</p>`}</div>`;
  }
  const lanes = ideasState.lanes.map((lane) => {
    const all = openInLane(lane.lane_id);
    const shown = ix.sortIdeas(ix.filterIdeas(all, filter), ideasState.sort);
    return `
      <section class="rp-ideas-lane${lane.lane_id === ideasState.lane ? " is-on" : ""}"
               data-lane-col="${lane.lane_id}">
        <h2 class="rp-ideas-lane-head"><a href="#/ideas?lane=${lane.lane_id}"
            data-lane-tab="${lane.lane_id}"><span data-lane-name>${esc(lane.name)}</span>
            <em>${all.length}</em></a></h2>
        ${shown.map((i) => ideaCard(i, all)).join("")
          || `<p class="rp-empty">${filtering ? "No ideas here match."
            : "Nothing here yet."}</p>`}
      </section>`;
  }).join("");
  return `<div class="rp-ideas-board">${lanes}</div>`;
}

function ideasTabsHtml() {
  const counts = ix.laneCounts(ideasState.ideas, ideasState.lanes);
  const closed = ideasState.ideas.filter((i) => !ix.isOpen(i)).length;
  const tab = (key, label, n) => `
    <a class="ops-tab${String(key) === String(ideasState.lane) ? " is-on" : ""}"
       href="#/ideas?lane=${key}" data-lane-tab="${key}"
       ><span data-lane-name>${esc(label)}</span> <em>${n}</em></a>`;
  return ideasState.lanes.map((l) => tab(l.lane_id, l.name, counts[l.lane_id])).join("")
    + tab("archive", "Archive", closed >= 200 ? "200+" : closed);
}

function ideasTagChipsHtml() {
  const on = ideasState.tags.map((t) => t.toLowerCase());
  return ix.allTags(ideasState.ideas, []).map((t) => `
    <button class="rp-chip${on.includes(t.toLowerCase()) ? " is-on" : ""}"
            type="button" data-filter-tag="${esc(t)}">${esc(t)}</button>`).join("");
}

function ideasLanesPanel() {
  const counts = ix.laneCounts(ideasState.ideas, ideasState.lanes);
  const lanes = ideasState.lanes;
  const rows = lanes.map((lane, i) => `
    <div class="rp-ideas-lane-row" data-lane-row="${lane.lane_id}">
      <input class="rp-input" value="${esc(lane.name)}" maxlength="${ix.LANE_NAME_MAX}"
             aria-label="Lane name" data-lane-rename>
      <button class="rp-trend-arrow" type="button" data-lane-move="up"
              ${i === 0 ? "disabled" : ""} aria-label="Move left">&uarr;</button>
      <button class="rp-trend-arrow" type="button" data-lane-move="down"
              ${i === lanes.length - 1 ? "disabled" : ""} aria-label="Move right">&darr;</button>
      <button class="rp-trend-arrow" type="button" data-lane-remove
              data-count="${counts[lane.lane_id]}"
              ${lanes.length < 2 ? "disabled" : ""} aria-label="Remove lane">&times;</button>
    </div>`).join("");
  return `
    <details class="rp-sec rp-ideas-lanes">
      <summary>&#9881; Edit lanes</summary>
      <div class="rp-sec-body">
        <p class="rp-hint">Rename a lane by typing over it. ↑↓ move it left
          and right on a wide screen. Done is not a lane: ✓ sends an idea to
          the Archive.</p>
        ${rows}
        <p class="rp-hint" data-lane-remove-note hidden></p>
        <form class="rp-ideas-quick" data-lane-add autocomplete="off">
          <input class="rp-input" name="lane_name" maxlength="${ix.LANE_NAME_MAX}"
                 placeholder="New lane, e.g. Waiting on FAM">
          <button class="rp-btn" type="submit">Add</button>
        </form>
      </div>
    </details>`;
}

async function renderIdeas(params) {
  view.classList.add("is-board");
  const back = '<a class="rp-btn is-quiet" href="#/">&larr; My matches</a>';
  if (!context.isAdmin) {
    h(`${back}<h1 class="rp-login-head">Ideas</h1>
       <p class="rp-empty">The ideas board is for administrators.</p>`);
    return;
  }
  // Drawn from memory while the fetch runs, when there is one: a tab tapped
  // on one bar of signal should not blank the board it is switching within.
  if (!ideasState.lanes.length) h(`${back}<p class="rp-empty">Loading ideas…</p>`);
  try {
    await loadIdeas();
  } catch (error) {
    if (error.code === "42P01" || error.code === "PGRST205") {
      h(`${back}<h1 class="rp-login-head">Ideas</h1>
         <p class="rp-empty">The ideas board is not set up on this server yet
           (migration 0075).</p>`);
      return;
    }
    if (!ideasState.lanes.length) {
      h(`${back}<p class="rp-empty">Could not load the ideas.</p>`);
      flash(humanError(error), "error");
      return;
    }
    flash(humanError(error), "error");
  }
  ideasState.lane = ix.pickLane(params?.get("lane"), ideasState.lanes);
  drawIdeas();
}

function drawIdeas() {
  const archive = ideasState.lane === "archive";
  h(`<div data-ideas-root>
    <a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
    <h1 class="rp-login-head">Ideas</h1>
    <p class="rp-login-sub">Everything worth doing to EveryLeague, big or
      small. Only administrators see this board.</p>

    <form class="rp-ideas-quick" data-quick-add autocomplete="off">
      <input class="rp-input" name="line" maxlength="${ix.TITLE_MAX + 80}"
             value="${esc(ideasState.quick)}" data-quick-input
             aria-label="New idea">
      <button class="rp-btn" type="submit">Add</button>
    </form>
    <p class="rp-hint">Type <b>#tag</b>, <b>!high</b> or <b>!low</b> in the
      line to file it as you add it.</p>

    <nav class="ops-tabs rp-ideas-tabs" data-ideas-tabs>${ideasTabsHtml()}</nav>

    <div class="rp-ideas-tools">
      <input class="rp-input" type="search" placeholder="Search ideas"
             value="${esc(ideasState.text)}" data-ideas-search aria-label="Search ideas">
      <select class="rp-input" data-ideas-sort aria-label="Sort" ${archive ? "hidden" : ""}>
        ${ix.SORTS.map((s) => `<option value="${s.key}"${
          s.key === ideasState.sort ? " selected" : ""}>${esc(s.label)}</option>`).join("")}
      </select>
      <select class="rp-input" data-ideas-outcome aria-label="Show" ${archive ? "" : "hidden"}>
        <option value="">Done and dropped</option>
        <option value="done"${ideasState.outcome === "done" ? " selected" : ""}>Done</option>
        <option value="dropped"${ideasState.outcome === "dropped" ? " selected" : ""}>Dropped</option>
      </select>
    </div>
    <div class="rp-chip-row rp-ideas-filter" data-ideas-tags>${ideasTagChipsHtml()}</div>

    <div data-ideas-board class="${archive ? "is-archive" : ""}"></div>

    ${ideasLanesPanel()}
  </div>`);
  paintQuickPlaceholder();
  wireIdeasChrome();
  drawIdeasBoard();
}

function paintQuickPlaceholder() {
  const input = view.querySelector("[data-quick-input]");
  if (!input) return;
  const target = ideasState.lane === "archive" ? ideasState.lanes[0]?.lane_id : ideasState.lane;
  input.placeholder = `Add an idea to ${laneName(target) || "the board"}…`;
}

/** Tabs and tag chips again, without touching the search box or the quick-add
 *  box — repainting those would take the cursor out of them. */
function paintIdeasChrome() {
  const tabs = view.querySelector("[data-ideas-tabs]");
  if (tabs) tabs.innerHTML = ideasTabsHtml();
  const tags = view.querySelector("[data-ideas-tags]");
  if (tags) tags.innerHTML = ideasTagChipsHtml();
  const archive = ideasState.lane === "archive";
  const sort = view.querySelector("[data-ideas-sort]");
  if (sort) sort.hidden = archive;
  const outcome = view.querySelector("[data-ideas-outcome]");
  if (outcome) outcome.hidden = !archive;
  view.querySelector("[data-ideas-board]")?.classList.toggle("is-archive", archive);
  paintQuickPlaceholder();
}

/** Switch lane without a re-route: the board is already in memory, and on a
 *  weak connection a tab tap that refetches everything is a tab tap that
 *  takes ten seconds. replaceState fires no hashchange, which is the point. */
function selectIdeasLane(key) {
  ideasState.lane = ix.pickLane(key, ideasState.lanes);
  history.replaceState(null, "", `#/ideas?lane=${ideasState.lane}`);
  paintIdeasChrome();
  drawIdeasBoard();
  // A wide screen shows every lane anyway; bring the chosen one into view.
  view.querySelector(`[data-lane-col="${ideasState.lane}"]`)
    ?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function wireIdeasChrome() {
  // Tabs here and column headings on the board are both [data-lane-tab], and
  // both are repainted, so one delegated listener serves all of them. On the
  // screen's own root, never on `view`, which outlives every screen (drawMatch's
  // stepper lesson).
  view.querySelector("[data-ideas-root]").onclick = (event) => {
    const tab = event.target.closest("[data-lane-tab]");
    if (tab) {
      event.preventDefault();
      selectIdeasLane(tab.dataset.laneTab);
      return;
    }
    const chip = event.target.closest("[data-filter-tag]");
    if (chip) {
      const tag = chip.dataset.filterTag;
      const on = ideasState.tags.some((t) => t.toLowerCase() === tag.toLowerCase());
      ideasState.tags = on
        ? ideasState.tags.filter((t) => t.toLowerCase() !== tag.toLowerCase())
        : [...ideasState.tags, tag];
      paintIdeasChrome();
      drawIdeasBoard();
    }
  };

  const quick = view.querySelector("[data-quick-add]");
  const quickInput = quick.querySelector("[data-quick-input]");
  quickInput.addEventListener("input", () => { ideasState.quick = quickInput.value; });
  quick.addEventListener("submit", async (event) => {
    event.preventDefault();
    const parsed = ix.parseQuickAdd(quickInput.value);
    if (!parsed.title) {
      flash("Type the idea first — the #tags and !high go with it.", "error");
      return;
    }
    const laneId = ideasState.lane === "archive" ? ideasState.lanes[0]?.lane_id : ideasState.lane;
    if (!laneId) { flash("Add a lane first (Edit lanes, below).", "error"); return; }
    const button = quick.querySelector('button[type="submit"]');
    let row = null;
    const ok = await trendingAction(button, "…", async () => {
      const { data, error } = await supabase.from("ideas").insert({
        title: parsed.title, tags: parsed.tags, priority: parsed.priority,
        lane_id: laneId, sort_order: ix.edgeOrder(openInLane(laneId), "top"),
      }).select().single();
      if (error) throw error;
      row = data;
    });
    if (!ok) return;     // the line stays in the box, exactly as typed
    button.disabled = false;
    button.textContent = "Add";
    ideasReplace(row);
    ideasState.quick = "";
    quickInput.value = "";
    if (ideasState.lane === "archive") ideasState.lane = laneId;
    flash(`Added to ${laneName(laneId)}.`, "ok", 2500);
    paintIdeasChrome();
    drawIdeasBoard();
    quickInput.focus();
  });

  const search = view.querySelector("[data-ideas-search]");
  search.addEventListener("input", () => {
    ideasState.text = search.value;
    drawIdeasBoard();
  });
  view.querySelector("[data-ideas-sort]").addEventListener("change", (event) => {
    ideasState.sort = event.target.value;
    drawIdeasBoard();
  });
  view.querySelector("[data-ideas-outcome]").addEventListener("change", (event) => {
    ideasState.outcome = event.target.value;
    drawIdeasBoard();
  });

  wireIdeasLanes();
}

function wireIdeasLanes() {
  const panel = view.querySelector(".rp-ideas-lanes");
  // Kept open across the redraw an add or a move causes.
  if (ideasState.open.has("lanes")) panel.open = true;
  panel.addEventListener("toggle", () => {
    if (panel.open) ideasState.open.add("lanes");
    else ideasState.open.delete("lanes");
  });

  panel.querySelectorAll("[data-lane-row]").forEach((row) => {
    const laneId = Number(row.dataset.laneRow);
    // A rename saves on `change`, which fires on the blur that is also the tap
    // onto the next control — so it patches the names in place and redraws
    // NOTHING (the team-sheet lesson, 0018's screen).
    const input = row.querySelector("[data-lane-rename]");
    input.addEventListener("change", async () => {
      const name = input.value.replace(/\s+/g, " ").trim();
      const lane = ideasState.lanes.find((l) => l.lane_id === laneId);
      if (!name) { input.value = lane.name; return; }
      if (name === lane.name) return;
      const { error } = await supabase.from("idea_lanes").update({ name })
        .eq("lane_id", laneId);
      if (error) { flash(humanError(error), "error"); return; }
      lane.name = name;
      input.value = name;
      view.querySelectorAll(`[data-lane-tab="${laneId}"] [data-lane-name]`)
        .forEach((el) => { el.textContent = name; });
      view.querySelectorAll(`[data-idea-lane] option[value="${laneId}"]`)
        .forEach((el) => { el.textContent = name; });
      paintQuickPlaceholder();
      flash("Lane renamed.", "ok", 2000);
    });

    row.querySelectorAll("[data-lane-move]").forEach((button) => {
      button.onclick = async () => {
        const updates = ix.moveUpdates(ideasState.lanes, laneId, button.dataset.laneMove, "lane_id");
        const ok = await trendingAction(button, "…", async () => {
          for (const u of updates) {
            const { error } = await supabase.from("idea_lanes")
              .update({ sort_order: u.sort_order }).eq("lane_id", u.id);
            if (error) throw error;
            ideasState.lanes.find((l) => l.lane_id === u.id).sort_order = u.sort_order;
          }
        });
        ideasState.lanes = ix.sortLanes(ideasState.lanes);
        if (ok) drawIdeas();
      };
    });

    // Two taps, never a confirm(). A lane holding open ideas moves them to
    // the first other lane before it goes; 0075 refuses to orphan one.
    const remove = row.querySelector("[data-lane-remove]");
    let armed = false;
    remove.onclick = async () => {
      const note = panel.querySelector("[data-lane-remove-note]");
      const lane = ideasState.lanes.find((l) => l.lane_id === laneId);
      const target = ideasState.lanes.find((l) => l.lane_id !== laneId);
      const count = Number(remove.dataset.count);
      if (!armed) {
        armed = true;
        remove.classList.add("is-danger");
        note.hidden = false;
        note.textContent = count
          ? `Tap × again to remove "${lane.name}". Its ${count} ${
              count === 1 ? "idea moves" : "ideas move"} to "${target.name}".`
          : `Tap × again to remove "${lane.name}".`;
        return;
      }
      const ok = await trendingAction(remove, "…", async () => {
        if (count) {
          const { error } = await supabase.from("ideas")
            .update({ lane_id: target.lane_id, sort_order: ix.edgeOrder(openInLane(target.lane_id), "bottom") })
            .eq("lane_id", laneId).is("closed_at", null);
          if (error) throw error;
        }
        const { error } = await supabase.from("idea_lanes").delete().eq("lane_id", laneId);
        if (error) throw error;
      });
      if (!ok) return;
      flash(`Removed "${lane.name}".`, "ok");
      await renderIdeas(new URLSearchParams(`lane=${
        ideasState.lane === laneId ? target.lane_id : ideasState.lane}`));
    };
  });

  const add = panel.querySelector("[data-lane-add]");
  add.addEventListener("submit", async (event) => {
    event.preventDefault();
    const name = add.elements.namedItem("lane_name").value.replace(/\s+/g, " ").trim();
    if (!name) return;
    const button = add.querySelector('button[type="submit"]');
    let row = null;
    const ok = await trendingAction(button, "…", async () => {
      const { data, error } = await supabase.from("idea_lanes").insert({
        name, sort_order: ix.edgeOrder(ideasState.lanes, "bottom"),
      }).select().single();
      if (error) throw error;
      row = data;
    });
    if (!ok) return;
    ideasState.lanes = ix.sortLanes([...ideasState.lanes, row]);
    flash(`Added the lane "${name}".`, "ok", 2500);
    drawIdeas();
  });
}

/** The cards, from state. Redrawn after every save, which is why drafts and
 *  open cards live in ideasState rather than in the DOM. */
function drawIdeasBoard() {
  const board = view.querySelector("[data-ideas-board]");
  if (!board) return;
  board.innerHTML = ideasBoardHtml();
  board.querySelectorAll("[data-idea]").forEach(wireIdeaCard);
}

function wireIdeaCard(host) {
  const id = Number(host.dataset.idea);
  const idea = ideaById(id);
  const details = host.querySelector("details");
  details.addEventListener("toggle", () => {
    if (details.open) ideasState.open.add(id);
    else ideasState.open.delete(id);
  });

  // Ticked off: the card is replaced IN PLACE by a line with Undo, rather
  // than the board redrawing under the thumb that tapped it.
  const closeAs = async (button, outcome) => {
    const ok = await trendingAction(button, "…", () => ideaUpdate(id, {
      closed_at: new Date().toISOString(), outcome,
    }));
    if (!ok) return;
    ideasState.open.delete(id);
    host.outerHTML = `
      <div class="rp-idea-gone" data-idea-gone="${id}">
        <span>${outcome === "done" ? "✓ Done" : "Dropped"} — ${esc(idea.title)}</span>
        <button class="rp-chip" type="button" data-idea-undo>Undo</button>
      </div>`;
    paintIdeasChrome();
    const gone = view.querySelector(`[data-idea-gone="${id}"]`);
    gone.querySelector("[data-idea-undo]").onclick = async (event) => {
      const undone = await trendingAction(event.target, "…", () =>
        ideaUpdate(id, { closed_at: null, outcome: null }));
      if (!undone) return;
      paintIdeasChrome();
      drawIdeasBoard();
    };
  };

  host.querySelector("[data-idea-tick]")?.addEventListener("click", (event) =>
    closeAs(event.currentTarget, "done"));

  const del = host.querySelector("[data-idea-delete]");
  let armed = false;
  del.onclick = async () => {
    if (!armed) {
      armed = true;
      del.textContent = "Tap again to delete for good";
      del.classList.add("is-danger");
      return;
    }
    const ok = await trendingAction(del, "Deleting…", async () => {
      const { error } = await supabase.from("ideas").delete().eq("idea_id", id);
      if (error) throw error;
    });
    if (!ok) return;
    ideasState.ideas = ideasState.ideas.filter((i) => i.idea_id !== id);
    ideasState.drafts.delete(id);
    flash("Deleted.", "ok", 2000);
    paintIdeasChrome();
    drawIdeasBoard();
  };

  if (!ix.isOpen(idea)) {
    host.querySelector("[data-idea-reopen]").onclick = async (event) => {
      const laneId = ix.reopenLane(idea, ideasState.lanes);
      if (!laneId) { flash("Add a lane first (Edit lanes, below).", "error"); return; }
      const ok = await trendingAction(event.target, "…", () => ideaUpdate(id, {
        closed_at: null, outcome: null, lane_id: laneId,
        sort_order: ix.edgeOrder(openInLane(laneId), "top"),
      }));
      if (!ok) return;
      ideasState.open.delete(id);
      flash(`Back in ${laneName(laneId)}.`, "ok", 2500);
      paintIdeasChrome();
      drawIdeasBoard();
    };
    return;
  }

  const form = host.querySelector("[data-idea-form]");
  const draft = () => {
    const d = ideaDraft(idea);
    ideasState.drafts.set(id, d);
    return d;
  };
  // Text boxes only record; they never redraw (a blur is the tap onto the
  // next box). The chips below them repaint just themselves.
  const field = (name) => form.elements.namedItem(name);
  const paintTagChips = () => {
    const own = ix.tagsFromText(field("tags").value).map((t) => t.toLowerCase());
    form.querySelectorAll("[data-tag-toggle]").forEach((chip) => {
      chip.classList.toggle("is-on", own.includes(chip.dataset.tagToggle.toLowerCase()));
    });
  };
  ["title", "notes", "tags"].forEach((name) => {
    field(name).addEventListener("input", () => {
      draft()[name] = field(name).value;
      if (name === "tags") paintTagChips();
    });
  });
  // THE BOX IS THE TRUTH; THE CHIPS ARE A SHORTCUT TO IT — trending's
  // eyebrow rule. A chip adds or removes its tag in the box.
  form.querySelectorAll("[data-tag-toggle]").forEach((chip) => {
    chip.onclick = () => {
      const tag = chip.dataset.tagToggle;
      const tags = ix.tagsFromText(field("tags").value);
      const has = tags.some((t) => t.toLowerCase() === tag.toLowerCase());
      field("tags").value = (has ? tags.filter((t) => t.toLowerCase() !== tag.toLowerCase())
                                 : [...tags, tag]).join(", ");
      draft().tags = field("tags").value;
      paintTagChips();
    };
  });
  // Priority always has a value; tapping the lit Size chip clears it, because
  // "not sized yet" is a real answer and the only one with no chip.
  [["priority", (v) => Number(v), false], ["size", (v) => v, true]].forEach(([name, cast, clears]) => {
    form.querySelectorAll(`[data-${name}]`).forEach((chip) => {
      chip.onclick = () => {
        const d = draft();
        const value = cast(chip.dataset[name]);
        d[name] = clears && String(d[name]) === String(value) ? "" : value;
        form.querySelectorAll(`[data-${name}]`).forEach((c) => {
          c.classList.toggle("is-on", String(cast(c.dataset[name])) === String(d[name]));
        });
      };
    });
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const d = ideaDraft(idea);
    const title = d.title.replace(/\s+/g, " ").trim();
    if (!title) { flash("An idea needs a title.", "error"); return; }
    const button = form.querySelector('button[type="submit"]');
    const ok = await trendingAction(button, "Saving…", () => ideaUpdate(id, {
      title, notes: d.notes.trim(), tags: ix.tagsFromText(d.tags),
      priority: d.priority, size: d.size,
    }));
    if (!ok) return;     // the draft is still there, and so is every field
    ideasState.drafts.delete(id);
    ideasState.open.delete(id);
    flash("Saved.", "ok", 2000);
    paintIdeasChrome();
    drawIdeasBoard();
  });

  // A <select> may move the card at once: its change lands when the picker
  // closes, and the next tap is a fresh one.
  form.querySelector("[data-idea-lane]").addEventListener("change", async (event) => {
    const laneId = Number(event.target.value);
    try {
      await ideaUpdate(id, { lane_id: laneId, sort_order: ix.edgeOrder(openInLane(laneId), "top") });
    } catch (error) {
      event.target.value = String(idea.lane_id);
      flash(humanError(error), "error");
      return;
    }
    flash(`Moved to ${laneName(laneId)}.`, "ok", 2500);
    paintIdeasChrome();
    drawIdeasBoard();
  });

  form.querySelectorAll("[data-idea-move]").forEach((button) => {
    button.onclick = async () => {
      const lane = openInLane(idea.lane_id);
      const dir = button.dataset.ideaMove;
      const updates = dir === "top"
        ? [{ id, sort_order: ix.edgeOrder(lane.filter((i) => i.idea_id !== id), "top") }]
        : ix.moveUpdates(lane, id, dir);
      const ok = await trendingAction(button, "…", async () => {
        for (const u of updates) await ideaUpdate(u.id, { sort_order: u.sort_order });
      });
      if (ok) drawIdeasBoard();
    };
  });

  form.querySelector("[data-idea-drop]").addEventListener("click", (event) =>
    closeAs(event.currentTarget, "dropped"));
}


// ── Graphics ─────────────────────────────────────────────────────────────────
// On-brand "news card" images — a weekend preview, a results board, a plain
// announcement — drawn client-side (graphics.js, a <canvas> renderer with the
// same design tokens and row/crest layout as social/'s Jinja2+Playwright
// pipeline) so either admin can make one from a phone with no local Python
// install. Exports a PNG for download, or hands it straight to the EXISTING,
// unmodified trending upload path (uploadTrendingImage/save_trending_card) so
// a generated card can go from "drawn" to "draft on the homepage" in one tap.
//
// This screen owns fetching data and wiring the DOM; graphics.js owns only
// drawing pixels from plain state objects — it imports nothing from Supabase.

const GRAPHICS_TABS = [
  ["fixtures", "Fixtures"],
  ["results", "Results"],
  ["scorers", "Top scorers"],
  ["lineups", "Line-ups"],
  ["compare", "Compare"],
  ["leagues", "League stats"],
  ["editorial", "Announcement"],
];

// ── Drafts gallery ───────────────────────────────────────────────────────────
// The last few generated cards, remembered in localStorage so a reporter can
// reopen and tweak one instead of re-entering everything. Deliberately
// client-only: this is personal scratch space, not shared newsroom state, and
// storage is optional everywhere it is touched — a quota failure or private
// browsing must never stop a card from being generated.

const GRAPHICS_DRAFTS_KEY = "el-graphics-drafts-v1";  // versioned: a schema
  // change just picks a new key and abandons old entries, rather than migrating them
const GRAPHICS_DRAFTS_MAX = 8;

function loadGraphicsDrafts() {
  try {
    const raw = localStorage.getItem(GRAPHICS_DRAFTS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveGraphicsDraft(entry) {
  try {
    const drafts = [entry, ...loadGraphicsDrafts()].slice(0, GRAPHICS_DRAFTS_MAX);
    localStorage.setItem(GRAPHICS_DRAFTS_KEY, JSON.stringify(drafts));
  } catch (error) {
    console.warn("[everyleague] could not save a graphics draft:", error);
  }
}

function deleteGraphicsDraft(id) {
  try {
    const drafts = loadGraphicsDrafts().filter((d) => d.id !== id);
    localStorage.setItem(GRAPHICS_DRAFTS_KEY, JSON.stringify(drafts));
  } catch (error) {
    console.warn("[everyleague] could not delete a graphics draft:", error);
  }
}

function graphicsDraftId() {
  return `d_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

/** A draft opened from the gallery, carried across the navigation
 *  #/graphics?type=X triggers (a different template tab is a fresh
 *  renderGraphics()/wireGraphics() call, so the values can't just sit in a
 *  closure) — consumed once at the top of wireGraphics(). */
let pendingDraftRestore = null;

function graphicsDraftLabel(type) {
  return (GRAPHICS_TABS.find(([k]) => k === type) || [, type])[1];
}

function graphicsDraftAge(iso) {
  const ms = Date.now() - new Date(iso).getTime();
  const mins = Math.round(ms / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function graphicsDraftsGalleryHtml() {
  const drafts = loadGraphicsDrafts();
  if (!drafts.length) return "";
  return `
    <section class="rp-graphics-drafts" data-drafts-gallery>
      <h2 class="rp-group-head">Recent</h2>
      <div class="rp-draft-grid">
        ${drafts.map((d) => `
          <div class="rp-draft-tile" data-draft-open="${esc(d.id)}">
            <img src="${d.thumbnail}" alt="" class="rp-draft-thumb">
            <button class="rp-draft-del" type="button" data-draft-del="${esc(d.id)}"
              aria-label="Delete this draft">&times;</button>
            <span class="rp-draft-caption">${esc(graphicsDraftLabel(d.type))} ·
              ${esc(graphicsDraftAge(d.savedAt))}</span>
          </div>`).join("")}
      </div>
    </section>`;
}

/** '15:00:00'/'15:00' -> '15:00'; anything else -> ''. Board space is tight,
 *  so unlike formatKickoff() this omits ' CAT' — the board is understood to
 *  be Malawi time the way every other kickoff on the site is. */
function boardKickoff(kickoff) {
  const v = (kickoff || "").trim();
  if (!/^\d{1,2}:\d{2}/.test(v)) return "";
  const [hh, mm] = v.split(":");
  return `${String(Number(hh)).padStart(2, "0")}:${mm.slice(0, 2)}`;
}

const WEEKDAYS_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** '2026-08-15' -> 'Sat 15 Aug' — absolute, because a board gets re-shared
 *  with no caption and 'this weekend' would go stale the moment it is. */
function formatShortDate(iso) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  return `${WEEKDAYS_SHORT[dt.getDay()]} ${d} ${MONTHS[m - 1]}`;
}

function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-`
    + `${String(d.getDate()).padStart(2, "0")}`;
}

function addDaysIso(iso, n) {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + n);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-`
    + `${String(dt.getDate()).padStart(2, "0")}`;
}

/** The coming Saturday and Sunday — today if today already is one. */
function weekendRange() {
  const today = todayIso();
  const dow = new Date(today).getDay(); // 0 Sun .. 6 Sat
  const toSat = dow === 6 ? 0 : (6 - dow) % 7;
  const from = addDaysIso(today, toSat);
  return { from, to: addDaysIso(from, 1) };
}

function resultsRange() {
  return { from: addDaysIso(todayIso(), -7), to: todayIso() };
}

/** The optional headline + subtext overlay, shared by the fixtures, results
 *  and scorers fields — the words for "this weekend is the Airtel Top 8
 *  final" printed over the real fixture, not a separate blank card the way
 *  the Announcement template is. Reuses the trending headline/body limits
 *  (TRENDING_HEADLINE_MAX/TRENDING_BODY_MAX) since a typed headline here
 *  becomes the homepage card's headline on save — see wireGraphics. */
function graphicsHeadlineFields() {
  return `
    <label class="rp-label" for="gx-headline">Headline (optional)</label>
    <input class="rp-input" id="gx-headline" name="headline"
           maxlength="${TRENDING_HEADLINE_MAX}" data-headline
           autocapitalize="sentences"
           placeholder="e.g. This weekend is the Airtel Top 8 final">
    <label class="rp-label" for="gx-subtext">Subtext (optional)</label>
    <textarea class="rp-input" id="gx-subtext" name="subtext"
              maxlength="${TRENDING_BODY_MAX}" rows="2" data-subtext
              autocapitalize="sentences"></textarea>
  `;
}

function graphicsMatchFields(type, competitions) {
  const range = type === "fixtures" ? weekendRange() : resultsRange();
  return `
    <label class="rp-label" for="gx-eyebrow">Label</label>
    <input class="rp-input" id="gx-eyebrow" name="eyebrow" maxlength="40"
           data-eyebrow autocapitalize="sentences"
           placeholder="Leave blank to use the competition name">
    ${graphicsHeadlineFields()}
    <label class="rp-label" for="gx-comp">Competition</label>
    <select class="rp-input" id="gx-comp" name="comp" data-comp>
      <option value="">Choose a competition…</option>
      <option value="${GRAPHICS_ALL_COMPS}">All competitions</option>
      ${competitions.map((c) =>
        `<option value="${esc(c.id)}">${esc(c.label)}</option>`).join("")}
    </select>
    <div class="rp-btn-row">
      <button class="rp-btn is-ghost" type="button"
        data-range="${type === "fixtures" ? "weekend" : "7d"}"
        >${type === "fixtures" ? "This weekend" : "Last 7 days"}</button>
      <button class="rp-btn is-ghost" type="button" data-range="14d">
        ${type === "fixtures" ? "Next 14 days" : "Last 14 days"}</button>
    </div>
    <div class="rp-row">
      <div><label class="rp-label" for="gx-from">From</label>
        <input class="rp-input" id="gx-from" name="from" type="date"
               value="${esc(range.from)}" data-from></div>
      <div><label class="rp-label" for="gx-to">To</label>
        <input class="rp-input" id="gx-to" name="to" type="date"
               value="${esc(range.to)}" data-to></div>
    </div>
    <p class="rp-hint">Pick a competition — or All competitions for a mixed
      board — then choose which matches to include below. One becomes a big
      single-match card, up to six fit as a list.</p>
    <div data-match-list><p class="rp-hint">Choose a competition to see its
      matches.</p></div>
  `;
}

function graphicsScorerFields(competitions) {
  return `
    ${graphicsHeadlineFields()}
    <label class="rp-label" for="gx-comp">Competition</label>
    <select class="rp-input" id="gx-comp" name="comp" data-comp>
      <option value="">Choose a competition…</option>
      ${competitions.map((c) =>
        `<option value="${esc(c.id)}">${esc(c.label)}</option>`).join("")}
    </select>
    <label class="rp-label" for="gx-topn">Show</label>
    <select class="rp-input" id="gx-topn" name="topn" data-topn>
      <option value="5">Top 5</option>
      <option value="8" selected>Top 8</option>
      <option value="10">Top 10</option>
    </select>
    <p class="rp-hint">Ranked for the competition's current season (its
      active one, or its most recent). Own goals and unnamed scorers are
      never counted here — the same rule the site's own scorer tables
      follow.</p>
  `;
}

function graphicsEditorialFields(teams) {
  return `
    <label class="rp-label" for="gx-eyebrow">Label</label>
    <input class="rp-input" id="gx-eyebrow" name="eyebrow" maxlength="40"
           data-eyebrow placeholder="Announcement" autocapitalize="sentences">
    <label class="rp-label" for="gx-headline">Headline</label>
    <input class="rp-input" id="gx-headline" name="headline" maxlength="90"
           data-headline autocapitalize="sentences"
           placeholder="e.g. Malizwe named Player of the Month">
    <label class="rp-label" for="gx-subtext">Subtext</label>
    <textarea class="rp-input" id="gx-subtext" name="subtext" maxlength="200"
              rows="3" data-subtext autocapitalize="sentences"></textarea>
    <label class="rp-label" for="gx-team">Team (optional)</label>
    <input class="rp-input" id="gx-team" name="team" list="gx-team-list"
           data-team autocomplete="off" placeholder="Start typing a team name">
    <datalist id="gx-team-list">
      ${teams.map((t) => `<option value="${esc(t.display_name)}">`).join("")}
    </datalist>
  `;
}

/** `compLabelOf` is only passed in All-competitions mode — a single-league
 *  board already says which one in its own eyebrow, so naming it a second
 *  time on every row would just be noise. */
function matchListHtml(type, matches, selected, compLabelOf) {
  if (!matches.length) {
    return `<p class="rp-hint">No matches in that range.</p>`;
  }
  return `<div data-match-checks>${matches.map((m) => `
    <label class="rp-match-check">
      <input type="checkbox" value="${esc(m.match_id)}"
             ${selected.has(m.match_id) ? "checked" : ""}>
      <span>${esc(m.home.display_name)} v ${esc(m.away.display_name)}
        <em>${compLabelOf ? `${esc(compLabelOf(m.competition_id))} · ` : ""}${
          esc(formatShortDate(m.date))} · ${
          type === "results" ? `${m.home_goals}-${m.away_goals}`
          : esc(boardKickoff(m.kickoff)) || "TBC"
        }</em></span>
    </label>`).join("")}</div>`;
}

async function renderGraphics(params) {
  if (!context.isAdmin) {
    h(`<a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
       <p class="rp-empty">Only an administrator can create graphics.</p>`);
    return;
  }

  const type = GRAPHICS_TABS.some(([k]) => k === params.get("type"))
    ? params.get("type") : "fixtures";

  h(`<div class="rp-loading"><span class="rp-spinner" aria-hidden="true"></span>
       <p>Loading…</p></div>`);

  let competitions, teams, accents;
  try {
    [competitions, teams, accents] = await Promise.all([
      allCompetitions(), type === "editorial" ? graphicsTeams() : Promise.resolve([]),
      competitionAccents(),
    ]);
  } catch (error) {
    h(`<a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
       <p class="rp-empty">Could not load the data this screen needs.</p>`);
    flash(humanError(error), "error");
    return;
  }

  const tabs = GRAPHICS_TABS.map(([key, label]) =>
    `<a class="ops-tab${key === type ? " is-on" : ""}" href="#/graphics?type=${key}"
       >${esc(label)}</a>`).join("");

  const fields = type === "editorial" ? graphicsEditorialFields(teams)
    : type === "scorers" ? graphicsScorerFields(competitions)
    : type === "lineups" ? graphicsLineupFields(competitions)
    : type === "compare" ? graphicsCompareFields(competitions)
    : type === "leagues" ? graphicsLeagueFields()
    : graphicsMatchFields(type, competitions);
  // Boards about one match, and stat boards, are posted, not featured: no
  // homepage draft.
  const matchBoard = type === "lineups" || type === "compare" || type === "leagues";

  const format = params.get("format") === "story" ? "story" : "square";
  const formatChips = ["square", "story"].map((f) =>
    `<button class="rp-chip${f === format ? " is-on" : ""}" type="button"
       data-format="${f}">${f === "square" ? "Square" : "Story"}</button>`).join("");

  const swatches = graphics.BACKGROUND_SWATCHES.map((s, i) =>
    `<button class="rp-swatch${i === 0 ? " is-on" : ""}" type="button"
       data-swatch="${esc(s.key)}"
       style="background:${s.value || graphics.TOKENS.ground}"
       aria-pressed="${i === 0}" aria-label="${esc(s.label)}"></button>`).join("");

  h(`
    <a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
    <h1 class="rp-login-head">Graphics</h1>
    <p class="rp-login-sub">On-brand cards for WhatsApp, Facebook and the
      homepage. Fill in the fields, watch the preview, then download it or
      send it straight to the homepage as a draft.</p>

    <nav class="ops-tabs">${tabs}</nav>
    <div class="rp-chip-row" data-format-chips>${formatChips}</div>

    <form class="rp-form" data-graphics-form autocomplete="off">
      ${fields}
    </form>

    <div class="rp-swatch-row" data-bg-swatches>${swatches}</div>
    <div class="rp-canvas-wrap"><canvas data-board
      width="${graphics.BOARD_FORMATS.square.w}"
      height="${graphics.BOARD_FORMATS.square.h}"
      aria-label="Graphic preview"></canvas></div>

    <div class="rp-btn-row">
      <button class="rp-btn is-ghost" type="button" data-download disabled
        >Download PNG</button>
      <button class="rp-btn is-ghost" type="button" data-copy-image disabled
        hidden>Copy</button>
      <button class="rp-btn is-ghost" type="button" data-share-image disabled
        hidden>Share</button>
      <button class="rp-btn" type="button" data-save-draft disabled
        ${matchBoard ? "hidden" : ""}>Save as homepage draft</button>
    </div>
    <p class="rp-hint" data-graphics-status>Loading fonts…</p>

    <div data-drafts-host>${matchBoard ? "" : graphicsDraftsGalleryHtml()}</div>
  `);

  if (type === "lineups") wireLineupGraphics(competitions, accents, format, params);
  else if (type === "compare") wireCompareGraphics(competitions, accents, format, params);
  else if (type === "leagues") wireLeagueGraphics(accents, format, params);
  else wireGraphics(type, competitions, teams, accents, format);
}

function wireGraphics(type, competitions, teams, accents, format) {
  const canvas = view.querySelector("[data-board]");
  const status = view.querySelector("[data-graphics-status]");
  const downloadBtn = view.querySelector("[data-download]");
  const copyBtn = view.querySelector("[data-copy-image]");
  const saveBtn = view.querySelector("[data-save-draft]");
  const form = view.querySelector("[data-graphics-form]");

  let bgColor = null;

  // Story format has no counterpart in the homepage carousel's fixed 16:9
  // media box (static/style.css) — uploading a 9:16 image there would be
  // aggressively centre-cropped, so Save-as-draft is square-only.
  function syncSaveAvailability() {
    saveBtn.title = format === "story"
      ? "Story-format cards don't fit the homepage's 16:9 image box — switch to Square to save one there."
      : "";
  }
  syncSaveAvailability();

  const clipboardOk = window.isSecureContext
    && typeof navigator.clipboard?.write === "function"
    && typeof window.ClipboardItem === "function";
  copyBtn.hidden = !clipboardOk;

  view.querySelectorAll("[data-format-chips] [data-format]").forEach((chip) => {
    chip.onclick = () => {
      if (chip.dataset.format === format) return;
      format = chip.dataset.format;
      view.querySelectorAll("[data-format-chips] [data-format]")
        .forEach((c) => c.classList.toggle("is-on", c === chip));
      history.replaceState(null, "", `#/graphics?type=${type}&format=${format}`);
      syncSaveAvailability();
      redraw();
    };
  });

  view.querySelectorAll("[data-bg-swatches] [data-swatch]").forEach((btn, i) => {
    btn.onclick = () => {
      const swatch = graphics.BACKGROUND_SWATCHES[i];
      bgColor = swatch.value;
      view.querySelectorAll("[data-bg-swatches] [data-swatch]").forEach((b, j) => {
        b.classList.toggle("is-on", j === i);
        b.setAttribute("aria-pressed", String(j === i));
      });
      redraw();
    };
  });

  // Resolved once per screen visit and reused across redraws — a crest is
  // the same image whichever field triggered this one.
  const crestRefs = new Map();
  async function teamRef(team, key) {
    if (crestRefs.has(key)) return crestRefs.get(key);
    const img = await graphics.loadCrest(team.legacy_code, team.club_id);
    const ref = { name: team.display_name || "?", img };
    crestRefs.set(key, ref);
    return ref;
  }

  let currentMatches = [];
  let selected = new Set();
  let draftSelection = null;

  // A draft reopened from the gallery navigates here (#/graphics?type=X, a
  // fresh renderGraphics()/wireGraphics() call) with the entry stashed on
  // this module-level variable rather than passed as a parameter, since a
  // new screen visit is exactly what a different template tab already is.
  if (pendingDraftRestore && pendingDraftRestore.type === type) {
    const draft = pendingDraftRestore;
    pendingDraftRestore = null;
    bgColor = draft.background || null;
    Object.entries(draft.fields || {}).forEach(([key, value]) => {
      if (key === "selectedMatchIds") return;
      if (form.elements.namedItem(key)) form[key].value = value ?? "";
    });
    if (Array.isArray(draft.fields?.selectedMatchIds)) {
      draftSelection = draft.fields.selectedMatchIds;
    }
    const swatchIdx = Math.max(0,
      graphics.BACKGROUND_SWATCHES.findIndex((s) => s.value === bgColor));
    view.querySelectorAll("[data-bg-swatches] [data-swatch]").forEach((b, j) => {
      b.classList.toggle("is-on", j === swatchIdx);
      b.setAttribute("aria-pressed", String(j === swatchIdx));
    });
  }

  async function buildMatchState() {
    const compId = form.comp.value;
    const isAll = compId === GRAPHICS_ALL_COMPS;
    const rows = currentMatches.filter((m) => selected.has(m.match_id));
    const matches = await Promise.all(rows.map(async (m) => ({
      home: await teamRef(m.home, `${m.match_id}-h`),
      away: await teamRef(m.away, `${m.match_id}-a`),
      kickoff: boardKickoff(m.kickoff),
      homeGoals: m.home_goals, awayGoals: m.away_goals,
      dateLabel: formatShortDate(m.date),
      venue: m.venue?.name || "",
      // Undefined (not null) in single-competition mode: graphics.js's own
      // `m.when != null` check then falls through to its date/venue default,
      // which is the one place that default still belongs.
      when: isAll
        ? [competitions.find((c) => c.id === m.competition_id)?.label,
           formatShortDate(m.date)].filter(Boolean).join(" · ")
        : undefined,
    })));
    const dates = rows.map((m) => m.date).filter(Boolean).sort();
    const range = !dates.length ? "" : dates[0] === dates[dates.length - 1]
      ? formatShortDate(dates[0])
      : `${formatShortDate(dates[0])} – ${formatShortDate(dates[dates.length - 1])}`;
    // A mixed board has no one competition's season to name on the watermark
    // — better silent than picking one of several arbitrarily.
    const season = isAll ? null : await activeSeason().catch(() => null);
    const autoEyebrow = isAll ? (type === "fixtures" ? "This weekend" : "Results")
      : competitions.find((c) => c.id === compId)?.label || "";
    return {
      competitionName: form.eyebrow.value.trim() || autoEyebrow,
      standfirstLeft: range, standfirstRight: "",
      seasonLabel: season?.label || "", matches,
      // The homepage draft's link: the first day the board shows (0077).
      firstDate: dates[0] || "",
      headline: form.headline.value.trim(), subtext: form.subtext.value.trim(),
      background: bgColor, accent: isAll ? null : (accents[compId] || null),
    };
  }

  async function buildScorerState() {
    const compId = form.comp.value;
    const headline = form.headline.value.trim();
    const subtext = form.subtext.value.trim();
    if (!compId) {
      return { competitionName: "", standfirstLeft: "", standfirstRight: "",
        seasonLabel: "", rows: [], headline, subtext, background: bgColor, accent: null };
    }
    const compLabel = competitions.find((c) => c.id === compId)?.label || "";
    const topN = Number(form.topn.value) || 8;
    const { rows, seasonLabel } = await loadTopScorers(compId, topN);
    const withCrests = await Promise.all(rows.map(async (r) => ({
      ...r,
      team: r.team ? await teamRef(r.team, r.team.legacy_code || r.team.club_id) : null,
    })));
    return {
      competitionName: compLabel, standfirstLeft: "", standfirstRight: "",
      seasonLabel, rows: withCrests, headline, subtext,
      background: bgColor, accent: accents[compId] || null,
    };
  }

  async function buildEditorialState() {
    const typed = form.team.value.trim();
    let team = null;
    if (typed) {
      const match = teams.find((t) => t.display_name.toLowerCase() === typed.toLowerCase());
      if (match) team = await teamRef(match, match.team_id);
    }
    return {
      eyebrow: form.eyebrow.value.trim(),
      headline: form.headline.value.trim(),
      subtext: form.subtext.value.trim(),
      team, background: bgColor, accent: null,
    };
  }

  async function redraw() {
    if (type === "scorers" && form.comp.value) status.textContent = "Loading…";
    await graphics.ensureFonts();
    const state = type === "editorial" ? await buildEditorialState()
      : type === "scorers" ? await buildScorerState()
      : await buildMatchState();
    graphics.drawBoard(canvas, type, state, format);
    const hasContent = type === "editorial" ? Boolean(state.headline)
      : type === "scorers" ? state.rows.length > 0
      : state.matches.length > 0;
    downloadBtn.disabled = !hasContent;
    copyBtn.disabled = !hasContent;
    view.querySelector("[data-share-image]").disabled = !hasContent;
    // Story-format PNGs don't fit the homepage carousel's fixed 16:9 image
    // box — see syncSaveAvailability() above.
    saveBtn.disabled = !hasContent || format !== "square";
    status.textContent = hasContent ? "" : (
      type === "editorial" ? "Add a headline to see a full preview."
      : type === "scorers" ? "Choose a competition with recorded goals this season."
      : "Choose a competition and at least one match.");
    return state;
  }

  const debounce = (fn, ms = 150) => {
    let timer;
    return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };
  };

  if (type === "editorial") {
    const redrawSoon = debounce(redraw);
    ["eyebrow", "headline", "subtext", "team"].forEach((name) => {
      form[name].addEventListener("input", redrawSoon);
    });
  } else if (type === "scorers") {
    const redrawSoon = debounce(redraw);
    form.comp.addEventListener("change", redraw);
    form.topn.addEventListener("change", redraw);
    form.headline.addEventListener("input", redrawSoon);
    form.subtext.addEventListener("input", redrawSoon);
  } else {
    const list = view.querySelector("[data-match-list]");
    let loadToken = 0;
    const redrawSoon = debounce(redraw);  // the Label/Headline/Subtext fields are free text

    function wireMatchChecks() {
      list.querySelectorAll('[data-match-checks] input[type="checkbox"]').forEach((box) => {
        box.addEventListener("change", () => {
          if (box.checked) selected.add(box.value); else selected.delete(box.value);
          redraw();
        });
      });
    }

    async function loadMatches() {
      const compId = form.comp.value;
      const from = form.from.value;
      const to = form.to.value;
      if (!compId || !from || !to) {
        currentMatches = []; selected = new Set();
        list.innerHTML = `<p class="rp-hint">Choose a competition to see its matches.</p>`;
        await redraw();
        return;
      }
      const token = ++loadToken;
      list.innerHTML = `<p class="rp-hint">Loading matches…</p>`;
      try {
        const rows = type === "fixtures"
          ? await loadUpcomingMatches(compId, from, to)
          : await loadRecentResults(compId, from, to);
        if (token !== loadToken) return;  // a newer request already landed
        currentMatches = rows;
        // A weekend preview defaults to its first three — roomy density,
        // legible on a phone thumbnail. Trimming or adding is one tap. A
        // reopened draft's selection wins on this first load only — any id
        // that no longer appears in this range is silently dropped by
        // matchListHtml's own selected.has() check, no special-casing needed.
        selected = draftSelection ? new Set(draftSelection)
          : new Set(rows.slice(0, 3).map((m) => m.match_id));
        draftSelection = null;
        const compLabelOf = compId === GRAPHICS_ALL_COMPS
          ? (id) => competitions.find((c) => c.id === id)?.label || id : null;
        list.innerHTML = matchListHtml(type, rows, selected, compLabelOf);
        wireMatchChecks();
      } catch (error) {
        if (token !== loadToken) return;
        list.innerHTML = `<p class="rp-empty">Could not load matches.</p>`;
        flash(humanError(error), "error");
      }
      await redraw();
    }

    form.eyebrow.addEventListener("input", redrawSoon);
    form.headline.addEventListener("input", redrawSoon);
    form.subtext.addEventListener("input", redrawSoon);
    form.comp.addEventListener("change", loadMatches);
    form.from.addEventListener("change", loadMatches);
    form.to.addEventListener("change", loadMatches);
    form.querySelectorAll("[data-range]").forEach((button) => {
      button.onclick = () => {
        const days = button.dataset.range === "14d" ? 14 : 7;
        const sign = type === "fixtures" ? 1 : -1;
        const range = button.dataset.range === "weekend" ? weekendRange()
          : type === "fixtures"
            ? { from: todayIso(), to: addDaysIso(todayIso(), sign * days) }
            : { from: addDaysIso(todayIso(), sign * days), to: todayIso() };
        form.from.value = range.from;
        form.to.value = range.to;
        loadMatches();
      };
    });

    loadMatches();
  }

  // What the drafts gallery remembers of the current form — varies by
  // template, but always enough to fully repopulate it on reopen.
  function collectDraftFields() {
    if (type === "editorial") {
      return { eyebrow: form.eyebrow.value, headline: form.headline.value,
        subtext: form.subtext.value, team: form.team.value };
    }
    if (type === "scorers") {
      return { headline: form.headline.value, subtext: form.subtext.value,
        comp: form.comp.value, topn: form.topn.value };
    }
    return { eyebrow: form.eyebrow.value, headline: form.headline.value,
      subtext: form.subtext.value, comp: form.comp.value,
      from: form.from.value, to: form.to.value, selectedMatchIds: [...selected] };
  }

  function renderDraftsGallery() {
    const host = view.querySelector("[data-drafts-host]");
    if (!host) return;
    host.innerHTML = graphicsDraftsGalleryHtml();
    host.querySelectorAll("[data-draft-del]").forEach((btn) => {
      btn.onclick = (event) => {
        event.stopPropagation();
        deleteGraphicsDraft(btn.dataset.draftDel);
        renderDraftsGallery();
      };
    });
    host.querySelectorAll("[data-draft-open]").forEach((tile) => {
      tile.onclick = () => {
        const draft = loadGraphicsDrafts().find((d) => d.id === tile.dataset.draftOpen);
        if (!draft) return;
        pendingDraftRestore = draft;
        const target = `#/graphics?type=${draft.type}&format=${draft.format}`;
        if (location.hash === target) safeRoute(); else location.hash = target;
      };
    });
  }

  // Recorded after a successful export, not on every debounced redraw — a
  // draft is a card someone actually reached for, not every keystroke.
  function recordDraft() {
    try {
      const dims = graphics.BOARD_FORMATS[format] || graphics.BOARD_FORMATS.square;
      saveGraphicsDraft({
        id: graphicsDraftId(), savedAt: new Date().toISOString(),
        type, format, background: bgColor,
        fields: collectDraftFields(),
        thumbnail: graphics.exportThumbnail(canvas, dims),
      });
      renderDraftsGallery();
    } catch (error) {
      console.warn("[everyleague] could not record a graphics draft:", error);
    }
  }

  downloadBtn.onclick = async () => {
    const blob = await graphics.exportPng(canvas, graphics.BOARD_FORMATS[format]);
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `everyleague-${type}-${todayIso()}.png`;
    a.click();
    URL.revokeObjectURL(url);
    recordDraft();
  };

  wireBoardShare(view.querySelector("[data-share-image]"), canvas,
    () => format, () => `everyleague-${type}-${todayIso()}.png`, recordDraft);

  copyBtn.onclick = async () => {
    try {
      const blob = await graphics.exportPng(canvas, graphics.BOARD_FORMATS[format]);
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      const original = copyBtn.textContent;
      copyBtn.textContent = "Copied";
      setTimeout(() => { copyBtn.textContent = original; }, 2000);
      recordDraft();
    } catch (error) {
      flash("Could not copy the image — try Download instead.", "error");
    }
  };

  saveBtn.onclick = async () => {
    const ok = await trendingAction(saveBtn, "Saving…", async () => {
      const state = type === "editorial" ? await buildEditorialState()
        : type === "scorers" ? await buildScorerState()
        : await buildMatchState();
      const blob = await graphics.exportPng(canvas, graphics.BOARD_FORMATS.square);
      const file = new File([blob], "graphic.png", { type: "image/png" });
      const imagePath = await uploadTrendingImage(file);
      // A typed headline (fixtures/results/scorers all offer one now, same as
      // Announcement) says more than the auto-generated one and becomes the
      // homepage card's actual headline; its subtext becomes the card body.
      const autoHeadline = type === "scorers"
        ? `${state.competitionName || "Top scorers"}`
          + `${state.seasonLabel ? ` — ${state.seasonLabel}` : ""}`
        : `${state.competitionName || (type === "fixtures" ? "Fixtures" : "Results")}`
          + `${state.standfirstLeft ? ` — ${state.standfirstLeft}` : ""}`;
      const headline = (type === "editorial" ? state.headline
        : state.headline || autoHeadline).slice(0, TRENDING_HEADLINE_MAX);
      const body = type === "editorial" ? "" : (state.subtext || "").slice(0, TRENDING_BODY_MAX);
      const eyebrow = type === "editorial" ? state.eyebrow
        : type === "scorers" ? "Top scorers"
        : type === "fixtures" ? "Weekend preview" : "Results";
      // A results or fixtures board links to its first day's page, which the
      // build writes for every date with a match. It was blank, so every
      // draft from here needed a link typed before it could be worth
      // publishing. A scorers board stays blank: its page is under the
      // competition's slug, and the build is the only thing that knows those.
      const link = state.firstDate ? `/matches/${state.firstDate}.html` : "";
      const { error } = await supabase.rpc("save_trending_card", {
        p_card_id: null, p_eyebrow: eyebrow, p_headline: headline, p_body: body,
        p_link_url: link, p_link_label: link ? "All the matches" : "",
        p_image_path: imagePath,
        p_image_alt: "", p_image_credit: "",
      });
      if (error) throw error;
    });
    if (ok) {
      flash("Saved as a homepage draft — check it and publish it from there.", "ok");
      location.hash = "#/trending?tab=draft";
    }
  };

  renderDraftsGallery();  // wires the gallery's own click/delete handlers
  redraw();
}

/** The phone's own share sheet, with the board as a file — which on a phone
 *  is WhatsApp, Facebook and Status in one tap, where Download leaves the
 *  reporter hunting for it in a gallery. Shown only where the browser says it
 *  can share a file (Web Share level 2); everywhere else Download is the way
 *  out, so a button that cannot work is never drawn. */
function wireBoardShare(button, canvas, formatOf, nameOf, after = () => {}) {
  if (!button) return;
  let probe = null;
  try {
    probe = new File([""], "probe.png", { type: "image/png" });
  } catch (_error) { /* no File constructor: no sharing either */ }
  button.hidden = !(probe && typeof navigator.canShare === "function"
    && navigator.canShare({ files: [probe] }));
  if (button.hidden) return;
  button.onclick = async () => {
    try {
      const blob = await graphics.exportPng(canvas, graphics.BOARD_FORMATS[formatOf()]);
      const file = new File([blob], nameOf(), { type: "image/png" });
      await navigator.share({ files: [file] });
      after();
    } catch (error) {
      // Closing the share sheet is an AbortError, and not a failure.
      if (error?.name !== "AbortError") {
        flash("Could not share the image — try Download instead.", "error");
      }
    }
  };
}

// ── Line-up boards ──────────────────────────────────────────────────────────
// The club "XI" graphic, from a team sheet. A sheet arrives three ways — saved
// on the match already, typed or pasted here, or (once import-extract reads a
// pre-match PDF) extracted — and all three end up as the same text in one box
// per side, the paste box's format (pre_match.js). The text IS the editor: a
// wrong name on the board is fixed by retyping it, and the board redraws.
//
// Nothing on this screen saves. A sheet worth keeping belongs on the match,
// where the squad links each name to a player; "Edit the team sheet" goes
// there, and the next visit here reads it back.

const LINEUP_BOARDS = [["home", "Home XI"], ["away", "Away XI"], ["both", "Both teams"]];

const LINEUP_MATCH_FIELDS = `${GRAPHICS_MATCH_FIELDS},public_id,home_team_id,away_team_id`;

/** Every match a line-up board could be about: last week's (a sheet is
 *  still worth posting the day after) through the next fortnight's, in date
 *  order, whatever its status. */
async function loadLineupMatches(compId) {
  const { data, error } = await supabase.from("matches").select(LINEUP_MATCH_FIELDS)
    .eq("competition_id", compId)
    .gte("date", addDaysIso(todayIso(), -7)).lte("date", addDaysIso(todayIso(), 14))
    .order("date", { ascending: true }).order("kickoff", { ascending: true })
    .limit(GRAPHICS_MATCH_CAP);
  if (error) throw error;
  return data || [];
}

/** The saved sheets and coaches of one match, as {home, away} box text. The
 *  name on a linked row is the player's (canonicalSheetNames), so a rename
 *  on #/players reaches the board as it reaches the site. */
async function loadMatchSheets(match) {
  const [lineupRes, coachRes] = await Promise.all([
    supabase.from("lineups").select("*,players(full_name,known_as)")
      .eq("match_id", match.match_id).order("ord"),
    supabase.from("matches").select("home_coach,away_coach")
      .eq("match_id", match.match_id).limit(1),
  ]);
  if (lineupRes.error) throw lineupRes.error;
  const rows = canonicalSheetNames(lineupRes.data || []);
  const coaches = (coachRes.data || [])[0] || {};
  return {
    home: prematch.sheetText(rows.filter((r) => r.team_id === match.home_team_id)),
    away: prematch.sheetText(rows.filter((r) => r.team_id === match.away_team_id)),
    homeCoach: coaches.home_coach || "",
    awayCoach: coaches.away_coach || "",
  };
}

function graphicsLineupFields(competitions) {
  const sheetBox = (side, label) => `
    <label class="rp-label" for="gx-${side}-sheet">${label}</label>
    <textarea class="rp-input" id="gx-${side}-sheet"
              name="${side}_sheet" rows="8" spellcheck="false"
              autocapitalize="words" placeholder="1 Precious Masamba (GK)
7 Micium Mhone (C)
3 Davie Phiri
…
Substitutes:
25 Charles Chisale"></textarea>
    <label class="rp-label" for="gx-${side}-coach">Coach (optional)</label>
    <input class="rp-input" id="gx-${side}-coach" name="${side}_coach"
           maxlength="80" autocapitalize="words">`;
  return `
    <label class="rp-label" for="gx-comp">Competition</label>
    <select class="rp-input" id="gx-comp" name="comp">
      <option value="">Choose a competition…</option>
      ${competitions.map((c) =>
        `<option value="${esc(c.id)}">${esc(c.label)}</option>`).join("")}
    </select>
    <label class="rp-label" for="gx-match">Match</label>
    <select class="rp-input" id="gx-match" name="match" disabled>
      <option value="">Choose a competition first</option>
    </select>
    <p class="rp-hint" data-sheet-source></p>

    <label class="rp-label" for="gx-report">Pre-match report (optional)</label>
    <input class="rp-input" id="gx-report" name="report" type="file"
           accept="application/pdf,image/jpeg,image/png,image/webp">
    <button class="rp-btn is-ghost" type="button" data-read-report disabled
      >Read the team sheets</button>
    <p class="rp-hint" data-report-note>The league's PDF, or a screenshot of
      a club's line-up graphic. Both teams' boxes below are filled in from it.</p>

    <div class="rp-chip-row" data-lineup-boards>
      ${LINEUP_BOARDS.map(([key, label], i) =>
        `<button class="rp-chip${i === 0 ? " is-on" : ""}" type="button"
           data-lineup-board="${key}">${label}</button>`).join("")}
    </div>

    <label class="rp-label" for="gx-style">Names</label>
    <select class="rp-input" id="gx-style" name="name_style">
      ${prematch.NAME_STYLES.map(([key, label]) =>
        `<option value="${key}">${esc(label)}</option>`).join("")}
    </select>

    <div data-photo-field>
      <label class="rp-label" for="gx-photo">Player photo (optional)</label>
      <input class="rp-input" id="gx-photo" name="photo" type="file"
             accept="image/jpeg,image/png,image/webp">
      <p class="rp-hint">Fills the right half of a one-team board. A cut-out
        PNG on a transparent background looks best.
        <button class="rp-btn is-quiet" type="button" data-photo-clear hidden
          >Remove photo</button></p>
    </div>

    <p class="rp-hint">One player a line: shirt, name, then (GK) or (C).
      Everything under "Substitutes:" is the bench. Fix a name here and the
      board follows; the team sheet on the match is not changed.</p>
    ${sheetBox("home", "Home team sheet")}
    ${sheetBox("away", "Away team sheet")}
    <p class="rp-hint" data-sheet-edit></p>

    <label class="rp-label" for="gx-eyebrow">Label</label>
    <input class="rp-input" id="gx-eyebrow" name="eyebrow" maxlength="40"
           autocapitalize="sentences"
           placeholder="Leave blank to use the competition name">
  `;
}

function wireLineupGraphics(competitions, accents, format, params) {
  const canvas = view.querySelector("[data-board]");
  const status = view.querySelector("[data-graphics-status]");
  const downloadBtn = view.querySelector("[data-download]");
  const copyBtn = view.querySelector("[data-copy-image]");
  const shareBtn = view.querySelector("[data-share-image]");
  const form = view.querySelector("[data-graphics-form]");
  const sourceNote = view.querySelector("[data-sheet-source]");
  const editNote = view.querySelector("[data-sheet-edit]");
  const photoField = view.querySelector("[data-photo-field]");
  const photoClear = view.querySelector("[data-photo-clear]");
  const readBtn = view.querySelector("[data-read-report]");
  const reportNote = view.querySelector("[data-report-note]");

  let bgColor = null;
  let board = "home";
  let matches = [];
  let photo = null;
  // What was last put in each box from the database. A box still holding
  // exactly that is the database's and may be replaced by another match's
  // sheet; a box the reporter has typed into is theirs, and is not.
  const loaded = { home_sheet: "", away_sheet: "", home_coach: "", away_coach: "" };

  const current = () => matches.find((m) => m.match_id === form.match.value) || null;

  view.querySelectorAll("[data-format-chips] [data-format]").forEach((chip) => {
    chip.onclick = () => {
      if (chip.dataset.format === format) return;
      format = chip.dataset.format;
      view.querySelectorAll("[data-format-chips] [data-format]")
        .forEach((c) => c.classList.toggle("is-on", c === chip));
      syncUrl();
      redraw();
    };
  });
  view.querySelectorAll("[data-bg-swatches] [data-swatch]").forEach((btn, i) => {
    btn.onclick = () => {
      bgColor = graphics.BACKGROUND_SWATCHES[i].value;
      view.querySelectorAll("[data-bg-swatches] [data-swatch]").forEach((b, j) => {
        b.classList.toggle("is-on", j === i);
        b.setAttribute("aria-pressed", String(j === i));
      });
      redraw();
    };
  });
  view.querySelectorAll("[data-lineup-board]").forEach((chip) => {
    chip.onclick = () => {
      board = chip.dataset.lineupBoard;
      view.querySelectorAll("[data-lineup-board]")
        .forEach((c) => c.classList.toggle("is-on", c === chip));
      photoField.hidden = board === "both";
      redraw();
    };
  });

  function syncUrl() {
    const match = form.match.value ? `&match=${encodeURIComponent(form.match.value)}` : "";
    history.replaceState(null, "", `#/graphics?type=lineups&format=${format}${match}`);
  }

  const crests = new Map();
  async function teamRef(team) {
    const key = `${team.legacy_code}|${team.club_id}`;
    if (!crests.has(key)) crests.set(key, await graphics.loadCrest(team.legacy_code, team.club_id));
    return { name: team.display_name || "", img: crests.get(key) };
  }

  async function buildState() {
    const m = current();
    // Not form.style: that is the form element's own CSSStyleDeclaration.
    const style = form.name_style.value;
    const compLabel = competitions.find((c) => c.id === form.comp.value)?.label || "";
    const season = await activeSeason().catch(() => null);
    const [home, away] = m
      ? await Promise.all([teamRef(m.home), teamRef(m.away)])
      : [{ name: "Home", img: null }, { name: "Away", img: null }];
    const kickoff = m ? boardKickoff(m.kickoff) : "";
    const when = m ? [formatShortDate(m.date), kickoff ? `KO ${kickoff}` : "",
      m.venue?.name || ""].filter(Boolean).join("  ·  ") : "";
    const base = {
      competitionName: form.eyebrow.value.trim() || compLabel,
      seasonLabel: season?.label || "", when, background: bgColor,
      accent: accents[form.comp.value] || null,
    };
    const homeSide = prematch.boardSide(form.home_sheet.value, style);
    const awaySide = prematch.boardSide(form.away_sheet.value, style);
    if (board === "both") {
      return { template: "lineup_match", filled: homeSide.starting.length > 0
          || awaySide.starting.length > 0,
        state: { ...base, home, away, homeSide, awaySide,
          homeCoach: form.home_coach.value.trim(), awayCoach: form.away_coach.value.trim() } };
    }
    const isHome = board === "home";
    const side = isHome ? homeSide : awaySide;
    return { template: "lineup_team", filled: side.starting.length > 0,
      state: { ...base, team: isHome ? home : away, opponent: isHome ? away : home,
        side, coach: (isHome ? form.home_coach : form.away_coach).value.trim(), photo } };
  }

  let drawToken = 0;
  async function redraw() {
    const token = ++drawToken;
    await graphics.ensureFonts();
    const { template, state, filled } = await buildState();
    if (token !== drawToken) return;   // a newer keystroke already drew
    graphics.drawBoard(canvas, template, state, format);
    downloadBtn.disabled = !filled;
    copyBtn.disabled = !filled;
    shareBtn.disabled = !filled;
    status.textContent = filled ? ""
      : !current() ? "Choose a match, or type a team sheet below."
      : "No starting XI for this side yet — type or paste one below.";
  }

  async function loadMatches(selectId = "") {
    const compId = form.comp.value;
    form.match.disabled = true;
    matches = [];
    if (!compId) {
      form.match.innerHTML = `<option value="">Choose a competition first</option>`;
      await redraw();
      return;
    }
    form.match.innerHTML = `<option value="">Loading matches…</option>`;
    try {
      matches = await loadLineupMatches(compId);
    } catch (error) {
      form.match.innerHTML = `<option value="">Could not load matches</option>`;
      flash(humanError(error), "error");
      return;
    }
    form.match.innerHTML = matches.length
      ? `<option value="">Choose a match…</option>${matches.map((m) =>
        `<option value="${esc(m.match_id)}">${esc(formatShortDate(m.date))} · ${
          esc(m.home.display_name)} v ${esc(m.away.display_name)}</option>`).join("")}`
      : `<option value="">No matches from last week to the next fortnight</option>`;
    form.match.disabled = !matches.length;
    if (selectId && matches.some((m) => m.match_id === selectId)) {
      form.match.value = selectId;
      await pickMatch();
    } else {
      await redraw();
    }
  }

  function syncReadButton() {
    readBtn.disabled = !current() || !form.report.files?.length;
  }

  async function pickMatch() {
    syncUrl();
    syncReadButton();
    const m = current();
    editNote.innerHTML = m
      ? `<a href="#/m/${esc(m.public_id)}">Edit the team sheet on the match &rarr;</a>`
      : "";
    if (!m) { sourceNote.textContent = ""; await redraw(); return; }
    sourceNote.textContent = "Loading the saved team sheets…";
    try {
      const sheets = await loadMatchSheets(m);
      const kept = [];
      [["home_sheet", sheets.home], ["away_sheet", sheets.away],
       ["home_coach", sheets.homeCoach], ["away_coach", sheets.awayCoach]].forEach(([name, value]) => {
        const box = form[name];
        if (box.value.trim() && box.value !== loaded[name]) { kept.push(name); return; }
        box.value = value;
        loaded[name] = value;
      });
      const saved = [sheets.home && m.home.display_name, sheets.away && m.away.display_name]
        .filter(Boolean);
      sourceNote.textContent = (saved.length
        ? `Saved team sheet: ${saved.join(" and ")}.`
        : "No team sheet saved for this match yet — type or paste one below.")
        + (kept.length ? " What you typed is kept." : "");
    } catch (error) {
      sourceNote.textContent = "Could not load the saved team sheets — type one below.";
      flash(humanError(error), "error");
    }
    await redraw();
  }

  form.comp.addEventListener("change", () => { loadMatches(); syncReadButton(); });
  form.match.addEventListener("change", pickMatch);
  form.report.addEventListener("change", syncReadButton);

  // The pre-match report, read by import-extract's report pass — the match
  // screen's "Fill in from a match report", exactly, so the import it leaves
  // behind is one the match screen can stage and save (?import=). The boxes
  // get the sheets for the board; the database gets nothing until the
  // reporter follows the link and saves there, where names meet the squad.
  readBtn.onclick = async () => {
    const m = current();
    const picked = form.report.files?.[0];
    if (!m || !picked || readBtn.disabled) return;
    readBtn.disabled = true;
    readBtn.textContent = "Reading… (up to a minute)";
    const done = (note, kind = "") => {
      readBtn.textContent = "Read the team sheets";
      syncReadButton();
      reportNote.innerHTML = note;
      reportNote.classList.toggle("is-warn", kind === "warn");
    };
    try {
      if (isPdf(picked) && picked.size > PDF_MAX_BYTES) {
        done("That PDF is over 10 MB — send a screenshot instead.", "warn");
        return;
      }
      const file = isPdf(picked) ? picked : await shrinkImage(picked);
      const importId = await createImport({ file });
      const { payload, reason, error } = await extractImport(importId, "match_report");
      if (error) throw error;
      if (reason || payload?.error) {
        done(esc(reason === "import_disabled" ? "Reading reports is not switched on yet."
          : payload?.message || "I could not read that one — type the sheets below."), "warn");
        return;
      }
      // Which way round it was printed: the resolver first, then the names —
      // stageReport's order, so the board and the match screen agree.
      await supabase.rpc("resolve_and_save_import", { p_import_id: importId })
        .then(({ error: e }) => { if (e) console.warn("[everyleague] report not resolved:", e); });
      const { data } = await supabase.from("report_imports")
        .select("extracted,resolved").eq("import_id", importId).limit(1);
      const row = (data || [])[0] || { extracted: payload.extracted, resolved: null };
      let found = mr.reportFor(row.extracted, row.resolved, m.match_id);
      const only = (row.extracted?.results || []).length === 1 ? row.extracted.results[0] : null;
      if (!found && only) {
        const turn = mr.orientationByName(only, m.home.display_name, m.away.display_name);
        if (turn) found = { source: only, flipped: turn.flipped };
      }
      if (!found) {
        done(esc(`That sheet does not look like ${m.home.display_name} v ${m.away.display_name}`
          + (only ? ` — it reads ${only.home_team_raw} v ${only.away_team_raw}.` : ".")
          + " Nothing was filled in."), "warn");
        return;
      }
      const boxes = prematch.boxesFromReport(found.source, found.flipped);
      [["home_sheet", boxes.home], ["away_sheet", boxes.away],
       ["home_coach", boxes.homeCoach], ["away_coach", boxes.awayCoach]].forEach(([name, value]) => {
        // An upload is the reporter asking for this sheet, so it replaces the
        // box — but only with something: a side the report did not list
        // keeps whatever was there.
        if (!value) return;
        form[name].value = value;
        loaded[name] = value;
      });
      const count = (text) => {
        const side = prematch.boardSide(text);
        return `${side.starting.length} + ${side.bench.length}`;
      };
      const read = [boxes.home && `${m.home.display_name} ${count(boxes.home)}`,
                    boxes.away && `${m.away.display_name} ${count(boxes.away)}`].filter(Boolean);
      done(`Read ${esc(read.join(", ") || "no team sheet")}${boxes.unplaced
        ? ` — ${boxes.unplaced} sheet could not be told apart by team, and was left out` : ""}.
        Check the names below. <a href="#/m/${esc(m.public_id)}?import=${esc(importId)}"
        >Save these to the match &rarr;</a>`, read.length ? "" : "warn");
      await redraw();
    } catch (error) {
      done(esc(humanError(error)), "warn");
    }
  };
  form.name_style.addEventListener("change", redraw);
  const debounce = (fn, ms = 200) => {
    let timer;
    return () => { clearTimeout(timer); timer = setTimeout(fn, ms); };
  };
  const redrawSoon = debounce(redraw);
  ["home_sheet", "away_sheet", "home_coach", "away_coach", "eyebrow"].forEach((name) => {
    form[name].addEventListener("input", redrawSoon);
  });

  form.photo.addEventListener("change", () => {
    const file = form.photo.files?.[0];
    if (!file) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { photo = img; photoClear.hidden = false; redraw(); };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      flash("That photo could not be opened — try a JPEG or PNG.", "error");
    };
    img.src = url;
  });
  photoClear.onclick = () => {
    if (photo?.src) URL.revokeObjectURL(photo.src);
    photo = null;
    form.photo.value = "";
    photoClear.hidden = true;
    redraw();
  };

  const fileName = () => {
    const m = current();
    const who = board === "both" || !m ? "lineups"
      : (board === "home" ? m.home : m.away).display_name;
    return `everyleague-${String(who).toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${
      m?.date || todayIso()}.png`;
  };

  downloadBtn.onclick = async () => {
    const blob = await graphics.exportPng(canvas, graphics.BOARD_FORMATS[format]);
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName();
    a.click();
    URL.revokeObjectURL(url);
  };
  copyBtn.hidden = !(window.isSecureContext
    && typeof navigator.clipboard?.write === "function"
    && typeof window.ClipboardItem === "function");
  copyBtn.onclick = async () => {
    try {
      const blob = await graphics.exportPng(canvas, graphics.BOARD_FORMATS[format]);
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      const original = copyBtn.textContent;
      copyBtn.textContent = "Copied";
      setTimeout(() => { copyBtn.textContent = original; }, 2000);
    } catch (_error) {
      flash("Could not copy the image — try Download instead.", "error");
    }
  };
  wireBoardShare(shareBtn, canvas, () => format, fileName);

  // #/graphics?type=lineups&match=<id>, from a match screen: find its
  // competition, then land on it.
  const wanted = params.get("match");
  if (wanted) {
    supabase.from("matches").select("competition_id").eq("match_id", wanted).limit(1)
      .then(({ data }) => {
        const compId = (data || [])[0]?.competition_id;
        if (!compId || !competitions.some((c) => c.id === compId)) { redraw(); return; }
        form.comp.value = compId;
        loadMatches(wanted);
      }, () => redraw());
  } else {
    redraw();
  }
}

// ── Comparison + form boards ────────────────────────────────────────────────
// Two teams side by side before a match, or a team's last five. Every figure
// is computed from what the database already holds (compare.js) — nothing is
// typed, so nothing on the board can be a typo. The reporter chooses which
// rows appear, and that is the whole of the editing: a number that is wrong
// on the board is wrong on the site too, and is fixed where the score is.

const COMPARE_BOARDS = [["compare", "Comparison"], ["form_home", "Home form"],
  ["form_away", "Away form"], ["form_both", "Both teams' form"]];

const COMPARE_MATCH_FIELDS = `${LINEUP_MATCH_FIELDS},season_id`;
const COMPARE_ROW_FIELDS = "match_id,competition_id,season_id,date,kickoff,status," +
  "home_team_id,away_team_id,home_goals,away_goals,source_type";

/** Everything both boards need for one match, in five reads: the season's
 *  matches, every meeting of the two teams, the table's entries and rules,
 *  and the two sides' goals. A failed goals read costs the top scorer, never
 *  the board. */
async function loadCompareData(match) {
  const comp = match.competition_id;
  const season = match.season_id;
  const h = match.home_team_id;
  const a = match.away_team_id;
  const [matchesRes, h2hRes, entriesRes, rulesRes, typeRes, goalsRes] = await Promise.all([
    supabase.from("matches").select(COMPARE_ROW_FIELDS)
      .eq("competition_id", comp).eq("season_id", season).limit(2000),
    supabase.from("matches").select(COMPARE_ROW_FIELDS)
      .or(`and(home_team_id.eq.${h},away_team_id.eq.${a}),and(home_team_id.eq.${a},away_team_id.eq.${h})`)
      .limit(500),
    supabase.from("entries").select("team_id,group,points_adjustment,status,team:teams(display_name)")
      .eq("competition_id", comp).eq("season_id", season),
    supabase.from("competition_seasons").select("points_win,points_draw")
      .eq("competition_id", comp).eq("season_id", season).limit(1),
    supabase.from("competitions").select("type").eq("competition_id", comp).limit(1),
    supabase.from("goals").select("match_id,team_id,player_id,player_name,goal_type," +
        "player:players!goals_player_id_fkey(known_as,full_name)," +
        "match:matches!inner(competition_id,season_id)")
      .eq("match.competition_id", comp).eq("match.season_id", season).in("team_id", [h, a]),
  ]);
  for (const res of [matchesRes, h2hRes, entriesRes]) if (res.error) throw res.error;
  if (goalsRes.error) console.warn("[everyleague] goals for the comparison:", goalsRes.error);
  const names = {};
  (entriesRes.data || []).forEach((e) => { names[e.team_id] = e.team?.display_name || e.team_id; });
  names[h] = match.home.display_name;
  names[a] = match.away.display_name;
  return {
    matches: matchesRes.data || [],
    h2hMatches: h2hRes.data || [],
    entries: (entriesRes.data || []).map((e) => ({ ...e, name: names[e.team_id] })),
    rules: (rulesRes.data || [])[0] || {},
    league: ((typeRes.data || [])[0]?.type || "league") !== "cup",
    goals: (goalsRes.data || []).map((g) => ({ match_id: g.match_id, team_id: g.team_id,
      player_id: g.player_id || "", goal_type: g.goal_type || "",
      name: g.player?.known_as || g.player?.full_name || g.player_name || "" })),
    names,
  };
}

function graphicsCompareFields(competitions) {
  const ticks = cmp.COMPARE_ROWS.map(([key, label, on]) => `
    <label class="rp-inline"><input type="checkbox" name="row_${key}"
      data-compare-row="${key}" ${on ? "checked" : ""}><span>${esc(label)}</span></label>`).join("");
  return `
    <label class="rp-label" for="gx-comp">Competition</label>
    <select class="rp-input" id="gx-comp" name="comp">
      <option value="">Choose a competition…</option>
      ${competitions.map((c) =>
        `<option value="${esc(c.id)}">${esc(c.label)}</option>`).join("")}
    </select>
    <label class="rp-label" for="gx-match">Match</label>
    <select class="rp-input" id="gx-match" name="match" disabled>
      <option value="">Choose a competition first</option>
    </select>

    <div class="rp-chip-row" data-compare-boards>
      ${COMPARE_BOARDS.map(([key, label], i) =>
        `<button class="rp-chip${i === 0 ? " is-on" : ""}" type="button"
           data-compare-board="${key}">${esc(label)}</button>`).join("")}
    </div>

    <fieldset class="rp-fieldset" data-compare-rows>
      <legend class="rp-label">Show on the board</legend>
      ${ticks}
    </fieldset>
    <p class="rp-hint" data-compare-note>This competition, this season, up to the
      day before the match. Head to head counts every earlier meeting.</p>

    <label class="rp-label" for="gx-eyebrow">Label</label>
    <input class="rp-input" id="gx-eyebrow" name="eyebrow" maxlength="40"
           autocapitalize="sentences"
           placeholder="Leave blank to use the competition name">
  `;
}

function wireCompareGraphics(competitions, accents, format, params) {
  const canvas = view.querySelector("[data-board]");
  const status = view.querySelector("[data-graphics-status]");
  const downloadBtn = view.querySelector("[data-download]");
  const copyBtn = view.querySelector("[data-copy-image]");
  const shareBtn = view.querySelector("[data-share-image]");
  const form = view.querySelector("[data-graphics-form]");
  const rowsField = view.querySelector("[data-compare-rows]");
  const note = view.querySelector("[data-compare-note]");
  const defaultNote = note.innerHTML;

  let bgColor = null;
  let board = "compare";
  let matches = [];
  let data = null;          // loadCompareData for the picked match
  let loadedFor = "";

  const current = () => matches.find((m) => m.match_id === form.match.value) || null;

  view.querySelectorAll("[data-format-chips] [data-format]").forEach((chip) => {
    chip.onclick = () => {
      if (chip.dataset.format === format) return;
      format = chip.dataset.format;
      view.querySelectorAll("[data-format-chips] [data-format]")
        .forEach((c) => c.classList.toggle("is-on", c === chip));
      syncUrl();
      redraw();
    };
  });
  view.querySelectorAll("[data-bg-swatches] [data-swatch]").forEach((btn, i) => {
    btn.onclick = () => {
      bgColor = graphics.BACKGROUND_SWATCHES[i].value;
      view.querySelectorAll("[data-bg-swatches] [data-swatch]").forEach((b, j) => {
        b.classList.toggle("is-on", j === i);
        b.setAttribute("aria-pressed", String(j === i));
      });
      redraw();
    };
  });
  view.querySelectorAll("[data-compare-board]").forEach((chip) => {
    chip.onclick = () => {
      board = chip.dataset.compareBoard;
      view.querySelectorAll("[data-compare-board]")
        .forEach((c) => c.classList.toggle("is-on", c === chip));
      rowsField.hidden = board !== "compare";
      redraw();
    };
  });
  rowsField.addEventListener("change", redraw);

  function syncUrl() {
    const match = form.match.value ? `&match=${encodeURIComponent(form.match.value)}` : "";
    history.replaceState(null, "", `#/graphics?type=compare&format=${format}${match}`);
  }

  const crests = new Map();
  async function teamRef(team) {
    const key = `${team.legacy_code}|${team.club_id}`;
    if (!crests.has(key)) crests.set(key, await graphics.loadCrest(team.legacy_code, team.club_id));
    return { name: team.display_name || "", img: crests.get(key) };
  }

  const ticked = () => cmp.COMPARE_ROWS.map(([key]) => key)
    .filter((key) => form[`row_${key}`]?.checked);

  /** What the screen says under the ticks: the period, and every ticked row
   *  the data could not fill, so a missing line on the board is explained
   *  rather than looking like a bug. */
  function explain(m, out) {
    const gaps = [];
    const keys = new Set(ticked());
    if (!data.league && (keys.has("position") || keys.has("points"))) {
      gaps.push("A cup has no table, so there is no position or points.");
    }
    if (keys.has("top_scorer")) {
      [[m.home_team_id, "home"], [m.away_team_id, "away"]].forEach(([id, side]) => {
        if (out.topScorer?.[side]) return;
        const ids = new Set(cmp.playedBefore(data.matches, m).map((x) => x.match_id));
        const scored = data.goals.filter((g) => g.team_id === id && ids.has(g.match_id)).length;
        const gf = cmp.teamRecord(cmp.playedBefore(data.matches, m), id).gf;
        if (gf) gaps.push(`No top scorer for ${data.names[id]}: ${scored} of their ${gf} `
          + "goals have a scorer, and the board only names one when every goal does.");
      });
    }
    if (keys.has("h2h") && !out.h2h) gaps.push("These two have not met before.");
    if (!out.played.home && !out.played.away) {
      gaps.push("Neither side has played in this competition this season yet.");
    }
    note.innerHTML = [defaultNote, ...gaps.map(esc)].join(" ");
  }

  async function buildState() {
    const m = current();
    const compLabel = competitions.find((c) => c.id === form.comp.value)?.label || "";
    const season = await activeSeason().catch(() => null);
    const base = {
      competitionName: form.eyebrow.value.trim() || compLabel,
      seasonLabel: season?.label || "", background: bgColor,
      accent: accents[form.comp.value] || null,
    };
    if (!m || !data) return { template: null, state: base, filled: false };
    const [home, away] = await Promise.all([teamRef(m.home), teamRef(m.away)]);
    const kickoff = boardKickoff(m.kickoff);
    const when = [formatShortDate(m.date), kickoff ? `KO ${kickoff}` : "",
      m.venue?.name || ""].filter(Boolean).join("  ·  ");
    const out = cmp.buildCompare({ match: m, matches: data.matches,
      h2hMatches: data.h2hMatches, entries: data.entries, rules: data.rules,
      goals: data.goals, league: data.league, keys: ticked(),
      teamName: (id) => data.names[id] || id });
    explain(m, out);
    const n = Math.max(out.forms.home.length, out.forms.away.length);
    const last = `LAST ${n || cmp.FORM_LENGTH}`;
    const shared = { ...base, home, away, when };
    if (board === "compare") {
      return { template: "compare_match", filled: out.rows.length > 0 || Boolean(out.form),
        state: { ...shared, ...out, kind: "MATCH PREVIEW", formLabel: `FORM · ${last}` } };
    }
    if (board === "form_both") {
      return { template: "form_match", filled: n > 0,
        state: { ...shared, form: out.forms, formLabel: last,
          summaryHome: out.summaries.home, summaryAway: out.summaries.away } };
    }
    const isHome = board === "form_home";
    const list = isHome ? out.forms.home : out.forms.away;
    const opponent = isHome ? away : home;
    // "Next" only while the match is still to come: after it, this board is
    // the run going into it, and the result is the results board's to say.
    const upcoming = !["played", "awarded"].includes(m.status);
    const next = upcoming ? `Next: ${isHome ? "v" : "at"} ${opponent.name}  ·  ${
      formatShortDate(m.date)}` : "";
    return { template: "form_team", filled: list.length > 0,
      state: { ...base, team: isHome ? home : away, form: list,
        formLabel: `${last}  ·  ${(compLabel || "").toUpperCase()}`,
        summary: isHome ? out.summaries.home : out.summaries.away, next } };
  }

  let drawToken = 0;
  async function redraw() {
    const token = ++drawToken;
    await graphics.ensureFonts();
    const { template, state, filled } = await buildState();
    if (token !== drawToken) return;
    if (template) graphics.drawBoard(canvas, template, state, format);
    else graphics.drawBoard(canvas, "compare_match", { ...state, rows: [] }, format);
    downloadBtn.disabled = !filled;
    copyBtn.disabled = !filled;
    shareBtn.disabled = !filled;
    status.textContent = filled ? ""
      : !current() ? "Choose a competition and a match."
      : !data ? "Loading the season…"
      : "Nothing to show yet — neither side has a played match this season.";
  }

  async function loadMatches(selectId = "") {
    const compId = form.comp.value;
    form.match.disabled = true;
    matches = [];
    data = null;
    if (!compId) {
      form.match.innerHTML = `<option value="">Choose a competition first</option>`;
      await redraw();
      return;
    }
    form.match.innerHTML = `<option value="">Loading matches…</option>`;
    try {
      const { data: rows, error } = await supabase.from("matches").select(COMPARE_MATCH_FIELDS)
        .eq("competition_id", compId)
        .gte("date", addDaysIso(todayIso(), -7)).lte("date", addDaysIso(todayIso(), 14))
        .order("date", { ascending: true }).order("kickoff", { ascending: true })
        .limit(GRAPHICS_MATCH_CAP);
      if (error) throw error;
      matches = rows || [];
    } catch (error) {
      form.match.innerHTML = `<option value="">Could not load matches</option>`;
      flash(humanError(error), "error");
      return;
    }
    // A match picked from a match screen may be older than last week; it is
    // fetched on its own so the deep link still lands.
    if (selectId && !matches.some((m) => m.match_id === selectId)) {
      const { data: one } = await supabase.from("matches").select(COMPARE_MATCH_FIELDS)
        .eq("match_id", selectId).limit(1);
      if (one?.[0]) matches.unshift(one[0]);
    }
    form.match.innerHTML = matches.length
      ? `<option value="">Choose a match…</option>${matches.map((m) =>
        `<option value="${esc(m.match_id)}">${esc(formatShortDate(m.date))} · ${
          esc(m.home.display_name)} v ${esc(m.away.display_name)}</option>`).join("")}`
      : `<option value="">No matches from last week to the next fortnight</option>`;
    form.match.disabled = !matches.length;
    if (selectId && matches.some((m) => m.match_id === selectId)) {
      form.match.value = selectId;
      await pickMatch();
    } else {
      await redraw();
    }
  }

  async function pickMatch() {
    syncUrl();
    const m = current();
    data = null;
    note.innerHTML = defaultNote;
    if (!m) { await redraw(); return; }
    loadedFor = m.match_id;
    await redraw();
    try {
      const loaded = await loadCompareData(m);
      if (loadedFor !== m.match_id) return;   // another match was picked meanwhile
      data = loaded;
    } catch (error) {
      flash(humanError(error), "error");
    }
    await redraw();
  }

  form.comp.addEventListener("change", () => loadMatches());
  form.match.addEventListener("change", pickMatch);
  let eyebrowTimer;
  form.eyebrow.addEventListener("input", () => {
    clearTimeout(eyebrowTimer);
    eyebrowTimer = setTimeout(redraw, 200);
  });

  const fileName = () => {
    const m = current();
    const who = !m ? "comparison"
      : board === "form_home" ? `${m.home.display_name}-form`
      : board === "form_away" ? `${m.away.display_name}-form`
      : `${m.home.display_name}-v-${m.away.display_name}${board === "compare" ? "" : "-form"}`;
    return `everyleague-${String(who).toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${
      m?.date || todayIso()}.png`;
  };
  downloadBtn.onclick = async () => {
    const blob = await graphics.exportPng(canvas, graphics.BOARD_FORMATS[format]);
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName();
    a.click();
    URL.revokeObjectURL(url);
  };
  copyBtn.hidden = !(window.isSecureContext
    && typeof navigator.clipboard?.write === "function"
    && typeof window.ClipboardItem === "function");
  copyBtn.onclick = async () => {
    try {
      const blob = await graphics.exportPng(canvas, graphics.BOARD_FORMATS[format]);
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      const original = copyBtn.textContent;
      copyBtn.textContent = "Copied";
      setTimeout(() => { copyBtn.textContent = original; }, 2000);
    } catch (_error) {
      flash("Could not copy the image — try Download instead.", "error");
    }
  };
  wireBoardShare(shareBtn, canvas, () => format, fileName);

  // #/graphics?type=compare&match=<id>, from a match screen.
  const wanted = params.get("match");
  if (wanted) {
    supabase.from("matches").select("competition_id").eq("match_id", wanted).limit(1)
      .then(({ data: rows }) => {
        const compId = (rows || [])[0]?.competition_id;
        if (!compId || !competitions.some((c) => c.id === compId)) { redraw(); return; }
        form.comp.value = compId;
        loadMatches(wanted);
      }, () => redraw());
  } else {
    redraw();
  }
}

// ── League boards ───────────────────────────────────────────────────────────
// The Compare tab (#/ops?tab=compare) as something that can be posted: which
// league scores most, where clean sheets are kept, the best defence across
// every league this season. The figures are the Compare tab's own — same
// views, same definitions (league_stats.js) — so a board can never say a
// number the admin screen disagrees with. Like the comparison board, nothing
// here is typed: the reporter picks what to show, and that is all.
//
// Competitions under a minimum played are LEFT OFF the board and named on
// the screen. Mangochi's U14 league has played three and averages 4.67; it
// would top every scoring board and mean nothing.

const LEAGUE_BOARDS = [["ranking", "League ranking"], ["dashboard", "Season in numbers"],
  ["teams", "Top teams"]];
const LEAGUE_GROUPS = [["competition", "Leagues"], ["level", "Levels"],
  ["category", "Categories"]];
const LEAGUE_DASHBOARD_DEFAULT = ["gpg", "clean", "home", "rout"];
const LEAGUE_DASHBOARD_MAX = 4;

function graphicsLeagueFields() {
  const chips = (attr, list, on) => `<div class="rp-chip-row">${list.map(([key, label]) =>
    `<button class="rp-chip${key === on ? " is-on" : ""}" type="button"
       data-${attr}="${esc(key)}">${esc(label)}</button>`).join("")}</div>`;
  const options = (list, on) => list.map((o) => `<option value="${esc(o.key)}"${
    o.key === on ? " selected" : ""}>${esc(o.label)}</option>`).join("");
  return `
    ${chips("league-board", LEAGUE_BOARDS, "ranking")}

    <label class="rp-label" for="gx-season">Season</label>
    <select class="rp-input" id="gx-season" name="season" disabled>
      <option value="">Loading…</option>
    </select>

    <div data-league-only="ranking dashboard">
      <span class="rp-label">Compare</span>
      ${chips("league-group", LEAGUE_GROUPS, "competition")}
    </div>
    <div data-league-only="ranking">
      <label class="rp-label" for="gx-metric">Figure</label>
      <select class="rp-input" id="gx-metric" name="metric">${options(ls.BOARD_METRICS, "gpg")}</select>
    </div>
    <fieldset class="rp-fieldset" data-league-only="dashboard">
      <legend class="rp-label">Figures (up to ${LEAGUE_DASHBOARD_MAX})</legend>
      ${ls.BOARD_METRICS.map((m) => `<label class="rp-inline"><input type="checkbox"
        name="dash_${m.key}" data-dash-metric="${m.key}"
        ${LEAGUE_DASHBOARD_DEFAULT.includes(m.key) ? "checked" : ""}><span>${
        esc(m.label)}</span></label>`).join("")}
    </fieldset>
    <div data-league-only="teams">
      <label class="rp-label" for="gx-tmetric">Ranked by</label>
      <select class="rp-input" id="gx-tmetric" name="tmetric">${options(ls.TEAM_METRICS, "attack")}</select>
    </div>

    <div class="rp-row">
      <div data-league-only="ranking teams"><label class="rp-label" for="gx-topn">Show</label>
        <select class="rp-input" id="gx-topn" name="topn">
          <option value="5">Top 5</option>
          <option value="8" selected>Top 8</option>
          <option value="10">Top 10</option>
        </select></div>
      <div data-league-only="ranking dashboard" data-league-min><label class="rp-label" for="gx-min">League minimum</label>
        <select class="rp-input" id="gx-min" name="min">${ls.COMP_MIN_PLAYED.map((n) =>
          `<option value="${n}"${n === 20 ? " selected" : ""}>${n}+ matches</option>`).join("")}
        </select></div>
      <div data-league-only="teams"><label class="rp-label" for="gx-tmin">Team minimum</label>
        <select class="rp-input" id="gx-tmin" name="tmin">${ls.TEAM_MIN_PLAYED.map((n) =>
          `<option value="${n}"${n === 6 ? " selected" : ""}>${n}+ played</option>`).join("")}
        </select></div>
    </div>

    <div class="rp-picks" data-league-comps></div>
    <p class="rp-hint" data-league-note></p>

    <label class="rp-label" for="gx-eyebrow">Label</label>
    <input class="rp-input" id="gx-eyebrow" name="eyebrow" maxlength="40"
           autocapitalize="sentences" placeholder="League comparison">
    <label class="rp-label" for="gx-headline">Headline</label>
    <input class="rp-input" id="gx-headline" name="headline" maxlength="${TRENDING_HEADLINE_MAX}"
           autocapitalize="sentences">
    <label class="rp-label" for="gx-subtext">Subtext</label>
    <textarea class="rp-input" id="gx-subtext" name="subtext" rows="2"
              maxlength="${TRENDING_BODY_MAX}" autocapitalize="sentences"></textarea>
    <p class="rp-hint">Leave these blank for the figure's own title and a line
      saying what it counts.</p>
  `;
}

function wireLeagueGraphics(accents, format, params) {
  const canvas = view.querySelector("[data-board]");
  const status = view.querySelector("[data-graphics-status]");
  const downloadBtn = view.querySelector("[data-download]");
  const copyBtn = view.querySelector("[data-copy-image]");
  const shareBtn = view.querySelector("[data-share-image]");
  const form = view.querySelector("[data-graphics-form]");
  const compsField = view.querySelector("[data-league-comps]");
  const note = view.querySelector("[data-league-note]");

  let bgColor = null;
  let board = LEAGUE_BOARDS.some(([k]) => k === params.get("board")) ? params.get("board") : "ranking";
  let group = "competition";
  let data = null;            // loadOpsCompare(): { comps, teams }
  let seasons = [];
  let crestCodes = new Map(); // team_id -> legacy_code, for crests; optional
  const excluded = new Set(); // competition|season keys the reporter unticked

  const syncUrl = () => history.replaceState(null, "",
    `#/graphics?type=leagues&format=${format}&board=${board}`);

  function syncVisibility() {
    // The minimum is a competition's: a level sums dozens of them, so it is
    // only offered when the bars ARE competitions.
    view.querySelectorAll("[data-league-only]").forEach((el) => {
      el.hidden = !el.dataset.leagueOnly.split(" ").includes(board)
        || (el.hasAttribute("data-league-min") && group !== "competition");
    });
    view.querySelectorAll("[data-league-board]").forEach((c) =>
      c.classList.toggle("is-on", c.dataset.leagueBoard === board));
    view.querySelectorAll("[data-league-group]").forEach((c) =>
      c.classList.toggle("is-on", c.dataset.leagueGroup === group));
    const placeholder = { ranking: "League comparison", dashboard: "Season in numbers",
      teams: "Top teams" }[board];
    form.eyebrow.placeholder = placeholder;
  }

  view.querySelectorAll("[data-format-chips] [data-format]").forEach((chip) => {
    chip.onclick = () => {
      if (chip.dataset.format === format) return;
      format = chip.dataset.format;
      view.querySelectorAll("[data-format-chips] [data-format]")
        .forEach((c) => c.classList.toggle("is-on", c === chip));
      syncUrl();
      redraw();
    };
  });
  view.querySelectorAll("[data-bg-swatches] [data-swatch]").forEach((btn, i) => {
    btn.onclick = () => {
      bgColor = graphics.BACKGROUND_SWATCHES[i].value;
      view.querySelectorAll("[data-bg-swatches] [data-swatch]").forEach((b, j) => {
        b.classList.toggle("is-on", j === i);
        b.setAttribute("aria-pressed", String(j === i));
      });
      redraw();
    };
  });
  view.querySelectorAll("[data-league-board]").forEach((chip) => {
    chip.onclick = () => {
      board = chip.dataset.leagueBoard;
      syncVisibility(); syncUrl(); drawCompTicks(); redraw();
    };
  });
  view.querySelectorAll("[data-league-group]").forEach((chip) => {
    chip.onclick = () => {
      group = chip.dataset.leagueGroup;
      syncVisibility(); drawCompTicks(); redraw();
    };
  });

  /** This season's competitions with a played match, before the reporter's
   *  ticks. A league with none can never reach a board, so it is not a box. */
  const scoped = () => (data ? ls.inScope(data.comps, { season: form.season.value })
    .filter((r) => r.played > 0) : []);
  const keyOf = (r) => `${r.competition_id}|${r.season_id}`;
  const onBoard = () => scoped().filter((r) => !excluded.has(keyOf(r)));
  const minPlayed = () => Number(form.min.value) || 0;

  /** The tick list: quick picks across the top, then one section per region
   *  (national first), each with its own tick-all. A league under the minimum
   *  stays tickable but says it will not show, so a box that changes nothing
   *  on the board is explained rather than looking broken.
   *
   *  Drawn again when the season, the minimum or a pick changes; a single
   *  tick only updates the counts and the pick highlight, so the box being
   *  tapped is never thrown away under the finger. */
  function drawCompTicks() {
    const rows = scoped();
    if (!rows.length) {
      compsField.innerHTML = '<p class="rp-hint">No league has played a match this season.</p>';
      return;
    }
    const min = board !== "teams" && group === "competition" ? minPlayed() : 0;
    const sections = ls.regionGroups(rows).map((sec) => {
      const list = sec.rows.slice().sort((a, b) => b.played - a.played
        || a.competition_name.localeCompare(b.competition_name));
      return `<section class="rp-pick-group" data-pick-group="${esc(sec.key)}">
        <div class="rp-pick-head"><span>${esc(sec.label)}</span>
          <button class="rp-link" type="button" data-pick-section="${esc(sec.key)}"></button></div>
        ${list.map((r) => `<label class="rp-pick-row${r.played < min ? " is-short" : ""}">
          <input type="checkbox" data-league-comp="${esc(keyOf(r))}"
            ${excluded.has(keyOf(r)) ? "" : "checked"}>
          <span class="rp-pick-name">${esc(r.competition_name)}</span>
          <span class="rp-pick-n">${r.played < min ? `${r.played} · too few` : r.played}</span>
        </label>`).join("")}</section>`;
    }).join("");
    compsField.innerHTML = `
      <div class="rp-pick-top"><span class="rp-label">Leagues on the board</span>
        <span class="rp-pick-count" data-pick-count></span></div>
      <div class="rp-chip-row">${ls.usefulPicks(rows).map((p) =>
        `<button class="rp-chip" type="button" data-pick="${esc(p.key)}">${esc(p.label)}</button>`)
        .join("")}</div>
      ${sections}`;
    syncPicks();
  }

  /** The count, which quick pick (if any) the ticks now equal, and each
   *  section's button — "Tick all" until it is, then "Untick all". */
  function syncPicks() {
    const rows = scoped();
    const ticked = rows.filter((r) => !excluded.has(keyOf(r)));
    const count = compsField.querySelector("[data-pick-count]");
    if (count) count.textContent = `${ticked.length} of ${rows.length}`;
    compsField.querySelectorAll("[data-pick]").forEach((chip) => {
      const pick = ls.PICKS.find((p) => p.key === chip.dataset.pick);
      const on = rows.every((r) => pick.test(r) === !excluded.has(keyOf(r)));
      chip.classList.toggle("is-on", on);
      chip.setAttribute("aria-pressed", String(on));
    });
    const sections = ls.regionGroups(rows);
    compsField.querySelectorAll("[data-pick-section]").forEach((btn) => {
      const sec = sections.find((x) => x.key === btn.dataset.pickSection);
      const all = sec && sec.rows.every((r) => !excluded.has(keyOf(r)));
      btn.textContent = all ? "Untick all" : "Tick all";
    });
  }

  compsField.addEventListener("click", (event) => {
    const chip = event.target.closest("[data-pick]");
    const secBtn = event.target.closest("[data-pick-section]");
    if (!chip && !secBtn) return;
    const rows = scoped();
    if (chip) {
      const pick = ls.PICKS.find((p) => p.key === chip.dataset.pick);
      rows.forEach((r) => (pick.test(r) ? excluded.delete(keyOf(r)) : excluded.add(keyOf(r))));
    } else {
      const sec = ls.regionGroups(rows).find((x) => x.key === secBtn.dataset.pickSection);
      if (!sec) return;
      const all = sec.rows.every((r) => !excluded.has(keyOf(r)));
      sec.rows.forEach((r) => (all ? excluded.add(keyOf(r)) : excluded.delete(keyOf(r))));
    }
    drawCompTicks();
    redraw();
  });
  compsField.addEventListener("change", (event) => {
    const box = event.target.closest("[data-league-comp]");
    if (!box) return;
    if (box.checked) excluded.delete(box.dataset.leagueComp);
    else excluded.add(box.dataset.leagueComp);
    syncPicks();
    redraw();
  });

  form.addEventListener("change", (event) => {
    const name = event.target.name || "";
    if (event.target.closest("[data-league-comps]")) return;
    if (name.startsWith("dash_")) {
      const on = ls.BOARD_METRICS.filter((m) => form[`dash_${m.key}`].checked);
      if (on.length > LEAGUE_DASHBOARD_MAX) {
        event.target.checked = false;
        flash(`A board has room for ${LEAGUE_DASHBOARD_MAX} figures.`, "error");
        return;
      }
    }
    if (["season", "min"].includes(name)) drawCompTicks();
    redraw();
  });
  let typingTimer;
  form.addEventListener("input", (event) => {
    if (!["eyebrow", "headline", "subtext"].includes(event.target.name)) return;
    clearTimeout(typingTimer);
    typingTimer = setTimeout(redraw, 200);
  });

  const crests = new Map();
  async function crestFor(t) {
    const code = crestCodes.get(t.team_id) || "";
    const key = `${code}|${t.club_id || ""}`;
    if (!crests.has(key)) crests.set(key, await graphics.loadCrest(code, t.club_id));
    return { name: t.team_name, img: crests.get(key) };
  }

  /** The words under the headline when none is typed: what the ticked
   *  leagues have in common — the board travels without its caption. */
  const scopeWords = () => ls.describeSelection(onBoard(), scoped());

  async function buildState() {
    const season = seasons.find((x) => x.season_id === form.season.value);
    const typed = { headline: form.headline.value.trim(), subtext: form.subtext.value.trim() };
    const base = {
      competitionName: form.eyebrow.value.trim() || form.eyebrow.placeholder,
      kind: "STATS", seasonLabel: season?.label || "", background: bgColor, accent: null,
    };
    const rows = onBoard();
    const min = minPlayed();
    const scope = scopeWords();
    const notes = [];

    if (board === "teams") {
      const metric = ls.TEAM_METRICS.find((m) => m.key === form.tmetric.value) || ls.TEAM_METRICS[0];
      const tmin = Number(form.tmin.value) || 0;
      const leaders = ls.teamLeaders(data.teams, metric, { compKeys: new Set(rows.map(keyOf)),
        min: tmin, limit: Number(form.topn.value) || 8 });
      const single = rows.length === 1;
      const list = await Promise.all(leaders.map(async (r) => ({
        position: r.position, joint: r.joint, name: r.team.team_name, value: r.value,
        sub: single ? r.detail : `${r.team.competition_name} · ${r.detail}`,
        crest: await crestFor(r.team),
      })));
      if (!list.length && rows.length) notes.push(`No team has played ${tmin} matches here yet.`);
      const where = single ? rows[0].competition_name : scope
        || (rows.length === scoped().length ? "every league" : `${rows.length} leagues`);
      return { template: "team_leaders", notes, filled: list.length > 0, state: { ...base,
        accent: single ? accents[rows[0].competition_id] || null : null, rows: list,
        headline: typed.headline || metric.title,
        subtext: typed.subtext || `${metric.explain} · ${where} · ${tmin}+ played` } };
    }

    const groups = ls.groupRows(rows, group);
    const by = group === "competition" ? "" : `, by ${group}`;
    const leftOff = (off) => {
      const short = off.filter((g) => g.played > 0);
      if (group !== "competition" || !short.length) return;
      notes.push(`Left off for fewer than ${min} played: ${short.map((g) =>
        `${g.label} (${g.played})`).join(", ")}.`);
    };

    if (board === "dashboard") {
      const keys = ls.BOARD_METRICS.map((m) => m.key).filter((k) => form[`dash_${k}`].checked);
      const panels = ls.dashboard(groups, keys, { min: group === "competition" ? min : 0,
        per: 3 });
      if (panels.length) leftOff(ls.ranking(groups, ls.METRICS[0], { min }).leftOff);
      if (!keys.length) notes.push("Tick at least one figure.");
      return { template: "league_dashboard", notes, filled: panels.length > 0, state: { ...base,
        panels, headline: typed.headline,
        subtext: typed.subtext || [scope, group === "competition"
          ? `leagues with ${min}+ matches played` : `by ${group}`].filter(Boolean).join(" · ")
          .replace(/^./, (c) => c.toUpperCase()) } };
    }

    const metric = ls.BOARD_METRICS.find((m) => m.key === form.metric.value) || ls.BOARD_METRICS[0];
    const out = ls.ranking(groups, metric, { min: group === "competition" ? min : 0,
      limit: Number(form.topn.value) || 8 });
    leftOff(out.leftOff);
    if (out.total > out.bars.length) {
      notes.push(`Showing ${out.bars.length} of ${out.total}.`);
    }
    return { template: "league_ranking", notes, filled: out.bars.length > 0, state: { ...base,
      bars: out.bars, headline: typed.headline || metric.title,
      subtext: typed.subtext || [metric.explain + by, scope,
        group === "competition" ? `${min}+ matches played` : ""].filter(Boolean).join(" · ") } };
  }

  let drawToken = 0;
  async function redraw() {
    const token = ++drawToken;
    await graphics.ensureFonts();
    const built = data ? await buildState() : null;
    if (token !== drawToken) return;
    if (built) {
      graphics.drawBoard(canvas, built.template, built.state, format);
      note.textContent = built.notes.join(" ");
    } else {
      graphics.drawBoard(canvas, "league_ranking", { competitionName: "League comparison",
        kind: "STATS", background: bgColor, bars: [] }, format);
    }
    const filled = Boolean(built?.filled);
    downloadBtn.disabled = !filled;
    copyBtn.disabled = !filled;
    shareBtn.disabled = !filled;
    status.textContent = filled ? ""
      : !data ? "Loading the figures…"
      : !onBoard().length ? "No league is ticked for this season."
      : "Nothing to show — no league has played enough matches yet.";
  }

  const fileName = () => {
    const season = seasons.find((x) => x.season_id === form.season.value)?.label || todayIso();
    const what = board === "teams" ? form.tmetric.value
      : board === "dashboard" ? "season" : form.metric.value;
    return `everyleague-${board}-${what}-${season}`.toLowerCase()
      .replace(/[^a-z0-9]+/g, "-") + ".png";
  };
  downloadBtn.onclick = async () => {
    const blob = await graphics.exportPng(canvas, graphics.BOARD_FORMATS[format]);
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName();
    a.click();
    URL.revokeObjectURL(url);
  };
  copyBtn.hidden = !(window.isSecureContext
    && typeof navigator.clipboard?.write === "function"
    && typeof window.ClipboardItem === "function");
  copyBtn.onclick = async () => {
    try {
      const blob = await graphics.exportPng(canvas, graphics.BOARD_FORMATS[format]);
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      const original = copyBtn.textContent;
      copyBtn.textContent = "Copied";
      setTimeout(() => { copyBtn.textContent = original; }, 2000);
    } catch (_error) {
      flash("Could not copy the image — try Download instead.", "error");
    }
  };
  wireBoardShare(shareBtn, canvas, () => format, fileName);

  syncVisibility();
  redraw();

  // The Compare tab's two views, cached for the session, plus season labels.
  // Crests are a nicety: a failed teams read draws monograms.
  Promise.all([
    loadOpsCompare(),
    supabase.from("seasons").select("season_id,label,status,start_date")
      .order("start_date", { ascending: false }),
    graphicsTeams().catch(() => []),
  ]).then(([loaded, seasonsRes, teams]) => {
    if (!loaded) {
      status.textContent = "The comparison views are not in the database yet "
        + "(migration 0039).";
      return;
    }
    if (seasonsRes.error) throw seasonsRes.error;
    data = loaded;
    crestCodes = new Map(teams.map((t) => [t.team_id, t.legacy_code]));
    // Only seasons something was played in: a board of nothing is not a choice.
    const withPlay = new Set(data.comps.filter((r) => r.played > 0).map((r) => r.season_id));
    seasons = (seasonsRes.data || []).filter((x) => withPlay.has(x.season_id));
    const active = seasons.find((x) => x.status === "active") || seasons[0];
    form.season.innerHTML = seasons.map((x) => `<option value="${esc(x.season_id)}"${
      x === active ? " selected" : ""}>${esc(x.label)}${x.status === "active" ? " (this season)" : ""
      }</option>`).join("") || '<option value="">No season has a played match</option>';
    form.season.disabled = !seasons.length;
    drawCompTicks();
    redraw();
  }).catch((error) => {
    status.textContent = "Could not load the figures.";
    flash(humanError(error), "error");
  });
}

// ── Reporters ────────────────────────────────────────────────────────────────
// THE SCREEN THAT MEANS A NEW REPORTER DOES NOT HAVE TO WAIT FOR A LAPTOP.
//
// Everything here was scripts/reporters.py, which needs the secret key and so
// needs a trusted machine. That is still true of the half that mints a login —
// see supabase/functions/manage-reporters — but it was never true of the rest.
// Giving somebody a league is a two-column insert, and it was gated behind the
// same door as creating credentials, so a reporter who turned up on a Saturday
// waited until somebody was sitting at a checkout of this repo.
//
// Two paths out of this screen, for the two different things it does:
//
//   * Creating a reporter goes to the Edge Function, because only the secret
//     key may make an auth.users row. It comes back with a password, shown
//     ONCE — there is no SMTP on this project and nothing will ever mail it.
//   * Everything else is an RPC (0026), gated on is_admin() in Postgres.
//
// Nothing here nudges a rebuild. No page on everyleague.co renders a reporter,
// so unlike a rename or a scoreline none of this changes the published site.

/** Everyone, with their assignments folded in. Admin-only by RLS: the
 *  `reporters` policy is `auth_user_id = auth.uid() or is_admin()`, so an
 *  ordinary reporter reading this table gets exactly themselves — which is why
 *  the screen is gated in the router as well, rather than trusting a list that
 *  would quietly come back with one row. */
async function loadReporters() {
  const [{ data: reporters, error }, { data: assignments }] = await Promise.all([
    supabase.from("reporters")
      .select("reporter_id,name,email,role,active,auth_user_id")
      .order("reporter_id", { ascending: true }),
    supabase.from("reporter_assignments").select("reporter_id,competition_id"),
  ]);
  if (error) throw error;
  const byReporter = {};
  (assignments || []).forEach((a) => {
    (byReporter[a.reporter_id] ||= []).push(a.competition_id);
  });
  return (reporters || []).map((r) => ({
    ...r, competitions: byReporter[r.reporter_id] || [],
  }));
}

// The same unambiguous alphabet the CLI and the Edge Function use: no O/0, no
// l/1/I. A temporary password gets read aloud over WhatsApp and typed on a
// phone keyboard, where an ambiguous character is a support call.
const PASSWORD_ALPHABET =
  "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function suggestPassword(length = 14) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes,
    (b) => PASSWORD_ALPHABET[b % PASSWORD_ALPHABET.length]).join("");
}

/** The password panel. Deliberately loud, and deliberately not dismissed by
 *  the next render: this string exists nowhere else and cannot be looked up
 *  again — only reset, which invalidates the one already handed over. */
function credentialsPanel(email, password, heading) {
  return `
    <div class="rp-creds" data-creds>
      <h2 class="rp-field-head">${esc(heading)}</h2>
      <div class="rp-account-row"><span>Email</span><span>${esc(email)}</span></div>
      <div class="rp-account-row"><span>Password</span>
        <span><code class="rp-code">${esc(password)}</code></span></div>
      <button class="rp-btn is-ghost" type="button" data-copy
              data-value="${esc(password)}">Copy password</button>
      <p class="rp-hint">Shown once. Send it over a private channel — they can
        change it in Account. Nobody can read it back, only reset it.</p>
    </div>`;
}

function wireCopy(host) {
  host.querySelectorAll("[data-copy]").forEach((button) => {
    button.onclick = async () => {
      try {
        await navigator.clipboard.writeText(button.dataset.value);
        button.textContent = "Copied";
        setTimeout(() => { button.textContent = "Copy password"; }, 2000);
      } catch {
        // Clipboard access is refused often enough on a phone browser that
        // failing silently would look like a dead button. The password is on
        // screen either way.
        flash("Could not copy — select the password and copy it by hand.",
              "warn");
      }
    };
  });
}

/** A chip per competition, lit when assigned. Buttons rather than checkboxes
 *  for the reason the rest of this app gives: a 38px chip is a far easier tap
 *  than a 16px box. */
function competitionChips(comps, selected, attr) {
  return `<div class="rp-chip-row">${comps.map((c) => `
    <button class="rp-chip${selected.includes(c.competition_id) ? " is-on" : ""}"
            type="button" ${attr}="${esc(c.competition_id)}"
            aria-pressed="${selected.includes(c.competition_id)}"
            >${esc(c.label)}</button>`).join("")}</div>`;
}

async function renderReporters() {
  if (!context.isAdmin) {
    h(`<a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
       <p class="rp-empty">Only an administrator can manage reporters.</p>`);
    return;
  }

  h(`<div class="rp-loading"><span class="rp-spinner" aria-hidden="true"></span>
       <p>Loading reporters…</p></div>`);

  let reporters, comps;
  try {
    [reporters, comps] = await Promise.all([loadReporters(), entryCompetitions()]);
  } catch (error) {
    h(`<a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
       <p class="rp-empty">Could not load the reporters.</p>`);
    flash(humanError(error), "error");
    return;
  }

  const self = context.reporter?.reporter_id;

  h(`
    <a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
    <h1 class="rp-login-head">Reporters</h1>
    <p class="rp-login-sub">Create an account, give it leagues, and hand over
      the password. A reporter can only see and report the competitions ticked
      on their card.</p>

    <details class="rp-sec" data-new-reporter>
      <summary>＋ Add a reporter</summary>
      <div class="rp-sec-body">
        <form class="rp-form" data-create autocomplete="off">
          <label class="rp-label" for="rp-name">Name</label>
          <input class="rp-input" id="rp-name" name="name" required
                 autocapitalize="words" placeholder="James Banda">

          <label class="rp-label" for="rp-email">Email</label>
          <input class="rp-input" id="rp-email" name="email" type="email" required
                 autocapitalize="off" autocorrect="off" spellcheck="false"
                 placeholder="james@example.com">
          <p class="rp-hint">This is what they sign in with. It cannot be
            changed from here afterwards.</p>

          <label class="rp-label" for="rp-password">Password</label>
          <div class="rp-btn-row">
            <input class="rp-input" id="rp-password" name="password" required
                   minlength="8" autocapitalize="off" autocorrect="off"
                   spellcheck="false" value="${esc(suggestPassword())}">
            <button class="rp-btn is-ghost" type="button" data-regen>New</button>
          </div>
          <p class="rp-hint">Generated for you, and safe to send. Shown again
            once when the account is made, then never.</p>

          <label class="rp-label" for="rp-role">Role</label>
          <select class="rp-select" id="rp-role" name="role">
            <option value="reporter" selected>Reporter</option>
            <option value="admin">Administrator</option>
          </select>
          <p class="rp-hint">An administrator reports every competition without
            being assigned one, and can manage this screen.</p>

          <label class="rp-label">Leagues</label>
          ${comps.length
            ? competitionChips(comps, [], "data-new-comp")
            : '<p class="rp-hint">No competitions exist yet.</p>'}
          <p class="rp-hint">Tap to give access. An administrator does not need
            any of these.</p>

          <button class="rp-btn" type="submit" data-submit>Create reporter</button>
        </form>
      </div>
    </details>

    <div data-created></div>

    <h2 class="rp-group-head">Everyone
      <span class="rp-count">${reporters.length}</span></h2>
    <div data-reporter-list>
      ${reporters.map((r) => reporterCard(r, comps, self)).join("")}
    </div>
  `);

  wireCreateForm(comps);
  wireReporterCards(comps);
}

function reporterCard(r, comps, self) {
  const flags = [];
  if (r.role === "admin") flags.push("Administrator");
  if (!r.active) flags.push("Inactive");
  if (!r.auth_user_id) flags.push("No login");
  const isSelf = r.reporter_id === self;

  const covers = r.role === "admin"
    ? '<p class="rp-hint">An administrator reports every competition. These are recorded but not needed.</p>'
    : (r.competitions.length
        ? ""
        : '<p class="rp-hint">No leagues yet — this account can see nothing.</p>');

  return `
    <details class="rp-sec" data-reporter="${esc(r.reporter_id)}"
             data-email="${esc(r.email || "")}">
      <summary>${esc(r.name)}${flags.length
        ? `<span class="rp-sec-count">${esc(flags.join(" · "))}</span>` : ""}</summary>
      <div class="rp-sec-body">
        <div class="rp-account-row"><span>Email</span><span>${esc(r.email || "—")}</span></div>
        <div class="rp-account-row"><span>Id</span><span>${esc(r.reporter_id)}</span></div>

        <h2 class="rp-field-head">Leagues</h2>
        ${covers}
        ${comps.length
          ? competitionChips(comps, r.competitions, "data-comp")
          : '<p class="rp-hint">No competitions exist yet.</p>'}

        <h2 class="rp-field-head">Role</h2>
        ${isSelf
          ? `<p class="rp-hint">This is you. Your own role and account cannot be
               changed here — ask another administrator, or use the CLI.</p>`
          : `<div class="rp-chip-row">
               <button class="rp-chip${r.role === "reporter" ? " is-on" : ""}"
                       type="button" data-role-set="reporter">Reporter</button>
               <button class="rp-chip${r.role === "admin" ? " is-on" : ""}"
                       type="button" data-role-set="admin">Administrator</button>
             </div>`}

        <h2 class="rp-field-head">Access</h2>
        <div class="rp-btn-row">
          ${r.auth_user_id
            ? '<button class="rp-btn is-ghost" type="button" data-reset>Reset password</button>'
            : '<span class="rp-hint">No login to reset.</span>'}
          ${isSelf ? "" : `<button class="rp-btn is-quiet" type="button"
              data-active-set="${r.active ? "false" : "true"}"
              >${r.active ? "Deactivate" : "Reactivate"}</button>`}
        </div>
        ${isSelf ? "" : `<p class="rp-hint">Deactivating keeps their history and
          their leagues — it is reversible, and is not the same as forgetting
          what somebody covered.</p>`}
        <div data-card-creds></div>
      </div>
    </details>`;
}

function wireCreateForm(comps) {
  const details = view.querySelector("[data-new-reporter]");
  const form = details.querySelector("[data-create]");
  const chosen = [];

  // FIELDS ARE LOOKED UP BY SELECTOR, NOT AS form.name.
  //
  // Two of these four names collide with properties a form already has:
  // HTMLFormElement.prototype.name, and Element.prototype.role (ARIA
  // reflection). `form.name` and `form.role` DO still return the controls —
  // HTMLFormElement carries [LegacyOverrideBuiltIns], so named controls beat
  // the built-ins, and this was checked in a browser rather than assumed.
  // It is spelled out anyway because that is a lot of spec to have to know
  // before trusting three characters, and because the failure it would cause
  // is silent: `form.name.value` on a form whose `name` resolved to a string
  // is `undefined`, which submits an empty name rather than throwing.
  // Everywhere else in this app the field names happen not to collide
  // (`full_name`, `known_as`, `players`); here they do.
  const field = (name) => form.querySelector(`[name="${name}"]`);

  form.querySelector("[data-regen]").onclick = () => {
    field("password").value = suggestPassword();
  };

  form.querySelectorAll("[data-new-comp]").forEach((chip) => {
    chip.onclick = () => {
      const id = chip.dataset.newComp;
      const at = chosen.indexOf(id);
      if (at === -1) chosen.push(id); else chosen.splice(at, 1);
      chip.classList.toggle("is-on", at === -1);
      chip.setAttribute("aria-pressed", String(at === -1));
    };
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = form.querySelector("[data-submit]");
    if (button.disabled) return;
    button.disabled = true;
    button.textContent = "Creating…";

    const body = {
      action: "create",
      name: field("name").value.trim(),
      email: field("email").value.trim(),
      password: field("password").value,
      role: field("role").value,
      competitions: chosen,
    };

    let data, error;
    try {
      ({ data, error } = await supabase.functions.invoke("manage-reporters", { body }));
    } catch (err) {
      error = err;
    }
    button.disabled = false;
    button.textContent = "Create reporter";

    // NOTHING TYPED IS LOST ON FAILURE. The form keeps every field, including
    // the password, so a rejected email address is one correction away from a
    // retry rather than a re-type.
    if (error || !data?.reporter_id) {
      flash(await functionError(error, data), "error");
      return;
    }

    // The password panel goes OUTSIDE the form, above the list, because the
    // form is about to be cleared and reused and this is the one thing on the
    // screen that cannot be recovered if it scrolls away unread.
    const host = view.querySelector("[data-created]");
    host.innerHTML = credentialsPanel(data.email, data.password,
      `${body.name} can now sign in`);
    wireCopy(host);
    host.scrollIntoView({ block: "center" });

    form.reset();
    field("password").value = suggestPassword();
    chosen.length = 0;
    form.querySelectorAll("[data-new-comp]").forEach((chip) => {
      chip.classList.remove("is-on");
      chip.setAttribute("aria-pressed", "false");
    });
    details.open = false;
    flash(`${data.reporter_id} created.`, "ok");

    // The list is now wrong by one row. Redrawn rather than patched, so it
    // matches the database exactly. It replaces ONLY [data-reporter-list],
    // which is what keeps the password panel above it on screen — redrawing
    // the whole view here would wipe the one string that cannot be fetched
    // again.
    await refreshReporterList(comps);
  });
}

/** Redraw just the list, keeping the create form and its password panel.
 *
 *  A role change rewrites the card that describes it — the summary flags, and
 *  which of the two role chips is lit — so the row has to come back from the
 *  database rather than be patched in place. Two things are carried across the
 *  redraw, because losing either of them is worse than the staleness it fixes:
 *
 *    * WHICH CARDS WERE OPEN. Without this, promoting somebody collapses the
 *      card you are standing in and you have to find them again.
 *    * ANY PASSWORD ON SCREEN. It exists nowhere else and cannot be fetched
 *      again, only reset — so a reset followed by a role change would destroy
 *      the credential that had just been issued.
 */
async function refreshReporterList(comps) {
  let reporters;
  try {
    reporters = await loadReporters();
  } catch (error) {
    flash(humanError(error), "error");
    return;
  }
  const host = view.querySelector("[data-reporter-list]");
  if (!host) return;

  const open = new Set();
  const creds = new Map();
  host.querySelectorAll("[data-reporter]").forEach((card) => {
    if (card.open) open.add(card.dataset.reporter);
    const panel = card.querySelector("[data-card-creds]");
    if (panel?.innerHTML.trim()) creds.set(card.dataset.reporter, panel.innerHTML);
  });

  const self = context.reporter?.reporter_id;
  host.innerHTML = reporters.map((r) => reporterCard(r, comps, self)).join("");
  const count = view.querySelector(".rp-group-head .rp-count");
  if (count) count.textContent = String(reporters.length);

  host.querySelectorAll("[data-reporter]").forEach((card) => {
    if (open.has(card.dataset.reporter)) card.open = true;
    const kept = creds.get(card.dataset.reporter);
    if (kept) {
      const panel = card.querySelector("[data-card-creds]");
      panel.innerHTML = kept;
      wireCopy(panel);
    }
  });

  wireReporterCards(comps);
}

function wireReporterCards(comps) {
  view.querySelectorAll("[data-reporter]").forEach((card) => {
    const reporterId = card.dataset.reporter;

    // Assignments save on the tap, one competition at a time. There is no Save
    // button because there is nothing to batch: each chip is its own row, and
    // a reporter half-way through being given three leagues is a valid state.
    card.querySelectorAll("[data-comp]").forEach((chip) => {
      chip.onclick = async () => {
        if (chip.disabled) return;
        const on = chip.classList.contains("is-on");
        chip.disabled = true;
        const { error } = await supabase.rpc(
          on ? "admin_unassign_competition" : "admin_assign_competition",
          { p_reporter: reporterId, p_competition: chip.dataset.comp });
        chip.disabled = false;
        if (error) { flash(humanError(error), "error"); return; }
        // Painted only after the database agrees, so a chip never shows an
        // access level that was refused.
        chip.classList.toggle("is-on", !on);
        chip.setAttribute("aria-pressed", String(!on));
      };
    });

    card.querySelectorAll("[data-role-set]").forEach((chip) => {
      chip.onclick = async () => {
        const role = chip.dataset.roleSet;
        if (chip.classList.contains("is-on")) return;
        chip.disabled = true;
        const { error } = await supabase.rpc("admin_set_reporter_role",
          { p_reporter: reporterId, p_role: role });
        chip.disabled = false;
        if (error) { flash(humanError(error), "error"); return; }
        flash(role === "admin"
          ? "Promoted to administrator."
          : "Now an ordinary reporter.", "ok");
        refreshReporterList(comps);
      };
    });

    const activeBtn = card.querySelector("[data-active-set]");
    if (activeBtn) {
      activeBtn.onclick = async () => {
        const next = activeBtn.dataset.activeSet === "true";
        activeBtn.disabled = true;
        const { error } = await supabase.rpc("admin_set_reporter_active",
          { p_reporter: reporterId, p_active: next });
        activeBtn.disabled = false;
        if (error) { flash(humanError(error), "error"); return; }
        flash(next ? "Account reactivated." : "Account deactivated.", "ok");
        refreshReporterList(comps);
      };
    }

    const reset = card.querySelector("[data-reset]");
    if (reset) {
      reset.onclick = async () => {
        reset.disabled = true;
        reset.textContent = "Resetting…";
        let data, error;
        try {
          ({ data, error } = await supabase.functions.invoke("manage-reporters", {
            body: { action: "reset_password", reporter_id: reporterId },
          }));
        } catch (err) {
          error = err;
        }
        reset.disabled = false;
        reset.textContent = "Reset password";
        if (error || !data?.password) {
          flash(await functionError(error, data), "error");
          return;
        }
        // Inside the card, not at the top of the screen: the admin is looking
        // at one person, and a password panel anywhere else would leave them
        // checking which reporter it belonged to.
        const host = card.querySelector("[data-card-creds]");
        host.innerHTML = credentialsPanel(
          card.dataset.email, data.password, "New password");
        wireCopy(host);
        flash("Password reset. The old one no longer works.", "warn");
      };
    }
  });
}

/** An Edge Function failure, said in a sentence.
 *
 *  supabase-js reports a non-2xx as a FunctionsHttpError whose useful half —
 *  the `error` this function put in the body — is inside `context`, an
 *  unread Response. Without this, every refusal from manage-reporters reached
 *  the admin as "Edge Function returned a non-2xx status code", which names
 *  neither the problem nor what to do about it. The messages on the other side
 *  are written for a person; this is what lets them arrive.
 */
async function functionError(error, data) {
  const body = data?.error;
  if (body) return String(body);
  try {
    const response = error?.context;
    if (response && typeof response.json === "function") {
      const parsed = await response.json();
      if (parsed?.error) return String(parsed.error);
    }
  } catch { /* fall through to the generic sentence */ }
  return humanError(error);
}

// ── National teams ───────────────────────────────────────────────────────────
// A parallel world to everything above, and deliberately not folded into it.
// The nt_* tables record ONE team's perspective — `opponent` is a display name
// with no row to resolve, so there is no fixture between two teams here, only
// "Malawi played somebody". Trying to reuse the club screens would have meant
// pretending an opponent is a team; keeping them apart costs some repetition
// and keeps both honest.
//
// The other structural difference: a booking and a substitution are not
// records of their own. A card is a flag on the player's line-up row and a
// change is a role=sub_on row naming who it replaced, so the team sheet IS the
// stats screen and saves in one piece (see save_nt_lineup).

const NT_STATUSES = [
  { value: "played", label: "Full time", short: "FT", scored: true },
  { value: "scheduled", label: "Not played yet", short: "", scored: false },
  { value: "awarded", label: "Awarded", short: "AWD", scored: true },
];
const ntStatusMeta = (value) =>
  NT_STATUSES.find((s) => s.value === value) || NT_STATUSES[1];

const NT_ROLES = [
  ["starting", "Starting XI"],
  ["sub_on", "Came on"],
  ["unused_sub", "Unused sub"],
];
const NT_POSITIONS = ["", "GK", "DF", "MF", "FW"];
const NT_STAGES = [
  ["r64", "Round of 64"], ["r32", "Round of 32"], ["r16", "Round of 16"],
  ["qf", "Quarter-final"], ["sf", "Semi-final"], ["final", "Final"],
  ["3p", "Third-place play-off"],
];
const ntStageLabel = (v) => (NT_STAGES.find((s) => s[0] === v) || [v, v])[1];

/** The national teams this account may report. An admin gets all of them;
 *  everyone else gets exactly their nt_assignments. */
function ntTeams() {
  return once("ntTeams", async () => {
    const [{ data: teams, error }, { data: mine }] = await Promise.all([
      supabase.from("nt_teams").select("team_code,team_name,category"),
      supabase.from("nt_assignments").select("team_code"),
    ]);
    if (error) throw error;
    const allowed = new Set((mine || []).map((a) => a.team_code));
    return (teams || []).filter(
      (t) => context.isAdmin || allowed.has(t.team_code));
  });
}

const NT_MATCH_FIELDS =
  "match_id,team_code,date,kickoff,competition,opponent,home_away,neutral,"
  + "venue,city,country,team_score,opponent_score,status,coach,extra_time,"
  + "penalty_shootout,extra_time_result,source_ref";

/** A Malawi-perspective scoreline, written the way the page reads it. */
function ntScoreline(m) {
  if (m.team_score == null) return "";
  return m.home_away === "A" ? `${m.opponent_score}–${m.team_score}`
                             : `${m.team_score}–${m.opponent_score}`;
}

function ntCard(m, teamName) {
  const meta = [formatDate(m.date), formatKickoff(m.kickoff), m.venue]
    .filter(Boolean).join(" · ");
  const info = ntStatusMeta(m.status);
  const scored = m.team_score != null;
  const badge = scored
    ? `<span class="rp-badge is-done">${esc(info.short || "Result")}</span>`
    : (m.date && m.date < catToday()
        ? '<span class="rp-badge is-late">Needs result</span>' : "");
  return `
    <article class="rp-card">
      <div class="rp-card-comp">${esc(m.competition || "Friendly")}</div>
      <div class="rp-teams">
        <span class="rp-team">${esc(teamName)}</span>
        <span class="rp-score">${scored ? esc(m.team_score) : ""}</span>
        <span class="rp-team">${esc(m.opponent)}</span>
        <span class="rp-score">${scored ? esc(m.opponent_score) : ""}</span>
      </div>
      <p class="rp-card-meta">${esc(meta)} ${badge}</p>
      <a class="rp-btn${scored ? " is-ghost" : ""}" href="#/nt/m/${esc(m.match_id)}">
        ${scored ? "Edit result" : "Report match"}
      </a>
    </article>`;
}

async function renderNTHome(params) {
  h('<div class="rp-loading"><span class="rp-spinner"></span><p>Loading national teams…</p></div>');

  let teams;
  try {
    teams = await ntTeams();
  } catch (error) {
    h('<p class="rp-empty">Could not load the national teams.</p>'
      + '<a class="rp-btn is-ghost" href="#/">Back to my matches</a>');
    flash(humanError(error), "error");
    return;
  }
  if (!teams.length) {
    h(`<a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
       <p class="rp-empty">You are not assigned to a national team. An
         administrator can grant one.</p>`);
    return;
  }

  const wanted = params?.get("team") || "";
  const team = teams.find((t) => t.team_code === wanted) || teams[0];

  const [{ data: matches, error }, { data: comps }] = await Promise.all([
    supabase.from("nt_matches").select(NT_MATCH_FIELDS)
      .eq("team_code", team.team_code).order("date", { ascending: false }),
    supabase.from("nt_competitions").select("competition_name"),
  ]);
  if (error) {
    h('<p class="rp-empty">Could not load fixtures.</p>');
    flash(humanError(error), "error");
    return;
  }

  const today = catToday();
  const rows = matches || [];
  // "tbd" is a legal date meaning the fixture is agreed with no day yet, so it
  // sorts as upcoming rather than as something overdue.
  // A result with no date is not a fixture waiting for one: the archive
  // (0066) holds a 1957 friendly known only to the year, and it belongs with
  // the results, not under "Date to be confirmed".
  const undated = rows.filter((m) => !/^\d{4}-\d{2}-\d{2}$/.test(m.date || "")
    && m.team_score == null);
  const dated = rows.filter((m) => /^\d{4}-\d{2}-\d{2}$/.test(m.date || ""));
  const awaiting = dated.filter((m) => m.team_score == null && m.date <= today);
  const upcoming = dated.filter((m) => m.team_score == null && m.date > today);
  const done = rows.filter((m) => m.team_score != null);

  const list = (title, set) => set.length
    ? `<h2 class="rp-group-head">${esc(title)}
         <span class="rp-count">${set.length}</span></h2>`
      + set.map((m) => ntCard(m, team.team_name)).join("")
    : "";

  const teamPicker = teams.length > 1 ? `
    <label class="rp-filter rp-filter-wide">
      <span class="rp-filter-label">Team</span>
      <select class="rp-select" data-nt-team>
        ${teams.map((t) => `<option value="${esc(t.team_code)}"${
          t.team_code === team.team_code ? " selected" : ""}>
          ${esc(t.team_name)}</option>`).join("")}
      </select>
    </label>` : "";

  const names = [...new Set((comps || []).map((c) => c.competition_name))].sort();

  h(`<a class="rp-btn is-quiet" href="#/" style="margin-top:0">&larr; My matches</a>
     <h1 class="rp-greeting">${esc(team.team_name)}</h1>
     <p class="rp-sub">National team${team.category === "youth" ? " · youth" : ""}</p>
     <div class="rp-actions">
       <a class="rp-btn is-ghost" href="#/nt/add?team=${esc(team.team_code)}">＋ Add fixture</a>
       <a class="rp-btn is-ghost" href="#/nt/comps">Competitions</a>
       <button class="rp-btn is-quiet" type="button" data-refresh>Refresh</button>
     </div>
     ${teamPicker ? `<div class="rp-filters">${teamPicker}</div>` : ""}
     ${list("Awaiting result", awaiting)}
     ${list("Upcoming", upcoming)}
     ${list("Date to be confirmed", undated)}
     ${list("Results", done.slice(0, 20))}
     ${rows.length ? "" : '<p class="rp-empty">No fixtures for this team yet.</p>'}
     ${names.length ? `<p class="rp-hint">Competitions: ${names.map(esc).join(" · ")}</p>` : ""}`);

  const picker = view.querySelector("[data-nt-team]");
  if (picker) {
    picker.onchange = () => {
      location.hash = `#/nt?team=${encodeURIComponent(picker.value)}`;
    };
  }
  view.querySelector("[data-refresh]").onclick = () => {
    invalidateReference();
    renderNTHome(params);
  };
}

// ── Adding an international fixture ──────────────────────────────────────────
// Opponent and competition are FREE TEXT, unlike everywhere else in this app.
// That is the schema's shape, not an oversight: there is no table of national
// teams other than ours, and inventing one would mean maintaining a register
// of every country to record a friendly against Zambia.

async function renderNTAddFixture(params) {
  const teams = await ntTeams().catch(() => []);
  if (!teams.length) { location.hash = "#/nt"; return; }
  const wanted = params?.get("team") || "";
  const team = teams.find((t) => t.team_code === wanted) || teams[0];
  const { data: comps } = await supabase.from("nt_competitions")
    .select("competition_name");
  const names = [...new Set((comps || []).map((c) => c.competition_name))].sort();

  h(`<a class="rp-btn is-quiet" href="#/nt?team=${esc(team.team_code)}">&larr; ${esc(team.team_name)}</a>
     <h1 class="rp-login-head">Add an international</h1>
     <p class="rp-login-sub">${esc(team.team_name)}</p>
     <form class="rp-form" data-nt-fixture>
       <label class="rp-label" for="nt-comp">Competition</label>
       <input class="rp-input" id="nt-comp" name="competition" required
              list="nt-comp-list" placeholder="WAFCON, AFCON Qualification, Friendly"
              autocapitalize="words">
       <datalist id="nt-comp-list">
         ${names.map((n) => `<option value="${esc(n)}"></option>`).join("")}
       </datalist>
       <p class="rp-hint">Type a new name or pick one already in use.</p>

       <label class="rp-label" for="nt-opponent">Opponent</label>
       <input class="rp-input" id="nt-opponent" name="opponent" required
              placeholder="Cameroon" autocapitalize="words">

       <label class="rp-label" for="nt-date">Date</label>
       <input class="rp-input" id="nt-date" name="date" type="date">
       <p class="rp-hint">Leave blank if the day is not fixed yet.</p>

       <label class="rp-label" for="nt-kickoff">Kick-off</label>
       <input class="rp-input" id="nt-kickoff" name="kickoff" type="time">
       <p class="rp-hint">Malawi time.</p>

       <label class="rp-label">Home or away</label>
       <div class="rp-side-pick" role="radiogroup">
         <label><input type="radio" name="home_away" value="H" checked><span>Home</span></label>
         <label><input type="radio" name="home_away" value="A"><span>Away</span></label>
       </div>
       <label class="rp-inline" style="margin-top:8px">
         <input type="checkbox" name="neutral"><span>Neutral venue</span></label>

       <label class="rp-label" for="nt-venue">Venue</label>
       <input class="rp-input" id="nt-venue" name="venue" autocapitalize="words">
       <div class="rp-row">
         <input class="rp-input" name="city" placeholder="City" autocapitalize="words">
         <input class="rp-input" name="country" placeholder="Country" autocapitalize="words">
       </div>

       <button class="rp-btn" type="submit" data-submit>Add fixture</button>
     </form>`);

  const form = view.querySelector("[data-nt-fixture]");
  const button = form.querySelector("[data-submit]");
  let busy = false;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy) return;                            // rule 2
    clearFlash();
    busy = true; button.disabled = true; button.textContent = "Adding…";
    const { data, error } = await supabase.rpc("create_nt_match", {
      p_team_code: team.team_code,
      p_competition: form.competition.value,
      p_opponent: form.opponent.value,
      p_date: form.date.value || "",
      p_kickoff: form.kickoff.value || "",
      p_home_away: form.home_away.value,
      p_neutral: form.neutral.checked,
      p_venue: form.venue.value,
      p_city: form.city.value,
      p_country: form.country.value,
    });
    busy = false; button.disabled = false; button.textContent = "Add fixture";
    if (error) { flash(humanError(error), "error"); return; }   // rule 1
    flash("Fixture added.", "ok");
    location.hash = `#/nt/m/${(data || [])[0]?.match_id}`;
  });
}

// ── One international ────────────────────────────────────────────────────────

async function renderNTMatch(matchId) {
  h('<div class="rp-loading"><span class="rp-spinner"></span><p>Loading match…</p></div>');

  const [{ data: matches, error }, teams] = await Promise.all([
    supabase.from("nt_matches").select(NT_MATCH_FIELDS)
      .eq("match_id", matchId).limit(1),
    ntTeams().catch(() => []),
  ]);
  if (error) {
    h('<p class="rp-empty">Could not load this match.</p>');
    flash(humanError(error), "error");
    return;
  }
  const match = (matches || [])[0];
  if (!match) {
    h(`<p class="rp-empty">That match could not be found.</p>
       <a class="rp-btn is-ghost" href="#/nt">Back to national teams</a>`);
    return;
  }
  const team = teams.find((t) => t.team_code === match.team_code);
  if (!team) {
    h(`<p class="rp-empty">You are not assigned to that national team.</p>
       <a class="rp-btn is-ghost" href="#/nt">Back to national teams</a>`);
    return;
  }

  const state = {
    ours: match.team_score ?? 0,
    theirs: match.opponent_score ?? 0,
    status: match.team_score != null ? match.status : "played",
    extraTime: Boolean(match.extra_time),
    pens: match.penalty_shootout || "",
    source: match.source_ref || "",
    published: match.team_score != null,
    busy: false,
    open: {},
    teamName: team.team_name,
  };
  drawNTMatch(match, state);
}

function drawNTMatch(match, state) {
  captureDetailState(state);
  const meta = [formatDate(match.date), formatKickoff(match.kickoff),
                match.venue, match.city].filter(Boolean).join(" · ");
  const statusOptions = NT_STATUSES.map((s) => `
    <label class="rp-status-opt">
      <input type="radio" name="nt-status" value="${s.value}"
             ${s.value === state.status ? "checked" : ""}>
      <span>${esc(s.label)}</span>
    </label>`).join("");

  const done = state.published ? `
    <div class="rp-done">
      <div class="rp-done-tick" aria-hidden="true">&#10003;</div>
      <p class="rp-done-head">Published</p>
      <p class="rp-done-score">${esc(state.teamName)} ${esc(match.team_score)}&ndash;${esc(match.opponent_score)} ${esc(match.opponent)}</p>
      <p class="rp-done-status">Live on everyleague.co within a few minutes.</p>
    </div>` : "";

  h(`
    <a class="rp-btn is-quiet" href="#/nt?team=${esc(match.team_code)}" style="margin-top:0">&larr; ${esc(state.teamName)}</a>
    ${done}
    <p class="rp-report-comp">${esc(match.competition || "Friendly")}</p>
    <p class="rp-report-meta">${esc(meta)}</p>

    <section class="rp-side">
      <h2 class="rp-side-name">${esc(state.teamName)}</h2>
      <div class="rp-stepper">
        <button class="rp-step" type="button" data-nt-step="ours:-1" aria-label="One fewer">&minus;</button>
        <span class="rp-step-value" data-nt-value="ours" aria-live="polite">${state.ours}</span>
        <button class="rp-step" type="button" data-nt-step="ours:1" aria-label="One more">+</button>
      </div>
    </section>

    <section class="rp-side">
      <h2 class="rp-side-name">${esc(match.opponent)}</h2>
      <div class="rp-stepper">
        <button class="rp-step" type="button" data-nt-step="theirs:-1" aria-label="One fewer">&minus;</button>
        <span class="rp-step-value" data-nt-value="theirs" aria-live="polite">${state.theirs}</span>
        <button class="rp-step" type="button" data-nt-step="theirs:1" aria-label="One more">+</button>
      </div>
    </section>

    <h2 class="rp-field-head">Match status</h2>
    <div class="rp-status" data-nt-status>${statusOptions}</div>

    <label class="rp-inline" style="margin-top:12px">
      <input type="checkbox" data-nt-et ${state.extraTime ? "checked" : ""}>
      <span>Went to extra time</span></label>
    <label class="rp-label" for="nt-pens">Penalty shoot-out</label>
    <input class="rp-input" id="nt-pens" data-nt-pens value="${esc(state.pens)}"
           placeholder="e.g. 4-3" autocomplete="off">
    <p class="rp-hint">Leave blank unless it went to penalties.</p>

    <h2 class="rp-field-head">Source (where is this information from?)</h2>
    <input class="rp-input" type="text" data-nt-source maxlength="500"
           value="${esc(state.source)}"
           placeholder="Facebook link, or how you know"
           autocapitalize="sentences" autocorrect="off" spellcheck="false">
    <p class="rp-hint">Never shown publicly — it is there so a result can be
      checked later. A link, or plain words like &ldquo;told to me by the
      federation&rdquo;.</p>

    <div class="rp-publish">
      <button class="rp-btn" type="button" data-nt-publish></button>
      <p class="rp-publish-note" data-nt-note></p>
    </div>

    ${section("nt-reschedule", "Change date or ground", 0, `
      <p class="rp-hint" style="margin-top:0">The fixture was agreed one way
        and it happened another? Change it here. This saves on its own —
        it is not part of publishing the score.</p>
      <label class="rp-label" for="nt-rs-date">Date</label>
      <input class="rp-input" id="nt-rs-date" type="date" data-nt-rs-date
             value="${esc(/^\d{4}-\d{2}-\d{2}$/.test(match.date || "") ? match.date : "")}">
      <p class="rp-hint">Clear it if the match no longer has a fixed day.</p>
      <label class="rp-label" for="nt-rs-kickoff">Kick-off</label>
      <input class="rp-input" id="nt-rs-kickoff" type="time" data-nt-rs-kickoff
             value="${esc((match.kickoff || "").slice(0, 5))}">
      <p class="rp-hint">Malawi time.</p>
      <label class="rp-label" for="nt-rs-venue">Venue</label>
      <input class="rp-input" id="nt-rs-venue" data-nt-rs-venue maxlength="120"
             value="${esc(match.venue || "")}" autocapitalize="words">
      <div class="rp-row">
        <input class="rp-input" data-nt-rs-city placeholder="City"
               maxlength="120" value="${esc(match.city || "")}" autocapitalize="words">
        <input class="rp-input" data-nt-rs-country placeholder="Country"
               maxlength="120" value="${esc(match.country || "")}" autocapitalize="words">
      </div>
      <button class="rp-btn is-ghost" type="button" data-nt-rs-save>Save date and ground</button>
    `, state.open?.["nt-reschedule"])}

    <div data-nt-detail></div>
  `);

  drawNTDetail(match, state);
  wireNTReschedule(match, state);

  const valueEls = {
    ours: view.querySelector('[data-nt-value="ours"]'),
    theirs: view.querySelector('[data-nt-value="theirs"]'),
  };
  const publishBtn = view.querySelector("[data-nt-publish]");
  const note = view.querySelector("[data-nt-note]");
  const etEl = view.querySelector("[data-nt-et]");
  const pensEl = view.querySelector("[data-nt-pens]");
  const sourceEl = view.querySelector("[data-nt-source]");

  etEl.addEventListener("change", () => { state.extraTime = etEl.checked; });
  pensEl.addEventListener("input", () => { state.pens = pensEl.value; });
  sourceEl.addEventListener("input", () => { state.source = sourceEl.value; });

  function refresh() {
    const info = ntStatusMeta(state.status);
    valueEls.ours.textContent = state.ours;
    valueEls.theirs.textContent = state.theirs;
    view.querySelectorAll("[data-nt-step]").forEach((b) => {
      b.disabled = state.busy || !info.scored;
    });
    publishBtn.disabled = state.busy;
    publishBtn.textContent = state.busy ? "Publishing…"
      : info.scored ? `Publish ${state.ours}–${state.theirs} ${info.short}`
                    : "Save as not played yet";
    note.textContent = info.scored
      ? "This will appear on everyleague.co."
      : "This clears any score already recorded.";
  }
  state.refreshPublish = refresh;

  view.querySelector("[data-nt-status]").addEventListener("change", (e) => {
    state.status = e.target.value;
    refresh();
  });
  view.addEventListener("click", (event) => {
    const target = event.target.closest("[data-nt-step]");
    if (!target || target.disabled) return;
    const [side, delta] = target.dataset.ntStep.split(":");
    state[side] = Math.max(0, Math.min(99, state[side] + Number(delta)));
    refresh();
  });

  publishBtn.addEventListener("click", async () => {
    if (state.busy) return;                      // rule 2
    clearFlash();
    state.busy = true; refresh();
    const info = ntStatusMeta(state.status);
    const { data, error } = await supabase.rpc("submit_nt_result", {
      p_match_id: match.match_id,
      p_team_score: info.scored ? state.ours : null,
      p_opponent_score: info.scored ? state.theirs : null,
      p_status: state.status,
      p_extra_time: state.extraTime,
      p_penalty_shootout: state.pens.trim(),
      p_source_ref: state.source.trim(),
    });
    state.busy = false;
    if (error) { refresh(); flash(humanError(error), "error"); return; }  // rule 1
    Object.assign(match, (data || [])[0] || {});
    state.published = match.team_score != null;
    invalidateReference();
    flash("Published. The site updates in a few minutes.", "ok", 6000);
    requestRebuild();
    drawNTMatch(match, state);
  });

  refresh();
}

/** Moving an international to another day or ground.
 *
 *  One button rather than club football's two: update_nt_fixture (0012)
 *  already writes date, kickoff, venue, city and country together — nt_matches
 *  has no venues table to resolve a name against, so there is no second RPC to
 *  split the save across. Competition and opponent travel along unchanged;
 *  this screen has no box for either, so the values already on the match are
 *  sent straight back rather than exposed as editable here. */
function wireNTReschedule(match, state) {
  const dateEl = view.querySelector("[data-nt-rs-date]");
  const save = view.querySelector("[data-nt-rs-save]");
  if (!dateEl || !save) return;

  const kickoffEl = view.querySelector("[data-nt-rs-kickoff]");
  const venueEl = view.querySelector("[data-nt-rs-venue]");
  const cityEl = view.querySelector("[data-nt-rs-city]");
  const countryEl = view.querySelector("[data-nt-rs-country]");

  save.addEventListener("click", async () => {
    if (save.disabled) return;                  // rule 2: never submit twice
    clearFlash();

    const date = dateEl.value || "";
    const kickoff = kickoffEl.value || "";
    if (!date && kickoff) {
      flash("Set a date as well, or clear the kick-off time.", "error");
      return;
    }

    save.disabled = true;
    save.textContent = "Saving…";

    const { data, error } = await supabase.rpc("update_nt_fixture", {
      p_match_id: match.match_id,
      p_competition: match.competition,
      p_opponent: match.opponent,
      p_date: date,
      p_kickoff: kickoff,
      p_home_away: match.home_away,
      p_neutral: Boolean(match.neutral),
      p_venue: venueEl.value.trim(),
      p_city: cityEl.value.trim(),
      p_country: countryEl.value.trim(),
    });

    save.disabled = false;
    save.textContent = "Save date and ground";

    if (error) {
      // Rule 1: the inputs are untouched, so nothing typed is lost.
      flash(humanError(error), "error");
      return;
    }

    Object.assign(match, (data || [])[0] || {});
    flash("Saved.", "ok");
    drawNTMatch(match, state);
    requestRebuild();
  });
}

// ── The team sheet ───────────────────────────────────────────────────────────
//
// One screen for the XI, the bench, the changes, the cards and the armband,
// because that is how a team sheet is written, how it is stored, and how it is
// read back on everyleague.co. It replaced four separate accordions on the
// league screen — Cards, Substitutions, Line-ups, each with its own free-text
// name box — where entering one substitution meant typing two names that
// nothing checked against the eleven already entered.
//
// SQUAD-FIRST, PASTE AS A FALLBACK. A reporter covering a club covers it every
// week, so the second week should not be the first week's typing again. The
// squad is everyone that club has already fielded or scored through: tap a
// name and it joins the sheet carrying its player_id, its last shirt number
// and its last position. Typing is what happens when someone is genuinely new.
//
// WHY THE player_id MATTERS SO MUCH HERE. A name on a team sheet is worth
// something; a name that resolves to a player is worth much more — it is what
// makes the name clickable on the results page, what gives them a profile, and
// what makes "games played" a number rather than a guess. The tap is the whole
// design: it is faster than typing AND it is the path that carries the id.

const SHEET_ROLES = [
  ["starting", "Starting XI"],
  ["sub_on", "Came on"],
  ["unused_sub", "Unused sub"],
];
const SHEET_POSITIONS = ["", "GK", "DF", "MF", "FW"];

// One control, four states, cycled by tapping. Three checkboxes could express
// "yellow AND red AND second yellow", which is not a thing that can happen —
// and the database refuses it — so the control cannot offer it.
const CARD_STATES = [
  { key: "", label: "No card", short: "—" },
  { key: "yellow_card", label: "Yellow card", short: "Y" },
  { key: "yellow_red_card", label: "Second yellow", short: "YR" },
  { key: "red_card", label: "Red card", short: "R" },
];

const cardStateOf = (row) => row.red_card ? "red_card"
  : row.yellow_red_card ? "yellow_red_card"
  : row.yellow_card ? "yellow_card" : "";

function setCardState(row, key) {
  row.yellow_card = key === "yellow_card";
  row.yellow_red_card = key === "yellow_red_card";
  row.red_card = key === "red_card";
}

const STARTING_XI = 11;

/** A sheet's rows as save_lineup takes them: every field it reads, and none
 *  of the screen's own bookkeeping. One mapper for the sheet's Save button
 *  and the match report's "Save everything", so the two cannot send
 *  different shapes for the same sheet. */
function sheetPayload(rows) {
  return rows.map((r) => ({
    player_name: r.player_name, player_id: r.player_id || "",
    shirt_number: r.shirt_number || "", position: r.position || "",
    role: r.role || "starting", captain: Boolean(r.captain),
    motm: Boolean(r.motm),
    minute_on: r.minute_on || "", minute_off: r.minute_off || "",
    replaced_player: r.replaced_player || "",
    yellow_card: Boolean(r.yellow_card),
    yellow_red_card: Boolean(r.yellow_red_card),
    red_card: Boolean(r.red_card),
  }));
}

/** A sheet's FAM numbers, registered just before it saves (0065): whoever
 *  holds a number is linked, a linked player with none takes theirs, and an
 *  unlinked line is created as a player — unless the reporter unticked that.
 *  The ids land on sheet.rows, so the save_lineup call after this one carries
 *  them. It never stops that save: a failure is said, and the sheet goes up
 *  with the links it already had. Returns the sentence to show, or "". */
async function registerFamNumbers(sheet) {
  const payload = prematch.famPayload(sheet.rows, !sheet.famSkip);
  if (!payload.length) return "";
  const { data, error } = await supabase.rpc("register_fam_players", { p_rows: payload });
  if (error) {
    console.warn("[everyleague] FAM numbers not registered:", error);
    return `The FAM numbers were not recorded (${humanError(error)}), so anyone `
      + "new went on as a name.";
  }
  return prematch.famNote(prematch.applyFamResults(sheet.rows, data));
}

function blankSheetRow(player = {}) {
  return {
    player_name: player.name || "", player_id: player.player_id || "",
    shirt_number: player.shirt_number || "", position: player.position || "",
    role: "starting", captain: false, motm: false,
    minute_on: "", minute_off: "", replaced_player: "",
    yellow_card: false, yellow_red_card: false, red_card: false,
  };
}

/** The value this player carried most often, ties broken by the most recent.
 *
 *  THE LATEST ROW USED TO WIN OUTRIGHT, and one slip poisoned every sheet
 *  after it: a keeper typed in as 1 for eight weeks and 11 once by accident
 *  came back pre-filled as 11 for the rest of the season, so the correction
 *  had to be made again every single week. A number a reporter has entered
 *  twice for this team this season is a number they meant; a number entered
 *  once is a guess that the next agreeing pair quietly overrules.
 *
 *  Callers pass the counts in most-recent-first order and the strict `>`
 *  below keeps the earliest-inserted winner, so a player with no repeats at
 *  all still gets their latest — which is exactly the old behaviour. */
function commonest(counts) {
  let best = "";
  let bestN = 0;
  counts.forEach((n, value) => { if (n > bestN) { best = value; bestN = n; } });
  return best;
}

/** Saved sheet rows under their players' names, not the names they were typed
 *  under.
 *
 *  A NAME IS A LABEL ON AN ID, and the site has rendered sheets that way since
 *  0022 — but this screen read `player_name` straight off the row, so a player
 *  renamed from "Hermas" to "Hermas Masinja" on #/players kept the old name
 *  here, and the next save wrote it back. `replaced_player` is a name too
 *  (that is all the schema records, and save_lineup checks it against this
 *  sheet's names), so a substitution follows its starter's new name, per
 *  side. A row whose embed did not come back keeps what it had. */
function canonicalSheetNames(rows) {
  const renamed = new Map();
  const out = rows.map((r) => {
    const { players: person, ...row } = r;
    if (!row.player_id || !person) return row;
    const name = playerLabel({ player_id: row.player_id, ...person });
    if (name && name !== row.player_name) {
      renamed.set(`${row.team_id}|${row.player_name}`, name);
      row.player_name = name;
    }
    return row;
  });
  out.forEach((row) => {
    const to = row.replaced_player && renamed.get(`${row.team_id}|${row.replaced_player}`);
    if (to) row.replaced_player = to;
  });
  return out;
}

/** Everyone this side has already fielded, scored through, or listed.
 *
 *  Mostly derived: the list grows by itself as sheets are saved, which means
 *  week two is taps and week one is typing. Since 0057 a squad written on
 *  #/squad joins it too — that screen exists for the squad that arrives before
 *  the first sheet, and its whole payoff is that week one is taps as well. A
 *  registered shirt beats the tally, because it is the number the club issued
 *  rather than the one reporters happened to type most.
 *  A failure returns an empty list — the paste box still works, so a squad
 *  that cannot load costs convenience, never the entry. */
function clubSquad(teamId) {
  return once(`squad:${teamId}`, async () => {
    // The season each row belongs to rides along on the embed, because the
    // rule below is "this season" — a shirt is a fact about a squad list, and
    // squad lists are reissued every year.
    //
    // 600 rows where this was 300: a side plays some thirty matches a season
    // at eighteen names a sheet, and a window that does not cover one season
    // cannot count within it. It is one request per team per session, cached
    // by `once`, and a row is four short strings and a season id.
    const [season, [sheets, goals]] = await Promise.all([
      activeSeason().catch(() => null),
      Promise.all([
        // `created_at`, NOT `ord`. This ordered by ord for a year and the
        // comment under it claimed that meant "most recent first" — but
        // save_lineup numbers ord 1..N within each sheet and writes it
        // explicitly, so ord.desc means "everyone who was last on their own
        // team sheet", in no particular match order. The shirt this pre-filled
        // was therefore never the latest one; it was an arbitrary one. Every
        // sheet is deleted and re-inserted whole on save, so created_at is
        // when that sheet was last written, which is the order wanted here.
        supabase.from("lineups")
          .select("player_id,player_name,shirt_number,position,matches(season_id),players(full_name,known_as)")
          .eq("team_id", teamId)
          .order("created_at", { ascending: false }).limit(600),
        // Own goals excluded: goals.team_id is the BENEFICIARY, so an own
        // goal's scorer plays for the other side (0034's rule), and counting
        // one put the opposition's defender in this club's chips.
        supabase.from("goals").select("player_id")
          .eq("team_id", teamId).neq("player_id", UNKNOWN_PLAYER)
          .neq("goal_type", "own_goal").limit(300),
      ]),
    ]);
    const by = new Map();
    const bump = (counts, value) => {
      if (value) counts.set(value, (counts.get(value) || 0) + 1);
    };
    // Most recent first, so the first ANSWER seen for a player is their latest
    // shirt and position — the fallback, for anyone this season has not seen.
    // A blank is not an answer: a sheet entered as bare names must not put a
    // player's number beyond the reach of the sheet that did record it.
    (sheets.data || []).forEach((r) => {
      const key = r.player_id || `name:${r.player_name.toLowerCase()}`;
      if (!by.has(key)) {
        // The player's name, not the sheet's: a chip reading "Hermas" after
        // he was renamed Hermas Masinja is the row's spelling winning over
        // the id it belongs to.
        by.set(key, {
          player_id: r.player_id || "",
          name: r.player_id && r.players
            ? playerLabel({ player_id: r.player_id, ...r.players }) : r.player_name,
          shirt_number: "", position: "",
          shirts: new Map(), positions: new Map(),
        });
      }
      const entry = by.get(key);
      entry.shirt_number = entry.shirt_number || r.shirt_number || "";
      entry.position = entry.position || r.position || "";
      // A season that could not be read, or an embed the server declined,
      // leaves every tally empty and that fallback standing — degrading to
      // one sheet's worth of guess, never to nothing.
      if (!season || r.matches?.season_id !== season.season_id) return;
      bump(entry.shirts, r.shirt_number);
      bump(entry.positions, r.position);
    });
    by.forEach((entry) => {
      entry.shirt_number = commonest(entry.shirts) || entry.shirt_number;
      entry.position = commonest(entry.positions) || entry.position;
      delete entry.shirts;
      delete entry.positions;
    });
    // This season's squad list. Read after the tally, so a registered shirt
    // overwrites a guessed one; a position stays the sheet's when it has one,
    // because a sheet says where someone actually played. A sheet row typed
    // before the player had an id is folded in by name rather than listed
    // twice.
    if (season) {
      const { data: regs } = await supabase.from("registrations")
        .select("player_id,shirt_number,players(full_name,known_as,position)")
        .eq("team_id", teamId).eq("season_id", season.season_id);
      (regs || []).forEach((r) => {
        const name = playerLabel({ player_id: r.player_id, ...(r.players || {}) });
        const loose = `name:${name.toLowerCase()}`;
        if (!by.has(r.player_id) && by.has(loose)) {
          by.set(r.player_id, { ...by.get(loose), player_id: r.player_id, name });
          by.delete(loose);
        }
        const entry = by.get(r.player_id)
          || { player_id: r.player_id, name, shirt_number: "", position: "" };
        entry.shirt_number = r.shirt_number || entry.shirt_number;
        entry.position = entry.position || r.players?.position || "";
        by.set(r.player_id, entry);
      });
    }
    // A scorer who has never been on a sheet is still someone this club has
    // played, so they belong in the list — with no shirt and no position,
    // because nothing here knows them.
    const missing = [...new Set((goals.data || []).map((g) => g.player_id))]
      .filter((id) => !by.has(id));
    if (missing.length) {
      const { data } = await supabase.from("players")
        .select("player_id,full_name,known_as").in("player_id", missing);
      (data || []).forEach((p) => by.set(p.player_id, {
        player_id: p.player_id, name: playerLabel(p),
        shirt_number: "", position: "",
      }));
    }
    return [...by.values()].sort((a, b) => a.name.localeCompare(b.name));
  }).catch(() => []);
}

/** The same, for a national team: the latest squad announcement plus anyone
 *  who has appeared in a line-up since. */
function nationalSquad(teamCode) {
  return once(`ntsquad:${teamCode}`, async () => {
    const [squads, sheets] = await Promise.all([
      supabase.from("nt_squads")
        .select("player_id,player_name,shirt_number,position,announcement_date")
        .eq("team_id", teamCode).limit(300),
      // created_at, not ord — see clubSquad: ord is a place on a sheet, not a
      // date, and sorting by it never meant what this said it meant.
      supabase.from("nt_lineups")
        .select("player_id,player_name,shirt_number,position,created_at")
        .eq("team_id", teamCode)
        .order("created_at", { ascending: false }).limit(300),
    ]);
    const rows = squads.data || [];
    // The current squad is the row group sharing the most recent
    // announcement_date — the same rule src/nt.py applies when it renders one.
    const latest = rows.reduce(
      (best, r) => (r.announcement_date || "") > best ? r.announcement_date : best, "");
    const by = new Map();
    const put = (r) => {
      const key = r.player_id || `name:${r.player_name.toLowerCase()}`;
      if (!by.has(key)) {
        by.set(key, {
          player_id: r.player_id || "", name: r.player_name,
          shirt_number: r.shirt_number || "", position: r.position || "",
        });
      }
    };
    rows.filter((r) => (r.announcement_date || "") === latest).forEach(put);
    (sheets.data || []).forEach(put);
    // The same repeat rule as the club squad, with no season to scope it by:
    // a cap list is not seasonal, and a number worn in four internationals
    // beats one typed once. An announcement that carried a number keeps it —
    // that list IS the squad, where a team sheet is a report of one.
    const tally = new Map();
    (sheets.data || []).forEach((r) => {
      const key = r.player_id || `name:${r.player_name.toLowerCase()}`;
      if (!tally.has(key)) tally.set(key, { shirts: new Map(), positions: new Map() });
      const counts = tally.get(key);
      const bump = (map, value) => {
        if (value) map.set(value, (map.get(value) || 0) + 1);
      };
      bump(counts.shirts, r.shirt_number);
      bump(counts.positions, r.position);
    });
    const announced = new Set(rows.filter((r) => (r.announcement_date || "") === latest)
      .map((r) => r.player_id || `name:${r.player_name.toLowerCase()}`));
    tally.forEach((counts, key) => {
      const entry = by.get(key);
      if (!entry) return;
      // Per field, not per player: an announcement routinely lists numbers and
      // no positions, and the half it left blank is worth filling in.
      const keep = announced.has(key);
      if (!keep || !entry.shirt_number) {
        entry.shirt_number = commonest(counts.shirts) || entry.shirt_number;
      }
      if (!keep || !entry.position) {
        entry.position = commonest(counts.positions) || entry.position;
      }
    });
    return [...by.values()].sort((a, b) => a.name.localeCompare(b.name));
  }).catch(() => []);
}

/** The mutable sheet for one side, created on first sight from what is saved. */
function sheetState(state, key, saved) {
  state.sheets = state.sheets || {};
  if (!state.sheets[key]) {
    // `linking` is the index of the row whose "link to a player" box is open,
    // or null. One at a time: it is a repair, not a step in normal entry.
    //
    // `adding` is which end of the sheet a tapped name lands on. It starts
    // wherever the saved sheet left off — a sheet reopened with eleven
    // starters is being added to at the back, not the front.
    // `samename` is the "there is already a Steve Phiri — is this him?"
    // question, held open until it is answered, or null.
    // `review` is a pasted sheet being checked name by name before any of it
    // joins the rows (sheetReview), or null.
    const rows = (saved || []).map((r) => ({ ...r }));
    state.sheets[key] = {
      rows, filter: "", linking: null, samename: null, review: null,
      adding: rows.filter((r) => r.role === "starting").length >= STARTING_XI
        ? "unused_sub" : "starting",
    };
  }
  return state.sheets[key];
}

const onSheet = (sheet, entry) => sheet.rows.some((r) =>
  (entry.player_id && r.player_id === entry.player_id)
  || r.player_name.toLowerCase() === entry.name.toLowerCase());

/** "＋ Add “Steve Phiri”" turned out to mean two things. Which one?
 *
 *  The chip list is this CLUB's squad, so a name missing from it reads as
 *  "nobody here yet" — and the button under it used to go straight to
 *  create_player, which is idempotent on the name and therefore handed back
 *  whichever Steve Phiri the database already held. On an U20 sheet that is a
 *  senior player at another club, linked silently, with the reporter told
 *  nothing. It is where the Mzuzu District U20 mis-links came from.
 *
 *  So when the name already belongs to somebody, the chips are replaced by
 *  the question itself: here are the people of that name and the clubs they
 *  play for, or add a new one. Nothing is created until it is answered.
 *
 *  Only EXACT name matches get here. A near miss stays on the old path, where
 *  create_player's idempotence is still the right safety net — it is the thing
 *  that finds a player the search ranked too low to show. */
function samenameHtml(sheet, key) {
  const { name, players } = sheet.samename;
  const rows = players.map((p) => {
    const hint = playerHint(p);
    // The club this sheet is for. Almost always the answer when it is there,
    // and almost always absent — which is itself the answer.
    const here = (p.team_ids || []).includes(key);
    return `
      <button type="button" class="rp-squad-chip${here ? " is-here" : ""}"
              data-samename-pick="${esc(p.player_id)}"
              data-samename-name="${esc(playerLabel(p))}"
              data-sheet-key="${esc(key)}">
        ${esc(playerLabel(p))}${hint ? `<em>${esc(hint)}</em>` : ""}
      </button>`;
  }).join("");
  return `
    <p class="rp-hint">There is already a <b>${esc(name)}</b>. Is this him?</p>
    <div class="rp-squad-chips is-samename">${rows}
      <button type="button" class="rp-squad-chip is-new"
              data-samename-new="${esc(name)}" data-sheet-key="${esc(key)}">
        ＋ No — a different ${esc(name)}
      </button>
    </div>`;
}

/** Shirt order, then name: a graphic prints its XI by number far more often
 *  than by name, so the chips run the way the reporter's eye does. Anyone
 *  with no number follows, alphabetically, never out of the list. */
const shirtOrder = (a, b) => {
  const n = (p) => (/^\d+$/.test(p.shirt_number || "") ? Number(p.shirt_number) : 1e3);
  return n(a) - n(b) || a.name.localeCompare(b.name);
};

function squadListHtml(sheet, squad, key) {
  if (sheet.samename) return samenameHtml(sheet, key);
  const term = sheet.filter.trim().toLowerCase();
  const free = squad.filter((p) => !onSheet(sheet, p)).sort(shirtOrder);
  // A number in the box is a shirt: "23" off a graphic finds #23 without
  // knowing whether he is McLean Mwale or a Mwale with no first name yet.
  const byShirt = /^\d{1,3}$/.test(term);
  const shown = !term ? free : free.filter((p) => p.name.toLowerCase().includes(term)
    || (byShirt && p.shirt_number && Number(p.shirt_number) === Number(term)));

  const chips = shown.slice(0, 40).map((p) => `
    <button type="button" class="rp-squad-chip" data-squad-add="${esc(p.player_id)}"
            data-squad-name="${esc(p.name)}" data-sheet-key="${esc(key)}">
      ${p.shirt_number ? `<b>${esc(p.shirt_number)}</b>` : ""}${esc(p.name)}
    </button>`).join("");

  // Offered only once the filter is a plausible name and matches nobody, so a
  // reporter part-way through typing a name that IS in the list is never
  // invited to create a second copy of that person.
  const canCreate = term.length >= 2 && !byShirt
    && !shown.some((p) => p.name.toLowerCase() === term);
  const create = canCreate ? `
    <button type="button" class="rp-squad-chip is-new"
            data-squad-create="${esc(sheet.filter.trim())}"
            data-sheet-key="${esc(key)}">
      ＋ Add “${esc(sheet.filter.trim())}”
    </button>` : "";

  if (!chips && !create) {
    return `<p class="rp-hint">${squad.length
      ? "Everyone already on the sheet."
      : "No squad on file yet — type the names below, or paste the sheet."}</p>`;
  }
  return `<div class="rp-squad-chips">${chips}${create}</div>`;
}

// ── A pasted sheet, checked before it joins ─────────────────────────────────
// The paste box used to put every line straight onto the sheet, linked only
// when it was letter-for-letter a squad name — so "MKUNGULA" off a graphic
// arrived as a name, and so did every "J. Banda", and each was a tap on "Link
// to a player" afterwards. Now a paste becomes a short list first: who each
// printed name is (lineup_paste.js says, from the squad and the shirt beside
// it), who is new, who needs a choice. Nothing joins the sheet until "Add",
// and nothing saves until the sheet's own Save — the paste is still only a
// faster way of typing.

/** A squad entry, or a search hit, as something a review row can pick. */
const reviewOption = (p, extra = {}) => ({
  player_id: p.player_id, name: p.name, shirt_number: p.shirt_number || "",
  position: p.position || "", teams: "", ...extra,
});

/** One pasted block, matched against this side's squad. Rows already on the
 *  sheet are left out (and remembered, so a substitution naming one of them
 *  still points at the right row). */
function sheetReview(side, block, { ask = false, motm = "", sides = [] } = {}) {
  const sheet = side.sheet;
  const onIt = new Map();
  const fresh = block.rows.filter((r) => {
    const hit = mr.findPerson(r.player_name, sheet.rows, (o) => o.player_name);
    if (hit) onIt.set(r.player_name, hit.player_name);
    return !hit;
  });
  const free = (side.squad || []).filter((p) => !onSheet(sheet, p));
  const found = lp.matchRowsToSquad(fresh, free);
  return {
    block, ask, motm, onIt, sides, adding: false,
    rows: fresh.map((row, j) => {
      const m = found[j];
      const options = m.kind === "squad" ? [reviewOption(m.player)]
        : m.options.map((p) => reviewOption(p));
      return {
        row, options, name: row.player_name, force: false, open: false,
        pick: m.kind === "squad" ? m.player.player_id : "",
        // Nobody in the squad: the database is asked next (checkReview).
        checking: m.kind === "none", note: "", renamed: false,
      };
    }),
  };
}

/** Ask the database about every name the squad could not place, and redraw
 *  once. squad.js' rule exactly (resolveSquadName): someone who has played
 *  for THIS team links; a similar name elsewhere is offered with their club;
 *  nobody at all is a new player. A failed search costs the check, never the
 *  row — it stays, as a name, for the reporter to decide. */
async function checkReview(sheet, review, key, redraw) {
  const rows = review.rows.filter((r) => r.checking);
  if (!rows.length) return;
  await inBatches(rows, 4, async (r) => {
    let candidates;
    try {
      candidates = await searchPlayers(r.row.player_name);
    } catch (err) {
      console.warn("[everyleague] review search failed:", err);
      r.checking = false;
      r.note = "Could not check the database just now, so this adds as a name "
        + "only — tap New player if you are sure they are not in it.";
      return;
    }
    const res = sq.resolveSquadName(r.row.player_name,
      { teamId: key, registered: [], played: [], candidates });
    const hint = (id) => {
      const c = candidates.find((x) => x.player_id === id);
      return c ? playerHint(c) : "";
    };
    if (res.kind === "linked") {
      r.options = [reviewOption(res, { teams: hint(res.player_id) })];
      r.pick = res.player_id;
    } else if (res.kind === "choose") {
      r.options = res.options.slice(0, 6).map((o) => reviewOption(o, { teams: o.teams }));
      r.force = res.force;
    } else {
      r.pick = "new";
    }
    r.checking = false;
  });
  if (sheet.review === review) redraw();
}

function reviewRowHtml(r, j, key) {
  const row = r.row;
  const where = row.role === "starting" ? "XI"
    : row.role === "sub_on"
      ? `on ${row.minute_on || "?"}'${row.replaced_player ? ` for ${row.replaced_player}` : ""}`
      : "bench";
  const chosen = r.options.find((o) => o.player_id === r.pick);
  const tone = r.checking ? "" : chosen ? " is-good" : r.pick === "new" ? " is-new"
    : r.options.length ? " is-warn" : "";
  const chip = (value, label, extra = "") => `
    <button type="button" class="rp-squad-chip${r.pick === value ? " is-on" : ""}${extra}"
            data-review-pick="${esc(value)}" data-review-i="${j}" data-sheet-key="${esc(key)}"
            aria-pressed="${r.pick === value}">${label}</button>`;

  let body;
  if (r.checking) {
    body = '<p class="rp-review-who"><em>Checking…</em></p>';
  } else if (chosen && !r.open) {
    const fuller = !r.renamed && lp.fullerName(row.player_name, chosen.name);
    body = `
      <p class="rp-review-who"><em class="is-good">&rarr; ${esc(chosen.name)}${
        chosen.shirt_number ? ` · #${esc(chosen.shirt_number)}` : ""}${
        chosen.teams ? ` · ${esc(chosen.teams)}` : ""}</em>
        <button type="button" class="rp-chip" data-review-change="${j}"
                data-sheet-key="${esc(key)}">Change</button></p>
      ${fuller ? `
        <button type="button" class="rp-chip" data-review-rename="${j}"
                data-sheet-key="${esc(key)}">Rename them to “${esc(row.player_name)}”</button>` : ""}`;
  } else {
    const ask = r.options.length > 1 && r.options.every((o) => !o.teams)
      ? "More than one player in the squad fits. Which one?"
      : r.options.length
        ? "Someone of a similar name is already in the database. Is it one of them?"
        : "Nobody by this name in the squad or the database.";
    body = `
      <p class="rp-review-who"><em class="${r.options.length ? "is-warn" : ""}">${esc(r.note || ask)}</em></p>
      <div class="rp-squad-chips is-samename">
        ${r.options.map((o) => chip(o.player_id, `${esc(o.name)}${
          o.shirt_number || o.teams ? `<em>${esc([o.shirt_number ? `#${o.shirt_number}` : "",
                                               o.teams].filter(Boolean).join(" · "))}</em>` : ""}`)).join("")}
        ${chip("new", "＋ New player <em>joins the squad when the sheet saves</em>", " is-new")}
        ${chip("", "Name only <em>link them later</em>")}
      </div>
      ${chosen ? "" : `
        <input class="rp-input" data-review-name="${j}" data-sheet-key="${esc(key)}"
               value="${esc(r.name)}" autocomplete="off" autocapitalize="words"
               aria-label="Name for ${esc(row.player_name)}">
        ${r.pick === "new" ? `<p class="rp-hint">A first name, if you know it, saves a
          rename later.</p>` : ""}`}`;
  }
  return `
    <li class="rp-stage-row rp-review-row${tone}">
      <div class="rp-review-printed">
        <span>${row.shirt_number ? `<b>${esc(row.shirt_number)}</b> ` : ""}${esc(row.player_name)}${
          row.captain ? " (C)" : ""}</span>
        <em>${esc(where)}</em>
      </div>
      ${body}
    </li>`;
}

function reviewHtml(sheet, key) {
  const review = sheet.review;
  const sides = review.sides || [];
  const counts = { linked: 0, made: 0, plain: 0 };
  review.rows.forEach((r) => {
    if (r.options.some((o) => o.player_id === r.pick)) counts.linked += 1;
    else if (r.pick === "new") counts.made += 1;
    else counts.plain += 1;
  });
  const checking = review.rows.some((r) => r.checking);
  const total = review.rows.length;
  const summary = [
    counts.linked ? `${counts.linked} linked` : "",
    counts.made ? `${counts.made} new` : "",
    counts.plain ? `${counts.plain} as ${counts.plain === 1 ? "a name" : "names"} only` : "",
  ].filter(Boolean).join(" · ");
  const skipped = review.onIt.size;
  return `
    <div class="rp-review" data-review>
      <h3 class="rp-sheet-group">Check the names <span>${total}</span></h3>
      ${review.ask ? `
        <p class="rp-hint is-warn">Which team is this${review.block.heading
          ? ` — “${esc(review.block.heading)}”` : ""}? The names below are
          matched against this team until you say otherwise.</p>
        <div class="rp-btn-row">${sides.map((s) => `
          <button type="button" class="rp-btn is-ghost" data-review-side="${esc(s.key)}"
                  data-sheet-key="${esc(key)}">${esc(s.teamName)}</button>`).join("")}</div>` : ""}
      ${skipped ? `<p class="rp-hint">${skipped} already on the sheet, so left out.</p>` : ""}
      <ul class="rp-stage-list">${review.rows.map((r, j) => reviewRowHtml(r, j, key)).join("")}</ul>
      ${summary ? `<p class="rp-hint">${esc(summary)}.</p>` : ""}
      <div class="rp-btn-row">
        <button class="rp-btn" type="button" data-review-add data-sheet-key="${esc(key)}"${
          checking || review.adding || !total ? " disabled" : ""}>${
          review.adding ? "Adding…" : checking ? "Checking names…"
            : `Add ${total} to the sheet`}</button>
        <button class="rp-btn is-quiet rp-stage-clear" type="button" data-review-cancel
                data-sheet-key="${esc(key)}">Cancel</button>
      </div>
      <p class="rp-hint">Nothing is saved yet — the sheet's own Save button does
        that, and saving it adds everyone linked to this team's squad.</p>
    </div>`;
}

function sheetRowHtml(sheet, row, i, key) {
  const state = cardStateOf(row);
  const card = CARD_STATES.find((c) => c.key === state);
  const others = sheet.rows.filter((_o, j) => j !== i);
  // What a substitution on some other row has already decided about this one.
  const derivedOff = offMinuteFor(sheet.rows, row);
  // AN UNLINKED ROW HAS TO BE FIXABLE WITHOUT DELETING IT. A pasted sheet
  // arrives with every name that matched nobody carrying no player_id, and
  // until this button existed the only way to give one an id was to remove the
  // row and add the person again — losing their shirt, position, card and
  // whatever substitution named them. One row at a time, opened by tapping,
  // because the whole point is that most rows do not need it.
  const linking = sheet.linking === i;
  return `
    <li class="rp-sheet-row" data-sheet-row="${i}">
      <div class="rp-sheet-head">
        ${/* The shirt is its own element so the box below can write into it
              without redrawing the row — see wireSheet's change handler, and
              the tap that redrawing used to eat. */ ""}
        <span class="rp-sheet-name"><b data-sheet-shirt>${
          row.shirt_number ? esc(row.shirt_number) + ". " : ""}</b>${esc(row.player_name)}
          ${row.role === "sub_on"
            ? '<em class="rp-sheet-on" title="Came on as a substitute">&#8593; on</em>' : ""}
          ${row.player_id ? "" : '<em class="rp-sheet-warn" title="Not linked to a player — they will show as plain text">name only</em>'}
        </span>
        <button class="rp-x" type="button" data-sheet-del="${i}" data-sheet-key="${esc(key)}"
                aria-label="Remove ${esc(row.player_name)}">&times;</button>
      </div>
      <div class="rp-sheet-controls">
        <label class="rp-sheet-field">
          <span class="rp-sheet-field-label">Role</span>
          <select class="rp-input" data-sheet-field="role" data-sheet-i="${i}" data-sheet-key="${esc(key)}">
            ${SHEET_ROLES.map(([v, l]) => `<option value="${v}"${
              row.role === v ? " selected" : ""}>${l}</option>`).join("")}
          </select>
        </label>
        <label class="rp-sheet-field">
          <span class="rp-sheet-field-label">Position</span>
          <select class="rp-input" data-sheet-field="position" data-sheet-i="${i}" data-sheet-key="${esc(key)}">
            ${SHEET_POSITIONS.map((p) => `<option value="${p}"${
              row.position === p ? " selected" : ""}>${p || "—"}</option>`).join("")}
          </select>
        </label>
        <label class="rp-sheet-field">
          <span class="rp-sheet-field-label">Shirt number</span>
          <input class="rp-input" data-sheet-field="shirt_number"
                 data-sheet-i="${i}" data-sheet-key="${esc(key)}" inputmode="numeric"
                 value="${esc(row.shirt_number || "")}">
        </label>
        ${row.role === "sub_on" ? `
          <label class="rp-sheet-field">
            <span class="rp-sheet-field-label">On (min)</span>
            <input class="rp-input" data-sheet-field="minute_on" data-sheet-i="${i}"
                   data-sheet-key="${esc(key)}" value="${esc(row.minute_on || "")}"
                   inputmode="numeric">
          </label>
          <label class="rp-sheet-field rp-sheet-field-wide">
            <span class="rp-sheet-field-label">Replaced</span>
            <select class="rp-input" data-sheet-field="replaced_player"
                    data-sheet-i="${i}" data-sheet-key="${esc(key)}">
              <option value="">nobody named</option>
              ${others.map((o) => `
                <option value="${esc(o.player_name)}"${
                  row.replaced_player === o.player_name ? " selected" : ""}>
                ${esc(o.player_name)}</option>`).join("")}
            </select>
          </label>` : ""}
        ${/* OFF' FILLS ITSELF IN. Naming a starter on the substitute's row is
              already the sentence "he came off in the 60th"; asking for the
              minute again on his own row was asking the same question twice,
              and the answer sat in a placeholder so pale that reporters typed
              it in anyway. Filled and read-only when a substitution says it —
              the value is not stored (save_lineup derives the same minute, and
              a copy would go stale the moment the substitution was corrected),
              which is also why it carries no data-sheet-field.
              Editable when nothing says it, for the sending-off and the
              withdrawal nobody replaced — and editable again the moment a
              minute IS typed, so an explicit one can always be taken back
              out. `data-off-derived` is what the repaint below compares. */ ""}
        ${row.role !== "starting" ? "" : derivedOff && !row.minute_off ? `
          <label class="rp-sheet-field">
            <span class="rp-sheet-field-label">Off (min)</span>
            <input class="rp-input is-derived" data-sheet-off
                   data-off-derived="${esc(derivedOff)}" readonly tabindex="-1"
                   value="${esc(derivedOff)}"
                   title="From the substitution below — change it there">
          </label>` : `
          <label class="rp-sheet-field">
            <span class="rp-sheet-field-label">Off (min)</span>
            <input class="rp-input" data-sheet-field="minute_off" data-sheet-i="${i}"
                   data-sheet-key="${esc(key)}" data-sheet-off
                   data-off-derived="${esc(derivedOff)}"
                   value="${esc(row.minute_off || "")}"
                   title="Only needed when no substitution says it — a sending-off, or coming off unreplaced"
                   inputmode="numeric">
          </label>`}
      </div>
      <div class="rp-sheet-flags">
        <button type="button" class="rp-chip${row.captain ? " is-on" : ""}"
                data-sheet-captain="${i}" data-sheet-key="${esc(key)}"
                aria-pressed="${row.captain}">Captain</button>
        ${row.role === "unused_sub" ? "" : `
          <button type="button" class="rp-chip rp-motm-chip${row.motm ? " is-on" : ""}"
                  data-sheet-motm="${i}" data-sheet-key="${esc(key)}"
                  aria-pressed="${Boolean(row.motm)}"
                  aria-label="Man of the match"
                  title="Man of the match — one player in the whole match">
            <span aria-hidden="true">&#9733;</span>
            ${/* SHORT UNTIL IT MEANS SOMETHING. Spelled out on every row, three
                  chips no longer fit a 390px line and the flags wrapped onto a
                  second one — on all twenty rows, to label a thing that is true
                  of one of them. Abbreviated it fits; set, it spells itself
                  out on the one row that is it. */ ""}
            ${row.motm ? "Man of the match" : "MOTM"}</button>`}
        <button type="button" class="rp-chip rp-card-chip is-card-${state || "none"}"
                data-sheet-card="${i}" data-sheet-key="${esc(key)}"
                title="Tap to change: none, yellow, second yellow, red">
          ${esc(card.short)} <em>${esc(card.label)}</em>
        </button>
        ${row.player_id ? "" : `
          <button type="button" class="rp-chip${linking ? " is-on" : ""}"
                  data-sheet-link="${i}" data-sheet-key="${esc(key)}">
            ${linking ? "Cancel" : "Link to a player"}</button>`}
      </div>
      ${linking ? `
        <div class="rp-pick" data-sheet-picker="${i}">
          <input class="rp-input" data-sheet-link-input data-sheet-i="${i}"
                 data-sheet-key="${esc(key)}" autocomplete="off"
                 autocapitalize="words"
                 value="${esc(row.player_name)}"
                 placeholder="Who is this?">
          <ul class="rp-suggest" data-sheet-link-list hidden></ul>
        </div>
        <p class="rp-hint">Linking keeps the sheet exactly as it is and adds the
          id behind it — the name on everyleague.co then comes from the player,
          so correcting it later corrects every match they are in.</p>` : ""}
    </li>`;
}

/** Which of the two lists below a row is drawn in. */
const sheetGroupOf = (row) => (row.role || "starting") === "starting"
  ? "starting" : "bench";

/** The rows, in two lists: the XI, and the bench.
 *
 *  TWO GROUPS, NOT THREE. Sub-on used to be its own heading between the other
 *  two, so marking a substitute as having come on threw them out of the bench
 *  and up the screen — the reporter's eye went with them, and the next name
 *  they wanted was no longer where they had left it. Filling in a sheet is
 *  reading one list top to bottom, and a list that reorders itself under you
 *  while you read it is the most disorienting thing a form can do. A
 *  substitute now stays exactly where they were put and grows two boxes; the
 *  ↑ beside the name is what says they came on.
 *
 *  The heading counts both kinds together for the same reason — a number that
 *  moved on every role change would have to be repainted on every role change.
 *
 *  The index passed down is the row's index in `sheet.rows`, never its place
 *  in the group — every control on a row addresses state by that index, so
 *  grouping is allowed to change what is drawn where and nothing else. An
 *  empty group is not drawn: a heading with nothing under it reads like
 *  something is missing rather than like nothing is there yet. */
function sheetGroupsHtml(sheet, key) {
  const numbered = sheet.rows.map((row, i) => [row, i]);
  return [["starting", "Starting XI"], ["bench", "Substitutes"]].map(([group, heading]) => {
    const mine = numbered.filter(([r]) => sheetGroupOf(r) === group);
    if (!mine.length) return "";
    const starting = group === "starting";
    const over = starting && mine.length > STARTING_XI;
    return `
      <h3 class="rp-sheet-group${over ? " is-warn" : ""}">${heading}
        <span>${mine.length}${starting ? ` of ${STARTING_XI}` : ""}</span></h3>
      <ul class="rp-sheet">${
        mine.map(([r, i]) => sheetRowHtml(sheet, r, i, key)).join("")}</ul>`;
  }).join("");
}

/** One side's whole team sheet, ready to drop into a section body.
 *
 *  WHICH END OF THE SHEET AM I FILLING IN? The rule — the XI fills first, then
 *  the bench — was written in a sentence above the squad and nowhere else, so
 *  the moment the eleventh name went on, taps silently started meaning
 *  something different and the only way to notice was to read every row's Role
 *  box. It is a switch now: it says where the next tap lands, it moves by
 *  itself when the XI fills, and it can be moved by hand for the sheet that
 *  arrives subs-first. The list below it is grouped under the same three
 *  headings, so the sheet reads the way a team sheet is written. */
function sheetHtml({ key, teamName, sheet, squad }) {
  const starters = sheet.rows.filter((r) => r.role === "starting").length;
  const subs = sheet.rows.filter((r) => r.role !== "starting").length;
  const unlinked = sheet.rows.filter((r) => !r.player_id).length;
  // Lines from a pre-match report that carry a FAM number nobody holds yet:
  // saving creates them as players (registerFamNumbers), so the screen says
  // so before the tap, and lets the reporter save names alone instead.
  const famNew = sheet.rows.filter((r) => r.reg_no && !r.player_id && !r.fam_done).length;
  const adding = sheet.adding === "unused_sub" ? "unused_sub" : "starting";

  const segment = (role, label, count) => `
    <button type="button" class="rp-seg-btn${adding === role ? " is-on" : ""}"
            data-sheet-adding="${role}" data-sheet-key="${esc(key)}"
            aria-pressed="${adding === role}">
      ${label} <em>${count}</em>
    </button>`;

  return `
    <div class="rp-sheet-block" data-sheet-block="${esc(key)}">
      <p class="rp-sheet-adding-label" id="adding-${esc(key)}">Tapping a name adds them to</p>
      <div class="rp-seg" role="group" aria-labelledby="adding-${esc(key)}">
        ${segment("starting", "Starting XI", `${starters} of ${STARTING_XI}`)}
        ${segment("unused_sub", "Substitutes", subs)}
      </div>
      <p class="rp-hint">${adding === "starting"
        ? `Names go into the starting XI. It switches to substitutes by itself
           once there are ${STARTING_XI} — or tap to switch now.`
        : "Names go on the bench. Set who came on, and when, on their row below."}</p>
      ${sheet.review ? reviewHtml(sheet, key) : ""}
      <input class="rp-input" data-sheet-filter data-sheet-key="${esc(key)}"
             placeholder="Find or add a player, or type a shirt number" autocomplete="off"
             autocapitalize="words" value="${esc(sheet.filter)}">
      <div data-squad-list>${squadListHtml(sheet, squad, key)}</div>

      <details class="rp-sec rp-paste" data-sec="paste-${esc(key)}">
        <summary>Paste a sheet instead</summary>
        <div class="rp-sec-body">
          <textarea class="rp-input rp-textarea" data-sheet-paste
                    data-sheet-key="${esc(key)}" rows="7"
                    placeholder="31. MKUNGULA&#10;14. LAMECK (C)&#10;SUBS&#10;01. SANDE 12. LUNGU 42. CHIZINGA"></textarea>
          <p class="rp-hint">Paste it the way the club posted it: a graphic's
            numbers and surnames, “Bullets XI: Mwale; Mologeni, Mpokera (C), …”,
            or a whole match report with both teams in it — each team's names
            go to that team's sheet, and the statistics underneath are
            ignored. Everything except the name is optional:</p>
          <ul class="rp-legend">
            <li><code>10</code> leading number — shirt</li>
            <li><code>GK DF MF FW</code> — position</li>
            <li><code>(C)</code> — captain</li>
            <li><code>[Y]</code> <code>[YR]</code> <code>[R]</code> — yellow, second
              yellow, red</li>
            <li><code>Subs:</code> — a heading; everyone under it is a substitute
              until the next heading</li>
            <li><code>62'</code> and <code>for Sabina Thom</code> — came on, and for
              whom</li>
            <li><code>Gumbo (8 Paul Master 46’)</code> — Master came on for Gumbo</li>
          </ul>
          <p class="rp-hint">Each name is matched against this team's squad —
            “MWALE” finds McLean Mwale, and the shirt number decides between two
            Mwales. You check the list before anything goes on the sheet.</p>
          <button class="rp-btn is-ghost" type="button" data-sheet-paste-add
                  data-sheet-key="${esc(key)}">Read these names</button>
        </div>
      </details>

      ${sheet.rows.length ? `
        ${starters > STARTING_XI ? `<p class="rp-hint is-warn" style="margin-top:14px">
          ${starters} in the starting XI — that is too many.</p>` : ""}
        ${unlinked ? `<p class="rp-hint" style="margin-top:14px">${unlinked} not
          linked to a player — tap “Link to a player” on their row.</p>` : ""}
        ${famNew ? `<label class="rp-inline" style="margin-top:8px">
          <input type="checkbox" data-sheet-fam ${sheet.famSkip ? "" : "checked"}>
          <span>On save, add the ${famNew} with a FAM number as new players
            (link any you know first)</span></label>` : ""}
        ${sheetGroupsHtml(sheet, key)}
        <button class="rp-btn" type="button" data-sheet-save data-sheet-key="${esc(key)}">
          Save ${esc(teamName)}’s sheet</button>`
        : '<p class="rp-hint" style="margin-top:14px">Nobody on the sheet yet.</p>'}
    </div>`;
}

/** Wire every sheet on the screen. `sheets` is [{key, teamName, sheet, squad,
 *  save, saved}].
 *
 *  Listeners go on each sheet's own block, NOT on the detail host. The host
 *  survives every redraw while its innerHTML is replaced, so a listener added
 *  there would be added again on the next draw and again on the one after —
 *  and unlike the network handlers around it these mutate local state, so a
 *  duplicate would splice two rows out for one tap. A block is rebuilt with
 *  the HTML, which takes its listeners with it. */
function wireSheets(host, sheets, redraw) {
  sheets.forEach((ctx) => {
    const root = host.querySelector(`[data-sheet-block="${CSS.escape(ctx.key)}"]`);
    // The other side's sheet, so man of the match can be taken off it here
    // rather than only on the server. The award is one per MATCH and the two
    // sheets are two screens; without this a reporter starring an away player
    // would see the home star still lit until the page was reloaded.
    if (root) wireSheet(root, { ...ctx, siblings: sheets.filter((o) => o !== ctx) },
                        redraw);
  });
}

function wireSheet(root, ctx, redraw) {
  const { sheet, squad } = ctx;

  // The filter repaints only the chip list, never the whole block: redrawing
  // the block would take the focus out of the box being typed into, which on a
  // phone also closes the keyboard.
  root.addEventListener("input", (e) => {
    const box = e.target.closest("[data-sheet-filter]");
    if (box) {
      sheet.filter = box.value;
      // Typing again withdraws the question: it was asked about a name that
      // is no longer the one in the box.
      sheet.samename = null;
      const list = root.querySelector("[data-squad-list]");
      if (list) list.innerHTML = squadListHtml(sheet, squad, ctx.key);
      return;
    }
    const link = e.target.closest("[data-sheet-link-input]");
    if (link) { paintLinkSuggestions(link); return; }
    // A name typed on a review row writes to state and never redraws — the
    // redraw-on-blur lesson, again.
    const named = e.target.closest("[data-review-name]");
    const r = named && sheet.review?.rows[Number(named.dataset.reviewName)];
    if (r) r.name = named.value;
  });

  // Searching from a "link to a player" box. Only the list repaints, never the
  // block — a redraw here would take the focus out of the box being typed into
  // and shut the keyboard, the same reason the squad filter repaints in place.
  let linkTimer = null;
  let linkLatest = 0;
  function paintLinkSuggestions(input) {
    clearTimeout(linkTimer);
    const list = input.parentElement.querySelector("[data-sheet-link-list]");
    if (!list) return;
    const term = input.value.trim();
    if (term.length < 2) { list.hidden = true; list.innerHTML = ""; return; }
    linkTimer = setTimeout(async () => {
      const mine = ++linkLatest;
      let players;
      try {
        players = await searchPlayers(term);
      } catch (err) {
        if (mine !== linkLatest) return;
        // Rule 3: a failed lookup costs the link, never the row. The name is
        // already on the sheet and still saves.
        list.hidden = true;
        list.innerHTML = "";
        flash("Could not search players just now — the name still saves.", "warn");
        return;
      }
      if (mine !== linkLatest) return;
      // The same hint the scorer picker shows, for the same reason and from
      // the same call. This list used to show the alias and nothing else, so
      // linking a name on an U20 sheet to a senior player of that name looked
      // exactly like linking it to the right one.
      const rows = players.map((p) => {
        const hint = playerHint(p);
        // This side's own club, not the match's two: a team sheet is one
        // side, so "has played for THIS club" is the whole question. On a
        // national-team sheet ctx.key is a team_code and matches nothing,
        // which is right — a country is not one of a player's clubs.
        const here = (p.team_ids || []).includes(ctx.key);
        return `<li role="option"><button type="button"
          class="rp-suggest-btn" data-sheet-link-pick="${esc(p.player_id)}"
          data-link-name="${esc(playerLabel(p))}">
          <span>${esc(playerLabel(p))}</span>${hint
            ? `<em${here ? ' class="is-here"' : ""}>${esc(hint)}</em>` : ""}</button></li>`;
      });
      const exact = players.some(
        (p) => playerLabel(p).toLowerCase() === term.toLowerCase());
      if (!exact) {
        rows.push(`<li role="option"><button type="button"
          class="rp-suggest-btn is-new" data-sheet-link-create="${esc(term)}">
          <span>＋ Add “${esc(term)}” as a new player</span>
          <em>only if they are not in the list above</em></button></li>`);
      } else {
        rows.push(`<li role="option"><button type="button"
          class="rp-suggest-btn is-new" data-sheet-link-create="${esc(term)}"
          data-force="1">
          <span>＋ Add a second “${esc(term)}”</span>
          <em>a different person — check the club above first</em></button></li>`);
      }
      list.innerHTML = rows.join("");
      list.hidden = false;
    }, 250);
  }

  /** Give an existing row an id, and the registry's spelling with it.
   *
   *  Anyone this row was named BY moves with it. A substitution stores
   *  `replaced_player` as a NAME — that is all the schema records — so
   *  renaming the starter and not the sub_on row that named them would leave a
   *  dangling name, which save_lineup and validate.py both reject. Same rule
   *  the renderer follows (lineups.with_canonical_names), same reason.
   */
  function link(row, playerId, name) {
    const was = row.player_name;
    row.player_id = playerId;
    row.player_name = name;
    if (was !== name) {
      sheet.rows.forEach((r) => {
        if (r.replaced_player === was) r.replaced_player = name;
      });
    }
    if (!squad.some((p) => p.player_id === playerId)) {
      squad.push({ player_id: playerId, name, shirt_number: "", position: "" });
    }
    sheet.linking = null;
    redraw();
  }

  /** Put someone on the sheet, wherever the switch above the squad is pointing
   *  — the XI first, then the bench, so nobody has to set a role for the
   *  ordinary case of eleven and then seven. The switch moves itself once the
   *  XI is full, which is the same rule as before; the difference is that it
   *  is now visible on the screen rather than only in the saved row. */
  function put(row) {
    const starters = sheet.rows.filter((r) => r.role === "starting").length;
    const toXI = sheet.adding !== "unused_sub" && starters < STARTING_XI;
    row.role = toXI ? "starting" : "unused_sub";
    if (!toXI || starters + 1 >= STARTING_XI) sheet.adding = "unused_sub";
    sheet.rows.push(row);
    sheet.filter = "";
    // `linking` is an index into rows, so anything that changes the list has
    // to close it rather than leave it pointing at whoever moved into that
    // slot. See sheetRowHtml.
    sheet.linking = null;
    sheet.samename = null;
    redraw();
  }

  /** A checked review onto the sheet. New players are created first, three
   *  at a time; one that cannot be goes on as a name, never off the sheet —
   *  the portal does not lose what was typed. Then the rows join in printed
   *  order, each carrying the id, the registry's spelling, and the squad's
   *  shirt and position where the paste gave none. */
  async function addReview(review) {
    review.adding = true;
    redraw();
    let failed = 0;
    await inBatches(review.rows.filter((r) => r.pick === "new"), 3, async (r) => {
      const name = (r.name || "").trim() || r.row.player_name;
      const { data, error } = await supabase.rpc("create_player",
        { p_full_name: name, p_force: Boolean(r.force) });
      const made = (data || [])[0];
      if (error || !made) {
        console.warn("[everyleague] create_player failed:", error);
        r.pick = "";
        failed += 1;
        return;
      }
      r.options.push(reviewOption({ player_id: made.player_id, name: playerLabel(made) }));
      r.pick = made.player_id;
    });
    if (sheet.review !== review) return;

    const ids = new Set(sheet.rows.map((x) => x.player_id).filter(Boolean));
    const names = new Set(sheet.rows.map((x) => x.player_name));
    const renamed = new Map(review.onIt);
    const out = [];
    review.rows.forEach((r) => {
      const row = { ...r.row };
      const chosen = r.options.find((o) => o.player_id === r.pick);
      // One player, one row: a pick that is already on the sheet stays a name.
      if (chosen && !ids.has(chosen.player_id)) {
        row.player_id = chosen.player_id;
        row.player_name = chosen.name;
        row.shirt_number = row.shirt_number || chosen.shirt_number;
        row.position = row.position || chosen.position;
        ids.add(chosen.player_id);
        if (!squad.some((p) => p.player_id === chosen.player_id)) {
          squad.push({ player_id: chosen.player_id, name: chosen.name,
                       shirt_number: "", position: "" });
        }
      } else {
        row.player_id = "";
        row.player_name = (r.name || "").trim() || row.player_name;
      }
      if (names.has(row.player_name)) return;      // save_lineup refuses a repeat
      names.add(row.player_name);
      renamed.set(r.row.player_name, row.player_name);
      setCardState(row, cardStateOf(row));
      out.push(row);
    });
    // A substitution names who it replaced by NAME, so it follows the rename
    // to the registry's spelling — and is dropped rather than left pointing at
    // nobody, which save_lineup would refuse.
    out.forEach((row) => {
      if (!row.replaced_player) return;
      const to = renamed.get(row.replaced_player) || row.replaced_player;
      row.replaced_player = names.has(to) ? to : "";
    });
    // The armband is one per side: a sheet that already has a captain keeps him.
    if (sheet.rows.some((x) => x.captain)) out.forEach((row) => { row.captain = false; });
    // Man of the match, when the paste named one and nobody holds it yet.
    const everyone = [sheet, ...(ctx.siblings || []).map((x) => x.sheet)]
      .flatMap((x) => x.rows);
    if (review.motm && !everyone.some((x) => x.motm)) {
      const star = mr.findPerson(review.motm,
        out.filter((x) => x.role !== "unused_sub"), (x) => x.player_name);
      if (star) star.motm = true;
    }

    sheet.rows.push(...out);
    if (sheet.rows.filter((x) => x.role === "starting").length >= STARTING_XI) {
      sheet.adding = "unused_sub";
    }
    sheet.review = null;
    sheet.linking = null;
    if (failed) {
      flash(`${failed} new player${failed === 1 ? "" : "s"} could not be created, so `
        + `${failed === 1 ? "is" : "are"} on the sheet as a name — link them later.`,
            "warn", 8000);
    } else {
      flash(`${out.length} on the sheet. Check it, then save.`, "ok");
    }
    redraw();
  }

  root.addEventListener("click", async (e) => {
    const seg = e.target.closest("[data-sheet-adding]");
    if (seg) {
      sheet.adding = seg.dataset.sheetAdding;
      redraw();
      return;
    }

    const add = e.target.closest("[data-squad-add]");
    if (add) {
      const id = add.dataset.squadAdd;
      const known = squad.find((p) => (id && p.player_id === id)
        || p.name === add.dataset.squadName);
      put(blankSheetRow({
        player_id: id, name: add.dataset.squadName,
        shirt_number: known?.shirt_number || "", position: known?.position || "",
      }));
      return;
    }

    /** The end of every path below: this id is who that name is. A blank id
     *  is legal and means the name goes on the sheet unlinked. */
    function addToSheet(playerId, name) {
      if (playerId && !squad.some((p) => p.player_id === playerId)) {
        squad.push({ player_id: playerId, name, shirt_number: "", position: "" });
      }
      put(blankSheetRow({ player_id: playerId, name }));
    }

    /** create_player, and Rule 3 around it: a lookup that fails must not cost
     *  the entry. The name goes on the sheet unlinked and can be linked later,
     *  which is strictly better than losing it. */
    async function createAndAdd(button, name, force) {
      button.disabled = true;
      button.textContent = "Adding…";
      const { data, error } = await supabase.rpc("create_player",
        { p_full_name: name, p_force: force });
      const made = (data || [])[0];
      if (error || !made) {
        console.warn("[everyleague] create_player failed:", error);
        flash("Could not add that player — the name goes on the sheet unlinked.",
              "warn");
      }
      addToSheet(made ? made.player_id : "", made ? playerLabel(made) : name);
    }

    const create = e.target.closest("[data-squad-create]");
    if (create) {
      if (create.disabled) return;
      const name = create.dataset.squadCreate;
      // ASK BEFORE CREATING, WHEN THERE IS SOMETHING TO ASK ABOUT.
      //
      // This used to call create_player straight away, and because that is
      // idempotent on the name, tapping "＋ Add “Steve Phiri”" on an U20 sheet
      // silently linked the row to a senior Steve Phiri at another club. The
      // chip list is only this club's squad, so its silence never meant the
      // name was free — it only meant nobody here had it.
      //
      // One search, once, on a tap the reporter makes at most a handful of
      // times a sheet. If it fails we fall through and create as before:
      // losing the entry to a failed lookup would be the worse trade.
      let clash = [];
      try {
        create.disabled = true;
        create.textContent = "Checking…";
        clash = (await searchPlayers(name)).filter(
          (p) => playerLabel(p).toLowerCase() === name.toLowerCase());
      } catch (err) {
        console.warn("[everyleague] same-name check failed:", err);
      }
      if (clash.length) {
        sheet.samename = { name, players: clash };
        redraw();
        return;
      }
      await createAndAdd(create, name, false);
      return;
    }

    // "Yes, that is him" — an existing player, chosen with his club in view.
    const same = e.target.closest("[data-samename-pick]");
    if (same) {
      sheet.samename = null;
      addToSheet(same.dataset.samenamePick, same.dataset.samenameName);
      return;
    }

    // "No, a different one" — reachable only from a list of the people who
    // already hold that name, with their clubs on it. Same claim as the two
    // pickers' "Add a second …", made in the one place that had to ask before
    // it could offer it.
    const sameNew = e.target.closest("[data-samename-new]");
    if (sameNew) {
      if (sameNew.disabled) return;
      sheet.samename = null;
      await createAndAdd(sameNew, sameNew.dataset.samenameNew, true);
      return;
    }

    const openLink = e.target.closest("[data-sheet-link]");
    if (openLink) {
      const i = Number(openLink.dataset.sheetLink);
      sheet.linking = sheet.linking === i ? null : i;
      redraw();
      return;
    }

    const pick = e.target.closest("[data-sheet-link-pick]");
    if (pick) {
      const row = sheet.rows[sheet.linking];
      if (row) link(row, pick.dataset.sheetLinkPick, pick.dataset.linkName);
      return;
    }

    const linkNew = e.target.closest("[data-sheet-link-create]");
    if (linkNew) {
      if (linkNew.disabled) return;
      const row = sheet.rows[sheet.linking];
      if (!row) return;
      const name = linkNew.dataset.sheetLinkCreate;
      linkNew.disabled = true;
      linkNew.querySelector("span").textContent = "Adding…";
      const { data, error } = await supabase.rpc("create_player",
        { p_full_name: name, p_force: linkNew.dataset.force === "1" });
      const made = (data || [])[0];
      if (error || !made) {
        linkNew.disabled = false;
        console.warn("[everyleague] create_player failed:", error);
        flash("Could not add that player — the name stays on the sheet unlinked.",
              "warn");
        return;
      }
      link(row, made.player_id, playerLabel(made));
      return;
    }

    const drop = e.target.closest("[data-sheet-del]");
    if (drop) {
      sheet.rows.splice(Number(drop.dataset.sheetDel), 1);
      sheet.linking = null;
      redraw();
      return;
    }

    const cap = e.target.closest("[data-sheet-captain]");
    if (cap) {
      const row = sheet.rows[Number(cap.dataset.sheetCaptain)];
      if (!row) return;
      // One armband per side: giving it to someone takes it off whoever had it.
      const on = !row.captain;
      sheet.rows.forEach((r) => { r.captain = false; });
      row.captain = on;
      redraw();
      return;
    }

    const star = e.target.closest("[data-sheet-motm]");
    if (star) {
      const row = sheet.rows[Number(star.dataset.sheetMotm)];
      if (!row) return;
      // One star in the whole MATCH, where the armband above it is one per
      // side — so this clears both sheets before lighting one name. The
      // server does the same thing on save (0028); doing it here as well is
      // what makes the screen agree with what will be stored.
      const on = !row.motm;
      sheet.rows.forEach((r) => { r.motm = false; });
      (ctx.siblings || []).forEach((o) => o.sheet.rows.forEach((r) => { r.motm = false; }));
      row.motm = on;
      redraw();
      return;
    }

    const card = e.target.closest("[data-sheet-card]");
    if (card) {
      const row = sheet.rows[Number(card.dataset.sheetCard)];
      if (!row) return;
      const next = (CARD_STATES.findIndex((c) => c.key === cardStateOf(row)) + 1)
        % CARD_STATES.length;
      setCardState(row, CARD_STATES[next].key);
      redraw();
      return;
    }

    const paste = e.target.closest("[data-sheet-paste-add]");
    if (paste) {
      const box = root.querySelector("[data-sheet-paste]");
      const text = box?.value || "";
      const blocks = lp.parseLineup(text);
      if (!blocks.length) { flash("There are no names in that box.", "warn"); return; }
      const sides = [ctx, ...(ctx.siblings || [])];
      const motm = lp.motmFrom(text);
      const sideList = sides.map((x) => ({ key: x.key, teamName: x.teamName }));
      // A national-team sheet is one side: everything pasted is ours.
      const used = sides.length === 1
        ? [{ heading: blocks[0].heading, rows: blocks.flatMap((b) => b.rows) }]
        : blocks.slice(0, 2);
      if (blocks.length > used.length && sides.length > 1) {
        flash("That paste has more than two teams in it; only the first two were read.",
              "warn", 8000);
      }
      const routed = sides.length === 1 ? [ctx.key]
        : lp.routeBlocks(used, sides.map((x) => ({ key: x.key, names: [x.teamName] })),
                         ctx.key, mr.sameTeam);
      // A block the headings cannot place is asked about, on whichever side
      // is still free — this one first, because it is the box it went into.
      const free = sides.filter((x) => !routed.includes(x.key));
      const placed = used.map((block, i) => {
        const side = routed[i] ? sides.find((x) => x.key === routed[i])
          : (free.shift() || ctx);
        return { side, block, ask: !routed[i] };
      });
      placed.forEach(({ side, block, ask }) => {
        side.sheet.review = sheetReview(side, block, { ask, motm, sides: sideList });
        checkReview(side.sheet, side.sheet.review, side.key, redraw);
        if (side !== ctx) {
          // Open the other team's section, so its half of the paste is seen.
          const sec = document.querySelector(`[data-sec="sheet-${CSS.escape(side.key)}"]`);
          if (sec) sec.open = true;
        }
      });
      const elsewhere = placed.filter((p) => p.side !== ctx).map((p) => p.side.teamName);
      if (elsewhere.length) {
        flash(`${grid.possessive(elsewhere[0])} names went to their own sheet below.`, "ok", 6000);
      }
      // The box is emptied only once every line is safely in a review.
      if (box) box.value = "";
      redraw();
      return;
    }

    const side = e.target.closest("[data-review-side]");
    if (side && sheet.review) {
      const review = sheet.review;
      const target = [ctx, ...(ctx.siblings || [])]
        .find((x) => x.key === side.dataset.reviewSide);
      if (!target) return;
      if (target === ctx) {
        review.ask = false;
      } else {
        // Matched again from the top, against the squad it now belongs to.
        sheet.review = null;
        target.sheet.review = sheetReview(target, review.block,
          { motm: review.motm, sides: review.sides });
        checkReview(target.sheet, target.sheet.review, target.key, redraw);
        const sec = document.querySelector(`[data-sec="sheet-${CSS.escape(target.key)}"]`);
        if (sec) sec.open = true;
      }
      redraw();
      return;
    }

    const pickIt = e.target.closest("[data-review-pick]");
    if (pickIt && sheet.review) {
      const r = sheet.review.rows[Number(pickIt.dataset.reviewI)];
      if (!r) return;
      r.pick = pickIt.dataset.reviewPick;
      r.open = false;
      redraw();
      return;
    }

    const change = e.target.closest("[data-review-change]");
    if (change && sheet.review) {
      const r = sheet.review.rows[Number(change.dataset.reviewChange)];
      if (r) { r.open = true; redraw(); }
      return;
    }

    const rename = e.target.closest("[data-review-rename]");
    if (rename && sheet.review) {
      if (rename.disabled) return;
      const r = sheet.review.rows[Number(rename.dataset.reviewRename)];
      const chosen = r?.options.find((o) => o.player_id === r.pick);
      if (!chosen) return;
      rename.disabled = true;
      rename.textContent = "Renaming…";
      const { data, error } = await supabase.rpc("rename_player", {
        p_player_id: chosen.player_id, p_full_name: r.row.player_name,
      });
      if (error) {
        rename.disabled = false;
        rename.textContent = `Rename them to “${r.row.player_name}”`;
        flash(humanError(error), "error", 8000);
        return;
      }
      const made = (data || [])[0];
      chosen.name = made ? playerLabel(made) : r.row.player_name;
      const known = squad.find((p) => p.player_id === chosen.player_id);
      if (known) known.name = chosen.name;
      r.renamed = true;
      // A name is on every page this player appears on.
      requestRebuild();
      redraw();
      return;
    }

    if (e.target.closest("[data-review-cancel]")) {
      sheet.review = null;
      redraw();
      return;
    }

    const addAll = e.target.closest("[data-review-add]");
    if (addAll && sheet.review) {
      if (addAll.disabled) return;
      await addReview(sheet.review);
      return;
    }

    const save = e.target.closest("[data-sheet-save]");
    if (save) {
      if (save.disabled) return;
      clearFlash();
      save.disabled = true;
      const label = save.textContent;
      save.textContent = "Saving…";
      const famNote = await registerFamNumbers(sheet);
      const error = await ctx.save(sheetPayload(sheet.rows));
      save.disabled = false;
      save.textContent = label;
      // Rule 1: the sheet stays in state on failure, so nothing typed is lost.
      if (error) { flash(humanError(error), "error"); return; }
      flash(famNote ? `Team sheet saved. ${famNote}` : "Team sheet saved.", "ok",
            famNote ? 10000 : 4000);
      requestRebuild();
      ctx.saved?.();
    }
  });

  /** Re-render one row where it stands, leaving every other row's DOM alone. */
  function drawRow(i) {
    const li = root.querySelector(`[data-sheet-row="${i}"]`);
    if (li && sheet.rows[i]) {
      li.outerHTML = sheetRowHtml(sheet, sheet.rows[i], i, ctx.key);
    }
  }

  /** Show the starters whose Off' a substitution has just answered — or
   *  un-answered, when the substitution that named them was changed or undone.
   *
   *  Only the rows whose derived minute actually CHANGED are redrawn, which is
   *  normally one and often none. That precision is the point: this runs on a
   *  text box losing focus, i.e. as a finger is already landing somewhere
   *  else, and every row it touches needlessly is a tap it could swallow. */
  function paintDerivedOff() {
    sheet.rows.forEach((row, i) => {
      if (row.role !== "starting") return;
      const box = root.querySelector(`[data-sheet-row="${i}"] [data-sheet-off]`);
      if (box && box.dataset.offDerived !== offMinuteFor(sheet.rows, row)) drawRow(i);
    });
  }

  // NOTHING HERE MAY REDRAW THE BLOCK ON A TEXT BOX. `change` fires when a box
  // loses focus, and on a phone that is the same gesture as the tap onto the
  // next box: redrawing threw that box away mid-tap, so the tap did nothing
  // and every field after the first cost two. Typing into a box now writes the
  // one thing on the screen that box controls — its own row's shirt in the
  // heading, or the Off' the substitution decides — and touches no other node.
  // A <select> is safe to redraw from, because its change lands when the
  // native picker closes and the next tap is a fresh one.
  root.addEventListener("change", (e) => {
    if (e.target.matches?.("[data-sheet-fam]")) {
      sheet.famSkip = !e.target.checked;
      return;
    }
    const field = e.target.dataset?.sheetField;
    if (!field) return;
    const i = Number(e.target.dataset.sheetI);
    const row = sheet.rows[i];
    if (!row) return;
    const wasGroup = sheetGroupOf(row);
    row[field] = e.target.value;

    if (field === "shirt_number") {
      const shirt = root.querySelector(`[data-sheet-row="${i}"] [data-sheet-shirt]`);
      if (shirt) shirt.textContent = row.shirt_number ? `${row.shirt_number}. ` : "";
      return;
    }

    if (field === "minute_off") {
      // Clearing an explicit minute hands the row back to the derivation, and
      // the box says so without being replaced — see the rule above.
      const derived = offMinuteFor(sheet.rows, row);
      if (derived && !row.minute_off) {
        e.target.value = derived;
        e.target.readOnly = true;
        e.target.classList.add("is-derived");
        delete e.target.dataset.sheetField;
      }
      return;
    }

    // A substitution names who it replaced and when, so both are answers to
    // some starter's Off' — including the starter it has just stopped naming.
    if (field === "minute_on" || field === "replaced_player") {
      paintDerivedOff();
      return;
    }

    if (field === "role") {
      // An unused substitute did not play, so cannot be man of the match — the
      // RPC refuses it. Cleared here rather than reported: a reporter moving
      // someone to the bench has already said what they mean, and a save that
      // fails on a flag they cannot see is the worst way to learn it.
      if (row.role === "unused_sub") row.motm = false;
      // Between the XI and the bench the row changes list and both counts
      // move, which is a redraw. Within the bench — the common one, a
      // substitute marked as having come on — it keeps its place and only
      // grows the two boxes that go with the new role.
      if (sheetGroupOf(row) !== wasGroup) { redraw(); return; }
      drawRow(i);
      paintDerivedOff();
    }
  });
}

// ── Officials, coaches and notes (0033) ──────────────────────────────────────
// The same three optional sections a league match has had since 0023–0025,
// reusing the identical registry and the identical pickers: wireOfficialPickers
// only ever reads data-official/data-kind off whatever is on screen, so it
// needs nothing NT-specific to work here too.

const NT_OFFICIAL_ROLES = [
  ["referee", "Referee", "referee"],
  ["assistant_referee_1", "Assistant referee 1", "referee"],
  ["assistant_referee_2", "Assistant referee 2", "referee"],
  ["fourth_official", "Fourth official", "referee"],
];
const NT_OFFICIAL_COACHES = ["coach", "opponent_coach"];
const NT_OFFICIAL_KEYS = NT_OFFICIAL_ROLES.map(([key]) => key).concat(NT_OFFICIAL_COACHES);
const NT_OFFICIAL_COLUMNS = NT_OFFICIAL_KEYS
  .concat(NT_OFFICIAL_KEYS.map((key) => `${key}_id`))
  .join(",");

function ntOfficialsForm(match, officials, teamName) {
  const box = (name, label, kind) => `
    <label class="rp-label" for="nt-off-${name}">${esc(label)}</label>
    <div class="rp-pick" data-official="${name}" data-kind="${kind}">
      <input class="rp-input" id="nt-off-${name}" name="${name}"
             value="${esc(officials[name] || "")}" placeholder="${esc(label)}"
             role="combobox" aria-expanded="false" aria-autocomplete="list"
             autocomplete="off" autocapitalize="words" maxlength="80">
      <input type="hidden" name="${name}_id"
             value="${esc(officials[`${name}_id`] || "")}">
      <ul class="rp-suggest" role="listbox" data-suggest hidden></ul>
    </div>`;
  return `
    <form data-nt-officials-form autocomplete="off">
      ${NT_OFFICIAL_ROLES.map(([key, label, kind]) => box(key, label, kind)).join("")}
      ${box("coach", `${teamName} head coach`, "coach")}
      ${box("opponent_coach", `${match.opponent || "Opponent"} head coach`, "coach")}
      <button class="rp-btn is-ghost" type="submit">Save officials</button>
      <p class="rp-hint" data-official-note>Every box is optional and an empty one
        shows nothing on everyleague.co — fill in whatever the graphic or the post
        actually says. Tap a name from the list and it becomes a link to that
        person's page. Clearing a box and saving removes that name.</p>
    </form>`;
}

/** ntDetailAction mirrors detailAction (see drawDetail) but redraws the
 *  national-team detail block, not the league one — the two screens keep
 *  separate cached state (state.detail vs state.ntDetail). */
async function ntDetailAction(button, busyLabel, fn, match, state) {
  if (button.disabled) return;                    // no double submits
  const original = button.textContent;
  button.disabled = true;
  button.textContent = busyLabel;
  try {
    const error = await fn();
    if (error) { flash(humanError(error), "error"); return; }
    flash("Saved.", "ok", 2500);
    state.ntDetail = null;
    await drawNTDetail(match, state);
  } catch (err) {
    flash(humanError(err), "error");
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

// ── Scorers and the team sheet ───────────────────────────────────────────────

async function drawNTDetail(match, state, { local = false } = {}) {
  const host = view.querySelector("[data-nt-detail]");
  if (!host) return;
  captureDetailState(state);
  const open = state.open || {};

  if (!local || !state.ntDetail) {
    const [goalsRes, lineRes, officialsRes] = await Promise.all([
      supabase.from("nt_goals")
        .select("goal_id,team_id,player_name,minute,goal_type")
        .eq("match_id", match.match_id).order("ord"),
      supabase.from("nt_lineups").select("*")
        .eq("match_id", match.match_id).order("ord"),
      // The officials AND the reporter's private notes, riding along for the
      // same reason the league match's detail query pairs them: one column on
      // the same row, one query that already reads it. See drawDetail.
      supabase.from("nt_matches").select(`${NT_OFFICIAL_COLUMNS},notes`)
        .eq("match_id", match.match_id).limit(1),
    ]);
    state.ntDetail = {
      goals: goalsRes.data || [],
      lineup: lineRes.data || [],
      officials: (officialsRes.data || [])[0] || {},
    };
  }
  const { goals, lineup, officials } = state.ntDetail;
  // The team sheet is edited as a whole, so it lives in state once loaded and
  // is only re-read from the database after a save.
  const sheetKey = match.team_code;
  const sheet = sheetState(state, sheetKey,
    lineup.filter((r) => r.team_id === match.team_code));
  const squad = await nationalSquad(match.team_code);

  const scored = match.team_score != null;
  const sideName = (id) => id === match.team_code ? state.teamName : match.opponent;

  const goalList = goals.map((g) => `
    <li><span>${esc(g.player_name)}
      <em>${esc(sideName(g.team_id))}${g.minute ? " · " + esc(g.minute) + "'" : ""}
        ${g.goal_type ? " · " + esc(g.goal_type) : ""}</em></span>
      <button class="rp-x" type="button" data-nt-del-goal="${esc(g.goal_id)}"
              aria-label="Remove ${esc(g.player_name)}">&times;</button></li>`).join("");

  const goalForm = scored ? `
    <form data-nt-goal-form autocomplete="off">
      <div class="rp-side-pick" role="radiogroup">
        <label><input type="radio" name="nt-goal-side" value="${esc(match.team_code)}" checked>
          <span>${esc(state.teamName)}</span></label>
        <label><input type="radio" name="nt-goal-side" value="OPPONENT">
          <span>${esc(match.opponent)}</span></label>
      </div>
      <input class="rp-input" name="player" placeholder="Scorer's name" required
             autocomplete="off" autocapitalize="words">
      <div class="rp-row">
        <input class="rp-input" name="minute" placeholder="Min" inputmode="numeric">
        <select class="rp-input" name="type">
          <option value="">Goal</option>
          <option value="penalty">Penalty</option>
          <option value="own goal">Own goal</option>
        </select>
      </div>
      <button class="rp-btn is-ghost" type="submit">Add scorer</button>
    </form>`
    : `<p class="rp-hint">Publish the score first — a scorer needs a goal to
         belong to.</p>`;

  // One wrapper, so the delegated listener below is rebuilt with the markup
  // rather than added again to a host that outlives it. See drawDetail.
  host.innerHTML = `
    <div data-detail-body>
    <h2 class="rp-field-head">Match detail <span class="rp-optional">optional</span></h2>
    ${state.report ? reportBannerHtml(state.report, teamName, sides, state) : ""}
    ${!state.report || state.report.failed
      ? section("report-in", "Fill in from a match report", 0,
                reportInHtml(state), open["report-in"]) : ""}

    ${section("ntgoals", "Goalscorers", goals.length,
      `<ul class="rp-list">${goalList}</ul>${goalForm}`, open.ntgoals)}

    ${section("ntsheet", "Team sheet", sheet.rows.length,
      sheetHtml({ key: sheetKey, teamName: state.teamName, sheet, squad }),
      open.ntsheet)}

    ${section("nt-officials", "Officials and coaches",
      NT_OFFICIAL_ROLES.filter(([key]) => officials[key]).length,
      ntOfficialsForm(match, officials, state.teamName), open["nt-officials"])}

    ${section("nt-notes", "Notes", officials.notes ? 1 : 0, `
      <form data-nt-notes-form>
        <textarea class="rp-input rp-textarea" name="notes" rows="4"
                  maxlength="4000" autocapitalize="sentences"
                  placeholder="Anything you are not sure about, or want to check later"
                  >${esc(officials.notes || "")}</textarea>
        <button class="rp-btn is-ghost" type="submit">Save notes</button>
        <p class="rp-hint">Only reporters see this — it is never shown on
          everyleague.co and it is not in the public data files. Clearing the
          box and saving deletes it.</p>
      </form>`, open["nt-notes"])}
    </div>`;

  wireNTDetail(match, state, { sheetKey, sheet, squad });
}

function wireNTDetail(match, state, { sheetKey, sheet, squad }) {
  const host = view.querySelector("[data-nt-detail]");
  if (!host) return;

  host.querySelector("[data-nt-goal-form]")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const f = e.target;
    const side = host.querySelector('input[name="nt-goal-side"]:checked').value;
    const button = f.querySelector('button[type="submit"]');
    if (button.disabled) return;
    button.disabled = true; button.textContent = "Adding…";
    (async () => {
      // The opponent has no code of its own — anything that is not our
      // team_code counts as theirs, so a stable label is enough.
      const teamId = side === "OPPONENT"
        ? (match.opponent || "OPPONENT").toUpperCase().replace(/\s+/g, "_")
        : match.team_code;
      const { error } = await supabase.rpc("submit_nt_goal", {
        p_match_id: match.match_id,
        p_team_id: teamId,
        p_player_name: f.player.value,
        p_minute: f.minute.value,
        p_goal_type: f.type.value,
      });
      button.disabled = false; button.textContent = "Add scorer";
      if (error) { flash(humanError(error), "error"); return; }
      flash("Saved.", "ok", 2500);
      requestRebuild();
      state.ntDetail = null;
      await drawNTDetail(match, state);
    })();
  });

  host.querySelector("[data-detail-body]")?.addEventListener("click", async (e) => {
    const del = e.target.closest("[data-nt-del-goal]");
    if (!del || del.disabled) return;
    del.disabled = true;
    const { error } = await supabase.rpc("delete_nt_goal",
      { p_goal_id: del.dataset.ntDelGoal });
    del.disabled = false;
    if (error) { flash(humanError(error), "error"); return; }
    requestRebuild();
    state.ntDetail = null;
    await drawNTDetail(match, state);
  });

  wireSheets(host, [{
    key: sheetKey, teamName: state.teamName, sheet, squad,
    save: async (rows) => (await supabase.rpc("save_nt_lineup", {
      p_match_id: match.match_id,
      p_team_id: match.team_code,
      p_rows: rows,
    })).error,
    saved: () => {
      // Re-read after a save: save_nt_lineup derives each starter's minute_off
      // from the substitutions, so what came back is not quite what went up.
      state.ntDetail = null;
      delete state.sheets[sheetKey];
      drawNTDetail(match, state);
    },
  }], () => drawNTDetail(match, state, { local: true }));

  wireOfficialPickers(host);

  host.querySelector("[data-nt-officials-form]")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const f = e.target;
    ntDetailAction(f.querySelector('button[type="submit"]'), "Saving…", async () => {
      const args = { p_match_id: match.match_id };
      NT_OFFICIAL_KEYS.forEach((key) => {
        args[`p_${key}`] = f[key].value.trim();
        args[`p_${key}_id`] = f[`${key}_id`].value.trim();
      });
      const { error } = await supabase.rpc("set_nt_match_officials", args);
      return error;
    }, match, state);
  });

  host.querySelector("[data-nt-notes-form]")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const f = e.target;
    ntDetailAction(f.querySelector('button[type="submit"]'), "Saving…", async () => {
      const { error } = await supabase.rpc("set_nt_match_notes", {
        p_match_id: match.match_id, p_notes: f.notes.value,
      });
      // NO requestRebuild: a note changes nothing on the public site.
      return error;
    }, match, state);
  });
}

/** The minute a substitution already says this starter came off, or "".
 *
 *  Shown as the placeholder on their Off' box so the reporter can see the
 *  derivation has happened and does not type it a second time. save_nt_lineup
 *  works the same value out server-side — this is the same answer said early,
 *  not a second source of it. */
function offMinuteFor(sheet, row) {
  if (row.role !== "starting") return "";
  const sub = sheet.find((o) => o.role === "sub_on"
    && o.replaced_player === row.player_name && o.minute_on);
  return sub ? `${sub.minute_on}'` : "";
}

// ── Competitions: groups, brackets and squads ────────────────────────────────

async function renderNTCompetitions() {
  h('<div class="rp-loading"><span class="rp-spinner"></span><p>Loading competitions…</p></div>');
  const [{ data: rows, error }, teams] = await Promise.all([
    supabase.from("nt_competitions").select("competition_name,group_name,team_code"),
    ntTeams().catch(() => []),
  ]);
  if (error) {
    h('<p class="rp-empty">Could not load competitions.</p>');
    flash(humanError(error), "error");
    return;
  }
  const names = [...new Set((rows || []).map((r) => r.competition_name))].sort();
  h(`<a class="rp-btn is-quiet" href="#/nt">&larr; National teams</a>
     <h1 class="rp-login-head">International competitions</h1>
     <p class="rp-login-sub">Group tables, brackets and squads.</p>
     ${teams.length ? '<a class="rp-btn is-ghost" href="#/nt/comp/new">＋ New competition</a>' : ""}
     ${names.length ? names.map((n) => `
       <article class="rp-card">
         <div class="rp-team">${esc(n)}</div>
         <a class="rp-btn is-ghost" href="#/nt/c/${encodeURIComponent(n)}">Open</a>
       </article>`).join("")
       : '<p class="rp-empty">No competitions yet.</p>'}`);
}

async function renderNTNewCompetition() {
  const teams = await ntTeams().catch(() => []);
  if (!teams.length) { location.hash = "#/nt"; return; }
  h(`<a class="rp-btn is-quiet" href="#/nt/comps">&larr; Competitions</a>
     <h1 class="rp-login-head">New competition</h1>
     <p class="rp-login-sub">A competition exists once one of our teams has a
       row in it — that group table is what gives it a page, and what a bracket
       hangs off.</p>
     <form class="rp-form" data-nt-newcomp>
       <label class="rp-label" for="nc-name">Name</label>
       <input class="rp-input" id="nc-name" name="name" required
              placeholder="2027 Women's Africa Cup of Nations" autocapitalize="words">
       <label class="rp-label" for="nc-team">Our team</label>
       <select class="rp-select" id="nc-team" name="team">
         ${teams.map((t) => `<option value="${esc(t.team_code)}">${esc(t.team_name)}</option>`).join("")}
       </select>
       <label class="rp-label" for="nc-group">Group</label>
       <input class="rp-input" id="nc-group" name="group" placeholder="Group A">
       <p class="rp-hint">Optional — leave blank for a competition with no
         group stage.</p>
       <label class="rp-label" for="nc-wiki">Wikipedia link</label>
       <input class="rp-input" id="nc-wiki" name="wiki" type="url"
              inputmode="url" autocapitalize="off" spellcheck="false">
       <p class="rp-hint">Optional.</p>
       <button class="rp-btn" type="submit" data-submit>Create competition</button>
     </form>`);

  const form = view.querySelector("[data-nt-newcomp]");
  const button = form.querySelector("[data-submit]");
  let busy = false;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy) return;
    clearFlash();
    busy = true; button.disabled = true; button.textContent = "Creating…";
    const { error } = await supabase.rpc("create_nt_competition", {
      p_competition_name: form.name.value,
      p_team_code: form.team.value,
      p_group_name: form.group.value,
      p_wikipedia_url: form.wiki.value,
    });
    busy = false; button.disabled = false; button.textContent = "Create competition";
    if (error) { flash(humanError(error), "error"); return; }
    invalidateReference();
    flash("Competition created.", "ok");
    location.hash = `#/nt/c/${encodeURIComponent(form.name.value.trim())}`;
  });
}

async function renderNTCompetition(name) {
  h('<div class="rp-loading"><span class="rp-spinner"></span><p>Loading…</p></div>');
  const [{ data: rows, error }, { data: ties }, { data: squads }, teams] =
    await Promise.all([
      supabase.from("nt_competitions").select("*").eq("competition_name", name),
      supabase.from("nt_knockout").select("*").eq("competition_name", name)
        .order("ord"),
      supabase.from("nt_squads").select("*").eq("competition", name).order("ord"),
      ntTeams().catch(() => []),
    ]);
  if (error) {
    h('<p class="rp-empty">Could not load this competition.</p>');
    flash(humanError(error), "error");
    return;
  }
  const groupRows = rows || [];
  if (!groupRows.length) {
    h(`<p class="rp-empty">No competition by that name.</p>
       <a class="rp-btn is-ghost" href="#/nt/comps">Back to competitions</a>`);
    return;
  }
  const state = { name, groupRows, ties: ties || [], squads: squads || [],
                  teams, open: {} };
  drawNTCompetition(state);
}

function drawNTCompetition(state) {
  captureDetailState(state);
  const open = state.open || {};
  const ourCodes = new Set(state.teams.map((t) => t.team_code));

  const byGroup = {};
  state.groupRows.forEach((r) => {
    (byGroup[r.group_name] = byGroup[r.group_name] || []).push(r);
  });

  const groupTables = Object.entries(byGroup).map(([group, rows]) => `
    <h3 class="rp-field-head">${esc(group || "Table")}</h3>
    <ul class="rp-list">${rows
      .slice().sort((a, b) => (a.position || "99").localeCompare(b.position || "99"))
      .map((r) => `
        <li><span>${esc(r.position ? r.position + ". " : "")}${esc(r.team_name || r.team_code)}
          <em>P${esc(r.played || "0")} · ${esc(r.points || "0")} pts${
            ourCodes.has(r.team_code) ? " · ours" : ""}</em></span>
          <button class="rp-x" type="button" data-del-group="${esc(r.team_code)}"
                  aria-label="Remove ${esc(r.team_name || r.team_code)}">&times;</button></li>`)
      .join("")}</ul>`).join("");

  const tieList = state.ties.map((t) => `
    <li><span>${esc(ntStageLabel(t.stage))} ${t.slot ? "· slot " + esc(t.slot) : ""}
      <em>${esc(t.home_name || t.home_from || "—")} v ${esc(t.away_name || t.away_from || "—")}
        ${t.nt_match_id ? " · from match " + esc(t.nt_match_id)
          : (t.home_score != null ? ` · ${esc(t.home_score)}–${esc(t.away_score)}` : "")}</em></span>
      <button class="rp-x" type="button" data-del-tie="${esc(t.tie_id)}"
              aria-label="Remove tie">&times;</button></li>`).join("");

  const squadIds = [...new Set(state.squads.map((s) => s.squad_id))];

  h(`
    <a class="rp-btn is-quiet" href="#/nt/comps" style="margin-top:0">&larr; Competitions</a>
    <h1 class="rp-login-head">${esc(state.name)}</h1>

    ${section("ntgroup", "Group table", state.groupRows.length, `
      ${groupTables}
      <h3 class="rp-field-head">Add or update a row</h3>
      <form data-group-form autocomplete="off">
        <input class="rp-input" name="team_code" placeholder="Team code (NIGERIA_W)"
               required autocapitalize="characters">
        <input class="rp-input" name="team_name" placeholder="Team name (Nigeria)"
               autocapitalize="words">
        <p class="rp-hint">One of our own teams takes its name automatically;
          anyone else needs one here, or the row renders nameless.</p>
        <input class="rp-input" name="group_name" placeholder="Group A">
        <div class="rp-row">
          <input class="rp-input" name="position" placeholder="Pos" inputmode="numeric">
          <input class="rp-input" name="played" placeholder="P" inputmode="numeric">
          <input class="rp-input" name="points" placeholder="Pts" inputmode="numeric">
        </div>
        <div class="rp-row">
          <input class="rp-input" name="won" placeholder="W" inputmode="numeric">
          <input class="rp-input" name="drawn" placeholder="D" inputmode="numeric">
          <input class="rp-input" name="lost" placeholder="L" inputmode="numeric">
        </div>
        <div class="rp-row">
          <input class="rp-input" name="goals_for" placeholder="GF" inputmode="numeric">
          <input class="rp-input" name="goals_against" placeholder="GA" inputmode="numeric">
        </div>
        <button class="rp-btn is-ghost" type="submit">Save row</button>
      </form>`, open.ntgroup)}

    ${section("ntbracket", "Knockout bracket", state.ties.length, `
      <ul class="rp-list">${tieList}</ul>
      <h3 class="rp-field-head">Add or update a tie</h3>
      <form data-tie-form autocomplete="off">
        <div class="rp-row">
          <select class="rp-input" name="stage">
            ${NT_STAGES.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}
          </select>
          <input class="rp-input" name="slot" placeholder="Slot" inputmode="numeric" value="1">
        </div>
        <input class="rp-input" name="home_name" placeholder="Home team"
               autocapitalize="words">
        <input class="rp-input" name="away_name" placeholder="Away team"
               autocapitalize="words">
        <div class="rp-row">
          <input class="rp-input" name="home_score" placeholder="Home" inputmode="numeric">
          <input class="rp-input" name="away_score" placeholder="Away" inputmode="numeric">
        </div>
        <label class="rp-inline" style="margin-top:8px">
          <input type="checkbox" name="extra_time"><span>Went to extra time</span></label>
        <div class="rp-row">
          <input class="rp-input" name="home_pens" placeholder="Home pens" inputmode="numeric">
          <input class="rp-input" name="away_pens" placeholder="Away pens" inputmode="numeric">
        </div>
        <p class="rp-hint">Penalties only if it went to a shoot-out. The score
          above stays the score after extra time, as it is recorded everywhere
          else — 1&ndash;1, won 3&ndash;2 on penalties.</p>
        <input class="rp-input" name="nt_match_id"
               placeholder="Our match id (leave blank if we are not in it)"
               inputmode="numeric">
        <p class="rp-hint">Give the match id for a tie we play, and the score
          comes from that match instead — entered once, where every other
          result is entered.</p>
        <div class="rp-row">
          <input class="rp-input" name="date" type="date">
          <input class="rp-input" name="venue" placeholder="Venue">
        </div>
        <button class="rp-btn is-ghost" type="submit">Save tie</button>
      </form>`, open.ntbracket)}

    ${section("ntsquad", "Squad", state.squads.length, `
      ${squadIds.map((id) => {
        const players = state.squads.filter((s) => s.squad_id === id);
        return `<h3 class="rp-field-head">${esc(players[0].announcement_date
          || "Squad " + id)}${players[0].coach ? " · " + esc(players[0].coach) : ""}</h3>
          <ul class="rp-list">${players.map((p) => `
            <li><span>${esc(p.shirt_number ? p.shirt_number + ". " : "")}${esc(p.player_name)}
              <em>${esc(p.position || "")}${p.club ? " · " + esc(p.club) : ""}</em></span></li>`).join("")}</ul>`;
      }).join("")}
      <h3 class="rp-field-head">Publish a squad</h3>
      <form data-squad-form autocomplete="off">
        <select class="rp-select" name="team">
          ${state.teams.map((t) => `<option value="${esc(t.team_code)}">${esc(t.team_name)}</option>`).join("")}
        </select>
        <div class="rp-row">
          <input class="rp-input" name="announced" type="date">
          <input class="rp-input" name="coach" placeholder="Coach" autocapitalize="words">
        </div>
        <textarea class="rp-input rp-textarea" name="players" rows="8"
                  placeholder="1 Mercy Sikelo GK&#10;10 Tabitha Chawinga FW&#10;…"></textarea>
        <p class="rp-hint">One per line, same shape as a team sheet. Saving
          replaces the squad it belongs to rather than adding a second.</p>
        <button class="rp-btn is-ghost" type="submit">Publish squad</button>
      </form>`, open.ntsquad)}
  `);

  wireNTCompetition(state);
}

function wireNTCompetition(state) {
  const done = async (message) => {
    flash(message, "ok");
    requestRebuild();
    await renderNTCompetition(state.name);
  };

  const lock = async (button, label, fn) => {
    if (button.disabled) return;
    clearFlash();
    const original = button.textContent;
    button.disabled = true; button.textContent = label;
    const error = await fn();
    button.disabled = false; button.textContent = original;
    if (error) flash(humanError(error), "error");
    return !error;
  };

  view.querySelector("[data-group-form]")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const f = e.target;
    lock(f.querySelector("button"), "Saving…", async () => {
      const { error } = await supabase.rpc("upsert_nt_group_row", {
        p_competition_name: state.name,
        p_group_name: f.group_name.value,
        p_team_code: f.team_code.value.trim(),
        p_team_name: f.team_name.value,
        p_position: f.position.value, p_played: f.played.value,
        p_won: f.won.value, p_drawn: f.drawn.value, p_lost: f.lost.value,
        p_goals_for: f.goals_for.value, p_goals_against: f.goals_against.value,
        p_points: f.points.value,
      });
      return error;
    }).then((ok) => ok && done("Row saved."));
  });

  view.querySelector("[data-tie-form]")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const f = e.target;
    const num = (v) => v.trim() === "" ? null : Number(v);
    lock(f.querySelector("button"), "Saving…", async () => {
      const { error } = await supabase.rpc("upsert_nt_tie", {
        p_competition_name: state.name,
        p_stage: f.stage.value,
        p_slot: Number(f.slot.value || 1),
        p_home_name: f.home_name.value, p_away_name: f.away_name.value,
        p_home_score: num(f.home_score.value), p_away_score: num(f.away_score.value),
        p_home_pens: num(f.home_pens.value), p_away_pens: num(f.away_pens.value),
        p_extra_time: f.extra_time.checked,
        p_date: f.date.value, p_venue: f.venue.value,
        p_status: num(f.home_score.value) == null ? "scheduled" : "played",
        p_nt_match_id: f.nt_match_id.value.trim(),
      });
      return error;
    }).then((ok) => ok && done("Tie saved."));
  });

  view.querySelector("[data-squad-form]")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const f = e.target;
    const players = lp.parseTeamSheet(f.players.value).map((p) => ({
      player_name: p.player_name, shirt_number: p.shirt_number,
      position: p.position,
    }));
    if (!players.length) { flash("Add at least one player.", "warn"); return; }
    lock(f.querySelector("button"), "Publishing…", async () => {
      const { error } = await supabase.rpc("save_nt_squad", {
        p_team_id: f.team.value,
        p_competition: state.name,
        p_players: players,
        p_announcement_date: f.announced.value,
        p_coach: f.coach.value,
      });
      return error;
    }).then((ok) => ok && done("Squad published."));
  });

  view.addEventListener("click", async (e) => {
    const group = e.target.closest("[data-del-group]");
    const tie = e.target.closest("[data-del-tie]");
    if (group) {
      await lock(group, "…", async () =>
        (await supabase.rpc("delete_nt_group_row", {
          p_competition_name: state.name,
          p_team_code: group.dataset.delGroup,
        })).error).then((ok) => ok && done("Row removed."));
    } else if (tie) {
      await lock(tie, "…", async () =>
        (await supabase.rpc("delete_nt_tie", {
          p_tie_id: tie.dataset.delTie,
        })).error).then((ok) => ok && done("Tie removed."));
    }
  });
}

// ── Stats: any period, any competitions ──────────────────────────────────────
// Every reporter, not only admins. The reporters asked for the sentences they
// post — "27 goals on matchday 15 in the FDH Bank Premiership", "4 red cards
// this weekend across all leagues" — and all of it is already public on
// everyleague.co, so there is nothing here to gate beyond being signed in.
//
// One row per played match from stats_match_facts (0062). The PERIOD is a
// query (a date range, the active season, or one competition's season for a
// matchday); the COMPETITIONS are a filter over the rows already on the phone,
// so choosing any combination of them is a tap with no round-trip. Every sum
// and every sentence is st.* — this function only draws and wires.
//
// Cards are the one figure that is not complete by construction: they live on
// team sheets, and most matches have none. So every card figure carries its
// coverage beside it, and the copyable sentence only claims a total when
// every side in scope has a sheet (st.headlines).

const STATS_FIELDS = [
  "match_id", "public_id", "competition_id", "competition_name", "season_id",
  "date", "matchday", "stage", "home_team_id", "away_team_id", "home_name",
  "away_name", "home_goals", "away_goals", "home_sheet", "away_sheet",
  "home_yellow", "away_yellow", "home_second_yellow", "away_second_yellow",
  "home_red", "away_red", "goal_rows", "g_penalty", "g_free_kick", "g_header",
  "g_open_play", "g_own_goal", "g_untyped", "referee_name", "referee_id",
].join(",");

// One row per goal that ranks (0063): own goals are not in it.
const STATS_GOAL_FIELDS = [
  "goal_id", "match_id", "competition_id", "team_id", "team_name", "player_id",
  "player_name", "goal_type", "assist_player_id", "assist_name",
].join(",");

// PostgREST caps a response at 1,000 rows, and a whole season across every
// competition is already past that. Paged rather than raised, because the cap
// is a server setting this file cannot see.
const STATS_PAGE = 1000;

/** The rows of one stats view for one period query, or null when the view
 *  is not live yet (a migration is a separate deploy from git —
 *  loadOpsCompare's case). Cached per view and query until the next publish
 *  clears statsCache. */
function loadStatsRows(viewName, fields, key, narrow) {
  key = `${viewName}|${key}`;
  if (!statsCache.has(key)) {
    const load = (async () => {
      const rows = [];
      for (let from = 0; ; from += STATS_PAGE) {
        const { data, error } = await narrow(
          supabase.from(viewName).select(fields))
          .order("date", { ascending: false })
          .order(viewName === "stats_goal_facts" ? "goal_id" : "match_id")
          .range(from, from + STATS_PAGE - 1);
        if (error) {
          if (error.code === "42P01" || error.code === "PGRST205"
              || error.message?.includes(viewName)) {
            console.warn("[everyleague] stats view unavailable:", error);
            return null;
          }
          throw error;
        }
        rows.push(...(data || []));
        if (!data || data.length < STATS_PAGE) return rows;
      }
    })();
    // A failure must not be cached — the next tap should ask again.
    load.catch(() => statsCache.delete(key));
    statsCache.set(key, load);
  }
  return statsCache.get(key);
}

/** A round as a reader says it: "matchday 15" in a league, the stage's own
 *  name in a cup (CUP_ROUNDS). The key keeps the two apart so a cup's "final"
 *  can never collide with a league's matchday. */
function statsRound(r) {
  if (r.matchday != null && r.matchday !== "") {
    return { key: `md:${r.matchday}`, label: `matchday ${r.matchday}`,
             sort: Number(r.matchday) };
  }
  if (r.stage) {
    const cup = CUP_ROUNDS.find((c) => c.value === r.stage);
    return { key: `st:${r.stage}`, label: cup ? cup.label : r.stage,
             sort: 1000 + (cup ? CUP_ROUNDS.indexOf(cup) : 99) };
  }
  return null;
}

async function renderStats(params) {
  h('<div class="rp-loading"><span class="rp-spinner"></span><p>Loading stats…</p></div>');
  const today = todayIso();
  const [season, comps] = await Promise.all([activeSeason(), allCompetitions()]);

  const state = {
    period: st.PERIODS.some((p) => p.key === params.get("p"))
      ? params.get("p") : st.defaultPeriod(today),
    from: params.get("from") || "",
    to: params.get("to") || "",
    // null means every competition. A Set means exactly those.
    comps: params.get("comps")
      ? new Set(params.get("comps").split(",").filter(Boolean)) : null,
    // The matchday view's own competition and round.
    comp: params.get("comp") || "",
    round: params.get("round") || "",
    rows: null,          // the loaded period, before the competition filter
    goals: null,         // its goal rows (0063), or null when unavailable
    loading: false,
    missing: false,
  };
  if (!state.comp) {
    state.comp = state.comps && state.comps.size === 1 ? [...state.comps][0]
      : (comps.find((c) => /premiership|super/i.test(c.label)) || comps[0] || {}).id || "";
  }

  h(`<a class="rp-btn is-quiet" href="#/" style="margin-top:0">&larr; My matches</a>
     <h1 class="rp-login-head">Stats</h1>
     <p class="rp-login-sub">Goals, scorers, clean sheets and cards for any
       period and any mix of competitions — played matches only.</p>
     <div data-stats></div>`);
  const host = view.querySelector("[data-stats]");

  const syncUrl = () => {
    const q = new URLSearchParams({ p: state.period });
    if (state.period === "custom") {
      if (state.from) q.set("from", state.from);
      if (state.to) q.set("to", state.to);
    }
    if (state.period === "matchday") {
      if (state.comp) q.set("comp", state.comp);
      if (state.round) q.set("round", state.round);
    } else if (state.comps) {
      q.set("comps", [...state.comps].join(","));
    }
    history.replaceState(null, "", `#/stats?${q.toString()}`);
  };

  /** The query for the chosen period, or null when there is nothing to ask
   *  yet (a custom range with one end missing, a matchday with no
   *  competition). */
  function periodQuery() {
    const range = st.periodRange(state.period, today, {
      from: state.from, to: state.to, seasonLabel: season?.label || "",
    });
    if (!range) return null;
    if (range.kind === "dates") {
      return { range, key: `d:${range.from}:${range.to}`,
               narrow: (q) => q.gte("date", range.from).lte("date", range.to) };
    }
    if (!season) return null;
    if (range.kind === "season") {
      return { range, key: `s:${season.season_id}`,
               narrow: (q) => q.eq("season_id", season.season_id) };
    }
    if (!state.comp) return null;
    return { range, key: `c:${season.season_id}:${state.comp}`,
             narrow: (q) => q.eq("season_id", season.season_id)
               .eq("competition_id", state.comp) };
  }

  async function load() {
    const pq = periodQuery();
    if (!pq) { state.rows = []; draw(); return; }
    state.loading = true;
    draw();
    try {
      // The scorers are a second view and an optional one: if they fail, or
      // 0063 is not live yet, every other figure on the screen still stands.
      const [rows, goals] = await Promise.all([
        loadStatsRows("stats_match_facts", STATS_FIELDS, pq.key, pq.narrow),
        loadStatsRows("stats_goal_facts", STATS_GOAL_FIELDS, pq.key, pq.narrow)
          .catch((error) => {
            console.warn("[everyleague] stats scorers unavailable:", error);
            return null;
          }),
      ]);
      state.missing = rows === null;
      state.rows = rows || [];
      state.goals = goals;
    } catch (error) {
      state.rows = [];
      state.goals = null;
      flash(humanError(error), "error");
    }
    state.loading = false;
    draw();
  }

  function chip(attr, value, label, on, count) {
    return `<button class="rp-chip${on ? " is-on" : ""}" type="button"
      data-${attr}="${esc(value)}" aria-pressed="${on}">${esc(label)}${
      count != null ? ` <em>${esc(String(count))}</em>` : ""}</button>`;
  }

  function draw() {
    const pq = periodQuery();
    const matchdayMode = state.period === "matchday";

    const periodChips = `<div class="rp-chip-row">${st.PERIODS.map((p) =>
      chip("stats-period", p.key, p.label, p.key === state.period)).join("")}</div>`;

    const customBox = state.period === "custom" ? `
      <div class="rp-filters">
        <label class="rp-filter"><span class="rp-filter-label">From</span>
          <input class="rp-input" type="date" data-stats-from value="${esc(state.from)}"></label>
        <label class="rp-filter"><span class="rp-filter-label">To</span>
          <input class="rp-input" type="date" data-stats-to value="${esc(state.to)}"></label>
      </div>` : "";

    if (state.missing) {
      host.innerHTML = `${periodChips}
        <p class="rp-empty">The stats view is not in the database yet. Apply
          migration <code>0062_stats_match_facts.sql</code> and reload.</p>`;
      return;
    }

    // ── Which rows are in scope. In matchday mode the competition is the
    //    query, and the round narrows it here.
    const all = state.rows || [];
    let rows;
    let compStrip = "";
    let names;
    let allSelected = false;
    let when = pq?.range?.label || "";

    if (matchdayMode) {
      const rounds = [];
      all.forEach((r) => {
        const rd = statsRound(r);
        if (rd && !rounds.some((x) => x.key === rd.key)) rounds.push(rd);
      });
      rounds.sort((a, b) => b.sort - a.sort);
      // Default to the round most recently played, which is the one anybody
      // opening this on a Monday is asking about.
      if (!rounds.some((r) => r.key === state.round)) {
        const latest = all[0] && statsRound(all[0]);
        state.round = latest ? latest.key : "";
      }
      rows = all.filter((r) => statsRound(r)?.key === state.round);
      const round = rounds.find((r) => r.key === state.round);
      when = round ? round.label : "";
      names = [(comps.find((c) => c.id === state.comp) || {}).label || state.comp];
      compStrip = `<div class="rp-filters">
        <label class="rp-filter"><span class="rp-filter-label">Competition</span>
          <select class="rp-select" data-stats-comp>${comps.map((c) =>
            `<option value="${esc(c.id)}"${c.id === state.comp ? " selected" : ""}>${
              esc(c.label)}</option>`).join("")}</select></label>
        ${rounds.length ? `<label class="rp-filter"><span class="rp-filter-label">Round</span>
          <select class="rp-select" data-stats-round>${rounds.map((r) =>
            `<option value="${esc(r.key)}"${r.key === state.round ? " selected" : ""}>${
              esc(r.label[0].toUpperCase() + r.label.slice(1))}</option>`).join("")}</select></label>` : ""}
      </div>`;
    } else {
      // Only competitions with a match in this period get a chip — seventeen
      // chips of which twelve say "0" is a wall, not a choice. A selected one
      // stays, so a filter never vanishes out from under the reporter.
      const present = st.byCompetition(all);
      const offered = present.map((c) => ({ id: c.id, name: c.name, n: c.matches }));
      (state.comps ? [...state.comps] : []).forEach((id) => {
        if (!offered.some((c) => c.id === id)) {
          offered.push({ id, name: (comps.find((c) => c.id === id) || {}).label || id, n: 0 });
        }
      });
      const isOn = (id) => !state.comps || state.comps.has(id);
      rows = all.filter((r) => isOn(r.competition_id));
      allSelected = !state.comps || offered.every((c) => state.comps.has(c.id));
      names = offered.filter((c) => isOn(c.id)).map((c) => c.name);
      compStrip = offered.length ? `
        <h2 class="rp-field-head">Competitions</h2>
        <p class="rp-hint" style="margin-top:0">Tap one to see it alone, then
          tap more to add them.</p>
        <div class="rp-chip-row">
          ${chip("stats-all", "1", "All", !state.comps)}
          ${offered.map((c) => chip("stats-comp", c.id, c.name,
                                    !!state.comps && state.comps.has(c.id), c.n)).join("")}
        </div>` : "";
    }

    const head = `${periodChips}${customBox}${compStrip}`;

    if (state.loading) {
      host.innerHTML = `${head}<div class="rp-loading"><span class="rp-spinner"></span></div>`;
      return;
    }
    if (!pq) {
      host.innerHTML = `${head}<p class="rp-empty">${state.period === "custom"
        ? "Pick both dates to see that period."
        : "Pick a competition to see its rounds."}</p>`;
      return;
    }
    if (!rows.length) {
      host.innerHTML = `${head}<p class="rp-empty">No played matches ${
        when ? `· ${esc(when)}` : "in this period"}${
        state.comps ? " in the competitions chosen" : ""}.</p>`;
      return;
    }

    const s = st.summarize(rows);
    // Goals belong to the matches in scope, whichever way the scope was
    // chosen (period, competitions, round), so they are filtered by match
    // rather than by repeating each filter.
    const inScope = new Set(rows.map((r) => r.match_id));
    const goals = state.goals ? state.goals.filter((g) => inScope.has(g.match_id)) : null;
    const coverage = goals ? st.scorerCoverage(rows, goals) : null;
    const scorers = goals ? st.topScorers(goals) : null;
    const lines = st.headlines(s, {
      names, allSelected, when,
      scorers: scorers ? { ...scorers, complete: coverage.complete } : null,
    });

    const tile = (num, label) => `<span class="ops-urgent-item is-plain">
      <span class="ops-urgent-n">${esc(String(num))}</span>
      <span class="ops-urgent-l">${esc(label)}</span></span>`;
    const tiles = [
      tile(s.matches, s.matches === 1 ? "match" : "matches"),
      tile(s.goals, s.goals === 1 ? "goal" : "goals"),
      tile(st.perMatchText(s.goalsPerMatch), "goals a match"),
      tile(s.cleanSheets, s.cleanSheets === 1 ? "clean sheet" : "clean sheets"),
      s.sheetSides ? tile(s.yellow, s.yellow === 1 ? "yellow card" : "yellow cards") : "",
      s.sheetSides ? tile(s.sentOff, s.sentOff === 1 ? "red card" : "red cards") : "",
      s.types.g_penalty ? tile(s.types.g_penalty,
        s.types.g_penalty === 1 ? "penalty" : "penalties") : "",
    ].join("");
    const cardNote = s.sheetSides
      ? `Cards come from team sheets: ${s.sheetSides} of ${s.sides} sides in
         this selection have one${s.secondYellow
           ? `. Red cards include ${s.secondYellow} second yellow${s.secondYellow === 1 ? "" : "s"}`
           : ""}.`
      : "No team sheets in this selection, so no cards are on the record.";

    // ── By competition. One row is the tiles again, so it needs two.
    const byComp = st.byCompetition(rows);
    const compRows = byComp.length > 1 ? `
      <h3 class="rp-group-head">By competition <span class="rp-count">${byComp.length}</span></h3>
      ${byComp.map((c) => `<div class="ops-row">
        <span class="ops-row-teams">${esc(c.name)}</span>
        <span class="ops-row-score">${esc(String(c.goals))}</span>
        <span class="ops-row-meta">${esc([
          `${c.matches} ${c.matches === 1 ? "match" : "matches"}`,
          `${st.perMatchText(c.goalsPerMatch)} a match`,
          `${c.cleanSheets} clean sheet${c.cleanSheets === 1 ? "" : "s"}`,
          c.sheetSides ? `${c.yellow} yellow · ${c.sentOff} red (${c.sheetSides} of ${c.sides} sheets)` : "",
        ].filter(Boolean).join(" · "))}</span></div>`).join("")}` : "";

    // ── Players. Always drawn when the view answered, empty or not: "no
    //    scorer named for any goal" is the reason to go and name them.
    const playerLink = (id, name) => (id
      ? `<a href="/players/${esc(id)}.html" target="_blank" rel="noopener">${esc(name)}</a>`
      : esc(name));
    const moreText = (more, noun) => (more.length
      ? `<p class="rp-hint">Also ${more.map(([v, count]) =>
          `${count} more on ${v} ${v === 1 ? noun : `${noun}s`}`).join(", ")}.</p>` : "");
    const assisters = goals ? st.topAssisters(goals) : null;
    const playerBlock = !goals ? "" : `
      <h3 class="rp-group-head">Top scorers</h3>
      <p class="rp-hint">${coverage.goals
        ? `Scorers named for ${coverage.named} of ${coverage.goals} goals${
            coverage.complete ? " — every goal." : "."}${coverage.short.length && !coverage.complete
            ? ` Short in ${coverage.short.slice(0, 4).map((c) =>
                `${c.name} (${c.named} of ${c.goals})`).join(", ")}${
                coverage.short.length > 4 ? ` and ${coverage.short.length - 4} more` : ""}.`
            : ""} Own goals never count here.`
        : "No goals in this selection."}</p>
      ${scorers.rows.map((p) => `<div class="ops-row">
        <span class="ops-row-teams"><span class="ops-rank">${p.rank}</span>
          ${playerLink(p.id, p.name)}</span>
        <span class="ops-row-score">${esc(String(p.goals))}</span>
        <span class="ops-row-meta">${esc([p.team,
          p.penalties ? `${p.penalties} pen${p.penalties === 1 ? "" : "s"}` : ""]
          .filter(Boolean).join(" · "))}</span></div>`).join("")
        || (coverage.goals ? '<p class="rp-empty">No scorer is named for any goal in this selection yet.</p>' : "")}
      ${moreText(scorers.more, "goal")}
      ${assisters.rows.length ? `<h3 class="rp-group-head">Assists</h3>
        ${assisters.rows.map((p) => `<div class="ops-row">
          <span class="ops-row-teams"><span class="ops-rank">${p.rank}</span>
            ${playerLink(p.id, p.name)}</span>
          <span class="ops-row-score">${esc(String(p.assists))}</span>
          <span class="ops-row-meta">${esc(p.team)}</span></div>`).join("")}
        ${moreText(assisters.more, "assist")}` : ""}`;

    // ── How the goals went in. The bars share the typed goals between them;
    //    the untyped ones are said, not drawn, because a giant "not recorded"
    //    bar would be the only thing anyone saw.
    const typeBars = s.typed ? compareBars(st.GOAL_TYPES
      .filter((t) => s.types[t.key])
      .map((t) => ({ label: t.label, text: String(s.types[t.key]),
                     share: s.types[t.key] / s.typed }))) : "";
    const goalTypes = `
      <h3 class="rp-group-head">How the goals were scored</h3>
      <p class="rp-hint">${s.typed
        ? `Recorded for ${s.typed} of ${s.goals} goals.`
        : "Not recorded for any goal in this selection yet — penalty, free kick, header and so on are set on each scorer."}</p>
      ${typeBars}`;

    // ── Matches worth naming.
    const matchRow = (r) => `<a class="ops-row" href="#/m/${esc(r.public_id)}">
      <span class="ops-row-teams">${esc(r.home_name)} <span class="ops-row-v">v</span> ${esc(r.away_name)}</span>
      <span class="ops-row-score">${esc(`${r.home_goals}–${r.away_goals}`)}</span>
      <span class="ops-row-meta">${esc([byComp.length > 1 ? r.competition_name : "",
                                         r.date ? formatDate(r.date) : ""].filter(Boolean).join(" · "))}</span></a>`;
    const top = st.topMatches(rows);
    const matchBlocks = [
      top.biggestWins.length ? `<h3 class="rp-group-head">Biggest wins</h3>${top.biggestWins.map(matchRow).join("")}` : "",
      top.mostGoals.length ? `<h3 class="rp-group-head">Most goals</h3>${top.mostGoals.map(matchRow).join("")}` : "",
    ].join("");

    // ── Teams over the period.
    const teams = st.byTeam(rows);
    const teamList = (list, value, detail) => list.map((t, i) => `<div class="ops-row">
      <span class="ops-row-teams"><span class="ops-rank">${i + 1}</span> ${esc(t.name)}</span>
      <span class="ops-row-score">${esc(String(value(t)))}</span>
      <span class="ops-row-meta">${esc(detail(t))}</span></div>`).join("");
    const scoring = st.topTeams(teams, "gf", 5);
    const sheets = st.topTeams(teams, "cleanSheets", 5);
    const played = (t) => `${t.played} ${t.played === 1 ? "match" : "matches"}`;
    const teamBlocks = [
      scoring.length ? `<h3 class="rp-group-head">Most goals scored</h3>${
        teamList(scoring, (t) => t.gf, (t) => `${played(t)} · ${t.ga} conceded`)}` : "",
      sheets.length ? `<h3 class="rp-group-head">Clean sheets</h3>${
        teamList(sheets, (t) => t.cleanSheets, played)}` : "",
    ].join("");

    // ── Referees. Always drawn, empty or not: the empty state is the reason
    //    the officials question (0061) exists, and saying so is how it fills.
    const refs = st.byReferee(rows);
    const refBlock = `
      <h3 class="rp-group-head">Referees${refs.length ? ` <span class="rp-count">${refs.length}</span>` : ""}</h3>
      <p class="rp-hint">${s.withReferee} of ${s.matches} ${s.matches === 1 ? "match names" : "matches name"}
        a referee. Cards count only where there is a team sheet.</p>
      ${refs.slice(0, 15).map((x) => `<div class="ops-row">
        <span class="ops-row-teams">${x.id
          ? `<a href="/officials/${esc(x.id)}.html" target="_blank" rel="noopener">${esc(x.name)}</a>`
          : esc(x.name)}</span>
        <span class="ops-row-score">${esc(String(x.cards))}</span>
        <span class="ops-row-meta">${esc([
          `${x.matches} ${x.matches === 1 ? "match" : "matches"}`,
          x.sheetMatches ? `${x.yellow} yellow · ${x.secondYellow + x.red} red` : "no team sheets",
          x.perMatch != null ? `${x.perMatch.toFixed(1)} cards a match` : "",
        ].filter(Boolean).join(" · "))}</span></div>`).join("")}`;

    host.innerHTML = `${head}
      <div class="rp-stats-lines">
        ${lines.map((l) => `<p>${esc(l)}</p>`).join("")}
        <button class="rp-btn is-ghost" type="button" data-stats-copy>Copy these lines</button>
      </div>
      <div class="ops-urgent">${tiles}</div>
      <p class="rp-hint">${cardNote}</p>
      ${compRows}
      ${playerBlock}
      ${goalTypes}
      ${matchBlocks}
      ${teamBlocks}
      ${refBlock}`;
    host._lines = lines;
  }

  host.addEventListener("click", async (event) => {
    const period = event.target.closest("[data-stats-period]");
    if (period) {
      state.period = period.dataset.statsPeriod;
      syncUrl();
      load();
      return;
    }
    if (event.target.closest("[data-stats-all]")) {
      state.comps = null;
      syncUrl();
      draw();
      return;
    }
    const comp = event.target.closest("[data-stats-comp]");
    if (comp) {
      const id = comp.dataset.statsComp;
      // From "All", a tap means "just this one" — the commonest question by
      // far is one league. After that, taps add and remove; taking the last
      // one off is All again rather than an empty screen.
      if (!state.comps) state.comps = new Set([id]);
      else if (state.comps.has(id)) state.comps.delete(id);
      else state.comps.add(id);
      if (!state.comps.size) state.comps = null;
      syncUrl();
      draw();
      return;
    }
    const copy = event.target.closest("[data-stats-copy]");
    if (copy) {
      const text = (host._lines || []).join("\n");
      try {
        await navigator.clipboard.writeText(text);
        flash("Copied.", "ok", 2500);
      } catch {
        flash("Could not copy — press and hold the lines above to copy them.", "warn");
      }
    }
  });

  // A <select> or a date picker may redraw: its change lands when the picker
  // closes, and the next tap is a fresh one (the team-sheet lesson).
  host.addEventListener("change", (event) => {
    const t = event.target;
    if (t.matches("[data-stats-from]")) { state.from = t.value; syncUrl(); load(); return; }
    if (t.matches("[data-stats-to]")) { state.to = t.value; syncUrl(); load(); return; }
    if (t.matches("[data-stats-comp]")) {
      state.comp = t.value;
      state.round = "";
      syncUrl();
      load();
      return;
    }
    if (t.matches("[data-stats-round]")) { state.round = t.value; syncUrl(); draw(); }
  });

  await load();
}

// ── Operations: coverage and data backlog ────────────────────────────────────
// Administrators only. Ten questions, one screen: which competitions have
// incomplete past rounds, what is due next, what is overdue, and what is
// missing from what has already been published.
//
// It is a READ-ONLY lens. Nothing here writes football data — every row links
// back to its existing #/m/<public_id> screen, which owns the write path. That
// keeps one way into public.matches rather than two.
//
// The counts come from the ops_* views (0016), which carry the is_admin()
// predicate in their own bodies. The gate below is a courtesy so an ordinary
// reporter gets a sentence instead of an empty screen; it is not the boundary.

const OPS_TABS = [
  // First, immediately after Overview, and deliberately ahead of the backlog.
  // The backlog tabs are the daily job and are reached by muscle memory or by
  // tapping a count on the overview; this one has to be found to be used at
  // all, and burying the answer to "how is Malawian football doing" behind
  // eight maintenance screens is how it never gets opened.
  { key: "compare",      label: "Compare",      flag: null },
  { key: "results",      label: "Results",      flag: "is_overdue",
    head: "Overdue results", blank: "Every past fixture has a result." },
  { key: "fixtures",     label: "Fixtures",     flag: null,
    head: "Rounds and fixture gaps", blank: "Every round is the right size." },
  { key: "scorers",      label: "Scorers",      flag: "missing_scorers",
    head: "Missing scorers", blank: "Every goal is accounted for." },
  // Per team rather than per match (0056): a team sheet is one side's, and
  // the job it sets is finding that club's match reports.
  { key: "lineups",      label: "Lineups",      flag: null },
  // Beside Lineups because it is the same kind of job — a match report names
  // the referee — and because "published without" is the reporter saying
  // they looked, which is what separates a finished gap from a backlog (0061).
  { key: "officials",    label: "Officials",    flag: null },
  { key: "venues",      label: "Venues",       flag: "missing_venue",
    head: "Missing venues", blank: "Every fixture has a ground." },
  { key: "sources",      label: "Sources",      flag: "missing_source",
    head: "Missing sources", blank: "Every result cites a source." },
  { key: "verification", label: "Verification", flag: "is_unconfirmed",
    head: "Unconfirmed results", blank: "Nothing is waiting on confirmation." },
  // Beside Reporters, because they are the two tabs about people rather than
  // about a backlog — and this one answers "what happened today", which is the
  // question the other one cannot: it counts a season, and a season does not
  // tell you that eight results arrived from a screenshot an hour ago.
  { key: "submitted",    label: "Submitted",    flag: null },
  // Last, and reached from the urgent strip rather than by looking for it: a
  // broken screen is not a daily job, and on the day it is one it is the only
  // thing on this screen worth reading.
  { key: "errors",       label: "Errors",       flag: null },
  { key: "reporters",    label: "Reporters",    flag: null },
  // Know Your Flames (0067-0068): the campaign's entries and its draw. The
  // other tab about people, so it sits beside Reporters, and it is the one
  // screen in the portal that shows a member of the public's phone number.
  { key: "quiz",         label: "Quiz",         flag: null },
  { key: "crests",       label: "Crests",       flag: null,
    head: "Clubs without a crest", blank: "Every club has a crest." },
];

const opsTab = (key) => OPS_TABS.find((t) => t.key === key) || null;

// The manifest build.py writes into the site root. It answers the two questions
// Postgres cannot: when this site last read the database, and which clubs have
// no crest file — crests live in static/logos/, not in any table.
//
// Same-origin (/report/ and /build-info.json are the same site), so no CORS and
// no credential. no-store because a cached copy would report a stale build as
// current, which is the one thing this file exists to detect.
function loadBuildInfo() {
  return once("build-info", async () => {
    try {
      const res = await fetch("../build-info.json", { cache: "no-store" });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;                 // local build, or offline: reported as unknown
    }
  });
}

async function loadOpsSummary() {
  const [{ data: totals, error: tErr }, { data: comps, error: cErr }] =
    await Promise.all([
      supabase.from("ops_dashboard_totals").select("*").limit(1),
      supabase.from("ops_competition_summary").select("*"),
    ]);
  if (tErr) throw tErr;
  if (cErr) throw cErr;
  // tier ascending, unranked last, then by name — the order an administrator
  // reads them in, not the order Postgres returns them.
  const rows = (comps || []).slice().sort((a, b) =>
    (a.competition_tier ?? 99) - (b.competition_tier ?? 99)
    || a.competition_name.localeCompare(b.competition_name));
  return { totals: (totals || [])[0] || null, comps: rows };
}

/** Site freshness: is everything saved actually on everyleague.co? */
async function loadOpsFreshness() {
  const info = await loadBuildInfo();
  let state = null;
  try {
    const { data } = await supabase.rpc("ops_rebuild_status", {
      p_since: info?.data_read_at || null,
    });
    state = (data || [])[0] || null;
  } catch {
    state = null;
  }
  if (!info || !state) return { info, state, verdict: "unknown", minutes: null };

  const read = new Date(info.data_read_at).getTime();
  const newest = state.newest_match_update
    ? new Date(state.newest_match_update).getTime() : 0;
  // How far the site is behind the database, in minutes. Negative means the
  // build read after the last change — i.e. the site is current.
  const behind = newest > read ? Math.round((newest - read) / 60000) : 0;
  const pendingFor = state.pending && state.state_updated_at
    ? Math.round((Date.now() - new Date(state.state_updated_at).getTime()) / 60000)
    : 0;
  const verdict = (behind > 30 || pendingFor > 15) ? "stale" : "ok";
  return { info, state, verdict, minutes: behind, pendingFor,
           since: state.matches_since || 0 };
}

// ── The urgent strip ─────────────────────────────────────────────────────────
// Only non-zero items appear. A clean day should say so in one line rather than
// showing seven zeros, which trains an administrator to stop reading it.

function opsUrgent(totals, fresh, broken = 0) {
  const items = [];
  const add = (n, label, tab) => {
    if (n > 0) items.push(
      `<a class="ops-urgent-item" href="#/ops?tab=${tab}">
         <span class="ops-urgent-n">${n}</span>
         <span class="ops-urgent-l">${esc(label)}</span></a>`);
  };
  add(totals.overdue, "overdue results", "results");
  add(totals.incomplete_rounds, "incomplete past rounds", "fixtures");
  add(totals.unscheduled, "fixtures with no date", "fixtures");
  add(totals.competitions_without_fixtures, "leagues with nothing upcoming", "fixtures");
  add(totals.awaiting_reschedule, "awaiting a new date", "fixtures");
  // FIRST IN THE LIST WHEN IT IS THERE AT ALL. A missing result is a job; a
  // screen that will not draw is every reporter's job blocked, and #/add spent
  // a month in that state without appearing anywhere an administrator looked.
  if (broken > 0) {
    items.unshift(
      `<a class="ops-urgent-item is-bad" href="#/ops?tab=errors">
         <span class="ops-urgent-n">${broken}</span>
         <span class="ops-urgent-l">screen${broken === 1 ? "" : "s"} breaking</span></a>`);
  }

  const site = fresh.verdict === "ok"
    ? `<a class="ops-urgent-item is-ok"><span class="ops-urgent-n">✓</span>
         <span class="ops-urgent-l">site up to date</span></a>`
    : fresh.verdict === "stale"
      ? `<a class="ops-urgent-item is-bad" href="#/ops?tab=site">
           <span class="ops-urgent-n">${fresh.minutes}m</span>
           <span class="ops-urgent-l">site behind</span></a>`
      : `<a class="ops-urgent-item" href="#/ops?tab=site">
           <span class="ops-urgent-n">?</span>
           <span class="ops-urgent-l">site status unknown</span></a>`;

  if (!items.length) {
    return `<div class="ops-urgent">
      <a class="ops-urgent-item is-ok"><span class="ops-urgent-n">✓</span>
        <span class="ops-urgent-l">nothing urgent</span></a>${site}</div>`;
  }
  return `<div class="ops-urgent">${items.join("")}${site}</div>`;
}

// ── At-a-glance: one row per competition ─────────────────────────────────────
// The question this screen exists to answer, and for now the only one: is
// every competition caught up? Two things go stale — a played match with no
// result, and a next round nobody has entered yet — so each row shows exactly
// those two, unmissably green or red. Everything else the dashboard tracks
// (scorers, venues, sources, verification) still has its own tab; it just
// doesn't compete for attention here.

function opsResultsChip(r) {
  if (!r.overdue) {
    return `<span class="ops-glance-chip is-ok">✓ results up to date</span>`;
  }
  const n = r.overdue;
  return `<a class="ops-glance-chip is-bad"
             href="#/ops?tab=results&comp=${encodeURIComponent(r.competition_id)}">
             ⚠ ${n} result${n === 1 ? "" : "s"} missing</a>`;
}

function opsFixturesChip(r) {
  const href = `#/ops?tab=fixtures&comp=${encodeURIComponent(r.competition_id)}`;
  if (r.next_round_state === "none") {
    return `<a class="ops-glance-chip is-bad" href="${href}">⚠ next matchday not added</a>`;
  }
  const label = r.next_round_label || "next round";
  if (r.next_round_state === "undated") {
    return `<a class="ops-glance-chip is-warn" href="${href}">
               ◐ ${esc(label)} added, no date yet</a>`;
  }
  return `<span class="ops-glance-chip is-ok">
             ✓ ${esc(label)} added · ${esc(formatDate(r.next_date))}</span>`;
}

function opsGlance(comps) {
  if (!comps.length) return '<p class="rp-empty">No active competitions this season.</p>';
  const rows = comps.map((r) => {
    const attention = r.overdue > 0 || r.next_round_state !== "dated";
    return `
      <div class="ops-glance-row${attention ? " is-attn" : " is-good"}">
        <div class="ops-glance-comp">
          <span class="ops-comp">${esc(r.competition_name)}</span>
          <span class="ops-sub">${esc(r.competition_id)} · ${r.matches_total} fixtures</span>
        </div>
        <div class="ops-glance-status">
          ${opsResultsChip(r)}
          ${opsFixturesChip(r)}
        </div>
      </div>`;
  }).join("");
  return `<div class="ops-glance">${rows}</div>`;
}

// ── Backlog rows ─────────────────────────────────────────────────────────────

function opsMatchRow(m, names, extra = "", after = "") {
  const bits = [formatDate(m.date), formatKickoff(m.kickoff)].filter(Boolean);
  if (m.round_key) bits.push(m.competition_type === "cup" ? m.round_key : `md${m.round_key}`);
  const score = (m.home_goals != null && m.away_goals != null)
    ? `${m.home_goals}–${m.away_goals}` : "";
  return `
    <a class="ops-row" href="#/m/${esc(m.public_id)}?from=${encodeURIComponent("ops")}${esc(extra)}">
      <span class="ops-row-teams">${esc(m.home_name)} <span class="ops-row-v">v</span> ${esc(m.away_name)}</span>
      <span class="ops-row-score">${esc(score)}</span>
      <span class="ops-row-meta">${esc(names[m.competition_id] || m.competition_id)}
        · ${esc(bits.join(" · "))}${m.is_pre_tracker ? ' · <span class="ops-tag">imported</span>' : ""}</span>
      ${after}
    </a>`;
}

async function opsBacklog(tab, comp, showAll) {
  let q = supabase.from("ops_match_flags")
    .select("match_id,public_id,competition_id,competition_type,round_key,date," +
            "kickoff,status,home_name,away_name,home_goals,away_goals," +
            "source_type,is_pre_tracker")
    .is(tab.flag, true)
    .order("date", { ascending: true, nullsFirst: false })
    .limit(400);
  if (comp) q = q.eq("competition_id", comp);
  const { data: all, error } = await q;
  if (error) throw error;
  const rows = showAll ? (all || []) : (all || []).filter((m) => !m.is_pre_tracker);
  return { rows, hidden: (all || []).length - rows.length };
}

// ── The Fixtures tab: rounds, their size, and what is missing ────────────────
// This is the working surface for decision 1 — a matchday is a logical round,
// so a round holding the wrong number of fixtures means some are filed under
// the wrong matchday. The reconciliation line says which of the two problems
// it is: an exact multiple means nothing is missing and it is purely
// mislabelling; a remainder means fixtures were never entered.

async function opsRounds(comp) {
  let q = supabase.from("ops_matchday_status").select("*")
    .order("competition_id").order("round_sort");
  if (comp) q = q.eq("competition_id", comp);
  const { data, error } = await q;
  if (error) throw error;
  return data || [];
}

function opsRoundsPanel(rounds, comps) {
  const byComp = {};
  rounds.forEach((r) => { (byComp[r.competition_id] ||= []).push(r); });

  return comps.map((c) => {
    const list = byComp[c.competition_id] || [];
    const faults = list.filter((r) => r.size_delta || r.round_key === null
                                   || r.is_incomplete);
    const reconcile = c.expected_per_round == null ? ""
      : c.fixtures_spare === 0
        ? `<span class="ops-ok">${c.whole_rounds} whole rounds — nothing missing,
             so any fault below is a fixture filed under the wrong matchday.</span>`
        : `<span class="ops-warn">${c.whole_rounds} whole rounds + ${c.fixtures_spare}
             spare — fixtures are genuinely missing.</span>`;

    const items = faults.map((r) => {
      const delta = r.size_delta;
      const tag = r.round_key === null
        ? `<span class="ops-tag is-bad">no matchday</span>`
        : delta > 0 ? `<span class="ops-tag is-bad">+${delta} too many</span>`
        : delta < 0 ? `<span class="ops-tag is-warn">${delta} short</span>` : "";
      const late = r.is_incomplete
        ? `<span class="ops-tag is-warn">${r.awaiting_result} awaiting a result</span>` : "";
      return `<li><a href="#/ops?tab=round&comp=${encodeURIComponent(c.competition_id)}&round=${encodeURIComponent(r.round_key ?? "")}">
                <strong>${esc(r.round_label)}</strong></a>
              <span class="ops-sub">${r.entered}${r.expected != null ? ` of ${r.expected}` : ""}
                · ${esc(r.first_date ? formatDate(r.first_date) : "no dates")}</span>
              ${tag}${late}</li>`;
    }).join("");

    return section(`ops-${c.competition_id}`,
      c.competition_name, faults.length,
      `<p class="ops-sub ops-recon">${reconcile}</p>`
      + (items ? `<ul class="ops-list">${items}</ul>`
               : `<p class="rp-empty">Every round is the right size.</p>`),
      Boolean(faults.length) && comps.length === 1);
  }).join("");
}

// ── The Lineups tab: whose team sheets are still missing (0056) ──────────────
// A sheet belongs to a SIDE, and arrives a club report at a time, so the useful
// unit is the team: "Silver Strikers — 9 missing" says whose report to go and
// find. One row per team per competition, worst first; the red chip opens the
// matches it is counting, from the same view, so the two cannot disagree.

async function loadOpsTeamLineups() {
  const { data, error } = await supabase.from("ops_team_lineups")
    .select("competition_id,competition_name,competition_tier,team_id,team_name," +
            "played,with_lineup,missing");
  if (error) throw error;
  return data || [];
}

async function loadOpsMissingLineups(comp, team) {
  const { data, error } = await supabase.from("ops_lineup_sides")
    .select("match_id,public_id,competition_id,competition_type,round_key,date," +
            "kickoff,home_name,away_name,home_goals,away_goals,is_pre_tracker,team_name")
    .eq("competition_id", comp).eq("team_id", team).is("has_lineup", false)
    // Newest first: a club's recent reports are the ones still on its page.
    .order("date", { ascending: false, nullsFirst: false });
  if (error) throw error;
  return data || [];
}

function opsLineupChip(t) {
  if (!t.missing) {
    return `<span class="ops-glance-chip is-ok">✓ lineups up to date</span>`;
  }
  return `<a class="ops-glance-chip is-bad"
             href="#/ops?tab=lineups&comp=${encodeURIComponent(t.competition_id)}&team=${encodeURIComponent(t.team_id)}">
             ⚠ ${t.missing} lineup${t.missing === 1 ? "" : "s"} missing</a>`;
}

function opsLineupsPanel(teams, comp) {
  const byComp = new Map();
  teams.slice().sort((a, b) =>
    b.missing - a.missing || a.team_name.localeCompare(b.team_name))
    .forEach((t) => {
      if (!byComp.has(t.competition_id)) byComp.set(t.competition_id, []);
      byComp.get(t.competition_id).push(t);
    });

  const sum = (rows, key) => rows.reduce((n, r) => n + r[key], 0);
  // Competitions where sheets are being entered first, then tier. Tier alone
  // put a district U19 league above the Super League — tier is a rung inside
  // one pyramid (0039), and both are rung 1.
  const groups = [...byComp.values()].sort((a, b) =>
    sum(b, "with_lineup") - sum(a, "with_lineup")
    || (a[0].competition_tier ?? 99) - (b[0].competition_tier ?? 99)
    || a[0].competition_name.localeCompare(b[0].competition_name));
  const sections = groups.map((rows) => {
    const have = sum(rows, "with_lineup");
    const rowsHtml = rows.map((t) => `
      <div class="ops-glance-row${t.missing ? " is-attn" : " is-good"}">
        <div class="ops-glance-comp">
          <span class="ops-comp">${esc(t.team_name)}</span>
          <span class="ops-sub">${t.with_lineup} of ${t.played} team sheets</span>
        </div>
        <div class="ops-glance-status">${opsLineupChip(t)}</div>
      </div>`).join("");
    // Open where there is something to look at. A league with no sheet at all
    // is every team red, which is one fact, not sixteen; it stays folded.
    const open = comp || have > 0;
    return `<details class="rp-sec"${open ? " open" : ""}>
      <summary><span class="rp-sec-name">${esc(rows[0].competition_name)}</span>
        <span class="rp-sec-note">${have} of ${sum(rows, "played")}</span></summary>
      <div class="rp-sec-body"><div class="ops-glance">${rowsHtml}</div></div>
    </details>`;
  }).join("");

  const total = sum(teams, "played");
  return `<h2 class="rp-group-head">Team sheets
            <span class="rp-count">${sum(teams, "with_lineup")} of ${total}</span></h2>
          <p class="rp-hint">One sheet per side of every played match this
            season. Tap a red count to see which matches are missing one.</p>
          ${sections || '<p class="rp-empty">No played matches this season.</p>'}`;
}

// ── The Officials tab: who refereed, and who said nobody knew (0061) ─────────
// Three buckets per competition, decided once in ops_match_officials: named,
// published without (a reporter tapped "Yes, publish without match
// officials"), and never asked — every match from before the question
// existed. The second is a finished answer; the third is the backlog.

async function loadOpsCompetitionOfficials() {
  const { data, error } = await supabase.from("ops_competition_officials")
    .select("competition_id,competition_name,competition_tier,played,named," +
            "with_referee,skipped,unasked");
  if (error) {
    // Not live yet: a migration is a separate deploy from git.
    if (error.code === "42P01" || error.code === "PGRST205"
        || /ops_competition_officials/.test(error.message || "")) return null;
    throw error;
  }
  return data || [];
}

const OPS_OFFICIALS_FIELDS =
  "match_id,public_id,competition_id,competition_type,round_key,date,kickoff," +
  "home_name,away_name,home_goals,away_goals,is_pre_tracker,officials_state," +
  "skipped_at,skip_channel,skipped_by";

/** Matches with no officials: one competition's (newest first, skipped and
 *  never-asked together), or — with no competition — the latest skips
 *  everywhere, which is "what did reporters say no to this week". */
async function loadOpsOfficialsMatches(comp) {
  let q = supabase.from("ops_match_officials").select(OPS_OFFICIALS_FIELDS);
  q = comp
    ? q.eq("competition_id", comp).neq("officials_state", "named")
        .order("date", { ascending: false, nullsFirst: false }).limit(400)
    : q.eq("officials_state", "skipped")
        .order("skipped_at", { ascending: false }).limit(30);
  const { data, error } = await q;
  if (error) throw error;
  return data || [];
}

const OPS_SKIP_CHANNEL = { single: "match screen", grid: "matchday grid", import: "import" };

function opsOfficialsRow(m, names) {
  const said = m.officials_state === "skipped"
    ? `<span class="ops-row-meta">Published without officials by
         ${esc(m.skipped_by || "a reporter")} · ${esc(formatDate(String(m.skipped_at || "").slice(0, 10)))}
         · ${esc(OPS_SKIP_CHANNEL[m.skip_channel] || m.skip_channel || "")}</span>`
    : "";
  // The row itself is opsMatchRow's, so it links to the match screen where
  // the officials panel is; the extra line is who answered the question.
  return opsMatchRow(m, names, "", said);
}

function opsOfficialsPanel(comps, latest, names) {
  const sum = (key) => comps.reduce((n, c) => n + c[key], 0);
  const sorted = comps.slice().sort((a, b) =>
    (b.named + b.skipped) / (b.played || 1) - (a.named + a.skipped) / (a.played || 1)
    || (a.competition_tier ?? 99) - (b.competition_tier ?? 99)
    || a.competition_name.localeCompare(b.competition_name));
  const chip = (cls, text) => `<span class="ops-glance-chip ${cls}">${esc(text)}</span>`;
  const rows = sorted.map((c) => `
    <a class="ops-glance-row${c.unasked ? " is-attn" : " is-good"}"
       href="#/ops?tab=officials&comp=${encodeURIComponent(c.competition_id)}"
       style="text-decoration:none;color:inherit">
      <div class="ops-glance-comp">
        <span class="ops-comp">${esc(c.competition_name)}</span>
        <span class="ops-sub">${c.played} played · ${c.with_referee} name a referee</span>
      </div>
      <div class="ops-glance-status">
        ${c.named ? chip("is-ok", `✓ ${c.named} named`) : ""}
        ${c.skipped ? chip("is-warn", `${c.skipped} published without`) : ""}
        ${c.unasked ? chip("is-bad", `${c.unasked} never asked`) : ""}
      </div>
    </a>`).join("");
  return `<h2 class="rp-group-head">Match officials
            <span class="rp-count">${sum("named")} of ${sum("played")}</span></h2>
          <p class="rp-hint">Played matches this season. “Published without”
            means a reporter was asked and said the officials could not be
            found; “never asked” is everything from before that question
            existed. Tap a competition to fill them in.</p>
          <div class="ops-glance">${rows || '<p class="rp-empty">No played matches this season.</p>'}</div>
          ${latest.length ? `<h3 class="rp-group-head">Latest published without officials</h3>
            ${latest.map((m) => opsOfficialsRow(m, names)).join("")}` : ""}`;
}

async function opsRoundFixtures(comp, roundKey) {
  let q = supabase.from("ops_match_flags")
    .select("match_id,public_id,competition_id,competition_type,round_key,date," +
            "kickoff,status,home_name,away_name,home_goals,away_goals,is_pre_tracker")
    .eq("competition_id", comp).order("date", { nullsFirst: false });
  q = roundKey ? q.eq("round_key", roundKey) : q.is("round_key", null);
  const { data, error } = await q;
  if (error) throw error;
  return data || [];
}

// ── The Crests tab ───────────────────────────────────────────────────────────
// The one list that is not matches, and the one the database cannot answer:
// a crest is a FILE in static/logos/clubs/, and clubs.crest disagrees with what
// is actually on disk. build.py resolves it the same way the site does and
// publishes the answer in build-info.json.

async function opsCrests() {
  const info = await loadBuildInfo();
  if (!info) return null;
  const ids = info.clubs_missing_crest || [];
  if (!ids.length) return { rows: [], total: info.counts?.clubs_with_page || 0 };
  // Names and tier, so the clubs a reader is most likely to see come first.
  const { data: clubs } = await supabase.from("clubs")
    .select("club_id,name").in("club_id", ids.slice(0, 300));
  const { data: teams } = await supabase.from("teams")
    .select("team_id,club_id").in("club_id", ids.slice(0, 300));
  const teamIds = (teams || []).map((t) => t.team_id);
  const { data: entries } = await supabase.from("entries")
    .select("team_id,competition_id").in("team_id", teamIds.slice(0, 400));
  const { data: comps } = await supabase.from("competitions")
    .select("competition_id,name,tier");

  const tierOf = {};
  (comps || []).forEach((c) => { tierOf[c.competition_id] = c.tier ?? 99; });
  const clubOfTeam = {};
  (teams || []).forEach((t) => { clubOfTeam[t.team_id] = t.club_id; });
  const bestTier = {};
  (entries || []).forEach((e) => {
    const club = clubOfTeam[e.team_id];
    const tier = tierOf[e.competition_id] ?? 99;
    if (club && (bestTier[club] == null || tier < bestTier[club])) bestTier[club] = tier;
  });
  const nameOf = {};
  (clubs || []).forEach((c) => { nameOf[c.club_id] = c.name; });

  const rows = ids.map((id) => ({
    club_id: id, name: nameOf[id] || id, tier: bestTier[id] ?? 99,
  })).sort((a, b) => a.tier - b.tier || a.name.localeCompare(b.name));
  return { rows, total: info.counts?.clubs_with_page || 0 };
}

// ── The Reporters tab ────────────────────────────────────────────────────────
// "Who is actually filing results, and how much of it?" — the roster question
// operations answers nowhere else. #/reporters (0026) says who has access to
// what; this says what they have done with it.
//
// reported_by is set on every submit_match_report call (0003), overwritten
// each time, so it names whoever last tapped Publish on a match — not
// necessarily who filed it first. A correction someone else picks up moves
// the credit, on purpose: this is a coverage view, not a byline.
//
// Scoped to ops_match_flags, so it inherits the same season and league/cup
// boundary as the rest of this dashboard — a national-team result has no
// reported_by to begin with, since #/nt reports through a different path.

async function loadOpsReporterActivity() {
  const [reporters, { data: matches, error }] = await Promise.all([
    loadReporters(),
    supabase.from("ops_match_flags")
      .select("match_id,public_id,competition_id,competition_type,round_key," +
              "date,kickoff,status,home_name,away_name,home_goals,away_goals," +
              "source_type,is_pre_tracker,reported_by,reported_at")
      .not("reported_by", "is", null)
      .order("reported_at", { ascending: false })
      .limit(4000),
  ]);
  if (error) throw error;
  const byReporter = {};
  (matches || []).forEach((m) => {
    (byReporter[m.reported_by] ||= []).push(m);
  });
  return reporters
    .map((r) => ({ ...r, matches: byReporter[r.reporter_id] || [] }))
    .sort((a, b) => b.matches.length - a.matches.length
                 || a.name.localeCompare(b.name));
}

function opsReporterRow(r) {
  const total = r.matches.length;
  // Flagged, not hidden: an active reporter with nothing filed this season is
  // exactly the row an administrator opened this tab to find.
  const attn = r.active && total === 0;
  return `
    <a class="ops-glance-row${attn ? " is-attn" : total ? "" : " is-good"}"
       href="#/ops?tab=reporters&rep=${encodeURIComponent(r.reporter_id)}">
      <div class="ops-glance-comp">
        <span class="ops-comp">${esc(r.name)}${r.active ? "" : ' <span class="ops-tag">inactive</span>'}</span>
        <span class="ops-sub">${r.competitions.length} competition${r.competitions.length === 1 ? "" : "s"} assigned</span>
      </div>
      <div class="ops-glance-status">
        <span class="ops-glance-chip ${total ? "is-ok" : "is-bad"}">${total} match${total === 1 ? "" : "es"}</span>
      </div>
    </a>`;
}

function opsReporterDetail(r, names) {
  const byComp = {};
  r.matches.forEach((m) => { (byComp[m.competition_id] ||= []).push(m); });
  const compIds = Object.keys(byComp).sort((a, b) =>
    byComp[b].length - byComp[a].length
    || (names[a] || a).localeCompare(names[b] || b));

  const body = compIds.length
    ? compIds.map((cid) => {
        const rows = byComp[cid].slice()
          .sort((a, b) => (b.reported_at || "").localeCompare(a.reported_at || ""));
        return section(`rep-${cid}`, names[cid] || cid, rows.length,
          rows.map((m) => opsMatchRow(m, names)).join(""),
          compIds.length === 1);
      }).join("")
    : '<p class="rp-empty">No matches reported this season.</p>';

  return `
    <a class="rp-btn is-ghost" href="#/ops?tab=reporters">&larr; Reporters</a>
    <h2 class="rp-group-head">${esc(r.name)}
      <span class="rp-count">${r.matches.length}</span></h2>
    <p class="ops-sub">${esc(r.email || "")}${r.active ? "" : " · inactive"}
      · ${r.competitions.length} competition${r.competitions.length === 1 ? "" : "s"} assigned</p>
    ${body}`;
}

// ── Submitted: everything that changed on one day (0047) ─────────────────────
// Pick a date, see every result that was published or corrected on it: which
// match, by whom, from where, how, and what it replaced.
//
// IT READS THE CHANGE LOG, NOT matches. matches.reported_by/reported_at hold
// only the LAST submission, so a match published in the morning and corrected
// in the evening would appear once, saying only the second thing — and would
// stop saying anything about today at all as soon as somebody touched it
// tomorrow. match_change_log is per-event and append-only, and it is the only
// place that knows what the result was before.
//
// THE CONSEQUENCE WORTH KNOWING: apply_match_report writes a log row only when
// something actually changed, so re-tapping publish on an unchanged matchday
// adds nothing here. "Everything submitted today" is therefore everything that
// CHANGED today — the honest reading of the question, and the only one the log
// can answer.

const SUBMIT_CHANNELS = {
  single: "one match screen",
  grid: "matchday grid",
  import: "AI import",
  // Every row written before 0047. It is not a channel and must not read like
  // one: nothing observed how those results arrived, and the legacy value
  // dressed up as an answer is worse than admitting the gap.
  reporter: "channel not recorded",
};

const IMPORT_CHANNELS = {
  image: "screenshot",
  text: "pasted text",
  url: "a link",
  image_url: "screenshot + link",
};

// THE LOG IS A MATCH AUDIT, NOT A RESULT LOG. Seven functions write to it —
// a score, a reschedule, a venue, the officials, a matchday move — and only
// the first is a result being submitted. The view labels each row by which
// keys its payload carries (0047); these are the labels for the rest, which
// are shown under their own heading rather than as a result with no score.
const CHANGE_KINDS = {
  reschedule: "moved",
  venue: "venue",
  officials: "officials",
  matchday: "matchday",
  other: "changed",
};

// The fields those rows carry, in the words the portal already uses for them.
// A key that is not here renders under its own name rather than being dropped:
// a writer added later should look unfamiliar, not invisible.
const CHANGE_FIELDS = {
  date: "date", kickoff: "kick-off", venue: "venue",
  stage: "stage", matchday: "matchday",
  referee: "referee", assistant_referee_1: "assistant 1",
  assistant_referee_2: "assistant 2", fourth_official: "fourth official",
  home_coach: "home coach", away_coach: "away coach",
};

// venue_id is the id behind `venue`, and set_match_matchday writes `stage` as
// md_<n> derived from `matchday` — so both would print the same fact twice.
const CHANGE_SKIP = { venue_id: "venue", stage: "matchday" };

const SUBMISSIONS_LIMIT = 500;

async function loadOpsSubmissions(day) {
  const { data, error } = await supabase.from("ops_submissions")
    .select("*")
    .eq("day", day)
    .order("changed_at", { ascending: false })
    .limit(SUBMISSIONS_LIMIT);
  if (error) throw error;
  return data || [];
}

/** A scoreline, or the word that replaced it. Both halves of a change are
 *  rendered by this, so "postponed" and "2–1" read the same way round. */
const submissionScore = (status, home, away) =>
  home != null && away != null ? `${home}–${away}`
    : status ? (statusMeta(status).short || statusMeta(status).label) : "";

/** The clock time in CAT, explicitly.
 *
 *  Not the phone's timezone: the day above these rows is a Malawi calendar day
 *  (the view buckets on Africa/Blantyre), so an administrator reading this in
 *  another country would otherwise see times that disagree with the date they
 *  asked for. */
function submissionTime(iso) {
  return new Date(iso).toLocaleTimeString("en-GB", {
    hour: "2-digit", minute: "2-digit", timeZone: "Africa/Blantyre",
  });
}

/** What a non-result change actually changed, from the payload's own keys.
 *
 *  Six of the seven writers record no description of themselves, so the keys
 *  are all there is — which is fine, because the keys ARE the answer: "date
 *  2026-09-05 → 2026-09-12" is the whole content of a reschedule. */
function fieldChanges(oldValues, newValues) {
  const next = newValues || {};
  const prev = oldValues || {};
  return Object.keys(next)
    .filter((k) => {
      if (CHANGE_SKIP[k] && CHANGE_SKIP[k] in next) return false;
      return String(prev[k] ?? "") !== String(next[k] ?? "");
    })
    .map((k) => {
      const from = String(prev[k] ?? "").trim();
      const to = String(next[k] ?? "").trim();
      const label = CHANGE_FIELDS[k] || k;
      // A field being filled in for the first time is not a change FROM
      // anything, and "→ Kamuzu Stadium" reads better than "'' → …".
      return from ? `${label} ${from} → ${to || "—"}` : `${label} ${to}`;
    })
    .join(" · ");
}

function opsSubmissionRow(s, names) {
  const isResult = s.kind === "result";
  const comp = names[s.competition_id] || s.competition_name || s.competition_id;

  // A result's headline is its score; everything else's is what it changed.
  const score = isResult
    ? submissionScore(s.new_status, s.new_home, s.new_away) : "";
  // A first report replaces nothing, and "was scheduled" is noise on every
  // row. Only an actual correction earns the words.
  const what = isResult
    ? (s.old_status && s.old_status !== "scheduled"
        ? ` · was ${submissionScore(s.old_status, s.old_home, s.old_away)}` : "")
    : ` · ${fieldChanges(s.old_values, s.new_values)}`;

  // The chip says the channel on a result and the kind on anything else. A
  // reschedule has no channel — it was written by a function that records
  // none — and printing "channel not recorded" against one would read as a
  // gap rather than as a category that does not apply.
  const chip = isResult
    ? { text: s.source === "import"
          ? `${SUBMIT_CHANNELS.import}${s.import_channel
              ? ` · ${IMPORT_CHANNELS[s.import_channel] || s.import_channel}` : ""}`
          : SUBMIT_CHANNELS[s.source] || s.source,
        warn: s.source === "reporter" || s.source === "admin" }
    : { text: CHANGE_KINDS[s.kind] || s.kind, warn: false };

  return `
    <a class="ops-row" href="#/m/${esc(s.public_id)}?from=${encodeURIComponent("ops")}">
      <span class="ops-row-teams">${esc(s.home_name)}
        <span class="ops-row-v">v</span> ${esc(s.away_name)}</span>
      <span class="ops-row-score">${esc(score)}</span>
      <span class="ops-row-meta">${esc(submissionTime(s.changed_at))}
        · ${esc(s.reporter_name || s.changed_by || "not recorded")}
        · ${esc(comp)}${esc(what)}<span class="ops-tag${
          chip.warn ? " is-warn" : ""}">${esc(chip.text)}</span></span>
      ${isResult && s.source_ref ? `<span class="ops-row-meta">${
        esc(s.source_ref.slice(0, 120))}</span>` : ""}
    </a>`;
}

/** The line above the list. Says what the day was, in the numbers that are
 *  actually asked about: how much, by how many people, and how much of it came
 *  off a picture. */
function opsSubmissionsSummary(results, others) {
  if (!results.length && !others.length) return "";
  const people = new Set(results.concat(others)
    .map((r) => r.changed_by).filter(Boolean)).size;
  const imported = results.filter((r) => r.source === "import").length;
  const unknown = results.filter((r) => r.source === "reporter").length;
  const bits = [
    `${results.length} result${results.length === 1 ? "" : "s"}`,
    `${people} reporter${people === 1 ? "" : "s"}`,
  ];
  if (imported) bits.push(`${imported} from an import`);
  if (others.length) bits.push(`${others.length} other change${
    others.length === 1 ? "" : "s"}`);
  return `<p class="rp-hint">${esc(bits.join(" · "))}${unknown
    ? ` · ${unknown} predate${unknown === 1 ? "s" : ""} 0047 and cannot say how`
    : ""}</p>`;
}

function opsSubmissionsPanel(day, rows, names) {
  const nav = (offset, label) => `
    <a class="rp-btn is-quiet" href="#/ops?tab=submitted&day=${
      esc(addDaysIso(day, offset))}">${label}</a>`;
  const results = rows.filter((r) => r.kind === "result");
  const others = rows.filter((r) => r.kind !== "result");
  return `
    <h2 class="rp-group-head">Submitted
      <span class="rp-count">${results.length}</span></h2>
    <form class="rp-form" data-submitted autocomplete="off">
      <label class="rp-label" for="ops-day">Day</label>
      <input class="rp-input rp-date" id="ops-day" type="date" data-day
             value="${esc(day)}">
      <div class="rp-btn-row">
        ${nav(-1, "&larr; Previous day")}
        ${day === catToday() ? ""
          : '<a class="rp-btn is-quiet" href="#/ops?tab=submitted">Today</a>'}
        ${nav(1, "Next day &rarr;")}
      </div>
    </form>
    <p class="rp-hint">Malawi calendar day. A result that was published and
      then corrected appears twice — that is the point of reading the change
      log rather than the match. Re-publishing an unchanged result appears not
      at all, for the same reason.</p>
    ${opsSubmissionsSummary(results, others)}
    ${rows.length === SUBMISSIONS_LIMIT
      ? `<p class="rp-hint is-warn">Showing the first ${SUBMISSIONS_LIMIT}.</p>`
      : ""}
    ${results.map((s) => opsSubmissionRow(s, names)).join("")
      || `<p class="rp-empty">No results were submitted on
            ${esc(formatDate(day))}.</p>`}
    ${others.length ? `
      <h2 class="rp-group-head" style="margin-top:24px">Other changes
        <span class="rp-count">${others.length}</span></h2>
      <p class="rp-hint" style="margin-top:0">The same log, written by the
        other screens: a fixture moved, a ground filled in, the officials
        named. None of those records how it was submitted.</p>
      ${others.map((s) => opsSubmissionRow(s, names)).join("")}` : ""}`;
}

// ── Broken screens (0052) ────────────────────────────────────────────────────
// One row per broken screen, which is what the grouped view returns. #/add
// would have been a single line here — "/add · Cannot read properties of
// undefined (reading 'status') · 340 times · 11 reporters · first seen 5
// September" — and 340 identical rows would have said it no better.

const BROKEN_WINDOW_HOURS = 48;

async function loadOpsErrors() {
  const { data, error } = await supabase.from("ops_portal_errors")
    .select("*")
    .order("last_seen", { ascending: false })
    .limit(100);
  if (error) throw error;
  return data || [];
}

/** How many DISTINCT problems are still happening. The urgent strip counts
 *  this rather than hits, because "340" is the same one screen and would read
 *  as a catastrophe; two is two screens to go and look at. */
const brokenNow = (rows, hours = BROKEN_WINDOW_HOURS) => (rows || []).filter(
  (r) => Date.now() - new Date(r.last_seen).getTime() < hours * 3600 * 1000).length;

function opsErrorRow(r) {
  const when = (iso) => (iso ? new Date(iso).toLocaleString("en-GB",
    { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Blantyre" }) : "—");
  const recent = Date.now() - new Date(r.last_seen).getTime()
                 < BROKEN_WINDOW_HOURS * 3600 * 1000;
  return `
    <details class="rp-sec" ${recent ? "open" : ""}>
      <summary><span class="rp-sec-name">${esc(r.route)}</span>
        <span class="rp-sec-note">${esc(r.message)}</span>
        <span class="rp-sec-count">${r.hits}</span></summary>
      <div class="rp-sec-body">
        <div class="rp-account-row"><span>Reporters affected</span>
          <span>${r.reporters}</span></div>
        <div class="rp-account-row"><span>First seen</span>
          <span>${esc(when(r.first_seen))}</span></div>
        <div class="rp-account-row"><span>Last seen</span>
          <span>${esc(when(r.last_seen))}</span></div>
        ${r.stack ? `<pre class="ops-stack">${esc(r.stack)}</pre>` : ""}
      </div>
    </details>`;
}

// ── Know Your Flames (0067-0068) ─────────────────────────────────────────────
// The quiz's entries and its prize draw, admin only. Every figure comes from
// the database, which holds the answer key and marks each entry itself, so
// this screen and scripts/quiz.py cannot disagree about who got it right. The
// draw is the database's too (admin_draw_quiz): this screen only asks for it
// and shows who came out, and a second draw for an unreachable winner leaves
// everyone already drawn out of the pool. That is the rule on the quiz page.

async function loadOpsQuiz() {
  const [rounds, draws] = await Promise.all([
    supabase.rpc("admin_quiz_rounds"), supabase.rpc("admin_quiz_draws")]);
  if (rounds.error) throw rounds.error;
  if (draws.error) throw draws.error;
  return { rounds: rounds.data || [], draws: draws.data || [] };
}

async function loadOpsQuizEntries(quizId) {
  const { data, error } = await supabase.rpc("admin_quiz_entries", { p_quiz: quizId });
  if (error) throw error;
  return data || [];
}

const quizWhen = (iso) => new Date(iso).toLocaleString("en-GB", {
  weekday: "short", day: "numeric", month: "short", hour: "2-digit",
  minute: "2-digit", timeZone: "Africa/Blantyre" });

/** "Open until …", "Closed …" or "Opens …", on this phone's clock. */
function quizWindow(r) {
  const now = Date.now();
  if (now < new Date(r.opens_at).getTime()) return `Opens ${quizWhen(r.opens_at)}`;
  if (now < new Date(r.closes_at).getTime()) return `Open until ${quizWhen(r.closes_at)} CAT`;
  return `Closed ${quizWhen(r.closes_at)} CAT`;
}

/** A winner's number as two taps: call, and WhatsApp. */
function quizContact(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  return `<a href="tel:${esc(phone)}">${esc(phone)}</a> ·
    <a href="https://wa.me/${esc(digits)}" target="_blank" rel="noopener">WhatsApp</a>`;
}

// Which prize each place in a round's FIRST draw wins, as src/quiz.py's
// prize_rule says ("the first drawn wins…"). A redraw replaces a winner who
// could not be reached, so it takes that winner's prize, whichever it was.
const QUIZ_PRIZES = {
  "flames-egypt-1": ["New Malawi national team jersey", "Football jersey"],
  "flames-egypt-2": ["VIP ticket", "Standard ticket"],
};

function quizDrawHtml(d, first) {
  const prizes = first ? QUIZ_PRIZES[d.quiz_id] || [] : [];
  const winners = (d.winners || []).map((w, i) => `
    <div class="rp-account-row"><span>${i + 1}. ${esc(w.name)}${prizes[i]
      ? `<br><small>${esc(prizes[i])}</small>` : ""}</span>
      <span>${quizContact(w.phone)}${w.email ? `<br>${esc(w.email)}` : ""}</span></div>`).join("");
  return `
    <p class="rp-hint">Drawn ${esc(quizWhen(d.drawn_at))}${d.drawn_by ? ` by ${esc(d.drawn_by)}` : ""}
      from ${d.pool} with every answer right (${d.entries} entries).</p>
    ${first ? "" : '<p class="rp-hint">A replacement: they take the prize of the winner who could not be reached.</p>'}
    ${winners || '<p class="rp-empty">Nobody was left to draw.</p>'}`;
}

function quizRoundHtml(r, draws) {
  const closed = Date.now() >= new Date(r.closes_at).getTime();
  const mine = draws.filter((d) => d.quiz_id === r.quiz_id);
  const correct = r.correct == null
    ? "Can't be marked until the match result is entered in /report"
    : `${r.correct}`;
  let draw = "";
  if (closed && r.answer_key) {
    const n = mine.length ? 1 : 2;
    draw = `<button class="rp-btn" type="button" data-quiz-draw="${esc(r.quiz_id)}"
        data-n="${n}">${mine.length ? "Draw 1 more (a winner could not be reached)"
                                    : "Draw 2 winners"}</button>`;
  } else if (closed) {
    draw = `<p class="rp-hint">The draw opens once the match this round asks
      about has a result in /report.</p>`;
  } else {
    draw = `<p class="rp-hint">The draw opens when the round closes.</p>`;
  }
  return `
    <details class="rp-sec" open>
      <summary><span class="rp-sec-name">${esc(r.title)}</span>
        <span class="rp-sec-note">${esc(quizWindow(r))}</span>
        <span class="rp-sec-count">${r.entries}</span></summary>
      <div class="rp-sec-body">
        <div class="rp-account-row"><span>Entries</span><span>${r.entries}</span></div>
        <div class="rp-account-row"><span>Every answer right</span><span>${esc(correct)}</span></div>
        <div class="rp-account-row"><span>Want updates</span><span>${r.opted_in}</span></div>
        <a class="rp-btn is-ghost" href="#/ops?tab=quiz&quiz=${encodeURIComponent(r.quiz_id)}">See every entry &rarr;</a>
        <button class="rp-btn is-ghost" type="button" data-quiz-csv="${esc(r.quiz_id)}">Download entries (CSV)</button>
        ${draw}
        ${mine.map((d, i) => quizDrawHtml(d, i === mine.length - 1)).join("")}
      </div>
    </details>`;
}

function quizEntryHtml(e) {
  const mark = e.correct == null ? "" : e.correct
    ? '<span class="ops-ok">All right</span>' : '<span class="ops-warn">Not all right</span>';
  const answers = Object.entries(e.answers || {})
    .map(([k, v]) => `${esc(k)}: ${esc(v)}`).join(" · ");
  return `
    <div class="ops-row">
      <span class="ops-row-teams">${esc(e.name)} ${mark}</span>
      <span class="ops-row-meta">${quizContact(e.phone)}${e.email ? ` · ${esc(e.email)}` : ""}
        ${e.opt_in_updates ? " · wants updates" : ""}</span>
      <span class="ops-row-meta">${esc(quizWhen(e.created_at))} · ${answers}</span>
    </div>`;
}

/** A spreadsheet of entries, made on the phone: nothing is uploaded, and the
 *  file goes wherever this browser saves downloads. */
function quizCsv(rows, filename) {
  const keys = [];
  for (const r of rows) {
    for (const k of Object.keys(r.answers || {})) if (!keys.includes(k)) keys.push(k);
  }
  const cell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = [["round", "entered (CAT)", "name", "phone", "email",
    "wants updates", "every answer right", ...keys].map(cell).join(",")];
  for (const r of rows) {
    lines.push([r.quiz_id || "", quizWhen(r.created_at), r.name, r.phone, r.email,
      r.opt_in_updates ? "yes" : "no",
      r.correct == null ? "" : r.correct ? "yes" : "no",
      ...keys.map((k) => (r.answers || {})[k] || "")].map(cell).join(","));
  }
  const url = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ── Bring your friends to the Derby (0072) ───────────────────────────────────
// The referral race beside the quiz it followed: same admins, same private
// numbers. Optional throughout: until 0072 is applied these RPCs do not
// exist, and the quiz tab must still draw.

async function loadOpsReferrals() {
  const campaigns = await supabase.rpc("admin_referral_campaigns");
  if (campaigns.error) throw campaigns.error;
  const campaign = (campaigns.data || [])[0];
  if (!campaign) return null;
  const [referrers, draws] = await Promise.all([
    supabase.rpc("admin_referrers", { p_campaign: campaign.campaign_id }),
    supabase.rpc("admin_referral_draws", { p_campaign: campaign.campaign_id })]);
  if (referrers.error) throw referrers.error;
  if (draws.error) throw draws.error;
  return { campaign, referrers: referrers.data || [], draws: draws.data || [] };
}

const FOLLOW_LABELS = { facebook: "Facebook", whatsapp: "WhatsApp", linkedin: "LinkedIn" };
const followsText = (f) => (f || []).map((x) => FOLLOW_LABELS[x] || x).join(", ");

function referrerHtml(r, campaignId) {
  const extra = r.uncounted ? ` <small>(+${r.uncounted} not counted)</small>` : "";
  return `
    <div class="ops-row">
      <span class="ops-row-teams">${r.counted ? `${r.place}. ` : ""}${esc(r.name)} · ${r.counted}${extra}
        ${r.drawn ? '<span class="ops-ok">Won a ticket</span>' : ""}</span>
      <span class="ops-row-meta">${quizContact(r.phone)}${r.email ? ` · ${esc(r.email)}` : ""}</span>
      <span class="ops-row-meta">Code ${esc(r.code)} · follows ${esc(followsText(r.follows) || "nothing ticked")}
        · <a href="#/ops?tab=quiz&derby=${encodeURIComponent(r.code)}&campaign=${encodeURIComponent(campaignId)}">Who they brought &rarr;</a></span>
    </div>`;
}

function referralDrawHtml(d, first) {
  const winners = (d.winners || []).map((w, i) => `
    <div class="rp-account-row"><span>${i + 1}. ${esc(w.name)}<br><small>VIP ticket · code ${esc(w.code)}</small></span>
      <span>${quizContact(w.phone)}${w.email ? `<br>${esc(w.email)}` : ""}</span></div>`).join("");
  return `
    <p class="rp-hint">Drawn ${esc(quizWhen(d.drawn_at))}${d.drawn_by ? ` by ${esc(d.drawn_by)}` : ""}
      from ${d.pool} with at least ${d.min_referrals} counted.</p>
    ${first ? "" : '<p class="rp-hint">A replacement for a winner who could not be reached.</p>'}
    ${winners || '<p class="rp-empty">Nobody was left to draw.</p>'}`;
}

function referralsHtml({ campaign: c, referrers, draws }) {
  const closed = Date.now() >= new Date(c.closes_at).getTime();
  const counting = referrers.filter((r) => r.counted > 0);
  let draw;
  if (!closed) {
    draw = '<p class="rp-hint">The ticket draw opens when the race closes.</p>';
  } else {
    // The cash winner is a person's decision, made after phoning some of the
    // people they brought; the draw only needs to know whom to leave out.
    const top = counting.filter((r) => !r.drawn);
    const n = draws.length ? 1 : 2;
    draw = `
      <label class="rp-label" for="ref-exclude">Leave out of the draw (the MK50,000 winner)</label>
        <select class="rp-select" id="ref-exclude" data-ref-exclude>
          <option value="">Nobody</option>
          ${top.slice(0, 10).map((r, i) => `<option value="${r.signup_id}"${i === 0 ? " selected" : ""}>${r.place}. ${esc(r.name)} (${r.counted})</option>`).join("")}
        </select>
      <button class="rp-btn" type="button" data-ref-draw="${esc(c.campaign_id)}" data-n="${n}">${
        draws.length ? "Draw 1 more (a winner could not be reached)" : "Draw 2 VIP tickets"}</button>`;
  }
  return `
    <details class="rp-sec" open>
      <summary><span class="rp-sec-name">${esc(c.title)}</span>
        <span class="rp-sec-note">${esc(quizWindow(c))}</span>
        <span class="rp-sec-count">${c.counted}</span></summary>
      <div class="rp-sec-body">
        <p class="rp-hint">Sign-ups from <a href="/derby/" target="_blank" rel="noopener">everyleague.co/derby/</a>.
          A referral counts when a NEW phone number signs up through someone's
          link inside the window, and was not already on the list from the quiz.
          Phone a few of the top referrer's people before paying.</p>
        <p class="rp-hint">The list below is everyone whose link has been used,
          most counted first. Before the race opens nothing counts, so every
          sign-up shows as "not counted" until then.</p>
        <a class="rp-btn is-ghost" href="#/ops?tab=quiz&signups=derby">See every sign-up &rarr;</a>
        <div class="rp-account-row"><span>Sign-ups on /derby/</span><span>${c.signups}</span></div>
        <div class="rp-account-row"><span>Through someone's link</span><span>${c.referred}</span></div>
        <div class="rp-account-row"><span>Counting</span><span>${c.counted}</span></div>
        <div class="rp-account-row"><span>People who brought someone</span><span>${c.referrers}</span></div>
        <div class="rp-account-row"><span>Say they follow</span>
          <span>Facebook ${c.facebook} · WhatsApp ${c.whatsapp} · LinkedIn ${c.linkedin}</span></div>
        <button class="rp-btn is-ghost" type="button" data-ref-csv>Download the race (CSV)</button>
        ${referrers.map((r) => referrerHtml(r, c.campaign_id)).join("")
          || '<p class="rp-empty">Nobody has brought anyone yet.</p>'}
        ${draw}
        ${draws.map((d, i) => referralDrawHtml(d, i === draws.length - 1)).join("")}
      </div>
    </details>`;
}

function csvDownload(header, rows, filename) {
  const cell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = [header.map(cell).join(","), ...rows.map((r) => r.map(cell).join(","))];
  const url = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function wireReferrals(data, params) {
  view.querySelector("[data-ref-csv]")?.addEventListener("click", () => {
    csvDownload(["place", "name", "phone", "email", "code", "counted", "not counted", "follows", "won a ticket"],
      data.referrers.map((r) => [r.place, r.name, r.phone, r.email, r.code, r.counted, r.uncounted,
        followsText(r.follows), r.drawn ? "yes" : "no"]),
      `${data.campaign.campaign_id}-referrers.csv`);
  });
  const btn = view.querySelector("[data-ref-draw]");
  if (!btn) return;
  let armed = null;
  btn.addEventListener("click", async () => {
    const n = Number(btn.dataset.n);
    if (!armed) {
      const label = btn.textContent;
      btn.textContent = `Tap again to draw ${n} at random`;
      armed = setTimeout(() => { armed = null; btn.textContent = label; }, 5000);
      return;
    }
    clearTimeout(armed);
    btn.disabled = true;
    const exclude = view.querySelector("[data-ref-exclude]")?.value;
    const { data: out, error } = await supabase.rpc("admin_draw_referral_tickets", {
      p_campaign: btn.dataset.refDraw, p_count: n, p_min: 3,
      p_exclude: exclude ? [Number(exclude)] : [] });
    if (error) {
      flash(humanError(error), "error");
      btn.disabled = false;
      armed = null;
      return;
    }
    flash(`Drawn ${out.winners.length} from ${out.pool}.`, "ok");
    await renderOps(params);
  });
}

/** Everyone who signed up on /derby/, newest first, and whose link brought
 *  them. admin_update_signups is the subscriber list's own RPC; the race
 *  view only lists people whose link was used, so a sign-up who brought
 *  nobody was findable only by knowing who referred them. */
async function renderOpsDerbySignups(header) {
  const { data, error } = await supabase.rpc("admin_update_signups");
  if (error) throw error;
  const all = data || [];
  const byCode = new Map(all.filter((s) => s.ref_code).map((s) => [s.ref_code, s]));
  const rows = all.filter((s) => s.source === "derby").reverse();
  header(`<a class="rp-btn is-ghost" href="#/ops?tab=quiz">&larr; Quiz</a>
          <h2 class="rp-group-head">Sign-ups on /derby/
            <span class="rp-count">${rows.length}</span></h2>
          <p class="rp-hint">Newest first. Whether a referral counts is on
            the referrer's "Who they brought" list.</p>
          ${rows.map((s) => {
            const via = s.referred_by ? byCode.get(s.referred_by) : null;
            return `
            <div class="ops-row">
              <span class="ops-row-teams">${esc(s.name)}</span>
              <span class="ops-row-meta">${quizContact(s.phone)}${s.email ? ` · ${esc(s.email)}` : ""}</span>
              <span class="ops-row-meta">${esc(quizWhen(s.created_at))} · code ${esc(s.ref_code || "none")}
                · follows ${esc(followsText(s.follows) || "nothing ticked")}
                · ${s.referred_by ? `via ${esc(via ? via.name : "?")} (${esc(s.referred_by)})` : "came on their own"}</span>
            </div>`;
          }).join("") || '<p class="rp-empty">Nobody has signed up yet.</p>'}`);
}

async function renderOpsReferees(code, campaignId, header) {
  const { data, error } = await supabase.rpc("admin_referral_referees",
    { p_campaign: campaignId, p_code: code });
  if (error) throw error;
  const rows = data || [];
  const counted = rows.filter((r) => r.counts).length;
  header(`<a class="rp-btn is-ghost" href="#/ops?tab=quiz">&larr; Quiz</a>
          <h2 class="rp-group-head">Brought by ${esc(code)}
            <span class="rp-count">${counted}</span></h2>
          <p class="rp-hint">Oldest first. Ring two or three and ask whether a
            friend sent them the link. Many sign-ups a minute apart, or numbers
            nobody answers, are worth a closer look.</p>
          ${rows.map((r) => `
            <div class="ops-row">
              <span class="ops-row-teams">${esc(r.name)} ${r.counts
                ? '<span class="ops-ok">Counts</span>'
                : `<span class="ops-warn">Not counted: ${esc(r.reason)}</span>`}</span>
              <span class="ops-row-meta">${quizContact(r.phone)}${r.email ? ` · ${esc(r.email)}` : ""}</span>
              <span class="ops-row-meta">${esc(quizWhen(r.created_at))} · follows ${esc(followsText(r.follows) || "nothing ticked")}${
                r.pred_home != null ? ` · predicts ${r.pred_home}–${r.pred_away}` : ""}</span>
            </div>`).join("") || '<p class="rp-empty">Nobody has signed up through this link.</p>'}`);
}

async function renderOpsQuiz(params, header) {
  if (params.get("signups") === "derby") {
    await renderOpsDerbySignups(header);
    return;
  }
  const derbyCode = params.get("derby");
  if (derbyCode) {
    await renderOpsReferees(derbyCode, params.get("campaign") || "derby-2026", header);
    return;
  }
  const quizId = params.get("quiz");
  if (quizId) {
    const rows = await loadOpsQuizEntries(quizId);
    header(`<a class="rp-btn is-ghost" href="#/ops?tab=quiz">&larr; Quiz</a>
            <h2 class="rp-group-head">${esc(quizId)}
              <span class="rp-count">${rows.length}</span></h2>
            <p class="rp-hint">Newest first. Phone numbers are stored the same
              way however they were typed, so each number appears once.</p>
            ${rows.map(quizEntryHtml).join("")
              || '<p class="rp-empty">No entries yet.</p>'}`);
    return;
  }

  const { rounds, draws } = await loadOpsQuiz();
  let referrals = null;
  try { referrals = await loadOpsReferrals(); } catch (_) { /* 0072 not applied yet */ }
  header(`${referrals ? `<h2 class="rp-group-head">Referral race</h2>${referralsHtml(referrals)}` : ""}
          <h2 class="rp-group-head">Know Your Flames</h2>
          <p class="rp-hint">Entries from <a href="/quiz/" target="_blank"
            rel="noopener">everyleague.co/quiz/</a>. Only administrators can see
            this tab. Treat these numbers as private.</p>
          ${rounds.map((r) => quizRoundHtml(r, draws)).join("")
            || '<p class="rp-empty">No quiz rounds in the database.</p>'}
          <button class="rp-btn is-ghost" type="button" data-quiz-subs>Download
            everyone who wants updates (CSV)</button>`);

  if (referrals) wireReferrals(referrals, params);

  for (const btn of view.querySelectorAll("[data-quiz-csv]")) {
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        const id = btn.dataset.quizCsv;
        const rows = (await loadOpsQuizEntries(id)).map((r) => ({ ...r, quiz_id: id }));
        quizCsv(rows, `${id}-entries.csv`);
      } catch (error) {
        flash(humanError(error), "error");
      } finally {
        btn.disabled = false;
      }
    });
  }

  // One row per person across both rounds and the sign-up box (0071): the
  // subscriber list. A sign-up may have only an email, so it is keyed on
  // whichever it has. The sign-ups are optional: an export must still work
  // if that RPC is not live yet.
  view.querySelector("[data-quiz-subs]")?.addEventListener("click", async (event) => {
    const btn = event.currentTarget;
    btn.disabled = true;
    try {
      const seen = new Map();
      for (const r of rounds) {
        for (const e of await loadOpsQuizEntries(r.quiz_id)) {
          if (e.opt_in_updates && !seen.has(e.phone)) seen.set(e.phone, { ...e, quiz_id: r.quiz_id });
        }
      }
      try {
        const { data, error } = await supabase.rpc("admin_update_signups");
        if (error) throw error;
        const emails = new Set([...seen.values()].map((e) => e.email).filter(Boolean));
        for (const s of data || []) {
          if ((s.phone && seen.has(s.phone)) || (s.email && emails.has(s.email))) continue;
          seen.set(s.phone || s.email, { ...s, quiz_id: s.source === "derby" ? "derby" : "sign-up", opt_in_updates: true });
        }
      } catch (_) { /* the quiz entries alone are still the list */ }
      quizCsv([...seen.values()], "everyleague-subscribers.csv");
    } catch (error) {
      flash(humanError(error), "error");
    } finally {
      btn.disabled = false;
    }
  });

  // Two taps, because a draw cannot be taken back: the first arms the button
  // and says what the second will do.
  for (const btn of view.querySelectorAll("[data-quiz-draw]")) {
    let armed = null;
    btn.addEventListener("click", async () => {
      const n = Number(btn.dataset.n);
      if (!armed) {
        const label = btn.textContent;
        btn.textContent = `Tap again to draw ${n} at random`;
        armed = setTimeout(() => { armed = null; btn.textContent = label; }, 5000);
        return;
      }
      clearTimeout(armed);
      btn.disabled = true;
      const { data, error } = await supabase.rpc("admin_draw_quiz",
        { p_quiz: btn.dataset.quizDraw, p_winners: n });
      if (error) {
        flash(humanError(error), "error");
        btn.disabled = false;
        armed = null;
        return;
      }
      flash(`Drawn ${data.winners.length} from ${data.pool}.`, "ok");
      await renderOps(params);
    });
  }
}

// ── Site freshness panel ─────────────────────────────────────────────────────

function opsSitePanel(fresh) {
  if (fresh.verdict === "unknown") {
    return `<p class="rp-empty">Cannot read <code>/build-info.json</code>.
      A local build writes it; the deployed site publishes it every rebuild.</p>`;
  }
  const { info, state } = fresh;
  const when = (iso) => (iso ? new Date(iso).toLocaleString("en-GB",
    { dateStyle: "medium", timeStyle: "short" }) : "—");
  const verdict = fresh.verdict === "ok"
    ? `<span class="ops-ok">Up to date</span>`
    : `<span class="ops-warn">${fresh.minutes} minutes behind</span>`;
  return `
    <div class="rp-account-row"><span>Status</span><span>${verdict}</span></div>
    <div class="rp-account-row"><span>Site built</span><span>${esc(when(info.built_at))}</span></div>
    <div class="rp-account-row"><span>Data read at</span><span>${esc(when(info.data_read_at))}</span></div>
    <div class="rp-account-row"><span>Commit</span><span>${esc(info.commit || "—")}</span></div>
    <div class="rp-account-row"><span>Newest saved change</span><span>${esc(when(state.newest_match_update))}</span></div>
    <div class="rp-account-row"><span>Changes since that build</span><span>${fresh.since}</span></div>
    <div class="rp-account-row"><span>Rebuild queued</span><span>${state.pending ? "yes" : "no"}</span></div>
    <div class="rp-account-row"><span>Last rebuild asked for</span><span>${esc(when(state.last_dispatched_at))}</span></div>
    <p class="rp-hint">This reports the last <em>successful</em> build. A build
      that fails validation publishes nothing, so a repeated failure shows here
      as growing staleness rather than an error.</p>`;
}

// ── The screen ───────────────────────────────────────────────────────────────

// ── Compare: how each level and category is faring ───────────────────────────
//
// Every other tab on this screen asks "what needs doing". This one asks "how
// are we doing", which is a different question with a different shape: it
// aggregates rather than lists, and the row it draws is a whole competition
// rather than one match.
//
// It exists because the question the reporters asked could not be asked of the
// site at all — is district youth football higher-scoring than the Super
// League, how much women's football are we actually covering, which club has
// the better scoring average. The answer to the first is yes, emphatically
// (3.29 goals a match against 2.11), and none of it was visible anywhere.
//
// THE VIEWS SPAN EVERY SEASON AND SO DOES THIS SCREEN. The Women's Premiership
// is the only women's competition in the dataset and its season is complete,
// so a default of "active season" would open the comparison screen with the
// women's row already missing. Season is a filter here, defaulted to all.
//
// EVERY RATE PRINTS ITS DENOMINATOR. A goals-per-match figure computed over
// four matches looks exactly like one computed over four hundred, and half the
// competitions here have played fewer than fifty. The number under each bar is
// what stops the screen from being confidently wrong.

// The levels, categories and metrics live in league_stats.js, because
// #/graphics?type=leagues draws the same figures as a public board and the two
// must never disagree about what "clean sheet %" means. A metric is a
// numerator, a denominator and a sentence saying what they were; nothing here
// is a rate already computed in SQL.
const COMPARE_LEVELS = ls.LEVELS;
const COMPARE_CATEGORIES = ls.CATEGORIES;
const COMPARE_METRICS = ls.METRICS;
const COMPARE_TEAM_METRICS = ls.TEAM_METRICS;
const COMPARE_MIN_PLAYED = ls.TEAM_MIN_PLAYED;
const compareSum = ls.sum;
const compareRate = ls.rate;

const compareTone = (pct) => (pct >= 90 ? "is-ok" : pct >= 50 ? "is-warn" : "is-bad");

/** The one visualisation on this screen: label, track, figure.
 *
 *  A bar and not a chart, and the whole budget for this tab. The reading width
 *  here is a phone held in one hand at a touchline, where a plotted axis is
 *  unreadable and a table of six columns is worse. A bar answers "which of
 *  these is bigger" at a glance and degrades to a legible row of text if the
 *  CSS never arrives. */
function compareBars(rows) {
  if (!rows.length) return '<p class="rp-empty">Nothing to compare here yet.</p>';
  return `<div class="ops-bars">${rows.map((r) => {
    const share = Math.max(0, Math.min(1, r.share || 0));
    return `<div class="ops-bar-row">
      <span class="ops-bar-label">${esc(r.label)}${
        r.sub ? `<span class="ops-sub">${esc(r.sub)}</span>` : ""}</span>
      <span class="ops-bar-track" aria-hidden="true"><span
        class="ops-bar-fill${r.tone ? ` ${r.tone}` : ""}"
        style="width:${(share * 100).toFixed(1)}%"></span></span>
      <span class="ops-bar-val">${esc(r.text)}</span>
    </div>`;
  }).join("")}</div>`;
}

/** Bars for one grouping (level, category, competition) under one metric.
 *  Percentages are scaled against 100 so two segments are comparable between
 *  screens; everything else is scaled against the largest bar drawn, because
 *  a goals-per-match axis has no natural ceiling. */
function compareMetricBars(groups, metric) {
  const measured = groups.map((g) => ({ ...g, rate: compareRate(g.rows, metric) }));
  const peak = Math.max(...measured.map((g) => (g.rate ? g.rate.value : 0)), 0);
  return compareBars(measured.map((g) => ({
    label: g.label,
    sub: g.rate ? metric.detail(g.rate.num, g.rate.den) : "no matches played yet",
    text: g.rate ? g.rate.text : "—",
    share: g.rate ? (metric.pct ? g.rate.value / 100 : (peak ? g.rate.value / peak : 0)) : 0,
  })));
}

function compareSelect(name, options, value, label) {
  return `<label class="rp-filter">
    <span class="rp-filter-label">${esc(label)}</span>
    <select class="rp-select" data-compare-select="${esc(name)}">
      ${options.map((o) => `<option value="${esc(o.key)}"${
        o.key === value ? " selected" : ""}>${esc(o.label)}</option>`).join("")}
    </select></label>`;
}

function compareChips(name, options, value) {
  return `<div class="rp-chip-row">${options.map((o) => `
    <button class="rp-chip${o.key === value ? " is-on" : ""}" type="button"
            data-compare-chip="${esc(name)}" data-value="${esc(o.key)}"
            aria-pressed="${o.key === value}">${esc(o.label)}</button>`).join("")}</div>`;
}

/** Both views in one round-trip, cached for the session.
 *
 *  Seventeen competition rows and a few hundred team rows is small enough to
 *  hold and regroup in the browser, and holding it is the point: every chip on
 *  this screen then costs nothing on a connection where a round-trip can cost
 *  seconds. Regrouping locally is also what makes emitting counts rather than
 *  rates from Postgres worth anything.
 *
 *  Returns null — not an error — when the views are not there yet. A migration
 *  is a separate deploy from git, so this file can reach a phone first, and an
 *  admin arriving early should get a sentence rather than a broken screen. */
function loadOpsCompare() {
  return once("ops-compare", async () => {
    const [comps, teams] = await Promise.all([
      supabase.from("ops_competition_stats").select("*"),
      supabase.from("ops_team_stats").select("*"),
    ]);
    const missing = [comps.error, teams.error].find(
      (e) => e && (e.code === "42P01" || e.code === "PGRST205"
                   || /ops_competition_stats|ops_team_stats/.test(e.message || "")));
    if (missing) {
      console.warn("[everyleague] compare views unavailable:", missing);
      return null;
    }
    if (comps.error) throw comps.error;
    if (teams.error) throw teams.error;
    return { comps: comps.data || [], teams: teams.data || [] };
  });
}

/** The Compare tab. Local state with history.replaceState rather than a route
 *  per filter, the pattern #/players uses: a chip tap must not scroll the
 *  screen back to the top, and renderOps resets the scroll on every route. The
 *  hash still carries every filter, so a view of one segment stays linkable. */
async function renderOpsCompare(params, header) {
  const [data, accents, allComps] = await Promise.all([
    loadOpsCompare(), competitionAccents(), allCompetitions(),
  ]);
  if (!data) {
    header(`<h2 class="rp-group-head">Compare</h2>
      <p class="rp-empty">The comparison views are not in the database yet.
        Apply migration <code>0039_competition_level.sql</code> and reload.</p>`);
    return;
  }

  const metricKey = (k) => COMPARE_METRICS.find((m) => m.key === k) || COMPARE_METRICS[0];
  const teamMetricKey = (k) =>
    COMPARE_TEAM_METRICS.find((m) => m.key === k) || COMPARE_TEAM_METRICS[0];

  const state = {
    level: COMPARE_LEVELS.some((l) => l.key === params.get("level"))
      ? params.get("level") : "",
    cat: COMPARE_CATEGORIES.some((c) => c.key === params.get("cat"))
      ? params.get("cat") : "",
    season: params.get("season") || "",
    metric: metricKey(params.get("metric")).key,
    tmetric: teamMetricKey(params.get("tmetric")).key,
    min: COMPARE_MIN_PLAYED.includes(Number(params.get("min")))
      ? Number(params.get("min")) : 6,
  };

  const seasons = [...new Set(data.comps.map((r) => r.season_id))].sort().reverse();
  if (state.season && !seasons.includes(state.season)) state.season = "";

  const seasonOptions = [{ key: "", label: "All seasons" }]
    .concat(seasons.map((s) => ({ key: s, label: s })));

  const syncUrl = () => {
    const q = new URLSearchParams({ tab: "compare" });
    if (state.level) q.set("level", state.level);
    if (state.cat) q.set("cat", state.cat);
    if (state.season) q.set("season", state.season);
    if (state.metric !== COMPARE_METRICS[0].key) q.set("metric", state.metric);
    if (state.tmetric !== COMPARE_TEAM_METRICS[0].key) q.set("tmetric", state.tmetric);
    if (state.min !== 6) q.set("min", String(state.min));
    history.replaceState(null, "", `#/ops?${q.toString()}`);
  };

  // "none" is the Unclassified chip: a competition with no level is filtered
  // FOR, never filtered away, so the rows that need a decision are reachable.
  const inScope = (r) =>
    (!state.season || r.season_id === state.season)
    && (!state.level || (r.level || "none") === state.level)
    && (!state.cat || r.category === state.cat);

  header(`<h2 class="rp-group-head">Compare</h2>
    <p class="rp-hint">Every figure below comes from a validated scoreline, so
      it holds for every played match. Anything that depends on a reporter
      having named the scorers is in Coverage at the bottom, with what it is
      missing.</p>
    <p class="rp-hint"><a href="#/graphics?type=leagues">Post these as a graphic
      &rarr;</a></p>
    <div data-compare></div>`);

  const host = view.querySelector("[data-compare]");

  function draw() {
    const rows = data.comps.filter(inScope);
    const metric = metricKey(state.metric);
    const tmetric = teamMetricKey(state.tmetric);
    const played = compareSum(rows, (r) => r.played);
    const gpg = compareRate(rows, COMPARE_METRICS[0]);

    // ── Tiles. "Team entries" and not "teams" because a club that fields a
    //    first team and a reserve side in two competitions is two entries, and
    //    these are per-competition counts with no way to dedupe a club across
    //    them. Saying "teams" would overstate the number of clubs covered.
    const tiles = [
      [rows.length, rows.length === 1 ? "competition" : "competitions"],
      [compareSum(rows, (r) => r.teams), "team entries"],
      [played, "matches played"],
      [compareSum(rows, (r) => r.goals_total), "goals"],
      [gpg ? gpg.text : "—", "goals a match"],
    ].map(([n, label]) => `<span class="ops-urgent-item is-plain">
        <span class="ops-urgent-n">${esc(String(n))}</span>
        <span class="ops-urgent-l">${esc(label)}</span></span>`).join("");

    // ── The two cross-tabs. Only groups that actually have a competition are
    //    drawn, so filtering to Women's does not leave three empty bars.
    const byLevel = COMPARE_LEVELS.filter((l) => l.key)
      .map((l) => ({ label: l.label, rows: rows.filter((r) => (r.level || "none") === l.key) }))
      .filter((g) => g.rows.length);
    const byCat = COMPARE_CATEGORIES.filter((c) => c.key)
      .map((c) => ({ label: c.label, rows: rows.filter((r) => r.category === c.key) }))
      .filter((g) => g.rows.length);

    // ── One bar per competition, sorted by the chosen metric. A competition
    //    with fixtures and no results yet sorts last and says so rather than
    //    scoring zero.
    const compGroups = rows.map((r) => ({
      label: r.competition_name,
      sub: [r.level || "unclassified", r.category,
            seasons.length > 1 ? r.season_id : ""].filter(Boolean).join(" · "),
      rows: [r],
    }));
    const compMeasured = compGroups
      .map((g) => ({ ...g, rate: compareRate(g.rows, metric) }))
      .sort((a, b) => (b.rate ? b.rate.value : -1) - (a.rate ? a.rate.value : -1));
    const compPeak = Math.max(...compMeasured.map((g) => (g.rate ? g.rate.value : 0)), 0);
    const compBars = compareBars(compMeasured.map((g) => ({
      label: g.label,
      sub: g.rate ? `${g.sub} · ${metric.detail(g.rate.num, g.rate.den)}`
                  : `${g.sub} · no matches played yet`,
      text: g.rate ? g.rate.text : "—",
      share: g.rate ? (metric.pct ? g.rate.value / 100
                                  : (compPeak ? g.rate.value / compPeak : 0)) : 0,
    })));

    // ── The leaderboard. Scoped by exactly the same filters, then by matches
    //    played, because an average over two games is not an average.
    const compIds = new Set(rows.map((r) => `${r.competition_id}|${r.season_id}`));
    const teams = data.teams
      .filter((t) => compIds.has(`${t.competition_id}|${t.season_id}`))
      .filter((t) => t.played >= state.min);
    const ranked = teams.slice()
      // asc means "lower is better" (fewest conceded), so it is the ONLY case
      // that sorts ascending. Everything else puts the biggest number first.
      .sort((a, b) => (tmetric.asc ? -1 : 1) * (tmetric.value(b) - tmetric.value(a)))
      .slice(0, 10);
    const teamRows = ranked.map((t, i) => `
      <div class="ops-row">
        <span class="ops-row-teams"><span class="ops-rank">${i + 1}</span>
          ${esc(t.team_name)}</span>
        <span class="ops-row-score">${esc(tmetric.text(t))}</span>
        <span class="ops-row-meta">${esc(t.competition_name)} ·
          ${esc(tmetric.detail(t))}</span>
      </div>`).join("");

    // ── Coverage. The one block where a low bar is a job rather than a fact
    //    about football, so this is the only place a colour means anything.
    const goalsTotal = compareSum(rows, (r) => r.goals_total);
    const coverage = [
      ["Scorers named", compareSum(rows, (r) => r.goal_rows), goalsTotal, "goals"],
      ["Team sheets", compareSum(rows, (r) => r.matches_with_sheet), played, "matches"],
      ["Venues", compareSum(rows, (r) => r.matches_with_venue), played, "matches"],
      ["Sources", compareSum(rows, (r) => r.matches_with_source), played, "matches"],
      ["Confirmed", compareSum(rows, (r) => r.matches_confirmed), played, "matches"],
    ].map(([label, num, den, noun]) => {
      const pct = den ? (100 * num) / den : null;
      return {
        label,
        sub: den ? `${num} of ${den} ${noun}` : `no ${noun} yet`,
        text: pct === null ? "—" : `${Math.round(pct)}%`,
        share: pct === null ? 0 : pct / 100,
        tone: pct === null ? "" : compareTone(pct),
      };
    });

    // ── Unclassified. Only ever rendered when there is something to fix, and
    //    it is fixed here rather than noted here — set_competition_level is
    //    the reason this bucket is a screen and not a warning.
    const unset = data.comps.filter((r) => !r.level)
      .filter((r, i, all) => all.findIndex((x) => x.competition_id === r.competition_id) === i);
    const unsetPanel = unset.length ? `
      <h3 class="rp-group-head">Unclassified
        <span class="rp-count">${unset.length}</span></h3>
      <p class="rp-hint">These are missing a level, so they sit outside the
        comparison above. Setting one takes effect on the next reload.</p>
      ${unset.map((r) => `<div class="ops-glance-row">
         <div class="ops-glance-comp"><span class="ops-comp">${esc(r.competition_name)}</span>
           <span class="ops-sub">${esc(r.competition_id)} · ${esc(r.category)}</span></div>
         <select class="rp-select" data-set-level="${esc(r.competition_id)}">
           <option value="">Not set</option>
           <option value="national">National</option>
           <option value="regional">Regional</option>
           <option value="district">District</option>
         </select></div>`).join("")}` : "";

    // ── Card colours. Unlike Unclassified, this is never a to-do list — no
    //    accent set is the correct steady state for a competition nobody has
    //    branded, not a gap to close — so every competition is listed here,
    //    unconditionally, rather than only the ones with something "wrong".
    const accentPanel = `
      <h3 class="rp-group-head">Card colours</h3>
      <p class="rp-hint">The accent colour #/graphics draws that
        competition's cards in. Optional — an unset competition uses the
        house green.</p>
      ${allComps.map((c) => `<div class="ops-glance-row">
         <div class="ops-glance-comp"><span class="ops-comp">${esc(c.label)}</span>
           <span class="ops-sub">${esc(c.id)}</span></div>
         <span class="rp-accent-control">
           <input type="color" class="rp-accent-input" data-set-accent="${esc(c.id)}"
                  value="${esc(accents[c.id] || graphics.TOKENS.accent)}">
           ${accents[c.id] ? `<button type="button" class="rp-link"
                  data-clear-accent="${esc(c.id)}">Clear</button>` : ""}
         </span></div>`).join("")}`;

    host.innerHTML = `
      ${compareChips("level", COMPARE_LEVELS, state.level)}
      ${compareChips("cat", COMPARE_CATEGORIES, state.cat)}
      ${seasons.length > 1
        ? `<div class="rp-filters">${compareSelect("season", seasonOptions, state.season, "Season")}</div>`
        : ""}

      ${rows.length ? `<div class="ops-urgent">${tiles}</div>` : ""}

      ${!rows.length
        ? '<p class="rp-empty">No competition matches those filters.</p>'
        : !played
          ? '<p class="rp-empty">No matches have been played in this segment yet.</p>'
          : `
      ${byLevel.length > 1 ? `<h3 class="rp-group-head">By level</h3>
        ${compareMetricBars(byLevel, metric)}` : ""}
      ${byCat.length > 1 ? `<h3 class="rp-group-head">By category</h3>
        ${compareMetricBars(byCat, metric)}` : ""}

      <h3 class="rp-group-head">By competition
        <span class="rp-count">${rows.length}</span></h3>
      <div class="rp-filters">${compareSelect("metric", COMPARE_METRICS, state.metric, "Metric")}</div>
      ${compBars}

      <h3 class="rp-group-head">Teams</h3>
      <div class="rp-filters">
        ${compareSelect("tmetric", COMPARE_TEAM_METRICS, state.tmetric, "Ranked by")}
        ${compareSelect("min", COMPARE_MIN_PLAYED.map((n) => ({ key: String(n), label: `${n}+ played` })), String(state.min), "Minimum")}
      </div>
      ${teamRows || `<p class="rp-empty">No team has played ${state.min}
         matches in this segment yet.</p>`}

      <h3 class="rp-group-head">Coverage</h3>
      <p class="rp-hint">What this segment is missing. Goals, results and
        clean sheets above do not depend on any of it — a scorer nobody named
        still counts in the score.</p>
      ${compareBars(coverage)}`}

      ${unsetPanel}
      ${accentPanel}`;
  }

  draw();

  host.addEventListener("click", async (event) => {
    const chip = event.target.closest("[data-compare-chip]");
    if (chip) {
      state[chip.dataset.compareChip] = chip.dataset.value;
      syncUrl();
      draw();
      return;
    }
    const clearBtn = event.target.closest("[data-clear-accent]");
    if (!clearBtn) return;
    const compId = clearBtn.dataset.clearAccent;
    clearBtn.disabled = true;
    try {
      await supabase.rpc("set_competition_accent_color", {
        p_competition_id: compId, p_accent_color: "",
      });
      delete accents[compId];
      invalidateReference();
      flash("Card colour cleared.", "ok");
      draw();
    } catch (error) {
      flash(humanError(error), "error");
      clearBtn.disabled = false;
    }
  });

  host.addEventListener("change", async (event) => {
    const sel = event.target.closest("[data-compare-select]");
    if (sel) {
      const key = sel.dataset.compareSelect;
      state[key] = key === "min" ? Number(sel.value) : sel.value;
      syncUrl();
      draw();
      return;
    }
    const acc = event.target.closest("[data-set-accent]");
    if (acc) {
      const compId = acc.dataset.setAccent;
      acc.disabled = true;
      try {
        await supabase.rpc("set_competition_accent_color", {
          p_competition_id: compId, p_accent_color: acc.value,
        });
        accents[compId] = acc.value;
        // The whole reference cache goes, not just this screen's entry — an
        // accent is on the competition row #/graphics has already cached.
        invalidateReference();
        flash("Card colour saved.", "ok");
        draw();
      } catch (error) {
        flash(humanError(error), "error");
      } finally {
        acc.disabled = false;
      }
      return;
    }
    const lvl = event.target.closest("[data-set-level]");
    if (!lvl) return;
    lvl.disabled = true;
    try {
      await supabase.rpc("set_competition_level", {
        p_competition_id: lvl.dataset.setLevel,
        p_level: lvl.value,
      });
      // The whole reference cache goes, not just this screen's entry: a level
      // is on the competition row several other loaders have already read.
      invalidateReference();
      flash("Level saved. Reload to see it in the comparison.", "ok");
    } catch (error) {
      flash(humanError(error), "error");
    } finally {
      lvl.disabled = false;
    }
  });
}

function opsTabBar(active, comp) {
  const q = comp ? `&comp=${encodeURIComponent(comp)}` : "";
  const tabs = [{ key: "", label: "Overview" }]
    .concat(OPS_TABS, [{ key: "site", label: "Site" }]);
  return `<nav class="ops-tabs">` + tabs.map((t) =>
    `<a class="ops-tab${t.key === active ? " is-on" : ""}"
        href="#/ops${t.key ? `?tab=${t.key}${q}` : ""}">${esc(t.label)}</a>`).join("")
    + `</nav>`;
}

async function renderOps(params) {
  if (!context.isAdmin) {
    h(`<a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
       <p class="rp-empty">Only an administrator can open operations.</p>`);
    return;
  }

  // The overview compares eleven competitions across nine columns; 560px
  // cannot show that. Every other screen keeps the reading width.
  view.classList.add("is-wide");
  // A hash change does not reset the scroll position, so opening a tab from
  // halfway down the overview used to land halfway down the next screen with
  // its heading off-screen. Deliberately NOT done globally in route(): the
  // fixture list depends on keeping its place when a reporter returns from a
  // match they have just published.
  window.scrollTo(0, 0);

  const tab = params.get("tab") || "";
  const comp = params.get("comp") || "";
  const showAll = params.get("all") === "1";
  const round = params.get("round");

  h(`<div class="rp-loading"><span class="rp-spinner" aria-hidden="true"></span>
       <p>Loading operations…</p></div>`);

  try {
    const names = await competitionNames();
    const header = (body) => h(
      `<a class="rp-btn is-quiet" href="#/">&larr; My matches</a>
       <h1 class="rp-greeting">Operations</h1>
       ${opsTabBar(tab, comp)}${body}`);

    // A single round's fixtures, reached from the Fixtures tab.
    if (tab === "round") {
      const rows = await opsRoundFixtures(comp, round);
      header(`<a class="rp-btn is-ghost" href="#/ops?tab=fixtures&comp=${encodeURIComponent(comp)}">&larr; Rounds</a>
              <h2 class="rp-group-head">
                ${esc(names[comp] || comp)} · ${esc(round ? `md${round}` : "unassigned")}
                <span class="rp-count">${rows.length}</span></h2>
              ${rows.map((m) => opsMatchRow(m, names)).join("")
                || '<p class="rp-empty">No fixtures in this round.</p>'}`);
      return;
    }

    if (tab === "compare") {
      await renderOpsCompare(params, header);
      return;
    }

    if (tab === "site") {
      header(opsSitePanel(await loadOpsFreshness()));
      return;
    }

    if (tab === "quiz") {
      await renderOpsQuiz(params, header);
      return;
    }

    if (tab === "errors") {
      const rows = await loadOpsErrors();
      const live = brokenNow(rows);
      header(`<h2 class="rp-group-head">Screens that broke
                <span class="rp-count">${rows.length}</span></h2>
              <p class="rp-hint">Uncaught errors from /report, grouped by screen
                and message. ${live
                  ? `${live} still happening in the last ${BROKEN_WINDOW_HOURS}
                     hours — those are open above.`
                  : "None in the last two days."}</p>
              ${rows.map(opsErrorRow).join("")
                || `<p class="rp-empty">Nothing has thrown. Reports arrive only
                      from signed-in reporters, so a screen that breaks before
                      the login is still invisible here.</p>`}`);
      return;
    }

    if (tab === "crests") {
      const data = await opsCrests();
      if (!data) {
        header(`<p class="rp-empty">Crest coverage comes from
          <code>/build-info.json</code>, which this build has not published.</p>`);
        return;
      }
      const rows = data.rows.map((c) => `
        <a class="ops-row" href="/clubs/${esc(c.club_id)}.html" target="_blank" rel="noopener">
          <span class="ops-row-teams">${esc(c.name)}</span>
          <span class="ops-row-meta">${esc(c.club_id)}${c.tier < 99 ? ` · tier ${c.tier}` : ""}</span>
        </a>`).join("");
      header(`<h2 class="rp-group-head">Clubs without a crest
                <span class="rp-count">${data.rows.length} of ${data.total}</span></h2>
              <p class="rp-hint">Highest tier first. A crest is a file in
                <code>static/logos/clubs/</code> named for the club id or a
                team's legacy code.</p>
              ${rows || '<p class="rp-empty">Every club has a crest.</p>'}`);
      return;
    }

    if (tab === "submitted") {
      // The day lives in the URL, like every other ops narrowing: the back
      // button works, a reload keeps the day, and "what went out on Saturday"
      // is a link an administrator can keep.
      const day = params.get("day") || catToday();
      const rows = await loadOpsSubmissions(day);
      header(opsSubmissionsPanel(day, rows, names));
      view.querySelector("[data-day]")?.addEventListener("change", (event) => {
        const value = event.target.value;
        if (value) location.hash = `#/ops?tab=submitted&day=${value}`;
      });
      return;
    }

    if (tab === "reporters") {
      const activity = await loadOpsReporterActivity();
      const repId = params.get("rep");
      if (repId) {
        const r = activity.find((x) => x.reporter_id === repId);
        header(r ? opsReporterDetail(r, names)
                 : '<p class="rp-empty">Reporter not found.</p>');
        return;
      }
      const rows = activity.map((r) => opsReporterRow(r)).join("");
      header(`<h2 class="rp-group-head">Reporter activity
                <span class="rp-count">${activity.length}</span></h2>
              <p class="rp-hint">Matches reported this season, credited to
                whoever last tapped Publish on each one — not necessarily who
                filed it first.</p>
              <div class="ops-glance">${rows
                || '<p class="rp-empty">No reporters yet.</p>'}</div>`);
      return;
    }

    if (tab === "lineups") {
      const team = params.get("team");
      if (team && comp) {
        const rows = await loadOpsMissingLineups(comp, team);
        const name = rows[0]?.team_name || team;
        header(`<a class="rp-btn is-ghost" href="#/ops?tab=lineups&comp=${encodeURIComponent(comp)}">&larr; All teams</a>
                <h2 class="rp-group-head">${esc(name)} · no team sheet
                  <span class="rp-count">${rows.length}</span></h2>
                <p class="rp-hint">${esc(names[comp] || comp)}, newest first.
                  Open a match, paste the sheet (or use “Fill in from a match
                  report” for a screenshot), save — and “Next missing” takes
                  you straight to the one after it.</p>
                ${rows.map((m) => opsMatchRow(m, names, lineupWalkQuery(comp, team))).join("")
                  || '<p class="rp-empty">Every played match has this team’s sheet.</p>'}`);
        return;
      }
      const teams = await loadOpsTeamLineups();
      header(opsLineupsPanel(
        comp ? teams.filter((t) => t.competition_id === comp) : teams, comp));
      return;
    }

    if (tab === "officials") {
      const comps = await loadOpsCompetitionOfficials();
      if (!comps) {
        header(`<h2 class="rp-group-head">Match officials</h2>
          <p class="rp-empty">The officials views are not in the database yet.
            Apply migration <code>0061_officials_skipped.sql</code> and reload.</p>`);
        return;
      }
      if (comp) {
        const rows = await loadOpsOfficialsMatches(comp);
        const c = comps.find((x) => x.competition_id === comp);
        header(`<a class="rp-btn is-ghost" href="#/ops?tab=officials">&larr; All competitions</a>
                <h2 class="rp-group-head">${esc(names[comp] || comp)} · no officials
                  <span class="rp-count">${rows.length}</span></h2>
                <p class="rp-hint">${c ? `${c.named} of ${c.played} played matches
                  name their officials. ` : ""}Newest first. Open a match and fill
                  in “Officials and coaches” — it leaves this list on the next
                  reload.</p>
                ${rows.map((m) => opsOfficialsRow(m, names)).join("")
                  || '<p class="rp-empty">Every played match names its officials.</p>'}`);
        return;
      }
      header(opsOfficialsPanel(comps, await loadOpsOfficialsMatches(""), names));
      return;
    }

    if (tab === "fixtures") {
      const [{ comps }, rounds] = await Promise.all([
        loadOpsSummary(), opsRounds(comp)]);
      const shown = comp ? comps.filter((c) => c.competition_id === comp) : comps;
      header(`<h2 class="rp-group-head">Rounds and fixture gaps</h2>
              ${opsRoundsPanel(rounds, shown)}`);
      return;
    }

    const meta = opsTab(tab);
    if (meta && meta.flag) {
      const { rows, hidden } = await opsBacklog(meta, comp, showAll);
      const toggle = hidden || showAll
        ? `<p class="rp-hint">${rows.length} outstanding${hidden ? ` · ${hidden} imported rows hidden` : ""}
             — <a href="#/ops?tab=${meta.key}${comp ? `&comp=${encodeURIComponent(comp)}` : ""}${showAll ? "" : "&all=1"}">
             ${showAll ? "hide the import" : "show everything"}</a></p>`
        : "";
      header(`<h2 class="rp-group-head">${esc(meta.head)}
                <span class="rp-count">${rows.length}</span></h2>
              ${toggle}
              ${rows.map((m) => opsMatchRow(m, names)).join("")
                || `<p class="rp-empty">${esc(meta.blank)}</p>`}`);
      return;
    }

    // Overview.
    const [{ totals, comps }, fresh, errors] = await Promise.all([
      loadOpsSummary(), loadOpsFreshness(),
      // Never a reason to lose the overview: a dashboard that will not draw
      // because the broken-screen count would not load is a joke with a long
      // setup.
      loadOpsErrors().catch(() => [])]);
    if (!totals) {
      header('<p class="rp-empty">No active competitions this season.</p>');
      return;
    }
    header(opsUrgent(totals, fresh, brokenNow(errors)) + opsGlance(comps));
  } catch (error) {
    h('<p class="rp-empty">Could not load operations.</p>');
    flash(humanError(error), "error");
  }
}

// ── When a screen breaks (0052) ──────────────────────────────────────────────
// #/add threw a TypeError on every draw for a month and nobody said anything,
// because of HOW it failed rather than how badly: the first draw painted
// "Loading teams…", the throw landed on the second, and the spinner stayed. On
// the connection this app is written for, a spinner that never resolves is not
// a broken screen — it is Tuesday.
//
// So two things, and the second is the one a reporter experiences:
//
//   1. the error is recorded, once per distinct problem per session;
//   2. the spinner is replaced by a sentence saying the screen did not draw,
//      that it is not their connection, and that nothing they saved is gone.
//
// NOTHING HERE MAY THROW. It runs on a page that has already gone wrong, and a
// reporter that can fail turns one broken screen into an outage. Every call is
// inside a try, the RPC's promise is swallowed, and the rules that decide how
// often to send live in error_report.js where they can be tested.

const crashesSeen = new Set();

function reportCrash(reason) {
  try {
    const payload = crash.errorPayload(reason, {
      hash: location.hash,
      userAgent: navigator.userAgent,
    });
    if (!crash.shouldReport(payload, crashesSeen)) return;
    crashesSeen.add(crash.dedupeKey(payload));
    console.error("[everyleague]", payload.route, payload.message);
    // Signed out, offline, or the function not deployed yet: all of them mean
    // the report does not arrive, and none of them is worth a second error.
    supabase?.rpc("record_portal_error", {
      p_route: payload.route,
      p_message: payload.message,
      p_stack: payload.stack,
      p_user_agent: payload.user_agent,
    }).then(() => {}, () => {});
  } catch {
    // Reporting an error must not be a way of causing one.
  }
}

function installCrashReporter() {
  window.addEventListener("error", (event) => reportCrash(event));
  window.addEventListener("unhandledrejection", (event) => reportCrash(event));
}

/** route(), with the failure made visible.
 *
 *  Every render is an async function called from an event listener, so an
 *  exception inside one became an unhandled rejection — recorded now, but
 *  still leaving whatever was on screen when it threw. Which was, for a month,
 *  a spinner. */
async function safeRoute() {
  try {
    await route();
  } catch (error) {
    reportCrash(error);
    const { heading, body } = crash.brokenScreenMessage(
      crash.routeOf(location.hash));
    h(`<h1 class="rp-login-head">${esc(heading)}</h1>
       <p class="rp-empty">${esc(body)}</p>
       <div class="rp-btn-row">
         <button class="rp-btn is-ghost" type="button" data-retry>Try again</button>
         <a class="rp-btn is-quiet" href="#/">My matches</a>
       </div>`);
    view.querySelector("[data-retry]")?.addEventListener("click", () => safeRoute());
  }
}

// ── Router ───────────────────────────────────────────────────────────────────

function parseHash() {
  const raw = location.hash.replace(/^#/, "") || "/";
  const [path, query] = raw.split("?");
  return { path, params: new URLSearchParams(query || "") };
}

async function route() {
  // An error stays put until the reporter does something (see flash), but
  // "something" includes leaving the screen: a failure from the last match
  // must not follow them onto the next one.
  clearFlash();
  // The scorer picker belongs to the screen being left.
  dismissPicker = null;
  // Only /ops widens the column (see main.is-wide), and /ideas widens it
  // further for its columns (main.is-board). Cleared on every route so
  // leaving either cannot strand another screen at the wrong width.
  view.classList.remove("is-wide", "is-board");
  const { path, params } = parseHash();
  const { data: { session } } = await supabase.auth.getSession();

  accountBtn.hidden = !session;
  if (session && context?.reporter) {
    accountBtn.textContent = firstName().slice(0, 1).toUpperCase();
  }

  if (!session) {
    // Remember where they were going so the WhatsApp link still lands on the
    // right match after signing in.
    const next = path.startsWith("/m/") ? `#${path}` : params.get("next");
    renderLogin(next);
    return;
  }

  if (!context) {
    try {
      context = await loadContext();
    } catch (error) {
      h('<p class="rp-empty">Could not load your account.</p>');
      flash(humanError(error), "error");
      return;
    }
    if (context.reporter) {
      accountBtn.textContent = firstName().slice(0, 1).toUpperCase();
    }
  }

  if (path.startsWith("/m/")) return renderMatch(path.slice(3), params);
  // National teams. A separate branch of the router for a separate schema —
  // see the section above for why they are not folded together.
  if (path === "/nt") return renderNTHome(params);
  if (path === "/nt/add") return renderNTAddFixture(params);
  if (path === "/nt/comps") return renderNTCompetitions();
  if (path === "/nt/comp/new") return renderNTNewCompetition();
  if (path.startsWith("/nt/m/")) return renderNTMatch(decodeURIComponent(path.slice(6)));
  if (path.startsWith("/nt/c/")) return renderNTCompetition(decodeURIComponent(path.slice(6)));
  if (path === "/ops") return renderOps(params);
  if (path === "/results") return renderResults(params);
  if (path === "/import") return renderImport(params);
  if (path === "/add") return renderAddFixture(params);
  if (path === "/league/new") return renderNewLeague();
  if (path === "/entries") return renderEntries(params);
  if (path === "/account") return renderAccount();
  if (path === "/players") return renderPlayers(params);
  if (path === "/stats") return renderStats(params);
  if (path === "/teams") return renderTeams(params);
  if (path === "/squad") return renderSquad(params);
  if (path === "/trending") return renderTrending(params);
  if (path === "/ideas") return renderIdeas(params);
  if (path === "/graphics") return renderGraphics(params);
  if (path === "/reporters") return renderReporters();
  if (path === "/login") { location.hash = "#/"; return; }
  return renderHome(params);
}

// ── Boot ─────────────────────────────────────────────────────────────────────

function start() {
  if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY) {
    h(`<p class="rp-empty">This build has no Supabase configuration.
         <code>build.py</code> writes <code>report/config.js</code> from
         SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY.</p>`);
    return;
  }
  supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    auth: {
      // The point of persisting: a reporter opens a WhatsApp link days later
      // and goes straight to the match without signing in again.
      persistSession: true,
      autoRefreshToken: true,
      storageKey: "everyleague-reporter",
    },
  });

  installCrashReporter();

  accountBtn.addEventListener("click", () => { location.hash = "#/account"; });
  document.addEventListener("click", (event) => { dismissPicker?.(event); });
  window.addEventListener("hashchange", safeRoute);
  supabase.auth.onAuthStateChange((event) => {
    if (event === "SIGNED_OUT") { context = null; safeRoute(); }
  });
  // A reporter who walks back into signal should get a working page rather
  // than a stale error.
  window.addEventListener("online", () => { clearFlash(); safeRoute(); });

  safeRoute();
}

start();
