/* ============================================================
   首页欢迎语 / 右上角头像「按登录身份动态显示」端到端测试
   ------------------------------------------------------------
   启动 scripts/owner-mock.js + main.js（本地替身，绝不访问真实库），
   再用本机 Chrome headless 通过 CDP 加载真实前端页面，验证：
     · 管理员（顾帅涛）显示自己的姓名
     · 学生 A（张三）、学生 B（李四）各自显示自己的姓名
     · 退出后管理员重登恢复显示顾帅涛
     · 刷新页面姓名仍正确
     · 前端传入 ?name= 不能改变身份显示
   并保存每个场景的截图到 output/welcome-screenshots/。
   运行：node scripts/test-welcome-name.js
   ============================================================ */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const SHOT_DIR = process.env.WELCOME_SHOT_DIR
  || 'C:/Users/13525/.workbuddy-key-fallback/2026-11-12-22-43-03/output/welcome-screenshots';
const MOCK_PORT = Number(process.env.WELCOME_MOCK_PORT || 3315);
const APP_PORT = Number(process.env.WELCOME_APP_PORT || 3450);
const CDP_PORT = Number(process.env.WELCOME_CDP_PORT || 9333);
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const APP = `http://127.0.0.1:${APP_PORT}`;
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';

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

async function waitReady(url, tries = 80) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.status < 500) return true; } catch (_) {}
    await sleep(200);
  }
  return false;
}

function getJSON(port, p) {
  return new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port, path: p }, (r) => {
      let b = ''; r.on('data', (c) => (b += c));
      r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}

function cookieFrom(res) {
  const arr = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie() : [res.headers.get('set-cookie') || ''];
  const hit = arr.map((s) => String(s).split(';')[0].trim()).find((s) => s.startsWith('tm_session='));
  return hit || '';
}

async function login(name, entry) {
  const r = await fetch(APP + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, entry, password: 'test1234' })
  });
  const text = await r.text();
  if (r.status !== 200) throw new Error(`登录失败 ${name}: ${r.status} ${text}`);
  return cookieFrom(r);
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
        const p = this.pend.get(m.id);
        this.pend.delete(m.id);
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
  close() { try { this.ws.close(); } catch (_) {} }
}

async function readDom(cdp) {
  const r = await cdp.send('Runtime.evaluate', {
    expression: `JSON.stringify({
      greet: (document.getElementById('welcomeGreet')||{}).textContent || '',
      avatarText: (document.getElementById('userAvatar')||{}).textContent || '',
      avatarTitle: (document.getElementById('userAvatar')||{}).title || '',
      sessionUser: window.__SMARTTASK_USER__ ? window.__SMARTTASK_USER__.name : null
    })`,
    returnByValue: true
  });
  return JSON.parse(r.result.value);
}

