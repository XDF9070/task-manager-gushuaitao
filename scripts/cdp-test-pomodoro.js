/* ============================================================
   番茄钟行为自动化测试（CDP + 本地 mock 服务器，仅开发用）
   ------------------------------------------------------------
   覆盖：正常倒计时 / 暂停继续 / 刷新恢复 / 后台节流校准 /
        只触发一次完成 / 不重复累计专注记录
   用法：node scripts/cdp-test-pomodoro.js [baseUrl]
   ============================================================ */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = process.argv[2] || 'http://127.0.0.1:3300/';
const PORT = 9500 + Math.floor(Math.random() * 200);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-pom-'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];

function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? '  → ' + detail : ''}`);
}

function httpGetJSON(p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT, path: p }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

function httpPut(p) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method: 'PUT' }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.end();
  });
}

const toSec = (t) => {
  const [m, s] = String(t).split(':').map(Number);
  return m * 60 + s;
};

(async () => {
  const child = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--mute-audio', `--user-data-dir=${profile}`,
    `--remote-debugging-port=${PORT}`, 'about:blank'
  ], { stdio: 'ignore' });

  let up = false;
  for (let i = 0; i < 60; i++) {
    try { await httpGetJSON('/json/version'); up = true; break; } catch (_) { await sleep(250); }
  }
  if (!up) { console.error('Chrome 启动失败'); child.kill(); process.exit(1); }

  const target = await httpPut('/json/new?about:blank');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const mid = ++id;
    pending.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? reject(new Error(m.error.message)) : resolve(m.result);
    }
  });
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });

  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
    return r.result.value;
  };
  const nav = async (url) => { await send('Page.navigate', { url }); await sleep(1600); };

  // ---------- 准备：把专注时长改成 6 秒，方便测完 ----------
  await nav(BASE);
  await ev(`localStorage.clear(); localStorage.setItem('tm_pom_focus','0.1'); localStorage.setItem('tm_pom_short','0.1'); localStorage.setItem('tm_pom_long','0.1'); 'ok'`);
  await nav(BASE);
  check('初始显示 00:06', (await ev(`document.querySelector('#pomTime').textContent`)) === '00:06',
    await ev(`document.querySelector('#pomTime').textContent`));

  // ---------- 1. 正常倒计时 ----------
  await ev(`document.querySelector('[data-nav="pomodoro"]').click(); 'ok'`);
  await sleep(300);
  await ev(`document.querySelector('#pomStart').click(); 'ok'`);
  await sleep(2200);
  const t1 = await ev(`document.querySelector('#pomTime').textContent`);
  check('倒计时在走（2.2 秒后约 00:04）', toSec(t1) <= 4 && toSec(t1) >= 1, t1);

  // ---------- 2. 暂停 ----------
  await ev(`document.querySelector('#pomStart').click(); 'ok'`);
  const p1 = await ev(`document.querySelector('#pomTime').textContent`);
  await sleep(2000);
  const p2 = await ev(`document.querySelector('#pomTime').textContent`);
  check('暂停后剩余时间不再变化', p1 === p2, `${p1} → ${p2}`);

  // 暂停状态是否被持久化
  const saved = await ev(`localStorage.getItem('tm_pom_state')`);
  check('暂停状态已写入 localStorage', !!saved && JSON.parse(saved).running === false, saved);

  // ---------- 3. 继续 → 直到结束 ----------
  await ev(`document.querySelector('#pomStart').click(); 'ok'`);
  await sleep(toSec(p2) * 1000 + 1500);

  const logged1 = await ev(`window.__mock.logged || 0`);
  const modeAfter = await ev(`document.querySelector('.pom-mode.active').dataset.pmode`);
  check('结束后只记 1 条专注记录', logged1 === 1, `logged=${logged1}`);
  check('结束后自动切到短休息', modeAfter === 'short', modeAfter);

  // ---------- 4. 只触发一次（再等 3 秒不应重复写） ----------
  await sleep(3000);
  const logged2 = await ev(`window.__mock.logged || 0`);
  check('结束后不再重复记录', logged2 === 1, `logged=${logged2}`);

  // ---------- 5. 刷新不重复累计（用 localStorage 持久计数核对） ----------
  const persisted1 = await ev(`Number(localStorage.getItem('__mockLogged') || 0)`);
  await nav(BASE);
  const persisted2 = await ev(`Number(localStorage.getItem('__mockLogged') || 0)`);
  check('刷新后专注记录数没有增加', persisted1 === 1 && persisted2 === 1, `${persisted1} → ${persisted2}`);

  // ---------- 5b. 离开期间计时结束：回来只补记一次 ----------
  await ev(`localStorage.setItem('tm_pom_focus','0.1'); 'ok'`); // 6 秒
  await nav(BASE);
  await ev(`document.querySelector('[data-nav="pomodoro"]').click(); 'ok'`);
  await sleep(200);
  await ev(`document.querySelector('#pomStart').click(); 'ok'`);
  await nav('about:blank');            // 页面离开，计时器随之销毁
  await sleep(7000);                    // 等它“在离开期间”走完
  await nav(BASE);                      // 回来，触发补记
  await sleep(1200);
  const persisted3 = await ev(`Number(localStorage.getItem('__mockLogged') || 0)`);
  check('离开期间结束，回来只补记 1 条', persisted3 === 2, `累计=${persisted3}`);
  await nav(BASE);
  const persisted4 = await ev(`Number(localStorage.getItem('__mockLogged') || 0)`);
  check('再次刷新不重复补记', persisted4 === 2, `累计=${persisted4}`);

  // ---------- 6. 刷新恢复运行中的计时 ----------
  await ev(`localStorage.setItem('tm_pom_focus','0.2'); 'ok'`); // 12 秒
  await nav(BASE);
  await ev(`document.querySelector('[data-nav="pomodoro"]').click(); 'ok'`);
  await sleep(300);
  await ev(`document.querySelector('#pomStart').click(); 'ok'`);
  await sleep(3000);
  const before = await ev(`document.querySelector('#pomTime').textContent`);
  await nav(BASE); // 刷新
  const after = await ev(`document.querySelector('#pomTime').textContent`);
  const runningAfter = await ev(`document.querySelector('#pomStart').querySelector('use').getAttribute('href')`);
  check('刷新后恢复计时（时间继续减少，未回到 00:12）',
    toSec(after) < 12 && toSec(after) <= toSec(before) + 1, `刷新前 ${before} → 刷新后 ${after}`);
  check('刷新后仍处于运行状态', runningAfter === '#i-pause', runningAfter);

  // ---------- 7. 主线程被阻塞后按时间戳校准（模拟后台节流） ----------
  const beforeBlock = toSec(await ev(`document.querySelector('#pomTime').textContent`));
  await ev(`(() => { const t = Date.now(); while (Date.now() - t < 3000) {} return 'blocked'; })()`);
  await ev(`window.dispatchEvent(new Event('focus')); 'ok'`);
  await sleep(300);
  const afterBlock = toSec(await ev(`document.querySelector('#pomTime').textContent`));
  check('主线程卡顿 3 秒后仍按真实时间校准（减少约 3 秒）',
    beforeBlock - afterBlock >= 3, `${beforeBlock}s → ${afterBlock}s`);

  // ---------- 8. 重置 ----------
  await ev(`document.querySelector('#pomReset').click(); 'ok'`);
  await sleep(300);
  const afterReset = await ev(`document.querySelector('#pomTime').textContent`);
  const savedAfterReset = await ev(`localStorage.getItem('tm_pom_state')`);
  check('重置回到整段时长', afterReset === '00:12', afterReset);
  check('重置后清除持久化状态', !savedAfterReset, String(savedAfterReset));

  ws.close();
  child.kill();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 2 : 0);
})().catch((e) => { console.error('测试脚本异常：', e.message); process.exit(1); });
