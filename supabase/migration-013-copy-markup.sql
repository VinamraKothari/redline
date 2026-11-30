-- Redline — migration 013: copy or move markup to the page with the same address
-- Run once in the Supabase SQL editor, after 012. Idempotent: every statement
-- can run again. Only adds — two columns on page_merges (with defaults that
-- say what every existing row is: a move) and functions. It changes no
-- existing page, comment, drawing, copy edit, read state or preview.
--
-- What the functions do (see docs/auto-pages.md, "Copy or move"):
--   * redline_copy_markup — puts COPIES of a page's markup on the page with the
--     same address in a project (creating that page when there is none). The
--     original is never touched: it is only read.
--   * redline_uncopy_markup — "Remove copies": deletes exactly the copies one
--     copy made, and only while nobody has replied to, edited, resolved or
--     redrawn any of them. This is the one place Redline deletes markup on its
--     own account, and it only ever deletes copies (logged, by id).
--   * redline_relocate_page / redline_unrelocate_page — "Move": the page itself
--     (its row, so everything on it) goes to another project, filed by its
--     address, and comes back with "Undo move".
-- Like the merge functions of 012 they run as one transaction each, are called
-- only by the API with the service key, and refuse with `redline:merge:<reason>`
-- (or `redline:copy:changed:<counts>`) when something changed meanwhile.

-- ── What each record in page_merges is ──────────────────────────────────────
-- 'move' (every row so far): a page merged into another (source ≠ target), or
-- moved to another project (source = target, `moved.relocate`). 'copy': copies
-- of a page's markup put on another page; `copied` lists every new id.
alter table public.page_merges add column if not exists mode text not null default 'move' check (mode in ('move', 'copy'));
alter table public.page_merges add column if not exists copied jsonb;
create index if not exists page_merges_target_idx on public.page_merges (target_project, target_id);

-- ── Helpers ────────────────────────────────────────────────────────────────
-- A new id in the app's alphabets (lib/util.ts: newId for markup, newSlug for pages).
create or replace function public.redline_new_id(p_len int, p_alphabet text) returns text
language plpgsql volatile set search_path = public as $$
declare
  v text := '';
begin
  for i in 1..p_len loop
    v := v || substr(p_alphabet, 1 + floor(random() * length(p_alphabet))::int, 1);
  end loop;
  return v;
end;
$$;

-- What a copied row looked like when it was made: any later change (a reply is
-- a row of its own; an edit, a resolve, a reaction, a moved pin, a redrawn
-- shape) gives another fingerprint. Where the row is doesn't count.
create or replace function public.redline_sig(p_row jsonb) returns text
language sql immutable set search_path = public as $$
  select md5((p_row - 'review_id')::text)
$$;

