/* ============================================================
   精确视口截图 / 布局量测（CDP，仅开发用）
   ------------------------------------------------------------
   用法：
     node scripts/cdp-shot.js <url> <width> <height> <输出png> [--measure]
   说明：通过 Emulation.setDeviceMetricsOverride 强制视口，
        绕过 headless 新版的 500px 最小窗口限制。
   ============================================================ */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const args = process.argv.slice(2);
const url = args[0];
const width = Number(args[1] || 390);
const height = Number(args[2] || 844);
const out = args[3] || path.join(os.tmpdir(), `shot-${width}x${height}.png`);
const wantMeasure = args.includes('--measure');

const PORT = 9400 + Math.floor(Math.random() * 200);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-prof-'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

(async () => {
  const child = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--hide-scrollbars', '--mute-audio',
    `--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`, 'about:blank'
  ], { stdio: 'ignore' });

  let ready = false;
  for (let i = 0; i < 60; i++) {
    try { await httpGetJSON('/json/version'); ready = true; break; } catch (_) { await sleep(250); }
  }
  if (!ready) { console.error('Chrome 启动失败'); child.kill(); process.exit(1); }

  const target = await httpPut(`/json/new?about:blank`);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const msgId = ++id;
    pending.set(msgId, { resolve, reject });
    ws.send(JSON.stringify({ id: msgId, method, params }));
  });

  const pageErrors = [];
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      pageErrors.push((d.exception && d.exception.description || d.text || '').split('\n')[0]);
    }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    }
  });

  await new Promise((r) => ws.addEventListener('open', r, { once: true }));

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: width < 900
  });

  await send('Page.navigate', { url });
  await sleep(2600);

  // --ls=key=value 先写入 localStorage 再重新加载，用于模拟不同状态
  const lsArgs = args.filter((a) => a.startsWith('--ls=')).map((a) => a.slice(5));
  if (lsArgs.length) {
    for (const kv of lsArgs) {
      const i = kv.indexOf('=');
      const k = kv.slice(0, i);
      const v = kv.slice(i + 1);
      await send('Runtime.evaluate', {
        expression: `localStorage.setItem(${JSON.stringify(k)}, ${JSON.stringify(v)}); 'ok'`,
        returnByValue: true
      });
    }
    await send('Page.navigate', { url });
    await sleep(2400);
  }

  // --click=<css selector> 可重复，用于切换到指定视图后再量测
  const clicks = args.filter((a) => a.startsWith('--click=')).map((a) => a.slice(8));
  for (const sel of clicks) {
    await send('Runtime.evaluate', {
      expression: `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (el) el.click(); return !!el; })()`,
      returnByValue: true
    });
    await sleep(700);
  }

  // --eval=<js> 在截图前执行一段脚本（可重复），用于模拟交互
  for (const code of args.filter((a) => a.startsWith('--eval=')).map((a) => a.slice(7))) {
    await send('Runtime.evaluate', { expression: code, returnByValue: true, awaitPromise: true });
    await sleep(900);
  }

  if (wantMeasure) {
    const expr = `(() => {
      const doc = document.documentElement;
      const vw = doc.clientWidth;
      const wide = [], inner = [];
      for (const el of document.querySelectorAll('body *')) {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const cls = (el.getAttribute('class') || '').slice(0, 40);
        const tag = el.tagName.toLowerCase() + (cls ? '.' + cls.replace(/\\s+/g, '.') : '');
        if (r.right > vw + 1) wide.push(tag + '@' + Math.round(r.right));
        const ox = getComputedStyle(el).overflowX;
        if (ox === 'visible' && el.scrollWidth - el.clientWidth > 2) {
          inner.push(tag + '[+' + (el.scrollWidth - el.clientWidth) + ']');
        }
      }
      return JSON.stringify({ vw, scrollW: doc.scrollWidth, overflow: doc.scrollWidth - vw, wide: wide.slice(0, 8), inner: inner.slice(0, 12) });
    })()`;
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
    console.log(r.result.value);
  }

  if (args.includes('--errors')) {
    console.log(pageErrors.length ? `JS_ERRORS=${pageErrors.length} ${JSON.stringify(pageErrors.slice(0, 3))}` : 'JS_ERRORS=0');
  }

  const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
  console.error(`截图已保存：${out}`);

  ws.close();
  child.kill();
  process.exit(0);
})().catch((e) => { console.error('失败：', e.message); process.exit(1); });
