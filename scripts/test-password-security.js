/* ============================================================
   P1 登录密码安全端到端测试（本地替身，绝不访问真实数据库）
   ------------------------------------------------------------
   验证：
     · 管理员用独立密码正常登录
     · 学生用独立密码正常登录
     · 未设置独立密码的账号登录被拒（PASSWORD_NOT_SET）
     · 错误密码不能登录
     · 学生走管理员入口被拒（入口角色隔离）
     · 收紧模式（LEGACY_SITE_PASSWORD_FALLBACK=0）下，公共口令无法登录任何名册账号
     · 管理员用户管理接口仍可用（403/200 角色隔离）
   运行：node scripts/test-password-security.js
   ============================================================ */
'use strict';

const { spawn } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MOCK_PORT = Number(process.env.TEST_PWD_MOCK_PORT || 3312);
const APP_PORT = Number(process.env.TEST_PWD_APP_PORT || 3446);
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const APP = `http://127.0.0.1:${APP_PORT}`;
const TEST_PWD = 'test1234';   // 测试专用密码，非真实用户密码

let passed = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log('  PASS  ' + name); }
  else {
    failures.push(name + (detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''));
    console.log('  FAIL  ' + name + (detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''));
  }
}

function cookieFrom(res) {
  let arr = [];
  if (typeof res.headers.getSetCookie === 'function') arr = res.headers.getSetCookie();
  else arr = [res.headers.get('set-cookie') || ''];
  const hit = arr.map((s) => String(s).split(';')[0].trim()).find((s) => s.startsWith('tm_session='));
  return hit || '';
}

