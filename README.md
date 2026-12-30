# 智能任务管理系统 · 顾帅涛

低代码开发技术（实践）—— **练习二：智能任务管理系统**（v2 升级版）。

Node.js + Express 提供 API，**Supabase** 存数据，浏览器页面操作。
部署后多人访问数据共享、不丢失。

线上地址：<https://gushuaitao.de5.net/>

## 项目结构

```
task-manager/
├── server.js              # Node.js + Express 后端（API + 托管静态页面）
├── package.json           # 依赖清单
├── vercel.json            # Vercel 部署配置
├── supabase-setup.sql     # 首次建表 SQL（已执行过，勿重复执行第 5 段示例数据）
├── migration-v2.sql       # ⭐ v2 增量迁移（只加两个可选字段，不动老数据）
├── public/
│   ├── index.html         # 页面结构 + 图标库
│   ├── styles.css         # 浅蓝白主题 / 深色主题 / 响应式
│   └── app.js             # 前端逻辑（增删改查、筛选、图表、分页、提醒）
└── README.md
```

## 功能（v2）

**数据统计（全部来自数据库真实数据，无演示数字）**

- 总任务数 / 已完成 / 未完成 / 完成率 四张统计卡，带今日新增、今日完成、逾期数、环比
- 折线图：最近 7 天累计完成率
- 饼图：学习 / 工作 / 健身 / 生活 / 未分类 的任务占比

**任务管理**

- 添加、编辑、删除（删除前二次确认）、标记完成
- 优先级（高 / 中 / 低）、分类（学习 / 工作 / 健身 / 生活）、截止日期
- 搜索（标题模糊匹配）、排序（截止日期 / 优先级 / 创建时间 / 标题）
- 筛选：全部 / 今日 / 待完成 / 已完成 / 已逾期 + 分类筛选
- 分页（每页 5 / 6 / 10 / 20 条，可在设置里改）

**体验**

- 深色模式（偏好存本机）、每日任务提醒（页面内 + 浏览器通知）
- 全部操作有提示条；移动端抽屉式侧边栏；电脑 / 平板 / 手机自适应
- 断网时回退到本地缓存，不会白屏

## 数据库说明（重要）

v2 只做了**增量迁移**，完全不改动已有字段和数据：

```sql
alter table public.tasks add column if not exists category text;
alter table public.tasks add column if not exists completed_at timestamptz;
-- 回填历史完成时间（自动识别完成状态字段叫 completed 还是 is_complete）
```

完整脚本见 `migration-v2.sql`，也可直接在页面顶部的提示条点「复制迁移 SQL」。

- 没执行迁移时：增删改查、统计、折线图都正常，只有「分类」存不进去（页面顶部会有提示）
- 执行迁移后：分类、饼图、按分类筛选、批量归类全部可用
- 迁移执行完**不用重启、不用重新部署**：服务端探测结果缓存 20 秒，过期后自动识别新字段，写分类时还会强制重探一次
- 老任务的「完成时间」为空不影响折线图：前端按「创建当天即完成」处理，不会出现断层
- 密钥只存在于服务端，前端代码里没有任何数据库密钥

## API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/tasks` | 任务列表（兼容旧的 `?priority=高` 参数） |
| POST | `/api/tasks` | 新增 `{ title, priority, category, dueDate }` |
| PATCH | `/api/tasks/:id` | 更新任意字段 `{ completed, title, priority, category, dueDate }` |
| DELETE | `/api/tasks/:id` | 删除 |
| GET | `/api/meta` | 能力探测（数据库当前支持哪些字段） |
| GET | `/api/health` | 健康检查 |

## 本地运行

```bash
npm install
npm start
```

浏览器打开 <http://localhost:3000>（端口可用 `PORT=3210 npm start` 改）。

## 部署

推送到 GitHub（`XDF9070/task-manager-gushuaitao`）后，Vercel 会自动构建部署；
也可在 Vercel → Add New → Project → Import 该仓库，Framework 选 **Other**。

