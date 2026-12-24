/* ============================================================
   伴学空间（Demo）界面验收（本地替身 + headless Chrome）
   ------------------------------------------------------------
   覆盖：
     · 侧边栏新增「伴学空间（Demo）」入口与单页三合一视图
     · 云自习室：4 个房间卡片、进入/退出专注、倒计时递减、同时只专注一个
     · 学习晒图：本地点赞 +1 / 取消、评论本地追加（无 XSS）
     · 树洞对讲机：标签筛选、空内容拦截、本地投递吐槽（无 XSS）
     · 全程不发起任何 fetch 请求（演示数据只在内存）
     · 顶部 Tab/按钮 nowrap + flex-shrink:0、数字 tabular-nums、多宽度无横向溢出
     · 刷新后仍停留在伴学空间且数据恢复初始态；原有视图仍可正常切换
   截图保存到 output/buddy/
   运行：node scripts/test-buddy-space-ui.js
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
const SHOTS = path.join(ROOT, 'output', 'buddy');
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

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-buddy-'));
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
      await sleep(420);
    };
    const nav = async (url, wait = 2200) => { await send('Page.navigate', { url }); await sleep(wait); };
    const shot = async (name) => {
      const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      fs.writeFileSync(path.join(SHOTS, name), Buffer.from(r.data, 'base64'));
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await viewport(1366, 900);

    // ---------- 登录 ----------
    console.log('\n[A] 登录并打开伴学空间');
    await nav(APP + '/login');
    const loginRes = await evaluate(`fetch('/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ name: '顾帅涛', entry: 'admin', password: 'test1234' })
    }).then(r => r.json()).then(j => j.success === true)`);
    check('管理员登录成功', loginRes === true);
    await nav(APP + '/');

    // 监听后续所有 fetch（验证演示交互不发请求）
    await evaluate(`(() => {
      window.__fetchUrls = [];
      if (!window.__fetchSpied) {
        const of = window.fetch;
        window.fetch = function () {
          try { window.__fetchUrls.push(String(arguments[0])); } catch (e) {}
          return of.apply(this, arguments);
        };
        window.__fetchSpied = true;
      }
      return true;
    })()`);

    const entry = await evaluate(`(() => {
      const btn = document.querySelector('.nav-item[data-nav="buddy"]');
      if (!btn) return null;
      const groupTitle = btn.previousElementSibling ? btn.previousElementSibling.textContent.trim() : '';
      btn.click();
      return { text: btn.textContent.trim(), cls: btn.className, groupTitle };
    })()`);
    check('侧边栏存在「伴学空间（Demo）」入口', !!entry && entry.text === '伴学空间（Demo）', entry);
    check('入口位于「学习陪伴」分组下', !!entry && entry.groupTitle === '学习陪伴', entry);
    await sleep(600);

    const opened = await evaluate(`(() => {
      const v = document.getElementById('viewBuddy');
      const others = [...document.querySelectorAll('.view')].filter(s => s.id !== 'viewBuddy' && !s.hidden).map(s => s.id);
      const navActive = [...document.querySelectorAll('.nav-item.active')].map(b => b.dataset.nav);
      return {
        hidden: v.hidden,
        othersVisible: others,
        pageTitle: document.getElementById('pageTitle').textContent.trim(),
        badge: v.querySelector('.bs-data-badge') ? v.querySelector('.bs-data-badge').textContent.trim() : '',
        tabs: [...v.querySelectorAll('[data-bs-tab]')].map(b => b.dataset.bsTab + ':' + b.textContent.replace(/\\s+/g, ' ').trim()),
        activeTab: v.querySelector('.bs-tab.is-active') ? v.querySelector('.bs-tab.is-active').dataset.bsTab : '',
        navActive,
        docTitle: document.title
      };
    })()`);
    check('点击后展示伴学空间视图且其他视图全部隐藏',
      opened.hidden === false && opened.othersVisible.length === 0, opened);
    check('侧边栏高亮切到伴学空间', opened.navActive.length === 1 && opened.navActive[0] === 'buddy', opened.navActive);
    check('页面标题为「伴学空间（Demo）」', opened.pageTitle === '伴学空间（Demo）' && opened.docTitle.indexOf('伴学空间') === 0, opened.pageTitle);
    check('角标注明「演示数据 / V4 规划接入 Storage 与 RLS」',
      opened.badge === '演示数据 / V4 规划接入 Storage 与 RLS', opened.badge);
    check('顶部三个小 Tab：云自习室 / 学习晒图 / 树洞对讲机',
      opened.tabs.length === 3 && opened.tabs[0].startsWith('room:云自习室') && opened.tabs[1].startsWith('gallery:学习晒图') && opened.tabs[2].startsWith('radio:树洞对讲机'), opened.tabs);
    check('默认停在云自习室 Tab', opened.activeTab === 'room', opened.activeTab);

    // ---------- 云自习室 ----------
    console.log('\n[B] 云自习室：房间卡片与专注联动');
    const roomsInit = await evaluate(`(() => {
      const cards = [...document.querySelectorAll('#bsRoomGrid .bs-room')];
      return cards.map(c => ({
        subject: c.querySelector('.bs-subject').textContent.trim(),
        online: c.querySelector('.bs-online b').textContent.trim(),
        timer: c.querySelector('.bs-timer').textContent.trim(),
        btn: c.querySelector('[data-bs-act="toggle"]').textContent.trim(),
        hintLabel: c.querySelector('.bs-task-label').textContent.trim(),
        task: c.querySelector('.bs-task-name').textContent.trim(),
        state: c.querySelector('.bs-room-state').textContent.trim()
      }));
    })()`);
    check('云自习室渲染 4 个房间卡片', roomsInit.length === 4, roomsInit.length);
    check('每张卡片都有科目、在线人数、倒计时、进入按钮与绑定任务提示',
      roomsInit.every(r => r.subject && /^\d+$/.test(r.online) && /^\d{2}:\d{2}$/.test(r.timer) && r.btn === '进入专注' && r.hintLabel === '当前绑定任务' && r.task.length > 0),
      roomsInit);
    check('倒计时为预设分钟数（25 / 45 / 50 / 30）',
      roomsInit.map(r => r.timer).join(',') === '25:00,45:00,50:00,30:00', roomsInit.map(r => r.timer));
    await shot('01-room-1366.png');

    const beforeEnter = await evaluate(`(() => {
      const card = document.querySelector('#bsRoomGrid .bs-room[data-room="math"]');
      const btn = card.querySelector('[data-bs-act="toggle"]');
      window.__mathOnline0 = Number(card.querySelector('.bs-online b').textContent);
      window.__mathTimer0 = card.querySelector('.bs-timer').textContent;
      const statOnline0 = document.getElementById('bsStatOnline').textContent;
      btn.click();
      return { online0: window.__mathOnline0, timer0: window.__mathTimer0, statOnline0 };
    })()`);
    await sleep(1350);
    const inFocus = await evaluate(`(() => {
      const card = document.querySelector('#bsRoomGrid .bs-room[data-room="math"]');
      const btn = card.querySelector('[data-bs-act="toggle"]');
      const arrow = getComputedStyle(btn);
      return {
        cls: card.className,
        btn: btn.textContent.trim(),
        pressed: btn.getAttribute('aria-pressed'),
        online: Number(card.querySelector('.bs-online b').textContent),
        timer: card.querySelector('.bs-timer').textContent,
        hintLabel: card.querySelector('.bs-task-label').textContent.trim(),
        task: card.querySelector('.bs-task-name').textContent.trim(),
        state: card.querySelector('.bs-room-state').textContent.trim(),
        statFocus: document.getElementById('bsStatFocus').textContent.trim(),
        statOnline: document.getElementById('bsStatOnline').textContent.trim(),
        btnNoWrap: arrow.whiteSpace,
        btnShrink: arrow.flexShrink
      };
    })()`);
    check('点击进入专注后按钮变为「退出专注」',
      inFocus.btn === '退出专注' && inFocus.pressed === 'true', inFocus);
    check('卡片进入专注态并高亮绑定任务',
      inFocus.cls.indexOf('is-focus') >= 0 && inFocus.hintLabel === '正在专注' && inFocus.task.length > 0 && /专注中/.test(inFocus.state), inFocus);
    check('专注中在线人数 +1（含我）', inFocus.online === beforeEnter.online0 + 1, { before: beforeEnter.online0, after: inFocus.online });
    check('倒计时在 1 秒后开始递减', inFocus.timer !== beforeEnter.timer0, { before: beforeEnter.timer0, after: inFocus.timer });
    check('顶部统计显示当前专注房间', inFocus.statFocus === '高数自习室', inFocus.statFocus);
    check('在线总人数同步 +1', Number(inFocus.statOnline) === Number(beforeEnter.statOnline0) + 1, { before: beforeEnter.statOnline0, after: inFocus.statOnline });
    await shot('02-room-focus-1366.png');

    const switched = await evaluate(`(async () => {
      document.querySelector('#bsRoomGrid .bs-room[data-room="english"] [data-bs-act="toggle"]').click();
      const math = document.querySelector('#bsRoomGrid .bs-room[data-room="math"]');
      const eng = document.querySelector('#bsRoomGrid .bs-room[data-room="english"]');
      return {
        mathBtn: math.querySelector('[data-bs-act="toggle"]').textContent.trim(),
        mathFocus: math.classList.contains('is-focus'),
        mathTimer: math.querySelector('.bs-timer').textContent.trim(),
        mathOnline: Number(math.querySelector('.bs-online b').textContent),
        engBtn: eng.querySelector('[data-bs-act="toggle"]').textContent.trim(),
        engFocus: eng.classList.contains('is-focus'),
        statFocus: document.getElementById('bsStatFocus').textContent.trim()
      };
    })()`);
    check('切换到另一个房间时原房间自动退出并复位',
      switched.mathBtn === '进入专注' && switched.mathFocus === false && switched.mathTimer === beforeEnter.timer0 && switched.mathOnline === beforeEnter.online0, switched);
    check('新房间进入专注并更新统计', switched.engBtn === '退出专注' && switched.engFocus === true && switched.statFocus === '四六级晨读室', switched);

    const exited = await evaluate(`(() => {
      const eng = document.querySelector('#bsRoomGrid .bs-room[data-room="english"]');
      eng.querySelector('[data-bs-act="toggle"]').click();
      return {
        btn: eng.querySelector('[data-bs-act="toggle"]').textContent.trim(),
        focus: eng.classList.contains('is-focus'),
        timer: eng.querySelector('.bs-timer').textContent.trim(),
        statFocus: document.getElementById('bsStatFocus').textContent.trim()
      };
    })()`);
    await sleep(1200);
    const exitedTimer = await evaluate(`document.querySelector('#bsRoomGrid .bs-room[data-room="english"] .bs-timer').textContent.trim()`);
    check('再次点击退出专注，倒计时复位且统计回到未开始',
      exited.btn === '进入专注' && exited.focus === false && exited.timer === '45:00' && exited.statFocus === '未开始', exited);
    check('退出后计时停止（1 秒后仍为 45:00）', exitedTimer === '45:00', exitedTimer);

    // ---------- 学习晒图 ----------
    console.log('\n[C] 学习晒图：本地点赞 +1 与本地评论');
    await evaluate(`document.querySelector('[data-bs-tab="gallery"]').click()`);
    await sleep(350);
    const gallery = await evaluate(`(() => {
      const roomPanel = document.querySelector('[data-bs-panel="room"]');
      const panel = document.querySelector('[data-bs-panel="gallery"]');
      return {
        roomHidden: roomPanel.hidden,
        galleryHidden: panel.hidden,
        posts: panel.querySelectorAll('.bs-post').length,
        covers: panel.querySelectorAll('.bs-cover').length,
        firstTitle: panel.querySelector('.bs-post-title').textContent.trim(),
        firstLike: panel.querySelector('.bs-like-btn .bs-num').textContent.trim(),
        firstComments: panel.querySelector('.bs-post .bs-comments').querySelectorAll('.bs-comment').length
      };
    })()`);
    check('切到学习晒图 Tab 只显示该面板', gallery.roomHidden === true && gallery.galleryHidden === false, gallery);
    check('渲染 4 张预设晒图卡片（含 CSS 封面、标题、点赞与评论）',
      gallery.posts === 4 && gallery.covers === 4 && gallery.firstTitle.length > 0 && gallery.firstLike === '18' && gallery.firstComments === 2, gallery);
    await shot('03-gallery-1366.png');

    const like = await evaluate(`(() => {
      const card = document.querySelector('.bs-post[data-post="p1"]');
      const btn = card.querySelector('.bs-like-btn');
      btn.click();
      const after1 = { n: btn.querySelector('.bs-num').textContent.trim(), liked: btn.classList.contains('is-liked'), pressed: btn.getAttribute('aria-pressed') };
      btn.click();
      const after2 = { n: btn.querySelector('.bs-num').textContent.trim(), liked: btn.classList.contains('is-liked'), pressed: btn.getAttribute('aria-pressed') };
      btn.click();
      const after3 = { n: btn.querySelector('.bs-num').textContent.trim(), liked: btn.classList.contains('is-liked') };
      return { after1, after2, after3 };
    })()`);
    check('点赞本地 +1（18 → 19）并标记已赞',
      like.after1.n === '19' && like.after1.liked === true && like.after1.pressed === 'true', like);
    check('再次点击取消点赞回到 18，再点回到 19',
      like.after2.n === '18' && like.after2.liked === false && like.after3.n === '19' && like.after3.liked === true, like);

    const comment = await evaluate(`(async () => {
      const card = document.querySelector('.bs-post[data-post="p1"]');
      const form = card.querySelector('.bs-comment-form');
      const input = form.querySelector('.bs-input');
      const countEl = card.querySelector('.bs-comments-count');
      input.value = '   ';
      form.querySelector('button[type="submit"]').click();
      await new Promise(r => setTimeout(r, 80));
      const afterEmpty = card.querySelectorAll('.bs-comment').length;
      input.value = '测试评论：加油，一起上岸！';
      form.querySelector('button[type="submit"]').click();
      await new Promise(r => setTimeout(r, 120));
      const items = [...card.querySelectorAll('.bs-comment')];
      const last = items[items.length - 1];
      return {
        afterEmpty,
        count: items.length,
        countLabel: countEl.textContent.trim(),
        lastWho: last.querySelector('b').textContent.trim(),
        lastText: last.textContent.trim(),
        inputValue: input.value
      };
    })()`);
    check('空评论不会追加', comment.afterEmpty === 2, comment);
    check('评论本地追加成功并更新评论数（2 → 3）',
      comment.count === 3 && comment.countLabel === '评论 3' && comment.lastWho === '我' && comment.lastText.indexOf('测试评论：加油，一起上岸！') >= 0 && comment.lastText.indexOf('我') === 0 && comment.inputValue === '', comment);

    const commentXss = await evaluate(`(async () => {
      const card = document.querySelector('.bs-post[data-post="p2"]');
      const form = card.querySelector('.bs-comment-form');
      const input = form.querySelector('.bs-input');
      window.__xss = undefined;
      input.value = '<img src=x onerror="window.__xss=1">';
      form.querySelector('button[type="submit"]').click();
      await new Promise(r => setTimeout(r, 120));
      const items = [...card.querySelectorAll('.bs-comment')];
      const last = items[items.length - 1];
      return {
        count: items.length,
        children: last.children.length,
        text: last.textContent,
        xss: window.__xss === undefined ? 'none' : String(window.__xss)
      };
    })()`);
    check('评论按纯文本渲染，不解析 HTML（无 XSS）',
      commentXss.count === 2 && commentXss.children === 1 && commentXss.text.indexOf('<img src=x') >= 0 && commentXss.xss === 'none', commentXss);

    // ---------- 树洞对讲机 ----------
    console.log('\n[D] 树洞对讲机：标签筛选与本地投递');
    await evaluate(`document.querySelector('[data-bs-tab="radio"]').click()`);
    await sleep(350);
    const radio = await evaluate(`(() => {
      const panel = document.querySelector('[data-bs-panel="radio"]');
      return {
        hidden: panel.hidden,
        vents: panel.querySelectorAll('.bs-vent').length,
        chips: [...panel.querySelectorAll('.bs-chip')].map(c => c.textContent.replace(/\\s+/g, ' ').trim()),
        activeChip: panel.querySelector('.bs-chip.is-active') ? panel.querySelector('.bs-chip.is-active').dataset.tag : '',
        firstText: panel.querySelector('.bs-vent-text').textContent.trim()
      };
    })()`);
    check('切到树洞对讲机 Tab，渲染 6 条预设短句',
      radio.hidden === false && radio.vents === 6 && radio.firstText.length > 0, radio);
    check('筛选标签为 全部 / 焦虑 / 求助 / 打气 / 日常 且带计数',
      radio.chips.length === 5 && radio.chips[0] === '全部6' && radio.chips[1] === '焦虑2' && radio.chips[2] === '求助1' && radio.chips[3] === '打气2' && radio.chips[4] === '日常1' && radio.activeChip === '全部',
      radio.chips);
    await shot('04-radio-1366.png');

    const filtered = await evaluate(`(() => {
      const chip = [...document.querySelectorAll('.bs-chip')].find(c => c.dataset.tag === '焦虑');
      chip.click();
      const items = [...document.querySelectorAll('#bsVentList .bs-vent')];
      return {
        n: items.length,
        tags: items.map(i => i.querySelector('.bs-vent-tag').textContent.trim()),
        active: document.querySelector('.bs-chip.is-active').dataset.tag,
        emptyHidden: document.getElementById('bsVentEmpty').hidden
      };
    })()`);
    check('点击「焦虑」筛选后只剩 2 条且标签全部匹配',
      filtered.n === 2 && filtered.tags.every(t => t === '焦虑') && filtered.active === '焦虑' && filtered.emptyHidden === true, filtered);

    const emptySubmit = await evaluate(`(async () => {
      const form = document.getElementById('bsVentForm');
      document.getElementById('bsVentText').value = '   ';
      form.querySelector('button[type="submit"]').click();
      await new Promise(r => setTimeout(r, 120));
      return {
        msgHidden: document.getElementById('bsVentMsg').hidden,
        msg: document.getElementById('bsVentMsg').textContent.trim(),
        vents: document.querySelectorAll('#bsVentList .bs-vent').length
      };
    })()`);
    check('空内容投递被拦截并提示',
      emptySubmit.msgHidden === false && /先写点什么/.test(emptySubmit.msg) && emptySubmit.vents === 2, emptySubmit);

    const added = await evaluate(`(async () => {
      document.getElementById('bsVentText').value = '今天高数作业终于写完了，来树洞打个卡！';
      document.getElementById('bsVentText').dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('bsVentTag').value = '打气';
      document.getElementById('bsVentNick').value = '帅涛';
      document.getElementById('bsVentCount').textContent;
      const countBefore = document.getElementById('bsVentCount').textContent.trim();
      document.getElementById('bsVentForm').querySelector('button[type="submit"]').click();
      await new Promise(r => setTimeout(r, 150));
      const items = [...document.querySelectorAll('#bsVentList .bs-vent')];
      const first = items[0];
      return {
        countBefore,
        n: items.length,
        active: document.querySelector('.bs-chip.is-active').dataset.tag,
        chips: [...document.querySelectorAll('.bs-chip')].map(c => c.textContent.replace(/\\s+/g, ' ').trim()),
        firstNew: first.classList.contains('is-new'),
        firstName: first.querySelector('.bs-vent-name').textContent.trim(),
        firstTag: first.querySelector('.bs-vent-tag').textContent.trim(),
        firstTime: first.querySelector('.bs-vent-time').textContent.trim(),
        firstText: first.querySelector('.bs-vent-text').textContent.trim(),
        textValue: document.getElementById('bsVentText').value,
        nickValue: document.getElementById('bsVentNick').value,
        msgHidden: document.getElementById('bsVentMsg').hidden
      };
    })()`);
    check('投递后自动回到「全部」并把新吐槽置顶（6 → 7）',
      added.n === 7 && added.active === '全部' && added.firstNew === true && added.firstName === '帅涛' && added.firstTag === '打气' && added.firstTime === '刚刚' && added.firstText === '今天高数作业终于写完了，来树洞打个卡！' && added.textValue === '' && added.nickValue === '' && added.msgHidden === true,
      added);
    check('标签计数与 Tab 计数同步更新',
      added.chips[0] === '全部7' && added.chips[3] === '打气3' && added.countBefore === '19 / 140', { chips: added.chips, countBefore: added.countBefore });
    await shot('05-radio-added-1366.png');

    const ventXss = await evaluate(`(async () => {
      window.__xss2 = undefined;
      document.getElementById('bsVentText').value = '<b>加粗</b><img src=x onerror="window.__xss2=1">';
      document.getElementById('bsVentTag').value = '日常';
      document.getElementById('bsVentNick').value = '<i>坏昵称</i>';
      document.getElementById('bsVentForm').querySelector('button[type="submit"]').click();
      await new Promise(r => setTimeout(r, 150));
      const first = document.querySelector('#bsVentList .bs-vent');
      const name = first.querySelector('.bs-vent-name');
      const text = first.querySelector('.bs-vent-text');
      return {
        nameChildren: name.children.length,
        nameText: name.textContent,
        textChildren: text.children.length,
        textText: text.textContent,
        xss: window.__xss2 === undefined ? 'none' : String(window.__xss2),
        total: document.querySelectorAll('#bsVentList .bs-vent').length
      };
    })()`);
    check('匿名昵称与吐槽内容按纯文本渲染（无 XSS）',
      ventXss.total === 8 && ventXss.nameChildren === 0 && ventXss.nameText === '<i>坏昵称</i>' && ventXss.textChildren === 0 && ventXss.textText === '<b>加粗</b><img src=x onerror="window.__xss2=1">' && ventXss.xss === 'none',
      ventXss);

    const filterDaily = await evaluate(`(() => {
      [...document.querySelectorAll('.bs-chip')].find(c => c.dataset.tag === '日常').click();
      const items = [...document.querySelectorAll('#bsVentList .bs-vent')];
      return { n: items.length, tags: items.map(i => i.querySelector('.bs-vent-tag').textContent.trim()) };
    })()`);
    check('新投递的「日常」吐槽可被标签筛出（日常 1 → 2）',
      filterDaily.n === 2 && filterDaily.tags.every(t => t === '日常'), filterDaily);

    // 空筛选状态（本地构造：把筛选切到无数据的标签场景不存在，跳过；此处恢复全部）
    await evaluate(`[...document.querySelectorAll('.bs-chip')].find(c => c.dataset.tag === '全部').click()`);

    // ---------- 无写库 / 无网络请求 ----------
    console.log('\n[E] 演示交互全程零网络请求');
    const fetchUrls = await evaluate(`window.__fetchUrls.slice()`);
    check('打开与操作伴学空间期间未发起任何 fetch 请求', fetchUrls.length === 0, fetchUrls.slice(0, 5));

    // ---------- 样式约束与响应式 ----------
    console.log('\n[F] 按钮不换行、数字等宽与多宽度无横向溢出');
    const style = await evaluate(`(() => {
      const cs = (el) => el ? getComputedStyle(el) : null;
      const tab = document.querySelector('.bs-tab');
      const btn = document.querySelector('.bs-room .bs-btn');
      const badge = document.querySelector('.bs-data-badge');
      const timer = document.querySelector('.bs-timer');
      const online = document.querySelector('.bs-online b');
      const like = document.querySelector('.bs-like-btn');
      const ventTime = document.querySelector('.bs-vent-time');
      const stat = document.querySelector('.bs-stat-value');
      const tabTops = [...document.querySelectorAll('.bs-tab')].map(t => Math.round(t.getBoundingClientRect().top));
      const tabHeights = [...document.querySelectorAll('.bs-tab')].map(t => Math.round(t.getBoundingClientRect().height));
      return {
        tabWs: cs(tab).whiteSpace, tabShrink: cs(tab).flexShrink,
        btnWs: cs(btn).whiteSpace, btnShrink: cs(btn).flexShrink,
        badgeWs: cs(badge).whiteSpace, badgeShrink: cs(badge).flexShrink,
        timerNum: cs(timer).fontVariantNumeric, onlineNum: cs(online).fontVariantNumeric,
        likeNum: cs(like).fontVariantNumeric, ventTimeNum: cs(ventTime).fontVariantNumeric, statNum: cs(stat).fontVariantNumeric,
        tabTops, tabHeights
      };
    })()`);
    check('顶部 Tab 与按钮均为 white-space: nowrap + flex-shrink: 0',
      style.tabWs === 'nowrap' && style.tabShrink === '0' && style.btnWs === 'nowrap' && style.btnShrink === '0' && style.badgeWs === 'nowrap' && style.badgeShrink === '0', style);
    check('顶部三个 Tab 保持同一行', new Set(style.tabTops).size === 1 && Math.max(...style.tabHeights) <= 40, style);
    check('倒计时/人数/点赞/时间/统计数字使用 tabular-nums',
      [style.timerNum, style.onlineNum, style.likeNum, style.ventTimeNum, style.statNum].every(v => String(v).indexOf('tabular-nums') >= 0), style);

    for (const w of WIDTHS) {
      await viewport(w);
      for (const tabKey of ['room', 'gallery', 'radio']) {
        await evaluate(`document.querySelector('[data-bs-tab="${tabKey}"]').click()`);
        await sleep(260);
        const m = await evaluate(`(() => {
          const doc = document.documentElement;
          const vw = doc.clientWidth;
          const tabs = document.querySelector('.bs-tabs');
          const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.left >= -1 && r.right <= vw + 1; };
          const tabRects = [...document.querySelectorAll('.bs-tab')].map(t => t.getBoundingClientRect());
          const tabsSingleRow = new Set(tabRects.map(r => Math.round(r.top))).size === 1;
          const badge = document.querySelector('.bs-data-badge').getBoundingClientRect();
          const activeTab = document.querySelector('.bs-tab.is-active').dataset.bsTab;
          const out = {
            vw, activeTab,
            overflow: doc.scrollWidth - vw,
            tabsSingleRow,
            badgeInside: badge.right <= vw + 1 && badge.left >= -1,
            tabWhite: [...document.querySelectorAll('.bs-tab')].every(t => getComputedStyle(t).whiteSpace === 'nowrap'),
            tabShrink: [...document.querySelectorAll('.bs-tab')].every(t => getComputedStyle(t).flexShrink === '0'),
            itemsInside: true
          };
          if (activeTab === 'room') {
            out.itemsInside = [...document.querySelectorAll('#bsRoomGrid .bs-room')].every(c => {
              const cb = c.getBoundingClientRect();
              const bb = c.querySelector('.bs-btn').getBoundingClientRect();
              return cb.width > 0 && cb.innerWidth !== 0 && bb.right <= cb.right + 1 && bb.left >= cb.left - 1 && visible(c);
            });
          } else if (activeTab === 'gallery') {
            out.itemsInside = [...document.querySelectorAll('#bsPostGrid .bs-post')].every(c => {
              const cb = c.getBoundingClientRect();
              const fb = c.querySelector('.bs-comment-form').getBoundingClientRect();
              const btn = c.querySelector('.bs-comment-form .bs-btn').getBoundingClientRect();
              return cb.width > 0 && fb.right <= cb.right + 1 && btn.right <= cb.right + 1 && visible(c);
            });
          } else {
            const comp = document.querySelector('.bs-composer').getBoundingClientRect();
            const chipEls = [...document.querySelectorAll('.bs-chip')];
            out.itemsInside = comp.width > 0 && comp.right <= vw + 1 && comp.left >= -1 &&
              chipEls.every(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.right <= vw + 1 && getComputedStyle(el).whiteSpace === 'nowrap'; });
          }
          return out;
        })()`);
        const label = `宽 ${w}px · ${tabKey}`;
        check(`${label}: 页面无横向溢出`, m.overflow <= 0, m);
        check(`${label}: Tab 单行不换行、角标与内容卡片在视口内`,
          m.tabsSingleRow === true && m.tabWhite === true && m.tabShrink === true && m.badgeInside === true && m.itemsInside === true, m);
        if ([1366, 390].includes(w)) {
          const idx = tabKey === 'room' ? '06' : (tabKey === 'gallery' ? '07' : '08');
          await shot(`${idx}-${tabKey}-${w}.png`);
        }
      }
    }
    await evaluate(`document.querySelector('[data-bs-tab="radio"]').click()`);
    await viewport(1366);
    await sleep(250);

    // ---------- 刷新还原 & 原有视图可用 ----------
    console.log('\n[G] 刷新还原与既有视图回归');
    await evaluate(`document.querySelector('[data-bs-tab="radio"]').click()`);
    await nav(APP + '/', 2600);
    const afterReload = await evaluate(`(() => {
      const v = document.getElementById('viewBuddy');
      return {
        buddyVisible: v && !v.hidden,
        pageTitle: document.getElementById('pageTitle').textContent.trim(),
        navActive: [...document.querySelectorAll('.nav-item.active')].map(b => b.dataset.nav),
        statDone: (document.getElementById('bsStatDone') || {}).textContent || '',
        rooms: document.querySelectorAll('#bsRoomGrid .bs-room').length,
        likeText: document.querySelector('.bs-like-btn .bs-num') ? document.querySelector('.bs-like-btn .bs-num').textContent.trim() : '',
        vents: document.querySelectorAll('#bsVentList .bs-vent').length,
        firstVent: document.querySelector('.bs-vent-text') ? document.querySelector('.bs-vent-text').textContent.trim() : ''
      };
    })()`);
    check('刷新后仍停留在伴学空间', afterReload.buddyVisible === true && afterReload.pageTitle === '伴学空间（Demo）' && afterReload.navActive.indexOf('buddy') >= 0, afterReload);
    check('刷新后演示数据恢复初始态（4 房间 / 点赞 18 / 6 条树洞 / 统计归零）',
      afterReload.rooms === 4 && afterReload.likeText === '18' && afterReload.vents === 6 && afterReload.statDone === '0 次 · 0 分钟' && afterReload.firstVent.indexOf('熬夜') >= 0,
      afterReload);

    const regress = await evaluate(`(async () => {
      const clickNav = (k) => document.querySelector('.nav-item[data-nav="' + k + '"]').click();
      clickNav('tasks');
      await new Promise(r => setTimeout(r, 300));
      const tasksOn = !document.getElementById('viewTasks').hidden && document.getElementById('viewBuddy').hidden;
      clickNav('pomodoro');
      await new Promise(r => setTimeout(r, 300));
      const pomoOn = !document.getElementById('viewPomodoro').hidden;
      clickNav('fitness');
      await new Promise(r => setTimeout(r, 400));
      const fitnessOn = !document.getElementById('viewFitness').hidden && document.getElementById('viewBuddy').hidden;
      clickNav('buddy');
      await new Promise(r => setTimeout(r, 300));
      const buddyBack = !document.getElementById('viewBuddy').hidden && !document.getElementById('viewFitness').hidden === false;
      return { tasksOn, pomoOn, fitnessOn, buddyBack };
    })()`);
    check('任务管理 / 番茄钟 / 健身中心仍可正常切换，再回伴学空间也正常',
      regress.tasksOn === true && regress.pomoOn === true && regress.fitnessOn === true && regress.buddyBack === true, regress);

    check('全程无未捕获 JS 错误', pageErrors.length === 0, pageErrors.slice(0, 3));

    console.log(`\n===== 伴学空间界面验收：通过 ${passed} 项，失败 ${failures.length} 项 =====`);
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