-- Copies one page's comments (threads with their replies; developer threads
-- only with p_include_dev), drawings and copy edits onto another page, with
-- new ids and everything else as it was (authors, times, resolved, reactions,
-- anchors, viewports, titles, attachments). A copy edit of a text block the
-- target already changes is not copied (the target's edit wins) and is listed.
-- Read marks are not copied. Returns the log of what it made.
create or replace function public.redline_copy_rows(p_from text, p_to text, p_include_dev boolean) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare
  c public.comments;
  sh public.shapes;
  e public.text_edits;
  v_map jsonb := '{}'::jsonb;
  v_old text;
  v_comments jsonb := '[]'::jsonb;
  v_roots jsonb := '[]'::jsonb;
  v_shapes jsonb := '[]'::jsonb;
  v_edits jsonb := '[]'::jsonb;
  v_conflicts jsonb := '[]'::jsonb;
  v_ids constant text := '0123456789abcdefghijklmnopqrstuvwxyz';
begin
  -- threads first, then their replies (in time order), so each reply finds its copied thread
  for c in
    select * from public.comments x
    where x.review_id = p_from
      and coalesce(x.parent_id, x.id) in (select r.id from public.comments r where r.review_id = p_from and r.parent_id is null and (p_include_dev or not public.redline_is_dev(r)))
    order by (x.parent_id is not null), x.created_at, x.id
  loop
    v_old := c.id;
    c.id := public.redline_new_id(14, v_ids);
    v_map := v_map || jsonb_build_object(v_old, c.id);
    c.review_id := p_to;
    if c.parent_id is not null then c.parent_id := v_map ->> c.parent_id; end if;
    insert into public.comments select (c).*;
    v_comments := v_comments || jsonb_build_object('id', c.id, 'from', v_old, 'sig', public.redline_sig(to_jsonb(c)));
    if c.parent_id is null then v_roots := v_roots || to_jsonb(c.id); end if;
  end loop;
  for sh in select * from public.shapes where review_id = p_from order by z, id loop
    v_old := sh.id;
    sh.id := public.redline_new_id(14, v_ids);
    sh.review_id := p_to;
    insert into public.shapes select (sh).*;
    v_shapes := v_shapes || jsonb_build_object('id', sh.id, 'from', v_old, 'sig', public.redline_sig(to_jsonb(sh)));
  end loop;
  for e in select * from public.text_edits where review_id = p_from order by created_at, id loop
    -- one edit per text block and page: the target's own edit of that block wins
    if exists (select 1 from public.text_edits x where x.review_id = p_to and x.selector = e.selector) then
      v_conflicts := v_conflicts || to_jsonb(e.id);
      continue;
    end if;
    v_old := e.id;
    e.id := public.redline_new_id(14, v_ids);
    e.review_id := p_to;
    insert into public.text_edits select (e).*;
    v_edits := v_edits || jsonb_build_object('id', e.id, 'from', v_old, 'sig', public.redline_sig(to_jsonb(e)));
  end loop;
  return jsonb_build_object('comments', v_comments, 'roots', v_roots, 'shapes', v_shapes, 'text_edits', v_edits, 'conflicts', v_conflicts);
end;
$$;

-- Copy p_source's markup onto p_target — creating p_target from p_new_page
-- first when the project has no page at that address yet — plus copies of the
-- source's saved states (tabs) as tabs of the target (with p_include_states;
-- they keep pointing at the same snapshot file, which storage never deletes).
-- The source is only read. The target project claims the address for the
-- target when it is the target's own (p_source_key = p_target_key); a NEW
-- page claims it first thing, under the claim's primary key, so two copies of
-- one page to one project at the same moment never make two pages for the
-- address — the second is refused (`busy`) and, tried again, finds the first.
-- Copied tabs start without a preview: the API gives each a copy of the file.
-- p_filing says how the new page was filed — `{folders, refiled}`: the folders
-- made for it and the section pages moved into them (fileAutoPage) — so
-- "Remove copies" can put that back too.
-- Returns the page_merges row (mode 'copy').
create or replace function public.redline_copy_markup(
  p_id text, p_source text, p_target text, p_actor uuid, p_include_dev boolean, p_include_states boolean,
  p_new_page jsonb, p_source_key text, p_target_key text, p_filing jsonb
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  s public.reviews;
  t public.reviews;
  st public.reviews;
  v_page public.reviews;
  v_rows jsonb;
  v_part jsonb;
  v_states jsonb := '[]'::jsonb;
  v_keys jsonb := '[]'::jsonb;
  v_new text;
  v_merge public.page_merges;
  v_slugs constant text := '23456789abcdefghjkmnpqrstuvwxyz';
begin
  if p_source = p_target then raise exception 'redline:merge:same'; end if;
  if p_new_page is not null then
    v_page := jsonb_populate_record(null::public.reviews, p_new_page);
    v_page.auto_created := coalesce(v_page.auto_created, false);
    v_page.auto_placed := coalesce(v_page.auto_placed, false);
    -- the columns' defaults, for what the row leaves out (a record from json has nulls there)
    v_page.mode := coalesce(v_page.mode, 'live');
    v_page.default_viewport := coalesce(v_page.default_viewport, 1440);
    v_page.created_by := coalesce(v_page.created_by, 'Anonymous');
    v_page.created_at := coalesce(v_page.created_at, now());
    v_page.updated_at := coalesce(v_page.updated_at, now());
    insert into public.reviews select (v_page).*;
    if p_target_key is not null then
      with i as (
        insert into public.page_keys (project_id, page_key, review_id, kind) values (v_page.project_id, p_target_key, v_page.id, 'primary')
        on conflict do nothing returning project_id, page_key
      )
      select coalesce(jsonb_agg(jsonb_build_object('project_id', project_id, 'page_key', page_key)), '[]'::jsonb) into v_keys from i;
      -- someone put a page at this address there a moment ago (waited for, then seen): nothing happens here
      if v_keys = '[]'::jsonb then raise exception 'redline:merge:busy'; end if;
    end if;
  end if;
  -- the target is written to, the source only read: shared, so people keep commenting on it meanwhile
  -- (and a merge of the source waits); in id order like the merge functions, so they never deadlock
  if p_source < p_target then
    perform 1 from public.reviews where id = p_source for share;
    perform 1 from public.reviews where id = p_target for update;
  else
    perform 1 from public.reviews where id = p_target for update;
    perform 1 from public.reviews where id = p_source for share;
  end if;
  select * into s from public.reviews where id = p_source;
  select * into t from public.reviews where id = p_target;
  if s.id is null or t.id is null or s.project_id is null or t.project_id is null then raise exception 'redline:merge:missing'; end if;
  if s.archived_at is not null or t.archived_at is not null then raise exception 'redline:merge:archived'; end if;
  if s.kind = 'state' or t.kind = 'state' then raise exception 'redline:merge:state'; end if;

  v_rows := public.redline_copy_rows(p_source, p_target, p_include_dev);

  if p_include_states then
    for st in select * from public.reviews r where r.parent_review_id = p_source and r.kind = 'state' and r.archived_at is null order by r.created_at, r.id loop
      v_new := public.redline_new_id(9, v_slugs);
      v_states := v_states || jsonb_build_object('id', v_new, 'from', st.id);
      st.id := v_new;
      st.parent_review_id := p_target;
      st.project_id := t.project_id;
      st.folder_id := t.folder_id;
      st.thumbnail_url := null;
      st.thumbnail_at := null;
      st.auto_created := false;
      st.auto_folder_id := null;
      st.auto_placed := false;
      st.updated_at := now();
      insert into public.reviews select (st).*;
      v_part := public.redline_copy_rows(v_states -> -1 ->> 'from', v_new, p_include_dev);
      v_rows := jsonb_set(v_rows, '{comments}', (v_rows -> 'comments') || (v_part -> 'comments'));
      v_rows := jsonb_set(v_rows, '{roots}', (v_rows -> 'roots') || (v_part -> 'roots'));
      v_rows := jsonb_set(v_rows, '{shapes}', (v_rows -> 'shapes') || (v_part -> 'shapes'));
      v_rows := jsonb_set(v_rows, '{text_edits}', (v_rows -> 'text_edits') || (v_part -> 'text_edits'));
    end loop;
  end if;

  if p_new_page is null and p_source_key is not null and p_source_key = p_target_key then
    with i as (
      insert into public.page_keys (project_id, page_key, review_id, kind) values (t.project_id, p_source_key, p_target, 'primary')
      on conflict do nothing returning project_id, page_key
    )
    select coalesce(jsonb_agg(jsonb_build_object('project_id', project_id, 'page_key', page_key)), '[]'::jsonb) into v_keys from i;
  end if;

  update public.reviews set updated_at = now() where id = p_target;
  update public.projects set updated_at = now() where id = t.project_id;
  insert into public.page_merges (id, source_id, target_id, source_project, target_project, actor_id, moved, mode, copied)
    values (p_id, p_source, p_target, s.project_id, t.project_id, p_actor, '{}'::jsonb, 'copy',
      v_rows || jsonb_build_object('states', v_states, 'page_created', p_new_page is not null,
        'folders_created', coalesce(p_filing -> 'folders', '[]'::jsonb), 'refiled', coalesce(p_filing -> 'refiled', '[]'::jsonb),
        'keys_added', v_keys, 'include_dev', p_include_dev))
    returning * into v_merge;
  insert into public.page_events (project_id, review_id, action, actor_id, details)
    values (t.project_id, p_target, 'page.copy', p_actor, jsonb_build_object('merge', p_id, 'from', p_source, 'from_project', s.project_id,
      'comments', jsonb_array_length(v_rows -> 'comments'), 'shapes', jsonb_array_length(v_rows -> 'shapes'),
      'text_edits', jsonb_array_length(v_rows -> 'text_edits'), 'states', jsonb_array_length(v_states), 'page_created', p_new_page is not null));
  return to_jsonb(v_merge);
end;
$$;

-- Undoes how a copy or move filed its page (fileAutoPage): folders it made,
-- deepest first, go when they are empty, and a section page it moved into one
-- of its folders (`/shop` into a new "Shop" when `/shop/rings` came) goes back
-- where it was — while it still sits where the transfer put it and that folder
-- holds nothing else (otherwise it stays with its section, as Auto pages
-- files it). p_refiled: `[{id, from, auto_from, auto_placed, to}]`.
create or replace function public.redline_unfile(p_project text, p_folders jsonb, p_refiled jsonb, p_actor uuid, p_merge text)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_folder text;
  v_back text[];
  v_x jsonb;
  v_made jsonb := coalesce(p_folders, '[]'::jsonb);
  v_refiled jsonb := coalesce(p_refiled, '[]'::jsonb);
begin
  for v_folder in
    select f from (
      select l.e as f, l.n from jsonb_array_elements_text(v_made) with ordinality as l(e, n)
      union
      select y ->> 'to', 0 from jsonb_array_elements(v_refiled) as l(y) where not v_made ? (y ->> 'to')
    ) q order by n desc
  loop
    v_back := array(select r.id from public.reviews r join jsonb_array_elements(v_refiled) as l(y) on y ->> 'id' = r.id
      where y ->> 'to' = v_folder and r.project_id = p_project and r.folder_id = v_folder and r.auto_folder_id is not distinct from v_folder);
    continue when exists (select 1 from public.reviews where folder_id = v_folder and not (id = any (v_back)))
      or exists (select 1 from public.folders where parent_id = v_folder);
    for v_x in select y from jsonb_array_elements(v_refiled) as l(y) where y ->> 'id' = any (v_back) loop
      update public.reviews set folder_id = (select id from public.folders where id = v_x ->> 'from' and project_id = p_project),
          auto_folder_id = (select id from public.folders where id = v_x ->> 'auto_from' and project_id = p_project),
          auto_placed = coalesce((v_x ->> 'auto_placed')::boolean, false), updated_at = now()
        where id = v_x ->> 'id';
      insert into public.page_events (project_id, review_id, action, actor_id, details)
        values (p_project, v_x ->> 'id', 'page.file', p_actor, jsonb_build_object('from', v_folder, 'to', v_x ->> 'from', 'undo', p_merge));
    end loop;
    if v_made ? v_folder then delete from public.folders where id = v_folder and project_id = p_project; end if;
  end loop;
end;
$$;

-- "Remove copies": deletes exactly the rows one copy made — never anything
-- else — and only while all of them are as they were made. When a copied
-- thread got a reply, or a copied comment, drawing or copy edit was changed
-- (edited, resolved, reacted to, moved), or something was added to a copied
-- saved state, nothing is deleted: it raises
-- `redline:copy:changed:replied=…,comments=…,drawings=…,copy=…,states=…`.
-- A page the copy created goes too, when nothing else was put on it since;
-- how it was filed is undone with redline_unfile.
create or replace function public.redline_uncopy_markup(p_merge text, p_actor uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  m public.page_merges;
  t public.reviews;
  v_ids text[];
  v_roots text[];
  v_shapes text[];
  v_edits text[];
  v_states text[];
  v_replied int;
  v_changed int;
  v_drawings int;
  v_copy int;
  v_added int;
  v_page_removed boolean := false;
begin
  select * into m from public.page_merges where id = p_merge for update;
  if m.id is null or m.mode <> 'copy' then raise exception 'redline:merge:missing'; end if;
  if m.undone_at is not null then raise exception 'redline:merge:undone'; end if;
  perform 1 from public.reviews where id = m.target_id for update;
  select * into t from public.reviews where id = m.target_id;
  if t.archived_at is not null then raise exception 'redline:merge:target-archived'; end if;
  v_ids := array(select x ->> 'id' from jsonb_array_elements(m.copied -> 'comments') as l(x));
  v_roots := array(select jsonb_array_elements_text(m.copied -> 'roots'));
  v_shapes := array(select x ->> 'id' from jsonb_array_elements(m.copied -> 'shapes') as l(x));
  v_edits := array(select x ->> 'id' from jsonb_array_elements(m.copied -> 'text_edits') as l(x));
  v_states := array(select x ->> 'id' from jsonb_array_elements(m.copied -> 'states') as l(x));
  -- Hold everything the check reads until the end: a reply or anything else being added to the page or a
  -- copied state (their inserts hold a key-share lock on the page row), or a copy being edited right now,
  -- is waited for and then seen by the check below — never deleted unseen.
  perform 1 from public.reviews where id = any (v_states) order by id for update;
  perform 1 from public.comments where id = any (v_ids) order by id for update;
  perform 1 from public.shapes where id = any (v_shapes) order by id for update;
  perform 1 from public.text_edits where id = any (v_edits) order by id for update;
  -- still exactly the copies? (those deleted since are simply gone)
  select count(distinct c.parent_id) into v_replied from public.comments c where c.parent_id = any (v_roots) and not (c.id = any (v_ids));
  select count(*) into v_changed from public.comments c join jsonb_array_elements(m.copied -> 'comments') as l(x) on c.id = x ->> 'id' where public.redline_sig(to_jsonb(c)) <> x ->> 'sig';
  select count(*) into v_drawings from public.shapes s join jsonb_array_elements(m.copied -> 'shapes') as l(x) on s.id = x ->> 'id' where public.redline_sig(to_jsonb(s)) <> x ->> 'sig';
  select count(*) into v_copy from public.text_edits e join jsonb_array_elements(m.copied -> 'text_edits') as l(x) on e.id = x ->> 'id' where public.redline_sig(to_jsonb(e)) <> x ->> 'sig';
  select (select count(*) from public.comments where review_id = any (v_states) and not (id = any (v_ids)))
       + (select count(*) from public.shapes where review_id = any (v_states) and not (id = any (v_shapes)))
       + (select count(*) from public.text_edits where review_id = any (v_states) and not (id = any (v_edits)))
       + (select count(*) from public.reviews where parent_review_id = any (v_states))
    into v_added;
  if v_replied + v_changed + v_drawings + v_copy + v_added > 0 then
    raise exception 'redline:copy:changed:replied=%,comments=%,drawings=%,copy=%,states=%', v_replied, v_changed, v_drawings, v_copy, v_added;
  end if;

  -- Only copies from here on: the logged ids this copy made, unchanged since. (Deleting a thread's root
  -- takes its copied replies along by their cascade.)
  delete from public.comments where id = any (v_ids) and parent_id is not null;
  delete from public.comments where id = any (v_ids);
  delete from public.shapes where id = any (v_shapes);
  delete from public.text_edits where id = any (v_edits);
  delete from public.reviews r where r.id = any (v_states) and r.kind = 'state'
    and not exists (select 1 from public.comments where review_id = r.id)
    and not exists (select 1 from public.shapes where review_id = r.id)
    and not exists (select 1 from public.text_edits where review_id = r.id);
  delete from public.page_keys k using jsonb_array_elements(m.copied -> 'keys_added') as l(a)
    where k.project_id = (a ->> 'project_id') and k.page_key = (a ->> 'page_key') and k.review_id = m.target_id;
  -- the page the copy made, when nothing else is on it (not even another page merged into it)
  if coalesce((m.copied ->> 'page_created')::boolean, false) and t.id is not null
     and not exists (select 1 from public.comments where review_id = t.id)
     and not exists (select 1 from public.shapes where review_id = t.id)
     and not exists (select 1 from public.text_edits where review_id = t.id)
     and not exists (select 1 from public.reviews where parent_review_id = t.id or merged_into = t.id)
     and not exists (select 1 from public.page_merges where target_id = t.id and id <> m.id and undone_at is null) then
    delete from public.reviews where id = t.id;
    v_page_removed := true;
  end if;
  perform public.redline_unfile(m.target_project, m.copied -> 'folders_created', m.copied -> 'refiled', p_actor, m.id);
  if t.id is not null and not v_page_removed then update public.reviews set updated_at = now() where id = t.id; end if;
  update public.projects set updated_at = now() where id = m.target_project;
  update public.page_merges set undone_at = now(), undone_by = p_actor,
    undone = jsonb_build_object('comments', to_jsonb(v_ids), 'shapes', to_jsonb(v_shapes), 'text_edits', to_jsonb(v_edits), 'states', to_jsonb(v_states), 'page_removed', v_page_removed)
    where id = m.id returning * into m;
  if exists (select 1 from public.projects where id = m.target_project) then
    insert into public.page_events (project_id, review_id, action, actor_id, details)
      values (m.target_project, m.target_id, 'page.uncopy', p_actor, jsonb_build_object('merge', m.id, 'from', m.source_id, 'comments', cardinality(v_ids), 'page_removed', v_page_removed));
  end if;
  return to_jsonb(m);
end;
$$;

-- "Move" to a project that has no page at this address: the page itself goes
-- (its row, so every comment, drawing, copy edit and read mark stays on it),
-- filed in p_folder; its saved states (tabs) go along. Its address claims in
-- the old project are dropped and the address is claimed in the new one —
-- refused (`busy`) when a page there claimed it a moment ago, so a project
-- never gets two pages for one address. p_filing as for redline_copy_markup.
-- Logged as a move whose source and target are the page itself.
create or replace function public.redline_relocate_page(
  p_id text, p_page text, p_to_project text, p_folder text, p_auto boolean, p_actor uuid, p_page_key text, p_filing jsonb
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r public.reviews;
  v_tabs jsonb;
  v_dropped jsonb;
  v_added jsonb := '[]'::jsonb;
  v_merge public.page_merges;
begin
  select * into r from public.reviews where id = p_page for update;
  if r.id is null or r.project_id is null then raise exception 'redline:merge:missing'; end if;
  if r.archived_at is not null then raise exception 'redline:merge:archived'; end if;
  if r.kind = 'state' then raise exception 'redline:merge:state'; end if;
  if r.project_id = p_to_project then raise exception 'redline:merge:same'; end if;
  if p_folder is not null and not exists (select 1 from public.folders where id = p_folder and project_id = p_to_project) then raise exception 'redline:merge:missing'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'folder_id', t.folder_id)), '[]'::jsonb) into v_tabs
    from public.reviews t where t.parent_review_id = p_page and t.kind = 'state';
  with d as (delete from public.page_keys where review_id = p_page returning project_id, page_key, kind)
  select coalesce(jsonb_agg(jsonb_build_object('project_id', project_id, 'page_key', page_key, 'kind', kind)), '[]'::jsonb) into v_dropped from d;
  update public.reviews set project_id = p_to_project, folder_id = p_folder,
      auto_folder_id = case when p_auto then p_folder else null end, auto_placed = coalesce(p_auto, false), updated_at = now()
    where id = p_page;
  update public.reviews set project_id = p_to_project, folder_id = p_folder where parent_review_id = p_page and kind = 'state';
  if p_page_key is not null then
    with i as (
      insert into public.page_keys (project_id, page_key, review_id, kind) values (p_to_project, p_page_key, p_page, 'primary')
      on conflict do nothing returning project_id, page_key
    )
    select coalesce(jsonb_agg(jsonb_build_object('project_id', project_id, 'page_key', page_key)), '[]'::jsonb) into v_added from i;
    if v_added = '[]'::jsonb then raise exception 'redline:merge:busy'; end if;
  end if;
  update public.projects set updated_at = now() where id in (r.project_id, p_to_project);
  insert into public.page_merges (id, source_id, target_id, source_project, target_project, actor_id, moved, mode)
    values (p_id, p_page, p_page, r.project_id, p_to_project, p_actor,
      jsonb_build_object('relocate', jsonb_build_object('folder_id', r.folder_id, 'auto_folder_id', r.auto_folder_id, 'auto_placed', r.auto_placed),
        'tabs', v_tabs, 'keys_dropped', v_dropped, 'keys_added', v_added,
        'folders_created', coalesce(p_filing -> 'folders', '[]'::jsonb), 'refiled', coalesce(p_filing -> 'refiled', '[]'::jsonb)), 'move')
    returning * into v_merge;
  insert into public.page_events (project_id, review_id, action, actor_id, details)
    values (r.project_id, p_page, 'page.move', p_actor, jsonb_build_object('merge', p_id, 'to_project', p_to_project, 'tabs', jsonb_array_length(v_tabs))),
           (p_to_project, p_page, 'page.move', p_actor, jsonb_build_object('merge', p_id, 'from_project', r.project_id, 'tabs', jsonb_array_length(v_tabs)));
  return to_jsonb(v_merge);
