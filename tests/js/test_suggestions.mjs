/* #/trending's Suggested tab, tested without a browser (0077).
 *
 *     node --test tests/js/            (or: npm test)
 *
 * The questions a suggestion list gets quietly wrong: offering a card that is
 * already on the site, offering four more Players of the Week after one was
 * approved, offering a round-up whose week is over, and sending an edited
 * card with the build's words instead of the admin's.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  classify, pendingCount, publishArgs, hasEnded, untilLabel, windowNote,
} from "../../static/report/suggestions.js";

const NOW = new Date("2026-12-02T10:00:00Z");

const s = (key, over = {}) => ({
  kind: "recap", key, group: key, eyebrow: "Weekend round-up",
  headline: `Headline ${key}`, body: "Body", link_url: "/matches/2026-11-28.html",
  link_label: "All the results", image_url: "https://x/og.png", image_alt: "A card",
  live_until: "2026-12-03T23:59:59+02:00", why: "Because", ...over,
});

const states = (list) => list.map((x) => [x.key, x.state]);

test("a suggestion with a card is approved, whatever the card's status", () => {
  const out = classify([s("recap:a"), s("recap:b")],
    [{ card_id: "MW_TRD_000009", status: "archived", suggestion_key: "recap:a" }], NOW);
  assert.deepEqual(states(out), [["recap:a", "approved"], ["recap:b", "new"]]);
  assert.equal(out[0].card.card_id, "MW_TRD_000009");
});

test("approving one of a shortlist answers the rest", () => {
  const potw = (pid) => s(`potw:2026-11-27:${pid}`, { kind: "potw", group: "potw:2026-11-27" });
  const out = classify([potw("P1"), potw("P2"), potw("P3")],
    [{ card_id: "C", suggestion_key: "potw:2026-11-27:P2" }], NOW);
  assert.deepEqual(states(out), [
    ["potw:2026-11-27:P1", "answered"],
    ["potw:2026-11-27:P2", "approved"],
    ["potw:2026-11-27:P3", "answered"],
  ]);
});

test("a closed window is not offered; an unreadable one still is", () => {
  const out = classify([
    s("old", { live_until: "2026-12-01T23:59:59+02:00" }),
    s("odd", { live_until: "thursday" }),
    s("none", { live_until: "" }),
  ], [], NOW);
  assert.deepEqual(states(out), [["old", "ended"], ["odd", "new"], ["none", "new"]]);
});

test("pendingCount counts only what is waiting for a tap", () => {
  assert.equal(pendingCount([s("a"), s("b"), s("c", { live_until: "2020-01-01T00:00:00Z" })],
    [{ suggestion_key: "a" }], NOW), 1);
  assert.equal(pendingCount(undefined, undefined, NOW), 0);
});

test("publishArgs sends the build's words, the key and the window", () => {
  const a = publishArgs(s("recap:a"), {}, "2026-12/x.jpg");
  assert.deepEqual(a, {
    p_suggestion_key: "recap:a", p_eyebrow: "Weekend round-up",
    p_headline: "Headline recap:a", p_body: "Body",
    p_link_url: "/matches/2026-11-28.html", p_link_label: "All the results",
    p_image_path: "2026-12/x.jpg", p_image_alt: "A card", p_image_credit: "",
    p_live_until: "2026-12-03T23:59:59+02:00",
  });
});

test("an edit wins field by field, even when it empties one", () => {
  const a = publishArgs(s("recap:a"), { p_headline: "Mine", p_body: "" }, "");
  assert.equal(a.p_headline, "Mine");
  assert.equal(a.p_body, "");
  assert.equal(a.p_eyebrow, "Weekend round-up");
  // No photo uploaded, so no description of one.
  assert.equal(a.p_image_alt, "");
});

test("the key and the window cannot be edited", () => {
  const a = publishArgs(s("recap:a"),
    { p_suggestion_key: "other", p_live_until: "2030-01-01" });
  assert.equal(a.p_suggestion_key, "recap:a");
  assert.equal(a.p_live_until, "2026-12-03T23:59:59+02:00");
});

test("labels are Malawi's calendar, not the phone's", () => {
  // 23:59 CAT on Thursday is 21:59 UTC — still Thursday in Lilongwe.
  assert.equal(untilLabel("2026-12-03T23:59:59+02:00"), "Thu 3 Dec");
  assert.equal(untilLabel(""), "");
  assert.equal(hasEnded("2026-12-02T09:59:59Z", NOW), true);
  assert.equal(hasEnded("2026-12-02T10:00:01Z", NOW), false);
});

test("a live card says when it ends, or that it has", () => {
  assert.equal(windowNote({ live_until: "2026-12-03T23:59:59+02:00" }, NOW), "Until Thu 3 Dec");
  assert.equal(windowNote({ live_until: "2026-12-01T23:59:59+02:00" }, NOW),
    "Ended Tue 1 Dec — no longer on the homepage");
  assert.equal(windowNote({ live_until: null }, NOW), "");
});