async function req(method, url, opts = {}) {
  const headers = Object.assign({}, opts.headers || {});
  if (opts.cookie) headers.Cookie = opts.cookie;
  let body;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(url, { method, headers, body, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { status: res.status, headers: res.headers, text, json };
}

const login = (name, entry, password) =>
  req('POST', APP + '/api/login', { body: { name, entry, password: password === undefined ? TEST_PWD : password } });

async function waitReady(url, tries = 80) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.status < 500) return true; } catch (_) {}
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function main() {
  const appLog = [];
  const mock = spawn(process.execPath, [path.join(__dirname, 'owner-mock.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { MOCK_PORT: String(MOCK_PORT), MOCK_NO_PASSWORD_NAME: '李四' }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  mock.stdout.on('data', (d) => appLog.push('[mock] ' + d.toString().trim()));
  mock.stderr.on('data', (d) => appLog.push('[mock:err] ' + d.toString().trim()));

  const appEnv = Object.assign({}, process.env, {
    PORT: String(APP_PORT),
    VERCEL: '1',
    NODE_ENV: 'test',
    TRUST_PROXY: 'false',
    SUPABASE_URL: MOCK,
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
    SUPABASE_ANON_KEY: '',
    SESSION_SECRET: 'test-session-secret-0123456789',
    SITE_PASSWORD: TEST_PWD,       // 收紧模式下不应再作为登录口令
    LEGACY_SITE_PASSWORD_FALLBACK: '0',
    VISITOR_AUTH_ENABLED: '1',
    ADMIN_VISITOR_NAMES: '顾帅涛',
    AI_API_KEY: '',
    DEEPSEEK_API_KEY: ''
  });
  const server = spawn(process.execPath, [path.join(ROOT, 'main.js')], {
    cwd: ROOT, env: appEnv, stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stdout.on('data', (d) => appLog.push('[app] ' + d.toString().trim()));
  server.stderr.on('data', (d) => appLog.push('[app:err] ' + d.toString().trim()));

  try {
    const mockOk = await waitReady(MOCK + '/__dump');
    const appOk = await waitReady(APP + '/api/auth/status');
    if (!mockOk || !appOk) {
      console.error('服务启动失败\n' + appLog.join('\n'));
      throw new Error('startup failed');
    }

    console.log('\n[A] 独立密码正常登录');
    const admin = await login('顾帅涛', 'admin');
    check('管理员用独立密码登录成功', admin.status === 200 && admin.json && admin.json.success, admin.status);
    check('管理员会话 cookie 已下发', !!cookieFrom(admin));
    const zhang = await login('张三', 'student');
    check('学生用独立密码登录成功', zhang.status === 200 && zhang.json && zhang.json.success, zhang.status);
    check('学生会话 cookie 已下发', !!cookieFrom(zhang));

    console.log('\n[B] 未设置独立密码账号被拒');
    const noPwd = await login('李四', 'student');
    check('未设置密码账号登录被拒（403）', noPwd.status === 403, noPwd.status);
    check('返回错误码 PASSWORD_NOT_SET', noPwd.json && noPwd.json.code === 'PASSWORD_NOT_SET', noPwd.json && noPwd.json.code);
    check('提示联系管理员设置密码', !!(noPwd.json && /管理员/.test(noPwd.json.message)), noPwd.json && noPwd.json.message);
    check('未设置密码账号拿不到会话 cookie', !cookieFrom(noPwd));

    console.log('\n[C] 错误密码不能登录');
    const wrong = await login('张三', 'student', 'wrong-pass');
    check('错误密码返回 401', wrong.status === 401, wrong.status);
    check('错误密码不返回 PASSWORD_NOT_SET', !(wrong.json && wrong.json.code === 'PASSWORD_NOT_SET'));

    console.log('\n[D] 收紧模式：取消 SITE_PASSWORD 回退');
    // 名册账号都存在，且都用独立密码；SITE_PASSWORD 即使等于测试密码也不能让他们登录
    // （这里用正确密码但账号=李四无密码，验证不会走公共口令分支）
    const fallback = await login('李四', 'student', TEST_PWD);
    check('公共口令不能让无密码账号登录', fallback.status === 403 && fallback.json.code === 'PASSWORD_NOT_SET',
      fallback.status + ' ' + (fallback.json && fallback.json.code));
    const adminWrongPwd = await login('顾帅涛', 'admin', 'wrong-pass');
    check('公共口令/错误密码不能登录管理员', adminWrongPwd.status === 401, adminWrongPwd.status);

    console.log('\n[E] 入口角色隔离');
    const studentAsAdmin = await login('张三', 'admin');
    check('学生走管理员入口被拒', studentAsAdmin.status === 401, studentAsAdmin.status);
    check('学生走管理员入口不返回 PASSWORD_NOT_SET', !(studentAsAdmin.json && studentAsAdmin.json.code === 'PASSWORD_NOT_SET'));

    console.log('\n[F] 管理员用户管理接口仍可用');
    if (cookieFrom(admin)) {
      const users = await req('GET', APP + '/api/admin/users', { cookie: cookieFrom(admin) });
      check('管理员可访问用户管理接口', users.status === 200, users.status);
      const denied = await req('GET', APP + '/api/admin/users', { cookie: cookieFrom(zhang) });
      check('学生访问用户管理接口被拒 403', denied.status === 403, denied.status);
    } else {
      check('管理员可访问用户管理接口', false, 'no admin cookie');
      check('学生访问用户管理接口被拒 403', false, 'no student cookie');
    }

    console.log('\n[G] 登录页不含明文密码');
    const fs = require('fs');
    const loginHtml = fs.readFileSync(path.join(ROOT, 'public', 'login.html'), 'utf8');
    check('登录页含安全提示语', /密码由管理员分配/.test(loginHtml));
    check('登录页不含 pwdHint 元素', !/id="pwdHint"/.test(loginHtml));
    check('登录页不含硬编码密码', !/访问密码是\s*<b>/.test(loginHtml));

  } catch (err) {
    failures.push('运行异常: ' + err.message);
    console.error(err);
  } finally {
    try { mock.kill('SIGTERM'); } catch (_) {}
    try { server.kill('SIGTERM'); } catch (_) {}
  }

  console.log(`\n===== 密码安全测试结果：通过 ${passed} 项，失败 ${failures.length} 项 =====`);
  if (failures.length) {
    failures.forEach((f) => console.error('  FAIL: ' + f));
    process.exitCode = 1;
  }
}

main();
