# NarraLeaf Team 2.0 重构策划书：登录后可用的网页前台与管理后台

> 历史设计文档（2026-11-13）。部分实现与界面已随 1.2.0 调整；当前行为以 README 与官网文档为准

日期：2026-11-13　依据：Team `develop_wangzixu`（9d465e3）、Studio `develop_wangzixu`（f6e0aedee）的代码，以及《NarraLeaf 协作功能现状》

## 0. 背景与目标

此前查看项目状态只能打开 NarraLeaf Studio，在无法使用桌面环境时无法确认台词、立绘或项目进度

本次重构将 Team 从无界面的项目服务器扩展为需要登录的网页应用，分为两部分：

- **前台**：面向团队成员，支持移动端访问，用于查看项目与历史、编写批注、管理个人待办
- **管理后台**：面向管理员，用于管理账号、项目、权限、品牌与服务器设置

同时完成两项基础调整：Studio 改为通过浏览器登录（Team 作为 OAuth 2.0 授权服务器），以及统一批注与权限模型

**边界（写入 `docs/architecture.md`）**：网页仅负责查看、讨论与管理，不编辑项目内容。故事、蓝图与资源仍由 Studio 修改。该边界确保版本控制始终只有一个写入方，并避免网页与 Studio 状态不一致

系统包含三个宿主：**Studio（编辑）／网页（查看、讨论、管理）／命令行（脚本与恢复）**

---

## 1. 既有总结核对

以下条目为既有总结中已过时或需要补充的内容，对接时以本节为准：

| 序号 | 既有总结说法 | 实际代码 | 影响 |
|---|---|---|---|
| 1 | Team 已有“项目授权（grants）” | **migration 7 已删除 `project_grants` 表**，当前服务器上每个账号均可访问每个项目；组仅包含 `member` / `admin`（`src/identity/users.ts:179,188`） | 项目级角色需要**重新实现**，不能直接复用（见 §4.6） |
| 2 | `callbackUrl()` 的修复“应合入主线” | 主线仍为 `https://127.0.0.1:${port}`（`src/identity/config.ts:274`）；`src/lore/call.ts:80` 的 identity 仍写死为 undefined | **P0 实测：当 `--hostname` 不是 127.0.0.1 时，所有仓库操作均失败**（§10）。**2026-11-13 已在工作区修复（未提交）**：`callbackUrl` 改为公开地址，启动时自检连通性，compose 增加 `extra_hosts`，提供证书时双方均信任证书链。`call.ts` 未阻塞 Team 自身读取仓库 |
| 3 | Studio 版本 09c51e250 | 当前 HEAD 为 f6e0aedee，新增 14 个提交（安全修复与性能优化），**协作代码未变** | 无 |
| 4 | Studio 登录方式 | 存在两条路径：`vcs/serverPassword.ts` 使用账号密码 POST `/api/studio/v1/sign-in` 换取令牌；或粘贴管理员 mint 的令牌。令牌通过 safeStorage 保存（`vcs/serverTokens.ts`）。登录令牌 30 天、仓库令牌 15 分钟（`src/identity/config.ts:103`），**没有刷新令牌** | 新登录流程替换前一条，后一条保留用于恢复 |
| 5 | — | Studio **未注册任何自定义协议**（没有 `setAsDefaultProtocolClient`），仅处理 `second-instance` | 网页中的“在 Studio 中打开”链接需要新增协议注册 |
| 6 | “Team 不读取 Studio 格式” | 更准确的描述：Team 会**浅读**每个项目，包括工程文件、文件树、资源登记与故事场景列表（`src/projects/content.ts`），基于缓存目录中的裸克隆按需读取文件（`src/projects/cache.ts`），每分钟刷新一次 | 网页查看原始文件可直接复用该读取路径 |
| 7 | — | Team 已有 HTTP 路由器 `src/web/router.ts`，包含四支：发现文档、`/api/studio/*`（仅 sign-in）、blobs、socket | 网页静态资源与新路由均挂载于此 |
| 8 | “蓝图” | 蓝图不是独立文件，**保存在 UI 文档中**（`editor/ui/…`）；故事由 `editor/story/index.json` 与场景文件组成；角色位于 `editor/services/character.json` | 网页查看器按这些路径读取 |
| 9 | 提交历史包含作者 | Team 读取的 `details.author` 仅为 Lore 记录的字符串（`src/projects/read.ts:118`）。**P0 实测：该字段由客户端写入，服务器不校验**；同一账号推送的修订中，作者可能为 `显示名 <邮箱>`、账号 UUID 或任意文本（§10） | 贡献图**不能**直接使用该字段；改为由 Studio 写入账号 id 元数据键，再由 Team 交叉核对（§4.3） |
| 10 | 桌面旧文档 `narraleaf-team-console-plan.md` | 其 D1“前台不浏览内容”与 D4“待办复用 overlay”与本需求冲突 | **本文取代 D1、D4**；activity 表、`thread_seen` 与静态 SPA 打包至 `dist/` 继续沿用 |

既有总结中的其余条目（Lore 的 8 条约束、协议三原则、Live 的“仅主持人修改文档”、teamCall 调用情况、两套批注并存）均已核对代码，无异议

---

## 2. 前台功能

### 2.1 基础功能

**个人主页 `/u/:name`**

