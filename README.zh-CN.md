# Glean 拾灵

**[English](./README.md)** | **[中文](./README.zh-CN.md)**

> [!IMPORTANT]
> 加入我们的 [Discord](https://discord.gg/KMKC4sRVSJ) 以获取最新动态和获得支持。
>
> 该项目仍在开发中，尚未准备好生产使用。

一个自托管的 RSS 阅读器和个人知识管理工具。

> **Glean**（拾灵）帮助重度信息消费者通过智能 RSS 聚合高效管理阅读。

![Glean](asset/Screenshot.png)

## 功能特性

### 核心功能
- 📰 **RSS 订阅** - 订阅和管理 RSS/Atom 源，支持 OPML 导入导出
- 📚 **智能阅读** - 简洁的阅读体验，支持内容过滤
- 🔖 **稍后阅读** - 保存文章以便稍后阅读，支持自动清理
- 📁 **文件夹与标签** - 多层级文件夹和标签组织内容
- ⭐ **收藏系统** - 收藏订阅文章或外部链接
- 🔧 **后台同步** - 每 15 分钟自动更新订阅源
- 🔒 **自托管** - Docker 部署，完全掌控数据
- 🎨 **现代界面** - 美观的暖色深色主题响应式界面
- 👨‍💼 **管理后台** - 用户管理和系统监控
- 🔌 **浏览器扩展** - 在 Chrome 或 Firefox 中添加订阅和收藏网页。[构建与安装](./frontend/apps/extension/README.md#中文)

### 规划中的功能（WIP）
- 🧠 **智能推荐** - 基于 AI 的偏好学习和文章评分
- ⚙️ **规则引擎** - 支持 Jinja2 风格条件的自动化处理
- 🤖 **AI 功能** - 摘要生成、自动打标、关键词提取（BYOK）
- 📄 **完整内容获取** - 为仅提供摘要的 RSS 源获取完整正文
- 📱 **移动端 PWA** - 适配移动设备的渐进式 Web 应用

## 快速开始

默认部署把向量存在带 pgvector 扩展的 PostgreSQL 里，不需要单独的向量数据库。

```bash
# 下载默认 Compose 文件
curl -fsSL https://raw.githubusercontent.com/LeslieLeung/glean/main/docker-compose.pgvector.yml -o docker-compose.yml

# 启动 Glean
docker compose up -d

# 访问：
# - Web 应用: http://localhost
# - 管理后台: http://localhost:3001（默认：admin/Admin123!）
```

**默认管理员账号**：系统会自动创建管理员账号：
- 用户名：`admin`
- 密码：`Admin123!`
- ⚠️ **生产环境请立即修改此密码！**

### 可选：Milvus

需要独立 Milvus 向量数据库时使用：

```bash
# 下载 docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/LeslieLeung/glean/main/docker-compose.yml -o docker-compose.yml

# 启动 Glean
docker compose up -d

# 访问：
# - Web 应用: http://localhost
# - 管理后台: http://localhost:3001（默认：admin/Admin123!）
```

### 自定义管理员账号（可选）

如需使用自定义管理员凭据而非默认值，在启动**之前**创建 `.env` 文件：

```bash
# 在 .env 中设置自定义管理员凭据
cat > .env << EOF
ADMIN_USERNAME=admin
ADMIN_PASSWORD=YourSecurePassword123!
SECRET_KEY=$(openssl rand -base64 32)
EOF

# 启动服务
docker compose up -d
```

如需禁用自动创建并手动创建管理员：

```bash
# 在 .env 中禁用自动创建
echo "CREATE_ADMIN=false" >> .env

# 启动服务
docker compose up -d

# 手动创建管理员
docker exec -it glean-backend /app/scripts/create-admin-docker.sh
```

## 配置说明

对于生产环境，使用环境变量自定义部署。下载示例文件：

```bash
curl -fsSL https://raw.githubusercontent.com/LeslieLeung/glean/main/.env.example -o .env
```

**重要配置项（需修改）：**

| 变量                | 说明           | 默认值                            |
| ------------------- | -------------- | --------------------------------- |
| `SECRET_KEY`        | JWT 签名密钥   | **生产环境必须修改！**            |
| `POSTGRES_PASSWORD` | 数据库密码     | `glean`（**生产环境必须修改！**） |
| `ADMIN_PASSWORD`    | 管理员密码     | `Admin123!`（**必须修改！**）     |
| `WEB_PORT`          | Web 界面端口   | `80`                              |
| `ADMIN_PORT`        | 管理后台端口   | `3001`                            |
| `CREATE_ADMIN`      | 自动创建管理员 | `true`（设为 `false` 可禁用）     |

所有配置选项请参见 [.env.example](.env.example)。

文章 AI 检测和自定义内容分类可在管理面板的 **文章分类** 中配置。
选择 System One 模型服务（Jev、Cloudflare Workers AI 的 Clef、Google Gemini Decisions、Laya 或自定义 System One 兼容服务），
填写连接信息并测试连接后启用检测，结果会显示在阅读列表卡片上。

Google Gemini Decisions 使用 `gemini-decision-1`，需要填写 Google AI Studio 的 Gemini API 密钥。
启用内容分类时至少保留两个类别。详见 [Decisions API 文档](https://aistudio.google.com/docs/decisions-api)。

### 自动补全文章

默认 Docker 部署通过 Firecrawl Local 补全公开文章。抓取期间先显示已有 RSS 内容，取得正文后会缓存并更新阅读页。打开旧文章时也会检查能否补全。内置服务默认通过 HTTP 在本地抓取，并关闭云端回退与本地浏览器。抓取失败时会回退到 Glean 内置的 HTTP 提取流程。

对于依赖 JavaScript 渲染的公开文章，可通过可选 overlay 和 Glean 内置的 Chromium seccomp 配置（已允许 runc 1.2+ 所需的 `faccessat2`）为 Firecrawl Local 开启本地 Chromium 浏览器模式。在部署目录中下载 overlay 与 seccomp 配置（若直接在克隆仓库根目录使用 pgvector，将 `docker-compose.yml` 换成 `docker-compose.pgvector.yml`）：

```bash
curl -fsSL https://raw.githubusercontent.com/LeslieLeung/glean/main/docker-compose.firecrawl-browser.yml -o docker-compose.firecrawl-browser.yml
curl -fsSL https://raw.githubusercontent.com/LeslieLeung/glean/main/deploy/chromium-seccomp.json -o chromium-seccomp.json
GLEAN_CHROMIUM_SECCOMP_PROFILE="$PWD/chromium-seccomp.json" \
  docker compose -f docker-compose.yml -f docker-compose.firecrawl-browser.yml up -d
```

非 Compose 部署可在 API 和 worker 设置 `GLEAN_FIRECRAWL_URL` 来启用服务。如果服务要求认证，在 worker 设置 `GLEAN_FIRECRAWL_TOKEN`。在 Compose 中设置空值 `GLEAN_FIRECRAWL_URL=` 可以停用 Firecrawl 抓取。

### 单源文章抓取规则

打开 **订阅管理 → 编辑 → 文章抓取规则**。开启 **强制全文抓取** 后，即使 RSS 已提供正文，Glean 也会访问文章页。填写 CSS 选择器可提取首个匹配的元素，留空则使用 Readability。规则对新入库的文章生效。自定义提取失败时显示默认文章内容。

Cookie 和自定义请求头的值仅支持写入 API，并存放在 Glean 数据库中。将 **请求来源** 填为文章站点的协议、主机名和端口，例如 `https://example.com`。凭据仅发送到这个来源的文章请求，自定义请求头每行填写一个「名称: 值」。

## Docker 镜像

预构建镜像托管在 GitHub Container Registry：

- `ghcr.io/leslieleung/glean-backend:latest` - API 服务器 & Worker
- `ghcr.io/leslieleung/glean-firecrawl-local:latest` - 默认轻量级 Firecrawl Local 抓取服务
- `ghcr.io/leslieleung/glean-firecrawl-local-browser:latest` - 可选的带 Chromium 浏览器渲染的 Firecrawl Local 镜像
- `ghcr.io/leslieleung/glean-web:latest` - Web 前端
- `ghcr.io/leslieleung/glean-admin:latest` - 管理后台

支持架构：`linux/amd64`、`linux/arm64`

### 测试预发布版本

想测试即将发布的新功能？可以使用预发布版本（alpha/beta/rc）：

**方法 1：使用环境变量（推荐）**

```bash
# 在 .env 文件中设置 IMAGE_TAG
echo "IMAGE_TAG=v0.3.0-alpha.1" >> .env

# 或者直接导出环境变量
export IMAGE_TAG=v0.3.0-alpha.1

# 使用预发布镜像启动
docker compose up -d
```

**方法 2：内联环境变量**

```bash
IMAGE_TAG=v0.3.0-alpha.1 docker compose up -d
```

**注意**：预发布版本仅用于测试，不会触发 Electron 应用的自动更新，不推荐在生产环境使用。

在 [Releases 页面](https://github.com/LeslieLeung/glean/releases) 查看可用的预发布版本。

## 部署

默认部署（`docker-compose.pgvector.yml`）包含：
- **Web 应用**（端口 80）- 主用户界面
- **管理后台**（端口 3001）- 用户管理和系统监控
- **后端 API** - FastAPI 服务器
- **Worker** - 后台任务处理器（订阅源抓取、清理）
- **PostgreSQL** - 数据库和向量存储（pgvector）
- **Redis** - 任务队列

`docker-compose.yml` 是可选的 Milvus 部署，在相同核心服务之外再启动 etcd、MinIO 和 Milvus。

详细的部署说明和配置请参见 [DEPLOY.zh-CN.md](DEPLOY.zh-CN.md)。

已有 Milvus 部署？请按照 [pgvector 迁移指南](MIGRATE_PGVECTOR.zh-CN.md)
使用迁移脚本完成备份、恢复和切换，支持中断后继续及回滚。

## 技术栈

**后端：**
- Python 3.14+ / FastAPI / SQLAlchemy 2.0
- PostgreSQL / Redis / arq（任务队列）

**前端：**
- React 19 / TypeScript / Vite
- Tailwind CSS / Zustand / TanStack Query

## 开发指南

如需从源码运行 Glean，请参阅[本地搭建步骤](DEVELOPMENT.zh-CN.md#本地搭建)。

## 开发路线图

| 阶段                  | 状态     | 功能                                     |
| --------------------- | -------- | ---------------------------------------- |
| **Phase 1: MVP**      | ✅ 完成   | 用户系统、RSS 订阅、阅读器、管理后台     |
| **Phase 2: 内容组织** | ✅ 完成   | 收藏、文件夹、标签、稍后阅读             |
| **Phase 3: 偏好系统** | ✅ 完成 | Embedding 管线、偏好学习、智能推荐       |
| **Phase 4: 规则引擎** | 📋 计划中 | 规则引擎、Jinja2 条件、自动化动作        |
| **Phase 5: AI 功能**  | 📋 计划中 | AI 摘要、自动打标、关键词提取、BYOK 支持 |
| **Phase 6: 扩展功能** | 📋 计划中 | Chrome 扩展、PWA、网页快照               |


## 移动阅读器同步

Glean 支持 Fever v3 JSON 和 Google Reader（FreshRSS 路径）同步。已有部署先运行数据库迁移（源码部署可用 `make db-upgrade`），再更新 API 和 worker。

在 Glean 网页的「设置 → API 令牌」为每个客户端创建一个令牌。客户端的用户名填 Glean 账户邮箱，密码填创建后显示的完整 `glean_…` 令牌。无邮箱的 OIDC 账户使用账户 ID，可从登录后的 `GET /api/auth/me` 响应读取。Fever 需要升级后新建的令牌。请用 HTTPS 访问服务，移除客户端时可在 Glean 撤销对应令牌。

| 客户端账户类型 | 服务器地址 |
| --- | --- |
| Google Reader / FreshRSS（NetNewsWire 选 FreshRSS） | `https://rss.example.com/api/greader.php` |
| Fever（例如 Reeder Classic、Read You、FeedMe） | `https://rss.example.com/api/fever/` |

如果客户端会自动为 FreshRSS 地址添加 `/api/greader.php`，填写 Glean 站点地址即可。Fever 也接受 `/api/fever.php`。将示例域名替换为平时访问 Glean 网页的域名。默认 Web 反代已转发上述 `/api/` 路径。

### 同步内容

- 客户端可同步订阅、文件夹、文章，以及已读、未读、收藏状态。客户端收藏对应 Glean 书签，取消收藏会移除对应书签。可在客户端按订阅或文件夹批量标记为已读。
- 通过 Glean 网页管理订阅增删和文件夹整理。两个协议会在下一次同步时读取更新后的订阅结构。
- `Smart` 文件夹包含一个同名虚拟订阅。每次同步时，Glean 用当前的 Smart 评分服务从新到旧逐批评估近 7 天内入库且尚未推荐的未读文章，每次最多评估 200 篇，分数达到 70 的文章会加入虚拟订阅。已经同步的推荐会保留在该订阅历史中，原订阅和 Smart 中的同一篇文章共用已读和收藏状态。部分客户端会在「全部文章」同时显示两个条目。

## 文档

- **[开发指南](DEVELOPMENT.zh-CN.md)** - 搭建开发环境
- **[部署指南](./DEPLOY.zh-CN.md)** - 生产环境部署详情
- **[pgvector 迁移指南](MIGRATE_PGVECTOR.zh-CN.md)** - 将现有 Milvus 部署迁移到 pgvector
- **[订阅管理](docs/manage-feeds.md)** - 管理订阅、查看拉取状态和导入导出 OPML

## 参与贡献

欢迎贡献！请先阅读[开发指南](DEVELOPMENT.zh-CN.md)。

1. Fork 本仓库
2. 创建功能分支
3. 提交修改
4. 运行测试和代码检查
5. 提交 Pull Request

## 许可证

本项目采用 **AGPL-3.0 许可证** - 详见 [LICENSE](LICENSE) 文件。
