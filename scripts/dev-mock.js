/* ============================================================
   本地只读调试服务器（仅开发用，不参与部署）
   ------------------------------------------------------------
   用途：在没有数据库凭据的情况下渲染完整界面，做布局量测、
        番茄钟逻辑验证、AI 状态展示验证。
   特点：不连接 Supabase，所有 /api/* 返回内存假数据，绝不写库。
   启动：node scripts/dev-mock.js  （默认 3300 端口）
   ============================================================ */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 3300);
const ROOT = path.join(__dirname, '..', 'public');

const today = new Date();
const d = (offset) => {
  const x = new Date(today);
  x.setDate(x.getDate() + offset);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};

const TASKS = [
  { id: 1, title: '完成软件测试课程设计报告的最终排版与校对工作', priority: '高', category: '学习', completed: false, status: 'todo', due_date: d(0) },
  { id: 2, title: '复习等价类划分与边界值分析', priority: '高', category: '学习', completed: false, status: 'todo', due_date: d(-1) },
  { id: 3, title: '整理 Supabase RLS 策略笔记', priority: '中', category: '学习', completed: true, status: 'done', due_date: d(-2), completed_at: new Date().toISOString() },
  { id: 4, title: '跑步 5 公里', priority: '低', category: '生活', completed: false, status: 'todo', due_date: d(1) },
  { id: 5, title: '给番茄钟加上刷新后恢复的能力', priority: '中', category: '工作', completed: false, status: 'doing', due_date: d(2), subtask_total: 4, subtask_done: 1 },
  { id: 6, title: '整理移动端 390px 下的溢出清单', priority: '高', category: '工作', completed: false, status: 'todo', due_date: d(3) },
  { id: 7, title: '周会纪要归档', priority: '低', category: '工作', completed: true, status: 'done', due_date: d(-3), completed_at: new Date().toISOString() },
  { id: 8, title: '研究 Date.now 与 setInterval 的计时差异', priority: '中', category: '学习', completed: false, status: 'todo', due_date: d(4), repeat_type: 'weekly' },
  { id: 9, title: '买牛奶', priority: '低', category: '生活', completed: false, status: 'todo', due_date: null },
  { id: 10, title: '把 AI 助手的错误提示区分开：未配置 / 鉴权失败 / 超时 / 网络异常', priority: '中', category: '工作', completed: false, status: 'todo', due_date: d(5) }
];

const STATS = {
  today: 3,
  total: 28,
  minutesToday: 75,
  daily: [
    { date: d(0), count: 3 },
    { date: d(-1), count: 2 },
    { date: d(-2), count: 5 }
  ]
};

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };

function sendJSON(res, obj, status = 200) {
  res.writeHead(status, JSON_HEADERS);
  res.end(JSON.stringify(obj));
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8'
};

