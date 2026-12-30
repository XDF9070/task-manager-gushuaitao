// ============================================================
// 入口文件：统一访问密码 + 名册核验 + 用户管理 + 访问日志
//
// 默认行为与原来一致：只校验 SITE_PASSWORD。
// 设置 VISITOR_AUTH_ENABLED=1 后：
//   1. 学生和教师统称普通用户，使用「姓名 + 访问密码」登录（用户访问）；
//   2. 管理员使用「管理员姓名 + 密码」登录（管理员入口），
//      可进入「访问记录」和「用户管理」；
//   3. 管理员可在「用户管理」中新增、编辑、禁用、删除用户并重置密码；
//      为用户设置独立密码后，该用户改用独立密码登录。
//   4. 管理员身份 = 角色为 admin，或姓名在 ADMIN_VISITOR_NAMES 中。
//   5. 开放自助注册：名册内未激活身份凭姓名自助设置独立密码（scrypt 哈希），
//      角色始终由名册决定；若配置 REGISTRATION_CODE 则须同时提供注册码，
//      注册成功不自动登录。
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
const { hashPassword, verifyPassword, passwordProblem } = require('./password');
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

// 自助注册：名册内未激活身份可自助设置独立密码（角色只由名册决定）。
// REGISTRATION_CODE 为可选的服务端二次校验，只存在于环境变量，绝不返回浏览器：
//   · 未配置：仅凭名册姓名自助激活
//   · 已配置（至少 8 位）：姓名 + 注册码双校验
const REGISTRATION_CODE = (process.env.REGISTRATION_CODE || '').trim();
const REGISTRATION_CODE_REQUIRED = REGISTRATION_CODE.length >= 8;
const REGISTRATION_ENABLED = AUTH_ENABLED && VISITOR_AUTH_ENABLED;

// A+C 过渡期兼容开关：老名册账号尚未全部设置独立密码时，允许「未设独立密码」的账号
// 继续使用 SITE_PASSWORD 登录，同时开放自助注册；已设独立密码的账号永远只认独立密码。
// 待绝大多数账号激活后，在 Vercel 设 LEGACY_SITE_PASSWORD_FALLBACK=0 即可收紧，
// 无需再改代码或重新部署逻辑。
const LEGACY_SITE_PASSWORD_FALLBACK = String(process.env.LEGACY_SITE_PASSWORD_FALLBACK ?? '1').trim() !== '0';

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

// 注册接口独立限流，防止暴力尝试注册码或批量占用名册账号。
const REGISTER_MAX_FAIL = Number(process.env.REGISTER_MAX_FAIL) || 5;
const REGISTER_WINDOW_MS = (Number(process.env.REGISTER_WINDOW_MIN) || 10) * 60000;
const REGISTER_BLOCK_MS = (Number(process.env.REGISTER_BLOCK_MIN) || 15) * 60000;
const registerBuckets = new Map();

function registerBucketOf(key) {
  const b = registerBuckets.get(key);
  if (!b) return null;
  if (b.blockedUntil && b.blockedUntil > Date.now()) return b;
  if (Date.now() - b.firstAt > REGISTER_WINDOW_MS) {
    registerBuckets.delete(key);
    return null;
  }
  return b;
}

function registerBlockedRemainingMs(key) {
  const b = registerBucketOf(key);
  return b && b.blockedUntil && b.blockedUntil > Date.now() ? b.blockedUntil - Date.now() : 0;
}

function noteRegisterFailure(key) {
  const now = Date.now();
  let b = registerBucketOf(key);
  if (!b) {
    b = { count: 0, firstAt: now, blockedUntil: 0 };
    registerBuckets.set(key, b);
  }
  b.count += 1;
  if (b.count >= REGISTER_MAX_FAIL) {
    b.blockedUntil = now + REGISTER_BLOCK_MS;
    b.count = 0;
    b.firstAt = now;
  }
}