- 头像、显示名、简介、所在项目及每个项目中的角色
- **动态时间线**：提交、批注、回复、解决、待办完成、加入项目与 Live 会话；可按项目筛选
- **贡献图**：365 天热力图，按浏览器时区分桶；数据源为提交、批注与待办完成；点击某一天可查看当天条目
- **我的待办**：每条可设置“仅自己 / 项目成员可见”，**由服务器执行过滤**，不依赖前端隐藏。待办可关联某一行或某个资源（带锚点），也可不关联

**项目页 `/p/:id`**

- 概览：简介、封面（取工程图标）、成员、最近动态、待办统计、未解决批注数与翻译进度
- **故事**：大纲、场景列表、按行只读显示（角色名、台词、旁白、折叠指令），每行旁显示批注标记，**可直接编写批注**
- **蓝图**：只读节点图，支持缩放与平移，可展开节点查看属性，并可在节点上编写批注
- **资源**：按分类浏览，图片与音频支持在线预览，显示元数据与引用关系（引用关系可由资源登记读取时显示）
- **角色、变量与本地化键**：只读表格
- **提交历史**：列表与单个修订详情（修改的文件、提交说明）；**可切换至任意修订查看当时的故事与资源**
- **讨论**：项目级讨论串（当前启动器中的讨论功能）
- **待办**：项目看板（待办／进行中／完成），支持指派

**团队与个人设置**

- 团队名、LOGO、主题色、登录页背景与欢迎语（由管理员修改）
- 头像上传与裁剪、显示名、简介、语言与通知偏好（由个人修改）

### 2.2 建议补充的前台功能

| 功能 | 价值 | 优先级 |
|---|---|---|
| **通知中心与 @提及** | 无需打开 Studio 即可获知批注提及、待办指派与回复 | P1 |
| **“在 Studio 中打开”深链** | 在网页中查看某行后，通过 Studio 打开并定位到该行；需要 Studio 注册 `narraleaf://` 协议 | P1 |
| **全局搜索** | 在移动端搜索台词、角色名与资源名 | P1 |
| **移动端优先与 PWA** | 满足无桌面环境的使用需求；PWA 可安装至主屏幕 | P1 |
| **未读与关注** | 关注项目或场景，在新增提交或批注时提醒；跨项目汇总未读 | P2 |
| **审阅请求** | 对修订范围发起审阅，审阅人逐行批注后标记“通过／需修改”；属于轻量审阅，不涉及合并 | P2 |
| **试玩包下载页** | 构建产物上传后，团队成员可在移动端下载 Web 版或安装包（复用 blobs） | P2 |
| **外部通知（Webhook）** | 推送至飞书、Discord 或企业微信群，覆盖新提交、待办到期与审阅请求 | P2 |
| **翻译／配音进度看板** | 显示每种语言、每个场景的完成度与配音缺失行 | P3 |
| **只读分享链接** | 带有效期并限定至某个修订的只读链接，用于外包或发行商；默认关闭，由管理员开启 | P3 |

### 2.3 管理后台 `/admin`（仅 admin 组可见入口）

协议中的 `admin.*` 方法已完整提供，Studio 尚未接入，**后台直接使用现有方法，不新增管理接口**：

- 账号：创建、停用、重置密码、强制登出（递增 `token_epoch`）、查看已登录设备
- 项目：注册、修改显示名、归档、**成员与角色**
- 品牌：LOGO、团队名、主题色
- 安全：签名密钥轮换、证书状态、审计日志（`decisions` 表与 `admin/refusals`）
- 服务器：令牌有效期、协作开关、存储占用、loreserver 健康状态
- 已授权应用与设备：查看持有刷新令牌的 Studio，并支持吊销

---

## 3. 决策

| 决策 | 结论 |
|---|---|
| D1 网页能否编辑内容 | **不能**，仅支持查看、批注、待办与管理 |
| D2 网页内容读取方式 | **服务器仅转发原始文件，不解析**；浏览器通过共享查看包解析与渲染 |
| D3 权限 | **恢复项目级角色** |
| D4 Studio 登录 | **Team 作为 OAuth 2.0 授权服务器**，Studio 为公共客户端（授权码 + PKCE，回调至本机回环地址） |
| D5 批注 | **存在 Team 时以服务器讨论串为准**，项目内文件作为离线缓存及无 Team 时的存储 |
| D6 待办 | **新增 `todos` 表**，不复用 overlay（理由见 §4.4） |
| D7 网页会话 | 同源 HttpOnly Cookie 会话；WebSocket 同源升级携带 Cookie，并校验 Origin |

---

## 4. 技术方案

### 4.1 内容查看：原始文件代理与浏览器端查看包

**服务器**新增只读路由：

```
GET /api/team/v1/projects/:id/raw/:revision/*path
```

- 从 `src/projects/cache.ts` 管理的裸克隆按修订读取文件，**原样返回字节，不解析**
- 鉴权：Cookie 会话或 Bearer；角色至少为 viewer
- 防护：路径规范化后查询文件树（防止 `..`）；单文件大小上限；`Content-Type` 按白名单设置，其余使用 `application/octet-stream` 并添加 `Content-Disposition: attachment`；SVG 与 HTML 使用 `Content-Security-Policy: sandbox`；修订 id 不可变，因此可设置 `Cache-Control: immutable`
- 另新增 `GET …/tree/:revision` 返回文件树（`content.ts` 已有该数据）

