/* ============================================================
   任务体验优化（第 2 步）接口测试（本地替身，绝不访问真实数据库）
   ------------------------------------------------------------
   启动 scripts/owner-mock.js 与 main.js（名册模式），验证：
     · POST /api/tasks/postpone 鉴权、参数校验
     · 只顺延「当前数据范围内 + 未完成 + 非重复 + 确实逾期」的任务
     · 普通用户不能借顺延接口改动他人任务
     · 管理员默认只看自己；?owner=all 顺延全部范围内任务
     · 重复任务逾期打卡后，下一次从今天起算（不再生成新的逾期任务）
   运行：node scripts/test-task-ux-api.js
   ============================================================ */
'use strict';

const { spawn } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MOCK_PORT = Number(process.env.TEST_MOCK_PORT || 3312);
const APP_PORT = Number(process.env.TEST_APP_PORT || 3446);
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const APP = `http://127.0.0.1:${APP_PORT}`;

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

const api = (method, p, cookie, body) => req(method, APP + p, { cookie, body });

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

async function login(name, entry) {
  const r = await req('POST', APP + '/api/login', { body: { name, entry, password: 'test1234' } });
  if (r.status !== 200) throw new Error(`登录失败 ${name}: ${r.status} ${r.text}`);
  return cookieFrom(r);
}

// 北京时间日期（与服务端 todayStr 的默认口径一致）
function bjDate(offsetDays = 0) {
  return new Date(Date.now() + 480 * 60000 + offsetDays * 86400000).toISOString().slice(0, 10);
}

