/* ============================================================
   v9 数据隔离端到端测试（本地替身，绝不访问真实数据库）
   ------------------------------------------------------------
   启动 scripts/owner-mock.js 与项目 main.js（名册模式），验证：
     · 普通用户只能看到 / 操作自己的任务、子任务、分类、相册、照片、
       番茄钟、统计、导出导入、身体数据、背景设置
     · 越权访问他人资源一律 404（不泄露存在性）
     · 管理员默认只看自己的数据；?owner=all 看全部；?owner=<id> 看指定用户
     · 普通用户传 ?owner=all 无效
     · 同名分类 / 相册按归属人区分，不再互相冲突
     · 管理员接口对普通用户仍返回 403
   运行：node scripts/test-owner-isolation.js
   ============================================================ */
'use strict';

const { spawn } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MOCK_PORT = Number(process.env.TEST_MOCK_PORT || 3311);
const APP_PORT = Number(process.env.TEST_APP_PORT || 3445);
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const APP = `http://127.0.0.1:${APP_PORT}`;

const U = {
  admin: '11111111-1111-4111-8111-111111111111',
  zhang: '22222222-2222-4222-8222-222222222222',
  li: '33333333-3333-4333-8333-333333333333'
};
const ADMIN_PHOTO = '66666666-6666-4666-8666-666666666661';
const ZHANG_PHOTO = '66666666-6666-4666-8666-666666666662';
const ADMIN_BODY = '44444444-4444-4444-8444-444444444441';
const ZHANG_BODY = '44444444-4444-4444-8444-444444444442';
const ADMIN_ALBUM = '55555555-5555-4555-8555-555555555551';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('test-png')]);

let passed = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log('  PASS  ' + name); }
  else {
    failures.push(name + (detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''));
    console.log('  FAIL  ' + name + (detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''));
  }
}

function cookieFrom(res) {
  let arr = [];
  if (typeof res.headers.getSetCookie === 'function') arr = res.headers.getSetCookie();
  else arr = [res.headers.get('set-cookie') || ''];
  const hit = arr.map((s) => String(s).split(';')[0].trim()).find((s) => s.startsWith('tm_session='));
  return hit || '';
}

