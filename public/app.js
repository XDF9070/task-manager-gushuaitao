/* ============================================================
   智能任务管理系统 V3.0 · 前端逻辑
   ------------------------------------------------------------
   视图：首页 / 今日任务 / 日历中心 / 全部任务（列表 + 看板）
        我的计划 / 专注中心 / 数据分析 / 分类管理 / 系统设置 / AI 助手
   所有数据来自后端 API（Supabase），前端不做假数据
   ============================================================ */

(() => {
  'use strict';

  // ============================================================
  // 常量
  // ============================================================
  const API = {
    tasks: '/api/tasks',
    categories: '/api/categories',
    meta: '/api/meta',
    pomodoro: '/api/pomodoro',
    pomStats: '/api/pomodoro/stats',
    heatmap: '/api/stats/heatmap',
    overview: '/api/stats/overview',
    reviewWeekly: '/api/review/weekly',
    reviewAi: '/api/review/weekly/ai',
    export: '/api/export',
    import: '/api/import',
    aiStatus: '/api/ai/status',
    aiChat: '/api/ai/chat',
    aiPlan: '/api/ai/plan',
    albums: '/api/albums',
    photos: '/api/photos',
    photoSign: '/api/photos/sign',
    body: '/api/body-measurements'
  };

  const LS = {
    theme: 'tm_theme',
    remind: 'tm_remind',
    pageSize: 'tm_pageSize',
    cache: 'tm_cache',
    lastRemind: 'tm_lastRemind',
    pomFocus: 'tm_pom_focus',
    pomShort: 'tm_pom_short',
    pomLong: 'tm_pom_long',
    pomState: 'tm_pom_state',
    pomTask: 'tm_pom_task',
    taskMode: 'tm_task_mode',
    view: 'tm_view',
    albumFilter: 'tm_album_filter',
    albumSort: 'tm_album_sort',
    bmRange: 'tm_bm_range',
    bmMetric: 'tm_bm_metric'
  };

  const FALLBACK_CATS = [
    { name: '学习', color: '#3b82f6' },
    { name: '工作', color: '#8b5cf6' },
    { name: '健身', color: '#10b981' },
    { name: '生活', color: '#f59e0b' }
  ];

  const PRI_RANK = { '高': 0, '中': 1, '低': 2 };
  const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const WEEK_SHORT = ['日', '一', '二', '三', '四', '五', '六'];
  // 日历统一按周一起始，和首页迷你日历保持一致
  const WEEK_MON = ['一', '二', '三', '四', '五', '六', '日'];
  const REPEAT_LABEL = { none: '', daily: '每天', weekly: '每周', monthly: '每月' };
  const STATUS_LABEL = { todo: '待办', doing: '进行中', done: '已完成' };

  const VIEW_TITLES = {
    dashboard: '首页',
    today: '今日任务',
    calendar: '日历视图',
    tasks: '任务管理',
    kanban: '看板视图',
    plan: '我的计划',
    pomodoro: '番茄钟',
    analytics: '数据分析',
    categories: '分类管理',
    album: '我的相册',
    body: '身体数据',
    fitness: '健身中心',
    buddy: '伴学空间',
    settings: '个性化设置',
    ai: 'AI 任务助手'
  };

  // ============================================================
  // 状态
  // ============================================================
  const state = {
    tasks: [],
    categories: FALLBACK_CATS.slice(),
    meta: { features: {} },
    heat: null,
    pomStats: { today: 0, total: 0, minutesToday: 0, daily: [] },
    aiInfo: { configured: false },
    aiPlan: null,        // AI 拆解出的任务清单（待确认写入）
    aiPlanBusy: false,   // 防重复点击：生成中 / 写入中
    lastUserMsg: '',     // 最近一次用户输入，供「拆成任务」复用
    // 每周复盘（第 4 步）：数据由服务端 /api/review/weekly 聚合，前端只负责渲染与周切换
    review: {
      week: null,        // 当前查看的周期锚点（YYYY-MM-DD，空 = 本周）
      data: null,
      loading: false,
      error: null,
      seq: 0,            // 请求序号：只接受最后一次请求的结果
      fetchedAt: 0,
      ai: { busy: false, reply: '', error: '', week: '' }
    },
    view: 'dashboard',
    dashTab: 'all',
    dashRange: 7,
    miniCalDate: new Date(),
    tab: 'all',
    cat: '全部',
    search: '',
    sort: 'due',
    page: 1,
    pageSize: Number(localStorage.getItem(LS.pageSize)) || 10,
    theme: localStorage.getItem(LS.theme) || 'light',
    remind: localStorage.getItem(LS.remind) !== '0',
    taskMode: localStorage.getItem(LS.taskMode) || 'list',
    album: {
      loaded: false,
      loading: false,
      albumList: [],
      photos: [],
      total: 0,
      albumCount: 0,
      filter: localStorage.getItem(LS.albumFilter) || '全部',
      sort: localStorage.getItem(LS.albumSort) || 'desc',
      maxMB: 8,
      bucket: 'photos',
      storageReady: null,
      error: null,
      retriedSign: false,
      viewerId: null,
      editingId: null
    },
    body: {
      loaded: false,
      loading: false,
      records: [],
      latest: null,
      range: localStorage.getItem(LS.bmRange) || '30',
      metric: localStorage.getItem(LS.bmMetric) || 'weight_kg',
      dateFilter: '',
      sheetOpen: false,
      editingId: null,
      submitting: false,
      error: null
    },
    planTab: 'upcoming',
    calDate: new Date(),
    calView: 'month',
    editingId: null,
    detailTaskId: null,
    offline: false,
    pom: {
      mode: 'focus',
      running: false,
      seconds: 25 * 60,
      totalSeconds: 25 * 60,
      timer: null,
      endsAt: null,       // 运行中：结束时间戳（毫秒）
      remainMs: 25 * 60 * 1000, // 暂停中：剩余毫秒
      sessionId: null,
      completing: false,
      ticks: 0,
      taskId: null,       // 本次专注绑定的任务（null = 自由专注）
      taskTitle: ''
    },
    // 存储健康度（用于把“刷新即丢”从静默失败变成可诊断提示）
    pomStoreWarned: false,
    pomStoreDead: false,
    pomStorageCleared: false,
    pomNavType: null
  };

  // ============================================================
  // 基础工具
  // ============================================================
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const icon = (name) => `<svg class="icon"><use href="#i-${name}"/></svg>`;
  const pad = (n) => String(n).padStart(2, '0');

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  const todayStr = () => {
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const dayStr = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  // 后端返回的是 UTC 时间戳，必须按浏览器本地时区换算成自然日
  const isoDay = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    return isNaN(d.getTime()) ? '' : dayStr(d);
  };

  function addDays(dateStr, n) {
    const d = new Date(dateStr + 'T00:00:00');
    d.setDate(d.getDate() + n);
    return dayStr(d);
  }

  function fmtDate(dateStr) {
    if (!dateStr) return '';
    const [y, m, d] = dateStr.split('-').map(Number);
    return `${y}年${m}月${d}日`;
  }

  function dueLabel(t) {
    if (!t.due_date) return '无截止日期';
    const today = todayStr();
    if (t.due_date === today) return '今天';
    if (t.due_date === addDays(today, 1)) return '明天';
    if (t.due_date === addDays(today, -1)) return '昨天';
    const [, m, d] = t.due_date.split('-');
    return `${Number(m)}月${Number(d)}日`;
  }

  const isRecurring = (t) => !!(t.repeat_type && t.repeat_type !== 'none');
  // 已逾期只算一次性任务：重复任务按周期打卡，不再堆到逾期区
  const isOverdue = (t) => !t.completed && !isRecurring(t) && !!t.due_date && t.due_date < todayStr();
  // 今日待打卡：未完成、重复任务、截止日 <= 今天（逾期后按今天这一周期显示）
  const isRecurringDue = (t) => !t.completed && isRecurring(t) && !!t.due_date && t.due_date <= todayStr();
  const isToday = (t) => t.due_date === todayStr();
  // 今天需要处理的未完成任务：今天到期的一次性任务 + 今天待打卡的重复任务
  const isTodayActive = (t) => !t.completed && (isToday(t) || isRecurringDue(t));

  function relTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    const diff = Date.now() - d.getTime();
    const min = Math.floor(diff / 60000);
    if (min < 1) return '刚刚';
    if (min < 60) return `${min} 分钟前`;
    if (min < 1440) return `${Math.floor(min / 60)} 小时前`;
    if (min < 10080) return `${Math.floor(min / 1440)} 天前`;
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  }

  // ============================================================
  // Toast
  // ============================================================
  function toast(msg, type = 'ok') {
    const wrap = $('#toastWrap');
    if (!wrap) return;
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    const ic = type === 'err' ? 'alert' : type === 'warn' ? 'alert' : 'check';
    el.innerHTML = `${icon(ic)}<span>${esc(msg)}</span>`;
    wrap.appendChild(el);
    setTimeout(() => {
      el.classList.add('out');
      setTimeout(() => el.remove(), 220);
    }, 2600);
  }

  // ============================================================
  // API
  // ============================================================
  async function api(url, options) {
    const res = await fetch(url, options);
    let json = null;
    try { json = await res.json(); } catch (_) {}
    if (!res.ok || !json || json.success === false) {
      const err = new Error((json && json.message) || `请求失败（HTTP ${res.status}）`);
      err.code = json && json.code;
      err.status = res.status;
      throw err;
    }
    return json;
  }

  const postJSON = (url, body) => api(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const patchJSON = (url, body) => api(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  // ============================================================
  // 数据加载
  // ============================================================
  function normalizeTask(t) {
    return {
      id: t.id,
      title: t.title || '',
      priority: t.priority || '中',
      category: t.category || null,
      completed: !!t.completed,
      status: t.status || (t.completed ? 'done' : 'todo'),
      due_date: t.due_date || null,
      created_at: t.created_at || null,
      completed_at: t.completed_at || null,
      repeat_type: t.repeat_type || 'none',
      repeat_until: t.repeat_until || null,
      series_id: t.series_id || null,
      subtask_total: t.subtask_total || 0,
      subtask_done: t.subtask_done || 0,
      progress: t.progress || 0
    };
  }

  async function loadTasks(silent = false) {
    try {
      const json = await api(API.tasks);
      state.tasks = (json.data || []).map(normalizeTask);
      state.offline = false;
      localStorage.setItem(LS.cache, JSON.stringify(state.tasks));
      syncPomTaskBinding();
      if (!silent) renderCurrentView();
    } catch (err) {
      // 断网时用本地缓存兜底显示，但明确告知
      const cache = localStorage.getItem(LS.cache);
      if (cache) {
        try {
          state.tasks = JSON.parse(cache).map(normalizeTask);
          state.offline = true;
          renderPomTask();
          if (!silent) renderCurrentView();
          toast('网络异常，当前显示本地缓存', 'warn');
          return;
        } catch (_) {}
      }
      if (!silent) toast('加载失败：' + err.message, 'err');
    }
  }

  async function loadCategories() {
    try {
      const json = await api(API.categories);
      state.categories = (json.data && json.data.length ? json.data : FALLBACK_CATS)
        .map((c) => ({ id: c.id, name: c.name, color: c.color || '#6366f1' }));
    } catch (_) {
      state.categories = FALLBACK_CATS.slice();
    }
  }

  async function loadMeta() {
    try {
      const json = await api(API.meta);
      state.meta = json;
      if (json.categories && json.categories.length) {
        // 后端返回的是名称列表，颜色沿用已有配置
        const map = new Map(state.categories.map((c) => [c.name, c.color]));
        state.categories = json.categories.map((n) => ({ name: n, color: map.get(n) || '#6366f1' }));
      }
    } catch (_) {}
  }

  async function loadPomodoroStats() {
    try {
      const json = await api(API.pomStats + '?days=30');
      state.pomStats = json.data || state.pomStats;
    } catch (_) {}
    renderPomodoroStats();
  }

  async function loadHeatmap() {
    try {
      const json = await api(`${API.heatmap}?year=${new Date().getFullYear()}`);
      state.heat = json.data;
    } catch (_) {
      state.heat = null;
    }
  }

  // ============================================================
  // 筛选 / 排序 / 统计
  // ============================================================
  function catColor(name) {
    const c = state.categories.find((x) => x.name === name);
    return c ? c.color : '#94a3b8';
  }

  function byTab(list, tab) {
    switch (tab) {
      case 'today': return list.filter(isToday);
      case 'pending': return list.filter((t) => !t.completed);
      case 'done': return list.filter((t) => t.completed);
      case 'overdue': return list.filter(isOverdue);
      default: return list;
    }
  }

  function sortTasks(list) {
    const arr = list.slice();
    const noDue = '9999-12-31';
    switch (state.sort) {
      case 'priority':
        arr.sort((a, b) => (PRI_RANK[a.priority] ?? 9) - (PRI_RANK[b.priority] ?? 9)
          || (a.due_date || noDue).localeCompare(b.due_date || noDue));
        break;
      case 'created':
        arr.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
        break;
      case 'title':
        arr.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'));
        break;
      default:
        arr.sort((a, b) => (a.due_date || noDue).localeCompare(b.due_date || noDue)
          || (PRI_RANK[a.priority] ?? 9) - (PRI_RANK[b.priority] ?? 9));
    }
    return arr;
  }

  function catFiltered() {
    if (state.cat === '全部') return state.tasks;
    if (state.cat === '未分类') return state.tasks.filter((t) => !t.category);
    return state.tasks.filter((t) => t.category === state.cat);
  }

  function visibleTasks() {
    let list = catFiltered();
    const kw = state.search.trim().toLowerCase();
    if (kw) list = list.filter((t) => t.title.toLowerCase().includes(kw));
    return sortTasks(byTab(list, state.tab));
  }

  function stats() {
    const all = state.tasks;
    const total = all.length;
    const done = all.filter((t) => t.completed).length;
    const today = todayStr();
    return {
      total,
      done,
      pending: total - done,
      rate: total ? Math.round((done / total) * 100) : 0,
      doneToday: all.filter((t) => t.completed && isoDay(t.completed_at || t.created_at) === today).length,
      createdToday: all.filter((t) => isoDay(t.created_at) === today).length,
      overdue: all.filter(isOverdue).length,
      todayTasks: all.filter(isTodayActive).length
    };
  }

  // ============================================================
  // 我的相册
  //   设计要点：
  //   · 按需加载：进入相册页才请求，不拖慢整个应用启动
  //   · 图片永远是后端签发的短时 signed URL；过期后自动换一次
  //   · 上传前先做前端校验（类型/大小/文件名），后端还会再校验一次
  // ============================================================
  const ALBUM_ALL = '全部';
  const ALBUM_DEFAULT_MB = 8;
  const ALBUM_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
  const ALBUM_EXT_RE = /\.(jpe?g|png|webp)$/i;

  function albumSelected() {
    return state.album.filter || ALBUM_ALL;
  }

  function albumQuery(extra) {
    const f = albumSelected();
    const parts = [`sort=${state.album.sort === 'asc' ? 'asc' : 'desc'}`];
    if (f && f !== ALBUM_ALL) parts.push(`album=${encodeURIComponent(f)}`);
    if (extra) parts.push(extra);
    return parts.join('&');
  }

  async function loadAlbumData(force = false) {
    const a = state.album;
    if (a.loading) return;
    a.loading = true;
    a.error = null;
    if (!a.loaded) renderAlbumLoading(true);
    try {
      const [albums, photos] = await Promise.all([
        api(API.albums),
        api(`${API.photos}?${albumQuery()}`)
      ]);
      a.albumList = albums.data || [];
      a.total = Number(albums.total) || 0;
      a.albumCount = Number(albums.albumCount) || a.albumList.length;
      a.maxMB = Number(albums.maxMB) || ALBUM_DEFAULT_MB;
      a.bucket = albums.bucket || 'photos';
      a.photos = photos.data || [];
      a.storageReady = photos.storageReady;
      a.loaded = true;
      a.retriedSign = false;
      // 有记录但一张都签不出地址 → 基本是 bucket 没建好
      if (a.storageReady === false && !a.retriedSign) {
        a.retriedSign = true;
        setTimeout(() => resignAlbumPhotos(a.photos.map((p) => p.id)), 60);
      }
    } catch (err) {
      a.error = err;
      a.photos = [];
      a.loaded = true;
    } finally {
      a.loading = false;
      renderAlbumLoading(false);
      renderAlbum();
    }
  }

  /* 只重建照片列表（切分类/换排序时用，省掉一次相册列表请求） */
  async function loadAlbumPhotos() {
    const a = state.album;
    if (a.loading) return;
    a.loading = true;
    renderAlbumLoading(true);
    try {
      const photos = await api(`${API.photos}?${albumQuery()}`);
      a.photos = photos.data || [];
      a.storageReady = photos.storageReady;
      a.error = null;
    } catch (err) {
      a.error = err;
      a.photos = [];
    } finally {
      a.loading = false;
      renderAlbumLoading(false);
      renderAlbum();
    }
  }

  /* 签名地址过期（默认 1 小时）→ 批量换新的 */
  async function resignAlbumPhotos(ids) {
    if (!ids || !ids.length) return;
    try {
      const r = await postJSON(API.photoSign, { ids: ids.slice(0, 100) });
      const map = new Map((r.data || []).map((x) => [String(x.id), x.url]));
      state.album.photos.forEach((p) => { const u = map.get(String(p.id)); if (u) p.url = u; });
      renderAlbumGrid();
    } catch (_) {}
  }

  function renderAlbum() {
    const a = state.album;
    if (!a.loaded) return;

    // ---- 统计 ----
    const totalEl = $('#albumPhotoCount');
    if (totalEl) totalEl.textContent = String(a.total || 0);
    const cntEl = $('#albumCount');
    if (cntEl) cntEl.textContent = String(a.albumCount || 0);

    const latest = (a.photos.length ? a.photos : [])
      .slice()
      .sort((x, y) => new Date(y.createdAt).getTime() - new Date(x.createdAt).getTime())[0];
    const latestEl = $('#albumLatest');
    if (latestEl) latestEl.textContent = latest ? relTime(latest.createdAt) : '—';

    // ---- 提示条 ----
    const banner = $('#albumBanner');
    const bText = $('#albumBannerText');
    let msg = '';
    if (a.error) {
      if (a.error.code === 'NO_ALBUM_MIGRATION') {
        msg = '⚠️ 数据库还没有相册表：请在 Supabase SQL Editor 执行 supabase/migration-v4-album.sql，然后刷新本页。';
      } else if (a.error.code === 'ALBUM_BUCKET_MISSING') {
        msg = `⚠️ Storage 里还没有私有 bucket「${a.bucket || 'photos'}」：执行同一份 SQL 会自动创建，之后即可上传。`;
      } else {
        msg = '⚠️ 相册加载失败：' + a.error.message;
      }
    } else if (a.storageReady === false) {
      msg = '⚠️ 照片记录在，但预览地址签名失败：请确认 Storage bucket 已创建且服务端用的是 service_role key。';
    }
    if (banner && bText) {
      bText.textContent = msg;
      banner.hidden = !msg;
    }

    // ---- 分类筛选 ----
    const chips = $('#albumChips');
    if (chips) {
      const list = [{ name: ALBUM_ALL, count: a.total || 0 }].concat(
        (a.albumList || []).map((x) => ({ name: x.name, count: x.count || 0 }))
      );
      chips.innerHTML = list.map((x) => {
        const on = albumSelected() === x.name ? ' active' : '';
        return `<button class="album-chip${on}" data-album-chip="${esc(x.name)}">${esc(x.name)}<i>${x.count}</i></button>`;
      }).join('');
    }

    const titleEl = $('#albumGridTitle');
    if (titleEl) titleEl.textContent = albumSelected() === ALBUM_ALL ? '全部照片' : albumSelected();

    renderAlbumGrid();
    renderAlbumRecent();
  }

  function renderAlbumLoading(on) {
    const el = $('#albumLoading');
    if (el) el.hidden = !on;
  }

  function renderAlbumGrid() {
    const a = state.album;
    const grid = $('#albumGrid');
    const empty = $('#albumEmpty');
    if (!grid) return;

    if (!a.photos.length) {
      grid.innerHTML = '';
      if (empty) empty.hidden = false;
      return;
    }
    if (empty) empty.hidden = true;

    grid.innerHTML = a.photos.map((p) => {
      const meta = [p.albumName, relTime(p.createdAt)].filter(Boolean).join(' · ');
      const media = p.url
        ? `<img src="${esc(p.url)}" alt="${esc(p.name)}" loading="lazy" data-photo-src="${esc(p.id)}">`
        : `<div class="album-tile-fallback">预览地址不可用<br>点开可重试</div>`;
      return `
        <article class="album-tile" data-photo-id="${esc(p.id)}" tabindex="0">
          ${media}
          <div class="album-tile-acts">
            <button class="album-tile-btn" data-photo-act="edit" aria-label="编辑">${icon('edit')}</button>
            <button class="album-tile-btn danger" data-photo-act="del" aria-label="删除">${icon('trash')}</button>
          </div>
          <div class="album-tile-meta">
            <b>${esc(p.name)}</b>
            <span>${esc(meta)}</span>
          </div>
        </article>`;
    }).join('');

    // 图片加载失败（多半是签名过期）→ 换一次地址
    $$('img[data-photo-src]', grid).forEach((img) => {
      img.addEventListener('error', () => {
        const ids = Array.from(new Set($$('img[data-photo-src]', grid)
          .filter((x) => !x.dataset.retried)
          .map((x) => x.dataset.photoSrc)));
        if (!ids.length) return;
        $$('img[data-photo-src]', grid).forEach((x) => { x.dataset.retried = '1'; });
        resignAlbumPhotos(ids);
      }, { once: true });
    });
  }

  function renderAlbumRecent() {
    const a = state.album;
    const card = $('#albumRecentCard');
    const box = $('#albumRecent');
    if (!card || !box) return;

    const recent = a.photos.slice()
      .sort((x, y) => new Date(y.createdAt).getTime() - new Date(x.createdAt).getTime())
      .slice(0, 10);

    if (!recent.length) { card.hidden = true; box.innerHTML = ''; return; }
    card.hidden = false;

    const hint = $('#albumRecentHint');
    if (hint) hint.textContent = `最近 ${recent.length} 张`;

    box.innerHTML = recent.map((p) => `
      <div class="album-recent-item" data-photo-id="${esc(p.id)}">
        ${p.url ? `<img src="${esc(p.url)}" alt="${esc(p.name)}" loading="lazy">` : '<span style="display:block;height:96px;border:1px dashed var(--border-2);border-radius:10px"></span>'}
        <span>${esc(p.name)}</span>
      </div>`).join('');
  }

  function albumById(id) {
    return state.album.photos.find((p) => String(p.id) === String(id)) || null;
  }

  // ---------- 查看器 ----------
  function openAlbumViewer(id) {
    const p = albumById(id);
    if (!p) return;
    state.album.viewerId = p.id;
    const img = $('#albumViewerImg');
    if (img) {
      img.src = p.url || '';
      img.alt = p.name || '照片';
    }
    const nameEl = $('#albumViewerName');
    if (nameEl) nameEl.textContent = p.name;
    const metaEl = $('#albumViewerMeta');
    if (metaEl) {
      const kb = p.size ? (p.size >= 1024 * 1024 ? `${(p.size / 1024 / 1024).toFixed(1)} MB` : `${Math.round(p.size / 1024)} KB`) : '';
      metaEl.textContent = [p.albumName, kb, relTime(p.createdAt)].filter(Boolean).join(' · ');
    }
    const descEl = $('#albumViewerDesc');
    if (descEl) {
      descEl.textContent = p.description || '';
      descEl.hidden = !p.description;
    }
    const box = $('#albumViewer');
    if (box) box.hidden = false;
  }

  function closeAlbumViewer() {
    const box = $('#albumViewer');
    if (box) box.hidden = true;
    state.album.viewerId = null;
  }

  // ---------- 新建相册 ----------
  function openAlbumNew() {
    const input = $('#albumNewName');
    if (input) input.value = '';
    const m = $('#albumNewModal');
    if (m) m.hidden = false;
    if (input) setTimeout(() => input.focus(), 50);
  }
  function closeAlbumNew() {
    const m = $('#albumNewModal');
    if (m) m.hidden = true;
  }
  async function createAlbum() {
    const input = $('#albumNewName');
    const name = (input && input.value || '').trim();
    if (!name) { toast('请先填写相册名称', 'warn'); return; }
    const btn = $('#albumNewOk');
    if (btn) btn.disabled = true;
    try {
      await postJSON(API.albums, { album_name: name });
      closeAlbumNew();
      toast('相册「' + name + '」已创建');
      state.album.filter = name;
      storeSet(LS.albumFilter, name);
      await loadAlbumData(true);
    } catch (err) {
      toast('创建失败：' + err.message, 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // ---------- 编辑照片 ----------
  function openAlbumEdit(id) {
    const p = albumById(id);
    if (!p) return;
    state.album.editingId = p.id;
    const nameEl = $('#albumEditName');
    if (nameEl) nameEl.value = p.name;
    const descEl = $('#albumEditDesc');
    if (descEl) descEl.value = p.description || '';

    const sel = $('#albumEditAlbum');
    if (sel) {
      const names = (state.album.albumList || []).map((x) => x.name);
      if (names.indexOf(p.albumName) < 0) names.unshift(p.albumName);
      sel.innerHTML = names.map((n) => `<option value="${esc(n)}"${n === p.albumName ? ' selected' : ''}>${esc(n)}</option>`).join('');
    }
    const m = $('#albumEditModal');
    if (m) m.hidden = false;
  }
  function closeAlbumEdit() {
    const m = $('#albumEditModal');
    if (m) m.hidden = true;
    state.album.editingId = null;
  }
  async function saveAlbumEdit() {
    const id = state.album.editingId;
    if (!id) return;
    const name = ($('#albumEditName')?.value || '').trim();
    if (!name) { toast('照片名称不能为空', 'warn'); return; }
    const albumName = $('#albumEditAlbum')?.value || '';
    const description = ($('#albumEditDesc')?.value || '').trim();
    const btn = $('#albumEditSave');
    if (btn) btn.disabled = true;
    try {
      await patchJSON(`${API.photos}/${id}`, { photo_name: name, description, album_name: albumName });
      closeAlbumEdit();
      closeAlbumViewer();
      toast('已保存');
      await loadAlbumData(true);
    } catch (err) {
      toast('保存失败：' + err.message, 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // ---------- 删除照片 ----------
  async function deleteAlbumPhoto(id) {
    const p = albumById(id);
    if (!p) return;
    const yes = await openConfirm(p.name);
    if (!yes) return;
    try {
      const r = await api(`${API.photos}/${id}`, { method: 'DELETE' });
      closeAlbumViewer();
      if (r && r.storageDeleted === false) {
        toast('元数据已删除，但存储文件清理失败：' + (r.storageError || '未知原因'), 'warn');
      } else {
        toast('照片已删除');
      }
      await loadAlbumData(true);
    } catch (err) {
      toast('删除失败：' + err.message, 'err');
    }
  }

  // ---------- 上传 ----------
  function setAlbumProgress(visible, title, done, total, items) {
    const box = $('#albumProgress');
    if (!box) return;
    box.hidden = !visible;
    if (!visible) return;
    const t = $('#albumProgressTitle');
    if (t) t.textContent = title;
    const c = $('#albumProgressCount');
    if (c) c.textContent = `${done} / ${total}`;
    const bar = $('#albumProgressBar');
    if (bar) bar.style.width = total ? `${Math.round((done / total) * 100)}%` : '0%';
    const list = $('#albumProgressList');
    if (list && items) {
      list.innerHTML = items.map((x) => `<li class="${x.state === 'ok' ? 'ok' : x.state === 'bad' ? 'bad' : ''}"><span>${esc(x.text)}</span></li>`).join('');
    }
  }

  async function uploadAlbumFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;

    const a = state.album;
    const maxMB = a.maxMB || ALBUM_DEFAULT_MB;
    const queue = [];
    const items = [];

    files.forEach((f) => {
      const name = f.name || '未命名';
      if (!ALBUM_TYPES.includes(f.type) || !ALBUM_EXT_RE.test(name)) {
        items.push({ text: `${name} · 类型不支持`, state: 'bad' });
        return;
      }
      if (!f.size) { items.push({ text: `${name} · 文件为空`, state: 'bad' }); return; }
      if (f.size > maxMB * 1024 * 1024) {
        items.push({ text: `${name} · 超过 ${maxMB} MB`, state: 'bad' });
        return;
      }
      if (/[\u0000-\u001f\\/:*?"<>|]/.test(name)) {
        items.push({ text: `${name} · 文件名含非法字符`, state: 'bad' });
        return;
      }
      queue.push(f);
      items.push({ text: `${name} · 等待上传`, state: 'wait' });
    });

    if (!queue.length) {
      setAlbumProgress(true, '没有可上传的图片', 0, items.length, items);
      setTimeout(() => setAlbumProgress(false), 3000);
      toast('所有文件都没通过校验，请检查类型与大小', 'err');
      return;
    }

    const albumName = albumSelected() === ALBUM_ALL ? ALBUM_EXTRA_ALBUM() : albumSelected();
    let done = 0;
    let okCount = 0;
    setAlbumProgress(true, '正在上传…', done, queue.length, items);

    for (const f of queue) {
      const slot = items.find((x) => x.text === `${f.name} · 等待上传`);
      if (slot) { slot.text = `${f.name} · 上传中`; slot.state = 'wait'; }
      setAlbumProgress(true, '正在上传…', done, queue.length, items);
      try {
        const res = await fetch(
          `${API.photos}?name=${encodeURIComponent(f.name)}&album=${encodeURIComponent(albumName)}`,
          { method: 'POST', headers: { 'Content-Type': f.type }, body: f }
        );
        let json = null;
        try { json = await res.json(); } catch (_) {}
        if (!res.ok || !json || json.success === false) {
          throw new Error((json && json.message) || `上传失败（HTTP ${res.status}）`);
        }
        okCount += 1;
        if (slot) { slot.text = `${f.name} · 已上传`; slot.state = 'ok'; }
      } catch (err) {
        if (slot) { slot.text = `${f.name} · ${err.message}`; slot.state = 'bad'; }
      }
      done += 1;
      setAlbumProgress(true, '正在上传…', done, queue.length, items);
    }

    const failed = queue.length - okCount;
    setAlbumProgress(true, failed ? '上传结束（有失败）' : '上传完成', done, queue.length, items);
    setTimeout(() => setAlbumProgress(false), 3200);

    if (okCount) {
      toast(`成功上传 ${okCount} 张${failed ? `，${failed} 张失败` : ''}`, failed ? 'warn' : 'ok');
      await loadAlbumData(true);
    } else {
      toast('全部上传失败，原因见右下角列表', 'err');
    }
  }

  /* 「全部」分类下上传 → 落到「未分类」，与后端默认一致 */
  function ALBUM_EXTRA_ALBUM() {
    return '未分类';
  }

  // ---------- 相册事件绑定 ----------
  function bindAlbum() {
    const fileInput = $('#albumFileInput');
    $('#albumUploadBtn')?.addEventListener('click', () => {
      if (!state.album.loaded) { toast('相册数据还没加载好，请稍候', 'warn'); return; }
      if (fileInput) fileInput.click();
    });
    fileInput?.addEventListener('change', () => {
      const files = fileInput.files;
      if (files && files.length) uploadAlbumFiles(files);
      fileInput.value = '';
    });

    $('#albumNewBtn')?.addEventListener('click', openAlbumNew);
    $('#albumNewCancel')?.addEventListener('click', closeAlbumNew);
    $('#albumNewOk')?.addEventListener('click', createAlbum);
    $('#albumNewName')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); createAlbum(); } });
    $('#albumNewModal')?.addEventListener('click', (e) => { if (e.target === $('#albumNewModal')) closeAlbumNew(); });

    // 分类筛选
    $('#albumChips')?.addEventListener('click', (e) => {
      const b = e.target.closest('[data-album-chip]');
      if (!b) return;
      const name = b.getAttribute('data-album-chip');
      if (name === albumSelected()) return;
      state.album.filter = name;
      storeSet(LS.albumFilter, name);
      renderAlbum();
      loadAlbumPhotos();
    });

    // 日期排序
    const sortEl = $('#albumSort');
    if (sortEl) {
      sortEl.value = state.album.sort === 'asc' ? 'asc' : 'desc';
      sortEl.addEventListener('change', () => {
        state.album.sort = sortEl.value === 'asc' ? 'asc' : 'desc';
        storeSet(LS.albumSort, state.album.sort);
        loadAlbumPhotos();
      });
    }

    // 网格：点图放大 / 编辑 / 删除
    $('#albumGrid')?.addEventListener('click', (e) => {
      const tile = e.target.closest('[data-photo-id]');
      if (!tile) return;
      const id = tile.getAttribute('data-photo-id');
      const act = e.target.closest('[data-photo-act]');
      if (act) {
        e.stopPropagation();
        if (act.getAttribute('data-photo-act') === 'edit') openAlbumEdit(id);
        else deleteAlbumPhoto(id);
        return;
      }
      openAlbumViewer(id);
    });
    $('#albumGrid')?.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const tile = e.target.closest('[data-photo-id]');
      if (!tile) return;
      e.preventDefault();
      openAlbumViewer(tile.getAttribute('data-photo-id'));
    });

    // 最近上传
    $('#albumRecent')?.addEventListener('click', (e) => {
      const it = e.target.closest('[data-photo-id]');
      if (it) openAlbumViewer(it.getAttribute('data-photo-id'));
    });

    // 查看器
    $('#albumViewerClose')?.addEventListener('click', closeAlbumViewer);
    $('#albumViewer')?.addEventListener('click', (e) => { if (e.target === $('#albumViewer')) closeAlbumViewer(); });
    $('#albumViewerEdit')?.addEventListener('click', () => { if (state.album.viewerId) openAlbumEdit(state.album.viewerId); });
    $('#albumViewerDel')?.addEventListener('click', () => { if (state.album.viewerId) deleteAlbumPhoto(state.album.viewerId); });
    $('#albumViewerImg')?.addEventListener('error', () => {
      if (state.album.viewerId) resignAlbumPhotos([state.album.viewerId]);
    });

    // 编辑弹窗
    $('#albumEditCancel')?.addEventListener('click', closeAlbumEdit);
    $('#albumEditSave')?.addEventListener('click', saveAlbumEdit);
    $('#albumEditModal')?.addEventListener('click', (e) => { if (e.target === $('#albumEditModal')) closeAlbumEdit(); });

    // Esc 关掉相册浮层（不干扰其它弹窗）
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const viewer = $('#albumViewer');
      if (viewer && !viewer.hidden) { closeAlbumViewer(); return; }
      const edit = $('#albumEditModal');
      if (edit && !edit.hidden) { closeAlbumEdit(); return; }
      const nw = $('#albumNewModal');
      if (nw && !nw.hidden) closeAlbumNew();
    });
  }

  // ============================================================
  // 视图切换
  // ============================================================
  const VIEW_KEYS = ['dashboard', 'today', 'calendar', 'tasks', 'plan', 'pomodoro', 'analytics', 'categories', 'album', 'body', 'fitness', 'buddy', 'settings', 'ai'];

  /* 刷新后回到上次停留的页面（存储不可用时自动回落首页，不报错） */
  function restoreView() {
    const saved = storeGet(LS.view);
    return VIEW_KEYS.indexOf(saved) >= 0 ? saved : 'dashboard';
  }

  function setView(view) {
    // 离开伴学空间时按组件卸载处理：退出房间、untrack 并移除 Realtime 频道
    if (state.view === 'buddy' && view !== 'buddy' && window.BuddySpace && typeof window.BuddySpace.close === 'function') {
      window.BuddySpace.close();
    }
    const titleKey = view;
    // 看板视图是任务管理的子模式，单独做成导航入口
    if (view === 'kanban') {
      state.taskMode = 'kanban';
      localStorage.setItem(LS.taskMode, 'kanban');
      view = 'tasks';
    } else if (view === 'tasks' && state.taskMode === 'kanban') {
      state.taskMode = 'list';
      localStorage.setItem(LS.taskMode, 'list');
    }
    state.lastNav = view;
    state.view = view;
    // 记住当前页面：刷新后回到这里，而不是被重置成首页
    storeSet(LS.view, view);
    const map = {
      dashboard: 'viewDashboard', today: 'viewToday', calendar: 'viewCalendar',
      tasks: 'viewTasks', plan: 'viewPlan', pomodoro: 'viewPomodoro',
      analytics: 'viewAnalytics', categories: 'viewCategories',
      settings: 'viewSettings', ai: 'viewAI', album: 'viewAlbum', body: 'viewBody',
      fitness: 'viewFitness', buddy: 'viewBuddy'
    };
    Object.entries(map).forEach(([k, id]) => {
      const el = document.getElementById(id);
      if (el) el.hidden = k !== view;
    });
    $$('.nav-item').forEach((b) => {
      const nav = b.dataset.nav;
      const on = nav === view || (view === 'tasks' && nav === 'kanban' && state.taskMode === 'kanban');
      b.classList.toggle('active', on && !(nav === 'tasks' && state.taskMode === 'kanban'));
    });
    $('#pageTitle').textContent = VIEW_TITLES[titleKey] || '首页';
    document.title = `${VIEW_TITLES[titleKey] || '首页'} · 任务助手 V3.0`;
    window.scrollTo({ top: 0, behavior: 'smooth' });
    closeSidebar();
    renderCurrentView();
  }

  function renderCurrentView() {
    const v = state.view;
    if (v === 'dashboard') renderDashboard();
    else if (v === 'today') renderTodayView();
    else if (v === 'calendar') renderCalendar();
    else if (v === 'tasks') renderTasksView();
    else if (v === 'plan') renderPlan();
    else if (v === 'pomodoro') renderPomodoroStats();
    else if (v === 'analytics') renderAnalytics();
    else if (v === 'categories') renderCategories();
    else if (v === 'album') loadAlbumData();
    else if (v === 'body') loadBodyData();
    else if (v === 'fitness') { if (window.FitnessCenter) window.FitnessCenter.open(); }
    else if (v === 'buddy') { if (window.BuddySpace) window.BuddySpace.open(); }
    else if (v === 'settings') renderSettings();
    else if (v === 'ai') scheduleAIVerify();
    updateNavBadges();
  }

  function updateNavBadges() {
    const badge = $('#todayBadge');
    if (!badge) return;
    const n = state.tasks.filter(isTodayActive).length;
    badge.textContent = n;
    badge.style.display = n > 0 ? '' : 'none';
  }

  // ============================================================
  // 首页
  // ============================================================
  function setText(sel, v) {
    const el = $(sel);
    if (el) el.textContent = v;
  }

  function setBar(sel, pct) {
    const el = $(sel);
    if (el) el.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  }

  function renderDashboard() {
    const s = stats();
    renderDashStats(s);
    renderDashTasks();
    renderMiniCal();
    renderMiniPom();
    renderDashKpi();
    renderLineChart();

    const h = new Date().getHours();
    const greet = h < 6 ? '夜深了' : h < 11 ? '早上好' : h < 14 ? '中午好' : h < 18 ? '下午好' : '晚上好';
    setText('#welcomeGreet', `${greet}！`);
    // 姓名只从服务端会话身份补齐（auth-ui.js 提供），不写死、不读前端参数
    if (typeof window.refreshSmartTaskWelcome === 'function') window.refreshSmartTaskWelcome();
    setText('.hero-sun', h < 6 || h >= 18 ? '🌙' : '☀');

    const sub = $('#welcomeSub');
    if (sub) {
      sub.textContent = s.todayTasks
        ? `今天还有 ${s.todayTasks} 项待办${s.overdue ? `，另有 ${s.overdue} 项已逾期` : ''}，一起加油~`
        : '今天的任务都完成了，享受这份轻松吧~';
    }

    // 有逾期任务时给通知铃加红点
    const dot = $('#bellDot');
    if (dot) dot.hidden = s.overdue === 0;
  }

  /* 四张指标卡 */
  function renderDashStats(s) {
    const todayAll = state.tasks.filter(isToday);
    const todayDone = todayAll.filter((t) => t.completed).length;
    setText('#statTodayDone', todayDone);
    setText('#statTodayTotal', todayAll.length);
    setBar('#barToday', todayAll.length ? (todayDone / todayAll.length) * 100 : 0);

    // 本周以周一为起点
    const now = new Date();
    const monday = new Date(now);
    monday.setDate(now.getDate() - ((now.getDay() + 6) % 7));
    monday.setHours(0, 0, 0, 0);
    const startKey = dayStr(monday);
    const endKey = dayStr(now);

    const weekDone = state.tasks.filter((t) => t.completed
      && isoDay(t.completed_at || t.created_at) >= startKey
      && isoDay(t.completed_at || t.created_at) <= endKey).length;
    const weekDue = state.tasks.filter((t) => t.due_date
      && t.due_date >= startKey && t.due_date <= endKey).length;
    const weekTotal = Math.max(weekDone, weekDue);

    setText('#statWeekDone', weekDone);
    setText('#statWeekTotal', weekTotal);
    setBar('#barWeek', weekTotal ? (weekDone / weekTotal) * 100 : 0);

    const minutesToday = (state.pomStats && state.pomStats.minutesToday) || 0;
    setText('#statFocusHours', (minutesToday / 60).toFixed(1));
    setText('#deltaFocus', minutesToday > 0 ? `今日 ${minutesToday} min` : '今日还没专注');

    const streak = (state.heat && state.heat.streak) || 0;
    setText('#statStreak', streak);
    setText('#deltaStreak', streak > 0 ? '保持节奏' : '今天开始打卡');
  }

  /* 我的任务（首页） */
  function renderDashTasks() {
    const el = $('#dashTaskList');
    if (!el) return;
    let list = state.tasks.slice();
    if (state.dashTab === 'doing') list = list.filter((t) => !t.completed);
    else if (state.dashTab === 'done') list = list.filter((t) => t.completed);
    list = sortTasks(list).slice(0, 6);

    if (!list.length) {
      el.innerHTML = `<li class="dash-empty">${state.dashTab === 'done'
        ? '还没有已完成的任务'
        : '暂无任务，点右上角「添加任务」开始规划'}</li>`;
      return;
    }

    el.innerHTML = list.map((t) => {
      const color = catColor(t.category);
      const priCls = t.priority === '高' ? '' : (t.priority === '中' ? 'mid' : 'low');
      return `<li class="dash-task-item${t.completed ? ' done' : ''}" data-open="${t.id}">
        <span class="dash-check" data-dtoggle="${t.id}" role="checkbox" aria-checked="${t.completed}"><svg class="icon"><use href="#i-check"/></svg></span>
        <span class="dash-task-title">${esc(t.title)}</span>
        ${t.completed ? '' : `<span class="pri-text ${priCls}">${esc(t.priority)}优先级</span>`}
        ${t.category ? `<span class="cat-tag" style="background:${color}1a;color:${color}">${esc(t.category)}</span>` : ''}
        <span class="dash-due${isOverdue(t) ? ' overdue' : ''}">${esc(dueLabel(t))}</span>
      </li>`;
    }).join('');
  }

  /* 迷你月历：周一开头，固定 6 行 */
  function renderMiniCal() {
    const el = $('#miniCal');
    if (!el) return;
    const base = state.miniCalDate || new Date();
    const y = base.getFullYear();
    const m = base.getMonth();
    const startOffset = (new Date(y, m, 1).getDay() + 6) % 7;
    const daysInMonth = new Date(y, m + 1, 0).getDate();
    const prevMonthDays = new Date(y, m, 0).getDate();
    const today = todayStr();
    const marked = new Set(
      state.tasks.filter((t) => t.due_date && !t.completed).map((t) => t.due_date)
    );

    const cells = [];
    for (let i = startOffset; i > 0; i--) {
      const d = prevMonthDays - i + 1;
      cells.push({ d, other: true, key: dayStr(new Date(y, m - 1, d)) });
    }
    for (let d = 1; d <= daysInMonth; d++) {
      cells.push({ d, other: false, key: dayStr(new Date(y, m, d)) });
    }
    let next = 1;
    while (cells.length < 42) {
      cells.push({ d: next, other: true, key: dayStr(new Date(y, m + 1, next)) });
      next++;
    }

    el.innerHTML = `
      <div class="mini-cal-head">
        <button data-mcal="-1" aria-label="上个月"><svg class="icon"><use href="#i-left"/></svg></button>
        <span>${y}年${m + 1}月</span>
        <button data-mcal="1" aria-label="下个月"><svg class="icon"><use href="#i-right"/></svg></button>
      </div>
      <div class="mini-cal-week">${WEEK_MON.map((d) => `<span>${d}</span>`).join('')}</div>
      <div class="mini-cal-grid">
        ${cells.map((c) => `<div class="mini-cal-day${c.other ? ' other' : ''}${c.key === today ? ' today' : ''}${marked.has(c.key) ? ' has-task' : ''}" data-calkey="${c.key}">${c.d}</div>`).join('')}
      </div>`;
  }

  /* 迷你番茄钟 */
  function renderMiniPom() {
    const d = pomDurations();
    setText('#presetFocus', `${Math.round(d.focus / 60)}min`);
    setText('#presetShort', `${Math.round(d.short / 60)}min`);
    updateMiniPom();
  }

  function updateMiniPom() {
    const t = $('#miniPomTime');
    if (t) {
      const m = Math.floor(state.pom.seconds / 60);
      const s = state.pom.seconds % 60;
      t.textContent = `${pad(m)}:${pad(s)}`;
    }
    const ring = $('#miniPomProgress');
    if (ring) {
      const c = 2 * Math.PI * 52;
      const left = state.pom.totalSeconds ? state.pom.seconds / state.pom.totalSeconds : 1;
      ring.style.strokeDasharray = c;
      ring.style.strokeDashoffset = c * (1 - left);
    }
    const label = $('#miniPomStart span');
    if (label) label.textContent = state.pom.running ? '暂停专注' : '开始专注';
    const ico = $('#miniPomStart use');
    if (ico) ico.setAttribute('href', state.pom.running ? '#i-pause' : '#i-play');
  }

  /* 数据分析卡的三个指标 */
  function renderDashKpi() {
    const n = state.dashRange || 7;
    const since = addDays(todayStr(), -(n - 1));
    const done = state.tasks.filter((t) => t.completed
      && isoDay(t.completed_at || t.created_at) >= since).length;
    setText('#kpiDone', `${done} 个`);

    const minutesTotal = (state.pomStats && state.pomStats.minutesTotal) || 0;
    setText('#kpiFocus', `${(minutesTotal / 60).toFixed(1)} h`);

    // 本周 vs 上周完成量
    const now = new Date();
    const monday = new Date(now);
    monday.setDate(now.getDate() - ((now.getDay() + 6) % 7));
    monday.setHours(0, 0, 0, 0);
    const lastMonday = new Date(monday);
    lastMonday.setDate(monday.getDate() - 7);
    const inRange = (t, a, b) => {
      const k = isoDay(t.completed_at || t.created_at);
      return t.completed && k >= dayStr(a) && k <= dayStr(b);
    };
    const thisWeek = state.tasks.filter((t) => inRange(t, monday, now)).length;
    const lastWeekEnd = new Date(monday);
    lastWeekEnd.setDate(monday.getDate() - 1);
    const lastWeek = state.tasks.filter((t) => inRange(t, lastMonday, lastWeekEnd)).length;
    const growth = lastWeek > 0
      ? Math.round(((thisWeek - lastWeek) / lastWeek) * 100)
      : (thisWeek > 0 ? 100 : 0);
    setText('#kpiGrowth', `${growth >= 0 ? '+' : ''}${growth}%`);
  }

  // ---------- 完成趋势 ----------
  function lastN(n) {
    const out = [];
    for (let i = n - 1; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      out.push({
        key: dayStr(d),
        label: n <= 7 ? WEEK_SHORT[d.getDay()] : `${d.getMonth() + 1}/${d.getDate()}`
      });
    }
    return out;
  }

  // ============================================================
  // 健身中心 · 身体数据
  // ------------------------------------------------------------
  // 约定：所有数值均为「用户手动录入」，接口从不返回设备或算法生成的值。
  // 图表只做趋势观察，不输出任何健康结论。
  // ============================================================
  const BM_META = {
    weight_kg: { label: '体重', unit: 'kg', dec: 2 },
    bmi: { label: 'BMI', unit: '', dec: 1 },
    body_fat_percent: { label: '体脂率', unit: '%', dec: 1 },
    fat_mass_kg: { label: '脂肪量', unit: 'kg', dec: 2 },
    muscle_mass_kg: { label: '肌肉量', unit: 'kg', dec: 2 },
    skeletal_muscle_kg: { label: '骨骼肌量', unit: 'kg', dec: 2 },
    water_percent: { label: '水分率', unit: '%', dec: 1 },
    bone_mass_kg: { label: '骨量', unit: 'kg', dec: 2 },
    basal_metabolism: { label: '基础代谢', unit: 'kcal', dec: 0 },
    visceral_fat_level: { label: '内脏脂肪', unit: '级', dec: 0 },
    protein_percent: { label: '蛋白质率', unit: '%', dec: 1 }
  };

  const BM_METRICS = ['weight_kg', 'body_fat_percent', 'muscle_mass_kg'];
  const BM_ORDER = Object.keys(BM_META);

  const BM_INPUTS = [
    ['weight_kg', 'bmWeight'],
    ['bmi', 'bmBmi'],
    ['body_fat_percent', 'bmFatPct'],
    ['fat_mass_kg', 'bmFatMass'],
    ['muscle_mass_kg', 'bmMuscle'],
    ['skeletal_muscle_kg', 'bmSkeletal'],
    ['water_percent', 'bmWater'],
    ['bone_mass_kg', 'bmBone'],
    ['basal_metabolism', 'bmBmr'],
    ['visceral_fat_level', 'bmVisceral'],
    ['protein_percent', 'bmProtein']
  ];

  function bmFmtTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  // 本地日期键（YYYY-MM-DD），用于「按日期查看」筛选
  function bmLocalDate(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  // 当前筛选条件下的记录；未选日期时返回全部
  function bmFiltered() {
    const q = state.body.dateFilter;
    if (!q) return state.body.records;
    return state.body.records.filter((r) => bmLocalDate(r.measured_at) === q);
  }

  function bmToInput(iso) {
    const d = iso ? new Date(iso) : new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function bmText(key, v) {
    if (v === null || v === undefined || v === '') return '—';
    const m = BM_META[key];
    const n = Number(v);
    if (!Number.isFinite(n)) return '—';
    return n.toFixed(m ? m.dec : 1);
  }

  // 一条记录的摘要：体重 / 体脂率 / 已填指标数
  function bmSummary(r) {
    const bits = [];
    if (r.weight_kg !== null && r.weight_kg !== undefined) bits.push(`体重 ${bmText('weight_kg', r.weight_kg)} kg`);
    if (r.body_fat_percent !== null && r.body_fat_percent !== undefined) bits.push(`体脂率 ${bmText('body_fat_percent', r.body_fat_percent)}%`);
    if (!bits.length) {
      const filled = BM_ORDER.filter((k) => r[k] !== null && r[k] !== undefined);
      bits.push(filled.length ? `${filled.length} 项指标` : '未填写指标');
    }
    return bits.join(' · ');
  }

  async function loadBodyData(force = false) {
    if (state.body.loading) return;
    if (state.body.loaded && !force) { renderBodyView(); return; }
    state.body.loading = true;
    try {
      const json = await api(`${API.body}?limit=500`);
      state.body.records = json.data || [];
      state.body.latest = json.stats ? json.stats.latest : (state.body.records[0] || null);
      state.body.error = null;
      state.body.loaded = true;
    } catch (err) {
      state.body.records = [];
      state.body.latest = null;
      state.body.error = err;
    } finally {
      state.body.loading = false;
    }
    renderBodyView();
  }

  function renderBodyView() {
    const banner = $('#bmBanner');
    if (banner) {
      const err = state.body.error;
      if (err) {
        banner.hidden = false;
        banner.innerHTML = err.code === 'NO_BODY_TABLE'
          ? `${icon('alert')}<span>数据库还没有身体数据表。请在 Supabase 执行 <code>supabase/migration-v5-body-measurements.sql</code> 后刷新。</span>`
          : `${icon('alert')}<span>加载失败：${esc(err.message)}</span>`;
      } else {
        banner.hidden = true;
      }
    }
    renderBodyLatest();
    renderBodyChart();
    renderBodyList();
    const count = $('#bmCount');
    if (count) {
      const total = state.body.records.length;
      const shown = bmFiltered().length;
      count.textContent = state.body.dateFilter ? `${shown} / ${total} 条` : `${total} 条`;
    }
    const dateEl = $('#bmDateFilter');
    if (dateEl && dateEl.value !== state.body.dateFilter) dateEl.value = state.body.dateFilter;
    const clearBtn = $('#bmDateClear');
    if (clearBtn) clearBtn.hidden = !state.body.dateFilter;
    $$('#bmMetric .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.metric === state.body.metric));
    $$('#bmRange .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.range === state.body.range));
  }

  function renderBodyLatest() {
    const grid = $('#bmLatestGrid');
    const time = $('#bmLatestTime');
    if (!grid) return;
    const r = state.body.latest;

    if (!r) {
      if (time) time.textContent = '—';
      grid.innerHTML = '<p class="bm-empty-inline">还没有记录，点右上角「新增测量」开始</p>';
      return;
    }
    if (time) time.textContent = bmFmtTime(r.measured_at);

    const cells = BM_ORDER
      .filter((k) => r[k] !== null && r[k] !== undefined)
      .map((k) => {
        const m = BM_META[k];
        return `<div class="bm-cell">
          <span class="bm-cell-label">${m.label}</span>
          <b class="bm-cell-value">${bmText(k, r[k])}<span class="bm-cell-unit">${m.unit}</span></b>
        </div>`;
      });

    if (!cells.length) {
      grid.innerHTML = '<p class="bm-empty-inline">这条记录只填了时间，没有填写任何指标</p>';
    } else {
      grid.innerHTML = cells.join('');
    }
  }

  function renderBodyChart() {
    const svg = $('#bmChart');
    const empty = $('#bmChartEmpty');
    if (!svg) return;

    const metric = state.body.metric;
    const rangeDays = state.body.range;
    const meta = BM_META[metric] || BM_META.weight_kg;

    const asc = state.body.records.slice().sort(
      (a, b) => new Date(a.measured_at) - new Date(b.measured_at)
    );
    const cut = rangeDays === 'all' ? 0 : Date.now() - Number(rangeDays) * 86400000;

    const pts = asc
      .filter((r) => new Date(r.measured_at).getTime() >= cut)
      .filter((r) => r[metric] !== null && r[metric] !== undefined && Number.isFinite(Number(r[metric])))
      .map((r) => ({ t: new Date(r.measured_at).getTime(), v: Number(r[metric]) }));

    if (pts.length < 2) {
      svg.innerHTML = '';
      svg.style.display = 'none';
      if (empty) empty.hidden = false;
      return;
    }
    svg.style.display = '';
    if (empty) empty.hidden = true;

    const host = svg.parentElement;
    const w = Math.max(260, host ? host.clientWidth : 320);
    const h = 220;
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    svg.setAttribute('width', w);
    svg.setAttribute('height', h);

    const padL = 46;
    const padR = 14;
    const padT = 16;
    const padB = 30;
    const iw = w - padL - padR;
    const ih = h - padT - padB;

    const vs = pts.map((p) => p.v);
    let lo = Math.min(...vs);
    let hi = Math.max(...vs);
    if (lo === hi) { lo -= 1; hi += 1; }
    const pad = (hi - lo) * 0.15;
    lo -= pad; hi += pad;

    const t0 = pts[0].t;
    const t1 = pts[pts.length - 1].t;
    const span = (t1 - t0) || 1;
    const X = (t) => padL + (iw * (t - t0)) / span;
    const Y = (v) => padT + ih - (ih * (v - lo)) / (hi - lo);

    const coords = pts.map((p) => ({ x: X(p.t), y: Y(p.v), v: p.v, t: p.t }));

    let line = `M ${coords[0].x.toFixed(1)} ${coords[0].y.toFixed(1)}`;
    coords.slice(1).forEach((c) => { line += ` L ${c.x.toFixed(1)} ${c.y.toFixed(1)}`; });
    const area = `${line} L ${coords[coords.length - 1].x.toFixed(1)} ${padT + ih} L ${coords[0].x.toFixed(1)} ${padT + ih} Z`;

    const grid = [0, 0.5, 1].map((f) => {
      const v = lo + (hi - lo) * f;
      const yy = Y(v);
      return `<line x1="${padL}" y1="${yy.toFixed(1)}" x2="${w - padR}" y2="${yy.toFixed(1)}"
        stroke="var(--border)" stroke-width="1" stroke-dasharray="${f === 0 ? '0' : '3 4'}"/>
        <text x="${padL - 8}" y="${(yy + 3.5).toFixed(1)}" text-anchor="end" font-size="10" fill="var(--text-3)">${v.toFixed(meta.dec)}</text>`;
    }).join('');

    const labelCount = w < 420 ? 3 : 5;
    const seenIdx = new Set();
    const labels = [];
    for (let i = 0; i < labelCount; i += 1) {
      const idx = Math.round((coords.length - 1) * i / Math.max(1, labelCount - 1));
      if (seenIdx.has(idx)) continue;
      seenIdx.add(idx);
      const c = coords[idx];
      const d = new Date(c.t);
      // 首尾标签用 start/end，避免贴边被容器裁掉
      const anchor = idx === 0 ? 'start' : (idx === coords.length - 1 ? 'end' : 'middle');
      labels.push(`<text x="${c.x.toFixed(1)}" y="${h - 8}" text-anchor="${anchor}" font-size="10" fill="var(--text-3)">${d.getMonth() + 1}/${d.getDate()}</text>`);
    }

    const dots = coords.length <= 60
      ? coords.map((c) => {
        const d = new Date(c.t);
        return `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="3.4" fill="var(--card)" stroke="var(--primary)" stroke-width="2"><title>${d.getMonth() + 1}/${d.getDate()} ${meta.label} ${c.v.toFixed(meta.dec)}${meta.unit}</title></circle>`;
      }).join('')
      : '';

    svg.innerHTML = `
      <defs>
        <linearGradient id="bmAreaGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="var(--primary)" stop-opacity="0.22"/>
          <stop offset="100%" stop-color="var(--primary)" stop-opacity="0"/>
        </linearGradient>
      </defs>
      ${grid}
      <path d="${area}" fill="url(#bmAreaGrad)"/>
      <path d="${line}" fill="none" stroke="var(--primary)" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>
      ${dots}
      ${labels.join('')}
    `;
  }

  function renderBodyList() {
    const box = $('#bmList');
    if (!box) return;

    if (state.body.error) {
      box.innerHTML = `<p class="bm-empty-inline">${esc(state.body.error.message)}</p>`;
      return;
    }
    if (!state.body.records.length) {
      box.innerHTML = '<p class="bm-empty-inline">还没有测量记录。每次称完体重，手动录一条，长期才有参考价值。</p>';
      return;
    }

    const rows = bmFiltered();
    if (!rows.length) {
      box.innerHTML = `<p class="bm-empty-inline">${esc(state.body.dateFilter)} 这一天没有测量记录，换一天或点「显示全部」。</p>`;
      return;
    }

    // 已按 measured_at 倒序返回
    box.innerHTML = rows.map((r) => {
      const cells = BM_ORDER
        .filter((k) => r[k] !== null && r[k] !== undefined)
        .map((k) => {
          const m = BM_META[k];
          return `<div class="bm-detail-cell">
            <span>${m.label}</span>
            <b>${bmText(k, r[k])}<i>${m.unit}</i></b>
          </div>`;
        }).join('');

      return `<div class="bm-row" data-id="${esc(r.id)}">
        <button class="bm-row-main" type="button" data-act="toggle" aria-expanded="false">
          <span class="bm-row-time">${bmFmtTime(r.measured_at)}</span>
          <span class="bm-row-sum">${bmSummary(r)}</span>
        </button>
        <div class="bm-row-acts">
          <button class="icon-btn" type="button" data-act="edit" title="编辑" aria-label="编辑"><svg class="icon"><use href="#i-edit"/></svg></button>
          <button class="icon-btn" type="button" data-act="del" title="删除" aria-label="删除"><svg class="icon"><use href="#i-trash"/></svg></button>
        </div>
        <div class="bm-row-detail" hidden>
          ${cells || '<span class="bm-empty-inline">这条记录没有填写指标</span>'}
          ${r.notes ? `<p class="bm-row-note">备注：${esc(r.notes)}</p>` : ''}
          <p class="bm-row-src">来源：${r.source === 'manual' ? '用户手动录入' : esc(r.source)}</p>
        </div>
      </div>`;
    }).join('');
  }

  function bmSetForm(record) {
    state.body.editingId = record ? record.id : null;
    const title = $('#bmModalTitle');
    if (title) title.textContent = record ? '编辑测量记录' : '新增测量';

    const timeEl = $('#bmMeasuredAt');
    if (timeEl) timeEl.value = bmToInput(record ? record.measured_at : null);

    BM_INPUTS.forEach(([key, id]) => {
      const el = $('#' + id);
      if (!el) return;
      const v = record ? record[key] : null;
      el.value = (v === null || v === undefined) ? '' : String(v);
    });

    const notes = $('#bmNotes');
    if (notes) notes.value = record && record.notes ? record.notes : '';

    const hint = $('#bmFormHint');
    if (hint) hint.textContent = '';
  }

  function bmOpenSheet(id) {
    if (!(state.body.loaded)) { toast('数据还在加载，请稍候', 'warn'); return; }
    const rec = id ? state.body.records.find((r) => r.id === id) : null;
    if (id && !rec) { toast('找不到这条记录', 'err'); return; }
    bmSetForm(rec);
    const m = $('#bmModal');
    if (m) m.hidden = false;
    state.body.sheetOpen = true;
    setTimeout(() => {
      const t = $('#bmMeasuredAt');
      if (t && !id) t.focus();
    }, 60);
  }

  function bmCloseSheet() {
    const m = $('#bmModal');
    if (m) m.hidden = true;
    state.body.sheetOpen = false;
    state.body.editingId = null;
    state.body.submitting = false;
    const btn = $('#bmModalSave');
    if (btn) { btn.disabled = false; btn.textContent = '保存'; }
  }

  async function bmSave() {
    if (state.body.submitting) return;

    const timeEl = $('#bmMeasuredAt');
    const hint = $('#bmFormHint');
    const rawTime = timeEl ? timeEl.value : '';

    if (!rawTime) {
      if (hint) hint.textContent = '请填写测量日期与时间';
      if (timeEl) timeEl.focus();
      return;
    }

    const payload = { measured_at: new Date(rawTime).toISOString() };
    BM_INPUTS.forEach(([key, id]) => {
      const el = $('#' + id);
      if (!el) return;
      const raw = String(el.value || '').trim();
      payload[key] = raw === '' ? null : raw;
    });
    const notesEl = $('#bmNotes');
    payload.notes = notesEl && notesEl.value.trim() ? notesEl.value.trim() : null;

    // 全部留空也允许保存（只记录测量时间），但给一句提示
    const filled = BM_INPUTS.some(([key]) => payload[key] !== null);

    const btn = $('#bmModalSave');
    state.body.submitting = true;
    if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }

    try {
      if (state.body.editingId) {
        await patchJSON(`${API.body}/${state.body.editingId}`, payload);
        toast('已更新这条记录');
      } else {
        await postJSON(API.body, payload);
        toast(filled ? '已保存本次测量' : '已保存（未填写指标）');
      }
      bmCloseSheet();
      await loadBodyData(true);
    } catch (err) {
      if (err.code === 'DUPLICATE') {
        if (hint) hint.textContent = '这个时间点已经有一条相同体重的记录了，避免重复提交。';
      } else {
        if (hint) hint.textContent = err.message;
      }
      toast(err.message, 'err');
    } finally {
      state.body.submitting = false;
      if (btn) { btn.disabled = false; btn.textContent = '保存'; }
    }
  }

  async function bmDelete(id) {
    const rec = state.body.records.find((r) => r.id === id);
    if (!rec) return;
    const label = bmFmtTime(rec.measured_at);
    if (!window.confirm(`确定删除 ${label} 这条测量记录吗？删除后无法恢复。`)) return;

    try {
      await api(`${API.body}/${id}`, { method: 'DELETE' });
      toast('已删除');
      await loadBodyData(true);
    } catch (err) {
      toast('删除失败：' + err.message, 'err');
    }
  }

  async function bmExport(format) {
    try {
      const res = await fetch(`${API.body}/export.${format}`);
      if (!res.ok) throw new Error(`导出失败（HTTP ${res.status}）`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `body-measurements-${new Date().toISOString().slice(0, 10)}.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      toast(`已导出 ${format.toUpperCase()} 文件`);
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  async function bmImport(file) {
    if (!file) return;
    try {
      const text = await file.text();
      const json = JSON.parse(text);
      const list = Array.isArray(json) ? json : (json.data || json.measurements);
      if (!Array.isArray(list)) throw new Error('文件里没有 data 数组');
      const r = await postJSON(`${API.body}/import`, { data: list });
      toast(`导入完成：新增 ${r.inserted} 条，跳过 ${r.skipped} 条`);
      await loadBodyData(true);
    } catch (err) {
      toast('导入失败：' + err.message, 'err');
    }
  }

  function bindBody() {
    const newBtn = $('#bmNewBtn');
    if (newBtn) newBtn.addEventListener('click', () => bmOpenSheet(null));

    const csvBtn = $('#bmExportCsv');
    if (csvBtn) csvBtn.addEventListener('click', () => bmExport('csv'));

    const jsonBtn = $('#bmExportJson');
    if (jsonBtn) jsonBtn.addEventListener('click', () => bmExport('json'));

    const importBtn = $('#bmImportBtn');
    const importFile = $('#bmImportFile');
    if (importBtn && importFile) {
      importBtn.addEventListener('click', () => importFile.click());
      importFile.addEventListener('change', () => {
        const f = importFile.files && importFile.files[0];
        importFile.value = '';
        bmImport(f);
      });
    }

    const metricBox = $('#bmMetric');
    if (metricBox) {
      metricBox.addEventListener('click', (e) => {
        const btn = e.target.closest('.seg-btn');
        if (!btn || !btn.dataset.metric) return;
        state.body.metric = btn.dataset.metric;
        localStorage.setItem(LS.bmMetric, state.body.metric);
        renderBodyChart();
        $$('#bmMetric .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      });
    }

    const rangeBox = $('#bmRange');
    if (rangeBox) {
      rangeBox.addEventListener('click', (e) => {
        const btn = e.target.closest('.seg-btn');
        if (!btn || !btn.dataset.range) return;
        state.body.range = btn.dataset.range;
        localStorage.setItem(LS.bmRange, state.body.range);
        renderBodyChart();
        $$('#bmRange .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      });
    }

    const dateEl = $('#bmDateFilter');
    if (dateEl) {
      dateEl.addEventListener('change', () => {
        state.body.dateFilter = dateEl.value || '';
        renderBodyView();
      });
      // 用户点日期框自带的小叉清除时，回到全部
      dateEl.addEventListener('input', () => {
        if (!dateEl.value && state.body.dateFilter) {
          state.body.dateFilter = '';
          renderBodyView();
        }
      });
    }

    const dateClear = $('#bmDateClear');
    if (dateClear) {
      dateClear.addEventListener('click', () => {
        state.body.dateFilter = '';
        renderBodyView();
      });
    }

    const list = $('#bmList');
    if (list) {
      list.addEventListener('click', (e) => {
        const row = e.target.closest('.bm-row');
        if (!row) return;
        const act = e.target.closest('[data-act]');
        const id = row.dataset.id;
        const action = act ? act.dataset.act : 'toggle';

        if (action === 'edit') { bmOpenSheet(id); return; }
        if (action === 'del') { bmDelete(id); return; }

        const detail = row.querySelector('.bm-row-detail');
        const main = row.querySelector('.bm-row-main');
        if (!detail) return;
        const open = detail.hidden;
        detail.hidden = !open;
        row.classList.toggle('open', open);
        if (main) main.setAttribute('aria-expanded', String(open));
      });
    }

    const modal = $('#bmModal');
    if (modal) {
      modal.addEventListener('click', (e) => {
        if (e.target === modal) bmCloseSheet();
      });
    }
    const closeBtn = $('#bmModalClose');
    if (closeBtn) closeBtn.addEventListener('click', bmCloseSheet);
    const cancelBtn = $('#bmModalCancel');
    if (cancelBtn) cancelBtn.addEventListener('click', bmCloseSheet);
    const saveBtn = $('#bmModalSave');
    if (saveBtn) saveBtn.addEventListener('click', bmSave);

    // 弹窗内回车保存，Esc 关闭
    if (modal) {
      modal.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { e.stopPropagation(); bmCloseSheet(); }
        if (e.key === 'Enter' && e.target.tagName === 'INPUT') { e.preventDefault(); bmSave(); }
      });
    }
  }

  // ============================================================
  // 首页 · 趋势折线
  // ============================================================
  function renderLineChart() {
    const box = $('#lineChartBox');
    if (!box) return;
    // 先清空，避免上一张固定宽度的 SVG 把容器撑开、导致测量结果越来越大
    box.innerHTML = '';
    const w = box.clientWidth - 4;
    const h = box.clientHeight || 128;
    if (w < 60) return;

    const n = state.dashRange || 7;
    const padL = 26, padR = 10, padT = 14, padB = 22;
    const iw = w - padL - padR;
    const ih = h - padT - padB;

    const days = lastN(n);
    const data = days.map((d) => ({
      label: d.label,
      key: d.key,
      value: state.tasks.filter((t) => t.completed
        && isoDay(t.completed_at || t.created_at) === d.key).length
    }));

    const max = Math.max(...data.map((d) => d.value), 1);
    const step = data.length > 1 ? iw / (data.length - 1) : 0;
    const x = (i) => padL + step * i;
    const y = (v) => padT + ih - (ih * v) / max;
    const pts = data.map((d, i) => ({ ...d, cx: x(i), cy: y(d.value) }));

    let path = `M ${pts[0].cx} ${pts[0].cy}`;
    pts.slice(1).forEach((p) => { path += ` L ${p.cx} ${p.cy}`; });
    const area = `${path} L ${pts[pts.length - 1].cx} ${padT + ih} L ${pts[0].cx} ${padT + ih} Z`;

    const grid = [0, 0.5, 1].map((f) => {
      const v = Math.round(max * f);
      return `<line x1="${padL}" y1="${y(v)}" x2="${w - padR}" y2="${y(v)}" stroke="var(--border)" stroke-width="1" stroke-dasharray="${f === 0 ? '0' : '3 4'}"/>
        <text x="${padL - 7}" y="${y(v) + 3.5}" text-anchor="end" font-size="9" fill="var(--text-3)">${v}</text>`;
    }).join('');

    // 点多时只画关键点，避免标签挤在一起
    const labelStep = data.length <= 7 ? 1 : Math.ceil(data.length / 6);
    const labels = pts.map((p, i) =>
      (i % labelStep === 0 || i === pts.length - 1)
        ? `<text x="${p.cx}" y="${h - 6}" text-anchor="middle" font-size="9" fill="var(--text-3)">${p.label}</text>`
        : '').join('');

    const dots = data.length <= 31
      ? pts.map((p) => `<circle cx="${p.cx}" cy="${p.cy}" r="3.2" fill="#fff" stroke="var(--primary)" stroke-width="2"><title>${p.key}：${p.value} 个</title></circle>`).join('')
      : pts.map((p) => `<circle cx="${p.cx}" cy="${p.cy}" r="1.6" fill="var(--primary)" opacity="0"><title>${p.key}：${p.value} 个</title></circle>`).join('');

    box.innerHTML = `
      <svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">
        <defs><linearGradient id="areaGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#8b7bf5" stop-opacity="0.26"/>
          <stop offset="100%" stop-color="#8b7bf5" stop-opacity="0"/>
        </linearGradient></defs>
        ${grid}${labels}
        <path d="${area}" fill="url(#areaGrad)"/>
        <path d="${path}" fill="none" stroke="var(--primary)" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
        ${dots}
      </svg>`;
  }

  // ---------- 分类环形图 ----------
  function renderDonut() {
    const box = $('#donutBox');
    const legend = $('#donutLegend');
    if (!box || !legend) return;

    const map = new Map();
    state.tasks.forEach((t) => {
      const k = t.category || '未分类';
      map.set(k, (map.get(k) || 0) + 1);
    });
    const segs = Array.from(map.entries()).map(([name, count]) => ({
      name, count, color: name === '未分类' ? '#94a3b8' : catColor(name)
    })).sort((a, b) => b.count - a.count);
    const total = state.tasks.length;

    if (!segs.length) {
      box.innerHTML = '<div class="chart-empty" style="position:static">暂无数据</div>';
      legend.innerHTML = '';
      return;
    }

    const r = 40, C = 2 * Math.PI * r;
    let offset = 0;
    const arcs = segs.map((s) => {
      const len = C * (s.count / total);
      const el = `<circle cx="60" cy="60" r="${r}" fill="none" stroke="${s.color}" stroke-width="15"
        stroke-dasharray="${Math.max(len - 1.5, 0.6)} ${C - Math.max(len - 1.5, 0.6)}"
        stroke-dashoffset="${-offset}"/>`;
      offset += len;
      return el;
    }).join('');

    box.innerHTML = `
      <svg viewBox="0 0 120 120">
        <circle cx="60" cy="60" r="${r}" fill="none" stroke="var(--border)" stroke-width="15"/>
        <g transform="rotate(-90 60 60)">${arcs}</g>
      </svg>
      <div class="donut-center"><b>${total}</b><span>总任务</span></div>`;

    legend.innerHTML = segs.map((s) => {
      const pct = Math.round((s.count / total) * 100);
      return `<li><i class="dot" style="background:${s.color}"></i><span>${esc(s.name)}</span>
        <span style="margin-left:auto;color:var(--text-3);font-size:12px">${s.count}（${pct}%）</span></li>`;
    }).join('');
  }

  // ---------- 热力图 ----------
  function renderHeatmapInto(container, statsEl, legendEl) {
    if (!container) return;

    // 从今天往前 52 周，起点对齐到周日
    const end = new Date();
    const start = new Date(end);
    start.setDate(start.getDate() - 364);
    start.setDate(start.getDate() - start.getDay());

    const days = (state.heat && state.heat.days) || {};
    const max = Math.max(...Object.values(days), 1);

    const cells = [];
    const cursor = new Date(start);
    let count = 0, activeDays = 0;

    while (cursor <= end) {
      const key = dayStr(cursor);
      const n = days[key] || 0;
      if (n > 0) { count += n; activeDays += 1; }
      let lvl = 0;
      if (n > 0) {
        const ratio = n / max;
        lvl = ratio > 0.75 ? 4 : ratio > 0.5 ? 3 : ratio > 0.25 ? 2 : 1;
      }
      cells.push(`<div class="heat-cell ${lvl ? 'l' + lvl : ''}" title="${key}：完成 ${n} 个任务"></div>`);
      cursor.setDate(cursor.getDate() + 1);
    }

    container.innerHTML = cells.join('');

    if (statsEl) {
      const streak = state.heat ? state.heat.streak : 0;
      statsEl.innerHTML = `
        <span><b>${count}</b> 年度完成</span>
        <span><b>${activeDays}</b> 活跃天数</span>
        <span><b>${streak}</b> 连续天数</span>
        <span><b>${state.meta.features && state.meta.features.heatmap === false ? '降级' : '精确'}</b> 统计方式</span>`;
    }
    if (legendEl) {
      legendEl.innerHTML = `少 <i style="background:var(--heat-0)"></i><i style="background:var(--heat-1)"></i>
        <i style="background:var(--heat-2)"></i><i style="background:var(--heat-3)"></i>
        <i style="background:var(--heat-4)"></i> 多`;
    }
  }

  // ============================================================
  // 今日任务
  // ============================================================
  function renderTodayView() {
    const all = state.tasks;
    const dueToday = sortTasks(all.filter((t) => !t.completed && !isRecurring(t) && isToday(t)));
    const overdue = sortTasks(all.filter(isOverdue));
    const checkins = sortTasks(all.filter(isRecurringDue));
    const doneToday = all.filter((t) => t.completed && isoDay(t.completed_at || t.created_at) === todayStr());
    const totalDue = dueToday.length + overdue.length + checkins.length + doneToday.length;
    const rate = totalDue ? Math.round((doneToday.length / totalDue) * 100) : 0;

    $('#todaySummary').innerHTML = `
      <div class="summary-card primary">
        <span class="summary-label">今日待办</span>
        <div class="summary-value">${dueToday.length}</div>
      </div>
      <div class="summary-card danger">
        <span class="summary-label">已逾期</span>
        <div class="summary-value">${overdue.length}</div>
      </div>
      <div class="summary-card success">
        <span class="summary-label">今日已完成</span>
        <div class="summary-value">${doneToday.length}</div>
      </div>
      <div class="summary-card">
        <span class="summary-label">今日完成率</span>
        <div class="summary-value">${rate}%</div>
      </div>`;

    fillList('#todayCheckinList', '#todayCheckinEmpty', checkins, { checkin: true });
    fillList('#todayDueList', '#todayDueEmpty', dueToday);
    fillList('#todayOverdueList', '#todayOverdueEmpty', overdue);
    fillList('#todayDoneList', '#todayDoneEmpty', doneToday);

    $('#todayCheckinSub').textContent = checkins.length
      ? `${checkins.length} 项 · 打卡后排到下一周期`
      : '无';
    $('#todayDueSub').textContent = `${dueToday.length} 项`;
    $('#todayOverdueSub').textContent = `${overdue.length} 项 · 建议优先处理`;
    $('#todayDoneSub').textContent = `${doneToday.length} 项`;
    const postponeBtn = $('#btnPostponeOverdue');
    if (postponeBtn) postponeBtn.hidden = !overdue.length;
  }

  // 批量 / 单条顺延逾期任务到今天（后端只接受未完成、非重复、确实逾期的任务）
  async function postponeTasks(ids) {
    const list = (Array.isArray(ids) ? ids : [ids])
      .map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (!list.length) {
      toast('没有需要顺延的逾期任务', 'warn');
      return;
    }
    try {
      const json = await postJSON('/api/tasks/postpone', { ids: list });
      const n = (json.data && json.data.updated) || 0;
      toast(n ? `已将 ${n} 个任务顺延到今天` : '没有可顺延的逾期任务', n ? 'ok' : 'warn');
      await loadTasks(true);
      renderCurrentView();
    } catch (err) {
      toast('顺延失败：' + err.message, 'err');
    }
  }

  function fillList(listSel, emptySel, items, opts) {
    const ul = $(listSel);
    const empty = $(emptySel);
    if (!ul || !empty) return;
    if (!items.length) {
      ul.innerHTML = '';
      empty.hidden = false;
      return;
    }
    empty.hidden = true;
    ul.innerHTML = items.map((t) => taskRow(t, opts)).join('');
  }

  // ============================================================
  // 任务行（列表复用）
  //   opts.checkin = true 时表示「今日待打卡」：不显示逾期红色，
  //   截止位置统一显示“今日打卡”，完成后由后端生成下一周期
  // ============================================================
  function taskRow(t, opts) {
    opts = (opts && typeof opts === 'object') ? opts : {};
    const checkin = !!opts.checkin;
    const cat = t.category || '未分类';
    const color = t.category ? catColor(t.category) : '#94a3b8';
    const overdue = !checkin && isOverdue(t);
    const repeat = t.repeat_type && t.repeat_type !== 'none'
      ? `<span class="repeat-tag">${icon('repeat')}${REPEAT_LABEL[t.repeat_type]}</span>` : '';
    const sub = t.subtask_total
      ? `<span class="sub-progress">${icon('subtask')}${t.subtask_done}/${t.subtask_total}</span>` : '';

    return `
      <li class="task ${t.completed ? 'done' : ''} ${overdue ? 'overdue' : ''} ${checkin ? 'checkin' : ''}" data-id="${t.id}">
        <button class="task-check" data-act="toggle" aria-label="${t.completed ? '标记未完成' : '标记完成'}">${icon('check')}</button>
        <span class="pri ${esc(t.priority)}">${esc(t.priority)}</span>
        <span class="task-title" data-act="open">${esc(t.title)}</span>
        <span class="cat-pill" style="background:${color}18;color:${color}">${esc(cat)}</span>
        ${repeat}
        ${sub}
        <span class="due ${isToday(t) || checkin ? 'today' : ''}">${icon('calendar')}${checkin ? '今日打卡' : dueLabel(t)}</span>
        ${overdue ? '<button class="task-mini-btn" data-act="postpone" type="button" title="把截止日期顺延到今天">顺延</button>' : ''}
        ${t.completed ? '<span class="done-tag">已完成</span>' : ''}
        <span class="task-acts">
          <button class="icon-btn" data-act="edit" aria-label="编辑">${icon('edit')}</button>
          <button class="icon-btn danger" data-act="del" aria-label="删除">${icon('trash')}</button>
        </span>
      </li>`;
  }

  // ============================================================
  // 全部任务（列表 / 看板）
  // ============================================================
  function renderTasksView() {
    // 模式切换
    const isKanban = state.taskMode === 'kanban';
    $('#listMode').hidden = isKanban;
    $('#kanbanMode').hidden = !isKanban;
    $$('#taskMode .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.mode === state.taskMode));

    renderCatChips();
    if (isKanban) renderKanban();
    else { renderTabs(); renderList(); }
  }

  function renderCatChips() {
    const el = $('#catChips');
    if (!el) return;
    const names = ['全部', ...state.categories.map((c) => c.name), '未分类'];
    el.innerHTML = names.map((n) => {
      const color = n === '全部' ? '' : n === '未分类' ? '#94a3b8' : catColor(n);
      const style = color ? `style="--chip-color:${color}"` : '';
      return `<button class="chip ${state.cat === n ? 'active' : ''}" data-cat="${esc(n)}" ${style}>${esc(n)}</button>`;
    }).join('');
  }

  function renderTabs() {
    const base = catFiltered();
    $('#cAll').textContent = base.length;
    $('#cToday').textContent = base.filter(isToday).length;
    $('#cPending').textContent = base.filter((t) => !t.completed).length;
    $('#cDone').textContent = base.filter((t) => t.completed).length;
    $('#cOverdue').textContent = base.filter(isOverdue).length;
    $$('#tabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === state.tab));
  }

  function renderList() {
    const list = visibleTasks();
    const total = list.length;
    const maxPage = Math.max(1, Math.ceil(total / state.pageSize));
    if (state.page > maxPage) state.page = maxPage;
    const start = (state.page - 1) * state.pageSize;
    const pageItems = list.slice(start, start + state.pageSize);

    const ul = $('#taskList');
    const empty = $('#emptyState');

    if (!pageItems.length) {
      ul.innerHTML = '';
      empty.hidden = false;
      const kw = state.search.trim();
      $('#emptyTitle').textContent = kw ? `没有匹配「${kw}」的任务` : '这里还没有任务';
      $('#emptyText').textContent = kw ? '换个关键词试试，或清空搜索。' : '点「新建任务」添加第一条。';
    } else {
      empty.hidden = true;
      ul.innerHTML = pageItems.map(taskRow).join('');
    }

    $('#footInfo').textContent = `共 ${total} 个任务`;
    const pager = $('#pager');
    if (maxPage <= 1) { pager.innerHTML = ''; return; }

    const nums = [];
    for (let p = 1; p <= maxPage; p++) {
      if (p === 1 || p === maxPage || Math.abs(p - state.page) <= 1) nums.push(p);
      else if (nums[nums.length - 1] !== '…') nums.push('…');
    }
    pager.innerHTML = `
      <button class="page-btn" data-page="${state.page - 1}" ${state.page === 1 ? 'disabled' : ''}>${icon('left')}</button>
      ${nums.map((p) => (p === '…' ? '<span style="padding:0 4px">…</span>'
        : `<button class="page-btn ${p === state.page ? 'active' : ''}" data-page="${p}">${p}</button>`)).join('')}
      <button class="page-btn" data-page="${state.page + 1}" ${state.page === maxPage ? 'disabled' : ''}>${icon('right')}</button>`;
  }

  // ---------- 看板 ----------
  function statusOf(t) {
    if (t.status) return t.status;
    return t.completed ? 'done' : 'todo';
  }

  function renderKanban() {
    const cols = { todo: [], doing: [], done: [] };
    catFiltered().forEach((t) => {
      const st = statusOf(t);
      (cols[st] || cols.todo).push(t);
    });

    ['todo', 'doing', 'done'].forEach((st) => {
      const body = $(`[data-drop="${st}"]`);
      if (!body) return;
      const items = sortTasks(cols[st]);
      body.innerHTML = items.length ? items.map((t) => {
        const color = t.category ? catColor(t.category) : '#94a3b8';
        const sub = t.subtask_total
          ? `<span class="sub-progress">${t.subtask_done}/${t.subtask_total}</span>` : '';
        const repeat = t.repeat_type && t.repeat_type !== 'none'
          ? `<span class="repeat-tag">${icon('repeat')}${REPEAT_LABEL[t.repeat_type]}</span>` : '';
        return `
          <div class="kanban-card" draggable="true" data-task-id="${t.id}">
            <div class="kanban-card-title">${esc(t.title)}</div>
            <div class="kanban-card-meta">
              <span class="pri ${esc(t.priority)}">${esc(t.priority)}</span>
              <span style="color:${color}">${esc(t.category || '未分类')}</span>
              ${t.due_date ? `<span>${esc(dueLabel(t))}</span>` : ''}
              ${sub}${repeat}
            </div>
          </div>`;
      }).join('') : '<div class="kanban-empty">暂无任务</div>';
    });

    $('#kbTodoCount').textContent = cols.todo.length;
    $('#kbDoingCount').textContent = cols.doing.length;
    $('#kbDoneCount').textContent = cols.done.length;

    bindKanbanDrag();
  }

  function bindKanbanDrag() {
    $$('.kanban-card').forEach((card) => {
      card.addEventListener('dragstart', (e) => {
        card.classList.add('dragging');
        e.dataTransfer.setData('text/plain', card.dataset.taskId);
        e.dataTransfer.effectAllowed = 'move';
      });
      card.addEventListener('dragend', () => card.classList.remove('dragging'));
      card.addEventListener('click', () => openDetail(Number(card.dataset.taskId)));
    });

    $$('.kanban-col-body').forEach((col) => {
      col.addEventListener('dragover', (e) => {
        e.preventDefault();
        col.classList.add('drag-over');
      });
      col.addEventListener('dragleave', () => col.classList.remove('drag-over'));
      col.addEventListener('drop', async (e) => {
        e.preventDefault();
        col.classList.remove('drag-over');
        const id = Number(e.dataTransfer.getData('text/plain'));
        const target = col.dataset.drop;
        const task = state.tasks.find((t) => t.id === id);
        if (!task || statusOf(task) === target) return;

        // 未迁移时数据库没有 status 字段，只能表达"完成/未完成"
        if (!state.meta.features || !state.meta.features.status) {
          if (target === 'done' || task.completed) {
            await toggleTask(task);
          } else {
            toast('数据库未启用看板状态，请先执行 V3 迁移 SQL', 'warn');
          }
          return;
        }

        try {
          await patchJSON(`${API.tasks}/${task.id}`, { status: target });
          task.status = target;
          task.completed = target === 'done';
          toast(`已移动到「${STATUS_LABEL[target]}」`);
          await loadTasks(true);
          renderKanban();
        } catch (err) {
          toast('移动失败：' + err.message, 'err');
        }
      });
    });
  }

  // ============================================================
  // 日历中心
  // ============================================================
  function renderCalendar() {
    const d = state.calDate;
    const year = d.getFullYear();
    const month = d.getMonth();
    $('#calTitle').textContent = state.calView === 'day'
      ? `${year}年${month + 1}月${d.getDate()}日`
      : `${year}年${month + 1}月`;

    if (state.calView === 'month') renderMonthView(year, month);
    else if (state.calView === 'week') renderWeekView(d);
    else renderDayView(d);
  }

  function taskDots(list, limit) {
    const shown = list.slice(0, limit);
    return shown.map((t) => `
      <div class="cal-task-dot pri-${esc(t.priority)}" data-task-id="${t.id}" title="${esc(t.title)}">
        ${esc(t.title)}
      </div>`).join('') +
      (list.length > limit ? `<div style="font-size:10px;color:var(--text-3)">+${list.length - limit} 更多</div>` : '');
  }

  function renderMonthView(year, month) {
    const body = $('#calendarBody');
    const firstDay = new Date(year, month, 1);
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const startWeekday = (firstDay.getDay() + 6) % 7;
    const prevDays = new Date(year, month, 0).getDate();
    const today = todayStr();

    let html = '<div class="cal-grid">';
    WEEK_MON.forEach((w) => { html += `<div class="cal-head-cell">${w}</div>`; });

    for (let i = startWeekday - 1; i >= 0; i--) {
      html += `<div class="cal-cell other-month"><div class="cal-day-num">${prevDays - i}</div></div>`;
    }

    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${year}-${pad(month + 1)}-${pad(day)}`;
      const list = state.tasks.filter((t) => t.due_date === dateStr && !t.completed);
      html += `<div class="cal-cell ${dateStr === today ? 'today' : ''}" data-date="${dateStr}">
        <div class="cal-day-num">${day}</div>
        ${taskDots(sortTasks(list), 3)}
      </div>`;
    }

    const total = startWeekday + daysInMonth;
    const rest = (7 - (total % 7)) % 7;
    for (let i = 1; i <= rest; i++) {
      html += `<div class="cal-cell other-month"><div class="cal-day-num">${i}</div></div>`;
    }
    html += '</div>';
    body.innerHTML = html;
    bindCalTaskClick(body);
  }

  function renderWeekView(d) {
    const body = $('#calendarBody');
    const start = new Date(d);
    start.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    const today = todayStr();

    let html = '<div class="cal-grid">';
    WEEK_MON.forEach((w) => { html += `<div class="cal-head-cell">${w}</div>`; });
    for (let i = 0; i < 7; i++) {
      const day = new Date(start);
      day.setDate(start.getDate() + i);
      const key = dayStr(day);
      const list = state.tasks.filter((t) => t.due_date === key && !t.completed);
      html += `<div class="cal-cell ${key === today ? 'today' : ''}" data-date="${key}" style="min-height:130px">
        <div class="cal-day-num">${day.getMonth() + 1}/${day.getDate()}</div>
        ${taskDots(sortTasks(list), 5)}
      </div>`;
    }
    html += '</div>';
    body.innerHTML = html;
    bindCalTaskClick(body);
  }

  function renderDayView(d) {
    const body = $('#calendarBody');
    const key = dayStr(d);
    const list = sortTasks(state.tasks.filter((t) => t.due_date === key));

    body.innerHTML = `
      <div style="padding:8px 4px">
        <div style="display:flex;align-items:center;gap:10px;margin-bottom:16px">
          <h3>${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${WEEK[d.getDay()]}</h3>
          <span class="card-sub">${list.length} 个任务</span>
        </div>
        <ul class="task-list">${list.length ? list.map(taskRow).join('') : ''}</ul>
        ${list.length ? '' : '<div class="empty-state"><h3>这一天没有任务</h3><p>点击「新建任务」安排在当天。</p></div>'}
      </div>`;
  }

  function bindCalTaskClick(root) {
    $$('.cal-task-dot', root).forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        openDetail(Number(el.dataset.taskId));
      });
    });
  }

  // ============================================================
  // 我的计划
  // ============================================================
  function renderPlan() {
    const body = $('#planBody');
    const hint = $('#planHint');
    $$('#planTabs .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.plan === state.planTab));
    if (!body) return;

    if (state.planTab === 'repeat') {
      const list = sortTasks(state.tasks.filter((t) => t.repeat_type && t.repeat_type !== 'none'));
      hint.textContent = `${list.length} 个重复任务`;
      body.innerHTML = list.length
        ? `<div class="plan-group">
            <div class="plan-group-head"><h4>重复任务系列</h4><span class="plan-badge">完成后自动生成下一次</span></div>
            <ul class="task-list">${list.map(taskRow).join('')}</ul>
          </div>`
        : emptyPlan('还没有重复任务', '新建任务时把「重复」设为每天 / 每周 / 每月即可。');
      return;
    }

    if (state.planTab === 'nodate') {
      const list = sortTasks(state.tasks.filter((t) => !t.due_date && !t.completed));
      hint.textContent = `${list.length} 个待安排任务`;
      body.innerHTML = list.length
        ? `<div class="plan-group">
            <div class="plan-group-head"><h4>待安排日期</h4><span class="plan-badge">建议尽快定下时间</span></div>
            <ul class="task-list">${list.map(taskRow).join('')}</ul>
          </div>`
        : emptyPlan('没有待安排的任务', '所有任务都有明确的截止日期。');
      return;
    }

    // 未来安排：按日期分组
    const today = todayStr();
    const overdue = sortTasks(state.tasks.filter(isOverdue));
    const upcoming = state.tasks.filter((t) => !t.completed && t.due_date && t.due_date >= today);
    const groups = new Map();
    upcoming.forEach((t) => {
      if (!groups.has(t.due_date)) groups.set(t.due_date, []);
      groups.get(t.due_date).push(t);
    });

    const keys = Array.from(groups.keys()).sort();
    hint.textContent = `${upcoming.length} 个待完成，分布在 ${keys.length} 天`;

    let html = '';
    if (overdue.length) {
      html += `<div class="plan-group overdue">
        <div class="plan-group-head"><h4>已逾期</h4><span class="plan-date">先处理这些</span><span class="plan-badge">${overdue.length} 项</span>
          <button class="btn-secondary btn-xs" type="button" data-postpone-overdue>一键顺延到今天</button></div>
        <ul class="task-list">${overdue.map((t) => taskRow(t)).join('')}</ul>
      </div>`;
    }
    keys.forEach((k) => {
      const list = sortTasks(groups.get(k));
      const label = k === today ? '今天' : k === addDays(today, 1) ? '明天' : WEEK[new Date(k + 'T00:00:00').getDay()];
      html += `<div class="plan-group">
        <div class="plan-group-head">
          <h4>${label}</h4>
          <span class="plan-date">${fmtDate(k)}</span>
          <span class="plan-badge">${list.length} 项</span>
        </div>
        <ul class="task-list">${list.map(taskRow).join('')}</ul>
      </div>`;
    });

    body.innerHTML = html || emptyPlan('近期没有安排', '去「全部任务」里给任务加上截止日期吧。');
  }

  function emptyPlan(title, desc) {
    return `<div class="card"><div class="empty-state">
      <svg class="icon empty-icon"><use href="#i-target"/></svg>
      <h3>${esc(title)}</h3><p>${esc(desc)}</p>
    </div></div>`;
  }

  // ============================================================
  // 专注中心（番茄钟）
  // ============================================================
  // ---------- 番茄钟绑定任务 ----------
  function pomTaskStorageRead() {
    try {
      const raw = localStorage.getItem(LS.pomTask);
      if (!raw) return null;
      const o = JSON.parse(raw);
      if (!o || o.id == null || o.id === '') return null;
      return { id: o.id, title: String(o.title || '') };
    } catch (_) { return null; }
  }

  function pomTaskStorageWrite(taskId, taskTitle) {
    try {
      if (taskId == null) localStorage.removeItem(LS.pomTask);
      else localStorage.setItem(LS.pomTask, JSON.stringify({ id: taskId, title: taskTitle || '' }));
    } catch (_) {}
  }

  function findTaskById(id) {
    if (id == null) return null;
    return state.tasks.find((t) => String(t.id) === String(id)) || null;
  }

  function pomTaskLabel(t) {
    const today = todayStr();
    let title = t.title || '未命名任务';
    if (title.length > 24) title = title.slice(0, 24) + '…';
    if (!(t.completed || t.status === 'done')) {
      if (t.due_date && t.due_date < today) title += '（逾期 ' + t.due_date.slice(5) + '）';
      else if (t.due_date === today) title += '（今天）';
    }
    return title;
  }

  function renderPomTask() {
    const sel = $('#pomTaskSelect');
    if (!sel) return;
    const p = state.pom;
    const cur = p.taskId == null ? '' : String(p.taskId);

    const active = state.tasks.filter((t) => !(t.completed || t.status === 'done'));
    const done = state.tasks.filter((t) => t.completed || t.status === 'done');
    active.sort((a, b) => {
      const ad = a.due_date || '9999-99-99';
      const bd = b.due_date || '9999-99-99';
      if (ad !== bd) return ad < bd ? -1 : 1;
      return (PRI_RANK[a.priority] ?? 9) - (PRI_RANK[b.priority] ?? 9);
    });
    // 当前绑定任务若被挤到 60 条以外，提到首位，保证下拉能选中它
    if (cur) {
      const idx = active.findIndex((t) => String(t.id) === cur);
      if (idx > 59) active.unshift(active.splice(idx, 1)[0]);
    }
    done.sort((a, b) => String(b.completed_at || '').localeCompare(String(a.completed_at || '')));
    const doneShown = done.slice(0, 12);
    const optHtml = (t) => `<option value="${esc(String(t.id))}">${esc(pomTaskLabel(t))}</option>`;

    let html = '<option value="">不绑定任务（自由专注）</option>';
    if (p.taskId != null && !findTaskById(p.taskId)) {
      // 绑定任务已不在当前列表（删除 / 离线缓存过期）时保留展示，避免静默跳回自由专注
      html += `<optgroup label="已绑定的任务"><option value="${esc(String(p.taskId))}">${esc(p.taskTitle || ('任务 #' + p.taskId))}</option></optgroup>`;
    }
    if (active.length) {
      html += `<optgroup label="进行中的任务（${active.length}）">${active.slice(0, 60).map(optHtml).join('')}</optgroup>`;
    }
    if (doneShown.length) {
      html += `<optgroup label="已完成的任务（最近 ${doneShown.length} 个）">${doneShown.map(optHtml).join('')}</optgroup>`;
    }
    sel.innerHTML = html;
    sel.value = cur;
    if (sel.value !== cur) sel.value = '';
    sel.disabled = !!p.running;

    const hint = $('#pomTaskHint');
    if (hint) {
      if (p.running && p.taskId != null) {
        hint.textContent = '正在专注：' + (p.taskTitle || ('任务 #' + p.taskId)) + '（计时中不可切换）';
      } else if (p.taskId != null) {
        const acc = ((state.pomStats && state.pomStats.byTask) || [])
          .find((g) => g.taskId != null && String(g.taskId) === String(p.taskId));
        hint.textContent = '本次专注将计入「' + (p.taskTitle || ('任务 #' + p.taskId)) + '」' +
          (acc && acc.minutes ? ' · 近 30 天已累计 ' + acc.minutes + ' 分钟' : '');
      } else {
        hint.textContent = '选择任务后，完成的专注时长会累计到该任务名下';
      }
      hint.classList.toggle('is-bound', p.taskId != null);
    }
  }

  function syncPomTaskBinding() {
    const p = state.pom;
    if (p.taskId != null) {
      const t = findTaskById(p.taskId);
      if (t) {
        p.taskTitle = t.title || p.taskTitle;
        pomTaskStorageWrite(p.taskId, p.taskTitle);
      } else if (!p.running && !state.offline) {
        // 任务被删除且当前没有进行中的计时：解绑，避免完成时服务端 404 丢掉整条专注记录
        p.taskId = null;
        p.taskTitle = '';
        pomTaskStorageWrite(null, '');
      }
    }
    renderPomTask();
  }

  function onPomTaskSelectChange() {
    const p = state.pom;
    const sel = $('#pomTaskSelect');
    if (!sel) return;
    if (p.running) { renderPomTask(); return; }
    const raw = sel.value;
    if (!raw) {
      p.taskId = null;
      p.taskTitle = '';
    } else {
      const t = findTaskById(raw);
      p.taskId = t ? t.id : (Number(raw) || raw);
      p.taskTitle = t ? (t.title || '') : (p.taskTitle || ('任务 #' + raw));
    }
    pomTaskStorageWrite(p.taskId, p.taskTitle);
    if (p.sessionId) pomSave();
    renderPomTask();
  }

  function pomDurations() {
    // 读时长设置也可能被存储限制波及，失败就用默认值，绝不抛错打断启动
    const num = (key, def) => {
      try { return Number(localStorage.getItem(key)) || def; } catch (_) { return def; }
    };
    return {
      focus: num(LS.pomFocus, 25) * 60,
      short: num(LS.pomShort, 5) * 60,
      long: num(LS.pomLong, 15) * 60
    };
  }

  function updatePomDisplay() {
    const p = state.pom;
    const total = p.totalSeconds || 1;
    const m = Math.floor(p.seconds / 60);
    const s = p.seconds % 60;
    const timeEl = $('#pomTime');
    if (timeEl) timeEl.textContent = `${pad(m)}:${pad(s)}`;

    const circumference = 2 * Math.PI * 118;
    const progress = Math.min(1, Math.max(0, 1 - p.seconds / total));
    const ring = $('#pomProgress');
    if (ring) {
      ring.style.strokeDasharray = circumference;
      ring.style.strokeDashoffset = circumference * (1 - progress);
    }
    const btn = $('#pomStart');
    if (btn) btn.innerHTML = p.running ? icon('pause') : icon('play');
    updateMiniPom();
  }

  /* ---------- 计时状态持久化（刷新后可恢复） ----------
     这一层必须“不可静默失败”：
       · 浏览器禁用/限制存储时，单靠 localStorage 会静默丢失，界面就退回 25:00
       · 因此同时写 sessionStorage，读时任一命中即可恢复
       · 写完立即回读校验，失败才提示用户，不再假装成功
  ------------------------------------------------------ */
  const POM_PROBE = 'tm_pom_probe';        // 存储可用性探针（判断刷新后存储是否被清空）
  const POM_GUARD = 'tm_pom_logged_';      // 同一 sessionId 只记一次的幂等标记

  function storeSet(key, val) {
    let ok = false;
    try { localStorage.setItem(key, val); ok = localStorage.getItem(key) === val; } catch (_) {}
    // 双写：某些环境（无痕/受限 WebView）只允许其一存活
    try { sessionStorage.setItem(key, val); } catch (_) {}
    return ok;
  }

  function storeGet(key) {
    try { const v = localStorage.getItem(key); if (v !== null) return v; } catch (_) {}
    try { return sessionStorage.getItem(key); } catch (_) { return null; }
    return null;
  }

  function storeDel(key) {
    try { localStorage.removeItem(key); } catch (_) {}
    try { sessionStorage.removeItem(key); } catch (_) {}
  }

  function pomStorageBroken() {
    return !!(state.pomStoreDead || state.pomStorageCleared);
  }

  function pomNotifyStorageBroken() {
    if (state.pomStoreWarned) return;
    state.pomStoreWarned = true;
    // 延后一点，避免被初始化末尾的其它提示盖掉；同时在番茄钟页留一条常驻说明
    setTimeout(() => toast('此浏览器刷新后会清空本地存储，计时无法恢复（常见于无痕模式）', 'warn'), 1500);
  }

  /* 刷新后存储是否被清空：上一次加载留下的探针还在吗 */
  function pomProbeStorage() {
    let prev = null;
    try { prev = localStorage.getItem(POM_PROBE) || sessionStorage.getItem(POM_PROBE); } catch (_) {}
    if (!prev && !state.pomStoreDead) {
      // 记录刷新类型：reload 时探针缺失 = 存储跨刷新被清掉
      try {
        const nav = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
        state.pomNavType = nav ? nav.type : 'navigate';
      } catch (_) { state.pomNavType = 'unknown'; }
      if (state.pomNavType === 'reload') state.pomStorageCleared = true;
    }
    storeSet(POM_PROBE, String(Date.now()));
  }

  /* 诊断：控制台执行 __pomDiag()，或在地址后加 ?pomdiag=1 直接看提示 */
  window.__pomDiag = () => {
    const p = state.pom;
    let probeL = null, probeS = null;
    try { probeL = localStorage.getItem(POM_PROBE); } catch (_) {}
    try { probeS = sessionStorage.getItem(POM_PROBE); } catch (_) {}
    return {
      storageClearedOnReload: state.pomStorageCleared,
      navType: state.pomNavType,
      probeLocal: !!probeL,
      probeSession: !!probeS,
      raw: storeGet(LS.pomState),
      running: !!p.running,
      remainsMs: p.running && p.endsAt ? Math.max(0, p.endsAt - Date.now()) : p.remainMs,
      endsAt: p.endsAt,
      now: Date.now(),
      sessionId: p.sessionId
    };
  };

  function pomSave() {
    const p = state.pom;
    // 从未开始过、且没暂停过，就不写存储，避免刷新后冒出个“已暂停”
    if (!p.sessionId && !p.running) {
      storeDel(LS.pomState);
      return;
    }
    // 运行中：把“此刻真实剩余”同步进状态，这样即使只剩 remainMs 也能恢复到正确位置
    const remainMs = p.running && p.endsAt ? Math.max(0, p.endsAt - Date.now()) : Math.max(0, p.remainMs);
    if (p.running) p.remainMs = remainMs;

    const ok = storeSet(LS.pomState, JSON.stringify({
      v: 2,
      mode: p.mode,
      running: !!p.running,
      endsAt: p.endsAt || null,
      remainMs: remainMs,
      totalMs: (p.totalSeconds || 0) * 1000,
      sessionId: p.sessionId || null,
      taskId: p.taskId == null ? null : p.taskId,
      taskTitle: p.taskTitle || '',
      savedAt: Date.now()
    }));
    if (!ok) { state.pomStoreDead = true; pomNotifyStorageBroken(); }
  }

  function pomClearSaved() {
    storeDel(LS.pomState);
  }

  /* 剩余毫秒：运行中按结束时间戳算，暂停时用保存的剩余量 */
  function pomRemainMs() {
    const p = state.pom;
    if (p.running && p.endsAt) return Math.max(0, p.endsAt - Date.now());
    return Math.max(0, p.remainMs);
  }

  function pomStartInterval() {
    const p = state.pom;
    if (p.timer) clearInterval(p.timer);
    p.timer = setInterval(pomTick, 500);
  }

  function pomTick() {
    const p = state.pom;
    if (!p.running) return;
    const remain = pomRemainMs();
    p.seconds = Math.ceil(remain / 1000);
    p.remainMs = Math.max(0, remain);
    updatePomDisplay();
    // 兜底续存：每 5 秒把最新剩余量落一次，避免“只在开始时写过一次”
    p.ticks = (p.ticks || 0) + 1;
    if (p.ticks % 10 === 0) pomSave();
    if (remain <= 0) pomComplete();
  }

  /* 结束只处理一次：清状态 → 记一次专注 → 切到下一个模式 */
  function pomComplete() {
    const p = state.pom;
    if (p.completing) return;
    p.completing = true;

    p.running = false;
    p.endsAt = null;
    if (p.timer) { clearInterval(p.timer); p.timer = null; }
    p.remainMs = 0;
    p.seconds = 0;
    updatePomDisplay();

    const mode = p.mode;
    const minutes = Math.max(1, Math.round(p.totalSeconds / 60));
    const sid = p.sessionId;
    const boundTaskId = p.taskId;
    const boundTitle = p.taskTitle;

    // 同一 sessionId 只允许写一条专注记录（刷新/多标签页也不会重复累计）
    let alreadyLogged = false;
    if (sid) {
      const guardKey = POM_GUARD + sid;
      alreadyLogged = storeGet(guardKey) === '1';
      if (!alreadyLogged) storeSet(guardKey, '1');
    }

    p.sessionId = null;
    pomClearSaved();

    if (mode === 'focus') {
      if (!alreadyLogged) logPomodoro(minutes, boundTaskId);
      toast(boundTaskId != null
        ? `「${boundTitle || ('任务 #' + boundTaskId)}」专注 ${minutes} 分钟完成，休息一下吧 ☕`
        : `专注 ${minutes} 分钟完成，休息一下吧 ☕`);
      setPomMode('short');
    } else {
      toast('休息结束，继续加油 💪');
      setPomMode('focus');
    }
    p.completing = false;
  }

  function setPomMode(mode) {
    const p = state.pom;
    stopPomTimer();
    p.mode = mode;
    const d = pomDurations();
    p.remainMs = d[mode] * 1000;
    p.seconds = d[mode];
    p.totalSeconds = d[mode];
    p.sessionId = null;
    pomClearSaved();
    $$('.pom-mode').forEach((b) => b.classList.toggle('active', b.dataset.pmode === mode));
    updatePomDisplay();
    renderPomTask();
  }

  function startPomTimer() {
    const p = state.pom;
    if (p.running) { pausePomTimer(); return; }

    if (!p.remainMs || p.remainMs <= 0) p.remainMs = p.totalSeconds * 1000;
    if (!p.sessionId) p.sessionId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    // 绑定的任务若在开始前被删除：解绑并提示，避免完成后记录被服务端拒绝
    if (p.taskId != null && !findTaskById(p.taskId) && !state.offline) {
      p.taskId = null;
      p.taskTitle = '';
      pomTaskStorageWrite(null, '');
      toast('原绑定任务已不存在，本次改为自由专注', 'warn');
    }

    p.endsAt = Date.now() + p.remainMs;
    p.running = true;
    p.ticks = 0;
    p.seconds = Math.ceil(p.remainMs / 1000);
    pomStartInterval();
    pomSave();
    updatePomDisplay();
    renderPomTask();
  }

  function pausePomTimer() {
    const p = state.pom;
    p.remainMs = pomRemainMs();
    p.running = false;
    p.endsAt = null;
    if (p.timer) { clearInterval(p.timer); p.timer = null; }
    p.seconds = Math.ceil(p.remainMs / 1000);
    pomSave();
    updatePomDisplay();
    renderPomTask();
  }

  function stopPomTimer() {
    const p = state.pom;
    p.running = false;
    p.endsAt = null;
    if (p.timer) { clearInterval(p.timer); p.timer = null; }
    updatePomDisplay();
  }

  function resetPomTimer() {
    const p = state.pom;
    stopPomTimer();
    const d = pomDurations();
    p.remainMs = d[p.mode] * 1000;
    p.seconds = d[p.mode];
    p.totalSeconds = d[p.mode];
    p.sessionId = null;
    pomClearSaved();
    updatePomDisplay();
    renderPomTask();
  }

  /* 启动时恢复上次未结束的计时 */
  function pomRestore() {
    const p = state.pom;
    const d = pomDurations();
    pomProbeStorage();

    // 先读上次选择的任务（未开始计时也会记住），存档里有 taskId 时再以存档为准
    const savedTask = pomTaskStorageRead();
    if (savedTask) { p.taskId = savedTask.id; p.taskTitle = savedTask.title; }

    // 结构不合法/被截断的存档要丢掉，否则会一直被当成“没有存档”静默回落到满时长
    let saved = null;
    const raw = storeGet(LS.pomState);
    if (raw) {
      try { saved = JSON.parse(raw); } catch (_) { saved = null; }
      if (!saved || typeof saved !== 'object' || !saved.mode) {
        storeDel(LS.pomState);
        saved = null;
      }
    }

    if (!saved || !d[saved.mode]) {
      p.mode = 'focus';
      p.running = false;
      p.endsAt = null;
      p.sessionId = null;
      p.totalSeconds = d.focus;
      p.remainMs = d.focus * 1000;
      p.seconds = d.focus;
      if (state.pomStorageCleared) pomNotifyStorageBroken();
      else if (raw) toast('计时存档已损坏，已重置为默认时长', 'warn');
      updatePomDisplay();
      renderPomTask();
      return;
    }

    const totalMs = Number(saved.totalMs) > 0 ? Number(saved.totalMs) : d[saved.mode] * 1000;
    p.mode = saved.mode;
    p.totalSeconds = Math.max(1, Math.round(totalMs / 1000));
    p.sessionId = saved.sessionId || null;
    if (Object.prototype.hasOwnProperty.call(saved, 'taskId')) {
      if (saved.taskId == null) {
        p.taskId = null;
        p.taskTitle = '';
      } else {
        p.taskId = saved.taskId;
        p.taskTitle = saved.taskTitle || (findTaskById(saved.taskId) || {}).title || '';
      }
    }
    $$('.pom-mode').forEach((b) => b.classList.toggle('active', b.dataset.pmode === p.mode));

    const endsAt = Number(saved.endsAt);
    const hasEnds = Number.isFinite(endsAt) && endsAt > 0;
    const savedRemain = Number(saved.remainMs);
    const remainOk = Number.isFinite(savedRemain) && savedRemain > 0;

    if (saved.running && hasEnds) {
      let remain = endsAt - Date.now();
      // 时钟被改/时区跳跃时，剩余量不可能大于总时长，夹紧防止出现 3 小时倒计时
      if (remain > totalMs + 60 * 1000) remain = totalMs;
      if (remain > 0) {
        p.running = true;
        p.endsAt = endsAt;
        p.remainMs = remain;
        p.seconds = Math.ceil(remain / 1000);
        pomStartInterval();
      } else {
        // 离开期间已经走完：补一次完成处理（幂等，不会重复累计）
        p.running = true;
        p.endsAt = endsAt;
        p.remainMs = 0;
        p.seconds = 0;
        pomComplete();
      }
    } else if (saved.running) {
      // 只剩 running 却没有时间戳：恢复成“暂停在真实剩余量”，而不是退回满时长
      p.running = false;
      p.endsAt = null;
      p.remainMs = remainOk ? Math.min(savedRemain, totalMs) : totalMs;
      p.seconds = Math.ceil(p.remainMs / 1000);
    } else {
      p.running = false;
      p.endsAt = null;
      p.remainMs = remainOk ? Math.min(savedRemain, totalMs) : totalMs;
      p.seconds = Math.ceil(p.remainMs / 1000);
    }

    updatePomDisplay();
    renderPomTask();
    if (state.pomStorageCleared) pomNotifyStorageBroken();
  }

  async function logPomodoro(minutes, taskId) {
    try {
      await postJSON(API.pomodoro, {
        duration: minutes,
        type: 'focus',
        taskId: taskId != null ? Number(taskId) : null
      });
      await loadPomodoroStats();
    } catch (err) {
      if (err.code === 'NO_POMODORO_TABLE') {
        toast('专注记录未保存：数据库需执行 V3 迁移', 'warn');
      } else if (err.status === 404 || err.code === 'NOT_FOUND') {
        toast('绑定任务已不存在，专注记录未保存（请重新选择任务）', 'warn');
      } else {
        toast('专注记录保存失败：' + err.message, 'err');
      }
    }
  }

  function renderPomodoroStats() {
    const s = state.pomStats || {};
    const set = (sel, v) => { const el = $(sel); if (el) el.textContent = v; };
    set('#pomTodayCount', s.today || 0);
    set('#pomTotalCount', s.total || 0);
    set('#pomMinutesToday', s.minutesToday || 0);

    const hint = $('#pomSyncHint');
    if (hint) hint.textContent = pomStorageBroken()
      ? '本地存储被浏览器限制，刷新后计时无法恢复'
      : ((state.meta.features && state.meta.features.pomodoro === false)
        ? '未启用云端记录（需执行 V3 迁移）' : '已同步到数据库');

    renderPomWeekChart(s);
    renderPomHourChart(s);
    renderPomTaskRank(s);
    renderPomHistory(s);
    renderPomTask();
  }

  /* 近 7 天每日专注分钟（按天汇总，缺失的天补 0） */
  function renderPomWeekChart(s) {
    const box = $('#pomWeekChart');
    if (!box) return;
    const sub = $('#pomWeekSub');
    const map = new Map((s.daily || []).map((d) => [d.date, d]));
    const days = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const key = dayStr(d);
      const hit = map.get(key) || {};
      days.push({
        key,
        label: `${d.getMonth() + 1}/${d.getDate()}`,
        minutes: Number(hit.minutes) || 0,
        count: Number(hit.count) || 0,
        isToday: i === 0
      });
    }
    const total = days.reduce((a, b) => a + b.minutes, 0);
    if (sub) sub.textContent = total > 0 ? `合计 ${total} 分钟` : '近 7 天';
    if (total <= 0) {
      box.innerHTML = '<p class="pom-empty">近 7 天还没有完成的专注，开始第一个番茄钟吧</p>';
      return;
    }
    const max = Math.max(...days.map((d) => d.minutes), 1);
    box.innerHTML = days.map((d) => {
      const h = d.minutes > 0 ? Math.max(8, Math.round((d.minutes / max) * 100)) : 0;
      return `<div class="pom-bar-col${d.isToday ? ' is-today' : ''}" title="${d.label}：${d.minutes} 分钟 · ${d.count} 次">
        <span class="pom-bar-val">${d.minutes > 0 ? d.minutes : ''}</span>
        <div class="pom-bar-track"><div class="pom-bar${d.minutes > 0 ? '' : ' is-zero'}" style="height:${d.minutes > 0 ? h + '%' : '2px'}"></div></div>
        <span class="pom-bar-label">${d.isToday ? '今天' : d.label}</span>
      </div>`;
    }).join('');
  }

  /* 24 小时专注分布：用固定时区偏移统计，和自然日口径一致 */
  function renderPomHourChart(s) {
    const box = $('#pomHourChart');
    if (!box) return;
    const sub = $('#pomHourSub');
    const arr = Array.isArray(s.byHour) && s.byHour.length === 24
      ? s.byHour
      : Array.from({ length: 24 }, (_, h) => ({ hour: h, minutes: 0, count: 0 }));
    const total = arr.reduce((a, b) => a + (Number(b.minutes) || 0), 0);
    const peak = arr.reduce((best, cur) => ((Number(cur.minutes) || 0) > (Number(best.minutes) || 0) ? cur : best), arr[0]);
    if (sub) {
      sub.textContent = total > 0 && peak && peak.minutes > 0
        ? `最常在 ${pad(peak.hour)}:00–${pad((peak.hour + 1) % 24)}:00 专注`
        : '近 30 天';
    }
    if (total <= 0) {
      box.innerHTML = '<p class="pom-empty">还没有专注记录，完成后会自动统计常专注时段</p>';
      return;
    }
    const max = Math.max(...arr.map((h) => Number(h.minutes) || 0), 1);
    const bars = arr.map((h) => {
      const m = Number(h.minutes) || 0;
      const pct = m > 0 ? Math.max(8, Math.round((m / max) * 100)) : 0;
      const tip = `${pad(h.hour)}:00–${pad((h.hour + 1) % 24)}:00：${m} 分钟 · ${h.count || 0} 次`;
      return `<div class="pom-hour-col" title="${tip}"><div class="pom-hour-bar${m > 0 ? '' : ' is-zero'}" style="height:${m > 0 ? pct + '%' : '3px'}"></div></div>`;
    }).join('');
    box.innerHTML = `<div class="pom-hours">${bars}</div>
      <div class="pom-hour-axis"><span>0 时</span><span>6 时</span><span>12 时</span><span>18 时</span><span>23 时</span></div>`;
  }

  /* 每个任务的专注时长排行（含未绑定任务的汇总） */
  function renderPomTaskRank(s) {
    const box = $('#pomTaskRank');
    if (!box) return;
    const sub = $('#pomTaskRankSub');
    const list = Array.isArray(s.byTask) ? s.byTask : [];
    const total = Number(s.minutesTotal) || list.reduce((a, b) => a + (Number(b.minutes) || 0), 0);
    if (sub) sub.textContent = total > 0 ? `近 ${s.days || 30} 天 · 共 ${total} 分钟` : `近 ${s.days || 30} 天`;
    if (!list.length || total <= 0) {
      box.innerHTML = '<p class="pom-empty">还没有专注记录。在计时器下方选一个任务，完成一次专注后这里会显示每个任务的时长占比</p>';
      return;
    }
    const top = list.slice(0, 8);
    const max = Math.max(...top.map((g) => Number(g.minutes) || 0), 1);
    const rest = list.slice(8);
    const restMin = rest.reduce((a, b) => a + (Number(b.minutes) || 0), 0);
    box.innerHTML = top.map((g) => {
      const mins = Number(g.minutes) || 0;
      const pct = Math.max(4, Math.round((mins / max) * 100));
      const unbound = g.taskId == null;
      return `<div class="pom-rank-row${unbound ? ' is-unbound' : ''}">
        <div class="pom-rank-head">
          <span class="pom-rank-name" title="${esc(g.title || '')}">${esc(g.title || '未绑定任务')}</span>
          <span class="pom-rank-val">${mins} 分钟 · ${g.count || 0} 次 · ${g.share || 0}%</span>
        </div>
        <div class="pom-rank-track"><div class="pom-rank-fill" style="width:${pct}%"></div></div>
      </div>`;
    }).join('') + (rest.length
      ? `<p class="pom-rank-more">其余 ${rest.length} 个任务合计 ${restMin} 分钟</p>` : '');
  }

  /* 最近完成的专注记录（带绑定任务名） */
  function renderPomHistory(s) {
    const list = $('#pomHistory');
    if (!list) return;
    const recent = Array.isArray(s.recent) ? s.recent : [];
    if (!recent.length) {
      list.innerHTML = '<li class="pom-history-item" style="color:var(--text-3)">还没有专注记录，完成一次专注后会自动保存</li>';
      return;
    }
    const today = todayStr();
    const yKey = (() => { const d = new Date(); d.setDate(d.getDate() - 1); return dayStr(d); })();
    list.innerHTML = recent.map((r) => {
      const d = new Date(r.finishedAt);
      const ok = !isNaN(d.getTime());
      const key = ok ? dayStr(d) : '';
      const hm = ok ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : '';
      const dateLabel = key === today ? '今天' : (key === yKey ? '昨天' : (ok ? `${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : ''));
      const name = r.taskId == null ? '自由专注' : (r.taskTitle || '任务');
      return `<li class="pom-history-item">
        <span class="ph-dot"></span>
        <span class="ph-mode">${dateLabel} ${hm}</span>
        <span class="ph-min" title="${esc(name)}">${esc(name)}</span>
        <span class="ph-time">${Number(r.minutes) || 0} 分钟</span>
      </li>`;
    }).join('');
  }

  // ============================================================
  // 数据分析
  // ============================================================
  // ============================================================
  // 每周复盘（第 4 步新增）
  //   · 数据来自 GET /api/review/weekly?week=YYYY-MM-DD（周一~周日，服务端按归属过滤）
  //   · 前端只做：周切换、指标/图表渲染、可选 AI 点评（失败不影响数据展示）
  // ============================================================
  const safeColor = (c) => (/^#[0-9a-fA-F]{3,8}$/.test(String(c || '')) ? c : '#7c6cf0');
  const fmtMd = (dateStr) => {
    if (!dateStr) return '';
    const [, m, d] = dateStr.split('-').map(Number);
    return `${m}/${d}`;
  };
  const fmtYmd = (dateStr) => String(dateStr || '').replace(/-/g, '.');

  function wrDeltaText(cur, prev, unit = '') {
    const diff = Number(cur || 0) - Number(prev || 0);
    if (!diff) return { text: '与上周持平', dir: 'flat' };
    return { text: `较上周 ${diff > 0 ? '+' : '−'}${Math.abs(diff)}${unit}`, dir: diff > 0 ? 'up' : 'down' };
  }

  async function loadWeeklyReview(force = false) {
    const r = state.review;
    const now = Date.now();
    // 8 秒内重复进入 / 窗口缩放不重复请求；手动切周、点重试时 force=true
    if (!force && r.data && now - r.fetchedAt < 8000) { renderWeeklyReview(); return; }

    const seq = ++r.seq;
    const anchor = r.week || todayStr();
    const prevStart = r.data && r.data.week ? r.data.week.start : '';
    r.loading = true;
    r.error = null;
    renderWeeklyReview();

    try {
      const json = await api(`${API.reviewWeekly}?week=${encodeURIComponent(anchor)}`);
      if (seq !== r.seq) return;
      r.data = json.data;
      r.week = json.data.week.anchor;
      r.loading = false;
      r.error = null;
      r.fetchedAt = Date.now();
      // 切到别的周时清掉上一周的 AI 点评
      if (prevStart !== r.data.week.start) {
        r.ai = { busy: false, reply: '', error: '', week: '' };
      }
      renderWeeklyReview();
    } catch (err) {
      if (seq !== r.seq) return;
      r.loading = false;
      r.error = err.message || '加载失败';
      renderWeeklyReview();
    }
  }

  function renderWeeklyReview() {
    const r = state.review;
    const d = r.data;
    const banner = $('#wrBanner');
    const body = $('#wrBody');
    if (!banner || !body) return;

    const showBanner = (html, cls) => {
      banner.hidden = false;
      banner.className = 'wr-banner' + (cls ? ' ' + cls : '');
      banner.innerHTML = html;
    };

    if (!d) {
      body.hidden = true;
      if (r.error) {
        setText('#wrRange', '加载失败');
        showBanner(`<span>加载失败：${esc(r.error)}</span><button class="wr-retry" id="wrRetry" type="button">重试</button>`, 'is-err');
        $('#wrRetry')?.addEventListener('click', () => loadWeeklyReview(true));
      } else {
        setText('#wrRange', '加载中…');
        showBanner('正在汇总本周的任务与专注数据…', '');
      }
      return;
    }

    const w = d.week;
    setText('#wrRange', `${fmtYmd(w.start)} – ${fmtYmd(w.end)}`);
    const badge = $('#wrBadge');
    if (badge) badge.hidden = !w.isCurrent;
    const back = $('#wrBackCur');
    if (back) back.hidden = !!w.isCurrent;
    const nextBtn = $('#wrNext');
    if (nextBtn) nextBtn.disabled = !w.nextAnchor;

    let note = '';
    let noteCls = 'is-note';
    if (r.error) {
      note = `<span>刷新失败，当前显示的是上次结果：${esc(r.error)}</span>`;
      noteCls = 'is-err';
    } else if (d.degraded && d.degraded.task_events) {
      note = '<span>未检测到 task_events 表，完成数暂按任务完成时间统计（执行 V3 迁移后更准确）</span>';
    }
    if (note) showBanner(note, noteCls); else banner.hidden = true;

    body.hidden = false;
    renderReviewKpis(d);
    renderReviewDaily(d);
    renderReviewCats(d);
    renderReviewFocus(d);

    const sumEl = $('#wrSummary');
    if (sumEl) sumEl.innerHTML = `<p>${esc(d.summary || '')}</p>`;
    const tipsEl = $('#wrTips');
    if (tipsEl) tipsEl.innerHTML = (d.suggestions || []).map((t) => `<li>${esc(t)}</li>`).join('');

    // AI 点评区（未配置密钥 / 调用失败只提示，不影响上面的数据版复盘）
    const ai = r.ai;
    const aiBtn = $('#wrAiBtn');
    const aiTxt = $('#wrAiBtnText');
    if (aiBtn) aiBtn.disabled = !!ai.busy;
    if (aiTxt) aiTxt.textContent = ai.busy ? '生成中…' : (ai.reply ? '重新生成' : 'AI 点评');
    const hint = $('#wrAiHint');
    if (hint) hint.hidden = !!(ai.reply || ai.error);
    const errEl = $('#wrAiErr');
    if (errEl) {
      if (ai.error) { errEl.hidden = false; errEl.textContent = '提示：' + ai.error; }
      else { errEl.hidden = true; errEl.textContent = ''; }
    }
    const repEl = $('#wrAiReply');
    if (repEl) {
      if (ai.reply) {
        repEl.hidden = false;
        repEl.innerHTML = '<div class="wr-ai-reply-head">' + icon('spark') + '<span>AI 点评</span></div>' +
          `<div class="wr-ai-reply-body">${mdToHtml(ai.reply)}</div>`;
      } else {
        repEl.hidden = true;
        repEl.innerHTML = '';
      }
    }
  }

  function renderReviewKpis(d) {
    const el = $('#wrKpis');
    if (!el) return;
    const cDelta = wrDeltaText(d.completed, d.prev.completed, ' 项');
    const kDelta = wrDeltaText(d.created, d.prev.created, ' 项');
    const mDelta = wrDeltaText(d.pomodoro.minutes, d.prev.pomodoroMinutes, ' 分钟');
    const tiles = [
      { key: 'done', label: '本周完成', value: d.completed, unit: '项', sub: cDelta.text, dir: cDelta.dir },
      { key: 'rate', label: '到期完成率', value: `${d.due.rate}%`, unit: '',
        sub: d.due.total ? `${d.due.done}/${d.due.total} 项到期任务` : '本周无到期任务', dir: 'flat' },
      { key: 'created', label: '本周新增', value: d.created, unit: '项', sub: kDelta.text, dir: kDelta.dir },
      { key: 'pending', label: '到期未完成', value: d.due.pending, unit: '项',
        sub: d.due.pending > 0 ? '建议顺延或尽快处理' : (d.due.total ? '全部完成' : '本周无到期任务'),
        dir: d.due.pending > 0 ? 'warn' : 'flat' },
      { key: 'focus', label: '专注时长', value: d.pomodoro.minutes, unit: '分钟',
        sub: `${d.pomodoro.count} 次番茄钟 · ${mDelta.text}`, dir: mDelta.dir }
    ];
    el.innerHTML = tiles.map((t) => `
      <div class="wr-kpi" data-wr-kpi="${t.key}">
        <span class="wr-kpi-label">${esc(t.label)}</span>
        <div class="wr-kpi-value"><b>${esc(String(t.value))}</b>${t.unit ? `<i>${esc(t.unit)}</i>` : ''}</div>
        <span class="wr-kpi-sub is-${t.dir || 'flat'}">${esc(t.sub)}</span>
      </div>`).join('');
  }

  function renderReviewDaily(d) {
    const box = $('#wrDaily');
    if (!box) return;
    const max = Math.max(1, ...d.daily.map((x) => x.completed));
    const total = d.daily.reduce((a, x) => a + x.completed, 0);
    setText('#wrDailySub', `共 ${total} 项`);
    box.innerHTML = d.daily.map((x) => {
      const h = x.completed ? Math.max(10, Math.round((x.completed / max) * 100)) : 0;
      const isToday = x.date === d.week.today;
      return `<div class="wr-bar-col${isToday ? ' is-today' : ''}" title="${esc(x.date)} ${esc(x.weekday)}：完成 ${x.completed} 项，专注 ${x.minutes} 分钟">
        <span class="wr-bar-val">${x.completed || '·'}</span>
        <div class="wr-bar-track"><i style="height:${h}%"></i></div>
        <span class="wr-bar-day">${esc(x.weekday)}</span>
        <span class="wr-bar-date">${esc(fmtMd(x.date))}</span>
      </div>`;
    }).join('');
  }

  function renderReviewCats(d) {
    const el = $('#wrCats');
    if (!el) return;
    setText('#wrCatSub', d.categories.length ? `${d.categories.length} 个分类` : '');
    if (!d.categories.length) {
      el.innerHTML = '<p class="wr-empty">本周还没有完成的任务</p>';
      return;
    }
    const max = d.categories[0].count || 1;
    el.innerHTML = d.categories.map((c) => {
      const color = safeColor(catColor(c.name));
      return `<div class="wr-cat-row">
        <span class="wr-cat-dot" style="background:${color}"></span>
        <span class="wr-cat-name" title="${esc(c.name)}">${esc(c.name)}</span>
        <div class="wr-cat-track"><i style="width:${Math.max(4, Math.round((c.count / max) * 100))}%;background:${color}"></i></div>
        <span class="wr-cat-val">${c.count} 项 · ${c.share}%</span>
      </div>`;
    }).join('');
  }

  function renderReviewFocus(d) {
    const el = $('#wrFocus');
    if (!el) return;
    const p = d.pomodoro;
    setText('#wrFocusSub', d.prev.pomodoroMinutes ? `上周 ${d.prev.pomodoroMinutes} 分钟` : '按番茄钟记录统计');
    if (!p.count) {
      el.innerHTML = '<p class="wr-empty">本周还没有专注记录，去专注中心绑定任务开始一次番茄钟吧。</p>';
      return;
    }
    const top = p.byTask.map((t) => `
      <li class="wr-focus-item">
        <span class="wr-focus-name" title="${esc(t.title)}">${esc(t.title)}</span>
        <span class="wr-focus-min">${t.minutes} 分钟</span>
      </li>`).join('');
    el.innerHTML = `
      <div class="wr-focus-big"><b>${p.minutes}</b><span>分钟</span></div>
      <div class="wr-focus-meta">${p.count} 次番茄钟${d.prev.pomodoroMinutes ? ` · 上周 ${d.prev.pomodoroMinutes} 分钟` : ''}</div>
      <ul class="wr-focus-list">${top}</ul>`;
  }

  function navigateReview(dir) {
    const r = state.review;
    if (!r.data || !r.data.week) return;
    const anchor = dir === 'prev' ? r.data.week.prevAnchor : r.data.week.nextAnchor;
    if (!anchor) return;
    r.week = anchor;
    loadWeeklyReview(true);
  }

  function backToCurrentWeek() {
    state.review.week = todayStr();
    loadWeeklyReview(true);
  }

  async function requestReviewAi() {
    const r = state.review;
    if (!r.data || r.ai.busy) return;
    const week = r.data.week.start;
    r.ai.busy = true;
    r.ai.reply = '';
    r.ai.error = '';
    renderWeeklyReview();
    try {
      const json = await postJSON(API.reviewAi, { week });
      if (r.data && r.data.week.start === week) r.ai.reply = json.reply || '';
    } catch (err) {
      if (r.data && r.data.week.start === week) r.ai.error = aiErrorText(err);
    } finally {
      r.ai.busy = false;
      if (state.view === 'analytics') renderWeeklyReview();
    }
  }

  function renderAnalytics() {
    loadWeeklyReview();
    renderDailyChart();
    renderWeeklyChart();
    renderCategoryStats();
    renderMonthlyStats();
    renderHeatmapInto($('#heatmap2'), $('#heatStats2'), $('#heatLegend2'));
  }

  function renderDailyChart() {
    const box = $('#dailyChartBox');
    if (!box) return;
    const days = [];
    for (let i = 29; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const key = dayStr(d);
      days.push({
        label: `${d.getMonth() + 1}/${d.getDate()}`,
        done: state.tasks.filter((t) => t.completed
          && isoDay(t.completed_at || t.created_at) === key).length
      });
    }
    const max = Math.max(...days.map((d) => d.done), 1);
    $('#dailySub').textContent = `总计 ${days.reduce((a, b) => a + b.done, 0)} 个`;

    box.innerHTML = `<div style="display:flex;align-items:flex-end;gap:3px;height:100%;padding-top:8px">
      ${days.map((d) => `<div style="flex:1;display:flex;flex-direction:column;justify-content:flex-end;height:100%" title="${d.label}：${d.done} 个">
        <div style="width:100%;background:var(--gradient);border-radius:3px 3px 0 0;height:${(d.done / max) * 100}%;min-height:${d.done > 0 ? 4 : 1}px"></div>
      </div>`).join('')}
    </div>`;
  }

  function renderWeeklyChart() {
    const box = $('#weeklyChartBox');
    if (!box) return;
    const weeks = [];
    for (let w = 5; w >= 0; w--) {
      const end = new Date();
      end.setDate(end.getDate() - w * 7);
      end.setHours(23, 59, 59, 999);
      const start = new Date(end);
      start.setDate(start.getDate() - 6);
      start.setHours(0, 0, 0, 0);
      const done = state.tasks.filter((t) => {
        if (!t.completed) return false;
        const d = new Date(t.completed_at || t.created_at);
        return d >= start && d <= end;
      }).length;
      weeks.push({ label: `${start.getMonth() + 1}/${start.getDate()}`, done });
    }
    const max = Math.max(...weeks.map((w) => w.done), 1);

    box.innerHTML = `<div style="display:flex;align-items:flex-end;gap:14px;height:100%;padding:12px 10px 0">
      ${weeks.map((w) => `<div style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;height:100%;gap:6px">
        <div style="font-size:12px;font-weight:700">${w.done}</div>
        <div style="width:100%;max-width:40px;background:var(--primary);border-radius:6px 6px 0 0;height:${(w.done / max) * 88}%;min-height:${w.done > 0 ? 4 : 2}px"></div>
        <div style="font-size:10px;color:var(--text-3)">${w.label}</div>
      </div>`).join('')}
    </div>`;
  }

  function renderCategoryStats() {
    const el = $('#categoryStats');
    if (!el) return;
    const map = new Map();
    state.tasks.forEach((t) => {
      const k = t.category || '未分类';
      if (!map.has(k)) map.set(k, { total: 0, done: 0 });
      const o = map.get(k);
      o.total += 1;
      if (t.completed) o.done += 1;
    });

    const rows = Array.from(map.entries())
      .map(([name, v]) => ({ name, ...v, rate: v.total ? Math.round((v.done / v.total) * 100) : 0,
        color: name === '未分类' ? '#94a3b8' : catColor(name) }))
      .sort((a, b) => b.total - a.total);

    el.innerHTML = rows.length ? rows.map((r) => `
      <div class="cat-stat-row">
        <span class="cat-name">${esc(r.name)}</span>
        <div class="cat-stat-bar"><i style="width:${r.rate}%;background:${r.color}"></i></div>
        <span class="cat-pct">${r.done}/${r.total}（${r.rate}%）</span>
      </div>`).join('') : '<p style="color:var(--text-3);text-align:center;padding:20px">暂无数据</p>';
  }

  function renderMonthlyStats() {
    const el = $('#monthlyStats');
    if (!el) return;
    const now = new Date();
    const monthTasks = state.tasks.filter((t) => {
      const d = new Date(t.created_at);
      return d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear();
    });
    const monthDone = monthTasks.filter((t) => t.completed).length;
    const rate = monthTasks.length ? Math.round((monthDone / monthTasks.length) * 100) : 0;

    el.innerHTML = `
      <div class="monthly-stat-item"><b>${monthTasks.length}</b><span>本月新增</span></div>
      <div class="monthly-stat-item"><b>${monthDone}</b><span>本月完成</span></div>
      <div class="monthly-stat-item"><b>${rate}%</b><span>本月完成率</span></div>
      <div class="monthly-stat-item"><b>${state.tasks.filter(isOverdue).length}</b><span>当前逾期</span></div>`;
  }

  // ============================================================
  // 分类管理
  // ============================================================
  function renderCategories() {
    const list = $('#catManageList');
    if (!list) return;

    const countOf = (name) => state.tasks.filter((t) => name === '未分类' ? !t.category : t.category === name).length;

    list.innerHTML = state.categories.map((c) => {
      const n = countOf(c.name);
      return `
        <li class="cat-manage-item" data-cat-id="${c.id || ''}" data-cat-name="${esc(c.name)}">
          <span class="cat-color-dot" style="background:${c.color}"></span>
          <span class="cat-name-text">${esc(c.name)}</span>
          <span class="cat-count">${n} 个任务</span>
          <span class="cat-acts">
            <button class="icon-btn" data-cat-act="edit" aria-label="重命名">${icon('edit')}</button>
            <button class="icon-btn danger" data-cat-act="del" aria-label="删除">${icon('trash')}</button>
          </span>
        </li>`;
    }).join('') || '<li class="cat-manage-item" style="color:var(--text-3)">暂无分类</li>';

    const un = countOf('未分类');
    $('#catCountHint').textContent = `${state.categories.length} 个分类 · 未分类 ${un} 个任务`;

    const banner = $('#catBanner');
    if (banner) banner.hidden = !!(state.meta.features && state.meta.features.categories);
  }

  // 行内编辑名称
  function startCatEdit(li) {
    const name = li.dataset.catName;
    const id = li.dataset.catId;
    if (!id) { toast('内置分类需要先执行 V3 迁移才能修改', 'warn'); return; }

    const original = li.innerHTML;
    li.innerHTML = `
      <input type="text" class="input-text" id="catEditInput" value="${esc(name)}" maxlength="12" style="max-width:220px">
      <button class="btn-secondary" data-cat-act="save">保存</button>
      <button class="btn-secondary" data-cat-act="cancel">取消</button>`;

    const input = $('#catEditInput', li);
    input.focus();
    input.select();

    const cancel = () => { li.innerHTML = original; };
    $('[data-cat-act="cancel"]', li).addEventListener('click', cancel);
    $('[data-cat-act="save"]', li).addEventListener('click', async () => {
      const v = input.value.trim();
      if (!v) { toast('分类名称不能为空', 'warn'); return; }
      try {
        await patchJSON(`${API.categories}/${id}`, { name: v });
        toast('分类已更新');
        await Promise.all([loadCategories(), loadTasks(true), loadMeta()]);
        renderCategories();
      } catch (err) {
        toast('更新失败：' + err.message, 'err');
      }
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') $('[data-cat-act="save"]', li).click();
      if (e.key === 'Escape') cancel();
    });
  }

  async function deleteCategory(li) {
    const id = li.dataset.catId;
    const name = li.dataset.catName;
    if (!id) { toast('内置分类需要先执行 V3 迁移才能删除', 'warn'); return; }

    const ok = await openConfirm(`分类「${name}」`);
    if (!ok) return;

    try {
      await api(`${API.categories}/${id}`, { method: 'DELETE' });
      toast('分类已删除，相关任务变为未分类');
      await Promise.all([loadCategories(), loadTasks(true), loadMeta()]);
      renderCategories();
    } catch (err) {
      toast('删除失败：' + err.message, 'err');
    }
  }

  // ============================================================
  // 设置
  // ============================================================
  function renderSettings() {
    const f = (state.meta.features) || {};
    const items = [
      ['dueDate', '截止日期'], ['category', '分类'], ['completedAt', '完成时间'],
      ['status', '看板状态'], ['repeat', '重复任务'], ['subtasks', '子任务'],
      ['pomodoro', '专注记录'], ['heatmap', '热力图'], ['categories', '分类管理']
    ];
    $('#featureGrid').innerHTML = items.map(([k, label]) => `
      <div class="feature-item ${f[k] ? '' : 'off'}"><span class="fi-dot"></span>${label}</div>`).join('');

    $('#dbState').textContent = state.offline
      ? '连接异常，当前显示本地缓存'
      : `已连接 Supabase · ${state.tasks.length} 条任务`;

    const banner = $('#dbBanner');
    if (banner) banner.hidden = !!(f.status && f.subtasks && f.heatmap && f.pomodoro);

    $('#pomFocusLen').value = localStorage.getItem(LS.pomFocus) || 25;
    $('#pomShortLen').value = localStorage.getItem(LS.pomShort) || 5;
    $('#pomLongLen').value = localStorage.getItem(LS.pomLong) || 15;
    $('#pageSizeSelect').value = String(state.pageSize);
    syncSwitches();
  }

  // ============================================================
  // 主题 / 侧边栏 / 弹窗
  // ============================================================
  function applyTheme(theme) {
    state.theme = theme;
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem(LS.theme, theme);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#0f172a' : '#f4f6fb');
    const tIcon = $('#themeIcon use');
    if (tIcon) tIcon.setAttribute('href', theme === 'dark' ? '#i-sun' : '#i-moon');
    syncSwitches();
  }

  function syncSwitches() {
    const dark = state.theme === 'dark';
    const t = $('#themeSwitch2');
    if (t) t.classList.toggle('on', dark);
    const r = $('#remindSwitch');
    if (r) r.classList.toggle('on', state.remind);
    const dt = $('#dashThemeSwitch');
    if (dt) { dt.classList.toggle('on', dark); dt.setAttribute('aria-checked', String(dark)); }
    const dr = $('#dashRemindSwitch');
    if (dr) { dr.classList.toggle('on', state.remind); dr.setAttribute('aria-checked', String(state.remind)); }
  }

  function toggleRemind() {
    state.remind = !state.remind;
    localStorage.setItem(LS.remind, state.remind ? '1' : '0');
    syncSwitches();
    toast(state.remind ? '已开启每日提醒' : '已关闭每日提醒');
  }

  function toggleTheme() {
    applyTheme(state.theme === 'dark' ? 'light' : 'dark');
    syncSwitches();
    if (state.view === 'dashboard') {
      renderLineChart();
      renderDashKpi();
    }
  }

  const openSidebar = () => {
    $('#sidebar').classList.add('open');
    $('#scrim').classList.add('show');
  };
  const closeSidebar = () => {
    $('#sidebar').classList.remove('open');
    $('#scrim').classList.remove('show');
  };

  // ---------- 任务弹窗 ----------
  function renderCategoryOptions(selected) {
    const el = $('#fCategory');
    if (!el) return;
    el.innerHTML = state.categories.map((c) =>
      `<button class="seg-btn ${c.name === selected ? 'active' : ''}" data-val="${esc(c.name)}">${esc(c.name)}</button>`
    ).join('');
    $('#fCategoryField').style.display = (state.meta.features && state.meta.features.category) ? '' : 'none';
  }

  function openTaskModal(task) {
    state.editingId = task ? task.id : null;
    $('#modalTitle').textContent = task ? '编辑任务' : '新建任务';
    $('#modalSave').textContent = task ? '保存修改' : '添加任务';
    $('#fTitle').value = task ? task.title : '';
    $('#fDue').value = task ? (task.due_date || '') : todayStr();

    const pri = task ? task.priority : '中';
    $$('#fPriority .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.val === pri));

    renderCategoryOptions(task ? (task.category || '') : (state.categories[0] ? state.categories[0].name : ''));

    const repeat = task ? (task.repeat_type || 'none') : 'none';
    $$('#fRepeat .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.val === repeat));
    $('#fRepeatUntil').value = task ? (task.repeat_until || '') : '';
    $('#fRepeatUntilField').hidden = repeat === 'none';
    $('#fRepeatField').style.display = (state.meta.features && state.meta.features.repeat) ? '' : 'none';

    // 子任务：编辑已有任务时可直接管理，新建时提示先保存
    const subField = $('#fSubtaskField');
    const supported = state.meta.features && state.meta.features.subtasks;
    subField.hidden = !supported || !task;
    if (task && supported) loadSubtaskEditor(task.id);

    const hasCat = state.meta.features && state.meta.features.category;
    $('#fHint').textContent = hasCat ? '' : '数据库未启用分类字段，本次只保存标题、优先级和截止日期。';

    $('#taskModal').hidden = false;
    setTimeout(() => $('#fTitle').focus(), 60);
  }

  function closeTaskModal() {
    $('#taskModal').hidden = true;
    state.editingId = null;
    $('#fSubtaskEditor').innerHTML = '';
  }

  // ---------- 子任务编辑器 ----------
  async function loadSubtaskEditor(taskId) {
    const box = $('#fSubtaskEditor');
    if (!box) return;
    box.innerHTML = '<span class="field-tip">加载中…</span>';
    try {
      const json = await api(`${API.tasks}/${taskId}/subtasks`);
      renderSubtaskEditor(json.data || []);
    } catch (err) {
      box.innerHTML = `<span class="field-tip">子任务加载失败：${esc(err.message)}</span>`;
    }
  }

  function renderSubtaskEditor(list) {
    const box = $('#fSubtaskEditor');
    const prog = $('#fSubtaskProgress');
    if (!box) return;

    box.innerHTML = list.length ? list.map((s) => `
      <div class="subtask-item ${s.done ? 'done' : ''}" data-sub-id="${s.id}">
        <div class="subtask-check" data-sub-act="toggle">${icon('check')}</div>
        <span class="subtask-title">${esc(s.title)}</span>
        <button class="subtask-del" data-sub-act="del" aria-label="删除">×</button>
      </div>`).join('') : '<span class="field-tip">还没有子任务</span>';

    if (prog) {
      const done = list.filter((s) => s.done).length;
      prog.textContent = list.length ? `${done}/${list.length} 已完成` : '';
    }

    $$('[data-sub-act]', box).forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const row = btn.closest('.subtask-item');
        const id = row.dataset.subId;
        if (btn.dataset.subAct === 'toggle') {
          const nextDone = !row.classList.contains('done');
          try {
            await patchJSON(`/api/subtasks/${id}`, { done: nextDone });
            row.classList.toggle('done', nextDone);
            const items = $$('.subtask-item', box);
            const done = items.filter((x) => x.classList.contains('done')).length;
            if (prog) prog.textContent = `${done}/${items.length} 已完成`;
            await loadTasks(true);
          } catch (err) { toast('更新失败：' + err.message, 'err'); }
        }
        if (btn.dataset.subAct === 'del') {
          try {
            await api(`/api/subtasks/${id}`, { method: 'DELETE' });
            row.remove();
            const items = $$('.subtask-item', box);
            const done = items.filter((x) => x.classList.contains('done')).length;
            if (prog) prog.textContent = items.length ? `${done}/${items.length} 已完成` : '';
            await loadTasks(true);
          } catch (err) { toast('删除失败：' + err.message, 'err'); }
        }
      });
    });
  }

  async function addSubtaskFromEditor() {
    const input = $('#fSubtaskInput');
    const title = input.value.trim();
    if (!title) return;
    if (!state.editingId) { toast('请先保存任务再添加子任务', 'warn'); return; }

    try {
      await postJSON(`${API.tasks}/${state.editingId}/subtasks`, { title });
      input.value = '';
      await loadSubtaskEditor(state.editingId);
      await loadTasks(true);
    } catch (err) {
      toast('添加失败：' + err.message, 'err');
    }
  }

  // ---------- 详情弹窗 ----------
  async function openDetail(id) {
    const task = state.tasks.find((t) => t.id === id);
    if (!task) return;
    state.detailTaskId = id;

    const color = task.category ? catColor(task.category) : '#94a3b8';
    const repeat = task.repeat_type && task.repeat_type !== 'none'
      ? `<span class="repeat-tag">${icon('repeat')}${REPEAT_LABEL[task.repeat_type]}</span>` : '';

    $('#detailBody').innerHTML = `
      <h4 style="margin-bottom:10px;font-size:17px">${esc(task.title)}</h4>
      <div style="display:flex;flex-direction:column;gap:9px;font-size:14px">
        <div><span style="color:var(--text-2)">优先级：</span><span class="pri ${esc(task.priority)}">${esc(task.priority)}</span> ${repeat}</div>
        <div><span style="color:var(--text-2)">分类：</span><span style="color:${color}">${esc(task.category || '未分类')}</span></div>
        <div><span style="color:var(--text-2)">截止日期：</span>${task.due_date ? fmtDate(task.due_date) : '无'}</div>
        <div><span style="color:var(--text-2)">状态：</span>${STATUS_LABEL[statusOf(task)] || '待办'}</div>
        <div><span style="color:var(--text-2)">创建时间：</span>${task.created_at ? relTime(task.created_at) : '未知'}</div>
        ${task.completed_at ? `<div><span style="color:var(--text-2)">完成时间：</span>${relTime(task.completed_at)}</div>` : ''}
      </div>
      <div id="detailSubtasks"></div>`;

    $('#detailToggle').textContent = task.completed ? '标记未完成' : '标记完成';
    $('#detailModal').hidden = false;

    const supported = state.meta.features && state.meta.features.subtasks;
    if (supported) {
      try {
        const json = await api(`${API.tasks}/${id}/subtasks`);
        renderDetailSubtasks(json.data || []);
      } catch (err) {
        $('#detailSubtasks').innerHTML = `<p class="field-tip">子任务不可用：${esc(err.message)}</p>`;
      }
    } else {
      $('#detailSubtasks').innerHTML = '';
    }
  }

  function renderDetailSubtasks(list) {
    const box = $('#detailSubtasks');
    if (!box) return;
    const done = list.filter((s) => s.done).length;
    const pct = list.length ? Math.round((done / list.length) * 100) : 0;

    box.innerHTML = `
      <div style="margin-top:16px;padding-top:14px;border-top:1px solid var(--border)">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px">
          <b style="font-size:13px">子任务</b>
          <span class="field-tip">${list.length ? `${done}/${list.length} · ${pct}%` : '暂无'}</span>
        </div>
        ${list.length ? `<div class="progress-wrap"><div class="progress-bar"><i class="progress-fill" style="width:${pct}%"></i></div></div>` : ''}
        <div class="subtask-editor" id="detailSubList">
          ${list.map((s) => `
            <div class="subtask-item ${s.done ? 'done' : ''}" data-sub-id="${s.id}">
              <div class="subtask-check" data-sub-act="toggle">${icon('check')}</div>
              <span class="subtask-title">${esc(s.title)}</span>
              <button class="subtask-del" data-sub-act="del">×</button>
            </div>`).join('')}
        </div>
        <div class="subtask-add-row" style="margin-top:8px">
          <input type="text" id="detailSubInput" placeholder="添加子任务，回车确认" maxlength="120">
          <button class="btn-secondary" id="detailSubAdd">添加</button>
        </div>
      </div>`;

    const refresh = async () => {
      const json = await api(`${API.tasks}/${state.detailTaskId}/subtasks`);
      renderDetailSubtasks(json.data || []);
      await loadTasks(true);
    };

    $$('[data-sub-act]', box).forEach((btn) => {
      btn.addEventListener('click', async () => {
        const row = btn.closest('.subtask-item');
        const sid = row.dataset.subId;
        try {
          if (btn.dataset.subAct === 'toggle') {
            await patchJSON(`/api/subtasks/${sid}`, { done: !row.classList.contains('done') });
          } else {
            await api(`/api/subtasks/${sid}`, { method: 'DELETE' });
          }
          await refresh();
        } catch (err) { toast('操作失败：' + err.message, 'err'); }
      });
    });

    const add = async () => {
      const input = $('#detailSubInput');
      const title = input.value.trim();
      if (!title) return;
      try {
        await postJSON(`${API.tasks}/${state.detailTaskId}/subtasks`, { title });
        await refresh();
      } catch (err) { toast('添加失败：' + err.message, 'err'); }
    };
    const addBtn = $('#detailSubAdd');
    const addInput = $('#detailSubInput');
    if (addBtn) addBtn.addEventListener('click', add);
    if (addInput) addInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
  }

  // ---------- 确认框 ----------
  let confirmResolve = null;
  function openConfirm(name) {
    $('#confirmName').textContent = name;
    $('#confirmModal').hidden = false;
    return new Promise((resolve) => { confirmResolve = resolve; });
  }
  function closeConfirm(val) {
    $('#confirmModal').hidden = true;
    if (confirmResolve) { confirmResolve(val); confirmResolve = null; }
  }

  // ============================================================
  // 增删改
  // ============================================================
  async function saveTask() {
    const title = $('#fTitle').value.trim();
    if (!title) { toast('请先填写任务标题', 'warn'); $('#fTitle').focus(); return; }

    const priority = ($('#fPriority .seg-btn.active') || {}).dataset?.val || '中';
    const catBtn = $('#fCategory .seg-btn.active');
    const category = catBtn ? catBtn.dataset.val : null;
    const dueDate = $('#fDue').value || '';
    const repeatType = ($('#fRepeat .seg-btn.active') || {}).dataset?.val || 'none';
    const repeatUntil = $('#fRepeatUntil').value || null;

    const btn = $('#modalSave');
    const isEdit = !!state.editingId;
    btn.disabled = true;
    btn.textContent = '保存中…';

    let savedId = state.editingId;

    try {
      if (isEdit) {
        await patchJSON(`${API.tasks}/${state.editingId}`, {
          title, priority, category, dueDate: dueDate || null, repeatType, repeatUntil
        });
        toast('任务已更新');
      } else {
        const json = await postJSON(API.tasks, {
          title, priority, category, dueDate: dueDate || null, repeatType, repeatUntil
        });
        savedId = json.data && json.data.id;
        toast('任务已添加');
      }
      closeTaskModal();
      await loadTasks(true);

      // 新建的任务可能因为排序落到后面几页，自动跳到它所在的页，避免"加了却看不到"
      if (savedId && state.view === 'tasks' && state.taskMode === 'list') {
        const idx = visibleTasks().findIndex((t) => t.id === savedId);
        if (idx >= 0) state.page = Math.floor(idx / state.pageSize) + 1;
      }
      renderCurrentView();
    } catch (err) {
      toast('保存失败：' + err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = isEdit ? '保存修改' : '添加任务';
    }
  }

  async function toggleTask(task) {
    const next = !task.completed;
    const old = task.completed;
    task.completed = next;
    task.status = next ? 'done' : 'todo';
    renderCurrentView();

    try {
      const json = await patchJSON(`${API.tasks}/${task.id}`, { completed: next });
      const updated = json.data || {};
      toast(next ? '任务已完成，干得漂亮！' : '已恢复为未完成');
      if (next && updated.repeat_type && updated.repeat_type !== 'none') {
        toast(`已生成下一次「${REPEAT_LABEL[updated.repeat_type]}」任务`);
      }
      await loadTasks(true);
      renderCurrentView();
    } catch (err) {
      task.completed = old;
      renderCurrentView();
      toast('操作失败：' + err.message, 'err');
    }
  }

  async function removeTask(task) {
    const ok = await openConfirm(task.title);
    if (!ok) return;
    try {
      await api(`${API.tasks}/${task.id}`, { method: 'DELETE' });
      toast('任务已删除');
      await loadTasks(true);
      renderCurrentView();
    } catch (err) {
      toast('删除失败：' + err.message, 'err');
    }
  }

  // ============================================================
  // 备份
  // ============================================================
  function download(url) {
    const a = document.createElement('a');
    a.href = url;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  async function importBackup(file) {
    const hint = $('#backupHint');
    try {
      const text = await file.text();
      const json = JSON.parse(text);
      const tasks = Array.isArray(json) ? json : json.tasks;
      if (!Array.isArray(tasks)) throw new Error('文件里没有 tasks 数组');

      if (hint) hint.textContent = `正在导入 ${tasks.length} 条，请稍候…`;
      const res = await postJSON(API.import, { mode: 'merge', tasks });
      const d = res.data || {};
      if (hint) {
        hint.textContent = `导入完成：新增 ${d.inserted || 0} 条，跳过重复 ${d.skipped || 0} 条${d.failed ? `，失败 ${d.failed} 条` : ''}`;
      }
      toast(`导入完成：新增 ${d.inserted || 0} 条`);
      await loadTasks(true);
      renderSettings();
    } catch (err) {
      if (hint) hint.textContent = '导入失败：' + err.message;
      toast('导入失败：' + err.message, 'err');
    }
  }

  // ============================================================
  // AI
  // ============================================================
  async function updateAIStatus(verify = false) {
    const el = $('#aiStatus');
    const backend = $('#aiBackendStatus');
    const note = $('#aiConfigNote');
    try {
      const res = await fetch(API.aiStatus + (verify ? '?verify=1' : ''));
      const data = await res.json();
      state.aiInfo = data;

      if (!data.configured) {
        if (el) { el.textContent = '未配置'; el.classList.remove('connected', 'error'); el.classList.add('warn'); }
        if (backend) backend.innerHTML = '<span style="color:var(--warning)">⚠️ 服务端未配置 AI_API_KEY，AI 助手暂不可用</span>';
        if (note) note.textContent = '启用方式：在 Vercel 环境变量中添加 AI_API_KEY（可选 AI_API_BASE、AI_MODEL），重新部署后生效。';
        return;
      }

      const host = String(data.base || '').replace(/^https?:\/\//, '');
      const bad = data.healthy === false;
      const unknown = data.healthy === null || data.healthy === undefined;

      if (bad) {
        const msg = (data.lastError && data.lastError.message) || '服务商拒绝访问';
        if (el) { el.textContent = '连接异常'; el.classList.remove('connected', 'warn'); el.classList.add('error'); }
        if (backend) backend.innerHTML = `<span style="color:var(--danger)">✗ 密钥已配置，但实际调用失败：${esc(msg)}</span>`;
        if (note) note.textContent = `当前配置：${data.model}（${host}）。密钥存在但服务商返回错误，请管理员确认 AI_API_KEY 是否有效、账户是否有余额，修改后重新部署。`;
      } else if (unknown) {
        if (el) { el.textContent = `已配置 · 未验证 · ${data.model}`; el.classList.remove('error', 'connected'); el.classList.add('warn'); }
        if (backend) backend.innerHTML = '<span style="color:var(--success)">✓ 已配置 AI 服务（尚未实际调用验证）</span>';
        if (note) note.textContent = `当前使用 ${data.model}（${host}）。首次提问后会自动记录真实可用状态。`;
      } else {
        if (el) { el.textContent = `已连接 · ${data.model}`; el.classList.remove('error', 'warn'); el.classList.add('connected'); }
        if (backend) backend.innerHTML = '<span style="color:var(--success)">✓ AI 服务连接正常</span>';
        if (note) {
          note.textContent = `当前使用 ${data.model}（${host}）。如需更换密钥或模型，在 Vercel 环境变量设置 AI_API_KEY / AI_MODEL 后重新部署即可，前端无需改动。`;
        }
      }
    } catch (_) {
      if (el) { el.textContent = '状态未知'; el.classList.remove('connected', 'error'); el.classList.add('warn'); }
      if (backend) backend.textContent = '无法连接后端，请检查网络或服务状态';
    }
  }

  /* 把后端错误码翻译成用户能看懂的话 */
  function aiErrorText(err) {
    const map = {
      NO_AI_KEY: 'AI 助手未启用：服务端还没有配置密钥',
      AI_AUTH_FAILED: 'AI 密钥无效或已过期，请联系管理员检查服务端配置',
      AI_TIMEOUT: 'AI 响应超时，请稍后重试',
      AI_NETWORK_ERROR: '无法连接 AI 服务，请检查服务器网络',
      AI_RATE_LIMIT: '请求太频繁，休息一下再问',
      AI_QUOTA: 'AI 账户余额不足，请联系管理员'
    };
    return map[err.code] || err.message || '调用失败';
  }

  /* 进入 AI 页面时做一次真实探测，60 秒内不重复打上游 */
  let aiVerifyAt = 0;
  function scheduleAIVerify() {
    const now = Date.now();
    if (now - aiVerifyAt < 60000) {
      updateAIStatus(false);
      return;
    }
    aiVerifyAt = now;
    updateAIStatus(true);
  }

  // AI 回复是 Markdown，做一层最小渲染：加粗、行内代码、有序/无序列表
  // 先 esc 再替换，保证不会把用户内容当 HTML 执行
  function mdToHtml(text) {
    const inline = (s) => s
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    const out = [];
    let list = null;
    const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
    String(text || '').split('\n').forEach((raw) => {
      const line = raw.replace(/^#{1,6}\s*/, '').trim();
      if (!line) { closeList(); return; }
      const ul = line.match(/^[-*•]\s+(.*)$/);
      const ol = line.match(/^(\d+)[.、)]\s+(.*)$/);
      if (ul) {
        if (list !== 'ul') { closeList(); out.push('<ul>'); list = 'ul'; }
        out.push(`<li>${inline(esc(ul[1]))}</li>`);
      } else if (ol) {
        if (list !== 'ol') { closeList(); out.push('<ol>'); list = 'ol'; }
        out.push(`<li>${inline(esc(ol[2]))}</li>`);
      } else {
        closeList();
        out.push(`<p>${inline(esc(line))}</p>`);
      }
    });
    closeList();
    return out.join('');
  }

  function addAIMessage(text, isUser = false) {
    const wrap = $('#aiMessages');
    if (!wrap) return;
    const el = document.createElement('div');
    el.className = `ai-message ${isUser ? 'user' : 'bot'}`;
    el.innerHTML = `
      <div class="ai-msg-avatar">${icon(isUser ? 'user' : 'brain')}</div>
      <div class="ai-msg-bubble">${isUser ? `<p>${esc(text).replace(/\n/g, '<br>')}</p>` : `<div class="ai-md">${mdToHtml(text)}</div>`}</div>`;
    wrap.appendChild(el);
    wrap.scrollTop = wrap.scrollHeight;
  }

  function askAI(text) {
    const q = String(text || '').trim();
    if (!q) return;
    setView('ai');
    const input = $('#aiInput');
    if (input) input.value = q;
    const mini = $('#dashAiInput');
    if (mini) mini.value = '';
    sendAIMessage();
  }

  async function sendAIMessage() {
    const input = $('#aiInput');
    const text = input.value.trim();
    if (!text) return;
    state.lastUserMsg = text;
    addAIMessage(text, true);
    input.value = '';

    addAIMessage('思考中…');
    const wrap = $('#aiMessages');
    const last = wrap.lastElementChild;

    try {
      const res = await postJSON(API.aiChat, { message: text });
      if (last) last.remove();
      addAIMessage(res.reply || '（无内容）');
    } catch (err) {
      if (last) last.remove();
      addAIMessage('❌ ' + aiErrorText(err));
      // 让顶部状态条立刻反映真实情况（鉴权失败/超时/网络异常）
      updateAIStatus(false);
    }
  }

  // ============================================================
  // AI 拆解成任务（新增；与上面的对话流程互不影响）
  // ============================================================
  async function requestAiPlan() {
    if (state.aiPlanBusy) return;

    const msg = (state.lastUserMsg || ($('#aiInput') && $('#aiInput').value) || '').trim();
    if (!msg) {
      toast('先在输入框里写清需求，例如「帮我安排明天的学习任务」', 'warn');
      return;
    }

    state.aiPlanBusy = true;
    const btn = $('#aiPlanBtn');
    const btnText = $('#aiPlanBtnText');
    if (btn) btn.disabled = true;
    if (btnText) btnText.textContent = '正在拆解…';

    try {
      const res = await postJSON(API.aiPlan, { message: msg });
      state.aiPlan = (res.tasks || []).map((t) => ({ ...t, checked: true }));
      renderAiPlan();
      toast('已拆出 ' + state.aiPlan.length + ' 条任务，确认后写入', 'ok');
    } catch (err) {
      toast(aiErrorText(err), 'err');
      updateAIStatus(false);
    } finally {
      state.aiPlanBusy = false;
      if (btn) btn.disabled = false;
      if (btnText) btnText.textContent = '把需求拆成任务';
    }
  }

  function renderAiPlan() {
    const box = $('#aiPlanPreview');
    if (!box) return;
    const items = state.aiPlan || [];
    if (!items.length) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }

    const priCls = (p) => (p === '高' ? 'high' : (p === '低' ? 'low' : 'mid'));

    box.hidden = false;
    box.innerHTML =
      '<div class="plan-head"><b>待写入的任务（' + items.length + '）</b>' +
      '<span class="plan-tip">取消勾选可跳过，标题可直接修改；补充说明仅作参考</span></div>' +
      '<ul class="plan-list">' +
      items.map((t, i) =>
        '<li class="plan-item' + (t.checked ? '' : ' off') + '" data-i="' + i + '">' +
        '<label class="plan-check"><input type="checkbox" data-plan-check="' + i + '"' +
        (t.checked ? ' checked' : '') + '></label>' +
        '<div class="plan-main">' +
        '<input class="plan-title" data-plan-title="' + i + '" maxlength="120" value="' +
        esc(String(t.title || '')).replace(/"/g, '&quot;') + '">' +
        (t.description
          ? '<span class="plan-desc" title="' + esc(t.description) + '">补充：' + esc(t.description) + '</span>'
          : '') +
        '</div>' +
        '<span class="plan-meta">' +
        '<span class="plan-pri ' + priCls(t.priority) + '">' + esc(t.priority || '中') + '</span>' +
        '<span class="plan-due">' + (t.dueDate ? fmtDate(t.dueDate) : '无日期') + '</span>' +
        '</span></li>'
      ).join('') +
      '</ul>' +
      '<div class="plan-actions">' +
      '<button class="btn-primary" id="aiPlanCommit">写入任务清单</button>' +
      '<button class="btn-secondary" id="aiPlanCancel">取消</button>' +
      '</div>';

    box.querySelectorAll('[data-plan-check]').forEach((el) => {
      el.addEventListener('change', () => {
        const i = Number(el.dataset.planCheck);
        if (!state.aiPlan[i]) return;
        state.aiPlan[i].checked = el.checked;
        el.closest('.plan-item').classList.toggle('off', !el.checked);
      });
    });
    box.querySelectorAll('[data-plan-title]').forEach((el) => {
      el.addEventListener('input', () => {
        const i = Number(el.dataset.planTitle);
        if (state.aiPlan[i]) state.aiPlan[i].title = el.value;
      });
    });
    const cBtn = $('#aiPlanCommit');
    if (cBtn) cBtn.addEventListener('click', commitAiPlan);
    const xBtn = $('#aiPlanCancel');
    if (xBtn) xBtn.addEventListener('click', () => { state.aiPlan = null; renderAiPlan(); });
  }

  async function commitAiPlan() {
    if (state.aiPlanBusy) return;                       // 防重复点击
    const picked = (state.aiPlan || []).filter((t) => t.checked && String(t.title || '').trim());
    if (!picked.length) {
      toast('请至少勾选一条任务', 'warn');
      return;
    }

    state.aiPlanBusy = true;
    const btn = $('#aiPlanCommit');
    if (btn) { btn.disabled = true; btn.textContent = '写入中…'; }

    const exists = new Set((state.tasks || []).map((t) => String(t.title || '').trim()));
    let okCount = 0, skipCount = 0, failCount = 0;

    for (const t of picked) {
      const title = String(t.title).trim();
      if (exists.has(title)) { skipCount++; continue; }  // 同标题已存在则跳过，避免重复建任务
      try {
        await postJSON(API.tasks, {
          title,
          priority: t.priority || '中',
          dueDate: t.dueDate || null
        });
        exists.add(title);
        okCount++;
      } catch (_) {
        failCount++;
      }
    }

    await loadTasks(true);
    state.aiPlan = null;
    state.aiPlanBusy = false;
    renderAiPlan();

    const parts = [];
    if (okCount) parts.push('已写入 ' + okCount + ' 条');
    if (skipCount) parts.push('跳过重复 ' + skipCount + ' 条');
    if (failCount) parts.push('失败 ' + failCount + ' 条');
    toast(parts.join('，') || '没有写入任何任务', failCount ? 'warn' : 'ok');
    if (okCount) setView('tasks');
  }

  // ============================================================
  // 提醒
  // ============================================================
  function checkReminder() {
    if (!state.remind) return;
    const today = todayStr();
    if (localStorage.getItem(LS.lastRemind) === today) return;
    const dueToday = state.tasks.filter(isTodayActive).length;
    const overdue = state.tasks.filter(isOverdue).length;
    if (!dueToday && !overdue) return;
    localStorage.setItem(LS.lastRemind, today);
    const parts = [];
    if (dueToday) parts.push(`${dueToday} 个任务今天待处理`);
    if (overdue) parts.push(`${overdue} 个任务已逾期`);
    setTimeout(() => toast(`提醒：${parts.join('，')}`, 'warn'), 800);
  }

  // ============================================================
  // 事件绑定
  // ============================================================
  function bind() {
    // 导航
    $$('.nav-item').forEach((btn) => btn.addEventListener('click', () => setView(btn.dataset.nav)));
    bindAlbum();
    bindBody();
    $('#menuBtn').addEventListener('click', openSidebar);
    $('#scrim').addEventListener('click', closeSidebar);
    $('#sidebarClose')?.addEventListener('click', closeSidebar);

    // 主题
    $('#themeSwitch')?.addEventListener('click', toggleTheme);
    $('#themeSwitch2')?.addEventListener('click', toggleTheme);

    // 新建
    $('#btnAddTop')?.addEventListener('click', () => openTaskModal(null));

    // 一键顺延逾期任务到今天（今日页 / 计划页）
    const postponeAllOverdue = () => {
      postponeTasks(state.tasks.filter(isOverdue).map((t) => t.id));
    };
    $('#btnPostponeOverdue')?.addEventListener('click', postponeAllOverdue);
    $('#planBody')?.addEventListener('click', (e) => {
      if (e.target.closest('[data-postpone-overdue]')) postponeAllOverdue();
    });

    // 首页快捷入口
    $$('[data-goto]').forEach((b) => b.addEventListener('click', () => setView(b.dataset.goto)));

    // 首页：我的任务
    $('#dashTabs')?.addEventListener('click', (e) => {
      const b = e.target.closest('.dash-tab');
      if (!b) return;
      state.dashTab = b.dataset.dtask;
      $$('.dash-tab').forEach((x) => x.classList.toggle('active', x === b));
      renderDashTasks();
    });
    $('#dashAddTask')?.addEventListener('click', () => openTaskModal(null));
    document.addEventListener('click', (e) => {
      const chk = e.target.closest('[data-dtoggle]');
      if (!chk) return;
      const t = state.tasks.find((x) => x.id === Number(chk.dataset.dtoggle));
      if (t) toggleTask(t);
    });

    // 首页：迷你日历
    $('#miniCal')?.addEventListener('click', (e) => {
      const nav = e.target.closest('[data-mcal]');
      if (nav) {
        const d = new Date(state.miniCalDate);
        d.setDate(1);
        d.setMonth(d.getMonth() + Number(nav.dataset.mcal));
        state.miniCalDate = d;
        renderMiniCal();
        return;
      }
      const day = e.target.closest('[data-calkey]');
      if (day) {
        const [y, m, dd] = day.dataset.calkey.split('-').map(Number);
        state.calDate = new Date(y, m - 1, dd);
        setView('calendar');
      }
    });

    // 首页：迷你番茄钟
    $('#miniPomStart')?.addEventListener('click', () => {
      if (state.view !== 'pomodoro') setView('pomodoro');
      startPomTimer();
    });

    // 番茄钟：切走时立刻落一次存档，切回来先校准（不等下一次 tick）
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (state.pom.running) pomSave();
        return;
      }
      if (state.pom.running) pomTick();
    });
    window.addEventListener('focus', () => {
      if (state.pom.running) pomTick();
    });
    // 刷新 / 关闭 / 前进后退前的最后一道保险
    window.addEventListener('pagehide', () => pomSave());
    window.addEventListener('beforeunload', () => pomSave());

    // 首页：分析区间
    $('#dashRange')?.addEventListener('click', (e) => {
      const b = e.target.closest('.seg-btn');
      if (!b) return;
      $$('#dashRange .seg-btn').forEach((x) => x.classList.toggle('active', x === b));
      state.dashRange = Number(b.dataset.range);
      renderLineChart();
      renderDashKpi();
    });

    // 首页：AI 快捷提问
    $$('.ai-chip').forEach((b) => b.addEventListener('click', () => askAI(b.dataset.aiask)));
    $('#dashAiSend')?.addEventListener('click', () => askAI($('#dashAiInput').value));
    $('#dashAiInput')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); askAI(e.target.value); }
    });

    // 首页：设置开关
    $('#dashThemeSwitch')?.addEventListener('click', toggleTheme);
    $('#dashRemindSwitch')?.addEventListener('click', toggleRemind);

    // 顶部搜索：回车跳到任务管理并过滤
    const gs = $('#globalSearch');
    if (gs) {
      gs.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        const q = gs.value.trim();
        state.search = q;
        state.tab = 'all';
        state.page = 1;
        setView('tasks');
        const si = $('#searchInput');
        if (si) si.value = q;
        const clear = $('#searchClear');
        if (clear) clear.hidden = !q;
        renderTasksView();
      });
      document.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
          e.preventDefault();
          gs.focus();
          gs.select();
        }
      });
    }

    // 通知与头像
    $('#notifyBtn')?.addEventListener('click', () => {
      const overdue = state.tasks.filter(isOverdue).length;
      const dueToday = state.tasks.filter(isTodayActive).length;
      if (!overdue && !dueToday) { toast('暂无待处理提醒'); return; }
      setView('today');
    });
    $('#userAvatar')?.addEventListener('click', () => setView('settings'));

    // 首页今日/最近列表点击
    document.addEventListener('click', (e) => {
      // 首页行内的勾选圈单独处理，不要同时弹出详情
      if (e.target.closest('[data-dtoggle]')) return;
      const item = e.target.closest('[data-open]');
      if (item) openDetail(Number(item.dataset.open));
    });

    // 任务标签页 / 分类 / 搜索 / 排序 / 模式
    $('#tabs')?.addEventListener('click', (e) => {
      const b = e.target.closest('.tab');
      if (!b) return;
      state.tab = b.dataset.tab;
      state.page = 1;
      renderTasksView();
    });

    $('#catChips')?.addEventListener('click', (e) => {
      const b = e.target.closest('.chip');
      if (!b) return;
      state.cat = b.dataset.cat;
      state.page = 1;
      renderTasksView();
    });

    const search = $('#searchInput');
    search?.addEventListener('input', () => {
      state.search = search.value;
      state.page = 1;
      const clear = $('#searchClear');
      if (clear) clear.hidden = !search.value;
      renderTasksView();
    });
    $('#searchClear')?.addEventListener('click', () => {
      search.value = '';
      state.search = '';
      $('#searchClear').hidden = true;
      renderTasksView();
    });

    $('#sortSelect')?.addEventListener('change', (e) => {
      state.sort = e.target.value;
      state.page = 1;
      renderTasksView();
    });

    $('#taskMode')?.addEventListener('click', (e) => {
      const b = e.target.closest('.seg-btn');
      if (!b) return;
      state.taskMode = b.dataset.mode;
      localStorage.setItem(LS.taskMode, state.taskMode);
      renderTasksView();
    });

    // 任务列表事件委托（列表 + 今日 + 计划 + 详情共用）
    document.addEventListener('click', (e) => {
      const btn = e.target.closest('.task [data-act]');
      if (!btn) return;
      const li = btn.closest('.task');
      if (!li) return;
      const task = state.tasks.find((t) => t.id === Number(li.dataset.id));
      if (!task) return;
      const act = btn.dataset.act;
      if (act === 'toggle') toggleTask(task);
      if (act === 'edit') openTaskModal(task);
      if (act === 'del') removeTask(task);
      if (act === 'open') openDetail(task.id);
      if (act === 'postpone') postponeTasks([task.id]);
    });

    // 分页
    $('#pager')?.addEventListener('click', (e) => {
      const b = e.target.closest('[data-page]');
      if (!b || b.disabled) return;
      state.page = Number(b.dataset.page);
      renderList();
    });

    // 任务弹窗
    $('#modalClose')?.addEventListener('click', closeTaskModal);
    $('#modalCancel')?.addEventListener('click', closeTaskModal);
    $('#modalSave')?.addEventListener('click', saveTask);
    $('#taskModal')?.addEventListener('click', (e) => { if (e.target === $('#taskModal')) closeTaskModal(); });

    $('#fPriority')?.addEventListener('click', (e) => {
      const b = e.target.closest('.seg-btn');
      if (!b) return;
      $$('#fPriority .seg-btn').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
    });

    $('#fCategory')?.addEventListener('click', (e) => {
      const b = e.target.closest('.seg-btn');
      if (!b) return;
      const was = b.classList.contains('active');
      $$('#fCategory .seg-btn').forEach((x) => x.classList.remove('active'));
      if (!was) b.classList.add('active');
    });

    $('#fRepeat')?.addEventListener('click', (e) => {
      const b = e.target.closest('.seg-btn');
      if (!b) return;
      $$('#fRepeat .seg-btn').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      $('#fRepeatUntilField').hidden = b.dataset.val === 'none';
    });

    $('#fSubtaskAdd')?.addEventListener('click', addSubtaskFromEditor);
    $('#fSubtaskInput')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); addSubtaskFromEditor(); }
    });

    $('#fTitle')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); saveTask(); }
    });

    // 详情弹窗
    $('#detailClose')?.addEventListener('click', () => { $('#detailModal').hidden = true; state.detailTaskId = null; });
    $('#detailModal')?.addEventListener('click', (e) => {
      if (e.target === $('#detailModal')) { $('#detailModal').hidden = true; state.detailTaskId = null; }
    });
    $('#detailEdit')?.addEventListener('click', () => {
      const t = state.tasks.find((x) => x.id === state.detailTaskId);
      $('#detailModal').hidden = true;
      if (t) openTaskModal(t);
    });
    $('#detailToggle')?.addEventListener('click', async () => {
      const t = state.tasks.find((x) => x.id === state.detailTaskId);
      if (!t) return;
      $('#detailModal').hidden = true;
      await toggleTask(t);
    });

    // 确认框
    $('#confirmOk')?.addEventListener('click', () => closeConfirm(true));
    $('#confirmCancel')?.addEventListener('click', () => closeConfirm(false));
    $('#confirmModal')?.addEventListener('click', (e) => { if (e.target === $('#confirmModal')) closeConfirm(false); });

    // ESC
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!$('#taskModal').hidden) closeTaskModal();
      if (!$('#confirmModal').hidden) closeConfirm(false);
      if (!$('#detailModal').hidden) { $('#detailModal').hidden = true; state.detailTaskId = null; }
      closeSidebar();
    });

    // 日历
    $('#calPrev')?.addEventListener('click', () => {
      if (state.calView === 'month') state.calDate.setMonth(state.calDate.getMonth() - 1);
      else if (state.calView === 'week') state.calDate.setDate(state.calDate.getDate() - 7);
      else state.calDate.setDate(state.calDate.getDate() - 1);
      renderCalendar();
    });
    $('#calNext')?.addEventListener('click', () => {
      if (state.calView === 'month') state.calDate.setMonth(state.calDate.getMonth() + 1);
      else if (state.calView === 'week') state.calDate.setDate(state.calDate.getDate() + 7);
      else state.calDate.setDate(state.calDate.getDate() + 1);
      renderCalendar();
    });
    $('#calToday')?.addEventListener('click', () => {
      state.calDate = new Date();
      renderCalendar();
    });
    $$('.cal-views .seg-btn').forEach((b) => {
      b.addEventListener('click', () => {
        $$('.cal-views .seg-btn').forEach((x) => x.classList.remove('active'));
        b.classList.add('active');
        state.calView = b.dataset.calView;
        renderCalendar();
      });
    });

    // 我的计划
    $('#planTabs')?.addEventListener('click', (e) => {
      const b = e.target.closest('.seg-btn');
      if (!b) return;
      state.planTab = b.dataset.plan;
      renderPlan();
    });

    // 番茄钟
    $$('.pom-mode').forEach((b) => b.addEventListener('click', () => setPomMode(b.dataset.pmode)));
    $('#pomStart')?.addEventListener('click', startPomTimer);
    $('#pomReset')?.addEventListener('click', resetPomTimer);
    $('#pomTaskSelect')?.addEventListener('change', onPomTaskSelectChange);
    $('#pomSettings')?.addEventListener('click', () => setView('settings'));

    // 分类管理
    $('#addCatBtn')?.addEventListener('click', async () => {
      const name = $('#newCatName').value.trim();
      const color = $('#newCatColor').value;
      if (!name) { toast('请输入分类名称', 'warn'); return; }
      try {
        await postJSON(API.categories, { name, color });
        $('#newCatName').value = '';
        toast('分类已添加');
        await Promise.all([loadCategories(), loadMeta()]);
        renderCategories();
        renderCatChips();
      } catch (err) {
        toast('添加失败：' + err.message, 'err');
      }
    });
    $('#catManageList')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-cat-act]');
      if (!btn) return;
      const li = btn.closest('.cat-manage-item');
      if (btn.dataset.catAct === 'edit') startCatEdit(li);
      if (btn.dataset.catAct === 'del') deleteCategory(li);
    });
    $('#copySqlBtn')?.addEventListener('click', () => {
      navigator.clipboard?.writeText('supabase/migration-v3.sql');
      toast('路径已复制：supabase/migration-v3.sql');
    });

    // AI
    $('#aiSend')?.addEventListener('click', sendAIMessage);
    $('#aiPlanBtn')?.addEventListener('click', requestAiPlan);
    $('#aiInput')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendAIMessage(); });

    // 设置
    $('#remindSwitch')?.addEventListener('click', toggleRemind);
    $('#pageSizeSelect')?.addEventListener('change', (e) => {
      state.pageSize = Number(e.target.value);
      localStorage.setItem(LS.pageSize, String(state.pageSize));
      state.page = 1;
      toast(`每页 ${state.pageSize} 条`);
    });
    $('#pomSaveSettings')?.addEventListener('click', () => {
      localStorage.setItem(LS.pomFocus, $('#pomFocusLen').value);
      localStorage.setItem(LS.pomShort, $('#pomShortLen').value);
      localStorage.setItem(LS.pomLong, $('#pomLongLen').value);
      resetPomTimer();
      toast('专注时长已保存');
    });
    $('#dbCheckBtn')?.addEventListener('click', async () => {
      toast('正在重新检测…');
      await Promise.all([loadMeta(), loadTasks(true), loadCategories()]);
      renderSettings();
      toast('检测完成');
    });
    $('#exportJsonBtn')?.addEventListener('click', () => download(`${API.export}?format=json`));
    $('#exportCsvBtn')?.addEventListener('click', () => download(`${API.export}?format=csv`));
    $('#importBtn')?.addEventListener('click', () => $('#importFile').click());
    $('#importFile')?.addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      if (f) importBackup(f);
      e.target.value = '';
    });

    // 每周复盘：上一周 / 下一周 / 回到本周 / AI 点评
    $('#wrPrev')?.addEventListener('click', () => navigateReview('prev'));
    $('#wrNext')?.addEventListener('click', () => navigateReview('next'));
    $('#wrBackCur')?.addEventListener('click', backToCurrentWeek);
    $('#wrAiBtn')?.addEventListener('click', requestReviewAi);

    // 窗口尺寸变化时重绘图表
    let rt = null;
    window.addEventListener('resize', () => {
      clearTimeout(rt);
      rt = setTimeout(() => {
        if (state.view === 'dashboard') { renderLineChart(); renderHeatmapInto($('#heatmap'), $('#heatStats'), $('#heatLegend')); }
        if (state.view === 'analytics') renderAnalytics();
      }, 220);
    });

    // 回到页面刷新
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) loadTasks(true);
    });

    // 定时同步（1 分钟）
    setInterval(() => {
      if (document.hidden) return;
      loadTasks(true);
    }, 60000);
  }

  // ============================================================
  // 启动
  // ============================================================
  function renderTodayText() {
    const d = new Date();
    $('#todayText').textContent = `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${WEEK[d.getDay()]}`;
  }

  async function init() {
    applyTheme(state.theme);
    renderTodayText();

    // 先定住要显示的页面，避免加载过程中的中间渲染落到首页再跳
    state.view = restoreView();

    // 番茄钟：恢复上次未结束的计时（用时间戳校准，不累减）
    pomRestore();
    // 诊断入口：?pomdiag=1 把存储与计时状态直接弹出来
    if (/(\?|&)pomdiag=1/.test(location.search) || location.hash === '#pomdiag') {
      setTimeout(() => toast(JSON.stringify(window.__pomDiag())), 800);
    }

    bind();

    await loadMeta();
    await loadCategories();
    await loadTasks();
    await Promise.all([loadPomodoroStats(), loadHeatmap()]);

    // 恢复上次页面：setView 内部会调用 renderCurrentView，不再重复渲染
    // 注意：看板是 tasks 的子模式，必须用 'kanban' 进入，否则会被切回列表
    setView(state.view === 'tasks' && state.taskMode === 'kanban' ? 'kanban' : state.view);
    updateAIStatus();
    checkReminder();
  }

  init();
})();