async function openPage(cdp, cookie, url) {
  await cdp.send('Network.setCookie', {
    name: 'tm_session',
    value: cookie.replace(/^tm_session=/, ''),
    domain: '127.0.0.1',
    path: '/',
    httpOnly: true,
    sameSite: 'Lax'
  });
  await cdp.send('Page.navigate', { url });
  await sleep(1400);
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
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smarttask-welcome-'));
  const mock = spawn(process.execPath, [path.join(__dirname, 'owner-mock.js')], {
    cwd: ROOT, env: Object.assign({}, process.env, { MOCK_PORT: String(MOCK_PORT) }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  mock.stdout.on('data', (d) => logs.push('[mock] ' + d.toString().trim()));
  mock.stderr.on('data', (d) => logs.push('[mock:err] ' + d.toString().trim()));

  const app = spawn(process.execPath, [path.join(ROOT, 'main.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PORT: String(APP_PORT), VERCEL: '1', NODE_ENV: 'test', TRUST_PROXY: 'false',
      SUPABASE_URL: MOCK, SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
      SUPABASE_ANON_KEY: '', SESSION_SECRET: 'test-session-secret-0123456789',
      SITE_PASSWORD: 'test1234', VISITOR_AUTH_ENABLED: '1',
      ADMIN_VISITOR_NAMES: '顾帅涛', AI_API_KEY: '', DEEPSEEK_API_KEY: ''
    }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  app.stdout.on('data', (d) => logs.push('[app] ' + d.toString().trim()));
  app.stderr.on('data', (d) => logs.push('[app:err] ' + d.toString().trim()));

  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${profileDir}`, `--remote-debugging-port=${CDP_PORT}`,
    '--window-size=1280,760', 'about:blank'
  ], { stdio: 'ignore' });

  let cdp = null;
  try {
    const okMock = await waitReady(MOCK + '/__dump');
    const okApp = await waitReady(APP + '/api/auth/status');
    if (!okMock || !okApp) throw new Error('本地服务启动失败: mock=' + okMock + ' app=' + okApp);

    let ver = null;
    for (let i = 0; i < 80; i++) {
      try { ver = await getJSON(CDP_PORT, '/json/version'); break; } catch (_) { await sleep(200); }
    }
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
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 760, deviceScaleFactor: 1, mobile: false
    });

    const greetRe = /^(夜深了|早上好|中午好|下午好|晚上好)/;
    const adminCookie = await login('顾帅涛', 'admin');
    const zhangCookie = await login('张三', 'student');
    const liCookie = await login('李四', 'student');

    // 1. 管理员
    await openPage(cdp, adminCookie, APP + '/');
    let dom = await readDom(cdp);
    check('管理员欢迎语显示顾帅涛', dom.greet === '晚上好，顾帅涛！' || /^(夜深了|早上好|中午好|下午好|晚上好)，顾帅涛！$/.test(dom.greet), dom);
    check('管理员头像标题为顾帅涛', dom.avatarTitle === '顾帅涛' && dom.avatarText === '顾', dom);
    check('管理员服务端会话姓名=顾帅涛', dom.sessionUser === '顾帅涛', dom);
    check('管理员问候语符合时间逻辑', greetRe.test(dom.greet), dom.greet);
    console.log('  SHOT  ' + await shot(cdp, '01-admin-gushuaitao.png'));

    // 2. 学生 A
    await openPage(cdp, zhangCookie, APP + '/');
    dom = await readDom(cdp);
    check('学生A欢迎语显示张三', /^(夜深了|早上好|中午好|下午好|晚上好)，张三！$/.test(dom.greet), dom);
    check('学生A头像标题为张三', dom.avatarTitle === '张三' && dom.avatarText === '张', dom);
    check('学生A会话姓名=张三', dom.sessionUser === '张三', dom);
    console.log('  SHOT  ' + await shot(cdp, '02-student-zhangsan.png'));

    // 3. 学生 B
    await openPage(cdp, liCookie, APP + '/');
    dom = await readDom(cdp);
    check('学生B欢迎语显示李四', /^(夜深了|早上好|中午好|下午好|晚上好)，李四！$/.test(dom.greet), dom);
    check('学生B头像标题为李四', dom.avatarTitle === '李四' && dom.avatarText === '李', dom);
    check('学生B会话姓名=李四', dom.sessionUser === '李四', dom);
    console.log('  SHOT  ' + await shot(cdp, '03-student-lisi.png'));

    // 4. 前端传 name 参数不能伪造身份
    await openPage(cdp, liCookie, APP + '/?name=' + encodeURIComponent('顾帅涛'));
    dom = await readDom(cdp);
    check('伪造 ?name=顾帅涛 仍显示李四', /，李四！$/.test(dom.greet) && dom.avatarTitle === '李四', dom);

    // 5. 刷新页面仍正确
    await cdp.send('Page.reload', { ignoreCache: false });
    await sleep(1400);
    dom = await readDom(cdp);
    check('刷新后仍显示李四', /，李四！$/.test(dom.greet) && dom.avatarTitle === '李四', dom);
    console.log('  SHOT  ' + await shot(cdp, '04-student-lisi-refresh.png'));

    // 6. 学生退出后管理员重新登录
    await cdp.send('Network.deleteCookies', { name: 'tm_session', domain: '127.0.0.1', path: '/' });
    await cdp.send('Page.navigate', { url: APP + '/login' });
    await sleep(600);
    await openPage(cdp, adminCookie, APP + '/');
    dom = await readDom(cdp);
    check('退出后管理员重登恢复顾帅涛', /，顾帅涛！$/.test(dom.greet) && dom.avatarTitle === '顾帅涛', dom);
    check('重登后不残留李四姓名', dom.greet.indexOf('李四') === -1 && dom.sessionUser === '顾帅涛', dom);
    console.log('  SHOT  ' + await shot(cdp, '05-admin-after-relogin.png'));

    // 7. 首页默认文案不含任何固定姓名（未注入身份前）
    const html = await (await fetch(APP + '/')).text();
    check('首页 HTML 不含梁小乐/顾帅涛写死欢迎语',
      html.indexOf('晚上好，顾帅涛！') === -1 && html.indexOf('梁小乐') === -1 && html.indexOf('title="顾帅涛"') === -1);

    console.log('\n结果：' + passed + ' 通过 / ' + failures.length + ' 失败');
    if (failures.length) { console.log('失败项：\n - ' + failures.join('\n - ')); process.exitCode = 1; }
    console.log('截图目录：' + SHOT_DIR);
  } catch (err) {
    console.error('测试异常：', err.message);
    console.error(logs.slice(-30).join('\n'));
    process.exitCode = 1;
  } finally {
    if (cdp) cdp.close();
    chrome.kill();
    app.kill();
    mock.kill();
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (_) {}
  }
}

main();
