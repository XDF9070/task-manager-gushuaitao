/* ============================================================
   伴学空间（学习晒图 / 树洞对讲机）后端接口验收
   ------------------------------------------------------------
   覆盖：
     · 未登录访问被拦截（401）
     · GET /api/buddy/feed：真实读取、按时间倒序、liked/mine 按当前用户计算、
       响应不泄露 author_id / image_path / service_role
     · POST /api/buddy/posts：标题必填、标签兜底、图片 data URL 校验（魔数/MIME/大小）、
       私有桶上传、限流
     · POST /api/buddy/posts/:id/like：点赞 / 取消切换、计数、幂等唯一约束
     · POST /api/buddy/posts/:id/comments：空内容拦截、截断、限流
     · POST /api/buddy/vents：默认匿名（绝不带出真实姓名）、标签兜底、限流
     · DELETE 权限：只能删自己的（作者本人 / 管理员例外），帖子删除级联清理点赞评论与存储对象
     · 未执行 migration-v11 时：feed 返回 ready:false + 迁移文件名，写接口 503 NO_BUDDY_MIGRATION
   运行：node scripts/test-buddy-api.js
   ============================================================ */
'use strict';

const { spawn } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MOCK_PORT = Number(process.env.TEST_MOCK_PORT || 3325);
const APP_PORT = Number(process.env.TEST_APP_PORT || 3460);
const APP2_PORT = Number(process.env.TEST_APP2_PORT || 3461);
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const APP = `http://127.0.0.1:${APP_PORT}`;
const APP2 = `http://127.0.0.1:${APP2_PORT}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log('  PASS  ' + name); }
  else {
    failures.push(name + (detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''));
    console.log('  FAIL  ' + name + (detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''));
  }
}

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_DATA_URL = 'data:image/png;base64,' + TINY_PNG_B64;
const TINY_JPEG_B64 = '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAA/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwA/8A//2Q==';

function cookieFrom(res) {
  const list = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie') || ''];
  const raw = list.join(';');
  const m = /(?:^|;\s*)tm_session=([^;]+)/.exec(raw);
  return m ? 'tm_session=' + m[1] : '';
}

async function req(method, url, opts) {
  opts = opts || {};
  const headers = {};
  if (opts.cookie) headers.Cookie = opts.cookie;
  let body;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(url, { method, headers, body });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { status: res.status, headers: res.headers, text, json };
}

const api = (method, p, cookie, body) => req(method, APP + p, { cookie, body });
const api2 = (method, p, cookie, body) => req(method, APP2 + p, { cookie, body });

async function login(base, name, entry) {
  const r = await req('POST', base + '/api/login', { body: { name, entry, password: 'test1234' } });
  if (r.status !== 200) throw new Error(`登录失败 ${name}: ${r.status} ${r.text}`);
  return cookieFrom(r);
}

async function waitReady(url, tries = 100) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return true;
    } catch (_) {}
    await sleep(200);
  }
  return false;
}

async function dump() {
  const r = await fetch(MOCK + '/__dump');
  return r.json();
}

function startApp(port, mockPort, extraEnv) {
  const appEnv = Object.assign({}, process.env, {
    PORT: String(port), VERCEL: '1', NODE_ENV: 'test', TRUST_PROXY: 'false',
    SUPABASE_URL: `http://127.0.0.1:${mockPort}`, SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
    SUPABASE_ANON_KEY: 'test-anon-key',
    SESSION_SECRET: 'test-session-secret-0123456789', SITE_PASSWORD: 'test1234',
    VISITOR_AUTH_ENABLED: '1', ADMIN_VISITOR_NAMES: '顾帅涛',
    AI_API_KEY: '', DEEPSEEK_API_KEY: ''
  }, extraEnv || {});
  return spawn(process.execPath, [path.join(ROOT, 'main.js')], {
    cwd: ROOT, env: appEnv, stdio: ['ignore', 'pipe', 'pipe']
  });
}

