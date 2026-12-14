/* ============================================================
 * 登录态前端配套（由 main.js 注入到首页）
 *   - 顶栏「退出登录」按钮
 *   - 接口返回 401 时自动跳回登录页
 *   - 加载首页每日文案脚本 hero-daily.js
 *   - 加载页面背景脚本 wallpaper.js（相册照片设为整站背景）
 * 注意：这里没有任何密码，密码校验全部在后端完成
 * ============================================================ */
(function () {
  'use strict';

  // ---------- 1. 顶栏增加退出登录按钮 ----------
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

  // ---------- 2. 接口 401 -> 回登录页 ----------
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

  // ---------- 3. 首页每日文案（问候 / 副标题 / 金句）----------
  if (location.pathname === '/' || location.pathname === '/index.html') {
    var daily = document.createElement('script');
    daily.src = '/hero-daily.js';
    document.head.appendChild(daily);

    // 页面背景：在相册里点一张照片就能换成整站背景
    var wallpaper = document.createElement('script');
    wallpaper.src = '/wallpaper.js';
    document.head.appendChild(wallpaper);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountLogout);
  } else {
    mountLogout();
  }
})();
