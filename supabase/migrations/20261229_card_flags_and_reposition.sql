-- ============================================================================
-- Kioku: Card Flags (0-7) & New Card Queue Position (`new_pos`) Migration
-- Safe to run multiple times (idempotent).
-- Strict Anki parity: `notes` has NO `deck_id`; flags and positions live on `cards`.
-- ============================================================================

begin;

-- ----------------------------------------------------------------------------
-- 1. cards.flag: smallint not null default 0 check (flag between 0 and 7)
--    0=None, 1=Red, 2=Orange, 3=Green, 4=Blue, 5=Pink, 6=Turquoise, 7=Purple
-- ----------------------------------------------------------------------------
alter table public.cards
  add column if not exists flag smallint not null default 0;

update public.cards
set flag = 0
where flag is null or flag < 0 or flag > 7;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'cards_flag_check'
      and conrelid = 'public.cards'::regclass
  ) then
    alter table public.cards
      add constraint cards_flag_check
      check (flag between 0 and 7);
  end if;
end $$;

-- ----------------------------------------------------------------------------
-- 2. cards.new_pos: integer position for New cards queue
--    Backfill existing New cards sequentially per user ordered by created_at ASC, id ASC
-- ----------------------------------------------------------------------------
alter table public.cards
  add column if not exists new_pos integer;

with user_max as (
  select
    user_id,
    coalesce(max(new_pos), -1) as max_pos
  from public.cards
  group by user_id
),
ranked as (
  select
    c.id,
    (coalesce(um.max_pos, -1) + row_number() over (
      partition by c.user_id
      order by c.created_at asc, c.id asc
    ))::integer as seq_pos
  from public.cards c
  left join user_max um on um.user_id = c.user_id
  where c.new_pos is null
    and (
      (c.fsrs_state ->> 'state') = '0'
      or (c.fsrs_state ->> 'scheduleStatus') = 'new'
      or (
        (c.fsrs_state ->> 'state') is null
        and (c.fsrs_state ->> 'scheduleStatus') is null
      )
    )
)
update public.cards c
set new_pos = r.seq_pos
from ranked r
where c.id = r.id;

-- ----------------------------------------------------------------------------
-- 3. Indexes for deck New-queue ordering, max(new_pos) lookup, and flag queries
--    Note: Kioku stores FSRS `state` inside `fsrs_state` JSONB (no separate column).
-- ----------------------------------------------------------------------------
create index if not exists idx_cards_deck_state_new_pos
  on public.cards (deck_id, (fsrs_state ->> 'state'), new_pos);

create index if not exists idx_cards_user_new_pos
  on public.cards (user_id, new_pos)
  where new_pos is not null;

create index if not exists idx_cards_user_flag
  on public.cards (user_id, flag)
  where flag > 0;

commit;
