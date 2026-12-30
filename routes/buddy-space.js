// ============================================================
// 伴学空间 · 学习晒图 / 树洞对讲机 后端接口
// ------------------------------------------------------------
//   GET    /api/buddy/feed                    读取晒图 + 评论 + 点赞 + 树洞
//   POST   /api/buddy/posts                   发布晒图（JSON，图片为 data URL，可选）
//   DELETE /api/buddy/posts/:id               删除晒图（作者本人或管理员）
//   POST   /api/buddy/posts/:id/like          点赞 / 取消点赞（同一用户幂等切换）
//   POST   /api/buddy/posts/:id/comments      发表评论
//   POST   /api/buddy/vents                   投递树洞
//   DELETE /api/buddy/vents/:id               删除树洞（作者本人或管理员）
//
// 安全要点：
//   1. 由 main.js 挂载在登录鉴权与 req.auth 之后；只接受名册账号（v2 会话）
//   2. 所有读写走服务端 service_role，新表开启 RLS 且不给 anon 任何权限
//   3. 图片存私有桶 buddy，只下发短时 signed URL；服务端按文件头校验图片类型
//   4. 树洞默认匿名，绝不自动填写登录真实姓名；响应不暴露 author_id
//   5. 未执行 supabase/migration-v11-buddy-space.sql 时返回 NO_BUDDY_MIGRATION，
//      前端展示初始化提示，不影响任务 / 番茄钟 / 云自习室等已有功能
// ============================================================
'use strict';

const express = require('express');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const router = express.Router();

const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://kjbykpzbgypwnactmnos.supabase.co').trim();
const SUPABASE_SERVICE_ROLE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const SUPABASE_ANON_KEY = (process.env.SUPABASE_ANON_KEY || '').trim();
const DB_KEY = SUPABASE_SERVICE_ROLE_KEY || SUPABASE_ANON_KEY;
const CONFIGURED = /^https?:\/\//i.test(SUPABASE_URL) && !!DB_KEY;

const supabase = createClient(
  CONFIGURED ? SUPABASE_URL : 'https://placeholder.supabase.co',
  CONFIGURED ? DB_KEY : 'placeholder-key'
);

const BUDDY_BUCKET = (process.env.BUDDY_BUCKET || 'buddy').trim() || 'buddy';
const BUDDY_SIGN_TTL = Math.min(3600, Math.max(60, Number(process.env.BUDDY_SIGN_TTL) || 3600));
const MIGRATION_FILE = 'supabase/migration-v11-buddy-space.sql';

const TABLES = ['buddy_posts', 'buddy_post_likes', 'buddy_post_comments', 'buddy_vents'];
const POST_TAGS = ['高等数学', '四六级', '数据结构', '自习打卡', '日常记录'];
const VENT_TAGS = ['焦虑', '求助', '打气', '日常', '开心', '难过', '疲惫', '迷茫', '吐槽', '感谢', '平静', '充实', '期待', '孤独', '无聊', '崩溃'];
const POST_TONE = {
  '高等数学': 'math',
  '四六级': 'english',
  '数据结构': 'code',
  '自习打卡': 'desk',
  '日常记录': 'daily'
};

const MAX_TITLE = 60;
const MAX_COMMENT = 80;
const MAX_VENT = 140;
const MAX_NICK = 12;
const MAX_AUTHOR = 20;
const IMG_MAX_BYTES = 2 * 1024 * 1024;
const IMG_DATAURL_MAX = Math.ceil(IMG_MAX_BYTES / 3) * 4 + 256;
const FEED_POST_LIMIT = 60;
const FEED_VENT_LIMIT = 100;
const FEED_COMMENT_LIMIT = 400;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CT_TO_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const EXT_TO_CT = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const DATA_URL_RE = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/;

// ------------------------------------------------------------
// 基础工具
// ------------------------------------------------------------
function fail(res, status, code, message, extra) {
  return res.status(status).json(Object.assign({ success: false, code, message }, extra || {}));
}

