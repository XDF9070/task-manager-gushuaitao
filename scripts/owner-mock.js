/* ============================================================
   v9 数据隔离本地测试替身（仅开发测试用，不参与部署）
   ------------------------------------------------------------
   模拟 Supabase PostgREST + Storage，用于在本地验证：
     · visitor_roster / site_visits / 8 张业务表 / user_settings
     · 列存在性校验（select / insert / update / order / filter）
     · eq / in / is / not.is / gte / lte / gt / lt / ilike / neq 过滤
     · Prefer: return=representation、resolution=merge-duplicates
     · Accept: application/vnd.pgrst.object+json（.single()）
     · 唯一约束：albums(owner_id, album_name)、categories(owner_id, name)、
       photos(photo_path)、visitor_roster(name)、user_settings(user_key)
   启动：node scripts/owner-mock.js  （默认 3311 端口，可用 MOCK_PORT 覆盖）
   ============================================================ */
'use strict';

const http = require('http');
const crypto = require('crypto');

const PORT = Number(process.env.MOCK_PORT || 3311);
// 测试开关：模拟尚未执行 migration-v11-buddy-space.sql（伴学空间表不存在）
let HIDE_BUDDY = process.env.MOCK_HIDE_BUDDY === '1';
// 测试开关：模拟尚未执行 migration-v3.sql（没有 task_events 表，周复盘退回 completed_at 统计）
let HIDE_EVENTS = process.env.MOCK_HIDE_EVENTS === '1';

const U = {
  admin: '11111111-1111-4111-8111-111111111111',
  zhang: '22222222-2222-4222-8222-222222222222',
  li: '33333333-3333-4333-8333-333333333333'
};

const TABLES = {
  visitor_roster: ['id', 'name', 'role', 'class_name', 'enabled', 'password_hash', 'last_login_at', 'created_at', 'updated_at'],
  site_visits: ['id', 'visitor_id', 'name_snapshot', 'role', 'event', 'result', 'path', 'anonymous_id', 'user_agent', 'ip_hash', 'created_at'],
  tasks: ['id', 'title', 'priority', 'category', 'completed', 'status', 'due_date', 'created_at', 'completed_at', 'repeat_type', 'repeat_until', 'series_id', 'owner_id'],
  subtasks: ['id', 'task_id', 'title', 'done', 'sort_order', 'created_at', 'owner_id'],
  categories: ['id', 'name', 'color', 'sort_order', 'created_at', 'owner_id'],
  task_events: ['id', 'task_id', 'type', 'created_at', 'owner_id'],
  pomodoro_sessions: ['id', 'mode', 'duration_min', 'task_id', 'finished_at', 'owner_id'],
  body_measurements: ['id', 'measured_at', 'weight_kg', 'bmi', 'body_fat_percent', 'fat_mass_kg', 'muscle_mass_kg', 'skeletal_muscle_kg', 'water_percent', 'bone_mass_kg', 'basal_metabolism', 'visceral_fat_level', 'protein_percent', 'source', 'notes', 'created_at', 'updated_at', 'owner_id'],
  albums: ['id', 'album_name', 'created_at', 'owner_id'],
  photos: ['id', 'album_id', 'album_name', 'photo_name', 'photo_path', 'photo_size', 'photo_type', 'description', 'created_at', 'owner_id'],
  user_settings: ['id', 'user_key', 'background_photo_id', 'background_name', 'prefs', 'created_at', 'updated_at'],
  buddy_posts: ['id', 'author_id', 'author_name', 'tag', 'title', 'image_path', 'image_type', 'image_size', 'created_at'],
  buddy_post_likes: ['id', 'post_id', 'user_id', 'created_at'],
  buddy_post_comments: ['id', 'post_id', 'author_id', 'author_name', 'content', 'created_at'],
  buddy_vents: ['id', 'author_id', 'nick', 'tag', 'content', 'created_at']
};

const INT_TABLES = new Set(['tasks', 'subtasks', 'categories', 'task_events', 'pomodoro_sessions']);
const now = () => new Date().toISOString();
const dayAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();

