// ============================================================
// 智能任务管理系统 V3.0 · 后端服务器
// Node.js + Express + Supabase
//
// 设计原则：
//   1. 完全兼容 V1/V2 的接口与数据（旧前端、旧字段名都能跑）
//   2. 新功能按「能力探测」渐进启用：数据库没迁移时自动降级，不崩溃
//   3. 所有统计/导出都在服务端算，前端只负责展示
// ============================================================

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const PORT = process.env.PORT || 3000;

// ------------------------------------------------------------
// Supabase 配置（P0 安全修复：不再硬编码任何 key）
//   · SUPABASE_SERVICE_ROLE_KEY —— 仅服务端使用，可绕过 RLS。
//       只允许放在 Vercel 环境变量或本地 .env，禁止进入前端/仓库/响应。
//   · SUPABASE_ANON_KEY —— 过渡兜底。RLS 收紧后 anon 对业务表已无任何权限，
//       仅配 anon 时读写会被数据库拒绝（启动日志会明确提示）。
//   · SUPABASE_URL 不是密钥，保留默认值仅为兼容未配置该变量的旧部署。
// ------------------------------------------------------------
const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://kjbykpzbgypwnactmnos.supabase.co').trim();
const SUPABASE_SERVICE_ROLE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const SUPABASE_ANON_KEY = (process.env.SUPABASE_ANON_KEY || '').trim();

const DB_KEY = SUPABASE_SERVICE_ROLE_KEY || SUPABASE_ANON_KEY;
const DB_KEY_SOURCE = SUPABASE_SERVICE_ROLE_KEY ? 'service_role'
  : (SUPABASE_ANON_KEY ? 'anon' : 'none');

const CONFIGURED = /^https?:\/\//i.test(SUPABASE_URL) && !!DB_KEY;

const supabase = createClient(
  CONFIGURED ? SUPABASE_URL : 'https://placeholder.supabase.co',
  CONFIGURED ? DB_KEY : 'placeholder-key'
);

// ------------------------------------------------------------
// 我的相册 · Storage 配置
//   · bucket 必须是 private（public=false），不给匿名读
//   · 前端只拿「短时有效的 signed URL」，不接触任何密钥
//   · service_role 只在服务端使用，下面的 key 从不下发给浏览器
// ------------------------------------------------------------
const ALBUM_BUCKET = (process.env.ALBUM_BUCKET || 'photos').trim();
const ALBUM_MAX_MB = Math.max(1, Math.min(20, Number(process.env.ALBUM_MAX_MB) || 8));
const ALBUM_MAX_BYTES = ALBUM_MAX_MB * 1024 * 1024;
const ALBUM_SIGN_TTL = Math.min(3600, Math.max(60, Number(process.env.ALBUM_SIGN_TTL) || 3600));

// ------------------------------------------------------------
// AI 配置（可选，不配也能用其它功能）
//   P0 安全修复：删除硬编码兜底密钥，只从环境变量读取。
//   不打印、不返回密钥本身，仅返回「是否已配置」。
// ------------------------------------------------------------
const AI_API_KEY = (
  process.env.AI_API_KEY ||
  process.env.DEEPSEEK_API_KEY ||
  ''
).trim();
const AI_API_BASE = (process.env.AI_API_BASE || 'https://api.deepseek.com').trim().replace(/\/+$/, '');
const AI_MODEL = (process.env.AI_MODEL || process.env.DEEPSEEK_MODEL || 'deepseek-chat').trim();
const AI_READY = !!AI_API_KEY;
const AI_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS || 20000);

// AI 运行状态（仅内存，不含任何密钥；进程重启后重置为未验证）
const aiState = {
  healthy: AI_READY ? null : false, // null = 还没验证过
  checkedAt: null,
  lastError: null                   // { code, message, at }
};

function markAiOk() {
  aiState.healthy = true;
  aiState.checkedAt = new Date().toISOString();
  aiState.lastError = null;
}

function markAiBad(code, message) {
  aiState.healthy = false;
  aiState.checkedAt = new Date().toISOString();
  aiState.lastError = { code, message, at: aiState.checkedAt };
}

// 日志脱敏：任何看起来像密钥的串都替换掉
function redact(s) {
  return String(s == null ? '' : s)
    .replace(/sk-[A-Za-z0-9_\-]{6,}/g, 'sk-***')
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer ***');
}

/**
 * 主动探测上游可用性（GET /models，不消耗 token）
 * 只在显式请求 ?verify=1 时调用，避免每次打开页面都打上游
 */
async function probeAiUpstream() {
  if (!AI_READY) return;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(`${AI_API_BASE}/models`, {
      headers: { Authorization: `Bearer ${AI_API_KEY}` },
      signal: ctrl.signal
    });
    if (r.ok) { markAiOk(); return; }
    if (r.status === 401 || r.status === 403) {
      markAiBad('AI_AUTH_FAILED', `API Key 无效或已过期（HTTP ${r.status}）`);
    } else if (r.status === 404 || r.status === 405) {
      // 少数服务商没有 /models，无法据此判断，保持“未验证”
      aiState.checkedAt = new Date().toISOString();
    } else {
      markAiBad('AI_UPSTREAM_ERROR', `AI 服务返回 HTTP ${r.status}`);
    }
  } catch (err) {
    if (err.name === 'AbortError') markAiBad('AI_TIMEOUT', '连接 AI 服务超时（8 秒）');
    else markAiBad('AI_NETWORK_ERROR', '无法连接 AI 服务，请检查服务器网络');
  } finally {
    clearTimeout(timer);
  }
}

// ------------------------------------------------------------
// 基础中间件
// ------------------------------------------------------------
app.use(express.json({ limit: '4mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.use('/api', (req, res, next) => {
  if (CONFIGURED) return next();
  res.status(503).json({
    success: false,
    code: 'NO_DB',
    message: '尚未配置数据库，请设置 SUPABASE_URL 与 SUPABASE_SERVICE_ROLE_KEY 环境变量（仅服务端）'
  });
});

// 统一包装 async 路由，避免每个 try/catch 重复
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function fail(res, status, code, message, extra) {
  return res.status(status).json(Object.assign({ success: false, code, message }, extra || {}));
}

// ============================================================
// 数据归属（v9 数据隔离）
//   · 每个业务行有 owner_id（= visitor_roster.id）
//   · 普通用户：只能读写 owner_id = 自己的数据
//   · 管理员：默认也是自己的数据；?owner=all 查看/管理全部，
//             ?owner=<rosterId> 查看/管理指定用户
//   · 旧的单密码模式（req.auth 为空）或尚未执行 v9 迁移时：
//     保持原来的共享行为，不崩溃
// ============================================================
const OWNER_QUERY = 'owner';

function hasOwnerColumn(caps, table) {
  return !!(caps && caps.owner && caps.owner[table]);
}

async function ownerScope(req) {
  const caps = await detectCapabilities();
  const ctx = {
    enabled: false, isAdmin: false, rosterId: null,
    scope: 'off', filter: null, writeOwner: null
  };
  if (!caps.ownerReady) return ctx;
  const auth = req.auth;
  if (!auth || !auth.rosterId) return ctx;

  ctx.enabled = true;
  ctx.isAdmin = !!auth.isAdmin;
  ctx.rosterId = auth.rosterId;
  ctx.writeOwner = auth.rosterId;
  ctx.scope = 'own';
  ctx.filter = auth.rosterId;

  if (ctx.isAdmin) {
    const raw = typeof req.query[OWNER_QUERY] === 'string' ? req.query[OWNER_QUERY].trim() : '';
    if (raw === 'all') {
      ctx.scope = 'all';
      ctx.filter = null;
      return ctx;
    }
    if (raw && raw !== 'own' && raw !== auth.rosterId && UUID_RE.test(raw)) {
      const { data } = await supabase.from('visitor_roster').select('id').eq('id', raw).maybeSingle();
      if (data && data.id) {
        ctx.scope = 'user';
        ctx.filter = data.id;
        ctx.writeOwner = data.id;
      }
    }
  }
  return ctx;
}

// 给查询追加归属人过滤：只读取 / 只修改自己的数据（管理员 scope=all 时 filter 为 null，不过滤）
function scopeQuery(q, ctx, caps, table) {
  if (ctx.enabled && ctx.filter && hasOwnerColumn(caps, table)) {
    return q.eq('owner_id', ctx.filter);
  }
  return q;
}

// 把「按归属人区分」的批量更新收敛到某一行所属的归属人（如分类改名同步任务）
function scopeToRowOwner(q, row, caps, table) {
  if (!hasOwnerColumn(caps, table) || !row) return q;
  if (row.owner_id) return q.eq('owner_id', row.owner_id);
  return q.is('owner_id', null);
}

// 写入时带上归属人；ownerId 可显式指定（如子任务 / 事件跟随父任务）
function withOwner(row, ctx, caps, table, ownerId) {
  if (ctx.enabled && hasOwnerColumn(caps, table)) {
    row.owner_id = ownerId || ctx.writeOwner || ctx.rosterId;
  }
  return row;
}

// 读取单条任务并校验归属：找不到（或不属于当前范围）返回 null
async function findScopedTask(taskId, ctx, caps) {
  let q = supabase.from('tasks').select('*').eq('id', taskId);
  q = scopeQuery(q, ctx, caps, 'tasks');
  const { data, error } = await q.limit(1);
  if (error) return { error };
  return { task: data && data[0] ? data[0] : null };
}

// ============================================================
// 能力探测：数据库是否已执行 V3 迁移
//   - 列：status / repeat_type / repeat_until / series_id / category / completed_at
//   - 表：subtasks / pomodoro_sessions / task_events / categories
// 结果缓存 30 秒，避免每个请求都探测
// ============================================================
const CAP_COLUMNS = ['status', 'repeat_type', 'repeat_until', 'series_id', 'category', 'completed_at', 'due_date'];
const CAP_TABLES = ['subtasks', 'pomodoro_sessions', 'task_events', 'categories', 'albums', 'photos'];
// v9 数据隔离：这些业务表都应带 owner_id
const CAP_OWNER_TABLES = ['tasks', 'subtasks', 'categories', 'task_events', 'pomodoro_sessions', 'albums', 'photos', 'body_measurements'];

let capCache = { at: 0, data: null };

async function detectCapabilities(force = false) {
  if (!force && capCache.data && Date.now() - capCache.at < 30000) return capCache.data;

  const columns = {};
  const tables = {};
  const owner = {};

  await Promise.all(CAP_COLUMNS.map(async (col) => {
    const { error } = await supabase.from('tasks').select(col).limit(1);
    columns[col] = !error;
  }));

  await Promise.all(CAP_TABLES.map(async (tbl) => {
    const { error } = await supabase.from(tbl).select('*').limit(1);
    tables[tbl] = !error;
  }));

  await Promise.all(CAP_OWNER_TABLES.map(async (tbl) => {
    const { error } = await supabase.from(tbl).select('owner_id').limit(1);
    owner[tbl] = !error;
  }));

  // 核心表都带 owner_id 才启用隔离；否则视为未迁移，整体降级为共享行为
  const ownerReady = ['tasks', 'subtasks', 'categories', 'task_events', 'pomodoro_sessions', 'albums', 'photos']
    .every((t) => owner[t]);

  const data = { columns, tables, owner, ownerReady, v3: columns.status && tables.subtasks && tables.task_events };
  capCache = { at: Date.now(), data };
  return data;
}

// 完成状态列名自适应（is_complete / completed）
let DONE_COL = null;
async function detectDoneColumn() {
  if (DONE_COL) return DONE_COL;
  for (const col of ['is_complete', 'completed']) {
    const { error } = await supabase.from('tasks').select(col).limit(1);
    if (!error) { DONE_COL = col; return col; }
  }
  DONE_COL = 'is_complete';
  return DONE_COL;
}

// ============================================================
// 工具函数
// ============================================================
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PRIORITIES = ['高', '中', '低'];
const STATUSES = ['todo', 'doing', 'done'];
const REPEATS = ['none', 'daily', 'weekly', 'monthly'];

function isDate(v) {
  return typeof v === 'string' && DATE_RE.test(v) && !Number.isNaN(Date.parse(v));
}

function cleanText(v, max) {
  if (typeof v !== 'string') return '';
  return v.trim().slice(0, max);
}

// 统一时区分天：数据库存 UTC，统计/热力图按用户所在时区划分自然日。
// 默认北京时间（UTC+8），可用 APP_TZ_OFFSET_MIN 覆盖（例如 0 = UTC）。
const TZ_OFFSET_MIN = process.env.APP_TZ_OFFSET_MIN === undefined
  ? 480
  : Number(process.env.APP_TZ_OFFSET_MIN);

function dayKeyOf(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (isNaN(d.getTime())) return '';
  const shifted = new Date(d.getTime() + TZ_OFFSET_MIN * 60000);
  const p = (n) => String(n).padStart(2, '0');
  return `${shifted.getUTCFullYear()}-${p(shifted.getUTCMonth() + 1)}-${p(shifted.getUTCDate())}`;
}

// 用于构造带时区的 ISO 边界，例如 2026-01-01T00:00:00+08:00
function tzSuffix() {
  const sign = TZ_OFFSET_MIN >= 0 ? '+' : '-';
  const abs = Math.abs(TZ_OFFSET_MIN);
  const p = (n) => String(n).padStart(2, '0');
  return `${sign}${p(Math.floor(abs / 60))}:${p(abs % 60)}`;
}

function todayStr() {
  return dayKeyOf(new Date());
}

function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00');
  d.setDate(d.getDate() + n);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 月度重复：目标月没有对应日期时取该月最后一天（1/31 → 2/28）
function addMonth(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const target = new Date(y, m, 1);
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  const day = Math.min(d, lastDay);
  const p = (x) => String(x).padStart(2, '0');
  return `${target.getFullYear()}-${p(target.getMonth() + 1)}-${p(day)}`;
}

function nextDueDate(due, type) {
  const base = isDate(due) ? due : todayStr();
  if (type === 'daily') return addDays(base, 1);
  if (type === 'weekly') return addDays(base, 7);
  if (type === 'monthly') return addMonth(base);
  return null;
}

// 把数据库行统一成前端契约（保留 V1/V2 字段，新增 V3 字段）
function normalizeTask(row, subMap) {
  if (!row) return null;
  const completed = row.completed !== undefined ? !!row.completed : !!row[DONE_COL || 'is_complete'];
  const sub = subMap && subMap[row.id] ? subMap[row.id] : null;
  const total = sub ? sub.total : 0;
  const done = sub ? sub.done : 0;

  return {
    id: row.id,
    title: row.title,
    priority: row.priority || '中',
    category: row.category || null,
    completed,
    status: row.status || (completed ? 'done' : 'todo'),
    due_date: row.due_date || null,
    created_at: row.created_at,
    completed_at: row.completed_at || null,
    repeat_type: row.repeat_type || 'none',
    repeat_until: row.repeat_until || null,
    series_id: row.series_id || null,
    subtask_total: total,
    subtask_done: done,
    progress: total ? Math.round((done / total) * 100) : (completed ? 100 : 0),
    owner_id: row.owner_id || null
  };
}

// 批量取子任务进度，避免 N+1 查询
async function subtaskProgressMap(taskIds, caps) {
  const map = {};
  if (!caps.tables.subtasks || !taskIds.length) return map;
  const { data, error } = await supabase
    .from('subtasks')
    .select('task_id, done')
    .in('task_id', taskIds);
  if (error || !data) return map;
  data.forEach((s) => {
    if (!map[s.task_id]) map[s.task_id] = { total: 0, done: 0 };
    map[s.task_id].total += 1;
    if (s.done) map[s.task_id].done += 1;
  });
  return map;
}

async function logEvent(taskId, type, ownerId) {
  const caps = await detectCapabilities();
  if (!caps.tables.task_events) return;
  const row = { task_id: taskId, type };
  if (hasOwnerColumn(caps, 'task_events') && ownerId) row.owner_id = ownerId;
  await supabase.from('task_events').insert([row]);
}

// ============================================================
// 任务列表
//   GET /api/tasks?status=&category=&priority=&q=&from=&to=&limit=
//   不带参数时行为与 V1 完全一致（按创建时间倒序返回全部）
// ============================================================
app.get('/api/tasks', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  await detectDoneColumn();
  const ctx = await ownerScope(req);

  const { status, category, priority, q } = req.query;
  const from = isDate(req.query.from) ? req.query.from : null;
  const to = isDate(req.query.to) ? req.query.to : null;
  const limit = Math.min(Number(req.query.limit) || 1000, 2000);

  let query = supabase.from('tasks').select('*').order('created_at', { ascending: false }).limit(limit);
  query = scopeQuery(query, ctx, caps, 'tasks');

  if (status && STATUSES.includes(status) && caps.columns.status) {
    query = query.eq('status', status);
  } else if (status === 'done' && !caps.columns.status) {
    query = query.eq(DONE_COL || 'is_complete', true);
  } else if (status === 'todo' && !caps.columns.status) {
    query = query.eq(DONE_COL || 'is_complete', false);
  }

  if (category && caps.columns.category) {
    if (category === '未分类') query = query.is('category', null);
    else query = query.eq('category', category);
  }
  if (priority && priority !== '全部') query = query.eq('priority', priority);
  if (q && String(q).trim()) query = query.ilike('title', `%${String(q).trim()}%`);
  if (from && caps.columns.due_date) query = query.gte('due_date', from);
  if (to && caps.columns.due_date) query = query.lte('due_date', to);

  const { data, error } = await query;
  if (error) return fail(res, 500, 'DB_ERROR', error.message);

  const ids = (data || []).map((r) => r.id);
  const subMap = await subtaskProgressMap(ids, caps);

  res.json({
    success: true,
    data: (data || []).map((row) => normalizeTask(row, subMap)),
    capabilities: { v3: caps.v3, columns: caps.columns, tables: caps.tables }
  });
}));

