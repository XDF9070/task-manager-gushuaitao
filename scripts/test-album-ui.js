/* ============================================================
   我的相册 v2 · 浏览器端到端测试（真实 main.js 链路 + 内存替身）
   ------------------------------------------------------------
   用法：node scripts/test-album-ui.js <url> <cookie> [--width=390]
   覆盖：相册卡片列表 / 进入详情 / 独立封面 / 独立背景 / 改名 /
         上传 / 刷新持久化 / 两册照片隔离 / 删除 / 移动端溢出 / 控制台错误
   说明：不连生产库、不写生产 Storage；断言基于真实 DOM 与真实 HTTP 结果。
   ============================================================ */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const args = process.argv.slice(2);
const BASE = args[0];
const COOKIE = args[1];
const WIDTH = Number((args.find((a) => a.startsWith('--width=')) || '--width=1366').split('=')[1]);
const HEIGHT = WIDTH < 500 ? 844 : 900;
const PORT = 9700 + Math.floor(Math.random() * 90);
const SHOTS = 'D:/APP/SmartTask-V3/screenshots/album-v2';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-album2-'));
fs.mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const tmpFiles = [];
function makePng(name) {
  const p = path.join(os.tmpdir(), name);
  fs.writeFileSync(p, PNG);
  tmpFiles.push(p);
  return p;
}

const getJSON = (p) => new Promise((res, rej) => {
  http.get({ host: '127.0.0.1', port: PORT, path: p }, (r) => {
    let d = ''; r.on('data', (c) => (d += c));
    r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } });
  }).on('error', rej);
});
const putJSON = (p) => new Promise((res, rej) => {
  const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method: 'PUT' }, (r) => {
    let d = ''; r.on('data', (c) => (d += c));
    r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } });
  });
  req.on('error', rej); req.end();
});

const A1 = 'UI相册甲';
const A2 = 'UI相册乙';

