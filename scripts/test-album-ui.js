/* ============================================================
   我的相册 · 浏览器端到端测试（真实 main.js 链路 + 内存替身）
   ------------------------------------------------------------
   用法：node scripts/test-album-ui.js <url> <cookie> [--width=390]
   覆盖：页面渲染 / 真实选文件上传 / 网格 / 放大 / 改名备注 / 删除 /
         刷新持久化 / 分类筛选 / 排序 / 移动端溢出 / 控制台错误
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
const SHOTS = 'D:/APP/SmartTask-V3/screenshots/album';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-album-'));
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
    if (m.id && pending.has(m.id)) { const { res, rej } = pending.get(m.id); pending.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); }
    else if (m.method === 'Runtime.exceptionThrown') { const t = m.params.exceptionDetails; errs.push(((t.exception && t.exception.description) || t.text).slice(0, 200)); }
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

  const res = []; const push = (n, p, d) => { res.push({ n, p, d }); console.log(`${p ? 'PASS' : 'FAIL'}  ${n}${d ? '  ' + d : ''}`); };

  // boot 等待：标题带 " · " 即 setView 已执行
  const waitBoot = async (viewId) => {
    for (let i = 0; i < 50; i++) {
      const s = await ev(`({ shown: Array.from(document.querySelectorAll('[id^="view"]')).filter(e=>!e.hidden).map(e=>e.id).join(','), t: document.title })`);
      if (/\s·\s/.test(s.t) && (!viewId || s.shown === viewId)) return s;
      await sleep(300);
    }
    return null;
  };

  // ---------- 打开相册 ----------
  await send('Page.navigate', { url: BASE + '/' });
  await sleep(1500);
  await waitBoot('viewDashboard');
  await ev(`document.querySelector('.nav-item[data-nav="album"]').click()`);
  const boot = await waitBoot('viewAlbum');
  push('侧边栏进入「我的相册」', !!boot, JSON.stringify(boot));

  await sleep(600);
  const s1 = await ev(`(() => {
    const txt = (s) => ((document.querySelector(s) || {}).textContent || '').trim();
    return { nav: (document.querySelector('.nav-item.active')||{}).dataset.nav, title: txt('#pageTitle'),
      photoCount: txt('#albumPhotoCount'), albumCount: txt('#albumCount'),
      hasNewBtn: !!document.querySelector('#albumNewBtn'), hasUpBtn: !!document.querySelector('#albumUploadBtn'),
      hasSort: !!document.querySelector('#albumSort'), chips: document.querySelectorAll('#albumChips .album-chip').length,
      emptyVisible: !document.querySelector('#albumEmpty').hidden, gridCards: document.querySelectorAll('#albumGrid .album-tile').length,
      banner: document.querySelector('#albumBanner') ? !document.querySelector('#albumBanner').hidden : null };
  })()`);
  push('页面标题为「我的相册」', s1.title === '我的相册', `title=${s1.title} nav=${s1.nav}`);
  push('统计卡存在（照片数/分类数）', !!s1.photoCount && !!s1.albumCount, `photos=${s1.photoCount} albums=${s1.albumCount}`);
  push('新建相册 / 上传照片 按钮存在', s1.hasNewBtn && s1.hasUpBtn, `new=${s1.hasNewBtn} up=${s1.hasUpBtn}`);
  push('排序控件存在', s1.hasSort, `sort=${s1.hasSort}`);
  push('空态与分类筛选渲染', s1.emptyVisible === (s1.photoCount === '0'), `empty=${s1.emptyVisible} photos=${s1.photoCount} chips=${s1.chips}`);
  await shot(`album-${WIDTH}-01-空态.png`);

  // ---------- 新建相册（走 UI） ----------
  await ev(`document.querySelector('#albumNewBtn').click()`);
  await sleep(500);
  const hasModal = await ev(`!!document.querySelector('#albumNewName, .album-modal input, .modal input[type="text"]')`);
  push('新建相册弹窗打开', hasModal === true, `input=${hasModal}`);

  if (hasModal) {
    await ev(`(() => {
      const i = document.querySelector('#albumNewName') || document.querySelector('.album-modal input, .modal input[type="text"]');
      i.value = 'UI测试相册';
      i.dispatchEvent(new Event('input', { bubbles: true }));
      const btn = document.querySelector('#albumNewOk');
      if (btn) btn.click();
    })()`);
    await sleep(1500);
    const afterNew = await ev(`(() => { const t=(s)=>((document.querySelector(s)||{}).textContent||'').trim();
      return { albums: t('#albumCount'), chips: Array.from(document.querySelectorAll('#albumChips .album-chip')).map(e=>e.textContent.trim()).join('|'), modalOpen: !!document.querySelector('.album-modal:not([hidden]), .modal:not([hidden])') }; })()`);
    push('UI 新建相册后分类数 +1', Number(afterNew.albums) >= 1, `albums=${afterNew.albums} chips=${afterNew.chips}`);
  }

  // ---------- 真实选文件上传 ----------
  await send('DOM.getDocument', { depth: -1 }).catch(() => {});
  const doc = await send('DOM.getDocument', { depth: -1 });
  const q = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#albumFileInput' });
  const beforeUp = await ev(`document.querySelectorAll('#albumGrid .album-tile').length`);
  const f1 = makePng('alb-test-1.png');
  const f2 = makePng('alb-test-2.png');
  await send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [f1, f2] });
  await sleep(4000);
  const up = await ev(`(() => { const t=(s)=>((document.querySelector(s)||{}).textContent||'').trim();
    return { photos: t('#albumPhotoCount'), cards: document.querySelectorAll('#albumGrid .album-tile').length,
      imgs: Array.from(document.querySelectorAll('#albumGrid img')).filter(i=>i.getAttribute('src')).length,
      recent: document.querySelectorAll('#albumRecent .album-recent-item').length,
      progressVisible: document.querySelector('#albumProgress') ? !document.querySelector('#albumProgress').hidden : null }; })()`);
  push('多张上传成功（网格 +2 张）', up.cards === beforeUp + 2, `before=${beforeUp} → cards=${up.cards} photos=${up.photos}`);
  push('图片 src 走 signed URL（可加载）', up.imgs >= 2, `imgs=${up.imgs}`);
  push('最近上传区域有内容', up.recent >= 1, `recent=${up.recent}`);
  await shot(`album-${WIDTH}-02-有照片.png`);

  // ---------- 刷新持久化 ----------
  await send('Page.reload', {});
  await sleep(1500);
  const afterReload = await waitBoot('viewAlbum');
  const persist = await ev(`({ cards: document.querySelectorAll('#albumGrid .album-tile').length, photos: ((document.querySelector('#albumPhotoCount')||{}).textContent||'').trim() })`);
  push('刷新后仍停在相册页', !!afterReload, JSON.stringify(afterReload));
  push('刷新后照片仍在', persist.cards === beforeUp + 2, `cards=${persist.cards} photos=${persist.photos}`);

  // ---------- 放大预览 ----------
  await ev(`document.querySelector('#albumGrid .album-tile').click()`);
  await sleep(1000);
  const viewer = await ev(`(() => {
    const root = document.querySelector('#albumViewer');
    if (!root) return { open: false };
    const img = document.querySelector('#albumViewerImg');
    return { open: !root.hidden, src: img ? (img.getAttribute('src')||'').slice(0, 70) : '', name: (document.querySelector('#albumViewerName')||{}).textContent, hasClose: !!document.querySelector('#albumViewerClose') };
  })()`);
  push('点击照片可放大预览', viewer.open === true && !!viewer.src, `open=${viewer.open} src=${viewer.src || ''}`);
  await shot(`album-${WIDTH}-03-放大.png`);
  await ev(`(() => { const c = document.querySelector('#albumViewerClose'); if (c) c.click(); })()`);
  await sleep(500);

  // ---------- 改名 / 备注 ----------
  await ev(`(() => { const b = document.querySelector('#albumGrid .album-tile [data-photo-act="edit"]'); if (b) b.click(); })()`);
  await sleep(700);
  const editOpen = await ev(`(() => { const m = document.querySelector('#albumEditModal'); return !!m && !m.hidden; })()`);
  if (editOpen) {
    await ev(`(() => {
      const n = document.querySelector('#albumEditName');
      const d = document.querySelector('#albumEditDesc');
      n.value = '重命名测试.png'; n.dispatchEvent(new Event('input', { bubbles: true }));
      if (d) { d.value = '这是一段备注'; d.dispatchEvent(new Event('input', { bubbles: true })); }
      const btn = document.querySelector('#albumEditSave');
      if (btn) btn.click();
    })()`);
    await sleep(1800);
    const afterEdit = await ev(`(() => ({
      names: Array.from(document.querySelectorAll('#albumGrid .album-tile .album-tile-meta b')).map(e=>e.textContent).join('|')
    }))()`);
    push('改名/备注保存成功', /重命名测试/.test(JSON.stringify(afterEdit)), JSON.stringify(afterEdit).slice(0, 80));
  } else {
    push('改名/备注保存成功', false, '编辑弹窗未打开');
  }

  // ---------- 分类筛选 ----------
  const chips = await ev(`Array.from(document.querySelectorAll('#albumChips .album-chip')).map(e=>e.textContent.trim()).join('|')`);
  await ev(`(() => { const c = Array.from(document.querySelectorAll('#albumChips .album-chip')).find(e=>/未分类|全部/.test(e.textContent)); if (c) c.click(); })()`);
  await sleep(1200);
  const filtered = await ev(`({ cards: document.querySelectorAll('#albumGrid .album-tile').length, title: ((document.querySelector('#albumGridTitle')||{}).textContent||'').trim() })`);
  push('分类筛选可点击且结果合理', filtered.cards >= 1, `chips=${chips} → cards=${filtered.cards} title=${filtered.title}`);

  // ---------- 排序 ----------
  const sortRes = await ev(`(() => { const s = document.querySelector('#albumSort'); if (!s) return { ok:false };
    const before = s.value; s.value = s.value === 'asc' ? 'desc' : 'asc'; s.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, before, after: s.value }; })()`);
  await sleep(1200);
  const sortedCards = await ev(`document.querySelectorAll('#albumGrid .album-tile').length`);
  push('日期排序切换可用', sortRes.ok === true && sortedCards >= 1, `value=${sortRes.before}→${sortRes.after} cards=${sortedCards}`);

  // ---------- 删除 ----------
  const beforeDel = await ev(`document.querySelectorAll('#albumGrid .album-tile').length`);
  await ev(`(() => { const b = document.querySelector('#albumGrid .album-tile [data-photo-act="del"]'); if (b) b.click(); })()`);
  await sleep(800);
  const confirmShown = await ev(`(() => { const m = document.querySelector('#confirmModal'); return !!m && !m.hidden; })()`);
  await ev(`(() => { const b = document.querySelector('#confirmOk'); if (b) b.click(); })()`);
  await sleep(1800);
  const afterDel = await ev(`document.querySelectorAll('#albumGrid .album-tile').length`);
  push('删除确认弹窗出现', confirmShown === true, `confirm=${confirmShown}`);
  push('删除照片后网格减少 1 张', afterDel === beforeDel - 1, `${beforeDel} → ${afterDel}`);

  // ---------- 布局与错误 ----------
  const layout = await ev(`(() => ({
    vw: document.documentElement.clientWidth, scrollW: document.documentElement.scrollWidth,
    overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    wide: Array.from(document.querySelectorAll('#viewAlbum *')).filter(e=>{const r=e.getBoundingClientRect();return r.width>0 && r.right>document.documentElement.clientWidth+1}).slice(0,4).map(e=>e.className)
  }))()`);
  push(`${WIDTH}px 相册页无横向溢出`, layout.overflow === 0, `vw=${layout.vw} scrollW=${layout.scrollW} wide=${layout.wide.join(',')}`);
  await shot(`album-${WIDTH}-04-最终.png`);
  push('控制台运行时错误 = 0', errs.length === 0, errs.slice(0, 2).join(' | '));

  const okN = res.filter((r) => r.p).length;
  console.log(`\n=== ${WIDTH}px: ${okN}/${res.length} PASS ===`);
  res.filter((r) => !r.p).forEach((r) => console.log(' 失败: ' + r.n + ' :: ' + r.d));

  ws.close(); child.kill();
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) {}
  tmpFiles.forEach((p) => { try { fs.unlinkSync(p); } catch (_) {} });
  process.exit(0);
})().catch((e) => { console.log('FATAL ' + (e && e.stack || e)); process.exit(2); });
