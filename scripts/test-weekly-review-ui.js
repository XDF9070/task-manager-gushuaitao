/* ============================================================
   第 4 步 · 每周复盘 + AI 批量创建任务 · 界面验收（本地替身 + 桩 AI 上游 + headless Chrome）
   ------------------------------------------------------------
   覆盖：
     · 数据分析页顶部「每周复盘」：周范围、5 项指标、每日完成柱状图、分类分布、专注投入、小结与建议
     · 周切换：上一周 / 下一周 / 回到本周，按钮可用态与徽标同步
     · AI 点评：真实走 /api/review/weekly/ai → 桩上游返回内容渲染；上游 500 时只提示错误、不影响数据版；切周清空上一周点评
     · AI 批量创建任务（/api/ai/plan + 预览列表）：拆解 → 取消勾选 → 改标题 → 写入；同标题去重；上游失败提示
     · 1366 / 1024 / 768 / 390 宽度无横向溢出，指标卡与面板列数随断点变化
   截图保存到 output/review/
   运行：node scripts/test-weekly-review-ui.js
   ============================================================ */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const MOCK_PORT = Number(process.env.TEST_MOCK_PORT || 3317);
const APP_PORT = Number(process.env.TEST_APP_PORT || 3459);
const CDP_PORT = Number(process.env.TEST_CDP_PORT || 9559);
const STUB_PORT = Number(process.env.TEST_STUB_PORT || 3417);
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const APP = `http://127.0.0.1:${APP_PORT}`;
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const SHOTS = path.join(ROOT, 'output', 'review');
const WIDTHS = [1366, 1024, 768, 390];

fs.mkdirSync(SHOTS, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log('  PASS  ' + name); }
  else {
    failures.push(name + (detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''));
    console.log('  FAIL  ' + name + (detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''));
  }
}

function getJSON(p) {
  return new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port: CDP_PORT, path: p }, (r) => {
      let d = ''; r.on('data', (c) => (d += c));
      r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}
function putJSON(p) {
  return new Promise((res, rej) => {
    const q = http.request({ host: '127.0.0.1', port: CDP_PORT, path: p, method: 'PUT' }, (r) => {
      let d = ''; r.on('data', (c) => (d += c));
      r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } });
    });
    q.on('error', rej); q.end();
  });
}
async function waitReady(url, tries = 80) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.status < 500) return true; } catch (_) {}
    await sleep(200);
  }
  return false;
}
async function mockDump() {
  const r = await fetch(MOCK + '/__dump');
  return r.json();
}
async function loginCookie(name, entry) {
  const res = await fetch(APP + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, entry, password: 'test1234' })
  });
  const sc = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie') || ''];
  const hit = sc.map((s) => s.split(';')[0].trim()).find((s) => s.startsWith('tm_session='));
  if (!hit) throw new Error('登录失败：' + res.status);
  return hit;
}
async function apiGet(p, cookie) {
  const r = await fetch(APP + p, { headers: { Cookie: cookie } });
  return r.json();
}

// 北京时间日期工具
function bjDate(offsetDays = 0) {
  return new Date(Date.now() + 480 * 60000 + offsetDays * 86400000).toISOString().slice(0, 10);
}
function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
function weekStartOf(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return addDays(dateStr, -((dow + 6) % 7));
}
const dotDate = (d) => String(d).replace(/-/g, '.');

// 桩 AI 上游：同时模拟 /models 与 /chat/completions
const stub = { mode: 'ok', calls: [] };
function startStub() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        if (req.method === 'GET' && req.url.startsWith('/models')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ object: 'list', data: [{ id: 'stub-model' }] }));
        }
        if (req.method === 'POST' && req.url === '/chat/completions') {
          let json = {};
          try { json = JSON.parse(body); } catch (_) {}
          const sys = (json.messages && json.messages[0] && json.messages[0].content) || '';
          const user = (json.messages && json.messages[1] && json.messages[1].content) || '';
          stub.calls.push({ sys, user });
          if (stub.mode === 'fail') {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: { message: 'stub upstream error' } }));
          }
          let content = '好的';
          if (sys.includes('任务拆解助手')) {
            content = JSON.stringify({
              tasks: [
                { title: '背六级单词 200 个', priority: '高', due_date: bjDate(1), description: '早上 30 分钟' },
                { title: '精听一篇听力', priority: '中', due_date: bjDate(1), description: '睡前 20 分钟' },
                { title: '写一篇六级作文', priority: '中', due_date: null, description: '限时 30 分钟' }
              ]
            });
          } else if (sys.includes('学习与任务管理教练')) {
            content = '1. 本周完成节奏稳健，值得肯定。\n2. 还有 1 项到期任务没完成，建议优先顺延处理。\n- 下周保持每天推进 1 项，并给重要任务留出专注时段。';
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
        }
        res.writeHead(404); res.end('not found');
      });
    });
    srv.listen(STUB_PORT, '127.0.0.1', () => resolve(srv));
  });
}

