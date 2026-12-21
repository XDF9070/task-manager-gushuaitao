/* ============================================================
   登录/注册双模式页面浏览器渲染与交互验证（本地替身 + Chrome CDP）
   ------------------------------------------------------------
   截图保存到 output/register-screenshots/：
     · 01-login-desktop.png     登录模式（桌面）
     · 02-register-desktop.png  注册模式（桌面）
     · 03-register-mobile.png   注册模式（手机 390×844）
   运行：node scripts/shot-register.js
   ============================================================ */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const SHOT_DIR = process.env.REG_SHOT_DIR
  || 'C:/Users/13525/.workbuddy-key-fallback/2026-11-12-22-43-03/output/register-screenshots';
const MOCK_PORT = Number(process.env.REG_CDP_MOCK_PORT || 3365);
const APP_PORT = Number(process.env.REG_CDP_APP_PORT || 3490);
const CDP_PORT = Number(process.env.REG_CDP_PORT || 9337);
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const APP = `http://127.0.0.1:${APP_PORT}`;
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const TEST_REG_CODE = 'TEST-ONLY-REG-CODE-8888';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log('  PASS  ' + name); }
  else { failures.push(name + (detail !== undefined ? ' :: ' + JSON.stringify(detail) : '')); console.log('  FAIL  ' + name); }
}
async function waitReady(url, tries = 80) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.status < 500) return true; } catch (_) {}
    await sleep(200);
  }
  return false;
}
function getJSON(port, urlPath) {
  return new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port, path: urlPath }, (r) => {
      let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}
