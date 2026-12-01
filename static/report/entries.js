/* Who a pasted team name is, when a competition gains teams (0076).
 *
 * WHY THIS FILE EXISTS. The Presidential FA Cup's 83 non-Premiership teams
 * arrive a graphic at a time, from leagues the site mostly does not cover,
 * and the graphic's spelling is not the database's: "Michigan FC" is the club
 * Michigan Select, "Neno Young Soccer" is Neno Young Giants, "Lunzu
 * Soundowns" is a typo for Lunzu Sundowns. create_league only ever reused a
 * club on an exact name, so every one of those would have become a second
 * club — and a duplicate club splits a history permanently (0046).
 *
 * So the database never matches names here (add_competition_teams is told
 * exactly what each row is), and this file only RANKS: which teams the
 * printed name could be, for a person to choose between. Plain functions
 * over plain objects, importing nothing, so `node --test` can ask them.
 *
 * NOTHING IS CHOSEN ON A GUESS. Only an exact name — the team's, its club's
 * or one of its recorded aliases — is pre-selected. "Masters United" sharing
 * a word with Masters FC and Lube Masters FC is offered both and chooses
 * neither: they are three different clubs.
 */

// Carry no identity: half the clubs in the country are "FC", and dropping
// them is what lets "Michigan FC" find "Michigan Select". Deliberately NOT
// "united" or "stars" — Likoma Stars and Likoma FC are different clubs.
const NOISE = new Set(["fc", "afc", "sc", "football", "club", "the", "f", "c"]);

/** "Neno Young Soccer F.C." -> ["neno", "young", "soccer"]. */
export function nameTokens(name) {
  return String(name || "")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((t) => t && !NOISE.has(t));
}

export const nameKey = (name) => nameTokens(name).join(" ");

/** Levenshtein, capped: only "is it within two edits" is ever asked. */
function within(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1,
                        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, cur[j]);
    }
    if (best > max) return false;
    prev = cur;
  }
  return prev[b.length] <= max;
}

/** Two tokens are the same word: equal, or a long word one slip away
 *  ("soundowns"/"sundowns"). Short words must match exactly — "mbo" and
 *  "mzo" are not a typo of each other. */
function sameWord(a, b) {
  if (a === b) return true;
  return a.length >= 5 && b.length >= 5 && within(a, b, a.length >= 8 ? 2 : 1);
}

/** Every name a team answers to: its own, its club's, its aliases. */
function namesOf(team) {
  return [team.display_name, team.club_name, ...(team.aliases || [])]
    .filter(Boolean);
}

/** Candidates for one printed name, best first.
 *
 *  `teams` is every team: {team_id, display_name, club_id, club_name,
 *  gender, age_group, aliases}. `want` is the competition's {gender,
 *  age_group}. A word's weight is how rare it is among all those names, so
 *  sharing "united" counts for little and sharing "michigan" for a lot.
 *
 *  Returns [{team, score, exact, fits}]. `fits` is false for a team of the
 *  wrong gender or age group — Nsuwadzi Queens for a men's cup — which the
 *  screen offers as "a new team of that club" rather than as the team. */
export function teamCandidates(name, teams, want = {}, limit = 6) {
  const words = nameTokens(name);
  if (!words.length) return [];
  const key = words.join(" ");

  const df = new Map();
  for (const team of teams) {
    const seen = new Set(namesOf(team).flatMap(nameTokens));
    seen.forEach((w) => df.set(w, (df.get(w) || 0) + 1));
  }
  const weight = (w) => 1 / Math.log2(2 + (df.get(w) || 0));
  const total = words.reduce((sum, w) => sum + weight(w), 0);

  const out = [];
  for (const team of teams) {
    const names = namesOf(team);
    const exact = names.some((n) => nameKey(n) === key);
    let best = 0;
    for (const n of names) {
      const theirs = nameTokens(n);
      const shared = words.filter((w) => theirs.some((t) => sameWord(w, t)));
      const extra = theirs.filter((t) => !words.some((w) => sameWord(w, t)));
      // What they share, less a little for every word only they have, so
      // "Lunzu Sundowns" beats "Lunzu FC U16" for "Lunzu Soundowns".
      const s = shared.reduce((sum, w) => sum + weight(w), 0) / total
        - 0.05 * extra.length;
      best = Math.max(best, s);
    }
    if (!exact && best < 0.45) continue;
    const fits = (!want.gender || team.gender === want.gender)
      && (!want.age_group || team.age_group === want.age_group);
    out.push({ team, score: exact ? 2 : best, exact, fits });
  }
  out.sort((a, b) => (b.score - a.score) || (b.fits - a.fits)
    || a.team.display_name.localeCompare(b.team.display_name));
  return out.slice(0, limit);
}

/** The choices one printed name is offered, in order.
 *
 *    {kind: "team", team_id, label, club_name}   an existing team that fits
 *    {kind: "club", club_id, label, club_name}   a new team of that club
 *    {kind: "new",  label}                       a new club
 *
 *  A club is offered for a new team only when none of its candidate teams
 *  already fits — Nsuwadzi Queens' club, never Michigan Select's. */
export function choicesFor(name, candidates) {
  const out = [];
  const fitted = new Set(candidates.filter((c) => c.fits)
    .map((c) => c.team.club_id));
  const clubs = new Set();
  for (const c of candidates) {
    if (c.fits) {
      out.push({ kind: "team", team_id: c.team.team_id,
                 label: c.team.display_name, club_name: c.team.club_name || "",
                 exact: c.exact });
    } else if (c.team.club_id && !fitted.has(c.team.club_id)
               && !clubs.has(c.team.club_id)) {
      clubs.add(c.team.club_id);
      out.push({ kind: "club", club_id: c.team.club_id,
                 label: c.team.club_name || c.team.display_name,
                 club_name: c.team.club_name || "", exact: false });
    }
  }
  out.push({ kind: "new", label: String(name || "").trim() });
  return out;
}

/** What is chosen before anyone taps: the one exact fitting team, or a new
 *  club when nothing at all resembles the name. Anything else waits. */
export function defaultChoice(choices) {
  const exact = choices.filter((c) => c.kind === "team" && c.exact);
  if (exact.length === 1) return exact[0];
  if (choices.length === 1 && choices[0].kind === "new") return choices[0];
  return null;
}

/** One row for add_competition_teams, or null while nothing is chosen.
 *  `newName` is the name a new club or team is created under — the printed
 *  one unless the reporter corrected it. */
export function payloadRow(choice, newName, group) {
  if (!choice) return null;
  const base = group == null ? {} : { group: String(group).trim() };
  const name = String(newName || choice.label || "").trim();
  if (choice.kind === "team") return { team_id: choice.team_id, ...base };
  if (choice.kind === "club") return { club_id: choice.club_id, name, ...base };
  if (!name) return null;
  return { name, ...base };
}

/** "Michigan FC" filed on Michigan Select, so the next graphic's spelling
 *  matches on #/import (0046's alias). Only when the printed name says
 *  something the team's own names do not. */
export function aliasWorthFiling(printed, team) {
  const key = nameKey(printed);
  if (!key || !team) return false;
  return !namesOf(team).some((n) => nameKey(n) === key);
}