**浏览器**使用新包 `@narraleaf/project-view`：

- 从 Studio 的 `src/shared/` 抽取只读部分：故事文档类型与规范化、UI 文档与蓝图节点类型、资源登记、角色与变量类型。**仅抽取纯数据代码，不包含 React 与 Electron**
- Studio 与网页均依赖该包，Studio 改为从包导入，确保两边仅保留一份实现
- 每类文档带 schema 号。遇到更高版本号时整体显示“该修订由新版 Studio 写入，需要更新 Team”，不进行推测性渲染；该行为与 `content.ts` 的降级规则一致
- 蓝图渲染仅绘制节点、连线与属性面板，使用节点注册表中的名称与引脚定义（Studio 的 `project/app/blueprint.js` 可导出注册表，生成 JSON 打入包中）

**设计理由**：服务器仍不解析 Studio 格式，保持“锚点永不解析”与“服务器不随 Studio 升级”两项约束。Studio 修改格式时，仅需发布新版查看包并重新构建 Team 前端，服务端代码无需修改

### 4.2 批注统一

- **关联 Team 的项目**：行级批注写入 Team 的 `threads.*`。锚点约定为 `document = "story:<storyId>"`、`element = <blockId>`、`revision = 当前基修订`；蓝图使用 `document = "ui:<docId>"`、`element = <nodeId>`。锚点字符串约定写入 `@narraleaf/team-protocol` 的共享词汇表，**服务器仍不解析**
- **未关联 Team 的项目**：继续使用 `editor/story-comments.json`（`StoryCommentsService.ts`）
- **迁移**：项目首次关联 Team 时，Studio 提示“将 N 条本地批注上传至服务器”。通过 `comments.client_id` 唯一索引保证重复上传不产生重复记录；上传后本地文件仅作为离线缓存
- 网页与 Studio 读取同一批讨论串，由服务器推送并实时同步，同时解决批注不经 Live 传递的问题

### 4.3 动态与贡献图

新增 migration：

```sql
CREATE TABLE activity (
  id         INTEGER PRIMARY KEY,
  account_id TEXT,              -- 对应不上账号时为 NULL，此时 actor_label 保留原始字符串
  actor_label TEXT,
  project_id TEXT,
  kind       TEXT NOT NULL,     -- commit | thread | comment | resolve | todo-done | join | live
  ref        TEXT,              -- 修订 id / thread id / todo id，用来跳转，不存正文
  at         INTEGER NOT NULL
);
CREATE INDEX activity_by_account ON activity(account_id, at);
CREATE INDEX activity_by_project ON activity(project_id, at);
```

- **提交活动**：`src/projects/refresh.ts` 每分钟刷新时，发现新修订即写入一行 `commit`。依据 P0 实测（§10），`committed-by` 由客户端写入，因此采用以下归属规则：
  1. Studio 提交时在修订元数据中写入 `narraleaf-account = <令牌 sub>`（与 `committed-by` 放在同一处）；已登录时写入，离线时不写入
  2. Team 读取该键，并确认推送窗口内存在该账号对该仓库的令牌交换或访问检查记录（`decisions` 表与 auth 日志）后，才视为“已核实”，计入该账号贡献图
  3. 缺少该键或核对不一致时，`account_id` 留空，`actor_label` 保存 `committed-by` 原文；时间线显示原文名称并标记“未核实”，不计入任何账号贡献图
  4. 可选增强：让 loreserver 的访问检查包含读写区分与修订 id，实现逐修订精确归属；需确认 Lore 是否支持，不作为前置依赖
- 批注、待办等活动在对应方法中同步写入
- 贡献图 `activity.heatmap({ tzOffsetMinutes })` 按客户端时区分桶
- 可见性：仅返回调用者有权查看的项目的活动。私密待办的完成**不计入**他人可见的时间线，但计入本人贡献图

### 4.4 待办：新增 `todos` 表

旧计划复用 overlay 不可行：“是否显示给团队成员”需要服务器过滤，而 overlay body 不由服务器读取，也没有按人可见的概念

```sql
CREATE TABLE todos (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, assignee_id TEXT,
  project_id TEXT,                 -- NULL 表示个人待办，不属于任何项目
  document TEXT, element TEXT, revision TEXT,   -- 可选锚点，不解析
  title TEXT NOT NULL, body TEXT, status TEXT NOT NULL,  -- open | doing | done
  visibility TEXT NOT NULL,        -- private | project
  due_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, done_at INTEGER
);
```

协议新增 `todos.list / create / update / delete`，新增能力 `todos`，topic 为 `account:{id}/todos` 与 `project:{id}/todos`。overlay 保持“附加在修订上的数据”的原有定位

### 4.5 品牌与头像

- 品牌保存在 `settings` 表（`team.name`、`team.accent`、`team.logo` 保存 blob id）。发现文档包含团队名与 LOGO 地址，**Studio 启动器的服务器卡片可显示 LOGO**
- 头像：`users` 新增 `avatar_blob` 与 `bio` 两列。上传使用现有 blobs 存储；服务端解码后重新编码为 256×256 WebP（同时移除 EXIF，防止恶意图片），大小上限 2MB
- 协议中的 `members.list` 与评论作者包含 `avatarUrl`，Studio 的批注与在场列表同步显示头像

### 4.6 项目级角色

