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
// 缩略图：网格里只需要 480px，原图动辄 2000px（单张 150KB~2MB）。
// 本项目未开通 Supabase 图片变换（render/image 返回 FeatureNotEnabled），
// 所以改为服务端用 sharp 生成 WebP，缓存进同一个私有桶的 thumb/ 前缀。
const ALBUM_THUMB_PX = 480;
const ALBUM_THUMB_QUALITY = 72;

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
// 能力探测：数据库是否已执行 V3 迁移
//   - 列：status / repeat_type / repeat_until / series_id / category / completed_at
//   - 表：subtasks / pomodoro_sessions / task_events / categories
// 结果缓存 30 秒，避免每个请求都探测
// ============================================================
const CAP_COLUMNS = ['status', 'repeat_type', 'repeat_until', 'series_id', 'category', 'completed_at', 'due_date'];
const CAP_TABLES = ['subtasks', 'pomodoro_sessions', 'task_events', 'categories', 'albums', 'photos'];

let capCache = { at: 0, data: null };

async function detectCapabilities(force = false) {
  if (!force && capCache.data && Date.now() - capCache.at < 30000) return capCache.data;

  const columns = {};
  const tables = {};

  await Promise.all(CAP_COLUMNS.map(async (col) => {
    const { error } = await supabase.from('tasks').select(col).limit(1);
    columns[col] = !error;
  }));

  await Promise.all(CAP_TABLES.map(async (tbl) => {
    const { error } = await supabase.from(tbl).select('*').limit(1);
    tables[tbl] = !error;
  }));

  const data = { columns, tables, v3: columns.status && tables.subtasks && tables.task_events };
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
    progress: total ? Math.round((done / total) * 100) : (completed ? 100 : 0)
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

async function logEvent(taskId, type) {
  const caps = await detectCapabilities();
  if (!caps.tables.task_events) return;
  await supabase.from('task_events').insert([{ task_id: taskId, type }]);
}

// ============================================================
// 任务列表
//   GET /api/tasks?status=&category=&priority=&q=&from=&to=&limit=
//   不带参数时行为与 V1 完全一致（按创建时间倒序返回全部）
// ============================================================
app.get('/api/tasks', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  await detectDoneColumn();

  const { status, category, priority, q } = req.query;
  const from = isDate(req.query.from) ? req.query.from : null;
  const to = isDate(req.query.to) ? req.query.to : null;
  const limit = Math.min(Number(req.query.limit) || 1000, 2000);

  let query = supabase.from('tasks').select('*').order('created_at', { ascending: false }).limit(limit);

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

  // 去掉数据库不支持的字段，避免整条插入失败
  Object.keys(row).forEach((k) => { if (row[k] === undefined) delete row[k]; });

  const { data, error } = await supabase.from('tasks').insert([row]).select();
  if (error) return fail(res, 500, 'DB_ERROR', error.message);

  const created = data[0];
  await logEvent(created.id, 'created');
  res.json({ success: true, data: normalizeTask(created) });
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
  const id = req.params.id;
  const body = req.body || {};

  // 先读旧值，用于判断完成状态是否发生了变化、以及重复任务的下次日期
  const { data: oldRows, error: readErr } = await supabase
    .from('tasks').select('*').eq('id', id).limit(1);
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

  const { data, error } = await supabase.from('tasks').update(patch).eq('id', id).select();
  if (error) return fail(res, 500, 'DB_ERROR', error.message);

  const updated = data[0];

  // 记录状态变化事件（热力图数据源）
  if (isNowDone && !wasDone) {
    await logEvent(updated.id, 'completed');
    await maybeSpawnRepeat(updated, caps, doneCol);
  } else if (!isNowDone && wasDone) {
    await logEvent(updated.id, 'reopened');
  }

  const subMap = await subtaskProgressMap([updated.id], caps);
  res.json({ success: true, data: normalizeTask(updated, subMap) });
}));

// 重复任务：完成后自动生成下一次
async function maybeSpawnRepeat(task, caps, doneCol) {
  if (!caps.columns.repeat_type) return;
  const type = task.repeat_type || 'none';
  if (type === 'none') return;

  const next = nextDueDate(task.due_date, type);
  if (!next) return;

  // 超过重复终止日期就不再生成
  if (task.repeat_until && next > task.repeat_until) return;

  // 同一系列同一天只生成一次，防止重复点击造成堆积
  if (caps.columns.series_id && task.series_id) {
    const { data: exist } = await supabase
      .from('tasks')
      .select('id')
      .eq('series_id', task.series_id)
      .eq('due_date', next)
      .limit(1);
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

  const { data, error } = await supabase.from('tasks').insert([row]).select();
  if (!error && data && data[0]) await logEvent(data[0].id, 'created');
}

// ============================================================
// 删除任务
// ============================================================
app.delete('/api/tasks/:id', wrap(async (req, res) => {
  const { error } = await supabase.from('tasks').delete().eq('id', req.params.id);
  if (error) return fail(res, 500, 'DB_ERROR', error.message);
  res.json({ success: true });
}));

// ============================================================
// 子任务
// ============================================================
app.get('/api/tasks/:id/subtasks', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.subtasks) return fail(res, 503, 'NO_SUBTASKS_TABLE', '数据库尚未执行 V3 迁移（缺少 subtasks 表）');

  const { data, error } = await supabase
    .from('subtasks')
    .select('*')
    .eq('task_id', req.params.id)
    .order('sort_order', { ascending: true })
    .order('id', { ascending: true });

  if (error) return fail(res, 500, 'DB_ERROR', error.message);
  res.json({ success: true, data: data || [] });
}));

app.post('/api/tasks/:id/subtasks', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.subtasks) return fail(res, 503, 'NO_SUBTASKS_TABLE', '数据库尚未执行 V3 迁移（缺少 subtasks 表）');

  const title = cleanText((req.body || {}).title, 120);
  if (!title) return fail(res, 400, 'INVALID_TITLE', '子任务内容不能为空');

  const { data: exist } = await supabase
    .from('subtasks').select('sort_order').eq('task_id', req.params.id)
    .order('sort_order', { ascending: false }).limit(1);
  const nextOrder = exist && exist.length ? Number(exist[0].sort_order) + 1 : 0;

  const { data, error } = await supabase
    .from('subtasks')
    .insert([{ task_id: req.params.id, title, sort_order: nextOrder }])
    .select();

  if (error) return fail(res, 500, 'DB_ERROR', error.message);
  res.json({ success: true, data: data[0] });
}));

