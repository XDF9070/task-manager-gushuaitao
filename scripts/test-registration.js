/* ============================================================
   自助注册端到端测试（本地替身，绝不访问真实数据库）
   ------------------------------------------------------------
   启动 scripts/owner-mock.js 与两个项目 main.js 实例（有码 / 无码），验证：
     · 默认无码模式：名册内姓名自助设密码；有码模式：姓名 + 注册码双校验
     · 名册内合法姓名注册成功、注册后可用新密码登录
     · 名册外姓名 / 错误注册码 / 重复注册 / 两次密码不一致均明确拒绝
     · 角色只由名册决定，前端伪造 role / isAdmin 无效
     · 密码 scrypt 独立随机盐，不存明文、不回传哈希或注册码
     · 注册成功不自动登录，不签发会话
     · 注册接口频率限制
     · 两种模式均不影响原有登录与 owner_id 数据隔离
   运行：node scripts/test-registration.js
   ============================================================ */
'use strict';

const { spawn } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MOCK_PORT = Number(process.env.TEST_REG_MOCK_PORT || 3355);
const APP_PORT = Number(process.env.TEST_REG_APP_PORT || 3488);
const APP2_PORT = APP_PORT + 1;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const APP = `http://127.0.0.1:${APP_PORT}`;
const APP2 = `http://127.0.0.1:${APP2_PORT}`;

