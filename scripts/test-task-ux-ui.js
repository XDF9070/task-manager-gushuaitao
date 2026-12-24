/* ============================================================
   任务体验优化（第 1~2 步）界面验收（本地替身 + headless Chrome）
   ------------------------------------------------------------
   覆盖：
     · 今日页「今日待打卡」区域只收重复任务，逾期区只收一次性任务
     · 「一键顺延到今天」批量顺延 + 单条顺延
     · 管理员数据范围下拉：搜索框、我的数据置顶、按姓名过滤
     · 1366 / 1280 / 1024 / 900 / 768 / 390 宽度下顶栏不换行、无横向溢出
   截图保存到 output/taskux/
   运行：node scripts/test-task-ux-ui.js
   ============================================================ */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const MOCK_PORT = Number(process.env.TEST_MOCK_PORT || 3313);
const APP_PORT = Number(process.env.TEST_APP_PORT || 3447);
const CDP_PORT = Number(process.env.TEST_CDP_PORT || 9555);
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const APP = `http://127.0.0.1:${APP_PORT}`;
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const SHOTS = path.join(ROOT, 'output', 'taskux');
const WIDTHS = [1366, 1280, 1024, 900, 768, 390];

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

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-taskux-'));
  const log = [];
  const mock = spawn(process.execPath, [path.join(__dirname, 'owner-mock.js')], {
    cwd: ROOT, env: Object.assign({}, process.env, { MOCK_PORT: String(MOCK_PORT) }), stdio: ['ignore', 'pipe', 'pipe']
  });
  mock.stderr.on('data', (d) => log.push('[mock] ' + d.toString().trim()));

  const appEnv = Object.assign({}, process.env, {
    PORT: String(APP_PORT), VERCEL: '1', NODE_ENV: 'test', TRUST_PROXY: 'false',
    SUPABASE_URL: MOCK, SUPABASE_SERVICE_ROLE_KEY: 'test-service-role', SUPABASE_ANON_KEY: '',
    SESSION_SECRET: 'test-session-secret-0123456789', SITE_PASSWORD: 'test1234',
    VISITOR_AUTH_ENABLED: '1', ADMIN_VISITOR_NAMES: '顾帅涛', AI_API_KEY: '', DEEPSEEK_API_KEY: ''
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
      await sleep(450);
    };
    const nav = async (url, wait = 2300) => { await send('Page.navigate', { url }); await sleep(wait); };
    const shot = async (name) => {
      const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      fs.writeFileSync(path.join(SHOTS, name), Buffer.from(r.data, 'base64'));
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await viewport(1366, 900);

    // ---------- 登录（走真实 /api/login）----------
    console.log('\n[A] 登录与准备数据');
    await nav(APP + '/login');
    const loginRes = await evaluate(`fetch('/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ name: '顾帅涛', entry: 'admin', password: 'test1234' })
    }).then(r => r.json()).then(j => j.success === true)`);
    check('管理员登录成功', loginRes === true);
    await nav(APP + '/');

    const seeded = await evaluate(`(async () => {
      const post = (b) => fetch('/api/tasks', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
        body: JSON.stringify(b)
      }).then(r => r.json());
      const bj = (off) => new Date(Date.now() + 480 * 60000 + off * 86400000).toISOString().slice(0, 10);
      const rs = [];
      rs.push(await post({ title: '逾期汇报', priority: '高', dueDate: bj(-2) }));
      rs.push(await post({ title: '每日背单词', priority: '中', dueDate: bj(-1), repeatType: 'daily' }));
      rs.push(await post({ title: '今日作业', priority: '中', dueDate: bj(0) }));
      rs.push(await post({ title: '逾期买菜', priority: '低', dueDate: bj(-3) }));
      return rs.every(x => x && x.success);
    })()`);
    check('创建 4 条测试任务成功', seeded === true);
    await nav(APP + '/');
    await evaluate(`document.querySelector('.nav-item[data-nav="today"]').click()`);
    await sleep(900);

    // ---------- 今日页分区 ----------
    console.log('\n[B] 今日页：待打卡与逾期分区');
    const todayState = await evaluate(`(() => {
      const txt = (sel) => [...document.querySelectorAll(sel + ' .task')].map(li => li.querySelector('.task-title').textContent.trim());
      const overdue = txt('#todayOverdueList');
      const checkin = txt('#todayCheckinList');
      const due = txt('#todayDueList');
      const cRow = document.querySelector('#todayCheckinList .task');
      const btn = document.getElementById('btnPostponeOverdue');
      return {
        overdue, checkin, due,
        checkinClass: cRow ? cRow.className : '',
        checkinDueText: cRow ? cRow.querySelector('.due').textContent.trim() : '',
        btnHidden: btn ? btn.hidden : null,
        singleBtns: document.querySelectorAll('#todayOverdueList [data-act="postpone"]').length,
        checkinSub: (document.getElementById('todayCheckinSub') || {}).textContent || ''
      };
    })()`);
    check('逾期区只包含一次性任务（逾期汇报 / 逾期买菜）',
      todayState.overdue.includes('逾期汇报') && todayState.overdue.includes('逾期买菜') && !todayState.overdue.includes('每日背单词'),
      todayState.overdue);
    check('今日待打卡只包含重复任务（每日背单词）',
      todayState.checkin.length === 1 && todayState.checkin[0] === '每日背单词', todayState.checkin);
    check('待打卡行不带 overdue 类、带 checkin 类，截止位显示“今日打卡”',
      todayState.checkinClass.indexOf('checkin') >= 0 && todayState.checkinClass.indexOf('overdue') < 0 && todayState.checkinDueText === '今日打卡',
      { cls: todayState.checkinClass, due: todayState.checkinDueText });
    check('今日待办区不重复显示待打卡的重复任务',
      todayState.due.includes('今日作业') && !todayState.due.includes('每日背单词'), todayState.due);
    check('「一键顺延到今天」按钮显示', todayState.btnHidden === false);
    check('每条逾期任务都有单条「顺延」按钮（3 条：管理员原有 1 条 + 新建 2 条）', todayState.singleBtns === 3, todayState.singleBtns);
    check('待打卡区副标题文案正确', /1 项/.test(todayState.checkinSub), todayState.checkinSub);
    await shot('01-today-before-1366.png');

    // ---------- 一键顺延 ----------
    console.log('\n[C] 一键顺延到今天（批量）');
    await evaluate(`document.getElementById('btnPostponeOverdue').click()`);
    await sleep(1600);
    const afterBulk = await evaluate(`(() => {
      const txt = (sel) => [...document.querySelectorAll(sel + ' .task')].map(li => li.querySelector('.task-title').textContent.trim());
      return {
        overdue: txt('#todayOverdueList'),
        due: txt('#todayDueList'),
        btnHidden: document.getElementById('btnPostponeOverdue').hidden,
        overdueEmptyHidden: document.getElementById('todayOverdueEmpty').hidden,
        toast: document.querySelector('#toastWrap .toast') ? document.querySelector('#toastWrap .toast').textContent.trim() : ''
      };
    })()`);
    check('批量顺延后逾期区清空', afterBulk.overdue.length === 0, afterBulk.overdue);
    check('顺延的两条进入今日待办', afterBulk.due.includes('逾期汇报') && afterBulk.due.includes('逾期买菜'), afterBulk.due);
    check('无逾期时按钮隐藏、空状态显示', afterBulk.btnHidden === true && afterBulk.overdueEmptyHidden === false);
    check('出现顺延成功提示（3 个任务）', /顺延/.test(afterBulk.toast) && /3/.test(afterBulk.toast), afterBulk.toast);
    await shot('02-today-after-bulk-1366.png');

    // ---------- 单条顺延 ----------
    console.log('\n[D] 单条顺延');
    await evaluate(`(async () => {
      const bj = (off) => new Date(Date.now() + 480 * 60000 + off * 86400000).toISOString().slice(0, 10);
      await fetch('/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
        body: JSON.stringify({ title: '单条顺延测试', priority: '高', dueDate: bj(-2) }) });
      return true;
    })()`);
    await nav(APP + '/');
    await evaluate(`document.querySelector('.nav-item[data-nav="today"]').click()`);
    await sleep(900);
    const singleRow = await evaluate(`(() => {
      const row = [...document.querySelectorAll('#todayOverdueList .task')].find(li => li.querySelector('.task-title').textContent.trim() === '单条顺延测试');
      if (!row) return false;
      const btn = row.querySelector('[data-act="postpone"]');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    check('找到单条顺延按钮并点击', singleRow === true);
    await sleep(1500);
    const afterSingle = await evaluate(`(() => {
      const txt = (sel) => [...document.querySelectorAll(sel + ' .task')].map(li => li.querySelector('.task-title').textContent.trim());
      return { overdue: txt('#todayOverdueList'), due: txt('#todayDueList') };
    })()`);
    check('单条顺延后进入今日待办、逾期区无此任务',
      afterSingle.due.includes('单条顺延测试') && !afterSingle.overdue.includes('单条顺延测试'),
      afterSingle);

    // ---------- 管理员数据范围下拉 ----------
    console.log('\n[E] 管理员数据范围下拉：搜索 + 我的数据置顶');
    const dropdown = await evaluate(`(async () => {
      const btn = document.getElementById('ownerScopeBtn');
      if (!btn) return { noBtn: true };
      btn.click();
      await new Promise(r => setTimeout(r, 350));
      const panel = document.getElementById('ownerScopePanel');
      const items = () => [...document.querySelectorAll('#ownerScopeList .owner-scope-item')].map(x => x.textContent.trim());
      const first = items();
      const search = document.getElementById('ownerScopeSearch');
      const hasSearch = !!search;
      if (search) {
        search.value = '张';
        search.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise(r => setTimeout(r, 200));
      }
      const filtered = items();
      return {
        panelVisible: panel && panel.hidden === false,
        first, hasSearch, filtered,
        ariaExpanded: btn.getAttribute('aria-expanded')
      };
    })()`);
    check('数据范围下拉面板可打开', dropdown.panelVisible === true && dropdown.ariaExpanded === 'true', dropdown);
    check('下拉内有搜索输入框', dropdown.hasSearch === true);
    check('“我的数据”固定在第一项', (dropdown.first || [])[0] && dropdown.first[0].indexOf('我的数据') === 0, dropdown.first);
    check('第二项是“全部用户”', (dropdown.first || [])[1] === '全部用户', dropdown.first);
    check('成员列表加载了张三/李四', (dropdown.first || []).some((x) => x.indexOf('张三') >= 0) && (dropdown.first || []).some((x) => x.indexOf('李四') >= 0), dropdown.first);
    check('输入“张”后固定区仍保留、成员只剩张三',
      (dropdown.filtered || []).some((x) => x.indexOf('我的数据') === 0)
      && (dropdown.filtered || []).some((x) => x.indexOf('张') >= 0)
      && !(dropdown.filtered || []).some((x) => x.indexOf('李四') >= 0),
      dropdown.filtered);
    await shot('03-scope-dropdown-1366.png');
    // 无匹配关键字
    const noMatch = await evaluate(`(async () => {
      const s = document.getElementById('ownerScopeSearch');
      s.value = '不存在的人';
      s.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => setTimeout(r, 150));
      return {
        empty: (document.querySelector('.owner-scope-empty') || {}).textContent || '',
        items: [...document.querySelectorAll('#ownerScopeList .owner-scope-item')].map(x => x.textContent.trim())
      };
    })()`);
    check('无匹配成员时显示空状态且固定区仍在', noMatch.empty === '未找到匹配成员' && noMatch.items.length === 2, noMatch);
    // 关闭面板
    await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`);
    await sleep(200);
    const closed = await evaluate(`document.getElementById('ownerScopePanel').hidden === true`);
    check('按 Esc 关闭下拉面板', closed === true);

    // ---------- 多宽度响应式 ----------
    console.log('\n[F] 多宽度顶栏不换行与无横向溢出');
    for (const w of WIDTHS) {
      await viewport(w, w < 600 ? 844 : 900);
      const m = await evaluate(`(() => {
        const doc = document.documentElement;
        const vw = doc.clientWidth;
        const add = document.getElementById('btnAddTop');
        const av = document.getElementById('userAvatar');
        const r = add.getBoundingClientRect();
        const ar = av.getBoundingClientRect();
        const span = add.querySelector('span');
        const row = document.querySelector('#todayCheckinList .task, #todayDueList .task');
        const title = row ? row.querySelector('.task-title') : null;
        const tr = title ? title.getBoundingClientRect() : null;
        const tb = document.querySelector('.topbar').getBoundingClientRect();
        const off = [...document.querySelectorAll('.topbar-actions > *')].filter(el => {
          const b = el.getBoundingClientRect();
          return b.width > 0 && (b.right > vw + 1 || b.left < 0);
        }).length;
        return {
          vw,
          overflow: doc.scrollWidth - vw,
          addH: Math.round(r.height),
          addW: Math.round(r.width),
          sameRow: Math.abs((r.top + r.height / 2) - (ar.top + ar.height / 2)) < 6,
          spanDisplay: getComputedStyle(span).display,
          addWhiteSpace: getComputedStyle(add).whiteSpace,
          titleW: tr ? Math.round(tr.width) : null,
          titleH: tr ? Math.round(tr.height) : null,
          topbarH: Math.round(tb.height),
          actionsOffscreen: off
        };
      })()`);
      const label = `宽 ${w}px`;
      check(`${label}: 页面无横向溢出`, m.overflow <= 0, m);
      check(`${label}: 顶栏按钮与头像同一行、单行高度`, m.sameRow === true && m.addH <= 44, m);
      check(`${label}: 顶栏操作区没有超出视口`, m.actionsOffscreen === 0, m);
      check(`${label}: 任务标题仍有可读宽度（>48px）`, m.titleW === null || m.titleW > 48, m);
      if ([1024, 768, 390].includes(w)) await shot(`04-today-${w}.png`);
    }
    // 桌面宽度下“新建任务”文字可见
    await viewport(1366, 900);
    const desktopSpan = await evaluate(`getComputedStyle(document.querySelector('#btnAddTop span')).display`);
    check('1366px 下“新建任务”文字可见', desktopSpan !== 'none', desktopSpan);

    check('全程无未捕获 JS 错误', pageErrors.length === 0, pageErrors.slice(0, 3));

    console.log(`\n===== 界面验收：通过 ${passed} 项，失败 ${failures.length} 项 =====`);
    if (failures.length) { failures.forEach((f) => console.log('  x ' + f)); process.exitCode = 1; }
  } finally {
    try { if (ws) ws.close(); } catch (_) {}
    try { if (chrome) chrome.kill(); } catch (_) {}
    try { server.kill(); } catch (_) {}
    try { mock.kill(); } catch (_) {}
    await sleep(200);
  }
}

main().catch((err) => {
  console.error('\n界面验收异常：', (err && err.stack) || err);
  process.exitCode = 1;
});