app.patch('/api/subtasks/:id', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.subtasks) return fail(res, 503, 'NO_SUBTASKS_TABLE', '数据库尚未执行 V3 迁移（缺少 subtasks 表）');

  const body = req.body || {};
  const patch = {};
  if (body.title !== undefined) {
    const t = cleanText(body.title, 120);
    if (!t) return fail(res, 400, 'INVALID_TITLE', '子任务内容不能为空');
    patch.title = t;
  }
  if (body.done !== undefined) patch.done = !!body.done;
  if (!Object.keys(patch).length) return fail(res, 400, 'EMPTY_PATCH', '没有需要修改的字段');

  const { data, error } = await supabase.from('subtasks').update(patch).eq('id', req.params.id).select();
  if (error) return fail(res, 500, 'DB_ERROR', error.message);
  if (!data || !data.length) return fail(res, 404, 'NOT_FOUND', '子任务不存在');
  res.json({ success: true, data: data[0] });
}));

app.delete('/api/subtasks/:id', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.subtasks) return fail(res, 503, 'NO_SUBTASKS_TABLE', '数据库尚未执行 V3 迁移（缺少 subtasks 表）');

  const { error } = await supabase.from('subtasks').delete().eq('id', req.params.id);
  if (error) return fail(res, 500, 'DB_ERROR', error.message);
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
  if (!caps.tables.categories) {
    return res.json({ success: true, data: DEFAULT_CATEGORIES, fallback: true });
  }
  const { data, error } = await supabase
    .from('categories').select('*').order('sort_order', { ascending: true }).order('id', { ascending: true });
  if (error) return fail(res, 500, 'DB_ERROR', error.message);
  res.json({ success: true, data: data && data.length ? data : DEFAULT_CATEGORIES, fallback: !data || !data.length });
}));

app.post('/api/categories', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.categories) return fail(res, 503, 'NO_CATEGORIES_TABLE', '数据库尚未执行 V3 迁移（缺少 categories 表）');

  const name = cleanText((req.body || {}).name, 12);
  if (!name) return fail(res, 400, 'INVALID_NAME', '分类名称不能为空（最多 12 字）');
  const color = /^#[0-9a-fA-F]{6}$/.test((req.body || {}).color) ? req.body.color : '#6366f1';

  const { data: exist } = await supabase.from('categories').select('sort_order')
    .order('sort_order', { ascending: false }).limit(1);
  const nextOrder = exist && exist.length ? Number(exist[0].sort_order) + 1 : 1;

  const { data, error } = await supabase.from('categories').insert([{ name, color, sort_order: nextOrder }]).select();
  if (error) {
    if (String(error.message).includes('duplicate')) return fail(res, 409, 'DUPLICATE', '该分类已存在');
    return fail(res, 500, 'DB_ERROR', error.message);
  }
  res.json({ success: true, data: data[0] });
}));

app.patch('/api/categories/:id', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.categories) return fail(res, 503, 'NO_CATEGORIES_TABLE', '数据库尚未执行 V3 迁移');

  const body = req.body || {};
  const patch = {};
  if (body.name !== undefined) {
    const n = cleanText(body.name, 12);
    if (!n) return fail(res, 400, 'INVALID_NAME', '分类名称不能为空');
    patch.name = n;
  }
  if (body.color !== undefined && /^#[0-9a-fA-F]{6}$/.test(body.color)) patch.color = body.color;
  if (!Object.keys(patch).length) return fail(res, 400, 'EMPTY_PATCH', '没有需要修改的字段');

  // 改名时同步任务上的分类名称，避免任务变成"未分类"
  const { data: before } = await supabase.from('categories').select('name').eq('id', req.params.id).limit(1);

  const { data, error } = await supabase.from('categories').update(patch).eq('id', req.params.id).select();
  if (error) return fail(res, 500, 'DB_ERROR', error.message);
  if (!data || !data.length) return fail(res, 404, 'NOT_FOUND', '分类不存在');

  if (patch.name && before && before.length && before[0].name !== patch.name) {
    await supabase.from('tasks').update({ category: patch.name }).eq('category', before[0].name);
  }
  res.json({ success: true, data: data[0] });
}));

// 删除分类：只删分类本身，任务保留（变成未分类的文本值），绝不删任务
app.delete('/api/categories/:id', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.categories) return fail(res, 503, 'NO_CATEGORIES_TABLE', '数据库尚未执行 V3 迁移');

  const { data: before } = await supabase.from('categories').select('name').eq('id', req.params.id).limit(1);
  const { error } = await supabase.from('categories').delete().eq('id', req.params.id);
  if (error) return fail(res, 500, 'DB_ERROR', error.message);

  let cleared = 0;
  if (before && before.length && caps.columns.category) {
    const { data: affected } = await supabase
      .from('tasks').update({ category: null }).eq('category', before[0].name).select('id');
    cleared = affected ? affected.length : 0;
  }
  res.json({ success: true, clearedTasks: cleared });
}));

// ============================================================
// 我的相册
//   元数据在 PostgreSQL（albums / photos），图片文件在私有 Storage bucket
//
//   GET    /api/albums                    相册列表（张数 + 封面/背景 signed URL）
//   POST   /api/albums                    新建相册
//   PATCH  /api/albums/:id                重命名相册（级联照片 album_name，失败回滚）
//   DELETE /api/albums/:id                删除相册（照片转「未分类」，清理封面/背景对象）
//   POST   /api/albums/:id/cover          上传/更换封面（同一私有桶，cover/ 前缀）
//   DELETE /api/albums/:id/cover          移除封面（回落默认封面）
//   POST   /api/albums/:id/background     上传/更换相册背景（bg/ 前缀）
//   DELETE /api/albums/:id/background     移除背景（回落默认背景）
//   GET    /api/photos?album=&sort        照片列表（附短时 signed URL）
//   POST   /api/photos                    上传照片（原始二进制体，不用 multipart）
//   PATCH  /api/photos/:id                改名 / 备注 / 移动到其它相册
//   DELETE /api/photos/:id                删除照片（先删存储对象，再删元数据）
//   POST   /api/photos/sign               批量换新的 signed URL（过期后刷新）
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