class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pend = new Map();
    this.ready = new Promise((res, rej) => {
      this.ws.addEventListener('open', res, { once: true });
      this.ws.addEventListener('error', rej, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch (_) { return; }
      if (m.id && this.pend.has(m.id)) {
        const p = this.pend.get(m.id); this.pend.delete(m.id);
        if (m.error) p.rej(new Error(m.error.message)); else p.res(m.result);
      }
    });
  }
  send(method, params = {}) {
    const i = ++this.id;
    return new Promise((res, rej) => {
      this.pend.set(i, { res, rej });
      this.ws.send(JSON.stringify({ id: i, method, params }));
      setTimeout(() => { if (this.pend.has(i)) { this.pend.delete(i); rej(new Error('timeout ' + method)); } }, 30000);
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    return r.result && r.result.value;
  }
  close() { try { this.ws.close(); } catch (_) {} }
}

async function shot(cdp, filename) {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const r = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  const file = path.join(SHOT_DIR, filename);
  fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
  return file;
}

async function main() {
  const logs = [];
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttask-reg-'));
  const mock = spawn(process.execPath, [path.join(__dirname, 'owner-mock.js')], {
    cwd: ROOT, env: Object.assign({}, process.env, { MOCK_PORT: String(MOCK_PORT), MOCK_NO_PASSWORD_NAME: '李四' }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  mock.stdout.on('data', (d) => logs.push('[mock] ' + d.toString().trim()));
  mock.stderr.on('data', (d) => logs.push('[mock:err] ' + d.toString().trim()));

  const app = spawn(process.execPath, [path.join(ROOT, 'main.js')], {
    cwd: ROOT, env: Object.assign({}, process.env, {
      PORT: String(APP_PORT), VERCEL: '1', NODE_ENV: 'test', TRUST_PROXY: 'false',
      SUPABASE_URL: MOCK, SUPABASE_SERVICE_ROLE_KEY: 'test-service-role', SUPABASE_ANON_KEY: '',
      SESSION_SECRET: 'test-session-secret-0123456789', SITE_PASSWORD: 'test1234',
      VISITOR_AUTH_ENABLED: '1', ADMIN_VISITOR_NAMES: '顾帅涛',
      REGISTRATION_CODE: TEST_REG_CODE, AI_API_KEY: '', DEEPSEEK_API_KEY: ''
    }), stdio: ['ignore', 'pipe', 'pipe']
  });
  app.stdout.on('data', (d) => logs.push('[app] ' + d.toString().trim()));
  app.stderr.on('data', (d) => logs.push('[app:err] ' + d.toString().trim()));

  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${profileDir}`, `--remote-debugging-port=${CDP_PORT}`,
    '--window-size=1280,860', 'about:blank'
  ], { stdio: 'ignore' });

  let cdp = null;
  try {
    if (!await waitReady(MOCK + '/__dump') || !await waitReady(APP + '/api/auth/status')) throw new Error('本地服务启动失败');
    let ver = null;
    for (let i = 0; i < 80; i++) { try { ver = await getJSON(CDP_PORT, '/json/version'); break; } catch (_) { await sleep(200); } }
    if (!ver) throw new Error('Chrome CDP 启动失败');
    const tab = await new Promise((res, rej) => {
      const r = http.request({ host: '127.0.0.1', port: CDP_PORT, path: '/json/new?about:blank', method: 'PUT' }, (x) => {
        let b = ''; x.on('data', (c) => (b += c)); x.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
      });
      r.on('error', rej); r.end();
    });
    cdp = new CDP(tab.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: APP + '/login' });
    await sleep(1500);

    const loginState = await cdp.eval(`JSON.stringify({
      modeTabs: !document.getElementById('modeTabs').hidden,
      loginVisible: !document.getElementById('loginForm').hidden,
      registerHidden: document.getElementById('registerForm').hidden
    })`);
    const ls = JSON.parse(loginState);
    check('桌面：登录/注册切换可见，默认登录模式', ls.modeTabs && ls.loginVisible && ls.registerHidden, ls);
    console.log('  截图：' + await shot(cdp, '01-login-desktop.png'));

    await cdp.eval(`document.querySelector('#modeTabs [data-mode="register"]').click()`);
    await sleep(300);
    const regState = await cdp.eval(`JSON.stringify({
      loginHidden: document.getElementById('loginForm').hidden,
      registerVisible: !document.getElementById('registerForm').hidden,
      fields: ['regName','regCode','regPassword','regConfirm'].every(id => !!document.getElementById(id))
    })`);
    const rs = JSON.parse(regState);
    check('点击「注册」切换到注册表单且四项齐全', rs.loginHidden && rs.registerVisible && rs.fields, rs);
    console.log('  截图：' + await shot(cdp, '02-register-desktop.png'));

    // 前端校验：两次密码不一致
    await cdp.eval(`(() => {
      document.getElementById('regName').value = '李四';
      document.getElementById('regCode').value = 'TEST-ONLY-REG-CODE-8888';
      document.getElementById('regPassword').value = 'test1234';
      document.getElementById('regConfirm').value = 'test9999';
      document.getElementById('registerForm').dispatchEvent(new Event('submit', {cancelable:true, bubbles:true}));
    })()`);
    await sleep(200);
    const mismatch = await cdp.eval(`document.getElementById('regMsgText').textContent`);
    check('两次密码不一致前端即时提示', mismatch === '两次密码不一致，请重新输入', mismatch);

    // 真实提交注册成功
    await cdp.eval(`(() => {
      document.getElementById('regConfirm').value = 'test1234';
      document.getElementById('registerForm').dispatchEvent(new Event('submit', {cancelable:true, bubbles:true}));
    })()`);
    await sleep(700);
    const success = await cdp.eval(`JSON.stringify({
      msg: document.getElementById('regMsgText').textContent,
      ok: document.getElementById('regMsg').classList.contains('ok'),
      btn: document.querySelector('#regSubmitBtn .label').textContent
    })`);
    const ss = JSON.parse(success);
    check('注册成功显示返回登录提示', ss.ok && /注册成功/.test(ss.msg) && ss.btn === '返回登录', ss);

    await cdp.eval(`document.getElementById('regSubmitBtn').click()`);
    await sleep(300);
    const backState = await cdp.eval(`JSON.stringify({
      loginVisible: !document.getElementById('loginForm').hidden,
      name: document.getElementById('visitorName').value
    })`);
    const bs = JSON.parse(backState);
    check('点击「返回登录」回到登录页并预填姓名', bs.loginVisible && bs.name === '李四', bs);

    // 手机视图
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await cdp.eval(`document.querySelector('#modeTabs [data-mode="register"]').click()`);
    await sleep(400);
    const mobile = await cdp.eval(`JSON.stringify({
      cardWidth: document.getElementById('card').getBoundingClientRect().width,
      viewport: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth
    })`);
    const ms = JSON.parse(mobile);
    check('手机宽度无横向溢出', ms.cardWidth <= ms.viewport && ms.scrollWidth <= ms.viewport + 1, ms);
    console.log('  截图：' + await shot(cdp, '03-register-mobile.png'));

    console.log(`\n===== 浏览器验证：通过 ${passed} 项，失败 ${failures.length} 项 =====`);
    if (failures.length) { failures.forEach((f) => console.log('  ✗ ' + f)); process.exitCode = 1; }
  } finally {
    try { cdp && cdp.close(); } catch (_) {}
    try { chrome.kill(); } catch (_) {}
    try { app.kill(); } catch (_) {}
    try { mock.kill(); } catch (_) {}
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (_) {}
    await sleep(150);
  }
}

main().catch((e) => { console.error('浏览器验证异常：', e && e.stack || e); process.exitCode = 1; });
