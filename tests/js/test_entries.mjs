/* Who a pasted team name is, when a competition gains teams (0076).
 *
 *     node --test 'tests/js/*.mjs'            (or: npm test)
 *
 * The cases are the Presidential FA Cup's first two graphics against the
 * teams the database already held, and the answers the admin gave for them:
 * Michigan FC IS Michigan Select, Neno Young Soccer IS Neno Young Giants,
 * Masters United is NEITHER Masters FC nor Lube Masters FC, Likoma Stars is
 * not Likoma FC, "Lunzu Soundowns" is a typo, and Nsuwadzi is the men's team
 * of the club whose women are Nsuwadzi Queens.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  aliasWorthFiling, choicesFor, defaultChoice, nameTokens, payloadRow,
  teamCandidates,
} from "../../static/report/entries.js";

const team = (team_id, display_name, club_name, extra = {}) => ({
  team_id, display_name, club_id: team_id.replace(/_[A-Z0-9]+$/, ""),
  club_name, gender: "m", age_group: "senior", aliases: [], ...extra,
});

const TEAMS = [
  team("MW_MICH_M1", "Michigan Select", "Michigan Select"),
  team("MW_NYG_M1", "Neno Young Giants", "Neno Young Giants"),
  team("MW_MFC_M1", "Masters FC", "Masters FC"),
  team("MW_LUMA_M1", "Lube Masters FC", "Lube Masters FC"),
  team("MW_LIKO_M1", "Likoma FC", "Likoma FC"),
  team("MW_LUN_M1", "Lunzu Sundowns", "Lunzu Sundowns"),
  team("MW_U16_LFC", "Lunzu FC U16", "Lunzu FC", { age_group: "u16" }),
  team("MW_NQ_W1", "Nsuwadzi Queens", "Nsuwadzi Queens", { gender: "w" }),
  team("MW_LIKUNI_M1", "Likuni FC", "Likuni FC"),
  team("MW_TB_M1", "The Boyz SFC", "The Boyz SFC"),
  team("MW_GU_M1", "Gada United", "Gada United"),
  team("MW_NU_M1", "Nsanje United", "Nsanje United"),
  team("MW_KU_M1", "Karonga United", "Karonga United"),
  team("MW_BLUE_M1", "Blue Eagles", "Blue Eagles"),
  team("MW_BS_M1", "Blue Spot FC", "Blue Spot FC"),
];
const MEN = { gender: "m", age_group: "senior" };
const ids = (name) => teamCandidates(name, TEAMS, MEN).map((c) => c.team.team_id);
const pick = (name) => {
  const choices = choicesFor(name, teamCandidates(name, TEAMS, MEN));
  return { choices, chosen: defaultChoice(choices) };
};

test("FC and punctuation carry no identity", () => {
  assert.deepEqual(nameTokens("Neno Young Soccer F.C."), ["neno", "young", "soccer"]);
  assert.deepEqual(nameTokens("Michigan FC"), ["michigan"]);
});

test("an exact name is chosen before anyone taps", () => {
  const { chosen } = pick("Likuni FC");
  assert.equal(chosen.team_id, "MW_LIKUNI_M1");
  // FC is noise both ways round.
  assert.equal(pick("Blue Spot").chosen.team_id, "MW_BS_M1");
});

test("Michigan FC is offered Michigan Select, and not chosen for it", () => {
  assert.equal(ids("Michigan FC")[0], "MW_MICH_M1");
  assert.equal(pick("Michigan FC").chosen, null);
});

test("Neno Young Soccer is offered Neno Young Giants first", () => {
  assert.equal(ids("Neno Young Soccer")[0], "MW_NYG_M1");
});

test("a one-letter slip still finds the team", () => {
  assert.equal(ids("Lunzu Soundowns")[0], "MW_LUN_M1");
});

test("Masters United is offered both Masters and chooses neither", () => {
  const found = ids("Masters United");
  assert.ok(found.includes("MW_MFC_M1"));
  assert.ok(found.includes("MW_LUMA_M1"));
  assert.equal(pick("Masters United").chosen, null);
});

test("a common word alone offers nobody", () => {
  // "united" is on half the clubs in the country; "jobela" on none.
  assert.deepEqual(ids("Jobela United"), []);
  const { choices, chosen } = pick("Jobela United");
  assert.deepEqual(choices.map((c) => c.kind), ["new"]);
  assert.equal(chosen.kind, "new");
});

test("a women's team is offered as its club, for a new men's team", () => {
  const { choices, chosen } = pick("Nsuwadzi");
  const club = choices.find((c) => c.kind === "club");
  assert.equal(club.club_id, "MW_NQ");
  assert.ok(!choices.some((c) => c.kind === "team" && c.team_id === "MW_NQ_W1"));
  assert.equal(chosen, null);
});

test("a club whose senior team fits is never offered a second one", () => {
  const { choices } = pick("Lunzu Sundowns");
  assert.equal(choices[0].team_id, "MW_LUN_M1");
  assert.ok(!choices.some((c) => c.kind === "club" && c.club_id === "MW_LUN"));
});

test("an alias counts as an exact name", () => {
  const teams = [team("MW_MICH_M1", "Michigan Select", "Michigan Select",
                      { aliases: ["Michigan FC"] })];
  const choices = choicesFor("Michigan FC", teamCandidates("Michigan FC", teams, MEN));
  assert.equal(defaultChoice(choices).team_id, "MW_MICH_M1");
});

test("each choice becomes exactly the row the RPC expects", () => {
  assert.deepEqual(payloadRow({ kind: "team", team_id: "MW_MICH_M1" }, "", "Southern Region"),
                   { team_id: "MW_MICH_M1", group: "Southern Region" });
  assert.deepEqual(payloadRow({ kind: "club", club_id: "MW_NQ", label: "Nsuwadzi Queens" },
                              "Nsuwadzi", "Southern Region"),
                   { club_id: "MW_NQ", name: "Nsuwadzi", group: "Southern Region" });
  assert.deepEqual(payloadRow({ kind: "new", label: "Chandamale" }, "", "Northern Region"),
                   { name: "Chandamale", group: "Northern Region" });
  // No region typed leaves an existing entry's region alone.
  assert.deepEqual(payloadRow({ kind: "team", team_id: "X" }, "", null), { team_id: "X" });
  assert.equal(payloadRow(null, "x", ""), null);
  assert.equal(payloadRow({ kind: "new", label: "" }, "  ", ""), null);
});

test("the printed name is filed as an alias only when it says something new", () => {
  const mich = TEAMS[0];
  assert.equal(aliasWorthFiling("Michigan FC", mich), true);
  assert.equal(aliasWorthFiling("Michigan Select FC", mich), false);
  assert.equal(aliasWorthFiling("", mich), false);
});
