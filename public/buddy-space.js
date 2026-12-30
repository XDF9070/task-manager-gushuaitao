/* ============================================================
   伴学空间 · 云自习室 Realtime Presence + 学习晒图 + 树洞对讲机
   ------------------------------------------------------------
   · 单页三合一：云自习室 / 学习晒图 / 树洞对讲机（顶部小 Tab 切换）
   · 云自习室：基于 Supabase Realtime Presence 的真实同桌计时
       - 频道：study-room:${roomId}
       - 进入房间 track { user_id, name, task, joined_at }
       - 退出 / 离开本页 / 组件卸载：untrack + removeChannel
       - 1 秒定时器按 Date.now() - joined_at 实时显示「已专注 HH:MM:SS」
       - 在线人数 = onlineUsers.length（不再使用预设假人数）
       - 未登录 / 未配置公共密钥 / 连接失败：提示并降级为本地单人计时
   · 学习晒图：真实读写 /api/buddy/posts*（Supabase buddy_posts 等表 + 私有桶 buddy）
       - 发布（标题 + 标签 + 可选图片，前端压缩后以 data URL 上传）
       - 点赞 / 取消点赞（服务端幂等切换）、评论、作者或管理员删除
   · 树洞对讲机：真实读写 /api/buddy/vents（Supabase buddy_vents 表，默认匿名）
   · 未登录 / 未执行 migration-v11-buddy-space.sql / 请求失败：显示提示，不再回退假数据
   · 不修改任务 / 番茄钟 / 健身中心等既有逻辑与表结构
   · 对外暴露 window.BuddySpace.open() / close()
   ============================================================ */
