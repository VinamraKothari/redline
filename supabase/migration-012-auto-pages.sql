-- Redline — migration 012: Auto pages (one page per address, folders from the
-- site's addresses, saved states as tabs, merging pages)
-- Run once in the Supabase SQL editor, after 011. Idempotent: every statement
-- can run again. Only adds — new columns, new tables, new indexes. It changes
-- NO existing row and deletes nothing:
--   * every page gets kind = null, parent_review_id = null, auto_created =
--     false, auto_placed = false, auto_folder_id = null, archived_at = null,
--     merged_into = null —
--     exactly what it is today: a page of its own, where it is now;
--   * every folder gets auto_key = null and keeps its name and place;
--   * every project gets auto_pages = false, so nothing behaves differently
--     until an admin switches it on;
--   * comments, replies, drawings, copy edits, read state, snapshots and
--     previews are not touched at all.
-- The new tables start empty. `page_keys` fills itself as pages are opened or
-- added; saved states from before tabs are turned into tabs by the app, one
-- logged metadata update each (kind and parent_review_id only) — never by
-- this file. The merge functions and their trigger at the end only act when
-- someone merges pages; creating them touches no row.

-- ── Pages: what a row is, and where Auto pages put it ──────────────────────
-- A saved state is a frozen row of its own (so its comments, drawings and copy
-- edits work exactly as on any page) that belongs to a page. `on delete set
-- null`: deleting a page never deletes its states — they become separate pages.
alter table public.reviews add column if not exists parent_review_id text references public.reviews(id) on delete set null;
alter table public.reviews add column if not exists kind text check (kind in ('page', 'state'));
create index if not exists reviews_parent_idx on public.reviews (parent_review_id) where parent_review_id is not null;
-- Added by Auto pages rather than by a person (informational, and the condition
-- for ever being moved automatically).
alter table public.reviews add column if not exists auto_created boolean not null default false;
-- The folder Auto pages filed the page in, and whether the page still sits
-- where Auto pages put it: auto_placed is set only by auto placement and
-- cleared by any other change of the page's folder (a person moving it, a
-- folder deleted around it). Only while it is true may Auto pages move the
-- page into its own section's folder (see lib/pages/place.ts).
alter table public.reviews add column if not exists auto_folder_id text references public.folders(id) on delete set null;
alter table public.reviews add column if not exists auto_placed boolean not null default false;
-- Merging pages (B8) tucks the merged page away instead of deleting it.
alter table public.reviews add column if not exists archived_at timestamptz;
alter table public.reviews add column if not exists merged_into text references public.reviews(id) on delete set null;

-- ── Folders: the address section an auto folder stands for ─────────────────
-- `/shop/rings`, lower case. It stays with the folder when it is renamed or
-- moved, so the next page of that section still lands in it; unique per
-- project, so two reviewers adding pages at once get the same folder.
alter table public.folders add column if not exists auto_key text;
create unique index if not exists folders_auto_key_idx on public.folders (project_id, auto_key) where auto_key is not null;

-- ── Projects: the switch (admins only, enforced by the API) ────────────────
alter table public.projects add column if not exists auto_pages boolean not null default false;

-- ── Which page owns an address ─────────────────────────────────────────────
-- The primary key is the guard that keeps a page from existing twice: two
-- reviewers commenting on a new address at the same moment both try to claim
-- it, and exactly one row wins. 'alias' rows are addresses that redirect to a
-- page (/old-shop → /shop). Removing a row never touches the page.
create table if not exists public.page_keys (
  project_id  text not null references public.projects(id) on delete cascade,
  page_key    text not null,
  review_id   text not null references public.reviews(id) on delete cascade,
  kind        text not null default 'primary' check (kind in ('primary', 'alias')),
  created_at  timestamptz not null default now(),
  primary key (project_id, page_key)
);
create index if not exists page_keys_review_idx on public.page_keys (review_id);

