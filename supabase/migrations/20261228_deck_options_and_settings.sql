-- ============================================================================
-- Kioku: Deck Options (Presets), Daily Overrides & User Settings
-- Aligned 1-to-1 with the live Supabase schema. Safe to run multiple times.
-- ============================================================================

begin;

-- ----------------------------------------------------------------------------
-- 1. deck_presets: Anki-compatible preset configuration per user
-- ----------------------------------------------------------------------------
create table if not exists public.deck_presets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  is_default boolean not null default false,

  -- Daily Limits
  new_cards_per_day integer not null default 20
    check (new_cards_per_day >= 0),
  max_reviews_per_day integer not null default 200
    check (max_reviews_per_day >= 0),
  new_cards_ignore_review_limit boolean not null default false,
  limits_start_from_top boolean not null default false,

  -- New Cards (blank = FSRS-7 native short-term scheduling)
  learning_steps text not null default '',
  insertion_order text not null default 'sequential'
    check (insertion_order in ('sequential', 'random')),

  -- Lapses (blank = FSRS-7 native short-term scheduling)
  relearning_steps text not null default '',
  leech_threshold integer not null default 8
    check (leech_threshold >= 0),
  leech_action text not null default 'tag_only'
    check (leech_action in ('tag_only', 'suspend')),

  -- Display Order
  new_gather_order text not null default 'deck'
    check (new_gather_order in (
      'deck',
      'deck_then_random_notes',
      'ascending_position',
      'descending_position',
      'random_notes',
      'random_cards'
    )),
  new_sort_order text not null default 'card_type_then_order_gathered'
    check (new_sort_order in (
      'card_type_then_order_gathered',
      'order_gathered',
      'card_type_then_random',
      'random_note_then_card_type',
      'random'
    )),
  new_review_order text not null default 'mix'
    check (new_review_order in ('mix', 'after_reviews', 'before_reviews')),
  interday_learning_order text not null default 'mix'
    check (interday_learning_order in ('mix', 'after_reviews', 'before_reviews')),
  review_sort_order text not null default 'due_date_then_random'
    check (review_sort_order in (
      'due_date_then_random',
      'due_date_then_deck',
      'deck_then_due_date',
      'ascending_intervals',
      'descending_intervals',
      'relative_overdueness',
      'descending_retrievability',
      'ascending_retrievability'
    )),

  -- FSRS
  desired_retention double precision not null default 0.90
    check (desired_retention >= 0.70 and desired_retention <= 0.99),
  fsrs_params double precision[] null,
  fsrs_search_filter text not null default '',
  reschedule_on_change boolean not null default false,
  check_health_on_optimize boolean not null default true,
  max_interval integer not null default 36500
    check (max_interval >= 1),

  -- Burying
  bury_new_siblings boolean not null default false,
  bury_review_siblings boolean not null default false,
  bury_interday_learning_siblings boolean not null default false,

  -- Audio
  dont_play_audio_automatically boolean not null default false,
  skip_question_on_replay boolean not null default false,

  -- Timers
  max_answer_seconds integer not null default 60
    check (max_answer_seconds >= 1),
  show_timer boolean not null default false,
  stop_timer_on_answer boolean not null default false,

  -- Auto Advance (JSONB)
  auto_advance jsonb not null default '{"questionSeconds":0,"answerSeconds":0,"waitForAudio":true,"questionAction":"show_answer","answerAction":"bury_card"}'::jsonb,

  -- Easy Days (JSONB: 0 = Minimum, 0.5 = Reduced, 1 = Normal)
  easy_days jsonb not null default '{"mon":1,"tue":1,"wed":1,"thu":1,"fri":1,"sat":1,"sun":1}'::jsonb,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists idx_deck_presets_one_default_per_user
  on public.deck_presets (user_id)
  where is_default = true;

create unique index if not exists idx_deck_presets_user_lower_name
  on public.deck_presets (user_id, lower(name));

create index if not exists idx_deck_presets_user_id
  on public.deck_presets (user_id);

alter table public.deck_presets enable row level security;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'deck_presets' and policyname = 'deck_presets_select_own'
  ) then
    create policy deck_presets_select_own on public.deck_presets
      for select using (auth.uid() = user_id);
  end if;

  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'deck_presets' and policyname = 'deck_presets_insert_own'
  ) then
    create policy deck_presets_insert_own on public.deck_presets
      for insert with check (auth.uid() = user_id);
  end if;

  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'deck_presets' and policyname = 'deck_presets_update_own'
  ) then
    create policy deck_presets_update_own on public.deck_presets
      for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
  end if;

  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'deck_presets' and policyname = 'deck_presets_delete_own'
  ) then
    create policy deck_presets_delete_own on public.deck_presets
      for delete using (auth.uid() = user_id);
  end if;
end $$;

-- ----------------------------------------------------------------------------
-- 2. decks: add preset_id and per-deck ("This deck") override columns
-- ----------------------------------------------------------------------------
alter table public.decks
  add column if not exists preset_id uuid null references public.deck_presets(id) on delete set null;

alter table public.decks
  add column if not exists new_limit_override integer null;

alter table public.decks
  add column if not exists review_limit_override integer null;