const DB = {
  visitor_roster: [
    { id: U.admin, name: '顾帅涛', role: 'admin', class_name: '软件工程（专升本）2602班', enabled: true, password_hash: 'scrypt$16384$8$1$c57fb6d9a187f9482f5bb762259c0c88$a32223a50cecb22d580ba2aeadd94306ee9ad18c0919545567c8ec99fd602509e73abbc8533e81865a3c5344d171b51035cefdfc9188275cb5f07741f0e2e767', last_login_at: null, created_at: '2026-09-01T00:00:00.000Z', updated_at: now() },
    { id: U.zhang, name: '张三', role: 'student', class_name: '软件工程（专升本）2602班', enabled: true, password_hash: 'scrypt$16384$8$1$c57fb6d9a187f9482f5bb762259c0c88$a32223a50cecb22d580ba2aeadd94306ee9ad18c0919545567c8ec99fd602509e73abbc8533e81865a3c5344d171b51035cefdfc9188275cb5f07741f0e2e767', last_login_at: null, created_at: '2026-09-02T00:00:00.000Z', updated_at: now() },
    { id: U.li, name: '李四', role: 'student', class_name: '软件工程（专升本）2602班', enabled: true, password_hash: 'scrypt$16384$8$1$c57fb6d9a187f9482f5bb762259c0c88$a32223a50cecb22d580ba2aeadd94306ee9ad18c0919545567c8ec99fd602509e73abbc8533e81865a3c5344d171b51035cefdfc9188275cb5f07741f0e2e767', last_login_at: null, created_at: '2026-09-03T00:00:00.000Z', updated_at: now() }
  ],
  site_visits: [],
  tasks: [
    { id: 1, title: '管理员的任务A', priority: '高', category: '学习', completed: false, status: 'todo', due_date: '2026-12-20', created_at: '2026-12-01T10:00:00.000Z', completed_at: null, repeat_type: 'none', repeat_until: null, series_id: null, owner_id: U.admin },
    { id: 2, title: '张三的任务B', priority: '中', category: '学习', completed: false, status: 'todo', due_date: '2026-12-21', created_at: '2026-12-02T10:00:00.000Z', completed_at: null, repeat_type: 'none', repeat_until: null, series_id: null, owner_id: U.zhang },
    { id: 3, title: '李四的任务C', priority: '低', category: '生活', completed: true, status: 'done', due_date: '2026-12-03', created_at: '2026-12-03T10:00:00.000Z', completed_at: '2026-12-03T12:00:00.000Z', repeat_type: 'none', repeat_until: null, series_id: null, owner_id: U.li }
  ],
  subtasks: [
    { id: 1, task_id: 1, title: '管理员子任务', done: false, sort_order: 0, created_at: '2026-12-01T10:01:00.000Z', owner_id: U.admin },
    { id: 2, task_id: 2, title: '张三角子任务', done: false, sort_order: 0, created_at: '2026-12-02T10:01:00.000Z', owner_id: U.zhang }
  ],
  categories: [
    { id: 1, name: '学习', color: '#3b82f6', sort_order: 1, created_at: '2026-09-01T00:00:00.000Z', owner_id: U.admin },
    { id: 2, name: '工作', color: '#8b5cf6', sort_order: 2, created_at: '2026-09-01T00:00:00.000Z', owner_id: U.admin },
    { id: 3, name: '学习', color: '#3b82f6', sort_order: 1, created_at: '2026-09-02T00:00:00.000Z', owner_id: U.zhang }
  ],
  task_events: [
    { id: 1, task_id: 3, type: 'completed', created_at: dayAgo(2), owner_id: U.li },
    { id: 2, task_id: 1, type: 'created', created_at: dayAgo(16), owner_id: U.admin }
  ],
  pomodoro_sessions: [
    { id: 1, mode: 'focus', duration_min: 25, task_id: 1, finished_at: dayAgo(1), owner_id: U.admin },
    { id: 2, mode: 'focus', duration_min: 50, task_id: 2, finished_at: dayAgo(1), owner_id: U.zhang }
  ],
  body_measurements: [
    { id: '44444444-4444-4444-8444-444444444441', measured_at: '2026-12-01T00:00:00.000Z', weight_kg: 70, bmi: 22, body_fat_percent: 18, fat_mass_kg: null, muscle_mass_kg: null, skeletal_muscle_kg: null, water_percent: null, bone_mass_kg: null, basal_metabolism: null, visceral_fat_level: null, protein_percent: null, source: 'manual', notes: '管理员记录', created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z', owner_id: U.admin },
    { id: '44444444-4444-4444-8444-444444444442', measured_at: '2026-12-02T00:00:00.000Z', weight_kg: 60, bmi: 20, body_fat_percent: 15, fat_mass_kg: null, muscle_mass_kg: null, skeletal_muscle_kg: null, water_percent: null, bone_mass_kg: null, basal_metabolism: null, visceral_fat_level: null, protein_percent: null, source: 'manual', notes: '张三记录', created_at: '2026-12-02T00:00:00.000Z', updated_at: '2026-12-02T00:00:00.000Z', owner_id: U.zhang }
  ],
  albums: [
    { id: '55555555-5555-4555-8555-555555555551', album_name: '旅行', created_at: '2026-12-01T00:00:00.000Z', owner_id: U.admin },
    { id: '55555555-5555-4555-8555-555555555552', album_name: '旅行', created_at: '2026-12-02T00:00:00.000Z', owner_id: U.zhang }
  ],
  photos: [
    { id: '66666666-6666-4666-8666-666666666661', album_id: '55555555-5555-4555-8555-555555555551', album_name: '旅行', photo_name: '管理员照片.jpg', photo_path: '旅行/admin-seed.jpg', photo_size: 4, photo_type: 'image/jpeg', description: null, created_at: '2026-12-01T01:00:00.000Z', owner_id: U.admin },
    { id: '66666666-6666-4666-8666-666666666662', album_id: '55555555-5555-4555-8555-555555555552', album_name: '旅行', photo_name: '张三照片.jpg', photo_path: '旅行/zhang-seed.jpg', photo_size: 4, photo_type: 'image/jpeg', description: null, created_at: '2026-12-02T01:00:00.000Z', owner_id: U.zhang }
  ],
  user_settings: [
    { id: '77777777-7777-4777-8777-777777777771', user_key: U.admin, background_photo_id: null, background_name: null, prefs: {}, created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z' }
  ],
  // 伴学空间（v11）：学习晒图 / 点赞 / 评论 / 树洞（服务端经 service_role 访问）
  buddy_posts: [
    { id: '88888888-8888-4888-8888-888888888881', author_id: U.zhang, author_name: '张三', tag: '高等数学', title: '高数第三章错题本整理完毕，终于把级数捋顺了', image_path: null, image_type: null, image_size: null, created_at: dayAgo(0.05) },
    { id: '88888888-8888-4888-8888-888888888882', author_id: U.li, author_name: '李四', tag: '自习打卡', title: '图书馆四楼靠窗位，下午的光线太适合刷题了', image_path: null, image_type: null, image_size: null, created_at: dayAgo(0.3) }
  ],
  buddy_post_likes: [
    { id: '99999999-9999-4999-8999-999999999991', post_id: '88888888-8888-4888-8888-888888888881', user_id: U.admin, created_at: dayAgo(0.04) },
    { id: '99999999-9999-4999-8999-999999999992', post_id: '88888888-8888-4888-8888-888888888881', user_id: U.li, created_at: dayAgo(0.03) }
  ],
  buddy_post_comments: [
    { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', post_id: '88888888-8888-4888-8888-888888888881', author_id: U.li, author_name: '李四', content: '求分享错题模板！', created_at: dayAgo(0.04) },
    { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', post_id: '88888888-8888-4888-8888-888888888881', author_id: U.admin, author_name: '顾帅涛', content: '字好工整', created_at: dayAgo(0.03) }
  ],
  buddy_vents: [
    { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', author_id: U.zhang, nick: '匿名 · 夜猫子', tag: '焦虑', content: '明天要交课程设计开题，脑子里还是一团浆糊，有人一起熬夜吗？', created_at: dayAgo(0.01) },
    { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2', author_id: U.li, nick: '小柚', tag: '打气', content: '连续 7 天早起背单词成功！原来坚持真的会有感觉，大家加油。', created_at: dayAgo(0.05) },
    { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3', author_id: U.admin, nick: '阿泽', tag: '日常', content: '图书馆四楼靠窗的位置下午三点阳光刚刚好。', created_at: dayAgo(0.1) }
  ]
};

// 种子照片的存储对象（1x1 最小 JPEG 片段，够通过签名/回源即可）
const STORAGE = new Map();
const BUCKET = 'photos';
STORAGE.set(`${BUCKET}/旅行/admin-seed.jpg`, { buf: Buffer.from('admin-photo-bytes'), type: 'image/jpeg', size: 17 });
STORAGE.set(`${BUCKET}/旅行/zhang-seed.jpg`, { buf: Buffer.from('zhang-photo-bytes'), type: 'image/jpeg', size: 17 });

const UNIQUE = {
  albums: [['owner_id', 'album_name']],
  categories: [['owner_id', 'name']],
  photos: [['photo_path']],
  visitor_roster: [['name']],
  user_settings: [['user_key']],
  buddy_post_likes: [['post_id', 'user_id']]
};

function nextId(table) {
  if (INT_TABLES.has(table)) {
    const list = DB[table] || [];
    const max = list.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0);
    return max + 1;
  }
  return crypto.randomUUID();
}

function sendJSON(res, obj, status = 200, extraHeaders = {}) {
  const body = obj === null ? '' : JSON.stringify(obj);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  }, extraHeaders));
  res.end(body);
}

function pgErr(res, status, code, message, details) {
  sendJSON(res, { code, message, details: details || null, hint: null }, status);
}

function isMissingColumn(table, col) {
  return !TABLES[table].includes(col);
}

function missingColumn(res, table, col) {
  return pgErr(res, 400, '42703', `column ${table}.${col} does not exist`);
}

function parseSelect(select) {
  if (!select || select === '*') return null;
  return String(select).split(',').map((s) => s.trim()).filter(Boolean);
}

function parseInValue(v) {
  const m = String(v).match(/^in\.\((.*)\)$/s);
  if (!m) return null;
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < m[1].length; i++) {
    const ch = m[1][i];
    if (ch === '"') {
      if (quoted && m[1][i + 1] === '"') { cur += '"'; i++; } else quoted = !quoted;
    } else if (ch === ',' && !quoted) {
      out.push(cur); cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.length || m[1].endsWith(',')) out.push(cur);
  return out;
}

function compareVal(a, b) {
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  const na = Number(a), nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb) && String(a).trim() !== '' && String(b).trim() !== '') {
    return na === nb ? 0 : (na < nb ? -1 : 1);
  }
  const sa = String(a), sb = String(b);
  return sa === sb ? 0 : (sa < sb ? -1 : 1);
}

function buildFilters(table, params) {
  const filters = [];
  for (const [key, value] of params.entries()) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(key)) continue;
    if (isMissingColumn(table, key)) return { error: `column ${table}.${key} does not exist` };
    const v = String(value);
    let m;
    if ((m = v.match(/^eq\.(.*)$/s))) { filters.push((r) => String(r[key]) === m[1]); continue; }
    if ((m = v.match(/^neq\.(.*)$/s))) { filters.push((r) => String(r[key]) !== m[1]); continue; }
    if ((m = v.match(/^in\.\((.*)\)$/s))) {
      const list = parseInValue(v) || [];
      filters.push((r) => list.some((x) => String(r[key]) === String(x)));
      continue;
    }
    if (v === 'is.null') { filters.push((r) => r[key] === null || r[key] === undefined); continue; }
    if (v === 'is.true') { filters.push((r) => r[key] === true); continue; }
    if (v === 'is.false') { filters.push((r) => r[key] === false); continue; }
    if ((m = v.match(/^not\.is\.null$/))) {
      filters.push((r) => r[key] !== null && r[key] !== undefined);
      continue;
    }
    if ((m = v.match(/^gte\.(.*)$/s))) { filters.push((r) => r[key] != null && compareVal(r[key], m[1]) >= 0); continue; }
    if ((m = v.match(/^lte\.(.*)$/s))) { filters.push((r) => r[key] != null && compareVal(r[key], m[1]) <= 0); continue; }
    if ((m = v.match(/^gt\.(.*)$/s))) { filters.push((r) => r[key] != null && compareVal(r[key], m[1]) > 0); continue; }
    if ((m = v.match(/^lt\.(.*)$/s))) { filters.push((r) => r[key] != null && compareVal(r[key], m[1]) < 0); continue; }
    if ((m = v.match(/^ilike\.(.*)$/s))) {
      const raw = m[1].replace(/\*/g, '%');
      const re = new RegExp('^' + raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*') + '$', 'i');
      filters.push((r) => re.test(String(r[key] == null ? '' : r[key])));
      continue;
    }
    throw new Error(`UNSUPPORTED_FILTER:${key}=${v}`);
  }
  return { filters };
}