function logErr(where, err) {
  console.error('[buddy]', where, String((err && (err.message || err)) || '').slice(0, 300));
}

function isUuid(v) {
  return typeof v === 'string' && UUID_RE.test(v);
}

function sliceChars(s, max) {
  const arr = Array.from(String(s == null ? '' : s));
  return arr.length > max ? arr.slice(0, max).join('') : arr.join('');
}

// 单行文本：去掉控制字符，压缩连续空白，截断
function cleanLine(v, max) {
  if (typeof v !== 'string') return '';
  const s = v
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return sliceChars(s, max).trim();
}

// 多行文本：保留换行，去掉其它控制字符，截断
function cleanBlock(v, max) {
  if (typeof v !== 'string') return '';
  const s = v
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return sliceChars(s, max).trim();
}

function shortDate(iso) {
  const t = Date.parse(iso || '');
  if (!isFinite(t)) return '';
  const d = new Date(t + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate());
}

// 只看文件头，不信任声明的 MIME
function sniffImageExt(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'webp';
  return null;
}

function parseImageDataUrl(v) {
  if (typeof v !== 'string' || !v) return null;
  if (v.length > IMG_DATAURL_MAX) return { error: 'TOO_LARGE' };
  const m = DATA_URL_RE.exec(v);
  if (!m) return { error: 'BAD_TYPE' };
  let buf;
  try {
    buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  } catch (_) {
    return { error: 'BAD_DATA' };
  }
  if (!buf || buf.length < 12) return { error: 'BAD_DATA' };
  if (buf.length > IMG_MAX_BYTES) return { error: 'TOO_LARGE' };
  const ext = sniffImageExt(buf);
  const declared = CT_TO_EXT[m[1]];
  if (!ext) return { error: 'BAD_IMAGE' };
  if (!declared || ext !== declared) return { error: 'TYPE_MISMATCH' };
  return { buf, ext, contentType: EXT_TO_CT[ext] };
}

// 简单的按用户 + 操作内存限流（多实例部署只做兜底，防误触连点）
const rateBuckets = new Map();
function tooFast(key, minGapMs) {
  const now = Date.now();
  const prev = rateBuckets.get(key) || 0;
  if (now - prev < minGapMs) return true;
  rateBuckets.set(key, now);
  if (rateBuckets.size > 3000) {
    for (const [k, t] of rateBuckets) if (now - t > 120000) rateBuckets.delete(k);
  }
  return false;
}

// ------------------------------------------------------------
// 能力探测：4 张表是否都已建好
//   · 全部就绪后缓存 60 秒；未就绪时每次都重新探测，
//     这样用户执行完迁移 SQL 后刷新页面立刻生效
// ------------------------------------------------------------
let readyCache = { at: 0, ready: false, missing: [] };
async function checkReady() {
  if (readyCache.ready && Date.now() - readyCache.at < 60000) return readyCache;
  const missing = [];
  await Promise.all(TABLES.map(async (t) => {
    const { error } = await supabase.from(t).select('id').limit(1);
    if (error) missing.push(t);
  }));
  readyCache = { at: Date.now(), ready: missing.length === 0, missing };
  return readyCache;
}

function failSetup(res) {
  return fail(res, 503, 'NO_BUDDY_MIGRATION',
    `伴学空间数据表尚未初始化：请在 Supabase SQL Editor 执行 ${MIGRATION_FILE} 后重试`);
}

// ------------------------------------------------------------
// 鉴权：只接受名册模式登录用户（与云自习室 Realtime 身份口径一致）
// ------------------------------------------------------------
router.use((req, res, next) => {
  if (!CONFIGURED) {
    return fail(res, 503, 'NO_DB', '尚未配置数据库，请设置 SUPABASE_URL 与 SUPABASE_SERVICE_ROLE_KEY 环境变量（仅服务端）');
  }
  const auth = req.auth;
  if (!auth || !auth.rosterId) {
    return fail(res, 401, 'LOGIN_REQUIRED', '请使用名册账号登录后再使用伴学空间');
  }
  req.member = {
    id: String(auth.rosterId),
    name: cleanLine(auth.name, MAX_AUTHOR) || '同学',
    isAdmin: !!auth.isAdmin
  };
  next();
});

