-- ============================================================================
-- Kioku: FSRS-6 Optimize Suggester tracking columns on public.deck_presets
-- Safe to run multiple times (idempotent).
-- ============================================================================

begin;

alter table public.deck_presets
  add column if not exists fsrs_last_optimized_at timestamptz null;

alter table public.deck_presets
  add column if not exists fsrs_last_optimized_reviews integer null;

alter table public.deck_presets
  add column if not exists fsrs_optimize_dismissed_until timestamptz null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'deck_presets_fsrs_last_optimized_reviews_check'
      and conrelid = 'public.deck_presets'::regclass
  ) then
    alter table public.deck_presets
      add constraint deck_presets_fsrs_last_optimized_reviews_check
      check (
        fsrs_last_optimized_reviews is null
        or fsrs_last_optimized_reviews >= 0
      );
  end if;
end $$;

commit;