// ============================================================
// 新增任务
//   POST /api/tasks
//   body: { title, priority, category, dueDate, repeatType, repeatUntil, status }
// ============================================================
app.post('/api/tasks', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  const doneCol = await detectDoneColumn();
  const ctx = await ownerScope(req);

  const body = req.body || {};
  const title = cleanText(body.title, 200);
  if (!title) return fail(res, 400, 'INVALID_TITLE', '任务标题不能为空');

  const priority = PRIORITIES.includes(body.priority) ? body.priority : '中';
  const category = body.category ? cleanText(body.category, 20) : null;
  const dueDate = isDate(body.dueDate) ? body.dueDate : null;
  const repeatType = REPEATS.includes(body.repeatType) ? body.repeatType : 'none';
  const repeatUntil = isDate(body.repeatUntil) ? body.repeatUntil : null;
  const status = STATUSES.includes(body.status) ? body.status : 'todo';

  const row = {
    title,
    priority,
    [doneCol]: status === 'done'
  };

  if (caps.columns.category) row.category = category;
  if (caps.columns.due_date && dueDate) row.due_date = dueDate;
  if (caps.columns.status) row.status = status;
  if (caps.columns.repeat_type && repeatType !== 'none') {
    row.repeat_type = repeatType;
    if (caps.columns.repeat_until && repeatUntil) row.repeat_until = repeatUntil;
    row.series_id = caps.columns.series_id ? crypto.randomUUID() : undefined;
  }
  if (caps.columns.completed_at && status === 'done') row.completed_at = new Date().toISOString();
  withOwner(row, ctx, caps, 'tasks');

  // 去掉数据库不支持的字段，避免整条插入失败
  Object.keys(row).forEach((k) => { if (row[k] === undefined) delete row[k]; });

  const { data, error } = await supabase.from('tasks').insert([row]).select();
  if (error) return fail(res, 500, 'DB_ERROR', error.message);

  const created = data[0];
  await logEvent(created.id, 'created', created.owner_id);
  res.json({ success: true, data: normalizeTask(created) });
}));

// ============================================================
// 批量顺延逾期任务到今天
//   POST /api/tasks/postpone  body: { ids: [1,2,3] }
//   仅更新：当前数据范围内、未完成、非重复、且确实逾期（due_date < 今天）的任务
//   「今天」统一由服务端按北京时间（APP_TZ_OFFSET_MIN）计算，前端不能指定日期
// ============================================================
app.post('/api/tasks/postpone', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  const doneCol = await detectDoneColumn();
  const ctx = await ownerScope(req);

  if (!caps.columns.due_date) {
    return fail(res, 503, 'NO_DUE_DATE', '数据库尚未启用截止日期字段');
  }

  const raw = req.body && req.body.ids;
  const ids = Array.from(new Set((Array.isArray(raw) ? raw : [])
    .map((x) => Number(x))
    .filter((x) => Number.isInteger(x) && x > 0)));
  if (!ids.length) return fail(res, 400, 'INVALID_IDS', '请选择要顺延的任务');
  if (ids.length > 200) return fail(res, 400, 'TOO_MANY_IDS', '一次最多顺延 200 条');

  const today = todayStr();

  // 先按当前数据范围与条件筛出可顺延的任务（普通用户只能命中自己的数据）
  const selectCols = ['id'];
  if (caps.columns.repeat_type) selectCols.push('repeat_type');
  let readQ = supabase.from('tasks')
    .select(selectCols.join(','))
    .in('id', ids)
    .lt('due_date', today)
    .eq(doneCol, false);
  readQ = scopeQuery(readQ, ctx, caps, 'tasks');
  const { data: rows, error: readErr } = await readQ;
  if (readErr) return fail(res, 500, 'DB_ERROR', readErr.message);

  const eligible = (rows || [])
    .filter((r) => !caps.columns.repeat_type || !r.repeat_type || r.repeat_type === 'none')
    .map((r) => r.id);

  if (!eligible.length) {
    return res.json({ success: true, data: { today, updated: 0, ids: [] } });
  }

  // 更新时仍带上相同条件，避免并发期间任务状态变化被误改
  let updQ = supabase.from('tasks')
    .update({ due_date: today })
    .in('id', eligible)
    .lt('due_date', today)
    .eq(doneCol, false);
  updQ = scopeQuery(updQ, ctx, caps, 'tasks');
  const { data, error } = await updQ.select('id');
  if (error) return fail(res, 500, 'DB_ERROR', error.message);

  const updatedIds = (data || []).map((r) => r.id);
  res.json({
    success: true,
    data: { today, updated: updatedIds.length, ids: updatedIds }
  });
}));

// ============================================================
// 修改任务
//   PATCH /api/tasks/:id
//   支持：title / priority / category / dueDate / repeatType / repeatUntil
//         completed / status
//   兼容 V1：只传 { completed: true } 也能正常工作
// ============================================================
app.patch('/api/tasks/:id', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  const doneCol = await detectDoneColumn();
  const ctx = await ownerScope(req);
  const id = req.params.id;
  const body = req.body || {};

  // 先读旧值，用于判断完成状态是否发生了变化、以及重复任务的下次日期
  let readQ = supabase.from('tasks').select('*').eq('id', id);
  readQ = scopeQuery(readQ, ctx, caps, 'tasks');
  const { data: oldRows, error: readErr } = await readQ.limit(1);
  if (readErr) return fail(res, 500, 'DB_ERROR', readErr.message);
  if (!oldRows || !oldRows.length) return fail(res, 404, 'NOT_FOUND', '任务不存在');

  const old = oldRows[0];
  const wasDone = old.completed !== undefined ? !!old.completed : !!old[doneCol];

  const patch = {};

  if (body.title !== undefined) {
    const t = cleanText(body.title, 200);
    if (!t) return fail(res, 400, 'INVALID_TITLE', '任务标题不能为空');
    patch.title = t;
  }
  if (body.priority !== undefined) {
    if (!PRIORITIES.includes(body.priority)) return fail(res, 400, 'INVALID_PRIORITY', '优先级只能是 高/中/低');
    patch.priority = body.priority;
  }
  if (body.category !== undefined && caps.columns.category) {
    patch.category = body.category ? cleanText(body.category, 20) : null;
  }
  if (body.dueDate !== undefined && caps.columns.due_date) {
    patch.due_date = isDate(body.dueDate) ? body.dueDate : null;
  }
  if (body.repeatType !== undefined && caps.columns.repeat_type) {
    if (!REPEATS.includes(body.repeatType)) return fail(res, 400, 'INVALID_REPEAT', '重复规则不合法');
    patch.repeat_type = body.repeatType;
    if (body.repeatType !== 'none' && !old.series_id && caps.columns.series_id) {
      patch.series_id = crypto.randomUUID();
    }
  }
  if (body.repeatUntil !== undefined && caps.columns.repeat_until) {
    patch.repeat_until = isDate(body.repeatUntil) ? body.repeatUntil : null;
  }

  // 完成状态：completed（V1 语义）或 status（V3 语义）二者取一
  let isNowDone = wasDone;
  let explicitStatus = null;

  if (body.completed !== undefined) {
    isNowDone = !!body.completed;
    patch[doneCol] = isNowDone;
    explicitStatus = isNowDone ? 'done' : 'todo';
  }
  if (body.status !== undefined) {
    if (!STATUSES.includes(body.status)) return fail(res, 400, 'INVALID_STATUS', '状态不合法');
    explicitStatus = body.status;
    isNowDone = body.status === 'done';
    patch[doneCol] = isNowDone;
  }

  if (caps.columns.status && explicitStatus) patch.status = explicitStatus;
  if (caps.columns.completed_at) {
    if (isNowDone && !wasDone) patch.completed_at = new Date().toISOString();
    if (!isNowDone && wasDone) patch.completed_at = null;
  }

  if (!Object.keys(patch).length) return fail(res, 400, 'EMPTY_PATCH', '没有需要修改的字段');

  let updQ = supabase.from('tasks').update(patch).eq('id', id);
  updQ = scopeQuery(updQ, ctx, caps, 'tasks');
  const { data, error } = await updQ.select();
  if (error) return fail(res, 500, 'DB_ERROR', error.message);
  if (!data || !data.length) return fail(res, 404, 'NOT_FOUND', '任务不存在');

  const updated = data[0];

  // 记录状态变化事件（热力图数据源）
  if (isNowDone && !wasDone) {
    await logEvent(updated.id, 'completed', updated.owner_id);
    await maybeSpawnRepeat(updated, caps, doneCol);
  } else if (!isNowDone && wasDone) {
    await logEvent(updated.id, 'reopened', updated.owner_id);
  }

  const subMap = await subtaskProgressMap([updated.id], caps);
  res.json({ success: true, data: normalizeTask(updated, subMap) });
}));

// 重复任务：完成后自动生成下一次
async function maybeSpawnRepeat(task, caps, doneCol) {
  if (!caps.columns.repeat_type) return;
  const type = task.repeat_type || 'none';
  if (type === 'none') return;

  // 以「今天」和原截止日中较晚者为锚点：
  // 逾期打卡后下一次从今天起算，不再生成一条新的逾期任务
  const today = todayStr();
  const anchor = task.due_date && task.due_date > today ? task.due_date : today;
  const next = nextDueDate(anchor, type);
  if (!next) return;

  // 超过重复终止日期就不再生成
  if (task.repeat_until && next > task.repeat_until) return;

  // 同一系列同一天只生成一次，防止重复点击造成堆积
  if (caps.columns.series_id && task.series_id) {
    let existQ = supabase
      .from('tasks')
      .select('id')
      .eq('series_id', task.series_id)
      .eq('due_date', next);
    if (hasOwnerColumn(caps, 'tasks') && task.owner_id) existQ = existQ.eq('owner_id', task.owner_id);
    const { data: exist } = await existQ.limit(1);
    if (exist && exist.length) return;
  }

  const row = {
    title: task.title,
    priority: task.priority || '中',
    [doneCol]: false
  };
  if (caps.columns.category) row.category = task.category || null;
  if (caps.columns.due_date) row.due_date = next;
  if (caps.columns.status) row.status = 'todo';
  if (caps.columns.repeat_type) row.repeat_type = type;
  if (caps.columns.repeat_until) row.repeat_until = task.repeat_until || null;
  if (caps.columns.series_id) row.series_id = task.series_id || crypto.randomUUID();
  if (hasOwnerColumn(caps, 'tasks') && task.owner_id) row.owner_id = task.owner_id;

  const { data, error } = await supabase.from('tasks').insert([row]).select();
  if (!error && data && data[0]) await logEvent(data[0].id, 'created', data[0].owner_id);
}

// ============================================================
// 删除任务
// ============================================================
app.delete('/api/tasks/:id', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  const ctx = await ownerScope(req);
  let q = supabase.from('tasks').delete().eq('id', req.params.id);
  q = scopeQuery(q, ctx, caps, 'tasks');
  const { data, error } = await q.select('id');
  if (error) return fail(res, 500, 'DB_ERROR', error.message);
  if (!data || !data.length) return fail(res, 404, 'NOT_FOUND', '任务不存在');
  res.json({ success: true });
}));

// ============================================================
// 子任务（归属随父任务；越权访问按「不存在」处理）
// ============================================================
app.get('/api/tasks/:id/subtasks', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.subtasks) return fail(res, 503, 'NO_SUBTASKS_TABLE', '数据库尚未执行 V3 迁移（缺少 subtasks 表）');
  const ctx = await ownerScope(req);

  const found = await findScopedTask(req.params.id, ctx, caps);
  if (found.error) return fail(res, 500, 'DB_ERROR', found.error.message);
  if (!found.task) return fail(res, 404, 'NOT_FOUND', '任务不存在');

  let q = supabase
    .from('subtasks')
    .select('*')
    .eq('task_id', req.params.id);
  q = scopeQuery(q, ctx, caps, 'subtasks');
  const { data, error } = await q
    .order('sort_order', { ascending: true })
    .order('id', { ascending: true });

  if (error) return fail(res, 500, 'DB_ERROR', error.message);
  res.json({ success: true, data: data || [] });
}));

app.post('/api/tasks/:id/subtasks', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.subtasks) return fail(res, 503, 'NO_SUBTASKS_TABLE', '数据库尚未执行 V3 迁移（缺少 subtasks 表）');
  const ctx = await ownerScope(req);

  const found = await findScopedTask(req.params.id, ctx, caps);
  if (found.error) return fail(res, 500, 'DB_ERROR', found.error.message);
  if (!found.task) return fail(res, 404, 'NOT_FOUND', '任务不存在');

  const title = cleanText((req.body || {}).title, 120);
  if (!title) return fail(res, 400, 'INVALID_TITLE', '子任务内容不能为空');

  let maxQ = supabase
    .from('subtasks').select('sort_order').eq('task_id', req.params.id);
  maxQ = scopeQuery(maxQ, ctx, caps, 'subtasks');
  const { data: exist } = await maxQ
    .order('sort_order', { ascending: false }).limit(1);
  const nextOrder = exist && exist.length ? Number(exist[0].sort_order) + 1 : 0;

  const row = { task_id: req.params.id, title, sort_order: nextOrder };
  withOwner(row, ctx, caps, 'subtasks', found.task.owner_id);

  const { data, error } = await supabase
    .from('subtasks')
    .insert([row])
    .select();

  if (error) return fail(res, 500, 'DB_ERROR', error.message);
  res.json({ success: true, data: data[0] });
}));

