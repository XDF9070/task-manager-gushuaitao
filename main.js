// ============================================================
// 入口文件：统一访问密码 + 可选名册核验 + 访问日志
//
// 默认行为与原来一致：只校验 SITE_PASSWORD。
// 设置 VISITOR_AUTH_ENABLED=1 后：
//   1. 学生使用「姓名 + SITE_PASSWORD」登录；
//   2. 教师使用「教师姓名 + TEACHER_PASSWORD」登录；
//   3. 服务端签发带访客身份的签名 Cookie，并记录访问日志；
//   4. ADMIN_VISITOR_NAMES 中的姓名可查看访问记录。
//
// 原有 server.js、任务表、用户设置和相册业务不需要改动。
// ============================================================

const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// 本地开发读取 .env.local；Vercel 使用平台环境变量。
if (!process.env.VERCEL) {
  try {
    require('dotenv').config({ path: path.join(__dirname, '.env.local') });
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') {
      console.warn('⚠️  未安装 dotenv，.env.local 不会被自动加载（npm i dotenv）');
    } else {
      console.warn('⚠️  .env.local 加载失败：' + err.message);
    }
  }
}

const visitorStore = require('./visitor-store');
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', resolveTrustProxy());
app.use(express.json({ limit: '4mb' }));

function resolveTrustProxy() {
  // 数字表示可信代理跳数；本地默认不信任 X-Forwarded-For。
  // 不要设置为 true，否则客户端可伪造来源 IP 绕过限流。
  const raw = (process.env.TRUST_PROXY || '').trim();
  if (raw) {
    if (/^\d+$/.test(raw)) return Number(raw);
    if (raw === 'false' || raw === '0') return false;
    return raw;
  }
  return process.env.VERCEL ? 1 : false;
}

const TRUST_PROXY = resolveTrustProxy();
const SITE_PASSWORD = (process.env.SITE_PASSWORD || '').trim();
const TEACHER_PASSWORD_CONFIGURED = !!(process.env.TEACHER_PASSWORD || '').trim();
const TEACHER_PASSWORD = (process.env.TEACHER_PASSWORD || SITE_PASSWORD).trim();
const AUTH_ENABLED = SITE_PASSWORD.length > 0;
const VISITOR_AUTH_ENABLED = AUTH_ENABLED && visitorStore.isEnabled();

const IS_PRODUCTION = process.env.VERCEL_ENV === 'production'
  || (process.env.NODE_ENV === 'production' && !process.env.VERCEL);
const AUTH_REQUIRED_BUT_MISSING = IS_PRODUCTION
  && !AUTH_ENABLED
  && process.env.ALLOW_PUBLIC_SITE !== '1';

const SESSION_SECRET_CONFIGURED = !!(process.env.SESSION_SECRET || '').trim();
const SESSION_SECRET = (process.env.SESSION_SECRET || crypto
  .createHash('sha256')
  .update('task-manager-gushuaitao|' + SITE_PASSWORD)
  .digest('hex')).trim();

const ADMIN_NAMES = new Set(
  (process.env.ADMIN_VISITOR_NAMES || '顾帅涛')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
);

const COOKIE_NAME = 'tm_session';
const ANON_COOKIE_NAME = 'tm_visitor';
const SESSION_TTL_MS = Math.max(10, Number(process.env.SESSION_TTL_HOURS) || 168) * 3600 * 1000;
const ANON_TTL_SECONDS = 365 * 24 * 3600;

// 登录失败限流：默认 10 分钟内错 5 次，锁 15 分钟。
const LOGIN_MAX_FAIL = Number(process.env.LOGIN_MAX_FAIL) || 5;
const LOGIN_WINDOW_MS = (Number(process.env.LOGIN_WINDOW_MIN) || 10) * 60000;
const LOGIN_BLOCK_MS = (Number(process.env.LOGIN_BLOCK_MIN) || 15) * 60000;
const loginBuckets = new Map();