```sql
CREATE TABLE project_members (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       TEXT NOT NULL,    -- owner | editor | reviewer | viewer
  added_by TEXT, added_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, user_id)
);
```

| 角色 | 仓库 | 批注 | 待办 | 管理成员 |
|---|---|---|---|---|
| owner | 读写 | ✓ | ✓ | ✓ |
| editor | 读写 | ✓ | ✓ | — |
| reviewer | **无**（网页查看） | ✓ | ✓ | — |
| viewer | **无**（网页查看） | 只看 | 只看自己的 | — |

（2026-11-13 确定：由于 loreserver 不区分读写，reviewer 与 viewer 在仓库层不是成员，只能通过 Team 读取项目。已实现：migration 12、`src/projects/members.ts`、四个授权应答与协议可见性检查）

- ⚠ **实测（2026-11-13，§10 实测三）：loreserver 0.8.6 不区分读写**。将令牌与权限应答中的权限全部改为仅 `read` 后，推送仍然成功。其实际执行的只有“是否为成员”：Team 应答 denied 的项目无法打开。因此 reviewer 与 viewer 的“只读”无法在仓库层拦截，只能通过 Studio 界面限制，并由 Team 事后发现（见 §10）
- 服务器级 `admin` 视同所有项目的 owner
- **迁移**：将现有账号全部以 editor 身份加入每个现有项目，升级后行为保持不变。可新增设置项“新账号默认加入所有项目”，兼容现有小团队用法
- loreserver 询问“该令牌能否写入该仓库”时按角色应答，替换 `registry.ts` 中“全员可访问”的现有规则
- 协议：`projects.list` 仅返回具有成员身份的项目；`members.*` 增加 `role`；hello 帧提供当前账号在各项目的角色，**Studio 按角色隐藏不可执行的操作**（例如 reviewer 不显示“提交”按钮）
- 本项调整推翻 migration 7 的裁决，`docs/architecture.md` 需说明理由：网页、外包与审阅场景下，“全员可见”已不适用

### 4.7 前端工程

- Vite + React + TypeScript，位于独立目录 `web/`。构建产物输出至 `dist/console/`，与 `nlteam.js` 一同构建。**运行时依赖仍仅有 koffi**
- 路由：`/` 跳转个人主页；包含 `/login`、`/u/:name`、`/p/:id/...`、`/notifications`、`/settings`、`/admin/...`、`/oauth/...`（授权页）
- 数据：登录后连接**同一条** `/api/team/v1/socket`，使用现有协议方法，不新增另一套 REST。REST 仅新增登录与登出、OAuth 端点、原始文件与文件树、上传
- 移动端优先的响应式布局，增加 PWA manifest。视觉复用 Studio 设计令牌（见 §4.8），不复用组件
- 国际化复用 Team 的 `src/i18n`（zh/en/ja）

### 4.8 界面与视觉风格

**原则：页面结构与交互参考成熟产品，视觉完全采用 NarraLeaf 设计规范**。网页是 Studio 的延伸，在两类宿主间切换时应保持同一产品体验

**参考对象（各取所需部分）**

| 产品 | 参考内容 | 应用位置 |
|---|---|---|
| Gitea / Forgejo | 自部署产品骨架：项目页标签、提交历史、修订详情、后台分区 | 项目页、历史、管理后台 |
| GitHub | 个人主页、贡献图、动态；逐行审阅与“建议修改” | 个人主页、审阅请求 |
| Linear / Plane | 高密度且清晰的列表；Inbox 式通知；⌘K 命令面板；待办状态与指派 | 通知、待办、全局搜索 |
| Figma | 评论锚定至可缩放平移的画布，支持移动端查看与回复 | 蓝图批注 |
| Frame.io | 素材审阅：评论锚定至图片或音频时间点，标记通过或需修改 | 资源页、资源需求单 |
| ShotGrid / ftrack | 制作管理：资源需求、指派、进度看板 | 需求单、翻译与配音进度 |
| 飞书文档 | @提及与推送，移动端阅读与评论 | 移动端、通知 |

**NarraLeaf 设计令牌（来自 Studio `docs/design-system.md` 与 `src/renderer/styles/styles.css`）**

- 品牌色 `#40a8c4`（Leaf teal），两个主题同值；用于填充（主按钮、选中背景、贡献图、焦点圈）
- 主色上的文字使用 `on-primary`，普通表面上的强调色文字使用 `primary-ink`，按主题调整至 AA 4.5:1（亮色主题为 `#2d768a`）。团队自定义主题色时沿用 `@shared/constants/accent` 的 `accentInk` / `accentForeground` 计算
- 语义色：`binding #7e70c2`（审阅者、实时会话、故事指令行）、`danger #da6958`、`success #6db094`、`warning #ccaa5c`
- 5 级表面：canvas → sunken（标题栏、侧栏）→ surface（主体）→ raised（卡片、批注栏）→ overlay（弹窗、菜单）。默认暗色，提供完整亮色主题
- 文字三级：`fg` / `fg-muted` / `fg-subtle`；分隔线使用半透明 `edge` / `edge-subtle`
- 圆角：控件 `rounded-md`，浮层 `rounded-lg`，头像与 pill 使用 `rounded-full`
- 故事行高沿用 `--nl-story-row-box`（28px），保持网页与 Studio 故事视图一致

**落地方式**