-- ── What Auto pages did to existing pages ──────────────────────────────────
-- One row per saved state turned into a tab (state.adopt), made a tab or a
-- separate page again by someone (state.attach / state.detach), per section
-- page moved into the folder made for its section (page.file), and later per
-- merge. Traceable and reversible; never deleted by the app. `review_id` has
-- no foreign key on purpose: the record outlives the page.
create table if not exists public.page_events (
  id          bigserial primary key,
  project_id  text not null references public.projects(id) on delete cascade,
  review_id   text not null,
  action      text not null,
  actor_id    uuid references public.profiles(id) on delete set null,
  details     jsonb not null default '{}'::jsonb,
  at          timestamptz not null default now()
);
create index if not exists page_events_review_idx on public.page_events (project_id, review_id, at);

-- ── Merges (performed and undone by the functions at the end of this file) ─
-- Each merge records the exact ids it moved, so undo puts back exactly those.
create table if not exists public.page_merges (
  id              text primary key,
  source_id       text not null,
  target_id       text not null,
  source_project  text not null,
  target_project  text not null,
  actor_id        uuid,
  moved           jsonb not null,
  created_at      timestamptz not null default now(),
  undone_at       timestamptz
);

-- API only (service key, which bypasses RLS): no policies, so the anon and
-- authenticated keys can't read or write these tables, like folders.
alter table public.page_keys enable row level security;
alter table public.page_events enable row level security;
alter table public.page_merges enable row level security;

-- ── Merging pages ───────────────────────────────────────────────────────────
-- "Merge into another page…" moves everything on a page (the source) onto
-- another (the target) and tucks the source away under "Merged pages":
-- archived, never deleted, and undone with "Undo merge". Both run as one
-- transaction each, called only by the API with the service key (execute is
-- revoked from everyone else). The API checks who may merge and that the two
-- pages fit; the functions check again, with both rows locked, whatever can
-- change in between, and refuse with `redline:merge:<reason>`.
alter table public.page_merges add column if not exists undone_by uuid;
-- what undo moved back, for the record
alter table public.page_merges add column if not exists undone jsonb;
create index if not exists page_merges_source_idx on public.page_merges (source_project, source_id);
create index if not exists reviews_merged_into_idx on public.reviews (merged_into) where merged_into is not null;