// 封面/背景与照片同桶，用前缀区分，避免新建 bucket 或新增 storage 策略
function albumAssetFolder(kind, albumName) {
  const h = crypto.createHash('sha1').update(String(albumName || ALBUM_NONE)).digest('hex').slice(0, 10);
  return (kind === 'background' ? 'bg/' : 'cover/') + h;
}

// 新列未迁移时 PostgREST 会报 42703 / PGRST204，据此给出明确的迁移提示
function isMissingColumn(err) {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || err);
  return code === '42703' || code === 'PGRST204' || /column .* does not exist/i.test(msg) || /schema cache/i.test(msg);
}

// 图片上传的公共校验：声明类型 → 文件头 → 类型一致 → 大小。
// 照片、封面、背景共用同一套，杜绝「只靠前端声明」的绕过。
function checkImageBody(req) {
  const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const extByCt = PHOTO_CT_TO_EXT[ct];
  if (!extByCt) return { err: { status: 415, code: 'UNSUPPORTED_TYPE', message: '仅支持 JPG / JPEG / PNG / WebP 图片' } };

  const buf = Buffer.isBuffer(req.body) ? req.body : null;
  if (!buf || !buf.length) return { err: { status: 400, code: 'EMPTY_FILE', message: '没有收到图片数据' } };
  if (buf.length > ALBUM_MAX_BYTES) {
    return { err: { status: 413, code: 'FILE_TOO_LARGE', message: `单张图片不能超过 ${ALBUM_MAX_MB} MB` } };
  }

  const sniffed = sniffImageExt(buf);
  if (!sniffed) return { err: { status: 415, code: 'INVALID_IMAGE', message: '文件内容不是有效的 JPG / PNG / WebP 图片' } };
  if (sniffed !== extByCt) return { err: { status: 415, code: 'TYPE_MISMATCH', message: '声明的图片类型与实际内容不一致' } };

  return { buf, ext: sniffed };
}

// 相册行更新：updated_at 是 v6 新增列，未迁移时自动去掉该字段再试一次，
// 保证「没跑 v6」时只有封面/背景不可用，重命名等既有能力不受影响。
async function updateAlbumRow(id, patch) {
  let r = await supabase.from('albums').update(patch).eq('id', id).select();
  if (r && r.error && isMissingColumn(r.error) && Object.prototype.hasOwnProperty.call(patch, 'updated_at')) {
    const p2 = Object.assign({}, patch);
    delete p2.updated_at;
    r = await supabase.from('albums').update(p2).eq('id', id).select();
  }
  return r;
}

// 统一的相册出参（signed URL，不下发存储路径）
async function albumPayload(id) {
  const { data, error } = await supabase.from('albums').select('*').eq('id', id).limit(1);
  if (error || !data || !data.length) return null;
  const a = data[0];
  const urlMap = await signPhotoPaths([a.cover_path, a.background_path].filter(Boolean));
  const { data: ph } = await supabase.from('photos').select('id').eq('album_name', a.album_name);
  return {
    id: a.id,
    name: a.album_name,
    count: (ph || []).length,
    createdAt: a.created_at,
    updatedAt: a.updated_at || a.created_at,
    coverUrl: a.cover_path ? urlMap.get(a.cover_path) || null : null,
    backgroundUrl: a.background_path ? urlMap.get(a.background_path) || null : null,
    virtual: false
  };
}

// 删除存储对象（尽力而为，失败只记日志，不影响主流程）
async function removeObjects(paths) {
  const list = (paths || []).filter(Boolean);
  if (!list.length) return { deleted: true, error: null };
  try {
    const r = await supabase.storage.from(ALBUM_BUCKET).remove(list);
    if (r && r.error) { logAlbumErr('storage.remove', r.error); return { deleted: false, error: '存储对象清理失败（详情见服务端日志）' }; }
    return { deleted: true, error: null };
  } catch (e) {
    logAlbumErr('storage.remove', e);
    return { deleted: false, error: '存储对象清理失败（详情见服务端日志）' };
  }
}

function storageIsMissingBucket(err) {
  return /bucket/i.test(String(err && (err.message || err)) || '');
}

// ------------------------------------------------------------
// 缩略图（性能）：原图直出会让相册首屏拉 3MB+，手机端尤其慢。
//   · sharp 延迟加载：只有真正要生成缩略图时才 require，冷启动不受影响
//   · 缩略图存 thumb/<原路径>.webp，生成一次后永久复用
//   · 任何一步失败都只是「退回原图」，不影响功能可用性
// ------------------------------------------------------------
let sharpLib = null;
function getSharp() {
  if (!sharpLib) sharpLib = require('sharp');
  return sharpLib;
}

function thumbPathOf(p) {
  const clean = String(p || '').replace(/^\/+/, '');
  if (!clean) return '';
  const slash = clean.lastIndexOf('/');
  const dot = clean.lastIndexOf('.');
  const base = dot > slash ? clean.slice(0, dot) : clean;
  return 'thumb/' + base + '.webp';
}

async function downloadObject(p) {
  try {
    const { data, error } = await supabase.storage.from(ALBUM_BUCKET).download(p);
    if (error || !data) return null;
    return Buffer.from(await data.arrayBuffer());
  } catch (_) {
    return null;
  }
}

async function makeThumbBuffer(srcBuf) {
  return getSharp()(srcBuf)
    .rotate() // 尊重 EXIF 方向，否则手机竖拍会躺倒
    .resize(ALBUM_THUMB_PX, ALBUM_THUMB_PX, { fit: 'cover', position: 'attention' })
    .webp({ quality: ALBUM_THUMB_QUALITY })
    .toBuffer();
}