> 💡 必读（P0 安全）：密钥一律走环境变量，代码里不保留任何明文 key。
> Vercel → **Environment Variables** 需要配置：
>
> | 变量 | 必填 | 说明 |
> |---|---|---|
> | `SUPABASE_URL` | ✅ | Supabase 项目地址 |
> | `SUPABASE_SERVICE_ROLE_KEY` | ✅ | **仅服务端**，可绕过 RLS；绝不可出现在前端、仓库、响应里 |
> | `SUPABASE_ANON_KEY` | ⚠️ 过渡 / Realtime | 可发布密钥（`sb_publishable_…` 或 anon key）。**仅用于浏览器端云自习室的 Realtime Presence 公共频道**（真实在线人数与同桌计时）；RLS 收紧后对业务表无权限，不能替代 `SUPABASE_SERVICE_ROLE_KEY`。不配置时云自习室自动降级为本地单人计时 |
> | `SITE_PASSWORD` | ✅ 生产必填 | 未配置时生产环境会直接 503 拒绝服务（fail-closed） |
> | `AI_API_KEY` / `DEEPSEEK_API_KEY` | 可选 | 不配则 `/api/ai/chat` 返回 503 `NO_AI_KEY`，其它功能不受影响 |
> | `TRUST_PROXY` | 可选 | 可信代理跳数；Vercel 默认按 1 跳，本地默认 0（完全忽略 X-Forwarded-For） |
>
> 还需在 Supabase SQL Editor 执行一次 `supabase/security-p0.sql` 收紧 anon 权限。
>
> **本地开发**：把需要的变量写进项目根目录的 `.env.local`（已被 `.gitignore` 忽略），
> `npm start` 时由 `dotenv` 自动加载，不用每次在命令行前面拼一长串环境变量。
> Vercel 上不读该文件，变量仍由平台注入；命令行显式指定的值优先级更高，会覆盖文件里的同名项。

## 常见问题

| 现象 | 原因 & 解决 |
|---|---|
| 页面能打开但列表一直"加载失败" | 数据库凭据没配 / 配错；确认 Vercel 上 `SUPABASE_SERVICE_ROLE_KEY` 已设置并重新部署 |
| 报错含 `row-level security` / `permission denied` | 后端用的是 anon key。改配 `SUPABASE_SERVICE_ROLE_KEY`（service_role 绕过 RLS） |
| 报错含 `relation "tasks" does not exist` | 表没建，执行 `supabase-setup.sql` 第 1 段 |
| 部署后全站 503，提示未配置 SITE_PASSWORD | 生产环境未设密码时的保护机制，配置 `SITE_PASSWORD` 后重新部署 |
| 顶部提示"分类功能待启用" | 还没执行 `migration-v2.sql`，复制页面上的 SQL 到 Supabase SQL Editor 跑一次 |
| 老任务都显示"未分类" | 迁移不会猜分类。在「分类管理」里选「按标题智能识别」再点「一键归类」，识别不出的会保持原样 |

## V3.0 升级内容

V3 是**纯增量升级**：不动原有表结构语义、不清空任何数据，未执行迁移时自动降级为旧功能。

### 新增功能

| 功能 | 说明 |
|---|---|
| 九大视图 | 首页 / 任务管理 / 日历视图 / 看板视图 / AI 任务助手 / 番茄钟 / 数据分析 / 个性化设置，另有今日任务 / 我的计划 / 分类管理 |
| 日历中心 | 月 / 周 / 日三种视图，按截止日期落点 |
| 子任务 | 每个任务可拆多条，带完成进度（1/3） |
| 番茄钟 | 25/5/15 分钟三档，记录落库；可绑定具体任务（计时中锁定、刷新后恢复绑定），专注完成后写入该任务的时长分布 |
| 年度热力图 | 类似 GitHub 贡献图，数据来自 `task_events` 事件表 |
| 重复任务 | 每天 / 每周 / 每月，完成后自动生成下一次，超过终止日期停止 |
| 看板 | 待办 / 进行中 / 已完成三列拖拽，状态真实落库 |
| 数据分析 | 30 天柱状图、每周趋势、分类完成率、月度概览 |
| 备份恢复 | 导出 JSON / CSV（带 BOM 防 Excel 乱码），导入按「标题 + 截止日期」判重，绝不覆盖 |
| AI 助手 | 后端代理调用 DeepSeek，自动带上当前任务清单，能给出排期建议；密钥只存在于服务端 |

