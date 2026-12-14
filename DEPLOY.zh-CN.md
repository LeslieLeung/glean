# Glean 部署指南

[English](DEPLOY.md)

本指南提供了在生产环境中部署 Glean 的完整说明。

## 目录

- [快速部署](#快速部署)
- [生产环境部署](#生产环境部署)
- [服务架构](#服务架构)
- [环境配置](#环境配置)
- [管理员账号管理](#管理员账号管理)
- [更新 Glean](#更新-glean)
- [从 Milvus 迁移到 pgvector](MIGRATE_PGVECTOR.zh-CN.md)
- [备份与恢复](#备份与恢复)
- [监控与日志](#监控与日志)
- [故障排查](#故障排查)
- [HTTPS 配置](#https-配置)
- [安全最佳实践](#安全最佳实践)
- [性能调优](#性能调优)

## 快速部署

默认部署使用 PostgreSQL 的 pgvector 扩展存储向量。

### 交互式部署脚本（推荐）

可以使用根目录的 [deploy.sh](deploy.sh) 交互式配置和管理部署。脚本会将部署方案（向量后端 pgvector/Milvus、是否启用 Chromium 无头浏览器侧车、发布渠道与版本）保存到 `.glean-deploy.conf`，支持自动检测已有部署并无损接管（保留原有 Compose 项目名、数据卷与配置文件，不重启容器），同时封装常用 `docker compose` 命令、检查更新及从 GitHub Releases 列表切换部署版本：

```bash
# 首次运行自动检测已有部署或进入配置向导；已保存方案后进入交互菜单
./deploy.sh

# 检测并将已运行的 Glean 部署无缝迁移至 deploy.sh 管理
./deploy.sh detect
./deploy.sh adopt

# 使用已保存方案执行常用命令
./deploy.sh up            # 启动服务
./deploy.sh down          # 停止并移除容器
./deploy.sh logs          # 查看日志（也支持 ./deploy.sh logs backend -f）
./deploy.sh pull          # 拉取最新镜像
./deploy.sh ps            # 查看服务状态
./deploy.sh check-update  # 检查新版本或远程 latest 镜像更新
./deploy.sh version       # 拉取 GitHub Releases 列表并交互切换版本
./deploy.sh config        # 重新配置已保存的部署方案
```

### 默认：pgvector

```bash
# 下载默认 Compose 文件
curl -fsSL https://raw.githubusercontent.com/LeslieLeung/glean/main/docker-compose.pgvector.yml -o docker-compose.yml

# 创建 .env 文件并配置管理员凭据（可选但推荐）
cat > .env << EOF
ADMIN_USERNAME=admin
ADMIN_PASSWORD=$(openssl rand -base64 24)
SECRET_KEY=$(openssl rand -base64 32)
EOF

# ⚠️ 重要：在继续之前保存生成的密码！
cat .env

# 启动所有服务
docker compose up -d

# 访问：
# - Web 应用: http://localhost
# - 管理后台: http://localhost:3001（默认：admin / Admin123!）
```

**默认管理员账号**：如果未创建 `.env` 文件，默认凭据为：
- 用户名：`admin`
- 密码：`Admin123!`
- ⚠️ **生产环境请修改此密码！**

**后续步骤：**
1. 访问管理后台：http://localhost:3001
2. 修改默认密码
3. 配置生产环境的其他环境变量（参见[环境配置](#环境配置)）

### 可选：Milvus

需要独立向量数据库时，使用 Milvus Compose 文件：

```bash
# 下载 Milvus Compose 文件
curl -fsSL https://raw.githubusercontent.com/LeslieLeung/glean/main/docker-compose.yml -o docker-compose.yml

# 创建 .env 文件并配置管理员凭据（可选但推荐）
cat > .env << EOF
ADMIN_USERNAME=admin
ADMIN_PASSWORD=$(openssl rand -base64 24)
SECRET_KEY=$(openssl rand -base64 32)
EOF

# ⚠️ 重要：在继续之前保存生成的密码！
cat .env

# 启动所有服务
docker compose up -d

# 访问：
# - Web 应用: http://localhost
# - 管理后台: http://localhost:3001（默认：admin / Admin123!）
```

**默认管理员账号**：如果未创建 `.env` 文件，默认凭据为：
- 用户名：`admin`
- 密码：`Admin123!`
- ⚠️ **生产环境请修改此密码！**

### 可选：Floo（实验性）

[Floo](https://getfloo.com) 以各服务 Dockerfile 构建的容器运行应用，并在同一个
`floo.app.toml` 文件中声明托管 PostgreSQL 与 Redis。它可以承载上文的 pgvector
部署而无需自备服务器，但 Glean 尚未在 Floo 上完成端到端验证：请将本节视为
起点，而非开箱即用的路径。服务映射如下：

| Compose 服务 | 在 Floo 上 |
| --- | --- |
| `backend` | `[services.backend]`，`type = "api"`，`path = "backend"`，端口 8000 |
| `worker` | `[services.worker]`，`type = "worker"`，同一 `path`，命令 `uv run --no-sync arq glean_worker.main.WorkerSettings` |
| `postgres` | `[managed.default]`，`type = "postgres"` 且 `engine = "neon"` |
| `redis` | `[managed.queue]`，`type = "redis"` |
| `web`、`admin` | `[services.web]` / `[services.admin]`，`type = "web"`，端口 8080 |
| `firecrawl-local` | 省略，并设置 `GLEAN_FIRECRAWL_URL=`（空）以禁用 Firecrawl 文章补全 |

运行前需要三处适配：

1. **pgvector 需要 Neon 引擎。** Floo 默认的 PostgreSQL 引擎不包含 pgvector；
   以 `engine = "neon"` 创建的数据库包含该扩展（默认未启用）。Glean 的 pgvector
   客户端已在首次连接时执行 `CREATE EXTENSION IF NOT EXISTS vector`，
   `VECTOR_BACKEND=pgvector` 与 Compose 文件保持一致。见
   [Floo 的 PostgreSQL 指南](https://getfloo.com/docs/guides/postgres)。
2. **为 asyncpg 改写 `DATABASE_URL`。** Floo 注入的是普通的
   `postgresql://...?sslmode=require` URL，而 Glean 期望
   `docker-compose.pgvector.yml` 中的 `postgresql+asyncpg://` 方案，且 asyncpg
   不接受 `sslmode` 参数。将 `DATABASE_URL` 设为注入值改写后的形式（更换方案，
   并将 `sslmode=require` 替换为 `ssl=require`），`PGVECTOR_DATABASE_URL` 留空
   以便回退到它。同样，命名 Redis 实例注入 `REDIS_URL_QUEUE`，将 Glean 的
   `REDIS_URL` 指向该值。注意 Floo 的托管 Redis 仅作缓存、无持久性保证，排队
   任务必须能从 PostgreSQL 重新生成。
3. **前端构建上下文与 API 代理。** `web` 与 `admin` 的 Dockerfile 期望以
   `frontend/` 为构建上下文，其 nginx 配置将 `/api` 代理到 Compose 主机名
   `backend:8000`。两者都需针对 Floo 的构建上下文与内部服务路由调整，前端才能
   构建并访问 API。

与 Compose 路径相同的生产密钥（`SECRET_KEY`、`CREATE_ADMIN`、`ADMIN_USERNAME`、
`ADMIN_PASSWORD`、`DEBUG=false`，以及包含你的 Floo 域名的 `CORS_ORIGINS`）应
设为 Floo 环境变量而非 `.env` 文件，并如上文所述在首次登录时修改默认管理员密码。

### 测试预发布版本

预发布版本（alpha/beta/rc）可用于测试即将发布的功能：

**方法 1：使用 .env 文件（推荐）**

```bash
# 添加到 .env 文件
echo "IMAGE_TAG=v0.3.0-alpha.1" >> .env

# 使用预发布镜像启动
docker compose up -d
```

**方法 2：内联环境变量**

```bash
# 一条命令设置版本并启动
IMAGE_TAG=v0.3.0-alpha.1 docker compose up -d
```

**方法 3：导出环境变量**

```bash
# 为当前 shell 会话导出
export IMAGE_TAG=v0.3.0-alpha.1

# 启动服务
docker compose up -d
```

**重要提示：**
- 预发布版本仅用于测试
- 不推荐在生产环境使用
- 不会触发 Electron 应用的自动更新
- 可能包含 bug 或未完成的功能

在此处浏览可用的预发布版本：https://github.com/LeslieLeung/glean/releases

切换回稳定版本：
```bash
# 从 .env 中删除 IMAGE_TAG 或取消设置
unset IMAGE_TAG

# 或者设置回 latest
export IMAGE_TAG=latest

# 拉取并重启为最新稳定版
docker compose pull
docker compose up -d
```

## 生产环境部署

### 前置要求

- Docker Engine 24.0+ 和 Docker Compose V2
- 至少 2GB 内存和 10GB 磁盘空间
- 域名（推荐用于 HTTPS）
- 反向代理（nginx/Caddy）用于 HTTPS（推荐）

### 分步设置指南

#### 1. 下载部署文件

```bash
# 创建部署目录
mkdir -p ~/glean && cd ~/glean

# 下载默认的 pgvector Compose 文件
curl -fsSL https://raw.githubusercontent.com/LeslieLeung/glean/main/docker-compose.pgvector.yml -o docker-compose.yml

# 下载环境变量模板
curl -fsSL https://raw.githubusercontent.com/LeslieLeung/glean/main/.env.example -o .env
```

#### 2. 配置环境变量

编辑 `.env` 并设置安全的值：

```bash
nano .env
```

**必须修改的关键配置：**

```bash
# JWT 密钥 - 必须修改！
# 生成方法: openssl rand -hex 32
SECRET_KEY=your-long-random-secret-key-here

# 数据库凭据
POSTGRES_PASSWORD=your-secure-database-password

# 管理员账号（首次启动时自动创建）
CREATE_ADMIN=true
ADMIN_USERNAME=admin
ADMIN_PASSWORD=YourSecurePassword123!

# 端口（按需调整）
WEB_PORT=80
ADMIN_PORT=3001

# 生产环境禁用调试模式
DEBUG=false
```

所有可用选项请参见[环境配置](#环境配置)。

#### 3. 启动服务

```bash
# 以分离模式启动所有服务
docker compose up -d

# 验证所有服务正在运行
docker compose ps
```

预期输出：
```
NAME              IMAGE                                    STATUS
glean-admin       ghcr.io/leslieleung/glean-admin:latest   Up (healthy)
glean-backend     ghcr.io/leslieleung/glean-backend:latest Up (healthy)
glean-postgres    postgres:16-alpine                       Up (healthy)
glean-redis       redis:8-alpine                           Up (healthy)
glean-web         ghcr.io/leslieleung/glean-web:latest     Up
glean-worker      ghcr.io/leslieleung/glean-backend:latest Up
```

#### 4. 验证部署

```bash
# 检查后端健康状态
curl http://localhost/api/health

# 查看日志
docker compose logs -f

# 验证管理员账号已创建（如果 CREATE_ADMIN=true）
docker compose logs backend | grep "Admin Account Created"
```

#### 5. 访问 Glean

- **Web 应用**: `http://localhost`（或 `http://your-server-ip`）
- **管理后台**: `http://localhost:3001`
- **API 文档**: `http://localhost/api/docs`（如果 DEBUG=true）

## 服务架构

> **升级说明：** API 与 arq worker 必须使用同一版本发布。滚动升级时，不要让新旧
> worker 同时消费同一个 Redis 队列。修改 `VECTOR_BACKEND` 前应先排空或停止旧
> worker，再一起启动新版 API 和 worker。在 embedding 状态恢复为 `idle` 前请保留
> 原向量库；切换向量后端或 embedding 模型可能触发完整重建。

### 默认：pgvector

使用带 pgvector 扩展的 PostgreSQL 进行向量存储（共 6 个服务）。对应文件是 `docker-compose.pgvector.yml`。

**服务：**

| 服务       | 容器名称       | 说明                           | 依赖关系        |
| ---------- | -------------- | ------------------------------ | --------------- |
| postgres   | glean-postgres | PostgreSQL 16（含 pgvector）   | -               |
| redis      | glean-redis    | Redis 8 任务队列               | -               |
| backend    | glean-backend  | FastAPI REST API 服务器        | postgres, redis |
| worker     | glean-worker   | arq 后台工作进程（订阅源同步） | postgres, redis |
| web        | glean-web      | React Web 前端（nginx）        | backend         |
| admin      | glean-admin    | 管理后台（nginx）              | backend         |

**数据持久化：**
- `postgres_data` - PostgreSQL 数据库文件（包含向量数据）
- `redis_data` - Redis 持久化（AOF）
- `glean_logs` - 应用日志（backend + worker）

**网络：**
- 所有服务通过 `glean-network` 桥接网络通信
- 仅 `web`（端口 80）和 `admin`（端口 3001）暴露到宿主机

**pgvector 相似度索引：**

Glean 会在初始化空向量库时创建与当前维度匹配的 HNSW 表达式索引，并在完整模型重建时原子替换该索引。之所以使用表达式索引，是因为底层列保持为无固定维度的 `vector`，以支持切换 embedding 模型。

已有数据且早于自动索引管理的部署，可在事务外并发创建索引。请把下面的 `1536` 替换为当前 embedding 维度；如果自定义了 `PGVECTOR_ENTRIES_TABLE`，也需要调整表名和索引名：

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_entry_embeddings_embedding_hnsw
ON entry_embeddings USING hnsw
  ((embedding::vector(1536)) vector_cosine_ops)
WITH (m = 16, ef_construction = 64);
```

pgvector 的 `vector` HNSW 操作符类最多支持 2,000 维。对于更高维度的模型，Glean 仍可使用精确的顺序搜索，但不会创建 HNSW 索引。

### 可选：Milvus

使用独立的 Milvus 向量数据库（共 9 个服务）。对应文件是 `docker-compose.yml`。

**核心服务：**

| 服务       | 容器名称       | 说明                           | 依赖关系        |
| ---------- | -------------- | ------------------------------ | --------------- |
| postgres   | glean-postgres | PostgreSQL 16 数据库           | -               |
| redis      | glean-redis    | Redis 8 任务队列               | -               |
| backend    | glean-backend  | FastAPI REST API 服务器        | postgres, redis |
| worker     | glean-worker   | arq 后台工作进程（订阅源同步） | postgres, redis |
| web        | glean-web      | React Web 前端（nginx）        | backend         |
| admin      | glean-admin    | 管理后台（nginx）              | backend         |

**Milvus 服务：**

| 服务          | 容器名称            | 说明                       | 依赖关系           |
| ------------- | ------------------- | -------------------------- | ------------------ |
| milvus-etcd   | glean-milvus-etcd   | etcd 协调服务              | -                  |
| milvus-minio  | glean-milvus-minio  | MinIO 对象存储             | -                  |
| milvus        | glean-milvus        | 向量数据库（用于 embedding）| milvus-etcd, minio |

**服务启动顺序：**
1. `postgres` 和 `redis` 首先启动（带健康检查）
2. `backend` 在数据库/Redis 健康后启动（运行迁移）
3. `worker` 在后端健康后启动
4. `web` 和 `admin` 在后端就绪后启动
5. `milvus-etcd` 和 `milvus-minio` 并行启动，然后是 `milvus`

**数据持久化：**
- `postgres_data` - PostgreSQL 数据库文件
- `redis_data` - Redis 持久化（AOF）
- `glean_logs` - 应用日志（backend + worker）
- `milvus_etcd_data` - Milvus etcd 数据（可选）
- `milvus_minio_data` - Milvus 对象存储（可选）
- `milvus_data` - Milvus 向量数据库（可选）

**网络：**
- 所有服务通过 `glean-network` 桥接网络通信
- 仅 `web`（端口 80）、`admin`（端口 3001）和可选的 `milvus`（端口 19530）暴露到宿主机

## 环境配置

### 核心设置

| 变量                | 必需 | 默认值                       | 说明                          |
| ------------------- | ---- | ---------------------------- | ----------------------------- |
| `SECRET_KEY`        | 是   | `change-me-in-production...` | JWT 签名密钥（至少 32 字符）  |
| `POSTGRES_DB`       | 否   | `glean`                      | 数据库名称                    |
| `POSTGRES_USER`     | 否   | `glean`                      | 数据库用户名                  |
| `POSTGRES_PASSWORD` | 是   | `glean`                      | 数据库密码                    |
| `DEBUG`             | 否   | `false`                      | 启用调试模式和 API 文档       |

### 端口配置

| 变量         | 默认值 | 说明             |
| ------------ | ------ | ---------------- |
| `WEB_PORT`   | `80`   | Web 界面端口     |
| `ADMIN_PORT` | `3001` | 管理后台端口     |

### 管理员账号自动创建

| 变量              | 默认值        | 说明                       |
| ----------------- | ------------- | -------------------------- |
| `CREATE_ADMIN`    | `false`       | 首次启动时自动创建管理员   |
| `ADMIN_USERNAME`  | `admin`       | 管理员用户名               |
| `ADMIN_PASSWORD`  | -             | 管理员密码（启用时必需）   |
| `ADMIN_ROLE`      | `super_admin` | 管理员角色                 |

### 日志配置

| 变量              | 默认值                    | 说明                          |
| ----------------- | ------------------------- | ----------------------------- |
| `LOG_LEVEL`       | `INFO`                    | 日志级别（DEBUG/INFO/WARNING）|
| `LOG_FILE`        | `/app/logs/glean-api.log` | 日志文件路径（backend）       |
| `LOG_ROTATION`    | `100 MB`                  | 日志轮转大小                  |
| `LOG_RETENTION`   | `30 days`                 | 日志保留期限                  |
| `LOG_COMPRESSION` | `gz`                      | 日志压缩格式                  |

### 向量后端配置

支持两种向量后端：

- `pgvector`（`docker-compose.pgvector.yml`，默认部署）
- `milvus`（`docker-compose.yml`，独立向量数据库）

**后端选择器：**

| 变量             | 默认值     | 说明                              |
| ---------------- | ---------- | --------------------------------- |
| `VECTOR_BACKEND` | `pgvector` | 向量后端（`pgvector` 或 `milvus`）|

pgvector Compose 文件会设置 `VECTOR_BACKEND=pgvector`。Milvus Compose 文件会设置 `milvus`。

**pgvector 配置（VECTOR_BACKEND=pgvector）：**

| 变量                        | 默认值                   | 说明                                |
| --------------------------- | ------------------------ | ----------------------------------- |
| `PGVECTOR_DATABASE_URL`     | -                        | 可选覆盖，默认回退到 `DATABASE_URL` |
| `PGVECTOR_ENTRIES_TABLE`    | `entry_embeddings`       | 文章向量表名                        |
| `PGVECTOR_PREFS_TABLE`      | `user_preference_vectors`| 用户偏好向量表名                    |
| `PGVECTOR_METADATA_TABLE`   | `vector_store_metadata`  | 模型签名元数据表名                  |

**Milvus 连接设置（VECTOR_BACKEND=milvus）：**

| 变量                        | 默认值          | 说明                           |
| --------------------------- | --------------- | ------------------------------ |
| `MILVUS_HOST`               | `localhost`     | Milvus 服务器地址              |
| `MILVUS_PORT`               | `19530`         | Milvus 服务器端口              |
| `MILVUS_USER`               | -               | Milvus 用户名（如启用认证）    |
| `MILVUS_PASSWORD`           | -               | Milvus 密码（如启用认证）      |
| `MILVUS_ENTRIES_COLLECTION` | `entries`       | 文章向量集合名称               |
| `MILVUS_PREFS_COLLECTION`   | `user_preferences` | 用户偏好集合名称            |

### Embedding 配置

向量化默认关闭。若要使用偏好学习和智能推荐，请在**管理后台 → Embedding 设置**中配置提供商并启用向量化。

| 提供商 | 配置 |
| --- | --- |
| OpenAI | API Key 和模型名，例如 `text-embedding-3-small`。可通过自定义 Base URL 连接 OpenAI 兼容服务。 |
| 火山引擎 | API Key（或 `ARK_API_KEY`）和模型接入点 ID。 |

升级时，使用内置 Sentence Transformers 的配置会自动停用。选择远程提供商并启用向量化后，系统会为新模型重建向量。升级迁移会保留已有的向量数据。

## 管理员账号管理

Glean 在首次启动时会自动创建默认管理员账号。您可以自定义凭据或根据需要禁用自动创建。

### 默认管理员账号

**默认情况下**，首次启动 Glean 时会自动创建管理员账号：

- **用户名**：`admin`
- **密码**：`Admin123!`
- **角色**：`super_admin`

⚠️ **安全警告**：生产环境请立即修改默认密码！

您可以通过查看日志来验证管理员账号是否创建成功：

```bash
docker compose logs backend | grep "Admin Account Created"
```

### 方法 1：自定义管理员凭据（生产环境推荐）

如需使用自定义凭据而非默认值，在启动服务**之前**在 `.env` 文件中设置环境变量：

```bash
# 管理员凭据（请自定义！）
ADMIN_USERNAME=admin
ADMIN_PASSWORD=YourSecurePassword123!

# 可选：指定角色（默认：super_admin）
ADMIN_ROLE=super_admin

# 可选：禁用自动创建（如果要手动创建）
# CREATE_ADMIN=false
```

然后启动服务：

```bash
docker compose up -d

# 验证管理员已创建
docker compose logs backend | grep "Admin Account Created"
```

**重要提示**：
- 管理员账号在首次启动时自动创建
- 默认凭据为 `admin / Admin123!` - **生产环境请修改！**
- 启动时会显示凭据 - 可通过 `docker compose logs backend` 查看日志
- 如果管理员已存在，不会创建新管理员（不会报错）
- 如需禁用自动创建，在 `.env` 中设置 `CREATE_ADMIN=false`
- 自动创建在容器启动时通过 `entrypoint.sh` 执行

**示例输出**：
```
==============================================
  管理员账号创建成功！
==============================================
  用户名: admin
  密码: Admin123!
  角色: super_admin
==============================================

  请安全保存这些凭据！
  生产环境请修改默认密码！
==============================================
```

### 方法 2：部署后手动创建

**适用于**：创建额外的管理员、重置凭据

#### 选项 A：简单封装脚本（生成随机密码）

```bash
# 自动生成安全的随机密码
docker exec -it glean-backend /app/scripts/create-admin-docker.sh

# 使用自定义用户名
docker exec -it glean-backend /app/scripts/create-admin-docker.sh myusername

# 使用自定义用户名和密码
docker exec -it glean-backend /app/scripts/create-admin-docker.sh myusername MySecurePass123!

# 使用自定义用户名、密码和角色
docker exec -it glean-backend /app/scripts/create-admin-docker.sh myusername MySecurePass123! admin
```

脚本将在成功创建后显示凭据。

#### 选项 B：直接使用 Python 脚本（更多控制）

```bash
# 基本用法
docker exec -it glean-backend uv run python scripts/create-admin.py \
  --username admin --password MySecurePass123!

# 强制重建（如果管理员已存在，无需确认）
docker exec -it glean-backend uv run python scripts/create-admin.py \
  --username admin --password NewPassword123! --force

# 指定自定义角色
docker exec -it glean-backend uv run python scripts/create-admin.py \
  --username admin --password Pass123! --role admin
```

**脚本选项**：
- `--username`：管理员用户名（默认：`admin`）
- `--password`：管理员密码（默认：`Admin123!`）
- `--role`：管理员角色 - `super_admin` 或 `admin`（默认：`super_admin`）
- `--force`, `-f`：强制重建，如果用户已存在（跳过确认）

### 安全最佳实践

1. **使用强密码**：使用 `openssl rand -base64 24` 生成随机密码
2. **更改默认密码**：生产环境中切勿使用 `Admin123!`
3. **禁用自动创建**：首次启动后设置 `CREATE_ADMIN=false`
4. **限制管理员账号**：仅为授权人员创建
5. **使用唯一用户名**：生产环境避免使用 "admin" 等通用名称
6. **定期轮换密码**：定期更新密码
7. **监控访问**：定期审查管理员登录日志，查找可疑活动
8. **保护管理员端口**：使用防火墙规则限制对端口 3001 的访问

### 管理员角色

Glean 支持两种管理员角色：

| 角色          | 描述       | 权限                     |
| ------------- | ---------- | ------------------------ |
| `super_admin` | 超级管理员 | 完全系统访问权限（推荐） |
| `admin`       | 标准管理员 | 标准管理员访问权限       |

*注意：目前两种角色拥有相同的权限。基于角色的权限差异化将在未来版本中实现。*

### 访问管理后台

创建管理员账号后，访问管理后台：

- **默认地址**：http://localhost:3001
- **自定义端口**：http://localhost:${ADMIN_PORT}（如果在 `.env` 中设置了 `ADMIN_PORT`）

使用您的管理员凭据登录以管理用户和查看系统统计信息。

### 故障排查

**管理员已存在错误**：
```bash
# 使用 --force 标志重建
docker exec -it glean-backend uv run python scripts/create-admin.py \
  --username admin --password NewPass123! --force
```

**无法连接到数据库**：
```bash
# 验证数据库是否运行
docker compose ps postgres

# 检查数据库健康状态
docker exec -it glean-postgres pg_isready -U glean
```

**密码验证失败**：
- 确保密码满足所有要求（8+ 字符、大小写混合、数字、特殊字符）
- 检查是否使用了不支持的特殊字符

## 更新 Glean

将现有 Milvus 部署切换到 pgvector，需要准备数据库并重建向量。
请使用 [pgvector 迁移指南](MIGRATE_PGVECTOR.zh-CN.md)中的脚本，
不要直接套用下方的常规镜像更新或回滚命令。

### 更新到最新版本

```bash
# 拉取最新镜像
docker compose pull

# 使用新镜像重启服务
docker compose up -d

# 数据库迁移会在后端启动时自动运行
# 验证服务健康
docker compose ps
```

### 更新到特定版本

```bash
# 编辑 docker-compose.yml 并修改镜像标签
# 例如: ghcr.io/leslieleung/glean-backend:v1.2.3

# 拉取并重启
docker compose pull
docker compose up -d
```

### 回滚到先前版本

```bash
# 停止服务
docker compose down

# 编辑 docker-compose.yml 使用之前的镜像标签

# 使用之前的版本启动
docker compose up -d
```

## 备份与恢复

### 数据库备份

**自动备份脚本：**

```bash
#!/bin/bash
# backup-glean.sh

BACKUP_DIR="$HOME/glean-backups"
DATE=$(date +%Y%m%d_%H%M%S)

mkdir -p "$BACKUP_DIR"

# 备份 PostgreSQL
docker exec glean-postgres pg_dump -U glean glean | gzip > "$BACKUP_DIR/glean_db_$DATE.sql.gz"

# 备份卷
docker run --rm \
  -v glean_postgres_data:/data \
  -v "$BACKUP_DIR":/backup \
  alpine tar czf /backup/postgres_data_$DATE.tar.gz -C /data .

docker run --rm \
  -v glean_redis_data:/data \
  -v "$BACKUP_DIR":/backup \
  alpine tar czf /backup/redis_data_$DATE.tar.gz -C /data .

echo "备份完成: $BACKUP_DIR"
```

使其可执行并运行：

```bash
chmod +x backup-glean.sh
./backup-glean.sh
```

**使用 cron 设置每日备份：**

```bash
# 编辑 crontab
crontab -e

# 添加每天凌晨 2 点的备份任务
0 2 * * * /path/to/backup-glean.sh
```

### 数据库恢复

**从 SQL 转储恢复：**

```bash
# 停止服务
docker compose down

# 仅启动 PostgreSQL
docker compose up -d postgres

# 恢复数据库
gunzip -c glean_db_20250101_020000.sql.gz | docker exec -i glean-postgres psql -U glean -d glean

# 重启所有服务
docker compose up -d
```

**从卷备份恢复：**

```bash
# 停止服务
docker compose down

# 删除旧卷
docker volume rm glean_postgres_data

# 创建新卷
docker volume create glean_postgres_data

# 从备份恢复
docker run --rm \
  -v glean_postgres_data:/data \
  -v "$HOME/glean-backups":/backup \
  alpine tar xzf /backup/postgres_data_20250101_020000.tar.gz -C /data

# 启动服务
docker compose up -d
```

## 监控与日志

### 查看日志

```bash
# 所有服务（跟踪模式）
docker compose logs -f

# 特定服务
docker compose logs -f backend
docker compose logs -f worker

# 最后 100 行
docker compose logs --tail=100 backend

# 带时间戳的日志
docker compose logs -t backend
```

### 日志文件

应用日志存储在 `glean_logs` 卷中：

```bash
# 查看后端日志
docker exec glean-backend tail -f /app/logs/glean-api.log

# 查看 worker 日志
docker exec glean-worker tail -f /app/logs/glean-worker.log
```

### 健康检查

所有服务都配置了健康检查：

```bash
# 检查服务健康状态
docker compose ps

# 检查特定服务健康状态
docker inspect glean-backend --format='{{.State.Health.Status}}'

# 查看健康检查日志
docker inspect glean-backend --format='{{range .State.Health.Log}}{{.Output}}{{end}}'
```

### 资源使用

```bash
# 查看资源使用情况
docker stats

# 特定服务
docker stats glean-backend glean-postgres glean-redis
```

## 故障排查

### 服务无法启动

**检查错误日志：**

```bash
docker compose logs backend
docker compose logs postgres
```

**验证健康检查：**

```bash
docker compose ps
```

**常见问题：**

1. **端口冲突**: 在 `.env` 中修改 `WEB_PORT` 或 `ADMIN_PORT`
2. **数据库连接失败**: 确保 PostgreSQL 在后端启动前健康
3. **Redis 连接失败**: 确保 Redis 在 worker 启动前健康

### 数据库连接错误

**验证 PostgreSQL 健康：**

```bash
docker compose ps postgres

# 应该显示: Up (healthy)
```

**测试数据库连接：**

```bash
docker exec glean-postgres pg_isready -U glean
```

**检查数据库日志：**

```bash
docker compose logs postgres
```

### Worker 不抓取订阅源

**检查 worker 状态：**

```bash
docker compose ps worker
docker compose logs worker
```

**验证 Redis 连接：**

```bash
docker exec glean-redis redis-cli ping
# 应该返回: PONG
```

**手动触发订阅源抓取（用于调试）：**

```bash
# 进入后端容器
docker exec -it glean-backend bash

# 通过 API 触发订阅源更新
curl http://localhost:8000/api/feeds/refresh
```

### 无法访问 Web 界面

**验证服务正在运行：**

```bash
docker compose ps web backend
```

**检查 nginx 日志：**

```bash
docker compose logs web
```

**直接测试后端：**

```bash
curl http://localhost/api/health
```

**常见问题：**

1. **端口 80 已被占用**: 在 `.env` 中修改 `WEB_PORT`
2. **后端不健康**: 检查后端日志
3. **防火墙阻止**: 确保端口已开放

### 管理后台无法加载

**验证 admin 服务正在运行：**

```bash
docker compose ps admin
```

**检查 admin 服务日志：**

```bash
docker compose logs admin
```

**验证后端连接：**

```bash
curl http://localhost:3001/
```

### 内存使用过高

**检查哪个服务消耗内存：**

```bash
docker stats
```

**常见原因：**

1. **PostgreSQL 缓存**: 正常行为，PostgreSQL 使用可用 RAM 作为缓存
2. **后端 workers**: 调整 uvicorn workers（参见[性能调优](#性能调优)）
3. **Worker 任务**: 大批量订阅源抓取

### 磁盘空间问题

**检查 Docker 磁盘使用：**

```bash
docker system df
```

**清理未使用的资源：**

```bash
# 删除未使用的镜像
docker image prune -a

# 删除未使用的卷（注意：不要删除 glean 卷！）
docker volume prune

# 删除已停止的容器
docker container prune
```

**轮转日志：**

```bash
# 截断 Docker 日志
truncate -s 0 $(docker inspect --format='{{.LogPath}}' glean-backend)
truncate -s 0 $(docker inspect --format='{{.LogPath}}' glean-worker)
```

## HTTPS 配置

对于生产环境部署，使用反向代理配置 HTTPS。

### 选项 1: Caddy（推荐）

**Caddyfile:**

```caddy
glean.yourdomain.com {
    reverse_proxy localhost:80
}

admin.yourdomain.com {
    reverse_proxy localhost:3001
}
```

**启动 Caddy:**

```bash
caddy run --config Caddyfile
```

Caddy 会自动获取和续期 Let's Encrypt 证书。

### 选项 2: Nginx with Certbot

**安装 Certbot:**

```bash
sudo apt install certbot python3-certbot-nginx
```

**Nginx 配置** (`/etc/nginx/sites-available/glean`):

```nginx
# Web 应用
server {
    listen 80;
    server_name glean.yourdomain.com;

    location / {
        proxy_pass http://localhost:80;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}

# 管理后台
server {
    listen 80;
    server_name admin.yourdomain.com;

    location / {
        proxy_pass http://localhost:3001;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

**启用站点并获取 SSL 证书：**

```bash
sudo ln -s /etc/nginx/sites-available/glean /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl reload nginx

# 获取 SSL 证书
sudo certbot --nginx -d glean.yourdomain.com -d admin.yourdomain.com
```

**更新 CORS 源：**

编辑 `.env`:

```bash
CORS_ORIGINS='["https://glean.yourdomain.com", "https://admin.yourdomain.com"]'
```

重启后端：

```bash
docker compose restart backend
```

## 安全最佳实践

### 1. 修改默认凭据

**生产环境部署前：**

- ✅ 生成强 `SECRET_KEY`（32+ 随机字符）
- ✅ 修改 `POSTGRES_PASSWORD`
- ✅ 设置强 `ADMIN_PASSWORD`

```bash
# 生成安全的 SECRET_KEY
openssl rand -hex 32

# 生成安全的密码
openssl rand -base64 24
```

### 2. 禁用调试模式

```bash
DEBUG=false
```

这会禁用 API 文档端点（`/api/docs`）。

### 3. 限制 CORS 源

将 `CORS_ORIGINS` 设置为仅您的实际域名：

```bash
CORS_ORIGINS='["https://yourdomain.com", "https://admin.yourdomain.com"]'
```

### 4. 使用 HTTPS

生产环境始终使用 HTTPS（参见 [HTTPS 配置](#https-配置)）。

### 5. 定期更新

保持 Docker 镜像最新：

```bash
# 每周更新例程
docker compose pull
docker compose up -d
```

订阅 [Glean 发布](https://github.com/LeslieLeung/glean/releases) 以获取安全更新。

### 6. 定期备份

设置每日自动备份（参见[备份与恢复](#备份与恢复)）。

### 7. 网络安全

**防火墙规则：**

```bash
# 仅允许 HTTP/HTTPS
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable

# 如果 admin 在不同端口且应受限
sudo ufw deny 3001/tcp
```

**使用 Docker secrets 存储敏感数据（高级）：**

生产环境中使用 Docker secrets 替代环境变量。

### 8. 监控日志

定期检查日志中的可疑活动：

```bash
# 查找失败的登录尝试
docker compose logs backend | grep "login failed"

# 监控异常 API 调用
docker compose logs backend | grep "ERROR"
```

### 9. 限制资源使用

在 `docker-compose.yml` 中设置资源限制：

```yaml
services:
  backend:
    deploy:
      resources:
        limits:
          cpus: '2'
          memory: 2G
        reservations:
          memory: 512M
```

## 性能调优

### 后端 Workers

根据 CPU 核心数调整 uvicorn workers：

编辑 `docker-compose.yml`:

```yaml
services:
  backend:
    command: ["uv", "run", "--no-sync", "uvicorn", "glean_api.main:app",
              "--host", "0.0.0.0", "--port", "8000",
              "--workers", "4"]  # 根据 CPU 核心数调整
```

**推荐配置**: 2 × CPU 核心数 + 1

### 订阅源抓取频率

Worker 默认每 15 分钟抓取一次订阅源。

要调整频率，需要修改 `backend/apps/worker/glean_worker/main.py` 中的代码：

```python
# 默认: 每 15 分钟
cron_jobs=[cron(scheduled_fetch, minute={0, 15, 30, 45})]

# 每小时
cron_jobs=[cron(scheduled_fetch, minute=0)]

# 每 30 分钟
cron_jobs=[cron(scheduled_fetch, minute={0, 30})]
```

修改后需要重新构建后端镜像。

### 数据库连接池

对于高流量部署，可以调整 SQLAlchemy 连接池设置。

编辑 `backend/packages/database/glean_database/session.py`:

```python
engine = create_async_engine(
    DATABASE_URL,
    pool_size=10,          # 默认: 5
    max_overflow=20,       # 默认: 10
    pool_pre_ping=True,
    pool_recycle=3600,
)
```

### PostgreSQL 性能

对于高负载部署，调整 PostgreSQL 设置：

编辑 `docker-compose.yml`:

```yaml
services:
  postgres:
    command:
      - postgres
      - -c
      - shared_buffers=256MB
      - -c
      - max_connections=200
      - -c
      - effective_cache_size=1GB
```

### Redis 持久化

如果不需要 Redis 持久化（仅任务队列）：

```yaml
services:
  redis:
    command: redis-server --save ""  # 禁用 RDB 快照
```

这会提高性能但重启时任务会丢失。

### Nginx 缓存

对于高流量部署，为 nginx 添加缓存：

为 web 服务创建自定义 nginx 配置：

```nginx
# 自定义 nginx.conf
proxy_cache_path /var/cache/nginx levels=1:2 keys_zone=api_cache:10m max_size=1g;

server {
    location /api/ {
        proxy_cache api_cache;
        proxy_cache_valid 200 5m;
        proxy_pass http://backend:8000;
    }
}
```

---

## 其他资源

- **文档**: [README.zh-CN.md](README.zh-CN.md)
- **开发指南**: [DEVELOPMENT.zh-CN.md](DEVELOPMENT.zh-CN.md)
- **问题追踪**: [GitHub Issues](https://github.com/LeslieLeung/glean/issues)
- **Discord 社区**: [加入 Discord](https://discord.gg/KMKC4sRVSJ)

如有本指南未涵盖的问题，请在 GitHub 上提交 issue 或加入我们的 Discord 社区。