async function storeThumbBuffer(thumbPath, buf) {
  try {
    const { error } = await supabase.storage.from(ALBUM_BUCKET).upload(thumbPath, buf, {
      contentType: 'image/webp',
      upsert: true,
      cacheControl: '604800'
    });
    return !error;
  } catch (_) {
    return false;
  }
}

/* 上传时就顺手生成缩略图，让新照片第一眼就是快的 */
async function warmThumb(photoPath, srcBuf) {
  const tPath = thumbPathOf(photoPath);
  if (!tPath) return false;
  try {
    const buf = await makeThumbBuffer(srcBuf);
    return await storeThumbBuffer(tPath, buf);
  } catch (err) {
    logAlbumErr('photos.thumb.warm', err);
    return false;
  }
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

async function ensureAlbumRow(name) {
  const caps = await detectCapabilities();
  if (!caps.tables.albums) return null;
  const { data } = await supabase.from('albums').select('id,album_name').eq('album_name', name).limit(1);
  if (data && data.length) return data[0];
  const { data: ins, error } = await supabase.from('albums').insert([{ album_name: name }]).select();
  if (error) {
    const again = await supabase.from('albums').select('id,album_name').eq('album_name', name).limit(1);
    if (again.data && again.data.length) return again.data[0];
    return null;
  }
  return ins && ins.length ? ins[0] : null;
}

app.get('/api/albums', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.photos) {
    return fail(res, 503, 'NO_ALBUM_MIGRATION', '数据库尚未执行相册迁移：请在 Supabase 执行 supabase/migration-v4-album.sql');
  }

  // 只取 album_name 一列统计张数，避免把整表（含描述）拉回来
  const { data: rows, error } = await supabase.from('photos').select('album_name');
  if (error) { logAlbumErr('albums.count', error); return failDb(res, '相册列表读取失败，请稍后重试'); }

  const counts = new Map();
  (rows || []).forEach((r) => {
    const k = r.album_name || ALBUM_NONE;
    counts.set(k, (counts.get(k) || 0) + 1);
  });

  let albums = [];
  let coversReady = false;
  if (caps.tables.albums) {
    // 显式探测 v6 列：相册表为空时不能靠“行里有没有字段”判断，否则会误报未迁移
    const probe = await supabase.from('albums').select('cover_path,background_path').limit(1);
    coversReady = !probe.error;

    const { data, error: e2 } = await supabase.from('albums').select('*').order('created_at', { ascending: true });
    if (e2) { logAlbumErr('albums.list', e2); return failDb(res, '相册列表读取失败，请稍后重试'); }
    albums = (data || []).map((a) => {
      return {
        id: a.id,
        name: a.album_name,
        count: counts.get(a.album_name) || 0,
        createdAt: a.created_at,
        updatedAt: a.updated_at || a.created_at,
        // 路径只用于服务端签名，出参前会剔除
        coverPath: a.cover_path || null,
        backgroundPath: a.background_path || null,
        virtual: false
      };
    });
    // 历史照片里的相册名可能没登记进 albums 表，补成虚拟项，避免照片「消失」
    counts.forEach((n, k) => {
      if (!albums.some((a) => a.name === k)) {
        albums.push({ id: null, name: k, count: n, createdAt: null, updatedAt: null, coverPath: null, backgroundPath: null, virtual: true });
      }
    });
  } else {
    albums = Array.from(counts.entries()).map(([name, count]) => (
      { id: null, name, count, createdAt: null, updatedAt: null, coverPath: null, backgroundPath: null, virtual: true }
    ));
  }

  // 封面/背景一次批量签名，避免每个相册一次请求
  const assetPaths = albums.reduce((acc, a) => {
    if (a.coverPath) acc.push(a.coverPath);
    if (a.backgroundPath) acc.push(a.backgroundPath);
    return acc;
  }, []);
  const assetMap = await signPhotoPaths(assetPaths);

  res.json({
    success: true,
    data: albums.map((a) => ({
      id: a.id,
      name: a.name,
      count: a.count,
      createdAt: a.createdAt,
      updatedAt: a.updatedAt,
      virtual: a.virtual,
      coverUrl: a.coverPath ? assetMap.get(a.coverPath) || null : null,
      backgroundUrl: a.backgroundPath ? assetMap.get(a.backgroundPath) || null : null
    })),
    total: (rows || []).length,
    albumCount: albums.length,
    coversReady,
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
  const name = cleanText((req.body || {}).album_name, 24);
  if (!name) return fail(res, 400, 'INVALID_ALBUM', '相册名称不能为空（最多 24 字）');
  if (/[\\/:*?"<>|]/.test(name)) return fail(res, 400, 'INVALID_ALBUM', '相册名称不能包含 \\ / : * ? " < > |');

  const { data, error } = await supabase.from('albums').insert([{ album_name: name }]).select();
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

// 重命名相册：照片按 album_name 过滤，因此必须同步照片的 album_name，
// 两步之间任何一步失败都要回滚，不允许留下「册改了、照片还在旧名」的半成品。
app.patch('/api/albums/:id', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.albums) return fail(res, 503, 'NO_ALBUM_MIGRATION', '数据库缺少 albums 表：请执行 supabase/migration-v4-album.sql');
  if (!isUuid(req.params.id)) return fail(res, 404, 'NOT_FOUND', '相册不存在');
  const id = req.params.id;

  const { data: before, error: readErr } = await supabase.from('albums').select('*').eq('id', id).limit(1);
  if (readErr) { logAlbumErr('albums.rename.read', readErr); return failDb(res, '重命名失败，请稍后重试'); }
  if (!before || !before.length) return fail(res, 404, 'NOT_FOUND', '相册不存在');
  const oldName = before[0].album_name;

  const body = req.body || {};
  const raw = body.album_name !== undefined ? body.album_name : body.name;
  const newName = cleanText(raw, 24);
  if (!newName) return fail(res, 400, 'INVALID_ALBUM', '相册名称不能为空（最多 24 字）');
  if (/[\\/:*?"<>|]/.test(newName)) return fail(res, 400, 'INVALID_ALBUM', '相册名称不能包含 \\ / : * ? " < > |');

  if (newName === oldName) {
    const same = await albumPayload(id);
    return res.json({ success: true, data: same, unchanged: true });
  }

  // 先查重名，避免照片已改完才发现相册名冲突
  const { data: dup, error: dupErr } = await supabase.from('albums').select('id').eq('album_name', newName).limit(1);
  if (dupErr) { logAlbumErr('albums.rename.dup', dupErr); return failDb(res, '重命名失败，请稍后重试'); }
  if (dup && dup.length && String(dup[0].id) !== String(id)) {
    return fail(res, 409, 'DUPLICATE_ALBUM', '同名相册已存在');
  }

  // 第一步：把该册照片的 album_name 改成新名（单条 UPDATE 原子执行）
  let movedIds = [];
  if (caps.tables.photos) {
    const { data: hit, error: upErr } = await supabase.from('photos')
      .update({ album_name: newName }).eq('album_name', oldName).select('id');
    if (upErr) {
      logAlbumErr('albums.rename.photos', upErr);
      return failDb(res, '相册内照片同步改名失败，相册未改动');
    }
    movedIds = (hit || []).map((r) => r.id);
  }

  // 第二步：改相册行
  const { error: e2 } = await updateAlbumRow(id, { album_name: newName, updated_at: new Date().toISOString() });
  if (e2) {
    // 回滚第一步，失败要在响应里如实说明，不能装作成功
    let rollbackOk = true;
    if (movedIds.length) {
      const { error: rbErr } = await supabase.from('photos').update({ album_name: oldName }).in('id', movedIds);
      if (rbErr) { logAlbumErr('albums.rename.rollback', rbErr); rollbackOk = false; }
    }
    if (/duplicate|unique/i.test(String(e2.message))) {
      return fail(res, 409, 'DUPLICATE_ALBUM', rollbackOk ? '同名相册已存在，已回滚' : '同名相册已存在，且照片回滚未完成，请检查数据');
    }
    logAlbumErr('albums.rename', e2);
    return failDb(res, rollbackOk ? '重命名失败，已回滚，未产生改动' : '相册改名失败，且照片回滚未完成，请检查相册数据');
  }

  const data = await albumPayload(id);
  res.json({ success: true, data, movedPhotos: movedIds.length, oldName });
}));

// 封面 / 背景：与照片同一套校验、同一个私有桶，只是对象前缀不同。
// 顺序固定为「先传新 → 更新库 → 再删旧」，任何一步失败都不会让相册失去图片。
function albumAssetHandlers(kind) {
  const isCover = kind === 'cover';
  const PATH_COL = isCover ? 'cover_path' : 'background_path';
  const TYPE_COL = isCover ? 'cover_type' : 'background_type';
  const LABEL = isCover ? '封面' : '背景';
  const MIGRATION_MSG = '数据库缺少相册封面/背景字段：请执行 supabase/migration-v6-album-covers.sql';

  const readAlbum = async (id) => {
    const { data, error } = await supabase.from('albums').select('*').eq('id', id).limit(1);
    return { row: data && data.length ? data[0] : null, error };
  };

  return {
    upload: wrap(async (req, res) => {
      const caps = await detectCapabilities();
      if (!caps.tables.albums) return fail(res, 503, 'NO_ALBUM_MIGRATION', '数据库缺少 albums 表：请执行 supabase/migration-v4-album.sql');
      if (!isUuid(req.params.id)) return fail(res, 404, 'NOT_FOUND', '相册不存在');

      const { row, error } = await readAlbum(req.params.id);
      if (error) { logAlbumErr(`albums.${kind}.read`, error); return failDb(res, `${LABEL}上传失败，请稍后重试`); }
      if (!row) return fail(res, 404, 'NOT_FOUND', '相册不存在');

      const check = checkImageBody(req);
      if (check.err) return fail(res, check.err.status, check.err.code, check.err.message);

      const objectPath = `${albumAssetFolder(kind, row.album_name)}/${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${check.ext}`;
      const { error: upErr } = await supabase.storage.from(ALBUM_BUCKET).upload(objectPath, check.buf, {
        contentType: PHOTO_EXT_TO_CT[check.ext],
        upsert: false,
        cacheControl: '3600'
      });
      if (upErr) {
        if (storageIsMissingBucket(upErr)) {
          return fail(res, 503, 'ALBUM_BUCKET_MISSING', `Storage 中还没有私有 bucket「${ALBUM_BUCKET}」，请先执行 supabase/migration-v4-album.sql`);
        }
        logAlbumErr(`albums.${kind}.storage`, upErr);
        return failStorage(res, `${LABEL}上传失败，请稍后重试`);
      }

      const patch = { updated_at: new Date().toISOString() };
      patch[PATH_COL] = objectPath;
      patch[TYPE_COL] = PHOTO_EXT_TO_CT[check.ext];
      const { error: dbErr } = await updateAlbumRow(req.params.id, patch);
      if (dbErr) {
        // 库没写进去 → 把刚传的对象删掉，不留孤儿
        await removeObjects([objectPath]);
        if (isMissingColumn(dbErr)) return fail(res, 503, 'ALBUM_COVER_MIGRATION', MIGRATION_MSG);
        logAlbumErr(`albums.${kind}.update`, dbErr);
        return failDb(res, `${LABEL}保存失败，请稍后重试`);
      }

      const oldPath = row[PATH_COL];
      let oldRemoved = null;
      if (oldPath && oldPath !== objectPath) {
        const r = await removeObjects([oldPath]);
        oldRemoved = r.deleted;
      }

      const urlMap = await signPhotoPaths([objectPath]);
      res.json({
        success: true,
        url: urlMap.get(objectPath) || null,
        expiresIn: ALBUM_SIGN_TTL,
        replaced: !!oldPath,
        oldRemoved
      });
    }),

    remove: wrap(async (req, res) => {
      const caps = await detectCapabilities();
      if (!caps.tables.albums) return fail(res, 503, 'NO_ALBUM_MIGRATION', '数据库缺少 albums 表：请执行 supabase/migration-v4-album.sql');
      if (!isUuid(req.params.id)) return fail(res, 404, 'NOT_FOUND', '相册不存在');

      const { row, error } = await readAlbum(req.params.id);
      if (error) { logAlbumErr(`albums.${kind}.remove.read`, error); return failDb(res, `${LABEL}移除失败，请稍后重试`); }
      if (!row) return fail(res, 404, 'NOT_FOUND', '相册不存在');

      const patch = { updated_at: new Date().toISOString() };
      patch[PATH_COL] = null;
      patch[TYPE_COL] = null;
      const { error: dbErr } = await updateAlbumRow(req.params.id, patch);
      if (dbErr) {
        if (isMissingColumn(dbErr)) return fail(res, 503, 'ALBUM_COVER_MIGRATION', MIGRATION_MSG);
        logAlbumErr(`albums.${kind}.clear`, dbErr);
        return failDb(res, `${LABEL}移除失败，请稍后重试`);
      }

      const oldPath = row[PATH_COL];
      const r = await removeObjects([oldPath]);
      res.json({ success: true, removed: !!oldPath, storageDeleted: r.deleted, storageError: r.error });
    })
  };
}

const albumCover = albumAssetHandlers('cover');
const albumBackground = albumAssetHandlers('background');

app.post('/api/albums/:id/cover', express.raw({ type: () => true, limit: ALBUM_MAX_BYTES + 64 * 1024 }), albumCover.upload);
app.delete('/api/albums/:id/cover', albumCover.remove);
app.post('/api/albums/:id/background', express.raw({ type: () => true, limit: ALBUM_MAX_BYTES + 64 * 1024 }), albumBackground.upload);
app.delete('/api/albums/:id/background', albumBackground.remove);

// 删除相册：里面的照片转为「未分类」，文件与照片元数据都不删
app.delete('/api/albums/:id', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.albums) return fail(res, 503, 'NO_ALBUM_MIGRATION', '数据库缺少 albums 表');
  if (!isUuid(req.params.id)) return fail(res, 404, 'NOT_FOUND', '相册不存在');

  const { data: before, error: readErr } = await supabase.from('albums').select('*').eq('id', req.params.id).limit(1);
  if (readErr) { logAlbumErr('albums.delete.read', readErr); return failDb(res, '删除相册失败，请稍后重试'); }
  if (!before || !before.length) return fail(res, 404, 'NOT_FOUND', '相册不存在');
  const row = before[0];
  const name = row.album_name;

  // 先把照片迁到「未分类」，迁移失败就中止：绝不能在照片没迁走时把相册行删掉，
  // 否则会留下 album_id 已空、album_name 仍指向旧册的「幽灵分类」。
  let moved = 0;
  if (caps.tables.photos) {
    const { data: affected, error: moveErr } = await supabase.from('photos')
      .update({ album_name: ALBUM_NONE, album_id: null })
      .eq('album_name', name).select('id');
    if (moveErr) { logAlbumErr('albums.delete.move', moveErr); return failDb(res, '相册内照片迁移失败，已取消删除'); }
    moved = affected ? affected.length : 0;
  }

  const { error } = await supabase.from('albums').delete().eq('id', req.params.id);
  if (error) { logAlbumErr('albums.delete', error); return failDb(res, '删除相册失败，请稍后重试'); }

  // 册已删除，再把该册的封面/背景对象清掉（照片对象保留，因为照片本身还在）
  const assets = [row.cover_path, row.background_path].filter(Boolean);
  const assetRes = await removeObjects(assets);

  res.json({
    success: true,
    movedPhotos: moved,
    targetAlbum: ALBUM_NONE,
    assetsRemoved: assets.length,
    assetsDeleted: assetRes.deleted
  });
}));

app.get('/api/photos', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.photos) {
    return fail(res, 503, 'NO_ALBUM_MIGRATION', '数据库尚未执行相册迁移：请在 Supabase 执行 supabase/migration-v4-album.sql');
  }
  const album = typeof req.query.album === 'string' ? cleanText(req.query.album, 24) : '';
  const asc = String(req.query.sort || 'desc') === 'asc';
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 300));

  let q = supabase.from('photos').select('*').order('created_at', { ascending: asc }).limit(limit);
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

  const check = checkImageBody(req);
  if (check.err) return fail(res, check.err.status, check.err.code, check.err.message);
  const buf = check.buf;
  const sniffed = check.ext;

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

  const albumRow = await ensureAlbumRow(albumName);
  const row = {
    album_id: albumRow ? albumRow.id : null,
    album_name: albumName,
    photo_name: photoName,
    photo_path: objectPath,
    photo_size: buf.length,
    photo_type: PHOTO_EXT_TO_CT[sniffed],
    description: desc || null
  };

  const { data, error } = await supabase.from('photos').insert([row]).select();
  if (error) {
    // 元数据写失败 → 回滚刚上传的文件，避免孤儿对象
    try { await supabase.storage.from(ALBUM_BUCKET).remove([objectPath]); } catch (_) {}
    if (/duplicate|unique/i.test(String(error.message))) return fail(res, 409, 'DUPLICATE_PATH', '该图片已存在，请重试');
    logAlbumErr('photos.insert', error);
    return failDb(res, '照片信息保存失败，请重试');
  }

  // 顺手生成缩略图：新照片第一屏就是快的；失败不影响上传结果
  await warmThumb(objectPath, buf);

  const urlMap = await signPhotoPaths([objectPath]);
  res.status(201).json({ success: true, data: shapePhoto(data[0], urlMap), expiresIn: ALBUM_SIGN_TTL });
}));