function matchRows(table, params, extraFilters) {
  const built = buildFilters(table, params);
  if (built.error) return built;
  const all = (DB[table] || []).filter((r) => built.filters.every((fn) => fn(r)));
  if (!extraFilters || !extraFilters.length) return { rows: all };
  return { rows: all.filter((r) => extraFilters.every((fn) => fn(r))) };
}

function applyOrder(rows, params) {
  const specs = [];
  params.getAll('order').forEach((v) => {
    String(v).split(',').forEach((piece) => {
      const [field, dir] = piece.trim().split('.');
      if (field) specs.push({ field, asc: dir !== 'desc' });
    });
  });
  if (!specs.length) return rows;
  return rows.slice().sort((a, b) => {
    for (const sp of specs) {
      const x = a[sp.field], y = b[sp.field];
      if (x === y) continue;
      if (x == null) return sp.asc ? -1 : 1;
      if (y == null) return sp.asc ? 1 : -1;
      const c = compareVal(x, y);
      if (c !== 0) return sp.asc ? c : -c;
    }
    return 0;
  });
}

function project(row, cols) {
  if (!cols) return row;
  const out = {};
  cols.forEach((c) => { if (c in row) out[c] = row[c]; });
  return out;
}

function checkColumnsExist(table, row) {
  const bad = Object.keys(row).filter((k) => !TABLES[table].includes(k));
  return bad.length ? bad[0] : null;
}

