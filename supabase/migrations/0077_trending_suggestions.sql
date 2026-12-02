-- 0077_trending_suggestions.sql — homepage cards the site suggests, and that
-- take themselves down.
--
-- WHAT WAS WRONG. From 19 August to December the first thing on
-- everyleague.co was "Relive the Scorchers' incredible run to the WAFCON
-- Final". Nothing was broken: 0030 did what it promised and made the slot
-- editable without a deploy. But every card still had to be THOUGHT OF and
-- WRITTEN by an administrator, from a blank form, and a slot that needs a
-- person to remember it every weekend is a slot that ages. The one weekend
-- preview anybody ever wrote (MW_TRD_000001, August) is the card a colleague
-- asked for every week: "auto updates on pre and post weekend previews".
--
-- WHAT THIS DOES. The build now works the cards out (src/suggestions.py:
-- the weekend preview, the round-up, the Golden Boot race, upsets, a Player
-- of the Week shortlist) and writes them to /report/suggestions.json. An
-- administrator approves one in a tap from #/trending. Nothing reaches the
-- homepage unapproved: that was the ask, and it is the 0030 bargain kept —
-- writing a card and publishing it are still two decisions, just made by
-- different parties.
--
-- Two columns make that work:
--   * live_until — when a card stops rendering. A round-up is true until
--     Thursday and wrong by the next weekend; "remember to archive it" is the
--     exact chore that left the WAFCON card up for three months. The build
--     drops a card past it (dataset.TrendingCard.is_live_at). The row stays
--     `live`: an expired card is history, and its status still says where it
--     WAS. NULL is every card before this one: up until somebody archives it.
--   * suggestion_key — which suggestion a card was approved from
--     ("recap:2026-11-28", "potw:2026-11-28:CAF_MW_000123"). It is how the
--     portal shows a suggestion as already on the site, and it is UNIQUE, so
--     a double tap on a phone with one bar of signal publishes one card.
--     '' for a card written by hand. Nothing parses it: the portal compares
--     it to the key in the JSON, character for character.
--
-- WHY A NEW FUNCTION, NOT A WIDER save_trending_card. 0031 already paid for
-- changing that signature once (drop, recreate, re-grant, or PostgREST sees
-- two overloads). And approving a suggestion is not "save, then publish":
-- it is one decision, and on a weak connection one round trip. So
-- publish_trending_suggestion calls save_trending_card for every rule about
-- what a card may contain — the headline length, the link scheme — and adds
-- only what is new. 0041's move: one set of rules, two callers.

begin;

alter table public.trending
  add column if not exists live_until timestamptz,
  add column if not exists suggestion_key text not null default ''
    check (length(suggestion_key) <= 120);

comment on column public.trending.live_until is
  'When the card stops rendering on the homepage. NULL = until archived. '
  'Set when a suggestion is approved; the status stays live after it passes.';

comment on column public.trending.suggestion_key is
  'The /report/suggestions.json key this card was approved from, or '''' for '
  'a card written by hand. Unique, so approving twice publishes one card.';

create unique index if not exists trending_suggestion_key_idx
  on public.trending (suggestion_key) where suggestion_key <> '';


-- ── publish_trending_suggestion ──────────────────────────────────────────────
-- Create a card from a suggestion and put it on the site, in one call.
--
-- IDEMPOTENT ON THE KEY. A key already approved returns that card unchanged,
-- whatever its status — the second tap of a double tap, or a second admin
-- approving the same suggestion a minute later. It never overwrites: the
-- first approval may have been edited first, and the second tap has no way to
-- know which words the first person chose.
--
-- An expired window is refused rather than published: a card that would
-- render nowhere is a tap that looks like it worked.

create or replace function public.publish_trending_suggestion(
  p_suggestion_key text,
  p_eyebrow        text default '',
  p_headline       text default '',
  p_body           text default '',
  p_link_url       text default '',
  p_link_label     text default '',
  p_image_path     text default '',
  p_image_alt      text default '',
  p_image_credit   text default '',
  p_live_until     timestamptz default null
)
returns setof public.trending
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_key  text;
  v_card public.trending;
begin
  perform public._trending_admin();

  v_key := btrim(coalesce(p_suggestion_key, ''));
  if v_key = '' then
    raise exception 'a suggestion needs its key' using errcode = '22023';
  end if;
  if length(v_key) > 120 then
    raise exception 'that suggestion key is too long' using errcode = '22023';
  end if;
  if p_live_until is not null and p_live_until <= now() then
    raise exception 'this suggestion has run out — it would not show anywhere'
      using errcode = '22023';
  end if;

  select * into v_card from public.trending t where t.suggestion_key = v_key;
  if found then
    return next v_card;
    return;
  end if;

  -- The block is a subtransaction, so a racing approval that wins the unique
  -- index rolls back THIS card's insert too, and the winner is returned.
  begin
    select * into v_card from public.save_trending_card(
      null, p_eyebrow, p_headline, p_body, p_link_url, p_link_label,
      p_image_path, p_image_alt, p_image_credit);

    update public.trending t
    set status         = 'live',
        published_at   = now(),
        live_until     = p_live_until,
        suggestion_key = v_key,
        updated_at     = now()
    where t.card_id = v_card.card_id
    returning * into v_card;
  exception when unique_violation then
    select * into v_card from public.trending t where t.suggestion_key = v_key;
  end;

  return next v_card;
end;
$$;

comment on function public.publish_trending_suggestion(
    text, text, text, text, text, text, text, text, text, timestamptz) is
  'Approve one /report/suggestions.json card: create it live with its window. '
  'Same content rules as save_trending_card (it calls it). Idempotent on the key.';

-- This project's default privileges grant new functions to anon (0048), so
-- the revoke is explicit.
revoke execute on function public.publish_trending_suggestion(
  text, text, text, text, text, text, text, text, text, timestamptz)
  from public, anon;
grant execute on function public.publish_trending_suggestion(
  text, text, text, text, text, text, text, text, text, timestamptz)
  to authenticated;

commit;
