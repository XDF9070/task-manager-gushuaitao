/* ============================================================
   AI 上游替身服务（仅测试用）
   ------------------------------------------------------------
   通过在 AI_API_BASE 里带一段路径来选择行为：
     http://127.0.0.1:3401/ok/chat/completions      → 正常返回
     http://127.0.0.1:3401/unauthorized/...         → 401
     http://127.0.0.1:3401/quota/...                → 402
     http://127.0.0.1:3401/ratelimit/...            → 429
     http://127.0.0.1:3401/boom/...                 → 500
     http://127.0.0.1:3401/slow/...                 → 延迟 30 秒（用于超时测试）
   用法：node scripts/stub-upstream.js [port]
   ============================================================ */
'use strict';

const http = require('http');
const PORT = Number(process.argv[2] || 3401);

const server = http.createServer((req, res) => {
  const mode = (req.url.split('/')[1] || '').toLowerCase();
  const isModels = req.url.endsWith('/models');

  const reply = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };

  if (mode === 'slow') {
    setTimeout(() => reply(200, isModels ? { data: [] } : {
      choices: [{ message: { content: '迟到的回答' } }]
    }), 30000);
    return;
  }

  if (isModels) {
    if (mode === 'unauthorized') return reply(401, { error: { message: 'invalid api key sk-should-not-appear' } });
    return reply(200, { data: [{ id: 'stub-model' }] });
  }

  switch (mode) {
    case 'unauthorized':
      return reply(401, { error: { message: 'Authentication Fails, Your api key: sk-live-abc123456789 is invalid' } });
    case 'quota':
      return reply(402, { error: { message: 'Insufficient Balance' } });
    case 'ratelimit':
      return reply(429, { error: { message: 'Rate limit reached' } });
    case 'boom':
      return reply(500, { error: { message: 'internal error' } });
    case 'badjson':
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end('not-json');
    default:
      return reply(200, {
        choices: [{ message: { content: '来自替身服务的回答：先做最紧急的那件事。' } }],
        usage: { total_tokens: 42 }
      });
  }
});

server.listen(PORT, '127.0.0.1', () => console.log(`AI 替身服务已启动：http://127.0.0.1:${PORT}`));
