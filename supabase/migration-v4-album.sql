-- ============================================================
-- SmartTask AI V3.0 · 我的相册（第四阶段迁移）
-- ------------------------------------------------------------
-- 本脚本做什么：
--   1. 新建 albums（相册）与 photos（照片元数据）两张表
--   2. 建索引（按相册、按创建时间）
--   3. 开启 RLS，并回收 anon 的一切权限（与 security-p0.sql 同一策略）
--   4. 创建 private Storage bucket「photos」（public = false）
--   5. 给该 bucket 限制文件大小与 MIME，并删掉所有面向 anon 的 storage 策略
--
-- 本脚本不做什么（严格遵守）：
--   · 不 DROP TABLE / 不 TRUNCATE / 不 DELETE / 不 UPDATE 任何既有数据
--   · 不改 tasks / subtasks / pomodoro_sessions / task_events / categories
--   · 不创建任何面向 anon 的读策略（相册只能由服务端 service_role 访问）
--
-- 执行前提：
--   后端必须使用 SUPABASE_SERVICE_ROLE_KEY（service_role 绕过 RLS）。
--   如果仍只配 anon key，执行本脚本后相册接口会「读取失败」，这是预期结果。
--
-- 执行前请先在 Storage 页面确认：没有名为 photos 的既有桶。
--   若已存在且被外部链接引用，本脚本会把它改成 private，旧的公开链接会失效。
--
-- 使用方法：
--   Supabase 控制台 → SQL Editor → New query → 粘贴全文 → Run
--   看到 "Success. No rows returned" 即成功。可重复执行。
-- ============================================================


-- ============================================================
-- 一、表结构
-- ============================================================

create table if not exists public.albums (
  id          uuid primary key default gen_random_uuid(),
  album_name  text not null unique,
  created_at  timestamptz not null default now()
);

comment on table public.albums is '我的相册 · 相册分类';

create table if not exists public.photos (
  id           uuid primary key default gen_random_uuid(),
  album_id     uuid references public.albums(id) on delete set null,
  -- 冗余一份相册名：删除相册时照片转「未分类」，不必依赖 join
  album_name   text not null default '未分类',
  photo_name   text not null,
  -- Storage 对象路径（bucket 内相对路径），唯一，便于按路径删除对象
  photo_path   text not null unique,
  photo_size   bigint not null default 0,
  photo_type   text not null,
  description  text,
  created_at   timestamptz not null default now()
);

comment on table public.photos is '我的相册 · 照片元数据（文件本体在 Storage bucket photos）';
comment on column public.photos.photo_path is 'Storage 对象路径，形如 a/1a2b3c4d5e/1700000000000-ab12cd34.jpg';

-- ============================================================
-- 二、索引（列表按相册筛、按时间排）
-- ============================================================
create index if not exists idx_photos_created_at on public.photos (created_at desc);
create index if not exists idx_photos_album_name on public.photos (album_name);
create index if not exists idx_photos_album_id   on public.photos (album_id);

-- ============================================================
-- 三、RLS：开启 + 回收 anon（不放任何 anon 策略）
-- ============================================================
alter table public.albums enable row level security;
alter table public.photos enable row level security;

do $$
declare
  pol record;
begin
  -- 万一有人手工建过匿名策略，一并删掉（不删表、不删数据）
  for pol in
    select schemaname, tablename, policyname
      from pg_policies
     where schemaname = 'public'
       and tablename in ('albums', 'photos')
       and (roles && array['anon', 'public']::name[])
  loop
    execute format('drop policy if exists %I on %I.%I', pol.policyname, pol.schemaname, pol.tablename);
  end loop;
end $$;

revoke all on public.albums from anon;
revoke all on public.photos from anon;

-- 序列（如果将来改用 bigserial）
do $$
declare
  s text;
begin
  for s in
    select c.relname from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind = 'S'
     and c.relname like any (array['albums%', 'photos%'])
  loop
    execute format('revoke all on sequence public.%I from anon', s);
  end loop;
end $$;

-- ============================================================
-- 四、Storage：创建 private bucket
--    public = false  → 没有永久公开 URL，只能用 signed URL 访问
-- ============================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'photos',
  'photos',
  false,
  8388608,                                             -- 8 MB
  array['image/jpeg', 'image/png', 'image/webp']       -- 与服务端校验保持一致
)
on conflict (id) do update
  set public             = false,                       -- 万一之前被建成公开，强制收回
      file_size_limit    = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- ============================================================
-- 五、Storage 策略：删掉 anon 对该 bucket 的一切访问
--   service_role 不受 RLS 限制，后端签名/上传/删除都照常工作
-- ============================================================
do $$
declare
  pol record;
begin
  for pol in
    select policyname
      from pg_policies
     where schemaname = 'storage'
       and tablename  = 'objects'
       and (roles && array['anon', 'public']::name[])
       and (coalesce(qual, '') like '%photos%' or coalesce(with_check, '') like '%photos%')
  loop
    execute format('drop policy if exists %I on storage.objects', pol.policyname);
  end loop;
end $$;

-- 兜底：即便日后有人给 anon 开了 objects 策略，也不授予 photos 桶的访问
-- （policy 只是过滤，权限本身也要收掉）
-- 注意：这是一条「全局」回收，作用范围不限于 photos 桶；当前项目没有任何依赖
-- anon 直连 Storage 的功能，因此无副作用。若将来要新增公开桶，需单独授权。
-- 用异常块包住：若执行账号对 storage.objects 无 owner 权限，只跳过这一句，
-- 不会让前面已建好的表与桶整体回滚。
do $$
begin
  execute 'revoke all on storage.objects from anon';
  raise notice '已回收 anon 对 storage.objects 的权限';
exception
  when insufficient_privilege then
    raise notice '跳过全局 revoke（账号权限不足）；桶已为 private 且无 anon 策略，匿名仍不可访问';
end $$;

-- ============================================================
-- 六、让 PostgREST 立即刷新 schema 缓存
-- ============================================================
notify pgrst, 'reload schema';

-- ============================================================
-- 七、自检（执行后跑 supabase/verify-v4-album.sql，全部只读）
--   期望：
--     · albums / photos 两表存在，且 rowsecurity = true
--     · 两表的 anon 权限数量 = 0
--     · storage.buckets 中 photos.public = false
--     · 涉及 photos 的 anon 策略 = 0 条
-- ============================================================