async function req(method, url, opts = {}) {
  const headers = Object.assign({}, opts.headers || {});
  if (opts.cookie) headers.Cookie = opts.cookie;
  let body;
  if (opts.raw !== undefined) {
    body = opts.raw;
    headers['Content-Type'] = opts.contentType || 'application/octet-stream';
  } else if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(url, { method, headers, body, redirect: opts.redirect || 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { status: res.status, headers: res.headers, text, json };
}

const api = (method, p, cookie, body) => req(method, APP + p, { cookie, body });
async function upload(cookie, album, name, buf) {
  const url = `${APP}/api/photos?album=${encodeURIComponent(album)}&name=${encodeURIComponent(name)}`;
  return req('POST', url, { cookie, raw: buf, contentType: 'image/png' });
}
const titlesOf = (r) => ((r.json && r.json.data) || []).map((t) => t.title);

async function waitReady(url, tries = 80) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return true;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function login(name, entry) {
  const r = await req('POST', APP + '/api/login', { body: { name, entry, password: 'test1234' } });
  if (r.status !== 200) throw new Error(`登录失败 ${name}: ${r.status} ${r.text}`);
  return { cookie: cookieFrom(r), json: r.json };
}

async function dump() {
  const r = await fetch(MOCK + '/__dump');
  return r.json();
}

async function main() {
  const serverLog = [];
  const mock = spawn(process.execPath, [path.join(__dirname, 'owner-mock.js')], {
    cwd: ROOT, env: Object.assign({}, process.env, { MOCK_PORT: String(MOCK_PORT) }), stdio: ['ignore', 'pipe', 'pipe']
  });
  mock.stdout.on('data', (d) => serverLog.push('[mock] ' + d.toString().trim()));
  mock.stderr.on('data', (d) => serverLog.push('[mock:err] ' + d.toString().trim()));

  const appEnv = Object.assign({}, process.env, {
    PORT: String(APP_PORT),
    VERCEL: '1',
    NODE_ENV: 'test',
    TRUST_PROXY: 'false',
    SUPABASE_URL: MOCK,
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
    SUPABASE_ANON_KEY: '',
    SESSION_SECRET: 'test-session-secret-0123456789',
    SITE_PASSWORD: 'test1234',
    VISITOR_AUTH_ENABLED: '1',
    ADMIN_VISITOR_NAMES: '顾帅涛',
    AI_API_KEY: '',
    DEEPSEEK_API_KEY: ''
  });
  const server = spawn(process.execPath, [path.join(ROOT, 'main.js')], {
    cwd: ROOT, env: appEnv, stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stdout.on('data', (d) => serverLog.push('[app] ' + d.toString().trim()));
  server.stderr.on('data', (d) => serverLog.push('[app:err] ' + d.toString().trim()));

  try {
    const mockOk = await waitReady(MOCK + '/__dump');
    const appOk = await waitReady(APP + '/api/auth/status');
    if (!mockOk || !appOk) {
      console.error('服务启动失败\n' + serverLog.join('\n'));
      throw new Error('startup failed');
    }

    // ============ A. 登录与基础访问控制 ============
    console.log('\n[A] 登录与访问控制');
    const unauthTasks = await api('GET', '/api/tasks');
    check('未登录访问 /api/tasks 返回 401', unauthTasks.status === 401);
    const unauthHome = await req('GET', APP + '/');
    check('未登录访问首页跳转 /login', unauthHome.status === 302 && String(unauthHome.headers.get('location')).includes('/login'),
      { status: unauthHome.status, loc: unauthHome.headers.get('location') });

    const adminLogin = await login('顾帅涛', 'admin');
    const zhangLogin = await login('张三', 'student');
    const liLogin = await login('李四', 'student');
    const admin = adminLogin.cookie;
    const zhang = zhangLogin.cookie;
    const li = liLogin.cookie;
    check('管理员登录成功', !!admin && adminLogin.json.visitor.role === 'admin');
    check('学生张三登录成功', !!zhang && zhangLogin.json.visitor.role === 'student');

    const stAdmin = await api('GET', '/api/auth/status', admin);
    const stZhang = await api('GET', '/api/auth/status', zhang);
    check('管理员 isAdmin=true', stAdmin.json && stAdmin.json.isAdmin === true);
    check('普通用户 isAdmin=false', stZhang.json && stZhang.json.isAdmin === false);

    // ============ B. 任务隔离 ============
    console.log('\n[B] 任务隔离');
    const aOwn = await api('GET', '/api/tasks', admin);
    check('管理员默认只看到自己的任务', JSON.stringify(titlesOf(aOwn)) === JSON.stringify(['管理员的任务A']), titlesOf(aOwn));

    const aAll = await api('GET', '/api/tasks?owner=all', admin);
    check('管理员 ?owner=all 看到全部 3 条', aAll.json.data.length === 3, titlesOf(aAll));
    check('管理员 ?owner=all 含张三/李四任务', titlesOf(aAll).includes('张三的任务B') && titlesOf(aAll).includes('李四的任务C'));

    const aZhang = await api('GET', `/api/tasks?owner=${U.zhang}`, admin);
    check('管理员 ?owner=<张三> 只看到张三的任务', JSON.stringify(titlesOf(aZhang)) === JSON.stringify(['张三的任务B']), titlesOf(aZhang));

    const zOwn = await api('GET', '/api/tasks', zhang);
    check('张三只看到自己的任务', JSON.stringify(titlesOf(zOwn)) === JSON.stringify(['张三的任务B']), titlesOf(zOwn));

    const zAll = await api('GET', '/api/tasks?owner=all', zhang);
    check('张三传 ?owner=all 无效（仍只看自己）', JSON.stringify(titlesOf(zAll)) === JSON.stringify(['张三的任务B']), titlesOf(zAll));

    const zAsAdmin = await api('GET', `/api/tasks?owner=${U.admin}`, zhang);
    check('张三传 ?owner=<管理员> 无效', JSON.stringify(titlesOf(zAsAdmin)) === JSON.stringify(['张三的任务B']), titlesOf(zAsAdmin));

    const zPatchAdmin = await api('PATCH', '/api/tasks/1', zhang, { title: '被张三篡改' });
    check('张三修改管理员任务返回 404', zPatchAdmin.status === 404, zPatchAdmin.status);
    const zDeleteAdmin = await api('DELETE', '/api/tasks/1', zhang);
    check('张三删除管理员任务返回 404', zDeleteAdmin.status === 404, zDeleteAdmin.status);
    const zPatchLi = await api('PATCH', '/api/tasks/3', zhang, { completed: false });
    check('张三修改李四任务返回 404', zPatchLi.status === 404, zPatchLi.status);

    const aPatchZhangDefault = await api('PATCH', '/api/tasks/2', admin, { priority: '高' });
    check('管理员默认范围（仅自己）不能改张三任务 → 404', aPatchZhangDefault.status === 404, aPatchZhangDefault.status);
    const aPatchZhangScoped = await api('PATCH', `/api/tasks/2?owner=${U.zhang}`, admin, { priority: '高' });
    check('管理员 ?owner=<张三> 可修改张三任务', aPatchZhangScoped.status === 200 && aPatchZhangScoped.json.data.priority === '高', aPatchZhangScoped.json);
    check('被管理员代改的任务归属仍为张三', aPatchZhangScoped.json.data.owner_id === U.zhang, aPatchZhangScoped.json.data.owner_id);
    const zCheck = await api('GET', '/api/tasks', zhang);
    check('张三能看到管理员代改后的优先级', zCheck.json.data[0].priority === '高');

    const zCreate = await api('POST', '/api/tasks', zhang, { title: '张三新建', priority: '中' });
    check('张三新建任务成功且归属自己', zCreate.status === 200 && zCreate.json.data.owner_id === U.zhang, zCreate.json.data);
    const zNewId = zCreate.json.data.id;
    const aOwn2 = await api('GET', '/api/tasks', admin);
    check('管理员默认列表不含张三新建', !titlesOf(aOwn2).includes('张三新建'), titlesOf(aOwn2));
    const aAll2 = await api('GET', '/api/tasks?owner=all', admin);
    check('管理员 ?owner=all 能看到张三新建', titlesOf(aAll2).includes('张三新建'), titlesOf(aAll2));

    const aCreateAll = await api('POST', '/api/tasks?owner=all', admin, { title: '管理员全部模式新建' });
    check('管理员带 ?owner=all 新建仍归自己', aCreateAll.status === 200 && aCreateAll.json.data.owner_id === U.admin, aCreateAll.json.data);
    const aCreateForZhang = await api('POST', `/api/tasks?owner=${U.zhang}`, admin, { title: '管理员代建张三任务' });
    check('管理员 ?owner=<张三> 新建归张三', aCreateForZhang.status === 200 && aCreateForZhang.json.data.owner_id === U.zhang, aCreateForZhang.json.data);
    const zOwn2 = await api('GET', '/api/tasks', zhang);
    check('张三能看到管理员代建的任务', titlesOf(zOwn2).includes('管理员代建张三任务'), titlesOf(zOwn2));

    const liOwn = await api('GET', '/api/tasks', li);
    check('李四只看到自己的任务', JSON.stringify(titlesOf(liOwn)) === JSON.stringify(['李四的任务C']), titlesOf(liOwn));
    const zPatchLi2 = await api('PATCH', `/api/tasks/${zCreate.json.data.id}`, li, { title: '李四篡改' });
    check('李四修改张三任务返回 404', zPatchLi2.status === 404, zPatchLi2.status);

    // ============ C. 子任务 ============
    console.log('\n[C] 子任务');
    const zSubsAdminTask = await api('GET', '/api/tasks/1/subtasks', zhang);
    check('张三读管理员任务的子任务 → 404', zSubsAdminTask.status === 404, zSubsAdminTask.status);
    const zAddSubAdminTask = await api('POST', '/api/tasks/1/subtasks', zhang, { title: '侵入' });
    check('张三给管理员任务加子任务 → 404', zAddSubAdminTask.status === 404, zAddSubAdminTask.status);
    const zPatchAdminSub = await api('PATCH', '/api/subtasks/1', zhang, { title: '被篡改' });
    check('张三改管理员子任务 → 404', zPatchAdminSub.status === 404, zPatchAdminSub.status);
    const zDelAdminSub = await api('DELETE', '/api/subtasks/1', zhang);
    check('张三删管理员子任务 → 404', zDelAdminSub.status === 404, zDelAdminSub.status);

    const aAddSub = await api('POST', '/api/tasks/1/subtasks', admin, { title: '管理员新子任务' });
    check('管理员给自己任务加子任务成功且归属自己', aAddSub.status === 200 && aAddSub.json.data.owner_id === U.admin, aAddSub.json);
    const newSubId = aAddSub.json.data.id;
    const zPatchNewSub = await api('PATCH', `/api/subtasks/${newSubId}`, zhang, { done: true });
    check('张三改不了管理员新建的子任务 → 404', zPatchNewSub.status === 404, zPatchNewSub.status);
    const zDelNewSub = await api('DELETE', `/api/subtasks/${newSubId}`, zhang);
    check('张三删不了管理员新建的子任务 → 404', zDelNewSub.status === 404, zDelNewSub.status);

    const aPatchZSub = await api('PATCH', `/api/subtasks/2?owner=${U.zhang}`, admin, { title: '管理员改的' });
    check('管理员 ?owner=<张三> 可改张三角子任务', aPatchZSub.status === 200 && aPatchZSub.json.data.title === '管理员改的', aPatchZSub.json);
    const zSubsOwn = await api('GET', '/api/tasks/2/subtasks', zhang);
    check('张三看到子任务被管理员更新', zSubsOwn.json.data[0].title === '管理员改的', zSubsOwn.json.data);

    // ============ D. 分类 ============
    console.log('\n[D] 分类');
    const zCats = await api('GET', '/api/categories', zhang);
    check('张三只看到自己的分类（仅学习）', zCats.json.data.length === 1 && zCats.json.data[0].name === '学习', zCats.json.data);

    const zCreateWork = await api('POST', '/api/categories', zhang, { name: '工作', color: '#112233' });
    check('张三可创建与管理员同名的分类「工作」', zCreateWork.status === 200 && zCreateWork.json.data.owner_id === U.zhang, zCreateWork.json);
    const zDupWork = await api('POST', '/api/categories', zhang, { name: '工作', color: '#112233' });
    check('张三重复创建同名分类 → 409', zDupWork.status === 409, { status: zDupWork.status, body: zDupWork.json });

    const aCreateFit = await api('POST', '/api/categories', admin, { name: '健身', color: '#00aa00' });
    check('管理员创建「健身」成功', aCreateFit.status === 200 && aCreateFit.json.data.owner_id === U.admin, aCreateFit.json);

    const zPatchAdminCat = await api('PATCH', '/api/categories/1', zhang, { name: '张三改' });
    check('张三改管理员分类 → 404', zPatchAdminCat.status === 404, zPatchAdminCat.status);
    const zDelAdminCat = await api('DELETE', '/api/categories/1', zhang);
    check('张三删管理员分类 → 404', zDelAdminCat.status === 404, zDelAdminCat.status);

    const aCatsAll = await api('GET', '/api/categories?owner=all', admin);
    const catNames = (aCatsAll.json.data || []).map((c) => c.name);
    check('管理员 ?owner=all 分类按名称去重', new Set(catNames).size === catNames.length && ['学习', '工作', '健身'].every((n) => catNames.includes(n)), catNames);

    const aRenameCat = await api('PATCH', '/api/categories/1', admin, { name: '学习资料' });
    check('管理员改名自己的分类成功', aRenameCat.status === 200 && aRenameCat.json.data.name === '学习资料', aRenameCat.json);
    const aTasksAfterRename = await api('GET', '/api/tasks', admin);
    check('改名后管理员任务分类同步更新', aTasksAfterRename.json.data.find((t) => t.id === 1).category === '学习资料', aTasksAfterRename.json.data);
    const zTasksAfterRename = await api('GET', '/api/tasks', zhang);
    check('管理员改名不影响张三任务的分类', zTasksAfterRename.json.data.find((t) => t.id === 2).category === '学习', zTasksAfterRename.json.data);
    const zCatsAfter = await api('GET', '/api/categories', zhang);
    check('管理员改名不影响张三的分类', zCatsAfter.json.data.map((c) => c.name).sort().join(',') === ['工作', '学习'].sort().join(','), zCatsAfter.json.data);

    // ============ E. 相册与照片 ============
    console.log('\n[E] 相册与照片');
    const zAlbums = await api('GET', '/api/albums', zhang);
    check('张三只看到自己的相册（旅行 1 张）', zAlbums.json.data.length === 1 && zAlbums.json.data[0].name === '旅行' && zAlbums.json.data[0].count === 1, zAlbums.json.data);
    const aAlbums = await api('GET', '/api/albums', admin);
    check('管理员默认只看到自己的相册（旅行 1 张）', aAlbums.json.data.length === 1 && aAlbums.json.data[0].name === '旅行' && aAlbums.json.data[0].count === 1, aAlbums.json.data);
    const aAlbumsAll = await api('GET', '/api/albums?owner=all', admin);
    check('管理员 ?owner=all 相册按名称合并（旅行 2 张）', aAlbumsAll.json.data.length === 1 && aAlbumsAll.json.data[0].name === '旅行' && aAlbumsAll.json.data[0].count === 2, aAlbumsAll.json.data);

    const zPhotos = await api('GET', '/api/photos?album=' + encodeURIComponent('旅行'), zhang);
    check('张三只看到自己相册里的照片', zPhotos.json.data.length === 1 && zPhotos.json.data[0].name === '张三照片.jpg', zPhotos.json.data);
    check('照片列表带签名 URL', !!(zPhotos.json.data[0] && zPhotos.json.data[0].url));
    const aPhotos = await api('GET', '/api/photos?album=' + encodeURIComponent('旅行'), admin);
    check('管理员默认只看到自己的照片', aPhotos.json.data.length === 1 && aPhotos.json.data[0].name === '管理员照片.jpg', aPhotos.json.data);
    const aPhotosAll = await api('GET', '/api/photos?album=' + encodeURIComponent('旅行') + '&owner=all', admin);
    check('管理员 ?owner=all 看到两张旅行照片', aPhotosAll.json.data.length === 2, aPhotosAll.json.data);

    const zUpload = await upload(zhang, '旅行', 'zhang-new.png', PNG);
    check('张三上传照片成功', zUpload.status === 201 && zUpload.json && zUpload.json.data && zUpload.json.data.albumName === '旅行', zUpload.json);
    const zNewPhotoId = zUpload.json.data.id;
    let db = await dump();
    const zNewPhotoRow = db.db.photos.find((p) => p.id === zNewPhotoId);
    check('张三照片写入归属为张三', zNewPhotoRow && zNewPhotoRow.owner_id === U.zhang, zNewPhotoRow);
    check('张三照片挂到自己的同名相册（不是管理员的）', zNewPhotoRow && zNewPhotoRow.album_id === '55555555-5555-4555-8555-555555555552', { album_id: zNewPhotoRow && zNewPhotoRow.album_id });

    const zUploadNewAlbum = await upload(zhang, '张三相册', 'zhang2.png', PNG);
    check('张三上传到新相册成功', zUploadNewAlbum.status === 201, zUploadNewAlbum.json);
    db = await dump();
    const zNewAlbumRow = db.db.albums.find((a) => a.album_name === '张三相册');
    check('新相册归属张三', zNewAlbumRow && zNewAlbumRow.owner_id === U.zhang, zNewAlbumRow);
    const aAlbums2 = await api('GET', '/api/albums', admin);
    check('管理员默认看不到张三的新相册', !aAlbums2.json.data.some((a) => a.name === '张三相册'), aAlbums2.json.data);
    const aZhangAlbums = await api('GET', `/api/albums?owner=${U.zhang}`, admin);
    check('管理员 ?owner=<张三> 看到张三新相册', aZhangAlbums.json.data.some((a) => a.name === '张三相册'), aZhangAlbums.json.data);

    const aCreateDupAlbum = await api('POST', '/api/albums', admin, { album_name: '旅行' });
    check('管理员重复创建自己的同名相册 → 409', aCreateDupAlbum.status === 409, { status: aCreateDupAlbum.status, body: aCreateDupAlbum.json });
    const aCreateWorkAlbum = await api('POST', '/api/albums', admin, { album_name: '工作照' });
    check('管理员创建相册「工作照」成功', aCreateWorkAlbum.status === 200, aCreateWorkAlbum.json);
    const zCreateWorkAlbum = await api('POST', '/api/albums', zhang, { album_name: '工作照' });
    check('张三可创建同名相册「工作照」（不 409）', zCreateWorkAlbum.status === 200 && zCreateWorkAlbum.json.data.id !== aCreateWorkAlbum.json.data.id, zCreateWorkAlbum.json);

    const zPatchAdminPhoto = await api('PATCH', `/api/photos/${ADMIN_PHOTO}`, zhang, { description: '被张三改' });
    check('张三改管理员照片 → 404', zPatchAdminPhoto.status === 404, zPatchAdminPhoto.status);
    const zDelAdminPhoto = await api('DELETE', `/api/photos/${ADMIN_PHOTO}`, zhang);
    check('张三删管理员照片 → 404', zDelAdminPhoto.status === 404, zDelAdminPhoto.status);
    const zSignAdmin = await api('POST', '/api/photos/sign', zhang, { ids: [ADMIN_PHOTO] });
    check('张三刷新管理员照片地址得到空列表', zSignAdmin.status === 200 && zSignAdmin.json.data.length === 0, zSignAdmin.json.data);
    const aSignAll = await api('POST', '/api/photos/sign?owner=all', admin, { ids: [ADMIN_PHOTO, ZHANG_PHOTO] });
    check('管理员 ?owner=all 可刷新全部用户照片地址', aSignAll.status === 200 && aSignAll.json.data.length === 2, aSignAll.json.data);

    const zPatchOwnPhoto = await api('PATCH', `/api/photos/${zNewPhotoId}`, zhang, { description: '张三自己的说明' });
    check('张三可改自己的照片', zPatchOwnPhoto.status === 200 && zPatchOwnPhoto.json.data.description === '张三自己的说明', zPatchOwnPhoto.json);
    const aPatchZPhoto = await api('PATCH', `/api/photos/${zNewPhotoId}?owner=${U.zhang}`, admin, { description: '管理员代改' });
    check('管理员 ?owner=<张三> 可改张三照片', aPatchZPhoto.status === 200 && aPatchZPhoto.json.data.description === '管理员代改', aPatchZPhoto.json);

    const zDelAdminAlbum = await api('DELETE', `/api/albums/${ADMIN_ALBUM}`, zhang);
    check('张三删管理员相册 → 404', zDelAdminAlbum.status === 404, zDelAdminAlbum.status);

    // 相册删除只迁移同一归属人的照片
    const zTempAlbum = await api('POST', '/api/albums', zhang, { album_name: '临时册' });
    const aTempAlbum = await api('POST', '/api/albums', admin, { album_name: '临时册' });
    check('双方各自创建同名相册「临时册」', zTempAlbum.status === 200 && aTempAlbum.status === 200, { z: zTempAlbum.status, a: aTempAlbum.status });
    const zTempUpload = await upload(zhang, '临时册', 'z-temp.png', PNG);
    const aTempUpload = await upload(admin, '临时册', 'a-temp.png', PNG);
    check('双方各自上传照片到「临时册」', zTempUpload.status === 201 && aTempUpload.status === 201, { z: zTempUpload.status, a: aTempUpload.status });
    const aDelOwnTemp = await api('DELETE', `/api/albums/${aTempAlbum.json.data.id}`, admin);
    check('管理员删除自己的「临时册」只迁移 1 张照片', aDelOwnTemp.status === 200 && aDelOwnTemp.json.movedPhotos === 1, aDelOwnTemp.json);
    const zTempPhotos = await api('GET', '/api/photos?album=' + encodeURIComponent('临时册'), zhang);
    check('张三「临时册」里的照片不受影响', zTempPhotos.json.data.length === 1, zTempPhotos.json.data);

    // ============ F. 番茄钟与统计 ============
    console.log('\n[F] 番茄钟与统计');
    const zPomoStats = await api('GET', '/api/pomodoro/stats', zhang);
    check('张三番茄钟统计只算自己（total=1, 50 分钟）', zPomoStats.json.data.total === 1 && zPomoStats.json.data.minutesTotal === 50, zPomoStats.json.data);
    const aPomoStats = await api('GET', '/api/pomodoro/stats', admin);
    check('管理员番茄钟统计只算自己（total=1, 25 分钟）', aPomoStats.json.data.total === 1 && aPomoStats.json.data.minutesTotal === 25, aPomoStats.json.data);
    const aPomoAll = await api('GET', '/api/pomodoro/stats?owner=all', admin);
    check('管理员 ?owner=all 番茄钟合计（total=2, 75 分钟）', aPomoAll.json.data.total === 2 && aPomoAll.json.data.minutesTotal === 75, aPomoAll.json.data);

    const zPomoAdminTask = await api('POST', '/api/pomodoro', zhang, { taskId: 1, duration: 25 });
    check('张三把专注记录挂到管理员任务 → 404', zPomoAdminTask.status === 404, zPomoAdminTask.status);
    const zPomoOwnTask = await api('POST', '/api/pomodoro', zhang, { taskId: 2, duration: 30 });
    check('张三给自己的任务记番茄钟成功且归属自己', zPomoOwnTask.status === 200 && zPomoOwnTask.json.data.owner_id === U.zhang, zPomoOwnTask.json);

    const zHeat = await api('GET', '/api/stats/heatmap', zhang);
    const liHeat = await api('GET', '/api/stats/heatmap', li);
    const aHeat = await api('GET', '/api/stats/heatmap', admin);
    check('张三热力图不含李四的完成记录', zHeat.json.data.total === 0, zHeat.json.data);
    check('李四热力图含自己的完成记录（total=1）', liHeat.json.data.total === 1, liHeat.json.data);
    check('管理员热力图不含李四的完成记录', aHeat.json.data.total === 0, aHeat.json.data);
    const aHeatAll = await api('GET', '/api/stats/heatmap?owner=all', admin);
    check('管理员 ?owner=all 热力图含全部完成（total=1）', aHeatAll.json.data.total === 1, aHeatAll.json.data);

    const zTasksNow = await api('GET', '/api/tasks', zhang);
    const aTasksNow = await api('GET', '/api/tasks', admin);
    const aAllTasksNow = await api('GET', '/api/tasks?owner=all', admin);
    const zOverview = await api('GET', '/api/stats/overview', zhang);
    check('张三概览总数等于自己的任务数', zOverview.json.data.total === zTasksNow.json.data.length, { ov: zOverview.json.data.total, own: zTasksNow.json.data.length });
    const aOverviewAll = await api('GET', '/api/stats/overview?owner=all', admin);
    check('管理员 ?owner=all 概览总数等于全部任务数', aOverviewAll.json.data.total === aAllTasksNow.json.data.length, { ov: aOverviewAll.json.data.total, all: aAllTasksNow.json.data.length });
    check('管理员默认概览等于自己的任务数', (await api('GET', '/api/stats/overview', admin)).json.data.total === aTasksNow.json.data.length);

    // ============ G. 导出与导入 ============
    console.log('\n[G] 导出与导入');
    const zExport = await api('GET', '/api/export?format=json', zhang);
    const zExportTitles = (zExport.json.tasks || []).map((t) => t.title);
    check('张三导出只含自己的任务', !zExportTitles.includes('管理员的任务A') && zExportTitles.includes('张三的任务B'), zExportTitles);
    check('张三导出子任务只含自己的', (zExport.json.subtasks || []).every((s) => s.owner_id === U.zhang), (zExport.json.subtasks || []).length);
    const aExportAll = await api('GET', '/api/export?format=json&owner=all', admin);
    check('管理员 ?owner=all 导出含全部用户任务', (aExportAll.json.tasks || []).length === aAllTasksNow.json.data.length, (aExportAll.json.tasks || []).length);

    const aCreateImportProbe = await api('POST', '/api/tasks', admin, { title: '导入任务X' });
    check('管理员先创建同名「导入任务X」', aCreateImportProbe.status === 200);
    const zImport1 = await api('POST', '/api/import', zhang, { tasks: [{ title: '导入任务X', priority: '高' }] });
    check('张三导入同名任务不受管理员已有数据影响（inserted=1）', zImport1.json && zImport1.json.data && zImport1.json.data.inserted === 1, zImport1.json);
    const zImport2 = await api('POST', '/api/import', zhang, { tasks: [{ title: '导入任务X', priority: '高' }] });
    check('张三再次导入同一条被自己范围判重（skipped=1）', zImport2.json && zImport2.json.data && zImport2.json.data.skipped === 1 && zImport2.json.data.inserted === 0, zImport2.json);
    db = await dump();
    const importedRows = db.db.tasks.filter((t) => t.title === '导入任务X');
    check('两条同名导入任务分别归管理员和张三', importedRows.length === 2 && importedRows.some((t) => t.owner_id === U.admin) && importedRows.some((t) => t.owner_id === U.zhang), importedRows.map((t) => ({ owner: t.owner_id, id: t.id })));

    // ============ H. 身体数据 ============
    console.log('\n[H] 身体数据');
    const zBody = await api('GET', '/api/body-measurements', zhang);
    check('张三只看到自己的身体记录', zBody.json.data.length === 1 && zBody.json.data[0].notes === '张三记录', zBody.json.data);
    const aBodyAll = await api('GET', '/api/body-measurements?owner=all', admin);
    check('管理员 ?owner=all 看到全部身体记录', aBodyAll.json.data.length === 2, aBodyAll.json.data.length);
    const zGetAdminBody = await api('GET', `/api/body-measurements/${ADMIN_BODY}`, zhang);
    check('张三读管理员身体记录 → 404', zGetAdminBody.status === 404, zGetAdminBody.status);
    const zPatchAdminBody = await api('PATCH', `/api/body-measurements/${ADMIN_BODY}`, zhang, { weight_kg: 99 });
    check('张三改管理员身体记录 → 404', zPatchAdminBody.status === 404, zPatchAdminBody.status);
    const zDelAdminBody = await api('DELETE', `/api/body-measurements/${ADMIN_BODY}`, zhang);
    check('张三删管理员身体记录 → 404', zDelAdminBody.status === 404, zDelAdminBody.status);
    const zGetOwnerBody = await api('GET', `/api/body-measurements/${ZHANG_BODY}`, zhang);
    check('张三读自己的身体记录成功', zGetOwnerBody.status === 200 && zGetOwnerBody.json.data.notes === '张三记录', zGetOwnerBody.status);

    const zNewBody = await api('POST', '/api/body-measurements', zhang, { measured_at: new Date().toISOString(), weight_kg: 59.5, notes: '张三新增' });
    check('张三新增身体记录成功且归属自己', zNewBody.status === 200 && zNewBody.json.data.owner_id === U.zhang, zNewBody.json);
    const aBodyDefault = await api('GET', '/api/body-measurements', admin);
    check('管理员默认列表不含张三新增记录', aBodyDefault.json.data.every((r) => r.notes !== '张三新增'), aBodyDefault.json.data.map((r) => r.notes));
    const zBodyCsv = await api('GET', '/api/body-measurements/export.csv', zhang);
    check('张三导出的 CSV 不含管理员记录', zBodyCsv.status === 200 && zBodyCsv.text.includes('张三记录') && !zBodyCsv.text.includes('管理员记录'), zBodyCsv.text.slice(0, 200));

    // ============ I. 用户设置 / 页面背景 ============
    console.log('\n[I] 用户设置与背景');
    const zBgAdminPhoto = await api('PUT', '/api/user-settings', zhang, { background: { photoId: ADMIN_PHOTO } });
    check('张三把背景设成管理员照片 → 404', zBgAdminPhoto.status === 404 && zBgAdminPhoto.json.code === 'PHOTO_NOT_FOUND', zBgAdminPhoto.json);

    const zBgOwn = await api('PUT', '/api/user-settings', zhang, { background: { photoId: ZHANG_PHOTO } });
    check('张三把背景设成自己的照片成功', zBgOwn.status === 200 && zBgOwn.json.data.background && zBgOwn.json.data.background.photoId === ZHANG_PHOTO, zBgOwn.json);
    const zBgGet = await api('GET', '/api/user-settings', zhang);
    check('张三读取自己的背景正确且带签名地址', zBgGet.json.data.background && zBgGet.json.data.background.photoId === ZHANG_PHOTO && !!zBgGet.json.data.background.url, zBgGet.json);

    const aBgGet = await api('GET', '/api/user-settings', admin);
    check('管理员背景设置独立（未被张三影响）', !aBgGet.json.data.background, aBgGet.json);
    const aBgZhangPhoto = await api('PUT', '/api/user-settings', admin, { background: { photoId: ZHANG_PHOTO } });
    check('管理员也不能把背景设成张三的照片 → 404', aBgZhangPhoto.status === 404, aBgZhangPhoto.status);
    const aBgOwn = await api('PUT', '/api/user-settings', admin, { background: { photoId: ADMIN_PHOTO } });
    check('管理员把背景设成自己的照片成功', aBgOwn.status === 200 && aBgOwn.json.data.background && aBgOwn.json.data.background.photoId === ADMIN_PHOTO, aBgOwn.json);
    const zBgAfterAdmin = await api('GET', '/api/user-settings', zhang);
    check('管理员改背景不影响张三', zBgAfterAdmin.json.data.background.photoId === ZHANG_PHOTO, zBgAfterAdmin.json.data.background);

    db = await dump();
    const zhangSettingsRow = db.db.user_settings.find((s) => s.user_key === U.zhang);
    check('user_settings 中张三的设置单独成行（user_key=张三 roster id）', !!zhangSettingsRow && zhangSettingsRow.user_key === U.zhang, db.db.user_settings.map((s) => s.user_key));

    const zClearBg = await api('DELETE', '/api/user-settings/background', zhang);
    check('张三清空背景成功', zClearBg.status === 200 && !zClearBg.json.data.background, zClearBg.json);
    const aBgStill = await api('GET', '/api/user-settings', admin);
    check('张三清空背景不影响管理员', aBgStill.json.data.background && aBgStill.json.data.background.photoId === ADMIN_PHOTO, aBgStill.json);

    // ============ J. meta / 管理员接口权限 ============
    console.log('\n[J] meta 与管理员接口权限');
    const zMeta = await api('GET', '/api/meta', zhang);
    check('/api/meta 返回张三范围 own', zMeta.json.dataScope && zMeta.json.dataScope.mode === 'own' && zMeta.json.dataScope.enabled === true, zMeta.json.dataScope);
    check('/api/meta features.ownerIsolation=true', zMeta.json.features && zMeta.json.features.ownerIsolation === true, zMeta.json.features);
    const aMetaAll = await api('GET', '/api/meta?owner=all', admin);
    check('/api/meta 管理员 ?owner=all 返回 all', aMetaAll.json.dataScope && aMetaAll.json.dataScope.mode === 'all', aMetaAll.json.dataScope);
    check('管理员 ?owner=all meta counts.total 等于全部任务数', aMetaAll.json.counts.total === (await api('GET', '/api/tasks?owner=all', admin)).json.data.length, aMetaAll.json.counts);
    const zMetaAll = await api('GET', '/api/meta?owner=all', zhang);
    check('张三 ?owner=all meta 仍为 own', zMetaAll.json.dataScope.mode === 'own', zMetaAll.json.dataScope);

    const zAdminUsers = await api('GET', '/api/admin/users', zhang);
    check('普通用户访问 /api/admin/users → 403', zAdminUsers.status === 403 && zAdminUsers.json.code === 'ADMIN_REQUIRED', zAdminUsers.status);
    const zAdminVisits = await api('GET', '/api/admin/visits', zhang);
    check('普通用户访问 /api/admin/visits → 403', zAdminVisits.status === 403, zAdminVisits.status);
    const zAdminPage = await req('GET', APP + '/admin/users', { cookie: zhang });
    check('普通用户访问 /admin/users 页面 → 403', zAdminPage.status === 403, zAdminPage.status);
    const aAdminUsers = await api('GET', '/api/admin/users', admin);
    check('管理员访问 /api/admin/users 成功（3 人）', aAdminUsers.status === 200 && aAdminUsers.json.data.items.length === 3, aAdminUsers.status);

    // ============ K. 退出登录 ============
    console.log('\n[K] 退出登录与无效范围');
    const zLogout = await api('POST', '/api/logout', zhang);
    check('退出登录返回成功', zLogout.status === 200);
    // 退出登录：服务端下发清除 cookie 的指令；之后不带 cookie 访问应 401
    // （会话令牌是无状态签名，服务端不维护黑名单，旧令牌本身在有效期内仍可通过校验——沿用原设计）
    const cleared = typeof zLogout.headers.getSetCookie === 'function'
      && zLogout.headers.getSetCookie().some((s) => /tm_session=;\s*Max-Age=0/.test(s));
    check('退出登录下发清除 cookie 的指令', cleared);
    const afterLogout = await api('GET', '/api/tasks', '');
    check('退出后（无 cookie）访问 /api/tasks → 401', afterLogout.status === 401, afterLogout.status);

    const aInvalidScope = await api('GET', '/api/tasks?owner=not-a-uuid', admin);
    check('管理员传非法 owner 参数回退为只看自己', titlesOf(aInvalidScope).length > 0 && !titlesOf(aInvalidScope).includes('张三的任务B'), titlesOf(aInvalidScope));

    // ============ 结束 ============
    console.log(`\n===== 测试结果：通过 ${passed} 项，失败 ${failures.length} 项 =====`);
    if (failures.length) {
      failures.forEach((f) => console.log('  ✗ ' + f));
      process.exitCode = 1;
    }
  } finally {
    try { server.kill(); } catch (_) {}
    try { mock.kill(); } catch (_) {}
    await new Promise((r) => setTimeout(r, 150));
  }
}

main().catch((err) => {
  console.error('\n测试执行异常：', err && err.stack || err);
  process.exitCode = 1;
});
