-- ============================================================
-- SmartTask AI V3.0 · 健身中心 - 身体数据管理（第五阶段迁移）
-- ------------------------------------------------------------
-- 本脚本做什么：
--   1. 新建 body_measurements（身体测量记录）表
--   2. 建索引（按测量时间倒序、按数据来源）
--   3. 建 updated_at 自动维护触发器
--   4. 开启 RLS，并回收 anon 的一切权限（与 security-p0.sql 同一策略）
--
-- 本脚本不做什么（严格遵守）：
--   · 不 DROP TABLE / 不 TRUNCATE / 不 DELETE / 不 UPDATE 任何既有数据
--   · 不改 tasks / subtasks / pomodoro_sessions / task_events /
--        categories / albums / photos
--   · 不创建任何面向 anon 的策略（身体数据只能由服务端 service_role 访问）
--   · 不创建 Storage bucket（本阶段不存图片）
--
-- 执行前提：
--   后端必须使用 SUPABASE_SERVICE_ROLE_KEY（service_role 绕过 RLS）。
--   若仍只配 anon key，执行本脚本后身体数据接口会「读取失败」，这是预期结果。
--
-- 数据来源约定（source）：
--   manual        第一阶段唯一来源：用户在页面手动录入（默认值）
--   ant_fortune   预留：蚂蚁阿福 App 同步（当前无公开 API，未实现）
--   health_connect 预留：Android Health Connect 同步（未实现）
--   device_sync   预留：体脂秤设备直连同步（未实现）
--   预留值只做字段占位，接口不会返回除 manual 以外的来源。
--
-- 关于「手动录入」与「设备值」的区分：
--   本表所有数值字段均由用户手动填写，前端会统一标注「用户录入」。
--   字段只存数值，不存可信度；未来接入设备同步时由 source 字段区分来源。
--
-- 使用方法：
--   Supabase 控制台 → SQL Editor → New query → 粘贴全文 → Run
--   看到 "Success. No rows returned" 即成功。可重复执行。
-- ============================================================


-- ============================================================
-- 一、表结构
--   · 所有指标列允许 NULL —— 不同体脂秤提供的指标不同，不强制填满
--   · CHECK 约束只在「有值时」校验范围，NULL 不触发（符合"允许为空"）
-- ============================================================

create table if not exists public.body_measurements (
  id                 uuid primary key default gen_random_uuid(),

  -- 测量日期与时间（用户填写，精确到分钟即可，库内统一存 timestamptz）
  measured_at        timestamptz not null,

  weight_kg          numeric(5,2),
  bmi                numeric(4,1),
  body_fat_percent   numeric(5,2),
  fat_mass_kg        numeric(5,2),
  muscle_mass_kg     numeric(5,2),
  skeletal_muscle_kg numeric(5,2),
  water_percent      numeric(5,2),
  bone_mass_kg       numeric(5,2),
  basal_metabolism   integer,
  visceral_fat_level smallint,
  protein_percent    numeric(5,2),

  -- 数据来源，第一阶段固定 manual
  source             text not null default 'manual',

  notes              text,

  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),

  -- 长度与范围校验：只拦「明显不合理的值」，不做健康判断
  constraint body_measurements_weight_chk
    check (weight_kg is null or (weight_kg > 0 and weight_kg < 500)),
  constraint body_measurements_bmi_chk
    check (bmi is null or (bmi > 0 and bmi < 100)),
  constraint body_measurements_fat_pct_chk
    check (body_fat_percent is null or (body_fat_percent >= 0 and body_fat_percent <= 100)),
  constraint body_measurements_fat_mass_chk
    check (fat_mass_kg is null or (fat_mass_kg >= 0 and fat_mass_kg < 500)),
  constraint body_measurements_muscle_chk
    check (muscle_mass_kg is null or (muscle_mass_kg >= 0 and muscle_mass_kg < 500)),
  constraint body_measurements_skeletal_chk
    check (skeletal_muscle_kg is null or (skeletal_muscle_kg >= 0 and skeletal_muscle_kg < 500)),
  constraint body_measurements_water_chk
    check (water_percent is null or (water_percent >= 0 and water_percent <= 100)),
  constraint body_measurements_bone_chk
    check (bone_mass_kg is null or (bone_mass_kg >= 0 and bone_mass_kg < 100)),
  constraint body_measurements_bmr_chk
    check (basal_metabolism is null or (basal_metabolism > 0 and basal_metabolism < 20000)),
  constraint body_measurements_visceral_chk
    check (visceral_fat_level is null or (visceral_fat_level >= 0 and visceral_fat_level <= 60)),
  constraint body_measurements_protein_chk
    check (protein_percent is null or (protein_percent >= 0 and protein_percent <= 100)),

  -- 来源枚举：防脏数据，取值与前端展示一一对应
  constraint body_measurements_source_chk
    check (source in ('manual', 'ant_fortune', 'health_connect', 'device_sync'))
);

