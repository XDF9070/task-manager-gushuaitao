/* ============================================================
   伴学空间（Demo）· 纯前端本地演示模块
   ------------------------------------------------------------
   · 单页三合一：云自习室 / 学习晒图 / 树洞对讲机（顶部小 Tab 切换）
   · 全部使用本地预设假数据，点赞、评论、吐槽、专注倒计时只存在内存里，
     刷新页面即恢复初始状态
   · 不读写 Supabase、不发起任何 fetch 请求，不改动任务 / 番茄钟 / 健身逻辑
   · 对外只暴露 window.BuddySpace.open()
   ============================================================ */
(function () {
  'use strict';

  var ICON_NS = 'http://www.w3.org/2000/svg';

  /* ================= 预设假数据 ================= */
  var ROOM_PRESET = [
    {
      id: 'math', name: '高数自习室', subject: '高等数学', tone: 'indigo',
      place: '图书馆 3F · 静音自习', online: 42, minutes: 25,
      task: '订正高数第三章错题'
    },
    {
      id: 'english', name: '四六级晨读室', subject: '大学英语', tone: 'blue',
      place: '线上 · 可开麦跟读', online: 28, minutes: 45,
      task: '背 50 个六级核心词'
    },
    {
      id: 'ds', name: '数据结构刷题室', subject: '数据结构', tone: 'teal',
      place: '自习室 A · 静音', online: 35, minutes: 50,
      task: '完成二叉树遍历 3 道题'
    },
    {
      id: 'python', name: 'Python 项目室', subject: 'Python 程序设计', tone: 'orange',
      place: '线上 · 静音讨论', online: 19, minutes: 30,
      task: '写课程设计开题提纲'
    }
  ];

  var POST_PRESET = [
    {
      id: 'p1', tone: 'math', tag: '高等数学', mark: '错题本 · Ch.3',
      title: '高数第三章错题本整理完毕，终于把级数捋顺了',
      author: '小林同学', time: '2 小时前', likes: 18, liked: false,
      comments: [
        { who: '阿泽', text: '字好工整，求分享错题模板！' },
        { who: '柚子', text: '级数那章我也刚啃完，共鸣了。' }
      ]
    },
    {
      id: 'p2', tone: 'desk', tag: '自习打卡', mark: '图书馆 · 4F',
      title: '图书馆四楼靠窗位，下午的光线太适合刷题了',
      author: '阿泽', time: '5 小时前', likes: 12, liked: false,
      comments: [
        { who: '可可', text: '这个位置我也常去，插座很多。' }
      ]
    },
    {
      id: 'p3', tone: 'english', tag: '四六级', mark: 'Word List 12',
      title: '六级 List 12 默写全对，奖励自己一杯热美式',
      author: '柚子', time: '昨天 21:10', likes: 26, liked: false,
      comments: [
        { who: '小林同学', text: '太强了，我还在 List 8 挣扎。' }
      ]
    },
    {
      id: 'p4', tone: 'code', tag: '数据结构', mark: 'RB-Tree 旋转笔记',
      title: '手绘红黑树旋转过程，图一遍就记住了',
      author: '代码苦手', time: '昨天 19:40', likes: 9, liked: false,
      comments: []
    }
  ];

  var VENT_PRESET = [
    { id: 'v1', name: '匿名 · 夜猫子', tag: '焦虑', time: '8 分钟前', text: '明天要交课程设计开题，脑子里还是一团浆糊，有人一起熬夜吗？' },
    { id: 'v2', name: '小柚', tag: '打气', time: '21 分钟前', text: '连续 7 天早起背单词成功！原来坚持真的会有感觉，大家加油。' },
    { id: 'v3', name: '匿名 · 小海豹', tag: '求助', time: '36 分钟前', text: '高数级数那一章怎么都听不懂，求推荐网课或者好用的笔记。' },
    { id: 'v4', name: '阿泽', tag: '日常', time: '1 小时前', text: '图书馆四楼靠窗的位置下午三点阳光刚刚好，适合写作业。' },
    { id: 'v5', name: '匿名 · 一只鱼', tag: '焦虑', time: '2 小时前', text: '看到室友进度比我快好多，有点慌，怎么调整心态啊……' },
    { id: 'v6', name: '可可', tag: '打气', time: '3 小时前', text: '体测 800 米终于及格了，奖励自己一杯奶茶。' }
  ];

  var VENT_TAGS = ['焦虑', '求助', '打气', '日常'];
  var VENT_TAG_CLASS = { '焦虑': 'anxious', '求助': 'help', '打气': 'cheer', '日常': 'daily' };
  var VENT_MAX = 140;

  var TABS = [
    { key: 'room', label: '云自习室' },
    { key: 'gallery', label: '学习晒图' },
    { key: 'radio', label: '树洞对讲机' }
  ];

  /* ================= 模块状态（仅内存） ================= */
  var mounted = false;
  var host = null;
  var els = {};
  var activeTab = 'room';
  var rooms = [];
  var posts = [];
  var vents = [];
  var radioFilter = '全部';
  var focusId = null;
  var ticker = null;
  var focusStats = { sessions: 0, minutes: 0 };
  var roomRefs = {};
  var postRefs = {};
  var seq = 0;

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

  function fmtClock(sec) {
    var s = Math.max(0, sec);
    var m = Math.floor(s / 60);
    var r = s % 60;
    return (m < 10 ? '0' : '') + m + ':' + (r < 10 ? '0' : '') + r;
  }

  function findRoom(id) {
    for (var i = 0; i < rooms.length; i++) if (rooms[i].id === id) return rooms[i];
    return null;
  }

  function findPost(id) {
    for (var i = 0; i < posts.length; i++) if (posts[i].id === id) return posts[i];
    return null;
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

    return '' +
      '<div class="bs-page">' +
        '<header class="bs-head">' +
          '<div class="bs-head-main">' +
            '<h2 class="bs-title">伴学空间<span class="bs-demo-tag">Demo</span></h2>' +
            '<p class="bs-sub">云自习室、学习晒图与树洞对讲机三合一演示：全部为本地预设假数据，点赞、评论、吐槽只保存在当前页面内存，刷新即恢复。</p>' +
          '</div>' +
          '<span class="bs-data-badge"><i></i>演示数据 / V4 规划接入 Storage 与 RLS</span>' +
        '</header>' +

        '<div class="bs-tabs" role="tablist" aria-label="伴学空间演示切换">' + tabBtns + '</div>' +

        /* ---------- 云自习室 ---------- */
        '<section class="bs-panel" data-bs-panel="room" role="tabpanel">' +
          '<div class="bs-stats">' +
            '<div class="bs-stat"><span class="bs-stat-label">在线总人数</span><b class="bs-stat-value" id="bsStatOnline">0</b></div>' +
            '<div class="bs-stat"><span class="bs-stat-label">当前专注房间</span><b class="bs-stat-value" id="bsStatFocus">未开始</b></div>' +
            '<div class="bs-stat"><span class="bs-stat-label">今日专注（演示）</span><b class="bs-stat-value" id="bsStatDone">0 次 · 0 分钟</b></div>' +
          '</div>' +
          '<div class="bs-room-grid" id="bsRoomGrid"></div>' +
          '<p class="bs-footnote">演示说明：房间人数、倒计时与绑定任务均为预设假数据；同时只专注一个房间，切换会自动退出当前房间，倒计时结束计入上方演示统计。</p>' +
        '</section>' +

        /* ---------- 学习晒图 ---------- */
        '<section class="bs-panel" data-bs-panel="gallery" role="tabpanel" hidden>' +
          '<div class="bs-post-grid" id="bsPostGrid"></div>' +
          '<p class="bs-footnote">演示说明：封面为纯 CSS 占位图，点赞（本地 +1）与评论只保存在当前页面内存，不会写入 Supabase。</p>' +
        '</section>' +

        /* ---------- 树洞对讲机 ---------- */
        '<section class="bs-panel" data-bs-panel="radio" role="tabpanel" hidden>' +
          '<div class="bs-radio">' +
            '<div class="bs-radio-feed">' +
              '<div class="bs-chips" id="bsVentChips" role="group" aria-label="按标签筛选树洞"></div>' +
              '<div class="bs-vents" id="bsVentList"></div>' +
              '<div class="bs-empty" id="bsVentEmpty" hidden>这个标签下还没有人说话，来投递第一条吧。</div>' +
            '</div>' +
            '<form class="bs-composer" id="bsVentForm" autocomplete="off">' +
              '<h3>也来吐槽一句</h3>' +
              '<p class="bs-composer-sub">匿名或留个昵称，内容只保存在本页内存，不会发到任何服务器。</p>' +
              '<textarea class="bs-textarea" id="bsVentText" rows="4" maxlength="' + VENT_MAX + '" placeholder="今天有什么想说的……（最多 ' + VENT_MAX + ' 字）" aria-label="吐槽内容"></textarea>' +
              '<div class="bs-composer-row">' +
                '<label class="bs-field"><span>标签</span><select class="bs-select" id="bsVentTag">' + tagOptions + '</select></label>' +
                '<label class="bs-field"><span>昵称（可不填）</span><input class="bs-input" id="bsVentNick" type="text" maxlength="12" placeholder="匿名同学"></label>' +
              '</div>' +
              '<div class="bs-composer-foot">' +
                '<span class="bs-count bs-num" id="bsVentCount">0 / ' + VENT_MAX + '</span>' +
                '<button type="submit" class="bs-btn bs-btn-primary">投递到树洞</button>' +
              '</div>' +
              '<p class="bs-form-msg" id="bsVentMsg" hidden></p>' +
            '</form>' +
          '</div>' +
          '<p class="bs-footnote">演示说明：树洞内容均为预设示例，新吐槽只保存在本地内存；请勿在演示中输入真实隐私信息。</p>' +
        '</section>' +
      '</div>';
  }

  /* ================= 云自习室 ================= */
  function renderRooms() {
    els.roomGrid.textContent = '';
    rooms.forEach(function (room) {
      var card = h('article', 'bs-room');
      card.dataset.room = room.id;
      card.dataset.tone = room.tone;

      var top = h('div', 'bs-room-top');
      top.appendChild(h('span', 'bs-subject', room.subject));
      var onlineWrap = h('span', 'bs-online');
      onlineWrap.appendChild(h('i', 'bs-online-dot'));
      var onlineNum = h('b', 'bs-num', String(room.online));
      onlineWrap.appendChild(onlineNum);
      onlineWrap.appendChild(document.createTextNode(' 人在线'));
      top.appendChild(onlineWrap);
      card.appendChild(top);

      card.appendChild(h('h3', 'bs-room-name', room.name));
      card.appendChild(h('p', 'bs-room-place', room.place));

      var timerRow = h('div', 'bs-room-timer-row');
      var timer = h('span', 'bs-timer bs-num', fmtClock(room.remaining));
      var state = h('span', 'bs-room-state', '未进入专注');
      timerRow.appendChild(timer);
      timerRow.appendChild(state);
      card.appendChild(timerRow);

      var hint = h('div', 'bs-task-hint');
      var hintLabel = h('span', 'bs-task-label', '当前绑定任务');
      var hintTask = h('b', 'bs-task-name', room.task);
      hint.appendChild(hintLabel);
      hint.appendChild(hintTask);
      card.appendChild(hint);

      var btn = h('button', 'bs-btn bs-btn-primary bs-btn-block', '进入专注');
      btn.type = 'button';
      btn.dataset.bsAct = 'toggle';
      btn.dataset.room = room.id;
      btn.setAttribute('aria-pressed', 'false');
      card.appendChild(btn);

      els.roomGrid.appendChild(card);
      roomRefs[room.id] = { card: card, onlineNum: onlineNum, timer: timer, state: state, hintLabel: hintLabel, btn: btn };
      syncRoom(room);
    });
  }

  function syncRoom(room, stateText) {
    var ref = roomRefs[room.id];
    if (!ref) return;
    var on = focusId === room.id;
    ref.card.classList.toggle('is-focus', on);
    ref.onlineNum.textContent = String(room.online + (on ? 1 : 0));
    ref.timer.textContent = fmtClock(room.remaining);
    ref.timer.classList.toggle('is-running', on);
    ref.btn.textContent = on ? '退出专注' : '进入专注';
    ref.btn.classList.toggle('is-exit', on);
    ref.btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    ref.hintLabel.textContent = on ? '正在专注' : '当前绑定任务';
    ref.state.textContent = stateText || (on ? '专注中 · 计时进行中' : '未进入专注');
    ref.state.classList.toggle('is-live', on);
  }

  function renderRoomSummary() {
    if (!els.statOnline) return;
    var online = 0;
    rooms.forEach(function (r) { online += r.online + (focusId === r.id ? 1 : 0); });
    var room = focusId ? findRoom(focusId) : null;
    els.statOnline.textContent = String(online);
    els.statFocus.textContent = room ? room.name : '未开始';
    els.statDone.textContent = focusStats.sessions + ' 次 · ' + focusStats.minutes + ' 分钟';
  }

  function startTicker() {
    if (ticker) return;
    ticker = setInterval(tick, 1000);
  }

  function stopTicker() {
    if (ticker) { clearInterval(ticker); ticker = null; }
  }

  function tick() {
    if (!focusId) { stopTicker(); return; }
    var room = findRoom(focusId);
    if (!room) { stopTicker(); return; }
    room.remaining -= 1;
    if (room.remaining <= 0) {
      // 倒计时结束：记入演示统计并回到空闲态
      focusStats.sessions += 1;
      focusStats.minutes += room.minutes;
      focusId = null;
      stopTicker();
      room.remaining = room.fullSeconds;
      syncRoom(room, '专注完成 +' + room.minutes + ' 分钟（演示）');
      var ref = roomRefs[room.id];
      if (ref) {
        ref.card.classList.add('is-done');
        setTimeout(function () { ref.card.classList.remove('is-done'); }, 2600);
      }
      renderRoomSummary();
      return;
    }
    var r = roomRefs[room.id];
    if (r) r.timer.textContent = fmtClock(room.remaining);
  }

  function toggleRoom(id) {
    var room = findRoom(id);
    if (!room) return;
    if (focusId === id) {
      room.remaining = room.fullSeconds;
      focusId = null;
      stopTicker();
      syncRoom(room);
      renderRoomSummary();
      return;
    }
    if (focusId) {
      var prev = findRoom(focusId);
      focusId = null; // 先置空，syncRoom 才会把上一个房间按“已退出”重绘
      if (prev) {
        prev.remaining = prev.fullSeconds;
        syncRoom(prev);
      }
    }
    room.remaining = room.fullSeconds;
    focusId = id;
    syncRoom(room);
    startTicker();
    renderRoomSummary();
  }

  /* ================= 学习晒图 ================= */
  function buildComment(c) {
    var li = h('li', 'bs-comment');
    li.appendChild(h('b', null, c.who));
    li.appendChild(document.createTextNode(c.text));
    return li;
  }

  function renderPosts() {
    els.postGrid.textContent = '';
    posts.forEach(function (post) {
      var card = h('article', 'bs-post');
      card.dataset.post = post.id;

      var cover = h('div', 'bs-cover bs-cover--' + post.tone);
      cover.appendChild(h('span', 'bs-cover-tag', '#' + post.tag));
      cover.appendChild(h('span', 'bs-cover-mark', post.mark));
      card.appendChild(cover);

      var body = h('div', 'bs-post-body');
      body.appendChild(h('h3', 'bs-post-title', post.title));

      var meta = h('div', 'bs-post-meta');
      var author = h('span', 'bs-post-author');
      author.appendChild(h('span', 'bs-avatar', post.author.slice(0, 1)));
      author.appendChild(h('span', 'bs-author-name', post.author));
      author.appendChild(h('span', 'bs-dot-sep', '·'));
      author.appendChild(h('span', 'bs-post-time', post.time));
      meta.appendChild(author);

      var likeBtn = h('button', 'bs-like-btn');
      likeBtn.type = 'button';
      likeBtn.dataset.post = post.id;
      likeBtn.setAttribute('aria-pressed', 'false');
      likeBtn.setAttribute('aria-label', '点赞');
      likeBtn.appendChild(icon('i-heart'));
      var likeText = h('span', 'bs-num', String(post.likes));
      likeBtn.appendChild(likeText);
      meta.appendChild(likeBtn);
      body.appendChild(meta);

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
      input.maxLength = 60;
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
        likeBtn: likeBtn, likeText: likeText,
        commentsEl: commentsEl, commentCount: commentCount, input: input
      };
    });
  }

  function toggleLike(postId) {
    var post = findPost(postId);
    var ref = postRefs[postId];
    if (!post || !ref) return;
    post.liked = !post.liked;
    post.likes += post.liked ? 1 : -1;
    ref.likeBtn.classList.toggle('is-liked', post.liked);
    ref.likeBtn.setAttribute('aria-pressed', post.liked ? 'true' : 'false');
    ref.likeBtn.setAttribute('aria-label', post.liked ? '取消点赞' : '点赞');
    ref.likeText.textContent = String(post.likes);
  }

  function addComment(postId) {
    var post = findPost(postId);
    var ref = postRefs[postId];
    if (!post || !ref) return;
    var text = ref.input.value.trim();
    if (!text) { ref.input.focus(); return; }
    var c = { who: '我', text: text };
    post.comments.push(c);
    var li = buildComment(c);
    li.classList.add('is-new');
    ref.commentsEl.appendChild(li);
    ref.commentCount.textContent = '评论 ' + post.comments.length;
    ref.input.value = '';
    ref.input.focus();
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
    head.appendChild(h('span', 'bs-vent-time bs-num', v.time));
    item.appendChild(head);
    item.appendChild(h('p', 'bs-vent-text', v.text));
    return item;
  }

  function renderVents(newId) {
    els.ventList.textContent = '';
    renderChips();
    var shown = radioFilter === '全部'
      ? vents
      : vents.filter(function (v) { return v.tag === radioFilter; });
    shown.forEach(function (v) {
      els.ventList.appendChild(buildVent(v, v.id === newId));
    });
    els.ventEmpty.hidden = shown.length > 0;
    updateTabCounts();
  }

  function updateVentCount() {
    var len = els.ventText.value.length;
    els.ventCount.textContent = len + ' / ' + VENT_MAX;
    els.ventCount.classList.toggle('is-near', len >= VENT_MAX - 20);
  }

  function showVentMsg(msg) {
    els.ventMsg.textContent = msg;
    els.ventMsg.hidden = !msg;
  }

  function submitVent() {
    var text = els.ventText.value.trim();
    if (!text) {
      showVentMsg('先写点什么再投递吧');
      els.ventText.focus();
      return;
    }
    var tag = els.ventTag.value;
    if (VENT_TAGS.indexOf(tag) < 0) tag = '日常';
    var nick = els.ventNick.value.trim().slice(0, 12) || '匿名同学';
    seq += 1;
    var vent = { id: 'v-new-' + seq, name: nick, tag: tag, time: '刚刚', text: text };
    vents.unshift(vent);
    els.ventText.value = '';
    els.ventNick.value = '';
    showVentMsg('');
    updateVentCount();
    radioFilter = '全部';
    renderVents(vent.id);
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
      var btn = e.target.closest('[data-bs-act="toggle"]');
      if (btn) toggleRoom(btn.dataset.room);
    });

    els.postGrid.addEventListener('click', function (e) {
      var btn = e.target.closest('.bs-like-btn');
      if (btn) toggleLike(btn.dataset.post);
    });

    els.postGrid.addEventListener('submit', function (e) {
      var form = e.target.closest('.bs-comment-form');
      if (!form) return;
      e.preventDefault();
      addComment(form.dataset.post);
    });

    els.ventChips.addEventListener('click', function (e) {
      var chip = e.target.closest('.bs-chip');
      if (!chip) return;
      radioFilter = chip.dataset.tag || '全部';
      renderVents(null);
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
        place: r.place, online: r.online, minutes: r.minutes, task: r.task,
        fullSeconds: r.minutes * 60, remaining: r.minutes * 60
      };
    });
    posts = POST_PRESET.map(function (p) {
      return {
        id: p.id, tone: p.tone, tag: p.tag, mark: p.mark, title: p.title,
        author: p.author, time: p.time, likes: p.likes, liked: false,
        comments: p.comments.map(function (c) { return { who: c.who, text: c.text }; })
      };
    });
    vents = VENT_PRESET.map(function (v) { return { id: v.id, name: v.name, tag: v.tag, time: v.time, text: v.text }; });
    radioFilter = '全部';
    focusId = null;
    focusStats = { sessions: 0, minutes: 0 };
    roomRefs = {};
    postRefs = {};

    host.innerHTML = skeleton();
    els = {
      roomGrid: host.querySelector('#bsRoomGrid'),
      postGrid: host.querySelector('#bsPostGrid'),
      ventChips: host.querySelector('#bsVentChips'),
      ventList: host.querySelector('#bsVentList'),
      ventEmpty: host.querySelector('#bsVentEmpty'),
      ventForm: host.querySelector('#bsVentForm'),
      ventText: host.querySelector('#bsVentText'),
      ventTag: host.querySelector('#bsVentTag'),
      ventNick: host.querySelector('#bsVentNick'),
      ventCount: host.querySelector('#bsVentCount'),
      ventMsg: host.querySelector('#bsVentMsg'),
      statOnline: host.querySelector('#bsStatOnline'),
      statFocus: host.querySelector('#bsStatFocus'),
      statDone: host.querySelector('#bsStatDone')
    };

    renderRooms();
    renderPosts();
    renderVents(null);
    renderRoomSummary();
    updateVentCount();
    updateTabCounts();
    bindEvents();
    switchTab(activeTab);
    mounted = true;
  }

  function open() {
    if (!mounted) mount();
    switchTab(activeTab);
    renderRoomSummary();
  }

  window.BuddySpace = { open: open };
})();
