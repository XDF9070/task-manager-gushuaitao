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

// ------------------------------------------------------------
// 本地开发：自动加载 .env.local
// ------------------------------------------------------------
//   · Vercel 上环境变量由平台注入，不读文件，避免和平台值冲突
//   · dotenv 默认不覆盖已存在的 process.env，所以命令行/平台的值优先级更高
//   · 只读 .env.local，不读 .env，避免把别的项目的配置带进来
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

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', resolveTrustProxy());
app.use(express.json({ limit: '4mb' }));

// ------------------------------------------------------------
// 配置
// ------------------------------------------------------------
function resolveTrustProxy() {
  // 可信代理跳数，直接决定 req.ip 取的是「真实客户端」还是「客户端自己填的值」。
  //   · 显式设置 TRUST_PROXY 时以其为准：数字 = 跳数；false = 完全不信任；其余交给 Express（如 loopback）
  //   · 未设置时：Vercel / 云函数（有反向代理）按 1 跳信任；本地直连一律不信任
  // 注意：绝不能用 true（信任任意来源），否则任何人都能伪造 X-Forwarded-For 绕过限流。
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

// P0 安全：生产环境未设置密码时不允许「裸奔」。
// 之前只要忘了配 SITE_PASSWORD，整站（含接口）对所有人开放。
// 如确实要公开无密码实例，显式设置 ALLOW_PUBLIC_SITE=1。
const IS_PRODUCTION = process.env.VERCEL_ENV === 'production'
  || (process.env.NODE_ENV === 'production' && !process.env.VERCEL);
const AUTH_REQUIRED_BUT_MISSING = IS_PRODUCTION
  && !AUTH_ENABLED
  && process.env.ALLOW_PUBLIC_SITE !== '1';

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
  // P0 安全修复：只使用 Express 依据 trust proxy 解析出的地址（req.ip），
  // 不再直接读 X-Forwarded-For —— 那个头客户端可以随意填写。
  // trust proxy = 0 时 Express 直接取 socket 地址，伪造的 XFF 完全无效；
  // trust proxy = 1（Vercel）时 Express 取 XFF 最右侧由平台写入的真实地址，
  // 客户端自己塞在左侧的假地址会被丢弃。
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
  // 只有在明确配置了可信代理时，才参考平台注入的协议头。
  if (TRUST_PROXY === false) return false;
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
// P0 安全：生产环境未配置 SITE_PASSWORD 时「拒绝服务」而非「无密码开放」
//   这个中间件注册在所有业务路由之前，命中后直接终止请求。
// ------------------------------------------------------------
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
// 用户设置（页面背景等）：存 Supabase，换设备可同步
//   故意挂在鉴权中间件之后、server.js 之前，接口自动受密码保护
// ------------------------------------------------------------
app.use(require('./routes/user-settings'));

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
    console.log(`🔧 trust proxy = ${JSON.stringify(TRUST_PROXY)}（限流取 IP 依据，false 表示不信任任何 X-Forwarded-For）`);
    if (AUTH_REQUIRED_BUT_MISSING) {
      console.log('⛔ 生产环境未配置 SITE_PASSWORD：已拒绝服务（设置密码后重新部署）');
    } else {
      console.log(AUTH_ENABLED
        ? `🔒 已启用统一密码登录（有效期 ${Math.round(SESSION_TTL_MS / 3600000)} 小时）`
        : '🔓 未设置 SITE_PASSWORD，当前为开发环境，站点没有密码保护');
    }
  });
}

module.exports = app;
