-- ============================================================
-- SmartTask AI V3.0 · 业务数据按用户隔离（第九阶段迁移）
-- ------------------------------------------------------------
-- 本脚本做什么：
--   1. 给 8 张业务表增加 owner_id（归属人 = visitor_roster.id）：
--        tasks / subtasks / categories / task_events /
--        pomodoro_sessions / body_measurements / albums / photos
--   2. 把现有数据回填给管理员「顾帅涛」（找不到则取最早的 admin 角色）
--   3. 把 categories.name 与 albums.album_name 的全局唯一约束
--      改为「同一归属人内唯一」：不同用户可以建立同名分类 / 相册
--   4. user_settings 中旧的单用户行 user_key='default' → 归属人的 roster id
--   5. 为 owner_id 建索引
--
-- 本脚本不做什么：
--   · 不 DROP TABLE / 不 TRUNCATE / 不 DELETE 任何既有数据
--   · 不改 visitor_roster / site_visits 的结构与数据
--   · 不改变 RLS：anon / authenticated 仍然没有任何业务表权限
--     （业务接口由服务端 service_role 统一按登录身份过滤 owner_id）
--   · 可重复执行（幂等）；中途失败可从头再跑
--
-- 执行前提：
--   supabase/migration-v7-visitor-access.sql 已执行
--   supabase/migration-v8-user-management.sql 已执行
--   名册里已有「顾帅涛」（或至少一个 admin 角色）—— 现有数据会归到该账号
--
-- 执行顺序（重要）：
--   1. 先执行本 SQL（旧数据全部归到管理员，管理员当时仍能看到全部数据）
--   2. 再部署新版后端代码（开始按登录身份过滤 owner_id）
--
-- 执行方法：
--   Supabase 控制台 → SQL Editor → New query → 粘贴全文 → Run
--   看到 "Success. No rows returned" 即成功
-- ============================================================


-- ============================================================
-- 一、业务表增加 owner_id（可空：用户被删除时置空，数据不会跟着消失）
-- ============================================================

alter table public.tasks
  add column if not exists owner_id uuid references public.visitor_roster(id) on delete set null;
alter table public.subtasks
  add column if not exists owner_id uuid references public.visitor_roster(id) on delete set null;
alter table public.categories
  add column if not exists owner_id uuid references public.visitor_roster(id) on delete set null;
alter table public.task_events
  add column if not exists owner_id uuid references public.visitor_roster(id) on delete set null;
alter table public.pomodoro_sessions
  add column if not exists owner_id uuid references public.visitor_roster(id) on delete set null;
alter table public.body_measurements
  add column if not exists owner_id uuid references public.visitor_roster(id) on delete set null;
alter table public.albums
  add column if not exists owner_id uuid references public.visitor_roster(id) on delete set null;
alter table public.photos
  add column if not exists owner_id uuid references public.visitor_roster(id) on delete set null;

comment on column public.tasks.owner_id             is '数据归属人（visitor_roster.id）';
comment on column public.subtasks.owner_id          is '数据归属人（与所属任务一致）';
comment on column public.categories.owner_id        is '数据归属人（分类按人独立）';
comment on column public.task_events.owner_id       is '数据归属人（热力图按人统计）';
comment on column public.pomodoro_sessions.owner_id is '数据归属人（专注统计按人独立）';
comment on column public.body_measurements.owner_id is '数据归属人';
comment on column public.albums.owner_id            is '数据归属人（相册按人独立）';
comment on column public.photos.owner_id            is '数据归属人（照片按人独立）';


-- ============================================================
-- 二、回填：现有数据全部归给管理员「顾帅涛」
-- ============================================================

do $$
declare
  v_owner uuid;
