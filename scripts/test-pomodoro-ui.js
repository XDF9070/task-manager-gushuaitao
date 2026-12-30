/* ============================================================
   番茄钟绑定任务 + 专注时长分布 · 界面验收（本地替身 + headless Chrome）
   ------------------------------------------------------------
   覆盖：
     · 进入专注中心：任务下拉（进行中/已完成分组）、任务排行、近 7 天柱状图、24 小时时段分布、最近记录
     · 选择任务后提示「本次专注将计入…已累计 x 分钟」，写入 localStorage
     · 开始专注 → 下拉锁定不可切换；完成后任务被真实绑定（mock DB task_id=1）、统计与分布即时刷新
     · 刷新后自动恢复绑定的任务（下拉、提示、累计时长）
     · 解绑回自由专注
     · 1366 / 1024 / 768 / 390 宽度无横向溢出；1366 两列、1024 以下单列
   截图保存到 output/pomodoro/
   运行：node scripts/test-pomodoro-ui.js
   ============================================================ */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const MOCK_PORT = Number(process.env.TEST_MOCK_PORT || 3315);
const APP_PORT = Number(process.env.TEST_APP_PORT || 3449);
const CDP_PORT = Number(process.env.TEST_CDP_PORT || 9557);
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const APP = `http://127.0.0.1:${APP_PORT}`;
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const SHOTS = path.join(ROOT, 'output', 'pomodoro');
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

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-pom-'));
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
    const nav = async (url, wait = 2400) => { await send('Page.navigate', { url }); await sleep(wait); };
    const shot = async (name) => {
      const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      fs.writeFileSync(path.join(SHOTS, name), Buffer.from(r.data, 'base64'));
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await viewport(1366, 900);

    // ---------- 登录并准备：把专注时长调成 0.1 分钟（6 秒）便于快速完成 ----------
    console.log('\n[A] 登录与准备（专注时长设为 6 秒）');
    await nav(APP + '/login');
    const loginRes = await evaluate(`fetch('/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ name: '顾帅涛', entry: 'admin', password: 'test1234' })
    }).then(r => r.json()).then(j => j.success === true)`);
    check('管理员登录成功', loginRes === true);
    await nav(APP + '/');
    await evaluate(`(() => {
      localStorage.setItem('tm_pom_focus', '0.1');
      localStorage.removeItem('tm_pom_state');
      localStorage.removeItem('tm_pom_task');
      return true;
    })()`);
    await nav(APP + '/');
    await evaluate(`document.querySelector('.nav-item[data-nav="pomodoro"]').click()`);
    await sleep(1200);

    // ---------- 初始渲染 ----------
    console.log('\n[B] 专注中心初始渲染');
    const init = await evaluate(`(() => {
      const v = document.getElementById('viewPomodoro');
      const sel = document.getElementById('pomTaskSelect');
      const groups = [...sel.querySelectorAll('optgroup')].map(g => ({
        label: g.label,
        options: [...g.querySelectorAll('option')].map(o => o.textContent.trim())
      }));
      const rankRows = [...document.querySelectorAll('#pomTaskRank .pom-rank-row')].map(r => ({
        name: r.querySelector('.pom-rank-name').textContent.trim(),
        val: r.querySelector('.pom-rank-val').textContent.trim(),
        width: r.querySelector('.pom-rank-fill').style.width,
        unbound: r.classList.contains('is-unbound')
      }));
      const weekCols = [...document.querySelectorAll('#pomWeekChart .pom-bar-col')];
      const hist = [...document.querySelectorAll('#pomHistory .pom-history-item')].map(li => ({
        mode: (li.querySelector('.ph-mode') || {}).textContent || '',
        min: (li.querySelector('.ph-min') || {}).textContent || '',
        time: (li.querySelector('.ph-time') || {}).textContent || ''
      }));
      const grid = getComputedStyle(document.querySelector('.pomodoro-container')).gridTemplateColumns.split(' ').filter(Boolean);
      return {
        visible: !v.hidden,
        pomTime: document.getElementById('pomTime').textContent.trim(),
        selValue: sel.value,
        selDisabled: sel.disabled,
        groups,
        firstOpt: sel.options[0] ? sel.options[0].textContent.trim() : '',
        hint: document.getElementById('pomTaskHint').textContent.trim(),
        hintBound: document.getElementById('pomTaskHint').classList.contains('is-bound'),
        rankRows,
        rankSub: document.getElementById('pomTaskRankSub').textContent.trim(),
        weekCols: weekCols.length,
        weekVals: weekCols.map(c => c.querySelector('.pom-bar-val').textContent.trim()),
        weekTodayIdx: weekCols.findIndex(c => c.classList.contains('is-today')),
        weekSub: document.getElementById('pomWeekSub').textContent.trim(),
        hourCols: document.querySelectorAll('#pomHourChart .pom-hour-col').length,
        hourSub: document.getElementById('pomHourSub').textContent.trim(),
        hist,
        gridCols: grid.length
      };
    })()`);
    check('点击「番茄钟」进入专注中心，专注时长读为 00:06', init.visible === true && init.pomTime === '00:06', init);
    check('任务下拉默认「不绑定任务（自由专注）」，并列出进行中的任务组（含逾期标记）',
      init.firstOpt === '不绑定任务（自由专注）' && init.selValue === '' && init.selDisabled === false &&
      init.groups.some(g => g.label.indexOf('进行中的任务') === 0 && g.options.some(o => o.indexOf('管理员的任务A') === 0 && o.indexOf('逾期') >= 0)),
      init.groups);
    check('默认提示引导选择任务，未高亮绑定态', init.hint.indexOf('选择任务后') >= 0 && init.hintBound === false, init.hint);
    check('任务专注排行：显示「管理员的任务A」25 分钟 · 1 次 · 100%（占比条 100%）',
      init.rankRows.length === 1 && init.rankRows[0].name === '管理员的任务A' &&
      init.rankRows[0].val === '25 分钟 · 1 次 · 100%' && init.rankRows[0].width === '100%' &&
      init.rankRows[0].unbound === false && init.rankSub === '近 30 天 · 共 25 分钟', init.rankRows);
    check('近 7 天柱状图：7 根柱，昨天为 25 分钟，今天为当前日，合计 25 分钟',
      init.weekCols === 7 && init.weekVals[5] === '25' && init.weekTodayIdx === 6 && init.weekSub === '合计 25 分钟',
      { vals: init.weekVals, idx: init.weekTodayIdx, sub: init.weekSub });
    check('24 小时时段分布：24 根柱，子标题给出最常专注时段',
      init.hourCols === 24 && init.hourSub.indexOf('最常在') >= 0, { cols: init.hourCols, sub: init.hourSub });
    check('最近专注记录：昨天 · 管理员的任务A · 25 分钟',
      init.hist.length === 1 && init.hist[0].mode.indexOf('昨天') === 0 &&
      init.hist[0].min === '管理员的任务A' && init.hist[0].time === '25 分钟', init.hist);
    check('1366px 下为两列布局', init.gridCols === 2, init.gridCols);
    await shot('01-pomodoro-1366.png');

    // ---------- 绑定任务 ----------
    console.log('\n[C] 选择任务 → 开始专注（下拉锁定）');
    const picked = await evaluate(`(() => {
      const sel = document.getElementById('pomTaskSelect');
      sel.value = '1';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      const saved = localStorage.getItem('tm_pom_task');
      return {
        value: sel.value,
        hint: document.getElementById('pomTaskHint').textContent.trim(),
        bound: document.getElementById('pomTaskHint').classList.contains('is-bound'),
        saved: saved ? JSON.parse(saved) : null
      };
    })()`);
    check('选择任务后提示计入该任务并显示已累计 25 分钟', picked.value === '1' && picked.bound === true &&
      picked.hint.indexOf('本次专注将计入「管理员的任务A」') >= 0 && picked.hint.indexOf('已累计 25 分钟') >= 0, picked);
    check('绑定选择持久化到 localStorage', !!picked.saved && picked.saved.id === 1 && picked.saved.title === '管理员的任务A', picked.saved);

    const started = await evaluate(`(async () => {
      document.getElementById('pomStart').click();
      await new Promise(r => setTimeout(r, 1200));
      const sel = document.getElementById('pomTaskSelect');
      return {
        disabled: sel.disabled,
        hint: document.getElementById('pomTaskHint').textContent.trim(),
        time: document.getElementById('pomTime').textContent.trim()
      };
    })()`);
    check('开始专注后下拉锁定，提示「正在专注：管理员的任务A（计时中不可切换）」',
      started.disabled === true && started.hint.indexOf('正在专注：管理员的任务A') >= 0 &&
      started.hint.indexOf('计时中不可切换') >= 0, started);
    check('倒计时已开始走（不再是 00:06）', started.time !== '00:06', started.time);

    // ---------- 完成专注 → 记录绑定 + 分布刷新 ----------
    console.log('\n[D] 专注完成：真实写入绑定任务，分布与排行刷新');
    const done = await evaluate(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const until = async (fn) => { for (let i = 0; i < 120; i++) { if (fn()) return true; await wait(100); } return false; };
      await until(() => {
        const rank = document.getElementById('pomTaskRank').textContent || '';
        return !document.getElementById('pomTaskSelect').disabled && rank.indexOf('26 分钟') >= 0;
      });
      const sel = document.getElementById('pomTaskSelect');
      const rankRows = [...document.querySelectorAll('#pomTaskRank .pom-rank-row')].map(r => ({
        name: r.querySelector('.pom-rank-name').textContent.trim(),
        val: r.querySelector('.pom-rank-val').textContent.trim()
      }));
      const hist = [...document.querySelectorAll('#pomHistory .pom-history-item')].map(li => ({
        mode: (li.querySelector('.ph-mode') || {}).textContent || '',
        min: (li.querySelector('.ph-min') || {}).textContent || '',
        time: (li.querySelector('.ph-time') || {}).textContent || ''
      }));
      return {
        selDisabled: sel.disabled,
        selValue: sel.value,
        hint: document.getElementById('pomTaskHint').textContent.trim(),
        pomTime: document.getElementById('pomTime').textContent.trim(),
        mode: document.querySelector('.pom-mode.active') ? document.querySelector('.pom-mode.active').dataset.pmode : '',
        today: document.getElementById('pomTodayCount').textContent.trim(),
        total: document.getElementById('pomTotalCount').textContent.trim(),
        minutesToday: document.getElementById('pomMinutesToday').textContent.trim(),
        rankRows,
        rankSub: document.getElementById('pomTaskRankSub').textContent.trim(),
        weekVals: [...document.querySelectorAll('#pomWeekChart .pom-bar-col .pom-bar-val')].map(e => e.textContent.trim()),
        weekSub: document.getElementById('pomWeekSub').textContent.trim(),
        hist
      };
    })()`);
    check('完成后自动切到短休息（05:00），任务下拉解锁并保留绑定',
      done.selDisabled === false && done.selValue === '1' && done.mode === 'short' && done.pomTime === '05:00', done);
    check('提示同步为已累计 26 分钟', done.hint.indexOf('本次专注将计入「管理员的任务A」') >= 0 && done.hint.indexOf('已累计 26 分钟') >= 0, done.hint);
    check('顶部统计刷新：今日专注 1 / 累计 2 / 今日分钟 1',
      done.today === '1' && done.total === '2' && done.minutesToday === '1',
      { today: done.today, total: done.total, minutesToday: done.minutesToday });
    check('任务专注排行刷新：管理员的任务A 26 分钟 · 2 次 · 100%，合计 26 分钟',
      done.rankRows.length === 1 && done.rankRows[0].name === '管理员的任务A' &&
      done.rankRows[0].val === '26 分钟 · 2 次 · 100%' && done.rankSub === '近 30 天 · 共 26 分钟', done.rankRows);
    check('近 7 天柱状图刷新：今天 1 分钟、昨天 25 分钟，合计 26 分钟',
      done.weekVals[6] === '1' && done.weekVals[5] === '25' && done.weekSub === '合计 26 分钟',
      { vals: done.weekVals, sub: done.weekSub });
    check('最近专注记录置顶新记录：今天 · 管理员的任务A · 1 分钟',
      done.hist.length === 2 && done.hist[0].mode.indexOf('今天') === 0 &&
      done.hist[0].min === '管理员的任务A' && done.hist[0].time === '1 分钟', done.hist);
    await shot('02-pomodoro-bound-done-1366.png');

    const dump = await mockDump();
    const sessions = dump.db.pomodoro_sessions || [];
    const lastSess = sessions[sessions.length - 1] || {};
    check('专注记录真实写入并绑定任务（task_id=1、mode=focus、归属当前管理员）',
      sessions.length === 3 && lastSess.task_id === 1 && lastSess.mode === 'focus' &&
      lastSess.owner_id === dump.users.admin && lastSess.duration_min >= 1 && !!lastSess.finished_at, lastSess);

    // ---------- 刷新后恢复绑定 ----------
    console.log('\n[E] 刷新页面后恢复绑定任务');
    await nav(APP + '/');
    await evaluate(`(() => {
      if (document.getElementById('viewPomodoro').hidden) {
        document.querySelector('.nav-item[data-nav="pomodoro"]').click();
      }
      return true;
    })()`);
    await sleep(1200);
    const afterReload = await evaluate(`(() => {
      const sel = document.getElementById('pomTaskSelect');
      const activeGroup = [...sel.querySelectorAll('optgroup')].find(g => g.label.indexOf('进行中的任务') === 0);
      return {
        viewVisible: !document.getElementById('viewPomodoro').hidden,
        pomTime: document.getElementById('pomTime').textContent.trim(),
        selValue: sel.value,
        selDisabled: sel.disabled,
        inActiveGroup: !!activeGroup && [...activeGroup.querySelectorAll('option')].some(o => o.value === '1'),
        hint: document.getElementById('pomTaskHint').textContent.trim(),
        bound: document.getElementById('pomTaskHint').classList.contains('is-bound'),
        rankRows: [...document.querySelectorAll('#pomTaskRank .pom-rank-row')].map(r => r.querySelector('.pom-rank-val').textContent.trim())
      };
    })()`);
    check('刷新后仍在专注中心，计时就绪为 00:06，绑定的任务自动恢复并出现在进行中分组',
      afterReload.viewVisible === true && afterReload.pomTime === '00:06' &&
      afterReload.selValue === '1' && afterReload.selDisabled === false && afterReload.inActiveGroup === true,
      afterReload);
    check('刷新后绑定提示与已累计时长一致（26 分钟）',
      afterReload.bound === true && afterReload.hint.indexOf('本次专注将计入「管理员的任务A」') >= 0 &&
      afterReload.hint.indexOf('已累计 26 分钟') >= 0, afterReload.hint);
    check('刷新后排行仍来自持久化数据（26 分钟 · 2 次 · 100%）',
      afterReload.rankRows.length === 1 && afterReload.rankRows[0] === '26 分钟 · 2 次 · 100%', afterReload.rankRows);

    // ---------- 解绑 ----------
    console.log('\n[F] 解绑回自由专注');
    const unbound = await evaluate(`(() => {
      const sel = document.getElementById('pomTaskSelect');
      sel.value = '';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return {
        value: sel.value,
        hint: document.getElementById('pomTaskHint').textContent.trim(),
        bound: document.getElementById('pomTaskHint').classList.contains('is-bound'),
        saved: localStorage.getItem('tm_pom_task')
      };
    })()`);
    check('选择「不绑定任务」后提示恢复默认并清除持久化', unbound.value === '' && unbound.bound === false &&
      unbound.hint.indexOf('选择任务后') >= 0 && unbound.saved === null, unbound);

    // ---------- 多宽度响应式 ----------
    console.log('\n[G] 多宽度布局：无横向溢出、图表可见');
    for (const w of WIDTHS) {
      await viewport(w, w < 600 ? 844 : 900);
      const m = await evaluate(`(() => {
        const v = document.getElementById('viewPomodoro');
        const cont = document.querySelector('.pomodoro-container');
        const grid = getComputedStyle(cont).gridTemplateColumns.split(' ').filter(Boolean);
        const week = document.getElementById('pomWeekChart').getBoundingClientRect();
        const hour = document.getElementById('pomHourChart').getBoundingClientRect();
        const sel = document.getElementById('pomTaskSelect').getBoundingClientRect();
        const rank = document.getElementById('pomTaskRank').getBoundingClientRect();
        const doc = document.documentElement;
        return {
          vw: doc.clientWidth,
          overflow: doc.scrollWidth - doc.clientWidth,
          gridCols: grid.length,
          weekH: Math.round(week.height),
          hourH: Math.round(hour.height),
          selW: Math.round(sel.width),
          rankW: Math.round(rank.width),
          cardW: Math.round(document.querySelector('.pomodoro-card').getBoundingClientRect().width)
        };
      })()`);
      const label = `宽 ${w}px`;
      check(`${label}: 无横向溢出`, m.overflow <= 0, m);
      check(`${label}: 图表与任务选择器完整可见`, m.weekH >= 100 && m.hourH >= 80 && m.selW >= 180 && m.rankW >= 180, m);
      check(`${label}: ${w <= 1180 ? '单列' : '两列'}布局`, w <= 1180 ? m.gridCols === 1 : m.gridCols === 2, m.gridCols);
      if ([1366, 1024, 390].includes(w)) {
        if (w !== 1366) await shot(`03-pomodoro-${w}.png`);
      }
    }
    await viewport(1366, 900);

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
