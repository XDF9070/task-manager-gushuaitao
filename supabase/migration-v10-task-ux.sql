-- ============================================================
-- V3.0 任务体验优化（第 1~2 步）SQL 变更
--   1) 顶栏响应式 / 用户切换下拉搜索：纯前端改动，不动数据库
--   2) 逾期任务顺延、重复任务「今日待打卡」：不改表结构、不迁移数据
-- 本脚本只新增两个可选查询索引（可重复执行），不修改任何业务数据
-- 在 Supabase → SQL Editor 整段执行即可；不执行也不影响功能
-- ============================================================

-- 按归属人 + 截止日期查询/顺延（今日页、计划页、逾期列表）
create index if not exists idx_tasks_owner_due
  on public.tasks (owner_id, due_date);

-- 同一重复系列按截止日期查重（完成后生成下一周期）
create index if not exists idx_tasks_owner_series_due
  on public.tasks (owner_id, series_id, due_date);

-- 核对索引是否已创建
select indexname, indexdef
from pg_indexes
where schemaname = 'public'
  and tablename = 'tasks'
  and indexname in ('idx_tasks_owner_due', 'idx_tasks_owner_series_due');

-- 只读核对：当前未完成任务里，一次性任务与重复任务各有多少逾期
-- 完成状态列名为 completed（旧库若为 is_complete 请自行替换）
select owner_id,
       case when repeat_type is null or repeat_type = 'none' then '一次性' else '重复' end as kind,
       count(*) as open_overdue
from public.tasks
where completed = false
  and due_date < (now() at time zone 'Asia/Shanghai')::date
group by 1, 2
order by 1, 2;