begin
  select id into v_owner
    from public.visitor_roster
   where name = '顾帅涛'
   limit 1;

  if v_owner is null then
    select id into v_owner
      from public.visitor_roster
     where role = 'admin'
     order by created_at nulls last, id
     limit 1;
  end if;

  if v_owner is null then
    raise exception '未找到管理员账号（顾帅涛或 admin 角色）。请先执行 migration-v8 并确认名册已导入；本次未改动任何业务数据。';
  end if;

  -- 主表：没有归属人的行都归给管理员
  update public.tasks             set owner_id = v_owner where owner_id is null;
  update public.categories        set owner_id = v_owner where owner_id is null;
  update public.albums            set owner_id = v_owner where owner_id is null;
  update public.photos            set owner_id = v_owner where owner_id is null;
  update public.body_measurements set owner_id = v_owner where owner_id is null;

  -- 子表 / 事件 / 番茄钟：能追溯任务归属的跟随任务，其余归管理员
  update public.subtasks s
     set owner_id = t.owner_id
    from public.tasks t
   where s.task_id = t.id and s.owner_id is null and t.owner_id is not null;

  update public.task_events e
     set owner_id = t.owner_id
    from public.tasks t
   where e.task_id = t.id and e.owner_id is null and t.owner_id is not null;

  update public.pomodoro_sessions p
     set owner_id = t.owner_id
    from public.tasks t
   where p.task_id = t.id and p.owner_id is null and t.owner_id is not null;

  update public.subtasks          set owner_id = v_owner where owner_id is null;
  update public.task_events       set owner_id = v_owner where owner_id is null;
  update public.pomodoro_sessions set owner_id = v_owner where owner_id is null;

  -- 用户设置：旧的单用户行（user_key = 'default'）改为归属人的 roster id
  update public.user_settings
     set user_key = v_owner::text,
         updated_at = now()
   where user_key = 'default'
     and not exists (
       select 1 from public.user_settings where user_key = v_owner::text
     );

  raise notice '已把现有业务数据归属到管理员 %', v_owner;
end $$;


-- ============================================================
-- 三、唯一约束改为「同一归属人内唯一」
--   原来：分类名、相册名全站唯一 → 同学建同名相册会 409
--   现在：(owner_id, name) / (owner_id, album_name) 唯一
-- ============================================================

alter table public.categories drop constraint if exists categories_name_key;
alter table public.albums     drop constraint if exists albums_album_name_key;

create unique index if not exists categories_owner_name_uidx
  on public.categories (owner_id, name);
create unique index if not exists albums_owner_album_name_uidx
  on public.albums (owner_id, album_name);


-- ============================================================
-- 四、索引（按归属人过滤）
-- ============================================================

create index if not exists idx_tasks_owner_id             on public.tasks (owner_id);
create index if not exists idx_subtasks_owner_id          on public.subtasks (owner_id);
create index if not exists idx_task_events_owner_id       on public.task_events (owner_id);
create index if not exists idx_pomodoro_sessions_owner_id on public.pomodoro_sessions (owner_id);
create index if not exists idx_body_measurements_owner_id on public.body_measurements (owner_id);
create index if not exists idx_albums_owner_id            on public.albums (owner_id);
create index if not exists idx_photos_owner_id            on public.photos (owner_id);
create index if not exists idx_photos_owner_album         on public.photos (owner_id, album_name);


-- ============================================================
-- 五、刷新 PostgREST schema 缓存
-- ============================================================

notify pgrst, 'reload schema';


-- ============================================================
-- 六、自检（只读查询，应全部为 0）
-- ============================================================

select 'tasks' as table_name, count(*) as missing_owner from public.tasks where owner_id is null
union all
select 'subtasks', count(*) from public.subtasks where owner_id is null
union all
select 'categories', count(*) from public.categories where owner_id is null
union all
select 'task_events', count(*) from public.task_events where owner_id is null
union all
select 'pomodoro_sessions', count(*) from public.pomodoro_sessions where owner_id is null
union all
select 'body_measurements', count(*) from public.body_measurements where owner_id is null
union all
select 'albums', count(*) from public.albums where owner_id is null
union all
select 'photos', count(*) from public.photos where owner_id is null;

select r.name, r.role,
       (select count(*) from public.tasks t where t.owner_id = r.id) as tasks,
       (select count(*) from public.albums a where a.owner_id = r.id) as albums,
       (select count(*) from public.photos p where p.owner_id = r.id) as photos,
       (select count(*) from public.user_settings s where s.user_key = r.id::text) as settings
  from public.visitor_roster r
 where r.role = 'admin'
    or exists (select 1 from public.tasks t where t.owner_id = r.id)
    or exists (select 1 from public.albums a where a.owner_id = r.id)
    or exists (select 1 from public.user_settings s where s.user_key = r.id::text)
 order by r.role, r.name;