// 缩略图：命中缓存直出，未命中则生成并写回 thumb/ 缓存（只读接口，不改业务数据）
app.get('/api/photos/:id/thumb', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.photos) {
    return fail(res, 503, 'NO_ALBUM_MIGRATION', '数据库尚未执行相册迁移');
  }
  if (!isUuid(req.params.id)) return fail(res, 404, 'NOT_FOUND', '照片不存在');

  const { data, error } = await supabase.from('photos').select('photo_path').eq('id', req.params.id).limit(1);
  if (error) { logAlbumErr('photos.thumb.meta', error); return failDb(res, '缩略图读取失败，请重试'); }
  const photoPath = data && data[0] && data[0].photo_path;
  if (!photoPath) return fail(res, 404, 'NOT_FOUND', '照片不存在');

  const tPath = thumbPathOf(photoPath);
  let buf = await downloadObject(tPath);
  let hit = !!buf;

  if (!buf) {
    const src = await downloadObject(photoPath);
    if (!src) return fail(res, 404, 'NOT_FOUND', '照片文件已不存在');
    try {
      buf = await makeThumbBuffer(src);
    } catch (err) {
      logAlbumErr('photos.thumb.make', err);
      return fail(res, 500, 'THUMB_FAILED', '缩略图生成失败');
    }
    // 缓存写失败不影响本次返回，下次自动重试
    storeThumbBuffer(tPath, buf).catch(() => {});
  }

  res.set('Content-Type', 'image/webp');
  res.set('Cache-Control', 'private, max-age=86400');
  res.set('X-Thumb', hit ? 'hit' : 'miss');
  res.send(buf);
}));

