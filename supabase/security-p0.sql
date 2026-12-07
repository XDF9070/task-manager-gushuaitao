-- ============================================================
-- SmartTask AI V3.0 · P0 安全修复：收紧匿名（anon）数据库权限
--
-- 目的：
--   anon key 是「可公开」的密钥，任何人都能拿到它直接调用 Supabase REST。
--   原来 tasks / subtasks / pomodoro_sessions / task_events / categories
--   这 5 张表都给 anon 开了 using(true) 的全表读写策略，
--   等于登录密码形同虚设 —— 绕过网页直接读改删数据库。
--
-- 本脚本做什么：
--   1. 删除这 5 张表上所有面向 anon / public 的策略
--   2. 确保 RLS 处于开启状态
--   3. 回收 anon 对表与序列的全部权限（连「被 RLS 过滤后的空结果」都不给）
--
-- 本脚本不做什么（严格遵守）：
--   · 不 DROP TABLE / 不 TRUNCATE / 不 DELETE / 不 UPDATE
--   · 不重建数据库，不改表结构，不动任何一条既有任务
--
-- 执行前提（重要）：
--   后端必须改用服务端专属的 SUPABASE_SERVICE_ROLE_KEY 访问数据库，
--   service_role 会绕过 RLS，因此不受本脚本影响。
--   如果后端仍只配 anon key，执行本脚本后页面会「读取失败」——这是预期结果。
--
-- 使用方法：Supabase 控制台 → SQL Editor → New query → 粘贴 → Run
-- ============================================================


-- ---------- 第 1 步：删除所有 anon / public 策略 ----------
do $$
declare
  r record;
  cnt int := 0;
begin
  for r in
    select schemaname, tablename, policyname
      from pg_policies
     where schemaname = 'public'
       and tablename in ('tasks', 'subtasks', 'pomodoro_sessions', 'task_events', 'categories')
       and ('anon' = any(roles) or 'public' = any(roles))
  loop
    execute format('drop policy if exists %I on %I.%I', r.policyname, r.schemaname, r.tablename);
    cnt := cnt + 1;
    raise notice '已删除策略：%.% → %', r.schemaname, r.tablename, r.policyname;
  end loop;
  raise notice '共删除 % 条面向 anon 的策略', cnt;
end $$;


-- ---------- 第 2 步：确保 RLS 已开启 ----------
alter table public.tasks             enable row level security;
alter table public.subtasks          enable row level security;
alter table public.pomodoro_sessions enable row level security;
alter table public.task_events       enable row level security;
alter table public.categories        enable row level security;


-- ---------- 第 3 步：回收 anon 的表级权限 ----------
revoke all on public.tasks             from anon;
revoke all on public.subtasks          from anon;
revoke all on public.pomodoro_sessions from anon;
revoke all on public.task_events       from anon;
revoke all on public.categories        from anon;

-- 回收序列权限（否则 anon 仍可能通过 identity 序列插入）
revoke all on all sequences in schema public from anon;

-- 今后新建的表默认也不授予 anon（失败不影响已有修复，仅提示）
do $$
begin
  execute 'alter default privileges in schema public revoke all on tables from anon';
exception when others then
  raise notice '默认权限调整跳过（当前账号无权限，不影响本次修复）：%', sqlerrm;
end $$;


-- ---------- 第 4 步：让 PostgREST 立即重新加载权限缓存 ----------
notify pgrst, 'reload schema';


-- ---------- 第 5 步：自检 ----------
-- 期望：anon_policies 为 0，且 5 张表 rls_enabled 全为 true
select
  c.relname                                   as table_name,
  c.relrowsecurity                            as rls_enabled,
  count(p.policyname) filter (
    where 'anon' = any(p.roles) or 'public' = any(p.roles)
  )                                           as anon_policies
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
left join pg_policies p
       on p.schemaname = n.nspname and p.tablename = c.relname
where n.nspname = 'public'
  and c.relname in ('tasks', 'subtasks', 'pomodoro_sessions', 'task_events', 'categories')
group by c.relname, c.relrowsecurity
order by c.relname;

-- 数据完整性核对：任务条数应与执行前一致，本脚本不含任何删改语句
select count(*) as tasks_total_after_fix from public.tasks;
