# claude.md

> **规则生效标识**: 本文件规则 [引用:projects/002-内容/002-08-印尼团战服官网/claude.md] 已被读取并应用于当前任务。

## 项目信息

| 项目 | 内容 |
|------|------|
| 编号 | 002-08 |
| 名称 | 印尼团战服官网 |
| 父项目 | 002-内容 |
| 用途 | 恐龙岛（Dinosaur Island）官方充值中心静态站：首页 / 登录 / 注册 / 找回密码 / 改密 / 订单列表 / 公告 / 活动 / 客服 / 404 / 维护页 |
| 创建时间 | 2026-12-10 |
| 前身 | `projects/002-内容/002-03-官网设计/designs/`（**已冻结，不再维护**） |

## 技术栈

| 项 | 值 |
|----|----|
| 形态 | 纯静态 HTML + CSS + 原生 JS（无构建、无框架、无 npm） |
| 共享内核 | `assets/js/core.js`（SITES 站点常量 / 四语 I18N / 主题 / 菜单 / 认证渲染） |
| API 封装 | `assets/js/api-client.js`（13 接口 + 会话 + 超时 + 错误文案） |
| 打点 | `assets/js/analytics.js` |
| 部署 | UCloud US3 对象存储（`build/upload-us3.py`） |

## 站点架构（双站共用一套代码）

| 维度 | VN 站 | ID 站 |
|------|-------|-------|
| 品牌 | ĐẢO KHỦNG LONG | DINOSAUR ISLAND |
| 域名 | `daokhunglong.vn` | `dinoraid.com` |
| `dialCode` | `84` | `62` |
| 语言白名单 | `vi` / `zh` / `en`（默认 `vi`） | `id` / `zh` / `en`（默认 `id`） |
| 货币 | VND | IDR |
| 发码渠道 | Zalo | WhatsApp |
| 切换方式 | URL `?site=vn|id`，持久化 `localStorage.dkl_site` | 同左 |

站点常量唯一事实源：`core.js` 的 `SITES` 对象。

## 目录结构

```
002-08-印尼团战服官网/
├── claude.md                 ← 本文件
├── index.html                ← 首页 / 充值中心（商品档位 + 充值 popup）
├── login.html                ← 登录
├── auth-register.html        ← 注册（手机验证码三步）
├── auth-forgot.html          ← 找回密码（resetToken 链路）
├── auth-change.html          ← 修改密码 / 认证手机
├── orders-page.html          ← 订单列表（myOrders + pageToken 分页 + 状态筛选）
├── news.html / news-detail.html
├── events.html / events-detail.html
├── support.html              ← 客服
├── sitemap.html              ← 页面地图
├── maintenance.html          ← 维护页
├── 404.html
└── assets/
    ├── js/core.js            ← 全站内核（SITES / I18N / 主题 / 语言 / 站点）
    ├── js/api-client.js      ← API 封装（唯一网络出口）
    ├── js/analytics.js
    ├── css/
    ├── logo-*.webp
    └── ...
```

## API 契约（test 环境）

| 项 | 值 |
|----|----|
| Base | `https://test.userapi.dinoraid.com/v1` |
| 文档 | `https://test.userapi.dinoraid.com/v1/reference` |
| 认证 | **仅 `AuthToken` 头，值原样（不加 `Bearer`，禁止 `Authorization`）** |
| 已废弃头 | `X-Country`、`Authorization`（全站已删除） |

### 关键接口约定

| 接口 | 请求 | 说明 |
|------|------|------|
| `POST /sendPhoneCodeRegister` | `{phone, countryCode}` | 注册发码 |
| `POST /sendPhoneCodeChgPwd` | 无 body | 改密发码，号码取库 |
| `POST /sendPhoneCodeFindPwd` | `{username, phone, countryCode}` | 找回发码，响应含 `resetToken` |
| `POST /register` | `{username, password, verificationCode}` | **无 `phone` 字段** |
| `GET /getProducts` | `query countryCode`（**必填**） | 商品列表 |
| `GET /getServers` | 无参 | 区服列表（全局配置） |
| `POST /changePassword` | `{verificationCode, newPassword}` | 找回场景用 `opts.token` 放 `AuthToken` |
| `POST /createOrder` | `{productId, gameServerId}` + `Idempotency-Key` | 下单 |

## 边界约束（强制）

| 规则 | 说明 |
|------|------|
| **禁止 mock 商品** | 商品 / 区服 / 订单名称必须来自 API；`SITES.*.tiers`、`NO_API`、`normStaticTiers` 已全部删除，不得恢复 |
| **三态渲染** | 商品区：`loading`（骨架）→ `ok` / `empty` / `error`（含重试按钮）；区服下拉：加载中 / 失败可重试 / 空态 |
| **请求竞态** | 商品 / 区服请求必须带 `prodSeq` / `srvSeq` 序号校验，丢弃过期响应 |
| **超时** | `api-client.req()` 统一 10s `AbortController` |
| **切站重拉** | 站点 / 语言切换后清空缓存并全量重拉商品 + 区服 + 订单 |
| **转义** | API 数据渲染前必须过 `DKL.esc()` |
| **i18n** | 四语齐备（zh / vi / en / id），禁止只改中文 |
| **残留静态内容** | 公告（`announce.*`）、活动（`featured.*`）、新闻卡片、下载按钮无对应接口，属内容占位，非数据回退 |

## 部署

| 项 | 值 |
|----|----|
| 命令 | `python3 build/upload-us3.py --bucket test-user-dinoraid --src "projects/002-内容/002-08-印尼团战服官网"` |
| 预览（正确） | `https://test.user.dinoraid.com/index.html?site=id&lang=zh` |
| ⚠️ 禁用域名 | `test-user-dinoraid.cn-sh2.ufileos.com`（UFile API 域名 GET 强制 `Content-Disposition: attachment`，浏览器下载） |
| 缓存刷新 | CDN 边缘缓存不区分 `?v=`，改版后需控制台刷 URL |
| 部署前备份 | 必须 `rsync` 快照到 `projects/002-内容/002-08-印尼团战服官网/backups/<timestamp>/` |

## 关键引用

| 资源 | 路径 |
|------|------|
| 原设计文档 | [引用:projects/002-内容/002-03-官网设计/docs/] |
| 找回密码 resetToken 问题 | [引用:projects/002-内容/002-03-官网设计/docs/forgot-password-resetToken-issue.md] |
| 全站视觉统一方案 | [引用:projects/002-内容/002-03-官网设计/docs/site-wide-visual-unification-plan.md] |
| 部署信息 | [引用:memory/secrets.md#用户中心-api] |
| 前端规范 | [引用:docs/frontend-guidelines.md] |

## 当前目标

- [x] 项目初始化（复制 35 文件）
- [x] 纳入 git 版本控制
- [x] 商品 / 区服 / 订单 mock 全量清除
- [x] API v2 契约适配（AuthToken / 三拆一 / countryCode）
- [ ] 后端待办：清理 62005-62007 测试商品、vi 文案语言错误、CORS 白名单
- [ ] 公告 / 新闻 / 活动接入真实接口（当前为静态内容）

## 跨项目引用

- 原设计稿（只读）：[引用:projects/002-内容/002-03-官网设计/designs/]
- 部署脚本：[引用:build/upload-us3.py]