// ------------------------------------------------------------
// 响应整形（绝不返回 author_id / image_path）
// ------------------------------------------------------------
function shapeComment(row, memberId) {
  return {
    id: row.id,
    who: row.author_name || '同学',
    text: row.content || '',
    created_at: row.created_at || null,
    mine: !!memberId && row.author_id === memberId
  };
}

function shapeVent(row, memberId) {
  return {
    id: row.id,
    name: row.nick || '匿名同学',
    tag: row.tag || '日常',
    text: row.content || '',
    created_at: row.created_at || null,
    mine: !!memberId && row.author_id === memberId
  };
}

function shapePost(row, extra) {
  const ex = extra || {};
  return {
    id: row.id,
    tag: row.tag || '自习打卡',
    tone: POST_TONE[row.tag] || 'daily',
    mark: shortDate(row.created_at) ? shortDate(row.created_at) + ' 打卡' : '',
    title: row.title || '',
    author: row.author_name || '同学',
    created_at: row.created_at || null,
    likes: Number(ex.likes) || 0,
    liked: !!ex.liked,
    mine: !!ex.mine,
    image: ex.imageUrl || null,
    comments: ex.comments || []
  };
}

async function readPost(id) {
  const { data, error } = await supabase.from('buddy_posts').select('*').eq('id', id).limit(1);
  if (error) return { error };
  return { post: data && data[0] ? data[0] : null };
}

async function signPaths(paths) {
  const map = new Map();
  const list = Array.from(new Set((paths || []).filter(Boolean)));
  if (!list.length) return map;
  try {
    const { data, error } = await supabase.storage.from(BUDDY_BUCKET).createSignedUrls(list, BUDDY_SIGN_TTL);
    if (error) return map;
    (data || []).forEach((d) => { if (d && d.signedUrl) map.set(d.path, d.signedUrl); });
  } catch (_) { /* 签名失败时返回空 map，帖子仍可显示为无图/渐变封面 */ }
  return map;
}

// ============================================================
// GET /api/buddy/feed
// ============================================================
router.get('/feed', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const member = req.member;
  const ready = await checkReady();
  if (!ready.ready) {
    return res.json({
      success: true,
      ready: false,
      code: 'NO_BUDDY_MIGRATION',
      migration: MIGRATION_FILE,
      posts: [],
      vents: []
    });
  }

  const { data: postRows, error: postErr } = await supabase
    .from('buddy_posts')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(FEED_POST_LIMIT);
  if (postErr) {
    logErr('feed.posts', postErr);
    return fail(res, 500, 'DB_ERROR', '读取晒图失败，请稍后重试');
  }

  const rows = postRows || [];
  const ids = rows.map((r) => r.id);
  let likeRows = [];
  let commentRows = [];
  if (ids.length) {
    const [likesRes, commentsRes] = await Promise.all([
      supabase.from('buddy_post_likes').select('post_id,user_id').in('post_id', ids),
      supabase.from('buddy_post_comments').select('*').in('post_id', ids).order('created_at', { ascending: true }).limit(FEED_COMMENT_LIMIT)
    ]);
    if (likesRes.error) logErr('feed.likes', likesRes.error);
    else likeRows = likesRes.data || [];
    if (commentsRes.error) logErr('feed.comments', commentsRes.error);
    else commentRows = commentsRes.data || [];
  }

  const { data: ventRows, error: ventErr } = await supabase
    .from('buddy_vents')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(FEED_VENT_LIMIT);
  if (ventErr) {
    logErr('feed.vents', ventErr);
    return fail(res, 500, 'DB_ERROR', '读取树洞失败，请稍后重试');
  }

  const urlMap = await signPaths(rows.map((r) => r.image_path));
  const likeCount = new Map();
  const likedByMe = new Set();
  likeRows.forEach((l) => {
    likeCount.set(l.post_id, (likeCount.get(l.post_id) || 0) + 1);
    if (l.user_id === member.id) likedByMe.add(l.post_id);
  });
  const commentMap = new Map();
  commentRows.forEach((c) => {
    if (!commentMap.has(c.post_id)) commentMap.set(c.post_id, []);
    commentMap.get(c.post_id).push(shapeComment(c, member.id));
  });

  const posts = rows.map((r) => shapePost(r, {
    likes: likeCount.get(r.id) || 0,
    liked: likedByMe.has(r.id),
    mine: r.author_id === member.id,
    imageUrl: r.image_path ? (urlMap.get(r.image_path) || null) : null,
    comments: commentMap.get(r.id) || []
  }));

  const vents = (ventRows || []).map((r) => shapeVent(r, member.id));

  res.json({ success: true, ready: true, posts, vents });
});