- 将 Studio `tailwind.config.js` 的 token 定义与 `styles.css` 变量抽取为共享包 `@narraleaf/design-tokens`，Studio 与网页共同引用
- 主题：Studio 通过 Electron 切换系统主题；网页使用 `prefers-color-scheme`，并提供手动切换（写入根元素 class）。CSS 写法保持不变
- 组件：仅共享 token 与视觉语言。网页组件按触控尺寸重新实现（点击区域至少 40px），桌面宽度下提高密度

**画面清单（草图方向已确认）**

1. 个人主页：头像、各项目角色、贡献图、动态与我的待办（团队可见或仅自己）
2. 项目 · 故事：左侧项目导航，中间只读故事行与修订切换，右侧批注栏，右上角“在 Studio 中打开”
3. 移动端：底部五个标签（首页、项目、通知、待办、我），通知页与资源网格页
4. 管理后台：左侧分区，项目成员与角色表，存储、在线客户端、证书状态
5. Studio 授权页：团队 LOGO 与 NarraLeaf 图标并排，列出允许与不允许的操作，提供允许或取消，并提示可随时撤销

---

## 5. 登录流程重构：Team 作为 OAuth 2.0 授权服务器

### 5.1 网页登录

- 账号密码登录，复用 `src/identity/passwords.ts`（scrypt）与 `signin.ts` 的限速器；可选 TOTP 两步验证
- 新表 `web_sessions(id_hash, user_id, created_at, last_seen_at, expires_at, user_agent)`。Cookie 设置为 `HttpOnly; Secure; SameSite=Lax`，滑动续期，可吊销
- CSRF：所有写操作经 WebSocket（升级请求校验 Origin）；REST 写操作要求自定义请求头与同源校验
- 本项改写“无会话可登出”的原则，需在 `docs/security.md` 中说明：网页需要会话，Studio 与命令行继续使用无状态令牌

### 5.2 Studio 登录（RFC 8252：原生应用使用授权码 + PKCE）

```
作者在 Studio 输入服务器地址（或者在网页上点「在 Studio 中连接」）
  → Studio 读 /.well-known/nlteam（新增 authorization_endpoint / token_endpoint / device_endpoint）
  → Studio 在 127.0.0.1 随机端口开一个临时监听，生成 code_verifier 和 state
  → 打开系统浏览器：https://team.example/oauth/authorize?client_id=narraleaf-studio
       &redirect_uri=http://127.0.0.1:<port>/cb&code_challenge=…&state=…
  → 浏览器里：未登录时先登录（复用网页会话），然后显示授权页
       「允许『小王的 MacBook』上的 NarraLeaf Studio 访问 <团队名>？」
  → 跳回 127.0.0.1/cb?code=…，Studio 用 code + verifier 换令牌
  → 取得 access_token（沿用现有 JWT，声明不变，loreserver 不受影响）
       + refresh_token（只存哈希，每次使用就轮换，绑定设备名）
```

- 公共客户端，不需要 client secret。`client_id` 固定，回调仅接受 `127.0.0.1` / `[::1]` 回环地址（RFC 8252 §7.3 允许任意端口）
- access_token 有效期从 30 天缩短至 1 小时，Studio 使用 refresh_token 静默续期。`token_epoch` 吊销机制保留，刷新时同样检查
- 新表 `oauth_grants(id, user_id, client_id, device_name, refresh_hash, created_at, last_used_at, revoked_at)`，网页“已登录设备”直接读取该表
- Studio 侧：`serverPassword.ts` 替换为 `serverOAuth.ts`；`serverTokens.ts` 继续使用 safeStorage 保存，并增加 refresh_token

### 5.3 连接链接与备用路径

- **连接链接**：网页“在 Studio 中连接”生成 `narraleaf://team/connect?server=nlteam%3A%2F%2Fteam.example%3A54080`。Studio 注册协议：macOS 处理 `open-url`，Windows 与 Linux 从 `second-instance` 的 argv 读取。打开后进入 §5.2 流程
- **深链**：`narraleaf://team/open?server=…&project=…&doc=story:…&element=…` 打开项目并定位至对应行。Studio 打开前**必须确认**服务器与项目均已连接，否则仅提示，不自动连接，防止钓鱼链接
- **设备码（RFC 8628）**：本机无法打开浏览器时（远程桌面或浏览器位于其他设备），Studio 显示 `ABCD-EFGH` 与网址，用户在另一台设备登录网页并输入代码
- **恢复路径**：保留 `nlteam token mint --root` 与粘贴令牌方式
- **兼容性**：`POST /api/studio/v1/sign-in` 保留一个大版本并标记为 deprecated。发现文档新增能力 `oauth`；Studio 检测到 `oauth` 时使用浏览器登录，未检测到时回退至密码登录

### 5.4 证书：需优先解决的实际问题

浏览器不信任 Team 自签 CA 时会显示安全警告，并阻断 OAuth 跳转

- 推荐方案：正式部署使用受信证书（`src/tls/supplied.ts` 已支持 `--tls-cert`），文档提供 Caddy 反向代理与 ACME 示例
- 内网自签：网页登录页提供 CA 下载与各平台安装说明；令牌中的 `authority_sha256` 继续供 Studio 使用
- 同时修复 `callbackUrl()`（§1 第 2 条），并实测 Lore 的 `authLoginWithToken` 在 https authUrl 下的真实 JWT 路径（现状文档 §1 第 8 条）

