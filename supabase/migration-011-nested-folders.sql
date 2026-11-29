-- Redline — migration 011: folders inside folders
-- Run once in the Supabase SQL editor, after 008. Idempotent. Only adds:
-- one nullable column, one index, one trigger. No existing row is changed —
-- every folder gets parent_id = null (the column's default), which means
-- "at the top of its project", exactly where it is today; every page keeps
-- its folder_id; comments, drawings, copy edits and previews are untouched.

-- ── A folder may sit in another folder of the same project ─────────────────
-- `on delete cascade` is only a backstop: the app never relies on it. Deleting
-- a folder either moves its subfolders and pages up to its parent first, or —
-- when the person explicitly chose "Delete everything inside" — deletes the
-- pages through the normal page delete and then the folders, deepest first.
alter table public.folders add column if not exists parent_id text references public.folders(id) on delete cascade;
create index if not exists folders_parent_idx on public.folders (project_id, parent_id, position, created_at);

-- ── The tree stays a tree ───────────────────────────────────────────────────
-- The API refuses a folder going inside itself or one of its own folders, but
-- two moves made at the same moment (A into B, B into A) would each pass that
-- check. This trigger is the safety net: moves of one project's folders take a
-- per-project lock, so the second one waits for the first to commit and then
-- sees it (every statement in a plpgsql function gets a fresh snapshot under
-- the default READ COMMITTED isolation).
create or replace function public.folders_check_parent() returns trigger
language plpgsql as $$
declare
  parent_project text;
begin
  -- nothing about the tree changed: renames and reorders pass straight through
  if tg_op = 'UPDATE'
     and new.parent_id is not distinct from old.parent_id
     and new.project_id is not distinct from old.project_id then
    return new;
  end if;

  perform pg_advisory_xact_lock(hashtext('redline.folders:' || new.project_id));

  -- a folder that holds folders can't leave its project without them
  if tg_op = 'UPDATE' and new.project_id is distinct from old.project_id
     and exists (select 1 from public.folders where parent_id = new.id) then
    raise exception 'A folder with folders inside can''t move to another project.' using errcode = 'check_violation';
  end if;

  if new.parent_id is null then
    return new;
  end if;

  if new.parent_id = new.id then
    raise exception 'A folder can''t go inside itself or one of its own folders.' using errcode = 'check_violation';
  end if;

  select project_id into parent_project from public.folders where id = new.parent_id;
  if parent_project is null then
    raise exception 'That folder doesn''t exist in this project.' using errcode = 'foreign_key_violation';
  end if;
  if parent_project <> new.project_id then
    raise exception 'A folder can only go inside a folder of the same project.' using errcode = 'check_violation';
  end if;

  -- the new parent must not be one of this folder's descendants
  if exists (
    with recursive below(id) as (
      select f.id from public.folders f where f.parent_id = new.id
      union
      select f.id from public.folders f join below b on f.parent_id = b.id
    )
    select 1 from below where id = new.parent_id
  ) then
    raise exception 'A folder can''t go inside itself or one of its own folders.' using errcode = 'check_violation';
  end if;

  return new;
end;
$$;

drop trigger if exists folders_check_parent on public.folders;
create trigger folders_check_parent
  before insert or update of parent_id, project_id on public.folders
  for each row execute function public.folders_check_parent();

-- No RLS changes: folders stay API-only (service key), as in migration 008.
