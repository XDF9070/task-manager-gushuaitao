/* ============================================================
 * 页面背景 · 从「我的相册」里挑一张照片当整站背景
 * ------------------------------------------------------------
 * 独立文件，不改动 app.js / index.html / styles.css：
 *   · 相册瓦片 hover 多一个「设为背景」按钮
 *   · 照片查看器底部多一个「设为背景 / 取消背景」按钮
 *   · 相册页顶部 + 个性化设置里各有一个「恢复默认背景」入口
 *
 * 存储分两层：
 *   1. localStorage —— 立刻生效，不等网络
 *   2. Supabase user_settings 表（/api/user-settings）—— 换设备同步
 *      表没建时接口返回 NO_SETTINGS_MIGRATION，自动退回纯本地模式
 *
 * 照片在私有 bucket，地址默认 1 小时过期：这里每 45 分钟续签一次，
 * 切回标签页时也会补一次，避免背景突然变白。
 * ============================================================ */
(() => {
  'use strict';

  const LS_KEY = 'tm_app_bg';
  const API_SETTINGS = '/api/user-settings';
  const REFRESH_MS = 45 * 60 * 1000;

  let timer = null;
  let lastViewedId = null;
  let lastViewedName = '';
  let cloudState = 'unknown';   // unknown | ok | no-migration | error

  /* ---------- 本地存取 ---------- */
  function read() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      return obj && obj.id ? obj : null;
    } catch (_) { return null; }
  }

  function write(obj) {
    try {
      if (obj) localStorage.setItem(LS_KEY, JSON.stringify(obj));
      else localStorage.removeItem(LS_KEY);
    } catch (_) { /* 隐私模式下写不进去也不影响本次使用 */ }
  }

  /* ---------- 应用 / 撤销背景 ---------- */
  function applyBg(url) {
    const root = document.documentElement;
    if (url) {
      root.style.setProperty('--app-bg', `url("${url}")`);
      root.setAttribute('data-bg', 'album');
    } else {
      root.style.removeProperty('--app-bg');
      root.removeAttribute('data-bg');
    }
  }

  /* ---------- 轻提示（复用站点已有 toast 样式） ---------- */
  function toast(msg, type) {
    const wrap = document.getElementById('toastWrap');
    if (!wrap) return;
    const el = document.createElement('div');
    el.className = 'toast ' + (type || 'ok');
    el.innerHTML = '<svg class="icon"><use href="#i-check"/></svg><span></span>';
    el.querySelector('span').textContent = msg;
    wrap.appendChild(el);
    setTimeout(() => {
      el.classList.add('out');
      setTimeout(() => el.remove(), 220);
    }, 2600);
  }

  /* ---------- 后端签一次短时地址 ---------- */
  function sign(id) {
    return fetch('/api/photos/sign', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ ids: [id] })
    })
      .then((r) => r.json().catch(() => ({})))
      .then((json) => {
        const first = (json && json.data && json.data[0]) || null;
        return first && first.url ? first.url : null;
      })
      .catch(() => null);
  }

  /* ---------- 云端同步 ---------- */
  function cloudFetch(method, body) {
    const opt = { method, credentials: 'same-origin' };
    if (body !== undefined) {
      opt.headers = { 'Content-Type': 'application/json' };
      opt.body = JSON.stringify(body);
    }
    const url = method === 'DELETE' ? API_SETTINGS + '/background' : API_SETTINGS;
    return fetch(url, opt)
      .then((r) => r.json().catch(() => ({})).then((json) => ({ ok: r.ok, json: json || {} })))
      .catch(() => ({ ok: false, json: {} }));
  }

  function pushBackground(id) {
    return cloudFetch('PUT', { background: { photoId: String(id) } }).then(({ ok, json }) => {
      if (ok && json.success) { cloudState = 'ok'; return true; }
      if (json && json.code === 'NO_SETTINGS_MIGRATION') { cloudState = 'no-migration'; return false; }
      cloudState = 'error';
      toast('云端同步失败，已在本机生效', 'warn');
      return false;
    });
  }

  function clearCloudBackground() {
    return cloudFetch('DELETE').then(({ ok }) => {
      if (ok) cloudState = 'ok';
      return ok;
    });
  }

  /* 进页面时对齐一次：云端有就以云端为准，云端空而本机有就把本机推上去 */
  function syncFromServer() {
    return cloudFetch('GET').then(({ ok, json }) => {
      if (!ok || !json || json.success === false) {
        if (json && json.code === 'NO_SETTINGS_MIGRATION') cloudState = 'no-migration';
        return;
      }
      const bg = json.data && json.data.background;
      const cur = read();

      if (bg && bg.photoId) {
        const same = cur && String(cur.id) === String(bg.photoId);
        if (!same) {
          if (bg.url) applyBg(bg.url);
          write({ id: String(bg.photoId), name: bg.name || '相册照片', lastUrl: bg.url || '' });
          schedule();
          syncUI();
          updateViewerBtn();
          if (!bg.url) refreshNow();
        } else if (bg.url && cur.lastUrl !== bg.url) {
          applyBg(bg.url);
          write({ id: cur.id, name: bg.name || cur.name, lastUrl: bg.url });
        }
        cloudState = 'ok';
      } else if (cur) {
        pushBackground(cur.id);   // 首次启用：把本机这份推上云端
      } else {
        cloudState = 'ok';
      }
    });
  }

  /* ---------- 设置 / 取消 ---------- */
  function setBackground(id, name, url) {
    if (!id) { toast('没找到这张照片的编号，请刷新页面后重试', 'warn'); return; }
    const use = (u) => {
      if (!u) { toast('这张照片的地址暂时拿不到，请稍后重试', 'err'); return; }
      applyBg(u);
      write({ id: String(id), name: name || '相册照片', lastUrl: u });
      schedule();
      syncUI();
      updateViewerBtn();
      toast(`已把「${name || '照片'}」设为页面背景`);
      pushBackground(id);
    };
    if (url) use(url);
    else sign(id).then(use);
  }

  function clearBackground(silent) {
    if (!read()) {
      if (!silent) toast('当前就是默认背景', 'warn');
      return;
    }
    write(null);
    applyBg(null);
    if (timer) { clearInterval(timer); timer = null; }
    syncUI();
    updateViewerBtn();
    if (!silent) toast('已恢复默认背景');
    clearCloudBackground();
  }

  /* ---------- 地址续期 ---------- */
  function refreshNow() {
    const cur = read();
    if (!cur || !cur.id) return;
    sign(cur.id).then((u) => {
      if (!u) return;
      applyBg(u);
      const now = read();
      if (now && String(now.id) === String(cur.id) && now.lastUrl !== u) {
        write({ id: now.id, name: now.name, lastUrl: u });
      }
    });
  }

  function schedule() {
    if (timer) clearInterval(timer);
    timer = setInterval(refreshNow, REFRESH_MS);
  }

  function restore() {
    const cur = read();
    if (!cur || !cur.id) { syncUI(); updateViewerBtn(); return; }
    if (cur.lastUrl) applyBg(cur.lastUrl);   // 先用缓存地址立刻铺上，避免白闪
    schedule();
    refreshNow();
    syncUI();
    updateViewerBtn();
  }

  /* ---------- 界面同步 ---------- */
  function syncUI() {
    const cur = read();
    const curId = cur ? String(cur.id) : '';

    document.querySelectorAll('.album-tile').forEach((tile) => {
      const on = curId && tile.getAttribute('data-photo-id') === curId;
      tile.toggleAttribute('data-bg-active', !!on);
      const badge = tile.querySelector('.wp-badge');
      if (on && !badge) {
        const b = document.createElement('span');
        b.className = 'wp-badge';
        b.textContent = '页面背景';
        tile.appendChild(b);
      } else if (!on && badge) {
        badge.remove();
      }
    });

    const st = document.getElementById('wpStatus');
    if (st) st.textContent = cur ? `当前：${cur.name || '相册照片'}` : '当前：默认壁纸';
  }

  function viewerId() {
    if (lastViewedId) return lastViewedId;
    const img = document.getElementById('albumViewerImg');
    const src = img && img.getAttribute('src');
    if (!src) return null;
    for (const el of document.querySelectorAll('[data-photo-id] img')) {
      if (el.src === src) return el.closest('[data-photo-id]').getAttribute('data-photo-id');
    }
    return null;
  }

  function updateViewerBtn() {
    const btn = document.getElementById('wpViewerBtn');
    if (!btn) return;
    const cur = read();
    const id = viewerId();
    const isCur = !!(cur && id && String(cur.id) === String(id));
    const label = btn.querySelector('span');
    if (label) label.textContent = isCur ? '取消背景' : '设为背景';
    btn.title = isCur ? '这张照片正在作为页面背景' : '把这张照片设为整站背景';
  }

  /* ---------- 往页面里补按钮 ---------- */
  function patchTile(tile) {
    const acts = tile.querySelector('.album-tile-acts');
    if (!acts || acts.querySelector('[data-photo-act="bg"]')) return;
    const btn = document.createElement('button');
    btn.className = 'album-tile-btn';
    btn.type = 'button';
    btn.setAttribute('data-photo-act', 'bg');
    btn.setAttribute('aria-label', '设为背景');
    btn.title = '设为背景';
    btn.innerHTML = '<svg class="icon"><use href="#i-photo"/></svg>';
    acts.insertBefore(btn, acts.firstChild);
  }

  function injectHero() {
    const acts = document.querySelector('.album-hero-acts');
    if (!acts || document.getElementById('wpHeroBtn')) return;
    const btn = document.createElement('button');
    btn.id = 'wpHeroBtn';
    btn.type = 'button';
    btn.className = 'btn-secondary';
    btn.title = '恢复默认页面背景';
    btn.innerHTML = '<svg class="icon"><use href="#i-reset"/></svg><span>默认背景</span>';
    btn.addEventListener('click', () => clearBackground());
    acts.insertBefore(btn, acts.firstChild);
  }

  function injectViewer() {
    const acts = document.querySelector('.album-viewer-acts');
    if (!acts || document.getElementById('wpViewerBtn')) return;
    const btn = document.createElement('button');
    btn.id = 'wpViewerBtn';
    btn.type = 'button';
    btn.className = 'btn-secondary btn-sm';
    btn.innerHTML = '<svg class="icon"><use href="#i-photo"/></svg><span>设为背景</span>';
    btn.addEventListener('click', () => {
      const id = viewerId();
      const cur = read();
      if (cur && id && String(cur.id) === String(id)) { clearBackground(); return; }
      const img = document.getElementById('albumViewerImg');
      const nameEl = document.getElementById('albumViewerName');
      setBackground(
        id,
        lastViewedName || (nameEl && nameEl.textContent) || '相册照片',
        img && img.getAttribute('src')
      );
    });
    acts.insertBefore(btn, acts.firstChild);
  }

  function injectSettings() {
    const head = document.querySelector('#viewSettings .card .card-head');
    if (!head || document.getElementById('wpRow')) return;
    const row = document.createElement('div');
    row.className = 'setting-row';
    row.id = 'wpRow';
    row.innerHTML =
      '<div class="setting-info"><b>页面背景</b><p id="wpStatus">当前：默认壁纸</p></div>' +
      '<div class="wp-acts">' +
        '<button class="btn-secondary btn-sm" type="button" id="wpPick"><svg class="icon"><use href="#i-photo"/></svg><span>从相册选</span></button>' +
        '<button class="btn-secondary btn-sm" type="button" id="wpReset"><svg class="icon"><use href="#i-reset"/></svg><span>默认</span></button>' +
      '</div>';
    head.parentElement.appendChild(row);
    row.querySelector('#wpPick').addEventListener('click', () => {
      const nav = document.querySelector('.nav-item[data-nav="album"]');
      if (nav) nav.click();
    });
    row.querySelector('#wpReset').addEventListener('click', () => clearBackground());
  }

  /* ---------- 观察相册渲染 ---------- */
  function observe() {
    const grid = document.getElementById('albumGrid');
    if (!grid) return;
    const run = () => {
      grid.querySelectorAll('.album-tile').forEach(patchTile);
      syncUI();
    };
    new MutationObserver(run).observe(grid, { childList: true, subtree: true });
    run();

    const recent = document.getElementById('albumRecent');
    if (recent) new MutationObserver(syncUI).observe(recent, { childList: true, subtree: true });

    const viewer = document.getElementById('albumViewer');
    if (viewer) new MutationObserver(updateViewerBtn).observe(viewer, { attributes: true, attributeFilter: ['hidden'] });
  }

  /* ---------- 事件：记录当前查看的照片 + 拦截「设为背景」 ---------- */
  function onCaptureClick(e) {
    const t = e.target;
    if (!t || !t.closest) return;

    const holder = t.closest('[data-photo-id]');
    if (holder) {
      lastViewedId = holder.getAttribute('data-photo-id');
      const b = holder.querySelector('.album-tile-meta b, b');
      lastViewedName = b ? (b.textContent || '').trim() : '';
    }

    const bgBtn = t.closest('[data-photo-act="bg"]');
    if (!bgBtn) return;
    e.preventDefault();
    e.stopPropagation();
    const tile = bgBtn.closest('[data-photo-id]');
    if (!tile) return;
    const img = tile.querySelector('img');
    const nameEl = tile.querySelector('.album-tile-meta b');
    setBackground(
      tile.getAttribute('data-photo-id'),
      nameEl ? (nameEl.textContent || '').trim() : '相册照片',
      img && img.getAttribute('src')
    );
  }

  function onCaptureKey(e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const t = e.target;
    if (!t || !t.closest) return;
    const holder = t.closest('[data-photo-id]');
    if (!holder) return;
    lastViewedId = holder.getAttribute('data-photo-id');
    const b = holder.querySelector('b');
    lastViewedName = b ? (b.textContent || '').trim() : '';
  }

  /* ---------- 样式（只补必要的几条） ---------- */
  function injectStyle() {
    if (document.getElementById('wpStyle')) return;
    const style = document.createElement('style');
    style.id = 'wpStyle';
    style.textContent = `
      .album-tile { position: relative; }
      .album-tile[data-bg-active] { outline: 2px solid #6366f1; outline-offset: -2px; }
      .wp-badge {
        position: absolute; left: 8px; top: 8px; z-index: 3;
        padding: 2px 9px; border-radius: 999px;
        font-size: 11px; line-height: 18px; font-weight: 600; color: #fff;
        background: linear-gradient(135deg, #6366f1, #8b5cf6);
        box-shadow: 0 6px 14px -6px rgba(99, 102, 241, .95);
        pointer-events: none;
      }
      .wp-acts { display: flex; gap: 8px; flex-wrap: wrap; }
      /* 用户自己的照片：居中铺满，遮罩比默认壁纸更淡一些，图才能看清 */
      html[data-bg="album"] body::before {
        background-position: center center, center center;
        background-image:
          linear-gradient(180deg, rgba(255, 255, 255, .14) 0%, rgba(247, 247, 252, .28) 55%, rgba(247, 247, 252, .34) 100%),
          var(--app-bg);
      }
      html[data-bg="album"][data-theme="dark"] body::before {
        background-image:
          linear-gradient(180deg, rgba(18, 16, 32, .55) 0%, rgba(13, 11, 22, .70) 58%, rgba(13, 11, 22, .76) 100%),
          var(--app-bg);
      }
    `;
    document.head.appendChild(style);
  }

  /* ---------- 启动 ---------- */
  function boot() {
    injectStyle();
    injectHero();
    injectViewer();
    injectSettings();
    observe();
    document.addEventListener('click', onCaptureClick, true);
    document.addEventListener('keydown', onCaptureKey, true);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshNow(); });
    restore();          // 本地先上，保证首屏就有背景
    syncFromServer();   // 再和云端对一次
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();