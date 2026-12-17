// ============================================================
// 名册与访问日志的服务端数据访问层
//
// 只允许使用 SUPABASE_SERVICE_ROLE_KEY，绝不回退到 anon key。
// 浏览器不会获得完整名册，也不能直接读取 site_visits。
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

function normalizeError(err) {
  const wrapped = new Error((err && err.message) || '名册数据库操作失败');
  wrapped.code = isMissingTable(err) ? 'NO_VISITOR_MIGRATION' : 'VISITOR_STORE_ERROR';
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

async function findEnabledByName(name) {
  const client = requireClient();
  try {
    const { data, error } = await client
      .from('visitor_roster')
      .select('id, name, role, class_name, enabled')
      .eq('name', name)
      .eq('enabled', true)
      .maybeSingle();
    if (error) throw error;
    return data || null;
  } catch (err) {
    throw normalizeError(err);
  }
}

async function recordVisit(entry) {
  const client = requireClient();
  const event = String(entry.event || '');
  const result = String(entry.result || '');
  if (!['page_view', 'access_granted', 'access_denied'].includes(event)) return;
  if (!['success', 'denied'].includes(result)) return;

  try {
    const { error } = await client.from('site_visits').insert({
      visitor_id: entry.visitorId || null,
      name_snapshot: String(entry.name || '').slice(0, 40),
      role: ['student', 'teacher'].includes(entry.role) ? entry.role : null,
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
  isEnabled,
  isConfigured,
  findEnabledByName,
  recordVisit,
  listVisits
};
