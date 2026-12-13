-- ============================================================
-- Storage 层补充核查（只读，不改数据）
-- 目的：判断 anon 对 storage.objects 的 GRANT 是否可被真正利用
-- 结论逻辑：
--   RLS=true 且 策略总数=0            → 不会被利用（GRANT 形同虚设，安全）
--   RLS=true 且 存在 anon/public 策略 → 需要收紧（有风险）
--   RLS=false                          → 严重，必须立即 enable
-- ============================================================

with checks as (
  select 1 as ord, '1 storage.objects RLS(期望 true)' as "检查项",
         coalesce((select c.relrowsecurity::text from pg_class c
                    where c.oid = 'storage.objects'::regclass), '?') as "实际值"
  union all
  select 2, '2 storage.objects 策略总数(期望 0)',
         (select count(*)::text from pg_policies
           where schemaname = 'storage' and tablename = 'objects')
  union all
  select 3, '3 含 anon/public 角色的策略(期望 无)',
         coalesce((select string_agg(p.policyname || '[' || array_to_string(p.roles, ',') || ']', ' | ')
                     from pg_policies p
                    where p.schemaname = 'storage' and p.tablename = 'objects'
                      and (p.roles::text like '%anon%' or p.roles::text like '%public%')), '无')
  union all
  select 4, '4 全部策略明细(供核对)',
         coalesce((select string_agg(p.policyname || ':' || p.cmd, ' | ')
                     from pg_policies p
                    where p.schemaname = 'storage' and p.tablename = 'objects'), '无')
  union all
  select 5, '5 photos 桶内对象数(供参考)',
         coalesce((select count(*)::text from storage.objects where bucket_id = 'photos'), '0')
  union all
  select 6, '6 photos 桶是否存在且私有(期望 存在且 false)',
         coalesce((select '存在 public=' || "public"::text from storage.buckets where id = 'photos'), '(桶不存在)')
)
select "检查项", "实际值" from checks order by ord;