app.patch('/api/subtasks/:id', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.subtasks) return fail(res, 503, 'NO_SUBTASKS_TABLE', '数据库尚未执行 V3 迁移（缺少 subtasks 表）');
  const ctx = await ownerScope(req);

  const body = req.body || {};
  const patch = {};
  if (body.title !== undefined) {
    const t = cleanText(body.title, 120);
    if (!t) return fail(res, 400, 'INVALID_TITLE', '子任务内容不能为空');
    patch.title = t;
  }
  if (body.done !== undefined) patch.done = !!body.done;
  if (!Object.keys(patch).length) return fail(res, 400, 'EMPTY_PATCH', '没有需要修改的字段');

  let q = supabase.from('subtasks').update(patch).eq('id', req.params.id);
  q = scopeQuery(q, ctx, caps, 'subtasks');
  const { data, error } = await q.select();
  if (error) return fail(res, 500, 'DB_ERROR', error.message);
  if (!data || !data.length) return fail(res, 404, 'NOT_FOUND', '子任务不存在');
  res.json({ success: true, data: data[0] });
}));

app.delete('/api/subtasks/:id', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.subtasks) return fail(res, 503, 'NO_SUBTASKS_TABLE', '数据库尚未执行 V3 迁移（缺少 subtasks 表）');
  const ctx = await ownerScope(req);

  let q = supabase.from('subtasks').delete().eq('id', req.params.id);
  q = scopeQuery(q, ctx, caps, 'subtasks');
  const { data, error } = await q.select('id');
  if (error) return fail(res, 500, 'DB_ERROR', error.message);
  if (!data || !data.length) return fail(res, 404, 'NOT_FOUND', '子任务不存在');
  res.json({ success: true });
}));

// ============================================================
// 分类管理
// ============================================================
const DEFAULT_CATEGORIES = [
  { name: '学习', color: '#3b82f6', sort_order: 1 },
  { name: '工作', color: '#8b5cf6', sort_order: 2 },
  { name: '健身', color: '#10b981', sort_order: 3 },
  { name: '生活', color: '#f59e0b', sort_order: 4 }
];

app.get('/api/categories', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  const ctx = await ownerScope(req);
  if (!caps.tables.categories) {
    return res.json({ success: true, data: DEFAULT_CATEGORIES, fallback: true });
  }
  let q = supabase
    .from('categories').select('*').order('sort_order', { ascending: true }).order('id', { ascending: true });
  q = scopeQuery(q, ctx, caps, 'categories');
  const { data, error } = await q;
  if (error) return fail(res, 500, 'DB_ERROR', error.message);

  let list = data || [];
  if (ctx.scope === 'all' && list.length) {
    // 管理员查看全部时，不同用户可能有同名分类：按名称去重，只展示一份
    const seen = new Set();
    list = list.filter((c) => (seen.has(c.name) ? false : (seen.add(c.name), true)));
  }
  res.json({ success: true, data: list.length ? list : DEFAULT_CATEGORIES, fallback: !list.length });
}));

app.post('/api/categories', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.categories) return fail(res, 503, 'NO_CATEGORIES_TABLE', '数据库尚未执行 V3 迁移（缺少 categories 表）');
  const ctx = await ownerScope(req);

  const name = cleanText((req.body || {}).name, 12);
  if (!name) return fail(res, 400, 'INVALID_NAME', '分类名称不能为空（最多 12 字）');
  const color = /^#[0-9a-fA-F]{6}$/.test((req.body || {}).color) ? req.body.color : '#6366f1';

  let maxQ = supabase.from('categories').select('sort_order');
  maxQ = scopeQuery(maxQ, ctx, caps, 'categories');
  const { data: exist } = await maxQ
    .order('sort_order', { ascending: false }).limit(1);
  const nextOrder = exist && exist.length ? Number(exist[0].sort_order) + 1 : 1;

  const row = withOwner({ name, color, sort_order: nextOrder }, ctx, caps, 'categories');
  const { data, error } = await supabase.from('categories').insert([row]).select();
  if (error) {
    if (/duplicate|unique/i.test(String(error.message))) return fail(res, 409, 'DUPLICATE', '该分类已存在');
    return fail(res, 500, 'DB_ERROR', error.message);
  }
  res.json({ success: true, data: data[0] });
}));

app.patch('/api/categories/:id', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.categories) return fail(res, 503, 'NO_CATEGORIES_TABLE', '数据库尚未执行 V3 迁移');
  const ctx = await ownerScope(req);

  const body = req.body || {};
  const patch = {};
  if (body.name !== undefined) {
    const n = cleanText(body.name, 12);
    if (!n) return fail(res, 400, 'INVALID_NAME', '分类名称不能为空');
    patch.name = n;
  }
  if (body.color !== undefined && /^#[0-9a-fA-F]{6}$/.test(body.color)) patch.color = body.color;
  if (!Object.keys(patch).length) return fail(res, 400, 'EMPTY_PATCH', '没有需要修改的字段');

  // 只能改自己范围内的分类；改名时只同步同一归属人的任务
  let beforeQ = supabase.from('categories').select('*').eq('id', req.params.id);
  beforeQ = scopeQuery(beforeQ, ctx, caps, 'categories');
  const { data: before } = await beforeQ.limit(1);
  if (!before || !before.length) return fail(res, 404, 'NOT_FOUND', '分类不存在');

  let updQ = supabase.from('categories').update(patch).eq('id', req.params.id);
  updQ = scopeQuery(updQ, ctx, caps, 'categories');
  const { data, error } = await updQ.select();
  if (error) return fail(res, 500, 'DB_ERROR', error.message);
  if (!data || !data.length) return fail(res, 404, 'NOT_FOUND', '分类不存在');

  if (patch.name && before[0].name !== patch.name) {
    let tq = supabase.from('tasks').update({ category: patch.name }).eq('category', before[0].name);
    tq = scopeToRowOwner(tq, before[0], caps, 'tasks');
    await tq;
  }
  res.json({ success: true, data: data[0] });
}));

// 删除分类：只删分类本身，任务保留（变成未分类的文本值），绝不删任务
app.delete('/api/categories/:id', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.categories) return fail(res, 503, 'NO_CATEGORIES_TABLE', '数据库尚未执行 V3 迁移');
  const ctx = await ownerScope(req);

  let beforeQ = supabase.from('categories').select('*').eq('id', req.params.id);
  beforeQ = scopeQuery(beforeQ, ctx, caps, 'categories');
  const { data: before } = await beforeQ.limit(1);
  if (!before || !before.length) return fail(res, 404, 'NOT_FOUND', '分类不存在');

  let delQ = supabase.from('categories').delete().eq('id', req.params.id);
  delQ = scopeQuery(delQ, ctx, caps, 'categories');
  const { error } = await delQ;
  if (error) return fail(res, 500, 'DB_ERROR', error.message);

  let cleared = 0;
  if (caps.columns.category) {
    let tq = supabase
      .from('tasks').update({ category: null }).eq('category', before[0].name);
    tq = scopeToRowOwner(tq, before[0], caps, 'tasks');
    const { data: affected } = await tq.select('id');
    cleared = affected ? affected.length : 0;
  }
  res.json({ success: true, clearedTasks: cleared });
}));

// ============================================================
// 我的相册
//   元数据在 PostgreSQL（albums / photos），图片文件在私有 Storage bucket
//
//   GET    /api/albums              相册列表（含每册张数）
//   POST   /api/albums              新建相册
//   DELETE /api/albums/:id          删除相册（照片转为「未分类」，不删文件）
//   GET    /api/photos?album=&sort  照片列表（附短时 signed URL）
//   POST   /api/photos              上传照片（原始二进制体，不用 multipart）
//   PATCH  /api/photos/:id          改名 / 备注 / 移动到其它相册
//   DELETE /api/photos/:id          删除照片（先删存储对象，再删元数据）
//   POST   /api/photos/sign         批量换新的 signed URL（过期后刷新）
//
//   安全要点：
//     1. 全部走 main.js 的登录鉴权闸门，未登录一律 401，本文件不再自带 auth
//     2. 响应里只有 signed URL，不含任何密钥；bucket 为 private
//     3. 删除照片时同步 remove() 存储对象，避免孤儿文件
//     4. 前端永远拿不到 photo_path 之外的存储凭据，路径也不下发
// ============================================================
const PHOTO_CT_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp'
};
const PHOTO_EXT_TO_CT = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const ALBUM_NONE = '未分类';

// ------------------------------------------------------------
// 安全工具（相册专用）
// ------------------------------------------------------------
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(v) {
  return typeof v === 'string' && UUID_RE.test(v);
}

// 数据库/存储的原始报错只进服务端日志，对外一律给固定文案：
// 避免把表名、约束名、权限提示、桶内路径等内部结构回传给浏览器。
function logAlbumErr(where, err) {
  console.error('[album]', where, String((err && (err.message || err)) || '').slice(0, 300));
}
function failDb(res, message) {
  return fail(res, 500, 'DB_ERROR', message || '数据库操作失败，请稍后重试');
}
function failStorage(res, message) {
  return fail(res, 502, 'STORAGE_ERROR', message || '图片存储服务暂时不可用，请稍后重试');
}

// 相册名清洗：与 POST /api/albums 的字符黑名单保持一致。
// 上传/改名走 query 或 JSON，必须过同一道清洗，避免绕过建册时的校验。
function stripAlbumName(v, max) {
  return String(v == null ? '' : v)
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max || 24);
}

// 只看文件头，不信任扩展名/浏览器报的 MIME
function sniffImageExt(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'webp';
  return null;
}

// 文件名清洗：去掉路径分隔符/控制字符；不允许 ..；不留前导点
function safePhotoName(raw, fallback) {
  let n = String(raw == null ? '' : raw)
    .replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, '')
    .replace(/\.{2,}/g, '.')
    .replace(/^[.\s]+/, '')
    .trim();
  if (n.length > 80) n = n.slice(0, 80);
  return n || fallback;
}

// 扩展名白名单（与 MIME / 文件头三者必须一致）
const PHOTO_ALLOWED_EXT = ['jpg', 'jpeg', 'png', 'webp'];
function extOfName(name) {
  const m = /\.([A-Za-z0-9]+)\s*$/.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
}

// 相册名 → 存储目录（用哈希，避免中文/空格/特殊字符进入对象路径）
function albumFolder(name) {
  const h = crypto.createHash('sha1').update(String(name || ALBUM_NONE)).digest('hex').slice(0, 10);
  return 'a/' + h;
}

function storageIsMissingBucket(err) {
  return /bucket/i.test(String(err && (err.message || err)) || '');
}

async function signPhotoPaths(paths) {
  const map = new Map();
  const list = Array.from(new Set((paths || []).filter(Boolean)));
  if (!list.length) return map;
  try {
    const { data, error } = await supabase.storage.from(ALBUM_BUCKET).createSignedUrls(list, ALBUM_SIGN_TTL);
    if (error) return map;
    (data || []).forEach((d) => { if (d && d.signedUrl) map.set(d.path, d.signedUrl); });
  } catch (_) {}
  return map;
}

function shapePhoto(row, urlMap) {
  return {
    id: row.id,
    albumName: row.album_name || ALBUM_NONE,
    name: row.photo_name,
    size: Number(row.photo_size) || 0,
    type: row.photo_type,
    description: row.description || '',
    createdAt: row.created_at,
    url: urlMap.get(row.photo_path) || null   // 注意：只下发 signed URL，不下发 photo_path
  };
}

async function ensureAlbumRow(name, ownerId, ctx, caps) {
  if (!caps.tables.albums) return null;
  const scoped = (q) => {
    if (ctx.enabled && ownerId && hasOwnerColumn(caps, 'albums')) return q.eq('owner_id', ownerId);
    return q;
  };
  const { data } = await scoped(
    supabase.from('albums').select('id,album_name').eq('album_name', name)
  ).limit(1);
  if (data && data.length) return data[0];

  const row = { album_name: name };
  if (ctx.enabled && hasOwnerColumn(caps, 'albums')) row.owner_id = ownerId || ctx.writeOwner;

  const { data: ins, error } = await supabase.from('albums').insert([row]).select();
  if (error) {
    const again = await scoped(
      supabase.from('albums').select('id,album_name').eq('album_name', name)
    ).limit(1);
    if (again.data && again.data.length) return again.data[0];
    return null;
  }
  return ins && ins.length ? ins[0] : null;
}

app.get('/api/albums', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  const ctx = await ownerScope(req);
  if (!caps.tables.photos) {
    return fail(res, 503, 'NO_ALBUM_MIGRATION', '数据库尚未执行相册迁移：请在 Supabase 执行 supabase/migration-v4-album.sql');
  }

  // 只取 album_name 一列统计张数，避免把整表（含描述）拉回来
  let pq = supabase.from('photos').select('album_name');
  pq = scopeQuery(pq, ctx, caps, 'photos');
  const { data: rows, error } = await pq;
  if (error) { logAlbumErr('albums.count', error); return failDb(res, '相册列表读取失败，请稍后重试'); }

  const counts = new Map();
  (rows || []).forEach((r) => {
    const k = r.album_name || ALBUM_NONE;
    counts.set(k, (counts.get(k) || 0) + 1);
  });

  let albums = [];
  if (caps.tables.albums) {
    let aq = supabase.from('albums').select('*').order('created_at', { ascending: true });
    aq = scopeQuery(aq, ctx, caps, 'albums');
    const { data, error: e2 } = await aq;
    if (e2) { logAlbumErr('albums.list', e2); return failDb(res, '相册列表读取失败，请稍后重试'); }
    albums = (data || []).map((a) => ({
      id: a.id, name: a.album_name, count: counts.get(a.album_name) || 0, createdAt: a.created_at, virtual: false
    }));
    // 历史照片里的相册名可能没登记进 albums 表，补成虚拟项，避免照片「消失」
    counts.forEach((n, k) => {
      if (!albums.some((a) => a.name === k)) albums.push({ id: null, name: k, count: n, createdAt: null, virtual: true });
    });
  } else {
    albums = Array.from(counts.entries()).map(([name, count]) => ({ id: null, name, count, createdAt: null, virtual: true }));
  }

  if (ctx.scope === 'all') {
    // 管理员查看「全部用户」时，不同用户可能有同名相册：按名称合并展示一张，张数用合计。
    // 要单独管理某个用户的相册，在顶栏「数据范围」切换到具体用户即可。
    const merged = new Map();
    albums.forEach((a) => {
      const cur = merged.get(a.name);
      if (!cur) {
        merged.set(a.name, { id: null, name: a.name, count: counts.get(a.name) || 0, createdAt: a.createdAt, virtual: true });
      } else if (a.createdAt && (!cur.createdAt || a.createdAt < cur.createdAt)) {
        cur.createdAt = a.createdAt;
      }
    });
    albums = Array.from(merged.values());
  }

  res.json({
    success: true,
    data: albums,
    total: (rows || []).length,
    albumCount: albums.length,
    bucket: ALBUM_BUCKET,
    maxMB: ALBUM_MAX_MB,
    signTTL: ALBUM_SIGN_TTL
  });
}));

app.post('/api/albums', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.albums) {
    return fail(res, 503, 'NO_ALBUM_MIGRATION', '数据库缺少 albums 表：请执行 supabase/migration-v4-album.sql');
  }
  const ctx = await ownerScope(req);
  const name = cleanText((req.body || {}).album_name, 24);
  if (!name) return fail(res, 400, 'INVALID_ALBUM', '相册名称不能为空（最多 24 字）');
  if (/[\\/:*?"<>|]/.test(name)) return fail(res, 400, 'INVALID_ALBUM', '相册名称不能包含 \\ / : * ? " < > |');

  const row = withOwner({ album_name: name }, ctx, caps, 'albums');
  const { data, error } = await supabase.from('albums').insert([row]).select();
  if (error) {
    if (/duplicate|unique|already exists/i.test(String(error.message))) {
      return fail(res, 409, 'DUPLICATE_ALBUM', '同名相册已存在');
    }
    logAlbumErr('albums.create', error);
    return failDb(res, '新建相册失败，请稍后重试');
  }
  const a = data && data[0];
  res.json({ success: true, data: { id: a && a.id, name: a && a.album_name, count: 0, createdAt: a && a.created_at, virtual: false } });
}));