-- Read marks of two copies of a page, per thread the later one wins (an ISO
-- time, or "!" + time for "marked unread"); on a tie the first one stays.
create or replace function public.redline_later_reads(a jsonb, b jsonb) returns jsonb
language sql immutable set search_path = public as $$
  select coalesce(jsonb_object_agg(k, v), '{}'::jsonb)
  from (
    select distinct on (k) k, v
    from (
      select key as k, value as v, 0 as side from jsonb_each(coalesce(a, '{}'::jsonb))
      union all
      select key, value, 1 from jsonb_each(coalesce(b, '{}'::jsonb))
    ) marks
    order by k, ltrim(v #>> '{}', '!') desc, side
  ) latest
$$;

-- A developer comment, as lib/figma/dev.ts#isDevComment says: written by
-- "Compare with Figma" — no author, and its anchor says what it found.
create or replace function public.redline_is_dev(c public.comments) returns boolean
language sql immutable set search_path = public as $$
  select c.author_id is null and (coalesce(jsonb_typeof(c.anchor -> 'dev'), 'null') <> 'null' or c.author_name = 'Figma compare')
$$;

-- Merge p_source into p_target (see lib/pages/merge-plan.ts for the rules):
--   * comments move by thread — a root with all its replies; developer
--     threads only with p_include_dev;
--   * drawings all move; copy edits move unless the target has an edit of
--     the same text block — those stay on the source and are listed;
--   * saved states (tabs) of the source become tabs of the target (across
--     projects they take its project and folder; undo gives theirs back);
--   * the source's address claims point at the target (as aliases; the
--     target's own address as primary), and the source's own
--     address (p_source_key) is claimed for it when nobody has; claims in
--     another project than the target's are removed (and come back on undo);
--   * read marks of the moved threads are merged into the target's, per
--     person, the later mark winning (undo takes them back the same way);
--     the source's are left as they are;
--   * the source is archived (archived_at, merged_into); nothing is deleted.
-- Every moved id is written to page_merges; page_events gets a row per
-- project involved. Returns the page_merges row.
create or replace function public.redline_merge_pages(p_id text, p_source text, p_target text, p_actor uuid, p_include_dev boolean, p_source_key text, p_target_key text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  s public.reviews;
  t public.reviews;
  v_comments text[];
  v_roots text[];
  v_shapes text[];
  v_edits text[];
  v_conflicts text[];
  v_states jsonb;
  v_keys jsonb;
  v_dropped jsonb;
  v_added jsonb := '[]'::jsonb;
  v_reads text[] := '{}';
  v_row record;
  v_marks jsonb;
  v_moved jsonb;
  v_counts jsonb;
  v_merge public.page_merges;
begin
  if p_source = p_target then raise exception 'redline:merge:same'; end if;
  -- both rows, always in the same order, so two merges of the same pair (A into B and B into A) queue
  -- instead of deadlocking; the second then finds its page archived. A comment, drawing or copy edit
  -- being written to either page waits for this transaction (see redline_follow_merge below).
  perform 1 from public.reviews where id in (p_source, p_target) order by id for update;
  select * into s from public.reviews where id = p_source;
  select * into t from public.reviews where id = p_target;
  if s.id is null or t.id is null or s.project_id is null or t.project_id is null then raise exception 'redline:merge:missing'; end if;
  if s.archived_at is not null or t.archived_at is not null then raise exception 'redline:merge:archived'; end if;
  if s.kind = 'state' or t.kind = 'state' then raise exception 'redline:merge:state'; end if;

  -- comments: the threads that move, then each with its replies
  select coalesce(array_agg(c.id order by c.created_at, c.id), '{}') into v_roots
    from public.comments c where c.review_id = p_source and c.parent_id is null and (p_include_dev or not public.redline_is_dev(c));
  select coalesce(array_agg(c.id order by c.created_at, c.id), '{}') into v_comments
    from public.comments c where c.review_id = p_source and coalesce(c.parent_id, c.id) = any (v_roots);
  -- threads first, then their replies, so each reply finds its thread already there (redline_follow_merge)
  update public.comments set review_id = p_target where id = any (v_roots);
  update public.comments set review_id = p_target where id = any (v_comments) and parent_id is not null;

  with m as (update public.shapes set review_id = p_target where review_id = p_source returning id)
  select coalesce(array_agg(id), '{}') into v_shapes from m;

  with m as (
    update public.text_edits e set review_id = p_target
    where e.review_id = p_source and not exists (select 1 from public.text_edits x where x.review_id = p_target and x.selector = e.selector)
    returning e.id
  )
  select coalesce(array_agg(id), '{}') into v_edits from m;
  select coalesce(array_agg(id order by created_at), '{}') into v_conflicts from public.text_edits where review_id = p_source;

  select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'project_id', r.project_id, 'folder_id', r.folder_id)), '[]'::jsonb) into v_states
    from public.reviews r where r.parent_review_id = p_source and r.kind = 'state';
  update public.reviews r set
      parent_review_id = p_target,
      project_id = t.project_id,
      folder_id = case when s.project_id = t.project_id then r.folder_id else t.folder_id end
    where r.parent_review_id = p_source and r.kind = 'state';

  -- addresses: in the target's project the claims now mean the target; anywhere else they go
  select coalesce(jsonb_agg(jsonb_build_object('project_id', k.project_id, 'page_key', k.page_key, 'kind', k.kind)), '[]'::jsonb) into v_keys
    from public.page_keys k where k.review_id = p_source and k.project_id = t.project_id;
  -- the source's claims become addresses of the target: aliases, except the target's own address (a duplicate's key)
  update public.page_keys set review_id = p_target, kind = case when page_key = p_target_key then 'primary' else 'alias' end where review_id = p_source and project_id = t.project_id;
  with d as (delete from public.page_keys where review_id = p_source returning project_id, page_key, kind)
  select coalesce(jsonb_agg(jsonb_build_object('project_id', project_id, 'page_key', page_key, 'kind', kind)), '[]'::jsonb) into v_dropped from d;
  if p_source_key is not null then
    with i as (
      insert into public.page_keys (project_id, page_key, review_id, kind)
      values (t.project_id, p_source_key, p_target, case when p_source_key = p_target_key then 'primary' else 'alias' end)
      on conflict do nothing
      returning project_id, page_key
    )
    select coalesce(jsonb_agg(jsonb_build_object('project_id', project_id, 'page_key', page_key)), '[]'::jsonb) into v_added from i;
  end if;

  for v_row in select user_id, reads from public.review_reads where review_id = p_source loop
    select coalesce(jsonb_object_agg(key, value), '{}'::jsonb) into v_marks from jsonb_each(v_row.reads) where key = any (v_roots);
    continue when v_marks = '{}'::jsonb;
    insert into public.review_reads (user_id, review_id, reads, updated_at) values (v_row.user_id, p_target, v_marks, now())
      on conflict (user_id, review_id) do update set reads = public.redline_later_reads(public.review_reads.reads, excluded.reads), updated_at = now();
    v_reads := v_reads || v_row.user_id::text;
  end loop;

  update public.reviews set archived_at = now(), merged_into = p_target where id = p_source;
  update public.reviews set updated_at = now() where id = p_target;
  update public.projects set updated_at = now() where id in (s.project_id, t.project_id);

  v_moved := jsonb_build_object(
    'comments', to_jsonb(v_comments), 'roots', to_jsonb(v_roots), 'shapes', to_jsonb(v_shapes),
    'text_edits', to_jsonb(v_edits), 'conflicts', to_jsonb(v_conflicts), 'states', v_states,
    'keys', v_keys, 'keys_dropped', v_dropped, 'keys_added', v_added, 'reads', to_jsonb(v_reads), 'include_dev', p_include_dev);
  insert into public.page_merges (id, source_id, target_id, source_project, target_project, actor_id, moved)
    values (p_id, p_source, p_target, s.project_id, t.project_id, p_actor, v_moved) returning * into v_merge;
  v_counts := jsonb_build_object('comments', cardinality(v_comments), 'shapes', cardinality(v_shapes), 'text_edits', cardinality(v_edits),
    'conflicts', cardinality(v_conflicts), 'states', jsonb_array_length(v_states));
  insert into public.page_events (project_id, review_id, action, actor_id, details)
    values (s.project_id, p_source, 'page.merge', p_actor, jsonb_build_object('merge', p_id, 'into', p_target, 'into_project', t.project_id) || v_counts);
  if s.project_id <> t.project_id then
    insert into public.page_events (project_id, review_id, action, actor_id, details)
      values (t.project_id, p_target, 'page.merge', p_actor, jsonb_build_object('merge', p_id, 'from', p_source, 'from_project', s.project_id) || v_counts);
  end if;
  return to_jsonb(v_merge);
end;
$$;

-- Undo a merge: the source is a page again, and gets back exactly the logged
-- rows that are still on the target, plus replies added since to its threads.
-- Whatever else was added to the target after the merge stays there. A
-- target that was itself merged on must be brought back first (undo that
-- merge first); a target deleted since took its rows along, and the source
-- still comes back with what stayed on it.
create or replace function public.redline_unmerge_pages(p_merge text, p_actor uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  m public.page_merges;
  s public.reviews;
  t public.reviews;
  v_comments text[] := '{}';
  v_shapes text[] := '{}';
  v_edits text[] := '{}';
  v_states text[] := '{}';
  v_row record;
  v_marks jsonb;
  v_back jsonb;
  v_counts jsonb;
begin
  select * into m from public.page_merges where id = p_merge for update;
  if m.id is null then raise exception 'redline:merge:missing'; end if;
  if m.undone_at is not null then raise exception 'redline:merge:undone'; end if;
  perform 1 from public.reviews where id in (m.source_id, m.target_id) order by id for update;
  select * into s from public.reviews where id = m.source_id;
  select * into t from public.reviews where id = m.target_id;
  if s.id is null then raise exception 'redline:merge:missing'; end if;
  if s.archived_at is null or (s.merged_into is not null and s.merged_into <> m.target_id) then raise exception 'redline:merge:not-archived'; end if;
  if t.archived_at is not null then raise exception 'redline:merge:target-archived'; end if;

  -- the page first, so what moves onto it isn't sent on to the target (redline_follow_merge)
  update public.reviews set archived_at = null, merged_into = null where id = s.id;
  if t.id is not null then
    -- threads first, then the replies of the threads that went back (also those written since)
    with b as (
      update public.comments c set review_id = s.id
      where c.review_id = t.id and c.parent_id is null and c.id = any (array(select jsonb_array_elements_text(m.moved -> 'roots')))
      returning c.id
    )
    select coalesce(array_agg(id), '{}') into v_comments from b;
    with b as (
      update public.comments c set review_id = s.id
      where c.review_id = t.id and c.parent_id = any (v_comments)
      returning c.id
    )
    select v_comments || coalesce(array_agg(id), '{}') into v_comments from b;
    with b as (
      update public.shapes set review_id = s.id
      where review_id = t.id and id = any (array(select jsonb_array_elements_text(m.moved -> 'shapes')))
      returning id
    )
    select coalesce(array_agg(id), '{}') into v_shapes from b;
    with b as (
      update public.text_edits e set review_id = s.id
      where e.review_id = t.id and e.id = any (array(select jsonb_array_elements_text(m.moved -> 'text_edits')))
        and not exists (select 1 from public.text_edits x where x.review_id = s.id and x.selector = e.selector)
      returning e.id
    )
    select coalesce(array_agg(id), '{}') into v_edits from b;
    with b as (
      update public.reviews r set
          parent_review_id = s.id,
          project_id = case when m.source_project = m.target_project then r.project_id else (st ->> 'project_id') end,
          folder_id = case
            when m.source_project = m.target_project then r.folder_id
            when exists (select 1 from public.folders f where f.id = (st ->> 'folder_id') and f.project_id = (st ->> 'project_id')) then (st ->> 'folder_id')
            else null end
      from jsonb_array_elements(m.moved -> 'states') as l(st)
      where r.id = (st ->> 'id') and r.parent_review_id = t.id and r.kind = 'state'
      returning r.id
    )
    select coalesce(array_agg(id), '{}') into v_states from b;
    delete from public.page_keys k using jsonb_array_elements(m.moved -> 'keys_added') as l(a)
      where k.project_id = (a ->> 'project_id') and k.page_key = (a ->> 'page_key') and k.review_id = t.id;
    update public.page_keys k set review_id = s.id, kind = (a ->> 'kind')
      from jsonb_array_elements(m.moved -> 'keys') as l(a)
      where k.project_id = (a ->> 'project_id') and k.page_key = (a ->> 'page_key') and k.review_id = t.id;
    -- the read marks of the threads that went back go with them (the later mark winning there)
    for v_row in select user_id, reads from public.review_reads where review_id = t.id loop
      select coalesce(jsonb_object_agg(key, value), '{}'::jsonb) into v_marks from jsonb_each(v_row.reads) where key = any (v_comments);
      continue when v_marks = '{}'::jsonb;
      update public.review_reads set reads = reads - v_comments, updated_at = now() where user_id = v_row.user_id and review_id = t.id;
      insert into public.review_reads (user_id, review_id, reads, updated_at) values (v_row.user_id, s.id, v_marks, now())
        on conflict (user_id, review_id) do update set reads = public.redline_later_reads(public.review_reads.reads, excluded.reads), updated_at = now();
    end loop;
    update public.reviews set updated_at = now() where id = t.id;
  end if;
  insert into public.page_keys (project_id, page_key, review_id, kind)
    select a ->> 'project_id', a ->> 'page_key', s.id, a ->> 'kind'
    from jsonb_array_elements(m.moved -> 'keys_dropped') as l(a)
    where exists (select 1 from public.projects p where p.id = (a ->> 'project_id'))
    on conflict do nothing;
  update public.projects set updated_at = now() where id in (m.source_project, m.target_project);

  v_back := jsonb_build_object('comments', to_jsonb(v_comments), 'shapes', to_jsonb(v_shapes), 'text_edits', to_jsonb(v_edits), 'states', to_jsonb(v_states));
  update public.page_merges set undone_at = now(), undone_by = p_actor, undone = v_back where id = m.id returning * into m;
  v_counts := jsonb_build_object('comments', cardinality(v_comments), 'shapes', cardinality(v_shapes), 'text_edits', cardinality(v_edits), 'states', cardinality(v_states));
  insert into public.page_events (project_id, review_id, action, actor_id, details)
    values (m.source_project, s.id, 'page.unmerge', p_actor, jsonb_build_object('merge', m.id, 'from', m.target_id) || v_counts);
  if m.source_project <> m.target_project and exists (select 1 from public.projects p where p.id = m.target_project) then
    insert into public.page_events (project_id, review_id, action, actor_id, details)
      values (m.target_project, m.target_id, 'page.unmerge', p_actor, jsonb_build_object('merge', m.id, 'to', s.id, 'to_project', m.source_project) || v_counts);
  end if;
  return to_jsonb(m);
end;
$$;

-- A comment, drawing or copy edit written for a page at the moment it is merged
-- away (the API let it through just before) lands where the page went instead
-- of on the archived page; a reply always lands with its thread, wherever the
-- thread is — also when an undo is moving it back. Each write first locks its
-- page's row (as its foreign key check would), so it waits for a merge or undo
-- holding the page and then sees what it did. A copy edit whose block the
-- target already has stays put. Every other write passes untouched. (security
-- definer: taking a row lock needs more than the writer may have on reviews.)
create or replace function public.redline_follow_merge() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_archived timestamptz;
  v_into text;
  v_thread text;
  v_hops int := 0;
begin
  -- the table checks are nested: plpgsql looks a field of `new` up even behind a false `and`
  if tg_table_name = 'comments' then
    if new.parent_id is not null then
      loop
        perform 1 from public.reviews where id = new.review_id for key share;
        select review_id into v_thread from public.comments where id = new.parent_id;
        exit when v_thread is null or v_thread = new.review_id or v_hops >= 5;
        new.review_id := v_thread;
        v_hops := v_hops + 1;
      end loop;
      return new;
    end if;
  end if;
  loop
    select archived_at, merged_into into v_archived, v_into from public.reviews where id = new.review_id for key share;
    exit when v_archived is null or v_into is null or v_hops >= 5;
    if tg_table_name = 'text_edits' then
      if exists (select 1 from public.text_edits x where x.review_id = v_into and x.selector = new.selector and x.id <> new.id) then exit; end if;
    end if;
    new.review_id := v_into;
    v_hops := v_hops + 1;
  end loop;
  return new;
end;
$$;
drop trigger if exists comments_follow_merge on public.comments;
create trigger comments_follow_merge before insert or update of review_id on public.comments for each row execute function public.redline_follow_merge();
drop trigger if exists shapes_follow_merge on public.shapes;
create trigger shapes_follow_merge before insert or update of review_id on public.shapes for each row execute function public.redline_follow_merge();
drop trigger if exists text_edits_follow_merge on public.text_edits;
create trigger text_edits_follow_merge before insert or update of review_id on public.text_edits for each row execute function public.redline_follow_merge();

revoke all on function public.redline_merge_pages(text, text, text, uuid, boolean, text, text) from public, anon, authenticated;
revoke all on function public.redline_unmerge_pages(text, uuid) from public, anon, authenticated;
-- the API calls these two with the service key (as migration 007 does for redeem_grant_code)
grant execute on function public.redline_merge_pages(text, text, text, uuid, boolean, text, text) to service_role;
grant execute on function public.redline_unmerge_pages(text, uuid) to service_role;
revoke all on function public.redline_later_reads(jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.redline_is_dev(public.comments) from public, anon, authenticated;
