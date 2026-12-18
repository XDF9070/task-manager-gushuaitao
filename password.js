// ============================================================
// 密码哈希工具（Node 内置 crypto.scrypt，不引入额外依赖）
// ------------------------------------------------------------
// 存储格式：scrypt$N$r$p$saltHex$hashHex
//   · 每个密码独立随机盐，相同明文得到不同哈希
//   · 校验使用 timingSafeEqual，避免比较耗时泄露信息
//   · 任何情况下都不把哈希返回给前端
// ============================================================

const crypto = require('crypto');

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 64;
const MAXMEM = 64 * 1024 * 1024;

function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16);
    crypto.scrypt(String(password), salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: MAXMEM }, (err, derived) => {
      if (err) return reject(err);
      resolve(`scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`);
    });
  });
}

function parseStored(stored) {
  if (typeof stored !== 'string') return null;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return null;
  if (N < 1024 || N > 1048576 || r < 1 || r > 32 || p < 1 || p > 16) return null;
  const salt = Buffer.from(parts[4], 'hex');
  const expected = Buffer.from(parts[5], 'hex');
  if (!salt.length || !expected.length) return null;
  return { N, r, p, salt, expected };
}

function verifyPassword(password, stored) {
  return new Promise((resolve) => {
    const parsed = parseStored(stored);
    if (!parsed) return resolve(false);
    crypto.scrypt(String(password), parsed.salt, parsed.expected.length, {
      N: parsed.N, r: parsed.r, p: parsed.p, maxmem: MAXMEM
    }, (err, derived) => {
      if (err) return resolve(false);
      if (derived.length !== parsed.expected.length) return resolve(false);
      resolve(crypto.timingSafeEqual(derived, parsed.expected));
    });
  });
}

function passwordProblem(password) {
  if (typeof password !== 'string') return '密码格式不正确';
  if (password.length < 6) return '密码至少 6 位';
  if (password.length > 64) return '密码不能超过 64 位';
  return '';
}

module.exports = { hashPassword, verifyPassword, passwordProblem };