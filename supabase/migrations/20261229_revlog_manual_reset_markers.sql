-- ============================================================================
-- Kioku: Anki-Parity Manual Reset Markers in public.revlog
-- Safe to run multiple times (idempotent). Preserves all existing rows & RLS.
--
-- Convention:
-- - Standard reviews: rating in 1..4 (Again/Hard/Good/Easy), review_type = 'review'
-- - Manual Reset markers: rating = 0, review_type = 'manual',
--   fsrs_log carries { type: 'manual', manual_reset: true, rating: 0,
--   scheduled_days: 0, elapsed_days: 0, review_ms: 0, ... }
-- ============================================================================

begin;

-- ----------------------------------------------------------------------------
-- 1. Allow rating = 0 (Manual Reset marker) alongside 1..4 on public.revlog
--    Drops any existing CHECK constraint on `rating` regardless of its name,
--    then adds `revlog_rating_check` with `rating between 0 and 4`.
-- ----------------------------------------------------------------------------
do $$
declare
  v_constraint_name text;
begin
  for v_constraint_name in
    select c.conname
    from pg_constraint c
    where c.conrelid = 'public.revlog'::regclass
      and c.contype = 'c'
      and pg_get_constraintdef(c.oid) ~* '\mrating\M'
  loop
    execute format(
      'alter table public.revlog drop constraint if exists %I',
      v_constraint_name
    );
  end loop;

  alter table public.revlog
    add constraint revlog_rating_check
    check (rating between 0 and 4);
end $$;

-- ----------------------------------------------------------------------------
-- 2. Add `review_type` column ('review' | 'manual') to distinguish manual reset
--    markers cleanly from real FSRS reviews while preserving all existing rows.
-- ----------------------------------------------------------------------------
alter table public.revlog
  add column if not exists review_type text not null default 'review';

update public.revlog
set review_type = case
  when rating = 0 then 'manual'
  else 'review'
end
where review_type is null
   or review_type not in ('review', 'manual')
   or (rating = 0 and review_type <> 'manual');

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'revlog_review_type_check'
      and conrelid = 'public.revlog'::regclass
  ) then
    alter table public.revlog
      add constraint revlog_review_type_check
      check (review_type in ('review', 'manual'));
  end if;
end $$;

-- ----------------------------------------------------------------------------
-- 3. Indexes for chronological per-card FSRS-6 optimization & daily counts
-- ----------------------------------------------------------------------------
create index if not exists idx_revlog_user_card_reviewed_at
  on public.revlog (user_id, card_id, reviewed_at);

create index if not exists idx_revlog_user_reviewed_at_rating
  on public.revlog (user_id, reviewed_at, rating);

commit;