/* 注入到 index.html 的 mock 脚本：拦截 fetch，返回假数据 */
const MOCK_JS = `
(function () {
  const realFetch = window.fetch.bind(window);
  const clone = (o) => JSON.parse(JSON.stringify(o));
  window.__mock = { tasks: ${JSON.stringify(TASKS)}, created: 0 };

  function ok(data, extra) {
    return Promise.resolve(new Response(JSON.stringify(Object.assign({ success: true }, extra || {}, data ? { data } : {})), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    }));
  }
  function err(status, code, message) {
    return Promise.resolve(new Response(JSON.stringify({ success: false, code, message }), {
      status, headers: { 'Content-Type': 'application/json' }
    }));
  }

  window.fetch = function (input, opts) {
    const url = typeof input === 'string' ? input : input.url;
    const method = ((opts && opts.method) || 'GET').toUpperCase();
    const u = new URL(url, location.origin);
    const p = u.pathname;
    if (!p.startsWith('/api/')) return realFetch(input, opts);

    if (p === '/api/meta') {
      return ok(null, {
        version: '3.0',
        features: { category: true, completedAt: true, dueDate: true, status: true, repeat: true, subtasks: true, pomodoro: true, taskEvents: true, categories: true, heatmap: true },
        counts: { total: window.__mock.tasks.length, done: 2, todo: 8 },
        categories: ['工作', '学习', '生活']
      });
    }
    if (p === '/api/categories') {
      return ok([{ id: 1, name: '工作', color: '#6366f1' }, { id: 2, name: '学习', color: '#0ea5e9' }, { id: 3, name: '生活', color: '#10b981' }]);
    }
    if (p === '/api/tasks') {
      if (method === 'GET') return ok(clone(window.__mock.tasks));
      if (method === 'POST') {
        window.__mock.created += 1;
        // 真把这行塞进内存列表，才能验证「写入后出现在任务列表」
        let b = {};
        try { b = JSON.parse((opts && opts.body) || '{}'); } catch (_) {}
        const row = {
          id: 900 + window.__mock.created,
          title: b.title || '未命名任务',
          priority: b.priority || '中',
          category: b.category || '学习',
          completed: false,
          due_date: b.dueDate || null,
          created_at: new Date().toISOString()
        };
        window.__mock.tasks.unshift(row);
        return ok([row]);
      }
      return ok([{}]);
    }
    if (p.startsWith('/api/tasks/')) return ok([{}]);
    if (p === '/api/pomodoro') {
      window.__mock.logged = (window.__mock.logged || 0) + 1;
      // 同时写一份到 localStorage，刷新后仍能核对是否重复累计
      const n = Number(localStorage.getItem('__mockLogged') || 0) + 1;
      localStorage.setItem('__mockLogged', String(n));
      return ok([{}]);
    }
    if (p === '/api/pomodoro/stats') return ok(clone(${JSON.stringify(STATS)}));
    if (p === '/api/stats/heatmap') return ok({ streak: 3, days: {} });
    if (p === '/api/stats/overview') return ok({ total: 10, done: 2 });
    if (p === '/api/auth/status') return Promise.resolve(new Response(JSON.stringify({ success: true, authEnabled: false, authenticated: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    if (p === '/api/ai/status') {
      const mode = localStorage.getItem('mockAIMode') || 'ok';
      if (mode === 'nokey') return ok(null, { configured: false, model: 'deepseek-chat', base: 'https://api.deepseek.com', healthy: null });
      if (mode === 'badkey') return ok(null, { configured: true, model: 'deepseek-chat', base: 'https://api.deepseek.com', healthy: false, lastError: { code: 'AI_AUTH_FAILED', message: 'API Key 无效或已过期（HTTP 401）', at: new Date().toISOString() } });
      return ok(null, { configured: true, model: 'deepseek-chat', base: 'https://api.deepseek.com', healthy: true });
    }
    if (p === '/api/ai/chat') {
      const mode = localStorage.getItem('mockAIMode') || 'ok';
      if (mode === 'nokey') return err(503, 'NO_AI_KEY', '服务端未配置 AI_API_KEY，AI 助手暂不可用');
      if (mode === 'badkey') return err(502, 'AI_AUTH_FAILED', 'AI 服务鉴权失败：API Key 无效或已过期（HTTP 401）');
      if (mode === 'timeout') return err(502, 'AI_TIMEOUT', 'AI 服务响应超时（20 秒），请稍后重试');
      if (mode === 'net') return err(502, 'AI_NETWORK_ERROR', '无法连接 AI 服务，请检查服务器网络');
      return ok(null, { reply: '今天最该先做的是「完成软件测试课程设计报告」，它的截止日期是今天。\\n\\n1. 先花 25 分钟写完第 3 章\\n2. 再校对一遍排版\\n3. 提交前检查提交入口' , model: 'deepseek-chat' });
    }
    if (p === '/api/ai/plan') {
      const mode = localStorage.getItem('mockAIMode') || 'ok';
      if (mode === 'nokey') return err(503, 'NO_AI_KEY', '服务端未配置 AI_API_KEY，AI 助手暂不可用');
      if (mode === 'badkey') return err(502, 'AI_AUTH_FAILED', 'AI 服务鉴权失败：API Key 无效或已过期（HTTP 401）');
      if (mode === 'timeout') return err(504, 'AI_TIMEOUT', 'AI 服务响应超时（20 秒），请稍后重试');
      if (mode === 'badjson') return err(502, 'AI_BAD_JSON', 'AI 这次没给出有效任务清单，换个说法再试一次');
      // 与真实 /api/ai/plan 一致的顶层结构：{ success, tasks, model }
      return ok(null, {
        tasks: [
          { title: '背六级单词 200 个', priority: '高', dueDate: '2026-12-12', description: '早上 30 分钟' },
          { title: '精听一篇听力', priority: '中', dueDate: '2026-12-12', description: '睡前 20 分钟' },
          { title: '写一篇六级作文', priority: '中', dueDate: null, description: '限时 30 分钟' }
        ],
        model: 'deepseek-chat'
      });
    }
    return err(404, 'MOCK_404', '未模拟的接口: ' + p);
  };
})();
`;

