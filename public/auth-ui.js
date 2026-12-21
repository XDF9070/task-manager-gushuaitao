/* ============================================================
 * 登录态前端配套（由 main.js 注入到首页）
 *   - 顶栏「退出登录」按钮
 *   - 管理员身份显示「访问记录」「用户管理」入口
 *   - 管理员「数据范围」选择：我的数据 / 全部用户 / 指定用户
 *     （普通用户即使改了参数，服务端也只会返回自己的数据）
 *   - 接口返回 401 时自动跳回登录页
 *   - 切换账号时清理上一账号的本地缓存，避免串数据
 *   - 首页欢迎语与右上角头像按服务端会话身份动态显示
 *   - 加载每日文案与页面背景脚本
 * 注意：密码、完整名册和管理密钥均不在前端出现。
 * ============================================================ */
(function () {
  'use strict';

  var SCOPE_KEY = 'tm_owner_scope';       // '' = 我的数据；'all' = 全部用户；uuid = 指定用户
  var IDENTITY_KEY = 'tm_last_identity';  // 上一次登录身份（姓名|角色）
  var CACHE_KEYS = ['tm_cache', 'tm_app_bg', 'tm_fitness_v1', 'tm_fitness_device', 'tm_owner_scope'];

  function storageGet(k) {
    try { return localStorage.getItem(k) || ''; } catch (_) { return ''; }
  }
  function storageSet(k, v) {
    try { if (v) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch (_) {}
  }
  function clearUserCaches() {
    CACHE_KEYS.forEach(function (k) {
      try { localStorage.removeItem(k); } catch (_) {}
    });
  }

  // ------------------------------------------------------------
  // 当前登录身份：只来自服务端 /api/auth/status 的会话解析结果，
  // 绝不从前端参数或 localStorage 推断姓名。
  // ------------------------------------------------------------
  var sessionUser = null; // { name, role } 或 null

  function greetingByHour() {
    var h = new Date().getHours();
    return h < 6 ? '夜深了' : h < 11 ? '早上好' : h < 14 ? '中午好' : h < 18 ? '下午好' : '晚上好';
  }

  function currentGreeting() {
    var el = document.getElementById('welcomeGreet');
    var m = el && (el.textContent || '').trim().match(/^(夜深了|早上好|中午好|下午好|晚上好)/);
    return m ? m[1] : greetingByHour();
  }

  function renderIdentity(name, role) {
    var cleanName = typeof name === 'string' ? name.trim() : '';
    sessionUser = cleanName ? { name: cleanName, role: role || '' } : null;
    window.__SMARTTASK_USER__ = sessionUser;

    var avatar = document.getElementById('userAvatar');
    if (avatar) {
      if (cleanName) {
        avatar.title = cleanName;
        avatar.setAttribute('aria-label', cleanName);
        avatar.textContent = cleanName.charAt(0);
      } else {
        avatar.title = '当前用户';
        avatar.setAttribute('aria-label', '当前用户');
        avatar.textContent = '?';
      }
    }

    var greet = document.getElementById('welcomeGreet');
    if (greet) {
      var g = currentGreeting();
      greet.textContent = cleanName ? (g + '，' + cleanName + '！') : (g + '！');
    }
  }

  // 供 app.js 的 renderDashboard 在写入时间问候后补齐姓名
  window.refreshSmartTaskWelcome = function () {
    renderIdentity(sessionUser && sessionUser.name, sessionUser && sessionUser.role);
  };

  function readScope() {
    var v = storageGet(SCOPE_KEY);
    if (v === 'all') return 'all';
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) return v;
    return '';
  }

  // 只有业务数据接口才附带管理员的数据范围参数
  function isBusinessUrl(url) {
    try {
      var u = new URL(url, location.origin);
      if (u.origin !== location.origin) return false;
      var p = u.pathname;
      if (p === '/api/tasks' || p.indexOf('/api/tasks/') === 0) return true;
      if (p === '/api/subtasks' || p.indexOf('/api/subtasks/') === 0) return true;
      if (p === '/api/categories' || p.indexOf('/api/categories/') === 0) return true;
      if (p === '/api/albums' || p.indexOf('/api/albums/') === 0) return true;
      if (p === '/api/photos' || p.indexOf('/api/photos/') === 0) return true;
      if (p === '/api/pomodoro' || p.indexOf('/api/pomodoro/') === 0) return true;
      if (p.indexOf('/api/stats/') === 0) return true;
      if (p === '/api/export' || p === '/api/import' || p === '/api/meta') return true;
      if (p === '/api/ai/chat') return true;
      if (p === '/api/body-measurements' || p.indexOf('/api/body-measurements/') === 0) return true;
      return false;
    } catch (_) { return false; }
  }

  // ------------------------------------------------------------
  // fetch 包装：401 回登录页 + 给业务接口带上管理员的 ?owner=
  // 必须在 app.js 的 init() 之前安装（index.html 中先加载本文件）
  // ------------------------------------------------------------
  var rawFetch = window.fetch;
  if (typeof rawFetch === 'function') {
    window.fetch = function (input, opts) {
      var scope = readScope();
      if (scope && typeof input === 'string' && isBusinessUrl(input)) {
        try {
          var u = new URL(input, location.origin);
          if (!u.searchParams.has('owner')) u.searchParams.set('owner', scope);
          input = u.pathname + u.search + u.hash;
        } catch (_) {}
      }
      return rawFetch.call(this, input, opts).then(function (res) {
        if (res && res.status === 401 && location.pathname !== '/login') {
          window.location.replace('/login');
        }
        return res;
      });
    };
  }

  // ------------------------------------------------------------
  // 退出登录
  // ------------------------------------------------------------
  function mountLogout() {
    var actions = document.querySelector('.topbar-actions');
    if (!actions || document.getElementById('btnLogout')) return;

    var btn = document.createElement('button');
    btn.id = 'btnLogout';
    btn.className = 'icon-btn';
    btn.type = 'button';
    btn.title = '退出登录';
    btn.setAttribute('aria-label', '退出登录');
    btn.style.marginRight = '2px';
    btn.innerHTML =
      '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" ' +
      'stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M15 4.5h3.2A1.8 1.8 0 0120 6.3v11.4a1.8 1.8 0 01-1.8 1.8H15"/>' +
      '<path d="M10 8l-4 4 4 4"/><path d="M6 12h9"/>' +
      '</svg>';

    btn.addEventListener('click', function () {
      if (!window.confirm('确定要退出登录吗？')) return;
      btn.disabled = true;
      fetch('/api/logout', { method: 'POST', credentials: 'same-origin' })
        .catch(function () { /* 无论如何都回登录页 */ })
        .then(function () {
          renderIdentity('', '');
          clearUserCaches();
          try { localStorage.removeItem(IDENTITY_KEY); } catch (_) {}
          window.location.replace('/login');
        });
    });

    var avatar = document.getElementById('userAvatar');
    if (avatar && avatar.parentNode === actions) {
      actions.insertBefore(btn, avatar);
    } else {
      actions.appendChild(btn);
    }
  }

  // ------------------------------------------------------------
  // 管理员入口与数据范围
  // ------------------------------------------------------------
  function makeAdminLink(id, href, title, svg) {
    var link = document.createElement('a');
    link.id = id;
    link.className = 'icon-btn';
    link.href = href;
    link.title = title;
    link.setAttribute('aria-label', title);
    link.style.marginRight = '2px';
    link.innerHTML = svg;
    return link;
  }

  function injectScopeStyle() {
    if (document.getElementById('ownerScopeStyle')) return;
    var style = document.createElement('style');
    style.id = 'ownerScopeStyle';
    style.textContent =
      '#ownerScopeWrap{display:inline-flex;align-items:center;min-width:0}' +
      '#ownerScopeSelect{height:32px;max-width:116px;border:1px solid var(--border-2,#ddddf0);' +
      'border-radius:9px;background:var(--card,#ffffff);color:var(--text,#1f2136);' +
      'padding:0 6px;font-size:12px;font-family:inherit;cursor:pointer}' +
      '@media (max-width:640px){#ownerScopeSelect{max-width:78px;height:30px;padding:0 2px}}';
    document.head.appendChild(style);
  }

  function mountScopeSelect(isAdmin) {
    if (!isAdmin) return;
    var actions = document.querySelector('.topbar-actions');
    if (!actions || document.getElementById('ownerScopeSelect')) return;
    injectScopeStyle();

    var wrap = document.createElement('span');
    wrap.id = 'ownerScopeWrap';
    wrap.title = '数据范围：管理员可查看和管理全部用户，或指定某个用户';

    var sel = document.createElement('select');
    sel.id = 'ownerScopeSelect';
    sel.setAttribute('aria-label', '数据范围');

    function addOption(value, label) {
      var o = document.createElement('option');
      o.value = value;
      o.textContent = label;
      sel.appendChild(o);
    }
    addOption('', '我的数据');
    addOption('all', '全部用户');

    var cur = readScope();
    sel.value = cur;

    sel.addEventListener('change', function () {
      storageSet(SCOPE_KEY, sel.value);
      window.location.reload();
    });

    wrap.appendChild(sel);
    var anchor = document.getElementById('btnLogout') || document.getElementById('userAvatar');
    if (anchor && anchor.parentNode === actions) actions.insertBefore(wrap, anchor);
    else actions.appendChild(wrap);

    // 指定用户选项：管理员读取用户列表后补充
    fetch('/api/admin/users', { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (!j || !j.success || !j.data || !j.data.items) return;
        var selfId = j.data.me && j.data.me.id;
        j.data.items.forEach(function (u) {
          if (!u || !u.id || u.id === selfId) return;
          // 只列普通用户即可，其他管理员账号也可作为范围
          addOption(u.id, u.name + (u.role === 'admin' ? '（管理员）' : ''));
        });
        var stored = readScope();
        if (stored && stored !== 'all' && stored === selfId) {
          storageSet(SCOPE_KEY, '');
          sel.value = '';
          return;
        }
        sel.value = stored;
      })
      .catch(function () { /* 用户列表加载失败时仍可用「我的数据/全部用户」 */ });
  }

  function mountAdminEntry() {
    fetch('/api/auth/status', { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data) return;

        // 同一浏览器切换账号：清掉上一个账号的缓存，避免离线兜底时串数据
        var visitor = data.visitor || null;
        var name = visitor && typeof visitor.name === 'string' ? visitor.name.trim() : '';
        var id = name ? (name + '|' + (visitor.role || '')) : '';
        var prev = storageGet(IDENTITY_KEY);
        if (prev !== id) clearUserCaches();
        if (id) storageSet(IDENTITY_KEY, id);

        // 欢迎语与头像按服务端验证后的会话身份渲染
        renderIdentity(name, visitor && visitor.role);

        if (!data.isAdmin) return;

        var actions = document.querySelector('.topbar-actions');
        if (!actions) return;

        var anchor = document.getElementById('btnLogout') || document.getElementById('userAvatar');

        function insertBeforeAnchor(el) {
          if (anchor && anchor.parentNode === actions) actions.insertBefore(el, anchor);
          else actions.appendChild(el);
        }

        // 用户管理（仅管理员可见）
        if (!document.getElementById('btnUserManage')) {
          insertBeforeAnchor(makeAdminLink(
            'btnUserManage', '/admin/users', '用户管理',
            '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" ' +
            'stroke-linecap="round" stroke-linejoin="round">' +
            '<circle cx="9" cy="8" r="3.2"/><path d="M3.5 19c.6-3.2 2.8-5 5.5-5s4.9 1.8 5.5 5"/>' +
            '<path d="M16.5 8.5h4M18.5 6.5v4"/></svg>'
          ));
        }

        // 访问记录（仅管理员可见）
        if (!document.getElementById('btnVisitLogs')) {
          insertBeforeAnchor(makeAdminLink(
            'btnVisitLogs', '/admin/visits', '查看访问记录',
            '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" ' +
            'stroke-linecap="round" stroke-linejoin="round">' +
            '<path d="M4 5.5h16v14H4z"/><path d="M8 9h8M8 12.5h8M8 16h5"/></svg>'
          ));
        }

        // 数据范围（仅管理员可见）
        mountScopeSelect(true);
      })
      .catch(function () { /* 入口加载失败不影响原任务页面 */ });
  }

  if (location.pathname === '/' || location.pathname === '/index.html') {
    var daily = document.createElement('script');
    daily.src = '/hero-daily.js';
    document.head.appendChild(daily);

    var wallpaper = document.createElement('script');
    wallpaper.src = '/wallpaper.js';
    document.head.appendChild(wallpaper);
  }

  function mount() {
    mountLogout();
    mountAdminEntry();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount);
  } else {
    mount();
  }
})();
