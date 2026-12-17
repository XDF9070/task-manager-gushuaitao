-- ============================================================
-- SmartTask AI V3.0 · 名册核验与访问日志（公开安全版）
--
-- 本文件只创建表结构与权限，不包含任何真实学生或教师姓名。
-- 真实名册请使用单独交付的 visitor-roster-import.private.sql 导入，
-- 不要把私有名册文件上传到公开 GitHub 仓库。
--
-- 不修改任何原有任务、相册或用户设置数据。
-- ============================================================

create table if not exists public.visitor_roster (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  role text not null check (role in ('student', 'teacher')),
  class_name text not null default '软件工程（专升本）2602班',
  enabled boolean not null default true,
  created_at timestamptz not null default now()
);

create unique index if not exists visitor_roster_name_unique_idx
  on public.visitor_roster (name);

create table if not exists public.site_visits (
  id uuid primary key default gen_random_uuid(),
  visitor_id uuid references public.visitor_roster(id) on delete set null,
  name_snapshot text not null default '',
  role text check (role is null or role in ('student', 'teacher')),
  event text not null check (event in ('page_view', 'access_granted', 'access_denied')),
  result text not null check (result in ('success', 'denied')),
  path text not null default '/',
  anonymous_id text not null default '',
  user_agent text not null default '',
  ip_hash text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists site_visits_created_at_idx
  on public.site_visits (created_at desc);
create index if not exists site_visits_name_snapshot_idx
  on public.site_visits (name_snapshot);
create index if not exists site_visits_visitor_id_idx
  on public.site_visits (visitor_id);

comment on table public.visitor_roster is '课程演示访客名册；仅后端 service_role 可查询';
comment on table public.site_visits is '课程演示访问日志；IP 仅保存 HMAC 哈希，不保存明文';
comment on column public.site_visits.name_snapshot is '访问时记录的姓名；失败核验可能是访客自行输入的未知名称';

alter table public.visitor_roster enable row level security;
alter table public.site_visits enable row level security;
revoke all on public.visitor_roster from anon, authenticated;
revoke all on public.site_visits from anon, authenticated;

-- 后端只查询名册、写入日志和查询日志；浏览器角色没有任何权限。
grant select on public.visitor_roster to service_role;
grant select, insert on public.site_visits to service_role;

notify pgrst, 'reload schema';

-- 结构自检：两张表均应显示 rls_enabled=true。
select tablename, rowsecurity as rls_enabled
from pg_tables
where schemaname = 'public'
  and tablename in ('visitor_roster', 'site_visits')
order by tablename;
