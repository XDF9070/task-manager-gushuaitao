/* ============================================================
   A+C 过渡期兼容端到端测试（本地替身，绝不访问真实数据库）
   ------------------------------------------------------------
   启动两套独立替身 + 服务（过渡模式 / 收紧模式），验证：
     · 过渡模式（默认 LEGACY_SITE_PASSWORD_FALLBACK=1）：
         - 未设独立密码的老账号仍可用 SITE_PASSWORD 登录
         - 已设独立密码的账号（含管理员）绝不回退公共口令
         - 未设密码账号用错误密码仍被拒；角色入口隔离仍生效
         - 自助注册激活后，公共口令立即对该账号失效
         - 管理员新建用户可不填初始密码
         - 老账号登录后仍受 owner_id 数据隔离
     · 收紧模式（LEGACY_SITE_PASSWORD_FALLBACK=0）：
         - 未设密码账号返回 403 PASSWORD_NOT_SET
         - 管理员新建用户不填初始密码返回 400 PASSWORD_REQUIRED
     · /api/auth/status 正确暴露 legacyPasswordFallback
   运行：node scripts/test-legacy-fallback.js
   ============================================================ */
'use strict';

const { spawn } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MOCK1 = 'http://127.0.0.1:3366';
const APP1 = 'http://127.0.0.1:3499';
const MOCK2 = 'http://127.0.0.1:3367';
const APP2 = 'http://127.0.0.1:3500';
const LEGACY_PWD = 'legacy8888';   // 测试专用公共口令，与真实环境无关
const TEST_PWD = 'test1234';       // 测试替身里已设独立密码的账号口令
const NEW_PWD = 'newpass5678';     // 测试专用自助设密码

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

async function waitReady(url, tries = 80) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.status < 500) return true; } catch (_) {}
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

function appEnv(port, mock, fallback) {
  const env = Object.assign({}, process.env, {
    PORT: String(port),
    VERCEL: '1',
    NODE_ENV: 'test',
    TRUST_PROXY: 'false',
    SUPABASE_URL: mock,
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
    SUPABASE_ANON_KEY: '',
    SESSION_SECRET: 'test-session-secret-0123456789',
    SITE_PASSWORD: LEGACY_PWD,
    VISITOR_AUTH_ENABLED: '1',
    ADMIN_VISITOR_NAMES: '顾帅涛',
    AI_API_KEY: '',
    DEEPSEEK_API_KEY: ''
  });
  if (fallback === undefined) delete env.LEGACY_SITE_PASSWORD_FALLBACK;
  else env.LEGACY_SITE_PASSWORD_FALLBACK = fallback;
  return env;
}

const login = (base, name, entry, password) =>
  req('POST', base + '/api/login', { body: { name, entry, password } });