// ============================================================
// POST /api/buddy/posts — 发布晒图
//   body: { title, tag, image? }  image 为 data:image/(jpeg|png|webp);base64,...
// ============================================================
router.post('/posts', async (req, res) => {
  const ready = await checkReady();
  if (!ready.ready) return failSetup(res);
  const member = req.member;
  const body = req.body || {};

  const title = cleanLine(body.title, MAX_TITLE);
  if (!title) return fail(res, 400, 'INVALID_TITLE', `标题不能为空（最多 ${MAX_TITLE} 字）`);
  let tag = cleanLine(body.tag, 12);
  if (POST_TAGS.indexOf(tag) < 0) tag = POST_TAGS[POST_TAGS.length - 1];

  let image = null;
  if (body.image !== undefined && body.image !== null && body.image !== '') {
    const parsed = parseImageDataUrl(body.image);
    if (parsed && parsed.error === 'TOO_LARGE') {
      return fail(res, 413, 'IMAGE_TOO_LARGE', '图片不能超过 2 MB，请换一张小一点的图片');
    }
    if (parsed && parsed.error === 'BAD_TYPE') {
      return fail(res, 415, 'UNSUPPORTED_TYPE', '仅支持 JPG / PNG / WebP 图片');
    }
    if (!parsed || parsed.error) {
      return fail(res, 415, 'INVALID_IMAGE', '图片内容无效或与声明的类型不一致');
    }
    image = parsed;
  }

  if (tooFast('post:' + member.id, 3000)) {
    return fail(res, 429, 'TOO_FAST', '发布太快了，稍等几秒再试');
  }

  let imagePath = null;
  if (image) {
    const folder = member.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'member';
    imagePath = `${folder}/p-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${image.ext}`;
    const { error: upErr } = await supabase.storage.from(BUDDY_BUCKET).upload(imagePath, image.buf, {
      contentType: image.contentType,
      upsert: false,
      cacheControl: '3600'
    });
    if (upErr) {
      if (/bucket/i.test(String(upErr.message || upErr))) {
        return fail(res, 503, 'BUDDY_BUCKET_MISSING',
          `Storage 中还没有私有 bucket「${BUDDY_BUCKET}」，请先执行 ${MIGRATION_FILE}`);
      }
      logErr('posts.upload', upErr);
      return fail(res, 502, 'STORAGE_ERROR', '图片上传失败，请稍后重试');
    }
  }

  const row = {
    author_id: member.id,
    author_name: member.name,
    tag,
    title,
    image_path: imagePath,
    image_type: image ? image.contentType : null,
    image_size: image ? image.buf.length : null
  };

  const { data, error } = await supabase.from('buddy_posts').insert([row]).select();
  if (error || !data || !data[0]) {
    if (imagePath) {
      try { await supabase.storage.from(BUDDY_BUCKET).remove([imagePath]); } catch (_) {}
    }
    logErr('posts.insert', error);
    return fail(res, 500, 'DB_ERROR', '发布失败，请稍后重试');
  }

  const saved = data[0];
  const urlMap = imagePath ? await signPaths([imagePath]) : new Map();
  res.status(201).json({
    success: true,
    data: shapePost(saved, {
      likes: 0,
      liked: false,
      mine: true,
      imageUrl: imagePath ? (urlMap.get(imagePath) || null) : null,
      comments: []
    })
  });
});