app.post('/api/photos/sign', wrap(async (req, res) => {
  const ids = Array.isArray((req.body || {}).ids) ? req.body.ids.slice(0, 100) : [];
  if (!ids.length) return fail(res, 400, 'EMPTY_IDS', '没有需要刷新地址的照片');

  const { data, error } = await supabase.from('photos').select('id,photo_path').in('id', ids);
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

  const body = req.body || {};
  const patch = {};
  if (body.photo_name !== undefined) {
    const n = safePhotoName(body.photo_name, '');
    if (!n) return fail(res, 400, 'INVALID_NAME', '图片名称不能为空（最多 80 字）');
    patch.photo_name = n;
  }
  if (body.description !== undefined) patch.description = cleanText(body.description, 200) || null;
  if (body.album_name !== undefined) {
    const a = stripAlbumName(body.album_name, 24) || ALBUM_NONE;
    patch.album_name = a;
    const albumRow = await ensureAlbumRow(a);
    patch.album_id = albumRow ? albumRow.id : null;
  }
  if (!Object.keys(patch).length) return fail(res, 400, 'EMPTY_PATCH', '没有需要修改的字段');
  if (!isUuid(req.params.id)) return fail(res, 404, 'NOT_FOUND', '照片不存在');

  const { data, error } = await supabase.from('photos').update(patch).eq('id', req.params.id).select();
  if (error) { logAlbumErr('photos.patch', error); return failDb(res, '保存照片信息失败，请稍后重试'); }
  if (!data || !data.length) return fail(res, 404, 'NOT_FOUND', '照片不存在');

  const urlMap = await signPhotoPaths([data[0].photo_path]);
  res.json({ success: true, data: shapePhoto(data[0], urlMap), expiresIn: ALBUM_SIGN_TTL });
}));

