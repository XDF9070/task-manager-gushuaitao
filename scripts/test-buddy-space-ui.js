/* ============================================================
   伴学空间界面验收（本地替身 + Realtime 替身 + headless Chrome）
   ------------------------------------------------------------
   覆盖：
     · 侧边栏「伴学空间（Demo）」入口与单页三合一视图
     · 云自习室 Realtime Presence：study-room:<roomId> 频道、track 载荷、
       真实在线人数 onlineUsers.length、1 秒定时器 HH:MM:SS 同桌计时
     · 多成员加入/离开、任务更新重 track、退出/离开视图时 untrack + removeChannel
     · 降级兜底：未配置公共密钥、未登录、连接失败/重连失败后本地单人计时
     · 学习晒图：本地点赞 +1 / 取消、评论本地追加（无 XSS）
     · 树洞对讲机：标签筛选、空内容拦截、本地投递吐槽（无 XSS）
     · 顶部 Tab/按钮 nowrap + flex-shrink:0、数字 tabular-nums、多宽度无横向溢出
     · 刷新后仍停留在伴学空间且演示数据恢复初始态；原有视图仍可正常切换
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

function hmsSeconds(text) {
  const m = /(\d{2}):(\d{2}):(\d{2})/.exec(String(text || ''));
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : -1;
}

// 等待 1 秒定时器把文本刷新成新值（最多等 timeout，避免与 interval 相位差导致偶发误判）
async function waitTextChange(evaluate, expr, prev, timeout = 3000) {
  const start = Date.now();
  let cur = prev;
  while (Date.now() - start < timeout) {
    await sleep(150);
    cur = await evaluate(expr);
    if (cur !== prev) break;
  }
  return cur;
}

/* ---------- 注入到页面：Supabase Realtime Presence 替身 ---------- */
function installFakeRealtime() {
  var server = {};
  var channels = [];
  var clients = [];
  var globalNextFail = '';

  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  function emitSync(topic) {
    channels.forEach(function (ch) {
      if (ch.topic !== topic || ch.status !== 'SUBSCRIBED') return;
      if (typeof ch.syncCb === 'function') {
        try { ch.syncCb(); } catch (e) { window.__fakeSyncErr = String(e); }
      }
    });
  }

  function makeChannel(client, topic, opts) {
    var key = opts && opts.config && opts.config.presence && opts.config.presence.key
      ? String(opts.config.presence.key) : '';
    var ch = {
      topic: topic, key: key, opts: opts,
      status: 'INIT', syncCb: null, subscribeCb: null,
      trackCalls: [], untrackCalls: 0, removed: false, timer: null
    };
    ch.on = function (type, filter, cb) {
      if (type === 'presence' && filter && filter.event === 'sync') ch.syncCb = cb;
      return ch;
    };
    ch.subscribe = function (cb) {
      ch.subscribeCb = cb;
      ch.timer = setTimeout(function () {
        if (ch.removed) return;
        if (client.__nextFail === 'channelError' || client.__nextFail === 'alwaysChannelError') {
          if (client.__nextFail === 'channelError') client.__nextFail = '';
          ch.status = 'CHANNEL_ERROR';
          cb('CHANNEL_ERROR');
          return;
        }
        ch.status = 'SUBSCRIBED';
        cb('SUBSCRIBED');
      }, 15);
      return ch;
    };
    ch.track = function (meta) {
      ch.trackCalls.push(clone(meta));
      if (client.__nextFail === 'trackError') {
        client.__nextFail = '';
        return Promise.resolve('error');
      }
      if (!server[topic]) server[topic] = {};
      var k = ch.key || ('anon-' + channels.length);
      server[topic][k] = [Object.assign({ presence_ref: k + '-ref' }, meta)];
      setTimeout(function () { emitSync(topic); }, 0);
      return Promise.resolve('ok');
    };
    ch.untrack = function () {
      ch.untrackCalls += 1;
      if (server[topic] && ch.key && server[topic][ch.key]) {
        delete server[topic][ch.key];
        setTimeout(function () { emitSync(topic); }, 0);
      }
      return Promise.resolve('ok');
    };
    ch.presenceState = function () { return clone(server[topic] || {}); };
    ch.unsubscribe = function () {
      ch.removed = true;
      if (ch.timer) clearTimeout(ch.timer);
      ch.status = 'CLOSED';
      return Promise.resolve('ok');
    };
    channels.push(ch);
    return ch;
  }

  function createClient(url, key, options) {
    var client = {
      url: url, key: key, options: options, removed: [],
      __nextFail: globalNextFail,
      channel: function (topic, opts) { return makeChannel(client, topic, opts); },
      removeChannel: function (ch) {
        client.removed.push(ch.topic);
        ch.removed = true;
        if (ch.timer) clearTimeout(ch.timer);
        if (server[ch.topic] && ch.key && server[ch.topic][ch.key]) delete server[ch.topic][ch.key];
        ch.status = 'CLOSED';
        setTimeout(function () { emitSync(ch.topic); }, 0);
        return Promise.resolve('ok');
      }
    };
    clients.push(client);
    return client;
  }

  window.supabase = { createClient: createClient };
  window.__fakeRealtime = {
    server: server,
    channels: channels,
    clients: clients,
    addMember: function (topic, key, meta) {
      if (!server[topic]) server[topic] = {};
      server[topic][key] = [Object.assign({ presence_ref: key + '-ref' }, meta)];
      emitSync(topic);
    },
    removeMember: function (topic, key) {
      if (server[topic]) delete server[topic][key];
      emitSync(topic);
    },
    setFail: function (mode) {
      globalNextFail = mode || '';
      clients.forEach(function (c) { c.__nextFail = globalNextFail; });
    },
    snapshot: function () {
      return channels.map(function (ch) {
        return {
          topic: ch.topic, key: ch.key, status: ch.status, removed: ch.removed,
          tracked: !!(server[ch.topic] && ch.key && server[ch.topic][ch.key]),
          tracks: ch.trackCalls.length, untracks: ch.untrackCalls,
          lastTrack: ch.trackCalls.length ? ch.trackCalls[ch.trackCalls.length - 1] : null,
          presenceKey: ch.opts && ch.opts.config && ch.opts.config.presence ? ch.opts.config.presence.key : null
        };
      });
    }
  };
  return true;
}

