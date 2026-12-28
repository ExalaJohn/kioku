-- ============================================================================
-- Kioku: Anki Card Types & :: Subdeck Hierarchy Migration
-- Safe to run multiple times (idempotent).
-- ============================================================================

begin;

-- ----------------------------------------------------------------------------
-- 1. note_types: add `kind` and `templates` JSONB, backfill from existing rows
-- ----------------------------------------------------------------------------
alter table public.note_types
  add column if not exists kind text not null default 'standard';

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'note_types_kind_check'
      and conrelid = 'public.note_types'::regclass
  ) then
    alter table public.note_types
      add constraint note_types_kind_check
      check (kind in ('standard', 'cloze'));
  end if;
end $$;

alter table public.note_types
  add column if not exists templates jsonb not null default '[]'::jsonb;

-- Backfill rows whose `templates` is null, not an array, or empty
update public.note_types
set templates = jsonb_build_array(
  jsonb_build_object(
    'id', gen_random_uuid()::text,
    'name', case when kind = 'cloze' then 'Cloze' else 'Card 1' end,
    'ord', 0,
    'qfmt', coalesce(front_template, ''),
    'afmt', coalesce(back_template, ''),
    'deck_override_id', null
  )
)
where templates is null
   or jsonb_typeof(templates) <> 'array'
   or jsonb_array_length(templates) = 0;

-- Normalize any existing template objects to guarantee all required keys
update public.note_types nt
set templates = (
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', coalesce(nullif(elem->>'id', ''), gen_random_uuid()::text),
        'name', coalesce(
          nullif(btrim(elem->>'name'), ''),
          case when nt.kind = 'cloze' then 'Cloze' else 'Card ' || idx::text end
        ),
        'ord', coalesce((elem->>'ord')::int, (idx - 1)::int),
        'qfmt', coalesce(elem->>'qfmt', nt.front_template, ''),
        'afmt', coalesce(elem->>'afmt', nt.back_template, ''),
        'deck_override_id',
          case
            when elem ? 'deck_override_id' and nullif(btrim(elem->>'deck_override_id'), '') is not null
              then to_jsonb(elem->>'deck_override_id')
            else 'null'::jsonb
          end
      )
      order by coalesce((elem->>'ord')::int, (idx - 1)::int), idx
    ),
    '[]'::jsonb
  )
  from jsonb_array_elements(nt.templates) with ordinality as t(elem, idx)
)
where jsonb_typeof(nt.templates) = 'array'
  and jsonb_array_length(nt.templates) > 0;

-- ----------------------------------------------------------------------------
-- 2. notes: enforce NO deck_id column (Anki parity) and ensure `tags` column
-- ----------------------------------------------------------------------------
alter table public.notes
  drop column if exists deck_id;

alter table public.notes
  add column if not exists tags text[] not null default '{}'::text[];

-- ----------------------------------------------------------------------------
-- 3. cards: ensure `ord` column and UNIQUE (note_id, ord)
-- ----------------------------------------------------------------------------
alter table public.cards
  add column if not exists ord integer not null default 0;

update public.cards
set ord = 0
where ord is null;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.cards'::regclass
      and contype = 'u'
      and conname = 'cards_note_id_ord_key'
  ) and not exists (
    select 1
    from pg_indexes
    where schemaname = 'public'
      and tablename = 'cards'
      and indexdef ilike '%unique%'
      and indexdef ilike '%(note_id, ord)%'
  ) then
    alter table public.cards
      add constraint cards_note_id_ord_key unique (note_id, ord);
  end if;
end $$;

create index if not exists idx_decks_user_id_name
  on public.decks (user_id, name);

create index if not exists idx_cards_user_note_ord
  on public.cards (user_id, note_id, ord);