alter table public.decks
  add column if not exists desired_retention_override double precision null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'decks_new_limit_override_check'
      and conrelid = 'public.decks'::regclass
  ) then
    alter table public.decks
      add constraint decks_new_limit_override_check
      check (new_limit_override is null or new_limit_override >= 0);
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'decks_review_limit_override_check'
      and conrelid = 'public.decks'::regclass
  ) then
    alter table public.decks
      add constraint decks_review_limit_override_check
      check (review_limit_override is null or review_limit_override >= 0);
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'decks_desired_retention_override_check'
      and conrelid = 'public.decks'::regclass
  ) then
    alter table public.decks
      add constraint decks_desired_retention_override_check
      check (
        desired_retention_override is null
        or (desired_retention_override >= 0.70 and desired_retention_override <= 0.99)
      );
  end if;
end $$;

create index if not exists idx_decks_preset_id
  on public.decks (preset_id);

-- Backfill a Default preset for every existing user who has decks
insert into public.deck_presets (user_id, name, is_default)
select distinct d.user_id, 'Default', true
from public.decks d
where not exists (
  select 1 from public.deck_presets p
  where p.user_id = d.user_id and p.is_default = true
)
on conflict do nothing;

-- Attach any decks without a preset_id to their user's Default preset
update public.decks d
set preset_id = p.id
from public.deck_presets p
where p.user_id = d.user_id
  and p.is_default = true
  and d.preset_id is null;

-- Trigger: automatically attach newly inserted decks without preset_id to Default preset
create or replace function public.attach_default_deck_preset()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_default_preset_id uuid;
begin
  if new.preset_id is not null then
    return new;
  end if;

  select id
  into v_default_preset_id
  from public.deck_presets
  where user_id = new.user_id
    and is_default = true
  limit 1;

  if v_default_preset_id is null then
    insert into public.deck_presets (user_id, name, is_default)
    values (new.user_id, 'Default', true)
    on conflict do nothing
    returning id into v_default_preset_id;

    if v_default_preset_id is null then
      select id
      into v_default_preset_id
      from public.deck_presets
      where user_id = new.user_id
        and is_default = true
      limit 1;
    end if;
  end if;

  new.preset_id := v_default_preset_id;
  return new;
end;
$$;

drop trigger if exists trg_decks_attach_default_preset on public.decks;
create trigger trg_decks_attach_default_preset
  before insert on public.decks
  for each row
  execute function public.attach_default_deck_preset();

-- ----------------------------------------------------------------------------
-- 3. deck_daily_overrides: "Today only" limit overrides (NO created_at column)
-- ----------------------------------------------------------------------------
create table if not exists public.deck_daily_overrides (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  deck_id uuid not null references public.decks(id) on delete cascade,
  study_date date not null,
  new_limit integer null
    check (new_limit is null or new_limit >= 0),
  review_limit integer null
    check (review_limit is null or review_limit >= 0),
  updated_at timestamptz not null default now(),
  unique (deck_id, study_date)
);

create index if not exists idx_deck_daily_overrides_user_deck_date
  on public.deck_daily_overrides (user_id, deck_id, study_date);

alter table public.deck_daily_overrides enable row level security;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'deck_daily_overrides' and policyname = 'deck_daily_overrides_select_own'
  ) then
    create policy deck_daily_overrides_select_own on public.deck_daily_overrides
      for select using (auth.uid() = user_id);
  end if;

  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'deck_daily_overrides' and policyname = 'deck_daily_overrides_insert_own'
  ) then
    create policy deck_daily_overrides_insert_own on public.deck_daily_overrides
      for insert with check (auth.uid() = user_id);
  end if;

  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'deck_daily_overrides' and policyname = 'deck_daily_overrides_update_own'
  ) then
    create policy deck_daily_overrides_update_own on public.deck_daily_overrides
      for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
  end if;

  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'deck_daily_overrides' and policyname = 'deck_daily_overrides_delete_own'
  ) then
    create policy deck_daily_overrides_delete_own on public.deck_daily_overrides
      for delete using (auth.uid() = user_id);
  end if;
end $$;

-- ----------------------------------------------------------------------------
-- 4. cards: add buried_until_date for sibling burying
-- ----------------------------------------------------------------------------
alter table public.cards
  add column if not exists buried_until_date date null;

-- ----------------------------------------------------------------------------
-- 5. user_settings: global per-user preferences (NO created_at column)
-- ----------------------------------------------------------------------------
create table if not exists public.user_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  simple_grading_mode boolean not null default false,
  updated_at timestamptz not null default now()
);

alter table public.user_settings enable row level security;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'user_settings' and policyname = 'user_settings_select_own'
  ) then
    create policy user_settings_select_own on public.user_settings
      for select using (auth.uid() = user_id);
  end if;

  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'user_settings' and policyname = 'user_settings_insert_own'
  ) then
    create policy user_settings_insert_own on public.user_settings
      for insert with check (auth.uid() = user_id);
  end if;

  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'user_settings' and policyname = 'user_settings_update_own'
  ) then
    create policy user_settings_update_own on public.user_settings
      for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
  end if;

  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'user_settings' and policyname = 'user_settings_delete_own'
  ) then
    create policy user_settings_delete_own on public.user_settings
      for delete using (auth.uid() = user_id);
  end if;
end $$;

commit;