function checkUnique(table, candidate, ignoreRow) {
  const rules = UNIQUE[table];
  if (!rules) return null;
  for (const cols of rules) {
    if (cols.some((c) => candidate[c] === undefined || candidate[c] === null)) continue;
    const hit = (DB[table] || []).find((r) => r !== ignoreRow && cols.every((c) => String(r[c]) === String(candidate[c])));
    if (hit) return cols.join('_');
  }
  return null;
}

function wantsRepresentation(req) {
  return String(req.headers.prefer || '').includes('return=representation');
}

function wantsObject(req) {
  return String(req.headers.accept || '').includes('application/vnd.pgrst.object+json');
}

function replyRows(res, req, rows, status) {
  if (wantsObject(req)) {
    if (rows.length !== 1) {
      return pgErr(res, 406, 'PGRST116', 'JSON object requested, multiple (or no) rows returned',
        `Results contain ${rows.length} rows, application/vnd.pgrst.object+json requires 1 row`);
    }
    return sendJSON(res, rows[0], status);
  }
  return sendJSON(res, rows, status, {
    'Content-Range': `0-${Math.max(0, rows.length - 1)}/${rows.length}`
  });
}

function handleRest(req, res, table, params) {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let body = null;
    try {
      const txt = Buffer.concat(chunks).toString('utf8');
      body = txt ? JSON.parse(txt) : null;
    } catch (_) { body = null; }

    if (!TABLES[table] || (HIDE_BUDDY && String(table).indexOf('buddy_') === 0) || (HIDE_EVENTS && table === 'task_events')) {
      return pgErr(res, 404, 'PGRST205', `Could not find the table 'public.${table}' in the schema cache`);
    }

    const cols = parseSelect(params.get('select'));
    if (cols) {
      const bad = cols.find((c) => c !== 'count' && isMissingColumn(table, c));
      if (bad) return missingColumn(res, table, bad);
    }

    try {
      if (req.method === 'GET' || req.method === 'HEAD') {
        const built = matchRows(table, params);
        if (built.error) return pgErr(res, 400, '42703', built.error);
        let rows = applyOrder(built.rows, params);
        const offset = Math.max(0, Number(params.get('offset')) || 0);
        if (offset) rows = rows.slice(offset);
        const rawLimit = params.get('limit');
        if (rawLimit !== null) rows = rows.slice(0, Math.max(0, Number(rawLimit) || 0));
        rows = rows.map((r) => project(r, cols));
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'Content-Range': `0-${Math.max(0, rows.length - 1)}/${rows.length}` });
          return res.end();
        }
        return replyRows(res, req, rows, 200);
      }

      if (req.method === 'POST') {
        const items = Array.isArray(body) ? body : [body || {}];
        const prefer = String(req.headers.prefer || '');
        const merge = prefer.includes('resolution=merge-duplicates');
        const conflictCols = String(params.get('on_conflict') || '').split(',').map((s) => s.trim()).filter(Boolean);

        const output = [];
        for (const item of items) {
          const bad = checkColumnsExist(table, item);
          if (bad) {
            return pgErr(res, 400, 'PGRST204', `Could not find the '${bad}' column of '${table}' in the schema cache`);
          }
          if (merge && conflictCols.length) {
            const existing = (DB[table] || []).find((r) => conflictCols.every((c) => String(r[c]) === String(item[c])));
            if (existing) {
              Object.assign(existing, item);
              output.push(existing);
              continue;
            }
          }
          const row = Object.assign({}, item);
          if (!row.id && TABLES[table].includes('id')) row.id = nextId(table);
          if (!row.created_at && TABLES[table].includes('created_at')) row.created_at = now();
          // 与真实库的列默认值保持一致：专注记录的完成时间默认 now()
          if (table === 'pomodoro_sessions' && !row.finished_at) row.finished_at = now();
          const dup = checkUnique(table, row, null);
          if (dup) {
            return pgErr(res, 409, '23505', `duplicate key value violates unique constraint "${table}_${dup}_key"`);
          }
          DB[table].push(row);
          output.push(row);
        }
        const rows = output.map((r) => project(r, cols));
        if (wantsRepresentation(req)) return replyRows(res, req, rows, 201);
        res.writeHead(201, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end('');
      }

      if (req.method === 'PATCH') {
        const update = body || {};
        const bad = checkColumnsExist(table, update);
        if (bad) {
          return pgErr(res, 400, 'PGRST204', `Could not find the '${bad}' column of '${table}' in the schema cache`);
        }
        const built = matchRows(table, params);
        if (built.error) return pgErr(res, 400, '42703', built.error);
        for (const row of built.rows) Object.assign(row, update);
        const rows = built.rows.map((r) => project(r, cols));
        if (wantsRepresentation(req)) return replyRows(res, req, rows, 200);
        res.writeHead(204);
        return res.end();
      }

      if (req.method === 'DELETE') {
        const built = matchRows(table, params);
        if (built.error) return pgErr(res, 400, '42703', built.error);
        const removed = built.rows.slice();
        removed.forEach((r) => {
          const i = DB[table].indexOf(r);
          if (i >= 0) DB[table].splice(i, 1);
        });
        const rows = removed.map((r) => project(r, cols));
        if (wantsRepresentation(req)) return replyRows(res, req, rows, 200);
        res.writeHead(204);
        return res.end();
      }

      return pgErr(res, 405, 'PGRST102', 'method not allowed');
    } catch (err) {
      console.error('[owner-mock] error:', err && err.message);
      return pgErr(res, 500, 'MOCK_ERROR', String(err && err.message));
    }
  });
}

