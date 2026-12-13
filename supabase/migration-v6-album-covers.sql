-- ============================================================
-- SmartTask AI V3.0 · 相册封面 / 独立背景（v6）
-- ------------------------------------------------------------
-- 作用：给 albums 表补 5 个字段，让每个相册拥有独立封面与独立背景。
--
-- 安全声明（逐条可核对）：
--   1. 只有 ALTER TABLE ... ADD COLUMN IF NOT EXISTS，可重复执行
--   2. 全文没有 DROP / TRUNCATE / DELETE / UPDATE / INSERT
--   3. 不触碰 tasks / subtasks / categories / pomodoro_sessions / task_events
--   4. 不新建 RLS 策略、不 grant 给 anon，两张表的 RLS 状态与策略数完全不变
--   5. 不新建 bucket：封面/背景复用现有私有桶 photos（cover/ 与 bg/ 前缀区分）
--   6. 不影响既有数据：新列默认 NULL，旧相册自动使用系统默认封面/背景
--
-- 执行前提：
--   · 已经执行过 migration-v4-album.sql（albums / photos 表与私有桶 photos 已存在）
--   · 后端使用 SUPABASE_SERVICE_ROLE_KEY（本脚本不改权限，仅加列）
--
-- 执行方式：Supabase Dashboard → SQL Editor → New query → 全文粘贴 → Run
-- 期望结果：Success. No rows returned
-- ============================================================

alter table public.albums
  add column if not exists cover_path      text,
  add column if not exists cover_type      text,
  add column if not exists background_path text,
  add column if not exists background_type text,
  add column if not exists updated_at      timestamptz;

comment on column public.albums.cover_path      is '封面图 Storage 对象路径（bucket: photos，前缀 cover/）；NULL = 使用系统默认封面';
comment on column public.albums.cover_type      is '封面图 MIME 类型，仅 image/jpeg|image/png|image/webp';
comment on column public.albums.background_path is '相册详情页背景 Storage 对象路径（bucket: photos，前缀 bg/）；NULL = 使用系统默认背景';
comment on column public.albums.background_type is '背景图 MIME 类型，仅 image/jpeg|image/png|image/webp';
comment on column public.albums.updated_at      is '最近一次改名/换封面/换背景时间；旧数据为 NULL，前端回落到 created_at';

-- ------------------------------------------------------------
-- 自检（执行后可单独跑这一段）
-- ------------------------------------------------------------
-- 1) 5 个字段是否就绪（期望 5 行）
-- select column_name, data_type, is_nullable
--   from information_schema.columns
--  where table_schema = 'public' and table_name = 'albums'
--    and column_name in ('cover_path','cover_type','background_path','background_type','updated_at')
--  order by column_name;
--
-- 2) RLS 与策略数未变（期望 albums=true/0、photos=true/0）
-- select c.relname, c.relrowsecurity,
--        (select count(*) from pg_policies p
--          where p.schemaname='public' and p.tablename=c.relname) as policy_count
--   from pg_class c join pg_namespace n on n.oid=c.relnamespace
--  where n.nspname='public' and c.relkind='r'
--    and c.relname in ('albums','photos');
--
-- 3) 私有桶仍在且仍为 private（期望 public=false、file_size_limit=8388608）
-- select id, name, public, file_size_limit, allowed_mime_types
--   from storage.buckets where id = 'photos';