// 删除相册：里面的照片转为「未分类」，文件与照片元数据都不删
app.delete('/api/albums/:id', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.albums) return fail(res, 503, 'NO_ALBUM_MIGRATION', '数据库缺少 albums 表');
  if (!isUuid(req.params.id)) return fail(res, 404, 'NOT_FOUND', '相册不存在');
  const ctx = await ownerScope(req);

  let readQ = supabase.from('albums').select('*').eq('id', req.params.id);
  readQ = scopeQuery(readQ, ctx, caps, 'albums');
  const { data: before, error: readErr } = await readQ.limit(1);
  if (readErr) { logAlbumErr('albums.delete.read', readErr); return failDb(res, '删除相册失败，请稍后重试'); }
  if (!before || !before.length) return fail(res, 404, 'NOT_FOUND', '相册不存在');
  const album = before[0];
  const name = album.album_name;

  // 先把（同一归属人的）照片迁到「未分类」，迁移失败就中止：绝不能在照片没迁走时把相册行删掉，
  // 否则会留下 album_id 已空、album_name 仍指向旧册的「幽灵分类」。
  let moved = 0;
  if (caps.tables.photos) {
    let mq = supabase.from('photos')
      .update({ album_name: ALBUM_NONE, album_id: null })
      .eq('album_name', name);
    mq = scopeToRowOwner(mq, album, caps, 'photos');
    const { data: affected, error: moveErr } = await mq.select('id');
    if (moveErr) { logAlbumErr('albums.delete.move', moveErr); return failDb(res, '相册内照片迁移失败，已取消删除'); }
    moved = affected ? affected.length : 0;
  }

  let delQ = supabase.from('albums').delete().eq('id', req.params.id);
  delQ = scopeQuery(delQ, ctx, caps, 'albums');
  const { error } = await delQ;
  if (error) { logAlbumErr('albums.delete', error); return failDb(res, '删除相册失败，请稍后重试'); }
  res.json({ success: true, movedPhotos: moved, targetAlbum: ALBUM_NONE });
}));

app.get('/api/photos', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.photos) {
    return fail(res, 503, 'NO_ALBUM_MIGRATION', '数据库尚未执行相册迁移：请在 Supabase 执行 supabase/migration-v4-album.sql');
  }
  const ctx = await ownerScope(req);
  const album = typeof req.query.album === 'string' ? cleanText(req.query.album, 24) : '';
  const asc = String(req.query.sort || 'desc') === 'asc';
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 300));

  let q = supabase.from('photos').select('*').order('created_at', { ascending: asc }).limit(limit);
  q = scopeQuery(q, ctx, caps, 'photos');
  if (album && album !== '全部') q = q.eq('album_name', album);

  const { data, error } = await q;
  if (error) { logAlbumErr('photos.list', error); return failDb(res, '照片列表读取失败，请稍后重试'); }

  const rows = data || [];
  const urlMap = await signPhotoPaths(rows.map((r) => r.photo_path));
  const signed = rows.filter((r) => urlMap.get(r.photo_path)).length;

  res.json({
    success: true,
    data: rows.map((r) => shapePhoto(r, urlMap)),
    expiresIn: ALBUM_SIGN_TTL,
    // signed=0 且有条数 → 基本就是 bucket 没建好或没有权限
    storageReady: rows.length === 0 ? null : signed > 0
  });
}));

// 上传：请求体就是图片二进制（前端 ArrayBuffer 直传，避免 multipart 解析开销）
app.post('/api/photos', express.raw({ type: () => true, limit: ALBUM_MAX_BYTES + 64 * 1024 }), wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.photos) {
    return fail(res, 503, 'NO_ALBUM_MIGRATION', '数据库尚未执行相册迁移：请在 Supabase 执行 supabase/migration-v4-album.sql');
  }
  const ctx = await ownerScope(req);

  const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const extByCt = PHOTO_CT_TO_EXT[ct];
  if (!extByCt) return fail(res, 415, 'UNSUPPORTED_TYPE', '仅支持 JPG / JPEG / PNG / WebP 图片');

  const buf = Buffer.isBuffer(req.body) ? req.body : null;
  if (!buf || !buf.length) return fail(res, 400, 'EMPTY_FILE', '没有收到图片数据');
  if (buf.length > ALBUM_MAX_BYTES) {
    return fail(res, 413, 'FILE_TOO_LARGE', `单张图片不能超过 ${ALBUM_MAX_MB} MB`);
  }

  const sniffed = sniffImageExt(buf);
  if (!sniffed) return fail(res, 415, 'INVALID_IMAGE', '文件内容不是有效的 JPG / PNG / WebP 图片');
  if (sniffed !== extByCt) return fail(res, 415, 'TYPE_MISMATCH', '声明的图片类型与实际内容不一致');

  // 注意：Express 已经对 query 做过一次解码，这里不能再 decodeURIComponent，
  // 否则文件名里出现裸 % 会抛 URIError 变成 500（例如「进度100%.png」）
  const qs = (v) => (typeof v === 'string' ? v : '');
  const rawName = qs(req.query.name);
  const albumName = stripAlbumName(qs(req.query.album), 24) || ALBUM_NONE;
  const desc = cleanText(qs(req.query.desc), 200);
  const photoName = safePhotoName(rawName, '未命名.' + sniffed);

  // 文件名校验：扩展名必须在白名单内，且与真实图片格式一致
  const nameExt = extOfName(photoName);
  if (nameExt && PHOTO_ALLOWED_EXT.indexOf(nameExt) < 0) {
    return fail(res, 400, 'INVALID_NAME', '文件扩展名只能是 .jpg / .jpeg / .png / .webp');
  }
  if (nameExt && nameExt !== sniffed && !(sniffed === 'jpg' && nameExt === 'jpeg')) {
    return fail(res, 415, 'EXT_MISMATCH', '文件名扩展名与实际图片格式不一致');
  }

  const objectPath = `${albumFolder(albumName)}/${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${sniffed}`;

  const { error: upErr } = await supabase.storage.from(ALBUM_BUCKET).upload(objectPath, buf, {
    contentType: PHOTO_EXT_TO_CT[sniffed],
    upsert: false,
    cacheControl: '3600'
  });
  if (upErr) {
    if (storageIsMissingBucket(upErr)) {
      return fail(res, 503, 'ALBUM_BUCKET_MISSING', `Storage 中还没有私有 bucket「${ALBUM_BUCKET}」，请先执行 supabase/migration-v4-album.sql`);
    }
    logAlbumErr('photos.upload.storage', upErr);
    return failStorage(res, '图片上传失败，请稍后重试');
  }

  const albumRow = await ensureAlbumRow(albumName, ctx.writeOwner, ctx, caps);
  const row = withOwner({
    album_id: albumRow ? albumRow.id : null,
    album_name: albumName,
    photo_name: photoName,
    photo_path: objectPath,
    photo_size: buf.length,
    photo_type: PHOTO_EXT_TO_CT[sniffed],
    description: desc || null
  }, ctx, caps, 'photos');

  const { data, error } = await supabase.from('photos').insert([row]).select();
  if (error) {
    // 元数据写失败 → 回滚刚上传的文件，避免孤儿对象
    try { await supabase.storage.from(ALBUM_BUCKET).remove([objectPath]); } catch (_) {}
    if (/duplicate|unique/i.test(String(error.message))) return fail(res, 409, 'DUPLICATE_PATH', '该图片已存在，请重试');
    logAlbumErr('photos.insert', error);
    return failDb(res, '照片信息保存失败，请重试');
  }

  const urlMap = await signPhotoPaths([objectPath]);
  res.status(201).json({ success: true, data: shapePhoto(data[0], urlMap), expiresIn: ALBUM_SIGN_TTL });
}));

app.post('/api/photos/sign', wrap(async (req, res) => {
  const ids = Array.isArray((req.body || {}).ids) ? req.body.ids.slice(0, 100) : [];
  if (!ids.length) return fail(res, 400, 'EMPTY_IDS', '没有需要刷新地址的照片');
  const caps = await detectCapabilities();
  const ctx = await ownerScope(req);

  let q = supabase.from('photos').select('id,photo_path').in('id', ids);
  q = scopeQuery(q, ctx, caps, 'photos');
  const { data, error } = await q;
  if (error) { logAlbumErr('photos.sign', error); return failDb(res, '刷新预览地址失败，请稍后重试'); }

  const urlMap = await signPhotoPaths((data || []).map((r) => r.photo_path));
  res.json({
    success: true,
    expiresIn: ALBUM_SIGN_TTL,
    data: (data || []).map((r) => ({ id: r.id, url: urlMap.get(r.photo_path) || null }))
  });
}));

app.patch('/api/photos/:id', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.photos) return fail(res, 503, 'NO_ALBUM_MIGRATION', '数据库尚未执行相册迁移');
  const ctx = await ownerScope(req);

  const body = req.body || {};
  if (!isUuid(req.params.id)) return fail(res, 404, 'NOT_FOUND', '照片不存在');

  const patch = {};
  if (body.photo_name !== undefined) {
    const n = safePhotoName(body.photo_name, '');
    if (!n) return fail(res, 400, 'INVALID_NAME', '图片名称不能为空（最多 80 字）');
    patch.photo_name = n;
  }
  if (body.description !== undefined) patch.description = cleanText(body.description, 200) || null;
  if (!Object.keys(patch).length && body.album_name === undefined) {
    return fail(res, 400, 'EMPTY_PATCH', '没有需要修改的字段');
  }

  // 先读旧记录并校验归属（别人的照片按「不存在」处理）
  let readQ = supabase.from('photos').select('*').eq('id', req.params.id);
  readQ = scopeQuery(readQ, ctx, caps, 'photos');
  const { data: current, error: readErr } = await readQ.limit(1);
  if (readErr) { logAlbumErr('photos.patch.read', readErr); return failDb(res, '保存照片信息失败，请稍后重试'); }
  if (!current || !current.length) return fail(res, 404, 'NOT_FOUND', '照片不存在');

  if (body.album_name !== undefined) {
    const a = stripAlbumName(body.album_name, 24) || ALBUM_NONE;
    patch.album_name = a;
    const albumRow = await ensureAlbumRow(a, current[0].owner_id || ctx.writeOwner, ctx, caps);
    patch.album_id = albumRow ? albumRow.id : null;
  }
  if (!Object.keys(patch).length) return fail(res, 400, 'EMPTY_PATCH', '没有需要修改的字段');

  let updQ = supabase.from('photos').update(patch).eq('id', req.params.id);
  updQ = scopeQuery(updQ, ctx, caps, 'photos');
  const { data, error } = await updQ.select();
  if (error) { logAlbumErr('photos.patch', error); return failDb(res, '保存照片信息失败，请稍后重试'); }
  if (!data || !data.length) return fail(res, 404, 'NOT_FOUND', '照片不存在');

  const urlMap = await signPhotoPaths([data[0].photo_path]);
  res.json({ success: true, data: shapePhoto(data[0], urlMap), expiresIn: ALBUM_SIGN_TTL });
}));

app.delete('/api/photos/:id', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.photos) return fail(res, 503, 'NO_ALBUM_MIGRATION', '数据库尚未执行相册迁移');
  const ctx = await ownerScope(req);

  if (!isUuid(req.params.id)) return fail(res, 404, 'NOT_FOUND', '照片不存在');
  let readQ = supabase.from('photos').select('id,photo_path').eq('id', req.params.id);
  readQ = scopeQuery(readQ, ctx, caps, 'photos');
  const { data, error } = await readQ.limit(1);
  if (error) { logAlbumErr('photos.delete.read', error); return failDb(res, '删除照片失败，请稍后重试'); }
  if (!data || !data.length) return fail(res, 404, 'NOT_FOUND', '照片不存在');

  const objectPath = data[0].photo_path;

  // 顺序：先删文件，再删元数据。文件删失败也要把元数据删掉（否则会留下看不见的记录），
  // 但要在响应里如实标出来，方便后续手动清理。
  let storageDeleted = false;
  let storageError = null;
  try {
    const r = await supabase.storage.from(ALBUM_BUCKET).remove([objectPath]);
    if (r && r.error) { logAlbumErr('photos.delete.storage', r.error); storageError = '存储对象删除失败（详情见服务端日志）'; }
    else storageDeleted = true;
  } catch (e) {
    logAlbumErr('photos.delete.storage', e);
    storageError = '存储对象删除失败（详情见服务端日志）';
  }

  let delQ = supabase.from('photos').delete().eq('id', req.params.id);
  delQ = scopeQuery(delQ, ctx, caps, 'photos');
  const { error: delErr } = await delQ;
  if (delErr) { logAlbumErr('photos.delete', delErr); return failDb(res, '删除照片失败，请稍后重试'); }

  res.json({ success: true, storageDeleted, storageError });
}));

// ============================================================
// 番茄钟
//   POST /api/pomodoro  { duration, type, taskId }
//   GET  /api/pomodoro/stats?days=30
// ============================================================
app.post('/api/pomodoro', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.pomodoro_sessions) {
    return fail(res, 503, 'NO_POMODORO_TABLE', '数据库尚未执行 V3 迁移（缺少 pomodoro_sessions 表）');
  }
  const ctx = await ownerScope(req);

  const body = req.body || {};
  const mode = ['focus', 'short', 'long'].includes(body.type || body.mode) ? (body.type || body.mode) : 'focus';
  const duration = Math.min(Math.max(Number(body.duration) || 25, 1), 180);
  let taskId = body.taskId ? Number(body.taskId) : null;

  // 关联的任务也必须在当前数据范围内，不能把别人的任务挂到自己的专注记录上
  if (taskId) {
    const found = await findScopedTask(taskId, ctx, caps);
    if (found.error) return fail(res, 500, 'DB_ERROR', found.error.message);
    if (!found.task) return fail(res, 404, 'NOT_FOUND', '任务不存在');
  } else {
    taskId = null;
  }

  const row = withOwner({ mode, duration_min: duration, task_id: taskId }, ctx, caps, 'pomodoro_sessions');
  const { data, error } = await supabase
    .from('pomodoro_sessions')
    .insert([row])
    .select();

  if (error) return fail(res, 500, 'DB_ERROR', error.message);
  res.json({ success: true, data: data[0] });
}));

