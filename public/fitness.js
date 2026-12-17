/* ============================================================
   健身中心（Keep 模式）· 独立模块
   ------------------------------------------------------------
   设计：
   - 身体数据走站点原有接口 /api/body-measurements（数据不迁移、不丢）
   - 训练记录（计划/组数/重量/循环进度）走 /api/user-settings 的 prefs.fitness
     存到 Supabase，换设备/清缓存后登录同一站点即自动同步；localStorage 作为
     离线缓存与降级（接口不可用或尚未登录时退回本地，功能不中断）。
   - 计划为「练三休一 · 背 → 胸 → 臀腿 → 休」循环
   - 对外只暴露 window.FitnessCenter.open()
   ============================================================ */
(function () {
  'use strict';

  var KEY = 'tm_fitness_v1';
  var API_BODY = '/api/body-measurements';
  var API_SETTINGS = '/api/user-settings';

  /* ================= 计划数据 ================= */
  var CYCLE = ['back', 'chest', 'legs', 'rest'];

  var DEF_DAYS = {
    back: {
      id: 'back', title: '背', full: '背 + 后束 + 二头', focus: '垂直下拉、水平划船为主',
      ex: [
        { id: 'b1', name: '高位下拉', tag: '垂直下拉', sets: 4, reps: '8-12', rest: 180, w0: 45 },
        { id: 'b2', name: '辅助引体向上', tag: '垂直下拉', sets: 2, reps: '8-10', rest: 180, w0: 0 },
        { id: 'b3', name: '坐姿绳索划船', tag: '水平划船', sets: 4, reps: '8-12', rest: 150, w0: 40 },
        { id: 'b4', name: '单臂哑铃划船', tag: '水平划船', sets: 2, reps: '10-12', rest: 120, w0: 26 },
        { id: 'b5', name: '绳索面拉', tag: '后束', sets: 4, reps: '12-15', rest: 150, w0: 20 },
        { id: 'b6', name: '杠铃弯举', tag: '二头', sets: 2, reps: '8-12', rest: 150, w0: 25 },
        { id: 'b7', name: '锤式弯举', tag: '二头', sets: 2, reps: '10-12', rest: 120, w0: 12 }
      ]
    },
    chest: {
      id: 'chest', title: '胸', full: '胸 + 前中束 + 三头', focus: '多关节推类动作、推肩',
      ex: [
        { id: 'c1', name: '杠铃平板卧推', tag: '胸部推类', sets: 4, reps: '6-10', rest: 180, w0: 60 },
        { id: 'c2', name: '上斜哑铃卧推', tag: '胸部推类', sets: 3, reps: '8-12', rest: 150, w0: 22 },
        { id: 'c3', name: '坐姿哑铃肩推', tag: '推肩', sets: 4, reps: '8-12', rest: 150, w0: 18 },
        { id: 'c4', name: '哑铃侧平举', tag: '肩部中束', sets: 4, reps: '12-15', rest: 120, w0: 10 },
        { id: 'c5', name: '绳索下压', tag: '三头', sets: 3, reps: '12-15', rest: 120, w0: 25 },
        { id: 'c6', name: '过顶臂屈伸', tag: '三头', sets: 2, reps: '10-12', rest: 120, w0: 20 }
      ]
    },
    legs: {
      id: 'legs', title: '臀腿', full: '臀腿 + 腹', focus: '臀腿主项、腹部训练',
      ex: [
        { id: 'g1', name: '杠铃深蹲', tag: '臀腿', sets: 4, reps: '6-10', rest: 180, w0: 80 },
        { id: 'g2', name: '罗马尼亚硬拉', tag: '臀腿', sets: 3, reps: '8-12', rest: 150, w0: 70 },
        { id: 'g3', name: '杠铃臀推', tag: '臀腿', sets: 3, reps: '8-12', rest: 150, w0: 80 },
        { id: 'g4', name: '坐姿腿屈伸', tag: '臀腿', sets: 3, reps: '12-15', rest: 120, w0: 45 },
        { id: 'g5', name: '俯卧腿弯举', tag: '臀腿', sets: 3, reps: '12-15', rest: 120, w0: 35 },
        { id: 'g6', name: '悬垂举腿', tag: '腹', sets: 4, reps: '12-15', rest: 120, w0: 0 },
        { id: 'g7', name: '绳索卷腹', tag: '腹', sets: 4, reps: '15', rest: 120, w0: 25 }
      ]
    },
    rest: { id: 'rest', title: '休', full: '休息或恢复', focus: '根据身体状态决定', ex: [] }
  };

  /* 训练容量参考（用户计划表） */
  var CAP_REF = [
    ['背部垂直下拉', '4-6 组', '3-4 分钟'],
    ['背部水平划船', '4-6 组', '3-4 分钟'],
    ['后束', '3-4 组', '2-3 分钟'],
    ['二头肌', '3-4 组', '2-3 分钟'],
    ['胸部推类动作', '6-8 组', '3-4 分钟'],
    ['推肩', '3-5 组', '3-4 分钟'],
    ['肩部中束', '4-5 组', '2-3 分钟'],
    ['三头肌', '4-5 组', '2-3 分钟'],
    ['臀腿训练', '按动作类别安排', '2-5 分钟'],
    ['腹部', '6-10 组', '2-3 分钟']
  ];
  var CAT = {
    '垂直下拉': { name: '背部垂直下拉', min: 4, max: 6 },
    '水平划船': { name: '背部水平划船', min: 4, max: 6 },
    '后束': { name: '后束', min: 3, max: 4 },
    '二头': { name: '二头肌', min: 3, max: 4 },
    '胸部推类': { name: '胸部推类动作', min: 6, max: 8 },
    '推肩': { name: '推肩', min: 3, max: 5 },
    '肩部中束': { name: '肩部中束', min: 4, max: 5 },
    '三头': { name: '三头肌', min: 4, max: 5 },
    '臀腿': { name: '臀腿训练', min: null, max: null },
    '腹': { name: '腹部', min: 6, max: 10 }
  };
  var PLAN_TIP = '前几组保留 1-2 次余力；恢复不足或关节疼痛时，减少训练量或休息。';

  /* ================= 小工具 ================= */
  var D = document;
  function $(s, r) { return (r || D).querySelector(s); }
  function $$(s, r) { return Array.prototype.slice.call((r || D).querySelectorAll(s)); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function pad(n) { return String(n).padStart(2, '0'); }
  function iso(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function todayISO() { return iso(new Date()); }
  function todayIdx() { return (new Date().getDay() + 6) % 7; }
  function num(v, d) { var n = parseFloat(v); return isNaN(n) ? d : n; }
  function r1(n) { return Math.round(n * 10) / 10; }
  function mmss(s) { return pad(Math.floor(s / 60)) + ':' + pad(s % 60); }
  var WD = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

  /* ================= 状态 ================= */
  var S = null, TAB = 'train', CHART = 'weight';
  var body = { records: [], loading: false, loaded: false, error: null };
  var SES = null, REST = null, clockT = null, restT = null;
  /* 跨设备同步状态：online=服务端可用 / local=仅本地 / syncing / error */
  var SYNC = { mode: 'local', saving: false, lastAt: 0, saveT: null };

  function seed() {
    return {
      plan: { days: JSON.parse(JSON.stringify(DEF_DAYS)) },
      cycle: { idx: 0, doneDate: null },
      hist: [],
      perf: {}
    };
  }
  function load() {
    try {
      var raw = localStorage.getItem(KEY);
      if (!raw) return seed();
      var o = JSON.parse(raw);
      if (!o.plan || !o.plan.days) return seed();
      if (!CYCLE.every(function (k) { return o.plan.days[k]; })) return seed();
      o.hist = o.hist || [];
      o.perf = o.perf || {};
      if (!o.cycle) o.cycle = { idx: 0, doneDate: null };
      return o;
    } catch (e) { return seed(); }
  }
  /* ---------- 跨设备同步：把整份健身状态存进 user_settings.prefs.fitness ----------
     设计要点（不改数据库、不加新表）：
       · 站点已有 /api/user-settings 的 GET/PUT，prefs 是 jsonb 且 PUT 为合并写入，
         受统一密码保护。把整个 S 放到 prefs.fitness，即可零配置跨设备同步。
       · 每条存档带 rev（毫秒时间戳）+ device（本次设备 id），拉取时用 rev 比较，
          newer 覆盖 older；本地有未上传改动时不许远端覆盖。
       · 接口不可用/未登录时自动降级为纯 localStorage，功能不中断。
  --------------------------------------------------------------------------- */
  function deviceId() {
    try {
      var id = localStorage.getItem('tm_fitness_device');
      if (!id) { id = Math.random().toString(36).slice(2, 10); localStorage.setItem('tm_fitness_device', id); }
      return id;
    } catch (e) { return 'anon'; }
  }
  function stamp() {
    S.rev = Math.max(Date.now(), (S.rev || 0) + 1);
    S.device = deviceId();
  }
  function saveLocal() {
    try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) {}
  }

  // 保存：先写本地（即时生效），再防抖写服务端
  function save() {
    stamp();
    saveLocal();
    clearTimeout(SYNC.saveT);
    SYNC.saveT = setTimeout(pushRemote, 350);
  }
  function saveNow() { stamp(); saveLocal(); pushRemote(); }

  function pushRemote() {
    if (SYNC.saving) { SYNC.dirty = true; return Promise.resolve(); }
    SYNC.saving = true;
    var snap = JSON.parse(JSON.stringify(S));
    return fetch(API_SETTINGS, {
      method: 'PUT', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefs: { fitness: snap } })
    })
      .then(function (r) { return r.json().catch(function () { return {}; }); })
      .then(function (j) {
        if (j && j.success === false) throw new Error((j && j.message) || '保存失败');
        SYNC.mode = 'online'; SYNC.tried = true; SYNC.lastAt = Date.now();
      })
      .catch(function () { SYNC.mode = 'local'; SYNC.tried = true; })
      .then(function () {
        SYNC.saving = false;
        if (SYNC.dirty) { SYNC.dirty = false; pushRemote(); }
      });
  }

  // 拉取：与新存档比较 rev。localDirty 时本地优先，先上传再以本地为准。
  function pullRemote() {
    return fetch(API_SETTINGS, { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) { return r.json().catch(function () { return {}; }); })
      .then(function (j) {
        if (!j || j.success === false) throw new Error((j && j.message) || '读取失败');
        SYNC.mode = 'online'; SYNC.tried = true;
        var remote = j.data && j.data.prefs && j.data.prefs.fitness;
        if (!remote || !remote.plan || !remote.plan.days) {
          // 服务端还没有健身存档：把本地这份首次上传（若本地有实际数据）
          if (hasData(S)) return pushRemote();
          return;
        }
        var rrev = remote.rev || 0, lrev = S.rev || 0;
        if (lrev > rrev) return pushRemote();       // 本地更新，推送覆盖
        if (rrev > lrev) { applyRemote(remote); }   // 远端更新，覆盖本地
      })
      .catch(function () { SYNC.mode = 'local'; SYNC.tried = true; });
  }
  function markPlanEdited() { if (S && S.plan) S.plan.userEdited = true; }
  function hasData(o) {
    return !!(o && ((o.hist && o.hist.length) || (o.cycle && o.cycle.doneDate) ||
      (o.perf && Object.keys(o.perf).length) || (o.plan && o.plan.userEdited)));
  }
  function applyRemote(remote) {
    S = remote;
    S.rev = remote.rev || Date.now();
    saveLocal();
    if (isActive()) render();
  }

  /* ================= 计算 ================= */
  function dayMeta(id) {
    return S.plan.days[id] || { id: 'rest', title: '休', full: '休息或恢复', focus: '', ex: [] };
  }
  function todayDayId() { return CYCLE[S.cycle.idx] || 'back'; }
  function doneToday() { return S.cycle.doneDate === todayISO(); }
  function lastDoneDayId() { return CYCLE[(S.cycle.idx + 3) % 4]; }

  function planSummary(dayId) {
    var d = dayMeta(dayId);
    if (!d.ex.length) return null;
    var sets = 0, sec = 0;
    d.ex.forEach(function (e) { sets += e.sets; sec += e.sets * 40 + Math.max(0, e.sets - 1) * e.rest; });
    var min = Math.round(sec / 60 / 5) * 5;
    return { sets: sets, min: min, kcal: Math.round(min * 7.2) };
  }

  /* 身体数据（接口） */
  function bodyRows() {
    return body.records
      .map(function (r) {
        return {
          at: String(r.measured_at || ''),
          date: String(r.measured_at || '').slice(0, 10),
          weight: r.weight_kg, fat: r.body_fat_percent, muscle: r.muscle_mass_kg,
          bmi: r.bmi, rec: r
        };
      })
      .filter(function (x) { return x.date; })
      .sort(function (a, b) { return a.at < b.at ? -1 : (a.at > b.at ? 1 : 0); });
  }
  function latestBody() { var rows = bodyRows(); return rows.length ? rows[rows.length - 1] : null; }
  function prevBody() { var rows = bodyRows(); return rows.length > 1 ? rows[rows.length - 2] : null; }
  function bmiTag(v) {
    if (v < 18.5) return '偏轻';
    if (v < 24) return '正常';
    if (v < 28) return '偏重';
    return '肥胖';
  }
  function weekCount() {
    var start = new Date(); start.setDate(start.getDate() - todayIdx());
    var n = 0;
    for (var i = 0; i < 7; i++) {
      var d = new Date(start); d.setDate(start.getDate() + i);
      if (S.hist.some(function (h) { return h.date === iso(d); })) n++;
    }
    return n;
  }
  function weekVolume() {
    var start = new Date(); start.setDate(start.getDate() - todayIdx());
    var v = 0;
    for (var i = 0; i < 7; i++) {
      var d = new Date(start); d.setDate(start.getDate() + i);
      S.hist.forEach(function (h) { if (h.date === iso(d)) v += h.volume || 0; });
    }
    return v;
  }
  function lastPerf(id) { return S.perf[id] || null; }

  /* ================= 骨架初始化 ================= */
  var inited = false;
  function init() {
    if (inited) return;
    inited = true;

    var host = D.getElementById('viewFitness');
    if (!host) { host = D.createElement('section'); host.className = 'view'; host.id = 'viewFitness'; host.hidden = true; D.body.appendChild(host); }
    host.innerHTML = '<div id="fcRender"></div>';

    // 全屏训练层 + 休息条
    var ses = D.createElement('div');
    ses.className = 'fc-session'; ses.id = 'fcSession';
    ses.innerHTML = '<div class="fc-s-head">' +
        '<button class="fc-close" data-fc="close-session" aria-label="退出训练">✕</button>' +
        '<div class="mid"><b></b><span></span></div>' +
        '<div class="fc-clock" data-fc="clock">00:00</div>' +
      '</div>' +
      '<div class="fc-pbar"><i data-fc="bar"></i></div>' +
      '<div class="fc-s-scroll"><div class="fc-s-inner" data-fc="sbody"></div></div>' +
      '<div class="fc-rest" id="fcRest"><div class="fc-rest-in">' +
        '<svg class="fc-ring" viewBox="0 0 76 76">' +
          '<circle class="bgc" cx="38" cy="38" r="32"></circle>' +
          '<circle class="fg" data-fc="ring" cx="38" cy="38" r="32" stroke-dasharray="201" stroke-dashoffset="0"></circle>' +
        '</svg>' +
        '<div class="rt"><b data-fc="restnum">0</b><span>组间休息 · 下一组准备</span></div>' +
        '<div class="ra">' +
          '<button data-fc="rest-skip">跳过</button>' +
          '<button data-fc="rest-add">+15 秒</button>' +
        '</div>' +
      '</div></div>';
    D.body.appendChild(ses);

    // 底部弹层
    var sw = D.createElement('div');
    sw.className = 'fc-sheet-wrap'; sw.id = 'fcSheetWrap';
    sw.innerHTML = '<div class="fc-sheet-bd" data-fc="sheet-close"></div><div class="fc-sheet" id="fcSheet"></div>';
    D.body.appendChild(sw);

    // toast
    var tt = D.createElement('div');
    tt.className = 'fc-toast'; tt.id = 'fcToast';
    D.body.appendChild(tt);

    host.addEventListener('click', onHostClick);
    sw.addEventListener('click', onSheetClick);
    ses.addEventListener('click', onSessionClick);
    ses.addEventListener('input', onSessionInput);

    S = load();
  }

  /* ================= 打开 ================= */
  function open() {
    init();
    TAB = 'train';
    render();
    loadBody(true).then(function () { render(); });
    // 后台拉取服务端存档：每次进入本页都拉（切导航、刷新都会触发），
    // 两设备交替使用时能及时拿到对方的最新进度；拉取带 rev 比较，不会覆盖本地较新数据。
    if (!SYNC.pulling && !SES) {
      SYNC.pulling = true;
      pullRemote().then(function () {
        SYNC.pulling = false;
        if (isActive()) render();
      });
    }
  }
  function isActive() {
    var v = D.getElementById('viewFitness');
    return v && !v.hidden;
  }

  function loadBody(force) {
    if (body.loading) return Promise.resolve();
    if (body.loaded && !force) return Promise.resolve();
    body.loading = true;
    return fetch(API_BODY + '?limit=500', { credentials: 'same-origin' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (!j || j.success === false) throw new Error((j && j.message) || '接口返回异常');
        body.records = j.data || [];
        body.error = null; body.loaded = true;
      })
      .catch(function (e) {
        body.error = e.message || '加载失败';
        body.loaded = true;
      })
      .then(function () { body.loading = false; });
  }

  function toast(msg) {
    var t = D.getElementById('fcToast');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('on');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.classList.remove('on'); }, 1800);
  }

  /* ================= 渲染 ================= */
  function syncChip() {
    if (SYNC.mode === 'online') return '<button class="fc-sync on" data-fc="sync" title="数据已存到云端，点击可立即同步">☁ 已同步</button>';
    if (SYNC.mode === 'local' && SYNC.tried) return '<button class="fc-sync err" data-fc="sync" title="云端不可用，数据暂存在本机，点击重试">⚠ 仅本机</button>';
    return '<button class="fc-sync" data-fc="sync" title="点击同步到云端">☁ 同步</button>';
  }

  function render() {
    var host = D.getElementById('fcRender');
    if (!host) return;
    host.innerHTML =
      '<div class="fc-head">' +
        '<div class="fc-sub" style="margin:0">练三休一 · 背 → 胸 → 臀腿 → 休息，4 天一循环</div>' +
        '<div style="display:flex;align-items:center;gap:10px">' + syncChip() +
        '<div class="fc-tabs">' +
          ['train|训练', 'data|数据', 'plan|计划'].map(function (x) {
            var p = x.split('|');
            return '<button class="fc-tab' + (TAB === p[0] ? ' on' : '') + '" data-fc="tab" data-tab="' + p[0] + '">' + p[1] + '</button>';
          }).join('') +
        '</div></div>' +
      '</div>' +
      (TAB === 'train' ? viewTrain() : TAB === 'data' ? viewData() : viewPlan());
    var v = D.getElementById('viewFitness');
    if (v) v.scrollTop = 0;
  }

  /* ---------- 训练页 ---------- */
  function viewTrain() {
    var dayId = todayDayId();
    var d = dayMeta(dayId);
    var doneAll = doneToday();
    var doneDayId = lastDoneDayId();
    var nextMeta = d;
    var wd = WD[todayIdx()];
    var hero;

    if (doneAll && doneDayId === 'rest') {
      var nx = dayMeta('back');
      hero = '<div class="fc-hero"><div class="fc-rows">' +
        '<span class="fc-pill gray">今日已休息</span>' +
        '<h3>恢复日打卡完成</h3>' +
        '<p class="fc-meta">下一轮从「' + esc(nx.full) + '」开始。<br>睡够、吃够，明天把背练满。</p>' +
        '<div class="fc-acts">' +
          '<button class="fc-btn ghost" data-fc="start" data-day="back">提前开练</button>' +
          '<button class="fc-btn ghost" data-fc="tab" data-tab="plan">看计划</button>' +
        '</div></div></div>';
    } else if (doneAll) {
      var cm = dayMeta(doneDayId);
      hero = '<div class="fc-hero"><div class="fc-rows">' +
        '<span class="fc-pill" style="background:rgba(167,139,250,.24);color:#e5dbff">今日已完成 ✓</span>' +
        '<h3>' + esc(cm.full) + '</h3>' +
        '<p class="fc-meta">今天这一格已经练完了。<br>下一格：<b>' + esc(nextMeta.full) + '</b>' +
          (dayId === 'rest' ? ' · 明天好好休息' : ' · 明天接着练') + '</p>' +
        '<div class="fc-acts">' +
          '<button class="fc-btn primary" data-fc="start" data-day="' + doneDayId + '">再练一场</button>' +
          '<button class="fc-btn ghost" data-fc="tab" data-tab="plan">看计划</button>' +
        '</div></div></div>';
    } else if (dayId === 'rest') {
      var nx2 = dayMeta('back');
      hero = '<div class="fc-hero"><div class="fc-rows">' +
        '<span class="fc-pill gray">今日 · ' + wd + '</span>' +
        '<h3>休息或恢复</h3>' +
        '<p class="fc-meta">练三休一，这一格不练。睡够 7-8 小时、吃够蛋白，让前面三天长出来。<br>下一轮从「' + esc(nx2.full) + '」重新开始。</p>' +
        '<div class="fc-acts">' +
          '<button class="fc-btn primary" data-fc="restdone">我休息，进入下一轮</button>' +
          '<button class="fc-btn ghost" data-fc="start" data-day="back">临时加练</button>' +
        '</div></div></div>';
    } else {
      var sum = planSummary(dayId);
      hero = '<div class="fc-hero"><div class="fc-rows">' +
        '<span class="fc-pill">今日 · ' + wd + '</span>' +
        '<h3>' + esc(d.full) + '</h3>' +
        '<p class="fc-meta">' + esc(d.focus) + '<br>' + d.ex.length + ' 个动作 · ' + sum.sets + ' 组 · 约 ' + sum.min + ' 分钟 · 约 ' + sum.kcal + ' 千卡</p>' +
        '<div class="fc-acts">' +
          '<button class="fc-btn primary" data-fc="start" data-day="' + dayId + '">开始训练</button>' +
          '<button class="fc-btn ghost" data-fc="look" data-day="' + dayId + '">看动作</button>' +
        '</div></div></div>';
    }

    // 今日卡片右侧的循环进度环（纯装饰，数值来自当前循环位置）
    var ringDeg = Math.round(((S.cycle.idx + 1) / 4) * 360);
    hero = hero.replace('<div class="fc-hero"><div class="fc-rows">',
      '<div class="fc-hero"><div class="fc-hero-art"><div class="fc-ring-deco" style="--deg:' + ringDeg + 'deg"><span>' + (S.cycle.idx + 1) + '/4</span></div></div><div class="fc-rows">');

    // 循环进度
    var steps = CYCLE.map(function (k, i) {
      var m = dayMeta(k);
      var st = i < S.cycle.idx ? 'done' : (i === S.cycle.idx ? 'now' : 'todo');
      return '<div class="fc-step ' + st + '"><div class="no">' + (st === 'done' ? '✓' : i + 1) + '</div><div class="tt">' + esc(m.title) + '</div></div>';
    }).join('<i class="fc-line"></i>');

    return '<div class="fc-wrap">' + hero +
      '<div class="fc-stats">' +
        '<div class="fc-mini"><b>' + weekCount() + '</b><span>本周训练次数</span></div>' +
        '<div class="fc-mini"><b>' + (weekVolume() / 1000).toFixed(1) + 't</b><span>本周容量</span></div>' +
        '<div class="fc-mini"><b>' + S.hist.length + '</b><span>累计场次</span></div>' +
      '</div>' +
      '<div class="fc-sec-title"><b>循环进度</b><span>练三休一 · 4 天一循环</span></div>' +
      '<div class="fc-card" style="padding:16px 12px"><div class="fc-cycle">' + steps + '</div></div>' +
      '<div class="fc-sec-title"><b>身体数据</b><span>数据来自「身体数据」接口</span></div>' +
      bodyCard() +
      '<div class="fc-sec-title"><b>最近训练</b><span>共 ' + S.hist.length + ' 条</span></div>' +
      recentList() +
    '</div>';
  }

  function bodyCard() {
    if (body.loading && !body.loaded) {
      return '<div class="fc-card"><div class="fc-empty" style="border:0">正在读取身体数据…</div></div>';
    }
    if (body.error) {
      return '<div class="fc-card"><div class="fc-empty" style="border:0">身体数据读取失败：' + esc(body.error) + '</div></div>';
    }
    var lb = latestBody(), pb = prevBody();
    if (!lb) {
      return '<div class="fc-card"><div class="fc-empty" style="border:0">还没有身体数据记录' +
        ' <button class="fc-btn sm ghost" data-fc="bodylog" style="margin-left:8px">记第一条</button></div></div>';
    }
    function delta(cur, prev, unit) {
      if (prev == null || cur == null || prev === '' || cur === '') return '';
      var v = r1(cur - prev);
      if (v > 0) return '<div class="d fc-up">▲ ' + Math.abs(v) + '</div>';
      if (v < 0) return '<div class="d fc-down">▼ ' + Math.abs(v) + '</div>';
      return '<div class="d fc-flat">持平</div>';
    }
    var bmiVal = lb.bmi != null ? r1(lb.bmi) : null;
    return '<div class="fc-card">' +
      '<div class="fc-body-head"><b>身体数据</b><span style="font-size:11.5px;color:var(--text-3)">' + esc(lb.date.slice(5)) + ' 更新</span></div>' +
      '<div class="fc-body-grid">' +
        '<div class="fc-cell"><div class="v">' + (lb.weight != null ? r1(lb.weight) : '--') + '<em>kg</em></div><div class="k">体重</div>' +
          (pb ? delta(lb.weight, pb.weight) : '') + '</div>' +
        '<div class="fc-cell"><div class="v">' + (lb.fat != null ? r1(lb.fat) : '--') + '<em>%</em></div><div class="k">体脂率</div>' +
          (pb ? delta(lb.fat, pb.fat) : '') + '</div>' +
        '<div class="fc-cell"><div class="v">' + (bmiVal != null ? bmiVal : '--') + '<em>BMI</em></div><div class="k">' + (bmiVal != null ? bmiTag(bmiVal) : '—') + '</div></div>' +
      '</div>' +
      '<div class="fc-body-foot">' +
        '<button class="fc-btn ghost sm" data-fc="bodylog">记录今天</button>' +
        '<button class="fc-btn ghost sm" data-fc="tab" data-tab="data">查看趋势</button>' +
      '</div>' +
    '</div>';
  }

  function recentList() {
    if (!S.hist.length) return '<div class="fc-empty">还没有训练记录，从今天这一次开始。</div>';
    return S.hist.slice().sort(function (a, b) { return a.date < b.date ? 1 : -1; }).slice(0, 3).map(function (h) {
      var m = dayMeta(h.dayId);
      return '<div class="fc-rec">' +
        '<div class="rd" style="color:var(--fc-a-deep)">' + esc(m.title) + '</div>' +
        '<div class="rm"><b>' + esc(m.full) + '</b><span>' + h.date.slice(5) + ' · ' + h.sets + ' 组 · ' + h.dur + ' 分钟</span></div>' +
        '<div class="rv"><b>' + (h.volume / 1000).toFixed(1) + 't</b>总容量</div>' +
      '</div>';
    }).join('');
  }

  /* ---------- 数据页 ---------- */
  function viewData() {
    var lb = latestBody();
    var rows = bodyRows();
    var series = rows.map(function (b) { return b[CHART]; });
    var labels = rows.map(function (b) { return b.date.slice(5); });
    var unit = CHART === 'weight' ? 'kg' : CHART === 'fat' ? '%' : 'kg';
    var title = CHART === 'weight' ? '体重' : CHART === 'fat' ? '体脂率' : '肌肉量';

    var histSorted = S.hist.slice().sort(function (a, b) { return a.date < b.date ? 1 : -1; });
    var volBy = { back: 0, chest: 0, legs: 0 };
    S.hist.forEach(function (h) { if (volBy[h.dayId] != null) volBy[h.dayId] += (h.volume || 0); });
    var total = Object.keys(volBy).reduce(function (a, k) { return a + volBy[k]; }, 0) || 1;
    var bars = ['back', 'chest', 'legs'].map(function (k) {
      var m = dayMeta(k), pct = Math.round(volBy[k] / total * 100);
      return '<div class="fc-bar-row">' +
        '<div class="top"><b>' + esc(m.full) + '</b><span>' + (volBy[k] / 1000).toFixed(1) + ' t · ' + pct + '%</span></div>' +
        '<div class="fc-bar"><i style="width:' + pct + '%;background:var(--fc-a)"></i></div>' +
      '</div>';
    }).join('');

    var histHTML = histSorted.length ? histSorted.slice(0, 10).map(function (h) {
      var m = dayMeta(h.dayId);
      return '<div class="fc-rec">' +
        '<div class="rd" style="color:var(--fc-a-deep)">' + esc(m.title) + '</div>' +
        '<div class="rm"><b>' + h.date + '</b><span>' + esc(m.full) + ' · ' + h.dur + ' 分钟</span></div>' +
        '<div class="rv"><b>' + (h.volume / 1000).toFixed(1) + 't</b>' + h.sets + ' 组</div>' +
      '</div>';
    }).join('') : '<div class="fc-empty">暂无训练记录</div>';

    return '<div class="fc-wrap">' +
      '<div class="fc-card">' +
        '<div class="fc-label" style="margin-bottom:14px">身体数据 · 最新一次</div>' +
        '<div class="fc-body-grid" style="grid-template-columns:repeat(3,1fr)">' +
          '<div class="fc-cell"><div class="v">' + (lb && lb.weight != null ? r1(lb.weight) : '--') + '<em>kg</em></div><div class="k">体重</div></div>' +
          '<div class="fc-cell"><div class="v">' + (lb && lb.fat != null ? r1(lb.fat) : '--') + '<em>%</em></div><div class="k">体脂率</div></div>' +
          '<div class="fc-cell"><div class="v">' + (lb && lb.muscle != null ? r1(lb.muscle) : '--') + '<em>kg</em></div><div class="k">肌肉量</div></div>' +
        '</div>' +
        '<div class="fc-body-foot">' +
          '<button class="fc-btn accent sm" data-fc="bodylog">＋ 记录测量</button>' +
          '<button class="fc-btn ghost sm" data-fc="export-csv">导出 CSV</button>' +
        '</div>' +
      '</div>' +
      '<div class="fc-sec-title"><b>' + title + '趋势</b>' +
        '<span class="fc-seg">' +
          [['weight', '体重'], ['fat', '体脂'], ['muscle', '肌肉']].map(function (x) {
            return '<button data-fc="chart" data-chart="' + x[0] + '" class="' + (CHART === x[0] ? 'on' : '') + '">' + x[1] + '</button>';
          }).join('') +
        '</span>' +
      '</div>' +
      '<div class="fc-card">' + chartSVG(series, labels, unit) + '</div>' +
      '<div class="fc-sec-title"><b>训练分布</b><span>按总容量</span></div>' +
      '<div class="fc-card">' + (total > 1 ? bars : '<div class="fc-empty" style="border:0">还没有训练记录</div>') + '</div>' +
      '<div class="fc-sec-title"><b>训练统计</b><span>全部时间</span></div>' +
      '<div class="fc-stats">' +
        '<div class="fc-mini"><b>' + S.hist.length + '</b><span>完成场次</span></div>' +
        '<div class="fc-mini"><b>' + (S.hist.reduce(function (a, h) { return a + (h.volume || 0); }, 0) / 1000).toFixed(1) + 't</b><span>累计容量</span></div>' +
        '<div class="fc-mini"><b>' + S.hist.reduce(function (a, h) { return a + (h.dur || 0); }, 0) + '</b><span>累计分钟</span></div>' +
      '</div>' +
      '<div class="fc-sec-title"><b>训练记录</b><span>' + histSorted.length + ' 条</span></div>' +
      histHTML +
    '</div>';
  }

  function chartSVG(vals, labels, unit) {
    var clean = [], cleanLabels = [];
    vals.forEach(function (v, i) { if (v != null && v !== '') { clean.push(v); cleanLabels.push(labels[i]); } });
    if (clean.length < 2) {
      return '<div class="fc-empty" style="border:0">同一指标至少需要两条记录才能画出趋势</div>';
    }
    var W = 640, H = 200, PT = 18, PB = 26, PL = 34, PR = 14;
    var min = Math.min.apply(null, clean), max = Math.max.apply(null, clean);
    var span = (max - min) || 1;
    var n = clean.length;
    function X(i) { return PL + i * (W - PL - PR) / (n - 1); }
    function Y(v) { return PT + (1 - (v - min + span * 0.12) / (span * 1.24)) * (H - PT - PB); }
    var line = '', dots = '', xlabels = '';
    clean.forEach(function (v, i) {
      line += (i ? ' L' : 'M') + X(i).toFixed(1) + ' ' + Y(v).toFixed(1);
      dots += '<circle cx="' + X(i).toFixed(1) + '" cy="' + Y(v).toFixed(1) + '" r="' + (i === n - 1 ? 4.2 : 2.8) + '" fill="' + (i === n - 1 ? '#16c47f' : 'var(--card)') + '" stroke="#16c47f" stroke-width="1.8"/>';
    });
    var step = Math.max(1, Math.ceil((n - 1) / 5));
    for (var i = 0; i < n; i += step) {
      xlabels += '<text class="l" x="' + X(i).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle">' + cleanLabels[i] + '</text>';
    }
    var area = line + ' L ' + X(n - 1).toFixed(1) + ' ' + (H - PB) + ' L ' + X(0).toFixed(1) + ' ' + (H - PB) + ' Z';
    return '<svg class="fc-chart" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="xMidYMid meet">' +
      '<defs><linearGradient id="fcGrad" x1="0" y1="0" x2="0" y2="1">' +
        '<stop offset="0%" stop-color="#16c47f" stop-opacity=".28"/><stop offset="100%" stop-color="#16c47f" stop-opacity="0"/>' +
      '</linearGradient></defs>' +
      '<line class="g" x1="' + PL + '" y1="' + PT + '" x2="' + (W - PR) + '" y2="' + PT + '"/>' +
      '<line class="g" x1="' + PL + '" y1="' + ((PT + H - PB) / 2).toFixed(1) + '" x2="' + (W - PR) + '" y2="' + ((PT + H - PB) / 2).toFixed(1) + '"/>' +
      '<line class="g" x1="' + PL + '" y1="' + (H - PB) + '" x2="' + (W - PR) + '" y2="' + (H - PB) + '"/>' +
      '<text class="l" x="' + (PL - 8) + '" y="' + (PT + 4) + '" text-anchor="end">' + r1(max) + '</text>' +
      '<text class="l" x="' + (PL - 8) + '" y="' + (H - PB + 4) + '" text-anchor="end">' + r1(min) + '</text>' +
      '<path d="' + area + '" fill="url(#fcGrad)"/>' +
      '<path d="' + line + '" fill="none" stroke="#16c47f" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>' +
      dots + xlabels +
      '<text class="l" x="' + (W - PR) + '" y="' + (PT - 6) + '" text-anchor="end">' + unit + '</text>' +
    '</svg>';
  }

  /* ---------- 计划页 ---------- */
  function viewPlan() {
    var cyc = CYCLE.map(function (k, i) {
      var m = dayMeta(k);
      return '<div class="fc-cyc-item"><span class="no">D' + (i + 1) + '</span><span class="tt">' + esc(m.full) + '</span><span class="ff">' + esc(m.focus) + '</span></div>';
    }).join('');

    var refs = CAP_REF.map(function (r) {
      return '<div class="fc-refrow"><span>' + esc(r[0]) + '</span><b>' + esc(r[1]) + '</b><em>' + esc(r[2]) + '</em></div>';
    }).join('');

    var cards = ['back', 'chest', 'legs'].map(function (k) {
      var d = S.plan.days[k];
      var sum = planSummary(k);
      var rows = d.ex.map(function (e, i) {
        var lp = lastPerf(e.id);
        return '<div class="fc-exrow">' +
          '<div class="exn"><b>' + esc(e.name) + '</b><span>' + esc(e.tag || '') + ' · ' + e.sets + ' 组 × ' + esc(e.reps) + ' · 休息 ' + e.rest + 's' +
            (lp && lp.w ? ' · 上次 ' + lp.w + 'kg' : '') + '</span></div>' +
          '<div class="ops">' +
            '<button class="fc-op" data-fc="up" data-k="' + k + ':' + i + '" title="上移">↑</button>' +
            '<button class="fc-op" data-fc="down" data-k="' + k + ':' + i + '" title="下移">↓</button>' +
            '<button class="fc-op" data-fc="edit" data-k="' + k + ':' + i + '" title="编辑">✎</button>' +
          '</div>' +
        '</div>';
      }).join('');

      // 本日容量核对
      var byTag = {};
      d.ex.forEach(function (e) { var t = e.tag || '其他'; byTag[t] = (byTag[t] || 0) + e.sets; });
      var checks = Object.keys(byTag).map(function (t) {
        var c = CAT[t] || { name: t, min: null, max: null };
        var n = byTag[t], cls = 'ok', ref = '按动作类别安排', mark = '';
        if (c.min != null) {
          ref = c.min + '-' + c.max + ' 组';
          if (n < c.min) { cls = 'warn'; mark = '偏低'; }
          else if (n > c.max) { cls = 'warn'; mark = '偏高'; }
          else mark = '✓';
        }
        return '<div class="fc-ccr ' + cls + '"><span>' + esc(c.name) + '</span><b>' + n + ' 组</b><em>' + ref + (mark ? ' ' + mark : '') + '</em></div>';
      }).join('');

      return '<div class="fc-sec-title"><b>' + esc(d.full) + '</b><span>' + d.ex.length + ' 动作 · ' + sum.sets + ' 组 · 约 ' + sum.min + ' 分钟</span></div>' +
        '<div class="fc-card">' +
          '<div class="fc-caplabel">本日容量核对 · 对照上表</div>' +
          '<div>' + checks + '</div>' +
          '<div class="fc-div"></div>' +
          rows +
          '<button class="fc-btn ghost sm wide" style="margin-top:12px" data-fc="add" data-k="' + k + '">＋ 添加动作</button>' +
          '<button class="fc-btn accent sm wide" style="margin-top:8px" data-fc="start" data-day="' + k + '">开始' + esc(d.title) + '日训练</button>' +
        '</div>';
    }).join('');

    return '<div class="fc-wrap">' +
      '<div class="fc-card">' +
        '<div class="fc-label" style="margin-bottom:6px">循环顺序</div>' + cyc +
        '<div class="fc-tips" style="margin-top:14px">循环进行：背日 → 胸日 → 臀腿日 → 休息，再回到背日。练完一格自动推进到下一格，休息日点「我休息」也会推进。</div>' +
      '</div>' +
      '<div class="fc-sec-title"><b>训练容量参考</b><span>按训练水平与恢复调整</span></div>' +
      '<div class="fc-card" style="padding:6px 16px">' +
        '<div class="fc-refhead"><span>训练类别</span><b>建议组数</b><em>组间休息</em></div>' + refs +
      '</div>' +
      '<div class="fc-tips">' + esc(PLAN_TIP) + '</div>' +
      cards +
    '</div>';
  }

  /* ================= 弹层 ================= */
  function openSheet(html) {
    D.getElementById('fcSheet').innerHTML = '<div class="grab"></div>' + html;
    D.getElementById('fcSheetWrap').classList.add('on');
  }
  function closeSheet() {
    D.getElementById('fcSheetWrap').classList.remove('on');
  }

  function sheetBody() {
    var lb = latestBody();
    var rec = lb ? lb.rec : {};
    openSheet('<h3>记录身体数据</h3>' +
      '<div class="hint">写入原来的「身体数据」表，和之前的记录连在一起。建议每周固定时间、晨起空腹测。</div>' +
      '<div class="fc-form-grid">' +
        '<div class="fc-form-row"><label>体重 kg</label><input id="fcW" type="number" inputmode="decimal" step="0.1" value="' + (rec.weight_kg != null ? rec.weight_kg : '') + '"></div>' +
        '<div class="fc-form-row"><label>体脂率 %</label><input id="fcF" type="number" inputmode="decimal" step="0.1" value="' + (rec.body_fat_percent != null ? rec.body_fat_percent : '') + '"></div>' +
      '</div>' +
      '<div class="fc-form-row"><label>肌肉量 kg</label><input id="fcM" type="number" inputmode="decimal" step="0.1" value="' + (rec.muscle_mass_kg != null ? rec.muscle_mass_kg : '') + '"></div>' +
      '<div class="fc-form-acts">' +
        '<button class="fc-btn ghost" data-fc="sheet-close">取消</button>' +
        '<button class="fc-btn accent" id="fcBodySave">保存</button>' +
      '</div>');
    var btn = D.getElementById('fcBodySave');
    btn.addEventListener('click', function () {
      var w = num(D.getElementById('fcW').value, 0);
      if (!w) { toast('请填写体重'); return; }
      btn.disabled = true; btn.textContent = '保存中…';
      var payload = {
        measured_at: new Date().toISOString(),
        weight_kg: r1(w),
        body_fat_percent: num(D.getElementById('fcF').value, null),
        muscle_mass_kg: num(D.getElementById('fcM').value, null)
      };
      // 原站点没有身高字段：用最近一条"体重+BMI"反推身高，把 BMI 一并算好，保持曲线连续
      var ref = null;
      bodyRows().forEach(function (r) { if (r.weight && r.bmi) ref = r; });
      if (ref) {
        var h = Math.sqrt(ref.weight / ref.bmi);
        payload.bmi = r1(w / (h * h));
      }
      fetch(API_BODY, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
        .then(function (res) {
          if (!res.ok || !res.j || res.j.success === false) throw new Error((res.j && res.j.message) || '保存失败');
          closeSheet(); toast('已记录 · ' + payload.weight_kg + ' kg');
          return loadBody(true).then(function () { if (isActive()) render(); });
        })
        .catch(function (e) {
          btn.disabled = false; btn.textContent = '保存';
          toast(e.message || '保存失败');
        });
    });
  }

  function sheetDay(dayId) {
    var d = dayMeta(dayId);
    var sum = planSummary(dayId);
    var rows = d.ex.map(function (e, i) {
      var lp = lastPerf(e.id);
      return '<div class="fc-exrow">' +
        '<div class="no" style="width:26px;height:26px;flex:0 0 26px;border-radius:9px;background:var(--bg-deep);display:grid;place-items:center;font-size:12px;font-weight:800;color:var(--text-3)">' + (i + 1) + '</div>' +
        '<div class="exn"><b>' + esc(e.name) + '</b><span>' + esc(e.tag || '') + ' · ' + e.sets + ' 组 × ' + esc(e.reps) + ' · 休息 ' + e.rest + 's' +
          (lp && lp.w ? ' · 上次 ' + lp.w + 'kg' : '') + '</span></div>' +
      '</div>';
    }).join('');
    openSheet('<h3>' + esc(d.full) + '</h3>' +
      '<div class="hint">' + esc(d.focus) + ' · ' + d.ex.length + ' 个动作 · ' + sum.sets + ' 组 · 约 ' + sum.min + ' 分钟</div>' +
      rows +
      '<div class="fc-form-acts">' +
        '<button class="fc-btn ghost" data-fc="sheet-close">关闭</button>' +
        '<button class="fc-btn accent" data-fc="start" data-day="' + dayId + '">开始训练</button>' +
      '</div>');
  }

  function sheetEx(dayId, idx) {
    var d = S.plan.days[dayId];
    var e = idx != null ? d.ex[idx] : { name: '', sets: 3, reps: '10-12', rest: 120, w0: 20, tag: '其他' };
    var tags = Object.keys(CAT);
    openSheet('<h3>' + (idx != null ? '编辑动作' : '添加动作') + '</h3>' +
      '<div class="hint">名称、部位分类（用于容量核对）、组数、次数区间、组间休息秒数。</div>' +
      '<div class="fc-form-row"><label>动作名称</label><input id="fcName" value="' + esc(e.name) + '" placeholder="如 哑铃飞鸟"></div>' +
      '<div class="fc-form-row"><label>部位分类</label><select id="fcTag" style="width:100%;height:44px;background:var(--bg-deep);border:1px solid var(--border);border-radius:12px;padding:0 12px;font-size:14px;font-weight:700;color:var(--text);font-family:inherit">' +
        tags.map(function (t) { return '<option value="' + t + '"' + ((e.tag || '其他') === t ? ' selected' : '') + '>' + (CAT[t].name || t) + '</option>'; }).join('') +
      '</select></div>' +
      '<div class="fc-form-grid">' +
        '<div class="fc-form-row"><label>组数</label><input id="fcSets" type="number" inputmode="numeric" value="' + e.sets + '"></div>' +
        '<div class="fc-form-row"><label>次数目标</label><input id="fcReps" value="' + esc(e.reps) + '" placeholder="10-12"></div>' +
      '</div>' +
      '<div class="fc-form-grid">' +
        '<div class="fc-form-row"><label>组间休息（秒）</label><input id="fcRest2" type="number" inputmode="numeric" value="' + e.rest + '"></div>' +
        '<div class="fc-form-row"><label>参考重量 kg</label><input id="fcW0" type="number" inputmode="decimal" value="' + (e.w0 || 0) + '"></div>' +
      '</div>' +
      '<div class="fc-form-acts">' +
        (idx != null ? '<button class="fc-btn danger" id="fcDel">删除</button>' : '<button class="fc-btn ghost" data-fc="sheet-close">取消</button>') +
        '<button class="fc-btn accent" id="fcSave">保存</button>' +
      '</div>');
    D.getElementById('fcSave').addEventListener('click', function () {
      var name = D.getElementById('fcName').value.trim();
      if (!name) { toast('请填写动作名称'); return; }
      var obj = {
        id: idx != null ? d.ex[idx].id : 'x' + Date.now().toString(36),
        name: name,
        tag: D.getElementById('fcTag').value,
        sets: Math.max(1, num(D.getElementById('fcSets').value, 3)),
        reps: D.getElementById('fcReps').value.trim() || '10-12',
        rest: Math.max(0, num(D.getElementById('fcRest2').value, 120)),
        w0: num(D.getElementById('fcW0').value, 0)
      };
      if (idx != null) d.ex[idx] = obj; else d.ex.push(obj);
      markPlanEdited(); save(); closeSheet(); render(); toast('已保存');
    });
    if (idx != null) {
      D.getElementById('fcDel').addEventListener('click', function () {
        d.ex.splice(idx, 1); markPlanEdited(); save(); closeSheet(); render(); toast('已删除');
      });
    }
  }

  /* ================= 训练执行 ================= */
  function startSession(dayId) {
    if (dayId === 'rest') { toast('休息日不安排训练'); return; }
    var d = S.plan.days[dayId];
    if (!d || !d.ex.length) { toast('这个训练日还没有动作'); return; }
    SES = {
      dayId: dayId, start: Date.now(), idx: 0,
      ex: d.ex.map(function (e) {
        var lp = lastPerf(e.id);
        var w0 = lp && lp.w ? lp.w : (e.w0 || 0);
        var logs = [];
        for (var i = 0; i < e.sets; i++) logs.push({ w: w0, r: '', done: false });
        return { id: e.id, name: e.name, tag: e.tag || '', reps: e.reps, target: e.sets, rest: e.rest, logs: logs };
      })
    };
    closeSheet();
    D.getElementById('fcSession').classList.add('on');
    D.body.style.overflow = 'hidden';
    renderSession();
    clockT = setInterval(tickClock, 1000);
    tickClock();
  }

  function tickClock() {
    if (!SES) return;
    var el = $('[data-fc="clock"]');
    if (el) el.textContent = mmss(Math.floor((Date.now() - SES.start) / 1000));
  }
  function doneSets() {
    if (!SES) return 0;
    return SES.ex.reduce(function (a, ex) { return a + ex.logs.filter(function (l) { return l.done; }).length; }, 0);
  }
  function totalSets() {
    return SES ? SES.ex.reduce(function (a, ex) { return a + ex.logs.length; }, 0) : 0;
  }

  function renderSession() {
    if (!SES) return;
    var ex = SES.ex[SES.idx];
    var d = dayMeta(SES.dayId);
    var total = totalSets(), done = doneSets();
    var pct = Math.round(done / total * 100);
    var lp = lastPerf(ex.id);

    var ses = D.getElementById('fcSession');
    $('.mid b', ses).textContent = d.full;
    $('.mid span', ses).textContent = '动作 ' + (SES.idx + 1) + '/' + SES.ex.length;
    $('[data-fc="bar"]', ses).style.width = pct + '%';

    var rows = ex.logs.map(function (l, i) {
      return '<div class="fc-setrow' + (l.done ? ' done' : '') + '" data-i="' + i + '">' +
        '<span class="no">' + (l.done ? '✓' : i + 1) + '</span>' +
        '<label class="fc-fld"><input type="number" inputmode="decimal" step="0.5" data-k="w" value="' + l.w + '"' + (l.done ? ' disabled' : '') + '><i>kg</i></label>' +
        '<label class="fc-fld"><input type="number" inputmode="numeric" data-k="r" value="' + l.r + '" placeholder="次数"' + (l.done ? ' disabled' : '') + '><i>次</i></label>' +
        '<button class="fc-ok" data-fc="ok" data-i="' + i + '">' + (l.done ? '已完成' : '完成') + '</button>' +
      '</div>';
    }).join('');

    var next = SES.idx < SES.ex.length - 1 ? SES.ex[SES.idx + 1].name : null;

    $('[data-fc="sbody"]', ses).innerHTML =
      '<div class="fc-s-exname">' + esc(ex.name) + '</div>' +
      '<div class="fc-s-extip">' + (ex.tag ? esc(ex.tag) + ' · ' : '') + '目标 ' + ex.target + ' 组 × ' + esc(ex.reps) + ' 次 · 组间休息 ' + ex.rest + ' 秒</div>' +
      (lp && lp.r ? '<div class="fc-s-last">上次 ' + (lp.w ? lp.w + ' kg × ' : '') + lp.r + ' 次</div>' : '<div class="fc-s-last">首次记录这个动作</div>') +
      '<div class="fc-sets">' + rows + '</div>' +
      (next ? '<div class="fc-s-next">下一个：<b>' + esc(next) + '</b></div>' : '<div class="fc-s-next">这是<b>最后一个动作</b>，收尾了。</div>');

    tickClock();
    if (REST) paintRest();
  }

  function completeSet(i) {
    var ex = SES.ex[SES.idx];
    var row = $('.fc-setrow[data-i="' + i + '"]');
    if (!row) return;
    var inputs = $$('input', row);
    var w = num(inputs[0].value, 0), r = num(inputs[1].value, 0);
    if (!r) { toast('先填这组做了几次'); inputs[1].focus(); return; }
    ex.logs[i].w = w; ex.logs[i].r = r; ex.logs[i].done = true;

    row.classList.add('done');
    $('.no', row).textContent = '✓';
    $('.fc-ok', row).textContent = '已完成';
    inputs.forEach(function (x) { x.disabled = true; });

    var left = ex.logs.some(function (l) { return !l.done; });
    setTimeout(function () {
      if (left) beginRest(ex.rest);
      else if (SES.idx < SES.ex.length - 1) { SES.idx++; renderSession(); beginRest(ex.rest); }
      else finishSession();
    }, 220);
  }

  function beginRest(sec) {
    REST = { total: sec, end: Date.now() + sec * 1000 };
    var el = D.getElementById('fcRest');
    if (!el) return;
    el.classList.add('on');
    if (restT) clearInterval(restT);
    restT = setInterval(paintRest, 120);
    paintRest();
  }
  function paintRest() {
    if (!REST) return;
    var left = Math.max(0, Math.ceil((REST.end - Date.now()) / 1000));
    var n = $('[data-fc="restnum"]');
    if (!n) return;
    n.textContent = left;
    var fg = $('[data-fc="ring"]');
    if (fg) {
      var C = 2 * Math.PI * 32;
      fg.setAttribute('stroke-dashoffset', C * (1 - left / REST.total));
    }
    if (left <= 0) endRest();
  }
  function endRest() {
    if (restT) clearInterval(restT);
    restT = null; REST = null;
    var el = D.getElementById('fcRest');
    if (el) el.classList.remove('on');
    var sc = $('.fc-s-scroll');
    if (sc) sc.scrollTop = 0;
  }

  function finishSession() {
    endRest();
    if (clockT) clearInterval(clockT);
    clockT = null;
    var dur = Math.max(1, Math.round((Date.now() - SES.start) / 60000));
    var volume = 0, sets = 0;
    SES.ex.forEach(function (ex) {
      ex.logs.forEach(function (l) { if (l.done) { sets++; volume += (l.w || 0) * (l.r || 0); } });
    });
    var rec = { id: 's' + Date.now().toString(36), date: todayISO(), dayId: SES.dayId, dur: dur, volume: Math.round(volume), sets: sets };
    S.hist.push(rec);
    SES.ex.forEach(function (ex) {
      var dones = ex.logs.filter(function (l) { return l.done; });
      if (!dones.length) return;
      var best = dones[0];
      dones.forEach(function (l) { if ((l.w || 0) > (best.w || 0)) best = l; });
      S.perf[ex.id] = { w: best.w || 0, r: best.r || 0 };
    });
    if (!doneToday()) {
      S.cycle.idx = (CYCLE.indexOf(SES.dayId) + 1) % 4;
      S.cycle.doneDate = todayISO();
    }
    save();
    var finishedDay = SES.dayId;
    SES = null;
    var ses = D.getElementById('fcSession');
    ses.classList.remove('on');
    D.body.style.overflow = '';
    TAB = 'train';
    render();
    showSummary(rec, finishedDay);
  }

  function showSummary(rec, dayId) {
    var d = dayMeta(dayId);
    openSheet('<div class="fc-sum"><div class="big">' + (rec.volume / 1000).toFixed(1) +
        '<span style="font-size:20px;letter-spacing:0"> t</span></div><div class="cap">本次总容量</div></div>' +
      '<div class="fc-sum-grid">' +
        '<div><b>' + rec.dur + '</b><span>训练分钟</span></div>' +
        '<div><b>' + rec.sets + '</b><span>完成组数</span></div>' +
        '<div><b>' + Math.round(rec.dur * 7.2) + '</b><span>约消耗千卡</span></div>' +
      '</div>' +
      '<div class="fc-tips">' + esc(d.full) + ' 完成。练后 30 分钟内补 20-30g 蛋白，今天多喝水；同部位下次训练间隔 48-72 小时。</div>' +
      '<div class="fc-form-acts">' +
        '<button class="fc-btn ghost" data-fc="tab" data-tab="data">看数据</button>' +
        '<button class="fc-btn accent" data-fc="sheet-close">完成</button>' +
      '</div>');
  }

  /* ================= 事件 ================= */
  function onHostClick(e) {
    var t = e.target.closest('[data-fc]');
    if (!t) return;
    var act = t.getAttribute('data-fc');
    if (act === 'sync') {
      SYNC.tried = false;
      pullRemote().then(function () { return pushRemote(); }).then(function () {
        render(); toast(SYNC.mode === 'online' ? '已与云端同步' : '云端暂不可用，已存本机');
      });
      return;
    }
    if (act === 'tab') { TAB = t.getAttribute('data-tab'); render(); return; }
    if (act === 'start') { startSession(t.getAttribute('data-day')); return; }
    if (act === 'look') { sheetDay(t.getAttribute('data-day')); return; }
    if (act === 'bodylog') { sheetBody(); return; }
    if (act === 'chart') { CHART = t.getAttribute('data-chart'); render(); return; }
    if (act === 'add') { sheetEx(t.getAttribute('data-k'), null); return; }
    if (act === 'edit') { var p = t.getAttribute('data-k').split(':'); sheetEx(p[0], +p[1]); return; }
    if (act === 'up' || act === 'down') {
      var q = t.getAttribute('data-k').split(':');
      var arr = S.plan.days[q[0]].ex, i = +q[1], j = act === 'up' ? i - 1 : i + 1;
      if (j < 0 || j >= arr.length) return;
      var tmp = arr[j]; arr[j] = arr[i]; arr[i] = tmp;
      markPlanEdited(); save(); render(); return;
    }
    if (act === 'restdone') {
      S.cycle.idx = (CYCLE.indexOf('rest') + 1) % 4;
      S.cycle.doneDate = todayISO();
      save(); render(); toast('已记录休息 · 下一轮从背日开始'); return;
    }
    if (act === 'export-csv') { exportCsv(); return; }
  }

  function onSheetClick(e) {
    var t = e.target.closest('[data-fc]');
    if (!t) return;
    var act = t.getAttribute('data-fc');
    if (act === 'sheet-close') { closeSheet(); return; }
    if (act === 'start') { startSession(t.getAttribute('data-day')); return; }
    if (act === 'tab') { closeSheet(); TAB = t.getAttribute('data-tab'); render(); return; }
  }

  function onSessionClick(e) {
    var t = e.target.closest('[data-fc]');
    if (!t) return;
    var act = t.getAttribute('data-fc');
    if (act === 'close-session') {
      if (doneSets() === 0) return closeSession();
      if (window.confirm('退出训练？已完成的组会丢失。')) closeSession();
      return;
    }
    if (act === 'ok') { completeSet(+t.getAttribute('data-i')); return; }
    if (act === 'rest-skip') { endRest(); return; }
    if (act === 'rest-add') { if (REST) { REST.end += 15000; REST.total += 15; paintRest(); } return; }
  }

  function onSessionInput(e) {
    var inp = e.target.closest('.fc-setrow input');
    if (!inp || !SES) return;
    var row = inp.closest('.fc-setrow');
    var i = +row.getAttribute('data-i');
    var k = inp.getAttribute('data-k');
    SES.ex[SES.idx].logs[i][k] = inp.value;
  }

  function closeSession() {
    endRest();
    if (clockT) clearInterval(clockT);
    clockT = null; SES = null;
    var s = D.getElementById('fcSession');
    s.classList.remove('on');
    D.body.style.overflow = '';
  }

  function exportCsv() {
    var rows = bodyRows();
    if (!rows.length) { toast('没有身体数据可导出'); return; }
    var head = ['date', 'weight_kg', 'body_fat_percent', 'muscle_mass_kg', 'bmi'];
    var lines = [head.join(',')];
    rows.forEach(function (r) {
      lines.push([r.date, r.weight == null ? '' : r.weight, r.fat == null ? '' : r.fat,
        r.muscle == null ? '' : r.muscle, r.bmi == null ? '' : r.bmi].join(','));
    });
    var blob = new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    var a = D.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'body-measurements-' + todayISO() + '.csv';
    D.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
    toast('已导出 CSV');
  }

  /* 暴露入口；同时兜住「刷新后停在 fitness」的情况 */
  window.FitnessCenter = {
    open: open,
    reload: function () { body.loaded = false; if (isActive()) open(); }
  };
})();