const registerBucketTimer = setInterval(() => {
  const now = Date.now();
  for (const [k, b] of registerBuckets) {
    const idle = now - b.firstAt > REGISTER_WINDOW_MS && (!b.blockedUntil || b.blockedUntil < now);
    if (idle) registerBuckets.delete(k);
  }
}, 60000);
if (registerBucketTimer.unref) registerBucketTimer.unref();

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
      if (data.role !== 'student' && data.role !== 'teacher' && data.role !== 'admin') return null;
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
  if (!(session && session.version === 2)) return false;
  // 角色为 admin（用户管理里设置）或姓名在 ADMIN_VISITOR_NAMES 白名单里
  if (session.role === 'admin') return true;
  return ADMIN_NAMES.has(session.name);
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
  if (err && err.code === 'NO_USER_MIGRATION') {
    return res.status(503).json({
      success: false,
      code: 'NO_USER_MIGRATION',
      message: '用户管理迁移尚未执行，请先执行 supabase/migration-v8-user-management.sql'
    });
  }
  if (err && err.code === 'DUPLICATE_NAME') {
    return res.status(409).json({
      success: false,
      code: 'DUPLICATE_NAME',
      message: '已存在同名用户，请换一个姓名'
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
  const entry = body.entry === 'admin' ? 'admin' : 'student';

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

  let visitor = null;

  if (VISITOR_AUTH_ENABLED) {
    try {
      visitor = await visitorStore.findEnabledByName(name);
    } catch (err) {
      return handleVisitorStoreError(res, err);
    }

    // 用户访问：学生、教师均可；管理员入口：仅管理员
    const roleOk = !!(visitor && (entry === 'admin'
      ? visitor.role === 'admin'
      : (visitor.role === 'student' || visitor.role === 'teacher')));

    // 已设独立密码的账号：只认独立密码（scrypt 校验），公共口令永不生效。
    // 未设独立密码的账号：过渡期回退到 SITE_PASSWORD；收紧后拒绝并提示设置密码。
    let passwordOk = false;
    if (roleOk && visitor.password_hash) {
      passwordOk = await verifyPassword(password, visitor.password_hash);
    } else if (roleOk && LEGACY_SITE_PASSWORD_FALLBACK) {
      passwordOk = checkSecret(password, SITE_PASSWORD);
    } else if (roleOk) {
      noteLoginFailure(key);
      await recordVisit(req, res, {
        event: 'access_denied',
        result: 'denied',
        path: '/login',
        name,
        visitor,
        role: visitor.role
      });
      return res.status(403).json({
        success: false,
        code: 'PASSWORD_NOT_SET',
        message: REGISTRATION_ENABLED
          ? '该账号尚未设置密码，请在登录页点击「注册」用姓名自助设置密码后再登录'
          : '该账号尚未设置独立密码，请联系管理员设置后再登录'
      });
    }

    if (!roleOk || !passwordOk) {
      noteLoginFailure(key);
      await recordVisit(req, res, {
        event: 'access_denied',
        result: 'denied',
        path: '/login',
        name,
        visitor: roleOk ? visitor : null,
        role: visitor && roleOk ? visitor.role : null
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
    if (visitor && visitor.id) await visitorStore.touchLastLogin(visitor.id);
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

// 自助注册：仅允许名册内尚未激活的身份自助设置独立密码。
//   · 若配置了 REGISTRATION_CODE，则须同时提供正确注册码
//   · 角色只从 visitor_roster 读取，绝不信任前端传来的 role / isAdmin
//   · 成功后不自动签发会话，提示用户返回登录页
app.post('/api/register', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!REGISTRATION_ENABLED) {
    return res.status(404).json({
      success: false,
      code: 'REGISTRATION_UNAVAILABLE',
      message: '当前未启用名册注册'
    });
  }
  if (!visitorStore.isConfigured()) {
    return res.status(503).json({
      success: false,
      code: 'VISITOR_AUTH_NOT_CONFIGURED',
      message: '服务端缺少 SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_KEY 配置'
    });
  }

  const key = clientKey(req);
  const wait = registerBlockedRemainingMs(key);
  if (wait > 0) {
    res.setHeader('Retry-After', String(Math.ceil(wait / 1000)));
    return res.status(429).json({
      success: false,
      code: 'TOO_MANY_ATTEMPTS',
      message: `尝试次数过多，请 ${Math.ceil(wait / 60000)} 分钟后再试`
    });
  }

  const body = req.body || {};
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const code = typeof body.registrationCode === 'string' ? body.registrationCode.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const confirm = body.confirmPassword === undefined ? password : body.confirmPassword;

  if (!name) {
    return res.status(400).json({ success: false, code: 'EMPTY_NAME', message: '请输入姓名' });
  }
  if (name.length > 40) {
    return res.status(400).json({ success: false, code: 'INVALID_NAME', message: '姓名格式不正确' });
  }
  if (REGISTRATION_CODE_REQUIRED && !code) {
    return res.status(400).json({ success: false, code: 'EMPTY_REGISTRATION_CODE', message: '请输入注册口令' });
  }
  if (!password) {
    return res.status(400).json({ success: false, code: 'EMPTY_PASSWORD', message: '请设置密码' });
  }
  if (password !== confirm) {
    return res.status(400).json({ success: false, code: 'PASSWORD_MISMATCH', message: '两次输入的密码不一致' });
  }
  const pErr = passwordProblem(password);
  if (pErr) {
    return res.status(400).json({ success: false, code: 'INVALID_PASSWORD', message: pErr });
  }

  if (REGISTRATION_CODE_REQUIRED && !checkSecret(code, REGISTRATION_CODE)) {
    noteRegisterFailure(key);
    await recordVisit(req, res, {
      event: 'access_denied', result: 'denied', path: '/api/register', name: '', role: null
    });
    return res.status(403).json({
      success: false,
      code: 'INVALID_REGISTRATION_CODE',
      message: '注册口令错误，请重新输入'
    });
  }

  let visitor = null;
  try {
    visitor = await visitorStore.findEnabledByName(name);
  } catch (err) {
    return handleVisitorStoreError(res, err);
  }
  if (!visitor) {
    noteRegisterFailure(key);
    await recordVisit(req, res, {
      event: 'access_denied', result: 'denied', path: '/api/register', name, role: null
    });
    return res.status(403).json({
      success: false,
      code: 'NAME_NOT_IN_ROSTER',
      message: '姓名不在注册名册中，请联系管理员'
    });
  }
  if (visitor.password_hash) {
    await recordVisit(req, res, {
      event: 'access_denied', result: 'denied', path: '/api/register', name, visitor, role: visitor.role
    });
    return res.status(409).json({
      success: false,
      code: 'ALREADY_REGISTERED',
      message: '该账号已经注册，请直接登录或联系管理员重置密码'
    });
  }
  // 管理员身份由系统初始化或管理员分配，不开放自助注册；
  // 学生/教师角色一律以名册为准，前端传 role 无效。
  if (visitor.role === 'admin') {
    await recordVisit(req, res, {
      event: 'access_denied', result: 'denied', path: '/api/register', name, visitor, role: visitor.role
    });
    return res.status(403).json({
      success: false,
      code: 'ROLE_NOT_REGISTERABLE',
      message: '管理员账号请联系系统管理员设置密码'
    });
  }

  const passwordHash = await hashPassword(password);
  let activated = null;
  try {
    activated = await visitorStore.activateWithPassword(name, passwordHash);
  } catch (err) {
    return handleVisitorStoreError(res, err);
  }
  if (!activated) {
    return res.status(409).json({
      success: false,
      code: 'ALREADY_REGISTERED',
      message: '该账号已经注册，请直接登录或联系管理员重置密码'
    });
  }

  registerBuckets.delete(key);
  await recordVisit(req, res, {
    event: 'user_updated', result: 'success', path: '/api/register', name, visitor: activated, role: activated.role
  });
  return res.json({
    success: true,
    code: 'REGISTERED',
    message: '注册成功，请返回登录页登录'
  });
});

// ------------------------------------------------------------
// Realtime Presence 公共配置（伴学空间 · 云自习室同桌计时）
// 只下发 anon / publishable key（设计上可公开），service_role 永不离开服务端。
// 未配置公共密钥时不报错：前端自动降级为本地单人计时。
// ------------------------------------------------------------
const REALTIME_URL = (process.env.SUPABASE_URL || 'https://kjbykpzbgypwnactmnos.supabase.co').trim().replace(/\/+$/, '');
const REALTIME_ANON_KEY = (() => {
  const anon = (process.env.SUPABASE_ANON_KEY || '').trim();
  const svc = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!anon || !/^https?:\/\//i.test(REALTIME_URL)) return '';
  if (svc && anon === svc) return '';
  return anon;
})();

// 服务端探针：验证部署环境里的公共密钥是否真的被 Supabase 接受（只暴露布尔值，不泄露密钥）
let rtKeyProbe = { at: 0, valid: null };
async function probeRealtimeKey() {
  if (!REALTIME_ANON_KEY) return null;
  if (Date.now() - rtKeyProbe.at < 5 * 60 * 1000) return rtKeyProbe.valid;
  rtKeyProbe.at = Date.now();
  try {
    const r = await fetch(REALTIME_URL + '/auth/v1/settings', { headers: { apikey: REALTIME_ANON_KEY } });
    rtKeyProbe.valid = !!r.ok;
  } catch (_) {
    rtKeyProbe.valid = null;
  }
  return rtKeyProbe.valid;
}

app.get('/api/realtime/config', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const session = getSession(req);
    const user = session && session.version === 2 && session.name
      ? {
          id: session.rosterId || ('u_' + crypto.createHash('sha256').update(session.name).digest('hex').slice(0, 12)),
          name: session.name
        }
      : null;
    const enabled = !!(user && REALTIME_ANON_KEY);
    const keyValid = await probeRealtimeKey();
    res.json({
      success: true,
      authenticated: !!user,
      realtimeConfigured: !!REALTIME_ANON_KEY,
      realtimeKey: { configured: !!REALTIME_ANON_KEY, length: REALTIME_ANON_KEY.length, valid: keyValid },
      user,
      realtime: enabled
        ? { enabled: true, url: REALTIME_URL, anonKey: REALTIME_ANON_KEY }
        : { enabled: false, url: '', anonKey: '', reason: !user ? 'NOT_LOGGED_IN' : 'PUBLIC_KEY_MISSING' }
    });
  } catch (err) {
    res.status(500).json({ success: false, code: 'REALTIME_CONFIG_ERROR', message: '读取实时配置失败' });
  }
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
    isAdmin: isAdminRequest(req),
    registrationEnabled: REGISTRATION_ENABLED,
    registrationCodeRequired: REGISTRATION_CODE_REQUIRED,
    legacyPasswordFallback: LEGACY_SITE_PASSWORD_FALLBACK
  });
});

// 除白名单外，页面跳登录页、接口返回 401。
const AUTH_WHITELIST = new Set([
  '/login', '/login.html', '/api/login', '/api/logout', '/api/register', '/api/auth/status'
]);
// 公开静态资源（图标/样式/脚本/字体）不参与登录拦截：
// 登录页本身需要这些文件才能正常渲染，favicon 也会由浏览器在未登录时请求。
const PUBLIC_STATIC_RE = /\.(png|jpe?g|gif|webp|svg|ico|css|js|woff2?|ttf|map)$/i;
app.use((req, res, next) => {
  if (!AUTH_ENABLED) return next();
  if (AUTH_WHITELIST.has(req.path)) return next();
  if (PUBLIC_STATIC_RE.test(req.path)) return next();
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

// 把已通过鉴权的登录身份挂到 req.auth，供后续业务接口按用户隔离数据。
//   · 名册模式（v2 会话）才有 rosterId / role / isAdmin
//   · 旧的单密码模式（v1 会话）或未登录时为 null，业务层保持原有的共享行为
app.use((req, res, next) => {
  if (!AUTH_ENABLED) { req.auth = null; return next(); }
  const session = getSession(req);
  if (session && session.version === 2 && session.rosterId) {
    req.auth = {
      rosterId: session.rosterId,
      name: session.name || '',
      role: session.role || '',
      isAdmin: isAdminRequest(req)
    };
  } else {
    req.auth = null;
  }
  next();
});

function requireAdmin(req, res, next) {
  if (!isAdminRequest(req)) {
    return res.status(403).json({
      success: false,
      code: 'ADMIN_REQUIRED',
      message: '只有站点管理员可以执行该操作'
    });
  }
  next();
}

app.get(['/admin/visits', '/admin-visits.html'], requireAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  recordVisit(req, res, { event: 'page_view', result: 'success', path: '/admin/visits' });
  res.sendFile(path.join(__dirname, 'public', 'admin-visits.html'));
});

app.get(['/admin/users', '/admin-users.html'], requireAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  recordVisit(req, res, { event: 'page_view', result: 'success', path: '/admin/users' });
  res.sendFile(path.join(__dirname, 'public', 'admin-users.html'));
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

// ============================================================
// 用户管理（仅管理员）
//   GET    /api/admin/users        用户列表（可按姓名/角色/状态筛选）
//   POST   /api/admin/users        新增用户
//   PATCH  /api/admin/users/:id    编辑用户 / 改角色 / 启用禁用 / 重置密码
//   DELETE /api/admin/users/:id    删除用户
// ============================================================

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLE_SET = new Set(visitorStore.ROLES);
const DEFAULT_CLASS_NAME = '软件工程（专升本）2602班';

function cleanText(value, maxLen) {
  return typeof value === 'string' ? value.trim().slice(0, maxLen) : '';
}

function nameProblem(name) {
  if (!name) return '请输入姓名';
  if (name.length > 40) return '姓名不能超过 40 个字';
  if (/[\u0000-\u001f\u007f]/.test(name)) return '姓名包含非法字符';
  return '';
}

function adminSession(req) {
  const session = getSession(req);
  return {
    rosterId: (session && session.rosterId) || null,
    name: (session && session.name) || ''
  };
}

async function logUserAction(req, res, details) {
  try {
    await recordVisit(req, res, {
      event: details.event,
      result: 'success',
      path: details.path || '/admin/users',
      name: details.targetName,
      role: details.targetRole,
      visitorId: details.targetId || null
    });
  } catch (_) {
    // 审计日志写入失败不影响用户管理操作本身
  }
}

app.get('/api/admin/users', requireAdmin, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const items = await visitorStore.listUsers();
    const q = cleanText(req.query.q, 40).toLowerCase();
    const role = cleanText(req.query.role, 12);
    const status = cleanText(req.query.status, 12);

    const roleRank = { admin: 0, teacher: 1, student: 2 };
    let filtered = items.filter((u) => {
      if (q && !String(u.name).toLowerCase().includes(q)) return false;
      if (ROLE_SET.has(role) && u.role !== role) return false;
      if (status === 'enabled' && !u.enabled) return false;
      if (status === 'disabled' && u.enabled) return false;
      return true;
    });
    filtered.sort((a, b) => (roleRank[a.role] - roleRank[b.role])
      || String(a.name).localeCompare(String(b.name), 'zh-CN'));

    const counts = {
      total: items.length,
      enabled: items.filter((u) => u.enabled).length,
      disabled: items.filter((u) => !u.enabled).length,
      admin: items.filter((u) => u.role === 'admin').length,
      teacher: items.filter((u) => u.role === 'teacher').length,
      student: items.filter((u) => u.role === 'student').length
    };
    const me = adminSession(req);
    res.json({ success: true, data: { items: filtered, counts, me: { id: me.rosterId, name: me.name } } });
  } catch (err) {
    handleVisitorStoreError(res, err);
  }
});

app.post('/api/admin/users', requireAdmin, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const body = req.body || {};
  const name = cleanText(body.name, 41);
  const role = typeof body.role === 'string' && ROLE_SET.has(body.role) ? body.role : '';
  const className = cleanText(body.className, 61) || DEFAULT_CLASS_NAME;
  const enabled = body.enabled !== false;

  const nErr = nameProblem(name);
  if (nErr) return res.status(400).json({ success: false, code: 'INVALID_NAME', message: nErr });
  if (!role) return res.status(400).json({ success: false, code: 'INVALID_ROLE', message: '请选择正确的角色（学生 / 教师 / 管理员）' });
  if (className.length > 60) return res.status(400).json({ success: false, code: 'INVALID_CLASS', message: '班级名称不能超过 60 个字' });

  // 过渡期允许新建用户留空初始密码（可用公共口令登录或自行注册设密码）；
  // 收紧后必须填写初始密码，避免产生无法登录的账号。
  let passwordHash = null;
  if (typeof body.password === 'string' && body.password !== '') {
    const pErr = passwordProblem(body.password);
    if (pErr) return res.status(400).json({ success: false, code: 'INVALID_PASSWORD', message: pErr });
    passwordHash = await hashPassword(body.password);
  } else if (!LEGACY_SITE_PASSWORD_FALLBACK) {
    return res.status(400).json({
      success: false,
      code: 'PASSWORD_REQUIRED',
      message: '请为新用户设置初始密码（至少 6 位），该账号将无法使用公共口令登录'
    });
  }

  try {
    const user = await visitorStore.createUser({ name, role, className, enabled, passwordHash });
    await logUserAction(req, res, {
      event: 'user_created', targetName: user.name, targetRole: user.role, targetId: user.id,
      path: `/admin/users/new/${encodeURIComponent(user.name)}`
    });
    res.status(201).json({ success: true, data: user });
  } catch (err) {
    handleVisitorStoreError(res, err);
  }
});

