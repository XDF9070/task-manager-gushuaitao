-- ============================================================
-- SmartTask AI V3.0 · 相册迁移「执行后验证」脚本（全部只读）
-- ------------------------------------------------------------
-- 用途：在 Supabase SQL Editor 里逐段选中执行，核对迁移结果。
-- 本脚本只有 SELECT / information_schema 查询，
-- 不含任何 INSERT / UPDATE / DELETE / DDL，可反复执行。
-- ============================================================

-- ------------------------------------------------------------
-- 1. 两张表是否就绪、RLS 是否开启（期望 2 行，rowsecurity 全为 true）
-- ------------------------------------------------------------
select c.relname       as table_name,
       c.relrowsecurity as rls_enabled,
       c.relforcerowsecurity as rls_forced
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public'
   and c.relname in ('albums', 'photos')
 order by c.relname;

-- ------------------------------------------------------------
-- 2. 字段、类型、是否可空、默认值（核对结构与迁移脚本一致）
-- ------------------------------------------------------------
select table_name, ordinal_position, column_name, data_type,
       is_nullable, column_default
  from information_schema.columns
 where table_schema = 'public'
   and table_name in ('albums', 'photos')
 order by table_name, ordinal_position;

-- ------------------------------------------------------------
-- 3. 约束（主键 / 唯一 / 外键；photos.album_id → albums.id ON DELETE SET NULL）
-- ------------------------------------------------------------
select tc.table_name, tc.constraint_name, tc.constraint_type,
       kcu.column_name,
       ccu.table_name  as ref_table,
       ccu.column_name as ref_column,
       rc.delete_rule
  from information_schema.table_constraints tc
  left join information_schema.key_column_usage kcu
         on kcu.constraint_name = tc.constraint_name
        and kcu.table_schema = tc.table_schema
  left join information_schema.constraint_column_usage ccu
         on ccu.constraint_name = tc.constraint_name
        and ccu.table_schema = tc.table_schema
  left join information_schema.referential_constraints rc
         on rc.constraint_name = tc.constraint_name
        and rc.constraint_schema = tc.table_schema
 where tc.table_schema = 'public'
   and tc.table_name in ('albums', 'photos')
 order by tc.table_name, tc.constraint_type, tc.constraint_name;

-- ------------------------------------------------------------
-- 4. 索引（期望 3 个相册相关索引 + 主键/唯一索引）
-- ------------------------------------------------------------
select tablename, indexname, indexdef
  from pg_indexes
 where schemaname = 'public'
   and tablename in ('albums', 'photos')
 order by tablename, indexname;

-- ------------------------------------------------------------
-- 5. 两表上的策略（期望 **0 行**；有任何 anon/public 行都是问题）
-- ------------------------------------------------------------
select schemaname, tablename, policyname, roles, cmd, qual
  from pg_policies
 where schemaname = 'public'
   and tablename in ('albums', 'photos');

-- ------------------------------------------------------------
-- 6. anon / authenticated 在两张表上的权限（anon 期望 **0 行**）
--    authenticated 若有行也无妨：RLS 已开启且无策略，实际取不到数据。
-- ------------------------------------------------------------
select table_schema, table_name, grantee, privilege_type
  from information_schema.role_table_grants
 where table_schema = 'public'
   and table_name in ('albums', 'photos')
   and grantee in ('anon', 'public')
 order by table_name, grantee, privilege_type;

-- ------------------------------------------------------------
-- 7. Storage bucket 是否为 private（期望 public = false）
-- ------------------------------------------------------------
select id, name, public, file_size_limit, allowed_mime_types, created_at
  from storage.buckets
 where id = 'photos';

-- ------------------------------------------------------------
-- 8. 该桶是否有面向 anon/public 的策略（期望 0 行）
-- ------------------------------------------------------------
select policyname, roles, cmd, qual, with_check
  from pg_policies
 where schemaname = 'storage'
   and tablename = 'objects'
   and (roles && array['anon', 'public']::name[])
   and (coalesce(qual, '') like '%photos%' or coalesce(with_check, '') like '%photos%');

-- ------------------------------------------------------------
-- 9. anon 是否还持有 storage.objects 的权限（期望 0 行）
-- ------------------------------------------------------------
select grantee, privilege_type
  from information_schema.role_table_grants
 where table_schema = 'storage'
   and table_name = 'objects'
   and grantee in ('anon', 'public');

-- ------------------------------------------------------------
-- 10. 原有业务表 RLS 现状（只读，用来确认 P0 未被本次迁移影响）
--     期望：迁移前后这一段的结果完全一致
-- ------------------------------------------------------------
select c.relname as table_name,
       c.relrowsecurity as rls_enabled,
       (select count(*) from pg_policies p
         where p.schemaname = 'public' and p.tablename = c.relname) as policy_count
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public'
   and c.relkind = 'r'
   and c.relname in ('tasks', 'subtasks', 'categories',
                     'pomodoro_sessions', 'task_events')
 order by c.relname;