app.get('/api/pomodoro/stats', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.pomodoro_sessions) {
    return res.json({
      success: true,
      data: {
        today: 0, total: 0, minutesToday: 0, minutesTotal: 0,
        daily: [], byTask: [], byHour: [], recent: []
      },
      degraded: true
    });
  }
  const ctx = await ownerScope(req);

  const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
  const since = new Date();
  since.setDate(since.getDate() - days);
  since.setHours(0, 0, 0, 0);

  let q = supabase
    .from('pomodoro_sessions')
    .select('mode, duration_min, task_id, finished_at')
    .gte('finished_at', since.toISOString());
  q = scopeQuery(q, ctx, caps, 'pomodoro_sessions');
  const { data, error } = await q;

  if (error) return fail(res, 500, 'DB_ERROR', error.message);

  const today = todayStr();
  const rows = data || [];
  const focuses = rows.filter((r) => r.mode === 'focus');
  const pk = (iso) => dayKeyOf(iso);
  const minutesOf = (r) => Number(r.duration_min) || 0;
  // 与 dayKeyOf 共用同一固定时区偏移，保证小时分布和自然日统计口径一致
  const hourKeyOf = (iso) => {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return -1;
    return new Date(d.getTime() + TZ_OFFSET_MIN * 60000).getUTCHours();
  };

  // 按任务聚合：没绑定任务的归入 task_id = null
  const taskGroups = new Map();
  focuses.forEach((r) => {
    const id = r.task_id == null ? null : r.task_id;
    const key = id == null ? 'none' : String(id);
    let g = taskGroups.get(key);
    if (!g) { g = { taskId: id, minutes: 0, count: 0 }; taskGroups.set(key, g); }
    g.minutes += minutesOf(r);
    g.count += 1;
  });

  // 任务标题只在当前数据范围内查；已删除或无权查看的任务回落为中性文案
  const titles = new Map();
  const needIds = Array.from(taskGroups.values()).filter((g) => g.taskId != null).map((g) => g.taskId);
  if (needIds.length) {
    let tq = supabase.from('tasks').select('id, title').in('id', needIds);
    tq = scopeQuery(tq, ctx, caps, 'tasks');
    const { data: tdata, error: terror } = await tq;
    if (!terror) (tdata || []).forEach((t) => titles.set(String(t.id), t.title || ''));
  }
  const taskTitleOf = (id) => {
    if (id == null) return '未绑定任务';
    const hit = titles.get(String(id));
    if (hit !== undefined) return hit || ('任务 #' + id);
    return '已删除任务 #' + id;
  };

  const totalMinutes = focuses.reduce((a, b) => a + minutesOf(b), 0);
  const byTask = Array.from(taskGroups.values())
    .map((g) => ({
      taskId: g.taskId,
      title: taskTitleOf(g.taskId),
      minutes: g.minutes,
      count: g.count,
      share: totalMinutes > 0 ? Math.round((g.minutes / totalMinutes) * 100) : 0
    }))
    .sort((a, b) => (b.minutes - a.minutes) || (b.count - a.count));

  const byHour = Array.from({ length: 24 }, (_, h) => ({ hour: h, minutes: 0, count: 0 }));
  const dailyMap = new Map();
  focuses.forEach((r) => {
    const k = pk(r.finished_at);
    const cur = dailyMap.get(k) || { date: k, count: 0, minutes: 0 };
    cur.count += 1;
    cur.minutes += minutesOf(r);
    dailyMap.set(k, cur);
    const h = hourKeyOf(r.finished_at);
    if (h >= 0 && h < 24) { byHour[h].minutes += minutesOf(r); byHour[h].count += 1; }
  });

  const recent = focuses
    .slice()
    .sort((a, b) => String(b.finished_at || '').localeCompare(String(a.finished_at || '')))
    .slice(0, 12)
    .map((r) => ({
      finishedAt: r.finished_at || null,
      minutes: minutesOf(r),
      taskId: r.task_id == null ? null : r.task_id,
      taskTitle: taskTitleOf(r.task_id)
    }));

  res.json({
    success: true,
    data: {
      today: focuses.filter((r) => pk(r.finished_at) === today).length,
      total: focuses.length,
      minutesToday: focuses.filter((r) => pk(r.finished_at) === today).reduce((a, b) => a + minutesOf(b), 0),
      minutesTotal: totalMinutes,
      daily: Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date)),
      byTask,
      byHour,
      recent,
      days
    }
  });
}));

// ============================================================
// 统计
// ============================================================
// 年度热力图（类似 GitHub 贡献图）
app.get('/api/stats/heatmap', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  const ctx = await ownerScope(req);
  const year = Number(req.query.year) || Number(todayStr().slice(0, 4));
  // 年度边界按用户时区计算，避免跨年日归属错位
  const start = new Date(`${year}-01-01T00:00:00${tzSuffix()}`).toISOString();
  const end = new Date(`${year + 1}-01-01T00:00:00${tzSuffix()}`).toISOString();

  const days = {};

  if (caps.tables.task_events) {
    let eq = supabase
      .from('task_events')
      .select('created_at, type')
      .eq('type', 'completed')
      .gte('created_at', start)
      .lt('created_at', end);
    eq = scopeQuery(eq, ctx, caps, 'task_events');
    const { data, error } = await eq;
    if (error) return fail(res, 500, 'DB_ERROR', error.message);
    (data || []).forEach((r) => {
      const k = dayKeyOf(r.created_at);
      days[k] = (days[k] || 0) + 1;
    });
  } else if (caps.columns.completed_at) {
    // 未迁移时降级：用 tasks.completed_at 统计
    let tq = supabase
      .from('tasks').select('completed_at').not('completed_at', 'is', null)
      .gte('completed_at', start).lt('completed_at', end);
    tq = scopeQuery(tq, ctx, caps, 'tasks');
    const { data, error } = await tq;
    if (error) return fail(res, 500, 'DB_ERROR', error.message);
    (data || []).forEach((r) => {
      const k = dayKeyOf(r.completed_at);
      days[k] = (days[k] || 0) + 1;
    });
  }

  const values = Object.values(days);
  const total = values.reduce((a, b) => a + b, 0);
  const max = values.length ? Math.max(...values) : 0;

  // 连续完成天数（从今天往前推算）
  let streak = 0;
  const cursor = new Date();
  for (let i = 0; i < 400; i++) {
    const k = dayKeyOf(cursor);
    if (days[k]) {
      streak += 1;
      cursor.setDate(cursor.getDate() - 1);
    } else if (i === 0) {
      cursor.setDate(cursor.getDate() - 1); // 今天还没完成，从昨天开始算
    } else {
      break;
    }
  }

  res.json({ success: true, data: { year, days, total, max, streak, degraded: !caps.tables.task_events } });
}));

// 概览：完成率、分类、近 7 天、月度
app.get('/api/stats/overview', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  const doneCol = await detectDoneColumn();
  const ctx = await ownerScope(req);

  let tq = supabase.from('tasks').select('*');
  tq = scopeQuery(tq, ctx, caps, 'tasks');
  const { data, error } = await tq;
  if (error) return fail(res, 500, 'DB_ERROR', error.message);

  const rows = data || [];
  const isDone = (r) => (r.completed !== undefined ? !!r.completed : !!r[doneCol]);
  const total = rows.length;
  const done = rows.filter(isDone).length;
  const today = todayStr();

  const byCategory = {};
  rows.forEach((r) => {
    const k = r.category || '未分类';
    if (!byCategory[k]) byCategory[k] = { total: 0, done: 0 };
    byCategory[k].total += 1;
    if (isDone(r)) byCategory[k].done += 1;
  });
  Object.values(byCategory).forEach((v) => { v.rate = v.total ? Math.round((v.done / v.total) * 100) : 0; });

  const last7 = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const key = dayKeyOf(d);
    const n = rows.filter((r) => isDone(r) && dayKeyOf(r.completed_at || r.created_at) === key).length;
    last7.push({ date: key, done: n });
  }

  res.json({
    success: true,
    data: {
      total,
      done,
      pending: total - done,
      rate: total ? Math.round((done / total) * 100) : 0,
      overdue: rows.filter((r) => !isDone(r) && r.due_date && r.due_date < today).length,
      todayDue: rows.filter((r) => !isDone(r) && r.due_date === today).length,
      todayDone: rows.filter((r) => isDone(r) && dayKeyOf(r.completed_at) === today).length,
      byCategory,
      last7
    }
  });
}));

// ============================================================
// 每周复盘（第 4 步新增）
//   GET  /api/review/weekly?week=YYYY-MM-DD   周一到周日聚合 + 规则化小结
//   POST /api/review/weekly/ai  { week }      可选 AI 点评（需 AI_API_KEY，未配置时 503 NO_AI_KEY）
//   · 不新增数据表：复用 tasks / task_events / pomodoro_sessions
//   · 周口径固定为「周一 00:00 ~ 周日 24:00」（APP_TZ_OFFSET_MIN，默认北京时间）
//   · 数据范围沿用 ownerScope：普通用户只看自己，管理员 ?owner=all 才汇总全部
// ============================================================
const WEEKDAY_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

// 取 anchor 所在自然周（周一 ~ 周日）；anchor 不合法时回落到今天
function weekRangeOf(anchor) {
  const a = isDate(anchor) ? anchor : todayStr();
  const [y, m, d] = a.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=周日
  const back = (dow + 6) % 7;                              // 周一为 0
  const start = addDays(a, -back);
  const end = addDays(start, 6);
  return {
    anchor: a,
    start,
    end,
    fromIso: new Date(`${start}T00:00:00${tzSuffix()}`).toISOString(),
    toIso: new Date(`${addDays(end, 1)}T00:00:00${tzSuffix()}`).toISOString()
  };
}

const msOf = (iso) => {
  const t = new Date(iso).getTime();
  return isNaN(t) ? NaN : t;
};

// 规则化文字小结 + 下周建议（不依赖 AI，没有数据时也给出中性提示）
function buildReviewNarrative(s) {
  const hasAny = s.completed > 0 || s.created > 0 || s.due.total > 0 || s.pomodoro.minutes > 0;
  if (!hasAny) {
    return {
      summary: '这一周还没有留下记录：没有新增或完成的任务，也没有专注记录。',
      suggestions: [
        '可以先把 1~2 个下周想做的事写成任务，并给一个明确的截止日期。',
        '想集中精力时，可以打开专注中心，选一个任务开始一次 25 分钟番茄钟。'
      ]
    };
  }

  const diff = s.completed - s.prev.completed;
  const parts = [];
  let p1 = `本周共完成 ${s.completed} 项任务`;
  if (s.completed > 0 || s.prev.completed > 0) {
    if (diff > 0) p1 += `，比上周多 ${diff} 项`;
    else if (diff < 0) p1 += `，比上周少 ${Math.abs(diff)} 项`;
    else p1 += '，与上周持平';
  }
  p1 += '。';
  parts.push(p1);

  if (s.due.total > 0) {
    parts.push(`本周到期任务 ${s.due.total} 项，完成 ${s.due.done} 项，完成率 ${s.due.rate}%` +
      (s.due.pending > 0 ? `，还有 ${s.due.pending} 项未完成。` : '，全部按时收尾。'));
  } else if (s.created > 0) {
    parts.push(`本周新增 ${s.created} 项任务，暂无在本周到期的任务。`);
  }

  if (s.pomodoro.minutes > 0) {
    parts.push(`累计专注 ${s.pomodoro.minutes} 分钟（${s.pomodoro.count} 次番茄钟）。`);
  } else {
    parts.push('本周还没有专注记录。');
  }

  const best = s.daily.filter((d) => d.completed > 0).sort((a, b) => b.completed - a.completed)[0];
  if (best) parts.push(`完成最多的是${best.weekday}（${best.completed} 项）。`);
  if (s.completed > 0 && s.categories.length) {
    const top = s.categories[0];
    parts.push(`完成的任务里「${top.name}」最多，占 ${top.share}%。`);
  }

  const tips = [];
  if (s.due.pending > 0) {
    tips.push(`本周还有 ${s.due.pending} 项到期的任务没完成，挑 1~2 项最重要的顺延到下周，其余的可以删掉或降优先级。`);
  }
  if (s.completed === 0 && s.due.total > 0) {
    tips.push('本周没有任务被完成，下周可以先从最小的那一步开始，给自己一个容易达成的起点。');
  }
  if (s.pomodoro.minutes === 0 && s.completed > 0) {
    tips.push('本周完成了任务但没有专注记录，下次可以试试用番茄钟绑定任务，把专注时长也记下来。');
  }
  if (s.completed > 0 && s.prev.completed > 0 && diff < 0) {
    tips.push(`完成数比上周少了 ${Math.abs(diff)} 项，可以检查是不是任务排得太满，下周按每天 2~3 项来安排。`);
  }
  if (s.completed >= 5 && s.due.pending === 0) {
    tips.push('这周节奏不错，下周可以挑一个分类重点推进，或挑战一个需要更长时间的任务。');
  }
  if (!tips.length) {
    tips.push('保持当前节奏，下周可以给重要任务预留固定的专注时段。');
  }

  return { summary: parts.join(''), suggestions: tips.slice(0, 3) };
}

