// ============================================================
// 入口文件：全站统一密码登录（SITE_PASSWORD）
//
// 做法：在原有 Express 应用前面套一层「登录门卫」
//   main.js（本文件，只做鉴权）
//     └── server.js（原有任务管理业务，一个字没改）
//
// 为什么这样拆：
//   1. 不改动 server.js 的任何一行业务代码，风险最低
//   2. 密码只从 Vercel 环境变量读，前端与仓库里都没有明文
//   3. 登录态用「签名 Cookie」维持，无状态，不用数据库
// ============================================================

const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
app.use(express.json({ limit: '4mb' }));

// ------------------------------------------------------------
// 配置
// ------------------------------------------------------------
const SITE_PASSWORD = (process.env.SITE_PASSWORD || '').trim();
const AUTH_ENABLED = SITE_PASSWORD.length > 0;

// 签名密钥：优先 SESSION_SECRET；否则由密码派生（换密码 = 旧登录态全部失效）
const SESSION_SECRET = (process.env.SESSION_SECRET || crypto
  .createHash('sha256')
  .update('task-manager-gushuaitao|' + SITE_PASSWORD)
  .digest('hex')).trim();

const COOKIE_NAME = 'tm_session';
const SESSION_TTL_MS = Math.max(10, Number(process.env.SESSION_TTL_HOURS) || 168) * 3600 * 1000; // 默认 7 天

// 登录失败限流（按 IP 内存计数）：默认 10 分钟内错 5 次，锁 15 分钟
const LOGIN_MAX_FAIL = Number(process.env.LOGIN_MAX_FAIL) || 5;
const LOGIN_WINDOW_MS = (Number(process.env.LOGIN_WINDOW_MIN) || 10) * 60000;
const LOGIN_BLOCK_MS = (Number(process.env.LOGIN_BLOCK_MIN) || 15) * 60000;

const loginBuckets = new Map();

function clientKey(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.ip || 'unknown';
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

// 定期清理过期计数，.unref() 保证不阻止进程退出
const bucketTimer = setInterval(() => {
  const now = Date.now();
  for (const [k, b] of loginBuckets) {
    const idle = now - b.firstAt > LOGIN_WINDOW_MS && (!b.blockedUntil || b.blockedUntil < now);
    if (idle) loginBuckets.delete(k);
  }
}, 60000);
if (bucketTimer.unref) bucketTimer.unref();

// ------------------------------------------------------------
// 密码与 Cookie
// ------------------------------------------------------------
function safeEqualStr(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// 先哈希再比较，避免长度与内容泄露的时序差异
function checkPassword(input) {
  const a = crypto.createHash('sha256').update(String(input)).digest();
  const b = crypto.createHash('sha256').update(SITE_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

function hmac(data) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
}

function issueToken() {
  const payload = `v1.${Date.now() + SESSION_TTL_MS}`;
  return `${payload}.${hmac(payload)}`;
}

function verifyToken(token) {
  if (typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [ver, expStr, sig] = parts;
  if (ver !== 'v1') return false;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= Date.now()) return false;
  return safeEqualStr(sig, hmac(`${ver}.${expStr}`));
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
    try { v = decodeURIComponent(v); } catch (e) { /* 保持原值 */ }
    out[k] = v;
  });
  return out;
}

function isHttps(req) {
  if (req.secure) return true;
  return String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

function isAuthenticated(req) {
  if (!AUTH_ENABLED) return true;
  return verifyToken(parseCookies(req)[COOKIE_NAME]);
}

function setSessionCookie(req, res) {
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(issueToken())}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
  ];
  if (isHttps(req)) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req, res) {
  const parts = [`${COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (isHttps(req)) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

// ------------------------------------------------------------
// 登录页
// ------------------------------------------------------------
app.get(['/login', '/login.html'], (req, res) => {
  if (!AUTH_ENABLED || isAuthenticated(req)) return res.redirect(302, '/');
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

// ------------------------------------------------------------
// 登录 / 退出 / 状态
// ------------------------------------------------------------
app.post('/api/login', (req, res) => {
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

  const password = typeof (req.body || {}).password === 'string' ? (req.body || {}).password : '';
  if (!password) {
    return res.status(400).json({ success: false, code: 'EMPTY_PASSWORD', message: '请输入密码' });
  }

  if (!checkPassword(password)) {
    noteLoginFailure(key);
    return res.status(401).json({
      success: false,
      code: 'WRONG_PASSWORD',
      message: '密码错误，请重新输入'
    });
  }

  loginBuckets.delete(key);
  setSessionCookie(req, res);
  res.json({ success: true });
});

app.post('/api/logout', (req, res) => {
  clearSessionCookie(req, res);
  res.json({ success: true });
});

app.get('/api/auth/status', (req, res) => {
  res.json({ success: true, authEnabled: AUTH_ENABLED, authenticated: isAuthenticated(req) });
});

// ------------------------------------------------------------
// 鉴权中间件：除白名单外，页面跳登录页、接口返回 401
// ------------------------------------------------------------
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

// ------------------------------------------------------------
// 首页：注入退出登录脚本（原 index.html 不改）
// ------------------------------------------------------------
app.get(['/', '/index.html'], (req, res, next) => {
  fs.readFile(path.join(__dirname, 'public', 'index.html'), 'utf8', (err, html) => {
    if (err) return next(err);
    if (AUTH_ENABLED && html.indexOf('auth-ui.js') === -1) {
      html = html.replace('</body>', '  <script src="/auth-ui.js"></script>\n</body>');
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(html);
  });
});

// ------------------------------------------------------------
// 交给原有业务应用（server.js 原封不动）
// ------------------------------------------------------------
app.use(require('./server'));

// ------------------------------------------------------------
// 启动（本地 npm start 用；Vercel 只调用导出的 app）
// ------------------------------------------------------------
const PORT = process.env.PORT || 3000;

if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`✅ 任务管理系统已启动：http://localhost:${PORT}`);
    console.log(AUTH_ENABLED
      ? `🔒 已启用统一密码登录（有效期 ${Math.round(SESSION_TTL_MS / 3600000)} 小时）`
      : '🔓 未设置 SITE_PASSWORD，站点当前没有密码保护');
  });
}

module.exports = app;