---

## 6. Studio 侧协作增强

按实施成本与团队收益排序。标 ★ 的项目依赖本次服务器改动

**P1：与网页同步上线**

1. ★ **行级批注接入 Team 讨论串**（§4.2），统一数据源，实现 Studio 与网页互通
2. ★ **@提及与 Studio 内通知**：标题栏铃铛，点击跳转至对应行；跨项目未读汇总显示在启动器
3. ★ **行级待办与指派**：故事行与蓝图节点右键菜单提供“新建待办并指派给…”
4. ★ **浏览器登录、连接链接与深链**（§5）
5. ★ **按角色限制界面**：reviewer 进入“审阅模式”，仅可批注；编辑器只读
6. **提交时关联待办**：提交对话框列出“我负责的未完成待办”，勾选后提交即完成，并在动态中关联该修订

**P2：提升实时协作**

7. **Live 在场光标与选区**：在故事行、蓝图节点显示其他成员的位置与颜色（使用现有 `live.say` 负载，不修改服务器）
8. **Live 聊天与“跟随某人”**：跟随模式下自动跳转至对方正在查看的场景
9. **软锁提示**：不在 Live 中时，通过 `clients.announce` 携带“正在编辑的文档”；他人打开同一章时提示“某成员 10 分钟前修改过本章”
10. **建议修改**：`comments.suggestion` 字段已存在（64KB）；审阅者可提交“改成这样”，作者可采纳该建议并生成普通编辑
11. ★ **审阅请求**：选择修订范围发起审阅，审阅人在 Studio 或网页逐行批注，并标记“通过／需修改”
12. **提交前提醒**：待提交场景存在未解决批注，或他人刚推送高风险冲突修改时，提交前给出提示

**P3：生产流程**

13. ★ **资源需求单**：编剧在指定行标记“需要立绘：xx 哭泣差分”；美术在网页看板接单，上传资源后自动关联回对应行
14. ★ **翻译与配音分配**：按语言与场景分配成员，进度汇总至网页看板
15. ★ **里程碑与版本标签**：为修订添加“Demo 1”等标签，网页可按标签切换查看
16. ★ **Webhook**：推送至飞书、Discord 等群组
17. **Live 会话重基至新修订**（当前遇到该情况会拒绝）

---

## 7. 分阶段路线

每个阶段结束需通过：`npm run typecheck / test / lint`，执行 `npm run contract` 后确认 `git diff --exit-code`，并保证 Studio 的 `teamContract.test.ts` 通过

| 阶段 | 内容 | 验收 |
|---|---|---|
| **P0 决策与实测**（数日） | 将 D1–D7 写入 `architecture.md` 与 `security.md`；~~实测提交作者与账号对应关系；实测真实 JWT 登录路径~~（2026-11-13 已完成，见 §10） | 文档合入；两项实测有结论 ✅ |
| **P1 基础能力** | 修复 `callbackUrl` 与 `call.ts` identity；`project_members` 迁移；`web_sessions`；`/console/*` 静态服务；Cookie 登录；同源 WebSocket；抽取 `@narraleaf/design-tokens` 并搭建网页外壳 | 浏览器可登录并连接 socket 收到 hello；升级后旧账号对旧项目权限不变 |
| **P2 OAuth** | authorize/token/device 端点、授权页、`oauth_grants`、刷新令牌轮换；Studio 的 `serverOAuth.ts` 与协议注册 | Studio 输入地址 → 浏览器登录 → 返回 Studio 已登录；吊销设备后 Studio 下次刷新被拒；没有 `oauth` 能力的旧服务器仍可使用密码登录 |
| **P3 内容查看** | raw/tree 路由；`@narraleaf/project-view` 包，Studio 改为从包导入；网页故事、蓝图、资源、历史查看 | 移动端可查看任意修订的故事与蓝图；新 schema 显示降级提示；路径穿越测试被拒绝 |
| **P4 协作数据** | `activity`、`todos`、通知、头像、品牌；协议扩展与契约重新生成 | 个人主页时间线、贡献图与待办可见性正确；私密待办对他人不可见（协议层测试） |
| **P5 批注统一** | Studio 行级批注接入 Team、本地批注迁移、网页写批注 | Studio 批注在网页立即可见，网页批注在 Studio 立即可见；重复迁移不产生重复条目 |
| **P6 管理后台** | 账号、项目和成员、品牌、安全、设备 | 全部使用现有 `admin.*` 方法；非 admin 账号无法进入入口，也无法调用方法 |
| **P7 Studio 增强** | §6 的 P1 剩余项，随后实施 P2 | 逐项验收 |

---

## 8. 风险

| 风险 | 缓解 |
|---|---|
| 自签证书阻断网页与 OAuth | 按 §5.4 处理；`nlteam up` 检测到未配置受信证书时输出引导 |
| 查看包与 Studio 格式漂移 | 包从 Studio 的 `shared/` 抽取并在两边共用；schema 号降级；CI 使用 Studio 示例工程验证查看器 |
| 原始文件路由形成泄露面 | 按角色鉴权、路径规范化、类型白名单、审计日志记录读取 |
| 恢复角色破坏现有部署 | 迁移时全员默认 editor；增加“新账号默认加入所有项目”开关 |
| 深链被用于钓鱼 | 仅对已连接服务器生效，打开前确认 |
| 网页演变为第二个 Studio | 将 D1 写入 `architecture.md`，修改该边界需先更新文档 |
| 协议版本跨仓库不同步 | `TEAM_PROTOCOL_VERSION` 升至 3；契约由 Team 生成后同步至 Studio，两边同时发版 |