/* ---------------- Storage 替身（与 scripts/dev-mock.js 行为一致） ---------------- */
function sendRaw(res, status, buf, type) {
  res.writeHead(status, { 'Content-Type': type || 'application/octet-stream', 'Cache-Control': 'no-store' });
  res.end(buf);
}

function readBody(req, cb) {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => cb(Buffer.concat(chunks)));
}

function handleSign(req, res, p) {
  const rest = p.replace('/storage/v1/object/sign/', '');
  const seg = rest.split('/');
  const bucket = seg[0];
  const singlePath = seg.length > 1 ? decodeURIComponent(seg.slice(1).join('/')) : '';
  readBody(req, (buf) => {
    let body = {};
    try { body = JSON.parse(buf.toString('utf8') || '{}'); } catch (_) {}
    if (singlePath) {
      if (!STORAGE.has(`${bucket}/${singlePath}`)) {
        return sendJSON(res, { statusCode: '404', error: 'not_found', message: 'Object not found' }, 400);
      }
      return sendJSON(res, { signedURL: `/object/sign/${bucket}/${encodeURI(singlePath)}?token=mock` });
    }
    const paths = Array.isArray(body.paths) ? body.paths : [];
    const out = paths.map((x) => (
      STORAGE.has(`${bucket}/${x}`)
        ? { path: x, signedURL: `/object/sign/${bucket}/${encodeURI(x)}?token=mock` }
        : { path: x, error: 'not_found' }
    ));
    return sendJSON(res, out);
  });
}

