/* ============================================================
 * 首页横幅每日文案（问候称呼 / 副标题 / 右上金句）
 * ------------------------------------------------------------
 * 规则：按"一年中的第几天"取模。
 *   - 同一天内刷新页面文案不变（否则刷十次像随机数）
 *   - 跨天自动换一套，组合约两个月才重复
 *
 * 实现：不改 app.js，只在它写入 DOM 之后做二次改写。
 *   数字仍取自页面真实数据（今日待办 / 逾期），不会造假。
 * ============================================================ */
(function () {
  'use strict';

  var NAMES = ['梁小乐'];

  var SUBS = [
    '今天还有 %n 项待办，先啃最硬的那块。',
    '今天 %n 项待办在等你，挑一件开个头。',
    '还有 %n 项，做一件少一件。',
    '还有 %n 项待办，按优先级排一下就不慌了。',
    '今天 %n 项，别贪多，做完两件算赢。',
    '还剩 %n 项，先从 5 分钟能搞定的开始。',
    '今天 %n 项待办，做完就关机。',
    '还有 %n 项在排队，你在前面。',
    '今天有 %n 项，慢慢来，但别停。',
    '还有 %n 项待办，先做那个一直拖着的。',
    '今天 %n 项，做完一件给自己记一笔。',
    '任务 %n 项，别一次全看，看下一条就行。',
    '今天 %n 项待办，先动 25 分钟再说。',
    '还剩 %n 项，今天的重点只挑一个。',
    '还有 %n 项，做完这批就去吃饭。',
    '今天 %n 项，能做完就是超额。'
  ];

  var OVERDUE = [
    '，另有 %o 项逾期，先补一刀。',
    '，顺手把 %o 项逾期的清掉。',
    '，%o 项已过期，今天收个尾。',
    '，别忘了那 %o 项欠账。'
  ];

  var EMPTY = [
    '清单清空了，去楼下走两圈。',
    '今天的任务都完成了，享受这份轻松吧~',
    '全都做完了，剩下的时间归你。',
    '空清单，好状态，别浪费。',
    '今天收工得漂亮，明天继续。',
    '没有待办，那就提前把明天安排好。'
  ];

  var QUOTES = [
    '把今天过成想要的样子。',
    '慢一点没关系，别停就行。',
    '先做完一件，再谈其他。',
    '计划赶不上变化，那就改计划。',
    '你今天多做的这一件，明年会谢谢你。',
    '别用忙，掩盖没想清楚。',
    '完成比完美更接近结果。',
    '状态不好就少做点，但别断。',
    '你不是没时间，是没排序。',
    '把难的那件放在上午。',
    '记录比记住靠谱。',
    '一天赢一次，一年赢很多次。',
    '目标拆小，动作具体。',
    '焦虑的解药是下一步。',
    '少刷十分钟，多睡十分钟。',
    '该休息就休息，硬撑没有产出。',
    '你只需要比昨天好一点。',
    '今天的选择，是明天的底子。',
    '不着急，但要持续。',
    '先把水烧开，再想泡什么茶。',
    '做事的人不吵。',
    '别等状态，先动手。',
    '小步快跑，别原地分析。',
    '做得完的都是小事，做得久的才是本事。',
    '把注意力当成钱花。',
    '完成清单，比清空收藏夹重要。',
    '别把"以后"当垃圾桶。',
    '你现在做的事，就是你的水平。',
    '一天一个交付，比一周一堆想法强。',
    '收工也要收得漂亮。'
  ];

  function dayOfYear() {
    var d = new Date();
    var start = new Date(d.getFullYear(), 0, 1);
    var today = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    return Math.floor((today - start) / 86400000) + 1;
  }

  function pick(list, mul) {
    var i = (dayOfYear() * (mul || 1)) % list.length;
    return list[i];
  }

  var cache = { n: null, o: 0 };

  function setGreet() {
    var el = document.getElementById('welcomeGreet');
    if (!el) return;
    var txt = (el.textContent || '').trim();
    var m = txt.match(/^(夜深了|早上好|中午好|下午好|晚上好)/);
    if (!m) return;
    var next = m[1] + '，' + pick(NAMES) + '！';
    if (el.textContent !== next) el.textContent = next;
  }

  function setSub() {
    var el = document.getElementById('welcomeSub');
    if (!el) return;
    var txt = el.textContent || '';
    var mN = txt.match(/(\d+)\s*项待办/);
    var mO = txt.match(/(\d+)\s*项已逾期/);
    if (mN) cache.n = parseInt(mN[1], 10);
    if (mO) cache.o = parseInt(mO[1], 10);

    var next = '';
    if (cache.n > 0) {
      next = pick(SUBS).replace('%n', cache.n);
      if (cache.o > 0) next = next.replace(/。$/, '') + pick(OVERDUE, 3).replace('%o', cache.o);
    } else if (cache.n === 0 || /都完成了|加油哦|项待办/.test(txt)) {
      next = pick(EMPTY, 5);
    }
    if (next && el.textContent !== next) el.textContent = next;
  }

  function setQuote() {
    var el = document.querySelector('.hero-quote');
    if (!el) return;
    var next = '“ ' + pick(QUOTES, 7) + ' ”';
    if (el.textContent !== next) el.textContent = next;
  }

  function setAvatar() {
    var el = document.getElementById('userAvatar');
    if (!el) return;
    if (el.title !== '梁小乐') el.title = '梁小乐';
    if ((el.textContent || '').trim() !== '梁') el.textContent = '梁';
  }

  function applyAll() {
    setGreet();
    setSub();
    setQuote();
    setAvatar();
  }

  function start() {
    applyAll();
    var ids = ['welcomeGreet', 'welcomeSub'];
    for (var i = 0; i < ids.length; i++) {
      var el = document.getElementById(ids[i]);
      if (!el) continue;
      new MutationObserver(applyAll).observe(el, {
        childList: true,
        characterData: true,
        subtree: true
      });
    }
    var q = document.querySelector('.hero-quote');
    if (q) {
      new MutationObserver(applyAll).observe(q, {
        childList: true,
        characterData: true,
        subtree: true
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
