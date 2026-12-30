-- ============================================================
-- SmartTask AI V3.0 · 伴学空间（学习晒图 + 树洞对讲机）迁移
-- ------------------------------------------------------------
-- 本脚本做什么：
--   1. 新建伴学空间 4 张独立业务表（不改任何既有表结构）：
--        buddy_posts           学习晒图帖子（可带 1 张图片）
--        buddy_post_likes      晒图点赞（同一用户对同一帖子最多 1 次）
--        buddy_post_comments   晒图评论
--        buddy_vents           树洞对讲机短句
--   2. 建查询索引（按时间、按帖子、按标签）
--   3. 开启 RLS，回收 anon / authenticated 的一切权限（与 security-p0.sql 同策略）
--      —— 所有读写都只经服务站 /api/buddy/*（service_role 绕过 RLS）
--   4. 创建 private Storage bucket「buddy」（public = false）
--      —— 图片只能用服务端签发的短时 signed URL 访问
--   5. 删除涉及 buddy 桶的匿名 Storage 策略
--   6. notify pgrst 刷新 schema 缓存
--   7. 末尾附只读自检查询
--
-- 本脚本不做什么（严格遵守）：
--   · 不 DROP / TRUNCATE / DELETE / UPDATE 任何既有表与数据
--   · 不改 tasks / subtasks / pomodoro_sessions / task_events / categories
--     / albums / photos / user_settings / visitor_roster / site_visits
--   · 不创建任何面向 anon 的读策略（伴学空间不是 Supabase 直连，全部走服务端）
--
-- 执行前提：
--   后端使用 SUPABASE_SERVICE_ROLE_KEY（现有部署已满足）。
--
-- 使用方法：
--   Supabase 控制台 → SQL Editor → New query → 粘贴全文 → Run
--   看到 "Success. No rows returned" 即成功。可重复执行（幂等）。
-- ============================================================


-- ============================================================
-- 一、表结构
-- ============================================================

create table if not exists public.buddy_posts (
  id           uuid primary key default gen_random_uuid(),
  -- 作者：登录名册账号 visitor_roster.id（文本，兼容旧模式）
  author_id    text not null,
  -- 作者展示名：取登录姓名快照（最多 20 字，服务端截断）
  author_name  text not null,
  -- 标签：高等数学 / 四六级 / 数据结构 / 自习打卡 / 日常记录
  tag          text not null default '自习打卡',
  title        text not null,
  -- 可选配图：Storage bucket「buddy」内对象路径；无图时为 null（前端用渐变封面）
  image_path   text,
  image_type   text,
  image_size   bigint,
  created_at   timestamptz not null default now()
);

comment on table  public.buddy_posts is '伴学空间 · 学习晒图帖子（图片本体在 Storage 私有桶 buddy）';
comment on column public.buddy_posts.image_path is 'Storage 对象路径，形如 <author_id>/p-1700000000000-ab12cd34.jpg';

create table if not exists public.buddy_post_likes (
  id          uuid primary key default gen_random_uuid(),
  post_id     uuid not null references public.buddy_posts(id) on delete cascade,
  user_id     text not null,
  created_at  timestamptz not null default now(),
  constraint buddy_post_likes_post_user_key unique (post_id, user_id)
);

comment on table public.buddy_post_likes is '伴学空间 · 晒图点赞（同一用户对同一帖子最多 1 条）';

create table if not exists public.buddy_post_comments (
  id           uuid primary key default gen_random_uuid(),
  post_id      uuid not null references public.buddy_posts(id) on delete cascade,
  author_id    text not null,
  author_name  text not null,
  content      text not null,
  created_at   timestamptz not null default now()
);

comment on table public.buddy_post_comments is '伴学空间 · 晒图评论';

create table if not exists public.buddy_vents (
  id          uuid primary key default gen_random_uuid(),
  author_id   text not null,
  -- 展示昵称：用户自定义（最多 12 字）或「匿名同学」，绝不自动使用登录真实姓名
  nick        text not null default '匿名同学',
  -- 标签：焦虑 / 求助 / 打气 / 日常
  tag         text not null default '日常',
  content     text not null,
  created_at  timestamptz not null default now()
);

comment on table public.buddy_vents is '伴学空间 · 树洞对讲机（默认匿名展示）';


-- ============================================================
-- 二、索引
-- ============================================================
create index if not exists idx_buddy_posts_created_at   on public.buddy_posts (created_at desc);
create index if not exists idx_buddy_post_likes_post    on public.buddy_post_likes (post_id);
create index if not exists idx_buddy_post_likes_user    on public.buddy_post_likes (user_id);
create index if not exists idx_buddy_post_comments_post on public.buddy_post_comments (post_id, created_at);
create index if not exists idx_buddy_vents_created_at   on public.buddy_vents (created_at desc);
create index if not exists idx_buddy_vents_tag          on public.buddy_vents (tag, created_at desc);


-- ============================================================
-- 三、RLS：开启 + 删掉任何面向 anon 的策略 + 回收权限
-- ============================================================
alter table public.buddy_posts           enable row level security;
alter table public.buddy_post_likes      enable row level security;
alter table public.buddy_post_comments   enable row level security;
alter table public.buddy_vents           enable row level security;

do $$
declare
  pol record;
begin
  for pol in
    select schemaname, tablename, policyname
      from pg_policies
     where schemaname = 'public'
       and tablename in ('buddy_posts', 'buddy_post_likes', 'buddy_post_comments', 'buddy_vents')
       and (roles && array['anon', 'public']::name[])
  loop
    execute format('drop policy if exists %I on %I.%I', pol.policyname, pol.schemaname, pol.tablename);
  end loop;
end $$;

revoke all on public.buddy_posts          from anon, authenticated;
revoke all on public.buddy_post_likes     from anon, authenticated;
revoke all on public.buddy_post_comments  from anon, authenticated;
revoke all on public.buddy_vents          from anon, authenticated;


-- ============================================================
-- 四、Storage：创建 private bucket「buddy」
--    public = false → 没有永久公开 URL，只能用服务端签发的短时 signed URL
--    单张图片上限 2 MB（与 routes/buddy-space.js 的 IMG_MAX_BYTES 一致）
-- ============================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'buddy',
  'buddy',
  false,
  2097152,                                             -- 2 MB
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update
  set public             = false,
      file_size_limit    = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;


-- ============================================================
-- 五、Storage 策略：删掉涉及 buddy 桶的匿名策略 + 兜底回收 anon 权限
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
       and (coalesce(qual, '') like '%buddy%' or coalesce(with_check, '') like '%buddy%')
  loop
    execute format('drop policy if exists %I on storage.objects', pol.policyname);
  end loop;
end $$;

do $$
begin
  execute 'revoke all on storage.objects from anon';
  raise notice '已回收 anon 对 storage.objects 的权限';
exception
  when insufficient_privilege then
    raise notice '跳过全局 revoke（账号权限不足）；buddy 桶已为 private 且无 anon 策略，匿名仍不可访问';
end $$;


-- ============================================================
-- 六、让 PostgREST 立即刷新 schema 缓存
-- ============================================================
notify pgrst, 'reload schema';


-- ============================================================
-- 七、只读自检（期望结果见每行注释）
-- ============================================================
-- 1) 4 张表均存在且 rowsecurity = true
select tablename, rowsecurity
  from pg_tables
 where schemaname = 'public'
   and tablename in ('buddy_posts', 'buddy_post_likes', 'buddy_post_comments', 'buddy_vents')
 order by tablename;

-- 2) 4 张表对 anon / authenticated 已无任何权限（期望 0 行）
select table_name, grantee, privilege_type
  from information_schema.role_table_grants
 where table_schema = 'public'
   and table_name in ('buddy_posts', 'buddy_post_likes', 'buddy_post_comments', 'buddy_vents')
   and grantee in ('anon', 'authenticated');

-- 3) buddy 桶为 private，且限制了大小与 MIME
select id, public, file_size_limit, allowed_mime_types
  from storage.buckets
 where id = 'buddy';

-- 4) 涉及 buddy 桶的匿名 Storage 策略数量（期望 0）
select count(*) as anon_buddy_policies
  from pg_policies
 where schemaname = 'storage'
   and tablename = 'objects'
   and (roles && array['anon', 'public']::name[])
   and (coalesce(qual, '') like '%buddy%' or coalesce(with_check, '') like '%buddy%');