app.patch('/api/admin/users/:id', requireAdmin, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const id = String(req.params.id || '');
  if (!UUID_RE.test(id)) return res.status(400).json({ success: false, code: 'INVALID_ID', message: '用户编号不正确' });

  const body = req.body || {};
  const me = adminSession(req);
  const isSelf = !!(me.rosterId && me.rosterId === id);

  let target;
  try {
    target = await visitorStore.findUserById(id);
  } catch (err) {
    return handleVisitorStoreError(res, err);
  }
  if (!target) return res.status(404).json({ success: false, code: 'USER_NOT_FOUND', message: '用户不存在或已被删除' });

  const patch = {};
  if (body.name !== undefined) {
    const name = cleanText(body.name, 41);
    const nErr = nameProblem(name);
    if (nErr) return res.status(400).json({ success: false, code: 'INVALID_NAME', message: nErr });
    if (isSelf && name !== target.name) {
      return res.status(400).json({ success: false, code: 'CANNOT_RENAME_SELF', message: '不能修改自己的姓名，请用其他管理员账号操作' });
    }
    if (name !== target.name) patch.name = name;
  }
  if (body.role !== undefined) {
    if (typeof body.role !== 'string' || !ROLE_SET.has(body.role)) {
      return res.status(400).json({ success: false, code: 'INVALID_ROLE', message: '请选择正确的角色（学生 / 教师 / 管理员）' });
    }
    if (isSelf && body.role !== target.role) {
      return res.status(400).json({ success: false, code: 'CANNOT_CHANGE_OWN_ROLE', message: '不能修改自己的角色，避免失去管理员权限' });
    }
    if (body.role !== target.role) patch.role = body.role;
  }
  if (body.className !== undefined) {
    const className = cleanText(body.className, 61);
    if (className.length > 60) return res.status(400).json({ success: false, code: 'INVALID_CLASS', message: '班级名称不能超过 60 个字' });
    if (className !== (target.class_name || '')) patch.className = className;
  }
  if (body.enabled !== undefined) {
    const enabled = body.enabled !== false;
    if (isSelf && !enabled) {
      return res.status(400).json({ success: false, code: 'CANNOT_DISABLE_SELF', message: '不能禁用当前登录的管理员账号' });
    }
    if (enabled !== (target.enabled !== false)) patch.enabled = enabled;
  }
  if (typeof body.password === 'string' && body.password !== '') {
    const pErr = passwordProblem(body.password);
    if (pErr) return res.status(400).json({ success: false, code: 'INVALID_PASSWORD', message: pErr });
    patch.passwordHash = await hashPassword(body.password);
  } else if (body.clearPassword === true) {
    patch.passwordHash = null;
  }

  if (!Object.keys(patch).length) {
    return res.status(400).json({ success: false, code: 'NO_CHANGES', message: '没有需要保存的修改' });
  }

  try {
    const user = await visitorStore.updateUser(id, patch);
    const changed = [];
    if (patch.name !== undefined) changed.push('name');
    if (patch.role !== undefined) changed.push('role');
    if (patch.enabled !== undefined) changed.push('enabled');
    if (patch.className !== undefined) changed.push('className');
    if (patch.passwordHash !== undefined) changed.push('password');
    await logUserAction(req, res, {
      event: 'user_updated', targetName: user.name, targetRole: user.role, targetId: user.id,
      path: `/admin/users/${encodeURIComponent(user.name)}/${changed.join(',') || 'update'}`
    });
    res.json({ success: true, data: user });
  } catch (err) {
    handleVisitorStoreError(res, err);
  }
});

app.delete('/api/admin/users/:id', requireAdmin, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const id = String(req.params.id || '');
  if (!UUID_RE.test(id)) return res.status(400).json({ success: false, code: 'INVALID_ID', message: '用户编号不正确' });

  const me = adminSession(req);
  if (me.rosterId && me.rosterId === id) {
    return res.status(400).json({ success: false, code: 'CANNOT_DELETE_SELF', message: '不能删除当前登录的管理员账号' });
  }

  let target;
  try {
    target = await visitorStore.findUserById(id);
  } catch (err) {
    return handleVisitorStoreError(res, err);
  }
  if (!target) return res.status(404).json({ success: false, code: 'USER_NOT_FOUND', message: '用户不存在或已被删除' });

  try {
    await visitorStore.deleteUser(id);
    await logUserAction(req, res, {
      event: 'user_deleted', targetName: target.name, targetRole: target.role, targetId: null,
      path: `/admin/users/${encodeURIComponent(target.name)}/delete`
    });
    res.json({ success: true });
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

// 伴学空间：学习晒图 / 树洞对讲机（真实持久化 + 私有 Storage）
app.use('/api/buddy', require('./routes/buddy-space'));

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