// ============================================================
// DELETE /api/buddy/posts/:id — 作者本人或管理员可删
// ============================================================
router.delete('/posts/:id', async (req, res) => {
  const ready = await checkReady();
  if (!ready.ready) return failSetup(res);
  if (!isUuid(req.params.id)) return fail(res, 404, 'NOT_FOUND', '这条晒图不存在或已被删除');

  const { post, error } = await readPost(req.params.id);
  if (error) { logErr('posts.delete.read', error); return fail(res, 500, 'DB_ERROR', '删除失败，请稍后重试'); }
  if (!post) return fail(res, 404, 'NOT_FOUND', '这条晒图不存在或已被删除');
  if (post.author_id !== req.member.id && !req.member.isAdmin) {
    return fail(res, 403, 'FORBIDDEN', '只能删除自己发布的晒图');
  }

  let storageDeleted = false;
  let storageError = null;
  if (post.image_path) {
    try {
      const r = await supabase.storage.from(BUDDY_BUCKET).remove([post.image_path]);
      if (r && r.error) storageError = '配图删除失败（详情见服务端日志）';
      else storageDeleted = true;
    } catch (e) {
      logErr('posts.delete.storage', e);
      storageError = '配图删除失败（详情见服务端日志）';
    }
  }

  // 真实库有 ON DELETE CASCADE；这里显式清理点赞 / 评论，兼容未建外键或本地替身
  const l = await supabase.from('buddy_post_likes').delete().eq('post_id', post.id);
  if (l.error) logErr('posts.delete.likes', l.error);
  const c = await supabase.from('buddy_post_comments').delete().eq('post_id', post.id);
  if (c.error) logErr('posts.delete.comments', c.error);

  const { error: delErr } = await supabase.from('buddy_posts').delete().eq('id', post.id);
  if (delErr) { logErr('posts.delete', delErr); return fail(res, 500, 'DB_ERROR', '删除失败，请稍后重试'); }

  res.json({ success: true, storageDeleted, storageError });
});

// ============================================================
// POST /api/buddy/posts/:id/like — 点赞 / 取消点赞（切换）
// ============================================================
router.post('/posts/:id/like', async (req, res) => {
  const ready = await checkReady();
  if (!ready.ready) return failSetup(res);
  if (!isUuid(req.params.id)) return fail(res, 404, 'NOT_FOUND', '这条晒图不存在或已被删除');

  const { post, error } = await readPost(req.params.id);
  if (error) { logErr('like.read', error); return fail(res, 500, 'DB_ERROR', '操作失败，请稍后重试'); }
  if (!post) return fail(res, 404, 'NOT_FOUND', '这条晒图不存在或已被删除');

  const del = await supabase
    .from('buddy_post_likes')
    .delete()
    .eq('post_id', post.id)
    .eq('user_id', req.member.id)
    .select('id');
  if (del.error) { logErr('like.delete', del.error); return fail(res, 500, 'DB_ERROR', '操作失败，请稍后重试'); }

  let liked;
  if (del.data && del.data.length) {
    liked = false;
  } else {
    const ins = await supabase.from('buddy_post_likes').insert([{ post_id: post.id, user_id: req.member.id }]);
    if (ins.error) {
      if (/duplicate|unique/i.test(String(ins.error.message || ''))) {
        liked = true; // 并发重复点赞：结果按已赞处理
      } else {
        logErr('like.insert', ins.error);
        return fail(res, 500, 'DB_ERROR', '操作失败，请稍后重试');
      }
    } else {
      liked = true;
    }
  }

  const cnt = await supabase.from('buddy_post_likes').select('id').eq('post_id', post.id);
  if (cnt.error) { logErr('like.count', cnt.error); return fail(res, 500, 'DB_ERROR', '操作失败，请稍后重试'); }

  res.json({ success: true, liked, likes: (cnt.data || []).length });
});