### V3.1 界面改版

主界面换成白色卡片式工作台：

- **侧边栏**：白底 + 紫色胶囊选中态，图标按功能着色；底部升级卡与版权信息
- **顶栏**：全局搜索（回车跳到任务管理并过滤，`Ctrl/Cmd + K` 聚焦）、通知铃、头像、新建任务
- **首页**：欢迎横幅 + 四张指标卡（今日任务 / 本周完成 / 专注时长 / 连续打卡，带进度条）
  + 我的任务（全部 / 进行中 / 已完成切换、行内勾选）
  + 迷你日历（周一开头，翻月、点日期跳转日历视图、有任务的日期带点）
  + 迷你番茄钟（倒计时环、一键开始、三档时长）
  + 数据分析（近 7 / 30 / 90 天可切，折线 + 完成数 / 专注时长 / 效率提升）
  + AI 快捷提问卡（预设问题一点直达 AI 对话）+ 个性化设置速览（主题 / 提醒 / 同步状态）
- **深色模式**同步适配为深紫配色，不再是生硬的黑底
- 日历统一按周一起始；修复任务名过长把日历列撑宽、浅色标签对比度不足的问题

### 升级步骤（必做一次）

Supabase → SQL Editor → 粘贴 `supabase/migration-v3.sql` → Run。
脚本是幂等的，可重复执行；只会 `create table` / `add column`，不会删除任何数据。

执行后重启服务，控制台出现「✅ 检测到 V3 迁移已完成」即成功。

### 新增接口

```
GET    /api/meta                    能力探测（前端据此隐藏不支持的功能）
GET    /api/tasks/:id/subtasks      子任务列表
POST   /api/tasks/:id/subtasks      新增子任务
PATCH  /api/subtasks/:id            勾选 / 改名
DELETE /api/subtasks/:id            删除子任务
GET    /api/categories              分类列表
POST   /api/categories              新增分类
PATCH  /api/categories/:id          改名 / 改色
DELETE /api/categories/:id          删除分类
POST   /api/pomodoro                记录一次专注（可带 taskId 绑定任务，任务需在当前数据范围内）
GET    /api/pomodoro/stats          专注统计（含 daily.minutes、byTask 任务排行、byHour 24 小时分布、recent 最近记录）
GET    /api/stats/heatmap           年度热力图
GET    /api/stats/overview          概览统计
GET    /api/review/weekly           每周复盘（周一到周日聚合 + 规则化小结；?week=YYYY-MM-DD 可看历史周）
POST   /api/review/weekly/ai        每周复盘 AI 点评（可选，需 AI_API_KEY）
GET    /api/export?format=json|csv  导出备份
POST   /api/import                  导入备份（merge 判重）
```

### 番茄钟绑定任务与专注时长分布（第 3 步）

专注中心（番茄钟页）现在由三部分组成：

- **绑定专注任务**：计时器下方下拉选择任务（默认「不绑定任务（自由专注）」，分「进行中的任务 / 已完成的任务」两组，可搜索见逾期/今天标记）。开始专注后下拉锁定；完成后以 `taskId` 写入 `pomodoro_sessions`，并计入该任务的专注时长。选择会同时存 `localStorage` 与计时存档，**刷新后自动恢复绑定**；若绑定任务在开始前被删除则自动解绑并提示，避免记录丢失。服务端仍会校验任务归属，跨用户或不存在的任务返回 404。
- **专注时长分布**：右侧三张卡片全部基于真实统计（近 30 天，`GET /api/pomodoro/stats?days=30`）：
  - **近 7 天专注时长**：按天汇总的分钟柱状图（缺失日期补 0，今日高亮）
  - **专注时段分布**：0–23 时 24 根柱，按服务端统一时区（默认北京时间）统计，并给出最常专注时段
  - **任务专注排行**：每个绑定任务的分钟数 / 次数 / 占比条，未绑定任务单列（「未绑定任务」），超过 8 个折叠为「其余 N 个任务」
  - **最近专注记录**：最近 12 条单次专注，显示日期时间、绑定的任务名（未绑定显示「自由专注」）与分钟数