async function main() {
  const serverLog = [];
  const mock = spawn(process.execPath, [path.join(__dirname, 'owner-mock.js')], {
    cwd: ROOT, env: Object.assign({}, process.env, { MOCK_PORT: String(MOCK_PORT) }), stdio: ['ignore', 'pipe', 'pipe']
  });
  mock.stdout.on('data', (d) => serverLog.push('[mock] ' + d.toString().trim()));
  mock.stderr.on('data', (d) => serverLog.push('[mock:err] ' + d.toString().trim()));

  const appEnv = Object.assign({}, process.env, {
    PORT: String(APP_PORT),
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
    DEEPSEEK_API_KEY: ''
  });
  const server = spawn(process.execPath, [path.join(ROOT, 'main.js')], {
    cwd: ROOT, env: appEnv, stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stdout.on('data', (d) => serverLog.push('[app] ' + d.toString().trim()));
  server.stderr.on('data', (d) => serverLog.push('[app:err] ' + d.toString().trim()));

  try {
    const mockOk = await waitReady(MOCK + '/__dump');
    const appOk = await waitReady(APP + '/api/auth/status');
    if (!mockOk || !appOk) {
      console.error('服务启动失败\n' + serverLog.join('\n'));
      throw new Error('startup failed');
    }

    const admin = await login('顾帅涛', 'admin');
    const zhang = await login('张三', 'student');
    const today = bjDate(0);

    // ============ A. 鉴权与参数校验 ============
    console.log('\n[A] 顺延接口：鉴权与参数校验');
    const unauth = await api('POST', '/api/tasks/postpone', '', { ids: [1] });
    check('未登录调用顺延 → 401', unauth.status === 401, unauth.status);

    const zEmpty = await api('POST', '/api/tasks/postpone', zhang, { ids: [] });
    check('ids 为空 → 400 INVALID_IDS', zEmpty.status === 400 && zEmpty.json.code === 'INVALID_IDS', zEmpty.json);

    const zBad = await api('POST', '/api/tasks/postpone', zhang, { ids: ['abc', -1, 0, null] });
    check('非法 id 全部过滤后 → 400', zBad.status === 400, zBad.status);

    const zTooMany = await api('POST', '/api/tasks/postpone', zhang, {
      ids: Array.from({ length: 201 }, (_, i) => i + 1)
    });
    check('超过 200 条 → 400 TOO_MANY_IDS', zTooMany.status === 400 && zTooMany.json.code === 'TOO_MANY_IDS', zTooMany.json);

    // ============ B. 普通用户权限边界 ============
    console.log('\n[B] 普通用户不能越权顺延他人任务');
    // mock 初始数据：任务1 管理员逾期(2026-12-20)、任务2 张三逾期(2026-12-21)、任务3 李四已完成
    const zTryAdmin = await api('POST', '/api/tasks/postpone', zhang, { ids: [1] });
    check('张三顺延管理员任务 → updated 0', zTryAdmin.status === 200 && zTryAdmin.json.data.updated === 0, zTryAdmin.json);

    const aBefore = await api('GET', '/api/tasks', admin);
    const adminTaskBefore = aBefore.json.data.find((t) => t.id === 1);
    check('管理员任务截止日期未被改动', adminTaskBefore && adminTaskBefore.due_date === '2026-12-20', adminTaskBefore && adminTaskBefore.due_date);

    const zMixed = await api('POST', '/api/tasks/postpone', zhang, { ids: [1, 2] });
    check('张三混合提交 [管理员, 自己] → 只更新 1 条', zMixed.json.data.updated === 1 && zMixed.json.data.ids.length === 1 && zMixed.json.data.ids[0] === 2, zMixed.json.data);
    check('返回的今天是服务端计算的今天', zMixed.json.data.today === today, { got: zMixed.json.data.today, want: today });

    const zAfter = await api('GET', '/api/tasks', zhang);
    check('张三任务2 已顺延到今天', zAfter.json.data.find((t) => t.id === 2).due_date === today);

    const aStill = await api('GET', '/api/tasks', admin);
    check('管理员任务1 仍未逾期原日期', aStill.json.data.find((t) => t.id === 1).due_date === '2026-12-20');

    const zAgain = await api('POST', '/api/tasks/postpone', zhang, { ids: [2] });
    check('已顺延到今天的任务再次顺延 → updated 0', zAgain.json.data.updated === 0, zAgain.json.data);

    // ============ C. 只顺延符合条件的任务 ============
    console.log('\n[C] 只顺延「未完成 + 非重复 + 逾期」任务');
    const mk = async (body) => {
      const r = await api('POST', '/api/tasks', zhang, body);
      if (r.status !== 200) throw new Error('创建测试任务失败 ' + r.text);
      return r.json.data.id;
    };
    const idOverdue = await mk({ title: '逾期一次性', dueDate: bjDate(-2), priority: '高' });
    const idToday = await mk({ title: '今天到期', dueDate: today, priority: '中' });
    const idFuture = await mk({ title: '未来到期', dueDate: bjDate(2), priority: '中' });
    const idRepeat = await mk({ title: '逾期每日重复', dueDate: bjDate(-3), priority: '中', repeatType: 'daily' });
    const idDoneOverdue = await mk({ title: '已完成的逾期任务', dueDate: bjDate(-4), priority: '低' });
    const doneRes = await api('PATCH', `/api/tasks/${idDoneOverdue}`, zhang, { completed: true });
    check('准备：已完成逾期任务设置成功', doneRes.status === 200 && doneRes.json.data.completed === true);

    const bulk = await api('POST', '/api/tasks/postpone', zhang, {
      ids: [idOverdue, idToday, idFuture, idRepeat, idDoneOverdue]
    });
    check('批量顺延只命中 1 条逾期一次性任务', bulk.json.data.updated === 1 && bulk.json.data.ids[0] === idOverdue, bulk.json.data);

    const zList = (await api('GET', '/api/tasks', zhang)).json.data;
    const byId = (id) => zList.find((t) => t.id === id);
    check('逾期一次性任务 → 今天', byId(idOverdue).due_date === today);
    check('今天到期任务不变', byId(idToday).due_date === today);
    check('未来任务不变', byId(idFuture).due_date === bjDate(2));
    check('重复任务截止日期不变（不顺延）', byId(idRepeat).due_date === bjDate(-3), byId(idRepeat).due_date);
    check('已完成任务截止日期不变', byId(idDoneOverdue).due_date === bjDate(-4));

    // ============ D. 管理员范围 ============
    console.log('\n[D] 管理员默认范围与 ?owner=all');
    const aOwn = await api('POST', '/api/tasks/postpone', admin, { ids: [1] });
    check('管理员默认范围可顺延自己的逾期任务', aOwn.json.data.updated === 1 && aOwn.json.data.ids[0] === 1, aOwn.json.data);

    // 再给管理员建一条逾期任务；管理员默认范围不能动张三的新逾期任务
    const adminNew = await api('POST', '/api/tasks', admin, { title: '管理员新逾期', dueDate: bjDate(-1), priority: '中' });
    const adminNewId = adminNew.json.data.id;
    const zhangNew = await api('POST', '/api/tasks', zhang, { title: '张三新逾期', dueDate: bjDate(-1), priority: '中' });
    const zhangNewId = zhangNew.json.data.id;

    const aDefault = await api('POST', '/api/tasks/postpone', admin, { ids: [adminNewId, zhangNewId] });
    check('管理员默认范围只顺延自己的', aDefault.json.data.updated === 1 && aDefault.json.data.ids[0] === adminNewId, aDefault.json.data);

    const aAll = await api('POST', '/api/tasks/postpone?owner=all', admin, { ids: [zhangNewId] });
    check('管理员 ?owner=all 可顺延张三任务', aAll.json.data.updated === 1 && aAll.json.data.ids[0] === zhangNewId, aAll.json.data);

    // ============ E. 重复任务逾期打卡后的下一周期 ============
    console.log('\n[E] 重复任务逾期打卡后不再产生新的逾期');
    // idRepeat 是每天重复、截止日 = 今天-3
    const doneRepeat = await api('PATCH', `/api/tasks/${idRepeat}`, zhang, { completed: true });
    check('重复任务打卡成功', doneRepeat.status === 200 && doneRepeat.json.data.completed === true, doneRepeat.status);

    const afterRepeat = (await api('GET', '/api/tasks', zhang)).json.data;
    const doneRow = afterRepeat.find((t) => t.id === idRepeat);
    const spawned = afterRepeat.filter((t) => t.series_id && t.series_id === doneRow.series_id && t.id !== idRepeat && !t.completed);
    check('生成了下一次重复任务', spawned.length === 1, spawned.length);
    check('下一次截止日 = 今天 + 1 天（而不是原截止日 + 1）',
      spawned.length === 1 && spawned[0].due_date === bjDate(1),
      spawned.length ? { got: spawned[0].due_date, want: bjDate(1) } : null);

    // 每周重复任务：逾期 5 天后打卡，下次应为今天 + 7
    const idWeekly = await mk({ title: '逾期每周重复', dueDate: bjDate(-5), priority: '中', repeatType: 'weekly' });
    await api('PATCH', `/api/tasks/${idWeekly}`, zhang, { completed: true });
    const afterWeekly = (await api('GET', '/api/tasks', zhang)).json.data;
    const weeklyRow = afterWeekly.find((t) => t.id === idWeekly);
    const weeklySpawn = afterWeekly.filter((t) => t.series_id && t.series_id === weeklyRow.series_id && t.id !== idWeekly && !t.completed);
    check('每周重复：下一次 = 今天 + 7 天',
      weeklySpawn.length === 1 && weeklySpawn[0].due_date === bjDate(7),
      weeklySpawn.length ? { got: weeklySpawn[0].due_date, want: bjDate(7) } : null);

    console.log(`\n===== 测试结果：通过 ${passed} 项，失败 ${failures.length} 项 =====`);
    if (failures.length) {
      failures.forEach((f) => console.log('  x ' + f));
      process.exitCode = 1;
    }
  } finally {
    try { server.kill(); } catch (_) {}
    try { mock.kill(); } catch (_) {}
    await new Promise((r) => setTimeout(r, 150));
  }
}

main().catch((err) => {
  console.error('\n测试执行异常：', (err && err.stack) || err);
  process.exitCode = 1;
});
