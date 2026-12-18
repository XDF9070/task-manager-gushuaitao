-- ============================================================
-- 智能任务管理系统 V3.0 · 用户管理（管理员后台）增量迁移
-- ------------------------------------------------------------
-- 本脚本做什么：
--   1. visitor_roster 增加 3 个可空/默认值字段：
--        password_hash  —— 用户独立密码的 scrypt 哈希（为空=用站点默认口令）
--        last_login_at  —— 最近登录时间（登录成功时更新）
--        updated_at     —— 最近更新时间（管理员编辑用户时更新）
--   2. 角色约束由 student/teacher 扩展为 student/teacher/admin
--   3. site_visits 的 role 约束允许 admin；
--      event 约束增加 user_created / user_updated / user_deleted 审计事件
--   4. 给 service_role 增加 visitor_roster 的增删改权限
--   5. 把默认管理员账号（顾帅涛）提升为 admin 角色
--
-- 本脚本不做什么（严格遵守）：
--   · 不 DROP TABLE / 不 TRUNCATE / 不 DELETE 任何既有数据
--   · 不改 tasks / subtasks / categories / pomodoro_sessions / task_events /
--        albums / photos / body_measurements / user_settings
--   · 不改变 RLS 策略：anon / authenticated 仍然没有任何权限
--   · 所有语句可重复执行（幂等），执行一半失败可从头再跑
--
-- 执行方法：
--   Supabase 控制台 → SQL Editor → New query → 粘贴全文 → Run
--   看到 "Success. No rows returned" 即成功
-- ============================================================

-- ============================================================
-- 一、visitor_roster 表扩展
-- ============================================================

alter table public.visitor_roster add column if not exists password_hash text;
alter table public.visitor_roster add column if not exists last_login_at timestamptz;
alter table public.visitor_roster add column if not exists updated_at timestamptz not null default now();

comment on column public.visitor_roster.password_hash is '独立密码 scrypt 哈希；为空表示使用站点默认口令（student/admin=访问密码，teacher=教师口令）';
comment on column public.visitor_roster.last_login_at is '最近一次登录成功的时间';
comment on column public.visitor_roster.updated_at is '最近一次被管理员修改的时间';
comment on column public.visitor_roster.role is '角色：student 学生 / teacher 教师 / admin 管理员';

-- ============================================================
-- 二、更新 CHECK 约束（角色、审计事件）
-- ============================================================

do $$
declare
  r record;
begin
  -- visitor_roster.role：允许 admin
  for r in
    select conname from pg_constraint
     where conrelid = 'public.visitor_roster'::regclass
       and contype = 'c'
       and pg_get_constraintdef(oid) ilike '%role%'
  loop
    execute format('alter table public.visitor_roster drop constraint %I', r.conname);
  end loop;
  alter table public.visitor_roster
    add constraint visitor_roster_role_check check (role in ('student', 'teacher', 'admin'));

  -- site_visits.role：允许 admin
  for r in
    select conname from pg_constraint
     where conrelid = 'public.site_visits'::regclass
       and contype = 'c'
       and pg_get_constraintdef(oid) ilike '%role%'
  loop
    execute format('alter table public.site_visits drop constraint %I', r.conname);
  end loop;
  alter table public.site_visits
    add constraint site_visits_role_check check (role is null or role in ('student', 'teacher', 'admin'));

  -- site_visits.event：增加用户管理审计事件
  for r in
    select conname from pg_constraint
     where conrelid = 'public.site_visits'::regclass
       and contype = 'c'
       and pg_get_constraintdef(oid) ilike '%event%'
  loop
    execute format('alter table public.site_visits drop constraint %I', r.conname);
  end loop;
  alter table public.site_visits
    add constraint site_visits_event_check check (event in (
      'page_view', 'access_granted', 'access_denied',
      'user_created', 'user_updated', 'user_deleted'
    ));
end $$;

-- ============================================================
-- 三、权限（RLS 保持不变；只给服务端 service_role 增删改查）
-- ============================================================

alter table public.visitor_roster enable row level security;
alter table public.site_visits enable row level security;
revoke all on public.visitor_roster from anon, authenticated;
revoke all on public.site_visits from anon, authenticated;

grant select, insert, update, delete on public.visitor_roster to service_role;
grant select, insert on public.site_visits to service_role;

notify pgrst, 'reload schema';

-- ============================================================
-- 四、把默认管理员提升为 admin 角色（按需修改姓名）
--   执行后该账号登录请使用登录页的「管理员入口」；
--   如果不想用管理员入口，也可以在「用户管理」里再改回学生。
-- ============================================================

update public.visitor_roster
   set role = 'admin', updated_at = now()
 where name = '顾帅涛'
   and role = 'student';

-- ============================================================
-- 五、自检
-- ============================================================
select role, count(*) as users
  from public.visitor_roster
 group by role
 order by role;

select conname, pg_get_constraintdef(oid) as definition
  from pg_constraint
 where conrelid in ('public.visitor_roster'::regclass, 'public.site_visits'::regclass)
   and contype = 'c'
 order by conname;

select column_name, data_type
  from information_schema.columns
 where table_schema = 'public'
   and table_name = 'visitor_roster'
   and column_name in ('password_hash', 'last_login_at', 'updated_at')
 order by column_name;