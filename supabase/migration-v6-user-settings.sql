-- ============================================================
-- SmartTask AI V3.0 · 用户设置（第六阶段迁移）
-- ------------------------------------------------------------
-- 本脚本做什么：
--   1. 新建 user_settings（用户设置）表：一行代表一个用户
--   2. 背景照片用外键指向 photos(id)，照片被删时自动置空，
--      前端随即回落默认壁纸，不会留下一张打不开的死图
--   3. 建 updated_at 自动维护触发器（复用 public.touch_updated_at）
--   4. 开启 RLS，并回收 anon 的一切权限（与 security-p0.sql 同一策略）
--
-- 本脚本不做什么（严格遵守）：
--   · 不 DROP TABLE / 不 TRUNCATE / 不 DELETE / 不 UPDATE 任何既有数据
--   · 不改 tasks / subtasks / pomodoro_sessions / task_events /
--        categories / albums / photos / body_measurements
--   · 不创建任何面向 anon 的策略（设置只能由服务端 service_role 访问）
--
-- 关于「用户」：
--   本站目前是「统一访问密码 + 单用户」模式，没有账号体系，
--   所以默认只有一行 user_key = 'default'。
--   将来接入多用户时，只要往 user_key 写不同的值即可，不用改表结构。
--
-- 执行前提：
--   后端必须使用 SUPABASE_SERVICE_ROLE_KEY（service_role 绕过 RLS）。
--   若仍只配 anon key，执行本脚本后设置接口会「读取失败」，这是预期结果。
--
-- 使用方法：
--   Supabase 控制台 → SQL Editor → New query → 粘贴全文 → Run
--   看到 "Success. No rows returned" 即成功。可重复执行。
-- ============================================================


-- ============================================================
-- 一、表结构
--   · user_key 唯一：一个用户一行，upsert 靠它定位
--   · prefs 用 jsonb：主题、番茄钟、其它个性化项先放这里，
--     不必为每个小开关改一次表结构
-- ============================================================

create table if not exists public.user_settings (
  id                   uuid primary key default gen_random_uuid(),

  -- 用户标识：单用户站点固定 'default'
  user_key             text not null default 'default',

  -- 页面背景：指向相册照片；照片删除后外键置空 → 背景回落默认壁纸
  background_photo_id  uuid references public.photos(id) on delete set null,
  background_name      text,

  -- 预留：其它个性化设置（theme / pomodoro / 首页模块顺序等）
  prefs                jsonb not null default '{}'::jsonb,

  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),

  constraint user_settings_user_key_key unique (user_key)
);

comment on table  public.user_settings is '用户设置 · 页面背景等个性化偏好（每用户一行）';
comment on column public.user_settings.user_key is '用户标识，单用户站点固定 default';
comment on column public.user_settings.background_photo_id is '页面背景所用的相册照片 id，照片删除后自动置空';
comment on column public.user_settings.background_name is '背景照片名称快照，照片被删后仍能显示「曾用过哪张」';
comment on column public.user_settings.prefs is '预留的其它个性化设置（jsonb）';

-- ============================================================
-- 二、索引
--   · user_key 的唯一约束已自带索引，这里只补外键列
-- ============================================================
create index if not exists idx_user_settings_background on public.user_settings (background_photo_id);

-- ============================================================
-- 三、updated_at 自动维护
--   touch_updated_at() 在 migration-v5 已创建；这里再 create or replace
--   一次，保证单独执行本脚本时也不会报「函数不存在」。
-- ============================================================
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_user_settings_touch on public.user_settings;
create trigger trg_user_settings_touch
  before update on public.user_settings
  for each row
  execute function public.touch_updated_at();

-- ============================================================
-- 四、RLS：开启 + 回收 anon（不放任何 anon 策略）
-- ============================================================
alter table public.user_settings enable row level security;

do $$
declare
  pol record;
begin
  for pol in
    select schemaname, tablename, policyname
      from pg_policies
     where schemaname = 'public'
       and tablename = 'user_settings'
       and (roles && array['anon', 'public']::name[])
  loop
    execute format('drop policy if exists %I on %I.%I', pol.policyname, pol.schemaname, pol.tablename);
  end loop;
end $$;

revoke all on public.user_settings from anon;

-- ============================================================
-- 五、让 PostgREST 立即刷新 schema 缓存
-- ============================================================
notify pgrst, 'reload schema';

-- ============================================================
-- 六、自检（执行后看输出）
-- ============================================================
do $$
declare
  has_table boolean;
  rls_on    boolean;
begin
  select exists (
    select 1 from information_schema.tables
     where table_schema = 'public' and table_name = 'user_settings'
  ) into has_table;

  select coalesce((
    select c.relrowsecurity from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relname = 'user_settings'
  ), false) into rls_on;

  if has_table and rls_on then
    raise notice '✅ user_settings 已就绪（RLS 已开启）';
  elsif has_table then
    raise notice '⚠️ user_settings 已建，但 RLS 未开启，请检查上面的报错';
  else
    raise notice '❌ user_settings 创建失败，请检查上面的报错';
  end if;
end $$;