/* 量测脚本：把布局数据写进 document.title，便于 --dump-dom 抓取 */
const MEASURE_JS = `
window.addEventListener('load', function () {
  setTimeout(function () {
    const vw = window.innerWidth;
    const doc = document.documentElement;
    const all = Array.from(document.querySelectorAll('body *'));
    const bad = [];
    for (const el of all) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (r.right > vw + 1 || r.left < -1) {
        const cls = (el.getAttribute('class') || '').slice(0, 46);
        bad.push(el.tagName.toLowerCase() + (cls ? '.' + cls.replace(/\\s+/g, '.') : '') + '@' + Math.round(r.right));
      }
    }
    const payload = {
      vw: vw,
      docScrollW: doc.scrollWidth,
      bodyScrollW: document.body.scrollWidth,
      overflow: doc.scrollWidth - vw,
      offenders: bad.slice(0, 12)
    };
    document.title = 'MEASURE:' + JSON.stringify(payload);
  }, 1800);
});
`;

/* 极简 PostgREST + Storage 替身
   · tasks / albums / photos 三类表在内存里增删改查
   · Storage 只做上传/删除/签名/回源，签名 URL 用 mock token 直接回图片字节
   · 绝不落盘、绝不连真库 */
const DB = {
  tasks: [
    { id: 1, title: '内存任务 A', priority: '高', category: '工作', completed: false, status: 'todo', due_date: d(0), created_at: new Date().toISOString(), completed_at: null, repeat_type: 'none', repeat_until: null, series_id: null },
    { id: 2, title: '内存任务 B', priority: '中', category: '学习', completed: true, status: 'done', due_date: d(-1), created_at: new Date().toISOString(), completed_at: new Date().toISOString(), repeat_type: 'none', repeat_until: null, series_id: null }
  ],
  albums: [],
  photos: [],
  nextId: 3
};

const STORAGE = new Map();      // `${bucket}/${path}` → { buf, type, size }
const BUCKET = 'photos';

/* 故障注入（仅测试用）：POST /__fail?albumsPatch=1 打开，
   用来验证「照片已改名、相册改名失败」时服务端是否真的回滚。 */
const FAIL = { albumsPatch: false };

/* 模拟已执行 v6 迁移：albums 表始终带 5 个新列（缺省 null） */
const ALBUM_V6_COLS = ['cover_path', 'cover_type', 'background_path', 'background_type', 'updated_at'];
function withAlbumCols(rows) {
  return (rows || []).map((r) => {
    const o = Object.assign({}, r);
    ALBUM_V6_COLS.forEach((k) => { if (!(k in o)) o[k] = null; });
    return o;
  });
}

function parseFilters(search) {
  const out = [];
  for (const [k, v] of search.entries()) {
    if (['select', 'order', 'limit', 'offset', 'columns'].includes(k)) continue;
    const m = String(v).match(/^eq\.(.*)$/);
    if (m) { out.push([k, m[1]]); continue; }
    const mi = String(v).match(/^in\.\((.*)\)$/);
    if (mi) out.push([k, mi[1].split(',').map((x) => x.trim().replace(/^"|"$/g, ''))]);
  }
  return out;
}

function matchRows(rows, filters) {
  return rows.filter((r) => filters.every(([k, v]) => (
    Array.isArray(v) ? v.indexOf(String(r[k])) >= 0 : String(r[k]) === String(v)
  )));
}

