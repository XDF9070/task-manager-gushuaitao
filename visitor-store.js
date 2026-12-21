// ============================================================
// 用户（名册）与访问日志的服务端数据访问层
//
// 只允许使用 SUPABASE_SERVICE_ROLE_KEY，绝不回退到 anon key。
// 浏览器不会获得完整名册、密码哈希或 site_visits。
//
// 数据表沿用 public.visitor_roster：
//   · role: student / teacher / admin
//   · password_hash: 为空表示尚未激活（未设置独立密码），不可登录
//   · last_login_at / updated_at: 最近登录与更新时间（migration-v8 新增）
// ============================================================

const { createClient } = require('@supabase/supabase-js');

const ENABLED = process.env.VISITOR_AUTH_ENABLED === '1';
const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim();
const SERVICE_ROLE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const CONFIGURED = /^https?:\/\//i.test(SUPABASE_URL) && !!SERVICE_ROLE_KEY;

const supabase = CONFIGURED
  ? createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false }
    })
  : null;

const ROLES = ['student', 'teacher', 'admin'];
const VISIT_EVENTS = [
  'page_view', 'access_granted', 'access_denied',
  'user_created', 'user_updated', 'user_deleted'
];

function isEnabled() {
  return ENABLED;
}

function isConfigured() {
  return CONFIGURED;
}

function isMissingTable(err) {
  if (!err) return false;
  const code = String(err.code || '');
  const message = String(err.message || '');
  if (code === '42P01' || code === 'PGRST205') return true;
  return /(visitor_roster|site_visits)/i.test(message)
    && /(does not exist|schema cache|找不到)/i.test(message);
}

function isMissingUserColumn(err) {
  if (!err) return false;
  const code = String(err.code || '');
  const text = `${err.message || ''} ${err.details || ''}`;
  if (code === 'PGRST204' || code === '42703') return true;
  if (/password_hash|last_login_at|updated_at/i.test(text)
      && /(column|does not exist|schema cache)/i.test(text)) return true;
  // 旧 CHECK 约束不允许 admin 角色 / 新事件类型
  if (code === '23514') return true;
  return false;
}

function normalizeError(err) {
  const wrapped = new Error((err && err.message) || '名册数据库操作失败');
  if (err && err.code === '23505') {
    wrapped.code = 'DUPLICATE_NAME';
  } else if (isMissingTable(err)) {
    wrapped.code = 'NO_VISITOR_MIGRATION';
  } else if (isMissingUserColumn(err)) {
    wrapped.code = 'NO_USER_MIGRATION';
  } else {
    wrapped.code = 'VISITOR_STORE_ERROR';
  }
  return wrapped;
}

function requireClient() {
  if (!supabase) {
    const err = new Error('缺少 SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_KEY');
    err.code = 'VISITOR_AUTH_NOT_CONFIGURED';
    throw err;
  }
  return supabase;
}

function toPublicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    role: ROLES.includes(row.role) ? row.role : 'student',
    className: row.class_name || '',
    enabled: row.enabled !== false,
    hasPassword: !!row.password_hash,
    lastLoginAt: row.last_login_at || null,
    createdAt: row.created_at || null
  };
}

async function findEnabledByName(name) {
  const client = requireClient();
  try {
    // select('*')：migration-v8 未执行时也能正常登录（新字段缺省即可）
    const { data, error } = await client
      .from('visitor_roster')
      .select('*')
      .eq('name', name)
      .eq('enabled', true)
      .maybeSingle();
    if (error) throw error;
    return data || null;
  } catch (err) {
    throw normalizeError(err);
  }
}

async function findUserById(id) {
  const client = requireClient();
  try {
    const { data, error } = await client
      .from('visitor_roster')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    if (error) throw error;
    return data || null;
  } catch (err) {
    throw normalizeError(err);
  }
}

async function touchLastLogin(id) {
  if (!id) return;
  const client = requireClient();
  try {
    await client
      .from('visitor_roster')
      .update({ last_login_at: new Date().toISOString() })
      .eq('id', id);
  } catch (_) {
    // 最近登录时间只是辅助信息，写入失败不影响登录
  }
}