comment on table  public.body_measurements is '健身中心 · 身体数据测量记录（第一阶段全部为手动录入）';
comment on column public.body_measurements.measured_at is '测量日期与时间，由用户填写';
comment on column public.body_measurements.source is '数据来源：manual / ant_fortune / health_connect / device_sync，第一阶段仅 manual';
comment on column public.body_measurements.notes is '身体备注（主观感受、测量条件等）';


-- ============================================================
-- 二、索引
--   列表与趋势图统一按测量时间倒序取，这个索引覆盖绝大多数查询
-- ============================================================

create index if not exists idx_body_measurements_measured_at
  on public.body_measurements (measured_at desc);

create index if not exists idx_body_measurements_source
  on public.body_measurements (source);

-- 趋势图按时间范围过滤时，走 measured_at 索引即可，无需额外复合索引


-- ============================================================
-- 三、updated_at 自动维护
--   只对「值确实发生变化」的更新生效，避免无意义写入
-- ============================================================

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  if new is distinct from old then
    new.updated_at := now();
  end if;
  return new;
end;
$$;

drop trigger if exists trg_body_measurements_touch on public.body_measurements;

create trigger trg_body_measurements_touch
  before update on public.body_measurements
  for each row
  execute function public.touch_updated_at();


-- ============================================================
-- 四、RLS：开启 + 回收 anon（不放任何 anon 策略）
--   与 migration-v4-album.sql 保持完全一致的策略：
--   前端不直连数据库，全部通过服务端 service_role 访问
-- ============================================================

alter table public.body_measurements enable row level security;

do $$
declare
  pol record;
begin
  -- 万一有人手工建过匿名策略，一并删掉（不删表、不删数据）
  for pol in
    select schemaname, tablename, policyname
      from pg_policies
     where schemaname = 'public'
       and tablename = 'body_measurements'
       and (roles && array['anon', 'public']::name[])
  loop
    execute format('drop policy if exists %I on %I.%I', pol.policyname, pol.schemaname, pol.tablename);
  end loop;
end $$;

revoke all on public.body_measurements from anon;

-- 序列（本表用 uuid，暂不涉及；为将来若改 bigserial 预留清理）
do $$
declare
  s text;
begin
  for s in
    select c.relname from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind = 'S'
     and c.relname like 'body_measurements%'
  loop
    execute format('revoke all on sequence public.%I from anon', s);
  end loop;
end $$;


-- ============================================================
-- 五、自检（可选，执行后看输出）
-- ============================================================

do $$
declare
  has_table boolean;
begin
  select exists (
    select 1 from information_schema.tables
     where table_schema = 'public' and table_name = 'body_measurements'
  ) into has_table;

  if has_table then
    raise notice '✅ body_measurements 已就绪';
  else
    raise notice '❌ body_measurements 创建失败，请检查上面的报错';
  end if;
end $$;