- 计数口径：只统计 `mode = focus`，休息不计入；同一数据范围规则（普通用户只看自己，管理员 `?owner=all` 才汇总全部），复用既有 `pomodoro_sessions` 表，**无需新增迁移**。

相关测试：`node scripts/test-pomodoro-focus.js`（接口，20 项）、`node scripts/test-pomodoro-ui.js`（界面，37 项，需本机 Chrome）。

### 每周复盘与 AI 批量创建任务（第 4 步）

**每周复盘**（数据分析页顶部卡片，数据来自 `GET /api/review/weekly?week=YYYY-MM-DD`）：

- **周期口径**：固定为「周一 00:00 ~ 周日 24:00」（按 `APP_TZ_OFFSET_MIN`，默认北京时间）；可点 ‹ › 查看上一周 / 下一周，未来日期自动收口到本周，非法参数回落今天。
- **5 项指标**：本周完成（与上周对比）、到期完成率、本周新增、到期未完成、专注时长（次数 + 与上周对比）。
- **三块面板**：每日完成柱状图（周一到周日、今日高亮）、完成分类分布、专注投入（总分钟数 + 按任务 Top 3）。
- **文字小结与建议**：服务端按数据生成中文小结与 1~3 条下周建议，**不依赖 AI**，没有数据时也给出中性提示。
- **AI 点评（可选）**：点「AI 点评」后由 `POST /api/review/weekly/ai` 把本周真实统计发给模型生成 150~250 字点评；未配置 `AI_API_KEY` 时返回 503 `NO_AI_KEY` 并只显示提示，不影响上面的数据版；切周会清空上一周点评。
- **统计口径**：完成数优先取 `task_events`（重复任务每次打卡都留痕），缺该表时退回 `tasks.completed_at` 并返回 `degraded.task_events=true`；专注只统计 `mode=focus`；数据隔离沿用 `ownerScope`（普通用户只看自己，管理员 `?owner=all` 才汇总全部）。复用 `tasks / task_events / pomodoro_sessions`，**无需新增迁移**。

**AI 批量创建任务**（AI 助手页「把需求拆成任务」，后端 `POST /api/ai/plan`）：

- 在输入框写一句需求（如「帮我安排明天的六级复习」），点击按钮后由模型拆成 1~5 条任务（标题 / 优先级 / 截止日期 / 补充说明），返回前做 JSON 容错解析、标题去重与字段清洗。
- 前端先展示**预览列表**：可取消勾选跳过、直接修改标题；补充说明以灰色小字展示（仅作参考，任务表暂无描述字段，不随任务写入）。
- 点击「写入任务清单」后逐条调用 `POST /api/tasks`，**同标题已存在自动跳过**，完成后提示「已写入 X 条，跳过重复 Y 条」并跳到任务页。
- 上游报错（密钥无效 / 余额不足 / 限流 / 超时 / 非 JSON 输出）均翻译成中文提示，不会产生脏数据。

相关测试：`node scripts/test-weekly-review.js`（接口，57 项）、`node scripts/test-weekly-review-ui.js`（界面，57 项，需本机 Chrome；内含桩 AI 上游，覆盖周复盘渲染、周切换、AI 点评成功/失败/清空、AI 拆解→改标题→取消勾选→写入→去重与多宽度响应式）。

### AI 助手配置

