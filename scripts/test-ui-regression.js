/* ============================================================
   全站回归 · UI 冒烟（相册改动后确认原有模块未受影响）
   ------------------------------------------------------------
   用法：node scripts/test-ui-regression.js <url> <cookie> [--width=1366]
   覆盖：首页/任务/番茄钟/AI/相册 五页渲染、横向溢出、运行时错误、
         新建任务 → 出现 → 删除（走真实 UI 与确认弹窗）
   ============================================================ */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const args = process.argv.slice(2);
const BASE = args[0];
const COOKIE = args[1];
const WIDTH = Number((args.find((a) => a.startsWith('--width=')) || '--width=1366').split('=')[1]);
const HEIGHT = WIDTH < 500 ? 844 : 900;
const PORT = 9600 + Math.floor(Math.random() * 90);
const SHOTS = 'D:/APP/SmartTask-V3/screenshots/album';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-reg-'));
fs.mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJSON = (p) => new Promise((res, rej) => { http.get({ host: '127.0.0.1', port: PORT, path: p }, (r) => { let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } }); }).on('error', rej); });
const putJSON = (p) => new Promise((res, rej) => { const q = http.request({ host: '127.0.0.1', port: PORT, path: p, method: 'PUT' }, (r) => { let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } }); }); q.on('error', rej); q.end(); });

(async () => {
  const child = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--hide-scrollbars', '--mute-audio', `--window-size=${WIDTH},${HEIGHT}`,
    `--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`, 'about:blank'], { stdio: 'ignore' });
  let ready = false;
  for (let i = 0; i < 80; i++) { try { await getJSON('/json/version'); ready = true; break; } catch (_) { await sleep(250); } }
  if (!ready) { console.log('FATAL Chrome 启动失败'); child.kill(); process.exit(2); }

  const target = await putJSON('/json/new?about:blank');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let id = 0; const pending = new Map(); const errs = [];
  const send = (m, p = {}) => new Promise((res, rej) => {
    const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method: m, params: p }));
    setTimeout(() => { if (pending.has(i)) { pending.delete(i); rej(new Error('timeout ' + m)); } }, 30000);
  });
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { const { res, rej } = pending.get(m.id); pending.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); }
    else if (m.method === 'Runtime.exceptionThrown') { const t = m.params.exceptionDetails; errs.push(((t.exception && t.exception.description) || t.text).slice(0, 200)); }
  });
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: WIDTH < 500 });
  await send('Network.setCookie', { name: 'tm_session', value: COOKIE, domain: '127.0.0.1', path: '/' }).catch(() => {});

  const ev = async (x) => {
    const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(String((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text));
    return r.result.value;
  };
  const shot = async (n) => { const r = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(SHOTS, n), Buffer.from(r.data, 'base64')); };
  const res = []; const push = (n, p, d) => { res.push({ n, p, d }); console.log(`${p ? 'PASS' : 'FAIL'}  ${n}${d ? '  ' + d : ''}`); };
  const measure = () => ev(`(() => ({
    vw: document.documentElement.clientWidth, sw: document.documentElement.scrollWidth,
    overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    title: document.title
  }))()`);
  const waitBoot = async () => {
    for (let i = 0; i < 60; i++) {
      const t = await ev('document.title');
      if (/\s·\s/.test(t)) return t;
      await sleep(300);
    }
    return null;
  };

  await send('Page.navigate', { url: BASE + '/' });
  await sleep(1200);
  push('首页启动完成（标题带页面前缀）', !!(await waitBoot()), '');

  const views = [
    ['dashboard', '首页'], ['tasks', '任务管理'], ['pomodoro', '番茄钟'], ['ai', 'AI 任务助手'], ['album', '我的相册']
  ];
  for (const [nav, title] of views) {
    await ev(`document.querySelector('.nav-item[data-nav="${nav}"]').click()`);
    await sleep(nav === 'album' ? 1500 : 900);
    const mm = await measure();
    const shown = await ev(`Array.from(document.querySelectorAll('[id^="view"]')).filter(e=>!e.hidden).map(e=>e.id).join(',')`);
    const okTitle = mm.title.indexOf(title) === 0;
    push(`${title}：视图正确 + 标题正确`, okTitle && shown.length > 0, `shown=${shown} title=${mm.title}`);
    push(`${title}：${WIDTH}px 无横向溢出`, mm.overflow === 0, `overflow=${mm.overflow}`);
    await shot(`reg-${WIDTH}-${nav}.png`);
  }

  // ---------- 新建任务 → 删除 ----------
  await ev(`document.querySelector('.nav-item[data-nav="tasks"]').click()`);
  await sleep(800);
  const before = await ev(`document.querySelectorAll('#taskList .task').length`);
  await ev(`document.querySelector('#btnAddTop').click()`);
  await sleep(600);
  const modalOpen = await ev(`(() => { const m=document.querySelector('#taskModal'); return !!m && !m.hidden; })()`);
  await ev(`(() => { const i=document.querySelector('#fTitle'); i.value='回归测试任务-相册改动'; i.dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('#modalSave').click(); })()`);
  await sleep(2200);
  const after = await ev(`document.querySelectorAll('#taskList .task').length`);
  push('新建任务弹窗可打开', modalOpen === true, `open=${modalOpen}`);
  push('新建任务后列表 +1', after === before + 1, `${before} → ${after}`);

  // 删除刚建的任务（列表按创建排序，找标题匹配项）
  const delClicked = await ev(`(() => {
    const t = Array.from(document.querySelectorAll('#taskList .task')).find(x => /回归测试任务-相册改动/.test(x.textContent));
    if (!t) return false;
    const b = t.querySelector('[data-act="del"]');
    if (!b) return false;
    b.click();
    return true;
  })()`);
  await sleep(700);
  await ev(`(() => { const b=document.querySelector('#confirmOk'); if (b) b.click(); })()`);
  await sleep(2000);
  const afterDel = await ev(`document.querySelectorAll('#taskList .task').length`);
  push('删除任务后列表回到原数量', delClicked === true && afterDel === before, `clicked=${delClicked} ${after}→${afterDel} (target=${before})`);

  push('全程运行时错误 = 0', errs.length === 0, errs.slice(0, 2).join(' | '));

  const okN = res.filter((r) => r.p).length;
  console.log(`\n=== ${WIDTH}px 回归: ${okN}/${res.length} PASS ===`);
  res.filter((r) => !r.p).forEach((r) => console.log(' 失败: ' + r.n + ' :: ' + r.d));

  ws.close(); child.kill();
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) {}
  process.exit(0);
})().catch((e) => { console.log('FATAL ' + (e && e.stack || e)); process.exit(2); });