end;
$$;

-- "Undo move": the page goes back to its project and folder (when that folder
-- still exists), with its tabs; the claims swap back; how the move filed it is
-- undone (redline_unfile). Refused when the page has moved on since.
-- What people added to it in the other project since the move stays there,
-- the way a merge's undo leaves later threads on the target: threads started
-- after the move (with all their replies), drawings, copy edits and tabs made
-- since go onto a new page at the same address, in the same folder, which
-- takes over the page's claims there (with the read marks of those threads).
-- Replies added to the page's older threads go back with their thread.
create or replace function public.redline_unrelocate_page(p_merge text, p_actor uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  m public.page_merges;
  r public.reviews;
  v_rel jsonb;
  v_back text;
  v_auto text;
  v_tabs text[] := '{}';
  v_threads text[];
  v_comments text[];
  v_shapes text[];
  v_edits text[];
  v_later_tabs text[];
  v_stay text;
  v_row record;
  v_marks jsonb;
begin
  select * into m from public.page_merges where id = p_merge for update;
  if m.id is null or m.mode <> 'move' or m.source_id <> m.target_id then raise exception 'redline:merge:missing'; end if;
  if m.undone_at is not null then raise exception 'redline:merge:undone'; end if;
  select * into r from public.reviews where id = m.source_id for update;
  if r.id is null or not exists (select 1 from public.projects where id = m.source_project) then raise exception 'redline:merge:missing'; end if;
  if r.archived_at is not null then raise exception 'redline:merge:target-archived'; end if;
  if r.project_id is distinct from m.target_project then raise exception 'redline:merge:moved-on'; end if;
  -- what was added in the other project since the move
  v_threads := array(select id from public.comments where review_id = r.id and parent_id is null and created_at > m.created_at);
  v_comments := array(select id from public.comments where review_id = r.id and coalesce(parent_id, id) = any (v_threads));
  v_shapes := array(select id from public.shapes where review_id = r.id and created_at > m.created_at);
  v_edits := array(select id from public.text_edits where review_id = r.id and created_at > m.created_at);
  v_later_tabs := array(select id from public.reviews where parent_review_id = r.id and kind = 'state' and created_at > m.created_at);
  if cardinality(v_comments) + cardinality(v_shapes) + cardinality(v_edits) + cardinality(v_later_tabs) > 0 then
    v_stay := public.redline_new_id(9, '23456789abcdefghjkmnpqrstuvwxyz');
    insert into public.reviews (id, project_id, folder_id, url, title, mode, snapshot_path, default_viewport, created_by, created_by_id, owner_key,
        kind, auto_created, auto_folder_id, auto_placed, created_at, updated_at)
      values (v_stay, r.project_id, r.folder_id, r.url, r.title, r.mode, r.snapshot_path, r.default_viewport,
        coalesce((select name from public.profiles where id = p_actor), 'Anonymous'), p_actor,
        public.redline_new_id(32, '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'),
        'page', false, r.auto_folder_id, r.auto_placed, now(), now());
    update public.comments set review_id = v_stay where id = any (v_comments);
    update public.shapes set review_id = v_stay where id = any (v_shapes);
    update public.text_edits set review_id = v_stay where id = any (v_edits);
    update public.reviews set parent_review_id = v_stay where id = any (v_later_tabs);
    for v_row in select user_id, reads from public.review_reads where review_id = r.id loop
      select coalesce(jsonb_object_agg(key, value), '{}'::jsonb) into v_marks from jsonb_each(v_row.reads) where key = any (v_threads);
      continue when v_marks = '{}'::jsonb;
      update public.review_reads set reads = reads - v_threads, updated_at = now() where user_id = v_row.user_id and review_id = r.id;
      insert into public.review_reads (user_id, review_id, reads, updated_at) values (v_row.user_id, v_stay, v_marks, now());
    end loop;
    update public.page_keys set review_id = v_stay where review_id = r.id and project_id = m.target_project;
  end if;
  delete from public.page_keys where review_id = r.id and project_id = m.target_project;

  v_rel := m.moved -> 'relocate';
  v_back := case when exists (select 1 from public.folders where id = v_rel ->> 'folder_id' and project_id = m.source_project) then v_rel ->> 'folder_id' end;
  v_auto := case when exists (select 1 from public.folders where id = v_rel ->> 'auto_folder_id' and project_id = m.source_project) then v_rel ->> 'auto_folder_id' end;
  update public.reviews set project_id = m.source_project, folder_id = v_back, auto_folder_id = v_auto,
      auto_placed = coalesce((v_rel ->> 'auto_placed')::boolean, false) and v_back is not distinct from (v_rel ->> 'folder_id'), updated_at = now()
    where id = r.id;
  with b as (
    update public.reviews t set project_id = m.source_project,
        folder_id = case when exists (select 1 from public.folders f where f.id = (x ->> 'folder_id') and f.project_id = m.source_project) then x ->> 'folder_id' end
      from jsonb_array_elements(m.moved -> 'tabs') as l(x)
      where t.id = (x ->> 'id') and t.parent_review_id = r.id and t.kind = 'state'
      returning t.id
  )
  select coalesce(array_agg(id), '{}') into v_tabs from b;
  insert into public.page_keys (project_id, page_key, review_id, kind)
    select a ->> 'project_id', a ->> 'page_key', r.id, a ->> 'kind' from jsonb_array_elements(m.moved -> 'keys_dropped') as l(a)
    where exists (select 1 from public.projects p where p.id = (a ->> 'project_id'))
    on conflict do nothing;
  perform public.redline_unfile(m.target_project, m.moved -> 'folders_created', m.moved -> 'refiled', p_actor, m.id);
  update public.projects set updated_at = now() where id in (m.source_project, m.target_project);
  update public.page_merges set undone_at = now(), undone_by = p_actor, undone = jsonb_build_object('comments', '[]'::jsonb, 'shapes', '[]'::jsonb, 'text_edits', '[]'::jsonb, 'states', to_jsonb(v_tabs), 'folder_id', v_back,
      'stayed', case when v_stay is null then null else jsonb_build_object('page', v_stay, 'comments', to_jsonb(v_comments), 'shapes', to_jsonb(v_shapes),
        'text_edits', to_jsonb(v_edits), 'states', to_jsonb(v_later_tabs)) end)
    where id = m.id returning * into m;
  insert into public.page_events (project_id, review_id, action, actor_id, details)
    values (m.source_project, r.id, 'page.unmove', p_actor, jsonb_build_object('merge', m.id, 'from_project', m.target_project));
  if exists (select 1 from public.projects where id = m.target_project) then
    insert into public.page_events (project_id, review_id, action, actor_id, details)
      values (m.target_project, r.id, 'page.unmove', p_actor, jsonb_build_object('merge', m.id, 'to_project', m.source_project, 'stayed_on', v_stay));
  end if;
  return to_jsonb(m);
end;
$$;

revoke all on function public.redline_new_id(int, text) from public, anon, authenticated;
revoke all on function public.redline_sig(jsonb) from public, anon, authenticated;
revoke all on function public.redline_copy_rows(text, text, boolean) from public, anon, authenticated;
revoke all on function public.redline_unfile(text, jsonb, jsonb, uuid, text) from public, anon, authenticated;
revoke all on function public.redline_copy_markup(text, text, text, uuid, boolean, boolean, jsonb, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.redline_uncopy_markup(text, uuid) from public, anon, authenticated;
revoke all on function public.redline_relocate_page(text, text, text, text, boolean, uuid, text, jsonb) from public, anon, authenticated;
revoke all on function public.redline_unrelocate_page(text, uuid) from public, anon, authenticated;
-- the API calls these with the service key
grant execute on function public.redline_copy_markup(text, text, text, uuid, boolean, boolean, jsonb, text, text, jsonb) to service_role;
grant execute on function public.redline_uncopy_markup(text, uuid) to service_role;
grant execute on function public.redline_relocate_page(text, text, text, text, boolean, uuid, text, jsonb) to service_role;
grant execute on function public.redline_unrelocate_page(text, uuid) to service_role;