async function buildWeeklyReview(req, weekOverride) {
  const caps = await detectCapabilities();
  const doneCol = await detectDoneColumn();
  const ctx = await ownerScope(req);
  const today = todayStr();

  // 不能查看未来的周：未来日期一律收口到今天
  const rawAnchor = isDate(weekOverride) ? weekOverride
    : (isDate(req && req.query && req.query.week) ? req.query.week : today);
  const anchor = rawAnchor > today ? today : rawAnchor;

  const cur = weekRangeOf(anchor);
  const prev = weekRangeOf(addDays(cur.start, -1));

  const curFrom = msOf(cur.fromIso), curTo = msOf(cur.toIso);
  const prevFrom = msOf(prev.fromIso);

  // 1) 任务（当前数据范围）
  let tq = supabase.from('tasks').select('*');
  tq = scopeQuery(tq, ctx, caps, 'tasks');
  const { data: taskRows, error: tErr } = await tq;
  if (tErr) return { error: tErr };

  const tasks = taskRows || [];
  const taskMap = new Map(tasks.map((t) => [String(t.id), t]));
  const isDone = (t) => (t.completed !== undefined ? !!t.completed : !!t[doneCol]);

  // 2) 完成记录：优先 task_events（重复任务每次打卡都有记录），缺表时退回 tasks.completed_at
  let allCompletions = [];
  const usedEvents = !!caps.tables.task_events;
  if (usedEvents) {
    let eq = supabase.from('task_events')
      .select('id, task_id, type, created_at')
      .eq('type', 'completed')
      .gte('created_at', prev.fromIso)
      .lt('created_at', cur.toIso);
    eq = scopeQuery(eq, ctx, caps, 'task_events');
    const { data: evs, error: eErr } = await eq;
    if (eErr) return { error: eErr };
    allCompletions = (evs || []).map((e) => {
      const t = taskMap.get(String(e.task_id));
      return {
        at: e.created_at,
        taskId: e.task_id,
        title: t ? (t.title || '') : ('任务 #' + e.task_id),
        category: (t && t.category) || '未分类'
      };
    });
  } else {
    allCompletions = tasks
      .filter((t) => isDone(t) && t.completed_at)
      .map((t) => ({
        at: t.completed_at,
        taskId: t.id,
        title: t.title || '',
        category: t.category || '未分类'
      }));
  }
  const inRange = (iso, from, to) => {
    const t = msOf(iso);
    return !isNaN(t) && t >= from && t < to;
  };
  const curComps = allCompletions.filter((c) => inRange(c.at, curFrom, curTo));
  const prevComps = allCompletions.filter((c) => inRange(c.at, prevFrom, curFrom));

  // 3) 新增任务
  const curCreated = tasks.filter((t) => inRange(t.created_at, curFrom, curTo)).length;
  const prevCreated = tasks.filter((t) => inRange(t.created_at, prevFrom, curFrom)).length;

  // 4) 到期任务：due_date 落在周一~周日之间
  const dueStatsOf = (range) => {
    const list = tasks.filter((t) => t.due_date && t.due_date >= range.start && t.due_date <= range.end);
    const done = list.filter(isDone).length;
    return {
      total: list.length,
      done,
      pending: list.length - done,
      rate: list.length ? Math.round((done / list.length) * 100) : 0
    };
  };
  const due = dueStatsOf(cur);
  const prevDue = dueStatsOf(prev);

  // 5) 专注记录（只统计 mode=focus）
  let focusRows = [];
  if (caps.tables.pomodoro_sessions) {
    let pq = supabase.from('pomodoro_sessions')
      .select('mode, duration_min, task_id, finished_at')
      .eq('mode', 'focus')
      .gte('finished_at', prev.fromIso)
      .lt('finished_at', cur.toIso);
    pq = scopeQuery(pq, ctx, caps, 'pomodoro_sessions');
    const { data: pRows, error: pErr } = await pq;
    if (pErr) return { error: pErr };
    focusRows = pRows || [];
  }
  const curFocus = focusRows.filter((p) => inRange(p.finished_at, curFrom, curTo));
  const prevFocus = focusRows.filter((p) => inRange(p.finished_at, prevFrom, curFrom));
  const minutesOf = (p) => Number(p.duration_min) || 0;
  const curMinutes = curFocus.reduce((a, p) => a + minutesOf(p), 0);
  const prevMinutes = prevFocus.reduce((a, p) => a + minutesOf(p), 0);

  // 6) 每日趋势（周一到周日 7 天，缺数据的日期补 0）
  const daily = [];
  for (let i = 0; i < 7; i++) {
    const date = addDays(cur.start, i);
    const [y, m, d] = date.split('-').map(Number);
    daily.push({
      date,
      weekday: WEEKDAY_CN[new Date(Date.UTC(y, m - 1, d)).getUTCDay()],
      completed: 0,
      minutes: 0
    });
  }
  const dayMap = new Map(daily.map((d) => [d.date, d]));
  curComps.forEach((c) => {
    const o = dayMap.get(dayKeyOf(c.at));
    if (o) o.completed += 1;
  });
  curFocus.forEach((p) => {
    const o = dayMap.get(dayKeyOf(p.finished_at));
    if (o) o.minutes += minutesOf(p);
  });

  // 7) 完成任务的分类分布
  const catCount = new Map();
  curComps.forEach((c) => catCount.set(c.category, (catCount.get(c.category) || 0) + 1));
  const categories = Array.from(catCount.entries())
    .map(([name, count]) => ({
      name,
      count,
      share: curComps.length ? Math.round((count / curComps.length) * 100) : 0
    }))
    .sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name, 'zh'));

  // 8) 本周专注按任务排行（Top 3）
  const pomMap = new Map();
  curFocus.forEach((p) => {
    const id = p.task_id == null ? null : String(p.task_id);
    const key = id == null ? 'none' : id;
    let o = pomMap.get(key);
    if (!o) {
      const t = id == null ? null : taskMap.get(id);
      o = {
        taskId: p.task_id == null ? null : p.task_id,
        title: id == null ? '未绑定任务' : (t ? (t.title || '') : '已删除任务'),
        minutes: 0,
        count: 0
      };
      pomMap.set(key, o);
    }
    o.minutes += minutesOf(p);
    o.count += 1;
  });
  const pomByTask = Array.from(pomMap.values())
    .sort((a, b) => (b.minutes - a.minutes) || (b.count - a.count))
    .slice(0, 3);

  // 9) 最近完成的几条任务（便于展示与 AI 参考）
  const recentDone = curComps
    .slice()
    .sort((a, b) => msOf(b.at) - msOf(a.at))
    .slice(0, 5)
    .map((c) => ({
      taskId: c.taskId,
      title: c.title || ('任务 #' + c.taskId),
      category: c.category,
      date: dayKeyOf(c.at)
    }));

  const isCurrent = today >= cur.start && today <= cur.end;
  const nextAnchor = addDays(cur.start, 7);
  const hasNext = nextAnchor <= today;

  const narrative = buildReviewNarrative({
    completed: curComps.length,
    created: curCreated,
    due,
    pomodoro: { minutes: curMinutes, count: curFocus.length },
    categories,
    daily,
    prev: { completed: prevComps.length }
  });

  return {
    data: {
      week: {
        start: cur.start,
        end: cur.end,
        anchor: cur.anchor,
        isCurrent,
        prevAnchor: addDays(cur.start, -1),
        nextAnchor: hasNext ? nextAnchor : null,
        today
      },
      completed: curComps.length,
      created: curCreated,
      due,
      pomodoro: {
        count: curFocus.length,
        minutes: curMinutes,
        byTask: pomByTask
      },
      prev: {
        completed: prevComps.length,
        created: prevCreated,
        due: prevDue,
        pomodoroMinutes: prevMinutes,
        pomodoroCount: prevFocus.length
      },
      daily,
      categories,
      recentDone,
      summary: narrative.summary,
      suggestions: narrative.suggestions,
      countMode: usedEvents ? 'events' : 'completed_at',
      degraded: {
        task_events: !caps.tables.task_events,
        pomodoro: !caps.tables.pomodoro_sessions
      }
    }
  };
}

app.get('/api/review/weekly', wrap(async (req, res) => {
  const out = await buildWeeklyReview(req);
  if (out.error) return fail(res, 500, 'DB_ERROR', out.error.message);
  res.json({ success: true, data: out.data });
}));

// 统一的对话调用（只给周复盘 AI 点评使用，不改动既有 /api/ai/chat 与 /api/ai/plan）
async function callAiChat({ sys, user, temperature = 0.5, maxTokens = 600, tag = 'ai' }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), AI_TIMEOUT_MS);
  try {
    const r = await fetch(`${AI_API_BASE}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${AI_API_KEY}`
      },
      body: JSON.stringify({
        model: AI_MODEL,
        messages: [
          { role: 'system', content: sys },
          { role: 'user', content: user }
        ],
        temperature,
        max_tokens: maxTokens
      }),
      signal: ctrl.signal
    });

    const text = await r.text();
    if (!r.ok) {
      console.error(`[${tag}] 上游 ${r.status}:`, redact(text).slice(0, 200));
      if (r.status === 401 || r.status === 403) {
        markAiBad('AI_AUTH_FAILED', `API Key 无效或已过期（HTTP ${r.status}）`);
        return { ok: false, status: 502, code: 'AI_AUTH_FAILED', message: 'AI 服务鉴权失败，请管理员检查 AI_API_KEY', extra: { upstreamStatus: r.status } };
      }
      if (r.status === 402) {
        markAiBad('AI_QUOTA', 'AI 账户余额不足（HTTP 402）');
        return { ok: false, status: 502, code: 'AI_QUOTA', message: 'AI 服务账户余额不足，请管理员充值后重试', extra: { upstreamStatus: 402 } };
      }
      if (r.status === 429) {
        markAiBad('AI_RATE_LIMIT', '请求过于频繁（HTTP 429）');
        return { ok: false, status: 502, code: 'AI_RATE_LIMIT', message: 'AI 服务限流，请稍后再试', extra: { upstreamStatus: 429 } };
      }
      markAiBad('AI_UPSTREAM_ERROR', `AI 服务返回 HTTP ${r.status}`);
      return { ok: false, status: 502, code: 'AI_UPSTREAM_ERROR', message: `调用 AI 接口失败（HTTP ${r.status}）`, extra: { upstreamStatus: r.status } };
    }

    const json = JSON.parse(text);
    const reply = json.choices && json.choices[0] && json.choices[0].message
      ? json.choices[0].message.content
      : '';
    markAiOk();
    return { ok: true, reply: String(reply || '').trim() };
  } catch (err) {
    if (err.name === 'AbortError') {
      console.error(`[${tag}] 请求超时（${AI_TIMEOUT_MS}ms）`);
      markAiBad('AI_TIMEOUT', `AI 服务响应超时（${Math.round(AI_TIMEOUT_MS / 1000)} 秒）`);
      return { ok: false, status: 504, code: 'AI_TIMEOUT', message: `AI 服务响应超时（${Math.round(AI_TIMEOUT_MS / 1000)} 秒），请稍后重试` };
    }
    console.error(`[${tag}] 请求失败：`, redact(err.message).slice(0, 200));
    markAiBad('AI_NETWORK_ERROR', '无法连接 AI 服务，请检查服务器网络');
    return { ok: false, status: 502, code: 'AI_NETWORK_ERROR', message: '无法连接 AI 服务，请检查服务器网络' };
  } finally {
    clearTimeout(timer);
  }
}

app.post('/api/review/weekly/ai', wrap(async (req, res) => {
  if (!AI_READY) {
    return fail(res, 503, 'NO_AI_KEY', '服务端未配置 AI_API_KEY，AI 点评暂不可用', { configured: false });
  }
  const weekParam = (req.body && req.body.week) || '';
  const out = await buildWeeklyReview(req, isDate(weekParam) ? weekParam : '');
  if (out.error) return fail(res, 500, 'DB_ERROR', out.error.message);

  const d = out.data;
  const facts = [
    `周期：${d.week.start} 至 ${d.week.end}（周一到周日，${d.week.isCurrent ? '本周进行中' : '历史周'}）`,
    `本周完成 ${d.completed} 项任务（上周 ${d.prev.completed} 项）；本周新增 ${d.created} 项`,
    `本周到期任务 ${d.due.total} 项，完成 ${d.due.done} 项，完成率 ${d.due.rate}%（上周 ${d.prev.due.rate}%）`,
    `本周专注 ${d.pomodoro.minutes} 分钟 / ${d.pomodoro.count} 次番茄钟（上周 ${d.prev.pomodoroMinutes} 分钟）`,
    '每日完成：' + d.daily.map((x) => `${x.weekday}${x.completed}项/${x.minutes}分钟`).join('，'),
    d.categories.length
      ? '完成分类：' + d.categories.map((c) => `${c.name}${c.count}项(${c.share}%)`).join('、')
      : '完成分类：暂无',
    d.pomodoro.byTask.length
      ? '专注投入排行：' + d.pomodoro.byTask.map((t) => `${t.title}${t.minutes}分钟`).join('、')
      : '专注投入排行：暂无'
  ].join('\n');

  const sys = [
    '你是学习与任务管理教练。请根据用户这一周的任务与专注数据，写一段简短的中文复盘点评。',
    '要求：先用一句话概括本周表现，再肯定 1 个做得好的地方，指出 1 个最值得改进的地方，最后给 2 条具体、可执行的下周建议。',
    '语气鼓励、具体，不写空话；总字数控制在 150~250 字；只使用给定数据，不要编造数字；直接输出正文，不要 JSON、不要标题。'
  ].join('\n');

  const r = await callAiChat({ sys, user: facts, temperature: 0.5, maxTokens: 500, tag: 'review-ai' });
  if (!r.ok) return fail(res, r.status, r.code, r.message, r.extra);
  if (!r.reply) return fail(res, 502, 'AI_EMPTY', 'AI 这次没有返回内容，请稍后再试');

  res.json({ success: true, reply: r.reply, model: AI_MODEL, week: d.week.start });
}));

// ============================================================
// 数据备份：导出 JSON / CSV
// ============================================================
app.get('/api/export', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  const ctx = await ownerScope(req);
  const format = String(req.query.format || 'json').toLowerCase();

  let tq = supabase.from('tasks').select('*').order('created_at', { ascending: true });
  tq = scopeQuery(tq, ctx, caps, 'tasks');
  const { data: tasks, error } = await tq;
  if (error) return fail(res, 500, 'DB_ERROR', error.message);

  let subtasks = [];
  if (caps.tables.subtasks) {
    let sq = supabase.from('subtasks').select('*');
    sq = scopeQuery(sq, ctx, caps, 'subtasks');
    const { data } = await sq;
    subtasks = data || [];
  }
  let categories = DEFAULT_CATEGORIES;
  if (caps.tables.categories) {
    let cq = supabase.from('categories').select('*');
    cq = scopeQuery(cq, ctx, caps, 'categories');
    const { data } = await cq;
    if (data && data.length) categories = data;
  }

  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

  if (format === 'csv') {
    const header = ['id', 'title', 'priority', 'category', 'status', 'completed', 'due_date', 'repeat_type', 'created_at', 'completed_at'];
    const esc = (v) => {
      const s = v === null || v === undefined ? '' : String(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [header.join(',')];
    (tasks || []).forEach((r) => {
      lines.push([
        r.id, r.title, r.priority, r.category || '',
        r.status || (r.is_complete || r.completed ? 'done' : 'todo'),
        (r.is_complete !== undefined ? r.is_complete : r.completed) ? '是' : '否',
        r.due_date || '', r.repeat_type || 'none', r.created_at || '', r.completed_at || ''
      ].map(esc).join(','));
    });
    // BOM：Excel 打开中文不乱码
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="tasks-${stamp}.csv"`);
    return res.send('\uFEFF' + lines.join('\r\n'));
  }

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="tasks-backup-${stamp}.json"`);
  res.send(JSON.stringify({
    version: '3.0',
    exportedAt: new Date().toISOString(),
    capabilities: { v3: caps.v3 },
    tasks: tasks || [],
    subtasks,
    categories
  }, null, 2));
}));

// ============================================================
// 数据恢复
//   POST /api/import { mode: 'merge', tasks: [...] }
//   merge 模式：按 title + due_date 判重，已存在则跳过，绝不覆盖
// ============================================================
app.post('/api/import', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  const doneCol = await detectDoneColumn();
  const ctx = await ownerScope(req);
  const body = req.body || {};

  const list = Array.isArray(body.tasks) ? body.tasks : null;
  if (!list) return fail(res, 400, 'INVALID_BODY', '请求体需要包含 tasks 数组');
  if (list.length > 5000) return fail(res, 400, 'TOO_MANY', '一次最多导入 5000 条');

  let existQ = supabase.from('tasks').select('title, due_date');
  existQ = scopeQuery(existQ, ctx, caps, 'tasks');
  const { data: exist, error: readErr } = await existQ;
  if (readErr) return fail(res, 500, 'DB_ERROR', readErr.message);
  const seen = new Set((exist || []).map((r) => `${r.title}|${r.due_date || ''}`));

  let inserted = 0;
  let skipped = 0;
  const failed = [];

  for (const item of list) {
    const title = cleanText(item && item.title, 200);
    if (!title) { skipped += 1; continue; }

    const due = isDate(item.due_date || item.dueDate) ? (item.due_date || item.dueDate) : null;
    const key = `${title}|${due || ''}`;
    if (seen.has(key)) { skipped += 1; continue; }

    const priority = PRIORITIES.includes(item.priority) ? item.priority : '中';
    const done = item.completed === true || item.completed === '是' || item.status === 'done'
      || item.is_complete === true;

    const row = { title, priority, [doneCol]: done };
    if (caps.columns.category) row.category = item.category ? cleanText(item.category, 20) : null;
    if (caps.columns.due_date) row.due_date = due;
    if (caps.columns.status) row.status = done ? 'done' : (STATUSES.includes(item.status) ? item.status : 'todo');
    if (caps.columns.completed_at && done) row.completed_at = item.completed_at || new Date().toISOString();
    if (caps.columns.repeat_type) row.repeat_type = REPEATS.includes(item.repeat_type) ? item.repeat_type : 'none';
    withOwner(row, ctx, caps, 'tasks');

    const { error } = await supabase.from('tasks').insert([row]);
    if (error) failed.push({ title, message: error.message });
    else { inserted += 1; seen.add(key); }
  }

  res.json({ success: true, data: { inserted, skipped, failed: failed.length, errors: failed.slice(0, 10) } });
}));

// ============================================================
// AI 助手（后端代理，密钥不进前端）
// ============================================================
app.get('/api/ai/status', wrap(async (req, res) => {
  // ?verify=1 时主动探测一次上游，避免前端把“有密钥”误当成“能用”
  if (String(req.query.verify || '') === '1') await probeAiUpstream();

  res.json({
    success: true,
    configured: AI_READY,
    healthy: AI_READY ? aiState.healthy : false,   // null=未验证 / true=可用 / false=有问题
    model: AI_MODEL,
    base: AI_API_BASE,
    checkedAt: aiState.checkedAt,
    lastError: aiState.lastError
  });
}));

