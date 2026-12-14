/* ============================================================
   我的相册 · 后端接口测试（本地内存替身，不连生产库）
   ------------------------------------------------------------
   用法：
     node scripts/dev-mock.js            # 终端 A
     node main.js (环境变量指向 3300)     # 终端 B
     node scripts/test-album-api.js [baseUrl] [password]
   默认 baseUrl=http://127.0.0.1:3445
   ============================================================ */
'use strict';

const BASE = process.argv[2] || 'http://127.0.0.1:3445';
const PASSWORD = process.argv[3] || process.env.SITE_PASSWORD || 'test1234';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3+iiigD//2Q==',
  'base64'
);
// 最小合法头：RIFF....WEBP（服务端只嗅探文件头，不解析像素）
const WEBP = Buffer.concat([
  Buffer.from('RIFF'), Buffer.from([0x20, 0x00, 0x00, 0x00]),
  Buffer.from('WEBPVP8 '), Buffer.alloc(32, 0x11)
]);
const MOCK = (process.env.SUPABASE_URL || 'http://127.0.0.1:3300').replace(/\/+$/, '');

let cookie = '';
let pass = 0;
const results = [];

function ok(name, cond, detail) {
  results.push({ name, cond, detail });
  if (cond) pass++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
}

async function req(path, opts = {}) {
  const headers = Object.assign({}, opts.headers || {});
  if (cookie) headers.Cookie = cookie;
  const r = await fetch(BASE + path, Object.assign({}, opts, { headers, redirect: 'manual' }));
  const ct = r.headers.get('content-type') || '';
  let body = null;
  const raw = Buffer.from(await r.arrayBuffer());
  if (ct.includes('application/json')) {
    try { body = JSON.parse(raw.toString('utf8')); } catch (_) { body = null; }
  }
  return { status: r.status, body, raw, headers: r.headers, ct };
}

function uploadBuf(buf, type, { name = '', album = '', desc = '' } = {}) {
  const q = [];
  if (name) q.push('name=' + encodeURIComponent(name));
  if (album) q.push('album=' + encodeURIComponent(album));
  if (desc) q.push('desc=' + encodeURIComponent(desc));
  return req('/api/photos' + (q.length ? '?' + q.join('&') : ''), {
    method: 'POST',
    headers: { 'Content-Type': type },
    body: buf
  });
}

function signedToAbsolute(u) {
  if (!u) return u;
  if (/^https?:/i.test(u)) return u;
  const base = process.env.SUPABASE_URL || 'http://127.0.0.1:3300';
  return base.replace(/\/+$/, '') + (u.startsWith('/') ? u : '/' + u);
}