function applyOrder(rows, orderParam) {
  if (!orderParam) return rows;
  const [field, dir] = String(orderParam).split('.');
  const asc = dir !== 'desc';
  return rows.slice().sort((a, b) => {
    const x = a[field], y = b[field];
    if (x === y) return 0;
    if (x == null) return asc ? -1 : 1;
    if (y == null) return asc ? 1 : -1;
    return (x > y ? 1 : -1) * (asc ? 1 : -1);
  });
}

const uid = () => (require('crypto').randomUUID ? require('crypto').randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));

function sendRaw(res, status, buf, type) {
  res.writeHead(status, { 'Content-Type': type || 'application/octet-stream', 'Cache-Control': 'no-store' });
  res.end(buf);
}

/* 签名：POST /storage/v1/object/sign/<bucket>            （批量 {expiresIn, paths}）
        POST /storage/v1/object/sign/<bucket>/<path>     （单个）
   返回的 signedURL 是相对路径，与真实 Supabase 一致，由 SDK 拼上 base URL。 */
function handleSign(req, res, p) {
  const rest = p.replace('/storage/v1/object/sign/', '');
  const seg = rest.split('/');
  const bucket = seg[0];
  const singlePath = seg.length > 1 ? decodeURIComponent(seg.slice(1).join('/')) : '';
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (_) {}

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

/* 存储对象：POST 上传 / DELETE 删除 / GET 回源 */
function handleStorage(req, res, p) {
  const rest = p.replace('/storage/v1/object/', '');
  const seg = rest.split('/');
  const bucket = seg[0];
  const objectPath = seg.length > 1 ? decodeURIComponent(seg.slice(1).join('/')) : '';

  if (req.method === 'POST' && objectPath) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const buf = Buffer.concat(chunks);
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
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (_) {}
      const prefixes = Array.isArray(body.prefixes) ? body.prefixes : (objectPath ? [objectPath] : []);
      prefixes.forEach((x) => STORAGE.delete(`${bucket}/${x}`));
      sendJSON(res, prefixes.map((x) => ({ name: x })), 200);
    });
    return;
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    // 私有桶行为：没有签名 token 就不给读（真 Supabase 返回 400/403）
    // service_role 直连（带 Authorization 头、走 download()）在真实环境可绕过 RLS，这里同样放行
    const token = new URL(req.url, 'http://localhost').searchParams.get('token');
    if (!token && !req.headers.authorization) return sendRaw(res, 400, Buffer.from('invalid signature'), 'text/plain');
    const hit = STORAGE.get(`${bucket}/${objectPath}`);
    if (!hit) return sendRaw(res, 404, Buffer.from('not found'), 'text/plain');
    return sendRaw(res, 200, hit.buf, hit.type);
  }

  return sendJSON(res, { error: 'unsupported' }, 400);
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = decodeURIComponent(u.pathname);

  // ---------- 极简 PostgREST ----------
  if (p.startsWith('/rest/v1/')) {
    const table = p.replace('/rest/v1/', '').split('/')[0];
    const filters = parseFilters(u.searchParams);
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = bodyText ? JSON.parse(bodyText) : null; } catch (_) { body = null; }

      const rows = DB[table] || [];
      const send = (obj, status = 200, extraHeaders = {}) => {
        res.writeHead(status, Object.assign({
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Range': `0-${Math.max(0, (Array.isArray(obj) ? obj.length : 1) - 1)}/*`
        }, extraHeaders));
        res.end(obj === null ? '' : JSON.stringify(obj));
      };

      if (req.method === 'GET') {
        const list = table in DB ? matchRows(rows, filters) : [];
        const out = applyOrder(list, u.searchParams.get('order'));
        return send(table === 'albums' ? withAlbumCols(out) : out);
      }
      if (req.method === 'POST') {
        if (!(table in DB)) return send([], 201);
        const items = Array.isArray(body) ? body : [body || {}];
        // 模拟唯一约束（albums.album_name / photos.photo_path），便于验证 409 分支
        const uniqField = table === 'albums' ? 'album_name' : table === 'photos' ? 'photo_path' : null;
        if (uniqField) {
          const dup = items.find((it) => DB[table].some((r) => r[uniqField] === it[uniqField]));
          if (dup) {
            return send({
              code: '23505',
              message: `duplicate key value violates unique constraint "${table}_${uniqField}_key"`,
              details: null
            }, 409);
          }
        }
        const added = items.map((it) => {
          const row = Object.assign(
            { id: table === 'tasks' ? DB.nextId++ : uid(), created_at: new Date().toISOString() },
            table === 'tasks' ? { completed: false } : {},
            it
          );
          DB[table].push(row);
          return row;
        });
        return send(table === 'albums' ? withAlbumCols(added) : added, 201);
      }
      if (req.method === 'PATCH') {
        if (!(table in DB)) return send([], 200);
        // 故障注入：只影响 albums 的更新，用于验证改名失败后的照片回滚
        if (table === 'albums' && FAIL.albumsPatch) {
          return send({ code: 'XX000', message: 'mock: injected albums patch failure' }, 500);
        }
        const target = matchRows(DB[table], filters);
        target.forEach((row) => Object.assign(row, body || {}));
        return send(table === 'albums' ? withAlbumCols(target) : target);
      }
      if (req.method === 'DELETE') {
        if (!(table in DB)) return send(null, 204);
        const target = matchRows(DB[table], filters);
        target.forEach((row) => {
          const i = DB[table].indexOf(row);
          if (i >= 0) DB[table].splice(i, 1);
        });
        return send(null, 204);
      }
      return send([], 200);
    });
    return;
  }

  // ---------- Storage 替身 ----------
  // 上传：POST /storage/v1/object/photos/<path>
  if (p.startsWith('/storage/v1/object/sign/') && req.method !== 'GET' && req.method !== 'HEAD') {
    return handleSign(req, res, p);
  }
  // 签名地址本身（GET）→ 直接回图片字节，模拟真实签名 URL 的下载行为
  if (p.startsWith('/storage/v1/object/sign/') && (req.method === 'GET' || req.method === 'HEAD')) {
    // 与真实 Supabase 一致：没有 token 的签名地址拒绝访问
    const tk = new URL(req.url, 'http://localhost').searchParams.get('token');
    if (!tk) return sendRaw(res, 400, Buffer.from('invalid signature'), 'text/plain');
    const rest = p.replace('/storage/v1/object/sign/', '').split('/');
    const b = rest[0];
    const key = decodeURIComponent(rest.slice(1).join('/'));
    const hit = STORAGE.get(`${b}/${key}`);
    if (!hit) return sendRaw(res, 404, Buffer.from('expired or not found'), 'text/plain');
    return sendRaw(res, 200, hit.buf, hit.type);
  }
  if (p.startsWith('/storage/v1/object/')) return handleStorage(req, res, p);

  // 测试用故障注入开关（只影响本地替身，不涉及产品代码）
  if (p === '/__fail') {
    FAIL.albumsPatch = u.searchParams.get('albumsPatch') === '1';
    return sendJSON(res, Object.assign({ ok: true }, FAIL));
  }
  if (p === '/__reset') {
    DB.albums.length = 0;
    DB.photos.length = 0;
    STORAGE.clear();
    return sendJSON(res, { ok: true });
  }

  if (p === '/__mock.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    return res.end(MOCK_JS);
  }
  if (p === '/__measure.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    return res.end(MEASURE_JS);
  }

  let file = p === '/' ? '/index.html' : p;
  const full = path.join(ROOT, file);
  if (!full.startsWith(ROOT)) { res.writeHead(403); return res.end('forbidden'); }

  fs.readFile(full, (e, buf) => {
    if (e) { res.writeHead(404); return res.end('not found'); }
    const ext = path.extname(full).toLowerCase();
    if (ext === '.html') {
      let html = buf.toString('utf8');
      let inject = '<script src="/__mock.js"></script>';
      if (u.searchParams.get('measure') === '1') inject += '\n<script src="/__measure.js"></script>';
      html = html.replace('<script src="app.js"></script>', inject + '\n<script src="app.js"></script>');
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
      return res.end(html);
    }
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(buf);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`mock 调试服务器已启动：http://127.0.0.1:${PORT}`);
  console.log('  ?measure=1  开启布局量测（结果写入 document.title）');
});
