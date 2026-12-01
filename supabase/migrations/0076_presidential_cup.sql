-- 0076_presidential_cup.sql — a cup that starts before its bracket, and the
-- teams that arrive with it.
--
-- WHAT WAS WRONG. FAM's Presidential FA Cup (2026/27, the first) is 99 teams:
-- the 16 Premiership clubs, and 83 from the National Division, the regional
-- leagues and the district leagues, who play REGIONAL PLAY-OFFS from 28 Nov to
-- 27 Dec for sixteen places — four each from the Northern, Central, Southern
-- and Eastern regions — in a national round of 32. Three things stopped it
-- being entered at all:
--
--   * A cup's round had to be r64..final. The play-offs are none of those,
--     and FAM never numbers them: Chandamale beat Emazwini on 29 Nov and play
--     Karonga Pirates on 6 Dec, and both graphics say only "Northern Region
--     play-offs". So the first fixture was refused by insert_fixture, and a
--     row slipped in any other way failed validate.py check 7 — which deploys
--     nothing for anyone.
--   * create_league is the only thing that mints a team or enters one, and it
--     does both once, at creation, from one pasted list. This competition's
--     teams arrive a graphic at a time, and the Premiership's sixteen join on
--     29 December. It also reuses a club only on an EXACT name: "Michigan FC"
--     beside the club Michigan Select, "Neno Young Soccer" beside Neno Young
--     Giants, would each have become a second club — the one mistake 0046
--     says cannot be repaired by editing a row.
--   * A shootout could not be entered from the portal, only for a national
--     team. Two of the first ten play-offs went to penalties, and the Airtel
--     Top 8's 1-1 quarter-final has sat with no winner since June.
--
-- WHAT THIS DOES.
--
--   insert_fixture             accepts stage 'po' on a cup (0014's body, one
--                              word longer)
--   ops_stage_order            puts 'po' before r64
--   add_competition_teams      admin: enter teams in a competition season,
--                              each one an existing team, a new team of an
--                              existing club, or a new club — chosen, never
--                              matched by name here
--   shootout_problem           check 7's shootout rule, in SQL
--   set_match_shootout         a reporter's write path for home/away pens
--   matches_clear_shootout     a trigger: a score correction that makes a
--                              shootout impossible takes the shootout with it
--
-- 'po' IS ONE STAGE, NOT A NUMBERED ROUND. A numbered round would be the
-- portal's guess about FAM's draw, and a wrong round is worse than none (the
-- Super League archive's matchday rule, scripts/rsssf.py). The bracket starts
-- at the round of 32; the play-offs are the Matches tab's, filed by REGION,
-- which is entries."group" — free text, the label a league cluster already
-- uses, so nothing here is a new concept.
--
-- THE NAME MATCHING STAYS IN THE PORTAL, where a person can see the
-- candidates. add_competition_teams never compares names except to refuse a
-- NEW club whose name an existing club already has: that is a duplicate, and
-- the screen offers the existing one instead.

begin;

-- ── insert_fixture: 'po' on a cup ────────────────────────────────────────────
-- 0014's function, verbatim but for the stage check. Replaced whole because a
-- plpgsql body cannot be patched; create_fixture and create_fixtures call it
-- by name and are unchanged.

create or replace function public.insert_fixture(
  p_competition_id text,
  p_season_id      text,
  p_comp_type      text,
  p_home_team_id   text,
  p_away_team_id   text,
  p_date           date,
  p_kickoff        text,
  p_venue_id       text,
  p_matchday       integer,
  p_stage          text,
  p_source_ref     text
)
returns public.matches
language plpgsql
set search_path = ''
as $$
declare
  v_stage text;
  v_match public.matches;
begin
  -- Two different teams (validate.py check 4).
  if p_home_team_id is null or p_away_team_id is null
     or p_home_team_id = '' or p_away_team_id = '' then
    raise exception 'both teams are required' using errcode = '22023';
  end if;
  if p_home_team_id = p_away_team_id then
    raise exception 'a team cannot play itself' using errcode = '22023';
  end if;

  -- Kickoff matches the column's own constraint, but said in a sentence a
  -- reporter can act on rather than as a check-violation code.
  if p_kickoff is not null and p_kickoff <> ''
     and p_kickoff !~ '^[0-9]{1,2}:[0-9]{2}(:[0-9]{2})?$' then
    raise exception 'kickoff must look like 15:00 (Malawi time)'
      using errcode = '22023';
  end if;

  -- VALIDATE.PY CHECK 6. A mistyped year is one keystroke away and would
  -- otherwise fail every build until someone found it.
  perform public.assert_date_in_season(p_season_id, p_date);

  -- VALIDATE.PY CHECK 3, enforced at the source. A match whose teams are not
  -- entered in the competition+season fails the build, and a failed build
  -- means nothing deploys at all — including everyone else's results.
  if not exists (select 1 from public.entries e
                 where e.competition_id = p_competition_id
                   and e.season_id = p_season_id
                   and e.team_id = p_home_team_id) then
    raise exception 'home team is not entered in this competition this season'
      using errcode = '23503';
  end if;
  if not exists (select 1 from public.entries e
                 where e.competition_id = p_competition_id
                   and e.season_id = p_season_id
                   and e.team_id = p_away_team_id) then
    raise exception 'away team is not entered in this competition this season'
      using errcode = '23503';
  end if;

  if p_venue_id is not null and p_venue_id <> ''
     and not exists (select 1 from public.venues v
                     where v.venue_id = p_venue_id) then
    raise exception 'unknown venue %', p_venue_id using errcode = 'P0002';
  end if;

  -- Stage (validate.py check 7). On a cup it must come from the knockout
  -- vocabulary; on a league it is the free-form md_<n> the matchday implies.
  v_stage := lower(trim(coalesce(p_stage, '')));
  if p_comp_type = 'cup' then
    if v_stage = '' then
      raise exception 'a cup fixture needs a round' using errcode = '22023';
    end if;
    -- 'po' (0076): a regional play-off, before the bracket.
    if v_stage not in ('po', 'r64', 'r32', 'r16', 'qf', 'sf', 'final', '3p') then
      raise exception 'invalid cup round %', v_stage using errcode = '22023';
    end if;
  elsif v_stage = '' and p_matchday is not null then
    v_stage := 'md_' || p_matchday::text;
  end if;

  -- Duplicate guard. Not a constraint on the table — the same two teams
  -- legitimately meet twice in a season, and in a cup replay more than that.
  -- What is almost always a mistake is the SAME fixture entered twice on the
  -- same day, which is what a double-tap on a phone produces — and what
  -- submitting a list twice produces, which is now the likelier way in.
  if p_date is not null and exists (
       select 1 from public.matches m
       where m.competition_id = p_competition_id
         and m.season_id = p_season_id
         and m.home_team_id = p_home_team_id
         and m.away_team_id = p_away_team_id
         and m.date = p_date) then
    raise exception 'that fixture is already in the list for %', p_date
      using errcode = '23505';
  end if;

  insert into public.matches (
    match_id, competition_id, season_id, stage, matchday, date, kickoff,
    venue_id, home_team_id, away_team_id, status, source_type, source_ref,
    confidence)
  values (
    public.next_match_id(p_competition_id, p_season_id),
    p_competition_id, p_season_id, v_stage, p_matchday, p_date,
    coalesce(p_kickoff, ''), nullif(p_venue_id, ''),
    p_home_team_id, p_away_team_id,
    -- No score, by construction: a fixture is a fixture until someone reports
    -- it. source_type records who put the fixture in; the result that lands on
    -- it later overwrites this with its own provenance.
    --
    -- source_ref is where the fixture was READ, and it survives that
    -- overwrite: submit_match_report keeps the existing source_ref when the
    -- reporter does not supply a new one, so the graphic that announced the
    -- match still explains the row if nobody says where the score came from.
    'scheduled', 'reporter', left(trim(coalesce(p_source_ref, '')), 500),
    'unconfirmed')
  returning * into v_match;

  return v_match;
end;
$$;


revoke execute on function public.insert_fixture(text, text, text, text, text,
  date, text, text, integer, text, text) from public, anon, authenticated;


-- ── ops_stage_order ──────────────────────────────────────────────────────────
-- adapt.CUP_STAGE_ORDER in SQL. The play-offs come before every bracket round,
-- so "the next round" on the ops screen is never 'po' once r32 exists.

create or replace function public.ops_stage_order(p_stage text)
returns integer
language sql
immutable
set search_path = ''
as $$
  select case p_stage
           when 'po'  then -1
           when 'r64' then 0 when 'r32' then 1 when 'r16' then 2
           when 'qf'  then 3 when 'sf'  then 4 when '3p'  then 5
           when 'final' then 6
         end
$$;

comment on function public.ops_stage_order(text) is
  'adapt.CUP_STAGE_ORDER in SQL. NULL for anything outside the cup vocabulary.';


-- ── add_competition_teams ────────────────────────────────────────────────────
-- One call, a list of rows, each saying exactly what it is:
--
--   {"team_id": "MW_MICH_M1", "group": "Southern Region"}
--       an existing team. Entered if it is not; its group set if one is sent.
--   {"club_id": "MW_NQ", "name": "Nsuwadzi", "group": "..."}
--       a new team of an existing club: Nsuwadzi Queens' men. The team is
--       <club>_<M|W>1, the competition's gender, first team — create_league's
--       rule. If the club already has that team it is the one entered.
--   {"name": "Chandamale", "group": "Northern Region"}
--       a new club and its first team, unless a club of that name exists, in
--       which case the row is refused and names the club to pick instead.
--
-- Per-row answers, the rest carry on, as submit_match_reports does: one name
-- the reporter got wrong must not lose the eleven they got right.
--
-- ADMIN ONLY, for create_league's reason: minting a club is the one thing
-- in this schema that cannot be undone by editing a row.

create or replace function public.add_competition_teams(
  p_competition_id text,
  p_rows           jsonb,
  p_season_id      text default null
)
returns table (
  idx          integer,
  ok           boolean,
  team_id      text,
  display_name text,
  created      text,
  message      text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_comp    public.competitions;
  v_season  text;
  v_label   text;
  v_row     jsonb;
  v_i       integer := 0;
  v_team    text;
  v_club    text;
  v_name    text;
  v_group   text;
  v_code    text;
  v_n       integer;
  v_created text;
  v_entry   text;
begin
  if (select auth.uid()) is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;
  if not public.is_admin() then
    raise exception 'only an administrator can add teams to a competition'
      using errcode = '42501';
  end if;

  select * into v_comp from public.competitions c
  where c.competition_id = p_competition_id;
  if not found then
    raise exception 'unknown competition %', p_competition_id
      using errcode = 'P0002';
  end if;

  if p_season_id is null then
    select s.season_id into v_season
    from public.seasons s where s.status = 'active' limit 1;
  else
    v_season := p_season_id;
  end if;
  select s.label into v_label from public.seasons s where s.season_id = v_season;
  if v_label is null then
    raise exception 'unknown season %', coalesce(v_season, '(none active)')
      using errcode = 'P0002';
  end if;
  if not exists (select 1 from public.competition_seasons cs
                 where cs.competition_id = p_competition_id
                   and cs.season_id = v_season) then
    raise exception '% has no % season — create it first', v_comp.name, v_label
      using errcode = 'P0002';
  end if;

  if p_rows is null or jsonb_typeof(p_rows) <> 'array'
     or jsonb_array_length(p_rows) = 0 then
    raise exception 'send a list of teams' using errcode = '22023';
  end if;
  if jsonb_array_length(p_rows) > 120 then
    raise exception 'that is more than 120 teams — send them in two goes'
      using errcode = '22023';
  end if;

  for v_row in select value from jsonb_array_elements(p_rows) loop
    v_i := v_i + 1;
    v_team := nullif(trim(coalesce(v_row->>'team_id', '')), '');
    v_club := nullif(trim(coalesce(v_row->>'club_id', '')), '');
    v_name := nullif(trim(coalesce(v_row->>'name', '')), '');
    v_group := case when v_row ? 'group'
                    then left(trim(coalesce(v_row->>'group', '')), 40) end;
    v_created := '';

    begin
      if v_team is not null then
        if not exists (select 1 from public.teams t where t.team_id = v_team) then
          raise exception 'unknown team %', v_team using errcode = 'P0002';
        end if;

      elsif v_club is not null then
        if not exists (select 1 from public.clubs c where c.club_id = v_club) then
          raise exception 'unknown club %', v_club using errcode = 'P0002';
        end if;
        v_team := v_club || '_' || upper(v_comp.gender) || '1';
        if not exists (select 1 from public.teams t where t.team_id = v_team) then
          if v_name is null then
            raise exception 'the new team needs a name' using errcode = '22023';
          end if;
          insert into public.teams
            (team_id, club_id, gender, age_group, squad_level, display_name)
          values (v_team, v_club, v_comp.gender, v_comp.age_group, 1,
                  left(v_name, 80));
          v_created := 'team';
        end if;

      elsif v_name is not null then
        select c.club_id into v_club from public.clubs c
        where upper(c.name) = upper(v_name) limit 1;
        if v_club is not null then
          raise exception 'a club called % already exists (%) — pick it instead',
            v_name, v_club using errcode = '23505';
        end if;
        -- create_league's minting, unchanged: initials, then a counter.
        v_code := public.club_code_from_name(v_name);
        v_club := 'MW_' || v_code;
        v_n := 2;
        while exists (select 1 from public.clubs c where c.club_id = v_club) loop
          v_club := 'MW_' || v_code || v_n::text;
          v_n := v_n + 1;
        end loop;
        insert into public.clubs (club_id, name, short_name, region)
        values (v_club, left(v_name, 80), left(v_name, 80),
                coalesce(v_comp.region, ''));
        v_team := v_club || '_' || upper(v_comp.gender) || '1';
        insert into public.teams
          (team_id, club_id, gender, age_group, squad_level, display_name)
        values (v_team, v_club, v_comp.gender, v_comp.age_group, 1,
                left(v_name, 80));
        v_created := 'club';

      else
        raise exception 'each row needs a team, a club or a name'
          using errcode = '22023';
      end if;

      if exists (select 1 from public.entries e
                 where e.competition_id = p_competition_id
                   and e.season_id = v_season and e.team_id = v_team) then
        if v_group is not null then
          update public.entries e set "group" = v_group
          where e.competition_id = p_competition_id
            and e.season_id = v_season and e.team_id = v_team;
        end if;
      else
        -- create_league's entry_id shape.
        v_entry := p_competition_id || '_' || v_label || '_' ||
                   regexp_replace(v_team, '^' || p_competition_id || '_|^MW_', '');
        insert into public.entries
          (entry_id, competition_id, season_id, team_id, "group", status)
        values (v_entry, p_competition_id, v_season, v_team,
                coalesce(v_group, ''), 'active');
        if v_created = '' then
          v_created := 'entry';
        end if;
      end if;

      return query
        select v_i, true, v_team, t.display_name, v_created, ''::text
        from public.teams t where t.team_id = v_team;
    exception when others then
      -- The row's own savepoint: its club, team and entry go together or not
      -- at all, and the rows around it are untouched.
      return query select v_i, false, coalesce(v_team, ''),
                          coalesce(v_name, ''), ''::text, sqlerrm;
    end;
  end loop;

  update public.competition_seasons cs
  set teams_count = (select count(*) from public.entries e
                     where e.competition_id = p_competition_id
                       and e.season_id = v_season),
      updated_at = now()
  where cs.competition_id = p_competition_id and cs.season_id = v_season;
end;
$$;

comment on function public.add_competition_teams(text, jsonb, text) is
  'Admin only. Enters teams in a competition season, one row each: '
  '{team_id} an existing team, {club_id, name} a new first team of an '
  'existing club, {name} a new club. Optional "group" on any row. Per-row '
  'answers; created is club, team, entry or blank (already entered).';

revoke execute on function public.add_competition_teams(text, jsonb, text)
  from public, anon;
grant execute on function public.add_competition_teams(text, jsonb, text)
  to authenticated;


-- ── shootout_problem ─────────────────────────────────────────────────────────
-- validate.py check 7's shootout rule, for one match, as a sentence — or NULL
-- when a shootout may stand on it. Legs pair as check 7 pairs them: the same
-- two teams, the same stage, home and away swapped; the later one decides.
-- The pens' own values (a pair, never level) are the table's constraints.

create or replace function public.shootout_problem(p_match public.matches)
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  v_type  text;
  v_other public.matches;
begin
  select c.type into v_type from public.competitions c
  where c.competition_id = p_match.competition_id;
  if v_type is distinct from 'cup' then
    return 'a shootout only happens in a cup';
  end if;
  if p_match.status not in ('played', 'awarded')
     or p_match.home_goals is null or p_match.away_goals is null then
    return 'publish the score before the shootout';
  end if;

  select * into v_other from public.matches m
  where m.competition_id = p_match.competition_id
    and m.season_id = p_match.season_id
    and m.stage = p_match.stage
    and m.home_team_id = p_match.away_team_id
    and m.away_team_id = p_match.home_team_id
    and m.match_id <> p_match.match_id
  order by m.date desc nulls last
  limit 1;

  if not found then
    if p_match.home_goals <> p_match.away_goals then
      return format('the score is %s-%s — a shootout needs a level score',
                    p_match.home_goals, p_match.away_goals);
    end if;
    return null;
  end if;

  if coalesce(v_other.date, '-infinity'::date) > coalesce(p_match.date, '-infinity'::date)
     or (v_other.date is not distinct from p_match.date
         and v_other.match_id > p_match.match_id) then
    return 'this is the first leg — the shootout goes on the second';
  end if;
  if v_other.home_goals is null or v_other.away_goals is null then
    return 'the first leg has no score yet';
  end if;
  if p_match.home_goals + v_other.away_goals
     <> p_match.away_goals + v_other.home_goals then
    return 'the tie is not level on aggregate';
  end if;
  return null;
end;
$$;

revoke execute on function public.shootout_problem(public.matches)
  from public, anon, authenticated;


-- ── set_match_shootout ───────────────────────────────────────────────────────
-- Its own call, not two more arguments on submit_match_report: that function
-- is in every browser in the field and is the path every result takes, and a
-- shootout is two in a hundred results. Both NULL clears it.

create or replace function public.set_match_shootout(
  p_match_id  text,
  p_home_pens integer,
  p_away_pens integer
)
returns setof public.matches
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_reporter text;
  v_match    public.matches;
  v_problem  text;
  v_old      jsonb;
begin
  if (select auth.uid()) is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;
  v_reporter := public.current_reporter_id();
  if v_reporter is null then
    raise exception 'reporter account is inactive or not linked'
      using errcode = '42501';
  end if;

  select * into v_match from public.matches m
  where m.match_id = p_match_id for update;
  if not found then
    raise exception 'match not found' using errcode = 'P0002';
  end if;
  if not public.can_report_match(p_match_id) then
    raise exception 'not assigned to this competition' using errcode = '42501';
  end if;

  if (p_home_pens is null) <> (p_away_pens is null) then
    raise exception 'enter both sides of the shootout' using errcode = '22023';
  end if;
  if p_home_pens is not null then
    if p_home_pens < 0 or p_away_pens < 0
       or p_home_pens > 99 or p_away_pens > 99 then
      raise exception 'penalties must be between 0 and 99' using errcode = '22023';
    end if;
    if p_home_pens = p_away_pens then
      raise exception 'a shootout has a winner — % each cannot be right',
        p_home_pens using errcode = '22023';
    end if;
    v_problem := public.shootout_problem(v_match);
    if v_problem is not null then
      raise exception '%', v_problem using errcode = '22023';
    end if;
  end if;

  if v_match.home_pens is not distinct from p_home_pens
     and v_match.away_pens is not distinct from p_away_pens then
    return next v_match;
    return;
  end if;

  v_old := jsonb_build_object('home_pens', v_match.home_pens,
                              'away_pens', v_match.away_pens);
  update public.matches m
  set home_pens = p_home_pens, away_pens = p_away_pens, updated_at = now()
  where m.match_id = p_match_id
  returning * into v_match;

  -- ops_submissions files this as 'other', its stated home for a writer
  -- added later; the keys say what it was.
  insert into public.match_change_log
    (match_id, changed_by, old_values, new_values, source)
  values (p_match_id, v_reporter, v_old,
          jsonb_build_object('home_pens', p_home_pens, 'away_pens', p_away_pens),
          'single');

  return next v_match;
end;
$$;

comment on function public.set_match_shootout(text, integer, integer) is
  'A cup match''s penalty shootout, for a reporter assigned to it. Both NULL '
  'clears it. Refuses what validate.py check 7 would: not a cup, no score, a '
  'score (or two-legged aggregate) that is not level, a first leg.';

revoke execute on function public.set_match_shootout(text, integer, integer)
  from public, anon;
grant execute on function public.set_match_shootout(text, integer, integer)
  to authenticated;


-- ── matches_clear_shootout ───────────────────────────────────────────────────
-- A 2-2 decided on penalties, corrected to 3-2, still carries its 4-5. That
-- row fails check 7 and a failed check deploys nothing — the outcome every
-- RPC here exists to prevent — so the shootout goes with the score that made
-- it possible. Also on the other leg of a two-legged tie, whose aggregate
-- this score is half of. Only the pens are written, so this cannot re-fire.

create or replace function public.matches_clear_shootout()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.matches m
  set home_pens = null, away_pens = null, updated_at = now()
  where m.home_pens is not null
    and m.competition_id = new.competition_id
    and m.season_id = new.season_id
    and m.stage = new.stage
    and ((m.home_team_id = new.home_team_id and m.away_team_id = new.away_team_id)
      or (m.home_team_id = new.away_team_id and m.away_team_id = new.home_team_id))
    and public.shootout_problem(m) is not null;
  return null;
end;
$$;

revoke execute on function public.matches_clear_shootout()
  from public, anon, authenticated;

drop trigger if exists matches_clear_shootout on public.matches;
create trigger matches_clear_shootout
  after update of home_goals, away_goals, status on public.matches
  for each row
  when (old.home_goals is distinct from new.home_goals
     or old.away_goals is distinct from new.away_goals
     or old.status is distinct from new.status)
  execute function public.matches_clear_shootout();

commit;
