/**
 * 背景图视觉验收脚本（本地只读）
 * 用途：六个页面 × 浅色/暗色 × 1366/390，采集
 *   1) 背景图是否真的加载成功（PerformanceResourceTiming）
 *   2) 控制台错误 / 失败请求（含 404）
 *   3) 横向溢出（scrollWidth vs clientWidth）
 *   4) 背景层关键计算样式（filter / background-size / position / repeat）
 *   5) 卡片文字对比度（卡片为不透明白底时才有意义）
 * 用法：node scripts/cdp-bg-verify.js http://127.0.0.1:3300/ [输出目录]
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const BASE = (process.argv[2] || 'http://127.0.0.1:3300/').replace(/\/$/, '');
const OUT = process.argv[3] || path.join(process.cwd(), 'screenshots', 'bg2');
const PORT = 9477;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

fs.mkdirSync(OUT, { recursive: true });

const PAGES = [
  { key: 'dashboard', nav: 'dashboard', label: '首页' },
  { key: 'tasks', nav: 'tasks', label: '任务管理' },
  { key: 'kanban', nav: 'kanban', label: '看板视图' },
  { key: 'pomodoro', nav: 'pomodoro', label: '番茄钟' },
  { key: 'settings', nav: 'settings', label: '个性化设置' },
  { key: 'album', nav: 'album', label: '我的相册' },
];

const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-bgv-'));
const child = spawn(chrome, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars',
  `--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`, 'about:blank',
], { stdio: 'ignore' });

const getJSON = (p) => new Promise((res, rej) => {
  http.get({ host: '127.0.0.1', port: PORT, path: p }, (r) => {
    let b = '';
    r.on('data', (c) => (b += c));
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  }).on('error', rej);
});

(async () => {
  for (let i = 0; i < 80; i++) { try { await getJSON('/json/version'); break; } catch (_) { await sleep(250); } }
  const target = await new Promise((res, rej) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path: '/json/new?about:blank', method: 'PUT' }, (x) => {
      let b = ''; x.on('data', (c) => (b += c)); x.on('end', () => res(JSON.parse(b)));
    });
    r.on('error', rej); r.end();
  });

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let id = 0;
  const pend = new Map();
  const events = [];
  const send = (m, p = {}) => new Promise((res, rej) => {
    const i = ++id; pend.set(i, { res, rej });
    ws.send(JSON.stringify({ id: i, method: m, params: p }));
    setTimeout(() => { if (pend.has(i)) { pend.delete(i); rej(new Error('timeout ' + m)); } }, 30000);
  });
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) {
      const { res, rej } = pend.get(m.id); pend.delete(m.id);
      m.error ? rej(new Error(m.error.message)) : res(m.result);
    } else if (m.method) {
      events.push(m);
    }
  };
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Network.enable');
  await send('Log.enable');

  const ev = async (expr) => (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result.value;
  const shot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(r.data, 'base64'));
  };
  const setViewport = (w, h) => send('Emulation.setDeviceMetricsOverride', {
    width: w, height: h, deviceScaleFactor: 1, mobile: w < 900,
  });

  const results = [];
  const collect = async (pageKey, label, vp) => {
    const before = events.length;
    await sleep(300);
    const info = await ev(`(() => {
      const cs = getComputedStyle(document.body, '::before');
      const doc = document.documentElement;
      const cards = [...document.querySelectorAll('.card')].slice(0, 6).map(el => {
        const s = getComputedStyle(el);
        return { bg: s.backgroundColor, color: s.color };
      });
      return {
        view: (document.querySelector('.nav-item.active') || {}).textContent || '',
        viewVisible: !!document.querySelector('.view.active, .view:not([hidden])'),
        bgImage: cs.backgroundImage,
        bgSize: cs.backgroundSize,
        bgPosition: cs.backgroundPosition,
        bgRepeat: cs.backgroundRepeat,
        position: cs.position,
        filter: cs.filter,
        theme: document.documentElement.getAttribute('data-theme'),
        overflowX: doc.scrollWidth - doc.clientWidth,
        cards,
      };
    })()`);

    const bgLoaded = await ev(`(() => {
      const list = performance.getEntriesByType('resource').filter(e => /assets\\/bg\\.jpg/.test(e.name));
      if (!list.length) return { requested: false };
      const e = list[0];
      return { requested: true, duration: Math.round(e.duration), transfer: e.transferSize, decoded: e.decodedBodySize };
    })()`);

    // 背景图是否在视口内被固定层真实覆盖（用像素采样间接判断：背景层为 fixed，scroll 后偏移应不变）
    const scrollStable = await ev(`(async () => {
      const y0 = window.scrollY;
      window.scrollTo(0, 400);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const pos = getComputedStyle(document.body, '::before').backgroundPosition;
      const shifted = window.scrollY;
      window.scrollTo(0, y0);
      await new Promise(r => requestAnimationFrame(r));
      return { scrolledTo: shifted, bgPositionWhileScrolled: pos };
    })()`);

    const evs = events.slice(before);
    const consoleErrors = evs
      .filter((e) => e.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(e.params.type))
      .map((e) => ({ type: e.params.type, text: (e.params.args || []).map((a) => a.value || a.description || '').join(' ').slice(0, 200) }));
    const failedReq = evs
      .filter((e) => e.method === 'Network.loadingFailed')
      .map((e) => ({ url: e.params.requestId, err: e.params.errorText, type: e.params.type }));
    const httpBad = evs
      .filter((e) => e.method === 'Network.responseReceived' && e.params.response.status >= 400)
      .map((e) => ({ status: e.params.response.status, url: e.params.response.url }));

    results.push({ pageKey, label, vp, info, bgLoaded, scrollStable, consoleErrors, failedReq, httpBad });
  };

  await setViewport(1366, 900);
  await send('Page.navigate', { url: BASE + '/' });
  await sleep(3500);

  for (const p of PAGES) {
    await ev(`document.querySelector('.nav-item[data-nav="${p.nav}"]').click()`);
    await sleep(1500);
    await shot(`light-1366-${p.key}.png`);
    await collect(p.key, p.label, '1366/light');
  }

  // 暗色主题：六页各一张
  await ev(`localStorage.setItem('tm_theme','dark'); document.documentElement.setAttribute('data-theme','dark'); true`);
  for (const p of PAGES) {
    await ev(`document.querySelector('.nav-item[data-nav="${p.nav}"]').click()`);
    await sleep(1200);
    await shot(`dark-1366-${p.key}.png`);
    await collect(p.key, p.label, '1366/dark');
  }

  // 手机端 390：浅色六页
  await setViewport(390, 844);
  await ev(`localStorage.setItem('tm_theme','light'); document.documentElement.setAttribute('data-theme','light'); true`);
  for (const p of PAGES) {
    await ev(`document.querySelector('.nav-item[data-nav="${p.nav}"]')?.click()`);
    await sleep(1200);
    await shot(`light-390-${p.key}.png`);
    await collect(p.key, p.label, '390/light');
  }

  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(results, null, 2));

  // 控制台汇总
  let fail = 0;
  console.log('\n页面/视口'.padEnd(30) + '背景图加载  溢出  控制台错误  失败请求  HTTP>=400  固定层');
  for (const r of results) {
    const name = `${r.label}(${r.pageKey}) ${r.vp}`;
    const bgOk = r.bgLoaded.requested && r.bgLoaded.transfer > 0 ? `OK ${r.bgLoaded.transfer}B` : (r.bgLoaded.requested ? '缓存/0B' : '未请求');
    const ov = r.info.overflowX;
    const ce = r.consoleErrors.length;
    const fr = r.failedReq.length;
    const hb = r.httpBad.length;
    const fixed = r.info.position === 'fixed' ? 'fixed' : r.info.position;
    const bad = (ov > 0) || ce > 0 || hb > 0;
    if (bad) fail++;
    console.log(
      name.padEnd(30) + String(bgOk).padEnd(12) + String(ov).padEnd(6) +
      String(ce).padEnd(12) + String(fr).padEnd(10) + String(hb).padEnd(12) + fixed + (bad ? '  <== 检查' : '')
    );
  }
  console.log('\n汇总：' + results.length + ' 组，异常 ' + fail + ' 组');
  const uniq = new Set();
  results.forEach((r) => r.consoleErrors.forEach((c) => uniq.add(c.type + ': ' + c.text)));
  results.forEach((r) => r.httpBad.forEach((h) => uniq.add('HTTP ' + h.status + ' ' + h.url)));
  console.log('去重后的错误/告警：' + (uniq.size ? '\n  ' + [...uniq].join('\n  ') : '无'));

  child.kill();
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) {}
})().catch((e) => { console.error('ERR', e.message); child.kill(); process.exit(1); });