// 仅测试专用，与任何真实凭据无关
const TEST_REG_CODE = 'TEST-ONLY-REG-CODE-8888';
const TEST_PWD = 'test1234';
const U = {
  admin: '11111111-1111-4111-8111-111111111111',
  zhang: '22222222-2222-4222-8222-222222222222',
  li: '33333333-3333-4333-8333-333333333333'
};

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
    try {
      const r = await fetch(url);
      if (r.status < 500) return true;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

function appEnv(port, registrationCode) {
  const env = Object.assign({}, process.env, {
    PORT: String(port),
    VERCEL: '1',
    NODE_ENV: 'test',
    TRUST_PROXY: 'false',
    SUPABASE_URL: MOCK,
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
    SUPABASE_ANON_KEY: '',
    SESSION_SECRET: 'test-session-secret-0123456789',
    SITE_PASSWORD: 'test1234',
    VISITOR_AUTH_ENABLED: '1',
    ADMIN_VISITOR_NAMES: '顾帅涛',
    AI_API_KEY: '',
    DEEPSEEK_API_KEY: '',
    REGISTER_MAX_FAIL: '5',
    REGISTER_WINDOW_MIN: '10',
    REGISTER_BLOCK_MIN: '15'
  });
  if (registrationCode) env.REGISTRATION_CODE = registrationCode;
  else delete env.REGISTRATION_CODE;
  return env;
}

async function login(base, name, entry, pwd = TEST_PWD) {
  const r = await req('POST', base + '/api/login', { body: { name, entry, password: pwd } });
  return { status: r.status, cookie: cookieFrom(r), json: r.json, text: r.text };
}

async function register(body) {
  return req('POST', APP + '/api/register', { body });
}

async function main() {
  const logs = [];
  const mock = spawn(process.execPath, [path.join(__dirname, 'owner-mock.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { MOCK_PORT: String(MOCK_PORT), MOCK_NO_PASSWORD_NAME: '李四' }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  mock.stdout.on('data', (d) => logs.push('[mock] ' + d.toString().trim()));
  mock.stderr.on('data', (d) => logs.push('[mock:err] ' + d.toString().trim()));

  const server = spawn(process.execPath, [path.join(ROOT, 'main.js')], {
    cwd: ROOT, env: appEnv(APP_PORT, TEST_REG_CODE), stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stdout.on('data', (d) => logs.push('[app] ' + d.toString().trim()));
  server.stderr.on('data', (d) => logs.push('[app:err] ' + d.toString().trim()));

  // 第二实例：不配置 REGISTRATION_CODE，验证「姓名自助设密码」默认模式
  const server2 = spawn(process.execPath, [path.join(ROOT, 'main.js')], {
    cwd: ROOT, env: appEnv(APP2_PORT, ''), stdio: ['ignore', 'pipe', 'pipe']
  });
  server2.stdout.on('data', (d) => logs.push('[app2] ' + d.toString().trim()));
  server2.stderr.on('data', (d) => logs.push('[app2:err] ' + d.toString().trim()));

  try {
    const ok = await waitReady(MOCK + '/__dump')
      && await waitReady(APP + '/api/auth/status')
      && await waitReady(APP2 + '/api/auth/status');
    if (!ok) {
      console.error('服务启动失败\n' + logs.join('\n'));
      throw new Error('startup failed');
    }

    // ============ A. 双模式页面与状态 ============
    console.log('\n[A] 登录/注册双模式页面与状态');
    const status = await req('GET', APP + '/api/auth/status');
    check('未登录可访问 /api/auth/status', status.status === 200);
    check('状态接口报告 registrationEnabled=true', status.json && status.json.registrationEnabled === true);
    check('有码模式状态接口报告 registrationCodeRequired=true', status.json && status.json.registrationCodeRequired === true);
    check('状态接口不泄露注册码', !status.text.includes(TEST_REG_CODE));
    const loginPage = await req('GET', APP + '/login');
    check('登录页可匿名访问', loginPage.status === 200);
    check('登录页含「登录」「注册」切换', /data-mode="login"/.test(loginPage.text) && /data-mode="register"/.test(loginPage.text));
    check('注册表单含 姓名/注册口令/设置密码/确认密码',
      /id="regName"/.test(loginPage.text) && /id="regCode"/.test(loginPage.text)
      && /id="regPassword"/.test(loginPage.text) && /id="regConfirm"/.test(loginPage.text));
    check('登录页不含测试注册码或明文密码', !loginPage.text.includes(TEST_REG_CODE) && !loginPage.text.includes('bnm12341234') && !loginPage.text.includes('Bnm12341234'));
    check('前端注册提交不带 role 字段', !/registrationCode:[^}]*role\s*:/.test(loginPage.text));
    check('登录页已移除旧明文提示', !/访问密码是/.test(loginPage.text));

    // ============ B. 注册失败场景 ============
    console.log('\n[B] 注册失败与明确原因');
    const badName = await register({ name: '王五', registrationCode: TEST_REG_CODE, password: TEST_PWD, confirmPassword: TEST_PWD });
    check('名册外姓名注册失败 NAME_NOT_IN_ROSTER', badName.status === 403 && badName.json.code === 'NAME_NOT_IN_ROSTER', badName.json);
    check('名册外姓名返回明确中文原因', /姓名不在注册名册中/.test(badName.json.message || ''));

    const badCode = await register({ name: '李四', registrationCode: 'WRONG-CODE', password: TEST_PWD, confirmPassword: TEST_PWD });
    check('错误注册码注册失败 INVALID_REGISTRATION_CODE', badCode.status === 403 && badCode.json.code === 'INVALID_REGISTRATION_CODE', badCode.json);

    const mismatch = await register({ name: '李四', registrationCode: TEST_REG_CODE, password: TEST_PWD, confirmPassword: 'test9999' });
    check('两次密码不一致失败 PASSWORD_MISMATCH', mismatch.status === 400 && mismatch.json.code === 'PASSWORD_MISMATCH', mismatch.json);

    const dup = await register({ name: '张三', registrationCode: TEST_REG_CODE, password: TEST_PWD, confirmPassword: TEST_PWD });
    check('已注册账号重复注册失败 ALREADY_REGISTERED', dup.status === 409 && dup.json.code === 'ALREADY_REGISTERED', dup.json);

    const shortPwd = await register({ name: '李四', registrationCode: TEST_REG_CODE, password: '123', confirmPassword: '123' });
    check('密码过短被拒绝 INVALID_PASSWORD', shortPwd.status === 400 && shortPwd.json.code === 'INVALID_PASSWORD', shortPwd.json);

    const emptyName = await register({ name: '', registrationCode: TEST_REG_CODE, password: TEST_PWD, confirmPassword: TEST_PWD });
    check('空姓名被拒绝 EMPTY_NAME', emptyName.status === 400 && emptyName.json.code === 'EMPTY_NAME');
    const emptyCode = await register({ name: '李四', registrationCode: '', password: TEST_PWD, confirmPassword: TEST_PWD });
    check('空注册码被拒绝 EMPTY_REGISTRATION_CODE', emptyCode.status === 400 && emptyCode.json.code === 'EMPTY_REGISTRATION_CODE');

    const adminReg = await register({ name: '顾帅涛', registrationCode: TEST_REG_CODE, password: TEST_PWD, confirmPassword: TEST_PWD });
    check('管理员账号不可自助注册（已激活/角色保护）',
      (adminReg.status === 409 && adminReg.json.code === 'ALREADY_REGISTERED')
      || (adminReg.status === 403 && adminReg.json.code === 'ROLE_NOT_REGISTERABLE'), adminReg.json);

    // ============ C. 合法注册与登录 ============
    console.log('\n[C] 合法注册、服务端角色与登录');
    const okReg = await register({
      name: '李四',
      registrationCode: TEST_REG_CODE,
      password: TEST_PWD,
      confirmPassword: TEST_PWD,
      role: 'admin',
      isAdmin: true
    });
    check('名册内合法姓名注册成功', okReg.status === 200 && okReg.json.success && okReg.json.code === 'REGISTERED', okReg.json);
    check('注册成功提示返回登录页', /返回登录/.test(okReg.json.message || ''));
    check('注册响应不含注册码或密码哈希', !okReg.text.includes(TEST_REG_CODE) && !/scrypt\$/.test(okReg.text));
    check('注册成功不自动签发会话（无 Set-Cookie）', !cookieFrom(okReg));

    const liLogin = await login(APP, '李四', 'student', TEST_PWD);
    check('注册后可用新密码正常登录', liLogin.status === 200 && liLogin.json.success, liLogin.json);
    const liStatus = await req('GET', APP + '/api/auth/status', { cookie: liLogin.cookie });
    check('伪造 role=admin 后注册的角色仍由名册决定（student）', liStatus.json.visitor && liStatus.json.visitor.role === 'student' && liStatus.json.isAdmin === false, liStatus.json.visitor);
    const liAdminApi = await req('GET', APP + '/api/admin/users', { cookie: liLogin.cookie });
    check('注册用户访问管理员接口 → 403', liAdminApi.status === 403 && liAdminApi.json.code === 'ADMIN_REQUIRED', liAdminApi.status);

    const dup2 = await register({ name: '李四', registrationCode: TEST_REG_CODE, password: 'test4321', confirmPassword: 'test4321' });
    check('注册成功后再次注册被拒绝', dup2.status === 409 && dup2.json.code === 'ALREADY_REGISTERED', dup2.json);

    const adminLogin = await login(APP, '顾帅涛', 'admin', TEST_PWD);
    check('原有管理员登录功能正常', adminLogin.status === 200 && adminLogin.json.success, adminLogin.json);
    const noPwdLogin = await login(APP, '张三', 'student', 'wrong-password');
    check('错误密码仍不能登录', noPwdLogin.status === 401 && noPwdLogin.json.code === 'VISITOR_LOGIN_FAILED', noPwdLogin.json);

    // ============ D. 密码哈希与审计 ============
    console.log('\n[D] 密码哈希与审计日志');
    const dump = await req('GET', MOCK + '/__dump');
    const db = dump.json.db || dump.json;
    const rows = db.visitor_roster || [];
    const liRow = rows.find((r) => r.name === '李四');
    const zhangRow = rows.find((r) => r.name === '张三');
    check('密码以 scrypt 格式存储', !!(liRow && /^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/.test(liRow.password_hash || '')));
    check('不存明文密码', !String(liRow && liRow.password_hash).includes(TEST_PWD));
    check('每个账号独立随机盐（相同密码哈希不同）', !!(liRow && zhangRow && liRow.password_hash !== zhangRow.password_hash));
    const visits = db.site_visits || [];
    check('注册成功写入 user_updated 审计事件', visits.some((v) => v.event === 'user_updated' && v.name_snapshot === '李四' && v.result === 'success'));
    check('注册失败写入 access_denied 审计事件', visits.some((v) => v.event === 'access_denied' && v.path === '/api/register' && v.result === 'denied'));

    // ============ E. 隔离兼容性 ============
    console.log('\n[E] owner_id 数据隔离兼容性');
    const liTasks = await req('GET', APP + '/api/tasks', { cookie: liLogin.cookie });
    const titles = ((liTasks.json && liTasks.json.data) || []).map((t) => t.title);
    check('注册用户只能看到自己的任务', liTasks.status === 200 && titles.includes('李四的任务C') && !titles.includes('管理员的任务A') && !titles.includes('张三的任务B'), titles);
    const liAll = await req('GET', APP + '/api/tasks?owner=all', { cookie: liLogin.cookie });
    const allTitles = ((liAll.json && liAll.json.data) || []).map((t) => t.title);
    check('注册用户传 ?owner=all 无效', allTitles.includes('李四的任务C') && !allTitles.includes('张三的任务B'), allTitles);
    const liAdminPage = await req('GET', APP + '/admin/users', { cookie: liLogin.cookie });
    check('注册用户访问管理员页面 → 403', liAdminPage.status === 403);
    const adminAll = await req('GET', APP + '/api/tasks?owner=all', { cookie: adminLogin.cookie });
    check('管理员 ?owner=all 仍能查看全部数据', adminAll.status === 200 && ((adminAll.json && adminAll.json.data) || []).length >= 3);
    const meta = await req('GET', APP + '/api/meta', { cookie: liLogin.cookie });
    check('注册用户 meta.dataScope 为 own', meta.json && meta.json.dataScope && meta.json.dataScope.mode === 'own', meta.json && meta.json.dataScope);

    // ============ F. 未配置注册码时开放姓名自助注册 ============
    console.log('\n[F] 未配置注册码时的姓名自助注册');
    const status2 = await req('GET', APP2 + '/api/auth/status');
    check('未配置注册码时 registrationEnabled=true', status2.json && status2.json.registrationEnabled === true);
    check('未配置注册码时 registrationCodeRequired=false', status2.json && status2.json.registrationCodeRequired === false);
    check('无码模式状态接口不泄露测试注册码', !status2.text.includes(TEST_REG_CODE));
    const loginPage2 = await req('GET', APP2 + '/login');
    check('无码模式登录页仍含注册切换', /data-mode="register"/.test(loginPage2.text));

    // 重置李四为未激活状态，验证无码模式自助注册
    await req('PATCH', MOCK + '/rest/v1/visitor_roster?id=eq.' + U.li, { body: { password_hash: null } });
    const noCodeBadName = await req('POST', APP2 + '/api/register', {
      body: { name: '王五', password: TEST_PWD, confirmPassword: TEST_PWD }
    });
    check('无码模式名册外姓名仍被拒绝', noCodeBadName.status === 403 && noCodeBadName.json.code === 'NAME_NOT_IN_ROSTER', noCodeBadName.json);
    const noCodeMismatch = await req('POST', APP2 + '/api/register', {
      body: { name: '李四', password: TEST_PWD, confirmPassword: 'test9999' }
    });
    check('无码模式两次密码不一致仍被拒绝', noCodeMismatch.status === 400 && noCodeMismatch.json.code === 'PASSWORD_MISMATCH', noCodeMismatch.json);
    const noCodeReg = await req('POST', APP2 + '/api/register', {
      body: { name: '李四', password: TEST_PWD, confirmPassword: TEST_PWD, role: 'admin', isAdmin: true }
    });
    check('无码模式名册内姓名无需注册码即可注册', noCodeReg.status === 200 && noCodeReg.json.success, noCodeReg.json);
    check('无码模式注册响应不含密码哈希', !/scrypt\$/.test(noCodeReg.text));
    const noCodeLogin = await login(APP2, '李四', 'student', TEST_PWD);
    check('无码模式注册后可正常登录', noCodeLogin.status === 200 && noCodeLogin.json.success, noCodeLogin.json);
    const noCodeStatus = await req('GET', APP2 + '/api/auth/status', { cookie: noCodeLogin.cookie });
    check('无码模式伪造 role=admin 无效', noCodeStatus.json.visitor && noCodeStatus.json.visitor.role === 'student' && noCodeStatus.json.isAdmin === false);
    const noCodeTasks = await req('GET', APP2 + '/api/tasks', { cookie: noCodeLogin.cookie });
    const noCodeTitles = ((noCodeTasks.json && noCodeTasks.json.data) || []).map((t) => t.title);
    check('无码模式注册后仍受 owner_id 数据隔离',
      noCodeTitles.includes('李四的任务C') && !noCodeTitles.includes('管理员的任务A') && !noCodeTitles.includes('张三的任务B'), noCodeTitles);
    const login2 = await login(APP2, '顾帅涛', 'admin', TEST_PWD);
    check('无码模式不影响原有管理员登录', login2.status === 200 && login2.json.success);

    // ============ G. 未激活管理员名册行的角色保护 ============
    console.log('\n[G] 未激活管理员名册行的角色保护');
    await req('PATCH', MOCK + '/rest/v1/visitor_roster?id=eq.' + U.admin, {
      body: { password_hash: null }
    });
    const adminNoPwd = await register({
      name: '顾帅涛', registrationCode: TEST_REG_CODE, password: TEST_PWD, confirmPassword: TEST_PWD
    });
    check('未激活管理员账号拒绝自助注册 ROLE_NOT_REGISTERABLE',
      adminNoPwd.status === 403 && adminNoPwd.json.code === 'ROLE_NOT_REGISTERABLE', adminNoPwd.json);

    // ============ H. 频率限制（最后执行，避免影响其他场景）============
    console.log('\n[H] 注册接口频率限制');
    let hit429 = false;
    for (let i = 0; i < 6; i++) {
      const r = await register({ name: '王五', registrationCode: 'WRONG-CODE', password: TEST_PWD, confirmPassword: TEST_PWD });
      if (r.status === 429 && r.json.code === 'TOO_MANY_ATTEMPTS') { hit429 = true; break; }
    }
    check('连续错误注册触发 429 限流', hit429);

    console.log(`\n===== 测试结果：通过 ${passed} 项，失败 ${failures.length} 项 =====`);
    if (failures.length) {
      failures.forEach((f) => console.log('  ✗ ' + f));
      process.exitCode = 1;
    }
  } finally {
    try { server.kill(); } catch (_) {}
    try { server2.kill(); } catch (_) {}
    try { mock.kill(); } catch (_) {}
    await new Promise((r) => setTimeout(r, 150));
  }
}

main().catch((err) => {
  console.error('\n测试执行异常：', err && err.stack || err);
  process.exitCode = 1;
});