app.post('/api/ai/chat', wrap(async (req, res) => {
  if (!AI_READY) {
    return fail(res, 503, 'NO_AI_KEY', '服务端未配置 AI_API_KEY，AI 助手暂不可用', {
      configured: false
    });
  }

  const message = cleanText((req.body || {}).message, 1000);
  if (!message) return fail(res, 400, 'INVALID_MESSAGE', '请输入内容');

  // 附带当前任务摘要，让回答更贴合实际（只取当前数据范围内的任务）
  const caps = await detectCapabilities();
  const ctx = await ownerScope(req);
  let summaryQ = supabase.from('tasks').select('*').limit(200);
  summaryQ = scopeQuery(summaryQ, ctx, caps, 'tasks');
  const { data: rows } = await summaryQ;
  const doneCol = await detectDoneColumn();
  const summary = (rows || []).slice(0, 40).map((r) => {
    const done = r.completed !== undefined ? r.completed : r[doneCol];
    return `- ${r.title}（${r.priority || '中'}${r.due_date ? '，截止 ' + r.due_date : ''}${done ? '，已完成' : ''}）`;
  }).join('\n');

  const sys = [
    '你是任务管理系统的助理，回答要简短、具体、可执行，全部使用中文。',
    '用户的任务清单如下（最多 40 条）：',
    summary || '（暂无任务）'
  ].join('\n');

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), AI_TIMEOUT_MS);

  try {
    const r = await fetch(`${AI_API_BASE}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${AI_API_KEY}`
      },
      body: JSON.stringify({
        model: AI_MODEL,
        messages: [
          { role: 'system', content: sys },
          { role: 'user', content: message }
        ],
        temperature: 0.7,
        max_tokens: 800
      }),
      signal: ctrl.signal
    });

    const text = await r.text();
    if (!r.ok) {
      // 日志只保留脱敏后的片段，绝不打印 Authorization
      console.error(`[ai/chat] 上游 ${r.status}:`, redact(text).slice(0, 200));

      if (r.status === 401 || r.status === 403) {
        markAiBad('AI_AUTH_FAILED', `API Key 无效或已过期（HTTP ${r.status}）`);
        return fail(res, 502, 'AI_AUTH_FAILED',
          `AI 服务鉴权失败（HTTP ${r.status}）：服务商拒绝了当前密钥，请管理员检查 AI_API_KEY`, {
            upstreamStatus: r.status
          });
      }
      if (r.status === 402) {
        markAiBad('AI_QUOTA', 'AI 账户余额不足（HTTP 402）');
        return fail(res, 502, 'AI_QUOTA', 'AI 服务账户余额不足，请管理员充值后重试', { upstreamStatus: 402 });
      }
      if (r.status === 429) {
        markAiBad('AI_RATE_LIMIT', '请求过于频繁（HTTP 429）');
        return fail(res, 502, 'AI_RATE_LIMIT', 'AI 服务限流，请稍后再试', { upstreamStatus: 429 });
      }

      markAiBad('AI_UPSTREAM_ERROR', `AI 服务返回 HTTP ${r.status}`);
      const hint = r.status >= 500 ? 'AI 服务端异常' : '调用 AI 接口失败';
      return fail(res, 502, 'AI_UPSTREAM_ERROR', `${hint}（HTTP ${r.status}）`, {
        upstreamStatus: r.status
      });
    }

    const json = JSON.parse(text);
    const reply = json.choices && json.choices[0] && json.choices[0].message
      ? json.choices[0].message.content
      : '';
    markAiOk();
    res.json({ success: true, reply: reply || '（AI 未返回内容）', model: AI_MODEL });
  } catch (err) {
    if (err.name === 'AbortError') {
      console.error(`[ai/chat] 请求超时（${AI_TIMEOUT_MS}ms）`);
      markAiBad('AI_TIMEOUT', `AI 服务响应超时（${Math.round(AI_TIMEOUT_MS / 1000)} 秒）`);
      return fail(res, 504, 'AI_TIMEOUT',
        `AI 服务响应超时（${Math.round(AI_TIMEOUT_MS / 1000)} 秒），请稍后重试`);
    }
    console.error('[ai/chat] 请求失败：', redact(err.message).slice(0, 200));
    markAiBad('AI_NETWORK_ERROR', '无法连接 AI 服务，请检查服务器网络');
    return fail(res, 502, 'AI_NETWORK_ERROR', '无法连接 AI 服务，请检查服务器网络');
  } finally {
    clearTimeout(timer);
  }
}));

// ------------------------------------------------------------
// POST /api/ai/plan  { message }
//   把一句自然语言需求拆成「结构化任务清单」，供前端一键写入 tasks
//   与 /api/ai/chat 相互独立：chat 的入参/返回结构保持原样，不受影响
// ------------------------------------------------------------
const AI_PLAN_MAX = 8;

// 模型偶尔会裹 ```json 或加解释文字，这里做容错解析 + 字段清洗
function normalizeAiPlan(raw) {
  const text = String(raw || '').trim();
  if (!text) return [];

  const cleaned = text.replace(/^```(?:json)?/i, '').replace(/```\s*$/, '').trim();
  let obj = null;
  try {
    obj = JSON.parse(cleaned);
  } catch (_) {
    const s = cleaned.indexOf('{');
    const e = cleaned.lastIndexOf('}');
    if (s >= 0 && e > s) {
      try { obj = JSON.parse(cleaned.slice(s, e + 1)); } catch (_2) { obj = null; }
    }
  }
  if (!obj) return [];

  const list = Array.isArray(obj) ? obj : (Array.isArray(obj.tasks) ? obj.tasks : []);
  const seen = new Set();
  const out = [];

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const title = cleanText(item.title || item.name || '', 120).replace(/^\s*\d+[.、)]\s*/, '');
    if (!title) continue;
    const key = title.toLowerCase();
    if (seen.has(key)) continue;           // 同一批内按标题去重
    seen.add(key);

    const rawP = String(item.priority || '').trim();
    const priority = PRIORITIES.includes(rawP) ? rawP : '中';

    const rawD = String(item.due_date || item.dueDate || '').trim();
    const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(rawD) && isDate(rawD) ? rawD : null;

    out.push({
      title,
      priority,
      dueDate,
      description: cleanText(item.description || item.note || '', 200)
    });
    if (out.length >= AI_PLAN_MAX) break;
  }
  return out;
}

app.post('/api/ai/plan', wrap(async (req, res) => {
  if (!AI_READY) {
    return fail(res, 503, 'NO_AI_KEY', '服务端未配置 AI_API_KEY，AI 助手暂不可用', { configured: false });
  }

  const message = cleanText((req.body || {}).message, 500);
  if (!message) return fail(res, 400, 'INVALID_MESSAGE', '请先输入你的需求，例如「帮我安排明天的学习任务」');

  const today = todayStr();
  const sys = [
    '你是任务拆解助手，把用户的一句话需求拆成 1~5 条可执行任务。',
    '只输出 JSON，不要任何解释文字，格式严格为：',
    '{"tasks":[{"title":"任务标题","priority":"高|中|低","due_date":"YYYY-MM-DD 或 null","description":"一句话补充"}]}',
    `今天是 ${today}。遇到「明天」「后天」「本周五」这类相对日期必须换算成具体日期；无法确定就填 null。`,
    'priority 只能是 高、中、低 三者之一；标题不超过 30 字，不要带序号前缀。'
  ].join('\n');

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), AI_TIMEOUT_MS);

  try {
    const r = await fetch(`${AI_API_BASE}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${AI_API_KEY}`
      },
      body: JSON.stringify({
        model: AI_MODEL,
        messages: [
          { role: 'system', content: sys },
          { role: 'user', content: message }
        ],
        temperature: 0.2,
        max_tokens: 900,
        response_format: { type: 'json_object' }
      }),
      signal: ctrl.signal
    });

    const text = await r.text();
    if (!r.ok) {
      console.error(`[ai/plan] 上游 ${r.status}:`, redact(text).slice(0, 200));
      if (r.status === 401 || r.status === 403) {
        markAiBad('AI_AUTH_FAILED', `API Key 无效或已过期（HTTP ${r.status}）`);
        return fail(res, 502, 'AI_AUTH_FAILED',
          `AI 服务鉴权失败（HTTP ${r.status}），请管理员检查 AI_API_KEY`, { upstreamStatus: r.status });
      }
      if (r.status === 402) {
        markAiBad('AI_QUOTA', 'AI 账户余额不足（HTTP 402）');
        return fail(res, 502, 'AI_QUOTA', 'AI 服务账户余额不足，请管理员充值后重试', { upstreamStatus: 402 });
      }
      if (r.status === 429) {
        markAiBad('AI_RATE_LIMIT', '请求过于频繁（HTTP 429）');
        return fail(res, 502, 'AI_RATE_LIMIT', 'AI 服务限流，请稍后再试', { upstreamStatus: 429 });
      }
      markAiBad('AI_UPSTREAM_ERROR', `AI 服务返回 HTTP ${r.status}`);
      return fail(res, 502, 'AI_UPSTREAM_ERROR', `调用 AI 接口失败（HTTP ${r.status}）`, { upstreamStatus: r.status });
    }

    const json = JSON.parse(text);
    const raw = json.choices && json.choices[0] && json.choices[0].message
      ? json.choices[0].message.content
      : '';

    const tasks = normalizeAiPlan(raw);
    if (!tasks.length) {
      markAiBad('AI_BAD_JSON', 'AI 未返回可解析的任务列表');
      return fail(res, 502, 'AI_BAD_JSON', 'AI 这次没给出有效任务清单，换个说法再试一次');
    }

    markAiOk();
    res.json({ success: true, tasks, model: AI_MODEL });
  } catch (err) {
    if (err.name === 'AbortError') {
      console.error(`[ai/plan] 请求超时（${AI_TIMEOUT_MS}ms）`);
      markAiBad('AI_TIMEOUT', `AI 服务响应超时（${Math.round(AI_TIMEOUT_MS / 1000)} 秒）`);
      return fail(res, 504, 'AI_TIMEOUT',
        `AI 服务响应超时（${Math.round(AI_TIMEOUT_MS / 1000)} 秒），请稍后重试`);
    }
    console.error('[ai/plan] 请求失败：', redact(err.message).slice(0, 200));
    markAiBad('AI_NETWORK_ERROR', '无法连接 AI 服务，请检查服务器网络');
    return fail(res, 502, 'AI_NETWORK_ERROR', '无法连接 AI 服务，请检查服务器网络');
  } finally {
    clearTimeout(timer);
  }
}));

// ============================================================
// 元信息 / 健康检查 / 诊断
// ============================================================
app.get('/api/meta', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  const ctx = await ownerScope(req);

  let tq = supabase.from('tasks').select('*');
  tq = scopeQuery(tq, ctx, caps, 'tasks');
  const { data: rows, error } = await tq;
  if (error) return fail(res, 500, 'DB_ERROR', error.message);

  const doneCol = await detectDoneColumn();
  const isDone = (r) => (r.completed !== undefined ? !!r.completed : !!r[doneCol]);
  const today = todayStr();

  let categories = DEFAULT_CATEGORIES.map((c) => c.name);
  if (caps.tables.categories) {
    let cq = supabase.from('categories').select('name').order('sort_order');
    cq = scopeQuery(cq, ctx, caps, 'categories');
    const { data: cats } = await cq;
    if (cats && cats.length) {
      const names = [];
      cats.forEach((c) => { if (c.name && names.indexOf(c.name) < 0) names.push(c.name); });
      categories = names;
    }
  }

  res.json({
    success: true,
    version: '3.0',
    features: {
      dueDate: caps.columns.due_date,
      category: caps.columns.category,
      completedAt: caps.columns.completed_at,
      status: caps.columns.status,
      repeat: caps.columns.repeat_type,
      subtasks: caps.tables.subtasks,
      pomodoro: caps.tables.pomodoro_sessions,
      heatmap: caps.tables.task_events,
      categories: caps.tables.categories,
      album: caps.tables.photos,
      albumTable: caps.tables.albums,
      ai: AI_READY,
      ownerIsolation: caps.ownerReady
    },
    dataScope: { mode: ctx.scope, enabled: ctx.enabled },
    categories,
    counts: {
      total: (rows || []).length,
      done: (rows || []).filter(isDone).length,
      pending: (rows || []).filter((r) => !isDone(r)).length,
      todayDue: (rows || []).filter((r) => !isDone(r) && r.due_date === today).length,
      overdue: (rows || []).filter((r) => !isDone(r) && r.due_date && r.due_date < today).length
    }
  });
}));

app.get('/api/health', async (req, res) => {
  const base = {
    ok: true,
    version: '3.0',
    configured: CONFIGURED,
    ai: AI_READY,
    aiHealthy: AI_READY ? aiState.healthy : false,   // null=未验证 / true / false
    db: { keySource: DB_KEY_SOURCE }  // 仅标识凭据来源，绝不返回密钥内容
  };
  if (!CONFIGURED) return res.json({ ...base, database: { reachable: false } });

  try {
    const caps = await detectCapabilities(true);
    const { error } = await supabase.from('tasks').select('id').limit(1);
    res.json({
      ...base,
      database: {
        reachable: !error,
        error: error ? error.message : null,
        features: {
          category: caps.columns.category,
          completedAt: caps.columns.completed_at,
          dueDate: caps.columns.due_date,
          status: caps.columns.status,
          repeat: caps.columns.repeat_type,
          subtasks: caps.tables.subtasks,
          pomodoro: caps.tables.pomodoro_sessions,
          taskEvents: caps.tables.task_events,
          categories: caps.tables.categories,
          album: caps.tables.photos,
          albumTable: caps.tables.albums,
          ownerIsolation: caps.ownerReady
        },
        migratedV3: caps.v3,
        // 相册存储：只报桶名与限制，不含任何密钥
        album: { bucket: ALBUM_BUCKET, maxMB: ALBUM_MAX_MB, signTTL: ALBUM_SIGN_TTL, ready: caps.tables.photos }
      }
    });
  } catch (err) {
    res.status(500).json({ ...base, ok: false, database: { reachable: false, error: err.message } });
  }
});