后端默认使用 DeepSeek（`deepseek-chat`）。**代码里不再有任何默认密钥**，
必须在 Vercel 环境变量里设置 `AI_API_KEY`（或 `DEEPSEEK_API_KEY`），
可选 `AI_MODEL`、`AI_API_BASE`。未配置时 `/api/ai/status` 返回
`configured: false`，`/api/ai/chat`、`/api/ai/plan`、`/api/review/weekly/ai` 返回 503 `NO_AI_KEY`，其它功能不受影响（每周复盘的数据版与文字小结照常可用）。

> 注意：密钥只放环境变量，不要写进代码、不要贴到聊天/截图、不要提交到仓库。

### 时区说明

数据库存 UTC，统计与热力图按自然日归属。默认按北京时间（UTC+8）分天，
避免 0:00–8:00 完成的任务被算到前一天；如需改时区，设置环境变量
`APP_TZ_OFFSET_MIN`（例如 `0` 表示 UTC）。

### 伴学空间（云自习室 / 学习晒图 / 树洞对讲机）

侧边栏「学习陪伴 → 伴学空间」包含三个板块，全部使用真实数据，不再有本地演示假数据：

- **云自习室**：基于 Supabase Realtime Presence 的真实同桌计时。需要服务端配置 `SUPABASE_ANON_KEY`（publishable 公共密钥），前端使用本地 `public/vendor/supabase.js`，不依赖 CDN；未登录 / 未配置密钥 / 连接失败时自动降级为本地单人计时并后台自动重连；专注中刷新页面会自动回到原房间且计时不清零。
- **学习晒图**：标题 + 标签 + 可选图片，点赞、评论、删除都写入 Supabase 新表 `buddy_posts / buddy_post_likes / buddy_post_comments`；图片上传前在浏览器压缩（最长边 1280px、≤ 2 MB），存私有 Storage 桶 `buddy`，页面只使用服务端签发的短时 signed URL。
- **树洞对讲机**：写入 `buddy_vents`，默认匿名（不填昵称统一显示「匿名同学」，不会使用登录姓名），支持标签筛选与删除自己的内容。心情标签共 16 个（焦虑、求助、打气、日常、开心、难过、疲惫、迷茫、吐槽、感谢、平静、充实、期待、孤独、无聊、崩溃），前后端同一份白名单，非法标签自动兜底为「日常」，每个标签有独立配色（浅色 / 深色两套）。

**上线前必做一次**：在 Supabase → SQL Editor 执行 `supabase/migration-v11-buddy-space.sql`（可重复执行，只新建 4 张表与私有桶 `buddy`，不改动任何既有表）。未执行时页面会提示迁移文件名并显示空态，不影响任务 / 番茄钟 / 健身 / 云自习室等其它功能。

环境变量无需新增（沿用 `SUPABASE_URL`、`SUPABASE_SERVICE_ROLE_KEY`、`SUPABASE_ANON_KEY`）；可选 `BUDDY_BUCKET` 覆盖图片桶名（默认 `buddy`）。

新增接口（均需名册账号登录，服务端统一鉴权 + 输入校验 + 限流）：

```
GET    /api/buddy/feed                   读取晒图 + 点赞 + 评论 + 树洞
POST   /api/buddy/posts                  发布晒图（JSON，图片为 data URL，可选）
DELETE /api/buddy/posts/:id              删除晒图（作者本人或管理员）
POST   /api/buddy/posts/:id/like         点赞 / 取消点赞（服务端切换）
POST   /api/buddy/posts/:id/comments     发表评论
POST   /api/buddy/vents                  投递树洞（默认匿名）
DELETE /api/buddy/vents/:id              删除树洞（作者本人或管理员）
```

相关测试：`node scripts/test-buddy-api.js`（接口，46 项）、`node scripts/test-buddy-space-ui.js`（界面，128 项，需本机 Chrome）。

### 自动化测试

```bash
PORT=3100 node server.js                 # 先起服务
node scripts/test-ui.js http://127.0.0.1:3100    # 52 项界面测试
node scripts/test-v3-api.js http://127.0.0.1:3100 # 62 项接口测试
```

两个脚本都会自动创建并清理自己的测试数据，不会污染既有任务。

---

课程：低代码开发技术（实践） · 练习二