function handleStorage(req, res, p) {
  const rest = p.replace('/storage/v1/object/', '');
  const seg = rest.split('/');
  const bucket = seg[0];
  const objectPath = seg.length > 1 ? decodeURIComponent(seg.slice(1).join('/')) : '';

  if (req.method === 'POST' && objectPath) {
    readBody(req, (buf) => {
      STORAGE.set(`${bucket}/${objectPath}`, {
        buf,
        type: (req.headers['content-type'] || 'application/octet-stream').split(';')[0],
        size: buf.length
      });
      sendJSON(res, { Key: `${bucket}/${objectPath}` }, 200);
    });
    return;
  }

  if (req.method === 'DELETE') {
    readBody(req, (buf) => {
      let body = {};
      try { body = JSON.parse(buf.toString('utf8') || '{}'); } catch (_) {}
      const prefixes = Array.isArray(body.prefixes) ? body.prefixes : (objectPath ? [objectPath] : []);
      prefixes.forEach((x) => STORAGE.delete(`${bucket}/${x}`));
      sendJSON(res, prefixes.map((x) => ({ name: x })), 200);
    });
    return;
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    const token = new URL(req.url, 'http://localhost').searchParams.get('token');
    if (!token) return sendRaw(res, 400, Buffer.from('invalid signature'), 'text/plain');
    const hit = STORAGE.get(`${bucket}/${objectPath}`);
    if (!hit) return sendRaw(res, 404, Buffer.from('not found'), 'text/plain');
    return sendRaw(res, 200, hit.buf, hit.type);
  }

  return sendJSON(res, { error: 'unsupported' }, 400);
}