(function () {
  'use strict';

  var ICON_NS = 'http://www.w3.org/2000/svg';
  var RT_TOPIC_PREFIX = 'study-room:';
  var RT_CONNECT_TIMEOUT = 15000;   // 进入房间后，超过该时长仍未连上则先降级为本地计时（同时后台继续重试）
  var RT_JOIN_TIMEOUT = 12000;      // 单次订阅的最长等待
  var RT_RETRY_MIN = 1500;
  var RT_RETRY_MAX = 5000;
  var RT_MAX_MEMBERS = 200;

  /* ================= 预设数据 ================= */
  var ROOM_PRESET = [
    {
      id: 'math', name: '高数自习室', subject: '高等数学', tone: 'indigo',
      place: '图书馆 3F · 静音自习', minutes: 25,
      task: '订正高数第三章错题'
    },
    {
      id: 'english', name: '四六级晨读室', subject: '大学英语', tone: 'blue',
      place: '线上 · 可开麦跟读', minutes: 45,
      task: '背 50 个六级核心词'
    },
    {
      id: 'ds', name: '数据结构刷题室', subject: '数据结构', tone: 'teal',
      place: '自习室 A · 静音', minutes: 50,
      task: '完成二叉树遍历 3 道题'
    },
    {
      id: 'python', name: 'Python 项目室', subject: 'Python 程序设计', tone: 'orange',
      place: '线上 · 静音讨论', minutes: 30,
      task: '写课程设计开题提纲'
    }
  ];

  /* ================= 晒图 / 树洞 表单常量 ================= */
  var POST_TAGS = ['高等数学', '四六级', '数据结构', '自习打卡', '日常记录'];
  var POST_TONE = {
    '高等数学': 'math', '四六级': 'english', '数据结构': 'code',
    '自习打卡': 'desk', '日常记录': 'daily'
  };
  var VENT_TAGS = ['焦虑', '求助', '打气', '日常', '开心', '难过', '疲惫', '迷茫', '吐槽', '感谢', '平静', '充实', '期待', '孤独', '无聊', '崩溃'];
  var VENT_TAG_CLASS = {
    '焦虑': 'anxious', '求助': 'help', '打气': 'cheer', '日常': 'daily',
    '开心': 'happy', '难过': 'sad', '疲惫': 'tired', '迷茫': 'lost', '吐槽': 'rant', '感谢': 'thanks',
    '平静': 'calm', '充实': 'fulfilled', '期待': 'hope', '孤独': 'lonely', '无聊': 'bored', '崩溃': 'broken'
  };
  var VENT_MAX = 140;
  var POST_TITLE_MAX = 60;
  var COMMENT_MAX = 80;
  var NICK_MAX = 12;
  var IMG_EDGE = 1280;              // 上传前压缩：最长边不超过 1280px
  var IMG_MAX_RAW = 10 * 1024 * 1024; // 选图原始大小上限
  var IMG_MAX_DATAURL = 2700000;    // 压缩后 data URL 字符上限（约 2 MB 原图）

  var TABS = [
    { key: 'room', label: '云自习室' },
    { key: 'gallery', label: '学习晒图' },
    { key: 'radio', label: '树洞对讲机' }
  ];

  /* ================= 模块状态（内存） ================= */
  var mounted = false;
  var active = false;
  var host = null;
  var els = {};
  var activeTab = 'room';
  var rooms = [];
  var posts = [];
  var vents = [];
  var radioFilter = '全部';
  var focusId = null;
  var ticker = null;
  var memberRefs = {};
  var postRefs = {};
  var feed = {
    loaded: false,
    loading: null,
    ready: null,      // null 未加载 / true 可用 / false 不可用（未迁移或接口错误）
    code: '',
    message: '',
    errText: '',      // 刷新失败但保留了旧数据时的提示
    seq: 0,
    lastAt: 0
  };
  var feedPoll = null;
  var postImageData = null;  // 已压缩好的 data URL
  var postImageToken = 0;
  var pendingLike = {};
  var pendingDelete = {};
  var postBusy = false;
  var ventBusy = false;

  /* Realtime Presence 状态：任一时刻只保留当前房间的一个频道 */
  var rt = {
    loaded: false,
    loading: null,
    cfg: null,          // { url, anonKey, user: { id, name } }
    available: false,   // 是否具备连接 Realtime 的全部条件
    reason: '',         // NOT_LOGGED_IN / PUBLIC_KEY_MISSING / SDK_MISSING / CONFIG_FAILED / CONNECT_FAILED
    client: null,
    channel: null,
    epoch: 0,
    status: 'idle',     // idle / connecting / connected / reconnecting / local
    subscribed: false,
    everSubscribed: false, // 本次进房会话内是否成功连接过（用于区分首次连接与断线重连）
    tracked: false,
    timer: null,          // 单次订阅看门狗
    retryTimer: null,     // 下一次重试定时器
    degradeTimer: null,   // 降级倒计时
    retryCount: 0,
    startedAt: 0,
    deadline: 0,
    autoRetry: false,
    joinedAt: 0,
    task: '',
    users: []           // 最近一次 Presence 同步到的成员列表
  };
  var cfgSeq = 0;

  /* ================= 小工具 ================= */
  function h(tag, cls, text) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

  function icon(id, cls) {
    var svg = document.createElementNS(ICON_NS, 'svg');
    svg.setAttribute('class', 'icon' + (cls ? ' ' + cls : ''));
    svg.setAttribute('aria-hidden', 'true');
    var use = document.createElementNS(ICON_NS, 'use');
    use.setAttribute('href', '#' + id);
    svg.appendChild(use);
    return svg;
  }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  // 房间目标时长用 mm:ss（如 25:00）
  function fmtClock(sec) {
    var s = Math.max(0, Math.floor(sec));
    return pad2(Math.floor(s / 60)) + ':' + pad2(s % 60);
  }

  // 专注时长用 HH:MM:SS（小时可超过 99）
  function fmtHms(sec) {
    var s = Math.max(0, Math.floor(sec));
    var hh = Math.floor(s / 3600);
    var mm = Math.floor((s % 3600) / 60);
    var ss = s % 60;
    return pad2(hh) + ':' + pad2(mm) + ':' + pad2(ss);
  }

  function cleanStr(v, max) {
    if (v == null) return '';
    var s = String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    return s.length > max ? s.slice(0, max) : s;
  }

  function hashStr(s) {
    var x = 0;
    for (var i = 0; i < s.length; i++) x = (x * 31 + s.charCodeAt(i)) >>> 0;
    return x;
  }

  function initialOf(name) {
    var s = String(name || '').trim();
    if (!s) return '?';
    var first = s.charAt(0);
    if (/[\ud800-\udbff]/.test(first) && s.length > 1) first += s.charAt(1);
    return first;
  }

  function findRoom(id) {
    for (var i = 0; i < rooms.length; i++) if (rooms[i].id === id) return rooms[i];
    return null;
  }

  function findPost(id) {
    for (var i = 0; i < posts.length; i++) if (posts[i].id === id) return posts[i];
    return null;
  }

  /* ================= 专注房间续播（刷新后自动回到原房间，计时不清零） ================= */
  var FOCUS_KEY = 'bs_focus_room_v1';
  var FOCUS_MAX_AGE = 12 * 3600 * 1000;

  function writeFocus(roomId, joinedAt) {
    try {
      if (!roomId) { sessionStorage.removeItem(FOCUS_KEY); return; }
      sessionStorage.setItem(FOCUS_KEY, JSON.stringify({ room: String(roomId), joined_at: Number(joinedAt) || Date.now() }));
    } catch (_) {}
  }

  function readFocus() {
    try {
      var raw = sessionStorage.getItem(FOCUS_KEY);
      if (!raw) return null;
      var o = JSON.parse(raw);
      if (!o || typeof o.room !== 'string' || !findRoom(o.room)) return null;
      var j = Number(o.joined_at) || 0;
      var now = Date.now();
      if (!isFinite(j) || j <= 0 || j > now || now - j > FOCUS_MAX_AGE) j = now;
      return { room: o.room, joined_at: j };
    } catch (_) { return null; }
  }

  function clearFocus() {
    try { sessionStorage.removeItem(FOCUS_KEY); } catch (_) {}
  }

  /* ================= 身份 ================= */
  function identity() {
    if (rt.cfg && rt.cfg.user && rt.cfg.user.id) return rt.cfg.user;
    if (rt.loaded) return { id: 'local:self', name: '我' };
    var u = window.__SMARTTASK_USER__;
    if (u && typeof u.name === 'string' && u.name.trim()) {
      return { id: 'local:' + u.name.trim(), name: u.name.trim().slice(0, 20) };
    }
    return { id: 'local:self', name: '我' };
  }

  function selfMember() {
    var me = identity();
    var room = findRoom(focusId);
    return {
      user_id: String(me.id),
      name: me.name || '同学',
      task: rt.task || (room ? room.task : '自习中'),
      joined_at: rt.joinedAt || Date.now()
    };
  }

  function isSelf(m) {
    return !!m && String(m.user_id) === String(identity().id);
  }

  function compareMembers(a, b) {
    var am = isSelf(a), bm = isSelf(b);
    if (am !== bm) return am ? -1 : 1;
    if (a.joined_at !== b.joined_at) return a.joined_at - b.joined_at;
    return String(a.name).localeCompare(String(b.name), 'zh-Hans-CN');
  }

  /* ================= 骨架（静态模板，不含任何用户输入） ================= */
  function skeleton() {
    var tabBtns = TABS.map(function (t) {
      return '<button type="button" class="bs-tab' + (t.key === 'room' ? ' is-active' : '') +
        '" role="tab" data-bs-tab="' + t.key + '" aria-selected="' + (t.key === 'room' ? 'true' : 'false') + '">' +
        t.label + '<span class="bs-tab-count bs-num" data-bs-count="' + t.key + '">0</span></button>';
    }).join('');

    var tagOptions = VENT_TAGS.map(function (t) {
      return '<option value="' + t + '">' + t + '</option>';
    }).join('');

    var postTagOptions = POST_TAGS.map(function (t) {
      return '<option value="' + t + '">' + t + '</option>';
    }).join('');

    return '' +
      '<div class="bs-page">' +
        '<header class="bs-head">' +
          '<div class="bs-head-main">' +
            '<h2 class="bs-title">伴学空间</h2>' +
            '<p class="bs-sub">云自习室基于 Supabase Realtime Presence 实时同桌计时；学习晒图与树洞对讲机写入 Supabase 数据库、对全体同学可见，图片存私有桶并按短时签名访问。</p>' +
          '</div>' +
          '<span class="bs-data-badge"><i></i>真实数据 · Supabase Realtime / Storage / RLS</span>' +
        '</header>' +

        '<div class="bs-tabs" role="tablist" aria-label="伴学空间板块切换">' + tabBtns + '</div>' +

        /* ---------- 云自习室 ---------- */
        '<section class="bs-panel" data-bs-panel="room" role="tabpanel">' +
          '<div class="bs-rt-banner" id="bsRtBanner" data-state="loading" role="status" aria-live="polite">' +
            '<span class="bs-rt-dot" aria-hidden="true"></span>' +
            '<span class="bs-rt-text" id="bsRtText">正在检测实时同桌服务…</span>' +
            '<button type="button" class="bs-btn bs-rt-retry" id="bsRtRetry" hidden>重试连接</button>' +
          '</div>' +

          '<div class="bs-stats">' +
            '<div class="bs-stat"><span class="bs-stat-label">当前房间在线</span><b class="bs-stat-value bs-num" id="bsStatOnline">—</b></div>' +
            '<div class="bs-stat"><span class="bs-stat-label">当前专注房间</span><b class="bs-stat-value" id="bsStatFocus">未开始</b></div>' +
            '<div class="bs-stat"><span class="bs-stat-label">我的专注时长</span><b class="bs-stat-value bs-num" id="bsStatDone">—</b></div>' +
          '</div>' +

          '<div class="bs-room-lobby" id="bsRoomLobby">' +
            '<div class="bs-room-grid" id="bsRoomGrid"></div>' +
            '<p class="bs-footnote">房间列表不再使用预设假人数：点击「进入专注」后才会加入对应的 Realtime Presence 频道并开始计时。Presence 状态只存在频道内存中，不写入任务、番茄钟、健身等任何数据表。</p>' +
          '</div>' +

          '<div class="bs-inroom" id="bsRoomView" hidden>' +
            '<div class="bs-inroom-head">' +
              '<button type="button" class="bs-btn bs-inroom-back" id="bsRoomBack">← 房间列表</button>' +
              '<span class="bs-inroom-count"><i class="bs-online-dot" aria-hidden="true"></i>在线 <b class="bs-num" id="bsInroomOnline">0</b> 人</span>' +
              '<button type="button" class="bs-btn is-exit bs-inroom-exit" id="bsRoomExit">退出专注</button>' +
            '</div>' +
            '<div class="bs-inroom-title">' +
              '<div class="bs-inroom-tags"><span class="bs-subject" id="bsInroomSubject"></span><h3 class="bs-inroom-name" id="bsInroomName"></h3></div>' +
              '<p class="bs-inroom-meta" id="bsInroomMeta"></p>' +
            '</div>' +
            '<div class="bs-task-edit">' +
              '<label for="bsRoomTaskInput">我的专注任务</label>' +
              '<input class="bs-input" id="bsRoomTaskInput" type="text" maxlength="40" placeholder="正在做什么？" autocomplete="off">' +
              '<button type="button" class="bs-btn" id="bsRoomTaskSave">更新任务</button>' +
              '<p class="bs-task-msg" id="bsRoomTaskMsg" role="status"></p>' +
            '</div>' +
            '<div class="bs-members" id="bsMemberGrid"></div>' +
            '<p class="bs-footnote">房间内页说明：成员卡片来自频道 study-room:&lt;roomId&gt; 的 Presence 状态；进入房间上报昵称、当前任务与开始时间（joined_at），退出房间或离开本页会立即清除在线状态。未登录或实时连接失败时自动降级为本地单人计时。</p>' +
          '</div>' +
        '</section>' +

        /* ---------- 学习晒图 ---------- */
        '<section class="bs-panel" data-bs-panel="gallery" role="tabpanel" hidden>' +
          '<div class="bs-feed-banner" id="bsGalleryBanner" data-state="loading" role="status" aria-live="polite">' +
            '<span class="bs-feed-dot" aria-hidden="true"></span>' +
            '<span class="bs-feed-text" id="bsGalleryBannerText">正在读取晒图…</span>' +
            '<button type="button" class="bs-btn bs-feed-refresh" id="bsGalleryRetry">刷新</button>' +
          '</div>' +
          '<form class="bs-composer bs-post-composer" id="bsPostForm" autocomplete="off">' +
            '<h3>晒一下今天的学习</h3>' +
            '<p class="bs-composer-sub">标题必填，可附 1 张图片（JPG / PNG / WebP，自动压缩到 2 MB 内）；发布后所有同学都看得到。</p>' +
            '<div class="bs-composer-row">' +
              '<label class="bs-field bs-field-wide"><span>标题（最多 ' + POST_TITLE_MAX + ' 字）</span><input class="bs-input" id="bsPostTitle" type="text" maxlength="' + POST_TITLE_MAX + '" placeholder="今天完成了什么？"></label>' +
              '<label class="bs-field"><span>标签</span><select class="bs-select" id="bsPostTag">' + postTagOptions + '</select></label>' +
            '</div>' +
            '<div class="bs-post-upload">' +
              '<label class="bs-btn bs-upload-btn" for="bsPostImage">选择图片</label>' +
              '<input class="bs-upload-input" id="bsPostImage" type="file" accept="image/jpeg,image/png,image/webp">' +
              '<span class="bs-upload-name" id="bsPostImageName">未选择图片（可选）</span>' +
              '<button type="button" class="bs-btn bs-upload-clear" id="bsPostImageClear" hidden>移除</button>' +
            '</div>' +
            '<div class="bs-post-preview" id="bsPostPreview" hidden><img id="bsPostPreviewImg" alt="待发布图片预览"></div>' +
            '<div class="bs-composer-foot">' +
              '<span class="bs-form-msg" id="bsPostMsg" role="status"></span>' +
              '<button type="submit" class="bs-btn bs-btn-primary" id="bsPostSubmit">发布晒图</button>' +
            '</div>' +
          '</form>' +
          '<div class="bs-post-grid" id="bsPostGrid"></div>' +
          '<div class="bs-empty" id="bsPostEmpty" hidden>还没有人晒图，来发布第一条学习记录吧。</div>' +
          '<p class="bs-footnote">晒图、点赞、评论会真实写入 Supabase（buddy_posts / buddy_post_likes / buddy_post_comments），所有登录同学可见；只有作者本人或管理员可以删除。</p>' +
        '</section>' +

        /* ---------- 树洞对讲机 ---------- */
        '<section class="bs-panel" data-bs-panel="radio" role="tabpanel" hidden>' +
          '<div class="bs-feed-banner" id="bsRadioBanner" data-state="loading" role="status" aria-live="polite">' +
            '<span class="bs-feed-dot" aria-hidden="true"></span>' +
            '<span class="bs-feed-text" id="bsRadioBannerText">正在读取树洞…</span>' +
            '<button type="button" class="bs-btn bs-feed-refresh" id="bsRadioRetry">刷新</button>' +
          '</div>' +
          '<div class="bs-radio">' +
            '<div class="bs-radio-feed">' +
              '<div class="bs-chips" id="bsVentChips" role="group" aria-label="按标签筛选树洞"></div>' +
              '<div class="bs-vents" id="bsVentList"></div>' +
              '<div class="bs-empty" id="bsVentEmpty" hidden>这个标签下还没有人说话，来投递第一条吧。</div>' +
            '</div>' +
            '<form class="bs-composer" id="bsVentForm" autocomplete="off">' +
              '<h3>也来吐槽一句</h3>' +
              '<p class="bs-composer-sub">匿名或留个昵称。内容会保存到 Supabase 树洞并对所有同学可见，默认匿名，请勿填写真实隐私信息。</p>' +
              '<textarea class="bs-textarea" id="bsVentText" rows="4" maxlength="' + VENT_MAX + '" placeholder="今天有什么想说的……（最多 ' + VENT_MAX + ' 字）" aria-label="吐槽内容"></textarea>' +
              '<div class="bs-composer-row">' +
                '<label class="bs-field"><span>标签</span><select class="bs-select" id="bsVentTag">' + tagOptions + '</select></label>' +
                '<label class="bs-field"><span>昵称（可不填）</span><input class="bs-input" id="bsVentNick" type="text" maxlength="' + NICK_MAX + '" placeholder="匿名同学"></label>' +
              '</div>' +
              '<div class="bs-composer-foot">' +
                '<span class="bs-count bs-num" id="bsVentCount">0 / ' + VENT_MAX + '</span>' +
                '<button type="submit" class="bs-btn bs-btn-primary" id="bsVentSubmit">投递到树洞</button>' +
              '</div>' +
              '<p class="bs-form-msg" id="bsVentMsg" hidden></p>' +
            '</form>' +
          '</div>' +
          '<p class="bs-footnote">树洞内容真实保存在 Supabase（buddy_vents），所有登录同学可见；不填昵称统一显示「匿名同学」，不会公开登录姓名；作者本人或管理员可删除自己的内容。</p>' +
        '</section>' +
      '</div>';
  }

  /* ============================================================
     云自习室 · Realtime Presence
     ============================================================ */

  /* ---------- 配置读取（/api/realtime/config 只下发 anon/publishable key） ---------- */
  function loadConfig(force) {
    if (rt.loaded && !force) return Promise.resolve(rt.cfg);
    if (rt.loading && !force) return rt.loading;
    var mySeq = ++cfgSeq;
    rt.loading = fetch('/api/realtime/config', { credentials: 'same-origin', cache: 'no-store' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (j) {
        if (mySeq !== cfgSeq) return rt.cfg;
        rt.loaded = true;
        var info = j && j.realtime;
        var user = j && j.authenticated && j.user && j.user.id ? j.user : null;
        if (!user) {
          rt.cfg = null; rt.available = false; rt.reason = 'NOT_LOGGED_IN';
          return null;
        }
        var cleanUser = { id: cleanStr(user.id, 80), name: cleanStr(user.name, 20) || '同学' };
        if (!info || !info.enabled || !info.url || !info.anonKey) {
          rt.cfg = { url: '', anonKey: '', user: cleanUser };
          rt.available = false;
          rt.reason = 'PUBLIC_KEY_MISSING';
          return rt.cfg;
        }
        rt.cfg = { url: String(info.url), anonKey: String(info.anonKey), user: cleanUser };
        if (!window.supabase || typeof window.supabase.createClient !== 'function') {
          rt.available = false; rt.reason = 'SDK_MISSING';
        } else {
          rt.available = true; rt.reason = '';
        }
        return rt.cfg;
      })
      .catch(function () {
        if (mySeq !== cfgSeq) return rt.cfg;
        rt.loaded = true; rt.cfg = null; rt.available = false; rt.reason = 'CONFIG_FAILED';
        return null;
      })
      .then(function (cfg) {
        if (mySeq === cfgSeq) rt.loading = null;
        if (active) renderRtBanner();
        return cfg;
      });
    return rt.loading;
  }

  function ensureClient() {
    if (rt.client) return rt.client;
    if (!rt.cfg || !rt.cfg.url || !rt.cfg.anonKey) return null;
    if (!window.supabase || typeof window.supabase.createClient !== 'function') return null;
    try {
      rt.client = window.supabase.createClient(rt.cfg.url, rt.cfg.anonKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        realtime: { timeout: RT_JOIN_TIMEOUT, heartbeatIntervalMs: 15000 }
      });
    } catch (_) {
      rt.client = null;
      rt.available = false;
      rt.reason = 'SDK_MISSING';
    }
    return rt.client;
  }

  function rtReasonText() {
    switch (rt.reason) {
      case 'NOT_LOGGED_IN': return '未登录';
      case 'PUBLIC_KEY_MISSING': return '服务端未配置 SUPABASE_ANON_KEY';
      case 'SDK_MISSING': return '实时组件未加载';
      case 'CONFIG_FAILED': return '配置读取失败';
      case 'CONNECT_FAILED': return '实时连接失败';
      default: return '实时服务不可用';
    }
  }

  function renderRtBanner() {
    if (!els.rtBanner) return;
    var state = 'warn';
    var text = '';
    var retry = false;
    if (!rt.loaded) {
      state = 'loading';
      text = '正在检测实时同桌服务…';
    } else if (focusId) {
      if (rt.status === 'connected') {
        state = 'ok';
        text = '实时同桌已连接 · ' + RT_TOPIC_PREFIX + focusId + ' · 在线 ' + getOnlineUsers().length + ' 人';
      } else if (rt.status === 'connecting' || rt.status === 'reconnecting') {
        state = 'loading';
        text = rt.status === 'reconnecting' ? '实时连接中断，正在重连…' : '正在连接实时同桌…';
        if (rt.retryCount > 0) text += '（第 ' + rt.retryCount + ' 次重试）';
      } else {
        text = '未连接实时同桌（' + rtReasonText() + '），已降级为本地单人计时';
        if (rt.autoRetry && rt.reason === 'CONNECT_FAILED') text += '，正在自动重试…';
        retry = rt.reason === 'CONNECT_FAILED' || rt.reason === 'CONFIG_FAILED';
      }
    } else if (rt.available) {
      state = 'ok';
      text = '实时服务就绪 · 进入房间后可看到同桌在线与专注时长';
    } else {
      text = '实时同桌不可用（' + rtReasonText() + '）· 进入房间将使用本地单人计时';
      retry = rt.reason === 'CONNECT_FAILED' || rt.reason === 'CONFIG_FAILED';
    }
    els.rtBanner.dataset.state = state;
    els.rtText.textContent = text;
    if (els.rtRetry) els.rtRetry.hidden = !retry;
  }

  /* ---------- Presence 数据解析 ---------- */
  function readPresence(channel) {
    var state = {};
    try { state = channel.presenceState() || {}; } catch (_) { state = {}; }
    var out = [];
    var seen = {};
    Object.keys(state).forEach(function (key) {
      if (out.length >= RT_MAX_MEMBERS) return;
      var arr = state[key];
      if (!Array.isArray(arr) || !arr.length) return;
      for (var i = arr.length - 1; i >= 0; i--) {
        var meta = arr[i] || {};
        var uid = cleanStr(meta.user_id, 80) || cleanStr(key, 80);
        if (!uid || seen[uid]) continue;
        seen[uid] = true;
        var joined = Number(meta.joined_at);
        if (!isFinite(joined) || joined <= 0) joined = Date.now();
        out.push({
          user_id: uid,
          name: cleanStr(meta.name, 20) || '同学',
          task: cleanStr(meta.task, 60) || '自习中',
          joined_at: joined
        });
        break;
      }
    });
    out.sort(compareMembers);
    return out;
  }

  function getOnlineUsers() {
    if (!focusId) return [];
    var list = rt.users && rt.users.length ? rt.users.slice() : [];
    var self = selfMember();
    var hasSelf = false;
    for (var i = 0; i < list.length; i++) {
      if (String(list[i].user_id) === String(self.user_id)) { hasSelf = true; break; }
    }
    if (!hasSelf) list.push(self);
    list.sort(compareMembers);
    return list;
  }

  /* ---------- 频道生命周期 ---------- */
  function clearConnectTimer() {
    if (rt.timer) { clearTimeout(rt.timer); rt.timer = null; }
  }
  function clearRetryTimer() {
    if (rt.retryTimer) { clearTimeout(rt.retryTimer); rt.retryTimer = null; }
  }
  function clearDegradeTimer() {
    if (rt.degradeTimer) { clearTimeout(rt.degradeTimer); rt.degradeTimer = null; }
  }
  function clearAllTimers() {
    clearConnectTimer();
    clearRetryTimer();
    clearDegradeTimer();
  }

  function dropChannel() {
    clearConnectTimer();
    rt.epoch += 1;
    var ch = rt.channel;
    var client = rt.client;
    var wasTracked = rt.tracked;
    rt.channel = null;
    rt.subscribed = false;
    rt.tracked = false;
    if (!ch) return;
    try {
      if (wasTracked && typeof ch.untrack === 'function') {
        var p = ch.untrack();
        if (p && typeof p.catch === 'function') p.catch(function () {});
      }
    } catch (_) {}
    try {
      if (client && typeof client.removeChannel === 'function') {
        var q = client.removeChannel(ch);
        if (q && typeof q.catch === 'function') q.catch(function () {});
      } else if (typeof ch.unsubscribe === 'function') {
        ch.unsubscribe();
      }
    } catch (_) {}
  }

  function buildPresence() {
    var me = identity();
    var room = findRoom(focusId);
    return {
      user_id: String(me.id),
      name: me.name || '同学',
      task: rt.task || (room ? room.task : '自习中'),
      joined_at: rt.joinedAt || Date.now()
    };
  }

  /* 硬降级：未登录 / 缺公共密钥 / 组件缺失 / 配置读取失败（不自动重连，CONFIG_FAILED 可手动重试） */
  function degrade(reason) {
    rt.reason = reason || rt.reason || 'CONFIG_FAILED';
    clearAllTimers();
    dropChannel();
    if (!focusId) { renderRtBanner(); return; }
    rt.status = 'local';
    rt.autoRetry = false;
    rt.users = [];
    renderRtBanner();
    renderMembers();
    renderStats();
  }

  /* 连接失败：先切到本地单人计时保证可用，并在后台持续自动重试直到连上 */
  function fallbackToLocal() {
    if (!focusId) return;
    clearDegradeTimer();
    // 若当前还有一次探测在途，保留它；等它失败后再排下一次，避免频繁断开重连
    if (rt.reason !== 'CONNECT_FAILED') rt.users = [];
    rt.reason = 'CONNECT_FAILED';
    rt.autoRetry = true;
    rt.status = 'local';
    renderRtBanner();
    renderMembers();
    renderStats();
    if (!rt.channel && !rt.retryTimer) scheduleRetry(2500);
  }

  function armDegradeTimer(deadline) {
    clearDegradeTimer();
    rt.deadline = deadline;
    var remain = deadline - Date.now();
    if (remain <= 0) { fallbackToLocal(); return; }
    rt.degradeTimer = setTimeout(function () {
      rt.degradeTimer = null;
      if (!focusId) return;
      if (rt.status !== 'connected') fallbackToLocal();
    }, remain);
  }

  function scheduleRetry(delay) {
    if (!focusId || rt.status === 'connected') return;
    clearRetryTimer();
    rt.retryCount += 1;
    var d = delay != null ? delay : Math.min(RT_RETRY_MIN + (rt.retryCount - 1) * 1000, RT_RETRY_MAX);
    rt.retryTimer = setTimeout(function () {
      rt.retryTimer = null;
      if (!focusId || rt.status === 'connected') return;
      startAttempt();
    }, d);
    renderRtBanner();
  }

  function startAttempt() {
    if (!focusId) return;
    var room = findRoom(focusId);
    if (!room) return;
    if (!rt.available || !rt.cfg || !rt.cfg.user) {
      if (rt.reason === 'CONFIG_FAILED') {
        loadConfig(true).then(function (cfg) {
          if (!focusId) return;
          if (!cfg || !rt.available || !rt.cfg || !rt.cfg.user) {
            degrade(rt.reason || 'CONFIG_FAILED');
            return;
          }
          connectRoom(room);
        });
      }
      return;
    }
    connectRoom(room);
  }

  /* 一次连接尝试失败（订阅超时/频道错误/客户端超时） */
  function handleConnectFailure() {
    if (!focusId) return;
    clearConnectTimer();
    dropChannel();
    if (!rt.deadline) {
      var base = rt.everSubscribed ? Date.now() : (rt.startedAt || Date.now());
      rt.deadline = base + RT_CONNECT_TIMEOUT;
    }
    if (rt.status === 'local' || Date.now() >= rt.deadline) {
      fallbackToLocal();
      return;
    }
    rt.status = rt.everSubscribed ? 'reconnecting' : 'connecting';
    renderMembers();
    renderStats();
    renderRtBanner();
    armDegradeTimer(rt.deadline);
    scheduleRetry();
  }

  function trackFailed() {
    if (!focusId) return;
    clearConnectTimer();
    dropChannel(); // 先 untrack + removeChannel，再进入本地模式并安排重试
    fallbackToLocal();
  }

  function trackSelf(channel, epoch) {
    rt.tracked = true;
    var payload = buildPresence();
    try {
      var p = channel.track(payload);
      if (p && typeof p.then === 'function') {
        p.then(function (res) {
          if (epoch !== rt.epoch || rt.channel !== channel) return;
          if (res !== 'ok') { trackFailed(); return; }
          rt.reason = '';
          rt.autoRetry = false;
          rt.retryCount = 0;
          rt.deadline = 0;
          clearAllTimers();
          rt.status = 'connected';
          handlePresenceSync();
        }).catch(function () {
          if (epoch !== rt.epoch || rt.channel !== channel) return;
          trackFailed();
        });
      }
    } catch (_) {
      if (epoch === rt.epoch && rt.channel === channel) trackFailed();
    }
  }

  function connectRoom(room) {
    var client = ensureClient();
    if (!client || !rt.cfg || !rt.cfg.user) { degrade(rt.reason || 'CONFIG_FAILED'); return; }
    clearRetryTimer();
    clearConnectTimer();
    dropChannel();
    var epoch = rt.epoch;
    rt.reason = '';
    var probing = rt.status === 'local'; // 本地降级期间的静默重试：成功后直接切回实时
    if (!probing) rt.status = rt.everSubscribed ? 'reconnecting' : 'connecting';
    rt.subscribed = false;
    rt.tracked = false;

    var me = rt.cfg.user;
    var topic = RT_TOPIC_PREFIX + room.id;
    var channel;
    try {
      channel = client.channel(topic, {
        config: { presence: { key: String(me.id), enabled: true } }
      });
    } catch (_) {
      degrade('SDK_MISSING');
      return;
    }
    rt.channel = channel;

    function alive() {
      return epoch === rt.epoch && rt.channel === channel && !!focusId;
    }

    try {
      channel.on('presence', { event: 'sync' }, function () {
        if (!alive()) return;
        handlePresenceSync();
      });
    } catch (_) {
      degrade('SDK_MISSING');
      return;
    }

    rt.timer = setTimeout(function () {
      if (!alive()) return;
      if (!rt.subscribed) handleConnectFailure();
    }, RT_JOIN_TIMEOUT + 2000);

    try {
      channel.subscribe(function (status) {
        if (!alive()) return;
        if (status === 'SUBSCRIBED') {
          clearConnectTimer();
          rt.subscribed = true;
          rt.everSubscribed = true;
          if (!probing) rt.status = 'connected';
          // 首次订阅、自动重试与断线重连都会走到这里：用同一个 joined_at 重新 track
          trackSelf(channel, epoch);
          renderRtBanner();
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          handleConnectFailure();
        }
      }, RT_JOIN_TIMEOUT);
    } catch (_) {
      handleConnectFailure();
    }
  }

  function handlePresenceSync() {
    if (!focusId || !rt.channel) return;
    var list = readPresence(rt.channel);
    var self = selfMember();
    var hasSelf = false;
    for (var i = 0; i < list.length; i++) {
      if (String(list[i].user_id) === String(self.user_id)) { hasSelf = true; break; }
    }
    if (!list.length) list = [self];
    else if (!hasSelf) list.push(self);
    list.sort(compareMembers);
    rt.users = list;
    renderMembers();
    renderRtBanner();
  }

  function enterRoom(id, savedJoinedAt) {
    var room = findRoom(id);
    if (!room || focusId === id) return;
    if (focusId) exitRoom();

    var now = Date.now();
    var joinedAt = Number(savedJoinedAt) || 0;
    if (!isFinite(joinedAt) || joinedAt <= 0 || joinedAt > now || now - joinedAt > FOCUS_MAX_AGE) joinedAt = now;

    focusId = id;
    clearAllTimers();
    rt.joinedAt = joinedAt;
    rt.startedAt = now;
    writeFocus(id, joinedAt);
    rt.deadline = 0;
    rt.everSubscribed = false;
    rt.autoRetry = false;
    rt.retryCount = 0;
    rt.task = room.task;
    rt.users = [];
    rt.status = 'connecting';
    rt.subscribed = false;
    rt.tracked = false;

    showRoomView(room);
    renderMembers();
    renderStats();
    startTicker();
    renderRtBanner();

    var enterId = id;
    if (rt.loaded) {
      if (!rt.available || !rt.cfg || !rt.cfg.user) {
        degrade(rt.reason || 'CONFIG_FAILED');
        return;
      }
      connectRoom(room);
      return;
    }
    loadConfig(false).then(function () {
      if (focusId !== enterId) return;
      if (!rt.available || !rt.cfg || !rt.cfg.user) {
        degrade(rt.reason || 'CONFIG_FAILED');
        return;
      }
      connectRoom(room);
    });
  }

  function exitRoom(keepSaved) {
    if (!keepSaved) clearFocus();
    if (!focusId && !rt.channel) return;
    clearAllTimers();
    dropChannel();
    stopTicker();
    focusId = null;
    rt.joinedAt = 0;
    rt.startedAt = 0;
    rt.deadline = 0;
    rt.everSubscribed = false;
    rt.autoRetry = false;
    rt.retryCount = 0;
    rt.task = '';
    rt.users = [];
    rt.status = 'idle';
    rt.subscribed = false;
    memberRefs = {};
    if (els.memberGrid) els.memberGrid.textContent = '';
    showLobbyView();
    renderStats();
    renderRtBanner();
  }

  function retryRealtime() {
    if (!focusId) {
      loadConfig(true).then(function () { if (active) renderRtBanner(); });
      return;
    }
    var room = findRoom(focusId);
    if (!room) return;
    clearAllTimers();
    dropChannel();
    rt.startedAt = Date.now();
    rt.deadline = 0;
    rt.everSubscribed = false;
    rt.autoRetry = false;
    rt.retryCount = 0;
    rt.reason = '';
    rt.status = 'connecting';
    rt.users = [];
    rt.subscribed = false;
    rt.tracked = false;
    renderMembers();
    renderStats();
    renderRtBanner();
    loadConfig(true).then(function () {
      if (!focusId || focusId !== room.id) return;
      if (!rt.available || !rt.cfg || !rt.cfg.user) {
        degrade(rt.reason || 'CONFIG_FAILED');
        return;
      }
      connectRoom(room);
    });
  }

  /* ---------- 云自习室 · 大厅与房间内页渲染 ---------- */
  function renderRooms() {
    els.roomGrid.textContent = '';
    rooms.forEach(function (room) {
      var card = h('article', 'bs-room');
      card.dataset.room = room.id;
      card.dataset.tone = room.tone;

      var top = h('div', 'bs-room-top');
      top.appendChild(h('span', 'bs-subject', room.subject));
      var online = h('span', 'bs-online');
      online.appendChild(h('i', 'bs-online-dot'));
      online.appendChild(document.createTextNode('实时在线'));
      top.appendChild(online);
      card.appendChild(top);

      card.appendChild(h('h3', 'bs-room-name', room.name));
      card.appendChild(h('p', 'bs-room-place', room.place));

      var timerRow = h('div', 'bs-room-timer-row');
      timerRow.appendChild(h('span', 'bs-timer bs-num', fmtClock(room.minutes * 60)));
      timerRow.appendChild(h('span', 'bs-room-state', '目标 ' + room.minutes + ' 分钟'));
      card.appendChild(timerRow);

      var hint = h('div', 'bs-task-hint');
      hint.appendChild(h('span', 'bs-task-label', '当前绑定任务'));
      hint.appendChild(h('b', 'bs-task-name', room.task));
      card.appendChild(hint);

      var btn = h('button', 'bs-btn bs-btn-primary bs-btn-block', '进入专注');
      btn.type = 'button';
      btn.dataset.bsAct = 'enter';
      btn.dataset.room = room.id;
      card.appendChild(btn);

      els.roomGrid.appendChild(card);
    });
  }

  function showRoomView(room) {
    els.roomLobby.hidden = true;
    els.roomView.hidden = false;
    els.roomView.dataset.tone = room.tone;
    els.inroomSubject.textContent = room.subject;
    els.inroomName.textContent = room.name;
    els.inroomMeta.textContent = room.place + ' · 目标 ' + room.minutes + ' 分钟 · 频道 ' + RT_TOPIC_PREFIX + room.id;
    if (els.taskInput) els.taskInput.value = rt.task;
    if (els.taskMsg) els.taskMsg.textContent = '';
  }

  function showLobbyView() {
    if (els.roomView) els.roomView.hidden = true;
    if (els.roomLobby) els.roomLobby.hidden = false;
  }

  function renderMembers() {
    if (!els.memberGrid) return;
    var users = getOnlineUsers();
    memberRefs = {};
    els.memberGrid.textContent = '';
    var room = findRoom(focusId);

    users.forEach(function (u) {
      var me = isSelf(u);
      var card = h('article', 'bs-member' + (me ? ' is-me' : ''));
      card.dataset.uid = u.user_id;

      var top = h('div', 'bs-member-top');
      var av = h('span', 'bs-avatar-lg bs-av-' + (hashStr(u.user_id) % 6), initialOf(u.name));
      top.appendChild(av);

      var idBox = h('div', 'bs-member-id');
      var nameRow = h('div', 'bs-member-name');
      nameRow.appendChild(h('span', 'bs-member-nick', u.name));
      if (me) nameRow.appendChild(h('span', 'bs-me-tag', '我'));
      idBox.appendChild(nameRow);

      var taskEl = h('div', 'bs-member-task');
      taskEl.appendChild(document.createTextNode('正在做：'));
      taskEl.appendChild(h('b', null, u.task));
      idBox.appendChild(taskEl);
      top.appendChild(idBox);
      card.appendChild(top);

      var elapsed = h('div', 'bs-elapsed bs-num', '已专注 00:00:00');
      card.appendChild(elapsed);

      var foot = h('div', 'bs-member-foot');
      foot.appendChild(h('span', 'bs-member-state', me ? '我已进入专注' : '专注中'));
      var goal = h('span', 'bs-member-goal', room ? ('目标 ' + room.minutes + ' 分钟') : '');
      foot.appendChild(goal);
      card.appendChild(foot);

      els.memberGrid.appendChild(card);
      memberRefs[u.user_id] = { el: elapsed, goal: goal };
    });

    if (els.inroomOnline) els.inroomOnline.textContent = String(users.length);
    if (els.statOnline) els.statOnline.textContent = String(users.length);
    refreshElapsed();
  }

  function refreshElapsed() {
    if (!focusId) return;
    var room = findRoom(focusId);
    var target = room ? room.minutes * 60 : 0;
    var now = Date.now();
    var users = getOnlineUsers();
    var self = null;

    users.forEach(function (u) {
      if (isSelf(u)) self = u;
      var ref = memberRefs[u.user_id];
      if (!ref) return;
      var sec = Math.max(0, Math.floor((now - u.joined_at) / 1000));
      var txt = '已专注 ' + fmtHms(sec);
      if (ref.el.textContent !== txt) ref.el.textContent = txt;
      if (ref.goal && target > 0) {
        var done = sec >= target;
        ref.goal.classList.toggle('is-done', done);
        var gt = done ? '已达成目标 ' + room.minutes + ' 分钟' : '目标 ' + room.minutes + ' 分钟';
        if (ref.goal.textContent !== gt) ref.goal.textContent = gt;
      }
    });

    if (self && els.statDone) {
      els.statDone.textContent = fmtHms(Math.max(0, Math.floor((now - self.joined_at) / 1000)));
    }
  }

  function renderStats() {
    if (!els.statOnline) return;
    if (!focusId) {
      els.statOnline.textContent = '—';
      els.statFocus.textContent = '未开始';
      els.statDone.textContent = '—';
      return;
    }
    var room = findRoom(focusId);
    var users = getOnlineUsers();
    els.statOnline.textContent = String(users.length);
    els.statFocus.textContent = room ? room.name : '—';
    var self = null;
    for (var i = 0; i < users.length; i++) if (isSelf(users[i])) { self = users[i]; break; }
    if (self) els.statDone.textContent = fmtHms(Math.max(0, Math.floor((Date.now() - self.joined_at) / 1000)));
  }

  function startTicker() {
    if (ticker) return;
    ticker = setInterval(tick, 1000);
    tick();
  }

  function stopTicker() {
    if (ticker) { clearInterval(ticker); ticker = null; }
  }

  function tick() {
    if (!focusId) { stopTicker(); return; }
    refreshElapsed();
  }

  function setTaskMsg(msg) {
    if (els.taskMsg) els.taskMsg.textContent = msg || '';
  }

  function saveTask() {
    if (!focusId || !els.taskInput) return;
    var room = findRoom(focusId);
    var val = cleanStr(els.taskInput.value, 40) || (room ? room.task : '自习中');
    rt.task = val;
    els.taskInput.value = val;

    // 立即更新自己的卡片，随后再广播最新 presence
    rt.users = rt.users.map(function (m) {
      return isSelf(m) ? { user_id: m.user_id, name: m.name, task: val, joined_at: m.joined_at } : m;
    });
    renderMembers();

    if (rt.channel && rt.subscribed && rt.status === 'connected') {
      try {
        rt.tracked = true;
        var p = rt.channel.track(buildPresence());
        if (p && typeof p.then === 'function') {
          p.then(function (res) {
            if (!focusId) return;
            setTaskMsg(res === 'ok' ? '任务已更新，同桌可见' : '任务已保存（实时同步失败，仅本地）');
          }).catch(function () {
            if (focusId) setTaskMsg('任务已保存（实时同步失败，仅本地）');
          });
        } else {
          setTaskMsg('任务已更新，同桌可见');
        }
      } catch (_) {
        setTaskMsg('任务已保存（实时同步失败，仅本地）');
      }
    } else if (rt.channel && rt.status === 'connecting') {
      setTaskMsg('任务已保存，连接成功后自动同步');
    } else {
      setTaskMsg('任务已保存（本地模式，仅自己可见）');
    }
  }

  /* ================= 晒图 / 树洞 · 数据接口 ================= */
  function apiFetch(url, opts) {
    opts = opts || {};
    var init = {
      method: opts.method || 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: {}
    };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    return fetch(url, init).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (j) {
        if (!res.ok || (j && j.success === false)) {
          var msg = (j && j.message) || ('请求失败（HTTP ' + res.status + '）');
          var err = new Error(msg);
          err.code = (j && j.code) || ('HTTP_' + res.status);
          err.status = res.status;
          throw err;
        }
        return j || {};
      });
    });
  }

  function fmtRelTime(iso) {
    var t = Date.parse(iso || '');
    if (!isFinite(t)) return '';
    var now = Date.now();
    var diff = now - t;
    if (diff < 0) diff = 0;
    if (diff < 60 * 1000) return '刚刚';
    if (diff < 3600 * 1000) return Math.floor(diff / 60000) + ' 分钟前';
    if (diff < 24 * 3600 * 1000) return Math.floor(diff / 3600000) + ' 小时前';
    var d = new Date(t);
    var hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    var today = new Date(now);
    var startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
    if (t >= startOfToday - 86400000 && t < startOfToday) return '昨天 ' + hm;
    return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + hm;
  }

  function toneOfTag(tag) {
    return POST_TONE[tag] || 'daily';
  }

  function normalizePost(p) {
    p = p || {};
    return {
      id: String(p.id == null ? '' : p.id),
      tone: p.tone || toneOfTag(p.tag),
      tag: p.tag || '自习打卡',
      mark: p.mark || '',
      title: p.title || '',
      author: p.author || '同学',
      createdAt: p.created_at || p.createdAt || '',
      likes: Number(p.likes) || 0,
      liked: !!p.liked,
      mine: !!p.mine,
      image: p.image || null,
      comments: (p.comments || []).map(function (c) {
        return {
          id: c.id != null ? String(c.id) : '',
          who: c.who || '同学',
          text: c.text || '',
          createdAt: c.created_at || c.createdAt || '',
          mine: !!c.mine
        };
      })
    };
  }

  function normalizeVent(v) {
    v = v || {};
    return {
      id: String(v.id == null ? '' : v.id),
      name: v.name || '匿名同学',
      tag: v.tag || '日常',
      text: v.text || '',
      createdAt: v.created_at || v.createdAt || '',
      mine: !!v.mine
    };
  }

  function renderFeedBanners() {
    if (!els.galleryBanner) return;
    var st = 'ok';
    var gText = '';
    var rText = '';
    if (feed.loading && !feed.loaded) {
      st = 'loading';
      gText = '正在读取晒图…';
      rText = '正在读取树洞…';
    } else if (feed.ready === false) {
      st = feed.code === 'NO_BUDDY_MIGRATION' ? 'setup' : 'error';
      gText = feed.message || '晒图加载失败，请点击「刷新」重试';
      rText = feed.message || '树洞加载失败，请点击「刷新」重试';
    } else if (feed.errText) {
      st = 'error';
      gText = feed.errText;
      rText = feed.errText;
    } else {
      st = 'ok';
      gText = '晒图已同步 · 共 ' + posts.length + ' 条 · 所有同学可见';
      rText = '树洞已同步 · 共 ' + vents.length + ' 条 · 默认匿名';
    }
    els.galleryBanner.dataset.state = st;
    els.galleryBannerText.textContent = gText;
    if (els.radioBanner) {
      els.radioBanner.dataset.state = st;
      els.radioBannerText.textContent = rText;
    }
  }

  function loadFeed(force) {
    if (feed.loading && !force) return feed.loading;
    var mySeq = ++feed.seq;
    feed.errText = '';
    if (!feed.loaded) renderFeedBanners();
    var p = apiFetch('/api/buddy/feed')
      .then(function (j) {
        if (mySeq !== feed.seq) return;
        feed.loaded = true;
        feed.lastAt = Date.now();
        feed.errText = '';
        if (j.ready === false) {
          feed.ready = false;
          feed.code = j.code || 'NO_BUDDY_MIGRATION';
          feed.message = '伴学空间数据表尚未初始化：请在 Supabase → SQL Editor 执行 ' +
            (j.migration || 'supabase/migration-v11-buddy-space.sql') + '，完成后点击「刷新」。';
          posts = [];
          vents = [];
        } else {
          feed.ready = true;
          feed.code = '';
          feed.message = '';
          posts = (j.posts || []).map(normalizePost);
          vents = (j.vents || []).map(normalizeVent);
        }
        renderFeed();
      })
      .catch(function (err) {
        if (mySeq !== feed.seq) return;
        feed.loaded = true;
        feed.lastAt = Date.now();
        var msg;
        if (err && (err.code === 'UNAUTHORIZED' || err.code === 'LOGIN_REQUIRED' || err.status === 401)) {
          msg = '登录已失效，请重新登录后使用伴学空间。';
        } else {
          msg = (err && err.message) || '读取伴学空间数据失败，请稍后重试。';
        }
        if (feed.ready === true) {
          // 已有成功加载的数据：保留页面内容，仅在横幅提示本次刷新失败
          feed.errText = '刷新失败：' + msg;
        } else {
          feed.ready = false;
          feed.code = (err && err.code) || 'FEED_FAILED';
          feed.message = msg;
        }
        renderFeedBanners();
      })
      .then(function () {
        if (mySeq !== feed.seq) return;
        feed.loading = null;
      });
    feed.loading = p;
    return p;
  }

  function renderFeed() {
    renderFeedBanners();
    renderPosts();
    renderVents(null);
    updateTabCounts();
  }

  function stopFeedPoll() {
    if (feedPoll) { clearInterval(feedPoll); feedPoll = null; }
  }

  function startFeedPoll() {
    stopFeedPoll();
    feedPoll = setInterval(function () {
      if (!active || document.hidden) return;
      if (activeTab !== 'gallery' && activeTab !== 'radio') return;
      if (feed.loading) return;
      loadFeed(false);
    }, 25000);
  }

  function maybeRefreshFeed() {
    if (!feed.loaded) { loadFeed(false); return; }
    if (!feed.loading && Date.now() - feed.lastAt > 15000) loadFeed(false);
  }

  /* ================= 学习晒图 ================= */
  function setPostMsg(msg, ok) {
    if (!els.postMsg) return;
    els.postMsg.textContent = msg || '';
    els.postMsg.classList.toggle('is-ok', !!ok);
  }

  function setPostTip(postId, msg) {
    var ref = postRefs[postId];
    if (ref && ref.tip) ref.tip.textContent = msg || '';
  }

  function buildComment(c) {
    var li = h('li', 'bs-comment');
    li.appendChild(h('b', null, c.mine ? '我' : (c.who || '同学')));
    li.appendChild(document.createTextNode(c.text || ''));
    return li;
  }

  function syncLikeUi(post, ref) {
    if (!post || !ref) return;
    ref.likeBtn.classList.toggle('is-liked', !!post.liked);
    ref.likeBtn.setAttribute('aria-pressed', post.liked ? 'true' : 'false');
    ref.likeBtn.setAttribute('aria-label', post.liked ? '取消点赞' : '点赞');
    ref.likeText.textContent = String(post.likes);
  }

  function renderPosts(newId) {
    if (!els.postGrid) return;
    els.postGrid.textContent = '';
    postRefs = {};
    if (els.postEmpty) els.postEmpty.hidden = !(feed.ready === true && posts.length === 0);

    posts.forEach(function (post) {
      var card = h('article', 'bs-post' + (post.id === newId ? ' is-new' : ''));
      card.dataset.post = post.id;

      var cover;
      if (post.image) {
        cover = h('div', 'bs-cover bs-cover--img');
        var img = h('img');
        img.src = post.image;
        img.alt = post.title;
        img.loading = 'lazy';
        cover.appendChild(img);
        cover.appendChild(h('span', 'bs-cover-tag', '#' + post.tag));
      } else {
        cover = h('div', 'bs-cover bs-cover--' + post.tone);
        cover.appendChild(h('span', 'bs-cover-tag', '#' + post.tag));
        if (post.mark) cover.appendChild(h('span', 'bs-cover-mark', post.mark));
      }
      card.appendChild(cover);

      var body = h('div', 'bs-post-body');
      body.appendChild(h('h3', 'bs-post-title', post.title));

      var meta = h('div', 'bs-post-meta');
      var author = h('span', 'bs-post-author');
      author.appendChild(h('span', 'bs-avatar', initialOf(post.author)));
      author.appendChild(h('span', 'bs-author-name', post.author));
      author.appendChild(h('span', 'bs-dot-sep', '·'));
      author.appendChild(h('span', 'bs-post-time', fmtRelTime(post.createdAt)));
      meta.appendChild(author);

      var actions = h('span', 'bs-post-actions');
      if (post.mine) {
        var delBtn = h('button', 'bs-post-del', '删除');
        delBtn.type = 'button';
        delBtn.dataset.postDel = post.id;
        delBtn.title = '删除我的晒图';
        delBtn.setAttribute('aria-label', '删除我的晒图');
        actions.appendChild(delBtn);
      }
      var likeBtn = h('button', 'bs-like-btn' + (post.liked ? ' is-liked' : ''));
      likeBtn.type = 'button';
      likeBtn.dataset.post = post.id;
      likeBtn.setAttribute('aria-pressed', post.liked ? 'true' : 'false');
      likeBtn.setAttribute('aria-label', post.liked ? '取消点赞' : '点赞');
      likeBtn.appendChild(icon('i-heart'));
      var likeText = h('span', 'bs-num', String(post.likes));
      likeBtn.appendChild(likeText);
      actions.appendChild(likeBtn);
      meta.appendChild(actions);
      body.appendChild(meta);

      var tip = h('p', 'bs-post-tip');
      tip.setAttribute('role', 'status');
      body.appendChild(tip);

      var commentsHead = h('div', 'bs-comments-head');
      var commentCount = h('span', 'bs-comments-count bs-num', '评论 ' + post.comments.length);
      commentsHead.appendChild(commentCount);
      body.appendChild(commentsHead);

      var commentsEl = h('ul', 'bs-comments');
      post.comments.forEach(function (c) { commentsEl.appendChild(buildComment(c)); });
      body.appendChild(commentsEl);

      var form = h('form', 'bs-comment-form');
      form.dataset.post = post.id;
      var input = h('input', 'bs-input');
      input.type = 'text';
      input.maxLength = COMMENT_MAX;
      input.placeholder = '写句鼓励的话…';
      input.autocomplete = 'off';
      input.setAttribute('aria-label', '评论内容');
      var submit = h('button', 'bs-btn bs-btn-primary', '发送');
      submit.type = 'submit';
      form.appendChild(input);
      form.appendChild(submit);
      body.appendChild(form);

      card.appendChild(body);
      els.postGrid.appendChild(card);
      postRefs[post.id] = {
        likeBtn: likeBtn, likeText: likeText, commentsEl: commentsEl,
        commentCount: commentCount, input: input, submit: submit, tip: tip
      };
    });
  }

  function toggleLike(postId) {
    var post = findPost(postId);
    var ref = postRefs[postId];
    if (!post || !ref) return;
    if (pendingLike[postId]) return;
    if (feed.ready !== true) {
      setPostTip(postId, feed.message || '数据尚未就绪，请稍后重试');
      return;
    }
    pendingLike[postId] = true;
    ref.likeBtn.disabled = true;
    setPostTip(postId, '');
    apiFetch('/api/buddy/posts/' + encodeURIComponent(postId) + '/like', { method: 'POST' })
      .then(function (j) {
        post.liked = !!j.liked;
        post.likes = Number(j.likes) || 0;
        syncLikeUi(post, ref);
      })
      .catch(function (err) {
        setPostTip(postId, (err && err.message) || '操作失败，请稍后重试');
      })
      .then(function () {
        pendingLike[postId] = false;
        ref.likeBtn.disabled = false;
        syncLikeUi(post, ref);
      });
  }

  function addComment(postId) {
    var post = findPost(postId);
    var ref = postRefs[postId];
    if (!post || !ref) return;
    var text = ref.input.value.trim();
    if (!text) { ref.input.focus(); return; }
    if (feed.ready !== true) {
      setPostTip(postId, feed.message || '数据尚未就绪，请稍后重试');
      return;
    }
    if (ref.submit.disabled) return;
    ref.submit.disabled = true;
    setPostTip(postId, '');
    apiFetch('/api/buddy/posts/' + encodeURIComponent(postId) + '/comments', {
      method: 'POST',
      body: { content: text }
    }).then(function (j) {
      var c = j.data || {};
      var item = {
        id: c.id != null ? String(c.id) : '',
        who: c.who || '同学',
        text: c.text || text,
        createdAt: c.created_at || '',
        mine: c.mine !== false
      };
      post.comments.push(item);
      var li = buildComment(item);
      li.classList.add('is-new');
      if (ref.commentsEl) ref.commentsEl.appendChild(li);
      if (ref.commentCount) ref.commentCount.textContent = '评论 ' + post.comments.length;
      if (postRefs[postId] === ref) {
        ref.input.value = '';
        ref.input.focus();
      }
    }).catch(function (err) {
      setPostTip(postId, (err && err.message) || '评论失败，请稍后重试');
    }).then(function () {
      if (ref.submit) ref.submit.disabled = false;
    });
  }

  function deletePost(postId) {
    var post = findPost(postId);
    if (!post || pendingDelete[postId]) return;
    if (feed.ready !== true) {
      setPostMsg(feed.message || '数据尚未就绪，请稍后重试');
      return;
    }
    var ok = true;
    try { ok = window.confirm('确定删除这条晒图吗？删除后不可恢复。'); } catch (_) { ok = true; }
    if (!ok) return;
    pendingDelete[postId] = true;
    apiFetch('/api/buddy/posts/' + encodeURIComponent(postId), { method: 'DELETE' })
      .then(function () {
        posts = posts.filter(function (p) { return p.id !== postId; });
        renderPosts();
        renderFeedBanners();
        updateTabCounts();
        setPostMsg('已删除', true);
      })
      .catch(function (err) {
        setPostMsg((err && err.message) || '删除失败，请稍后重试');
      })
      .then(function () { pendingDelete[postId] = false; });
  }

  /* ---------- 图片选择：本地压缩为 JPEG data URL（最长边 ≤ 1280px，≤ 2 MB） ---------- */
  function defaultUploadName() { return '未选择图片（可选）'; }

  function clearPostImage() {
    postImageToken += 1;
    postImageData = null;
    if (els.postImage) { try { els.postImage.value = ''; } catch (_) {} }
    if (els.postPreview) els.postPreview.hidden = true;
    if (els.postPreviewImg) els.postPreviewImg.removeAttribute('src');
    if (els.postImageName) els.postImageName.textContent = defaultUploadName();
    if (els.postImageClear) els.postImageClear.hidden = true;
  }

  function compressImage(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        try {
          var iw = img.naturalWidth || img.width;
          var ih = img.naturalHeight || img.height;
          if (!iw || !ih) { URL.revokeObjectURL(url); reject(new Error('图片尺寸无效')); return; }
          var scale = Math.min(1, IMG_EDGE / Math.max(iw, ih));
          var w = Math.max(1, Math.round(iw * scale));
          var hh = Math.max(1, Math.round(ih * scale));
          var canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = hh;
          var ctx = canvas.getContext('2d');
          if (!ctx) { URL.revokeObjectURL(url); reject(new Error('当前浏览器不支持图片压缩')); return; }
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, hh);
          ctx.drawImage(img, 0, 0, w, hh);
          var q = 0.82;
          var dataUrl = canvas.toDataURL('image/jpeg', q);
          var guard = 0;
          while (dataUrl.length > IMG_MAX_DATAURL && guard < 5) {
            q = Math.max(0.45, q - 0.12);
            dataUrl = canvas.toDataURL('image/jpeg', q);
            guard += 1;
          }
          if (dataUrl.length > IMG_MAX_DATAURL) {
            // 质量降到底仍过大：再按 0.75 比例缩小尺寸重绘一次
            var w2 = Math.max(1, Math.round(w * 0.75));
            var h2 = Math.max(1, Math.round(hh * 0.75));
            canvas.width = w2;
            canvas.height = h2;
            var ctx2 = canvas.getContext('2d');
            ctx2.fillStyle = '#ffffff';
            ctx2.fillRect(0, 0, w2, h2);
            ctx2.drawImage(img, 0, 0, w2, h2);
            dataUrl = canvas.toDataURL('image/jpeg', 0.68);
          }
          URL.revokeObjectURL(url);
          if (dataUrl.length > IMG_MAX_DATAURL) {
            reject(new Error('图片压缩后仍超过 2 MB，请换一张'));
            return;
          }
          resolve(dataUrl);
        } catch (e) {
          URL.revokeObjectURL(url);
          reject(new Error('图片处理失败，请换一张'));
        }
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error('图片读取失败，请确认文件是有效的图片'));
      };
      img.src = url;
    });
  }

  function onPostImageChange() {
    var file = els.postImage && els.postImage.files && els.postImage.files[0];
    if (!file) { clearPostImage(); return; }
    var type = String(file.type || '').toLowerCase();
    if (['image/jpeg', 'image/png', 'image/webp'].indexOf(type) < 0) {
      clearPostImage();
      setPostMsg('仅支持 JPG / PNG / WebP 图片');
      return;
    }
    if (file.size > IMG_MAX_RAW) {
      clearPostImage();
      setPostMsg('图片原文件不能超过 10 MB');
      return;
    }
    var token = ++postImageToken;
    setPostMsg('');
    els.postImageName.textContent = '正在压缩图片…';
    if (els.postImageClear) els.postImageClear.hidden = true;
    compressImage(file).then(function (dataUrl) {
      if (token !== postImageToken) return;
      postImageData = dataUrl;
      var approxKb = Math.round(dataUrl.length * 0.75 / 1024);
      els.postImageName.textContent = (file.name || '已选图片') + ' · 压缩后约 ' + approxKb + ' KB';
      els.postPreviewImg.src = dataUrl;
      els.postPreview.hidden = false;
      els.postImageClear.hidden = false;
    }).catch(function (err) {
      if (token !== postImageToken) return;
      clearPostImage();
      setPostMsg((err && err.message) || '图片处理失败，请换一张');
    });
  }

  function submitPost() {
    if (postBusy) return;
    var title = cleanStr(els.postTitle.value, POST_TITLE_MAX);
    if (!title) { setPostMsg('先写个标题吧'); els.postTitle.focus(); return; }
    if (feed.ready !== true) {
      setPostMsg(feed.message || '数据尚未就绪，请稍后重试');
      return;
    }
    var tag = els.postTag.value;
    if (POST_TAGS.indexOf(tag) < 0) tag = POST_TAGS[POST_TAGS.length - 1];
    var payload = { title: title, tag: tag };
    if (postImageData) payload.image = postImageData;
    postBusy = true;
    els.postSubmit.disabled = true;
    els.postSubmit.textContent = '发布中…';
    setPostMsg('');
    apiFetch('/api/buddy/posts', { method: 'POST', body: payload })
      .then(function (j) {
        var p = normalizePost(j.data || {});
        posts.unshift(p);
        els.postTitle.value = '';
        clearPostImage();
        renderPosts(p.id);
        renderFeedBanners();
        updateTabCounts();
        setPostMsg('发布成功，已写入数据库', true);
      })
      .catch(function (err) {
        setPostMsg((err && err.message) || '发布失败，请稍后重试');
      })
      .then(function () {
        postBusy = false;
        els.postSubmit.disabled = false;
        els.postSubmit.textContent = '发布晒图';
      });
  }

  /* ================= 树洞对讲机 ================= */
  function renderChips() {
    els.ventChips.textContent = '';
    ['全部'].concat(VENT_TAGS).forEach(function (tag) {
      var count = tag === '全部'
        ? vents.length
        : vents.filter(function (v) { return v.tag === tag; }).length;
      var btn = h('button', 'bs-chip');
      btn.type = 'button';
      btn.dataset.tag = tag;
      var active = radioFilter === tag;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      btn.appendChild(document.createTextNode(tag));
      btn.appendChild(h('span', 'bs-chip-count bs-num', String(count)));
      els.ventChips.appendChild(btn);
    });
  }

  function buildVent(v, isNew) {
    var item = h('article', 'bs-vent' + (isNew ? ' is-new' : ''));
    item.dataset.vent = v.id;
    var head = h('div', 'bs-vent-head');
    head.appendChild(h('span', 'bs-vent-name', v.name));
    var tag = h('span', 'bs-vent-tag', v.tag);
    tag.dataset.vtag = VENT_TAG_CLASS[v.tag] || 'daily';
    head.appendChild(tag);
    if (v.mine) {
      var del = h('button', 'bs-vent-del', '删除');
      del.type = 'button';
      del.dataset.ventDel = v.id;
      del.title = '删除我的树洞';
      del.setAttribute('aria-label', '删除我的树洞');
      head.appendChild(del);
    }
    head.appendChild(h('span', 'bs-vent-time bs-num', fmtRelTime(v.createdAt) || '刚刚'));
    item.appendChild(head);
    item.appendChild(h('p', 'bs-vent-text', v.text));
    return item;
  }

  function renderVents(newId) {
    if (!els.ventList) return;
    els.ventList.textContent = '';
    renderChips();
    var shown = radioFilter === '全部'
      ? vents
      : vents.filter(function (v) { return v.tag === radioFilter; });
    if (feed.ready === true) {
      shown.forEach(function (v) {
        els.ventList.appendChild(buildVent(v, v.id === newId));
      });
    }
    els.ventEmpty.hidden = !(feed.ready === true && shown.length === 0);
    updateTabCounts();
  }

  function updateVentCount() {
    if (!els.ventText || !els.ventCount) return;
    var len = els.ventText.value.length;
    els.ventCount.textContent = len + ' / ' + VENT_MAX;
    els.ventCount.classList.toggle('is-near', len >= VENT_MAX - 20);
  }

  function showVentMsg(msg, ok) {
    els.ventMsg.textContent = msg || '';
    els.ventMsg.hidden = !msg;
    els.ventMsg.classList.toggle('is-ok', !!ok);
  }

  function submitVent() {
    if (ventBusy) return;
    var text = els.ventText.value.trim();
    if (!text) {
      showVentMsg('先写点什么再投递吧');
      els.ventText.focus();
      return;
    }
    if (feed.ready !== true) {
      showVentMsg(feed.message || '数据尚未就绪，请稍后重试');
      return;
    }
    var tag = els.ventTag.value;
    if (VENT_TAGS.indexOf(tag) < 0) tag = '日常';
    var nick = els.ventNick.value.trim().slice(0, NICK_MAX);
    ventBusy = true;
    els.ventSubmit.disabled = true;
    els.ventSubmit.textContent = '投递中…';
    showVentMsg('');
    apiFetch('/api/buddy/vents', {
      method: 'POST',
      body: { text: text, tag: tag, nick: nick }
    }).then(function (j) {
      var vent = normalizeVent(j.data || {});
      vents.unshift(vent);
      els.ventText.value = '';
      els.ventNick.value = '';
      updateVentCount();
      radioFilter = '全部';
      renderVents(vent.id);
      renderFeedBanners();
      showVentMsg('已投递到树洞', true);
    }).catch(function (err) {
      showVentMsg((err && err.message) || '投递失败，请稍后重试');
    }).then(function () {
      ventBusy = false;
      els.ventSubmit.disabled = false;
      els.ventSubmit.textContent = '投递到树洞';
    });
  }

  function deleteVent(ventId) {
    if (pendingDelete['v:' + ventId]) return;
    if (feed.ready !== true) {
      showVentMsg(feed.message || '数据尚未就绪，请稍后重试');
      return;
    }
    var ok = true;
    try { ok = window.confirm('确定删除这条树洞内容吗？'); } catch (_) { ok = true; }
    if (!ok) return;
    pendingDelete['v:' + ventId] = true;
    apiFetch('/api/buddy/vents/' + encodeURIComponent(ventId), { method: 'DELETE' })
      .then(function () {
        vents = vents.filter(function (v) { return v.id !== ventId; });
        renderVents(null);
        renderFeedBanners();
        showVentMsg('已删除', true);
      })
      .catch(function (err) {
        showVentMsg((err && err.message) || '删除失败，请稍后重试');
      })
      .then(function () { pendingDelete['v:' + ventId] = false; });
  }

  /* ================= Tab 与计数 ================= */
  function switchTab(key) {
    var ok = TABS.some(function (t) { return t.key === key; });
    if (!ok) return;
    activeTab = key;
    host.querySelectorAll('[data-bs-tab]').forEach(function (btn) {
      var on = btn.dataset.bsTab === key;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    host.querySelectorAll('[data-bs-panel]').forEach(function (panel) {
      panel.hidden = panel.dataset.bsPanel !== key;
    });
    if (active && (key === 'gallery' || key === 'radio')) maybeRefreshFeed();
  }

  function updateTabCounts() {
    host.querySelectorAll('[data-bs-count]').forEach(function (el) {
      var k = el.dataset.bsCount;
      var n = k === 'room' ? rooms.length : (k === 'gallery' ? posts.length : vents.length);
      el.textContent = String(n);
    });
  }

  /* ================= 事件绑定（只在挂载时执行一次） ================= */
  function bindEvents() {
    host.querySelector('.bs-tabs').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-bs-tab]');
      if (btn) switchTab(btn.dataset.bsTab);
    });

    els.roomGrid.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-bs-act="enter"]');
      if (btn) enterRoom(btn.dataset.room);
    });

    els.roomBack.addEventListener('click', function () { exitRoom(); });
    els.roomExit.addEventListener('click', function () { exitRoom(); });
    els.rtRetry.addEventListener('click', function () { retryRealtime(); });
    els.taskSave.addEventListener('click', saveTask);
    els.taskInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); saveTask(); }
    });

    // 学习晒图：发布 / 选图 / 刷新
    els.postForm.addEventListener('submit', function (e) {
      e.preventDefault();
      submitPost();
    });
    els.postImage.addEventListener('change', onPostImageChange);
    els.postImageClear.addEventListener('click', function () {
      clearPostImage();
      setPostMsg('');
    });
    els.postTitle.addEventListener('input', function () {
      if (els.postMsg.textContent) setPostMsg('');
    });
    els.galleryRetry.addEventListener('click', function () { loadFeed(true); });

    // 学习晒图：点赞 / 删除 / 评论
    els.postGrid.addEventListener('click', function (e) {
      var del = e.target.closest('.bs-post-del');
      if (del) { deletePost(del.dataset.postDel); return; }
      var like = e.target.closest('.bs-like-btn');
      if (like) toggleLike(like.dataset.post);
    });
    els.postGrid.addEventListener('submit', function (e) {
      var form = e.target.closest('.bs-comment-form');
      if (!form) return;
      e.preventDefault();
      addComment(form.dataset.post);
    });

    // 树洞对讲机
    els.radioRetry.addEventListener('click', function () { loadFeed(true); });
    els.ventChips.addEventListener('click', function (e) {
      var chip = e.target.closest('.bs-chip');
      if (!chip) return;
      radioFilter = chip.dataset.tag || '全部';
      renderVents(null);
    });
    els.ventList.addEventListener('click', function (e) {
      var del = e.target.closest('.bs-vent-del');
      if (del) deleteVent(del.dataset.ventDel);
    });
    els.ventText.addEventListener('input', function () {
      updateVentCount();
      if (!els.ventMsg.hidden) showVentMsg('');
    });
    els.ventForm.addEventListener('submit', function (e) {
      e.preventDefault();
      submitVent();
    });
  }

  /* ================= 挂载与入口 ================= */
  function mount() {
    host = document.getElementById('viewBuddy');
    if (!host) {
      host = document.createElement('section');
      host.className = 'view';
      host.id = 'viewBuddy';
      host.hidden = true;
      document.body.appendChild(host);
    }
    rooms = ROOM_PRESET.map(function (r) {
      return {
        id: r.id, name: r.name, subject: r.subject, tone: r.tone,
        place: r.place, minutes: r.minutes, task: r.task
      };
    });
    posts = [];
    vents = [];
    feed = {
      loaded: false, loading: null, ready: null, code: '', message: '',
      errText: '', seq: 0, lastAt: 0
    };
    feedPoll = null;
    postImageData = null;
    pendingLike = {};
    pendingDelete = {};
    postBusy = false;
    ventBusy = false;
    radioFilter = '全部';
    focusId = null;
    memberRefs = {};
    postRefs = {};

    host.innerHTML = skeleton();
    els = {
      roomLobby: host.querySelector('#bsRoomLobby'),
      roomGrid: host.querySelector('#bsRoomGrid'),
      roomView: host.querySelector('#bsRoomView'),
      inroomOnline: host.querySelector('#bsInroomOnline'),
      inroomSubject: host.querySelector('#bsInroomSubject'),
      inroomName: host.querySelector('#bsInroomName'),
      inroomMeta: host.querySelector('#bsInroomMeta'),
      roomBack: host.querySelector('#bsRoomBack'),
      roomExit: host.querySelector('#bsRoomExit'),
      memberGrid: host.querySelector('#bsMemberGrid'),
      taskInput: host.querySelector('#bsRoomTaskInput'),
      taskSave: host.querySelector('#bsRoomTaskSave'),
      taskMsg: host.querySelector('#bsRoomTaskMsg'),
      rtBanner: host.querySelector('#bsRtBanner'),
      rtText: host.querySelector('#bsRtText'),
      rtRetry: host.querySelector('#bsRtRetry'),
      galleryBanner: host.querySelector('#bsGalleryBanner'),
      galleryBannerText: host.querySelector('#bsGalleryBannerText'),
      galleryRetry: host.querySelector('#bsGalleryRetry'),
      postForm: host.querySelector('#bsPostForm'),
      postTitle: host.querySelector('#bsPostTitle'),
      postTag: host.querySelector('#bsPostTag'),
      postImage: host.querySelector('#bsPostImage'),
      postImageName: host.querySelector('#bsPostImageName'),
      postImageClear: host.querySelector('#bsPostImageClear'),
      postPreview: host.querySelector('#bsPostPreview'),
      postPreviewImg: host.querySelector('#bsPostPreviewImg'),
      postMsg: host.querySelector('#bsPostMsg'),
      postSubmit: host.querySelector('#bsPostSubmit'),
      postGrid: host.querySelector('#bsPostGrid'),
      postEmpty: host.querySelector('#bsPostEmpty'),
      radioBanner: host.querySelector('#bsRadioBanner'),
      radioBannerText: host.querySelector('#bsRadioBannerText'),
      radioRetry: host.querySelector('#bsRadioRetry'),
      ventChips: host.querySelector('#bsVentChips'),
      ventList: host.querySelector('#bsVentList'),
      ventEmpty: host.querySelector('#bsVentEmpty'),
      ventForm: host.querySelector('#bsVentForm'),
      ventText: host.querySelector('#bsVentText'),
      ventTag: host.querySelector('#bsVentTag'),
      ventNick: host.querySelector('#bsVentNick'),
      ventCount: host.querySelector('#bsVentCount'),
      ventSubmit: host.querySelector('#bsVentSubmit'),
      ventMsg: host.querySelector('#bsVentMsg'),
      statOnline: host.querySelector('#bsStatOnline'),
      statFocus: host.querySelector('#bsStatFocus'),
      statDone: host.querySelector('#bsStatDone')
    };

    renderRooms();
    renderFeedBanners();
    renderPosts();
    renderVents(null);
    renderStats();
    renderRtBanner();
    updateVentCount();
    updateTabCounts();
    bindEvents();
    showLobbyView();
    switchTab(activeTab);
    mounted = true;
  }

  function open() {
    if (!mounted) mount();
    active = true;
    if (!focusId) {
      var saved = readFocus();
      if (saved) {
        enterRoom(saved.room, saved.joined_at);
      } else {
        showLobbyView();
      }
    }
    switchTab(activeTab);
    renderStats();
    renderRtBanner();
    loadConfig(false).then(function () { if (active) renderRtBanner(); });
    loadFeed(false);
    startFeedPoll();
  }

  // 离开伴学空间视图（组件卸载）：退出房间并清理频道、计时器与轮询
  function close() {
    active = false;
    stopFeedPoll();
    if (!mounted) return;
    if (focusId || rt.channel) exitRoom();
  }

  window.addEventListener('pagehide', function () {
    if (focusId || rt.channel) exitRoom(true);
  });

  window.BuddySpace = { open: open, close: close };
})();