## 9. 明确不做

- 网页编辑故事、蓝图或资源；网页合并或解决冲突
- CI 与构建流水线（试玩包仅支持上传与下载）
- 公开注册（账号仍由管理员创建）
- Team 作为第三方应用的通用 OAuth 提供方（第一版客户端仅支持 Studio；后续再评估）
- 完整 issue 系统（里程碑、标签体系、状态机）。待办与审阅请求已满足需求

---

## 10. P0 实测记录（2026-11-13）

**环境**：Team 主线 9d465e3，Node 24.19，内嵌 loreserver 0.8.6（darwin-arm64），`nlteam up --hostname localhost`，存储根位于临时目录；两个账号 `ada`（admin）与 `bob`（member）。客户端使用 Studio f6e0aedee 自带的远程集成测试（`LORE_TEST_TOKEN` / `LORE_TEST_AUTH` / `LORE_TEST_REMOTE`），覆盖 Studio 真实的 `signInToServer` → Lore `authLoginWithToken` → 建库 / 推送 / 克隆 / 同步代码。历史作者通过 Team 协议 `projects.history` 读取

### 实测一：真实 JWT 登录路径

| 步骤 | 结果 |
|---|---|
| `POST /api/studio/v1/sign-in` 换取令牌 | ✅ 200。声明包含 `sub`、`name`、`preferred_username`、`groups`、`authority_sha256`；账号未填写邮箱时**没有 `email` 声明** |
| Lore `authLoginWithToken`（https authUrl） | ✅ `serverSession.integration.test.ts` 5/5 通过，包括“使用真实令牌登录并在存储中找到账号” |
| 登录后建库、推送（**主线代码**） | ❌ 全部失败：`repositoryCreate: connecting to remote: No token stored` |
| 原因 | loreserver 配置中的 `auth_url` 写为 `https://127.0.0.1:41402`（`callbackUrl()`），但令牌与客户端会话记录在 `https://localhost:41402` 下；客户端按服务器返回的地址查找令牌，无法找到。改用 127.0.0.1 登录同样失败，因为令牌声明为 localhost |
| 将 `callbackUrl()` 改为返回 `authUrl(config)`（仅修改临时副本，未修改仓库） | ✅ `remote.integration.test.ts` 6/7、`syncMergeAuthor.integration.test.ts` 2/2 通过。唯一失败用例在断言中写死 `127.0.0.1`，属于测试本身问题 |

**结论**：

- 真实 JWT 登录路径本身可用（Lore 接受 https authUrl；在 macOS 上设置 `SSL_CERT_FILE` 指向 Team 的 CA 即可，**无需修改钥匙串**）
- 但**主线 Team 只要 `--hostname` 不是 127.0.0.1（即所有真实部署），登录后每次仓库操作均失败**。`callbackUrl` 修复是 P1 首要任务，并需增加回归测试：使用非 127.0.0.1 主机名启动服务，执行一次建库与推送
- 附带发现：每个推送或同步用例耗时约 30 秒，疑似触发固定超时，P1 需调查（可能与 loreserver 的 `flush_delay_seconds: 10` 或通知超时有关）
- 关于 `src/lore/call.ts:80` 写死 identity：Team 自身读取器可克隆并读取历史（`cache/projects/*.ready` 均存在，`projects.history` 有数据），**未构成阻塞**，可降级为代码清理
- 现状文档称“`nlteam up` 接收 SIGINT 后进程不退出”：本次两次 SIGINT 均正常退出（exit 0），**未复现**

### 实测二：提交作者与 Team 账号对应关系

Studio 写入作者的方式（`VcsManager.resolveIdentity` / `onlineIdentity`，`serverSession.ts:123`）：

- 普通提交：已登录时使用令牌中的 `显示名 <邮箱>`（无邮箱时仅显示名），否则使用本地设置 `versionControl.authorName`
- 需要联网的操作（同步时自动生成的合并等）：写入**账号 UUID**，之后 Studio 通过 `attributeAutomaticMerge` 改回作者名

Team 读取到的 `by`（均为 `bob` 使用同一令牌推送）：

| 项目 | 修订 | `by` |
|---|---|---|
| author-… | from b / base | `spec@narraleaf` |
| diverge-… | from b | `dcc525cd-58bd-…`（bob 的账号 UUID） |
| diverge-… | first | `test@narraleaf` |
| roundtrip-… | from the clone | `dcc525cd-58bd-…` |
| roundtrip-… | first | `test@narraleaf` |

**结论**：

- `committed-by` 是**由客户端写入的字符串，loreserver 与 Team 均不校验**。`bob` 推送的修订可署名任意名称
- 同一账号的提交作者字段可能为 `显示名 <邮箱>`、账号 UUID 或旧本地作者名，三种形式并存
- Team 能确定的信息仅为“哪个账号在何时使用令牌访问了哪个仓库”（auth 日志中的 `exchange` / `check`，`decisions` 表），但这些记录不区分读写，也不包含修订 id
- 因此贡献图**不能**按 `committed-by` 统计。采用 §4.3 方案：Studio 写入 `narraleaf-account` 元数据键，Team 使用访问记录交叉核对；核对不一致时标记“未核实”，不计入任何账号。此外，Studio 应在登录后补全邮箱与显示名（建议账号必须填写邮箱），保持作者名显示一致

