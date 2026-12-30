/* ============================================================
   番茄钟绑定任务 + 专注时长分布 · 接口测试（本地替身，绝不访问真实数据库）
   ------------------------------------------------------------
   覆盖：
     · GET /api/pomodoro/stats 新增 byTask / byHour / recent / daily.minutes
     · 完成任务绑定到自己的任务成功，绑定他人任务或不存在的任务 → 404
     · 未绑定任务（taskId 为空）归入「未绑定任务」
     · 休息模式（short / long）不计入专注时长分布
     · 数据隔离：普通用户只看自己的统计；管理员 ?owner=all 才汇总全部
   运行：node scripts/test-pomodoro-focus.js
   ============================================================ */
'use strict';

const { spawn } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MOCK_PORT = Number(process.env.TEST_MOCK_PORT || 3314);
const APP_PORT = Number(process.env.TEST_APP_PORT || 3448);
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

// 北京时间日期/小时（与服务端默认时区口径一致）
function bjDate(offsetDays = 0) {
  return new Date(Date.now() + 480 * 60000 + offsetDays * 86400000).toISOString().slice(0, 10);
}
function bjHour(ms) {
  return new Date(ms + 480 * 60000).getUTCHours();
}

async function main() {
  const serverLog = [];
  const mock = spawn(process.execPath, [path.join(__dirname, 'owner-mock.js')], {
    cwd: ROOT, env: Object.assign({}, process.env, { MOCK_PORT: String(MOCK_PORT) }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  mock.stderr.on('data', (d) => serverLog.push('[mock] ' + d.toString().trim()));

  const appEnv = Object.assign({}, process.env, {
    PORT: String(APP_PORT), VERCEL: '1', NODE_ENV: 'test', TRUST_PROXY: 'false',
    SUPABASE_URL: MOCK, SUPABASE_SERVICE_ROLE_KEY: 'test-service-role', SUPABASE_ANON_KEY: '',
    SESSION_SECRET: 'test-session-secret-0123456789', SITE_PASSWORD: 'test1234',
    VISITOR_AUTH_ENABLED: '1', ADMIN_VISITOR_NAMES: '顾帅涛', AI_API_KEY: '', DEEPSEEK_API_KEY: ''
  });
  const server = spawn(process.execPath, [path.join(ROOT, 'main.js')], {
    cwd: ROOT, env: appEnv, stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stderr.on('data', (d) => serverLog.push('[app] ' + d.toString().trim()));

  try {
    const ok = (await waitReady(MOCK + '/__dump')) && (await waitReady(APP + '/api/auth/status'));
    if (!ok) { console.error('服务启动失败\n' + serverLog.join('\n')); throw new Error('startup failed'); }

    const admin = await login('顾帅涛', 'admin');
    const zhang = await login('张三', 'student');

    // ============ A. 基线统计结构 ============
    console.log('\n[A] 统计接口新增字段（基线数据）');
    const a0 = (await api('GET', '/api/pomodoro/stats?days=30', admin)).json.data;
    const z0 = (await api('GET', '/api/pomodoro/stats?days=30', zhang)).json.data;

    check('管理员基线：total=1，minutesTotal=25', a0.total === 1 && a0.minutesTotal === 25, a0);
    check('返回 byTask：绑定到「管理员的任务A」25 分钟，占比 100%',
      Array.isArray(a0.byTask) && a0.byTask.length === 1 &&
      a0.byTask[0].taskId === 1 && a0.byTask[0].title === '管理员的任务A' &&
      a0.byTask[0].minutes === 25 && a0.byTask[0].count === 1 && a0.byTask[0].share === 100,
      a0.byTask);
    check('返回 byHour：24 个桶，合计 25 分钟且落在正确小时',
      Array.isArray(a0.byHour) && a0.byHour.length === 24 &&
      a0.byHour.every((h, i) => h.hour === i) &&
      a0.byHour.reduce((s, h) => s + h.minutes, 0) === 25 &&
      a0.byHour.reduce((s, h) => s + h.count, 0) === 1 &&
      a0.byHour[bjHour(Date.now() - 86400000)].minutes === 25,
      a0.byHour);
    check('daily 带 minutes，按日期升序（昨天 25 分钟）',
      Array.isArray(a0.daily) && a0.daily.length === 1 &&
      a0.daily[0].date === bjDate(-1) && a0.daily[0].count === 1 && a0.daily[0].minutes === 25,
      a0.daily);
    check('recent 带绑定任务名（管理员的任务A · 25 分钟）',
      Array.isArray(a0.recent) && a0.recent.length === 1 &&
      a0.recent[0].taskId === 1 && a0.recent[0].taskTitle === '管理员的任务A' &&
      a0.recent[0].minutes === 25, a0.recent);
    check('普通用户基线：自己的 50 分钟、任务标题为「张三的任务B」、看不到管理员数据',
      z0.total === 1 && z0.minutesTotal === 50 && z0.byTask.length === 1 &&
      z0.byTask[0].taskId === 2 && z0.byTask[0].title === '张三的任务B' && z0.byTask[0].share === 100,
      z0.byTask);

    // ============ B. 绑定校验 ============
    console.log('\n[B] 专注记录绑定任务：鉴权与归属校验');
    const unauth = await api('POST', '/api/pomodoro', '', { duration: 25, type: 'focus', taskId: 1 });
    check('未登录提交专注记录 → 401', unauth.status === 401, unauth.status);

    const bindOwn = await api('POST', '/api/pomodoro', admin, { duration: 30, type: 'focus', taskId: 1 });
    check('管理员绑定自己的任务1成功，记录 task_id=1、归属自己',
      bindOwn.status === 200 && bindOwn.json.success === true &&
      bindOwn.json.data.task_id === 1 && bindOwn.json.data.owner_id !== undefined, bindOwn.json);

    const unbound = await api('POST', '/api/pomodoro', admin, { duration: 45, type: 'focus' });
    check('不绑定任务的专注成功，task_id 为 null',
      unbound.status === 200 && unbound.json.data.task_id === null, unbound.json);

    const noTask = await api('POST', '/api/pomodoro', admin, { duration: 20, type: 'focus', taskId: 99999 });
    check('绑定不存在的任务 → 404', noTask.status === 404 && noTask.json.code === 'NOT_FOUND', noTask.json);

    const crossTask = await api('POST', '/api/pomodoro', admin, { duration: 20, type: 'focus', taskId: 2 });
    check('管理员默认范围不能把专注挂到别人任务 → 404', crossTask.status === 404, crossTask.status);

    const rest = await api('POST', '/api/pomodoro', admin, { duration: 10, type: 'short', taskId: 1 });
    check('休息模式也可能成功提交', rest.status === 200 && rest.json.data.mode === 'short', rest.json);

    // ============ C. 专注时长分布聚合 ============
    console.log('\n[C] 绑定后的专注时长分布');
    const a1 = (await api('GET', '/api/pomodoro/stats?days=30', admin)).json.data;
    check('total=3、minutesTotal=100（休息不计入）',
      a1.total === 3 && a1.minutesTotal === 100, { total: a1.total, minutesTotal: a1.minutesTotal });
    check('byTask 按分钟降序：任务1 55 分钟(2 次, 55%)，未绑定任务 45 分钟(1 次, 45%)',
      a1.byTask.length === 2 &&
      a1.byTask[0].taskId === 1 && a1.byTask[0].title === '管理员的任务A' &&
      a1.byTask[0].minutes === 55 && a1.byTask[0].count === 2 && a1.byTask[0].share === 55 &&
      a1.byTask[1].taskId === null && a1.byTask[1].title === '未绑定任务' &&
      a1.byTask[1].minutes === 45 && a1.byTask[1].count === 1 && a1.byTask[1].share === 45,
      a1.byTask);
    check('recent 按完成时间倒序且包含绑定任务名与未绑定记录',
      a1.recent.length === 3 &&
      a1.recent[0].taskId === null && a1.recent[0].taskTitle === '未绑定任务' && a1.recent[0].minutes === 45 &&
      a1.recent[1].taskId === 1 && a1.recent[1].taskTitle === '管理员的任务A' && a1.recent[1].minutes === 30 &&
      a1.recent[2].taskId === 1 && a1.recent[2].minutes === 25, a1.recent);

    const todayRow = a1.daily.find((d) => d.date === bjDate(0));
    const yRow = a1.daily.find((d) => d.date === bjDate(-1));
    check('daily 分钟按天汇总：今天 75 分钟(2 次)，昨天 25 分钟(1 次)',
      !!todayRow && todayRow.minutes === 75 && todayRow.count === 2 &&
      !!yRow && yRow.minutes === 25 && yRow.count === 1, a1.daily);

    const curHour = bjHour(Date.now());
    const prevHour = bjHour(Date.now() - 86400000);
    const byHourSum = a1.byHour.reduce((s, h) => s + h.minutes, 0);
    const hourOk = prevHour === curHour
      ? (a1.byHour[curHour].minutes === 100 && a1.byHour[curHour].count === 3)
      : (a1.byHour[curHour].minutes === 75 && a1.byHour[curHour].count === 2 &&
         a1.byHour[prevHour].minutes === 25 && a1.byHour[prevHour].count === 1);
    check('byHour 把今天的 30+45 分钟计入当前小时、昨天的 25 分钟计入对应小时', byHourSum === 100 && hourOk,
      { curHour, prevHour, cur: a1.byHour[curHour], prev: a1.byHour[prevHour] });

    // 管理员 ?owner=all 汇总所有范围；普通用户仍只看自己
    const z1 = (await api('GET', '/api/pomodoro/stats?days=30', zhang)).json.data;
    check('普通用户统计不受管理员新增记录影响（仍 1 次 / 50 分钟）',
      z1.total === 1 && z1.minutesTotal === 50 && z1.byTask.length === 1 && z1.byTask[0].title === '张三的任务B',
      z1.byTask);

    const aAll = (await api('GET', '/api/pomodoro/stats?days=30&owner=all', admin)).json.data;
    check('管理员 ?owner=all：total=4、minutesTotal=150，任务标题跨用户正确解析',
      aAll.total === 4 && aAll.minutesTotal === 150 &&
      aAll.byTask.length === 3 &&
      aAll.byTask[0].title === '管理员的任务A' && aAll.byTask[0].minutes === 55 && aAll.byTask[0].share === 37 &&
      aAll.byTask[1].taskId === 2 && aAll.byTask[1].title === '张三的任务B' && aAll.byTask[1].minutes === 50 && aAll.byTask[1].share === 33 &&
      aAll.byTask[2].taskId === null && aAll.byTask[2].title === '未绑定任务' && aAll.byTask[2].minutes === 45 && aAll.byTask[2].share === 30,
      aAll.byTask);

    // 时间窗：days=N 表示从 N 天前的 0 点开始（days=1 即昨天 0 点至今）
    const a1d = (await api('GET', '/api/pomodoro/stats?days=1', admin)).json.data;
    check('days 参数生效并在响应中回显（days=1 从昨天 0 点起：3 次 / 100 分钟）',
      a1d.days === 1 && a1d.total === 3 && a1d.minutesTotal === 100 &&
      a1d.byTask.length === 2 && a1d.byTask[0].minutes === 55, { days: a1d.days, total: a1d.total, byTask: a1d.byTask });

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