function clientKey(req) {
  // 只信任 Express 按 trust proxy 解析出的地址，不直接读取可伪造的 XFF。
  const ip = req.ip || (req.socket && req.socket.remoteAddress) || '';
  return String(ip).replace(/^::ffff:/, '').trim() || 'unknown';
}

function bucketOf(key) {
  const b = loginBuckets.get(key);
  if (!b) return null;
  if (b.blockedUntil && b.blockedUntil > Date.now()) return b;
  if (Date.now() - b.firstAt > LOGIN_WINDOW_MS) {
    loginBuckets.delete(key);
    return null;
  }
  return b;
}

function blockedRemainingMs(key) {
  const b = bucketOf(key);
  return b && b.blockedUntil && b.blockedUntil > Date.now() ? b.blockedUntil - Date.now() : 0;
}

function noteLoginFailure(key) {
  const now = Date.now();
  let b = bucketOf(key);
  if (!b) {
    b = { count: 0, firstAt: now, blockedUntil: 0 };
    loginBuckets.set(key, b);
  }
  b.count += 1;
  if (b.count >= LOGIN_MAX_FAIL) {
    b.blockedUntil = now + LOGIN_BLOCK_MS;
    b.count = 0;
    b.firstAt = now;
  }
}

const bucketTimer = setInterval(() => {
  const now = Date.now();
  for (const [k, b] of loginBuckets) {
    const idle = now - b.firstAt > LOGIN_WINDOW_MS && (!b.blockedUntil || b.blockedUntil < now);
    if (idle) loginBuckets.delete(k);
  }
}, 60000);
if (bucketTimer.unref) bucketTimer.unref();

