/* ============================================================
   每周复盘 · 接口测试（本地替身，绝不访问真实数据库）
   ------------------------------------------------------------
   覆盖：
     · GET /api/review/weekly：鉴权、周一到周日的周期口径、7 天趋势、到期完成率、分类分布、专注投入、与上周对比、规则化小结与建议
     · 周切换参数 week：夹紧未来日期、非法值回落今天、上一周可查看且 nextAnchor 指回本周
     · 数据聚合：新增任务、完成任务（task_events 优先）、重复任务完成留痕、番茄钟只统计 focus
     · 数据隔离：普通用户只看自己；管理员默认只看自己，?owner=all 才汇总全部
     · 降级：没有 task_events 表时退回 tasks.completed_at，返回 countMode=completed_at
     · AI 点评：未配置 AI_API_KEY 时 503 NO_AI_KEY，且不影响数据版接口
   运行：node scripts/test-weekly-review.js
   ============================================================ */
'use strict';

const { spawn } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MOCK_PORT = Number(process.env.TEST_MOCK_PORT || 3318);
const APP_PORT = Number(process.env.TEST_APP_PORT || 3454);
const APP2_PORT = Number(process.env.TEST_APP2_PORT || 3455);
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const APP = `http://127.0.0.1:${APP_PORT}`;
const APP2 = `http://127.0.0.1:${APP2_PORT}`;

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

async function login(name, entry, base = APP) {
  const r = await req('POST', base + '/api/login', { body: { name, entry, password: 'test1234' } });
  if (r.status !== 200) throw new Error(`登录失败 ${name}: ${r.status} ${r.text}`);
  return cookieFrom(r);
}

// 北京时间日期工具（与服务端默认时区口径一致）
function bjDate(offsetDays = 0) {
  return new Date(Date.now() + 480 * 60000 + offsetDays * 86400000).toISOString().slice(0, 10);
}
function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
function weekdayOf(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}
function weekStartOf(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return addDays(dateStr, -((dow + 6) % 7));
}

function spawnApp(port) {
  const logs = [];
  const env = Object.assign({}, process.env, {
    PORT: String(port), VERCEL: '1', NODE_ENV: 'test', TRUST_PROXY: 'false',
    SUPABASE_URL: MOCK, SUPABASE_SERVICE_ROLE_KEY: 'test-service-role', SUPABASE_ANON_KEY: '',
    SESSION_SECRET: 'test-session-secret-0123456789', SITE_PASSWORD: 'test1234',
    VISITOR_AUTH_ENABLED: '1', ADMIN_VISITOR_NAMES: '顾帅涛', AI_API_KEY: '', DEEPSEEK_API_KEY: ''
  });
  const proc = spawn(process.execPath, [path.join(ROOT, 'main.js')], {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe']
  });
  proc.stderr.on('data', (d) => logs.push('[app] ' + d.toString().trim()));
  return { proc, logs };
}