async function main() {
  const procs = [];
  const logs = [];
  function start(script, env, tag) {
    const p = spawn(process.execPath, [path.join(ROOT, script)], {
      cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe']
    });
    p.stdout.on('data', (d) => logs.push('[' + tag + '] ' + d.toString().trim()));
    p.stderr.on('data', (d) => logs.push('[' + tag + ':err] ' + d.toString().trim()));
    procs.push(p);
    return p;
  }

  // 两套独立替身：李四均无独立密码
  start('scripts/owner-mock.js', Object.assign({}, process.env, {
    MOCK_PORT: '3366', MOCK_NO_PASSWORD_NAME: '李四'
  }), 'mock1');
  start('scripts/owner-mock.js', Object.assign({}, process.env, {
    MOCK_PORT: '3367', MOCK_NO_PASSWORD_NAME: '李四'
  }), 'mock2');
  start('main.js', appEnv(3499, MOCK1, undefined), 'app1'); // 默认过渡模式
  start('main.js', appEnv(3500, MOCK2, '0'), 'app2');       // 收紧模式

  try {
    const ready = await Promise.all([
      waitReady(MOCK1 + '/__dump'), waitReady(MOCK2 + '/__dump'),
      waitReady(APP1 + '/api/auth/status'), waitReady(APP2 + '/api/auth/status')
    ]);
    if (!ready.every(Boolean)) {
      console.error('服务启动失败\n' + logs.join('\n'));
      throw new Error('startup failed');
    }

    console.log('\n[A] 开关状态暴露');
    const st1 = await req('GET', APP1 + '/api/auth/status');
    const st2 = await req('GET', APP2 + '/api/auth/status');
    check('默认开启过渡回退', st1.json && st1.json.legacyPasswordFallback === true, st1.json && st1.json.legacyPasswordFallback);
    check('配置为 0 时关闭回退', st2.json && st2.json.legacyPasswordFallback === false, st2.json && st2.json.legacyPasswordFallback);
    check('两套模式均开放自助注册', st1.json.registrationEnabled === true && st2.json.registrationEnabled === true);

    console.log('\n[B] 过渡模式：未设独立密码老账号');
    const li = await login(APP1, '李四', 'student', LEGACY_PWD);
    check('老账号用公共口令登录成功', li.status === 200 && li.json && li.json.success, li.status);
    check('老账号拿到会话 cookie', !!cookieFrom(li));
    check('会话身份为李四本人', !!(li.json && li.json.visitor && li.json.visitor.name === '李四'), li.json && li.json.visitor);
    const liWrong = await login(APP1, '李四', 'student', 'wrong-pass');
    check('老账号用错误密码被拒 401', liWrong.status === 401, liWrong.status);
    const liAsAdmin = await login(APP1, '李四', 'admin', LEGACY_PWD);
    check('老账号走管理员入口仍被拒', liAsAdmin.status === 401, liAsAdmin.status);

    console.log('\n[C] 过渡模式：已设独立密码账号绝不回退公共口令');
    const zhangFallback = await login(APP1, '张三', 'student', LEGACY_PWD);
    check('已设密码学生用公共口令登录被拒 401', zhangFallback.status === 401, zhangFallback.status);
    const adminFallback = await login(APP1, '顾帅涛', 'admin', LEGACY_PWD);
    check('管理员用公共口令登录被拒 401', adminFallback.status === 401, adminFallback.status);
    const zhang = await login(APP1, '张三', 'student', TEST_PWD);
    check('已设密码学生用独立密码仍可登录', zhang.status === 200 && !!cookieFrom(zhang), zhang.status);
    const admin = await login(APP1, '顾帅涛', 'admin', TEST_PWD);
    check('管理员用独立密码仍可登录', admin.status === 200 && !!cookieFrom(admin), admin.status);

    console.log('\n[D] 过渡模式：数据隔离仍生效');
    if (cookieFrom(li) && cookieFrom(admin)) {
      const liTasks = await req('GET', APP1 + '/api/tasks', { cookie: cookieFrom(li) });
      const adminAll = await req('GET', APP1 + '/api/tasks?owner=all', { cookie: cookieFrom(admin) });
      const liAll = await req('GET', APP1 + '/api/tasks?owner=all', { cookie: cookieFrom(li) });
      const liTasksData = (liTasks.json && liTasks.json.data) || [];
      const adminAllData = (adminAll.json && adminAll.json.data) || [];
      const liAllData = (liAll.json && liAll.json.data) || [];
      check('老账号登录后可读取任务', liTasks.status === 200 && Array.isArray(liTasks.json.data), liTasks.status);
      check('老账号传 owner=all 无效（只看自己）', liAll.status === 200
        && liAllData.length === liTasksData.length, [liAll.status, liAllData.length, liTasksData.length]);
      check('管理员可查看全部任务', adminAll.status === 200 && Array.isArray(adminAll.json.data), adminAll.status);
      check('管理员可见任务数多于学生', adminAllData.length > liTasksData.length, [adminAllData.length, liTasksData.length]);
    } else {
      check('过渡模式会话可用于隔离校验', false, 'missing cookie');
    }

    console.log('\n[E] 过渡模式：管理员新建用户可不填初始密码');
    if (cookieFrom(admin)) {
      const created = await req('POST', APP1 + '/api/admin/users', {
        cookie: cookieFrom(admin),
        body: { name: '过渡测试新生', role: 'student', className: '测试班', enabled: true }
      });
      check('新建用户不填密码返回 201', created.status === 201, created.status + ' ' + created.text.slice(0, 120));
      check('新建用户初始密码哈希为空', !!(created.json && created.json.data && !created.json.data.password_hash));
    } else {
      check('新建用户不填密码返回 201', false, 'no admin cookie');
      check('新建用户初始密码哈希为空', false, 'no admin cookie');
    }

    console.log('\n[F] 收紧模式：回退关闭后的行为');
    const liStrict = await login(APP2, '李四', 'student', LEGACY_PWD);
    check('未设密码账号被拒 403', liStrict.status === 403, liStrict.status);
    check('返回 PASSWORD_NOT_SET', !!(liStrict.json && liStrict.json.code === 'PASSWORD_NOT_SET'), liStrict.json && liStrict.json.code);
    check('提示引导去注册自助设密码', !!(liStrict.json && /注册/.test(liStrict.json.message || '')), liStrict.json && liStrict.json.message);
    const adminStrict = await login(APP2, '顾帅涛', 'admin', TEST_PWD);
    check('已设密码管理员仍可登录', adminStrict.status === 200 && !!cookieFrom(adminStrict), adminStrict.status);
    if (cookieFrom(adminStrict)) {
      const createdStrict = await req('POST', APP2 + '/api/admin/users', {
        cookie: cookieFrom(adminStrict),
        body: { name: '收紧测试新生', role: 'student', className: '测试班', enabled: true }
      });
      check('收紧模式新建用户不填密码返回 400', createdStrict.status === 400, createdStrict.status);
      check('返回 PASSWORD_REQUIRED', !!(createdStrict.json && createdStrict.json.code === 'PASSWORD_REQUIRED'), createdStrict.json && createdStrict.json.code);
    }

    console.log('\n[G] 过渡模式：自助注册激活后公共口令立即失效');
    const reg = await req('POST', APP1 + '/api/register', {
      body: { name: '李四', password: NEW_PWD, confirmPassword: NEW_PWD }
    });
    check('老账号自助设密码成功', reg.status === 200 && reg.json && reg.json.success, reg.status + ' ' + reg.text.slice(0, 120));
    const liAfter = await login(APP1, '李四', 'student', NEW_PWD);
    check('激活后用新密码登录成功', liAfter.status === 200 && !!cookieFrom(liAfter), liAfter.status);
    const liOldAfter = await login(APP1, '李四', 'student', LEGACY_PWD);
    check('激活后公共口令立即失效 401', liOldAfter.status === 401, liOldAfter.status);

  } catch (err) {
    failures.push('运行异常: ' + err.message);
    console.error(err);
  } finally {
    procs.forEach((p) => { try { p.kill('SIGTERM'); } catch (_) {} });
  }

  console.log(`\n===== 过渡兼容测试结果：通过 ${passed} 项，失败 ${failures.length} 项 =====`);
  if (failures.length) {
    failures.forEach((f) => console.error('  FAIL: ' + f));
    process.exitCode = 1;
  }
}

main();
