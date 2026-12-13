-- ============================================================
-- SmartTask AI V3.0 · v6 相册封面/背景 · 执行后只读校验
-- ------------------------------------------------------------
-- 用法：整段粘贴到 Supabase SQL Editor 执行一次，会输出 7 行「检查项 | 结果 | 期望」。
-- 全部为 SELECT，不写数据、不改权限、不改结构，可反复执行。
--
-- 逐行对照：
--   1 v6 新列数量          → 5
--   2 albums 的 RLS        → true
--   3 albums 的策略数      → 0
--   4 photos 的 RLS        → true
--   5 photos 的策略数      → 0
--   6 anon 对两表权限      → 无
--   7 私有桶 photos        → private | 8388608 | 3
-- ============================================================

with cols as (
  select count(*)::int as n
    from information_schema.columns
   where table_schema = 'public' and table_name = 'albums'
     and column_name in ('cover_path','cover_type','background_path','background_type','updated_at')
),
tbl as (
  select c.relname,
         c.relrowsecurity,
         (select count(*)::int from pg_policies p
           where p.schemaname = 'public' and p.tablename = c.relname) as policy_count
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind = 'r'
     and c.relname in ('albums','photos')
),
priv as (
  select coalesce(
           (select 'private' from storage.buckets where id = 'photos' and public = false),
           (select 'PUBLIC!' from storage.buckets where id = 'photos' and public = true),
           'MISSING'
         ) as bucket_state
),
bmeta as (
  select file_size_limit,
         coalesce(array_length(allowed_mime_types, 1), 0) as mime_count
    from storage.buckets where id = 'photos'
),
anon_priv as (
  select coalesce(
           (select string_agg(distinct privilege_type, ',')
              from information_schema.role_table_grants
             where table_schema = 'public'
               and table_name in ('albums','photos')
               and grantee in ('anon','PUBLIC')),
           '无'
         ) as anon_on_tables
)
select 1 as "#", 'v6 新列数量' as "检查项",
       (select n::text from cols) as "实际",
       '5' as "期望"
union all
select 2, 'albums 的 RLS',
       coalesce((select relrowsecurity::text from tbl where relname = 'albums'), 'missing'),
       'true'
union all
select 3, 'albums 的策略数',
       coalesce((select policy_count::text from tbl where relname = 'albums'), 'missing'),
       '0'
union all
select 4, 'photos 的 RLS',
       coalesce((select relrowsecurity::text from tbl where relname = 'photos'), 'missing'),
       'true'
union all
select 5, 'photos 的策略数',
       coalesce((select policy_count::text from tbl where relname = 'photos'), 'missing'),
       '0'
union all
select 6, 'anon 对 albums/photos 的权限',
       (select anon_on_tables from anon_priv),
       '无'
union all
select 7, '私有桶 photos（状态 | 上限 | MIME 数）',
       (select bucket_state || ' | ' || coalesce(bmeta.file_size_limit::text, '?') || ' | ' || coalesce(bmeta.mime_count::text, '?')
          from priv left join bmeta on true),
       'private | 8388608 | 3'
order by 1;