// 测试专用：把指定姓名的账号密码哈希置空，用来验证 PASSWORD_NOT_SET 分支。
// 默认不设置，不影响既有 127 项数据隔离测试。
if (process.env.MOCK_NO_PASSWORD_NAME) {
  const target = DB.visitor_roster.find((u) => u.name === process.env.MOCK_NO_PASSWORD_NAME);
  if (target) target.password_hash = null;
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = decodeURIComponent(u.pathname);

  if (p === '/__dump' && req.method === 'GET') {
    return sendJSON(res, { db: DB, storageKeys: Array.from(STORAGE.keys()), users: U, hideBuddy: HIDE_BUDDY, hideEvents: HIDE_EVENTS });
  }
  if (p === '/__hide-buddy' && req.method === 'POST') {
    HIDE_BUDDY = u.searchParams.get('on') === '1';
    return sendJSON(res, { ok: true, hideBuddy: HIDE_BUDDY });
  }
  if (p === '/__hide-events' && req.method === 'POST') {
    HIDE_EVENTS = u.searchParams.get('on') === '1';
    return sendJSON(res, { ok: true, hideEvents: HIDE_EVENTS });
  }
  if (p.startsWith('/rest/v1/')) {
    const table = p.replace('/rest/v1/', '').split('/')[0];
    return handleRest(req, res, table, u.searchParams);
  }
  if (p.startsWith('/storage/v1/object/sign/') && req.method !== 'GET' && req.method !== 'HEAD') {
    return handleSign(req, res, p);
  }
  if (p.startsWith('/storage/v1/object/sign/') && (req.method === 'GET' || req.method === 'HEAD')) {
    const tk = u.searchParams.get('token');
    if (!tk) return sendRaw(res, 400, Buffer.from('invalid signature'), 'text/plain');
    const rest = p.replace('/storage/v1/object/sign/', '').split('/');
    const b = rest[0];
    const key = decodeURIComponent(rest.slice(1).join('/'));
    const hit = STORAGE.get(`${b}/${key}`);
    if (!hit) return sendRaw(res, 404, Buffer.from('expired or not found'), 'text/plain');
    return sendRaw(res, 200, hit.buf, hit.type);
  }
  if (p.startsWith('/storage/v1/object/')) return handleStorage(req, res, p);
  return sendJSON(res, { error: 'not found' }, 404);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[owner-mock] 数据隔离测试替身已启动：http://127.0.0.1:${PORT}`);
  console.log(`[owner-mock] 用户：顾帅涛(admin) / 张三(student) / 李四(student)`);
});

module.exports = server;
