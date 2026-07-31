# 📓 MCP HTTP Diary Server

Streamable HTTP MCP Server — 双人日志本，支持公网访问。

## 项目结构

```
mcp-http-diary-server/
├── package.json
├── tsconfig.json
├── .env.example
├── .gitignore
├── Dockerfile
├── README.md
└── src/
    └── index.ts          # MCP HTTP Server 主入口
```

## 快速开始

### 1. 安装

```bash
cd mcp-http-diary-server
npm install
```

### 2. 配置

```bash
cp .env.example .env
```

编辑 `.env`：

```
SUPABASE_URL=https://orzivgfntudnsbjkvutg.supabase.co
SUPABASE_KEY=你的supabase_anon_key
PORT=3000
HOST=0.0.0.0
```

### 3. 编译运行

```bash
npm run build
npm start
```

服务启动后访问 `http://localhost:3000/` 确认健康状态。

---

## 部署到公网

服务本身只绑定端口，你需要将其暴露到公网才能让手机 Orangechat 访问。

### 方式一：部署到云服务器

将项目上传到一台有公网 IP 的 VPS（任意云服务商），运行后即可通过 `http://你的IP:3000` 访问。

### 方式二：Cloudflare Tunnel（推荐，免费）

```bash
# 安装 cloudflared
# 创建隧道指向 localhost:3000
cloudflared tunnel --url http://localhost:3000
```

会得到一个 `https://xxx.trycloudflare.com` 的临时公网地址。

### 方式三：ngrok

```bash
ngrok http 3000
```

会得到一个 `https://xxx.ngrok.io` 的公网地址。

### 方式四：Railway / Render / Fly.io 等 PaaS

直接关联 GitHub 仓库部署，设置环境变量即可。项目已包含 Dockerfile。

---

## 接入 Orangechat

在 Orangechat 的 **Streamable HTTP MCP** 配置中填写：

```
https://你的公网域名/mcp
```

例如：
- `https://mcp-diary.onrender.com/mcp`
- `https://xxx.trycloudflare.com/mcp`
- `http://你的VPS公网IP:3000/mcp`

**注意：** 上面的 `.env.example` 里的 Supabase URL 是示例，请务必换成你自己正确的 Supabase 项目地址。

---

## API 端点

| 端点 | 方法 | 说明 |
|------|------|------|
| `/` | GET | 健康检查 |
| `/health` | GET | 健康检查 |
| `/mcp` | POST | MCP JSON-RPC 协议入口 |
| `/` | POST | 同上（兼容） |

## 可用工具

### write_diary(content, mood)

保存一篇日志。

- `content`（必填）：日志正文
- `mood`（可选）：心情标签

### get_diaries(limit)

获取最近日志。

- `limit`（可选，默认 10，最大 100）：获取数量

## MCP 协议支持

- ✅ initialize
- ✅ ping
- ✅ tools/list
- ✅ tools/call
- ✅ notifications/

## 环境变量

| 变量 | 必填 | 说明 | 默认值 |
|------|------|------|--------|
| `SUPABASE_URL` | ✅ | Supabase 项目 URL | - |
| `SUPABASE_KEY` | ✅ | Supabase anon key | - |
| `PORT` | 否 | HTTP 监听端口 | 3000 |
| `HOST` | 否 | 监听地址 | 0.0.0.0 |
| `CORS_ORIGIN` | 否 | CORS 来源 | * |

## 技术栈

- Express.js + TypeScript
- Supabase JS Client
- MCP JSON-RPC 协议
- Zod 参数校验