// 深度诊断（排查连接问题用，保留自 V1）
app.get('/api/diag', async (req, res) => {
  const result = { url: SUPABASE_URL, steps: [] };
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/`, {
      headers: { apikey: DB_KEY, Authorization: `Bearer ${DB_KEY}` }
    });
    result.steps.push({ step: 'fetch /rest/v1/', http: r.status });
  } catch (e) {
    result.steps.push({
      step: 'fetch /rest/v1/',
      error: e.message,
      cause: e.cause ? String(e.cause.code || e.cause.message) : null
    });
  }

  try {
    const { data, error } = await supabase.from('tasks').select('id').limit(1);
    result.steps.push({ step: 'supabase-js select', ok: !error, error: error ? error.message : null, rows: data ? data.length : null });
  } catch (e) {
    result.steps.push({ step: 'supabase-js select', thrown: e.message });
  }

  result.capabilities = await detectCapabilities(true);
  result.env = { node: process.version, hasProxy: !!(process.env.HTTPS_PROXY || process.env.https_proxy) };
  res.json(result);
});

// ============================================================
// 健身中心 · 身体数据（第五阶段）
// ------------------------------------------------------------
// 数据来源约定：
//   第一阶段只写 manual（用户手动录入），接口不会伪造其它来源。
//   ant_fortune / health_connect / device_sync 仅作为字段预留，
//   本次不实现任何自动同步，也不尝试调用未公开的接口。
//
// 路由顺序说明：
//   export.* / import 必须注册在 /:id 之前，否则会被当成 id 吃掉。
// ============================================================

// 数值字段：[列名, 最小值, 最大值, 小数位]
const BODY_NUM_FIELDS = [
  ['weight_kg', 0.1, 500, 2],
  ['bmi', 0.1, 100, 1],
  ['body_fat_percent', 0, 100, 2],
  ['fat_mass_kg', 0, 500, 2],
  ['muscle_mass_kg', 0, 500, 2],
  ['skeletal_muscle_kg', 0, 500, 2],
  ['water_percent', 0, 100, 2],
  ['bone_mass_kg', 0, 100, 2],
  ['basal_metabolism', 1, 20000, 0],
  ['visceral_fat_level', 0, 60, 0],
  ['protein_percent', 0, 100, 2]
];

const BODY_LABELS = {
  measured_at: '测量时间',
  weight_kg: '体重(kg)',
  bmi: 'BMI',
  body_fat_percent: '体脂率(%)',
  fat_mass_kg: '脂肪量(kg)',
  muscle_mass_kg: '肌肉量(kg)',
  skeletal_muscle_kg: '骨骼肌量(kg)',
  water_percent: '水分率(%)',
  bone_mass_kg: '骨量(kg)',
  basal_metabolism: '基础代谢(kcal)',
  visceral_fat_level: '内脏脂肪等级',
  protein_percent: '蛋白质率(%)',
  source: '数据来源',
  notes: '身体备注'
};

// 表是否已迁移（缓存 30 秒，避免每个请求都探测）
let bodyCap = { at: 0, ready: null };
async function bodyReady(force = false) {
  if (!force && bodyCap.ready !== null && Date.now() - bodyCap.at < 30000) return bodyCap.ready;
  const { error } = await supabase.from('body_measurements').select('id').limit(1);
  bodyCap = { at: Date.now(), ready: !error };
  return bodyCap.ready;
}

function bodyNotReady(res) {
  return fail(res, 503, 'NO_BODY_TABLE',
    '数据库尚未执行第五阶段迁移（缺少 body_measurements 表），请先运行 supabase/migration-v5-body-measurements.sql');
}

// 数值清洗：'' / null → null（视为未填）；非法或越界 → undefined（调用方报错）
function bodyNum(v, min, max, decimals) {
  if (v === null || v === undefined) return null;
  const s = typeof v === 'string' ? v.trim() : v;
  if (s === '') return null;
  const n = Number(s);
  if (!Number.isFinite(n)) return undefined;
  if (n < min || n > max) return undefined;
  const f = Math.pow(10, decimals);
  return Math.round(n * f) / f;
}

// 测量时间：接受 ISO / datetime-local；无时区按服务器本地时区解释
function bodyTime(v) {
  if (typeof v !== 'string' || !v.trim()) return null;
  const d = new Date(v.trim());
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// 把请求体整理成可写库的行；返回 { row } 或 { error }
function buildBodyRow(body, { partial = false } = {}) {
  const out = {};
  const bad = [];

  for (const [key, min, max, dec] of BODY_NUM_FIELDS) {
    if (partial && !Object.prototype.hasOwnProperty.call(body, key)) continue;
    const v = bodyNum(body[key], min, max, dec);
    if (v === undefined) { bad.push(BODY_LABELS[key]); continue; }
    out[key] = v;
  }

  if (!partial || Object.prototype.hasOwnProperty.call(body, 'measured_at')) {
    const t = bodyTime(body.measured_at);
    if (!t) bad.push('测量时间');
    else out.measured_at = t;
  }

  if (!partial || Object.prototype.hasOwnProperty.call(body, 'notes')) {
    const n = cleanText(body.notes, 1000);
    out.notes = n || null;
  }

  // 来源第一阶段固定 manual；即使传别的值也不采信，避免伪造设备数据
  if (!partial) out.source = 'manual';
  else if (Object.prototype.hasOwnProperty.call(body, 'source')) out.source = 'manual';

  if (bad.length) return { error: `以下字段格式不正确：${bad.join('、')}` };
  return { row: out };
}

// 列表：按测量时间倒序
app.get('/api/body-measurements', wrap(async (req, res) => {
  if (!(await bodyReady())) return bodyNotReady(res);
  const caps = await detectCapabilities();
  const ctx = await ownerScope(req);

  const limit = Math.min(Number(req.query.limit) || 500, 2000);
  const from = isDate(req.query.from) ? req.query.from : null;
  const to = isDate(req.query.to) ? req.query.to : null;

  let q = supabase.from('body_measurements').select('*')
    .order('measured_at', { ascending: false }).limit(limit);
  q = scopeQuery(q, ctx, caps, 'body_measurements');
  if (from) q = q.gte('measured_at', `${from}T00:00:00+08:00`);
  if (to) q = q.lte('measured_at', `${to}T23:59:59+08:00`);

  const { data, error } = await q;
  if (error) return fail(res, 500, 'DB_ERROR', error.message);

  const rows = data || [];
  res.json({
    success: true,
    data: rows,
    stats: {
      count: rows.length,
      latest: rows[0] || null,
      lastAt: rows.length ? rows[0].measured_at : null,
      firstAt: rows.length ? rows[rows.length - 1].measured_at : null
    },
    capabilities: { body: true }
  });
}));

// 导出 CSV（全量，按时间升序，便于表格软件画图）
app.get('/api/body-measurements/export.csv', wrap(async (req, res) => {
  if (!(await bodyReady())) return bodyNotReady(res);
  const caps = await detectCapabilities();
  const ctx = await ownerScope(req);

  let q = supabase.from('body_measurements')
    .select('*').order('measured_at', { ascending: true });
  q = scopeQuery(q, ctx, caps, 'body_measurements');
  const { data, error } = await q;
  if (error) return fail(res, 500, 'DB_ERROR', error.message);

  const cols = ['measured_at', 'weight_kg', 'bmi', 'body_fat_percent', 'fat_mass_kg',
    'muscle_mass_kg', 'skeletal_muscle_kg', 'water_percent', 'bone_mass_kg',
    'basal_metabolism', 'visceral_fat_level', 'protein_percent', 'source', 'notes'];

  const esc = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const fmtTime = (v) => {
    if (!v) return '';
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return String(v);
    const p = (n) => String(n).padStart(2, '0');
    const x = new Date(d.getTime() + TZ_OFFSET_MIN * 60000);
    return `${x.getUTCFullYear()}-${p(x.getUTCMonth() + 1)}-${p(x.getUTCDate())} ${p(x.getUTCHours())}:${p(x.getUTCMinutes())}`;
  };

  const lines = [cols.map((c) => esc(BODY_LABELS[c] || c)).join(',')];
  (data || []).forEach((r) => {
    lines.push(cols.map((c) => esc(c === 'measured_at' ? fmtTime(r[c]) : r[c])).join(','));
  });

  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="body-measurements-${stamp}.csv"`);
  res.send('\uFEFF' + lines.join('\r\n'));
}));

// 导出 JSON 备份
app.get('/api/body-measurements/export.json', wrap(async (req, res) => {
  if (!(await bodyReady())) return bodyNotReady(res);
  const caps = await detectCapabilities();
  const ctx = await ownerScope(req);

  let q = supabase.from('body_measurements')
    .select('*').order('measured_at', { ascending: true });
  q = scopeQuery(q, ctx, caps, 'body_measurements');
  const { data, error } = await q;
  if (error) return fail(res, 500, 'DB_ERROR', error.message);

  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="body-measurements-backup-${stamp}.json"`);
  res.send(JSON.stringify({
    version: '3.0',
    module: 'body_measurements',
    exportedAt: new Date().toISOString(),
    count: (data || []).length,
    // 明确标注：这些数值全部来自用户手动录入
    sourcePolicy: 'manual-only',
    data: data || []
  }, null, 2));
}));

// JSON 恢复：按 measured_at 判重，已存在则跳过，绝不覆盖既有记录
app.post('/api/body-measurements/import', wrap(async (req, res) => {
  if (!(await bodyReady())) return bodyNotReady(res);
  const caps = await detectCapabilities();
  const ctx = await ownerScope(req);

  const body = req.body || {};
  const list = Array.isArray(body.data) ? body.data
    : (Array.isArray(body.measurements) ? body.measurements : null);
  if (!list) return fail(res, 400, 'INVALID_BODY', '请求体需要包含 data 数组');
  if (list.length > 2000) return fail(res, 400, 'TOO_MANY', '一次最多导入 2000 条');

  let existQ = supabase.from('body_measurements').select('measured_at');
  existQ = scopeQuery(existQ, ctx, caps, 'body_measurements');
  const { data: exist, error: readErr } = await existQ;
  if (readErr) return fail(res, 500, 'DB_ERROR', readErr.message);

  const seen = new Set((exist || []).map((r) => new Date(r.measured_at).toISOString()));

  let inserted = 0;
  let skipped = 0;
  const skippedRows = [];
  const toInsert = [];

  list.forEach((item, idx) => {
    const { row, error } = buildBodyRow(item || {});
    if (error) { skipped += 1; skippedRows.push({ index: idx, reason: error }); return; }
    if (seen.has(row.measured_at)) { skipped += 1; skippedRows.push({ index: idx, reason: '该时间点已存在' }); return; }
    seen.add(row.measured_at);
    withOwner(row, ctx, caps, 'body_measurements');
    toInsert.push(row);
  });

  if (toInsert.length) {
    const { error: insErr } = await supabase.from('body_measurements').insert(toInsert);
    if (insErr) return fail(res, 500, 'DB_ERROR', insErr.message);
    inserted = toInsert.length;
  }

  res.json({ success: true, inserted, skipped, skippedRows: skippedRows.slice(0, 20) });
}));

// 单条详情
app.get('/api/body-measurements/:id', wrap(async (req, res) => {
  if (!(await bodyReady())) return bodyNotReady(res);
  const caps = await detectCapabilities();
  const ctx = await ownerScope(req);

  let q = supabase.from('body_measurements')
    .select('*').eq('id', req.params.id);
  q = scopeQuery(q, ctx, caps, 'body_measurements');
  const { data, error } = await q.limit(1);
  if (error) return fail(res, 500, 'DB_ERROR', error.message);
  if (!data || !data.length) return fail(res, 404, 'NOT_FOUND', '这条测量记录不存在');

  res.json({ success: true, data: data[0] });
}));

// 新增
app.post('/api/body-measurements', wrap(async (req, res) => {
  if (!(await bodyReady())) return bodyNotReady(res);
  const caps = await detectCapabilities();
  const ctx = await ownerScope(req);

  const { row, error } = buildBodyRow(req.body || {});
  if (error) return fail(res, 400, 'INVALID_FIELD', error);

  // 防重复提交：同一测点前后 60 秒内、且体重相同的记录视为重复（只和当前数据范围内的记录比较）
  const t = new Date(row.measured_at).getTime();
  let nearQ = supabase.from('body_measurements')
    .select('id, measured_at, weight_kg')
    .gte('measured_at', new Date(t - 60000).toISOString())
    .lte('measured_at', new Date(t + 60000).toISOString());
  nearQ = scopeQuery(nearQ, ctx, caps, 'body_measurements');
  const { data: near, error: dupErr } = await nearQ.limit(10);
  if (dupErr) return fail(res, 500, 'DB_ERROR', dupErr.message);

  const dup = (near || []).find((r) => {
    const same = Math.abs(new Date(r.measured_at).getTime() - t) <= 60000;
    const w1 = r.weight_kg === null ? null : Number(r.weight_kg);
    const w2 = row.weight_kg === null ? null : Number(row.weight_kg);
    return same && w1 === w2;
  });
  if (dup) {
    return fail(res, 409, 'DUPLICATE', '这个时间点已经有一条相同体重的记录了，可能是重复提交', { id: dup.id });
  }

  withOwner(row, ctx, caps, 'body_measurements');
  const { data, error: insErr } = await supabase.from('body_measurements')
    .insert([row]).select();
  if (insErr) return fail(res, 500, 'DB_ERROR', insErr.message);

  res.json({ success: true, data: (data || [])[0] });
}));

// 修改（只更新传了的字段）
app.patch('/api/body-measurements/:id', wrap(async (req, res) => {
  if (!(await bodyReady())) return bodyNotReady(res);
  const caps = await detectCapabilities();
  const ctx = await ownerScope(req);

  const id = req.params.id;
  const body = req.body || {};

  let readQ = supabase.from('body_measurements')
    .select('*').eq('id', id);
  readQ = scopeQuery(readQ, ctx, caps, 'body_measurements');
  const { data: old, error: readErr } = await readQ.limit(1);
  if (readErr) return fail(res, 500, 'DB_ERROR', readErr.message);
  if (!old || !old.length) return fail(res, 404, 'NOT_FOUND', '这条测量记录不存在');

  const { row, error } = buildBodyRow(body, { partial: true });
  if (error) return fail(res, 400, 'INVALID_FIELD', error);
  if (!Object.keys(row).length) return fail(res, 400, 'EMPTY_PATCH', '没有需要修改的字段');

  row.updated_at = new Date().toISOString();

  let updQ = supabase.from('body_measurements')
    .update(row).eq('id', id);
  updQ = scopeQuery(updQ, ctx, caps, 'body_measurements');
  const { data, error: updErr } = await updQ.select();
  if (updErr) return fail(res, 500, 'DB_ERROR', updErr.message);
  if (!data || !data.length) return fail(res, 404, 'NOT_FOUND', '这条测量记录不存在');

  res.json({ success: true, data: (data || [])[0] });
}));

// 删除
app.delete('/api/body-measurements/:id', wrap(async (req, res) => {
  if (!(await bodyReady())) return bodyNotReady(res);
  const caps = await detectCapabilities();
  const ctx = await ownerScope(req);

  let q = supabase.from('body_measurements')
    .delete().eq('id', req.params.id);
  q = scopeQuery(q, ctx, caps, 'body_measurements');
  const { data, error } = await q.select();
  if (error) return fail(res, 500, 'DB_ERROR', error.message);
  if (!data || !data.length) return fail(res, 404, 'NOT_FOUND', '这条测量记录不存在');

  res.json({ success: true, id: req.params.id });
}));

// ============================================================
// 统一错误处理
// ============================================================
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  // 请求体超限：图片上传与 JSON 导入都会走到这里，分开给提示
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    const isPhoto = String(req.path || '').indexOf('/api/photos') === 0;
    return fail(res, 413,
      isPhoto ? 'FILE_TOO_LARGE' : 'PAYLOAD_TOO_LARGE',
      isPhoto ? `单张图片不能超过 ${ALBUM_MAX_MB} MB` : '请求体过大，请减少数据量后重试');
  }
  console.error('[unhandled]', err && err.message);
  res.status(500).json({ success: false, code: 'INTERNAL', message: '服务器内部错误：' + (err && err.message) });
});

// ============================================================
// 启动
// ============================================================
if (require.main === module) {
  app.listen(PORT, '0.0.0.0', async () => {
    console.log(`✅ 智能任务管理系统 V3.0 已启动：http://localhost:${PORT}`);
    if (!CONFIGURED) {
      console.log('⚠️  未配置 Supabase，接口会返回 503（需要 SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY）');
    } else {
      if (DB_KEY_SOURCE === 'anon') {
        console.log('⚠️  当前仅配置了 SUPABASE_ANON_KEY：RLS 收紧后 anon 对业务表无权限，数据库操作会被拒绝');
        console.log('    请在环境变量中配置 SUPABASE_SERVICE_ROLE_KEY（仅服务端，勿提交到仓库）');
      } else {
        console.log('🔑 数据库凭据来源：service_role（仅服务端环境变量）');
      }
      const caps = await detectCapabilities(true);
      console.log('🔗 Supabase 已连接');
      console.log(caps.v3 ? '✅ 检测到 V3 迁移已完成' : '⚠️  尚未执行 V3 迁移（supabase/migration-v3.sql），新功能将自动降级');
      if (caps.ownerReady) {
        console.log('🛡️  数据按用户隔离已启用（按登录身份过滤 owner_id）');
      } else {
        console.log('⚠️  尚未执行数据归属迁移（supabase/migration-v9-data-ownership.sql），业务数据仍为共享');
      }
    }
    console.log(AI_READY ? `🤖 AI 已配置：${AI_MODEL}` : 'ℹ️  未配置 AI_API_KEY，AI 助手不可用（其它功能正常）');
  });
}

module.exports = app;