async function main() {
  const today = bjDate(0);
  const mon = weekStartOf(today);
  const sun = addDays(mon, 6);
  const yDay = bjDate(-1);
  const d2 = bjDate(-2);
  const yInWeek = yDay >= mon && yDay <= sun;
  const d2InWeek = d2 >= mon && d2 <= sun;
  console.log(`今天=${today}（${weekdayOf(today)}），本周=${mon} ~ ${sun}，yInWeek=${yInWeek} d2InWeek=${d2InWeek}`);

  const mock = spawn(process.execPath, [path.join(__dirname, 'owner-mock.js')], {
    cwd: ROOT, env: Object.assign({}, process.env, { MOCK_PORT: String(MOCK_PORT) }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const mockLog = [];
  mock.stderr.on('data', (d) => mockLog.push('[mock] ' + d.toString().trim()));

  const app1 = spawnApp(APP_PORT);
  let app2 = null;

  try {
    const ok = (await waitReady(MOCK + '/__dump')) && (await waitReady(APP + '/api/auth/status'));
    if (!ok) { console.error('服务启动失败\n' + [...app1.logs, ...mockLog].join('\n')); throw new Error('startup failed'); }

    const admin = await login('顾帅涛', 'admin');
    const zhang = await login('张三', 'student');
    const get = (p, cookie) => api('GET', p, cookie).then((r) => r.json && r.json.data);

    // ============ A. 鉴权与基线结构 ============
    console.log('\n[A] 鉴权与基线结构');
    const unauth = await api('GET', '/api/review/weekly', '');
    check('未登录读取周复盘 → 401', unauth.status === 401, unauth.status);
    const unauthAi = await api('POST', '/api/review/weekly/ai', '', { week: today });
    check('未登录调用 AI 点评 → 401', unauthAi.status === 401, unauthAi.status);
    const noKey = await api('POST', '/api/review/weekly/ai', admin, { week: today });
    check('未配置 AI_API_KEY → 503 NO_AI_KEY 且 configured=false',
      noKey.status === 503 && noKey.json.code === 'NO_AI_KEY' && noKey.json.configured === false, noKey.json);

    const a0raw = await api('GET', '/api/review/weekly', admin);
    check('登录后读取成功，success=true', a0raw.status === 200 && a0raw.json.success === true, a0raw.status);
    const a0 = a0raw.json.data;
    check('周期口径：周一 ~ 周日，start=本周一、end=本周日',
      a0.week.start === mon && a0.week.end === sun && a0.week.isCurrent === true && a0.week.today === today &&
      a0.week.prevAnchor === addDays(mon, -1) && a0.week.nextAnchor === null, a0.week);
    check('daily 固定 7 天（周一到周日），日期连续且 weekday 正确',
      Array.isArray(a0.daily) && a0.daily.length === 7 &&
      a0.daily.every((d, i) => d.date === addDays(mon, i) && d.weekday === ['周一', '周二', '周三', '周四', '周五', '周六', '周日'][i]),
      a0.daily);
    check('管理员基线：本周完成 0、新增 0、到期 0（种子数据不在本周）',
      a0.completed === 0 && a0.created === 0 &&
      a0.due.total === 0 && a0.due.done === 0 && a0.due.pending === 0 && a0.due.rate === 0,
      { completed: a0.completed, created: a0.created, due: a0.due });
    const a0Focus = yInWeek ? 25 : 0;
    check('管理员基线专注：昨天那次 25 分钟按是否落在本周计入，byTask 为「管理员的任务A」',
      a0.pomodoro.minutes === a0Focus && a0.pomodoro.count === (yInWeek ? 1 : 0) &&
      (a0Focus === 0 || (a0.pomodoro.byTask.length === 1 && a0.pomodoro.byTask[0].taskId === 1 &&
        a0.pomodoro.byTask[0].title === '管理员的任务A' && a0.pomodoro.byTask[0].minutes === 25)),
      a0.pomodoro);
    check('管理员基线上周专注与完成数回填正确',
      a0.prev.completed === 0 && a0.prev.created === 0 && a0.prev.pomodoroMinutes === (yInWeek ? 0 : 25),
      a0.prev);
    check('基线分类为空、countMode=events、无降级',
      Array.isArray(a0.categories) && a0.categories.length === 0 &&
      a0.countMode === 'events' && a0.degraded.task_events === false && a0.degraded.pomodoro === false,
      { categories: a0.categories, countMode: a0.countMode, degraded: a0.degraded });
    check('小结与建议字段齐全（有专注无完成时如实说明）',
      typeof a0.summary === 'string' && a0.summary.includes('本周共完成 0 项任务') &&
      Array.isArray(a0.suggestions) && a0.suggestions.length >= 1 && a0.suggestions.length <= 3,
      { summary: a0.summary, suggestions: a0.suggestions });
    check('daily 中昨天的专注分钟与总计一致',
      a0.daily.reduce((s, d) => s + d.minutes, 0) === a0.pomodoro.minutes,
      a0.daily);

    // ============ B. 周切换参数 ============
    console.log('\n[B] 周切换参数（week）');
    const p0 = await get('/api/review/weekly?week=' + encodeURIComponent(today), admin);
    check('week=今天 与不传参数一致（同一周）', p0.week.start === mon && p0.week.end === sun, p0.week);
    const future = await get('/api/review/weekly?week=2099-01-01', admin);
    check('未来日期被夹紧到今天所在周，isCurrent=true',
      future.week.start === mon && future.week.isCurrent === true, future.week);
    const bad = await get('/api/review/weekly?week=not-a-date', admin);
    check('非法 week 参数回落到今天所在周', bad.week.start === mon && bad.week.isCurrent === true, bad.week);

    const prevAnchor = addDays(mon, -1);
    const prev = await get('/api/review/weekly?week=' + prevAnchor, admin);
    check('查看上一周：start=上周一、end=上周日、isCurrent=false',
      prev.week.start === addDays(mon, -7) && prev.week.end === prevAnchor && prev.week.isCurrent === false, prev.week);
    check('上一周的 nextAnchor 指回本周（即本周一），prevAnchor 再往前一周',
      prev.week.nextAnchor === mon && prev.week.prevAnchor === addDays(mon, -8), prev.week);

    const far = await get('/api/review/weekly?week=2025-01-08', admin);
    check('空周（2025-01-06 周一 ~ 2025-01-12 周日）：各项为 0，daily 全部为 0',
      far.week.start === '2025-01-06' && far.week.end === '2025-01-12' &&
      far.completed === 0 && far.created === 0 && far.due.total === 0 &&
      far.pomodoro.minutes === 0 && far.pomodoro.count === 0 &&
      far.daily.length === 7 && far.daily.every((d) => d.completed === 0 && d.minutes === 0) &&
      far.categories.length === 0, far);
    check('空周小结为中性说明，仍给出建议（2 条）',
      far.summary.includes('还没有留下记录') && far.suggestions.length === 2, far.suggestions);

    // ============ C. 新增 / 完成 / 到期完成率 / 分类 ============
    console.log('\n[C] 新增任务 + 完成任务 + 到期统计');
    const todayAfter = bjDate(0);

    const mkA = await api('POST', '/api/tasks', admin, { title: '周复盘-已完成', priority: '高', category: '学习', dueDate: today });
    const idA = mkA.json && mkA.json.data && mkA.json.data.id;
    check('创建任务 A（今天到期、分类学习）成功', mkA.status === 200 && !!idA, mkA.json);
    const doneA = await api('PATCH', '/api/tasks/' + idA, admin, { completed: true });
    check('完成任务 A 成功', doneA.status === 200 && doneA.json.data.completed === true, doneA.status);

    const mkB = await api('POST', '/api/tasks', admin, { title: '周复盘-未完成', priority: '中', dueDate: today });
    const idB = mkB.json && mkB.json.data && mkB.json.data.id;
    const mkC = await api('POST', '/api/tasks', admin, { title: '周复盘-下周到期', priority: '低', dueDate: addDays(today, 7) });
    const idC = mkC.json && mkC.json.data && mkC.json.data.id;
    check('创建任务 B（今天到期未完成）与 C（下周到期）成功', !!idB && !!idC, { idB, idC });

    const a1 = await get('/api/review/weekly', admin);
    check('本周新增 = 3（A/B/C 都在本周创建）',
      a1.created === a0.created + 3, { created: a1.created, base: a0.created });
    check('本周完成 = 1（任务 A 完成事件）', a1.completed === 1, a1.completed);
    check('到期统计：本周到期 2 项（A、B），完成 1 项，未完成 1 项，完成率 50%（C 在下周不计入）',
      a1.due.total === 2 && a1.due.done === 1 && a1.due.pending === 1 && a1.due.rate === 50, a1.due);
    check('分类分布：学习 1 项占 100%',
      a1.categories.length === 1 && a1.categories[0].name === '学习' &&
      a1.categories[0].count === 1 && a1.categories[0].share === 100, a1.categories);
    const todayRow1 = a1.daily.find((d) => d.date === todayAfter);
    check('daily 今天完成 1 项', !!todayRow1 && todayRow1.completed === 1, todayRow1);
    check('recentDone 最近完成包含「周复盘-已完成」与分类学习',
      a1.recentDone.length >= 1 && a1.recentDone[0].taskId === idA &&
      a1.recentDone[0].title === '周复盘-已完成' && a1.recentDone[0].category === '学习' &&
      a1.recentDone[0].date === today, a1.recentDone);
    check('小结：比上周多 1 项 + 到期完成率 50% + 还有 1 项未完成',
      a1.summary.includes('本周共完成 1 项任务') && a1.summary.includes('比上周多 1 项') &&
      a1.summary.includes('到期任务 2 项') && a1.summary.includes('完成率 50%') &&
      a1.summary.includes('还有 1 项未完成'), a1.summary);
    check('小结：点出完成最多的日子与占比最高的分类',
      a1.summary.includes('完成最多的是' + weekdayOf(todayAfter) + '（1 项）') &&
      a1.summary.includes('「学习」最多，占 100%'), a1.summary);
    check('建议：提醒还有 1 项到期任务未完成',
      a1.suggestions.length >= 1 && a1.suggestions[0].includes('还有 1 项到期的任务没完成'), a1.suggestions);
    check('与上周对比：上周完成 0、上周到期 0',
      a1.prev.completed === 0 && a1.prev.due.total === 0 && a1.prev.created === 0, a1.prev);

    // ============ D. 番茄钟（只统计 focus，且按任务聚合） ============
    console.log('\n[D] 专注投入（番茄钟绑定任务）');
    const pom = await api('POST', '/api/pomodoro', admin, { duration: 40, type: 'focus', taskId: idA });
    check('提交 40 分钟专注并绑定任务 A 成功', pom.status === 200 && pom.json.data.task_id === idA, pom.json);
    const rest = await api('POST', '/api/pomodoro', admin, { duration: 10, type: 'short' });
    check('提交 10 分钟休息记录成功', rest.status === 200 && rest.json.data.mode === 'short', rest.json);

    const a2 = await get('/api/review/weekly', admin);
    check('专注总时长 +40 分钟、次数 +1（休息不计入）',
      a2.pomodoro.minutes === a1.pomodoro.minutes + 40 && a2.pomodoro.count === a1.pomodoro.count + 1,
      { before: a1.pomodoro, after: a2.pomodoro });
    check('专注排行第一名是「周复盘-已完成」40 分钟，第二名是「管理员的任务A」25 分钟（若在本周）',
      a2.pomodoro.byTask[0].taskId === idA && a2.pomodoro.byTask[0].title === '周复盘-已完成' &&
      a2.pomodoro.byTask[0].minutes === 40 && a2.pomodoro.byTask[0].count === 1 &&
      (!yInWeek || (a2.pomodoro.byTask[1] && a2.pomodoro.byTask[1].taskId === 1 && a2.pomodoro.byTask[1].minutes === 25)),
      a2.pomodoro.byTask);
    const todayRow2 = a2.daily.find((d) => d.date === todayAfter);
    check('daily 今天专注 40 分钟，7 天合计等于总时长',
      !!todayRow2 && todayRow2.minutes === 40 &&
      a2.daily.reduce((s, d) => s + d.minutes, 0) === a2.pomodoro.minutes, { today: todayRow2, daily: a2.daily });

    // ============ E. 重复任务：完成留痕（事件计数） ============
    console.log('\n[E] 重复任务完成：每次打卡都计数');
    const mkR = await api('POST', '/api/tasks', admin, {
      title: '周复盘-每日打卡', priority: '中', category: '工作', dueDate: today, repeatType: 'daily'
    });
    const idR = mkR.json && mkR.json.data && mkR.json.data.id;
    check('创建每天重复任务（今天到期、分类工作）成功', mkR.status === 200 && !!idR, mkR.json);
    const doneR = await api('PATCH', '/api/tasks/' + idR, admin, { completed: true });
    check('完成重复任务成功（返回完成态）', doneR.status === 200 && doneR.json.data.completed === true, doneR.status);
    const allTasks = (await api('GET', '/api/tasks', admin)).json.data || [];
    const nextDue = addDays(today, 1);
    const nextInWeek = nextDue >= mon && nextDue <= sun;
    check('重复任务完成后自动生成下一次（due_date=明天）',
      allTasks.some((t) => t.title === '周复盘-每日打卡' && t.due_date === nextDue && !t.completed), nextDue);

    const a3 = await get('/api/review/weekly', admin);
    check('完成数 +1（重复任务打卡计入 task_events）', a3.completed === a2.completed + 1, { before: a2.completed, after: a3.completed });
    // 重复任务本身 + 自动生成的下一周期，都会在本周 created_at 内
    check('新增数 +2（重复任务本身 + 自动生成的下一周期）',
      a3.created === a2.created + 2, { before: a2.created, after: a3.created });
    check('到期统计：本次到期完成 +1；若明天仍在同一周，新生成的下一周期计入未完成',
      a3.due.total === a2.due.total + 1 + (nextInWeek ? 1 : 0) &&
      a3.due.done === a2.due.done + 1 &&
      a3.due.pending === a2.due.pending + (nextInWeek ? 1 : 0),
      { before: a2.due, after: a3.due, nextInWeek });
    check('分类分布出现「工作」1 项（学习 1 项、工作 1 项，各占 50%）',
      a3.categories.length === 2 &&
      a3.categories.find((c) => c.name === '学习' && c.count === 1 && c.share === 50) &&
      a3.categories.find((c) => c.name === '工作' && c.count === 1 && c.share === 50), a3.categories);

    // ============ F. 数据隔离 ============
    console.log('\n[F] 数据隔离');
    const z0 = await get('/api/review/weekly', zhang);
    const zFocus = yInWeek ? 50 : 0;
    check('张三只看到自己的数据：完成 0、新增 0、到期 0、分类为空',
      z0.completed === 0 && z0.created === 0 && z0.due.total === 0 && z0.categories.length === 0, z0);
    check('张三的专注为昨天 50 分钟（张三的任务B），不含管理员的任何记录',
      z0.pomodoro.minutes === zFocus && z0.pomodoro.count === (yInWeek ? 1 : 0) &&
      (zFocus === 0 || (z0.pomodoro.byTask.length === 1 && z0.pomodoro.byTask[0].title === '张三的任务B' &&
        z0.pomodoro.byTask[0].minutes === 50)), z0.pomodoro);
    check('张三看不到管理员的分类（学习/工作）与 recentDone',
      z0.categories.every((c) => c.name !== '学习' && c.name !== '工作') && z0.recentDone.length === 0, z0);

    check('管理员默认范围不含李四的完成记录（完成数=2，分类无生活）',
      a3.completed === 2 && a3.categories.every((c) => c.name !== '生活'), { completed: a3.completed, categories: a3.categories });

    const all = await get('/api/review/weekly?owner=all', admin);
    const liCompleted = d2InWeek ? 1 : 0;
    check('管理员 ?owner=all：完成数 = 管理员 2 + 李四 ' + liCompleted + '（无完成事件的用户不加）',
      all.completed === 2 + liCompleted, { all: all.completed, liCompleted });
    check('管理员 ?owner=all：专注 = 管理员 ' + a3.pomodoro.minutes + ' + 张三 ' + zFocus + ' 分钟，按任务汇总',
      all.pomodoro.minutes === a3.pomodoro.minutes + zFocus &&
      all.pomodoro.count === a3.pomodoro.count + (yInWeek ? 1 : 0) &&
      all.pomodoro.byTask.some((t) => t.title === '周复盘-已完成' && t.minutes === 40) &&
      (zFocus === 0 || all.pomodoro.byTask.some((t) => t.title === '张三的任务B' && t.minutes === 50)),
      { minutes: all.pomodoro.minutes, byTask: all.pomodoro.byTask });
    check('管理员 ?owner=all：分类包含李四的「生活」（若李四的完成记录在本周）',
      liCompleted === 0 || all.categories.some((c) => c.name === '生活' && c.count === 1), all.categories);
    const allDue = all.due;
    const ownDue = a3.due;
    check('管理员 ?owner=all：到期任务数不少于只查看自己时（含张三 seed 任务若在本周）',
      allDue.total >= ownDue.total, { allDue, ownDue });

    // ============ G. 降级：没有 task_events 表 ============
    console.log('\n[G] 降级：缺少 task_events 表时按 completed_at 统计');
    const hid = await req('POST', MOCK + '/__hide-events?on=1');
    check('mock 切换隐藏 task_events 成功', hid.status === 200 && hid.json.hideEvents === true, hid.json);

    app2 = spawnApp(APP2_PORT);
    const ok2 = await waitReady(APP2 + '/api/auth/status');
    if (!ok2) { console.error('第二个应用启动失败\n' + app2.logs.join('\n')); throw new Error('app2 failed'); }
    const admin2 = await login('顾帅涛', 'admin', APP2);
    const dgRaw = await req('GET', APP2 + '/api/review/weekly', { cookie: admin2 });
    const dg = dgRaw.json && dgRaw.json.data;
    check('缺表时接口仍 200 可用，并标记 countMode=completed_at、degraded.task_events=true',
      dgRaw.status === 200 && dg && dg.countMode === 'completed_at' && dg.degraded.task_events === true &&
      dg.degraded.pomodoro === false, dg && { countMode: dg.countMode, degraded: dg.degraded });
    check('缺表时完成数按 completed_at 统计：本周完成 2 项（任务 A 与重复任务本次打卡）',
      dg && dg.completed === 2, dg && dg.completed);
    const dgToday = dg && dg.daily.find((d) => d.date === today);
    check('缺表时 daily 今天完成 2 项、分类含学习与工作',
      !!dgToday && dgToday.completed === 2 &&
      dg.categories.length === 2 &&
      dg.categories.some((c) => c.name === '学习' && c.count === 1) &&
      dg.categories.some((c) => c.name === '工作' && c.count === 1),
      { today: dgToday, categories: dg && dg.categories });
    // 缺少 task_events 时 ownerReady=false（v9 语义整体降级为共享范围），专注会包含张三那 50 分钟
    check('缺表时专注统计与小结不受影响（共享范围含张三的 50 分钟，小结含番茄钟次数、无 undefined）',
      dg && dg.pomodoro.minutes === a3.pomodoro.minutes + zFocus &&
      dg.pomodoro.count === a3.pomodoro.count + (yInWeek ? 1 : 0) &&
      typeof dg.summary === 'string' && dg.summary.includes('本周共完成 2 项任务') &&
      dg.summary.includes(`（${dg.pomodoro.count} 次番茄钟）`) && !dg.summary.includes('undefined'),
      { dg: dg && { minutes: dg.pomodoro.minutes, count: dg.pomodoro.count }, expect: a3.pomodoro.minutes + zFocus, summary: dg && dg.summary });

    console.log(`\n===== 测试结果：通过 ${passed} 项，失败 ${failures.length} 项 =====`);
    if (failures.length) {
      failures.forEach((f) => console.log('  x ' + f));
      process.exitCode = 1;
    }
  } finally {
    try { if (app2) app2.proc.kill(); } catch (_) {}
    try { app1.proc.kill(); } catch (_) {}
    try { mock.kill(); } catch (_) {}
    await new Promise((r) => setTimeout(r, 150));
  }
}

main().catch((err) => {
  console.error('\n测试执行异常：', (err && err.stack) || err);
  process.exitCode = 1;
});