async function main() {
  let today = bjDate(0);
  let mon = weekStartOf(today);
  let sun = addDays(mon, 6);
  let prevMon = addDays(mon, -7);
  let prevSun = addDays(mon, -1);
  let yInWeek = false;
  let todayIdx = 0;
  // 跨零点运行时重新按页面/接口返回的「今天」校准日期口径
  const refreshDates = () => {
    mon = weekStartOf(today);
    sun = addDays(mon, 6);
    prevMon = addDays(mon, -7);
    prevSun = addDays(mon, -1);
    yInWeek = bjDate(-1) >= mon && bjDate(-1) <= sun;
    const [y, m, d] = today.split('-').map(Number);
    todayIdx = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
  };
  refreshDates();

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-review-'));
  const log = [];
  const mock = spawn(process.execPath, [path.join(__dirname, 'owner-mock.js')], {
    cwd: ROOT, env: Object.assign({}, process.env, { MOCK_PORT: String(MOCK_PORT) }), stdio: ['ignore', 'pipe', 'pipe']
  });
  mock.stderr.on('data', (d) => log.push('[mock] ' + d.toString().trim()));

  const stubSrv = await startStub();

  const appEnv = Object.assign({}, process.env, {
    PORT: String(APP_PORT), VERCEL: '1', NODE_ENV: 'test', TRUST_PROXY: 'false',
    SUPABASE_URL: MOCK, SUPABASE_SERVICE_ROLE_KEY: 'test-service-role', SUPABASE_ANON_KEY: '',
    SESSION_SECRET: 'test-session-secret-0123456789', SITE_PASSWORD: 'test1234',
    VISITOR_AUTH_ENABLED: '1', ADMIN_VISITOR_NAMES: '顾帅涛',
    AI_API_KEY: 'test-key', DEEPSEEK_API_KEY: '', AI_API_BASE: `http://127.0.0.1:${STUB_PORT}`,
    AI_MODEL: 'stub-model', AI_TIMEOUT_MS: '6000'
  });
  const server = spawn(process.execPath, [path.join(ROOT, 'main.js')], {
    cwd: ROOT, env: appEnv, stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stderr.on('data', (d) => log.push('[app] ' + d.toString().trim()));

  let chrome = null;
  let ws = null;
  try {
    const ok = (await waitReady(MOCK + '/__dump')) && (await waitReady(APP + '/api/auth/status'));
    if (!ok) { console.error('服务启动失败\n' + log.join('\n')); throw new Error('startup'); }

    const adminCookie = await loginCookie('顾帅涛', 'admin');

    chrome = spawn(CHROME, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--hide-scrollbars', '--mute-audio',
      `--user-data-dir=${profile}`, `--remote-debugging-port=${CDP_PORT}`, 'about:blank'
    ], { stdio: 'ignore' });

    let ready = false;
    for (let i = 0; i < 80; i++) { try { await getJSON('/json/version'); ready = true; break; } catch (_) { await sleep(250); } }
    if (!ready) throw new Error('Chrome 启动失败');

    const target = await putJSON('/json/new?about:blank');
    ws = new WebSocket(target.webSocketDebuggerUrl);
    let seq = 0;
    const pending = new Map();
    const pageErrors = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        pageErrors.push(((d.exception && d.exception.description) || d.text || '').split('\n')[0]);
      }
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      }
    });
    await new Promise((r) => ws.addEventListener('open', r, { once: true }));
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) {
        throw new Error('eval: ' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text));
      }
      return r.result.value;
    };
    const viewport = async (w, h) => {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: h || (w < 600 ? 844 : 900), deviceScaleFactor: 1, mobile: w < 600 });
      await sleep(550);
    };
    const nav = async (url, wait = 2400) => { await send('Page.navigate', { url }); await sleep(wait); };
    const shot = async (name) => {
      const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      fs.writeFileSync(path.join(SHOTS, name), Buffer.from(r.data, 'base64'));
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await viewport(1366, 900);

    // ---------- 登录并准备本周数据 ----------
    console.log('\n[A] 登录并准备本周数据');
    await nav(APP + '/login');
    const loginRes = await evaluate(`fetch('/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ name: '顾帅涛', entry: 'admin', password: 'test1234' })
    }).then(r => r.json()).then(j => j.success === true)`);
    check('管理员登录成功', loginRes === true);
    await nav(APP + '/');
    const prep = await evaluate(`(async () => {
      const post = (u, b) => fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(b) }).then(r => r.json());
      const patch = (u, b) => fetch(u, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(b) }).then(r => r.json());
      const bj = (n) => new Date(Date.now() + 480 * 60000 + n * 86400000).toISOString().slice(0, 10);
      const a = await post('/api/tasks', { title: '复盘UI-已完成', priority: '高', category: '学习', dueDate: bj(0) });
      const done = await patch('/api/tasks/' + a.data.id, { completed: true });
      const b = await post('/api/tasks', { title: '复盘UI-未完成', priority: '中', dueDate: bj(0) });
      const p = await post('/api/pomodoro', { duration: 30, type: 'focus', taskId: a.data.id });
      return { aId: a.data.id, bId: b.data.id, done: done.data.completed, pom: p.success };
    })()`);
    check('准备数据：创建 2 个今天到期任务、完成 1 个、提交 30 分钟专注',
      prep.done === true && prep.pom === true && !!prep.aId && !!prep.bId, prep);

    await nav(APP + '/');
    await evaluate(`document.querySelector('.nav-item[data-nav="analytics"]').click()`);
    await sleep(1500);

    // ---------- B. 周复盘渲染 ----------
    console.log('\n[B] 数据分析页 · 每周复盘卡片渲染');
    const apiData = (await apiGet('/api/review/weekly', adminCookie)).data;
    if (apiData.week.today !== today) { today = apiData.week.today; refreshDates(); }
    const snapCode = `(() => {
      const q = (s) => document.querySelector(s);
      const qa = (s) => [...document.querySelectorAll(s)];
      return {
        viewVisible: !document.getElementById('viewAnalytics').hidden,
        range: q('#wrRange').textContent.trim(),
        badgeHidden: q('#wrBadge').hidden,
        badgeText: q('#wrBadge').textContent.trim(),
        backHidden: q('#wrBackCur').hidden,
        nextDisabled: q('#wrNext').disabled,
        prevDisabled: q('#wrPrev').disabled,
        kpis: Object.fromEntries(qa('#wrKpis .wr-kpi').map(el => [el.dataset.wrKpi, {
          label: el.querySelector('.wr-kpi-label').textContent.trim(),
          value: el.querySelector('.wr-kpi-value b').textContent.trim(),
          unit: el.querySelector('.wr-kpi-value i') ? el.querySelector('.wr-kpi-value i').textContent.trim() : '',
          sub: el.querySelector('.wr-kpi-sub').textContent.trim(),
          cls: el.querySelector('.wr-kpi-sub').className
        }])),
        dailySub: q('#wrDailySub').textContent.trim(),
        daily: qa('#wrDaily .wr-bar-col').map(el => ({
          val: el.querySelector('.wr-bar-val').textContent.trim(),
          day: el.querySelector('.wr-bar-day').textContent.trim(),
          date: el.querySelector('.wr-bar-date').textContent.trim(),
          today: el.classList.contains('is-today'),
          barH: el.querySelector('.wr-bar-track i').style.height
        })),
        cats: qa('#wrCats .wr-cat-row').map(el => ({
          name: el.querySelector('.wr-cat-name').textContent.trim(),
          val: el.querySelector('.wr-cat-val').textContent.trim()
        })),
        catsEmpty: q('#wrCats .wr-empty') ? q('#wrCats .wr-empty').textContent.trim() : '',
        focusBig: q('#wrFocus .wr-focus-big b') ? q('#wrFocus .wr-focus-big b').textContent.trim() : '',
        focusMeta: q('#wrFocus .wr-focus-meta') ? q('#wrFocus .wr-focus-meta').textContent.trim() : '',
        focusItems: qa('#wrFocus .wr-focus-item').map(el => el.querySelector('.wr-focus-name').textContent.trim() + '|' + el.querySelector('.wr-focus-min').textContent.trim()),
        focusEmpty: q('#wrFocus .wr-empty') ? q('#wrFocus .wr-empty').textContent.trim() : '',
        summary: q('#wrSummary').textContent.trim(),
        tips: qa('#wrTips li').map(el => el.textContent.trim()),
        aiHintHidden: q('#wrAiHint').hidden,
        aiBtnText: q('#wrAiBtnText').textContent.trim(),
        aiBtnDisabled: q('#wrAiBtn').disabled,
        aiReplyHidden: q('#wrAiReply').hidden,
        aiReplyHtml: q('#wrAiReply').innerHTML,
        aiErrHidden: q('#wrAiErr').hidden,
        aiErr: q('#wrAiErr').textContent.trim(),
        bannerHidden: q('#wrBanner').hidden,
        bannerText: q('#wrBanner').textContent.trim(),
        bodyHidden: q('#wrBody').hidden
      };
    })()`;

    const s1 = await evaluate(snapCode);
    const expFocus = 30 + (yInWeek ? 25 : 0);
    const expCount = 1 + (yInWeek ? 1 : 0);
    check('周复盘卡片在数据分析页显示，正文可见、无横幅警告', s1.viewVisible && s1.bodyHidden === false && s1.bannerHidden === true, { v: s1.viewVisible, b: s1.bodyHidden, banner: s1.bannerText });
    check('周范围显示为 周一 ~ 周日，带「本周」徽标、回到本周隐藏、下一周禁用',
      s1.range === `${dotDate(mon)} – ${dotDate(sun)}` && s1.badgeHidden === false && s1.badgeText === '本周' &&
      s1.backHidden === true && s1.nextDisabled === true && s1.prevDisabled === false, { range: s1.range, badge: s1.badgeText, next: s1.nextDisabled });
    check('指标卡共 5 项：本周完成 / 到期完成率 / 本周新增 / 到期未完成 / 专注时长',
      Object.keys(s1.kpis).join(',') === 'done,rate,created,pending,focus', Object.keys(s1.kpis));
    check('本周完成：1 项，较上周 +1 项（绿色上升）',
      s1.kpis.done.value === '1' && s1.kpis.done.unit === '项' &&
      s1.kpis.done.sub === '较上周 +1 项' && s1.kpis.done.cls.includes('is-up'), s1.kpis.done);
    check('到期完成率：50%，1/2 项到期任务', s1.kpis.rate.value === '50%' && s1.kpis.rate.sub === '1/2 项到期任务', s1.kpis.rate);
    check('本周新增：2 项，较上周 +2 项', s1.kpis.created.value === '2' && s1.kpis.created.sub === '较上周 +2 项', s1.kpis.created);
    check('到期未完成：1 项（橙色提醒）', s1.kpis.pending.value === '1' && s1.kpis.pending.cls.includes('is-warn') &&
      s1.kpis.pending.sub === '建议顺延或尽快处理', s1.kpis.pending);
    check('专注时长：' + expFocus + ' 分钟（与接口一致），' + expCount + ' 次番茄钟',
      s1.kpis.focus.value === String(apiData.pomodoro.minutes) && s1.kpis.focus.value === String(expFocus) &&
      s1.kpis.focus.sub.indexOf(`${expCount} 次番茄钟`) === 0 &&
      s1.kpis.focus.sub.indexOf(`较上周 +${apiData.pomodoro.minutes} 分钟`) >= 0, s1.kpis.focus);
    check('每日完成：7 列（周一到周日），列高与数值来自真实数据，今天高亮',
      s1.daily.length === 7 && s1.daily.map((d) => d.day).join(',') === '周一,周二,周三,周四,周五,周六,周日' &&
      s1.daily[todayIdx].val === '1' && s1.daily[todayIdx].today === true &&
      s1.daily.every((d, i) => i === todayIdx || d.today === false) &&
      s1.daily[todayIdx].date === `${Number(today.slice(5, 7))}/${Number(today.slice(8, 10))}` &&
      s1.dailySub === '共 1 项', { daily: s1.daily, todayIdx });
    check('每日完成：有完成的柱子高度 > 0，其余为 0% 且显示「·」',
      parseInt(s1.daily[todayIdx].barH, 10) > 0 &&
      s1.daily.every((d, i) => i === todayIdx || (d.barH === '0%' && d.val === '·')),
      s1.daily.map((d) => d.barH));
    check('分类分布：学习 1 项 · 100%', s1.cats.length === 1 && s1.cats[0].name === '学习' && s1.cats[0].val === '1 项 · 100%', s1.cats);
    check('专注面板：大数字 ' + expFocus + ' 分钟，排行含「复盘UI-已完成 30 分钟」',
      s1.focusBig === String(expFocus) && s1.focusItems[0] === '复盘UI-已完成|30 分钟' &&
      (!yInWeek || s1.focusItems.includes('管理员的任务A|25 分钟')), { big: s1.focusBig, items: s1.focusItems });
    check('文字小结：完成 1 项、比上周多 1 项、完成率 50%、还有 1 项未完成、学习占 100%',
      s1.summary.includes('本周共完成 1 项任务') && s1.summary.includes('比上周多 1 项') &&
      s1.summary.includes('到期任务 2 项') && s1.summary.includes('完成率 50%') &&
      s1.summary.includes('还有 1 项未完成') && s1.summary.includes('「学习」最多，占 100%'), s1.summary);
    check('下周建议：至少 1 条，首条提醒还有 1 项到期任务未完成',
      s1.tips.length >= 1 && s1.tips[0].includes('还有 1 项到期的任务没完成'), s1.tips);
    check('AI 点评区初始态：按钮「AI 点评」可点、提示可见、回复与报错隐藏',
      s1.aiBtnText === 'AI 点评' && s1.aiBtnDisabled === false && s1.aiHintHidden === false &&
      s1.aiReplyHidden === true && s1.aiErrHidden === true, { btn: s1.aiBtnText, hint: s1.aiHintHidden, reply: s1.aiReplyHidden });
    await evaluate(`window.scrollTo(0, 0)`);
    await sleep(200);
    await shot('01-review-1366.png');

    // ---------- C. 周切换 ----------
    console.log('\n[C] 上一周 / 下一周 / 回到本周');
    await evaluate(`document.getElementById('wrPrev').click()`);
    await sleep(1300);
    const s2 = await evaluate(snapCode);
    check('上一周：范围变为上周 周一 ~ 周日，徽标隐藏、回到本周按钮出现、下一周可用',
      s2.range === `${dotDate(prevMon)} – ${dotDate(prevSun)}` && s2.badgeHidden === true &&
      s2.backHidden === false && s2.nextDisabled === false, { range: s2.range, badge: s2.badgeHidden, back: s2.backHidden, next: s2.nextDisabled });
    check('上一周：本周数据不会串入（完成 0、新增 0、到期 0、专注 0）',
      s2.kpis.done.value === '0' && s2.kpis.created.value === '0' &&
      s2.kpis.rate.value === '0%' && s2.kpis.rate.sub === '本周无到期任务' &&
      s2.kpis.pending.value === '0' && s2.kpis.focus.value === '0', s2.kpis);
    check('上一周：每日柱子全部为 0，分类与专注面板显示空态',
      s2.daily.every((d) => d.val === '·' && d.barH === '0%') && s2.daily.every((d) => d.today === false) &&
      s2.cats.length === 0 && s2.catsEmpty === '本周还没有完成的任务' &&
      s2.focusEmpty.includes('本周还没有专注记录'), { cats: s2.catsEmpty, focus: s2.focusEmpty });
    check('上一周：小结为中性说明（还没有留下记录），仍给出 2 条建议',
      s2.summary.includes('还没有留下记录') && s2.tips.length === 2, { summary: s2.summary, tips: s2.tips });
    await evaluate(`window.scrollTo(0, 0)`);
    await sleep(200);
    await shot('02-review-prevweek-1366.png');

    await evaluate(`document.getElementById('wrNext').click()`);
    await sleep(1300);
    const s3 = await evaluate(snapCode);
    check('下一周回到本周：范围恢复、徽标重新显示、下一周重新禁用、完成数恢复 1',
      s3.range === `${dotDate(mon)} – ${dotDate(sun)}` && s3.badgeHidden === false &&
      s3.nextDisabled === true && s3.backHidden === true && s3.kpis.done.value === '1', { range: s3.range, done: s3.kpis.done });

    await evaluate(`document.getElementById('wrPrev').click()`);
    await sleep(1200);
    await evaluate(`document.getElementById('wrBackCur').click()`);
    await sleep(1200);
    const s4 = await evaluate(snapCode);
    check('回到本周：从上一周一键返回当前周',
      s4.range === `${dotDate(mon)} – ${dotDate(sun)}` && s4.badgeHidden === false &&
      s4.backHidden === true && s4.kpis.done.value === '1', { range: s4.range, badge: s4.badgeHidden });

    // ---------- D. AI 点评 ----------
    console.log('\n[D] AI 点评（真实接口 + 桩上游）');
    const callsBefore = stub.calls.length;
    await evaluate(`document.getElementById('wrAiBtn').click()`);
    await sleep(1600);
    const s5 = await evaluate(snapCode);
    check('点击 AI 点评后：回复区显示，提示隐藏，按钮变为「重新生成」',
      s5.aiReplyHidden === false && s5.aiHintHidden === true && s5.aiErrHidden === true &&
      s5.aiBtnText === '重新生成' && s5.aiBtnDisabled === false, { hidden: s5.aiReplyHidden, btn: s5.aiBtnText, err: s5.aiErr });
    const liCount = await evaluate(`document.querySelectorAll('#wrAiReply .wr-ai-reply-body li').length`);
    check('AI 点评内容按 Markdown 渲染为列表（3 条 li），包含点评关键词',
      liCount === 3 && s5.aiReplyHtml.includes('本周完成节奏稳健，值得肯定') &&
      s5.aiReplyHtml.includes('下周保持每天推进 1 项'), { liCount, html: s5.aiReplyHtml.slice(0, 160) });
    const aiCall = stub.calls.slice(callsBefore).find((c) => c.sys.includes('学习与任务管理教练'));
    check('发给上游的提示包含系统角色与本周真实数据（完成 1 项、上周 0 项、到期 50%）',
      !!aiCall && aiCall.user.includes('本周完成 1 项任务（上周 0 项）') &&
      aiCall.user.includes('完成率 50%（上周 0%）') && aiCall.user.includes('每日完成：') &&
      aiCall.user.includes('完成分类：学习1项(100%)'), aiCall && aiCall.user);
    await evaluate(`window.scrollTo(0, 0)`);
    await sleep(200);
    await shot('03-review-ai-reply-1366.png');

    // 上游失败：只提示错误，不影响数据版
    stub.mode = 'fail';
    await evaluate(`document.getElementById('wrAiBtn').click()`);
    await sleep(1300);
    const s6 = await evaluate(snapCode);
    check('上游 500 时：仅显示错误提示（HTTP 500），回复清空、按钮恢复、数据版照常展示',
      s6.aiErrHidden === false && s6.aiErr.includes('调用 AI 接口失败（HTTP 500）') &&
      s6.aiReplyHidden === true && s6.aiBtnText === 'AI 点评' && s6.kpis.done.value === '1',
      { err: s6.aiErr, replyHidden: s6.aiReplyHidden, btn: s6.aiBtnText });
    stub.mode = 'ok';

    // 切周清空上一周点评
    await evaluate(`document.getElementById('wrAiBtn').click()`);
    await sleep(1500);
    await evaluate(`document.getElementById('wrPrev').click()`);
    await sleep(1300);
    const s7 = await evaluate(snapCode);
    check('切到上一周后清空上一周的 AI 点评（回复、报错都隐藏）',
      s7.aiReplyHidden === true && s7.aiErrHidden === true && s7.aiBtnText === 'AI 点评', { reply: s7.aiReplyHidden, err: s7.aiErrHidden, btn: s7.aiBtnText });
    await evaluate(`document.getElementById('wrBackCur').click()`);
    await sleep(1200);
    const s8 = await evaluate(snapCode);
    check('回到本周后点评保持清空（不会把上周结果张冠李戴）',
      s8.aiReplyHidden === true && s8.kpis.done.value === '1', { reply: s8.aiReplyHidden, done: s8.kpis.done });

    // ---------- E. 多宽度响应式 ----------
    console.log('\n[E] 多宽度布局：无横向溢出、列数随断点变化');
    for (const w of WIDTHS) {
      await viewport(w, w < 600 ? 844 : 900);
      await sleep(300);
      const m = await evaluate(`(() => {
        const doc = document.documentElement;
        const card = document.getElementById('wrCard').getBoundingClientRect();
        const kpiCols = getComputedStyle(document.getElementById('wrKpis')).gridTemplateColumns.split(' ').filter(Boolean).length;
        const panelCols = getComputedStyle(document.querySelector('.wr-panels')).gridTemplateColumns.split(' ').filter(Boolean).length;
        const daily = document.getElementById('wrDaily');
        const bars = [...document.querySelectorAll('#wrDaily .wr-bar-col')];
        const inView = bars.every(b => {
          const r = b.getBoundingClientRect();
          return r.left >= card.left - 1 && r.right <= card.right + 1 && r.width >= 18;
        });
        const scroller = document.getElementById('wrCats');
        return {
          vw: doc.clientWidth,
          overflow: doc.scrollWidth - doc.clientWidth,
          cardL: Math.round(card.left), cardR: Math.round(card.right),
          kpiCols, panelCols, barCount: bars.length, inView,
          dailyOverflow: daily.scrollWidth - daily.clientWidth,
          catsOverflow: scroller.scrollWidth - scroller.clientWidth
        };
      })()`);
      const label = `宽 ${w}px`;
      check(`${label}: 页面与复盘卡片无横向溢出`, m.overflow <= 0 && m.cardL >= 0 && m.cardR <= m.vw + 1, m);
      const expKpi = w <= 768 ? 2 : (w <= 1180 ? 3 : 5);
      const expPanel = w <= 1180 ? (w <= 768 ? 1 : 2) : 3;
      check(`${label}: 指标卡 ${expKpi} 列、面板 ${expPanel} 列（实际 ${m.kpiCols} / ${m.panelCols}）`,
        m.kpiCols === expKpi && m.panelCols === expPanel, m);
      check(`${label}: 7 根每日柱子都在卡片内且宽度足够，内部无溢出`,
        m.barCount === 7 && m.inView && m.dailyOverflow <= 0 && m.catsOverflow <= 0, m);
      if ([1024, 768, 390].includes(w)) {
        await evaluate(`window.scrollTo(0, 0)`);
        await sleep(150);
        await shot(`04-review-${w}.png`);
      }
    }
    await viewport(1366, 900);
    await sleep(300);

    // ---------- F. AI 批量创建任务 ----------
    console.log('\n[F] AI 助手 · 把需求拆成任务（预览 / 改标题 / 取消勾选 / 写入 / 去重）');
    await evaluate(`document.querySelector('.nav-item[data-nav="ai"]').click()`);
    await sleep(1300);
    const aiView = await evaluate(`(() => ({
      visible: !document.getElementById('viewAI').hidden,
      status: document.getElementById('aiStatus').textContent.trim(),
      backend: document.getElementById('aiBackendStatus').textContent.trim()
    }))()`);
    check('进入 AI 助手页：状态条显示已连接桩模型', aiView.visible && aiView.status.includes('stub-model') && aiView.backend.includes('连接正常'), aiView);

    await evaluate(`(() => {
      const input = document.getElementById('aiInput');
      input.value = '帮我安排明天的六级复习';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('aiPlanBtn').click();
    })()`);
    await sleep(1000);
    const planSnap = `(() => {
      const q = (s) => document.querySelector(s);
      const qa = (s) => [...document.querySelectorAll(s)];
      const toasts = qa('#toastWrap .toast').map(t => t.textContent.trim());
      return {
        hidden: q('#aiPlanPreview').hidden,
        head: q('.plan-head') ? q('.plan-head').textContent.trim() : '',
        count: qa('#aiPlanPreview .plan-item').length,
        titles: qa('#aiPlanPreview .plan-title').map(i => i.value),
        descs: qa('#aiPlanPreview .plan-desc').map(i => i.textContent.trim()),
        checks: qa('#aiPlanPreview [data-plan-check]').map(i => i.checked),
        off: qa('#aiPlanPreview .plan-item').map(li => li.classList.contains('off')),
        metas: qa('#aiPlanPreview .plan-meta').map(el => el.textContent.trim()),
        btnText: q('#aiPlanBtnText').textContent.trim(),
        btnDisabled: q('#aiPlanBtn').disabled,
        commit: !!q('#aiPlanCommit'),
        cancel: !!q('#aiPlanCancel'),
        toast: toasts[toasts.length - 1] || ''
      };
    })()`;
    const p1 = await evaluate(planSnap);
    check('点击「把需求拆成任务」后生成预览列表：3 条、全部勾选、按钮恢复',
      p1.hidden === false && p1.count === 3 && p1.checks.every(Boolean) && p1.off.every((x) => !x) &&
      p1.btnText === '把需求拆成任务' && p1.btnDisabled === false && p1.commit && p1.cancel, p1);
    check('预览标题与 AI 返回一致，截止日期换算为中文日期、优先级正确',
      p1.titles[0] === '背六级单词 200 个' && p1.titles[1] === '精听一篇听力' && p1.titles[2] === '写一篇六级作文' &&
      p1.metas[0].includes('高') && p1.metas[0].includes('月') && p1.metas[2].includes('无日期'), { titles: p1.titles, metas: p1.metas });
    check('预览显示 AI 补充说明（3 条，仅作参考）',
      p1.descs.length === 3 && p1.descs[0] === '补充：早上 30 分钟' &&
      p1.descs[2] === '补充：限时 30 分钟' && p1.head.includes('补充说明仅作参考'), p1.descs);
    check('提示已拆出 3 条任务', p1.toast.includes('已拆出 3 条任务'), p1.toast);
    await evaluate(`window.scrollTo(0, 0)`);
    await sleep(200);
    await shot('05-ai-plan-preview-1366.png');

    // 取消勾选第 2 条 + 修改第 3 条标题
    const edited = await evaluate(`(() => {
      const cb = document.querySelector('[data-plan-check="1"]');
      cb.click();
      const inp = document.querySelector('[data-plan-title="2"]');
      inp.value = '写一篇六级作文（限时）';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      const qa = (s) => [...document.querySelectorAll(s)];
      return {
        checks: qa('#aiPlanPreview [data-plan-check]').map(i => i.checked),
        off: qa('#aiPlanPreview .plan-item').map(li => li.classList.contains('off')),
        thirdTitle: document.querySelector('[data-plan-title="2"]').value
      };
    })()`);
    check('取消勾选第 2 条后该行置灰，第 3 条标题可直接编辑',
      edited.checks.join(',') === 'true,false,true' && edited.off.join(',') === 'false,true,false' &&
      edited.thirdTitle === '写一篇六级作文（限时）', edited);

    await evaluate(`document.getElementById('aiPlanCommit').click()`);
    await sleep(2200);
    const afterCommit = await evaluate(`(() => {
      const qa = (s) => [...document.querySelectorAll(s)];
      const toasts = qa('#toastWrap .toast').map(t => t.textContent.trim());
      return {
        previewHidden: document.getElementById('aiPlanPreview').hidden,
        toast: toasts[toasts.length - 1] || '',
        viewVisible: !document.getElementById('viewTasks').hidden,
        taskTitles: qa('#taskList .task-title, #taskList .task-title-text, .task .task-title').map(e => e.textContent.trim()).slice(0, 20)
      };
    })()`);
    check('写入完成：预览收起，提示「已写入 2 条」，并跳到任务页',
      afterCommit.previewHidden === true && afterCommit.toast.includes('已写入 2 条') && afterCommit.viewVisible === true, afterCommit);
    const tasksAll = (await apiGet('/api/tasks', adminCookie)).data || [];
    const tA = tasksAll.find((t) => t.title === '背六级单词 200 个');
    const tB = tasksAll.find((t) => t.title === '精听一篇听力');
    const tC = tasksAll.find((t) => t.title === '写一篇六级作文（限时）');
    check('写入任务真实落库：选中的 2 条存在，取消勾选的「精听一篇听力」不创建',
      !!tA && !!tC && !tB && tasksAll.filter((t) => t.title === '背六级单词 200 个').length === 1,
      { tA, tB, tC: tC && { title: tC.title } });
    check('写入字段正确：优先级、截止日期来自 AI 清单，未写日期的为空',
      tA.priority === '高' && tA.due_date === bjDate(1) &&
      tC.priority === '中' && tC.due_date === null, { a: tA && { p: tA.priority, d: tA.due_date }, c: tC && { p: tC.priority, d: tC.due_date } });
    await shot('06-ai-plan-written-1366.png');

    // 再拆一次并全部写入：已存在的跳过，未存在的创建
    await evaluate(`document.querySelector('.nav-item[data-nav="ai"]').click()`);
    await sleep(700);
    await evaluate(`document.getElementById('aiPlanBtn').click()`);
    await sleep(1000);
    const p2 = await evaluate(planSnap);
    check('再次拆解：第 3 条恢复为 AI 原始标题，3 条仍全部勾选',
      p2.count === 3 && p2.titles[2] === '写一篇六级作文' && p2.checks.every(Boolean), p2.titles);
    await evaluate(`document.getElementById('aiPlanCommit').click()`);
    await sleep(2200);
    const afterDedupe = await evaluate(`(() => {
      const toasts = [...document.querySelectorAll('#toastWrap .toast')].map(t => t.textContent.trim());
      return { toast: toasts[toasts.length - 1] || '', previewHidden: document.getElementById('aiPlanPreview').hidden };
    })()`);
    check('按标题去重：已存在 1 条跳过，另 2 条写入（已写入 2 条，跳过重复 1 条）',
      afterDedupe.toast.includes('已写入 2 条') && afterDedupe.toast.includes('跳过重复 1 条') &&
      afterDedupe.previewHidden === true, afterDedupe);
    const tasksAll2 = (await apiGet('/api/tasks', adminCookie)).data || [];
    check('去重后同名任务不重复：「背六级单词 200 个」仍只有 1 条，「精听一篇听力」已创建',
      tasksAll2.filter((t) => t.title === '背六级单词 200 个').length === 1 &&
      tasksAll2.filter((t) => t.title === '精听一篇听力').length === 1 &&
      tasksAll2.filter((t) => t.title === '写一篇六级作文').length === 1,
      tasksAll2.filter((t) => t.title.startsWith('背六级') || t.title.startsWith('精听') || t.title.startsWith('写一篇')).map((t) => t.title));

    // 上游失败：只提示错误，不写入
    stub.mode = 'fail';
    await evaluate(`document.querySelector('.nav-item[data-nav="ai"]').click()`);
    await sleep(600);
    await evaluate(`document.getElementById('aiPlanBtn').click()`);
    await sleep(1100);
    const p3 = await evaluate(planSnap);
    check('上游失败时：预览不出现，提示调用失败，按钮恢复可点',
      p3.toast.includes('调用 AI 接口失败（HTTP 500）') && p3.btnText === '把需求拆成任务' &&
      p3.btnDisabled === false && p3.hidden === (p3.count === 0), { toast: p3.toast, btn: p3.btnText, count: p3.count });
    stub.mode = 'ok';
    const tasksAll3 = (await apiGet('/api/tasks', adminCookie)).data || [];
    check('上游失败不会产生新任务', tasksAll3.length === tasksAll2.length, { before: tasksAll2.length, after: tasksAll3.length });

    // 写入的专注/任务不影响刚才的周复盘：再回数据分析页，仍能正常加载
    await evaluate(`document.querySelector('.nav-item[data-nav="analytics"]').click()`);
    await sleep(1500);
    const s9 = await evaluate(snapCode);
    check('切回数据分析页：周复盘按最新数据刷新（新增任务数增加，页面正常）',
      s9.viewVisible === true && s9.bodyHidden === false && Number(s9.kpis.created.value) >= 6 &&
      s9.kpis.done.value === '1', { created: s9.kpis && s9.kpis.created.value, done: s9.kpis && s9.kpis.done.value });

    check('全程无未捕获 JS 错误', pageErrors.length === 0, pageErrors.slice(0, 3));

    console.log(`\n===== 界面验收：通过 ${passed} 项，失败 ${failures.length} 项 =====`);
    if (failures.length) { failures.forEach((f) => console.log('  x ' + f)); process.exitCode = 1; }
  } finally {
    try { if (ws) ws.close(); } catch (_) {}
    try { if (chrome) chrome.kill(); } catch (_) {}
    try { server.kill(); } catch (_) {}
    try { mock.kill(); } catch (_) {}
    try { stubSrv.close(); } catch (_) {}
    await sleep(200);
  }
}

main().catch((err) => {
  console.error('\n界面验收异常：', (err && err.stack) || err);
  process.exitCode = 1;
});