// ============================================================
// POST /api/buddy/posts/:id/comments — 发表评论
// ============================================================
router.post('/posts/:id/comments', async (req, res) => {
  const ready = await checkReady();
  if (!ready.ready) return failSetup(res);
  if (!isUuid(req.params.id)) return fail(res, 404, 'NOT_FOUND', '这条晒图不存在或已被删除');

  const content = cleanBlock((req.body || {}).content, MAX_COMMENT);
  if (!content) return fail(res, 400, 'EMPTY_COMMENT', `评论不能为空（最多 ${MAX_COMMENT} 字）`);

  if (tooFast('comment:' + req.member.id, 800)) {
    return fail(res, 429, 'TOO_FAST', '评论太快了，稍等一秒再试');
  }

  const { post, error } = await readPost(req.params.id);
  if (error) { logErr('comment.read', error); return fail(res, 500, 'DB_ERROR', '评论失败，请稍后重试'); }
  if (!post) return fail(res, 404, 'NOT_FOUND', '这条晒图不存在或已被删除');

  const row = {
    post_id: post.id,
    author_id: req.member.id,
    author_name: req.member.name,
    content
  };
  const { data, error: insErr } = await supabase.from('buddy_post_comments').insert([row]).select();
  if (insErr || !data || !data[0]) {
    logErr('comment.insert', insErr);
    return fail(res, 500, 'DB_ERROR', '评论失败，请稍后重试');
  }

  res.status(201).json({ success: true, data: shapeComment(data[0], req.member.id) });
});

// ============================================================
// POST /api/buddy/vents — 投递树洞（默认匿名）
// ============================================================
router.post('/vents', async (req, res) => {
  const ready = await checkReady();
  if (!ready.ready) return failSetup(res);
  const body = req.body || {};

  const text = cleanBlock(body.text, MAX_VENT);
  if (!text) return fail(res, 400, 'EMPTY_VENT', `先写点什么再投递吧（最多 ${MAX_VENT} 字）`);
  let tag = cleanLine(body.tag, 8);
  if (VENT_TAGS.indexOf(tag) < 0) tag = '日常';
  // 树洞默认匿名：用户不填昵称时固定为「匿名同学」，绝不自动使用登录姓名
  const nick = cleanLine(body.nick, MAX_NICK) || '匿名同学';

  if (tooFast('vent:' + req.member.id, 1500)) {
    return fail(res, 429, 'TOO_FAST', '投递太快了，稍等几秒再试');
  }

  const row = { author_id: req.member.id, nick, tag, content: text };
  const { data, error } = await supabase.from('buddy_vents').insert([row]).select();
  if (error || !data || !data[0]) {
    logErr('vent.insert', error);
    return fail(res, 500, 'DB_ERROR', '投递失败，请稍后重试');
  }

  res.status(201).json({ success: true, data: shapeVent(data[0], req.member.id) });
});

// ============================================================
// DELETE /api/buddy/vents/:id — 作者本人或管理员可删
// ============================================================
router.delete('/vents/:id', async (req, res) => {
  const ready = await checkReady();
  if (!ready.ready) return failSetup(res);
  if (!isUuid(req.params.id)) return fail(res, 404, 'NOT_FOUND', '这条树洞不存在或已被删除');

  const { data, error } = await supabase.from('buddy_vents').select('*').eq('id', req.params.id).limit(1);
  if (error) { logErr('vent.delete.read', error); return fail(res, 500, 'DB_ERROR', '删除失败，请稍后重试'); }
  const vent = data && data[0];
  if (!vent) return fail(res, 404, 'NOT_FOUND', '这条树洞不存在或已被删除');
  if (vent.author_id !== req.member.id && !req.member.isAdmin) {
    return fail(res, 403, 'FORBIDDEN', '只能删除自己投递的树洞');
  }

  const { error: delErr } = await supabase.from('buddy_vents').delete().eq('id', vent.id);
  if (delErr) { logErr('vent.delete', delErr); return fail(res, 500, 'DB_ERROR', '删除失败，请稍后重试'); }

  res.json({ success: true });
});

module.exports = router;
