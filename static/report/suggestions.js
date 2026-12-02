/* #/trending's Suggested tab — the rules, with no DOM and no network (0077).
 *
 * The build works out homepage cards (src/suggestions.py) and writes them to
 * /report/suggestions.json; an administrator approves one in a tap. What this
 * file decides is everything about that list that could go quietly wrong:
 * which suggestions are still worth offering, which are already on the site,
 * which a sibling's approval has answered (one Player of the Week, not five),
 * and exactly what publish_trending_suggestion is sent.
 *
 * It imports nothing, on purpose — results_grid.js's bargain. The moment this
 * file needs `document` or `supabase`, tests/js/test_suggestions.mjs stops
 * meaning anything.
 */

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep",
                "Oct", "Nov", "Dec"];

/** Has `iso` passed at `now`? A missing or unreadable time has not: hiding a
 *  suggestion over a string nobody typed is the quieter failure. */
export function hasEnded(iso, now) {
  if (!iso) return false;
  const t = Date.parse(iso);
  return Number.isFinite(t) && t <= now.getTime();
}

/** "Thu 3 Dec", in Malawi's calendar whatever the phone's zone — the window
 *  ends at 23:59 CAT and a phone abroad must not call that Friday. */
export function untilLabel(iso) {
  const t = Date.parse(iso || "");
  if (!Number.isFinite(t)) return "";
  const cat = new Date(t + 2 * 3600 * 1000);
  return `${WEEKDAYS[cat.getUTCDay()]} ${cat.getUTCDate()} ${MONTHS[cat.getUTCMonth()]}`;
}

/** Each suggestion with its `state`, in the build's order:
 *
 *    new       offer Publish / Edit first
 *    approved  a card carries its key — `card` is that card
 *    answered  another suggestion in its group was approved (the rest of a
 *              Player of the Week shortlist); not drawn
 *    ended     its window has closed; not drawn
 *
 *  `cards` are trending rows with `suggestion_key`. An approved card stays
 *  approved whatever its status: archiving it is a decision, and offering the
 *  same suggestion again would undo that decision in one tap.
 */
export function classify(items, cards, now) {
  const byKey = new Map();
  (cards || []).forEach((c) => {
    if (c.suggestion_key) byKey.set(c.suggestion_key, c);
  });
  const approvedGroups = new Set(
    (items || []).filter((s) => byKey.has(s.key)).map((s) => s.group || s.key));
  return (items || []).map((s) => {
    const card = byKey.get(s.key) || null;
    let state = "new";
    if (card) state = "approved";
    else if (approvedGroups.has(s.group || s.key)) state = "answered";
    else if (hasEnded(s.live_until, now)) state = "ended";
    return { ...s, state, card };
  });
}

/** How many are waiting for a tap — the tab's count and the home nudge. */
export function pendingCount(items, cards, now) {
  return classify(items, cards, now).filter((s) => s.state === "new").length;
}

/** The arguments publish_trending_suggestion takes.
 *
 *  `edits` is what "Edit first" changed (the same p_* names the editor's
 *  trendingArgs produces); anything it does not name comes from the
 *  suggestion as the build wrote it. The key and the window are NEVER
 *  editable: the key is how the portal knows this card is on the site, and
 *  the window is when it stops being true.
 */
export function publishArgs(s, edits = {}, imagePath = "") {
  const pick = (name, fallback) =>
    Object.prototype.hasOwnProperty.call(edits, name) ? edits[name] : fallback;
  return {
    p_suggestion_key: s.key,
    p_eyebrow: pick("p_eyebrow", s.eyebrow || ""),
    p_headline: pick("p_headline", s.headline || ""),
    p_body: pick("p_body", s.body || ""),
    p_link_url: pick("p_link_url", s.link_url || ""),
    p_link_label: pick("p_link_label", s.link_label || ""),
    p_image_path: pick("p_image_path", imagePath),
    p_image_alt: pick("p_image_alt", imagePath ? s.image_alt || "" : ""),
    p_image_credit: pick("p_image_credit", ""),
    p_live_until: s.live_until || null,
  };
}

/** A live card's window, for the "On the site" tab. */
export function windowNote(card, now) {
  if (!card || !card.live_until) return "";
  return hasEnded(card.live_until, now)
    ? `Ended ${untilLabel(card.live_until)} — no longer on the homepage`
    : `Until ${untilLabel(card.live_until)}`;
}