app.delete('/api/photos/:id', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.photos) return fail(res, 503, 'NO_ALBUM_MIGRATION', '数据库尚未执行相册迁移');

  if (!isUuid(req.params.id)) return fail(res, 404, 'NOT_FOUND', '照片不存在');
  const { data, error } = await supabase.from('photos').select('id,photo_path').eq('id', req.params.id).limit(1);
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

  const { error: delErr } = await supabase.from('photos').delete().eq('id', req.params.id);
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

  const body = req.body || {};
  const mode = ['focus', 'short', 'long'].includes(body.type || body.mode) ? (body.type || body.mode) : 'focus';
  const duration = Math.min(Math.max(Number(body.duration) || 25, 1), 180);
  const taskId = body.taskId ? Number(body.taskId) : null;

  const { data, error } = await supabase
    .from('pomodoro_sessions')
    .insert([{ mode, duration_min: duration, task_id: taskId }])
    .select();

  if (error) return fail(res, 500, 'DB_ERROR', error.message);
  res.json({ success: true, data: data[0] });
}));

app.get('/api/pomodoro/stats', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  if (!caps.tables.pomodoro_sessions) {
    return res.json({ success: true, data: { today: 0, total: 0, minutesToday: 0, minutesTotal: 0, daily: [] }, degraded: true });
  }

  const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
  const since = new Date();
  since.setDate(since.getDate() - days);
  since.setHours(0, 0, 0, 0);

  const { data, error } = await supabase
    .from('pomodoro_sessions')
    .select('mode, duration_min, finished_at')
    .gte('finished_at', since.toISOString());

  if (error) return fail(res, 500, 'DB_ERROR', error.message);

  const today = todayStr();
  const rows = data || [];
  const focuses = rows.filter((r) => r.mode === 'focus');
  const pk = (iso) => dayKeyOf(iso);

  res.json({
    success: true,
    data: {
      today: focuses.filter((r) => pk(r.finished_at) === today).length,
      total: focuses.length,
      minutesToday: focuses.filter((r) => pk(r.finished_at) === today).reduce((a, b) => a + (b.duration_min || 0), 0),
      minutesTotal: focuses.reduce((a, b) => a + (b.duration_min || 0), 0),
      daily: Array.from(
        focuses.reduce((m, r) => {
          const k = pk(r.finished_at);
          m.set(k, (m.get(k) || 0) + 1);
          return m;
        }, new Map())
      ).map(([date, count]) => ({ date, count }))
    }
  });
}));