function safeEqualStr(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function checkSecret(input, expected) {
  // 先哈希再比较，避免长度与内容泄露的时序差异。
  const a = crypto.createHash('sha256').update(String(input)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function hmac(data) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
}

function issueToken(visitor) {
  const expiresAt = Date.now() + SESSION_TTL_MS;
  if (!visitor) {
    // 兼容原来的纯密码登录模式。
    const payload = `v1.${expiresAt}`;
    return `${payload}.${hmac(payload)}`;
  }

  const encoded = Buffer.from(JSON.stringify({
    name: visitor.name,
    role: visitor.role,
    rosterId: visitor.id
  })).toString('base64url');
  const payload = `v2.${expiresAt}.${encoded}`;
  return `${payload}.${hmac(payload)}`;
}

function verifyToken(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');

  if (parts.length === 3 && parts[0] === 'v1') {
    const exp = Number(parts[1]);
    if (!Number.isFinite(exp) || exp <= Date.now()) return null;
    if (!safeEqualStr(parts[2], hmac(`v1.${parts[1]}`))) return null;
    return { version: 1, expiresAt: exp, name: '', role: '', rosterId: null };
  }

  if (parts.length === 4 && parts[0] === 'v2') {
    const exp = Number(parts[1]);
    if (!Number.isFinite(exp) || exp <= Date.now()) return null;
    if (!safeEqualStr(parts[3], hmac(`v2.${parts[1]}.${parts[2]}`))) return null;
    try {
      const data = JSON.parse(Buffer.from(parts[2], 'base64url').toString('utf8'));
      if (!data || typeof data.name !== 'string' || !data.name) return null;
      if (data.role !== 'student' && data.role !== 'teacher') return null;
      return {
        version: 2,
        expiresAt: exp,
        name: data.name.slice(0, 40),
        role: data.role,
        rosterId: typeof data.rosterId === 'string' ? data.rosterId : null
      };
    } catch (_) {
      return null;
    }
  }

  return null;
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  raw.split(';').forEach((piece) => {
    const i = piece.indexOf('=');
    if (i < 0) return;
    const k = piece.slice(0, i).trim();
    if (!k || k in out) return;
    let v = piece.slice(i + 1).trim();
    try { v = decodeURIComponent(v); } catch (_) { /* 保持原值 */ }
    out[k] = v;
  });
  return out;
}

function isHttps(req) {
  if (req.secure) return true;
  if (TRUST_PROXY === false) return false;
  return String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

function getSession(req) {
  if (!AUTH_ENABLED) return { version: 0, name: '', role: '', rosterId: null };
  return verifyToken(parseCookies(req)[COOKIE_NAME]);
}

function isAuthenticated(req) {
  if (!AUTH_ENABLED) return true;
  if (VISITOR_AUTH_ENABLED && !SESSION_SECRET_CONFIGURED) return false;
  const session = getSession(req);
  if (!session) return false;
  // 名册模式只接受带访客身份的 v2 会话，旧纯密码会话必须重新登录。
  return !VISITOR_AUTH_ENABLED || session.version === 2;
}

function isAdminRequest(req) {
  if (!VISITOR_AUTH_ENABLED || !SESSION_SECRET_CONFIGURED) return false;
  const session = getSession(req);
  return !!(session && session.version === 2 && ADMIN_NAMES.has(session.name));
}

function publicVisitor(session) {
  if (!session || session.version !== 2) return null;
  return { name: session.name, role: session.role };
}

function appendCookie(req, res, value) {
  const parts = [value, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (isHttps(req)) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

function setSessionCookie(req, res, visitor) {
  appendCookie(req, res,
    `${COOKIE_NAME}=${encodeURIComponent(issueToken(visitor))}; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`);
}

function clearSessionCookie(req, res) {
  appendCookie(req, res, `${COOKIE_NAME}=; Max-Age=0`);
}

function ensureAnonymousId(req, res) {
  const existing = parseCookies(req)[ANON_COOKIE_NAME];
  if (existing && /^[a-zA-Z0-9-]{16,64}$/.test(existing)) return existing;
  const id = crypto.randomUUID();
  appendCookie(req, res, `${ANON_COOKIE_NAME}=${id}; Max-Age=${ANON_TTL_SECONDS}`);
  return id;
}

async function recordVisit(req, res, details) {
  if (!VISITOR_AUTH_ENABLED) return;
  const session = getSession(req);
  const visitor = details.visitor || null;
  const name = details.name !== undefined
    ? details.name
    : (session && session.name) || '';

  try {
    await visitorStore.recordVisit({
      visitorId: visitor ? visitor.id : (session && session.rosterId) || null,
      name: String(name || '').slice(0, 40),
      role: details.role || (visitor && visitor.role) || (session && session.role) || null,
      event: details.event,
      result: details.result,
      path: details.path || req.path,
      anonymousId: ensureAnonymousId(req, res),
      userAgent: String(req.headers['user-agent'] || '').slice(0, 500),
      ipHash: crypto.createHmac('sha256', SESSION_SECRET).update(clientKey(req)).digest('hex')
    });
  } catch (err) {
    // 日志异常不能阻断正常访问；服务端保留错误供排查。
    console.error('[visitor-access] 写入访问日志失败：', err && err.message);
  }
}

function handleVisitorStoreError(res, err) {
  if (err && err.code === 'NO_VISITOR_MIGRATION') {
    return res.status(503).json({
      success: false,
      code: 'NO_VISITOR_MIGRATION',
      message: '名册功能尚未初始化，请先执行 supabase/migration-v7-visitor-access.sql'
    });
  }
  console.error('[visitor-access] 数据库操作失败：', err && err.message);
  return res.status(503).json({
    success: false,
    code: 'VISITOR_STORE_UNAVAILABLE',
    message: '名册服务暂时不可用，请稍后重试或联系管理员'
  });
}

// 生产环境未配置访问密码时拒绝服务，避免整站裸奔。
if (AUTH_REQUIRED_BUT_MISSING) {
  app.use((req, res) => {
    if (req.path.startsWith('/api/')) {
      return res.status(503).json({
        success: false,
        code: 'AUTH_NOT_CONFIGURED',
        message: '服务端未配置 SITE_PASSWORD，已按安全策略拒绝服务'
      });
    }
    res.status(503).type('text/plain; charset=utf-8')
      .send('服务端未配置 SITE_PASSWORD，已按安全策略拒绝服务。请联系管理员配置后重新部署。');
  });
}

// 登录页：未开启名册功能时仍显示原来的纯密码表单。
app.get(['/login', '/login.html'], (req, res) => {
  if (!AUTH_ENABLED || isAuthenticated(req)) return res.redirect(302, '/');
  res.setHeader('Cache-Control', 'no-store');
  recordVisit(req, res, { event: 'page_view', result: 'success', path: '/login', name: '' });
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.post('/api/login', async (req, res) => {
  if (!AUTH_ENABLED) {
    return res.json({ success: true, auth: false, message: '未启用密码保护' });
  }

  const key = clientKey(req);
  const wait = blockedRemainingMs(key);
  if (wait > 0) {
    res.setHeader('Retry-After', String(Math.ceil(wait / 1000)));
    return res.status(429).json({
      success: false,
      code: 'TOO_MANY_ATTEMPTS',
      message: `尝试次数过多，请 ${Math.ceil(wait / 60000)} 分钟后再试`
    });
  }

  const body = req.body || {};
  const password = typeof body.password === 'string' ? body.password : '';
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const entry = body.entry === 'teacher' ? 'teacher' : 'student';

  if (!password) {
    return res.status(400).json({ success: false, code: 'EMPTY_PASSWORD', message: '请输入访问密码' });
  }
  if (VISITOR_AUTH_ENABLED && !name) {
    return res.status(400).json({ success: false, code: 'EMPTY_NAME', message: '请输入姓名' });
  }
  if (VISITOR_AUTH_ENABLED && !visitorStore.isConfigured()) {
    return res.status(503).json({
      success: false,
      code: 'VISITOR_AUTH_NOT_CONFIGURED',
      message: '服务端缺少 SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_KEY 配置'
    });
  }
  if (VISITOR_AUTH_ENABLED && !SESSION_SECRET_CONFIGURED) {
    return res.status(503).json({
      success: false,
      code: 'VISITOR_SESSION_NOT_CONFIGURED',
      message: '名册模式必须配置独立的 SESSION_SECRET，不能使用访问密码派生密钥'
    });
  }
  if (VISITOR_AUTH_ENABLED && entry === 'teacher' && !TEACHER_PASSWORD_CONFIGURED) {
    return res.status(503).json({
      success: false,
      code: 'TEACHER_PASSWORD_NOT_CONFIGURED',
      message: '教师入口尚未配置独立的 TEACHER_PASSWORD'
    });
  }

  let visitor = null;

  if (VISITOR_AUTH_ENABLED) {
    try {
      visitor = await visitorStore.findEnabledByName(name);
    } catch (err) {
      return handleVisitorStoreError(res, err);
    }

    const expectedPassword = entry === 'teacher' ? TEACHER_PASSWORD : SITE_PASSWORD;
    const passwordOk = checkSecret(password, expectedPassword);
    const visitorOk = !!(visitor && visitor.role === entry);

    if (!passwordOk || !visitorOk) {
      noteLoginFailure(key);
      await recordVisit(req, res, {
        event: 'access_denied',
        result: 'denied',
        path: '/login',
        name,
        visitor: visitorOk ? visitor : null,
        role: visitor && visitor.role
      });
      return res.status(401).json({
        success: false,
        code: 'VISITOR_LOGIN_FAILED',
        message: '姓名或访问密码不正确，请检查后重新输入'
      });
    }
  } else if (!checkSecret(password, SITE_PASSWORD)) {
    noteLoginFailure(key);
    return res.status(401).json({
      success: false,
      code: 'WRONG_PASSWORD',
      message: '密码错误，请重新输入'
    });
  }

  loginBuckets.delete(key);
  setSessionCookie(req, res, visitor);
  if (VISITOR_AUTH_ENABLED) {
    await recordVisit(req, res, {
      event: 'access_granted',
      result: 'success',
      path: '/login',
      name: visitor.name,
      visitor
    });
  }
  res.json({
    success: true,
    visitor: visitor ? { name: visitor.name, role: visitor.role } : null
  });
});

app.post('/api/logout', (req, res) => {
  clearSessionCookie(req, res);
  res.json({ success: true });
});

app.get('/api/auth/status', (req, res) => {
  const session = getSession(req);
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    success: true,
    authEnabled: AUTH_ENABLED,
    visitorAuthEnabled: VISITOR_AUTH_ENABLED,
    authenticated: isAuthenticated(req),
    visitor: publicVisitor(session),
    isAdmin: isAdminRequest(req)
  });
});

// 除白名单外，页面跳登录页、接口返回 401。
const AUTH_WHITELIST = new Set(['/login', '/login.html', '/api/login', '/api/logout', '/api/auth/status']);
app.use((req, res, next) => {
  if (!AUTH_ENABLED) return next();
  if (AUTH_WHITELIST.has(req.path)) return next();
  if (isAuthenticated(req)) return next();

  if (req.path.startsWith('/api/')) {
    return res.status(401).json({
      success: false,
      code: 'UNAUTHORIZED',
      message: '未登录或登录已过期，请重新登录'
    });
  }
  if (req.method === 'GET' || req.method === 'HEAD') return res.redirect(302, '/login');
  return res.status(401).send('未登录');
});

function requireAdmin(req, res, next) {
  if (!isAdminRequest(req)) {
    return res.status(403).json({
      success: false,
      code: 'ADMIN_REQUIRED',
      message: '只有站点管理员可以查看访问记录'
    });
  }
  next();
}

app.get(['/admin/visits', '/admin-visits.html'], requireAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  recordVisit(req, res, { event: 'page_view', result: 'success', path: '/admin/visits' });
  res.sendFile(path.join(__dirname, 'public', 'admin-visits.html'));
});

app.get('/api/admin/visits', requireAdmin, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const items = await visitorStore.listVisits({
      limit: req.query.limit,
      name: typeof req.query.name === 'string' ? req.query.name.trim() : '',
      result: typeof req.query.result === 'string' ? req.query.result.trim() : ''
    });
    res.json({ success: true, data: { items } });
  } catch (err) {
    handleVisitorStoreError(res, err);
  }
});

// 首页注入退出登录、管理员入口、每日文案与背景脚本，原 index.html 不改。
app.get(['/', '/index.html'], (req, res, next) => {
  fs.readFile(path.join(__dirname, 'public', 'index.html'), 'utf8', (err, html) => {
    if (err) return next(err);
    if (AUTH_ENABLED && html.indexOf('auth-ui.js') === -1) {
      html = html.replace('</body>', '  <script src="/auth-ui.js"></script>\n</body>');
    }
    recordVisit(req, res, { event: 'page_view', result: 'success', path: '/' });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(html);
  });
});

// 原有用户设置与业务应用保持不动。
app.use(require('./routes/user-settings'));
app.use(require('./server'));

const PORT = process.env.PORT || 3000;
if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`✅ 任务管理系统已启动：http://localhost:${PORT}`);
    console.log(`🔧 trust proxy = ${JSON.stringify(TRUST_PROXY)}`);
    if (AUTH_REQUIRED_BUT_MISSING) {
      console.log('⛔ 生产环境未配置 SITE_PASSWORD：已拒绝服务');
    } else if (VISITOR_AUTH_ENABLED) {
      console.log('🪪 已启用名册核验与访问日志');
    } else {
      console.log(AUTH_ENABLED ? '🔒 已启用统一密码登录' : '🔓 当前为开发环境，未启用密码保护');
    }
  });
}

module.exports = app;
