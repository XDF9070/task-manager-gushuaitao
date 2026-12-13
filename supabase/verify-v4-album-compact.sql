-- ============================================================
-- 相册迁移 v4 一次性自检（只读，不改任何数据）
-- 用法：Supabase → SQL Editor → New query → 粘贴全文 → Run
-- 结果是一张两列表：检查项 / 实际值，逐行对照「期望」即可
-- ============================================================

select "检查项" as "检查项", "实际值" as "实际值"
from (
  select 1 as ord, '1 表就绪(期望 2)' as "检查项",
         (select count(*)::text from information_schema.tables
           where table_schema = 'public' and table_name in ('albums', 'photos')) as "实际值"

  union all
  select 2, '2 两表RLS(期望 albums=true, photos=true)',
         coalesce((select string_agg(c.relname || '=' || c.relrowsecurity::text, ', ' order by c.relname)
                     from pg_class c
                    where c.relnamespace = 'public'::regnamespace
                      and c.relkind = 'r'
                      and c.relname in ('albums', 'photos')), '(缺表)')

  union all
  select 3, '3 两表策略数(期望 0)',
         (select count(*)::text from pg_policies
           where schemaname = 'public' and tablename in ('albums', 'photos'))

  union all
  select 4, '4 anon对两表权限(期望 无)',
         coalesce(nullif(concat_ws(', ',
           case when has_table_privilege('anon', 'public.albums', 'select') then 'albums:select' end,
           case when has_table_privilege('anon', 'public.albums', 'insert,update,delete') then 'albums:write' end,
           case when has_table_privilege('anon', 'public.photos', 'select') then 'photos:select' end,
           case when has_table_privilege('anon', 'public.photos', 'insert,update,delete') then 'photos:write' end
         ), ''), '无')

  union all
  select 5, '5 photos桶 public(期望 false)',
         coalesce((select "public"::text from storage.buckets where id = 'photos'), '(桶不存在)')

  union all
  select 6, '6 桶大小上限字节(期望 8388608)',
         coalesce((select file_size_limit::text from storage.buckets where id = 'photos'), '-')

  union all
  select 7, '7 桶允许MIME种类(期望 3)',
         coalesce((select array_length(allowed_mime_types, 1)::text from storage.buckets where id = 'photos'), '0')

  union all
  select 8, '8 原有五表 RLS/策略数(期望 全 true/0)',
         coalesce((select string_agg(c.relname || '=' || c.relrowsecurity::text || '/' ||
                    (select count(*) from pg_policies p
                      where p.schemaname = 'public' and p.tablename = c.relname)::text, ' ' order by c.relname)
                     from pg_class c
                    where c.relnamespace = 'public'::regnamespace
                      and c.relkind = 'r'
                      and c.relname in ('tasks', 'subtasks', 'categories', 'pomodoro_sessions', 'task_events')), '(缺表)')

  union all
  select 9, '9 anon对 storage.objects 权限(期望 无)',
         coalesce(nullif(concat_ws(', ',
           case when has_table_privilege('anon', 'storage.objects', 'select') then 'select' end,
           case when has_table_privilege('anon', 'storage.objects', 'insert') then 'insert' end,
           case when has_table_privilege('anon', 'storage.objects', 'update') then 'update' end,
           case when has_table_privilege('anon', 'storage.objects', 'delete') then 'delete' end
         ), ''), '无')
) t
order by ord;