// ============================================================
// 统计
// ============================================================
// 年度热力图（类似 GitHub 贡献图）
app.get('/api/stats/heatmap', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  const year = Number(req.query.year) || Number(todayStr().slice(0, 4));
  // 年度边界按用户时区计算，避免跨年日归属错位
  const start = new Date(`${year}-01-01T00:00:00${tzSuffix()}`).toISOString();
  const end = new Date(`${year + 1}-01-01T00:00:00${tzSuffix()}`).toISOString();

  const days = {};

  if (caps.tables.task_events) {
    const { data, error } = await supabase
      .from('task_events')
      .select('created_at, type')
      .eq('type', 'completed')
      .gte('created_at', start)
      .lt('created_at', end);
    if (error) return fail(res, 500, 'DB_ERROR', error.message);
    (data || []).forEach((r) => {
      const k = dayKeyOf(r.created_at);
      days[k] = (days[k] || 0) + 1;
    });
  } else if (caps.columns.completed_at) {
    // 未迁移时降级：用 tasks.completed_at 统计
    const { data, error } = await supabase
      .from('tasks').select('completed_at').not('completed_at', 'is', null)
      .gte('completed_at', start).lt('completed_at', end);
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

  const { data, error } = await supabase.from('tasks').select('*');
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
// 数据备份：导出 JSON / CSV
// ============================================================
app.get('/api/export', wrap(async (req, res) => {
  const caps = await detectCapabilities();
  const format = String(req.query.format || 'json').toLowerCase();

  const { data: tasks, error } = await supabase.from('tasks').select('*').order('created_at', { ascending: true });
  if (error) return fail(res, 500, 'DB_ERROR', error.message);

  let subtasks = [];
  if (caps.tables.subtasks) {
    const { data } = await supabase.from('subtasks').select('*');
    subtasks = data || [];
  }
  let categories = DEFAULT_CATEGORIES;
  if (caps.tables.categories) {
    const { data } = await supabase.from('categories').select('*');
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
  const body = req.body || {};

  const list = Array.isArray(body.tasks) ? body.tasks : null;
  if (!list) return fail(res, 400, 'INVALID_BODY', '请求体需要包含 tasks 数组');
  if (list.length > 5000) return fail(res, 400, 'TOO_MANY', '一次最多导入 5000 条');

  const { data: exist, error: readErr } = await supabase.from('tasks').select('title, due_date');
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

  // 附带当前任务摘要，让回答更贴合实际
  const { data: rows } = await supabase.from('tasks').select('*').limit(200);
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

  const { data: rows, error } = await supabase.from('tasks').select('*');
  if (error) return fail(res, 500, 'DB_ERROR', error.message);

  const doneCol = await detectDoneColumn();
  const isDone = (r) => (r.completed !== undefined ? !!r.completed : !!r[doneCol]);
  const today = todayStr();

  let categories = DEFAULT_CATEGORIES.map((c) => c.name);
  if (caps.tables.categories) {
    const { data: cats } = await supabase.from('categories').select('name').order('sort_order');
    if (cats && cats.length) categories = cats.map((c) => c.name);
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
      ai: AI_READY
    },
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
          albumTable: caps.tables.albums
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

  const limit = Math.min(Number(req.query.limit) || 500, 2000);
  const from = isDate(req.query.from) ? req.query.from : null;
  const to = isDate(req.query.to) ? req.query.to : null;

  let q = supabase.from('body_measurements').select('*')
    .order('measured_at', { ascending: false }).limit(limit);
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

  const { data, error } = await supabase.from('body_measurements')
    .select('*').order('measured_at', { ascending: true });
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

  const { data, error } = await supabase.from('body_measurements')
    .select('*').order('measured_at', { ascending: true });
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

  const body = req.body || {};
  const list = Array.isArray(body.data) ? body.data
    : (Array.isArray(body.measurements) ? body.measurements : null);
  if (!list) return fail(res, 400, 'INVALID_BODY', '请求体需要包含 data 数组');
  if (list.length > 2000) return fail(res, 400, 'TOO_MANY', '一次最多导入 2000 条');

  const { data: exist, error: readErr } = await supabase
    .from('body_measurements').select('measured_at');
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

  const { data, error } = await supabase.from('body_measurements')
    .select('*').eq('id', req.params.id).limit(1);
  if (error) return fail(res, 500, 'DB_ERROR', error.message);
  if (!data || !data.length) return fail(res, 404, 'NOT_FOUND', '这条测量记录不存在');

  res.json({ success: true, data: data[0] });
}));

// 新增
app.post('/api/body-measurements', wrap(async (req, res) => {
  if (!(await bodyReady())) return bodyNotReady(res);

  const { row, error } = buildBodyRow(req.body || {});
  if (error) return fail(res, 400, 'INVALID_FIELD', error);

  // 防重复提交：同一测点前后 60 秒内、且体重相同的记录视为重复
  const t = new Date(row.measured_at).getTime();
  const { data: near, error: dupErr } = await supabase.from('body_measurements')
    .select('id, measured_at, weight_kg')
    .gte('measured_at', new Date(t - 60000).toISOString())
    .lte('measured_at', new Date(t + 60000).toISOString())
    .limit(10);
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

  const { data, error: insErr } = await supabase.from('body_measurements')
    .insert([row]).select();
  if (insErr) return fail(res, 500, 'DB_ERROR', insErr.message);

  res.json({ success: true, data: (data || [])[0] });
}));

// 修改（只更新传了的字段）
app.patch('/api/body-measurements/:id', wrap(async (req, res) => {
  if (!(await bodyReady())) return bodyNotReady(res);

  const id = req.params.id;
  const body = req.body || {};

  const { data: old, error: readErr } = await supabase.from('body_measurements')
    .select('*').eq('id', id).limit(1);
  if (readErr) return fail(res, 500, 'DB_ERROR', readErr.message);
  if (!old || !old.length) return fail(res, 404, 'NOT_FOUND', '这条测量记录不存在');

  const { row, error } = buildBodyRow(body, { partial: true });
  if (error) return fail(res, 400, 'INVALID_FIELD', error);
  if (!Object.keys(row).length) return fail(res, 400, 'EMPTY_PATCH', '没有需要修改的字段');

  row.updated_at = new Date().toISOString();

  const { data, error: updErr } = await supabase.from('body_measurements')
    .update(row).eq('id', id).select();
  if (updErr) return fail(res, 500, 'DB_ERROR', updErr.message);

  res.json({ success: true, data: (data || [])[0] });
}));

// 删除
app.delete('/api/body-measurements/:id', wrap(async (req, res) => {
  if (!(await bodyReady())) return bodyNotReady(res);

  const { data, error } = await supabase.from('body_measurements')
    .delete().eq('id', req.params.id).select();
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
    }
    console.log(AI_READY ? `🤖 AI 已配置：${AI_MODEL}` : 'ℹ️  未配置 AI_API_KEY，AI 助手不可用（其它功能正常）');
  });
}

module.exports = app;
