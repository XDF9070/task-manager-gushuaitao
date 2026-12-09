#!/usr/bin/env bash
# AI 助手状态与错误分级测试（本地，不连真实数据库、不调用真实服务商）
# 依赖：scripts/dev-mock.js（:3300 提供空数据）、scripts/stub-upstream.js（:3401 模拟上游）
set -u
cd "$(dirname "$0")/.."

PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); echo "✅ $1${2:+  → $2}"; }
bad()  { FAIL=$((FAIL+1)); echo "❌ $1${2:+  → $2}"; }
jget() { node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{const j=JSON.parse(d);console.log(String($1))}catch(e){console.log('PARSE_ERR')}})"; }

start_server() {  # $1=port  $2..=env 赋值
  local port=$1; shift
  env "$@" PORT=$port SITE_PASSWORD=test1234 \
      SUPABASE_URL=http://127.0.0.1:3300 SUPABASE_SERVICE_ROLE_KEY=stub-key \
      node main.js > "/tmp/ai-$port.log" 2>&1 &
  local pid=$!
  sleep 2.5
  curl -s -c "/tmp/ck-$port" -X POST "http://127.0.0.1:$port/api/login" \
    -H 'Content-Type: application/json' -d '{"password":"test1234"}' > /dev/null
  echo "$pid"
}

stop_server() { kill "$1" 2>/dev/null; wait "$1" 2>/dev/null; }

# ---------- 1) 未配置密钥 ----------
P=$(start_server 3410 AI_API_KEY=)
S=$(curl -s -b /tmp/ck-3410 "http://127.0.0.1:3410/api/ai/status")
[ "$(echo "$S" | jget 'j.configured')" = "false" ] && ok "未配置：configured=false" || bad "未配置：configured 应为 false" "$S"
[ "$(echo "$S" | jget 'j.healthy')" = "false" ] && ok "未配置：healthy=false" || bad "未配置：healthy 应为 false" "$S"
C=$(curl -s -b /tmp/ck-3410 -X POST "http://127.0.0.1:3410/api/ai/chat" -H 'Content-Type: application/json' -d '{"message":"hi"}')
[ "$(echo "$C" | jget 'j.code')" = "NO_AI_KEY" ] && ok "未配置：聊天返回 NO_AI_KEY" || bad "未配置：应返回 NO_AI_KEY" "$C"
stop_server "$P"

# ---------- 2) 配置正确且可用 ----------
P=$(start_server 3411 AI_API_KEY=stub-key AI_API_BASE=http://127.0.0.1:3401/ok)
C=$(curl -s -b /tmp/ck-3411 -X POST "http://127.0.0.1:3411/api/ai/chat" -H 'Content-Type: application/json' -d '{"message":"今天先做什么"}')
[ "$(echo "$C" | jget 'j.success')" = "true" ] && ok "可用：聊天返回成功" || bad "可用：聊天应成功" "$C"
echo "$C" | grep -q "替身服务" && ok "可用：回复内容来自上游" || bad "可用：回复异常" "$C"
S=$(curl -s -b /tmp/ck-3411 "http://127.0.0.1:3411/api/ai/status")
[ "$(echo "$S" | jget 'j.healthy')" = "true" ] && ok "可用：调用后 healthy=true" || bad "可用：healthy 应为 true" "$S"
stop_server "$P"

# ---------- 3) 上游 401 ----------
P=$(start_server 3412 AI_API_KEY=bad-key AI_API_BASE=http://127.0.0.1:3401/unauthorized)
C=$(curl -s -b /tmp/ck-3412 -X POST "http://127.0.0.1:3412/api/ai/chat" -H 'Content-Type: application/json' -d '{"message":"hi"}')
[ "$(echo "$C" | jget 'j.code')" = "AI_AUTH_FAILED" ] && ok "401：错误码 AI_AUTH_FAILED" || bad "401：错误码不对" "$C"
echo "$C" | grep -q "sk-live" && bad "401：响应里泄露了上游密钥" || ok "401：响应不含上游密钥"
S=$(curl -s -b /tmp/ck-3412 "http://127.0.0.1:3412/api/ai/status")
[ "$(echo "$S" | jget 'j.healthy')" = "false" ] && ok "401：status 不再谎报正常" || bad "401：status 仍显示正常" "$S"
[ "$(echo "$S" | jget 'j.lastError && j.lastError.code')" = "AI_AUTH_FAILED" ] && ok "401：status 记录 lastError" || bad "401：lastError 缺失" "$S"
V=$(curl -s -b /tmp/ck-3412 "http://127.0.0.1:3412/api/ai/status?verify=1")
[ "$(echo "$V" | jget 'j.healthy')" = "false" ] && ok "401：主动探测也判定为异常" || bad "401：主动探测结果不对" "$V"
grep -q "sk-live" "/tmp/ai-3412.log" && bad "401：日志泄露密钥" || ok "401：日志已脱敏"
stop_server "$P"

# ---------- 4) 超时 ----------
P=$(start_server 3413 AI_API_KEY=stub-key AI_API_BASE=http://127.0.0.1:3401/slow AI_TIMEOUT_MS=1500)
C=$(curl -s -b /tmp/ck-3413 -X POST "http://127.0.0.1:3413/api/ai/chat" -H 'Content-Type: application/json' -d '{"message":"hi"}')
[ "$(echo "$C" | jget 'j.code')" = "AI_TIMEOUT" ] && ok "超时：错误码 AI_TIMEOUT" || bad "超时：错误码不对" "$C"
stop_server "$P"

# ---------- 5) 网络不可达 ----------
P=$(start_server 3414 AI_API_KEY=stub-key AI_API_BASE=http://127.0.0.1:3409 AI_TIMEOUT_MS=3000)
C=$(curl -s -b /tmp/ck-3414 -X POST "http://127.0.0.1:3414/api/ai/chat" -H 'Content-Type: application/json' -d '{"message":"hi"}')
[ "$(echo "$C" | jget 'j.code')" = "AI_NETWORK_ERROR" ] && ok "网络异常：错误码 AI_NETWORK_ERROR" || bad "网络异常：错误码不对" "$C"
stop_server "$P"

# ---------- 6) 限流 / 余额 ----------
P=$(start_server 3415 AI_API_KEY=stub-key AI_API_BASE=http://127.0.0.1:3401/ratelimit)
C=$(curl -s -b /tmp/ck-3415 -X POST "http://127.0.0.1:3415/api/ai/chat" -H 'Content-Type: application/json' -d '{"message":"hi"}')
[ "$(echo "$C" | jget 'j.code')" = "AI_RATE_LIMIT" ] && ok "限流：错误码 AI_RATE_LIMIT" || bad "限流：错误码不对" "$C"
stop_server "$P"

P=$(start_server 3416 AI_API_KEY=stub-key AI_API_BASE=http://127.0.0.1:3401/quota)
C=$(curl -s -b /tmp/ck-3416 -X POST "http://127.0.0.1:3416/api/ai/chat" -H 'Content-Type: application/json' -d '{"message":"hi"}')
[ "$(echo "$C" | jget 'j.code')" = "AI_QUOTA" ] && ok "余额不足：错误码 AI_QUOTA" || bad "余额不足：错误码不对" "$C"
stop_server "$P"

echo ""
echo "结果：$PASS 通过 / $FAIL 失败"
[ "$FAIL" -eq 0 ] || exit 2