/* ---------- 注入到页面：/api/realtime/config 降级响应 ---------- */
function installConfigFallback(mode) {
  var realFetch = window.fetch;
  window.__cfgFetchCount = 0;
  window.fetch = function (input, init) {
    var url = String(input);
    if (url.indexOf('/api/realtime/config') >= 0) {
      window.__cfgFetchCount += 1;
      var body;
      if (mode === 'no_key') {
        body = {
          success: true, authenticated: true, realtimeConfigured: false,
          user: { id: 'u-fallback', name: '顾帅涛' },
          realtime: { enabled: false, url: '', anonKey: '', reason: 'PUBLIC_KEY_MISSING' }
        };
      } else {
        body = {
          success: true, authenticated: false, realtimeConfigured: true, user: null,
          realtime: { enabled: false, url: '', anonKey: '', reason: 'NOT_LOGGED_IN' }
        };
      }
      return Promise.resolve(new Response(JSON.stringify(body), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      }));
    }
    return realFetch.apply(this, arguments);
  };
  return true;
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
    SUPABASE_URL: MOCK, SUPABASE_SERVICE_ROLE_KEY: 'test-service-role', SUPABASE_ANON_KEY: 'test-anon-key',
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
    const leaveBuddyToTasks = async () => {
      await evaluate(`(() => {
        const b = document.querySelector('.nav-item[data-nav="tasks"]');
        if (b) b.click();
        return true;
      })()`);
      await sleep(250);
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await viewport(1366, 900);

    // ============================================================
    // [A] 登录并打开伴学空间（注入 Realtime 替身）
    // ============================================================
    console.log('\n[A] 登录并打开伴学空间');
    await nav(APP + '/login');
    const loginRes = await evaluate(`fetch('/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ name: '顾帅涛', entry: 'admin', password: 'test1234' })
    }).then(r => r.json()).then(j => j.success === true)`);
    check('管理员登录成功', loginRes === true);
    await nav(APP + '/');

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
      window.__realSupabaseGlobal = !!(window.supabase && typeof window.supabase.createClient === 'function');
      (${installFakeRealtime.toString()})();
      const btn = document.querySelector('.nav-item[data-nav="buddy"]');
      if (!btn) return null;
      const groupTitle = btn.previousElementSibling ? btn.previousElementSibling.textContent.trim() : '';
      btn.click();
      return { text: btn.textContent.trim(), cls: btn.className, groupTitle, realSdk: window.__realSupabaseGlobal };
    })()`);
    check('侧边栏存在「伴学空间（Demo）」入口', !!entry && entry.text === '伴学空间（Demo）', entry);
    check('入口位于「学习陪伴」分组下', !!entry && entry.groupTitle === '学习陪伴', entry);
    check('页面已加载本地 supabase-js UMD（window.supabase.createClient 可用）', !!entry && entry.realSdk === true, entry);
    await sleep(500);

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

    // ============================================================
    // [B] 云自习室大厅：不再展示假人数，等待进入房间才建频道
    // ============================================================
    console.log('\n[B] 云自习室大厅');
    const lobby = await evaluate(`(() => {
      const v = document.getElementById('viewBuddy');
      const cards = [...v.querySelectorAll('#bsRoomGrid .bs-room')];
      return {
        count: cards.length,
        cards: cards.map(c => ({
          subject: c.querySelector('.bs-subject').textContent.trim(),
          onlineText: c.querySelector('.bs-online').textContent.replace(/\\s+/g, ' ').trim(),
          timer: c.querySelector('.bs-timer').textContent.trim(),
          state: c.querySelector('.bs-room-state').textContent.trim(),
          btn: c.querySelector('[data-bs-act="enter"]').textContent.trim(),
          hintLabel: c.querySelector('.bs-task-label').textContent.trim(),
          task: c.querySelector('.bs-task-name').textContent.trim()
        })),
        bannerState: document.getElementById('bsRtBanner').dataset.state,
        bannerText: document.getElementById('bsRtText').textContent.trim(),
        retryHidden: document.getElementById('bsRtRetry').hidden,
        statOnline: document.getElementById('bsStatOnline').textContent.trim(),
        statFocus: document.getElementById('bsStatFocus').textContent.trim(),
        statDone: document.getElementById('bsStatDone').textContent.trim(),
        lobbyHidden: document.getElementById('bsRoomLobby').hidden,
        roomHidden: document.getElementById('bsRoomView').hidden,
        channels: window.__fakeRealtime.channels.length,
        fetchUrls: window.__fetchUrls.slice()
      };
    })()`);
    check('云自习室渲染 4 个房间卡片', lobby.count === 4, lobby.count);
    check('每张卡片都有科目、实时在线标识、目标时长、进入按钮与绑定任务',
      lobby.cards.every(c => c.subject && c.onlineText === '实时在线' && /^\d{2}:\d{2}$/.test(c.timer) && c.btn === '进入专注' && c.hintLabel === '当前绑定任务' && c.task.length > 0),
      lobby.cards);
    check('卡片不再显示预设假人数（42/28/35/19 均不存在）',
      lobby.cards.every(c => !/\d/.test(c.onlineText)) &&
      [42, 28, 35, 19].every(n => !lobby.cards.some(c => c.onlineText.indexOf(String(n)) >= 0)),
      lobby.cards.map(c => c.onlineText));
    check('房间目标时长正确（25:00 / 45:00 / 50:00 / 30:00）',
      lobby.cards.map(c => c.timer).join(',') === '25:00,45:00,50:00,30:00', lobby.cards.map(c => c.timer));
    check('每张卡片标注对应目标分钟数',
      lobby.cards.map(c => c.state).join(',') === '目标 25 分钟,目标 45 分钟,目标 50 分钟,目标 30 分钟', lobby.cards.map(c => c.state));
    check('进入前不创建任何 Realtime 频道', lobby.channels === 0, lobby.channels);
    check('配置接口返回后顶部状态为「实时服务就绪」且不显示重试',
      lobby.bannerState === 'ok' && lobby.bannerText.indexOf('实时服务就绪') >= 0 && lobby.retryHidden === true,
      { state: lobby.bannerState, text: lobby.bannerText, retryHidden: lobby.retryHidden });
    check('未进入房间时统计为占位（在线 — / 未开始 / 时长 —）',
      lobby.statOnline === '—' && lobby.statFocus === '未开始' && lobby.statDone === '—',
      { online: lobby.statOnline, focus: lobby.statFocus, done: lobby.statDone });
    check('大厅显示、房间内页隐藏', lobby.lobbyHidden === false && lobby.roomHidden === true, lobby);
    check('仅发起 1 次 /api/realtime/config 请求',
      lobby.fetchUrls.length === 1 && lobby.fetchUrls[0].indexOf('/api/realtime/config') >= 0, lobby.fetchUrls);
    await shot('01-room-lobby-1366.png');

    // ============================================================
    // [C] 进入房间：频道订阅 / track / 房间内页 / 同桌计时
    // ============================================================
    console.log('\n[C] 进入房间：Presence 订阅与同桌计时');
    await evaluate(`(() => {
      window.__enterClickAt = Date.now();
      document.querySelector('#bsRoomGrid .bs-room[data-room="math"] [data-bs-act="enter"]').click();
      return true;
    })()`);
    await sleep(240);
    const inroom = await evaluate(`(() => {
      const cards = [...document.querySelectorAll('#bsMemberGrid .bs-member')];
      const snap = window.__fakeRealtime.snapshot();
      return {
        lobbyHidden: document.getElementById('bsRoomLobby').hidden,
        viewHidden: document.getElementById('bsRoomView').hidden,
        name: document.getElementById('bsInroomName').textContent.trim(),
        subject: document.getElementById('bsInroomSubject').textContent.trim(),
        meta: document.getElementById('bsInroomMeta').textContent.trim(),
        inroomOnline: document.getElementById('bsInroomOnline').textContent.trim(),
        statOnline: document.getElementById('bsStatOnline').textContent.trim(),
        statFocus: document.getElementById('bsStatFocus').textContent.trim(),
        statDone: document.getElementById('bsStatDone').textContent.trim(),
        bannerState: document.getElementById('bsRtBanner').dataset.state,
        bannerText: document.getElementById('bsRtText').textContent.trim(),
        retryHidden: document.getElementById('bsRtRetry').hidden,
        members: cards.map(c => ({
          uid: c.dataset.uid,
          avatar: c.querySelector('.bs-avatar-lg').textContent.trim(),
          name: c.querySelector('.bs-member-nick').textContent.trim(),
          me: !!c.querySelector('.bs-me-tag'),
          task: c.querySelector('.bs-member-task').textContent.trim(),
          elapsed: c.querySelector('.bs-elapsed').textContent.trim(),
          goal: c.querySelector('.bs-member-goal').textContent.trim(),
          state: c.querySelector('.bs-member-state').textContent.trim()
        })),
        snap,
        serverKeys: Object.keys(window.__fakeRealtime.server['study-room:math'] || {}),
        taskInput: document.getElementById('bsRoomTaskInput').value,
        clickAt: window.__enterClickAt
      };
    })()`);
    const firstCh = inroom.snap[0] || {};
    const firstTrack = firstCh.lastTrack || {};
    const firstJoinedAt = firstTrack.joined_at || 0;
    check('点击进入专注后切到房间内页（大厅隐藏）', inroom.lobbyHidden === true && inroom.viewHidden === false, inroom);
    check('房间内页显示房间名、科目、目标与频道名',
      inroom.name === '高数自习室' && inroom.subject === '高等数学' &&
      inroom.meta.indexOf('目标 25 分钟') >= 0 && inroom.meta.indexOf('study-room:math') >= 0, inroom);
    check('使用 supabase.channel("study-room:math") 创建唯一频道',
      inroom.snap.length === 1 && firstCh.topic === 'study-room:math', inroom.snap);
    check('频道订阅成功且 presence key 为当前用户 id',
      firstCh.status === 'SUBSCRIBED' && firstCh.tracked === true && !!firstCh.presenceKey && firstCh.presenceKey === firstTrack.user_id,
      firstCh);
    check('进入房间 track 载荷为 { user_id, name, task, joined_at }',
      firstTrack.user_id === firstCh.presenceKey && firstTrack.name === '顾帅涛' &&
      firstTrack.task === '订正高数第三章错题' && typeof firstTrack.joined_at === 'number' &&
      Math.abs(firstTrack.joined_at - inroom.clickAt) < 4000, firstTrack);
    check('服务端（替身）Presence 已登记本人且在线人数为 1',
      inroom.serverKeys.length === 1 && inroom.inroomOnline === '1' && inroom.statOnline === '1', inroom);
    check('房间内页展示本人成员卡片（首字母/昵称/任务/我标签）',
      inroom.members.length === 1 && inroom.members[0].avatar === '顾' && inroom.members[0].name === '顾帅涛' &&
      inroom.members[0].me === true && inroom.members[0].task.indexOf('订正高数第三章错题') >= 0 &&
      inroom.members[0].state === '我已进入专注', inroom.members);
    check('成员卡片显示「已专注 HH:MM:SS」且从 0 开始',
      /^已专注 00:00:0\d$/.test(inroom.members[0].elapsed) && inroom.members[0].goal === '目标 25 分钟', inroom.members[0]);
    check('顶部统计同步显示房间名与我的专注时长',
      inroom.statFocus === '高数自习室' && /^00:00:0\d$/.test(inroom.statDone), inroom);
    check('实时状态条显示已连接与真实在线人数',
      inroom.bannerState === 'ok' && inroom.bannerText.indexOf('study-room:math') >= 0 &&
      inroom.bannerText.indexOf('在线 1 人') >= 0 && inroom.retryHidden === true, inroom.bannerText);
    check('我的专注任务输入框预填房间绑定任务', inroom.taskInput === '订正高数第三章错题', inroom.taskInput);
    await shot('02-inroom-1366.png');

    const elapsed1 = inroom.members[0].elapsed;
    const statDone1 = inroom.statDone;
    const elapsed2Text = await waitTextChange(evaluate,
      "document.querySelector('#bsMemberGrid .bs-member .bs-elapsed').textContent.trim()", elapsed1);
    const elapsed2 = await evaluate(`(() => ({
      elapsed: document.querySelector('#bsMemberGrid .bs-member .bs-elapsed').textContent.trim(),
      statDone: document.getElementById('bsStatDone').textContent.trim()
    }))()`);
    check('1 秒定时器驱动「已专注」递增（HH:MM:SS）',
      elapsed2Text !== elapsed1 && hmsSeconds(elapsed2.elapsed) >= hmsSeconds(elapsed1) + 1 && hmsSeconds(elapsed2.statDone) >= hmsSeconds(statDone1) + 1,
      { elapsed1, elapsed2 });

    // ============================================================
    // [D] 多人 Presence：加入 / 离开 / XSS / 更新任务 / 退出清理
    // ============================================================
    console.log('\n[D] 多人 Presence 与退出清理');
    const otherJoin = await evaluate(`(() => {
      window.__otherJoinedAt = Date.now() - 3725000;
      window.__fakeRealtime.addMember('study-room:math', 'u_lin', {
        user_id: 'u_lin', name: '小林同学', task: '刷二叉树遍历 3 道题', joined_at: window.__otherJoinedAt
      });
      const cards = [...document.querySelectorAll('#bsMemberGrid .bs-member')];
      const c = cards[1];
      return {
        n: cards.length,
        names: cards.map(x => x.querySelector('.bs-member-nick').textContent.trim()),
        meFlags: cards.map(x => !!x.querySelector('.bs-me-tag')),
        other: c ? {
          avatar: c.querySelector('.bs-avatar-lg').textContent.trim(),
          name: c.querySelector('.bs-member-nick').textContent.trim(),
          task: c.querySelector('.bs-member-task').textContent.trim(),
          elapsed: c.querySelector('.bs-elapsed').textContent.trim(),
          goal: c.querySelector('.bs-member-goal').textContent.trim(),
          goalDone: c.querySelector('.bs-member-goal').classList.contains('is-done')
        } : null,
        inroomOnline: document.getElementById('bsInroomOnline').textContent.trim(),
        statOnline: document.getElementById('bsStatOnline').textContent.trim(),
        bannerText: document.getElementById('bsRtText').textContent.trim()
      };
    })()`);
    check('其他同学加入后成员列表变为 2 人（我在前，按 joined_at 排序）',
      otherJoin.n === 2 && otherJoin.names.join(',') === '顾帅涛,小林同学' &&
      otherJoin.meFlags.join(',') === 'true,false', otherJoin);
    check('同桌卡片显示首字母头像、昵称、正在做的任务',
      !!otherJoin.other && otherJoin.other.avatar === '小' && otherJoin.other.name === '小林同学' &&
      otherJoin.other.task.indexOf('刷二叉树遍历 3 道题') >= 0, otherJoin.other);
    check('同桌按 joined_at 计算已专注时长（超过 1 小时：01:02:0x）并标记达成目标',
      !!otherJoin.other && hmsSeconds(otherJoin.other.elapsed) >= 3725 &&
      otherJoin.other.elapsed.indexOf('已专注 01:02:0') === 0 &&
      otherJoin.other.goal === '已达成目标 25 分钟' && otherJoin.other.goalDone === true, otherJoin.other);
    check('在线人数改为真实 onlineUsers.length（2 人，房间内页/顶部统计/状态条一致）',
      otherJoin.inroomOnline === '2' && otherJoin.statOnline === '2' &&
      otherJoin.bannerText.indexOf('在线 2 人') >= 0, otherJoin);

    const otherElapsed1 = otherJoin.other.elapsed;
    const otherElapsed2 = await waitTextChange(evaluate,
      "(() => { const cards = [...document.querySelectorAll('#bsMemberGrid .bs-member')]; const c = cards[1]; return c ? c.querySelector('.bs-elapsed').textContent.trim() : ''; })()",
      otherElapsed1);
    check('同桌的「已专注」也每秒实时递增',
      otherElapsed2 !== otherElapsed1 && hmsSeconds(otherElapsed2) >= hmsSeconds(otherElapsed1) + 1, { otherElapsed1, otherElapsed2 });

    const xssJoin = await evaluate(`(() => {
      window.__xssRt = undefined;
      window.__fakeRealtime.addMember('study-room:math', 'u_xss', {
        user_id: 'u_xss',
        name: '<img src=x onerror="window.__xssRt=1">',
        task: '<b>加粗任务</b><script>window.__xssRt=2<\\/script>',
        joined_at: Date.now()
      });
      const cards = [...document.querySelectorAll('#bsMemberGrid .bs-member')];
      const c = cards.filter(x => x.dataset.uid === 'u_xss')[0];
      return {
        n: cards.length,
        hasCard: !!c,
        nickChildren: c ? c.querySelector('.bs-member-nick').children.length : -1,
        nickText: c ? c.querySelector('.bs-member-nick').textContent : '',
        taskChildren: c ? c.querySelector('.bs-member-task').children.length : -1,
        taskText: c ? c.querySelector('.bs-member-task').textContent : '',
        avChildren: c ? c.querySelector('.bs-avatar-lg').children.length : -1,
        xss: window.__xssRt === undefined ? 'none' : String(window.__xssRt),
        imgCount: document.querySelectorAll('#bsMemberGrid img').length,
        online: document.getElementById('bsInroomOnline').textContent.trim()
      };
    })()`);
    check('Presence 昵称/任务按纯文本渲染，不解析 HTML（无 XSS）',
      xssJoin.hasCard === true && xssJoin.n === 3 && xssJoin.nickChildren === 0 &&
      xssJoin.nickText.indexOf('<img src=x') >= 0 && xssJoin.taskChildren === 1 &&
      xssJoin.taskText.indexOf('<b>加粗任务</b>') >= 0 && xssJoin.avChildren === 0 &&
      xssJoin.xss === 'none' && xssJoin.imgCount === 0 && xssJoin.online === '3', xssJoin);

    const xssLeave = await evaluate(`(() => {
      window.__fakeRealtime.removeMember('study-room:math', 'u_xss');
      const cards = [...document.querySelectorAll('#bsMemberGrid .bs-member')];
      return {
        n: cards.length,
        online: document.getElementById('bsInroomOnline').textContent.trim(),
        statOnline: document.getElementById('bsStatOnline').textContent.trim()
      };
    })()`);
    check('成员离开后同步移除卡片并更新在线人数（3 → 2）',
      xssLeave.n === 2 && xssLeave.online === '2' && xssLeave.statOnline === '2', xssLeave);

    await evaluate(`(() => {
      const input = document.getElementById('bsRoomTaskInput');
      input.value = '  复习级数收敛半径  ';
      document.getElementById('bsRoomTaskSave').click();
      return true;
    })()`);
    await sleep(160);
    const taskRes = await evaluate(`(() => {
      const snap = window.__fakeRealtime.snapshot();
      const ch = snap[snap.length - 1];
      const meCard = [...document.querySelectorAll('#bsMemberGrid .bs-member')].filter(c => c.classList.contains('is-me'))[0];
      const entry = window.__fakeRealtime.server['study-room:math'][ch.presenceKey];
      return {
        tracks: ch.tracks,
        lastTask: ch.lastTrack ? ch.lastTrack.task : '',
        lastJoinedAt: ch.lastTrack ? ch.lastTrack.joined_at : 0,
        inputValue: document.getElementById('bsRoomTaskInput').value,
        myTaskText: meCard ? meCard.querySelector('.bs-member-task').textContent.trim() : '',
        msg: document.getElementById('bsRoomTaskMsg').textContent.trim(),
        serverTask: entry && entry[0] ? entry[0].task : ''
      };
    })()`);
    check('更新任务后重新 track，joined_at 保持不变（计时不重置）',
      taskRes.tracks === 2 && taskRes.lastTask === '复习级数收敛半径' && taskRes.lastJoinedAt === firstJoinedAt,
      { ...taskRes, firstJoinedAt });
    check('任务更新即时反映到本人卡片、状态提示与服务端 Presence',
      taskRes.inputValue === '复习级数收敛半径' && taskRes.myTaskText.indexOf('复习级数收敛半径') >= 0 &&
      taskRes.msg.indexOf('已更新') >= 0 && taskRes.serverTask === '复习级数收敛半径', taskRes);

    const exitRes = await evaluate(`(() => {
      document.getElementById('bsRoomExit').click();
      const snap = window.__fakeRealtime.snapshot();
      return {
        lobbyHidden: document.getElementById('bsRoomLobby').hidden,
        viewHidden: document.getElementById('bsRoomView').hidden,
        statOnline: document.getElementById('bsStatOnline').textContent.trim(),
        statFocus: document.getElementById('bsStatFocus').textContent.trim(),
        statDone: document.getElementById('bsStatDone').textContent.trim(),
        bannerState: document.getElementById('bsRtBanner').dataset.state,
        bannerText: document.getElementById('bsRtText').textContent.trim(),
        snap,
        myKeyGone: !((window.__fakeRealtime.server['study-room:math'] || {})[snap[snap.length - 1].presenceKey]),
        remainingKeys: Object.keys(window.__fakeRealtime.server['study-room:math'] || {})
      };
    })()`);
    const mathCh = exitRes.snap[exitRes.snap.length - 1] || {};
    check('退出专注：先 untrack 再 removeChannel，并从 Presence 中移除自己',
      mathCh.topic === 'study-room:math' && mathCh.untracks >= 1 && mathCh.removed === true &&
      exitRes.myKeyGone === true && exitRes.remainingKeys.length === 1 && exitRes.remainingKeys[0] === 'u_lin',
      { mathCh, myKeyGone: exitRes.myKeyGone, remainingKeys: exitRes.remainingKeys });
    check('退出后回到房间列表且统计复位',
      exitRes.lobbyHidden === false && exitRes.viewHidden === true &&
      exitRes.statOnline === '—' && exitRes.statFocus === '未开始' && exitRes.statDone === '—', exitRes);
    check('退出后状态条回到「实时服务就绪」且无重试按钮',
      exitRes.bannerState === 'ok' && exitRes.bannerText.indexOf('实时服务就绪') >= 0, exitRes.bannerText);

    // 冻结一次网络检查（此时只做过配置读取）
    const fetchUrls = await evaluate(`window.__fetchUrls.slice()`);
    check('云自习室全流程只发起 1 次 /api/realtime/config，无任何写库请求',
      fetchUrls.length === 1 && fetchUrls[0].indexOf('/api/realtime/config') >= 0, fetchUrls);

    // ============================================================
    // [E] 切 Tab 保持在线；离开视图（组件卸载）时清理频道
    // ============================================================
    console.log('\n[E] 组件卸载与频道清理');
    await evaluate(`document.querySelector('#bsRoomGrid .bs-room[data-room="english"] [data-bs-act="enter"]').click()`);
    await sleep(240);
    const engIn = await evaluate(`(() => {
      const snap = window.__fakeRealtime.snapshot();
      const ch = snap[snap.length - 1];
      return {
        topic: ch.topic, tracked: ch.tracked, removed: ch.removed,
        joinedAt: ch.lastTrack ? ch.lastTrack.joined_at : 0,
        task: ch.lastTrack ? ch.lastTrack.task : '',
        online: document.getElementById('bsInroomOnline').textContent.trim(),
        bannerOk: document.getElementById('bsRtBanner').dataset.state === 'ok'
      };
    })()`);
    check('进入另一个房间时新建 study-room:english 频道并 track（新 joined_at）',
      engIn.topic === 'study-room:english' && engIn.tracked === true && engIn.removed === false &&
      engIn.joinedAt > firstJoinedAt && engIn.task === '背 50 个六级核心词' &&
      engIn.online === '1' && engIn.bannerOk === true, { ...engIn, firstJoinedAt });

    const tabSwitch = await evaluate(`(() => {
      document.querySelector('[data-bs-tab="gallery"]').click();
      const snap = window.__fakeRealtime.snapshot();
      const ch = snap[snap.length - 1];
      const galleryShown = !document.querySelector('[data-bs-panel="gallery"]').hidden;
      document.querySelector('[data-bs-tab="room"]').click();
      const roomBackShown = !document.getElementById('bsRoomView').hidden;
      return { galleryShown, roomBackShown, tracked: ch.tracked, removed: ch.removed };
    })()`);
    check('专注中切到其他 Tab 再切回，频道保持在线且仍在房间内页',
      tabSwitch.galleryShown === true && tabSwitch.roomBackShown === true &&
      tabSwitch.tracked === true && tabSwitch.removed === false, tabSwitch);

    const unmount = await evaluate(`(() => {
      const before = window.__fakeRealtime.channels.length;
      document.querySelector('.nav-item[data-nav="tasks"]').click();
      const snap = window.__fakeRealtime.snapshot();
      const ch = snap[snap.length - 1];
      return {
        before,
        buddyHidden: document.getElementById('viewBuddy').hidden,
        tasksHidden: document.getElementById('viewTasks').hidden,
        topic: ch.topic, untracks: ch.untracks, removed: ch.removed, tracked: ch.tracked,
        liveEnglish: Object.keys(window.__fakeRealtime.server['study-room:english'] || {}).length
      };
    })()`);
    check('离开伴学空间（组件卸载）：untrack + removeChannel，Presence 清空',
      unmount.buddyHidden === true && unmount.tasksHidden === false &&
      unmount.topic === 'study-room:english' && unmount.untracks >= 1 && unmount.removed === true &&
      unmount.tracked === false && unmount.liveEnglish === 0, unmount);

    await sleep(200);
    const reopen = await evaluate(`(() => {
      const before = window.__fakeRealtime.channels.length;
      document.querySelector('.nav-item[data-nav="buddy"]').click();
      return {
        before,
        lobbyHidden: document.getElementById('bsRoomLobby').hidden,
        viewHidden: document.getElementById('bsRoomView').hidden,
        statFocus: document.getElementById('bsStatFocus').textContent.trim()
      };
    })()`);
    await sleep(250);
    const reopenAfter = await evaluate(`(() => ({
      after: window.__fakeRealtime.channels.length,
      lobbyHidden: document.getElementById('bsRoomLobby').hidden,
      viewHidden: document.getElementById('bsRoomView').hidden,
      statFocus: document.getElementById('bsStatFocus').textContent.trim(),
      bannerState: document.getElementById('bsRtBanner').dataset.state
    }))()`);
    check('重新进入伴学空间回到房间列表，不残留房间频道与计时',
      reopenAfter.lobbyHidden === false && reopenAfter.viewHidden === true &&
      reopenAfter.statFocus === '未开始' && reopenAfter.after === reopen.before &&
      reopenAfter.bannerState === 'ok', { reopen, reopenAfter });

    // ============================================================
    // [F] 降级兜底：未配置公共密钥 / 未登录 / 连接失败后重试
    // ============================================================
    console.log('\n[F] 降级兜底与重试');
    await leaveBuddyToTasks();
    await nav(APP + '/', 2400);
    await evaluate(`(${installConfigFallback.toString()})('no_key')`);
    await evaluate(`document.querySelector('.nav-item[data-nav="buddy"]').click()`);
    await sleep(450);
    const noKeyLobby = await evaluate(`(() => ({
      bannerState: document.getElementById('bsRtBanner').dataset.state,
      bannerText: document.getElementById('bsRtText').textContent.trim(),
      retryHidden: document.getElementById('bsRtRetry').hidden,
      statOnline: document.getElementById('bsStatOnline').textContent.trim(),
      fakeUndefined: typeof window.__fakeRealtime === 'undefined',
      cfgFetch: window.__cfgFetchCount
    }))()`);
    check('未配置 SUPABASE_ANON_KEY：状态条提示原因并声明本地单人降级，无报错',
      noKeyLobby.bannerState === 'warn' &&
      noKeyLobby.bannerText.indexOf('SUPABASE_ANON_KEY') >= 0 &&
      noKeyLobby.bannerText.indexOf('本地单人计时') >= 0 && noKeyLobby.fakeUndefined === true &&
      noKeyLobby.cfgFetch === 1, noKeyLobby);

    await evaluate(`document.querySelector('#bsRoomGrid .bs-room[data-room="math"] [data-bs-act="enter"]').click()`);
    await sleep(180);
    const noKeyRoom = await evaluate(`(() => {
      const c = document.querySelector('#bsMemberGrid .bs-member');
      return {
        lobbyHidden: document.getElementById('bsRoomLobby').hidden,
        viewHidden: document.getElementById('bsRoomView').hidden,
        bannerState: document.getElementById('bsRtBanner').dataset.state,
        bannerText: document.getElementById('bsRtText').textContent.trim(),
        retryHidden: document.getElementById('bsRtRetry').hidden,
        members: document.querySelectorAll('#bsMemberGrid .bs-member').length,
        name: c ? c.querySelector('.bs-member-nick').textContent.trim() : '',
        avatar: c ? c.querySelector('.bs-avatar-lg').textContent.trim() : '',
        task: c ? c.querySelector('.bs-member-task').textContent.trim() : '',
        elapsed: c ? c.querySelector('.bs-elapsed').textContent.trim() : '',
        online: document.getElementById('bsInroomOnline').textContent.trim(),
        statOnline: document.getElementById('bsStatOnline').textContent.trim(),
        cfgFetch: window.__cfgFetchCount
      };
    })()`);
    check('公共密钥缺失时进入房间：降级为本地单人计时并提示',
      noKeyRoom.lobbyHidden === true && noKeyRoom.viewHidden === false &&
      noKeyRoom.bannerState === 'warn' && noKeyRoom.bannerText.indexOf('已降级为本地单人计时') >= 0 &&
      noKeyRoom.retryHidden === true && noKeyRoom.members === 1 && noKeyRoom.name === '顾帅涛' &&
      noKeyRoom.avatar === '顾' && noKeyRoom.task.indexOf('订正高数第三章错题') >= 0 &&
      /^已专注 00:00:0\d$/.test(noKeyRoom.elapsed) && noKeyRoom.online === '1' &&
      noKeyRoom.statOnline === '1' && noKeyRoom.cfgFetch === 1, noKeyRoom);

    const noKeyE1 = hmsSeconds(noKeyRoom.elapsed);
    await sleep(1250);
    const noKeyE2 = await evaluate(`(() => ({
      elapsed: document.querySelector('#bsMemberGrid .bs-member .bs-elapsed').textContent.trim(),
      online: document.getElementById('bsInroomOnline').textContent.trim(),
      bannerState: document.getElementById('bsRtBanner').dataset.state
    }))()`);
    check('本地单人模式下计时照常每秒递增，在线人数恒为 1',
      hmsSeconds(noKeyE2.elapsed) >= noKeyE1 + 1 && noKeyE2.online === '1' && noKeyE2.bannerState === 'warn',
      { noKeyRoomElapsed: noKeyRoom.elapsed, noKeyE2 });

    await evaluate(`document.getElementById('bsRoomBack').click()`);
    await sleep(120);
    const noKeyExit = await evaluate(`(() => ({
      lobbyHidden: document.getElementById('bsRoomLobby').hidden,
      viewHidden: document.getElementById('bsRoomView').hidden,
      statFocus: document.getElementById('bsStatFocus').textContent.trim(),
      bannerState: document.getElementById('bsRtBanner').dataset.state
    }))()`);
    check('本地模式退出房间（返回房间列表）正常复位', noKeyExit.lobbyHidden === false && noKeyExit.viewHidden === true &&
      noKeyExit.statFocus === '未开始' && noKeyExit.bannerState === 'warn', noKeyExit);

    // ---- 未登录 ----
    await leaveBuddyToTasks();
    await nav(APP + '/', 2400);
    await evaluate(`(${installConfigFallback.toString()})('not_logged')`);
    await evaluate(`document.querySelector('.nav-item[data-nav="buddy"]').click()`);
    await sleep(450);
    await evaluate(`document.querySelector('#bsRoomGrid .bs-room[data-room="math"] [data-bs-act="enter"]').click()`);
    await sleep(180);
    const notLogged = await evaluate(`(() => {
      const c = document.querySelector('#bsMemberGrid .bs-member');
      return {
        bannerState: document.getElementById('bsRtBanner').dataset.state,
        bannerText: document.getElementById('bsRtText').textContent.trim(),
        members: document.querySelectorAll('#bsMemberGrid .bs-member').length,
        name: c ? c.querySelector('.bs-member-nick').textContent.trim() : '',
        avatar: c ? c.querySelector('.bs-avatar-lg').textContent.trim() : '',
        online: document.getElementById('bsInroomOnline').textContent.trim(),
        elapsed: c ? c.querySelector('.bs-elapsed').textContent.trim() : ''
      };
    })()`);
    check('未登录时提示「未登录」并降级为「我」的本地单人计时',
      notLogged.bannerState === 'warn' && notLogged.bannerText.indexOf('未登录') >= 0 &&
      notLogged.bannerText.indexOf('已降级为本地单人计时') >= 0 && notLogged.members === 1 &&
      notLogged.name === '我' && notLogged.avatar === '我' && notLogged.online === '1' &&
      /^已专注 00:00:0\d$/.test(notLogged.elapsed), notLogged);

    // ---- 连接失败 → 重试成功 → track 失败 → 重试成功 ----
    await leaveBuddyToTasks();
    await nav(APP + '/', 2400);
    await evaluate(`(${installFakeRealtime.toString()})()`);
    await evaluate(`document.querySelector('.nav-item[data-nav="buddy"]').click()`);
    await sleep(450);
    await evaluate(`window.__fakeRealtime.setFail('alwaysChannelError')`);
    await evaluate(`document.querySelector('#bsRoomGrid .bs-room[data-room="math"] [data-bs-act="enter"]').click()`);
    await sleep(220);
    const retrying = await evaluate(`(() => {
      const snap = window.__fakeRealtime.snapshot();
      const ch = snap[snap.length - 1];
      return {
        bannerState: document.getElementById('bsRtBanner').dataset.state,
        bannerText: document.getElementById('bsRtText').textContent.trim(),
        retryHidden: document.getElementById('bsRtRetry').hidden,
        members: document.querySelectorAll('#bsMemberGrid .bs-member').length,
        removed: ch.removed
      };
    })()`);
    check('首次订阅失败先清理旧频道并保持“连接中”，立即排下一次自动重试（不立即降级）',
      retrying.bannerState === 'loading' && retrying.bannerText.indexOf('正在连接实时同桌') >= 0 &&
      retrying.bannerText.indexOf('正在自动重试') < 0 && retrying.bannerText.indexOf('已降级') < 0 &&
      retrying.retryHidden === true && retrying.members === 1 && retrying.removed === true, retrying);

    // 等待 15 秒降级窗口：期间应已自动重试多次仍失败
    await sleep(15400);
    const connFail = await evaluate(`(() => {
      const snap = window.__fakeRealtime.snapshot();
      const ch = snap[snap.length - 1];
      return {
        bannerState: document.getElementById('bsRtBanner').dataset.state,
        bannerText: document.getElementById('bsRtText').textContent.trim(),
        retryHidden: document.getElementById('bsRtRetry').hidden,
        members: document.querySelectorAll('#bsMemberGrid .bs-member').length,
        online: document.getElementById('bsInroomOnline').textContent.trim(),
        elapsed: document.querySelector('#bsMemberGrid .bs-member .bs-elapsed').textContent.trim(),
        topic: ch.topic, channels: snap.length,
        allMath: snap.every(c => c.topic === 'study-room:math'),
        liveInRoom: Object.keys(window.__fakeRealtime.server['study-room:math'] || {}).length
      };
    })()`);
    check('超过 15 秒降级窗口仍未连上：提示实时连接失败并降级为本地单人计时，同时后台继续重试',
      connFail.bannerState === 'warn' && connFail.bannerText.indexOf('实时连接失败') >= 0 &&
      connFail.bannerText.indexOf('已降级为本地单人计时') >= 0 &&
      connFail.bannerText.indexOf('正在自动重试') >= 0 && connFail.retryHidden === false &&
      connFail.members === 1 && connFail.online === '1' && connFail.topic === 'study-room:math' &&
      connFail.allMath === true && connFail.channels >= 3 && connFail.liveInRoom === 0, connFail);

    const failElapsed1 = hmsSeconds(connFail.elapsed);

    // 模拟网络恢复：不点按钮，等待后台自动重试连上
    await evaluate(`window.__fakeRealtime.setFail('')`);
    let auto = null;
    const waitStart = Date.now();
    while (Date.now() - waitStart < 12000) {
      await sleep(300);
      auto = await evaluate(`(() => {
        const snap = window.__fakeRealtime.snapshot();
        const ch = snap[snap.length - 1];
        const c = document.querySelector('#bsMemberGrid .bs-member');
        return {
          channels: snap.length,
          topic: ch.topic, status: ch.status, tracked: ch.tracked, removed: ch.removed,
          bannerState: document.getElementById('bsRtBanner').dataset.state,
          bannerText: document.getElementById('bsRtText').textContent.trim(),
          retryHidden: document.getElementById('bsRtRetry').hidden,
          members: document.querySelectorAll('#bsMemberGrid .bs-member').length,
          online: document.getElementById('bsInroomOnline').textContent.trim(),
          elapsed: c ? c.querySelector('.bs-elapsed').textContent.trim() : ''
        };
      })()`);
      if (auto && auto.bannerState === 'ok' && auto.status === 'SUBSCRIBED' && auto.tracked) break;
    }
    check('降级为本地计时后网络恢复：后台自动重试无需点击即可回到实时在线，计时不清零',
      !!auto && auto.bannerState === 'ok' && auto.bannerText.indexOf('实时同桌已连接') >= 0 &&
      auto.bannerText.indexOf('在线 1 人') >= 0 && auto.topic === 'study-room:math' &&
      auto.status === 'SUBSCRIBED' && auto.tracked === true && auto.removed === false &&
      auto.channels >= connFail.channels && auto.retryHidden === true && auto.members === 1 &&
      auto.online === '1' && hmsSeconds(auto.elapsed) >= failElapsed1,
      Object.assign({ failElapsed1, waitedMs: Date.now() - waitStart }, auto));

    check('降级与自动重连期间本地计时持续走秒且时钟未重置',
      hmsSeconds(auto ? auto.elapsed : '') >= hmsSeconds(connFail.elapsed),
      { before: connFail.elapsed, after: auto && auto.elapsed });

    // 退出本次频道（untrack + removeChannel），再测 track 失败
    const exitAfterRetry = await evaluate(`(() => {
      document.getElementById('bsRoomExit').click();
      const snap = window.__fakeRealtime.snapshot();
      const ch = snap[snap.length - 1];
      return { untracks: ch.untracks, removed: ch.removed, live: Object.keys(window.__fakeRealtime.server['study-room:math'] || {}).length };
    })()`);
    check('重试成功后退出仍执行 untrack + removeChannel',
      exitAfterRetry.untracks >= 1 && exitAfterRetry.removed === true && exitAfterRetry.live === 0, exitAfterRetry);

    await evaluate(`window.__fakeRealtime.setFail('trackError')`);
    await evaluate(`document.querySelector('#bsRoomGrid .bs-room[data-room="math"] [data-bs-act="enter"]').click()`);
    await sleep(240);
    const trackFail = await evaluate(`(() => {
      const snap = window.__fakeRealtime.snapshot();
      const ch = snap[snap.length - 1];
      return {
        bannerState: document.getElementById('bsRtBanner').dataset.state,
        bannerText: document.getElementById('bsRtText').textContent.trim(),
        retryHidden: document.getElementById('bsRtRetry').hidden,
        members: document.querySelectorAll('#bsMemberGrid .bs-member').length,
        online: document.getElementById('bsInroomOnline').textContent.trim(),
        untracks: ch.untracks, removed: ch.removed, tracked: ch.tracked
      };
    })()`);
    check('track 返回失败（trackError）时同样降级并清理频道',
      trackFail.bannerState === 'warn' && trackFail.bannerText.indexOf('已降级为本地单人计时') >= 0 &&
      trackFail.retryHidden === false && trackFail.members === 1 && trackFail.online === '1' &&
      trackFail.untracks >= 1 && trackFail.removed === true && trackFail.tracked === false, trackFail);

    await evaluate(`document.getElementById('bsRtRetry').click()`);
    await sleep(300);
    const trackRetry = await evaluate(`(() => {
      const snap = window.__fakeRealtime.snapshot();
      const ch = snap[snap.length - 1];
      return {
        status: ch.status, tracked: ch.tracked, removed: ch.removed,
        bannerState: document.getElementById('bsRtBanner').dataset.state,
        online: document.getElementById('bsInroomOnline').textContent.trim()
      };
    })()`);
    check('track 失败后点击重试可恢复实时在线',
      trackRetry.status === 'SUBSCRIBED' && trackRetry.tracked === true && trackRetry.removed === false &&
      trackRetry.bannerState === 'ok' && trackRetry.online === '1', trackRetry);

    // 退出房间并留在伴学空间，准备晒图/树洞/响应式检查
    await evaluate(`document.getElementById('bsRoomBack').click()`);
    await sleep(150);

    // ============================================================
    // [G] 学习晒图 & 树洞对讲机（本地演示，逻辑保持不变）
    // ============================================================
    console.log('\n[G] 学习晒图：本地点赞 +1 与本地评论');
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

    console.log('\n[H] 树洞对讲机：标签筛选与本地投递');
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

    // ============================================================
    // [I] 样式约束与多宽度响应式（含房间内页）
    // ============================================================
    console.log('\n[I] 按钮不换行、数字等宽与多宽度无横向溢出');
    await evaluate(`document.querySelector('[data-bs-tab="room"]').click()`);
    await sleep(150);
    await evaluate(`document.querySelector('#bsRoomGrid .bs-room[data-room="math"] [data-bs-act="enter"]').click()`);
    await sleep(240);
    // 加一位长昵称/长任务同桌压测布局
    await evaluate(`window.__fakeRealtime.addMember('study-room:math', 'u_long', {
      user_id: 'u_long', name: '一个名字特别特别长的同桌同学', task: '正在完成一个特别长的课程设计任务说明文字用来测试换行与省略', joined_at: Date.now() - 65000
    })`);

    const style = await evaluate(`(() => {
      const cs = (el) => el ? getComputedStyle(el) : null;
      const tab = document.querySelector('.bs-tab');
      const roomBtn = document.querySelector('.bs-room [data-bs-act="enter"]');
      const badge = document.querySelector('.bs-data-badge');
      const exitBtn = document.getElementById('bsRoomExit');
      const backBtn = document.getElementById('bsRoomBack');
      const saveBtn = document.getElementById('bsRoomTaskSave');
      const timer = document.querySelector('.bs-timer');
      const elapsed = document.querySelector('#bsMemberGrid .bs-elapsed');
      const stats = [...document.querySelectorAll('.bs-stat-value')];
      const banner = document.getElementById('bsRtBanner');
      const tabTops = [...document.querySelectorAll('.bs-tab')].map(t => Math.round(t.getBoundingClientRect().top));
      const tabHeights = [...document.querySelectorAll('.bs-tab')].map(t => Math.round(t.getBoundingClientRect().height));
      return {
        tabWs: cs(tab).whiteSpace, tabShrink: cs(tab).flexShrink,
        roomBtnWs: cs(roomBtn).whiteSpace, roomBtnShrink: cs(roomBtn).flexShrink,
        badgeWs: cs(badge).whiteSpace, badgeShrink: cs(badge).flexShrink,
        exitWs: cs(exitBtn).whiteSpace, exitShrink: cs(exitBtn).flexShrink,
        backWs: cs(backBtn).whiteSpace, backShrink: cs(backBtn).flexShrink,
        saveWs: cs(saveBtn).whiteSpace, saveShrink: cs(saveBtn).flexShrink,
        timerNum: cs(timer).fontVariantNumeric,
        elapsedNum: cs(elapsed).fontVariantNumeric,
        statsNum: stats.map(el => cs(el).fontVariantNumeric),
        bannerInside: banner.getBoundingClientRect().right <= document.documentElement.clientWidth + 1,
        tabTops, tabHeights,
        members: document.querySelectorAll('#bsMemberGrid .bs-member').length,
        online: document.getElementById('bsInroomOnline').textContent.trim()
      };
    })()`);
    check('顶部 Tab / 大厅按钮 / 角标 / 房间内页按钮均为 white-space: nowrap + flex-shrink: 0',
      [style.tabWs, style.roomBtnWs, style.badgeWs, style.exitWs, style.backWs, style.saveWs].every(v => v === 'nowrap') &&
      [style.tabShrink, style.roomBtnShrink, style.badgeShrink, style.exitShrink, style.backShrink, style.saveShrink].every(v => String(v) === '0'), style);
    check('顶部三个 Tab 保持同一行', new Set(style.tabTops).size === 1 && Math.max(...style.tabHeights) <= 40, style);
    check('目标时长 / 已专注 / 统计数字均使用 tabular-nums',
      String(style.timerNum).indexOf('tabular-nums') >= 0 && String(style.elapsedNum).indexOf('tabular-nums') >= 0 &&
      style.statsNum.every(v => String(v).indexOf('tabular-nums') >= 0), style);
    check('房间内页已渲染 2 位成员（含长昵称压测）且在线人数为 2',
      style.members === 2 && style.online === '2', { members: style.members, online: style.online });
    await shot('06-inroom-1366.png');

    for (const w of WIDTHS) {
      await viewport(w);

      // 若当前在大厅则先进入房间
      const needEnter = await evaluate(`document.getElementById('bsRoomView').hidden`);
      if (needEnter) {
        await evaluate(`document.querySelector('#bsRoomGrid .bs-room[data-room="math"] [data-bs-act="enter"]').click()`);
        await sleep(260);
      }
      const inroomM = await evaluate(`(() => {
        const doc = document.documentElement;
        const vw = doc.clientWidth;
        const inside = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.left >= -1 && r.right <= vw + 1; };
        const members = [...document.querySelectorAll('#bsMemberGrid .bs-member')];
        const cardsOk = members.every(c => {
          const cr = c.getBoundingClientRect();
          const er = c.querySelector('.bs-elapsed').getBoundingClientRect();
          const gr = c.querySelector('.bs-member-goal').getBoundingClientRect();
          return cr.width > 0 && cr.left >= -1 && cr.right <= vw + 1 && er.right <= cr.right + 1 && er.left >= cr.left - 1 && gr.right <= cr.right + 1;
        });
        const headerOk = inside(document.getElementById('bsRoomBack')) && inside(document.getElementById('bsRoomExit')) && inside(document.getElementById('bsInroomOnline'));
        const editOk = inside(document.getElementById('bsRoomTaskInput')) && inside(document.getElementById('bsRoomTaskSave'));
        const banner = document.getElementById('bsRtBanner');
        const bannerOk = inside(banner);
        const noWrap = ['bsRoomBack', 'bsRoomExit', 'bsRoomTaskSave', 'bsRtRetry'].every(id => {
          const st = getComputedStyle(document.getElementById(id));
          return st.whiteSpace === 'nowrap' && st.flexShrink === '0';
        });
        const elapsedNum = getComputedStyle(document.querySelector('#bsMemberGrid .bs-elapsed')).fontVariantNumeric;
        return {
          vw, overflow: doc.scrollWidth - vw, cardsOk, headerOk, editOk, bannerOk, noWrap,
          elapsedNum: String(elapsedNum), members: members.length,
          viewHidden: document.getElementById('bsRoomView').hidden
        };
      })()`);
      const rlabel = '宽 ' + w + 'px · 房间内页';
      check(`${rlabel}: 页面无横向溢出`, inroomM.overflow <= 0 && inroomM.viewHidden === false, inroomM);
      check(`${rlabel}: 顶部按钮/任务输入/成员卡片与已专注时长均在视口内`, inroomM.cardsOk && inroomM.headerOk && inroomM.editOk && inroomM.bannerOk &&
        inroomM.noWrap && inroomM.elapsedNum.indexOf('tabular-nums') >= 0 && inroomM.members === 2, inroomM);
      if ([1366, 390].includes(w)) await shot(`07-inroom-${w}.png`);

      // 返回大厅测大厅布局
      await evaluate(`document.getElementById('bsRoomBack').click()`);
      await sleep(150);
      const lobbyM = await evaluate(`(() => {
        const doc = document.documentElement;
        const vw = doc.clientWidth;
        const cards = [...document.querySelectorAll('#bsRoomGrid .bs-room')];
        const ok = cards.every(c => {
          const cr = c.getBoundingClientRect();
          const br = c.querySelector('.bs-btn').getBoundingClientRect();
          return cr.width > 0 && cr.left >= -1 && cr.right <= vw + 1 && br.right <= cr.right + 1 && br.left >= cr.left - 1;
        });
        const tabRects = [...document.querySelectorAll('.bs-tab')].map(t => t.getBoundingClientRect());
        const badge = document.querySelector('.bs-data-badge').getBoundingClientRect();
        return {
          vw, overflow: doc.scrollWidth - vw,
          tabsSingleRow: new Set(tabRects.map(r => Math.round(r.top))).size === 1,
          badgeInside: badge.right <= vw + 1 && badge.left >= -1,
          cardsOk: ok,
          tabWhite: [...document.querySelectorAll('.bs-tab')].every(t => getComputedStyle(t).whiteSpace === 'nowrap'),
          tabShrink: [...document.querySelectorAll('.bs-tab')].every(t => getComputedStyle(t).flexShrink === '0'),
          lobbyHidden: document.getElementById('bsRoomLobby').hidden,
          viewHidden: document.getElementById('bsRoomView').hidden
        };
      })()`);
      const llabel = '宽 ' + w + 'px · 房间大厅';
      check(`${llabel}: 页面无横向溢出`, lobbyM.overflow <= 0 && lobbyM.lobbyHidden === false && lobbyM.viewHidden === true, lobbyM);
      check(`${llabel}: Tab 单行不换行、角标与房间卡片在视口内`,
        lobbyM.tabsSingleRow === true && lobbyM.tabWhite === true && lobbyM.tabShrink === true && lobbyM.badgeInside === true && lobbyM.cardsOk === true, lobbyM);
      if ([1366, 390].includes(w)) await shot(`06-lobby-${w}.png`);

      // 晒图与树洞
      for (const tabKey of ['gallery', 'radio']) {
        await evaluate(`document.querySelector('[data-bs-tab="${tabKey}"]').click()`);
        await sleep(240);
        const m = await evaluate(`(() => {
          const doc = document.documentElement;
          const vw = doc.clientWidth;
          const activeTab = document.querySelector('.bs-tab.is-active').dataset.bsTab;
          const out = {
            vw, activeTab,
            overflow: doc.scrollWidth - vw,
            cardsOk: true
          };
          if (activeTab === 'gallery') {
            out.cardsOk = [...document.querySelectorAll('#bsPostGrid .bs-post')].every(c => {
              const cr = c.getBoundingClientRect();
              const fb = c.querySelector('.bs-comment-form').getBoundingClientRect();
              const btn = c.querySelector('.bs-comment-form .bs-btn').getBoundingClientRect();
              return cr.width > 0 && cr.left >= -1 && cr.right <= vw + 1 && fb.right <= cr.right + 1 && btn.right <= cr.right + 1;
            });
          } else {
            const comp = document.querySelector('.bs-composer').getBoundingClientRect();
            const chipEls = [...document.querySelectorAll('.bs-chip')];
            out.cardsOk = comp.width > 0 && comp.right <= vw + 1 && comp.left >= -1 &&
              chipEls.every(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.right <= vw + 1 && getComputedStyle(el).whiteSpace === 'nowrap'; });
          }
          return out;
        })()`);
        const tlabel = `宽 ${w}px · ${tabKey}`;
        check(`${tlabel}: 页面无横向溢出、卡片在视口内`, m.overflow <= 0 && m.cardsOk === true, m);
        if ([1366, 390].includes(w)) await shot(`08-${tabKey}-${w}.png`);
      }
      // 回到云自习室大厅，供下一个宽度继续
      await evaluate(`document.querySelector('[data-bs-tab="room"]').click()`);
      await sleep(120);
    }
    await viewport(1366);
    await sleep(250);

    // ============================================================
    // [J] 刷新还原与既有视图回归
    // ============================================================
    console.log('\n[J] 刷新还原与既有视图回归');
    await evaluate(`document.querySelector('[data-bs-tab="radio"]').click()`);
    await nav(APP + '/', 2600);
    const afterReload = await evaluate(`(() => {
      const v = document.getElementById('viewBuddy');
      return {
        buddyVisible: v && !v.hidden,
        pageTitle: document.getElementById('pageTitle').textContent.trim(),
        navActive: [...document.querySelectorAll('.nav-item.active')].map(b => b.dataset.nav),
        statDone: (document.getElementById('bsStatDone') || {}).textContent || '',
        statOnline: (document.getElementById('bsStatOnline') || {}).textContent || '',
        statFocus: (document.getElementById('bsStatFocus') || {}).textContent || '',
        lobbyHidden: document.getElementById('bsRoomLobby').hidden,
        viewHidden: document.getElementById('bsRoomView').hidden,
        bannerState: document.getElementById('bsRtBanner').dataset.state,
        bannerText: document.getElementById('bsRtText').textContent.trim(),
        rooms: document.querySelectorAll('#bsRoomGrid .bs-room').length,
        likeText: document.querySelector('.bs-like-btn .bs-num') ? document.querySelector('.bs-like-btn .bs-num').textContent.trim() : '',
        vents: document.querySelectorAll('#bsVentList .bs-vent').length,
        firstVent: document.querySelector('.bs-vent-text') ? document.querySelector('.bs-vent-text').textContent.trim() : ''
      };
    })()`);
    check('刷新后仍停留在伴学空间', afterReload.buddyVisible === true && afterReload.pageTitle === '伴学空间（Demo）' && afterReload.navActive.indexOf('buddy') >= 0, afterReload);
    check('刷新后演示数据恢复初始态（4 房间 / 点赞 18 / 6 条树洞 / 回到大厅且统计复位）',
      afterReload.rooms === 4 && afterReload.likeText === '18' && afterReload.vents === 6 &&
      afterReload.statDone === '—' && afterReload.statOnline === '—' && afterReload.statFocus === '未开始' &&
      afterReload.lobbyHidden === false && afterReload.viewHidden === true &&
      afterReload.firstVent.indexOf('熬夜') >= 0, afterReload);
    check('刷新后重新读取实时配置并回到「实时服务就绪」',
      afterReload.bannerState === 'ok' && afterReload.bannerText.indexOf('实时服务就绪') >= 0, afterReload.bannerText);

    // ---- 专注中刷新：自动回到原房间并延续计时 ----
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${installFakeRealtime.toString()})();
      (function () {
        var fake = window.supabase;
        try {
          Object.defineProperty(window, 'supabase', {
            configurable: true,
            get: function () { return fake; },
            set: function () {}
          });
        } catch (e) {}
      })();` });
    await nav(APP + '/', 2200);
    await evaluate(`document.querySelector('.nav-item[data-nav="buddy"]').click()`);
    await sleep(350);
    await evaluate(`document.querySelector('#bsRoomGrid .bs-room[data-room="math"] [data-bs-act="enter"]').click()`);
    await sleep(1300);
    const beforeRefresh = await evaluate(`(() => {
      const snap = window.__fakeRealtime.snapshot();
      const ch = snap[snap.length - 1];
      return {
        roomVisible: !document.getElementById('bsRoomView').hidden,
        elapsed: document.querySelector('#bsMemberGrid .bs-member .bs-elapsed').textContent.trim(),
        joinedAt: ch.lastTrack ? ch.lastTrack.joined_at : 0,
        bannerOk: document.getElementById('bsRtBanner').dataset.state === 'ok'
      };
    })()`);
    await sleep(1200);
    await nav(APP + '/', 2400);
    const afterRefresh = await evaluate(`(() => {
      const snap = window.__fakeRealtime.snapshot();
      const ch = snap[snap.length - 1];
      return {
        roomVisible: !document.getElementById('bsRoomView').hidden,
        lobbyHidden: document.getElementById('bsRoomLobby').hidden,
        elapsed: document.querySelector('#bsMemberGrid .bs-member .bs-elapsed') ? document.querySelector('#bsMemberGrid .bs-member .bs-elapsed').textContent.trim() : '',
        joinedAt: ch && ch.lastTrack ? ch.lastTrack.joined_at : 0,
        topic: ch ? ch.topic : '',
        tracked: ch ? ch.tracked : false,
        online: (document.getElementById('bsInroomOnline') || {}).textContent || '',
        bannerOk: document.getElementById('bsRtBanner').dataset.state === 'ok'
      };
    })()`);
    check('专注中刷新页面：自动回到原房间、重新 track 且已专注计时延续不清零',
      beforeRefresh.roomVisible === true && beforeRefresh.bannerOk === true &&
      afterRefresh.roomVisible === true && afterRefresh.lobbyHidden === true &&
      afterRefresh.topic === 'study-room:math' && afterRefresh.tracked === true &&
      afterRefresh.bannerOk === true && afterRefresh.online === '1' &&
      afterRefresh.joinedAt === beforeRefresh.joinedAt &&
      hmsSeconds(afterRefresh.elapsed) >= hmsSeconds(beforeRefresh.elapsed) + 1,
      { beforeRefresh, afterRefresh });
    await evaluate(`document.getElementById('bsRoomExit').click()`);
    await sleep(200);
    const afterExit = await evaluate(`({
      lobbyHidden: document.getElementById('bsRoomLobby').hidden,
      saved: sessionStorage.getItem('bs_focus_room_v1')
    })`);
    check('点击「退出专注」后清空续播记录并回到大厅', afterExit.lobbyHidden === false && afterExit.saved === null, afterExit);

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
      const buddyBack = !document.getElementById('viewBuddy').hidden && document.getElementById('viewFitness').hidden;
      return { tasksOn, pomoOn, fitnessOn, buddyBack };
    })()`);
    check('任务管理 / 番茄钟 / 健身中心仍可正常切换，再回伴学空间也正常',
      regress.tasksOn === true && regress.pomoOn === true && regress.fitnessOn === true && regress.buddyBack === true, regress);

    check('全程无未捕获 JS 错误', pageErrors.length === 0, pageErrors.slice(0, 5));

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
