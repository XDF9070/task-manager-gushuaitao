/* ============================================================
 * 登录态前端配套（由 main.js 注入到首页）
 *   - 顶栏「退出登录」按钮
 *   - 管理员身份显示「访问记录」入口
 *   - 接口返回 401 时自动跳回登录页
 *   - 加载每日文案与页面背景脚本
 * 注意：密码、完整名册和管理密钥均不在前端出现。
 * ============================================================ */
(function () {
  'use strict';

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
        .then(function () { window.location.replace('/login'); });
    });

    var avatar = document.getElementById('userAvatar');
    if (avatar && avatar.parentNode === actions) {
      actions.insertBefore(btn, avatar);
    } else {
      actions.appendChild(btn);
    }
  }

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

  function mountAdminEntry() {
    fetch('/api/auth/status', { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data || !data.isAdmin) return;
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
      })
      .catch(function () { /* 入口加载失败不影响原任务页面 */ });
  }

  // 接口 401 -> 回登录页。
  var rawFetch = window.fetch;
  if (typeof rawFetch === 'function') {
    window.fetch = function () {
      return rawFetch.apply(this, arguments).then(function (res) {
        if (res && res.status === 401 && location.pathname !== '/login') {
          window.location.replace('/login');
        }
        return res;
      });
    };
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