async function listUsers() {
  const client = requireClient();
  try {
    const { data, error } = await client
      .from('visitor_roster')
      .select('*')
      .order('created_at', { ascending: true })
      .limit(1000);
    if (error) throw error;
    return (data || []).map(toPublicUser);
  } catch (err) {
    throw normalizeError(err);
  }
}

async function createUser(user) {
  const client = requireClient();
  try {
    const { data, error } = await client
      .from('visitor_roster')
      .insert({
        name: user.name,
        role: user.role,
        class_name: user.className,
        enabled: user.enabled !== false,
        password_hash: user.passwordHash || null,
        updated_at: new Date().toISOString()
      })
      .select('*')
      .single();
    if (error) throw error;
    return toPublicUser(data);
  } catch (err) {
    throw normalizeError(err);
  }
}

async function updateUser(id, patch) {
  const client = requireClient();
  try {
    const fields = { updated_at: new Date().toISOString() };
    if (patch.name !== undefined) fields.name = patch.name;
    if (patch.role !== undefined) fields.role = patch.role;
    if (patch.className !== undefined) fields.class_name = patch.className;
    if (patch.enabled !== undefined) fields.enabled = patch.enabled;
    if (patch.passwordHash !== undefined) fields.password_hash = patch.passwordHash;

    const { data, error } = await client
      .from('visitor_roster')
      .update(fields)
      .eq('id', id)
      .select('*')
      .single();
    if (error) throw error;
    return toPublicUser(data);
  } catch (err) {
    throw normalizeError(err);
  }
}

// 原子激活：仅当该启用名册身份尚未设置密码时才写入哈希，
// 防止并发重复注册把同一名册身份绑定到不同密码。
async function activateWithPassword(name, passwordHash) {
  const client = requireClient();
  try {
    const { data, error } = await client
      .from('visitor_roster')
      .update({ password_hash: passwordHash, updated_at: new Date().toISOString() })
      .eq('name', name)
      .eq('enabled', true)
      .is('password_hash', null)
      .select('*')
      .maybeSingle();
    if (error) throw error;
    return data || null;
  } catch (err) {
    throw normalizeError(err);
  }
}

async function deleteUser(id) {
  const client = requireClient();
  try {
    const { error } = await client
      .from('visitor_roster')
      .delete()
      .eq('id', id);
    if (error) throw error;
  } catch (err) {
    throw normalizeError(err);
  }
}

async function recordVisit(entry) {
  const client = requireClient();
  const event = String(entry.event || '');
  const result = String(entry.result || '');
  if (!VISIT_EVENTS.includes(event)) return;
  if (!['success', 'denied'].includes(result)) return;

  try {
    const { error } = await client.from('site_visits').insert({
      visitor_id: entry.visitorId || null,
      name_snapshot: String(entry.name || '').slice(0, 40),
      role: ROLES.includes(entry.role) ? entry.role : null,
      event,
      result,
      path: String(entry.path || '/').slice(0, 120),
      anonymous_id: String(entry.anonymousId || '').slice(0, 64),
      user_agent: String(entry.userAgent || '').slice(0, 500),
      ip_hash: String(entry.ipHash || '').slice(0, 64)
    });
    if (error) throw error;
  } catch (err) {
    throw normalizeError(err);
  }
}

async function listVisits(options) {
  const client = requireClient();
  const opts = options || {};
  const requested = Number(opts.limit);
  const limit = Number.isFinite(requested)
    ? Math.min(200, Math.max(1, Math.floor(requested)))
    : 100;

  try {
    let query = client
      .from('site_visits')
      .select('id, visitor_id, name_snapshot, role, event, result, path, anonymous_id, user_agent, created_at')
      .order('created_at', { ascending: false })
      .limit(limit);

    if (opts.name) query = query.eq('name_snapshot', String(opts.name).slice(0, 40));
    if (['success', 'denied'].includes(opts.result)) query = query.eq('result', opts.result);

    const { data, error } = await query;
    if (error) throw error;
    return data || [];
  } catch (err) {
    throw normalizeError(err);
  }
}

module.exports = {
  ROLES,
  isEnabled,
  isConfigured,
  findEnabledByName,
  findUserById,
  touchLastLogin,
  listUsers,
  createUser,
  updateUser,
  activateWithPassword,
  deleteUser,
  recordVisit,
  listVisits
};