(async () => {
  const child = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--hide-scrollbars', '--mute-audio', `--window-size=${WIDTH},${HEIGHT}`,
    `--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`, 'about:blank'], { stdio: 'ignore' });

  let ready = false;
  for (let i = 0; i < 80; i++) { try { await getJSON('/json/version'); ready = true; break; } catch (_) { await sleep(250); } }
  if (!ready) { console.log('FATAL Chrome 启动失败'); child.kill(); process.exit(2); }

  const target = await putJSON('/json/new?about:blank');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let id = 0; const pending = new Map(); const errs = [];
  const send = (m, p = {}) => new Promise((res, rej) => {
    const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method: m, params: p }));
    setTimeout(() => { if (pending.has(i)) { pending.delete(i); rej(new Error('timeout ' + m)); } }, 30000);
  });
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const { res, rej } = pending.get(m.id); pending.delete(m.id);
      m.error ? rej(new Error(m.error.message)) : res(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') {
      const t = m.params.exceptionDetails;
      errs.push(((t.exception && t.exception.description) || t.text).slice(0, 200));
    }
  });
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  await send('Runtime.enable'); await send('Page.enable'); await send('DOM.enable'); await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: WIDTH < 500 });
  await send('Network.setCookie', { name: 'tm_session', value: COOKIE, domain: '127.0.0.1', path: '/' }).catch(() => {});

  const ev = async (x) => {
    const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(String((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text));
    return r.result.value;
  };
  const shot = async (n) => { const r = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(SHOTS, n), Buffer.from(r.data, 'base64')); };

  /* 重新取一次文档，避免节点失效 */
  const setFiles = async (selector, files) => {
    const doc = await send('DOM.getDocument', { depth: -1 });
    const q = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector });
    if (!q || !q.nodeId) throw new Error('找不到文件输入框 ' + selector);
    await send('DOM.setFileInputFiles', { nodeId: q.nodeId, files });
  };

  const res = []; const push = (n, p, d) => { res.push({ n, p, d }); console.log(`${p ? 'PASS' : 'FAIL'}  ${n}${d ? '  ' + d : ''}`); };

  const waitBoot = async (viewId) => {
    for (let i = 0; i < 50; i++) {
      const s = await ev(`({ shown: Array.from(document.querySelectorAll('[id^="view"]')).filter(e=>!e.hidden).map(e=>e.id).join(','), t: document.title })`);
      if (/\s·\s/.test(s.t) && (!viewId || s.shown === viewId)) return s;
      await sleep(300);
    }
    return null;
  };

  const panelNow = () => ev(`(() => {
    const l = document.querySelector('#albumListView'), d = document.querySelector('#albumDetailView');
    return { list: !!(l && !l.hidden), detail: !!(d && !d.hidden),
      name: ((document.querySelector('#albumDetailName')||{}).textContent||'').trim(),
      tiles: document.querySelectorAll('#albumGrid .album-tile').length,
      cards: document.querySelectorAll('#albumCards .album-tile-card').length };
  })()`);

  const gotoAlbum = async () => {
    await ev(`document.querySelector('.nav-item[data-nav="album"]').click()`);
    await sleep(1200);
  };

  const openCard = async (name) => {
    await ev(`(() => { const c = document.querySelector('[data-album-open="${name}"]'); if (c) c.click(); })()`);
    await sleep(1600);
  };

  const backToList = async () => {
    await ev(`(() => { const b = document.querySelector('#albumBackBtn'); if (b) b.click(); })()`);
    await sleep(1500);
  };

  // ---------- 1. 打开相册（列表面板） ----------
  await send('Page.navigate', { url: BASE + '/' });
  await sleep(1500);
  await waitBoot('viewDashboard');
  await gotoAlbum();
  const boot = await waitBoot('viewAlbum');
  push('侧边栏进入「我的相册」', !!boot, JSON.stringify(boot));
  await sleep(800);

  const s1 = await ev(`(() => {
    const txt = (s) => ((document.querySelector(s) || {}).textContent || '').trim();
    return { title: txt('#pageTitle'), list: !!document.querySelector('#albumListView'),
      listVisible: !document.querySelector('#albumListView').hidden,
      detailHidden: document.querySelector('#albumDetailView').hidden,
      allCard: !!document.querySelector('[data-album-open="全部"]'),
      cardsBox: !!document.querySelector('#albumCards'),
      photoCount: txt('#albumPhotoCount'), albumCount: txt('#albumCount'),
      hasSort: !!document.querySelector('#albumSort'),
      hasNew: !!document.querySelector('#albumNewBtn'), hasUp: !!document.querySelector('#albumUploadBtn') };
  })()`);
  push('页面标题为「我的相册」', s1.title === '我的相册', `title=${s1.title}`);
  push('默认显示相册列表面板（详情隐藏）', s1.listVisible === true && s1.detailHidden === true, `list=${s1.listVisible} detailHidden=${s1.detailHidden}`);
  push('「全部照片」入口卡存在', s1.allCard === true, `all=${s1.allCard}`);
  push('相册卡片容器存在', s1.cardsBox === true, `cards=${s1.cardsBox}`);
  push('统计卡与排序控件存在', !!(s1.photoCount !== '' && s1.albumCount !== '' && s1.hasSort), `photos=${s1.photoCount} albums=${s1.albumCount} sort=${s1.hasSort}`);
  push('新建相册 / 上传照片 按钮存在', s1.hasNew && s1.hasUp, `new=${s1.hasNew} up=${s1.hasUp}`);
  await shot(`v2-${WIDTH}-01-列表空态.png`);

  // ---------- 2. 新建相册（含封面） ----------
  await ev(`document.querySelector('#albumNewBtn').click()`);
  await sleep(600);
  const newModal = await ev(`(() => ({
    open: !document.querySelector('#albumNewModal').hidden,
    hasName: !!document.querySelector('#albumNewName'),
    hasCoverPick: !!document.querySelector('#albumNewCoverPick')
  }))()`);
  push('新建相册弹窗打开', newModal.open === true, `open=${newModal.open}`);
  push('新建弹窗含「封面（可选）」入口', newModal.hasCoverPick === true, `coverPick=${newModal.hasCoverPick}`);

  // 点一次封面按钮（设置上传目标），再直接投喂文件：验证创建时封面预览
  await ev(`document.querySelector('#albumNewCoverPick').click()`);
  await sleep(300);
  const fCover = makePng('ui-cover.png');
  await setFiles('#albumCoverInput', [fCover]);
  await sleep(700);
  const preview = await ev(`!!document.querySelector('#albumNewCoverPreview img')`);
  push('新建时选择封面出现预览', preview === true, `preview=${preview}`);

  await ev(`(() => {
    const i = document.querySelector('#albumNewName');
    i.value = ${JSON.stringify(A1)};
    i.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#albumNewOk').click();
  })()`);
  await sleep(3500);
  const afterCreate = await panelNow();
  push('创建后自动进入该相册详情', afterCreate.detail === true && afterCreate.name === A1, JSON.stringify(afterCreate));
  const coverInDetail = await ev(`(() => { const el = document.querySelector('#albumDetailCover img'); return el ? (el.getAttribute('src')||'').slice(0,120) : ''; })()`);
  push('创建时上传的封面已绑定到相册', /object\/sign\//.test(coverInDetail), `src=${coverInDetail}`);
  await shot(`v2-${WIDTH}-02-详情-新册.png`);

  // ---------- 3. 详情空态 ----------
  const emptyState = await ev(`(() => ({
    empty: !document.querySelector('#albumEmpty').hidden,
    tiles: document.querySelectorAll('#albumGrid .album-tile').length,
    back: !!document.querySelector('#albumBackBtn'),
    manage: !document.querySelector('#albumManageBtn').hidden
  }))()`);
  push('新相册详情为空态', emptyState.empty === true && emptyState.tiles === 0, `empty=${emptyState.empty} tiles=${emptyState.tiles}`);
  push('详情页有「返回相册」与「相册设置」', emptyState.back === true && emptyState.manage === true, `back=${emptyState.back} manage=${emptyState.manage}`);

  // ---------- 4. 详情内上传 2 张 ----------
  const f1 = makePng('v2-a1.png');
  const f2 = makePng('v2-a2.png');
  await setFiles('#albumFileInput', [f1, f2]);
  await sleep(4500);
  const up1 = await ev(`(() => ({
    tiles: document.querySelectorAll('#albumGrid .album-tile').length,
    imgs: Array.from(document.querySelectorAll('#albumGrid img')).filter(i=>i.getAttribute('src')).length
  }))()`);
  push('详情内上传 2 张照片成功', up1.tiles === 2, `tiles=${up1.tiles}`);
  push('照片使用 signed URL 可加载', up1.imgs === 2, `imgs=${up1.imgs}`);

  // ---------- 4b. 缩略图 / 信息条位置 / 骨架屏 ----------
  const thumbState = await ev(`(async () => {
    const tiles = Array.from(document.querySelectorAll('#albumGrid .album-tile'));
    const img = tiles[0] && tiles[0].querySelector('img');
    const src = img ? img.getAttribute('src') : '';
    let r = null;
    if (src) {
      const resp = await fetch(src, { credentials: 'same-origin' });
      r = { status: resp.status, type: (resp.headers.get('content-type') || ''), len: Number(resp.headers.get('content-length') || 0), thumb: resp.headers.get('x-thumb') };
    }
    const ir = img ? img.getBoundingClientRect() : null;
    const mr = tiles[0] ? tiles[0].querySelector('.album-tile-meta').getBoundingClientRect() : null;
    return {
      src, resp: r,
      allThumb: tiles.every(t => { const i = t.querySelector('img'); return i && /^\\/api\\/photos\\/[^/]+\\/thumb$/.test(i.getAttribute('src') || ''); }),
      loaded: tiles.filter(t => t.classList.contains('is-loaded')).length,
      metaBelow: !!(ir && mr && mr.top >= ir.bottom - 1),
      metaHasName: !!((tiles[0] || {}).querySelector && tiles[0].querySelector('.album-tile-meta b')),
      titleOk: tiles[0] ? !!tiles[0].getAttribute('title') : false
    };
  })()`);
  push('网格图片走缩略图接口', thumbState.allThumb === true, thumbState.src.slice(0, 60));
  push('缩略图返回 200 且为 webp', !!thumbState.resp && thumbState.resp.status === 200 && /image\/webp/.test(thumbState.resp.type),
    JSON.stringify(thumbState.resp));
  push('缩略图体积远小于原图（< 60KB）', !!thumbState.resp && thumbState.resp.len > 0 && thumbState.resp.len < 61440,
    `len=${thumbState.resp && thumbState.resp.len}`);
  push('图片加载完成后撤掉骨架屏', thumbState.loaded === 2, `is-loaded=${thumbState.loaded}`);
  push('信息条在图片下方，不再压住画面', thumbState.metaBelow === true, `metaBelow=${thumbState.metaBelow}`);
  push('文件名不再作为浮层标题（改到 title 属性）', thumbState.metaHasName === false && thumbState.titleOk === true,
    `metaHasName=${thumbState.metaHasName} title=${thumbState.titleOk}`);
  await shot(`v2-${WIDTH}-03-详情-有照片.png`);

  // ---------- 5. 刷新后回到列表（视图持久化不乱跳） ----------
  await send('Page.reload', {});
  await sleep(2000);
  await waitBoot('viewAlbum');
  await sleep(1500);
  const afterReload = await panelNow();
  push('刷新后仍停在相册页且回到列表', afterReload.list === true && afterReload.detail === false, JSON.stringify(afterReload));
  const cardAfterReload = await ev(`(() => { const c = document.querySelector('[data-album-open="${A1}"]'); return c ? (c.textContent||'').replace(/\\s+/g,' ').trim() : ''; })()`);
  push('刷新后相册卡片仍在且带张数', /2 张/.test(cardAfterReload), `card=${cardAfterReload}`);
  push('列表卡片显示封面图', await ev(`!!document.querySelector('[data-album-open="${A1}"] .album-tile-cover img')`), 'ok');

  // ---------- 6. 再进详情，照片仍在 ----------
  await openCard(A1);
  const reEnter = await panelNow();
  push('再次进入详情照片仍在（2 张）', reEnter.detail === true && reEnter.tiles === 2, JSON.stringify(reEnter));

  // ---------- 7. 放大预览 ----------
  await ev(`document.querySelector('#albumGrid .album-tile').click()`);
  await sleep(1000);
  const viewer = await ev(`(() => {
    const root = document.querySelector('#albumViewer');
    const img = document.querySelector('#albumViewerImg');
    return { open: !!root && !root.hidden, src: img ? (img.getAttribute('src')||'') : '' };
  })()`);
  push('点击照片可放大预览', viewer.open === true && viewer.src.length > 0, `open=${viewer.open}`);
  await shot(`v2-${WIDTH}-04-放大.png`);
  await ev(`(() => { const c = document.querySelector('#albumViewerClose'); if (c) c.click(); })()`);
  await sleep(500);

  // ---------- 8. 改名 / 备注 ----------
  await ev(`(() => { const b = document.querySelector('#albumGrid .album-tile [data-photo-act="edit"]'); if (b) b.click(); })()`);
  await sleep(700);
  const editOpen = await ev(`(() => { const m = document.querySelector('#albumEditModal'); return !!m && !m.hidden; })()`);
  if (editOpen) {
    await ev(`(() => {
      const n = document.querySelector('#albumEditName');
      const d = document.querySelector('#albumEditDesc');
      n.value = '重命名测试.png'; n.dispatchEvent(new Event('input', { bubbles: true }));
      if (d) { d.value = '这是一段备注'; d.dispatchEvent(new Event('input', { bubbles: true })); }
      document.querySelector('#albumEditSave').click();
    })()`);
    await sleep(1800);
    const names = await ev(`Array.from(document.querySelectorAll('#albumGrid .album-tile')).map(e=>e.getAttribute('title')||'').join('|')`);
    push('照片改名/备注保存成功', /重命名测试/.test(names), `names=${names.slice(0, 60)}`);
  } else {
    push('照片改名/备注保存成功', false, '编辑弹窗未打开');
  }

  // ---------- 9. 第二个相册：照片隔离 ----------
  await backToList();
  await ev(`document.querySelector('#albumNewBtn').click()`);
  await sleep(500);
  await ev(`(() => {
    const i = document.querySelector('#albumNewName');
    i.value = ${JSON.stringify(A2)};
    i.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#albumNewOk').click();
  })()`);
  await sleep(3000);
  const a2State = await panelNow();
  push('创建第二个相册并进入其详情', a2State.detail === true && a2State.name === A2, JSON.stringify(a2State));
  push('第二个相册照片为空（相互独立）', a2State.tiles === 0, `tiles=${a2State.tiles}`);

  const f3 = makePng('v2-b1.png');
  await setFiles('#albumFileInput', [f3]);
  await sleep(3000);
  const a2After = await panelNow();
  push('第二个相册上传 1 张后只有 1 张', a2After.tiles === 1, `tiles=${a2After.tiles}`);

  await backToList();
  const iso = await ev(`(() => {
    const a = document.querySelector('[data-album-open="${A1}"]');
    const b = document.querySelector('[data-album-open="${A2}"]');
    return { a: a ? a.textContent.replace(/\\s+/g,' ') : '', b: b ? b.textContent.replace(/\\s+/g,' ') : '' };
  })()`);
  push('卡片张数分别为 2 / 1（照片不串册）', /2 张/.test(iso.a) && /1 张/.test(iso.b), `甲=${iso.a.slice(0,40)} 乙=${iso.b.slice(0,40)}`);

  // ---------- 10. 默认背景 ----------
  await openCard(A1);
  const bgDefault = await ev(`(() => { const b = document.querySelector('#albumDetailBg'); return { on: b.classList.contains('on'), img: b.style.backgroundImage || '' }; })()`);
  push('未设置背景时不激活背景层（沿用系统背景）', bgDefault.on === false && bgDefault.img === '', JSON.stringify(bgDefault));

  // ---------- 11. 相册设置：换封面 / 上传背景 / 改名 ----------
  await ev(`document.querySelector('#albumManageBtn').click()`);
  await sleep(600);
  const manageOpen = await ev(`(() => ({
    open: !document.querySelector('#albumManageModal').hidden,
    name: (document.querySelector('#albumManageName')||{}).value,
    coverPick: !!document.querySelector('#albumManageCoverPick'),
    bgPick: !!document.querySelector('#albumManageBgPick'),
    bgClear: !!document.querySelector('#albumManageBgClear')
  }))()`);
  push('相册设置弹窗打开并带当前名称', manageOpen.open === true && manageOpen.name === A1, JSON.stringify(manageOpen));
  push('设置弹窗有封面/背景入口与移除按钮', manageOpen.coverPick && manageOpen.bgPick && manageOpen.bgClear, 'ok');

  const fCover2 = makePng('v2-cover2.png');
  await setFiles('#albumCoverInput', [fCover2]);
  await sleep(2500);
  const coverUpdated = await ev(`!!document.querySelector('#albumManageCover img')`);
  push('更换封面后设置弹窗出现预览', coverUpdated === true, `img=${coverUpdated}`);

  const fBg = makePng('v2-bg.png');
  await setFiles('#albumBgInput', [fBg]);
  await sleep(3000);
  const bgOn = await ev(`(() => { const b = document.querySelector('#albumDetailBg'); return { on: b.classList.contains('on'), img: (b.style.backgroundImage||'').slice(0,60) }; })()`);
  push('上传背景后详情页背景层激活', bgOn.on === true && /object\/sign\//.test(bgOn.img), JSON.stringify(bgOn));

  const NEWNAME = A1 + '改';
  await ev(`(() => {
    const i = document.querySelector('#albumManageName');
    i.value = ${JSON.stringify(A1 + '改')};
    i.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#albumManageSave').click();
  })()`);
  await sleep(2500);
  const renamed = await ev(`(() => ({
    modalName: (document.querySelector('#albumManageName')||{}).value,
    detailName: ((document.querySelector('#albumDetailName')||{}).textContent||'').trim(),
    tiles: document.querySelectorAll('#albumGrid .album-tile').length
  }))()`);
  push('相册改名后详情标题同步', renamed.detailName === NEWNAME, JSON.stringify(renamed));
  push('改名不影响册内照片（仍 2 张）', renamed.tiles === 2, `tiles=${renamed.tiles}`);

  // 关掉设置弹窗，拍一张干净的「详情页 + 自定义背景」
  await ev(`(() => { const b = document.querySelector('#albumManageCancel'); if (b) b.click(); })()`);
  await sleep(600);
  await shot(`v2-${WIDTH}-05-详情-自定义背景.png`);
  await ev(`document.querySelector('#albumManageBtn').click()`);
  await sleep(600);

  // ---------- 12. 移除背景 ----------
  await ev(`document.querySelector('#albumManageBgClear').click()`);
  await sleep(700);
  const confirmShown = await ev(`(() => { const m = document.querySelector('#confirmModal'); return !!m && !m.hidden; })()`);
  await ev(`(() => { const b = document.querySelector('#confirmOk'); if (b) b.click(); })()`);
  await sleep(2500);
  const bgCleared = await ev(`document.querySelector('#albumDetailBg').classList.contains('on')`);
  push('移除背景有确认弹窗', confirmShown === true, `confirm=${confirmShown}`);
  push('移除背景后回落系统背景', bgCleared === false, `on=${bgCleared}`);

  await ev(`(() => { const b = document.querySelector('#albumManageCancel'); if (b) b.click(); })()`);
  await sleep(400);

  // ---------- 13. 返回列表：卡片已是新名 ----------
  await backToList();
  const listRenamed = await ev(`(() => ({
    cards: document.querySelectorAll('#albumCards .album-tile-card').length,
    hasNew: !!document.querySelector('[data-album-open="${A1 + '改'}"]'),
    hasOld: !!document.querySelector('[data-album-open="${A1}"]')
  }))()`);
  push('返回列表后卡片显示新名称', listRenamed.hasNew === true && listRenamed.hasOld === false, JSON.stringify(listRenamed));

  // ---------- 14. 删除照片 ----------
  await openCard(NEWNAME);
  const beforeDel = await ev(`document.querySelectorAll('#albumGrid .album-tile').length`);
  await ev(`(() => { const b = document.querySelector('#albumGrid .album-tile [data-photo-act="del"]'); if (b) b.click(); })()`);
  await sleep(700);
  await ev(`(() => { const b = document.querySelector('#confirmOk'); if (b) b.click(); })()`);
  await sleep(2500);
  const afterDel = await ev(`document.querySelectorAll('#albumGrid .album-tile').length`);
  push('删除照片后详情网格减少 1 张', afterDel === beforeDel - 1, `${beforeDel} → ${afterDel}`);

  // ---------- 15. 删除相册（照片转未分类） ----------
  const totalBefore = await ev(`(() => { const b = document.querySelector('[data-album-open="全部"] .album-tile-badge'); return (b||{}).textContent || ''; })()`);
  await ev(`document.querySelector('#albumDetailDelBtn').click()`);
  await sleep(700);
  await ev(`(() => { const b = document.querySelector('#confirmOk'); if (b) b.click(); })()`);
  await sleep(3000);
  const afterAlbumDel = await panelNow();
  push('删除相册后回到列表', afterAlbumDel.list === true && afterAlbumDel.detail === false, JSON.stringify(afterAlbumDel));
  const gone = await ev(`!document.querySelector('[data-album-open="${NEWNAME}"]')`);
  push('被删除的相册卡片消失', gone === true, `gone=${gone}`);
  const totalAfter = await ev(`(() => { const b = document.querySelector('[data-album-open="全部"] .album-tile-badge'); return (b||{}).textContent || ''; })()`);
  push('删除相册不删照片（全部照片张数不变）', totalAfter === totalBefore, `${totalBefore} → ${totalAfter}`);

  // ---------- 16. 「全部照片」汇总入口 ----------
  await ev(`(() => { const c = document.querySelector('[data-album-open="全部"]'); if (c) c.click(); })()`);
  await sleep(1800);
  const allView = await ev(`(() => ({
    detail: !document.querySelector('#albumDetailView').hidden,
    name: ((document.querySelector('#albumDetailName')||{}).textContent||'').trim(),
    tiles: document.querySelectorAll('#albumGrid .album-tile').length,
    manageHidden: document.querySelector('#albumManageBtn').hidden,
    delHidden: document.querySelector('#albumDetailDelBtn').hidden,
    bgOn: document.querySelector('#albumDetailBg').classList.contains('on')
  }))()`);
  push('「全部照片」入口可进入汇总详情', allView.detail === true && allView.name === '全部' && allView.tiles >= 1, JSON.stringify(allView));
  push('「全部照片」不显示相册设置/删除、且不套用相册背景', allView.manageHidden === true && allView.delHidden === true && allView.bgOn === false,
    `manageHidden=${allView.manageHidden} delHidden=${allView.delHidden} bg=${allView.bgOn}`);
  await shot(`v2-${WIDTH}-07-全部照片.png`);
  await backToList();
  const backFromAll = await ev(`!document.querySelector('#albumListView').hidden`);
  push('从「全部照片」可返回相册列表', backFromAll === true, `list=${backFromAll}`);

  // ---------- 17. 布局与错误 ----------
  const layout = await ev(`(() => ({
    vw: document.documentElement.clientWidth, scrollW: document.documentElement.scrollWidth,
    overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    wide: Array.from(document.querySelectorAll('#viewAlbum *')).filter(e=>{const r=e.getBoundingClientRect();return r.width>0 && r.right>document.documentElement.clientWidth+1}).slice(0,4).map(e=>e.className)
  }))()`);
  push(`${WIDTH}px 相册页无横向溢出`, layout.overflow === 0, `vw=${layout.vw} scrollW=${layout.scrollW} wide=${layout.wide.join(',')}`);
  await shot(`v2-${WIDTH}-06-最终.png`);
  push('控制台运行时错误 = 0', errs.length === 0, errs.slice(0, 2).join(' | '));

  const okN = res.filter((r) => r.p).length;
  console.log(`\n=== ${WIDTH}px: ${okN}/${res.length} PASS ===`);
  res.filter((r) => !r.p).forEach((r) => console.log(' 失败: ' + r.n + ' :: ' + r.d));

  ws.close(); child.kill();
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) {}
  tmpFiles.forEach((p) => { try { fs.unlinkSync(p); } catch (_) {} });
  process.exit(0);
})().catch((e) => { console.log('FATAL ' + (e && e.stack || e)); process.exit(2); });