(async () => {
  console.log(`\n=== 我的相册 · 接口测试 → ${BASE} ===\n`);

  // 本地替身从空库开始，保证可重复执行；真实环境没有 /__reset，失败忽略
  try { await fetch(`${MOCK}/__reset`); } catch (_) {}

  // ---------- 1. 未登录必须被拦 ----------
  const noAuth1 = await req('/api/albums');
  const noAuth2 = await req('/api/photos');
  const noAuth3 = await uploadBuf(PNG, 'image/png');
  const noAuth4 = await req('/api/albums/11111111-1111-1111-1111-111111111111', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ album_name: 'x' }) });
  const noAuth5 = await req('/api/albums/11111111-1111-1111-1111-111111111111/cover', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG });
  const noAuth6 = await req('/api/albums/11111111-1111-1111-1111-111111111111/background', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG });
  ok('未登录 GET /api/albums 被拒', [401, 302].includes(noAuth1.status), `status=${noAuth1.status}`);
  ok('未登录 GET /api/photos 被拒', [401, 302].includes(noAuth2.status), `status=${noAuth2.status}`);
  ok('未登录上传被拒', [401, 302].includes(noAuth3.status), `status=${noAuth3.status}`);
  ok('未登录重命名相册被拒', [401, 302].includes(noAuth4.status), `status=${noAuth4.status}`);
  ok('未登录上传封面被拒', [401, 302].includes(noAuth5.status), `status=${noAuth5.status}`);
  ok('未登录上传背景被拒', [401, 302].includes(noAuth6.status), `status=${noAuth6.status}`);

  // ---------- 2. 登录 ----------
  const login = await req('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: PASSWORD })
  });
  const sc = login.headers.getSetCookie ? login.headers.getSetCookie() : [login.headers.get('set-cookie') || ''];
  const m = /tm_session=([^;]+)/.exec(sc.join(';'));
  if (m) cookie = 'tm_session=' + m[1];
  ok('登录成功并取得会话', login.status === 200 && !!cookie, `status=${login.status}`);

  // ---------- 3. 相册初始状态 ----------
  const a0 = await req('/api/albums');
  ok('GET /api/albums 正常返回', a0.status === 200 && a0.body && a0.body.success === true, `status=${a0.status}`);
  ok('返回 bucket 名与私有标记（不下发密钥）',
    a0.body && a0.body.bucket === 'photos' && !JSON.stringify(a0.body).includes('service_role'),
    `bucket=${a0.body && a0.body.bucket}`);

  // ---------- 4. 新建相册 ----------
  const c1 = await req('/api/albums', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ album_name: '旅行' }) });
  ok('新建相册「旅行」', c1.status === 200 && c1.body && c1.body.data && c1.body.data.name === '旅行', `status=${c1.status}`);

  const c2 = await req('/api/albums', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ album_name: '旅行' }) });
  ok('同名相册返回 409', c2.status === 409 && c2.body.code === 'DUPLICATE_ALBUM', `status=${c2.status} code=${c2.body && c2.body.code}`);

  const c3 = await req('/api/albums', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ album_name: 'bad/name' }) });
  ok('非法相册名被拒 400', c3.status === 400 && c3.body.code === 'INVALID_ALBUM', `status=${c3.status}`);

  const c4 = await req('/api/albums', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ album_name: '   ' }) });
  ok('空相册名被拒 400', c4.status === 400, `status=${c4.status}`);

  // ---------- 5. 上传校验 ----------
  const badType = await uploadBuf(Buffer.from('hello world'), 'text/plain');
  ok('非图片类型 415', badType.status === 415 && badType.body.code === 'UNSUPPORTED_TYPE', `status=${badType.status}`);

  const fakePng = await uploadBuf(Buffer.from('not a real png at all......'), 'image/png');
  ok('伪造 PNG（文件头不符）415', fakePng.status === 415 && fakePng.body.code === 'INVALID_IMAGE', `status=${fakePng.status} code=${fakePng.body && fakePng.body.code}`);

  const mismatch = await uploadBuf(JPEG, 'image/png', { name: 'x.png' });
  ok('声明类型与内容不一致 415', mismatch.status === 415 && mismatch.body.code === 'TYPE_MISMATCH', `status=${mismatch.status}`);

  const badName = await uploadBuf(PNG, 'image/png', { name: 'evil.exe' });
  ok('危险扩展名被拒 400', badName.status === 400 && badName.body.code === 'INVALID_NAME', `status=${badName.status} code=${badName.body && badName.body.code}`);

  const big = Buffer.concat([PNG, Buffer.alloc(9 * 1024 * 1024, 1)]);
  const tooBig = await uploadBuf(big, 'image/png');
  ok('超过 8MB 被拒（413）', tooBig.status === 413, `status=${tooBig.status}`);

  // ---------- 6. 正常上传 ----------
  const u1 = await uploadBuf(PNG, 'image/png', { name: '海边.png', album: '旅行', desc: '第一天' });
  ok('上传单张 PNG（201）', u1.status === 201 && u1.body.data && u1.body.data.id, `status=${u1.status}`);
  ok('返回 signed URL 而不是公开地址', !!(u1.body.data && /object\/sign\//.test(u1.body.data.url)), `url=${(u1.body.data && u1.body.data.url || '').slice(0, 60)}`);
  ok('响应不含存储路径/密钥',
    !JSON.stringify(u1.body).includes('photo_path') && !JSON.stringify(u1.body).includes('service_role'),
    'ok');
  ok('元数据字段完整',
    u1.body.data.name === '海边.png' && u1.body.data.type === 'image/png' && u1.body.data.description === '第一天' && u1.body.data.albumName === '旅行',
    `name=${u1.body.data.name} type=${u1.body.data.type}`);

  const u2 = await uploadBuf(JPEG, 'image/jpeg', { name: '街头.jpg', album: '旅行' });
  const u3 = await uploadBuf(PNG, 'image/png', { name: '截图.png' });
  ok('再上传两张（其中一张未分类）', u2.status === 201 && u3.status === 201 && u3.body.data.albumName === '未分类',
    `${u2.status}/${u3.status} album=${u3.body.data.albumName}`);

  // ---------- 7. signed URL 可访问 ----------
  if (u1.body && u1.body.data && u1.body.data.url) {
    const abs = signedToAbsolute(u1.body.data.url);
    const img = await fetch(abs);
    ok('signed URL 能取到图片', img.status === 200 && Number(img.headers.get('content-length') || 1) > 0, `status=${img.status}`);
    const noToken = await fetch(abs.split('?')[0]);
    ok('去掉 token 的裸路径不能访问（私有桶）', noToken.status >= 400, `status=${noToken.status}`);
  } else {
    ok('signed URL 能取到图片', false, '无 url');
  }

  // ---------- 8. 列表 / 筛选 / 排序 ----------
  const l1 = await req('/api/photos');
  ok('照片列表 3 张且 storageReady', l1.body.data.length === 3 && l1.body.storageReady === true, `count=${l1.body.data.length} ready=${l1.body.storageReady}`);

  const l2 = await req('/api/photos?album=' + encodeURIComponent('旅行'));
  ok('按相册筛选只剩 2 张', l2.body.data.length === 2 && l2.body.data.every((p) => p.albumName === '旅行'), `count=${l2.body.data.length}`);

  const l3 = await req('/api/photos?sort=asc');
  const ascOk = l3.body.data.length === 3 && new Date(l3.body.data[0].createdAt) <= new Date(l3.body.data[2].createdAt);
  ok('按时间升序排序生效', ascOk, `${l3.body.data.map((p) => p.createdAt && p.createdAt.slice(11, 19)).join(' → ')}`);

  const l4 = await req('/api/photos?sort=desc');
  const descOk = new Date(l4.body.data[0].createdAt) >= new Date(l4.body.data[2].createdAt);
  ok('按时间降序排序生效', descOk, `${l4.body.data.map((p) => p.createdAt && p.createdAt.slice(11, 19)).join(' → ')}`);

  const al = await req('/api/albums');
  const travel = (al.body.data || []).find((a) => a.name === '旅行');
  ok('相册列表带计数（旅行=2）', !!travel && travel.count === 2, `count=${travel && travel.count}`);
  ok('未分类也作为分类出现', (al.body.data || []).some((a) => a.name === '未分类' && a.count === 1), 'ok');

  // ---------- 9. 改名 / 备注 / 移动相册 ----------
  const pid = u3.body.data.id;
  const p1 = await req('/api/photos/' + pid, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ photo_name: '改过的名字.png', description: '备注新增', album_name: '旅行' })
  });
  ok('改名/备注/移动到相册', p1.status === 200 && p1.body.data.name === '改过的名字.png' && p1.body.data.description === '备注新增' && p1.body.data.albumName === '旅行',
    `name=${p1.body.data && p1.body.data.name} album=${p1.body.data && p1.body.data.albumName}`);

  const p2 = await req('/api/photos/' + pid, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ photo_name: '   ' }) });
  ok('空名字被拒 400', p2.status === 400, `status=${p2.status}`);

  const l5 = await req('/api/photos?album=' + encodeURIComponent('旅行'));
  ok('移动后该相册有 3 张', l5.body.data.length === 3, `count=${l5.body.data.length}`);

  // ---------- 10. 批量重签 ----------
  const sign = await req('/api/photos/sign', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: [pid, u1.body.data.id] })
  });
  ok('批量重签返回全部 url', sign.status === 200 && sign.body.data.length === 2 && sign.body.data.every((x) => !!x.url), `n=${sign.body.data && sign.body.data.length}`);

  // ---------- 11. 删除照片（存储对象同步删） ----------
  const beforeDelUrl = signedToAbsolute(u1.body.data.url);
  const d1 = await req('/api/photos/' + u1.body.data.id, { method: 'DELETE' });
  ok('删除照片成功且报告存储删除', d1.status === 200 && d1.body.success === true && d1.body.storageDeleted === true, `storageDeleted=${d1.body.storageDeleted}`);

  const gone = await fetch(beforeDelUrl);
  ok('删除后原 signed URL 失效（对象已不存在）', gone.status >= 400, `status=${gone.status}`);

  const l6 = await req('/api/photos');
  ok('删除后列表剩 2 张', l6.body.data.length === 2, `count=${l6.body.data.length}`);

  const d2 = await req('/api/photos/' + u1.body.data.id, { method: 'DELETE' });
  ok('重复删除返回 404', d2.status === 404, `status=${d2.status}`);

  // ---------- 12. 删除相册 → 照片转未分类 ----------
  const delAlbum = await req('/api/albums/' + travel.id, { method: 'DELETE' });
  ok('删除相册成功并报告迁移张数', delAlbum.status === 200 && delAlbum.body.movedPhotos === 2, `moved=${delAlbum.body && delAlbum.body.movedPhotos}`);

  const l7 = await req('/api/photos');
  ok('相册删除后照片未被删、转未分类', l7.body.data.length === 2 && l7.body.data.every((p) => p.albumName === '未分类'), `count=${l7.body.data.length}`);

  const al2 = await req('/api/albums');
  ok('相册列表不再含「旅行」', !(al2.body.data || []).some((a) => a.name === '旅行'), 'ok');

  // ---------- 13. 边界 ----------
  const badId = await req('/api/photos/not-a-uuid', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ description: 'x' }) });
  ok('非法 id 不返回 5xx', badId.status < 500, `status=${badId.status}`);

  const emptyPatch = await req('/api/photos/' + pid, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
  ok('空 patch 返回 400', emptyPatch.status === 400, `status=${emptyPatch.status}`);

  // ---------- 14. 文件名 / 相册名含裸 %（回归：二次解码导致 500） ----------
  const pct = await uploadBuf(PNG, 'image/png', { name: '进度100%.png', album: '百%相册' });
  ok('文件名含裸 % 不再 500', pct.status === 201 && /100%/.test(pct.body.data.name), `status=${pct.status} name=${pct.body && pct.body.data && pct.body.data.name}`);
  ok('相册名含 % 正常保存', pct.status === 201 && pct.body.data.albumName === '百%相册', `album=${pct.body && pct.body.data && pct.body.data.albumName}`);
  if (pct.status === 201) {
    const delPct = await req('/api/photos/' + pct.body.data.id, { method: 'DELETE' });
    ok('清理 % 测试照片', delPct.status === 200, `status=${delPct.status}`);
    const delAlbum = await req('/api/albums/' + (await req('/api/albums')).body.data.filter((a) => a.name === '百%相册').map((a) => a.id)[0], { method: 'DELETE' });
    ok('清理 % 测试相册', delAlbum.status === 200, `status=${delAlbum.status}`);
  }

  // ---------- 15. 相册封面 / 独立背景 / 重命名一致性 ----------
  const mk = await req('/api/albums', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ album_name: '封面册' }) });
  const cid = mk.body && mk.body.data && mk.body.data.id;
  ok('新建「封面册」用于封面测试', mk.status === 200 && !!cid, `status=${mk.status} id=${cid}`);
  ok('列表返回 coversReady 标记', (await req('/api/albums')).body.coversReady === true, 'ok');

  const coverUrl = `/api/albums/${cid}/cover`;
  const bgUrl = `/api/albums/${cid}/background`;

  const cvBad1 = await req(coverUrl, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: Buffer.from('hello') });
  ok('封面非图片类型 415', cvBad1.status === 415 && cvBad1.body.code === 'UNSUPPORTED_TYPE', `status=${cvBad1.status}`);
  const cvBad2 = await req(coverUrl, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: Buffer.from('not a real png at all....') });
  ok('封面伪造文件头 415', cvBad2.status === 415 && cvBad2.body.code === 'INVALID_IMAGE', `status=${cvBad2.status}`);
  const cvBad3 = await req(coverUrl, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: JPEG });
  ok('封面声明类型与内容不一致 415', cvBad3.status === 415 && cvBad3.body.code === 'TYPE_MISMATCH', `status=${cvBad3.status}`);
  const cvBig = await req(coverUrl, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: Buffer.concat([PNG, Buffer.alloc(9 * 1024 * 1024, 1)]) });
  ok('封面超过 8MB 被拒 413', cvBig.status === 413, `status=${cvBig.status}`);

  const cv1 = await req(coverUrl, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG });
  ok('上传封面成功且返回 signed URL', cv1.status === 200 && /object\/sign\//.test(cv1.body.url || ''), `status=${cv1.status}`);
  ok('封面响应不含 cover_path', !JSON.stringify(cv1.body).includes('cover_path'), 'ok');

  const cv2 = await req(coverUrl, { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: JPEG });
  ok('更换封面 replaced/旧对象已删', cv2.status === 200 && cv2.body.replaced === true && cv2.body.oldRemoved === true, `replaced=${cv2.body.replaced} oldRemoved=${cv2.body.oldRemoved}`);

  const bg1 = await req(bgUrl, { method: 'POST', headers: { 'Content-Type': 'image/webp' }, body: WEBP });
  ok('上传独立背景成功（webp）', bg1.status === 200 && /object\/sign\//.test(bg1.body.url || ''), `status=${bg1.status}`);

  const alC = await req('/api/albums');
  const cRow = (alC.body.data || []).find((a) => a.id === cid);
  ok('列表带 coverUrl / backgroundUrl / updatedAt', !!cRow && !!cRow.coverUrl && !!cRow.backgroundUrl && !!cRow.updatedAt,
    JSON.stringify({ cover: !!cRow && !!cRow.coverUrl, bg: !!cRow && !!cRow.backgroundUrl }));
  ok('列表不下发存储路径字段', !JSON.stringify(alC.body).includes('cover_path') && !JSON.stringify(alC.body).includes('background_path'), 'ok');

  const bgDel = await req(bgUrl, { method: 'DELETE' });
  ok('移除背景成功并删除对象', bgDel.status === 200 && bgDel.body.removed === true && bgDel.body.storageDeleted === true, `removed=${bgDel.body.removed}`);
  const alC2 = await req('/api/albums');
  ok('移除后 backgroundUrl 为 null', ((alC2.body.data || []).find((a) => a.id === cid) || {}).backgroundUrl === null, 'ok');

  // 重命名：级联 + 冲突 + 幂等
  const rn = await req(`/api/albums/${cid}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ album_name: '封面册改名' }) });
  ok('重命名相册成功', rn.status === 200 && rn.body.data && rn.body.data.name === '封面册改名', `status=${rn.status} name=${rn.body.data && rn.body.data.name}`);
  const alR = await req('/api/albums');
  ok('重命名后列表只保留新名', (alR.body.data || []).some((a) => a.name === '封面册改名') && !(alR.body.data || []).some((a) => a.name === '封面册'), 'ok');

  const rnSame = await req(`/api/albums/${cid}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ album_name: '封面册改名' }) });
  ok('改成同名视为幂等（unchanged）', rnSame.status === 200 && rnSame.body.unchanged === true, `status=${rnSame.status}`);

  await req('/api/albums', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ album_name: '占位册' }) });
  const rnDup = await req(`/api/albums/${cid}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ album_name: '占位册' }) });
  ok('改成已存在的名字 409', rnDup.status === 409 && rnDup.body.code === 'DUPLICATE_ALBUM', `status=${rnDup.status}`);
  const alDup = await req('/api/albums');
  ok('409 后原相册名未被破坏', (alDup.body.data || []).some((a) => a.name === '封面册改名'), 'ok');

  const rnBad = await req('/api/albums/not-a-uuid', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ album_name: 'x' }) });
  ok('非法 id 重命名返回 404 而非 5xx', rnBad.status === 404, `status=${rnBad.status}`);
  const rnInv = await req(`/api/albums/${cid}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ album_name: '  ' }) });
  ok('空相册名 400', rnInv.status === 400 && rnInv.body.code === 'INVALID_ALBUM', `status=${rnInv.status}`);

  const cvDel = await req(coverUrl, { method: 'DELETE' });
  ok('移除封面成功', cvDel.status === 200 && cvDel.body.removed === true, `removed=${cvDel.body.removed}`);
  const alC3 = await req('/api/albums');
  ok('移除后 coverUrl 为 null', ((alC3.body.data || []).find((a) => a.id === cid) || {}).coverUrl === null, 'ok');

  // 回滚：照片已改名、相册行更新失败 → 照片必须被改回
  const up1 = await uploadBuf(PNG, 'image/png', { name: '回滚用.png', album: '封面册改名' });
  ok('回滚测试准备：相册内 1 张照片', up1.status === 201, `status=${up1.status}`);

  const toggle = async (on) => {
    try { const r = await fetch(`${MOCK}/__fail?albumsPatch=${on ? 1 : 0}`); return r.ok; } catch (_) { return false; }
  };
  const canFault = await toggle(true);
  if (canFault) {
    const rnFail = await req(`/api/albums/${cid}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ album_name: '回滚目标名' }) });
    ok('相册改名失败时返回 5xx 且声明已回滚', rnFail.status >= 500 && /回滚/.test(String(rnFail.body && rnFail.body.message)),
      `status=${rnFail.status} msg=${rnFail.body && rnFail.body.message}`);
    const afterFail = await req('/api/photos?album=' + encodeURIComponent('封面册改名'));
    ok('失败后照片仍挂在原相册名下（回滚生效）', afterFail.body.data.length === 1, `count=${afterFail.body.data.length}`);
    const alFail = await req('/api/albums');
    ok('失败后相册仍是旧名、未出现新名',
      (alFail.body.data || []).some((a) => a.name === '封面册改名') && !(alFail.body.data || []).some((a) => a.name === '回滚目标名'), 'ok');
    await toggle(false);
  } else {
    ok('相册改名失败时返回 5xx 且声明已回滚', false, '无法连接替身故障开关');
  }

  // 删除相册：清理封面对象 + 照片转未分类
  const cv3 = await req(coverUrl, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG });
  ok('删册前重新设置封面', cv3.status === 200 && !!cv3.body.url, `status=${cv3.status}`);
  const delC = await req(`/api/albums/${cid}`, { method: 'DELETE' });
  ok('删除相册时一并清理封面对象', delC.status === 200 && delC.body.assetsRemoved >= 1 && delC.body.assetsDeleted === true,
    `assets=${delC.body.assetsRemoved} deleted=${delC.body.assetsDeleted}`);
  const allPh = await req('/api/photos');
  ok('删册后照片本身未被删除（转未分类）',
    (allPh.body.data || []).some((p) => p.name === '回滚用.png' && p.albumName === '未分类'), `total=${(allPh.body.data || []).length}`);

  // ---------- 缩略图（性能） ----------
  const sharp = require('sharp');
  // 用随机噪点造一张真实体积的竖拍图（纯色图压缩率太高，测不出缩略图收益）
  const noisy = Buffer.alloc(1200 * 1600 * 3);
  for (let i = 0; i < noisy.length; i++) noisy[i] = (i * 1103515245 + 12345) & 0xff;
  const bigJpeg = await sharp(noisy, { raw: { width: 1200, height: 1600, channels: 3 } })
    .jpeg({ quality: 90 }).toBuffer();

  const upThumb = await req(`/api/photos?name=${encodeURIComponent('缩略图样本.jpg')}&album=${encodeURIComponent('性能册')}`, {
    method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: bigJpeg
  });
  ok('上传大图成功', upThumb.status === 201 && !!upThumb.body.data.id, `status=${upThumb.status}`);
  const thumbPhotoId = upThumb.body.data.id;

  const bin = async (path, withCookie = true) => {
    const r = await fetch(BASE + path, { headers: withCookie && cookie ? { Cookie: cookie } : {} });
    return {
      status: r.status,
      type: r.headers.get('content-type') || '',
      thumb: r.headers.get('x-thumb'),
      buf: Buffer.from(await r.arrayBuffer())
    };
  };

  const t1 = await bin(`/api/photos/${thumbPhotoId}/thumb`);
  ok('缩略图接口返回 200 且是 webp', t1.status === 200 && /image\/webp/.test(t1.type), `status=${t1.status} type=${t1.type}`);
  ok('上传时已预热缩略图（X-Thumb: hit）', t1.thumb === 'hit', `x-thumb=${t1.thumb}`);

  const tMeta = await sharp(t1.buf).metadata();
  ok('缩略图边长不超过 480', Math.max(tMeta.width || 0, tMeta.height || 0) <= 480, `${tMeta.width}x${tMeta.height}`);
  ok('缩略图体积远小于原图（< 1/3）', t1.buf.length * 3 < bigJpeg.length,
    `thumb=${t1.buf.length}B 原图=${bigJpeg.length}B`);

  const t2 = await bin(`/api/photos/${thumbPhotoId}/thumb`);
  ok('重复请求命中缓存且内容一致', t2.status === 200 && t2.buf.length === t1.buf.length, `size=${t2.buf.length}`);

  const tBad = await bin('/api/photos/not-a-uuid/thumb');
  ok('非法 id 返回 404 而非 5xx', tBad.status === 404, `status=${tBad.status}`);
  const tNone = await bin('/api/photos/00000000-0000-4000-8000-000000000000/thumb');
  ok('不存在的照片返回 404', tNone.status === 404, `status=${tNone.status}`);
  const tAnon = await bin(`/api/photos/${thumbPhotoId}/thumb`, false);
  ok('未登录读缩略图返回 401', tAnon.status === 401, `status=${tAnon.status}`);

  await req(`/api/photos/${thumbPhotoId}`, { method: 'DELETE' });
  const tGone = await bin(`/api/photos/${thumbPhotoId}/thumb`);
  ok('删除照片后缩略图不可再取（404）', tGone.status === 404, `status=${tGone.status}`);

  // 清理占位册
  const alEnd = await req('/api/albums');
  const phId = ((alEnd.body.data || []).find((a) => a.name === '占位册') || {}).id;
  if (phId) await req(`/api/albums/${phId}`, { method: 'DELETE' });

  console.log(`\n=== ${pass}/${results.length} PASS ===`);
  const failed = results.filter((r) => !r.cond);
  if (failed.length) {
    console.log('失败项：');
    failed.forEach((f) => console.log(' - ' + f.name + ' :: ' + f.detail));
  }
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.log('FATAL ' + (e && e.stack || e)); process.exit(2); });