async function main() {
  const log = [];
  const mock = spawn(process.execPath, [path.join(__dirname, 'owner-mock.js')], {
    cwd: ROOT, env: Object.assign({}, process.env, { MOCK_PORT: String(MOCK_PORT) }), stdio: ['ignore', 'pipe', 'pipe']
  });
  mock.stderr.on('data', (d) => log.push('[mock] ' + d.toString().trim()));

  const server = startApp(APP_PORT, MOCK_PORT);
  const server2 = startApp(APP2_PORT, MOCK_PORT);
  server.stderr.on('data', (d) => log.push('[app] ' + d.toString().trim()));
  server2.stderr.on('data', (d) => log.push('[app2] ' + d.toString().trim()));

  try {
    const ok = (await waitReady(MOCK + '/__dump')) && (await waitReady(APP + '/api/auth/status')) && (await waitReady(APP2 + '/api/auth/status'));
    if (!ok) { console.error('服务启动失败\n' + log.join('\n')); throw new Error('startup'); }

    const admin = await login(APP, '顾帅涛', 'admin');
    const zhang = await login(APP, '张三', 'student');
    const li = await login(APP, '李四', 'student');
    const seed = await dump();
    const U = seed.users;
    const P1 = '88888888-8888-4888-8888-888888888881';
    const P2 = '88888888-8888-4888-8888-888888888882';
    const MISSING = '11111111-1111-4111-8111-111111111999';

    // ---------- 1. 未登录 ----------
    console.log('\n[1] 未登录拦截');
    const anon = await api('GET', '/api/buddy/feed');
    check('未登录访问 /api/buddy/feed 返回 401', anon.status === 401 && anon.json && anon.json.success === false, anon.json);

    // ---------- 2. feed 读取与字段整形 ----------
    console.log('\n[2] GET /api/buddy/feed');
    const fz = await api('GET', '/api/buddy/feed', zhang);
    check('张三读取 feed 成功且 ready=true', fz.status === 200 && fz.json.success === true && fz.json.ready === true, fz.json);
    const p1z = (fz.json.posts || []).find((p) => p.id === P1);
    const p2z = (fz.json.posts || []).find((p) => p.id === P2);
    check('晒图按创建时间倒序（2 条种子，高数帖在前）',
      fz.json.posts.length === 2 && fz.json.posts[0].id === P1 && fz.json.posts[1].id === P2, fz.json.posts.map((p) => p.id));
    check('晒图字段完整：标题/作者/标签/tone/点赞数/评论',
      p1z && p1z.title === '高数第三章错题本整理完毕，终于把级数捋顺了' && p1z.author === '张三' &&
      p1z.tag === '高等数学' && p1z.tone === 'math' && p1z.likes === 2 && p1z.liked === false &&
      p1z.mine === true && p1z.comments.length === 2 && p1z.comments[0].who === '李四' &&
      p1z.comments[0].mine === false && p1z.comments[1].who === '顾帅涛' && p1z.comments[1].mine === false, p1z);
    check('他人的帖子 mine=false，liked 按当前用户计算（张三未赞 P2）',
      p2z && p2z.mine === false && p2z.liked === false && p2z.likes === 0 && p2z.comments.length === 0, p2z);
    check('响应不泄露内部字段（author_id / image_path / owner_id / service_role）',
      !('author_id' in p1z) && !('image_path' in p1z) && !('owner_id' in p1z) &&
      JSON.stringify(fz.json).indexOf('author_id') < 0 && JSON.stringify(fz.json).indexOf('image_path') < 0 &&
      JSON.stringify(fz.json).indexOf('test-service-role') < 0);
    const vz = fz.json.vents || [];
    check('树洞按时间倒序返回 3 条，自己的带 mine=true',
      vz.length === 3 && vz[0].tag === '焦虑' && vz[0].mine === true && vz[0].name === '匿名 · 夜猫子' &&
      vz[2].tag === '日常' && vz[2].mine === false && !('author_id' in vz[0]) && !('content' in vz[0]), vz);
    const fa = await api('GET', '/api/buddy/feed', admin);
    const p1a = (fa.json.posts || []).find((p) => p.id === P1);
    const ventDaily = (fa.json.vents || []).find((v) => v.tag === '日常');
    const ownComment = p1a && p1a.comments && p1a.comments.find((c) => c.who === '顾帅涛');
    check('管理员视角：已赞的帖子 liked=true，自己的评论与树洞 mine=true',
      p1a && p1a.liked === true && p1a.likes === 2 && p1a.mine === false &&
      ownComment && ownComment.mine === true && ventDaily && ventDaily.mine === true, { p1a, ventDaily });

    // ---------- 3. 发布晒图 + 校验 + 限流 ----------
    console.log('\n[3] POST /api/buddy/posts');
    const badTitle = await api('POST', '/api/buddy/posts', zhang, { title: '   ', tag: '数据结构' });
    check('空标题发布被拦截（400 INVALID_TITLE）', badTitle.status === 400 && badTitle.json.code === 'INVALID_TITLE', badTitle.json);

    const beforePosts = (await dump()).db.buddy_posts.length;
    const created = await api('POST', '/api/buddy/posts', zhang, { title: '搞定数据结构实验报告', tag: '数据结构' });
    const cp = created.json && created.json.data;
    const d3 = await dump();
    check('发布纯文字晒图成功并入库',
      created.status === 201 && cp && cp.id && cp.title === '搞定数据结构实验报告' && cp.tag === '数据结构' &&
      cp.tone === 'code' && cp.author === '张三' && cp.mine === true && cp.likes === 0 && cp.image === null &&
      d3.db.buddy_posts.length === beforePosts + 1 &&
      d3.db.buddy_posts.some((r) => r.id === cp.id && r.author_id === U.zhang && r.image_path === null), { cp, posts: d3.db.buddy_posts.length });
    const lastPost = await api('POST', '/api/buddy/posts', zhang, { title: '连点第二条', tag: '自习打卡' });
    check('同一用户 3 秒内连续发布被限流（429 TOO_FAST）', lastPost.status === 429 && lastPost.json.code === 'TOO_FAST', lastPost.json);

    const badType = await api('POST', '/api/buddy/posts', li, { title: '带图', tag: '自习打卡', image: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' });
    check('图片类型不在白名单（GIF）被拒绝（415 UNSUPPORTED_TYPE）', badType.status === 415 && badType.json.code === 'UNSUPPORTED_TYPE', badType.json);
    const mismatch = await api('POST', '/api/buddy/posts', li, { title: '带图', tag: '自习打卡', image: 'data:image/png;base64,' + TINY_JPEG_B64 });
    check('声明 PNG 但内容为 JPEG 被拒绝（415 INVALID_IMAGE）', mismatch.status === 415 && mismatch.json.code === 'INVALID_IMAGE', mismatch.json);

    const withImg = await api('POST', '/api/buddy/posts', li, { title: '图书馆刷题打卡', tag: '不存在的标签', image: PNG_DATA_URL });
    const ip = withImg.json && withImg.json.data;
    const d3b = await dump();
    const imgRow = ip && d3b.db.buddy_posts.find((r) => r.id === ip.id);
    check('带图发布成功：非法标签兜底「日常记录」，图片存私有桶 buddy，返回签名地址且不泄露路径',
      withImg.status === 201 && ip && ip.tag === '日常记录' && ip.tone === 'daily' &&
      typeof ip.image === 'string' && ip.image.indexOf('/object/sign/buddy/') >= 0 &&
      !('image_path' in ip) && imgRow && imgRow.image_path && imgRow.image_path.indexOf(U.li + '/p-') === 0 &&
      /\.png$/.test(imgRow.image_path) && imgRow.image_size > 0 &&
      d3b.storageKeys.some((k) => k === 'buddy/' + imgRow.image_path), { ip, imgRow, keys: d3b.storageKeys });
    const imgFile = imgRow ? await req('GET', MOCK + d3b.storageKeys.find((k) => k === 'buddy/' + imgRow.image_path).replace(/^buddy\//, '/storage/v1/object/sign/buddy/') + '?token=mock') : null;
    check('上传的图片对象可从 mock 存储回读', imgFile && imgFile.status === 200 && imgFile.text.length > 20, imgFile && imgFile.status);
    const feedWithImg = await api('GET', '/api/buddy/feed', zhang);
    const imgPost = (feedWithImg.json.posts || []).find((p) => p.id === ip.id);
    check('feed 中带图帖子 image 字段为签名 URL（非空）', imgPost && typeof imgPost.image === 'string' && imgPost.image.indexOf('/object/sign/buddy/') >= 0, imgPost);
    const liSecond = await api('POST', '/api/buddy/posts', li, { title: '太快了', tag: '自习打卡' });
    check('带图发布后立即再发被限流（429）', liSecond.status === 429, liSecond.json);

    // ---------- 4. 点赞切换 ----------
    console.log('\n[4] POST /api/buddy/posts/:id/like');
    const like1 = await api('POST', `/api/buddy/posts/${P1}/like`, zhang);
    const like2 = await api('POST', `/api/buddy/posts/${P1}/like`, zhang);
    const like3 = await api('POST', `/api/buddy/posts/${P1}/like`, zhang);
    check('张三首次点赞：liked=true，2 → 3', like1.status === 200 && like1.json.liked === true && like1.json.likes === 3, like1.json);
    check('再次点击取消：liked=false，3 → 2', like2.status === 200 && like2.json.liked === false && like2.json.likes === 2, like2.json);
    check('第三次恢复点赞：liked=true，2 → 3', like3.status === 200 && like3.json.liked === true && like3.json.likes === 3, like3.json);
    const d4 = await dump();
    const likesP1 = d4.db.buddy_post_likes.filter((l) => l.post_id === P1);
    check('点赞表无重复记录（同一用户对同一帖子仅 1 行）',
      likesP1.length === 3 && new Set(likesP1.map((l) => l.user_id)).size === 3 && likesP1.some((l) => l.user_id === U.zhang), likesP1);
    const likeMissing = await api('POST', `/api/buddy/posts/${MISSING}/like`, zhang);
    const likeBadId = await api('POST', '/api/buddy/posts/not-a-uuid/like', zhang);
    check('对不存在/非法 id 的帖子点赞返回 404', likeMissing.status === 404 && likeBadId.status === 404, { a: likeMissing.json, b: likeBadId.json });

    // ---------- 5. 评论 ----------
    console.log('\n[5] POST /api/buddy/posts/:id/comments');
    const cEmpty = await api('POST', `/api/buddy/posts/${P2}/comments`, zhang, { content: '   ' });
    check('空评论被拦截（400 EMPTY_COMMENT）', cEmpty.status === 400 && cEmpty.json.code === 'EMPTY_COMMENT', cEmpty.json);
    const longText = '评'.repeat(100);
    const c1 = await api('POST', `/api/buddy/posts/${P2}/comments`, zhang, { content: longText });
    check('评论成功入库，超长内容截断到 80 字，返回 mine=true',
      c1.status === 201 && c1.json.data && c1.json.data.mine === true && c1.json.data.who === '张三' &&
      Array.from(c1.json.data.text).length === 80 && c1.json.data.text === '评'.repeat(80), c1.json);
    const cFast = await api('POST', `/api/buddy/posts/${P2}/comments`, zhang, { content: '连点第二条' });
    check('800ms 内连续评论被限流（429）', cFast.status === 429, cFast.json);
    await sleep(900);
    const cMissing = await api('POST', `/api/buddy/posts/${MISSING}/comments`, zhang, { content: 'hello' });
    check('评论不存在的帖子返回 404', cMissing.status === 404, cMissing.json);
    const d5 = await dump();
    check('评论写入数据库且绑定正确帖子', d5.db.buddy_post_comments.some((c) => c.post_id === P2 && c.author_id === U.zhang && c.content === '评'.repeat(80)), d5.db.buddy_post_comments.length);

    // ---------- 6. 树洞 ----------
    console.log('\n[6] POST /api/buddy/vents');
    const vEmpty = await api('POST', '/api/buddy/vents', zhang, { text: '  ', tag: '焦虑' });
    check('空树洞内容被拦截（400 EMPTY_VENT）', vEmpty.status === 400 && vEmpty.json.code === 'EMPTY_VENT', vEmpty.json);
    const beforeVents = (await dump()).db.buddy_vents.length;
    const v1 = await api('POST', '/api/buddy/vents', zhang, { text: '今天高数作业终于写完了，来树洞打个卡！', tag: '打气' });
    const vd = v1.json && v1.json.data;
    const d6 = await dump();
    const vRow = vd && d6.db.buddy_vents.find((r) => r.id === vd.id);
    check('不填昵称投递树洞：默认「匿名同学」，不暴露真实姓名',
      v1.status === 201 && vd && vd.name === '匿名同学' && vd.tag === '打气' && vd.mine === true &&
      vd.text === '今天高数作业终于写完了，来树洞打个卡！' && vRow && vRow.nick === '匿名同学' &&
      vRow.author_id === U.zhang && vRow.content.indexOf('张三') < 0 && d6.db.buddy_vents.length === beforeVents + 1, { vd, vRow });
    const vFast = await api('POST', '/api/buddy/vents', zhang, { text: '连点第二条', tag: '日常' });
    check('1.5 秒内连续投递被限流（429）', vFast.status === 429, vFast.json);
    await sleep(1600);
    const v2 = await api('POST', '/api/buddy/vents', zhang, { text: '标签不对也要兜底', tag: '乱写', nick: '<i>坏昵称</i>' });
    check('非法标签兜底「日常」，昵称按纯文本原样保存（由前端安全渲染）',
      v2.status === 201 && v2.json.data.tag === '日常' && v2.json.data.name === '<i>坏昵称</i>', v2.json);
    await sleep(1600);
    const v3 = await api('POST', '/api/buddy/vents', zhang, { text: '今天心情不错，来树洞记录一下。', tag: '开心' });
    check('新增心情标签「开心」可正常投递并原样保存',
      v3.status === 201 && v3.json.data.tag === '开心' && v3.json.data.name === '匿名同学' && v3.json.data.mine === true, v3.json);
    const v4tags = ['难过', '疲惫', '迷茫', '吐槽', '感谢', '平静', '充实', '期待', '孤独', '无聊', '崩溃'];
    let allNewTagsOk = true;
    for (let i = 0; i < v4tags.length; i++) {
      await sleep(1600);
      const r = await api('POST', '/api/buddy/vents', li, { text: '测试新标签' + v4tags[i], tag: v4tags[i] });
      if (r.status !== 201 || !r.json.data || r.json.data.tag !== v4tags[i]) { allNewTagsOk = false; break; }
    }
    check('其余新增标签（难过/疲惫/迷茫/吐槽/感谢/平静/充实/期待/孤独/无聊/崩溃）均可正常投递，不再被兜底成「日常」', allNewTagsOk, v4tags);

    // ---------- 7. 删除权限与级联 ----------
    console.log('\n[7] DELETE 权限 / 级联清理');
    const delPostByOther = await api('DELETE', `/api/buddy/posts/${P1}`, li);
    check('李四删除张三的晒图被拒绝（403 FORBIDDEN）', delPostByOther.status === 403 && delPostByOther.json.code === 'FORBIDDEN', delPostByOther.json);
    const delVentByOther = await api('DELETE', `/api/buddy/vents/${vd.id}`, li);
    check('李四删除张三的树洞被拒绝（403 FORBIDDEN）', delVentByOther.status === 403 && delVentByOther.json.code === 'FORBIDDEN', delVentByOther.json);
    const delVentBad = await api('DELETE', '/api/buddy/vents/not-a-uuid', zhang);
    check('删除非法 id 的树洞返回 404', delVentBad.status === 404, delVentBad.json);

    const delOwnPost = await api('DELETE', `/api/buddy/posts/${P1}`, zhang);
    const d7 = await dump();
    check('张三删除自己的晒图成功，并级联清掉点赞与评论',
      delOwnPost.status === 200 && delOwnPost.json.success === true &&
      !d7.db.buddy_posts.some((p) => p.id === P1) &&
      !d7.db.buddy_post_likes.some((l) => l.post_id === P1) &&
      !d7.db.buddy_post_comments.some((c) => c.post_id === P1), {
        status: delOwnPost.status, posts: d7.db.buddy_posts.length,
        likes: d7.db.buddy_post_likes.filter((l) => l.post_id === P1).length,
        comments: d7.db.buddy_post_comments.filter((c) => c.post_id === P1).length
      });
    const delPostAgain = await api('DELETE', `/api/buddy/posts/${P1}`, zhang);
    check('重复删除同一帖子返回 404', delPostAgain.status === 404, delPostAgain.json);

    const delImgByOther = await api('DELETE', `/api/buddy/posts/${ip.id}`, zhang);
    check('张三删除李四的带图晒图被拒绝（403）', delImgByOther.status === 403, delImgByOther.json);
    const delImgOwn = await api('DELETE', `/api/buddy/posts/${ip.id}`, li);
    const d7b = await dump();
    check('李四删除自己的带图晒图：帖子移除且 Storage 对象一并删除',
      delImgOwn.status === 200 && delImgOwn.json.storageDeleted === true &&
      !d7b.db.buddy_posts.some((p) => p.id === ip.id) &&
      !d7b.storageKeys.some((k) => k === 'buddy/' + imgRow.image_path), { resp: delImgOwn.json, keys: d7b.storageKeys });

    // 管理员可删任意帖子
    await sleep(3100);
    const zPost = await api('POST', '/api/buddy/posts', zhang, { title: '等管理员来删我', tag: '自习打卡' });
    const zPostId = zPost.json && zPost.json.data && zPost.json.data.id;
    const delByAdmin = await api('DELETE', `/api/buddy/posts/${zPostId}`, admin);
    check('管理员可以删除其他同学的晒图', zPost.status === 201 && delByAdmin.status === 200 && delByAdmin.json.success === true, { zPost: zPost.json, delByAdmin: delByAdmin.json });

    const vAdminDel = await api('DELETE', `/api/buddy/vents/${vd.id}`, admin);
    const d7c = await dump();
    check('管理员可以删除同学的树洞，记录从库中移除', vAdminDel.status === 200 && !d7c.db.buddy_vents.some((v) => v.id === vd.id), vAdminDel.json);
    const vOwnDel = await api('DELETE', `/api/buddy/vents/${v2.json.data.id}`, zhang);
    check('作者删除自己的树洞成功', vOwnDel.status === 200 && !(await dump()).db.buddy_vents.some((v) => v.id === v2.json.data.id), vOwnDel.json);

    // ---------- 8. 未迁移降级状态 ----------
    console.log('\n[8] 未执行 migration-v11 时的降级');
    await fetch(MOCK + '/__hide-buddy?on=1', { method: 'POST' });
    const zhang2 = await login(APP2, '张三', 'student');
    const nf = await api2('GET', '/api/buddy/feed', zhang2);
    check('feed 返回 200 + ready:false + NO_BUDDY_MIGRATION + 迁移文件名',
      nf.status === 200 && nf.json.success === true && nf.json.ready === false &&
      nf.json.code === 'NO_BUDDY_MIGRATION' && nf.json.migration === 'supabase/migration-v11-buddy-space.sql' &&
      Array.isArray(nf.json.posts) && nf.json.posts.length === 0 && nf.json.vents.length === 0, nf.json);
    const nfPost = await api2('POST', '/api/buddy/posts', zhang2, { title: '未迁移', tag: '自习打卡' });
    const nfVent = await api2('POST', '/api/buddy/vents', zhang2, { text: '未迁移', tag: '日常' });
    check('未迁移时写接口返回 503 NO_BUDDY_MIGRATION',
      nfPost.status === 503 && nfPost.json.code === 'NO_BUDDY_MIGRATION' &&
      nfVent.status === 503 && nfVent.json.code === 'NO_BUDDY_MIGRATION' &&
      nfPost.json.message.indexOf('migration-v11-buddy-space.sql') >= 0, { post: nfPost.json, vent: nfVent.json });
    await fetch(MOCK + '/__hide-buddy?on=0', { method: 'POST' });
    const recovered = await api2('GET', '/api/buddy/feed', zhang2);
    check('执行迁移后无需重启服务，下一次请求立即恢复 ready:true',
      recovered.status === 200 && recovered.json.ready === true && recovered.json.posts.length >= 1, { ready: recovered.json.ready, posts: recovered.json.posts && recovered.json.posts.length });

    console.log(`\n===== 伴学空间接口验收：通过 ${passed} 项，失败 ${failures.length} 项 =====`);
    if (failures.length) { failures.forEach((f) => console.log('  x ' + f)); process.exitCode = 1; }
  } finally {
    try { server.kill(); } catch (_) {}
    try { server2.kill(); } catch (_) {}
    try { mock.kill(); } catch (_) {}
    await sleep(200);
  }
}

main().catch((err) => {
  console.error('\n接口验收异常：', (err && err.stack) || err);
  process.exitCode = 1;
});
