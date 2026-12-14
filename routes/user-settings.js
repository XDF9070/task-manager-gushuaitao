// ============================================================
// 用户设置接口（/api/user-settings）
// ------------------------------------------------------------
//   · 由 main.js 挂载，位置在统一密码登录的鉴权中间件之后，
//     所以这里的每个接口都自动受密码保护，不重复做鉴权。
//   · 目前只服务一件事：把「页面背景」存进 Supabase，
//     换电脑 / 换浏览器只要用同一密码登录就能同步过来。
//   · 表没建（未执行 supabase/migration-v6-user-settings.sql）时，
//     返回 503 + NO_SETTINGS_MIGRATION，前端自动退回本地 localStorage，
//     不会因为少一张表把整站搞挂。
//   · 照片在私有 bucket 里，返回给前端的一律是服务端签发的短时地址，
//     响应里不含任何密钥。
// ============================================================

const express = require('express');
const { createClient } = require('@supabase/supabase-js');

const router = express.Router();

const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://kjbykpzbgypwnactmnos.supabase.co').trim();
const DB_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || '').trim();
const CONFIGURED = /^https?:\/\//i.test(SUPABASE_URL) && !!DB_KEY;

const supabase = CONFIGURED
  ? createClient(SUPABASE_URL, DB_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
  : null;

const ALBUM_BUCKET = (process.env.ALBUM_BUCKET || 'photos').trim();
const ALBUM_SIGN_TTL = Math.min(3600, Math.max(60, Number(process.env.ALBUM_SIGN_TTL) || 3600));

// 单用户站点固定一行；将来多用户时用环境变量或登录身份替换这里即可
const USER_KEY = (process.env.SETTINGS_USER_KEY || 'default').trim().slice(0, 64) || 'default';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(res, status, code, message) {
  return res.status(status).json({ success: false, code, message });
}

/* 表没建：PostgREST 报 42P01 / PGRST205，或 message 里点名了 user_settings */
function isMissingTable(err) {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || '');
  if (code === '42P01' || code === 'PGRST205') return true;
  return /user_settings/i.test(msg) && /(does not exist|schema cache|找不到)/i.test(msg);
}

async function readRow() {
  const { data, error } = await supabase
    .from('user_settings')
    .select('user_key, background_photo_id, background_name, prefs, updated_at')
    .eq('user_key', USER_KEY)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

/* 背景照片 → { photoId, name, url }；照片没了就返回 null */
async function buildBackground(row) {
  if (!row || !row.background_photo_id) return null;

  const { data: photo, error } = await supabase
    .from('photos')
    .select('id, photo_name, photo_path')
    .eq('id', row.background_photo_id)
    .maybeSingle();
  if (error || !photo) return null;

  let url = null;
  try {
    const { data: signed } = await supabase.storage
      .from(ALBUM_BUCKET)
      .createSignedUrl(photo.photo_path, ALBUM_SIGN_TTL);
    url = (signed && signed.signedUrl) || null;
  } catch (_) { /* 签名失败就让前端按 photoId 自己再签一次 */ }

  return {
    photoId: photo.id,
    name: row.background_name || photo.photo_name,
    url,
    expiresIn: ALBUM_SIGN_TTL
  };
}

async function shape(row) {
  return {
    background: await buildBackground(row),
    prefs: (row && row.prefs) || {},
    updatedAt: (row && row.updated_at) || null
  };
}

function guard(res) {
  if (!CONFIGURED) {
    fail(res, 503, 'NO_DB', '尚未配置数据库，请设置 SUPABASE_URL 与 SUPABASE_SERVICE_ROLE_KEY 环境变量（仅服务端）');
    return false;
  }
  return true;
}

function handleErr(res, err, action) {
  if (isMissingTable(err)) {
    return fail(res, 503, 'NO_SETTINGS_MIGRATION',
      '数据库还没有 user_settings 表：请在 Supabase SQL Editor 执行 supabase/migration-v6-user-settings.sql');
  }
  console.error('[user-settings] ' + action + ' 失败：', err && err.message);
  return fail(res, 500, 'SETTINGS_' + String(action).toUpperCase() + '_FAILED',
    `${action}用户设置失败，请稍后重试`);
}

// ------------------------------------------------------------
// GET /api/user-settings  读取当前设置（含背景照片的短时地址）
// ------------------------------------------------------------
router.get('/api/user-settings', async (req, res) => {
  if (!guard(res)) return;
  res.setHeader('Cache-Control', 'no-store');
  try {
    const row = await readRow();
    res.json({ success: true, data: await shape(row) });
  } catch (err) {
    handleErr(res, err, '读取');
  }
});

// ------------------------------------------------------------
// PUT /api/user-settings  更新设置（支持只传一部分字段）
//   body: { background: { photoId } | null, prefs: { ... } }
// ------------------------------------------------------------
router.put('/api/user-settings', async (req, res) => {
  if (!guard(res)) return;

  const body = req.body || {};
  const patch = {};

  try {
    if (Object.prototype.hasOwnProperty.call(body, 'background')) {
      const bg = body.background;
      if (bg === null) {
        patch.background_photo_id = null;
        patch.background_name = null;
      } else {
        const id = bg && bg.photoId;
        if (!id || !UUID_RE.test(String(id))) {
          return fail(res, 400, 'BAD_PHOTO_ID', '照片编号不合法');
        }
        const { data: photo, error } = await supabase
          .from('photos')
          .select('id, photo_name')
          .eq('id', id)
          .maybeSingle();
        if (error) throw error;
        if (!photo) return fail(res, 404, 'PHOTO_NOT_FOUND', '这张照片不存在或已被删除');
        patch.background_photo_id = photo.id;
        patch.background_name = photo.photo_name;
      }
    }

    if (body.prefs && typeof body.prefs === 'object') {
      const row = await readRow();
      patch.prefs = Object.assign({}, (row && row.prefs) || {}, body.prefs);
    }

    if (!Object.keys(patch).length) {
      return fail(res, 400, 'EMPTY_PATCH', '没有需要更新的字段');
    }

    patch.user_key = USER_KEY;
    const { error: upErr } = await supabase
      .from('user_settings')
      .upsert(patch, { onConflict: 'user_key' });
    if (upErr) throw upErr;

    const row = await readRow();
    res.json({ success: true, data: await shape(row) });
  } catch (err) {
    handleErr(res, err, '保存');
  }
});

// ------------------------------------------------------------
// DELETE /api/user-settings/background  清空页面背景（回默认壁纸）
// ------------------------------------------------------------
router.delete('/api/user-settings/background', async (req, res) => {
  if (!guard(res)) return;
  try {
    const { error } = await supabase
      .from('user_settings')
      .upsert(
        { user_key: USER_KEY, background_photo_id: null, background_name: null },
        { onConflict: 'user_key' }
      );
    if (error) throw error;

    const row = await readRow();
    res.json({ success: true, data: await shape(row) });
  } catch (err) {
    handleErr(res, err, '重置');
  }
});

module.exports = router;