-- ----------------------------------------------------------------------------
-- 4. RPC: delete_card_type_and_reindex
--    Atomically deletes cards for `p_deleted_ord`, decrements `ord > p_deleted_ord`
--    without UNIQUE (note_id, ord) collisions, and updates `note_types.templates`.
-- ----------------------------------------------------------------------------
create or replace function public.delete_card_type_and_reindex(
  p_note_type_id uuid,
  p_deleted_ord int
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_kind text;
  v_templates jsonb;
  v_len int;
  v_deleted_cards int := 0;
  v_new_templates jsonb;
  v_first_qfmt text;
  v_first_afmt text;
begin
  if v_uid is null then
    raise exception 'Not authenticated';
  end if;

  select kind, templates
  into v_kind, v_templates
  from public.note_types
  where id = p_note_type_id
    and user_id = v_uid
  for update;

  if not found then
    raise exception 'Note type not found';
  end if;

  if v_kind = 'cloze' then
    raise exception 'Cloze note types must keep their single template';
  end if;

  if v_templates is null or jsonb_typeof(v_templates) <> 'array' then
    raise exception 'Note type has invalid templates';
  end if;

  v_len := jsonb_array_length(v_templates);
  if v_len <= 1 then
    raise exception 'Cannot delete the last remaining card type';
  end if;

  if p_deleted_ord is null or p_deleted_ord < 0 or p_deleted_ord >= v_len then
    raise exception 'Invalid card type index: %', p_deleted_ord;
  end if;

  -- Delete all cards for this note type with ord = p_deleted_ord
  delete from public.cards c
  using public.notes n
  where c.note_id = n.id
    and n.note_type_id = p_note_type_id
    and c.user_id = v_uid
    and n.user_id = v_uid
    and c.ord = p_deleted_ord;

  get diagnostics v_deleted_cards = row_count;

  -- Two-phase collision-free decrement for cards with ord > p_deleted_ord
  update public.cards c
  set ord = -(c.ord + 1000000),
      updated_at = now()
  from public.notes n
  where c.note_id = n.id
    and n.note_type_id = p_note_type_id
    and c.user_id = v_uid
    and n.user_id = v_uid
    and c.ord > p_deleted_ord;

  update public.cards c
  set ord = (-c.ord) - 1000000 - 1,
      updated_at = now()
  from public.notes n
  where c.note_id = n.id
    and n.note_type_id = p_note_type_id
    and c.user_id = v_uid
    and n.user_id = v_uid
    and c.ord <= -1000000;

  -- Remove deleted template and reindex remaining templates 0..N-2
  with ordered as (
    select
      elem,
      row_number() over (order by coalesce((elem->>'ord')::int, (idx - 1)::int), idx) - 1 as new_ord
    from jsonb_array_elements(v_templates) with ordinality as t(elem, idx)
    where coalesce((elem->>'ord')::int, (idx - 1)::int) <> p_deleted_ord
  )
  select coalesce(
    jsonb_agg(
      jsonb_set(elem, '{ord}', to_jsonb(new_ord::int), true)
      order by new_ord
    ),
    '[]'::jsonb
  )
  into v_new_templates
  from ordered;

  v_first_qfmt := coalesce(v_new_templates->0->>'qfmt', '');
  v_first_afmt := coalesce(v_new_templates->0->>'afmt', '');

  update public.note_types
  set templates = v_new_templates,
      front_template = v_first_qfmt,
      back_template = v_first_afmt
  where id = p_note_type_id
    and user_id = v_uid;

  return jsonb_build_object(
    'deleted_cards', v_deleted_cards,
    'templates', v_new_templates
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 5. RPC: reorder_card_types
--    Atomically remaps `cards.ord` according to `p_old_to_new` (e.g. {"0":1,"1":0})
--    without UNIQUE (note_id, ord) collisions and updates `note_types.templates`.
-- ----------------------------------------------------------------------------
create or replace function public.reorder_card_types(
  p_note_type_id uuid,
  p_old_to_new jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_kind text;
  v_templates jsonb;
  v_len int;
  v_i int;
  v_new_ord int;
  v_seen_new int[] := '{}';
  v_new_templates jsonb;
  v_first_qfmt text;
  v_first_afmt text;
begin
  if v_uid is null then
    raise exception 'Not authenticated';
  end if;

  if p_old_to_new is null or jsonb_typeof(p_old_to_new) <> 'object' then
    raise exception 'Reorder map must be a JSON object';
  end if;

  select kind, templates
  into v_kind, v_templates
  from public.note_types
  where id = p_note_type_id
    and user_id = v_uid
  for update;

  if not found then
    raise exception 'Note type not found';
  end if;

  if v_kind = 'cloze' then
    raise exception 'Cloze note types cannot reorder card types';
  end if;

  v_len := coalesce(jsonb_array_length(v_templates), 0);
  if v_len <= 1 then
    return v_templates;
  end if;

  -- Validate bijection over 0..(v_len - 1)
  for v_i in 0..(v_len - 1) loop
    if not (p_old_to_new ? v_i::text) then
      raise exception 'Missing mapping for card type ord %', v_i;
    end if;

    v_new_ord := (p_old_to_new ->> v_i::text)::int;
    if v_new_ord is null or v_new_ord < 0 or v_new_ord >= v_len then
      raise exception 'Invalid target ord %', v_new_ord;
    end if;

    if v_new_ord = any(v_seen_new) then
      raise exception 'Duplicate target ord % in reorder map', v_new_ord;
    end if;

    v_seen_new := array_append(v_seen_new, v_new_ord);
  end loop;

  -- Two-phase collision-free remap of cards.ord
  update public.cards c
  set ord = -(((p_old_to_new ->> c.ord::text)::int) + 1000000),
      updated_at = now()
  from public.notes n
  where c.note_id = n.id
    and n.note_type_id = p_note_type_id
    and c.user_id = v_uid
    and n.user_id = v_uid
    and p_old_to_new ? c.ord::text;

  update public.cards c
  set ord = (-c.ord) - 1000000,
      updated_at = now()
  from public.notes n
  where c.note_id = n.id
    and n.note_type_id = p_note_type_id
    and c.user_id = v_uid
    and n.user_id = v_uid
    and c.ord <= -1000000;

  -- Remap template ord values and re-order the templates JSONB array
  with remapped as (
    select
      elem,
      (p_old_to_new ->> coalesce((elem->>'ord')::int, (idx - 1)::int)::text)::int as new_ord
    from jsonb_array_elements(v_templates) with ordinality as t(elem, idx)
  )
  select coalesce(
    jsonb_agg(
      jsonb_set(elem, '{ord}', to_jsonb(new_ord), true)
      order by new_ord
    ),
    '[]'::jsonb
  )
  into v_new_templates
  from remapped;

  v_first_qfmt := coalesce(v_new_templates->0->>'qfmt', '');
  v_first_afmt := coalesce(v_new_templates->0->>'afmt', '');

  update public.note_types
  set templates = v_new_templates,
      front_template = v_first_qfmt,
      back_template = v_first_afmt
  where id = p_note_type_id
    and user_id = v_uid;

  return v_new_templates;
end;
$$;

-- ----------------------------------------------------------------------------
-- 6. RPC: rename_deck_subtree
--    Normalizes `p_new_name`, rejects invalid moves & collisions, auto-creates
--    any missing ancestor decks, and atomically renames target + descendants.
-- ----------------------------------------------------------------------------
create or replace function public.rename_deck_subtree(
  p_deck_id uuid,
  p_new_name text
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_raw_segments text[];
  v_clean_segments text[] := '{}';
  v_seg text;
  v_normalized text;
  v_old_name text;
  v_old_prefix text;
  v_old_prefix_len int;
  v_old_name_len int;
  v_ancestor_path text;
  v_existing_ancestor_name text;
  v_final_segments text[] := '{}';
  v_final_new_name text;
  v_i int;
  v_collision boolean := false;
  v_renamed_count int := 0;
  v_desc_count int := 0;
begin
  if v_uid is null then
    raise exception 'Not authenticated';
  end if;

  if p_new_name is null or btrim(p_new_name) = '' then
    raise exception 'Deck name cannot be empty';
  end if;

  -- Split on :: and reject any empty segment (leading/trailing :: or A::::B)
  v_raw_segments := regexp_split_to_array(p_new_name, '::');
  foreach v_seg in array v_raw_segments loop
    if btrim(v_seg) = '' then
      raise exception 'Deck name cannot contain empty segments (e.g. leading/trailing :: or ::::)';
    end if;
    v_clean_segments := array_append(v_clean_segments, btrim(v_seg));
  end loop;

  v_normalized := array_to_string(v_clean_segments, '::');

  -- Lock all decks belonging to this user to prevent concurrent tree races
  perform 1
  from public.decks
  where user_id = v_uid
  for update;

  select name
  into v_old_name
  from public.decks
  where id = p_deck_id
    and user_id = v_uid;

  if not found then
    raise exception 'Deck not found';
  end if;

  if v_normalized = v_old_name then
    return jsonb_build_object(
      'new_name', v_old_name,
      'renamed_count', 0
    );
  end if;

  v_old_name_len := char_length(v_old_name);
  v_old_prefix := v_old_name || '::';
  v_old_prefix_len := char_length(v_old_prefix);

  -- Reject moving a deck into one of its own descendants (exact :: prefix, no LIKE wildcards)
  if char_length(v_normalized) >= v_old_prefix_len
     and left(lower(v_normalized), v_old_prefix_len) = lower(v_old_prefix) then
    raise exception 'Cannot move a deck into itself or one of its own subdecks';
  end if;

  -- Resolve canonical casing for existing ancestor segments & check we don't adopt an invalid path
  v_final_segments := v_clean_segments;
  if array_length(v_clean_segments, 1) > 1 then
    v_ancestor_path := '';
    for v_i in 1..(array_length(v_clean_segments, 1) - 1) loop
      if v_i = 1 then
        v_ancestor_path := v_final_segments[1];
      else
        v_ancestor_path := v_ancestor_path || '::' || v_final_segments[v_i];
      end if;

      select d.name
      into v_existing_ancestor_name
      from public.decks d
      where d.user_id = v_uid
        and lower(d.name) = lower(v_ancestor_path)
      limit 1;

      if found then
        v_ancestor_path := v_existing_ancestor_name;
        v_final_segments := regexp_split_to_array(v_existing_ancestor_name, '::')
          || v_clean_segments[(v_i + 1):array_length(v_clean_segments, 1)];
      end if;
    end loop;
  end if;

  v_final_new_name := array_to_string(v_final_segments, '::');

  -- Check for case-insensitive collisions against any deck OUTSIDE this subtree
  with subtree as (
    select
      id,
      case
        when id = p_deck_id then v_final_new_name
        else v_final_new_name || substr(name, v_old_name_len + 1)
      end as target_name
    from public.decks
    where user_id = v_uid
      and (
        id = p_deck_id
        or left(lower(name), v_old_prefix_len) = lower(v_old_prefix)
      )
  )
  select exists (
    select 1
    from subtree s
    join public.decks other
      on other.user_id = v_uid
     and lower(other.name) = lower(s.target_name)
     and other.id not in (select id from subtree)
  )
  into v_collision;

  if v_collision then
    raise exception 'A deck with that name already exists';
  end if;

  -- Create any missing ancestor decks for the new path
  if array_length(v_final_segments, 1) > 1 then
    v_ancestor_path := '';
    for v_i in 1..(array_length(v_final_segments, 1) - 1) loop
      if v_i = 1 then
        v_ancestor_path := v_final_segments[1];
      else
        v_ancestor_path := v_ancestor_path || '::' || v_final_segments[v_i];
      end if;

      if not exists (
        select 1
        from public.decks
        where user_id = v_uid
          and lower(name) = lower(v_ancestor_path)
      ) then
        insert into public.decks (user_id, name)
        values (v_uid, v_ancestor_path);
      end if;
    end loop;
  end if;

  -- Rename the target deck
  update public.decks
  set name = v_final_new_name
  where id = p_deck_id
    and user_id = v_uid;

  get diagnostics v_renamed_count = row_count;

  -- Rename all descendants in the subtree
  update public.decks
  set name = v_final_new_name || substr(name, v_old_name_len + 1)
  where user_id = v_uid
    and id <> p_deck_id
    and left(lower(name), v_old_prefix_len) = lower(v_old_prefix);

  get diagnostics v_desc_count = row_count;

  return jsonb_build_object(
    'new_name', v_final_new_name,
    'renamed_count', v_renamed_count + v_desc_count
  );
end;
$$;

grant execute on function public.delete_card_type_and_reindex(uuid, int) to authenticated;
grant execute on function public.reorder_card_types(uuid, jsonb) to authenticated;
grant execute on function public.rename_deck_subtree(uuid, text) to authenticated;

commit;