### 遗留内容

- 临时存储根、打过补丁的构建副本与测试脚本均位于 Claude 临时目录，未修改本仓库代码
- 测试在服务器上登记了 7 个 `*-mwew…` 项目，均位于临时存储根，删除目录后即清除
- Lore 在本机用户级会话存储中保留了一条 `lore://localhost:41337` 下 `bob` 的登录记录（测试账号，服务器已停止）

### 实测三：loreserver 是否区分读写（2026-11-13）

方法：在临时副本中将 `PROJECT_PERMISSIONS` 改为仅 `["read"]`。登录交换得到的令牌、`CheckUserPermission` 与 `LookupUserPermissions` 应答均只包含读权限，随后运行 Studio 的“克隆并来回推送”与“拒绝分叉推送后同步合并”两个用例

结果：**两个用例均通过，推送成功**。auth 日志仅有 `check … allowed` 与 `multiresource … allowed`，loreserver 从未询问“能否写入”。该结果与 `src/projects/registry.ts` 注释中的“repository authorizer never looks at the verbs”一致

结论：

- 仓库层能够执行的只有**成员资格**：不是成员则 denied，无法打开
- “只读角色不能推送”无法实现，除非 Lore 后续支持按动词授权
- 可选方案：(a) reviewer/viewer 在仓库层仍可写入，仅在 Studio 界面隐藏提交与推送，Team 在刷新时发现非可写角色推送的修订后记录审计并通知 owner；(b) 只读角色不授予仓库访问权，仅允许网页查看（网页读取 Team 自身检出，无需其仓库权限），批注与待办均通过协议处理；(c) 第一阶段仅实现成员资格，角色延后

---

## 11. 进度（2026-11-14）

| 阶段 | 状态 | 说明 |
|---|---|---|
| P0 | ✅ | 决策写入 architecture/security；三项实测记录于 §10 |
| P1 | ✅ | 项目角色（migration 12）、成员管理协议、项目事件仅发送给相关账号；`web_sessions`（migration 13）、Cookie 登录、同源 WebSocket、`/console` 静态服务、`@narraleaf/design-tokens` 与网页外壳；HTTP/2 上非 gRPC 请求改走网页处理器（浏览器协商 h2，否则网页不可达） |
| P2 | ✅ | OAuth：授权码 + PKCE、设备码、刷新令牌轮换与重放检测（migration 14）；令牌带 `grant` 声明，吊销设备立即生效；访问令牌沿用登录令牌时长（会话每次调用均校验过期，1 小时会导致 Studio 每小时断线）；Studio“在浏览器中登录”、后台续期、`narraleaf://` 连接链接 |
| P3 | ✅ | `tree`/`raw` 只读路由；`@narraleaf/project-view` 读取故事、角色、资源与蓝图；网页故事、蓝图、资源与历史查看器。“Studio 从包导入”改为 schema 版本握手：Studio 导出 `projectSchemas.json`，Team 复制为 `project-view/studio-schemas.json` 并测试读取上限一致（Studio 不需要只读视图模型，漂移点为版本号） |
| P4 | ✅ | 动态、贡献图、待办、通知、头像（migration 15）；网页主页、待办看板、通知铃与个人设置。头像由浏览器裁剪重编码，服务器仅校验格式与大小（无图像库） |
| P5 | ✅ | Studio 行级批注与 Team 讨论串双向同步（clientId 幂等）；网页按行写批注；查看者不能写；修复按 id 读写讨论串时未校验项目可见性的问题 |
| P6 | ✅ | 网页管理后台：账号、项目成员、品牌（主题色/LOGO）与设置、签名密钥与审计、服务器状态；`admin.brand.set` |
| P7 | ✅ | Studio 通知铃、行待办转为项目待办、角色提示；**提交时关联待办**（`doneRevision`，migration 16）；**软锁提示**（`clients.announce` 的 `editing`）；**提交前提醒**；**Live 光标、聊天与跟随**（独立 `cursor`/`chat` 负载，不经主持方）；**建议修改**（`kind: "suggestion"` 讨论串，采纳后转为普通编辑并标记为已解决）；**评审请求**（`reviews.*`，网页评审页、Studio 面板发起、通知直达网页）；**资源需求单 / 翻译与配音分配**（待办 `kind`=asset/translation/voice + `locale`，migration 17；Studio 行弹窗与面板发起，网页看板按类型筛选并显示各语言进度）；**里程碑**（`milestones.*`，网页历史页打标签）；**Webhook**（`admin.webhooks.*`，JSON 签名或 Slack/Discord/飞书文本，网页管理后台）；**Live 重基**（主持方“移到最新版本”：记录并推送、关闭旧房间并开启新房间，成员收到 `moving` 后自动加入新房间）。已知局限：蓝图光标仅到文档级；资源需求单完成时尚未自动关联上传的资源文件（协议已有 `asset` 字段，界面未接入） |

锚点约定（Studio 与网页共用，服务器不解析）：故事行 `document = story:<storyId>`、`element = <sceneId>/<blockId>`；蓝图节点 `ui:<blueprintId>` / `<graphId>/<nodeId>`
